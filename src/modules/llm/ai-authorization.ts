import { DECIMAL_STRING_REGEX } from '../../utils/bigint.js';
import type {
  AiAuthorizationDecision,
  AiAuthorizationPolicyConfig,
  AiAuthorizationRequest,
} from './ai.types.js';

/**
 * Adapts typed application AI configuration into a secret-free authorization policy
 * without ever propagating the raw API key string.
 */
export function buildAiAuthorizationPolicyConfig(aiConfig: {
  enabled: boolean;
  allowPrivateRepos: boolean;
  authorizedInstallations: ReadonlySet<string>;
  billingTierAssertion: 'free' | 'paid';
  apiKey: string | undefined;
  model: string | undefined;
}): AiAuthorizationPolicyConfig {
  return {
    enabled: aiConfig.enabled,
    allowPrivateRepos: aiConfig.allowPrivateRepos,
    authorizedInstallations: new Set(aiConfig.authorizedInstallations),
    billingTierAssertion: aiConfig.billingTierAssertion,
    apiKeyPresent: typeof aiConfig.apiKey === 'string' && aiConfig.apiKey.trim().length > 0,
    model: aiConfig.model?.trim() || undefined,
  };
}

/**
 * Evaluates mandatory fail-closed privacy and authorization rules BEFORE prompt
 * construction, payload serialization, or external Gemini API transmission.
 *
 * Governance notes:
 * - Empty `authorizedInstallations` ALWAYS denies every installation (public or private).
 * - Public repositories are NEVER implicitly authorized.
 * - Private repositories require explicit installation allowlisting, `AI_ALLOW_PRIVATE_REPOS=true`,
 *   and operator-asserted `GEMINI_BILLING_TIER='paid'`.
 * - `GEMINI_BILLING_TIER` is strictly an operator assertion and is NOT runtime-verified by Gemini.
 */
export function authorizeAiReview(
  policy: AiAuthorizationPolicyConfig,
  request: AiAuthorizationRequest,
): AiAuthorizationDecision {
  // Rule 6 (Fail-closed context checks precede or match operational flags cleanly)
  if (typeof policy.enabled !== 'boolean' || typeof policy.allowPrivateRepos !== 'boolean') {
    return {
      allowed: false,
      status: 'CONFIGURATION_INVALID',
      reasonCode: 'AI_POLICY_CONFIG_INVALID',
      message: 'AI authorization policy configuration is malformed',
    };
  }

  // Rule 1: Global kill-switch always returns DISABLED before installation checks.
  if (!policy.enabled) {
    return {
      allowed: false,
      status: 'DISABLED',
      reasonCode: 'AI_REVIEW_DISABLED',
      message: 'AI review is disabled (AI_REVIEW_ENABLED=false); running static-only analysis',
    };
  }

  // Missing provider key or model when enabled is invalid configuration, never unauthorized silently.
  if (!policy.apiKeyPresent || !policy.model) {
    return {
      allowed: false,
      status: 'CONFIGURATION_INVALID',
      reasonCode: 'AI_PROVIDER_CONFIG_MISSING',
      message:
        'Gemini API key or runtime model configuration is missing while AI review is enabled',
    };
  }

  // Missing or malformed installation ID or repository privacy classification must fail closed.
  const installationId =
    typeof request.installationId === 'string' ? request.installationId.trim() : '';
  if (!DECIMAL_STRING_REGEX.test(installationId) || BigInt(installationId) <= 0n) {
    return {
      allowed: false,
      status: 'CONFIGURATION_INVALID',
      reasonCode: 'INVALID_INSTALLATION_CONTEXT',
      message: 'Installation ID must be a positive decimal integer string for AI authorization',
    };
  }

  if (typeof request.isPrivate !== 'boolean') {
    return {
      allowed: false,
      status: 'CONFIGURATION_INVALID',
      reasonCode: 'MISSING_PRIVACY_CLASSIFICATION',
      message: 'Repository visibility classification is required before external AI transmission',
    };
  }

  // Rule 2 & 3: Explicit allowlist check (empty list denies all, no implicit public auto-allow).
  if (
    policy.authorizedInstallations.size === 0 ||
    !policy.authorizedInstallations.has(installationId)
  ) {
    return {
      allowed: false,
      status: 'UNAUTHORIZED_INSTALLATION',
      reasonCode:
        policy.authorizedInstallations.size === 0
          ? 'AI_ALLOWLIST_EMPTY'
          : 'INSTALLATION_NOT_ALLOWLISTED',
      message: `Installation ${installationId} is not authorized in AI_AUTHORIZED_INSTALLATIONS`,
    };
  }

  // Rule 4 & 5: Private repositories require explicit opt-in AND operator-asserted Paid Tier.
  if (request.isPrivate) {
    if (!policy.allowPrivateRepos) {
      return {
        allowed: false,
        status: 'PRIVATE_REPOSITORY_NOT_AUTHORIZED',
        reasonCode: 'PRIVATE_REPOS_DISABLED',
        message: 'Private repository AI transmission denied (AI_ALLOW_PRIVATE_REPOS=false)',
      };
    }

    if (policy.billingTierAssertion !== 'paid') {
      return {
        allowed: false,
        status: 'PRIVATE_REPOSITORY_NOT_AUTHORIZED',
        reasonCode: 'PAID_BILLING_TIER_ASSERTION_REQUIRED',
        message:
          'Private repository AI transmission requires operator-asserted GEMINI_BILLING_TIER=paid',
      };
    }
  }

  return {
    allowed: true,
    status: 'AUTHORIZED',
    reasonCode: 'AI_AUTHORIZED',
    message: request.isPrivate
      ? `Authorized installation ${installationId} for private repository AI review (operator billing assertion: paid)`
      : `Authorized installation ${installationId} for public repository AI review`,
  };
}
