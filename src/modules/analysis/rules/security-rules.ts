import ts from 'typescript';
import { SEC001_CREDENTIAL_RECOGNIZERS } from '../../../utils/secret-patterns.js';
import type { StaticAnalysisRule, StaticRuleContext, StaticRuleMatch } from '../analysis.types.js';
import {
  collectStaticFragments,
  createRuleMatch,
  extractFileSyntaxBindings,
  extractRequireModuleSpecifier,
  getPropertyKeyName,
  getPureConstantStringValue,
  getStaticStringText,
  isDynamicExpression,
  isInsideTypePosition,
  isStringTypedExpression,
  resolveSameBlockVariableInitializer,
  unwrapExpression,
  type ChildProcessMethod,
  type CryptoMethod,
} from './ast-helpers.js';

// ============================================================================
// SEC001 — Hardcoded credentials and structured secrets (reuses shared canonical recognizers)
// ============================================================================

const SECRET_RECOGNIZERS = SEC001_CREDENTIAL_RECOGNIZERS.map(({ kind, pattern }) => ({
  kind,
  pattern: new RegExp(pattern.source, pattern.flags),
}));

function isModuleSpecifierLiteral(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) && parent.moduleSpecifier === node) {
    return true;
  }
  if (ts.isExportDeclaration(parent) && parent.moduleSpecifier === node) {
    return true;
  }
  if (
    ts.isCallExpression(parent) &&
    ts.isIdentifier(parent.expression) &&
    parent.expression.text === 'require' &&
    parent.arguments[0] === node
  ) {
    return true;
  }
  return false;
}

function getSec001SnippetNode(literalNode: ts.Node): ts.Node {
  const parent = literalNode.parent;
  if (
    (ts.isVariableDeclaration(parent) && parent.initializer === literalNode) ||
    (ts.isPropertyAssignment(parent) && parent.initializer === literalNode) ||
    (ts.isBinaryExpression(parent) && parent.right === literalNode) ||
    (ts.isJsxAttribute(parent) && parent.initializer === literalNode)
  ) {
    return parent;
  }
  return literalNode;
}

export const sec001HardcodedSecretsRule: StaticAnalysisRule = {
  ruleId: 'SEC001',
  title: 'Hardcoded structured credential or private key literal',
  category: 'security',
  defaultSeverity: 'critical',
  confidence: 'high',
  description:
    'Detects hardcoded structured credentials (GitHub tokens, AWS access keys, Stripe live keys, Google API keys, or PEM private key blocks) inside string or no-substitution template literals.',
  recommendation:
    'Remove the literal credential from source code, revoke/rotate any exposed credential, and load secrets from a runtime secret manager or environment configuration.',
  analyze: ({ sourceFile }: StaticRuleContext): ReadonlyArray<StaticRuleMatch> => {
    const matches: StaticRuleMatch[] = [];

    const visit = (node: ts.Node): void => {
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        !isModuleSpecifierLiteral(node) &&
        !isInsideTypePosition(node)
      ) {
        const text = node.text;
        const rawSecrets: string[] = [];
        const kinds: string[] = [];

        for (const { kind, pattern } of SECRET_RECOGNIZERS) {
          pattern.lastIndex = 0;
          let found: RegExpExecArray | null = pattern.exec(text);
          while (found !== null) {
            kinds.push(kind);
            rawSecrets.push(kind === 'pem_private_key' ? text : found[0]);
            found = pattern.exec(text);
          }
        }

        if (rawSecrets.length > 0) {
          const snippetNode = getSec001SnippetNode(node);
          matches.push(
            createRuleMatch({
              sourceFile,
              ruleId: 'SEC001',
              anchorNode: node,
              snippetNode,
              provenanceNodes: [node],
              fingerprintSalt: [...new Set(kinds)].sort().join(','),
              secretValuesToRedact: rawSecrets,
            }),
          );
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return matches;
  },
};

// ============================================================================
// SEC002 — Direct dynamic execution
// ============================================================================

const GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'window', 'global', 'self']);
const STRING_TIMER_NAMES = new Set(['setTimeout', 'setInterval']);
const VM_EXECUTION_METHODS = /^runIn[A-Za-z0-9]*$/;

function isGlobalFunctionTarget(expr: ts.Expression, name: string): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner) && inner.text === name) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(inner) &&
    inner.name.text === name &&
    ts.isIdentifier(inner.expression) &&
    GLOBAL_OBJECT_NAMES.has(inner.expression.text)
  ) {
    return true;
  }
  return false;
}

function isVmExecutionCall(
  callee: ts.Expression,
  vmNamespaces: ReadonlySet<string>,
  vmNamed: ReadonlyMap<string, string>,
): boolean {
  const inner = unwrapExpression(callee);
  if (ts.isIdentifier(inner) && vmNamed.has(inner.text)) {
    return true;
  }
  if (ts.isPropertyAccessExpression(inner) && VM_EXECUTION_METHODS.test(inner.name.text)) {
    const target = unwrapExpression(inner.expression);
    if (ts.isIdentifier(target) && (vmNamespaces.has(target.text) || target.text === 'vm')) {
      return true;
    }
    const reqSpec = extractRequireModuleSpecifier(target);
    if (reqSpec === 'vm' || reqSpec === 'node:vm') {
      return true;
    }
  }
  return false;
}

export const sec002DynamicExecutionRule: StaticAnalysisRule = {
  ruleId: 'SEC002',
  title: 'Direct dynamic code execution sink',
  category: 'security',
  defaultSeverity: 'high',
  confidence: 'high',
  description:
    'Detects direct dynamic code execution APIs (`eval`, `Function`, string-based `setTimeout`/`setInterval`, and `vm.runIn*`). This syntax-only check identifies the execution sink directly without claiming source-to-sink taint reachability.',
  recommendation:
    'Replace dynamic evaluation with static functions, structured parsing (e.g., `JSON.parse`), or pass a function callback instead of a string to timers.',
  analyze: ({ sourceFile }: StaticRuleContext): ReadonlyArray<StaticRuleMatch> => {
    const matches: StaticRuleMatch[] = [];
    const bindings = extractFileSyntaxBindings(sourceFile);

    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node)) {
        if (isGlobalFunctionTarget(node.expression, 'Function')) {
          matches.push(
            createRuleMatch({
              sourceFile,
              ruleId: 'SEC002',
              anchorNode: node,
              provenanceNodes: [node.expression, ...(node.arguments ?? [])],
              fingerprintSalt: 'new_Function',
            }),
          );
        }
      } else if (ts.isCallExpression(node)) {
        const callee = unwrapExpression(node.expression);

        if (isGlobalFunctionTarget(callee, 'eval')) {
          const firstArg = node.arguments[0];
          matches.push(
            createRuleMatch({
              sourceFile,
              ruleId: 'SEC002',
              anchorNode: node,
              // Direct `eval()` evaluates only its first argument; subsequent arguments are ignored.
              provenanceNodes: firstArg ? [node.expression, firstArg] : [node.expression],
              fingerprintSalt: 'eval',
            }),
          );
        } else if (isGlobalFunctionTarget(callee, 'Function')) {
          matches.push(
            createRuleMatch({
              sourceFile,
              ruleId: 'SEC002',
              anchorNode: node,
              provenanceNodes: [node.expression, ...node.arguments],
              fingerprintSalt: 'call_Function',
            }),
          );
        } else if (
          (isGlobalFunctionTarget(callee, 'setTimeout') ||
            isGlobalFunctionTarget(callee, 'setInterval')) &&
          node.arguments.length >= 1
        ) {
          const firstArg = node.arguments[0];
          const timerName =
            ts.isIdentifier(callee) && STRING_TIMER_NAMES.has(callee.text)
              ? callee.text
              : ts.isPropertyAccessExpression(callee)
                ? callee.name.text
                : 'timer';
          if (firstArg) {
            if (isStringTypedExpression(firstArg)) {
              matches.push(
                createRuleMatch({
                  sourceFile,
                  ruleId: 'SEC002',
                  anchorNode: node,
                  provenanceNodes: [node.expression, firstArg],
                  fingerprintSalt: `string_${timerName}`,
                }),
              );
            } else {
              const unwrappedArg = unwrapExpression(firstArg);
              if (ts.isIdentifier(unwrappedArg)) {
                const localInit = resolveSameBlockVariableInitializer(unwrappedArg, node);
                if (localInit && isStringTypedExpression(localInit)) {
                  matches.push(
                    createRuleMatch({
                      sourceFile,
                      ruleId: 'SEC002',
                      anchorNode: node,
                      provenanceNodes: [node.expression, unwrappedArg, localInit],
                      fingerprintSalt: `string_${timerName}_local_var`,
                    }),
                  );
                }
              }
            }
          }
        } else if (isVmExecutionCall(callee, bindings.vmNamespaces, bindings.vmNamed)) {
          const codeArg = node.arguments[0];
          matches.push(
            createRuleMatch({
              sourceFile,
              ruleId: 'SEC002',
              anchorNode: node,
              provenanceNodes: codeArg ? [node.expression, codeArg] : [node.expression],
              fingerprintSalt: 'vm_run',
            }),
          );
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return matches;
  },
};

// ============================================================================
// SEC003 — Direct shell-invoking child_process sinks
// ============================================================================

const EXEC_SHELL_APIS = new Set<ChildProcessMethod>(['exec', 'execSync']);
const SPAWN_EXECFILE_APIS = new Set<ChildProcessMethod>([
  'spawn',
  'spawnSync',
  'execFile',
  'execFileSync',
]);

function resolveChildProcessCallMethod(
  callee: ts.Expression,
  namespaces: ReadonlySet<string>,
  named: ReadonlyMap<string, ChildProcessMethod>,
): ChildProcessMethod | null {
  const inner = unwrapExpression(callee);
  if (ts.isIdentifier(inner)) {
    return named.get(inner.text) ?? null;
  }

  if (ts.isPropertyAccessExpression(inner)) {
    const member = inner.name.text as ChildProcessMethod;
    if (!EXEC_SHELL_APIS.has(member) && !SPAWN_EXECFILE_APIS.has(member)) {
      return null;
    }
    const target = unwrapExpression(inner.expression);
    if (ts.isIdentifier(target) && namespaces.has(target.text)) {
      return member;
    }
    const reqSpec = extractRequireModuleSpecifier(target);
    if (reqSpec === 'child_process' || reqSpec === 'node:child_process') {
      return member;
    }
  }

  return null;
}

function findExplicitShellOptionNode(expr: ts.Expression): ts.PropertyAssignment | null {
  const inner = unwrapExpression(expr);
  if (!ts.isObjectLiteralExpression(inner)) {
    return null;
  }
  for (const prop of inner.properties) {
    if (!ts.isPropertyAssignment(prop)) {
      continue;
    }
    const key = getPropertyKeyName(prop.name);
    if (key !== 'shell') {
      continue;
    }
    const val = unwrapExpression(prop.initializer);
    if (val.kind === ts.SyntaxKind.TrueKeyword) {
      return prop;
    }
    const shellStr = getStaticStringText(val);
    if (shellStr !== null && shellStr.trim().length > 0) {
      return prop;
    }
  }
  return null;
}

function collectDynamicCommandOrArgs(args: ReadonlyArray<ts.Expression>): {
  shellPropertyNode: ts.PropertyAssignment | null;
  dynamicNodes: ts.Node[];
} {
  const dynamicNodes: ts.Node[] = [];
  const cmdArg = args[0];
  if (cmdArg !== undefined && isDynamicExpression(cmdArg)) {
    dynamicNodes.push(cmdArg);
  }
  let shellPropertyNode: ts.PropertyAssignment | null = null;

  const secondArg = args[1];
  const thirdArg = args[2];

  if (secondArg) {
    const secondInner = unwrapExpression(secondArg);
    if (ts.isObjectLiteralExpression(secondInner)) {
      shellPropertyNode = findExplicitShellOptionNode(secondInner);
    } else if (ts.isArrayLiteralExpression(secondInner)) {
      for (const el of secondInner.elements) {
        if (ts.isSpreadElement(el) || isDynamicExpression(el)) {
          dynamicNodes.push(el);
        }
      }
    } else if (isDynamicExpression(secondInner)) {
      dynamicNodes.push(secondInner);
    }
  }

  if (thirdArg) {
    const foundShell = findExplicitShellOptionNode(thirdArg);
    if (foundShell !== null) {
      shellPropertyNode = foundShell;
    }
  }

  return { shellPropertyNode, dynamicNodes };
}

export const sec003ChildProcessShellRule: StaticAnalysisRule = {
  ruleId: 'SEC003',
  title: 'Dynamic shell invocation in child_process API',
  category: 'security',
  defaultSeverity: 'high',
  confidence: 'high',
  description:
    'Detects dynamic command/argument construction passed to direct `child_process` shell-invoking APIs (`exec`/`execSync` or `spawn`/`execFile` with `{ shell: true }`). Dynamic shell invocation is dangerous because shell metacharacters alter command structure; syntax-only analysis does not prove attacker-controlled taint flow.',
  recommendation:
    'Use `execFile`/`execFileSync` or `spawn`/`spawnSync` without `{ shell: true }`, passing executable paths and fixed argument arrays cleanly separated.',
  analyze: ({ sourceFile }: StaticRuleContext): ReadonlyArray<StaticRuleMatch> => {
    const matches: StaticRuleMatch[] = [];
    const bindings = extractFileSyntaxBindings(sourceFile);

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const method = resolveChildProcessCallMethod(
          node.expression,
          bindings.childProcessNamespaces,
          bindings.childProcessNamed,
        );

        if (method !== null && node.arguments.length >= 1) {
          const firstArg = node.arguments[0];
          if (EXEC_SHELL_APIS.has(method)) {
            if (firstArg && isDynamicExpression(firstArg)) {
              matches.push(
                createRuleMatch({
                  sourceFile,
                  ruleId: 'SEC003',
                  anchorNode: node,
                  provenanceNodes: [node.expression, firstArg],
                  fingerprintSalt: `cp_${method}`,
                }),
              );
            }
          } else if (SPAWN_EXECFILE_APIS.has(method)) {
            const { shellPropertyNode, dynamicNodes } = collectDynamicCommandOrArgs(node.arguments);
            if (shellPropertyNode !== null && dynamicNodes.length > 0) {
              matches.push(
                createRuleMatch({
                  sourceFile,
                  ruleId: 'SEC003',
                  anchorNode: node,
                  provenanceNodes: [node.expression, ...dynamicNodes, shellPropertyNode],
                  fingerprintSalt: `cp_${method}_shell`,
                }),
              );
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return matches;
  },
};

// ============================================================================
// SEC004 — SQL interpolation or concatenation in direct database sinks
// ============================================================================

const SQL_SINK_METHODS = new Set(['query', 'execute', '$queryRawUnsafe', '$executeRawUnsafe']);
const RAW_UNSAFE_SINKS = new Set(['$queryRawUnsafe', '$executeRawUnsafe']);

const SQL_STATEMENT_CONTEXT_REGEX =
  /\b(?:SELECT\b[\s\S]*\bFROM|INSERT\s+INTO\b|UPDATE\b[\s\S]*\bSET\b|DELETE\s+FROM\b|DROP\s+(?:TABLE|DATABASE|INDEX|VIEW)\b|ALTER\s+TABLE\b|CREATE\s+TABLE\b|TRUNCATE\s+TABLE\b|UNION\s+(?:ALL\s+)?SELECT\b)\b/i;

function isAllowlistedSafeSqlTaggedTemplate(node: ts.TaggedTemplateExpression): boolean {
  const tag = unwrapExpression(node.tag);
  // Narrow allowlist for parameterizing SQL tags such as `Prisma.sql` (explicitly excluding `Prisma.raw`)
  if (
    ts.isPropertyAccessExpression(tag) &&
    ts.isIdentifier(tag.expression) &&
    tag.expression.text === 'Prisma' &&
    tag.name.text === 'sql'
  ) {
    return true;
  }
  return false;
}

interface DynamicSqlAssessment {
  matched: boolean;
  provenanceNodes: ts.Node[];
}

function assessDynamicSqlExpression(
  expr: ts.Expression,
  referenceCall: ts.CallExpression,
  isExplicitRawUnsafeSink: boolean,
  seenIdentifiers = new Set<string>(),
): DynamicSqlAssessment {
  const inner = unwrapExpression(expr);

  // Known parameterizing tag is explicitly safe
  if (ts.isTaggedTemplateExpression(inner)) {
    if (isAllowlistedSafeSqlTaggedTemplate(inner)) {
      return { matched: false, provenanceNodes: [] };
    }
    if (ts.isTemplateExpression(inner.template)) {
      const staticText = collectStaticFragments(inner.template).join(' ');
      if (isExplicitRawUnsafeSink || SQL_STATEMENT_CONTEXT_REGEX.test(staticText)) {
        return { matched: true, provenanceNodes: [inner] };
      }
    }
    return { matched: false, provenanceNodes: [] };
  }

  // Pure static string/template literal is safe
  if (getPureConstantStringValue(inner) !== null) {
    return { matched: false, provenanceNodes: [] };
  }

  // Untagged template literal with `${...}` interpolation
  if (ts.isTemplateExpression(inner) && inner.templateSpans.length > 0) {
    const staticText = collectStaticFragments(inner).join(' ');
    if (isExplicitRawUnsafeSink || SQL_STATEMENT_CONTEXT_REGEX.test(staticText)) {
      return { matched: true, provenanceNodes: [inner] };
    }
    return { matched: false, provenanceNodes: [] };
  }

  // Binary `+` concatenation involving at least one dynamic operand
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const staticText = collectStaticFragments(inner).join(' ');
    const hasSqlKeyword = isExplicitRawUnsafeSink || SQL_STATEMENT_CONTEXT_REGEX.test(staticText);
    if (!hasSqlKeyword || !isDynamicExpression(inner)) {
      return { matched: false, provenanceNodes: [] };
    }
    return { matched: true, provenanceNodes: [inner] };
  }

  // Objects like `{ text: `SELECT ... ${id}` }` or `{ sql: "SELECT ... " + id }`
  if (ts.isObjectLiteralExpression(inner)) {
    for (const prop of inner.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        continue;
      }
      const key = getPropertyKeyName(prop.name);
      if (key === 'text' || key === 'sql' || key === 'query') {
        const sub = assessDynamicSqlExpression(
          prop.initializer,
          referenceCall,
          isExplicitRawUnsafeSink,
          seenIdentifiers,
        );
        if (sub.matched) {
          return {
            matched: true,
            provenanceNodes: [prop.name, ...sub.provenanceNodes],
          };
        }
      }
    }
    return { matched: false, provenanceNodes: [] };
  }

  // Single-hop same-block local variable resolution (e.g. `const q = "SELECT ... " + id; db.query(q);`)
  if (ts.isIdentifier(inner) && !seenIdentifiers.has(inner.text)) {
    seenIdentifiers.add(inner.text);
    const localInit = resolveSameBlockVariableInitializer(inner, referenceCall);
    if (localInit) {
      const sub = assessDynamicSqlExpression(
        localInit,
        referenceCall,
        isExplicitRawUnsafeSink,
        seenIdentifiers,
      );
      if (sub.matched) {
        return {
          matched: true,
          provenanceNodes: [inner, ...sub.provenanceNodes],
        };
      }
      return { matched: false, provenanceNodes: [] };
    }
    // `$queryRawUnsafe(dynamicArg)` / `$executeRawUnsafe(dynamicArg)` explicitly marks unsafe SQL sinks
    return isExplicitRawUnsafeSink
      ? { matched: true, provenanceNodes: [inner] }
      : { matched: false, provenanceNodes: [] };
  }

  return isExplicitRawUnsafeSink && isDynamicExpression(inner)
    ? { matched: true, provenanceNodes: [inner] }
    : { matched: false, provenanceNodes: [] };
}

export const sec004SqlInterpolationRule: StaticAnalysisRule = {
  ruleId: 'SEC004',
  title: 'Dynamic SQL string construction passed to database sink',
  category: 'security',
  defaultSeverity: 'high',
  confidence: 'high',
  description:
    'Detects SQL string concatenation or untagged template interpolation passed directly to database query/execute or `*RawUnsafe` sinks. This is syntax-only sink recognition rather than source-to-sink taint tracking.',
  recommendation:
    'Use parameterized queries (placeholders such as `?` / `$1` with bound parameters) or allowlisted parameterizing SQL tags such as `Prisma.sql`.',
  analyze: ({ sourceFile }: StaticRuleContext): ReadonlyArray<StaticRuleMatch> => {
    const matches: StaticRuleMatch[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const callee = unwrapExpression(node.expression);
        if (ts.isPropertyAccessExpression(callee) && SQL_SINK_METHODS.has(callee.name.text)) {
          const methodName = callee.name.text;
          const firstArg = node.arguments[0];
          if (firstArg) {
            const assessment = assessDynamicSqlExpression(
              firstArg,
              node,
              RAW_UNSAFE_SINKS.has(methodName),
            );
            if (assessment.matched) {
              matches.push(
                createRuleMatch({
                  sourceFile,
                  ruleId: 'SEC004',
                  anchorNode: node,
                  provenanceNodes: [node.expression, ...assessment.provenanceNodes],
                  fingerprintSalt: `sql_${methodName}`,
                }),
              );
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return matches;
  },
};

// ============================================================================
// SEC005 — Direct DOM/HTML injection sinks
// ============================================================================

const DOM_HTML_PROPERTIES = new Set(['innerHTML', 'outerHTML']);
const DOCUMENT_WRITE_METHODS = new Set(['write', 'writeln']);

function getDomHtmlTargetProperty(lhs: ts.Expression): string | null {
  const inner = unwrapExpression(lhs);
  if (ts.isPropertyAccessExpression(inner) && DOM_HTML_PROPERTIES.has(inner.name.text)) {
    return inner.name.text;
  }
  if (ts.isElementAccessExpression(inner)) {
    const prop = getStaticStringText(inner.argumentExpression);
    if (prop !== null && DOM_HTML_PROPERTIES.has(prop)) {
      return prop;
    }
  }
  return null;
}

function isDocumentWriteCall(callee: ts.Expression): string | null {
  const inner = unwrapExpression(callee);
  if (!ts.isPropertyAccessExpression(inner) || !DOCUMENT_WRITE_METHODS.has(inner.name.text)) {
    return null;
  }
  const target = unwrapExpression(inner.expression);
  if (ts.isIdentifier(target) && target.text === 'document') {
    return inner.name.text;
  }
  if (
    ts.isPropertyAccessExpression(target) &&
    target.name.text === 'document' &&
    ts.isIdentifier(target.expression) &&
    GLOBAL_OBJECT_NAMES.has(target.expression.text)
  ) {
    return inner.name.text;
  }
  return null;
}

export const sec005DomHtmlSinkRule: StaticAnalysisRule = {
  ruleId: 'SEC005',
  title: 'Direct DOM/HTML injection sink usage',
  category: 'security',
  defaultSeverity: 'high',
  confidence: 'high',
  description:
    'Detects direct HTML injection sinks (`dangerouslySetInnerHTML`, `.innerHTML` / `.outerHTML` assignments, and `document.write()`). Syntax analysis flags direct HTML sink usage without claiming an untrusted data source.',
  recommendation:
    'Prefer `textContent` / `innerText` or safe JSX text rendering; if HTML rendering is required, sanitize markup cleanly before rendering.',
  analyze: ({ sourceFile }: StaticRuleContext): ReadonlyArray<StaticRuleMatch> => {
    const matches: StaticRuleMatch[] = [];

    const visit = (node: ts.Node): void => {
      if (
        ts.isJsxAttribute(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'dangerouslySetInnerHTML'
      ) {
        matches.push(
          createRuleMatch({
            sourceFile,
            ruleId: 'SEC005',
            anchorNode: node,
            provenanceNodes: node.initializer ? [node.name, node.initializer] : [node.name],
            fingerprintSalt: 'jsx_dangerouslySetInnerHTML',
          }),
        );
      } else if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)
      ) {
        const prop = getDomHtmlTargetProperty(node.left);
        if (prop !== null) {
          const constantVal = getPureConstantStringValue(node.right);
          const isClearingElement =
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken && constantVal === '';
          if (!isClearingElement) {
            matches.push(
              createRuleMatch({
                sourceFile,
                ruleId: 'SEC005',
                anchorNode: node,
                provenanceNodes: [node.left, node.operatorToken, node.right],
                fingerprintSalt: `dom_${prop}`,
              }),
            );
          }
        }
      } else if (ts.isCallExpression(node)) {
        const writeMethod = isDocumentWriteCall(node.expression);
        if (writeMethod !== null) {
          matches.push(
            createRuleMatch({
              sourceFile,
              ruleId: 'SEC005',
              anchorNode: node,
              provenanceNodes: [node.expression, ...node.arguments],
              fingerprintSalt: `document_${writeMethod}`,
            }),
          );
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return matches;
  },
};

// ============================================================================
// SEC006 — Weak or risky cryptographic configuration
// ============================================================================

const WEAK_HASH_ALGORITHMS = new Set(['md5', 'sha1', 'sha-1']);
const SENSITIVE_RANDOM_TARGET_WORDS = new Set([
  'token',
  'tokens',
  'secret',
  'secrets',
  'nonce',
  'nonces',
  'otp',
  'otps',
]);

function splitIdentifierWords(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

function isSecretSensitiveIdentifier(name: string): boolean {
  return splitIdentifierWords(name).some((word) => SENSITIVE_RANDOM_TARGET_WORDS.has(word));
}

function resolveCryptoMethod(
  callee: ts.Expression,
  namespaces: ReadonlySet<string>,
  named: ReadonlyMap<string, CryptoMethod>,
): CryptoMethod | null {
  const inner = unwrapExpression(callee);
  if (ts.isIdentifier(inner)) {
    return named.get(inner.text) ?? null;
  }

  if (ts.isPropertyAccessExpression(inner)) {
    const rawName = inner.name.text;
    if (rawName !== 'createHash' && rawName !== 'createCipher') {
      return null;
    }
    const method: CryptoMethod = rawName;
    const target = unwrapExpression(inner.expression);
    if (ts.isIdentifier(target) && (namespaces.has(target.text) || target.text === 'crypto')) {
      return method;
    }
    const reqSpec = extractRequireModuleSpecifier(target);
    if (reqSpec === 'crypto' || reqSpec === 'node:crypto') {
      return method;
    }
  }

  return null;
}

function findMathRandomCallInSubtree(root: ts.Expression): ts.CallExpression | null {
  let found: ts.CallExpression | null = null;

  const walk = (node: ts.Node): void => {
    if (found !== null) {
      return;
    }
    // Do not descend into inner function bodies to avoid blaming a declaration for unrelated callback logic
    if (ts.isFunctionLike(node)) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'Math' &&
        callee.name.text === 'random'
      ) {
        found = node;
        return;
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(root);
  return found;
}

export const sec006WeakCryptoRule: StaticAnalysisRule = {
  ruleId: 'SEC006',
  title: 'Weak or deprecated cryptographic configuration',
  category: 'security',
  defaultSeverity: 'medium',
  confidence: 'high',
  description:
    'Detects weak hash algorithms (`md5`, `sha1`), deprecated `createCipher()`, disabled TLS verification (`rejectUnauthorized: false`), and `Math.random()` inside token/secret/nonce/OTP assignments.',
  recommendation:
    'Use modern algorithms (`sha256`+ / `createCipheriv` with AEAD), keep TLS certificate verification enabled (`rejectUnauthorized: true`), and generate security-sensitive randomness via `node:crypto` (`randomBytes`/`randomUUID`).',
  analyze: ({ sourceFile }: StaticRuleContext): ReadonlyArray<StaticRuleMatch> => {
    const matches: StaticRuleMatch[] = [];
    const bindings = extractFileSyntaxBindings(sourceFile);

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const method = resolveCryptoMethod(
          node.expression,
          bindings.cryptoNamespaces,
          bindings.cryptoNamed,
        );
        if (method === 'createHash' && node.arguments.length >= 1) {
          const arg0 = node.arguments[0];
          const algo = arg0 ? (getStaticStringText(arg0)?.trim().toLowerCase() ?? null) : null;
          if (algo !== null && WEAK_HASH_ALGORITHMS.has(algo) && arg0) {
            matches.push(
              createRuleMatch({
                sourceFile,
                ruleId: 'SEC006',
                anchorNode: node,
                provenanceNodes: [node.expression, arg0],
                fingerprintSalt: `weak_hash_${algo}`,
              }),
            );
          }
        } else if (method === 'createCipher') {
          matches.push(
            createRuleMatch({
              sourceFile,
              ruleId: 'SEC006',
              anchorNode: node,
              provenanceNodes: [node.expression, ...node.arguments],
              fingerprintSalt: 'deprecated_createCipher',
            }),
          );
        }
      } else if (ts.isPropertyAssignment(node)) {
        const propName = getPropertyKeyName(node.name);
        if (propName === 'rejectUnauthorized') {
          const val = unwrapExpression(node.initializer);
          if (val.kind === ts.SyntaxKind.FalseKeyword) {
            matches.push(
              createRuleMatch({
                sourceFile,
                ruleId: 'SEC006',
                anchorNode: node,
                provenanceNodes: [node],
                fingerprintSalt: 'tls_rejectUnauthorized_false',
              }),
            );
          }
        } else if (propName !== null && isSecretSensitiveIdentifier(propName)) {
          const mathRandomCall = findMathRandomCallInSubtree(node.initializer);
          if (mathRandomCall !== null) {
            matches.push(
              createRuleMatch({
                sourceFile,
                ruleId: 'SEC006',
                anchorNode: node,
                provenanceNodes: [node.name, mathRandomCall],
                fingerprintSalt: 'math_random_secret_prop',
              }),
            );
          }
        }
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        isSecretSensitiveIdentifier(node.name.text)
      ) {
        const mathRandomCall = findMathRandomCallInSubtree(node.initializer);
        if (mathRandomCall !== null) {
          matches.push(
            createRuleMatch({
              sourceFile,
              ruleId: 'SEC006',
              anchorNode: node,
              provenanceNodes: [node.name, mathRandomCall],
              fingerprintSalt: 'math_random_secret_var',
            }),
          );
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const lhs = unwrapExpression(node.left);
        const targetName = ts.isIdentifier(lhs)
          ? lhs.text
          : ts.isPropertyAccessExpression(lhs)
            ? lhs.name.text
            : null;
        if (targetName !== null && isSecretSensitiveIdentifier(targetName)) {
          const mathRandomCall = findMathRandomCallInSubtree(node.right);
          if (mathRandomCall !== null) {
            matches.push(
              createRuleMatch({
                sourceFile,
                ruleId: 'SEC006',
                anchorNode: node,
                provenanceNodes: [node.left, mathRandomCall],
                fingerprintSalt: 'math_random_secret_assign',
              }),
            );
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return matches;
  },
};
