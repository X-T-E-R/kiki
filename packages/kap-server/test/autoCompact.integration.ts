import { appendFile, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AutoCompactStatus, AutoCompactWriteResult, ContextStrategyStatus } from '@kiki/protocol';
import { getLiveSessionById, IAgentContextMemoryService, IAgentLifecycleService, IAgentProfileService, IConfigService, ISessionManager } from '@kiki/agent-core-v2';
import { ErrorCode } from '@kiki/protocol';
import { autoCompactOverrideKey } from '@kiki/agent-core-v2/agent/fullCompaction/autoCompactOps';
import { IAgentStateService } from '@kiki/agent-core-v2/agent/state/agentState';

import { type RunningServer, startServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authHeaders } from './helpers/auth';

interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
}

const config = [
  'default_model = "test"',
  '[providers.openai]',
  'type = "openai"',
  'api_key = "sk-test"',
  '[models.test]',
  'provider = "openai"',
  'model = "test"',
  'max_context_size = 550000',
  '[models.small]',
  'provider = "openai"',
  'model = "small"',
  'max_context_size = 200000',
  '[loop_control]',
  'compaction_trigger_ratio = 0.85',
  'compaction_soft_context_size = 0',
  '',
].join('\n');

describe('automatic compaction REST contract', () => {
  let home: string;
  let server: RunningServer | undefined;
  let base: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-autocompact-'));
    await writeFile(join(home, 'config.toml'), config);
    await mkdir(join(home, 'agents'), { recursive: true });
    await writeFile(join(home, 'agents', 'custom.md'), '---\nname: custom\ndescription: Custom agent\n---\n\nYou are helpful.\n');
    await writeFile(join(home, 'agents', 'choice.md'), '---\nname: choice\ndescription: Explicit choice\ncontext_strategy: summarize\n---\n\nYou are helpful.\n');
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0,
      homeDir: home, logLevel: 'silent',
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  async function request<T>(path: string, method = 'GET', body?: unknown): Promise<Envelope<T>> {
    const init: RequestInit = {
      method, headers: authHeaders(server!, body === undefined ? {} : { 'content-type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    };
    const response = await fetch(`${base}${path}`, init);
    expect(response.status).toBe(200);
    return response.json() as Promise<Envelope<T>>;
  }

  async function create(profile = 'agent'): Promise<string> {
    const result = await request<{ id: string }>('/api/sessions', 'POST', {
      metadata: { cwd: home }, agent_config: { profile, model: 'test' },
    });
    expect(result.code, result.msg).toBe(0);
    return result.data.id;
  }

  it('accepts a 95% session override without changing the inherited reserve ceiling', async () => {
    const id = await create();
    const path = `/api/sessions/${id}/agents/main/auto-compact`;
    const chosen = await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 522_500 });
    expect(chosen.code, chosen.msg).toBe(0);
    expect(chosen.data).toMatchObject({
      effective: { source: 'session', tokens: 522_500, reservedContextTokens: 50_000 },
      default: { source: 'legacy', tokens: 467_500 },
    });
    expect((await request<AutoCompactStatus>(path)).data.tokens).toBe(522_500);
    expect((await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 550_000 })).data.effective.tokens).toBe(522_500);
    const saved = await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 522_500, save: 'model' });
    expect(saved.data).toMatchObject({
      overrideCleared: false,
      effective: { source: 'session', tokens: 522_500 },
      default: { source: 'model', tokens: 500_000 },
    });
    const reset = await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: null });
    expect(reset.data.effective).toMatchObject({ source: 'model', tokens: 500_000 });
  });

  it('persists a per-model session override and promotes model and global defaults', async () => {
    const id = await create();
    const path = `/api/sessions/${id}/agents/main/auto-compact`;
    const initial = await request<AutoCompactStatus>(path);
    expect(initial.data).toMatchObject({ source: 'legacy', tokens: 467_500, effectiveMaxContextTokens: 550_000 });

    const chosen = await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 400_000 });
    expect(chosen.data.effective).toMatchObject({ source: 'session', tokens: 400_000 });
    const invalid = await request<unknown>(path, 'PATCH', { tokens: '73%' });
    expect(invalid.code).not.toBe(0);
    expect((await request<AutoCompactStatus>(path)).data.tokens).toBe(400_000);

    const model = await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 400_000, save: 'model' });
    expect(model.data).toMatchObject({ savedAs: 400_000, overrideCleared: true, effective: { source: 'model', tokens: 400_000 } });
    expect(await readFile(join(home, 'config.toml'), 'utf8')).toContain('auto_compact = 400000');
    const models = await request<{ items: Array<{ id: string; auto_compact?: number }> }>('/api/models');
    expect(models.data.items.find((item) => item.id === 'test')).toMatchObject({ auto_compact: 400_000 });

    const global = await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 420_000, save: 'global' });
    expect(global.data).toMatchObject({ savedAs: '76.36363636%', overrideCleared: false, effective: { source: 'session', tokens: 420_000 }, default: { source: 'model', tokens: 400_000 } });
    const migrated = await readFile(join(home, 'config.toml'), 'utf8');
    expect(migrated).toContain('auto_compact = "76.36363636%"');
    expect(migrated).not.toContain('compaction_trigger_ratio');
    expect(migrated).not.toContain('compaction_soft_context_size');
    await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: null });
    expect((await request<AutoCompactStatus>(path)).data).toMatchObject({ source: 'model', tokens: 400_000 });
  });

  it('restores separate model overrides after switching models and restarting the server', async () => {
    const id = await create();
    const path = `/api/sessions/${id}/agents/main/auto-compact`;
    expect((await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 350_000 })).data.effective.source).toBe('session');
    const switched = await request<unknown>(`/api/sessions/${id}/profile`, 'POST', { agent_config: { model: 'small' } });
    expect(switched.code, switched.msg).toBe(0);
    expect((await request<AutoCompactStatus>(path)).data).toMatchObject({ source: 'legacy', tokens: 150_000 });
    expect((await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 120_000 })).data.effective).toMatchObject({ source: 'session', tokens: 120_000 });
    await server?.close();
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
    base = `http://127.0.0.1:${server.port}`;
    const resumed = await request<unknown>(`/api/sessions/${id}`);
    expect(resumed.code, resumed.msg).toBe(0);
    expect((await request<AutoCompactStatus>(path)).data).toMatchObject({ source: 'session', tokens: 120_000 });
    const switchedBack = await request<unknown>(`/api/sessions/${id}/profile`, 'POST', { agent_config: { model: 'test' } });
    expect(switchedBack.code, switchedBack.msg).toBe(0);
    expect((await request<AutoCompactStatus>(path)).data).toMatchObject({ source: 'session', tokens: 350_000 });
  });

  async function findAgentWire(sessionId: string): Promise<string> {
    const sessionsRoot = join(home, 'sessions');
    for (const workspace of await readdir(sessionsRoot)) {
      const wirePath = join(sessionsRoot, workspace, sessionId, 'agents', 'main', 'wire.jsonl');
      if (await stat(wirePath).then(() => true, () => false)) return wirePath;
    }
    throw new Error(`wire.jsonl for session ${sessionId} not found`);
  }

  it('folds wire-tail overrides appended after the replay checkpoint into cold observe reads', async () => {
    const id = await create();
    await server!.core.accessor.get(ISessionManager).close(id);
    const wirePath = await findAgentWire(id);
    expect(await readFile(wirePath, 'utf8')).toContain('"type"');
    const now = Date.now();
    await appendFile(wirePath, [
      JSON.stringify({ type: 'auto_compact.override_changed', time: now, modelId: 'test', tokens: 310_000 }),
      JSON.stringify({ type: 'context_strategy.override_changed', time: now + 1, strategy: 'fresh' }),
      '',
    ].join('\n'));
    await server?.close();
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
    base = `http://127.0.0.1:${server.port}`;
    const autoCompact = await request<AutoCompactStatus>(`/api/sessions/${id}/agents/main/auto-compact?observe=true`);
    expect(autoCompact.code, autoCompact.msg).toBe(0);
    expect(autoCompact.data).toMatchObject({ source: 'session', tokens: 310_000 });
    const strategy = await request<ContextStrategyStatus>(`/api/sessions/${id}/agents/main/context-strategy?observe=true`);
    expect(strategy.code, strategy.msg).toBe(0);
    expect(strategy.data).toMatchObject({ strategy: 'fresh', source: 'session' });
  });

  it.each([
    { source: 'default', strategy: 'summarize' },
    { source: 'global', strategy: 'auto' },
    { source: 'model', strategy: 'fresh' },
    { source: 'profile', strategy: 'summarize' },
  ] as const)('resolves $source context strategy for main, branch and worker while live and cold', async ({ source, strategy }) => {
    const core = server!.core;
    if (source !== 'default') {
      await core.accessor.get(IConfigService).set('loopControl', { contextStrategy: 'auto', subagentContextStrategy: 'fresh', relayShadow: true });
    }
    if (source === 'model' || source === 'profile') {
      const model = await request<{ revision: string }>('/api/models/test');
      const updated = await request('/api/models/test', 'PATCH', { base_revision: model.data.revision, context_strategy: 'fresh' });
      expect(updated.code, updated.msg).toBe(0);
    }
    const profile = source === 'profile' ? 'choice' : 'custom';
    const id = await create(profile);
    const branch = await request<{ agent_id: string }>(`/api/sessions/${id}:branch`, 'POST', {});
    expect(branch.code, branch.msg).toBe(0);
    const live = getLiveSessionById(core.accessor, id)!;
    const worker = await live.accessor.get(IAgentLifecycleService).create({
      delegator: { kind: 'agent', agentId: 'main' }, binding: { profile, model: 'test' },
    });
    const path = (agentId: string) => `/api/sessions/${id}/agents/${agentId}/context-strategy`;
    const observe = () => Promise.all(['main', branch.data.agent_id, worker.id].map(async (agentId) => {
      const result = await request<ContextStrategyStatus>(`${path(agentId)}?observe=true`);
      expect(result.code, result.msg).toBe(0);
      return result.data;
    }));
    const conversation = { strategy, source, shadow: source !== 'default' };
    const workerChoice = source === 'default' || source === 'global'
      ? { strategy: source === 'default' ? 'summarize' : 'fresh', source: 'subagent', shadow: source !== 'default' }
      : conversation;
    const expected = [conversation, conversation, workerChoice];
    expect.soft(await observe()).toEqual(expected);
    expect((await request(path(branch.data.agent_id), 'PATCH', { strategy: 'fresh' })).code).toBe(40001);
    await core.accessor.get(ISessionManager).close(id);
    expect(await observe()).toEqual(expected);
    expect(getLiveSessionById(core.accessor, id)).toBeUndefined();
  });

  it('keeps a child Agent override separate even when it uses the parent model', async () => {
    const id = await create();
    const parentPath = `/api/sessions/${id}/agents/main/auto-compact`;
    await request<AutoCompactWriteResult>(parentPath, 'PATCH', { tokens: 330_000 });
    const live = getLiveSessionById(server!.core.accessor, id)!;
    const child = await live.accessor.get(IAgentLifecycleService).create({
      delegator: { kind: 'agent', agentId: 'main' },
      binding: { profile: 'custom', model: 'test' },
    });
    const childPath = `/api/sessions/${id}/agents/${child.id}/auto-compact`;
    expect((await request<AutoCompactStatus>(childPath)).data).toMatchObject({ source: 'legacy', tokens: 467_500 });
    expect((await request<AutoCompactWriteResult>(childPath, 'PATCH', { tokens: 300_000 })).data.effective).toMatchObject({ source: 'session', tokens: 300_000 });
    expect((await request<AutoCompactStatus>(parentPath)).data).toMatchObject({ source: 'session', tokens: 330_000 });
    const lifecycle = live.accessor.get(IAgentLifecycleService);
    await lifecycle.remove(child.id);
    expect(lifecycle.get(child.id)).toBeUndefined();
    const restored = await request<AutoCompactWriteResult>(childPath, 'PATCH', { tokens: 310_000 });
    expect(restored.code, restored.msg).toBe(0);
    expect(restored.data.effective).toMatchObject({ source: 'session', tokens: 310_000 });
    expect(lifecycle.get(child.id)!.accessor.get(IAgentProfileService).data().profileName).toBe('custom');
    await server!.core.accessor.get(ISessionManager).close(id);
    const cold = await request<AutoCompactWriteResult>(childPath, 'PATCH', { tokens: 320_000 });
    expect(cold.code, cold.msg).toBe(0);
    expect(cold.data.effective).toMatchObject({ source: 'session', tokens: 320_000 });
  });

  it('rejects automatic compaction when the session has no model and leaves config unchanged', async () => {
    const created = await request<{ id: string }>('/api/sessions', 'POST', { metadata: { cwd: home } });
    expect(created.code, created.msg).toBe(0);
    const path = `/api/sessions/${created.data.id}/agents/main/auto-compact`;
    const configBefore = await readFile(join(home, 'config.toml'), 'utf8');
    const profileBefore = await readFile(join(home, 'agents', 'custom.md'), 'utf8');
    const read = await request<AutoCompactStatus>(path);
    expect(read.code).toBe(40001);
    expect(read.msg).toContain('Model not set');
    expect(read.data).toBeNull();
    const live = getLiveSessionById(server!.core.accessor, created.data.id);
    expect(live?.accessor.get(IAgentLifecycleService).get('main')).toBeUndefined();
    for (const body of [
      { tokens: 400_000 },
      { tokens: null },
      { tokens: 400_000, save: 'model' as const },
      { tokens: 400_000, save: 'profile' as const },
      { tokens: 400_000, save: 'global' as const },
    ]) {
      const written = await request<unknown>(path, 'PATCH', body);
      expect(written.code, `${JSON.stringify(body)} ${written.msg}`).toBe(40001);
      expect(written.msg).toContain('Model not set');
      expect(written.data).toBeNull();
    }
    expect(await readFile(join(home, 'config.toml'), 'utf8')).toBe(configBefore);
    expect(await readFile(join(home, 'agents', 'custom.md'), 'utf8')).toBe(profileBefore);
    const agent = live?.accessor.get(IAgentLifecycleService).get('main');
    expect(agent?.accessor.get(IAgentProfileService).hasModel()).toBe(false);
    expect(agent?.accessor.get(IAgentStateService).get(autoCompactOverrideKey)).toEqual({});
    const models = await request<{ items: Array<{ id: string; auto_compact?: number }> }>('/api/models');
    expect(models.data.items.find((item) => item.id === 'test')?.auto_compact).toBeUndefined();
  });

  it('reloads a file-backed profile without overwriting its prompt or model config', async () => {
    const id = await create('custom');
    const path = `/api/sessions/${id}/agents/main/auto-compact`;
    const saved = await request<AutoCompactWriteResult>(path, 'PATCH', { tokens: 320_000, save: 'profile' });
    expect(saved.data).toMatchObject({ overrideCleared: true, effective: { source: 'profile', tokens: 320_000 } });
    const file = await readFile(join(home, 'agents', 'custom.md'), 'utf8');
    expect(file).toContain('auto_compact: 320000');
    expect(file).toContain('You are helpful.');
    expect((await request<AutoCompactStatus>(path)).data).toMatchObject({ source: 'profile', tokens: 320_000 });
  });

  it.each([
    { executor: 'codex-app-server', profileName: 'ext-codex' },
    { executor: 'agy-cli', profileName: 'ext-acp' },
  ] as const)(
    'rejects live/cold auto-compact reads, non-mutating PATCH writes, manual compact, and compact fork for external executor $executor',
    async ({ executor, profileName }) => {
      if (executor === 'agy-cli') {
        await mkdir(join(home, 'tools', 'agy-cli'), { recursive: true });
        await writeFile(join(home, 'tools', 'agy-cli', 'agy-cli-acp.mjs'), 'export {};\n');
      }
      const profilePath = join(home, 'agents', `${profileName}.md`);
      await writeFile(
        profilePath,
        `---\nname: ${profileName}\ndescription: External profile\nmain: true\nexecutor: ${executor}\nmodel_alias: test\n---\n\nExternal body.\n`,
      );
      await server?.close();
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0,
        homeDir: home, logLevel: 'silent',
      });
      base = `http://127.0.0.1:${server.port}`;

      const created = await request<{ id: string }>('/api/sessions', 'POST', {
        metadata: { cwd: home },
        agent_config: { profile: profileName, model: 'test' },
      });
      expect(created.code, created.msg).toBe(0);
      const id = created.data.id;
      const autoCompactPath = `/api/sessions/${id}/agents/main/auto-compact`;
      const configBefore = await readFile(join(home, 'config.toml'), 'utf8');
      const profileBefore = await readFile(profilePath, 'utf8');

      const liveRead = await request<AutoCompactStatus>(autoCompactPath);
      expect(liveRead.code).toBe(ErrorCode.VALIDATION_FAILED);
      const liveObserve = await request<AutoCompactStatus>(`${autoCompactPath}?observe=true`);
      expect(liveObserve.code).toBe(ErrorCode.VALIDATION_FAILED);

      for (const body of [
        { tokens: 300_000 },
        { tokens: 300_000, save: 'model' as const },
        { tokens: 300_000, save: 'profile' as const },
        { tokens: 300_000, save: 'global' as const },
      ]) {
        const patch = await request<unknown>(autoCompactPath, 'PATCH', body);
        expect(patch.code, `${JSON.stringify(body)} ${patch.msg}`).toBe(ErrorCode.VALIDATION_FAILED);
      }

      expect(await readFile(join(home, 'config.toml'), 'utf8')).toBe(configBefore);
      expect(await readFile(profilePath, 'utf8')).toBe(profileBefore);
      const models = await request<{ items: Array<{ id: string; auto_compact?: number }> }>('/api/models');
      expect(models.data.items.find((item) => item.id === 'test')?.auto_compact).toBeUndefined();

      const live = getLiveSessionById(server.core.accessor, id)!;
      const main = live.accessor.get(IAgentLifecycleService).get('main')!;
      expect(main.accessor.get(IAgentStateService).get(autoCompactOverrideKey)).toEqual({});
      const memory = main.accessor.get(IAgentContextMemoryService);
      memory.append(
        { role: 'user', content: [{ type: 'text', text: 'External user turn' }], toolCalls: [], origin: { kind: 'user' } },
        { role: 'assistant', content: [{ type: 'text', text: 'External assistant turn' }], toolCalls: [] },
      );

      const compactRes = await request<unknown>(`/api/sessions/${id}:compact`, 'POST', {});
      expect(compactRes.code).toBe(ErrorCode.COMPACTION_UNABLE);

      const compactFork = await request<unknown>(`/api/sessions/${id}:fork`, 'POST', { seed: 'compact', carry: { last: 0 } });
      expect(compactFork.code).toBe(ErrorCode.COMPACTION_UNABLE);

      const freshFork = await request<{ id: string }>(`/api/sessions/${id}:fork`, 'POST', { seed: 'fresh', carry: { last: 0 } });
      expect(freshFork.code, freshFork.msg).toBe(0);

      await server.core.accessor.get(ISessionManager).close(id);
      const coldObserve = await request<AutoCompactStatus>(`${autoCompactPath}?observe=true`);
      expect(coldObserve.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(getLiveSessionById(server.core.accessor, id)).toBeUndefined();
    },
  );
});
