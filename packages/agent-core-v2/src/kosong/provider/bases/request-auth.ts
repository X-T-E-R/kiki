import { createHash } from 'node:crypto';
import { ChatProviderError } from '#/kosong/contract/errors';
import type { ProviderRequestAuth } from '#/kosong/contract/provider';
import {
  SUPPRESS_REQUEST_IDENTITY_HEADER,
  SUPPRESS_USER_AGENT_HEADER,
} from '#/kosong/requestIdentity/requestIdentityProjector';
import { REQUEST_IDENTITY_RESERVED_HEADERS } from '#/kosong/requestIdentity/requestIdentityPolicy';
import { llmFetch } from './http-transport';

const STABLE_ACCOUNT_HEADERS = [
  'chatgpt-account-id',
  'openai-organization',
  'openai-project',
  'x-account-id',
  'x-userid',
] as const;

const TOKEN_AUTH_HEADERS = [
  'authorization',
  'x-api-key',
  'x-authenticateresponse',
  'x-xai-token-auth',
] as const;

function extractStableJwtPrincipal(rawToken: string | undefined): Record<string, string> | undefined {
  if (rawToken === undefined) return undefined;
  const trimmed = rawToken.trim();
  const token = trimmed.toLowerCase().startsWith('bearer ') ? trimmed.slice(7).trim() : trimmed;
  const segments = token.split('.');
  if (segments.length !== 3) return undefined;
  const payloadSegment = segments[1];
  if (payloadSegment === undefined || payloadSegment.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const claims = parsed as Record<string, unknown>;
  const authClaim = claims['https://api.openai.com/auth'];
  const nestedChatgptAccountId =
    authClaim !== null && typeof authClaim === 'object' && !Array.isArray(authClaim)
      ? (authClaim as Record<string, unknown>)['chatgpt_account_id']
      : undefined;
  const chatgptAccountId =
    typeof claims['chatgpt_account_id'] === 'string' && claims['chatgpt_account_id'].length > 0
      ? claims['chatgpt_account_id']
      : typeof nestedChatgptAccountId === 'string' && nestedChatgptAccountId.length > 0
        ? nestedChatgptAccountId
        : undefined;
  const accountId =
    typeof claims['account_id'] === 'string' && claims['account_id'].length > 0
      ? claims['account_id']
      : undefined;
  const sub =
    typeof claims['sub'] === 'string' && claims['sub'].length > 0
      ? claims['sub']
      : undefined;
  if (chatgptAccountId === undefined && accountId === undefined && sub === undefined) return undefined;
  const principal: Record<string, string> = {};
  if (chatgptAccountId !== undefined) principal['chatgpt_account_id'] = chatgptAccountId;
  if (accountId !== undefined) principal['account_id'] = accountId;
  if (sub !== undefined) principal['sub'] = sub;
  if (typeof claims['iss'] === 'string' && claims['iss'].length > 0) principal['iss'] = claims['iss'];
  if (typeof claims['aud'] === 'string' && claims['aud'].length > 0) principal['aud'] = claims['aud'];
  return principal;
}

export function authPrincipalFingerprint(
  auth: ProviderRequestAuth | undefined,
  headers?: Headers | Readonly<Record<string, string>>,
  defaultApiKey?: string,
): string {
  if (auth?.gateway) {
    return createHash('sha256').update(JSON.stringify([auth.gateway.baseUrl, auth.gateway.revision, auth.apiKey])).digest('hex');
  }
  const stableHeaders = new Map<string, string>();
  const tokenHeaders = new Map<string, string>();
  const collect = (source: Headers | Readonly<Record<string, string>> | undefined): void => {
    if (source === undefined) return;
    if (source instanceof Headers) {
      for (const name of STABLE_ACCOUNT_HEADERS) {
        const value = source.get(name);
        if (value !== null && value.length > 0) stableHeaders.set(name, value);
      }
      for (const name of TOKEN_AUTH_HEADERS) {
        const value = source.get(name);
        if (value !== null && value.length > 0) tokenHeaders.set(name, value);
      }
      return;
    }
    for (const [key, value] of Object.entries(source)) {
      if (value.length === 0) continue;
      const lower = key.toLowerCase();
      if ((STABLE_ACCOUNT_HEADERS as readonly string[]).includes(lower)) {
        stableHeaders.set(lower, value);
      } else if ((TOKEN_AUTH_HEADERS as readonly string[]).includes(lower)) {
        tokenHeaders.set(lower, value);
      }
    }
  };
  collect(headers);
  collect(auth?.headers);
  const apiKey = auth?.apiKey ?? defaultApiKey;
  const jwtPrincipal =
    extractStableJwtPrincipal(apiKey) ??
    extractStableJwtPrincipal(tokenHeaders.get('authorization')) ??
    extractStableJwtPrincipal(tokenHeaders.get('x-api-key'));
  if (stableHeaders.size > 0) {
    const normalizedEntries = [...stableHeaders.entries()].toSorted(([left], [right]) => left.localeCompare(right));
    if (jwtPrincipal !== undefined) {
      return createHash('sha256')
        .update(JSON.stringify({ kind: 'account_headers_and_jwt', headers: normalizedEntries, principal: jwtPrincipal }))
        .digest('hex');
    }
    return createHash('sha256')
      .update(JSON.stringify({ kind: 'account_headers', headers: normalizedEntries }))
      .digest('hex');
  }
  if (jwtPrincipal !== undefined) {
    return createHash('sha256')
      .update(JSON.stringify({ kind: 'jwt_principal', principal: jwtPrincipal }))
      .digest('hex');
  }
  if (tokenHeaders.size === 0 && (apiKey === undefined || apiKey.length === 0)) {
    return 'anonymous';
  }
  const normalizedTokenEntries = [...tokenHeaders.entries()].toSorted(([left], [right]) => left.localeCompare(right));
  return createHash('sha256')
    .update(JSON.stringify({ kind: 'credential', apiKey: apiKey ?? null, headers: normalizedTokenEntries }))
    .digest('hex');
}

export function requireProviderApiKey(
  providerName: string,
  auth: ProviderRequestAuth | undefined,
  defaultApiKey?: string,
): string {
  if (auth?.gateway?.auth === 'anonymous') return 'sdk-transport-only';
  const apiKey = auth?.apiKey ?? defaultApiKey;
  if (apiKey === undefined || apiKey.length === 0) {
    throw new ChatProviderError(
      `${providerName}: apiKey is required. Provide it via the constructor options, the provider's API-key environment variable, options.auth.apiKey on each request, or an OAuth login.`,
    );
  }
  return apiKey;
}

export function mergeRequestHeaders(
  defaultHeaders: Readonly<Record<string, string>> | undefined,
  requestHeaders: Readonly<Record<string, string>> | undefined,
  runtimeHeaders?: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  const merged = new Map<string, [string, string]>();
  const merge = (
    headers: Readonly<Record<string, string>> | undefined,
    allowReserved: boolean,
  ): void => {
    if (headers === undefined) return;
    for (const [key, value] of Object.entries(headers)) {
      const normalized = key.toLowerCase();
      if (!allowReserved && normalized.startsWith('x-kiki-')) continue;
      merged.set(normalized, [key, value]);
    }
  };
  merge(defaultHeaders, false);
  merge(requestHeaders, false);
  merge(runtimeHeaders, true);
  return merged.size > 0 ? Object.fromEntries(merged.values()) : undefined;
}

export function mergeProviderRequestAuth(
  auth: ProviderRequestAuth | undefined,
  runtimeHeaders: Readonly<Record<string, string>> | undefined,
): ProviderRequestAuth | undefined {
  const headers = mergeRequestHeaders(undefined, auth?.headers, {
    ...runtimeHeaders, ...requiredOAuthHeaders(boundOAuthHeaders(auth)),
  });
  if (auth === undefined && headers === undefined) return undefined;
  return { ...auth, headers };
}

export function resolveAuthBackedClient<TClient>(
  state: {
    readonly cachedClient: TClient | undefined;
    readonly clientFactory: ((auth: ProviderRequestAuth) => TClient) | undefined;
  },
  auth: ProviderRequestAuth | undefined,
  build: (auth: ProviderRequestAuth | undefined) => TClient,
): TClient {
  if (state.clientFactory !== undefined) {
    return state.clientFactory(auth ?? {});
  }
  if (auth === undefined && state.cachedClient !== undefined) {
    return state.cachedClient;
  }
  return build(auth);
}

const OAUTH_AUTH_HEADERS = [
  'authorization', 'chatgpt-account-id', 'x-xai-token-auth', 'x-authenticateresponse', 'x-userid',
] as const;

function boundOAuthHeaders(auth: ProviderRequestAuth | undefined): Headers | undefined {
  if (!auth?.apiKey || auth.headers === undefined) return undefined;
  const headers = new Headers(auth.headers);
  if (headers.get('authorization') !== `Bearer ${auth.apiKey}`) return undefined;
  return headers.has('chatgpt-account-id') || headers.get('x-xai-token-auth') === 'xai-grok-cli'
    ? headers : undefined;
}

function requiredOAuthHeaders(headers: Headers | undefined): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  const required: Record<string, string> = {};
  for (const name of OAUTH_AUTH_HEADERS) {
    const value = headers.get(name);
    if (value !== null) required[name] = value;
  }
  return required;
}

export const requestIdentityFetch: typeof fetch = (input, init) => fetchWithRequestIdentity(input, init);

export function requestIdentityFetchForAuth(auth: ProviderRequestAuth | undefined): typeof fetch {
  const oauthHeaders = boundOAuthHeaders(auth);
  return (input, init) => fetchWithRequestIdentity(input, init, oauthHeaders, auth);
}

export const MAX_SSE_LINE_BYTES = 16 * 1024 * 1024;

export function guardSseLineLengthResponse(
  response: Response,
  maxLineBytes = MAX_SSE_LINE_BYTES,
): Response {
  const contentType = response.headers.get('content-type');
  if (
    response.body === null ||
    !response.ok ||
    !contentType?.toLowerCase().startsWith('text/event-stream')
  ) {
    return response;
  }
  const reader = response.body.getReader();
  let currentLineBytes = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        const chunk = next.value;
        let offset = 0;
        while (offset < chunk.byteLength) {
          const lf = chunk.indexOf(0x0a, offset);
          const cr = chunk.indexOf(0x0d, offset);
          let breakPos = -1;
          if (lf !== -1 && cr !== -1) breakPos = Math.min(lf, cr);
          else if (lf !== -1) breakPos = lf;
          else if (cr !== -1) breakPos = cr;
          if (breakPos === -1) {
            currentLineBytes += chunk.byteLength - offset;
            if (currentLineBytes > maxLineBytes) {
              await reader.cancel().catch(() => undefined);
              controller.error(
                new ChatProviderError(
                  `SSE line exceeded ${maxLineBytes} byte limit.`,
                  undefined,
                  { details: { retry: false } },
                ),
              );
              return;
            }
            break;
          }
          currentLineBytes += breakPos - offset;
          if (currentLineBytes > maxLineBytes) {
            await reader.cancel().catch(() => undefined);
            controller.error(
              new ChatProviderError(
                `SSE line exceeded ${maxLineBytes} byte limit.`,
                undefined,
                { details: { retry: false } },
              ),
            );
            return;
          }
          currentLineBytes = 0;
          offset = breakPos + 1;
        }
        controller.enqueue(chunk);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  const guarded = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  Object.defineProperties(guarded, {
    url: { value: response.url },
    redirected: { value: response.redirected },
    type: { value: response.type },
  });
  return guarded;
}

async function fetchWithRequestIdentity(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
  oauthHeaders?: Headers,
  auth?: ProviderRequestAuth,
): Promise<Response> {
  const request = new Request(input, { ...init, redirect: 'error' });
  const finalRequest = !request.headers.has(SUPPRESS_REQUEST_IDENTITY_HEADER) && !request.headers.has(SUPPRESS_USER_AGENT_HEADER) && oauthHeaders === undefined
    ? request
    : new Request(request, { headers: finalizeHeaders(request.headers, oauthHeaders), redirect: 'error' });
  const gateway = auth?.gateway;
  if (gateway) {
    if (!finalRequest.url.startsWith(`${gateway.baseUrl}/`)) throw new ChatProviderError('Gateway target changed');
    const headers = finalRequest.headers;
    for (const name of [...TOKEN_AUTH_HEADERS, ...STABLE_ACCOUNT_HEADERS, 'api-key', 'x-goog-api-key', 'proxy-authorization', 'cookie']) headers.delete(name);
    if (gateway.auth !== 'anonymous') {
      const key = requireProviderApiKey('Gateway', auth);
      if (gateway.protocol === 'anthropic') headers.set('x-api-key', key);
      else if (gateway.protocol === 'google-genai') headers.set('x-goog-api-key', key);
      else headers.set('authorization', `Bearer ${key}`);
    }
    if (gateway.sessionHeader && gateway.session) headers.set(gateway.sessionHeader, gateway.session);
  }
  const response = await llmFetch(finalRequest, init);
  if (gateway && !response.ok && auth.apiKey) {
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.forEach((value, name) => { if (value.includes(auth.apiKey!)) headers.delete(name); });
    const body = (await response.text()).replaceAll(auth.apiKey, '[redacted]');
    return new Response(body, { status: response.status, headers });
  }
  return guardSseLineLengthResponse(response);
}

export function finalizeProviderRequestHeaders(input: ConstructorParameters<typeof Headers>[0], auth?: ProviderRequestAuth): Headers {
  return finalizeHeaders(input, boundOAuthHeaders(auth));
}

function finalizeHeaders(input: ConstructorParameters<typeof Headers>[0], oauthHeaders?: Headers): Headers {
  const headers = new Headers(input);
  const suppressIdentity = headers.has(SUPPRESS_REQUEST_IDENTITY_HEADER);
  const suppressUserAgent = suppressIdentity || headers.has(SUPPRESS_USER_AGENT_HEADER);
  headers.delete(SUPPRESS_USER_AGENT_HEADER);
  headers.delete(SUPPRESS_REQUEST_IDENTITY_HEADER);
  if (suppressUserAgent) headers.delete('user-agent');
  if (suppressIdentity) {
    for (const name of REQUEST_IDENTITY_RESERVED_HEADERS) headers.delete(name);
    const names: string[] = [];
    headers.forEach((_value, name) => names.push(name));
    for (const name of names) {
      if (name.startsWith('x-msh-')) headers.delete(name);
    }
  }
  for (const [name, value] of Object.entries(requiredOAuthHeaders(oauthHeaders) ?? {})) headers.set(name, value);
  if (oauthHeaders?.get('x-xai-token-auth') === 'xai-grok-cli') {
    headers.delete('x-api-key');
    if (!headers.get('x-grok-client-version')) {
      const version = oauthHeaders.get('x-grok-client-version');
      if (version !== null) headers.set('x-grok-client-version', version);
    }
  }
  return headers;
}
