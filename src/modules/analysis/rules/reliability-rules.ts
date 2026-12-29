import ts from 'typescript';
import type { StaticAnalysisRule, StaticRuleContext, StaticRuleMatch } from '../analysis.types.js';
import { createRuleMatch, unwrapExpression, unwrapParens } from './ast-helpers.js';

// ============================================================================
// REL001 — Empty catch blocks
// ============================================================================

function blockHasExecutableStatements(block: ts.Block): boolean {
  return block.statements.some((stmt) => !ts.isEmptyStatement(stmt));
}

function collectEmptyCatchProvenanceNodes(
  node: ts.CatchClause,
  sourceFile: ts.SourceFile,
): ts.Node[] {
  const nodes: ts.Node[] = [];

  for (const child of node.getChildren(sourceFile)) {
    if (child.kind === ts.SyntaxKind.CatchKeyword) {
      nodes.push(child);
    }
  }

  for (const blockChild of node.block.getChildren(sourceFile)) {
    if (
      blockChild.kind === ts.SyntaxKind.OpenBraceToken ||
      blockChild.kind === ts.SyntaxKind.CloseBraceToken
    ) {
      nodes.push(blockChild);
    }
  }

  return nodes;
}

export const rel001EmptyCatchRule: StaticAnalysisRule = {
  ruleId: 'REL001',
  title: 'Empty catch block silently swallows errors',
  category: 'reliability',
  defaultSeverity: 'medium',
  confidence: 'high',
  description:
    'Detects `catch` blocks with zero executable statements (comments inside an empty `catch` block do not count as error handling or recovery).',
  recommendation:
    'Handle or log the caught error appropriately, rethrow it, or return a documented fallback state rather than silently discarding failures.',
  analyze: ({ sourceFile }: StaticRuleContext): ReadonlyArray<StaticRuleMatch> => {
    const matches: StaticRuleMatch[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isCatchClause(node) && !blockHasExecutableStatements(node.block)) {
        matches.push(
          createRuleMatch({
            sourceFile,
            ruleId: 'REL001',
            anchorNode: node,
            provenanceNodes: collectEmptyCatchProvenanceNodes(node, sourceFile),
            fingerprintSalt: 'empty_catch',
          }),
        );
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return matches;
  },
};

// ============================================================================
// REL002 — Suspicious condition expressions (assignment in condition & === NaN)
// ============================================================================

const BOOLEAN_CONDITION_COMBINATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

const EQUALITY_OPERATOR_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function collectBooleanConditionAssignments(expr: ts.Expression, out: ts.BinaryExpression[]): void {
  const inner = unwrapParens(expr);

  if (ts.isBinaryExpression(inner)) {
    if (inner.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      out.push(inner);
      return;
    }
    if (BOOLEAN_CONDITION_COMBINATORS.has(inner.operatorToken.kind)) {
      collectBooleanConditionAssignments(inner.left, out);
      collectBooleanConditionAssignments(inner.right, out);
      return;
    }
    // Intentionally stop at comparison operators (`===`, `!==`, `<`, etc.) so idioms like
    // `while ((match = re.exec(s)) !== null)` are NOT flagged as accidental boolean assignments.
    return;
  }

  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) {
    collectBooleanConditionAssignments(inner.operand, out);
  }
}

function isNanReference(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner) && inner.text === 'NaN') {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(inner) &&
    inner.name.text === 'NaN' &&
    ts.isIdentifier(inner.expression) &&
    inner.expression.text === 'Number'
  ) {
    return true;
  }
  return false;
}

export const rel002SuspiciousConditionRule: StaticAnalysisRule = {
  ruleId: 'REL002',
  title: 'Suspicious condition expression or invalid NaN equality check',
  category: 'reliability',
  defaultSeverity: 'medium',
  confidence: 'high',
  description:
    'Detects accidental assignment (`=`) directly inside conditional test expressions (`if`, `while`, `do`, conditional ternary `?:`) and equality/inequality comparisons against `NaN` (`=== NaN`, `!== NaN`, `== NaN`, `!= NaN`), which always evaluate identically regardless of value.',
  recommendation:
    'Use strict comparison (`===` / `!==`) in conditional tests rather than assignment (`=`), and use `Number.isNaN(...)` instead of direct `NaN` comparisons.',
  analyze: ({ sourceFile }: StaticRuleContext): ReadonlyArray<StaticRuleMatch> => {
    const matches: StaticRuleMatch[] = [];

    const checkCondition = (conditionExpr: ts.Expression): void => {
      const assignments: ts.BinaryExpression[] = [];
      collectBooleanConditionAssignments(conditionExpr, assignments);
      for (const assign of assignments) {
        matches.push(
          createRuleMatch({
            sourceFile,
            ruleId: 'REL002',
            anchorNode: assign,
            provenanceNodes: [assign],
            fingerprintSalt: 'assignment_in_condition',
          }),
        );
      }
    };

    const visit = (node: ts.Node): void => {
      if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
        checkCondition(node.expression);
      } else if (ts.isConditionalExpression(node)) {
        checkCondition(node.condition);
      } else if (ts.isForStatement(node) && node.condition) {
        checkCondition(node.condition);
      } else if (
        ts.isBinaryExpression(node) &&
        EQUALITY_OPERATOR_KINDS.has(node.operatorToken.kind) &&
        (isNanReference(node.left) || isNanReference(node.right))
      ) {
        matches.push(
          createRuleMatch({
            sourceFile,
            ruleId: 'REL002',
            anchorNode: node,
            provenanceNodes: [node.left, node.operatorToken, node.right],
            fingerprintSalt: 'nan_comparison',
          }),
        );
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return matches;
  },
};
