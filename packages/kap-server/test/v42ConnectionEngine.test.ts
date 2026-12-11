import { createHash, createHmac, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import {
  CONNECTION_PROTOCOL,
  MAX_CONNECTION_ENDPOINTS,
  PEER_BRIDGE_CAPABILITY_CHUNKED_V1,
  PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1,
  formatPairingUri,
  type ConnectionIdentity,
  type RemoteConnection,
} from '@kiki/protocol';
import type { IConfigRegistry } from '@kiki/agent-core-v2';
import type { KlientFrame } from '@kiki/klient/host';
import { registerRemoteConnectionRoutes } from '../src/routes/remoteConnections';
import { listSpaceResources } from '../src/services/spacePreferences/resources';
import { SpacePreferencesStore } from '../src/services/spacePreferences/store';
import { AdmissionError, ConnectionAdmission } from '../src/services/connections/admission';
import { RemoteConnectionManager } from '../src/services/connections/manager';
import {
  DEFAULT_PEER_PORT,
  PeerListeners,
  directAddresses,
  directEndpoints,
  pairOutbound,
  resolvePreferredPeerPort,
} from '../src/services/connections/pairing';
import {
  classifyEndpointTransport,
  closePinnedAgents,
  evictPinnedAgent,
  getSelectedPeerRoute,
  notePeerNetworkChanged,
  peerFetch,
  setPinnedCandidateRoutes,
  shouldSwitchPeerRoute,
} from '../src/services/connections/peerTls';
import { loadPeerTlsIdentity, spkiFingerprint } from '../src/services/connections/tlsIdentity';
import { SshRemoteConnector } from '../src/services/sshRemote/connector';
import type { SystemSshProcess } from '../src/services/sshRemote/process';
import { PeerBridgeConnection, PeerBridgeRegistry } from '../src/transport/klient/peerBridgeSocket';
import { createWireCompressionHook } from '../src/middleware/wireCompression';
import { startServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

const homes: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeIdentity(seed: string): ConnectionIdentity {
  const hex = createHash('sha256').update(seed).digest('hex');
  return {
    homeId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    hostId: `host-${seed}`,
    protocol: CONNECTION_PROTOCOL,
  };
}

function makeUuid(tag: number): string {
  return `11111111-1111-4111-8111-${String(tag).padStart(12, '0')}`;
}

async function createBlackholeTcp(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => { sockets.delete(socket); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP port');
  return {
    port: address.port,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(async () => {
  closePinnedAgents();
  for (const fn of cleanups.splice(0).toReversed()) {
    await fn().catch(() => {});
  }
  for (const dir of homes.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('v42 connection engine and cross-machine stall regressions', () => {
  it('resolves stable default peer port 19918 for ephemeral --port 0 daemons and falls back cleanly on EADDRINUSE', async () => {
    expect(resolvePreferredPeerPort(0, 61234, {})).toBe(DEFAULT_PEER_PORT);
    expect(resolvePreferredPeerPort(58627, 58627, {})).toBe(58627);
    expect(resolvePreferredPeerPort(0, 61234, { KIKI_PEER_PORT: '20918' })).toBe(20918);
    expect(resolvePreferredPeerPort(58627, 58627, { KIKI_PEER_PORT: '0' })).toBe(0);

    const home = await mkdtemp(join(tmpdir(), 'kiki-peer-port-'));
    homes.push(home);
    const tls = await loadPeerTlsIdentity(home);
    const blocker = createNetServer();
    blocker.listen(0, '127.0.0.1');
    await once(blocker, 'listening');
    const busyPort = (blocker.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));

    const app = Fastify({ logger: false });
    await app.ready();
    cleanups.push(() => app.close());

    const listeners = new PeerListeners(app, busyPort, new WeakSet(), true, tls);
    cleanups.push(() => listeners.close());
    await listeners.ensure();
    const loopback = listeners.loopbackUrl();
    expect(loopback).toBeDefined();
    expect(Number(new URL(loopback!).port)).not.toBe(busyPort);
    expect(Number(new URL(loopback!).port)).toBeGreaterThan(0);
  });

  it('deduplicates canonical (homeId, hostId) on ensurePeerBridgeTarget, storeGui, and startup reconcileDuplicates', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-dedup-'));
    homes.push(home);
    const manager = new RemoteConnectionManager(home, makeIdentity('local'));
    cleanups.push(() => manager.close());

    const macIdentity = makeIdentity('mac-target');
    const guiRecord: RemoteConnection = {
      id: makeUuid(1),
      label: 'MacBook Air',
      endpoint: 'https://192.168.1.50:19918',
      pinnedFingerprint: 'a'.repeat(64),
      target: macIdentity,
      credentialRef: makeUuid(1),
      purposes: ['gui'],
      enabled: true,
      backgroundSummary: true,
      state: 'online',
      activeLeases: 0,
    };
    await manager.storePeer(guiRecord, {
      ownerToken: 'tok-gui-1',
      grant: 'tok-gui-1',
      grantId: makeUuid(10),
      revision: 1,
    });

    const attached = await manager.ensurePeerBridgeTarget({
      grantId: makeUuid(20),
      label: 'MacBook Air',
      target: macIdentity,
    });
    expect(attached.id).toBe(guiRecord.id);
    expect(attached.reversePeerGrantId).toBe(makeUuid(20));
    expect(attached.purposes).toEqual(expect.arrayContaining(['gui', 'bridge']));
    expect(manager.list()).toHaveLength(1);

    const internal = (manager as unknown as { records: RemoteConnection[] }).records;
    const dupPeerId = makeUuid(2);
    const ghostPeerId = makeUuid(3);
    const revokedGrantId = makeUuid(30);
    const activeGrantId = makeUuid(31);
    internal.push(
      {
        id: dupPeerId,
        label: 'MacBook Air duplicate',
        endpoint: `peer://${activeGrantId}`,
        target: macIdentity,
        transport: { kind: 'peer_socket', grantId: activeGrantId },
        credentialRef: dupPeerId,
        purposes: ['bridge'],
        enabled: true,
        backgroundSummary: false,
        state: 'offline',
        activeLeases: 0,
      },
      {
        id: ghostPeerId,
        label: 'Revoked ghost',
        endpoint: `peer://${revokedGrantId}`,
        target: makeIdentity('ghost-peer'),
        transport: { kind: 'peer_socket', grantId: revokedGrantId },
        credentialRef: ghostPeerId,
        purposes: ['bridge'],
        enabled: true,
        backgroundSummary: false,
        state: 'offline',
        activeLeases: 0,
      },
    );

    const remapped = await manager.reconcileDuplicates((grantId) => grantId === revokedGrantId);
    expect(remapped.get(dupPeerId)).toBe(guiRecord.id);
    expect(manager.list()).toHaveLength(1);
    const survivor = manager.get(guiRecord.id);
    expect(survivor.reversePeerGrantId).toBe(activeGrantId);
    expect(survivor.pinnedFingerprint).toBe('a'.repeat(64));
    expect(survivor.credentialRef).toBe(makeUuid(1));
  });

  it('heals endpoints on reverse peer_socket attach and falls back GUI forward over reverse peer_socket when direct HTTPS fails', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-reverse-gui-'));
    homes.push(home);
    const manager = new RemoteConnectionManager(home, makeIdentity('win'));
    cleanups.push(() => manager.close());

    const registry = new PeerBridgeRegistry();
    manager.setPeerBridgeRegistry(registry);

    const macIdentity = makeIdentity('mac-behind-nat');
    const reverseGrantId = makeUuid(50);
    const deadServer = createNetServer();
    deadServer.listen(0, '127.0.0.1');
    await once(deadServer, 'listening');
    const deadPort = (deadServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    const saved = await manager.storePeer(
      {
        id: makeUuid(51),
        label: 'MacBook Air',
        endpoint: `https://127.0.0.1:${deadPort}`,
        pinnedFingerprint: 'b'.repeat(64),
        target: macIdentity,
        credentialRef: makeUuid(51),
        purposes: ['gui', 'bridge'],
        reversePeerGrantId: reverseGrantId,
        enabled: true,
        backgroundSummary: false,
        state: 'offline',
        activeLeases: 0,
      },
      {
        ownerToken: 'mac-gui-token-123456789012345678901234',
        grant: 'mac-gui-token-123456789012345678901234',
        grantId: makeUuid(52),
        revision: 1,
      },
    );

    const inboundFrames: KlientFrame[] = [];
    let conn!: PeerBridgeConnection;
    conn = new PeerBridgeConnection(reverseGrantId, registry, (frame) => {
      inboundFrames.push(frame);
      if (frame.type === 'bridge_request' && typeof frame.id === 'string') {
        const reqData = frame.data as { operation?: string; body?: { method?: string; path?: string } };
        if (reqData.operation === 'gui_forward' && reqData.body?.path === '/api/meta') {
          queueMicrotask(() => {
            conn.receive({
              type: 'bridge_response',
              id: frame.id,
              data: {
                status: 200,
                envelope: { code: 0, msg: 'OK', data: { server_home_id: macIdentity.homeId, via: 'reverse_peer_socket' } },
              },
            });
          });
        }
      }
      return true;
    });
    cleanups.push(async () => { conn.dispose(); });

    const attachSub = registry.onDidAttach((grantId, ad) => {
      manager.noteReversePeerAttached(grantId, ad);
    });
    const detachSub = registry.onDidDetach((grantId) => {
      manager.noteReversePeerDetached(grantId);
    });
    cleanups.push(async () => { attachSub.dispose(); detachSub.dispose(); });

    conn.receive({
      type: 'bridge_attach',
      id: 'att-1',
      data: {
        capabilities: [PEER_BRIDGE_CAPABILITY_CHUNKED_V1, PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1],
        directEndpoints: ['https://100.64.0.9:19918'],
        bootEpoch: 'mac-boot-epoch-2',
      },
    });

    const healed = manager.get(saved.id);
    expect(healed.state).toBe('online');
    expect(healed.activeTransport).toBe('peer_socket');
    expect(healed.endpoints?.[0]).toBe('https://100.64.0.9:19918');

    const lease = manager.lease(saved.id);
    cleanups.push(async () => { lease.release(); });
    const response = await manager.forward(saved.id, { operation: 'meta' }, lease.signal);
    expect(response.status).toBe(200);
    const json = (await response.json()) as { code: number; data: { via: string } };
    expect(json.code).toBe(0);
    expect(json.data.via).toBe('reverse_peer_socket');
    expect(manager.get(saved.id).activeTransport).toBe('peer_socket');

    conn.dispose();
    expect(manager.get(saved.id).state).toBe('reconnecting');
  });

  it('expires the reverse peer_socket fallback after 30s and recovers direct HTTPS without affecting pure reverse peers', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-reverse-expiry-'));
    homes.push(home);
    const manager = new RemoteConnectionManager(home, makeIdentity('reverse-expiry-source'));
    cleanups.push(() => manager.close());
    const registry = new PeerBridgeRegistry();
    manager.setPeerBridgeRegistry(registry);
    const tls = await loadPeerTlsIdentity(home);
    const pinnedFingerprint = spkiFingerprint(new X509Certificate(tls.cert).publicKey);
    const target = makeIdentity('reverse-expiry-target');
    const grant = 'reverse-expiry-token-123456789012345678901234';
    const reverseGrantId = makeUuid(60);
    const reservation = createNetServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const directEndpoint = `https://127.0.0.1:${port}`;
    const saved = await manager.storePeer(
      {
        id: makeUuid(61),
        label: 'Recovered direct peer',
        endpoint: directEndpoint,
        pinnedFingerprint,
        target,
        credentialRef: makeUuid(61),
        purposes: ['gui', 'bridge'],
        reversePeerGrantId: reverseGrantId,
        enabled: true,
        backgroundSummary: false,
        state: 'offline',
        activeLeases: 0,
      },
      { ownerToken: grant, grant, grantId: makeUuid(62), revision: 1 },
    );
    const attachReverse = (grantId: string, identity: ConnectionIdentity, delayMs: number) => {
      let conn!: PeerBridgeConnection;
      conn = new PeerBridgeConnection(grantId, registry, (frame) => {
        if (frame.type === 'bridge_request' && typeof frame.id === 'string') {
          const reqData = frame.data as { operation?: string; body?: { method?: string; path?: string } };
          if (reqData.operation === 'gui_forward' && reqData.body?.path === '/api/meta') {
            const reply = () => conn.receive({
              type: 'bridge_response',
              id: frame.id,
              data: {
                status: 200,
                envelope: { code: 0, msg: 'OK', data: { server_home_id: identity.homeId, via: 'reverse_peer_socket' } },
              },
            });
            if (delayMs === 0) queueMicrotask(reply);
            else setTimeout(reply, delayMs);
          }
        }
        return true;
      });
      conn.receive({
        type: 'bridge_attach',
        id: `attach-${grantId}`,
        data: { capabilities: [PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1] },
      });
      cleanups.push(async () => { conn.dispose(); });
      return conn;
    };
    attachReverse(reverseGrantId, target, 40);
    const pureIdentity = makeIdentity('pure-reverse-target');
    const pureGrantId = makeUuid(63);
    const pure = await manager.storePeer(
      {
        id: makeUuid(64),
        label: 'Pure reverse peer',
        endpoint: `peer://${pureGrantId}`,
        target: pureIdentity,
        transport: { kind: 'peer_socket', grantId: pureGrantId },
        reversePeerGrantId: pureGrantId,
        credentialRef: makeUuid(64),
        purposes: ['gui'],
        enabled: true,
        backgroundSummary: false,
        state: 'offline',
        activeLeases: 0,
      },
      { ownerToken: grant, grant, grantId: makeUuid(65), revision: 1 },
    );
    attachReverse(pureGrantId, pureIdentity, 0);
    const lease = manager.lease(saved.id);
    const pureLease = manager.lease(pure.id);
    cleanups.push(async () => { lease.release(); pureLease.release(); });
    const forwardVia = async (id: string, signal: AbortSignal) => {
      const response = await manager.forward(id, { operation: 'meta' }, signal);
      expect(response.status).toBe(200);
      const body = await response.json() as { code: number; data: { via: string } };
      expect(body.code).toBe(0);
      return body.data.via;
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    const startedAt = Date.now();
    try {
      expect(await forwardVia(saved.id, lease.signal)).toBe('reverse_peer_socket');
      const peer = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/remote-connections/handshake') {
          const nonce = String(req.headers['x-kiki-handshake-nonce'] ?? '');
          const key = createHash('sha256').update(grant).digest('hex');
          const proof = createHmac('sha256', key)
            .update(`kiki-handshake-res-v1:${nonce}:${target.homeId}:${target.hostId}`)
            .digest('hex');
          res.setHeader('x-kiki-handshake-status', 'approved');
          res.setHeader('x-kiki-handshake-proof', proof);
          res.end(JSON.stringify({
            code: 0,
            data: {
              identity: target,
              serverId: 'reverse-expiry-boot',
              bootEpoch: 'reverse-expiry-boot',
              inboundEnabled: true,
              directEndpoints: [directEndpoint],
              capabilities: ['tls-spki-pin-v1', 'handshake-mutual-proof-v1'],
            },
          }));
          return;
        }
        if (req.url === '/api/meta') {
          res.end(JSON.stringify({ code: 0, data: { server_home_id: target.homeId, via: 'direct_https' } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 404, msg: 'not_found' }));
      });
      peer.listen(port, '127.0.0.1');
      await once(peer, 'listening');
      cleanups.push(async () => {
        peer.closeAllConnections();
        await new Promise<void>((resolve) => peer.close(() => resolve()));
      });
      for (const elapsedMs of [5_000, 10_000, 15_000, 20_000, 25_000]) {
        vi.setSystemTime(startedAt + elapsedMs);
        expect(await forwardVia(saved.id, lease.signal)).toBe('reverse_peer_socket');
      }
      const reverseRttMs = manager.get(saved.id).rttMs;
      expect(reverseRttMs).toBeGreaterThanOrEqual(35);
      vi.setSystemTime(startedAt + 30_001);
      expect(await forwardVia(saved.id, lease.signal)).toBe('direct_https');
      const recovered = manager.get(saved.id);
      expect(recovered.activeTransport).toBe('lan');
      expect(recovered.activeEndpoint).toBe(directEndpoint);
      expect(recovered.pathSnapshot?.carrier).toBe('lan');
      expect(recovered.rttMs).toBeLessThan(reverseRttMs!);
      expect(recovered.pathSnapshot?.rttMs).not.toBe(reverseRttMs);
      expect(await forwardVia(pure.id, pureLease.signal)).toBe('reverse_peer_socket');
      vi.setSystemTime(startedAt + 35_001);
      expect(await forwardVia(pure.id, pureLease.signal)).toBe('reverse_peer_socket');
      vi.setSystemTime(startedAt + 60_002);
      expect(await forwardVia(pure.id, pureLease.signal)).toBe('reverse_peer_socket');
      expect(manager.get(pure.id).activeTransport).toBe('peer_socket');
      expect(manager.get(pure.id).activeEndpoint).toBe(`peer://${pureGrantId}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces v42 SwitchHysteresis, transport classification, wire compression, and reused-socket TimeoutError retry', async () => {
    expect(classifyEndpointTransport('https://100.64.0.42:19918')).toBe('tailscale');
    expect(classifyEndpointTransport('https://192.168.1.20:19918')).toBe('lan');
    expect(classifyEndpointTransport('https://macbook.local:19918')).toBe('lan');
    expect(classifyEndpointTransport('wss://relay.example.test/tunnel', 'relay')).toBe('relay');
    expect(classifyEndpointTransport('https://peer.example.test:443')).toBe('https');

    expect(shouldSwitchPeerRoute(100, 85, 2, false)).toBe(false);
    expect(shouldSwitchPeerRoute(50, 38, 2, false)).toBe(false);
    expect(shouldSwitchPeerRoute(100, 70, 1, false)).toBe(false);
    expect(shouldSwitchPeerRoute(100, 70, 2, false)).toBe(true);
    expect(shouldSwitchPeerRoute(100, 70, 1, true)).toBe(true);

    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-tls-'));
    homes.push(home);
    const tls = await loadPeerTlsIdentity(home);
    const fp = spkiFingerprint(new X509Certificate(tls.cert).publicKey);
    const blackhole = await createBlackholeTcp();
    cleanups.push(() => blackhole.close());

    let requestCount = 0;
    let sawAcceptEncoding = '';
    const payload = JSON.stringify({ ok: true, padding: 'compressed-cross-machine-payload-'.repeat(200) });
    const httpsServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      requestCount += 1;
      sawAcceptEncoding = String(req.headers['accept-encoding'] ?? '');
      if (requestCount === 2) {
        return;
      }
      const enc = sawAcceptEncoding.includes('zstd') ? 'zstd' : sawAcceptEncoding.includes('br') ? 'br' : 'gzip';
      const body = enc === 'zstd' ? zstdCompressSync(payload) : enc === 'br' ? brotliCompressSync(payload) : gzipSync(payload);
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': enc });
      res.end(body);
    });
    httpsServer.listen(0, '127.0.0.1');
    await once(httpsServer, 'listening');
    const livePort = (httpsServer.address() as { port: number }).port;
    cleanups.push(async () => {
      httpsServer.closeAllConnections();
      await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    });

    const primaryEndpoint = `https://127.0.0.1:${blackhole.port}`;
    const liveEndpoint = `https://127.0.0.1:${livePort}`;
    setPinnedCandidateRoutes(primaryEndpoint, fp, {
      directEndpoints: [primaryEndpoint, liveEndpoint],
      relayEndpoints: [],
    });

    const first = await peerFetch(`${primaryEndpoint}/test`, { method: 'GET' }, fp);
    expect(first.status).toBe(200);
    expect(sawAcceptEncoding).toContain('zstd');
    expect(await first.text()).toBe(payload);
    expect(getSelectedPeerRoute(primaryEndpoint, fp)?.url).toBe(liveEndpoint);

    const second = await peerFetch(`${primaryEndpoint}/test`, { method: 'GET', headersTimeoutMs: 250 }, fp);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(payload);
    expect(requestCount).toBe(3);

    evictPinnedAgent(primaryEndpoint, fp);
    notePeerNetworkChanged();
  });

  it('compresses loopback responses when x-kiki-connection-grant is present', async () => {
    const app = Fastify({ logger: false });
    app.addHook('onSend', createWireCompressionHook());
    const big = { ok: true, text: 'hello-cross-machine-'.repeat(300) };
    app.get('/api/meta', async () => big);
    await app.ready();
    cleanups.push(() => app.close());

    const localRes = await app.inject({
      method: 'GET',
      url: '/api/meta',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(localRes.headers['content-encoding']).toBeUndefined();

    const peerRes = await app.inject({
      method: 'GET',
      url: '/api/meta',
      headers: { 'accept-encoding': 'gzip', 'x-kiki-connection-grant': 'grant-token' },
    });
    expect(peerRes.headers['content-encoding']).toBe('gzip');
  });

  it('calibrates degraded RTT >= 1000ms, reconnecting jitter ladder, bootEpoch eviction, and maps broker timeouts to 504/502', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-dpd-'));
    homes.push(home);
    const tls = await loadPeerTlsIdentity(home);
    const targetIdentity = makeIdentity('dpd-target');
    const admission = new ConnectionAdmission(join(home, 'target'), targetIdentity);
    const manager = new RemoteConnectionManager(join(home, 'source'), makeIdentity('dpd-source'));
    cleanups.push(() => manager.close());
    cleanups.push(() => admission.close());

    let delayMs = 0;
    let bootEpoch = 'boot-epoch-1';
    let advertisedDirect: string[] = [];
    const peer = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (req.url === '/api/remote-connections/handshake') {
          const inspected = admission.inspectHandshakeProof({
            grantId: typeof req.headers['x-kiki-handshake-grant'] === 'string' ? req.headers['x-kiki-handshake-grant'] : undefined,
            nonce: typeof req.headers['x-kiki-handshake-nonce'] === 'string' ? req.headers['x-kiki-handshake-nonce'] : undefined,
            proof: typeof req.headers['x-kiki-handshake-proof'] === 'string' ? req.headers['x-kiki-handshake-proof'] : undefined,
          });
          if (inspected !== undefined) {
            res.setHeader('x-kiki-handshake-proof', inspected.proof);
            res.setHeader('x-kiki-handshake-status', inspected.status);
          }
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            code: 0,
            data: {
              identity: targetIdentity,
              serverId: bootEpoch,
              bootEpoch,
              inboundEnabled: true,
              directEndpoints: advertisedDirect,
              capabilities: ['tls-spki-pin-v1', 'handshake-mutual-proof-v1'],
            },
          }));
          return;
        }
        if (req.url === '/api/remote-connections/pair/claim') {
          const parsed = JSON.parse(bodyText) as { code: string; source: ConnectionIdentity; sourceLabel?: string; requestBridge?: boolean };
          const claimed = await admission.claimPair(parsed.code, parsed.source, parsed.sourceLabel ?? 'DPD Source', parsed.requestBridge);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            code: 0,
            data: {
              target: claimed.target,
              targetLabel: 'DPD Target',
              grantId: claimed.grantId,
              revision: claimed.revision,
              peerToken: claimed.peerToken,
            },
          }));
          return;
        }
        if (req.url === '/api/space-summary') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            code: 0,
            data: {
              online: true,
              busy_sessions: 0,
              needs_you_sessions: 0,
              revision: 'rev-1',
              as_of: Date.now(),
              bootEpoch,
              directEndpoints: advertisedDirect,
            },
          }));
          return;
        }
        res.statusCode = 404;
        res.end();
      })().catch((error) => res.destroy(error));
    });
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
    const port = (peer.address() as { port: number }).port;
    const ep = `https://127.0.0.1:${port}`;
    advertisedDirect = [ep];
    cleanups.push(async () => {
      peer.closeAllConnections();
      await new Promise<void>((resolve) => peer.close(() => resolve()));
    });

    const paired = await pairOutbound(manager, { endpoint: ep, code: (await admission.createPairCode()).code, backgroundSummary: true, requestBridge: false }, undefined);
    delayMs = 1_050;
    await manager.pollSummaries();
    expect(manager.get(paired.id).state).toBe('degraded');
    expect(manager.get(paired.id).rttMs).toBeGreaterThanOrEqual(1_000);

    delayMs = 0;
    bootEpoch = 'boot-epoch-2';
    advertisedDirect = ['https://100.64.0.77:19918', ep];
    (manager as unknown as { lastSummaryAttempt: Map<string, number> }).lastSummaryAttempt.delete(paired.id);
    await manager.pollSummaries();
    expect(manager.get(paired.id).state).toBe('online');
    expect(manager.get(paired.id).endpoints?.[0]).toBe('https://100.64.0.77:19918');

    manager.recordTransportStrike(paired.id, new AdmissionError(502, 'event_transport_closed'));
    const reconnecting = manager.get(paired.id);
    expect(reconnecting.state).toBe('reconnecting');
    expect(reconnecting.failureSinceAt).toBeDefined();
    expect(reconnecting.retryAttempt).toBe(1);
    expect(reconnecting.nextRetryAt).toBeDefined();
    expect(reconnecting.nextRetryAt! - Date.now()).toBeLessThanOrEqual(2_000);

    manager.failed(paired.id, new AdmissionError(401, 'connection_not_approved'));
    expect(manager.get(paired.id).state).toBe('authentication_required');
    expect(manager.get(paired.id).nextRetryAt).toBeUndefined();

    const app = Fastify({ logger: false });
    const wss = registerRemoteConnectionRoutes(app, admission, manager, 'broker-test', () => 'owner-tok');
    await app.ready();
    cleanups.push(async () => { wss.close(); await app.close(); });

    const timeoutSpy = vi.spyOn(manager, 'forward').mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    const timeoutRecId = paired.id;
    manager.get(timeoutRecId).state = 'online';
    const res504 = await app.inject({
      method: 'POST',
      url: `/api/remote-connections/${timeoutRecId}/call`,
      payload: { operation: 'meta' },
    });
    expect(res504.statusCode).toBe(504);
    expect((res504.json() as { msg: string }).msg).toBe('connection_timeout');

    timeoutSpy.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const res502 = await app.inject({
      method: 'POST',
      url: `/api/remote-connections/${timeoutRecId}/call`,
      payload: { operation: 'meta' },
    });
    expect(res502.statusCode).toBe(502);
    expect((res502.json() as { msg: string }).msg).toBe('connection_unreachable');
    timeoutSpy.mockRestore();
  });

  it('aborts a second waiter on SshRemoteConnector.acquire immediately when its caller signal aborts', async () => {
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const connector = new SshRemoteConnector({
      process: {
        query: () => firstPending,
        close: async () => {},
      } as unknown as SystemSshProcess,
      fetch: async () => new Response(),
    });
    cleanups.push(async () => { releaseFirst(); await connector.close(); });

    const record = {
      id: makeUuid(99),
      target: makeIdentity('ssh-target'),
      transport: {
        kind: 'ssh' as const,
        profile: {
          id: 'p1',
          label: 'p1',
          target: { kind: 'host' as const, hostname: '127.0.0.1', port: 22, username: 'u' },
          remoteHome: '/tmp/home',
          remoteExecutable: 'kiki',
          remoteShell: 'posix' as const,
        },
      },
    };
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = connector.acquire(record, c1.signal, 'gui').catch(() => undefined);
    const p2 = connector.acquire(record, c2.signal, 'gui');
    c2.abort(new Error('caller-2-cancelled'));
    await expect(p2).rejects.toThrow('caller-2-cancelled');
    c1.abort(new Error('cleanup'));
    releaseFirst();
    await p1;
  });

  it('advertises directEndpoints and bootEpoch on authenticated handshake and space-summary while omitting them unauthenticated', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-routes-'));
    homes.push(home);
    const server = await startServer({
      homeDir: home,
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      hostIdentity: TEST_HOST_IDENTITY,
      env: { ...process.env, KIKI_PEER_PORT: '0' },
    });
    cleanups.push(() => server.close());
    await server.admission.setEnabled(true);

    const anonHandshake = await server.app.inject({ method: 'GET', url: '/api/remote-connections/handshake' });
    expect(anonHandshake.statusCode).toBe(200);
    const anonData = (anonHandshake.json() as { data: Record<string, unknown> }).data;
    expect(anonData['directEndpoints']).toBeUndefined();
    expect(anonData['bootEpoch']).toBeUndefined();

    const authHandshake = await server.app.inject({
      method: 'GET',
      url: '/api/remote-connections/handshake',
      headers: { authorization: `Bearer ${server.localOwnerToken}` },
    });
    expect(authHandshake.statusCode).toBe(200);
    const authData = (authHandshake.json() as { data: { bootEpoch?: string; directEndpoints?: string[] } }).data;
    expect(authData.bootEpoch).toBe(server.serverId);
    expect(Array.isArray(authData.directEndpoints)).toBe(true);

    const summaryRes = await server.app.inject({
      method: 'GET',
      url: '/api/space-summary',
      headers: { authorization: `Bearer ${server.localOwnerToken}` },
    });
    expect(summaryRes.statusCode).toBe(200);
    const summaryData = (summaryRes.json() as { data: { bootEpoch?: string; directEndpoints?: string[] } }).data;
    expect(summaryData.bootEpoch).toBe(server.serverId);
    expect(Array.isArray(summaryData.directEndpoints)).toBe(true);
  });

  it('stat-scans large plugin binaries without base64 reads on detail() and loads bytes lazily on apply()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-space-prefs-stat-'));
    homes.push(root);
    const mainHome = join(root, 'main');
    const childHome = join(root, 'child');
    await mkdir(join(mainHome, 'plugins/managed/big-bin'), { recursive: true });
    await mkdir(join(mainHome, 'skills/hello'), { recursive: true });
    await mkdir(childHome, { recursive: true });
    const binary = Buffer.alloc(16 * 1024 * 1024, 0x5a);
    await writeFile(join(mainHome, 'plugins/managed/big-bin/tool.bin'), binary);
    await writeFile(join(mainHome, 'plugins/installed.json'), JSON.stringify({
      version: 1,
      plugins: [{ id: 'big-bin', root: join(mainHome, 'plugins/managed/big-bin'), enabled: true }],
    }));
    await writeFile(join(mainHome, 'skills/hello/SKILL.md'), '# Hello skill\n');
    await writeFile(
      join(childHome, 'home.toml'),
      `schema = 1\nid = "h-child"\nname = "Child"\nbase = ${JSON.stringify(mainHome.replaceAll('\\', '/'))}\n`,
    );

    const resources = await listSpaceResources(mainHome);
    const pluginRes = resources.find((entry) => entry.id === 'resource:plugins:big-bin');
    expect(pluginRes).toBeDefined();
    expect(pluginRes?.files).toEqual({});
    expect(pluginRes?.contentRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(pluginRes?.relativePath).toBe('plugins/managed/big-bin');
    const skillRes = resources.find((entry) => entry.id === 'resource:skills:skills/hello');
    expect(skillRes?.files).toEqual({});
    expect((skillRes?.value as { content?: string }).content).toContain('# Hello skill');

    const registry = { listSections: () => [], getSection: () => undefined } as unknown as IConfigRegistry;
    const store = new SpacePreferencesStore(registry, mainHome);
    const started = performance.now();
    const [d1, d2] = await Promise.all([store.detail(mainHome, mainHome), store.detail(mainHome, mainHome)]);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(2_000);
    expect(d1).toBe(d2);

    const plan = await store.preview(childHome, mainHome, { action: 'fixed', items: ['resource:skills:skills/hello'] });
    expect(plan.rows.length).toBeGreaterThan(0);
    await store.apply(childHome, mainHome, plan.token, ['resource:skills:skills/hello'], false);
    expect(await readFile(join(childHome, 'skills/hello/SKILL.md'), 'utf8')).toBe('# Hello skill\n');
  });

  it('keeps distinct ssh transport records separate during reconcileDuplicates while still merging direct+peer_socket duplicates', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-ssh-distinct-'));
    homes.push(home);
    const manager = new RemoteConnectionManager(home, makeIdentity('local-ssh-dup'));
    await manager.ready();
    const target = makeIdentity('ssh-dup');
    const direct = await manager.storePeer(
      {
        id: randomUUID(),
        label: 'Mac Direct',
        endpoint: 'https://192.168.1.9:19918',
        target,
        credentialRef: randomUUID(),
        purposes: ['gui'],
        enabled: true,
        backgroundSummary: false,
        state: 'offline',
        activeLeases: 0,
      },
      { grant: 'g-direct', ownerToken: 'tok-direct', grantId: 'gid-direct', revision: 1 },
    );
    const peerDup = await manager.registerBridgeTarget({
      label: 'Mac Peer Ghost',
      endpoint: 'peer://gid-rev',
      target,
      transport: { kind: 'peer_socket', grantId: 'gid-rev' },
    });
    const sshRecord = await manager.registerBridgeTarget({
      label: 'Mac SSH',
      endpoint: 'ssh://mac-ssh',
      target,
      transport: {
        kind: 'ssh',
        profile: {
          id: 'mac-ssh',
          label: 'Mac SSH',
          target: { kind: 'alias', alias: 'mac-ssh' },
          remoteHome: '/Users/dev/.kiki',
          remoteExecutable: 'kiki',
          remoteShell: 'posix',
        },
      },
    });

    const remapped = await manager.reconcileDuplicates();
    expect(remapped.get(peerDup.id)).toBe(direct.id);
    expect(remapped.has(sshRecord.id)).toBe(false);
    const ids = manager.list().map((entry) => entry.id);
    expect(ids).toContain(direct.id);
    expect(ids).toContain(sshRecord.id);
    expect(ids).not.toContain(peerDup.id);
    expect(manager.get(direct.id).reversePeerGrantId).toBe('gid-rev');
  });

  it('evicts stale same-host ephemeral ports, collapses pinned http/https duplicates, and caps endpoints while preserving record.endpoint', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-ep-merge-'));
    homes.push(home);
    const manager = new RemoteConnectionManager(home, makeIdentity('local-ep-merge'));
    cleanups.push(() => manager.close());

    const fp = 'c'.repeat(64);
    const primaryEndpoint = 'https://10.66.60.11:58612';
    const saved = await manager.storePeer(
      {
        id: makeUuid(201),
        label: 'Mac Studio',
        endpoint: primaryEndpoint,
        endpoints: [
          'http://10.66.60.11:61241',
          'http://10.66.60.11:56585',
          'http://10.66.60.11:54658',
          primaryEndpoint,
          'http://100.69.108.120:58612',
          'http://100.69.108.120:19918',
          'https://100.69.108.120:19918',
          'https://10.197.12.12:19918',
        ],
        relayEndpoints: [
          `wss://relay-a.example.test/v1/stream?target=${fp}&rt=g.oldtoken`,
          `wss://relay-b.example.test/v1/stream?target=${fp}&rt=g.keepb`,
        ],
        pinnedFingerprint: fp,
        target: makeIdentity('mac-ep-merge'),
        credentialRef: makeUuid(201),
        purposes: ['gui'],
        enabled: true,
        backgroundSummary: false,
        state: 'online',
        activeLeases: 0,
      },
      { ownerToken: 'tok-ep-1', grant: 'tok-ep-1', grantId: makeUuid(202), revision: 1 },
    );

    const changed = manager.mergeAdvertisedEndpoints(saved.id, {
      directEndpoints: [
        'http://10.66.60.11:19918',
        'http://100.69.108.120:19918',
      ],
      relayEndpoints: [
        `wss://relay-a.example.test/v1/stream?target=${fp}&rt=g.newtoken`,
      ],
    });
    expect(changed).toBe(true);
    const afterSameHost = manager.get(saved.id);
    expect(afterSameHost.endpoints).toEqual([
      'https://10.66.60.11:19918',
      'https://100.69.108.120:19918',
      primaryEndpoint,
      'https://10.197.12.12:19918',
    ]);
    expect(afterSameHost.relayEndpoints).toEqual([
      `wss://relay-a.example.test/v1/stream?target=${fp}&rt=g.newtoken`,
      `wss://relay-b.example.test/v1/stream?target=${fp}&rt=g.keepb`,
    ]);

    const manyDirect = Array.from({ length: MAX_CONNECTION_ENDPOINTS + 10 }, (_, idx) => `http://10.200.${Math.floor(idx / 200)}.${(idx % 200) + 1}:19918`);
    const manyRelays = Array.from({ length: MAX_CONNECTION_ENDPOINTS + 10 }, (_, idx) => `wss://relay-${idx}.example.test/v1/stream?target=${fp}&rt=g.tok${idx}`);
    manager.mergeAdvertisedEndpoints(saved.id, {
      directEndpoints: manyDirect,
      relayEndpoints: manyRelays,
    });
    const afterCap = manager.get(saved.id);
    expect(afterCap.endpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(afterCap.endpoints).toContain(primaryEndpoint);
    expect(afterCap.relayEndpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(afterCap.relayEndpoints?.[0]).toBe(manyRelays[0]);
  });

  it('bounds endpoints and relayEndpoints in ensurePeerBridgeTarget, reconcileDuplicates, and pairOutbound while preserving primary endpoint', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-writers-cap-'));
    homes.push(home);
    const manager = new RemoteConnectionManager(home, makeIdentity('local-writers-cap'));
    cleanups.push(() => manager.close());

    const fp = 'd'.repeat(64);
    const targetA = makeIdentity('writer-target-a');
    const primaryA = 'https://192.168.50.1:19918';
    const fullEndpoints = [
      primaryA,
      ...Array.from({ length: MAX_CONNECTION_ENDPOINTS - 1 }, (_, idx) => `https://192.168.50.${idx + 2}:19918`),
    ];
    const guiA = await manager.storePeer(
      {
        id: makeUuid(210),
        label: 'Target A',
        endpoint: primaryA,
        endpoints: fullEndpoints,
        pinnedFingerprint: fp,
        target: targetA,
        credentialRef: makeUuid(210),
        purposes: ['gui'],
        enabled: true,
        backgroundSummary: false,
        state: 'online',
        activeLeases: 0,
      },
      { ownerToken: 'tok-a', grant: 'tok-a', grantId: makeUuid(211), revision: 1 },
    );

    const updatedBridge = await manager.ensurePeerBridgeTarget({
      grantId: makeUuid(212),
      label: 'Target A',
      target: targetA,
      endpoint: 'http://10.77.0.99:19918',
    });
    expect(updatedBridge.endpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(updatedBridge.endpoints?.[0]).toBe('https://10.77.0.99:19918');
    expect(updatedBridge.endpoints).toContain(primaryA);

    const internal = (manager as unknown as { records: RemoteConnection[] }).records;
    internal.push({
      id: makeUuid(213),
      label: 'Target A dup',
      endpoint: 'https://10.88.0.1:19918',
      endpoints: Array.from({ length: 20 }, (_, idx) => `https://10.88.1.${idx + 1}:19918`),
      relayEndpoints: Array.from({ length: MAX_CONNECTION_ENDPOINTS + 8 }, (_, idx) => `wss://dup-relay-${idx}.example.test/v1/stream?target=${fp}&rt=g.${idx}`),
      target: targetA,
      credentialRef: makeUuid(213),
      purposes: ['bridge'],
      enabled: true,
      backgroundSummary: false,
      state: 'offline',
      activeLeases: 0,
    });
    await manager.reconcileDuplicates();
    const survivor = manager.get(guiA.id);
    expect(survivor.endpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(survivor.endpoints).toContain(primaryA);
    expect(survivor.relayEndpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);

    const tls = await loadPeerTlsIdentity(home);
    const peerFp = spkiFingerprint(new X509Certificate(tls.cert).publicKey);
    const targetB = makeIdentity('writer-target-b');
    const admission = new ConnectionAdmission(join(home, 'target-b'), targetB);
    cleanups.push(() => admission.close());

    const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        if (req.url === '/api/remote-connections/pair/claim') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { code: string; source: ConnectionIdentity; sourceLabel?: string; requestBridge?: boolean };
          const claimed = await admission.claimPair(parsed.code, parsed.source, parsed.sourceLabel ?? 'Source', parsed.requestBridge);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            code: 0,
            data: {
              target: claimed.target,
              targetLabel: 'Target B',
              grantId: claimed.grantId,
              revision: claimed.revision,
              peerToken: claimed.peerToken,
              relayEndpoints: Array.from({ length: MAX_CONNECTION_ENDPOINTS }, (_, idx) => `wss://claimed-relay-${idx}.example.test/v1/stream?target=${peerFp}&rt=g.${idx}`),
            },
          }));
          return;
        }
        res.statusCode = 404;
        res.end();
      })().catch((error) => res.destroy(error));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const liveEp = `https://127.0.0.1:${port}`;
    const code = (await admission.createPairCode({ allowBridge: false })).code;
    const uri = formatPairingUri({
      endpoint: liveEp,
      endpoints: [liveEp, ...Array.from({ length: 20 }, (_, idx) => `https://10.90.0.${idx + 1}:19918`)],
      relayEndpoints: Array.from({ length: 20 }, (_, idx) => `wss://uri-relay-${idx}.example.test/v1/stream?target=${peerFp}&rt=p.${idx}`),
      code,
      fingerprint: peerFp,
    });
    const paired = await pairOutbound(
      manager,
      {
        endpoint: uri,
        endpoints: Array.from({ length: 20 }, (_, idx) => `https://10.91.0.${idx + 1}:19918`),
        relayEndpoints: Array.from({ length: 20 }, (_, idx) => `wss://extra-relay-${idx}.example.test/v1/stream?target=${peerFp}&rt=p.${idx}`),
        requestBridge: false,
        backgroundSummary: false,
      },
      undefined,
    );
    expect(paired.endpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(paired.endpoints).toContain(liveEp);
    expect(paired.relayEndpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
  });

  it('caps directEndpoints() to MAX_CONNECTION_ENDPOINTS and opportunistically reclaims preferred PeerListeners port without dropping active sockets', async () => {
    const manyNics: ReturnType<typeof import('node:os').networkInterfaces> = {};
    for (let i = 1; i <= MAX_CONNECTION_ENDPOINTS + 12; i += 1) {
      manyNics[`eth${i}`] = [{
        address: `192.168.99.${i}`,
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:01',
        internal: false,
        cidr: `192.168.99.${i}/24`,
      }];
    }
    const advertised = directEndpoints({ host: '0.0.0.0', port: 19918 }, ['https://extra.example.test'], manyNics);
    expect(advertised).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(advertised[0]).toBe('http://192.168.99.1:19918');

    const firstHost = directAddresses()[0];
    if (firstHost !== undefined) {
      const home = await mkdtemp(join(tmpdir(), 'kiki-peer-reclaim-'));
      homes.push(home);
      const tls = await loadPeerTlsIdentity(home);
      const blocker = createNetServer();
      blocker.listen(0, firstHost);
      await once(blocker, 'listening');
      const preferredPort = (blocker.address() as { port: number }).port;
      let blockerClosed = false;
      const closeBlocker = async () => {
        if (blockerClosed) return;
        blockerClosed = true;
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      };
      cleanups.push(closeBlocker);

      const app = Fastify({ logger: false });
      await app.ready();
      cleanups.push(() => app.close());

      const listeners = new PeerListeners(app, preferredPort, new WeakSet(), true, tls);
      cleanups.push(() => listeners.close());

      const initialUrls = await listeners.ensure();
      const fallbackUrl = initialUrls.find((url) => new URL(url).hostname === firstHost);
      expect(fallbackUrl).toBeDefined();
      const fallbackPort = Number(new URL(fallbackUrl!).port);
      expect(fallbackPort).not.toBe(preferredPort);

      const activeClient = createConnection({ host: firstHost, port: fallbackPort });
      await once(activeClient, 'connect');
      cleanups.push(async () => { activeClient.destroy(); });

      await closeBlocker();
      const reclaimedUrls = await listeners.ensure();
      const reclaimedUrl = reclaimedUrls.find((url) => new URL(url).hostname === firstHost);
      expect(reclaimedUrl).toBe(`http://${firstHost}:${preferredPort}`);
      expect(activeClient.destroyed).toBe(false);
    }
  });

  it('sanitizes oversized legacy outbound-connections.json, isolates corrupt entries with backup, and boots without crashing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-conn-resilient-'));
    homes.push(home);
    const serverDir = join(home, 'server');
    await mkdir(serverDir, { recursive: true });
    const outboundPath = join(serverDir, 'outbound-connections.json');

    const fp = 'e'.repeat(64);
    const primaryEp = 'https://100.69.108.120:19918';
    const legacyEndpoints = [
      ...Array.from({ length: MAX_CONNECTION_ENDPOINTS + 5 }, (_, idx) => `http://10.66.${Math.floor(idx / 200)}.${(idx % 200) + 1}:${50000 + idx}`),
      'http://100.69.108.120:19918',
      primaryEp,
    ];
    const legacyRelays = Array.from({ length: MAX_CONNECTION_ENDPOINTS + 6 }, (_, idx) => `wss://legacy-relay-${idx}.example.test/v1/stream?target=${fp}&rt=g.${idx}`);
    const oversizedSummaryDirect = Array.from({ length: MAX_CONNECTION_ENDPOINTS + 6 }, (_, idx) => `http://10.70.0.${idx + 1}:19918`);
    const oversizedSummaryRelay = Array.from({ length: MAX_CONNECTION_ENDPOINTS + 6 }, (_, idx) => `wss://sum-relay-${idx}.example.test/v1/stream?target=${fp}&rt=g.${idx}`);

    const oversizedEntry = {
      id: makeUuid(301),
      label: 'Legacy Peer',
      endpoint: primaryEp,
      endpoints: legacyEndpoints,
      relayEndpoints: legacyRelays,
      pinnedFingerprint: fp,
      target: makeIdentity('legacy-peer'),
      credentialRef: makeUuid(301),
      purposes: ['gui'],
      enabled: true,
      backgroundSummary: true,
      state: 'online',
      activeLeases: 2,
      summary: {
        value: {
          online: true,
          busy_sessions: 0,
          needs_you_sessions: 0,
          revision: 'r1',
          as_of: Date.now(),
          directEndpoints: oversizedSummaryDirect,
          relayEndpoints: oversizedSummaryRelay,
        },
        lastSeen: Date.now(),
        stale: false,
      },
    };
    const healthyEntry = {
      id: makeUuid(302),
      label: 'Healthy Peer',
      endpoint: 'https://192.168.1.88:19918',
      target: makeIdentity('healthy-peer'),
      credentialRef: makeUuid(302),
      purposes: ['gui'],
      enabled: true,
      backgroundSummary: false,
      state: 'offline',
      activeLeases: 0,
    };
    const corruptEntry = {
      id: 'not-a-valid-uuid',
      label: 'Corrupt Entry',
      endpoint: ':::bad',
    };

    const originalRaw = JSON.stringify([oversizedEntry, healthyEntry, corruptEntry]);
    await writeFile(outboundPath, originalRaw, { mode: 0o600 });

    const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const manager = new RemoteConnectionManager(home, makeIdentity('local-resilient'), undefined, undefined, {
      warn: (obj, msg) => warnings.push({ obj, msg }),
    });
    cleanups.push(() => manager.close());

    await manager.ready();
    const loaded = manager.list();
    expect(loaded).toHaveLength(2);
    const healed = manager.get(makeUuid(301));
    expect(healed.endpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(healed.endpoints).toContain(primaryEp);
    expect(healed.endpoints?.filter((ep) => ep.includes('100.69.108.120:19918'))).toEqual([primaryEp]);
    expect(healed.relayEndpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(healed.summary?.value.directEndpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(healed.summary?.value.relayEndpoints).toHaveLength(MAX_CONNECTION_ENDPOINTS);
    expect(healed.summary?.stale).toBe(true);
    expect(healed.state).toBe('offline');
    expect(manager.get(makeUuid(302)).label).toBe('Healthy Peer');

    expect(warnings.some((w) => w.msg.includes('sanitized oversized outbound connection'))).toBe(true);
    expect(warnings.some((w) => w.msg.includes('skipping corrupt outbound connection'))).toBe(true);

    const files = await readdir(serverDir);
    const backups = files.filter((f) => f.startsWith('outbound-connections.json.corrupt.') && f.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(serverDir, backups[0]!), 'utf8')).toBe(originalRaw);

    const warningsReload: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const reloaded = new RemoteConnectionManager(home, makeIdentity('local-resilient'), undefined, undefined, {
      warn: (obj, msg) => warningsReload.push({ obj, msg }),
    });
    cleanups.push(() => reloaded.close());
    await reloaded.ready();
    expect(reloaded.list()).toHaveLength(2);
    expect(warningsReload).toHaveLength(0);

    await writeFile(outboundPath, '{"not":"an-array"}', { mode: 0o600 });
    const nonArrayWarnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const nonArrayManager = new RemoteConnectionManager(home, makeIdentity('local-resilient'), undefined, undefined, {
      warn: (obj, msg) => nonArrayWarnings.push({ obj, msg }),
    });
    cleanups.push(() => nonArrayManager.close());
    await nonArrayManager.ready();
    expect(nonArrayManager.list()).toEqual([]);
    expect(nonArrayWarnings.some((w) => w.msg.includes('root is not an array'))).toBe(true);

    await writeFile(outboundPath, '{broken json', { mode: 0o600 });
    const badJsonWarnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const badJsonManager = new RemoteConnectionManager(home, makeIdentity('local-resilient'), undefined, undefined, {
      warn: (obj, msg) => badJsonWarnings.push({ obj, msg }),
    });
    cleanups.push(() => badJsonManager.close());
    await badJsonManager.ready();
    expect(badJsonManager.list()).toEqual([]);
    expect(badJsonWarnings.some((w) => w.msg.includes('invalid JSON'))).toBe(true);
  });

  it('isolates corrupt inbound-connections.json and thread-bridges.json during full server startup without crashing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-startup-resilient-'));
    homes.push(home);
    const serverDir = join(home, 'server');
    await mkdir(serverDir, { recursive: true });

    const validGrantId = makeUuid(401);
    const inboundRaw = JSON.stringify({
      enabled: true,
      grants: [
        {
          id: validGrantId,
          source: makeIdentity('valid-inbound-peer'),
          target: makeIdentity('local-startup'),
          purpose: 'gui',
          revision: 1,
          status: 'approved',
          label: 'Valid Peer',
          createdAt: Date.now(),
          digest: 'a'.repeat(64),
        },
        {
          id: 'bad-grant-id',
          digest: 'short',
        },
      ],
      pairingCodes: [{ bad: true }],
    });
    await writeFile(join(serverDir, 'inbound-connections.json'), inboundRaw, { mode: 0o600 });
    await writeFile(join(serverDir, 'thread-bridges.json'), '{corrupt bridge json', { mode: 0o600 });
    await writeFile(join(serverDir, 'outbound-connections.json'), '[{"id":"corrupt-only"}]', { mode: 0o600 });

    const server = await startServer({
      homeDir: home,
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      hostIdentity: TEST_HOST_IDENTITY,
      env: { ...process.env, KIKI_PEER_PORT: '0' },
    });
    cleanups.push(() => server.close());

    expect(server.admission.status().grants.map((g) => g.id)).toEqual([validGrantId]);
    expect(server.remoteConnections.list()).toEqual([]);
    const files = await readdir(serverDir);
    expect(files.some((f) => f.startsWith('inbound-connections.json.corrupt.') && f.endsWith('.bak'))).toBe(true);
    expect(files.some((f) => f.startsWith('thread-bridges.json.corrupt.') && f.endsWith('.bak'))).toBe(true);
    expect(files.some((f) => f.startsWith('outbound-connections.json.corrupt.') && f.endsWith('.bak'))).toBe(true);
  });
});
