import { Agent, request } from 'node:https';
import type { ClientRequest } from 'node:http';
import { isIP } from 'node:net';
import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib';
import { RELAY_WS_SUBPROTOCOL, normalizeRelayEndpoint, type ActiveTransport } from '@kiki/protocol';
import { createWebSocketStream, WebSocket } from 'ws';
import { AdmissionError } from './admission';
import { spkiFingerprint } from './tlsIdentity';

const IDLE_AGENT_TTL_MS = 120_000;
const MAX_POOLED_AGENTS = 64;
const HAPPY_EYEBALLS_STAGGER_MS = 300;
const DIRECT_CONNECT_TIMEOUT_MS = 6_000;
const RELAY_CONNECT_TIMEOUT_MS = 10_000;
const SINGLE_DIRECT_CONNECT_TIMEOUT_MS = 6_000;
const WINNING_ROUTE_TTL_MS = 5 * 60_000;
const FAILED_CANDIDATE_COOLDOWN_MS = 30_000;
const SWITCH_IMPROVEMENT_PCT = 0.2;
const SWITCH_MARGIN_MS = 15;
const SWITCH_ROUNDS_DEFAULT = 2;
const SWITCH_ROUNDS_AFTER_NETWORK_CHANGE = 1;
const NETWORK_CHANGE_WINDOW_MS = 30_000;
const REQUEST_SIGNAL = Symbol('kiki.peerTls.requestSignal');

export interface PinnedCandidateRoutes {
  readonly directEndpoints: readonly string[];
  readonly relayEndpoints: readonly string[];
}

export interface SelectedPeerRoute {
  readonly url: string;
  readonly kind: 'direct' | 'relay';
  readonly transport: ActiveTransport;
  readonly rttMs: number;
}

interface PooledAgentEntry {
  agent: Agent;
  origin: string;
  fingerprint: string;
  routesKey: string;
  lastUsedAt: number;
}

interface WinningRouteEntry {
  readonly url: string;
  readonly kind: 'direct' | 'relay';
  readonly transport: ActiveTransport;
  readonly rttMs: number;
  readonly wonAt: number;
}

interface SwitchChallengeState {
  readonly url: string;
  readonly rounds: number;
}

const pooledAgents = new Map<string, PooledAgentEntry>();
const candidateRoutes = new Map<string, PinnedCandidateRoutes>();
const winningRoutes = new Map<string, WinningRouteEntry>();
const switchChallenges = new Map<string, SwitchChallengeState>();
const failedCandidates = new Map<string, number>();
const pendingHandshakes = new WeakMap<Agent, Set<TLSSocket>>();
const requestSignals = new WeakMap<ClientRequest, AbortSignal>();
let sweepTimer: ReturnType<typeof setInterval> | undefined;
let lastNetworkChangedAt = 0;

/** Classifies a direct or relay peer URL into its semantic `ActiveTransport` bucket. */
export function classifyEndpointTransport(url: string, kind: 'direct' | 'relay' = 'direct'): ActiveTransport {
  if (kind === 'relay') return 'relay';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') return 'relay';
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

/** Evaluates whether a challenger route beats the current incumbent under v42 switch hysteresis. */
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

/** Returns the active selected route for a pinned peer, if known. */
export function getSelectedPeerRoute(endpoint: string | URL, fingerprint?: string): SelectedPeerRoute | undefined {
  if (fingerprint === undefined) return undefined;
  try {
    const key = poolKey(canonicalAgentOrigin(endpoint), normalizeFingerprint(fingerprint));
    const entry = winningRoutes.get(key);
    if (entry === undefined) return undefined;
    return { url: entry.url, kind: entry.kind, transport: entry.transport, rttMs: entry.rttMs };
  } catch {
    return undefined;
  }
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

function serializeRoutesKey(routes: PinnedCandidateRoutes | undefined): string {
  if (routes === undefined) return '';
  return `${routes.directEndpoints.join(',')}||${routes.relayEndpoints.join(',')}`;
}

/** Registers Happy-Eyeballs direct and relay candidate endpoints for a pinned peer origin. */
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
      evictPinnedAgent(endpoint, fingerprint);
    }
    return;
  }
  const previous = candidateRoutes.get(key);
  candidateRoutes.set(key, {
    directEndpoints: [...routes.directEndpoints],
    relayEndpoints: [...routes.relayEndpoints],
  });
  if (serializeRoutesKey(previous) !== serializeRoutesKey(routes)) {
    clearRouteHealthForKey(key);
    evictPinnedAgent(endpoint, fingerprint);
  }
}

function clearRouteHealthForKey(key?: string): void {
  if (key === undefined) {
    winningRoutes.clear();
    switchChallenges.clear();
    failedCandidates.clear();
    return;
  }
  winningRoutes.delete(key);
  switchChallenges.delete(key);
  const prefix = `${key}\0`;
  for (const candidateKey of [...failedCandidates.keys()]) {
    if (candidateKey.startsWith(prefix)) failedCandidates.delete(candidateKey);
  }
}

/** Clears registered candidate routes for a specific peer or all peers. */
export function clearPinnedCandidateRoutes(endpoint?: string | URL, fingerprint?: string): void {
  if (endpoint === undefined && fingerprint === undefined) {
    candidateRoutes.clear();
    clearRouteHealthForKey();
    return;
  }
  const targetOrigin = endpoint === undefined ? undefined : canonicalAgentOrigin(endpoint);
  const normalized = fingerprint === undefined ? undefined : normalizeFingerprint(fingerprint);
  for (const key of [...candidateRoutes.keys()]) {
    const sep = key.lastIndexOf('|');
    const entryOrigin = sep >= 0 ? key.slice(0, sep) : key;
    const entryFp = sep >= 0 ? key.slice(sep + 1) : '';
    if (targetOrigin !== undefined && entryOrigin !== targetOrigin) continue;
    if (normalized !== undefined && entryFp !== normalized) continue;
    candidateRoutes.delete(key);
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
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Invalid direct endpoint'));
      return;
    }
    const rawHost = parsed.hostname.replaceAll(/^\[|\]$/g, '');
    const port = Number(parsed.port || (parsed.protocol === 'http:' ? '80' : '443'));
    const socket = connect({
      host: rawHost,
      port,
      ...(isIP(rawHost) === 0 ? { servername: rawHost } : {}),
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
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
    let settled = false;
    let tlsSocket: TLSSocket | undefined;
    let duplexStream: ReturnType<typeof createWebSocketStream> | undefined;
    const ws = new WebSocket(safeRelayUrl, [RELAY_WS_SUBPROTOCOL], {
      perMessageDeflate: false,
      followRedirects: false,
      handshakeTimeout: RELAY_CONNECT_TIMEOUT_MS,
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
        minVersion: 'TLSv1.2',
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
        resolve({ socket, actualFingerprint: actual });
      });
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
    const hasExplicitRoutes = explicitRoutes !== undefined
      && (explicitRoutes.relayEndpoints.length > 0 || explicitRoutes.directEndpoints.length > 1);
    const overallTimeoutMs = hasExplicitRoutes
      ? (explicitRoutes.relayEndpoints.length > 0 ? RELAY_CONNECT_TIMEOUT_MS + 2_000 : DIRECT_CONNECT_TIMEOUT_MS + 1_000)
      : SINGLE_DIRECT_CONNECT_TIMEOUT_MS;
    const signals: AbortSignal[] = [AbortSignal.timeout(overallTimeoutMs)];
    if (signal !== undefined) signals.push(signal);
    if (callerSignal !== undefined) signals.push(callerSignal);
    const deadline = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);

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

      const recordWinner = (url: string, kind: 'direct' | 'relay', rttMs: number) => {
        if (routeCacheKey === undefined) return;
        const nowTs = Date.now();
        failedCandidates.delete(`${routeCacheKey}\0${url}`);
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
        recordWinner(url, kind, rttMs);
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
            (err) => onCandidateFailure(directUrl, err),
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
        const relaySignal = AbortSignal.any([raceSignal, AbortSignal.timeout(RELAY_CONNECT_TIMEOUT_MS)]);
        void dialSingleRelayCandidate(relayUrl, fingerprint!, relaySignal, activeHandshakes).then(
          (winner) => onCandidateSuccess(relayUrl, 'relay', winner, Math.max(1, Date.now() - startedAt)),
          (err) => onCandidateFailure(relayUrl, err),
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
            (err) => onCandidateFailure(activeWinner.url, err),
          );
        } else {
          const winnerSignal = AbortSignal.any([raceSignal, AbortSignal.timeout(RELAY_CONNECT_TIMEOUT_MS)]);
          void dialSingleRelayCandidate(activeWinner.url, fingerprint!, winnerSignal, activeHandshakes).then(
            (winner) => onCandidateSuccess(activeWinner.url, 'relay', winner, Math.max(1, Date.now() - startedAt)),
            (err) => onCandidateFailure(activeWinner.url, err),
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
            (err) => onCandidateFailure(directUrl, err),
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
    const socket: TLSSocket = connect({ ...options, rejectUnauthorized: false } as ConnectionOptions);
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
      if (routeCacheKey !== undefined) {
        const sep = routeCacheKey.lastIndexOf('|');
        const origin = sep >= 0 ? routeCacheKey.slice(0, sep) : routeCacheKey;
        winningRoutes.set(routeCacheKey, {
          url: origin,
          kind: 'direct',
          transport: classifyEndpointTransport(origin, 'direct'),
          rttMs: Math.max(1, Date.now() - singleStartedAt),
          wonAt: Date.now(),
        });
      }
      observed?.(actual);
      callback!(null, socket);
    });
    return undefined;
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
): Agent {
  const agent = new Agent({ keepAlive: false, maxCachedSessions: 0 });
  attachVerifiedConnection(agent, fingerprint, observed, signal, false, candidates);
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
  const routesKey = serializeRoutesKey(resolvedCandidates);
  const now = Date.now();
  const existing = pooledAgents.get(key);
  if (existing !== undefined && existing.routesKey === routesKey) {
    existing.lastUsedAt = now;
    return existing.agent;
  }
  if (existing !== undefined) {
    pooledAgents.delete(key);
    destroyPinnedAgent(existing.agent);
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
  attachVerifiedConnection(agent, normalized, undefined, undefined, true, resolvedCandidates, key);
  pooledAgents.set(key, { agent, origin, fingerprint: normalized, routesKey, lastUsedAt: now });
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
}

export function closePinnedAgents(): void {
  if (sweepTimer !== undefined) {
    clearInterval(sweepTimer);
    sweepTimer = undefined;
  }
  clearRouteHealthForKey();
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

export interface PeerFetchInit extends RequestInit {
  readonly idempotentRetry?: boolean;
  readonly candidates?: PinnedCandidateRoutes;
  readonly headersTimeoutMs?: number;
}

export function isIdempotentHttpMethod(method: string | undefined): boolean {
  const normalized = (method ?? 'GET').trim().toUpperCase();
  return normalized === 'GET' || normalized === 'HEAD';
}

function isReplayableBody(body: RequestInit['body']): boolean {
  return body === undefined || body === null || typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array;
}

function createResponseDecompressor(encoding: string | null): Readable & NodeJS.WritableStream | undefined {
  if (encoding === null) return undefined;
  const normalized = encoding.trim().toLowerCase();
  if (normalized === 'zstd') return createZstdDecompress();
  if (normalized === 'br') return createBrotliDecompress();
  if (normalized === 'gzip' || normalized === 'x-gzip') return createGunzip();
  if (normalized === 'deflate') return createInflate();
  return undefined;
}

function dispatchPinnedRequest(url: string | URL, init: PeerFetchInit, agent: Agent): Promise<{ response: Response } | { retryableReusedError: Error }> {
  return new Promise((resolve, reject) => {
    const callerSignal = init.signal ?? undefined;
    if (callerSignal?.aborted) {
      reject(callerSignal.reason instanceof Error ? callerSignal.reason : new Error('Request aborted'));
      return;
    }
    let responded = false;
    let settled = false;
    let headersTimer: ReturnType<typeof setTimeout> | undefined;
    const handshakeController = callerSignal === undefined && init.headersTimeoutMs === undefined ? undefined : new AbortController();
    const finish = (outcome: { response: Response } | { retryableReusedError: Error } | { error: unknown }) => {
      if (settled) return;
      settled = true;
      if (headersTimer !== undefined) {
        clearTimeout(headersTimer);
        headersTimer = undefined;
      }
      callerSignal?.removeEventListener('abort', onCallerAbort);
      if ('error' in outcome) reject(outcome.error);
      else resolve(outcome);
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
        [REQUEST_SIGNAL]: handshakeController?.signal,
      } as Parameters<typeof request>[1],
      (res) => {
        responded = true;
        if (headersTimer !== undefined) {
          clearTimeout(headersTimer);
          headersTimer = undefined;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
        }
        const noBody = [204, 205, 304].includes(res.statusCode!) || init.method === 'HEAD';
        let responseStream: ReadableStream<Uint8Array> | null = null;
        if (!noBody) {
          const decompressor = createResponseDecompressor(headers.get('content-encoding'));
          if (decompressor !== undefined) {
            headers.delete('content-encoding');
            headers.delete('content-length');
            res.on('error', (streamErr) => { decompressor.destroy(streamErr); });
            decompressor.on('close', () => { if (!res.destroyed) res.destroy(); });
            res.pipe(decompressor);
            responseStream = Readable.toWeb(decompressor) as ReadableStream<Uint8Array>;
          } else {
            responseStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
          }
        }
        finish({
          response: new Response(
            responseStream,
            { status: res.statusCode, statusText: res.statusMessage, headers },
          ),
        });
      },
    );
    if (init.headersTimeoutMs !== undefined && init.headersTimeoutMs > 0) {
      headersTimer = setTimeout(() => {
        if (responded || settled) return;
        const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        handshakeController?.abort(timeoutErr);
        const canRetryStaleSocket = req.reusedSocket
          && !callerSignal?.aborted
          && (init.idempotentRetry === true || isIdempotentHttpMethod(init.method))
          && isReplayableBody(init.body);
        req.destroy(timeoutErr);
        if (canRetryStaleSocket) {
          finish({ retryableReusedError: timeoutErr });
          return;
        }
        finish({ error: timeoutErr });
      }, init.headersTimeoutMs);
      headersTimer.unref?.();
    }
    const onCallerAbort = () => {
      const reason = callerSignal?.reason instanceof Error ? callerSignal.reason : new Error('Request aborted');
      handshakeController?.abort(reason);
      req.destroy(reason);
      finish({ error: reason });
    };
    req.on('error', (error) => {
      if (callerSignal?.aborted) {
        finish({ error: callerSignal.reason instanceof Error ? callerSignal.reason : error });
        return;
      }
      const isStaleSocketTimeout = error.name === 'TimeoutError'
        || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
      if (
        !responded
        && req.reusedSocket
        && (init.idempotentRetry === true || isIdempotentHttpMethod(init.method))
        && isReplayableBody(init.body)
        && (isRetryableTransportError(error) || isStaleSocketTimeout)
      ) {
        finish({ retryableReusedError: error });
        return;
      }
      finish({ error });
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
  const { idempotentRetry: _idempotentRetry, candidates, headersTimeoutMs: _headersTimeoutMs, ...requestInit } = init;
  if (fingerprint === undefined && observed === undefined && candidates === undefined) return fetch(url, { ...requestInit, redirect: 'error' });
  const usePool = fingerprint !== undefined && observed === undefined && candidates === undefined;
  const agent = usePool ? pooledPinnedAgent(url, fingerprint) : pinnedAgent(fingerprint, observed, requestInit.signal ?? undefined, candidates);
  const first = await dispatchPinnedRequest(url, init, agent);
  if ('response' in first) return first.response;
  evictPinnedAgent(url, fingerprint);
  const retryAgent = usePool ? pooledPinnedAgent(url, fingerprint) : pinnedAgent(fingerprint, observed, requestInit.signal ?? undefined, candidates);
  const second = await dispatchPinnedRequest(url, init, retryAgent);
  if ('response' in second) return second.response;
  throw second.retryableReusedError;
}

export function isLegacyTlsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return ['ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_PACKET_LENGTH_TOO_LONG', 'ERR_SSL_RECORD_LAYER_FAILURE'].includes(code ?? '')
    || code === 'EPROTO' && /wrong version number|packet length too long|record layer failure|unknown protocol/i.test(error.message);
}
