import { Error2, attachErrorDetails, markOpaqueCauseBoundary, readAttachedErrorDetails, type Error2Options } from '#/_base/errors/errors';
import { isAbortError } from '#/_base/utils/abort';
import { mediaUrlDigest, mediaUrlKey } from '#/_base/utils/mediaUrlKey';
import { sliceUtf16 } from '#/_base/text/utf16';
import type { FinishReason } from './provider';

export const CONFIG_INVALID_ERROR_CODE = 'config.invalid';

export const PROVIDER_API_ERROR_CODE = 'provider.api_error';
export const PROVIDER_FILTERED_ERROR_CODE = 'provider.filtered';
export const PROVIDER_RATE_LIMIT_ERROR_CODE = 'provider.rate_limit';
export const PROVIDER_AUTH_ERROR_CODE = 'provider.auth_error';
export const PROVIDER_CONNECTION_ERROR_CODE = 'provider.connection_error';
export const PROVIDER_OVERLOADED_ERROR_CODE = 'provider.overloaded';
export const CONTEXT_OVERFLOW_ERROR_CODE = 'context.overflow';

export type ProviderErrorCode =
  | typeof PROVIDER_API_ERROR_CODE
  | typeof PROVIDER_FILTERED_ERROR_CODE
  | typeof PROVIDER_RATE_LIMIT_ERROR_CODE
  | typeof PROVIDER_AUTH_ERROR_CODE
  | typeof PROVIDER_CONNECTION_ERROR_CODE
  | typeof PROVIDER_OVERLOADED_ERROR_CODE
  | typeof CONTEXT_OVERFLOW_ERROR_CODE;

export function sanitizeStatusErrorMessage(message: string): string {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(message);
  const extracted = titleMatch?.[1]?.trim();
  const normalized = extracted !== undefined && extracted.length > 0 ? extracted : message;
  return redactInlineMedia(normalized.replaceAll('\r', ''));
}

function codeForStatusError(statusCode: number): ProviderErrorCode {
  if (statusCode === 429) return PROVIDER_RATE_LIMIT_ERROR_CODE;
  if (statusCode === 401 || statusCode === 403) return PROVIDER_AUTH_ERROR_CODE;
  if (statusCode === 529) return PROVIDER_OVERLOADED_ERROR_CODE;
  return PROVIDER_API_ERROR_CODE;
}

/**
 * Stable classification of a provider failure that hosts can act on without
 * parsing provider text. `provider.api_error` carries no class of its own, so
 * its HTTP status decides between a server failure and a rejected request.
 */
export type ProviderErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'network'
  | 'server'
  | 'invalid_request'
  | 'filtered'
  | 'context_overflow'
  | 'unknown';

export function providerErrorKind(code: ProviderErrorCode, statusCode?: number): ProviderErrorKind {
  switch (code) {
    case PROVIDER_AUTH_ERROR_CODE:
      return 'auth';
    case PROVIDER_RATE_LIMIT_ERROR_CODE:
      return 'rate_limit';
    case PROVIDER_CONNECTION_ERROR_CODE:
      return 'network';
    case PROVIDER_OVERLOADED_ERROR_CODE:
      return 'server';
    case PROVIDER_FILTERED_ERROR_CODE:
      return 'filtered';
    case CONTEXT_OVERFLOW_ERROR_CODE:
      return 'context_overflow';
    case PROVIDER_API_ERROR_CODE:
      break;
  }
  if (statusCode === undefined) return 'unknown';
  if (statusCode === 429) return 'rate_limit';
  if (statusCode === 401 || statusCode === 403) return 'auth';
  if (statusCode >= 500) return 'server';
  if (statusCode >= 400) return 'invalid_request';
  return 'unknown';
}

function readStatusCode(details: Error2Options['details']): number | undefined {
  const statusCode = details?.['statusCode'];
  return typeof statusCode === 'number' ? statusCode : undefined;
}

export class ChatProviderError extends Error2 {
  constructor(
    message: string,
    code: ProviderErrorCode = PROVIDER_API_ERROR_CODE,
    options?: Error2Options,
  ) {
    super(code, message, {
      ...options,
      name: 'ChatProviderError',
      details: {
        ...options?.details,
        error_kind: providerErrorKind(code, readStatusCode(options?.details)),
      },
    });
  }
}

export class APIConnectionError extends ChatProviderError {
  constructor(message: string, options?: Error2Options) {
    super(message, PROVIDER_CONNECTION_ERROR_CODE, options);
    this.name = 'APIConnectionError';
    if (options?.cause !== undefined && !(options.cause instanceof Error2)) {
      markOpaqueCauseBoundary(this);
    }
  }
}

export class VideoUploadUnsupportedError extends ChatProviderError {
  constructor(message: string) {
    super(message);
    this.name = 'VideoUploadUnsupportedError';
  }
}

export class APITimeoutError extends ChatProviderError {
  constructor(message: string, options?: Error2Options) {
    super(message, PROVIDER_CONNECTION_ERROR_CODE, options);
    this.name = 'APITimeoutError';
    if (options?.cause !== undefined && !(options.cause instanceof Error2)) {
      markOpaqueCauseBoundary(this);
    }
  }
}

export class APIStatusError extends ChatProviderError {
  readonly statusCode: number;
  readonly requestId: string | null;
  readonly retryAfterMs: number | null;
  readonly traceId: string | null;

  constructor(
    statusCode: number,
    message: string,
    requestId?: string | null,
    retryAfterMs?: number | null,
    traceId?: string | null,
    code: ProviderErrorCode = codeForStatusError(statusCode),
  ) {
    const details: Record<string, unknown> = {
      statusCode,
      requestId: requestId ?? null,
      traceId: traceId ?? null,
    };
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      details['retryAfterMs'] = retryAfterMs;
    }
    super(sanitizeStatusErrorMessage(message), code, { details });
    this.name = 'APIStatusError';
    this.statusCode = statusCode;
    this.requestId = requestId ?? null;
    this.retryAfterMs = retryAfterMs ?? null;
    this.traceId = traceId ?? null;
  }
}

export class APIContextOverflowError extends APIStatusError {
  readonly origin: 'upstream' | 'local_preflight';
  constructor(
    statusCode: number,
    message: string,
    requestId?: string | null,
    retryAfterMs?: number | null,
    traceId?: string | null,
    origin: 'upstream' | 'local_preflight' = 'upstream',
  ) {
    super(statusCode, message, requestId, retryAfterMs, traceId, CONTEXT_OVERFLOW_ERROR_CODE);
    this.name = 'APIContextOverflowError';
    this.origin = origin;
  }
}

export class APIRequestTooLargeError extends APIStatusError {
  constructor(
    statusCode: number,
    message: string,
    requestId?: string | null,
    retryAfterMs?: number | null,
    traceId?: string | null,
  ) {
    super(statusCode, message, requestId, retryAfterMs, traceId);
    this.name = 'APIRequestTooLargeError';
  }
}

export class APIProviderRateLimitError extends APIStatusError {
  constructor(
    message: string,
    requestId?: string | null,
    retryAfterMs?: number | null,
    traceId?: string | null,
  ) {
    super(429, message, requestId, retryAfterMs, traceId);
    this.name = 'APIProviderRateLimitError';
  }
}

export class APIProviderQuotaExhaustedError extends APIStatusError {
  constructor(
    message: string,
    requestId?: string | null,
    retryAfterMs?: number | null,
    traceId?: string | null,
  ) {
    super(429, message, requestId, retryAfterMs, traceId, PROVIDER_API_ERROR_CODE);
    this.name = 'APIProviderQuotaExhaustedError';
  }
}

export class APIProviderOverloadedError extends APIStatusError {
  constructor(
    statusCode: number,
    message: string,
    requestId?: string | null,
    retryAfterMs?: number | null,
    traceId?: string | null,
  ) {
    super(statusCode, message, requestId, retryAfterMs, traceId, PROVIDER_OVERLOADED_ERROR_CODE);
    this.name = 'APIProviderOverloadedError';
  }
}

export class APIEmptyResponseError extends ChatProviderError {
  readonly finishReason: FinishReason | null;
  readonly rawFinishReason: string | null;

  constructor(
    message: string,
    options: {
      readonly finishReason?: FinishReason | null;
      readonly rawFinishReason?: string | null;
    } = {},
  ) {
    const finishReason = options.finishReason ?? null;
    const rawFinishReason = options.rawFinishReason ?? null;
    super(
      message,
      finishReason === 'filtered' ? PROVIDER_FILTERED_ERROR_CODE : PROVIDER_API_ERROR_CODE,
      { details: { finishReason, rawFinishReason } },
    );
    this.name = 'APIEmptyResponseError';
    this.finishReason = finishReason;
    this.rawFinishReason = rawFinishReason;
  }
}

export function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

export { isAbortError };

export function throwIfAbortError(error: unknown): void {
  if (isAbortError(error)) {
    throw createAbortError();
  }
}

const IMAGE_FORMAT_PROVIDER_MESSAGE_PATTERNS = [
  /unsupported media type for base64 image/,
  /invalid data url for image/,
] as const;

const MEDIA_TYPE_FIELD_PATTERN = /(?:media|mime)_?type/;

const MEDIA_CORRUPTION_PATTERNS = [
  /\binvalid (?:image|video|audio|media) (?:data|bytes)\b/i,
  /\b(?:image|video|audio|media)(?:\s+(?:data|file|bytes))?\s+is\s+(?:empty|corrupt(?:ed)?|malformed|invalid)\b/i,
  /\b(?:could not|failed to) decode (?:the )?(?:input )?(?:image|video|audio|media)\b/i,
  /\b(?:image|video|audio|media)(?:[ _](?:file(?: reference)?|url|uri|reference))?\s+(?:(?:is|has)\s+)?(?:expired|no longer available|cannot be retrieved)\b/i,
] as const;

const MEDIA_REJECTION_PATTERN =
  /\b(?:invalid_media|invalid_(?:image|video|audio|media)_format|(?:unsupported|invalid) (?:image|video|audio|media)(?: (?:url|format|type|data|bytes))?|does not represent a valid (?:image|video|audio|media)|(?:could not|unable to|failed to) (?:process|decode) (?:the |input )?(?:image|video|audio|media))\b/i;

const NON_MEDIA_REJECTION_PATTERN =
  /(?:unsupported|invalid|rejected)\s+content-encoding|\b(?:gzip|deflate|zstd|dcz)\b|(?:^|(?:http|status(?:\s+code)?)\s*)415\b|context (?:length|window)|too many tokens|maximum context|token limit/i;

const MEDIA_CAPABILITY_PATTERN =
  /(?:not|does not) support (?:the )?(?:audio|input audio)|audio input (?:is )?not supported|modalit(?:y|ies)\s+(?:is\s+|are\s+)?(?:not\s+(?:supported|enabled)|unsupported)/i;

const MEDIA_INCOMPATIBILITY_PATTERN =
  /\b(?:unsupported[ _](?:(?:image|video|audio|media|mime)[ _])?(?:format|type|codec|encoding|url)|not supported|does not (?:support|accept)|incompatible|invalid for this model|only (?:accepts?|supports?)|(?:media|mime)[ _]?type mismatch|malformed (?:request|payload)|(?:audio|image|video|media)[ _]?url["'`]? (?:is required|must be|should be|expected))\b/i;

function serializedProviderErrorText(current: object, details: Readonly<Record<string, unknown>>): string {
  const message = current instanceof Error ? current.message : '';
  if (details['upstreamDetails'] === undefined) return message;
  let serializedDetails = '';
  try {
    serializedDetails = JSON.stringify(details['upstreamDetails']);
  } catch {
    serializedDetails = Object.prototype.toString.call(details['upstreamDetails']);
  }
  return serializedDetails.length > 0 ? `${message} ${serializedDetails}` : message;
}

export function isImageFormatError(error: unknown): boolean {
  if (error instanceof APIStatusError) {
    if (error instanceof APIContextOverflowError) return false;
    if (error instanceof APIRequestTooLargeError) return false;
    if (error.statusCode !== 400) return false;
    const lowerMessage = error.message.toLowerCase();
    return (
      lowerMessage.includes('image') &&
      (MEDIA_REJECTION_PATTERN.test(lowerMessage) || MEDIA_TYPE_FIELD_PATTERN.test(lowerMessage))
    );
  }
  if (error instanceof ChatProviderError) {
    const lowerMessage = error.message.toLowerCase();
    return IMAGE_FORMAT_PROVIDER_MESSAGE_PATTERNS.some((pattern) => pattern.test(lowerMessage));
  }
  return false;
}

/**
 * Identifies HTTP 400 / `INVALID_ARGUMENT` provider rejections caused by empty,
 * corrupted, malformed, or unsupported media payloads in the request.
 */
export function isProviderInvalidMediaError(error: unknown): boolean {
  return providerMediaRejection(error) !== undefined;
}

export interface SentMediaAttachment {
  readonly urls: readonly string[];
  readonly kind?: 'image' | 'video' | 'audio';
}

export interface PoisonedMediaAttribution {
  readonly persistent: readonly string[];
  readonly isolate: readonly string[];
}

const STRUCTURED_MEDIA_URL_FIELDS = new Set([
  'url',
  'uri',
  'file_uri',
  'fileUri',
  'media_url',
  'mediaUrl',
  'image_url',
  'imageUrl',
  'video_url',
  'videoUrl',
  'audio_url',
  'audioUrl',
  'invalid_url',
  'invalidUrl',
  'failed_url',
  'failedUrl',
  'rejected_url',
  'rejectedUrl',
]);

export function providerMediaUrlDetails(body: unknown): Readonly<Record<string, string>>[] {
  const fields: Record<string, string>[] = [];
  const visited = new Set<object>();
  const walkPayload = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walkPayload(item);
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (key.toLowerCase() === 'headers' || isSensitiveStatusErrorKey(key)) continue;
      if (STRUCTURED_MEDIA_URL_FIELDS.has(key) && typeof entry === 'string' && entry.length > 0) {
        fields.push({ [key]: mediaUrlDigest(entry) });
      } else {
        walkPayload(entry);
      }
    }
  };
  walkPayload(body);
  return fields;
}

const MEDIA_MODALITY_PATTERNS: readonly (readonly [RegExp, 'image' | 'video' | 'audio'])[] = [
  [/(?:^|[^a-z0-9])audio(?:[^a-z0-9]|$)/i, 'audio'],
  [/(?:^|[^a-z0-9])video(?:[^a-z0-9]|$)/i, 'video'],
  [/(?:^|[^a-z0-9])image(?:[^a-z0-9]|$)/i, 'image'],
];

function providerMediaRejection(error: unknown) {
  const visited = new Set<object>();
  const urls = new Set<string>();
  const modalities = new Set<'image' | 'video' | 'audio'>();
  let invalid = false;
  let incompatible = false;
  let corrupt = false;
  let capability = false;
  let current: unknown = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    if (current instanceof APIContextOverflowError || current instanceof APIRequestTooLargeError) return undefined;
    const details = providerErrorMetadata(current);
    const code = readProviderErrorIdentifier(details['upstreamErrorCode']);
    const type = readProviderErrorIdentifier(details['upstreamErrorType']);
    const combined = `${serializedProviderErrorText(current, details)} ${code ?? ''} ${type ?? ''}`;
    if (NON_MEDIA_REJECTION_PATTERN.test(combined)) return undefined;
    for (const field of providerMediaUrlDetails(details['upstreamDetails'])) {
      for (const url of Object.values(field)) urls.add(url);
    }
    for (const [pattern, modality] of MEDIA_MODALITY_PATTERNS) {
      if (pattern.test(combined)) modalities.add(modality);
    }
    const status = current instanceof APIStatusError ? current.statusCode : details['statusCode'] ?? details['upstreamStatus'];
    const badRequest = status === 400 || /\bINVALID_ARGUMENT\b/i.test(combined);
    const hasCorruption = MEDIA_CORRUPTION_PATTERNS.some((pattern) => pattern.test(combined));
    capability ||= MEDIA_CAPABILITY_PATTERN.test(combined);
    incompatible ||= MEDIA_INCOMPATIBILITY_PATTERN.test(combined);
    corrupt ||= hasCorruption;
    invalid ||= isImageFormatError(current) || (badRequest && (
      hasCorruption ||
      MEDIA_REJECTION_PATTERN.test(combined) ||
      (MEDIA_TYPE_FIELD_PATTERN.test(combined.toLowerCase()) && /\b(?:image|video|audio|media)\b/i.test(combined)) ||
      ((capability || incompatible) && urls.size > 0)
    ));
    current = current instanceof Error ? current.cause : undefined;
  }
  if (!invalid || (capability && urls.size === 0)) return undefined;
  return { urls, modality: modalities.size === 1 ? [...modalities][0] : undefined, corrupt, incompatible: incompatible || capability };
}

/**
 * A structured URL identifies the rejected attachment, not the reason for rejection.
 * Only explicit corruption or expiry without incompatibility warrants `persistent`.
 * `isolate` skips attachments for this request only. Empty lists leave the error unchanged.
 */
export function identifyPoisonedMediaUrls(
  error: unknown,
  attachments: readonly SentMediaAttachment[],
): PoisonedMediaAttribution {
  const empty: PoisonedMediaAttribution = { persistent: [], isolate: [] };
  if (attachments.length === 0) return empty;
  const rejection = providerMediaRejection(error);
  if (rejection === undefined) return empty;
  const collectUnique = (group: readonly SentMediaAttachment[]): string[] => {
    const result = new Set<string>();
    for (const attachment of group) {
      for (const url of attachment.urls) {
        if (url.length > 0) result.add(url);
      }
    }
    return [...result];
  };
  const { urls, modality, incompatible, corrupt } = rejection;
  const canPersist = !incompatible && corrupt;
  if (urls.size > 0) {
    const matched = attachments.filter((attachment) =>
      attachment.urls.some((url) => url.length > 0 && urls.has(mediaUrlDigest(url))),
    );
    if (matched.length > 0) {
      const selected = collectUnique(matched);
      return canPersist ? { persistent: selected, isolate: [] } : { persistent: [], isolate: selected };
    }
    if (attachments.length === 1 || incompatible) return empty;
  }
  if (attachments.length === 1) {
    const only = attachments[0]!;
    if (modality !== undefined && only.kind !== undefined && only.kind !== modality) return empty;
    if (canPersist) return { persistent: collectUnique(attachments), isolate: [] };
    if (modality !== undefined) return { persistent: [], isolate: collectUnique(attachments) };
    return empty;
  }
  if (modality !== undefined) {
    const candidates = attachments.filter((attachment) => attachment.kind === modality);
    if (candidates.length > 0) return { persistent: [], isolate: collectUnique(candidates) };
  }
  return empty;
}

function explicitDeliveryMark(error: object): 'unknown' | 'executed' | undefined {
  const attached = readAttachedErrorDetails(error)?.['request_delivery'];
  const details = error instanceof Error2 ? error.details?.['request_delivery'] : undefined;
  const mark = attached ?? details;
  if (mark === 'ambiguous') return 'unknown';
  if (mark === 'executed') return 'executed';
  return undefined;
}

function noteRequestDelivery(error: unknown, mark: 'ambiguous' | 'executed' | 'confirmed'): void {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    if (!(mark === 'executed' && explicitDeliveryMark(current) === 'unknown')) {
      attachErrorDetails(current, { request_delivery: mark === 'confirmed' ? 'executed' : mark });
    }
    if (mark === 'executed') attachErrorDetails(current, { request_output: 'observed' });
    if (mark === 'confirmed') attachErrorDetails(current, { execution: 'executed', retry: false });
    current = current instanceof Error ? current.cause : undefined;
  }
}

/** Delivery observations retained for generation recovery decisions.
 *
 * `unknown` means the outcome was not observed. `executed` means actual output or
 * tool execution was observed, or a trusted boundary confirmed execution. A failure event or response id alone is neither.
 * `undefined` means neither fact is present, so a pre-stream HTTP retry and the one explicit
 * HTTP 401 refresh stay available. The walk includes causes, and the marks are
 * stored on that chain, so `unwrapErrorCause` does not remove them. Call this on
 * the original error before unwrapping.
 */
export function requestDeliveryProvenance(error: unknown): 'unknown' | 'executed' | undefined {
  const visited = new Set<unknown>();
  let current: unknown = error;
  let executed = false;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    const mark = explicitDeliveryMark(current);
    if (mark === 'unknown') return 'unknown';
    if (mark === 'executed') executed = true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return executed ? 'executed' : undefined;
}

export function isAmbiguousRequestDelivery(error: unknown): boolean {
  return requestDeliveryProvenance(error) === 'unknown';
}

const AMBIGUOUS_REQUEST_DELIVERY_MESSAGE = 'The provider request ended without an observed outcome.';

/** Checks whether an error is the synthetic wrapper produced by `ambiguousRequestDelivery`. */
export function isAmbiguousRequestDeliveryWrapper(error: unknown): error is ChatProviderError {
  return (
    error instanceof ChatProviderError &&
    error.constructor === ChatProviderError &&
    error.message === AMBIGUOUS_REQUEST_DELIVERY_MESSAGE &&
    error.cause !== undefined
  );
}

export function ambiguousRequestDelivery(error: unknown): ChatProviderError {
  if (isAmbiguousRequestDeliveryWrapper(error)) {
    noteRequestDelivery(error, 'ambiguous');
    return error;
  }
  const causeDetails: Record<string, unknown> = {};
  if (typeof error === 'object' && error !== null) {
    for (const [key, value] of Object.entries(providerErrorMetadata(error))) {
      if (key === 'error_kind' || key === 'request_delivery') continue;
      causeDetails[key] = value;
    }
  }
  noteRequestDelivery(error, 'ambiguous');
  const wrapped = new ChatProviderError(AMBIGUOUS_REQUEST_DELIVERY_MESSAGE,
    error instanceof ChatProviderError ? error.code as ProviderErrorCode : undefined, {
      cause: error,
      details: { ...causeDetails, request_delivery: 'ambiguous' },
    });
  noteRequestDelivery(wrapped, 'ambiguous');
  return wrapped;
}

/** Records that this failure happened after a response, partial output, or tool was observed. */
export function noteExecutedRequestDelivery(error: unknown): void {
  noteRequestDelivery(error, 'executed');
}

/** Records trusted execution confirmation without claiming observed output and forbids replay. */
export function noteConfirmedRequestExecution(error: unknown): void {
  noteRequestDelivery(error, 'confirmed');
}

export function isSafetyProviderErrorCode(code: string): boolean {
  const normalized = code.trim().toLowerCase();
  return (
    normalized === 'antigravity_safety' ||
    normalized === 'antigravity_soft_safety' ||
    normalized.startsWith('antigravity_safety_') ||
    normalized.startsWith('antigravity_soft_safety_') ||
    normalized === 'antigravity_session_safety_circuit' ||
    normalized === 'content_filter' ||
    normalized === 'content_policy_violation'
  );
}

export function readUpstreamSafetySubCode(details: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (details === undefined) return undefined;
  if (typeof details['upstream_code'] === 'string') return details['upstream_code'].trim();
  const upstream = details['upstreamDetails'];
  if (typeof upstream === 'object' && upstream !== null) {
    const direct = (upstream as Record<string, unknown>)['upstream_code'];
    if (typeof direct === 'string') return direct.trim();
    const nested = (upstream as Record<string, unknown>)['error'];
    if (typeof nested === 'object' && nested !== null && typeof (nested as Record<string, unknown>)['upstream_code'] === 'string') {
      return ((nested as Record<string, unknown>)['upstream_code'] as string).trim();
    }
  }
  return undefined;
}

const NON_CONTINUABLE_PROVIDER_CODES: ReadonlySet<string> = new Set([
  'antigravity_thinking_only',
  'antigravity_safety',
  'antigravity_soft_safety',
  'antigravity_safety_streak_aborted',
  'antigravity_session_safety_circuit',
  'antigravity_upstream_terminal_error',
]);

const NON_RETRYABLE_PROVIDER_CODES: ReadonlySet<string> = new Set([
  ...NON_CONTINUABLE_PROVIDER_CODES,
  'antigravity_malformed_response',
  'gateway_stream_terminal_error',
]);

function isProviderNamedNonRetryableCode(
  details: Readonly<Record<string, unknown>>,
  code: string,
): boolean {
  const source = details['errorSource'];
  if (source === 'provider_event' || source === 'provider_http') return true;
  return code === 'antigravity_malformed_response' && source === 'provider_stream';
}

/** Checks explicit same-request retry denials on the original error and its cause chain. */
export function hasExplicitRetryVeto(error: unknown): boolean {
  const visited = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    const attached = readAttachedErrorDetails(current);
    const declared = current instanceof Error2 ? current.details : undefined;
    if (attached?.['retry'] === false || declared?.['retry'] === false ||
      attached?.['upstream_retryable'] === false || declared?.['upstream_retryable'] === false) return true;
    const details = providerErrorMetadata(current);
    const code = details['upstreamErrorCode'];
    if (typeof code === 'string' && NON_RETRYABLE_PROVIDER_CODES.has(code) &&
      isProviderNamedNonRetryableCode(details, code)) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

export function isRetryableMalformedFunctionCallError(error: unknown): boolean {
  return isRetryableUncommittedProviderError(error, (cause, code) =>
    code === 'antigravity_malformed_function_call' || code === 'MALFORMED_FUNCTION_CALL' ||
    (cause instanceof APIEmptyResponseError && cause.rawFinishReason === 'MALFORMED_FUNCTION_CALL'));
}

export function isRetryableMissingTerminalError(error: unknown): boolean {
  return isRetryableUncommittedProviderError(error, (_cause, code) => code === 'antigravity_missing_terminal');
}

const TRANSIENT_STREAM_ERROR_CODES: ReadonlySet<string> = new Set([
  'server_error',
  'overloaded_error',
  'service_unavailable',
  'rate_limit_error',
  'rate_limit_exceeded',
  'api_error',
  'upstream_unavailable',
  'upstream_error',
  'bad_gateway',
  'gateway_timeout',
  'internal_error',
  'internal_server_error',
]);

const TRANSIENT_STREAM_ERROR_TYPES: ReadonlySet<string> = new Set([
  'service_unavailable',
  'service_unavailable_error',
  'server_error',
  'overloaded_error',
  'rate_limit_error',
  'api_error',
  'internal_server_error',
]);

function isNonRetryableClientStatus(status: unknown): boolean {
  return typeof status === 'number' && status >= 400 && status < 500 &&
    status !== 408 && status !== 409 && status !== 429;
}

export function isRetryableUncommittedStreamOverloadError(error: unknown): boolean {
  if (hasExplicitRetryVeto(error)) return false;
  return isRetryableUncommittedProviderError(error, (cause, code) => {
    const details = providerErrorMetadata(cause);
    const source = details['errorSource'];
    if (source !== 'provider_event' && source !== 'provider_stream') return false;
    if (
      cause instanceof APIProviderQuotaExhaustedError ||
      cause instanceof APIContextOverflowError ||
      cause instanceof APIRequestTooLargeError ||
      (cause instanceof APIStatusError && NON_OVERRIDABLE_CLIENT_STATUS_CODES.has(cause.statusCode))
    ) {
      return false;
    }
    const status = cause instanceof APIStatusError ? cause.statusCode : details['upstreamStatus'] ?? details['statusCode'];
    if (isNonRetryableClientStatus(status)) return false;
    const type = details['upstreamErrorType'];
    const subCode = readUpstreamSafetySubCode(details);
    if (
      (typeof code === 'string' && (isSafetyProviderErrorCode(code) || isContextOverflowErrorCode(code) || isStructuredQuotaExhaustedCode(code))) ||
      (typeof type === 'string' && (isSafetyProviderErrorCode(type) || isStructuredQuotaExhaustedCode(type))) ||
      (typeof subCode === 'string' && isSafetyProviderErrorCode(subCode))
    ) {
      return false;
    }
    if (typeof code === 'string' && TRANSIENT_STREAM_ERROR_CODES.has(code)) return true;
    if (cause instanceof APIProviderOverloadedError || cause instanceof APIProviderRateLimitError) return true;
    const hasCode = typeof code === 'string' && code.length > 0;
    return typeof type === 'string' && TRANSIENT_STREAM_ERROR_TYPES.has(type) && (!hasCode || type !== 'api_error');
  });
}

function isRetryableUncommittedProviderError(error: unknown, matches: (cause: object, code: unknown) => boolean): boolean {
  if (isAbortError(error)) return false;
  const visited = new Set<object>();
  let current = error;
  let matched = false;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    const details = providerErrorMetadata(current);
    if (details['execution'] === 'executed' || details['retry'] === false ||
      (current instanceof Error2 && current.details?.['retry'] === false)) return false;
    const code = details['upstreamErrorCode'];
    const matchesCause = matches(current, code);
    if (typeof code === 'string' && !matchesCause && details['upstream_retryable'] === false) return false;
    matched ||= matchesCause;
    current = current instanceof Error ? current.cause : undefined;
  }
  return matched;
}

export function isRetryableGenerateError(error: unknown): boolean {
  return isRetryableProviderFailure(error, 'generation');
}

/** Only an uncommitted model-request boundary that can retract partial output may replay these network failures. This does not authorize replaying tools or other provider-side effects. */
export function isRetryableRequestInterruption(error: unknown): boolean {
  if (!isRetryableProviderFailure(error, 'interruption')) return false;
  const visited = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    if (current instanceof ChatProviderError && current.code === PROVIDER_CONNECTION_ERROR_CODE) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/** Only a side-effect-free request whose entire response is buffered and discarded on failure may ignore transport replay restrictions. User retry-policy vetoes and permanent failures still apply. */
export function isRetryableBufferedRequestError(error: unknown): boolean {
  return isRetryableProviderFailure(error, 'buffered');
}

const NON_OVERRIDABLE_CLIENT_STATUS_CODES: ReadonlySet<number> = new Set([
  400, 401, 402, 403, 404, 405, 406, 407, 410, 411, 412, 413, 414, 415, 416, 417, 421, 422, 426, 431, 451,
]);

function isRetryableProviderFailure(error: unknown, mode: 'generation' | 'interruption' | 'buffered'): boolean {
  if (isAbortError(error) || (mode === 'generation' && requestDeliveryProvenance(error) === 'executed')) return false;
  const visited = new Set<object>();
  let current = error;
  let providerError = error;
  let explicitUpstreamRetry = false;
  let clientStatusDenied = false;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    const details = providerErrorMetadata(current);
    if (mode === 'buffered') {
      if (details['server_tool_executed'] === true) return false;
      if (details['retry_policy_veto'] === true || details['compaction_stream_filtered'] === true) return false;
    } else if (details['retry'] === false || details['upstream_retryable'] === false) return false;
    if (details['upstream_retryable'] === true) explicitUpstreamRetry = true;
    if (mode === 'generation' && details['request_output'] === 'observed') return false;
    const code = details['upstreamErrorCode'];
    const type = details['upstreamErrorType'];
    const subCode = readUpstreamSafetySubCode(details);
    if (typeof code === 'string' && (mode === 'buffered' ? isSafetyProviderErrorCode(code) : NON_RETRYABLE_PROVIDER_CODES.has(code) || isSafetyProviderErrorCode(code))) return false;
    if (typeof type === 'string' && isSafetyProviderErrorCode(type)) return false;
    if (typeof subCode === 'string' && isSafetyProviderErrorCode(subCode)) return false;
    if (mode === 'buffered' && current instanceof Error && /soft safety filter block|blocked by gemini's filters|safety filter blocks/i.test(current.message)) return false;
    if (mode === 'buffered' && current instanceof ChatProviderError &&
      (current.code === PROVIDER_FILTERED_ERROR_CODE || current.code === PROVIDER_AUTH_ERROR_CODE || current instanceof APIProviderQuotaExhaustedError || current instanceof APIContextOverflowError || current instanceof APIRequestTooLargeError || isImageFormatError(current) || isProviderInvalidMediaError(current))) return false;
    const status = current instanceof APIStatusError ? current.statusCode : details['upstreamStatus'] ?? details['statusCode'];
    if (typeof status === 'number' && NON_OVERRIDABLE_CLIENT_STATUS_CODES.has(status)) return false;
    if (isNonRetryableClientStatus(status)) {
      clientStatusDenied = true;
    }
    if (current instanceof ChatProviderError) providerError = current;
    current = current instanceof Error ? current.cause : undefined;
  }
  if (clientStatusDenied && !explicitUpstreamRetry) return false;
  error = providerError;
  if (error instanceof APIConnectionError || error instanceof APITimeoutError) {
    return true;
  }
  if (error instanceof APIEmptyResponseError) {
    return error.finishReason !== 'filtered';
  }
  if (error instanceof APIProviderOverloadedError) {
    return true;
  }
  if (error instanceof APIStatusError) {
    if (error instanceof APIProviderQuotaExhaustedError) {
      return false;
    }
    if (
      explicitUpstreamRetry &&
      mode !== 'interruption' &&
      !NON_OVERRIDABLE_CLIENT_STATUS_CODES.has(error.statusCode) &&
      !(error instanceof APIContextOverflowError) &&
      !(error instanceof APIRequestTooLargeError) &&
      !isImageFormatError(error) &&
      !isProviderInvalidMediaError(error)
    ) {
      return true;
    }
    return (
      error.statusCode === 408 ||
      error.statusCode === 409 ||
      error.statusCode === 429 ||
      (error.statusCode >= 500 && error.statusCode <= 599)
    );
  }
  if (error instanceof ChatProviderError) {
    const tail = error.details?.['google_content_tail'];
    if (tail === 'model_prefill' || tail === 'model_function_call') return false;
    const stop = error.details?.['google_stop'];
    if (stop === 'continuation_unsupported' || stop === 'think_snapshot_exhausted') return false;
    return !isImageFormatError(error) && !isProviderInvalidMediaError(error);
  }
  return false;
}

const NETWORK_RE = /network|connection|connect|disconnect|fetch failed|other side closed|premature close|terminated|ECONNRESET|EPIPE|socket hang up|unexpected EOF/i;
const TIMEOUT_RE = /timed?\s*out|timeout|deadline/i;

const NETWORK_CODE_IDENTIFIER_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const NETWORK_SYSCALL_RE = /^[A-Za-z][A-Za-z0-9_.-]{1,40}$/;
const NETWORK_HOST_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const NETWORK_URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;
const NETWORK_URL_QUERY_RE = /([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)\?[^\s#"'`<>)]+/gi;
const NETWORK_BEARER_TOKEN_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const NETWORK_GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;

const NETWORK_TRANSPORT_CODE_PREFIXES = [
  'UND_ERR_',
  'ERR_TLS_',
  'ERR_SSL_',
  'ERR_HTTP2_',
  'ERR_SOCKET_',
  'WS_ERR_',
  'HPE_',
  'CERT_',
  'UNABLE_TO_VERIFY_',
  'DEPTH_ZERO_',
  'SELF_SIGNED_',
  'WSAE',
  'EAI_',
] as const;

const NETWORK_TRANSPORT_EXACT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'EPROTO',
  'ECANCELED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_SSL_WRONG_VERSION_NUMBER',
]);

const NETWORK_TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'WSAETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const GENERIC_NETWORK_MESSAGES: ReadonlySet<string> = new Set([
  'connection error.',
  'connection error',
  'request timed out.',
  'request timed out',
  'fetch failed',
  'terminated',
  AMBIGUOUS_REQUEST_DELIVERY_MESSAGE.toLowerCase(),
]);

const MAX_NETWORK_CAUSE_NODES = 24;
const MAX_NETWORK_CAUSE_DEPTH = 12;
const MAX_NETWORK_CAUSE_CHAIN = 6;
const MAX_NETWORK_CAUSE_MESSAGE_CHARS = 240;

export interface NetworkErrorDetails {
  readonly networkErrorCode?: string;
  readonly networkErrorCodes?: readonly string[];
  readonly networkErrorErrno?: number | string;
  readonly networkErrorSyscall?: string;
  readonly networkErrorHost?: string;
  readonly networkErrorStage?: string;
  readonly networkErrorCauseMessage?: string;
  readonly networkErrorCauseChain?: readonly string[];
}

function redactNetworkErrorText(text: string): string {
  return redactSensitiveText(
    text
      .replace(NETWORK_URL_USERINFO_RE, `$1${STATUS_ERROR_REDACTED}@`)
      .replace(NETWORK_URL_QUERY_RE, `$1?${STATUS_ERROR_REDACTED}`)
      .replace(NETWORK_BEARER_TOKEN_RE, `$1 ${STATUS_ERROR_REDACTED}`)
      .replace(NETWORK_GOOGLE_KEY_RE, STATUS_ERROR_REDACTED),
  ).replaceAll(/[\r\n\t]+/g, ' ').trim();
}

function boundNetworkMessage(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${sliceUtf16(text, 0, maxChars - 3)}...`;
}

function isKnownNetworkCode(code: string): boolean {
  if (NETWORK_TRANSPORT_EXACT_CODES.has(code)) return true;
  return NETWORK_TRANSPORT_CODE_PREFIXES.some((prefix) => code.startsWith(prefix));
}

function readSanitizedNetworkCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!NETWORK_CODE_IDENTIFIER_RE.test(trimmed)) return undefined;
  return trimmed;
}

function readSanitizedNetworkErrno(value: unknown): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value !== 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (NETWORK_CODE_IDENTIFIER_RE.test(trimmed)) return trimmed;
  }
  return undefined;
}

function readSanitizedNetworkSyscall(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return NETWORK_SYSCALL_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeNetworkHost(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return undefined;
  let candidate = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      return undefined;
    }
  } else {
    if (candidate.includes('@') || candidate.includes('/') || candidate.includes('?') || candidate.includes('#')) {
      return undefined;
    }
    if (candidate.startsWith('[')) {
      const closing = candidate.indexOf(']');
      if (closing <= 1) return undefined;
      candidate = candidate.slice(1, closing);
    } else {
      const colon = candidate.indexOf(':');
      if (colon !== -1 && colon === candidate.lastIndexOf(':') && /^\d+$/.test(candidate.slice(colon + 1))) {
        candidate = candidate.slice(0, colon);
      }
    }
  }
  if (!NETWORK_HOST_RE.test(candidate)) return undefined;
  if (redactNetworkErrorText(candidate) !== candidate) return undefined;
  return candidate;
}

function readNodeNamedHost(record: Record<string, unknown>): string | undefined {
  for (const key of ['hostname', 'host'] as const) {
    const host = sanitizeNetworkHost(record[key]);
    if (host !== undefined) return host;
  }
  return undefined;
}

function readNodeAddressHost(record: Record<string, unknown>): string | undefined {
  const address = sanitizeNetworkHost(record['address']);
  if (address !== undefined) return address;
  const socket = record['socket'];
  if (typeof socket === 'object' && socket !== null) {
    const remote = sanitizeNetworkHost((socket as Record<string, unknown>)['remoteAddress']);
    if (remote !== undefined) return remote;
  }
  return undefined;
}

function inferNetworkStage(
  code: string | undefined,
  syscall: string | undefined,
  errno: number | string | undefined,
  name: string | undefined,
  message: string | undefined,
): string | undefined {
  const hasTransportSignal =
    code !== undefined ||
    syscall !== undefined ||
    errno !== undefined ||
    name === 'SecureProxyConnectionError' ||
    (message !== undefined && (NETWORK_RE.test(message) || TIMEOUT_RE.test(message)));
  if (syscall === 'getaddrinfo' || code === 'ENOTFOUND' || code?.startsWith('EAI_')) return 'dns';
  if (name === 'SecureProxyConnectionError' || (hasTransportSignal && message !== undefined && /\bproxy\b/i.test(message))) return 'proxy';
  if (
    code?.startsWith('ERR_TLS_') ||
    code?.startsWith('ERR_SSL_') ||
    code?.startsWith('CERT_') ||
    code?.startsWith('UNABLE_TO_VERIFY_') ||
    code?.startsWith('DEPTH_ZERO_') ||
    code?.startsWith('SELF_SIGNED_') ||
    code === 'EPROTO' ||
    code === 'ERR_SSL_WRONG_VERSION_NUMBER' ||
    (hasTransportSignal && message !== undefined && /\b(?:tls|ssl|certificate|alpn|handshake)\b/i.test(message))
  ) {
    return 'tls';
  }
  if (code === 'UND_ERR_HEADERS_TIMEOUT') return 'headers';
  if (code === 'UND_ERR_BODY_TIMEOUT') return 'body';
  if (
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    syscall === 'connect' ||
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ENETDOWN' ||
    code === 'EHOSTDOWN'
  ) {
    return 'connect';
  }
  if (
    code === 'UND_ERR_SOCKET' ||
    code === 'UND_ERR_CLOSED' ||
    code === 'ECONNRESET' ||
    code === 'WSAECONNRESET' ||
    code === 'ECONNABORTED' ||
    code === 'EPIPE' ||
    syscall === 'read' ||
    syscall === 'write'
  ) {
    return 'socket';
  }
  if (code === 'ETIMEDOUT' || code === 'WSAETIMEDOUT' || code === 'UND_ERR_ABORTED') return 'timeout';
  return undefined;
}

function formatNetworkHop(
  code: string | undefined,
  syscall: string | undefined,
  errno: number | string | undefined,
  message: string | undefined,
): string | undefined {
  const meta: string[] = [];
  if (syscall !== undefined) meta.push(syscall);
  if (errno !== undefined) meta.push(`errno ${errno}`);
  const metaSuffix = meta.length > 0 ? ` (${meta.join(', ')})` : '';
  const informative = message !== undefined && !GENERIC_NETWORK_MESSAGES.has(message.toLowerCase()) ? message : undefined;
  if (code !== undefined && informative !== undefined) {
    return informative.includes(code)
      ? `${boundNetworkMessage(informative, 140)}${metaSuffix}`
      : `${code}${metaSuffix}: ${boundNetworkMessage(informative, 140)}`;
  }
  if (code !== undefined) return `${code}${metaSuffix}`;
  if (informative !== undefined) return `${boundNetworkMessage(informative, 140)}${metaSuffix}`;
  return undefined;
}

/** Extracts sanitized, bounded network diagnostic details by walking an error's cause and AggregateError chains. */
export function extractNetworkErrorDetails(
  error: unknown,
  options?: { readonly includeCauseMessageWithoutSignals?: boolean },
): NetworkErrorDetails | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const visited = new Set<object>();
  const queue: Array<{ readonly node: unknown; readonly depth: number }> = [{ node: error, depth: 0 }];
  const knownCodes: string[] = [];
  const otherCodes: string[] = [];
  const causeChain: string[] = [];
  let errno: number | string | undefined;
  let syscall: string | undefined;
  let namedHost: string | undefined;
  let addressHost: string | undefined;
  let stage: string | undefined;
  let causeMessage: string | undefined;
  let processed = 0;

  while (queue.length > 0 && processed < MAX_NETWORK_CAUSE_NODES) {
    const entry = queue.shift()!;
    const current = entry.node;
    if (typeof current !== 'object' || current === null || visited.has(current)) continue;
    visited.add(current);
    processed += 1;

    const record = current as Record<string, unknown>;
    const isError2Node = current instanceof Error2;
    const nodeCode = isError2Node ? undefined : readSanitizedNetworkCode(record['code']);
    const nodeErrno = isError2Node ? undefined : readSanitizedNetworkErrno(record['errno']);
    const nodeSyscall = isError2Node ? undefined : readSanitizedNetworkSyscall(record['syscall']);
    const nodeNamedHost = isError2Node ? undefined : readNodeNamedHost(record);
    const nodeAddressHost = isError2Node ? undefined : readNodeAddressHost(record);
    const nodeName = typeof record['name'] === 'string' ? record['name'] : undefined;
    const rawMsg = current instanceof Error
      ? current.message
      : typeof record['message'] === 'string'
        ? record['message']
        : undefined;
    const cleanedMsg = rawMsg !== undefined && rawMsg.trim().length > 0 ? redactNetworkErrorText(rawMsg) : undefined;

    if (nodeCode !== undefined) {
      if (isKnownNetworkCode(nodeCode)) {
        if (!knownCodes.includes(nodeCode)) knownCodes.push(nodeCode);
      } else if (!otherCodes.includes(nodeCode)) {
        otherCodes.push(nodeCode);
      }
    }
    if (nodeErrno !== undefined && errno === undefined) errno = nodeErrno;
    if (nodeSyscall !== undefined && syscall === undefined) syscall = nodeSyscall;
    if (nodeNamedHost !== undefined && namedHost === undefined) namedHost = nodeNamedHost;
    if (nodeAddressHost !== undefined && addressHost === undefined) addressHost = nodeAddressHost;

    const inferredStage = isError2Node
      ? undefined
      : inferNetworkStage(nodeCode, nodeSyscall, nodeErrno, nodeName, cleanedMsg);
    if (inferredStage !== undefined && stage === undefined) stage = inferredStage;

    if (
      !isError2Node &&
      cleanedMsg !== undefined &&
      cleanedMsg.length > 0 &&
      !GENERIC_NETWORK_MESSAGES.has(cleanedMsg.toLowerCase())
    ) {
      causeMessage = boundNetworkMessage(cleanedMsg, MAX_NETWORK_CAUSE_MESSAGE_CHARS);
    }

    if (!isError2Node && causeChain.length < MAX_NETWORK_CAUSE_CHAIN) {
      const hop = formatNetworkHop(nodeCode, nodeSyscall, nodeErrno, cleanedMsg);
      if (hop !== undefined && !causeChain.includes(hop)) {
        causeChain.push(hop);
      }
    }

    if (entry.depth >= MAX_NETWORK_CAUSE_DEPTH) continue;
    if ('cause' in record && record['cause'] !== undefined) {
      queue.push({ node: record['cause'], depth: entry.depth + 1 });
    }
    if (Array.isArray(record['errors'])) {
      for (const nested of record['errors']) {
        queue.push({ node: nested, depth: entry.depth + 1 });
      }
    }
    if (record['error'] instanceof Error) {
      queue.push({ node: record['error'], depth: entry.depth + 1 });
    }
  }

  const codes = [...knownCodes, ...otherCodes];
  const host = namedHost ?? addressHost;
  const hasStructuredSignal =
    codes.length > 0 ||
    errno !== undefined ||
    syscall !== undefined ||
    host !== undefined ||
    stage !== undefined;
  if (!hasStructuredSignal && options?.includeCauseMessageWithoutSignals !== true) {
    return undefined;
  }

  const result: { -readonly [K in keyof NetworkErrorDetails]: NetworkErrorDetails[K] } = {};
  if (codes.length > 0) {
    result.networkErrorCode = codes[0];
    result.networkErrorCodes = codes;
  }
  if (errno !== undefined) result.networkErrorErrno = errno;
  if (syscall !== undefined) result.networkErrorSyscall = syscall;
  if (host !== undefined) result.networkErrorHost = host;
  if (stage !== undefined) result.networkErrorStage = stage;
  if (causeMessage !== undefined) result.networkErrorCauseMessage = causeMessage;
  if (causeChain.length > 0) result.networkErrorCauseChain = causeChain;

  return Object.keys(result).length > 0 ? result : undefined;
}

/** Reports whether an error or its cause chain carries a recognized transport/socket/TLS/DNS error code. */
export function hasNetworkErrorCode(error: unknown): boolean {
  const details = extractNetworkErrorDetails(error);
  return details?.networkErrorCodes?.some(isKnownNetworkCode) === true;
}

/** Reports whether an error or its cause chain carries a recognized transport timeout error code. */
export function hasNetworkTimeoutCode(error: unknown): boolean {
  const details = extractNetworkErrorDetails(error);
  return details?.networkErrorCodes?.some((code) => NETWORK_TIMEOUT_CODES.has(code)) === true;
}

function formatNetworkErrorMessage(baseMessage: string, details: NetworkErrorDetails | undefined): string {
  const sanitizedBase = redactNetworkErrorText(baseMessage);
  if (details === undefined) return truncateStatusErrorMessage(sanitizedBase);
  const tokens: string[] = [];
  if (details.networkErrorCodes !== undefined && details.networkErrorCodes.length > 0) {
    const missingCodes = details.networkErrorCodes.filter((code) => !sanitizedBase.includes(code));
    if (missingCodes.length > 0) tokens.push(missingCodes.join(' / '));
  }
  if (details.networkErrorSyscall !== undefined && !sanitizedBase.includes(`syscall=${details.networkErrorSyscall}`)) {
    tokens.push(`syscall=${details.networkErrorSyscall}`);
  }
  if (details.networkErrorErrno !== undefined && !sanitizedBase.includes(`errno=${details.networkErrorErrno}`)) {
    tokens.push(`errno=${details.networkErrorErrno}`);
  }
  if (details.networkErrorHost !== undefined && !sanitizedBase.includes(details.networkErrorHost)) {
    tokens.push(`host=${details.networkErrorHost}`);
  }
  if (details.networkErrorStage !== undefined && !sanitizedBase.includes(`stage=${details.networkErrorStage}`)) {
    tokens.push(`stage=${details.networkErrorStage}`);
  }
  const causeDetail =
    details.networkErrorCauseMessage !== undefined &&
    !sanitizedBase.includes(details.networkErrorCauseMessage)
      ? details.networkErrorCauseMessage
      : undefined;
  if (tokens.length === 0 && causeDetail === undefined) {
    return truncateStatusErrorMessage(sanitizedBase);
  }
  const summary =
    tokens.length > 0 && causeDetail !== undefined
      ? `${tokens.join(', ')}: ${causeDetail}`
      : tokens.length > 0
        ? tokens.join(', ')
        : causeDetail!;
  return truncateStatusErrorMessage(`${sanitizedBase} (${summary})`);
}

/** Creates an `APIConnectionError` that preserves the original cause chain and attaches sanitized network diagnostics. */
export function createConnectionError(error: unknown, fallbackMessage = 'Connection error.'): APIConnectionError {
  const baseMessage = error instanceof Error && error.message.trim().length > 0 ? error.message : fallbackMessage;
  const details = extractNetworkErrorDetails(error, { includeCauseMessageWithoutSignals: true });
  const message = formatNetworkErrorMessage(baseMessage, details);
  const cause = typeof error === 'object' && error !== null ? error : undefined;
  return new APIConnectionError(message, {
    cause,
    details: details === undefined ? undefined : { ...details },
  });
}

/** Creates an `APITimeoutError` that preserves the original cause chain and attaches sanitized network diagnostics. */
export function createTimeoutError(error: unknown, fallbackMessage = 'Request timed out.'): APITimeoutError {
  const baseMessage = error instanceof Error && error.message.trim().length > 0 ? error.message : fallbackMessage;
  const details = extractNetworkErrorDetails(error, { includeCauseMessageWithoutSignals: true });
  const message = formatNetworkErrorMessage(baseMessage, details);
  const cause = typeof error === 'object' && error !== null ? error : undefined;
  return new APITimeoutError(message, {
    cause,
    details: details === undefined ? undefined : { ...details },
  });
}

/** Extracts flat, redacted network diagnostic fields from an error and its cause chain for structured warn logs. */
export function networkErrorLogFields(error: unknown): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const keys = [
    'networkErrorCode',
    'networkErrorCodes',
    'networkErrorErrno',
    'networkErrorSyscall',
    'networkErrorHost',
    'networkErrorStage',
    'networkErrorCauseMessage',
  ] as const;
  const visited = new Set<object>();
  let current: unknown = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    const meta = providerErrorMetadata(current);
    for (const key of keys) {
      if (fields[key] === undefined && meta[key] !== undefined) {
        fields[key] = meta[key];
      }
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  if (Object.keys(fields).length === 0) {
    const extracted = extractNetworkErrorDetails(error);
    if (extracted !== undefined) {
      for (const key of keys) {
        if (extracted[key] !== undefined) fields[key] = extracted[key];
      }
    }
  }
  return fields;
}

export function classifyBaseApiError(errorOrMessage: unknown): ChatProviderError {
  if (typeof errorOrMessage === 'string') {
    if (TIMEOUT_RE.test(errorOrMessage)) {
      return new APITimeoutError(errorOrMessage);
    }
    if (NETWORK_RE.test(errorOrMessage)) {
      return new APIConnectionError(errorOrMessage);
    }
    return new ChatProviderError(`Error: ${errorOrMessage}`);
  }
  const message = errorOrMessage instanceof Error ? errorOrMessage.message : String(errorOrMessage);
  const details = extractNetworkErrorDetails(errorOrMessage);
  const hasTimeoutCode = details?.networkErrorCodes?.some((code) => NETWORK_TIMEOUT_CODES.has(code)) === true;
  if (TIMEOUT_RE.test(message) || hasTimeoutCode) {
    return createTimeoutError(errorOrMessage, message);
  }
  if (NETWORK_RE.test(message) || details?.networkErrorCodes?.some(isKnownNetworkCode) === true) {
    return createConnectionError(errorOrMessage, message);
  }
  const cause = typeof errorOrMessage === 'object' && errorOrMessage !== null ? errorOrMessage : undefined;
  const wrapped = new ChatProviderError(
    details === undefined ? `Error: ${message}` : formatNetworkErrorMessage(`Error: ${message}`, details),
    undefined,
    { cause, details: details === undefined ? undefined : { ...details } },
  );
  return cause !== undefined && !(cause instanceof Error2) ? markOpaqueCauseBoundary(wrapped) : wrapped;
}

const CONTEXT_OVERFLOW_MESSAGE_PATTERNS = [
  /context[ _-]?length/,
  /(?:context[ _-]?window.*exceed|exceed.*context[ _-]?window)/,
  /maximum context/,
  /maximum prompt length/,
  /context size/,
  /reduce the length/,
  /exceed(?:ed|s|ing)?\s+(?:the\s+)?max(?:imum)?\s+tokens?/,
  /(?:too many tokens.*(?:prompt|input|context)|(?:prompt|input|context).*too many tokens)/,
  /prompt is too long.*maximum/,
  /input token count.*exceeds?.*maximum number of tokens/,
  /request.*exceed(?:ed|s|ing)?.*model token limit/,
] as const;

const PROVIDER_RATE_LIMIT_MESSAGE_PATTERNS = [
  /(?:apistatuserror.*429|429.*apistatuserror)/,
  /429.*too many requests/,
  /too many requests/,
  /provider\.rate_limit/,
  /reached .*max rpm/,
  /rate[ _-]?limit(?:ed)?/,
  /rate-limited/,
] as const;

const PROVIDER_OVERLOAD_MESSAGE_PATTERNS = [/overload/] as const;

const THINKING_EFFORT_CONFIG_DOCS_URL =
  'https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#thinking';

const THINKING_EFFORT_STATUS_MESSAGE_PATTERNS = [
  /reasoning[_ .-]?effort/,
  /thinking[_ .-]?effort/,
  /output_config[\s\S]*effort/,
  /unsupported[\s\S]*effort/,
  /invalid[\s\S]*effort/,
] as const;

function appendThinkingEffortConfigHint(statusCode: number, message: string): string {
  if (statusCode !== 400 && statusCode !== 422) return message;
  const lowerMessage = message.toLowerCase();
  if (!THINKING_EFFORT_STATUS_MESSAGE_PATTERNS.some((pattern) => pattern.test(lowerMessage))) {
    return message;
  }
  if (message.includes(THINKING_EFFORT_CONFIG_DOCS_URL)) return message;
  return `${message}

The provider rejected the configured thinking effort. Non-Kimi providers receive effort strings without client-side mapping; choose an effort supported by the selected model. For Kimi models, check support_efforts and default_effort. See ${THINKING_EFFORT_CONFIG_DOCS_URL}`;
}

const STATUS_ERROR_BODY_SNIPPET_MAX_CHARS = 500;
const STATUS_ERROR_MESSAGE_MAX_CHARS = 700;
const STATUS_ERROR_REDACTED = '[REDACTED]';
const STATUS_ERROR_SENSITIVE_KEY =
  /^(?:api[_-]?key|authorization|secret|password|token|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|bearer)$/i;
const STATUS_ERROR_SENSITIVE_KEY_SUFFIX = /(?:^|_)(?:api_key|authorization|secret|password|token|bearer)$/i;
const STATUS_ERROR_SENSITIVE_KEY_NAME =
  'access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|api[_-]?key|password|secret|token';
const STATUS_ERROR_SK_TOKEN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const STATUS_ERROR_AUTHORIZATION = /\b(Authorization)(\s*[=:]\s*)(.*)$/gim;
const STATUS_ERROR_KEY_VALUE = new RegExp(
  String.raw`\b((?:${STATUS_ERROR_SENSITIVE_KEY_NAME}))(\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)`,
  'gi',
);
const STATUS_ERROR_JSON_SECRET = new RegExp(
  String.raw`("?)((?:${STATUS_ERROR_SENSITIVE_KEY_NAME}|authorization))\1\s*:\s*(")(?:\\.|[^"\\])*(")`,
  'gi',
);

function truncateStatusErrorSnippet(text: string): string {
  if (text.length <= STATUS_ERROR_BODY_SNIPPET_MAX_CHARS) return text;
  return `${sliceUtf16(text, 0, STATUS_ERROR_BODY_SNIPPET_MAX_CHARS)}...`;
}

function truncateStatusErrorMessage(text: string): string {
  if (text.length <= STATUS_ERROR_MESSAGE_MAX_CHARS) return text;
  return `${sliceUtf16(text, 0, STATUS_ERROR_MESSAGE_MAX_CHARS - 3)}...`;
}

function isSensitiveStatusErrorKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll('-', '_');
  return STATUS_ERROR_SENSITIVE_KEY.test(normalized) || STATUS_ERROR_SENSITIVE_KEY_SUFFIX.test(normalized);
}

function redactInlineMedia(text: string): string {
  return text.replaceAll(/\bdata:[^,\s"'<>]*;base64,[a-z0-9+/_=-]+/gi, mediaUrlKey);
}

function redactSensitiveText(text: string): string {
  return redactInlineMedia(text)
    .replace(STATUS_ERROR_SK_TOKEN, STATUS_ERROR_REDACTED)
    .replace(STATUS_ERROR_AUTHORIZATION, `$1$2${STATUS_ERROR_REDACTED}`)
    .replace(STATUS_ERROR_JSON_SECRET, `$1$2$1: $3${STATUS_ERROR_REDACTED}$4`)
    .replace(STATUS_ERROR_KEY_VALUE, `$1$2${STATUS_ERROR_REDACTED}`);
}

function redactSensitiveValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map(redactSensitiveValue);
  if (typeof value !== 'object' || value === null) return value;
  const redacted: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    redacted[key] = isSensitiveStatusErrorKey(key) ? STATUS_ERROR_REDACTED : redactSensitiveValue(nested);
  }
  return redacted;
}

function readObjectStringProp(value: object, key: string): string | undefined {
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw : undefined;
}

function readNestedErrorObject(value: object): object | undefined {
  const raw = (value as Record<string, unknown>)['error'];
  return typeof raw === 'object' && raw !== null ? raw : undefined;
}

/** Why the same provider request must not be sent again.
 *
 * `upstream` is an explicit boolean `retryable: false`, `budget` is an exhausted
 * attempt count, and `stream_terminal` is a provider-named terminal stream stop
 * on a stream event, SDK stream error, or HTTP error body. These stop same-request
 * retries. `local` also prevents hook continuation.
 */
export function sameRequestRetryProhibition(
  details: Readonly<Record<string, unknown>> | undefined,
): 'local' | 'upstream' | 'budget' | 'stream_terminal' | undefined {
  if (details === undefined) return undefined;
  if (details['execution'] === 'executed') return 'local';
  const unexhaustedLocalRetryVeto = details['retry'] === false && details['retry_exhausted'] !== true;
  const code = details['upstreamErrorCode'];
  if (typeof code === 'string' && NON_RETRYABLE_PROVIDER_CODES.has(code)) {
    if (code === 'antigravity_malformed_response') {
      return !unexhaustedLocalRetryVeto && isProviderNamedNonRetryableCode(details, code)
        ? 'stream_terminal'
        : 'local';
    }
    const namedByProvider = details['errorSource'] === 'provider_event' || details['errorSource'] === 'provider_http';
    return namedByProvider && !NON_CONTINUABLE_PROVIDER_CODES.has(code) ? 'stream_terminal' : 'local';
  }
  if (unexhaustedLocalRetryVeto) return 'local';
  if (details['retry'] === false && details['retry_exhausted'] === true) return 'budget';
  if (details['upstream_retryable'] === false) return 'upstream';
  return undefined;
}

/** Marks a parsed provider event's own failure, keeping its exact upstream code.
 *  Only an event the provider itself named qualifies; an HTTP status alone does not. */
export function markProviderEventError<T>(error: T, upstreamErrorCode?: string | null): T {
  const code = readProviderErrorIdentifier(upstreamErrorCode) ??
    providerErrorMetadata(error)['upstreamErrorCode'];
  if (typeof code !== 'string') return error;
  return attachErrorDetails(error, { errorSource: 'provider_event', upstreamErrorCode: code });
}

/** Keeps an HTTP failure's upstream code without treating it as a stream event. */
export function markProviderHttpError<T>(error: T, upstreamErrorCode?: string | null): T {
  const code = readProviderErrorIdentifier(upstreamErrorCode);
  if (code === null) return error;
  return attachErrorDetails(error, { errorSource: 'provider_http', upstreamErrorCode: code });
}

/** The exact upstream code of a provider event failure, when the provider named one. */
export function readProviderEventErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const details = providerErrorMetadata(error);
  if (details['errorSource'] !== 'provider_event') return undefined;
  return readProviderErrorIdentifier(details['upstreamErrorCode']) ?? undefined;
}

function providerErrorMetadata(error: unknown): Readonly<Record<string, unknown>> {
  if (typeof error !== 'object' || error === null) return {};
  const attached = readAttachedErrorDetails(error) ?? {};
  const declared = error instanceof Error2 ? error.details ?? {} : {};
  return { ...declared, ...attached };
}

/** Filters a provider identifier without retaining content or credentials. */
export function readProviderErrorIdentifier(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return null;
  const redacted = redactSensitiveText(value);
  return /^[A-Za-z0-9_.:-]+$/.test(redacted) ? redacted : null;
}

function readHeaderCaseInsensitive(headers: unknown, name: string): string | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(headerName: string): string | null }).get(name);
    return typeof value === 'string' ? value : undefined;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== wanted) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') {
      return value[0];
    }
    return undefined;
  }
  return undefined;
}

/** Parses the standard `x-should-retry` header boolean directive (`true` or `false`) case-insensitively. */
export function readExplicitUpstreamShouldRetry(headers: unknown): boolean | undefined {
  const raw = readHeaderCaseInsensitive(headers, 'x-should-retry');
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'false') return false;
  if (normalized === 'true') return true;
  return undefined;
}

function explicitUpstreamRetryDenied(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const error = readNestedErrorObject(body) ?? body;
  const record = error as Record<string, unknown>;
  return record['retryable'] === false || record['retry'] === false;
}

/** Records an explicit upstream retry directive from JSON `retryable: false` or HTTP `x-should-retry` without writing `retry: false`. */
export function noteExplicitUpstreamRetryDenial<T>(error: T, body: unknown, headers?: unknown): T {
  const shouldRetryHeader = readExplicitUpstreamShouldRetry(headers);
  if (shouldRetryHeader === false) {
    return attachErrorDetails(error, { upstream_retryable: false, upstream_should_retry: false });
  }
  if (explicitUpstreamRetryDenied(body)) {
    return attachErrorDetails(error, { upstream_retryable: false });
  }
  if (shouldRetryHeader === true) {
    return attachErrorDetails(error, { upstream_retryable: true, upstream_should_retry: true });
  }
  return error;
}

function readObjectScalarCode(value: object, key: string): string | undefined {
  const raw = (value as Record<string, unknown>)[key];
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return undefined;
}

const ALWAYS_CONSUMED_UPSTREAM_BODY_KEYS: ReadonlySet<string> = new Set([
  'retryable',
  'error',
]);

interface UpstreamMappingContext {
  readonly mappedType?: string | null;
  readonly mappedCode?: string | null;
  readonly mappedStatus?: number;
  readonly mappedRequestId?: string | null;
  readonly displayMessage?: string;
}

const PURE_REDACTED_RESIDUE = new RegExp(
  String.raw`^(?:${STATUS_ERROR_SENSITIVE_KEY_NAME}|authorization|bearer|basic)\s*[:=]?\s*$`,
  'i',
);

function isEmptyOrPurelyRedactedText(value: string): boolean {
  const redacted = redactSensitiveText(value);
  const withoutMarkers = redacted
    .replaceAll(STATUS_ERROR_REDACTED, '')
    .replaceAll(/[\0-\u001F\u007F\s]+/g, ' ')
    .trim();
  return withoutMarkers.length === 0 || PURE_REDACTED_RESIDUE.test(withoutMarkers);
}

function isUpstreamBodyFieldConsumed(
  key: string,
  value: unknown,
  context?: UpstreamMappingContext,
): boolean {
  if (ALWAYS_CONSUMED_UPSTREAM_BODY_KEYS.has(key)) return true;
  if (key === 'type') {
    if (typeof value !== 'string') return false;
    if (value === 'error' || isEmptyOrPurelyRedactedText(value)) return true;
    return (
      context?.mappedType !== undefined &&
      context.mappedType !== null &&
      redactSensitiveText(value) === context.mappedType
    );
  }
  if (key === 'status') {
    if (typeof value === 'number') {
      return context?.mappedStatus !== undefined && value === context.mappedStatus;
    }
    if (typeof value === 'string') {
      if (isEmptyOrPurelyRedactedText(value)) return true;
      return (
        context?.mappedType !== undefined &&
        context.mappedType !== null &&
        redactSensitiveText(value) === context.mappedType
      );
    }
    return false;
  }
  if (key === 'code') {
    if (typeof value === 'string') {
      if (isEmptyOrPurelyRedactedText(value)) return true;
      return (
        context?.mappedCode !== undefined &&
        context.mappedCode !== null &&
        redactSensitiveText(value) === context.mappedCode
      );
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (context?.mappedStatus !== undefined && value === context.mappedStatus) return true;
      return (
        context?.mappedCode !== undefined &&
        context.mappedCode !== null &&
        String(value) === context.mappedCode
      );
    }
    return false;
  }
  if (key === 'request_id') {
    if (typeof value !== 'string') return false;
    if (isEmptyOrPurelyRedactedText(value)) return true;
    return (
      context?.mappedRequestId !== undefined &&
      context.mappedRequestId !== null &&
      redactSensitiveText(value) === context.mappedRequestId
    );
  }
  if (key === 'message') {
    if (typeof value !== 'string') return false;
    if (isEmptyOrPurelyRedactedText(value)) return true;
    const redacted = redactSensitiveText(value).trim();
    if (context?.displayMessage === undefined) return false;
    return redactSensitiveText(context.displayMessage).includes(redacted);
  }
  if (typeof value === 'string' && isEmptyOrPurelyRedactedText(value)) {
    return true;
  }
  return false;
}

const STREAM_PROTOCOL_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'headers', 'sequence_number', 'text', 'thinking', 'redacted_thinking', 'reasoning',
  'reasoning_content', 'encrypted_content', 'delta', 'output', 'output_text',
]);

function extractUpstreamStructuredDetails(
  body: unknown,
  context: UpstreamMappingContext,
  protocolPayloadKeys?: ReadonlySet<string>,
): Readonly<Record<string, unknown>> | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const envelope = body as Record<string, unknown>;
  const nested = readNestedErrorObject(envelope);
  const error = (nested ?? envelope) as Record<string, unknown>;
  const extra: Record<string, unknown> = {};
  for (const source of nested === undefined ? [envelope] : [envelope, error]) {
    for (const [key, value] of Object.entries(source)) {
      if (isSensitiveStatusErrorKey(key) || protocolPayloadKeys?.has(key)) continue;
      if (value === undefined || value === null) continue;
      if (isUpstreamBodyFieldConsumed(key, value, context)) continue;
      extra[key] = redactSensitiveValue(value);
    }
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

/** Structured diagnostic metadata and sanitized upstream details retained from an SDK stream error without raw headers. */
export function providerStreamErrorDetails(
  body: unknown,
  requestId?: string | null,
  traceId?: string | null,
  displayMessage?: string,
): Readonly<Record<string, unknown>> {
  const envelope = typeof body === 'object' && body !== null ? body : undefined;
  const error = envelope === undefined ? undefined : (readNestedErrorObject(envelope) ?? envelope);
  const upstreamErrorType = readProviderErrorIdentifier(
    error === undefined
      ? undefined
      : (readObjectStringProp(error, 'type') ?? readObjectStringProp(error, 'status')),
  );
  const upstreamErrorCode = readProviderErrorIdentifier(
    error === undefined ? undefined : readObjectStringProp(error, 'code'),
  );
  const mappedRequestId =
    readProviderErrorIdentifier(requestId) ??
    readProviderErrorIdentifier(
      envelope === undefined
        ? undefined
        : (readObjectStringProp(envelope, 'request_id') ??
          (error === undefined ? undefined : readObjectStringProp(error, 'request_id'))),
    );
  const details: Record<string, unknown> = {
    errorSource: 'provider_stream',
    upstreamErrorType,
    upstreamErrorCode,
    requestId: mappedRequestId,
    traceId: readProviderErrorIdentifier(traceId),
  };
  const status = (error as Record<string, unknown> | undefined)?.['status'] ?? (envelope as Record<string, unknown> | undefined)?.['status'];
  const mappedStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
  if (mappedStatus !== undefined) details['upstreamStatus'] = mappedStatus;
  if (explicitUpstreamRetryDenied(body)) details['upstream_retryable'] = false;
  const upstreamDetails = extractUpstreamStructuredDetails(body, {
    mappedType: upstreamErrorType,
    mappedCode: upstreamErrorCode,
    mappedStatus,
    mappedRequestId,
    displayMessage,
  }, STREAM_PROTOCOL_PAYLOAD_KEYS);
  if (upstreamDetails !== undefined) details['upstreamDetails'] = upstreamDetails;
  if (hasRawBodyPermanentDenial(body)) details['upstream_permanent_denial'] = true;
  return details;
}

function extractStatusErrorBodyDetail(body: unknown, statusCode?: number): string | null {
  if (body === null || body === undefined) return null;
  const sanitized = redactSensitiveValue(body);
  if (typeof sanitized === 'string') {
    const trimmed = sanitized.trim();
    return trimmed.length === 0 ? null : trimmed;
  }
  if (typeof sanitized !== 'object' || sanitized === null) return null;

  let current: object | undefined = sanitized;
  for (let depth = 0; current !== undefined && depth < 4; depth += 1) {
    const nestedMessage = readObjectStringProp(current, 'message');
    if (nestedMessage !== undefined) {
      const trimmed = nestedMessage.trim();
      if (trimmed.length > 0) {
        const rawCode = readObjectScalarCode(current, 'code');
        const codeCandidate =
          rawCode !== undefined && rawCode !== String(statusCode) ? rawCode : undefined;
        const upstreamCode =
          codeCandidate ??
          readObjectStringProp(current, 'type') ??
          readObjectStringProp(current, 'status');
        return upstreamCode === undefined ? trimmed : `${upstreamCode}: ${trimmed}`;
      }
    }
    current = readNestedErrorObject(current);
  }

  try {
    const serialized = JSON.stringify(sanitized);
    if (serialized === undefined || serialized === '{}' || serialized === '[]') return null;
    return serialized;
  } catch {
    return null;
  }
}

function tryParseJsonValue(text: string): unknown {
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function messageContainsStatusErrorDetail(message: string, detail: string): boolean {
  if (message.includes(detail)) return true;
  const parsedDetail = tryParseJsonValue(detail);
  if (parsedDetail === undefined) return false;
  const brace = message.indexOf('{');
  const bracket = message.indexOf('[');
  const jsonStart = brace === -1 ? bracket : bracket === -1 ? brace : Math.min(brace, bracket);
  if (jsonStart < 0) return false;
  const parsedMessage = tryParseJsonValue(message.slice(jsonStart));
  if (parsedMessage === undefined) return false;
  try {
    return JSON.stringify(parsedMessage) === JSON.stringify(parsedDetail);
  } catch {
    return false;
  }
}

function statusPrefixOfJsonOnlyMessage(message: string): string | undefined {
  const start = message.search(/[{[]/);
  if (start < 0 || tryParseJsonValue(message.slice(start)) === undefined) return undefined;
  const prefix = message.slice(0, start).trim();
  return prefix === '' || /^\d{3}(?:\s+[A-Za-z][A-Za-z ]*)?$/.test(prefix) ? prefix : undefined;
}

function composeStatusErrorMessage(message: string, body: unknown, statusCode?: number): string {
  const redactedMessage = redactSensitiveText(message);
  const detail = extractStatusErrorBodyDetail(body, statusCode);
  let assembled = redactedMessage;
  const jsonOnlyPrefix = detail === null || tryParseJsonValue(detail) !== undefined
    ? undefined
    : statusPrefixOfJsonOnlyMessage(redactedMessage);
  if (detail !== null && jsonOnlyPrefix !== undefined) {
    const snippet = truncateStatusErrorSnippet(detail);
    assembled = jsonOnlyPrefix === '' ? snippet : `${jsonOnlyPrefix} ${snippet}`;
  } else if (detail !== null && !messageContainsStatusErrorDetail(redactedMessage, detail)) {
    const snippet = truncateStatusErrorSnippet(detail);
    if (!messageContainsStatusErrorDetail(redactedMessage, snippet)) {
      assembled = `${redactedMessage} — ${snippet}`;
    }
  }
  return truncateStatusErrorMessage(assembled);
}

function appendStatusErrorBodySnippet(statusCode: number, message: string, body: unknown): string {
  if (statusCode < 400) return message;
  return composeStatusErrorMessage(message, body, statusCode);
}

function attachUpstreamStatusBodyDetails<T extends APIStatusError>(error: T, body: unknown): T {
  if (typeof body !== 'object' || body === null) return error;
  const envelope = body as Record<string, unknown>;
  const nested = readNestedErrorObject(envelope) ?? envelope;
  const extra: Record<string, unknown> = {};
  const upstreamErrorType = readProviderErrorIdentifier(
    readObjectStringProp(nested, 'type') ??
      readObjectStringProp(nested, 'status') ??
      readObjectStringProp(envelope, 'type') ??
      readObjectStringProp(envelope, 'status'),
  );
  if (upstreamErrorType !== null) extra['upstreamErrorType'] = upstreamErrorType;
  const upstreamErrorCode = readProviderErrorIdentifier(
    readObjectStringProp(nested, 'code') ?? readObjectStringProp(envelope, 'code'),
  );
  if (upstreamErrorCode !== null) extra['upstreamErrorCode'] = upstreamErrorCode;
  const bodyRequestId = readProviderErrorIdentifier(readObjectStringProp(envelope, 'request_id') ?? readObjectStringProp(nested, 'request_id'));
  if (error.requestId === null && bodyRequestId !== null) extra['requestId'] = bodyRequestId;
  const upstreamDetails = extractUpstreamStructuredDetails(body, {
    mappedType: upstreamErrorType,
    mappedCode: upstreamErrorCode,
    mappedStatus: error.statusCode,
    mappedRequestId: error.requestId ?? bodyRequestId,
    displayMessage: error.message,
  });
  if (upstreamDetails !== undefined) extra['upstreamDetails'] = upstreamDetails;
  if (hasRawBodyPermanentDenial(body)) extra['upstream_permanent_denial'] = true;
  if (Object.keys(extra).length > 0) attachErrorDetails(error, extra);
  return error;
}

const PERMANENT_UPSTREAM_ERROR_TYPES: ReadonlySet<string> = new Set([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'billing_error',
  'request_too_large',
  'invalid_argument',
  'unauthenticated',
  'permission_denied',
  'not_found',
]);

/** Reports whether a normalized upstream error code or type denotes a permanent non-continuable fault. */
export function isPermanentUpstreamErrorIdentifier(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) return false;
  return (
    isSafetyProviderErrorCode(normalized) ||
    isStructuredQuotaExhaustedCode(normalized) ||
    isContextOverflowErrorCode(normalized) ||
    PERMANENT_UPSTREAM_ERROR_TYPES.has(normalized)
  );
}

function isClientErrorStatusCode(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 500;
}

function hasRawBodyPermanentDenial(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const envelope = body as Record<string, unknown>;
  const nested = readNestedErrorObject(envelope) as Record<string, unknown> | undefined;
  const deeper = nested === undefined ? undefined : (readNestedErrorObject(nested) as Record<string, unknown> | undefined);
  const sources = [envelope, ...(nested === undefined ? [] : [nested]), ...(deeper === undefined ? [] : [deeper])];
  for (const source of sources) {
    if (isClientErrorStatusCode(source['status']) || isClientErrorStatusCode(source['code'])) {
      return true;
    }
    for (const key of ['upstream_code', 'code', 'type', 'status'] as const) {
      if (isPermanentUpstreamErrorIdentifier(source[key])) return true;
    }
  }
  return false;
}

const STRUCTURED_QUOTA_EXHAUSTED_CODES: ReadonlySet<string> = new Set([
  'insufficient_quota',
  'exceeded_current_quota_error',
  'usage_limit_reached',
  'usage_not_included',
  'credit_balance_exhausted',
  'billing_hard_limit_reached',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

/** Matches standard machine error codes that indicate exhausted provider quota rather than transient rate limiting. */
export function isStructuredQuotaExhaustedCode(code: unknown): boolean {
  return typeof code === 'string' && STRUCTURED_QUOTA_EXHAUSTED_CODES.has(code);
}

function hasStructuredQuotaExhaustedCode(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const envelope = body as Record<string, unknown>;
  if (
    isStructuredQuotaExhaustedCode(envelope['code']) ||
    isStructuredQuotaExhaustedCode(envelope['type'])
  ) {
    return true;
  }
  const nested = readNestedErrorObject(envelope);
  if (nested === undefined) return false;
  const nestedRecord = nested as Record<string, unknown>;
  return (
    isStructuredQuotaExhaustedCode(nestedRecord['code']) ||
    isStructuredQuotaExhaustedCode(nestedRecord['type'])
  );
}

export function isContextOverflowErrorCode(code: string | null | undefined): boolean {
  return code === 'context_length_exceeded';
}

const REQUEST_TOO_LARGE_ERROR_CODES: ReadonlySet<string> = new Set([
  'request_too_large',
  'audio_too_large',
]);

export function isRequestTooLargeErrorCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && REQUEST_TOO_LARGE_ERROR_CODES.has(code);
}

function overflowCodeValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function hasStructuredRequestTooLargeCode(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const envelope = body as Record<string, unknown>;
  if (
    isRequestTooLargeErrorCode(overflowCodeValue(envelope['code'])) ||
    isRequestTooLargeErrorCode(overflowCodeValue(envelope['type']))
  ) {
    return true;
  }
  const nested = readNestedErrorObject(envelope);
  if (nested === undefined) return false;
  const nestedRecord = nested as Record<string, unknown>;
  return (
    isRequestTooLargeErrorCode(overflowCodeValue(nestedRecord['code'])) ||
    isRequestTooLargeErrorCode(overflowCodeValue(nestedRecord['type']))
  );
}

function hasStructuredContextOverflowCode(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const envelope = body as Record<string, unknown>;
  if (
    isContextOverflowErrorCode(overflowCodeValue(envelope['code'])) ||
    isContextOverflowErrorCode(overflowCodeValue(envelope['type']))
  ) {
    return true;
  }
  const nested = readNestedErrorObject(envelope);
  if (nested === undefined) return false;
  const nestedRecord = nested as Record<string, unknown>;
  return (
    isContextOverflowErrorCode(overflowCodeValue(nestedRecord['code'])) ||
    isContextOverflowErrorCode(overflowCodeValue(nestedRecord['type']))
  );
}

export function normalizeAPIStatusError(
  statusCode: number,
  message: string,
  requestId?: string | null,
  retryAfterMs?: number | null,
  traceId?: string | null,
  body?: unknown,
): APIStatusError {
  const displayMessage = appendStatusErrorBodySnippet(statusCode, message, body);
  if (statusCode === 429) {
    const error = hasStructuredQuotaExhaustedCode(body)
      ? new APIProviderQuotaExhaustedError(displayMessage, requestId, retryAfterMs, traceId)
      : new APIProviderRateLimitError(displayMessage, requestId, retryAfterMs, traceId);
    return attachUpstreamStatusBodyDetails(error, body);
  }
  if (isContextOverflowStatusError(statusCode, message) ||
    ((statusCode === 400 || statusCode === 413 || statusCode === 422) && hasStructuredContextOverflowCode(body))) {
    return attachUpstreamStatusBodyDetails(
      new APIContextOverflowError(statusCode, displayMessage, requestId, retryAfterMs, traceId),
      body,
    );
  }
  if (isRequestTooLargeStatusError(statusCode, message) ||
    ((statusCode === 400 || statusCode === 413) && hasStructuredRequestTooLargeCode(body))) {
    return attachUpstreamStatusBodyDetails(
      new APIRequestTooLargeError(statusCode, displayMessage, requestId, retryAfterMs, traceId),
      body,
    );
  }
  if (isProviderOverloadStatusError(statusCode, message)) {
    return attachUpstreamStatusBodyDetails(
      new APIProviderOverloadedError(statusCode, displayMessage, requestId, retryAfterMs, traceId),
      body,
    );
  }
  const hinted = appendThinkingEffortConfigHint(statusCode, displayMessage);
  return attachUpstreamStatusBodyDetails(
    new APIStatusError(
      statusCode,
      statusCode >= 400 ? truncateStatusErrorMessage(hinted) : hinted,
      requestId,
      retryAfterMs,
      traceId,
    ),
    body,
  );
}

const STRICT_NON_NEGATIVE_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const STRICT_NON_NEGATIVE_INTEGER_RE = /^\d+$/;

export function parseRetryAfterMs(headers: unknown): number | null {
  const rawMs = readHeaderCaseInsensitive(headers, 'retry-after-ms');
  if (rawMs !== undefined) {
    const trimmedMs = rawMs.trim();
    if (STRICT_NON_NEGATIVE_DECIMAL_RE.test(trimmedMs)) {
      const ms = Number(trimmedMs);
      if (Number.isFinite(ms) && ms > 0) return Math.max(1, Math.round(ms));
    }
  }
  const raw = readHeaderCaseInsensitive(headers, 'retry-after');
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!STRICT_NON_NEGATIVE_INTEGER_RE.test(trimmed)) return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds * 1000;
}

export function parseTraceId(headers: unknown): string | null {
  const raw = readHeaderCaseInsensitive(headers, 'x-trace-id');
  if (raw === undefined || raw.length === 0) return null;
  return raw;
}

export function isContextOverflowStatusError(statusCode: number, message: string): boolean {
  if (statusCode !== 400 && statusCode !== 413 && statusCode !== 422) return false;
  const lowerMessage = message.toLowerCase();
  return CONTEXT_OVERFLOW_MESSAGE_PATTERNS.some((pattern) => pattern.test(lowerMessage));
}

export function isProviderOverloadStatusError(statusCode: number, message: string): boolean {
  if (statusCode === 529) return true;
  if (statusCode !== 500 && statusCode !== 503) return false;
  const lowerMessage = message.toLowerCase();
  return PROVIDER_OVERLOAD_MESSAGE_PATTERNS.some((pattern) => pattern.test(lowerMessage));
}

const AUDIO_TOO_LARGE_MESSAGE_RE = /\b(?:audio_too_large|request_too_large)\b|combined audio input is too large/i;

export function isRequestTooLargeStatusError(statusCode: number, message = ''): boolean {
  if (isContextOverflowStatusError(statusCode, message)) return false;
  if (statusCode === 413) return true;
  return statusCode === 400 && AUDIO_TOO_LARGE_MESSAGE_RE.test(message);
}

const TOOL_EXCHANGE_ADJACENCY_MESSAGE_PATTERNS = [
  /tool_use[\s\S]*tool_result/,
  /tool_result[\s\S]*tool_use/,
  /unexpected\s+`?tool_result/,
  /tool_call_id[\s\S]*not found/,
  /role\s+['"`]?tool['"`]?\s+must be a response to a preceding message/,
  /assistant message with\s+['"`]?tool_calls['"`]?\s+must be followed by tool messages/,
  /tool_call_ids? did not have response messages/,
  /insufficient tool messages following/,
] as const;

export function isToolExchangeAdjacencyError(error: unknown): boolean {
  if (!(error instanceof APIStatusError)) return false;
  if (error instanceof APIContextOverflowError) return false;
  if (error.statusCode !== 400 && error.statusCode !== 422) return false;
  const lowerMessage = error.message.toLowerCase();
  return TOOL_EXCHANGE_ADJACENCY_MESSAGE_PATTERNS.some((pattern) => pattern.test(lowerMessage));
}

const STRUCTURAL_REQUEST_MESSAGE_PATTERNS = [
  /text content blocks must be non-empty/,
  /text content blocks must contain non-whitespace/,
  /first message must use the .*user.* role/,
  /roles must alternate/,
  /multiple .*(?:user|assistant).* roles in a row/,
  /tool_use[\s\S]*ids must be unique/,
  /message at position \d+ with role ['"`]?[a-z]+['"`]? must not be empty/,
] as const;

export function isRecoverableRequestStructureError(error: unknown): boolean {
  if (isToolExchangeAdjacencyError(error)) return true;
  if (!(error instanceof APIStatusError)) return false;
  if (error instanceof APIContextOverflowError) return false;
  if (error.statusCode !== 400 && error.statusCode !== 422) return false;
  const lowerMessage = error.message.toLowerCase();
  return STRUCTURAL_REQUEST_MESSAGE_PATTERNS.some((pattern) => pattern.test(lowerMessage));
}

export function isProviderRateLimitError(error: unknown): boolean {
  if (error instanceof APIProviderQuotaExhaustedError) return false;
  if (error instanceof APIProviderRateLimitError) return true;

  const statusCode = getStatusCode(error);
  if (statusCode !== undefined) return statusCode === 429;

  const lowerMessage = errorMessage(error).toLowerCase();
  return PROVIDER_RATE_LIMIT_MESSAGE_PATTERNS.some((pattern) => pattern.test(lowerMessage));
}

function getStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;

  const record = error as Record<string, unknown>;
  const statusCode = record['statusCode'];
  if (typeof statusCode === 'number') return statusCode;
  const status = record['status'];
  if (typeof status === 'number') return status;

  const response = record['response'];
  if (typeof response !== 'object' || response === null) return undefined;
  const responseRecord = response as Record<string, unknown>;
  const responseStatusCode = responseRecord['statusCode'];
  if (typeof responseStatusCode === 'number') return responseStatusCode;
  const responseStatus = responseRecord['status'];
  return typeof responseStatus === 'number' ? responseStatus : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type ApiErrorKind =
  | 'context_overflow'
  | 'overloaded'
  | 'rate_limit'
  | 'quota_exhausted'
  | 'auth'
  | '5xx_server'
  | '4xx_client'
  | 'network'
  | 'timeout'
  | 'empty_response'
  | 'other';

export interface ApiErrorClassification {
  readonly kind: ApiErrorKind;
  readonly statusCode?: number;
}

export function classifyApiError(error: unknown): ApiErrorClassification {
  const statusCode = getStatusCode(error);
  if (error instanceof APIContextOverflowError) return { kind: 'context_overflow', statusCode };
  if (error instanceof APIProviderOverloadedError) return { kind: 'overloaded', statusCode };
  if (error instanceof APIProviderQuotaExhaustedError) {
    return { kind: 'quota_exhausted', statusCode };
  }
  if (error instanceof APIStatusError) {
    if (isContextOverflowStatusError(error.statusCode, error.message)) {
      return { kind: 'context_overflow', statusCode };
    }
    if (error.statusCode === 429) return { kind: 'rate_limit', statusCode };
    if (error.statusCode === 529) return { kind: 'overloaded', statusCode };
    if (error.statusCode === 401 || error.statusCode === 403) return { kind: 'auth', statusCode };
    if (error.statusCode >= 500) return { kind: '5xx_server', statusCode };
    if (error.statusCode >= 400) return { kind: '4xx_client', statusCode };
  }
  if (error instanceof APIConnectionError) return { kind: 'network', statusCode };
  if (error instanceof APITimeoutError) return { kind: 'timeout', statusCode };
  if (error instanceof APIEmptyResponseError) return { kind: 'empty_response', statusCode };
  return { kind: 'other', statusCode };
}
