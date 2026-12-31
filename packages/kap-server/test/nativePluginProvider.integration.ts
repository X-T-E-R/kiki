import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  ensureMainAgent, getLiveSessionById, IAgentLoopService, IAgentPromptService, IAuthSummaryService,
  IConfigService, ILogService, IModelCatalog, IPluginLlmDirectoryService, IPluginService,
} from '@kiki/agent-core-v2';
import { toErrorPayload } from '@kiki/agent-core-v2/_base/errors/serialize';
import { createToolMessage, createUserMessage, type Message } from '@kiki/agent-core-v2/kosong/contract/message';
import type { ModelRequester } from '@kiki/agent-core-v2/kosong/model/modelRequester';
import { requestIdentityFetchForAuth } from '@kiki/agent-core-v2/kosong/provider/bases/request-auth';
import { encodeLlmBinding, modelEntitySchema, nativeModelProtocolSchema, providerQuotaSnapshotSchema } from '@kiki/protocol';
import { startServer, type RunningServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authedFetch } from './helpers/auth';
import { failureFrame, frames, models, routes } from './fixtures/nativeFrames';

const plugin = 'relay-fixture';
const secret = 'fixture-only-gateway-key';
const panelPath = `/api/plugins/${plugin}/panels/settings/bridge`;
const quotaPath = '/api/usage/provider-quotas';
const source_id = `plugin-quota:${plugin}/balance/pool`;
const meter = { id: 'count', label: 'Remaining', unit: 'count', remaining: 42, limit: null, used: null, status: 'ready' };

async function install(server: RunningServer, home: string) {
  const source = join(home, 'fixture');
  await mkdir(source);
  await copyFile(join(import.meta.dirname, 'fixtures/native-provider.mjs'), join(source, 'entry.mjs'));
  await writeFile(join(source, 'settings.html'), '<!doctype html><title>Relay</title>');
  const script = `const fs = require('node:fs');const child = require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},10000)']);fs.appendFileSync(${JSON.stringify(join(home, 'started'))},child.pid+'\\n');setInterval(()=>{},10000)`;
  await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({ name: plugin, version: '1.0.0', 'x-kiki': {
    engines: { kiki: '^0.4.5' }, entry: './entry.mjs', permissions: { secrets: true, uiPanel: true, exec: [process.execPath] },
    panels: [{ schemaVersion: 1, id: 'settings', slot: 'settings', label: 'Settings', path: './settings.html' }],
    settings: { schemaVersion: 1, schema: { type: 'object', properties: { connection: { type: 'string', secret: true } } } },
    managedProcesses: [{ id: 'serve', command: process.execPath, args: ['-e', script] }],
    llmProviders: [{ schemaVersion: 2, id: 'relay', bindingSetting: 'connection', defaultModels: [], panelId: 'settings', label: 'Relay' }],
    providerQuotaSources: [{ schemaVersion: 1, id: 'balance', providerId: 'relay', label: 'Balance' }],
  } }));
  const plugins = server.core.accessor.get(IPluginService);
  const plan = await plugins.previewPlugin({ source });
  await plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true, defaultEnabled: true });
}

async function collect(requester: ModelRequester, messages: Message[], agentId = 'main', signal?: AbortSignal) {
  const events = [];
  for await (const event of requester.request({
    systemPrompt: 'Check one record.', messages,
    tools: [{ name: 'lookup', description: 'Look up a record', parameters: { type: 'object', properties: { id: { type: 'string' } } } }],
  }, signal, { thinkingEffort: 'high', headers: { Authorization: 'Bearer not-allowed', 'x-api-key': 'not-allowed' },
    attribution: { logicalRequestId: crypto.randomUUID(), purpose: 'test', sessionId: 's-one', agentId, waitBudget: { waitedMs: 0 } } })) events.push(event);
  return events;
}

async function rejectedRequest(requester: ModelRequester) {
  const failure = await collect(requester, [user]).then(() => { throw new Error('Expected gateway failure'); }, (error: Error) => error);
  const payload = toErrorPayload(failure);
  expectRedacted(`${failure.message}\n${failure.stack}\n${JSON.stringify(failure)}\n${JSON.stringify(payload)}`);
  return payload;
}

async function request(requester: ModelRequester, messages: Message[], agentId = 'main') {
  const events = await collect(requester, messages, agentId);
  expect(events.filter((event) => event.type === 'usage')).toMatchObject([{ usage: { output: 7, inputCacheRead: 3 } }]);
  const finish = events.find((event) => event.type === 'finish');
  if (!finish) throw new Error('No model completion');
  return finish.message;
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
}

const selected = 'relay/primary/openai_responses';
const user = createUserMessage('Get x');

async function fixture(debugEndpoints = false) {
  vi.stubEnv('KIKI_WINDOWS_PROCESS_HELPER', undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const home = await mkdtemp(join(tmpdir(), 'native-relay-'));
  const posts: { path: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
  const discovery: IncomingHttpHeaders[] = [];
  const receivedAtB: IncomingHttpHeaders[] = [];
  const state: {
    failure: number | 'sse'; coldGate?: Promise<void>; closeStream?: () => void; finish?: boolean;
    catalogOverride?: Record<string, unknown>; quota: unknown; quotaReads: number;
  } = { failure: 0, quota: { ok: true, meters: [meter] }, quotaReads: 0 };
  const gateway = createServer((req, res) => {
    if (req.url === '/proxy/identity') { res.end('relay'); return; }
    if (req.url === '/proxy/catalog') {
      discovery.push(req.headers);
      void Promise.resolve(state.coldGate).then(() => res.end(JSON.stringify({ models, sessionHeader: 'X-Relay-Session', ...state.catalogOverride })));
      return;
    }
    if (req.url === '/proxy/quota') { state.quotaReads++; res.end(JSON.stringify(state.quota)); return; }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (text: string) => { raw += text; });
    req.on('end', () => {
      const path = req.url!;
      posts.push({ path, headers: req.headers, body: JSON.parse(raw) });
      const { failure } = state;
      if (failure === 400 && path === `${routes.anthropic}?beta=true`) {
        res.writeHead(400, { 'content-type': 'application/json', 'request-id': 'control-req-001', 'x-request-id': secret, 'x-trace-id': 'control-trace-001' })
          .end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `Rejected ${secret}` } }));
        return;
      }
      const protocol = path.startsWith('/proxy/v1beta/') ? 'google-genai' : nativeModelProtocolSchema.options.find((key) => routes[key] === path);
      if (!protocol) { res.writeHead(404).end(); return; }
      if (failure === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(failureFrame(protocol, secret));
        return;
      }
      if (failure >= 400) {
        res.writeHead(failure, { 'content-type': 'application/json', 'retry-after': '1', 'x-request-id': secret }).end(JSON.stringify({ error: { message: `Rejected ${secret}`, code: failure } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (failure === 1) { res.end('data: {"id":"stream"}\n\n'); return; }
      if (failure === 2) { res.once('close', () => state.closeStream?.()); res.write(': open\n\n'); return; }
      res.end(frames(protocol, state.finish || raw.includes('value-42')));
    });
  });
  const other = createServer((req, res) => {
    if (req.url === '/proxy/identity') { res.end('relay'); return; }
    receivedAtB.push(req.headers);
    res.writeHead(403).end();
  });
  const listen = async (server: typeof gateway) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    return `http://127.0.0.1:${address.port}/proxy`;
  };
  const baseUrl = await listen(gateway);
  const secondUrl = await listen(other);
  let server: RunningServer | undefined;
  const close = async () => { await server?.close(); server = undefined; };
  onTestFinished(async () => {
    await close();
    for (const listener of [gateway, other]) {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const boot = async () => {
    server = await startServer({ homeDir: home, host: '127.0.0.1', port: 0, hostIdentity: TEST_HOST_IDENTITY, logLevel: 'silent', debugEndpoints });
    return server;
  };
  const rpc = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const result = await authedFetch(server!, `http://127.0.0.1:${server!.port}`, path, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await result.text();
    expect(text).not.toContain(secret);
    return JSON.parse(text) as { code: number; msg: string; data: unknown };
  };
  const api = async (path: string, body?: unknown, method?: string) => {
    const result = await rpc(path, body, method);
    expect(result.code, result.msg).toBe(0);
    return result.data;
  };
  const panel = (action: string, args: unknown = {}) => api(panelPath, { method: 'plugin.call', action, args });
  const bind = (value: string | null) => panel('bind', { value });
  const connect = (key = secret, revision = 'one') => api(panelPath, { method: 'plugin.settings.patch', values: {
    connection: encodeLlmBinding({ baseUrl, auth: 'key', key, revision }),
  } });
  const getSource = async (refresh = false) => providerQuotaSnapshotSchema.parse(await api(refresh ? `${quotaPath}/refresh` : quotaPath, refresh ? { source_id } : undefined)).sources.find((item) => item.id === source_id);
  const first = await boot();
  await install(first, home);
  return { state, first, home, posts, discovery, receivedAtB, baseUrl, secondUrl, rpc, api, panel, bind, connect, getSource, boot, close };
}

it('binds a native mixed gateway through the panel, restores the default and revokes pinned model, quota and process handles', async () => {
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY']) vi.stubEnv(name, 'forbidden-env');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { state, home, posts, discovery, receivedAtB, baseUrl, secondUrl, rpc, api, panel, bind, getSource, boot, close } = await fixture();
  const external = spawn(process.execPath, ['-e', 'setInterval(()=>{},10000)'], { windowsHide: true });
  await once(external, 'spawn');
  const processAction = (operation: string) => panel('process', { id: 'serve', operation });
  const childPids = async () => (await readFile(join(home, 'started'), 'utf8')).trim().split('\n').map(Number);
  const start = async (count: number) => {
    const [one, two] = await Promise.all([processAction('start'), processAction('start')]);
    expect(one).toMatchObject({ result: { running: true, pid: expect.any(Number) } });
    expect(two).toEqual(one);
    expect(await processAction('status')).toEqual(one);
    await vi.waitFor(async () => expect(await childPids()).toHaveLength(count), { timeout: 5000 });
    const root = (one as { result: { pid: number } }).result.pid;
    const child = (await childPids())[count - 1]!;
    expect([alive(root), alive(child)]).toEqual([true, true]);
    return () => expect([alive(root), alive(child), alive(external.pid!)]).toEqual([false, false, true]);
  };
  try {
    expect(await api('/api/models')).not.toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ provider_id: 'relay' })]) });
    expect(await getSource()).toBeUndefined();
    expect(discovery).toHaveLength(0);
    const binding = encodeLlmBinding({ baseUrl: `${baseUrl}/v1/`, auth: 'key', key: secret, revision: 'one' });
    await api(`/api/plugins/${plugin}/settings`, { values: { connection: binding } });
    expect(discovery).toHaveLength(1);
    expect(discovery[0]?.authorization).toBe(`Bearer ${secret}`);
    expect(await api(`/api/plugins/${plugin}/settings`)).toMatchObject({ secretsConfigured: ['connection'], values: {} });
    expect((await rpc(panelPath, { method: 'plugin.call', action: 'leak', args: {} })).code).not.toBe(0);
    const listing = await api('/api/models');
    for (const { id, protocol, wireModel } of models) {
      const expected = { id, protocol_source: 'plugin', effective_protocol: protocol, remote_id: wireModel };
      expect(listing).toMatchObject({ items: expect.arrayContaining([expect.objectContaining(expected)]) });
      expect(modelEntitySchema.parse(await api(`/api/models/${encodeURIComponent(id)}`))).toMatchObject({ ...expected, revision: 'plugin-readonly' });
    }
    expect((await rpc(`/api/models/${encodeURIComponent(selected)}`, { display_name: 'Attempt' }, 'PATCH')).code).not.toBe(0);
    expect(await api(`/api/models/${encodeURIComponent(selected)}:set_default`, {})).toMatchObject({ default_model: selected, model: { effective_protocol: 'openai_responses' } });
    expect(await readFile(join(home, 'config.toml'), 'utf8')).not.toContain(secret);
    expect(discovery).toHaveLength(1);
    await close();
    let release!: () => void;
    state.coldGate = new Promise<void>((resolve) => { release = resolve; });
    const cold = await boot();
    const logger = cold.core.accessor.get(ILogService);
    const logs = [vi.spyOn(logger, 'info'), vi.spyOn(logger, 'warn'), vi.spyOn(logger, 'error')];
    const auth = cold.core.accessor.get(IAuthSummaryService);
    const restored = auth.ensureReady();
    await vi.waitFor(() => expect(discovery).toHaveLength(2), { timeout: 5000 });
    expect(await api('/api/models')).toMatchObject({ items: [] });
    expect(cold.core.accessor.get(IPluginLlmDirectoryService).getProvider('relay')?.readiness).toBe('initializing');
    release();
    await restored;
    const catalog = cold.core.accessor.get(IModelCatalog);
    expect(discovery).toHaveLength(2);
    await expect(cold.core.accessor.get(IAuthSummaryService).ensureReady('relay/primary/missing')).rejects.toThrow();
    expect(() => catalog.getConnectionRequester('relay', 'unknown', 1000)).toThrow(/Unknown model/);
    expect(catalog.getConnectionRequester('relay', 'team/chat', 1000).model.protocol).toBe('openai');
    const configuration = cold.core.accessor.get(IConfigService);
    await configuration.replace('models', {
      existing: { model: 'existing', protocol: 'openai', baseUrl: 'https://example.test/v1', maxContextSize: 8192, aliases: ['relay/primary/openai'] },
    });
    expect(catalog.get('relay/primary/openai').id).toBe('existing');
    expect(cold.core.accessor.get(IPluginLlmDirectoryService).getProvider('relay')?.statusText).toContain('Model conflict: relay/primary/openai');
    expect((await catalog.listModels()).some((item) => item.id === 'relay/primary/openai')).toBe(false);
    await configuration.replace('models', {});
    expect(catalog.get('relay/primary/openai').protocolSource).toBe('plugin');
    expect(discovery).toHaveLength(2);
    const pinned = catalog.getRequester(selected);
    for (const protocol of nativeModelProtocolSchema.options) {
      const requester = catalog.getRequester(`relay/primary/${protocol}`);
      expect(requester.model.protocol).toBe(protocol);
      expect(JSON.stringify(requester.model)).not.toContain(secret);
      const calls = posts.length;
      const result = await request(requester, [user]);
      expect(result.toolCalls).toMatchObject([{ name: 'lookup' }]);
      const reply = await request(requester, [user, result, createToolMessage(result.toolCalls![0]!.id, 'value-42')]);
      expect(JSON.stringify(reply.content)).toContain('done');
      const pair = posts.slice(calls);
      expect(pair.map((item) => item.path)).toEqual([routes[protocol], routes[protocol]]);
      for (const { headers } of pair) {
        expect(headers['x-relay-session']).toBe('s-one');
        expect(JSON.stringify(headers)).not.toMatch(/forbidden-env|not-allowed/);
        expect(headers[protocol === 'anthropic' ? 'x-api-key' : protocol === 'google-genai' ? 'x-goog-api-key' : 'authorization']).toBe(protocol.startsWith('openai') ? `Bearer ${secret}` : secret);
      }
      const [a, b] = pair.map((item) => item.body);
      if (protocol === 'anthropic') {
        expect(a).toMatchObject({ thinking: expect.any(Object), system: [expect.objectContaining({ cache_control: { type: 'ephemeral' } })] });
        expect(b).toMatchObject({ messages: [expect.anything(), { content: [expect.objectContaining({ signature: 'sig-a' }), expect.anything()] }, { content: [expect.objectContaining({ type: 'tool_result', tool_use_id: 'call_a' })] }] });
      } else if (protocol === 'openai_responses') {
        expect(a).toMatchObject({ reasoning: { effort: 'high' }, include: ['reasoning.encrypted_content'], prompt_cache_key: expect.any(String) });
        expect(b).toMatchObject({ input: expect.arrayContaining([expect.objectContaining({ type: 'function_call_output', call_id: 'call_a' })]) });
      } else if (protocol === 'google-genai') {
        expect(a).toMatchObject({ generationConfig: { thinkingConfig: { thinkingBudget: 32000 } } });
        expect(b).toMatchObject({ contents: [expect.anything(), { parts: expect.arrayContaining([expect.objectContaining({ thoughtSignature: 'sig-g' })]) }, { parts: [{ functionResponse: { name: 'lookup' } }] }] });
      } else {
        expect(a).toMatchObject({ tools: [{ function: { name: 'lookup' } }], stream_options: { include_usage: true } });
        expect(b).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: 'call_a' })]) });
      }
    }
    await request(pinned, [user], 'child');
    expect(posts.at(-1)?.headers['x-relay-session']).toBe('s-one:child');
    for (state.failure of [400, 404, 429]) {
      for (const protocol of nativeModelProtocolSchema.options) {
        const n = posts.length;
        const payload = await rejectedRequest(catalog.getRequester(`relay/primary/${protocol}`));
        expect(payload.details).toMatchObject({ statusCode: state.failure });
        expect(posts.slice(n).map((post) => post.path)).toEqual([routes[protocol]]);
      }
    }
    state.failure = 1;
    const n = posts.length;
    await expect(collect(pinned, [user])).rejects.toThrow();
    expect(posts).toHaveLength(n + 1);
    state.failure = 0;
    expect((await getSource(true))?.meters).toMatchObject([{ remaining: 42 }]);
    expect(state.quotaReads).toBe(1);
    const failed = encodeLlmBinding({ baseUrl: secondUrl, auth: 'key', key: 'new-fixture-key', revision: 'two' });
    await expect(bind(failed)).rejects.toThrow();
    expect(receivedAtB.map((headers) => headers.authorization)).toEqual(['Bearer new-fixture-key']);
    await request(pinned, [user]);
    expect(posts.at(-1)?.headers.authorization).toBe(`Bearer ${secret}`);
    state.catalogOverride = { targetUrl: secondUrl };
    await expect(bind(binding)).rejects.toThrow();
    state.catalogOverride = { sessionHeader: 'Authorization' };
    await expect(bind(binding)).rejects.toThrow();
    state.catalogOverride = {};
    expect(receivedAtB).toHaveLength(1);
    await bind(encodeLlmBinding({ auth: 'anonymous', revision: 'three', baseUrl }));
    await expect(collect(pinned, [user])).rejects.toThrow();
    for (const { id } of models) {
      await request(catalog.getRequester(id), [user]);
      const headers = posts.at(-1)!.headers;
      expect([headers.authorization, headers['x-api-key'], headers['x-goog-api-key']]).toEqual([undefined, undefined, undefined]);
    }
    state.quota = { ok: false, reason: 'unsupported', partialMeters: [meter] };
    expect(await getSource(true)).toMatchObject({ status: 'unsupported', supported: false, reason: 'unsupported', meters: [] });
    await bind(encodeLlmBinding({ auth: 'attribution', key: 'relay-client', revision: 'four', baseUrl }));
    await request(catalog.getRequester(selected), [user]);
    expect(posts.at(-1)?.headers.authorization).toBe('Bearer relay-client');
    expect((await rpc(panelPath, { method: 'plugin.call', action: 'process', args: { operation: 'start', id: 'serve', command: 'other' } })).code).not.toBe(0);
    const stopped = await start(1);
    expect(await processAction('stop')).toEqual({ result: { running: false } });
    stopped();
    const disconnected = await start(2);
    await bind(null);
    disconnected();
    expect(await getSource()).toBeUndefined();
    expect(() => catalog.getRequester(selected)).toThrow();
    await bind(binding);
    const disabled = await start(3);
    const beforeRefresh = catalog.getRequester(selected);
    state.catalogOverride = { models: models.filter((model) => model.id !== selected) };
    await panel('refresh');
    await vi.waitFor(() => expect(() => catalog.getRequester(selected)).toThrow());
    await expect(collect(beforeRefresh, [user])).rejects.toThrow(/rebind/);
    state.catalogOverride = {};
    await panel('refresh');
    await vi.waitFor(() => expect(catalog.getRequester(selected).model.name).toBe('team/gpt-5'));
    const latest = catalog.getRequester(selected);
    state.failure = 2;
    const closed = new Promise<void>((resolve) => { state.closeStream = resolve; });
    const inFlight = expect(collect(latest, [user])).rejects.toThrow();
    const pendingCount = posts.length;
    await vi.waitFor(() => expect(posts.length).toBe(pendingCount + 1));
    const plugins = cold.core.accessor.get(IPluginService);
    await plugins.setPluginEnabled({ id: plugin, enabled: false });
    await Promise.all([inFlight, closed]);
    disabled();
    await expect(collect(latest, [user])).rejects.toThrow();
    expect(posts.length).toBe(pendingCount + 1);
    await plugins.setPluginEnabled({ id: plugin, enabled: true });
    const shutdown = await start(4);
    await cold.core.accessor.get(IConfigService).replace('providers', { relay: { type: 'openai', apiKey: 'other-config-key', baseUrl: 'https://example.test/v1' } });
    await vi.waitFor(() => expect(cold.core.accessor.get(IPluginLlmDirectoryService).getProvider('relay')).toBeUndefined());
    expect(await getSource()).toBeUndefined();
    expect((await catalog.listModels()).some((item) => item.id === selected)).toBe(false);
    expect(logs.some((log) => log.mock.calls.length > 0)).toBe(true);
    for (const log of logs) {
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
      log.mockRestore();
    }
    await close();
    shutdown();
  } finally {
    if (external.exitCode === null) { external.kill(); await once(external, 'exit'); }
  }
}, 90_000);

async function startRelay(baseUrl: string, port = 0) {
  const child = spawn(process.execPath, [join(import.meta.dirname, 'fixtures/native-relay.mjs'), baseUrl, String(port)], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
  };
  onTestFinished(stop);
  const [bound] = await once(child, 'message');
  return { port: Number(bound), pid: child.pid, stop };
}

it('consumes a panel handoff once, never for another OS listener', async () => {
  const { first, state, baseUrl, bind, discovery, panel } = await fixture();
  const relay = await startRelay(baseUrl);
  await bind(encodeLlmBinding({ baseUrl: `http://127.0.0.1:${relay.port}/proxy`, auth: 'key', key: secret, revision: 'one' }));
  const directory = first.core.accessor.get(IPluginLlmDirectoryService);
  const before = directory.getProvider('relay');
  await panel('prepare');
  await vi.waitFor(() => expect(directory.getProvider('relay')).not.toBe(before));
  expect(discovery).toHaveLength(2);
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gate = createServer((_req, res) => { ready.resolve(); void release.promise.then(() => res.end()); });
  gate.listen(0, '127.0.0.1');
  await once(gate, 'listening');
  const address = gate.address();
  if (!address || typeof address === 'string') throw new Error('No gate port');
  const refresh = panel('prepare', { gate: `http://127.0.0.1:${address.port}` });
  try {
    await ready.promise;
    await relay.stop();
    state.catalogOverride = { models: [{ ...models[0], wireModel: 'replacement' }] };
    await startRelay(baseUrl, relay.port);
  } finally {
    release.resolve();
    await refresh;
    gate.close();
  }
  await vi.waitFor(() => expect(directory.getProvider('relay')?.models).toMatchObject([{ wireModel: 'replacement' }]), { timeout: 5000 });
  expect(discovery).toHaveLength(4);
}, 30_000);

it('recovers an offline local binding on the first cold session prompt without reviving an unbound provider', async () => {
  const { first, state, baseUrl, bind, discovery, posts, api, rpc, close, boot } = await fixture();
  state.finish = true;
  const relay = await startRelay(baseUrl);
  await bind(encodeLlmBinding({ baseUrl: `http://127.0.0.1:${relay.port}/proxy`, auth: 'key', key: secret, revision: 'one' }));
  const { id } = await openTurn(first, api, selected);
  const route = `/api/sessions/${id}/prompts`;
  const send = async (server: RunningServer, text: string) => {
    const { prompt_id } = await api(route, { content: [{ type: 'text', text }] }) as { prompt_id: string };
    const main = await ensureMainAgent(getLiveSessionById(server.core.accessor, id)!);
    await main.accessor.get(IAgentLoopService).settled();
    await vi.waitFor(() => expect(main.accessor.get(IAgentPromptService).lookup(prompt_id)?.terminal?.state).toBe('completed'));
  };
  await send(first, 'initial');
  await close();
  await relay.stop();
  const cold = await boot();
  const directory = cold.core.accessor.get(IPluginLlmDirectoryService);
  await vi.waitFor(() => expect(directory.getProvider('relay')).toMatchObject({ readiness: 'degraded', models: [] }));
  await startRelay(baseUrl, relay.port);
  expect(await api('/api/models')).toMatchObject({ items: [] });
  expect(discovery).toHaveLength(1);
  await send(cold, 'recovered');
  expect(posts).toHaveLength(2);
  expect(JSON.stringify(posts[1]?.body)).toContain('recovered');
  await bind(null);
  expect((await rpc(route, { content: [{ type: 'text', text: 'withdrawn' }] })).code).not.toBe(0);
  expect(directory.getProvider('relay')).toBeUndefined();
  expect(discovery).toHaveLength(2);
  expect(posts).toHaveLength(2);
}, 45_000);

it('refuses a recycled HTTP port and revalidates only the restarted native provider on the next request', async () => {
  const { first, state, baseUrl, bind, discovery, posts, api } = await fixture();
  const original = await startRelay(baseUrl);
  const url = `http://127.0.0.1:${original.port}/proxy`;
  await bind(encodeLlmBinding({ baseUrl: url, auth: 'key', key: secret, revision: 'one' }));
  const catalog = first.core.accessor.get(IModelCatalog);
  const pinned = catalog.getRequester(selected);
  const listener = first.core.accessor.get(IPluginLlmDirectoryService).getProvider('relay')!.listener;
  const dispatch = requestIdentityFetchForAuth({ apiKey: secret, gateway: {
    baseUrl: url, auth: 'key', revision: 'one', protocol: 'openai_responses', sessionHeader: 'X-Relay-Session', session: 's-one', listener,
  } });
  await request(pinned, [user]);
  expect(posts).toMatchObject([{ headers: { authorization: `Bearer ${secret}`, 'x-relay-session': 's-one' } }]);
  await original.stop();
  await expect(request(pinned, [user])).rejects.toMatchObject({ code: 'config.invalid' });
  const received: { path: string; auth?: string; session?: string | string[]; body: string }[] = [];
  const trap = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => {
      received.push({ path: req.url!, auth: req.headers.authorization, session: req.headers['x-relay-session'], body });
      res.writeHead(400).end('ordinary');
    });
  });
  let connections = 0;
  trap.on('connection', () => { connections++; });
  trap.listen(original.port, '127.0.0.1');
  await once(trap, 'listening');
  try {
    await expect(dispatch(`${url}/v1/responses`, { method: 'POST', body: 'sensitive prompt' })).rejects.toThrow();
    expect(connections).toBe(1);
    expect(received).toHaveLength(0);
    await expect(request(pinned, [user])).rejects.toThrow();
    expect(received).toEqual([{ path: '/proxy/identity', auth: undefined, session: undefined, body: '' }]);
  } finally {
    trap.closeAllConnections();
    await new Promise<void>((resolve) => trap.close(() => resolve()));
  }
  const restarted = await startRelay(baseUrl, original.port);
  expect(restarted.pid).not.toBe(original.pid);
  const gate = Promise.withResolvers<void>();
  state.coldGate = gate.promise;
  const next = request(pinned, [user]);
  try {
    await vi.waitFor(() => expect(discovery).toHaveLength(2), { timeout: 5000 });
    await first.core.accessor.get(IConfigService).replace('providers', { direct: { type: 'openai', baseUrl: 'https://example.test/v1', apiKey: 'direct-only' } });
    expect(await api('/api/providers/direct')).toMatchObject({ id: 'direct' });
    expect(posts).toHaveLength(1);
  } finally { gate.resolve(); }
  await next;
  expect(posts).toHaveLength(2);
  expect(posts[1]?.headers).toMatchObject({ authorization: `Bearer ${secret}`, 'x-relay-session': 's-one' });
}, 30_000);

function expectRedacted(text: string) {
  expect(text).toContain('Rejected');
  expectNoSecret(text);
}

function expectNoSecret(text: string) {
  expect(text).not.toContain(secret);
  expect(text).not.toContain(Buffer.from(secret).toString('base64'));
}

it('preserves provider error classes while sanitizing stream errors before retry, logs, wire and session events', async () => {
  const { state, first, posts, api, connect, close, home } = await fixture();
  await connect();
  state.failure = 'sse';
  for (const protocol of nativeModelProtocolSchema.options) {
    const requester = first.core.accessor.get(IModelCatalog).getRequester(`relay/primary/${protocol}`);
    const before = posts.length;
    const payload = await rejectedRequest(requester);
    expect(posts.slice(before).map((post) => post.path)).toEqual([routes[protocol]]);
    expect(payload.code).toBe(protocol.startsWith('openai') ? 'provider.api_error' : 'provider.auth_error');
  }
  const { id, main } = await openTurn(first, api, selected);
  const start = posts.length;
  await expectFailedPrompt(api, id, main);
  expect(posts.length - start).toBeGreaterThan(1);
  for (const post of posts.slice(start)) {
    expect(post.path).toBe(routes.openai_responses);
    expect(post.headers['x-relay-session']).toBe(id);
  }
  await close();
  await expectRedactedLogs(home, id, true);
}, 90_000);

it('redacts echoed gateway credentials before persisting Anthropic HTTP 400 diagnostics', async () => {
  const { state, first, posts, api, connect, close, home } = await fixture(true);
  await connect();
  state.failure = 400;
  const modelId = 'relay/primary/anthropic';
  const { model } = first.core.accessor.get(IModelCatalog).getRequester(modelId);
  const { id, main } = await openTurn(first, api, modelId);
  const route = `/api/debug/session/${id}/agent/main/agentLLMRequesterService/`;
  const lease = await api(`${route}armAnthropicResponseCapture`, {
    sessionId: id, agentId: 'main', providerId: model.providerName, model: model.name,
    thinkingEffort: 'high', expiresAt: Date.now() + 180_000, maxResponses: 1,
  }) as { enabled: boolean; key: string };
  expect(lease.enabled).toBe(true);
  expect(lease.key).toMatch(/^anthropic-response-.+\.jsonl$/);
  await expectFailedPrompt(api, id, main);
  expect(posts).toMatchObject([{ path: `${routes.anthropic}?beta=true`, headers: { 'x-relay-session': id, 'x-api-key': secret } }]);
  expect(await api(`${route}anthropicResponseCaptureStatus`)).toMatchObject({
    key: lease.key, responses: 1, completed: 1, flushed: true, storageFailed: false,
  });
  await close();
  const files = await expectRedactedLogs(home, id, false);
  const captures = files.filter((path) => path.endsWith(lease.key));
  expect(captures).toHaveLength(1);
  const text = await readFile(join(home, captures[0]!), 'utf8');
  const starts = text.trim().split('\n').map((line) => JSON.parse(line)).filter((row) => row.type === 'response.start');
  expect(starts).toMatchObject([{ status: 400, requestId: 'control-req-001', traceId: 'control-trace-001' }]);
  expectNoSecret(text);
}, 90_000);

type Api = Awaited<ReturnType<typeof fixture>>['api'];

async function openTurn(first: RunningServer, api: Api, modelId: string) {
  await api(`/api/models/${encodeURIComponent(modelId)}:set_default`, {});
  const { id } = await api('/api/sessions', {}) as { id: string };
  const main = await ensureMainAgent(getLiveSessionById(first.core.accessor, id)!);
  return { id, main };
}

async function expectFailedPrompt(api: Api, id: string, main: Awaited<ReturnType<typeof ensureMainAgent>>) {
  const { prompt_id } = await api(`/api/sessions/${id}/prompts`, { content: [{ type: 'text', text: 'check' }] }) as { prompt_id: string };
  await main.accessor.get(IAgentLoopService).settled();
  const prompts = main.accessor.get(IAgentPromptService);
  await vi.waitFor(() => expect(prompts.lookup(prompt_id)?.phase).toBe('terminal'), { timeout: 10_000 });
  const terminal = prompts.lookup(prompt_id)?.terminal;
  expect(terminal?.state).toBe('failed');
  expectRedacted(JSON.stringify(terminal));
}

async function expectRedactedLogs(home: string, id: string, retry: boolean) {
  const files = await readdir(home, { recursive: true });
  for (const file of ['kimi-code.log', 'wire.jsonl', `${id}.jsonl`]) {
    const paths = files.filter((path) => path.endsWith(file));
    expect(paths.length).toBeGreaterThan(0);
    const text = (await Promise.all(paths.map((path) => readFile(join(home, path), 'utf8')))).join('\n');
    expectRedacted(text);
    if (retry && file === 'wire.jsonl') expect(text).toContain('turn.step.retrying');
  }
  return files;
}

it('partitions Gemini signatures and Responses prompt keys by binding identity, not just session', async () => {
  const { first, posts, connect } = await fixture();
  const catalog = first.core.accessor.get(IModelCatalog);
  const gemini = 'relay/primary/google-genai';
  await connect();
  const result = await request(catalog.getRequester(gemini), [user]);
  const history = [user, result, createToolMessage(result.toolCalls[0]!.id, 'value-42')];
  const promptKey = async () => {
    await request(catalog.getRequester(selected), [user]);
    const body = posts.at(-1)!.body as { prompt_cache_key: string };
    expect(body.prompt_cache_key).toBeTruthy();
    return body.prompt_cache_key;
  };
  const original = await promptKey();
  expect(await promptKey()).toBe(original);
  const keys = [original];
  for (const [key, revision] of [['replacement-key', 'one'], [secret, 'two'], ['replacement-key', 'two'], [secret, 'one']] as const) {
    await connect(key, revision);
    await request(catalog.getRequester(gemini), history);
    const { body, headers } = posts.at(-1)!;
    expect(headers['x-goog-api-key']).toBe(key);
    expect(body).toMatchObject({ contents: [expect.anything(), { parts: expect.arrayContaining([
      expect.objectContaining({ functionCall: { name: 'lookup', args: { id: 'x' } } }),
    ]) }, { parts: [{ functionResponse: { name: 'lookup', response: { output: 'value-42' } } }] }] });
    const same = key === secret && revision === 'one';
    expect(JSON.stringify(body).includes('thoughtSignature')).toBe(same);
    if (same) expect(await promptKey()).toBe(original);
    else keys.push(await promptKey());
  }
  expect(new Set(keys).size).toBe(keys.length);
});

it('routes opaque Gemini model names through the complete gateway resource path', async () => {
  const { state, first, posts, connect } = await fixture();
  const wireModels = ['models/route', 'tunedModels/group', 'group/same', 'team/gemini-2.5-pro'];
  const catalog = wireModels.map((wireModel) => ({ ...models[3], id: `relay/opaque/${wireModel}`, wireModel }));
  state.catalogOverride = { models: catalog };
  await connect();
  for (const { id, wireModel } of catalog) {
    await request(first.core.accessor.get(IModelCatalog).getRequester(id), [user]);
    expect(posts.at(-1)?.path).toBe(`/proxy/v1beta/models/${wireModel}:streamGenerateContent?alt=sse`);
  }
});

it('accepts local attribution tags that occur in public addresses or model IDs', async () => {
  const { first, posts, baseUrl, bind, getSource } = await fixture();
  for (const key of ['1', 'relay']) {
    await bind(encodeLlmBinding({ auth: 'attribution', key, revision: 'test', baseUrl }));
    await request(first.core.accessor.get(IModelCatalog).getRequester(selected), [user]);
    expect(posts.at(-1)?.headers.authorization).toBe(`Bearer ${key}`);
    expect(await getSource(true)).toMatchObject({ status: 'ready', meters: [{ remaining: 42 }] });
  }
});

it('publishes complete multi-account quota tables across the former 200-meter limit', async () => {
  const { state, connect, getSource } = await fixture();
  for (const size of [200, 201, 2_000]) {
    const meters = Array.from({ length: size }, (_, index) => ({ ...meter, id: `window-${index}`, remaining: index }));
    state.quota = { ok: true, meters };
    await connect(secret, `accounts-${size}`);
    for (const snapshot of [await getSource(true), await getSource()]) {
      expect(snapshot?.status).toBe('ready');
      expect(snapshot?.meters.map(({ id, remaining }) => [id, remaining])).toEqual(meters.map(({ id, remaining }) => [id, remaining]));
    }
  }
  expect(state.quotaReads).toBe(3);
});

it.each(['auth_required', 'unsupported'])('discards previous balances after a real refresh cooldown and an echoed %s error', async (reason) => {
  const { connect, state, getSource } = await fixture();
  await connect();
  const ready = await getSource(true);
  expect(ready).toMatchObject({ status: 'ready', data_as_of: expect.any(String), meters: [{ remaining: 42 }] });
  state.quota = { ok: false, reason, message: `Rejected ${secret}`, partialMeters: [{ ...meter, message: secret }] };
  expect(await getSource(true)).toMatchObject({ status: 'ready' });
  expect(state.quotaReads).toBe(1);
  await delay(Date.parse(ready!.refresh_after!) - Date.now() + 10);
  for (const snapshot of [await getSource(true), await getSource()]) {
    expect(snapshot).toMatchObject({ status: reason, reason, supported: reason !== 'unsupported', meters: [] });
    expect(snapshot?.data_as_of).toBeUndefined();
    expect(snapshot?.stale_at).toBeUndefined();
  }
  expect(state.quotaReads).toBe(2);
}, 90_000);

it('reads, selects and cold-restores IDs on either side of the former router limits', async () => {
  const { state, api, connect, close, boot } = await fixture();
  const catalog = [243, 244, 245, 255, 256, 257].map((length) => ({
    ...models[0], id: 'relay/site/'.padEnd(length, 'x'), wireModel: `group/${length}`,
  }));
  state.catalogOverride = { models: catalog };
  await connect();
  for (const { id, wireModel } of catalog) {
    const path = `/api/models/${encodeURIComponent(id)}`;
    expect(await api(path)).toMatchObject({ id, remote_id: wireModel });
    expect(await api(`${path}:set_default`, {})).toMatchObject({ default_model: id });
    await close();
    const cold = await boot();
    await cold.core.accessor.get(IAuthSummaryService).ensureReady();
    expect(cold.core.accessor.get(IConfigService).get('defaultModel')).toBe(id);
    expect(cold.core.accessor.get(IModelCatalog).getRequester(id).model.name).toBe(wireModel);
  }
}, 90_000);
