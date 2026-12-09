import { createContext, useContext } from 'react';

import { ApiError } from '@kiki/session-core/transport';

import { isLocalOwnerRequiredError } from '../lib/peerAccess';

export type EmbedMode = 'chat' | 'studio';

export const EmbedModeContext = createContext<EmbedMode | null>(null);

export function useEmbedMode(): EmbedMode | null {
  return useContext(EmbedModeContext);
}

const HTTP_403_PATTERN = /\bHTTP\s+403\b/i;

/**
 * Matches HTTP 403 / forbidden responses returned when an embed host proxy
 * intentionally blocks global Kiki read-only endpoints (such as `/api/config`,
 * `/api/plugins`, `/api/providers`, `/api/executors`, `/api/ssh/*`, or
 * `/api/remote-connections`) outside the single embedded session scope.
 */
export function isForbiddenHttpError(error: unknown): boolean {
  if (isLocalOwnerRequiredError(error)) return true;
  if (error instanceof ApiError) {
    return error.code === 403 || error.code === 40301 || HTTP_403_PATTERN.test(error.message);
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as { status?: unknown; code?: unknown; message?: unknown };
    if (record.status === 403) return true;
    if (record.code === 403 || record.code === 40301 || record.code === '403' || record.code === '40301') {
      return true;
    }
    if (typeof record.message === 'string' && HTTP_403_PATTERN.test(record.message)) {
      return true;
    }
  }
  if (error instanceof Error && HTTP_403_PATTERN.test(error.message)) return true;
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
