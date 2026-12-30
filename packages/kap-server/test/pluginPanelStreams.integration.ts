import { once, type EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageStepRequest } from '@kiki/agent-core-v2/agent/loop/stepRequest';
import { ensureMainAgent, IAgentLoopService, IAgentToolRegistryService, IPluginHostService, IPluginService, IPluginUsageService, ISessionManager, ISessionPluginUsageService, IWorkspaceService } from '@kiki/agent-core-v2';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import { createServerLogger } from '../src/services/pinoLoggerService';
import { startServer, type RunningServer } from '../src/start';
import { WS_BEARER_PROTOCOL_PREFIX } from '../src/transport/ws/bearerProtocol';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

class Frames {
  readonly messages: Array<{ data: RawData; binary: boolean }> = [];
  private ended?: string;
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data, binary) => this.messages.push({ data, binary }));
    ws.on('close', (code, reason) => { this.ended = `${code} ${reason.toString()}`; });
  }
  async next(): Promise<{ data: RawData; binary: boolean }> {
    await vi.waitUntil(() => {
      if (this.messages.length > 0) return true;
      if (this.ended !== undefined) throw new Error(`Stream closed: ${this.ended}`);
      return false;
    }, { timeout: 5000 });
    return this.messages.shift()!;
  }
  async json(): Promise<unknown> {
    const frame = await this.next();
    if (frame.binary || !Buffer.isBuffer(frame.data)) throw new Error('Expected a text frame');
    return JSON.parse(frame.data.toString('utf8'));
  }
}

describe('plugin panel binary WebSocket', () => {
  let server: RunningServer;
  const logger = createServerLogger({ level: 'silent' });
  let home: string;
  let workspaceId: string;
  let sessionId: string;
  const sockets = new Set<WebSocket>();
  const url = (panel = 'screen') => `ws://127.0.0.1:${server.port}/api/plugins/stream-fixture/panels/${panel}/stream`;
  const connect = async (panel = 'screen', token?: string) => {
    const ws = new WebSocket(url(panel), `${WS_BEARER_PROTOCOL_PREFIX}${token ?? server.localOwnerToken}`);
    sockets.add(ws);
    ws.once('close', () => sockets.delete(ws));
    const frames = new Frames(ws);
    await once(ws, 'open');
    return frames;
  };
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'plugin-panel-ws-'));
    await writeFile(join(home, 'config.toml'), 'default_model = "fixture"\n[search]\nenabled = false\n[providers.local]\ntype = "openai"\nbase_url = "http://127.0.0.1:1"\napi_key = "example"\n[models.fixture]\nprovider = "local"\nmodel = "fixture"\nmax_context_size = 32768\n');
    const source = join(home, 'source');
    await mkdir(source);
    await cp(join(import.meta.dirname, '../../agent-core-v2/test/fixtures/plugin-host/panel-stream.mjs'), join(source, 'entry.mjs'));
    await writeFile(join(source, 'panel.html'), '<!doctype html><title>Stream fixture</title>');
    await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({ name: 'stream-fixture', version: '1.0.0', 'x-kiki': {
      engines: { kiki: '^0.4.0' }, entry: './entry.mjs', permissions: { uiPanel: true },
      tools: [{ schemaVersion: 1, name: 'InspectScope', description: 'Observe the executing scope', accesses: [{ kind: 'all' }], parameters: { type: 'object' } }],
      panels: ['screen', 'settings'].map((id) => ({ schemaVersion: 1, id, slot: id === 'settings' ? 'settings' : 'workspace', label: id, path: './panel.html' })),
    } }));
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, homeDir: home, host: '127.0.0.1', port: 0, logger });
    const plugins = server.core.accessor.get(IPluginService);
    const plan = await plugins.previewPlugin({ source });
    await plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true, defaultEnabled: true });
    const workspace = await server.core.accessor.get(IWorkspaceService).createOrTouch(home);
    workspaceId = workspace.id;
    const session = await server.core.accessor.get(ISessionManager).create({ workDir: home });
    sessionId = session.id;
  });
  afterAll(async () => {
    for (const ws of sockets) ws.terminate();
    await server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it('rejects missing or invalid authentication before upgrading', async () => {
    await expect(connect('screen', 'invalid')).rejects.toThrow('401');
    const ws = new WebSocket(url());
    sockets.add(ws);
    await expect(once(ws, 'open')).rejects.toThrow('403');
  });

  it('checks plugin usage, session existence, settings isolation and stream names', async () => {
    const usage = server.core.accessor.get(IPluginUsageService);
    const allowed = vi.spyOn(usage, 'allows').mockResolvedValueOnce(false);
    const denied = await connect();
    const deniedClose = once(denied.ws, 'close');
    denied.ws.send(JSON.stringify({ type: 'open', stream: 'video', workspace_id: workspaceId }));
    expect(await denied.json()).toEqual({ type: 'ready', ok: false, error: 'Panel is not enabled in this workspace' });
    expect((await deniedClose)[0]).toBe(1008);
    expect(allowed).toHaveBeenCalledWith(workspaceId, 'stream-fixture', undefined);
    allowed.mockRestore();
    for (const [panel, input, error] of [
      ['screen', { session_id: 'missing-session' }, 'Session not found'],
      ['settings', { session_id: sessionId }, 'Settings panels cannot access a session'],
      ['missing', {}, 'Panel is not enabled'],
    ] as const) {
      const frames = await connect(panel);
      const ended = once(frames.ws, 'close');
      frames.ws.send(JSON.stringify({ type: 'open', stream: 'video', ...input }));
      expect(await frames.json()).toEqual({ type: 'ready', ok: false, error });
      expect((await ended)[0]).toBe(1008);
    }
    const invalid = await connect();
    const ended = once(invalid.ws, 'close');
    invalid.ws.send(JSON.stringify({ type: 'open', stream: '../video' }));
    expect(await invalid.json()).toMatchObject({ type: 'ready', ok: false });
    expect((await ended)[0]).toBe(1008);
  });

  it('cannot substitute an enabled workspace for the named session workspace', async () => {
    const usage = server.core.accessor.get(IPluginUsageService);
    const alternateRoot = join(home, 'alternate');
    await mkdir(alternateRoot);
    const alternate = await server.core.accessor.get(IWorkspaceService).createOrTouch(alternateRoot);
    await usage.set({ workspaceId, pluginId: 'stream-fixture', override: 'off' });
    await usage.set({ workspaceId: alternate.id, pluginId: 'stream-fixture', override: 'on' });
    try {
      for (const [workspace_id, error] of [[alternate.id, 'Session workspace does not match'], [workspaceId, 'Panel is not enabled in this workspace']] as const) {
        const frames = await connect();
        const ended = once(frames.ws, 'close');
        frames.ws.send(JSON.stringify({ type: 'open', stream: 'video', session_id: sessionId, workspace_id }));
        expect(await frames.json()).toEqual({ type: 'ready', ok: false, error });
        expect((await ended)[0]).toBe(1008);
      }
    } finally {
      await usage.set({ workspaceId, pluginId: 'stream-fixture', override: 'inherit' });
    }
  });

  it('accepts a fragmented open and echoes fragmented Unicode text and binary bytes over WebSocket', async () => {
    const frames = await connect();
    const closedPath = join(home, 'client-closed.json');
    const open = JSON.stringify({ type: 'open', stream: 'video', args: { closedPath }, session_id: sessionId, workspace_id: workspaceId });
    frames.ws.send(open.slice(0, 9), { binary: false, fin: false });
    frames.ws.send(open.slice(9, 24), { binary: false, fin: false });
    frames.ws.send(open.slice(24), { binary: false, fin: true });
    expect(await frames.json()).toEqual({ type: 'ready', ok: true, result: { protocol: 'h264-scrcpy-v1', width: 1080, height: 1920, panelId: 'screen', sessionId, workspaceId } });
    const initial = await frames.next();
    expect(initial.binary).toBe(true);
    expect(initial.data).toEqual(Buffer.from([0, 255, 2, 3]));
    expect(await frames.json()).toEqual({ hello: 'video' });
    const payload = Buffer.alloc(512 * 1024, 0x9a);
    frames.ws.send(payload.subarray(0, 256 * 1024), { binary: true, fin: false });
    frames.ws.send(payload.subarray(256 * 1024), { binary: true, fin: true });
    const text = Buffer.from('touch 世界');
    frames.ws.send(text.subarray(0, 7), { binary: false, fin: false });
    frames.ws.send(text.subarray(7, 10), { binary: false, fin: false });
    frames.ws.send(text.subarray(10), { binary: false, fin: true });
    const echoed = await frames.next();
    expect(echoed.binary).toBe(true);
    expect(echoed.data).toEqual(payload);
    const echoedText = await frames.next();
    expect(echoedText.binary).toBe(false);
    expect(echoedText.data).toEqual(text);
    const ended = once(frames.ws, 'close');
    frames.ws.close();
    await ended;
    await vi.waitFor(async () => expect(JSON.parse(await readFile(closedPath, 'utf8'))).toMatchObject({ aborted: true }));
  });

  it('admits approved peer grants and closes their stream on revocation', async () => {
    const { code } = await server.admission.createPairCode({ allowBridge: false });
    const peer = await server.admission.claimPair(code, { homeId: '11111111-1111-4111-8111-111111111111', hostId: 'example-peer', protocol: 1 }, 'Example peer', false);
    const owner = await mounted({ session_id: sessionId });
    const impostor = await connect('screen', peer.peerToken);
    impostor.ws.send(JSON.stringify({ type: 'open', stream: 'catalog', ...owner.binding }));
    expect(await impostor.json()).toMatchObject({ ok: false, error: 'Panel authorization is invalid or expired' });
    owner.mount.ws.close();
    const frames = await connect('screen', peer.peerToken);
    frames.ws.send(JSON.stringify({ type: 'open', stream: 'video' }));
    expect(await frames.json()).toMatchObject({ type: 'ready', ok: true });
    const ended = once(frames.ws, 'close');
    await server.admission.revoke(peer.grantId);
    await ended;
    expect(frames.ws.readyState).toBe(WebSocket.CLOSED);
    await expect(connect('screen', peer.peerToken)).rejects.toThrow('401');
  });

  it('notifies the full admission snapshot when one observer mutates it and throws', async () => {
    const { code } = await server.admission.createPairCode({ allowBridge: false });
    const peer = await server.admission.claimPair(code, { homeId: '22222222-2222-4222-8222-222222222222', hostId: 'observer-fixture', protocol: 1 }, 'Observer fixture', false);
    const calls: string[] = [];
    let added: { dispose(): void } | undefined;
    const warn = vi.spyOn(logger, 'warn');
    const syncCause = new Error('observer failed');
    const asyncCause = new Error('async observer failed');
    const first = server.admission.onDidChange(function mutateSnapshot() {
      calls.push('first');
      unchanged.dispose();
      added ??= server.admission.onDidChange(() => { calls.push('added'); });
      throw syncCause;
    });
    const unchanged = server.admission.onDidChange(async function removedObserver() {
      calls.push('removed');
      throw asyncCause;
    });
    try {
      await server.admission.setBridgeOperations(peer.grantId, ['read']);
      expect(calls).toEqual(['first', 'removed']);
      for (const [listener, cause] of [['mutateSnapshot', syncCause], ['removedObserver', asyncCause]] as const) {
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ listener, err: expect.objectContaining({ cause }) }), 'connection admission observer failed');
      }
      await server.admission.setBridgeOperations(peer.grantId, ['read']);
      expect(calls).toEqual(['first', 'removed', 'first', 'added']);
    } finally {
      first.dispose();
      unchanged.dispose();
      added?.dispose();
      warn.mockRestore();
      await server.admission.revoke(peer.grantId);
    }
  });

  it('admits browser cookies and closes the stream when the browser logs out', async () => {
    const base = `http://127.0.0.1:${server.port}`;
    const owner = async (path: string, method: string, body: unknown) => {
      const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${server.localOwnerToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(response.status).toBe(200);
      return (await response.json() as { code: number; data: { url: string } }).data;
    };
    await owner('/api/web-access', 'PUT', { mode: 'temporary' });
    const link = await owner('/api/web-access/links', 'POST', {});
    const browser = new URL(link.url);
    const exchange = await fetch(browser.origin + '/api/web-access/exchange', { method: 'POST', headers: { origin: browser.origin, 'content-type': 'application/json' }, body: JSON.stringify({ code: browser.hash.slice('#access='.length) }) });
    expect(exchange.status).toBe(200);
    const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
    const ws = new WebSocket(`${browser.origin.replace(/^http/, 'ws')}/api/plugins/stream-fixture/panels/settings/stream`, { headers: { cookie, origin: browser.origin } });
    sockets.add(ws);
    const frames = new Frames(ws);
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'open', stream: 'video' }));
    expect(await frames.json()).toMatchObject({ type: 'ready', ok: true });
    const ended = once(ws, 'close');
    const logout = await fetch(browser.origin + '/api/web-access/logout', { method: 'POST', headers: { cookie, origin: browser.origin } });
    expect(logout.status).toBe(200);
    await ended;
  });

  it('aborts slow backend startup when the opening WebSocket disconnects', async () => {
    const args = { startedPath: join(home, 'opening-started'), abortedPath: join(home, 'opening-aborted'), completedPath: join(home, 'opening-completed') };
    const frames = await connect();
    frames.ws.send(JSON.stringify({ type: 'open', stream: 'slow', args }));
    await vi.waitFor(async () => expect(await readFile(args.startedPath, 'utf8')).toBe('started'));
    const ended = once(frames.ws, 'close');
    frames.ws.close();
    await ended;
    await vi.waitFor(async () => expect(await readFile(args.abortedPath, 'utf8')).toBe('aborted'), { timeout: 1000, interval: 10 });
    await expect(readFile(args.completedPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  const panel = async (method: 'GET' | 'POST', input: Record<string, unknown>) => {
    const path = method === 'GET' ? `document?${new URLSearchParams(Object.entries(input).map(([key, value]) => [key, String(value)]))}` : 'bridge';
    const headers = { authorization: `Bearer ${server.localOwnerToken}`, 'content-type': 'application/json' };
    const endpoint = `http://127.0.0.1:${server.port}/api/plugins/stream-fixture/panels/screen/${path}`;
    const response = await fetch(endpoint, method === 'GET' ? { headers } : { method: 'POST', headers, body: JSON.stringify(input) });
    return await response.json() as { code: number; msg: string; data?: { panel_ticket?: string; result?: Record<string, unknown> } };
  };
  async function documentTicket(target: { session_id: string } | { workspace_id: string }) {
    const doc = await panel('GET', target);
    expect(doc.code, doc.msg).toBe(0);
    if (!doc.data?.panel_ticket) throw new Error('Missing panel ticket');
    return doc.data.panel_ticket;
  }

  async function mounted(target: { session_id: string } | { workspace_id: string }, cachedTicket?: string) {
    const ticket = cachedTicket ?? await documentTicket(target);
    const mount = await connect();
    mount.ws.send(JSON.stringify({ type: 'mount', panel_ticket: ticket, ...target }));
    const opened = await mount.json() as { result: { panel_grant: string } };
    expect(opened).toMatchObject({ ok: true, result: { panel_grant: expect.any(String) } });
    const binding = { ...target, panel_grant: opened.result.panel_grant };
    const request = (action: string, args: unknown) => panel('POST', { method: 'plugin.call', action, args, ...binding });
    const stream = async (args: unknown, name = 'catalog') => {
      const frames = await connect();
      frames.ws.send(JSON.stringify({ type: 'open', stream: name, args, ...binding }));
      return frames;
    };
    return { mount, binding, request, stream, ticket };
  }

  async function controlledSession() {
    const session = await server.core.accessor.get(ISessionManager).create({ workDir: home, mainAgentBinding: { profile: 'agent', model: 'fixture' } });
    const agent = await ensureMainAgent(session);
    const registry = agent.accessor.get(IAgentToolRegistryService);
    await registry.prepare();
    const tool = registry.resolve('plugin__stream_fixture__InspectScope');
    if (!tool) throw new Error('Scope fixture tool was not registered');
    const loop = agent.accessor.get(IAgentLoopService);
    const running = Promise.withResolvers<void>();
    loop.hooks.onWillBeginStep.register('hold-plugin-control-turn', async (ctx) => {
      running.resolve();
      ctx.signal.throwIfAborted();
      await once(ctx.signal, 'abort');
      ctx.signal.throwIfAborted();
    }, { before: 'context-injector' });
    const { turn } = await loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'Inspect.' }], toolCalls: [] }, { admission: 'newTurn' })).assigned;
    onTestFinished(async () => { turn.cancel(); await turn.result; });
    await Promise.race([running.promise, turn.result.then(result => { throw new Error(`Turn ended before tool: ${result.type}`); })]);
    const invoke = async (args: unknown, signal: AbortSignal, onStarted?: () => void) => {
      const execution = await tool.resolveExecution(args);
      if (!('execute' in execution)) throw new Error('Scope fixture admission failed');
      const result = await execution.execute({ turnId: turn.id, toolCallId: 'same-name', signal: AbortSignal.any([turn.signal, signal]), onUpdate: update => { if (update.text === 'pending') onStarted?.(); } });
      if (typeof result.output !== 'string') throw new Error('Missing tool identity');
      return JSON.parse(result.output);
    };
    return { session, invoke, turn, ...await mounted({ session_id: session.id }) };
  }

  it.each([
    { epoch: '9', stop: '10', clear: undefined },
    { epoch: '10', stop: '11', clear: '12' },
  ])('interrupts the bound tool and its Turn at epoch $stop after baseline $epoch and clear $clear', async ({ epoch, stop, clear }) => {
    const target = await controlledSession();
    const started = Promise.withResolvers<void>();
    const abortedPath = join(home, `epoch-${epoch}-abort`);
    const pending = target.invoke({ wait: true, epoch, abortedPath }, target.turn.signal, started.resolve).catch(error => error);
    await Promise.race([started.promise, pending.then(error => { throw new Error('Tool ended before binding', { cause: error }); })]);
    const report = async (emergencyEpoch: string, latched: boolean) => (await target.request('control', {
      runtimeInstance: 'device', emergencyEpoch, latched, affectedDomains: ['local'],
    })).data?.result;
    expect(await report(epoch, true)).toEqual({ cancelledCalls: 0 });
    if (clear !== undefined) expect(await report(clear, false)).toEqual({ cancelledCalls: 0 });
    expect(target.turn.signal.aborted).toBe(false);
    expect(await report(stop, true)).toEqual({ cancelledCalls: 1 });
    expect(await pending).toMatchObject({ name: 'PluginControlAbortError' });
    expect(await target.turn.result).toMatchObject({ type: 'cancelled', reason: { name: 'PluginControlAbortError' } });
    await vi.waitFor(async () => expect(await readFile(abortedPath, 'utf8')).toBe('PluginControlAbortError'));
    target.mount.ws.close();
  }, 30000);

  it('binds two same-name panels and tool registrations to their real sessions, scopes emergency cancellation and revokes stale writes', async () => {
    const [a, b] = await Promise.all([controlledSession(), controlledSession()]);
    const ids = new Set<unknown>();
    const calls = new Set<unknown>();
    const generations = new Set<unknown>();
    const inputPath = join(home, 'observed-writes');
    const forged = { sessionId: b!.session.id, principal: 'fake', agentId: 'other', panelInstanceId: 'fake', callId: 'fake', origin: 'panel', fromHumanPanel: true };
    const [first, second] = await Promise.all([a!, b!].map(async (item, index) => {
      const expected = { homeId: 'main', workspaceId, sessionId: item.session.id };
      const tool = await item.invoke(forged, AbortSignal.timeout(10000));
      expect(tool).toMatchObject({ ...expected, origin: 'tool', principal: 'agent:main', agentId: 'main' });
      expect(tool).not.toHaveProperty('panelInstanceId');
      const reply = await item.request('inspect', forged);
      expect(reply.code, reply.msg).toBe(0);
      const identity = reply.data!.result!;
      expect(identity).toMatchObject({ ...expected, origin: 'panel', principal: 'local', panelId: 'screen', panelInstanceId: expect.any(String) });
      expect(identity['panelInstanceId']).not.toBe('fake');
      ids.add(identity['panelInstanceId']);
      const frames = await item.stream({ ...forged, inputPath: index === 0 ? inputPath : undefined });
      const ready = await frames.json() as { result: Record<string, unknown> };
      expect(ready.result).toMatchObject({ ...expected, origin: 'panel', principal: 'local', panelId: 'screen', panelInstanceId: identity['panelInstanceId'] });
      for (const record of [tool, identity, ready.result]) {
        expect(record.callId).toBeTypeOf('string');
        expect(record.generation).toBeTypeOf('string');
        calls.add(record.callId);
        generations.add(record.generation);
      }
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const abortedPath = join(home, `aborted-${index}`);
      const pending = item.invoke({ wait: true, abortedPath }, controller.signal, started.resolve).catch(error => error);
      await Promise.race([started.promise, pending.then(error => { throw new Error('Tool ended before binding', { cause: error }); })]);
      return { frames, pending, abortedPath, controller };
    }));
    expect(ids.size).toBe(2);
    expect(calls.size).toBe(6);
    expect(generations.size).toBe(1);
    expect((await panel('POST', { ...a!.binding, session_id: b!.session.id, method: 'plugin.call', action: 'wrong', args: { inputPath } })).code).not.toBe(0);
    expect((await panel('POST', { ...a!.binding, session_id: b!.session.id, method: 'session.summary' })).code).not.toBe(0);
    const unmounted = await panel('POST', { method: 'plugin.call', session_id: a!.session.id, action: 'inspect', args: forged });
    expect(unmounted.data?.result).toMatchObject({ origin: 'host', sessionId: a!.session.id, workspaceId });
    expect(unmounted.data?.result).not.toHaveProperty('panelInstanceId');
    const workspace = await mounted({ workspace_id: workspaceId });
    const workspaceResult = (await workspace.request('inspect', forged)).data!.result!;
    expect(workspaceResult).toMatchObject({ workspaceId, origin: 'panel' });
    expect(workspaceResult).not.toHaveProperty('sessionId');
    expect(ids.has(workspaceResult['panelInstanceId'])).toBe(false);
    const control = { runtimeInstance: 'device', emergencyEpoch: '9007199254740993', latched: true, affectedDomains: ['local'] };
    expect((await workspace.request('control', control)).code).not.toBe(0);
    expect((await panel('POST', { method: 'plugin.call', session_id: a!.session.id, action: 'control', args: control })).code).not.toBe(0);
    for (const override of [{ latched: false, emergencyEpoch: '1' }, { runtimeInstance: 'retired' }, { affectedDomains: ['phone'] }, { emergencyEpoch: '9007199254740992' }]) {
      expect((await a!.request('control', { ...control, ...override })).data?.result).toEqual({ cancelledCalls: 0 });
    }
    first!.frames.ws.send('stop');
    expect(await first!.frames.json()).toEqual({ cancelledCalls: 1 });
    expect(await first!.pending).toMatchObject({ name: 'PluginControlAbortError', message: expect.stringContaining('unconfirmed') });
    expect(a!.turn.signal.aborted).toBe(true);
    expect(await a!.turn.result).toMatchObject({ type: 'cancelled', reason: { name: 'PluginControlAbortError' } });
    expect(b!.turn.signal.aborted).toBe(false);
    await vi.waitFor(async () => expect(await readFile(first!.abortedPath, 'utf8')).toBe('PluginControlAbortError'));
    await expect(readFile(second!.abortedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const abortedPath = join(home, 'request-cancelled');
    const waiting = a!.request('wait', { inputPath, abortedPath });
    const opening = await a!.stream({ startedPath: join(home, 'slow-started'), abortedPath: join(home, 'slow-aborted') }, 'slow');
    await vi.waitFor(async () => {
      expect(await readFile(inputPath, 'utf8')).toBe('stop\nwait\n');
      expect(await readFile(join(home, 'slow-started'), 'utf8')).toBe('started');
    });
    const closes = Promise.all([a!.mount, first!.frames, opening].map(({ ws }) => once(ws, 'close')));
    await a!.session.accessor.get(ISessionPluginUsageService).set('stream-fixture', 'off');
    await closes;
    expect((await waiting).code).not.toBe(0);
    await vi.waitFor(async () => {
      expect(await readFile(abortedPath, 'utf8')).toBe('request aborted');
      expect(await readFile(join(home, 'slow-aborted'), 'utf8')).toBe('aborted');
    });
    await a!.session.accessor.get(ISessionPluginUsageService).set('stream-fixture', 'inherit');
    expect((await a!.request('late', { inputPath })).code).not.toBe(0);
    expect(await (await a!.stream({ inputPath })).json()).toMatchObject({ ok: false });
    expect(await readFile(inputPath, 'utf8')).toBe('stop\nwait\n');
    second!.frames.ws.send('still here');
    expect((await second!.frames.next()).data).toEqual(Buffer.from('still here'));
    second!.controller.abort();
    expect(await second!.pending).toMatchObject({ message: 'Plugin tool cancelled' });
    await vi.waitFor(async () => expect(await readFile(second!.abortedPath, 'utf8')).toBe('AbortError'));
    expect(b!.turn.signal.aborted).toBe(false);
    b!.turn.cancel();
    await b!.turn.result;
    const otherClosed = once(second!.frames.ws, 'close');
    b!.mount.ws.close();
    await otherClosed;
    workspace.mount.ws.close();
  }, 30000);

  it('revokes the mount and reissues a new process generation after reload', async () => {
    const target = { session_id: sessionId };
    const before = await mounted(target);
    const stream = await before.stream({});
    const first = await stream.json() as { result: { generation: string; panelInstanceId: string } };
    const closed = Promise.all([stream, before.mount].map(({ ws }) => once(ws, 'close')));
    const plugins = server.core.accessor.get(IPluginService);
    const access = server.core.accessor.get(IPluginHostService).panelAccess;
    const release = Promise.withResolvers<void>();
    const hold = plugins.onWillChange(event => { event.waitUntil(release.promise); });
    const gate = vi.spyOn(access, 'pendingChange');
    const issue = vi.spyOn(access, 'issue');
    const reload = plugins.reloadPlugins();
    let refreshing: Promise<string>;
    try {
      await closed;
      refreshing = documentTicket(target);
      await vi.waitFor(() => expect(gate).toHaveBeenCalledWith('stream-fixture'));
      expect(issue).not.toHaveBeenCalled();
    } finally {
      hold.dispose();
      release.resolve();
      gate.mockRestore();
      issue.mockRestore();
      await reload;
    }
    expect((await before.request('inspect', {})).code).not.toBe(0);
    const stale = await connect();
    const rejected = once(stale.ws, 'close');
    stale.ws.send(JSON.stringify({ ...target, type: 'mount', panel_ticket: before.ticket }));
    expect((await rejected)[0]).toBe(4003);
    expect(stale.messages).toHaveLength(0);
    const after = await mounted(target, await refreshing);
    const second = (await after.request('inspect', {})).data!.result!;
    expect(second).toMatchObject({ origin: 'panel', sessionId, generation: expect.any(String), panelInstanceId: expect.any(String) });
    expect(second['generation']).not.toBe(first.result.generation);
    expect(second['panelInstanceId']).not.toBe(first.result.panelInstanceId);
    after.mount.ws.close();
  });

  it('keeps effective session grants across explicit on and revokes only inherited access on workspace off', async () => {
    const usage = server.core.accessor.get(IPluginUsageService);
    const session = await server.core.accessor.get(ISessionManager).create({ workDir: home });
    const override = session.accessor.get(ISessionPluginUsageService);
    const pluginId = 'stream-fixture';
    const pinned = await mounted({ session_id: session.id });
    const inherited = await mounted({ session_id: sessionId });
    const keep = await pinned.stream({});
    const inputPath = join(home, 'inherited-input');
    const retire = await inherited.stream({ inputPath });
    const before = await keep.json() as { result: { panelInstanceId: string } };
    expect(await retire.json()).toMatchObject({ ok: true });
    const echo = async (text: string) => {
      keep.ws.send(text);
      expect((await keep.next()).data).toEqual(Buffer.from(text));
      expect((await pinned.request('inspect', {})).data?.result?.['panelInstanceId']).toBe(before.result.panelInstanceId);
    };
    try {
      await usage.set({ pluginId, workspaceId, override: 'on' });
      await echo('workspace on');
      await override.set(pluginId, 'on');
      await echo('session on');
      retire.ws.send('before');
      expect((await retire.next()).data).toEqual(Buffer.from('before'));
      const closed = Promise.all([retire, inherited.mount].map(({ ws }) => once(ws, 'close')));
      const checking = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const readSession = usage.readSession.bind(usage);
      const read = vi.spyOn(usage, 'readSession').mockImplementation(async (workspace, session) => {
        if (session === sessionId) {
          checking.resolve();
          await release.promise;
        }
        return readSession(workspace, session);
      });
      const pause = vi.spyOn(WebSocket.prototype, 'pause');
      try {
        await usage.set({ pluginId, workspaceId, override: 'off' });
        await checking.promise;
        retire.ws.send('after');
        await vi.waitFor(() => expect(pause).toHaveBeenCalled());
        await echo('other session during recheck');
      } finally {
        read.mockRestore();
        pause.mockRestore();
        release.resolve();
      }
      await closed;
      expect(await readFile(inputPath, 'utf8')).toBe('before\n');
      await echo('session on overrides workspace off');
      expect((await inherited.request('inspect', {})).code).not.toBe(0);
      const remount = await mounted({ session_id: session.id }, pinned.ticket);
      remount.mount.ws.close();
      const revoked = Promise.all([keep, pinned.mount].map(({ ws }) => once(ws, 'close')));
      await override.set(pluginId, 'inherit');
      await revoked;
      expect((await pinned.request('inspect', {})).code).not.toBe(0);
    } finally {
      await usage.set({ pluginId, workspaceId, override: 'inherit' });
    }
  }, 30000);

  it('cuts off writes on workspace revocation and plugin disable before the client acknowledges close', async () => {
    const usage = server.core.accessor.get(IPluginUsageService);
    const plugins = server.core.accessor.get(IPluginService);
    const pluginId = 'stream-fixture';
    for (const action of ['usage', 'disable']) {
      const inputPath = join(home, `${action}-writes`);
      const abortedPath = join(home, `${action}-aborted`);
      const frames = await connect();
      frames.ws.send(JSON.stringify({ type: 'open', stream: 'video', workspace_id: workspaceId, args: { inputPath, abortedPath } }));
      expect(await frames.json()).toMatchObject({ ok: true });
      await frames.next(); await frames.next();
      frames.ws.send('accepted');
      expect((await frames.next()).data).toEqual(Buffer.from('accepted'));
      const receiver: EventEmitter = Reflect.get(frames.ws, '_receiver');
      receiver.removeAllListeners('conclude');
      const sent = once(receiver, 'conclude');
      const changing = action === 'usage' ? usage.set({ workspaceId, pluginId, override: 'off' })
        : plugins.setPluginEnabled({ id: pluginId, enabled: false });
      await sent;
      expect(frames.ws.readyState).toBe(WebSocket.OPEN);
      frames.ws.send('late');
      frames.ws.send(Buffer.from([1, 2, 3]));
      await changing;
      await vi.waitFor(async () => expect(await readFile(abortedPath, 'utf8')).toBe('aborted'));
      const denied = await connect();
      denied.ws.send(JSON.stringify({ type: 'open', stream: 'video', workspace_id: workspaceId }));
      expect(await denied.json()).toMatchObject({ ok: false });
      expect(await readFile(inputPath, 'utf8')).toBe('accepted\n');
      frames.ws.terminate();
      if (action === 'usage') await usage.set({ workspaceId, pluginId, override: 'inherit' });
      else await plugins.setPluginEnabled({ id: pluginId, enabled: true });
    }
  }, 30000);

  it('invalidates backend access immediately when a client withholds the credential-rotation close acknowledgement', async () => {
    const args = { abortedPath: join(home, 'rotation-aborted'), inputPath: join(home, 'rotation-input') };
    const frames = await connect();
    frames.ws.send(JSON.stringify({ type: 'open', stream: 'video', args }));
    expect(await frames.json()).toMatchObject({ type: 'ready', ok: true });
    await frames.next(); await frames.next();
    frames.ws.send('accepted');
    expect((await frames.next()).data).toEqual(Buffer.from('accepted'));
    const receiver = (frames.ws as unknown as { _receiver: EventEmitter })._receiver;
    receiver.removeAllListeners('conclude');
    const closeSent = once(receiver, 'conclude');
    await writeFile(join(home, 'server.token'), 'B'.repeat(43));
    const [code, reason] = await closeSent;
    expect(code).toBe(4001);
    expect(reason.toString()).toBe('server authentication changed');
    expect(frames.ws.readyState).toBe(WebSocket.OPEN);
    frames.ws.send('late-text');
    frames.ws.send(Buffer.from([1, 2, 3]));
    await vi.waitFor(async () => expect(await readFile(args.abortedPath, 'utf8')).toBe('aborted'), { timeout: 1000, interval: 10 });
    await delay(100);
    expect(await readFile(args.inputPath, 'utf8')).toBe('accepted\n');
    frames.ws.terminate();
  });

  it('propagates plugin errors and close reasons and tears down active streams when hosts stop', async () => {
    const failed = await connect();
    const failedClose = once(failed.ws, 'close');
    failed.ws.send(JSON.stringify({ type: 'open', stream: 'fail' }));
    expect(await failed.json()).toMatchObject({ type: 'ready', ok: false, error: expect.stringContaining('Stream fixture failure') });
    expect((await failedClose)[0]).toBe(1011);
    const closing = await connect('settings');
    closing.ws.send(JSON.stringify({ type: 'open', stream: 'handlers' }));
    expect(await closing.json()).toEqual({ type: 'ready', ok: true, result: { protocol: 'h264-scrcpy-v1' } });
    await closing.next(); await closing.next();
    const pluginClosed = once(closing.ws, 'close');
    closing.ws.send('close');
    const [code, reason] = await pluginClosed;
    expect(code).toBe(1000); expect(reason.toString()).toBe('Plugin finished');
    const stopped = await connect();
    stopped.ws.send(JSON.stringify({ type: 'open', stream: 'video' }));
    expect(await stopped.json()).toMatchObject({ type: 'ready', ok: true });
    const stoppedClose = once(stopped.ws, 'close');
    await server.core.accessor.get(IPluginHostService).stopAll();
    expect((await stoppedClose)[0]).toBe(1000);
  });
});
