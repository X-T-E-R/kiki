import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { Event2, IEventService, IEventBus, ISessionManager, ISessionMetadata, ISessionIndex, IModelService, IAgentLifecycleService, IAgentContextMemoryService, IFileService } from '@kiki/agent-core-v2';
import { writePrivateFile } from '../src/services/auth/privateFiles';
import { randomUUID } from 'node:crypto';
import { createKlient, createConnectionKlient } from '@kiki/klient/http';
import { catalogChangedSchema, searchIndexStateSchema } from '@kiki/klient/contract/global/events';
import { startServer, type RunningServer } from '../src/start';
import { rotateServerToken } from '../src/services/auth/persistentToken';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { rawDataToString } from './helpers/rawData';

const servers: RunningServer[] = []; const homes: string[] = []; const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of servers.splice(0).toReversed()) {
    const started = performance.now();
    console.log(`[remote-close] port=${server.port} begin`);
    await server.close();
    console.log(`[remote-close] port=${server.port} complete elapsedMs=${Math.round(performance.now() - started)}`);
  }
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});
async function boot(home?: string, disableAuth = false, port = 0): Promise<RunningServer> {
  const path = home ?? await mkdtemp(join(tmpdir(), 'kiki-admission-')); if (home === undefined) homes.push(path);
  const server = await startServer({ homeDir: path, port, hostIdentity: TEST_HOST_IDENTITY, logLevel: 'silent', disableAuth });
  servers.push(server); return server;
}
const endpoint = (s: RunningServer) => `http://127.0.0.1:${s.port}`;
async function call(s: RunningServer, path: string, body?: unknown, token = s.localOwnerToken, grant?: string, method = body === undefined ? 'GET' : 'POST') {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...grant === undefined ? {} : { 'x-kiki-connection-grant': grant } };
  const options: RequestInit = { method, headers };
  if (method !== 'GET' && body !== undefined) options.body = JSON.stringify(body);
  return fetch(endpoint(s) + path, options);
}
async function connect(source: RunningServer, target: RunningServer, ownerToken = target.authTokenService.getToken()) {
  const owner = createKlient({ endpoint: endpoint(target), token: target.localOwnerToken });
  const local = createKlient({ endpoint: endpoint(source), token: source.localOwnerToken });
  try {
    await owner.rest!.connections.setInbound(true);
    const invitation = await owner.rest!.connections.invite({ source: source.admission.identity, label: 'Source' });
    const record = await local.rest!.connections.add({ label: 'Target', endpoint: endpoint(target), target: target.admission.identity, ownerToken, invitation: invitation.invitation, backgroundSummary: true });
    return { record, grantId: invitation.grant.id };
  } finally { await owner.close(); await local.close(); }
}
async function peerSocket(target: RunningServer, token: string, grant?: string, path = '/api/klient/events'): Promise<WebSocket> {
  const socket = new WebSocket(endpoint(target).replace('http:', 'ws:') + path, { headers: { authorization: `Bearer ${token}`, ...grant === undefined ? {} : { 'x-kiki-connection-grant': grant } } });
  sockets.push(socket); await once(socket, 'open'); return socket;
}
async function rejectedSocket(target: RunningServer, token: string, path: string, grant?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(endpoint(target).replace('http:', 'ws:') + path, { headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '127.0.0.1', ...grant === undefined ? {} : { 'x-kiki-connection-grant': grant } } });
    sockets.push(ws);
    ws.on('unexpected-response', (_req, response) => { response.resume(); ws.terminate(); resolve(response.statusCode ?? 0); });
    ws.on('error', () => {}); ws.on('open', () => reject(new Error('Unauthorized socket opened')));
  });
}
describe('directed remote admission and source broker (real isolated KAP)', () => {
  it('defaults closed, keeps local attach and rejects naked bearer, fake-loopback, old REST/WS and peer management', async () => {
    const a = await boot(); const b = await boot();
    expect((await call(b, '/api/meta')).status).toBe(200);
    for (const path of ['/api/meta', '/api/sessions', '/api/config', '/api/debug/channels', '/api/remote-connections/inbound']) {
      expect((await call(b, path, undefined, b.authTokenService.getToken())).status).toBe(403);
    }
    const fake = await fetch(endpoint(b) + '/api/sessions', { headers: { authorization: `Bearer ${b.authTokenService.getToken()}`, 'x-forwarded-for': '127.0.0.1', 'x-kiki-client-kind': 'local-owner', host: `localhost:${b.port}` } });
    expect(fake.status).toBe(403);
    expect(await rejectedSocket(b, b.authTokenService.getToken(), '/api/ws')).toBe(403);
    expect(await rejectedSocket(b, b.authTokenService.getToken(), '/api/klient/events')).toBe(403);
    await b.admission.setEnabled(true);
    expect((await call(b, '/api/sessions', undefined, b.authTokenService.getToken())).status).toBe(401);
    const invitation = await b.admission.invite(a.admission.identity, 'A');
    expect((await call(b, '/api/remote-connections/claim', { invitation: invitation.invitation, source: b.admission.identity }, b.authTokenService.getToken())).status).toBe(403);
    const claimedResponse = await call(b, '/api/remote-connections/claim', { invitation: invitation.invitation, source: a.admission.identity }, b.authTokenService.getToken());
    const claimed = (await claimedResponse.json()).data as { grant: string };
    expect(claimedResponse.status).toBe(200);
    expect((await call(b, '/api/remote-connections/claim', { invitation: invitation.invitation, source: a.admission.identity }, b.authTokenService.getToken())).status).toBe(401);
    expect((await call(b, '/api/meta', undefined, b.authTokenService.getToken(), claimed.grant)).status).toBe(200);
    for (const path of ['/api/remote-connections/inbound', '/api/remote-connections', '/api/shutdown', '/api/debug/channels', '/api/secrets:reveal']) {
      expect((await call(b, path, undefined, b.authTokenService.getToken(), claimed.grant)).status).toBe(403);
    }
    const rpc = await call(b, '/api/klient/call', { procedure: { scope: 'core', service: 'configService', method: 'set' }, params: ['inbound', true] }, b.authTokenService.getToken(), claimed.grant);
    expect((await rpc.json()).code).toBe(40301);
    expect(await rejectedSocket(b, b.authTokenService.getToken(), '/api/ws', claimed.grant)).toBe(403);
    const ws = await peerSocket(b, b.authTokenService.getToken(), claimed.grant);
    const closed = once(ws, 'close'); ws.send(JSON.stringify({ type: 'stream', id: 'forbidden', scope: 'core', service: 'configService', method: 'set' }));
    expect((await closed)[0]).toBe(1008);
  });
  it('lets an authorized remote HTML preview retry an outside file with an explicit target root', async () => {
    const source = await boot(); const target = await boot();
    const fixture = await mkdtemp(join(tmpdir(), 'kiki-remote-html-')); homes.push(fixture);
    const workspace = join(fixture, 'workspace'); const root = join(fixture, 'outside');
    await mkdir(workspace); await mkdir(root);
    const path = join(root, 'page.html');
    const html = '<!doctype html><h1>Remote owner preview</h1>';
    await writeFile(path, html);

    const peer = await connect(source, target);
    const peerClient = createConnectionKlient({ endpoint: endpoint(source), token: source.localOwnerToken, connectionId: peer.record.id });
    await expect(peerClient.rest!.filesystem.openHtmlPreview({ path, root })).rejects.toThrow('html_preview_target_owner_grant_required');
    await peerClient.close();
    const owner = await connect(source, target, target.localOwnerToken);
    expect(owner.record.id).toBe(peer.record.id);
    const ownerClient = createConnectionKlient({ endpoint: endpoint(source), token: source.localOwnerToken, connectionId: owner.record.id });
    const forward = vi.spyOn(source.remoteConnections, 'forward');
    try {
      await expect(ownerClient.rest!.filesystem.openHtmlPreview({ path, workspace_root: workspace })).rejects.toThrow('preview_path_outside_root');
      const opened = await ownerClient.rest!.filesystem.openHtmlPreview({ path, root });
      try {
        const url = new URL(opened.url);
        expect(url.hostname).toBe(`${opened.preview_id.slice(0, 32)}.kiki-document.localhost`);
        const host = url.host;
        url.hostname = '127.0.0.1';
        const document = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
          get(url, { headers: { host } }, (response) => {
            let body = '';
            response.setEncoding('utf8').on('data', (chunk: string) => { body += chunk; });
            response.on('end', () => resolve({ status: response.statusCode, body }));
            response.on('error', reject);
          }).on('error', reject);
        });
        expect(document).toEqual({ status: 200, body: html });
      } finally { await ownerClient.rest!.filesystem.closeHtmlPreview(opened.preview_id); }
      const closed = forward.mock.calls.findIndex(([, call]) => call.operation === 'htmlPreviewClose');
      expect(await forward.mock.results[closed]?.value).toMatchObject({ status: 200 });
    } finally { forward.mockRestore(); await ownerClient.close(); await peerClient.close(); }
  });

  it('isolates A/C grants, revokes only A and persists stable home identity over a restart', async () => {
    const a = await boot(); const b = await boot(); const c = await boot();
    const ab = await connect(a, b);
    const aView = createConnectionKlient({ endpoint: endpoint(a), token: a.localOwnerToken, connectionId: ab.record.id });
    expect((await aView.rest!.meta()).server_home_id).toBe(b.admission.identity.homeId);
    expect((await call(b, '/api/meta', undefined, b.authTokenService.getToken(), c.localOwnerToken)).status).toBe(401);
    const cb = await connect(c, b);
    const cView = createConnectionKlient({ endpoint: endpoint(c), token: c.localOwnerToken, connectionId: cb.record.id });
    const aWs = new WebSocket(endpoint(a).replace('http:', 'ws:') + `/api/remote-connections/${ab.record.id}/events`, [`kimi-code.bearer.${a.localOwnerToken}`]); sockets.push(aWs); await once(aWs, 'open');
    const cWs = new WebSocket(endpoint(c).replace('http:', 'ws:') + `/api/remote-connections/${cb.record.id}/events`, [`kimi-code.bearer.${c.localOwnerToken}`]); sockets.push(cWs); await once(cWs, 'open');
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    const closedA = once(aWs, 'close'); await b.admission.revoke(ab.grantId); await closedA;
    expect(cWs.readyState).toBe(WebSocket.OPEN);
    expect((await cView.rest!.meta()).server_home_id).toBe(b.admission.identity.homeId);
    await expect(aView.rest!.meta()).rejects.toThrow();
    expect((await call(b, '/api/meta')).status).toBe(200);
    const oldHome = b.admission.identity; const oldServer = b.serverId;
    const home = homes[1]!; await b.close(); servers.splice(servers.indexOf(b), 1);
    const restarted = await boot(home);
    expect(restarted.admission.identity).toEqual(oldHome); expect(restarted.serverId).not.toBe(oldServer);
    expect(restarted.admission.status().grants.find((g) => g.id === ab.grantId)?.status).toBe('revoked');
    await aView.close(); await cView.close();
  });
  it('recovers an ordinary remote call after inbound is restored without reconnect approval', async () => {
    const a = await boot(); const b = await boot(); const { record } = await connect(a, b);
    const client = createConnectionKlient({ endpoint: endpoint(a), token: a.localOwnerToken, connectionId: record.id });
    try {
      await b.admission.setEnabled(false);
      await expect(client.rest!.meta()).rejects.toThrow('inbound_disabled');
      expect(a.remoteConnections.get(record.id)).toMatchObject({ state: 'offline', lastError: 'inbound_disabled' });
      expect(b.admission.status().enabled).toBe(false);
      await b.admission.setEnabled(true);
      expect((await client.rest!.meta()).server_home_id).toBe(b.admission.identity.homeId);
      expect(a.remoteConnections.get(record.id).state).toBe('online');
    } finally { await client.close(); }
  });
  it('still rejects a revoked grant on ordinary attempts and recovers when the stored grant is replaced', async () => {
    const a = await boot(); const b = await boot(); const { record, grantId } = await connect(a, b);
    const client = createConnectionKlient({ endpoint: endpoint(a), token: a.localOwnerToken, connectionId: record.id });
    try {
      await b.admission.revoke(grantId);
      await expect(client.rest!.meta()).rejects.toThrow('connection_not_approved');
      expect(a.remoteConnections.get(record.id).state).toBe('authentication_required');
      await expect(client.rest!.meta()).rejects.toThrow('connection_not_approved');
      const invitation = await b.admission.invite(a.admission.identity, 'Replacement');
      const credential = await b.admission.claim(invitation.invitation, a.admission.identity);
      await a.remoteConnections.secrets.write({ connectionId: record.credentialRef, purpose: 'gui' }, { ownerToken: b.authTokenService.getToken(), ...credential });
      expect((await client.rest!.meta()).server_home_id).toBe(b.admission.identity.homeId);
      expect(a.remoteConnections.get(record.id).state).toBe('online');
    } finally { await client.close(); }
  });
  it('keeps credentials out of the directory and pauses on token rotation, home drift, disable and removal', async () => {
    const a = await boot(); const b = await boot(); const { record } = await connect(a, b);
    await a.remoteConnections.pollSummaries();
    const list = a.remoteConnections.list(); expect(list[0]?.summary?.value.online).toBe(true);
    const disk = await readFile(join(homes[0]!, 'server', 'outbound-connections.json'), 'utf8');
    expect(disk).not.toContain(b.authTokenService.getToken()); expect(disk).not.toContain('"grant"');
    const client = createConnectionKlient({ endpoint: endpoint(a), token: a.localOwnerToken, connectionId: record.id });
    expect((await client.rest!.connections.list().catch(() => 'denied'))).toBe('denied');
    await rotateServerToken(homes[1]!);
    await expect(client.rest!.meta()).rejects.toThrow();
    expect(a.remoteConnections.get(record.id).state).toBe('authentication_required');
    expect(a.remoteConnections.get(record.id).summary?.stale).toBe(true);
    await a.remoteConnections.enable(record.id, false);
    expect(a.remoteConnections.get(record.id).state).toBe('disabled');
    await a.remoteConnections.remove(record.id);
    expect(a.remoteConnections.list()).toEqual([]);
    expect((await call(b, '/api/meta')).status).toBe(200);
    await client.close();
  });
  it('keeps D24 local-owner gates and persisted grants ineffective in dangerous legacy bypass mode', async () => {
    const a = await boot(); const b = await boot();
    await b.admission.setEnabled(true);
    const pending = await b.admission.invite(a.admission.identity, 'pending');
    const approved = await b.admission.invite(a.admission.identity, 'approved');
    const credential = await b.admission.claim(approved.invitation, a.admission.identity);
    const saved = await readFile(join(homes[1]!, 'server', 'inbound-connections.json'), 'utf8');
    await b.close(); servers.splice(servers.indexOf(b), 1);
    const dangerous = await boot(homes[1], true);
    expect((await fetch(endpoint(dangerous) + '/api/sessions')).status).toBe(200);
    const status = dangerous.admission.status();
    expect(status).toMatchObject({ enabled: false, configuredEnabled: true, unavailableReason: 'dangerous_auth_bypass' });
    expect(status.grants).toHaveLength(2);
    for (const path of ['/api/remote-connections', '/api/remote-connections/inbound', '/api/thread-bridges']) {
      expect((await fetch(endpoint(dangerous) + path)).status).toBe(401);
      expect((await call(dangerous, path, undefined, dangerous.authTokenService.getToken(), credential.grant)).status).toBe(403);
      expect((await call(dangerous, path)).status).toBe(200);
    }
    expect((await call(dangerous, '/api/remote-connections/inbound', { enabled: true }, dangerous.localOwnerToken, undefined, 'PUT')).status).toBe(403);
    expect((await call(dangerous, '/api/remote-connections/inbound/invitations', { source: a.admission.identity, label: 'new' })).status).toBe(403);
    expect((await call(dangerous, '/api/remote-connections/claim', { source: a.admission.identity, invitation: pending.invitation })).status).toBe(403);
    expect((await call(dangerous, '/api/meta', undefined, dangerous.authTokenService.getToken(), credential.grant)).status).toBe(403);
    for (const operation of ['list', 'read', 'send', 'wait']) {
      expect((await call(dangerous, `/api/thread-bridge/${operation}`, {}, dangerous.localOwnerToken)).status).toBe(403);
      expect((await call(dangerous, `/api/thread-bridge/${operation}`, {}, dangerous.authTokenService.getToken(), credential.grant)).status).toBe(403);
    }
    expect(await rejectedSocket(dangerous, dangerous.authTokenService.getToken(), '/api/klient/events', credential.grant)).toBe(403);
    expect(await rejectedSocket(dangerous, dangerous.authTokenService.getToken(), `/api/remote-connections/${approved.grant.id}/events`)).toBe(403);
    const local = await peerSocket(dangerous, dangerous.localOwnerToken); expect(local.readyState).toBe(WebSocket.OPEN); local.terminate();
    expect(await readFile(join(homes[1]!, 'server', 'inbound-connections.json'), 'utf8')).toBe(saved);
    await dangerous.close(); servers.splice(servers.indexOf(dangerous), 1);
    const restored = await boot(homes[1]);
    expect(restored.admission.status().enabled).toBe(true);
    expect((await call(restored, '/api/meta', undefined, restored.authTokenService.getToken(), credential.grant)).status).toBe(200);
  });
  it('streams explicit attachments above the JSON page budget through the fixed broker', async () => {
    const started = performance.now();
    const phase = (stage: string) => console.log(`[attachment-stream] ${stage} elapsedMs=${Math.round(performance.now() - started)}`);
    phase('boot-source'); const a = await boot();
    phase('boot-target'); const b = await boot();
    phase('connect'); const { record } = await connect(a, b);
    await a.remoteConnections.pollSummaries();
    expect(a.remoteConnections.list()[0]?.activeLeases).toBe(1);
    const bytes = Buffer.from('附件😀'.repeat(250000));
    const form = new FormData(); form.set('file', new Blob([bytes], { type: 'application/octet-stream' }), 'large.bin');
    phase('upload');
    const uploaded = await fetch(endpoint(a) + `/api/remote-connections/${record.id}/upload`, { method: 'POST', headers: { authorization: `Bearer ${a.localOwnerToken}` }, body: form });
    phase('upload-headers');
    const envelope = await uploaded.json() as { code: number; data: { id: string; size: number } };
    expect(uploaded.status).toBe(200); expect(envelope.code).toBe(0); expect(envelope.data.size).toBe(bytes.length);
    phase('download');
    const downloaded = await call(a, `/api/remote-connections/${record.id}/download`, { operation: 'file', params: { fileId: envelope.data.id } });
    phase('download-headers'); expect(downloaded.status).toBe(200);
    const reader = downloaded.body!.getReader(); const chunks: Buffer[] = [];
    for (;;) { const next = await reader.read(); if (next.done) break; chunks.push(Buffer.from(next.value)); }
    reader.releaseLock(); phase('download-read-complete');
    const downloadedBytes = Buffer.concat(chunks);
    expect(downloadedBytes.byteLength).toBe(bytes.byteLength);
    expect(downloadedBytes.equals(bytes), 'broker response must match every uploaded byte').toBe(true);
    expect(chunks.length).toBeGreaterThan(1);
    phase(`download-complete bytes=${bytes.length} chunks=${chunks.length}`);
    const direct = await call(b, `/api/files/${envelope.data.id}`);
    const directBytes = Buffer.from(await direct.arrayBuffer()); phase('direct-read-complete');
    expect(directBytes.byteLength).toBe(bytes.byteLength);
    expect(directBytes.equals(bytes), 'direct response must match every uploaded byte').toBe(true);
    phase('direct-complete');
    expect((await call(a, `/api/remote-connections/${record.id}/call`, { operation: 'file', params: { fileId: envelope.data.id } })).status).toBe(400);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(a.remoteConnections.list()[0]?.activeLeases).toBe(1);
    const store = b.core.accessor.get(IFileService); const get = store.get.bind(store);
    let returned = false;
    const reading = vi.spyOn(store, 'get').mockImplementation(async (id) => {
      const file = await get(id);
      return { ...file, stream: (range) => {
        const source = file.stream(range);
        return Readable.from((async function* () {
          try { for await (const chunk of source) { yield chunk; await delay(50); } }
          finally { source.destroy(); returned = true; }
        })());
      } };
    });
    try {
      phase('cancel-download');
      const cancelled = await call(a, `/api/remote-connections/${record.id}/download`, { operation: 'file', params: { fileId: envelope.data.id } });
      const cancelReader = cancelled.body!.getReader();
      const first = await cancelReader.read(); expect(first.done).toBe(false);
      expect(Buffer.from(first.value!)).toEqual(bytes.subarray(0, first.value!.byteLength));
      expect(returned).toBe(false);
      expect(a.remoteConnections.list()[0]?.activeLeases).toBe(2);
      await cancelReader.cancel(); cancelReader.releaseLock();
      await vi.waitFor(() => { expect(returned).toBe(true); expect(a.remoteConnections.list()[0]?.activeLeases).toBe(1); });
      phase('cancel-complete');
      returned = false;
      const rotating = await call(a, `/api/remote-connections/${record.id}/download`, { operation: 'file', params: { fileId: envelope.data.id } });
      const oldReader = rotating.body!.getReader();
      const start = await oldReader.read(); expect(start.done).toBe(false);
      const replacement = await connect(a, b);
      expect(replacement.record.id).toBe(record.id);
      await expect((async () => { while (!(await oldReader.read()).done) {} })()).rejects.toThrow();
      oldReader.releaseLock();
      await vi.waitFor(() => expect(returned).toBe(true));
      expect(b.admission.status().grants.filter((grant) => grant.status === 'approved')).toHaveLength(1);
      phase('rotation-closed-old-stream');
    } finally { reading.mockRestore(); }
    await a.remoteConnections.enable(record.id, false);
    expect(a.remoteConnections.list()[0]?.activeLeases).toBe(0);
    phase('disabled');
  });
  it('closes an empty TCP preconnection while preserving an active attachment response', async () => {
    const b = await boot(); const store = b.core.accessor.get(IFileService);
    const bytes = Buffer.from('valid-request-附件😀'.repeat(100000));
    const meta = await store.save(Readable.from([bytes]), 'active.bin');
    const get = store.get.bind(store); let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const reading = vi.spyOn(store, 'get').mockImplementation(async (id) => {
      const file = await get(id);
      return { ...file, stream: (range) => Readable.from((async function* () {
        let first = true;
        for await (const chunk of file.stream(range)) {
          yield chunk;
          if (first) { first = false; await released; }
        }
      })()) };
    });
    const accepted = once(b.app.server, 'connection');
    const empty = createConnection({ host: '127.0.0.1', port: b.port }); empty.on('error', () => {});
    const emptyClosed = new Promise<void>((resolve) => { empty.once('close', () => resolve()); });
    let closing: Promise<void> | undefined; let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.all([once(empty, 'connect'), accepted]);
      expect(empty.bytesWritten).toBe(0);
      const response = await call(b, `/api/files/${meta.id}`); expect(response.status).toBe(200);
      const reader = response.body!.getReader(); const first = await reader.read();
      expect(first.done).toBe(false);
      const chunks = [Buffer.from(first.value!)]; let closed = false;
      closing = b.close().then(() => { closed = true; });
      await delay(50); expect(closed).toBe(false);
      release();
      for (;;) { const next = await reader.read(); if (next.done) break; chunks.push(Buffer.from(next.value)); }
      reader.releaseLock(); expect(Buffer.concat(chunks)).toEqual(bytes);
      await Promise.race([closing, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('empty TCP preconnection blocked listener close')), 3000); })]);
      await emptyClosed;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release(); empty.destroy(); await closing; await b.close(); reading.mockRestore();
      servers.splice(servers.indexOf(b), 1);
    }
  });

  it('keeps identical session ids in different target homes separate and pauses all purposes on home drift', async () => {
    const a = await boot(); const b = await boot(); const c = await boot(); const sessionId = randomUUID();
    const bs = await b.core.accessor.get(ISessionManager).create({ sessionId, workDir: homes[1]! });
    const cs = await c.core.accessor.get(ISessionManager).create({ sessionId, workDir: homes[2]! });
    await bs.accessor.get(ISessionMetadata).setTitle('Only B'); await cs.accessor.get(ISessionMetadata).setTitle('Only C');
    const ab = await connect(a, b); const ac = await connect(a, c);
    const bResult = await call(a, `/api/remote-connections/${ab.record.id}/call`, { operation: 'session', params: { sessionId } });
    const cResult = await call(a, `/api/remote-connections/${ac.record.id}/call`, { operation: 'session', params: { sessionId } });
    expect((await bResult.json()).data.title).toBe('Only B'); expect((await cResult.json()).data.title).toBe('Only C');
    const guiLease = a.remoteConnections.lease(ab.record.id); const bridgeLease = a.remoteConnections.lease(ab.record.id, undefined, 'bridge');
    const ownerToken = b.authTokenService.getToken(); const oldPort = b.port;
    await b.close(); servers.splice(servers.indexOf(b), 1);
    const otherHome = await mkdtemp(join(tmpdir(), 'kiki-drift-')); homes.push(otherHome);
    await writePrivateFile(join(otherHome, 'server.token'), ownerToken);
    const replacement = await boot(otherHome, false, oldPort);
    expect(replacement.admission.identity.homeId).not.toBe(ab.record.target.homeId);
    const drifted = await call(a, `/api/remote-connections/${ab.record.id}/call`, { operation: 'meta' });
    expect(drifted.status).toBe(409); expect(a.remoteConnections.get(ab.record.id).state).toBe('identity_changed');
    expect(guiLease.signal.aborted).toBe(true); expect(bridgeLease.signal.aborted).toBe(true); guiLease.release(); bridgeLease.release();
    expect((await (await call(a, `/api/remote-connections/${ac.record.id}/call`, { operation: 'session', params: { sessionId } })).json()).data.title).toBe('Only C');
  });
  it('provisions GUI credentials only under local owner with explicit inbound permission', async () => {
    const a = await boot(); const b = await boot();
    const input = { source: a.admission.identity, target: b.admission.identity, label: 'A', enableInbound: false };
    expect((await call(b, '/api/remote-connections/provision', input)).status).toBe(403);
    expect(b.admission.status().enabled).toBe(false); expect(b.admission.status().grants).toHaveLength(0);
    expect((await call(b, '/api/remote-connections/provision', { ...input, enableInbound: true, target: a.admission.identity })).status).toBe(409);
    expect(b.admission.status().enabled).toBe(false);
    const response = await call(b, '/api/remote-connections/provision', { ...input, enableInbound: true });
    expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
    const result = (await response.json()).data as { ownerToken: string; grant: string; target: unknown };
    expect(result.target).toEqual(b.admission.identity); expect(result.ownerToken).toBe(b.authTokenService.getToken());
    expect((await call(b, '/api/meta', undefined, result.ownerToken, result.grant)).status).toBe(200);
    expect((await call(b, '/api/remote-connections/provision', { ...input, enableInbound: true }, result.ownerToken, result.grant)).status).toBe(403);
    expect((await call(a, `/api/remote-connections/${randomUUID()}/call`, { operation: 'provision', body: input })).status).toBeGreaterThanOrEqual(400);
  });
  it('rejects raw history before dispatch and fragmented peer messages before assembly while retaining local WS allowance', async () => {
    const a = await boot(); const b = await boot(); const connection = await connect(a, b);
    const credential = await a.remoteConnections.secrets.read<{ grant: string; ownerToken: string }>({ connectionId: connection.record.id, purpose: 'gui' });
    const session = await b.core.accessor.get(ISessionManager).create({ workDir: homes[1]! });
    const lifecycle = session.accessor.get(IAgentLifecycleService); const agent = lifecycle.get('main') ?? await lifecycle.create({ agentId: 'main' });
    const memory = agent.accessor.get(IAgentContextMemoryService);
    const raw = vi.spyOn(memory, 'get').mockReturnValue([{ role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(50 * 1024 * 1024) }], toolCalls: [] }]);
    try {
      const response = await call(b, '/api/klient/call', { procedure: { scope: 'agent', sessionId: session.id, agentId: agent.id, service: 'agentContextMemoryService', method: 'get' }, params: [] }, credential.ownerToken, credential.grant);
      expect((await response.json()).code).toBe(40301); expect(raw).not.toHaveBeenCalled();
    } finally { raw.mockRestore(); }
    const sourcePeer = await peerSocket(b, credential.ownerToken, credential.grant);
    const sourceClosed = once(sourcePeer, 'close'); sourcePeer.send('x'.repeat(80 * 1024), { fin: false }); sourcePeer.send('x'.repeat(80 * 1024), { fin: true });
    expect((await sourceClosed)[0]).toBe(1009);
    const broker = await peerSocket(a, a.localOwnerToken, undefined, `/api/remote-connections/${connection.record.id}/events`);
    const brokerClosed = once(broker, 'close'); broker.send('x'.repeat(80 * 1024), { fin: false }); broker.send('x'.repeat(80 * 1024), { fin: true });
    expect((await brokerClosed)[0]).toBe(1009);
    const local = await peerSocket(b, b.localOwnerToken); local.send('x'.repeat(160 * 1024));
    await new Promise<void>((resolve) => setTimeout(resolve, 30)); expect(local.readyState).toBe(WebSocket.OPEN);
  });

  it('admits a peer to the approved remote procedure surface and no further', async () => {
    const a = await boot(); const b = await boot();
    const connection = await connect(a, b);
    const credential = await a.remoteConnections.secrets.read<{ grant: string; ownerToken: string }>({ connectionId: connection.record.id, purpose: 'gui' });
    await b.core.accessor.get(ISessionIndex).prepare();
    await b.core.accessor.get(IModelService).set('synthetic-model', { apiKey: 'SYNTHETIC_SECRET', model: 'example-model', protocol: 'openai', baseUrl: 'https://example.test/v1', maxContextSize: 128_000 });
    const victim = await b.core.accessor.get(ISessionManager).create({ workDir: homes[1]! });
    const procedure = async (service: string, method: string, params: unknown[]) => {
      const response = await call(a, `/api/remote-connections/${connection.record.id}/call`, { operation: 'procedure', body: { procedure: { scope: 'core', service, method }, params } });
      return response.json() as Promise<{ code: number; msg: string }>;
    };
    expect((await procedure('sessionIndex', 'listRecent', [{}])).code).toBe(0);
    expect((await procedure('workspaceService', 'list', [])).code).toBe(0);
    expect((await procedure('personaStore', 'list', [])).code).toBe(0);
    expect((await procedure('modelResolver', 'listModels', [])).code).toBe(0);
    expect((await procedure('modelResolver', 'setDefaultModel', ['synthetic-model'])).code).toBe(0);
    const sessionRead = await call(b, '/api/klient/call', { procedure: { scope: 'session', sessionId: victim.id, service: 'sessionMetadata', method: 'read' }, params: [] }, credential.ownerToken, credential.grant);
    expect(await sessionRead.json() as Promise<{ code: number }>).toMatchObject({ code: 0 });
    const executorRead = await call(b, '/api/klient/call', { procedure: { scope: 'session', sessionId: victim.id, service: 'sessionMetadata', method: 'getAgentExecutor' }, params: ['main'] }, credential.ownerToken, credential.grant);
    expect(await executorRead.json() as Promise<{ code: number }>).toMatchObject({ code: 0 });
    const ungrantedExecutorRead = await call(b, '/api/klient/call', { procedure: { scope: 'session', sessionId: victim.id, service: 'sessionMetadata', method: 'getAgentExecutor' }, params: ['main'] }, credential.ownerToken);
    expect(ungrantedExecutorRead.status).toBe(401);
    for (const [service, method, params] of [
      ['modelService', 'list', []], ['modelService', 'get', ['synthetic-model']], ['modelService', 'set', ['synthetic-model', { apiKey: 'SYNTHETIC_REPLACED' }]],
      ['modelService', 'delete', ['synthetic-model']], ['providerService', 'get', ['synthetic-model']], ['providerService', 'list', []],
      ['providerDiscovery', 'refreshProviderModels', [{}]], ['modelCatalogMutation', 'createModel', [{}]],
      ['workspaceService', 'createOrTouch', [homes[1]!, 'Peer workspace']], ['workspaceService', 'delete', [homes[1]!]],
      ['personaStore', 'put', [{ id: 'peer' }]], ['personaStore', 'delete', ['peer']],
      ['sessionManager', 'delete', [victim.id]], ['sessionManager', 'create', [{ workDir: homes[1]! }]],
      ['configService', 'set', ['inbound', true]], ['mcpManagementService', 'listServers', []],
      ['taskBoardService', 'write', [{}]], ['fileService', 'save', [['', '']]],
    ] as [string, string, unknown[]][]) {
      expect((await procedure(service, method, params)).code, `${service}.${method}`).toBe(40101);
    }
    expect(b.core.accessor.get(IModelService).get('synthetic-model')?.apiKey).toBe('SYNTHETIC_SECRET');
    expect(await b.core.accessor.get(ISessionIndex).get(victim.id)).toBeDefined();
  });

  it('refuses a peer the raw-credential reads that REST already redacts', async () => {
    const a = await boot(); const b = await boot();
    const connection = await connect(a, b);
    const credential = await a.remoteConnections.secrets.read<{ grant: string; ownerToken: string }>({ connectionId: connection.record.id, purpose: 'gui' });
    await b.core.accessor.get(IModelService).set('synthetic-model', { apiKey: 'SYNTHETIC_SECRET', model: 'example-model', protocol: 'openai', baseUrl: 'https://example.test/v1', maxContextSize: 128_000 });
    const read = await call(b, '/api/klient/call', { procedure: { scope: 'core', service: 'modelResolver', method: 'listProviders' }, params: [] }, credential.ownerToken, credential.grant);
    const redacted = await read.json() as { code: number; data: unknown };
    expect(redacted.code).toBe(0);
    expect(JSON.stringify(redacted)).not.toContain('SYNTHETIC_SECRET');
    const raw = await call(b, '/api/klient/call', { procedure: { scope: 'core', service: 'modelService', method: 'get' }, params: ['synthetic-model'] }, credential.ownerToken, credential.grant);
    const body = await raw.json() as { code: number; msg: string };
    expect(body.code).toBe(40301);
    expect(JSON.stringify(body)).not.toContain('SYNTHETIC_SECRET');
  });

  it('projects only approved core and agent bus facts onto the broker socket without leaking private events', async () => {
    const a = await boot(); const b = await boot(); const { record } = await connect(a, b);
    const session = await b.core.accessor.get(ISessionManager).create({ workDir: homes[1]! });
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const agent = lifecycle.get('main') ?? await lifecycle.create({ agentId: 'main' });
    const peer = await peerSocket(a, a.localOwnerToken, undefined, `/api/remote-connections/${record.id}/events`);
    const local = await peerSocket(b, b.localOwnerToken);
    const frames = { peer: [] as Record<string, unknown>[], local: [] as Record<string, unknown>[] };
    for (const [name, socket] of [['peer', peer], ['local', local]] as const) {
      socket.on('message', (data) => {
        const text = (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)).toString();
        frames[name].push(JSON.parse(text) as Record<string, unknown>);
      });
      socket.send(JSON.stringify({ type: 'subscribe', id: 'core', scope: 'core', event: 'events' }));
      socket.send(JSON.stringify({ type: 'subscribe', id: 'agent', scope: 'agent', sessionId: session.id, agentId: agent.id, event: 'events' }));
    }
    await vi.waitFor(() => {
      for (const list of Object.values(frames)) expect(list.filter((frame) => frame['type'] === 'subscribed')).toHaveLength(2);
    });
    class CatalogFact extends Event2<{ payload: unknown }> { static override readonly type = 'event.model_catalog.changed'; }
    class SearchFact extends Event2<{ payload: unknown }> { static override readonly type = 'event.search.index_state_changed'; }
    class PrivateFact extends Event2<{ payload: unknown }> { static override readonly type = 'event.credential.changed'; }
    class QueuedFact extends Event2<Record<string, unknown>> { static override readonly type = 'prompt.model_switch_queued'; }
    class StatusFact extends Event2<Record<string, unknown>> { static override readonly type = 'prompt.model_switch_status'; }
    class PrivateAgentFact extends Event2<{ payload: unknown }> { static override readonly type = 'context.append_message'; }
    const secret = 'SYNTHETIC_BUS_SECRET';
    const catalog = { changed: [{ provider_id: 'example', provider_name: 'Example', added: 1, removed: 0 }],
      unchanged: [], failed: [{ provider: 'example', reason: 'Provider quota exceeded.' }] };
    const search = { state: 'ready', indexed_sessions: 41, total_sessions: 43, documents: 47, stale: false };
    const backgroundSearch = { state: 'building', indexed_sessions: 41, total_sessions: 43, documents: 46 };
    const events = b.core.accessor.get(IEventService);
    events.publish(new SearchFact({ payload: backgroundSearch }));
    events.publish(new CatalogFact({ payload: { ...catalog, discovered: [{ apiKey: secret }] } }));
    events.publish(new PrivateFact({ payload: { apiKey: secret } }));
    events.publish(new CatalogFact({ payload: { apiKey: secret } }));
    events.publish(new SearchFact({ payload: { ...search, privatePath: secret } }));
    const receipt = { operationId: 'example-switch', agentId: agent.id, state: 'pending', fromModel: 'example-a', toModel: 'example-b', mode: 'direct' };
    const entry = { input: { operationId: 'example-switch', model: 'example-b', mode: 'direct' }, receipt, revision: 0,
      originalBinding: { model: 'example-a', thinking: 'off' } };
    const failed = { ...receipt, state: 'failed', error: { code: 'model_not_found', message: 'Model example-b was removed.' } };
    const bus = agent.accessor.get(IEventBus);
    bus.publish(new QueuedFact({ entry: { ...entry, apiKey: secret }, queueIndex: 0 }));
    bus.publish(new PrivateAgentFact({ payload: { text: secret } }));
    bus.publish(new StatusFact({ operationId: receipt.operationId, receipt: { ...failed, apiKey: secret } }));
    await vi.waitFor(() => {
      for (const list of Object.values(frames)) {
        expect(list).toContainEqual(expect.objectContaining({
          type: 'event', id: 'agent',
          data: expect.objectContaining({ type: 'prompt.model_switch_status', operationId: receipt.operationId }),
        }));
      }
    });
    const peerEvents = frames.peer.filter((frame) => frame['type'] === 'event');
    const coreEvents = peerEvents.filter((frame) => frame['id'] === 'core').map((frame) => frame['data'] as { type: string; payload: Record<string, unknown> });
    for (const data of coreEvents) {
      expect(['event.model_catalog.changed', 'event.search.index_state_changed']).toContain(data.type);
      const schema = data.type === 'event.model_catalog.changed' ? catalogChangedSchema : searchIndexStateSchema;
      expect(data).toEqual({ type: data.type, payload: schema.parse(data.payload) });
    }
    const fixtureEvents = coreEvents.filter((data) => data.type === 'event.model_catalog.changed'
      ? catalogChangedSchema.parse(data.payload).changed.some((provider) => provider.provider_id === 'example')
      : data.payload['total_sessions'] === 43);
    expect(fixtureEvents).toEqual([
      { type: 'event.search.index_state_changed', payload: backgroundSearch },
      { type: 'event.model_catalog.changed', payload: catalog },
      { type: 'event.search.index_state_changed', payload: search },
    ]);
    expect(peerEvents.every((frame) => frame['id'] === 'core' || frame['id'] === 'agent')).toBe(true);
    expect(peerEvents.filter((frame) => frame['id'] === 'agent').map((frame) => frame['data'])).toEqual([
      expect.objectContaining({ type: 'prompt.model_switch_queued', entry, queueIndex: 0 }),
      expect.objectContaining({ type: 'prompt.model_switch_status', operationId: receipt.operationId, receipt: failed }),
    ]);
    expect(JSON.stringify(peerEvents)).not.toContain(secret);
    const localEvents = frames.local.filter((frame) => frame['type'] === 'event').map((frame) => frame['data']);
    expect(localEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'event.credential.changed', payload: { apiKey: secret } }),
      expect.objectContaining({ type: 'event.model_catalog.changed', payload: { apiKey: secret } }),
      expect.objectContaining({ type: 'event.model_catalog.changed', payload: { ...catalog, discovered: [{ apiKey: secret }] } }),
      expect.objectContaining({ type: 'event.search.index_state_changed', payload: { ...search, privatePath: secret } }),
      expect.objectContaining({ type: 'context.append_message', payload: { text: secret } }),
      expect.objectContaining({ type: 'prompt.model_switch_queued', entry: { ...entry, apiKey: secret }, queueIndex: 0 }),
      expect.objectContaining({ type: 'prompt.model_switch_status', operationId: receipt.operationId, receipt: { ...failed, apiKey: secret } }),
    ]));
    expect(peer.readyState).toBe(WebSocket.OPEN);
  }, 30_000);

  it('admits paired peer tokens to session fs:read within the workspace while keeping fs:content local-owner-only', async () => {
    const target = await boot();
    const fixture = await mkdtemp(join(tmpdir(), 'kiki-paired-fs-read-'));
    homes.push(fixture);
    const workspace = join(fixture, 'workspace');
    const outside = join(fixture, 'outside');
    await mkdir(workspace);
    await mkdir(outside);
    const insidePath = join(workspace, 'notes.md');
    const outsidePath = join(outside, 'secret.txt');
    await writeFile(insidePath, '# Paired workspace note\n');
    await writeFile(outsidePath, 'outside-secret');

    const session = await target.core.accessor.get(ISessionManager).create({ workDir: workspace });
    const pairCode = await target.admission.createPairCode();
    const claimed = await target.admission.claimPair(
      pairCode.code,
      { homeId: '77777777-7777-4777-8777-777777777777', hostId: 'paired-phone', protocol: 1 },
      'Paired Phone',
    );

    const pairedRead = await call(
      target,
      `/api/sessions/${encodeURIComponent(session.id)}/fs:read`,
      { path: 'notes.md', encoding: 'utf-8', length: 512_000 },
      claimed.peerToken,
    );
    expect(pairedRead.status).toBe(200);
    const pairedReadBody = (await pairedRead.json()) as {
      code: number;
      data: { path: string; content: string; encoding: string; truncated: boolean; etag: string };
    };
    expect(pairedReadBody.code).toBe(0);
    expect(pairedReadBody.data).toMatchObject({
      path: 'notes.md',
      content: '# Paired workspace note\n',
      encoding: 'utf-8',
      truncated: false,
    });
    expect(pairedReadBody.data.etag.length).toBeGreaterThan(0);

    const escapedRead = await call(
      target,
      `/api/sessions/${encodeURIComponent(session.id)}/fs:read`,
      { path: '../outside/secret.txt', encoding: 'utf-8' },
      claimed.peerToken,
    );
    expect(escapedRead.status).toBe(200);
    const escapedReadBody = (await escapedRead.json()) as { code: number };
    expect(escapedReadBody.code).toBe(41304);

    const forbiddenHostContent = await fetch(
      `${endpoint(target)}/api/fs:content?path=${encodeURIComponent(insidePath)}`,
      { headers: { authorization: `Bearer ${claimed.peerToken}` } },
    );
    expect(forbiddenHostContent.status).toBe(403);
    const forbiddenBody = (await forbiddenHostContent.json()) as { code: number; msg: string };
    expect(forbiddenBody.msg).toBe('local_owner_required');

    const unregisteredCreate = await call(
      target,
      '/api/sessions',
      { metadata: { cwd: outside } },
      claimed.peerToken,
    );
    expect(unregisteredCreate.status).toBe(403);
    expect(await unregisteredCreate.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });

    const unregisteredReceiptCreate = await call(
      target,
      '/api/sessions',
      { creation_id: randomUUID(), metadata: { cwd: outside } },
      claimed.peerToken,
    );
    expect(unregisteredReceiptCreate.status).toBe(403);
    expect(await unregisteredReceiptCreate.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });

    const unregisteredDraftSearch = await call(
      target,
      '/api/workspace/fs:search',
      { workspace: outside, query: 'secret' },
      claimed.peerToken,
    );
    expect(unregisteredDraftSearch.status).toBe(403);
    expect(await unregisteredDraftSearch.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });

    const unregisteredSessionSlotSearch = await call(
      target,
      `/api/sessions/${encodeURIComponent(outside)}/fs:search`,
      { query: 'secret' },
      claimed.peerToken,
    );
    expect(unregisteredSessionSlotSearch.status).toBe(403);
    expect(await unregisteredSessionSlotSearch.json()).toMatchObject({ code: 40101, msg: 'local_owner_required' });

    const peerPutUnregisteredPersona = await fetch(`${endpoint(target)}/api/personas/peer-escape`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${claimed.peerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        definition: {
          id: 'peer-escape',
          name: 'Peer Escape',
          description: 'Peer escape test persona',
          homeWorkspace: outside,
        },
      }),
    });
    expect(peerPutUnregisteredPersona.status).toBe(403);
    expect(await peerPutUnregisteredPersona.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });

    const ownerPutUnregisteredPersona = await fetch(`${endpoint(target)}/api/personas/owner-outside`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${target.localOwnerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        definition: {
          id: 'owner-outside',
          name: 'Owner Outside',
          description: 'Owner outside workspace test persona',
          homeWorkspace: outside,
        },
      }),
    });
    expect(ownerPutUnregisteredPersona.status).toBe(200);

    const peerPersonaSession = await call(
      target,
      '/api/sessions',
      { persona: 'owner-outside' },
      claimed.peerToken,
    );
    expect(peerPersonaSession.status).toBe(403);
    expect(await peerPersonaSession.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });

    const peerPersonaHome = await call(
      target,
      '/api/personas/owner-outside/home',
      {},
      claimed.peerToken,
    );
    expect(peerPersonaHome.status).toBe(403);
    expect(await peerPersonaHome.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });

    const peerBotHome = await call(
      target,
      '/api/bots/owner-outside/home',
      {},
      claimed.peerToken,
    );
    expect(peerBotHome.status).toBe(403);
    expect(await peerBotHome.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });

    const peerKlientBotHome = await call(
      target,
      '/api/klient/call',
      {
        procedure: { scope: 'core', service: 'botService', method: 'ensureHomeSession' },
        params: ['owner-outside'],
      },
      claimed.peerToken,
    );
    expect(await peerKlientBotHome.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });

    const peerPutRegisteredPersona = await fetch(`${endpoint(target)}/api/personas/peer-registered`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${claimed.peerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        definition: {
          id: 'peer-registered',
          name: 'Peer Registered',
          description: 'Peer registered workspace test persona',
          homeWorkspace: workspace,
        },
      }),
    });
    expect(peerPutRegisteredPersona.status).toBe(200);
    expect((await peerPutRegisteredPersona.json() as { code: number }).code).toBe(0);

    const registeredPeerCreate = await call(
      target,
      '/api/sessions',
      { metadata: { cwd: workspace } },
      claimed.peerToken,
    );
    expect(registeredPeerCreate.status).toBe(200);
    expect((await registeredPeerCreate.json() as { code: number }).code).toBe(0);

    const source = await boot();
    const { record } = await connect(source, target);
    const brokerDenied = await call(
      source,
      `/api/remote-connections/${encodeURIComponent(record.id)}/call`,
      { operation: 'sessionCreate', body: { metadata: { cwd: outside } } },
    );
    expect(brokerDenied.status).toBe(403);
    expect(await brokerDenied.json()).toMatchObject({ code: 40301, msg: 'peer_workspace_not_registered' });
    expect(source.remoteConnections.get(record.id).state).toBe('online');

    const binaryBytes = new Uint8Array(5 * 1024 * 1024);
    binaryBytes.fill(0xab);
    await writeFile(join(workspace, 'large.bin'), binaryBytes);
    const brokerLargeRead = await call(
      source,
      `/api/remote-connections/${encodeURIComponent(record.id)}/call`,
      { operation: 'fsRead', params: { sessionId: session.id }, body: { path: 'large.bin', encoding: 'base64', length: binaryBytes.byteLength } },
    );
    expect(brokerLargeRead.status).toBe(200);
    const brokerLargeBody = await brokerLargeRead.json() as { code: number; data: { encoding: string; content: string; truncated: boolean } };
    expect(brokerLargeBody.code).toBe(0);
    expect(brokerLargeBody.data.encoding).toBe('base64');
    expect(brokerLargeBody.data.truncated).toBe(false);
    expect(Buffer.from(brokerLargeBody.data.content, 'base64').byteLength).toBe(binaryBytes.byteLength);
  }, 30_000);

  it('broadcasts event.remote_connections.changed over global /api/ws on CRUD, pairing, and state transitions without redundant emissions', async () => {
    const source = await boot();
    const target = await boot();

    const openGlobalWs = async (s: RunningServer) => {
      const ws = new WebSocket(endpoint(s).replace('http:', 'ws:') + '/api/ws', {
        headers: { authorization: `Bearer ${s.localOwnerToken}` },
      });
      sockets.push(ws);
      const events: Array<{ reason?: string; connection_id?: string }> = [];
      let resolveHello!: () => void;
      const gotHello = new Promise<void>((resolve) => { resolveHello = resolve; });
      let resolveAck!: () => void;
      const gotAck = new Promise<void>((resolve) => { resolveAck = resolve; });
      ws.on('message', (raw) => {
        const parsed = JSON.parse(rawDataToString(raw)) as {
          type?: string;
          id?: string;
          payload?: { reason?: string; connection_id?: string };
        };
        if (parsed.type === 'server_hello') {
          resolveHello();
          return;
        }
        if (parsed.type === 'ack' && parsed.id === 'h1') {
          resolveAck();
          return;
        }
        if (parsed.type === 'event.remote_connections.changed') {
          events.push({
            reason: parsed.payload?.reason,
            connection_id: parsed.payload?.connection_id,
          });
        }
      });
      await once(ws, 'open');
      await gotHello;
      ws.send(JSON.stringify({
        type: 'client_hello',
        id: 'h1',
        payload: { client_id: 'remote-conn-test', subscriptions: [] },
      }));
      await gotAck;
      return events;
    };

    const sourceEvents = await openGlobalWs(source);
    const targetEvents = await openGlobalWs(target);

    const { record } = await connect(source, target);
    await vi.waitFor(() => {
      expect(sourceEvents.some((e) => e.reason === 'created' && e.connection_id === record.id)).toBe(true);
    });
    await vi.waitFor(() => {
      expect(targetEvents.some((e) => e.reason === 'paired')).toBe(true);
    });

    const disableRes = await call(
      source,
      `/api/remote-connections/${encodeURIComponent(record.id)}/enabled`,
      { enabled: false },
      source.localOwnerToken,
      undefined,
      'PUT',
    );
    expect(disableRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(sourceEvents.some((e) => e.reason === 'state_changed' && e.connection_id === record.id)).toBe(true);
    });

    const countBeforeEnable = sourceEvents.length;
    const enableRes = await call(
      source,
      `/api/remote-connections/${encodeURIComponent(record.id)}/enabled`,
      { enabled: true },
      source.localOwnerToken,
      undefined,
      'PUT',
    );
    expect(enableRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(sourceEvents.length).toBeGreaterThan(countBeforeEnable);
    });

    const countBeforeOffline = sourceEvents.length;
    source.remoteConnections.failed(record.id, new Error('simulated_offline'));
    await delay(80);
    expect(sourceEvents.length).toBe(countBeforeOffline);

    source.remoteConnections.notePeerSuccess(record.id);
    await vi.waitFor(() => {
      expect(sourceEvents.length).toBe(countBeforeOffline + 1);
    });
    expect(sourceEvents.at(-1)).toEqual({ reason: 'state_changed', connection_id: record.id });

    const countAfterOnline = sourceEvents.length;
    await source.remoteConnections.pollSummaries();
    await delay(80);
    expect(sourceEvents.length).toBe(countAfterOnline);

    source.remoteConnections.failed(record.id, new Error('dropped'));
    await vi.waitFor(() => {
      expect(sourceEvents.length).toBe(countAfterOnline + 1);
    });
    expect(sourceEvents.at(-1)).toEqual({ reason: 'state_changed', connection_id: record.id });

    const countAfterDropped = sourceEvents.length;
    source.remoteConnections.failed(record.id, new Error('still_dropped'));
    await delay(80);
    expect(sourceEvents.length).toBe(countAfterDropped);

    const deleteRes = await fetch(
      `${endpoint(source)}/api/remote-connections/${encodeURIComponent(record.id)}`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${source.localOwnerToken}` },
      },
    );
    expect(deleteRes.status).toBe(200);
    expect((await deleteRes.json() as { code: number }).code).toBe(0);
    await vi.waitFor(() => {
      expect(sourceEvents.some((e) => e.reason === 'deleted' && e.connection_id === record.id)).toBe(true);
    });

    const pairCodeRes = await call(target, '/api/remote-connections/inbound/pair-code', {});
    expect(pairCodeRes.status).toBe(200);
    const pairCodeBody = (await pairCodeRes.json()) as { code: number; data: { code: string } };
    expect(pairCodeBody.code).toBe(0);

    const countBeforePair = sourceEvents.length;
    const targetCountBeforePair = targetEvents.length;
    const pairRes = await call(source, '/api/remote-connections/pair', {
      endpoint: endpoint(target),
      code: pairCodeBody.data.code,
      label: 'Paired Target',
      requestBridge: false,
    });
    expect(pairRes.status).toBe(200);
    const paired = ((await pairRes.json()) as { data: { id: string } }).data;
    await vi.waitFor(() => {
      expect(sourceEvents.slice(countBeforePair).some((e) => e.reason === 'paired' && e.connection_id === paired.id)).toBe(true);
      expect(targetEvents.slice(targetCountBeforePair).some((e) => e.reason === 'paired')).toBe(true);
    });
  }, 30_000);

  it('delivers a peer view_attach transcript.reset larger than 256 KiB over the broker without closing 4008', async () => {
    const source = await boot();
    const target = await boot();
    const { record } = await connect(source, target);
    const owner = createKlient({ endpoint: endpoint(target), token: target.localOwnerToken });
    try {
      const session = await owner.global.sessions.create({ workDir: homes[1]!, title: 'Large peer reset' });
      const agent = owner.session(session.id).agent('main');
      await agent.getUsage();
      for (let i = 0; i < 16; i += 1) {
        await agent.appendContext({
          role: 'user',
          content: [{ type: 'text', text: `turn-${i}-${'a'.repeat(22 * 1024)}` }],
          toolCalls: [],
        });
      }
      const peer = await peerSocket(source, source.localOwnerToken, undefined, `/api/remote-connections/${record.id}/events`);
      const frames: Array<{ type?: string; data?: { type?: string; event?: { type?: string } } }> = [];
      let closedCode: number | undefined;
      peer.on('message', (data) => {
        frames.push(JSON.parse(rawDataToString(data)) as { type?: string; data?: { type?: string; event?: { type?: string } } });
      });
      peer.on('close', (code) => { closedCode = code; });
      peer.send(JSON.stringify({
        type: 'view_attach',
        id: 'large-reset',
        sessionId: session.id,
        data: {
          input: { sessionCursor: { seq: 0 }, bootstrap: true, transcriptGrades: { main: 'delta', '*': 'turn' } },
          generation: 1,
          reconnected: false,
          transcript_coverage_version: 2,
        },
      }));
      await vi.waitFor(() => {
        expect(frames.some((frame) => frame.type === 'view_signal' && frame.data?.type === 'ready')).toBe(true);
      }, { timeout: 10_000 });
      const resetFrame = frames.find((frame) => frame.type === 'view_signal' && frame.data?.type === 'transcript' && frame.data?.event?.type === 'transcript.reset');
      expect(resetFrame).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(resetFrame))).toBeGreaterThan(256 * 1024);
      expect(closedCode).toBeUndefined();
      expect(peer.readyState).toBe(WebSocket.OPEN);
      expect(source.remoteConnections.get(record.id).state).toBe('online');
    } finally {
      await owner.close();
    }
  }, 30_000);
});
