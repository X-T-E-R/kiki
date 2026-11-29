import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ISessionManager,
  ISessionMetadata,
  ISessionIndex,
  IWorkspaceService,
  IWorkspaceInstanceManager,
  IAgentLifecycleService,
  IAgentLoopService,
  IAgentProfileService,
  IAgentContextRebuildService,
  IAgentLLMRequesterService,
  ISessionContextSourceReloader,
  IAgentUsageService,
  IAgentExecutorRegistry,
  IEventDispatcher,
  IModelService,
  ensureMainAgent,
  resumeSessionById,
  type Scope,
} from '@kiki/agent-core-v2';
import { SessionIndexBuildingError } from '@kiki/agent-core-v2/app/sessionIndex/errors';
import { IAppendLogStore } from '@kiki/agent-core-v2/persistence/interface/appendLogStore';
import { IFileSystemStorageService, StorageError, StorageErrors } from '@kiki/agent-core-v2/persistence/interface/storage';
import { createKlient } from '@kiki/klient/http';
import type { SessionViewSignal } from '@kiki/klient/session-view';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket, type RawData } from 'ws';

import { type RunningServer, startServer } from '../src/start';
import {
  KLIENT_WS_SILENCE_TIMEOUT_MS,
  registerKlientHttp,
} from '../src/transport/klient/registerKlientHttp';
import { TerminalHttpConnection } from '../src/transport/klient/terminalHttp';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { fixedTokenAuth } from './helpers/fixedAuth';
import { startInProcessSseMcpServer } from '../../agent-core-v2/test/mcpCore/stubs';

let TOKEN: string;

function rawToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function promiseWithResolvers<T>(): { promise: Promise<T>; resolve: (value?: T) => void } {
  let resolve: (value?: T) => void = () => {};
  const promise = new Promise<T>((done) => { resolve = (value) => done(value as T); });
  return { promise, resolve };
}

it('rejects every PTY control before resolving a session when exposure disables terminals', async () => {
  const get = vi.fn(() => { throw new Error('must not resolve a session'); });
  const send = vi.fn();
  const connection = new TerminalHttpConnection({ accessor: { get } } as unknown as Scope, false, send);
  for (const type of ['terminal_attach', 'terminal_input', 'terminal_resize', 'terminal_detach']) {
    expect(connection.receive({ type, id: type, data: { session_id: 's1', terminal_id: 't1', data: 'unsafe', cols: 80, rows: 24 } })).toBe(true);
  }
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4));
  expect(get).not.toHaveBeenCalled();
  for (const [frame] of send.mock.calls) expect(frame).toMatchObject({ type: 'terminal_ack', code: 40414, msg: 'terminal unavailable' });
  connection.dispose();
});

describe('klient HTTP host', () => {
  let homeDir: string;
  let server: RunningServer;
  let endpoint: string;

  beforeAll(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'kap-klient-http-'));
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir,
      logLevel: 'silent',
      authTokenService: fixedTokenAuth('test-token'),
    });
    TOKEN = server.localOwnerToken;
    endpoint = `http://127.0.0.1:${server.port}`;
  }, 30_000);

  afterAll(async () => {
    await server.close();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }, 30_000);

  it('requires bearer auth and dispatches one procedure', async () => {
    const body = {
      procedure: { scope: 'core', service: 'bootstrapService', method: 'platform' },
      params: [],
    };
    const unauthorized = await fetch(`${endpoint}/api/klient/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(unauthorized.status).toBe(401);
    await expect(unauthorized.json()).resolves.toMatchObject({ code: 40101 });

    const response = await fetch(`${endpoint}/api/klient/call`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ code: 0, data: process.platform });
  });

  it('reads the real agent panel projection and rejects unregistered board workspaces', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    try {
      const query = { session_id: 'session_missing', agent_id: 'main' };
      const panel = await klient.global.agentPanel.read(query);
      const legacy = await fetch(`${endpoint}/api/agents/capabilities?session_id=session_missing&agent_id=main`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      }).then((response) => response.json()) as { data: unknown };
      expect(panel).toEqual(legacy.data);
      expect(panel).toMatchObject({ context: 'live', available: false, targets: [] });
      const session = await klient.global.sessions.create({ workDir: homeDir, title: 'Panel projection' });
      await klient.session(session.id).agent('main').getUsage();
      const live = await klient.global.agentPanel.read({ session_id: session.id, agent_id: 'main' });
      const liveLegacy = await fetch(`${endpoint}/api/agents/capabilities?session_id=${encodeURIComponent(session.id)}&agent_id=main`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      }).then((response) => response.json()) as { data: unknown };
      expect(live).toEqual(liveLegacy.data);
      expect(live.profile?.name).toBeTypeOf('string');
      expect(live.tools?.length).toBeGreaterThan(0);
      expect(live.metrics?.['main']).toHaveProperty('totalCostUsd');
      await expect(klient.global.board.read({ action: 'preview', workspaceId: 'wd_missing' })).rejects.toThrow(/unknown service: taskBoardService/);
      await expect(klient.global.board.write({ action: 'create', workspaceId: 'wd_missing', requestKey: 'create-one', title: 'Example task' })).rejects.toThrow(/unknown service: taskBoardService/);
      await expect(klient.global.agentPanel.read({ profile: 'missing', workspace_id: 'wd_missing' })).rejects.toMatchObject({ code: 40410 });
    } finally {
      await klient.close();
    }
  });

  it('delivers settled usage globally before the next HTTP usage and session read, without duplication', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    try {
      if (klient.rest === undefined) throw new Error('HTTP client must expose its REST facade');
      const created = await klient.global.sessions.create({ workDir: homeDir, title: 'Usage fixture' });
      const handle = await resumeSessionById(server.core.accessor, created.id);
      if (handle === undefined) throw new Error('Fixture session did not resume');
      const main = await ensureMainAgent(handle);
      const before = await klient.rest.usage({ range: 'today' });
      const settled = vi.fn();
      const subscription = klient.events.on('usage.settled', settled);
      await subscription.ready;
      main.accessor.get(IAgentUsageService).record('example-model', { inputOther: 3, output: 2, inputCacheRead: 1, inputCacheCreation: 0 });
      await vi.waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith({ sessionId: created.id, agentId: 'main' }));
      const after = await klient.rest.usage({ range: 'today' });
      expect(after.summary.tokens.input_other - before.summary.tokens.input_other).toBe(3);
      expect(after.summary.tokens.output - before.summary.tokens.output).toBe(2);
      expect((await klient.rest.usage({ range: 'today' })).summary).toEqual(after.summary);
      const sessionRead = await fetch(`${endpoint}/api/sessions/${created.id}`, { headers: { authorization: `Bearer ${TOKEN}` } })
        .then((response) => response.json()) as { data: { usage: unknown } };
      expect(sessionRead.data.usage).toMatchObject({ input_tokens: 3, output_tokens: 2, cache_read_tokens: 1 });
      expect((await klient.global.agentPanel.read({ session_id: created.id, agent_id: 'main' })).metrics?.['main']?.totalTokens).toBe(6);
      const workspace = await klient.global.workspaces.createOrTouch({ root: homeDir });
      const temporary = await klient.rest.sessions.create({ workspace_id: workspace.id, ephemeral: true, title: 'Temporary usage fixture' });
      const temporaryHandle = server.core.accessor.get(ISessionManager).get(temporary.id);
      if (temporaryHandle === undefined) throw new Error('Fixture temporary session is not live');
      const temporaryMain = await ensureMainAgent(temporaryHandle);
      temporaryMain.accessor.get(IAgentUsageService).record('example-model', { inputOther: 4, output: 1, inputCacheRead: 0, inputCacheCreation: 0 });
      await temporaryMain.accessor.get(IEventDispatcher).flush();
      expect(settled).toHaveBeenCalledTimes(1);
      await klient.rest.sessions.endEphemeral(temporary.id);
      await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
      expect(settled.mock.calls[1]).toEqual([{}]);
      const afterTemporary = await klient.rest.usage({ range: 'today' });
      expect(afterTemporary.summary.tokens.input_other - after.summary.tokens.input_other).toBe(4);
      expect(afterTemporary.summary.tokens.output - after.summary.tokens.output).toBe(1);
      expect(afterTemporary.reliability.complete, JSON.stringify(afterTemporary.reliability)).toBe(true);
      expect(afterTemporary.sessions.items.some((item) => item.id === temporary.id)).toBe(false);
      expect((await klient.rest.usage({ range: 'today' })).summary).toEqual(afterTemporary.summary);
      subscription.dispose();
    } finally { await klient.close(); }
  });

  it('shares sessions between the typed REST surface and session facade on the unified host', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    try {
      if (klient.rest === undefined) throw new Error('HTTP client must expose its REST facade');
      await expect(klient.rest.healthz()).resolves.toBe(true);
      const workspace = await klient.global.workspaces.createOrTouch({ root: homeDir });
      const created = await klient.rest.sessions.create({ workspace_id: workspace.id, title: 'Unified client session' });
      expect(created.workspace_id).toBe(workspace.id);
      const listed = await klient.rest.sessions.list({ workspace_id: workspace.id });
      expect(listed.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.id, title: 'Unified client session' })]));
      const snapshot = await klient.session(created.id).view.snapshot();
      expect(snapshot.session.id).toBe(created.id);
      await expect(klient.rest.sessions.create({ workspace_id: 'wd_missing_000000000000' })).rejects.toMatchObject({ code: 40410 });
    } finally {
      await klient.close();
    }
  });

  it('lists workspaces without materializing a Program and preserves index-building failures for retry', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const registry = server.core.accessor.get(IWorkspaceService);
    const index = server.core.accessor.get(ISessionIndex);
    const runtime = server.core.accessor.get(IWorkspaceInstanceManager);
    const created = await registry.createOrTouch(homeDir, 'Example workspace');
    const materialize = vi.spyOn(runtime, 'getOrCreate').mockImplementation(async () => {
      throw new Error('Workspace listing must not materialize a Program');
    });
    const count = vi.spyOn(index, 'count').mockResolvedValue(0);
    try {
      if (klient.rest === undefined) throw new Error('HTTP client must expose its REST facade');
      const listed = await klient.rest.workspaces.list();
      expect(listed.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.id, session_count: 0 })]));
      expect(materialize).not.toHaveBeenCalled();
      count.mockRejectedValueOnce(new SessionIndexBuildingError());
      await expect(klient.rest.workspaces.list()).rejects.toMatchObject({ code: 40939 });
      const retried = await klient.rest.workspaces.list();
      expect(retried.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.id })]));
      expect(materialize).not.toHaveBeenCalled();
    } finally {
      count.mockRestore();
      materialize.mockRestore();
      await klient.close();
    }
  });

  it('creates and opens live and cold views without waiting for an unrelated append', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const store = server.core.accessor.get(IAppendLogStore);
    const storage = server.core.accessor.get(IFileSystemStorageService);
    const manager = server.core.accessor.get(ISessionManager);
    const append = storage.append.bind(storage);
    const blocked = promiseWithResolvers<void>();
    const entered = promiseWithResolvers<void>();
    const spy = vi.spyOn(storage, 'append').mockImplementation(async (scope, key, data, options) => {
      if (scope === 'example-unrelated-agent') {
        entered.resolve();
        await blocked.promise;
      }
      return append(scope, key, data, options);
    });
    const subscriptions: Array<{ close(): void }> = [];
    let sessionId: string | undefined;
    try {
      store.append('example-unrelated-agent', 'events.jsonl', { type: 'example' });
      await entered.promise;
      const created = await klient.global.sessions.create({ workDir: homeDir, title: 'Example create and open' });
      sessionId = created.id;
      const handle = manager.get(created.id);
      expect(handle).toBeDefined();
      await ensureMainAgent(handle!);
      const open = async () => {
        const snapshot = await klient.session(created.id).view.snapshot();
        expect(snapshot.session.id).toBe(created.id);
        const signals: SessionViewSignal[] = [];
        const subscription = klient.session(created.id).view.subscribe({
          sessionCursor: { seq: snapshot.as_of_seq, epoch: snapshot.epoch },
          transcriptGrades: { main: 'delta' },
        }, signal => signals.push(signal));
        subscriptions.push(subscription);
        await vi.waitFor(() => expect(signals.some(signal => signal.type === 'ready')).toBe(true), { timeout: 5000 });
        expect(signals.some(signal => signal.type === 'protocolError')).toBe(false);
        subscription.close();
      };
      await open();
      blocked.resolve();
      await store.flush('example-unrelated-agent', 'events.jsonl');
      await manager.close(created.id);
      expect(manager.get(created.id)).toBeUndefined();
      await open();
      expect(manager.get(created.id)).toBeUndefined();
    } finally {
      blocked.resolve();
      await store.flush('example-unrelated-agent', 'events.jsonl');
      spy.mockRestore();
      for (const subscription of subscriptions) subscription.close();
      await klient.close();
      if (sessionId !== undefined && manager.get(sessionId) !== undefined) await manager.close(sessionId);
    }
  }, 30_000);

  it('restores session harness fields on REST and klient snapshots after closing and resuming', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    try {
      if (klient.rest === undefined) throw new Error('HTTP client must expose its REST facade');
      const created = await klient.global.sessions.create({ workDir: homeDir, title: 'Harness snapshot' });
      const handle = await resumeSessionById(server.core.accessor, created.id);
      if (handle === undefined) throw new Error('session missing');
      await ensureMainAgent(handle);
      const metadata = handle.accessor.get(ISessionMetadata);
      const current = (await metadata.read()).agents?.['main'];
      const negotiated = { agentVersion: '1.2.3', image: false, audio: true, fork: false,
        nativeSteering: true, questionForm: false, planApproval: true };
      await metadata.registerAgent('main', { ...current, negotiated });
      const expected = { executor_id: 'native', negotiated: { agent_version: '1.2.3', image: false, audio: true,
        fork: false, native_steering: true, question_form: false, plan_approval: true } };
      const readRest = async () => {
        const response = await fetch(`${endpoint}/api/sessions/${created.id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
        expect(await response.json()).toMatchObject({ code: 0, data: expected });
      };
      await readRest();
      expect((await klient.session(created.id).view.snapshot()).session).toMatchObject(expected);
      await server.core.accessor.get(ISessionManager).close(created.id);
      await readRest();
      expect((await klient.session(created.id).view.snapshot()).session).toMatchObject(expected);
    } finally { await klient.close(); }
  });

  it('rebuilds main-agent context through the klient route, preserves history, and rejects busy sessions', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    try {
      const created = await klient.global.sessions.create({ workDir: homeDir, title: 'Context rebuild' });
      if (klient.rest === undefined) throw new Error('HTTP client must expose its REST facade');
      await klient.rest.sessions.updateProfile(created.id, { agent_config: { permission_mode: 'manual' } });
      const agent = klient.session(created.id).agent('main');
      await agent.getUsage();
      await agent.appendContext({ role: 'user', content: [{ type: 'text', text: 'keep me' }], toolCalls: [] });
      const before = await agent.getContext();
      await expect(agent.rebuildContext()).resolves.toMatchObject({
        rebuilt: ['profile', 'prompt_fields', 'skills', 'instructions', 'plugins', 'mcp', 'injections'],
      });
      await expect(agent.getContext()).resolves.toEqual(before);
      const manager = server.core.accessor.get(ISessionManager);
      await manager.close(created.id);
      expect(manager.get(created.id)).toBeUndefined();
      expect(await server.core.accessor.get(ISessionIndex).get(created.id)).toMatchObject({ id: created.id });
      await expect(agent.rebuildContext()).resolves.toMatchObject({ outcome: 'applied', appliesOn: 'next_request' });
      await expect(agent.getContext()).resolves.toEqual(before);

      const session = await resumeSessionById(server.core.accessor, created.id);
      if (session === undefined) throw new Error('session must be live');
      const main = await ensureMainAgent(session);
      const quiescence = main.accessor.get(IAgentLoopService).tryAcquireQuiescence();
      if (quiescence === undefined) throw new Error('test must acquire quiescence');
      try {
        await expect(agent.rebuildContext()).rejects.toMatchObject({
          code: 40001,
          message: expect.stringContaining('session is busy'),
        });
      } finally {
        await quiescence.dispose();
      }
    } finally {
      await klient.close();
    }
  });

  it('rebuilds the same closed and evicted main from current sources without sending a model request', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const manager = server.core.accessor.get(ISessionManager);
    const path = join(homeDir, 'rebuild-main.md');
    const modelId = 'context-route-model';
    const source = (marker: string) => `---\nname: rebuild-main\ndescription: Context rebuild fixture\nmain: true\ntools: [Read]\n---\n${marker}\n`;
    let sessionId: string | undefined;
    try {
      await writeFile(path, source('SOURCE_ONE'));
      await klient.global.kosong.addProvider({ id: modelId, model: modelId, protocol: 'openai', baseUrl: 'http://127.0.0.1:1',
        maxContextSize: 32000, auth: { method: 'api-key', apiKey: 'test-key' } });
      const rest = klient.rest!;
      const created = await rest.sessions.create({ metadata: { cwd: homeDir }, agent_config: {
        model: modelId, permission_mode: 'manual', execution: { executor: 'native', profile_file: path },
      } });
      sessionId = created.id;
      const agent = klient.session(created.id).agent('main');
      const session = manager.get(created.id)!;
      expect(await agent.contextRebuildControl()).toEqual({ enabled: true, rebuilt: [], unsupported: [] });
      await agent.getUsage();
      await agent.appendContext({ role: 'user', content: [{ type: 'text', text: 'preserved history' }], toolCalls: [] });
      const main = session.accessor.get(IAgentLifecycleService).get('main')!;
      const metadata = session.accessor.get(ISessionMetadata);
      await metadata.update({ custom: { draft: 'preserved draft', identity: 'fixture-identity' } });
      const before = await agent.getContext();
      const binding = main.accessor.get(IAgentProfileService).data();
      expect(main.accessor.get(IAgentProfileService).getSystemPrompt()).toContain('SOURCE_ONE');
      for (const [cold, marker] of [['close', 'SOURCE_TWO'], ['evict', 'SOURCE_THREE']] as const) {
        if (cold === 'close') await manager.close(created.id);
        else expect(await manager.evictIfIdle!(created.id, { ignoreIdleTtl: true })).toBe(true);
        expect(manager.get(created.id)).toBeUndefined();
        await writeFile(path, source(marker));
        const control = await agent.contextRebuildControl();
        expect(control.enabled).toBe(true);
        expect(manager.get(created.id)).toBeUndefined();
        const rebuilt = await agent.rebuildContext();
        expect(rebuilt).toMatchObject({ outcome: 'applied', appliesOn: 'next_request' });
        const restored = manager.get(created.id)!;
        expect(restored.id).toBe(created.id);
        expect(restored).not.toBe(session);
        const restoredMain = restored.accessor.get(IAgentLifecycleService).get('main')!;
        const profile = restoredMain.accessor.get(IAgentProfileService);
        expect(profile.data()).toMatchObject({ modelAlias: binding.modelAlias, thinkingLevel: binding.thinkingLevel,
          executorId: binding.executorId, executionRestriction: binding.executionRestriction, disallowedTools: binding.disallowedTools });
        expect(await agent.getPermission()).toBe('manual');
        expect((await restored.accessor.get(ISessionMetadata).read()).custom).toEqual({ draft: 'preserved draft', identity: 'fixture-identity' });
        const visible = (history: typeof before.history) => history.filter(message => message.origin?.kind !== 'injection');
        expect(visible((await agent.getContext()).history)).toEqual(visible(before.history));
        const requester = restoredMain.accessor.get(IAgentLLMRequesterService);
        const start = vi.spyOn(requester, 'start');
        const input = await (requester as unknown as {
          resolveRequest(overrides: { tools: never[] }): Promise<{ systemPrompt: string; modelAlias: string }>;
        }).resolveRequest({ tools: [] });
        expect(input.systemPrompt).toContain(marker);
        expect(input.modelAlias).toBe(modelId);
        expect(start).not.toHaveBeenCalled();
        start.mockRestore();
        expect(manager.residencyReport!().pinsByReason?.['context-rebuild-action'] ?? 0).toBe(0);
      }
      await manager.close(created.id);
      await expect(agent.setContextRebuildEnabled(true)).resolves.toBeUndefined();
      expect(await agent.contextRebuildControl()).toMatchObject({ enabled: true });
      await manager.close(created.id);
      expect(await agent.contextRebuildControl()).toMatchObject({ enabled: true });
      expect(manager.get(created.id)).toBeUndefined();
      await expect(klient.session('session_missing_context').agent('main').rebuildContext()).rejects.toMatchObject({ code: 40404 });
      await expect(klient.session('session_missing_context').agent('main').contextRebuildControl()).rejects.toMatchObject({ code: 40404 });
      expect(manager.residencyReport!().pinsByReason?.['context-rebuild-action'] ?? 0).toBe(0);
      const index = server.core.accessor.get(ISessionIndex);
      const readIndex = vi.spyOn(index, 'get')
        .mockRejectedValueOnce(new SessionIndexBuildingError())
        .mockRejectedValueOnce(new StorageError(StorageErrors.codes.STORAGE_LOCKED, 'fixture metadata locked'));
      try {
        await expect(klient.session('session_index_error').agent('main').rebuildContext()).rejects.toMatchObject({ code: 40939 });
        await expect(klient.session('session_storage_error').agent('main').rebuildContext()).rejects.toMatchObject({ code: 40933, reason: 'storage.locked', message: 'fixture metadata locked' });
        expect(manager.residencyReport!().pinsByReason?.['context-rebuild-action'] ?? 0).toBe(0);
      } finally { readIndex.mockRestore(); }
      const storage = server.core.accessor.get(IFileSystemStorageService);
      const size = storage.size.bind(storage);
      const oversized = vi.spyOn(storage, 'size').mockImplementation((scope, key) => scope.endsWith(`${created.id}/agents/main`) && key === 'wire.jsonl'
        ? Promise.resolve(9 << 20) : size(scope, key));
      try {
        await expect(agent.contextRebuildControl()).rejects.toMatchObject({ code: 40901 });
        expect(manager.get(created.id)).toBeUndefined();
      } finally { oversized.mockRestore(); }
    } finally {
      if (sessionId !== undefined) await manager.close(sessionId);
      await klient.global.kosong.removeProvider(modelId);
      await klient.close();
    }
  });

  it('releases rebuild admission on failure and HTTP cancellation', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const manager = server.core.accessor.get(ISessionManager);
    const created = await klient.global.sessions.create({ workDir: homeDir, title: 'Rebuild failure fixture' });
    const agent = klient.session(created.id).agent('main');
    await agent.getUsage();
    const session = manager.get(created.id)!;
    const main = session.accessor.get(IAgentLifecycleService).get('main')!;
    const sources = session.accessor.get(ISessionContextSourceReloader);
    const reload = vi.spyOn(sources, 'reload').mockRejectedValueOnce(new Error('fixture source read failed'));
    try {
      await expect(agent.rebuildContext()).rejects.toThrow('fixture source read failed');
      expect(manager.residencyReport!().pinsByReason?.['context-rebuild-action'] ?? 0).toBe(0);
      const gate = promiseWithResolvers<void>();
      const entered = promiseWithResolvers<void>();
      reload.mockImplementationOnce(async () => { entered.resolve(); await gate.promise; return { instructionsChanged: false, pluginsChanged: false }; });
      const coreRebuild = main.accessor.get(IAgentContextRebuildService);
      const execute = coreRebuild.rebuild.bind(coreRebuild);
      let serverSignal: AbortSignal | undefined;
      const rebuildingSpy = vi.spyOn(coreRebuild, 'rebuild').mockImplementation(signal => { serverSignal = signal; return execute(signal); });
      const controller = new AbortController();
      const rebuilding = agent.rebuildContext({ signal: controller.signal });
      const cancelled = expect(rebuilding).rejects.toThrow();
      await entered.promise;
      expect(manager.residencyReport!().pinsByReason?.['context-rebuild-action']).toBe(1);
      controller.abort();
      await cancelled;
      await vi.waitFor(() => expect(serverSignal?.aborted).toBe(true));
      gate.resolve();
      rebuildingSpy.mockRestore();
      await vi.waitFor(() => expect(manager.residencyReport!().pinsByReason?.['context-rebuild-action'] ?? 0).toBe(0));
      const quiescence = main.accessor.get(IAgentLoopService).tryAcquireQuiescence();
      expect(quiescence).toBeDefined();
      await quiescence!.dispose();
      expect(await agent.contextRebuildControl()).toMatchObject({ outcome: 'partial', rebuilt: ['instructions'], error: 'Context rebuild was cancelled.' });
    } finally {
      reload.mockRestore();
      await manager.close(created.id);
      await klient.close();
    }
  });

  it('applies real session MCP selection over HTTP and rebuilds without bypassing plugin master denial', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const mcp = await startInProcessSseMcpServer();
    const pluginDir = await mkdtemp(join(tmpdir(), 'kap-session-mcp-plugin-'));
    let sessionId: string | undefined;
    const callPlugin = async (path: string, body: unknown = {}) => {
      const response = await fetch(`${endpoint}/api/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await response.json() as { code: number; msg: string; data: { fingerprint?: string } };
      expect(result.code, result.msg).toBe(0);
      return result;
    };
    try {
      await klient.global.mcp.add({ server: { name: 'selection-disabled', transport: 'sse', url: mcp.url, enabled: false } });
      const created = await klient.global.sessions.create({ workDir: homeDir, title: 'MCP selection proof' });
      sessionId = created.id;
      if (klient.rest === undefined) throw new Error('HTTP client must expose its REST facade');
      await klient.rest.sessions.updateProfile(created.id, { agent_config: { permission_mode: 'manual' } });
      const agent = klient.session(created.id).agent('main');
      await agent.getUsage();
      await agent.appendContext({ role: 'user', content: [{ type: 'text', text: 'preserve MCP proof history' }], toolCalls: [] });
      const locator = { source: 'global' as const, name: 'selection-disabled' };
      expect(await agent.listMcpSessionCapabilities()).toContainEqual(expect.objectContaining({
        runtimeName: locator.name, override: 'inherit', connection: 'disabled',
      }));
      expect(await agent.setMcpSessionOverride({ locator, override: 'on' })).toMatchObject({
        override: 'on', connection: 'connected',
      });
      expect((await agent.getMcpServers()).find((entry) => entry.name === locator.name)?.status).toBe('connected');
      await agent.setMcpSessionOverride({ locator, override: 'off' });
      expect(await agent.listMcpSessionCapabilities()).toContainEqual(expect.objectContaining({
        runtimeName: locator.name, override: 'off', connection: 'disabled',
      }));
      await klient.global.mcp.add({ server: { name: 'selection-new', transport: 'sse', url: mcp.url, enabled: true } });
      const before = await agent.getContext();
      const rebuild = await agent.rebuildContext();
      expect(rebuild).toMatchObject({ rebuilt: expect.arrayContaining(['mcp']) });
      expect(await agent.getContext()).toEqual(before);
      const rebuilt = await agent.listMcpSessionCapabilities();
      expect(rebuild.readiness.mcp).toEqual(rebuilt.map(({ runtimeName, connection, error }) => ({ runtimeName, connection, error })));
      expect(rebuilt).toContainEqual(expect.objectContaining({ runtimeName: 'selection-new', connection: 'connected' }));
      expect(rebuilt).toContainEqual(expect.objectContaining({ runtimeName: locator.name, override: 'off', connection: 'disabled' }));
      expect((await agent.getMcpServers()).find((entry) => entry.name === 'selection-new')?.status).toBe('connected');
      await writeFile(join(pluginDir, 'kimi.plugin.json'), JSON.stringify({
        name: 'selection-denied', version: '1.0.0',
        mcpServers: { echo: { transport: 'sse', url: mcp.url } },
      }));
      const preview = await callPlugin('plugins:preview', { source: pluginDir });
      await callPlugin('plugins', { source: pluginDir, fingerprint: preview.data.fingerprint, consent: true });
      await callPlugin('plugins/selection-denied:disable');
      const plugin = (await klient.global.mcp.list({ cwd: homeDir })).find((entry) => entry.source === 'plugin' && entry.plugin?.id === 'selection-denied');
      expect(plugin).toBeDefined();
      if (plugin === undefined) throw new Error('Plugin MCP source was not registered');
      await expect(agent.setMcpSessionOverride({
        locator: { source: 'plugin', pluginId: 'selection-denied', serverName: 'echo' }, override: 'on',
      })).rejects.toMatchObject({
        code: 40001,
        message: 'MCP server locator plugin:selection-denied:echo is disabled by its plugin source',
      });
    } finally {
      if (sessionId !== undefined) await server.core.accessor.get(ISessionManager).close(sessionId);
      await callPlugin('plugins/selection-denied:remove').catch(() => undefined);
      await klient.global.mcp.remove({ name: 'selection-disabled' }).catch(() => undefined);
      await klient.global.mcp.remove({ name: 'selection-new' }).catch(() => undefined);
      await klient.close();
      await mcp.close();
      await rm(pluginDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('projects a deterministic observed executor catalog through the production HTTP route', async () => {
    const registry = server.core.accessor.get(IAgentExecutorRegistry);
    const descriptor = registry.list().find((entry) => entry.protocol !== 'native');
    if (descriptor === undefined || registry.recordExecutorCapabilityCatalog === undefined) throw new Error('Executor catalog producer is required');
    registry.recordExecutorCapabilityCatalog({
      executorId: descriptor.id, descriptorRevision: descriptor.revision,
      version: descriptor.version, source: 'negotiated', provenance: 'acp_negotiation', observedAt: Date.now(),
      models: { state: 'ready', values: ['fixture/model-a', 'fixture/model-b'] },
      thinkingLevels: { state: 'ready', values: ['low', 'high'] },
      context: { state: 'ready', contextWindow: 128_000, maxInputTokens: 120_000, maxOutputTokens: 8_000, compactionThreshold: 0.8 },
      controls: {
        modelSwitch: { advertised: true, applicability: 'fresh_binding', applyState: 'applied' },
        thinkingSwitch: { advertised: true, applicability: 'fresh_binding', applyState: 'applied' },
        manualCompact: { advertised: false, applicability: 'unsupported', applyState: 'unsupported' },
      },
    });
    const response = await fetch(`${endpoint}/api/executors/${encodeURIComponent(descriptor.id)}/models`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(200);
    const envelope = await response.json() as { code: number; data: Record<string, unknown> };
    expect(envelope.code).toBe(0);
    expect(envelope.data).toMatchObject({
      executor_id: descriptor.id,
      source: 'negotiated',
      provenance: 'acp_negotiation',
      effective: {
        models: { state: 'ready', values: ['fixture/model-a', 'fixture/model-b'] },
        thinking_levels: { state: 'ready', values: ['low', 'high'] },
        context: { state: 'ready', context_window: 128_000, max_input_tokens: 120_000, max_output_tokens: 8_000 },
        controls: {
          model_switch: { advertised: true, applicability: 'fresh_binding', apply_state: 'applied' },
          thinking_switch: { advertised: true, applicability: 'fresh_binding', apply_state: 'applied' },
          manual_compact: { advertised: false, applicability: 'unsupported', apply_state: 'unsupported' },
        },
      },
    });
    expect(envelope.data['executor_version']).toBe(descriptor.version);
  });

  it('sets a subagent effort through the authenticated klient route and rejects unsupported values', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const modelId = 'effort-route-model';
    try {
      await klient.global.kosong.addProvider({
        id: modelId,
        model: modelId,
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:1',
        maxContextSize: 1000,
        auth: { method: 'api-key', apiKey: 'test-key' },
      });
      const models = server.core.accessor.get(IModelService);
      await models.set(modelId, {
        ...models.get(modelId),
        capabilities: ['thinking'],
        supportEfforts: ['low', 'high'],
      });
      const created = await klient.global.sessions.create({ workDir: homeDir });
      const session = await resumeSessionById(server.core.accessor, created.id);
      if (session === undefined) throw new Error('session must be live');
      const child = await session.accessor.get(IAgentLifecycleService).create({
        agentId: 'effort-route-child',
        binding: { profile: 'agent', model: modelId, thinking: 'low' },
      });
      const agent = klient.session(created.id).agent(child.id);

      await expect(agent.setEffort('high')).resolves.toEqual({ effort: 'high' });
      await expect(agent.getThinking()).resolves.toBe('high');
      await expect(agent.setEffort('unsupported')).rejects.toThrow(/not supported/);
      await expect(agent.getThinking()).resolves.toBe('high');
    } finally {
      await klient.global.kosong.removeProvider(modelId);
      await klient.close();
    }
  });

  it('returns a public RPC error envelope for malformed procedures', async () => {
    const response = await fetch(`${endpoint}/api/klient/call`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ procedure: { scope: 'core' }, params: {} }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ code: 40001, data: null });
  });

  it.each([
    ['sessionManager', 'list', []],
    ['workspaceInstanceManager', 'getOrCreate', [{ workspaceId: 'wd_example' }]],
    ['bootstrapService', 'platform', ['unexpected']],
  ])('rejects raw procedure %s.%s outside the contract boundary', async (service, method, params) => {
    const response = await fetch(`${endpoint}/api/klient/call`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        procedure: { scope: 'core', service, method },
        params,
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ code: 40001, data: null });
  });

  it('delivers facade events over the authenticated websocket', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const changes: unknown[] = [];
    const subscription = klient.events.on('config.changed', (event) => changes.push(event));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = await klient.global.config.inspect('requestIdentity');
    try {
      await klient.global.config.replace({
        domain: 'requestIdentity',
        value: { overrides: { client: { userAgent: 'host' } } },
      });
      await vi.waitFor(() => {
        expect(changes.length).toBeGreaterThan(0);
      });
    } finally {
      await klient.global.config.replace({
        domain: 'requestIdentity',
        value: before.userValue,
      });
      subscription.dispose();
      await klient.close();
    }
  });

  it('rejects an unnegotiated old view attach and old klient REST transcript reads before seeding', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const created = await klient.global.sessions.create({ workDir: homeDir, title: 'Coverage negotiation' });
    const page = await fetch(`${endpoint}/api/klient/session-view/${created.id}/transcript?agent_id=main`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(await page.json()).toMatchObject({ code: 40001, data: null, msg: expect.stringContaining('upgrade Kiki') });
    const catchUp = await fetch(`${endpoint}/api/klient/session-view/${created.id}/transcript/catch-up?agent_id=main&since_seq=0`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(await catchUp.json()).toMatchObject({ code: 40001, data: null });
    const socket = new WebSocket(`${endpoint.replace(/^http/u, 'ws')}/api/klient/events`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    try {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
      const result = new Promise<unknown>((resolve, reject) => {
        socket.once('message', (raw) => {
          try { resolve(JSON.parse(rawToString(raw))); } catch (error) { reject(error); }
        });
        socket.once('error', reject);
      });
      socket.send(JSON.stringify({ type: 'view_attach', id: 'old-view', sessionId: created.id,
        data: { generation: 1, input: { sessionCursor: { seq: 0 }, transcriptGrades: { main: 'delta' } } } }));
      expect(await result).toMatchObject({ type: 'view_error', id: 'old-view', code: 40001,
        msg: expect.stringContaining('upgrade Kiki') });
    } finally { socket.close(); await klient.close(); }
  });

  it('shares a resumable session view across two authenticated clients', async () => {
    const clients = [0, 1].map(() => createKlient({ endpoint, token: TOKEN, WebSocket: WebSocket as unknown as typeof globalThis.WebSocket }));
    const subscriptions: Array<{ close(): void; restart(): void }> = [];
    try {
      const created = await clients[0]!.global.sessions.create({ workDir: homeDir, title: 'Shared view' });
      const snapshots = await Promise.all(clients.map((client) => client.session(created.id).view.snapshot()));
      expect(snapshots[0]!.session.id).toBe(created.id);
      expect(snapshots[1]!.epoch).toBe(snapshots[0]!.epoch);
      const page = await clients[0]!.session(created.id).view.transcript.page({ agentId: 'main', pageSize: 20 });
      expect(page).toMatchObject({ session_id: created.id, agent_id: 'main', coverage: { kind: 'full', hasMoreOlder: false } });
      expect(page.cursor?.epoch).toBeTruthy();
      const catchUp = await clients[1]!.session(created.id).view.transcript.catchUp({ agentId: 'main', since: page.cursor!, grade: 'delta' });
      expect(catchUp).toMatchObject({ session_id: created.id, complete: true, epoch: page.cursor!.epoch });
      const signals: SessionViewSignal[][] = [[], []];
      clients.forEach((client, index) => {
        const snapshot = snapshots[index]!;
        subscriptions.push(client.session(created.id).view.subscribe({
          sessionCursor: { seq: snapshot.as_of_seq, epoch: snapshot.epoch },
          transcriptGrades: { '*': 'turn', main: 'delta' },
        }, (signal) => signals[index]!.push(signal)));
      });
      await vi.waitFor(() => { for (const received of signals) expect(received.some((signal) => signal.type === 'ready')).toBe(true); });
      for (const received of signals) {
        const resets = received.filter((signal) => signal.type === 'transcript' && signal.event.type === 'transcript.reset');
        expect(resets).toHaveLength(1);
        expect(resets[0]).toMatchObject({ event: { coverage: { kind: 'full', hasMoreOlder: false } } });
        expect(received.some((signal) => signal.type === 'protocolError')).toBe(false);
      }
      subscriptions[0]!.restart();
      await vi.waitFor(() => expect(signals[0]!.filter((signal) => signal.type === 'ready')).toHaveLength(2));
    } finally {
      for (const subscription of subscriptions) subscription.close();
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  it('round-trips a file whose JSON request exceeds Fastify default bodyLimit', async () => {
    const klient = createKlient({ endpoint, token: TOKEN });
    const bytes = new Uint8Array(900 * 1024);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
    expect(Math.ceil(bytes.length / 3) * 4).toBeGreaterThan(1 << 20);
    let fileId: string | undefined;
    try {
      const meta = await klient.global.files.save({
        data: bytes,
        filename: 'large-conformance.bin',
        mimeType: 'application/octet-stream',
      });
      fileId = meta.id;
      expect(meta.size).toBe(bytes.length);
      const downloaded = await klient.global.files.get(meta.id);
      expect(downloaded.data.length).toBe(bytes.length);
      expect(Buffer.from(downloaded.data).equals(Buffer.from(bytes))).toBe(true);
    } finally {
      if (fileId !== undefined) await klient.global.files.delete(fileId);
      await klient.close();
    }
  });
});

describe('klient HTTP stream cancellation', () => {
  it.each(['stream_cancel', 'disconnect', 'server_close'] as const)(
    'calls iterator.return immediately on %s and drops late chunks',
    async (mode) => {
      let resolveNext: ((result: IteratorResult<unknown>) => void) | undefined;
      const next = vi.fn(
        () =>
          new Promise<IteratorResult<unknown>>((resolve) => {
            resolveNext = resolve;
          }),
      );
      const returnIterator = vi.fn(async () => ({ done: true as const, value: undefined }));
      const iterator: AsyncIterator<unknown> = { next, return: returnIterator };
      const scope = {
        accessor: {
          get: <T>() =>
            ({
              getRequester: () => ({
                request: () => ({
                  [Symbol.asyncIterator]: () => iterator,
                }),
              }),
            }) as T,
        },
      } as unknown as Scope;
      const app = Fastify({ logger: false });
      const wss = registerKlientHttp(app, scope);
      app.server.on('upgrade', (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, (upgraded) => {
          wss.emit('connection', upgraded, req);
        });
      });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      if (typeof address !== 'object' || address === null) throw new Error('missing address');
      const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/klient/events`);
      const messages: Record<string, unknown>[] = [];
      client.on('message', (data) => {
        messages.push(JSON.parse(rawToString(data)) as Record<string, unknown>);
      });
      let appClosed = false;
      try {
        await new Promise<void>((resolve, reject) => {
          client.once('open', () => {
            resolve();
          });
          client.once('error', reject);
        });
        client.send(
          JSON.stringify({
            type: 'stream',
            id: 'stream-1',
            scope: 'core',
            service: 'modelResolver',
            method: 'generate',
            arg: ['test-model', { systemPrompt: '', messages: [] }],
          }),
        );
        await vi.waitFor(() => {
          expect(next).toHaveBeenCalledTimes(1);
        });
        if (mode === 'stream_cancel') {
          client.send(JSON.stringify({ type: 'stream_cancel', id: 'stream-1' }));
        } else if (mode === 'disconnect') {
          client.terminate();
        } else {
          await app.close();
          appClosed = true;
        }
        await vi.waitFor(() => {
          expect(returnIterator).toHaveBeenCalledTimes(1);
        });
        resolveNext?.({ done: false, value: { type: 'text', text: 'late' } });
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(messages.some((frame) => frame['type'] === 'stream_data')).toBe(false);
      } finally {
        client.terminate();
        if (!appClosed) await app.close();
      }
    },
  );
});

it('names the failing procedure in unexpected klient HTTP and stream failure logs without their message', async () => {
  const failure = Object.assign(new Error('example private detail'), { code: 'EXAMPLE_CODE' });
  const scope = { accessor: { get: <T>() => ({
    getRequester: () => ({ request: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => { throw failure; } }) }) }),
    get: () => { throw failure; }, list: () => { throw failure; },
  }) as T } } as unknown as Scope;
  const lines: Record<string, unknown>[] = [];
  const app = Fastify({ logger: { level: 'error', stream: { write: (line: string) => { lines.push(JSON.parse(line) as Record<string, unknown>); } } } });
  const wss = registerKlientHttp(app, scope);
  app.server.on('upgrade', (req, socket, head) => { wss.handleUpgrade(req, socket, head, (upgraded) => { wss.emit('connection', upgraded, req); }); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (typeof address !== 'object' || address === null) throw new Error('missing address');
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/klient/events`);
  try {
    await new Promise<void>((resolve, reject) => { client.once('open', () => { resolve(); }); client.once('error', reject); });
    client.send(JSON.stringify({ type: 'stream', id: 'stream-1', scope: 'core', service: 'modelResolver', method: 'generate', arg: ['example-model', { systemPrompt: '', messages: [] }] }));
    await vi.waitFor(() => expect(lines.some((line) => line['msg'] === 'klient websocket operation failed')).toBe(true));
    const stream = lines.find((line) => line['msg'] === 'klient websocket operation failed');
    expect(stream).toMatchObject({ request_id: 'stream-1', event_type: 'stream_error', scope: 'core', service: 'modelResolver', method: 'generate', error: { name: 'Error', code: 'EXAMPLE_CODE' } });
    const response = await fetch(`http://127.0.0.1:${address.port}/api/klient/call`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ procedure: { scope: 'core', service: 'workspaceService', method: 'list' }, params: [] }) });
    expect(response.status).toBe(200);
    const http = lines.find((line) => line['msg'] === 'klient http call failed');
    expect(http).toMatchObject({ event_type: 'klient_call_failed', scope: 'core', service: 'workspaceService', method: 'list', error: { name: 'Error', code: 'EXAMPLE_CODE' } });
    expect(JSON.stringify(lines)).not.toContain('example private detail');
  } finally { client.terminate(); await app.close(); }
});

it('includes bounded diagnostic message for native TypeError in klient websocket failure logs', async () => {
  const failure = new TypeError("Cannot read properties of undefined (reading 'stepId')");
  const scope = { accessor: { get: <T>() => ({
    getRequester: () => ({ request: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => { throw failure; } }) }) }),
  }) as T } } as unknown as Scope;
  const lines: Record<string, unknown>[] = [];
  const app = Fastify({ logger: { level: 'error', stream: { write: (line: string) => { lines.push(JSON.parse(line) as Record<string, unknown>); } } } });
  const wss = registerKlientHttp(app, scope);
  app.server.on('upgrade', (req, socket, head) => { wss.handleUpgrade(req, socket, head, (upgraded) => { wss.emit('connection', upgraded, req); }); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (typeof address !== 'object' || address === null) throw new Error('missing address');
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/klient/events`);
  try {
    await new Promise<void>((resolve, reject) => { client.once('open', () => { resolve(); }); client.once('error', reject); });
    client.send(JSON.stringify({ type: 'stream', id: 'stream-te', scope: 'core', service: 'modelResolver', method: 'generate', arg: ['example-model', { systemPrompt: '', messages: [] }] }));
    await vi.waitFor(() => expect(lines.some((line) => line['msg'] === 'klient websocket operation failed')).toBe(true));
    const entry = lines.find((line) => line['msg'] === 'klient websocket operation failed');
    expect(entry).toMatchObject({
      request_id: 'stream-te',
      event_type: 'stream_error',
      error: { name: 'TypeError', message: "Cannot read properties of undefined (reading 'stepId')" },
    });
  } finally { client.terminate(); await app.close(); }
});

it('sends protocol WebSocket pings, keeps connection alive on protocol pong frames, and uses 90s default silence timeout', async () => {
  expect(KLIENT_WS_SILENCE_TIMEOUT_MS).toBe(90_000);
  const scope = { accessor: { get: <T>() => ({}) as T } } as unknown as Scope;
  const app = Fastify({ logger: false });
  const wss = registerKlientHttp(app, scope, { heartbeatIntervalMs: 40, silenceTimeoutMs: 120 });
  app.server.on('upgrade', (req, socket, head) => { wss.handleUpgrade(req, socket, head, (upgraded) => { wss.emit('connection', upgraded, req); }); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (typeof address !== 'object' || address === null) throw new Error('missing address');
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/klient/events`);
  let pingCount = 0;
  let closed = false;
  client.on('ping', () => { pingCount += 1; });
  client.on('close', () => { closed = true; });
  try {
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => { resolve(); });
      client.once('error', reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(pingCount).toBeGreaterThanOrEqual(3);
    expect(closed).toBe(false);
    expect(client.readyState).toBe(WebSocket.OPEN);
  } finally {
    client.terminate();
    await app.close();
  }
});
