import { PassThrough } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { getLiveSessionById, ISessionApprovalService, ISessionInteractionService, type Scope } from '@kiki/agent-core-v2';
import { HTTP_REQUEST_BODY_LIMIT_BYTES } from '@kiki/klient/http';
import {
  createKlientDispatcher,
  decodeJsonFrame,
  DEFAULT_KLIENT_BATCH_MAX,
  encodeJsonFrame,
  eventSourceFromTarget,
  isTransportScope,
  parseKlientBatchEnvelope,
  parseKlientCallRequest,
  resolveKlientBatchMax,
  RPCError,
  scopeRefFromProcedure,
  type IDisposable,
  type KlientDispatcher,
  type KlientFrame,
  type ScopeRef,
} from '@kiki/klient/host';
import type { FastifyInstance } from 'fastify';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

import { resolveWsPerMessageDeflate } from '../../middleware/wireCompression';
import { TerminalHttpConnection } from './terminalHttp';
import { PeerBridgeConnection, type PeerBridgeRegistry } from './peerBridgeSocket';
import { peerAudience, isPeerFrameAllowed, isPeerProcedureAllowed, isWebProcedureAllowed, projectPeerBusEvent, type PeerAudience } from '../../services/connections/audience';
import { AdmissionError } from '../../services/connections/admission';
import { assertPeerPersonaHomeWorkspaceRegistered } from '../../services/connections/peerWorkspace';
import { webPrincipal } from '../../services/webAccess';
import { RemoteConnectionsChanged } from '../../services/connections/events';
import { BROKER_WS_BUFFER_BYTES, BROKER_WS_MESSAGE_BYTES, BROKER_WS_VIEW_BUFFER_BYTES } from '../../services/connections/manager';
import { okEnvelope } from '@kiki/protocol';
import { selectWsBearerProtocol } from '../ws/bearerProtocol';
import { registerSessionViewHttp, SessionViewHttpConnection, type SessionViewHttpOptions } from './sessionViewHttp';

export const KLIENT_CALL_PATH = '/api/klient/call';
export const KLIENT_BATCH_PATH = '/api/klient/batch';
export const KLIENT_EVENTS_PATH = '/api/klient/events';
export const KLIENT_HTTP_MAX_PAYLOAD_BYTES = 8 << 20;
export const KLIENT_CALL_BODY_LIMIT_BYTES = HTTP_REQUEST_BODY_LIMIT_BYTES;
export const KLIENT_WS_HEARTBEAT_INTERVAL_MS = 10_000;
export const KLIENT_WS_SILENCE_TIMEOUT_MS = 90_000;
export { DEFAULT_KLIENT_BATCH_MAX, resolveKlientBatchMax };

export interface RegisterKlientHttpOptions extends SessionViewHttpOptions {
  readonly maxPayloadBytes?: number;
  readonly enableTerminals?: boolean;
  readonly terminalTransportAllowed?: (request: IncomingMessage) => boolean;
  readonly peerBridgeRegistry?: PeerBridgeRegistry;
  readonly heartbeatIntervalMs?: number;
  readonly silenceTimeoutMs?: number;
  /** Override `KIKI_KLIENT_BATCH_MAX` for `POST /api/klient/batch`. Defaults to `32`. */
  readonly maxBatchSize?: number;
  /** Optional environment bag used for compression, batch, and PeerBridge limits. */
  readonly env?: NodeJS.ProcessEnv;
}

interface KlientFailureTarget {
  readonly scope?: string;
  readonly service?: string;
  readonly method?: string;
  readonly event?: string;
}

function frameTarget(frame: KlientFrame): KlientFailureTarget {
  const text = (value: unknown): string | undefined => typeof value === 'string' && value.length <= 256 ? value : undefined;
  return { scope: text(frame.scope), service: text(frame.service), method: text(frame.method), event: text(frame.event) };
}

function failureIdentity(error: unknown): { readonly name?: string; readonly code?: string; readonly message?: string } {
  if (error === null || typeof error !== 'object') return {};
  const record = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof record.name === 'string' ? record.name : undefined;
  const code = typeof record.code === 'string' ? record.code : undefined;
  const message = (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError) && typeof record.message === 'string'
    ? record.message.replace(/\s+/g, ' ').trim().slice(0, 256)
    : undefined;
  return { name, code, message };
}

interface ActiveStream {
  readonly iterator: AsyncIterator<unknown>;
  readonly signal: AbortSignal;
  cancel(): void;
}

async function assertPeerInteractionProcedureAllowed(
  scope: Scope,
  procedure: { readonly scope: string; readonly sessionId?: string; readonly service: string; readonly method: string },
  params: readonly unknown[],
): Promise<void> {
  if (procedure.scope === 'core' && procedure.service === 'botService' && procedure.method === 'ensureHomeSession') {
    const personaId = typeof params[0] === 'string' ? params[0] : undefined;
    if (personaId !== undefined) {
      try {
        await assertPeerPersonaHomeWorkspaceRegistered(scope, personaId);
      } catch (error) {
        if (error instanceof AdmissionError) throw new RPCError(40301, error.reason);
        throw error;
      }
    }
    return;
  }
  if (procedure.scope !== 'session' || typeof procedure.sessionId !== 'string') return;
  if (procedure.service === 'sessionInteractionService' && procedure.method === 'respond') {
    const interactionId = typeof params[0] === 'string' ? params[0] : undefined;
    const live = getLiveSessionById(scope.accessor, procedure.sessionId);
    const pending = interactionId === undefined || live === undefined
      ? undefined
      : live.accessor.get(ISessionInteractionService).listPending().find((item) => item.id === interactionId);
    if (pending === undefined || pending.kind !== 'question') {
      throw new RPCError(40301, 'local_owner_required');
    }
    return;
  }
  if (procedure.service === 'sessionApprovalService' && procedure.method === 'decide') {
    const approvalId = typeof params[0] === 'string' ? params[0] : undefined;
    const live = getLiveSessionById(scope.accessor, procedure.sessionId);
    const pending = approvalId === undefined || live === undefined
      ? undefined
      : live.accessor.get(ISessionApprovalService).listPending().find((item) => item.id === approvalId);
    if (pending !== undefined && pending.requireHumanInteraction === true) {
      throw new RPCError(40301, 'local_owner_required');
    }
  }
}

export function registerKlientHttp(
  app: FastifyInstance,
  scope: Scope,
  opts: RegisterKlientHttpOptions = {},
): WebSocketServer & { readonly peerServer: WebSocketServer; activeLocalCount(): number } {
  const dispatcher = createKlientDispatcher(scope);
  registerSessionViewHttp(app, scope, opts);

  app.post(KLIENT_CALL_PATH, { bodyLimit: KLIENT_CALL_BODY_LIMIT_BYTES }, async (req, reply) => {
    const controller = new AbortController();
    const abort = (): void => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    reply.raw.once('close', abort);
    let target: KlientFailureTarget | undefined;
    try {
      const { procedure, params } = parseKlientCallRequest(req.body);
      target = { scope: procedure.scope, service: procedure.service, method: procedure.method };
      const peer = peerAudience(req);
      if ((peer !== undefined && !isPeerProcedureAllowed(procedure, peer.meshCapabilities)) || (webPrincipal(req) !== undefined && !isWebProcedureAllowed(procedure))) throw new RPCError(40301, 'local_owner_required');
      if (peer !== undefined) await assertPeerInteractionProcedureAllowed(scope, procedure, params);
      const data = await dispatcher.call(
        scopeRefFromProcedure(procedure),
        procedure.service,
        procedure.method,
        params,
        { signal: controller.signal },
      );
      return await reply.send(okEnvelope(data, req.id));
    } catch (error) {
      if (controller.signal.aborted && (reply.raw.destroyed || reply.raw.writableEnded)) return;
      if (!(error instanceof RPCError) && !controller.signal.aborted) {
        req.log.error({ request_id: req.id, event_type: 'klient_call_failed', ...target, error: failureIdentity(error) }, 'klient http call failed');
      }
      if (reply.raw.destroyed || reply.raw.writableEnded || reply.sent) return;
      return await reply.send(errorEnvelope(error, req.id));
    } finally {
      reply.raw.off('close', abort);
    }
  });

  const env = opts.env ?? process.env;
  const maxBatchSize = resolveKlientBatchMax(opts.maxBatchSize, env);
  const perMessageDeflate = resolveWsPerMessageDeflate({ env });

  app.post(KLIENT_BATCH_PATH, { bodyLimit: KLIENT_CALL_BODY_LIMIT_BYTES }, async (req, reply) => {
    let items: ReturnType<typeof parseKlientBatchEnvelope>;
    try {
      items = parseKlientBatchEnvelope(req.body, maxBatchSize);
    } catch (error) {
      return reply.send(errorEnvelope(error, req.id));
    }

    const controller = new AbortController();
    const stream = new PassThrough();
    stream.on('error', () => {});
    const abort = (): void => {
      if (!reply.raw.writableEnded) {
        controller.abort();
        if (!stream.destroyed) stream.destroy();
      }
    };
    reply.raw.once('close', abort);
    if (reply.raw.destroyed || reply.raw.writableEnded) {
      controller.abort();
      reply.raw.off('close', abort);
      return;
    }

    reply.raw.socket?.setNoDelay(true);
    reply.type('application/x-ndjson; charset=utf-8');
    reply.header('cache-control', 'no-cache');
    reply.header('x-accel-buffering', 'no');

    const isPeer = peerAudience(req) !== undefined;
    const isWeb = webPrincipal(req) !== undefined;

    const writeLine = (id: string, envelope: unknown): void => {
      if (controller.signal.aborted || stream.destroyed || stream.writableEnded || reply.raw.destroyed) return;
      stream.write(`${JSON.stringify({ id, envelope })}\n`);
    };

    const tasks = items.map(async (item) => {
      let target: KlientFailureTarget | undefined;
      try {
        const { procedure, params } = parseKlientCallRequest(item.raw);
        target = { scope: procedure.scope, service: procedure.service, method: procedure.method };
        if ((isPeer && !isPeerProcedureAllowed(procedure, peerAudience(req)?.meshCapabilities)) || (isWeb && !isWebProcedureAllowed(procedure))) {
          throw new RPCError(40301, 'local_owner_required');
        }
        if (isPeer) await assertPeerInteractionProcedureAllowed(scope, procedure, params);
        const data = await dispatcher.call(
          scopeRefFromProcedure(procedure),
          procedure.service,
          procedure.method,
          params,
          { signal: controller.signal },
        );
        writeLine(item.id, okEnvelope(data, req.id));
      } catch (error) {
        if (controller.signal.aborted && (reply.raw.destroyed || reply.raw.writableEnded)) return;
        if (!(error instanceof RPCError) && !controller.signal.aborted) {
          req.log.error(
            { request_id: req.id, event_type: 'klient_call_failed', ...target, error: failureIdentity(error) },
            'klient http batch call failed',
          );
        }
        writeLine(item.id, errorEnvelope(error, req.id));
      }
    });

    void Promise.allSettled(tasks).finally(() => {
      reply.raw.off('close', abort);
      if (!stream.destroyed && !stream.writableEnded) stream.end();
    });

    return reply.send(stream);
  });

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: selectWsBearerProtocol,
    maxPayload: opts.maxPayloadBytes ?? KLIENT_HTTP_MAX_PAYLOAD_BYTES,
    perMessageDeflate,
  });
  const peerServer = new WebSocketServer({
    noServer: true,
    handleProtocols: selectWsBearerProtocol,
    maxPayload: BROKER_WS_MESSAGE_BYTES,
    perMessageDeflate,
  });
  const connections = new Set<KlientHttpConnection>();
  const localConnections = new Set<KlientHttpConnection>();
  for (const server of [wss, peerServer]) server.on('connection', (socket, request) => {
    const connection = new KlientHttpConnection(socket, dispatcher, app, opts, scope, peerAudience(request), webPrincipal(request) !== undefined,
      opts.terminalTransportAllowed?.(request) !== false);
    connections.add(connection);
    if (server === wss) localConnections.add(connection);
    const dispose = (): void => {
      connection.dispose();
      connections.delete(connection);
      localConnections.delete(connection);
    };
    socket.on('close', dispose);
    socket.on('error', dispose);
  });
  app.addHook('preClose', () => {
    for (const connection of connections) connection.dispose();
    connections.clear();
    localConnections.clear();
    for (const server of [wss, peerServer]) { for (const socket of server.clients) socket.terminate(); server.close(); }
  });
  const activeLocalCount = (): number => {
    let count = 0;
    for (const connection of localConnections) {
      if (connection.isOpen()) count += 1;
    }
    return count;
  };
  return Object.assign(wss, { peerServer, activeLocalCount });
}

class KlientHttpConnection {
  private readonly subscriptions = new Map<string, IDisposable>();
  private readonly streams = new Map<string, ActiveStream>();
  private readonly sessionViews: SessionViewHttpConnection;
  private readonly terminals: TerminalHttpConnection;
  private readonly peerBridge: PeerBridgeConnection;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private lastInboundAt = Date.now();
  private closed = false;

  constructor(
    private readonly socket: WebSocket,
    private readonly dispatcher: KlientDispatcher,
    private readonly app: Pick<FastifyInstance, 'log'>,
    opts: RegisterKlientHttpOptions,
    scope: Scope,
    private readonly peer: PeerAudience | undefined,
    private readonly browser: boolean,
    terminalTransportAllowed: boolean,
  ) {
    this.terminals = new TerminalHttpConnection(scope, opts.enableTerminals === true && terminalTransportAllowed && (peer === undefined || peer.meshCapabilities?.includes('execute') === true), (frame) => this.send(frame), peer?.signal);
    this.sessionViews = new SessionViewHttpConnection(opts.sessionViewBroadcaster,
      (frame) => this.send(frame), (id, error) => this.sendError('view_error', id, error),
      { core: scope, service: opts.sessionViewTranscriptService, logger: app.log });
    this.peerBridge = new PeerBridgeConnection(
      peer?.grantId,
      opts.peerBridgeRegistry,
      (frame) => this.sendChecked(frame),
      {
        env: opts.env,
        isAlive: () => !this.closed && this.socket.readyState === this.socket.OPEN,
        onAttached: (maxPayloadBytes) => {
          const receiver = (this.socket as unknown as { _receiver?: { _maxPayload?: number } })._receiver;
          if (receiver !== undefined) receiver._maxPayload = maxPayloadBytes;
        },
      },
    );
    const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? KLIENT_WS_HEARTBEAT_INTERVAL_MS;
    const silenceTimeoutMs = opts.silenceTimeoutMs ?? KLIENT_WS_SILENCE_TIMEOUT_MS;
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastInboundAt > silenceTimeoutMs) { socket.terminate(); this.dispose(); return; }
      this.send({ type: 'ping', data: { nonce: String(Date.now()), heartbeatMs: heartbeatIntervalMs } });
      if (socket.readyState === socket.OPEN) {
        try { socket.ping(undefined, undefined, () => {}); } catch { }
      }
    }, heartbeatIntervalMs);
    socket.on('pong', () => {
      if (!this.closed) this.lastInboundAt = Date.now();
    });
    socket.on('message', (data) => {
      this.onMessage(data);
    });
  }

  private onMessage(data: RawData): void {
    if (this.closed) return;
    this.lastInboundAt = Date.now();
    const frame = decodeJsonFrame(rawDataToString(data));
    if (frame === undefined) return;
    if ((this.peer !== undefined && !isPeerFrameAllowed(frame, this.peer.meshCapabilities)) || (this.browser && typeof frame.service === 'string' && !isWebProcedureAllowed({ service: frame.service, method: typeof frame.method === 'string' ? frame.method : '' }))) { this.socket.close(1008, 'local_owner_required'); this.dispose(); return; }
    if (this.sessionViews.receive(frame) || this.terminals.receive(frame) || this.peerBridge.receive(frame)) return;
    const id = typeof frame.id === 'string' ? frame.id : '';
    switch (frame.type) {
      case 'ping':
        this.send({ type: 'pong', data: { nonce: (frame.data as { nonce?: unknown } | undefined)?.nonce } });
        return;
      case 'pong':
        return;
      case 'subscribe':
        this.subscribe(id, frame);
        return;
      case 'unsubscribe':
        this.unsubscribe(id);
        return;
      case 'stream':
        this.stream(id, frame);
        return;
      case 'stream_cancel':
        this.cancelStream(id);
        return;
      default:
        return;
    }
  }

  private subscribe(id: string, frame: KlientFrame): void {
    if (id.length === 0) return;
    if (this.subscriptions.has(id) || this.streams.has(id)) {
      this.sendError('error', id, new RPCError(40001, `id already in use: ${id}`));
      return;
    }
    try {
      const scope = scopeFromFrame(frame);
      const source = eventSourceFromTarget(frame);
      let subscription: IDisposable;
      subscription = this.dispatcher.listen(
        scope,
        source,
        (data) => {
          if (this.peer && source.kind === 'stream' && source.name === 'events') {
            const projected = projectPeerBusEvent(frame.scope, data);
            if (projected !== undefined) this.send({ type: 'event', id, data: projected });
            return;
          }
          if (this.browser && source.kind === 'stream' && source.name === 'events' &&
            (data as { type?: string } | null)?.type === RemoteConnectionsChanged.type) return;
          this.send({ type: 'event', id, data });
        },
        (error) => {
          if (this.subscriptions.get(id) !== subscription) return;
          this.subscriptions.delete(id);
          subscription.dispose();
          this.sendError('error', id, error, frameTarget(frame));
        },
        () => {
          if (this.subscriptions.get(id) === subscription) this.send({ type: 'subscribed', id });
        },
      );
      this.subscriptions.set(id, subscription);
    } catch (error) {
      this.sendError('error', id, error, frameTarget(frame));
    }
  }

  private unsubscribe(id: string): void {
    const subscription = this.subscriptions.get(id);
    if (subscription === undefined) return;
    this.subscriptions.delete(id);
    subscription.dispose();
  }

  private stream(id: string, frame: KlientFrame): void {
    if (id.length === 0) return;
    if (this.subscriptions.has(id) || this.streams.has(id)) {
      this.sendError('stream_error', id, new RPCError(40001, `id already in use: ${id}`));
      return;
    }
    if (typeof frame.service !== 'string' || typeof frame.method !== 'string') {
      this.sendError('stream_error', id, new RPCError(40001, 'invalid stream procedure'));
      return;
    }
    let scope: ScopeRef;
    let iterator: AsyncIterator<unknown>;
    try {
      scope = scopeFromFrame(frame);
      const args = Array.isArray(frame.arg) ? frame.arg : frame.arg === undefined ? [] : [frame.arg];
      const iterable = this.dispatcher.stream(scope, frame.service, frame.method, args);
      iterator = iterable[Symbol.asyncIterator]();
    } catch (error) {
      this.sendError('stream_error', id, error, frameTarget(frame));
      return;
    }
    const controller = new AbortController();
    const active: ActiveStream = {
      iterator,
      signal: controller.signal,
      cancel: () => {
        if (controller.signal.aborted) return;
        controller.abort();
        try {
          const returned = iterator.return?.();
          if (returned !== undefined) {
            void Promise.resolve(returned).catch(() => {
              this.app.log.warn({ request_id: id, event_type: 'stream_cancel_failed' }, 'klient stream cancellation failed');
            });
          }
        } catch {
          this.app.log.warn({ request_id: id, event_type: 'stream_cancel_failed' }, 'klient stream cancellation failed');
        }
      },
    };
    this.streams.set(id, active);
    void (async () => {
      try {
        while (!active.signal.aborted && !this.closed) {
          const result = await iterator.next();
          if (active.signal.aborted || this.closed) return;
          if (result.done) {
            this.send({ type: 'stream_end', id });
            return;
          }
          this.send({ type: 'stream_data', id, data: result.value });
        }
      } catch (error) {
        if (!active.signal.aborted && !this.closed) {
          this.sendError('stream_error', id, error, frameTarget(frame));
        }
      } finally {
        if (this.streams.get(id) === active) this.streams.delete(id);
      }
    })();
  }

  private cancelStream(id: string): void {
    const active = this.streams.get(id);
    if (active === undefined) return;
    this.streams.delete(id);
    active.cancel();
  }

  private sendError(type: 'error' | 'stream_error' | 'view_error', id: string, error: unknown, target?: KlientFailureTarget): void {
    if (!(error instanceof RPCError)) {
      this.app.log.error({ request_id: id, event_type: type, ...target, error: failureIdentity(error) }, 'klient websocket operation failed');
    }
    const payload = errorPayload(error);
    this.send({ type, id, ...payload });
  }

  private send(frame: KlientFrame): void {
    void this.sendChecked(frame);
  }

  private sendChecked(frame: KlientFrame): boolean {
    if (this.closed || this.socket.readyState !== this.socket.OPEN) return false;
    try {
      const encoded = encodeJsonFrame(frame);
      const size = Buffer.byteLength(encoded);
      const operation = frame.type === 'bridge_request' ? (frame.data as { operation?: string } | undefined)?.operation : undefined;
      const maxBridgeFrame = operation === 'tools_call' ? 5 * 1024 * 1024 : operation === 'create' || operation === 'send' ? 1024 * 1024 : 0;
      const bufferLimit = maxBridgeFrame > 0 ? BROKER_WS_BUFFER_BYTES + Math.min(size, maxBridgeFrame) : BROKER_WS_BUFFER_BYTES;
      const slowConsumer = frame.type === 'view_signal'
        ? this.socket.bufferedAmount > BROKER_WS_VIEW_BUFFER_BYTES
        : this.socket.bufferedAmount + size > bufferLimit;
      if (this.peer && slowConsumer) { this.socket.close(4008, 'slow consumer; reload current window'); this.dispose(); return false; }
      this.socket.send(encoded);
      return true;
    } catch {
      return false;
    }
  }

  isOpen(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const subscription of this.subscriptions.values()) subscription.dispose();
    this.subscriptions.clear();
    for (const active of this.streams.values()) active.cancel();
    this.streams.clear();
    this.sessionViews.dispose();
    this.terminals.dispose();
    this.peerBridge.dispose();
    clearInterval(this.heartbeat);
  }
}

function scopeFromFrame(frame: KlientFrame): ScopeRef {
  if (!isTransportScope(frame.scope)) {
    throw new RPCError(40001, 'invalid klient scope');
  }
  if (frame.scope === 'workspace') {
    if (typeof frame.workspaceId !== 'string' || frame.workspaceId.length === 0) {
      throw new RPCError(40001, 'workspace scope requires workspaceId');
    }
    return { workspaceId: frame.workspaceId };
  }
  if (frame.scope === 'session') {
    if (typeof frame.sessionId !== 'string' || frame.sessionId.length === 0) {
      throw new RPCError(40001, 'session scope requires sessionId');
    }
    return { sessionId: frame.sessionId };
  }
  if (frame.scope === 'agent') {
    if (typeof frame.sessionId !== 'string' || frame.sessionId.length === 0) {
      throw new RPCError(40001, 'agent scope requires sessionId');
    }
    if (typeof frame.agentId !== 'string' || frame.agentId.length === 0) {
      throw new RPCError(40001, 'agent scope requires agentId');
    }
    return { sessionId: frame.sessionId, agentId: frame.agentId };
  }
  return {};
}

function errorEnvelope(error: unknown, requestId: string): Record<string, unknown> {
  return { ...errorPayload(error), data: null, request_id: requestId };
}

function errorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof RPCError) {
    return {
      code: error.code,
      msg: error.message,
      details: error.details,
      reason: error.reason,
    };
  }
  return {
    code: 50001,
    msg: error instanceof Error ? error.message : String(error),
  };
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}
