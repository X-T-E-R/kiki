import { Agent, request } from 'node:https';
import type { ClientRequest } from 'node:http';
import { connect as connectNetSocket, isIP } from 'node:net';
import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { Readable, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib';
import {
  RELAY_WS_SUBPROTOCOL,
  normalizeRelayEndpoint,
  type ActiveTransport,
  type ConnectionPathSnapshot,
} from '@kiki/protocol';
import { createWebSocketStream, WebSocket } from 'ws';
import type { P2pIceDialer } from '../p2p/coordinator';
import { AdmissionError } from './admission';
import { spkiFingerprint } from './tlsIdentity';

const IDLE_AGENT_TTL_MS = 120_000;
const MAX_POOLED_AGENTS = 64;
const HAPPY_EYEBALLS_STAGGER_MS = 300;
const DIRECT_CONNECT_TIMEOUT_MS = 6_000;
const RELAY_CONNECT_TIMEOUT_MS = 10_000;
const TRANSIT_CONNECT_TIMEOUT_MS = 3_000;
const P2P_CONNECT_TIMEOUT_MS = 5_000;
const SINGLE_DIRECT_CONNECT_TIMEOUT_MS = 6_000;
const WINNING_ROUTE_TTL_MS = 5 * 60_000;
const FAILED_CANDIDATE_COOLDOWN_MS = 30_000;
const SWITCH_IMPROVEMENT_PCT = 0.2;
const SWITCH_MARGIN_MS = 15;
const SWITCH_ROUNDS_DEFAULT = 2;
const SWITCH_ROUNDS_AFTER_NETWORK_CHANGE = 1;
const NETWORK_CHANGE_WINDOW_MS = 30_000;
const SLOW_TAILSCALE_RTT_MS = 250;
const DRAIN_IDLE_MS = 10_000;
const DRAIN_POLL_MS = 250;
const DEFAULT_REUSED_SOCKET_HEADERS_TIMEOUT_MS = 5_000;
const MIN_REUSED_SOCKET_HEADERS_TIMEOUT_MS = 4_000;
const MAX_REUSED_SOCKET_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_DECOMPRESSED_RESPONSE_BYTES = 128 * 1024 * 1024;
const REQUEST_SIGNAL = Symbol('kiki.peerTls.requestSignal');

export interface PinnedCandidateRoutes {
  readonly directEndpoints: readonly string[];
  readonly relayEndpoints: readonly string[];
}

export interface SelectedPeerRoute {
  readonly url: string;
  readonly kind: 'direct' | 'relay' | 'p2p_ice';
  readonly transport: ActiveTransport;
  readonly rttMs: number;
}

interface PooledAgentEntry {
  agent: Agent;
  origin: string;
  fingerprint: string;
  routesKey: string;
  carrierHint: ActiveTransport;
  lastUsedAt: number;
}

interface WinningRouteEntry {
  readonly url: string;
  readonly kind: 'direct' | 'relay' | 'p2p_ice';
  readonly transport: ActiveTransport;
  readonly rttMs: number;
  readonly wonAt: number;
}

interface SocketProvenance {
  readonly carrier: ActiveTransport;
  readonly kind: 'direct' | 'relay' | 'p2p_ice';
  readonly redactedUrl: string;
  readonly pinVerified: boolean;
  readonly hops: readonly string[];
  readonly localCandidate?: string;
  readonly remoteCandidate?: string;
  readonly rttMs: number;
  readonly connectedAt: number;
  lastBytesWritten: number;
  lastBytesRead: number;
}

interface ObservedPathRecord {
  revision: number;
  carrier: ActiveTransport;
  kind: 'direct' | 'relay' | 'p2p_ice';
  redactedUrl: string;
  pinVerified: boolean;
  hops: string[];
  localCandidate?: string;
  remoteCandidate?: string;
  rttMs?: number;
  rttMeasuredAt?: number;
  bytesSent: number;
  bytesReceived: number;
  drainingCarrier?: string;
}

interface DrainingAgentEntry {
  readonly key: string;
  readonly agent: Agent;
  readonly carrier: ActiveTransport;
  readonly pollTimer: ReturnType<typeof setInterval>;
  readonly deadlineTimer: ReturnType<typeof setTimeout>;
}

interface SwitchChallengeState {
  readonly url: string;
  readonly rounds: number;
}

const pooledAgents = new Map<string, PooledAgentEntry>();
const drainingAgents = new Set<DrainingAgentEntry>();
const candidateRoutes = new Map<string, PinnedCandidateRoutes>();
const activeP2pRoutes = new Map<string, P2pIceDialer>();
const winningRoutes = new Map<string, WinningRouteEntry>();
const observedPaths = new Map<string, ObservedPathRecord>();
const switchChallenges = new Map<string, SwitchChallengeState>();
const failedCandidates = new Map<string, number>();
const pendingHandshakes = new WeakMap<Agent, Set<TLSSocket>>();
const requestSignals = new WeakMap<ClientRequest, AbortSignal>();
const socketProvenance = new WeakMap<object, SocketProvenance>();
let sweepTimer: ReturnType<typeof setInterval> | undefined;
let lastNetworkChangedAt = 0;

/** Redacts sensitive query tokens (`rt`, `iat`, `token`, `poolToken`) from peer or relay URLs for diagnostics. */
export function redactEndpointForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const secretParam of ['rt', 'iat', 'token', 'poolToken']) {
      parsed.searchParams.delete(secretParam);
    }
    const query = parsed.searchParams.toString();
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${pathname}${query === '' ? '' : `?${query}`}`;
  } catch {
    return rawUrl.replaceAll(/([?&](?:rt|iat|token|poolToken)=)[^&]+/gi, '$1[redacted]');
  }
}

function isRelayTransitUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /\/v1\/transit\/?$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function buildHopsForRoute(
  carrier: ActiveTransport,
  rawUrl: string,
  localCandidate?: string,
  remoteCandidate?: string,
): string[] {
  if (carrier === 'p2p_ice') {
    if (localCandidate && remoteCandidate) {
      return ['local', `p2p-ice:${localCandidate}->${remoteCandidate}`, 'peer'];
    }
    return ['local', 'p2p-ice', 'peer'];
  }
  try {
    const parsed = new URL(rawUrl);
    if (carrier === 'relay_transit') {
      const home = parsed.searchParams.get('home')?.trim();
      return home && home !== ''
        ? ['local', `relay:${parsed.host}`, `relay:${home}`, 'peer']
        : ['local', `relay:${parsed.host}`, 'relay:home', 'peer'];
    }
    if (carrier === 'relay') {
      return ['local', `relay:${parsed.host}`, 'peer'];
    }
    return ['local', `${carrier}:${parsed.host}`, 'peer'];
  } catch {
    return ['local', carrier, 'peer'];
  }
}

/** Classifies a direct, relay, transit, or P2P peer URL into its semantic `ActiveTransport` bucket. */
export function classifyEndpointTransport(
  url: string,
  kind: 'direct' | 'relay' | 'p2p_ice' = 'direct',
): ActiveTransport {
  if (kind === 'p2p_ice') return 'p2p_ice';
  if (kind === 'relay') return isRelayTransitUrl(url) ? 'relay_transit' : 'relay';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      return isRelayTransitUrl(url) ? 'relay_transit' : 'relay';
    }
    const host = parsed.hostname.replaceAll(/^\[|\]$/g, '').toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host === '::1' || host.startsWith('127.')) return 'lan';
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4 !== null) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'lan';
    }
    if (host.startsWith('fd7a:115c:a1e0:')) return 'tailscale';
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return 'lan';
  } catch {}
  return 'https';
}

/** Notifies peer route hysteresis that local network interfaces or wake state just changed. */
export function notePeerNetworkChanged(now = Date.now()): void {
  lastNetworkChangedAt = now;
  failedCandidates.clear();
  switchChallenges.clear();
}

/** Evaluates whether a challenger route beats the current incumbent under switch hysteresis. */
export function shouldSwitchPeerRoute(
  incumbentRttMs: number,
  challengerRttMs: number,
  consecutiveRounds: number,
  networkRecentlyChanged = false,
): boolean {
  const requiredRounds = networkRecentlyChanged ? SWITCH_ROUNDS_AFTER_NETWORK_CHANGE : SWITCH_ROUNDS_DEFAULT;
  if (consecutiveRounds < requiredRounds) return false;
  const improvement = incumbentRttMs - challengerRttMs;
  if (improvement < SWITCH_MARGIN_MS) return false;
  return incumbentRttMs > 0 && improvement / incumbentRttMs >= SWITCH_IMPROVEMENT_PCT;
}

/** Returns the active selected route for a pinned peer from ground-truth socket provenance, if known. */
export function getSelectedPeerRoute(endpoint: string | URL, fingerprint?: string): SelectedPeerRoute | undefined {
  if (fingerprint === undefined) return undefined;
  try {
    const key = poolKey(canonicalAgentOrigin(endpoint), normalizeFingerprint(fingerprint));
    const observed = observedPaths.get(key);
    if (observed !== undefined) {
      return {
        url: observed.redactedUrl,
        kind: observed.kind,
        transport: observed.carrier,
        rttMs: observed.rttMs ?? 1,
      };
    }
    const entry = winningRoutes.get(key);
    if (entry === undefined) return undefined;
    return {
      url: redactEndpointForDisplay(entry.url),
      kind: entry.kind,
      transport: entry.transport,
      rttMs: entry.rttMs,
    };
  } catch {
    return undefined;
  }
}

/** Returns the ground-truth `ConnectionPathSnapshot` for a pinned peer, if observed. */
export function getPeerPathSnapshot(endpoint: string | URL, fingerprint?: string): ConnectionPathSnapshot | undefined {
  if (fingerprint === undefined) return undefined;
  try {
    const key = poolKey(canonicalAgentOrigin(endpoint), normalizeFingerprint(fingerprint));
    const observed = observedPaths.get(key);
    if (observed === undefined) return undefined;
    return {
      revision: observed.revision,
      carrier: observed.carrier,
      pinVerified: observed.pinVerified,
      hops: [...observed.hops],
      ...(observed.localCandidate === undefined ? {} : { localCandidate: observed.localCandidate }),
      ...(observed.remoteCandidate === undefined ? {} : { remoteCandidate: observed.remoteCandidate }),
      ...(observed.rttMs === undefined ? {} : { rttMs: observed.rttMs }),
      ...(observed.rttMeasuredAt === undefined ? {} : { rttMeasuredAt: observed.rttMeasuredAt }),
      bytesSent: observed.bytesSent,
      bytesReceived: observed.bytesReceived,
      ...(observed.drainingCarrier === undefined ? {} : { drainingCarrier: observed.drainingCarrier }),
    };
  } catch {
    return undefined;
  }
}

function activeDrainingCarrierForKey(key: string): string | undefined {
  for (const entry of drainingAgents) {
    if (entry.key === key) return entry.carrier;
  }
  return undefined;
}

function updateObservedPath(
  key: string,
  prov: SocketProvenance,
  measuredRttMs?: number,
  extraBytes?: { readonly deltaSent: number; readonly deltaReceived: number },
): void {
  const prev = observedPaths.get(key);
  const drainingCarrier = activeDrainingCarrierForKey(key);
  const carrierChanged =
    prev === undefined ||
    prev.carrier !== prov.carrier ||
    prev.redactedUrl !== prov.redactedUrl ||
    prev.drainingCarrier !== drainingCarrier;
  const rttMs = measuredRttMs ?? prov.rttMs;
  const now = Date.now();
  const next: ObservedPathRecord = {
    revision: prev === undefined ? 1 : carrierChanged ? prev.revision + 1 : prev.revision,
    carrier: prov.carrier,
    kind: prov.kind,
    redactedUrl: prov.redactedUrl,
    pinVerified: prov.pinVerified,
    hops: [...prov.hops],
    ...(prov.localCandidate === undefined ? {} : { localCandidate: prov.localCandidate }),
    ...(prov.remoteCandidate === undefined ? {} : { remoteCandidate: prov.remoteCandidate }),
    rttMs,
    rttMeasuredAt: now,
    bytesSent: (prev?.bytesSent ?? 0) + (extraBytes?.deltaSent ?? 0),
    bytesReceived: (prev?.bytesReceived ?? 0) + (extraBytes?.deltaReceived ?? 0),
    ...(drainingCarrier === undefined ? {} : { drainingCarrier }),
  };
  observedPaths.set(key, next);
}

function syncSocketBytesToObservedPath(key: string, socket: TLSSocket | undefined, rttMs?: number): void {
  if (socket === undefined) return;
  const prov = socketProvenance.get(socket);
  if (prov === undefined) return;
  const deltaSent = Math.max(0, socket.bytesWritten - prov.lastBytesWritten);
  const deltaReceived = Math.max(0, socket.bytesRead - prov.lastBytesRead);
  prov.lastBytesWritten = socket.bytesWritten;
  prov.lastBytesRead = socket.bytesRead;
  updateObservedPath(key, prov, rttMs, { deltaSent, deltaReceived });
}

function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.trim();
}

function canonicalAgentOrigin(endpoint: string | URL): string {
  const parsed = new URL(endpoint);
  const proto = parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
  return `${proto}//${parsed.host}`;
}

function poolKey(origin: string, fingerprint: string): string {
  return `${origin}|${normalizeFingerprint(fingerprint)}`;
}

function serializeRoutesKey(routes: PinnedCandidateRoutes | undefined, p2pAttemptId?: string): string {
  const base = routes === undefined ? '' : `${routes.directEndpoints.join(',')}||${routes.relayEndpoints.join(',')}`;
  return p2pAttemptId === undefined ? base : `${base}||p2p:${p2pAttemptId}`;
}

function destroyFreeSockets(agent: Agent): void {
  for (const sockets of Object.values(agent.freeSockets)) {
    if (sockets === undefined) continue;
    for (const socket of sockets) {
      socket.destroy();
    }
  }
}

function finalizeDrainingEntry(entry: DrainingAgentEntry): void {
  if (!drainingAgents.has(entry)) return;
  drainingAgents.delete(entry);
  clearInterval(entry.pollTimer);
  clearTimeout(entry.deadlineTimer);
  destroyPinnedAgent(entry.agent);
  const observed = observedPaths.get(entry.key);
  if (observed !== undefined) {
    const remaining = activeDrainingCarrierForKey(entry.key);
    if (remaining === undefined && observed.drainingCarrier !== undefined) {
      delete observed.drainingCarrier;
      observed.revision += 1;
    } else if (remaining !== undefined && observed.drainingCarrier !== remaining) {
      observed.drainingCarrier = remaining;
      observed.revision += 1;
    }
  }
}

function retireAgentGracefully(key: string, entry: PooledAgentEntry): void {
  destroyFreeSockets(entry.agent);
  if (!agentHasActiveSockets(entry.agent)) {
    destroyPinnedAgent(entry.agent);
    return;
  }
  const draining: DrainingAgentEntry = {
    key,
    agent: entry.agent,
    carrier: entry.carrierHint,
    pollTimer: setInterval(() => {
      destroyFreeSockets(entry.agent);
      if (!agentHasActiveSockets(entry.agent)) {
        finalizeDrainingEntry(draining);
      }
    }, DRAIN_POLL_MS),
    deadlineTimer: setTimeout(() => {
      finalizeDrainingEntry(draining);
    }, DRAIN_IDLE_MS),
  };
  draining.pollTimer.unref?.();
  draining.deadlineTimer.unref?.();
  drainingAgents.add(draining);
  const observed = observedPaths.get(key);
  if (observed !== undefined && observed.drainingCarrier !== entry.carrierHint) {
    observed.drainingCarrier = entry.carrierHint;
    observed.revision += 1;
  }
}

/** Registers Happy-Eyeballs direct and relay candidate endpoints for a pinned peer origin without killing in-flight streams. */
export function setPinnedCandidateRoutes(
  endpoint: string | URL,
  fingerprint: string,
  routes: PinnedCandidateRoutes | undefined,
): void {
  const origin = canonicalAgentOrigin(endpoint);
  const key = poolKey(origin, fingerprint);
  if (
    routes === undefined ||
    (routes.relayEndpoints.length === 0 && routes.directEndpoints.length <= 1)
  ) {
    clearRouteHealthForKey(key);
    if (candidateRoutes.delete(key)) {
      const existing = pooledAgents.get(key);
      if (existing !== undefined) {
        pooledAgents.delete(key);
        retireAgentGracefully(key, existing);
      }
    }
    return;
  }
  const previous = candidateRoutes.get(key);
  const nextRoutes = {
    directEndpoints: [...routes.directEndpoints],
    relayEndpoints: [...routes.relayEndpoints],
  };
  candidateRoutes.set(key, nextRoutes);
  if (serializeRoutesKey(previous) !== serializeRoutesKey(nextRoutes)) {
    clearRouteHealthForKey(key);
    const existing = pooledAgents.get(key);
    if (existing !== undefined) {
      pooledAgents.delete(key);
      retireAgentGracefully(key, existing);
    }
  }
}

/** Promotes a verified `p2p_ice` dialer for new streams while gracefully draining active sockets on the prior carrier. */
export function promoteP2pRoute(
  endpoint: string | URL,
  fingerprint: string,
  dialer: P2pIceDialer,
  probeRttMs: number,
): void {
  const origin = canonicalAgentOrigin(endpoint);
  const key = poolKey(origin, fingerprint);
  const previousDialer = activeP2pRoutes.get(key);
  if (previousDialer !== undefined && previousDialer.attemptId !== dialer.attemptId) {
    void previousDialer.close().catch(() => undefined);
  }
  activeP2pRoutes.set(key, dialer);
  const existing = pooledAgents.get(key);
  if (existing !== undefined) {
    pooledAgents.delete(key);
    retireAgentGracefully(key, existing);
  }
  const p2pUrl = `p2p://${dialer.attemptId}`;
  const rttMs = Math.max(1, Math.round(probeRttMs || dialer.rttMs || 1));
  winningRoutes.set(key, {
    url: p2pUrl,
    kind: 'p2p_ice',
    transport: 'p2p_ice',
    rttMs,
    wonAt: Date.now(),
  });
  updateObservedPath(key, {
    carrier: 'p2p_ice',
    kind: 'p2p_ice',
    redactedUrl: p2pUrl,
    pinVerified: true,
    hops: buildHopsForRoute('p2p_ice', p2pUrl, dialer.localCandidate, dialer.remoteCandidate),
    ...(dialer.localCandidate === '' ? {} : { localCandidate: dialer.localCandidate }),
    ...(dialer.remoteCandidate === '' ? {} : { remoteCandidate: dialer.remoteCandidate }),
    rttMs,
    connectedAt: Date.now(),
    lastBytesWritten: 0,
    lastBytesRead: 0,
  }, rttMs);
}

/** Demotes an active `p2p_ice` route back to Direct/Relay candidates. */
export function demoteP2pRoute(
  endpoint: string | URL,
  fingerprint: string,
  attemptId?: string,
  gracefulDrain = false,
): boolean {
  const origin = canonicalAgentOrigin(endpoint);
  const key = poolKey(origin, fingerprint);
  const current = activeP2pRoutes.get(key);
  if (current === undefined) return false;
  if (attemptId !== undefined && current.attemptId !== attemptId) return false;
  activeP2pRoutes.delete(key);
  const winner = winningRoutes.get(key);
  if (winner?.kind === 'p2p_ice') {
    winningRoutes.delete(key);
  }
  const existing = pooledAgents.get(key);
  if (existing !== undefined && existing.carrierHint === 'p2p_ice') {
    pooledAgents.delete(key);
    if (gracefulDrain) retireAgentGracefully(key, existing);
    else destroyPinnedAgent(existing.agent);
  }
  void current.close().catch(() => undefined);
  return true;
}

/** Returns whether a peer currently has an active promoted `p2p_ice` route. */
export function hasActiveP2pRoute(endpoint: string | URL, fingerprint?: string): boolean {
  if (fingerprint === undefined) return false;
  try {
    return activeP2pRoutes.has(poolKey(canonicalAgentOrigin(endpoint), normalizeFingerprint(fingerprint)));
  } catch {
    return false;
  }
}

function clearRouteHealthForKey(key?: string): void {
  if (key === undefined) {
    winningRoutes.clear();
    switchChallenges.clear();
    failedCandidates.clear();
    return;
  }
  const winner = winningRoutes.get(key);
  if (winner?.kind !== 'p2p_ice') {
    winningRoutes.delete(key);
  }
  switchChallenges.delete(key);
  const prefix = `${key}\0`;
  for (const candidateKey of failedCandidates.keys()) {
    if (candidateKey.startsWith(prefix)) failedCandidates.delete(candidateKey);
  }
}

/** Clears registered candidate routes and active P2P state for a specific peer or all peers. */
export function clearPinnedCandidateRoutes(endpoint?: string | URL, fingerprint?: string): void {
  if (endpoint === undefined && fingerprint === undefined) {
    candidateRoutes.clear();
    for (const dialer of activeP2pRoutes.values()) {
      void dialer.close().catch(() => undefined);
    }
    activeP2pRoutes.clear();
    observedPaths.clear();
    clearRouteHealthForKey();
    return;
  }
  const targetOrigin = endpoint === undefined ? undefined : canonicalAgentOrigin(endpoint);
  const normalized = fingerprint === undefined ? undefined : normalizeFingerprint(fingerprint);
  const keys = new Set([...candidateRoutes.keys(), ...activeP2pRoutes.keys(), ...observedPaths.keys()]);
  for (const key of keys) {
    const sep = key.lastIndexOf('|');
    const entryOrigin = sep >= 0 ? key.slice(0, sep) : key;
    const entryFp = sep >= 0 ? key.slice(sep + 1) : '';
    if (targetOrigin !== undefined && entryOrigin !== targetOrigin) continue;
    if (normalized !== undefined && entryFp !== normalized) continue;
    candidateRoutes.delete(key);
    const dialer = activeP2pRoutes.get(key);
    if (dialer !== undefined) {
      activeP2pRoutes.delete(key);
      void dialer.close().catch(() => undefined);
    }
    observedPaths.delete(key);
    winningRoutes.delete(key);
    clearRouteHealthForKey(key);
  }
}

function agentHasActiveSockets(agent: Agent): boolean {
  if ((pendingHandshakes.get(agent)?.size ?? 0) > 0) return true;
  for (const sockets of Object.values(agent.sockets)) {
    if ((sockets?.length ?? 0) > 0) return true;
  }
  for (const pending of Object.values(agent.requests)) {
    if ((pending?.length ?? 0) > 0) return true;
  }
  return false;
}

function destroyPinnedAgent(agent: Agent): void {
  const handshakes = pendingHandshakes.get(agent);
  if (handshakes !== undefined) {
    const active = [...handshakes];
    handshakes.clear();
    for (const socket of active) {
      socket.destroy(new Error('TLS connection pool closed'));
    }
  }
  agent.destroy();
}

function sweepIdleAgents(now = Date.now()): void {
  for (const [key, entry] of pooledAgents) {
    if (now - entry.lastUsedAt < IDLE_AGENT_TTL_MS || agentHasActiveSockets(entry.agent)) continue;
    pooledAgents.delete(key);
    destroyPinnedAgent(entry.agent);
  }
  if (pooledAgents.size === 0 && sweepTimer !== undefined) {
    clearInterval(sweepTimer);
    sweepTimer = undefined;
  }
}

function ensureSweepTimer(): void {
  if (sweepTimer !== undefined) return;
  sweepTimer = setInterval(() => sweepIdleAgents(), 60_000);
  sweepTimer.unref();
}

type InternalAgent = Agent & {
  addRequest(req: ClientRequest, options: Record<PropertyKey, unknown>, ...rest: unknown[]): void;
  createSocket(req: ClientRequest, options: Record<PropertyKey, unknown>, cb: (err: Error | null, socket?: TLSSocket) => void): void;
};

function dialSingleDirectCandidate(
  endpointUrl: string,
  fingerprint: string | undefined,
  keepAlive: boolean,
  raceSignal: AbortSignal,
  handshakes: Set<TLSSocket>,
): Promise<{ readonly socket: TLSSocket; readonly actualFingerprint: string }> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(endpointUrl);
    } catch (error) {
      reject(error instanceof Error ? error : new Error('Invalid direct endpoint'));
      return;
    }
    const rawHost = parsed.hostname.replaceAll(/^\[|\]$/g, '');
    const port = Number(parsed.port || (parsed.protocol === 'http:' ? '80' : '443'));
    const startedAt = Date.now();
    const socket = connect({
      host: rawHost,
      port,
      ...(isIP(rawHost) === 0 ? { servername: rawHost } : {}),
      rejectUnauthorized: false,
      minVersion: 'TLSv1.3',
    });
    socket.setNoDelay(true);
    if (keepAlive) socket.setKeepAlive(true, 15_000);
    handshakes.add(socket);
    let settled = false;
    const abort = () => {
      socket.destroy(raceSignal.reason instanceof Error ? raceSignal.reason : new Error('TLS handshake cancelled'));
    };
    const closed = () => fail(new Error('TLS handshake closed'));
    const cleanup = () => {
      handshakes.delete(socket);
      raceSignal.removeEventListener('abort', abort);
      socket.off('close', closed);
      socket.off('error', fail);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.once('close', closed);
    raceSignal.addEventListener('abort', abort, { once: true });
    if (raceSignal.aborted) {
      abort();
      return;
    }
    socket.once('secureConnect', () => {
      if (settled || raceSignal.aborted) return;
      const certificate = socket.getPeerX509Certificate();
      const actual = certificate === undefined ? undefined : spkiFingerprint(certificate.publicKey);
      if (actual === undefined || (fingerprint !== undefined && actual !== fingerprint)) {
        fail(new AdmissionError(409, 'identity_changed'));
        return;
      }
      settled = true;
      cleanup();
      const carrier = classifyEndpointTransport(endpointUrl, 'direct');
      const redactedUrl = redactEndpointForDisplay(endpointUrl);
      socketProvenance.set(socket, {
        carrier,
        kind: 'direct',
        redactedUrl,
        pinVerified: fingerprint !== undefined,
        hops: buildHopsForRoute(carrier, redactedUrl),
        rttMs: Math.max(1, Date.now() - startedAt),
        connectedAt: Date.now(),
        lastBytesWritten: socket.bytesWritten,
        lastBytesRead: socket.bytesRead,
      });
      resolve({ socket, actualFingerprint: actual });
    });
  });
}

function dialSingleRelayCandidate(
  relayUrl: string,
  fingerprint: string,
  raceSignal: AbortSignal,
  handshakes: Set<TLSSocket>,
): Promise<{ readonly socket: TLSSocket; readonly actualFingerprint: string }> {
  return new Promise((resolve, reject) => {
    const safeRelayUrl = normalizeRelayEndpoint(relayUrl);
    if (safeRelayUrl === undefined) {
      reject(new AdmissionError(400, 'invalid_relay_url'));
      return;
    }
    const transit = isRelayTransitUrl(safeRelayUrl);
    const handshakeTimeoutMs = transit ? TRANSIT_CONNECT_TIMEOUT_MS : RELAY_CONNECT_TIMEOUT_MS;
    const startedAt = Date.now();
    let settled = false;
    let tlsSocket: TLSSocket | undefined;
    let duplexStream: ReturnType<typeof createWebSocketStream> | undefined;
    const ws = new WebSocket(safeRelayUrl, [RELAY_WS_SUBPROTOCOL], {
      perMessageDeflate: false,
      followRedirects: false,
      handshakeTimeout: handshakeTimeoutMs,
      maxPayload: 1_048_576,
    });

    const cleanupListeners = () => {
      if (tlsSocket !== undefined) handshakes.delete(tlsSocket);
      raceSignal.removeEventListener('abort', onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      tlsSocket?.destroy();
      duplexStream?.destroy();
      ws.terminate();
      reject(error);
    };

    const onAbort = () => {
      fail(raceSignal.reason instanceof Error ? raceSignal.reason : new Error('Relay TLS handshake cancelled'));
    };

    raceSignal.addEventListener('abort', onAbort, { once: true });
    if (raceSignal.aborted) {
      onAbort();
      return;
    }

    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      fail(new Error(`Relay rejected upgrade (${res.statusCode ?? 502})`));
    });
    ws.once('error', (err) => {
      fail(err instanceof Error ? err : new Error('Relay WebSocket error'));
    });
    ws.once('close', (code, reasonBuf) => {
      if (!settled) {
        const reason = reasonBuf.toString('utf8').trim();
        fail(new Error(reason || `Relay WebSocket closed (${code})`));
      }
    });

    ws.once('open', () => {
      if (settled || raceSignal.aborted) {
        ws.terminate();
        return;
      }
      const duplex = createWebSocketStream(ws, { highWaterMark: 262_144 });
      duplexStream = duplex;
      duplex.on('error', (err) => {
        if (!settled) fail(err instanceof Error ? err : new Error('Relay stream error'));
        else tlsSocket?.destroy(err instanceof Error ? err : undefined);
      });
      const socket = connect({
        socket: duplex,
        servername: 'kiki.peer',
        rejectUnauthorized: false,
        minVersion: 'TLSv1.3',
      });
      tlsSocket = socket;
      handshakes.add(socket);

      const onTlsError = (err: Error) => fail(err);
      const onTlsClose = () => {
        if (!settled) fail(new Error('Relay inner TLS handshake closed'));
        duplex.destroy();
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000);
        }
      };
      socket.once('error', onTlsError);
      socket.once('close', onTlsClose);

      socket.once('secureConnect', () => {
        if (settled || raceSignal.aborted) {
          socket.destroy();
          return;
        }
        const certificate = socket.getPeerX509Certificate();
        const actual = certificate === undefined ? undefined : spkiFingerprint(certificate.publicKey);
        if (actual === undefined || actual !== fingerprint) {
          fail(new AdmissionError(409, 'identity_changed'));
          return;
        }
        settled = true;
        socket.off('error', onTlsError);
        cleanupListeners();
        ws.once('close', () => {
          if (!socket.destroyed) socket.destroy();
        });
        ws.once('error', () => {
          if (!socket.destroyed) socket.destroy();
        });
        const carrier: ActiveTransport = transit ? 'relay_transit' : 'relay';
        const redactedUrl = redactEndpointForDisplay(safeRelayUrl);
        socketProvenance.set(socket, {
          carrier,
          kind: 'relay',
          redactedUrl,
          pinVerified: true,
          hops: buildHopsForRoute(carrier, redactedUrl),
          rttMs: Math.max(1, Date.now() - startedAt),
          connectedAt: Date.now(),
          lastBytesWritten: socket.bytesWritten,
          lastBytesRead: socket.bytesRead,
        });
        resolve({ socket, actualFingerprint: actual });
      });
    });
  });
}

function dialSingleP2pCandidate(
  dialer: P2pIceDialer,
  fingerprint: string,
  keepAlive: boolean,
  raceSignal: AbortSignal,
  handshakes: Set<TLSSocket>,
): Promise<{ readonly socket: TLSSocket; readonly actualFingerprint: string }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let settled = false;
    let tcpSocket: ReturnType<typeof connectNetSocket> | undefined;
    let tlsSocket: TLSSocket | undefined;

    const cleanup = () => {
      if (tlsSocket !== undefined) handshakes.delete(tlsSocket);
      raceSignal.removeEventListener('abort', onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket?.destroy();
      tcpSocket?.destroy();
      reject(error);
    };

    const onAbort = () => {
      fail(raceSignal.reason instanceof Error ? raceSignal.reason : new Error('P2P TLS handshake cancelled'));
    };

    raceSignal.addEventListener('abort', onAbort, { once: true });
    if (raceSignal.aborted) {
      onAbort();
      return;
    }

    void dialer.mintToken().then(({ tokenHex, port }) => {
      if (settled || raceSignal.aborted) return;
      const preface = Buffer.from(tokenHex, 'hex');
      if (preface.byteLength !== 32) {
        fail(new Error('Invalid P2P stream token length'));
        return;
      }
      const tcp = connectNetSocket({ host: '127.0.0.1', port, noDelay: true });
      tcpSocket = tcp;
      tcp.once('error', (err) => fail(err));
      tcp.once('close', () => {
        if (!settled) fail(new Error('P2P loopback bridge closed'));
      });
      tcp.once('connect', () => {
        if (settled || raceSignal.aborted) {
          tcp.destroy();
          return;
        }
        tcp.write(preface, (writeErr) => {
          if (writeErr) {
            fail(writeErr);
            return;
          }
          if (settled || raceSignal.aborted) {
            tcp.destroy();
            return;
          }
          const socket = connect({
            socket: tcp,
            servername: 'kiki.peer',
            rejectUnauthorized: false,
            minVersion: 'TLSv1.3',
          });
          tlsSocket = socket;
          if (keepAlive) socket.setKeepAlive(true, 15_000);
          handshakes.add(socket);

          const onTlsError = (err: Error) => fail(err);
          const onTlsClose = () => {
            if (!settled) fail(new Error('P2P inner TLS handshake closed'));
            if (!tcp.destroyed) tcp.destroy();
          };
          socket.once('error', onTlsError);
          socket.once('close', onTlsClose);
          socket.once('secureConnect', () => {
            if (settled || raceSignal.aborted) {
              socket.destroy();
              return;
            }
            const certificate = socket.getPeerX509Certificate();
            const actual = certificate === undefined ? undefined : spkiFingerprint(certificate.publicKey);
            if (actual === undefined || actual !== fingerprint) {
              fail(new AdmissionError(409, 'identity_changed'));
              return;
            }
            settled = true;
            socket.off('error', onTlsError);
            cleanup();
            const p2pUrl = `p2p://${dialer.attemptId}`;
            socketProvenance.set(socket, {
              carrier: 'p2p_ice',
              kind: 'p2p_ice',
              redactedUrl: p2pUrl,
              pinVerified: true,
              hops: buildHopsForRoute('p2p_ice', p2pUrl, dialer.localCandidate, dialer.remoteCandidate),
              ...(dialer.localCandidate === '' ? {} : { localCandidate: dialer.localCandidate }),
              ...(dialer.remoteCandidate === '' ? {} : { remoteCandidate: dialer.remoteCandidate }),
              rttMs: Math.max(1, Date.now() - startedAt),
              connectedAt: Date.now(),
              lastBytesWritten: socket.bytesWritten,
              lastBytesRead: socket.bytesRead,
            });
            resolve({ socket, actualFingerprint: actual });
          });
        });
      });
    }, (error) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

function attachVerifiedConnection(
  agent: Agent,
  fingerprint: string | undefined,
  observed: ((fingerprint: string) => void) | undefined,
  signal: AbortSignal | undefined,
  keepAlive: boolean,
  explicitRoutes?: PinnedCandidateRoutes,
  routeCacheKey?: string,
  explicitP2pDialer?: P2pIceDialer,
): void {
  const internal = agent as InternalAgent;
  const baseAddRequest = internal.addRequest.bind(internal);
  internal.addRequest = (req, options, ...rest) => {
    if (options !== null && typeof options === 'object' && REQUEST_SIGNAL in options) {
      const candidate = options[REQUEST_SIGNAL];
      delete options[REQUEST_SIGNAL];
      if (candidate instanceof AbortSignal) requestSignals.set(req, candidate);
    }
    baseAddRequest(req, options, ...rest);
  };
  const baseCreateSocket = internal.createSocket.bind(internal);
  internal.createSocket = (req, options, cb) => {
    const reqSignal = requestSignals.get(req);
    const nextOptions = reqSignal === undefined ? options : { ...options, [REQUEST_SIGNAL]: reqSignal };
    baseCreateSocket(req, nextOptions, cb);
  };
  agent.createConnection = (options, callback) => {
    const optionBag = options as Record<PropertyKey, unknown>;
    const requestSignal = optionBag[REQUEST_SIGNAL];
    delete optionBag[REQUEST_SIGNAL];
    let handshakes = pendingHandshakes.get(agent);
    if (handshakes === undefined) {
      handshakes = new Set<TLSSocket>();
      pendingHandshakes.set(agent, handshakes);
    }
    const activeHandshakes = handshakes;
    const callerSignal = requestSignal instanceof AbortSignal ? requestSignal : undefined;
    const p2pDialer = explicitP2pDialer ?? (routeCacheKey === undefined ? undefined : activeP2pRoutes.get(routeCacheKey));
    const hasExplicitRoutes = explicitRoutes !== undefined
      && (explicitRoutes.relayEndpoints.length > 0 || explicitRoutes.directEndpoints.length > 1);
    const overallTimeoutMs = hasExplicitRoutes
      ? (explicitRoutes.relayEndpoints.length > 0 ? RELAY_CONNECT_TIMEOUT_MS + 2_000 : DIRECT_CONNECT_TIMEOUT_MS + 1_000)
      : SINGLE_DIRECT_CONNECT_TIMEOUT_MS;
    const signals: AbortSignal[] = [AbortSignal.timeout(overallTimeoutMs)];
    if (signal !== undefined) signals.push(signal);
    if (callerSignal !== undefined) signals.push(callerSignal);
    const deadline = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);

    const runStandardRoutes = (): undefined => {
      if (hasExplicitRoutes) {
        if (explicitRoutes.relayEndpoints.length > 0 && fingerprint === undefined) {
          queueMicrotask(() => callback!(new AdmissionError(409, 'connection_requires_tls'), undefined as unknown as TLSSocket));
          return undefined;
        }
        const raceController = new AbortController();
        const raceSignal = AbortSignal.any([deadline, raceController.signal]);
        const now = Date.now();
        const allDirect = [...explicitRoutes.directEndpoints];
        const allRelay = [...explicitRoutes.relayEndpoints];
        const totalAll = allDirect.length + allRelay.length;
        if (totalAll === 0) {
          queueMicrotask(() => callback!(new Error('No connection candidates configured'), undefined as unknown as TLSSocket));
          return undefined;
        }

        const isCooledDown = (url: string): boolean => {
          if (routeCacheKey === undefined) return false;
          const until = failedCandidates.get(`${routeCacheKey}\0${url}`);
          if (until === undefined) return false;
          if (until <= now) {
            failedCandidates.delete(`${routeCacheKey}\0${url}`);
            return false;
          }
          return true;
        };

        const healthyDirect = allDirect.filter((url) => !isCooledDown(url));
        const healthyRelay = allRelay.filter((url) => !isCooledDown(url));
        const directList = healthyDirect.length + healthyRelay.length > 0 ? healthyDirect : allDirect;
        const relayList = healthyDirect.length + healthyRelay.length > 0 ? healthyRelay : allRelay;

        const cachedWinner = routeCacheKey === undefined ? undefined : winningRoutes.get(routeCacheKey);
        const activeWinner = cachedWinner !== undefined
          && now - cachedWinner.wonAt < WINNING_ROUTE_TTL_MS
          && ((cachedWinner.kind === 'direct' && directList.includes(cachedWinner.url))
            || (cachedWinner.kind === 'relay' && relayList.includes(cachedWinner.url)))
          ? cachedWinner
          : undefined;

        const remainingDirect = activeWinner?.kind === 'direct'
          ? directList.filter((url) => url !== activeWinner.url)
          : directList;
        const remainingRelay = activeWinner?.kind === 'relay'
          ? relayList.filter((url) => url !== activeWinner.url)
          : relayList;
        const totalCandidates = (activeWinner !== undefined ? 1 : 0) + remainingDirect.length + remainingRelay.length;

        let won = false;
        let inFlightCount = 0;
        let completedFailures = 0;
        let nextRelayIndex = 0;
        let fallbackLaunched = activeWinner === undefined;
        let identityMismatchError: AdmissionError | undefined;
        let firstError: Error | undefined;
        const staggerTimers = new Set<ReturnType<typeof setTimeout>>();

        const clearTimers = () => {
          for (const t of staggerTimers) clearTimeout(t);
          staggerTimers.clear();
        };

        const recordWinner = (
          url: string,
          kind: 'direct' | 'relay',
          winnerSocket: TLSSocket,
          rttMs: number,
        ) => {
          if (routeCacheKey === undefined) return;
          const nowTs = Date.now();
          failedCandidates.delete(`${routeCacheKey}\0${url}`);
          const prov = socketProvenance.get(winnerSocket);
          if (prov !== undefined) {
            updateObservedPath(routeCacheKey, prov, rttMs);
          }
          const incumbent = winningRoutes.get(routeCacheKey);
          const incumbentAlive = incumbent !== undefined
            && nowTs - incumbent.wonAt < WINNING_ROUTE_TTL_MS
            && !failedCandidates.has(`${routeCacheKey}\0${incumbent.url}`);
          if (incumbentAlive && incumbent.url !== url) {
            const prevChallenge = switchChallenges.get(routeCacheKey);
            const rounds = prevChallenge?.url === url ? prevChallenge.rounds + 1 : 1;
            const netChanged = nowTs - lastNetworkChangedAt < NETWORK_CHANGE_WINDOW_MS;
            if (!shouldSwitchPeerRoute(incumbent.rttMs, rttMs, rounds, netChanged)) {
              switchChallenges.set(routeCacheKey, { url, rounds });
              return;
            }
          }
          switchChallenges.delete(routeCacheKey);
          winningRoutes.set(routeCacheKey, {
            url,
            kind,
            transport: classifyEndpointTransport(url, kind),
            rttMs,
            wonAt: nowTs,
          });
        };

        const recordFailure = (url: string, err: unknown) => {
          if (routeCacheKey === undefined || won || raceSignal.aborted) return;
          if (err instanceof AdmissionError && err.reason === 'identity_changed') return;
          failedCandidates.set(`${routeCacheKey}\0${url}`, Date.now() + FAILED_CANDIDATE_COOLDOWN_MS);
          const current = winningRoutes.get(routeCacheKey);
          if (current?.url === url) {
            winningRoutes.delete(routeCacheKey);
            switchChallenges.delete(routeCacheKey);
          }
        };

        const onCandidateSuccess = (
          url: string,
          kind: 'direct' | 'relay',
          winner: { readonly socket: TLSSocket; readonly actualFingerprint: string },
          rttMs: number,
        ) => {
          if (won) {
            winner.socket.destroy();
            return;
          }
          won = true;
          clearTimers();
          recordWinner(url, kind, winner.socket, rttMs);
          raceController.abort(new Error('Happy-Eyeballs candidate won'));
          observed?.(winner.actualFingerprint);
          callback!(null, winner.socket);
        };

        const launchRemainingCandidates = () => {
          if (won || raceSignal.aborted || fallbackLaunched) return;
          fallbackLaunched = true;
          for (const directUrl of remainingDirect) {
            inFlightCount += 1;
            const startedAt = Date.now();
            const directSignal = AbortSignal.any([raceSignal, AbortSignal.timeout(DIRECT_CONNECT_TIMEOUT_MS)]);
            void dialSingleDirectCandidate(directUrl, fingerprint, keepAlive, directSignal, activeHandshakes).then(
              (winner) => onCandidateSuccess(directUrl, 'direct', winner, Math.max(1, Date.now() - startedAt)),
              (error) => onCandidateFailure(directUrl, error),
            );
          }
          if (remainingRelay.length > 0) {
            if (remainingDirect.length === 0) {
              launchRelayIndex(0);
            } else {
              scheduleNextRelayAfter(HAPPY_EYEBALLS_STAGGER_MS);
            }
          }
        };

        const maybeStartNextRelayImmediately = () => {
          if (won || raceSignal.aborted) return;
          if (!fallbackLaunched) {
            clearTimers();
            launchRemainingCandidates();
            return;
          }
          if (inFlightCount === 0 && nextRelayIndex < remainingRelay.length) {
            clearTimers();
            launchRelayIndex(nextRelayIndex);
          }
        };

        const onCandidateFailure = (url: string, err: unknown) => {
          inFlightCount = Math.max(0, inFlightCount - 1);
          completedFailures += 1;
          recordFailure(url, err);
          const normalizedErr = err instanceof Error ? err : new Error(String(err));
          if (normalizedErr instanceof AdmissionError && normalizedErr.reason === 'identity_changed') {
            identityMismatchError ??= normalizedErr;
          } else {
            firstError ??= normalizedErr;
          }
          if (won) return;
          if (completedFailures >= totalCandidates) {
            clearTimers();
            callback!(identityMismatchError ?? firstError ?? normalizedErr, undefined as unknown as TLSSocket);
            return;
          }
          maybeStartNextRelayImmediately();
        };

        const scheduleNextRelayAfter = (delayMs: number) => {
          if (won || raceSignal.aborted || nextRelayIndex >= remainingRelay.length) return;
          const timer = setTimeout(() => {
            staggerTimers.delete(timer);
            if (!won && !raceSignal.aborted && nextRelayIndex < remainingRelay.length) {
              launchRelayIndex(nextRelayIndex);
            }
          }, delayMs);
          timer.unref?.();
          staggerTimers.add(timer);
        };

        const launchRelayIndex = (idx: number) => {
          if (won || raceSignal.aborted || idx !== nextRelayIndex || idx >= remainingRelay.length) return;
          nextRelayIndex += 1;
          inFlightCount += 1;
          const startedAt = Date.now();
          const relayUrl = remainingRelay[idx]!;
          const timeoutMs = isRelayTransitUrl(relayUrl) ? TRANSIT_CONNECT_TIMEOUT_MS : RELAY_CONNECT_TIMEOUT_MS;
          const relaySignal = AbortSignal.any([raceSignal, AbortSignal.timeout(timeoutMs)]);
          void dialSingleRelayCandidate(relayUrl, fingerprint!, relaySignal, activeHandshakes).then(
            (winner) => onCandidateSuccess(relayUrl, 'relay', winner, Math.max(1, Date.now() - startedAt)),
            (error) => onCandidateFailure(relayUrl, error),
          );
          if (nextRelayIndex < remainingRelay.length) {
            scheduleNextRelayAfter(HAPPY_EYEBALLS_STAGGER_MS);
          }
        };

        if (activeWinner !== undefined) {
          inFlightCount += 1;
          const startedAt = Date.now();
          if (activeWinner.kind === 'direct') {
            const winnerSignal = AbortSignal.any([raceSignal, AbortSignal.timeout(DIRECT_CONNECT_TIMEOUT_MS)]);
            void dialSingleDirectCandidate(activeWinner.url, fingerprint, keepAlive, winnerSignal, activeHandshakes).then(
              (winner) => onCandidateSuccess(activeWinner.url, 'direct', winner, Math.max(1, Date.now() - startedAt)),
              (error) => onCandidateFailure(activeWinner.url, error),
            );
          } else {
            const timeoutMs = isRelayTransitUrl(activeWinner.url) ? TRANSIT_CONNECT_TIMEOUT_MS : RELAY_CONNECT_TIMEOUT_MS;
            const winnerSignal = AbortSignal.any([raceSignal, AbortSignal.timeout(timeoutMs)]);
            void dialSingleRelayCandidate(activeWinner.url, fingerprint!, winnerSignal, activeHandshakes).then(
              (winner) => onCandidateSuccess(activeWinner.url, 'relay', winner, Math.max(1, Date.now() - startedAt)),
              (error) => onCandidateFailure(activeWinner.url, error),
            );
          }
          if (remainingDirect.length + remainingRelay.length > 0) {
            const fallbackTimer = setTimeout(() => {
              staggerTimers.delete(fallbackTimer);
              launchRemainingCandidates();
            }, HAPPY_EYEBALLS_STAGGER_MS);
            fallbackTimer.unref?.();
            staggerTimers.add(fallbackTimer);
          }
        } else {
          for (const directUrl of remainingDirect) {
            inFlightCount += 1;
            const startedAt = Date.now();
            const directSignal = AbortSignal.any([raceSignal, AbortSignal.timeout(DIRECT_CONNECT_TIMEOUT_MS)]);
            void dialSingleDirectCandidate(directUrl, fingerprint, keepAlive, directSignal, activeHandshakes).then(
              (winner) => onCandidateSuccess(directUrl, 'direct', winner, Math.max(1, Date.now() - startedAt)),
              (error) => onCandidateFailure(directUrl, error),
            );
          }
          if (remainingRelay.length > 0) {
            if (remainingDirect.length === 0) {
              launchRelayIndex(0);
            } else {
              scheduleNextRelayAfter(HAPPY_EYEBALLS_STAGGER_MS);
            }
          }
        }

        return undefined;
      }

      const singleStartedAt = Date.now();
      const socket: TLSSocket = connect({
        ...options,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.3',
      } as ConnectionOptions);
      socket.setNoDelay(true);
      if (keepAlive) socket.setKeepAlive(true, 15_000);
      activeHandshakes.add(socket);
      let settled = false;
      const abort = () => socket.destroy(deadline.reason instanceof Error ? deadline.reason : new Error('TLS handshake cancelled'));
      const closed = () => fail(new Error('TLS handshake closed'));
      const cleanup = () => {
        activeHandshakes.delete(socket);
        deadline.removeEventListener('abort', abort);
        socket.off('close', closed);
        socket.off('error', fail);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        callback!(error, socket);
      };
      socket.once('error', fail);
      socket.once('close', closed);
      deadline.addEventListener('abort', abort, { once: true });
      if (deadline.aborted) abort();
      socket.once('secureConnect', () => {
        if (settled || deadline.aborted) return;
        const certificate = socket.getPeerX509Certificate();
        const actual = certificate === undefined ? undefined : spkiFingerprint(certificate.publicKey);
        if (actual === undefined || (fingerprint !== undefined && actual !== fingerprint)) {
          socket.destroy(new AdmissionError(409, 'identity_changed'));
          return;
        }
        settled = true;
        cleanup();
        const rttMs = Math.max(1, Date.now() - singleStartedAt);
        if (routeCacheKey !== undefined) {
          const sep = routeCacheKey.lastIndexOf('|');
          const origin = sep >= 0 ? routeCacheKey.slice(0, sep) : routeCacheKey;
          const carrier = classifyEndpointTransport(origin, 'direct');
          const redactedUrl = redactEndpointForDisplay(origin);
          const prov: SocketProvenance = {
            carrier,
            kind: 'direct',
            redactedUrl,
            pinVerified: fingerprint !== undefined,
            hops: buildHopsForRoute(carrier, redactedUrl),
            rttMs,
            connectedAt: Date.now(),
            lastBytesWritten: socket.bytesWritten,
            lastBytesRead: socket.bytesRead,
          };
          socketProvenance.set(socket, prov);
          updateObservedPath(routeCacheKey, prov, rttMs);
          winningRoutes.set(routeCacheKey, {
            url: origin,
            kind: 'direct',
            transport: carrier,
            rttMs,
            wonAt: Date.now(),
          });
        }
        observed?.(actual);
        callback!(null, socket);
      });
      return undefined;
    };

    if (p2pDialer !== undefined && fingerprint !== undefined) {
      const p2pStartedAt = Date.now();
      const p2pSignal = AbortSignal.any([deadline, AbortSignal.timeout(P2P_CONNECT_TIMEOUT_MS)]);
      void dialSingleP2pCandidate(p2pDialer, fingerprint, keepAlive, p2pSignal, activeHandshakes).then(
        (winner) => {
          const rttMs = Math.max(1, Date.now() - p2pStartedAt);
          if (routeCacheKey !== undefined) {
            const prov = socketProvenance.get(winner.socket);
            if (prov !== undefined) {
              updateObservedPath(routeCacheKey, prov, rttMs);
            }
          }
          observed?.(winner.actualFingerprint);
          callback!(null, winner.socket);
        },
        (error) => {
          if (error instanceof AdmissionError && error.reason === 'identity_changed') {
            callback!(error, undefined as unknown as TLSSocket);
            return;
          }
          if (explicitP2pDialer !== undefined || deadline.aborted) {
            callback!(error instanceof Error ? error : new Error(String(error)), undefined as unknown as TLSSocket);
            return;
          }
          if (routeCacheKey !== undefined && activeP2pRoutes.get(routeCacheKey)?.attemptId === p2pDialer.attemptId) {
            activeP2pRoutes.delete(routeCacheKey);
            const w = winningRoutes.get(routeCacheKey);
            if (w?.kind === 'p2p_ice') winningRoutes.delete(routeCacheKey);
          }
          runStandardRoutes();
        },
      );
      return undefined;
    }

    return runStandardRoutes();
  };
}

export function requirePinnedTls(endpoint: string | URL, fingerprint?: string): void {
  if (fingerprint !== undefined && !['https:', 'wss:'].includes(new URL(endpoint).protocol)) throw new AdmissionError(409, 'connection_requires_tls');
}

export function pinnedAgent(
  fingerprint?: string,
  observed?: (fingerprint: string) => void,
  signal?: AbortSignal,
  candidates?: PinnedCandidateRoutes,
  p2pDialer?: P2pIceDialer,
): Agent {
  const agent = new Agent({ keepAlive: false, maxCachedSessions: 0 });
  attachVerifiedConnection(agent, fingerprint, observed, signal, false, candidates, undefined, p2pDialer);
  return agent;
}

export function pooledPinnedAgent(
  endpoint: string | URL,
  fingerprint: string,
  candidates?: PinnedCandidateRoutes,
): Agent {
  requirePinnedTls(endpoint, fingerprint);
  const origin = canonicalAgentOrigin(endpoint);
  const normalized = normalizeFingerprint(fingerprint);
  const key = poolKey(origin, normalized);
  const resolvedCandidates = candidates ?? candidateRoutes.get(key);
  const p2pDialer = activeP2pRoutes.get(key);
  const routesKey = serializeRoutesKey(resolvedCandidates, p2pDialer?.attemptId);
  const now = Date.now();
  const existing = pooledAgents.get(key);
  const winner = winningRoutes.get(key);
  const observedRttMs = observedPaths.get(key)?.rttMs;
  const directRecoveryDue = winner !== undefined
    && now - winner.wonAt >= WINNING_ROUTE_TTL_MS
    && (winner.kind === 'relay'
      || (winner.transport === 'tailscale' && (observedRttMs ?? winner.rttMs) >= SLOW_TAILSCALE_RTT_MS));
  if (existing !== undefined && existing.routesKey === routesKey && !directRecoveryDue) {
    existing.lastUsedAt = now;
    return existing.agent;
  }
  if (directRecoveryDue) {
    winningRoutes.delete(key);
    switchChallenges.delete(key);
  }
  if (existing !== undefined) {
    pooledAgents.delete(key);
    retireAgentGracefully(key, existing);
  }
  sweepIdleAgents(now);
  if (pooledAgents.size >= MAX_POOLED_AGENTS) {
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [candidateKey, candidate] of pooledAgents) {
      if (agentHasActiveSockets(candidate.agent)) continue;
      if (candidate.lastUsedAt < oldestAt) {
        oldestAt = candidate.lastUsedAt;
        oldestKey = candidateKey;
      }
    }
    if (oldestKey !== undefined) {
      const evicted = pooledAgents.get(oldestKey);
      pooledAgents.delete(oldestKey);
      if (evicted !== undefined) destroyPinnedAgent(evicted.agent);
    }
  }
  const agent = new Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 16,
    maxFreeSockets: 4,
    maxCachedSessions: 16,
    timeout: 45_000,
  });
  const carrierHint: ActiveTransport =
    p2pDialer !== undefined
      ? 'p2p_ice'
      : observedPaths.get(key)?.carrier ?? classifyEndpointTransport(origin, 'direct');
  attachVerifiedConnection(agent, normalized, undefined, undefined, true, resolvedCandidates, key);
  pooledAgents.set(key, { agent, origin, fingerprint: normalized, routesKey, carrierHint, lastUsedAt: now });
  ensureSweepTimer();
  return agent;
}

export function evictPinnedAgent(endpoint?: string | URL, fingerprint?: string): void {
  if (endpoint === undefined && fingerprint === undefined) {
    closePinnedAgents();
    return;
  }
  let targetOrigin: string | undefined;
  if (endpoint !== undefined) {
    try {
      const parsed = new URL(endpoint);
      if (['https:', 'wss:'].includes(parsed.protocol)) {
        targetOrigin = `https://${parsed.host}`;
      } else {
        return;
      }
    } catch {
      return;
    }
  }
  const normalized = fingerprint === undefined ? undefined : normalizeFingerprint(fingerprint);
  for (const [key, entry] of pooledAgents) {
    if (targetOrigin !== undefined && entry.origin !== targetOrigin) continue;
    if (normalized !== undefined && entry.fingerprint !== normalized) continue;
    pooledAgents.delete(key);
    winningRoutes.delete(key);
    switchChallenges.delete(key);
    destroyPinnedAgent(entry.agent);
  }
  for (const draining of drainingAgents) {
    const sep = draining.key.lastIndexOf('|');
    const entryOrigin = sep >= 0 ? draining.key.slice(0, sep) : draining.key;
    const entryFp = sep >= 0 ? draining.key.slice(sep + 1) : '';
    if (targetOrigin !== undefined && entryOrigin !== targetOrigin) continue;
    if (normalized !== undefined && entryFp !== normalized) continue;
    finalizeDrainingEntry(draining);
  }
}

export function closePinnedAgents(): void {
  if (sweepTimer !== undefined) {
    clearInterval(sweepTimer);
    sweepTimer = undefined;
  }
  for (const dialer of activeP2pRoutes.values()) {
    void dialer.close().catch(() => undefined);
  }
  activeP2pRoutes.clear();
  observedPaths.clear();
  clearRouteHealthForKey();
  for (const draining of drainingAgents) {
    finalizeDrainingEntry(draining);
  }
  for (const [key, entry] of pooledAgents) {
    pooledAgents.delete(key);
    destroyPinnedAgent(entry.agent);
  }
}

export function isRetryableTransportError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof AdmissionError) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return false;
  const code = (error as NodeJS.ErrnoException).code ?? (error.cause instanceof Error ? (error.cause as NodeJS.ErrnoException).code : undefined);
  if (code !== undefined && ['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'ERR_SOCKET_CLOSED'].includes(code)) {
    return true;
  }
  return /socket hang up|TLS handshake closed|network socket disconnected|other side closed/i.test(error.message);
}

const PRE_DISPATCH_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export function isPreDispatchTransportError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof AdmissionError) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return false;
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor instanceof Error; depth += 1) {
    const code = (cursor as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && PRE_DISPATCH_ERROR_CODES.has(code)) return true;
    if (cursor instanceof AggregateError && cursor.errors.length > 0 && cursor.errors.every((entry) => isPreDispatchTransportError(entry))) {
      return true;
    }
    cursor = cursor.cause;
  }
  return false;
}

export interface PeerFetchInit extends RequestInit {
  readonly idempotentRetry?: boolean;
  readonly candidates?: PinnedCandidateRoutes;
  readonly headersTimeoutMs?: number;
  readonly maxDecompressedBytes?: number;
  readonly p2pDialer?: P2pIceDialer;
}

export function isIdempotentHttpMethod(method: string | undefined): boolean {
  const normalized = (method ?? 'GET').trim().toUpperCase();
  return normalized === 'GET' || normalized === 'HEAD';
}

function isReplayableBody(body: RequestInit['body']): boolean {
  return body === undefined || body === null || typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array;
}

function createResponseDecompressor(
  encoding: string | null,
  maxOutputLength: number,
): Readable & NodeJS.WritableStream | undefined {
  if (encoding === null) return undefined;
  const normalized = encoding.trim().toLowerCase();
  const options = { maxOutputLength };
  if (normalized === 'zstd') return createZstdDecompress(options);
  if (normalized === 'br') return createBrotliDecompress(options);
  if (normalized === 'gzip' || normalized === 'x-gzip') return createGunzip(options);
  if (normalized === 'deflate') return createInflate(options);
  return undefined;
}

function createByteLimitTransform(maxBytes: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      const size = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk));
      seen += size;
      if (seen > maxBytes) {
        callback(new RangeError(`Decompressed peer response exceeded ${maxBytes} bytes`));
        return;
      }
      callback(null, chunk);
    },
  });
}

function resolveReusedSocketHeadersTimeoutMs(routeCacheKey?: string): number {
  const rttMs = routeCacheKey === undefined ? undefined : observedPaths.get(routeCacheKey)?.rttMs;
  if (rttMs !== undefined && Number.isFinite(rttMs) && rttMs > 0) {
    return Math.max(MIN_REUSED_SOCKET_HEADERS_TIMEOUT_MS, Math.min(MAX_REUSED_SOCKET_HEADERS_TIMEOUT_MS, Math.round(rttMs * 3)));
  }
  return DEFAULT_REUSED_SOCKET_HEADERS_TIMEOUT_MS;
}

function dispatchPinnedRequest(
  url: string | URL,
  init: PeerFetchInit,
  agent: Agent,
  routeCacheKey?: string,
): Promise<{ response: Response } | { retryableReusedError: Error } | { error: unknown; evictPool: boolean }> {
  return new Promise((resolve) => {
    const callerSignal = init.signal ?? undefined;
    if (callerSignal?.aborted) {
      resolve({
        error: callerSignal.reason instanceof Error ? callerSignal.reason : new Error('Request aborted'),
        evictPool: false,
      });
      return;
    }
    const requestStartedAt = performance.now();
    let responded = false;
    let settled = false;
    let headersTimer: ReturnType<typeof setTimeout> | undefined;
    const canIdempotentRetry = (init.idempotentRetry === true || isIdempotentHttpMethod(init.method))
      && isReplayableBody(init.body);
    const effectiveHeadersTimeoutMs = init.headersTimeoutMs !== undefined && init.headersTimeoutMs > 0
      ? init.headersTimeoutMs
      : canIdempotentRetry
        ? resolveReusedSocketHeadersTimeoutMs(routeCacheKey)
        : undefined;
    const reusedOnlyHeadersTimeout = init.headersTimeoutMs === undefined && effectiveHeadersTimeoutMs !== undefined;
    const handshakeController = callerSignal === undefined && effectiveHeadersTimeoutMs === undefined ? undefined : new AbortController();
    const finish = (outcome: { response: Response } | { retryableReusedError: Error } | { error: unknown; evictPool: boolean }) => {
      if (settled) return;
      settled = true;
      if (headersTimer !== undefined) {
        clearTimeout(headersTimer);
        headersTimer = undefined;
      }
      callerSignal?.removeEventListener('abort', onCallerAbort);
      resolve(outcome);
    };
    const outboundHeaders = new Headers(init.headers);
    if (!outboundHeaders.has('accept-encoding') && !outboundHeaders.has('range')) {
      outboundHeaders.set('accept-encoding', 'zstd, br, gzip');
    }
    const req = request(
      url,
      {
        method: init.method,
        headers: Object.fromEntries(outboundHeaders),
        agent,
        ...(init.headersTimeoutMs !== undefined && init.headersTimeoutMs > 0 ? { timeout: init.headersTimeoutMs } : {}),
        [REQUEST_SIGNAL]: handshakeController?.signal,
      } as Parameters<typeof request>[1],
      (res) => {
        if (callerSignal?.aborted) {
          const reason = callerSignal.reason instanceof Error ? callerSignal.reason : new Error('Request aborted');
          res.destroy(reason);
          finish({ error: reason, evictPool: false });
          return;
        }
        responded = true;
        if (headersTimer !== undefined) {
          clearTimeout(headersTimer);
          headersTimer = undefined;
        }
        if (routeCacheKey !== undefined) {
          const rttMs = Math.max(1, Math.round(performance.now() - requestStartedAt));
          syncSocketBytesToObservedPath(routeCacheKey, res.socket as TLSSocket | undefined, rttMs);
          res.once('end', () => {
            syncSocketBytesToObservedPath(routeCacheKey, res.socket as TLSSocket | undefined);
          });
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
        }
        const noBody = [204, 205, 304].includes(res.statusCode!) || init.method === 'HEAD';
        let responseStream: ReadableStream<Uint8Array> | null = null;
        if (!noBody) {
          const maxDecompressedBytes = init.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_RESPONSE_BYTES;
          const decompressor = createResponseDecompressor(headers.get('content-encoding'), maxDecompressedBytes);
          let bodySource: Readable;
          let limiter: Transform | undefined;
          if (decompressor !== undefined) {
            headers.delete('content-encoding');
            headers.delete('content-length');
            limiter = createByteLimitTransform(maxDecompressedBytes);
            res.on('error', (streamErr) => {
              decompressor.destroy(streamErr);
              limiter?.destroy(streamErr);
            });
            decompressor.on('error', (streamErr) => {
              limiter?.destroy(streamErr);
              if (!res.destroyed) res.destroy(streamErr);
            });
            limiter.on('error', (streamErr) => {
              if (!decompressor.destroyed) decompressor.destroy(streamErr);
              if (!res.destroyed) res.destroy(streamErr);
            });
            limiter.on('close', () => {
              if (!decompressor.destroyed) decompressor.destroy();
              if (!res.destroyed) res.destroy();
            });
            decompressor.on('close', () => {
              if (!res.destroyed) res.destroy();
            });
            res.pipe(decompressor).pipe(limiter);
            bodySource = limiter;
          } else {
            bodySource = res;
          }
          if (callerSignal !== undefined) {
            const onBodyAbort = () => {
              const reason = callerSignal.reason instanceof Error
                ? callerSignal.reason
                : new DOMException('Request aborted', 'AbortError');
              if (limiter !== undefined && !limiter.destroyed) limiter.destroy(reason);
              if (decompressor !== undefined && !decompressor.destroyed) decompressor.destroy(reason);
              if (!res.destroyed) res.destroy(reason);
            };
            const detachBodyAbort = () => {
              callerSignal.removeEventListener('abort', onBodyAbort);
            };
            callerSignal.addEventListener('abort', onBodyAbort, { once: true });
            res.once('end', detachBodyAbort);
            res.once('close', detachBodyAbort);
            if (bodySource !== res) {
              bodySource.once('close', detachBodyAbort);
              bodySource.once('error', detachBodyAbort);
            }
          }
          responseStream = Readable.toWeb(bodySource) as ReadableStream<Uint8Array>;
        }
        finish({
          response: new Response(
            responseStream,
            { status: res.statusCode, statusText: res.statusMessage, headers },
          ),
        });
      },
    );
    if (effectiveHeadersTimeoutMs !== undefined && effectiveHeadersTimeoutMs > 0) {
      headersTimer = setTimeout(() => {
        if (responded || settled) return;
        if (reusedOnlyHeadersTimeout && !req.reusedSocket) return;
        const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        handshakeController?.abort(timeoutErr);
        const canRetryStaleSocket = req.reusedSocket
          && !callerSignal?.aborted
          && canIdempotentRetry;
        req.destroy(timeoutErr);
        if (canRetryStaleSocket) {
          finish({ retryableReusedError: timeoutErr });
          return;
        }
        finish({ error: timeoutErr, evictPool: req.reusedSocket });
      }, effectiveHeadersTimeoutMs);
      headersTimer.unref?.();
    }
    const onCallerAbort = () => {
      const reason = callerSignal?.reason instanceof Error ? callerSignal.reason : new Error('Request aborted');
      const isTimeoutAbort = reason.name === 'TimeoutError';
      handshakeController?.abort(reason);
      req.destroy(reason);
      finish({ error: reason, evictPool: !responded && req.reusedSocket && isTimeoutAbort });
    };
    req.on('timeout', () => {
      if (responded || settled) return;
      const timeoutErr = new DOMException('The socket timed out before response headers arrived', 'TimeoutError');
      handshakeController?.abort(timeoutErr);
      req.destroy(timeoutErr);
      if (req.reusedSocket && !callerSignal?.aborted && canIdempotentRetry) {
        finish({ retryableReusedError: timeoutErr });
        return;
      }
      finish({ error: timeoutErr, evictPool: req.reusedSocket });
    });
    req.on('error', (error) => {
      if (callerSignal?.aborted) {
        const reason = callerSignal.reason instanceof Error ? callerSignal.reason : error;
        finish({ error: reason, evictPool: !responded && req.reusedSocket && reason.name === 'TimeoutError' });
        return;
      }
      const isStaleSocketTimeout = error.name === 'TimeoutError'
        || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
      if (
        !responded
        && req.reusedSocket
        && canIdempotentRetry
        && (isRetryableTransportError(error) || isStaleSocketTimeout)
      ) {
        finish({ retryableReusedError: error });
        return;
      }
      finish({ error, evictPool: !responded && req.reusedSocket && isStaleSocketTimeout });
    });
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    if (init.body === undefined || init.body === null) req.end();
    else if (typeof init.body === 'string' || Buffer.isBuffer(init.body) || init.body instanceof Uint8Array) req.end(init.body);
    else {
      const body = init.body instanceof Readable ? init.body : Readable.from(init.body as AsyncIterable<Uint8Array>);
      body.once('error', (error) => req.destroy(error));
      req.once('close', () => body.destroy());
      body.pipe(req);
    }
  });
}

export async function peerFetch(url: string | URL, init: PeerFetchInit = {}, fingerprint?: string, observed?: (fingerprint: string) => void): Promise<Response> {
  requirePinnedTls(url, fingerprint);
  const { idempotentRetry: _idempotentRetry, candidates, headersTimeoutMs: _headersTimeoutMs, maxDecompressedBytes: _maxDecompressedBytes, p2pDialer, ...requestInit } = init;
  if (fingerprint === undefined && observed === undefined && candidates === undefined && p2pDialer === undefined) {
    return fetch(url, { ...requestInit, redirect: 'error' });
  }
  const usePool = fingerprint !== undefined && observed === undefined && candidates === undefined && p2pDialer === undefined;
  const routeCacheKey = usePool ? poolKey(canonicalAgentOrigin(url), normalizeFingerprint(fingerprint)) : undefined;
  const agent = usePool
    ? pooledPinnedAgent(url, fingerprint)
    : pinnedAgent(fingerprint, observed, requestInit.signal ?? undefined, candidates, p2pDialer);
  const first = await dispatchPinnedRequest(url, init, agent, routeCacheKey);
  if ('response' in first) return first.response;
  if ('error' in first) {
    if (first.evictPool) evictPinnedAgent(url, fingerprint);
    throw first.error;
  }
  evictPinnedAgent(url, fingerprint);
  const retryAgent = usePool
    ? pooledPinnedAgent(url, fingerprint)
    : pinnedAgent(fingerprint, observed, requestInit.signal ?? undefined, candidates, p2pDialer);
  const second = await dispatchPinnedRequest(url, init, retryAgent, routeCacheKey);
  if ('response' in second) return second.response;
  if ('error' in second) {
    if (second.evictPool) evictPinnedAgent(url, fingerprint);
    throw second.error;
  }
  throw second.retryableReusedError;
}

export function isLegacyTlsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return ['ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_PACKET_LENGTH_TOO_LONG', 'ERR_SSL_RECORD_LAYER_FAILURE'].includes(code ?? '')
    || code === 'EPROTO' && /wrong version number|packet length too long|record layer failure|unknown protocol/i.test(error.message);
}
