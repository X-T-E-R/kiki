import type { MetaResponse, Session } from '@kiki/protocol';
import { type ConnectionConfig, readDeepLinkConfig } from '../state/connectionConfig';

interface BootRead<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T | null>;
}

interface BootRequest {
  readonly endpoint: string;
  readonly token: string;
  readonly started: number;
  readonly sessionId: string | null;
  meta: BootRead<MetaResponse> | null;
  readonly session: BootRead<Session> | null;
}

let pending: BootRequest | null = null;

function deepLinkSessionId(pathname: string): string | null {
  const match = /^\/s\/([^/?#]+)$/.exec(pathname);
  if (match === null) return null;
  try {
    const decoded = decodeURIComponent(match[1]!);
    return decoded.trim() === '' ? null : decoded;
  } catch {
    return null;
  }
}

function startRead<T>(url: string, token: string, timeoutMs: number): BootRead<T> {
  const controller = new AbortController();
  const timer = timeoutMs === 0 ? undefined : setTimeout(() => {
    controller.abort(new DOMException('Request timed out', 'TimeoutError'));
  }, timeoutMs);
  const promise = fetch(url, { headers: { Authorization: `Bearer ${token}` }, credentials: 'same-origin', signal: controller.signal })
    .then(async (res) => {
      if (!res.ok) return null;
      const body = (await res.json()) as { readonly code?: number; readonly data?: T };
      return body.code === 0 && body.data !== undefined ? body.data : null;
    })
    .catch(() => null)
    .finally(() => clearTimeout(timer));
  return { controller, promise };
}

async function adopt<T>(read: BootRead<T>, consumer: AbortSignal): Promise<T | null> {
  const abort = () => read.controller.abort(consumer.reason);
  if (consumer.aborted) abort();
  else consumer.addEventListener('abort', abort, { once: true });
  try {
    const result = await read.promise;
    consumer.throwIfAborted();
    if (result === null) read.controller.signal.throwIfAborted();
    return result;
  } finally {
    consumer.removeEventListener('abort', abort);
  }
}

/** Warm the initial metadata and session in parallel once the endpoint is known. */
export function prefetchBootMeta(timeoutMs: number, connection?: ConnectionConfig): void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return;
  const config = connection ?? readDeepLinkConfig();
  if (!config?.token) return;
  const { token } = config;
  const endpoint = config.url.trim().replace(/\/+$/u, '');
  if (endpoint !== '' && !/^https?:\/\//iu.test(endpoint)) return;
  pending?.meta?.controller.abort();
  pending?.session?.controller.abort();
  const sessionId = deepLinkSessionId(window.location.pathname);
  pending = {
    endpoint, token, started: Date.now(), sessionId,
    meta: startRead(`${endpoint}/api/meta`, token, timeoutMs),
    session: sessionId === null ? null : startRead(`${endpoint}/api/sessions/${encodeURIComponent(sessionId)}?prefetch=transcript`, token, timeoutMs),
  };
}

export function takePrefetchedMeta(endpoint: string, token: string, signal: AbortSignal): Promise<MetaResponse | null> | null {
  const entry = pending;
  if (!entry?.meta || entry.endpoint !== endpoint.trim().replace(/\/+$/u, '') || entry.token !== token) return null;
  const meta = entry.meta;
  entry.meta = null;
  if (!entry.session) pending = null;
  signal.addEventListener('abort', () => {
    if (pending === entry) {
      pending = null;
      entry.session?.controller.abort();
    }
  }, { once: true });
  return adopt(meta, signal);
}

export function takePrefetchedSession(config: ConnectionConfig, sessionId: string, signal: AbortSignal): Promise<Session | null> | null {
  if (pending === null) return null;
  const entry = pending;
  pending = null;
  const endpoint = config.url.trim().replace(/\/+$/u, '');
  if (entry.endpoint !== endpoint || entry.token !== config.token || entry.sessionId !== sessionId || Date.now() - entry.started > 5_000) {
    entry.session?.controller.abort();
    return null;
  }
  return entry.session === null ? null : adopt(entry.session, signal);
}
