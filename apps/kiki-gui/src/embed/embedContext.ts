import { createContext, useContext } from 'react';

export type EmbedMode = 'chat' | 'studio';

export const EmbedModeContext = createContext<EmbedMode | null>(null);

export function useEmbedMode(): EmbedMode | null {
  return useContext(EmbedModeContext);
}

const HTTP_403_PATTERN = /\bHTTP\s+403\b/i;
const LOCAL_OWNER_REQUIRED_PATTERN = /local_owner_required/i;

/**
 * Matches HTTP 403 / host-forbidden responses returned when an embed host proxy
 * intentionally blocks global Kiki read-only endpoints outside the single
 * embedded session scope. Never matches HTTP 401 / bare `AUTH_INVALID_TOKEN`
 * (`code: 40101`) so expired credentials still surface as real auth failures.
 */
export function isForbiddenHttpError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as {
    readonly status?: unknown;
    readonly statusCode?: unknown;
    readonly code?: unknown;
    readonly reason?: unknown;
    readonly message?: unknown;
    readonly msg?: unknown;
  };
  if (record.status === 403 || record.statusCode === 403) return true;
  if (record.status === 401 || record.statusCode === 401) return false;
  if (record.code === 403 || record.code === 40301 || record.code === '403' || record.code === '40301') {
    return true;
  }
  if (typeof record.reason === 'string' && LOCAL_OWNER_REQUIRED_PATTERN.test(record.reason)) {
    return true;
  }
  const text = typeof record.message === 'string'
    ? record.message
    : typeof record.msg === 'string'
      ? record.msg
      : '';
  if (LOCAL_OWNER_REQUIRED_PATTERN.test(text) || HTTP_403_PATTERN.test(text)) {
    return true;
  }
  return false;
}

/**
 * In embed mode, swallow host-proxy HTTP 403 on optional global read-only
 * queries and return an explicit empty fallback; outside embed mode, or for
 * any non-403 failure (network, 5xx, 401, etc.), rethrow untouched.
 */
export async function fallbackOnEmbedForbidden<T>(
  embedMode: EmbedMode | null,
  run: () => Promise<T>,
  fallback: () => T,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (embedMode !== null && isForbiddenHttpError(error)) {
      return fallback();
    }
    throw error;
  }
}

export function shouldRetryInEmbed(
  embedMode: EmbedMode | null,
  error: unknown,
  defaultRetry: boolean,
): boolean {
  if (embedMode !== null && isForbiddenHttpError(error)) return false;
  return defaultRetry;
}
