import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import {
  classifyEndpointTransport,
  clearPinnedCandidateRoutes,
  closePinnedAgents,
  demoteP2pRoute,
  evictPinnedAgent,
  getPeerPathSnapshot,
  getSelectedPeerRoute,
  hasActiveP2pRoute,
  isIdempotentHttpMethod,
  isPreDispatchTransportError,
  isRetryableTransportError,
  notePeerNetworkChanged,
  peerFetch,
  promoteP2pRoute,
  redactEndpointForDisplay,
  requirePinnedTls,
  setPinnedCandidateRoutes,
  type PeerFetchInit,
  type PinnedCandidateRoutes,
} from './peerTls';
import type { P2pCoordinator, P2pIceDialer } from '../p2p/coordinator';
import { z } from 'zod';
import { ConnectionSecretStore } from './secrets';
import { join } from 'node:path';
import {
  CONNECTION_OPERATIONS,
  MAX_CONNECTION_ENDPOINTS,
  PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1,
  bridgeGrantSchema,
  connectionHandshakeSchema,
  connectionIdentitySchema,
  connectionOperationPath,
  connectionProvisionResultSchema,
  isDirectConnectionHost,
  normalizeRelayEndpoint,
  p2pSignalResponseSchema,
  remoteConnectionSchema,
  spaceSummarySchema,
  upgradeEndpointForTlsPin,
  type ActiveTransport,
  type BridgeOperation,
  type ConnectionAddInput,
  type ConnectionBrokerInput,
  type ConnectionIdentity,
  type ConnectionOperation,
  type ConnectionPathSnapshot,
  type RelayPolicy,
  type RemoteConnection,
  type SpaceSummary,
  type SshConnectionRegisterInput,
  type SshRemoteProfile,
} from '@kiki/protocol';
import { readBoundedJsonBody } from '@kiki/klient/transports/http/bounded-body';
import { backupCorruptPrivateFile, readPrivateFile, writePrivateFile } from '../auth/privateFiles';
import { AdmissionError, sameIdentity } from './admission';
import { isPeerProcedureAllowed } from './audience';
import {
  isSyntheticRelayEndpoint,
  mergeDirectEndpoints,
  mergeRelayEndpoints,
  sanitizeRawConnectionEntry,
} from './endpoints';
import type { CcpTunnelConnector, CcpTunnelProcess } from '../ccpTunnel/connector';
import type { PeerBridgeAdvertisement, PeerBridgeRegistry } from '../../transport/klient/peerBridgeSocket';
import { parseKlientBatchEnvelope, parseKlientCallRequest, resolveKlientBatchMax } from '@kiki/klient/host';

interface Credential { ownerToken: string; grant: string; grantId: string; revision: number }
interface VerifiedGuiSession {
  epoch: number;
  endpoint: string;
  pinnedFingerprint?: string;
  credential: Credential;
  verifiedAt: number;
  provedAt: number;
}
export interface PeerHandshakeMetadata {
  readonly directEndpoints?: readonly string[];
  readonly relayEndpoints?: readonly string[];
  readonly bootEpoch?: string;
}
function summaryComparableKey(summary: SpaceSummary): string {
  const { as_of: _asOf, ...comparable } = summary;
  return JSON.stringify(comparable);
}

const VERIFIED_HANDSHAKE_TTL_MS = 60_000;
const VERIFIED_HANDSHAKE_MAX_AGE_MS = 15 * 60_000;
const SUMMARY_PERSIST_INTERVAL_MS = 5 * 60_000;
const TRANSPORT_OFFLINE_STRIKES = 3;
const DEFAULT_FORWARD_TIMEOUT_MS = 30_000;
const SPACE_SUMMARY_FORWARD_TIMEOUT_MS = 10_000;
const PROVE_PEER_TIMEOUT_MS = 10_000;
const PROCEDURE_BATCH_HEADERS_TIMEOUT_MS = 12_000;
const MESH_INBOUND_FORWARD_TIMEOUT_MS = 120_000;
const SYNC_FORWARD_TIMEOUT_MS = 120_000;
const SYNC_STREAM_FORWARD_TIMEOUT_MS = 300_000;
const SUMMARY_HEALTHY_CONCURRENCY = 4;
const SUMMARY_RECOVERY_CONCURRENCY = 2;
const DEGRADED_RTT_MS = 1_000;
const DEGRADED_BASELINE_MIN_MS = 250;
const DEGRADED_BASELINE_MULTIPLIER = 3;
const RTT_HISTORY_MAX_SAMPLES = 20;
const STABLE_RETRY_RESET_MS = 30_000;
const RECONNECT_LADDER_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000] as const;
const CONNECT_FAILURE_COOLDOWN_MS = [2_500, 5_000, 10_000] as const;
const WAKE_CHECK_ACTIVE_INTERVAL_MS = 5_000;
const WAKE_CHECK_HEALTHY_INTERVAL_MS = 15_000;
const SUMMARY_POLL_INTERVAL_MS = 5_000;
const SUMMARY_POLL_MAX_INTERVAL_MS = 30_000;
const WAKE_DRIFT_THRESHOLD_MS = 10_000;
const NETIF_DEBOUNCE_MS = 300;
const NETIF_MAX_DEBOUNCE_MS = 1_000;
const P2P_SHORT_LIVED_MS = 90_000;
const P2P_COOLDOWN_MS = 600_000;
const SINGLEFLIGHT_READ_OPERATIONS: ReadonlySet<ConnectionOperation> = new Set(['meta', 'spaceSummary']);
const UNTIMED_FORWARD_OPERATIONS: ReadonlySet<ConnectionOperation> = new Set([
  'prompt',
  'promptResume',
  'promptReplace',
  'promptSteer',
  'steer',
  'outputLayerStream',
  'procedure',
  'procedureBatch',
  'fileUpload',
  'file',
  'media',
  'mediaPreview',
  'documentPreview',
  'documentPreviewAsset',
  'htmlPreviewResource',
  'appearanceAsset',
]);

function forwardTimeoutMs(operation: ConnectionOperation): number | undefined {
  if (operation === 'spaceSummary') return SPACE_SUMMARY_FORWARD_TIMEOUT_MS;
  if (operation === 'meshInboundExecute') return MESH_INBOUND_FORWARD_TIMEOUT_MS;
  if (
    operation === 'syncBundleExport'
    || operation === 'syncBundleImport'
    || operation === 'syncFilesExport'
    || operation === 'syncFilesImport'
    || operation === 'usageImportExport'
    || operation === 'usageImportPut'
    || operation === 'usageImportDelete'
  ) {
    return SYNC_FORWARD_TIMEOUT_MS;
  }
  if (operation === 'syncSessionsExportStream' || operation === 'syncSessionsImportStream') {
    return SYNC_STREAM_FORWARD_TIMEOUT_MS;
  }
  if (UNTIMED_FORWARD_OPERATIONS.has(operation)) return undefined;
  return DEFAULT_FORWARD_TIMEOUT_MS;
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const TRANSIENT_ADMISSION_REASONS = new Set([
  'event_transport_closed',
  'event_transport_failed',
  'event_transport_timeout',
  'event_transport_rejected',
  'summary_unavailable',
]);

function isImmediateFailureError(error: unknown): boolean {
  return error instanceof AdmissionError
    && !(error.status >= 500 && TRANSIENT_ADMISSION_REASONS.has(error.reason));
}

const UNREACHABLE_TUNNEL_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'ERR_SOCKET_CLOSED',
]);

function isUnreachableTunnelError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof AdmissionError) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return false;
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor instanceof Error; depth += 1) {
    const code = (cursor as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && UNREACHABLE_TUNNEL_ERROR_CODES.has(code)) return true;
    if (cursor instanceof AggregateError && cursor.errors.some((entry) => isUnreachableTunnelError(entry))) return true;
    if (/socket hang up|other side closed|network socket disconnected|ECONNREFUSED|ECONNRESET/i.test(cursor.message)) {
      return true;
    }
    cursor = cursor.cause;
  }
  return false;
}

const RECEIPT_IDEMPOTENT_POST_OPERATIONS = new Set<ConnectionOperation>(['sessionCreate', 'sessionFork', 'agentPromote']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecoverableSshConnectAdmissionError(error: unknown): error is AdmissionError {
  return error instanceof AdmissionError && (error.status >= 500 || error.reason === 'ssh_remote_not_running');
}

function envDurationMs(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

function isHealthyState(state: RemoteConnection['state']): boolean {
  return state === 'online' || state === 'degraded';
}

function computeReconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const index = Math.max(0, Math.min(attempt, RECONNECT_LADDER_MS.length - 1));
  const base = RECONNECT_LADDER_MS[index]!;
  if (base === 0) return 0;
  const jitter = 0.8 + Math.max(0, Math.min(1, random())) * 0.4;
  return Math.round(base * jitter);
}

function networkInterfaceFingerprint(): string {
  const entries: string[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.internal) continue;
      entries.push(`${name}:${addr.family}:${addr.address}`);
    }
  }
  entries.sort();
  return entries.join('|');
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function resolveRecordTransportMeta(record: RemoteConnection): {
  readonly activeTransport: ActiveTransport;
  readonly activeEndpoint: string;
  readonly pathSnapshot?: ConnectionPathSnapshot;
} {
  if (record.transport?.kind === 'ssh') {
    return {
      activeTransport: 'ssh',
      activeEndpoint: record.endpoint,
      pathSnapshot: {
        revision: record.pathSnapshot?.revision ?? 1,
        carrier: 'ssh',
        pinVerified: false,
        hops: ['local', 'ssh', 'peer'],
        ...(record.rttMs === undefined ? {} : { rttMs: record.rttMs }),
      },
    };
  }
  if (record.transport?.kind === 'ccp_tunnel') {
    return {
      activeTransport: 'ccp_tunnel',
      activeEndpoint: record.endpoint,
      pathSnapshot: {
        revision: record.pathSnapshot?.revision ?? 1,
        carrier: 'ccp_tunnel',
        pinVerified: record.pinnedFingerprint !== undefined,
        hops: ['local', `ccp:${record.transport.runtimeId}`, 'peer'],
        ...(record.rttMs === undefined ? {} : { rttMs: record.rttMs }),
      },
    };
  }
  if (record.transport?.kind === 'peer_socket') {
    return {
      activeTransport: 'peer_socket',
      activeEndpoint: record.endpoint,
      pathSnapshot: {
        revision: record.pathSnapshot?.revision ?? 1,
        carrier: 'peer_socket',
        pinVerified: record.pinnedFingerprint !== undefined,
        hops: ['local', 'peer-socket', 'peer'],
        ...(record.rttMs === undefined ? {} : { rttMs: record.rttMs }),
      },
    };
  }
  const selected = getSelectedPeerRoute(record.endpoint, record.pinnedFingerprint);
  const snapshot = getPeerPathSnapshot(record.endpoint, record.pinnedFingerprint);
  if (selected !== undefined) {
    return {
      activeTransport: selected.transport,
      activeEndpoint: redactEndpointForDisplay(selected.url),
      ...(snapshot === undefined ? {} : { pathSnapshot: snapshot }),
    };
  }
  return {
    activeTransport: classifyEndpointTransport(record.endpoint, 'direct'),
    activeEndpoint: redactEndpointForDisplay(record.endpoint),
    ...(snapshot === undefined ? {} : { pathSnapshot: snapshot }),
  };
}
export class PairingBridgeRetirementError extends AdmissionError {
  constructor() { super(500, 'connection_stored_bridge_retirement_failed'); }
}
const peerBundleSchema = z.object({ grant: bridgeGrantSchema, credential: z.string().min(32).max(128) }).strict();
const peerGrantResultSchema = z.object({ peerToken: z.string().min(32).max(128), grantId: z.string().uuid(), revision: z.number().int().positive(), target: connectionIdentitySchema, targetLabel: z.string().max(128).optional(), relayEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(), bridge: z.array(peerBundleSchema).optional() }).strict();
export interface SshPairBridge { sourceWorkspaces: readonly string[]; bridgeOperations?: readonly BridgeOperation[]; borrowTools?: boolean; install(connectionId: string, bundle: { grant: { id: string }; credential: string }, connectionGrantId?: string, borrowTools?: boolean): Promise<void> }
export type ConnectionTransport = Pick<RemoteConnection, 'id' | 'endpoint' | 'target' | 'pinnedFingerprint'>;
export interface ConnectionSshConnector {
  acquire(record: Pick<RemoteConnection, 'id' | 'target'> & { transport: { kind: 'ssh'; profile: SshRemoteProfile } }, signal: AbortSignal, purpose: 'gui' | 'bridge'): Promise<Omit<ConnectionTransport, 'id'>>;
  attachLease?(id: string, signal: AbortSignal, purpose: 'gui' | 'bridge'): boolean;
  hasActiveSlot?(id: string): boolean;
  isConnecting?(id: string): boolean;
  invalidateTunnel?(id: string, endpoint: string, detachSignals?: readonly AbortSignal[]): boolean;
  stop(id: string, purpose?: 'gui' | 'bridge'): void;
  close(): Promise<void>;
  withOwner<T>(planId: string, callback: (owner: { endpoint: string; localOwnerToken: string; target: ConnectionIdentity; profile: SshRemoteProfile }) => Promise<T>, signal?: AbortSignal): Promise<T>;
  setOnTunnelDropped?(listener: (connectionId: string, endpoint: string) => void): void;
  setOnOpenFailed?(listener: (connectionId: string, error: unknown) => void): void;
}
export interface ConnectionLease { signal: AbortSignal; release(): void }
export interface RemoteConnectionChange {
  readonly reason?: 'created' | 'updated' | 'deleted' | 'paired' | 'state_changed';
  readonly connection_id?: string;
  readonly retried?: boolean;
}
export const BROKER_BODY_BYTES = 4 * 1024 * 1024;
export const BROKER_FS_READ_BODY_BYTES = 16 * 1024 * 1024;
export const BROKER_WS_MESSAGE_BYTES = 128 * 1024;
export const BROKER_WS_BUFFER_BYTES = 32 * 1024 * 1024;
export const BROKER_WS_VIEW_BUFFER_BYTES = 32 * 1024 * 1024;
export class RemoteConnectionManager {
  private records: RemoteConnection[] = [];
  private readonly active = new Map<string, Set<AbortController>>();
  private readonly path: string;
  private tail: Promise<unknown> = Promise.resolve();
  private summaryTimer?: ReturnType<typeof setTimeout>;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private netDebounceTimer?: ReturnType<typeof setTimeout>;
  private timersStarted = false;
  private wakeArmedIntervalMs = 0;
  private summaryIntervalMs = SUMMARY_POLL_INTERVAL_MS;
  private summaryMaxIntervalMs = SUMMARY_POLL_MAX_INTERVAL_MS;
  private wakeCheckIntervalOverrideMs: number | undefined;
  private readonly summaryBackoffMs = new Map<string, number>();
  private netDebounceFirstAt = 0;
  private lastWakeTickMonotonic = 0;
  private lastNetIfFingerprint = '';
  private readonly inflightSummaryIds = new Set<string>();
  private readonly inflightSummaryPromises = new Map<string, Promise<void>>();
  private inflightHealthySummaries = 0;
  private inflightRecoverySummaries = 0;
  private stopped = false;
  private lastDiskPersistAt = 0;
  private summaryRevision = 0;
  private persistedSummaryRevision = 0;
  private readonly lastSummaryAttempt = new Map<string, number>();
  private readonly summaryLeases = new Map<string, ConnectionLease>();
  private readonly epochs = new Map<string, number>();
  private readonly proofGenerations = new Map<string, number>();
  private readonly replacing = new Set<string>();
  private readonly verified = new Map<string, VerifiedGuiSession>();
  private readonly proveFlights = new Map<string, Promise<{ credential: Credential; handshake: PeerHandshakeMetadata; rttMs: number }>>();
  private readonly failureStrikes = new Map<string, number>();
  private readonly connectCooldowns = new Map<string, { until: number; failures: number; reason: string; status: number }>();
  private readonly reversePreferredUntil = new Map<string, number>();
  private readonly inflightReadForwards = new Map<string, { readonly promise: Promise<{ status: number; statusText: string; headers: Array<[string, string]>; body: Uint8Array<ArrayBuffer> }>; isSettled(): boolean }>();
  private readonly countedStrikeErrors = new WeakSet<object>();
  private readonly countedCooldownErrors = new WeakSet<object>();
  private readonly cooldownHitErrors = new WeakSet<object>();
  private readonly healthProbes = new Map<string, Promise<void>>();
  private readonly rttHistory = new Map<string, number[]>();
  private readonly stableHealthySince = new Map<string, number>();
  private readonly bootEpochs = new Map<string, string>();
  private readonly p2pCooldownUntil = new Map<string, number>();
  private readonly p2pPromotedAt = new Map<string, { readonly attemptId: string; readonly at: number }>();
  private readonly p2pUpgradesInFlight = new Map<string, AbortController>();
  private p2pCoordinator?: P2pCoordinator;
  private getRelayPolicy?: () => RelayPolicy;
  private getRelayStunUrls?: () => readonly string[];
  private peerBridgeRegistry?: PeerBridgeRegistry;
  private retirePairingBridges?: (id: string, grantId: string) => Promise<void>;
  credentialEpoch(id: string): number { return this.epochs.get(id) ?? 0; }
  private proofGeneration(id: string): number { return this.proofGenerations.get(id) ?? 0; }
  private invalidateProof(id: string): number {
    this.verified.delete(id);
    const next = this.proofGeneration(id) + 1;
    this.proofGenerations.set(id, next);
    return next;
  }
  setPairingBridgeRetirement(retire: (id: string, grantId: string) => Promise<void>): void { this.retirePairingBridges = retire; }
  /** Attaches the inbound reverse `PeerBridgeRegistry` so GUI forwards and liveness can self-heal over reverse sockets. */
  setPeerBridgeRegistry(registry: PeerBridgeRegistry): void { this.peerBridgeRegistry = registry; }
  /** Attaches the `P2pCoordinator` and Relay policy callbacks for background ICE P2P upgrades. */
  setP2pUpgradeContext(ctx: {
    readonly coordinator: P2pCoordinator;
    readonly getPolicy: () => RelayPolicy;
    readonly getStunUrls: () => readonly string[];
  }): void {
    this.p2pCoordinator = ctx.coordinator;
    this.getRelayPolicy = ctx.getPolicy;
    this.getRelayStunUrls = ctx.getStunUrls;
  }
  /** Applies updated global relay policy (`p2pEnabled`, `relayTcpWssOnly`) across active connections. */
  applyRelayPolicyChange(policy: RelayPolicy): void {
    if (this.stopped) return;
    const p2pDisabled = policy.p2pEnabled === false || policy.relayTcpWssOnly === true;
    for (const record of this.records) {
      if (record.transport !== undefined || record.pinnedFingerprint === undefined) continue;
      if (p2pDisabled) {
        this.cancelP2pUpgrade(record.id);
        if (demoteP2pRoute(record.endpoint, record.pinnedFingerprint, undefined, true)) {
          this.p2pPromotedAt.delete(record.id);
          const meta = resolveRecordTransportMeta(record);
          record.activeTransport = meta.activeTransport;
          record.activeEndpoint = meta.activeEndpoint;
          if (meta.pathSnapshot !== undefined) record.pathSnapshot = meta.pathSnapshot;
          void this.change(async () => undefined, { reason: 'state_changed', connection_id: record.id }).catch(() => {});
        }
      } else if (isHealthyState(record.state) && record.enabled && record.forceRelay !== true) {
        this.maybeTriggerP2pUpgrade(record.id);
      }
    }
  }
  /** Updates per-peer `forceRelay` preference, cancelling/demoting P2P when enabled. */
  async setForceRelay(id: string, forceRelay: boolean): Promise<RemoteConnection> {
    const saved = await this.change(async () => {
      const record = this.get(id);
      record.forceRelay = forceRelay;
      if (forceRelay) {
        this.cancelP2pUpgrade(id);
        this.p2pPromotedAt.delete(id);
        if (record.pinnedFingerprint !== undefined) {
          demoteP2pRoute(record.endpoint, record.pinnedFingerprint, undefined, true);
        }
      } else {
        this.p2pCooldownUntil.delete(id);
      }
      this.connectCooldowns.delete(id);
      this.syncRecordCandidates(record);
      const meta = resolveRecordTransportMeta(record);
      record.activeTransport = meta.activeTransport;
      record.activeEndpoint = meta.activeEndpoint;
      if (meta.pathSnapshot !== undefined) record.pathSnapshot = meta.pathSnapshot;
      return { ...record };
    }, { reason: 'updated', connection_id: id });
    if (!forceRelay && isHealthyState(saved.state) && saved.enabled) {
      this.maybeTriggerP2pUpgrade(id);
    }
    return saved;
  }
  private cancelP2pUpgrade(id: string): void {
    const controller = this.p2pUpgradesInFlight.get(id);
    if (controller !== undefined) {
      this.p2pUpgradesInFlight.delete(id);
      controller.abort(new Error('p2p upgrade cancelled'));
    }
  }
  /** Triggers a non-blocking background `p2p_ice` ICE upgrade when eligible. */
  maybeTriggerP2pUpgrade(id: string): void {
    if (this.stopped || this.p2pCoordinator === undefined || !this.p2pCoordinator.isHelperAvailable()) return;
    if (this.p2pUpgradesInFlight.has(id)) return;
    const record = this.records.find((entry) => entry.id === id);
    if (
      record === undefined ||
      !record.enabled ||
      record.transport !== undefined ||
      record.pinnedFingerprint === undefined ||
      record.forceRelay === true
    ) {
      return;
    }
    const policy = this.getRelayPolicy?.() ?? {};
    if (policy.p2pEnabled === false || policy.relayTcpWssOnly === true) return;
    if (hasActiveP2pRoute(record.endpoint, record.pinnedFingerprint)) return;
    if (record.activeTransport === 'lan' || record.activeTransport === 'tailscale') return;
    const cooldownUntil = this.p2pCooldownUntil.get(id);
    if (cooldownUntil !== undefined && Date.now() < cooldownUntil) return;

    const epoch = this.credentialEpoch(id);
    const fingerprint = record.pinnedFingerprint;
    const controller = new AbortController();
    this.p2pUpgradesInFlight.set(id, controller);
    const coordinator = this.p2pCoordinator;

    void (async () => {
      try {
        const credential = await this.secrets.read<Credential>({ connectionId: record.credentialRef, purpose: 'gui' });
        if (controller.signal.aborted || this.stopped || this.credentialEpoch(id) !== epoch) return;
        const result = await coordinator.startOutboundUpgrade({
          stunUrls: this.getRelayStunUrls?.() ?? [],
          signal: controller.signal,
          sendSignal: async (payload, sig) => {
            const response = await peerFetch(
              `${record.endpoint}/api/remote-connections/p2p/signal`,
              {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${credential.ownerToken}`,
                  'x-kiki-connection-grant': credential.grant,
                  'content-type': 'application/json',
                },
                body: JSON.stringify(payload),
                signal: sig,
              },
              fingerprint,
            );
            const envelope = (await readBoundedJsonBody(response, 32_768, sig)) as { code: number; data: unknown };
            if (!response.ok || envelope.code !== 0) {
              throw new Error(`p2p signal rejected (${response.status})`);
            }
            return p2pSignalResponseSchema.parse(envelope.data);
          },
          verifyP2pProbe: async (dialer: P2pIceDialer, sig) => {
            const startedAt = performance.now();
            await this.provePeer(
              record.endpoint,
              record.target,
              credential,
              sig,
              fingerprint,
              'approved',
              undefined,
              dialer,
            );
            const probeRttMs = Math.max(1, Math.round(performance.now() - startedAt));
            if (record.rttMs !== undefined && probeRttMs > record.rttMs) {
              throw new Error('p2p_route_slower_than_current');
            }
            return probeRttMs;
          },
          onPromoted: (dialer, probeRttMs) => {
            const live = this.records.find((entry) => entry.id === id);
            const currentPolicy = this.getRelayPolicy?.() ?? {};
            if (
              this.stopped ||
              live === undefined ||
              !live.enabled ||
              live.forceRelay === true ||
              currentPolicy.p2pEnabled === false ||
              currentPolicy.relayTcpWssOnly === true ||
              this.credentialEpoch(id) !== epoch
            ) {
              void dialer.close().catch(() => undefined);
              return;
            }
            promoteP2pRoute(live.endpoint, fingerprint, dialer, probeRttMs);
            this.p2pPromotedAt.set(id, { attemptId: dialer.attemptId, at: Date.now() });
            this.p2pCooldownUntil.delete(id);
            live.activeTransport = 'p2p_ice';
            live.activeEndpoint = `p2p://${dialer.attemptId}`;
            live.rttMs = probeRttMs;
            const snapshot = getPeerPathSnapshot(live.endpoint, fingerprint);
            if (snapshot !== undefined) live.pathSnapshot = snapshot;
            void this.change(async () => undefined, { reason: 'state_changed', connection_id: id }).catch(() => {});
          },
          onDemoted: (attemptId, _reason) => {
            const live = this.records.find((entry) => entry.id === id);
            if (live === undefined || live.pinnedFingerprint === undefined) return;
            demoteP2pRoute(live.endpoint, live.pinnedFingerprint, attemptId, false);
            const promotedMeta = this.p2pPromotedAt.get(id);
            if (promotedMeta?.attemptId === attemptId) {
              this.p2pPromotedAt.delete(id);
              if (Date.now() - promotedMeta.at < P2P_SHORT_LIVED_MS) {
                this.p2pCooldownUntil.set(id, Date.now() + P2P_COOLDOWN_MS);
              }
            }
            const meta = resolveRecordTransportMeta(live);
            live.activeTransport = meta.activeTransport;
            live.activeEndpoint = meta.activeEndpoint;
            if (meta.pathSnapshot !== undefined) live.pathSnapshot = meta.pathSnapshot;
            void this.change(async () => undefined, { reason: 'state_changed', connection_id: id }).catch(() => {});
          },
        });
        if (!result.promoted && !controller.signal.aborted && result.reason !== 'helper_unavailable') {
          this.p2pCooldownUntil.set(id, Date.now() + P2P_COOLDOWN_MS);
        }
      } catch {
        if (!controller.signal.aborted) {
          this.p2pCooldownUntil.set(id, Date.now() + P2P_COOLDOWN_MS);
        }
      } finally {
        if (this.p2pUpgradesInFlight.get(id) === controller) {
          this.p2pUpgradesInFlight.delete(id);
        }
      }
    })();
  }
  private requireEpoch(id: string, epoch: number): void {
    if (this.credentialEpoch(id) !== epoch || this.replacing.has(id)) throw new AdmissionError(409, 'connection_stopped');
  }
  private readonly changeListeners = new Set<(change: RemoteConnectionChange) => void>();
  onDidChange(listener: (change: RemoteConnectionChange) => void): { dispose(): void } {
    this.changeListeners.add(listener);
    return { dispose: () => { this.changeListeners.delete(listener); } };
  }
  private hasActiveGuiLease(id: string, signal: AbortSignal): boolean {
    const leases = this.active.get(id);
    if (leases === undefined) return false;
    for (const controller of leases) {
      if (controller.signal === signal) return true;
    }
    return false;
  }
  private isCooldownHit(error: unknown): boolean {
    return typeof error === 'object' && error !== null && this.cooldownHitErrors.has(error);
  }
  private isPendingSshOpenTimeout(id: string, error: unknown): boolean {
    const record = this.records.find((entry) => entry.id === id);
    return record?.transport?.kind === 'ssh'
      && this.ssh?.isConnecting?.(id) === true
      && error instanceof Error
      && !(error instanceof AdmissionError)
      && error.name === 'TimeoutError';
  }
  private invalidateSshTunnel(id: string, endpoint: string): boolean {
    const lease = this.summaryLeases.get(id);
    const detachSignals = lease !== undefined && !lease.signal.aborted ? [lease.signal] : undefined;
    if (this.ssh?.invalidateTunnel?.(id, endpoint, detachSignals) !== true) return false;
    this.invalidateProof(id);
    this.connectCooldowns.delete(id);
    return true;
  }
  /** Evicts a stale SSH tunnel slot matching `endpoint` when `error` indicates the forwarded port is unreachable. */
  invalidateSshTunnelIfUnreachable(id: string, endpoint: string, error: unknown): boolean {
    const record = this.records.find((entry) => entry.id === id);
    if (record?.transport?.kind !== 'ssh' || !isUnreachableTunnelError(error)) return false;
    return this.invalidateSshTunnel(id, endpoint);
  }
  private isSshOnCooldown(id: string): boolean {
    const record = this.records.find((entry) => entry.id === id);
    if (record?.transport?.kind !== 'ssh' || this.ssh?.hasActiveSlot?.(id) === true) return false;
    const cooldown = this.connectCooldowns.get(id);
    return cooldown !== undefined && Date.now() < cooldown.until;
  }
  private recordConnectCooldown(id: string, error: unknown, isSsh: boolean): void {
    if (this.isCooldownHit(error)) return;
    if (typeof error === 'object' && error !== null) {
      if (this.countedCooldownErrors.has(error)) return;
      this.countedCooldownErrors.add(error);
    }
    if (error instanceof AdmissionError && !(isSsh && isRecoverableSshConnectAdmissionError(error))) return;
    const prev = this.connectCooldowns.get(id);
    const failures = (prev?.failures ?? 0) + 1;
    const delayMs = CONNECT_FAILURE_COOLDOWN_MS[Math.min(failures - 1, CONNECT_FAILURE_COOLDOWN_MS.length - 1)]!;
    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || /timeout/i.test(error.message));
    this.connectCooldowns.set(id, {
      until: Date.now() + delayMs,
      failures,
      reason: error instanceof AdmissionError ? error.reason : (isTimeout ? 'connection_timeout' : 'connection_unreachable'),
      status: error instanceof AdmissionError ? error.status : (isTimeout ? 504 : 502),
    });
  }
  private stopSummary(id: string): void {
    const lease = this.summaryLeases.get(id);
    this.summaryLeases.delete(id);
    if (lease === undefined) return;
    lease.release();
    if ((this.active.get(id)?.size ?? 0) === 0) {
      this.ssh?.stop(id, 'gui');
    }
  }
  private resolveHealthyState(id: string, rttMs?: number): 'online' | 'degraded' {
    if (rttMs === undefined) return 'online';
    const history = this.rttHistory.get(id) ?? [];
    let baseline: number | undefined;
    if (history.length >= 3) {
      const sorted = [...history].toSorted((a, b) => a - b);
      baseline = sorted[Math.floor(sorted.length / 2)];
    }
    history.push(rttMs);
    if (history.length > RTT_HISTORY_MAX_SAMPLES) history.shift();
    this.rttHistory.set(id, history);
    if (rttMs >= DEGRADED_RTT_MS) return 'degraded';
    if (baseline !== undefined && rttMs >= DEGRADED_BASELINE_MIN_MS && rttMs >= baseline * DEGRADED_BASELINE_MULTIPLIER) {
      return 'degraded';
    }
    return 'online';
  }
  private applyNetworkOrWakeRecovery(): void {
    if (this.stopped) return;
    notePeerNetworkChanged();
    evictPinnedAgent();
    this.connectCooldowns.clear();
    this.p2pCooldownUntil.clear();
    this.summaryBackoffMs.clear();
    const now = Date.now();
    for (const record of this.records) {
      if (!record.enabled || record.state === 'authentication_required' || record.state === 'identity_changed' || record.state === 'disabled') continue;
      this.invalidateProof(record.id);
      if (record.state === 'reconnecting' || record.state === 'offline') {
        record.retryAttempt = 0;
        record.nextRetryAt = now;
        this.lastSummaryAttempt.delete(record.id);
      }
    }
    this.scheduleWakeCheck();
    void this.pollSummaries().catch((error: unknown) => {
      this.logger?.warn({ err: error }, 'remote connection wake poll failed');
    });
  }
  /** Triggers immediate socket eviction and retry reset on system wake or network interface changes. */
  notifyNetworkOrWakeChange(): void {
    this.applyNetworkOrWakeRecovery();
  }
  private isSummaryCandidate(record: RemoteConnection): boolean {
    return record.enabled
      && record.purposes.includes('gui')
      && record.backgroundSummary
      && record.state !== 'authentication_required'
      && record.state !== 'identity_changed'
      && record.state !== 'disabled';
  }
  private summaryPollIntervalMs(id: string): number {
    return this.summaryBackoffMs.get(id) ?? this.summaryIntervalMs;
  }
  private scheduleNextSummaryPoll(): void {
    if (this.summaryTimer !== undefined) {
      clearTimeout(this.summaryTimer);
      this.summaryTimer = undefined;
    }
    if (!this.timersStarted || this.stopped || this.summaryIntervalMs <= 0) return;
    const now = Date.now();
    let earliestDueAt: number | undefined;
    for (const record of this.records) {
      if (!this.isSummaryCandidate(record)) continue;
      if (this.inflightSummaryIds.has(record.id)) continue;
      const lastAttempt = this.lastSummaryAttempt.get(record.id) ?? 0;
      const interval = this.summaryPollIntervalMs(record.id);
      const dueAt = isHealthyState(record.state)
        ? (lastAttempt > 0 ? lastAttempt + interval : now + interval)
        : (record.nextRetryAt ?? (lastAttempt > 0 ? lastAttempt + interval : now + interval));
      if (earliestDueAt === undefined || dueAt < earliestDueAt) earliestDueAt = dueAt;
    }
    if (earliestDueAt === undefined) return;
    const minRetryDelay = Math.min(1_000, this.summaryIntervalMs);
    const delay = Math.max(minRetryDelay, earliestDueAt - now);
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = undefined;
      if (this.stopped) return;
      void this.pollSummaries({ respectSchedule: true }).catch((error: unknown) => {
        this.logger?.warn({ err: error }, 'remote connection summary poll failed');
      });
    }, delay);
    this.summaryTimer.unref?.();
  }
  private resolveWakeCheckIntervalMs(): number {
    if (this.wakeCheckIntervalOverrideMs !== undefined) return this.wakeCheckIntervalOverrideMs;
    const active = this.records.some((record) => record.enabled && (record.state === 'reconnecting' || record.state === 'offline'));
    return active ? WAKE_CHECK_ACTIVE_INTERVAL_MS : WAKE_CHECK_HEALTHY_INTERVAL_MS;
  }
  private scheduleWakeCheck(): void {
    if (!this.timersStarted || this.stopped) {
      if (this.wakeTimer !== undefined) {
        clearTimeout(this.wakeTimer);
        this.wakeTimer = undefined;
        this.wakeArmedIntervalMs = 0;
      }
      return;
    }
    const hasEnabled = this.records.some((record) => record.enabled);
    const interval = hasEnabled ? this.resolveWakeCheckIntervalMs() : 0;
    if (interval <= 0) {
      if (this.wakeTimer !== undefined) {
        clearTimeout(this.wakeTimer);
        this.wakeTimer = undefined;
      }
      this.wakeArmedIntervalMs = 0;
      return;
    }
    if (this.wakeTimer !== undefined) {
      if (this.wakeArmedIntervalMs === interval) return;
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
      this.lastWakeTickMonotonic = performance.now();
    }
    this.wakeArmedIntervalMs = interval;
    this.wakeTimer = setTimeout(() => this.runWakeCheckTick(), interval);
    this.wakeTimer.unref?.();
  }
  private runWakeCheckTick(): void {
    this.wakeTimer = undefined;
    if (this.stopped) return;
    const nowMono = performance.now();
    const driftMs = nowMono - this.lastWakeTickMonotonic;
    this.lastWakeTickMonotonic = nowMono;
    const interval = this.wakeArmedIntervalMs;
    this.wakeArmedIntervalMs = 0;
    if (driftMs > Math.max(WAKE_DRIFT_THRESHOLD_MS, interval * 2)) {
      this.lastNetIfFingerprint = networkInterfaceFingerprint();
      this.applyNetworkOrWakeRecovery();
    } else {
      const nextFingerprint = networkInterfaceFingerprint();
      if (nextFingerprint !== this.lastNetIfFingerprint) {
        this.lastNetIfFingerprint = nextFingerprint;
        const now = Date.now();
        if (this.netDebounceFirstAt === 0) this.netDebounceFirstAt = now;
        const remainingMax = Math.max(0, NETIF_MAX_DEBOUNCE_MS - (now - this.netDebounceFirstAt));
        const delay = Math.min(NETIF_DEBOUNCE_MS, remainingMax);
        if (this.netDebounceTimer !== undefined) clearTimeout(this.netDebounceTimer);
        this.netDebounceTimer = setTimeout(() => {
          this.netDebounceTimer = undefined;
          this.netDebounceFirstAt = 0;
          this.applyNetworkOrWakeRecovery();
        }, delay);
        this.netDebounceTimer.unref?.();
      }
    }
    this.scheduleWakeCheck();
  }
  private noteSummaryScheduleDirty(id?: string): void {
    if (id === undefined) this.summaryBackoffMs.clear();
    else this.summaryBackoffMs.delete(id);
    this.scheduleNextSummaryPoll();
    this.scheduleWakeCheck();
  }
  start(): void {
    this.summaryIntervalMs = envDurationMs('KIKI_REMOTE_SUMMARY_INTERVAL_MS') ?? SUMMARY_POLL_INTERVAL_MS;
    this.summaryMaxIntervalMs = Math.max(
      this.summaryIntervalMs > 0 ? this.summaryIntervalMs : SUMMARY_POLL_MAX_INTERVAL_MS,
      envDurationMs('KIKI_REMOTE_SUMMARY_MAX_INTERVAL_MS') ?? SUMMARY_POLL_MAX_INTERVAL_MS,
    );
    this.wakeCheckIntervalOverrideMs = envDurationMs('KIKI_REMOTE_WAKE_CHECK_INTERVAL_MS');
    this.timersStarted = true;
    this.lastWakeTickMonotonic = performance.now();
    this.lastNetIfFingerprint = networkInterfaceFingerprint();
    this.scheduleWakeCheck();
    if (this.summaryIntervalMs > 0) {
      void this.pollSummaries({ respectSchedule: true }).catch((error: unknown) => {
        this.logger?.warn({ err: error }, 'remote connection summary poll failed');
      });
    } else {
      this.scheduleNextSummaryPoll();
    }
  }
  async pollSummaries(options?: { readonly respectSchedule?: boolean }): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    const respectSchedule = options?.respectSchedule === true;
    const inflightToAwait: Promise<void>[] = [];
    const due = this.records
      .filter((r) => {
        if (!r.enabled || !r.purposes.includes('gui') || !r.backgroundSummary) return false;
        if (r.state === 'authentication_required' || r.state === 'identity_changed' || r.state === 'disabled') return false;
        if (this.inflightSummaryIds.has(r.id)) {
          if (!respectSchedule) {
            const pending = this.inflightSummaryPromises.get(r.id);
            if (pending !== undefined) inflightToAwait.push(pending);
          }
          return false;
        }
        const interval = this.summaryPollIntervalMs(r.id);
        if (isHealthyState(r.state)) {
          if (!respectSchedule) return this.summaryIntervalMs <= 0 || now - (this.lastSummaryAttempt.get(r.id) ?? 0) >= this.summaryIntervalMs;
          return now - (this.lastSummaryAttempt.get(r.id) ?? 0) >= interval;
        }
        if (r.nextRetryAt !== undefined) return now >= r.nextRetryAt;
        if (!respectSchedule) return true;
        return now - (this.lastSummaryAttempt.get(r.id) ?? 0) >= interval;
      });
    const healthyQueue = due.filter((r) => isHealthyState(r.state));
    const recoveryQueue = due
      .filter((r) => !isHealthyState(r.state))
      .toSorted((a, b) => (a.state === 'reconnecting' ? 0 : 1) - (b.state === 'reconnecting' ? 0 : 1));

    const pollOne = async (record: RemoteConnection): Promise<void> => {
      if (this.stopped || !this.records.includes(record) || this.replacing.has(record.id)) return;
      const epoch = this.credentialEpoch(record.id);
      this.lastSummaryAttempt.set(record.id, Date.now());
      let lease = this.summaryLeases.get(record.id);
      if (lease === undefined || lease.signal.aborted) {
        lease = this.lease(record.id);
        this.summaryLeases.set(record.id, lease);
      }
      if (record.transport?.kind === 'ssh') {
        this.ssh?.attachLease?.(record.id, lease.signal, 'gui');
      }
      let succeeded = false;
      try {
        const previousSummaryKey = record.summary === undefined ? undefined : summaryComparableKey(record.summary.value);
        const startedAt = performance.now();
        const response = await this.forward(record.id, { operation: 'spaceSummary' }, lease.signal);
        const bodyDeadline = AbortSignal.any([lease.signal, AbortSignal.timeout(SPACE_SUMMARY_FORWARD_TIMEOUT_MS)]);
        const envelope = await readBoundedJsonBody(response, 16_384, bodyDeadline) as { code: number; data: unknown };
        if (envelope.code !== 0) throw new AdmissionError(502, 'summary_unavailable');
        this.requireEpoch(record.id, epoch);
        lease.signal.throwIfAborted();
        const previousState = record.state;
        const parsedSummary = spaceSummarySchema.parse(envelope.data);
        const rttMs = Math.max(1, Math.round(performance.now() - startedAt));
        record.rttMs = rttMs;
        record.summary = { value: parsedSummary, lastSeen: Date.now(), stale: false };
        this.summaryRevision += 1;
        this.mergeAdvertisedEndpoints(record.id, {
          directEndpoints: parsedSummary.directEndpoints,
          relayEndpoints: parsedSummary.relayEndpoints,
          bootEpoch: parsedSummary.bootEpoch,
        });
        this.notePeerSuccess(record.id, epoch, rttMs);
        const stableHealthy = isHealthyState(previousState) && record.state === previousState;
        if (stableHealthy) {
          succeeded = true;
          const summaryUnchanged = previousSummaryKey !== undefined && previousSummaryKey === summaryComparableKey(parsedSummary);
          if (summaryUnchanged) {
            const prior = this.summaryBackoffMs.get(record.id);
            const next = prior === undefined
              ? this.summaryIntervalMs
              : Math.min(this.summaryMaxIntervalMs, prior * 2);
            this.summaryBackoffMs.set(record.id, next);
          } else {
            this.summaryBackoffMs.delete(record.id);
          }
        } else {
          this.summaryBackoffMs.delete(record.id);
        }
      } catch (error) {
        this.summaryBackoffMs.delete(record.id);
        if (!lease.signal.aborted && !this.isCooldownHit(error) && !this.isPendingSshOpenTimeout(record.id, error)) {
          this.recordTransportStrike(record.id, error, epoch);
        }
      } finally {
        this.lastSummaryAttempt.set(record.id, Date.now());
      }
      if (succeeded && Date.now() - this.lastDiskPersistAt >= SUMMARY_PERSIST_INTERVAL_MS) {
        try {
          await this.persistSummariesIfDue();
        } catch (error) {
          this.logger?.warn({ connection_id: record.id, err: error }, 'failed to persist outbound connection summary');
        }
      }
    };

    const runLane = async (queue: RemoteConnection[], isHealthyLane: boolean): Promise<void> => {
      const limit = isHealthyLane ? SUMMARY_HEALTHY_CONCURRENCY : SUMMARY_RECOVERY_CONCURRENCY;
      const availableSlots = Math.max(0, limit - (isHealthyLane ? this.inflightHealthySummaries : this.inflightRecoverySummaries));
      const workers = Math.min(availableSlots, queue.length);
      if (workers === 0) return;
      let cursor = 0;
      const runWorker = async (): Promise<void> => {
        while (!this.stopped) {
          const index = cursor;
          cursor += 1;
          const record = queue[index];
          if (record === undefined) return;
          if (this.inflightSummaryIds.has(record.id)) continue;
          this.inflightSummaryIds.add(record.id);
          if (isHealthyLane) this.inflightHealthySummaries += 1;
          else this.inflightRecoverySummaries += 1;
          const task = pollOne(record).finally(() => {
            this.inflightSummaryIds.delete(record.id);
            if (this.inflightSummaryPromises.get(record.id) === task) {
              this.inflightSummaryPromises.delete(record.id);
            }
            if (isHealthyLane) this.inflightHealthySummaries = Math.max(0, this.inflightHealthySummaries - 1);
            else this.inflightRecoverySummaries = Math.max(0, this.inflightRecoverySummaries - 1);
          });
          this.inflightSummaryPromises.set(record.id, task);
          await task;
        }
      };
      await Promise.all(Array.from({ length: workers }, () => runWorker()));
    };

    try {
      await Promise.all([
        runLane(healthyQueue, true),
        runLane(recoveryQueue, false),
        ...inflightToAwait,
      ]);
    } finally {
      this.scheduleNextSummaryPoll();
    }
  }
  readonly secrets: ConnectionSecretStore;
  constructor(homeDir: string, readonly identity: ConnectionIdentity, readonly ssh?: ConnectionSshConnector, private readonly resolveLocal?: (localSpaceId: string, target: ConnectionIdentity, signal: AbortSignal) => Promise<Omit<ConnectionTransport, 'id'>>, private readonly logger?: { warn(obj: Record<string, unknown>, msg: string): void }, readonly ccpTunnel?: CcpTunnelConnector) {
    this.path = join(homeDir, 'server', 'outbound-connections.json');
    this.secrets = new ConnectionSecretStore(homeDir);
    this.ssh?.setOnTunnelDropped?.((connectionId) => {
      this.stopSummary(connectionId);
      this.invalidateProof(connectionId);
    });
    this.ssh?.setOnOpenFailed?.((connectionId, error) => {
      if (this.stopped) return;
      const record = this.records.find((entry) => entry.id === connectionId);
      if (record === undefined || !record.enabled || record.state === 'identity_changed') return;
      const epoch = this.credentialEpoch(connectionId);
      this.recordConnectCooldown(connectionId, error, true);
      if (!(error instanceof AdmissionError && error.reason === 'gui_connection_required')) {
        this.recordTransportStrike(connectionId, error, epoch);
      }
    });
    this.ccpTunnel?.setOnTunnelDropped((connectionId, endpoint) => {
      const record = this.records.find((entry) => entry.id === connectionId);
      if (record?.pinnedFingerprint !== undefined) evictPinnedAgent(endpoint, record.pinnedFingerprint);
      this.invalidateProof(connectionId);
    });
  }
  private syncRecordCandidates(record: RemoteConnection): void {
    if (record.transport !== undefined || record.pinnedFingerprint === undefined) return;
    const relayEndpoints = record.relayEndpoints ?? [];
    const directEndpoints =
      record.forceRelay === true && relayEndpoints.length > 0
        ? []
        : (record.endpoints !== undefined ? record.endpoints : [record.endpoint]);
    setPinnedCandidateRoutes(record.endpoint, record.pinnedFingerprint, {
      directEndpoints,
      relayEndpoints,
    });
  }
  async ready(): Promise<void> {
    let rawText: string;
    try {
      rawText = (await readPrivateFile(this.path)).toString('utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      const backupPath = await backupCorruptPrivateFile(this.path, rawText);
      this.logger?.warn({ path: this.path, backup_path: backupPath, err: error }, 'outbound connections store contained invalid JSON; starting with empty list');
      this.records = [];
      if (backupPath !== undefined) {
        try {
          await writePrivateFile(this.path, JSON.stringify(this.records));
        } catch (writeError) {
          this.logger?.warn({ path: this.path, err: writeError }, 'failed to reset corrupt outbound connections store during startup');
        }
      }
      this.lastDiskPersistAt = Date.now();
      return;
    }
    if (!Array.isArray(parsed)) {
      const backupPath = await backupCorruptPrivateFile(this.path, rawText);
      this.logger?.warn({ path: this.path, backup_path: backupPath, actual_type: parsed === null ? 'null' : typeof parsed }, 'outbound connections store root is not an array; starting with empty list');
      this.records = [];
      if (backupPath !== undefined) {
        try {
          await writePrivateFile(this.path, JSON.stringify(this.records));
        } catch (writeError) {
          this.logger?.warn({ path: this.path, err: writeError }, 'failed to reset corrupt outbound connections store during startup');
        }
      }
      this.lastDiskPersistAt = Date.now();
      return;
    }
    const loaded: RemoteConnection[] = [];
    const seenIds = new Set<string>();
    let sanitizedCount = 0;
    let corruptCount = 0;
    for (const [index, rawEntry] of parsed.entries()) {
      const { entry: candidate, sanitized, fields } = sanitizeRawConnectionEntry(rawEntry);
      try {
        const record = remoteConnectionSchema.parse(candidate);
        if (seenIds.has(record.id)) throw new Error('Duplicate outbound connection id');
        const normalized: RemoteConnection = {
          ...record,
          endpoint: record.transport === undefined ? validateEndpoint(record.endpoint) : descriptorEndpoint(record.transport),
          state: record.state === 'online' || record.state === 'degraded' || record.state === 'reconnecting' ? 'offline' : record.state,
          activeLeases: 0,
          summary: record.summary === undefined ? undefined : { ...record.summary, stale: true },
        };
        this.syncRecordCandidates(normalized);
        seenIds.add(normalized.id);
        loaded.push(normalized);
        if (sanitized) {
          sanitizedCount += 1;
          this.logger?.warn(
            { index, connection_id: normalized.id, fields },
            'sanitized oversized outbound connection entry during startup',
          );
        }
      } catch (error) {
        corruptCount += 1;
        const rawId = typeof rawEntry === 'object' && rawEntry !== null && 'id' in rawEntry && typeof (rawEntry as { id?: unknown }).id === 'string'
          ? (rawEntry as { id: string }).id
          : undefined;
        this.logger?.warn(
          { index, ...(rawId === undefined ? {} : { connection_id: rawId }), err: error },
          'skipping corrupt outbound connection entry during startup',
        );
      }
    }
    this.records = loaded;
    this.lastDiskPersistAt = Date.now();
    if (corruptCount > 0) {
      const backupPath = await backupCorruptPrivateFile(this.path, rawText);
      this.logger?.warn(
        { path: this.path, backup_path: backupPath, corrupt_count: corruptCount, loaded_count: loaded.length },
        'quarantined corrupt outbound connections store backup after partial recovery',
      );
      if (backupPath !== undefined) {
        try {
          await writePrivateFile(this.path, JSON.stringify(this.records));
          this.lastDiskPersistAt = Date.now();
        } catch (error) {
          this.logger?.warn({ path: this.path, err: error }, 'failed to persist recovered outbound connections store during startup');
        }
      }
    } else if (sanitizedCount > 0) {
      try {
        await writePrivateFile(this.path, JSON.stringify(this.records));
        this.lastDiskPersistAt = Date.now();
      } catch (error) {
        this.logger?.warn({ path: this.path, err: error }, 'failed to persist sanitized outbound connections store during startup');
      }
    }
  }
  private projectRecord(record: RemoteConnection): RemoteConnection {
    const liveSnapshot =
      record.transport === undefined && record.pinnedFingerprint !== undefined
        ? getPeerPathSnapshot(record.endpoint, record.pinnedFingerprint)
        : record.pathSnapshot;
    const activeLeases = (this.active.get(record.id)?.size ?? 0) + (this.bridgeActive.get(record.id)?.size ?? 0);
    if (liveSnapshot === undefined) {
      return { ...record, activeLeases };
    }
    return {
      ...record,
      activeLeases,
      activeTransport: liveSnapshot.carrier,
      pathSnapshot: liveSnapshot,
    };
  }
  list(): RemoteConnection[] { return this.records.map((record) => this.projectRecord(record)); }
  get(id: string): RemoteConnection {
    const record = this.records.find((entry) => entry.id === id);
    if (record === undefined) throw new AdmissionError(404, 'connection_not_found');
    return record;
  }
  async registerBridgeTarget(input: { label: string; endpoint: string; target: ConnectionIdentity; transport?: RemoteConnection['transport'] }): Promise<RemoteConnection> {
    const endpoint = input.transport === undefined ? validateEndpoint(input.endpoint) : descriptorEndpoint(input.transport);
    const id = randomUUID();
    const record: RemoteConnection = { id, label: input.label, endpoint, target: { ...input.target }, transport: input.transport, credentialRef: id, purposes: ['bridge'], enabled: true, backgroundSummary: false, state: 'offline', activeLeases: 0 };
    return this.change(async () => { this.records.push(record); return { ...record }; }, { reason: 'created', connection_id: id });
  }
  async ensurePeerBridgeTarget(input: { grantId: string; label: string; target: ConnectionIdentity; endpoint?: string }): Promise<RemoteConnection> {
    const transport: RemoteConnection['transport'] = input.endpoint === undefined ? { kind: 'peer_socket', grantId: input.grantId } : undefined;
    const endpoint = transport === undefined ? validateEndpoint(input.endpoint!) : descriptorEndpoint(transport);
    let created = false;
    return this.change(async () => {
      const canonicalGui = this.records.find((entry) => entry.purposes.includes('gui') && entry.transport === undefined && sameIdentity(entry.target, input.target))
        ?? this.records.find((entry) => entry.purposes.includes('gui') && entry.transport?.kind !== 'peer_socket' && sameIdentity(entry.target, input.target));
      if (canonicalGui !== undefined) {
        if (!canonicalGui.purposes.includes('bridge')) {
          canonicalGui.purposes = [...canonicalGui.purposes, 'bridge'];
        }
        if (transport?.kind === 'peer_socket') {
          canonicalGui.reversePeerGrantId = input.grantId;
        } else if (canonicalGui.transport === undefined) {
          const existingEndpoints = canonicalGui.endpoints ?? [canonicalGui.endpoint];
          const primary = isSyntheticRelayEndpoint(canonicalGui.endpoint, canonicalGui.relayEndpoints, canonicalGui.endpoints)
            ? undefined
            : canonicalGui.endpoint;
          const merged = mergeDirectEndpoints({
            fresh: [endpoint],
            existing: existingEndpoints,
            primary,
            pinnedFingerprint: canonicalGui.pinnedFingerprint,
          });
          if (!sameStringList(canonicalGui.endpoints, merged)) {
            canonicalGui.endpoints = merged;
            this.syncRecordCandidates(canonicalGui);
          }
        }
        return { ...canonicalGui };
      }
      const existing = this.records.find((entry) => transport?.kind === 'peer_socket' && entry.transport?.kind === 'peer_socket' && sameIdentity(entry.target, input.target)
        || entry.transport === undefined && entry.purposes.length === 1 && entry.purposes[0] === 'bridge' && entry.endpoint === endpoint && sameIdentity(entry.target, input.target));
      if (existing !== undefined) {
        existing.label = input.label;
        existing.endpoint = endpoint;
        existing.transport = transport;
        if (transport?.kind === 'peer_socket') existing.reversePeerGrantId = input.grantId;
        existing.enabled = true;
        if (existing.state === 'disabled') existing.state = 'offline';
        return { ...existing };
      }
      created = true;
      const id = randomUUID();
      const record: RemoteConnection = {
        id,
        label: input.label,
        endpoint,
        target: { ...input.target },
        transport,
        ...(transport?.kind === 'peer_socket' ? { reversePeerGrantId: input.grantId } : {}),
        credentialRef: id,
        purposes: ['bridge'],
        enabled: true,
        backgroundSummary: false,
        state: 'offline',
        activeLeases: 0,
      };
      this.records.push(record);
      return { ...record };
    }, (saved) => ({ reason: created ? 'created' : 'updated', connection_id: saved.id }));
  }
  /** Deduplicates `(homeId, hostId)` records in place, absorbing active reverse peer grants and pruning revoked ghosts. */
  async reconcileDuplicates(isGrantRevoked?: (grantId: string) => boolean): Promise<Map<string, string>> {
    const remapped = new Map<string, string>();
    let changed = false;
    await this.serialize(async () => {
      const groups = new Map<string, RemoteConnection[]>();
      for (const record of this.records) {
        const transportBucket = record.transport === undefined || record.transport.kind === 'peer_socket' ? 'direct' : record.transport.kind;
        const key = `${record.target.homeId}\0${record.target.hostId}\0${transportBucket}`;
        const list = groups.get(key) ?? [];
        list.push(record);
        groups.set(key, list);
      }
      const nextRecords: RemoteConnection[] = [];
      const rankRecord = (r: RemoteConnection): number => {
        let score = 0;
        if (r.purposes.includes('gui')) score += 100;
        if (r.transport?.kind !== 'peer_socket') score += 50;
        if (r.pinnedFingerprint !== undefined) score += 20;
        if (r.enabled) score += 5;
        return score;
      };
      for (const group of groups.values()) {
        if (group.length === 1) {
          const solo = group[0]!;
          if (solo.transport?.kind === 'peer_socket' && isGrantRevoked?.(solo.transport.grantId) === true) {
            changed = true;
            continue;
          }
          if (solo.reversePeerGrantId !== undefined && isGrantRevoked?.(solo.reversePeerGrantId) === true) {
            delete solo.reversePeerGrantId;
            changed = true;
          }
          nextRecords.push(solo);
          continue;
        }
        const sorted = [...group].toSorted((a, b) => {
          const diff = rankRecord(b) - rankRecord(a);
          if (diff !== 0) return diff;
          return (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0);
        });
        const survivor = sorted[0]!;
        const purposes = new Set(survivor.purposes);
        const directSet = new Set(survivor.endpoints ?? (survivor.transport === undefined ? [survivor.endpoint] : []));
        const relaySet = new Set(survivor.relayEndpoints ?? []);
        let reverseGrantId = survivor.reversePeerGrantId;
        if (reverseGrantId !== undefined && isGrantRevoked?.(reverseGrantId) === true) {
          reverseGrantId = undefined;
        }
        for (const dup of sorted.slice(1)) {
          changed = true;
          remapped.set(dup.id, survivor.id);
          for (const p of dup.purposes) purposes.add(p);
          if (dup.transport === undefined) {
            directSet.add(dup.endpoint);
            for (const ep of dup.endpoints ?? []) directSet.add(ep);
          }
          for (const rel of dup.relayEndpoints ?? []) relaySet.add(rel);
          const candidateGrant = dup.reversePeerGrantId ?? (dup.transport?.kind === 'peer_socket' ? dup.transport.grantId : undefined);
          if (candidateGrant !== undefined && isGrantRevoked?.(candidateGrant) !== true) {
            reverseGrantId = candidateGrant;
          }
        }
        survivor.purposes = [...purposes];
        if (relaySet.size > 0) {
          survivor.relayEndpoints = mergeRelayEndpoints({ existing: [...relaySet] });
        }
        if (survivor.transport === undefined && directSet.size > 0) {
          const primary = isSyntheticRelayEndpoint(survivor.endpoint, survivor.relayEndpoints, survivor.endpoints)
            ? undefined
            : survivor.endpoint;
          survivor.endpoints = mergeDirectEndpoints({
            existing: [...directSet],
            primary,
            pinnedFingerprint: survivor.pinnedFingerprint,
          });
        }
        if (reverseGrantId !== undefined) {
          survivor.reversePeerGrantId = reverseGrantId;
        } else {
          delete survivor.reversePeerGrantId;
        }
        this.syncRecordCandidates(survivor);
        nextRecords.push(survivor);
      }
      if (changed) {
        this.records = nextRecords;
        const revision = this.summaryRevision;
        await writePrivateFile(this.path, JSON.stringify(this.records));
        this.lastDiskPersistAt = Date.now();
        this.persistedSummaryRevision = Math.max(this.persistedSummaryRevision, revision);
        this.noteSummaryScheduleDirty();
        for (const listener of this.changeListeners) listener({ reason: 'updated' });
      }
    });
    return remapped;
  }
  /** Merges freshly advertised direct/relay endpoints and evicts pooled sockets when `bootEpoch` changes. */
  mergeAdvertisedEndpoints(
    id: string,
    update: { readonly directEndpoints?: readonly string[]; readonly relayEndpoints?: readonly string[]; readonly bootEpoch?: string },
  ): boolean {
    const record = this.records.find((entry) => entry.id === id);
    if (record === undefined || record.transport !== undefined) return false;
    let bootChanged = false;
    if (update.bootEpoch !== undefined && update.bootEpoch.trim() !== '') {
      const nextBoot = update.bootEpoch.trim();
      const prevBoot = this.bootEpochs.get(id);
      this.bootEpochs.set(id, nextBoot);
      if (prevBoot !== undefined && prevBoot !== nextBoot) {
        bootChanged = true;
        evictPinnedAgent(record.endpoint, record.pinnedFingerprint);
        this.invalidateProof(id);
      }
    }
    const validDirect: string[] = [];
    for (const raw of update.directEndpoints ?? []) {
      try {
        const normalized = validateEndpoint(raw);
        if (record.pinnedFingerprint === undefined && new URL(normalized).protocol === 'https:') continue;
        const effective = record.pinnedFingerprint === undefined
          ? normalized
          : upgradeEndpointForTlsPin(normalized, record.pinnedFingerprint);
        if (!validDirect.includes(effective)) validDirect.push(effective);
      } catch {}
    }
    const validRelay: string[] = [];
    if (record.pinnedFingerprint !== undefined) {
      for (const raw of update.relayEndpoints ?? []) {
        const normalized = normalizeRelayEndpoint(raw);
        if (normalized !== undefined && !validRelay.includes(normalized)) validRelay.push(normalized);
      }
    }
    let routesChanged = false;
    if (validDirect.length > 0) {
      const currentDirect = record.endpoints ?? [record.endpoint];
      const primary = isSyntheticRelayEndpoint(
        record.endpoint,
        validRelay.length > 0 ? validRelay : record.relayEndpoints,
        record.endpoints,
      )
        ? undefined
        : record.endpoint;
      const mergedDirect = mergeDirectEndpoints({
        fresh: validDirect,
        existing: currentDirect,
        primary,
        pinnedFingerprint: record.pinnedFingerprint,
        replaceSameHost: true,
      });
      if (!sameStringList(currentDirect, mergedDirect)) {
        record.endpoints = mergedDirect;
        routesChanged = true;
      }
    }
    if (validRelay.length > 0) {
      const mergedRelay = mergeRelayEndpoints({
        fresh: validRelay,
        existing: record.relayEndpoints,
      });
      if (!sameStringList(record.relayEndpoints, mergedRelay)) {
        record.relayEndpoints = mergedRelay;
        routesChanged = true;
      }
    }
    if (routesChanged || bootChanged) {
      this.connectCooldowns.delete(id);
      this.reversePreferredUntil.delete(id);
      this.syncRecordCandidates(record);
      if (routesChanged) {
        this.summaryRevision += 1;
      }
      this.noteSummaryScheduleDirty(id);
    }
    return routesChanged || bootChanged;
  }
  /** Marks a peer record live and heals endpoints immediately when its reverse `peer_socket` attaches. */
  noteReversePeerAttached(grantId: string, advertisement?: PeerBridgeAdvertisement): void {
    if (this.stopped) return;
    const record = this.records.find((entry) => entry.reversePeerGrantId === grantId || (entry.transport?.kind === 'peer_socket' && entry.transport.grantId === grantId));
    if (record === undefined || !record.enabled || record.state === 'identity_changed' || record.state === 'authentication_required') return;
    if (advertisement !== undefined) {
      this.mergeAdvertisedEndpoints(record.id, advertisement);
    }
    this.connectCooldowns.delete(record.id);
    this.failureStrikes.delete(record.id);
    const now = Date.now();
    if (!isHealthyState(record.state)) {
      record.state = 'online';
      record.activeTransport = 'peer_socket';
      record.activeEndpoint = `peer://${encodeURIComponent(grantId)}`;
      record.lastConnectedAt = now;
      delete record.lastError;
      delete record.failureSinceAt;
      delete record.nextRetryAt;
      this.lastSummaryAttempt.delete(record.id);
      void this.change(async () => undefined, { reason: 'state_changed', connection_id: record.id }).catch(() => {});
    }
    if (record.purposes.includes('gui') && record.backgroundSummary) {
      void this.pollSummaries().catch(() => {});
    }
  }
  /** Updates transport diagnostics when the last reverse `peer_socket` for `grantId` detaches. */
  noteReversePeerDetached(grantId: string): void {
    if (this.stopped) return;
    const record = this.records.find((entry) => entry.reversePeerGrantId === grantId || (entry.transport?.kind === 'peer_socket' && entry.transport.grantId === grantId));
    if (record === undefined || !record.enabled) return;
    if (record.activeTransport !== 'peer_socket') return;
    delete record.activeTransport;
    delete record.activeEndpoint;
    if (record.transport?.kind === 'peer_socket') {
      record.state = 'offline';
      void this.change(async () => undefined, { reason: 'state_changed', connection_id: record.id }).catch(() => {});
    } else if (isHealthyState(record.state)) {
      record.state = 'reconnecting';
      record.failureSinceAt = record.failureSinceAt ?? Date.now();
      record.retryAttempt = (record.retryAttempt ?? 0) + 1;
      record.nextRetryAt = Date.now();
      this.lastSummaryAttempt.delete(record.id);
      void this.change(async () => undefined, { reason: 'state_changed', connection_id: record.id }).catch(() => {});
      if (record.purposes.includes('gui') && record.backgroundSummary) {
        void this.pollSummaries().catch(() => {});
      }
    }
  }
  async registerSsh(input: SshConnectionRegisterInput, signal: AbortSignal, bridge?: SshPairBridge): Promise<RemoteConnection> {
    if (this.ssh === undefined) throw new AdmissionError(503, 'ssh_transport_unavailable');
    return this.ssh.withOwner(input.planId, async (owner) => {
      signal.throwIfAborted();
      const transport = { kind: 'ssh', profile: owner.profile } as const;
      if (input.purpose === 'bridge') return this.registerBridgeTarget({ label: input.label, endpoint: sshEndpoint(owner.profile), target: owner.target, transport });
      const id = randomUUID();
      const base = { id, label: input.label, endpoint: sshEndpoint(owner.profile), transport, target: owner.target, credentialRef: id, enabled: true, backgroundSummary: input.backgroundSummary, state: 'online' as const, lastConnectedAt: Date.now(), activeLeases: 0 };
      if (bridge !== undefined) {
        const envelope = await this.jsonRequest(owner.endpoint + '/api/remote-connections/inbound/peer-grant', { method: 'POST', headers: { authorization: `Bearer ${owner.localOwnerToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ source: this.identity, label: input.label, sourceWorkspaces: bridge.sourceWorkspaces, requestBridge: true, bridgeOperations: bridge.bridgeOperations, ...(input.enableInbound ? {} : { enableInbound: false }) }), signal }, 65536) as { code: number; data: unknown };
        if (envelope.code !== 0) throw new AdmissionError(409, 'connection_provision_failed');
        const issued = peerGrantResultSchema.parse(envelope.data);
        if (!sameIdentity(issued.target, owner.target)) throw new AdmissionError(409, 'identity_changed');
        const bundles = issued.bridge ?? [];
        const record: RemoteConnection = { ...base, purposes: bundles.length > 0 ? ['gui', 'bridge'] : ['gui'] };
        let stored = false;
        try {
          const saved = await this.storeGui(record, { ownerToken: issued.peerToken, grant: issued.peerToken, grantId: issued.grantId, revision: issued.revision }, input.label);
          stored = true;
          for (const bundle of bundles) await bridge.install(saved.id, bundle, issued.grantId, bridge.borrowTools);
          return saved;
        } catch (error) {
          if (stored || error instanceof PairingBridgeRetirementError) throw error;
          try {
            await this.jsonRequest(owner.endpoint + '/api/remote-connections/inbound/grants/' + issued.grantId + '/revoke', { method: 'POST', headers: { authorization: `Bearer ${owner.localOwnerToken}` }, signal }, 8192);
            for (const bundle of bundles) await this.jsonRequest(owner.endpoint + '/api/thread-bridges/inbound/' + bundle.grant.id + '/revoke', { method: 'POST', headers: { authorization: `Bearer ${owner.localOwnerToken}` }, signal }, 8192);
          } catch { throw new AdmissionError(500, `connection_store_failed_revoke_remote_grant:${issued.grantId}`); }
          throw error instanceof AdmissionError ? error : new AdmissionError(500, 'connection_store_failed_new_grant_revoked');
        }
      }
      const envelope = await this.jsonRequest(owner.endpoint + '/api/remote-connections/provision', { method: 'POST', headers: { authorization: `Bearer ${owner.localOwnerToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ source: this.identity, target: owner.target, label: input.label, enableInbound: input.enableInbound }), signal }, 65536) as { code: number; data: unknown };
      if (envelope.code !== 0) throw new AdmissionError(409, 'connection_provision_failed');
      const issued = connectionProvisionResultSchema.parse(envelope.data);
      if (!sameIdentity(issued.target, owner.target)) throw new AdmissionError(409, 'identity_changed');
      try { return await this.storeGui({ ...base, purposes: ['gui'] }, { ownerToken: issued.ownerToken, grant: issued.grant, grantId: issued.grantId, revision: issued.revision }, input.label); }
      catch (error) {
        if (error instanceof PairingBridgeRetirementError) throw error;
        try { await this.jsonRequest(owner.endpoint + '/api/remote-connections/inbound/grants/' + issued.grantId + '/revoke', { method: 'POST', headers: { authorization: `Bearer ${owner.localOwnerToken}` }, signal }, 8192); }
        catch { throw new AdmissionError(500, `connection_store_failed_revoke_remote_grant:${issued.grantId}`); }
        throw new AdmissionError(500, 'connection_store_failed_new_grant_revoked');
      }
    }, signal);
  }
  private async hasPeerCredential(record: RemoteConnection): Promise<boolean> {
    try {
      await this.secrets.read<Credential>({ connectionId: record.credentialRef, purpose: 'gui' });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  async storePeer(record: RemoteConnection, credential: Credential, label?: string, ccpTunnelProcess?: CcpTunnelProcess): Promise<RemoteConnection> { return this.storeGui(record, credential, label, 'paired', ccpTunnelProcess); }
  private async storeGui(record: RemoteConnection, credential: Credential, label?: string, reason?: RemoteConnectionChange['reason'], ccpTunnelProcess?: CcpTunnelProcess): Promise<RemoteConnection> {
    return this.serialize(async () => {
      let existing = this.records.find((entry) => entry.purposes.includes('gui') && sameIdentity(entry.target, record.target));
      if (existing === undefined) {
        for (const entry of this.records) {
          if ((entry.transport === undefined || entry.transport.kind === 'ccp_tunnel') && sameIdentity(entry.target, record.target) && await this.hasPeerCredential(entry)) {
            existing = entry;
            break;
          }
        }
      }
      if (existing?.pinnedFingerprint !== undefined && (record.transport === undefined || record.transport.kind === 'ccp_tunnel') && record.pinnedFingerprint === undefined) throw new AdmissionError(409, 'connection_requires_tls');
      const peerSocketSibling = this.records.find((entry) => entry !== existing && entry.transport?.kind === 'peer_socket' && sameIdentity(entry.target, record.target));
      const inheritedReverseGrantId = record.reversePeerGrantId
        ?? existing?.reversePeerGrantId
        ?? peerSocketSibling?.reversePeerGrantId
        ?? (peerSocketSibling?.transport?.kind === 'peer_socket' ? peerSocketSibling.transport.grantId : undefined);
      const mergedPurposes: RemoteConnection['purposes'] = peerSocketSibling !== undefined && !record.purposes.includes('bridge')
        ? [...record.purposes, 'bridge']
        : record.purposes;
      const saved: RemoteConnection = existing === undefined
        ? {
            ...record,
            purposes: mergedPurposes,
            ...(inheritedReverseGrantId === undefined ? {} : { reversePeerGrantId: inheritedReverseGrantId }),
          }
        : {
            ...record,
            id: existing.id,
            credentialRef: existing.credentialRef,
            purposes: mergedPurposes,
            ...(inheritedReverseGrantId === undefined ? {} : { reversePeerGrantId: inheritedReverseGrantId }),
            label: label?.trim() || existing.label,
            backgroundSummary: existing.purposes.includes('gui') === record.purposes.includes('gui') ? existing.backgroundSummary : record.backgroundSummary,
          };
      if (saved.transport === undefined) {
        if (saved.relayEndpoints !== undefined && saved.relayEndpoints.length > 0) {
          saved.relayEndpoints = mergeRelayEndpoints({ fresh: saved.relayEndpoints });
        }
        if (saved.endpoints !== undefined && saved.endpoints.length > 0) {
          const primary = isSyntheticRelayEndpoint(saved.endpoint, saved.relayEndpoints, saved.endpoints)
            ? undefined
            : saved.endpoint;
          saved.endpoints = mergeDirectEndpoints({
            existing: saved.endpoints,
            primary,
            pinnedFingerprint: saved.pinnedFingerprint,
          });
        }
      }
      const ref = { connectionId: saved.credentialRef, purpose: 'gui' } as const;
      const previous = existing === undefined ? undefined : await this.secrets.read<Credential>(ref).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      this.replacing.add(saved.id);
      this.epochs.set(saved.id, this.credentialEpoch(saved.id) + 1);
      if (existing !== undefined) { this.stop(saved.id); this.lastSummaryAttempt.delete(saved.id); }
      try {
        await this.secrets.write(ref, credential);
        const baseList = existing === undefined ? [...this.records, saved] : this.records.map((entry) => entry === existing ? saved : entry);
        const next = peerSocketSibling === undefined ? baseList : baseList.filter((entry) => entry !== peerSocketSibling);
        const revision = this.summaryRevision;
        try {
          await writePrivateFile(this.path, JSON.stringify(next));
          this.lastDiskPersistAt = Date.now();
          this.persistedSummaryRevision = Math.max(this.persistedSummaryRevision, revision);
        } catch (error) {
          if (previous === undefined) await this.secrets.remove(ref);
          else await this.secrets.write(ref, previous);
          throw error;
        }
        this.records = next;
        if (previous !== undefined) {
          try { await this.retirePairingBridges?.(saved.id, previous.grantId); }
          catch { throw new PairingBridgeRetirementError(); }
        }
      } finally { this.replacing.delete(saved.id); }
      if (ccpTunnelProcess !== undefined && saved.transport?.kind === 'ccp_tunnel') {
        this.ccpTunnel?.adoptTunnel(
          { id: saved.id, target: saved.target, pinnedFingerprint: saved.pinnedFingerprint, transport: saved.transport },
          ccpTunnelProcess,
        );
      }
      this.syncRecordCandidates(saved);
      this.summaryBackoffMs.delete(saved.id);
      this.lastSummaryAttempt.delete(saved.id);
      this.noteSummaryScheduleDirty(saved.id);
      for (const listener of this.changeListeners) listener({ reason: reason ?? (existing === undefined ? 'created' : 'updated'), connection_id: saved.id });
      return { ...saved };
    });
  }
  async add(input: ConnectionAddInput): Promise<RemoteConnection> {
    const endpoint = validateEndpoint(input.endpoint);
    const pinnedFingerprint = this.records.find((entry) => entry.purposes.includes('gui') && sameIdentity(entry.target, input.target))?.pinnedFingerprint;
    await this.provePeer(endpoint, input.target, { grant: input.invitation }, undefined, pinnedFingerprint, 'invited');
    const claimed = await this.jsonRequest(endpoint + '/api/remote-connections/claim', { method: 'POST', headers: { authorization: `Bearer ${input.ownerToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ invitation: input.invitation, source: this.identity }) }, 8192, pinnedFingerprint) as { code: number; msg: string; data: { grant: string; grantId: string; revision: number; target: ConnectionIdentity } };
    if (claimed.code !== 0 || !claimed.data || !sameIdentity(claimed.data.target, input.target) || typeof claimed.data.grant !== 'string') throw new AdmissionError(401, 'connection_claim_failed');
    const id = randomUUID();
    const record: RemoteConnection = { id, label: input.label, endpoint, pinnedFingerprint, target: input.target, credentialRef: id, enabled: true, purposes: ['gui'], backgroundSummary: input.backgroundSummary, state: 'online', lastConnectedAt: Date.now(), activeLeases: 0 };
    const credential = { ownerToken: input.ownerToken, ...claimed.data };
    try { return await this.storeGui(record, credential, input.label); }
    catch (error) {
      if (!(error instanceof PairingBridgeRetirementError)) await this.cancelClaim(endpoint, record.target, credential, pinnedFingerprint);
      throw error;
    }
  }
  async remove(id: string): Promise<void> {
    await this.change(async () => {
      const record = this.get(id);
      this.stop(id);
      if (record.transport === undefined && record.pinnedFingerprint !== undefined) {
        clearPinnedCandidateRoutes(record.endpoint, record.pinnedFingerprint);
      }
      this.records = this.records.filter((entry) => entry !== record);
      await Promise.all(['gui', 'bridge'].map((purpose) => this.secrets.remove({ connectionId: record.credentialRef, purpose: purpose as 'gui' | 'bridge' })));
    }, { reason: 'deleted', connection_id: id });
  }
  async enable(id: string, enabled: boolean): Promise<RemoteConnection> {
    return this.change(async () => { const record = this.get(id); record.enabled = enabled; this.connectCooldowns.delete(id); if (!enabled) { this.stop(id); record.state = 'disabled'; } else { record.state = 'offline'; delete record.lastError; } return { ...record }; }, { reason: 'state_changed', connection_id: id });
  }
  async retry(id: string): Promise<RemoteConnection> {
    const record = this.get(id); if (!record.enabled) throw new AdmissionError(403, 'connection_disabled');
    if (!record.purposes.includes('gui') && ((record.transport !== undefined && record.transport.kind !== 'ccp_tunnel') || !(await this.hasPeerCredential(record)))) throw new AdmissionError(403, 'gui_connection_required');
    const epoch = this.credentialEpoch(id);
    this.connectCooldowns.delete(id);
    this.p2pCooldownUntil.delete(id);
    delete record.retryAttempt;
    delete record.nextRetryAt;
    this.stop(id, 'gui'); delete record.lastError;
    const lease = this.lease(id, AbortSignal.timeout(15000));
    try {
      await this.connect(id, lease.signal, true, lease.signal, false);
      await this.change(async () => undefined, { reason: 'state_changed', connection_id: id, retried: true });
      return { ...record };
    } catch (error) {
      this.failed(id, error, epoch);
      throw error;
    } finally { lease.release(); }
  }
  async verifyFingerprint(id: string): Promise<RemoteConnection> {
    return this.change(async () => {
      const record = this.get(id);
      record.pinnedFingerprint = record.pinnedFingerprint ?? record.fingerprintToVerify;
      delete record.fingerprintToVerify;
      this.connectCooldowns.delete(id);
      this.syncRecordCandidates(record);
      return { ...record };
    }, { reason: 'updated', connection_id: id });
  }
  async ensureBridgePurpose(id: string): Promise<void> {
    let added = false;
    await this.change(async () => {
      const record = this.get(id);
      if (!record.purposes.includes('bridge')) {
        record.purposes = [...record.purposes, 'bridge'];
        added = true;
      }
    }, () => added ? { reason: 'updated', connection_id: id } : undefined);
  }
  private readonly bridgeActive = new Map<string, Set<AbortController>>();
  resolveTransport(id: string): ConnectionTransport {
    const record = this.get(id);
    if (!record.enabled || record.state === 'identity_changed') throw new AdmissionError(409, record.lastError ?? 'connection_disabled');
    return { id: record.id, endpoint: record.endpoint, target: { ...record.target }, pinnedFingerprint: record.pinnedFingerprint };
  }
  private readonly transports = new WeakMap<AbortSignal, Map<string, Promise<ConnectionTransport>>>();
  async acquireTransport(id: string, signal: AbortSignal, purpose: 'gui' | 'bridge' = 'gui'): Promise<ConnectionTransport> {
    const record = this.get(id); const epoch = this.credentialEpoch(id);
    this.requireEpoch(id, epoch); this.resolveTransport(id); signal.throwIfAborted();
    const leases = (purpose === 'gui' ? this.active : this.bridgeActive).get(id);
    if (![...leases ?? []].some((lease) => lease.signal === signal)) throw new AdmissionError(409, 'connection_lease_required');
    const transportSpec = record.transport;
    if (transportSpec?.kind === 'ccp_tunnel') {
      if (this.ccpTunnel === undefined) throw new AdmissionError(503, 'ccp_tunnel_transport_unavailable');
      const resolved = await this.ccpTunnel.acquire(
        { id: record.id, target: record.target, pinnedFingerprint: record.pinnedFingerprint, transport: transportSpec },
        signal,
      );
      signal.throwIfAborted();
      if (!sameIdentity(resolved.target, record.target)) {
        const err = new AdmissionError(409, 'identity_changed');
        this.failed(id, err, epoch);
        throw err;
      }
      return { id, endpoint: validateEndpoint(resolved.endpoint), target: { ...resolved.target }, pinnedFingerprint: record.pinnedFingerprint };
    }
    if (transportSpec?.kind === 'ssh') {
      if (this.ssh === undefined) throw new AdmissionError(503, 'ssh_transport_unavailable');
      if (this.ssh.hasActiveSlot?.(id) !== true) {
        const cooldown = this.connectCooldowns.get(id);
        if (cooldown !== undefined && Date.now() < cooldown.until) {
          const err = new AdmissionError(cooldown.status, cooldown.reason);
          this.cooldownHitErrors.add(err);
          throw err;
        }
      }
      try {
        const acquirePromise = this.ssh.acquire({ id: record.id, target: record.target, transport: transportSpec }, signal, purpose);
        if (purpose === 'gui') {
          const liveSummary = this.summaryLeases.get(id);
          if (liveSummary !== undefined && liveSummary.signal !== signal && !liveSummary.signal.aborted && this.hasActiveGuiLease(id, liveSummary.signal)) {
            this.ssh.attachLease?.(id, liveSummary.signal, 'gui');
          }
        }
        const transport = await acquirePromise;
        signal.throwIfAborted();
        if (!sameIdentity(transport.target, record.target)) throw new AdmissionError(409, 'identity_changed');
        return { id, endpoint: validateEndpoint(transport.endpoint), target: { ...transport.target } };
      } catch (error) {
        if (!signal.aborted && !this.isCooldownHit(error) && !this.isPendingSshOpenTimeout(id, error)) {
          this.recordConnectCooldown(id, error, true);
        }
        if (error instanceof AdmissionError && error.reason === 'identity_changed') this.failed(id, error, epoch);
        throw error;
      }
    }
    const pending = this.transports.get(signal) ?? new Map<string, Promise<ConnectionTransport>>(); this.transports.set(signal, pending);
    const key = `${id}:${purpose}`;
    let acquired = pending.get(key);
    if (acquired === undefined) {
      acquired = (async () => {
        if (transportSpec === undefined || transportSpec.kind === 'peer_socket') return this.resolveTransport(id);
        try {
          if (this.resolveLocal === undefined) throw new AdmissionError(503, 'local_space_transport_unavailable');
          const transport = await this.resolveLocal(transportSpec.localSpaceId, record.target, signal);
          signal.throwIfAborted();
          if (!sameIdentity(transport.target, record.target)) throw new AdmissionError(409, 'identity_changed');
          return { id, endpoint: validateEndpoint(transport.endpoint), target: { ...transport.target } };
        } catch (error) { if (error instanceof AdmissionError && error.reason === 'identity_changed') this.failed(id, error, epoch); throw error; }
      })();
      pending.set(key, acquired);
      const settled = acquired;
      settled.catch(() => { if (pending.get(key) === settled) pending.delete(key); });
    }
    return acquired;
  }
  lease(id: string, parent?: AbortSignal, purpose: 'gui' | 'bridge' = 'gui'): ConnectionLease {
    const record = this.get(id);
    if (this.stopped || !record.enabled || record.state === 'identity_changed') throw new AdmissionError(409, record.lastError ?? 'connection_paused');
    const controller = new AbortController();
    const abort = (): void => controller.abort(parent?.reason);
    parent?.addEventListener('abort', abort, { once: true }); if (parent?.aborted) abort();
    const leases = purpose === 'bridge' ? this.bridgeActive : this.active;
    const set = leases.get(id) ?? new Set<AbortController>(); set.add(controller); leases.set(id, set);
    let released = false;
    return { signal: controller.signal, release: () => {
      if (released) return; released = true; parent?.removeEventListener('abort', abort); set.delete(controller); if (set.size === 0 && leases.get(id) === set) leases.delete(id);
      controller.abort(new AdmissionError(409, 'connection_released'));
    } };
  }
  activeCount(): number {
    const leaseCount = [...this.active.values(), ...this.bridgeActive.values()].reduce((sum, set) => sum + set.size, 0);
    if (this.stopped) return leaseCount;
    return leaseCount + this.records.filter((r) => r.enabled && r.backgroundSummary && !['authentication_required', 'identity_changed'].includes(r.state)).length;
  }
  interactiveActiveCount(): number {
    const summarySignals = new Set<AbortSignal>();
    for (const lease of this.summaryLeases.values()) summarySignals.add(lease.signal);
    let count = 0;
    for (const controllers of this.active.values()) {
      for (const controller of controllers) {
        if (summarySignals.has(controller.signal)) continue;
        count += 1;
      }
    }
    for (const controllers of this.bridgeActive.values()) count += controllers.size;
    return count;
  }
  async close(): Promise<void> {
    this.stopped = true;
    this.timersStarted = false;
    if (this.summaryTimer !== undefined) {
      clearTimeout(this.summaryTimer);
      this.summaryTimer = undefined;
    }
    if (this.wakeTimer !== undefined) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
    }
    if (this.netDebounceTimer !== undefined) {
      clearTimeout(this.netDebounceTimer);
      this.netDebounceTimer = undefined;
    }
    this.summaryBackoffMs.clear();
    for (const id of new Set([...this.active.keys(), ...this.bridgeActive.keys(), ...this.summaryLeases.keys()])) this.stop(id);
    this.verified.clear();
    this.failureStrikes.clear();
    this.connectCooldowns.clear();
    this.inflightReadForwards.clear();
    this.rttHistory.clear();
    this.stableHealthySince.clear();
    this.bootEpochs.clear();
    for (const controller of this.p2pUpgradesInFlight.values()) controller.abort(new Error('manager closed'));
    this.p2pUpgradesInFlight.clear();
    this.p2pCooldownUntil.clear();
    this.p2pPromotedAt.clear();
    clearPinnedCandidateRoutes();
    closePinnedAgents();
    await this.ssh?.close();
    await this.ccpTunnel?.close();
    await this.serialize(async () => {
      if (this.summaryRevision <= this.persistedSummaryRevision) return;
      const revision = this.summaryRevision;
      try {
        await writePrivateFile(this.path, JSON.stringify(this.records));
        this.lastDiskPersistAt = Date.now();
        this.persistedSummaryRevision = Math.max(this.persistedSummaryRevision, revision);
      } catch (error) {
        this.logger?.warn({ err: error }, 'failed to persist outbound connection summary on close');
      }
    });
    await this.tail;
  }
  stop(id: string, purpose?: 'gui' | 'bridge', abortReason?: AdmissionError): void {
    const record = this.records.find((entry) => entry.id === id);
    if (purpose !== 'bridge') {
      this.stopSummary(id);
      this.invalidateProof(id);
      this.failureStrikes.delete(id);
      this.connectCooldowns.delete(id);
    }
    if (purpose === undefined && record?.pinnedFingerprint !== undefined) {
      this.cancelP2pUpgrade(id);
      this.p2pPromotedAt.delete(id);
      demoteP2pRoute(record.endpoint, record.pinnedFingerprint, undefined, false);
      evictPinnedAgent(record.endpoint, record.pinnedFingerprint);
    }
    const reason = abortReason ?? new AdmissionError(409, 'connection_stopped');
    for (const leases of purpose === 'gui' ? [this.active] : purpose === 'bridge' ? [this.bridgeActive] : [this.active, this.bridgeActive]) {
      const set = leases.get(id); leases.delete(id); for (const controller of set ?? []) controller.abort(reason);
    }
    this.ssh?.stop(id, purpose);
    if (purpose === undefined) this.ccpTunnel?.stop(id);
  }
  notePeerSuccess(id: string, epoch = this.credentialEpoch(id), rttMs?: number, transportOverride?: { activeTransport: ActiveTransport; activeEndpoint: string }): void {
    if (epoch !== this.credentialEpoch(id) || this.replacing.has(id) || this.stopped) return;
    this.failureStrikes.delete(id);
    this.connectCooldowns.delete(id);
    const now = Date.now();
    const cached = this.verified.get(id);
    if (cached !== undefined && cached.epoch === epoch && now - cached.provedAt < VERIFIED_HANDSHAKE_MAX_AGE_MS) {
      cached.verifiedAt = now;
    }
    const record = this.records.find((entry) => entry.id === id);
    if (record !== undefined && record.enabled) {
      const previousState = record.state;
      const nextState = rttMs !== undefined
        ? this.resolveHealthyState(id, rttMs)
        : (record.state === 'degraded' ? 'degraded' : 'online');
      const transportMeta = transportOverride ?? resolveRecordTransportMeta(record);
      record.activeTransport = transportMeta.activeTransport;
      record.activeEndpoint = redactEndpointForDisplay(transportMeta.activeEndpoint);
      if ('pathSnapshot' in transportMeta && transportMeta.pathSnapshot !== undefined) {
        record.pathSnapshot = transportMeta.pathSnapshot;
      }
      record.lastConnectedAt = now;
      delete record.lastError;
      delete record.failureSinceAt;
      delete record.nextRetryAt;
      const stableSince = this.stableHealthySince.get(id) ?? now;
      this.stableHealthySince.set(id, stableSince);
      if (record.retryAttempt !== undefined && now - stableSince >= STABLE_RETRY_RESET_MS) {
        delete record.retryAttempt;
      }
      if (record.state !== nextState) {
        record.state = nextState;
        this.noteSummaryScheduleDirty(id);
        void this.change(async () => undefined, { reason: 'state_changed', connection_id: id }).catch(() => {});
      } else if (previousState === 'offline' || previousState === 'reconnecting') {
        this.noteSummaryScheduleDirty(id);
        void this.change(async () => undefined, { reason: 'state_changed', connection_id: id }).catch(() => {});
      }
      if (transportOverride === undefined) {
        this.maybeTriggerP2pUpgrade(id);
      }
    }
  }
  recordTransportStrike(id: string, error: unknown, epoch = this.credentialEpoch(id)): void {
    const record = this.records.find((entry) => entry.id === id);
    if (epoch !== this.credentialEpoch(id) || this.replacing.has(id) || record === undefined || !record.enabled || this.stopped || record.state === 'identity_changed') return;
    if (this.isCooldownHit(error) || this.isPendingSshOpenTimeout(id, error)) return;
    if (typeof error === 'object' && error !== null) {
      if (this.countedStrikeErrors.has(error)) return;
      this.countedStrikeErrors.add(error);
    }
    if (isImmediateFailureError(error) || record.state === 'offline' || record.state === 'authentication_required') {
      this.failed(id, error, epoch);
      return;
    }
    const strikes = (this.failureStrikes.get(id) ?? 0) + 1;
    this.failureStrikes.set(id, strikes);
    const cached = this.verified.get(id);
    const generation = this.invalidateProof(id);
    this.stableHealthySince.delete(id);
    if (strikes >= TRANSPORT_OFFLINE_STRIKES) {
      this.failed(id, error, epoch);
      return;
    }
    const now = Date.now();
    const previousState = record.state;
    const nextAttempt = (record.retryAttempt ?? 0) + 1;
    record.state = 'reconnecting';
    record.failureSinceAt = record.failureSinceAt ?? now;
    record.retryAttempt = nextAttempt;
    record.nextRetryAt = now + computeReconnectDelayMs(nextAttempt - 1);
    record.lastError = error instanceof Error ? error.message : 'connection_failed';
    this.summaryBackoffMs.delete(id);
    this.scheduleNextSummaryPoll();
    this.scheduleWakeCheck();
    if (previousState !== 'reconnecting') {
      void this.change(async () => undefined, { reason: 'state_changed', connection_id: id }).catch(() => {});
    }
    if (this.healthProbes.has(id)) return;
    const probe = (async () => {
      try {
        const credential = cached?.epoch === epoch
          ? cached.credential
          : await this.secrets.read<Credential>({ connectionId: record.credentialRef, purpose: 'gui' });
        const endpoint = cached?.epoch === epoch ? cached.endpoint : record.endpoint;
        if (!endpoint.startsWith('http://') && !endpoint.startsWith('https://')) return;
        const startedAt = performance.now();
        const handshake = await this.provePeer(endpoint, record.target, credential, AbortSignal.timeout(PROVE_PEER_TIMEOUT_MS), record.pinnedFingerprint);
        if (this.credentialEpoch(id) === epoch && this.proofGeneration(id) === generation && !this.replacing.has(id) && !this.stopped) {
          const provedAt = Date.now();
          const rttMs = Math.max(1, Math.round(performance.now() - startedAt));
          this.verified.set(id, { epoch, endpoint, pinnedFingerprint: record.pinnedFingerprint, credential, verifiedAt: provedAt, provedAt });
          record.rttMs = rttMs;
          this.mergeAdvertisedEndpoints(id, handshake);
          this.notePeerSuccess(id, epoch, rttMs);
        }
      } catch (probeError) {
        if (this.proofGeneration(id) === generation && (isImmediateFailureError(probeError) || (this.failureStrikes.get(id) ?? 0) >= 2)) {
          this.failed(id, probeError, epoch);
        }
      }
    })();
    this.healthProbes.set(id, probe);
    void probe.finally(() => {
      if (this.healthProbes.get(id) === probe) this.healthProbes.delete(id);
    });
  }
  async connect(id: string, signal: AbortSignal, forceProve = false, deadlineSignal = signal, recordStrike = true): Promise<{ record: RemoteConnection; credential: Credential; transport: ConnectionTransport; fromCache: boolean }> {
    const record = this.get(id); const epoch = this.credentialEpoch(id);
    this.requireEpoch(id, epoch);
    if (!record.enabled || record.state === 'identity_changed') throw new AdmissionError(409, record.lastError ?? 'connection_paused');
    if (!record.purposes.includes('gui') && record.transport !== undefined && record.transport.kind !== 'ccp_tunnel') throw new AdmissionError(403, 'gui_connection_required');
    let transportEndpoint: string | undefined;
    try {
      const transportPromise = this.acquireTransport(id, signal, 'gui');
      void transportPromise.catch((lateError: unknown) => {
        if (deadlineSignal !== signal && deadlineSignal.aborted && !signal.aborted && this.credentialEpoch(id) === epoch && !this.stopped) {
          this.recordConnectCooldown(id, lateError, record.transport?.kind === 'ssh');
          if (!(lateError instanceof AdmissionError && lateError.reason === 'gui_connection_required')) {
            this.recordTransportStrike(id, lateError, epoch);
          }
        }
      });
      const transport = deadlineSignal === signal
        ? await transportPromise
        : await raceSignal(transportPromise, deadlineSignal);
      transportEndpoint = transport.endpoint;
      deadlineSignal.throwIfAborted();
      this.requireEpoch(id, epoch);
      const cached = forceProve ? undefined : this.verified.get(id);
      const now = Date.now();
      if (
        cached !== undefined
        && isHealthyState(record.state)
        && cached.epoch === epoch
        && cached.endpoint === transport.endpoint
        && cached.pinnedFingerprint === record.pinnedFingerprint
        && now - cached.verifiedAt < VERIFIED_HANDSHAKE_TTL_MS
        && now - cached.provedAt < VERIFIED_HANDSHAKE_MAX_AGE_MS
      ) {
        return { record, credential: cached.credential, transport, fromCache: true };
      }
      const generation = this.proofGeneration(id);
      const flightKey = `${id}:${epoch}:${generation}:${transport.endpoint}:${record.pinnedFingerprint ?? ''}`;
      let flight = forceProve ? undefined : this.proveFlights.get(flightKey);
      if (flight === undefined && !forceProve) {
        const cooldown = this.connectCooldowns.get(id);
        if (cooldown !== undefined) {
          if (now < cooldown.until) {
            const err = new AdmissionError(cooldown.status, cooldown.reason);
            this.cooldownHitErrors.add(err);
            throw err;
          }
        }
      }
      if (flight === undefined) {
        const startedAt = performance.now();
        flight = (async () => {
          const loaded = await this.secrets.read<Credential>({ connectionId: record.credentialRef, purpose: 'gui' }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' && !record.purposes.includes('gui')) {
              throw new AdmissionError(403, 'gui_connection_required');
            }
            throw error;
          });
          const handshake = await this.provePeer(transport.endpoint, record.target, loaded, AbortSignal.timeout(PROVE_PEER_TIMEOUT_MS), record.pinnedFingerprint);
          const rttMs = Math.max(1, Math.round(performance.now() - startedAt));
          return { credential: loaded, handshake, rttMs };
        })();
        this.proveFlights.set(flightKey, flight);
        void flight.finally(() => {
          if (this.proveFlights.get(flightKey) === flight) this.proveFlights.delete(flightKey);
        }).catch(() => {});
      }
      const { credential, handshake, rttMs: measuredRttMs } = await raceSignal(flight, deadlineSignal);
      deadlineSignal.throwIfAborted(); this.requireEpoch(id, epoch);
      if (this.proofGeneration(id) === generation) {
        const provedAt = Date.now();
        this.verified.set(id, {
          epoch,
          endpoint: transport.endpoint,
          pinnedFingerprint: record.pinnedFingerprint,
          credential,
          verifiedAt: provedAt,
          provedAt,
        });
        this.failureStrikes.delete(id);
        this.connectCooldowns.delete(id);
        this.reversePreferredUntil.delete(id);
        const previousState = record.state;
        record.rttMs = measuredRttMs;
        const nextState = this.resolveHealthyState(id, measuredRttMs);
        const transportMeta = resolveRecordTransportMeta(record);
        record.state = nextState;
        record.activeTransport = transportMeta.activeTransport;
        record.activeEndpoint = transportMeta.activeEndpoint;
        if (transportMeta.pathSnapshot !== undefined) record.pathSnapshot = transportMeta.pathSnapshot;
        record.lastConnectedAt = provedAt;
        delete record.lastError;
        delete record.failureSinceAt;
        delete record.nextRetryAt;
        const stableSince = this.stableHealthySince.get(id) ?? provedAt;
        this.stableHealthySince.set(id, stableSince);
        if (record.retryAttempt !== undefined && provedAt - stableSince >= STABLE_RETRY_RESET_MS) {
          delete record.retryAttempt;
        }
        this.mergeAdvertisedEndpoints(id, handshake);
        if (previousState !== nextState) await this.change(async () => undefined, { reason: 'state_changed', connection_id: id });
        this.maybeTriggerP2pUpgrade(id);
      }
      return { record, credential, transport, fromCache: false };
    } catch (error) {
      if (this.isCooldownHit(error) || this.isPendingSshOpenTimeout(id, error)) {
        throw error;
      }
      const evictedStaleSshTunnel = record.transport?.kind === 'ssh'
        && transportEndpoint !== undefined
        && isUnreachableTunnelError(error)
        && this.invalidateSshTunnel(id, transportEndpoint);
      if (!signal.aborted) {
        if (!evictedStaleSshTunnel) {
          this.recordConnectCooldown(id, error, record.transport?.kind === 'ssh');
        }
        if (!deadlineSignal.aborted || isImmediateFailureError(error)) this.invalidateProof(id);
        if (recordStrike && !deadlineSignal.aborted && !(error instanceof AdmissionError && error.reason === 'gui_connection_required')) this.recordTransportStrike(id, error, epoch);
      }
      throw error;
    }
  }
  failed(id: string, error: unknown, epoch = this.credentialEpoch(id)): void {
    const record = this.records.find((entry) => entry.id === id);
    if (epoch !== this.credentialEpoch(id) || this.replacing.has(id) || record === undefined || !record.enabled || this.stopped || record.state === 'identity_changed') return;
    this.invalidateProof(id);
    this.failureStrikes.delete(id);
    this.stableHealthySince.delete(id);
    this.stopSummary(id);
    if (record.summary !== undefined) record.summary.stale = true;
    const previousState = record.state;
    const now = Date.now();
    const reason = error instanceof Error ? error.message : 'connection_failed'; record.lastError = reason;
    record.state = error instanceof AdmissionError && error.reason === 'identity_changed' ? 'identity_changed'
      : error instanceof AdmissionError && error.status === 401 ? 'authentication_required' : 'offline';
    this.summaryBackoffMs.delete(id);
    if (record.state !== 'offline') {
      delete record.nextRetryAt;
      evictPinnedAgent(record.endpoint, record.pinnedFingerprint);
      const stopReason = record.state === 'identity_changed'
        ? (error instanceof AdmissionError && error.reason === 'identity_changed' ? error : new AdmissionError(409, 'identity_changed'))
        : undefined;
      this.stop(id, record.state === 'identity_changed' ? undefined : 'gui', stopReason);
    } else {
      const nextAttempt = (record.retryAttempt ?? 0) + 1;
      record.failureSinceAt = record.failureSinceAt ?? now;
      record.retryAttempt = nextAttempt;
      record.nextRetryAt = now + computeReconnectDelayMs(nextAttempt - 1);
    }
    const changeEvent = record.state !== previousState
      ? { reason: 'state_changed' as const, connection_id: id }
      : undefined;
    this.noteSummaryScheduleDirty(id);
    void this.change(async () => undefined, changeEvent).catch(() => {});
  }
  async forward(
    id: string,
    input: ConnectionBrokerInput,
    signal: AbortSignal,
    rawBody?: NonNullable<RequestInit['body']>,
    contentType?: string,
    options?: { readonly idempotentRetry?: boolean },
  ): Promise<Response> {
    if (!Object.hasOwn(CONNECTION_OPERATIONS, input.operation)) throw new AdmissionError(400, 'unknown_connection_operation');
    const operation = input.operation as ConnectionOperation;
    if (operation === 'mediaPreview' && Object.entries(input.query ?? {}).some(([key, value]) => key !== 'media_type' || typeof value !== 'string' || value.length > 128 || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(value))) throw new AdmissionError(400, 'invalid_preview_query');
    if (operation === 'procedure') {
      const { procedure } = parseKlientCallRequest(input.body);
      if (!isPeerProcedureAllowed(procedure)) throw new AdmissionError(403, 'local_owner_required');
    }
    if (operation === 'procedureBatch') {
      const items = parseKlientBatchEnvelope(input.body, resolveKlientBatchMax());
      for (const item of items) {
        const { procedure } = parseKlientCallRequest(item.raw);
        if (!isPeerProcedureAllowed(procedure)) throw new AdmissionError(403, 'local_owner_required');
      }
    }
    const epoch = this.credentialEpoch(id);
    const timeoutMs = forwardTimeoutMs(operation);
    const method = CONNECTION_OPERATIONS[operation][0];
    const serializedBody = rawBody ?? (input.body === undefined ? undefined : JSON.stringify(input.body));
    const hasValidReceiptCreationId = RECEIPT_IDEMPOTENT_POST_OPERATIONS.has(operation)
      && input.body !== null
      && typeof input.body === 'object'
      && typeof (input.body as { creation_id?: unknown }).creation_id === 'string'
      && UUID_RE.test((input.body as { creation_id: string }).creation_id.trim());
    const canReplay = rawBody === undefined
      && (isIdempotentHttpMethod(method) || options?.idempotentRetry === true || hasValidReceiptCreationId);
    const canSingleflight = rawBody === undefined
      && SINGLEFLIGHT_READ_OPERATIONS.has(operation)
      && input.headers?.ifNoneMatch === undefined
      && input.headers?.range === undefined
      && (input.query === undefined || Object.keys(input.query).length === 0);
    let directDispatched = false;
    const executeAttempt = async (forceProve: boolean, leaseSignal: AbortSignal, deadlineSignal: AbortSignal): Promise<{ readonly response: Response; readonly viaDirectSsh: boolean }> => {
      directDispatched = false;
      const { record, transport, credential, fromCache } = await this.connect(id, leaseSignal, forceProve, deadlineSignal, false);
      this.requireEpoch(id, epoch); deadlineSignal.throwIfAborted();
      const url = new URL(connectionOperationPath(operation, input.params), transport.endpoint);
      for (const [key, value] of Object.entries(input.query ?? {})) for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
      const headers = new Headers({ authorization: `Bearer ${credential.ownerToken}`, 'x-kiki-connection-grant': credential.grant });
      if (input.headers?.ifNoneMatch !== undefined) headers.set('if-none-match', input.headers.ifNoneMatch);
      if (input.headers?.range !== undefined) headers.set('range', input.headers.range);
      if (operation !== 'htmlPreviewClose' || rawBody !== undefined || input.body !== undefined) headers.set('content-type', contentType ?? 'application/json');
      let response: Response;
      try {
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          directDispatched = true;
        }
        response = await peerFetch(
          url,
          {
            method,
            headers,
            body: serializedBody,
            signal: deadlineSignal,
            duplex: rawBody === undefined ? undefined : 'half',
            idempotentRetry: options?.idempotentRetry === true || hasValidReceiptCreationId,
            headersTimeoutMs: operation === 'procedureBatch' ? PROCEDURE_BATCH_HEADERS_TIMEOUT_MS : undefined,
          } as PeerFetchInit,
          record.pinnedFingerprint,
        );
      } catch (error) {
        if (record.transport?.kind === 'ssh' && isUnreachableTunnelError(error)) {
          this.invalidateSshTunnel(id, transport.endpoint);
        }
        throw error;
      }
      if (deadlineSignal.aborted || this.credentialEpoch(id) !== epoch) {
        await response.body?.cancel(); deadlineSignal.throwIfAborted(); this.requireEpoch(id, epoch);
      }
      if (response.status === 401 || response.status === 403) {
        const refusal = await readConnectionRefusal(response, deadlineSignal);
        if (
          (refusal?.msg === 'mesh_capability_denied' && (refusal.code === 40101 || refusal.code === 40302)) ||
          (refusal?.msg === 'local_owner_required' && (refusal.code === 40101 || refusal.code === 40301)) ||
          (refusal?.code === 40301 && typeof refusal.msg === 'string' && (
            (['htmlPreviewOpen', 'htmlPreviewResource', 'htmlPreviewClose'].includes(operation) && ['html_preview_target_owner_grant_required', 'html_preview_document_origin_requires_local_connection', 'preview_path_outside_root', 'preview_resource_forbidden'].includes(refusal.msg))
            || (['sessionCreate', 'fsSearch', 'draftFsSearch', 'personaPut', 'personaHome', 'botHome'].includes(operation) && refusal.msg === 'peer_workspace_not_registered')
            || operation === 'meshInboundExecute'
            || operation === 'syncFilesExport'
            || operation === 'syncFilesImport'
          ))
        ) {
          this.notePeerSuccess(id, epoch);
          return {
            response: new Response(refusal.body, { status: response.status, statusText: response.statusText, headers: response.headers }),
            viaDirectSsh: record.transport?.kind === 'ssh',
          };
        }
        void response.body?.cancel().catch(() => {});
        this.invalidateProof(id);
        if (fromCache) {
          try {
            await this.provePeer(transport.endpoint, record.target, credential, deadlineSignal, record.pinnedFingerprint);
          } catch (proveError) {
            if (record.transport?.kind === 'ssh' && isUnreachableTunnelError(proveError)) {
              this.invalidateSshTunnel(id, transport.endpoint);
            }
            throw proveError;
          }
        }
        throw new AdmissionError(response.status, refusal?.code === 40301 && refusal.msg === 'inbound_disabled' ? 'inbound_disabled' : 'connection_not_approved');
      }
      this.notePeerSuccess(id, epoch);
      return { response, viaDirectSsh: record.transport?.kind === 'ssh' };
    };
    const tryReversePeerSocketForward = async (deadlineSignal: AbortSignal): Promise<Response | undefined> => {
      if (rawBody !== undefined || this.peerBridgeRegistry === undefined) return undefined;
      const record = this.records.find((entry) => entry.id === id);
      if (record === undefined || !record.enabled || record.state === 'identity_changed' || record.state === 'authentication_required') return undefined;
      const reverseGrantId = record.reversePeerGrantId ?? (record.transport?.kind === 'peer_socket' ? record.transport.grantId : undefined);
      if (reverseGrantId === undefined) return undefined;
      if (!this.peerBridgeRegistry.supportsCapability(reverseGrantId, PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1, 'gui_forward')) return undefined;
      const credential = await this.secrets.read<Credential>({ connectionId: record.credentialRef, purpose: 'gui' }).catch(() => undefined);
      if (credential === undefined) return undefined;
      const relativeUrl = new URL(connectionOperationPath(operation, input.params), 'http://peer.invalid');
      for (const [key, value] of Object.entries(input.query ?? {})) {
        for (const item of Array.isArray(value) ? value : [value]) relativeUrl.searchParams.append(key, String(item));
      }
      const startedAt = performance.now();
      const reply = await this.peerBridgeRegistry.forward(
        reverseGrantId,
        'gui_forward',
        credential.grant,
        {
          method,
          path: `${relativeUrl.pathname}${relativeUrl.search}`,
          ...(input.body === undefined ? {} : { body: input.body }),
          ownerToken: credential.ownerToken,
        },
        deadlineSignal,
      );
      deadlineSignal.throwIfAborted();
      this.requireEpoch(id, epoch);
      if (reply.status === 401 || reply.status === 403) {
        const msg = typeof reply.envelope.msg === 'string' ? reply.envelope.msg : '';
        if (msg === 'inbound_disabled') throw new AdmissionError(403, 'inbound_disabled');
        if (reply.status === 401) throw new AdmissionError(401, 'connection_not_approved');
      }
      const rttMs = Math.max(1, Math.round(performance.now() - startedAt));
      record.rttMs = rttMs;
      this.notePeerSuccess(id, epoch, rttMs, {
        activeTransport: 'peer_socket',
        activeEndpoint: `peer://${encodeURIComponent(reverseGrantId)}`,
      });
      return new Response(JSON.stringify(reply.envelope), {
        status: reply.status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    };
    const isReverseUnsentError = (error: unknown): boolean =>
      error instanceof AdmissionError && error.reason === 'peer_bridge_offline';
    const recordFailureStrike = (leaseSignal: AbortSignal, error: unknown, onBeforeStrike?: () => void): void => {
      onBeforeStrike?.();
      if (!leaseSignal.aborted && !this.isCooldownHit(error) && !this.isPendingSshOpenTimeout(id, error)) {
        this.recordTransportStrike(id, error, epoch);
      }
    };
    const runWithRetry = async (leaseSignal: AbortSignal, deadlineSignal: AbortSignal, onBeforeStrike?: () => void): Promise<{ readonly response: Response; readonly carriedBySsh: boolean }> => {
      if ((this.reversePreferredUntil.get(id) ?? 0) > Date.now()) {
        try {
          const reverseRes = await tryReversePeerSocketForward(deadlineSignal);
          if (reverseRes !== undefined) {
            return { response: reverseRes, carriedBySsh: false };
          }
        } catch (reverseError) {
          const reverseUnsent = isReverseUnsentError(reverseError);
          const reverseImmediate = reverseError instanceof AdmissionError && reverseError.status < 500;
          if (!reverseUnsent && (!canReplay || deadlineSignal.aborted || reverseImmediate)) {
            recordFailureStrike(leaseSignal, reverseError, onBeforeStrike);
            throw reverseError;
          }
        }
        this.reversePreferredUntil.delete(id);
      }
      try {
        const directRes = await executeAttempt(false, leaseSignal, deadlineSignal);
        this.reversePreferredUntil.delete(id);
        return { response: directRes.response, carriedBySsh: directRes.viaDirectSsh };
      } catch (firstError) {
        const directUnsent = !directDispatched || isPreDispatchTransportError(firstError);
        const directAllowsReverseFallback = !deadlineSignal.aborted
          && (canReplay || directUnsent)
          && (this.isCooldownHit(firstError) || !(firstError instanceof AdmissionError && firstError.status < 500));
        if (directAllowsReverseFallback) {
          try {
            const reverseRes = await tryReversePeerSocketForward(deadlineSignal);
            if (reverseRes !== undefined) {
              this.reversePreferredUntil.set(id, Date.now() + 30_000);
              return { response: reverseRes, carriedBySsh: false };
            }
          } catch (reverseError) {
            const reverseUnsent = isReverseUnsentError(reverseError);
            const reverseImmediate = reverseError instanceof AdmissionError && reverseError.status < 500;
            if (!reverseUnsent && (!canReplay || reverseImmediate)) {
              recordFailureStrike(leaseSignal, reverseError, onBeforeStrike);
              throw reverseError;
            }
          }
        }
        if (!deadlineSignal.aborted && canReplay && !this.isCooldownHit(firstError) && !this.isSshOnCooldown(id) && isRetryableTransportError(firstError)) {
          const current = this.records.find((entry) => entry.id === id);
          this.invalidateProof(id);
          if (current !== undefined) evictPinnedAgent(current.endpoint, current.pinnedFingerprint);
          try {
            await abortableDelay(120 + Math.floor(Math.random() * 140), deadlineSignal);
            const retried = await executeAttempt(true, leaseSignal, deadlineSignal);
            return { response: retried.response, carriedBySsh: retried.viaDirectSsh };
          } catch (retryError) {
            recordFailureStrike(leaseSignal, retryError, onBeforeStrike);
            throw retryError;
          }
        }
        recordFailureStrike(leaseSignal, firstError, onBeforeStrike);
        throw firstError;
      }
    };
    if (canSingleflight) {
      if (signal.aborted) throw signal.reason;
      const sfKey = `${id}:${epoch}:${operation}`;
      let entry = this.inflightReadForwards.get(sfKey);
      if (entry === undefined) {
        const flightTimeout = timeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS;
        let settled = false;
        const promise = (async () => {
          const summaryLease = this.summaryLeases.get(id);
          const reuseSummaryLease = summaryLease !== undefined
            && !summaryLease.signal.aborted
            && this.hasActiveGuiLease(id, summaryLease.signal);
          const sfLease = reuseSummaryLease ? undefined : this.lease(id);
          const leaseSignal = reuseSummaryLease ? summaryLease.signal : sfLease!.signal;
          const sfDeadline = AbortSignal.any([leaseSignal, AbortSignal.timeout(flightTimeout)]);
          try {
            const { response: res, carriedBySsh } = await runWithRetry(leaseSignal, sfDeadline, () => { settled = true; });
            const bodyPromise = res.arrayBuffer();
            void bodyPromise.catch(() => {});
            const buf = new Uint8Array(await raceSignal(bodyPromise, sfDeadline));
            if (carriedBySsh && !reuseSummaryLease && !this.stopped && this.credentialEpoch(id) === epoch) {
              const liveSummary = this.summaryLeases.get(id);
              if (liveSummary !== undefined && liveSummary.signal !== leaseSignal && !liveSummary.signal.aborted && this.hasActiveGuiLease(id, liveSummary.signal)) {
                this.ssh?.attachLease?.(id, liveSummary.signal, 'gui');
              }
            }
            settled = true;
            return {
              status: res.status,
              statusText: res.statusText,
              headers: [...res.headers.entries()],
              body: buf,
            };
          } catch (error) {
            settled = true;
            throw error;
          } finally {
            sfLease?.release();
          }
        })();
        entry = { promise, isSettled: () => settled };
        this.inflightReadForwards.set(sfKey, entry);
        void promise.finally(() => {
          if (this.inflightReadForwards.get(sfKey) === entry) this.inflightReadForwards.delete(sfKey);
        }).catch(() => {});
      }
      const liveSummary = this.summaryLeases.get(id);
      if (liveSummary !== undefined && liveSummary.signal === signal && !signal.aborted && this.hasActiveGuiLease(id, signal)) {
        this.ssh?.attachLease?.(id, signal, 'gui');
      }
      const activeEntry = entry;
      const buffered = await new Promise<{ status: number; statusText: string; headers: Array<[string, string]>; body: Uint8Array<ArrayBuffer> }>((resolve, reject) => {
        if (signal.aborted && !activeEntry.isSettled()) {
          reject(signal.reason);
          return;
        }
        const onAbort = () => {
          if (!activeEntry.isSettled()) reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        activeEntry.promise.then(
          (value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        );
      });
      return new Response(buffered.body, {
        status: buffered.status,
        statusText: buffered.statusText,
        headers: buffered.headers,
      });
    }
    const callSignal = timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const { response } = await runWithRetry(signal, callSignal);
    return response;
  }
  async provePeer(endpoint: string, target: ConnectionIdentity, credential: { grant: string; grantId?: string }, signal?: AbortSignal, fingerprint?: string, expectedStatus: 'approved' | 'invited' = 'approved', candidates?: PinnedCandidateRoutes, p2pDialer?: P2pIceDialer): Promise<PeerHandshakeMetadata> {
    requirePinnedTls(endpoint, fingerprint);
    const nonce = randomBytes(16).toString('hex');
    const key = createHash('sha256').update(credential.grant).digest('hex');
    const hmac = (value: string) => createHmac('sha256', key).update(value).digest();
    const headers = new Headers({ 'x-kiki-handshake-nonce': nonce, 'x-kiki-handshake-proof': hmac(`kiki-handshake-req-v1:${nonce}`).toString('hex') });
    if (credential.grantId !== undefined) headers.set('x-kiki-handshake-grant', credential.grantId);
    const deadline = signal === undefined ? AbortSignal.timeout(PROVE_PEER_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(PROVE_PEER_TIMEOUT_MS)]);
    const response = await peerFetch(
      endpoint + '/api/remote-connections/handshake',
      {
        headers,
        signal: deadline,
        ...(candidates === undefined ? {} : { candidates }),
        ...(p2pDialer === undefined ? {} : { p2pDialer }),
      },
      fingerprint,
    );
    const envelope = await readBoundedJsonBody(response, 16_384, deadline) as { code: number; data: unknown };
    const hello = connectionHandshakeSchema.safeParse(envelope.data);
    if (!hello.success) throw new AdmissionError(response.ok || response.status === 401 ? 502 : response.status, 'handshake_unavailable');
    if (!sameIdentity(hello.data.identity, target)) throw new AdmissionError(409, 'identity_changed');
    if (!response.ok || envelope.code !== 0) throw new AdmissionError(response.ok || response.status === 401 ? 502 : response.status, 'handshake_unavailable');
    const status = response.headers.get('x-kiki-handshake-status');
    const proof = response.headers.get('x-kiki-handshake-proof') ?? '';
    const domain = status === 'approved' ? 'res' : status === 'revoked' ? 'revoked' : status === 'inbound_disabled' ? 'disabled' : status === 'invited' ? 'invited' : undefined;
    const suffix = `${nonce}:${target.homeId}:${target.hostId}`;
    if (domain === undefined || !/^[a-f0-9]{64}$/.test(proof) || !timingSafeEqual(Buffer.from(proof, 'hex'), hmac(`kiki-handshake-${domain}-v1:${suffix}`))) throw new AdmissionError(409, 'identity_changed');
    if (status === 'revoked') throw new AdmissionError(401, 'connection_not_approved');
    if (status === 'inbound_disabled' || !hello.data.inboundEnabled) throw new AdmissionError(403, 'inbound_disabled');
    if (status !== expectedStatus) throw new AdmissionError(401, 'handshake_failed');
    return {
      ...(hello.data.directEndpoints === undefined ? {} : { directEndpoints: hello.data.directEndpoints }),
      ...(hello.data.relayEndpoints === undefined ? {} : { relayEndpoints: hello.data.relayEndpoints }),
      ...(hello.data.bootEpoch === undefined ? {} : { bootEpoch: hello.data.bootEpoch }),
    };
  }
  async cancelClaim(endpoint: string, target: ConnectionIdentity, credential: Credential, fingerprint?: string, candidates?: PinnedCandidateRoutes): Promise<void> {
    const signal = AbortSignal.timeout(15000);
    await this.provePeer(endpoint, target, credential, signal, fingerprint, 'approved', candidates);
    await this.jsonRequest(endpoint + '/api/remote-connections/pair/cancel', { method: 'POST', headers: { authorization: `Bearer ${credential.ownerToken}`, 'x-kiki-connection-grant': credential.grant, 'content-type': 'application/json' }, body: JSON.stringify({ grantId: credential.grantId }), signal, ...(candidates === undefined ? {} : { candidates }) }, 8192, fingerprint);
  }
  private async jsonRequest(url: string, init: PeerFetchInit, bytes: number, fingerprint?: string): Promise<unknown> {
    const signal = init.signal === undefined || init.signal === null ? AbortSignal.timeout(15000) : AbortSignal.any([init.signal, AbortSignal.timeout(15000)]);
    const response = await peerFetch(url, { ...init, signal }, fingerprint);
    if (!response.ok) {
      const envelope = await readBoundedJsonBody(response, 8192).catch(() => undefined) as { msg?: unknown } | undefined;
      const reasons = ['inbound_disabled', 'dangerous_auth_bypass', 'identity_changed', 'local_owner_required', 'invalid_owner_credential', 'connection_not_approved'];
      const reason = typeof envelope?.msg === 'string' && reasons.includes(envelope.msg) ? envelope.msg
        : response.status === 401 ? 'authentication_required' : 'connection_request_rejected';
      throw new AdmissionError(response.status, reason);
    }
    return readBoundedJsonBody(response, bytes);
  }
  private persistSummariesIfDue(): Promise<void> {
    return this.serialize(async () => {
      if (this.summaryRevision <= this.persistedSummaryRevision) return;
      if (Date.now() - this.lastDiskPersistAt < SUMMARY_PERSIST_INTERVAL_MS) return;
      const revision = this.summaryRevision;
      await writePrivateFile(this.path, JSON.stringify(this.records));
      this.lastDiskPersistAt = Date.now();
      this.persistedSummaryRevision = Math.max(this.persistedSummaryRevision, revision);
    });
  }
  private change<T>(
    work: () => Promise<T>,
    change?: RemoteConnectionChange | ((value: T) => RemoteConnectionChange | undefined),
  ): Promise<T> {
    return this.serialize(async () => {
      const value = await work();
      const revision = this.summaryRevision;
      await writePrivateFile(this.path, JSON.stringify(this.records));
      this.lastDiskPersistAt = Date.now();
      this.persistedSummaryRevision = Math.max(this.persistedSummaryRevision, revision);
      const resolved = typeof change === 'function' ? change(value) : change;
      this.noteSummaryScheduleDirty(resolved?.connection_id);
      if (resolved !== undefined) {
        for (const listener of this.changeListeners) listener(resolved);
      }
      return value;
    });
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> { const result = this.tail.then(work); this.tail = result.catch(() => undefined); return result; }
}
function descriptorEndpoint(transport: NonNullable<RemoteConnection['transport']>): string {
  if (transport.kind === 'ssh') return sshEndpoint(transport.profile);
  if (transport.kind === 'peer_socket') return `peer://${encodeURIComponent(transport.grantId)}`;
  if (transport.kind === 'ccp_tunnel') return `ccp://${encodeURIComponent(transport.runtimeId)}`;
  return `space://${encodeURIComponent(transport.localSpaceId)}`;
}
function sshEndpoint(profile: SshRemoteProfile): string { return `ssh://${encodeURIComponent(profile.id)}`; }
export function validateEndpoint(raw: string): string {
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol) || (url.pathname !== '/' && url.pathname !== '')) throw new AdmissionError(400, 'invalid_connection_endpoint');
  if (url.protocol !== 'https:' && !isDirectConnectionHost(url.hostname)) throw new AdmissionError(400, 'connection_requires_tls');
  return url.origin;
}

async function readConnectionRefusal(response: Response, signal: AbortSignal): Promise<{ body: Uint8Array<ArrayBuffer>; code: unknown; msg: unknown } | undefined> {
  if (response.status !== 403 || !/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '') || response.body === null) return undefined;
  const reader = response.body.getReader();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const cancel = (): void => { void reader.cancel(deadline.reason).catch(() => {}); };
  const chunks: Uint8Array[] = []; let bytes = 0; let complete = false;
  deadline.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      deadline.throwIfAborted();
      const chunk = await reader.read();
      deadline.throwIfAborted();
      if (chunk.done) { complete = true; break; }
      bytes += chunk.value.byteLength;
      if (bytes > 8192) return undefined;
      chunks.push(chunk.value);
    }
    const body = new Uint8Array(bytes); let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    const envelope: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (typeof envelope !== 'object' || envelope === null || !('code' in envelope) || !('msg' in envelope)) return undefined;
    return { body, code: envelope.code, msg: envelope.msg };
  } catch { return undefined; }
  finally { deadline.removeEventListener('abort', cancel); if (!complete) cancel(); reader.releaseLock(); }
}
