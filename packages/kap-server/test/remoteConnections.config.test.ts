import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import Fastify from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectionAdmission } from '../src/services/connections/admission';
import { RemoteConnectionManager } from '../src/services/connections/manager';
import { registerRemoteConnectionRoutes, resolveBrokerTransportTimeouts, type RemoteConnectionBrokerOptions } from '../src/routes/remoteConnections';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).toReversed()) await cleanup(); });
const identity = () => ({ homeId: randomUUID(), hostId: randomUUID(), protocol: 1 as const });

async function brokerFixture(options: RemoteConnectionBrokerOptions, upgradeMode: 'events' | 'hold' = 'events') {
  const home = await mkdtemp(join(tmpdir(), 'kiki-broker-config-'));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const targetIdentity = identity();
  const sourceIdentity = identity();
  const target = Fastify({ forceCloseConnections: true });
  const source = Fastify({ forceCloseConnections: true });
  const owner = randomUUID();
  const targetAdmission = new ConnectionAdmission(join(home, 'target'), targetIdentity);
  await targetAdmission.setEnabled(true);
  const invitation = await targetAdmission.invite(sourceIdentity, 'Fixture');
  target.get('/api/remote-connections/handshake', async (request, reply) => {
    const proof = targetAdmission.inspectHandshakeProof({ nonce: String(request.headers['x-kiki-handshake-nonce']), proof: String(request.headers['x-kiki-handshake-proof']) });
    if (proof !== undefined) reply.header('x-kiki-handshake-proof', proof.proof).header('x-kiki-handshake-status', proof.status);
    return { code: 0, data: { identity: targetIdentity, serverId: randomUUID(), inboundEnabled: true } };
  });
  target.post('/api/remote-connections/claim', async () => ({ code: 0, data: await targetAdmission.claim(invitation.invitation, sourceIdentity) }));
  const manager = new RemoteConnectionManager(home, sourceIdentity);
  await manager.ready();
  const admission = new ConnectionAdmission(home, sourceIdentity);
  await admission.ready();
  const broker = registerRemoteConnectionRoutes(source, admission, manager, randomUUID(), () => owner, undefined, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, options);
  source.server.on('upgrade', (request, socket, head) => broker.handleUpgrade(request, socket, head, (ws) => broker.emit('connection', ws, request)));
  const events = new WebSocketServer({ noServer: true, autoPong: false });
  const held = new Set<Duplex>();
  if (upgradeMode === 'events') {
    target.server.on('upgrade', (request, socket, head) => events.handleUpgrade(request, socket, head, (ws) => events.emit('connection', ws, request)));
  } else {
    target.server.on('upgrade', (_request, socket) => { held.add(socket); });
  }
  target.addHook('preClose', () => { for (const socket of events.clients) socket.terminate(); events.close(); for (const socket of held) socket.destroy(); });
  const targetUrl = await target.listen({ port: 0, host: '127.0.0.1' });
  const sourceUrl = await source.listen({ port: 0, host: '127.0.0.1' });
  cleanups.push(() => target.close(), () => source.close());
  const record = await manager.add({ label: 'Config fixture', endpoint: targetUrl, target: targetIdentity, ownerToken: owner, invitation: invitation.invitation, backgroundSummary: false });
  return { sourceUrl, record, manager, events };
}

describe('resolveBrokerTransportTimeouts', () => {
  it('uses conservative defaults when no RTT telemetry is available', () => {
    expect(resolveBrokerTransportTimeouts({ env: {} })).toEqual({
      lowLatency: false,
      handshakeTimeoutMs: 10_000,
      pingIntervalMs: 15_000,
      staleTimeoutMs: 25_000,
      downloadStallTimeoutMs: 30_000,
    });
    for (const rttMs of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 250, 400]) {
      const resolved = resolveBrokerTransportTimeouts({ rttMs, env: {} });
      expect(resolved, String(rttMs)).toMatchObject({
        lowLatency: false,
        handshakeTimeoutMs: 10_000,
        pingIntervalMs: 15_000,
        staleTimeoutMs: 25_000,
        downloadStallTimeoutMs: 30_000,
      });
    }
  });

  it('scales handshake and heartbeat defaults for low-latency links', () => {
    const fast = resolveBrokerTransportTimeouts({ rttMs: 85, env: {} });
    expect(fast).toEqual({
      lowLatency: true,
      handshakeTimeoutMs: 3_000,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 18_000,
      downloadStallTimeoutMs: 30_000,
    });
    expect(resolveBrokerTransportTimeouts({ rttMs: 193, env: {} }).handshakeTimeoutMs).toBe(3_000);
    const mid = resolveBrokerTransportTimeouts({ rttMs: 249, env: {} });
    expect(mid.lowLatency).toBe(true);
    expect(mid.handshakeTimeoutMs).toBe(3_735);
    expect(resolveBrokerTransportTimeouts({ rttMs: 300, env: {} })).toMatchObject({
      lowLatency: false,
      handshakeTimeoutMs: 10_000,
      pingIntervalMs: 15_000,
      staleTimeoutMs: 25_000,
    });
  });

  it('reads environment overrides and lets explicit options win over environment values', () => {
    const env = {
      KIKI_REMOTE_WS_HANDSHAKE_TIMEOUT_MS: '4500',
      KIKI_REMOTE_WS_PING_INTERVAL_MS: '7000',
      KIKI_REMOTE_WS_STALE_TIMEOUT_MS: '9000',
      KIKI_REMOTE_DOWNLOAD_STALL_TIMEOUT_MS: '1234',
    };
    expect(resolveBrokerTransportTimeouts({ rttMs: 85, env })).toEqual({
      lowLatency: true,
      handshakeTimeoutMs: 4_500,
      pingIntervalMs: 7_000,
      staleTimeoutMs: 9_000,
      downloadStallTimeoutMs: 1_234,
    });
    expect(resolveBrokerTransportTimeouts({
      rttMs: 85,
      env,
      options: { handshakeTimeoutMs: 2500, pingIntervalMs: 3000, staleTimeoutMs: 6000, downloadStallTimeoutMs: 500 },
    })).toEqual({
      lowLatency: true,
      handshakeTimeoutMs: 2_500,
      pingIntervalMs: 3_000,
      staleTimeoutMs: 6_000,
      downloadStallTimeoutMs: 500,
    });
    expect(resolveBrokerTransportTimeouts({
      rttMs: 85,
      env,
      options: { handshakeTimeoutMs: -1, pingIntervalMs: Number.NaN, staleTimeoutMs: Number.POSITIVE_INFINITY, downloadStallTimeoutMs: -5 },
    })).toEqual({
      lowLatency: true,
      handshakeTimeoutMs: 4_500,
      pingIntervalMs: 7_000,
      staleTimeoutMs: 9_000,
      downloadStallTimeoutMs: 1_234,
    });
  });

  it('ignores malformed environment values and falls back to adaptive defaults', () => {
    const env = {
      KIKI_REMOTE_WS_HANDSHAKE_TIMEOUT_MS: 'nope',
      KIKI_REMOTE_WS_PING_INTERVAL_MS: '',
      KIKI_REMOTE_WS_STALE_TIMEOUT_MS: '-5',
      KIKI_REMOTE_DOWNLOAD_STALL_TIMEOUT_MS: 'Infinity',
    };
    expect(resolveBrokerTransportTimeouts({ rttMs: 120, env })).toEqual({
      lowLatency: true,
      handshakeTimeoutMs: 3_000,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 18_000,
      downloadStallTimeoutMs: 30_000,
    });
  });

  it('allows heartbeat and download-stall timeouts to be disabled with zero', () => {
    expect(resolveBrokerTransportTimeouts({ rttMs: 85, env: {}, options: { pingIntervalMs: 0 } })).toMatchObject({
      pingIntervalMs: 0,
      staleTimeoutMs: 18_000,
    });
    expect(resolveBrokerTransportTimeouts({ rttMs: 85, env: {}, options: { pingIntervalMs: 0, staleTimeoutMs: 0 } })).toMatchObject({
      pingIntervalMs: 0,
      staleTimeoutMs: 0,
    });
    expect(resolveBrokerTransportTimeouts({ env: {}, options: { downloadStallTimeoutMs: 0 } }).downloadStallTimeoutMs).toBe(0);
    expect(resolveBrokerTransportTimeouts({ env: {}, options: { handshakeTimeoutMs: 0 } }).handshakeTimeoutMs).toBe(0);
  });

  it('keeps the stale timeout at least as long as an enabled ping interval', () => {
    expect(resolveBrokerTransportTimeouts({ env: {}, options: { pingIntervalMs: 30_000, staleTimeoutMs: 5_000 } }).staleTimeoutMs).toBe(30_000);
    expect(resolveBrokerTransportTimeouts({
      env: { KIKI_REMOTE_WS_PING_INTERVAL_MS: '20000', KIKI_REMOTE_WS_STALE_TIMEOUT_MS: '1000' },
    }).staleTimeoutMs).toBe(20_000);
    expect(resolveBrokerTransportTimeouts({ env: {}, options: { pingIntervalMs: 30_000 } }).staleTimeoutMs).toBe(35_000);
    expect(resolveBrokerTransportTimeouts({
      env: { KIKI_REMOTE_WS_PING_INTERVAL_MS: '4000', KIKI_REMOTE_WS_STALE_TIMEOUT_MS: '0' },
    }).staleTimeoutMs).toBe(0);
    expect(resolveBrokerTransportTimeouts({
      env: {},
      options: { pingIntervalMs: 4_000, staleTimeoutMs: 0 },
    }).staleTimeoutMs).toBe(0);
  });
});

describe('remote connection broker timeout wiring', () => {
  it('terminates a silent upstream connection after the configured ping and stale timeouts', async () => {
    const f = await brokerFixture({ pingIntervalMs: 30, staleTimeoutMs: 30, handshakeTimeoutMs: 2_000 });
    const client = new WebSocket(`${f.sourceUrl.replace('http:', 'ws:')}/api/remote-connections/${f.record.id}/events`);
    cleanups.push(async () => { client.terminate(); });
    await once(client, 'open');
    const [code, reason] = await once(client, 'close');
    expect(code).toBe(1012);
    expect(reason.toString()).toContain('upstream heartbeat timeout');
    await expect.poll(() => f.events.clients.size).toBe(0);
  });

  it('fails a stalled upstream WebSocket handshake within the configured timeout', async () => {
    const f = await brokerFixture({ handshakeTimeoutMs: 120, pingIntervalMs: 0, staleTimeoutMs: 0 }, 'hold');
    const startedAt = Date.now();
    const client = new WebSocket(`${f.sourceUrl.replace('http:', 'ws:')}/api/remote-connections/${f.record.id}/events`);
    cleanups.push(async () => { client.terminate(); });
    await once(client, 'open');
    await expect.poll(() => client.readyState, { timeout: 1_000, interval: 20 }).toBe(WebSocket.CLOSING);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });
});
