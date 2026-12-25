import { createHash } from 'node:crypto';
import OpenAI, { APIError as OpenAIAPIError, OpenAIError } from 'openai';

import { Error2, attachErrorDetails, markOpaqueCauseBoundary } from '#/_base/errors/errors';
import { addDiagnosticCount, attachStreamDiagnostics, createStreamDiagnostics, safeProviderFailureDetails, safeStreamDiagnostics, type StreamDiagnostics } from '#/kosong/contract/streamDiagnostics';
import {
  APIConnectionError,
  APIContextOverflowError,
  APIProviderOverloadedError,
  APIProviderQuotaExhaustedError,
  APIProviderRateLimitError,
  APIRequestTooLargeError,
  APIStatusError,
  ChatProviderError,
  ambiguousRequestDelivery,
  createAbortError,
  extractNetworkErrorDetails,
  isAbortError,
  isContextOverflowErrorCode,
  isContextOverflowStatusError,
  isRequestTooLargeErrorCode,
  isRequestTooLargeStatusError,
  isStructuredQuotaExhaustedCode,
  markProviderEventError,
  normalizeAPIStatusError,
  noteConfirmedRequestExecution,
  noteExecutedRequestDelivery,
  noteExplicitUpstreamRetryDenial,
  parseRetryAfterMs,
  parseTraceId,
  providerStreamErrorDetails,
  readExplicitUpstreamShouldRetry,
  readProviderErrorIdentifier,
  sanitizeStatusErrorMessage,
} from '#/kosong/contract/errors';
import { decodeValidatedBase64DataUrl } from '#/kosong/contract/dataUrl';
import {
  normalizeAudioMimeType,
  RESPONSES_AUDIO_CONTAINER_MIMES,
} from '#/kosong/contract/audioMime';
import type {
  ContentPart,
  ImageURLPart,
  Message,
  StreamedMessagePart,
  ToolCall,
} from '#/kosong/contract/message';
import { extractText, isToolDeclarationOnlyMessage, isVacuousContentPart, TRUNCATED_AUDIO_OMITTED_TEXT } from '#/kosong/contract/message';
import {
  DEFAULT_REPLAY_SCOPE_HEADERS,
  asNativeToolRequestPlan,
  computeNativeContentDigest,
  extractReplayScopeFromHeaders,
  formatNativeFactsForCrossModelContext,
  formatNativeReplayOrigin,
  readEffectiveMessageNativeFacts,
  sanitizeNativeRequestHeaders,
  serverToolUsageFromFacts,
  type MessageNativeReplay,
  type NativeFact,
  type NativeFactStatus,
  type NativeMaterializedImage,
  type NativeMediaMaterializer,
  type NativeServerToolUsage,
  type NativeSourceCitation,
  type NativeSummaryLimits,
} from '#/kosong/protocol/nativeTools';
import type {
  ChatProvider,
  FinishReason,
  GenerateOptions,
  ProviderRequestAuth,
  ResponseFormat,
  StreamedMessage,
  ThinkingEffort,
  ToolCallIdPolicy,
} from '#/kosong/contract/provider';
import type { Tool } from '#/kosong/contract/tool';
import { sanitizeTokenCount, type TokenUsage } from '#/kosong/contract/usage';
import type { RequestCompression } from '#/kosong/contract/requestCompression';
import type { ResponsesOutputProjection, ResponsesRequestTransport, ResponsesTransportDiagnostics, ResponsesWebSocketConfig } from '#/kosong/contract/responsesTransport';
import { hostedSearchHistory, hostedSearchOrigin, hostedSearchTools, isHostedSearchCall, projectHostedSearchCall } from './responses-hosted-search';
import { ResponsesWebSocketError } from './responses-websocket';
import { createRequestCompressionFetch, withRequestCompressionDelivery } from '../request-compression';
import { guardRequestDelivery } from '../request-delivery';
import { matchesProviderTarget } from '../../providerTarget';
import { ProtocolErrors } from '#/kosong/protocol/errors';
import { RequestIdentityErrors } from '#/kosong/requestIdentity/errors';

import {
  applyMissingProperties,
  convertOpenAIError,
  hasModelPrefix,
  isMediaPart,
  isOpenAIReasoningModel,
  OPENAI_REASONING_CAPABILITY,
  OPENAI_VISION_TOOL_CAPABILITY,
  OPENAI_VISION_TOOL_PREFIXES,
  TOOL_RESULT_MEDIA_PLACEHOLDER,
  TOOL_RESULT_MEDIA_PROMPT,
  type ToolMessageConversion,
} from './openai-common';
import {
  authPrincipalFingerprint,
  finalizeProviderRequestHeaders,
  mergeProviderRequestAuth,
  requestIdentityFetchForAuth,
  mergeRequestHeaders,
  requireProviderApiKey,
  resolveAuthBackedClient,
} from '../request-auth';
import { normalizeToolCallIdsForProvider, sanitizeOpenAIResponsesCallId } from '../tool-call-id';

function normalizeResponsesFinishReason(
  status: string | null | undefined,
  incompleteReason: string | null | undefined,
): { finishReason: FinishReason | null; rawFinishReason: string | null } {
  if (status === null || status === undefined) {
    return { finishReason: null, rawFinishReason: null };
  }
  if (status === 'completed') {
    return { finishReason: 'completed', rawFinishReason: 'completed' };
  }
  if (status === 'incomplete') {
    if (incompleteReason === 'max_output_tokens') {
      return { finishReason: 'truncated', rawFinishReason: 'max_output_tokens' };
    }
    if (incompleteReason === 'content_filter') {
      return { finishReason: 'filtered', rawFinishReason: 'content_filter' };
    }
    return {
      finishReason: 'other',
      rawFinishReason: incompleteReason ?? 'incomplete',
    };
  }
  if (status === 'failed') {
    return { finishReason: 'other', rawFinishReason: 'failed' };
  }
  return { finishReason: null, rawFinishReason: null };
}

type RawObject = Record<string, unknown>;

function sseTransportDiagnostics(): ResponsesTransportDiagnostics {
  return { transport: 'sse', webSocketCapabilities: false, webSocketCapabilityVersion: null, webSocketConnectionAgeMs: null };
}

const OPENAI_RESPONSES_TOOL_CALL_ID_POLICY: ToolCallIdPolicy = {
  normalize: (id) => sanitizeOpenAIResponsesCallId(id, 64),
  maxLength: 64,
};

type ResponseOutputItemView =
  | {
      type: 'message';
      itemId?: string;
      content: RawObject[];
    }
  | {
      type: 'function_call';
      itemId?: string;
      callId?: string;
      name?: string;
      arguments?: string | null;
    }
  | {
      type: 'reasoning';
      itemId?: string;
      encryptedContent?: string;
      summary: RawObject[];
    }
  | {
      type: 'other';
    };

function asRawObject(value: unknown): RawObject | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as RawObject;
}

function readTransportCauseHeaders(cause: unknown): unknown {
  const object = asRawObject(cause);
  if (object === null) return undefined;
  if (object['headers'] !== undefined) return object['headers'];
  const response = readObjectField(object, 'response');
  if (response?.['headers'] !== undefined) return response['headers'];
  const nested = readObjectField(object, 'error');
  if (nested?.['headers'] !== undefined) return nested['headers'];
  return undefined;
}

function transportStatusError(error: unknown): ChatProviderError | undefined {
  if ((error instanceof ResponsesWebSocketError || (error instanceof OpenAIAPIError && error.status !== undefined)) &&
    error.code === 'websocket_connection_limit_reached') {
    const failure = attachErrorDetails(new APIConnectionError(error.message), {
      ...providerStreamErrorDetails(error instanceof OpenAIAPIError ? error.error : undefined),
      errorSource: 'provider_event', nativeCode: error.code, upstreamErrorCode: error.code,
    });
    return withTransportExecution(failure, error instanceof ResponsesWebSocketError ? error.execution : undefined);
  }
  if (!(error instanceof ResponsesWebSocketError)) return undefined;
  if (error.status === undefined || error.status < 400 || error.status > 599) return undefined;
  const headers = error.headers ?? readTransportCauseHeaders(error.cause);
  const retryAfterMs = parseRetryAfterMs(headers);
  const traceId = parseTraceId(headers);
  const normalized = normalizeAPIStatusError(error.status, error.message, null, retryAfterMs, traceId, error.body);
  const failure = isContextOverflowErrorCode(error.code) || isContextOverflowErrorCode(error.errorType)
    ? new APIContextOverflowError(error.status, error.message, null, retryAfterMs, traceId)
    : !(normalized instanceof APIProviderQuotaExhaustedError) &&
        (isStructuredQuotaExhaustedCode(error.code) || isStructuredQuotaExhaustedCode(error.errorType))
      ? new APIProviderQuotaExhaustedError(normalized.message, null, retryAfterMs, traceId)
      : normalized;
  if (error.upstreamDetails !== undefined) attachErrorDetails(failure, { upstreamDetails: error.upstreamDetails });
  return withTransportExecution(
    noteExplicitUpstreamRetryDenial(
      attachErrorDetails(markProviderEventError(failure, error.code), {
        errorSource: 'provider_event', nativeCode: error.code,
      }),
      error.body ?? error,
      headers,
    ),
    error.execution,
  );
}

function withTransportRetryDenial(failure: ChatProviderError, error: unknown): ChatProviderError {
  return error instanceof ResponsesWebSocketError
    ? noteExplicitUpstreamRetryDenial(failure, error, error.headers ?? readTransportCauseHeaders(error.cause))
    : failure;
}

function withTransportExecution(failure: ChatProviderError, execution: string | undefined): ChatProviderError {
  if (execution === 'executed') noteConfirmedRequestExecution(failure);
  else attachErrorDetails(failure, { execution });
  return failure;
}

const RETRYABLE_WEBSOCKET_CLOSE_CODES = new Set([1000, 1001, 1006, 1011, 1012, 1013, 1014]);

function forwardedClosureError(body: unknown, message: string): ChatProviderError | undefined {
  const error = asRawObject(body);
  if (error?.['type'] !== 'websocket_close_error') return undefined;
  const code = readStringField(error, 'code');
  const closeCode = code !== undefined && /^[1-4]\d{3}$/.test(code) ? Number(code) : undefined;
  const retry = closeCode !== undefined && RETRYABLE_WEBSOCKET_CLOSE_CODES.has(closeCode);
  return attachErrorDetails(retry ? new APIConnectionError(message) : new ChatProviderError(message), {
    websocketCloseCode: closeCode, retry,
  });
}

function transportClosureError(error: unknown): ChatProviderError | undefined {
  if (!(error instanceof ResponsesWebSocketError) ||
    (error.code !== 'responses_websocket_closed_before_terminal' && error.code !== 'responses_websocket_handshake_closed')) return undefined;
  const closeCode = error.status;
  const retry = closeCode === undefined || RETRYABLE_WEBSOCKET_CLOSE_CODES.has(closeCode);
  const message = closeCode === undefined ? error.message : `${error.message} (code ${closeCode})`;
  const networkDetails = extractNetworkErrorDetails(error);
  const options = {
    cause: error,
    details: networkDetails === undefined ? undefined : { ...networkDetails },
  };
  return attachErrorDetails(
    retry
      ? new APIConnectionError(message, options)
      : markOpaqueCauseBoundary(new ChatProviderError(message, undefined, options)),
    { nativeCode: error.code, websocketCloseCode: closeCode, retry },
  );
}

function transportLocalError(error: unknown): ChatProviderError | undefined {
  if (!(error instanceof ResponsesWebSocketError) || ![
    'invalid_request', 'unsupported_control', 'responses_ws_capabilities_unsupported',
    'responses_websocket_disposed', 'responses_websocket_retired', 'responses_websocket_inflight',
    'responses_websocket_frame_too_large', 'responses_websocket_protocol',
  ].includes(error.code)) return undefined;
  return attachErrorDetails(new ChatProviderError(error.message), { nativeCode: error.code, retry: false });
}

function readStringField(object: RawObject, key: string): string | undefined {
  const value = object[key];
  return typeof value === 'string' ? value : undefined;
}

function hasOwn(object: RawObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function readNullableStringField(object: RawObject, key: string): string | null | undefined {
  const value = object[key];
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function readNumberField(object: RawObject, key: string): number | undefined {
  const value = object[key];
  return typeof value === 'number' ? value : undefined;
}

function readObjectField(object: RawObject, key: string): RawObject | undefined {
  return asRawObject(object[key]) ?? undefined;
}

function readObjectArrayField(object: RawObject, key: string): RawObject[] | undefined {
  const value = object[key];
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => {
    const objectItem = asRawObject(item);
    return objectItem === null ? [] : [objectItem];
  });
}

function failResponsesDecode(context: string, detail: string): never {
  throw new ChatProviderError(`OpenAI Responses decode error: ${context} ${detail}`);
}

function requireStringField(object: RawObject, key: string, context: string): string {
  const value = readStringField(object, key);
  if (value === undefined) {
    failResponsesDecode(`${context}.${key}`, 'must be a string.');
  }
  return value;
}

function requireObjectField(object: RawObject, key: string, context: string): RawObject {
  const value = readObjectField(object, key);
  if (value === undefined) {
    failResponsesDecode(`${context}.${key}`, 'must be an object.');
  }
  return value;
}

function readResponseOutputItem(value: unknown, context: string): ResponseOutputItemView {
  const item = asRawObject(value);
  if (item === null) {
    failResponsesDecode(context, 'must be an object.');
  }

  const type = requireStringField(item, 'type', context);

  if (type === 'message') {
    return {
      type,
      itemId: readStringField(item, 'id'),
      content: readObjectArrayField(item, 'content') ?? [],
    };
  }

  if (type === 'function_call') {
    return {
      type,
      itemId: readStringField(item, 'id'),
      callId: readStringField(item, 'call_id'),
      name: readStringField(item, 'name'),
      arguments: readNullableStringField(item, 'arguments'),
    };
  }

  if (type === 'reasoning') {
    return {
      type,
      itemId: readStringField(item, 'id'),
      encryptedContent: readStringField(item, 'encrypted_content'),
      summary: readObjectArrayField(item, 'summary') ?? [],
    };
  }

  return { type: 'other' };
}

function responseStreamIndex(
  itemId: string | undefined,
  outputIndex: number | undefined,
): string | number | undefined {
  return itemId ?? outputIndex;
}

function formatResponseStreamIndex(streamIndex: string | number | undefined): string {
  return streamIndex === undefined ? '<unindexed>' : String(streamIndex);
}

function requireFunctionCallName(item: { name?: string }): string {
  if (item.name === undefined) {
    throw new ChatProviderError('OpenAI Responses function_call item is missing a name.');
  }
  return item.name;
}

function functionCallId(callId: string | undefined): string {
  return callId === undefined || callId.length === 0 ? crypto.randomUUID() : callId;
}

function formatResponsesErrorEvent(
  code: string | null,
  message: string,
  param: string | null,
): string {
  const codeText = code ?? 'unknown';
  const paramText = param === null || param.trim().length === 0 ? '' : ` (param: ${param})`;
  return `${codeText}: ${message}${paramText}`;
}

const EMBEDDED_STATUS_CODE_RE = /\bstatus_code\s*[:=]\s*(\d{3})\b/;

function readEmbeddedStatusCode(message: string): number | undefined {
  const match = EMBEDDED_STATUS_CODE_RE.exec(message);
  return match === null ? undefined : Number(match[1]);
}

function isPermanentResponsesRequestError(code: unknown, type: unknown): boolean {
  if (typeof code === 'string' && isRequestTooLargeErrorCode(code)) return false;
  return code === 'invalid_encrypted_content'
    || (type === 'invalid_request_error' && code !== 'invalid_request' && code !== 'rate_limit_exceeded');
}

function sdkResponsesRequestError(
  error: unknown,
  convertErrorHook?: (error: unknown) => ChatProviderError | undefined,
): ChatProviderError | undefined {
  if (!(error instanceof OpenAIAPIError) || error.status !== undefined || error.error === undefined) return undefined;
  const raw = asRawObject('sseEnvelope' in error ? error.sseEnvelope : error.error);
  if (raw === null) return undefined;
  const body = readObjectField(raw, 'error') ?? raw;
  const code = readNullableStringField(body, 'code') ?? (typeof error.code === 'string' ? error.code : null);
  const message = readStringField(body, 'message') ?? error.message;
  const param = readNullableStringField(body, 'param') ?? (typeof error.param === 'string' ? error.param : null);
  return errorFromOpenAIResponsesEvent('OpenAI Responses stream error', code, message, param, {
    rawEvent: raw,
    hookInput: error,
    convertErrorHook,
    requestId: error.requestID ?? null,
    traceId: parseTraceId(error.headers),
    headers: error.headers,
  });
}

function errorFromOpenAIResponsesEvent(
  prefix: string,
  code: string | null,
  message: string,
  param: string | null,
  options?: {
    readonly rawEvent?: unknown;
    readonly hookInput?: unknown;
    readonly convertErrorHook?: (error: unknown) => ChatProviderError | undefined;
    readonly requestId?: string | null;
    readonly traceId?: string | null;
    readonly headers?: unknown;
  },
): ChatProviderError {
  const formatted = formatResponsesErrorEvent(code, message, param);
  const fullMessage = sanitizeStatusErrorMessage(`${prefix}: ${formatted}`);
  const raw = asRawObject(options?.rawEvent);
  const failedResponse = raw === null ? undefined : readObjectField(raw, 'response');
  const body = failedResponse === undefined
    ? (raw === null ? null : readObjectField(raw, 'error') ?? raw)
    : readObjectField(failedResponse, 'error');
  const bodyObj = asRawObject(body);
  const rawType = bodyObj === null ? undefined : readStringField(bodyObj, 'type');
  const layers = [bodyObj, failedResponse, raw].filter((layer) => layer !== null && layer !== undefined);
  const statuses = layers.flatMap((layer) => [layer['status'], layer['statusCode'], layer['status_code']])
    .filter((status): status is number => typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600);
  const execution = layers.some((layer) => layer['execution'] === 'executed') ? 'executed'
    : layers.some((layer) => layer['execution'] === 'not_executed') ? 'not_executed' : undefined;
  const headers = [...layers.map((layer) => layer['headers']), options?.headers];
  const retryAfterMs = headers.map(parseRetryAfterMs).find((delay) => delay !== null && delay > 0) ?? null;
  const retryHeaders = headers.find((value) => readExplicitUpstreamShouldRetry(value) === false)
    ?? headers.find((value) => readExplicitUpstreamShouldRetry(value) === true);
  const retryDenied = layers.some((layer) => layer['retryable'] === false || layer['retry'] === false);
  const requestId = options?.requestId ?? (raw === null ? null : readNullableStringField(raw, 'request_id') ?? null);
  const traceId = options?.traceId ?? readProviderErrorIdentifier(headers.map(parseTraceId).find((id) => id !== null));
  const withEventDetails = (error: ChatProviderError): ChatProviderError => {
    const metadata = providerStreamErrorDetails({
      error: body ?? { type: 'error', code },
      request_id: raw?.['request_id'],
    }, requestId, traceId, error.message);
    const failure = noteExplicitUpstreamRetryDenial(attachErrorDetails(markProviderEventError(error, code), {
      ...metadata,
      ...Object.fromEntries(Object.entries(safeProviderFailureDetails(error.details)).filter(([, value]) => value !== null)),
      errorSource: 'provider_event',
    }), retryDenied ? { retryable: false } : body, retryHeaders);
    return execution === undefined ? failure : withTransportExecution(failure, execution);
  };
  if (code === 'websocket_connection_limit_reached') {
    return withEventDetails(attachErrorDetails(new APIConnectionError(fullMessage), { nativeCode: code }));
  }
  const hooked = options?.convertErrorHook?.(options.hookInput ?? options.rawEvent ?? { code, message, param });
  if (hooked !== undefined) {
    if (isPermanentResponsesRequestError(code, rawType)) attachErrorDetails(hooked, { retry: false });
    return withEventDetails(hooked);
  }
  const closure = forwardedClosureError(body, fullMessage);
  if (closure !== undefined) return withEventDetails(closure);
  const embeddedStatus = readEmbeddedStatusCode(message);
  const tooLarge = statuses.includes(413) || embeddedStatus === 413;
  const status = tooLarge ? 413 : statuses[0] ?? 400;
  if (isContextOverflowErrorCode(code) || isContextOverflowErrorCode(rawType) || isContextOverflowStatusError(status, message)) {
    return withEventDetails(new APIContextOverflowError(status, fullMessage, requestId, retryAfterMs, traceId));
  }
  if (isStructuredQuotaExhaustedCode(code) || isStructuredQuotaExhaustedCode(rawType)) {
    return withEventDetails(new APIProviderQuotaExhaustedError(fullMessage, requestId, retryAfterMs, traceId));
  }
  if (isRequestTooLargeErrorCode(code) || isRequestTooLargeErrorCode(rawType) || tooLarge || isRequestTooLargeStatusError(status, message)) {
    return withEventDetails(
      new APIRequestTooLargeError(tooLarge || code === 'request_too_large' || rawType === 'request_too_large' ? 413 : status, fullMessage, requestId, retryAfterMs, traceId),
    );
  }
  if (isPermanentResponsesRequestError(code, rawType)) {
    return withEventDetails(new APIStatusError(400, fullMessage, requestId, retryAfterMs, traceId));
  }
  if (code === 'rate_limit_exceeded' || code === 'rate_limit_error' || embeddedStatus === 429 || statuses.includes(429)) {
    return withEventDetails(new APIProviderRateLimitError(fullMessage, requestId, retryAfterMs, traceId));
  }
  if (statuses[0] !== undefined) {
    return withEventDetails(normalizeAPIStatusError(statuses[0], fullMessage, requestId, retryAfterMs, traceId));
  }
  if (
    code === 'overloaded_error' ||
    code === 'upstream_unavailable' ||
    code === 'service_unavailable' ||
    rawType === 'service_unavailable' ||
    rawType === 'service_unavailable_error' ||
    rawType === 'overloaded_error' ||
    (code === 'server_error' && /overload|unavailable|capacity/i.test(message))
  ) {
    return withEventDetails(new APIProviderOverloadedError(503, fullMessage, requestId, retryAfterMs, traceId));
  }
  if (code === 'bad_gateway') {
    return withEventDetails(new APIStatusError(502, fullMessage, requestId, retryAfterMs, traceId));
  }
  if (code === 'gateway_timeout') {
    return withEventDetails(new APIStatusError(504, fullMessage, requestId, retryAfterMs, traceId));
  }
  if (
    code === 'server_error' ||
    code === 'upstream_error' ||
    code === 'internal_error' ||
    code === 'internal_server_error' ||
    rawType === 'server_error' ||
    rawType === 'internal_server_error'
  ) {
    return withEventDetails(new APIStatusError(500, fullMessage, requestId, retryAfterMs, traceId));
  }
  return withEventDetails(new ChatProviderError(fullMessage));
}

function parseNestedGatewayStreamError(message: string):
  | {
      code: string | null;
      message: string;
      param: string | null;
    }
  | undefined {
  const marker = 'received error while streaming:';
  const markerIndex = message.indexOf(marker);
  if (markerIndex === -1) return undefined;

  const jsonText = message.slice(markerIndex + marker.length).trim();
  if (jsonText.length === 0) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return undefined;
  }

  const error = asRawObject(parsed);
  if (error === null) return undefined;

  const nestedMessage = readStringField(error, 'message');
  if (nestedMessage === undefined) return undefined;

  return {
    code: readNullableStringField(error, 'code') ?? null,
    message: nestedMessage,
    param: readNullableStringField(error, 'param') ?? null,
  };
}

function malformedStreamErrorEvent(
  message: string,
  convertErrorHook?: (error: unknown) => ChatProviderError | undefined,
): ChatProviderError {
  const nested = parseNestedGatewayStreamError(message);
  if (nested !== undefined) {
    return errorFromOpenAIResponsesEvent(
      'OpenAI Responses malformed stream error',
      nested.code,
      nested.message,
      nested.param,
      { convertErrorHook },
    );
  }

  return errorFromOpenAIResponsesEvent(
    'OpenAI Responses malformed stream error',
    null,
    message,
    null,
    { convertErrorHook },
  );
}

function readResponsesFailedResponseError(response: RawObject):
  | {
      code: string | null;
      message: string;
    }
  | undefined {
  const error = readObjectField(response, 'error');
  if (error !== undefined) {
    const code = readNullableStringField(error, 'code') ?? 'unknown';
    const message = readStringField(error, 'message') ?? 'no message';
    return { code, message };
  }
  return undefined;
}

function formatResponsesFailedResponse(response: RawObject): string {
  const error = readResponsesFailedResponseError(response);
  if (error !== undefined) {
    return formatResponsesErrorEvent(error.code, error.message, null);
  }

  const incompleteDetails = readObjectField(response, 'incomplete_details');
  const reason =
    incompleteDetails === undefined ? undefined : readStringField(incompleteDetails, 'reason');
  return reason === undefined
    ? 'Unknown error (no error details in response)'
    : `incomplete: ${reason}`;
}

export interface OpenAIResponsesOptions {
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  model: string;
  maxOutputTokens?: number | undefined;
  offEffort?: string | undefined;
  thinkingEffort?: ThinkingEffort | undefined;
  httpClient?: unknown;
  defaultHeaders?: Record<string, string>;
  requestCompression?: RequestCompression;
  responsesWebSocket?: ResponsesWebSocketConfig;
  toolMessageConversion?: ToolMessageConversion | undefined;
  audioIn?: boolean;
  clientFactory?: (auth: ProviderRequestAuth) => OpenAI;
  convertError?: (error: unknown) => ChatProviderError | undefined;
}

export interface OpenAIResponsesGenerationKwargs {
  max_output_tokens?: number | undefined;
  temperature?: number | undefined;
  top_p?: number | undefined;
  reasoning_effort?: string | undefined;
  [key: string]: unknown;
}

interface ResponseInputItem {
  [key: string]: unknown;
}

interface ResponseToolParam {
  type: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: boolean;
}

function responseFormatToResponsesText(format: ResponseFormat): Record<string, unknown> {
  if (format.type === 'json_object') {
    return { format: { type: 'json_object' } };
  }
  return {
    format: {
      type: 'json_schema',
      name: format.jsonSchema.name,
      schema: format.jsonSchema.schema,
      strict: format.jsonSchema.strict,
      description: format.jsonSchema.description,
    },
  };
}

const OMITTED_AUDIO_PLACEHOLDER = '(audio omitted: unsupported or unsendable audio source)';
const OMITTED_VIDEO_PLACEHOLDER = '(video omitted: not supported by this provider)';
const ASSISTANT_IMAGE_PROJECTION_TEXT = '[Previously generated assistant image]';

function isNativeServerToolItemType(type: string): boolean {
  return type !== 'function_call' && type.endsWith('_call');
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0 && !out.includes(entry)) out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeNativeFactStatus(rawStatus: unknown, fallback: NativeFactStatus): NativeFactStatus {
  switch (rawStatus) {
    case 'completed':
      return 'completed';
    case 'in_progress':
    case 'in-progress':
    case 'searching':
    case 'generating':
    case 'running':
    case 'queued':
      return 'in_progress';
    case 'failed':
    case 'error':
      return 'failed';
    case 'incomplete':
    case 'cancelled':
    case 'canceled':
      return 'incomplete';
    default:
      return fallback;
  }
}

function mergeCitationLists(
  base: readonly NativeSourceCitation[] | undefined,
  next: readonly NativeSourceCitation[] | undefined,
): NativeSourceCitation[] | undefined {
  const out: NativeSourceCitation[] = [];
  const seen = new Set<string>();
  for (const list of [base, next]) {
    if (list === undefined) continue;
    for (const citation of list) {
      const key = `${citation.url ?? ''}\u0000${citation.title ?? ''}\u0000${citation.startIndex ?? ''}\u0000${citation.endIndex ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(citation);
    }
  }
  return out.length > 0 ? out : undefined;
}

function mergeStringIdLists(
  base: readonly string[] | undefined,
  next: readonly string[] | undefined,
): string[] | undefined {
  const out: string[] = [];
  for (const list of [base, next]) {
    if (list === undefined) continue;
    for (const value of list) {
      if (value.length > 0 && !out.includes(value)) out.push(value);
    }
  }
  return out.length > 0 ? out : undefined;
}

function mergeNonNullRecords(base: RawObject | undefined, next: RawObject): RawObject {
  const out: RawObject = base !== undefined ? { ...base } : {};
  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

function imageMimeTypeFromFormat(rawFormat: unknown, data: Uint8Array): string {
  const format = typeof rawFormat === 'string' ? rawFormat.toLowerCase() : undefined;
  if (format === 'png') return 'image/png';
  if (format === 'jpeg' || format === 'jpg') return 'image/jpeg';
  if (format === 'webp') return 'image/webp';
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (
    data.length >= 12 &&
    data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
    data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
  ) {
    return 'image/webp';
  }
  return 'image/png';
}

function decodeImageResultBase64(rawResult: unknown): Uint8Array | undefined {
  const result = nonEmptyString(rawResult)?.trim();
  if (result === undefined || result.length === 0) return undefined;
  const normalized = result.replaceAll('-', '+').replaceAll('_', '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) || normalized.length % 4 === 1) return undefined;
  const bytes = Buffer.from(normalized, 'base64');
  if (bytes.byteLength === 0) return undefined;
  if (bytes.toString('base64').replace(/=+$/, '') !== normalized.replace(/=+$/, '')) return undefined;
  return new Uint8Array(bytes);
}

function contentPartsToInputItems(parts: ContentPart[], audioIn: boolean): unknown[] {
  const items: unknown[] = [];
  for (const part of parts) {
    switch (part.type) {
      case 'text':
        if (part.text) {
          items.push({ type: 'input_text', text: part.text });
        }
        break;
      case 'image_url':
        items.push({
          type: 'input_image',
          detail: 'auto',
          image_url: part.imageUrl.url,
        });
        break;
      case 'audio_url': {
        if (part.audioUrl.truncated === true) {
          items.push({ type: 'input_text', text: TRUNCATED_AUDIO_OMITTED_TEXT });
          break;
        }
        const mapped = audioIn ? mapAudioUrlToInputItem(part.audioUrl.url) : null;
        items.push(mapped ?? { type: 'input_text', text: OMITTED_AUDIO_PLACEHOLDER });
        break;
      }
      case 'video_url':
        items.push({ type: 'input_text', text: OMITTED_VIDEO_PLACEHOLDER });
        break;
      case 'think':
        break;
    }
  }
  return items;
}

function contentPartsToOutputItems(parts: ContentPart[]): unknown[] {
  const items: unknown[] = [];
  for (const part of parts) {
    if (part.type === 'text' && part.text) {
      items.push({ type: 'output_text', text: part.text, annotations: [] });
    }
  }
  return items;
}

function messageContentToFunctionOutputItems(content: ContentPart[], audioIn: boolean): unknown[] {
  const items: unknown[] = [];
  for (const part of content) {
    switch (part.type) {
      case 'text':
        if (part.text) {
          items.push({ type: 'input_text', text: part.text });
        }
        break;
      case 'image_url':
        items.push({ type: 'input_image', image_url: part.imageUrl.url });
        break;
      case 'audio_url': {
        if (part.audioUrl.truncated === true) {
          items.push({ type: 'input_text', text: TRUNCATED_AUDIO_OMITTED_TEXT });
          break;
        }
        const mapped = audioIn ? mapAudioUrlToInputItem(part.audioUrl.url) : null;
        items.push(mapped ?? { type: 'input_text', text: OMITTED_AUDIO_PLACEHOLDER });
        break;
      }
      case 'video_url':
        items.push({ type: 'input_text', text: OMITTED_VIDEO_PLACEHOLDER });
        break;
      case 'think':
        break;
    }
  }
  return items;
}

/**
 * Maps an inline audio data URL to the native Responses `input_audio` block.
 * Only canonical container MIME types pass; anything else, any non-data URL,
 * and invalid base64 return null so the caller can emit an omission placeholder.
 */
export function mapAudioUrlToInputItem(url: string): Record<string, unknown> | null {
  const decoded = decodeValidatedBase64DataUrl(url);
  if (decoded === null) return null;
  const mime = normalizeAudioMimeType(decoded.mimeType);
  if (!RESPONSES_AUDIO_CONTAINER_MIMES.has(mime)) return null;
  return {
    type: 'input_audio',
    audio_url: `data:${mime};base64,${decoded.base64}`,
  };
}

const OPENAI_RESPONSES_DEVELOPER_ROLE_MODELS = new Set([
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-4.1-nano',
  'gpt-5-codex',
  'o1',
  'o1-mini',
  'o1-pro',
  'o3',
  'o3-mini',
  'o3-pro',
  'o4-mini',
]);

export function usesOpenAIResponsesDeveloperRole(modelName: string): boolean {
  const lowered = modelName.toLowerCase();
  const normalized = lowered.slice(lowered.lastIndexOf('/') + 1);
  if (OPENAI_RESPONSES_DEVELOPER_ROLE_MODELS.has(normalized)) return true;
  if (/^(gpt-5|gpt-6)(?:[.-]|$)/u.test(normalized)) return true;
  for (const cataloguedModel of OPENAI_RESPONSES_DEVELOPER_ROLE_MODELS) {
    if (normalized.startsWith(cataloguedModel + '-')) return true;
  }
  return false;
}

function isChatGptCodexBackend(baseUrl: string | undefined): boolean {
  return baseUrl?.replace(/\/+$/u, '') === 'https://chatgpt.com/backend-api/codex';
}

function convertMessage(
  message: Message,
  modelName: string,
  toolMessageConversion: ToolMessageConversion,
  audioIn: boolean,
): ResponseInputItem[] {
  let role: string = message.role;
  if (usesOpenAIResponsesDeveloperRole(modelName) && role === 'system') {
    role = 'developer';
  }

  if (role === 'tool') {
    const callId = message.toolCallId ?? '';
    let output: string | unknown[];
    if (toolMessageConversion === 'extract_text') {
      const text = extractText(message);
      output =
        text.length === 0 && message.content.some(isMediaPart)
          ? TOOL_RESULT_MEDIA_PLACEHOLDER
          : text;
    } else {
      output = messageContentToFunctionOutputItems(message.content, audioIn);
    }
    return [
      {
        call_id: callId,
        output,
        type: 'function_call_output',
      },
    ];
  }

  const result: ResponseInputItem[] = [];

  if (message.content.length > 0) {
    const pendingParts: ContentPart[] = [];

    const flushPendingParts = (): void => {
      if (pendingParts.length === 0) return;
      if (role === 'assistant') {
        const content = contentPartsToOutputItems(pendingParts);
        if (content.length > 0) {
          result.push({
            content,
            role,
            type: 'message',
          });
        }
      } else {
        const content = contentPartsToInputItems(pendingParts, audioIn);
        if (content.length > 0) {
          result.push({
            content,
            role,
            type: 'message',
          });
        }
      }
      pendingParts.length = 0;
    };

    let i = 0;
    const n = message.content.length;
    while (i < n) {
      const part = message.content[i];
      if (part === undefined) break;
      if (part.type === 'think') {
        if (isVacuousContentPart(part)) {
          i += 1;
          continue;
        }
        flushPendingParts();
        const encryptedValue = part.encrypted;
        const summaries: unknown[] = part.think.length > 0 ? [{ type: 'summary_text', text: part.think }] : [];
        i += 1;
        while (i < n) {
          const nextPart = message.content[i];
          if (nextPart === undefined) break;
          if (nextPart.type !== 'think') break;
          if (isVacuousContentPart(nextPart)) {
            i += 1;
            continue;
          }
          if (nextPart.encrypted !== encryptedValue) break;
          if (nextPart.think.length > 0) {
            summaries.push({ type: 'summary_text', text: nextPart.think });
          }
          i += 1;
        }
        result.push({
          summary: summaries,
          type: 'reasoning',
          encrypted_content: encryptedValue,
        });
      } else {
        pendingParts.push(part);
        i += 1;
      }
    }

    flushPendingParts();
  }

  for (const toolCall of message.toolCalls) {
    result.push({
      arguments: toolCall.arguments ?? '{}',
      call_id: toolCall.id,
      name: toolCall.name,
      type: 'function_call',
    });
  }

  return result;
}

function projectNativeResponseOutputItem(
  raw: unknown,
  overrideCallId?: string,
): {
  readonly kind: 'item';
  readonly item: ResponseInputItem;
  readonly hosted?: ResponseInputItem;
  readonly incremental: boolean;
} | { readonly kind: 'skip'; readonly incremental: boolean } | undefined {
  const item = asRawObject(raw);
  if (item === null || (item['status'] !== undefined && item['status'] !== 'completed')) return undefined;
  const type = item['type'];
  if (type === 'web_search_call' || type === 'custom_tool_call') {
    const hosted = projectHostedSearchCall(item);
    if (hosted === undefined) return undefined;
    return { kind: 'item', item: hosted, hosted, incremental: true };
  }
  const allowed = type === 'message' ? ['type', 'id', 'status', 'role', 'content', 'phase']
    : type === 'function_call' ? ['type', 'id', 'status', 'call_id', 'name', 'arguments']
    : type === 'reasoning' ? ['type', 'id', 'status', 'summary', 'encrypted_content'] : [];
  if (allowed.length === 0) return undefined;
  const incremental = !Object.keys(item).some((key) => !allowed.includes(key));
  if (type === 'message') {
    if (item['role'] !== 'assistant' || !Array.isArray(item['content'])) return undefined;
    const phase = item['phase'];
    if (phase !== undefined && phase !== null && phase !== 'commentary' && phase !== 'final_answer') {
      return undefined;
    }
    const contentItems: Array<{ type: 'output_text'; text: string; annotations: unknown[] }> = [];
    let contentIncremental = incremental;
    for (const rawContent of item['content']) {
      const content = asRawObject(rawContent);
      if (content === null || content['type'] !== 'output_text' || typeof content['text'] !== 'string') {
        return undefined;
      }
      if (
        Object.keys(content).some((key) => !['type', 'text', 'annotations', 'logprobs'].includes(key)) ||
        (content['annotations'] !== undefined && (!Array.isArray(content['annotations']) || content['annotations'].length > 0)) ||
        (content['logprobs'] !== undefined && (!Array.isArray(content['logprobs']) || content['logprobs'].length > 0))
      ) {
        contentIncremental = false;
      }
      if (content['text'].length > 0) {
        contentItems.push({ type: 'output_text', text: content['text'], annotations: [] });
      }
    }
    if (contentItems.length === 0) return { kind: 'skip', incremental: contentIncremental };
    const projectedMessage: Record<string, unknown> = {
      content: contentItems,
      role: 'assistant',
      type: 'message',
    };
    if (phase === 'commentary' || phase === 'final_answer') {
      projectedMessage['phase'] = phase;
    }
    return { kind: 'item', item: projectedMessage, incremental: contentIncremental };
  }
  if (type === 'function_call') {
    if (typeof item['call_id'] !== 'string' || typeof item['name'] !== 'string' || typeof item['arguments'] !== 'string') {
      return undefined;
    }
    return {
      kind: 'item',
      item: {
        arguments: item['arguments'],
        call_id: overrideCallId ?? item['call_id'],
        name: item['name'],
        type: 'function_call',
      },
      incremental,
    };
  }
  if (!Array.isArray(item['summary'])) return undefined;
  const encrypted = item['encrypted_content'];
  if (encrypted !== undefined && encrypted !== null && typeof encrypted !== 'string') return undefined;
  const summaryItems: Array<{ type: 'summary_text'; text: string }> = [];
  for (const rawSummary of item['summary']) {
    const summary = asRawObject(rawSummary);
    if (
      summary === null ||
      summary['type'] !== 'summary_text' ||
      typeof summary['text'] !== 'string' ||
      Object.keys(summary).some((key) => !['type', 'text'].includes(key))
    ) {
      return undefined;
    }
    summaryItems.push({ type: 'summary_text', text: summary['text'] });
  }
  const encryptedString = typeof encrypted === 'string' && encrypted.length > 0 ? encrypted : undefined;
  if (summaryItems.length === 0 && encryptedString === undefined) {
    return { kind: 'skip', incremental };
  }
  return {
    kind: 'item',
    item: {
      summary: summaryItems,
      type: 'reasoning',
      encrypted_content: encryptedString,
    },
    incremental,
  };
}

function collectMessageConsistency(message: Message): {
  readonly text: string;
  readonly thinkText: string;
  readonly encrypted: readonly string[];
  readonly hasNonTextNonThink: boolean;
} {
  let text = '';
  let thinkText = '';
  const encrypted: string[] = [];
  let hasNonTextNonThink = false;
  for (const part of message.content) {
    if (part.type === 'text') {
      text += part.text;
    } else if (part.type === 'think') {
      thinkText += part.think;
      if (part.encrypted !== undefined && part.encrypted.length > 0 && encrypted.at(-1) !== part.encrypted) {
        encrypted.push(part.encrypted);
      }
    } else {
      hasNonTextNonThink = true;
    }
  }
  return { text, thinkText, encrypted, hasNonTextNonThink };
}

function projectResponsesNativeOutputForMessage(
  output: readonly unknown[] | undefined,
  message: Message,
): readonly Readonly<Record<string, unknown>>[] | undefined {
  if (output === undefined || output.length === 0) return undefined;
  const consistency = collectMessageConsistency(message);
  if (consistency.hasNonTextNonThink) return undefined;
  const projected: Readonly<Record<string, unknown>>[] = [];
  let functionCallIndex = 0;
  let nativeText = '';
  let nativeThinkText = '';
  const nativeEncrypted: string[] = [];
  for (const raw of output) {
    const rawObject = asRawObject(raw);
    const isFnCall = rawObject?.['type'] === 'function_call';
    let overrideCallId: string | undefined;
    if (isFnCall) {
      const committed = message.toolCalls[functionCallIndex];
      functionCallIndex += 1;
      if (
        committed === undefined ||
        committed.name !== rawObject['name'] ||
        (committed.arguments ?? '{}') !== rawObject['arguments']
      ) {
        return undefined;
      }
      overrideCallId = committed.id;
    }
    const result = projectNativeResponseOutputItem(raw, overrideCallId);
    if (result === undefined || !result.incremental) return undefined;
    if (result.kind === 'item') {
      const projectedItem = asRawObject(result.item);
      if (projectedItem?.['type'] === 'message' && Array.isArray(projectedItem['content'])) {
        for (const contentPart of projectedItem['content']) {
          const partObj = asRawObject(contentPart);
          if (typeof partObj?.['text'] === 'string') nativeText += partObj['text'];
        }
      } else if (projectedItem?.['type'] === 'reasoning') {
        if (Array.isArray(projectedItem['summary'])) {
          for (const summaryPart of projectedItem['summary']) {
            const summaryObj = asRawObject(summaryPart);
            if (typeof summaryObj?.['text'] === 'string') nativeThinkText += summaryObj['text'];
          }
        }
        const enc = projectedItem['encrypted_content'];
        if (typeof enc === 'string' && enc.length > 0) nativeEncrypted.push(enc);
      }
      projected.push(result.item);
    }
  }
  if (
    functionCallIndex !== message.toolCalls.length ||
    nativeText !== consistency.text ||
    nativeThinkText !== consistency.thinkText ||
    nativeEncrypted.length !== consistency.encrypted.length ||
    nativeEncrypted.some((value, idx) => value !== consistency.encrypted[idx])
  ) {
    return undefined;
  }
  return projected.length > 0 ? projected : undefined;
}

function projectPersistedResponsesNativeOutput(
  message: Message,
  searchOrigin: string,
  nativeOutputOrigin: string = searchOrigin,
): ResponseInputItem[] | undefined {
  if (message.role !== 'assistant' || message.partial) return undefined;
  const native = message.responsesNativeOutput;
  if (native === undefined || native.origin !== nativeOutputOrigin || !Array.isArray(native.items) || native.items.length === 0) {
    return undefined;
  }
  const consistency = collectMessageConsistency(message);
  if (consistency.hasNonTextNonThink) return undefined;
  const projected: ResponseInputItem[] = [];
  let functionCallIndex = 0;
  let nativeText = '';
  let nativeThinkText = '';
  let nativeHostedCount = 0;
  const nativeEncrypted: string[] = [];
  for (const raw of native.items) {
    const item = asRawObject(raw);
    if (item === null) return undefined;
    const type = item['type'];
    if (type === 'function_call') {
      const committed = message.toolCalls[functionCallIndex];
      functionCallIndex += 1;
      if (
        committed === undefined ||
        committed.name !== item['name'] ||
        (committed.arguments ?? '{}') !== item['arguments']
      ) {
        return undefined;
      }
      projected.push({
        arguments: item['arguments'],
        call_id: committed.id,
        name: committed.name,
        type: 'function_call',
      });
      continue;
    }
    const result = projectNativeResponseOutputItem(item);
    if (result === undefined || !result.incremental) return undefined;
    if (result.kind === 'item') {
      if (result.hosted !== undefined) nativeHostedCount += 1;
      const projectedItem = asRawObject(result.item);
      if (projectedItem?.['type'] === 'message' && Array.isArray(projectedItem['content'])) {
        for (const contentPart of projectedItem['content']) {
          const partObj = asRawObject(contentPart);
          if (typeof partObj?.['text'] === 'string') nativeText += partObj['text'];
        }
      } else if (projectedItem?.['type'] === 'reasoning') {
        if (Array.isArray(projectedItem['summary'])) {
          for (const summaryPart of projectedItem['summary']) {
            const summaryObj = asRawObject(summaryPart);
            if (typeof summaryObj?.['text'] === 'string') nativeThinkText += summaryObj['text'];
          }
        }
        const enc = projectedItem['encrypted_content'];
        if (typeof enc === 'string' && enc.length > 0) nativeEncrypted.push(enc);
      }
      projected.push(result.item);
    }
  }
  const expectedHostedCount = hostedSearchHistory(message, searchOrigin).length;
  if (
    functionCallIndex !== message.toolCalls.length ||
    nativeText !== consistency.text ||
    nativeThinkText !== consistency.thinkText ||
    nativeHostedCount !== expectedHostedCount ||
    nativeEncrypted.length !== consistency.encrypted.length ||
    nativeEncrypted.some((value, idx) => value !== consistency.encrypted[idx])
  ) {
    return undefined;
  }
  return projected;
}

interface AssistantHistoryProjection {
  readonly items: ResponseInputItem[];
  readonly followUpImages: readonly string[];
}

function assistantImageUrls(message: Message): string[] {
  const urls: string[] = [];
  for (const part of message.content) {
    if (part.type === 'image_url' && part.imageUrl.url.length > 0) urls.push(part.imageUrl.url);
  }
  return urls;
}

function stripAssistantOpaqueReasoningForCrossModel(message: Message): Message {
  const content: ContentPart[] = [];
  for (const part of message.content) {
    if (part.type === 'text' && part.text.length > 0) {
      content.push({ type: 'text', text: part.text });
    }
  }
  return { ...message, content };
}

function cleanReplayAssistantItem(item: RawObject, committed: ToolCall | undefined): ResponseInputItem | undefined {
  const type = readStringField(item, 'type');
  if (type === 'function_call') {
    if (committed === undefined) return undefined;
    return {
      arguments: committed.arguments ?? '{}',
      call_id: committed.id,
      name: committed.name,
      type: 'function_call',
    };
  }
  if (type === 'reasoning') {
    const summaryItems: Array<{ type: 'summary_text'; text: string }> = [];
    for (const rawSummary of readObjectArrayField(item, 'summary') ?? []) {
      const text = readStringField(rawSummary, 'text');
      if (text !== undefined && text.length > 0) summaryItems.push({ type: 'summary_text', text });
    }
    const encrypted = nonEmptyString(item['encrypted_content']);
    if (summaryItems.length === 0 && encrypted === undefined) return undefined;
    return { summary: summaryItems, type: 'reasoning', encrypted_content: encrypted };
  }
  if (type === 'message') {
    const contentItems: Array<{ type: 'output_text'; text: string; annotations: unknown[] }> = [];
    for (const rawContent of readObjectArrayField(item, 'content') ?? []) {
      if (rawContent['type'] !== 'output_text') continue;
      const text = readStringField(rawContent, 'text');
      if (text !== undefined && text.length > 0) contentItems.push({ type: 'output_text', text, annotations: [] });
    }
    if (contentItems.length === 0) return undefined;
    const phase = item['phase'];
    return {
      content: contentItems,
      role: 'assistant',
      type: 'message',
      ...(phase === 'commentary' || phase === 'final_answer' ? { phase } : {}),
    };
  }
  return undefined;
}

function projectUnifiedSameOriginReplayItems(
  message: Message,
  replayItems: readonly Readonly<Record<string, unknown>>[],
): ResponseInputItem[] {
  const items: ResponseInputItem[] = [];
  let functionCallIndex = 0;
  for (const raw of replayItems) {
    const item = asRawObject(raw);
    if (item === null) continue;
    const type = readStringField(item, 'type');
    if (type === undefined || type === 'image_generation_call') continue;
    if (type === 'function_call') {
      const clean = cleanReplayAssistantItem(item, message.toolCalls[functionCallIndex]);
      functionCallIndex += 1;
      if (clean !== undefined) items.push(clean);
      continue;
    }
    if (type === 'reasoning' || type === 'message') {
      const clean = cleanReplayAssistantItem(item, undefined);
      if (clean !== undefined) items.push(clean);
      continue;
    }
    if (type === 'web_search_call' || type === 'custom_tool_call') {
      const hosted = projectHostedSearchCall(item);
      if (hosted !== undefined) items.push(hosted);
      continue;
    }
    if (isNativeServerToolItemType(type)) {
      if (item['status'] !== undefined && item['status'] !== 'completed') continue;
      items.push({ ...item });
    }
  }
  return items;
}

function convertAssistantMessageForResponses(
  message: Message,
  modelName: string,
  toolMessageConversion: ToolMessageConversion,
  audioIn: boolean,
  searchOrigin: string,
  nativeOutputOrigin: string = searchOrigin,
  targetNativeOrigin: string = nativeOutputOrigin,
  targetSupportsImageInput?: boolean,
  summaryLimits?: NativeSummaryLimits,
): AssistantHistoryProjection {
  const followUpImages = targetSupportsImageInput !== false ? assistantImageUrls(message) : [];
  const replay = message.native?.replay;
  if (
    message.role === 'assistant' &&
    !message.partial &&
    replay !== undefined &&
    replay.protocol === 'openai_responses' &&
    replay.origin === targetNativeOrigin &&
    replay.contentDigest === computeNativeContentDigest(message) &&
    Array.isArray(replay.items)
  ) {
    return {
      items: projectUnifiedSameOriginReplayItems(message, replay.items),
      followUpImages,
    };
  }
  if (message.native !== undefined) {
    const items = convertMessage(
      stripAssistantOpaqueReasoningForCrossModel(message),
      modelName,
      toolMessageConversion,
      audioIn,
    );
    const projectFactsNote =
      replay === undefined ||
      replay.protocol !== 'openai_responses' ||
      splitNativeReplayOrigin(replay.origin).base === splitNativeReplayOrigin(targetNativeOrigin).base;
    const factsNote = projectFactsNote
      ? formatNativeFactsForCrossModelContext(readEffectiveMessageNativeFacts(message), summaryLimits)
      : undefined;
    if (factsNote !== undefined && factsNote.length > 0) {
      let appended = false;
      const nextItems: ResponseInputItem[] = [];
      for (const item of items) {
        if (!appended && item['type'] === 'message' && Array.isArray(item['content'])) {
          nextItems.push({
            ...item,
            content: [...(item['content'] as unknown[]), { type: 'output_text', text: factsNote, annotations: [] }],
          });
          appended = true;
        } else {
          nextItems.push(item);
        }
      }
      if (!appended) {
        nextItems.unshift({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: factsNote, annotations: [] }],
        });
      }
      return { items: nextItems, followUpImages };
    }
    return { items, followUpImages };
  }
  const native = projectPersistedResponsesNativeOutput(message, searchOrigin, nativeOutputOrigin);
  if (native !== undefined) return { items: native, followUpImages };
  return {
    items: [...hostedSearchHistory(message, searchOrigin), ...convertMessage(message, modelName, toolMessageConversion, audioIn)],
    followUpImages,
  };
}

function projectRepresentableResponseOutput(output: readonly unknown[], model: string, toolConversion: ToolMessageConversion, audioIn: boolean): ResponsesOutputProjection | undefined {
  const expected: Message = { role: 'assistant', content: [], toolCalls: [] };
  let replayOutput: unknown[] | undefined;
  const hostedCalls: ResponseInputItem[] = [];
  const nativeProjected: ResponseInputItem[] = [];
  let nativeValid = true;
  let incremental = true;
  const append = (part: ContentPart): void => {
    const last = expected.content.at(-1);
    if (last?.type === 'text' && part.type === 'text') last.text += part.text;
    else if (last?.type === 'think' && part.type === 'think' && last.encrypted === undefined) {
      last.think += part.think;
      last.encrypted = part.encrypted;
    } else expected.content.push(part);
  };
  for (const [index, raw] of output.entries()) {
    const item = asRawObject(raw);
    if (item === null || (item['status'] !== undefined && item['status'] !== 'completed')) return undefined;
    const type = item['type'];
    if (type === 'web_search_call' || type === 'custom_tool_call') {
      const hosted = projectHostedSearchCall(item);
      if (hosted === undefined) return undefined;
      replayOutput ??= output.slice();
      replayOutput[index] = hosted;
      hostedCalls.push(hosted);
      if (nativeValid) nativeProjected.push(hosted);
      continue;
    }
    const nativeItem = nativeValid ? projectNativeResponseOutputItem(item) : undefined;
    if (nativeItem === undefined || !nativeItem.incremental) {
      nativeValid = false;
    } else if (nativeItem.kind === 'item') {
      nativeProjected.push(nativeItem.item);
    }
    const allowed = type === 'message' ? ['type', 'id', 'status', 'role', 'content', 'phase']
      : type === 'function_call' ? ['type', 'id', 'status', 'call_id', 'name', 'arguments']
      : type === 'reasoning' ? ['type', 'id', 'status', 'summary', 'encrypted_content'] : [];
    if (allowed.length === 0) { incremental = false; continue; }
    if (Object.keys(item).some((key) => !allowed.includes(key))) incremental = false;
    if (type === 'message') {
      if (item['role'] !== 'assistant' || !Array.isArray(item['content'])) return undefined;
      const phase = item['phase'];
      if (phase !== undefined && phase !== null && phase !== 'commentary' && phase !== 'final_answer') {
        incremental = false;
      }
      for (const rawContent of item['content']) {
        const content = asRawObject(rawContent);
        if (content === null) return undefined;
        if (content['type'] !== 'output_text') { incremental = false; continue; }
        if (typeof content['text'] !== 'string') return undefined;
        if (Object.keys(content).some((key) => !['type', 'text', 'annotations', 'logprobs'].includes(key)) ||
          (content['annotations'] !== undefined && (!Array.isArray(content['annotations']) || content['annotations'].length > 0)) ||
          (content['logprobs'] !== undefined && (!Array.isArray(content['logprobs']) || content['logprobs'].length > 0))) incremental = false;
        if (content['text']) append({ type: 'text', text: content['text'] });
      }
    } else if (type === 'function_call') {
      if (typeof item['call_id'] !== 'string' || typeof item['name'] !== 'string' || typeof item['arguments'] !== 'string') return undefined;
      expected.toolCalls.push({ type: 'function', id: item['call_id'], name: item['name'], arguments: item['arguments'] });
    } else {
      if (!Array.isArray(item['summary']) || (item['encrypted_content'] !== undefined && item['encrypted_content'] !== null && typeof item['encrypted_content'] !== 'string')) return undefined;
      let text = '';
      for (const rawSummary of item['summary']) {
        const summary = asRawObject(rawSummary);
        if (summary === null || summary['type'] !== 'summary_text' || typeof summary['text'] !== 'string' ||
          Object.keys(summary).some((key) => !['type', 'text'].includes(key))) return undefined;
        text += summary['text'];
      }
      append({ type: 'think', think: text, encrypted: typeof item['encrypted_content'] === 'string' ? item['encrypted_content'] : undefined });
    }
  }
  const projectedInput =
    nativeValid && nativeProjected.length > 0
      ? nativeProjected
      : [...hostedCalls, ...convertMessage(expected, model, toolConversion, audioIn)];
  return { input: projectedInput, incremental, replayOutput };
}

function convertTool(tool: Tool): ResponseToolParam {
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  };
}

function convertHistoryMessages(
  history: readonly Message[],
  modelName: string,
  toolMessageConversion: ToolMessageConversion,
  audioIn: boolean,
  searchOrigin: string,
  nativeOutputOrigin: string = searchOrigin,
  targetNativeOrigin: string = nativeOutputOrigin,
  targetSupportsImageInput?: boolean,
  summaryLimits?: NativeSummaryLimits,
): unknown[] {
  const input: unknown[] = [];
  const pendingToolResultMedia: unknown[] = [];
  const pendingAssistantImages: string[] = [];

  const flushPendingMedia = (): void => {
    if (pendingAssistantImages.length > 0) {
      input.push({
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: ASSISTANT_IMAGE_PROJECTION_TEXT },
          ...pendingAssistantImages.map((url) => ({ type: 'input_image', detail: 'auto', image_url: url })),
        ],
      });
      pendingAssistantImages.length = 0;
    }
    if (pendingToolResultMedia.length === 0) return;
    input.push({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: TOOL_RESULT_MEDIA_PROMPT }, ...pendingToolResultMedia],
    });
    pendingToolResultMedia.length = 0;
  };

  for (const msg of history) {
    if (isToolDeclarationOnlyMessage(msg)) continue;
    if (msg.role !== 'tool') {
      flushPendingMedia();
    }
    if (msg.role === 'assistant') {
      const converted = convertAssistantMessageForResponses(
        msg,
        modelName,
        toolMessageConversion,
        audioIn,
        searchOrigin,
        nativeOutputOrigin,
        targetNativeOrigin,
        targetSupportsImageInput,
        summaryLimits,
      );
      input.push(...converted.items);
      pendingAssistantImages.push(...converted.followUpImages);
    } else {
      input.push(...convertMessage(msg, modelName, toolMessageConversion, audioIn));
    }
    if (msg.role === 'tool' && toolMessageConversion === 'extract_text') {
      pendingToolResultMedia.push(
        ...msg.content.filter(isMediaPart).flatMap((part): Record<string, unknown>[] => {
          if (part.type === 'image_url') return [{ type: 'input_image', image_url: part.imageUrl.url }];
          if (part.type === 'audio_url') {
            if (part.audioUrl.truncated === true) return [{ type: 'input_text', text: TRUNCATED_AUDIO_OMITTED_TEXT }];
            if (audioIn) {
              const mapped = mapAudioUrlToInputItem(part.audioUrl.url);
              return mapped === null ? [] : [mapped];
            }
          }
          return [];
        }),
      );
    }
  }

  flushPendingMedia();
  return input;
}

interface OpenAIResponsesStreamOptions {
  readonly observedReplayScope?: string;
  readonly replayScopeProvider?: () => string | undefined;
  readonly baseNativeOrigin?: string;
  readonly requestReplayScope?: string;
  readonly onNativeActivity?: () => void;
}

function splitNativeReplayOrigin(origin: string): { base: string; scope?: string } {
  const idx = origin.indexOf('\0scope:');
  if (idx === -1) return { base: origin };
  const scope = origin.slice(idx + '\0scope:'.length);
  return { base: origin.slice(0, idx), ...(scope.length > 0 ? { scope } : {}) };
}

function parseNativeOriginTuple(base: string): readonly string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(base);
    if (Array.isArray(parsed) && parsed.length >= 5 && parsed.every((entry) => typeof entry === 'string')) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveNativeBaseOrigin(options: {
  readonly nativeReplayOrigin?: string;
  readonly authPrincipal: string;
  readonly fallbackOrigin: string;
}): { baseNativeOrigin: string; embeddedReplayScope?: string } {
  const authPrincipal = options.authPrincipal;
  const hasAuthPrincipal = authPrincipal.length > 0 && authPrincipal !== 'anonymous';
  if (options.nativeReplayOrigin !== undefined) {
    const { base, scope } = splitNativeReplayOrigin(options.nativeReplayOrigin);
    const tuple = parseNativeOriginTuple(base);
    if (tuple !== undefined && tuple.length >= 6) {
      if (hasAuthPrincipal && tuple[5] !== authPrincipal) {
        return {
          baseNativeOrigin: JSON.stringify([...tuple.slice(0, 5), authPrincipal]),
          ...(scope !== undefined ? { embeddedReplayScope: scope } : {}),
        };
      }
      return { baseNativeOrigin: base, ...(scope !== undefined ? { embeddedReplayScope: scope } : {}) };
    }
    if (tuple !== undefined && tuple.length === 5 && hasAuthPrincipal) {
      return {
        baseNativeOrigin: JSON.stringify([...tuple, authPrincipal]),
        ...(scope !== undefined ? { embeddedReplayScope: scope } : {}),
      };
    }
    if (base.length > 0) {
      return { baseNativeOrigin: base, ...(scope !== undefined ? { embeddedReplayScope: scope } : {}) };
    }
  }
  return { baseNativeOrigin: options.fallbackOrigin };
}

interface NativeImageRecord {
  item: RawObject;
  readonly itemId?: string;
  readonly outputIndex?: number;
  materializedFileId?: string;
}

export class OpenAIResponsesStreamedMessage implements StreamedMessage {
  private _id: string | null = null;
  private _usage: TokenUsage | null = null;
  private _finishReason: FinishReason | null = null;
  private _rawFinishReason: string | null = null;
  private readonly _iter: AsyncGenerator<StreamedMessagePart>;
  private readonly _controller?: AbortController;
  private _diagnostics?: { -readonly [K in keyof StreamDiagnostics]: StreamDiagnostics[K] };
  private _completedNormally = false;
  private _continuationBlocked = false;
  private _observedOutput = false;
  private _hostedToolExecuted = false;
  private readonly _hostedCalls = new Map<string, ResponseInputItem>();
  private _completedOutput: readonly RawObject[] | undefined;
  private _canonicalToolCallOrder: (string | number)[] | undefined;
  private readonly _doneOutputItems: Array<{ readonly order: number; readonly item: RawObject }> = [];
  private _cancelled = false;
  private _observedReplayScope: string | undefined;
  private _hasNativeArtifacts = false;
  private _nativeFinalized = false;
  private readonly _replayScopeProvider?: () => string | undefined;
  private readonly _baseNativeOrigin?: string;
  private readonly _requestReplayScope?: string;
  private _sawNativeToolItem = false;
  private readonly _onNativeActivity?: () => void;
  private _onIdleActivity?: () => void;
  private readonly _factByKey = new Map<string, NativeFact>();
  private readonly _imageRecords = new Map<string, NativeImageRecord>();
  private readonly _replaySourceItems = new Map<string, { item: RawObject; order: number; imageKey?: string }>();
  private readonly _webCitations: NativeSourceCitation[] = [];
  private readonly _fileCitations: NativeSourceCitation[] = [];
  private readonly _seenWebCitationKeys = new Set<string>();
  private readonly _seenFileCitationKeys = new Set<string>();
  private _replayOrderCounter = 0;

  get hostedToolExecuted(): boolean { return this._hostedToolExecuted; }

  get serverToolUsage(): NativeServerToolUsage | undefined {
    return serverToolUsageFromFacts(this._buildFacts());
  }

  get observedReplayScope(): string | undefined {
    const latest = this._replayScopeProvider?.();
    if (latest !== undefined) this._observedReplayScope = latest;
    return this._observedReplayScope;
  }

  get hasNativeArtifacts(): boolean {
    return this._hasNativeArtifacts;
  }

  setIdleActivityCallback(onActivity: () => void): void {
    this._onIdleActivity = onActivity;
  }

  get canonicalToolCallOrder(): readonly (string | number)[] | undefined {
    return this._canonicalToolCallOrder;
  }

  get completionAuthority(): 'normal' | undefined {
    return this._completedNormally && !this._continuationBlocked ? 'normal' : undefined;
  }

  get thinkingOnlyRecoveryBlocked(): boolean { return this._continuationBlocked; }

  cancel(): void {
    this._cancelled = true;
    this._discardMessage?.();
    this._controller?.abort();
  }

  discardMessage(): void {
    this._discardMessage?.();
  }

  constructor(
    response: unknown,
    isStream: boolean,
    private readonly _convertErrorHook?:
      | ((error: unknown) => ChatProviderError | undefined)
      | undefined,
    private readonly _commitMessage?: (responseId: string, message: Message) => void,
    private readonly _transportDiagnostics: () => ResponsesTransportDiagnostics = sseTransportDiagnostics,
    private readonly _searchOrigin?: string,
    private readonly _discardMessage?: () => void,
    private readonly _nativeOutputOrigin?: string,
    streamOptions?: OpenAIResponsesStreamOptions,
  ) {
    this._observedReplayScope = streamOptions?.observedReplayScope;
    this._replayScopeProvider = streamOptions?.replayScopeProvider;
    this._baseNativeOrigin = streamOptions?.baseNativeOrigin;
    this._requestReplayScope = streamOptions?.requestReplayScope;
    this._onNativeActivity = streamOptions?.onNativeActivity;
    if (isStream) {
      this._controller = (response as { controller?: AbortController }).controller;
      this._diagnostics = createStreamDiagnostics();
      this._iter = this._convertStreamResponse(response as AsyncIterable<RawObject>);
    } else {
      this._iter = this._convertNonStreamResponse(response as RawObject);
    }
  }

  async finalizeNativeOutput(
    message: Message,
    options?: {
      readonly materializeMedia?: NativeMediaMaterializer;
      readonly signal?: AbortSignal;
      readonly onPart?: (part: StreamedMessagePart) => void | Promise<void>;
    },
  ): Promise<void> {
    if (this._nativeFinalized) return;
    this._nativeFinalized = true;
    for (const record of this._imageRecords.values()) {
      this._hostedToolExecuted = true;
      if (readStringField(record.item, 'status') === 'failed') continue;
      const data = decodeImageResultBase64(record.item['result']);
      if (data === undefined) continue;
      const mimeType = imageMimeTypeFromFormat(record.item['output_format'], data);
      const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
      const baseName = (record.itemId ?? 'native-image').replaceAll(/[^a-zA-Z0-9_-]/g, '_');
      const name = `${baseName}.${ext}`;
      this._notifyIdleActivity();
      if (options?.materializeMedia !== undefined) {
        let materialized: NativeMaterializedImage;
        try {
          materialized = await options.materializeMedia({
            data,
            mimeType,
            name,
            providerItemId: record.itemId,
            signal: options.signal,
          });
        } catch (error) {
          noteConfirmedRequestExecution(error);
          attachErrorDetails(error, { server_tool_executed: true });
          throw error;
        }
        record.materializedFileId = materialized.fileId;
        const imagePart: ImageURLPart = {
          type: 'image_url',
          imageUrl: {
            url: materialized.url,
            id: materialized.fileId,
            name: materialized.name,
            mimeType: materialized.mimeType,
            size: materialized.size,
            attachment: {
              fileId: materialized.fileId,
              mimeType: materialized.mimeType,
              size: materialized.size,
              name: materialized.name,
            },
          },
        };
        message.content.push(imagePart);
        this._hasNativeArtifacts = true;
        await options.onPart?.(imagePart);
      } else {
        const imagePart: ImageURLPart = {
          type: 'image_url',
          imageUrl: {
            url: `data:${mimeType};base64,${Buffer.from(data).toString('base64')}`,
            name,
            mimeType,
            size: data.byteLength,
          },
        };
        message.content.push(imagePart);
        this._hasNativeArtifacts = true;
        await options?.onPart?.(imagePart);
      }
    }
    if (this._buildFacts().some((fact) => fact.status === 'completed')) {
      this._hasNativeArtifacts = true;
    }
  }

  commitMessage(message: Message): void {
    const origin = this._searchOrigin;
    const nativeOrigin = this._nativeOutputOrigin ?? origin;
    if (origin !== undefined && this._completedNormally && this._hostedCalls.size > 0) {
      message.responsesHostedSearch = Array.from(this._hostedCalls.values(), call => ({ origin, call }));
    }
    if (nativeOrigin !== undefined && this._completedNormally && !this._continuationBlocked) {
      const output =
        this._completedOutput ??
        (this._doneOutputItems.length > 0
          ? [...this._doneOutputItems].toSorted((a, b) => a.order - b.order).map((entry) => entry.item)
          : undefined);
      const nativeItems = projectResponsesNativeOutputForMessage(output, message);
      if (nativeItems !== undefined) {
        message.responsesNativeOutput = { origin: nativeOrigin, items: nativeItems };
      }
    }
    const facts = this._buildFacts();
    if (facts.length > 0 || this._sawNativeToolItem) {
      const replayItems = this._buildReplayItems(message);
      const baseOrigin = this._baseNativeOrigin ?? nativeOrigin ?? '';
      const canAttachReplay =
        this._completedNormally && !this._continuationBlocked && replayItems.length > 0 && baseOrigin.length > 0;
      const replay: MessageNativeReplay | undefined = canAttachReplay
        ? {
            protocol: 'openai_responses',
            origin: formatNativeReplayOrigin(baseOrigin, this.observedReplayScope ?? this._requestReplayScope),
            contentDigest: computeNativeContentDigest(message),
            items: replayItems,
          }
        : undefined;
      message.native = replay !== undefined ? { facts, replay } : { facts };
    }
    if (this._id !== null) this._commitMessage?.(this._id, message);
  }

  private _notifyIdleActivity(): void {
    this._onIdleActivity?.();
    this._onNativeActivity?.();
  }

  private _upsertFact(key: string, next: NativeFact): void {
    const prev = this._factByKey.get(key);
    if (prev === undefined) {
      this._factByKey.set(key, next);
      return;
    }
    const sources = mergeCitationLists(prev.sources, next.sources);
    const fileIds = mergeStringIdLists(prev.fileIds, next.fileIds);
    const prevCe = prev.codeExecution;
    const nextCe = next.codeExecution;
    let codeExecution: NativeFact['codeExecution'];
    if (prevCe !== undefined || nextCe !== undefined) {
      const language = nextCe?.language ?? prevCe?.language;
      const code = nonEmptyString(nextCe?.code) ?? nonEmptyString(prevCe?.code);
      const stdout = nonEmptyString(nextCe?.stdout) ?? nonEmptyString(prevCe?.stdout);
      const stderr = nonEmptyString(nextCe?.stderr) ?? nonEmptyString(prevCe?.stderr);
      const outcome = nextCe?.outcome ?? prevCe?.outcome;
      codeExecution = {
        ...(language !== undefined ? { language } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
        ...(stderr !== undefined ? { stderr } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
      };
    }
    const query = nonEmptyString(next.query) ?? nonEmptyString(prev.query);
    const queries = next.queries !== undefined && next.queries.length > 0 ? next.queries : prev.queries;
    const summary = nonEmptyString(next.summary) ?? nonEmptyString(prev.summary);
    this._factByKey.set(key, {
      id: next.id ?? prev.id,
      protocol: 'openai_responses',
      category: next.category,
      toolName: next.toolName,
      status: next.status === 'in_progress' && prev.status === 'completed' ? prev.status : next.status,
      ...(query !== undefined ? { query } : {}),
      ...(queries !== undefined && queries.length > 0 ? { queries } : {}),
      ...(sources !== undefined ? { sources } : {}),
      ...(fileIds !== undefined ? { fileIds } : {}),
      ...(codeExecution !== undefined ? { codeExecution } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
  }

  private _buildFacts(): NativeFact[] {
    const extraImageFileIds = new Map<string, string>();
    for (const [imageKey, record] of this._imageRecords) {
      if (record.materializedFileId !== undefined) extraImageFileIds.set(`img:${imageKey}`, record.materializedFileId);
    }
    const facts: NativeFact[] = [];
    for (const [key, fact] of this._factByKey) {
      const extraFileId = extraImageFileIds.get(key);
      if (extraFileId !== undefined) {
        const fileIds = mergeStringIdLists(fact.fileIds, [extraFileId]);
        facts.push({ ...fact, ...(fileIds !== undefined ? { fileIds } : {}) });
      } else {
        facts.push(fact);
      }
    }
    if (this._webCitations.length > 0) {
      const webIndex = facts.findIndex((fact) => fact.category === 'web');
      if (webIndex >= 0) {
        const existing = facts[webIndex]!;
        const sources = mergeCitationLists(existing.sources, this._webCitations);
        facts[webIndex] = { ...existing, ...(sources !== undefined ? { sources } : {}) };
      } else {
        facts.push({
          protocol: 'openai_responses',
          category: 'web',
          toolName: 'web_search',
          status: 'completed',
          sources: this._webCitations,
        });
      }
    }
    if (this._fileCitations.length > 0) {
      const fileIndex = facts.findIndex((fact) => fact.category === 'files');
      if (fileIndex >= 0) {
        const existing = facts[fileIndex]!;
        const sources = mergeCitationLists(existing.sources, this._fileCitations);
        facts[fileIndex] = { ...existing, ...(sources !== undefined ? { sources } : {}) };
      } else {
        facts.push({
          protocol: 'openai_responses',
          category: 'files',
          toolName: 'file_search',
          status: 'completed',
          sources: this._fileCitations,
        });
      }
    }
    return facts;
  }

  private _buildReplayItems(message: Message): Readonly<Record<string, unknown>>[] {
    const entries = Array.from(this._replaySourceItems.values()).toSorted((a, b) => a.order - b.order);
    const items: Readonly<Record<string, unknown>>[] = [];
    let functionCallIndex = 0;
    for (const entry of entries) {
      const item = entry.item;
      const type = readStringField(item, 'type');
      if (type === undefined) continue;
      if (type === 'image_generation_call') {
        const fileId = entry.imageKey !== undefined ? this._imageRecords.get(entry.imageKey)?.materializedFileId : undefined;
        items.push({
          ...item,
          result: undefined,
          ...(fileId !== undefined ? { kiki_file_id: fileId } : {}),
        });
        continue;
      }
      if (type === 'function_call') {
        const clean = cleanReplayAssistantItem(item, message.toolCalls[functionCallIndex]);
        functionCallIndex += 1;
        if (clean !== undefined) items.push(clean);
        continue;
      }
      if (type === 'reasoning' || type === 'message') {
        const clean = cleanReplayAssistantItem(item, undefined);
        if (clean !== undefined) items.push(clean);
        continue;
      }
      if (type === 'web_search_call' || type === 'custom_tool_call') {
        const hosted = projectHostedSearchCall(item);
        if (hosted !== undefined) items.push(hosted);
        continue;
      }
      if (isNativeServerToolItemType(type)) {
        if (item['status'] !== undefined && item['status'] !== 'completed') continue;
        items.push({ ...item });
      }
    }
    return items;
  }

  private _collectAnnotations(annotations: readonly RawObject[]): void {
    for (const ann of annotations) {
      const kind = readStringField(ann, 'type');
      const startIndex = nonNegativeNumber(ann['start_index'] ?? ann['startIndex']);
      const endIndex = nonNegativeNumber(ann['end_index'] ?? ann['endIndex']);
      const title = readStringField(ann, 'title') ?? readStringField(ann, 'filename');
      if (kind === 'url_citation') {
        const url = nonEmptyString(ann['url']);
        if (url === undefined) continue;
        const citation: NativeSourceCitation = {
          url,
          ...(title !== undefined ? { title } : {}),
          ...(startIndex !== undefined ? { startIndex } : {}),
          ...(endIndex !== undefined ? { endIndex } : {}),
        };
        const key = `${url}\u0000${citation.title ?? ''}\u0000${startIndex ?? ''}\u0000${endIndex ?? ''}`;
        if (this._seenWebCitationKeys.has(key)) continue;
        this._seenWebCitationKeys.add(key);
        this._webCitations.push(citation);
      } else if (kind === 'file_citation' || kind === 'container_file_citation') {
        const fileId = nonEmptyString(ann['file_id']);
        const url = nonEmptyString(ann['url']);
        const citationTitle = title ?? fileId;
        if (citationTitle === undefined && url === undefined) continue;
        const citation: NativeSourceCitation = {
          ...(url !== undefined ? { url } : {}),
          ...(citationTitle !== undefined ? { title: citationTitle } : {}),
          ...(startIndex !== undefined ? { startIndex } : {}),
          ...(endIndex !== undefined ? { endIndex } : {}),
        };
        const key = `${url ?? ''}\u0000${citationTitle ?? ''}\u0000${startIndex ?? ''}\u0000${endIndex ?? ''}`;
        if (this._seenFileCitationKeys.has(key)) continue;
        this._seenFileCitationKeys.add(key);
        this._fileCitations.push(citation);
      }
    }
  }

  private _recordNativeItem(item: RawObject, outputIndex?: number, finalized = false): void {
    const type = readStringField(item, 'type');
    if (type === undefined) return;

    if (type === 'message') {
      for (const part of readObjectArrayField(item, 'content') ?? []) {
        if (part['type'] === 'output_text') this._collectAnnotations(readObjectArrayField(part, 'annotations') ?? []);
      }
    }

    const order = outputIndex ?? this._replayOrderCounter++;
    if (outputIndex !== undefined) this._replayOrderCounter = Math.max(this._replayOrderCounter, outputIndex + 1);
    const id = nonEmptyString(item['id']);

    if (!isNativeServerToolItemType(type)) {
      if (type === 'reasoning' || type === 'message' || type === 'function_call') {
        const replayKey =
          type === 'function_call'
            ? `fc:${nonEmptyString(item['call_id']) ?? String(order)}`
            : `${type}:${id ?? String(order)}`;
        const prev = this._replaySourceItems.get(replayKey);
        this._replaySourceItems.set(replayKey, {
          item: mergeNonNullRecords(prev?.item, item),
          order: prev?.order ?? order,
        });
      }
      return;
    }

    this._hostedToolExecuted = true;
    this._sawNativeToolItem = true;

    if (type === 'image_generation_call') {
      const itemId = id;
      const imageKey = itemId !== undefined ? `id:${itemId}` : `idx:${outputIndex ?? order}`;
      const prevRecord = this._imageRecords.get(imageKey);
      const mergedItem = mergeNonNullRecords(prevRecord?.item, item);
      this._imageRecords.set(imageKey, {
        item: mergedItem,
        ...(itemId !== undefined ? { itemId } : {}),
        ...(outputIndex !== undefined ? { outputIndex } : prevRecord?.outputIndex !== undefined ? { outputIndex: prevRecord.outputIndex } : {}),
        ...(prevRecord?.materializedFileId !== undefined ? { materializedFileId: prevRecord.materializedFileId } : {}),
      });
      const summary = nonEmptyString(mergedItem['revised_prompt']);
      const hasImageResult =
        decodeImageResultBase64(mergedItem['result']) !== undefined || prevRecord?.materializedFileId !== undefined;
      const normalizedStatus = normalizeNativeFactStatus(
        mergedItem['status'],
        finalized ? (hasImageResult ? 'completed' : 'failed') : 'in_progress',
      );
      const status: NativeFactStatus = normalizedStatus === 'completed' && !hasImageResult ? 'failed' : normalizedStatus;
      this._upsertFact(`img:${imageKey}`, {
        ...(itemId !== undefined ? { id: itemId } : {}),
        protocol: 'openai_responses',
        category: 'media',
        toolName: 'image_generation',
        status,
        ...(summary !== undefined ? { summary } : {}),
      });
      const prevReplayImage = this._replaySourceItems.get(`img:${imageKey}`);
      this._replaySourceItems.set(`img:${imageKey}`, { item: mergedItem, order: prevReplayImage?.order ?? order, imageKey });
      return;
    }

    let fact: NativeFact;
    let key: string;
    if (type === 'web_search_call') {
      const action = readObjectField(item, 'action');
      const query = action !== undefined ? nonEmptyString(action['query']) ?? nonEmptyString(action['pattern']) : undefined;
      const queries = action !== undefined ? stringList(action['queries']) : undefined;
      const sources: NativeSourceCitation[] = [];
      const rawSources = action !== undefined && Array.isArray(action['sources']) ? action['sources'] : [];
      for (const rawSource of rawSources) {
        const sourceObj = asRawObject(rawSource);
        const url = sourceObj !== null ? nonEmptyString(sourceObj['url']) : nonEmptyString(rawSource);
        const title = sourceObj !== null ? nonEmptyString(sourceObj['title']) : undefined;
        if (url !== undefined) sources.push({ url, ...(title !== undefined ? { title } : {}) });
      }
      const actionUrl = action !== undefined ? nonEmptyString(action['url']) : undefined;
      if (actionUrl !== undefined) sources.push({ url: actionUrl });
      const mergedSources = mergeCitationLists(undefined, sources);
      fact = {
        ...(id !== undefined ? { id } : {}),
        protocol: 'openai_responses',
        category: 'web',
        toolName: 'web_search',
        status: normalizeNativeFactStatus(item['status'], finalized ? 'completed' : 'in_progress'),
        ...(query !== undefined ? { query } : {}),
        ...(queries !== undefined ? { queries } : {}),
        ...(mergedSources !== undefined ? { sources: mergedSources } : {}),
      };
      key = `web:${id ?? `idx:${order}`}`;
    } else if (type === 'custom_tool_call') {
      const name = nonEmptyString(item['name']) ?? 'custom_tool';
      const customId = nonEmptyString(item['call_id']) ?? id;
      const inputText = nonEmptyString(item['input']);
      fact = {
        ...(customId !== undefined ? { id: customId } : {}),
        protocol: 'openai_responses',
        category: name.startsWith('x_') ? 'web' : 'custom',
        toolName: name,
        status: normalizeNativeFactStatus(item['status'], 'completed'),
        ...(inputText !== undefined ? { query: inputText } : {}),
      };
      key = `custom:${customId ?? `idx:${order}`}`;
    } else if (type === 'code_interpreter_call') {
      const code = nonEmptyString(item['code']);
      const stdoutLogs: string[] = [];
      const stderrLogs: string[] = [];
      const sources: NativeSourceCitation[] = [];
      const fileIds: string[] = [];
      for (const output of readObjectArrayField(item, 'outputs') ?? []) {
        const logs = nonEmptyString(output['logs']) ?? nonEmptyString(output['stdout']);
        if (logs !== undefined) stdoutLogs.push(logs);
        const stderr = nonEmptyString(output['stderr']);
        if (stderr !== undefined) stderrLogs.push(stderr);
        const url = nonEmptyString(output['url']);
        if (url !== undefined) sources.push({ url });
        const outputFileId = nonEmptyString(output['file_id']);
        if (outputFileId !== undefined) fileIds.push(outputFileId);
      }
      const status = normalizeNativeFactStatus(item['status'], finalized ? 'completed' : 'in_progress');
      fact = {
        ...(id !== undefined ? { id } : {}),
        protocol: 'openai_responses',
        category: 'code',
        toolName: 'code_interpreter',
        status,
        codeExecution: {
          ...(code !== undefined ? { code } : {}),
          ...(stdoutLogs.length > 0 ? { stdout: stdoutLogs.join('\n') } : {}),
          ...(stderrLogs.length > 0 ? { stderr: stderrLogs.join('\n') } : {}),
          outcome: status,
        },
      };
      const mergedSources = mergeCitationLists(undefined, sources);
      if (mergedSources !== undefined) fact = { ...fact, sources: mergedSources };
      if (fileIds.length > 0) fact = { ...fact, fileIds };
      key = `ci:${id ?? `idx:${order}`}`;
    } else if (type === 'file_search_call') {
      const query = nonEmptyString(item['query']);
      const queries = stringList(item['queries']);
      fact = {
        ...(id !== undefined ? { id } : {}),
        protocol: 'openai_responses',
        category: 'files',
        toolName: 'file_search',
        status: normalizeNativeFactStatus(item['status'], finalized ? 'completed' : 'in_progress'),
        ...(query !== undefined ? { query } : {}),
        ...(queries !== undefined ? { queries } : {}),
      };
      key = `fs:${id ?? `idx:${order}`}`;
    } else if (type === 'mcp_call') {
      const name = nonEmptyString(item['name']) ?? 'mcp';
      const query = nonEmptyString(item['arguments']);
      const summary = nonEmptyString(item['error']) ?? nonEmptyString(item['server_label']);
      fact = {
        ...(id !== undefined ? { id } : {}),
        protocol: 'openai_responses',
        category: 'mcp',
        toolName: name,
        status: normalizeNativeFactStatus(item['status'], finalized ? 'completed' : 'in_progress'),
        ...(query !== undefined ? { query } : {}),
        ...(summary !== undefined ? { summary } : {}),
      };
      key = `mcp:${id ?? `idx:${order}`}`;
    } else {
      const callId = nonEmptyString(item['call_id']) ?? id;
      const name = nonEmptyString(item['name']) ?? type;
      const query = nonEmptyString(item['query']) ?? nonEmptyString(item['input']);
      fact = {
        ...(callId !== undefined ? { id: callId } : {}),
        protocol: 'openai_responses',
        category: 'custom',
        toolName: name,
        status: normalizeNativeFactStatus(item['status'], finalized ? 'completed' : 'in_progress'),
        ...(query !== undefined ? { query } : {}),
      };
      key = `other:${type}:${callId ?? `idx:${order}`}`;
    }

    this._upsertFact(key, fact);
    const replayKey = `${type}:${nonEmptyString(item['id']) ?? String(order)}`;
    const prevReplay = this._replaySourceItems.get(replayKey);
    this._replaySourceItems.set(replayKey, {
      item: mergeNonNullRecords(prevReplay?.item, item),
      order: prevReplay?.order ?? order,
    });
  }

  get id(): string | null {
    return this._id;
  }

  get usage(): TokenUsage | null {
    return this._usage;
  }

  get finishReason(): FinishReason | null {
    return this._finishReason;
  }

  get rawFinishReason(): string | null {
    return this._rawFinishReason;
  }

  get diagnostics(): StreamDiagnostics | undefined {
    return safeStreamDiagnostics(this._diagnostics);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<StreamedMessagePart> {
    for await (const part of this._iter) {
      if (this._diagnostics !== undefined) {
        if (part.type === 'text') this._diagnostics.emittedTextChars = addDiagnosticCount(this._diagnostics.emittedTextChars, part.text.length);
        if (part.type === 'function') this._diagnostics.emittedToolHeaders = addDiagnosticCount(this._diagnostics.emittedToolHeaders);
      }
      yield part;
    }
  }

  private _captureTerminalDiagnostics(response: RawObject, status: 'completed' | 'incomplete' | 'failed'): void {
    const diagnostics = this._diagnostics;
    if (diagnostics === undefined) return;
    diagnostics.terminalStatus = status;
    diagnostics.terminalTextParts = null;
    diagnostics.terminalTextChars = null;
    diagnostics.terminalToolCalls = null;
    const output = response['output'];
    if (!Array.isArray(output)) return;
    let textParts = 0;
    let textChars = 0;
    let toolCalls = 0;
    for (const value of output) {
      const item = asRawObject(value);
      if (item === null) return;
      if (item['type'] === 'function_call') toolCalls = addDiagnosticCount(toolCalls);
      if (item['type'] !== 'message') continue;
      const content = item['content'];
      if (!Array.isArray(content)) return;
      for (const value of content) {
        const part = asRawObject(value);
        if (part === null) return;
        if (part['type'] !== 'output_text') continue;
        const text = readStringField(part, 'text');
        if (text === undefined) return;
        textParts = addDiagnosticCount(textParts);
        textChars = addDiagnosticCount(textChars, text.length);
      }
    }
    diagnostics.terminalTextParts = textParts;
    diagnostics.terminalTextChars = textChars;
    diagnostics.terminalToolCalls = toolCalls;
  }

  private _captureFinishReasonFromResponse(response: RawObject): void {
    const status = readNullableStringField(response, 'status');
    const incomplete = readObjectField(response, 'incomplete_details');
    const incompleteReason = incomplete ? readStringField(incomplete, 'reason') : null;
    const normalized = normalizeResponsesFinishReason(status, incompleteReason);
    this._finishReason = normalized.finishReason;
    this._rawFinishReason = normalized.rawFinishReason;
    const output = readObjectArrayField(response, 'output');
    for (const [index, item] of (output ?? []).entries()) this._observeOutputItem(item, true, index);
    this._completedNormally = status === 'completed' && incomplete === undefined &&
      readObjectField(response, 'error') === undefined && output !== undefined;
  }

  private _observeOutputItem(item: RawObject, finalized = false, outputIndex?: number): void {
    const itemType = String(item['type']);
    const nativeToolItem = isNativeServerToolItemType(itemType);
    const hosted = isHostedSearchCall(item);
    if (hosted || nativeToolItem) {
      this._hostedToolExecuted = true;
      if (hosted && finalized) {
        const call = projectHostedSearchCall(item);
        if (call !== undefined) this._hostedCalls.set(call.type === 'web_search_call' ? `web:${call.id}` : `x:${call.call_id}`, call);
      }
    }
    this._recordNativeItem(item, outputIndex, finalized);
    this._observedOutput ||= !['message', 'reasoning'].includes(itemType) ||
      (readStringField(item, 'encrypted_content')?.length ?? 0) > 0 ||
      (readObjectArrayField(item, 'content') ?? []).some(part =>
        (readStringField(part, 'text')?.length ?? 0) > 0 || (readStringField(part, 'refusal')?.length ?? 0) > 0) ||
      (readObjectArrayField(item, 'summary') ?? []).some(part => (readStringField(part, 'text')?.length ?? 0) > 0);
    if (item['status'] === 'incomplete' || (!hosted && !nativeToolItem && !['message', 'reasoning', 'function_call'].includes(itemType))) {
      this._continuationBlocked = true;
    }
    if ((readObjectArrayField(item, 'content') ?? []).some(part => part['type'] === 'refusal' && (readStringField(part, 'refusal')?.length ?? 0) > 0)) {
      this._continuationBlocked = true;
    }
  }

  private _observeStreamOutput(type: string, event: RawObject): void {
    if (
      type.startsWith('response.web_search_call.') ||
      type.startsWith('response.image_generation_call.') ||
      type.startsWith('response.code_interpreter_call') ||
      type.startsWith('response.file_search_call.') ||
      type.startsWith('response.mcp_call.') ||
      type.startsWith('response.custom_tool_call')
    ) {
      this._hostedToolExecuted = true;
      this._observedOutput = true;
      return;
    }
    if (type === 'response.output_text.annotation.added') {
      const annotation = asRawObject(event['annotation']);
      if (annotation !== null) this._collectAnnotations([annotation]);
      return;
    }
    switch (type) {
      case 'response.output_text.delta':
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
      case 'response.refusal.delta':
        this._observedOutput ||= (readStringField(event, 'delta')?.length ?? 0) > 0;
        break;
      case 'response.output_text.done':
      case 'response.reasoning_summary_text.done':
      case 'response.reasoning_text.done':
        this._observedOutput ||= (readStringField(event, 'text')?.length ?? 0) > 0;
        break;
      case 'response.refusal.done':
        this._observedOutput ||= (readStringField(event, 'refusal')?.length ?? 0) > 0;
        break;
      case 'response.content_part.added':
      case 'response.content_part.done':
      case 'response.reasoning_summary_part.added':
      case 'response.reasoning_summary_part.done': {
        const part = readObjectField(event, 'part') ?? {};
        this._observedOutput ||= (readStringField(part, 'text')?.length ?? 0) > 0 || (readStringField(part, 'refusal')?.length ?? 0) > 0;
        break;
      }
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done':
        this._observedOutput = true;
        break;
      case 'response.created':
      case 'response.in_progress': {
        const output = readObjectArrayField(readObjectField(event, 'response') ?? {}, 'output') ?? [];
        for (const [index, item] of output.entries()) this._observeOutputItem(item, false, index);
        break;
      }
    }
  }

  private _extractUsage(usage: RawObject): void {
    const inputTokens = sanitizeTokenCount(readNumberField(usage, 'input_tokens'));
    const outputTokens = sanitizeTokenCount(readNumberField(usage, 'output_tokens'));
    const details = readObjectField(usage, 'input_tokens_details');
    const rawCached = details ? readNumberField(details, 'cached_tokens') : undefined;
    const cached = Math.min(sanitizeTokenCount(rawCached), inputTokens);
    this._usage = {
      inputOther: inputTokens - cached,
      output: outputTokens,
      inputCacheRead: cached,
      inputCacheCreation: 0,
    };
  }

  private async *_convertNonStreamResponse(
    response: RawObject,
  ): AsyncGenerator<StreamedMessagePart> {
    this._id = readStringField(response, 'id') ?? null;
    const usage = readObjectField(response, 'usage');
    if (usage !== undefined) {
      this._extractUsage(usage);
    }
    this._captureFinishReasonFromResponse(response);

    const output = readObjectArrayField(response, 'output');
    if (output === undefined) return;
    this._completedOutput = output;

    for (const item of output) {
      const outputItem = readResponseOutputItem(item, 'response.output item');

      if (outputItem.type === 'message') {
        for (const contentItem of outputItem.content) {
          if (contentItem['type'] === 'output_text') {
            const text = readStringField(contentItem, 'text');
            if (text !== undefined) {
              yield { type: 'text', text };
            }
          }
        }
      } else if (outputItem.type === 'function_call') {
        yield {
          type: 'function',
          id: functionCallId(outputItem.callId),
          name: requireFunctionCallName(outputItem),
          arguments: outputItem.arguments ?? null,
        } satisfies ToolCall;
      } else if (outputItem.type === 'reasoning') {
        let hasReasoningSummary = false;
        for (const summary of outputItem.summary) {
          const text = readStringField(summary, 'text');
          if (text === undefined) continue;
          hasReasoningSummary = true;
          const thinkPart: StreamedMessagePart = {
            type: 'think',
            think: text,
          };
          if (outputItem.encryptedContent !== undefined) {
            (thinkPart as { encrypted: string }).encrypted = outputItem.encryptedContent;
          }
          yield thinkPart;
        }
        if (!hasReasoningSummary) {
          const thinkPart: StreamedMessagePart = { type: 'think', think: '' };
          if (outputItem.encryptedContent !== undefined) {
            (thinkPart as { encrypted: string }).encrypted = outputItem.encryptedContent;
          }
          yield thinkPart;
        }
      }
    }
  }

  private async *_convertStreamResponse(
    response: AsyncIterable<RawObject>,
  ): AsyncGenerator<StreamedMessagePart> {
    const textByContent = new Map<string, string>();
    let hasUnindexedText = false;
    const textKey = (itemId: string | undefined, outputIndex: number | undefined, contentIndex: number | undefined): string =>
      JSON.stringify([responseStreamIndex(itemId, outputIndex), contentIndex ?? 0]);
    const yieldFinalTextSuffix = function* (
      text: string,
      itemId: string | undefined,
      outputIndex: number | undefined,
      contentIndex: number | undefined,
    ): Generator<StreamedMessagePart> {
      const key = textKey(itemId, outputIndex, contentIndex);
      if (!textByContent.has(key) && hasUnindexedText) return;
      const emitted = textByContent.get(key) ?? '';
      if (!text.startsWith(emitted)) {
        throw new ChatProviderError('OpenAI Responses final text does not match the streamed text deltas.');
      }
      textByContent.set(key, text);
      const suffix = text.slice(emitted.length);
      if (suffix.length > 0) yield { type: 'text', text: suffix };
    };
    const yieldFinalMessageText = function* (
      item: ResponseOutputItemView,
      outputIndex: number | undefined,
    ): Generator<StreamedMessagePart> {
      if (item.type !== 'message') return;
      for (const [contentIndex, content] of item.content.entries()) {
        if (content['type'] !== 'output_text') continue;
        yield* yieldFinalTextSuffix(
          requireStringField(content, 'text', 'final message output_text'),
          item.itemId,
          outputIndex,
          contentIndex,
        );
      }
    };
    interface FunctionCallSlot {
      readonly slotKey: string | number;
      readonly itemId?: string;
      readonly outputIndex?: number;
      readonly callId?: string;
      readonly emittedId: string;
      readonly name: string;
      emittedArgs: string;
      matchedInTerminal: boolean;
    }
    let nextSyntheticSlot = 0;
    const functionCallSlots: FunctionCallSlot[] = [];
    const slotByKey = new Map<string | number, FunctionCallSlot>();
    let lastUnindexedSlot: FunctionCallSlot | undefined;
    const streamedReasoningSummaryByIndex = new Map<number | string, boolean>();
    const streamedReasoningSummaryTextByIndex = new Map<number | string, string>();
    const emittedReasoningEncryptedByIndex = new Map<number | string, string>();
    const completedReasoningIndexes = new Set<number | string>();
    let hasUnindexedReasoningSummary = false;
    let unindexedReasoningSummaryText = '';
    let unindexedReasoningEncrypted: string | undefined;
    let hasCompletedUnindexedReasoning = false;

    const registerFunctionCallSlot = (
      itemId: string | undefined,
      outputIndex: number | undefined,
      callId: string | undefined,
      name: string,
      initialArgs: string,
      matchedInTerminal: boolean,
    ): FunctionCallSlot => {
      const explicitKey = responseStreamIndex(itemId, outputIndex);
      const slotKey = explicitKey ?? `__unindexed_fc_${nextSyntheticSlot++}`;
      if (slotByKey.has(slotKey)) {
        throw new ChatProviderError(
          `OpenAI Responses received duplicate function_call for stream index ${formatResponseStreamIndex(slotKey)}.`,
        );
      }
      const slot: FunctionCallSlot = {
        slotKey,
        itemId,
        outputIndex,
        callId,
        emittedId: functionCallId(callId),
        name,
        emittedArgs: initialArgs,
        matchedInTerminal,
      };
      functionCallSlots.push(slot);
      slotByKey.set(slotKey, slot);
      if (explicitKey === undefined) {
        lastUnindexedSlot = slot;
      }
      return slot;
    };

    const resolveFunctionCallSlot = (
      itemId: string | undefined,
      outputIndex: number | undefined,
      context: string,
    ): FunctionCallSlot => {
      const explicitKey = responseStreamIndex(itemId, outputIndex);
      if (explicitKey !== undefined) {
        const direct = slotByKey.get(explicitKey);
        if (direct !== undefined) return direct;
        if (outputIndex !== undefined) {
          const byOutput = functionCallSlots.find((candidate) => candidate.outputIndex === outputIndex);
          if (byOutput !== undefined) return byOutput;
        }
        failResponsesDecode(
          context,
          `received function-call event for unknown stream index ${formatResponseStreamIndex(explicitKey)}.`,
        );
      }
      if (lastUnindexedSlot === undefined) {
        failResponsesDecode(
          context,
          'received function-call event for unknown stream index <unindexed>.',
        );
      }
      return lastUnindexedSlot;
    };

    const yieldSlotFinalSuffix = function* (
      slot: FunctionCallSlot,
      finalArguments: string,
    ): Generator<StreamedMessagePart> {
      if (finalArguments === slot.emittedArgs) return;
      if (!finalArguments.startsWith(slot.emittedArgs)) {
        throw new ChatProviderError(
          `OpenAI Responses final function-call arguments for stream index ${formatResponseStreamIndex(
            slot.slotKey,
          )} do not match the streamed argument deltas.`,
        );
      }
      const suffix = finalArguments.slice(slot.emittedArgs.length);
      slot.emittedArgs = finalArguments;
      if (suffix.length === 0) return;
      yield {
        type: 'tool_call_part',
        index: slot.slotKey,
        argumentsPart: suffix,
      };
    };

    const diagnostics = this._diagnostics!;
    const counters = new Map<string, keyof Pick<StreamDiagnostics, 'textDeltaCount' | 'textDoneCount' | 'contentPartAddedCount' | 'outputItemAddedCount' | 'outputItemDoneCount' | 'terminalEventCount' | 'errorEventCount'>>([
      ['response.output_text.delta', 'textDeltaCount'], ['response.output_text.done', 'textDoneCount'],
      ['response.content_part.added', 'contentPartAddedCount'], ['response.output_item.added', 'outputItemAddedCount'],
      ['response.output_item.done', 'outputItemDoneCount'], ['response.completed', 'terminalEventCount'],
      ['response.incomplete', 'terminalEventCount'], ['response.failed', 'terminalEventCount'],
      ['error', 'errorEventCount'],
    ]);
    let readingEvent = true;
    try {
      for await (const chunk of response) {
        readingEvent = false;
        diagnostics.eventCount = addDiagnosticCount(diagnostics.eventCount);
        const type = readStringField(chunk, 'type');
        const counter = type === undefined ? undefined : counters.get(type);
        if (counter !== undefined) diagnostics[counter] = addDiagnosticCount(diagnostics[counter]);
        if (type === undefined) {
          if (!hasOwn(chunk, 'type')) {
            const message = readStringField(chunk, 'message');
            if (message !== undefined) {
              diagnostics.endSource = 'event_error';
              diagnostics.errorEventCount = addDiagnosticCount(diagnostics.errorEventCount);
              throw malformedStreamErrorEvent(message, this._convertErrorHook);
            }
          }
          failResponsesDecode('stream event.type', 'must be a string.');
        }

        this._notifyIdleActivity();
        this._observeStreamOutput(type, chunk);
        switch (type) {
          case 'response.output_text.delta': {
            const text = requireStringField(chunk, 'delta', type);
            const itemId = readStringField(chunk, 'item_id');
            const outputIndex = readNumberField(chunk, 'output_index');
            if (itemId === undefined && outputIndex === undefined) hasUnindexedText = true;
            const key = textKey(itemId, outputIndex, readNumberField(chunk, 'content_index'));
            textByContent.set(key, (textByContent.get(key) ?? '') + text);
            yield { type: 'text', text };
            break;
          }
          case 'response.output_text.done':
            yield* yieldFinalTextSuffix(
              requireStringField(chunk, 'text', type),
              readStringField(chunk, 'item_id'),
              readNumberField(chunk, 'output_index'),
              readNumberField(chunk, 'content_index'),
            );
            break;
          case 'response.created':
          case 'response.in_progress': {
            const responseObject = requireObjectField(chunk, 'response', type);
            const respId = readStringField(responseObject, 'id');
            if (respId !== undefined) {
              this._id = respId;
            }
            break;
          }
          case 'response.content_part.added':
          case 'response.content_part.done': {
            const part = requireObjectField(chunk, 'part', type);
            if (part['type'] === 'refusal' && (readStringField(part, 'refusal')?.length ?? 0) > 0) this._continuationBlocked = true;
            if (part['type'] === 'output_text') {
              yield* yieldFinalTextSuffix(
                requireStringField(part, 'text', type),
                readStringField(chunk, 'item_id'),
                readNumberField(chunk, 'output_index'),
                readNumberField(chunk, 'content_index'),
              );
            }
            break;
          }
          case 'response.output_item.added': {
            const addedRawItem = requireObjectField(chunk, 'item', type);
            const outputIndex = readNumberField(chunk, 'output_index');
            this._observeOutputItem(addedRawItem, false, outputIndex);
            const item = readResponseOutputItem(addedRawItem, `${type}.item`);
            yield* yieldFinalMessageText(item, outputIndex);
            if (item.type === 'function_call') {
              const name = requireFunctionCallName(item);
              const slot = registerFunctionCallSlot(
                item.itemId,
                outputIndex,
                item.callId,
                name,
                item.arguments ?? '',
                false,
              );
              const tc: ToolCall = {
                type: 'function',
                id: slot.emittedId,
                name: slot.name,
                arguments: item.arguments ?? null,
                _streamIndex: slot.slotKey,
              };
              yield tc;
            }
            break;
          }
          case 'response.output_item.done': {
            const rawDoneItem = requireObjectField(chunk, 'item', type);
            const outputIndex = readNumberField(chunk, 'output_index');
            this._observeOutputItem(rawDoneItem, true, outputIndex);
            const item = readResponseOutputItem(rawDoneItem, `${type}.item`);
            this._doneOutputItems.push({ order: outputIndex ?? this._doneOutputItems.length, item: rawDoneItem });
            yield* yieldFinalMessageText(item, outputIndex);
            if (item.type === 'reasoning') {
              const streamIndex = responseStreamIndex(item.itemId, outputIndex);
              if (streamIndex === undefined) {
                hasCompletedUnindexedReasoning = true;
              } else {
                completedReasoningIndexes.add(streamIndex);
              }
              const streamedSummary =
                hasUnindexedReasoningSummary ||
                (streamIndex !== undefined && streamedReasoningSummaryByIndex.get(streamIndex) === true);
              const summaryTexts: string[] = [];
              for (const summary of item.summary) {
                const text = readStringField(summary, 'text');
                if (text !== undefined) summaryTexts.push(text);
              }
              const joinedSummary = summaryTexts.join('');
              const emittedSummary =
                streamIndex === undefined
                  ? unindexedReasoningSummaryText
                  : (streamedReasoningSummaryTextByIndex.get(streamIndex) ??
                    (hasUnindexedReasoningSummary ? unindexedReasoningSummaryText : ''));
              if (emittedSummary.length > 0 && joinedSummary.length > 0 && !joinedSummary.startsWith(emittedSummary)) {
                throw new ChatProviderError(
                  'OpenAI Responses final reasoning summary does not match the streamed reasoning deltas.',
                );
              }
              const nextSummary = joinedSummary.length > 0 ? joinedSummary : emittedSummary;
              if (streamIndex === undefined) {
                unindexedReasoningSummaryText = nextSummary;
                if (item.encryptedContent !== undefined) unindexedReasoningEncrypted = item.encryptedContent;
              } else {
                streamedReasoningSummaryTextByIndex.set(streamIndex, nextSummary);
                if (item.encryptedContent !== undefined) {
                  emittedReasoningEncryptedByIndex.set(streamIndex, item.encryptedContent);
                }
              }
              if (!streamedSummary && summaryTexts.length > 0) {
                for (let idx = 0; idx < summaryTexts.length; idx += 1) {
                  const thinkPart: StreamedMessagePart = { type: 'think', think: summaryTexts[idx]! };
                  if (item.encryptedContent !== undefined) {
                    (thinkPart as { encrypted: string }).encrypted = item.encryptedContent;
                  }
                  yield thinkPart;
                }
                break;
              }
              const missingSummarySuffix = joinedSummary.length > 0 ? joinedSummary.slice(emittedSummary.length) : '';
              const thinkPart: StreamedMessagePart = { type: 'think', think: missingSummarySuffix };
              if (item.encryptedContent !== undefined) {
                (thinkPart as { encrypted: string }).encrypted = item.encryptedContent;
              }
              yield thinkPart;
            } else if (item.type === 'function_call') {
              const slot = resolveFunctionCallSlot(item.itemId, outputIndex, type);
              if (
                (item.name !== undefined && item.name !== slot.name) ||
                (item.callId !== undefined && slot.callId !== undefined && item.callId !== slot.callId)
              ) {
                throw new ChatProviderError(
                  'OpenAI Responses output_item.done function_call does not match the streamed tool call metadata.',
                );
              }
              if (typeof item.arguments === 'string') {
                yield* yieldSlotFinalSuffix(slot, item.arguments);
              }
            }
            break;
          }
          case 'response.function_call_arguments.delta': {
            const slot = resolveFunctionCallSlot(
              readStringField(chunk, 'item_id'),
              readNumberField(chunk, 'output_index'),
              type,
            );
            const argumentsPart = requireStringField(chunk, 'delta', type);
            slot.emittedArgs += argumentsPart;
            yield {
              type: 'tool_call_part',
              index: slot.slotKey,
              argumentsPart,
            };
            break;
          }
          case 'response.function_call_arguments.done': {
            const functionArguments = requireStringField(chunk, 'arguments', type);
            const slot = resolveFunctionCallSlot(
              readStringField(chunk, 'item_id'),
              readNumberField(chunk, 'output_index'),
              type,
            );
            yield* yieldSlotFinalSuffix(slot, functionArguments);
            break;
          }
          case 'response.reasoning_summary_part.added':
            yield { type: 'think', think: '' };
            break;
          case 'response.reasoning_summary_text.delta': {
            const delta = requireStringField(chunk, 'delta', type);
            const streamIndex = responseStreamIndex(
              readStringField(chunk, 'item_id'),
              readNumberField(chunk, 'output_index'),
            );
            if (streamIndex === undefined) {
              hasUnindexedReasoningSummary = true;
              unindexedReasoningSummaryText += delta;
            } else {
              streamedReasoningSummaryByIndex.set(streamIndex, true);
              streamedReasoningSummaryTextByIndex.set(
                streamIndex,
                (streamedReasoningSummaryTextByIndex.get(streamIndex) ?? '') + delta,
              );
            }
            yield { type: 'think', think: delta };
            break;
          }
          case 'response.refusal.delta':
          case 'response.refusal.done':
            this._continuationBlocked ||= (readStringField(chunk, type === 'response.refusal.delta' ? 'delta' : 'refusal')?.length ?? 0) > 0;
            break;
          case 'response.completed':
          case 'response.incomplete': {
            const responseObject = requireObjectField(chunk, 'response', type);
            diagnostics.endSource = 'terminal';
            this._captureTerminalDiagnostics(responseObject, type === 'response.completed' ? 'completed' : 'incomplete');
            const respId = readStringField(responseObject, 'id');
            if (respId !== undefined) {
              this._id = respId;
            }
            const usage = readObjectField(responseObject, 'usage');
            if (usage !== undefined) {
              this._extractUsage(usage);
            }
            this._captureFinishReasonFromResponse(responseObject);
            if (type !== 'response.completed') this._completedNormally = false;
            const terminalOutput = readObjectArrayField(responseObject, 'output');
            if (type === 'response.completed' && terminalOutput !== undefined) {
              this._completedOutput = terminalOutput;
              this._canonicalToolCallOrder = [];
            }
            for (const [outputIndex, rawItem] of (terminalOutput ?? []).entries()) {
              const item = readResponseOutputItem(rawItem, `${type}.output item`);
              yield* yieldFinalMessageText(item, outputIndex);
              if (type !== 'response.completed') continue;
              if (item.type === 'function_call') {
                const status = readStringField(rawItem, 'status');
                if (status !== undefined && status !== 'completed') {
                  throw new ChatProviderError(
                    `OpenAI Responses terminal function_call has non-completed status "${status}".`,
                  );
                }
                const finalArgs = item.arguments;
                if (typeof finalArgs !== 'string') {
                  throw new ChatProviderError('OpenAI Responses terminal function_call is missing arguments.');
                }
                const finalName = requireFunctionCallName(item);
                let matched: FunctionCallSlot | undefined;
                if (item.itemId !== undefined) {
                  matched = slotByKey.get(item.itemId) ?? functionCallSlots.find((candidate) => candidate.itemId === item.itemId);
                }
                if (matched === undefined) {
                  const byOutputKey = slotByKey.get(outputIndex);
                  if (byOutputKey !== undefined && byOutputKey.itemId === undefined) {
                    matched = byOutputKey;
                  }
                }
                if (matched === undefined && item.callId !== undefined) {
                  matched = functionCallSlots.find(
                    (candidate) => !candidate.matchedInTerminal && candidate.callId === item.callId,
                  );
                }
                if (matched === undefined && item.itemId === undefined && item.callId === undefined) {
                  matched = functionCallSlots.find(
                    (candidate) =>
                      !candidate.matchedInTerminal &&
                      candidate.itemId === undefined &&
                      candidate.outputIndex === undefined &&
                      candidate.callId === undefined &&
                      candidate.name === finalName &&
                      finalArgs.startsWith(candidate.emittedArgs),
                  );
                }
                if (matched !== undefined) {
                  if (
                    matched.matchedInTerminal ||
                    matched.name !== finalName ||
                    (matched.itemId !== undefined && item.itemId !== undefined && matched.itemId !== item.itemId) ||
                    (matched.callId !== undefined && item.callId !== undefined && matched.callId !== item.callId)
                  ) {
                    throw new ChatProviderError(
                      'OpenAI Responses terminal function_call does not match the streamed tool call metadata.',
                    );
                  }
                  matched.matchedInTerminal = true;
                  yield* yieldSlotFinalSuffix(matched, finalArgs);
                  this._canonicalToolCallOrder?.push(matched.slotKey);
                } else {
                  const slot = registerFunctionCallSlot(
                    item.itemId,
                    outputIndex,
                    item.callId,
                    finalName,
                    finalArgs,
                    true,
                  );
                  this._canonicalToolCallOrder?.push(slot.slotKey);
                  yield {
                    type: 'function',
                    id: slot.emittedId,
                    name: slot.name,
                    arguments: finalArgs,
                    _streamIndex: slot.slotKey,
                  };
                }
              } else if (item.type === 'reasoning') {
                const streamIndex = responseStreamIndex(item.itemId, outputIndex);
                const summaryTexts: string[] = [];
                for (const summary of item.summary) {
                  const text = readStringField(summary, 'text');
                  if (text !== undefined) summaryTexts.push(text);
                }
                const joinedSummary = summaryTexts.join('');
                const emittedSummary =
                  streamIndex === undefined
                    ? unindexedReasoningSummaryText
                    : (streamedReasoningSummaryTextByIndex.get(streamIndex) ??
                      (hasUnindexedReasoningSummary ? unindexedReasoningSummaryText : ''));
                const emittedEncrypted =
                  streamIndex === undefined
                    ? unindexedReasoningEncrypted
                    : emittedReasoningEncryptedByIndex.get(streamIndex);
                if (emittedSummary.length > 0 && joinedSummary.length > 0 && !joinedSummary.startsWith(emittedSummary)) {
                  throw new ChatProviderError(
                    'OpenAI Responses final reasoning summary does not match the streamed reasoning deltas.',
                  );
                }
                if (
                  emittedEncrypted !== undefined &&
                  item.encryptedContent !== undefined &&
                  emittedEncrypted !== item.encryptedContent
                ) {
                  throw new ChatProviderError(
                    'OpenAI Responses final reasoning encrypted_content does not match the streamed item.',
                  );
                }
                const alreadyCompleted =
                  streamIndex === undefined
                    ? hasCompletedUnindexedReasoning
                    : completedReasoningIndexes.has(streamIndex);
                const missingSummary = joinedSummary.length > 0 ? joinedSummary.slice(emittedSummary.length) : '';
                const missingEncrypted =
                  item.encryptedContent !== undefined && item.encryptedContent !== emittedEncrypted
                    ? item.encryptedContent
                    : undefined;
                if (missingSummary.length > 0 || missingEncrypted !== undefined) {
                  const nextSummary = joinedSummary.length > 0 ? joinedSummary : emittedSummary;
                  if (streamIndex === undefined) {
                    unindexedReasoningSummaryText = nextSummary;
                    if (item.encryptedContent !== undefined) unindexedReasoningEncrypted = item.encryptedContent;
                    hasCompletedUnindexedReasoning = true;
                  } else {
                    streamedReasoningSummaryTextByIndex.set(streamIndex, nextSummary);
                    if (item.encryptedContent !== undefined) {
                      emittedReasoningEncryptedByIndex.set(streamIndex, item.encryptedContent);
                    }
                    completedReasoningIndexes.add(streamIndex);
                  }
                  if (!alreadyCompleted && emittedSummary.length === 0 && summaryTexts.length > 0) {
                    for (const text of summaryTexts) {
                      const thinkPart: StreamedMessagePart = { type: 'think', think: text };
                      if (missingEncrypted !== undefined) {
                        (thinkPart as { encrypted: string }).encrypted = missingEncrypted;
                      }
                      yield thinkPart;
                    }
                  } else {
                    const thinkPart: StreamedMessagePart = { type: 'think', think: missingSummary };
                    if (missingEncrypted !== undefined) {
                      (thinkPart as { encrypted: string }).encrypted = missingEncrypted;
                    }
                    yield thinkPart;
                  }
                }
              }
            }
            if (type === 'response.completed' && terminalOutput !== undefined) {
              for (const slot of functionCallSlots) {
                if (!slot.matchedInTerminal) {
                  throw new ChatProviderError(
                    'OpenAI Responses response.completed omitted a streamed function_call item.',
                  );
                }
              }
            }
            break;
          }
          case 'error': {
            diagnostics.endSource = 'event_error';
            const error = readObjectField(chunk, 'error') ?? chunk;
            const message = requireStringField(error, 'message', type);
            throw errorFromOpenAIResponsesEvent(
              'OpenAI Responses stream error',
              readNullableStringField(error, 'code') ?? null,
              message,
              readNullableStringField(error, 'param') ?? null,
              { rawEvent: chunk, convertErrorHook: this._convertErrorHook },
            );
          }
          case 'response.failed': {
            diagnostics.endSource = 'event_error';
            diagnostics.errorEventCount = addDiagnosticCount(diagnostics.errorEventCount);
            const responseObject = requireObjectField(chunk, 'response', type);
            this._captureTerminalDiagnostics(responseObject, 'failed');
            const usage = readObjectField(responseObject, 'usage');
            if (usage !== undefined) this._extractUsage(usage);
            const output = readObjectArrayField(responseObject, 'output') ?? [];
            for (const [index, item] of output.entries()) this._observeOutputItem(item, false, index);
            const error = readResponsesFailedResponseError(responseObject);
            const failure = error === undefined
              ? attachErrorDetails(new ChatProviderError(
                `OpenAI Responses response.failed: ${formatResponsesFailedResponse(responseObject)}`,
              ), { ...providerStreamErrorDetails({ type, code: null }), errorSource: 'provider_event' })
              : errorFromOpenAIResponsesEvent(
                'OpenAI Responses response.failed', error.code, error.message, null,
                { rawEvent: chunk, convertErrorHook: this._convertErrorHook },
              );
            throw failure;
          }
          default:
            break;
        }
        readingEvent = true;
      }
      if (diagnostics.endSource === 'in_progress') {
        diagnostics.endSource = 'eof';
        throw new APIConnectionError('OpenAI Responses stream ended before a terminal response event.');
      }
    } catch (error: unknown) {
      if (this._cancelled || isAbortError(error)) {
        diagnostics.endSource = 'cancelled';
        throw attachStreamDiagnostics(createAbortError(), diagnostics);
      }
      if (readingEvent && diagnostics.endSource === 'terminal' && this.completionAuthority === 'normal' &&
        !(error instanceof ResponsesWebSocketError) &&
        !(error instanceof OpenAIAPIError && error.error !== undefined)) return;
      if (diagnostics.endSource !== 'event_error' && diagnostics.endSource !== 'eof') diagnostics.endSource = readingEvent ? 'sdk_error' : 'local_error';
      const converted = sdkResponsesRequestError(error, this._convertErrorHook) ?? transportStatusError(error) ??
        transportClosureError(error) ?? transportLocalError(error) ?? convertOpenAIError(error, this._convertErrorHook);
      const failure = attachStreamDiagnostics(withTransportRetryDenial(converted, error), diagnostics);
      attachErrorDetails(failure, { responsesTransport: this._transportDiagnostics() });
      if (this._observedOutput) noteExecutedRequestDelivery(failure);
      if (this._hostedToolExecuted) {
        noteConfirmedRequestExecution(failure);
        attachErrorDetails(failure, { server_tool_executed: true });
      }
      if (this._continuationBlocked) attachErrorDetails(failure, { retry: false });
      throw failure;
    } finally {
      if (diagnostics.endSource === 'in_progress') diagnostics.endSource = 'cancelled';
    }
  }
}

export class OpenAIResponsesChatProvider implements ChatProvider {
  readonly name: string = 'openai-responses';

  private readonly _model: string;
  private readonly _stream: boolean;
  private readonly _apiKey: string | undefined;
  private readonly _baseUrl: string | undefined;
  private readonly _defaultHeaders: Record<string, string> | undefined;
  private readonly _requestCompression: ReturnType<typeof createRequestCompressionFetch>;
  private readonly _responsesWebSocket: ResponsesWebSocketConfig | undefined;
  private readonly _guardDelivery: boolean;
  private readonly _thinkingEffort: ThinkingEffort | undefined;
  private readonly _offEffort: string | undefined;
  private readonly _generationKwargs: OpenAIResponsesGenerationKwargs;
  private readonly _toolMessageConversion: ToolMessageConversion;
  private readonly _audioIn: boolean;
  private readonly _client: OpenAI | undefined;
  private readonly _httpClient: unknown;
  private readonly _clientFactory: ((auth: ProviderRequestAuth) => OpenAI) | undefined;
  private readonly _convertErrorHook: ((error: unknown) => ChatProviderError | undefined) | undefined;
  private readonly _wsConnectionReplayScopes = new WeakMap<ResponsesRequestTransport, string>();

  constructor(options: OpenAIResponsesOptions) {
    const apiKey = options.apiKey ?? process.env['OPENAI_API_KEY'];
    this._apiKey = apiKey === undefined || apiKey.length === 0 ? undefined : apiKey;
    this._baseUrl = options.baseUrl ?? 'https://api.openai.com/v1';
    this._defaultHeaders = options.defaultHeaders;
    this._requestCompression = createRequestCompressionFetch(options.requestCompression);
    this._responsesWebSocket = options.responsesWebSocket;
    this._guardDelivery = options.requestCompression !== undefined && options.requestCompression.encoding !== 'off' &&
      matchesProviderTarget(`${this._baseUrl.replace(/\/$/, '')}/responses`, options.requestCompression.targets);
    this._model = options.model;
    this._stream = true;
    this._thinkingEffort = options.thinkingEffort;
    this._offEffort = options.offEffort;
    this._generationKwargs = {};
    this._toolMessageConversion = options.toolMessageConversion ?? null;
    this._audioIn = options.audioIn === true;
    this._httpClient = options.httpClient;
    this._clientFactory = options.clientFactory;
    this._convertErrorHook = options.convertError;

    if (options.maxOutputTokens !== undefined) {
      this._generationKwargs.max_output_tokens = options.maxOutputTokens;
    }

    this._client = this._apiKey === undefined ? undefined : this._buildClient(this._apiKey);
  }

  get modelName(): string {
    return this._model;
  }

  get thinkingEffort(): ThinkingEffort | null {
    return this._thinkingEffort ?? null;
  }

  get maxCompletionTokens(): number | undefined {
    return this._generationKwargs.max_output_tokens;
  }

  async generate(
    systemPrompt: string,
    tools: Tool[],
    history: Message[],
    options?: GenerateOptions,
  ): Promise<StreamedMessage> {
    const normalizedHistory = normalizeToolCallIdsForProvider(history, OPENAI_RESPONSES_TOOL_CALL_ID_POLICY);
    let kwargs: Record<string, unknown> = { ...this._generationKwargs };

    if (options?.cacheKey !== undefined) {
      kwargs = { ...kwargs, prompt_cache_key: options.cacheKey };
    }
    if (options?.serviceTier !== undefined) {
      kwargs = { ...kwargs, service_tier: options.serviceTier };
    }
    if (options?.sampling?.temperature !== undefined) {
      kwargs = { ...kwargs, temperature: options.sampling.temperature };
    }
    if (options?.sampling?.topP !== undefined) {
      kwargs = { ...kwargs, top_p: options.sampling.topP };
    }

    const thinking =
      options?.thinking ??
      (this._thinkingEffort !== undefined ? { effort: this._thinkingEffort } : undefined);
    if (thinking !== undefined) {
      const effort =
        thinking.effort === 'off'
          ? this._offEffort
          : thinking.effort === 'on'
            ? undefined
            : thinking.effort;
      kwargs = { ...kwargs, reasoning_effort: effort };
    }

    if (options?.maxCompletionTokens !== undefined) {
      let cap = options.maxCompletionTokens;
      if (
        options.usedContextTokens !== undefined &&
        options.maxContextTokens !== undefined &&
        options.maxContextTokens > 0
      ) {
        cap = Math.min(cap, options.maxContextTokens - options.usedContextTokens);
      }
      kwargs = { ...kwargs, max_output_tokens: Math.max(1, cap) };
    }

    const reasoningEffort = kwargs['reasoning_effort'] as string | undefined;
    delete kwargs['reasoning_effort'];

    if (reasoningEffort !== undefined) {
      kwargs['reasoning'] = {
        effort: reasoningEffort === 'persistent' ? 'disabled' : reasoningEffort,
        summary: 'auto',
      };
      kwargs['include'] = ['reasoning.encrypted_content'];
    }

    for (const key of Object.keys(kwargs)) {
      if (kwargs[key] === undefined) {
        delete kwargs[key];
      }
    }

    if (
      options?.requestIdentity?.suppressUserAgent === true &&
      (this._httpClient !== undefined || this._clientFactory !== undefined)
    ) {
      throw new Error2(
        RequestIdentityErrors.codes.REQUEST_IDENTITY_UNSUPPORTED,
        'request identity none requires the final fetch suppression seam',
      );
    }

    let transportDiagnostics = sseTransportDiagnostics;
    try {
      const nativeTools = asNativeToolRequestPlan(options?.nativeTools);
      const nativeHeaders = sanitizeNativeRequestHeaders(nativeTools?.headers);
      const authBase = options?.auth !== undefined || nativeHeaders !== undefined
        ? { ...options?.auth, headers: mergeRequestHeaders(nativeHeaders, undefined, options?.auth?.headers) }
        : undefined;
      const auth = mergeProviderRequestAuth(authBase, options?.headers);
      const client = this._createClient(auth);
      const headers = finalizeProviderRequestHeaders(mergeRequestHeaders(this._defaultHeaders, undefined, auth?.headers), auth);
      const effectiveBaseUrl = client.baseURL ?? this._baseUrl;
      const isChatGptCodex = isChatGptCodexBackend(effectiveBaseUrl);
      const authPrincipal = authPrincipalFingerprint(auth, headers, this._apiKey);
      const searchOrigin = hostedSearchOrigin(this._model, effectiveBaseUrl,
        headers, options?.threadScopeKey, options?.cacheKey);
      const nativeOutputOrigin = createHash('sha256')
        .update(JSON.stringify([searchOrigin, authPrincipal]))
        .digest('hex');
      const replayScopeHeaders = nativeTools === undefined
        ? DEFAULT_REPLAY_SCOPE_HEADERS
        : (nativeTools.replayScopeHeaders ?? []);
      const replayScopeEnabled = replayScopeHeaders.length > 0;
      const { baseNativeOrigin, embeddedReplayScope } = resolveNativeBaseOrigin({
        ...(options?.nativeReplayOrigin !== undefined ? { nativeReplayOrigin: options.nativeReplayOrigin } : {}),
        authPrincipal,
        fallbackOrigin: nativeOutputOrigin,
      });
      const requestHeaderReplayScope = replayScopeEnabled
        ? extractReplayScopeFromHeaders(headers, replayScopeHeaders)
        : undefined;
      const targetReplayScope = replayScopeEnabled ? (requestHeaderReplayScope ?? embeddedReplayScope) : undefined;
      const targetNativeOrigin = formatNativeReplayOrigin(baseNativeOrigin, targetReplayScope);
      const input = convertHistoryMessages(
        normalizedHistory,
        this._model,
        this._toolMessageConversion,
        this._audioIn,
        searchOrigin,
        nativeOutputOrigin,
        targetNativeOrigin,
        options?.targetSupportsImageInput,
        nativeTools?.summaryLimits,
      );
      const nativeWireTools = nativeTools !== undefined
        ? nativeTools.descriptors.flatMap((descriptor) => descriptor.wire !== undefined ? [descriptor.wire] : [])
        : hostedSearchTools(tools, options?.requestParams?.['tools']);
      const wireTools: unknown[] = [...tools.map(convertTool), ...nativeWireTools];
      const createParams: Record<string, unknown> = {
        model: this._model,
        input,
        tools: wireTools,
        store: false,
        stream: this._stream,
        ...kwargs,
      };
      if (wireTools.length > 0 && options?.toolChoice !== undefined) {
        createParams['tool_choice'] = options.toolChoice;
      }
      if (systemPrompt) {
        if (!isChatGptCodex && usesOpenAIResponsesDeveloperRole(this._model)) {
          input.unshift({
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: systemPrompt }],
          });
        } else {
          createParams['instructions'] = systemPrompt;
        }
      }
      if (options?.responseFormat !== undefined) {
        createParams['text'] = {
          ...asRawObject(createParams['text']),
          ...responseFormatToResponsesText(options.responseFormat),
        };
      }
      if (options?.requestIdentity?.responsesClientMetadata !== undefined) {
        createParams['client_metadata'] = options.requestIdentity.responsesClientMetadata;
      }
      applyMissingProperties(createParams, nativeTools?.requestConfig);
      applyMissingProperties(createParams, options?.deterministicVendorFields);
      applyMissingProperties(createParams, options?.requestParams);
      const hasResponsesClientMetadata = options?.requestIdentity?.responsesClientMetadata !== undefined &&
        options.requestIdentity.suppressIdentity !== true;
      if (isChatGptCodex) {
        createParams['instructions'] ??= 'You are a helpful assistant.';
        createParams['text'] ??= { verbosity: 'low' };
        if (wireTools.length > 0) createParams['tool_choice'] ??= 'auto';
        createParams['parallel_tool_calls'] ??= true;
        delete createParams['max_output_tokens'];
      } else if (hasResponsesClientMetadata) {
        if (wireTools.length > 0) createParams['tool_choice'] ??= 'auto';
        createParams['parallel_tool_calls'] ??= true;
      }
      const mergedInclude: string[] = [];
      const seenInclude = new Set<string>();
      const appendIncludeValues = (value: unknown): void => {
        if (!Array.isArray(value)) return;
        for (const entry of value) {
          if (typeof entry !== 'string' || entry.length === 0 || seenInclude.has(entry)) continue;
          seenInclude.add(entry);
          mergedInclude.push(entry);
        }
      };
      appendIncludeValues(kwargs['include']);
      appendIncludeValues(nativeTools?.requestConfig?.['include']);
      appendIncludeValues(options?.requestParams?.['include']);
      appendIncludeValues(options?.deterministicVendorFields?.['include']);
      appendIncludeValues(createParams['include']);
      appendIncludeValues(nativeTools?.include);
      if (reasoningEffort !== undefined || createParams['reasoning'] !== undefined || isChatGptCodex || hasResponsesClientMetadata) {
        appendIncludeValues(['reasoning.encrypted_content']);
      }
      if (mergedInclude.length > 0) {
        createParams['include'] = mergedInclude;
      } else {
        delete createParams['include'];
      }
      if (wireTools.length === 0) {
        delete createParams['tools'];
        delete createParams['tool_choice'];
      }
      if (options?.requestIdentity?.suppressIdentity === true) {
        delete createParams['prompt_cache_key'];
        delete createParams['client_metadata'];
      }

      if (
        !('responses' in client) ||
        typeof (client as { responses?: { create?: unknown } }).responses?.create !== 'function'
      ) {
        throw new Error2(
          ProtocolErrors.codes.PROVIDER_API_ERROR,
          'OpenAI SDK version does not support Responses API. Upgrade to >=4.x with responses support.',
        );
      }

      const transport = options?.responsesTransport;
      const webSocketConfig = options?.responsesWebSocket ?? this._responsesWebSocket;
      let fallbackTransportDiagnostics: ResponsesTransportDiagnostics | undefined;
      if (transport !== undefined && webSocketConfig !== undefined &&
        matchesProviderTarget(`${client.baseURL.replace(/\/$/, '')}/responses`, webSocketConfig.targets)) {
        const codexCompatible = options?.requestIdentity?.responsesClientMetadata !== undefined &&
          options.requestIdentity.suppressIdentity !== true;
        let wsCreateParams = createParams;
        if (codexCompatible) {
          const turnState = headers.get('x-codex-turn-state');
          if (turnState !== null) {
            headers.delete('x-codex-turn-state');
            wsCreateParams = {
              ...createParams,
              client_metadata: {
                ...asRawObject(createParams['client_metadata']),
                'x-codex-turn-state': turnState,
              },
            };
          }
          if (!headers.has('openai-beta')) {
            headers.set('openai-beta', 'responses_websockets=2026-02-06');
          }
        }
        let fullInput: readonly unknown[] | undefined;
        let wsObservedReplayScope: string | undefined = replayScopeEnabled
          ? this._wsConnectionReplayScopes.get(transport)
          : undefined;
        transportDiagnostics = () => transport.diagnostics?.() ?? {
          transport: 'ws', webSocketCapabilities: null, webSocketCapabilityVersion: null, webSocketConnectionAgeMs: null,
        };
        try {
          options?.onRequestSent?.();
          const response = await transport.request(wsCreateParams, {
            baseUrl: client.baseURL,
            apiKey: requireProviderApiKey('OpenAIResponsesChatProvider', auth, this._apiKey),
            headers: Object.fromEntries(headers),
            suppressUserAgent: options?.requestIdentity?.suppressUserAgent,
            signal: options?.signal,
            forceFullInput: options?.forceFullResponsesInput,
            auxiliaryNonCommitting: options?.responsesAuxiliaryNonCommitting,
            baselinePolicyKey: options?.responsesBaselinePolicyKey,
            canonicalOutput: (output) => projectRepresentableResponseOutput(output, this._model, this._toolMessageConversion, this._audioIn),
            onFullInput: (input) => { fullInput = input; },
            onResponseHeaders: (responseHeaders: Headers) => {
              if (replayScopeEnabled) {
                const scope = extractReplayScopeFromHeaders(responseHeaders, replayScopeHeaders);
                wsObservedReplayScope = scope;
                if (scope !== undefined) this._wsConnectionReplayScopes.set(transport, scope);
                else this._wsConnectionReplayScopes.delete(transport);
              }
              options?.requestIdentity?.onResponseHeaders?.(responseHeaders);
            },
          });
          const wsStream = new OpenAIResponsesStreamedMessage(response, true, this._convertErrorHook,
            options?.responsesAuxiliaryNonCommitting === true
              ? undefined
              : (id, message) => {
                  const native = projectPersistedResponsesNativeOutput(message, searchOrigin, nativeOutputOrigin);
                  const canonical = native ?? [
                    ...hostedSearchHistory(message, searchOrigin),
                    ...convertMessage(message, this._model, this._toolMessageConversion, this._audioIn),
                  ];
                  transport.commitResponse(id, canonical);
                }, transportDiagnostics, searchOrigin, () => transport.discardPendingCommit?.(), nativeOutputOrigin, {
                  observedReplayScope: wsObservedReplayScope,
                  replayScopeProvider: () => wsObservedReplayScope,
                  baseNativeOrigin,
                  requestReplayScope: requestHeaderReplayScope,
                  onNativeActivity: options?.onNativeActivity,
                });
          return guardRequestDelivery(wsStream, true);
        } catch (error) {
          if (isAbortError(error)) throw error;
          if (!(error instanceof ResponsesWebSocketError && error.safeHttpFallback)) {
            const converted = transportStatusError(error) ?? transportLocalError(error) ?? ambiguousRequestDelivery(transportClosureError(error) ?? error);
            throw withTransportRetryDenial(converted, error);
          }
          fallbackTransportDiagnostics = { ...transportDiagnostics(), transport: 'sse' };
          if (fullInput !== undefined) createParams['input'] = fullInput;
          delete createParams['previous_response_id'];
          if (error.code !== 'responses_ws_capabilities_unsupported' &&
            error.code !== 'responses_websocket_frame_too_large' &&
            fallbackTransportDiagnostics.webSocketCapabilityVersion !== null) {
            createParams['use_websocket'] = false;
          }
        }
      }
      transportDiagnostics = fallbackTransportDiagnostics === undefined
        ? sseTransportDiagnostics
        : () => fallbackTransportDiagnostics;
      const fallbackTurnState =
        fallbackTransportDiagnostics !== undefined &&
        options?.requestIdentity?.responsesClientMetadata !== undefined &&
        options.requestIdentity.suppressIdentity !== true
          ? options.requestIdentity.getTurnState?.()
          : undefined;
      const sseOptionHeaders: Record<string, string> = {};
      if (nativeHeaders !== undefined) {
        for (const key of Object.keys(nativeHeaders)) {
          const resolved = headers.get(key);
          if (resolved !== null) sseOptionHeaders[key] = resolved;
        }
      }
      if (fallbackTurnState !== undefined && fallbackTurnState.length > 0) {
        sseOptionHeaders['x-codex-turn-state'] = fallbackTurnState;
      }
      const hasSseOptionHeaders = Object.keys(sseOptionHeaders).length > 0;
      const sseRequestOptions =
        options?.signal !== undefined || hasSseOptionHeaders
          ? {
              ...(options?.signal !== undefined ? { signal: options.signal } : {}),
              ...(hasSseOptionHeaders ? { headers: sseOptionHeaders } : {}),
            }
          : undefined;
      options?.onRequestSent?.();
      let httpObservedReplayScope: string | undefined;
      const response = await withRequestCompressionDelivery(options?.signal, async () => {
        const responsePromise = (
          client.responses as {
            create(params: unknown, opts?: unknown): Promise<unknown> & {
              withResponse?: () => Promise<{ data: unknown; response: Response }>;
            };
          }
        ).create(createParams, sseRequestOptions);
        if (responsePromise.withResponse !== undefined) {
          return responsePromise.withResponse().then(({ data, response: rawResponse }) => {
            httpObservedReplayScope = replayScopeEnabled
              ? extractReplayScopeFromHeaders(rawResponse.headers, replayScopeHeaders)
              : undefined;
            options?.requestIdentity?.onResponseHeaders?.(rawResponse.headers);
            return data;
          });
        }
        return responsePromise;
      });
      const sseStream = new OpenAIResponsesStreamedMessage(response, this._stream, this._convertErrorHook, undefined,
        transportDiagnostics, searchOrigin, undefined, nativeOutputOrigin, {
          observedReplayScope: httpObservedReplayScope,
          baseNativeOrigin,
          requestReplayScope: requestHeaderReplayScope,
          onNativeActivity: options?.onNativeActivity,
        });
      return guardRequestDelivery(sseStream, this._guardDelivery);
    } catch (error: unknown) {
      const diagnostics: StreamDiagnostics | undefined = this._stream ? {
        ...createStreamDiagnostics(),
        endSource: isAbortError(error) ? 'cancelled' : error instanceof OpenAIError ? 'sdk_error' : 'local_error',
      } : undefined;
      if (isAbortError(error)) throw attachStreamDiagnostics(createAbortError(), diagnostics);
      const converted = transportStatusError(error) ?? convertOpenAIError(error, this._convertErrorHook);
      throw attachErrorDetails(attachStreamDiagnostics(withTransportRetryDenial(converted, error), diagnostics), {
        responsesTransport: transportDiagnostics(),
      });
    }
  }

  private _createClient(auth: ProviderRequestAuth | undefined): OpenAI {
    return resolveAuthBackedClient(
      { cachedClient: this._client, clientFactory: this._clientFactory },
      auth,
      (a) =>
        this._buildClient(requireProviderApiKey('OpenAIResponsesChatProvider', a, this._apiKey), a),
    );
  }

  private _buildClient(apiKey: string, auth?: ProviderRequestAuth): OpenAI {
    const clientOpts: Record<string, unknown> = {
      apiKey,
      baseURL: this._baseUrl,
      maxRetries: 0,
      fetch: this._requestCompression(requestIdentityFetchForAuth(auth)),
    };
    const defaultHeaders = mergeRequestHeaders(this._defaultHeaders, undefined, auth?.headers);
    if (defaultHeaders !== undefined) {
      clientOpts['defaultHeaders'] = defaultHeaders;
    }
    if (this._httpClient !== undefined) {
      clientOpts['httpClient'] = this._httpClient;
    }
    return new OpenAI(clientOpts as ConstructorParameters<typeof OpenAI>[0]);
  }
}

export function getOpenAIResponsesModelCapability(modelName: string) {
  const normalized = modelName.toLowerCase();
  if (isOpenAIReasoningModel(normalized)) {
    return OPENAI_REASONING_CAPABILITY;
  }
  if (hasModelPrefix(normalized, OPENAI_VISION_TOOL_PREFIXES)) {
    return OPENAI_VISION_TOOL_CAPABILITY;
  }
  return undefined;
}
