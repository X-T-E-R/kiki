import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { Scope } from '@kiki/agent-core-v2';
import { errEnvelope, okEnvelope } from '../envelope';
import { isLoopbackPreviewClient } from '../lib/previewLocalClient';
import { authenticatedAuthorization } from '../middleware/auth';
import { resolveWsPerMessageDeflate } from '../middleware/wireCompression';
import { AdmissionError } from '../services/connections/admission';
import { peerAudience } from '../services/connections/audience';
import { BROKER_WS_BUFFER_BYTES } from '../services/connections/manager';
import {
  listAuthorizedLocalHomeStatuses,
  LocalHomeColdError,
  resolveAuthorizedLocalHome,
  type ResolvedLocalHome,
} from '../services/localSpaces/localHomeTarget';
import { sessionAccessToken } from '../services/sessionAccess/access';
import { webPrincipal } from '../services/webAccess';
import { selectWsBearerProtocol } from '../transport/ws/bearerProtocol';

/** WebSocket upgrade path matcher for the local-home loopback broker. */
export const LOCAL_HOME_BROKER_WS = /^\/api\/local-homes\/([^/?]+)\/events(?:\?.*)?$/;

const MEDIA_PREVIEW_ID_RE = /^[0-9a-f]{64}$/;
const LOCAL_HOME_MEDIA_PREVIEW_SUBPATH_RE = /^\/media-preview\/[a-f0-9]{64}$/u;
const LOCAL_HOME_MEDIA_PREVIEW_URL_RE = /^\/api\/local-homes\/([^/]+)\/media-preview\/([a-f0-9]{64})$/u;

/** Return true when an incoming request is a loopback GET/HEAD capability stream for a child home's `/media-preview/:id`. */
export function isLoopbackLocalHomeMediaPreviewRequest(
  req: Pick<FastifyRequest, 'method' | 'ip' | 'headers'> & { readonly url?: string; readonly raw?: { readonly url?: string } },
): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (!isLoopbackPreviewClient(req)) return false;
  const rawUrl = req.raw?.url ?? req.url ?? '';
  const rawPath = rawUrl.split(/[?#]/, 1)[0] ?? '';
  const match = LOCAL_HOME_MEDIA_PREVIEW_URL_RE.exec(rawPath);
  if (match === null || match[1] === undefined) return false;
  try {
    const homeId = decodeURIComponent(match[1]);
    if (
      homeId.length === 0 ||
      homeId === '.' ||
      homeId === '..' ||
      homeId.includes('/') ||
      homeId.includes('\\') ||
      /[\0\r\n]/u.test(homeId)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'connection',
  'cookie',
  'host',
  'keep-alive',
  'origin',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'x-kiki-connection-grant',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'set-cookie',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const COLD_TRANSPORT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function requireLocalOwner(req: FastifyRequest): void {
  if (
    authenticatedAuthorization(req) === undefined ||
    webPrincipal(req) !== undefined ||
    webPrincipal(req.raw) !== undefined ||
    peerAudience(req) !== undefined ||
    peerAudience(req.raw) !== undefined ||
    sessionAccessToken(req) !== undefined ||
    sessionAccessToken(req.raw) !== undefined
  ) {
    throw new AdmissionError(403, 'local_owner_required');
  }
}

function requireLocalMediaPreviewClient(req: FastifyRequest): void {
  if (
    !isLoopbackPreviewClient(req) ||
    webPrincipal(req) !== undefined ||
    webPrincipal(req.raw) !== undefined ||
    peerAudience(req) !== undefined ||
    peerAudience(req.raw) !== undefined ||
    sessionAccessToken(req) !== undefined ||
    sessionAccessToken(req.raw) !== undefined
  ) {
    throw new AdmissionError(403, 'media_preview_requires_local_connection');
  }
}

function sendLocalHomeError(reply: FastifyReply, requestId: string, error: unknown): unknown {
  if (error instanceof LocalHomeColdError) {
    return reply.code(error.status).send(errEnvelope(error.code, error.reason, requestId));
  }
  if (error instanceof AdmissionError) {
    const code = error.status === 403 ? 40301 : error.status === 404 ? 40401 : error.status === 409 ? 40901 : 40001;
    return reply.code(error.status).send(errEnvelope(code, error.reason, requestId));
  }
  throw error;
}

function isColdTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code =
    (error as NodeJS.ErrnoException).code ??
    (error.cause instanceof Error ? (error.cause as NodeJS.ErrnoException).code : undefined);
  if (code !== undefined && COLD_TRANSPORT_CODES.has(code)) return true;
  return /fetch failed|ECONNREFUSED|socket hang up|other side closed/i.test(error.message);
}

function parseForwardSubpath(wildcard: string, rawUrl: string | undefined): string {
  const rawPath = rawUrl === undefined ? '' : rawUrl.split(/[?#]/, 1)[0] ?? '';
  const rawMatch = /^\/api\/local-homes\/[^/]+\/(.*)$/.exec(rawPath);
  const candidate = rawMatch !== null && rawMatch[1] !== undefined ? rawMatch[1] : wildcard;
  for (const input of [candidate, wildcard]) {
    if (/[\0\\\r\n]/.test(input)) {
      throw new AdmissionError(400, 'invalid_local_home_path');
    }
    const trimmedInput = input.replace(/^\/+/, '');
    if (trimmedInput === '') {
      throw new AdmissionError(400, 'invalid_local_home_path');
    }
    for (const segment of trimmedInput.split('/')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        throw new AdmissionError(400, 'invalid_local_home_path');
      }
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
        throw new AdmissionError(400, 'invalid_local_home_path');
      }
    }
  }
  const trimmed = wildcard.replace(/^\/+/, '');
  const stripped = `/${trimmed}`;
  if (stripped === '/events') {
    throw new AdmissionError(400, 'websocket_upgrade_required');
  }
  if (stripped === '/local-homes' || stripped.startsWith('/local-homes/')) {
    throw new AdmissionError(400, 'nested_local_home_forbidden');
  }
  return stripped;
}

function buildUpstreamUrl(baseUrl: string, strippedPath: string, rawUrl: string | undefined): string {
  const queryIndex = rawUrl === undefined ? -1 : rawUrl.indexOf('?');
  const search = queryIndex === -1 ? '' : rawUrl!.slice(queryIndex);
  const path = strippedPath.startsWith('/media-preview/') ? strippedPath : `/api${strippedPath}`;
  const url = new URL(`${path}${search}`, baseUrl);
  if (url.origin !== baseUrl) {
    throw new AdmissionError(400, 'invalid_local_home_path');
  }
  return url.toString();
}

function buildUpstreamHeaders(req: FastifyRequest, token?: string): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower)) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(lower, item);
    } else {
      headers.set(lower, value);
    }
  }
  headers.set('accept-encoding', 'identity');
  if (token !== undefined) {
    headers.set('authorization', `Bearer ${token}`);
  }
  return headers;
}

async function forwardLocalHomeUpstream(
  req: FastifyRequest,
  reply: FastifyReply,
  resolveRequest: () => Promise<{ readonly upstreamUrl: string; readonly headers: Headers }>,
): Promise<unknown> {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stream: Readable | undefined;
  let streaming = false;
  let cleaned = false;
  const stop = () => {
    if (!reply.raw.writableEnded) {
      controller.abort();
      void reader?.cancel().catch(() => {});
      stream?.destroy();
    }
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    reply.raw.off('close', stop);
  };
  reply.raw.once('close', stop);

  try {
    const { upstreamUrl, headers } = await resolveRequest();
    const init: RequestInit & { duplex?: 'half' } = {
      method: req.method,
      headers,
      redirect: 'error',
      signal: controller.signal,
    };
    if (hasRequestBody(req)) {
      init.body = Readable.toWeb(req.raw) as unknown as RequestInit['body'];
      init.duplex = 'half';
    }
    const upstream = await fetch(upstreamUrl, init);
    const hadContentEncoding = upstream.headers.has('content-encoding');
    upstream.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(lower)) return;
      if (lower === 'content-encoding') return;
      if (lower === 'content-length' && hadContentEncoding) return;
      reply.header(lower, value);
    });
    if (upstream.status === 204 || upstream.status === 304 || req.method === 'HEAD' || upstream.body === null) {
      await upstream.body?.cancel().catch(() => {});
      return await reply.code(upstream.status).send();
    }
    const contentType = (upstream.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('application/x-ndjson') || contentType.includes('text/event-stream')) {
      reply.raw.socket?.setNoDelay(true);
    }
    const bodyReader = upstream.body.getReader();
    reader = bodyReader;
    const responseStream = Readable.from(
      (async function* () {
        try {
          for (;;) {
            const next = await bodyReader.read();
            if (next.done) break;
            yield next.value;
          }
        } finally {
          await bodyReader.cancel().catch(() => {});
          bodyReader.releaseLock();
          cleanup();
        }
      })(),
    );
    stream = responseStream;
    responseStream.once('close', cleanup);
    streaming = true;
    return await reply.code(upstream.status).send(responseStream);
  } catch (error) {
    cleanup();
    if (controller.signal.aborted && reply.raw.destroyed) {
      return undefined;
    }
    if (error instanceof LocalHomeColdError || error instanceof AdmissionError) {
      return sendLocalHomeError(reply, req.id, error);
    }
    if (isColdTransportError(error)) {
      return await reply.code(503).send(errEnvelope(50301, 'local_home_daemon_cold', req.id));
    }
    throw error;
  } finally {
    if (!streaming) cleanup();
  }
}

function hasRequestBody(req: FastifyRequest): boolean {
  if (req.method === 'GET' || req.method === 'HEAD') return false;
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const contentLength = req.headers['content-length'];
  if (contentLength === undefined) return false;
  const parsed = Number.parseInt(Array.isArray(contentLength) ? contentLength[0] ?? '0' : contentLength, 10);
  return Number.isFinite(parsed) && parsed > 0;
}

function rawDataBytes(data: RawData): number {
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) total += chunk.byteLength;
    return total;
  }
  return data.byteLength;
}

function forwardClose(socket: WebSocket, code: number, reason: Buffer): void {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) return;
  if (code === 1000 || code === 1001 || code === 1008 || code === 1013 || (code >= 3000 && code <= 4999)) {
    socket.close(code, reason.toString('utf8').slice(0, 120));
  } else {
    socket.close();
  }
}

/** Register local-owner-only `/api/local-homes/*` status and loopback forwarding routes. */
export function registerLocalHomesRoutes(app: FastifyInstance, core: Scope): void {
  app.get('/api/local-homes/statuses', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    try {
      requireLocalOwner(req);
      const items = await listAuthorizedLocalHomeStatuses(core);
      return await reply.send(okEnvelope({ items }, req.id));
    } catch (error) {
      return sendLocalHomeError(reply, req.id, error);
    }
  });

  app.register(async (scoped) => {
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload);
    });

    scoped.route<{ Params: { homeId: string; previewId: string } }>({
      method: ['GET', 'HEAD'],
      url: '/local-homes/:homeId/media-preview/:previewId',
      handler: (req, reply) =>
        forwardLocalHomeUpstream(req, reply, async () => {
          requireLocalMediaPreviewClient(req);
          const previewId = req.params.previewId;
          if (!MEDIA_PREVIEW_ID_RE.test(previewId)) {
            throw new AdmissionError(404, 'media_preview_not_found');
          }
          const target = await resolveAuthorizedLocalHome(core, req.params.homeId);
          return {
            upstreamUrl: new URL(`/media-preview/${previewId}`, target.baseUrl).toString(),
            headers: buildUpstreamHeaders(req),
          };
        }),
    });

    scoped.route<{ Params: { homeId: string; '*': string } }>({
      method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      url: '/api/local-homes/:homeId/*',
      handler: (req, reply) =>
        forwardLocalHomeUpstream(req, reply, async () => {
          const mediaCapability =
            isLoopbackLocalHomeMediaPreviewRequest(req) &&
            webPrincipal(req) === undefined &&
            webPrincipal(req.raw) === undefined &&
            peerAudience(req) === undefined &&
            peerAudience(req.raw) === undefined &&
            sessionAccessToken(req) === undefined &&
            sessionAccessToken(req.raw) === undefined;
          if (!mediaCapability) {
            requireLocalOwner(req);
          }
          const homeId = req.params.homeId;
          const strippedPath = parseForwardSubpath(req.params['*'], req.raw.url);
          if (mediaCapability && !LOCAL_HOME_MEDIA_PREVIEW_SUBPATH_RE.test(strippedPath)) {
            requireLocalOwner(req);
          }
          const target = await resolveAuthorizedLocalHome(core, homeId);
          return {
            upstreamUrl: buildUpstreamUrl(target.baseUrl, strippedPath, req.raw.url),
            headers: buildUpstreamHeaders(req, mediaCapability ? undefined : target.token),
          };
        }),
    });
  });
}

/** Local-home WebSocket broker server and pre-upgrade resolver. */
export interface LocalHomeBrokerWsServer {
  readonly server: WebSocketServer;
  prepareUpgrade(request: IncomingMessage): Promise<ResolvedLocalHome>;
}

/** Create the WebSocket broker bridging `/api/local-homes/:homeId/events` to target `/api/klient/events`. */
export function createLocalHomeBrokerWsServer(core: Scope): LocalHomeBrokerWsServer {
  const preparedTargets = new WeakMap<IncomingMessage, ResolvedLocalHome>();
  const server = new WebSocketServer({
    noServer: true,
    handleProtocols: selectWsBearerProtocol,
    maxPayload: BROKER_WS_BUFFER_BYTES,
    perMessageDeflate: resolveWsPerMessageDeflate(),
  });

  const prepareUpgrade = async (request: IncomingMessage): Promise<ResolvedLocalHome> => {
    const match = LOCAL_HOME_BROKER_WS.exec(request.url ?? '');
    if (match === null || match[1] === undefined) {
      throw new AdmissionError(400, 'invalid_local_home_id');
    }
    let homeId: string;
    try {
      homeId = decodeURIComponent(match[1]);
    } catch {
      throw new AdmissionError(400, 'invalid_local_home_id');
    }
    const target = await resolveAuthorizedLocalHome(core, homeId);
    preparedTargets.set(request, target);
    return target;
  };

  server.on('connection', (local, request) => {
    void bridgeLocalHomeSocket(local, request, core, preparedTargets).catch((error) => {
      if (error instanceof LocalHomeColdError) {
        local.close(1013, 'local_home_daemon_cold');
      } else {
        local.close(1011, 'local home bridge failed');
      }
    });
  });

  return { server, prepareUpgrade };
}

async function bridgeLocalHomeSocket(
  local: WebSocket,
  request: IncomingMessage,
  core: Scope,
  preparedTargets: WeakMap<IncomingMessage, ResolvedLocalHome>,
): Promise<void> {
  local.pause();
  let target = preparedTargets.get(request);
  preparedTargets.delete(request);
  if (target === undefined) {
    const match = LOCAL_HOME_BROKER_WS.exec(request.url ?? '');
    if (match === null || match[1] === undefined) {
      local.close(1008, 'invalid_local_home_id');
      return;
    }
    let homeId: string;
    try {
      homeId = decodeURIComponent(match[1]);
    } catch {
      local.close(1008, 'invalid_local_home_id');
      return;
    }
    try {
      target = await resolveAuthorizedLocalHome(core, homeId);
    } catch (error) {
      if (error instanceof LocalHomeColdError) {
        local.close(1013, 'local_home_daemon_cold');
        return;
      }
      if (error instanceof AdmissionError) {
        local.close(1008, error.reason.slice(0, 120));
        return;
      }
      throw error;
    }
  }
  if (local.readyState !== WebSocket.OPEN) return;

  const rawUrl = request.url ?? '';
  const queryIndex = rawUrl.indexOf('?');
  const search = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);
  const upstreamUrl = new URL(`/api/klient/events${search}`, target.baseUrl);
  upstreamUrl.protocol = upstreamUrl.protocol === 'https:' ? 'wss:' : 'ws:';

  const upstream = new WebSocket(upstreamUrl, {
    headers: { authorization: `Bearer ${target.token}` },
    maxPayload: BROKER_WS_BUFFER_BYTES,
    perMessageDeflate: resolveWsPerMessageDeflate(),
    followRedirects: false,
    handshakeTimeout: 12_000,
  });

  let opened = false;
  let closed = false;
  let pendingUpstream = 0;
  let pendingDownstream = 0;

  const stop = (code?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    upstream.terminate();
    if (local.readyState === WebSocket.OPEN || local.readyState === WebSocket.CONNECTING) {
      if (code !== undefined) local.close(code, (reason ?? '').slice(0, 120));
      else local.close();
    }
  };

  local.once('close', (code, reason) => {
    if (closed) return;
    closed = true;
    forwardClose(upstream, code, reason);
  });
  local.once('error', () => {
    stop();
  });

  upstream.once('open', () => {
    if (closed || local.readyState !== WebSocket.OPEN) {
      upstream.terminate();
      return;
    }
    opened = true;
    local.resume();
  });

  local.on('message', (data, isBinary) => {
    if (closed || upstream.readyState !== WebSocket.OPEN) return;
    if (upstream.bufferedAmount + rawDataBytes(data) > BROKER_WS_BUFFER_BYTES) {
      stop(4008, 'slow consumer');
      return;
    }
    pendingUpstream += 1;
    local.pause();
    upstream.send(data, { binary: isBinary }, (error) => {
      pendingUpstream -= 1;
      if (error !== undefined && error !== null) {
        stop(1013, 'local_home_daemon_cold');
        return;
      }
      if (!closed && pendingUpstream === 0 && local.readyState === WebSocket.OPEN) {
        local.resume();
      }
    });
  });

  upstream.on('message', (data, isBinary) => {
    if (closed || local.readyState !== WebSocket.OPEN) return;
    if (local.bufferedAmount + rawDataBytes(data) > BROKER_WS_BUFFER_BYTES) {
      stop(4008, 'slow consumer');
      return;
    }
    pendingDownstream += 1;
    upstream.pause();
    local.send(data, { binary: isBinary }, (error) => {
      pendingDownstream -= 1;
      if (error !== undefined && error !== null) {
        stop();
        return;
      }
      if (!closed && pendingDownstream === 0 && upstream.readyState === WebSocket.OPEN) {
        upstream.resume();
      }
    });
  });

  upstream.on('unexpected-response', (_req, res) => {
    res.resume();
    stop(1013, 'local_home_daemon_cold');
  });

  upstream.on('close', (code, reason) => {
    if (closed) return;
    closed = true;
    if (!opened) {
      local.close(1013, 'local_home_daemon_cold');
      return;
    }
    forwardClose(local, code, reason);
  });

  upstream.on('error', () => {
    stop(opened ? 1011 : 1013, opened ? 'local_home_transport_error' : 'local_home_daemon_cold');
  });
}
