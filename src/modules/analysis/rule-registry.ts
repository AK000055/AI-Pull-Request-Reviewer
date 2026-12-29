import type { StaticAnalysisRule, StaticRuleId } from './analysis.types.js';
import { rel001EmptyCatchRule, rel002SuspiciousConditionRule } from './rules/reliability-rules.js';
import {
  sec001HardcodedSecretsRule,
  sec002DynamicExecutionRule,
  sec003ChildProcessShellRule,
  sec004SqlInterpolationRule,
  sec005DomHtmlSinkRule,
  sec006WeakCryptoRule,
} from './rules/security-rules.js';

/**
 * Authoritative deterministic Tier-1 syntax-only AST static analysis rule registry.
 */
export const STATIC_RULE_REGISTRY: ReadonlyArray<StaticAnalysisRule> = [
  sec001HardcodedSecretsRule,
  sec002DynamicExecutionRule,
  sec003ChildProcessShellRule,
  sec004SqlInterpolationRule,
  sec005DomHtmlSinkRule,
  sec006WeakCryptoRule,
  rel001EmptyCatchRule,
  rel002SuspiciousConditionRule,
];

const RULES_BY_ID: ReadonlyMap<StaticRuleId, StaticAnalysisRule> = new Map(
  STATIC_RULE_REGISTRY.map((rule) => [rule.ruleId, rule]),
);

/**
 * Retrieves an individual registered Tier-1 rule by ID.
 */
export function getStaticRuleById(ruleId: StaticRuleId): StaticAnalysisRule {
  const rule = RULES_BY_ID.get(ruleId);
  if (!rule) {
    throw new Error(`Unknown static analysis rule ID: ${ruleId}`);
  }
  return rule;
}

/**
 * Resolves the requested rule subset deterministically, defaulting to the full registry.
 */
export function selectStaticRules(
  ruleIds?: ReadonlyArray<StaticRuleId>,
): ReadonlyArray<StaticAnalysisRule> {
  if (!ruleIds) {
    return STATIC_RULE_REGISTRY;
  }
  const uniqueIds = [...new Set(ruleIds)];
  return uniqueIds.map((id) => getStaticRuleById(id));
}
