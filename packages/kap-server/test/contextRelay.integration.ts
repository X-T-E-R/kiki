import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLiveSessionById, resumeSessionById, IConfigService, IAgentLifecycleService, IAgentPromptService, IAgentLoopService, IAgentProfileService, IAgentTaskService, ISessionSubagentService, ISessionMetadata, ISessionManager, IAuthSummaryService, IAgentProfileRegistry, normalizeAgentProfile,
} from '@kiki/agent-core-v2';
import type { ServiceIdentifier } from '@kiki/agent-core-v2/_base/di/instantiation';
import type { AgentTool } from '@kiki/agent-core-v2/tool/toolContract';
import { IAgentContextMemoryService } from '@kiki/agent-core-v2/agent/contextMemory/contextMemory';
import { IAgentFullCompactionService } from '@kiki/agent-core-v2/agent/fullCompaction/fullCompaction';
import { IAgentPlanService } from '@kiki/agent-core-v2/features/plan/plan';
import { IMergeTool } from '@kiki/agent-core-v2/features/btw/tools/mergeTool';
import { ISessionBranchService } from '@kiki/agent-core-v2/features/btw/btw';
import { IThreadCreateTool } from '@kiki/agent-core-v2/agent/tools/thread-communication/threadCreateTool';
import { IHistoryListTool } from '@kiki/agent-core-v2/agent/tools/history/historyListTool';
import { IHistoryReadTool, IHistorySearchTool } from '@kiki/agent-core-v2/agent/tools/history/historyTools';
import { ISessionTodoService } from '@kiki/agent-core-v2/session/todo/sessionTodo';
import { TRANSCRIPT_COVERAGE_VERSION } from '@kiki/transcript';
import { IWireService } from '@kiki/agent-core-v2/wire/wire';

import { type RunningServer, startServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authHeaders } from './helpers/auth';
import { unknownToString } from './helpers/rawData';

interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
}

const config = (endpoint: string) => [
  'default_model = "test"',
  '[providers.openai]',
  'type = "openai"',
  `base_url = "${endpoint}/v1"`,
  'api_key = "fixture-not-a-secret"',
  '[models.test]',
  'provider = "openai"',
  'model = "test"',
  'max_context_size = 550000',
  '[models.effort]',
  'provider = "openai"',
  'model = "effort"',
  'capabilities = ["thinking", "always_thinking"]',
  'support_efforts = ["low", "medium", "high"]',
  'default_effort = "high"',
  'max_context_size = 550000',
  '[loop_control]',
  'context_strategy = "auto"',
  'subagent_context_strategy = "auto"',
  '',
].join('\n');

function text(role: 'user' | 'assistant', value: string) {
  return { role, content: [{ type: 'text' as const, text: value }], toolCalls: [] };
}

describe('relay-v1 REST and cold wire contract', () => {
  let home: string;
  let server: RunningServer | undefined;
  let base: string;
  let provider: Server;
  let modelCalls: number;
  let scriptedReplyText: string | undefined;
  let replyGate: Promise<void> | undefined;

  const start = async () => {
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0,
      homeDir: home, logLevel: 'silent' });
    base = `http://127.0.0.1:${server.port}`;
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-context-relay-'));
    modelCalls = 0;
    scriptedReplyText = undefined;
    replyGate = undefined;
    provider = createServer((_request, response) => {
      modelCalls++;
      if (scriptedReplyText !== undefined) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const finish = () => { response.end(`data: ${JSON.stringify({ id: 'fixture-branch-resp', choices: [{ index: 0, delta: { content: scriptedReplyText }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`); };
        if (replyGate === undefined) finish();
        else void replyGate.then(finish);
        return;
      }
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Unexpected model call in relay fixture' } }));
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const address = provider.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture provider address');
    await writeFile(join(home, 'config.toml'), config(`http://127.0.0.1:${address.port}`));
    await mkdir(join(home, 'agents'), { recursive: true });
    await writeFile(join(home, 'agents', 'custom.md'), '---\nname: custom\ndescription: Custom agent\ncontext_strategy: auto\nmodel_profiles:\n  - alias: test\n    context_strategy: fresh\n---\n\nYou are helpful.\n');
    await writeFile(join(home, 'agents', 'child.md'), '---\nname: child\ndescription: Child agent\ncontext_strategy: summarize\n---\n\nYou are helpful.\n');
    await writeFile(join(home, 'agents', 'plain.md'), '---\nname: plain\ndescription: Plain agent without profile context_strategy\n---\n\nYou are helpful.\n');
    await start();
  });

  afterEach(async () => {
    await server?.close();
    provider.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      provider.close((error) => {
        if (error !== undefined) { reject(error); return; }
        resolve();
      });
    });
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  async function request<T>(path: string, method = 'GET', body?: unknown, token?: string): Promise<Envelope<T>> {
    const headers = authHeaders(server!, body === undefined ? {} : { 'content-type': 'application/json' });
    if (token !== undefined) headers['authorization'] = `Bearer ${token}`;
    const init: RequestInit = {
      method, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    };
    const response = await fetch(`${base}${path}`, init);
    expect(response.status).toBe(200);
    return response.json() as Promise<Envelope<T>>;
  }

  async function create(cwd = home) {
    const result = await request<{ id: string }>('/api/sessions', 'POST', {
      metadata: { cwd }, agent_config: { profile: 'custom', model: 'test' },
    });
    expect(result.code, result.msg).toBe(0);
    return result.data.id;
  }

  it.each(['btw', 'branch'] as const)('preflights unbound new-session %s using the default profile', async (action) => {
    const created = await request<{ id: string }>('/api/sessions', 'POST', { metadata: { cwd: home } });
    expect(created.code, created.msg).toBe(0);
    const auth = vi.spyOn(server!.core.accessor.get(IAuthSummaryService), 'ensureReady');
    try {
      const branch = await request<{ agent_id: string }>(`/api/sessions/${created.data.id}:${action}`, 'POST', {});
      expect(branch.code, branch.msg).toBe(0);
      expect(branch.data.agent_id).toBeTruthy();
      expect(auth).toHaveBeenCalled();
      expect(auth.mock.calls.every(args => args[0] !== '')).toBe(true);
    } finally { auth.mockRestore(); }
    expect(modelCalls).toBe(0);
  });

  it('preflights the selected cold branch parent rather than main', async () => {
    const id = await create();
    const live = getLiveSessionById(server!.core.accessor, id)!;
    const lifecycle = live.accessor.get(IAgentLifecycleService);
    const parent = await lifecycle.create({ binding: { profile: 'child', model: 'test' } });
    const mainProfile = lifecycle.get('main')!.accessor.get(IAgentProfileService);
    const mainRead = vi.spyOn(mainProfile, 'getModel').mockImplementation(() => { throw new Error('main auth model should not be read'); });
    await lifecycle.remove(parent.id);
    const auth = vi.spyOn(server!.core.accessor.get(IAuthSummaryService), 'ensureReady');
    try {
      const branch = await request<{ agent_id: string; parent_agent_id: string }>(`/api/sessions/${id}:branch`, 'POST', { parent_agent_id: parent.id });
      expect(branch.code, branch.msg).toBe(0);
      expect(branch.data.parent_agent_id).toBe(parent.id);
      expect(lifecycle.get(parent.id)).toBeDefined();
      expect(auth).toHaveBeenCalledWith('test');
      expect(mainRead).not.toHaveBeenCalled();
    } finally { mainRead.mockRestore(); auth.mockRestore(); }
  });

  it('preflights explicit native execution from an external parent and skips explicit external execution', async () => {
    const id = await create();
    server!.core.accessor.get(IAgentProfileRegistry).register({ sourceId: 'external-branch-fixture', priority: 50, contribution: { profiles: [normalizeAgentProfile({ name: 'external-branch', definitionId: 'fixture:external-branch', executor: 'grok-acp', modelAlias: 'opaque-model', systemPrompt: () => 'External branch' })] } });
    const lifecycle = getLiveSessionById(server!.core.accessor, id)!.accessor.get(IAgentLifecycleService);
    const parent = await lifecycle.create({ binding: { profile: 'external-branch' } });
    const auth = vi.spyOn(server!.core.accessor.get(IAuthSummaryService), 'ensureReady').mockRejectedValue(new Error('native auth blocked'));
    try {
      const native = await request(`/api/sessions/${id}:branch`, 'POST', { parent_agent_id: parent.id, executor: 'native', model: 'test' });
      expect(native.code).not.toBe(0);
      expect(auth).toHaveBeenCalledWith('test');
      expect(lifecycle.list()).toHaveLength(2);
      auth.mockClear();
      const external = await request<{ agent_id: string }>(`/api/sessions/${id}:branch`, 'POST', { executor: 'grok-acp', model: 'opaque-model' });
      expect(external.code, external.msg).toBe(0);
      expect(auth).not.toHaveBeenCalled();
      expect(lifecycle.get(external.data.agent_id)!.accessor.get(IAgentProfileService).data().executorId).toBe('grok-acp');
    } finally { auth.mockRestore(); }
  });

  async function branchFixture() {
    const id = await create();
    const live = getLiveSessionById(server!.core.accessor, id)!;
    const lifecycle = live.accessor.get(IAgentLifecycleService);
    const branches = live.accessor.get(ISessionBranchService);
    const { branchId } = await branches.createBranch({ title: 'Side question' });
    return { id, live, lifecycle, branches, main: lifecycle.get('main')!, branch: lifecycle.get(branchId)! };
  }

  async function wireTypes(wire: IWireService) {
    await wire.flush();
    const types: string[] = [];
    for await (const record of wire.readJournal()) types.push(record.type);
    return types;
  }

  it.each(['query', 'body'])('undo and compact affect only the selected branch via %s', async (selector) => {
    const { id, main, branch } = await branchFixture();
    const post = (action: string, body: object, token?: string) => request<{ messages: unknown; status: { plan_mode: boolean } }>(
      `/api/sessions/${id}:${action}${selector === 'query' ? `?agent_id=${branch.id}` : ''}`, 'POST',
      selector === 'body' ? { ...body, agent_id: branch.id } : body, token,
    );
    await branch.accessor.get(IAgentPlanService).enter();
    for (const agent of [main, branch]) {
      const memory = agent.accessor.get(IAgentContextMemoryService);
      for (let i = 0; i < 6; i++) memory.append(text('user', `${agent.id}-input-${i}`), text('assistant', `${agent.id}-output-${i}`));
    }
    const mainWire = main.accessor.get(IWireService);
    const branchWire = branch.accessor.get(IWireService);
    const beforeMain = await wireTypes(mainWire);
    const beforeBranch = await wireTypes(branchWire);
    const issued = await request<{ token: string }>('/api/session-access/tokens', 'POST', {
      session_id: id, scopes: ['control'], client: { name: 'control-fixture' },
    });
    expect(issued.code, issued.msg).toBe(0);
    for (const [action, body] of [['undo', { count: 1 }], ['compact', { strategy: 'relay' }]] as const) {
      expect(await post(action, body, issued.data.token)).toMatchObject({
        code: 40001, msg: `Invalid session access ${action} field: agent_id`,
      });
      expect(await wireTypes(mainWire)).toEqual(beforeMain);
      expect(await wireTypes(branchWire)).toEqual(beforeBranch);
    }
    const undo = await post('undo', { count: 1 });
    expect(undo.code, undo.msg).toBe(0);
    expect(undo.data.status.plan_mode).toBe(true);
    expect(JSON.stringify(undo.data.messages)).toContain(`${branch.id}-input-4`);
    expect(JSON.stringify(undo.data.messages)).not.toContain(`${branch.id}-input-5`);
    expect((await wireTypes(branchWire)).slice(beforeBranch.length)).toContain('context.undo');
    const compact = await post('compact', { strategy: 'relay' });
    expect(compact.code, compact.msg).toBe(0);
    await branch.accessor.get(IAgentFullCompactionService).compacting?.promise;
    expect((await wireTypes(branchWire)).slice(beforeBranch.length)).toContain('context.apply_compaction');
    expect(await wireTypes(mainWire)).toEqual(beforeMain);
    expect((await request(`/api/sessions/${id}:undo`, 'POST', {})).code).toBe(0);
    expect((await wireTypes(mainWire)).slice(beforeMain.length)).toContain('context.undo');
  });

  it('rejects misaddressed session profile changes before either agent is updated', async () => {
    const { id, main, branch } = await branchFixture();
    await branch.accessor.get(IAgentPlanService).enter();
    const snapshot = () => Promise.all([main, branch].map(async agent => ({
      plan: await agent.accessor.get(IAgentPlanService).status(), model: agent.accessor.get(IAgentProfileService).getModel(),
      wire: await wireTypes(agent.accessor.get(IWireService)),
    })));
    const before = await snapshot();
    for (const agent_id of [branch.id, 'missing']) {
      const result = await request(`/api/sessions/${id}/profile`, 'POST', { agent_id, agent_config: { plan_mode: true } });
      expect(result.code).not.toBe(0);
      expect(JSON.stringify(result)).toContain('model-switches');
      const query = await request(`/api/sessions/${id}/profile?agent_id=${agent_id}`, 'POST', { agent_config: { plan_mode: true } });
      expect(query.code).not.toBe(0);
      expect(await snapshot()).toEqual(before);
    }
  });

  it('lists only the selected active and pending prompts and scopes plan changes to the branch', async () => {
    scriptedReplyText = 'Completed.';
    const { id, main, branch, lifecycle } = await branchFixture();
    const release = Promise.withResolvers<void>();
    const hooks = [main, branch].map(agent => agent.accessor.get(IAgentLoopService).hooks.onWillBeginStep.register('hold-queue', async (_step, next) => {
      await release.promise;
      await next();
    }));
    const completions = [];
    try {
      for (const agent of [main, branch]) {
        for (const phase of ['active', 'queued']) {
          const key = `${agent.id}-${phase}`;
          const result = await agent.accessor.get(IAgentPromptService).enqueue({
            id: key, message: { ...text('user', key), origin: { kind: 'user' } },
            execution: agent === branch ? { planMode: phase === 'active' } : undefined,
            waitForLaunch: phase === 'active',
          });
          completions.push(result.completion);
        }
      }
      expect(await branch.accessor.get(IAgentPlanService).status()).not.toBeNull();
      expect(await main.accessor.get(IAgentPlanService).status()).toBeNull();
      for (const suffix of ['', '&observe=true']) {
        const result = await request(`/api/sessions/${id}/prompts?agent_id=${branch.id}${suffix}`);
        const prompt = (key: string) => ({ prompt_id: key, content: [{ text: key }] });
        expect(result.data).toMatchObject({ active: prompt(`${branch.id}-active`), queued: [prompt(`${branch.id}-queued`)] });
      }
      expect((await request(`/api/sessions/${id}/prompts?agent_id=missing`)).code).not.toBe(0);
      expect(lifecycle.get('missing')).toBeUndefined();
    } finally {
      release.resolve();
      for (const hook of hooks) await hook.dispose();
      await Promise.all(completions);
    }
    expect(await branch.accessor.get(IAgentPlanService).status()).toBeNull();
    expect(await main.accessor.get(IAgentPlanService).status()).toBeNull();
    const prompts = branch.accessor.get(IAgentPromptService);
    await expect(prompts.enqueue({ message: text('user', 'invalid'), execution: { goalObjective: 'Not allowed' } })).rejects.toThrow(/main agent/);
    const greeting = await prompts.enqueue({ message: text('user', 'invalid'), execution: { personaGreetingReply: true } });
    expect((await greeting.completion).state).toBe('failed');
    expect(greeting.error).toMatchObject({ message: expect.stringMatching(/main agent/) });
    await server!.close();
    server = undefined;
    await start();
    expect((await request(`/api/sessions/${id}/prompts?agent_id=${branch.id}&observe=true`)).data).toEqual({ active: null, queued: [] });
    expect(getLiveSessionById(server!.core.accessor, id)).toBeUndefined();
  });

  it('rejects branch operations on ordinary children before restoring them and refuses to orphan finished children', async () => {
    const { id, live, lifecycle, branch } = await branchFixture();
    const child = await lifecycle.create({ delegator: { kind: 'agent', agentId: branch.id }, binding: { profile: 'child', model: 'test' } });
    const metadata = live.accessor.get(ISessionMetadata);
    await metadata.updateAgent(child.id, current => ({ ...current, completedAt: Date.now(), status: 'completed' }));
    await lifecycle.remove(child.id);
    for (const action of ['fold', 'tools-lock', 'discard']) {
      const result = await request(`/api/sessions/${id}:${action}`, 'POST', { branch_id: child.id, ...(action === 'tools-lock' ? { locked: true } : {}) });
      expect(result.code).not.toBe(0);
      expect(lifecycle.get(child.id)).toBeUndefined();
      const saved = (await metadata.read()).agents?.[child.id];
      expect(saved).toMatchObject({ parentAgentId: branch.id, status: 'completed' });
      expect(saved?.labels?.['toolsLocked']).toBeUndefined();
    }
    const discard = await request(`/api/sessions/${id}:discard`, 'POST', { branch_id: branch.id });
    expect(discard.code).not.toBe(0);
    expect(discard.msg).toContain(child.id);
    expect(lifecycle.get(branch.id)).toBe(branch);
    await server!.close();
    server = undefined;
    await start();
    const reopened = await resumeSessionById(server!.core.accessor, id);
    const agents = (await reopened!.accessor.get(ISessionMetadata).read()).agents!;
    expect(agents[branch.id]).toBeDefined();
    expect(agents[child.id]?.parentAgentId).toBe(branch.id);
  });

  it('keeps independent nested branches running and allows leaf discard retries', async () => {
    const { branches, lifecycle, branch } = await branchFixture();
    scriptedReplyText = 'Nested work done.';
    const nested = await branches.createBranch({ parentAgentId: branch.id });
    const child = lifecycle.get(nested.branchId)!;
    const gate = Promise.withResolvers<void>();
    const hook = child.accessor.get(IAgentLoopService).hooks.onWillBeginStep.register('hold-nested', async (_step, next) => {
      await gate.promise;
      await next();
    });
    const turn = await child.accessor.get(IAgentPromptService).enqueue({ message: text('user', 'Nested work'), waitForLaunch: true });
    try {
      await expect(branches.discardBranch({ branchId: branch.id })).rejects.toThrow(child.id);
      expect(lifecycle.get(child.id)).toBe(child);
    } finally { gate.resolve(); await hook.dispose(); }
    expect((await turn.completion).state).toBe('completed');
    expect((await branches.discardBranch(nested)).discarded).toBe(true);
    expect((await branches.discardBranch(nested)).discarded).toBe(false);
  });

  it('restores a released ThreadCreate watcher and enqueues its terminal notification on the branch, not main', async () => {
    await server!.core.accessor.get(IConfigService).replaceSections({ thread_communication: { enabled: true } });
    const { branch, main, lifecycle } = await branchFixture();
    const gate = Promise.withResolvers<void>();
    replyGate = gate.promise;
    scriptedReplyText = 'Terminal result';
    try {
      const execution = await branch.accessor.get(IThreadCreateTool).resolveExecution({ prompt: 'Finish after release', notify_on_terminal: true });
      if (!('execute' in execution)) throw new Error(unknownToString(execution.output));
      const result = await execution.execute({ signal: new AbortController().signal, turnId: 0, toolCallId: 'branch-watch' });
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(unknownToString(result.output))).toMatchObject({ prompt_started: true, notify_on_terminal: true });
      await lifecycle.remove(branch.id);
      expect(lifecycle.get(branch.id)).toBeUndefined();
    } finally {
      gate.resolve();
    }
    await vi.waitFor(() => {
      const messages = lifecycle.get(branch.id)?.accessor.get(IAgentContextMemoryService).get();
      expect(messages).toContainEqual(expect.objectContaining({ origin: expect.objectContaining({ kind: 'peer_thread', notification: true }) }));
    }, { timeout: 12_000, interval: 100 });
    const restored = lifecycle.get(branch.id)!;
    await restored.accessor.get(IAgentLoopService).settled();
    expect(await wireTypes(restored.accessor.get(IWireService))).toContain('prompt.enqueued');
    expect(await wireTypes(main.accessor.get(IWireService))).not.toContain('prompt.enqueued');
  });

  it('reserves branch names across dispatch, concurrent forks and failures', async () => {
    const { branches, lifecycle, live } = await branchFixture();
    await lifecycle.create({ labels: { collaborationTaskName: 'taken' }, binding: { profile: 'child', model: 'test' } });
    for (const name of ['main', 'root', 'taken']) await expect(branches.createBranch({ name })).rejects.toMatchObject({ code: 'agent.already_exists' });
    const cancelled = AbortSignal.abort(new Error('cancel creation'));
    await expect(branches.createBranch({ name: 'unique', signal: cancelled })).rejects.toThrow('cancel creation');
    const before = lifecycle.list().map(agent => agent.id);
    await expect(branches.createBranch({ name: 'unique', model: 'missing-model' })).rejects.toThrow();
    expect(lifecycle.list().map(agent => agent.id)).toEqual(before);
    const registered = async () => Object.keys((await live.accessor.get(ISessionMetadata).read()).agents ?? {});
    const registeredBefore = await registered();
    await expect(branches.createBranch({ name: 'unique', prompt: 'kiki://agents/missing_profile' })).rejects.toThrow('missing_profile');
    expect(lifecycle.list().map(agent => agent.id)).toEqual(before);
    expect(await registered()).toEqual(registeredBefore);
    expect(modelCalls).toBe(0);
    const results = await Promise.allSettled(['First', 'Second'].map(title => branches.createBranch({ name: 'unique', title })));
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    await expect(branches.createBranch({ name: 'unique' })).rejects.toMatchObject({ code: 'agent.already_exists' });
  });

  it('inherits, resets or overrides thinking independently on HTTP branch creation', async () => {
    const id = await create();
    const lifecycle = getLiveSessionById(server!.core.accessor, id)!.accessor.get(IAgentLifecycleService);
    const parent = lifecycle.get('main')!.accessor.get(IAgentProfileService);
    await parent.setModel('effort');
    const defaultEffort = parent.data().thinkingLevel;
    parent.setThinking('low');
    expect(defaultEffort).not.toBe('low');
    for (const [thinking, expected] of [[undefined, 'low'], [null, defaultEffort], ['medium', 'medium']] as const) {
      const created = await request<{ agent_id: string }>(`/api/sessions/${id}:branch`, 'POST', { thinking });
      expect(created.code, created.msg).toBe(0);
      expect(lifecycle.get(created.data.agent_id)!.accessor.get(IAgentProfileService).data().thinkingLevel).toBe(expected);
      expect(parent.data().thinkingLevel).toBe('low');
    }
  });

  it('inherits, resets or overrides thinking from an execution-bound native parent', async () => {
    const id = await create();
    const live = getLiveSessionById(server!.core.accessor, id)!;
    const lifecycle = live.accessor.get(IAgentLifecycleService);
    const parent = lifecycle.get('main')!.accessor.get(IAgentProfileService);
    await parent.bind({ execution: { executor: 'native', profile: 'custom', overrides: { model: 'effort', thinking: 'low' } } });
    const original = parent.data().execution;
    expect(original?.effective).toMatchObject({ model: 'effort', thinking: 'low' });
    for (const [thinking, expected] of [[undefined, 'low'], [null, 'high'], ['medium', 'medium']] as const) {
      const created = await request<{ agent_id: string }>(`/api/sessions/${id}:branch`, 'POST', { thinking });
      expect(created.code, created.msg).toBe(0);
      const child = lifecycle.get(created.data.agent_id)!.accessor.get(IAgentProfileService).data();
      expect(child.thinkingLevel).toBe(expected);
      expect(child.execution?.selection.executor).toBe('native');
      expect(child.thinkingEffortExplicit).toBe(thinking !== null);
      expect(child.execution?.selection.overrides?.thinking).toBe(thinking === null ? undefined : expected);
      expect(child.execution?.sources['thinking']).toBe(thinking === null ? 'harness-default' : 'session');
      const saved = (await live.accessor.get(ISessionMetadata).read()).agents?.[created.data.agent_id];
      expect(saved).toMatchObject({ thinkingEffort: expected, thinkingEffortExplicit: thinking !== null });
      expect(parent.data().thinkingLevel).toBe('low');
      expect(parent.data().execution).toEqual(original);
    }
  });

  it('deduplicates HTTP fold requests with and without a summary before queue admission', async () => {
    scriptedReplyText = 'Checkpoint';
    const { id, main, branch } = await branchFixture();
    for (const [target, summary] of [[main, 'Authored handoff'], [branch, undefined]] as const) {
      const post = (idempotency_key: string) => request(`/api/sessions/${id}:fold`, 'POST', { branch_id: branch.id, summary, done: false, idempotency_key });
      const wire = target.accessor.get(IWireService);
      const count = async () => (await wireTypes(wire)).filter(type => type === 'prompt.enqueued').length;
      const before = await count();
      const [first, retry] = await Promise.all([post(`${target.id}/request`), post(`${target.id}/request`)]);
      expect(first.code, first.msg).toBe(0);
      expect(retry.data).toEqual(first.data);
      expect(await count()).toBe(before + 1);
      expect((await post(`${target.id}_request`)).code).toBe(0);
      expect(await count()).toBe(before + 2);
    }
  });

  it('preserves branch identity on backfill and updates lock and seal without changing the roster', async () => {
    scriptedReplyText = 'Ready';
    const { id, branches, branch } = await branchFixture();
    const branchId = branch.id;
    const read = async (agent: string) => {
      const result = await request<{ agents: Array<{ agentId: string; branchSealed?: boolean }> }>(`/api/sessions/${id}/transcript?agent_id=${agent}&transcript_coverage_version=${TRANSCRIPT_COVERAGE_VERSION}`);
      expect(result.code, result.msg).toBe(0);
      return result.data.agents.find(item => item.agentId === branchId);
    };
    const send = async () => {
      const prompt = await branch.accessor.get(IAgentPromptService).enqueue({ message: { ...text('user', 'Branch request'), origin: { kind: 'user' } } });
      expect((await prompt.completion).state).toBe('completed');
      await branch.accessor.get(IAgentLoopService).settled();
    };
    await send();
    const first = await read('main');
    expect(first).toMatchObject({ isBranch: true, branchInitiator: 'user', branchSeed: 'fresh', toolsLocked: false, delegator: { kind: 'agent', agentId: 'main' } });
    expect(await read(branchId)).toEqual(first);
    await vi.waitFor(async () => {
      const episodes = await request('/api/notifications/completions');
      expect(episodes.data).toContainEqual(expect.objectContaining({ session_id: id, episode_id: expect.any(String) }));
    }, { timeout: 8_000, interval: 150 });
    for (const locked of [true, false]) {
      await branches.setToolsLocked({ branchId, locked });
      expect(await read(branchId)).toMatchObject({ isBranch: true, toolsLocked: locked });
    }
    expect((await branches.foldBranch({ branchId, summary: 'Ready', done: true })).sealed).toBe(true);
    expect((await read(branchId))?.branchSealed).toBe(true);
    await send();
    expect(await read(branchId)).toEqual(first);
  });

  it('targets session abort by body or query and defaults older callers to main', async () => {
    const id = await create();
    const live = getLiveSessionById(server!.core.accessor, id)!;
    const lifecycle = live.accessor.get(IAgentLifecycleService);
    const child = await lifecycle.create({ binding: { profile: 'child', model: 'test' } });
    const mainCancel = vi.spyOn(lifecycle.get('main')!.accessor.get(IAgentLoopService), 'cancelFromUser');
    const childCancel = vi.spyOn(child.accessor.get(IAgentLoopService), 'cancelFromUser');
    try {
      expect((await request(`/api/sessions/${id}:abort`, 'POST', { agent_id: child.id })).code).toBe(0);
      expect((await request(`/api/sessions/${id}:abort?agent_id=${child.id}`, 'POST', {})).code).toBe(0);
      expect(childCancel).toHaveBeenCalledTimes(2); expect(mainCancel).not.toHaveBeenCalled();
      expect((await request(`/api/sessions/${id}:abort`, 'POST', {})).code).toBe(0);
      expect(mainCancel).toHaveBeenCalledOnce();
    } finally { mainCancel.mockRestore(); childCancel.mockRestore(); }
  });

  it.each(['branch', 'autonomousReceiptPolicy'] as const)('retains a local %s HTTP prompt without creating a parent task or wire lifecycle', async (label) => {
    scriptedReplyText = 'Local side conversation answer.';
    const id = await create();
    const live = getLiveSessionById(server!.core.accessor, id)!;
    const lifecycle = live.accessor.get(IAgentLifecycleService);
    const child = await lifecycle.create({ delegator: { kind: 'agent', agentId: 'main' }, binding: { profile: 'child', model: 'test' }, labels: label === 'branch' ? { branch: 'true', autonomousReceiptPolicy: 'local' } : { autonomousReceiptPolicy: 'local' } });
    const main = lifecycle.get('main')!;
    const wire = main.accessor.get(IWireService);
    await wire.flush();
    const records = async () => { const result = []; for await (const record of wire.readJournal()) if (record.type.startsWith('subagent.')) result.push(record); return result; };
    const before = await records();
    const tasks = main.accessor.get(IAgentTaskService).list(true);
    const retain = vi.spyOn(live.accessor.get(ISessionSubagentService), 'retain');
    try {
      const submitted = await request<{ prompt_id: string }>(`/api/sessions/${id}/prompts`, 'POST', { agent_id: child.id, content: [{ type: 'text', text: 'Continue only here.' }] });
      expect(submitted.code, submitted.msg).toBe(0);
      await vi.waitFor(() => expect(modelCalls, JSON.stringify(child.accessor.get(IAgentLoopService).status())).toBe(1), { timeout: 10_000 });
      await child.accessor.get(IAgentLoopService).settled();
      await wire.flush();
      expect(retain).toHaveBeenCalledWith(child.id);
      expect(main.accessor.get(IAgentTaskService).list(true)).toEqual(tasks);
      expect(await records()).toEqual(before);
      expect((await live.accessor.get(ISessionMetadata).read()).agents?.[child.id]?.status).not.toBe('completed');
    } finally { retain.mockRestore(); }
  });

  it('resolves model-profile choice below session override and isolates native children', async () => {
    const id = await create();
    const path = `/api/sessions/${id}/agents/main/context-strategy`;
    const profile = await request<{ strategy: string; source: string }>(path);
    expect(profile.data).toMatchObject({ strategy: 'fresh', source: 'profile' });
    const chosen = await request<{ strategy: string; source: string }>(path, 'PATCH', { strategy: 'summarize' });
    expect(chosen.data).toMatchObject({ strategy: 'summarize', source: 'session' });

    const session = getLiveSessionById(server!.core.accessor, id)!;
    const child = await session.accessor.get(IAgentLifecycleService).create({
      delegator: { kind: 'agent', agentId: 'main' },
      binding: { profile: 'child', model: 'test' },
    });
    const childStatus = await request<{ strategy: string; source: string }>(`/api/sessions/${id}/agents/${child.id}/context-strategy`);
    expect(childStatus.data).toMatchObject({ strategy: 'summarize', source: 'profile' });
    const rejected = await request<unknown>(`/api/sessions/${id}/agents/${child.id}/context-strategy`, 'PATCH', { strategy: 'fresh' });
    expect(rejected.code).not.toBe(0);
    expect((await request<{ strategy: string; source: string }>(path)).data).toMatchObject({ strategy: 'summarize', source: 'session' });

    const plainSession = await request<{ id: string }>('/api/sessions', 'POST', {
      metadata: { cwd: home }, agent_config: { profile: 'plain', model: 'test' },
    });
    expect(plainSession.code, plainSession.msg).toBe(0);
    const plainId = plainSession.data.id;
    const plainPath = `/api/sessions/${plainId}/agents/main/context-strategy`;
    expect((await request<{ strategy: string; source: string }>(plainPath)).data).toMatchObject({ strategy: 'auto', source: 'global' });

    const modelBefore = await request<{ revision: string; context_strategy?: string }>('/api/models/test');
    expect(modelBefore.data.context_strategy).toBeUndefined();
    const patchedModel = await request<{ revision: string; context_strategy?: string }>('/api/models/test', 'PATCH', {
      base_revision: modelBefore.data.revision,
      context_strategy: 'fresh',
    });
    expect(patchedModel.code, patchedModel.msg).toBe(0);
    expect(patchedModel.data.context_strategy).toBe('fresh');
    expect((await request<{ context_strategy?: string }>('/api/models/test')).data.context_strategy).toBe('fresh');

    expect((await request<{ strategy: string; source: string }>(plainPath)).data).toMatchObject({ strategy: 'fresh', source: 'model' });
    const plainLive = getLiveSessionById(server!.core.accessor, plainId)!;
    const plainChild = await plainLive.accessor.get(IAgentLifecycleService).create({
      delegator: { kind: 'agent', agentId: 'main' },
      binding: { profile: 'plain', model: 'test' },
    });
    expect((await request<{ strategy: string; source: string }>(`/api/sessions/${plainId}/agents/${plainChild.id}/context-strategy`)).data)
      .toMatchObject({ strategy: 'fresh', source: 'model' });

    await request<{ revision: string }>('/api/models/test', 'PATCH', {
      base_revision: patchedModel.data.revision,
      context_strategy: null,
    });
    expect((await request<{ context_strategy?: string }>('/api/models/test')).data.context_strategy).toBeUndefined();
    expect((await request<{ strategy: string; source: string }>(plainPath)).data).toMatchObject({ strategy: 'auto', source: 'global' });
  });

  it('persists only the selected global context strategy', async () => {
    const id = await create();
    const path = `/api/sessions/${id}/agents/main/context-strategy`;
    const saved = await request<{ strategy: string; source: string }>(path, 'PATCH', { strategy: 'fresh', save: 'global' });
    expect(saved.code, saved.msg).toBe(0);
    const text = await readFile(join(home, 'config.toml'), 'utf8');
    expect(text).toContain('context_strategy = "fresh"');
    expect(text).not.toContain('compaction_soft_context_size');
  });

  it('runs explicit REST relay without a model call and restores the exact window from durable wire', async () => {
    const id = await create();
    const live = getLiveSessionById(server!.core.accessor, id)!;
    const agent = live.accessor.get(IAgentLifecycleService).get('main')!;
    const memory = agent.accessor.get(IAgentContextMemoryService);
    memory.append(
      text('user', 'Original question'), text('assistant', 'First conclusion'),
      text('user', 'Follow up'), text('assistant', 'Second conclusion'),
      text('user', 'New request'), text('assistant', 'Last conclusion'),
      text('user', 'Continue with the result'),
    );
    memory.append({ ...text('assistant', 'Reviewed the current handoff'), toolCalls: [
      { type: 'function', id: 'initial-notes', name: 'TodoList', arguments: '{}' },
    ] });
    live.accessor.get(ISessionTodoService).setNotes({ goal: 'Complete the task', next: 'Continue' },
      { turnId: 0, step: 1, toolCallId: 'initial-notes', reviewHandoff: true });
    memory.append({ role: 'tool', content: [{ type: 'text', text: 'Working notes updated' }], toolCalls: [], toolCallId: 'initial-notes' });

    const compaction = agent.accessor.get(IAgentFullCompactionService);
    let dispose = () => {};
    const finished = new Promise<Awaited<NonNullable<typeof compaction.compacting>['promise']>>((resolve, reject) => {
      const subscription = compaction.onDidFinishCompaction((task) => {
        subscription.dispose();
        void task.promise.then(resolve, reject);
      });
      dispose = () => { subscription.dispose(); };
    });
    try {
      const response = await request<unknown>(`/api/sessions/${id}:compact`, 'POST', { strategy: 'relay' });
      expect(response.code, response.msg).toBe(0);
      const result = await finished;
      expect(result.strategy).toBe('relay');
      expect(modelCalls).toBe(0);
      const expected = structuredClone(memory.get());
      expect(expected.some((message) => message.origin?.kind === 'compaction_summary')).toBe(true);
      const wire = agent.accessor.get(IWireService);
      await wire.flush();
      const records = [];
      for await (const record of wire.readJournal()) records.push(record);
      expect(records.filter((record) => record.type === 'context.apply_compaction')).toEqual([
        expect.objectContaining({ strategy: 'relay', shapeVersion: 1, summary: expect.stringContaining('Working notes') }),
      ]);

      await server!.close();
      server = undefined;
      await start();
      const restored = await resumeSessionById(server!.core.accessor, id);
      expect(restored).toBeDefined();
      const resumedAgent = restored!.accessor.get(IAgentLifecycleService).get('main')!;
      expect(resumedAgent.accessor.get(IAgentContextMemoryService).get()).toEqual(expected);
    } finally {
      dispose();
    }
  }, 30_000);

  it('lists cross-session Branch status with live activity and after restart without restoring the target', async () => {
    scriptedReplyText = 'Finished the example work.';
    const targetId = await create();
    const callerId = await create();
    const target = getLiveSessionById(server!.core.accessor, targetId)!;
    const lifecycle = target.accessor.get(IAgentLifecycleService);
    const branches = target.accessor.get(ISessionBranchService);
    const { branchId: idle } = await branches.createBranch({ seed: 'fresh', title: 'Open branch' });
    const { branchId: merged } = await branches.createBranch({ seed: 'fresh', title: 'Merged branch' });
    const { branchId: failed } = await branches.createBranch({ seed: 'fresh', title: 'Failed branch', initiator: 'agent' });
    const list = async (sessionId = targetId, agentId = 'main') => {
      const caller = getLiveSessionById(server!.core.accessor, callerId)!;
      const agent = caller.accessor.get(IAgentLifecycleService).get(agentId)!;
      const tool = agent.accessor.get(IHistoryListTool);
      const execution = await tool.resolveExecution({ kind: 'agents', session_id: sessionId });
      if (!('execute' in execution)) throw new Error(unknownToString(execution.output));
      const result = await execution.execute({ signal: new AbortController().signal, turnId: 0, toolCallId: 'branch-directory' });
      expect(result.isError, unknownToString(result.output)).not.toBe(true);
      return JSON.parse(unknownToString(result.output)) as { source: string; agents: Array<{ agent_id: string }> };
    };
    const open = (agentId: string) => lifecycle.get(agentId)!.accessor.get(IAgentPromptService).enqueue({
      message: { ...text('user', 'Run example work.'), origin: { kind: 'user' } }, waitForLaunch: false,
    });
    const failure = lifecycle.get(failed)!.accessor.get(IAgentLoopService).hooks.onWillBeginStep.register('fixture-branch-error', () => {
      throw new Error('Example Branch failed before generation');
    });
    try {
      expect((await (await open(failed)).completion).state).toBe('failed');
    } finally {
      await failure.dispose();
    }
    await vi.waitFor(async () => expect((await target.accessor.get(ISessionMetadata).read()).agents?.[failed]?.branchTurn?.outcome).toBe('failed'));
    expect((await (await open(merged)).completion).state).toBe('completed');
    await lifecycle.get(merged)!.accessor.get(IAgentLoopService).settled();
    expect((await branches.foldBranch({ branchId: merged, summary: 'Verified branch result.', done: true })).sealed).toBe(true);
    const runningLoop = lifecycle.get(idle)!.accessor.get(IAgentLoopService);
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold = runningLoop.hooks.onWillBeginStep.register('fixture-hold-branch', async (_step, next) => {
      began.resolve();
      await release.promise;
      await next();
    });
    const prompt = await open(idle);
    const expected = (agentId: string, status: string, lastTurnReason?: string) => expect.objectContaining({
      agent_id: agentId, kind: 'branch', sealed: status === 'merged', status, updated_at: expect.any(String),
      ...(lastTurnReason === undefined ? {} : { last_turn_reason: lastTurnReason }),
    });
    try {
      await began.promise;
      expect(await list()).toMatchObject({ source: 'live', agents: expect.arrayContaining([
        expected(idle, 'running'), expected(merged, 'merged'), expected(failed, 'failed', 'failed'),
      ]) });
    } finally {
      release.resolve();
      await hold.dispose();
    }
    expect((await prompt.completion).state).toBe('completed');
    await runningLoop.settled();
    expect((await list()).agents).toEqual(expect.arrayContaining([expected(idle, 'idle', 'completed')]));

    const unstarted = await request<{ id: string }>('/api/sessions', 'POST', { metadata: { cwd: home } });
    expect(unstarted.code, unstarted.msg).toBe(0);
    const unstartedLifecycle = getLiveSessionById(server!.core.accessor, unstarted.data.id)!.accessor.get(IAgentLifecycleService);
    expect(unstartedLifecycle.get('main')).toBeUndefined();
    expect((await list(unstarted.data.id)).agents).toEqual([expect.objectContaining({ agent_id: 'main', status: 'idle' })]);
    expect(unstartedLifecycle.get('main')).toBeUndefined();

    await server!.close();
    server = undefined;
    await start();
    await resumeSessionById(server!.core.accessor, callerId);
    const manager = server!.core.accessor.get(ISessionManager);
    const resume = vi.spyOn(manager, 'resume');
    expect(manager.get(targetId)).toBeUndefined();
    const calls = modelCalls;
    try {
      expect(await list()).toMatchObject({ source: 'transcript', agents: expect.arrayContaining([
        expected(idle, 'idle'), expected(merged, 'merged'), expected(failed, 'failed', 'failed'),
      ]) });
      expect(resume).not.toHaveBeenCalled();
      expect(manager.get(targetId)).toBeUndefined();
      expect(modelCalls).toBe(calls);
    } finally {
      resume.mockRestore();
    }
  }, 40_000);

  it('keeps foreign branch ambiguity behind History workspace approval and rejects mismatched workspaces first', async () => {
    const { id, branch, branches } = await branchFixture();
    const other = await branches.createBranch({ title: 'Side question' });
    const cwd = join(home, 'caller');
    await mkdir(cwd);
    const caller = getLiveSessionById(server!.core.accessor, await create(cwd))!.accessor.get(IAgentLifecycleService).get('main')!;
    const target = { session_id: id, agent_id: 'Side question' };
    const selectors = [
      (workspace_id?: string) => caller.accessor.get(IHistoryListTool).resolveExecution({ ...target, workspace_id }),
      (workspace_id?: string) => caller.accessor.get(IHistoryReadTool).resolveExecution({ ...target, workspace_id, turn: 0 }),
      (workspace_id?: string) => caller.accessor.get(IHistorySearchTool).resolveExecution({ ...target, workspace_id, query: 'needle' }),
    ];
    for (const resolve of selectors) {
      const mismatch = await resolve('wrong-workspace');
      if ('execute' in mismatch) throw new Error('Mismatched workspace must not be executable');
      expect(JSON.parse(unknownToString(mismatch.output))).toMatchObject({ error: { code: 'history_target_unavailable' } });
      const pending = await resolve();
      if (!('execute' in pending)) throw new Error(unknownToString(pending.output));
      expect(pending.accesses).toMatchObject([{ kind: 'file', implicitExternal: true }]);
      for (const candidate of [branch.id, other.branchId]) {
        expect(JSON.stringify([mismatch, pending])).not.toContain(candidate);
      }
      await expect(pending.execute({ signal: new AbortController().signal, turnId: 1, toolCallId: 'foreign-history' })).rejects.toMatchObject({
        code: 'request.invalid', details: { candidates: expect.arrayContaining([branch.id, other.branchId]) },
      });
    }
  });

  it('merges model-authored branch summary with agent_id pointer and reads live + cold branch transcripts via HistoryList, HistoryRead, and HistorySearch', async () => {
    scriptedReplyText = 'Branch investigated retry-jitter-token-771 and verified exponential cap.';
    const sessionRes = await request<{ id: string }>('/api/sessions', 'POST', {
      metadata: { cwd: home },
      agent_config: { profile: 'agent', model: 'test' },
    });
    expect(sessionRes.code, sessionRes.msg).toBe(0);
    const sessionId = sessionRes.data.id;

    const branchRes = await request<{
      agent_id: string;
      parent_agent_id: string;
      seed: string;
      tools_locked: boolean;
      title?: string;
    }>(`/api/sessions/${sessionId}:branch`, 'POST', {
      seed: 'fresh',
      title: 'Retry Jitter Audit',
    });
    expect(branchRes.code, branchRes.msg).toBe(0);
    const branchId = branchRes.data.agent_id;
    expect(branchId).toBeTruthy();

    const live = getLiveSessionById(server!.core.accessor, sessionId)!;
    const branchHandle = live.accessor.get(IAgentLifecycleService).get(branchId)!;
    const submitted = await branchHandle.accessor.get(IAgentPromptService).enqueue({
      id: 'branch-turn-0-prompt',
      message: {
        id: 'branch-turn-0-prompt',
        role: 'user',
        origin: { kind: 'user' },
        toolCalls: [],
        content: [{ type: 'text', text: 'Audit retry-jitter-token-771 behavior in detail.' }],
      },
    });
    await submitted.completion;

    const mergeTool = branchHandle.accessor.get(IMergeTool);
    const mergeExec = await mergeTool.resolveExecution({
      summary: 'Retry jitter cap is 60s; no retry storm found.',
      asks: ['Keep 5m persistence backoff separate'],
      done: true,
    });
    if (!('execute' in mergeExec)) throw new Error('Expected executable Merge tool');
    const mergeResult = await mergeExec.execute({
      signal: new AbortController().signal,
      turnId: 0,
      toolCallId: 'call-merge-1',
    });
    expect(mergeResult.isError).toBeUndefined();

    const mainHandle = live.accessor.get(IAgentLifecycleService).get('main')!;
    const foldMsg = await vi.waitFor(() => {
      const message = mainHandle.accessor.get(IAgentContextMemoryService).get().find(m => m.origin?.kind === 'branch_fold');
      expect(message).toBeDefined();
      return message!;
    });
    const foldText = (foldMsg.content[0] as { type: 'text'; text: string }).text;
    expect(foldText).toContain(`Merged branch ${branchId} (Retry Jitter Audit):`);
    expect(foldText).toContain('Retry jitter cap is 60s; no retry storm found.');
    expect(foldText).toContain(`HistoryList({ agent_id: "${branchId}" })`);
    expect(foldText).toContain(`HistoryRead({ agent_id: "${branchId}", turn: 0 })`);
    expect(foldText).not.toContain('Edited files:');
    expect(foldText).not.toContain('Commands run:');

    const runTool = async <Input>(agent: typeof mainHandle, token: ServiceIdentifier<AgentTool<Input>>, input: NoInfer<Input>) => {
      const exec = await agent.accessor.get(token).resolveExecution(input);
      if (!('execute' in exec)) throw new Error(unknownToString(exec.output));
      const res = await exec.execute({ signal: new AbortController().signal, turnId: 0, toolCallId: 'hist-call' });
      if (res.isError || typeof res.output !== 'string') throw new Error(unknownToString(res.output));
      return JSON.parse(res.output) as Record<string, unknown>;
    };

    await live.accessor.get(ISessionMetadata).updateAgent(branchId, meta => ({ ...meta, labels: { ...meta.labels, collaborationTaskName: 'jitter_check' } }));
    const liveAgents = await runTool(mainHandle, IHistoryListTool, { kind: 'agents', raw: true });
    const listedAgents = liveAgents['agents'] as Array<Record<string, unknown>>;
    expect(listedAgents).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent_id: branchId, kind: 'branch', branch_title: 'Retry Jitter Audit', sealed: true, status: 'merged' }),
    ]));

    const liveTurns = await runTool(mainHandle, IHistoryListTool, { agent_id: branchId, kind: 'turns' });
    expect((liveTurns['turns'] as Array<Record<string, unknown>>).length).toBeGreaterThanOrEqual(1);

    const liveReadById = await runTool(mainHandle, IHistoryReadTool, { agent_id: branchId, turn: 0 });
    expect(JSON.stringify(liveReadById)).toContain('Audit retry-jitter-token-771 behavior in detail.');
    expect(JSON.stringify(liveReadById)).toContain('Branch investigated retry-jitter-token-771 and verified exponential cap.');

    const liveReadByTitle = await runTool(mainHandle, IHistoryReadTool, { agent_id: 'Retry Jitter Audit', turn: 0 });
    expect(JSON.stringify(liveReadByTitle)).toContain('retry-jitter-token-771');

    const liveSearch = await runTool(mainHandle, IHistorySearchTool, {
      agent_id: 'Retry Jitter Audit',
      query: 'retry-jitter-token-771',
      source: 'transcript',
      limit: 1,
    });
    expect(JSON.stringify(liveSearch['hits'])).toContain('retry-jitter-token-771');
    const cursor = liveSearch['next_cursor'];
    if (typeof cursor !== 'string') throw new Error('Expected a second matching branch message');
    const branches = live.accessor.get(ISessionBranchService);
    const other = await branches.createBranch({ title: 'Retry Jitter Audit' });
    const continued = await runTool(mainHandle, IHistorySearchTool, { cursor });
    expect(continued['hits']).toContainEqual(expect.objectContaining({ agent_id: branchId }));
    await branches.createBranch({ title: 'jitter_check' });
    const callerId = await create();
    const crossSession = async (caller: typeof mainHandle) => {
      const target = { session_id: sessionId, agent_id: 'jitter_check', raw: true };
      const roster = await runTool(caller, IHistoryListTool, { session_id: sessionId, kind: 'agents', raw: true });
      expect(roster['agents']).toContainEqual(expect.objectContaining({ agent_id: branchId, name: 'jitter_check', branch_title: 'Retry Jitter Audit' }));
      const turns = await runTool(caller, IHistoryListTool, target);
      expect(JSON.stringify(turns['turns'])).toContain('retry-jitter-token-771');
      const read = await runTool(caller, IHistoryReadTool, { ...target, turn: 0 });
      expect(JSON.stringify(read)).toContain('retry-jitter-token-771');
      const search = await runTool(caller, IHistorySearchTool, { ...target, query: 'retry-jitter-token-771', source: 'transcript' });
      expect(JSON.stringify(search)).toContain(branchId);
    };
    const caller = getLiveSessionById(server!.core.accessor, callerId)!.accessor.get(IAgentLifecycleService).get('main')!;
    for (const agent of [caller, mainHandle]) {
      const target = { session_id: sessionId, agent_id: 'Retry Jitter Audit' };
      const error = { code: 'request.invalid', details: { candidates: expect.arrayContaining([branchId, other.branchId]) } };
      await expect(agent.accessor.get(IHistoryListTool).resolveExecution(target)).rejects.toMatchObject(error);
      await expect(agent.accessor.get(IHistoryReadTool).resolveExecution({ ...target, turn: 0 })).rejects.toMatchObject(error);
      await expect(agent.accessor.get(IHistorySearchTool).resolveExecution({ ...target, query: 'retry-jitter-token-771' })).rejects.toMatchObject(error);
    }
    await crossSession(caller);
    await branchHandle.accessor.get(IWireService).flush();
    await mainHandle.accessor.get(IWireService).flush();
    await server!.close();
    server = undefined;
    await start();

    const restoredCaller = await resumeSessionById(server!.core.accessor, callerId);
    await crossSession(restoredCaller!.accessor.get(IAgentLifecycleService).get('main')!);
    expect(getLiveSessionById(server!.core.accessor, sessionId)).toBeUndefined();
    const restored = await resumeSessionById(server!.core.accessor, sessionId);
    const coldMain = restored!.accessor.get(IAgentLifecycleService).get('main')!;
    const coldAgents = await runTool(coldMain, IHistoryListTool, { kind: 'agents', raw: true });
    expect(coldAgents['agents'] as Array<Record<string, unknown>>).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent_id: branchId, kind: 'branch' }),
    ]));
    const coldRead = await runTool(coldMain, IHistoryReadTool, { agent_id: branchId, turn: 0 });
    expect(JSON.stringify(coldRead)).toContain('Audit retry-jitter-token-771 behavior in detail.');
    expect(JSON.stringify(coldRead)).toContain('Branch investigated retry-jitter-token-771 and verified exponential cap.');
  }, 40_000);
});
