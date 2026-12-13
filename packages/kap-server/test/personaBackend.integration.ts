import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IAgentLifecycleService, IAgentProfileRegistry, IAgentProfileService, IAtomicDocumentStore, IConfigService, IEventBus, IEventService, ISessionActivityView, ISessionIndex, ISessionManager, ISessionMetadata, IWorkspaceService, normalizeAgentProfile } from '@kiki/agent-core-v2';
import { TurnStarted } from '@kiki/agent-core-v2/agent/loop/turnEvents';
import { TurnEnded } from '@kiki/agent-core-v2/agent/loop/turnOps';
import { IBotService } from '@kiki/agent-core-v2/app/bot/bot';
import { IAgentExecutorRegistry, type AgentExecutorProvider } from '@kiki/agent-core-v2/app/agentExecutor/agentExecutor';
import { ICronTaskPersistence } from '@kiki/agent-core-v2/app/cron/cronTaskPersistence';
import { IRoomService } from '@kiki/agent-core-v2/app/room/room';
import { IPersonaStore } from '@kiki/agent-core-v2/app/persona/personaStore';
import { IThreadCommunicationService } from '@kiki/agent-core-v2/app/threadCommunication/threadCommunication';
import { SEND_PEER_THREAD_MESSAGE, peerSendCapability } from '@kiki/agent-core-v2/app/threadCommunication/peerThreadCapability';
import { type PersonaSummary, type Session, type SidebarSessionsPage } from '@kiki/protocol';
import { createKlient } from '@kiki/klient/http';
import { startServer, type RunningServer } from '../src/start';
import { authedFetch } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

interface Envelope<T> { code: number; msg: string; data: T }

describe('persona backend contracts', () => {
  let home: string;
  let server: RunningServer;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-persona-backend-'));
    await writeFile(join(home, 'config.toml'), [
      'default_model = "stub"', '[search]', 'enabled = false', '[providers.stub]', 'type = "openai"',
      'base_url = "http://127.0.0.1:9999"', 'api_key = "YOUR_API_KEY"',
      '[models.stub]', 'provider = "stub"', 'model = "stub"', 'max_context_size = 4000',
      '[models.other]', 'provider = "stub"', 'model = "other"', 'max_context_size = 4000',
    ].join('\n'));
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await server.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  async function request<T>(path: string, method = 'GET', body?: unknown): Promise<Envelope<T>> {
    const response = await authedFetch(server, `http://127.0.0.1:${server.port}`, `/api${path}`, {
      method, headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return await response.json() as Envelope<T>;
  }
  async function persona(id = 'example', homeWorkspace?: string) {
    return server.core.accessor.get(IPersonaStore).put({ id, name: id, description: `You are ${id}.`, homeWorkspace });
  }
  async function create(input: Record<string, unknown> = {}) {
    const result = await request<Session>('/sessions', 'POST', { persona: 'example', ...input });
    expect(result.code, result.msg).toBe(0);
    return result.data;
  }
  it('makes no-state summaries authoritative while keeping a missing daily pointer absent', async () => {
    await persona();
    const result = await request<PersonaSummary[]>('/personas');
    expect(result.code).toBe(0);
    expect(result.data[0]).toMatchObject({ pinned: false, hidden: false });
    expect(result.data[0]).not.toHaveProperty('homeSessionId');
  });
  it('projects cold canonical identity and filters conflicting legacy tags to one persona', async () => {
    await persona();
    await persona('other');
    const session = await create({ metadata: { cwd: home } });
    const handle = server.core.accessor.get(ISessionManager).get(session.id)!;
    await handle.accessor.get(ISessionMetadata).update({ custom: { bot_persona_id: 'other', room_persona_id: 'other' } });
    await server.core.accessor.get(ISessionManager).close(session.id);
    const listed = await request<{ items: Session[] }>('/sessions?persona=example&page_size=100');
    expect(listed.data.items.map((entry) => entry.id)).toContain(session.id);
    expect(listed.data.items.find((entry) => entry.id === session.id)?.agent_config.persona?.id).toBe('example');
    const other = await request<{ items: Session[] }>('/sessions?persona=other&page_size=100');
    expect(other.data.items).toEqual([]);
    expect(server.core.accessor.get(ISessionManager).get(session.id)).toBeUndefined();
  });
  it('projects legacy-only cold attribution without assigning conflicting metadata to two personas', async () => {
    await persona();
    await persona('other');
    const session = await create({ persona: undefined, metadata: { cwd: home } });
    await server.core.accessor.get(ISessionManager).get(session.id)!.accessor.get(ISessionMetadata).update({ custom: { bot_persona_id: 'example', room_persona_id: 'other' } });
    await server.core.accessor.get(ISessionManager).close(session.id);
    const own = await request<{ items: Session[] }>('/sessions?persona=example&page_size=100');
    expect(own.data.items[0]?.agent_config.persona?.id).toBe('example');
    expect((await request<{ items: Session[] }>('/sessions?persona=other&page_size=100')).data.items).toEqual([]);
  });
  it('resolves registered workspace ids as directories without changing existing conversations', async () => {
    const project = join(home, 'project');
    await mkdir(project);
    const workspace = await server.core.accessor.get(IWorkspaceService).createOrTouch(project);
    await persona('example', workspace.id);
    const session = await create();
    expect(session.metadata?.cwd).toBe(project);
    const saved = await request<import('@kiki/protocol').PersonaSnapshot>('/personas/example', 'PUT', { definition: { id: 'example', name: 'Example', description: 'Stored directory.', homeWorkspace: workspace.id } });
    expect(saved.code, saved.msg).toBe(0);
    expect(saved.data.definition.homeWorkspace).toBe(project);
    await persona('example', home);
    const old = await request<Session>(`/sessions/${session.id}`);
    expect(old.data.metadata?.cwd).toBe(session.metadata?.cwd);
  });
  it('keeps role defaults frozen across prompt rebuilding and only applies them explicitly', async () => {
    const original = await persona();
    const session = await create({ metadata: { cwd: home } });
    const profile = server.core.accessor.get(ISessionManager).get(session.id)!.accessor.get(IAgentLifecycleService).get('main')!.accessor.get(IAgentProfileService);
    const latest = await server.core.accessor.get(IPersonaStore).put({ ...original.definition, description: 'Updated persona instruction.' });
    await profile.rebuildPromptContext();
    expect(profile.data().personaRevision).toBe(original.revision);
    await profile.applyPersonaSettings();
    expect(profile.data().personaRevision).toBe(latest.revision);
    expect(profile.data().systemPrompt).toContain('Updated persona instruction.');
  });
  it('prepares persona updates through the external executor binding validator without launching an executor', async () => {
    const executor = server.core.accessor.get(IAgentExecutorRegistry);
    const provider: AgentExecutorProvider = {
      id: 'fixture-provider', protocol: 'fixture-external', validateOptions: (input) => input as Record<string, string | number | boolean>,
      validateBinding: (binding) => ({ ok: true, binding }), create: vi.fn(() => { throw new Error('External execution is not allowed in this fixture.'); }),
    };
    const resolve = executor.resolveExecutable.bind(executor);
    vi.spyOn(executor, 'resolveExecutable').mockImplementation(async (id, options) => id === 'fixture-external'
      ? { descriptor: { id, protocol: 'fixture-external', args: [], revision: 'fixture' }, options: provider.validateOptions(options ?? {}), provider }
      : resolve(id, options));
    const validate = executor.validateBinding.bind(executor);
    const validation = vi.spyOn(executor, 'validateBinding').mockImplementation((id, options, binding) => id === 'fixture-external'
      ? provider.validateBinding(binding) : validate(id, options, binding));
    const registration = server.core.accessor.get(IAgentProfileRegistry).register({ sourceId: 'external-persona-fixture', priority: 40,
      contribution: { profiles: [normalizeAgentProfile({ name: 'external', definitionId: 'fixture:external', description: 'External style', executor: 'fixture-external', modelAlias: 'external-model', systemPrompt: () => 'External work style.' })] },
    });
    try {
      const original = await server.core.accessor.get(IPersonaStore).put({ id: 'example', name: 'Example', description: 'Original external persona.', profile: 'external' });
      const session = await create({ metadata: { cwd: home } });
      const latest = await server.core.accessor.get(IPersonaStore).put({ ...original.definition, description: 'Latest external persona.' });
      const applied = await request<import('@kiki/protocol').SessionPersonaSettings>(`/sessions/${session.id}/persona-settings`, 'POST', {});
      expect(applied.code, applied.msg).toBe(0);
      expect(applied.data.boundRevision).toBe(latest.revision);
      expect(validation).toHaveBeenCalledWith('fixture-external', {}, expect.objectContaining({ modelAlias: 'external-model' }));
      expect(provider.create).not.toHaveBeenCalled();
    } finally { await registration.dispose(); }
  });
  it('records explicit equal-valued selections and changes work style without refreshing the persona', async () => {
    const registration = server.core.accessor.get(IAgentProfileRegistry).register({ sourceId: 'work-style-fixture', priority: 40,
      contribution: { profiles: [normalizeAgentProfile({ name: 'custom', definitionId: 'fixture:custom', description: 'Custom style', modelAlias: 'stub', tools: ['Read'], systemPrompt: () => 'Custom work style.' })] },
    });
    try {
      const original = await persona();
      const session = await create({ metadata: { cwd: home } });
      const profile = server.core.accessor.get(ISessionManager).get(session.id)!.accessor.get(IAgentLifecycleService).get('main')!.accessor.get(IAgentProfileService);
      const selected = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { profile: 'agent', model: 'stub', thinking: 'off' } });
      expect(selected.code, selected.msg).toBe(0);
      expect(profile.data().personaOverrides).toEqual({ profile: 'agent', model: 'stub', thinking: 'off' });
      await server.core.accessor.get(IPersonaStore).put({ ...original.definition, description: 'Should not implicitly apply.' });
      const switched = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { profile: 'custom' } });
      expect(switched.code, switched.msg).toBe(0);
      expect(profile.data()).toMatchObject({ personaId: 'example', personaRevision: original.revision, profileName: 'custom', personaOverrides: { profile: 'custom', model: 'stub', thinking: 'off' } });
      expect(profile.data().systemPrompt).not.toContain('Should not implicitly apply.');
    } finally { await registration.dispose(); }
  });
  it('preserves explicit override values and their sources through cold settings reads and clears them on restore defaults', async () => {
    const registration = server.core.accessor.get(IAgentProfileRegistry).register({ sourceId: 'persona-fixture', priority: 40,
      contribution: { profiles: [normalizeAgentProfile({ name: 'custom', definitionId: 'fixture:custom', description: 'Custom work style', modelAlias: 'stub', tools: ['Read'], systemPrompt: () => 'Custom work style.' })] },
    });
    try {
      const original = await persona();
      const session = await create({ metadata: { cwd: home }, agent_config: { profile: 'custom', model: 'stub', thinking: 'off' } });
      const latest = await server.core.accessor.get(IPersonaStore).put({ ...original.definition, profile: 'agent', modelAlias: 'other', description: 'Latest persona.' });
      await server.core.accessor.get(ISessionManager).close(session.id);
      const cold = await request<import('@kiki/protocol').SessionPersonaSettings>(`/sessions/${session.id}/persona-settings`);
      expect(cold.data).toMatchObject({ boundRevision: original.revision, latestRevision: latest.revision, hasUpdate: true, overrides: { profile: 'custom', model: 'stub', thinking: 'off' } });
      expect(server.core.accessor.get(ISessionManager).get(session.id)).toBeUndefined();
      const applied = await request<import('@kiki/protocol').SessionPersonaSettings>(`/sessions/${session.id}/persona-settings`, 'POST', {});
      expect(applied.code, applied.msg).toBe(0);
      expect(applied.data).toMatchObject({ boundRevision: latest.revision, hasUpdate: false, overrides: { profile: 'custom', model: 'stub', thinking: 'off' } });
      expect(applied.data).not.toHaveProperty('applied');
      expect(applied.data).not.toHaveProperty('reason');
      const profile = server.core.accessor.get(ISessionManager).get(session.id)!.accessor.get(IAgentLifecycleService).get('main')!.accessor.get(IAgentProfileService);
      expect(profile.data()).toMatchObject({ profileName: 'custom', profileDefinitionId: 'fixture:custom', modelAlias: 'stub', thinkingLevel: 'off' });
      const restored = await request<import('@kiki/protocol').SessionPersonaSettings>(`/sessions/${session.id}/persona-settings`, 'POST', { restoreDefaults: true });
      expect(restored.code, restored.msg).toBe(0);
      expect(restored.data.overrides).toEqual({});
      expect(profile.data()).toMatchObject({ profileName: 'agent', modelAlias: 'other', personaId: 'example' });
    } finally { await registration.dispose(); }
  });
  it('skips cold restoration when onlyIfLive is true and applies normally to live sessions', async () => {
    const original = await persona();
    const session = await create({ metadata: { cwd: home } });
    const latest = await server.core.accessor.get(IPersonaStore).put({ ...original.definition, description: 'Updated while cold.' });
    const manager = server.core.accessor.get(ISessionManager);
    await manager.close(session.id);
    expect(manager.get(session.id)).toBeUndefined();

    const acquireSpy = vi.spyOn(manager, 'acquire');
    const resumeSpy = vi.spyOn(manager, 'resume');
    try {
      const missing = await request<import('@kiki/protocol').SessionPersonaSettings>('/sessions/nonexistent-session/persona-settings', 'POST', { onlyIfLive: true });
      expect(missing.code).toBe(40401);
      expect(acquireSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();

      const skipped = await request<import('@kiki/protocol').SessionPersonaSettings>(`/sessions/${session.id}/persona-settings`, 'POST', { onlyIfLive: true });
      expect(skipped.code, skipped.msg).toBe(0);
      expect(skipped.data).toMatchObject({
        personaId: 'example',
        boundRevision: original.revision,
        latestRevision: latest.revision,
        hasUpdate: true,
        applied: false,
        reason: 'session_cold',
      });
      expect(manager.get(session.id)).toBeUndefined();
      expect(acquireSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();

      await manager.resume(session.id);
      acquireSpy.mockClear();
      resumeSpy.mockClear();

      const applied = await request<import('@kiki/protocol').SessionPersonaSettings>(`/sessions/${session.id}/persona-settings`, 'POST', { onlyIfLive: true });
      expect(applied.code, applied.msg).toBe(0);
      expect(applied.data).toMatchObject({
        personaId: 'example',
        boundRevision: latest.revision,
        latestRevision: latest.revision,
        hasUpdate: false,
        applied: true,
      });
      expect(applied.data.reason).toBeUndefined();
      expect(acquireSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
      const profile = manager.get(session.id)!.accessor.get(IAgentLifecycleService).get('main')!.accessor.get(IAgentProfileService);
      expect(profile.data().personaRevision).toBe(latest.revision);
    } finally {
      acquireSpy.mockRestore();
      resumeSpy.mockRestore();
    }
  });
  it('rejects busy updates and failed preparation without changing the committed binding, then applies after cancellation', async () => {
    const original = await persona();
    const session = await create({ metadata: { cwd: home } });
    const handle = server.core.accessor.get(ISessionManager).get(session.id)!;
    const agent = handle.accessor.get(IAgentLifecycleService).get('main')!;
    const profile = agent.accessor.get(IAgentProfileService);
    const old = profile.data();
    await server.core.accessor.get(IPersonaStore).put({ ...original.definition, modelAlias: 'missing-model' });
    await expect(profile.applyPersonaSettings()).rejects.toThrow();
    expect(profile.data()).toEqual(old);
    const latest = await server.core.accessor.get(IPersonaStore).put({ ...original.definition, description: 'Apply only when idle.' });
    agent.accessor.get(IEventBus).publish(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));
    expect(handle.accessor.get(ISessionActivityView).state().busy).toBe(true);
    const busy = await request(`/sessions/${session.id}/persona-settings`, 'POST', {});
    expect(busy.code).toBe(40001);
    expect(busy.msg).toMatch(/idle/);
    expect(profile.data().personaRevision).toBe(original.revision);
    agent.accessor.get(IEventBus).publish(new TurnEnded({ turnId: 1, reason: 'cancelled' }));
    expect(handle.accessor.get(ISessionActivityView).state().busy).toBe(false);
    const applied = await request(`/sessions/${session.id}/persona-settings`, 'POST', {});
    expect(applied.code, applied.msg).toBe(0);
    expect(profile.data().personaRevision).toBe(latest.revision);
  });
  it('rechecks busy admission after asynchronous preparation without committing the new persona', async () => {
    const original = await persona();
    const session = await create({ metadata: { cwd: home } });
    const agent = server.core.accessor.get(ISessionManager).get(session.id)!.accessor.get(IAgentLifecycleService).get('main')!;
    const profile = agent.accessor.get(IAgentProfileService);
    const old = profile.data();
    const store = server.core.accessor.get(IPersonaStore);
    await store.put({ ...original.definition, description: 'Prepared but not committed.' });
    const get = store.get.bind(store);
    vi.spyOn(store, 'get').mockImplementation(async (id) => {
      const value = await get(id);
      if (id === 'example') agent.accessor.get(IEventBus).publish(new TurnStarted({ turnId: 7, origin: { kind: 'user' } }));
      return value;
    });
    const rejected = await request(`/sessions/${session.id}/persona-settings`, 'POST', {});
    expect(rejected.code).toBe(40001);
    expect(rejected.msg).toMatch(/idle/);
    expect(profile.data()).toEqual(old);
    agent.accessor.get(IEventBus).publish(new TurnEnded({ turnId: 7, reason: 'cancelled' }));
  });
  it('claims the first daily conversation, preserves the winner and replaces only the pointer', async () => {
    await persona();
    const first = await create({ persona_home: true });
    expect(first.metadata?.cwd.replaceAll('\\', '/')).toBe(join(home, 'bots', 'example').replaceAll('\\', '/'));
    const store = server.core.accessor.get(IPersonaStore);
    expect((await store.getState('example')).homeSessionId).toBe(first.id);
    const next = await create({ persona_home: true, metadata: { cwd: home } });
    expect((await store.getState('example')).homeSessionId).toBe(first.id);
    const changed = await request(`/personas/example/home`, 'PUT', { sessionId: next.id });
    expect(changed.code, changed.msg).toBe(0);
    expect((await store.getState('example')).homeSessionId).toBe(next.id);
    expect(await server.core.accessor.get(ISessionIndex).get(first.id)).toBeDefined();
    await server.core.accessor.get(ISessionManager).close(next.id);
    expect((await request<{ homeSessionId: string }>('/personas/example/home', 'POST')).data.homeSessionId).toBe(next.id);
  });
  it('defaults an omitted persona delivery to message and keeps an explicit reply home', async () => {
    await persona();
    const config = server.core.accessor.get(IConfigService);
    expect(config.get<{ enabled: boolean }>('bot').enabled).toBe(false);
    const homes = await Promise.all([request<{ homeSessionId: string }>('/personas/example/home', 'POST'), request<{ homeSessionId: string }>('/personas/example/home', 'POST')]);
    expect(homes[0]?.code).toBe(0);
    expect(homes[0]?.data.homeSessionId).toBe(homes[1]?.data.homeSessionId);
    const homeId = homes[0]!.data.homeSessionId;
    const session = await request<Session>(`/sessions/${homeId}`);
    expect(session.data.delivery).toBe('message');
    await server.core.accessor.get(IPersonaStore).put({ id: 'reply-role', name: 'Reply', description: 'You are reply.', delivery: 'reply' });
    const replyHome = await request<{ homeSessionId: string }>('/personas/reply-role/home', 'POST');
    expect(replyHome.code, replyHome.msg).toBe(0);
    expect((await request<Session>(`/sessions/${replyHome.data.homeSessionId}`)).data.delivery).toBe('reply');
    expect(session.data.metadata).toMatchObject({ persona_home_managed: true, bot_persona_id: 'example' });
    expect(config.get<{ enabled: boolean }>('bot').enabled).toBe(false);
    const visible = await request('/personas/example/state', 'PATCH', { pinned: true, hidden: true });
    expect(visible.code).toBe(0);
    expect((await request<PersonaSummary[]>('/personas')).data[0]).toMatchObject({ pinned: true, hidden: true });
  });
  it('persists persona message, explicit reply, and ordinary reply across reopen', async () => {
    await persona();
    const implicit = await create({ metadata: { cwd: home } });
    expect(implicit.delivery).toBe('message');
    const manager = server.core.accessor.get(ISessionManager);
    await manager.close(implicit.id);
    expect((await request<Session>(`/sessions/${implicit.id}`)).data.delivery).toBe('message');
    const explicit = await create({ metadata: { cwd: home }, delivery: 'reply' });
    expect(explicit.delivery).toBe('reply');
    await manager.close(explicit.id);
    expect((await request<Session>(`/sessions/${explicit.id}`)).data.delivery).toBe('reply');
    const role = await request<Session>('/sessions', 'POST', {
      persona: 'example', metadata: { cwd: home }, delivery: 'reply',
    });
    expect(role.data.delivery).toBe('reply');
    await server.core.accessor.get(IPersonaStore).put({ id: 'reply-role', name: 'Reply', description: 'You are reply.', delivery: 'reply' });
    const chosen = await request<Session>('/sessions', 'POST', { persona: 'reply-role', metadata: { cwd: home } });
    expect(chosen.code, chosen.msg).toBe(0);
    expect(chosen.data.delivery).toBe('reply');
    const ordinary = await request<Session>('/sessions', 'POST', { metadata: { cwd: home } });
    expect(ordinary.code, ordinary.msg).toBe(0);
    expect(ordinary.data.delivery).toBe('reply');
  });
  it('pauses only associated cron tasks on archive and does not restart them on restore or move their workspace', async () => {
    await persona();
    const session = await create({ metadata: { cwd: home } });
    const cron = server.core.accessor.get(ICronTaskPersistence);
    await cron.save(session.workspace_id, { id: 'a0000001', cron: '0 0 1 1 *', prompt: 'Fixture task', createdAt: Date.now(), recurring: true, tags: { sessionId: session.id } });
    await cron.save(session.workspace_id, { id: 'a0000002', cron: '0 0 1 1 *', prompt: 'Fixture task', createdAt: Date.now(), recurring: true });
    const archived = await request<import('@kiki/protocol').PersonaState>('/personas/example:archive', 'POST', { archived: true });
    expect(archived.code, archived.msg).toBe(0);
    expect(archived.data.pausedCronTasks).toEqual([{ workspaceId: session.workspace_id, taskId: 'a0000001', wasPaused: false }]);
    expect((await cron.get(session.workspace_id, 'a0000001'))?.paused).toBe(true);
    expect((await cron.get(session.workspace_id, 'a0000002'))?.paused).not.toBe(true);
    expect((await request('/personas/example:archive', 'POST', { archived: false })).code).toBe(0);
    expect((await cron.get(session.workspace_id, 'a0000001'))?.paused).toBe(true);
    expect((await request(`/sessions/${session.id}`)).code).toBe(0);
    expect((await request('/personas/example', 'DELETE')).code).toBe(0);
    expect(await cron.get(session.workspace_id, 'a0000001')).toBeUndefined();
    expect(await server.core.accessor.get(ISessionIndex).get(session.id)).toBeDefined();
  });
  it('does not leave an ensure-home orphan when first-send claiming wins the race', async () => {
    await persona();
    const store = server.core.accessor.get(IPersonaStore);
    const claim = store.claimHomeSession.bind(store);
    let winner: Session | undefined;
    let intercepted = false;
    vi.spyOn(store, 'claimHomeSession').mockImplementation(async (id, sessionId, expected) => {
      if (!intercepted) {
        intercepted = true;
        winner = await create({ metadata: { cwd: home }, persona_home: true });
      }
      return claim(id, sessionId, expected);
    });
    const ensured = await request<{ homeSessionId: string }>('/personas/example/home', 'POST');
    expect(ensured.code, ensured.msg).toBe(0);
    expect(ensured.data.homeSessionId).toBe(winner?.id);
    const sessions = await request<{ items: Session[] }>('/sessions?persona=example&page_size=100');
    expect(sessions.data.items.map((entry) => entry.id)).toEqual([winner?.id]);
  });
  it('rejects invalid or busy daily targets and retains the old pointer until cancellation', async () => {
    await persona();
    await persona('other');
    const daily = await create({ metadata: { cwd: home }, persona_home: true });
    const target = await create({ metadata: { cwd: home } });
    const other = await create({ persona: 'other', metadata: { cwd: home } });
    const ephemeral = await create({ ephemeral: true, metadata: { cwd: home } });
    for (const candidate of [other.id, ephemeral.id]) {
      expect((await request('/personas/example/home', 'PUT', { sessionId: candidate })).code).not.toBe(0);
    }
    const agent = server.core.accessor.get(ISessionManager).get(daily.id)!.accessor.get(IAgentLifecycleService).get('main')!;
    agent.accessor.get(IEventBus).publish(new TurnStarted({ turnId: 5, origin: { kind: 'user' } }));
    expect((await request('/personas/example/home', 'PUT', { sessionId: target.id })).code).not.toBe(0);
    expect((await server.core.accessor.get(IPersonaStore).getState('example')).homeSessionId).toBe(daily.id);
    agent.accessor.get(IEventBus).publish(new TurnEnded({ turnId: 5, reason: 'cancelled' }));
    expect((await request('/personas/example/home', 'PUT', { sessionId: target.id })).code).toBe(0);
  });
  it('admits new persona rooms without the old gate while preserving old paused rooms and their member history', async () => {
    await persona();
    await persona('other');
    const rooms = server.core.accessor.get(IRoomService);
    const room = await rooms.create({ name: 'Fixture room', workspace: home, members: [{ personaId: 'example', muted: true }, { personaId: 'other', muted: true }] });
    expect(room.legacyBotGate).toBe(false);
    expect(server.core.accessor.get(IConfigService).get<{ enabled: boolean }>('bot').enabled).toBe(false);
    const memberId = room.members[0]!.sessionId;
    expect((await request('/personas/example/home', 'PUT', { sessionId: memberId })).code).not.toBe(0);
    await rooms.pause(room.id);
    await server.core.accessor.get(IAtomicDocumentStore).set(`rooms/${room.id}`, 'room.json', { ...room, legacyBotGate: undefined, paused: true, pauseReason: 'manual' });
    const next = await rooms.create({ name: 'Another room', workspace: home, members: [{ personaId: 'example', muted: true }, { personaId: 'other', muted: true }] });
    expect(next.legacyBotGate).toBe(false);
    expect((await rooms.get(room.id))?.paused).toBe(true);
    await expect(rooms.continue(room.id)).rejects.toThrow(/disabled/i);
    await expect(rooms.postBotMessage(room.id, { sessionId: memberId, toolCallId: 'fixture-send', text: 'Blocked old room output.' })).rejects.toThrow(/disabled/i);
    expect((await request('/personas/example', 'DELETE')).code).toBe(0);
    expect((await server.core.accessor.get(ISessionIndex).get(memberId))?.archived).toBe(true);
  });
  it('routes a new named persona to an on-demand home, but does not revive old disabled message homes', async () => {
    await persona();
    const source = await create({ persona: undefined, metadata: { cwd: home } });
    const service = server.core.accessor.get(IBotService);
    expect((await service.resolve('@example'))?.homeSessionId).toBeUndefined();
    const send = vi.spyOn(peerSendCapability(server.core.accessor.get(IThreadCommunicationService)), SEND_PEER_THREAD_MESSAGE)
      .mockResolvedValue({ messageId: 'fixture-message', targetSeq: 1, acceptedAt: Date.now(), deduplicated: false, delivery: 'pending' });
    const receipt = await service.sendHandoff({ sourceSessionId: source.id, target: '@example', content: 'Fixture handoff.', idempotencyKey: 'new-handoff' });
    const daily = (await server.core.accessor.get(IPersonaStore).getState('example')).homeSessionId;
    expect(receipt.handoff?.targetSessionId).toBe(daily);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ target: expect.objectContaining({ sessionId: daily, personaId: 'example' }), allowWhenDisabled: true }));
    await server.core.accessor.get(ISessionManager).get(daily!)!.accessor.get(ISessionMetadata).update({ custom: { bot_persona_id: 'example' } });
    await expect(service.sendHandoff({ sourceSessionId: source.id, target: '@example', content: 'Old home handoff.', idempotencyKey: 'old-handoff' })).rejects.toThrow(/disabled/i);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('broadcasts personas.changed and session.created over klient WebSocket when personas and threads are created', async () => {
    const klient = createKlient({
      endpoint: `http://127.0.0.1:${server.port}`,
      token: server.localOwnerToken ?? '',
    });
    let personaEventCount = 0;
    const createdSessionIds: string[] = [];
    const personaSub = klient.events.on('personas.changed', () => {
      personaEventCount += 1;
    });
    const sessionSub = klient.events.on('session.created', (event: { sessionId: string }) => {
      createdSessionIds.push(event.sessionId);
    });
    try {
      await Promise.all([personaSub.ready, sessionSub.ready]);
      await persona('fast-helper');
      await vi.waitFor(() => {
        expect(personaEventCount).toBeGreaterThanOrEqual(1);
      });
      const beforeClaim = personaEventCount;
      const created = await request<Session>('/sessions', 'POST', { persona: 'fast-helper', metadata: { cwd: home } });
      expect(created.code, created.msg).toBe(0);
      await server.core.accessor.get(IPersonaStore).claimHomeSession('fast-helper', created.data.id);
      await vi.waitFor(() => {
        expect(createdSessionIds).toContain(created.data.id);
        expect(personaEventCount).toBeGreaterThan(beforeClaim);
      });
    } finally {
      personaSub.dispose();
      sessionSub.dispose();
      await klient.close();
    }
  });

  it('resolves cold state.json agents.main.personaId, rejects malformed custom strings, and prefers live persona overrides across list and query routes', async () => {
    await persona('nia-director');
    await persona('nia-fast');
    const workspace = await server.core.accessor.get(IWorkspaceService).createOrTouch(home);
    const seedColdState = async (sessionId: string, state: Record<string, unknown>) => {
      const dir = join(home, 'sessions', workspace.id, sessionId, 'session-meta');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'state.json'), JSON.stringify(state));
    };
    await seedColdState('cold-director', {
      id: 'cold-director',
      cwd: home,
      title: 'Director cold',
      createdAt: 1,
      updatedAt: 5000,
      archived: false,
      agents: { main: { type: 'main', personaId: 'nia-director' } },
    });
    await seedColdState('cold-fast', {
      id: 'cold-fast',
      cwd: home,
      title: 'Fast cold',
      createdAt: 1,
      updatedAt: 4000,
      archived: false,
      agents: { main: { type: 'main', personaId: 'nia-fast' } },
    });
    await seedColdState('cold-invalid-custom', {
      id: 'cold-invalid-custom',
      cwd: home,
      title: 'Invalid custom',
      createdAt: 1,
      updatedAt: 3000,
      archived: false,
      custom: { bot_persona_id: 'bad id!', room_persona_id: 'ALSO INVALID' },
    });
    await (server.core.accessor.get(ISessionIndex) as unknown as { reconcileNow(): Promise<void> }).reconcileNow();

    const directorList = await request<{ items: Session[] }>('/sessions?persona=nia-director&page_size=50');
    expect(directorList.code, directorList.msg).toBe(0);
    expect(directorList.data.items.map((item) => item.id)).toEqual(['cold-director']);
    expect(directorList.data.items[0]?.agent_config.persona?.id).toBe('nia-director');

    const fastPoint = await request<Session>('/sessions/cold-fast');
    expect(fastPoint.code, fastPoint.msg).toBe(0);
    expect(fastPoint.data.agent_config.persona?.id).toBe('nia-fast');

    const queryBefore = await request<{ items: { id: string; meta: { persona_id?: string } }[] }>('/sessions/query?page_size=50');
    expect(queryBefore.code, queryBefore.msg).toBe(0);
    const byIdBefore = new Map(queryBefore.data.items.map((item) => [item.id, item.meta.persona_id]));
    expect(byIdBefore.get('cold-director')).toBe('nia-director');
    expect(byIdBefore.get('cold-fast')).toBe('nia-fast');
    expect(byIdBefore.get('cold-invalid-custom')).toBeUndefined();

    const liveSession = await create({ persona: 'nia-director', metadata: { cwd: home } });
    const liveHandle = server.core.accessor.get(ISessionManager).get(liveSession.id)!;
    await liveHandle.accessor.get(ISessionMetadata).update({ custom: { bot_persona_id: 'nia-director' } });
    const liveProfile = liveHandle.accessor.get(IAgentLifecycleService).get('main')!.accessor.get(IAgentProfileService);
    await liveProfile.bind({ persona: 'nia-fast' });

    const liveList = await request<{ items: Session[] }>('/sessions?persona=nia-fast&page_size=50');
    expect(liveList.code, liveList.msg).toBe(0);
    expect(liveList.data.items.map((item) => item.id)).toContain(liveSession.id);
    expect(liveList.data.items.find((item) => item.id === liveSession.id)?.agent_config.persona?.id).toBe('nia-fast');
    const directorAfter = await request<{ items: Session[] }>('/sessions?persona=nia-director&page_size=50');
    expect(directorAfter.data.items.map((item) => item.id)).not.toContain(liveSession.id);
    const livePoint = await request<Session>(`/sessions/${liveSession.id}`);
    expect(livePoint.data.agent_config.persona?.id).toBe('nia-fast');
    const queryAfter = await request<{ items: { id: string; meta: { persona_id?: string } }[] }>('/sessions/query?page_size=50');
    expect(queryAfter.data.items.find((item) => item.id === liveSession.id)?.meta.persona_id).toBe('nia-fast');

    const heads = await request<Record<string, { total: number; items: Session[] }>>('/personas/session-heads?per_persona_limit=1&include_private=true');
    expect(heads.code, heads.msg).toBe(0);
    expect(heads.data['nia-fast']?.total).toBe(2);
    expect(heads.data['nia-fast']?.items).toHaveLength(1);
    expect(heads.data['nia-fast']?.items[0]?.id).toBe(liveSession.id);
    expect(heads.data['nia-director']?.total).toBe(1);
    expect(heads.data['nia-director']?.items.map((item) => item.id)).toEqual(['cold-director']);
    expect(Object.keys(heads.data).toSorted()).toEqual(['nia-director', 'nia-fast']);

    await liveHandle.accessor.get(ISessionMetadata).update({ private: true });
    const publicHeads = await request<Record<string, { total: number; items: Session[] }>>('/personas/session-heads?per_persona_limit=10');
    expect(publicHeads.code, publicHeads.msg).toBe(0);
    expect(publicHeads.data['nia-fast']?.total).toBe(1);
    expect(publicHeads.data['nia-fast']?.items.map((item) => item.id)).toEqual(['cold-fast']);

    const privateOnlyHeads = await request<Record<string, { total: number; items: Session[] }>>('/personas/session-heads?per_persona_limit=10&private_only=true');
    expect(privateOnlyHeads.code, privateOnlyHeads.msg).toBe(0);
    expect(privateOnlyHeads.data['nia-fast']?.total).toBe(1);
    expect(privateOnlyHeads.data['nia-fast']?.items.map((item) => item.id)).toEqual([liveSession.id]);
    expect(privateOnlyHeads.data['nia-director']).toBeUndefined();

    const conflictHeads = await request('/personas/session-heads?private_only=true&include_private=false');
    expect(conflictHeads.code).toBe(40001);

    await liveHandle.accessor.get(ISessionMetadata).update({ private: false });
    liveProfile.applyBindingSnapshot({
      ...liveProfile.data(),
      personaId: undefined,
      personaRevision: undefined,
      personaOverrides: undefined,
      persona: undefined,
    });
    const unboundPoint = await request<Session>(`/sessions/${liveSession.id}`);
    expect(unboundPoint.data.agent_config.persona).toBeUndefined();
    const unboundQuery = await request<{ items: { id: string; meta: { persona_id?: string } }[] }>('/sessions/query?page_size=50');
    expect(unboundQuery.data.items.find((item) => item.id === liveSession.id)?.meta.persona_id).toBeUndefined();
    const unboundHeads = await request<Record<string, { total: number; items: Session[] }>>('/personas/session-heads?per_persona_limit=10&include_private=true');
    expect(unboundHeads.data['nia-fast']?.items.map((item) => item.id)).toEqual(['cold-fast']);
    expect(unboundHeads.data['nia-director']?.items.map((item) => item.id)).toEqual(['cold-director']);
  });

  it('publishes session.meta.updated when applying persona settings via REST', async () => {
    const original = await persona('nia-live');
    const session = await create({ persona: 'nia-live', metadata: { cwd: home } });
    await server.core.accessor.get(IPersonaStore).put({ ...original.definition, name: 'Nia Renamed', description: 'Updated.' });

    const metaEvents: { sessionId?: string }[] = [];
    const sub = server.core.accessor.get(IEventService).subscribe((event) => {
      if (event.type === 'session.meta.updated') {
        const payload = (event as { payload?: { sessionId?: string } }).payload;
        metaEvents.push({ sessionId: payload?.sessionId });
      }
    });
    try {
      const applied = await request<{ hasUpdate: boolean }>(`/sessions/${session.id}/persona-settings`, 'POST', {});
      expect(applied.code, applied.msg).toBe(0);
      expect(applied.data.hasUpdate).toBe(false);
      expect(metaEvents.some((entry) => entry.sessionId === session.id)).toBe(true);
    } finally {
      void sub.dispose();
    }
  });

  it('omits archived or deleted homeSessionId from GET /personas and botService, and lets ensureHome or persona_home claim a fresh daily session', async () => {
    await persona('archived-home');
    const firstHome = await create({ persona: 'archived-home', persona_home: true, metadata: { cwd: home } });
    const bots = server.core.accessor.get(IBotService);

    const beforeList = await request<PersonaSummary[]>('/personas');
    expect(beforeList.data.find((item) => item.id === 'archived-home')?.homeSessionId).toBe(firstHome.id);
    expect((await bots.list()).find((item) => item.personaId === 'archived-home')?.homeSessionId).toBe(firstHome.id);

    const archiveRes = await request(`/sessions/${firstHome.id}:archive`, 'POST', {});
    expect(archiveRes.code, archiveRes.msg).toBe(0);

    const afterArchiveList = await request<PersonaSummary[]>('/personas');
    const archivedEntry = afterArchiveList.data.find((item) => item.id === 'archived-home');
    expect(archivedEntry).toBeDefined();
    expect(archivedEntry).not.toHaveProperty('homeSessionId');
    expect((await bots.list()).find((item) => item.personaId === 'archived-home')).toBeUndefined();
    expect((await bots.resolve('archived-home'))?.homeSessionId).toBeUndefined();

    const claimedAfterArchive = await create({ persona: 'archived-home', persona_home: true, metadata: { cwd: home } });
    expect(claimedAfterArchive.id).not.toBe(firstHome.id);
    const afterClaimList = await request<PersonaSummary[]>('/personas');
    expect(afterClaimList.data.find((item) => item.id === 'archived-home')?.homeSessionId).toBe(claimedAfterArchive.id);

    await server.core.accessor.get(ISessionManager).delete(claimedAfterArchive.id);
    const afterDeleteList = await request<PersonaSummary[]>('/personas');
    expect(afterDeleteList.data.find((item) => item.id === 'archived-home')).not.toHaveProperty('homeSessionId');

    const ensured = await request<{ homeSessionId: string }>('/personas/archived-home/home', 'POST');
    expect(ensured.code, ensured.msg).toBe(0);
    expect(ensured.data.homeSessionId).not.toBe(claimedAfterArchive.id);
    expect(ensured.data.homeSessionId).not.toBe(firstHome.id);
    const afterEnsureList = await request<PersonaSummary[]>('/personas');
    expect(afterEnsureList.data.find((item) => item.id === 'archived-home')?.homeSessionId).toBe(ensured.data.homeSessionId);
  });

  it('switches, rounds-trips and clears persona bindings through agent_config with live and cold projections', async () => {
    await persona('nia-director');
    await server.core.accessor.get(IPersonaStore).put({ id: 'nia-fast', name: 'Nia Fast', description: 'You are nia-fast.', modelAlias: 'other' });
    const session = await create({ persona: undefined, metadata: { cwd: home } });
    const profileOf = () => server.core.accessor.get(ISessionManager).get(session.id)!.accessor.get(IAgentLifecycleService).get('main')!.accessor.get(IAgentProfileService);

    expect((await request<Session>(`/sessions/${session.id}`)).data.agent_config.persona).toBeUndefined();
    const set = await request<Session>(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'nia-fast' } });
    expect(set.code, set.msg).toBe(0);
    expect(set.data.agent_config.persona?.id).toBe('nia-fast');
    expect(profileOf().data()).toMatchObject({ personaId: 'nia-fast', modelAlias: 'other' });
    expect(profileOf().data().systemPrompt).toContain('You are nia-fast.');

    const switched = await request<Session>(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'nia-director' } });
    expect(switched.code, switched.msg).toBe(0);
    expect(profileOf().data()).toMatchObject({ personaId: 'nia-director', modelAlias: 'stub' });
    expect(profileOf().data().systemPrompt).toContain('You are nia-director.');
    expect(profileOf().data().systemPrompt).not.toContain('You are nia-fast.');

    const manager = server.core.accessor.get(ISessionManager);
    await manager.close(session.id);
    const cold = await request<Session>(`/sessions/${session.id}`);
    expect(cold.data.agent_config.persona?.id).toBe('nia-director');
    const coldQuery = await request<{ items: { id: string; meta: { persona_id?: string } }[] }>('/sessions/query?page_size=50');
    expect(coldQuery.data.items.find((item) => item.id === session.id)?.meta.persona_id).toBe('nia-director');
    const directorHeads = await request<Record<string, { total: number }>>('/personas/session-heads?per_persona_limit=1&include_private=true');
    expect(directorHeads.data['nia-director']?.total).toBe(1);
    expect(directorHeads.data['nia-fast']).toBeUndefined();

    const cleared = await vi.waitFor(async () => {
      const attempt = await request<Session>(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: null } });
      if (attempt.code === 40001 && /idle/.test(attempt.msg)) throw new Error('still busy');
      return attempt;
    }, { timeout: 10000, interval: 150 });
    expect(cleared.code, cleared.msg).toBe(0);
    expect(cleared.data.agent_config.persona).toBeUndefined();
    expect(profileOf().data().personaId).toBeUndefined();
    expect(profileOf().data().systemPrompt).not.toContain('You are nia-director.');
    await manager.close(session.id);
    const coldCleared = await request<Session>(`/sessions/${session.id}`);
    expect(coldCleared.data.agent_config.persona).toBeUndefined();
    const clearedQuery = await request<{ items: { id: string; meta: { persona_id?: string } }[] }>('/sessions/query?page_size=50');
    expect(clearedQuery.data.items.find((item) => item.id === session.id)?.meta.persona_id).toBeUndefined();
  });

  it.each([
    ['automatic', null], ['automatic', 'other'], ['claimed', null], ['claimed', 'other'],
  ] as const)('releases the %s daily chat after switching to %s, including cold reads and handoff delivery', async (kind, next) => {
    await persona();
    await persona('other');
    const bots = server.core.accessor.get(IBotService);
    const sessions = server.core.accessor.get(ISessionManager);
    const source = await create({ persona: undefined, metadata: { cwd: home } });
    const id = kind === 'automatic'
      ? (await bots.ensureHomeSession('example')).homeSessionId!
      : (await create({ persona_home: true, metadata: { cwd: home } })).id;
    expect((await bots.resolve('example'))?.homeSessionId).toBe(id);
    const switched = await request<Session>(`/sessions/${id}/profile`, 'POST', { agent_config: { persona: next } });
    expect(switched.code, switched.msg).toBe(0);
    expect(switched.data.agent_config.persona?.id).toBe(next ?? undefined);
    await sessions.close(id);
    const heads = await request<PersonaSummary[]>('/personas');
    expect.soft(heads.data.find((item) => item.id === 'example')?.homeSessionId).toBeUndefined();
    expect.soft((await bots.resolve('example'))?.homeSessionId).toBeUndefined();
    const query = await request<{ items: { id: string; meta: { persona_id?: string } }[] }>('/sessions/query?page_size=50');
    const row = query.data.items.find((item) => item.id === id);
    expect(row).toBeDefined();
    expect.soft(row?.meta.persona_id).toBe(next ?? undefined);
    const sidebar = await request<SidebarSessionsPage>('/sidebar/sessions?page_size=50');
    const unit = sidebar.data.units.find((item) => item.kind === 'session' && item.row.id === id);
    if (unit?.kind !== 'session') throw new Error(`Missing sidebar session ${id}`);
    expect.soft(unit.row.bot_persona_id).toBeUndefined();
    expect.soft(unit.row.persona_id).toBe(next ?? undefined);
    expect(sessions.get(id)).toBeUndefined();
    await sessions.resume(id);
    const reopened = await request<Session>(`/sessions/${id}`);
    expect(reopened.data.agent_config.persona?.id).toBe(next ?? undefined);
    const send = vi.spyOn(peerSendCapability(server.core.accessor.get(IThreadCommunicationService)), SEND_PEER_THREAD_MESSAGE)
      .mockResolvedValue({ messageId: 'new-home', targetSeq: 1, acceptedAt: Date.now(), deduplicated: false, delivery: 'pending' });
    const receipt = await bots.sendHandoff({ sourceSessionId: source.id, target: '@example', content: 'For the new home.', idempotencyKey: 'after-switch' });
    const fresh = (await bots.ensureHomeSession('example')).homeSessionId;
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(id);
    expect(receipt.handoff?.targetSessionId).toBe(fresh);
    expect(send.mock.calls[0]?.[0].target.sessionId).toBe(fresh);
  });

  it('keeps the replacement daily chat when a former home changes persona', async () => {
    await persona();
    const bots = server.core.accessor.get(IBotService);
    const previous = (await bots.ensureHomeSession('example')).homeSessionId!;
    const current = await create({ metadata: { cwd: home } });
    await bots.setHomeSession('example', current.id);
    const switched = await request(`/sessions/${previous}/profile`, 'POST', { agent_config: { persona: null } });
    expect(switched.code, switched.msg).toBe(0);
    expect((await bots.resolve('example'))?.homeSessionId).toBe(current.id);
    expect((await server.core.accessor.get(ISessionIndex).get(previous))?.custom?.['bot_persona_id']).toBeUndefined();
  });

  it('applies explicit profile, model and thinking as overrides on a persona switch', async () => {
    const registration = server.core.accessor.get(IAgentProfileRegistry).register({ sourceId: 'persona-switch-fixture', priority: 40,
      contribution: { profiles: [normalizeAgentProfile({ name: 'custom', definitionId: 'fixture:custom', description: 'Custom style', modelAlias: 'stub', tools: ['Read'], systemPrompt: () => 'Custom work style.' })] },
    });
    try {
      await persona('nia-explicit');
      const session = await create({ persona: undefined, metadata: { cwd: home } });
      const applied = await request<Session>(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'nia-explicit', profile: 'custom', model: 'stub', thinking: 'off' } });
      expect(applied.code, applied.msg).toBe(0);
      const profile = server.core.accessor.get(ISessionManager).get(session.id)!.accessor.get(IAgentLifecycleService).get('main')!.accessor.get(IAgentProfileService);
      expect(applied.data.agent_config.persona?.id).toBe('nia-explicit');
      expect(profile.data()).toMatchObject({ personaId: 'nia-explicit', profileName: 'custom', modelAlias: 'stub', thinkingLevel: 'off' });
      expect(profile.data().personaOverrides).toEqual({ profile: 'custom', model: 'stub', thinking: 'off' });
      expect(profile.data().systemPrompt).toContain('You are nia-explicit.');
      expect(profile.data().systemPrompt).toContain('Custom work style.');
    } finally { await registration.dispose(); }
  });

  it('rejects persona changes while busy, for unknown or archived personas, and on execution or driver bindings', async () => {
    await persona('busy-target');
    await server.core.accessor.get(IPersonaStore).put({ id: 'archived-target', name: 'Archived', description: 'You are archived.' });
    await request('/personas/archived-target:archive', 'POST', { archived: true });
    const session = await create({ persona: undefined, agent_config: { model: 'stub' }, metadata: { cwd: home } });
    const agent = server.core.accessor.get(ISessionManager).get(session.id)!.accessor.get(IAgentLifecycleService).get('main')!;

    const missing = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'missing-persona' } });
    expect(missing.code).toBe(40425);
    const archived = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'archived-target' } });
    expect(archived.code).toBe(40001);
    expect(archived.msg).toMatch(/archived/i);
    const combined = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'busy-target', execution: { executor: 'native' } } });
    expect(combined.code).toBe(40001);
    expect(combined.msg).toMatch(/executor/i);

    agent.accessor.get(IEventBus).publish(new TurnStarted({ turnId: 11, origin: { kind: 'user' } }));
    const busy = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'busy-target' } });
    expect(busy.code).toBe(40001);
    expect(busy.msg).toMatch(/idle/);
    const busyClear = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: null } });
    expect(busyClear.code).toBe(40001);
    expect(busyClear.msg).toMatch(/idle/);
    agent.accessor.get(IEventBus).publish(new TurnEnded({ turnId: 11, reason: 'cancelled' }));
    const idle = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'busy-target' } });
    expect(idle.code, idle.msg).toBe(0);

    const profile = agent.accessor.get(IAgentProfileService);
    await profile.bind({ execution: { executor: 'native' } });
    const executionBound = await request(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: null } });
    expect(executionBound.code).toBe(40001);
    expect(executionBound.msg).toMatch(/executor/i);
  });

  it('rejects persona changes on room member conversations', async () => {
    await persona();
    await persona('other');
    const rooms = server.core.accessor.get(IRoomService);
    const room = await rooms.create({ name: 'Persona switch room', workspace: home, members: [{ personaId: 'example', muted: true }, { personaId: 'other', muted: true }] });
    const memberId = room.members[0]!.sessionId;
    const rejected = await request(`/sessions/${memberId}/profile`, 'POST', { agent_config: { persona: 'other' } });
    expect(rejected.code).toBe(40001);
    expect(rejected.msg).toMatch(/room/i);
    const cleared = await request(`/sessions/${memberId}/profile`, 'POST', { agent_config: { persona: null } });
    expect(cleared.code).toBe(40001);
  });

  it('accepts agent_config.persona as the creation-time persona alias and rejects conflicting or unknown ids', async () => {
    await persona();
    const aliased = await request<Session>('/sessions', 'POST', { agent_config: { persona: 'example' }, metadata: { cwd: home } });
    expect(aliased.code, aliased.msg).toBe(0);
    expect(aliased.data.agent_config.persona?.id).toBe('example');
    const conflict = await request('/sessions', 'POST', { persona: 'example', agent_config: { persona: 'other' }, metadata: { cwd: home } });
    expect(conflict.code).toBe(40001);
    const same = await request<Session>('/sessions', 'POST', { persona: 'example', agent_config: { persona: 'example' }, metadata: { cwd: home } });
    expect(same.code, same.msg).toBe(0);
    expect(same.data.agent_config.persona?.id).toBe('example');
    const missing = await request('/sessions', 'POST', { agent_config: { persona: 'missing-persona' }, metadata: { cwd: home } });
    expect(missing.code).toBe(40425);
  });

  it('publishes session.meta.updated when switching persona via agent_config', async () => {
    await persona('nia-live');
    const session = await create({ persona: undefined, metadata: { cwd: home } });
    const metaEvents: { sessionId?: string }[] = [];
    const sub = server.core.accessor.get(IEventService).subscribe((event) => {
      if (event.type === 'session.meta.updated') {
        const payload = (event as { payload?: { sessionId?: string } }).payload;
        metaEvents.push({ sessionId: payload?.sessionId });
      }
    });
    try {
      const applied = await request<Session>(`/sessions/${session.id}/profile`, 'POST', { agent_config: { persona: 'nia-live' } });
      expect(applied.code, applied.msg).toBe(0);
      expect(metaEvents.some((entry) => entry.sessionId === session.id)).toBe(true);
    } finally {
      void sub.dispose();
    }
  });
});
