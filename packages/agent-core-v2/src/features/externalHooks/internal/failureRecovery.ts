import type { ErrorPayload } from '#/_base/errors/serialize';
import {
  isPermanentUpstreamErrorIdentifier,
  readProviderErrorIdentifier,
  sameRequestRetryProhibition,
} from '#/kosong/contract/errors';

export const MAX_FAILURE_RECOVERIES_PER_STREAK = 1;

const CONTINUABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'provider.api_error',
  'provider.connection_error',
  'provider.timeout',
  'provider.overloaded',
]);

const NON_CONTINUABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'provider.auth_error',
  'provider.filtered',
  'provider.rate_limit',
  'context.overflow',
  'config.invalid',
]);

const MERGED_DETAIL_KEYS = [
  'retry',
  'retry_exhausted',
  'retry_attempts',
  'retry_max_attempts',
  'request_delivery',
  'request_output',
  'finishReason',
  'rawFinishReason',
  'statusCode',
  'upstreamStatus',
] as const;

export function failureHookInput(error: ErrorPayload, hasPartialOutput: boolean): Record<string, unknown> {
  const chain = errorChain(error);
  return {
    hasPartialOutput,
    errorType: error.name,
    errorMessage: error.message,
    errorCode: error.code,
    errorDetails: mergeFailureErrorDetails(error, chain),
    upstreamErrorCode: chain.map((entry) => readProviderErrorIdentifier(entry.details?.['upstreamErrorCode'])).find((code) => code !== null),
    error,
  };
}

export function permitsFailureContinuation(error: ErrorPayload): boolean {
  const chain = errorChain(error);
  if (!chain.some((entry) => CONTINUABLE_ERROR_CODES.has(entry.code))) return false;
  return !chain.some((entry) => {
    return sameRequestRetryProhibition(entry.details) === 'local' ||
      entry.name === 'APIProviderQuotaExhaustedError' ||
      NON_CONTINUABLE_ERROR_CODES.has(entry.code) ||
      entry.details?.['upstream_permanent_denial'] === true ||
      hasClientErrorStatus(entry.details) ||
      hasPermanentUpstreamIdentifier(entry.details);
  });
}

export function requiresNewMessageContinuation(error: ErrorPayload): boolean {
  return errorChain(error).some((entry) =>
    sameRequestRetryProhibition(entry.details) === 'stream_terminal' &&
    readProviderErrorIdentifier(entry.details?.['upstreamErrorCode']) === 'antigravity_malformed_response',
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasClientErrorStatus(details: Readonly<Record<string, unknown>> | undefined): boolean {
  if (details === undefined) return false;
  const upstream = isRecord(details['upstreamDetails']) ? details['upstreamDetails'] : undefined;
  const upstreamError = upstream !== undefined && isRecord(upstream['error']) ? upstream['error'] : undefined;
  return [
    details['statusCode'],
    details['upstreamStatus'],
    upstream?.['status'],
    upstreamError?.['status'],
  ].some((value) => typeof value === 'number' && value >= 400 && value < 500);
}

function hasPermanentUpstreamIdentifier(details: Readonly<Record<string, unknown>> | undefined): boolean {
  if (details === undefined) return false;
  const upstream = isRecord(details['upstreamDetails']) ? details['upstreamDetails'] : undefined;
  const upstreamError = upstream !== undefined && isRecord(upstream['error']) ? upstream['error'] : undefined;
  const candidates = [
    details['upstreamErrorCode'],
    details['upstreamErrorType'],
    details['upstream_code'],
    upstream?.['upstream_code'],
    upstream?.['code'],
    upstream?.['type'],
    upstreamError?.['upstream_code'],
    upstreamError?.['code'],
    upstreamError?.['type'],
  ];
  for (const raw of candidates) {
    if (isPermanentUpstreamErrorIdentifier(raw)) return true;
  }
  return false;
}

function mergeFailureErrorDetails(
  error: ErrorPayload,
  chain: readonly ErrorPayload[],
): Readonly<Record<string, unknown>> | undefined {
  const merged: Record<string, unknown> = { ...error.details };
  for (const entry of chain) {
    if (entry.details === undefined) continue;
    for (const key of MERGED_DETAIL_KEYS) {
      if (merged[key] === undefined && entry.details[key] !== undefined) {
        merged[key] = entry.details[key];
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : error.details;
}

function errorChain(error: ErrorPayload): ErrorPayload[] {
  const chain: ErrorPayload[] = [];
  const visited = new Set<ErrorPayload>();
  for (let current: ErrorPayload | undefined = error; current !== undefined && !visited.has(current); current = current.cause) {
    visited.add(current);
    chain.push(current);
  }
  return chain;
}
