import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { IAuthSummaryService, ILogService, IModelCatalog, IPluginLlmDirectoryService, IPluginService, IConfigService } from '@kiki/agent-core-v2';
import { createToolMessage, createUserMessage, type Message } from '@kiki/agent-core-v2/kosong/contract/message';
import type { ModelRequester } from '@kiki/agent-core-v2/kosong/model/modelRequester';
import { encodeLlmBinding, modelEntitySchema, nativeModelProtocolSchema, providerQuotaSnapshotSchema } from '@kiki/protocol';
import { startServer, type RunningServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authedFetch } from './helpers/auth';
import { frames, models, routes } from './fixtures/nativeFrames';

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
    engines: { kiki: '^0.4.0' }, entry: './entry.mjs', permissions: { secrets: true, uiPanel: true, exec: [process.execPath] },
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

it('binds a native mixed gateway through the panel, restores the default and revokes pinned model, quota and process handles', async () => {
  const home = await mkdtemp(join(tmpdir(), 'native-relay-'));
  const posts: { path: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
  const discovery: IncomingHttpHeaders[] = [];
  const receivedAtB: IncomingHttpHeaders[] = [];
  let failure = 0;
  let coldGate: Promise<void> | undefined;
  let catalogOverride: Record<string, unknown> = {};
  let quota: unknown = { ok: true, meters: [meter] };
  let quotaReads = 0;
  let closeStream: (() => void) | undefined;
  const gateway = createServer((req, res) => {
    if (req.url === '/proxy/catalog') {
      discovery.push(req.headers);
      void Promise.resolve(coldGate).then(() => res.end(JSON.stringify({ models, sessionHeader: 'X-Relay-Session', ...catalogOverride })));
      return;
    }
    if (req.url === '/proxy/quota') { quotaReads++; res.end(JSON.stringify(quota)); return; }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (text: string) => { raw += text; });
    req.on('end', () => {
      const path = req.url!;
      posts.push({ path, headers: req.headers, body: JSON.parse(raw) });
      const protocol = nativeModelProtocolSchema.options.find((key) => routes[key] === path);
      if (!protocol || failure >= 400) {
        res.writeHead(failure || 404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `Rejected ${secret}`, code: failure || 404 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (failure === 1) { res.end('data: {"id":"stream"}\n\n'); return; }
      if (failure === 2) { res.once('close', () => closeStream?.()); res.write(': open\n\n'); return; }
      res.end(frames(protocol, raw.includes('value-42')));
    });
  });
  const other = createServer((req, res) => { receivedAtB.push(req.headers); res.writeHead(403).end(); });
  const listen = async (server: typeof gateway) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    return `http://127.0.0.1:${address.port}/proxy`;
  };
  const baseUrl = await listen(gateway);
  const secondUrl = await listen(other);
  const external = spawn(process.execPath, ['-e', 'setInterval(()=>{},10000)'], { windowsHide: true });
  await once(external, 'spawn');
  let server: RunningServer | undefined;
  const boot = async () => {
    server = await startServer({ homeDir: home, host: '127.0.0.1', port: 0, hostIdentity: TEST_HOST_IDENTITY, logLevel: 'silent' });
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
  const processAction = (operation: string) => panel('process', { id: 'serve', operation });
  const bind = (value: string | null) => panel('bind', { value });
  const user = createUserMessage('Get x');
  const getSource = async (refresh = false) => providerQuotaSnapshotSchema.parse(await api(refresh ? `${quotaPath}/refresh` : quotaPath, refresh ? { source_id } : undefined)).sources.find((item) => item.id === source_id);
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
    for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY']) vi.stubEnv(name, 'forbidden-env');
    const first = await boot();
    await install(first, home);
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
    const selected = 'relay/primary/openai_responses';
    expect((await rpc(`/api/models/${encodeURIComponent(selected)}`, { display_name: 'Attempt' }, 'PATCH')).code).not.toBe(0);
    expect(await api(`/api/models/${encodeURIComponent(selected)}:set_default`, {})).toMatchObject({ default_model: selected, model: { effective_protocol: 'openai_responses' } });
    expect(await readFile(join(home, 'config.toml'), 'utf8')).not.toContain(secret);
    expect(discovery).toHaveLength(1);
    await first.close();
    let release!: () => void;
    coldGate = new Promise<void>((resolve) => { release = resolve; });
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
        expect(a).toMatchObject({ reasoning: { effort: 'high' }, include: ['reasoning.encrypted_content'], prompt_cache_key: 's-one' });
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
    for (failure of [400, 404, 429]) {
      for (const protocol of nativeModelProtocolSchema.options) {
        const n = posts.length;
        await expect(collect(catalog.getRequester(`relay/primary/${protocol}`), [user])).rejects.toSatisfy((error: Error) => !error.message.includes(secret) && !JSON.stringify(error).includes(secret));
        expect(posts.slice(n).map((post) => post.path)).toEqual([routes[protocol]]);
      }
    }
    failure = 1;
    const n = posts.length;
    await expect(collect(pinned, [user])).rejects.toThrow();
    expect(posts).toHaveLength(n + 1);
    failure = 0;
    expect((await getSource(true))?.meters).toMatchObject([{ remaining: 42 }]);
    expect(quotaReads).toBe(1);
    const failed = encodeLlmBinding({ baseUrl: secondUrl, auth: 'key', key: 'new-fixture-key', revision: 'two' });
    await expect(bind(failed)).rejects.toThrow();
    expect(receivedAtB.map((headers) => headers.authorization)).toEqual(['Bearer new-fixture-key']);
    await request(pinned, [user]);
    expect(posts.at(-1)?.headers.authorization).toBe(`Bearer ${secret}`);
    catalogOverride = { targetUrl: secondUrl };
    await expect(bind(binding)).rejects.toThrow();
    catalogOverride = { sessionHeader: 'Authorization' };
    await expect(bind(binding)).rejects.toThrow();
    catalogOverride = {};
    expect(receivedAtB).toHaveLength(1);
    await bind(encodeLlmBinding({ auth: 'anonymous', revision: 'three', baseUrl }));
    await expect(collect(pinned, [user])).rejects.toThrow();
    for (const { id } of models) {
      await request(catalog.getRequester(id), [user]);
      const headers = posts.at(-1)!.headers;
      expect([headers.authorization, headers['x-api-key'], headers['x-goog-api-key']]).toEqual([undefined, undefined, undefined]);
    }
    quota = { ok: false, reason: 'unsupported', partialMeters: [meter] };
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
    catalogOverride = { models: models.filter((model) => model.id !== selected) };
    await panel('refresh');
    await vi.waitFor(() => expect(() => catalog.getRequester(selected)).toThrow());
    await expect(collect(beforeRefresh, [user])).rejects.toThrow(/rebind/);
    catalogOverride = {};
    await panel('refresh');
    await vi.waitFor(() => expect(catalog.getRequester(selected).model.name).toBe('team/gpt-5'));
    const latest = catalog.getRequester(selected);
    failure = 2;
    const closed = new Promise<void>((resolve) => { closeStream = resolve; });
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
    await cold.close();
    server = undefined;
    shutdown();
  } finally {
    vi.unstubAllEnvs();
    gateway.closeAllConnections(); other.closeAllConnections();
    gateway.close(); other.close();
    if (external.exitCode === null) { external.kill(); await once(external, 'exit'); }
    await server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 90_000);
