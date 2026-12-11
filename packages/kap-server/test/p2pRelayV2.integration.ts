import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createConnectionKlient, createKlient } from '@kiki/klient/http';
import {
  RELAY_WS_SUBPROTOCOL,
  formatPairingUri,
  parsePairingUri,
  relayStatusSchema,
  type RelayStatus,
} from '@kiki/protocol';
import { buildP2pHelper } from '../scripts/build-p2p-helper.mjs';
import { P2pCoordinator } from '../src/services/p2p/coordinator';
import { startServer, type RunningServer } from '../src/start';
import {
  closePinnedAgents,
  getPeerPathSnapshot,
  peerFetch,
  setPinnedCandidateRoutes,
} from '../src/services/connections/peerTls';
import { loadPeerTlsIdentity, spkiFingerprint } from '../src/services/connections/tlsIdentity';
import { startKikiRelayServer } from './fixtures/kiki-relay-server.mjs';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

const servers: RunningServer[] = [];
const controlledRelays: ControlledV2Relay[] = [];
const httpServers: Server[] = [];
const homes: string[] = [];
let builtHelperPath = '';

beforeAll(async () => {
  const built = await buildP2pHelper();
  builtHelperPath = built.path;
}, 180_000);

afterEach(async () => {
  closePinnedAgents();
  for (const server of servers.splice(0).toReversed()) {
    await server.close();
  }
  for (const relay of controlledRelays.splice(0).toReversed()) {
    await relay.close();
  }
  for (const srv of httpServers.splice(0).toReversed()) {
    srv.closeAllConnections?.();
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }
  for (const home of homes.splice(0)) {
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

async function bootServer(extraEnv?: Record<string, string>): Promise<{ readonly server: RunningServer; readonly home: string }> {
  const home = await mkdtemp(join(tmpdir(), 'kiki-p2p-v2-e2e-'));
  homes.push(home);
  await mkdir(join(home, 'workspace'), { recursive: true });
  const server = await startServer({
    homeDir: home,
    port: 0,
    host: '127.0.0.1',
    hostIdentity: TEST_HOST_IDENTITY,
    logLevel: 'silent',
    env: {
      ...process.env,
      KIKI_P2P_HELPER_PATH: builtHelperPath,
      KIKI_P2P_ALLOW_LOOPBACK: '1',
      KIKI_DISABLE_LAN_PEER_LISTENERS: '1',
      ...extraEnv,
    },
  });
  servers.push(server);
  return { server, home };
}

const serverOrigin = (server: RunningServer) => `http://127.0.0.1:${server.port}`;

async function ownerApi<T = unknown>(
  server: RunningServer,
  path: string,
  init?: { readonly method?: string; readonly body?: unknown },
): Promise<T> {
  const res = await fetch(`${serverOrigin(server)}${path}`, {
    method: init?.method ?? 'GET',
    headers: {
      authorization: `Bearer ${server.localOwnerToken}`,
      ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  expect(res.status, `${init?.method ?? 'GET'} ${path}`).toBe(200);
  const json = (await res.json()) as { code: number; data: T };
  expect(json.code).toBe(0);
  return json.data;
}

interface ControlledV2Relay {
  readonly port: number;
  readonly publicUrl: string;
  readonly innerWsUrl: string;
  readonly shareUri: string;
  setProbeAvailable(ok: boolean): void;
  setProbeDelayMs(ms: number): void;
  setStreamBlocked(blocked: boolean): void;
  sendAdaptiveOpen(count: number): void;
  sendTransitRefresh(transitIngress: readonly { readonly nodeId: string; readonly url: string; readonly iat: string }[]): void;
  warmPoolSize(): number;
  close(): Promise<void>;
}

async function startControlledV2Relay(options: {
  readonly nodeId: string;
  readonly region: string;
  readonly stunPort?: number;
  readonly bbr?: 'active' | 'unavailable';
  readonly transitPeers?: readonly string[];
  readonly transitTargetUrl?: string;
  readonly probeDelayMs?: number;
}): Promise<ControlledV2Relay> {
  let probeOk = true;
  let probeDelayMs = options.probeDelayMs ?? 0;
  let streamBlocked = false;
  const controlSockets = new Set<WebSocket>();
  let warmCount = 0;

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has(RELAY_WS_SUBPROTOCOL) ? RELAY_WS_SUBPROTOCOL : ''),
  });

  const proxyServer = createHttpServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (parsed.pathname === '/v1/probe') {
      const send = () => {
        if (!probeOk) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(
          JSON.stringify({
            ok: true,
            version: 2,
            ts: Date.now(),
            impl: 'go',
            nodeId: options.nodeId,
            region: options.region,
            carriers: ['wss'],
            ...(options.stunPort === undefined ? {} : { stunPort: options.stunPort }),
            bbr: options.bbr ?? 'active',
            ...(options.transitPeers === undefined ? {} : { transitPeers: options.transitPeers }),
          }),
        );
      };
      if (probeDelayMs > 0) setTimeout(send, probeDelayMs).unref?.();
      else send();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  proxyServer.listen(0, '127.0.0.1');
  await once(proxyServer, 'listening');
  const port = (proxyServer.address() as { port: number }).port;
  const publicUrl = `ws://127.0.0.1:${port}`;
  const shareUri = `kiki-relay://127.0.0.1:${port}?name=${encodeURIComponent(options.nodeId)}&token=${encodeURIComponent(`token-${options.nodeId}`)}&insecure=1`;

  const inner = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    publicUrl,
    secret: `secret-${options.nodeId}`,
    hostToken: `token-${options.nodeId}`,
    label: options.nodeId,
  });
  const innerWsBase = `ws://127.0.0.1:${inner.port}`;

  proxyServer.on('upgrade', (req, socket, head) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (parsed.pathname === '/v1/stream' && streamBlocked) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    if (parsed.pathname === '/v1/transit') {
      if (options.transitTargetUrl === undefined) {
        socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      const target = parsed.searchParams.get('target') ?? '';
      const rt = parsed.searchParams.get('rt') ?? '';
      const upstreamUrl = `${options.transitTargetUrl}/v1/stream?target=${encodeURIComponent(target)}&rt=${encodeURIComponent(rt)}`;
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        const upstreamWs = new WebSocket(upstreamUrl, [RELAY_WS_SUBPROTOCOL], { perMessageDeflate: false });
        const queued: Buffer[] = [];
        let open = false;
        upstreamWs.on('open', () => {
          open = true;
          for (const chunk of queued.splice(0)) upstreamWs.send(chunk, { binary: true });
        });
        clientWs.on('message', (data) => {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (!open) queued.push(buf);
          else if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(buf, { binary: true });
        });
        upstreamWs.on('message', (data) => {
          if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: true });
        });
        clientWs.once('close', () => upstreamWs.close());
        upstreamWs.once('close', () => clientWs.close());
        clientWs.once('error', () => upstreamWs.terminate());
        upstreamWs.once('error', () => clientWs.terminate());
      });
      return;
    }

    const upstreamUrl = `${innerWsBase}${req.url ?? ''}`;
    const headers: Record<string, string> = {};
    if (typeof req.headers.authorization === 'string') headers['authorization'] = req.headers.authorization;
    const isControl = parsed.pathname === '/v1/host';
    const isPool = parsed.pathname === '/v1/pool';
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      if (isControl) controlSockets.add(clientWs);
      if (isPool) warmCount += 1;
      const upstreamWs = new WebSocket(upstreamUrl, [RELAY_WS_SUBPROTOCOL], { headers, perMessageDeflate: false });
      const queued: Array<{ data: Buffer; isBinary: boolean }> = [];
      let open = false;
      upstreamWs.on('open', () => {
        open = true;
        for (const item of queued.splice(0)) upstreamWs.send(item.data, { binary: item.isBinary });
      });
      clientWs.on('message', (data, isBinary) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (!open) queued.push({ data: buf, isBinary });
        else if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(buf, { binary: isBinary });
      });
      upstreamWs.on('message', (data, isBinary) => {
        if (isControl && !isBinary) {
          const text = (Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)).toString('utf8');
          try {
            const msg = JSON.parse(text) as Record<string, unknown>;
            if (msg['type'] === 'registered') {
              if (options.stunPort !== undefined) msg['stunPort'] = options.stunPort;
              msg['nodeId'] = options.nodeId;
              msg['region'] = options.region;
              if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.send(JSON.stringify(msg), { binary: false });
              }
              return;
            }
          } catch {}
        }
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
      });
      const cleanup = () => {
        if (isControl) controlSockets.delete(clientWs);
        if (isPool) warmCount = Math.max(0, warmCount - 1);
      };
      clientWs.once('close', () => { cleanup(); upstreamWs.close(); });
      upstreamWs.once('close', () => { cleanup(); clientWs.close(); });
      clientWs.once('error', () => { cleanup(); upstreamWs.terminate(); });
      upstreamWs.once('error', () => { cleanup(); clientWs.terminate(); });
    });
  });

  const controlled: ControlledV2Relay = {
    port,
    publicUrl,
    innerWsUrl: innerWsBase,
    shareUri,
    setProbeAvailable: (ok) => { probeOk = ok; },
    setProbeDelayMs: (ms) => { probeDelayMs = ms; },
    setStreamBlocked: (blocked) => { streamBlocked = blocked; },
    sendAdaptiveOpen: (count) => {
      for (const ws of controlSockets) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'open', count }));
        }
      }
    },
    sendTransitRefresh: (transitIngress) => {
      for (const ws of controlSockets) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'transit_refresh', transitIngress }));
        }
      }
    },
    warmPoolSize: () => Math.max(warmCount, inner.stats().warmSockets),
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      proxyServer.closeAllConnections?.();
      await new Promise<void>((resolveClose) => proxyServer.close(() => resolveClose()));
      await inner.stop();
    },
  };
  controlledRelays.push(controlled);
  return controlled;
}

describe('Kiki P2P ICE DataChannel + TLS 1.3 + Relay v2 Policy & Transit', () => {
  it('connects via Relay, punches real Pion ICE p2p_ice with inner TLS 1.3 + SPKI pin, drains active WS cleanly, and keeps serving RPC after Relay /v1/stream is severed', async () => {
    const relay = await startControlledV2Relay({ nodeId: 'sg-1', region: 'SG', stunPort: 3478 });
    const target = await bootServer();
    const source = await bootServer();
    const owner = createKlient({ endpoint: serverOrigin(target.server), token: target.server.localOwnerToken });
    const local = createKlient({ endpoint: serverOrigin(source.server), token: source.server.localOwnerToken });

    try {
      await ownerApi(target.server, '/api/remote-connections/inbound', { method: 'PUT', body: { enabled: true } });
      await ownerApi(target.server, '/api/remote-connections/relays/nodes', {
        method: 'POST',
        body: { uri: relay.shareUri },
      });

      await vi.waitFor(async () => {
        const st = relayStatusSchema.parse(await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays'));
        expect(st.nodes[0]?.connected).toBe(true);
        expect(st.nodes[0]?.region).toBe('SG');
        expect(st.nodes[0]?.capabilities?.impl).toBe('go');
        expect(st.nodes[0]?.capabilities?.bbr).toBe('active');
        expect(st.nodes[0]?.capabilities?.stunPort).toBe(3478);
      }, { timeout: 10_000 });

      const issued = await owner.rest!.connections.createPairCode({ allowBridge: false });
      const qrUri = formatPairingUri({
        endpoint: 'https://127.0.0.1:1',
        relayEndpoints: issued.relayEndpoints,
        code: issued.code,
        fingerprint: issued.tlsFingerprint,
      });
      const parsedQr = parsePairingUri(qrUri)!;

      const paired = await local.rest!.connections.pair({
        endpoint: parsedQr.endpoint,
        relayEndpoints: [...parsedQr.relayEndpoints!],
        code: parsedQr.code,
        fingerprint: parsedQr.fingerprint,
        requestBridge: false,
        backgroundSummary: false,
      });
      expect(paired.state).toBe('online');

      const remote = createConnectionKlient({
        endpoint: serverOrigin(source.server),
        token: source.server.localOwnerToken,
        connectionId: paired.id,
      });

      try {
        const receivedEvents: unknown[] = [];
        const wsSub = remote.events.on('kosong.changed', (ev) => receivedEvents.push(ev));
        await wsSub.ready;

        await owner.global.sessions.create({ sessionId: 'pre-p2p-session', workDir: join(target.home, 'workspace') });
        const initialSessions = await remote.global.sessions.list({});
        expect(initialSessions.items.some((s) => s.id === 'pre-p2p-session')).toBe(true);

        await vi.waitFor(async () => {
          const list = await local.rest!.connections.list();
          const conn = list.find((entry) => entry.id === paired.id);
          expect(conn?.activeTransport).toBe('p2p_ice');
          expect(conn?.pathSnapshot?.carrier).toBe('p2p_ice');
          expect(conn?.pathSnapshot?.pinVerified).toBe(true);
          expect(conn?.pathSnapshot?.localCandidate).toBeTruthy();
          expect(conn?.pathSnapshot?.remoteCandidate).toBeTruthy();
          expect(conn?.activeEndpoint).not.toContain('rt=');
          expect(JSON.stringify(conn?.pathSnapshot)).not.toContain('rt=');
        }, { timeout: 15_000 });

        relay.setStreamBlocked(true);

        await owner.global.sessions.create({ sessionId: 'post-relay-severed-p2p', workDir: join(target.home, 'workspace') });
        const afterSevered = await remote.global.sessions.list({});
        expect(afterSevered.items.some((s) => s.id === 'post-relay-severed-p2p')).toBe(true);

        const freshRemote = createConnectionKlient({
          endpoint: serverOrigin(source.server),
          token: source.server.localOwnerToken,
          connectionId: paired.id,
        });
        try {
          const metaOverP2p = await freshRemote.rest!.meta();
          expect(typeof metaOverP2p.capabilities).toBe('object');
          const snap = getPeerPathSnapshot(paired.endpoint, paired.pinnedFingerprint);
          expect(snap?.carrier).toBe('p2p_ice');
          expect(snap?.pinVerified).toBe(true);
          expect((snap?.bytesSent ?? 0) + (snap?.bytesReceived ?? 0)).toBeGreaterThan(0);
        } finally {
          await freshRemote.close();
        }
        wsSub.dispose();
      } finally {
        await remote.close();
      }
    } finally {
      await local.close();
      await owner.close();
    }
  }, 90_000);

  it('re-probes a recovered direct endpoint after the winning relay route TTL expires', async () => {
    const relay = await startControlledV2Relay({ nodeId: 'recovery-1', region: 'SG' });
    const target = await bootServer();
    const source = await bootServer();
    const owner = createKlient({ endpoint: serverOrigin(target.server), token: target.server.localOwnerToken });
    const local = createKlient({ endpoint: serverOrigin(source.server), token: source.server.localOwnerToken });

    try {
      await ownerApi(target.server, '/api/remote-connections/inbound', { method: 'PUT', body: { enabled: true } });
      await ownerApi(target.server, '/api/remote-connections/relays/nodes', {
        method: 'POST',
        body: { uri: relay.shareUri },
      });
      await vi.waitFor(async () => {
        const st = relayStatusSchema.parse(await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays'));
        expect(st.nodes[0]?.connected).toBe(true);
      }, { timeout: 10_000 });

      const reservation = createHttpServer();
      reservation.listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      const recoveredPort = (reservation.address() as { port: number }).port;
      await new Promise<void>((resolve) => reservation.close(() => resolve()));

      const issued = await owner.rest!.connections.createPairCode({ allowBridge: false });
      const paired = await local.rest!.connections.pair({
        endpoint: 'https://127.0.0.1:1',
        relayEndpoints: issued.relayEndpoints,
        code: issued.code,
        fingerprint: issued.tlsFingerprint,
        requestBridge: false,
        backgroundSummary: false,
      });
      source.server.remoteConnections.applyRelayPolicyChange({ p2pEnabled: false });
      const recoveredEndpoint = `https://127.0.0.1:${recoveredPort}`;
      setPinnedCandidateRoutes(paired.endpoint, paired.pinnedFingerprint!, {
        directEndpoints: [paired.endpoint, recoveredEndpoint],
        relayEndpoints: paired.relayEndpoints ?? [],
      });

      const initial = await peerFetch(`${paired.endpoint}/test`, {}, paired.pinnedFingerprint);
      await initial.body?.cancel();
      expect(getPeerPathSnapshot(paired.endpoint, paired.pinnedFingerprint)?.carrier).toBe('relay');

      const tls = await loadPeerTlsIdentity(target.home);
      const recovered = createHttpsServer({ key: tls.key, cert: tls.cert }, (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('recovered-direct');
      });
      httpServers.push(recovered);
      recovered.listen(recoveredPort, '127.0.0.1');
      await once(recovered, 'listening');

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
        const upgraded = await peerFetch(`${paired.endpoint}/test`, {}, paired.pinnedFingerprint);
        expect(upgraded.status).toBe(200);
        expect(await upgraded.text()).toBe('recovered-direct');
        expect(getPeerPathSnapshot(paired.endpoint, paired.pinnedFingerprint)?.carrier).toBe('lan');
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await local.close();
      await owner.close();
    }
  }, 45_000);

  it('rejects a P2P route whose verified probe is slower than the current carrier', async () => {
    const relay = await startControlledV2Relay({ nodeId: 'slow-p2p-1', region: 'SG', stunPort: 3478 });
    const target = await bootServer();
    const source = await bootServer();
    const owner = createKlient({ endpoint: serverOrigin(target.server), token: target.server.localOwnerToken });
    const local = createKlient({ endpoint: serverOrigin(source.server), token: source.server.localOwnerToken });
    const upgradeSpy = vi.spyOn(P2pCoordinator.prototype, 'startOutboundUpgrade');

    try {
      await ownerApi(target.server, '/api/remote-connections/inbound', { method: 'PUT', body: { enabled: true } });
      await ownerApi(target.server, '/api/remote-connections/relays/nodes', {
        method: 'POST',
        body: { uri: relay.shareUri },
      });
      await vi.waitFor(async () => {
        const st = relayStatusSchema.parse(await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays'));
        expect(st.nodes[0]?.connected).toBe(true);
      }, { timeout: 10_000 });

      const issued = await owner.rest!.connections.createPairCode({ allowBridge: false });
      const paired = await local.rest!.connections.pair({
        endpoint: 'https://127.0.0.1:1',
        relayEndpoints: issued.relayEndpoints,
        code: issued.code,
        fingerprint: issued.tlsFingerprint,
        requestBridge: false,
        backgroundSummary: false,
      });
      const tracked = source.server.remoteConnections.get(paired.id);
      tracked.rttMs = 1;
      source.server.remoteConnections.maybeTriggerP2pUpgrade(paired.id);
      await vi.waitFor(() => expect(upgradeSpy).toHaveBeenCalled(), { timeout: 5_000 });
      const call = upgradeSpy.mock.results[0]!;
      const result = await call.value;
      expect(result).toEqual({ promoted: false, reason: 'p2p_route_slower_than_current' });
      expect(getPeerPathSnapshot(paired.endpoint, paired.pinnedFingerprint)?.carrier).not.toBe('p2p_ice');
    } finally {
      upgradeSpy.mockRestore();
      await local.close();
      await owner.close();
    }
  }, 45_000);

  it('enforces security invariants: TLS 1.3 only (rejects TLS 1.2), rejects unauthenticated/owner-only /p2p/signal, rejects wrong SPKI on p2p_ice, and enforces forceRelay', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-tls13-sec-'));
    homes.push(home);
    const tlsId = await loadPeerTlsIdentity(home);
    const fp = spkiFingerprint(new X509Certificate(tlsId.cert).publicKey);

    const tls12Server = createHttpsServer(
      { key: tlsId.key, cert: tlsId.cert, maxVersion: 'TLSv1.2' },
      (_req, res) => {
        res.writeHead(200);
        res.end('legacy');
      },
    );
    httpServers.push(tls12Server);
    tls12Server.listen(0, '127.0.0.1');
    await once(tls12Server, 'listening');
    const tls12Port = (tls12Server.address() as { port: number }).port;

    await expect(
      peerFetch(`https://127.0.0.1:${tls12Port}/`, { method: 'GET' }, fp),
    ).rejects.toThrow();

    const target = await bootServer();
    const source = await bootServer();
    const owner = createKlient({ endpoint: serverOrigin(target.server), token: target.server.localOwnerToken });
    const local = createKlient({ endpoint: serverOrigin(source.server), token: source.server.localOwnerToken });

    try {
      await ownerApi(target.server, '/api/remote-connections/inbound', { method: 'PUT', body: { enabled: true } });
      const inbound = await ownerApi<{ loopbackEndpoint?: string }>(target.server, '/api/remote-connections/inbound');
      expect(inbound.loopbackEndpoint).toBeDefined();
      const loopbackPort = Number(new URL(inbound.loopbackEndpoint!).port);

      await expect(
        new Promise<void>((resolveOk, rejectErr) => {
          const sock = tlsConnect({
            host: '127.0.0.1',
            port: loopbackPort,
            rejectUnauthorized: false,
            maxVersion: 'TLSv1.2',
          });
          sock.once('secureConnect', () => {
            sock.destroy();
            resolveOk();
          });
          sock.once('error', rejectErr);
        }),
      ).rejects.toThrow();

      const anonSignal = await fetch(`${serverOrigin(target.server)}/api/remote-connections/p2p/signal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ attemptId: 'anon_attempt_1234', generation: 1, kind: 'offer', sdp: 'v=0\r\n' }),
      });
      expect(anonSignal.status).toBe(401);

      const ownerOnlySignal = await fetch(`${serverOrigin(target.server)}/api/remote-connections/p2p/signal`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.server.localOwnerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ attemptId: 'owner_attempt_1234', generation: 1, kind: 'offer', sdp: 'v=0\r\n' }),
      });
      expect(ownerOnlySignal.status).toBe(403);

      const relay = await startControlledV2Relay({ nodeId: 'sg-sec', region: 'SG', stunPort: 3478 });
      await ownerApi(target.server, '/api/remote-connections/relays/nodes', {
        method: 'POST',
        body: { uri: relay.shareUri },
      });
      await vi.waitFor(async () => {
        const st = await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays');
        expect(st.nodes[0]?.connected).toBe(true);
      }, { timeout: 10_000 });

      const issued = await owner.rest!.connections.createPairCode({ allowBridge: false });
      const paired = await local.rest!.connections.pair({
        endpoint: 'https://127.0.0.1:1',
        relayEndpoints: [...issued.relayEndpoints!],
        code: issued.code,
        fingerprint: issued.tlsFingerprint,
        requestBridge: false,
        backgroundSummary: false,
      });

      const patched = await ownerApi<{ forceRelay?: boolean }>(
        source.server,
        `/api/remote-connections/${encodeURIComponent(paired.id)}/policy`,
        { method: 'PATCH', body: { forceRelay: true } },
      );
      expect(patched.forceRelay).toBe(true);

      const remote = createConnectionKlient({
        endpoint: serverOrigin(source.server),
        token: source.server.localOwnerToken,
        connectionId: paired.id,
      });
      try {
        await remote.rest!.meta();
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 600));
        const list = await local.rest!.connections.list();
        const rec = list.find((entry) => entry.id === paired.id);
        expect(rec?.forceRelay).toBe(true);
        expect(rec?.activeTransport).toBe('relay');
      } finally {
        await remote.close();
      }

      const wrongFp = issued.tlsFingerprint!.startsWith('0')
        ? `f${issued.tlsFingerprint!.slice(1)}`
        : `0${issued.tlsFingerprint!.slice(1)}`;
      const fakeDialer = {
        attemptId: 'wrong-spki-test',
        localPort: loopbackPort,
        localCandidate: '127.0.0.1:1 (host)',
        remoteCandidate: `127.0.0.1:${loopbackPort} (host)`,
        mintToken: async () => ({ tokenHex: randomBytes(32).toString('hex'), port: loopbackPort }),
        getStats: async () => undefined,
        close: async () => undefined,
      };
      const echoPrefaceServer = createHttpServer();
      const rawBridge = await new Promise<{ port: number; close: () => Promise<void> }>((resolveBridge) => {
        void import('node:net').then(({ createServer, connect }) => {
          const srv = createServer((clientSock) => {
            let skipped = 0;
            const upstream = connect({ host: '127.0.0.1', port: loopbackPort, noDelay: true });
            clientSock.on('data', (chunk: Buffer) => {
              if (skipped < 32) {
                const need = 32 - skipped;
                if (chunk.byteLength <= need) {
                  skipped += chunk.byteLength;
                  return;
                }
                skipped = 32;
                upstream.write(chunk.subarray(need));
                return;
              }
              upstream.write(chunk);
            });
            upstream.pipe(clientSock);
            clientSock.once('close', () => upstream.destroy());
            upstream.once('close', () => clientSock.destroy());
          });
          srv.listen(0, '127.0.0.1', () => {
            const p = (srv.address() as { port: number }).port;
            resolveBridge({
              port: p,
              close: () => new Promise<void>((done) => srv.close(() => done())),
            });
          });
        });
      });
      echoPrefaceServer.close();
      try {
        fakeDialer.mintToken = async () => ({ tokenHex: randomBytes(32).toString('hex'), port: rawBridge.port });
        await expect(
          peerFetch('https://127.0.0.1:1/api/remote-connections/handshake', { p2pDialer: fakeDialer }, wrongFp),
        ).rejects.toThrow(/identity_changed/i);
      } finally {
        await rawBridge.close();
      }
    } finally {
      await local.close();
      await owner.close();
    }
  }, 90_000);

  it('supports Relay v2 preferredNodeId lock, automatic fallback with preferredFallbackReason, recovery back to locked node, adaptive open pool scaling, and 1-leg /v1/transit racing', async () => {
    const relayFast = await startControlledV2Relay({ nodeId: 'sg-1', region: 'SG', stunPort: 3478, probeDelayMs: 0 });
    const relaySlow = await startControlledV2Relay({ nodeId: 'tyo-1', region: 'TYO', stunPort: 3478, probeDelayMs: 60 });
    const relayIngress = await startControlledV2Relay({
      nodeId: 'eu-1',
      region: 'EU',
      transitPeers: ['tyo-1'],
      transitTargetUrl: relaySlow.innerWsUrl,
      probeDelayMs: 80,
    });

    const target = await bootServer();
    const source = await bootServer();
    const owner = createKlient({ endpoint: serverOrigin(target.server), token: target.server.localOwnerToken });
    const local = createKlient({ endpoint: serverOrigin(source.server), token: source.server.localOwnerToken });

    try {
      await ownerApi(target.server, '/api/remote-connections/inbound', { method: 'PUT', body: { enabled: true } });

      const st1 = await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays/nodes', {
        method: 'POST',
        body: { uri: relayFast.shareUri },
      });
      const st2 = await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays/nodes', {
        method: 'POST',
        body: { uri: relaySlow.shareUri },
      });
      const fastNodeId = st1.nodes[0]!.id;
      const slowNodeId = st2.nodes.find((n) => n.url === relaySlow.publicUrl)!.id;

      await vi.waitFor(async () => {
        const st = relayStatusSchema.parse(await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays'));
        expect(st.homeNodeId).toBe(fastNodeId);
        expect(st.revision).toBeGreaterThan(0);
      }, { timeout: 10_000 });

      const locked = relayStatusSchema.parse(
        await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays/policy', {
          method: 'PATCH',
          body: { preferredNodeId: slowNodeId },
        }),
      );
      expect(locked.homeNodeId).toBe(slowNodeId);
      expect(locked.policy?.preferredNodeId).toBe(slowNodeId);
      expect(locked.preferredFallbackReason).toBeUndefined();

      relaySlow.sendAdaptiveOpen(5);
      await vi.waitFor(() => {
        expect(relaySlow.warmPoolSize()).toBeGreaterThanOrEqual(5);
      }, { timeout: 10_000 });

      relaySlow.setProbeAvailable(false);
      const degraded = relayStatusSchema.parse(
        await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays/reprobe', {
          method: 'POST',
        }),
      );
      expect(degraded.homeNodeId).toBe(fastNodeId);
      expect(degraded.preferredFallbackReason).toBeDefined();
      expect(degraded.preferredFallbackReason).toContain('tyo-1');

      relaySlow.setProbeAvailable(true);
      const recovered = relayStatusSchema.parse(
        await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays/reprobe', {
          method: 'POST',
        }),
      );
      expect(recovered.homeNodeId).toBe(slowNodeId);
      expect(recovered.preferredFallbackReason).toBeUndefined();

      await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays/nodes', {
        method: 'POST',
        body: { uri: relayIngress.shareUri },
      });
      await ownerApi<RelayStatus>(target.server, '/api/remote-connections/relays/reprobe', {
        method: 'POST',
      });

      relaySlow.sendTransitRefresh([
        { nodeId: 'eu-1', url: `${relayIngress.publicUrl}/v1/transit`, iat: 'rotated-iat-v2-token' },
      ]);

      let issued = await owner.rest!.connections.createPairCode({ allowBridge: false });
      await vi.waitFor(async () => {
        issued = await owner.rest!.connections.createPairCode({ allowBridge: false });
        const transit = issued.relayEndpoints?.find((ep) => ep.includes('/v1/transit'));
        expect(transit).toBeDefined();
        expect(transit).toContain('iat=rotated-iat-v2-token');
      }, { timeout: 5_000 });
      const transitEndpoint = issued.relayEndpoints?.find((ep) => ep.includes('/v1/transit'));
      expect(transitEndpoint).toBeDefined();
      expect(issued.relayEndpoints?.filter((ep) => ep.includes('/v1/transit'))).toHaveLength(1);

      const pairedTransit = await local.rest!.connections.pair({
        endpoint: 'https://127.0.0.1:1',
        relayEndpoints: [transitEndpoint!],
        code: issued.code,
        fingerprint: issued.tlsFingerprint,
        requestBridge: false,
        backgroundSummary: false,
      });
      await ownerApi(
        source.server,
        `/api/remote-connections/${encodeURIComponent(pairedTransit.id)}/policy`,
        { method: 'PATCH', body: { forceRelay: true } },
      );
      relaySlow.setStreamBlocked(true);

      const remoteTransit = createConnectionKlient({
        endpoint: serverOrigin(source.server),
        token: source.server.localOwnerToken,
        connectionId: pairedTransit.id,
      });
      try {
        const meta = await remoteTransit.rest!.meta();
        expect(typeof meta.capabilities).toBe('object');
        const list = await local.rest!.connections.list();
        const conn = list.find((entry) => entry.id === pairedTransit.id);
        expect(conn?.activeTransport).toBe('relay_transit');
        expect(conn?.pathSnapshot?.carrier).toBe('relay_transit');
        expect(conn?.pathSnapshot?.hops.some((hop) => hop.includes('tyo-1'))).toBe(true);
        expect(conn?.activeEndpoint).not.toContain('rt=');
        expect(conn?.activeEndpoint).not.toContain('iat=');
      } finally {
        await remoteTransit.close();
      }
    } finally {
      await local.close();
      await owner.close();
    }
  }, 90_000);
});
