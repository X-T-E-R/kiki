import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBoundedJsonBody } from '@kiki/klient/transports/http/bounded-body';
import { AdmissionError, ConnectionAdmission } from '../src/services/connections/admission';
import { BROKER_WS_MESSAGE_BYTES, RemoteConnectionManager } from '../src/services/connections/manager';
import { closePinnedAgents, peerFetch } from '../src/services/connections/peerTls';
import { loadPeerTlsIdentity } from '../src/services/connections/tlsIdentity';
import { P2pHelperSupervisor } from '../src/services/p2p/helperSupervisor';
import { registerRemoteConnectionRoutes } from '../src/routes/remoteConnections';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).toReversed()) await cleanup(); });
const identity = () => ({ homeId: randomUUID(), hostId: randomUUID(), protocol: 1 as const });
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'kiki-broker-budget-'));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const targetIdentity = identity(); const sourceIdentity = identity();
  const target = Fastify({ forceCloseConnections: true }); const source = Fastify({ forceCloseConnections: true });
  const owner = randomUUID();
  const targetAdmission = new ConnectionAdmission(join(home, 'target'), targetIdentity);
  await targetAdmission.setEnabled(true);
  const invitation = await targetAdmission.invite(sourceIdentity, 'Fixture');
  let handshakeFailure: { status: number; body: unknown } | undefined;
  const failHandshake = (status?: number, body: unknown = { code: 50001, msg: 'storage maintenance', data: null }) => { handshakeFailure = status === undefined ? undefined : { status, body }; };
  target.get('/api/remote-connections/handshake', async (request, reply) => {
    if (handshakeFailure !== undefined) return reply.code(handshakeFailure.status).send(handshakeFailure.body);
    const proof = targetAdmission.inspectHandshakeProof({ nonce: String(request.headers['x-kiki-handshake-nonce']), proof: String(request.headers['x-kiki-handshake-proof']) });
    if (proof !== undefined) reply.header('x-kiki-handshake-proof', proof.proof).header('x-kiki-handshake-status', proof.status);
    return { code: 0, data: { identity: targetIdentity, serverId: randomUUID(), inboundEnabled: true } };
  });
  target.post('/api/remote-connections/claim', async () => ({ code: 0, data: await targetAdmission.claim(invitation.invitation, sourceIdentity) }));
  const manager = new RemoteConnectionManager(home, sourceIdentity); await manager.ready();
  const admission = new ConnectionAdmission(home, sourceIdentity); await admission.ready();
  const broker = registerRemoteConnectionRoutes(source, admission, manager, randomUUID(), () => owner);
  source.server.on('upgrade', (request, socket, head) => broker.handleUpgrade(request, socket, head, (ws) => broker.emit('connection', ws, request)));
  const events = new WebSocketServer({ noServer: true });
  target.server.on('upgrade', (request, socket, head) => events.handleUpgrade(request, socket, head, (ws) => events.emit('connection', ws, request)));
  target.addHook('preClose', () => { for (const socket of events.clients) socket.terminate(); events.close(); });
  const start = async () => {
    const targetUrl = await target.listen({ port: 0, host: '127.0.0.1' });
    const sourceUrl = await source.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(() => target.close(), () => source.close());
    const record = await manager.add({ label: 'Adversarial fixture', endpoint: targetUrl, target: targetIdentity, ownerToken: owner, invitation: invitation.invitation, backgroundSummary: false });
    const call = (suffix: string, body: unknown, signal?: AbortSignal) => fetch(`${sourceUrl}/api/remote-connections/${record.id}/${suffix}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    return { sourceUrl, record, call };
  };
  return { target, source, events, broker, manager, start, failHandshake };
}
describe('broker budgets against explicit adversarial transport fixtures', () => {
  it.each([401, 429, 502, 503, 504])('keeps non-handshake HTTP %s failures transient and reconnects after recovery', async (status) => {
    const f = await fixture();
    const { record } = await f.start();
    f.failHandshake(status);
    const lease = f.manager.lease(record.id);
    try {
      await expect(f.manager.connect(record.id, lease.signal)).rejects.toThrow('handshake_unavailable');
      expect(f.manager.get(record.id).state).toBe('offline');
      expect(lease.signal.aborted).toBe(false);
      f.failHandshake();
      await f.manager.connect(record.id, lease.signal);
      expect(f.manager.get(record.id).state).toBe('online');
    } finally { lease.release(); }
  });

  it('keeps non-handshake success bodies transient but pins parsed identity and proof failures', async () => {
    const f = await fixture();
    let badProof = false;
    f.target.addHook('onSend', async (request, reply, body) => {
      if (badProof && request.url === '/api/remote-connections/handshake') reply.header('x-kiki-handshake-proof', '0'.repeat(64));
      return body;
    });
    const { record } = await f.start();
    const lease = f.manager.lease(record.id);
    try {
      f.failHandshake(200, { code: 0, data: { maintenance: true } });
      await expect(f.manager.connect(record.id, lease.signal)).rejects.toThrow('handshake_unavailable');
      expect(f.manager.get(record.id).state).toBe('offline');
      f.failHandshake(); badProof = true;
      await expect(f.manager.connect(record.id, lease.signal)).rejects.toThrow('identity_changed');
      expect(f.manager.get(record.id).state).toBe('identity_changed');
      expect(lease.signal.aborted).toBe(true);
    } finally { lease.release(); }
  });

  it.each(['local-empty', 'remote-empty', 'local-abrupt', 'remote-abrupt'] as const)('normalizes %s WebSocket closes and releases the broker lease', async (mode) => {
    const f = await fixture(); const { sourceUrl, record } = await f.start();
    const client = new WebSocket(sourceUrl.replace('http:', 'ws:') + `/api/remote-connections/${record.id}/events`);
    cleanups.push(async () => { client.terminate(); }); await once(client, 'open');
    await expect.poll(() => f.events.clients.size).toBe(1);
    const remote = [...f.events.clients][0]!;
    const closing = once(client, 'close');
    const from = mode.startsWith('local') ? client : remote;
    if (mode.endsWith('empty')) from.close(); else from.terminate();
    await closing;
    await expect.poll(() => f.manager.list()[0]?.activeLeases).toBe(0);
    await expect.poll(() => remote.readyState).toBe(WebSocket.CLOSED);
    expect(f.manager.get(record.id).state).not.toBe('authentication_required');
  });
  it('forwards an allowlisted preview denial and reports other target denials as unapproved', async () => {
    const f = await fixture(); let writes = 0;
    const passed = { code: 40301, msg: 'html_preview_target_owner_grant_required', data: null };
    const denied = { code: 40301, msg: 'operation_denied', data: null };
    f.target.post('/api/fs:html-preview', async (_request, reply) => { writes++; return reply.code(403).send(passed); });
    f.target.post('/api/sessions', async (_request, reply) => { writes++; return reply.code(403).send(denied); });
    f.target.get('/api/meta', async () => ({ code: 0, data: { readable: true } }));
    const { call, record } = await f.start();
    const preview = await call('call', { operation: 'htmlPreviewOpen', body: {} });
    expect(preview.status).toBe(403); expect(await preview.json()).toEqual(passed);
    expect(writes).toBe(1); expect(f.manager.get(record.id).state).toBe('online');
    const reading = await call('call', { operation: 'meta' });
    expect(reading.status).toBe(200); expect(await reading.json()).toEqual({ code: 0, data: { readable: true } });
    expect(writes).toBe(1);
    const response = await call('call', { operation: 'sessionCreate', body: { cwd: '/example' } });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 40101, msg: 'connection_not_approved' });
    expect(writes).toBe(2); expect(f.manager.get(record.id).state).toBe('offline');
    expect((await call('call', { operation: 'meta' })).status).toBe(200);
    expect(f.manager.get(record.id).state).toBe('online');
  });
  it('forwards a legal history response over the former 1114112 HTTP cap and cancels an unfinished read', async () => {
    const f = await fixture(); let producerClosed = false;
    const envelope = (prompt: string) => ({ code: 0, msg: 'success', data: { items: [{ prompt }] } });
    const expected = envelope('界'.repeat(400000));
    f.target.get('/api/klient/session-view/:sessionId/snapshot', async (request, reply) => {
      const sessionId = (request.params as { sessionId: string }).sessionId;
      if (sessionId !== 'slow') return expected;
      return reply.type('application/json').send(Readable.from((async function* () {
        try { yield '{"code":0,"msg":"success","data":"';
          for (let index = 0; index < 100; index += 1) { await new Promise<void>((resolve) => setTimeout(resolve, 10)); yield 'x'.repeat(4096); }
          yield '"}';
        } finally { producerClosed = true; }
      })()));
    });
    const { call } = await f.start();
    const response = await call('call', { operation: 'snapshot', params: { sessionId: 'fixture' } });
    expect(Buffer.byteLength(JSON.stringify(expected))).toBeGreaterThan(1024 * 1024 + 64 * 1024);
    expect(response.status).toBe(200); expect(await response.json()).toEqual(expected);
    const controller = new AbortController();
    const pending = call('call', { operation: 'snapshot', params: { sessionId: 'slow' } }, controller.signal);
    const failure = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect.poll(() => f.manager.list()[0]?.activeLeases).toBe(1);
    controller.abort(); await failure;
    await expect.poll(() => f.manager.list()[0]?.activeLeases).toBe(0);
    await expect.poll(() => producerClosed).toBe(true);
  });
  it('rejects malformed compressed history while keeping explicit non-history decoded budgets', async () => {
    const f = await fixture();
    const compressed = gzipSync('not-json'.repeat(40000));
    for (const route of ['/api/klient/session-view/:sessionId/snapshot', '/api/sessions/:sessionId/transcript/details']) {
      f.target.get(route, async (_req, reply) => reply.header('content-encoding', 'gzip').type('application/json').send(compressed));
    }
    const { call } = await f.start();
    for (const operation of ['snapshot', 'transcriptDetails']) {
      const response = await call('call', { operation, params: { sessionId: 'fixture' } });
      expect(response.status).toBe(500); expect(await response.text()).toContain('Unexpected token');
    }
    let pulls = 0; let cancelled: unknown;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { pulls++; controller.enqueue(new Uint8Array(16384)); }, cancel(reason) { cancelled = reason; } });
    await expect(readBoundedJsonBody(new Response(stream), 98304)).rejects.toThrow('98304 decoded bytes');
    expect(pulls).toBeLessThanOrEqual(8); expect(cancelled).toBe('decoded response budget exceeded');
    expect(f.manager.list()[0]?.activeLeases).toBe(0);
  });
  it('does not send owner or grant credentials across an HTTP redirect', async () => {
    const collector = Fastify(); let hits = 0;
    collector.get('/leak', async () => { hits++; return { code: 0 }; });
    const collectorUrl = await collector.listen({ port: 0, host: '127.0.0.1' }); cleanups.push(() => collector.close());
    const f = await fixture(); f.target.get('/api/meta', async (_req, reply) => reply.redirect(collectorUrl + '/leak'));
    const { call } = await f.start(); const response = await call('call', { operation: 'meta' });
    expect(response.status).toBe(500); expect(hits).toBe(0); expect(f.manager.list()[0]?.activeLeases).toBe(0);
  });
  it('forwards only typed Range/ETag headers and cancels a paced original stream without downloading its tail', async () => {
    const f = await fixture(); let produced = 0; let producerClosed = false;
    f.target.get('/api/files/:fileId', async (request, reply) => {
      const { fileId } = request.params as { fileId: string };
      reply.header('etag', 'fixture-v1').header('accept-ranges', 'bytes');
      if (request.headers['if-none-match'] === 'fixture-v1') return reply.code(304).send();
      if (request.headers.range === 'bytes=0-15') return reply.code(206).header('content-range', 'bytes 0-15/1600000').send(Buffer.alloc(16, 42));
      if (fileId !== 'slow') return reply.send(Buffer.alloc(16));
      const stream = Readable.from((async function* () { try { for (let index = 0; index < 100; index++) { await new Promise<void>((resolve) => setTimeout(resolve, 10)); produced++; yield Buffer.alloc(16384, index); } } finally { producerClosed = true; } })());
      return reply.type('application/octet-stream').send(stream);
    });
    const { call } = await f.start();
    const range = await call('download', { operation: 'file', params: { fileId: 'slow' }, headers: { range: 'bytes=0-15' } });
    expect(range.status).toBe(206); expect(range.headers.get('content-range')).toBe('bytes 0-15/1600000'); expect(range.headers.get('etag')).toBe('fixture-v1'); expect((await range.arrayBuffer()).byteLength).toBe(16);
    const cached = await call('download', { operation: 'file', params: { fileId: 'slow' }, headers: { ifNoneMatch: 'fixture-v1' } });
    expect(cached.status).toBe(304); expect(cached.headers.get('etag')).toBe('fixture-v1');
    const invalid = await call('download', { operation: 'file', params: { fileId: 'slow' }, headers: { authorization: 'arbitrary' } });
    expect(invalid.status).toBe(500); await invalid.body?.cancel(); expect(produced).toBe(0);
    const response = await call('download', { operation: 'file', params: { fileId: 'slow' } });
    const reader = response.body!.getReader(); expect((await reader.read()).done).toBe(false); await reader.cancel(); reader.releaseLock();
    await expect.poll(() => f.manager.list()[0]?.activeLeases, { timeout: 3000 }).toBe(0);
    await expect.poll(() => producerClosed, { timeout: 3000 }).toBe(true); expect(produced).toBeLessThan(100);
  });
  it('streams a remote document preview asset instead of treating its bytes as an envelope', async () => {
    const f = await fixture();
    const bytes = Buffer.from([137, 80, 78, 71]);
    f.target.get('/api/sessions/:sessionId/document-preview/assets/:assetId', async (_request, reply) => reply.type('image/png').send(bytes));
    const { call } = await f.start();
    const input = { operation: 'documentPreviewAsset', params: { sessionId: 'example', assetId: 'page-1' } };
    expect((await call('call', input)).status).toBe(400);
    const response = await call('download', input);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/png');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(f.manager.list()[0]?.activeLeases).toBe(0);
  });

  it('passes a 512 KiB derived preview through the broker unchanged', async () => {
    const f = await fixture();
    const bytes = Buffer.alloc(512 * 1024, 42);
    f.target.get('/api/sessions/:sessionId/media/:fileId/preview', async (_request, reply) => reply.type('image/png').send(bytes));
    const { call } = await f.start();
    const response = await call('download', { operation: 'mediaPreview', params: { sessionId: 'fixture', fileId: 'image' } });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(f.manager.list()[0]?.activeLeases).toBe(0);
  });

  it('forwards the source preview route and MIME hint without accepting arbitrary query fields', async () => {
    const f = await fixture(); let hits = 0;
    f.target.get('/api/sessions/:sessionId/media/:fileId/preview', async (request, reply) => {
      hits++; expect(request.query).toEqual({ media_type: 'image/png' });
      expect(request.headers.range).toBe('bytes=0-15');
      return reply.code(206).type('image/jpeg').header('etag', 'preview-v1-fixture').header('content-range', 'bytes 0-15/1024').send(Buffer.alloc(16, 42));
    });
    const { call } = await f.start();
    const input = { operation: 'mediaPreview', params: { sessionId: 'fixture', fileId: 'image' }, query: { media_type: 'image/png' }, headers: { range: 'bytes=0-15' } };
    const preview = await call('download', input);
    expect(preview.status).toBe(206); expect(preview.headers.get('content-type')).toContain('image/jpeg');
    expect(preview.headers.get('etag')).toBe('preview-v1-fixture'); expect(preview.headers.get('content-range')).toBe('bytes 0-15/1024');
    expect((await preview.arrayBuffer()).byteLength).toBe(16);
    const invalid = await call('download', { ...input, query: { ...input.query, url: 'https://example.test/' } });
    expect(invalid.status).toBe(400); expect(await invalid.text()).toContain('invalid_preview_query'); expect(hits).toBe(1);
    expect(f.manager.list()[0]?.activeLeases).toBe(0);
  });
  it('drains legal oversized history resets to a paused reader and cancels the stream on disconnect', async () => {
    const f = await fixture(); const { sourceUrl, record } = await f.start();
    const client = new WebSocket(sourceUrl.replace('http:', 'ws:') + `/api/remote-connections/${record.id}/events`);
    cleanups.push(async () => { client.terminate(); }); await once(client, 'open');
    await expect.poll(() => f.events.clients.size).toBe(1);
    const remote = [...f.events.clients][0]!;
    const reset = JSON.stringify({ type: 'view_signal', id: 'history', data: { type: 'transcript', event: { type: 'transcript.reset', snapshot: { items: [{ kind: 'turn', prompt: '界'.repeat(400000) }] } } } });
    expect(Buffer.byteLength(reset)).toBeGreaterThan(1024 * 1024);
    client.pause();
    remote.send(reset);
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(client.readyState).toBe(WebSocket.OPEN);
    const messages: string[] = [];
    client.on('message', (body) => {
      const bytes = Array.isArray(body) ? Buffer.concat(body) : Buffer.from(body as Uint8Array);
      messages.push(bytes.toString('utf8'));
    });
    client.resume();
    await expect.poll(() => messages.length, { timeout: 3000 }).toBe(1);
    expect(messages[0]).toBe(reset);
    remote.send(JSON.stringify({ type: 'pong', seq: 2 }));
    await expect.poll(() => messages.length, { timeout: 3000 }).toBe(2);
    expect(messages[1]).toContain('"seq":2');
    client.terminate();
    await expect.poll(() => f.manager.list()[0]?.activeLeases).toBe(0);
    await expect.poll(() => remote.readyState).toBe(WebSocket.CLOSED);
  });

  it('forwards real 850 KiB transcript.reset view_signal frames without aborting', async () => {
    const f = await fixture(); const { sourceUrl, record } = await f.start();
    const client = new WebSocket(sourceUrl.replace('http:', 'ws:') + `/api/remote-connections/${record.id}/events`);
    cleanups.push(async () => { client.terminate(); }); await once(client, 'open');
    await expect.poll(() => f.events.clients.size).toBe(1);
    const messages: string[] = [];
    client.on('message', (data) => messages.push(String(data)));
    const remote = [...f.events.clients][0]!;
    const largeReset = JSON.stringify({
      type: 'view_signal',
      id: 'v1',
      signal: { kind: 'transcript.reset', payload: 'z'.repeat(850 * 1024) },
    });
    remote.send(largeReset);
    await expect.poll(() => messages.length, { timeout: 3000 }).toBe(1);
    expect(messages[0]).toBe(largeReset);
    client.terminate();
    await expect.poll(() => f.manager.list()[0]?.activeLeases).toBe(0);
  });

  it('still rejects oversized client-to-server commands', async () => {
    const f = await fixture(); const { sourceUrl, record } = await f.start();
    const client = new WebSocket(sourceUrl.replace('http:', 'ws:') + `/api/remote-connections/${record.id}/events`);
    cleanups.push(async () => { client.terminate(); }); await once(client, 'open');
    await expect.poll(() => f.events.clients.size).toBe(1);
    const closed = once(client, 'close');
    client.send(JSON.stringify({ type: 'ping', data: 'x'.repeat(BROKER_WS_MESSAGE_BYTES + 1024) }));
    expect((await closed)[0]).toBe(1009);
    await expect.poll(() => f.manager.list()[0]?.activeLeases).toBe(0);
  });
  it('keeps identity_changed after a later transport failure and pauses every purpose', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-identity-sticky-'));
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
    const manager = new RemoteConnectionManager(home, identity());
    await manager.ready();
    const record = await manager.registerBridgeTarget({ label: 'Drift', endpoint: 'http://127.0.0.1:9/', target: identity() });
    const gui = manager.lease(record.id);
    const bridge = manager.lease(record.id, undefined, 'bridge');
    manager.failed(record.id, new AdmissionError(409, 'identity_changed'));
    expect(manager.get(record.id).state).toBe('identity_changed');
    expect(gui.signal.aborted).toBe(true);
    expect(bridge.signal.aborted).toBe(true);
    manager.failed(record.id, new Error('socket hang up'));
    expect(manager.get(record.id).state).toBe('identity_changed');
    expect(manager.get(record.id).lastError).toBe('identity_changed');
    expect(gui.signal.aborted).toBe(true);
    expect(bridge.signal.aborted).toBe(true);
    expect(() => manager.lease(record.id)).toThrow(AdmissionError);
    expect(() => manager.lease(record.id, undefined, 'bridge')).toThrow(AdmissionError);
  });

  it('keeps broker calls alive without arbitrary wall-clock cutoffs while connected and aborts on caller disconnect', async () => {
    const f = await fixture();
    let remoteAborted = false;
    let releaseCompact = () => {};
    let remoteEntered = false;
    f.target.post('/api/sessions/:sessionId::compact', async (_req, reply) => {
      remoteEntered = true;
      reply.raw.once('close', () => {
        if (!reply.raw.writableEnded) remoteAborted = true;
      });
      await new Promise<void>((resolve) => {
        releaseCompact = resolve;
        reply.raw.once('close', resolve);
      });
      return { code: 0, msg: 'success', data: { compacted: true } };
    });
    f.target.post('/api/sessions/:sessionId/prompts', async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      return { code: 0, msg: 'success', data: { prompt_id: 'p1', user_message_id: 'p1', status: 'queued', content: [{ type: 'text', text: 'hi' }], created_at: new Date().toISOString() } };
    });
    f.target.get('/api/meta', async () => {
      return { code: 0, msg: 'success', data: { ok: true } };
    });
    const { call } = await f.start();
    expect((await call('call', { operation: 'meta' })).status).toBe(200);

    const seenTimeouts: number[] = [];
    const origTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      seenTimeouts.push(ms);
      return origTimeout(ms);
    });
    try {
      const promptRes = await call('call', {
        operation: 'prompt',
        params: { sessionId: 'fixture' },
        body: { content: [{ type: 'text', text: 'hi' }] },
      });
      expect(promptRes.status).toBe(200);
      expect(seenTimeouts).toEqual([]);
    } finally {
      spy.mockRestore();
    }

    const abortCaller = new AbortController();
    const pendingCompact = call(
      'call',
      { operation: 'compact', params: { sessionId: 'fixture' }, body: {} },
      abortCaller.signal,
    ).catch((err: unknown) => err);
    await expect.poll(() => remoteEntered).toBe(true);
    expect(f.manager.list()[0]?.activeLeases).toBe(1);
    abortCaller.abort();
    await expect.poll(() => remoteAborted).toBe(true);
    await expect.poll(() => f.manager.list()[0]?.activeLeases).toBe(0);
    releaseCompact();
    await pendingCompact;
  });

  it('keeps an online connection online across a single 4008 or transient WS drop and only marks offline after 3 strikes', async () => {
    const f = await fixture();
    const { sourceUrl, record } = await f.start();
    const client = new WebSocket(sourceUrl.replace('http:', 'ws:') + `/api/remote-connections/${record.id}/events`);
    cleanups.push(async () => { client.terminate(); });
    await once(client, 'open');
    await expect.poll(() => f.events.clients.size).toBe(1);
    const remote = [...f.events.clients][0]!;
    const closed = once(client, 'close');
    remote.close(4008, 'slow consumer; reload current window');
    await closed;
    expect(f.manager.get(record.id).state).toBe('online');

    f.failHandshake(503);
    f.manager.recordTransportStrike(record.id, new AdmissionError(502, 'event_transport_closed'));
    expect(f.manager.get(record.id).state).toBe('reconnecting');
    f.manager.recordTransportStrike(record.id, new AdmissionError(502, 'event_transport_closed'));
    expect(f.manager.get(record.id).state).toBe('reconnecting');
    f.manager.recordTransportStrike(record.id, new AdmissionError(502, 'event_transport_closed'));
    expect(f.manager.get(record.id).state).toBe('offline');
  });

  it('survives p2p helper stdin EPIPE without throwing unhandled errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-p2p-epipe-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }));
    const scriptPath = process.platform === 'win32' ? join(dir, 'fake-helper.cmd') : join(dir, 'fake-helper.sh');
    if (process.platform === 'win32') {
      await writeFile(scriptPath, '@echo off\r\nexit /b 0\r\n', 'utf8');
    } else {
      await writeFile(scriptPath, '#!/bin/sh\nexec 0<&-\nsleep 5\n', 'utf8');
      await chmod(scriptPath, 0o755);
    }
    const supervisor = new P2pHelperSupervisor({
      helperPath: scriptPath,
      logger: { warn: () => {} },
    });
    cleanups.push(() => supervisor.close());
    const first = await supervisor.startAttempt({ attemptId: 'epipe-1', role: 'initiator' }, {});
    expect(first.ok).toBe(false);
    const second = await supervisor.startAttempt({ attemptId: 'epipe-2', role: 'initiator' }, {});
    expect(second.ok).toBe(false);
  });

  it('aborts peerFetch mid-body stalls, caps decompressed output size, and retries timed-out reused sockets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-peertls-sec-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }));
    cleanups.push(async () => { closePinnedAgents(); });
    const tlsIdentity = await loadPeerTlsIdentity(dir);
    let stallReusedCount = 0;
    const srv = createHttpsServer({ key: tlsIdentity.key, cert: tlsIdentity.cert }, (req, res) => {
      if (req.url === '/bomb') {
        const compressed = gzipSync(Buffer.alloc(256 * 1024, 0x41));
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' });
        res.end(compressed);
        return;
      }
      if (req.url === '/mid-body-stall') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('first-chunk');
        return;
      }
      if (req.url === '/warm') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('warm-ok');
        return;
      }
      if (req.url === '/stall-once-on-reused') {
        stallReusedCount += 1;
        if (stallReusedCount === 1) {
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('recovered-on-fresh-socket');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.keepAliveTimeout = 30_000;
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    }));
    const port = (srv.address() as { port: number }).port;
    const origin = `https://127.0.0.1:${port}`;

    const bombRes = await peerFetch(
      `${origin}/bomb`,
      { method: 'GET', maxDecompressedBytes: 32 * 1024 },
      tlsIdentity.tlsFingerprint,
    );
    await expect(bombRes.arrayBuffer()).rejects.toThrow(/exceeded|maxOutputLength|length/i);

    const midBodyController = new AbortController();
    const midRes = await peerFetch(
      `${origin}/mid-body-stall`,
      { method: 'GET', signal: midBodyController.signal },
      tlsIdentity.tlsFingerprint,
    );
    const reader = midRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(Buffer.from(firstChunk.value!).toString('utf8')).toBe('first-chunk');
    setTimeout(() => midBodyController.abort(new Error('mid-body-cancel')), 40);
    await expect(reader.read()).rejects.toThrow(/mid-body-cancel|abort/i);

    closePinnedAgents();
    const warmRes = await peerFetch(`${origin}/warm`, { method: 'GET' }, tlsIdentity.tlsFingerprint);
    expect(await warmRes.text()).toBe('warm-ok');
    const recoveredRes = await peerFetch(
      `${origin}/stall-once-on-reused`,
      { method: 'GET', headersTimeoutMs: 250 },
      tlsIdentity.tlsFingerprint,
    );
    expect(await recoveredRes.text()).toBe('recovered-on-fresh-socket');
    expect(stallReusedCount).toBe(2);
  });
});
