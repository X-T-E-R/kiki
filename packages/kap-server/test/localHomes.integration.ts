import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createKlient } from '@kiki/klient/http';
import type { SessionViewSignal } from '@kiki/klient';
import { startServer, type RunningServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

const servers: RunningServer[] = [];
const dirs: string[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function boot(homeDir: string, options: { disableAuth?: boolean } = {}): Promise<RunningServer> {
  const server = await startServer({
    hostIdentity: TEST_HOST_IDENTITY,
    host: '127.0.0.1',
    port: 0,
    homeDir,
    logLevel: 'silent',
    disableAuth: options.disableAuth,
  });
  servers.push(server);
  return server;
}

function baseUrl(server: RunningServer): string {
  return `http://127.0.0.1:${server.port}`;
}

async function ownerFetch(
  server: RunningServer,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${server.localOwnerToken}`);
  return fetch(`${baseUrl(server)}${path}`, { ...init, headers });
}

async function registerChildSpace(
  main: RunningServer,
  childPath: string,
  name: string,
): Promise<{ readonly id: string; readonly path: string }> {
  const res = await ownerFetch(main, '/api/homes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: childPath, name }),
  });
  expect(res.status).toBe(200);
  const envelope = (await res.json()) as { code: number; data: { id: string; path: string } };
  expect(envelope.code).toBe(0);
  return envelope.data;
}

async function rejectedWsStatus(
  url: string,
  options: { headers?: Record<string, string>; protocols?: string[] } = {},
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const ws = options.protocols !== undefined
      ? new WebSocket(url, options.protocols, { headers: options.headers })
      : new WebSocket(url, { headers: options.headers });
    sockets.push(ws);
    ws.on('unexpected-response', (_req, res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        ws.terminate();
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    ws.on('open', () => {
      ws.terminate();
      reject(new Error(`Expected rejected WS upgrade for ${url}`));
    });
    ws.on('error', () => {});
  });
}

describe('local-homes loopback broker routes', () => {
  it('forwards REST, /klient/call, /klient/batch, statuses, and >850KiB WS transcript.reset while preserving child isolation', async () => {
    const root = await makeTempDir('kiki-local-homes-');
    const mainDir = join(root, 'main');
    const childDir = join(root, 'child-hot');
    const coldDir = join(root, 'child-cold');
    const workspaceDir = join(root, 'workspace');
    await mkdir(mainDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const main = await boot(mainDir);
    const hotChildMeta = await registerChildSpace(main, childDir, 'Tavern');
    const coldChildMeta = await registerChildSpace(main, coldDir, 'Subtext');
    const child = await boot(childDir);

    const statusRes = await ownerFetch(main, '/api/local-homes/statuses');
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      code: number;
      data: { items: Array<{ id: string; hot: boolean; serverHomeId?: string; busyCount: number; pendingCount: number }> };
    };
    expect(statusJson.code).toBe(0);
    const hotStatus = statusJson.data.items.find((item) => item.id === hotChildMeta.id);
    const coldStatus = statusJson.data.items.find((item) => item.id === coldChildMeta.id);
    expect(hotStatus).toMatchObject({ id: hotChildMeta.id, hot: true, busyCount: 0, pendingCount: 0 });
    expect(typeof hotStatus?.serverHomeId).toBe('string');
    expect(coldStatus).toMatchObject({ id: coldChildMeta.id, hot: false, busyCount: 0, pendingCount: 0 });

    const childStatusRes = await ownerFetch(child, '/api/local-homes/statuses');
    expect(childStatusRes.status).toBe(200);
    const childStatusJson = (await childStatusRes.json()) as {
      code: number;
      data: { items: Array<{ id: string; hot: boolean }> };
    };
    expect(childStatusJson.data.items.find((item) => item.id === 'main')).toMatchObject({ id: 'main', hot: true });
    expect(childStatusJson.data.items.find((item) => item.id === coldChildMeta.id)).toMatchObject({ id: coldChildMeta.id, hot: false });
    expect(childStatusJson.data.items.find((item) => item.id === hotChildMeta.id)).toBeUndefined();

    const childMetaDirect = (await (await ownerFetch(child, '/api/meta')).json()) as {
      code: number;
      data: { server_home_id: string; current_space_id: string };
    };
    const mainMetaDirect = (await (await ownerFetch(main, '/api/meta')).json()) as {
      code: number;
      data: { server_home_id: string; current_space_id: string };
    };

    const proxiedMetaRes = await ownerFetch(main, `/api/local-homes/${encodeURIComponent(hotChildMeta.id)}/meta`);
    expect(proxiedMetaRes.status).toBe(200);
    const proxiedMeta = (await proxiedMetaRes.json()) as {
      code: number;
      data: { server_home_id: string; current_space_id: string };
    };
    expect(proxiedMeta.code).toBe(0);
    expect(proxiedMeta.data.server_home_id).toBe(childMetaDirect.data.server_home_id);
    expect(proxiedMeta.data.server_home_id).not.toBe(mainMetaDirect.data.server_home_id);
    expect(proxiedMeta.data.current_space_id).toBe(hotChildMeta.id);

    const reverseMetaRes = await ownerFetch(child, '/api/local-homes/main/meta');
    expect(reverseMetaRes.status).toBe(200);
    const reverseMeta = (await reverseMetaRes.json()) as { code: number; data: { server_home_id: string } };
    expect(reverseMeta.data.server_home_id).toBe(mainMetaDirect.data.server_home_id);

    const selfOnMain = await ownerFetch(main, '/api/local-homes/main/meta');
    expect(selfOnMain.status).toBe(400);
    expect((await selfOnMain.json()) as { msg: string }).toMatchObject({ msg: 'same_home_direct' });

    const selfOnChild = await ownerFetch(child, `/api/local-homes/${encodeURIComponent(hotChildMeta.id)}/meta`);
    expect(selfOnChild.status).toBe(400);
    expect((await selfOnChild.json()) as { msg: string }).toMatchObject({ msg: 'same_home_direct' });

    const createSessionRes = await ownerFetch(main, `/api/local-homes/${encodeURIComponent(hotChildMeta.id)}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: workspaceDir, title: 'Isolated Child Session' }),
    });
    expect(createSessionRes.status).toBe(200);
    const createdSession = ((await createSessionRes.json()) as { code: number; data: { id: string } }).data;
    expect(typeof createdSession.id).toBe('string');

    const childSessions = (await (await ownerFetch(child, '/api/sessions')).json()) as {
      data: { items: Array<{ id: string }> };
    };
    const mainSessions = (await (await ownerFetch(main, '/api/sessions')).json()) as {
      data: { items: Array<{ id: string }> };
    };
    expect(childSessions.data.items.some((item) => item.id === createdSession.id)).toBe(true);
    expect(mainSessions.data.items.some((item) => item.id === createdSession.id)).toBe(false);

    const klientCallRes = await ownerFetch(main, `/api/local-homes/${encodeURIComponent(hotChildMeta.id)}/klient/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        procedure: { scope: 'core', service: 'sessionIndex', method: 'get' },
        params: [createdSession.id],
      }),
    });
    expect(klientCallRes.status).toBe(200);
    const klientCallJson = (await klientCallRes.json()) as { code: number; data: { id: string; title: string } };
    expect(klientCallJson.code).toBe(0);
    expect(klientCallJson.data.id).toBe(createdSession.id);

    const klientBatchRes = await ownerFetch(main, `/api/local-homes/${encodeURIComponent(hotChildMeta.id)}/klient/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        calls: [
          {
            id: 'c1',
            procedure: { scope: 'core', service: 'sessionIndex', method: 'get' },
            params: [createdSession.id],
          },
        ],
      }),
    });
    expect(klientBatchRes.status).toBe(200);
    expect(klientBatchRes.headers.get('content-type')).toContain('application/x-ndjson');
    const batchLines = (await klientBatchRes.text()).trim().split('\n').map((line) => JSON.parse(line) as { id: string; envelope: { code: number; data: { id: string } } });
    expect(batchLines).toHaveLength(1);
    expect(batchLines[0]?.id).toBe('c1');
    expect(batchLines[0]?.envelope.code).toBe(0);
    expect(batchLines[0]?.envelope.data.id).toBe(createdSession.id);

    const childDirectKlient = createKlient({
      endpoint: baseUrl(child),
      token: child.localOwnerToken,
      WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    try {
      const childMainAgent = childDirectKlient.session(createdSession.id).agent('main');
      await childMainAgent.getUsage();
      for (let i = 0; i < 20; i += 1) {
        await childMainAgent.appendContext({
          role: 'user',
          content: [{ type: 'text', text: `CHILD-ISOLATED-${i}-U-${'X'.repeat(18 * 1024)}` }],
          toolCalls: [],
        });
        await childMainAgent.appendContext({
          role: 'assistant',
          content: [
            { type: 'think', think: `CHILD-THINK-${i}-${'T'.repeat(18 * 1024)}` },
            { type: 'text', text: `CHILD-REPLY-${i}-${'Y'.repeat(18 * 1024)}` },
          ],
          toolCalls: [],
        });
        await childMainAgent.appendContext({
          role: 'assistant',
          content: [
            { type: 'text', text: `CHILD-REPLY2-${i}-${'Z'.repeat(18 * 1024)}` },
          ],
          toolCalls: [],
        });
      }
    } finally {
      await childDirectKlient.close();
    }

    const localHomePrefix = `${baseUrl(main)}/api/local-homes/${encodeURIComponent(hotChildMeta.id)}`;
    const localHomeFetch: typeof fetch = (input, init = {}) => {
      const rawUrl = input instanceof Request ? input.url : String(input);
      const parsed = new URL(rawUrl);
      const suffix = parsed.pathname.startsWith('/api/') ? parsed.pathname.slice('/api'.length) : parsed.pathname;
      const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set('authorization', `Bearer ${main.localOwnerToken}`);
      return fetch(`${localHomePrefix}${suffix}${parsed.search}`, { ...init, headers });
    };
    const bridgedKlient = createKlient({
      endpoint: baseUrl(main),
      token: main.localOwnerToken,
      fetch: localHomeFetch,
      eventsUrl: `ws://127.0.0.1:${main.port}/api/local-homes/${encodeURIComponent(hotChildMeta.id)}/events`,
      WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    const receivedSignals: SessionViewSignal[] = [];
    let viewSub: { close(): void } | undefined;
    try {
      const snapshot = await bridgedKlient.session(createdSession.id).view.snapshot();
      viewSub = bridgedKlient.session(createdSession.id).view.subscribe(
        {
          sessionCursor: { seq: snapshot.as_of_seq, epoch: snapshot.epoch },
          transcriptGrades: { main: 'delta' },
        },
        (signal) => {
          receivedSignals.push(signal);
        },
      );
      await vi.waitFor(
        () => {
          expect(
            receivedSignals.some(
              (signal) => signal.type === 'transcript' && signal.event.type === 'transcript.reset',
            ),
          ).toBe(true);
        },
        { timeout: 15_000 },
      );
      const resetSignal = receivedSignals.find(
        (signal) => signal.type === 'transcript' && signal.event.type === 'transcript.reset',
      );
      expect(resetSignal).toBeDefined();
      const serialized = JSON.stringify(resetSignal);
      expect(Buffer.byteLength(serialized, 'utf8')).toBeGreaterThan(850_000);
      expect(serialized).toContain('CHILD-ISOLATED-');
    } finally {
      viewSub?.close();
      await bridgedKlient.close();
    }
  }, 30_000);

  it('returns 50301 when target daemon is cold and rejects unregistered, tampered, traversal, and nested paths', async () => {
    const root = await makeTempDir('kiki-local-homes-cold-');
    const mainDir = join(root, 'main');
    const coldDir = join(root, 'child-cold');
    const tamperedDir = join(root, 'child-tampered');
    await mkdir(mainDir, { recursive: true });

    const main = await boot(mainDir);
    const coldChild = await registerChildSpace(main, coldDir, 'Cold Child');
    const tamperedChild = await registerChildSpace(main, tamperedDir, 'Tampered Child');

    const coldRes = await ownerFetch(main, `/api/local-homes/${encodeURIComponent(coldChild.id)}/meta`);
    expect(coldRes.status).toBe(503);
    expect(await coldRes.json()).toMatchObject({ code: 50301, msg: 'local_home_daemon_cold', data: null });

    const coldWs = await rejectedWsStatus(
      `ws://127.0.0.1:${main.port}/api/local-homes/${encodeURIComponent(coldChild.id)}/events`,
      { headers: { authorization: `Bearer ${main.localOwnerToken}` } },
    );
    expect(coldWs.status).toBe(503);
    expect(JSON.parse(coldWs.body)).toMatchObject({ code: 50301, msg: 'local_home_daemon_cold', data: null });

    const unknownRes = await ownerFetch(main, '/api/local-homes/h-does-not-exist/meta');
    expect(unknownRes.status).toBe(404);

    const unknownWs = await rejectedWsStatus(
      `ws://127.0.0.1:${main.port}/api/local-homes/h-does-not-exist/events`,
      { headers: { authorization: `Bearer ${main.localOwnerToken}` } },
    );
    expect(unknownWs.status).toBe(404);

    const originalToml = await readFile(join(tamperedDir, 'home.toml'), 'utf8');
    await writeFile(
      join(tamperedDir, 'home.toml'),
      originalToml.replace(tamperedChild.id, 'h-tampered-other'),
      'utf8',
    );
    const tamperedRes = await ownerFetch(main, `/api/local-homes/${encodeURIComponent(tamperedChild.id)}/meta`);
    expect(tamperedRes.status).toBe(409);

    const nestedRes = await ownerFetch(main, `/api/local-homes/${encodeURIComponent(coldChild.id)}/local-homes/main/meta`);
    expect(nestedRes.status).toBe(400);

    const traversalStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: main.port,
          method: 'GET',
          path: `/api/local-homes/${encodeURIComponent(coldChild.id)}/sessions/%2e%2e/meta`,
          headers: { authorization: `Bearer ${main.localOwnerToken}` },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(traversalStatus).toBe(400);
  }, 20_000);

  it('rejects non-local-owner callers (naked token, paired peer grant, web cookie, and disableAuth bypass) with 403', async () => {
    const root = await makeTempDir('kiki-local-homes-sec-');
    const mainDir = join(root, 'main');
    const childDir = join(root, 'child');
    const peerDir = join(root, 'peer');
    await mkdir(mainDir, { recursive: true });
    await mkdir(peerDir, { recursive: true });

    const main = await boot(mainDir);
    const peer = await boot(peerDir);
    const childMeta = await registerChildSpace(main, childDir, 'Private Child');
    await boot(childDir);

    const nakedOwnerToken = main.authTokenService.getToken();
    const nakedRest = await fetch(`${baseUrl(main)}/api/local-homes/${encodeURIComponent(childMeta.id)}/meta`, {
      headers: { authorization: `Bearer ${nakedOwnerToken}` },
    });
    expect(nakedRest.status).toBe(403);

    const nakedStatuses = await fetch(`${baseUrl(main)}/api/local-homes/statuses`, {
      headers: { authorization: `Bearer ${nakedOwnerToken}` },
    });
    expect(nakedStatuses.status).toBe(403);

    const unauthOptions = await fetch(`${baseUrl(main)}/api/local-homes/${encodeURIComponent(childMeta.id)}/meta`, {
      method: 'OPTIONS',
    });
    expect(unauthOptions.status).not.toBe(200);
    expect(unauthOptions.status).not.toBe(503);

    const nakedWs = await rejectedWsStatus(
      `ws://127.0.0.1:${main.port}/api/local-homes/${encodeURIComponent(childMeta.id)}/events`,
      { headers: { authorization: `Bearer ${nakedOwnerToken}` } },
    );
    expect(nakedWs.status).toBe(403);

    await main.admission.setEnabled(true);
    const invitation = await main.admission.invite(peer.admission.identity, 'Peer Box');
    const claimRes = await fetch(`${baseUrl(main)}/api/remote-connections/claim`, {
      method: 'POST',
      headers: { authorization: `Bearer ${nakedOwnerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ invitation: invitation.invitation, source: peer.admission.identity }),
    });
    expect(claimRes.status).toBe(200);
    const claimed = ((await claimRes.json()) as { data: { grant: string } }).data;

    const peerRest = await fetch(`${baseUrl(main)}/api/local-homes/${encodeURIComponent(childMeta.id)}/meta`, {
      headers: { authorization: `Bearer ${nakedOwnerToken}`, 'x-kiki-connection-grant': claimed.grant },
    });
    expect(peerRest.status).toBe(403);

    const peerWs = await rejectedWsStatus(
      `ws://127.0.0.1:${main.port}/api/local-homes/${encodeURIComponent(childMeta.id)}/events`,
      { headers: { authorization: `Bearer ${nakedOwnerToken}`, 'x-kiki-connection-grant': claimed.grant } },
    );
    expect(peerWs.status).toBe(403);

    const webEnableRes = await ownerFetch(main, '/api/web-access', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'temporary',
        host: '127.0.0.1',
        port: 0,
        insecureNoTls: true,
      }),
    });
    expect(webEnableRes.status).toBe(200);
    const webStatus = ((await webEnableRes.json()) as { data: { url: string | null } }).data;
    const linkRes = await ownerFetch(main, '/api/web-access/links', { method: 'POST' });
    expect(linkRes.status).toBe(200);
    const link = ((await linkRes.json()) as { data: { url: string } }).data;
    const code = new URL(link.url).hash.slice('#access='.length);
    const webOrigin = new URL(webStatus.url!).origin;
    const exchangeRes = await fetch(`${webStatus.url}/api/web-access/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: webOrigin },
      body: JSON.stringify({ code, label: 'Test Browser' }),
    });
    expect(exchangeRes.status).toBe(200);
    const setCookie = exchangeRes.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    const cookieHeader = setCookie!.split(';', 1)[0]!;

    const webRest = await fetch(`${webStatus.url}/api/local-homes/${encodeURIComponent(childMeta.id)}/meta`, {
      headers: { cookie: cookieHeader, origin: webOrigin },
    });
    expect(webRest.status).toBe(403);

    const webLoopbackRest = await fetch(`${baseUrl(main)}/api/local-homes/${encodeURIComponent(childMeta.id)}/meta`, {
      headers: { cookie: cookieHeader, origin: webOrigin },
    });
    expect(webLoopbackRest.status).toBe(403);

    const webWs = await rejectedWsStatus(
      `${webStatus.url!.replace('http:', 'ws:')}/api/local-homes/${encodeURIComponent(childMeta.id)}/events`,
      { headers: { cookie: cookieHeader, origin: webOrigin } },
    );
    expect(webWs.status).toBe(403);

    const bypassDir = join(root, 'bypass-main');
    await mkdir(bypassDir, { recursive: true });
    const bypassMain = await boot(bypassDir, { disableAuth: true });
    const unauthBypass = await fetch(`${baseUrl(bypassMain)}/api/local-homes/statuses`);
    expect(unauthBypass.status).toBe(401);
    const unauthBypassWs = await rejectedWsStatus(
      `ws://127.0.0.1:${bypassMain.port}/api/local-homes/h-any/events`,
    );
    expect(unauthBypassWs.status).toBe(401);
  }, 30_000);

  it('streams child-home media-preview capabilities without Bearer headers on loopback while blocking non-loopback, web, peer, and non-media paths', async () => {
    const root = await makeTempDir('kiki-local-homes-media-');
    const mainDir = join(root, 'main');
    const childDir = join(root, 'child-media');
    const workspaceDir = join(root, 'workspace');
    await mkdir(mainDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    const sampleMp4 = join(workspaceDir, 'clip.mp4');
    const mp4Bytes = Buffer.from('0123456789abcdef-child-media-payload', 'utf8');
    await writeFile(sampleMp4, mp4Bytes);

    const main = await boot(mainDir);
    const childMeta = await registerChildSpace(main, childDir, 'MediaChild');
    const child = await boot(childDir);

    const createSessionRes = await ownerFetch(child, '/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: workspaceDir }),
    });
    expect(createSessionRes.status).toBe(200);

    const mintRes = await ownerFetch(main, `/api/local-homes/${encodeURIComponent(childMeta.id)}/fs:media-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: sampleMp4 }),
    });
    expect(mintRes.status).toBe(200);
    const minted = ((await mintRes.json()) as { data: { preview_id: string; url: string; mime: string; size: number } }).data;
    expect(minted.url.endsWith(`/media-preview/${minted.preview_id}`)).toBe(true);
    expect(minted.mime).toBe('video/mp4');
    expect(minted.size).toBe(mp4Bytes.byteLength);

    const proxyPath = `/local-homes/${encodeURIComponent(childMeta.id)}/media-preview/${minted.preview_id}`;
    const apiMediaUrl = `${baseUrl(main)}/api/local-homes/${encodeURIComponent(childMeta.id)}/media-preview/${minted.preview_id}`;

    const rangeRes = await fetch(`${baseUrl(main)}${proxyPath}`, {
      headers: { range: 'bytes=0-15' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-15/${mp4Bytes.byteLength}`);
    expect(Buffer.from(await rangeRes.arrayBuffer()).toString('utf8')).toBe('0123456789abcdef');

    const fullApiRes = await fetch(apiMediaUrl);
    expect(fullApiRes.status).toBe(200);
    expect(Buffer.from(await fullApiRes.arrayBuffer()).equals(mp4Bytes)).toBe(true);

    const headApiRes = await fetch(apiMediaUrl, { method: 'HEAD' });
    expect(headApiRes.status).toBe(200);
    expect(headApiRes.headers.get('content-length')).toBe(String(mp4Bytes.byteLength));

    const rangeApiRes = await fetch(apiMediaUrl, { headers: { range: 'bytes=4-11' } });
    expect(rangeApiRes.status).toBe(206);
    expect(Buffer.from(await rangeApiRes.arrayBuffer()).toString('utf8')).toBe('456789ab');

    const postNoAuth = await fetch(apiMediaUrl, { method: 'POST' });
    expect(postNoAuth.status).toBe(401);

    const badIdRes = await fetch(`${baseUrl(main)}/local-homes/${encodeURIComponent(childMeta.id)}/media-preview/not-a-hex-id`);
    expect(badIdRes.status).toBe(404);

    const badIdNoAuth = await fetch(`${baseUrl(main)}/api/local-homes/${encodeURIComponent(childMeta.id)}/media-preview/not-64-hex`);
    expect(badIdNoAuth.status).toBe(401);

    const nonMediaPathRes = await fetch(`${baseUrl(main)}/local-homes/${encodeURIComponent(childMeta.id)}/meta`);
    expect(nonMediaPathRes.status).toBe(404);

    const metaNoAuth = await fetch(`${baseUrl(main)}/api/local-homes/${encodeURIComponent(childMeta.id)}/meta`);
    expect(metaNoAuth.status).toBe(401);

    const forgedHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: main.port,
          path: proxyPath,
          method: 'GET',
          headers: { host: 'evil.example.test' },
        },
        (res) => {
          res.resume();
          res.on('end', () => { resolve(res.statusCode ?? 0); });
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(forgedHostStatus).toBe(403);

    const webEnableRes = await ownerFetch(main, '/api/web-access', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'temporary', host: '127.0.0.1', port: 0, insecureNoTls: true }),
    });
    expect(webEnableRes.status).toBe(200);
    const webStatus = ((await webEnableRes.json()) as { data: { url: string | null } }).data;
    const webRes = await fetch(`${webStatus.url}${proxyPath}`);
    expect(webRes.status).toBe(403);

    const revokeRes = await ownerFetch(
      main,
      `/api/local-homes/${encodeURIComponent(childMeta.id)}/fs:media-preview/${encodeURIComponent(minted.preview_id)}`,
      { method: 'DELETE' },
    );
    expect(revokeRes.status).toBe(200);

    const afterRevokeRes = await fetch(`${baseUrl(main)}${proxyPath}`);
    expect(afterRevokeRes.status).toBe(404);

    const afterRevokeApiRes = await fetch(apiMediaUrl);
    expect(afterRevokeApiRes.status).toBe(404);
  }, 30_000);

  it('isolates an unregistered child space from probing or brokering into main or registered siblings', async () => {
    const root = await makeTempDir('kiki-local-homes-isolated-');
    const mainDir = join(root, 'main');
    const siblingDir = join(root, 'sibling');
    const isolatedDir = join(root, 'isolated-ctf');
    await mkdir(mainDir, { recursive: true });
    await mkdir(isolatedDir, { recursive: true });

    const main = await boot(mainDir);
    const siblingMeta = await registerChildSpace(main, siblingDir, 'Sibling');
    await boot(siblingDir);

    await writeFile(
      join(isolatedDir, 'home.toml'),
      `schema = 1\nid = "h-ctf"\nname = "CTF"\nbase = ${JSON.stringify(mainDir)}\n`,
      'utf8',
    );
    const isolated = await boot(isolatedDir);

    const statusesRes = await ownerFetch(isolated, '/api/local-homes/statuses');
    expect(statusesRes.status).toBe(200);
    expect(await statusesRes.json()).toMatchObject({ code: 0, data: { items: [] } });

    const mainProxyRes = await ownerFetch(isolated, '/api/local-homes/main/meta');
    expect(mainProxyRes.status).toBe(404);

    const siblingProxyRes = await ownerFetch(isolated, `/api/local-homes/${encodeURIComponent(siblingMeta.id)}/meta`);
    expect(siblingProxyRes.status).toBe(404);

    const selfProxyRes = await ownerFetch(isolated, '/api/local-homes/h-ctf/meta');
    expect(selfProxyRes.status).toBe(400);
    expect(await selfProxyRes.json()).toMatchObject({ msg: 'same_home_direct' });

    const desktopSpacesRes = await ownerFetch(isolated, '/api/desktop/spaces');
    expect(desktopSpacesRes.status).toBe(200);
    const desktopSpaces = (await desktopSpacesRes.json()) as {
      code: number;
      data: {
        spaces: Array<{ home_id: string; name: string; registered: boolean; running: boolean }>;
        statuses: Array<{ home_id: string; state: string }>;
      };
    };
    expect(desktopSpaces.code).toBe(0);
    expect(desktopSpaces.data.spaces).toHaveLength(1);
    expect(desktopSpaces.data.spaces[0]).toMatchObject({
      home_id: 'h-ctf',
      name: 'CTF',
      registered: false,
      running: true,
    });
    expect(desktopSpaces.data.statuses).toHaveLength(1);
    expect(desktopSpaces.data.statuses[0]).toMatchObject({ home_id: 'h-ctf', state: 'active' });
  }, 30_000);
});
