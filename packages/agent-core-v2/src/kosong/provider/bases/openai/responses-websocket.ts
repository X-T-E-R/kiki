import OpenAI from 'openai';
import { ResponsesWS } from 'openai/resources/responses/ws';
import { getWebSocketEventPayload } from 'openai/resources/responses/ws-base';
import type {
  ResponsesFullInputReason,
  ResponsesOutputProjection,
  ResponsesTransportDiagnostics,
} from '#/kosong/contract/responsesTransport';

import { MAX_RETRY_AFTER_MS } from '#/_base/utils/retry';
import {
  createAbortError,
  isStructuredQuotaExhaustedCode,
  noteExplicitUpstreamRetryDenial,
  parseRetryAfterMs,
  providerMediaUrlDetails,
  readExplicitUpstreamShouldRetry,
  readProviderErrorIdentifier,
  sanitizeStatusErrorMessage,
} from '#/kosong/contract/errors';

type RawObject = Record<string, unknown>;
type SDKStreamRecord = {
  type: string;
  message?: unknown;
  error?: unknown;
  code?: number;
  reason?: string;
};

type GatewayError = {
  code: string | undefined;
  errorType: string | undefined;
  message: string;
  param: string | null | undefined;
  status: number | undefined;
  execution: string | undefined;
  retryable: boolean | undefined;
  retirementNotExecuted: boolean;
  upstreamDetails: unknown;
};

type HandshakeFailureResponse = {
  status: number | undefined;
  headers: unknown;
  body: unknown;
};

type CodexTurnMetadataStableIdentity = Readonly<
  Record<(typeof CODEX_STABLE_TURN_METADATA_FIELDS)[number], string | null>
>;

type Baseline = {
  baselinePolicyKey: string | undefined;
  model: unknown;
  responseId: string;
  prefix: readonly unknown[];
  canonicalInput: readonly unknown[];
  canonicalPrefix: readonly unknown[] | undefined;
  canonicalFingerprint: readonly string[] | undefined;
  projectedOutput: readonly unknown[] | undefined;
  incremental: boolean;
  identityKey: string;
  wireIdentityKey: string;
  perFrameIdentityKey: string | undefined;
  perFrameWireIdentityKey: string | undefined;
  connectionKey: string;
  baseConnectionKey: string;
  handshakeTurnMetadata: CodexTurnMetadataStableIdentity | null | undefined;
  handshakeTurnMetadataRaw: string | undefined;
};

type OutputProjection = (output: readonly unknown[]) => ResponsesOutputProjection | undefined;

type PreparedCanonical = {
  baselinePolicyKey?: string;
  input: readonly unknown[] | undefined;
  inputFingerprint: readonly string[] | undefined;
  identityKey: string;
  wireIdentityKey: string;
  perFrameIdentityKey: string | undefined;
  perFrameWireIdentityKey: string | undefined;
  forceFull: boolean;
};

type ActiveConnection = {
  socket: ResponsesWS;
  stream: AsyncIterableIterator<unknown>;
  interruptionGeneration: number;
};

type PrimedResponse = {
  records: readonly SDKStreamRecord[];
  delta: boolean;
  retriedStateMiss: boolean;
};

const MAX_PRELUDE_RECORDS = 16;

const CAPABILITIES_HEADER = 'x-responses-websocket-capabilities';
const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

/**
 * Local frame ceiling applied to `response.create` frames that carry inline
 * `data:` media, regardless of a higher advertised peer limit. Large media
 * frames ride the HTTP SSE fallback instead of a fragile websocket frame.
 */
export const LOCAL_INLINE_MEDIA_FRAME_CAP_BYTES = 1024 * 1024;
const CODEX_TURN_METADATA_HEADER = 'x-codex-turn-metadata';
const CODEX_STABLE_TURN_METADATA_FIELDS = [
  'session_id',
  'thread_id',
  'installation_id',
  'window_id',
] as const;
const CODEX_TURN_STATE_HEADER = 'x-codex-turn-state';
const CODEX_DYNAMIC_CLIENT_METADATA_FIELDS = [
  'turn_id',
  'parent_turn_id',
  'root_turn_id',
  'x-codex-turn-state',
] as const;
const READY_STATE_OPEN = 1;
const RESPONSE_CREATE = 'response.create';
type ResponseCreateFrame = RawObject & { type: typeof RESPONSE_CREATE };
const TERMINAL_WRITE_MARGIN_SECONDS = 15;
const UNSUPPORTED_CONTROLS = [
  'background',
  'conversation',
  'context_management',
  'generate',
  'stream_options',
] as const;

function asObject(value: unknown): RawObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as RawObject;
}

/**
 * Returns true when the frame body carries inline media bytes inside a
 * Responses media content block: an `input_image.image_url` or
 * `input_audio.audio_url` starting with `data:`, any `input_file.file_data`
 * (which is inline base64 by definition), or a non-empty `image_generation_call.result`
 * base64 payload. Text fields such as `input_text.text`
 * or `instructions` never count, even when they start with `data:`.
 */
export function frameCarriesInlineMedia(body: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== 'object') continue;
    if (seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const value of current) stack.push(value);
      continue;
    }
    const record = current as Record<string, unknown>;
    const type = record['type'];
    if (
      (type === 'input_image' || type === 'input_audio') &&
      typeof record[type === 'input_image' ? 'image_url' : 'audio_url'] === 'string' &&
      (record[type === 'input_image' ? 'image_url' : 'audio_url'] as string).startsWith('data:')
    ) {
      return true;
    }
    if (type === 'input_file' && typeof record['file_data'] === 'string' && record['file_data'].length > 0) {
      return true;
    }
    if (type === 'image_generation_call' && typeof record['result'] === 'string' && record['result'].length > 0) {
      return true;
    }
    for (const value of Object.values(record)) {
      if (value !== null && typeof value === 'object') stack.push(value);
    }
  }
  return false;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function exactJson(value: unknown): string | undefined {
  try {
    const result = JSON.stringify(value);
    return result === undefined ? undefined : result;
  } catch {
    return undefined;
  }
}

function fingerprintInput(input: readonly unknown[] | undefined): readonly string[] | undefined {
  if (input === undefined) return undefined;
  const result: string[] = [];
  for (const item of input) {
    const fingerprint = exactJson(item);
    if (fingerprint === undefined) return undefined;
    result.push(fingerprint);
  }
  return result;
}

function isPrefix(prefix: readonly string[], value: readonly string[]): boolean {
  if (prefix.length > value.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (prefix[index] !== value[index]) return false;
  }
  return true;
}

function sameFingerprint(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return isPrefix(left, right);
}

function headerRecord(
  headers: Headers | Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (headers === undefined) return {};
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  return Object.fromEntries(Object.entries(headers));
}

function headerFingerprint(headers: Readonly<Record<string, string>>): string {
  return Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `${name}\u0000${value}`)
    .join('\u0001');
}

function clientAuthFingerprint(client: OpenAI): string {
  const apiKey = client.apiKey;
  return apiKey === null ? '<null>' : apiKey;
}

function connectionFingerprint(
  client: OpenAI,
  headers: Readonly<Record<string, string>>,
): string {
  return [client.baseURL, clientAuthFingerprint(client), headerFingerprint(headers)].join('\u0000');
}

function readCaseInsensitiveHeader(
  headers: Readonly<Record<string, string>>,
  wanted: string,
): string | undefined {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function parseCodexTurnMetadataStableIdentity(
  value: unknown,
): CodexTurnMetadataStableIdentity | null | undefined {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  const object = asObject(parsed);
  if (object === undefined) return undefined;
  const stable: Record<string, string | null> = {};
  for (const field of CODEX_STABLE_TURN_METADATA_FIELDS) {
    if (!Object.hasOwn(object, field)) {
      stable[field] = null;
      continue;
    }
    const fieldValue = object[field];
    if (typeof fieldValue !== 'string' || fieldValue.trim().length === 0) return undefined;
    stable[field] = fieldValue;
  }
  return stable as CodexTurnMetadataStableIdentity;
}

function baseConnectionFingerprint(
  client: OpenAI,
  headers: Readonly<Record<string, string>>,
): string {
  const withoutTurnMetadata: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lowered = name.toLowerCase();
    if (lowered === CODEX_TURN_METADATA_HEADER || lowered === CODEX_TURN_STATE_HEADER) continue;
    withoutTurnMetadata[name] = value;
  }
  return connectionFingerprint(client, withoutTurnMetadata);
}

function canReusePerFrameCodexTurnMetadata(
  handshakeTurnMetadata: CodexTurnMetadataStableIdentity | null | undefined,
  handshakeTurnMetadataRaw: string | undefined,
  headers: Readonly<Record<string, string>>,
  params: Readonly<Record<string, unknown>>,
): boolean {
  if (handshakeTurnMetadata === undefined) return false;
  const headerTurnMetadataRaw = readCaseInsensitiveHeader(headers, CODEX_TURN_METADATA_HEADER);
  const clientMetadata = asObject(params['client_metadata']);
  const frameTurnMetadataRaw = clientMetadata?.[CODEX_TURN_METADATA_HEADER];
  if (frameTurnMetadataRaw === undefined) {
    return headerTurnMetadataRaw === undefined || headerTurnMetadataRaw === handshakeTurnMetadataRaw;
  }
  const frameTurnMetadata = parseCodexTurnMetadataStableIdentity(frameTurnMetadataRaw);
  if (frameTurnMetadata === undefined || frameTurnMetadata === null) return false;
  if (headerTurnMetadataRaw !== undefined && headerTurnMetadataRaw !== frameTurnMetadataRaw) {
    return false;
  }
  for (const field of CODEX_STABLE_TURN_METADATA_FIELDS) {
    const frameValue = frameTurnMetadata[field];
    const handshakeValue = handshakeTurnMetadata === null ? null : handshakeTurnMetadata[field];
    if (frameValue !== handshakeValue) {
      return false;
    }
  }
  return true;
}

function perFrameWireIdentity(params: Readonly<Record<string, unknown>>): string | undefined {
  const clientMetadata = asObject(params['client_metadata']);
  if (clientMetadata === undefined) return wireIdentity(params);
  const frameTurnMetadata = parseCodexTurnMetadataStableIdentity(
    clientMetadata[CODEX_TURN_METADATA_HEADER],
  );
  if (frameTurnMetadata === undefined) return undefined;
  const normalizedMetadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(clientMetadata)) {
    if ((CODEX_DYNAMIC_CLIENT_METADATA_FIELDS as readonly string[]).includes(key)) continue;
    if (key === CODEX_TURN_METADATA_HEADER) continue;
    normalizedMetadata[key] = value;
  }
  const withoutInput: Record<string, unknown> = { ...params, client_metadata: normalizedMetadata };
  delete withoutInput['input'];
  return exactJson(withoutInput);
}

function readHeaderValue(headers: unknown, wanted: string): string | undefined {
  if (headers instanceof Headers) return headers.get(wanted) ?? undefined;
  const object = asObject(headers);
  if (object === undefined) return undefined;
  for (const [name, value] of Object.entries(object)) {
    if (name.toLowerCase() !== wanted) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') {
      return value[0];
    }
    return undefined;
  }
  return undefined;
}

function handshakeHeaders(socket: ResponsesWS): unknown {
  const nodeSocket = socket.socket as unknown as { platformSocket?: unknown };
  const platformSocket = asObject(nodeSocket.platformSocket);
  const request = asObject(platformSocket?.['_req']);
  const response = asObject(request?.['res']);
  return response?.['headers'];
}

function upgradeHeadersAsFetchHeaders(value: unknown): Headers | undefined {
  const object = asObject(value);
  if (object === undefined || typeof Headers === 'undefined') return undefined;
  const entries: [string, string][] = [];
  for (const [name, header] of Object.entries(object)) {
    if (typeof header === 'string') {
      entries.push([name, header]);
    } else if (Array.isArray(header)) {
      const strings = header.filter((item): item is string => typeof item === 'string');
      if (strings.length > 0) entries.push([name, strings.join(', ')]);
    }
  }
  return entries.length === 0 ? undefined : new Headers(entries);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validateCapabilities(value: unknown): ResponsesWebSocketCapabilities {
  const raw = asObject(value);
  if (raw === undefined) {
    throw new ResponsesWebSocketError(
      'Responses WebSocket capability header must contain a JSON object.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }

  const object: RawObject = { max_frame_bytes: DEFAULT_MAX_FRAME_BYTES, ...raw };
  const version = object['version'];
  if (version !== 1 && version !== 2) {
    throw new ResponsesWebSocketError(
      'Responses WebSocket capability version is unsupported.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }

  const events = object['events'];
  if (!Array.isArray(events) || !events.every((event) => typeof event === 'string') || !events.includes(RESPONSE_CREATE)) {
    throw new ResponsesWebSocketError(
      'Responses WebSocket capabilities do not advertise response.create.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }

  const booleanCapabilities = [
    ['generate', true],
    ['generate_false', false],
    ['background', false],
    ['steering', false],
    ['cancel', false],
    ['previous_response_id', true],
    ['native_responses_upstream_required', true],
  ] as const;
  for (const [name, expected] of booleanCapabilities) {
    if (object[name] !== expected) {
      throw new ResponsesWebSocketError(
        `Responses WebSocket capability ${name} is unsupported.`,
        'responses_ws_capabilities_unsupported',
        { safeHttpFallback: true },
      );
    }
  }

  if (object['scheduling'] !== 'connection_fifo' || object['state_scope'] !== 'connection') {
    throw new ResponsesWebSocketError(
      'Responses WebSocket scheduling or state scope is unsupported.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }

  if (object['state_miss'] !== 'previous_response_not_found' || object['state_miss_execution'] !== 'not_executed') {
    throw new ResponsesWebSocketError(
      'Responses WebSocket state-miss semantics are unsupported.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }

  for (const name of [
    'max_in_flight',
    'max_named_streams',
    'max_queued',
    'max_frame_bytes',
    'max_queued_bytes',
    'max_state_bytes',
    'state_ttl_seconds',
    'connection_lifetime_seconds',
  ]) {
    if (!positiveInteger(object[name])) {
      throw new ResponsesWebSocketError(
        `Responses WebSocket capability ${name} must be a positive integer.`,
        'responses_ws_capabilities_unsupported',
        { safeHttpFallback: true },
      );
    }
  }

  const codexTurnMetadataPerFrame = object['codex_turn_metadata_per_frame'];
  if (codexTurnMetadataPerFrame !== undefined && typeof codexTurnMetadataPerFrame !== 'boolean') {
    throw new ResponsesWebSocketError(
      'Responses WebSocket capability codex_turn_metadata_per_frame must be a boolean.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }

  const shared = {
    ...object,
    events: Object.freeze([...events]),
    generate: true as const,
    generate_false: false as const,
    background: false as const,
    steering: false as const,
    cancel: false as const,
    scheduling: 'connection_fifo' as const,
    max_in_flight: object['max_in_flight'] as number,
    max_named_streams: object['max_named_streams'] as number,
    max_queued: object['max_queued'] as number,
    max_frame_bytes: object['max_frame_bytes'] as number,
    max_queued_bytes: object['max_queued_bytes'] as number,
    max_state_bytes: object['max_state_bytes'] as number,
    state_ttl_seconds: object['state_ttl_seconds'] as number,
    connection_lifetime_seconds: object['connection_lifetime_seconds'] as number,
    state_scope: 'connection' as const,
    previous_response_id: true as const,
    native_responses_upstream_required: true as const,
    state_miss: 'previous_response_not_found' as const,
    state_miss_execution: 'not_executed' as const,
    codex_turn_metadata_per_frame: codexTurnMetadataPerFrame,
  };

  if (version === 1) return Object.freeze({ ...shared, version: 1 as const });

  if (object['lifetime_mode'] !== 'drain_active') {
    throw new ResponsesWebSocketError(
      'Responses WebSocket capability lifetime_mode is unsupported.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }
  if (!positiveInteger(object['admission_lifetime_seconds']) || !positiveInteger(object['active_turn_timeout_seconds'])) {
    throw new ResponsesWebSocketError(
      'Responses WebSocket capability admission_lifetime_seconds and active_turn_timeout_seconds must be positive integers.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }
  const admission = object['admission_lifetime_seconds'];
  const active = object['active_turn_timeout_seconds'];
  const bound = admission + active + TERMINAL_WRITE_MARGIN_SECONDS;
  if (!Number.isSafeInteger(bound) || shared.connection_lifetime_seconds !== bound) {
    throw new ResponsesWebSocketError(
      'Responses WebSocket connection_lifetime_seconds must equal admission_lifetime_seconds + active_turn_timeout_seconds + 15.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }

  return Object.freeze({
    ...shared,
    version: 2 as const,
    lifetime_mode: 'drain_active' as const,
    admission_lifetime_seconds: admission,
    active_turn_timeout_seconds: active,
  });
}

function parseCapabilities(headerValue: string | undefined): ResponsesWebSocketCapabilities {
  if (headerValue === undefined || headerValue.trim().length === 0) {
    throw new ResponsesWebSocketError(
      'Responses WebSocket capability header is missing.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(headerValue);
  } catch {
    throw new ResponsesWebSocketError(
      'Responses WebSocket capability header is not valid JSON.',
      'responses_ws_capabilities_unsupported',
      { safeHttpFallback: true },
    );
  }
  return validateCapabilities(parsed);
}

function readGatewayError(error: unknown): GatewayError {
  const wrapper = asObject(error);
  const event = wrapper?.['type'] === 'error' ? wrapper : asObject(wrapper?.['error']);
  const nested = asObject(event?.['error']);
  const code = readString(nested?.['code']) ?? readString(event?.['code']);
  const errorType =
    readString(nested?.['type']) ??
    (event?.['type'] !== 'error' ? readString(event?.['type']) : undefined);
  const message =
    readString(nested?.['message']) ??
    readString(event?.['message']) ??
    (error instanceof Error ? error.message : String(error));
  const param = nested?.['param'] === null ? null : readString(nested?.['param']) ?? readString(event?.['param']);
  const upgradeStatus = /^Unexpected server response:\s*(\d{3})\b/i.exec(message)?.[1];
  const status = readNumber(event?.['status']) ?? readNumber(nested?.['status']) ?? readNumber(wrapper?.['status']) ??
    (upgradeStatus === undefined ? undefined : Number(upgradeStatus));
  const execution = event?.['type'] === 'error' && nested !== undefined &&
    typeof nested['type'] === 'string' && typeof nested['message'] === 'string' &&
    Number.isInteger(event['status'])
    ? readString(event['execution']) : undefined;
  const retirementNotExecuted = execution === 'not_executed' && nested?.['code'] === 'connection_retiring';
  const retryable = (nested ?? event)?.['retryable'];
  const urls = event?.['type'] === 'error' ? providerMediaUrlDetails(event) : [];
  const upstreamDetails = urls.length > 1 ? urls : urls[0];
  return { code, errorType, message, param, status, execution, retirementNotExecuted, upstreamDetails, retryable: typeof retryable === 'boolean' ? retryable : undefined };
}

function readSdkErrorHeaders(error: unknown): unknown {
  const object = asObject(error);
  if (object === undefined) return undefined;
  if (object['headers'] !== undefined) return object['headers'];
  const response = asObject(object['response']);
  if (response?.['headers'] !== undefined) return response['headers'];
  const nested = asObject(object['error']);
  if (nested?.['headers'] !== undefined) return nested['headers'];
  return undefined;
}

function tryParseJsonBody(text: string): unknown {
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function completedResponse(event: RawObject): { responseId: string; output: readonly unknown[] } | undefined {
  if (event['type'] !== 'response.completed') return undefined;
  const response = asObject(event['response']);
  if (response === undefined) return undefined;
  const responseId = readString(response['id']);
  const output = response['output'];
  if (responseId === undefined || !Array.isArray(output)) return undefined;
  return { responseId, output };
}

function terminalType(value: unknown): 'completed' | 'incomplete' | 'failed' | undefined {
  const type = asObject(value)?.['type'];
  if (type === 'response.completed') return 'completed';
  if (type === 'response.incomplete') return 'incomplete';
  if (type === 'response.failed') return 'failed';
  return undefined;
}

function isNonSemanticPreludeEvent(event: RawObject | undefined): boolean {
  const type = readString(event?.['type']);
  return type === 'codex.response.metadata' || type === 'response.metadata';
}

function isRecoverableStateMissError(error: ResponsesWebSocketError): boolean {
  if (error.retryable === false) return false;
  if (error.code === 'previous_response_not_found') {
    return error.execution === 'not_executed';
  }
  if (error.code === 'unsupported_persisted_item_context') {
    const paramOk =
      error.param === undefined ||
      error.param === null ||
      error.param === '' ||
      error.param === 'previous_response_id';
    const statusOk = error.status === undefined || error.status === 400;
    const typeOk = error.errorType === undefined || error.errorType === 'invalid_request_error';
    const executionOk = error.execution === undefined || error.execution === 'not_executed';
    return paramOk && statusOk && typeOk && executionOk;
  }
  return false;
}

function unsupportedControl(value: unknown, name: string): boolean {
  if (name === 'stream_options') return value !== null && value !== undefined;
  if (name === 'background') return value === true;
  if (name === 'conversation' || name === 'context_management') return value !== null && value !== undefined;
  if (name === 'generate') return value === false;
  return false;
}

function prepareParams(fullParams: Record<string, unknown>): Record<string, unknown> {
  const params = { ...fullParams };
  delete params['type'];
  delete params['previous_response_id'];

  for (const name of UNSUPPORTED_CONTROLS) {
    if (Object.hasOwn(params, name) && unsupportedControl(params[name], name)) {
      throw new ResponsesWebSocketError(
        `Responses WebSocket does not support ${name}.`,
        'unsupported_control',
      );
    }
    delete params[name];
  }

  if (params['stream'] !== undefined) delete params['stream'];
  if (params['cancel'] === true) {
    throw new ResponsesWebSocketError('Responses WebSocket does not support response.cancel.', 'unsupported_control');
  }
  delete params['cancel'];

  const promptCacheOptions = asObject(params['prompt_cache_options']);
  if (promptCacheOptions?.['prewarm'] === true) {
    throw new ResponsesWebSocketError(
      'Responses WebSocket does not support generate:false prewarming.',
      'unsupported_control',
    );
  }

  return params;
}

function canonicalObject(
  canonical: ResponsesWebSocketCanonical | readonly unknown[] | string | undefined,
): ResponsesWebSocketCanonical | undefined {
  return typeof canonical === 'object' && canonical !== null && !Array.isArray(canonical)
    ? canonical as ResponsesWebSocketCanonical
    : undefined;
}

function canonicalInput(
  canonical: ResponsesWebSocketCanonical | readonly unknown[] | string | undefined,
  params: Readonly<Record<string, unknown>>,
): readonly unknown[] | undefined {
  if (Array.isArray(canonical)) return canonical;
  const canonicalObjectValue = canonicalObject(canonical);
  if (canonicalObjectValue?.input !== undefined) return canonicalObjectValue.input;
  return Array.isArray(params['input']) ? params['input'] : undefined;
}

function wireIdentity(params: Readonly<Record<string, unknown>>): string {
  const withoutInput = { ...params };
  delete withoutInput['input'];
  return exactJson(withoutInput) ?? '<uncacheable-wire-identity>';
}

function canonicalIdentity(
  canonical: ResponsesWebSocketCanonical | readonly unknown[] | string | undefined,
  params: Readonly<Record<string, unknown>>,
  wireId = wireIdentity(params),
): string {
  if (typeof canonical === 'string') return canonical;
  const canonicalObjectValue = canonicalObject(canonical);
  if (canonicalObjectValue !== undefined) {
    if (canonicalObjectValue.key !== undefined) {
      return exactJson(canonicalObjectValue.key) ?? '<uncacheable-canonical-key>';
    }
    if (canonicalObjectValue.model !== undefined || canonicalObjectValue.tools !== undefined || canonicalObjectValue.system !== undefined || canonicalObjectValue.auth !== undefined) {
      return exactJson({
        model: canonicalObjectValue.model,
        tools: canonicalObjectValue.tools,
        system: canonicalObjectValue.system,
        auth: canonicalObjectValue.auth,
      }) ?? '<uncacheable-canonical-identity>';
    }
  }

  return wireId;
}

function canonicalForceFull(
  canonical: ResponsesWebSocketCanonical | readonly unknown[] | string | undefined,
): boolean {
  const canonicalObjectValue = canonicalObject(canonical);
  return canonicalObjectValue?.compacted === true || canonicalObjectValue?.forked === true;
}

function prepareCanonical(
  canonical: ResponsesWebSocketCanonical | readonly unknown[] | string | undefined,
  params: Readonly<Record<string, unknown>>,
): PreparedCanonical {
  const input = canonicalInput(canonical, params);
  const inputFingerprint = fingerprintInput(input);
  const requestFingerprint = fingerprintInput(Array.isArray(params['input']) ? params['input'] : undefined);
  const verified = inputFingerprint !== undefined && requestFingerprint !== undefined && sameFingerprint(inputFingerprint, requestFingerprint);
  const wireIdentityKey = wireIdentity(params);
  const perFrameWireIdentityKey = perFrameWireIdentity(params);
  return {
    input: verified ? input : undefined,
    inputFingerprint: verified ? inputFingerprint : undefined,
    identityKey: canonicalIdentity(canonical, params, wireIdentityKey),
    wireIdentityKey,
    perFrameIdentityKey:
      perFrameWireIdentityKey === undefined
        ? undefined
        : canonicalIdentity(canonical, params, perFrameWireIdentityKey),
    perFrameWireIdentityKey,
    forceFull: canonicalForceFull(canonical),
  };
}

function buildResponseCreate(params: Readonly<Record<string, unknown>>, input?: readonly unknown[]): ResponseCreateFrame {
  const body: ResponseCreateFrame = { type: RESPONSE_CREATE, ...params };
  if (input !== undefined) body['input'] = input;
  return body;
}

function jsonBytes(value: unknown): number | undefined {
  const serialized = exactJson(value);
  return serialized === undefined ? undefined : new TextEncoder().encode(serialized).byteLength;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const unref = (timer as unknown as { unref?: () => void }).unref;
  unref?.call(timer);
}

function rawRecord(value: unknown): SDKStreamRecord | undefined {
  const record = asObject(value);
  if (record === undefined || typeof record['type'] !== 'string') return undefined;
  return record as SDKStreamRecord;
}

function socketReady(socket: ResponsesWS): boolean {
  return socket.socket.readyState === READY_STATE_OPEN;
}

export interface ResponsesWebSocketCapabilities {
  readonly version: 1 | 2;
  readonly lifetime_mode?: 'drain_active';
  readonly admission_lifetime_seconds?: number;
  readonly active_turn_timeout_seconds?: number;
  readonly events: readonly string[];
  readonly generate: true;
  readonly generate_false: false;
  readonly background: false;
  readonly steering: false;
  readonly cancel: false;
  readonly scheduling: 'connection_fifo';
  readonly max_in_flight: number;
  readonly max_named_streams: number;
  readonly max_queued: number;
  readonly max_frame_bytes: number;
  readonly max_queued_bytes: number;
  readonly max_state_bytes: number;
  readonly state_ttl_seconds: number;
  /**
   * Hard lifetime of this socket's I/O, in seconds. Version 2 sets it to
   * admission_lifetime_seconds + active_turn_timeout_seconds + 15.
   * Reaching it closes the socket only. It is not persistence cleanup,
   * producer join, or slot release, and it does not by itself prove that a
   * generation succeeded or was not executed.
   */
  readonly connection_lifetime_seconds: number;
  readonly state_scope: 'connection';
  readonly previous_response_id: true;
  readonly native_responses_upstream_required: true;
  readonly state_miss: 'previous_response_not_found';
  readonly state_miss_execution: 'not_executed';
  readonly codex_turn_metadata_per_frame?: boolean;
  readonly [key: string]: unknown;
}

export interface ResponsesWebSocketCanonical {
  readonly input?: readonly unknown[];
  readonly key?: unknown;
  readonly model?: unknown;
  readonly tools?: unknown;
  readonly system?: unknown;
  readonly auth?: unknown;
  readonly compacted?: boolean;
  readonly forked?: boolean;
}

/** Default turn-boundary age threshold before proactively rotating a Responses WebSocket connection. */
export const DEFAULT_RESPONSES_WS_PRE_ROTATE_AGE_MS = 55 * 60 * 1000;

/** Configuration options for {@link ResponsesWebSocketTransport}. */
export interface ResponsesWebSocketTransportOptions {
  /** Maximum socket age in milliseconds before rotating to a fresh WebSocket at a turn boundary. */
  readonly preRotateAgeMs?: number;
}

export interface ResponsesWebSocketCreateOptions {
  readonly signal?: AbortSignal;
  readonly headers?: Headers | Readonly<Record<string, string>>;
  readonly canonical?: ResponsesWebSocketCanonical | readonly unknown[] | string;
  readonly forceFullInput?: boolean;
  readonly baselinePolicyKey?: string;
  readonly auxiliaryNonCommitting?: boolean;
  readonly canonicalOutput?: OutputProjection;
  readonly onFullInput?: (input: readonly unknown[]) => void;
  readonly onResponseHeaders?: (headers: Headers) => void;
}

export class ResponsesWebSocketError extends Error {
  readonly code: string;
  readonly errorType: string | undefined;
  readonly safeHttpFallback: boolean;
  readonly status: number | undefined;
  readonly param: string | null | undefined;
  readonly execution: string | undefined;
  readonly retryable: boolean | undefined;
  readonly headers: unknown;
  readonly body: unknown;
  readonly upstreamDetails: unknown;

  constructor(
    message: string,
    code = 'responses_websocket_error',
    options?: {
      readonly cause?: unknown;
      readonly errorType?: string;
      readonly safeHttpFallback?: boolean;
      readonly status?: number;
      readonly param?: string | null;
      readonly execution?: string;
      readonly retryable?: boolean;
      readonly headers?: unknown;
      readonly body?: unknown;
      readonly upstreamDetails?: unknown;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = 'ResponsesWebSocketError';
    this.code = code;
    this.errorType = options?.errorType;
    this.safeHttpFallback = options?.safeHttpFallback === true && options.retryable !== false;
    this.status = options?.status;
    this.param = options?.param;
    this.execution = options?.execution;
    this.retryable = options?.retryable;
    this.headers = options?.headers;
    this.body = options?.body;
    this.upstreamDetails = options?.upstreamDetails;
    noteExplicitUpstreamRetryDenial(this, options?.body ?? this, options?.headers);
  }
}

/**
 * Runs one Responses turn at a time through the official SDK. Version 2 uses
 * drain_active admission and a socket-only hard lifetime; a terminal already
 * delivered to the adapter remains valid after normal consumption, even if
 * the peer or lifetime timer closes the socket while the consumer is awaiting.
 * Explicit cancellation, close, and disposal still interrupt that consumption.
 * A closed socket loses its previous-response baseline. A verified, bounded
 * native prefix remains available for full input on the next version 2 socket,
 * with the same request identity and an exactly matching canonical prefix.
 * Transport failures, HTTP 408/429/5xx handshake failures, and local retirement before
 * response.create permit HTTP recovery without sending a frame; other HTTP 4xx denials
 * retain their status without fallback. After sending, unsupported transport capabilities, peer
 * retirement, and gateway unavailability permit HTTP recovery only before any response
 * event, with integer status, nested error.type/message, and top-level execution:not_executed.
 * An omitted max_frame_bytes capability uses a 1 MiB limit; advertised limits take precedence.
 */
export class ResponsesWebSocketTransport {
  private readonly _preRotateAgeMs: number;
  private _socket: ResponsesWS | null = null;
  private _eventListener: ((event: OpenAI.Responses.ResponsesServerEvent) => void) | undefined;
  private _socketKey: string | undefined;
  private _baseSocketKey: string | undefined;
  private _handshakeTurnMetadata: CodexTurnMetadataStableIdentity | null | undefined;
  private _handshakeTurnMetadataRaw: string | undefined;
  private _connectedAt: bigint | undefined;
  private _connectedAtWallMs: number | undefined;
  private _capabilities: ResponsesWebSocketCapabilities | undefined;
  private _baseline: Baseline | null = null;
  private _fullRebase: Baseline | null = null;
  private _pendingCommit: {
    readonly baseline: Baseline;
    readonly storeLive: boolean;
    readonly storeFullRebase: boolean;
  } | null = null;
  private _baselineTimer: ReturnType<typeof setTimeout> | undefined;
  private _lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  private _lifetimeExpired = false;
  private _inFlight = false;
  private _retired = false;
  private _disposed = false;
  private _retirePromise: Promise<void> | undefined;
  private _resolveRetire: (() => void) | undefined;
  private readonly _nativeOutput = new WeakMap<object, readonly unknown[]>();
  private readonly _expiredSockets = new WeakSet<ResponsesWS>();
  private readonly _erroredSockets = new WeakSet<ResponsesWS>();
  private _interruptionGeneration = 0;
  private _capabilitiesAdvertised = false;
  private _closedDiagnostics: ResponsesTransportDiagnostics | undefined;
  private _lastFrameBytes: number | null | undefined;
  private _lastMaxFrameBytes: number | null | undefined;
  private _lastFullInputReason: ResponsesFullInputReason | null | undefined;
  private _lastFallbackReason: string | null | undefined;

  constructor(options?: ResponsesWebSocketTransportOptions) {
    const preRotateAgeMs = options?.preRotateAgeMs ?? DEFAULT_RESPONSES_WS_PRE_ROTATE_AGE_MS;
    if (!Number.isFinite(preRotateAgeMs) || preRotateAgeMs <= 0) {
      throw new RangeError('ResponsesWebSocketTransport preRotateAgeMs must be a positive finite number.');
    }
    this._preRotateAgeMs = preRotateAgeMs;
  }

  get capabilities(): ResponsesWebSocketCapabilities | undefined {
    return this._capabilities;
  }

  diagnostics(): ResponsesTransportDiagnostics {
    if (this._socket === null && this._closedDiagnostics !== undefined) return this._closedDiagnostics;
    const result: { -readonly [K in keyof ResponsesTransportDiagnostics]: ResponsesTransportDiagnostics[K] } = {
      transport: 'ws',
      webSocketCapabilities: this._capabilitiesAdvertised,
      webSocketCapabilityVersion: this._capabilities?.version ?? null,
      webSocketConnectionAgeMs: this._connectionAgeMs(),
    };
    if (this._lastFrameBytes !== undefined) result.webSocketFrameBytes = this._lastFrameBytes;
    if (this._lastMaxFrameBytes !== undefined) result.webSocketMaxFrameBytes = this._lastMaxFrameBytes;
    if (this._lastFullInputReason !== undefined) result.webSocketFullInputReason = this._lastFullInputReason;
    if (this._lastFallbackReason !== undefined) result.webSocketFallbackReason = this._lastFallbackReason;
    return result;
  }

  close(): void {
    if (this._disposed) return;
    this._interruptionGeneration += 1;
    this._closeCurrent();
  }

  retire(): Promise<void> {
    if (this._disposed) return Promise.resolve();
    if (!this._retired) {
      this._retired = true;
      this._retirePromise = new Promise<void>((resolve) => {
        this._resolveRetire = resolve;
      });
      this._clearBaseline();
      if (!this._inFlight) this.dispose();
    }
    return this._retirePromise!;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._retired = true;
    this._fullRebase = null;
    this._pendingCommit = null;
    this._closeCurrent();
    this._resolveRetire?.();
    this._resolveRetire = undefined;
  }

  isInFlight(): boolean {
    return this._inFlight;
  }

  isActive(): boolean {
    return !this._disposed && !this._retired;
  }

  async request(
    fullParams: Record<string, unknown>,
    options: {
      readonly baseUrl: string;
      readonly apiKey: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly suppressUserAgent?: boolean;
      readonly signal?: AbortSignal;
      readonly forceFullInput?: boolean;
      readonly auxiliaryNonCommitting?: boolean;
      readonly baselinePolicyKey?: string;
      readonly canonicalOutput?: OutputProjection;
      readonly onFullInput?: (input: readonly unknown[]) => void;
    },
  ): Promise<AsyncIterable<unknown>> {
    const client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseUrl,
      defaultHeaders: options.suppressUserAgent === true ? { ...options.headers, 'user-agent': null } : options.headers,
      maxRetries: 0,
    });
    return this.create(client, fullParams, options);
  }

  discardPendingCommit(): void {
    this._pendingCommit = null;
  }

  commitResponse(responseId: string, canonicalOutput: readonly unknown[]): void {
    const pending = this._pendingCommit;
    this._pendingCommit = null;
    const baseline = pending?.baseline ?? this._baseline ?? this._fullRebase;
    if (
      this._disposed ||
      this._inFlight ||
      baseline?.responseId !== responseId ||
      baseline.projectedOutput === undefined
    ) {
      return;
    }
    const liveAllowed =
      pending !== null
        ? pending.storeLive && this._socket !== null && socketReady(this._socket)
        : baseline !== this._fullRebase && this._socket !== null && socketReady(this._socket);
    const fullRebaseAllowed =
      pending !== null ? pending.storeFullRebase : baseline === this._fullRebase;
    if (!liveAllowed && !fullRebaseAllowed) return;
    const projected = fingerprintInput(baseline.projectedOutput);
    const actual = fingerprintInput(canonicalOutput);
    if (projected === undefined || actual === undefined || !sameFingerprint(projected, actual)) {
      if (this._baseline === baseline) this._clearBaseline();
      if (this._fullRebase === baseline) this._fullRebase = null;
      return;
    }
    baseline.canonicalPrefix = [...baseline.canonicalInput, ...canonicalOutput];
    baseline.canonicalFingerprint = fingerprintInput(baseline.canonicalPrefix);
    if (fullRebaseAllowed) this._fullRebase = baseline;
    if (liveAllowed) this._storeBaseline(baseline);
  }

  async create(
    client: OpenAI,
    fullParams: Record<string, unknown>,
    options: ResponsesWebSocketCreateOptions = {},
  ): Promise<AsyncIterable<unknown>> {
    if (this._disposed || this._retired) {
      throw new ResponsesWebSocketError(
        'Responses WebSocket transport is no longer accepting requests.',
        this._disposed ? 'responses_websocket_disposed' : 'responses_websocket_retired',
      );
    }
    if (this._inFlight) {
      throw new ResponsesWebSocketError(
        'Responses WebSocket transport already has a response in flight.',
        'responses_websocket_inflight',
      );
    }
    if (options.signal?.aborted) throw createAbortError();
    this._pendingCommit = null;

    const params = prepareParams(fullParams);
    const prior = this._baseline ?? this._fullRebase;
    const forceFullInput = options.forceFullInput === true ||
      (prior !== null && prior.baselinePolicyKey !== options.baselinePolicyKey);
    const canonical = { ...prepareCanonical(options.canonical, params), baselinePolicyKey: options.baselinePolicyKey };
    const headers = headerRecord(options.headers);
    const connectionKey = connectionFingerprint(client, headers);
    const baseConnectionKey = baseConnectionFingerprint(client, headers);
    this._inFlight = true;
    this._lastFrameBytes = undefined;
    this._lastMaxFrameBytes = undefined;
    this._lastFullInputReason = undefined;
    this._lastFallbackReason = undefined;

    let abortHandler: (() => void) | undefined;
    let sendAttempted = false;
    let connection: ActiveConnection | undefined;
    let streamHandedOff = false;
    try {
      const rebase = this._fullRebase;
      const rebaseMatchesIdentity = (allowPerFrameTurnMetadata: boolean): boolean => {
        if (rebase === null) return false;
        if (
          rebase.connectionKey === connectionKey && rebase.model === params['model'] &&
          (forceFullInput || (rebase.identityKey === canonical.identityKey && rebase.wireIdentityKey === canonical.wireIdentityKey))
        ) {
          return true;
        }
        return (
          allowPerFrameTurnMetadata &&
          rebase.baseConnectionKey === baseConnectionKey &&
          canReusePerFrameCodexTurnMetadata(
            rebase.handshakeTurnMetadata,
            rebase.handshakeTurnMetadataRaw,
            headers,
            params,
          ) &&
          rebase.perFrameIdentityKey !== undefined &&
          rebase.perFrameIdentityKey === canonical.perFrameIdentityKey &&
          rebase.perFrameWireIdentityKey !== undefined &&
          rebase.perFrameWireIdentityKey === canonical.perFrameWireIdentityKey
        );
      };
      const computeFullRebaseInput = (allowPerFrameTurnMetadata: boolean): readonly unknown[] | undefined =>
        rebase?.canonicalFingerprint !== undefined &&
        canonical.inputFingerprint !== undefined &&
        rebaseMatchesIdentity(allowPerFrameTurnMetadata) &&
        !canonical.forceFull &&
        canonical.input !== undefined &&
        isPrefix(rebase.canonicalFingerprint, canonical.inputFingerprint)
          ? [...rebase.prefix, ...canonical.input.slice(rebase.canonicalPrefix!.length)]
          : undefined;
      const preConnectFullRebaseInput = computeFullRebaseInput(
        this._capabilities?.codex_turn_metadata_per_frame === true,
      );
      if (preConnectFullRebaseInput !== undefined) options.onFullInput?.(preConnectFullRebaseInput);
      const hadBaselineBeforeConnect = this._baseline !== null;
      connection = await this._ensureConnection(
        client,
        headers,
        connectionKey,
        baseConnectionKey,
        params,
        options.signal,
        options.onResponseHeaders,
      );
      if (this._disposed) throw createAbortError();
      if (this._retired) {
        throw new ResponsesWebSocketError('Responses WebSocket retired before sending the request.', 'responses_websocket_retired', {
          safeHttpFallback: true, execution: 'not_executed',
        });
      }
      const perFrameTurnMetadataSupported = this._capabilities?.codex_turn_metadata_per_frame === true;
      const fullRebaseInput = computeFullRebaseInput(perFrameTurnMetadataSupported);
      const deltaDecision = this._evaluateDelta(
        canonical,
        connectionKey,
        baseConnectionKey,
        headers,
        params,
        perFrameTurnMetadataSupported,
        hadBaselineBeforeConnect,
      );
      const useDelta = !forceFullInput && deltaDecision.useDelta;
      this._lastFullInputReason = forceFullInput ? 'forced_full' : deltaDecision.fullInputReason;
      const baseline = this._baseline;
      if (baseline?.canonicalFingerprint !== undefined && canonical.inputFingerprint !== undefined &&
        baseline.connectionKey === connectionKey && baseline.model === params['model'] &&
        canonical.input !== undefined && isPrefix(baseline.canonicalFingerprint, canonical.inputFingerprint)) {
        params['input'] = [...baseline.prefix, ...canonical.input.slice(baseline.canonicalPrefix!.length)];
      } else if (this._capabilities?.version === 2 && fullRebaseInput !== undefined) {
        params['input'] = fullRebaseInput;
      }
      if (Array.isArray(params['input'])) options.onFullInput?.(params['input']);
      const body = useDelta
        ? buildResponseCreate(params, canonical.input!.slice(baseline!.canonicalPrefix!.length))
        : buildResponseCreate(params, Array.isArray(params['input']) ? params['input'] : undefined);
      if (useDelta) body['previous_response_id'] = this._baseline!.responseId;

      const frame = this._serializeFrame(body);
      const activeConnection = connection;
      const onAbort = (): void => {
        this._closeCurrent(activeConnection.socket);
      };
      abortHandler = onAbort;
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
        throw createAbortError();
      }

      sendAttempted = true;
      activeConnection.socket.sendRaw(frame);
      const primed = await this._primeResponse(activeConnection, params, useDelta, options.signal);
      let finalized = false;
      let started = false;
      let keepConnection = false;
      const finalize = async (): Promise<void> => {
        if (finalized) return;
        finalized = true;
        options.signal?.removeEventListener('abort', onAbort);
        try {
          await activeConnection.stream.return?.();
        } finally {
          this._inFlight = false;
          if (this._retired) {
            this.dispose();
          } else if (!keepConnection || this._erroredSockets.has(activeConnection.socket) || (this._lifetimeExpired && this._socket === activeConnection.socket)) {
            this._closeCurrent(activeConnection.socket);
          }
        }
      };
      const generator = this._streamResponse(
        activeConnection,
        params,
        canonical,
        options.canonicalOutput,
        connectionKey,
        baseConnectionKey,
        options.signal,
        primed.records,
        primed.delta,
        primed.retriedStateMiss,
        options.auxiliaryNonCommitting === true,
        () => { keepConnection = true; },
        finalize,
      );
      streamHandedOff = true;
      const iterable: AsyncIterableIterator<unknown> = {
        [Symbol.asyncIterator]() {
          return iterable;
        },
        next() {
          started = true;
          return generator.next();
        },
        async return(value?: unknown) {
          if (!started) {
            await generator.return(value as undefined);
            await finalize();
            return { value: value as undefined, done: true as const };
          }
          return generator.return(value as undefined);
        },
        async throw(error?: unknown) {
          if (!started) {
            await generator.return(undefined);
            await finalize();
            throw error;
          }
          return generator.throw(error);
        },
      };
      return iterable;
    } catch (error) {
      if (
        error instanceof ResponsesWebSocketError &&
        error.safeHttpFallback &&
        error.code !== 'responses_ws_capabilities_unsupported'
      ) {
        this._recordFallbackReason(error.code);
      }
      if (!streamHandedOff && connection !== undefined) {
        try {
          await connection.stream.return?.();
        } catch {}
      }
      this._inFlight = false;
      if (abortHandler !== undefined) options.signal?.removeEventListener('abort', abortHandler);
      if (sendAttempted) this._closeCurrent();
      if (this._retired) this.dispose();
      if (options.signal?.aborted) {
        this._closeCurrent();
        throw createAbortError();
      }
      throw error;
    }
  }

  private _evaluateDelta(
    canonical: PreparedCanonical,
    connectionKey: string,
    baseConnectionKey: string,
    headers: Readonly<Record<string, string>>,
    params: Readonly<Record<string, unknown>>,
    allowPerFrameTurnMetadata: boolean,
    hadBaselineBeforeConnect: boolean,
  ): { useDelta: boolean; fullInputReason: ResponsesFullInputReason | null } {
    const baseline = this._baseline;
    if (baseline === null) {
      return {
        useDelta: false,
        fullInputReason: hadBaselineBeforeConnect ? 'connection_changed' : 'initial',
      };
    }
    if (!baseline.incremental) {
      return { useDelta: false, fullInputReason: 'non_incremental_output' };
    }
    const connectionMatches =
      baseline.connectionKey === connectionKey ||
      (allowPerFrameTurnMetadata &&
        baseline.baseConnectionKey === baseConnectionKey &&
        canReusePerFrameCodexTurnMetadata(
          baseline.handshakeTurnMetadata,
          baseline.handshakeTurnMetadataRaw,
          headers,
          params,
        ));
    if (!connectionMatches) {
      return { useDelta: false, fullInputReason: 'connection_changed' };
    }
    const identityMatches =
      (baseline.identityKey === canonical.identityKey &&
        baseline.wireIdentityKey === canonical.wireIdentityKey) ||
      (allowPerFrameTurnMetadata &&
        canReusePerFrameCodexTurnMetadata(
          baseline.handshakeTurnMetadata,
          baseline.handshakeTurnMetadataRaw,
          headers,
          params,
        ) &&
        baseline.perFrameIdentityKey !== undefined &&
        baseline.perFrameIdentityKey === canonical.perFrameIdentityKey &&
        baseline.perFrameWireIdentityKey !== undefined &&
        baseline.perFrameWireIdentityKey === canonical.perFrameWireIdentityKey);
    if (!identityMatches) {
      return { useDelta: false, fullInputReason: 'identity_changed' };
    }
    if (canonical.forceFull) {
      return { useDelta: false, fullInputReason: 'forced_full' };
    }
    const requestInput = Array.isArray(params['input']) ? params['input'] : undefined;
    const requestFingerprint = fingerprintInput(requestInput);
    if (
      canonical.input === undefined ||
      canonical.inputFingerprint === undefined ||
      requestFingerprint === undefined ||
      baseline.canonicalFingerprint === undefined ||
      !sameFingerprint(requestFingerprint, canonical.inputFingerprint) ||
      !isPrefix(baseline.canonicalFingerprint, canonical.inputFingerprint)
    ) {
      return { useDelta: false, fullInputReason: 'prefix_mismatch' };
    }
    return { useDelta: true, fullInputReason: null };
  }

  private _recordFallbackReason(code: string): void {
    this._lastFallbackReason = code;
    if (this._closedDiagnostics !== undefined) {
      this._closedDiagnostics = {
        ...this._closedDiagnostics,
        webSocketFallbackReason: code,
      };
    }
  }

  private _serializeFrame(body: ResponseCreateFrame): string {
    const capabilities = this._capabilities;
    if (capabilities === undefined) {
      throw new ResponsesWebSocketError('Responses WebSocket capabilities are unavailable.', 'responses_ws_capabilities_unsupported', { safeHttpFallback: true });
    }
    const frame = exactJson(body);
    if (frame === undefined) throw new ResponsesWebSocketError('Responses WebSocket request is not JSON serializable.', 'invalid_request');
    const bytes = Buffer.byteLength(frame);
    const effectiveMaxFrameBytes = frameCarriesInlineMedia(body)
      ? Math.min(LOCAL_INLINE_MEDIA_FRAME_CAP_BYTES, capabilities.max_frame_bytes)
      : capabilities.max_frame_bytes;
    this._lastFrameBytes = bytes;
    this._lastMaxFrameBytes = effectiveMaxFrameBytes;
    if (bytes > effectiveMaxFrameBytes) {
      throw new ResponsesWebSocketError(
        'Responses WebSocket response.create frame exceeds the advertised limit.',
        'responses_websocket_frame_too_large',
        { safeHttpFallback: true, execution: 'not_executed' },
      );
    }
    return frame;
  }

  private _connectionAgeMs(): number | null {
    if (this._connectedAt === undefined && this._connectedAtWallMs === undefined) return null;
    const monotonicMs =
      this._connectedAt === undefined
        ? 0
        : Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Number((process.hrtime.bigint() - this._connectedAt) / 1_000_000n)));
    const wallMs =
      this._connectedAtWallMs === undefined
        ? 0
        : Math.max(0, Date.now() - this._connectedAtWallMs);
    return Math.max(monotonicMs, wallMs);
  }

  private _effectivePreRotateAgeMs(): number {
    const admissionSeconds =
      this._capabilities?.version === 2 ? this._capabilities.admission_lifetime_seconds : undefined;
    if (admissionSeconds !== undefined && admissionSeconds > 0) {
      return Math.min(this._preRotateAgeMs, admissionSeconds * 1000);
    }
    return this._preRotateAgeMs;
  }

  private _shouldPreRotateConnection(): boolean {
    const ageMs = this._connectionAgeMs();
    return ageMs !== null && ageMs >= this._effectivePreRotateAgeMs();
  }

  private async _ensureConnection(
    client: OpenAI,
    headers: Readonly<Record<string, string>>,
    connectionKey: string,
    baseConnectionKey: string,
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    onResponseHeaders: ((headers: Headers) => void) | undefined,
  ): Promise<ActiveConnection> {
    if (this._shouldPreRotateConnection()) this._closeCurrent();
    const canReuseSocket =
      this._socket !== null &&
      socketReady(this._socket) &&
      (this._socketKey === connectionKey ||
        (this._capabilities?.codex_turn_metadata_per_frame === true &&
          this._baseSocketKey === baseConnectionKey &&
          canReusePerFrameCodexTurnMetadata(
            this._handshakeTurnMetadata,
            this._handshakeTurnMetadataRaw,
            headers,
            params,
          )));
    if (canReuseSocket && this._socket !== null) {
      return { socket: this._socket, stream: this._socket.stream(), interruptionGeneration: this._interruptionGeneration };
    }

    if (this._socket !== null) this._closeCurrent();
    if (signal?.aborted) throw createAbortError();

    const handshakeTurnMetadataRaw = readCaseInsensitiveHeader(headers, CODEX_TURN_METADATA_HEADER);
    const handshakeTurnMetadata = parseCodexTurnMetadataStableIdentity(handshakeTurnMetadataRaw);
    const interruptionGeneration = this._interruptionGeneration;
    const socket = new ResponsesWS(client, { headers, reconnect: null });
    socket.on('error', () => {
      this._erroredSockets.add(socket);
      if (!this._inFlight) this._closeCurrent(socket);
    });
    const eventListener = (event: OpenAI.Responses.ResponsesServerEvent): void => {
      if (event.type !== 'response.completed') return;
      const payload = getWebSocketEventPayload(event);
      if (payload === undefined) return;
      const rawJSON = (source: string): unknown => (JSON as unknown as { rawJSON(source: string): unknown }).rawJSON(source);
      const lossless = asObject(JSON.parse(payload, (_key, value: unknown, context?: { source: string }) =>
        typeof value === 'number' && context !== undefined ? rawJSON(context.source) : value));
      const output = asObject(lossless?.['response'])?.['output'];
      if (Array.isArray(output)) this._nativeOutput.set(event, output);
    };
    socket.on('event', eventListener);
    this._socket = socket;
    this._eventListener = eventListener;
    this._socketKey = connectionKey;
    this._baseSocketKey = baseConnectionKey;
    this._handshakeTurnMetadata = handshakeTurnMetadata;
    this._handshakeTurnMetadataRaw = handshakeTurnMetadataRaw;
    this._capabilities = undefined;
    this._capabilitiesAdvertised = false;
    this._closedDiagnostics = undefined;
    let upgradeHeaders: unknown;
    let handshakeFailure: HandshakeFailureResponse | undefined;
    const platformSocket = socket.socket.platformSocket as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
      off?: (event: string, listener: (...args: unknown[]) => void) => void;
      emit?: (event: string, ...args: unknown[]) => boolean;
    };
    const onUpgrade = (response: unknown): void => {
      const responseObject = asObject(response);
      upgradeHeaders = responseObject?.['headers'];
    };
    const onUnexpectedResponse = (request: unknown, response: unknown): void => {
      const requestObject = asObject(request) as { destroy?: () => void } | undefined;
      const responseObject = asObject(response) as {
        statusCode?: unknown;
        headers?: unknown;
        on?: (event: string, listener: (chunk: unknown) => void) => void;
        once?: (event: string, listener: () => void) => void;
        destroy?: () => void;
      } | undefined;
      const status = readNumber(responseObject?.statusCode);
      const responseHeaders = responseObject?.headers;
      const chunks: Buffer[] = [];
      let bytes = 0;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        const bodyText = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
        handshakeFailure = {
          status,
          headers: responseHeaders,
          body: bodyText.length > 0 ? tryParseJsonBody(bodyText) : undefined,
        };
        requestObject?.destroy?.();
        responseObject?.destroy?.();
        platformSocket.emit?.('error', new Error(`Unexpected server response: ${status ?? 'unknown'}`));
      };
      if (status !== 429 || typeof responseObject?.on !== 'function' || typeof responseObject.once !== 'function') {
        finish();
        return;
      }
      timer = setTimeout(finish, 250);
      timer.unref?.();
      signal?.addEventListener('abort', finish, { once: true });
      responseObject.on('data', (chunk: unknown) => {
        if (bytes >= 16_384) return;
        const buf = typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : undefined;
        if (buf === undefined) return;
        const remaining = 16_384 - bytes;
        chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
        bytes += Math.min(buf.length, remaining);
      });
      responseObject.once('end', finish);
      responseObject.once('close', finish);
      responseObject.once('error', finish);
    };
    platformSocket.on?.('upgrade', onUpgrade);
    platformSocket.on?.('unexpected-response', onUnexpectedResponse);
    const stream = socket.stream();
    let handedOff = false;
    const abortHandler = (): void => {
      this._closeCurrent(socket);
    };
    signal?.addEventListener('abort', abortHandler, { once: true });

    try {
      while (true) {
        const next = await stream.next();
        if (next.done) {
          throw new ResponsesWebSocketError(
            'Responses WebSocket closed before the handshake completed.',
            'responses_websocket_handshake_closed',
            { safeHttpFallback: true, execution: 'not_executed' },
          );
        }
        const record = rawRecord(next.value);
        if (record === undefined) {
          throw new ResponsesWebSocketError(
            'Responses WebSocket emitted an invalid lifecycle record.',
            'responses_websocket_protocol',
          );
        }
        if (record.type === 'error') {
          throw this._errorFromSDK(
            record.error,
            'handshake',
            handshakeFailure ?? { status: undefined, headers: handshakeHeaders(socket), body: undefined },
          );
        }
        if (record.type === 'close') {
          throw new ResponsesWebSocketError(
            'Responses WebSocket closed before the handshake completed.',
            'responses_websocket_handshake_closed',
            { status: record.code, safeHttpFallback: true, execution: 'not_executed' },
          );
        }
        if (record.type !== 'open') continue;

        const capabilityHeader = readHeaderValue(upgradeHeaders, CAPABILITIES_HEADER) ??
          readHeaderValue(handshakeHeaders(socket), CAPABILITIES_HEADER);
        this._connectedAt = process.hrtime.bigint();
        this._connectedAtWallMs = Date.now();
        this._capabilitiesAdvertised = capabilityHeader !== undefined && capabilityHeader.trim().length > 0;
        const capabilities = parseCapabilities(capabilityHeader);
        this._capabilities = capabilities;
        this._socketKey = connectionKey;
        this._baseSocketKey = baseConnectionKey;
        this._handshakeTurnMetadata = handshakeTurnMetadata;
        this._handshakeTurnMetadataRaw = handshakeTurnMetadataRaw;
        this._armConnectionLifetime(socket, capabilities);
        if (onResponseHeaders !== undefined) {
          const fetchHeaders = upgradeHeadersAsFetchHeaders(upgradeHeaders) ??
            upgradeHeadersAsFetchHeaders(handshakeHeaders(socket));
          if (fetchHeaders !== undefined) onResponseHeaders(fetchHeaders);
        }
        handedOff = true;
        return { socket, stream, interruptionGeneration: this._interruptionGeneration };
      }
    } catch (error) {
      this._closeCurrent(socket);
      if (signal?.aborted || this._disposed || this._interruptionGeneration !== interruptionGeneration) throw createAbortError();
      throw error;
    } finally {
      platformSocket.off?.('upgrade', onUpgrade);
      platformSocket.off?.('unexpected-response', onUnexpectedResponse);
      signal?.removeEventListener('abort', abortHandler);
      if (!handedOff) {
        await stream.return?.();
      }
    }
  }

  private _errorFromSDK(
    error: unknown,
    phase: 'handshake' | 'before_response' | 'response',
    handshakeFailure?: HandshakeFailureResponse,
  ): ResponsesWebSocketError {
    const details = readGatewayError(error);
    const bodyObject = asObject(handshakeFailure?.body);
    const bodyNested = asObject(bodyObject?.['error']) ?? bodyObject;
    const code =
      details.code ??
      readString(bodyNested?.['code']) ??
      readString(bodyObject?.['code']) ??
      'responses_websocket_error';
    const errorType =
      details.errorType ??
      readString(bodyNested?.['type']) ??
      (bodyObject?.['type'] !== 'error' ? readString(bodyObject?.['type']) : undefined);
    const status = details.status ?? handshakeFailure?.status;
    const headers = handshakeFailure?.headers ?? readSdkErrorHeaders(error);
    const shouldRetryHeader = readExplicitUpstreamShouldRetry(headers);
    const bodyRetryable =
      typeof bodyNested?.['retryable'] === 'boolean'
        ? bodyNested['retryable']
        : typeof bodyObject?.['retryable'] === 'boolean'
          ? bodyObject['retryable']
          : undefined;
    const retryable = shouldRetryHeader === false ? false : (details.retryable ?? bodyRetryable);
    const retryAfterMs = parseRetryAfterMs(headers);
    const block429Fallback =
      status === 429 &&
      (retryable === false ||
        isStructuredQuotaExhaustedCode(code) ||
        isStructuredQuotaExhaustedCode(errorType) ||
        (retryAfterMs !== null && retryAfterMs > MAX_RETRY_AFTER_MS));
    const safeFallbackCode = code === 'unsupported_upstream_format' ||
      code === 'unsupported_prompt_policy' ||
      code === 'origin_capability_mismatch' ||
      code === 'origin_handshake_failed' ||
      code === 'websocket_capacity_exceeded';
    const baseSafeHttpFallback = phase === 'handshake'
      ? status === undefined || status === 408 || status === 429 || status >= 500 ||
        (status < 400 && safeFallbackCode)
      : phase === 'before_response' && details.execution === 'not_executed' &&
        (safeFallbackCode || status === 429 || status === 502 || status === 503 || status === 504 ||
          (code === 'connection_retiring' && details.retirementNotExecuted));
    const safeHttpFallback = !block429Fallback && retryable !== false && baseSafeHttpFallback;
    const suffix = details.param === undefined || details.param === null || details.param.trim().length === 0 ? '' : ` (param: ${details.param})`;
    return new ResponsesWebSocketError(sanitizeStatusErrorMessage(`${code}: ${details.message}${suffix}`), code, {
      cause: error,
      errorType,
      safeHttpFallback,
      status,
      param: details.param,
      execution: phase === 'handshake' ? 'not_executed' : details.execution,
      retryable,
      headers: {
        'x-should-retry': shouldRetryHeader?.toString(),
        'retry-after': readHeaderValue(headers, 'retry-after'),
        'retry-after-ms': readHeaderValue(headers, 'retry-after-ms'),
        'x-trace-id': readProviderErrorIdentifier(readHeaderValue(headers, 'x-trace-id')),
      },
      body: handshakeFailure?.body,
      upstreamDetails: details.upstreamDetails,
    });
  }

  private async _primeResponse(
    connection: ActiveConnection,
    fullParams: Readonly<Record<string, unknown>>,
    initialDelta: boolean,
    signal: AbortSignal | undefined,
  ): Promise<PrimedResponse> {
    let delta = initialDelta;
    let retriedStateMiss = false;
    const preludeRecords: SDKStreamRecord[] = [];
    while (true) {
      const next = await connection.stream.next();
      if (next.done) {
        if (signal?.aborted) throw createAbortError();
        throw new ResponsesWebSocketError(
          'Responses WebSocket ended before a response event.',
          'responses_websocket_closed_before_terminal',
        );
      }
      const record = rawRecord(next.value);
      if (record === undefined) {
        throw new ResponsesWebSocketError(
          'Responses WebSocket emitted an invalid record.',
          'responses_websocket_protocol',
        );
      }
      if (record.type === 'message') {
        const event = asObject(record.message);
        if (event === undefined || readString(event['type']) === undefined) {
          throw new ResponsesWebSocketError(
            'Responses WebSocket emitted an invalid response event.',
            'responses_websocket_protocol',
          );
        }
        if (isNonSemanticPreludeEvent(event)) {
          if (preludeRecords.length < MAX_PRELUDE_RECORDS) preludeRecords.push(record);
          continue;
        }
        return { records: [...preludeRecords, record], delta, retriedStateMiss };
      }
      if (record.type === 'error') {
        const error = this._errorFromSDK(record.error, 'before_response');
        if (
          delta &&
          !retriedStateMiss &&
          isRecoverableStateMissError(error)
        ) {
          retriedStateMiss = true;
          delta = false;
          preludeRecords.length = 0;
          this._lastFullInputReason = 'state_miss';
          this._erroredSockets.delete(connection.socket);
          this._clearBaseline();
          const fullBody = buildResponseCreate(
            fullParams,
            Array.isArray(fullParams['input']) ? fullParams['input'] : undefined,
          );
          connection.socket.sendRaw(this._serializeFrame(fullBody));
          continue;
        }
        throw error;
      }
      if (record.type === 'close') {
        if (signal?.aborted) throw createAbortError();
        throw new ResponsesWebSocketError(
          'Responses WebSocket closed before a response event.',
          'responses_websocket_closed_before_terminal',
          { status: record.code },
        );
      }
      if (record.type === 'raw') {
        throw new ResponsesWebSocketError(
          'Responses WebSocket emitted a non-JSON frame.',
          'responses_websocket_protocol',
        );
      }
    }
  }

  private async *_streamResponse(
    connection: ActiveConnection,
    fullParams: Readonly<Record<string, unknown>>,
    canonical: PreparedCanonical,
    outputProjection: OutputProjection | undefined,
    connectionKey: string,
    baseConnectionKey: string,
    signal: AbortSignal | undefined,
    initialRecords: readonly SDKStreamRecord[],
    initialDelta: boolean,
    initialRetriedStateMiss: boolean,
    auxiliaryNonCommitting: boolean,
    onKeepConnection: () => void,
    finalize: () => Promise<void>,
  ): AsyncGenerator<unknown> {
    const iterator = connection.stream;
    const capabilities = this._capabilities;
    const pendingRecords: SDKStreamRecord[] = [...initialRecords];
    let delta = initialDelta;
    let retriedStateMiss = initialRetriedStateMiss;
    let sawResponseEvent = initialRecords.some(
      (entry) => entry.type === 'message' && !isNonSemanticPreludeEvent(asObject(entry.message)),
    );
    let keepConnection = false;
    let terminal: 'completed' | 'incomplete' | 'failed' | undefined;
    let completion: { responseId: string; output: readonly unknown[] } | undefined;

    try {
      while (true) {
        const next = pendingRecords.length === 0 ? await iterator.next() : { done: false, value: pendingRecords.shift() };
        if (next.done) {
          if (signal?.aborted) throw createAbortError();
          throw new ResponsesWebSocketError(
            'Responses WebSocket ended before a terminal response event.',
            'responses_websocket_closed_before_terminal',
          );
        }
        const record = rawRecord(next.value);
        if (record === undefined) {
          throw new ResponsesWebSocketError('Responses WebSocket emitted an invalid record.', 'responses_websocket_protocol');
        }

        if (record.type === 'message') {
          if (this._socket !== connection.socket) {
            throw new ResponsesWebSocketError(
              'Responses WebSocket closed before the response was committed.',
              'responses_websocket_closed_before_terminal',
            );
          }
          const event = asObject(record.message);
          if (event === undefined || readString(event['type']) === undefined) {
            throw new ResponsesWebSocketError('Responses WebSocket emitted an invalid response event.', 'responses_websocket_protocol');
          }
          if (!isNonSemanticPreludeEvent(event)) sawResponseEvent = true;
          terminal = terminalType(event);
          completion = completedResponse(event);
          if (completion !== undefined) completion.output = this._nativeOutput.get(event) ?? completion.output;
          yield record.message;
          if (signal?.aborted) throw createAbortError();
          const lifetimeClosedAfterTerminal = terminal !== undefined && this._expiredSockets.has(connection.socket) &&
            !this._disposed && this._interruptionGeneration === connection.interruptionGeneration;
          if (this._socket !== connection.socket && !lifetimeClosedAfterTerminal) {
            throw new ResponsesWebSocketError(
              'Responses WebSocket closed before the response was committed.',
              'responses_websocket_closed_before_terminal',
            );
          }
          if (terminal !== undefined) {
            const peerClosed = !socketReady(connection.socket);
            const nativeInput: unknown[] | undefined = Array.isArray(fullParams['input']) ? fullParams['input'] : undefined;
            const projectedOutput = completion === undefined ? undefined
              : outputProjection === undefined ? { input: completion.output, incremental: true } : outputProjection(completion.output);
            const prefix = completion === undefined || nativeInput === undefined
              ? undefined : [...nativeInput, ...(projectedOutput?.replayOutput ?? completion.output)];
            const canonicalPrefix = outputProjection === undefined && canonical.input !== undefined && completion !== undefined
              ? [...canonical.input, ...completion.output] : undefined;
            const stateBytes = prefix === undefined ? undefined : jsonBytes(prefix);
            if (auxiliaryNonCommitting) {
              this._clearBaseline();
              this._fullRebase = null;
              if (!peerClosed && terminal === 'completed' && completion !== undefined) {
                keepConnection = true;
              }
            } else if (
              (!peerClosed || capabilities?.version === 2) &&
              terminal === 'completed' && completion !== undefined && canonical.input !== undefined &&
              canonical.inputFingerprint !== undefined && prefix !== undefined &&
              projectedOutput !== undefined && stateBytes !== undefined && capabilities !== undefined &&
              stateBytes <= capabilities.max_state_bytes
            ) {
              const baseline: Baseline = {
                baselinePolicyKey: canonical.baselinePolicyKey,
                model: fullParams['model'],
                responseId: completion.responseId,
                prefix,
                canonicalInput: canonical.input.slice(),
                canonicalPrefix,
                canonicalFingerprint: fingerprintInput(canonicalPrefix),
                projectedOutput: projectedOutput.input,
                incremental: projectedOutput.incremental,
                identityKey: canonical.identityKey,
                wireIdentityKey: canonical.wireIdentityKey,
                perFrameIdentityKey: canonical.perFrameIdentityKey,
                perFrameWireIdentityKey: canonical.perFrameWireIdentityKey,
                connectionKey,
                baseConnectionKey,
                handshakeTurnMetadata: this._handshakeTurnMetadata,
                handshakeTurnMetadataRaw: this._handshakeTurnMetadataRaw,
              };
              if (outputProjection !== undefined) {
                this._clearBaseline();
                this._fullRebase = null;
                this._pendingCommit = {
                  baseline,
                  storeLive: !peerClosed,
                  storeFullRebase: capabilities.version === 2,
                };
                if (!peerClosed) keepConnection = true;
              } else {
                if (capabilities.version === 2) this._fullRebase = baseline;
                if (!peerClosed) {
                  this._storeBaseline(baseline);
                  keepConnection = true;
                } else {
                  this._clearBaseline();
                }
              }
            } else if (!peerClosed && terminal === 'completed' && completion !== undefined) {
              this._clearBaseline();
              keepConnection = true;
            } else {
              this._clearBaseline();
            }
            if (keepConnection) onKeepConnection();
            else this._closeCurrent(connection.socket);
            return;
          }
          continue;
        }

        if (record.type === 'error') {
          const error = this._errorFromSDK(record.error, sawResponseEvent ? 'response' : 'before_response');
          if (
            delta &&
            !sawResponseEvent &&
            !retriedStateMiss &&
            isRecoverableStateMissError(error)
          ) {
            retriedStateMiss = true;
            delta = false;
            this._lastFullInputReason = 'state_miss';
            this._erroredSockets.delete(connection.socket);
            this._clearBaseline();
            const fullBody = buildResponseCreate(
              fullParams,
              Array.isArray(fullParams['input']) ? fullParams['input'] : undefined,
            );
            connection.socket.sendRaw(this._serializeFrame(fullBody));
            continue;
          }
          if (error.safeHttpFallback) {
            this._recordFallbackReason(error.code);
          }
          throw error;
        }

        if (record.type === 'close') {
          if (signal?.aborted) throw createAbortError();
          throw new ResponsesWebSocketError(
            'Responses WebSocket closed before a terminal response event.',
            'responses_websocket_closed_before_terminal',
            { status: record.code },
          );
        }

        if (record.type === 'raw') {
          throw new ResponsesWebSocketError(
            'Responses WebSocket emitted a non-JSON frame.',
            'responses_websocket_protocol',
          );
        }
      }
    } catch (error) {
      this._clearBaseline();
      if (signal?.aborted) throw createAbortError();
      throw error;
    } finally {
      await finalize();
    }
  }

  private _armConnectionLifetime(socket: ResponsesWS, capabilities: ResponsesWebSocketCapabilities): void {
    if (this._lifetimeTimer !== undefined) clearTimeout(this._lifetimeTimer);
    this._lifetimeExpired = false;
    const forceOnExpiry = capabilities.version === 2;
    const expire = (): void => {
      if (this._socket !== socket) return;
      this._lifetimeExpired = true;
      if (this._inFlight && !forceOnExpiry) return;
      if (forceOnExpiry) this._expiredSockets.add(socket);
      this._closeCurrent(socket);
    };
    const maxDelay = 2_147_483_647;
    const delay = capabilities.connection_lifetime_seconds * 1000;
    if (delay <= maxDelay) {
      this._lifetimeTimer = setTimeout(expire, delay);
      unrefTimer(this._lifetimeTimer);
      return;
    }
    const deadline = process.hrtime.bigint() + BigInt(capabilities.connection_lifetime_seconds) * 1_000_000_000n;
    const schedule = (): void => {
      if (this._socket !== socket) return;
      const remaining = deadline - process.hrtime.bigint();
      if (remaining <= 0n) {
        expire();
        return;
      }
      const milliseconds = (remaining + 999_999n) / 1_000_000n;
      this._lifetimeTimer = setTimeout(schedule, Number(milliseconds > BigInt(maxDelay) ? BigInt(maxDelay) : milliseconds));
      unrefTimer(this._lifetimeTimer);
    };
    schedule();
  }

  private _storeBaseline(baseline: Baseline): void {
    this._clearBaseline();
    this._baseline = baseline;
    const ttlSeconds = this._capabilities?.state_ttl_seconds;
    if (ttlSeconds === undefined) return;
    this._baselineTimer = setTimeout(() => {
      if (this._baseline === baseline) {
        this._baseline = null;
        this._baselineTimer = undefined;
      }
    }, ttlSeconds * 1000);
    unrefTimer(this._baselineTimer);
  }

  private _clearBaseline(): void {
    if (this._baselineTimer !== undefined) {
      clearTimeout(this._baselineTimer);
      this._baselineTimer = undefined;
    }
    this._baseline = null;
  }

  private _closeCurrent(expected?: ResponsesWS): void {
    const socket = this._socket;
    if (socket === null || (expected !== undefined && socket !== expected)) return;
    this._closedDiagnostics = this.diagnostics();
    const eventListener = this._eventListener;
    this._socket = null;
    this._eventListener = undefined;
    this._socketKey = undefined;
    this._baseSocketKey = undefined;
    this._handshakeTurnMetadata = undefined;
    this._handshakeTurnMetadataRaw = undefined;
    this._connectedAt = undefined;
    this._connectedAtWallMs = undefined;
    this._capabilities = undefined;
    this._lifetimeExpired = false;
    if (eventListener !== undefined) {
      socket.off('event', eventListener);
    }
    if (this._lifetimeTimer !== undefined) {
      clearTimeout(this._lifetimeTimer);
      this._lifetimeTimer = undefined;
    }
    this._clearBaseline();
    try {
      socket.close({ code: 1000, reason: 'transport closed' });
    } catch {
      const platformSocket = (socket.socket as unknown as { platformSocket?: { terminate?: () => void } }).platformSocket;
      platformSocket?.terminate?.();
    }
  }
}
