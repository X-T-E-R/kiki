import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import { Emitter } from '#/_base/event';
import { LifecycleScope } from '#/app/scopes';
import { IOAuthService } from '#/app/auth/auth';
import { IConfigRegistry, IConfigService } from '#/app/config/config';
import { ConfigRegistry, ConfigService } from '#/app/config/configService';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore, IAtomicTomlDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IUsageReadModel } from '#/persistence/interface/usageReadModel';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { JsonAtomicDocumentStore, TomlAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { SqliteUsageReadModel } from '#/persistence/backends/sqlite/sqliteUsageReadModel';
import { DEFAULT_SESSION_TITLE_PROMPT } from '#/session/sessionTitle/defaultPrompt';
import { stubBootstrap } from '../../app/bootstrap/stubs';
import { IFlagService } from '#/app/flag/flag';
import { IEventService } from '#/app/event/event';
import { EventService } from '#/app/event/eventService';
import { IRetainedUsageService, RETAINED_USAGE_SCOPE, type EphemeralUsageTotal, type OperationUsageRecord, type OperationUsageSession, type RetainedUsageRecord } from '#/app/retainedUsage/retainedUsage';
import { RetainedUsageService } from '#/app/retainedUsage/retainedUsageService';
import { IAgentUsageService } from '#/agent/usage/usage';
import { AgentUsageService } from '#/agent/usage/usageService';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';
import { EventBusService } from '#/app/event/eventBusService';
import { IEventBus } from '#/app/event/eventBus';
import type { Event2 } from '#/app/event/event2';
import { ContextApplyCompaction } from '#/agent/contextMemory/contextEvents';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { PromptSubmitted } from '#/agent/prompt/promptService';
import { IAgentStateService } from '#/agent/state/agentState';
import { TurnPrompt, TurnEnded } from '#/agent/loop/turnOps';
import { IModelCatalog } from '#/kosong/model/catalog';
import type { ModelRequestEvent, ModelRequester } from '#/kosong/model/modelRequester';
import { IProviderService } from '#/kosong/provider/provider';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { IAgentTitlePromptSource, type TitleDigestExcerpt, type TitleTurnExcerpt } from '#/session/sessionTitle/agentTitlePromptSource';
import { ISessionTitleService } from '#/session/sessionTitle/sessionTitle';
import { FAST_MODEL_SECTION, SESSION_TITLE_SECTION, type SessionTitleTrigger } from '#/session/sessionTitle/configSection';
import { SessionTitleService } from '#/session/sessionTitle/sessionTitleService';
import { ISessionMetadata, type SessionMeta, type SessionMetaPatch, type SessionMetadataChangedEvent } from '#/session/sessionMetadata/sessionMetadata';
import { SessionMetaUpdated } from '#/session/sessionMetadata/sessionMetaEvents';
import { RETRY_SECTION, type RetryConfig } from '#/agent/stepRetry/configSection';
import { APIConnectionError, APIStatusError, markProviderEventError } from '#/kosong/contract/errors';
import type { StreamedMessagePart } from '#/kosong/contract/message';

import { registerLogServices } from '../../_base/log/stubs';

const SESSION_ID = 'sess-1';
const TITLE_CLIP_MARKER = ' … [excerpt clipped] … ';

function parseTitleSections(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const line of text.split('\n')) {
    const separator = line.indexOf(': ');
    if (separator <= 0) throw new Error(`Invalid title section: ${line}`);
    sections.set(line.slice(0, separator), line.slice(separator + 2));
  }
  return sections;
}

function expectClippedSection(section: string | undefined, source: string, budget: number): void {
  const head = Math.ceil((budget - TITLE_CLIP_MARKER.length) * 0.75);
  const tail = budget - TITLE_CLIP_MARKER.length - head;
  expect(section).toBe(`${source.slice(0, head)}${TITLE_CLIP_MARKER}${source.slice(-tail)}`);
  expect(section).toHaveLength(budget);
}

function asyncStream<T>(next: () => Promise<IteratorResult<T>>): AsyncIterable<T> {
  return { [Symbol.asyncIterator]: () => ({ next }) };
}

function failedStream(error: unknown): AsyncIterable<ModelRequestEvent> {
  return asyncStream(async () => { throw error; });
}

class FakeSessionMetadata implements ISessionMetadata {
  declare readonly _serviceBrand: undefined;
  readonly ready = Promise.resolve();
  private readonly emitter = new Emitter<SessionMetadataChangedEvent>();
  readonly onDidChangeMetadata = this.emitter.event;
  meta: SessionMeta = { id: SESSION_ID, createdAt: 0, updatedAt: 0, archived: false };
  read(): Promise<SessionMeta> { return Promise.resolve(this.meta); }
  async drain(): Promise<void> {}
  snapshot(): SessionMeta { return structuredClone(this.meta); }
  async getAgentExecutor(agentId: string): Promise<string | undefined> { return this.meta.agents?.[agentId]?.executor; }
  usage(): SessionMeta['usage'] { return this.meta.usage; }
  recordUsage(): void {}
  update(patch: SessionMetaPatch): Promise<void> {
    this.meta = { ...this.meta, ...patch };
    this.emitter.fire({ changed: Object.keys(patch) as (keyof SessionMeta)[] });
    return Promise.resolve();
  }
  setTitle(title: string): Promise<void> { return this.update({ title, titleKind: 'custom' }); }
  async setGeneratedTitleIfUncustomized(title: string, opts?: Parameters<ISessionMetadata['setGeneratedTitleIfUncustomized']>[1]): Promise<boolean> {
    if (opts?.expected !== undefined && (this.meta.title !== opts.expected.title || this.meta.titleKind !== opts.expected.titleKind)) return false;
    if (opts?.force !== true && this.meta.titleKind === 'custom') return false;
    await this.update({ title, titleKind: 'generated' });
    return true;
  }
  setArchived(archived: boolean): Promise<void> { return this.update({ archived }); }
  registerAgent(): Promise<void> { return Promise.resolve(); }
  async updateAgent(agentId: string, updater: Parameters<ISessionMetadata['updateAgent']>[1]): Promise<void> {
    const current = this.meta.agents?.[agentId];
    if (current !== undefined) await this.update({ agents: { ...this.meta.agents, [agentId]: updater(structuredClone(current)) } });
  }
}

describe('SessionTitleService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let metadata: FakeSessionMetadata;
  let titlePrompts: readonly string[];
  let turnExcerpt: TitleTurnExcerpt;
  let digestExcerpt: TitleDigestExcerpt;
  let flagEnabled: boolean;
  let titleModelAlias: string | undefined;
  let fastModelAlias: string | undefined;
  let triggers: SessionTitleTrigger[] | undefined;
  let titlePrompt: string | undefined;
  let systemPrompts: string[];
  let modelRequesters: Map<string, ModelRequester>;
  let requesterLookups: string[];
  let titleRequests: { text: string; params: Parameters<ModelRequester['request']>[2] }[];
  let published: Event2[];
  let created: Emitter<IAgentScopeHandle>;
  let removed: Emitter<string>;
  let main: IAgentScopeHandle;
  let nextTurnId: number;
  let beforeReply: (() => Promise<void>) | undefined;
  let retryConfig: RetryConfig | undefined;
  let responseScript: ((attempt: number, signal?: AbortSignal) => AsyncIterable<ModelRequestEvent>) | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;
  let tokenMock: ReturnType<typeof vi.fn<() => Promise<string>>>;
  let recordedOperations: { session: OperationUsageSession; record: OperationUsageRecord }[];
  let recordedAgentUsages: { model: string; usage: Parameters<IAgentUsageService['record']>[1]; source: Parameters<IAgentUsageService['record']>[2]; options: Parameters<IAgentUsageService['record']>[3] }[];
  let sessionPrivate: boolean;
  let sessionEphemeral: boolean;

  beforeEach(() => {
    titlePrompts = ['hello']; turnExcerpt = {}; digestExcerpt = { recentUsers: [] };
    flagEnabled = true; titleModelAlias = 'title-model'; fastModelAlias = 'fast-title'; triggers = undefined;
    modelRequesters = new Map(); requesterLookups = []; titleRequests = []; published = [];
    titlePrompt = undefined; systemPrompts = [];
    nextTurnId = 0; beforeReply = undefined; retryConfig = undefined; responseScript = undefined;
    metadata = new FakeSessionMetadata();
    fetchMock = vi.fn(); tokenMock = vi.fn(async () => 'test-token');
    recordedOperations = []; recordedAgentUsages = []; sessionPrivate = false; sessionEphemeral = false;
    vi.stubGlobal('fetch', fetchMock);
    disposables = new DisposableStore();
    created = disposables.add(new Emitter<IAgentScopeHandle>());
    removed = disposables.add(new Emitter<string>());
    main = {
      id: MAIN_AGENT_ID, kind: LifecycleScope.Agent,
      accessor: { get: (id) => ix.get(id) }, dispose: () => undefined,
    };
    ix = createServices(disposables, {
      base: [registerLogServices],
      additionalServices: (reg) => {
        const ctx = makeSessionContext({
          sessionId: SESSION_ID, workspaceId: 'ws-1', sessionDir: '/tmp/sess-1', sessionScope: 'sessions/sess-1', cwd: '/tmp',
          isPrivate: () => sessionPrivate,
        });
        Object.defineProperty(ctx, 'ephemeral', { get: () => sessionEphemeral, enumerable: true });
        reg.defineInstance(ISessionContext, ctx);
        reg.defineInstance(ISessionMetadata, metadata);
        reg.definePartialInstance(IAgentUsageService, {
          record: (model, usage, source, options) => {
            recordedAgentUsages.push({ model, usage, source, options });
          },
        });
        reg.definePartialInstance(IAgentLifecycleService, { get: () => main, onDidCreate: created.event, onDidDispose: removed.event });
        reg.definePartialInstance(IEventService, { publish: (event) => { published.push(event); } });
        reg.define(IEventBus, EventBusService);
        reg.definePartialInstance(IAgentPromptService, { list: () => ({ active: undefined, pending: [] }) });
        reg.definePartialInstance(IAgentStateService, { get: (() => ({ nextTurnId })) as IAgentStateService['get'] });
        reg.defineInstance(IAgentTitlePromptSource, {
          _serviceBrand: undefined, firstUserPrompts: async (limit) => titlePrompts.slice(0, limit),
          firstTurnExcerpt: async () => turnExcerpt, digestExcerpt: async () => digestExcerpt,
        });
        reg.definePartialInstance(IProviderService, { get: () => ({ type: 'kimi', oauth: { storage: 'file', key: 'test-only' } }) });
        reg.definePartialInstance(IOAuthService, { resolveTokenProvider: () => ({ getAccessToken: tokenMock }) });
        reg.definePartialInstance(IFlagService, { enabled: () => flagEnabled });
        reg.definePartialInstance(IConfigService, {
          get: ((key: string) => key === SESSION_TITLE_SECTION ? { model: titleModelAlias, triggers, prompt: titlePrompt } : key === FAST_MODEL_SECTION ? fastModelAlias : key === RETRY_SECTION ? retryConfig : undefined) as IConfigService['get'],
        });
        reg.definePartialInstance(IModelCatalog, {
          getRequester: (alias) => {
            requesterLookups.push(alias);
            const requester = modelRequesters.get(alias);
            if (requester === undefined) throw new Error(`Unknown model: ${alias}`);
            return requester;
          },
        });
        reg.definePartialInstance(IRetainedUsageService, {
          recordOperation: async (session, record) => {
            if (session.private === true) return;
            recordedOperations.push({ session, record });
          },
        });
        reg.define(ISessionTitleService, SessionTitleService);
      },
    });
    modelRequesters.set('title-model', stubTitleRequester('生成的标题'));
    ix.get(ISessionTitleService);
  });
  afterEach(async () => { await disposables.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  function stubTitleRequester(answer: string): ModelRequester {
    return {
      model: { id: 'title-model', providerName: 'example-provider' } as ModelRequester['model'],
      request: (input, _signal, params) => {
        systemPrompts.push(input.systemPrompt);
        titleRequests.push({
          params, text: input.messages.flatMap((message) => message.content).map((part) => part.type === 'text' ? part.text : '').join(''),
        });
        params?.onRequestAttempt?.();
        if (responseScript !== undefined) return responseScript(titleRequests.length, _signal);
        return (async function* (): AsyncGenerator<ModelRequestEvent> {
          await beforeReply?.();
          yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: answer }], toolCalls: [] } };
        })();
      },
    };
  }
  function submitted(id = 'opening'): void {
    ix.get(IEventBus).publish(new PromptSubmitted({ agentId: MAIN_AGENT_ID, promptId: id,
      userMessageId: id, status: 'queued', content: [{ type: 'text', text: 'hello' }],
      createdAt: new Date().toISOString(), appendTiming: 'agent_idle', revision: 0 }));
  }
  function start(id = 0, promptId = 'opening'): void {
    ix.get(IEventBus).publish(new TurnPrompt({ turnId: id, promptId, input: [{ type: 'text', text: 'hello' }], origin: { kind: 'user' } }));
  }
  function complete(id = 0): void {
    turnExcerpt = { user: 'hello', assistant: 'first reply' };
    ix.get(IEventBus).publish(new TurnEnded({ turnId: id, reason: 'completed' }));
  }
  async function generated(count = 1): Promise<void> {
    await vi.waitFor(() => expect(published).toHaveLength(count));
  }
  async function flush(): Promise<void> { for (let i = 0; i < 20; i++) await Promise.resolve(); }

  it('hot reads default, full multiline override and deletion on the next request of the same live service', async () => {
    const live = createServices(disposables, {
      base: [registerLogServices],
      additionalServices: (reg) => {
        reg.defineInstance(IBootstrapService, stubBootstrap());
        reg.defineInstance(IFileSystemStorageService, new InMemoryStorageService());
        reg.define(IAtomicTomlDocumentStore, TomlAtomicDocumentStore);
        reg.define(IConfigRegistry, ConfigRegistry);
        reg.define(IConfigService, ConfigService);
        reg.defineInstance(ISessionContext, ix.get(ISessionContext));
        reg.defineInstance(ISessionMetadata, metadata);
        reg.defineInstance(IAgentLifecycleService, ix.get(IAgentLifecycleService));
        reg.defineInstance(IEventService, ix.get(IEventService));
        reg.defineInstance(IFlagService, ix.get(IFlagService));
        reg.defineInstance(IModelCatalog, ix.get(IModelCatalog));
        reg.defineInstance(IRetainedUsageService, ix.get(IRetainedUsageService));
        reg.define(ISessionTitleService, SessionTitleService);
      },
    });
    const config = live.get(IConfigService);
    await config.set(SESSION_TITLE_SECTION, { model: 'title-model', triggers: [] });
    const title = live.get(ISessionTitleService);
    await title.generateTitle({ force: true });
    const prompt = '  自定义标题规则\n保留 {content} / ${name}\n' + '完整正文'.repeat(500) + '\n  ';
    await config.set(SESSION_TITLE_SECTION, { prompt });
    await flush();
    expect(titleRequests).toHaveLength(1);
    expect(metadata.meta.title).toBe('生成的标题');
    await title.generateTitle({ force: true });
    await config.set(SESSION_TITLE_SECTION, { prompt: null });
    await flush(); expect(titleRequests).toHaveLength(2);
    await title.generateTitle({ force: true });
    await config.set(SESSION_TITLE_SECTION, { prompt: ' \n\t ' });
    await title.generateTitle({ force: true });
    expect(systemPrompts).toEqual([DEFAULT_SESSION_TITLE_PROMPT, prompt, DEFAULT_SESSION_TITLE_PROMPT, DEFAULT_SESSION_TITLE_PROMPT]);
    expect(config.get(SESSION_TITLE_SECTION)).toEqual({ model: 'title-model', triggers: [], prompt: undefined });
    await config.set(SESSION_TITLE_SECTION, { prompt, model: null });
    await expect(title.generateTitle({ force: true })).resolves.toBeUndefined();
    expect(titleRequests).toHaveLength(4);
    await config.set(SESSION_TITLE_SECTION, { model: 'title-model' });
    await metadata.setTitle('manual name');
    await expect(title.generateTitle()).resolves.toBeUndefined();
    expect(titleRequests).toHaveLength(4);
    expect(metadata.meta.title).toBe('manual name');
    await title.generateTitle({ force: true });
    expect(systemPrompts[4]).toBe(prompt);
  });

  it('requests only the explicit model and publishes persisted generated metadata', async () => {
    titlePrompts = ['先帮我搭一个 Vite 项目', '加上路由'];
    modelRequesters.set('title-model', stubTitleRequester('  "Vite 路由配置"\n'));
    await expect(ix.get(ISessionTitleService).generateTitle()).resolves.toBe('Vite 路由配置');
    expect(requesterLookups).toEqual(['title-model']);
    expect(titleRequests[0]!.text).toBe('initial_user_1: 先帮我搭一个 Vite 项目\ninitial_user_2: 加上路由');
    expect(titleRequests[0]!.params.attribution).toMatchObject({ sessionId: SESSION_ID, agentId: MAIN_AGENT_ID, purpose: 'session_title', logicalRequestId: expect.any(String), waitBudget: { waitedMs: 0 } });
    expect(titleRequests[0]!.params.maxCompletionTokens).toBeUndefined();
    expect(metadata.meta).toMatchObject({ title: 'Vite 路由配置', titleKind: 'generated' });
    expect((published[0] as SessionMetaUpdated).payload.patch).toEqual({ title: 'Vite 路由配置', isCustomTitle: false });
  });
  it.each([undefined, '', '   '])('makes zero automatic and manual requests with no selected model (%s), even with fast_model and managed credentials', async (model) => {
    titleModelAlias = model; triggers = ['first_user_message', 'first_turn_completed', 'context_compacted'];
    submitted(); start(); complete();
    digestExcerpt = { recentUsers: [], summary: 'summary' };
    ix.get(IEventBus).publish(new ContextApplyCompaction({ summary: 'summary', compactedCount: 1 }));
    await expect(ix.get(ISessionTitleService).generateTitle()).resolves.toBeUndefined();
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true, source: 'digest' })).resolves.toBeUndefined();
    await flush();
    expect(requesterLookups).toEqual([]); expect(fetchMock).not.toHaveBeenCalled(); expect(tokenMock).not.toHaveBeenCalled();
  });
  it('uses only the first completed reply by default, not submitted, failed or later turns', async () => {
    submitted(); start(); await flush(); expect(titleRequests).toHaveLength(0);
    complete(); await generated();
    expect(titleRequests[0]!.text).toBe('earliest_available_user: hello\npaired_assistant_reply: first reply');
    submitted('second'); start(1, 'second'); complete(1); await flush();
    expect(titleRequests).toHaveLength(1);
  });
  it('first_user_message runs while queued, once, and not again after the reply', async () => {
    triggers = ['first_user_message']; submitted(); submitted('second'); await generated();
    expect(titleRequests[0]!.text).toBe('initial_user_1: hello');
    start(); complete(); await flush(); expect(titleRequests).toHaveLength(1);
  });
  it('context_compacted runs only on actual main context compaction and updates a generated title', async () => {
    triggers = ['context_compacted']; submitted(); start(); complete(); await flush(); expect(titleRequests).toHaveLength(0);
    const oldGeneratedTitle = `old password=secret ${'长'.repeat(400)}`;
    const sanitizedOldGeneratedTitle = `old password=[redacted] ${'长'.repeat(400)}`;
    await metadata.setGeneratedTitleIfUncustomized(oldGeneratedTitle);
    digestExcerpt = { recentUsers: [], summary: 'compacted garden plans' };
    ix.get(IEventBus).publish(new ContextApplyCompaction({ contextSummary: 'compacted garden plans', compactedCount: 2 }));
    await generated(); expect(metadata.meta.title).toBe('生成的标题');
    const firstDigest = parseTitleSections(titleRequests[0]!.text);
    expect(firstDigest.get('compaction_summary')).toBe('compacted garden plans');
    expectClippedSection(firstDigest.get('previous_generated_title'), sanitizedOldGeneratedTitle, 200);
    expect(firstDigest.get('previous_generated_title')).not.toContain('password=secret');
    digestExcerpt = { recentUsers: [], summary: 'next compression' };
    ix.get(IEventBus).publish(new ContextApplyCompaction({ summary: 'next compression', compactedCount: 2 }));
    await generated(2);
    expect(titleRequests[1]!.text).toBe('compaction_summary: next compression\nprevious_generated_title: 生成的标题');
  });
  it('multiple selected moments update in order rather than sharing away the later request', async () => {
    triggers = ['first_user_message', 'first_turn_completed']; submitted(); start(); complete();
    await generated(2); expect(titleRequests.map((request) => request.text)).toEqual(['initial_user_1: hello', 'earliest_available_user: hello\npaired_assistant_reply: first reply']);
  });
  it('empty triggers and disabled flag suppress automation; empty triggers retain manual force', async () => {
    triggers = []; submitted(); start(); complete(); await flush(); expect(titleRequests).toHaveLength(0);
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).resolves.toBe('生成的标题');
    flagEnabled = false;
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).resolves.toBeUndefined();
    expect(titleRequests).toHaveLength(1);
  });
  it('rechecks deselected moments before a queued later request', async () => {
    triggers = ['first_user_message', 'first_turn_completed'];
    let release!: () => void; beforeReply = () => new Promise((resolve) => { release = resolve; });
    submitted(); await vi.waitFor(() => expect(titleRequests).toHaveLength(1)); start(); complete(); triggers = []; release();
    await generated(); await flush(); expect(titleRequests).toHaveLength(1);
  });
  it('does not attach child agents or duplicate listeners when main attachment is refreshed', async () => {
    created.fire({ ...main, id: 'child' }); created.fire(main); created.fire(main);
    triggers = ['first_user_message']; submitted(); await generated(); expect(titleRequests).toHaveLength(1);
  });
  it('does not treat restored conversation history as a new first turn', async () => {
    nextTurnId = 4; created.fire(main); submitted(); start(4); complete(4); await flush(); expect(titleRequests).toHaveLength(0);
  });
  it('does not read title excerpts or request automatic titles for a manually named session', async () => {
    const source = ix.get(IAgentTitlePromptSource);
    const prompts = vi.spyOn(source, 'firstUserPrompts');
    const turn = vi.spyOn(source, 'firstTurnExcerpt');
    const digest = vi.spyOn(source, 'digestExcerpt');
    triggers = ['first_user_message', 'first_turn_completed', 'context_compacted']; await metadata.setTitle('my name');
    submitted(); start(); complete(); digestExcerpt = { recentUsers: [], summary: 'summary' };
    ix.get(IEventBus).publish(new ContextApplyCompaction({ summary: 'summary', compactedCount: 2 }));
    await flush(); expect(titleRequests).toHaveLength(0); expect(metadata.meta.title).toBe('my name');
    expect(prompts).not.toHaveBeenCalled();
    expect(turn).not.toHaveBeenCalled();
    expect(digest).not.toHaveBeenCalled();
  });
  it('skips a queued automatic excerpt after the user manually renames the session', async () => {
    const turn = vi.spyOn(ix.get(IAgentTitlePromptSource), 'firstTurnExcerpt');
    let release!: () => void;
    beforeReply = () => new Promise(resolve => { release = resolve; });
    triggers = ['first_user_message', 'first_turn_completed'];
    submitted(); await vi.waitFor(() => expect(titleRequests).toHaveLength(1));
    start(); complete();
    await metadata.setTitle('my name');
    release(); await flush();
    expect(turn).not.toHaveBeenCalled();
    expect(titleRequests).toHaveLength(1);
    expect(metadata.meta.title).toBe('my name');
    expect(published).toHaveLength(0);
  });
  it('never overwrites a manual rename during an automatic request', async () => {
    let release!: () => void; beforeReply = () => new Promise((resolve) => { release = resolve; });
    triggers = ['first_user_message']; submitted(); await vi.waitFor(() => expect(titleRequests).toHaveLength(1));
    await metadata.setTitle('my name'); release(); await flush(); expect(metadata.meta.title).toBe('my name'); expect(published).toHaveLength(0);
  });
  it.each([
    ['\n \nTitle: "Kiki v0.3.3 session_title.prompt"\nExplanation: do not use this', 'Kiki v0.3.3 session_title.prompt'],
    ['\r\n标题：“修复 request.invalid 配置”\r\n额外说明', '修复 request.invalid 配置'],
    ['  `Debug long-package-name-with-important-identifier-v0.3.3`\nsecond line', 'Debug long-package-name-with-important-identifier-v0.3.3'],
  ])('uses only the first nonempty title line and removes labels and paired quotes (%s)', async (answer, expected) => {
    modelRequesters.set('title-model', stubTitleRequester(answer));
    await expect(ix.get(ISessionTitleService).generateTitle()).resolves.toBe(expected);
    expect(metadata.meta.title).toBe(expected);
  });
  it.each([' \n\t ', 'Title: ""\nExplanation'])('preserves a manual title when normalization yields no title (%s)', async (answer) => {
    modelRequesters.set('title-model', stubTitleRequester(answer));
    await metadata.setTitle('manual title');
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).rejects.toMatchObject({ code: 'session.title_generation_failed' });
    expect(metadata.meta.title).toBe('manual title'); expect(published).toHaveLength(0);
  });
  it('manual nonforce skips generated/custom; force intentionally replaces either', async () => {
    await metadata.setGeneratedTitleIfUncustomized('old generated');
    await expect(ix.get(ISessionTitleService).generateTitle()).resolves.toBeUndefined();
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).resolves.toBe('生成的标题');
    await metadata.setTitle('my name');
    await expect(ix.get(ISessionTitleService).generateTitle()).resolves.toBeUndefined();
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).resolves.toBe('生成的标题');
    expect(metadata.meta.titleKind).toBe('generated');
  });
  it.each(['missing', 'failed', 'empty'])('reports manual %s model failures, preserves the title and publishes no success', async (kind) => {
    if (kind === 'missing') titleModelAlias = 'missing-model';
    if (kind === 'failed') beforeReply = async () => { throw new Error('provider exploded'); };
    if (kind === 'empty') modelRequesters.set('title-model', stubTitleRequester(''));
    await metadata.setTitle('my name');
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).rejects.toMatchObject({ code: 'session.title_generation_failed' });
    expect(metadata.meta.title).toBe('my name'); expect(published).toHaveLength(0); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('automatic failure preserves the title without silently emitting a success or retrying', async () => {
    titleModelAlias = 'missing-model'; triggers = ['first_user_message']; submitted(); await flush();
    expect(requesterLookups).toEqual(['missing-model']); expect(published).toHaveLength(0); expect(metadata.meta.title).toBeUndefined();
  });
  it.each([false, true])('recovers a zero-output transient title request with a single publication (automatic=%s)', async automatic => {
    vi.useFakeTimers();
    retryConfig = { maxAttempts: 2, policies: [{ match: 'APIStatusError', backoff: 1, retry: true }] };
    responseScript = async function* (attempt) {
      if (attempt === 1) throw new APIStatusError(503, 'fixture temporary overload');
      yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: 'Recovered title' }], toolCalls: [] } };
    };
    const title = ix.get(ISessionTitleService);
    let pending: Promise<string | undefined> | undefined;
    if (automatic) { triggers = ['first_user_message']; submitted(); }
    else pending = title.generateTitle();
    await vi.runAllTimersAsync();
    if (pending !== undefined) await expect(pending).resolves.toBe('Recovered title');
    expect(titleRequests).toHaveLength(2);
    expect(requesterLookups).toEqual(['title-model']);
    expect(titleRequests[1]!.params).toBe(titleRequests[0]!.params);
    expect(titleRequests[1]!.text).toBe(titleRequests[0]!.text);
    expect(published).toHaveLength(1);
    expect(metadata.meta).toMatchObject({ title: 'Recovered title', titleKind: 'generated' });
  });

  it('keeps the shared default title budget bounded at five attempts', async () => {
    vi.useFakeTimers();
    responseScript = () => failedStream(new APIConnectionError('fixture unavailable'));
    const pending = expect(ix.get(ISessionTitleService).generateTitle()).rejects.toMatchObject({ code: 'session.title_generation_failed' });
    await vi.runAllTimersAsync();
    await pending;
    expect(titleRequests).toHaveLength(5);
    expect(published).toHaveLength(0);
  });

  it.each([
    { type: 'text', text: 'partial title' }, { type: 'think', think: 'hidden thought' },
    { type: 'function', id: 'fixture', name: 'Lookup', arguments: '{}' },
  ] satisfies StreamedMessagePart[])('does not replay title requests after $type output', async part => {
    responseScript = async function* () { yield { type: 'part', part }; throw new APIStatusError(503, 'fixture interrupted'); };
    await expect(ix.get(ISessionTitleService).generateTitle()).rejects.toMatchObject({ code: 'session.title_generation_failed' });
    expect(titleRequests).toHaveLength(1);
    expect(published).toHaveLength(0);
  });

  it.each([false, true])('preserves title retry vetoes (safety=%s)', async safety => {
    retryConfig = { policies: [{ match: '.*', retry: !safety ? false : true, backoff: 0 }] };
    responseScript = () => failedStream(safety ? markProviderEventError(new APIStatusError(503, 'fixture safety'), 'antigravity_safety') : new APIConnectionError('fixture disconnect'));
    await expect(ix.get(ISessionTitleService).generateTitle()).rejects.toMatchObject({ code: 'session.title_generation_failed' });
    expect(titleRequests).toHaveLength(1);
    expect(published).toHaveLength(0);
  });

  it('does not overwrite a manual rename while a title request is backing off', async () => {
    vi.useFakeTimers();
    responseScript = async function* (attempt) {
      if (attempt === 1) throw new APIConnectionError('fixture disconnect');
      yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: 'Late title' }], toolCalls: [] } };
    };
    const pending = ix.get(ISessionTitleService).generateTitle();
    await vi.advanceTimersByTimeAsync(0);
    await metadata.setTitle('Manual title');
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(titleRequests).toHaveLength(2);
    expect(metadata.meta.title).toBe('Manual title');
    expect(published).toHaveLength(0);
  });

  it.each(['backoff', 'request'] as const)('disposal cancels a pending title %s without publishing or replaying', async phase => {
    vi.useFakeTimers();
    responseScript = (_attempt, signal) => asyncStream<ModelRequestEvent>(async () => {
      if (phase === 'backoff') throw new APIConnectionError('fixture disconnect');
      await new Promise<void>(resolve => { signal?.addEventListener('abort', () => resolve(), { once: true }); });
      signal?.throwIfAborted();
      return { done: true, value: undefined };
    });
    const pending = expect(ix.get(ISessionTitleService).generateTitle()).rejects.toMatchObject({ code: 'session.title_generation_failed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(titleRequests).toHaveLength(1);
    await disposables.dispose();
    await pending;
    await vi.runAllTimersAsync();
    expect(titleRequests).toHaveLength(1);
    expect(published).toHaveLength(0);
  });

  it('shares concurrent nonforce manual requests', async () => {
    let release!: () => void; beforeReply = () => new Promise((resolve) => { release = resolve; });
    const first = ix.get(ISessionTitleService).generateTitle(); const second = ix.get(ISessionTitleService).generateTitle();
    await vi.waitFor(() => expect(titleRequests).toHaveLength(1)); release();
    await expect(first).resolves.toBe('生成的标题'); await expect(second).resolves.toBe('生成的标题');
  });
  it('clamps model titles and ordered user prompt input without counting the character limit as a completion token budget', async () => {
    const prompts = ['很长的输入'.repeat(600), '第二条'.repeat(1000), '第三条'.repeat(1000)];
    titlePrompts = prompts; modelRequesters.set('title-model', stubTitleRequester(`标题${'很'.repeat(500)}`));
    const title = await ix.get(ISessionTitleService).generateTitle(); expect(title).toHaveLength(200); expect(title).not.toContain('\n');
    const sections = parseTitleSections(titleRequests[0]!.text);
    expect(sections.size).toBe(3);
    expectClippedSection(sections.get('initial_user_1'), prompts[0]!, 2200);
    expectClippedSection(sections.get('initial_user_2'), prompts[1]!, 2200);
    expectClippedSection(sections.get('initial_user_3'), prompts[2]!, 2200);
    expect(titleRequests[0]!.params.maxCompletionTokens).toBeUndefined();
  });
  it('keeps generated titles well formed at the character cap', async () => {
    const prefix = '文'.repeat(199);
    modelRequesters.set('title-model', stubTitleRequester(`${prefix}🛰tail`));
    const title = await ix.get(ISessionTitleService).generateTitle();
    expect(title).toBe(prefix);
    expect(title?.isWellFormed()).toBe(true);
    expect(title?.length).toBeLessThanOrEqual(200);
  });
  it('first_turn remains strict and bounds each user/reply segment', async () => {
    turnExcerpt = { user: '只有问题' }; await expect(ix.get(ISessionTitleService).generateTitle({ source: 'first_turn' })).resolves.toBeUndefined();
    const user = '问'.repeat(5000); const assistant = '答'.repeat(2500);
    turnExcerpt = { user, assistant };
    await ix.get(ISessionTitleService).generateTitle({ source: 'first_turn' });
    const sections = parseTitleSections(titleRequests[0]!.text);
    expect(sections.size).toBe(2);
    expectClippedSection(sections.get('earliest_available_user'), user, 4000);
    expectClippedSection(sections.get('paired_assistant_reply'), assistant, 1800);
  });
  it('digest composes labelled sections, tolerates missing reply and rejects an empty window', async () => {
    await expect(ix.get(ISessionTitleService).generateTitle({ source: 'digest' })).resolves.toBeUndefined();
    digestExcerpt = { firstUser: '开场', recentUsers: ['最新追问'], assistant: '当前进展' };
    await ix.get(ISessionTitleService).generateTitle({ source: 'digest' }); expect(titleRequests[0]!.text).toBe('earliest_available_user: 开场\nrecent_user_1: 最新追问\nlatest_user_assistant_reply: 当前进展');
    digestExcerpt = { firstUser: '开场', recentUsers: [] }; await ix.get(ISessionTitleService).generateTitle({ force: true, source: 'digest' }); expect(titleRequests[1]!.text).toBe('earliest_available_user: 开场\nprevious_generated_title: 生成的标题');
  });
  it('digest bounds each labelled section independently', async () => {
    const firstUser = '开场'.repeat(1000);
    const summary = '摘要'.repeat(1000);
    const recentUsers = ['一'.repeat(700), '二'.repeat(700), '三'.repeat(700), '四'.repeat(700)];
    const assistant = '答'.repeat(700);
    digestExcerpt = { firstUser, summary, recentUsers, assistant };
    await ix.get(ISessionTitleService).generateTitle({ source: 'digest' });
    const sections = parseTitleSections(titleRequests[0]!.text);
    expect(sections.size).toBe(7);
    expectClippedSection(sections.get('earliest_available_user'), firstUser, 1600);
    expectClippedSection(sections.get('compaction_summary'), summary, 1800);
    recentUsers.forEach((text, index) => { expectClippedSection(sections.get(`recent_user_${index + 1}`), text, 600); });
    expectClippedSection(sections.get('latest_user_assistant_reply'), assistant, 500);
  });
  it('does not turn lastPrompt slash metadata or empty input into a model request', async () => {
    titlePrompts = []; await metadata.update({ lastPrompt: '/compact' });
    await expect(ix.get(ISessionTitleService).generateTitle()).resolves.toBeUndefined(); expect(titleRequests).toHaveLength(0);
    expect(recordedOperations).toHaveLength(0);
  });

  it('records session_title operation usage on success, retry, usage-bearing failure, unknown failure, and skips private or unattempted requests', async () => {
    const sampleUsage = { inputOther: 120, output: 14, inputCacheRead: 30, inputCacheCreation: 5 };
    const retryUsage = { inputOther: 90, output: 8, inputCacheRead: 0, inputCacheCreation: 0 };
    responseScript = () => (async function* (): AsyncGenerator<ModelRequestEvent> {
      yield { type: 'usage', usage: sampleUsage };
      yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: '标题一' }], toolCalls: [] } };
    })();
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).resolves.toBe('标题一');
    expect(recordedOperations).toHaveLength(1);
    expect(recordedOperations[0]!.session).toMatchObject({ id: SESSION_ID, workspaceId: 'ws-1' });
    expect(recordedOperations[0]!.record).toMatchObject({
      model: 'title-model',
      modelAlias: 'title-model',
      provider: 'example-provider',
      agentId: MAIN_AGENT_ID,
      executorId: 'native',
      requestKind: 'session_title',
      usage: sampleUsage,
      usageKnown: true,
    });

    recordedOperations.length = 0;
    let retryAttempt = 0;
    retryConfig = { maxAttempts: 2, policies: [{ match: 'APIConnectionError', backoff: 1, retry: true }] };
    responseScript = () => (async function* (): AsyncGenerator<ModelRequestEvent> {
      retryAttempt += 1;
      if (retryAttempt === 1) {
        yield { type: 'usage', usage: retryUsage };
        throw new APIConnectionError('transient disconnect');
      }
      yield { type: 'usage', usage: sampleUsage };
      yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: '重试标题' }], toolCalls: [] } };
    })();
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).resolves.toBe('重试标题');
    expect(recordedOperations).toHaveLength(2);
    expect(recordedOperations[0]!.record).toMatchObject({ requestKind: 'session_title', usage: retryUsage, usageKnown: true });
    expect(recordedOperations[1]!.record).toMatchObject({ requestKind: 'session_title', usage: sampleUsage, usageKnown: true });

    recordedOperations.length = 0;
    retryConfig = { maxAttempts: 1, policies: [{ match: '.*', backoff: 0, retry: false }] };
    responseScript = () => (async function* (): AsyncGenerator<ModelRequestEvent> {
      yield { type: 'usage', usage: retryUsage };
      throw new APIStatusError(500, 'upstream boom');
    })();
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).rejects.toThrow(/upstream boom/);
    expect(recordedOperations).toHaveLength(1);
    expect(recordedOperations[0]!.record).toMatchObject({ requestKind: 'session_title', usage: retryUsage, usageKnown: true });

    recordedOperations.length = 0;
    responseScript = () => failedStream(new APIConnectionError('socket hang up'));
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).rejects.toThrow(/socket hang up/);
    expect(recordedOperations).toHaveLength(1);
    expect(recordedOperations[0]!.record).toMatchObject({
      requestKind: 'session_title',
      usage: { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0 },
      usageKnown: false,
    });

    recordedOperations.length = 0;
    titleModelAlias = 'missing-model';
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).rejects.toThrow(/Unknown model/);
    expect(recordedOperations).toHaveLength(0);

    titleModelAlias = 'title-model';
    sessionPrivate = true;
    responseScript = () => (async function* (): AsyncGenerator<ModelRequestEvent> {
      yield { type: 'usage', usage: sampleUsage };
      yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: '私有标题' }], toolCalls: [] } };
    })();
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).resolves.toBe('私有标题');
    expect(recordedOperations).toHaveLength(0);

    sessionPrivate = false;
    sessionEphemeral = true;
    recordedOperations.length = 0;
    recordedAgentUsages.length = 0;
    responseScript = () => (async function* (): AsyncGenerator<ModelRequestEvent> {
      yield { type: 'usage', usage: sampleUsage };
      yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: '临时标题' }], toolCalls: [] } };
    })();
    await expect(ix.get(ISessionTitleService).generateTitle({ force: true })).resolves.toBe('临时标题');
    expect(recordedOperations).toHaveLength(0);
    expect(recordedAgentUsages).toHaveLength(1);
    expect(recordedAgentUsages[0]).toMatchObject({
      model: 'title-model',
      usage: sampleUsage,
      source: { type: 'operation', requestKind: 'session_title' },
      options: { provider: 'example-provider', modelAlias: 'title-model', executorId: 'native', usageKnown: true },
    });

    sessionEphemeral = false;
    await metadata.setTitle('手动标题');
    await expect(ix.get(ISessionTitleService).generateTitle()).resolves.toBeUndefined();
    expect(recordedOperations).toHaveLength(0);
  });

  it('does not block title publication on a contended operation ledger lock and persists one session_title fact after release, while keeping ephemeral titles out of opt-out exports', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-title-ops-'));
    const realDisposables = new DisposableStore();
    try {
      const storage = new FileStorageService(home);
      const appendLog = new AppendLogStore(storage);
      const documents = new JsonAtomicDocumentStore(storage);
      const eventService = new EventService();
      const retainedIx = createServices(realDisposables, {
        base: [registerLogServices],
        additionalServices: (reg) => {
          reg.defineInstance(IBootstrapService, stubBootstrap(home));
          reg.defineInstance(IFileSystemStorageService, storage);
          reg.defineInstance(IAppendLogStore, appendLog);
          reg.defineInstance(IAtomicDocumentStore, documents);
          reg.define(IUsageReadModel, SqliteUsageReadModel);
          reg.defineInstance(IEventService, eventService);
          reg.define(IRetainedUsageService, RetainedUsageService);
        },
      });
      const model = retainedIx.get(IUsageReadModel);
      const retained = retainedIx.get(IRetainedUsageService);

      const sampleUsage = { inputOther: 88, output: 19, inputCacheRead: 7, inputCacheCreation: 2 };
      const buildTitleHarness = (opts: { sessionId: string; ephemeral?: boolean; isPrivate?: boolean }) => {
        const harnessDisposables = new DisposableStore();
        const localPublished: Event2[] = [];
        const localMeta = new FakeSessionMetadata();
        localMeta.meta = { id: opts.sessionId, createdAt: 100, updatedAt: 100, archived: false };
        const sessionScope = opts.ephemeral ? `ephemeral/ws-real/${opts.sessionId}` : `sessions/ws-real/${opts.sessionId}`;
        const wireScope = `${sessionScope}/agents/${MAIN_AGENT_ID}`;
        const ctx = makeSessionContext({
          sessionId: opts.sessionId,
          workspaceId: 'ws-real',
          sessionDir: join(home, sessionScope),
          sessionScope,
          cwd: home,
          ephemeral: opts.ephemeral === true,
          isPrivate: () => opts.isPrivate === true,
        });
        const localCreated = harnessDisposables.add(new Emitter<IAgentScopeHandle>());
        const localRemoved = harnessDisposables.add(new Emitter<string>());
        let localIx!: TestInstantiationService;
        const localMain: IAgentScopeHandle = {
          id: MAIN_AGENT_ID,
          kind: LifecycleScope.Agent,
          accessor: { get: (id) => localIx.get(id) },
          dispose: () => undefined,
        };
        localIx = createServices(harnessDisposables, {
          base: [registerLogServices],
          additionalServices: (reg) => {
            reg.defineInstance(ISessionContext, ctx);
            reg.defineInstance(ISessionMetadata, localMeta);
            reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: MAIN_AGENT_ID, agentScope: wireScope }));
            reg.defineInstance(IAppendLogStore, appendLog);
            reg.defineInstance(IRetainedUsageService, retained);
            reg.definePartialInstance(IAgentLifecycleService, { get: () => localMain, onDidCreate: localCreated.event, onDidDispose: localRemoved.event });
            reg.definePartialInstance(IEventService, { publish: (event) => { localPublished.push(event); } });
            reg.define(IEventBus, EventBusService);
            reg.definePartialInstance(IAgentPromptService, { list: () => ({ active: undefined, pending: [] }) });
            const stateValues = new Map<string, unknown>([['turn', { nextTurnId: 1 }]]);
            reg.definePartialInstance(IAgentStateService, {
              contributeState: () => ({ dispose: () => {} }),
              get: ((key: { name: string }) => stateValues.get(key.name)) as IAgentStateService['get'],
              set: ((key: { name: string }, value: unknown) => { stateValues.set(key.name, value); }) as IAgentStateService['set'],
            });
            reg.definePartialInstance(IAgentProfileService, { data: () => ({ profileName: 'default', modelAlias: 'title-model', executorId: 'native' }) as ReturnType<IAgentProfileService['data']> });
            reg.definePartialInstance(IEventDispatcher, {
              dispatch: async () => undefined,
              dispatchDurably: async (event) => {
                appendLog.append(wireScope, AGENT_WIRE_RECORD_KEY, event.serialize());
              },
            });
            reg.defineInstance(IAgentTitlePromptSource, {
              _serviceBrand: undefined,
              firstUserPrompts: async () => ['hello world'],
              firstTurnExcerpt: async () => ({ user: 'hello world', assistant: 'reply' }),
              digestExcerpt: async () => ({ recentUsers: [] }),
            });
            reg.definePartialInstance(IProviderService, { get: () => ({ type: 'kimi', oauth: { storage: 'file', key: 'test-only' } }) });
            reg.definePartialInstance(IOAuthService, { resolveTokenProvider: () => ({ getAccessToken: async () => 'tok' }) });
            reg.definePartialInstance(IFlagService, { enabled: () => true });
            reg.definePartialInstance(IConfigService, {
              get: ((key: string) => key === SESSION_TITLE_SECTION ? { model: 'title-model' } : undefined) as IConfigService['get'],
            });
            reg.definePartialInstance(IModelCatalog, {
              getRequester: () => ({
                model: { id: 'title-model', providerName: 'example-provider' } as ModelRequester['model'],
                request: (_input, _signal, params) => {
                  params?.onRequestAttempt?.();
                  return (async function* (): AsyncGenerator<ModelRequestEvent> {
                    yield { type: 'usage', usage: sampleUsage };
                    yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: `标题-${opts.sessionId}` }], toolCalls: [] } };
                  })();
                },
              }),
            });
            reg.define(IAgentUsageService, AgentUsageService);
            reg.define(ISessionTitleService, SessionTitleService);
          },
        });
        return {
          titleService: localIx.get(ISessionTitleService),
          published: localPublished,
          wireScope,
          dispose: () => harnessDisposables.dispose(),
        };
      };

      const lock = await storage.acquireLock(RETAINED_USAGE_SCOPE, 'session-operations-v1.lock', { waitForMs: 1000, owner: { kind: 'test-holder' } });
      const persistent = buildTitleHarness({ sessionId: 'sess-normal' });
      const privateSession = buildTitleHarness({ sessionId: 'sess-priv', isPrivate: true });
      const ephemeral = buildTitleHarness({ sessionId: 'sess-ephem', ephemeral: true });
      try {
        const startedAt = Date.now();
        const title = await persistent.titleService.generateTitle({ force: true });
        const elapsedMs = Date.now() - startedAt;
        expect(title).toBe('标题-sess-normal');
        expect(elapsedMs).toBeLessThan(1500);
        expect(persistent.published.some((event) => event instanceof SessionMetaUpdated)).toBe(true);
        expect(retained.operationWritesPending).toBe(true);

        await expect(privateSession.titleService.generateTitle({ force: true })).resolves.toBe('标题-sess-priv');
        await expect(ephemeral.titleService.generateTitle({ force: true })).resolves.toBe('标题-sess-ephem');
        await appendLog.flush(ephemeral.wireScope, AGENT_WIRE_RECORD_KEY);
      } finally {
        await lock.release();
      }

      await vi.waitFor(() => expect(retained.operationWritesPending).toBe(false), { timeout: 5000 });
      await retained.retainEphemeralUsage!('ephemeral/ws-real/sess-ephem', 'ws-real');

      const collectExports = async (includeEphemeral: boolean) => {
        const operations: { session: OperationUsageSession; record: RetainedUsageRecord }[] = [];
        const ephemeralTotals: EphemeralUsageTotal[] = [];
        for await (const item of retained.readExportUsage!(includeEphemeral)) {
          if (item.kind === 'operation') operations.push({ session: item.session, record: item.record });
          if (item.kind === 'ephemeral') ephemeralTotals.push(item.record);
        }
        return { operations, ephemeralTotals };
      };

      const exportOptOut = await collectExports(false);
      expect(exportOptOut.ephemeralTotals).toHaveLength(0);
      expect(exportOptOut.operations).toHaveLength(1);
      expect(exportOptOut.operations[0]!.session.id).toBe('sess-normal');
      expect(exportOptOut.operations[0]!.record).toMatchObject({
        model: 'title-model',
        usageScope: 'session',
        executorId: 'native',
        requestKind: 'session_title',
        usage: sampleUsage,
        usageKnown: true,
      });

      const exportOptIn = await collectExports(true);
      expect(exportOptIn.operations).toHaveLength(1);
      expect(exportOptIn.ephemeralTotals).toHaveLength(1);
      expect(exportOptIn.ephemeralTotals[0]!.usage).toEqual(sampleUsage);

      const prep = await retained.prepareReadModel!({ deadlineAt: Infinity, recordLimit: 1000 });
      expect(prep.complete).toBe(true);
      const opSource = `operation:ws-real\0sess-normal`;
      const beforeRestart = await model.read(opSource, undefined, 0, 10);
      expect(beforeRestart.records).toHaveLength(1);
      expect(beforeRestart.records[0]).toMatchObject({
        model: 'title-model',
        usageScope: 'session',
        executorId: 'native',
        requestKind: 'session_title',
        usage: sampleUsage,
      });

      await persistent.dispose();
      await privateSession.dispose();
      await ephemeral.dispose();
      await model.close();
      await realDisposables.dispose();
      await appendLog.dispose();

      const reopenDisposables = new DisposableStore();
      try {
        const reopenIx = createServices(reopenDisposables, {
          base: [registerLogServices],
          additionalServices: (reg) => {
            reg.defineInstance(IBootstrapService, stubBootstrap(home));
            reg.define(IUsageReadModel, SqliteUsageReadModel);
          },
        });
        const reopened = reopenIx.get(IUsageReadModel);
        try {
          const afterRestart = await reopened.read(opSource, undefined, 0, 10);
          expect(afterRestart.records).toHaveLength(1);
          expect(afterRestart.records[0]).toMatchObject({
            model: 'title-model',
            usageScope: 'session',
            executorId: 'native',
            requestKind: 'session_title',
            usage: sampleUsage,
          });
        } finally {
          await reopened.close();
        }
      } finally {
        await reopenDisposables.dispose();
      }
    } finally {
      await realDisposables.dispose();
      await rm(home, { recursive: true, force: true });
    }
  }, 15_000);
});
