const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export interface GitHubApiBaseUrlValidationOptions {
  isProduction: boolean;
}

export interface GitHubApiBaseUrlValidationResult {
  ok: true;
  normalizedUrl: string;
}

export interface GitHubApiBaseUrlValidationError {
  ok: false;
  message: string;
}

/**
 * Validates and normalizes GITHUB_API_BASE_URL to prevent sending GitHub App JWTs
 * or installation tokens to unencrypted HTTP endpoints, credentialed URLs, or URLs
 * containing query strings or fragments.
 */
export function validateGitHubApiBaseUrl(
  rawUrl: string,
  options: GitHubApiBaseUrlValidationOptions,
): GitHubApiBaseUrlValidationResult | GitHubApiBaseUrlValidationError {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'GITHUB_API_BASE_URL cannot be empty' };
  }

  // Reject bare trailing '?' or '#' even when URL.search / URL.hash would normalize to ''.
  if (trimmed.includes('?')) {
    return { ok: false, message: 'GITHUB_API_BASE_URL must not contain query parameters' };
  }
  if (trimmed.includes('#')) {
    return { ok: false, message: 'GITHUB_API_BASE_URL must not contain URL fragments' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'GITHUB_API_BASE_URL must be a valid URL' };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, message: 'GITHUB_API_BASE_URL must not embed URL credentials' };
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    return {
      ok: false,
      message: 'GITHUB_API_BASE_URL must not contain query parameters or fragments',
    };
  }

  if (parsed.hostname.length === 0) {
    return { ok: false, message: 'GITHUB_API_BASE_URL must include a valid hostname' };
  }

  if (parsed.protocol === 'https:') {
    const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return {
      ok: true,
      normalizedUrl: `${parsed.origin}${cleanPath}`,
    };
  }

  if (parsed.protocol === 'http:') {
    if (options.isProduction) {
      return {
        ok: false,
        message: 'GITHUB_API_BASE_URL must use https:// in production',
      };
    }

    const hostnameLower = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTNAMES.has(hostnameLower)) {
      return {
        ok: false,
        message:
          'GITHUB_API_BASE_URL may use http:// only for explicit loopback development endpoints (localhost, 127.0.0.1, [::1])',
      };
    }

    const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return {
      ok: true,
      normalizedUrl: `${parsed.origin}${cleanPath}`,
    };
  }

  return {
    ok: false,
    message: 'GITHUB_API_BASE_URL must use https:// (or loopback http:// in non-production)',
  };
}
