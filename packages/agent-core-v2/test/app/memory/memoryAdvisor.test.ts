import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryAdvisorConfigSchema } from '@kiki/protocol';
import { TestInstantiationService } from '#/_base/di/test';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { Emitter, Event } from '#/_base/event';
import { OrderedHookSlot } from '#/hooks';
import { IConfigService, type ConfigChangedEvent } from '#/app/config/config';
import { MemoryConfigSchema } from '#/app/memory/configSection';
import { AgentMemoryAdvisor, IAgentMemoryAdvisor } from '#/app/memory/memoryAdvisor';
import { AgentMemorySnapshot, IAgentMemorySnapshot } from '#/app/memory/memorySnapshot';
import { IMemoryStore, type MemoryStoreChange } from '#/app/memory/memoryStore';
import { memoryAdviceKey, advisorStatus, type MemoryAdvice } from '#/app/memory/memoryAdvisorTypes';
import { renderMemoryWorkingSet, renderMemoryWorkingSetText } from '#/app/memory/memoryContext';
import {
  IMemorySelector,
  MemorySelector,
  MemorySelectorError,
  selectorInputTokens,
  selectorStats,
  validateSelectorAnswers,
  type MemorySelectorCall,
} from '#/app/memory/memorySelector';
import { memorySelectorBatches, runMemoryAdvice } from '#/app/memory/memoryAdvisorCatalog';
import type { MemoryRecallEntry } from '#/app/memory/memoryRecall';
import {
  IAgentLoopService,
  type BeforeStepContext,
  type AfterStepContext,
  type AppendedToolResultContext,
} from '#/agent/loop/loop';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import type { ToolDidExecuteContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { AgentContextInjectorService } from '#/agent/contextInjector/contextInjectorService';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentProfileService, type SystemPromptContext } from '#/agent/profile/profile';
import {
  DynamicPromptInjection,
  dynamicPromptContent,
  dynamicPromptKey,
  dynamicPromptSnapshotHash,
  IDynamicPromptInjection,
} from '#/agent/profile/dynamicPrompt';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { memoryAuthorityUpdate, projectCurrentMemory } from '#/app/memory/memoryProjection';
import { IAgentUsageService } from '#/agent/usage/usage';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionTodoService } from '#/session/todo/sessionTodo';
import type { TodoNotes } from '#/session/todo/todoNotes';
import { IEventBus } from '#/app/event/eventBus';
import { ILogService } from '#/_base/log/log';
import { IModelService } from '#/kosong/model/model';
import { IModelCatalog, type Model } from '#/kosong/model/catalog';
import { IRequestAdmission, type RequestAttribution } from '#/kosong/model/requestAdmission';
import { IPluginModelRequests, PluginModelRequests } from '#/app/plugin/pluginModelRequests';
import { IRequestIdentityCatalog, RequestIdentityCatalog } from '#/app/requestIdentity/requestIdentityCatalog';
import { IAgentIdentity } from '#/app/agentIdentity/agentIdentity';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IProviderService } from '#/kosong/provider/provider';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { stubBootstrap } from '../bootstrap/stubs';
import { OpenAIResponsesChatProvider } from '#/kosong/provider/bases/openai/openai-responses';
import { ModelRequesterImpl } from '#/kosong/model/modelRequesterImpl';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import { IRequestIdentityInstallation } from '#/session/requestIdentity/requestIdentityRegistry';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { UNKNOWN_CAPABILITY } from '#/kosong/contract/capability';
import type { ModelRequestParams } from '#/kosong/model/modelRequester';

const workspace = 'wd_example_0123456789ab';
const destination = 'example@https://example.test';
const disposables: Array<{ dispose(): unknown }> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const value of disposables.splice(0)) await value.dispose();
});
function entry(
  id: string,
  title = id,
  body = 'Complete remembered condition.',
  scope: MemoryRecallEntry['scope'] = { kind: 'global' },
): MemoryRecallEntry {
  return {
    id,
    title,
    body,
    scope,
    type: 'feedback',
    status: 'active',
    pinned: false,
    revision: 'r1',
    source: { writer: 'user' },
    created: '2026-10-29T00:00:00Z',
    updated: '2026-10-29T00:00:00Z',
    reason: 'Synthetic test',
    basis: { kind: 'human', note: 'Use the whole condition.' },
  };
}
function fixture(
  options: {
    mode?: 'rank' | 'select' | 'off';
    advisorHook?: boolean;
    publishRefreshOnly?: boolean;
    unconfigured?: boolean;
    child?: boolean;
    allowedModels?: string[];
    allowedEfforts?: string[];
    permitted?: boolean;
    supported?: boolean;
    lazy?: boolean;
    enabled?: boolean;
    wait?: number;
    timeout?: number;
    maxCalls?: number;
    source?: import('@kiki/protocol').DecisionSource;
    protocol?: 'chat_json' | 'system_one' | 'pair_score';
    selector?: IMemorySelector;
    call?: (input: MemorySelectorCall) => ReturnType<IMemorySelector['call']>;
  } = {},
) {
  const ix = new TestInstantiationService();
  disposables.push(ix);
  const configChanges = new Emitter<ConfigChangedEvent>();
  disposables.push(configChanges);
  const storeChanges = new Emitter<MemoryStoreChange>();
  disposables.push(storeChanges);
  const policyChanges = new Emitter<{ sessionId?: string }>();
  disposables.push(policyChanges);
  let settings = MemoryConfigSchema.parse({
    enabled: options.enabled ?? true,
    budget: 4_000,
    advisor: options.unconfigured
      ? undefined
      : {
          mode: options.mode ?? 'rank',
          selector: { protocol: options.protocol ?? 'chat_json', model: 'chosen' },
          source: options.source,
          first_step_wait_ms: 'wait' in options ? options.wait : 0,
          timeout_ms: options.timeout ?? 1000,
          max_calls_per_turn: options.maxCalls ?? 3,
        },
  });
  let query = 'Need advice without literal overlap';
  let queryOrigin: import('#/agent/contextMemory/types').PromptOrigin = { kind: 'user' };
  let notes: TodoNotes = {};
  let customMessages: ContextMessage[] | undefined;
  let activeTurn: number | undefined;
  let requestId = 1;
  let generation = 'g1';
  let entries = [
    entry(
      'm_semantic',
      'Old release exception',
      `${'Context. '.repeat(30)}Exception: this must only be used as history.`,
    ),
    entry('m_lexical', 'Need advice', 'Lexical baseline.'),
  ];
  let permitted = options.permitted ?? true;
  const before = new OrderedHookSlot<BeforeStepContext>();
  const tools = new OrderedHookSlot<ToolDidExecuteContext>();
  let published = '';
  const calls = vi.fn(
    options.call ?? options.selector?.call.bind(options.selector) ??
      (async (input: MemorySelectorCall) => {
        input.stats.requests++;
        return input.units.map((unit) => ({
          handle: unit.handle,
          use: input.stage === 'discover' ? ('read' as const) : ('history' as const),
        }));
      }),
  );
  ix.stub(IConfigService, {
    get: <T = unknown>() => settings as T,
    onDidChangeConfiguration: configChanges.event,
  });
  ix.stub(ISessionContext, { sessionId: 'synthetic-session', workspaceId: workspace });
  ix.stub(IAgentScopeContext, {
    agentId: options.child ? 'child' : 'main',
    parentAgentId: options.child ? 'main' : undefined,
  });
  ix.stub(IAgentContextMemoryService, {
    get: () =>
      customMessages ?? [
        {
          id: `prompt-${requestId}`,
          role: 'user',
          content: [{ type: 'text', text: query }],
          toolCalls: [],
          origin: queryOrigin,
        },
      ],
  });
  ix.stub(ISessionTodoService, { getNotes: () => ({ notes }) });
  let prepared = !options.lazy;
  const prepare = vi.fn(async () => {
    prepared = true;
  });
  const snapshotReads = vi.fn(async () => ({ generation, entries: [...entries] }));
  ix.stub(IMemoryStore, {
    prepare,
    get snapshot() {
      return options.supported === false || !prepared ? undefined : snapshotReads;
    },
    checkpoint: async () => generation,
    get: async (scope, id) =>
      entries.find(
        (item) => item.id === id && JSON.stringify(item.scope) === JSON.stringify(scope),
      ),
    onDidChange: storeChanges.event,
  });
  ix.stub(IOptionalCapabilityPolicy, {
    load: async () => {},
    admit: () => ({ admitted: permitted, reason: permitted ? 'admitted' : 'session_off' }),
    onDidChange: policyChanges.event,
  });
  ix.stub(IAgentLoopService, {
    status: () => ({ state: activeTurn === undefined ? 'idle' : 'running', activeTurnId: activeTurn, pendingTurnIds: [], hasPendingRequests: false }),
    hooks: {
      onWillBeginStep: before,
      onDidAppendToolResult: new OrderedHookSlot<AppendedToolResultContext>(),
      onDidFinishStep: new OrderedHookSlot<AfterStepContext>(),
    },
  });
  ix.stub(IAgentToolExecutorService, { hooks: { onDidExecuteTool: tools } });
  ix.stub(IAgentContextInjectorService, {});
  ix.stub(IAgentProfileService, {
    data: () => ({
      modelCapabilities: UNKNOWN_CAPABILITY,
      thinkingLevel: 'off',
      systemPrompt: '',
      boundProfile: options.child
        ? {
            name: 'synthetic-child',
            allowedModels: options.allowedModels ?? ['chosen'],
            allowedEfforts: options.allowedEfforts,
          }
        : undefined,
    }),
  });
  ix.stub(IModelService, { resolveId: (id) => id });
  ix.stub(IModelCatalog, {
    get: () => ({ capabilities: UNKNOWN_CAPABILITY, alwaysThinking: false } as Model),
  });
  const record = vi.fn();
  ix.stub(IAgentUsageService, { record });
  ix.stub(IEventBus, { subscribe: () => ({ dispose() {} }) });
  ix.stub(ILogService, { debug() {} });
  ix.stub(IMemorySelector, {
    describe: options.selector?.describe.bind(options.selector) ?? ((config) =>
      advisorStatus('ready', {
        destination,
        model: config?.selector?.model,
        applicability: 'full_units',
      })),
    call: calls,
  });
  ix.set(IAgentMemorySnapshot, new SyncDescriptor(AgentMemorySnapshot));
  const snapshot = ix.get(IAgentMemorySnapshot);
  before.register('context-injector', async (_context, next) => {
    const refreshed = await snapshot.refreshIfDirty();
    if (options.publishRefreshOnly) published = refreshed ?? published;
    else published = await snapshot.get();
    await next();
  });
  ix.set(IAgentMemoryAdvisor, new SyncDescriptor(AgentMemoryAdvisor));
  const advisor = ix.get(IAgentMemoryAdvisor);
  if (options.advisorHook === false) before.delete('memory-advisor');
  return {
    ix,
    snapshot,
    advisor,
    calls,
    record,
    tools,
    prepare,
    snapshotReads,
    step: async (turnId = 1, firstStepOfTurn = true, signal = new AbortController().signal) => {
      activeTurn = turnId;
      await before.run({ turnId, firstStepOfTurn, step: 1, signal });
    },
    published: () => published,
    setQuery: (value: string, origin: import('#/agent/contextMemory/types').PromptOrigin = { kind: 'user' }) => {
      customMessages = undefined;
      query = value;
      queryOrigin = origin;
      requestId++;
    },
    setMessages: (next: ContextMessage[]) => {
      customMessages = next;
    },
    setNotes: (next: TodoNotes) => {
      notes = next;
    },
    settings: () => settings,
    connectionChanged: () => configChanges.fire({ domain: 'providers', source: 'set', value: {}, previousValue: undefined }),
    configure: (patch: Record<string, unknown>) => {
      settings = MemoryConfigSchema.parse({ ...settings, ...patch });
      configChanges.fire({
        domain: 'memory',
        source: 'set',
        value: settings,
        previousValue: undefined,
      });
    },
    revoke: () => {
      permitted = false;
      policyChanges.fire({});
    },
    mutate: (values: MemoryRecallEntry[]) => {
      entries = values;
      generation += 'x';
      snapshot.invalidate();
    },
    entries: () => entries,
  };
}
async function flush(): Promise<void> {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Memory Advisor lifecycle and snapshot publication', () => {
  it.each([{ mode: 'off' as const }, { unconfigured: true }, { enabled: false }])(
    'keeps disabled paths equivalent to the same snapshot input without the Advisor hook: %j',
    async (options) => {
      const f = fixture({ ...options, lazy: true, wait: 100 });
      const baseline = fixture({ ...options, lazy: true, wait: 100, advisorHook: false });
      for (const firstStepOfTurn of [true, false]) {
        await baseline.step(1, firstStepOfTurn);
        await f.step(1, firstStepOfTurn);
        expect(f.calls).not.toHaveBeenCalled();
        expect(f.prepare.mock.calls).toEqual(baseline.prepare.mock.calls);
        expect(f.published()).toBe(baseline.published());
        expect(f.snapshot.projectionView?.workset?.entries).toEqual(
          baseline.snapshot.projectionView?.workset?.entries,
        );
      }
      if (options.enabled !== false)
        expect(f.published()).toBe(
          renderMemoryWorkingSet(
            { generation: 'g1', entries: f.entries() },
            'Need advice without literal overlap',
            4_000,
            1_000,
          ).text,
        );
    },
  );
  it('prepares lazy snapshot authority only when Advisor is enabled and permissions are admitted', async () => {
    const active = fixture({ lazy: true, wait: 100 });
    await active.step();
    expect(active.prepare).toHaveBeenCalled();
    expect(active.published()).toContain('use=history');
    const denied = fixture({ lazy: true, permitted: false });
    await denied.step();
    expect(denied.prepare).not.toHaveBeenCalled();
    expect(denied.calls).not.toHaveBeenCalled();
  });
  it('discovers outside lexical matches, reads the complete same-revision unit and publishes only at the next step head', async () => {
    const f = fixture();
    await f.step();
    await flush();
    expect(f.published()).not.toContain('use=history');
    await f.step(1, false);
    expect(f.published()).toContain('use=history');
    expect(f.published()).toContain('Exception: this must only be used as history.');
    const discovery = f.calls.mock.calls.find(([input]) => input.stage === 'discover')![0];
    const judgment = f.calls.mock.calls.find(([input]) => input.stage === 'judge')![0];
    expect(discovery.units[0]!.text).not.toContain('this must only be used as history');
    expect(judgment.units[0]!.text).toContain('this must only be used as history');
    expect(judgment.units[0]!.text).toContain('Use the whole condition.');
    expect(f.advisor.status()).toMatchObject({ state: 'selected', logical_calls: 1, requests: 2 });
  });
  it('publishes in the same first step when the bounded wait completes', async () => {
    const f = fixture({ wait: 100 });
    await f.step();
    expect(f.published()).toContain('use=history');
    expect(f.calls).toHaveBeenCalledTimes(2);
    await f.step(1, false);
    expect(f.calls).toHaveBeenCalledTimes(2);
  });
  it('hands the refreshed projection to the prompt publisher after the Advisor reads the request', async () => {
    const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const pending = fixture({ publishRefreshOnly: true, call: async () => gate.promise });
    const baseline = fixture({ publishRefreshOnly: true, advisorHook: false });
    await pending.step();
    await baseline.step();
    expect(pending.calls).toHaveBeenCalledOnce();
    expect(pending.published()).toContain('[m_lexical]');
    expect(pending.published()).toBe(baseline.published());
    const f = fixture({ wait: 100, publishRefreshOnly: true });
    await f.step();
    expect(f.calls).toHaveBeenCalledTimes(2);
    expect(f.published()).toContain('use=history');
    expect(f.published()).toContain('Exception: this must only be used as history.');
    const disabled = fixture({ mode: 'off', publishRefreshOnly: true });
    const disabledBaseline = fixture({ mode: 'off', publishRefreshOnly: true, advisorHook: false });
    await disabled.step();
    await disabledBaseline.step();
    expect(disabled.published()).toBe(disabledBaseline.published());
    expect(disabled.published()).toContain('<memory-workset');
    gate.resolve([]);
  });
  it('cancels in-flight work and clears advice on hot disable; a selector ignoring abort cannot publish late results', async () => {
    const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({ call: async () => gate.promise });
    await f.step();
    const signal = f.calls.mock.calls[0]![0].signal;
    f.configure({ advisor: { ...f.settings().advisor, mode: 'off' } });
    expect(signal.aborted).toBe(true);
    expect(f.advisor.status().state).toBe('off');
    f.configure({ budget: 0, advisor: { ...f.settings().advisor, mode: 'rank' } });
    expect(f.advisor.status().state).toBe('disabled');
    f.configure({ budget: 4_000, advisor: { ...f.settings().advisor, mode: 'off' } });
    gate.resolve([{ handle: 'c0', use: 'read' }]);
    await flush();
    await f.step(1, false);
    expect(f.published()).toBe(
      renderMemoryWorkingSet(
        { generation: 'g1', entries: f.entries() },
        'Need advice without literal overlap',
        4_000,
        1_000,
      ).text,
    );
    expect(f.calls).toHaveBeenCalledTimes(1);
  });
  it.each(['source', 'legacy'] as const)('calls a configured %s without acknowledgements, cancels an old origin and keeps off byte-identical', async (kind) => {
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const requests: string[] = [];
    async function upstream(old: boolean): Promise<{ server: Server; origin: string }> {
      const server = createServer((req, res) => {
        void (async () => {
          let text = ''; for await (const chunk of req) text += String(chunk);
          requests.push(old ? 'old' : 'new');
          const body = JSON.parse(text);
          if (old) { firstStarted.resolve(); await releaseFirst.promise; }
          const answers = Object.fromEntries(Object.entries(body.questions).map(([handle, raw]) => {
            const question = raw as { criteria: Record<string, string> };
            const choice = question.criteria['read'] !== undefined ? 'read' : old ? 'history' : 'apply';
            return [handle, { type: 'choice', choice, confidence: 1, probabilities: Object.fromEntries(Object.keys(question.criteria).map((name) => [name, name === choice ? 1 : 0])) }];
          }));
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ answers }));
        })().catch((error: unknown) => {
          res.destroy(error instanceof Error ? error : new Error('Synthetic upstream request failed', { cause: error }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      disposables.push({ async dispose() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } });
      return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    }
    const old = await upstream(true);
    const next = await upstream(false);
    let baseUrl = `${old.origin}/v1`;
    const ix = new TestInstantiationService();
    disposables.push(ix);
    const model = () => ({ id: 'chosen', name: 'synthetic-model', providerName: 'example', baseUrl, headers: {}, capabilities: UNKNOWN_CAPABILITY, alwaysThinking: false, authProvider: { getAuth: async () => undefined }, credentialSource: 'none' as const });
    ix.stub(IModelCatalog, { get: () => model() as Model, getConnectionEndpoint: () => ({ ...model(), protocol: 'system_one', defaultModel: 'synthetic-model' }) });
    ix.stub(IRequestAdmission, { acquire: async () => ({ release() {} }) });
    ix.stub(IPluginModelRequests, { request: (requester, input, signal, params) => requester.request(input, signal, params as typeof params & { readonly attribution: RequestAttribution }) });
    ix.stub(IRequestIdentityInstallation, { get: async () => 'synthetic-installation' });
    ix.stub(ISessionIndex, { get: async () => undefined });
    ix.set(IMemorySelector, new SyncDescriptor(MemorySelector));
    const f = fixture({ selector: ix.get(IMemorySelector), protocol: 'system_one', source: kind === 'source' ? { kind: 'connection', connection: 'example' } : undefined, timeout: 5_000 });
    expect(f.settings().advisor?.egress_ack).toEqual([]);
    expect(f.advisor.status()).toMatchObject({ state: 'ready', consent_required: false, origin: old.origin });
    await f.step();
    await firstStarted.promise;
    const oldSignal = f.calls.mock.calls[0]![0].signal;
    baseUrl = `${next.origin}/v1`;
    f.connectionChanged();
    expect(oldSignal.aborted).toBe(true);
    expect(f.advisor.status()).toMatchObject({ state: 'ready', consent_required: false, origin: next.origin });
    await f.step(1, false);
    await vi.waitFor(() => expect(f.advisor.status().state).toBe('selected'));
    await f.step(1, false);
    expect(f.published()).toContain('use=apply');
    expect(f.published()).not.toContain('use=history');
    releaseFirst.resolve();
    await flush();
    expect(requests).toEqual(['old', 'new', 'new']);
    const saved = f.settings().advisor;
    f.configure({ advisor: { ...saved, mode: 'off' } });
    await f.step(2);
    expect(f.advisor.status()).toMatchObject({ state: 'off', consent_required: false });
    expect(f.settings().advisor).toEqual({ ...saved, mode: 'off' });
    expect(f.published()).toBe(renderMemoryWorkingSet({ generation: 'g1', entries: f.entries() }, 'Need advice without literal overlap', 4_000, 1_000).text);
    expect(requests).toEqual(['old', 'new', 'new']);
  });
  it('publishes the new lexical baseline when completed advice skipped that topic and the new bounded wait expires', async () => {
    const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({ mode: 'select', publishRefreshOnly: true, wait: 50,
      call: async (input) => input.query.startsWith('Need')
        ? input.units.map((unit) => ({ handle: unit.handle,
            use: input.stage === 'discover' ? 'read' : unit.text.includes('Lexical baseline') ? 'skip' : 'history' }))
        : gate.promise,
    });
    await f.step();
    expect(f.published()).toContain('use=history');
    expect(f.published()).not.toContain('[m_lexical]');
    const query = 'Review the lexical baseline for tomorrow';
    f.setQuery(query);
    await f.step(2);
    expect(f.advisor.status().state).toBe('pending');
    expect(f.published()).toContain('[m_lexical]');
    expect(f.published()).toBe(renderMemoryWorkingSet({ generation: 'g1', entries: f.entries() }, query, 4000, 1000).text);
    gate.resolve([]);
  });
  it('drops old advice immediately on request changes and permits only the new single flight', async () => {
    const first = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({
      call: async (input) =>
        input.query.startsWith('Need')
          ? first.promise
          : input.units.map((unit) => ({
              handle: unit.handle,
              use: input.stage === 'discover' ? 'read' : 'apply',
            })),
    });
    await f.step();
    const old = f.calls.mock.calls[0]![0].signal;
    f.setQuery('Changed request');
    await f.step(2);
    expect(old.aborted).toBe(true);
    first.resolve([{ handle: 'c0', use: 'read' }]);
    await flush();
    await f.step(2, false);
    expect(f.published()).toContain('use=apply');
    expect(f.published()).not.toContain('use=history');
    expect(f.advisor.status().logical_calls).toBe(1);
  });
  it('falls back byte-for-byte after failure and distinguishes a successful zero-selection response', async () => {
    const failed = fixture({
      wait: 100,
      call: async () => {
        throw new MemorySelectorError('invalid_output');
      },
    });
    await failed.step();
    const baseline = renderMemoryWorkingSet(
      { generation: 'g1', entries: failed.entries() },
      'Need advice without literal overlap',
      4_000,
      1_000,
    );
    expect(failed.published()).toBe(baseline.text);
    expect(failed.snapshot.projectionView?.workset?.entries).toEqual(baseline.entries);
    expect(failed.advisor.status()).toMatchObject({ state: 'failed', reason: 'invalid_output' });
    const none = fixture({ wait: 100, call: async () => [] });
    await none.step();
    expect(none.advisor.status().state).toBe('none');
    expect(none.published()).toBe(baseline.text);
  });
  it('resets the circuit after successful requests between structural failures', async () => {
    const f = fixture({ wait: 100 });
    const successful = f.calls.getMockImplementation()!;
    const states: string[] = [];
    for (let turn = 1; turn <= 6; turn++) {
      f.setQuery(`Independent synthetic request ${turn}`);
      f.calls.mockImplementation(
        turn % 2 === 0 ? successful : async () => {
          throw new MemorySelectorError('auth');
        },
      );
      await f.step(turn);
      states.push(f.advisor.status().state);
    }
    expect(states).toEqual(['failed', 'selected', 'failed', 'selected', 'failed', 'selected']);
    expect(f.calls).toHaveBeenCalledTimes(9);
  });
  it.each(['auth', 'protocol', 'capability_mismatch', 'not_permitted'] as const)(
    'opens the circuit only after three consecutive %s failures and resets on configuration changes',
    async (reason) => {
      const f = fixture({
        wait: 100,
        call: async () => {
          throw new MemorySelectorError(reason);
        },
      });
      for (let turn = 1; turn <= 3; turn++) {
        f.setQuery(`Independent synthetic request ${turn}`);
        await f.step(turn);
        expect(f.advisor.status()).toMatchObject({ state: 'failed', reason });
      }
      f.setQuery('Request after three same-class failures');
      await f.step(4);
      expect(f.advisor.status().state).toBe('limited');
      expect(f.calls).toHaveBeenCalledTimes(3);
      f.configure({ advisor: { ...f.settings().advisor, timeout_ms: 2_000 } });
      await f.step(5);
      expect(f.advisor.status()).toMatchObject({ state: 'failed', reason });
      expect(f.calls).toHaveBeenCalledTimes(4);
    },
  );
  it('keeps different failure classes and invalid output from accumulating into a circuit', async () => {
    const f = fixture({ wait: 100 });
    const successful = f.calls.getMockImplementation()!;
    const failures = [
      'auth', 'protocol', 'auth', 'invalid_output', 'auth',
      'invalid_output', 'invalid_output', 'invalid_output',
    ] as const;
    for (const [index, reason] of failures.entries()) {
      f.setQuery(`Independent synthetic request ${index}`);
      f.calls.mockImplementation(async () => {
        throw new MemorySelectorError(reason);
      });
      await f.step(index + 1);
      expect(f.advisor.status()).toMatchObject({ state: 'failed', reason });
    }
    f.calls.mockImplementation(successful);
    f.setQuery('Request after distinct failures');
    await f.step(failures.length + 1);
    expect(f.advisor.status().state).toBe('selected');
    expect(f.calls).toHaveBeenCalledTimes(failures.length + 2);
  });
  it.each(['timeout', 'rate_limited'] as const)(
    'backs off %s and breaks a structural failure streak',
    async (reason) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const f = fixture({ wait: 100 });
      const successful = f.calls.getMockImplementation()!;
      for (const [index, failure] of (['auth', 'auth', reason, 'auth', 'auth'] as const).entries()) {
        f.setQuery(`Independent synthetic request ${index}`);
        f.calls.mockImplementation(async () => {
          throw new MemorySelectorError(failure);
        });
        await f.step(index + 1);
        expect(f.advisor.status()).toMatchObject({ state: 'failed', reason: failure });
        if (failure === reason) {
          f.setQuery('Request during backoff');
          await f.step(index + 10);
          expect(f.advisor.status().state).toBe('limited');
          expect(f.calls).toHaveBeenCalledTimes(index + 1);
          vi.setSystemTime(Date.now() + 5_001);
        }
      }
      f.calls.mockImplementation(successful);
      f.setQuery('Recovered after backoff');
      await f.step(20);
      expect(f.advisor.status().state).toBe('selected');
      expect(f.calls).toHaveBeenCalledTimes(7);
    },
  );
  it('keeps the stable set for judged-empty advice, revalidates forgotten/revised units and retains new unjudged lexical units in select mode', async () => {
    const f = fixture({
      mode: 'select',
      wait: 100,
      call: async (input) =>
        input.units.map((unit) => ({
          handle: unit.handle,
          use: input.stage === 'discover' ? 'read' : 'skip',
        })),
    });
    const baseline = fixture({ mode: 'select', advisorHook: false });
    await f.step();
    await baseline.step();
    expect(f.advisor.status().state).toBe('none');
    expect(f.published()).toBe(baseline.published());
    expect(f.snapshot.projectionView?.workset?.entries.map((unit) => unit.id)).toEqual(['m_lexical']);
    const newEntry = entry('m_new', 'Need advice', 'New unjudged unit.');
    f.mutate([newEntry, { ...f.entries()[0]!, revision: 'r2' }]);
    await f.step(1, false);
    expect(f.published()).toContain('New unjudged unit.');
    expect(f.advisor.status().enumeration).toBe('partial');
    expect(
      f.snapshot.projectionView?.workset?.entries.map((unit) => [unit.id, unit.revision]),
    ).toEqual([['m_new', 'r1']]);
    expect(f.calls).toHaveBeenCalledTimes(2);
  });
  it('stays lazy with unsupported stores and denies capability/child model constraints without contacting a selector', async () => {
    for (const options of [
      { supported: false },
      { permitted: false },
      { child: true, permitted: false },
    ]) {
      const f = fixture(options);
      await f.step();
      expect(f.calls).not.toHaveBeenCalled();
      expect(f.advisor.status().reason).toBe(
        options.supported === false ? 'unsupported_store' : 'not_permitted',
      );
    }
  });
  it('honors independent deadlines, first-step cancellation and per-turn logical budgets', async () => {
    vi.useFakeTimers();
    const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({ wait: 100, timeout: 200, maxCalls: 1, call: async () => gate.promise });
    const stepController = new AbortController();
    const step = f.step(1, true, stepController.signal);
    await flush();
    stepController.abort();
    await step;
    expect(f.calls.mock.calls[0]![0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(201);
    expect(f.advisor.status().reason).toBe('timeout');
    f.setQuery('New request in same turn');
    await f.step(1, false);
    expect(f.calls).toHaveBeenCalledTimes(1);
    expect(f.advisor.status().state).toBe('limited');
    gate.resolve([]);
    await flush();
    expect(f.published()).not.toContain('use=');
  });
  it.each([
    { protocol: 'system_one' as const, wait: undefined, expected: 3_000 },
    { protocol: 'pair_score' as const, wait: undefined, expected: 3_000 },
    { protocol: 'chat_json' as const, wait: undefined, expected: 1_500 },
    { protocol: 'system_one' as const, wait: 1_500, expected: 1_500 },
  ])('waits $expected ms on the first step for $protocol with first_step_wait_ms=$wait', async ({ protocol, wait, expected }) => {
    vi.useFakeTimers();
    const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({ protocol, wait, timeout: 10_000, call: async () => gate.promise, selector: {
      _serviceBrand: undefined,
      describe: (config) => advisorStatus('ready', { destination, protocol: config?.selector?.protocol, applicability: 'full_units' }),
      call: async () => gate.promise,
      probe: async () => { throw new Error('unused'); },
    } });
    expect(f.settings().advisor?.first_step_wait_ms).toBe(wait);
    let done = false;
    const step = f.step().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await step;
    expect(done).toBe(true);
    gate.resolve([]);
  });
  it('lets the default first-step wait follow a source switch without saving it', async () => {
    vi.useFakeTimers();
    const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({ protocol: 'system_one', wait: undefined, timeout: 10_000, call: async () => gate.promise, selector: {
      _serviceBrand: undefined,
      describe: (config) => advisorStatus('ready', { destination, protocol: config?.selector?.protocol, applicability: 'full_units' }),
      call: async () => gate.promise,
      probe: async () => { throw new Error('unused'); },
    } });
    f.configure({ advisor: { ...f.settings().advisor, selector: { protocol: 'chat_json', model: 'chosen' } } });
    expect(f.settings().advisor?.first_step_wait_ms).toBeUndefined();
    let done = false;
    const step = f.step().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1_500);
    await step;
    expect(done).toBe(true);
    gate.resolve([]);
  });
  it('cancels an in-flight request when permissions are revoked', async () => {
    const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({ call: async () => gate.promise });
    await f.step();
    const signal = f.calls.mock.calls[0]![0].signal;
    f.revoke();
    expect(signal.aborted).toBe(true);
    gate.resolve([{ handle: 'c0', use: 'read' }]);
    await flush();
    await f.step(1, false);
    expect(f.advisor.status().reason).toBe('not_permitted');
    expect(f.published()).not.toContain('use=');
  });
  it('recognizes repeated real prompts but does not wake again for an unchanged continuation', async () => {
    const f = fixture({ wait: 100 });
    await f.step();
    await f.step(2);
    expect(f.calls).toHaveBeenCalledTimes(2);
    f.setQuery('Need advice without literal overlap');
    await f.step(3);
    expect(f.calls).toHaveBeenCalledTimes(4);
  });
  it('applies native child model and effort constraints before sending memory', async () => {
    const allowed = fixture({ child: true, wait: 100 });
    await allowed.step();
    expect(allowed.published()).toContain('use=history');
    for (const options of [{ allowedModels: ['other'] }, { allowedEfforts: ['high'] }]) {
      const denied = fixture({ child: true, ...options });
      await denied.step();
      expect(denied.calls).not.toHaveBeenCalled();
      expect(denied.advisor.status().reason).toBe('not_permitted');
    }
  });
  it('drops discoveries revised or expired before the complete-unit read', async () => {
    const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({ call: async () => gate.promise });
    await f.step();
    f.mutate(
      f.entries().map((value, index) =>
        index === 0
          ? { ...value, revision: 'r2' }
          : {
              ...value,
              validity: { until: '2000-01-01T00:00:00Z', check: 'Expired test condition' },
            },
      ),
    );
    gate.resolve([
      { handle: 'c0', use: 'read' },
      { handle: 'c1', use: 'read' },
    ]);
    await flush();
    await f.step(1, false);
    expect(f.calls).toHaveBeenCalledTimes(1);
    expect(f.published()).not.toContain('use=');
    expect(f.advisor.status()).toMatchObject({ state: 'none', enumeration: 'partial' });
  });
  it('keeps one workset through a multi-step tool turn and re-advises only for new human input or a new turn', async () => {
    const f = fixture();
    const shown: string[] = [];
    const step = async (turnId: number, first: boolean) => {
      await f.step(turnId, first);
      await flush();
      if (shown.at(-1) !== f.published()) shown.push(f.published());
    };
    await step(1, true);
    await step(1, false);
    expect(f.calls).toHaveBeenCalledTimes(2);
    expect(f.published()).toContain('use=history');
    const request = f.snapshot.advisorRequest;
    f.setQuery('Background report from a child agent', { kind: 'agent_message', messageId: 'synthetic-message', senderAgentId: 'child', senderTaskName: 'child' });
    f.ix.stub(ISessionTodoService, { getNotes: () => ({ notes: { goal: 'Different goal' } }) });
    await f.tools.run({
      turnId: 1,
      toolCall: { id: 'synthetic-call', name: 'ExampleTool', arguments: '{}' },
      result: { output: 'Synthetic failure', isError: true },
      outcome: 'executed',
    } as ToolDidExecuteContext);
    for (let index = 0; index < 4; index++) await step(1, false);
    expect(f.calls).toHaveBeenCalledTimes(2);
    expect(f.snapshot.advisorRequest).toBe(request);
    expect(shown).toHaveLength(2);
    expect(f.published()).toContain('use=history');
    await step(2, true);
    expect(f.calls).toHaveBeenCalledTimes(4);
    expect(f.snapshot.advisorRequest).toContain('Background report from a child agent');
    expect(f.snapshot.advisorRequest).toContain('Different goal');
    f.setQuery('A new human instruction in the same turn');
    await step(2, false);
    expect(f.calls).toHaveBeenCalledTimes(6);
  });
  it.each([{ enabled: false }, { advisor: undefined }])(
    'hot-disables and removes in-flight configuration: %j',
    async (patch) => {
      const gate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
      const f = fixture({ call: async () => gate.promise });
      await f.step();
      const signal = f.calls.mock.calls[0]![0].signal;
      f.configure(patch);
      expect(signal.aborted).toBe(true);
      gate.resolve([{ handle: 'c0', use: 'read' }]);
      await flush();
      await f.step(1, false);
      expect(f.calls).toHaveBeenCalledTimes(1);
      expect(f.published()).not.toContain('use=');
    },
  );
});

describe('Advisor governed protocols', () => {
  function selector(protocol: 'system_one' | 'pair_score' | 'openai_decisions' = 'system_one') {
    const ix = new TestInstantiationService();
    disposables.push(ix);
    const model = {
      id: 'chosen',
      name: 'arbitrary-remote-name',
      providerName: 'example',
      baseUrl: 'https://example.test/v1',
      capabilities: UNKNOWN_CAPABILITY,
      alwaysThinking: false,
      headers: {},
      authProvider: { getAuth: async () => ({ apiKey: 'synthetic-key' }) },
    } as Model;
    const request = vi.fn(async function* (_input, _signal, params: ModelRequestParams) {
      params.onRequestAttempt?.();
      yield { type: 'attempt.discarded' as const, responseInstanceId: 'first' };
      params.onRequestAttempt?.();
      yield {
        type: 'usage' as const,
        usage: { inputOther: 9, inputCacheRead: 2, inputCacheCreation: 0, output: 3 },
      };
      yield {
        type: 'finish' as const,
        message: {
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: '{"answers":[{"handle":"c0","use":"apply"}]}' }],
          toolCalls: [],
        },
      };
    });
    ix.stub(IModelCatalog, { get: () => model, getRequester: () => ({ model, request }),
      getConnectionEndpoint: () => ({ ...model, protocol, defaultModel: 'connection-default', credentialSource: 'provider' }) });
    const release = vi.fn();
    const acquire = vi.fn(async () => ({ release }));
    ix.stub(IRequestAdmission, { acquire });
    ix.stub(IPluginModelRequests, { request: (requester, input, signal, params) => requester.request(input, signal, params as typeof params & { readonly attribution: RequestAttribution }) });
    ix.stub(IRequestIdentityInstallation, { get: async () => 'synthetic-installation' });
    ix.stub(ISessionIndex, { get: async () => undefined });
    ix.set(IMemorySelector, new SyncDescriptor(MemorySelector));
    return { service: ix.get(IMemorySelector), acquire, release, request };
  }
  const attribution = {
    sessionId: 'synthetic-session',
    agentId: 'main',
    purpose: 'memory_advice',
    logicalRequestId: 'logical',
    waitBudget: { waitedMs: 0 },
  };
  function input(protocol: 'chat_json' | 'system_one' | 'pair_score' | 'openai_decisions'): MemorySelectorCall {
    return {
      config: memoryAdvisorConfigSchema.parse({
        selector: { protocol, model: 'chosen' },
      }),
      stage: 'judge',
      query: 'Synthetic task',
      units: [{ handle: 'c0', text: 'Full body, basis and validity.' }],
      signal: new AbortController().signal,
      stats: selectorStats(),
      attribution,
    };
  }
  it('prefers new model sources over legacy selectors without changing chat request behavior', async () => {
    const f = selector();
    const call = input('pair_score');
    call.config.source = { kind: 'model', model: 'chosen' };
    expect(await f.service.call(call)).toEqual([{ handle: 'c0', use: 'apply' }]);
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.acquire).not.toHaveBeenCalled();
  });
  it('uses connection protocol and arbitrary model overrides, and releases admission on HTTP failure', async () => {
    const f = selector('pair_score');
    const call = input('chat_json');
    call.config.source = { kind: 'connection', connection: 'example', model: 'custom-remote-id' };
    const http = vi.fn(async (_url, init) => {
      expect(JSON.parse(init.body).model).toBe('custom-remote-id');
      return Response.json({ results: [{ index: 0, relevance_score: 0.8 }] });
    });
    vi.stubGlobal('fetch', http);
    expect(await f.service.call(call)).toEqual([{ handle: 'c0', score: 0.8 }]);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.service.describe(call.config, workspace)).toMatchObject({ protocol: 'pair_score', applicability: 'rank_only', consent_required: false });
    for (const [status, reason] of [[401, 'auth'], [429, 'rate_limited']] as const) {
      http.mockImplementationOnce(async () => Response.json({}, { status }));
      await expect(f.service.call(call)).rejects.toMatchObject({ reason });
    }
    http.mockImplementationOnce(async () => new Response('{malformed', { headers: { 'content-type': 'application/json' } }));
    await expect(f.service.call(call)).rejects.toMatchObject({ reason: 'invalid_output' });
    expect(f.release).toHaveBeenCalledTimes(4);
  });
  it.each(['aborted', 'timeout'] as const)('ends a synthetic connection probe on %s and never accepts a late result', async (reason) => {
    const f = selector();
    const call = input('system_one');
    call.config.timeout_ms = 100;
    call.config.source = { kind: 'connection', connection: 'example' };
    const gate = deferred<Response>();
    const started = deferred<void>();
    vi.stubGlobal('fetch', vi.fn(async () => { started.resolve(); return gate.promise; }));
    const controller = new AbortController();
    const pending = f.service.probe(call.config, destination, controller.signal);
    await started.promise;
    if (reason === 'aborted') controller.abort();
    expect(await pending).toMatchObject({ ok: false, status: { reason } });
    gate.resolve(Response.json({ answers: {} }));
    await flush();
    expect(f.release).toHaveBeenCalledOnce();
  });
  it('keeps chat retries separate from logical calls and records known and unknown usage per actual attempt', async () => {
    const f = selector();
    const call = input('chat_json');
    const record = vi.fn();
    expect(await f.service.call({ ...call, record })).toEqual([{ handle: 'c0', use: 'apply' }]);
    expect(call.stats).toMatchObject({
      requests: 2,
      retries: 1,
      inputTokens: 11,
      outputTokens: 3,
      usageKnown: false,
    });
    expect(record.mock.calls.map((args) => args[2])).toEqual([false, true]);
    expect(f.request.mock.calls[0]![2].attribution).toBe(attribution);
  });
  it('asks chat discovery to list only full reads and leaves room for a whole catalog page', async () => {
    const f = selector();
    const call = { ...input('chat_json'), stage: 'discover' as const, units: Array.from({ length: 40 }, (_, index) => ({ handle: `c${index}`, text: `Entry ${index}` })) };
    f.request.mockImplementationOnce(async function* () {
      yield { type: 'finish' as const, message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: '{"answers":[{"handle":"c7","use":"read"}]}' }], toolCalls: [] } };
    });
    expect(await f.service.call(call)).toEqual([{ handle: 'c7', use: 'read' }]);
    const [request, , params] = f.request.mock.calls[0]!;
    const payload = JSON.parse(request.messages[0]!.content[0]!.text);
    expect(payload.contract).toContain('omitted entries are skipped');
    expect(payload.contract).not.toContain('read|skip');
    expect(params.maxCompletionTokens).toBe(5_696);
  });
  it('projects Codex memory identity end to end from chat_json through the real provider wire', async () => {
    const captured: { headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured.push({ headers: { ...req.headers }, body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown> });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_mem', status: 'completed',
            output: [{ id: 'msg_1', role: 'assistant', status: 'completed', type: 'message', content: [{ annotations: [], text: '{"answers":[{"handle":"c0","use":"apply"}]}', type: 'output_text' }] }],
            usage: { input_tokens: 12, output_tokens: 4 },
          },
        })}

`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    disposables.push({ async dispose() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

    const ix = new TestInstantiationService();
    disposables.push(ix);
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-code-memory-wire-test'));
    ix.stub(IConfigService, { get: <T,>() => undefined as T });
    const identityDocs = new Map<string, unknown>();
    ix.stub(IAtomicDocumentStore, {
      get: async <T,>(_scope: string, key: string) => structuredClone(identityDocs.get(key)) as T | undefined,
      set: async (_scope: string, key: string, value: unknown) => { identityDocs.set(key, structuredClone(value)); },
    });
    ix.set(IRequestIdentityCatalog, new SyncDescriptor(RequestIdentityCatalog));
    ix.stub(IProviderService, { get: () => ({ requestIdentity: { preset: 'codex_compatible' } }) });
    ix.stub(IModelService, { resolveId: () => undefined, get: () => undefined });
    ix.stub(IAgentIdentity, { current: () => ({ displayName: undefined, slug: undefined, outboundUserAgent: 'synthetic-agent', thirdPartyUserAgent: undefined, requestHeaders: {}, upstreamRequestHeaders: {} }) });
    ix.set(IPluginModelRequests, new SyncDescriptor(PluginModelRequests));
    ix.stub(IRequestIdentityInstallation, { get: async () => 'inst-memory-e2e' });
    ix.stub(ISessionIndex, { get: async () => ({ id: 'synthetic-session', workspaceId: workspace, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, archived: false }) });
    ix.stub(IRequestAdmission, { acquire: async () => ({ release() {} }) });
    const model = {
      id: 'chosen', name: 'gpt-5-codex', providerName: 'fixture', baseUrl,
      protocol: 'openai_responses', providerType: 'fixture',
      headers: {}, capabilities: UNKNOWN_CAPABILITY, alwaysThinking: false,
      authProvider: { getAuth: async () => undefined },
    } as Model;
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5-codex', apiKey: 'YOUR_API_KEY', baseUrl });
    const protocolRegistry = new ProtocolAdapterRegistry();
    disposables.push(protocolRegistry);
    vi.spyOn(protocolRegistry, 'createChatProvider').mockReturnValue(provider);
    const requester = new ModelRequesterImpl(model, protocolRegistry);
    ix.stub(IModelCatalog, { get: () => model, getRequester: () => requester });
    ix.set(IMemorySelector, new SyncDescriptor(MemorySelector));
    const service = ix.get(IMemorySelector);

    const call = input('chat_json');
    const record = vi.fn();
    expect(await service.call({ ...call, record })).toEqual([{ handle: 'c0', use: 'apply' }]);
    expect(captured).toHaveLength(1);
    const { headers, body } = captured[0]!;
    expect(headers['originator']).toBe('codex_cli_rs');
    expect(String(headers['user-agent'])).toMatch(/^codex_cli_rs\//u);
    expect(headers['x-codex-installation-id']).toBe('inst-memory-e2e');
    expect(headers['x-openai-subagent']).toBe('memory_consolidation');
    const sessionId = headers['session-id'];
    expect(String(sessionId)).toMatch(/^[0-9a-f-]{36}$/u);
    expect(headers['thread-id']).toBeDefined();
    const canonical = JSON.parse(String(headers['x-codex-turn-metadata'])) as Record<string, unknown>;
    expect(canonical).toMatchObject({
      request_kind: 'memory',
      thread_source: 'memory_consolidation',
      turn_trigger: 'memory_consolidation',
    });
    expect(canonical['turn_id']).toBeDefined();
    for (const threadKey of ['installation_id', 'session_id', 'thread_id', 'window_id']) {
      expect(canonical).not.toHaveProperty(threadKey);
    }
    const metadata = body['client_metadata'] as Record<string, unknown>;
    expect(metadata['session_id']).toBe(sessionId);
    expect(metadata['thread_id']).toBeDefined();
    expect(metadata['x-codex-window-id']).toBeDefined();
    expect(metadata['turn_id']).toBeDefined();
    expect(metadata['x-codex-installation-id']).toBe('inst-memory-e2e');
    expect(metadata['x-openai-subagent']).toBe('memory_consolidation');
    expect(metadata['x-codex-turn-metadata']).toBe(String(headers['x-codex-turn-metadata']));
    expect(body['prompt_cache_key']).toBe(sessionId);
    expect(record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ inputOther: 12, output: 4 }), true);
  });
  it('keeps one logicalRequestId and one shared waitBudget reference across paginated discover and judge batches', async () => {
    const attributions: RequestAttribution[] = [];
    const model = {
      id: 'chosen', name: 'arbitrary-remote-name', providerName: 'example',
      baseUrl: 'https://example.test/v1', capabilities: UNKNOWN_CAPABILITY,
      alwaysThinking: false, headers: {},
      protocol: 'openai_responses',
      authProvider: { getAuth: async () => undefined },
    } as Model;
    const request = vi.fn(async function* (_input, _signal, params: ModelRequestParams) {
      attributions.push((params as typeof params & { readonly attribution: RequestAttribution }).attribution);
      params.onRequestAttempt?.();
      const payload = JSON.parse(_input.messages[0]!.content[0]!.text) as { stage: string; units: { handle: string }[] };
      const use = payload.stage === 'discover' ? 'read' : 'apply';
      const answers = payload.units.map((unit) => ({ handle: unit.handle, use }));
      yield { type: 'finish' as const, message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: JSON.stringify({ answers }) }], toolCalls: [] } };
    });
    const ix = new TestInstantiationService();
    disposables.push(ix);
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-code-memory-attribution-test'));
    ix.stub(IConfigService, { get: <T,>() => undefined as T });
    const identityDocs = new Map<string, unknown>();
    ix.stub(IAtomicDocumentStore, {
      get: async <T,>(_scope: string, key: string) => structuredClone(identityDocs.get(key)) as T | undefined,
      set: async (_scope: string, key: string, value: unknown) => { identityDocs.set(key, structuredClone(value)); },
    });
    ix.set(IRequestIdentityCatalog, new SyncDescriptor(RequestIdentityCatalog));
    ix.stub(IProviderService, { get: () => ({ requestIdentity: { preset: 'codex_compatible' } }) });
    ix.stub(IModelService, { resolveId: () => undefined, get: () => undefined });
    ix.stub(IAgentIdentity, { current: () => ({ displayName: undefined, slug: undefined, outboundUserAgent: 'synthetic-agent', thirdPartyUserAgent: undefined, requestHeaders: {}, upstreamRequestHeaders: {} }) });
    ix.set(IPluginModelRequests, new SyncDescriptor(PluginModelRequests));
    ix.stub(IRequestIdentityInstallation, { get: async () => 'inst-attribution' });
    ix.stub(ISessionIndex, { get: async () => ({ id: 'synthetic-session', workspaceId: workspace, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, archived: false }) });
    ix.stub(IRequestAdmission, { acquire: async () => ({ release() {} }) });
    ix.stub(IModelCatalog, { get: () => model, getRequester: () => ({ model, request }) });
    ix.set(IMemorySelector, new SyncDescriptor(MemorySelector));
    const selectorService = ix.get(IMemorySelector);
    const memoryEntries = [entry('m0'), entry('m1'), entry('m2'), entry('m3')];
    ix.stub(IMemoryStore, {
      get: async (scope: unknown, id: string) => memoryEntries.find((item) => item.id === id && JSON.stringify(item.scope) === JSON.stringify(scope)),
    });
    const runAttribution: RequestAttribution = {
      sessionId: 'synthetic-session',
      agentId: 'main',
      purpose: 'memory_advice',
      logicalRequestId: 'logical-run',
      waitBudget: { waitedMs: 0 },
    };
    const config = memoryAdvisorConfigSchema.parse({
      selector: { protocol: 'chat_json', model: 'chosen' },
      catalog_page_items: 1,
      max_catalog_pages: 4,
      judge_input_tokens: 340,
    });
    const advice = await runMemoryAdvice({
      config,
      view: { generation: 'g1', entries: [...memoryEntries] },
      query: 'Synthetic task',
      fingerprint: 'fingerprint',
      selector: selectorService,
      store: ix.get(IMemoryStore),
      signal: new AbortController().signal,
      attribution: runAttribution,
      stats: selectorStats(),
      status: advisorStatus('ready'),
      record: () => undefined,
    });
    expect(advice.items).toHaveLength(4);
    expect(attributions.length).toBeGreaterThanOrEqual(3);
    expect(attributions).toHaveLength(8);
    for (const captured of attributions) {
      expect(captured.logicalRequestId).toBe('logical-run');
      expect(captured.waitBudget).toBe(runAttribution.waitBudget);
    }
  });

  it('uses System One criteria and probability answers, admission, provider credentials and real usage fields', async () => {
    const f = selector();
    const http = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      expect(Object.keys(body.questions.c0.criteria)).toEqual(['apply', 'history', 'skip']);
      expect(body.questions.c0.criteria.apply).toContain('current premise');
      expect(body.questions.c0.criteria.history).toContain('without current authority');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer synthetic-key');
      return Response.json({
        model: 'arbitrary-remote-name',
        answers: {
          c0: {
            type: 'choice',
            choice: 'history',
            confidence: 0.9,
            probabilities: { apply: 0.1, history: 0.8, skip: 0.1 },
          },
        },
        usage: { input_tokens: 17, output_tokens: 4 },
      });
    });
    vi.stubGlobal('fetch', http);
    const call = input('system_one');
    const record = vi.fn();
    expect(await f.service.call({ ...call, record })).toEqual([{ handle: 'c0', use: 'history' }]);
    expect(http.mock.calls[0]![0].toString()).toBe('https://example.test/v1/systemone');
    expect(f.acquire).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ inputOther: 17, output: 4 }),
      true,
    );
  });
  it('reports the effective first-step wait and the default of the resolved source protocol', () => {
    const decision = selector('system_one');
    const config = input('system_one').config;
    expect(config.first_step_wait_ms).toBeUndefined();
    expect(decision.service.describe(config, workspace)).toMatchObject({ first_step_wait_ms: 3_000, first_step_wait_default_ms: 3_000 });
    expect(decision.service.describe({ ...config, first_step_wait_ms: 1_500 }, workspace)).toMatchObject({ first_step_wait_ms: 1_500, first_step_wait_default_ms: 3_000 });
    const chat = selector().service.describe(input('chat_json').config, workspace);
    expect(chat).toMatchObject({ protocol: 'chat_json', first_step_wait_ms: 1_500, first_step_wait_default_ms: 1_500 });
    const openai = selector('openai_decisions').service.describe(input('openai_decisions').config, workspace);
    expect(openai).toMatchObject({ protocol: 'openai_decisions', applicability: 'full_units', first_step_wait_ms: 3_000, first_step_wait_default_ms: 3_000 });
  });

  it('uses OpenAI Decisions input_text + input_json choice questions across discover and judge, maps refusal to skip, and keeps output_tokens: 0 as known usage', async () => {
    const f = selector('openai_decisions');
    const http = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body) as {
        model: string;
        input: { role: string; content: { type: string; text?: string; data?: { stage: string; units: { handle: string }[] } }[] }[];
        questions: { type: string; name: string; instructions: string; choices: { value: string }[] }[];
      };
      expect(body.input[0]?.role).toBe('user');
      expect(body.input[0]?.content.map((part) => part.type)).toEqual(['input_text', 'input_json']);
      const stage = body.input[0]?.content[1]?.data?.stage;
      if (stage === 'discover') {
        expect(body.questions[0]?.choices.map((c) => c.value)).toEqual(['read', 'skip']);
        return Response.json({
          answers: [
            { type: 'choice', name: 'c0', choice: 'read', probabilities: [{ value: 'read', probability: 0.92 }, { value: 'skip', probability: 0.08 }] },
            { type: 'refusal', name: 'c1', reason: null },
          ],
          usage: { input_tokens: 80, output_tokens: 0, input_tokens_details: { cached_tokens: 15, cache_write_tokens: 0 } },
        });
      }
      expect(body.questions[0]?.choices.map((c) => c.value)).toEqual(['apply', 'history', 'skip']);
      return Response.json({
        answers: [
          { type: 'choice', name: 'c0', choice: 'history', probabilities: [{ value: 'apply', probability: 0.1 }, { value: 'history', probability: 0.85 }, { value: 'skip', probability: 0.05 }] },
          { type: 'refusal', name: 'c1', reason: 'No clear instruction' },
        ],
        usage: { input_tokens: 95, output_tokens: 0 },
      });
    });
    vi.stubGlobal('fetch', http);
    const discoverCall = {
      ...input('openai_decisions'),
      stage: 'discover' as const,
      units: [{ handle: 'c0', text: 'Entry zero' }, { handle: 'c1', text: 'Entry one' }],
    };
    const record = vi.fn();
    expect(await f.service.call({ ...discoverCall, record })).toEqual([
      { handle: 'c0', use: 'read' },
      { handle: 'c1', use: 'skip' },
    ]);
    expect(http.mock.calls[0]![0].toString()).toBe('https://example.test/v1/decisions');
    expect(discoverCall.stats).toMatchObject({
      requests: 1,
      inputTokens: 80,
      outputTokens: 0,
      usageKnown: true,
    });
    expect(record).toHaveBeenCalledWith(
      expect.anything(),
      { inputOther: 65, inputCacheRead: 15, inputCacheCreation: 0, output: 0 },
      true,
    );

    const judgeCall = {
      ...input('openai_decisions'),
      stage: 'judge' as const,
      units: [{ handle: 'c0', text: 'Full zero' }, { handle: 'c1', text: 'Full one' }],
    };
    expect(await f.service.call(judgeCall)).toEqual([
      { handle: 'c0', use: 'history' },
      { handle: 'c1', use: 'skip' },
    ]);
    expect(judgeCall.stats.usageKnown).toBe(true);
  });
  it('describes System One choices so discovery reads defaults and exceptions the answer depends on', async () => {
    const f = selector();
    const http = vi.fn(async (_url, init) => {
      const criteria = JSON.parse(init.body).questions.c0.criteria;
      expect(Object.keys(criteria)).toEqual(['read', 'skip']);
      expect(criteria.read).toContain('default, exception');
      expect(criteria.skip).not.toBe('skip');
      return Response.json({
        answers: { c0: { type: 'choice', choice: 'read', confidence: 0.4, probabilities: { read: 0.7, skip: 0.3 } } },
      });
    });
    vi.stubGlobal('fetch', http);
    expect(await f.service.call({ ...input('system_one'), stage: 'discover' })).toEqual([{ handle: 'c0', use: 'read' }]);
    expect(http).toHaveBeenCalledOnce();
  });
  it('uses standard rerank index/score output without manufacturing applicability and rejects select mode', async () => {
    const f = selector();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ results: [{ index: 0, relevance_score: 0.85 }] })),
    );
    const call = input('pair_score');
    const result = await f.service.call(call);
    expect(result).toEqual([{ handle: 'c0', score: 0.85 }]);
    expect(call.stats.usageKnown).toBe(false);
    const config = { ...call.config, mode: 'select' as const };
    expect(f.service.describe(config, workspace).reason).toBe('capability_mismatch');
    await expect(f.service.call({ ...call, config })).rejects.toMatchObject({
      reason: 'capability_mismatch',
    });
  });
  it('does not require acknowledgements, rejects cross-origin endpoints, and binds synthetic probes to the requested destination', async () => {
    const f = selector();
    const call = input('system_one');
    expect(f.service.describe(call.config, 'other-workspace')).toMatchObject({ state: 'ready', consent_required: false });
    expect(f.service.describe({ ...call.config, egress_ack: [{ workspace_id: 'old-workspace', destination: 'old@https://old.test' }] })).toMatchObject({ state: 'ready', consent_required: false });
    const config = {
      ...call.config,
      selector: { ...call.config.selector!, endpoint: 'https://another.test/systemone' },
    };
    expect(f.service.describe(config, workspace).reason).toBe('protocol');
    const http = vi.fn();
    vi.stubGlobal('fetch', http);
    expect(await f.service.probe(call.config, 'wrong')).toMatchObject({ ok: false, status: { reason: 'protocol', consent_required: false } });
    expect(http).not.toHaveBeenCalled();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        expect(JSON.stringify(body)).toContain('Synthetic connection test');
        const probabilities =
          body.questions.c0.criteria.read === undefined
            ? { apply: 1, history: 0, skip: 0 }
            : { read: 1, skip: 0 };
        return Response.json({
          answers: {
            c0: {
              type: 'choice',
              choice: Object.keys(probabilities)[0],
              confidence: 1,
              probabilities,
            },
          },
        });
      }),
    );
    expect((await f.service.probe({ ...call.config, mode: 'off' }, destination)).ok).toBe(true);
  });
  it('classifies malformed HTTP JSON as invalid output and records total-only usage as unknown', async () => {
    const f = selector();
    const call = input('pair_score');
    const record = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(null)),
    );
    await expect(f.service.call({ ...call, record })).rejects.toMatchObject({
      reason: 'invalid_output',
    });
    expect(record).toHaveBeenCalledWith(expect.anything(), expect.anything(), false);
    const next = input('pair_score');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          results: [{ index: 0, relevance_score: 0.5 }],
          usage: { total_tokens: 15 },
        }),
      ),
    );
    await f.service.call(next);
    expect(next.stats.usageKnown).toBe(false);
    expect(next.stats.inputTokens).toBe(0);
  });
  it('strictly rejects missing, duplicate, foreign and phase-invalid outputs', () => {
    const units = [{ handle: 'c0', text: 'Unit' }];
    for (const raw of [
      [],
      [{ handle: 'foreign', use: 'apply' }],
      [{ handle: 'c0', use: 'read' }],
      [
        { handle: 'c0', use: 'apply' },
        { handle: 'c0', use: 'skip' },
      ],
    ])
      expect(() => validateSelectorAnswers(raw, units, 'judge', false)).toThrow('invalid_output');
    expect(() =>
      validateSelectorAnswers([{ handle: 'c0', score: Infinity }], units, 'judge', true),
    ).toThrow('invalid_output');
    expect(
      memorySelectorBatches([{ handle: 'c0', text: 'x'.repeat(5_000) }], 'query', 40, 256).omitted,
    ).toBe(1);
  });
  it.each(['chat_json', 'system_one', 'pair_score', 'openai_decisions'] as const)(
    'batches the complete %s wire payload and rejects an oversized call before admission',
    async (protocol) => {
      const f = selector();
      const call = input(protocol);
      const config = { ...call.config, judge_input_tokens: 1200 };
      const units = Array.from({ length: 40 }, (_, index) => ({
        handle: `c${index}`,
        text: 'Complete condition. '.repeat(12),
      }));
      const result = memorySelectorBatches(
        units,
        call.query,
        40,
        1200,
        (items) => selectorInputTokens(config, 'judge', call.query, items) + 128,
      );
      expect(result.omitted).toBe(0);
      expect(result.batches.length).toBeGreaterThan(1);
      for (const batch of result.batches)
        expect(selectorInputTokens(config, 'judge', call.query, batch)).toBeLessThanOrEqual(1200);
      const http = vi.fn();
      vi.stubGlobal('fetch', http);
      await expect(
        f.service.call({
          ...call,
          config,
          units: [{ handle: 'c0', text: 'Large condition. '.repeat(10_000) }],
        }),
      ).rejects.toMatchObject({ reason: 'input_budget' });
      expect(f.acquire).not.toHaveBeenCalled();
      expect(http).not.toHaveBeenCalled();
      expect(f.request).not.toHaveBeenCalled();
    },
  );
});

describe('Advisor fixed-budget assembly', () => {
  it('replaces lexical results inside the actual renderer budget while exact IDs and complete-unit ceilings remain authoritative', () => {
    const a = entry('m_advice', 'No overlap', 'a'.repeat(100));
    const l1 = entry('m_lex1', 'needle', 'b'.repeat(100));
    const l2 = entry('m_lex2', 'needle', 'c'.repeat(100));
    const view = { generation: 'g1', entries: [a, l1, l2] };
    const advice: MemoryAdvice = {
      fingerprint: 'f',
      generation: 'g1',
      mode: 'rank',
      seen: view.entries.map(memoryAdviceKey),
      items: [{ key: memoryAdviceKey(a), revision: a.revision, use: 'apply' }],
      status: advisorStatus('selected'),
    };
    const budget = renderMemoryWorkingSetText(
      'g1',
      [a, l1],
      new Map([[memoryAdviceKey(a), 'apply']]),
    ).length;
    const baseline = renderMemoryWorkingSet(view, 'needle', budget, 10_000);
    expect(baseline.entries.map((item) => item.id)).toEqual(['m_lex1', 'm_lex2']);
    const ranked = renderMemoryWorkingSet(view, 'needle', budget, 10_000, Date.now(), advice);
    expect(ranked.entries.map((item) => item.id)).toEqual(['m_advice', 'm_lex1']);
    expect(
      renderMemoryWorkingSet(view, '[m_lex2] needle', budget, 10_000, Date.now(), advice)
        .entries[0]!.id,
    ).toBe('m_lex2');
    const huge = { ...l2, body: 'z'.repeat(budget) };
    expect(
      renderMemoryWorkingSet(
        { ...view, entries: [a, l1, huge] },
        '[m_lex2]',
        budget,
        10_000,
        Date.now(),
        advice,
      ).entries.map((item) => item.id),
    ).not.toContain('m_lex2');
  });
  it('labels rank-only advice as recommended and never reports it as empty or applicable', () => {
    const a = entry('m_rank');
    const advice: MemoryAdvice = {
      fingerprint: 'f',
      generation: 'g1',
      mode: 'rank',
      seen: [memoryAdviceKey(a)],
      items: [{ key: memoryAdviceKey(a), revision: a.revision, use: 'recommended', score: 0.8 }],
      status: advisorStatus('selected', { applicability: 'rank_only', recommended_count: 1 }),
    };
    const result = renderMemoryWorkingSet(
      { generation: 'g1', entries: [a] },
      'no overlap',
      4_000,
      1_000,
      Date.now(),
      advice,
    );
    expect(result.text).toContain('use=recommended');
    expect(result.text).not.toContain('use=apply');
    expect(result.entries).toHaveLength(1);
  });
  it('omits unselected recommended uses from header and avoids projection flips when an unselected recommended entry changes', async () => {
    const exact = entry('m_exact', 'Exact match', 'Short exact condition.');
    const huge = entry('m_huge', 'Oversized semantic', 'z'.repeat(1_500));
    const view = { generation: 'g1', entries: [exact, huge] };
    const budget = 500;
    const advice: MemoryAdvice = {
      fingerprint: 'f-unselected',
      generation: 'g1',
      mode: 'rank',
      seen: [memoryAdviceKey(exact), memoryAdviceKey(huge)],
      items: [{ key: memoryAdviceKey(huge), revision: huge.revision, use: 'apply' }],
      status: advisorStatus('selected'),
    };
    const rendered = renderMemoryWorkingSet(view, '[m_exact]', budget, 1_000, Date.now(), advice);
    expect(rendered.entries.map((item) => item.id)).toEqual(['m_exact']);
    expect(rendered.uses.size).toBe(0);
    expect(rendered.text).not.toContain('Advisor recommendations may omit');
    const afterMutation = renderMemoryWorkingSet(
      { generation: 'g2', entries: [exact, { ...huge, status: 'archived', revision: 'r2' }] },
      '[m_exact]',
      budget,
      1_000,
      Date.now(),
      advice,
    );
    expect(afterMutation.entries.map((item) => item.id)).toEqual(['m_exact']);
    expect(afterMutation.text.replace('generation=g2', 'generation=g1')).toBe(rendered.text);
  });
});

describe('Memory three-layer convergence regressions', () => {
  it('clears old select skips before B baseline, delivers one late discovery C without rereading store.snapshot, and never oscillates back', async () => {
    const entryA = entry('m_alpha', 'Alpha guide', 'Alpha deployment rule.');
    const entryB = entry('m_beta', 'Beta checklist', 'Beta lexical baseline.');
    const entryC = entry('m_gamma', 'Hidden constraint', 'Gamma late semantic discovery.');
    const gateB = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const f = fixture({
      mode: 'select',
      publishRefreshOnly: true,
      wait: 40,
      call: async (input) => {
        input.stats.requests++;
        if (input.query.includes('Alpha')) {
          if (input.stage === 'discover') {
            return input.units.map((unit) => ({ handle: unit.handle, use: 'read' as const }));
          }
          return input.units.map((unit) => ({
            handle: unit.handle,
            use: unit.text.includes('Alpha') ? ('apply' as const) : ('skip' as const),
          }));
        }
        if (input.stage === 'discover') return gateB.promise;
        return input.units.map((unit) => ({
          handle: unit.handle,
          use: unit.text.includes('Gamma') ? ('apply' as const) : ('skip' as const),
        }));
      },
    });
    f.mutate([entryA, entryB, entryC]);
    f.setQuery('Run Alpha guide');
    await f.step(1, true);
    expect(f.published()).toContain('Alpha deployment rule.');
    expect(f.published()).toContain('use=apply');
    expect(f.published()).not.toContain('Beta lexical baseline.');
    const readsAfterA = f.snapshotReads.mock.calls.length;

    f.setQuery('Run Beta checklist');
    await f.step(2, true);
    expect(f.advisor.status().state).toBe('pending');
    expect(f.published()).toContain('Beta lexical baseline.');
    expect(f.published()).not.toContain('Alpha deployment rule.');
    expect(f.snapshotReads).toHaveBeenCalledTimes(readsAfterA);

    gateB.resolve([
      { handle: 'c1', use: 'read' },
      { handle: 'c2', use: 'read' },
    ]);
    await flush();
    await f.step(2, false);
    const latePublished = f.published();
    expect(latePublished).toContain('Gamma late semantic discovery.');
    expect(latePublished).toContain('use=apply');
    expect(latePublished).not.toContain('Beta lexical baseline.');
    expect(f.snapshotReads).toHaveBeenCalledTimes(readsAfterA);

    await f.step(2, false);
    expect(f.published()).toBe(latePublished);
    expect(f.snapshotReads).toHaveBeenCalledTimes(readsAfterA);
  });

  it('treats same-text new message IDs as a fresh selection generation and drops previous advice before waiting', async () => {
    const secondGate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    let selectionWave = 0;
    const f = fixture({
      mode: 'select',
      publishRefreshOnly: true,
      wait: 40,
      call: async (input) => {
        input.stats.requests++;
        if (input.stage === 'discover') selectionWave++;
        if (selectionWave === 1) {
          return input.units.map((unit) => ({
            handle: unit.handle,
            use: input.stage === 'discover' ? ('read' as const) : unit.text.includes('Lexical') ? ('skip' as const) : ('history' as const),
          }));
        }
        return secondGate.promise;
      },
    });
    await f.step(1, true);
    expect(f.published()).toContain('use=history');
    expect(f.published()).not.toContain('[m_lexical]');

    f.setQuery('Need advice without literal overlap');
    await f.step(2, true);
    expect(f.published()).toContain('[m_lexical]');
    expect(f.published()).not.toContain('use=history');
    secondGate.resolve([]);
    await flush();
  });

  it('adopts mid-turn parent reassignment on child agents while ignoring task origins and deferring peer agent messages to the next turn', async () => {
    const f = fixture({ child: true, wait: 100 });
    f.setMessages([
      {
        id: 'parent-1',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'm1', senderAgentId: 'main', senderTaskName: 'main' },
        content: [{ type: 'text', text: 'Initial parent directive' }],
      },
    ]);
    await f.step(1, true);
    expect(f.calls).toHaveBeenCalledTimes(2);
    expect(f.published()).toContain('use=history');

    f.setMessages([
      {
        id: 'parent-1',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'm1', senderAgentId: 'main', senderTaskName: 'main' },
        content: [{ type: 'text', text: 'Initial parent directive' }],
      },
      {
        id: 'task-1',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'task', taskId: 't1', status: 'completed', notificationId: 'n1' },
        content: [{ type: 'text', text: 'Background task notification' }],
      },
    ]);
    await f.step(1, false);
    expect(f.calls).toHaveBeenCalledTimes(2);
    expect(f.snapshot.advisorRequest).toContain('Initial parent directive');

    f.setMessages([
      {
        id: 'parent-1',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'm1', senderAgentId: 'main', senderTaskName: 'main' },
        content: [{ type: 'text', text: 'Initial parent directive' }],
      },
      {
        id: 'peer-1',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'm2', senderAgentId: 'peer-worker', senderTaskName: 'peer' },
        content: [{ type: 'text', text: 'Peer status update' }],
      },
    ]);
    await f.step(1, false);
    expect(f.calls).toHaveBeenCalledTimes(2);
    expect(f.snapshot.advisorRequest).toContain('Initial parent directive');

    f.setMessages([
      {
        id: 'parent-1',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'm1', senderAgentId: 'main', senderTaskName: 'main' },
        content: [{ type: 'text', text: 'Initial parent directive' }],
      },
      {
        id: 'parent-2',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'm3', senderAgentId: 'main', senderTaskName: 'main' },
        content: [{ type: 'text', text: 'Urgent parent reassignment' }],
      },
    ]);
    await f.step(1, false);
    expect(f.calls).toHaveBeenCalledTimes(4);
    expect(f.snapshot.advisorRequest).toContain('Urgent parent reassignment');

    f.setMessages([
      {
        id: 'parent-2',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'm3', senderAgentId: 'main', senderTaskName: 'main' },
        content: [{ type: 'text', text: 'Urgent parent reassignment' }],
      },
      {
        id: 'peer-2',
        role: 'user',
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'm4', senderAgentId: 'peer-worker', senderTaskName: 'peer' },
        content: [{ type: 'text', text: 'Next turn peer message' }],
      },
    ]);
    await f.step(2, true);
    expect(f.calls).toHaveBeenCalledTimes(6);
    expect(f.snapshot.advisorRequest).toContain('Next turn peer message');
  });

  it('re-selects on genuine free-text notes.next pivots even with identical lexical recall, while skipping normalized equivalent and administrative note updates', async () => {
    const schemaRule = entry('m_schema', 'Schema rule', 'Schema migrations require backups.');
    const rollbackRule = entry('m_rollback', 'Rollback rule', 'Rollback must drain queues first.');
    const lexRule = entry('m_lex', 'Release', 'Release baseline.');
    const f = fixture({
      mode: 'rank',
      wait: 100,
      call: async (input) => {
        input.stats.requests++;
        if (input.stage === 'discover') {
          return input.units.map((unit) => ({ handle: unit.handle, use: 'read' as const }));
        }
        const target = input.query.includes('rollback') ? 'Rollback' : 'Schema';
        return input.units.map((unit) => ({
          handle: unit.handle,
          use: unit.text.includes(target) ? ('apply' as const) : ('skip' as const),
        }));
      },
    });
    f.mutate([schemaRule, rollbackRule, lexRule]);
    f.setQuery('Continue release');
    f.setNotes({ goal: 'Release', next: 'Prepare schema', evidence: 'Checked [m_lex]' });
    await f.step(1, true);
    expect(f.calls).toHaveBeenCalledTimes(2);
    expect(f.published()).toContain('Schema migrations require backups.');
    const initialReads = f.snapshotReads.mock.calls.length;

    f.setNotes({
      goal: '  Release  ',
      next: '  Prepare   schema \r\n\n',
      evidence: 'Checked [m_lex] and archived logs [m_lex]',
      decided: 'Keep existing rollout cadence',
      files: 'src/release.ts',
      open: 'none',
    });
    await f.step(2, true);
    expect(f.calls).toHaveBeenCalledTimes(2);
    expect(f.snapshotReads).toHaveBeenCalledTimes(initialReads);
    expect(f.published()).toContain('Schema migrations require backups.');

    f.setNotes({
      goal: 'Release',
      next: 'Audit rollback readiness',
      evidence: 'Checked [m_lex]',
    });
    await f.step(3, true);
    expect(f.calls).toHaveBeenCalledTimes(4);
    expect(f.snapshotReads).toHaveBeenCalledTimes(initialReads);
    expect(f.published()).toContain('Rollback must drain queues first.');
  });

  it('applies revocation and expiry occurring inside first-step wait immediately without publishing stale advice', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-29T00:00:00Z'));

    const revokeGate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const revoked = fixture({
      wait: 200,
      call: async (input) => {
        if (input.stage === 'discover') return revokeGate.promise;
        return input.units.map((unit) => ({ handle: unit.handle, use: 'apply' as const }));
      },
    });
    const pendingRevokeStep = revoked.step(1, true);
    await flush();
    revoked.revoke();
    revokeGate.resolve([{ handle: 'c0', use: 'read' }]);
    await pendingRevokeStep;
    expect(revoked.published()).toContain('status=disabled');
    expect(revoked.published()).not.toContain('use=');
    expect(revoked.snapshot.projectionView?.scopes).toEqual([]);

    const expiringEntry: MemoryRecallEntry = {
      ...entry('m_expiring', 'Expiring guidance', 'Only valid before minute one.'),
      validity: { check: 'Check current clock.', until: '2026-10-29T00:01:00Z' },
    };
    const expiryGate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const expiring = fixture({
      wait: 200,
      call: async (input) => {
        if (input.stage === 'discover') return expiryGate.promise;
        return input.units.map((unit) => ({ handle: unit.handle, use: 'apply' as const }));
      },
    });
    expiring.mutate([expiringEntry]);
    const pendingExpiryStep = expiring.step(1, true);
    await flush();
    vi.setSystemTime(new Date('2026-10-29T00:02:00Z'));
    expiryGate.resolve([{ handle: 'c0', use: 'read' }]);
    await pendingExpiryStep;
    expect(expiring.published()).not.toContain('Only valid before minute one.');
    const observedHistory: ContextMessage[] = [{
      role: 'user',
      toolCalls: [],
      origin: {
        kind: 'injection',
        variant: 'runtime_snapshot',
        disclosure: {
          memoryRange: { start: 0, length: 0 },
          memoryReferences: [{ scope: expiringEntry.scope, id: expiringEntry.id, observed_revision: expiringEntry.revision }],
        },
      },
      content: [{ type: 'text', text: '' }],
    }];
    expect(memoryAuthorityUpdate(observedHistory, expiring.snapshot.projectionView!)?.content).toContain('"applicability":"expired"');
  });

  it('never retries failed or limited selections on subsequent steps and never reopens a wait window on in-flight re-entry', async () => {
    const failed = fixture({
      wait: 100,
      call: async () => {
        throw new MemorySelectorError('invalid_output');
      },
    });
    await failed.step(1, true);
    expect(failed.advisor.status()).toMatchObject({ state: 'failed', reason: 'invalid_output' });
    await failed.step(1, false);
    await failed.step(2, true);
    expect(failed.calls).toHaveBeenCalledTimes(1);
    expect(failed.advisor.status()).toMatchObject({ state: 'failed', reason: 'invalid_output' });

    const limited = fixture({ wait: 100, maxCalls: 1 });
    await limited.step(1, true);
    expect(limited.calls).toHaveBeenCalledTimes(2);
    limited.setQuery('Second query exceeds per-turn limit');
    await limited.step(1, false);
    expect(limited.advisor.status().state).toBe('limited');
    await limited.step(1, false);
    await limited.step(1, false);
    expect(limited.calls).toHaveBeenCalledTimes(2);
    expect(limited.advisor.status().state).toBe('limited');

    vi.useFakeTimers();
    const slowGate = deferred<Awaited<ReturnType<IMemorySelector['call']>>>();
    const reentry = fixture({ wait: 1_500, timeout: 10_000, call: async () => slowGate.promise });
    let firstDone = false;
    const firstStep = reentry.step(1, true).then(() => { firstDone = true; });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(firstDone).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await firstStep;
    expect(firstDone).toBe(true);
    expect(reentry.calls).toHaveBeenCalledTimes(1);

    let secondDone = false;
    const secondStep = reentry.step(1, true).then(() => { secondDone = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(secondDone).toBe(true);
    await secondStep;
    expect(reentry.calls).toHaveBeenCalledTimes(1);
    slowGate.resolve([]);
    await flush();
  });

  it('replenishes full bodies when a reused carrier disappears and always emits apply -> history use changes through DynamicPromptInjection', async () => {
    const entryA = entry('m_carrier_a', 'Carrier alpha', 'Full body of alpha rule.');
    const entryB = entry('m_carrier_b', 'Carrier beta', 'Full body of beta rule.');
    let currentEntries: MemoryRecallEntry[] = [entryA, entryB];
    let generation = 'g1';
    let currentUse: 'apply' | 'history' = 'apply';
    let history: ContextMessage[] = [
      { id: 'u1', role: 'user', toolCalls: [], origin: { kind: 'user' }, content: [{ type: 'text', text: 'Carrier alpha Carrier beta' }] },
    ];
    let dynamicState = {
      enabled: true,
      revision: 1,
      context: { memory: '' } as SystemPromptContext,
      content: dynamicPromptContent({ memory: '' } as SystemPromptContext),
      hash: dynamicPromptSnapshotHash({ memory: '' } as SystemPromptContext),
    };
    const ix = new TestInstantiationService();
    disposables.push(ix);
    const before = new OrderedHookSlot<BeforeStepContext>();
    ix.stub(IConfigService, {
      get: <T>() =>
        MemoryConfigSchema.parse({
          enabled: true,
          budget: 4_000,
          advisor: {
            mode: 'select',
            selector: { protocol: 'chat_json', model: 'chosen' },
            first_step_wait_ms: 100,
            timeout_ms: 1_000,
            max_calls_per_turn: 5,
          },
        }) as T,
      onDidChangeConfiguration: Event.None as Event<ConfigChangedEvent>,
    });
    ix.stub(ISessionContext, { sessionId: 'synthetic-session', workspaceId: workspace });
    ix.stub(IAgentScopeContext, { agentId: 'main' });
    ix.stub(ISessionTodoService, { getNotes: () => ({ notes: {} }) });
    ix.stub(IAgentContextMemoryService, { get: () => history });
    ix.stub(IAgentToolRegistryService, { prepare: async () => undefined });
    ix.stub(IAgentSystemReminderService, {
      appendSystemReminder: (content: string, origin: import('#/agent/contextMemory/types').PromptOrigin) => {
        const message: ContextMessage = {
          role: 'user',
          toolCalls: [],
          origin,
          content: [{ type: 'text', text: wrapSystemReminder(content) }],
        };
        history = [...history, message];
        return message;
      },
    });
    ix.stub(IMemoryStore, {
      prepare: async () => undefined,
      snapshot: async () => ({ generation, entries: [...currentEntries] }),
      checkpoint: async () => generation,
      get: async (scope, id) =>
        currentEntries.find((item) => item.id === id && JSON.stringify(item.scope) === JSON.stringify(scope)),
      onDidChange: Event.None as Event<MemoryStoreChange>,
    });
    ix.stub(IOptionalCapabilityPolicy, {
      load: async () => undefined,
      admit: () => ({ admitted: true, reason: 'admitted' }),
      onDidChange: Event.None as Event<{ readonly sessionId?: string }>,
    });
    ix.stub(IAgentLoopService, {
      status: () => ({ state: 'running', activeTurnId: 1, pendingTurnIds: [], hasPendingRequests: false }),
      hooks: {
        onWillBeginStep: before,
        onDidAppendToolResult: new OrderedHookSlot<AppendedToolResultContext>(),
        onDidFinishStep: new OrderedHookSlot<AfterStepContext>(),
      },
    });
    ix.stub(IAgentStateService, {
      get: <T>(key: unknown) => (key === dynamicPromptKey ? dynamicState : undefined) as T,
    });
    ix.stub(IModelService, { resolveId: (id: string) => id });
    ix.stub(IModelCatalog, { get: () => ({ capabilities: UNKNOWN_CAPABILITY, alwaysThinking: false } as Model) });
    ix.stub(IAgentUsageService, { record: () => undefined });
    ix.stub(IEventBus, { subscribe: () => ({ dispose() {} }) });
    ix.stub(ILogService, { debug() {}, warn() {} });
    ix.stub(IMemorySelector, {
      describe: () => advisorStatus('ready', { destination, model: 'chosen', applicability: 'full_units' }),
      call: async (input) => {
        if (input.stage === 'discover') {
          return input.units.map((unit) => ({ handle: unit.handle, use: 'read' as const }));
        }
        const onlyAlpha = input.query.includes('Only alpha');
        return input.units.map((unit) => ({
          handle: unit.handle,
          use: onlyAlpha && unit.text.includes('Carrier beta') ? ('skip' as const) : currentUse,
        }));
      },
    });
    ix.set(IAgentMemorySnapshot, new SyncDescriptor(AgentMemorySnapshot));
    const snapshot = ix.get(IAgentMemorySnapshot);
    ix.stub(IAgentProfileService, {
      data: () => ({ modelCapabilities: UNKNOWN_CAPABILITY, thinkingLevel: 'off', systemPrompt: '' }),
      reconcileMemorySnapshot: async () => {
        const refreshed = await snapshot.refreshIfDirty();
        if (refreshed === undefined || refreshed === dynamicState.context.memory) return;
        const context = { ...dynamicState.context, memory: refreshed };
        const hash = dynamicPromptSnapshotHash(context);
        if (hash === dynamicState.hash) return;
        dynamicState = {
          enabled: true,
          revision: dynamicState.revision + 1,
          context,
          content: dynamicPromptContent(context),
          hash,
        };
      },
    });
    ix.set(IAgentContextInjectorService, new SyncDescriptor(AgentContextInjectorService));
    const injector = ix.get(IAgentContextInjectorService);
    ix.set(IDynamicPromptInjection, new SyncDescriptor(DynamicPromptInjection));
    ix.get(IDynamicPromptInjection);
    ix.set(IAgentMemoryAdvisor, new SyncDescriptor(AgentMemoryAdvisor));
    ix.get(IAgentMemoryAdvisor);

    const runStep = async (turnId: number, firstStepOfTurn: boolean) => {
      await before.run({ turnId, firstStepOfTurn, step: 1, signal: new AbortController().signal });
    };
    const runtimeSnapshots = () =>
      history.filter((msg) => msg.origin?.kind === 'injection' && msg.origin.variant === 'runtime_snapshot');
    const authorityUpdates = () =>
      history.filter((msg) => msg.origin?.kind === 'injection' && msg.origin.variant === 'memory_authority');

    const messageText = (message: ContextMessage) =>
      message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');

    await runStep(1, true);
    expect(runtimeSnapshots()).toHaveLength(1);
    const snap1Text = messageText(runtimeSnapshots().at(-1)!);
    expect(snap1Text).toContain('Full body of alpha rule.');
    expect(snap1Text).toContain('Full body of beta rule.');
    expect(snap1Text).toContain('use=apply');

    currentUse = 'history';
    history = [
      ...history,
      { id: 'u2', role: 'user', toolCalls: [], origin: { kind: 'user' }, content: [{ type: 'text', text: 'Only alpha needed now' }] },
    ];
    await runStep(2, true);
    expect(runtimeSnapshots()).toHaveLength(2);
    const snap2Text = messageText(runtimeSnapshots().at(-1)!);
    expect(snap2Text).toContain('Reused complete units from earlier history');
    expect(snap2Text).toContain('"use":"history"');
    expect(snap2Text).not.toContain('Full body of alpha rule.');

    await runStep(2, false);
    expect(runtimeSnapshots()).toHaveLength(2);

    currentEntries = [entryA];
    generation = 'g2';
    await runStep(2, false);
    expect(runtimeSnapshots()).toHaveLength(3);
    const snap3Text = messageText(runtimeSnapshots().at(-1)!);
    expect(snap3Text).toContain('Full body of alpha rule.');
    expect(snap3Text).toContain('use=history');
    expect(authorityUpdates()).toHaveLength(1);
    const authText = messageText(authorityUpdates().at(-1)!);
    expect(authText).toContain('m_carrier_b');
    expect(authText).toContain('"status":"unavailable"');
    const projected = projectCurrentMemory(history, snapshot.projectionView);
    const projectedAll = projected.flatMap((msg) => msg.content.flatMap((part) => part.type === 'text' ? [part.text] : [])).join('\n');
    expect(projectedAll).toContain('Full body of alpha rule.');
    expect(projectedAll).not.toContain('Full body of beta rule.');
    expect(injector).toBeDefined();
  });
});
