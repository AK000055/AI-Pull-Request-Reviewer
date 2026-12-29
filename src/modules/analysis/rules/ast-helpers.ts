import ts from 'typescript';
import type { StaticRuleId, StaticRuleMatch, StaticSyntaxSpan } from '../analysis.types.js';
import { getNodeLocationRange } from '../ast-parser.js';
import { extractNodeSnippet, sanitizeEvidence } from '../evidence-sanitizer.js';

export type ChildProcessMethod =
  'exec' | 'execSync' | 'spawn' | 'spawnSync' | 'execFile' | 'execFileSync';

export type CryptoMethod = 'createHash' | 'createCipher';

export interface FileSyntaxBindings {
  childProcessNamespaces: ReadonlySet<string>;
  childProcessNamed: ReadonlyMap<string, ChildProcessMethod>;
  vmNamespaces: ReadonlySet<string>;
  vmNamed: ReadonlyMap<string, string>;
  cryptoNamespaces: ReadonlySet<string>;
  cryptoNamed: ReadonlyMap<string, CryptoMethod>;
}

const CHILD_PROCESS_SPECIFIERS = new Set(['child_process', 'node:child_process']);
const VM_SPECIFIERS = new Set(['vm', 'node:vm']);
const CRYPTO_SPECIFIERS = new Set(['crypto', 'node:crypto']);

const CHILD_PROCESS_METHODS = new Set<ChildProcessMethod>([
  'exec',
  'execSync',
  'spawn',
  'spawnSync',
  'execFile',
  'execFileSync',
]);

const CRYPTO_METHODS = new Set<CryptoMethod>(['createHash', 'createCipher']);

export function unwrapParens(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

export function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function getParentNode(node: ts.Node): ts.Node | undefined {
  return ts.isSourceFile(node) ? undefined : node.parent;
}

export function isInsideTypePosition(node: ts.Node): boolean {
  let current = getParentNode(node);
  while (current !== undefined) {
    if (
      ts.isTypeNode(current) ||
      ts.isTypeAliasDeclaration(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isTypeParameterDeclaration(current) ||
      ts.isPropertySignature(current) ||
      ts.isMethodSignature(current)
    ) {
      return true;
    }
    if (
      ts.isBlock(current) ||
      ts.isVariableStatement(current) ||
      ts.isFunctionLike(current) ||
      ts.isSourceFile(current)
    ) {
      return false;
    }
    current = getParentNode(current);
  }
  return false;
}

export function getStaticStringText(expr: ts.Expression): string | null {
  const inner = unwrapExpression(expr);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return inner.text;
  }
  return null;
}

/**
 * Returns concatenated literal segments when the entire expression is constant string literals,
 * or null if any dynamic sub-expression exists.
 */
export function getPureConstantStringValue(expr: ts.Expression): string | null {
  const inner = unwrapExpression(expr);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return inner.text;
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = getPureConstantStringValue(inner.left);
    const right = getPureConstantStringValue(inner.right);
    if (left !== null && right !== null) {
      return left + right;
    }
  }
  return null;
}

export function isDynamicExpression(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  if (
    ts.isStringLiteral(inner) ||
    ts.isNoSubstitutionTemplateLiteral(inner) ||
    ts.isNumericLiteral(inner) ||
    inner.kind === ts.SyntaxKind.TrueKeyword ||
    inner.kind === ts.SyntaxKind.FalseKeyword
  ) {
    return false;
  }
  return getPureConstantStringValue(inner) === null;
}

export function collectStaticFragments(expr: ts.Expression): string[] {
  const inner = unwrapExpression(expr);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return [inner.text];
  }
  if (ts.isTemplateExpression(inner)) {
    return [inner.head.text, ...inner.templateSpans.map((span) => span.literal.text)];
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return [...collectStaticFragments(inner.left), ...collectStaticFragments(inner.right)];
  }
  return [];
}

export function isStringTypedExpression(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  if (
    ts.isStringLiteral(inner) ||
    ts.isNoSubstitutionTemplateLiteral(inner) ||
    ts.isTemplateExpression(inner)
  ) {
    return true;
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isStringTypedExpression(inner.left) || isStringTypedExpression(inner.right);
  }
  return false;
}

export function getPropertyKeyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return getStaticStringText(name.expression);
  }
  return null;
}

export function extractRequireModuleSpecifier(expr: ts.Expression): string | null {
  const inner = unwrapExpression(expr);
  if (
    ts.isCallExpression(inner) &&
    ts.isIdentifier(inner.expression) &&
    inner.expression.text === 'require' &&
    inner.arguments.length >= 1
  ) {
    const firstArg = inner.arguments[0];
    if (firstArg) {
      return getStaticStringText(firstArg);
    }
  }
  return null;
}

/**
 * Extracts syntax-only import and `require()` bindings from the AST without module resolution.
 */
export function extractFileSyntaxBindings(sourceFile: ts.SourceFile): FileSyntaxBindings {
  const childProcessNamespaces = new Set<string>();
  const childProcessNamed = new Map<string, ChildProcessMethod>();
  const vmNamespaces = new Set<string>();
  const vmNamed = new Map<string, string>();
  const cryptoNamespaces = new Set<string>();
  const cryptoNamed = new Map<string, CryptoMethod>();

  const registerModuleBinding = (
    specifier: string,
    kind: 'namespace' | 'named',
    localName: string,
    importedName?: string,
  ): void => {
    if (CHILD_PROCESS_SPECIFIERS.has(specifier)) {
      if (kind === 'namespace') {
        childProcessNamespaces.add(localName);
      } else if (importedName && CHILD_PROCESS_METHODS.has(importedName as ChildProcessMethod)) {
        childProcessNamed.set(localName, importedName as ChildProcessMethod);
      }
      return;
    }

    if (VM_SPECIFIERS.has(specifier)) {
      if (kind === 'namespace') {
        vmNamespaces.add(localName);
      } else if (importedName && /^runIn[A-Za-z0-9]*$/.test(importedName)) {
        vmNamed.set(localName, importedName);
      }
      return;
    }

    if (CRYPTO_SPECIFIERS.has(specifier)) {
      if (kind === 'namespace') {
        cryptoNamespaces.add(localName);
      } else if (importedName && CRYPTO_METHODS.has(importedName as CryptoMethod)) {
        cryptoNamed.set(localName, importedName as CryptoMethod);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause) {
        if (clause.name) {
          registerModuleBinding(specifier, 'namespace', clause.name.text);
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            registerModuleBinding(specifier, 'namespace', clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const elem of clause.namedBindings.elements) {
              const exported = elem.propertyName ? elem.propertyName.text : elem.name.text;
              registerModuleBinding(specifier, 'named', elem.name.text, exported);
            }
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpression(node.initializer);
      const directSpecifier = extractRequireModuleSpecifier(init);
      if (directSpecifier !== null) {
        if (ts.isIdentifier(node.name)) {
          registerModuleBinding(directSpecifier, 'namespace', node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const elem of node.name.elements) {
            if (ts.isIdentifier(elem.name)) {
              const exported =
                elem.propertyName && ts.isIdentifier(elem.propertyName)
                  ? elem.propertyName.text
                  : elem.name.text;
              registerModuleBinding(directSpecifier, 'named', elem.name.text, exported);
            }
          }
        }
      } else if (ts.isPropertyAccessExpression(init) && ts.isIdentifier(node.name)) {
        const objSpecifier = extractRequireModuleSpecifier(init.expression);
        if (objSpecifier !== null) {
          registerModuleBinding(objSpecifier, 'named', node.name.text, init.name.text);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return {
    childProcessNamespaces,
    childProcessNamed,
    vmNamespaces,
    vmNamed,
    cryptoNamespaces,
    cryptoNamed,
  };
}

/**
 * Resolves a single-hop local `const`/`let` initializer expression visible in the
 * enclosing block prior to `referenceNode` without inter-procedural analysis.
 */
export function resolveSameBlockVariableInitializer(
  identifier: ts.Identifier,
  referenceNode: ts.Node,
): ts.Expression | null {
  let blockParent = getParentNode(referenceNode);
  while (blockParent !== undefined && !ts.isBlock(blockParent) && !ts.isSourceFile(blockParent)) {
    blockParent = getParentNode(blockParent);
  }
  if (blockParent === undefined) {
    return null;
  }

  const refStart = referenceNode.getStart();
  let resolved: ts.Expression | null = null;

  for (const stmt of blockParent.statements) {
    if (stmt.getStart() >= refStart) {
      break;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === identifier.text && decl.initializer) {
          resolved = decl.initializer;
        }
      }
    } else if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(stmt.expression.left) &&
      stmt.expression.left.text === identifier.text
    ) {
      resolved = stmt.expression.right;
    }
  }

  return resolved;
}

/**
 * Extracts non-trivia leaf syntax token spans (`node.getStart(sf)` skips all leading
 * whitespace, blank lines, and comments) for the supplied participating AST subtrees.
 * Subtrees present in `ignoredNodes` are omitted cleanly.
 */
export function collectParticipatingTokenSpans(
  sourceFile: ts.SourceFile,
  nodes: ReadonlyArray<ts.Node>,
  ignoredNodes?: ReadonlySet<ts.Node>,
): StaticSyntaxSpan[] {
  const spans: StaticSyntaxSpan[] = [];
  const seenKeys = new Set<string>();

  const visitLeafTokens = (node: ts.Node): void => {
    if (ignoredNodes?.has(node)) {
      return;
    }

    const children = node.getChildren(sourceFile);
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.EndOfFileToken) {
        return;
      }
      const startOffset = node.getStart(sourceFile);
      const rawEndOffset = node.getEnd();
      if (rawEndOffset <= startOffset) {
        return;
      }
      const loc = getNodeLocationRange(sourceFile, node);
      const key = `${String(loc.line)}:${String(loc.endLine)}:${String(loc.column)}:${String(loc.endColumn)}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        spans.push(loc);
      }
      return;
    }

    for (const child of children) {
      visitLeafTokens(child);
    }
  };

  for (const target of nodes) {
    visitLeafTokens(target);
  }

  spans.sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    if (a.endLine !== b.endLine) return a.endLine - b.endLine;
    return a.endColumn - b.endColumn;
  });

  return spans;
}

/**
 * Creates a sanitized rule match anchored strictly to `anchorNode`, taking optional
 * snippet context from `snippetNode` (defaulting to `anchorNode`) and extracting
 * non-trivia syntax token spans from `provenanceNodes` (defaulting to `[anchorNode]`).
 */
export function createRuleMatch(params: {
  sourceFile: ts.SourceFile;
  ruleId: StaticRuleId;
  anchorNode: ts.Node;
  snippetNode?: ts.Node;
  provenanceNodes?: ReadonlyArray<ts.Node>;
  ignoredProvenanceNodes?: ReadonlySet<ts.Node>;
  fingerprintSalt?: string;
  secretValuesToRedact?: ReadonlyArray<string>;
}): StaticRuleMatch {
  const { line, endLine, column, endColumn } = getNodeLocationRange(
    params.sourceFile,
    params.anchorNode,
  );
  const rawSnippet = extractNodeSnippet(params.sourceFile, params.snippetNode ?? params.anchorNode);
  const evidence = sanitizeEvidence(
    rawSnippet,
    params.secretValuesToRedact ? { secretValuesToRedact: params.secretValuesToRedact } : {},
  );
  const provenanceSpans = collectParticipatingTokenSpans(
    params.sourceFile,
    params.provenanceNodes ?? [params.anchorNode],
    params.ignoredProvenanceNodes,
  );

  return {
    ruleId: params.ruleId,
    line,
    endLine,
    column,
    endColumn,
    evidence,
    provenanceSpans,
    ...(params.fingerprintSalt !== undefined ? { fingerprintSalt: params.fingerprintSalt } : {}),
    ...(params.secretValuesToRedact !== undefined
      ? { secretValuesToRedact: params.secretValuesToRedact }
      : {}),
  };
}
