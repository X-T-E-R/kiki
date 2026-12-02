import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

import {
  builtInProviderRegistrations,
  type CanonicalConfigPatch,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
  type OperationContext,
  type ProviderInstancePatch,
} from '@nb-corp/nb-search';
import {
  nbSearchProbeRequestSchema,
  nbSearchProbeResultSchema,
  type NbSearchProbeRequest,
  type NbSearchProbeResult,
} from '@kiki/protocol';

import { isBlockedIp, isPrivateOrBlockedHost, stripHostBrackets } from '#/app/plugin/networkSafety';
import { Error2, ErrorCodes } from '#/errors';

import type { NbSearchConfig } from './configSection';
import { resolveNbSearchCapturedConfig } from './donorConfig';
import { copyNbSearchEnvironment } from './environment';
import { createHostedCapturedNbSearchRuntime } from './runtimeLauncher';
import type { NbSearchSource } from './sourceStore';

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_QUERY = 'example';
const DEFAULT_PROBE_URL = 'https://example.com';
const MAX_PROBE_RESPONSE_BYTES = 2 * 1024 * 1024;
const PROBE_INSTANCE_ID = '__kiki_probe.instance';
const PROBE_SLOT_ID = '__kiki_probe.slot';
const PROBE_LANE_ID = '__kiki_probe.lane';
const PROBE_INLINE_ENV = 'NB_SEARCH_KIKI_PROBE_INLINE_KEY';

const DESCRIPTORS_BY_ID = new Map(
  builtInProviderRegistrations().map((registration) => [registration.descriptor.provider_id, registration.descriptor]),
);

const ERROR_DIAGNOSTIC_MESSAGES: Readonly<Record<string, string>> = {
  AUTH_FAILED: 'Provider rejected the configured credentials.',
  CONFIGURATION_ERROR: 'Provider configuration is invalid.',
  CREDENTIAL_BINDING_CHANGED: 'Endpoint changed from saved configuration; provide an API key or save the endpoint before testing.',
  CREDENTIAL_NOT_CONFIGURED: 'Provider requires an API key before testing.',
  DEADLINE_EXCEEDED: 'Connectivity probe timed out before receiving a response.',
  ENDPOINT_NOT_CONFIGURED: 'Provider requires a base URL before testing.',
  FETCH_BLOCKED: 'Probe target was blocked by network safety rules.',
  INVALID_INPUT: 'Probe request parameters are invalid for this provider.',
  LANE_NOT_CONFIGURED: 'Provider operation is not configured or missing required credentials or endpoints.',
  OPERATION_NOT_SUPPORTED: 'Provider does not support the requested probe operation.',
  PROVIDER_NOT_REGISTERED: 'Provider is not registered on this server.',
  PROVIDER_UNAVAILABLE: 'Provider could not be reached or returned an invalid response.',
  RATE_LIMITED: 'Provider rate limit was reached during the probe.',
  SSRF_BLOCKED: 'Probe blocked because target address resolves to a private or loopback network.',
  TIMEOUT: 'Connectivity probe timed out before receiving a response.',
  UNEXPECTED_ENVELOPE: 'Connectivity probe did not return a synchronous result.',
};

class ProbeBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ProbeBlockedError';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeErrorCode(raw: string | undefined): string {
  if (raw !== undefined && /^[A-Z][A-Z0-9_]*$/.test(raw)) return raw;
  return 'PROBE_FAILED';
}

function hostDiagnosticMessage(code: string): string {
  return ERROR_DIAGNOSTIC_MESSAGES[code] ?? 'Connectivity probe failed. Check endpoint, auth mode, and credentials.';
}

function normalizeUrlValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function customHttpOperationUrl(options: Readonly<Record<string, unknown>>, key: 'search' | 'fetch'): string | undefined {
  const section = isPlainRecord(options[key]) ? options[key] : undefined;
  return typeof section?.['url'] === 'string' ? normalizeUrlValue(section['url']) : undefined;
}

function endpointsChanged(
  existing: {
    readonly base_url?: string;
    readonly search_base_url?: string;
    readonly fetch_base_url?: string;
    readonly options?: Readonly<Record<string, unknown>>;
  } | undefined,
  draft: {
    readonly base_url?: string;
    readonly search_base_url?: string;
    readonly fetch_base_url?: string;
    readonly options: Readonly<Record<string, unknown>>;
  },
): boolean {
  if (existing === undefined) {
    return draft.base_url !== undefined
      || draft.search_base_url !== undefined
      || draft.fetch_base_url !== undefined
      || customHttpOperationUrl(draft.options, 'search') !== undefined
      || customHttpOperationUrl(draft.options, 'fetch') !== undefined;
  }
  const existingOptions = existing.options ?? {};
  return normalizeUrlValue(existing.base_url) !== normalizeUrlValue(draft.base_url)
    || normalizeUrlValue(existing.search_base_url) !== normalizeUrlValue(draft.search_base_url)
    || normalizeUrlValue(existing.fetch_base_url) !== normalizeUrlValue(draft.fetch_base_url)
    || customHttpOperationUrl(existingOptions, 'search') !== customHttpOperationUrl(draft.options, 'search')
    || customHttpOperationUrl(existingOptions, 'fetch') !== customHttpOperationUrl(draft.options, 'fetch');
}

function collectProbeUrls(
  providerId: string,
  urls: readonly (string | undefined)[],
  options: Readonly<Record<string, unknown>>,
  operation: 'search' | 'fetch',
  fetchUrl: string,
): string[] {
  const candidates: string[] = [];
  for (const candidate of urls) {
    if (candidate !== undefined) candidates.push(candidate);
  }
  if (providerId === 'custom-http') {
    const searchUrl = customHttpOperationUrl(options, 'search');
    const fetchOptUrl = customHttpOperationUrl(options, 'fetch');
    if (searchUrl !== undefined) candidates.push(searchUrl);
    if (fetchOptUrl !== undefined) candidates.push(fetchOptUrl);
  }
  if (operation === 'fetch') candidates.push(fetchUrl);
  return candidates;
}

function hasBlockedPrivateTarget(urls: readonly string[]): boolean {
  for (const candidate of urls) {
    const normalized = candidate.replaceAll(/\{\{[^}]*\}\}/g, 'example');
    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    if (isPrivateOrBlockedHost(parsed.hostname)) return true;
  }
  return false;
}

async function resolvePublicPinnedTarget(rawUrl: string): Promise<{
  readonly url: URL;
  readonly address: string;
  readonly family: 4 | 6;
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProbeBlockedError('Invalid probe request URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProbeBlockedError('Only HTTP(S) probe URLs are allowed.');
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new ProbeBlockedError('Probe target host is private or blocked.');
  }
  const bare = stripHostBrackets(parsed.hostname);
  const literalFamily = isIP(bare);
  if (literalFamily !== 0) {
    if (isBlockedIp(bare)) {
      throw new ProbeBlockedError('Probe target IP is private or blocked.');
    }
    return { url: parsed, address: bare, family: literalFamily === 6 ? 6 : 4 };
  }
  let records: readonly { readonly address: string; readonly family: number }[];
  try {
    records = await lookup(bare, { all: true });
  } catch {
    throw new Error('DNS resolution failed for probe host.');
  }
  if (records.length === 0) {
    throw new Error('DNS resolution returned no addresses for probe host.');
  }
  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new ProbeBlockedError('Probe target DNS resolved to a private or blocked address.');
    }
  }
  const first = records[0]!;
  const cleanAddress = stripHostBrackets(first.address);
  return {
    url: parsed,
    address: cleanAddress,
    family: first.family === 6 || isIP(cleanAddress) === 6 ? 6 : 4,
  };
}

function createGuardedProbeTransport(): HttpTransport {
  return {
    async send<T = unknown>(request: HttpRequest): Promise<HttpResponse<T>> {
      const target = await resolvePublicPinnedTarget(request.url);
      const maxBytes = request.max_response_bytes ?? MAX_PROBE_RESPONSE_BYTES;
      const bodyPayload = request.method === 'GET' || request.body === undefined
        ? undefined
        : typeof request.body === 'string'
          ? request.body
          : JSON.stringify(request.body);
      const requestHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(request.headers ?? {})) {
        if (typeof value === 'string') requestHeaders[key] = value;
      }
      if (bodyPayload !== undefined && !Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-length')) {
        requestHeaders['content-length'] = String(Buffer.byteLength(bodyPayload));
      }
      return new Promise<HttpResponse<T>>((resolvePromise, rejectPromise) => {
        if (request.signal.aborted) {
          rejectPromise(request.signal.reason instanceof Error ? request.signal.reason : new DOMException('Aborted', 'AbortError'));
          return;
        }
        const requester = target.url.protocol === 'https:' ? httpsRequest : httpRequest;
        const req = requester(
          target.url,
          {
            agent: false,
            method: request.method,
            headers: requestHeaders,
            lookup: ((_hostname, options, callback) => {
              const all = typeof options === 'object' && options !== null && options.all === true;
              if (all) {
                (callback as (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void)(
                  null,
                  [{ address: target.address, family: target.family }],
                );
              } else {
                (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
                  null,
                  target.address,
                  target.family,
                );
              }
            }),
            signal: request.signal,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400) {
              res.resume();
              rejectPromise(new ProbeBlockedError('Probe redirects are blocked.'));
              return;
            }
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            res.on('data', (chunk: Buffer) => {
              totalBytes += chunk.byteLength;
              if (totalBytes > maxBytes) {
                res.destroy();
                rejectPromise(new Error('Probe response exceeded size limit.'));
                return;
              }
              chunks.push(chunk);
            });
            res.on('error', (error) => { rejectPromise(error); });
            res.on('end', () => {
              const headers: Record<string, string> = {};
              for (const [key, value] of Object.entries(res.headers)) {
                if (typeof value === 'string') headers[key] = value;
                else if (Array.isArray(value)) headers[key] = value.join(', ');
              }
              const text = Buffer.concat(chunks).toString('utf8');
              if (request.response_type === 'text') {
                resolvePromise({ status, body: text as T, headers });
                return;
              }
              if (text.length === 0) {
                resolvePromise({ status, body: {} as T, headers });
                return;
              }
              try {
                resolvePromise({ status, body: JSON.parse(text) as T, headers });
              } catch {
                if (status < 200 || status >= 300) {
                  resolvePromise({ status, body: {} as T, headers });
                } else {
                  rejectPromise(new Error('Provider returned invalid JSON.'));
                }
              }
            });
          },
        );
        req.on('error', (error) => { rejectPromise(error); });
        if (bodyPayload !== undefined) req.write(bodyPayload);
        req.end();
      });
    },
  };
}

function resolveProbeOperation(
  providerId: string,
  requested: 'search' | 'fetch' | undefined,
  options: Readonly<Record<string, unknown>>,
): { readonly operation: 'search' | 'fetch'; readonly operationId?: string } {
  const descriptor = DESCRIPTORS_BY_ID.get(providerId);
  if (descriptor === undefined) return { operation: requested ?? 'search' };
  const pickSearch = () => descriptor.query_operations.find((op) => op.operation_id === 'search')?.operation_id
    ?? descriptor.query_operations[0]?.operation_id;
  const pickFetch = () => descriptor.fetch_operations.find((op) => op.operation_id === 'fetch')?.operation_id
    ?? descriptor.fetch_operations[0]?.operation_id;
  if (requested === 'search') return { operation: 'search', operationId: pickSearch() };
  if (requested === 'fetch') return { operation: 'fetch', operationId: pickFetch() };
  if (providerId === 'custom-http') {
    if (options['search'] !== undefined) return { operation: 'search', operationId: pickSearch() };
    if (options['fetch'] !== undefined) return { operation: 'fetch', operationId: pickFetch() };
    return { operation: 'search', operationId: pickSearch() };
  }
  const searchOp = pickSearch();
  if (searchOp !== undefined) return { operation: 'search', operationId: searchOp };
  return { operation: 'fetch', operationId: pickFetch() };
}

function resolveOptionalString(inputValue: string | null | undefined, savedValue: string | undefined): string | undefined {
  if (inputValue === null) return undefined;
  return inputValue === undefined ? savedValue : inputValue;
}

function resolveOptionalAuthMode<T>(inputValue: T | null | undefined, savedValue: T | undefined): T | undefined {
  if (inputValue === null) return undefined;
  return inputValue === undefined ? savedValue : inputValue;
}

/** Runs one bounded, secret-free connectivity probe against a saved or draft nb-search provider instance. */
export async function runNbSearchProbe(
  rawInput: NbSearchProbeRequest,
  source: NbSearchSource,
  config: NbSearchConfig | undefined,
  context?: OperationContext,
): Promise<NbSearchProbeResult> {
  const input = nbSearchProbeRequestSchema.parse(rawInput);
  const resolved = source.resolved ?? resolveNbSearchCapturedConfig(source.env, source.config, config, 'auto');
  const effective = resolved.config;
  const existing = input.instance_id === undefined ? undefined : effective.provider_instances[input.instance_id];
  const providerId = input.provider_id ?? existing?.provider_id;
  if (providerId === undefined) {
    throw new Error2(ErrorCodes.REQUEST_INVALID, 'Unknown nb-search provider or instance.');
  }

  const descriptor = DESCRIPTORS_BY_ID.get(providerId);
  if (descriptor === undefined) {
    return nbSearchProbeResultSchema.parse({
      ok: false,
      operation: input.operation ?? 'search',
      provider_id: providerId,
      latency_ms: 0,
      status: 'failed',
      error_code: 'PROVIDER_NOT_REGISTERED',
      message: hostDiagnosticMessage('PROVIDER_NOT_REGISTERED'),
    });
  }

  const effectiveOptions: Record<string, unknown> = input.options === null
    ? {}
    : input.options !== undefined
      ? { ...input.options }
      : { ...existing?.options };
  const { operation, operationId } = resolveProbeOperation(providerId, input.operation, effectiveOptions);
  if (operationId === undefined) {
    return nbSearchProbeResultSchema.parse({
      ok: false,
      operation,
      provider_id: providerId,
      latency_ms: 0,
      status: 'failed',
      error_code: 'OPERATION_NOT_SUPPORTED',
      message: hostDiagnosticMessage('OPERATION_NOT_SUPPORTED'),
    });
  }

  const baseUrl = resolveOptionalString(input.base_url, existing?.base_url);
  const searchBaseUrl = resolveOptionalString(input.search_base_url, existing?.search_base_url);
  const fetchBaseUrl = resolveOptionalString(input.fetch_base_url, existing?.fetch_base_url);
  const probeUrl = input.url ?? DEFAULT_PROBE_URL;
  const allowPrivateNetwork = providerId === 'custom-http' && effectiveOptions['allow_private_network'] === true;

  if (!allowPrivateNetwork) {
    const urls = collectProbeUrls(providerId, [baseUrl, searchBaseUrl, fetchBaseUrl], effectiveOptions, operation, probeUrl);
    if (hasBlockedPrivateTarget(urls)) {
      return nbSearchProbeResultSchema.parse({
        ok: false,
        operation,
        provider_id: providerId,
        latency_ms: 0,
        status: 'failed',
        error_code: 'SSRF_BLOCKED',
        message: hostDiagnosticMessage('SSRF_BLOCKED'),
      });
    }
  }

  const probeEnv = copyNbSearchEnvironment(source.env);
  let credentialSlotId: string | undefined;
  let credentialSlotEnv: string | undefined;

  if (typeof input.inline_api_key === 'string') {
    Object.defineProperty(probeEnv, PROBE_INLINE_ENV, {
      value: input.inline_api_key,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    credentialSlotId = PROBE_SLOT_ID;
    credentialSlotEnv = PROBE_INLINE_ENV;
  } else if (input.inline_api_key === undefined) {
    const requestedSlotId = input.credential_slot_id;
    const slotId = requestedSlotId ?? existing?.credential_slot_id;
    const slot = slotId === undefined ? undefined : effective.credential_slots[slotId];
    if (slot !== undefined) {
      const hasSavedSecret = typeof probeEnv[slot.env] === 'string' && probeEnv[slot.env]!.trim() !== '';
      const identityChanged = existing === undefined
        || existing.provider_id !== providerId
        || slot.provider_id !== providerId
        || (requestedSlotId !== undefined && requestedSlotId !== existing.credential_slot_id);
      const destinationChanged = endpointsChanged(existing, {
        base_url: baseUrl,
        search_base_url: searchBaseUrl,
        fetch_base_url: fetchBaseUrl,
        options: effectiveOptions,
      });
      if (hasSavedSecret && (identityChanged || destinationChanged)) {
        return nbSearchProbeResultSchema.parse({
          ok: false,
          operation,
          provider_id: providerId,
          latency_ms: 0,
          status: 'failed',
          error_code: 'CREDENTIAL_BINDING_CHANGED',
          message: hostDiagnosticMessage('CREDENTIAL_BINDING_CHANGED'),
        });
      }
      credentialSlotId = PROBE_SLOT_ID;
      credentialSlotEnv = slot.env;
    }
  }

  const timeoutMs = input.timeout_ms ?? DEFAULT_PROBE_TIMEOUT_MS;
  const authMode = resolveOptionalAuthMode(input.auth_mode, existing?.auth_mode);
  const searchAuthMode = resolveOptionalAuthMode(input.search_auth_mode, existing?.search_auth_mode);
  const fetchAuthMode = resolveOptionalAuthMode(input.fetch_auth_mode, existing?.fetch_auth_mode);
  const instancePatch: ProviderInstancePatch = {
    provider_id: providerId,
    enabled: true,
    ...(credentialSlotId === undefined ? {} : { credential_slot_id: credentialSlotId }),
    ...(baseUrl === undefined ? {} : { base_url: baseUrl }),
    ...(searchBaseUrl === undefined ? {} : { search_base_url: searchBaseUrl }),
    ...(fetchBaseUrl === undefined ? {} : { fetch_base_url: fetchBaseUrl }),
    ...(authMode === undefined ? {} : { auth_mode: authMode }),
    ...(searchAuthMode === undefined ? {} : { search_auth_mode: searchAuthMode }),
    ...(fetchAuthMode === undefined ? {} : { fetch_auth_mode: fetchAuthMode }),
    options: effectiveOptions,
  };

  const probePatch: CanonicalConfigPatch = {
    provider_instances: { [PROBE_INSTANCE_ID]: instancePatch },
    ...(credentialSlotId !== undefined && credentialSlotEnv !== undefined
      ? { credential_slots: { [credentialSlotId]: { provider_id: providerId, env: credentialSlotEnv } } }
      : {}),
    lanes: {
      [PROBE_LANE_ID]: {
        provider_instance_id: PROBE_INSTANCE_ID,
        operation_id: operationId,
        latency: 'fast',
        cost: 'free',
      },
    },
    execution: {
      retry_count: 0,
      search_timeout_ms: timeoutMs,
      fetch_timeout_ms: timeoutMs,
    },
  };

  const startedAt = Date.now();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = context?.signal === undefined ? timeoutSignal : AbortSignal.any([context.signal, timeoutSignal]);

  try {
    const probeCaptured = resolveNbSearchCapturedConfig(probeEnv, undefined, probePatch, 'strict');
    const runtime = createHostedCapturedNbSearchRuntime(
      probeCaptured,
      probeEnv,
      allowPrivateNetwork ? undefined : { httpTransport: createGuardedProbeTransport() },
    );

    if (operation === 'search') {
      const envelope = await runtime.search(
        {
          action: 'run',
          query: input.query ?? DEFAULT_PROBE_QUERY,
          lane: PROBE_LANE_ID,
          max_results: 3,
          timeout_ms: timeoutMs,
        },
        { signal },
      );
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (envelope.action !== 'run' || envelope.execution !== 'sync') {
        return nbSearchProbeResultSchema.parse({
          ok: false,
          operation,
          provider_id: providerId,
          latency_ms: latencyMs,
          status: 'failed',
          error_code: 'UNEXPECTED_ENVELOPE',
          message: hostDiagnosticMessage('UNEXPECTED_ENVELOPE'),
        });
      }
      if (envelope.status === 'failed' || envelope.output === undefined) {
        const errorCode = normalizeErrorCode(envelope.error?.code);
        return nbSearchProbeResultSchema.parse({
          ok: false,
          operation,
          provider_id: providerId,
          latency_ms: latencyMs,
          status: 'failed',
          error_code: errorCode,
          message: hostDiagnosticMessage(errorCode),
        });
      }
      const output = envelope.output;
      let resultCount: number | undefined;
      if (output.channel === 'results') {
        resultCount = output.results.length;
      } else {
        const data = isPlainRecord(output.data) ? output.data : undefined;
        resultCount = Array.isArray(data?.['sources']) ? data['sources'].length : undefined;
      }
      return nbSearchProbeResultSchema.parse({
        ok: true,
        operation,
        provider_id: providerId,
        latency_ms: latencyMs,
        status: envelope.status,
        ...(resultCount === undefined ? {} : { result_count: resultCount }),
      });
    }

    const envelope = await runtime.fetch(
      {
        action: 'run',
        source: { kind: 'url', url: probeUrl },
        pipeline: PROBE_LANE_ID,
        representation: 'markdown',
        timeout_ms: timeoutMs,
        max_content_chars: 1000,
      },
      { signal },
    );
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (envelope.action !== 'run' || envelope.execution !== 'sync') {
      return nbSearchProbeResultSchema.parse({
        ok: false,
        operation,
        provider_id: providerId,
        latency_ms: latencyMs,
        status: 'failed',
        error_code: 'UNEXPECTED_ENVELOPE',
        message: hostDiagnosticMessage('UNEXPECTED_ENVELOPE'),
      });
    }
    if (envelope.status === 'failed') {
      const errorCode = normalizeErrorCode(envelope.error?.code);
      return nbSearchProbeResultSchema.parse({
        ok: false,
        operation,
        provider_id: providerId,
        latency_ms: latencyMs,
        status: 'failed',
        error_code: errorCode,
        message: hostDiagnosticMessage(errorCode),
      });
    }
    return nbSearchProbeResultSchema.parse({
      ok: true,
      operation,
      provider_id: providerId,
      latency_ms: latencyMs,
      status: envelope.status,
      result_count: envelope.documents.length,
    });
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const rawCode = error instanceof ProbeBlockedError
      ? error.code
      : error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : timeoutSignal.aborted
          ? 'TIMEOUT'
          : 'PROBE_FAILED';
    const errorCode = normalizeErrorCode(rawCode);
    return nbSearchProbeResultSchema.parse({
      ok: false,
      operation,
      provider_id: providerId,
      latency_ms: latencyMs,
      status: 'failed',
      error_code: errorCode,
      message: hostDiagnosticMessage(errorCode),
    });
  }
}
