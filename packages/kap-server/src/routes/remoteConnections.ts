import { Readable } from 'node:stream';
import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import type { IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';
import { MEDIA_PREVIEW_MAX_BYTES, bridgeOperationsSchema, pluginPanelDocumentSchema, connectionAddInputSchema, connectionBrokerInputSchema, connectionClaimInputSchema, connectionIdentitySchema, connectionInviteInputSchema, connectionPairInputSchema, connectionPolicyPatchInputSchema, connectionProvisionInputSchema, connectionTrustUpdateInputSchema, isLoopbackHost, meshCapabilitySchema, p2pSignalInputSchema, pairClaimInputSchema, pairCodeCreateInputSchema, peerTrustTierSchema, relayNodeCreateInputSchema, relayNodePatchInputSchema, relayPolicyPatchInputSchema, relayProbeInputSchema, relaySubscriptionCreateInputSchema, sshConnectionConnectInputSchema, sshConnectionRegisterInputSchema, sshRemoteExecuteSchema, sshRemoteProfileSchema, bridgeGrantSchema, type BridgeOperation } from '@kiki/protocol';
import type { SshRemoteConnector } from '../services/sshRemote/connector';
import type { RelayTunnelService } from '../services/relayTunnel/relayTunnelService';
import type { P2pCoordinator } from '../services/p2p/coordinator';
import { readBoundedJsonBody, SESSION_READ_BODY_BYTES } from '@kiki/klient/transports/http/bounded-body';
import { decodeJsonFrame, parseKlientBatchEnvelope, parseKlientCallRequest, resolveKlientBatchMax } from '@kiki/klient/host';
import { RPCError } from '@kiki/klient';
import type { MetaResponse } from '@kiki/protocol';
import { okEnvelope, errEnvelope } from '../envelope';
import { AdmissionError, ConnectionAdmission, sameIdentity } from '../services/connections/admission';
import { isPeerFrameAllowed, isPeerProcedureAllowed, peerAudience, TERMINAL_CONNECTION_OPERATIONS } from '../services/connections/audience';
import { BROKER_BODY_BYTES, BROKER_FS_READ_BODY_BYTES, BROKER_WS_BUFFER_BYTES, BROKER_WS_MESSAGE_BYTES, RemoteConnectionManager, type SshPairBridge } from '../services/connections/manager';
import { currentSpacePlatform, directEndpoints, machineLabel, pairOutbound, PairingRateLimit, type PairingHooks } from '../services/connections/pairing';
import { webPrincipal, type WebAccess } from '../services/webAccess';
import { pooledPinnedAgent, requirePinnedTls } from '../services/connections/peerTls';
import { resolveWsPerMessageDeflate } from '../middleware/wireCompression';
import type { MintPluginPanelDocument } from './pluginPanelDocuments';

export const CONNECTION_BROKER_WS = /^\/api\/remote-connections\/([0-9a-f-]{36})\/events(?:\?.*)?$/;

/** Optional timeout and heartbeat overrides for broker transport connections. */
export interface RemoteConnectionBrokerOptions {
  readonly handshakeTimeoutMs?: number;
  readonly pingIntervalMs?: number;
  readonly staleTimeoutMs?: number;
  readonly downloadStallTimeoutMs?: number;
}

/** Effective broker transport timeouts after applying options, environment and observed RTT defaults. */
export interface BrokerTransportTimeouts {
  readonly lowLatency: boolean;
  readonly handshakeTimeoutMs: number;
  readonly pingIntervalMs: number;
  readonly staleTimeoutMs: number;
  readonly downloadStallTimeoutMs: number;
}

const DEFAULT_BROKER_HANDSHAKE_TIMEOUT_MS = 10_000;
const MIN_LOW_LATENCY_HANDSHAKE_TIMEOUT_MS = 3_000;
const MAX_LOW_LATENCY_HANDSHAKE_TIMEOUT_MS = 8_000;
const LOW_LATENCY_RTT_MS = 250;
const LOW_LATENCY_HANDSHAKE_RTT_MULTIPLIER = 15;
const DEFAULT_BROKER_PING_INTERVAL_MS = 15_000;
const DEFAULT_LOW_LATENCY_PING_INTERVAL_MS = 10_000;
const DEFAULT_BROKER_STALE_TIMEOUT_MS = 25_000;
const DEFAULT_LOW_LATENCY_STALE_TIMEOUT_MS = 18_000;
const STALE_TIMEOUT_SLACK_MS = 5_000;
const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 30_000;
const BROKER_HANDSHAKE_TIMEOUT_ENV = 'KIKI_REMOTE_WS_HANDSHAKE_TIMEOUT_MS';
const BROKER_PING_INTERVAL_ENV = 'KIKI_REMOTE_WS_PING_INTERVAL_MS';
const BROKER_STALE_TIMEOUT_ENV = 'KIKI_REMOTE_WS_STALE_TIMEOUT_MS';
const BROKER_DOWNLOAD_STALL_TIMEOUT_ENV = 'KIKI_REMOTE_DOWNLOAD_STALL_TIMEOUT_MS';

function nonNegativeFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function parseNonNegativeEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  return nonNegativeFiniteNumber(Number(raw));
}

/** Resolves broker transport timeouts from explicit options, environment overrides and observed connection RTT. */
export function resolveBrokerTransportTimeouts(input: {
  readonly rttMs?: number;
  readonly options?: RemoteConnectionBrokerOptions;
  readonly env?: Readonly<Record<string, string | undefined>>;
} = {}): BrokerTransportTimeouts {
  const rttMs = input.rttMs;
  const validRttMs = typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs > 0 ? rttMs : undefined;
  const lowLatency = validRttMs !== undefined && validRttMs < LOW_LATENCY_RTT_MS;
  const env = input.env ?? process.env;
  const options = input.options;
  const handshakeDefault = lowLatency && validRttMs !== undefined
    ? Math.min(MAX_LOW_LATENCY_HANDSHAKE_TIMEOUT_MS, Math.max(MIN_LOW_LATENCY_HANDSHAKE_TIMEOUT_MS, Math.round(validRttMs * LOW_LATENCY_HANDSHAKE_RTT_MULTIPLIER)))
    : DEFAULT_BROKER_HANDSHAKE_TIMEOUT_MS;
  const handshakeTimeoutMs = nonNegativeFiniteNumber(options?.handshakeTimeoutMs)
    ?? parseNonNegativeEnv(env[BROKER_HANDSHAKE_TIMEOUT_ENV])
    ?? handshakeDefault;
  const pingIntervalMs = nonNegativeFiniteNumber(options?.pingIntervalMs)
    ?? parseNonNegativeEnv(env[BROKER_PING_INTERVAL_ENV])
    ?? (lowLatency ? DEFAULT_LOW_LATENCY_PING_INTERVAL_MS : DEFAULT_BROKER_PING_INTERVAL_MS);
  const staleBaseMs = lowLatency ? DEFAULT_LOW_LATENCY_STALE_TIMEOUT_MS : DEFAULT_BROKER_STALE_TIMEOUT_MS;
  const staleDefaultMs = Math.max(pingIntervalMs + STALE_TIMEOUT_SLACK_MS, staleBaseMs);
  const rawStaleTimeoutMs = nonNegativeFiniteNumber(options?.staleTimeoutMs)
    ?? parseNonNegativeEnv(env[BROKER_STALE_TIMEOUT_ENV])
    ?? staleDefaultMs;
  const staleTimeoutMs = rawStaleTimeoutMs === 0 ? 0 : pingIntervalMs > 0 ? Math.max(rawStaleTimeoutMs, pingIntervalMs) : rawStaleTimeoutMs;
  const downloadStallTimeoutMs = nonNegativeFiniteNumber(options?.downloadStallTimeoutMs)
    ?? parseNonNegativeEnv(env[BROKER_DOWNLOAD_STALL_TIMEOUT_ENV])
    ?? DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS;
  return { lowLatency, handshakeTimeoutMs, pingIntervalMs, staleTimeoutMs, downloadStallTimeoutMs };
}

function isBrokerTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError') return true;
  if (error.name === 'AbortError' && /timeout/i.test(error.message)) return true;
  const code = (error as NodeJS.ErrnoException).code ?? (error.cause instanceof Error ? (error.cause as NodeJS.ErrnoException).code : undefined);
  return code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT';
}

function isBrokerTransportError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof AdmissionError) return false;
  if (error.cause instanceof Error && /redirect/i.test(error.cause.message)) return false;
  const code = (error as NodeJS.ErrnoException).code ?? (error.cause instanceof Error ? (error.cause as NodeJS.ErrnoException).code : undefined);
  if (code !== undefined && [
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ECONNRESET',
    'EPIPE',
    'ECONNABORTED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ERR_SOCKET_CLOSED',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
  ].includes(code)) {
    return true;
  }
  return /socket hang up|TLS handshake|network socket disconnected|other side closed|fetch failed/i.test(error.message);
}

function mapBrokerError(error: unknown, reason: unknown): AdmissionError | undefined {
  if (reason instanceof AdmissionError) return reason;
  if (error instanceof AdmissionError) return error;
  if (isBrokerTimeoutError(error)) return new AdmissionError(504, 'connection_timeout');
  if (isBrokerTransportError(error)) return new AdmissionError(502, 'connection_unreachable');
  return undefined;
}
function isWebSharedRecord(record: { id: string; enabled: boolean; state: string; purposes: readonly string[] }, web: WebAccess | undefined): boolean {
  return web !== undefined && web.isConnectionShared(record.id) && record.enabled && !['disabled', 'authentication_required', 'identity_changed'].includes(record.state) && record.purposes.includes('gui');
}
function attachWebSharedConnection(request: object, id: string, manager: RemoteConnectionManager, web: WebAccess | undefined, close: () => void): () => void {
  if (webPrincipal(request) === undefined) return () => {};
  let record: ReturnType<RemoteConnectionManager['get']>;
  try { record = manager.get(id); } catch { throw new AdmissionError(403, 'connection_not_shared'); }
  if (!isWebSharedRecord(record, web)) throw new AdmissionError(403, 'connection_not_shared');
  return web!.attachConnection(id, close);
}
export function registerRemoteConnectionRoutes(app: FastifyInstance, admission: ConnectionAdmission, manager: RemoteConnectionManager, serverId: string, getOwnerToken: () => string, ssh?: SshRemoteConnector, hooks: { current?: PairingHooks } = {}, web?: WebAccess, tlsFingerprint: () => string | undefined = () => undefined, mintPanelDocument?: MintPluginPanelDocument, x25519Recipient: () => string | undefined = () => undefined, peerRequests?: WeakSet<IncomingMessage>, relayTunnel?: RelayTunnelService, p2pCoordinator?: P2pCoordinator, options?: RemoteConnectionBrokerOptions): WebSocketServer {
  const pairingLimit = new PairingRateLimit();
  const requireLocalOwner = (req: object): void => {
    if (webPrincipal(req) !== undefined || peerAudience(req) !== undefined) {
      throw new AdmissionError(403, 'local_owner_required');
    }
  };
  const respond = async <T>(requestId: string, reply: { code(status: number): unknown; send(value: unknown): unknown }, work: () => Promise<T>) => {
    try { return reply.send(okEnvelope(await work(), requestId)); }
    catch (error) { if (!(error instanceof AdmissionError)) throw error; reply.code(error.status); return reply.send(errEnvelope(40101, error.reason, requestId)); }
  };
  app.get('/api/remote-connections/handshake', async (req, reply) => {
    const recipient = x25519Recipient();
    const isAuthenticated = reply.getHeader('x-kiki-handshake-status') === 'approved' || req.headers.authorization !== undefined;
    let advertisedDirect: string[] | undefined;
    let advertisedRelay: string[] | undefined;
    if (isAuthenticated && hooks.current !== undefined) {
      const extras = await hooks.current.endpoints().catch(() => []);
      const ranked = directEndpoints({ host: req.socket.localAddress ?? '127.0.0.1', port: req.socket.localPort ?? 0 }, extras);
      if (ranked.length > 0) advertisedDirect = ranked;
      const grantId = typeof req.headers['x-kiki-handshake-grant'] === 'string' ? req.headers['x-kiki-handshake-grant'] : undefined;
      if (grantId !== undefined) {
        const relays = hooks.current.relayGrantEndpoints?.(grantId);
        if (relays !== undefined && relays.length > 0) advertisedRelay = [...relays];
      }
    }
    return reply.send(okEnvelope({
      identity: admission.identity,
      ...(req.headers.authorization === undefined ? {} : { targetLabel: machineLabel() }),
      serverId,
      inboundEnabled: admission.status().enabled,
      tlsFingerprint: tlsFingerprint(),
      platform: currentSpacePlatform(),
      capabilities: tlsFingerprint() === undefined
        ? ['handshake-mutual-proof-v1']
        : p2pCoordinator?.isHelperAvailable() === true
          ? ['tls-spki-pin-v1', 'handshake-mutual-proof-v1', 'p2p-ice-v1']
          : ['tls-spki-pin-v1', 'handshake-mutual-proof-v1'],
      ...(recipient === undefined ? {} : { x25519Recipient: recipient }),
      ...(isAuthenticated ? { bootEpoch: serverId } : {}),
      ...(advertisedDirect === undefined ? {} : { directEndpoints: advertisedDirect }),
      ...(advertisedRelay === undefined ? {} : { relayEndpoints: advertisedRelay }),
    }, req.id));
  });
  app.post('/api/remote-connections/claim', { bodyLimit: 8192 }, async (req, reply) => respond(req.id, reply, async () => { const input = connectionClaimInputSchema.parse(req.body); return admission.claim(input.invitation, input.source); }));
  app.post('/api/remote-connections/provision', { bodyLimit: 8192 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return respond(req.id, reply, async () => {
      const input = connectionProvisionInputSchema.parse(req.body);
      if (admission.unavailableReason !== undefined) throw new AdmissionError(403, admission.unavailableReason);
      if (!sameIdentity(input.target, admission.identity) || sameIdentity(input.source, input.target)) throw new AdmissionError(409, 'identity_changed');
      if (input.enableInbound) await admission.setEnabled(true);
      const invitation = await admission.invite(input.source, input.label);
      try { return { ownerToken: getOwnerToken(), ...await admission.claim(invitation.invitation, input.source) }; }
      catch (error) { await admission.revoke(invitation.grant.id); throw error; }
    });
  });
  app.post('/api/remote-connections/inbound/pair-code', { bodyLimit: 8192 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return respond(req.id, reply, async () => {
      const created = await admission.createPairCode(pairCodeCreateInputSchema.parse(req.body ?? {}));
      const extras = hooks.current === undefined ? [] : await hooks.current.endpoints();
      const relayEndpoints = hooks.current?.relayPairingEndpoints === undefined
        ? []
        : await hooks.current.relayPairingEndpoints(created.expiresAt);
      const loopbackEndpoint = hooks.current?.loopbackEndpoint?.();
      return {
        code: created.code,
        expiresAt: created.expiresAt,
        target: admission.identity,
        tlsFingerprint: tlsFingerprint(),
        suggestedEndpoints: directEndpoints({ host: req.socket.localAddress ?? '127.0.0.1', port: req.socket.localPort ?? 0 }, extras),
        ...(relayEndpoints.length > 0 ? { relayEndpoints: [...relayEndpoints] } : {}),
        ...(loopbackEndpoint === undefined ? {} : { loopbackEndpoint }),
        bridgeOperations: created.bridgeOperations,
        trustTier: created.trustTier,
        meshCapabilities: created.meshCapabilities,
      };
    });
  });
  app.post('/api/remote-connections/pair/claim', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return respond(req.id, reply, async () => {
      const rateKey =
        peerRequests?.has(req.raw) && isLoopbackHost(req.ip)
          ? `relay:${req.socket.remoteAddress ?? req.ip}:${req.socket.remotePort ?? 0}`
          : req.ip;
      if (!pairingLimit.allow(rateKey)) throw new AdmissionError(429, 'pairing_rate_limited');
      const input = pairClaimInputSchema.parse(req.body);
      const claimed = await admission.claimPair(input.code, input.source, input.sourceLabel, input.requestBridge);
      try {
        const bridge = claimed.allowBridge && hooks.current !== undefined
          ? await hooks.current.issueBridges({ grantId: claimed.grantId, source: input.source, sourceLabel: input.sourceLabel, sourceWorkspaces: input.sourceWorkspaces ?? [], approvedOperations: claimed.bridgeOperations, requestedOperations: input.bridgeOperations })
          : [];
        const revokedBridgeIds = req.headers['x-kiki-pairing-rotation'] === '1' ? hooks.current?.revokedBridges?.(input.source) : undefined;
        const includeTrust = req.headers['x-kiki-mesh-metadata'] === '1' || input.includeTrustMetadata === true;
        const includeBridgeCeiling = req.headers['x-kiki-bridge-ceiling'] === '1';
        const wireBridge = includeBridgeCeiling
          ? bridge
          : bridge.map((bundle) => {
              if (bundle.grant.permissionCeiling === undefined) return bundle;
              const { permissionCeiling: _omitted, ...grantWithoutCeiling } = bundle.grant;
              return { ...bundle, grant: grantWithoutCeiling };
            });
        const recipient = x25519Recipient();
        const relayEndpoints = hooks.current?.relayGrantEndpoints?.(claimed.grantId);
        const result = {
          target: claimed.target,
          targetLabel: machineLabel(),
          grantId: claimed.grantId,
          revision: claimed.revision,
          peerToken: claimed.peerToken,
          revokedBridgeIds,
          ...(relayEndpoints !== undefined && relayEndpoints.length > 0 ? { relayEndpoints: [...relayEndpoints] } : {}),
          bridge: wireBridge.length > 0 ? wireBridge : undefined,
          ...(includeTrust
            ? {
                trustTier: claimed.trustTier,
                meshCapabilities: claimed.meshCapabilities,
                ...(recipient === undefined ? {} : { x25519Recipient: recipient }),
              }
            : {}),
        };
        return result;
      } catch (error) { await admission.revoke(claimed.grantId).catch(() => undefined); throw error; }
    });
  });
  app.post('/api/remote-connections/pair/cancel', { bodyLimit: 8192 }, async (req, reply) => respond(req.id, reply, async () => {
    const body = z.object({ grantId: z.string().uuid(), bridgeGrantIds: z.array(z.string().uuid()).max(64).optional() }).strict().parse(req.body);
    if (peerAudience(req)?.grantId !== body.grantId) throw new AdmissionError(403, 'connection_not_approved');
    await admission.revoke(body.grantId);
    return { revoked: true };
  }));
  app.post('/api/remote-connections/p2p/signal', { bodyLimit: 16384 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return respond(req.id, reply, async () => {
      const peer = peerAudience(req);
      if (peer === undefined) throw new AdmissionError(403, 'peer_grant_required');
      const input = p2pSignalInputSchema.parse(req.body);
      if (p2pCoordinator === undefined) {
        return { attemptId: input.attemptId, generation: input.generation, accepted: false, closed: true };
      }
      return p2pCoordinator.handleInboundSignal(peer.grantId, input);
    });
  });
  app.post('/api/remote-connections/inbound/peer-grant', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return respond(req.id, reply, async () => {
      const input = z.object({ source: connectionIdentitySchema, label: z.string().min(1).max(128), sourceWorkspaces: z.array(z.string().min(1).max(512)).optional(), requestBridge: z.boolean().optional(), bridgeOperations: bridgeOperationsSchema.optional(), trustTier: peerTrustTierSchema.optional(), meshCapabilities: z.array(meshCapabilitySchema).optional(), enableInbound: z.boolean().optional() }).strict().parse(req.body);
      if (admission.unavailableReason !== undefined) throw new AdmissionError(403, admission.unavailableReason);
      const claimed = await admission.approvePeer(input.source, input.label, input.requestBridge, input.bridgeOperations, input.trustTier, input.meshCapabilities, input.enableInbound);
      try {
        const bridge = claimed.allowBridge && hooks.current !== undefined ? await hooks.current.issueBridges({ grantId: claimed.grantId, source: input.source, sourceLabel: input.label, sourceWorkspaces: input.sourceWorkspaces ?? [], approvedOperations: claimed.bridgeOperations, requestedOperations: input.bridgeOperations }) : [];
        const relayEndpoints = hooks.current?.relayGrantEndpoints?.(claimed.grantId);
        return { peerToken: claimed.peerToken, grantId: claimed.grantId, revision: claimed.revision, target: claimed.target, targetLabel: machineLabel(), ...(relayEndpoints !== undefined && relayEndpoints.length > 0 ? { relayEndpoints: [...relayEndpoints] } : {}), ...bridge.length > 0 ? { bridge } : {} };
      } catch (error) { await admission.revoke(claimed.grantId).catch(() => undefined); throw error; }
    });
  });
  if (relayTunnel !== undefined) {
    app.get('/api/remote-connections/relays', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.status();
      });
    });
    app.post('/api/remote-connections/relays/nodes', { bodyLimit: 8192 }, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.addNode(relayNodeCreateInputSchema.parse(req.body));
      });
    });
    app.patch('/api/remote-connections/relays/nodes/:nodeId', { bodyLimit: 8192 }, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.updateNode((req.params as { nodeId: string }).nodeId, relayNodePatchInputSchema.parse(req.body));
      });
    });
    app.delete('/api/remote-connections/relays/nodes/:nodeId', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.removeNode((req.params as { nodeId: string }).nodeId);
      });
    });
    app.post('/api/remote-connections/relays/subscriptions', { bodyLimit: 8192 }, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.addSubscription(relaySubscriptionCreateInputSchema.parse(req.body));
      });
    });
    app.post('/api/remote-connections/relays/subscriptions/:subId/refresh', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.refreshSubscription((req.params as { subId: string }).subId);
      });
    });
    app.delete('/api/remote-connections/relays/subscriptions/:subId', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.removeSubscription((req.params as { subId: string }).subId);
      });
    });
    app.post('/api/remote-connections/relays/probe', { bodyLimit: 8192 }, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        const input = relayProbeInputSchema.parse(req.body);
        return relayTunnel.probeUrl(input.url);
      });
    });
    app.patch('/api/remote-connections/relays/policy', { bodyLimit: 8192 }, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.updatePolicy(relayPolicyPatchInputSchema.parse(req.body));
      });
    });
    app.post('/api/remote-connections/relays/reprobe', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        await relayTunnel.probeAndReconcile();
        return relayTunnel.status();
      });
    });
    app.post('/api/remote-connections/relays/nodes/:nodeId/reconnect', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return respond(req.id, reply, async () => {
        requireLocalOwner(req);
        return relayTunnel.reconnectNode((req.params as { nodeId: string }).nodeId);
      });
    });
  }
  app.post('/api/remote-connections/pair', { bodyLimit: 8192 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return respond(req.id, reply, () => pairOutbound(manager, connectionPairInputSchema.parse(req.body), hooks.current));
  });
  if (ssh !== undefined) {
    const buildSshPairBridge = async (options: { bridgeOperations?: readonly BridgeOperation[]; borrowTools?: boolean }): Promise<SshPairBridge | undefined> => {
      if (hooks.current === undefined) return undefined;
      const workspaces = await hooks.current.workspaces();
      return {
        sourceWorkspaces: workspaces,
        bridgeOperations: options.bridgeOperations,
        borrowTools: options.borrowTools,
        install: async (connectionId, bundle, connectionGrantId, borrowTools) => {
          await hooks.current?.enableThreads().catch(() => undefined);
          await hooks.current?.installBridge(connectionId, bridgeGrantSchema.parse(bundle.grant), bundle.credential, connectionGrantId, borrowTools);
        },
      };
    };
    app.get('/api/remote-connections/ssh/status', async (req, reply) => reply.send(okEnvelope(manager.list().filter((record) => record.transport?.kind === 'ssh').map((record) => ssh.status(record.id)), req.id)));
    app.post('/api/remote-connections/ssh/plan', { bodyLimit: 16384 }, async (req, reply) => {
      const controller = new AbortController(); const stop = () => controller.abort(); reply.raw.once('close', stop);
      try { return await respond(req.id, reply, () => ssh.plan(sshRemoteProfileSchema.parse(req.body), controller.signal)); }
      finally { reply.raw.off('close', stop); }
    });
    app.post('/api/remote-connections/ssh/plans/:planId/execute', { bodyLimit: 8192 }, async (req, reply) => {
      const controller = new AbortController(); const stop = () => controller.abort(); reply.raw.once('close', stop);
      try { return await respond(req.id, reply, () => ssh.execute((req.params as { planId: string }).planId, sshRemoteExecuteSchema.parse(req.body), controller.signal)); }
      finally { reply.raw.off('close', stop); }
    });
    app.post('/api/remote-connections/ssh/connect', { bodyLimit: 16384 }, async (req, reply) => {
      const controller = new AbortController(); const stop = () => controller.abort(); reply.raw.once('close', stop);
      try { return await respond(req.id, reply, async () => {
        const input = sshConnectionConnectInputSchema.parse(req.body);
        const plan = await ssh.plan(input.profile, controller.signal);
        const ready = await ssh.execute(plan.id, { ensure: plan.state !== 'attach' }, controller.signal);
        const bridge = await buildSshPairBridge({ bridgeOperations: input.bridgeOperations, borrowTools: input.borrowTools });
        return manager.registerSsh({ purpose: 'gui', planId: ready.id, label: input.label?.trim() || input.profile.label, enableInbound: true, backgroundSummary: input.backgroundSummary }, controller.signal, bridge);
      }); }
      finally { reply.raw.off('close', stop); }
    });
    app.post('/api/remote-connections/ssh/register', { bodyLimit: 8192 }, async (req, reply) => {
      const controller = new AbortController(); const stop = () => controller.abort(); reply.raw.once('close', stop);
      try { return await respond(req.id, reply, async () => {
        const input = sshConnectionRegisterInputSchema.parse(req.body);
        const borrowTools = input.purpose === 'gui' && input.borrowTools === true;
        const defaultRegisterOps: readonly BridgeOperation[] = borrowTools
          ? ['read', 'send', 'wait', 'wake', 'create', 'tools']
          : ['read', 'send', 'wait', 'wake', 'create'];
        const bridge = input.purpose === 'gui' && input.requestBridge !== false && (input.enableInbound || input.requestBridge === true)
          ? await buildSshPairBridge({ bridgeOperations: input.bridgeOperations ?? defaultRegisterOps, borrowTools })
          : undefined;
        return manager.registerSsh(input, controller.signal, bridge);
      }); }
      finally { reply.raw.off('close', stop); }
    });
  }
  app.get('/api/remote-connections/inbound', async (req, reply) => {
    const loopbackEndpoint = hooks.current?.loopbackEndpoint?.();
    return reply.send(okEnvelope({ ...admission.status(), ...(loopbackEndpoint === undefined ? {} : { loopbackEndpoint }) }, req.id));
  });
  app.put('/api/remote-connections/inbound', async (req, reply) => respond(req.id, reply, async () => {
    const enabled = (req.body as { enabled?: unknown })?.enabled;
    if (typeof enabled !== 'boolean') throw new AdmissionError(400, 'invalid_inbound_setting'); return admission.setEnabled(enabled);
  }));
  app.post('/api/remote-connections/inbound/invitations', async (req, reply) => respond(req.id, reply, async () => { const input = connectionInviteInputSchema.parse(req.body); return admission.invite(input.source, input.label, input.expiresInMs); }));
  app.post('/api/remote-connections/inbound/grants/:grantId/revoke', async (req, reply) => respond(req.id, reply, () => admission.revoke((req.params as { grantId: string }).grantId)));
  app.patch('/api/remote-connections/inbound/grants/:grantId/trust', { bodyLimit: 4096 }, async (req, reply) => respond(req.id, reply, () => {
    const input = connectionTrustUpdateInputSchema.parse(req.body);
    return admission.setTrust((req.params as { grantId: string }).grantId, input.trustTier, input.meshCapabilities);
  }));
  app.get('/api/remote-connections', async (req, reply) => {
    const records = manager.list();
    return reply.send(okEnvelope(webPrincipal(req) === undefined ? records : records.filter((record) => isWebSharedRecord(record, web)), req.id));
  });
  app.post('/api/remote-connections', { bodyLimit: 16384 }, async (req, reply) => respond(req.id, reply, () => manager.add(connectionAddInputSchema.parse(req.body))));
  app.delete('/api/remote-connections/:connectionId', async (req, reply) => respond(req.id, reply, () => manager.remove((req.params as { connectionId: string }).connectionId)));
  app.put('/api/remote-connections/:connectionId/enabled', async (req, reply) => respond(req.id, reply, async () => {
    const enabled = (req.body as { enabled?: unknown })?.enabled;
    if (typeof enabled !== 'boolean') throw new AdmissionError(400, 'invalid_connection_setting'); return manager.enable((req.params as { connectionId: string }).connectionId, enabled);
  }));
  app.post('/api/remote-connections/:connectionId/retry', async (req, reply) => respond(req.id, reply, () => manager.retry((req.params as { connectionId: string }).connectionId)));
  app.patch('/api/remote-connections/:connectionId/policy', { bodyLimit: 4096 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return respond(req.id, reply, async () => {
      requireLocalOwner(req);
      const input = connectionPolicyPatchInputSchema.parse(req.body);
      return manager.setForceRelay((req.params as { connectionId: string }).connectionId, input.forceRelay);
    });
  });
  app.post('/api/remote-connections/:connectionId/verify-fingerprint', async (req, reply) => respond(req.id, reply, () => manager.verifyFingerprint((req.params as { connectionId: string }).connectionId)));
  app.post('/api/remote-connections/:connectionId/call', { bodyLimit: BROKER_BODY_BYTES }, async (req, reply) => {
    const id = (req.params as { connectionId: string }).connectionId;
    const input = connectionBrokerInputSchema.parse(req.body);
    const browser = webPrincipal(req) !== undefined;
    if (browser && TERMINAL_CONNECTION_OPERATIONS.has(input.operation)) return reply.code(403).send(errEnvelope(40301, 'local_owner_required', req.id));
    if (['media', 'file', 'fileUpload', 'appearanceAsset', 'personaAvatar', 'mediaPreview', 'htmlPreviewResource', 'documentPreviewAsset'].includes(input.operation)) return reply.code(400).send(errEnvelope(40001, 'use_explicit_attachment_stream', req.id));
    const controller = new AbortController();
    let batchReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let batchStream: Readable | undefined;
    const stop = () => {
      if (!reply.raw.writableEnded) {
        controller.abort();
        void batchReader?.cancel().catch(() => {});
        batchStream?.destroy();
      }
    };
    let release = () => {};
    let detachWeb = () => {};
    let streaming = false;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      detachWeb();
      reply.raw.off('close', stop);
      release();
    };
    reply.raw.once('close', stop);
    try {
      detachWeb = attachWebSharedConnection(req, id, manager, web, () => {
        const err = new AdmissionError(403, 'connection_not_shared');
        controller.abort(err);
        void batchReader?.cancel(err).catch(() => {});
        batchStream?.destroy(err);
      });
      if (!manager.get(id).purposes.includes('gui')) throw new AdmissionError(403, 'gui_connection_required');
      const reading = ['snapshot', 'transcript', 'content', 'catchUp', 'transcriptPage', 'transcriptDetail', 'transcriptDetails', 'transcriptOps', 'subagents'].includes(input.operation);
      const lease = manager.lease(id, controller.signal); release = () => lease.release();
      if (input.operation === 'procedureBatch') {
        const items = parseKlientBatchEnvelope(input.body, resolveKlientBatchMax());
        const localLines: string[] = [];
        const allowedCalls: unknown[] = [];
        for (const item of items) {
          try {
            const { procedure } = parseKlientCallRequest(item.raw);
            if (!isPeerProcedureAllowed(procedure)) {
              localLines.push(`${JSON.stringify({ id: item.id, envelope: errEnvelope(40301, 'local_owner_required', req.id) })}\n`);
            } else {
              allowedCalls.push(item.raw);
            }
          } catch (itemError) {
            const code = itemError instanceof RPCError ? itemError.code : 40001;
            const message = itemError instanceof Error ? itemError.message : 'invalid klient batch call item';
            localLines.push(`${JSON.stringify({ id: item.id, envelope: errEnvelope(code, message, req.id) })}\n`);
          }
        }
        if (allowedCalls.length === 0) {
          reply.raw.socket?.setNoDelay(true);
          return await reply
            .code(200)
            .type('application/x-ndjson; charset=utf-8')
            .header('cache-control', 'no-cache')
            .header('x-accel-buffering', 'no')
            .send(localLines.join(''));
        }
        const forwardedInput = localLines.length === 0 ? input : { ...input, body: { calls: allowedCalls } };
        const response = await manager.forward(id, forwardedInput, lease.signal);
        if (response.status === 404 || response.status === 405 || response.status === 501) {
          await response.body?.cancel().catch(() => {});
          return await reply.code(response.status).send(errEnvelope(40401, 'batch_not_supported', req.id));
        }
        const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
        if (response.ok && contentType.includes('application/x-ndjson') && response.body !== null) {
          const reader = response.body.getReader();
          batchReader = reader;
          const prefixBytes = localLines.length > 0 ? Buffer.from(localLines.join(''), 'utf8') : undefined;
          const stream = Readable.from((async function* () {
            try {
              let total = 0;
              if (prefixBytes !== undefined) {
                total += prefixBytes.byteLength;
                yield prefixBytes;
              }
              for (;;) {
                const next = await reader.read();
                if (next.done) break;
                total += next.value.byteLength;
                if (total > BROKER_BODY_BYTES) throw new AdmissionError(502, 'broker_batch_response_too_large');
                yield next.value;
              }
            } finally {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
              cleanup();
            }
          })());
          batchStream = stream;
          stream.once('close', cleanup);
          streaming = true;
          reply.raw.socket?.setNoDelay(true);
          return await reply
            .code(response.status)
            .type('application/x-ndjson; charset=utf-8')
            .header('cache-control', 'no-cache')
            .header('x-accel-buffering', 'no')
            .send(stream);
        }
        const body = await readBoundedJsonBody(response, BROKER_BODY_BYTES, lease.signal);
        return await reply.code(response.status).send(body);
      }
      const response = await manager.forward(id, input, lease.signal);
      const cap = reading ? SESSION_READ_BODY_BYTES : input.operation === 'fsRead' ? BROKER_FS_READ_BODY_BYTES : BROKER_BODY_BYTES;
      const body = await readBoundedJsonBody(response, cap, lease.signal);
      if (browser && input.operation === 'meta' && response.ok) {
        const meta = body as { data?: Partial<Pick<MetaResponse, 'capabilities'>> } | null;
        delete meta?.data?.capabilities?.terminal;
      }
      if (input.operation === 'pluginPanelDocument' && mintPanelDocument !== undefined && response.ok) {
        const envelope = z.object({ code: z.literal(0), data: pluginPanelDocumentSchema }).safeParse(body);
        if (envelope.success) {
          const { data } = envelope.data;
          return await reply.header('cache-control', 'no-store').send(okEnvelope({ ...data, url: await mintPanelDocument(data.html, req) }, req.id));
        }
      }
      return await reply.code(response.status).send(body);
    } catch (error) {
      cleanup();
      const mapped = mapBrokerError(error, controller.signal.reason);
      if (mapped !== undefined) return await reply.code(mapped.status).send(errEnvelope(40101, mapped.reason, req.id));
      if (error instanceof RPCError) return await reply.code(400).send(errEnvelope(40001, error.message, req.id));
      throw error;
    }
    finally { if (!streaming) cleanup(); }
  });
  app.register(async (uploads) => {
    await uploads.register(multipart, { limits: { fileSize: Number.MAX_SAFE_INTEGER, files: 1 } });
    uploads.post('/api/remote-connections/:connectionId/upload', async (req, reply) => {
      const id = (req.params as { connectionId: string }).connectionId;
      const controller = new AbortController(); const stop = () => controller.abort(); let release = () => {}; let detachWeb = () => {};
      reply.raw.once('close', stop);
      try {
        detachWeb = attachWebSharedConnection(req, id, manager, web, () => controller.abort(new AdmissionError(403, 'connection_not_shared')));
        if (!manager.get(id).purposes.includes('gui')) throw new AdmissionError(403, 'gui_connection_required');
        const lease = manager.lease(id, controller.signal); release = () => lease.release();
        const chunks = req.raw[Symbol.asyncIterator]();
        const upload = Readable.from((async function* () {
          for (;;) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const next = await Promise.race([chunks.next(), new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new AdmissionError(504, 'upload_stalled')); }, 30000); })]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
            if (next.done) break; yield next.value;
          }
        })());
        const response = await manager.forward(id, { operation: 'fileUpload' }, lease.signal, upload as unknown as NonNullable<RequestInit['body']>, req.headers['content-type']);
        return await reply.code(response.status).send(await readBoundedJsonBody(response, 8192));
      } catch (error) {
        const mapped = mapBrokerError(error, controller.signal.reason);
        if (mapped !== undefined) return await reply.code(mapped.status).send(errEnvelope(40101, mapped.reason, req.id));
        throw error;
      }
      finally { detachWeb(); reply.raw.off('close', stop); release(); }
    });
  });
  app.post('/api/remote-connections/:connectionId/download', { bodyLimit: 8192 }, async (req, reply) => {
    const id = (req.params as { connectionId: string }).connectionId; const input = connectionBrokerInputSchema.parse(req.body);
    if (!['media', 'mediaPreview', 'file', 'appearanceAsset', 'personaAvatar', 'documentPreviewAsset'].includes(input.operation)) return reply.code(400).send(errEnvelope(40001, 'invalid_download_operation', req.id));
    const controller = new AbortController(); const stop = () => controller.abort(); let release = () => {}; let detachWeb = () => {};
    let stream: Readable | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cleanup = () => { detachWeb(); release(); reply.raw.off('close', stop); };
    reply.raw.once('close', stop);
    try {
      detachWeb = attachWebSharedConnection(req, id, manager, web, () => {
        const err = new AdmissionError(403, 'connection_not_shared');
        controller.abort(err);
        void reader?.cancel(err).catch(() => {});
        stream?.destroy(err);
        reply.raw.destroy();
      });
      const record = manager.get(id);
      if (!record.purposes.includes('gui')) throw new AdmissionError(403, 'gui_connection_required');
      const lease = manager.lease(id, controller.signal); release = () => lease.release();
      const response = await manager.forward(id, input, lease.signal);
      const stallTimeoutMs = resolveBrokerTransportTimeouts({ rttMs: record.rttMs, options }).downloadStallTimeoutMs;
      for (const name of ['etag', 'content-range', 'accept-ranges', 'content-disposition', 'cache-control']) { const value = response.headers.get(name); if (value !== null) reply.header(name, value); }
      if (response.status === 304 || response.status === 204) { cleanup(); return await reply.code(response.status).send(); }
      if (response.body === null) throw new AdmissionError(502, 'empty_download');
      reader = response.body.getReader();
      const bodyReader = reader;
      stream = Readable.from((async function* () {
        try {
          let total = 0;
          for (;;) {
            let next: ReadableStreamReadResult<Uint8Array>;
            if (stallTimeoutMs > 0) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              next = await Promise.race([bodyReader.read(), new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new AdmissionError(504, 'download_stalled')); }, stallTimeoutMs); })]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
            } else {
              next = await bodyReader.read();
            }
            if (next.done) break;
            total += next.value.byteLength;
            if (input.operation === 'mediaPreview' && total > MEDIA_PREVIEW_MAX_BYTES) throw new AdmissionError(413, 'preview_budget_exceeded');
            yield next.value;
          }
        } finally { await bodyReader.cancel().catch(() => {}); bodyReader.releaseLock(); cleanup(); }
      })());
      stream.once('close', cleanup);
      return await reply.code(response.status).type(response.headers.get('content-type') ?? 'application/octet-stream').send(stream);
    } catch (error) {
      cleanup();
      const mapped = mapBrokerError(error, controller.signal.reason);
      if (mapped !== undefined) return reply.code(mapped.status).send(errEnvelope(40101, mapped.reason, req.id));
      throw error;
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: BROKER_WS_MESSAGE_BYTES });
  wss.on('connection', (socket, request) => { void brokerSocket(socket, request, manager, web, options).catch(() => socket.close(4001, 'connection unavailable')); });
  app.addHook('preClose', async () => { admission.closeAll(); for (const socket of wss.clients) socket.terminate(); wss.close(); await manager.close(); });
  return wss;
}
async function brokerSocket(local: WebSocket, request: IncomingMessage, manager: RemoteConnectionManager, web?: WebAccess, options?: RemoteConnectionBrokerOptions): Promise<void> {
  const id = CONNECTION_BROKER_WS.exec(request.url ?? '')?.[1]; if (id === undefined) { local.close(1008); return; }
  const browser = webPrincipal(request) !== undefined;
  if (browser) {
    let record: ReturnType<RemoteConnectionManager['get']> | undefined;
    try { record = manager.get(id); } catch { record = undefined; }
    if (record === undefined || !isWebSharedRecord(record, web)) { local.close(1008, 'connection not shared'); return; }
  } else {
    let record: ReturnType<RemoteConnectionManager['get']> | undefined;
    try { record = manager.get(id); } catch { record = undefined; }
    if (record !== undefined && !record.purposes.includes('gui')) { local.close(1008, 'gui connection required'); return; }
  }
  const epoch = manager.credentialEpoch(id);
  const lease = manager.lease(id);
  let remote: WebSocket | undefined;
  let detachWeb = () => {};
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let localClosed = false;
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (pingTimer !== undefined) {
      clearInterval(pingTimer);
      pingTimer = undefined;
    }
    detachWeb();
    lease.signal.removeEventListener('abort', stop);
    lease.release();
  };
  const stop = () => { remote?.terminate(); local.close(4001, 'connection stopped'); cleanup(); };
  if (browser) detachWeb = web!.attachConnection(id, stop);
  lease.signal.addEventListener('abort', stop, { once: true });
  local.once('close', (code, reason) => { localClosed = true; if (remote !== undefined) forwardSocketClose(remote, code, reason); cleanup(); });
  local.once('error', () => { localClosed = true; stop(); });
  local.pause();
  try {
    const { record, transport, credential } = await manager.connect(id, lease.signal);
    if (local.readyState !== WebSocket.OPEN || lease.signal.aborted || manager.credentialEpoch(id) !== epoch) return;
    const timeouts = resolveBrokerTransportTimeouts({ rttMs: record.rttMs, options });
    const url = new URL('/api/klient/events', transport.endpoint); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    requirePinnedTls(url, record.pinnedFingerprint);
    const agent = record.pinnedFingerprint === undefined ? undefined : pooledPinnedAgent(transport.endpoint, record.pinnedFingerprint);
    remote = new WebSocket(url, [`kimi-code.bearer.${credential.ownerToken}`], { agent, headers: { 'x-kiki-connection-grant': credential.grant }, maxPayload: 0, perMessageDeflate: resolveWsPerMessageDeflate(), followRedirects: false, handshakeTimeout: timeouts.handshakeTimeoutMs });
    const target = remote;
    let lastPeerAliveAt = Date.now();
    let awaitingPong = false;
    const onRawSocketData = () => { lastPeerAliveAt = Date.now(); };
    let boundRawSocket: { off(event: 'data', fn: () => void): void } | undefined;
    const send = (to: WebSocket, data: RawData) => {
      const bytes = Array.isArray(data) ? data.reduce((size, chunk) => size + chunk.byteLength, 0) : data.byteLength;
      if (to.readyState !== WebSocket.OPEN || to.bufferedAmount + bytes > BROKER_WS_BUFFER_BYTES) { local.close(4008, 'slow consumer; reload current window'); target.terminate(); cleanup(); return; }
      to.send(data, { binary: false });
    };
    target.once('open', () => {
      lastPeerAliveAt = Date.now();
      awaitingPong = false;
      const rawSocket = (target as unknown as { _socket?: { on(event: 'data', fn: () => void): void; off(event: 'data', fn: () => void): void } })._socket;
      if (rawSocket !== undefined) {
        rawSocket.on('data', onRawSocketData);
        boundRawSocket = rawSocket;
      }
      manager.notePeerSuccess(id, epoch);
      local.resume();
      if (timeouts.pingIntervalMs > 0) {
        pingTimer = setInterval(() => {
          if (target.readyState !== WebSocket.OPEN || lease.signal.aborted) return;
          if (awaitingPong && timeouts.staleTimeoutMs > 0 && Date.now() - lastPeerAliveAt > timeouts.staleTimeoutMs) {
            manager.recordTransportStrike(id, new AdmissionError(502, 'event_transport_timeout'), epoch);
            target.terminate();
            local.close(1012, 'upstream heartbeat timeout');
            cleanup();
            return;
          }
          awaitingPong = true;
          try { target.ping(); } catch {}
        }, timeouts.pingIntervalMs);
        pingTimer.unref();
      }
    });
    target.on('pong', () => {
      lastPeerAliveAt = Date.now();
      awaitingPong = false;
      manager.notePeerSuccess(id, epoch);
    });
    local.on('message', (data) => {
      const frame = decodeJsonFrame((Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)).toString());
      if (frame === undefined || !isPeerFrameAllowed(frame, browser ? undefined : ['execute'])) { localClosed = true; local.close(1008, 'operation not allowed'); target.terminate(); cleanup(); return; }
      send(target, data);
    });
    let pendingResponses = 0;
    target.on('message', (data) => {
      lastPeerAliveAt = Date.now();
      awaitingPong = false;
      if (local.readyState !== WebSocket.OPEN || lease.signal.aborted) return;
      pendingResponses += 1;
      target.pause();
      local.send(data, { binary: false }, (error) => {
        pendingResponses -= 1;
        if (error) { localClosed = true; stop(); return; }
        if (pendingResponses === 0 && !lease.signal.aborted && target.readyState === WebSocket.OPEN) target.resume();
      });
    });
    target.on('unexpected-response', (_request, response) => {
      response.resume();
      const err = new AdmissionError(response.statusCode ?? 502, response.statusCode === 401 ? 'connection_not_approved' : 'event_transport_rejected');
      if (response.statusCode === 401) manager.failed(id, err, epoch);
      else if (!localClosed) manager.recordTransportStrike(id, err, epoch);
      stop();
    });
    target.on('close', (code, reason) => {
      boundRawSocket?.off('data', onRawSocketData);
      boundRawSocket = undefined;
      if (code === 4001) manager.failed(id, new AdmissionError(401, 'connection_not_approved'), epoch);
      else if (!localClosed && code !== 1000 && code !== 1001 && code !== 1008 && code !== 4008) manager.recordTransportStrike(id, new AdmissionError(502, 'event_transport_closed'), epoch);
      forwardSocketClose(local, code, reason);
      cleanup();
    });
    target.on('error', (error) => {
      if (!localClosed) manager.recordTransportStrike(id, error instanceof AdmissionError ? error : new AdmissionError(502, 'event_transport_failed'), epoch);
      stop();
    });
  } catch (error) {
    if (!localClosed && !lease.signal.aborted) manager.recordTransportStrike(id, error, epoch);
    stop();
  }
}

function forwardSocketClose(socket: WebSocket, code: number, reason: Buffer): void {
  if (code === 1000 || code === 1008 || code >= 3000 && code <= 4999) socket.close(code, reason.toString().slice(0, 30));
  else socket.close();
}
