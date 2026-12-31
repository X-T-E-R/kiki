import { Agent, buildConnector, type Dispatcher, getGlobalDispatcher } from 'undici';
import type { GatewayListener } from '#/kosong/contract/provider';

import { isProxyConfigured, isProxyDispatcher } from '#/_base/utils/proxy';

const UNDICI_GLOBAL_DISPATCHER_SYMBOL = Symbol.for('undici.globalDispatcher.1');

/**
 * Default options for Kiki's dedicated LLM HTTP Agent.
 * Uses HTTP/1.1 (`allowH2: false`) with idle keep-alive reuse disabled
 * (`pipelining: 0`, sending `Connection: close`) so LLM traffic avoids both
 * stale HTTP/1.1 keep-alive half-close races (`UND_ERR_SOCKET` / `ECONNRESET`)
 * without silently replaying non-idempotent POST requests and Node 24 / undici
 * HTTP/2 client session poisoning (`maxSessionMemory` byte leaks causing
 * `ERR_HTTP2_STREAM_ERROR: NGHTTP2_ENHANCE_YOUR_CALM` and mid-upload abort
 * stream orphans).
 */
export const LLM_HTTP_AGENT_OPTIONS: Readonly<Agent.Options> = Object.freeze({
  allowH2: false,
  pipelining: 0,
  headersTimeout: 0,
  bodyTimeout: 0,
  connectTimeout: 10_000,
  keepAliveTimeout: 1_000,
  keepAliveMaxTimeout: 4_000,
});

const INITIAL_GLOBAL_FETCH = globalThis.fetch;
const INITIAL_GLOBAL_DISPATCHER = readGlobalDispatcher();

let sharedLlmAgent: Agent | undefined;

function readGlobalDispatcher(): Dispatcher | undefined {
  const fromSymbol = (globalThis as Record<PropertyKey, unknown>)[UNDICI_GLOBAL_DISPATCHER_SYMBOL];
  if (typeof fromSymbol === 'object' && fromSymbol !== null && typeof (fromSymbol as { dispatch?: unknown }).dispatch === 'function') {
    return fromSymbol as Dispatcher;
  }
  try {
    return getGlobalDispatcher();
  } catch {
    return undefined;
  }
}

function readExplicitDispatcher(init: unknown): Dispatcher | undefined {
  if (typeof init !== 'object' || init === null || !('dispatcher' in init)) return undefined;
  const candidate = (init as { dispatcher?: unknown }).dispatcher;
  if (typeof candidate === 'object' && candidate !== null && typeof (candidate as { dispatch?: unknown }).dispatch === 'function') {
    return candidate as Dispatcher;
  }
  return undefined;
}

function isCustomOrProxyGlobalDispatcher(
  dispatcher: Dispatcher | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (dispatcher === undefined) return false;
  if (INITIAL_GLOBAL_DISPATCHER !== undefined && dispatcher !== INITIAL_GLOBAL_DISPATCHER) return true;
  if (isProxyDispatcher(dispatcher)) return true;
  if (dispatcher.constructor?.name !== 'Agent') return true;
  if (isProxyConfigured(env)) return true;
  return false;
}

/** Creates a dedicated `undici` Agent configured for LLM HTTP traffic. */
export function createLlmHttpAgent(overrides?: Agent.Options): Agent {
  return new Agent({
    ...LLM_HTTP_AGENT_OPTIONS,
    ...overrides,
  });
}

/** Returns the lazily created shared LLM HTTP `undici` Agent. */
export function getLlmHttpAgent(): Agent {
  sharedLlmAgent ??= createLlmHttpAgent();
  return sharedLlmAgent;
}

/** Closes and resets the shared LLM HTTP `undici` Agent. */
export async function closeLlmHttpAgent(): Promise<void> {
  const current = sharedLlmAgent;
  sharedLlmAgent = undefined;
  if (current !== undefined) {
    await current.close();
  }
}

/** Resolves the dispatcher for an LLM HTTP request while preserving proxies, custom global dispatchers, explicit callers, and stubbed `globalThis.fetch`. */
export function resolveLlmFetchDispatcher(
  init?: Parameters<typeof fetch>[1],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Dispatcher | undefined {
  if (readExplicitDispatcher(init) !== undefined) return undefined;
  if (globalThis.fetch !== INITIAL_GLOBAL_FETCH) return undefined;
  if (isCustomOrProxyGlobalDispatcher(readGlobalDispatcher(), env)) return undefined;
  return getLlmHttpAgent();
}

function createNoTimeoutGlobalDispatcherDelegate(globalDispatcher: Dispatcher): Dispatcher {
  return {
    dispatch(opts, handler) {
      return globalDispatcher.dispatch({ ...opts, headersTimeout: 0, bodyTimeout: 0 }, handler);
    },
  } as Dispatcher;
}

function isPoisonedHttp2SessionError(error: unknown): boolean {
  const stack: unknown[] = [error];
  const seen = new Set<unknown>();
  while (stack.length > 0 && seen.size < 16) {
    const current = stack.pop();
    if (current === undefined || current === null || seen.has(current)) continue;
    seen.add(current);
    if (typeof current === 'string') {
      if (
        current.includes('ERR_HTTP2_STREAM_ERROR') &&
        (current.includes('NGHTTP2_ENHANCE_YOUR_CALM') || current.includes('NGHTTP2_INTERNAL_ERROR'))
      ) {
        return true;
      }
      continue;
    }
    if (typeof current !== 'object') continue;
    const record = current as {
      readonly code?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
      readonly errors?: unknown;
    };
    const code = typeof record.code === 'string' ? record.code : '';
    const message = typeof record.message === 'string' ? record.message : '';
    if (
      (code === 'ERR_HTTP2_STREAM_ERROR' || message.includes('ERR_HTTP2_STREAM_ERROR')) &&
      (message.includes('NGHTTP2_ENHANCE_YOUR_CALM') || message.includes('NGHTTP2_INTERNAL_ERROR'))
    ) {
      return true;
    }
    if (record.cause !== undefined) stack.push(record.cause);
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) stack.push(nested);
    }
  }
  return false;
}

function retireSharedLlmAgent(failedDispatcher: Dispatcher): void {
  if (sharedLlmAgent === undefined || sharedLlmAgent !== failedDispatcher) return;
  const stale = sharedLlmAgent;
  sharedLlmAgent = undefined;
  void stale.destroy().catch(() => undefined);
}

async function fetchWithDispatcher(
  input: Parameters<typeof fetch>[0],
  dispatcher: Dispatcher,
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  const fetchInit: RequestInit = { ...init };
  Reflect.set(fetchInit, 'dispatcher', dispatcher);
  try {
    return await globalThis.fetch(input, fetchInit);
  } catch (error) {
    if (isPoisonedHttp2SessionError(error)) {
      retireSharedLlmAgent(dispatcher);
    }
    throw error;
  }
}

export async function localGatewayFetch(request: Request, listener: GatewayListener): Promise<Response> {
  const connect = buildConnector({ timeout: LLM_HTTP_AGENT_OPTIONS.connectTimeout });
  const agent = createLlmHttpAgent({
    connect(options, done) {
      connect({ ...options, hostname: listener.address }, (error, socket) => {
        if (error) return done(error, null);
        const port = socket.localPort;
        const reject = (cause?: unknown) => {
          socket.destroy();
          done(new Error('Local gateway listener changed before dispatch', { cause }), null);
        };
        if (!port || socket.remoteAddress !== listener.address) return reject();
        void listener.matches(request.signal, port).then((matches) => {
          if (!matches || socket.destroyed || request.signal.aborted) return reject();
          done(null, socket);
        }, reject);
      });
    },
  });
  try {
    return await fetchWithDispatcher(request, agent);
  } finally {
    void agent.close();
  }
}

/** Executes a prepared LLM `Request` using the controlled LLM HTTP Agent when no proxy, custom dispatcher, or stubbed global `fetch` is active. */
export async function llmFetch(
  request: Request,
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  const explicitDispatcher = readExplicitDispatcher(init);
  if (explicitDispatcher !== undefined) {
    return fetchWithDispatcher(request, explicitDispatcher);
  }
  const dispatcher = resolveLlmFetchDispatcher(init);
  if (dispatcher !== undefined) {
    return fetchWithDispatcher(request, dispatcher);
  }
  return globalThis.fetch(request);
}

/** Fetch adapter for `@google/genai` that uses the controlled LLM HTTP Agent by default while retaining global-dispatcher and no-timeout compatibility. */
export const llmGoogleGenAIFetch: typeof fetch = (input, init) => {
  if (globalThis.fetch !== INITIAL_GLOBAL_FETCH) {
    return init === undefined ? globalThis.fetch(input) : globalThis.fetch(input, init);
  }
  if (readExplicitDispatcher(init) !== undefined) {
    return globalThis.fetch(input, init);
  }
  const globalDispatcher = readGlobalDispatcher();
  if (globalDispatcher !== undefined && isCustomOrProxyGlobalDispatcher(globalDispatcher)) {
    const delegate = createNoTimeoutGlobalDispatcherDelegate(globalDispatcher);
    return fetchWithDispatcher(input, delegate, init);
  }
  return fetchWithDispatcher(input, getLlmHttpAgent(), init);
};
