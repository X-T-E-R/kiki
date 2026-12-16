import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { LifecycleScope } from '#/app/scopes';
import { ILogService } from '#/_base/log/log';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { join } from 'pathe';

import { attachErrorDetails, ErrorCodes, toErrorPayload } from '#/errors';
import { UNKNOWN_CAPABILITY } from '#/kosong/contract/capability';
import { fullCompactionKey } from '#/agent/fullCompaction/compactionOps';
import { panelAccountingKey } from '#/agent/usage/panelAccounting';
import {
  APIConnectionError,
  APIContextOverflowError,
  APIEmptyResponseError,
  APIProviderQuotaExhaustedError,
  APIRequestTooLargeError,
  APIStatusError,
  ChatProviderError,
  markProviderEventError,
  noteConfirmedRequestExecution,
  normalizeAPIStatusError,
} from '#/kosong/contract/errors';
import { type Message, type StreamedMessagePart, type ToolCall } from '#/kosong/contract/message';
import { generate as runKosongGenerate } from '#/kosong/contract/generate';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import type { ChatProvider, StreamedMessage } from '#/kosong/contract/provider';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMPACTION_SUMMARY_PREFIX } from '#/agent/contextMemory/compactionHandoff';
import { collectFileReads } from '#/agent/contextMemory/fileReadLedger';
import { tagSshResult } from '#/agent/tools/os/sshToolTarget';
import { makeHookRunner } from '../../features/externalHooks/runner-stub';
import type { IExternalHooksRunnerService } from '#/features/externalHooks/app/externalHooksRunner';
import { MASTER_ENV } from '#/app/flag/flagService';
import { IAgentMemorySnapshot } from '#/app/memory/memorySnapshot';
import { ITaskBoardService, type BoardSummary } from '#/app/taskBoard/taskBoard';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { estimateTokensForMessages } from '#/kosong/contract/tokens';
import { recordingTelemetry, type TelemetryRecord } from '../../app/telemetry/stubs';
import type { TestAgentContext, TestAgentOptions, TestAgentServiceOverride } from '../../harness';
import { agentService, appServices, createCommandRunner, execEnvServices, hostEnvironmentServices, permissionModeServices, sessionServices, testAgent } from '../../harness';
import { IAgentToolSelectAnnouncementsService } from '#/agent/toolSelect/toolSelectAnnouncements';
import { IAgentToolSelectService } from '#/agent/toolSelect/toolSelect';
import {
  IAgentFullCompactionService,
  IModelOAuthTokens,
  IAgentProfileService,
  IAgentToolRegistryService,
  ISessionTodoService,
  DYNAMIC_TOOL_SCHEMA_VARIANT,
  normalizeAgentProfile,
  type ExecutableTool,
  type ResolvedAgentProfile,
  type ToolExecution,
} from '#/index';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IAgentGoalService } from '#/agent/goal/goal';
import { IAgentTelemetryContextService } from '#/app/telemetry/agentTelemetryContext';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';

type GenerateFn = NonNullable<TestAgentOptions['generate']>;

const TWO_EXCHANGE_TEXT = ['old user one', 'old assistant one', 'recent user two', 'recent assistant two'];
const THREE_EXCHANGE_TEXT = ['old user one', 'old assistant one', 'old user two', 'old assistant two', 'recent user three', 'recent assistant three'];
const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

function beginSummarize(ctx: TestAgentContext, input: { instruction?: string } = {}): Promise<boolean> {
  return ctx.ready.then(() => ctx.get(IAgentFullCompactionService).begin({
    source: 'manual', strategy: 'summarize', instruction: input.instruction,
  }));
}

async function fixtureRequestTokens(ctx: TestAgentContext, text: readonly string[]): Promise<number> {
  await ctx.ready;
  const tools = ctx.get(IAgentToolSelectService).shapeTools(ctx.get(IAgentToolRegistryService).list());
  return ctx.tokenCounting.requestSize({
    systemPrompt: ctx.get(IAgentProfileService).getSystemPrompt(),
    tools: tools.filter((tool) => tool.deferred !== true).map((tool) => ({
      name: tool.name, description: tool.description, parameters: tool.parameters ?? {},
    })),
    messages: text.map((value, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: value }], toolCalls: [],
    })),
  });
}

const CATALOGUED_PROVIDER = {
  type: 'kimi',
  apiKey: 'test-key',
  baseUrl: 'https://api.example/v1',
  model: 'kimi-code',
} as const;
const CATALOGUED_MODEL_CAPABILITIES = {
  image_in: true,
  video_in: true,
  audio_in: false,
  thinking: true,
  tool_use: true,
  max_context_tokens: 256_000,
} as const;
const SNAPSHOT_VISIBLE_TOOLS = [
  'AgentRun',
  'CronCreate',
  'CronDelete',
  'CronList',
  'EnterPlanMode',
  'ExitPlanMode',
] as const;
const LARGE_MCP_TOOL = 'mcp__srv__large';
const EXACT_COMPACTION_REFRESH_PROFILE: ResolvedAgentProfile = normalizeAgentProfile({
  name: 'exact-compaction-refresh',
  systemPrompt: (context) =>
    [
      `cwd:${context.cwd ?? ''}`,
      `os:${context.osKind ?? ''}`,
      `shell:${context.shellName ?? ''}:${context.shellPath ?? ''}`,
      `agents:${context.agentsMd ?? ''}`,
      `ls:${context.cwdListing ?? ''}`,
      `extra:${context.additionalDirsInfo ?? ''}`,
    ].join('\n'),
  tools: ['Read', 'Write', 'Skill'],
});

describe('FullCompaction', () => {
  it('keeps private compaction durable for structural replay without incrementing the panel count', async () => {
    const ctx = testAgent();
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      await ctx.ready;
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
      ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
      Reflect.set(ctx.get(ISessionContext), 'isPrivate', () => true);

      const service = ctx.get(IAgentFullCompactionService);
      expect(service.begin({ source: 'manual', strategy: 'relay' })).toBe(true);
      await service.compacting!.promise;

      const records = await ctx.persistedWireRecords();
      expect(records.find((record) => record.type === 'full_compaction.complete')).toMatchObject({ countForPanel: false });
      expect(ctx.get(IAgentStateService).get(panelAccountingKey).successfulCompactions).toBe(0);
      expect(ctx.get(IAgentStateService).get(fullCompactionKey).phase).toBe('idle');
      const replay = testAgent();
      try {
        Reflect.set(replay.get(ISessionContext), 'isPrivate', () => true);
        await replay.restore(records);
        expect(replay.get(IAgentStateService).get(panelAccountingKey).successfulCompactions).toBe(0);
        expect(replay.get(IAgentStateService).get(fullCompactionKey).phase).toBe('idle');
      } finally {
        await replay.dispose();
      }
    } finally {
      await ctx.dispose();
    }
  });

  it.each(['relay', 'summarize'] as const)('carries folded Read result notes through %s compaction and replay', async (strategy) => {
    const ctx = testAgent();
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      await ctx.ready;
      ctx.appendExchange(1, 'Implement the requested change.', 'Inspecting the target.', 20);
      const output = '20\texport const value = 1;\n21\texport const next = 2;';
      const note = '<system>2 lines read starting at line 20. Total lines in file: 21. End of file.</system>';
      ctx.context.appendLoopEvent({ type: 'step.begin', uuid: 'read-step', turnId: '1', step: 2 });
      ctx.context.appendLoopEvent({ type: 'tool.call', stepUuid: 'read-step', toolCallId: 'read-evidence',
        name: 'Read', args: { path: '/project/example.ts', line_offset: -100, n_lines: 500 }, turnId: '1', step: 2 });
      ctx.context.appendLoopEvent({ type: 'tool.result', toolCallId: 'read-evidence', result: tagSshResult({ output, note }, 'local') });
      ctx.context.appendLoopEvent({ type: 'step.end', uuid: 'read-step', turnId: '1', step: 2, finishReason: 'tool_calls' });
      await ctx.get(IEventDispatcher).flush();
      const folded = ctx.context.get().find(message => message.toolCallId === 'read-evidence');
      expect(folded).toMatchObject({ note, runtimeId: 'local', content: [{ type: 'text', text: output }] });
      expect(collectFileReads(ctx.context.get()).entries[0]).toMatchObject({ host: 'local', ranges: [[20, 21]], totalLines: 21, chars: output.length });
      await ctx.expectResumeMatches();
      ctx.appendExchange(2, 'Preserve this user request.', 'Ready to implement.', 80);
      ctx.mockNextResponse({ type: 'text', text: 'The target is ready for the planned change.' });
      const service = ctx.get(IAgentFullCompactionService);
      expect(service.begin({ source: 'manual', strategy })).toBe(true);
      expect(await service.compacting!.promise).toMatchObject({ strategy });
      const summary = ctx.context.get().find(message => message.origin?.kind === 'compaction_summary')!;
      expect(summary.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('L20–21/21') });
      expect(summary.origin).toMatchObject({ fileReads: { entries: [expect.objectContaining({ path: '/project/example.ts',
        ranges: [[20, 21]], chars: output.length, source: expect.objectContaining({ turnId: 1, step: 2 }) })] } });
      expect(collectFileReads(ctx.context.get()).entries[0]?.ranges).toEqual([[20, 21]]);
      expect(ctx.compactHistory().some(message => message.text === 'Preserve this user request.')).toBe(true);
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  });
  it.each([true, false])('counts deterministic summary additions in the token anchor with measured output=%s', async (measured) => {
    const generated = 'Continue the task.';
    const telemetry: TelemetryRecord[] = [];
    const ctx = testAgent({ telemetry: recordingTelemetry(telemetry), generate: async () => {
      const response = textResult(generated);
      return { ...response, usage: measured ? { ...response.usage!, output: 5 } : null };
    } });
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      await ctx.ready;
      ctx.appendExchange(1, 'Implement the requested change.', 'Inspecting files.', 20);
      for (let index = 0; index < 60; index++) {
        const id = `read-${index}`;
        ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ type: 'function', id, name: 'Read', arguments: JSON.stringify({ path: `/project/file-${index}.ts`, host: 'local' }) }] });
        ctx.context.append({ role: 'tool', toolCallId: id, toolCalls: [], source: { turnId: 1, step: index + 1 },
          content: [{ type: 'text', text: '20\tvalue' }], note: '<system>1 line read starting at line 20. Total lines in file: 20.</system>' });
      }
      ctx.appendExchange(2, 'Preserve this user request.', 'Ready to implement.', 80);
      const apply = vi.spyOn(ctx.context, 'applyCompaction');
      expect(await beginSummarize(ctx)).toBe(true);
      const result = await ctx.get(IAgentFullCompactionService).compacting!.promise;
      const messages = ctx.context.get();
      const summary = messages.find(message => message.origin?.kind === 'compaction_summary')!;
      const finalText = summary.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
      expect(finalText).toContain('## Files read (content not carried)');
      const tokens = ctx.get(IAgentTokenCountingService);
      const summaryTokens = measured ? 5 + tokens.estimateText(finalText) - tokens.estimateText(generated) : tokens.estimateText(finalText);
      const committed = apply.mock.calls[0]![0];
      expect(committed.summaryOutputTokens).toBe(measured ? 5 : undefined);
      expect(result.tokensAfter).toBe(committed.requestOverheadTokens! + summaryTokens + tokens.estimateMessages(messages.filter(message => message !== summary)));
      expect(tokens.get().size).toBe(result.tokensAfter);
      expect(telemetry.find(record => record.event === 'compaction_finished')?.properties?.['output_tokens']).toBe(measured ? 5 : undefined);
      await ctx.expectResumeMatches();
    } finally { await ctx.dispose(); }
  });

  it.each([
    {
      label: 'discarded think blocks with thinking enabled',
      thinkingLevel: 'high' as const,
      expectedEffort: 'high',
      parts: [{ type: 'think' as const, think: 'Extended reasoning discarded from the compacted context.' }, { type: 'text' as const, text: 'Concise summary.' }],
    },
    {
      label: 'hidden reasoning output tokens when thinking is enabled without think blocks',
      thinkingLevel: 'high' as const,
      expectedEffort: 'high',
      parts: [{ type: 'text' as const, text: 'Concise summary.' }],
    },
    {
      label: 'discarded think blocks even when thinking level is off',
      thinkingLevel: 'off' as const,
      expectedEffort: 'off',
      parts: [{ type: 'think' as const, think: 'Unsolicited gateway reasoning block.' }, { type: 'text' as const, text: 'Concise summary.' }],
    },
  ])('excludes reasoning output tokens from tokensAfter ($label)', async ({ thinkingLevel, expectedEffort, parts }) => {
    const telemetry: TelemetryRecord[] = [];
    const ctx = testAgent({
      telemetry: recordingTelemetry(telemetry),
      generate: async () => ({
        ...textResult('Concise summary.'),
        message: { role: 'assistant', content: parts, toolCalls: [] },
        usage: { inputOther: 50_000, output: 8_000, inputCacheRead: 0, inputCacheCreation: 0 },
      }),
    });
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      await ctx.ready;
      ctx.get(IAgentProfileService).update({ thinkingLevel });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20_000);
      ctx.appendExchange(2, 'recent user two', 'recent assistant two', 50_000);
      const apply = vi.spyOn(ctx.context, 'applyCompaction');

      expect(await beginSummarize(ctx)).toBe(true);
      const result = await ctx.get(IAgentFullCompactionService).compacting!.promise;

      const committed = apply.mock.calls[0]![0];
      expect(committed.summaryOutputTokens).toBeUndefined();
      expect(committed.summaryAddedTokens).toBeUndefined();
      const messages = ctx.context.get();
      const summary = messages.find((message) => message.origin?.kind === 'compaction_summary')!;
      const tokens = ctx.get(IAgentTokenCountingService);
      const finalText = summary.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
      const expectedTokensAfter = committed.requestOverheadTokens! + tokens.estimateText(finalText) + tokens.estimateMessages(messages.filter((message) => message !== summary));
      expect(result.tokensAfter).toBe(expectedTokensAfter);
      expect(tokens.get().size).toBe(expectedTokensAfter);
      expect(telemetry.find((record) => record.event === 'compaction_finished')?.properties).toMatchObject({
        tokens_after: expectedTokensAfter,
        output_tokens: 8_000,
        thinking_effort: expectedEffort,
      });
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  });

  it.each(['relay', 'summarize'] as const)('keeps a committed %s result when cancelled during system prompt refresh', async (strategy) => {
    const refreshing = deferred<void>();
    const release = deferred<void>();
    const postCompact = vi.fn<IExternalHooksRunnerService['trigger']>(async () => []);
    const ctx = testAgent({ hookEngine: {
      trigger: postCompact, triggerBlock: async () => undefined, fireAndForgetTrigger: async () => [],
    } });
    vi.spyOn(ctx.get(IAgentLifecycleService), 'get').mockImplementation((agentId) => agentId === 'main' ? {
      id: 'main', kind: LifecycleScope.Agent, accessor: { get: (id) => ctx.get(id) }, dispose: () => {},
    } : undefined);
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ type: 'function', id: 'notes-fixture', name: 'TodoList', arguments: '{}' }] });
    ctx.context.append({ role: 'tool', content: [{ type: 'text', text: 'Notes stored.' }], toolCalls: [], toolCallId: 'notes-fixture' });
    const todo = ctx.get(ISessionTodoService);
    todo.setNotes({ goal: 'Finish the task', directives: 'Preserve the original request', next: 'Continue after compaction' }, { turnId: 2, step: 1, toolCallId: 'notes-fixture', reviewHandoff: true });
    todo.setTodos([{ title: 'Finish the task', status: 'in_progress' }]);
    const notes = todo.getNotes('main');
    const todos = todo.getTodos('main');
    expect(notes).toMatchObject({ notes: { goal: 'Finish the task' }, meta: { rev: 1, reviewedWindowEpoch: 0 } });
    const profile = ctx.get(IAgentProfileService);
    const refresh = vi.spyOn(profile, 'refreshSystemPrompt').mockImplementationOnce(async () => {
      refreshing.resolve();
      await release.promise;
    });
    const service = ctx.get(IAgentFullCompactionService);
    const before = ctx.compactHistory();
    ctx.newEvents();
    if (strategy === 'summarize') ctx.mockNextResponse({ type: 'text', text: 'Committed task summary.' });
    expect(service.begin({ source: 'manual', strategy })).toBe(true);
    const task = service.compacting!;
    try {
      await refreshing.promise;
      const committedHistory = ctx.compactHistory();
      expect(committedHistory).not.toEqual(before);
      expect(service.isCompacting()).toBe(true);
      expect(service.begin({ source: 'manual', strategy })).toBe(false);
      service.cancel();
      const cancelledByUser = task.abortController.signal.aborted;
      task.abortController.abort();
      const finalizing = service.compacting;
      release.resolve();
      const result = await task.promise;
      expect(cancelledByUser).toBe(false);
      expect(finalizing).toBe(task);
      expect(result).toMatchObject({ strategy, shapeVersion: 1 });
      expect(service.isCompacting()).toBe(false);
      expect(ctx.compactHistory()).toEqual(committedHistory);
      expect(todo.getNotes('main')).toEqual(notes);
      expect(todo.getTodos('main')).toEqual(todos);
      expect(ctx.contextData().tokenCount).toBe(result.tokensAfter);
      expect(ctx.llmCalls).toHaveLength(strategy === 'summarize' ? 1 : 0);
      const wire = await ctx.persistedWireRecords();
      expect(wire.filter(record => record.type === 'context.apply_compaction')).toHaveLength(1);
      expect(wire.filter(record => record.type === 'full_compaction.complete')).toHaveLength(1);
      expect(wire.some(record => record.type === 'full_compaction.cancel')).toBe(false);
      const events = ctx.newEvents();
      expect(events.some((event) => {
        const name = (event as { readonly event?: unknown }).event;
        return name === 'full_compaction.cancel' || name === 'compaction.cancelled';
      })).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ event: 'compaction.completed', args: expect.objectContaining({ result: expect.objectContaining({ strategy, tokensAfter: result.tokensAfter }) }) }));
      expect(postCompact.mock.calls.filter(([event]) => event === 'PostCompact')).toHaveLength(1);
      expect(postCompact).toHaveBeenCalledWith('PostCompact', expect.objectContaining({ inputData: expect.objectContaining({ estimatedTokenCount: result.tokensAfter }) }));
      await ctx.expectResumeMatches();
    } finally {
      release.resolve();
      await task.promise.catch(() => undefined);
      refresh.mockRestore();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['manual', 'auto'] as const)('does not commit a %s relay cancelled while memory references are loading, and can continue afterwards', async (source) => {
    const started = deferred<void>();
    const release = deferred<void>();
    const ctx = testAgent();
    vi.spyOn(ctx.get(IAgentLifecycleService), 'get').mockImplementation((agentId) => agentId === 'main' ? {
      id: 'main', kind: LifecycleScope.Agent, accessor: { get: (id) => ctx.get(id) }, dispose: () => {},
    } : undefined);
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ type: 'function', id: 'notes-fixture', name: 'TodoList', arguments: '{}' }] });
    ctx.context.append({ role: 'tool', content: [{ type: 'text', text: 'Notes stored.' }], toolCalls: [], toolCallId: 'notes-fixture' });
    const todo = ctx.get(ISessionTodoService);
    todo.setNotes({ goal: 'Finish the task', directives: 'Preserve the original request', next: 'Continue after compaction' }, { turnId: 2, step: 1, toolCallId: 'notes-fixture', reviewHandoff: true });
    todo.setTodos([{ title: 'Finish the task', status: 'in_progress' }]);
    const original = ctx.compactHistory();
    const notes = todo.getNotes('main');
    const todos = todo.getTodos('main');
    expect(notes).toMatchObject({ notes: { goal: 'Finish the task' }, meta: { rev: 1, reviewedWindowEpoch: 0 } });
    expect(notes.meta?.reviewedMessageId).toBeDefined();
    const snapshot = ctx.get(IAgentMemorySnapshot);
    const loading = vi.spyOn(snapshot, 'resolveReferences').mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return [];
    });
    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source, strategy: 'relay' })).toBe(true);
    const task = service.compacting!;
    await started.promise;
    service.cancel();
    release.resolve();
    await expect(task.promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(countEvents(ctx.newEvents(), 'context.apply_compaction')).toBe(0);
    expect(ctx.compactHistory()).toEqual(original);
    expect(todo.getNotes('main')).toEqual(notes);
    expect(todo.getTodos('main')).toEqual(todos);
    expect(ctx.llmCalls).toHaveLength(0);
    expect(service.isCompacting()).toBe(false);
    loading.mockRestore();
    await ctx.expectResumeMatches();
    expect(service.begin({ source: 'manual', strategy: 'relay' })).toBe(true);
    expect(await service.compacting!.promise).toMatchObject({ strategy: 'relay' });
    expect(todo.getNotes('main')).toEqual(notes);
    expect(todo.getTodos('main')).toEqual(todos);
    expect(ctx.llmCalls).toHaveLength(0);
    ctx.mockNextResponse({ type: 'text', text: 'Continued after cancellation and relay.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Continue the task' }] });
    await ctx.untilTurnEnd();
    expect(ctx.llmCalls).toHaveLength(1);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  beforeEach(() => vi.stubEnv('KIKI_EXPERIMENTAL_TOOL_SELECT', 'false'));

  it('stamps the actual summarize strategy even when no relay fallback was attempted', async () => {
    const ctx = testAgent();
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old request', 'old answer', 20);
    ctx.appendExchange(2, 'recent request', 'recent answer', 80);
    ctx.mockNextResponse({ type: 'text', text: 'Model-generated task summary.' });
    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    expect(await service.compacting!.promise).toMatchObject({ strategy: 'summarize', shapeVersion: 1 });
    expect(ctx.newEvents()).toContainEqual(expect.objectContaining({ event: 'context.apply_compaction', args: expect.objectContaining({ strategy: 'summarize' }) }));
    await ctx.expectResumeMatches();
  });

  it.each([undefined, 'summarize', 'fresh', 'auto'] as const)('resolves the main context default without overriding an explicit global choice (%s)', async (contextStrategy) => {
    const ctx = testAgent({ initialConfig: { providers: {}, loopControl: { contextStrategy } } });
    const compactor = ctx.get(IAgentFullCompactionService);
    expect(compactor.getContextStrategy()).toEqual({ strategy: contextStrategy ?? 'summarize', source: contextStrategy === undefined ? 'default' : 'global', shadow: false });
    const profile = ctx.get(IAgentProfileService);
    await profile.applyProfile(normalizeAgentProfile({ name: 'context-choice', systemPrompt: () => 'test', contextStrategy: 'fresh' }));
    expect(compactor.getContextStrategy()).toMatchObject({ strategy: 'fresh', source: 'profile' });
    compactor.setContextStrategyOverride('summarize');
    expect(compactor.getContextStrategy()).toMatchObject({ strategy: 'summarize', source: 'session' });
    compactor.setContextStrategyOverride('fresh');
    expect(compactor.getContextStrategy()).toMatchObject({ strategy: 'fresh', source: 'session' });
    compactor.setContextStrategyOverride(null);
    expect(compactor.getContextStrategy()).toMatchObject({ strategy: 'fresh', source: 'profile' });
    await profile.applyProfile(normalizeAgentProfile({ name: 'context-inherited', systemPrompt: () => 'test' }));
    expect(compactor.getContextStrategy()).toEqual({ strategy: contextStrategy ?? 'summarize', source: contextStrategy === undefined ? 'default' : 'global', shadow: false });
  });

  it('defaults to summarize when work notes are missing while explicit fresh still relays safely', async () => {
    const ctx = testAgent();
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compactor = ctx.get(IAgentFullCompactionService);
    expect(compactor.getContextStrategy()).toMatchObject({ strategy: 'summarize', source: 'default' });
    ctx.mockNextResponse({ type: 'text', text: 'Default summary.' });
    expect(compactor.begin({ source: 'manual' })).toBe(true);
    const defaultResult = await compactor.compacting!.promise;
    expect(defaultResult).toMatchObject({ strategy: 'summarize' });
    expect(ctx.llmCalls).toHaveLength(1);

    const freshCtx = testAgent({ initialConfig: { providers: {}, loopControl: { contextStrategy: 'fresh' } } });
    freshCtx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    freshCtx.appendExchange(1, 'old user one', 'old assistant one', 20);
    freshCtx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const freshCompactor = freshCtx.get(IAgentFullCompactionService);
    expect(freshCompactor.getContextStrategy()).toMatchObject({ strategy: 'fresh', source: 'global' });
    freshCtx.mockNextResponse({ type: 'text', text: 'Fallback summary.' });
    expect(freshCompactor.begin({ source: 'manual' })).toBe(true);
    const result = await freshCompactor.compacting!.promise;
    expect(result).toMatchObject({ strategy: 'relay' });
    expect(result.fallbackFrom).toBeUndefined();
    expect(result.reasonCodes).toContain('notes_missing');
    expect(result.reasonCodes).toContain('strategy_source:global');
    expect(freshCtx.llmCalls).toHaveLength(0);
    expect(freshCtx.compactHistory().some((message) => message.text === 'old user one')).toBe(true);
    expect(freshCtx.compactHistory().some((message) => message.text === 'recent user two')).toBe(true);
    expect(freshCtx.compactHistory().some((message) => message.text?.includes('handoff review pending'))).toBe(true);
  });

  it('runs manual compaction and applies the compacted context', async () => {
    const records: TelemetryRecord[] = [];
    const ctx = testAgent({ telemetry: recordingTelemetry(records) });
    await ctx.ready;
    const metadata = ctx.get(ISessionMetadata);
    await metadata.registerAgent('main', { type: 'main', model: 'example-model' });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'old user two', 'old assistant two', 40);
    ctx.appendExchange(3, 'recent user three', 'recent assistant three', 120);
    const compacted = new Promise<void>((resolve) => {
      ctx.emitter.once('full_compaction.complete', () => {
        resolve();
      });
    });
    const completed = ctx.once('compaction.completed');

    ctx.mockNextResponse({ type: 'text', text: 'Compacted summary.' });
    await beginSummarize(ctx, { instruction: 'Keep the important test facts.' });
    await compacted;
    await completed;
    await metadata.drain();
    expect((await metadata.read()).agents?.['main']?.contextTokens).toBe(ctx.get(IAgentTokenCountingService).statusSize());

    const events = ctx.newEvents();
    expect(countEvents(events, 'context.append_message')).toBeGreaterThanOrEqual(6);
    expect(countEvents(events, 'context.apply_compaction')).toBeGreaterThanOrEqual(1);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.begin' }),
        expect.objectContaining({ type: '[rpc]', event: 'compaction.started' }),
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.complete' }),
        expect.objectContaining({ type: '[rpc]', event: 'compaction.completed' }),
      ]),
    );
    type WireCompleteEvent = {
      type: '[wire]';
      event: 'full_compaction.complete';
      args: Record<string, unknown>;
    };
    const completeEvent = events.find((event): event is WireCompleteEvent => {
      if (event === null || typeof event !== 'object') return false;
      const candidate = event as { type?: unknown; event?: unknown };
      return candidate.type === '[wire]' && candidate.event === 'full_compaction.complete';
    });
    expect(completeEvent?.args).toEqual({ time: '<time>' });
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
      system: <system-prompt>
      tools: AgentRun, Cron, EnterPlanMode, ExitPlanMode
      messages:
        user: text "old user one"
        assistant: text "old assistant one"
        user: text "old user two"
        assistant: text "old assistant two"
        user: text "recent user three"
        assistant: text "recent assistant three"
        user: text <compaction-instruction>
    `);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'user', text: 'old user two' },
      { role: 'user', text: 'recent user three' },
      {
        role: 'user',
        text: expect.stringContaining('Compacted summary.'),
      },
    ]);
    expect(ctx.context.get().at(-1)?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('The conversation so far has been compacted'),
    });
    const tokensBefore = await fixtureRequestTokens(ctx, THREE_EXCHANGE_TEXT);
    expect(records).toContainEqual({
      event: 'compaction_finished',
      properties: expect.objectContaining({
        agent_id: 'main',
        source: 'manual',
        tokens_before: tokensBefore,
        tokens_after: expect.any(Number),
        duration_ms: expect.any(Number),
        compacted_count: 6,
        retry_count: 0,
        thinking_effort: 'off',
        input_tokens: 1358,
        output_tokens: 8,
        input_cache_read: 0,
        input_cache_creation: 0,
      }),
    });
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('holds the loop quiescence lease for the full manual compaction', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    let release!: () => void;
    const canCompact = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const compactionStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hook = ctx.get(IAgentFullCompactionService).hooks.onWillCompact.register(
      'test-quiescence',
      async (_task, next) => {
        started();
        await canCompact;
        await next();
      },
    );
    ctx.mockNextResponse({ type: 'text', text: 'Compacted summary.' });

    expect(ctx.get(IAgentFullCompactionService).begin({ source: 'manual' })).toBe(true);
    await compactionStarted;
    expect(ctx.get(IAgentLoopService).tryAcquireQuiescence()).toBeUndefined();

    release();
    await ctx.get(IAgentFullCompactionService).compacting?.promise;
    const lease = ctx.get(IAgentLoopService).tryAcquireQuiescence();
    expect(lease).toBeDefined();
    await lease?.dispose();
    await hook.dispose();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([false, true])('preserves the compaction outcome when quiescence cleanup fails; committed=%s', async (committed) => {
    const ctx = testAgent();
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    await ctx.ready;
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const loop = ctx.get(IAgentLoopService);
    const acquire = loop.tryAcquireQuiescence.bind(loop);
    const dispose = vi.fn(async () => { throw new Error('cleanup fixture failure'); });
    vi.spyOn(loop, 'tryAcquireQuiescence').mockImplementationOnce(() => {
      const lease = acquire()!;
      return { dispose: async () => { await lease.dispose(); await dispose(); } };
    });
    const service = ctx.get(IAgentFullCompactionService);
    const hook = service.hooks.onWillCompact.register('test-cleanup-failure', async (_task, next) => {
      if (!committed) throw new Error('compaction fixture failure');
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Compacted summary.' });
    try {
      expect(service.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
      const task = service.compacting!;
      if (committed) await expect(task.promise).resolves.toMatchObject({ strategy: 'summarize' });
      else await expect(task.promise).rejects.toThrow('compaction fixture failure');
      expect(dispose).toHaveBeenCalledOnce();
      expect(service.isCompacting()).toBe(false);
      const lease = acquire();
      expect(lease).toBeDefined();
      await lease?.dispose();
    } finally {
      await hook.dispose();
    }
  });

  it('refreshes the active profile system prompt after compaction without resetting active tools', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'kimi-compact-refresh-home-'));
    const workDir = mkdtempSync(join(tmpdir(), 'kimi-compact-refresh-work-'));
    try {
      writeFileSync(join(workDir, 'AGENTS.md'), 'old project instructions', 'utf-8');
      const ctx = testAgent(
        execEnvServices({ hostFs: new HostFileSystem() }),
        hostEnvironmentServices(homeDir, process.platform === 'win32' ? 'win32' : 'posix'),
        { autoConfigure: false, cwd: workDir },
      );
      ctx.configureRuntimeModel(CATALOGUED_PROVIDER, CATALOGUED_MODEL_CAPABILITIES);
      const profile = ctx.get(IAgentProfileService);
      await profile.applyProfile(EXACT_COMPACTION_REFRESH_PROFILE);
      profile.update({ activeToolNames: ['Read'] });

      const { dynamicPromptKey, dynamicPromptSections } = await import('#/agent/profile/dynamicPrompt');
      const states = ctx.get(IAgentStateService);
      const stableSystem = profile.data().systemPrompt;
      expect(stableSystem).toContain('cwd:See runtime snapshot');
      expect(dynamicPromptSections(states.get(dynamicPromptKey)!.context)['instructions']).toContain('old project instructions');

      const refreshSpy = vi.spyOn(profile, 'refreshSystemPrompt');
      const memory = ctx.get(IAgentMemorySnapshot);
      const memoryInvalidation = vi.spyOn(memory, 'invalidate');
      writeFileSync(join(workDir, 'AGENTS.md'), 'new project instructions', 'utf-8');
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
      ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
      const completed = ctx.once('compaction.completed');

      ctx.mockNextResponse({ type: 'text', text: 'Compacted summary.' });
      await beginSummarize(ctx, {});
      await completed;

      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(memoryInvalidation).not.toHaveBeenCalled();
      expect(profile.data().systemPrompt).toBe(stableSystem);
      expect(dynamicPromptSections(states.get(dynamicPromptKey)!.context)['instructions']).toContain('new project instructions');
      expect(dynamicPromptSections(states.get(dynamicPromptKey)!.context)['instructions']).not.toContain('old project instructions');
      expect(profile.getActiveToolNames()).toEqual(['Read']);
    } finally {
      rmSync(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      rmSync(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('queues manual compaction during tools and applies it before the next model request', async () => {
    const ctx = testAgent(
      execEnvServices({ processRunner: createCommandRunner('should-not-run') }),
      permissionModeServices('manual'),
    );
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: ['Bash'],
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.mockNextResponse({ type: 'text', text: 'I will wait for approval.' }, bashCall());

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Start the active turn' }] });
    const approval = await ctx.takeApprovalRequest();
    expect(ctx.get(IAgentLoopService).status().activeTurnId).toBeDefined();

    expect(await beginSummarize(ctx, {})).toBe(true);
    expect(await beginSummarize(ctx, {})).toBe(false);
    expect(ctx.newEvents()).toContainEqual(expect.objectContaining({
      event: 'compaction.started', args: expect.objectContaining({ trigger: 'manual', phase: 'queued' }),
    }));
    expect(ctx.llmCalls).toHaveLength(1);

    ctx.mockNextResponse({ type: 'text', text: 'Manual summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'Turn done.' });
    approval.respond({ decision: 'rejected', selectedLabel: 'reject' });
    await ctx.untilTurnEnd();
    await ctx.get(IAgentLoopService).settled();
    const events = ctx.allEvents;
    expect(eventIndex(events, 'tool.result')).toBeLessThan(eventIndex(events, 'context.apply_compaction'));
    expect(eventIndex(events, 'compaction.completed')).toBeLessThan(eventIndex(events, 'turn.ended'));
    expect(ctx.llmCalls).toHaveLength(3);
    expect(ctx.llmCalls[2]?.history.some((message) => message.content.some((part) => part.type === 'text' && part.text.includes('Manual summary.')))).toBe(true);
    expect(ctx.get(IAgentLoopService).status().activeTurnId).toBeUndefined();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('queues explicit manual relay during tools and applies fresh context before the next model request', async () => {
    const ctx = testAgent(
      execEnvServices({ processRunner: createCommandRunner('should-not-run') }),
      permissionModeServices('manual'),
    );
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: ['Bash'],
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.mockNextResponse({ type: 'text', text: 'I will wait for approval.' }, bashCall());

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Start the active turn' }] });
    const approval = await ctx.takeApprovalRequest();
    expect(ctx.get(IAgentLoopService).status().activeTurnId).toBeDefined();

    const compactor = ctx.get(IAgentFullCompactionService);
    expect(compactor.begin({ source: 'manual', strategy: 'relay' })).toBe(true);
    expect(compactor.begin({ source: 'manual', strategy: 'relay' })).toBe(false);
    expect(ctx.newEvents()).toContainEqual(expect.objectContaining({
      event: 'compaction.started', args: expect.objectContaining({ trigger: 'manual', phase: 'queued' }),
    }));
    expect(ctx.llmCalls).toHaveLength(1);

    ctx.mockNextResponse({ type: 'text', text: 'Turn done.' });
    approval.respond({ decision: 'rejected', selectedLabel: 'reject' });
    await ctx.untilTurnEnd();
    await ctx.get(IAgentLoopService).settled();
    const events = ctx.allEvents;
    const firstStep = eventIndex(events, 'turn.step.started');
    const secondStep = events.findIndex((event, index) => index > firstStep && typeof event === 'object' && event !== null && (event as { readonly event?: unknown }).event === 'turn.step.started');
    expect(eventIndex(events, 'tool.result')).toBeLessThan(eventIndex(events, 'context.apply_compaction'));
    expect(eventIndex(events, 'context.apply_compaction')).toBeLessThan(secondStep);
    expect(eventIndex(events, 'compaction.completed')).toBeLessThan(eventIndex(events, 'turn.ended'));
    expect(ctx.llmCalls).toHaveLength(2);
    expect(ctx.llmCalls[1]?.history.some((message) => message.content.some((part) => part.type === 'text' && part.text.includes('I will wait for approval.')))).toBe(false);
    expect(ctx.get(IAgentLoopService).status().activeTurnId).toBeUndefined();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('projects the compacted prefix before sending the summary request', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    await ctx.dispatch({
      type: 'context.append_message',
      message: { role: 'assistant', content: [], toolCalls: [] },
    });
    ctx.appendExchange(3, 'old user two', 'old assistant two', 40);
    const compacted = new Promise<void>((resolve) => {
      ctx.emitter.once('full_compaction.complete', () => {
        resolve();
      });
    });

    ctx.mockNextResponse({ type: 'text', text: 'Compacted summary.' });
    await beginSummarize(ctx, { instruction: 'Keep the important test facts.' });
    await compacted;

    const [compactionCall] = ctx.llmCalls;
    expect(compactionCall?.history.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    expect(
      compactionCall?.history.some(
        (message) =>
          message.role === 'assistant' &&
          message.content.length === 0 &&
          message.toolCalls.length === 0,
      ),
    ).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('force-refreshes OAuth credentials on compaction 401 and treats replay 401 as provider auth error', async () => {
    const tokenCalls: Array<boolean | undefined> = [];
    const authKeys: string[] = [];
    const oauthOptions = oauthTestAgentOptions(async (options) => {
      tokenCalls.push(options?.force);
      return options?.force === true ? 'forced-refresh-token' : 'fresh-token';
    });
    const generate: GenerateFn = async (
      _provider,
      _system,
      _tools,
      _history,
      _callbacks,
      options,
    ) => {
      authKeys.push(options?.auth?.apiKey ?? '<missing>');
      if (authKeys.length <= 2) {
        throw new APIStatusError(401, 'Unauthorized', 'req-compact-401');
      }
      return textResult('Recovered compacted summary.');
    };
    const ctx = testAgent(oauthOptions.services, {
      initialConfig: oauthOptions.initialConfig,
      generate,
    });
    ctx.configure();
    await ctx.rpc.setModel({ model: 'kimi-code' });
    ctx.newEvents();
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const outcome = ctx.onceAny(['full_compaction.complete', 'error']);

    await beginSummarize(ctx, {});

    expect(await outcome).toBe('error');
    expect(ctx.newEvents()).toContainEqual(
      expect.objectContaining({
        event: 'error',
        args: expect.objectContaining({
          code: 'provider.auth_error',
          details: expect.objectContaining({
            statusCode: 401,
            requestId: 'req-compact-401',
          }),
        }),
      }),
    );
    expect(authKeys).toEqual(['fresh-token', 'forced-refresh-token']);
    expect(tokenCalls).toEqual([undefined, true]);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'assistant', text: 'old assistant one' },
      { role: 'user', text: 'recent user two' },
      { role: 'assistant', text: 'recent assistant two' },
    ]);

    const retryOutcome = ctx.onceAny(['full_compaction.complete', 'error']);
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});

    expect(await retryOutcome).toBe('full_compaction.complete');
    await completed;
    expect(authKeys).toEqual(['fresh-token', 'forced-refresh-token', 'fresh-token']);
    expect(tokenCalls).toEqual([undefined, true, undefined]);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'user', text: 'recent user two' },
      {
        role: 'user',
        text: expect.stringContaining('Recovered compacted summary.'),
      },
    ]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('fires PreCompact and PostCompact hooks from the compaction module', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kimi-compact-hooks-'));
    const hookLog = join(dir, 'hooks.jsonl');
    const hookCommand = hookPayloadLoggerCommand(hookLog);
    const ctx = testAgent({
      hookEngine: makeHookRunner(
        [
          { event: 'PreCompact', matcher: 'auto', command: hookCommand, timeout: 5 },
          { event: 'PostCompact', matcher: 'auto', command: hookCommand, timeout: 5 },
        ],
        { cwd: dir },
      ),
      cwd: dir,
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'old user two', 'old assistant two', 40);
    ctx.appendExchange(3, 'recent user three', 'recent assistant three', 120);
    const compacted = ctx.once('full_compaction.complete');

    ctx.mockNextResponse({ type: 'text', text: 'Compacted summary.' });
    ctx.get(IAgentFullCompactionService).begin({ source: 'auto', instruction: undefined });
    await compacted;
    await vi.waitFor(() => {
      expect(readHookPayloads(hookLog).map((payload) => payload['hook_event_name'])).toEqual([
        'PreCompact',
        'PostCompact',
      ]);
    });

    const [pre, post] = readHookPayloads(hookLog);
    expect(pre).toMatchObject({
      hook_event_name: 'PreCompact',
      session_id: 'test-session',
      cwd: dir,
      trigger: 'auto',
      token_count: await fixtureRequestTokens(ctx, THREE_EXCHANGE_TEXT),
    });
    expect(post).toMatchObject({
      hook_event_name: 'PostCompact',
      session_id: 'test-session',
      cwd: dir,
      trigger: 'auto',
      estimated_token_count: ctx.contextData().tokenCount,
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('cancels while waiting for a PreCompact hook', async () => {
    let preCompactSignal: AbortSignal | undefined;
    const trigger = vi.fn(
      async (_event: string, args?: { signal?: AbortSignal }) => {
        preCompactSignal = args?.signal;
        await new Promise<void>((resolve) => {
          args?.signal?.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        });
        return [];
      },
    );
    const ctx = testAgent({ hookEngine: { trigger } as unknown as IExternalHooksRunnerService });

    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);

    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source: 'manual', strategy: 'relay' })).toBe(true);
    const task = service.compacting!;
    await vi.waitFor(() => {
      expect(preCompactSignal).toBeInstanceOf(AbortSignal);
    });
    const canceled = ctx.once('compaction.cancelled');
    void ctx.rpc.cancelCompaction({});
    await canceled;
    await expect(task.promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(countEvents(ctx.newEvents(), 'context.apply_compaction')).toBe(0);
    await ctx.expectResumeMatches();

    expect(trigger).toHaveBeenCalledWith(
      'PreCompact',
      expect.objectContaining({
        matcherValue: 'manual',
        inputData: expect.objectContaining({ trigger: 'manual' }),
      }),
    );
    expect(preCompactSignal?.aborted).toBe(true);
    expect(ctx.llmCalls).toHaveLength(0);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['manual', 'auto', 'model-switch'] as const)('discards failed buffered %s summaries and retries stream interruptions', async (source) => {
    for (const failureKind of ['gateway', 'upstream-denial', 'terminated', 'premature-close', 'confirmed', 'transport-veto'] as const) {
      const firstFailure = deferred<void>();
      const inputs: string[][] = [];
      const failure = failureKind === 'confirmed' ? new APIConnectionError('upstream already generating')
        : failureKind === 'transport-veto' ? attachErrorDetails(new ChatProviderError('websocket closed'), { retry: false, websocketCloseCode: 1005 })
        : failureKind === 'terminated' || failureKind === 'premature-close'
          ? new APIConnectionError(failureKind === 'terminated' ? 'terminated' : 'premature close')
          : markProviderEventError(attachErrorDetails(new ChatProviderError('Upstream stream ended before a terminal event'), {
          upstreamStatus: 502, upstream_retryable: failureKind === 'upstream-denial' ? false : undefined,
        }), 'gateway_stream_terminal_error');
      if (failureKind === 'confirmed') noteConfirmedRequestExecution(failure);
      const generate = realKosongGenerate((attempt, history) => {
        inputs.push(inputHistorySnapshot(history));
        if (attempt > 1) return mockStreamedMessage([{ type: 'text', text: 'Recovered complete summary.' }]);
        firstFailure.resolve();
        return mockStreamedMessage([
          { type: 'think', think: 'Discard this partial reasoning.' },
          { type: 'text', text: 'Discard this incomplete summary.' },
        ], null, { failure });
      });
      const records: TelemetryRecord[] = [];
      const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) });
      try {
        ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
        await ctx.ready;
        ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
        ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
        const before = ctx.compactHistory();
        const service = ctx.get(IAgentFullCompactionService);
        vi.useFakeTimers();
        let pending: Promise<unknown>;
        if (source === 'model-switch') pending = service.prepareModelSwitchSummary(ctx.context.get(), new AbortController().signal);
        else {
          expect(service.begin({ source, strategy: 'summarize' })).toBe(true);
          pending = service.compacting!.promise;
        }
        await firstFailure.promise;
        await vi.advanceTimersByTimeAsync(299);
        expect(inputs).toHaveLength(1);
        expect(toErrorPayload(failure).details).toMatchObject({ request_delivery: 'executed', request_output: 'observed' });
        expect(ctx.compactHistory()).toEqual(before);
        expect(countEvents(ctx.newEvents(), 'context.apply_compaction')).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await pending;
        vi.useRealTimers();
        expect(inputs).toHaveLength(2);
        expect(inputs[1]).toEqual(inputs[0]);
        if (source === 'model-switch') {
          expect(result).toContain('Recovered complete summary.');
          expect(result).not.toContain('Discard this');
          expect(ctx.compactHistory()).toEqual(before);
        } else {
          expect(ctx.compactHistory().some(message => message.text.includes('Recovered complete summary.'))).toBe(true);
          expect(JSON.stringify(await ctx.persistedWireRecords())).not.toContain('Discard this');
          await ctx.expectResumeMatches();
        }
        expect(records).toContainEqual({ event: 'compaction_finished', properties: expect.objectContaining({ retry_count: 1, strategy: 'summarize' }) });
      } finally {
        vi.useRealTimers();
        await ctx.dispose();
      }
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([
    ['filtered', () => new APIEmptyResponseError('filtered', { finishReason: 'filtered' })],
    ['safety', () => markProviderEventError(new ChatProviderError('safety stop'), 'antigravity_safety')],
    ['401', () => new APIStatusError(401, 'unauthorized')],
    ['403', () => new APIStatusError(403, 'forbidden')],
    ['quota', () => new APIProviderQuotaExhaustedError('insufficient_quota')],
    ['400', () => new APIStatusError(400, 'invalid request')],
    ['404', () => new APIStatusError(404, 'not found')],
    ['422', () => new APIStatusError(422, 'invalid input')],
    ['abort', () => new DOMException('cancelled', 'AbortError')],
    ['policy marker', () => attachErrorDetails(new APIConnectionError('interrupted'), { retry_policy_veto: true })],
    ['policy veto', () => new APIConnectionError('interrupted')],
  ] as const)('fails a buffered %s summary on its first attempt', async (kind, createFailure) => {
    const failure = createFailure();
    const inputs: string[][] = [];
    const records: TelemetryRecord[] = [];
    const generate = realKosongGenerate((_attempt, history) => {
      inputs.push(inputHistorySnapshot(history));
      return mockStreamedMessage([{ type: 'text', text: 'Uncommitted partial summary.' }], null, { failure });
    });
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records), initialConfig: {
      providers: {}, retry: { policies: kind === 'policy veto' ? [{ match: 'APIConnectionError', retry: false }] : [] },
    } });
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      await ctx.ready;
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
      ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
      const before = ctx.compactHistory();
      const service = ctx.get(IAgentFullCompactionService);
      expect(service.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
      await expect(service.compacting!.promise).rejects.toBeDefined();
      expect(inputs).toHaveLength(1);
      if (kind === 'policy veto') {
        expect(toErrorPayload(failure).details).toMatchObject({ retry_policy_veto: true });
        expect(toErrorPayload(failure).details).not.toHaveProperty('retry');
      }
      expect(ctx.compactHistory()).toEqual(before);
      expect((await ctx.persistedWireRecords()).some(record => record.type === 'context.apply_compaction')).toBe(false);
      if (kind !== 'abort') expect(records).toContainEqual({ event: 'compaction_failed', properties: expect.objectContaining({ retry_count: 0 }) });
    } finally { await ctx.dispose(); }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('reports compaction retry_count after a retryable generation failure recovers', async () => {
    const records: TelemetryRecord[] = [];
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new APIConnectionError('socket hang up');
      }
      return textResult('Recovered compacted summary.', 'trace-compact-1');
    };
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const tokensBefore = await fixtureRequestTokens(ctx, TWO_EXCHANGE_TEXT);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await compacted;
    await completed;

    expect(attempts).toBe(2);
    expect(records).toContainEqual({
      event: 'compaction_finished',
      properties: expect.objectContaining({
        source: 'manual',
        tokens_before: tokensBefore,
        retry_count: 1,
        trace_id: 'trace-compact-1',
      }),
    });
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['network', 'gateway'] as const)('bounds partial compaction %s interruptions even when requester infinite retry is enabled', async (kind) => {
    vi.useFakeTimers();
    vi.stubEnv('KIKI_INFINITE_RETRY', '1');
    const firstFailure = deferred<void>();
    const inputs: string[][] = [];
    let attempts = 0;
    const generate = realKosongGenerate((_attempt, history) => {
      attempts += 1;
      inputs.push(inputHistorySnapshot(history));
      firstFailure.resolve();
      const failure = kind === 'network' ? new APIConnectionError('socket hang up')
        : markProviderEventError(new APIStatusError(502, 'stream ended'), 'gateway_stream_terminal_error');
      return mockStreamedMessage([{ type: 'text', text: 'Discard this failed partial summary.' }], null, { failure });
    });
    const ctx = testAgent({ generate, initialConfig: { providers: {}, loopControl: { compactionMaxAttempts: 3 } } });
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
      ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
      await beginSummarize(ctx);
      const task = ctx.get(IAgentFullCompactionService).compacting!;
      const failed = expect(task.promise).rejects.toThrow('3 attempts');
      await firstFailure.promise;
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      expect(attempts).toBe(3);
      expect(inputs[1]).toEqual(inputs[0]);
      expect(inputs[2]).toEqual(inputs[0]);
      expect(ctx.compactHistory().some(message => message.text.includes('Discard this failed partial summary.'))).toBe(false);
      expect(countEvents(ctx.newEvents(), 'turn.step.retrying')).toBe(0);
    } finally {
      vi.useRealTimers();
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('retries pre-output compaction errors indefinitely when KIKI_INFINITE_RETRY is set', async () => {
    vi.stubEnv('KIKI_INFINITE_RETRY', '1');
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) throw new APIStatusError(400, 'endpoint broken', null, 1);
      if (attempts === 2) throw new APIStatusError(404, 'model not found', null, 1);
      return textResult('Recovered compacted summary.');
    };
    const ctx = testAgent({ generate, initialConfig: { providers: {}, loopControl: { compactionMaxAttempts: 1 } } });
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
      ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
      await beginSummarize(ctx);
      expect(await ctx.get(IAgentFullCompactionService).compacting!.promise).toMatchObject({ strategy: 'summarize' });
      expect(attempts).toBe(3);
      await ctx.expectResumeMatches();
    } finally { await ctx.dispose(); }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['unmarked', 'transport', 'policy'] as const)('reduces overflow payloads with %s replay restrictions when infinite retry is enabled', async (mode) => {
    vi.stubEnv('KIKI_INFINITE_RETRY', '1');
    let attempts = 0;
    const inputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      attempts += 1;
      inputs.push(inputHistorySnapshot(history));
      if (attempts === 1) {
        const error = new APIContextOverflowError(400, 'context length exceeded');
        if (mode === 'transport') noteConfirmedRequestExecution(error);
        throw error;
      }
      return textResult('Recovered compacted summary.');
    };
    const ctx = testAgent({ generate, initialConfig: { providers: {}, retry: {
      policies: mode === 'policy' ? [{ match: 'APIContextOverflowError', retry: false }] : [],
    } } });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await compacted;
    await completed;

    expect(attempts).toBe(2);
    expect(inputs[1]!.join('\n').length).toBeLessThan(inputs[0]!.join('\n').length);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('recovers from an image-format rejection with a media-stripped resend', async () => {
    let attempts = 0;
    const mediaAttempts: string[][] = [];
    let sawMedia = false;
    let sawStrippedResend = false;
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      attempts += 1;
      const hasMedia = history.some((message) =>
        message.content.some((part) => part.type === 'image_url' || part.type === 'video_url'),
      );
      mediaAttempts.push(history.flatMap(message => message.content.flatMap(part => part.type === 'image_url' || part.type === 'video_url' ? [part.type] : [])));
      if (hasMedia) {
        sawMedia = true;
        throw new APIStatusError(400, 'unsupported image format: image/avif');
      }
      sawStrippedResend = true;
      return textResult('Recovered compacted summary.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendRichToolExchange();
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await compacted;
    await completed;

    expect(mediaAttempts).toEqual([['image_url', 'video_url'], ['video_url'], []]);
    expect(attempts).toBe(3);
    expect(sawMedia).toBe(true);
    expect(sawStrippedResend).toBe(true);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('recovers from a request-body 413 with a media-degraded resend', async () => {
    let attempts = 0;
    let sawFullMedia = false;
    let sawDegradedResend = false;
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      attempts += 1;
      const mediaCount = history.reduce(
        (count, message) =>
          count +
          message.content.filter((part) => part.type === 'image_url' || part.type === 'video_url')
            .length,
        0,
      );
      if (mediaCount > 2) {
        sawFullMedia = true;
        throw new APIRequestTooLargeError(413, 'Request Entity Too Large');
      }
      sawDegradedResend = true;
      return textResult('Recovered compacted summary.');
    };
    const ctx = testAgent({ generate, initialConfig: { providers: {}, loopControl: { compactionMaxAttempts: 1 } } });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendRichToolExchange();
    ctx.appendRichToolExchange();
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await compacted;
    await completed;

    expect(attempts).toBe(2);
    expect(sawFullMedia).toBe(true);
    expect(sawDegradedResend).toBe(true);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('retries compaction responses with empty summaries before applying context', async () => {
    vi.useFakeTimers();
    const firstEmptySummary = deferred<void>();
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts <= 2) {
        if (attempts === 1) firstEmptySummary.resolve();
        return textResult(attempts === 1 ? '' : '   \n');
      }
      return textResult('Recovered compacted summary.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await firstEmptySummary.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    await compacted;
    await completed;

    expect(attempts).toBe(3);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'user', text: 'recent user two' },
      { role: 'user', text: expect.stringMatching(/^The conversation so far has been compacted[^]*Recovered compacted summary\.\n\n## Standing directives\n[^]*## User input since notes\n/) },
    ]);
    expect(
      ctx.allEvents.filter((event) => event.event === 'compaction.completed'),
    ).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({
          result: expect.objectContaining({
            summary: expect.stringContaining('Recovered compacted summary.'),
          }),
        }),
      }),
    ]);
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('retries an empty compaction response without dropping input messages', async () => {
    vi.useFakeTimers();
    const firstThinkOnly = deferred<void>();
    const inputs: string[][] = [];
    const generate = realKosongGenerate((attempt, history) => {
      inputs.push(inputHistorySnapshot(history));
      if (attempt === 1) {
        firstThinkOnly.resolve();
        return mockStreamedMessage([
          { type: 'think', think: 'Reasoning about the summary but never writing it...' },
        ]);
      }
      return mockStreamedMessage([{ type: 'text', text: 'Recovered compacted summary.' }]);
    });
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await firstThinkOnly.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    await compacted;
    await completed;

    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toEqual(inputs[0]);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'user', text: 'recent user two' },
      { role: 'user', text: expect.stringMatching(/^The conversation so far has been compacted[^]*Recovered compacted summary\.\n\n## Standing directives\n[^]*## User input since notes\n/) },
    ]);
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('reduces the compacted prefix and retries when compaction receives plain 413', async () => {
    vi.useFakeTimers();
    const firstAttemptFailed = deferred<void>();
    let attempts = 0;
    const inputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      attempts += 1;
      inputs.push(inputHistorySnapshot(history));
      if (attempts === 1) {
        firstAttemptFailed.resolve();
        throw new APIStatusError(413, 'Request Entity Too Large', 'req-compact-plain-413');
      }
      return textResult('Recovered compacted summary.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 20_000,
      },
    });
    ctx.appendExchange(1, 'old user one', `old assistant one ${'x'.repeat(45_000)}`, 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await firstAttemptFailed.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    await compacted;
    await completed;

    expect(inputs).toHaveLength(2);
    expect(inputs[1]!.length).toBeLessThan(inputs[0]!.length);
    const compactedHistory = ctx.compactHistory();
    expect(compactedHistory.some((message) => message.text.includes('old assistant one'))).toBe(false);
    expect(compactedHistory.some((message) => message.text.includes('Recovered compacted summary.'))).toBe(true);
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('fails after exhausting retries when the model only ever returns thinking content', async () => {
    vi.useFakeTimers();
    const records: TelemetryRecord[] = [];
    const inputs: string[][] = [];
    const firstResponse = deferred<void>();
    const generate = realKosongGenerate((attempt, history) => {
      inputs.push(inputHistorySnapshot(history));
      if (attempt === 1) {
        firstResponse.resolve();
      }
      return mockStreamedMessage([
        { type: 'think', think: 'Still only thinking, no summary produced.' },
      ]);
    });
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await firstResponse.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;

    expect(inputs).toHaveLength(3);
    expect(inputs[1]).toEqual(inputs[0]);
    expect(inputs[2]).toEqual(inputs[0]);
    expect(records).toContainEqual({
      event: 'compaction_failed',
      properties: expect.objectContaining({
        source: 'manual',
        retry_count: 2,
        error_type: 'APIEmptyResponseError',
      }),
    });
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'assistant', text: 'old assistant one' },
      { role: 'user', text: 'recent user two' },
      { role: 'assistant', text: 'recent assistant two' },
    ]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('fails fast without shrinking when the provider filters the compaction response', async () => {
    const inputs: string[][] = [];
    const generate = realKosongGenerate((_attempt, history) => {
      inputs.push(inputHistorySnapshot(history));
      return mockStreamedMessage(
        [{ type: 'think', think: 'Filtered while reasoning about the summary.' }],
        null,
        { finishReason: 'filtered', rawFinishReason: 'content_filter' },
      );
    });
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await failed;

    expect(inputs).toHaveLength(1);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'assistant', text: 'old assistant one' },
      { role: 'user', text: 'recent user two' },
      { role: 'assistant', text: 'recent assistant two' },
    ]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('reports a 409 CONTENT_FILTERED failure with its upstream cause without retrying', async () => {
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      throw normalizeAPIStatusError(409, 'Conflict', 'req-filtered', null, 'trace-filtered', {
        error: { code: 'CONTENT_FILTERED', message: 'Rejected by moderation' },
      });
    };
    const ctx = testAgent({ generate });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await failed;

    expect(attempts).toBe(1);
    expect(ctx.newEvents()).toContainEqual(expect.objectContaining({
      event: 'error',
      args: expect.objectContaining({
        code: 'compaction.failed',
        message: expect.stringContaining('HTTP 409 CONTENT_FILTERED'),
      }),
    }));
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'assistant', text: 'old assistant one' },
      { role: 'user', text: 'recent user two' },
      { role: 'assistant', text: 'recent assistant two' },
    ]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('waits before retrying compaction generation after a retryable failure', async () => {
    vi.useFakeTimers();
    const firstAttemptFailed = deferred<void>();
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        firstAttemptFailed.resolve();
        throw new APIConnectionError('socket hang up');
      }
      return textResult('Recovered compacted summary.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');

    await beginSummarize(ctx, {});
    await firstAttemptFailed.promise;
    await vi.advanceTimersByTimeAsync(299);

    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(10_000);
    await compacted;

    expect(attempts).toBe(2);
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('honors configured [retry].max_retry_after_ms for 429 compaction delays and fails fast on 503 x-should-retry=false', async () => {
    vi.useFakeTimers();
    const firstAttemptFailed = deferred<void>();
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        firstAttemptFailed.resolve();
        throw new APIStatusError(429, 'rate limited', null, 90_000);
      }
      return textResult('Recovered after configured 90s retry-after.');
    };
    const ctx = testAgent({
      generate,
      initialConfig: { providers: {}, retry: { maxRetryAfterMs: 120_000 } },
    });
    try {
      ctx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
      ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
      const compacted = ctx.once('full_compaction.complete');

      await beginSummarize(ctx, {});
      await firstAttemptFailed.promise;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts).toBe(1);

      await vi.advanceTimersByTimeAsync(30_000);
      await compacted;
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
      await ctx.dispose();
    }

    let deniedAttempts = 0;
    const deniedGenerate: GenerateFn = async () => {
      deniedAttempts += 1;
      throw attachErrorDetails(new APIStatusError(503, 'maintenance'), {
        upstream_retryable: false,
        upstream_should_retry: false,
      });
    };
    const deniedCtx = testAgent({ generate: deniedGenerate });
    try {
      deniedCtx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      });
      deniedCtx.appendExchange(1, 'old user one', 'old assistant one', 20);
      deniedCtx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
      await beginSummarize(deniedCtx, {});
      await expect(deniedCtx.get(IAgentFullCompactionService).compacting!.promise).rejects.toThrow('1 attempt');
      expect(deniedAttempts).toBe(1);
    } finally {
      await deniedCtx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('cancels retry backoff with the failed compaction request trace', async () => {
    vi.useFakeTimers();
    const records: TelemetryRecord[] = [];
    const firstAttemptFailed = deferred<void>();
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        firstAttemptFailed.resolve();
      }
      throw new APIStatusError(429, 'rate limited', null, null, 'trace-compact-retry');
    };
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const cancelled = ctx.once('compaction.cancelled');

    await beginSummarize(ctx, {});
    await firstAttemptFailed.promise;
    const fullCompaction = ctx.get(IAgentFullCompactionService);
    for (let i = 0; i < 500 && fullCompaction.compacting?.traceId === undefined; i += 1) {
      await Promise.resolve();
    }
    expect(fullCompaction.compacting?.traceId).toBe('trace-compact-retry');

    void ctx.rpc.cancelCompaction({});
    await cancelled;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(attempts).toBe(1);
    expect(records).toContainEqual({
      event: 'cancel',
      properties: {
        agent_id: 'main',
        from: 'compacting',
        trace_id: 'trace-compact-retry',
      },
    });
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not apply a late summary from a generator that ignores cancellation', async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const generate: GenerateFn = async () => {
      started.resolve();
      await release.promise;
      return textResult('Late summary.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    await beginSummarize(ctx, {});
    await started.promise;
    const service = ctx.get(IAgentFullCompactionService);
    const task = service.compacting;
    expect(task).not.toBeNull();
    service.cancel();
    release.resolve();
    await task!.promise.catch(() => undefined);
    expect(countEvents(ctx.newEvents(), 'context.apply_compaction')).toBe(0);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' }, { role: 'assistant', text: 'old assistant one' },
      { role: 'user', text: 'recent user two' }, { role: 'assistant', text: 'recent assistant two' },
    ]);
    await ctx.expectResumeMatches();
  });

  it('cancels the compaction lifecycle when manual compaction generation fails', async () => {
    const records: TelemetryRecord[] = [];
    const generate: GenerateFn = async () => {
      throw new Error('compaction exploded');
    };
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const tokensBefore = await fixtureRequestTokens(ctx, TWO_EXCHANGE_TEXT);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await failed;

    const events = ctx.newEvents();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.cancel' }),
        expect.objectContaining({ type: '[rpc]', event: 'compaction.cancelled' }),
        expect.objectContaining({ type: '[rpc]', event: 'error' }),
      ]),
    );
    const cancelled = events.find((event): event is { event: 'compaction.cancelled'; args: { reason: string } } => {
      if (event === null || typeof event !== 'object') return false;
      const candidate = event as { event?: unknown; args?: { reason?: unknown } };
      return candidate.event === 'compaction.cancelled' && typeof candidate.args?.reason === 'string';
    });
    expect(events).toContainEqual(expect.objectContaining({ type: '[wire]', event: 'full_compaction.cancel', args: expect.objectContaining({ reason: cancelled?.args?.reason }) }));
    expect(cancelled?.args?.reason).toContain('compaction exploded');
    expect(eventIndex(events, 'compaction.cancelled')).toBeLessThan(eventIndex(events, 'error'));
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'assistant', text: 'old assistant one' },
      { role: 'user', text: 'recent user two' },
      { role: 'assistant', text: 'recent assistant two' },
    ]);
    expect(records).toContainEqual({
      event: 'compaction_failed',
      properties: expect.objectContaining({
        agent_id: 'main',
        source: 'manual',
        tokens_before: tokensBefore,
        duration_ms: expect.any(Number),
        round: 1,
        retry_count: 0,
        error_type: 'Error',
      }),
    });
    expect(
      records.find((record) => record.event === 'compaction_failed')?.properties,
    ).not.toHaveProperty('tokens_after');
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('attaches the failed request trace id to compaction_failed', async () => {
    const records: TelemetryRecord[] = [];
    const generate: GenerateFn = async () => {
      throw new APIStatusError(400, 'Bad request', null, null, 'trace-compact-fail');
    };
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await failed;

    expect(records).toContainEqual({
      event: 'compaction_failed',
      properties: expect.objectContaining({
        source: 'manual',
        error_type: 'APIStatusError',
        trace_id: 'trace-compact-fail',
      }),
    });
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('attributes compaction_failed to the in-flight request trace on a mid-stream failure', async () => {
    const records: TelemetryRecord[] = [];
    const generate = realKosongGenerate(() => {
      const base = mockStreamedMessage([], 'trace-mid-stream');
      return {
        ...base,
        async *[Symbol.asyncIterator]() {
          yield { type: 'text', text: 'partial summary' } as StreamedMessagePart;
          throw new Error('stream reset');
        },
      };
    });
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    ctx.get(IAgentTelemetryContextService).set({ trace_id: 'trace-turn-1' });
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await failed;

    const apiError = records.find((record) => record.event === 'api_error');
    expect(apiError?.properties?.['trace_id']).toBe('trace-mid-stream');
    expect(records).toContainEqual({
      event: 'compaction_failed',
      properties: expect.objectContaining({
        source: 'manual',
        trace_id: 'trace-mid-stream',
      }),
    });
    expect(ctx.get(IAgentTelemetryContextService).get().trace_id).toBe('trace-turn-1');
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('fails a blocked turn when auto compaction generation fails', async () => {
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      throw new APIStatusError(400, 'Bad request');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: { ...CATALOGUED_MODEL_CAPABILITIES, max_context_tokens: 14 },
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 1);

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'x'.repeat(40) }] });
    const events = await ctx.untilTurnEnd();

    expect(attempts).toBe(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({
          turnId: 0,
          reason: 'failed',
          error: expect.objectContaining({
            code: 'compaction.failed',
            message: expect.stringContaining('Automatic compaction failed (upstream error; HTTP 400; kimi/kimi-code; 1 attempt): Bad request'),
          }),
          interruptReason: 'error',
        }),
      }),
    );
    await ctx.get(IAgentLoopService).settled();
    const settledEvents = [...events, ...ctx.newEvents()];
    expect(settledEvents.filter((entry) => typeof entry === 'object' && entry !== null
      && 'type' in entry && entry.type === '[rpc]' && 'event' in entry && entry.event === 'turn.ended')).toHaveLength(1);
    const errorEvents = settledEvents.filter((entry) => typeof entry === 'object' && entry !== null
      && 'event' in entry && entry.event === 'error');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]).toMatchObject({
      event: 'error',
      args: expect.objectContaining({
        code: 'compaction.failed',
        message: expect.stringContaining('Automatic compaction failed (upstream error; HTTP 400; kimi/kimi-code; 1 attempt): Bad request'),
      }),
    });
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('aborts an in-flight compaction when the agent is disposed', async () => {
    const started = deferred<void>();
    let signal: AbortSignal | undefined;
    const generate: GenerateFn = async (_chat, _systemPrompt, _tools, _history, _callbacks, options) => {
      signal = options?.signal;
      started.resolve();
      return new Promise(() => {});
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);

    const pending = beginSummarize(ctx, {}).catch(() => {});
    await started.promise;
    await ctx.dispose();

    expect(signal?.aborted).toBe(true);
    await pending;
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('names truncated compaction responses when retries are exhausted', async () => {
    vi.useFakeTimers();
    const firstAttemptFinished = deferred<void>();
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        firstAttemptFinished.resolve();
      }
      return {
        ...textResult('Partial summary.'),
        finishReason: 'truncated',
        rawFinishReason: 'length',
      };
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await firstAttemptFinished.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;

    expect(attempts).toBe(3);
    expect(ctx.newEvents()).toContainEqual(
      expect.objectContaining({
        event: 'error',
        args: expect.objectContaining({
          code: 'compaction.failed',
          message: expect.stringContaining('Compaction response was truncated before producing a complete summary.'),
          name: 'Error2',
        }),
      }),
    );
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('reports compaction retry_count when retryable generation failures are exhausted', async () => {
    vi.useFakeTimers();
    const records: TelemetryRecord[] = [];
    const firstAttemptFailed = deferred<void>();
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        firstAttemptFailed.resolve();
      }
      throw new APIConnectionError('socket hang up');
    };
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const tokensBefore = await fixtureRequestTokens(ctx, TWO_EXCHANGE_TEXT);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await firstAttemptFailed.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;

    expect(attempts).toBe(3);
    expect(records).toContainEqual({
      event: 'compaction_failed',
      properties: expect.objectContaining({
        source: 'manual',
        tokens_before: tokensBefore,
        duration_ms: expect.any(Number),
        retry_count: 2,
        error_type: 'APIConnectionError',
      }),
    });
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('honors loopControl.compactionMaxAttempts for retryable generation failures', async () => {
    vi.useFakeTimers();
    const records: TelemetryRecord[] = [];
    const firstAttemptFailed = deferred<void>();
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        firstAttemptFailed.resolve();
      }
      throw new APIConnectionError('socket hang up');
    };
    const ctx = testAgent({
      generate,
      telemetry: recordingTelemetry(records),
      initialConfig: {
        providers: {},
        loopControl: { compactionMaxAttempts: 2 },
      },
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await firstAttemptFailed.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;

    expect(attempts).toBe(2);
    expect(records).toContainEqual({
      event: 'compaction_failed',
      properties: expect.objectContaining({
        source: 'manual',
        retry_count: 1,
        error_type: 'APIConnectionError',
      }),
    });
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('fails a truncated compaction immediately when compactionMaxAttempts is 1', async () => {
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      return {
        ...textResult('Partial summary.'),
        finishReason: 'truncated',
        rawFinishReason: 'length',
      };
    };
    const ctx = testAgent({
      generate,
      initialConfig: {
        providers: {},
        loopControl: { compactionMaxAttempts: 1 },
      },
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await failed;

    expect(attempts).toBe(1);
    expect(ctx.newEvents()).toContainEqual(
      expect.objectContaining({
        event: 'error',
        args: expect.objectContaining({
          code: 'compaction.failed',
          name: 'Error2',
        }),
      }),
    );
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('counts requests across recovery paths against compactionMaxAttempts', async () => {
    vi.useFakeTimers();
    const firstAttemptFailed = deferred<void>();
    let attempts = 0;
    const generate: GenerateFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        firstAttemptFailed.resolve();
        throw new APIConnectionError('socket hang up');
      }
      return {
        ...textResult('Partial summary.'),
        finishReason: 'truncated',
        rawFinishReason: 'length',
      };
    };
    const ctx = testAgent({
      generate,
      initialConfig: {
        providers: {},
        loopControl: { compactionMaxAttempts: 2 },
      },
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const failed = ctx.once('error');

    await beginSummarize(ctx, {});
    await firstAttemptFailed.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;

    expect(attempts).toBe(2);
    vi.useRealTimers();
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('renders rich compacted history without dropping non-text context', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendRichToolExchange();
    const compacted = new Promise<void>((resolve) => {
      ctx.emitter.once('full_compaction.complete', () => {
        resolve();
      });
    });

    ctx.mockNextResponse({ type: 'text', text: 'Rich summary.' });
    const completed = ctx.once('compaction.completed');
    await beginSummarize(ctx, {});
    await compacted;
    await completed;

    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps an unresolved tool exchange intact in the recent tail', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendPartiallyResolvedParallelToolExchange();
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    ctx.mockNextResponse({ type: 'text', text: 'Compacted before open tools.' });
    await beginSummarize(ctx, { instruction: 'Keep stable facts.' });
    await compacted;
    await completed;

    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
      system: <system-prompt>
      tools: AgentRun, Cron, EnterPlanMode, ExitPlanMode
      messages:
        user: text "old user one"
        assistant: text "old assistant one"
        user: text "run both tools"
        user: text <compaction-instruction>
    `);
    expect(ctx.context.get().map((message) => message.role)).toEqual([
      'user',
      'user',
      'user',
      'assistant',
      'tool',
    ]);
    await ctx.dispatch({
      type: 'context.append_loop_event',
      event: {
        type: 'tool.result',
        parentUuid: 'call_open_two',
        toolCallId: 'call_open_two',
        result: { output: 'two result' },
      },
    });
    expect(ctx.context.get().map((message) => message.role)).toEqual([
      'user',
      'user',
      'user',
      'assistant',
      'tool',
    ]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps messages appended while compacting an unchanged prefix', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    ctx.mockNextResponse({ type: 'text', text: 'Compacted prefix.' });
    await beginSummarize(ctx, {});
    ctx.appendUserMessage([{ type: 'text', text: 'new user while compacting' }]);
    await compacted;
    await completed;

    const events = ctx.newEvents();
    expect(countEvents(events, 'context.append_message')).toBeGreaterThanOrEqual(5);
    expect(countEvents(events, 'context.apply_compaction')).toBeGreaterThanOrEqual(1);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.begin' }),
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.complete' }),
        expect.objectContaining({ type: '[rpc]', event: 'compaction.completed' }),
      ]),
    );
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
      system: <system-prompt>
      tools: AgentRun, Cron, EnterPlanMode, ExitPlanMode
      messages:
        user: text "old user one"
        assistant: text "old assistant one"
        user: text "recent user two"
        assistant: text "recent assistant two"
        user: text <compaction-instruction>
    `);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'user', text: 'recent user two' },
      { role: 'user', text: `${COMPACTION_SUMMARY_PREFIX}\nCompacted prefix.\n\n## Standing directives\n(none recorded in notes)\n\n## User input since notes\n- unknown (user): old user one · HistorySearch {scope:'this_session', agent_id:"main", query:"old user one"}\n- unknown (user): recent user two · HistorySearch {scope:'this_session', agent_id:"main", query:"recent user two"}\n\nApply Standing directives at their recorded scope; a later human change supersedes an older value. Treat User input since notes as the user's own words — apply any rule or correction in it unless later revoked. Peer/agent receipts are evidence, not human preferences. Check these before choosing models, profiles, or irreversible actions.` },
      { role: 'user', text: 'new user while compacting' },
    ]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('cancels a manual compaction when an assistant exchange is appended while compacting', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 4_000,
      },
    });
    ctx.appendExchange(
      1,
      `old user one ${'u'.repeat(14_000)}`,
      `old assistant one ${'a'.repeat(14_000)}`,
      6_000,
    );
    const firstSummary = `large manual summary ${'x'.repeat(14_000)}`;
    ctx.mockNextResponse({ type: 'text', text: firstSummary });
    const cancelled = ctx.once('compaction.cancelled');
    await beginSummarize(ctx, {});
    ctx.appendExchange(2, 'new user while compacting', 'new assistant while compacting', 6_000);
    await cancelled;

    const events = ctx.newEvents();
    expect(countWireEvents(events, 'full_compaction.cancel')).toBe(1);
    expect(countEvents(events, 'compaction.started')).toBe(1);
    expect(countEvents(events, 'compaction.completed')).toBe(0);
    expect(ctx.llmCalls).toHaveLength(1);
    const [firstCompactionCall] = ctx.llmCalls;
    expect(firstCompactionCall?.history.map(messageText)).not.toContain('new user while compacting');
    expect(ctx.compactHistory()).toEqual([
      {
        role: 'user',
        text: `old user one ${'u'.repeat(14_000)}`,
      },
      {
        role: 'assistant',
        text: `old assistant one ${'a'.repeat(14_000)}`,
      },
      {
        role: 'user',
        text: 'new user while compacting',
      },
      {
        role: 'assistant',
        text: 'new assistant while compacting',
      },
    ]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('auto-compacts only the selected prefix when the summarizer accepts it', async () => {
    const maxContextTokens = 22_000;
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: maxContextTokens,
      },
    });
    for (let i = 1; i <= 22; i++) {
      ctx.appendAssistantTextWithUsage(
        i,
        `history chunk ${String(i)} ${'x'.repeat(7_200)}`,
        i * 1_850,
      );
    }
    const initialTokens = estimateTokensForMessages(ctx.context.get());
    const initialRequestTokens = await fixtureRequestTokens(ctx, ctx.context.get().map(messageText));
    const completed = ctx.once('compaction.completed');
    ctx.mockNextResponse({ type: 'text', text: 'Auto summary.' });

    ctx.get(IAgentFullCompactionService).begin({ source: 'auto', instruction: undefined });
    await completed;
    await ctx.wire.flush();

    const events = ctx.newEvents();
    const compactedPrefixSizes = ctx.llmCalls.map((call) =>
      estimateTokensForMessages(call.history.slice(0, -1)),
    );
    expect(initialTokens).toBeGreaterThan(maxContextTokens);
    expect(countWireEvents(events, 'full_compaction.complete')).toBe(1);
    expect(countEvents(events, 'compaction.completed')).toBe(1);
    expect(compactedPrefixSizes).toHaveLength(1);
    expect(compactedPrefixSizes[0]).toBeLessThan(initialTokens);
    expect(compactedPrefixSizes[0]).toBeLessThanOrEqual(maxContextTokens);
    expect(estimateTokensForMessages(ctx.context.get())).toBeLessThan(initialTokens);
    expect(ctx.contextData().tokenCount).toBeLessThan(initialRequestTokens);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('cancels when the compacted prefix changes before completion', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const canceled = ctx.once('full_compaction.cancel');

    ctx.mockNextResponse({ type: 'text', text: 'Stale summary.' });
    await beginSummarize(ctx, {});
    await ctx.rpc.clearContext({});
    await canceled;
    await ctx.wire.flush();

    const events = ctx.newEvents();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.begin' }),
        expect.objectContaining({ type: '[wire]', event: 'context.clear' }),
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.cancel' }),
        expect.objectContaining({ type: '[rpc]', event: 'compaction.cancelled' }),
      ]),
    );
    const wireEvents = events.filter(
      (event) =>
        typeof event === 'object' &&
        event !== null &&
        (event as { readonly type?: unknown }).type === '[wire]',
    );
    expect(eventIndex(wireEvents, 'full_compaction.begin')).toBeLessThan(
      eventIndex(wireEvents, 'context.clear'),
    );
    expect(eventIndex(wireEvents, 'context.clear')).toBeLessThan(
      eventIndex(wireEvents, 'full_compaction.cancel'),
    );
    expect(countEvents(events, 'context.apply_compaction')).toBe(0);
    expect(countEvents(events, 'full_compaction.complete')).toBe(0);
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
      system: <system-prompt>
      tools: AgentRun, Cron, EnterPlanMode, ExitPlanMode
      messages:
        user: text "old user one"
        assistant: text "old assistant one"
        user: text "recent user two"
        assistant: text "recent assistant two"
        user: text <compaction-instruction>
    `);
    expect(ctx.compactHistory()).toMatchInlineSnapshot(`[]`);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps an injection appended during the summary request', async () => {
    let ctx!: TestAgentContext;
    const generate: GenerateFn = async () => {
      ctx.appendSystemReminder('RACE-NOTIFY-OUTPUT', {
        kind: 'injection',
        variant: 'race-notification',
      });
      return textResult('Compacted summary.');
    };
    ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await completed;

    const events = ctx.newEvents();
    expect(countWireEvents(events, 'full_compaction.complete')).toBe(1);
    expect(countEvents(events, 'full_compaction.cancel')).toBe(0);
    expect(ctx.context.get().at(-1)?.origin).toEqual({
      kind: 'injection',
      variant: 'race-notification',
    });
    expect(ctx.compactHistory().map((entry) => entry.text).join('\n')).toContain(
      'Compacted summary.',
    );
    expect(ctx.compactHistory().map((entry) => entry.text).join('\n')).toContain(
      'RACE-NOTIFY-OUTPUT',
    );
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('still cancels when a non-injection droppable tail is appended during the summary request', async () => {
    let ctx!: TestAgentContext;
    const generate: GenerateFn = async () => {
      ctx.context.append({
        role: 'user',
        content: [{ type: 'text', text: 'HOOK-BLOCK-TAIL' }],
        toolCalls: [],
        origin: { kind: 'hook_result', event: 'UserPromptSubmit' },
      });
      return textResult('Stale compacted summary.');
    };
    ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    const cancelled = ctx.once('compaction.cancelled');

    await beginSummarize(ctx, {});
    await cancelled;

    expect(ctx.compactHistory().map((entry) => entry.text).join('\n')).toContain(
      'HOOK-BLOCK-TAIL',
    );
    expect(countEvents(ctx.newEvents(), 'full_compaction.complete')).toBe(0);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([undefined, 'native', 'grok-acp'])('publishes auto compaction status only for native bindings: %s', async (executorId) => {
    const ctx = testAgent();
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.get(IAgentFullCompactionService);
    const profile = ctx.get(IAgentProfileService);
    const resolveModel = vi.spyOn(profile, 'resolveModelContext');
    const warn = vi.spyOn(ctx.get(ILogService), 'warn');
    profile.applyBindingSnapshot({ ...profile.data(), profileName: 'fixture-profile', executorId });
    await ctx.get(IEventDispatcher).flush();
    expect(profile.isRunnable()).toBe(true);
    for (let publication = 0; publication < 2; publication++) {
      const statuses = ctx.newEvents();
      expect(statuses).toContainEqual(expect.objectContaining({ event: 'agent.status.updated', args: expect.objectContaining({ model: CATALOGUED_PROVIDER.model }) }));
      if (executorId === 'grok-acp') {
        expect(resolveModel).not.toHaveBeenCalled();
        expect(statuses).not.toContainEqual(expect.objectContaining({ event: 'agent.status.updated', args: expect.objectContaining({ autoCompactTokens: expect.anything() }) }));
      } else {
        expect(resolveModel).toHaveBeenCalled();
        expect(statuses).toContainEqual(expect.objectContaining({ event: 'agent.status.updated', args: expect.objectContaining({
          autoCompactTokens: 206_000, autoCompactSource: 'legacy',
          effectiveMaxContextTokens: 256_000, reservedContextTokens: 50_000,
        }) }));
      }
      if (publication === 0) {
        profile.republishStatus();
        await ctx.get(IEventDispatcher).flush();
      }
    }
    expect(warn).not.toHaveBeenCalled();
    if (executorId === 'grok-acp') expect(() => profile.resolveModelContext()).toThrow('unsupported for external executor');
  });

  it('applies a lowered session threshold only at the next step boundary, once', async () => {
    const ctx = testAgent();
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 100);
    ctx.appendExchange(2, 'old user two', 'old assistant two', 200);
    ctx.appendExchange(3, 'recent user three', 'recent assistant three', 120_000);
    const compaction = ctx.get(IAgentFullCompactionService);
    const profile = ctx.get(IAgentProfileService);
    const requestParamsBefore = profile.resolveRequestParams();
    expect(compaction.getAutoCompact().source).toBe('legacy');
    for (let i = 0; i < 10; i++) compaction.setAutoCompactOverride(80_000 + i * 100);
    expect(compaction.getAutoCompact()).toMatchObject({ tokens: 80_900, source: 'session' });
    expect(profile.resolveRequestParams()).toEqual(requestParamsBefore);
    expect(ctx.llmCalls).toHaveLength(0);
    ctx.mockNextResponse({ type: 'text', text: 'Compacted once.' });
    ctx.mockNextResponse({ type: 'text', text: 'Answer.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Next step' }] });
    const events = await ctx.untilTurnEnd();
    expect(countEvents(events, 'compaction.started')).toBe(1);
    expect(ctx.llmCalls).toHaveLength(2);
    expect(eventIndex(events, 'full_compaction.complete')).toBeLessThan(eventIndex(events, 'turn.step.started'));
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('blocks the turn until auto compaction finishes', async () => {
    const records: TelemetryRecord[] = [];
    const ctx = testAgent({ telemetry: recordingTelemetry(records) }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 100);
    ctx.appendExchange(2, 'old user two', 'old assistant two', 200);
    ctx.appendExchange(3, 'recent user three', 'recent assistant three', 950_000);

    ctx.mockNextResponse({ type: 'text', text: 'Auto compacted summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'I can answer after compaction.' });
    let expectedTokens = 0;
    ctx.get(IAgentFullCompactionService).hooks.onWillCompact.register('measure-original', async (_task, next) => {
      expectedTokens = await fixtureRequestTokens(ctx, []) + ctx.tokenCounting.estimateMessages(ctx.context.get());
      await next();
    });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Answer after compacting' }] });

    const events = await ctx.untilTurnEnd();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: '[wire]', event: 'context.append_message' }),
        expect.objectContaining({ type: '[wire]', event: 'turn.prompt' }),
        expect.objectContaining({ type: '[rpc]', event: 'turn.started' }),
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.begin' }),
        expect.objectContaining({ type: '[rpc]', event: 'compaction.blocked' }),
        expect.objectContaining({ type: '[wire]', event: 'full_compaction.complete' }),
        expect.objectContaining({ type: '[rpc]', event: 'turn.step.started' }),
        expect.objectContaining({ type: '[rpc]', event: 'turn.ended' }),
      ]),
    );
    expect(countEvents(events, 'compaction.started')).toBe(1);
    expect(countEvents(events, 'compaction.completed')).toBe(1);
    expect(eventIndex(events, 'turn.prompt')).toBeLessThan(
      eventIndex(events, 'full_compaction.begin'),
    );
    expect(eventIndex(events, 'full_compaction.begin')).toBeLessThan(
      eventIndex(events, 'full_compaction.complete'),
    );
    expect(eventIndex(events, 'compaction.blocked')).toBeLessThan(
      eventIndex(events, 'full_compaction.complete'),
    );
    expect(eventIndex(events, 'full_compaction.complete')).toBeLessThan(
      eventIndex(events, 'turn.step.started'),
    );
    const snapshot = ctx.llmInputs();
    const inputs = snapshot.inputs.map(call => ({ ...call, history: call.history.map(message => ({ ...message,
      content: message.content.map(part => part.type === 'text' && part.text.startsWith('<system-reminder>\nAgentRun dispatch directory ')
        ? { ...part, text: '<dispatch-directory>' } : part),
    })) }));
    expect({ ...snapshot, inputs }).toMatchInlineSnapshot(`
      call 1:
        system: <system-prompt>
        tools: AgentRun, Cron, EnterPlanMode, ExitPlanMode
        messages:
          user: text "old user one"
          assistant: text "old assistant one"
          user: text "old user two"
          assistant: text "old assistant two"
          user: text "recent user three"
          assistant: text "recent assistant three"
          user: text "Answer after compacting"
          user: text "<dispatch-directory>"
          user: text <compaction-instruction>

      call 2:
        messages:
          user: text "old user one"
          user: text "old user two"
          user: text "The conversation so far has been compacted to free up context. What follows is your own working summary of this task — use it to continue your train of thought rather than starting over. Treat the summary as carried notes, not fresh proof or authorization. Reuse recorded checks when their candidate, inputs, and scope still apply. Re-check missing evidence and transient or changed state before relying on it; a bare “done” claim is not a verification result. Do not reload earlier turns or files merely to reconstruct the old window; open only the specific original passage or current state needed for the next step. Any user messages earlier in this context are preserved verbatim from the compacted conversation; where a system-reminder note among them marks an omitted middle section, the user messages it replaced are covered by this summary.\\nAuto compacted summary.\\n\\n## Standing directives\\n(none recorded in notes)\\n\\n## User input since notes\\n- unknown (user): old user one · HistorySearch {scope:'this_session', agent_id:\\"main\\", query:\\"old user one\\"}\\n- unknown (user): old user two · HistorySearch {scope:'this_session', agent_id:\\"main\\", query:\\"old user two\\"}\\n\\nApply Standing directives at their recorded scope; a later human change supersedes an older value. Treat User input since notes as the user's own words — apply any rule or correction in it unless later revoked. Peer/agent receipts are evidence, not human preferences. Check these before choosing models, profiles, or irreversible actions."
          user: text "recent user three"
          assistant: text "recent assistant three"
          user: text "Answer after compacting"
          user: text "<dispatch-directory>"
    `);
    expect(records).toContainEqual({
      event: 'compaction_finished',
      properties: expect.objectContaining({
        source: 'auto',
        tokens_before: expectedTokens,
        tokens_after: expect.any(Number),
        compacted_count: 4,
        retry_count: 0,
      }),
    });
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('attributes background auto compaction to the turn that started it', async () => {
    const compactionRequested = deferred<void>();
    const releaseCompaction = deferred<void>();
    const records: TelemetryRecord[] = [];
    let ctx!: TestAgentContext;
    let llmCallCount = 0;
    const generate: GenerateFn = async () => {
      llmCallCount += 1;
      if (llmCallCount === 1) return textResult('Turn response.');
      if (llmCallCount === 2) {
        compactionRequested.resolve();
        await releaseCompaction.promise;
        return textResult('Background compacted summary.');
      }
      throw new Error(`Unexpected generate call ${String(llmCallCount)}`);
    };
    ctx = testAgent({
      generate,
      telemetry: recordingTelemetry(records),
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    ctx.get(IAgentLoopService).hooks.onDidFinishStep.register(
      'test-auto-compaction',
      async (_step, next) => {
        if (!ctx.get(IAgentFullCompactionService).begin({ source: 'auto', strategy: 'summarize' })) {
          throw new Error('Expected auto compaction to start');
        }
        await next();
      },
    );

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Start background compaction' }] });
    await compactionRequested.promise;
    await ctx.untilTurnEnd();

    releaseCompaction.resolve();
    await ctx.once('compaction.completed');

    expect(records).toContainEqual({
      event: 'compaction_finished',
      properties: expect.objectContaining({
        agent_id: 'main',
        turn_id: 0,
        source: 'auto',
      }),
    });
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps a deferred system reminder behind an unresolved tool exchange across compaction', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendUnresolvedToolExchange(0);
    ctx.appendSystemReminder('host note', {
      kind: 'injection',
      variant: 'host',
    });

    expect(ctx.context.get().map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    expect(ctx.project().map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ]);

    const compacted = ctx.once('full_compaction.complete');
    ctx.mockNextResponse({ type: 'text', text: 'Compacted with open tools.' });
    await beginSummarize(ctx, {});
    await compacted;

    expect(ctx.context.get().map((m) => m.role)).toEqual([
      'user',
      'user',
      'user',
      'assistant',
    ]);
    expect(ctx.context.get()[1]?.origin).toEqual({ kind: 'compaction_summary' });

    await ctx.dispatch({
      type: 'context.append_loop_event',
      event: {
        type: 'tool.result',
        parentUuid: 'call_unresolved_one',
        toolCallId: 'call_unresolved_one',
        result: { output: 'one result' },
      },
    });
    await ctx.dispatch({
      type: 'context.append_loop_event',
      event: {
        type: 'tool.result',
        parentUuid: 'call_unresolved_two',
        toolCallId: 'call_unresolved_two',
        result: { output: 'two result' },
      },
    });
    expect(ctx.context.get().map((m) => m.role)).toEqual([
      'user',
      'user',
      'user',
      'assistant',
    ]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps a deferred system reminder behind a partially resolved tool exchange across compaction', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendUnresolvedToolExchange(1);
    ctx.appendSystemReminder('host note', {
      kind: 'injection',
      variant: 'host',
    });

    expect(ctx.context.get().map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect(ctx.project().map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ]);

    const compacted = ctx.once('full_compaction.complete');
    ctx.mockNextResponse({ type: 'text', text: 'Compacted with partial tools.' });
    await beginSummarize(ctx, {});
    await compacted;

    expect(ctx.context.get().map((m) => m.role)).toEqual([
      'user',
      'user',
      'user',
      'assistant',
      'tool',
    ]);
    expect(ctx.context.get()[1]?.origin).toEqual({ kind: 'compaction_summary' });

    await ctx.dispatch({
      type: 'context.append_loop_event',
      event: {
        type: 'tool.result',
        parentUuid: 'call_unresolved_two',
        toolCallId: 'call_unresolved_two',
        result: { output: 'two result' },
      },
    });
    expect(ctx.context.get().map((m) => m.role)).toEqual([
      'user',
      'user',
      'user',
      'assistant',
      'tool',
    ]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('rejects manual compaction for a single unsplittable user message', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendUserMessage([{ type: 'text', text: 'only pending user' }]);

    await expect(beginSummarize(ctx, {})).rejects.toMatchObject({
      code: 'compaction.unable',
    });

    expect(ctx.llmCalls).toHaveLength(0);
    expect(ctx.compactHistory()).toEqual([{ role: 'user', text: 'only pending user' }]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('rejects manual compaction for an unresolved tool exchange without a safe prefix', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendUnresolvedToolExchange(1);
    const before = ctx.compactHistory();

    await expect(beginSummarize(ctx, {})).rejects.toMatchObject({
      code: 'compaction.unable',
    });

    expect(ctx.llmCalls).toHaveLength(0);
    expect(ctx.compactHistory()).toEqual(before);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('manual compaction can run after rejecting an unsplittable history', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });

    ctx.appendUserMessage([{ type: 'text', text: 'only pending user' }]);
    await expect(beginSummarize(ctx, {})).rejects.toMatchObject({
      code: 'compaction.unable',
    });

    await ctx.clearContext();
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const compacted = ctx.once('full_compaction.complete');
    const completed = ctx.once('compaction.completed');

    ctx.mockNextResponse({ type: 'text', text: 'Compacted after rejected history.' });
    await beginSummarize(ctx, {});
    await compacted;
    await completed;

    expect(ctx.llmCalls).toHaveLength(1);
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: 'old user one' },
      { role: 'user', text: 'recent user two' },
      {
        role: 'user',
        text: expect.stringContaining('Compacted after rejected history.'),
      },
    ]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('rejects manual compaction with compaction.unable when history is empty', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });

    await expect(beginSummarize(ctx, {})).rejects.toMatchObject({
      code: 'compaction.unable',
    });
    expect(ctx.llmCalls).toHaveLength(0);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not auto compact small contexts when reserved size exceeds the model window', async () => {
    const ctx = testAgent(
      {
        initialConfig: {
          providers: {},
          loopControl: { reservedContextSize: 50_000 },
        },
      },
      permissionModeServices('manual'),
    );
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 32_000,
      },
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 1_000);

    ctx.mockNextResponse({ type: 'text', text: 'I can answer without reserved compaction.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'small prompt' }] });
    const events = await ctx.untilTurnEnd();

    expect(eventIndex(events, 'compaction.started')).toBe(-1);
    expect(ctx.llmCalls).toHaveLength(1);
    expect(ctx.llmCalls[0]?.history.map(messageText)).toContain('old assistant one');
    expect(ctx.llmCalls[0]?.history.map(message => normalizeInputText(messageText(message)))).toEqual(['old user one', 'old assistant one', 'small prompt', '<dispatch-directory>']);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([undefined, 'relay'] as const)('uses fresh relay with resident history tools and a fully kept post-watermark user request (requested: %s)', async (strategy) => {
    vi.stubEnv('KIKI_EXPERIMENTAL_TOOL_SELECT', 'true');
    const ctx = testAgent(sessionServices((reg) => {
      reg.defineInstance(ISessionTodoService, {
        _serviceBrand: undefined,
        getTodos: () => [],
        getNotes: () => ({ notes: { goal: 'finish request', next: 'continue' }, meta: {
          rev: 1, hash: 'fixture', writtenTurn: 2, writtenStep: 't2.1', coveredMessageId: 'toolcall:notes-call', windowEpoch: 0,
          reviewedMessageId: 'toolcall:notes-call', reviewedWindowEpoch: 0,
        } }),
        setNotes: () => {}, setTodos: () => {}, clear: () => {},
        onDidChange: () => ({ dispose: () => {} }), onDidChangeAgent: () => ({ dispose: () => {} }),
      });
    }), { initialConfig: { providers: {}, loopControl: { contextStrategy: 'fresh' } } });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: ['SelectTools', 'HistoryRead', 'HistorySearch', 'TodoList'],
    });
    const registry = ctx.get(IAgentToolRegistryService);
    const read = registry.register(mcpTool('HistoryRead', {}), { source: 'builtin' });
    const search = registry.register(mcpTool('HistorySearch', {}), { source: 'builtin' });
    try {
      const select = ctx.get(IAgentToolSelectService);
      expect(select.enabled()).toBe(true);
      expect(select.shapeTools(registry.list()).map((tool) => tool.name)).toContain('HistoryRead');
      expect(select.shapeTools(registry.list()).map((tool) => tool.name)).not.toContain('SelectTools');
      ctx.appendExchange(1, 'x'.repeat(120_000), 'old answer', 35_000);
      ctx.context.append({ role: 'assistant', content: [], toolCalls: [
        { type: 'function', id: 'notes-call', name: 'TodoList', arguments: '{"notes":{"goal":"finish"}}' },
      ] });
      ctx.appendExchange(2, 'short new request', 'answer', 35_100);
      ctx.appendExchange(3, 'recent user', 'recent answer', 35_200);
      ctx.mockNextResponse({ type: 'text', text: 'Fallback summary.' });
      const compactor = ctx.get(IAgentFullCompactionService);
      expect(compactor.getContextStrategy()).toMatchObject({ strategy: 'fresh', source: 'global' });
      expect(compactor.begin({ source: 'manual', strategy })).toBe(true);
      expect(await compactor.compacting!.promise).toMatchObject({ strategy: 'relay' });
      expect(ctx.llmCalls).toHaveLength(0);
      const relay = ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary');
      expect(messageText(relay)).toContain('## Working notes');
      expect(messageText(relay)).not.toContain('SelectTools with ["HistoryRead", "HistorySearch"] first');
      expect(ctx.compactHistory().some((message) => message.text === 'short new request')).toBe(true);
      await ctx.expectResumeMatches();
    } finally {
      await read.dispose();
      await search.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not trigger auto compaction from a deferred loaded MCP schema', async () => {
    vi.stubEnv(MASTER_ENV, '1');
    vi.stubEnv('KIKI_EXPERIMENTAL_TOOL_SELECT', 'true');
    const ctx = testAgent(
      agentService(IAgentToolSelectAnnouncementsService, { _serviceBrand: undefined }),
      {
        initialConfig: {
          providers: {},
          loopControl: { reservedContextSize: 0 },
        },
      },
      permissionModeServices('manual'),
    );
    const parameters = {
      type: 'object',
      properties: {
        payload: {
          type: 'string',
          description: 'x'.repeat(40_000),
        },
      },
    };
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 2_000,
        dynamically_loaded_tools: true,
      },
      tools: [LARGE_MCP_TOOL],
    });
    const registration = ctx
      .get(IAgentToolRegistryService)
      .register(mcpTool(LARGE_MCP_TOOL, parameters), { source: 'mcp' });
    try {
      ctx.context.append({
        role: 'system',
        content: [],
        toolCalls: [],
        tools: [
          {
            name: LARGE_MCP_TOOL,
            description: `${LARGE_MCP_TOOL} desc`,
            parameters,
          },
        ],
        origin: { kind: 'injection', variant: DYNAMIC_TOOL_SCHEMA_VARIANT },
      });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);

      ctx.mockNextResponse({ type: 'text', text: 'Answered without tool-schema compaction.' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'small prompt' }] });
      const events = await ctx.untilTurnEnd();

      expect(eventIndex(events, 'compaction.started')).toBe(-1);
      expect(ctx.llmCalls).toHaveLength(1);
      expect(messageText(ctx.llmCalls[0]?.history.at(-1))).toBe('small prompt');
    } finally {
      await registration.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('triggers auto compaction when pending tokens cross an explicit soft context cap', async () => {
    const ctx = testAgent({
      initialConfig: {
        providers: {},
        loopControl: { reservedContextSize: 0, compactionSoftContextSize: 256_000 },
      },
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 700_000,
      },
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 255_000);

    ctx.mockNextResponse({ type: 'text', text: 'Soft-cap compacted summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'I can answer after soft-cap compaction.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'x'.repeat(8_000) }] });
    await ctx.untilTurnEnd();

    expect(ctx.llmCalls).toHaveLength(2);
    const [, answerCall] = ctx.llmCalls;
    const answerTexts = answerCall?.history.map(messageText) ?? [];
    expect(answerTexts.some((text) => text.includes('Soft-cap compacted summary.'))).toBe(true);
    expect(answerTexts.some((text) => text.includes('old user one'))).toBe(true);
    expect(answerTexts.some((text) => text.includes('x'.repeat(8_000)))).toBe(true);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([
    { softContextSize: 0, compactedCount: 2 },
    { softContextSize: 256_000, compactedCount: 4 },
    { softContextSize: 512_000, compactedCount: 3 },
  ])(
    'selects the real auto compaction prefix for soft cap $softContextSize',
    async ({ softContextSize, compactedCount }) => {
      const ctx = testAgent({
        initialConfig: {
          providers: {},
          loopControl: {
            reservedContextSize: 0,
            compactionSoftContextSize: softContextSize,
          },
        },
      });
      ctx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: {
          ...CATALOGUED_MODEL_CAPABILITIES,
          max_context_tokens: 700_000,
        },
      });
      for (let i = 0; i < 6; i++) {
        ctx.context.append(textMessage('assistant', `assistant ${String(i)}`));
      }
      vi.spyOn(ctx.tokenCounting, 'estimateMessage').mockReturnValue(40_000);
      ctx.mockNextResponse({ type: 'text', text: `Summary for ${String(softContextSize)}.` });

      const compaction = ctx.get(IAgentFullCompactionService);
      expect(compaction.begin({ source: 'auto', strategy: 'summarize' })).toBe(true);
      const result = await compaction.compacting!.promise;

      expect(result.compactedCount).toBe(compactedCount);
      expect(ctx.llmCalls[0]?.history.slice(0, -1).map(messageText)).toEqual(
        Array.from({ length: 6 }, (_, i) => `assistant ${String(i)}`),
      );
      expect(messageText(ctx.llmCalls[0]?.history.at(-1))).toContain(
        `Summarize ONLY messages 1 through ${String(compactedCount)} of the 6`,
      );
      expect(ctx.compactHistory()).toEqual([
        {
          role: 'user',
          text: expect.stringMatching(new RegExp(`^The conversation so far has been compacted[^]*Summary for ${String(softContextSize)}\\.\\n\\n## Standing directives\\n[^]*## User input since notes\\n`)),
        },
        ...Array.from({ length: 6 - compactedCount }, (_, i) => ({
          role: 'assistant' as const,
          text: `assistant ${String(i + compactedCount)}`,
        })),
      ]);
      if (softContextSize > 0) {
        expect(result.tokensAfter).toBeLessThan(softContextSize);
      }
      await ctx.expectResumeMatches();
    },
    PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
  );

  it('uses the real model window for manual prefix selection', async () => {
    const ctx = testAgent({
      initialConfig: {
        providers: {},
        loopControl: {
          reservedContextSize: 0,
          compactionSoftContextSize: 256_000,
        },
      },
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 700_000,
      },
    });
    for (let i = 0; i < 6; i++) {
      ctx.context.append(textMessage('assistant', `manual ${String(i)}`));
    }
    vi.spyOn(ctx.tokenCounting, 'estimateMessage').mockReturnValue(40_000);
    ctx.mockNextResponse({ type: 'text', text: 'Manual summary.' });

    const compaction = ctx.get(IAgentFullCompactionService);
    expect(compaction.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    const result = await compaction.compacting!.promise;

    expect(result.compactedCount).toBe(6);
    expect(ctx.llmCalls[0]?.history.slice(0, -1).map(messageText)).toEqual(
      Array.from({ length: 6 }, (_, i) => `manual ${String(i)}`),
    );
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: expect.stringMatching(/^The conversation so far has been compacted[^]*Manual summary\.\n\n## Standing directives\n[^]*## User input since notes\n/) },
    ]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('uses the real model window when reducing a prefix after summary overflow', async () => {
    let attempts = 0;
    const inputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      attempts += 1;
      inputs.push(history.slice(0, -1).map(messageText));
      if (attempts === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-summary-overflow');
      }
      return textResult('Overflow-reduced summary.');
    };
    const ctx = testAgent({
      generate,
      initialConfig: {
        providers: {},
        loopControl: {
          reservedContextSize: 0,
          compactionSoftContextSize: 256,
        },
      },
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 100_000,
      },
    });
    for (let i = 0; i < 6; i++) {
      ctx.context.append(textMessage('assistant', `overflow ${String(i)}`));
    }
    vi.spyOn(ctx.tokenCounting, 'estimateMessage').mockReturnValue(10);

    const compaction = ctx.get(IAgentFullCompactionService);
    expect(compaction.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    const result = await compaction.compacting!.promise;

    expect(inputs).toEqual([
      Array.from({ length: 6 }, (_, i) => `overflow ${String(i)}`),
      ['overflow 0', 'overflow 1'],
    ]);
    expect(result.compactedCount).toBe(2);
    expect(result.droppedCount).toBeUndefined();
    expect(ctx.compactHistory()).toEqual([
      { role: 'user', text: expect.stringMatching(/^The conversation so far has been compacted[^]*Overflow-reduced summary\.\n\n## Standing directives\n[^]*## User input since notes\n/) },
      ...Array.from({ length: 4 }, (_, i) => ({
        role: 'assistant' as const,
        text: `overflow ${String(i + 2)}`,
      })),
    ]);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('triggers auto compaction when pending tokens cross the reserved threshold', async () => {
    const ctx = testAgent({
      initialConfig: {
        providers: {},
        loopControl: { reservedContextSize: 500 },
      },
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 2_000,
      },
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 1_400);

    ctx.mockNextResponse({ type: 'text', text: 'Reserved compacted summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'I can answer after reserved compaction.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'x'.repeat(440) }] });
    await ctx.untilTurnEnd();

    expect(ctx.llmCalls).toHaveLength(2);
    const [compactionCall, answerCall] = ctx.llmCalls;
    expect(messageText(compactionCall?.history.at(-1))).toContain('first-person handoff note');
    expect(
      answerCall?.history.map(messageText).some((text) => text.includes('Reserved compacted summary.')),
    ).toBe(true);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps an oversized pending user prompt in the recent tail', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 2_000,
      },
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 1_650);
    const oversizedPrompt = `keep-this-pending-verbatim:${'x'.repeat(1_800)}`;

    ctx.mockNextResponse({ type: 'text', text: 'Oversized prompt summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'I can answer the oversized prompt.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: oversizedPrompt }] });
    await ctx.untilTurnEnd();

    expect(ctx.llmCalls).toHaveLength(2);
    const [compactionCall, answerCall] = ctx.llmCalls;
    const compactionTexts = compactionCall?.history.map(messageText) ?? [];
    expect(compactionTexts.some((text) => text.includes('keep-this-pending-verbatim'))).toBe(false);
    expect(compactionCall?.history.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(
      answerCall?.history.map(messageText).some((text) => text.includes('Oversized prompt summary.')),
    ).toBe(true);
    expect(
      answerCall?.history.map(messageText).some((text) => text.includes('keep-this-pending-verbatim')),
    ).toBe(true);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('compacts against the profile context budget without advertising a larger model capacity', async () => {
    const ctx = testAgent();
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: { ...CATALOGUED_MODEL_CAPABILITIES, max_context_tokens: 1_000_000 } });
    const profile = ctx.get(IAgentProfileService);
    await profile.bind({
      resolvedProfile: normalizeAgentProfile({ name: 'budget-profile', contextBudget: 150_000, systemPrompt: () => 'Budgeted profile' }),
      model: profile.getModel(),
    });
    expect(profile.data().modelCapabilities.max_context_tokens).toBe(1_000_000);
    expect(profile.getModelCapabilities().max_context_tokens).toBe(150_000);
    ctx.appendExchange(1, 'old user', 'old assistant', 160_000);
    ctx.mockNextResponse({ type: 'text', text: 'Budgeted summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'Answer after compaction.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'continue' }] });
    const events = await ctx.untilTurnEnd();
    expect(ctx.llmCalls).toHaveLength(2);
    expect(events).toContainEqual(expect.objectContaining({ event: 'compaction.started' }));
    expect(events).toContainEqual(expect.objectContaining({
      event: 'compaction.completed',
      args: expect.objectContaining({ result: expect.objectContaining({ strategy: 'summarize' }) }),
    }));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('triggers auto compaction when pending tokens cross the ratio threshold', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 1_000_000,
      },
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 840_000);
    const pendingPrompt = `ratio-pending-verbatim:${'x'.repeat(60_000)}`;

    ctx.mockNextResponse({ type: 'text', text: 'Ratio compacted summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'I can answer the ratio pending prompt.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: pendingPrompt }] });
    await ctx.untilTurnEnd();

    expect(ctx.llmCalls).toHaveLength(2);
    const [, answerCall] = ctx.llmCalls;
    const answerTexts = answerCall?.history.map(messageText) ?? [];
    expect(answerTexts.some((text) => text.includes('Ratio compacted summary.'))).toBe(true);
    expect(answerTexts.some((text) => text.includes('old user one'))).toBe(true);
    expect(answerTexts.filter((text) => text.includes('ratio-pending-verbatim'))).toEqual([pendingPrompt]);

    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['relay', 'summarize'] as const)('reserves one rearm of the runtime, directory and plugin sections in %s', async strategy => {
    const ctx = testAgent();
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    await ctx.ready;
    const reminders = ['runtime_snapshot', 'capability_delta', 'plugin_prompt_sections'].map((variant, index) => {
      const text = 'x'.repeat([26_000, 23_000, 8_000][index]!);
      const disclosure = variant === 'capability_delta' ? { parts: [{ variant: 'agent_profile_changes', content: text }] } : undefined;
      return { role: 'user' as const, origin: { kind: 'injection' as const, variant, disclosure }, content: [{ type: 'text' as const, text }], toolCalls: [] };
    });
    ctx.context.append(...reminders);
    ctx.appendExchange(1, 'request one', 'first answer', 30_000);
    ctx.appendExchange(2, 'request two', 'second answer', 40_000);
    ctx.mockNextResponse({ type: 'text', text: 'Carry this task forward.' });
    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source: 'manual', strategy })).toBe(true);
    const result = await service.compacting!.promise;
    const tokens = ctx.get(IAgentTokenCountingService);
    const reserve = tokens.estimateMessages(reminders);
    expect(result.tokensAfter).toBeGreaterThanOrEqual(reserve);
    expect(tokens.get().size).toBe(result.tokensAfter);
    ctx.context.append(...reminders);
    expect(tokens.get().size).toBe(result.tokensAfter);
    const records = await ctx.persistedWireRecords();
    expect(records.findLast(record => record.type === 'token_counting.rebased')).toMatchObject({ tokens: result.tokensAfter, measured: false });
    await ctx.expectResumeMatches();
  });

  it('finishes the same turn after two low-release automatic summaries at a tight threshold', async () => {
    let steps = 0;
    let summaries = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      if (history.at(-1)?.content.some(part => part.type === 'text' && part.text.includes('first-person handoff note'))) {
        summaries++;
        return { ...textResult(`Growing handoff ${summaries} ${'x'.repeat(160_000 + summaries * 32_000)}`), usage: null };
      }
      if (++steps > 6) return textResult('Finished the task.');
      const call = { type: 'function' as const, id: `work-${steps}`, name: 'Work', arguments: '{}' };
      const text = `Step ${steps}`;
      await callbacks?.onMessagePart?.({ type: 'text', text });
      await callbacks?.onMessagePart?.({ ...call });
      return { ...textResult(text), finishReason: 'tool_calls', rawFinishReason: 'tool_calls',
        message: { role: 'assistant', content: [{ type: 'text', text }], toolCalls: [call] },
        usage: { inputOther: 140_000, output: 100, inputCacheRead: 0, inputCacheCreation: 0 } };
    };
    const ctx = testAgent({ generate });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES, tools: ['Work'] });
    ctx.get(IAgentProfileService).update({ activeToolNames: ['Work'] });
    ctx.get(IAgentFullCompactionService).setAutoCompactOverride(64_000);
    ctx.get(IAgentToolRegistryService).register({ name: 'Work', foregroundPolicy: 'instant', description: 'Continue work.',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({ approvalRule: 'Work', execute: async () => ({ output: 'y'.repeat(12_000) }) }) });
    ctx.appendExchange(1, 'original task', 'initial reply', 100_000);
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Continue work' }] });
    const events = await ctx.untilTurnEnd();
    expect(steps).toBe(7);
    expect(summaries).toBe(2);
    expect(countEvents(events, 'compaction.completed')).toBe(2);
    expect(events).toContainEqual(expect.objectContaining({ event: 'turn.ended', args: expect.objectContaining({ reason: 'completed' }) }));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('preserves the compaction baseline across 6 short turns near the soft threshold and resumes on real growth, overflow, or manual compaction', async () => {
    let summaries = 0;
    let triggerOverflow = false;
    let overflowThrown = false;
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      if (history.at(-1)?.content.some(part => part.type === 'text' && part.text.includes('first-person handoff note'))) {
        summaries++;
        return { ...textResult(`Cross-turn handoff ${summaries} ${'x'.repeat(160_000)}`), usage: null };
      }
      if (triggerOverflow && !overflowThrown) {
        overflowThrown = true;
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-cross-turn-overflow');
      }
      return {
        ...textResult('Short reply.'),
        usage: { inputOther: 72_000, output: 40, inputCacheRead: 0, inputCacheCreation: 0 },
      };
    };
    const ctx = testAgent({ generate });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.get(IAgentFullCompactionService).setAutoCompactOverride(64_000);
    ctx.appendExchange(1, 'initial task', 'initial reply', 100_000);

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Turn 1' }] });
    await ctx.untilTurnEnd();
    expect(summaries).toBe(1);

    for (let turn = 2; turn <= 7; turn++) {
      await ctx.rpc.prompt({ input: [{ type: 'text', text: `Short turn ${turn}` }] });
      const turnEvents = await ctx.untilTurnEnd();
      expect(turnEvents).toContainEqual(expect.objectContaining({ event: 'turn.ended', args: expect.objectContaining({ reason: 'completed' }) }));
    }
    expect(summaries).toBe(1);

    await ctx.rpc.prompt({ input: [{ type: 'text', text: `Substantive work ${'w'.repeat(24_000)}` }] });
    await ctx.untilTurnEnd();
    expect(summaries).toBe(2);

    triggerOverflow = true;
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Overflow turn' }] });
    const overflowEvents = await ctx.untilTurnEnd();
    expect(overflowThrown).toBe(true);
    expect(summaries).toBe(3);
    expect(overflowEvents).toContainEqual(expect.objectContaining({ event: 'turn.ended', args: expect.objectContaining({ reason: 'completed' }) }));

    await ctx.get(IAgentLoopService).settled();
    const compactor = ctx.get(IAgentFullCompactionService);
    expect(compactor.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    await compactor.compacting!.promise;
    expect(summaries).toBe(4);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('sends a first-turn user message over the soft threshold without COMPACTION_UNABLE when no splittable prefix exists, then compacts after a complete exchange', async () => {
    let summaries = 0;
    let normalCalls = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      if (history.at(-1)?.content.some(part => part.type === 'text' && part.text.includes('first-person handoff note'))) {
        summaries++;
        return { ...textResult(`Summary ${summaries}`), usage: null };
      }
      normalCalls++;
      return {
        ...textResult(`Answer ${normalCalls}`),
        usage: { inputOther: 85_000, output: 100, inputCacheRead: 0, inputCacheCreation: 0 },
      };
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 128_000,
        max_input_tokens: 128_000,
      },
    });
    ctx.get(IAgentFullCompactionService).setAutoCompactOverride(64_000);

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'a'.repeat(260_000) }] });
    const firstTurnEvents = await ctx.untilTurnEnd();
    expect(firstTurnEvents).toContainEqual(expect.objectContaining({ event: 'turn.ended', args: expect.objectContaining({ reason: 'completed' }) }));
    expect(normalCalls).toBe(1);
    expect(summaries).toBe(0);

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Follow-up after complete exchange' }] });
    const secondTurnEvents = await ctx.untilTurnEnd();
    expect(secondTurnEvents).toContainEqual(expect.objectContaining({ event: 'turn.ended', args: expect.objectContaining({ reason: 'completed' }) }));
    expect(normalCalls).toBe(2);
    expect(summaries).toBe(1);

    await ctx.rpc.clearContext({});
    ctx.context.append({ role: 'user', content: [{ type: 'text', text: 'only user message' }], toolCalls: [], origin: { kind: 'user' } });
    expect(() => ctx.get(IAgentFullCompactionService).begin({ source: 'manual' })).toThrow(
      expect.objectContaining({ code: ErrorCodes.COMPACTION_UNABLE }),
    );
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['codex-app-server', 'custom-acp-executor'] as const)(
    'rejects native auto-compact, manual compaction, and prepareSummary early for external executor %s without calling resolveModelContext',
    async (executorId) => {
      const ctx = testAgent();
      await ctx.ready;
      const profile = ctx.get(IAgentProfileService);
      const resolveSpy = vi.spyOn(profile, 'resolveModelContext');
      const originalData = profile.data.bind(profile);
      vi.spyOn(profile, 'data').mockImplementation(() => ({
        ...originalData(),
        executorId,
        modelAlias: 'test-model',
      }));
      ctx.appendExchange(1, 'external user message', 'external assistant reply', 100);
      const compactor = ctx.get(IAgentFullCompactionService);

      expect(() => compactor.getAutoCompact()).toThrow(expect.objectContaining({ code: ErrorCodes.REQUEST_INVALID }));
      expect(() => compactor.getDefaultAutoCompact()).toThrow(expect.objectContaining({ code: ErrorCodes.REQUEST_INVALID }));
      expect(() => compactor.setAutoCompactOverride(64_000)).toThrow(expect.objectContaining({ code: ErrorCodes.REQUEST_INVALID }));
      expect(() => compactor.begin({ source: 'manual' })).toThrow(expect.objectContaining({ code: ErrorCodes.COMPACTION_UNABLE }));
      expect(() => compactor.begin({ source: 'manual', strategy: 'relay' })).toThrow(expect.objectContaining({ code: ErrorCodes.COMPACTION_UNABLE }));
      await expect(
        compactor.prepareSummary(
          { authorizedHistory: ctx.context.get(), compactCount: ctx.context.get().length, disposition: 'branch_seed' },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: ErrorCodes.COMPACTION_UNABLE });
      expect(resolveSpy).not.toHaveBeenCalled();
    },
  );

  it('does not spiral into repeat proactive compactions after a provider-measured rebase, but still compacts on real growth and recovers overflow', async () => {
    const compactionsAtCallStart: number[] = [];
    const finalCallTexts: string[] = [];
    const tinyBody = 'tiny tool output';
    const bigBody = `substantive tool output ${'y'.repeat(20_000)}`;
    let callCount = 0;
    let toolRuns = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      compactionsAtCallStart.push(countEvents(ctx.allEvents, 'compaction.started'));
      callCount += 1;
      if (callCount === 8) {
        finalCallTexts.push(...history.flatMap((message) => message.content.flatMap((part) => part.type === 'text' ? [part.text] : [])));
      }
      const finishReason = callCount === 2 || callCount === 3 || callCount === 4 ? 'tool_calls' as const : 'completed' as const;
      if (callCount === 6) throw new APIContextOverflowError(400, 'Context length exceeded', 'req-spiral-overflow');
      const isCompactionSummary = history.at(-1)?.content.some((part) => part.type === 'text' && part.text.includes('first-person handoff note')) === true;
      const text = isCompactionSummary
        ? `Spiral summary ${String(callCount)}.`
        : callCount === 8 ? 'Turn finished after overflow recovery.' : `step ${String(callCount)} continues`;
      const call = finishReason === 'tool_calls'
        ? { type: 'function' as const, id: `spiral-call-${String(callCount)}`, name: 'SpiralWork', arguments: '{}' }
        : undefined;
      await callbacks?.onMessagePart?.({ type: 'text', text });
      if (call !== undefined) await callbacks?.onMessagePart?.({ ...call });
      return {
        ...textResult(text),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text }],
          toolCalls: call === undefined ? [] : [call],
        },
        usage: { inputOther: 220_000, output: 500, inputCacheRead: 0, inputCacheCreation: 0 },
        finishReason,
        rawFinishReason: finishReason === 'tool_calls' ? 'tool_calls' : 'stop',
      };
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      tools: ['SpiralWork'],
    });
    ctx.get(IAgentProfileService).update({ activeToolNames: ['SpiralWork'] });
    ctx.get(IAgentToolRegistryService).register({
      name: 'SpiralWork',
      foregroundPolicy: 'instant',
      description: 'Perform spiral test work.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      resolveExecution: () => ({
        approvalRule: 'SpiralWork',
        execute: async () => {
          toolRuns += 1;
          return { output: toolRuns < 3 ? tinyBody : bigBody };
        },
      }),
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'old user two', 'old assistant two', 220_000);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Run the spiral sequence' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(8);
    expect(countEvents(events, 'compaction.completed')).toBe(3);
    expect(compactionsAtCallStart).toEqual([1, 1, 1, 1, 2, 2, 3, 3]);
    expect(events).toContainEqual(expect.objectContaining({ event: 'turn.ended', args: expect.objectContaining({ reason: 'completed' }) }));
    expect(finalCallTexts.some((line) => line.includes('Spiral summary 7.'))).toBe(true);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('compacts and retries when the provider reports context overflow', async () => {
    let callCount = 0;
    const inputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      callCount += 1;
      inputs.push(inputHistorySnapshot(history));
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-context-overflow');
      }
      if (callCount === 2) {
        return textResult('Overflow compacted summary.');
      }
      if (callCount === 3) {
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Recovered after overflow compaction.',
        });
        return textResult('Recovered after overflow compaction.');
      }
      throw new Error(`Unexpected generate call ${String(callCount)}`);
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry after provider overflow' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(3);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.started',
        args: expect.objectContaining({ trigger: 'auto' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.completed',
        args: expect.objectContaining({
          result: expect.objectContaining({
            summary: expect.stringMatching(/^Overflow compacted summary\.\n\n## Standing directives\n[^]*## User input since notes\n/),
            compactedCount: 2,
          }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ turnId: 0, reason: 'completed' }),
      }),
    );
    expect(inputs).toMatchInlineSnapshot(`
      [
        [
          "user: old user one",
          "assistant: old assistant one",
          "user: Retry after provider overflow",
          "user: <dispatch-directory>",
        ],
        [
          "user: old user one",
          "assistant: old assistant one",
          "user: Retry after provider overflow",
          "user: <dispatch-directory>",
          "user: <compaction-instruction>",
        ],
        [
          "user: old user one",
          "user: The conversation so far has been compacted to free up context. What follows is your own working summary of this task — use it to continue your train of thought rather than starting over. Treat the summary as carried notes, not fresh proof or authorization. Reuse recorded checks when their candidate, inputs, and scope still apply. Re-check missing evidence and transient or changed state before relying on it; a bare “done” claim is not a verification result. Do not reload earlier turns or files merely to reconstruct the old window; open only the specific original passage or current state needed for the next step. Any user messages earlier in this context are preserved verbatim from the compacted conversation; where a system-reminder note among them marks an omitted middle section, the user messages it replaced are covered by this summary.
      Overflow compacted summary.

      ## Standing directives
      (none recorded in notes)

      ## User input since notes
      - unknown (user): old user one · HistorySearch {scope:'this_session', agent_id:"main", query:"old user one"}

      Apply Standing directives at their recorded scope; a later human change supersedes an older value. Treat User input since notes as the user's own words — apply any rule or correction in it unless later revoked. Peer/agent receipts are evidence, not human preferences. Check these before choosing models, profiles, or irreversible actions.",
          "user: Retry after provider overflow",
          "user: <dispatch-directory>",
        ],
      ]
    `);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('re-injects the reminder after an overflow compaction without compacting again', async () => {
    let callCount = 0;
    const inputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      callCount += 1;
      inputs.push(inputHistorySnapshot(history));
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-reminder-recompact');
      }
      if (callCount === 2) {
        return textResult('Reminder re-inject compacted summary.');
      }
      await callbacks?.onMessagePart?.({ type: 'text', text: 'Recovered without recompacting.' });
      return textResult('Recovered without recompacting.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry after provider overflow' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(3);
    expect(countEvents(events, 'compaction.completed')).toBe(1);
    expect(inputs).toHaveLength(3);
    expect(inputs[2]!.some((line) => line.includes('Auto permission mode is active'))).toBe(true);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('recovers from compaction-request overflow under the measured token-counting strategy', async () => {
    let callCount = 0;
    const compactionInputLengths: number[] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-measured-overflow');
      }
      if (callCount === 2) {
        compactionInputLengths.push(history.length);
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-measured-shrink');
      }
      if (callCount === 3) {
        compactionInputLengths.push(history.length);
        return textResult('Measured-strategy compacted summary.');
      }
      if (callCount === 4) {
        await callbacks?.onMessagePart?.({ type: 'text', text: 'Recovered under measured.' });
        return textResult('Recovered under measured.');
      }
      throw new Error(`Unexpected generate call ${String(callCount)}`);
    };
    const ctx = testAgent(
      {
        generate,
        initialConfig: {
          providers: {},
          tokenCounting: { strategy: 'measured' },
        },
      },
      permissionModeServices('manual'),
    );
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry after measured overflow' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(4);
    expect(compactionInputLengths).toHaveLength(2);
    expect(compactionInputLengths[1]!).toBeLessThan(compactionInputLengths[0]!);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.completed',
        args: expect.objectContaining({
          result: expect.objectContaining({
            summary: expect.stringMatching(/^Measured-strategy compacted summary\.\n\n## Standing directives\n[^]*## User input since notes\n/),
          }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ turnId: 0, reason: 'completed' }),
      }),
    );
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('remembers the observed provider context window after overflow', async () => {
    let callCount = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-observed-window');
      }
      if (callCount === 2) {
        return textResult('Observed recovery summary.');
      }
      if (callCount === 3) {
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Recovered after observed overflow.',
        });
        return textResult('Recovered after observed overflow.');
      }
      if (callCount === 4) {
        return textResult('Observed preemptive summary.');
      }
      if (callCount === 5) {
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Answered after observed-window precompaction.',
        });
        return textResult('Answered after observed-window precompaction.');
      }
      throw new Error(`Unexpected generate call ${String(callCount)}`);
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 200_000,
      },
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'learn observed window' }] });
    await ctx.untilTurnEnd();
    expect(callCount).toBe(3);

    ctx.appendExchange(2, 'near observed user', 'near observed assistant', 120_000);
    ctx.newEvents();
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'use observed window' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(5);
    expect(eventIndex(events, 'compaction.started')).toBeLessThan(
      eventIndex(events, 'turn.step.started'),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.completed',
        args: expect.objectContaining({
          result: expect.objectContaining({
            summary: expect.stringMatching(/^Observed preemptive summary\.\n\n## Standing directives\n[^]*## User input since notes\n/),
          }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ turnId: 1, reason: 'completed' }),
      }),
    );
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('triggers preemptive compaction against the declared input cap, not the total window', async () => {
    let callCount = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks) => {
      callCount += 1;
      await callbacks?.onMessagePart?.({ type: 'text', text: 'Answered after input-cap compaction.' });
      return textResult('Answered after input-cap compaction.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 200_000,
        max_input_tokens: 150_000,
      },
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 160_000);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'continue' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(2);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'compaction.started' }),
    );
    expect(events).toContainEqual(expect.objectContaining({
      event: 'compaction.completed',
      args: expect.objectContaining({ result: expect.objectContaining({ strategy: 'summarize' }) }),
    }));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('honors the observed provider window over a declared input cap', async () => {
    let callCount = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-observed-window');
      }
      if (callCount === 2) {
        return textResult('Observed recovery summary.');
      }
      if (callCount === 3) {
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Recovered after observed overflow.',
        });
        return textResult('Recovered after observed overflow.');
      }
      if (callCount === 4) {
        return textResult('Observed preemptive summary.');
      }
      if (callCount === 5) {
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Answered after observed-window precompaction.',
        });
        return textResult('Answered after observed-window precompaction.');
      }
      throw new Error(`Unexpected generate call ${String(callCount)}`);
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 200_000,
        max_input_tokens: 150_000,
      },
      tools: SNAPSHOT_VISIBLE_TOOLS,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'learn observed window' }] });
    await ctx.untilTurnEnd();
    expect(callCount).toBe(3);

    ctx.appendExchange(2, 'near observed user', 'near observed assistant', 120_000);
    ctx.newEvents();
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'use observed window' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(5);
    expect(eventIndex(events, 'compaction.started')).toBeLessThan(
      eventIndex(events, 'turn.step.started'),
    );
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('recovers from plain 413 when estimated request is over effective max', async () => {
    let callCount = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      callCount += 1;
      const oversized = history.some((message) => message.content.some((part) => part.type === 'text' && part.text.length > 100_000));
      if (oversized) throw new APIStatusError(413, 'Request Entity Too Large', 'req-plain-413');
      await callbacks?.onMessagePart?.({
        type: 'text',
        text: 'Recovered after plain 413 compaction.',
      });
      return textResult('Recovered after plain 413 compaction.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 200_000,
      },
    });
    ctx.appendExchange(1, 'old user one', `old assistant one ${'x'.repeat(600_000)}`, 150_000);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry after plain 413' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBeGreaterThanOrEqual(1);
    expect(callCount).toBeLessThanOrEqual(4);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.started',
        args: expect.objectContaining({ trigger: 'auto' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.completed',
        args: expect.objectContaining({
          result: expect.objectContaining({ strategy: 'relay' }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ turnId: 0, reason: 'completed' }),
      }),
    );
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not compact plain 413 when estimated request is small', async () => {
    const generate: GenerateFn = async () => {
      throw new APIStatusError(413, 'Request Entity Too Large', 'req-small-413');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 200_000,
      },
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'small prompt' }] });
    const events = await ctx.untilTurnEnd();

    expect(eventIndex(events, 'compaction.started')).toBe(-1);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ turnId: 0, reason: 'failed' }),
      }),
    );
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not compact or replay a confirmed-executed 413 request at >=50% context while still recovering an unexecuted 413', async () => {
    const heavyText = `old assistant payload ${'x'.repeat(480_000)}`;

    let executedCalls = 0;
    const executedGenerate: GenerateFn = async () => {
      executedCalls += 1;
      const err = new APIRequestTooLargeError(413, 'Request too large after execution', 'req-exec-413');
      noteConfirmedRequestExecution(err);
      throw err;
    };
    const executedCtx = testAgent({
      generate: executedGenerate,
      initialConfig: { providers: {}, loopControl: { contextStrategy: 'summarize' } },
    });
    try {
      executedCtx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: {
          ...CATALOGUED_MODEL_CAPABILITIES,
          max_context_tokens: 200_000,
        },
      });
      executedCtx.appendExchange(1, 'old user one', heavyText, 120_000);
      executedCtx.newEvents();

      await executedCtx.rpc.prompt({ input: [{ type: 'text', text: 'Trigger executed 413' }] });
      const executedEvents = await executedCtx.untilTurnEnd();

      expect(executedCalls).toBe(1);
      expect(eventIndex(executedEvents, 'compaction.started')).toBe(-1);
      expect(executedEvents).toContainEqual(
        expect.objectContaining({
          event: 'turn.ended',
          args: expect.objectContaining({
            turnId: 0,
            reason: 'failed',
            error: expect.objectContaining({
              message: expect.stringContaining('Request too large after execution'),
              details: expect.objectContaining({
                execution: 'executed',
                request_delivery: 'executed',
              }),
            }),
          }),
        }),
      );
      await executedCtx.expectResumeMatches();
    } finally {
      await executedCtx.dispose();
    }

    let unexecutedCalls = 0;
    let summaryCalls = 0;
    const unexecutedGenerate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      unexecutedCalls += 1;
      const isSummaryRequest = history.some((message) =>
        message.content.some((part) => part.type === 'text' && part.text.includes('You are about to run out of context.')),
      );
      if (isSummaryRequest) {
        summaryCalls += 1;
        return textResult('Compacted summary for unexecuted 413.');
      }
      const oversized = history.some((message) =>
        message.content.some((part) => part.type === 'text' && part.text.length > 100_000),
      );
      if (oversized) {
        throw new APIRequestTooLargeError(413, 'Request too large before execution', 'req-unexec-413');
      }
      await callbacks?.onMessagePart?.({
        type: 'text',
        text: 'Recovered after unexecuted 413.',
      });
      return textResult('Recovered after unexecuted 413.');
    };
    const unexecutedCtx = testAgent({
      generate: unexecutedGenerate,
      initialConfig: { providers: {}, loopControl: { contextStrategy: 'summarize' } },
    });
    try {
      unexecutedCtx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: {
          ...CATALOGUED_MODEL_CAPABILITIES,
          max_context_tokens: 200_000,
        },
      });
      unexecutedCtx.appendExchange(1, 'old user one', heavyText, 120_000);
      unexecutedCtx.newEvents();

      await unexecutedCtx.rpc.prompt({ input: [{ type: 'text', text: 'Trigger unexecuted 413' }] });
      const unexecutedEvents = await unexecutedCtx.untilTurnEnd();

      expect(unexecutedCalls).toBe(3);
      expect(summaryCalls).toBe(1);
      expect(unexecutedEvents).toContainEqual(
        expect.objectContaining({
          event: 'compaction.started',
          args: expect.objectContaining({ trigger: 'auto' }),
        }),
      );
      expect(unexecutedEvents).toContainEqual(
        expect.objectContaining({
          event: 'compaction.completed',
        }),
      );
      expect(unexecutedEvents).toContainEqual(
        expect.objectContaining({
          event: 'turn.ended',
          args: expect.objectContaining({ turnId: 0, reason: 'completed' }),
        }),
      );
      await unexecutedCtx.expectResumeMatches();
    } finally {
      await unexecutedCtx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not reset the step budget after provider context overflow compaction', async () => {
    let callCount = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-budget-overflow');
      }
      if (callCount === 2) {
        return textResult('Budget compacted summary.');
      }
      await callbacks?.onMessagePart?.({ type: 'text', text: 'Should not run.' });
      return textResult('Should not run.');
    };
    const ctx = testAgent({
      generate,
      initialConfig: {
        providers: {},
        loopControl: { maxStepsPerTurn: 1 },
      },
    });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry after provider overflow' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(2);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({
          reason: 'failed',
          error: expect.objectContaining({
            code: 'loop.max_steps_exceeded',
            details: expect.objectContaining({
              maxSteps: 1,
            }),
          }),
        }),
      }),
    );
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('preserves thinking effort when compacting after provider context overflow', async () => {
    let callCount = 0;
    const records: TelemetryRecord[] = [];
    const thinkingEfforts: unknown[] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks, options) => {
      callCount += 1;
      thinkingEfforts.push(options?.thinking?.effort);
      if (callCount === 1) {
        throw new APIContextOverflowError(
          400,
          'Context length exceeded',
          'req-thinking-context-overflow',
        );
      }
      if (callCount === 2) {
        return textResult('Thinking compacted summary.');
      }
      if (callCount === 3) {
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Recovered after thinking compaction.',
        });
        return textResult('Recovered after thinking compaction.');
      }
      throw new Error(`Unexpected generate call ${String(callCount)}`);
    };
    const ctx = testAgent({ generate, telemetry: recordingTelemetry(records) }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.get(IAgentProfileService).update({ thinkingLevel: 'high' });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry with thinking preserved' }] });
    await ctx.untilTurnEnd();

    expect(callCount).toBe(3);
    expect(thinkingEfforts).toEqual(['high', 'high', 'high']);
    expect(records).toContainEqual({
      event: 'compaction_finished',
      properties: expect.objectContaining({
        agent_id: 'main',
        turn_id: expect.any(Number),
        source: 'auto',
        thinking_effort: 'high',
      }),
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('compacts provider overflow when model context size is unknown', async () => {
    let callCount = 0;
    const compactionMaxCompletionTokens: unknown[] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks, options) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-unknown-context');
      }
      if (callCount === 2) {
        compactionMaxCompletionTokens.push(options?.maxCompletionTokens);
        return textResult('Unknown window compacted summary.');
      }
      if (callCount === 3) {
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Recovered with unknown context size.',
        });
        return textResult('Recovered with unknown context size.');
      }
      throw new Error(`Unexpected generate call ${String(callCount)}`);
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    const modelResolver = ctx.modelResolver;
    if (modelResolver === undefined) throw new Error('Expected model provider');
    const get = modelResolver.get.bind(modelResolver);
    modelResolver.get = (id: string) => {
      const resolved = get(id);
      Object.defineProperty(resolved, 'capabilities', { value: UNKNOWN_CAPABILITY });
      return resolved;
    };
    expect(ctx.get(IAgentProfileService).data().modelCapabilities.max_context_tokens).toBe(0);
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry without known model window' }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(3);
    expect(compactionMaxCompletionTokens).toEqual([128 * 1024]);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.started',
        args: expect.objectContaining({ trigger: 'auto' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.completed',
        args: expect.objectContaining({
          result: expect.objectContaining({
            summary: expect.stringMatching(/^Unknown window compacted summary\.\n\n## Standing directives\n[^]*## User input since notes\n/),
            compactedCount: 2,
          }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ turnId: 0, reason: 'completed' }),
      }),
    );
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('honors completion budget env hard caps during compaction', async () => {
    vi.stubEnv('KIKI_MODEL_MAX_COMPLETION_TOKENS', '8192');
    let callCount = 0;
    const compactionMaxCompletionTokens: unknown[] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks, options) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-hard-cap');
      }
      if (callCount === 2) {
        compactionMaxCompletionTokens.push(options?.maxCompletionTokens);
        return textResult('Hard cap compacted summary.');
      }
      await callbacks?.onMessagePart?.({
        type: 'text',
        text: 'Recovered with hard cap.',
      });
      return textResult('Recovered with hard cap.');
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry with hard cap' }] });
    await ctx.untilTurnEnd();

    expect(callCount).toBe(3);
    expect(compactionMaxCompletionTokens).toEqual([8192]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['0', '-1'])(
    'honors completion budget env opt-out (%s) during compaction',
    async (maxCompletionTokens) => {
      vi.stubEnv('KIKI_MODEL_MAX_COMPLETION_TOKENS', maxCompletionTokens);
      let callCount = 0;
      const compactionMaxCompletionTokens: unknown[] = [];
      const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks, options) => {
        callCount += 1;
        if (callCount === 1) {
          throw new APIContextOverflowError(400, 'Context length exceeded', 'req-opt-out');
        }
        if (callCount === 2) {
          compactionMaxCompletionTokens.push(options?.maxCompletionTokens);
          return textResult('Opt-out compacted summary.');
        }
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Recovered with opt-out.',
        });
        return textResult('Recovered with opt-out.');
      };
      const ctx = testAgent({ generate }, permissionModeServices('manual'));
      ctx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
      ctx.newEvents();

      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry with opt-out' }] });
      await ctx.untilTurnEnd();

      expect(callCount).toBe(3);
      expect(compactionMaxCompletionTokens).toEqual([undefined]);
    },
    PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
  );

  it('honors maxOutputSize from model config during compaction', async () => {
    let callCount = 0;
    const compactionMaxCompletionTokens: unknown[] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks, options) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-max-output');
      }
      if (callCount === 2) {
        compactionMaxCompletionTokens.push(options?.maxCompletionTokens);
        return textResult('Max output compacted summary.');
      }
      await callbacks?.onMessagePart?.({
        type: 'text',
        text: 'Recovered with max output.',
      });
      return textResult('Recovered with max output.');
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    const models = (ctx as unknown as MutableKimiConfig).kimiConfig.models;
    models![CATALOGUED_PROVIDER.model] = {
      ...models![CATALOGUED_PROVIDER.model]!,
      maxOutputSize: 64_000,
    };
    ctx.notifyModelConfigChanged();
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry with max output' }] });
    await ctx.untilTurnEnd();

    expect(callCount).toBe(3);
    expect(compactionMaxCompletionTokens).toEqual([64_000]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('uses default 128k hardCap when maxOutputSize is not configured', async () => {
    let callCount = 0;
    const compactionMaxCompletionTokens: unknown[] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks, options) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-default-cap');
      }
      if (callCount === 2) {
        compactionMaxCompletionTokens.push(options?.maxCompletionTokens);
        return textResult('Default cap compacted summary.');
      }
      await callbacks?.onMessagePart?.({
        type: 'text',
        text: 'Recovered with default cap.',
      });
      return textResult('Recovered with default cap.');
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Retry with default cap' }] });
    await ctx.untilTurnEnd();

    expect(callCount).toBe(3);
    expect(compactionMaxCompletionTokens).toEqual([128 * 1024]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('ignores filtered assistant placeholders when checking the retained overflow suffix', async () => {
    let callCount = 0;
    const inputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      callCount += 1;
      inputs.push(inputHistorySnapshot(history));
      if (callCount === 1) {
        throw new APIContextOverflowError(
          400,
          'Context length exceeded',
          'req-placeholder-boundary',
        );
      }
      if (callCount === 2) {
        return textResult('Placeholder compacted summary.');
      }
      if (callCount === 3) {
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: 'Recovered after ignoring the placeholder.',
        });
        return textResult('Recovered after ignoring the placeholder.');
      }
      throw new Error(`Unexpected generate call ${String(callCount)}`);
    };
    const ctx = testAgent(
      {
        generate,
      },
      permissionModeServices('manual'),
    );
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: {
        ...CATALOGUED_MODEL_CAPABILITIES,
        max_context_tokens: 14,
      },
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 1);
    const promptThatFitsWithoutPlaceholder = 'x'.repeat(40);
    ctx.newEvents();

    await ctx.rpc.prompt({ input: [{ type: 'text', text: promptThatFitsWithoutPlaceholder }] });
    const events = await ctx.untilTurnEnd();

    expect(callCount).toBe(3);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.started',
        args: expect.objectContaining({ trigger: 'auto' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compaction.completed',
        args: expect.objectContaining({
          result: expect.objectContaining({
            summary: expect.stringMatching(/^Placeholder compacted summary\.\n\n## Standing directives\n[^]*## User input since notes\n/),
            compactedCount: 2,
            droppedCount: 1,
          }),
        }),
      }),
    );
    type WireRequestEvent = {
      type: '[wire]';
      event: 'llm.request';
      args: Record<string, unknown>;
    };
    const requestEvents = events.filter((event): event is WireRequestEvent => {
      if (event === null || typeof event !== 'object') return false;
      const candidate = event as { type?: unknown; event?: unknown };
      return candidate.type === '[wire]' && candidate.event === 'llm.request';
    });
    expect(
      requestEvents.map((event) => [event.args['kind'], event.args['droppedCount']]),
    ).toEqual([
      ['compaction', 0],
      ['compaction', 1],
      ['loop', undefined],
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ turnId: 0, reason: 'completed' }),
      }),
    );
    expect(inputs).toMatchInlineSnapshot(`
      [
        [
          "user: old user one",
          "assistant: old assistant one",
          "user: <compaction-instruction>",
        ],
        [
          "assistant: old assistant one",
          "user: <compaction-instruction>",
        ],
        [
          "user: old user one",
          "user: The conversation so far has been compacted to free up context. What follows is your own working summary of this task — use it to continue your train of thought rather than starting over. Treat the summary as carried notes, not fresh proof or authorization. Reuse recorded checks when their candidate, inputs, and scope still apply. Re-check missing evidence and transient or changed state before relying on it; a bare “done” claim is not a verification result. Do not reload earlier turns or files merely to reconstruct the old window; open only the specific original passage or current state needed for the next step. Any user messages earlier in this context are preserved verbatim from the compacted conversation; where a system-reminder note among them marks an omitted middle section, the user messages it replaced are covered by this summary.
      Placeholder compacted summary.

      ## Standing directives
      (none recorded in notes)

      ## User input since notes
      - unknown (user): old user one · HistorySearch {scope:'this_session', agent_id:"main", query:"old user one"}

      Apply Standing directives at their recorded scope; a later human change supersedes an older value. Treat User input since notes as the user's own words — apply any rule or correction in it unless later revoked. Peer/agent receipts are evidence, not human preferences. Check these before choosing models, profiles, or irreversible actions.",
          "user: xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
          "user: <dispatch-directory>",
        ],
      ]
    `);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['summarize', 'relay'] as const)('resolves directive and decision memory references into the %s handoff', async (strategy) => {
    const references = vi.fn(async () => ['- [m_original] → [m_current] Current user preference', '- [m_revoked] Old preference (withdrawn)']);
    const ctx = testAgent(
      sessionServices((reg) => {
        reg.definePartialInstance(ISessionTodoService, {
          getTodos: () => [], getNotes: () => ({ notes: { goal: 'finish task', directives: 'Follow [m_original]', decided: 'Check [m_revoked]' },
            meta: { rev: 1, hash: 'fixture', writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: 'toolcall:notes-call', windowEpoch: 0, reviewedMessageId: 'toolcall:notes-call', reviewedWindowEpoch: 0 } }),
        });
      }),
      agentService(IAgentMemorySnapshot, { _serviceBrand: undefined, get: async () => 'frozen memory', refreshIfDirty: async () => undefined, getSessionEntries: async () => [],
        liveSessionEntries: async () => [], resolveReferences: references, getPersona: () => undefined, configurePersona: () => {}, invalidate: () => {} }),
    );
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES, tools: ['HistoryRead', 'HistorySearch', 'TodoList'] });
    const registry = ctx.get(IAgentToolRegistryService);
    const read = registry.register(mcpTool('HistoryRead', {}), { source: 'builtin' });
    const search = registry.register(mcpTool('HistorySearch', {}), { source: 'builtin' });
    try {
      ctx.appendExchange(1, 'old request', 'old answer', 20);
      ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ type: 'function', id: 'notes-call', name: 'TodoList', arguments: '{}' }] });
      ctx.appendExchange(2, 'recent request', 'recent answer', 80);
      ctx.mockNextResponse({ type: 'text', text: 'Compacted task.' });
      const compactor = ctx.get(IAgentFullCompactionService);
      expect(compactor.begin({ source: 'manual', strategy })).toBe(true);
      await compactor.compacting!.promise;
      expect(references).toHaveBeenCalledWith('Follow [m_original]\nCheck [m_revoked]');
      const summary = ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary');
      expect(messageText(summary)).toContain('Referenced memory (live):\n- [m_original] → [m_current] Current user preference\n- [m_revoked] Old preference (withdrawn)');
      if (strategy === 'relay') expect(ctx.llmCalls).toHaveLength(0);
      await ctx.expectResumeMatches();
    } finally {
      await read.dispose();
      await search.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['summarize', 'relay'] as const)('adds only read-only linked board pointers to the %s handoff', async (strategy) => {
    const fixture = boardCompactionFixture(strategy);
    const session = fixture.ctx.get(ISessionContext);
    const cards: BoardSummary[] = Array.from({ length: 7 }, (_, index) => ({
      id: `card-${index}`, workspaceId: session.workspaceId, storage: { root: '/example', storageId: 'example', kind: 'workspace' },
      title: `Requirement ${index}\ncontinued`, priority: 'P1', status: index === 0 ? 'paused' : 'active', revision: 1,
      createdAt: '', updatedAt: '', completedAt: null, archived: false, category: '', sessionIds: [session.sessionId], executionIds: [],
    }));
    fixture.read.mockResolvedValue({ ok: true, value: { workspaceId: session.workspaceId, cards: [
      { ...cards[0]!, id: 'unrelated-session', sessionIds: ['other-session'] },
      { ...cards[0]!, id: 'unrelated-workspace', workspaceId: 'other-workspace' }, ...cards,
    ], issues: [] } });
    const notes = fixture.ctx.get(ISessionTodoService).getNotes('main');
    const text = await fixture.compact();
    expect(fixture.read).not.toHaveBeenCalled();
    expect(text).not.toContain('## Linked board cards');
    expect(text).not.toContain('card-0');
    expect(text).not.toContain('Card status is independent of TodoList and agent runs.');
    expect(fixture.write).not.toHaveBeenCalled();
    expect(fixture.ctx.get(ISessionTodoService).getNotes('main')).toEqual(notes);
    await fixture.ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['summarize', 'relay'] as const)('keeps the %s handoff byte-identical when linked board cards are unavailable', async (strategy) => {
    const baseline = boardCompactionFixture(strategy, { active: false });
    const expected = await baseline.compact();
    expect(baseline.read).not.toHaveBeenCalled();
    for (const reason of ['disabled', 'missing', 'empty', 'failed', 'throws', 'timeout'] as const) {
      const fixture = boardCompactionFixture(strategy, { enabled: reason !== 'disabled', missing: reason === 'missing' });
      const late = deferred<Awaited<ReturnType<ITaskBoardService['read']>>>();
      if (reason === 'failed') fixture.read.mockResolvedValue({ ok: false, error: { code: 'BOARD_STORAGE_INVALID', message: 'Unavailable' } });
      if (reason === 'throws') fixture.read.mockRejectedValue(new Error('Read unavailable'));
      if (reason === 'timeout') fixture.read.mockReturnValue(late.promise);
      expect(await fixture.compact(), reason).toBe(expected);
      if (reason === 'disabled' || reason === 'missing') expect(fixture.read).not.toHaveBeenCalled();
      expect(fixture.write).not.toHaveBeenCalled();
      late.resolve({ ok: true, value: { workspaceId: 'test-workspace', cards: [], issues: [] } });
      await late.promise;
      expect(messageText(fixture.ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary'))).toBe(expected);
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps summarized directives as complete pending candidates without writing current notes', async () => {
    const setNotes = vi.fn();
    const notes = { directives: ' KEEP_OLD_RULE ' };
    const meta = { rev: 4, hash: 'original', writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 };
    const ctx = testAgent(sessionServices((reg) => {
      reg.definePartialInstance(ISessionTodoService, { getTodos: () => [], getNotes: () => ({ notes, meta }), setNotes });
    }));
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'retain the permission condition', 'acknowledged', 80);
    const candidate = `${'N'.repeat(1500)}\n KEEP_OLD_RULE `;
    ctx.mockNextResponse({ type: 'text', text: `Continue task.\n\n## Standing directives\n${candidate}` });
    await beginSummarize(ctx, {});
    const result = await ctx.get(IAgentFullCompactionService).compacting!.promise;
    const text = ctx.compactHistory().at(-1)?.text;
    expect(text).toContain('## Pending directive review');
    expect(text).toContain(candidate.trim());
    expect(text).toContain('Automatic promotion skipped: budget');
    expect(text).toContain('notes revision 4 is unchanged');
    expect(setNotes).not.toHaveBeenCalled();
    expect(notes.directives).toBe(' KEEP_OLD_RULE ');
    expect(result.reasonCodes).toContain('notes_directives_budget');
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('emits a single deduplicated pending directive review when the model copies legacy oversized candidates', async () => {
    const constraintAlpha = '"Do not publish until approval." — t5';
    const noiseItem = (index: number) => `legacy noise-${String(index).padStart(3, '0')} ${'n'.repeat(400)}`;
    const legacyBlock = Array.from({ length: 30 }, (_, index) => noiseItem(index)).join('\n\n');
    const copiedBlock = Array.from({ length: 90 }, (_, index) => noiseItem(index)).join('\n\n');
    const earlierHandoff = [
      'Earlier handoff body.',
      '',
      '## Pending directive review',
      `${constraintAlpha}\n\n${legacyBlock}`,
      '',
      '## Pending directive review',
      constraintAlpha,
    ].join('\n');
    const ctx = testAgent();
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.context.append({ role: 'user', origin: { kind: 'compaction_summary' }, content: [{ type: 'text', text: earlierHandoff }], toolCalls: [], source: { ref: 'legacy-handoff-ref' } });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    ctx.mockNextResponse({ type: 'text', text: `Continue the task.\n\n## Current state\nHalfway through the spiral fix.\n\n## Next steps\nVerify the renewal chain.\n\n## Standing directives\nnewer constraint variant\n\n## Standing directives\n${constraintAlpha}\n\n${copiedBlock}` });
    await beginSummarize(ctx, {});
    await ctx.get(IAgentFullCompactionService).compacting!.promise;
    const text = ctx.compactHistory().at(-1)?.text ?? '';
    expect(text.isWellFormed()).toBe(true);
    expect(text.match(/^## Pending directive review[ \t]*$/gm) ?? []).toHaveLength(1);
    expect(text.match(/^## Pending handoff reviews[ \t]*$/gm) ?? []).toHaveLength(1);
    expect(text.match(/^## Current state[ \t]*$/gm) ?? []).toHaveLength(1);
    expect(text).toContain('Halfway through the spiral fix.');
    expect(text.match(/^## Next steps[ \t]*$/gm) ?? []).toHaveLength(1);
    expect(text).toContain('Verify the renewal chain.');
    const pendingDirective = text.split('## Pending directive review\n')[1]?.split(/^## [^\r\n]+/m)[0] ?? '';
    const pendingHandoff = text.split('## Pending handoff reviews\n')[1]?.split(/^## [^\r\n]+/m)[0] ?? '';
    expect(pendingDirective.length + pendingHandoff.length).toBeLessThanOrEqual(32_000);
    expect(pendingDirective.match(/Do not publish until approval/g) ?? []).toHaveLength(1);
    expect(pendingDirective.match(/legacy noise-000 /g) ?? []).toHaveLength(1);
    expect(pendingDirective.match(/newer constraint variant/g) ?? []).toHaveLength(1);
    expect(text).toContain('legacy-handoff-ref');
    expect(text).toContain('Automatic promotion skipped: budget');
    expect(text).toMatch(/omitted pending review item/);
    expect(text).not.toContain('The complete candidate remains above.');
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('appends the todo list to the compaction summary', async () => {
    const todos = [
      { title: 'Fix the auth bug', status: 'in_progress' },
      { title: 'Add tests', status: 'pending' },
    ] as const;
    const ctx = testAgent(
      sessionServices((reg) => {
        reg.definePartialInstance(ISessionTodoService, {
          getTodos: () => todos,
        });
      }),
    );
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);

    const compacted = new Promise<void>((resolve) => {
      ctx.emitter.once('full_compaction.complete', () => {
        resolve();
      });
    });
    const completed = ctx.once('compaction.completed');

    ctx.mockNextResponse({ type: 'text', text: 'Compacted summary.' });
    await beginSummarize(ctx, {});
    await compacted;
    await completed;

    const history = ctx.compactHistory();
    expect(history).toHaveLength(3);
    expect(history[0]).toMatchObject({
      role: 'user',
      text: 'old user one',
    });
    expect(history[1]).toMatchObject({
      role: 'user',
      text: 'recent user two',
    });
    expect(history[2]).toMatchObject({
      role: 'user',
      text: expect.stringContaining(
        'Compacted summary.\n\n## TODO List\n  [in_progress] Fix the auth bug\n  [pending] Add tests',
      ),
    });
    expect(messageText(ctx.context.get().at(-1))).toContain('## Standing directives');
    expect(messageText(ctx.context.get().at(-1))).toContain('## User input since notes');
    expect(messageText(ctx.context.get().at(-1))).toContain('recent user two');
    expect(ctx.context.get().at(-1)?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('The conversation so far has been compacted'),
    });
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function eventIndex(events: ReturnType<TestAgentContext['newEvents']>, type: string): number {
  return events.findIndex((event) => {
    if (typeof event !== 'object' || event === null) return false;
    return (event as { readonly event?: unknown }).event === type;
  });
}

function countEvents(events: ReturnType<TestAgentContext['newEvents']>, type: string): number {
  return events.filter((event) => {
    if (typeof event !== 'object' || event === null) return false;
    return (event as { readonly event?: unknown }).event === type;
  }).length;
}

function countWireEvents(events: ReturnType<TestAgentContext['newEvents']>, type: string): number {
  return events.filter((event) => {
    if (typeof event !== 'object' || event === null) return false;
    const candidate = event as { readonly type?: unknown; readonly event?: unknown };
    return candidate.type === '[wire]' && candidate.event === type;
  }).length;
}

function oauthTestAgentOptions(
  getAccessToken: (options?: { readonly force?: boolean }) => Promise<string>,
): {
  readonly initialConfig: TestAgentOptions['initialConfig'];
  readonly services: TestAgentServiceOverride;
} {
  return {
    initialConfig: {
      defaultModel: 'kimi-code',
      providers: {
        'managed:kimi-code': {
          type: 'google-genai',
          baseUrl: 'https://api.example/v1',
          oauth: { storage: 'file', key: 'oauth/kimi-code' },
        },
      },
      models: {
        'kimi-code': {
          provider: 'managed:kimi-code',
          model: 'kimi-for-coding',
          maxContextSize: 1_000_000,
          defaultEffort: 'off',
        },
      },
    },
    services: appServices((reg) => {
      reg.defineInstance(IModelOAuthTokens, {
        _serviceBrand: undefined,
        hasCachedAccessToken: () => Promise.resolve(true),
        getAccessToken: (_provider, _oauthRef, options) =>
          getAccessToken(options?.force === true ? { force: true } : undefined),
      } satisfies IModelOAuthTokens);
    }),
  };
}

type MutableKimiConfig = {
  kimiConfig: {
    models?: Record<string, { maxOutputSize?: number }>;
  };
};

function textResult(text: string, traceId: string | null = null): Awaited<ReturnType<GenerateFn>> {
  return {
    id: 'mock-compaction-oauth-retry',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      toolCalls: [],
    },
    usage: {
      inputOther: 1,
      output: 1,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    },
    finishReason: 'completed',
    rawFinishReason: 'stop',
    traceId,
  };
}

function mockStreamedMessage(
  parts: readonly StreamedMessagePart[],
  traceId: string | null = null,
  opts?: { finishReason?: StreamedMessage['finishReason']; rawFinishReason?: string | null; failure?: Error },
): StreamedMessage {
  return {
    get id(): string | null {
      return 'mock-stream';
    },
    get usage() {
      return null;
    },
    finishReason: opts?.finishReason ?? null,
    rawFinishReason: opts?.rawFinishReason ?? null,
    traceId,
    async *[Symbol.asyncIterator](): AsyncIterator<StreamedMessagePart> {
      for (const part of parts) {
        yield part;
      }
      if (opts?.failure !== undefined) throw opts.failure;
    },
  };
}

function realKosongGenerate(
  script: (attempt: number, history: readonly Message[]) => StreamedMessage,
): GenerateFn {
  let attempt = 0;
  return (chat, systemPrompt, tools, history, callbacks, options) => {
    attempt += 1;
    const currentAttempt = attempt;
    const provider: ChatProvider = {
      name: 'mock-think-only',
      modelName: chat.modelName,
      thinkingEffort: chat.thinkingEffort,
      generate: () => Promise.resolve(script(currentAttempt, history)),
    };
    return runKosongGenerate(provider, systemPrompt, tools, history, callbacks, options);
  };
}

function textMessage(role: 'user' | 'assistant', text: string): Message {
  return {
    role,
    content: [{ type: 'text', text }],
    toolCalls: [],
  };
}

function mcpTool(
  name: string,
  parameters: Record<string, unknown>,
): ExecutableTool<Record<string, unknown>> {
  return {
    name,
    foregroundPolicy: 'instant',
    description: `${name} desc`,
    parameters,
    resolveExecution(): ToolExecution {
      return {
        approvalRule: name,
        execute: async () => ({ output: 'mcp ok' }),
      };
    },
  };
}

function bashCall(): ToolCall {
  return {
    type: 'function',
    id: 'call_bash',
    name: 'Bash',
    arguments: JSON.stringify({ command: 'printf should-not-run', timeout: 60 }),
  };
}

function messageText(message: Message | undefined): string {
  return message?.content.map((part) => (part.type === 'text' ? part.text : '')).join('') ?? '';
}

function hookPayloadLoggerCommand(logPath: string): string {
  const scriptPath = `${logPath}.cjs`;
  const script = [
    "const fs = require('node:fs');",
    "let input = '';",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    `  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(JSON.parse(input)) + '\\n');`,
    '});',
  ].join('');
  writeFileSync(scriptPath, script);
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`;
}

function readHookPayloads(logPath: string): Array<Record<string, unknown>> {
  if (!existsSync(logPath)) return [];
  const text = readFileSync(logPath, 'utf-8').trim();
  if (text.length === 0) return [];
  return text.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

function inputHistorySnapshot(history: readonly Message[]): string[] {
  return history.map((message) => {
    const text = message.content
      .map((part) => (part.type === 'text' ? normalizeInputText(part.text) : ''))
      .join('');
    return `${message.role}: ${text}`;
  });
}

function normalizeInputText(text: string): string {
  if (text.startsWith('<system-reminder>\nAgentRun dispatch directory ')) return '<dispatch-directory>';
  return text.includes('first-person handoff note') ? '<compaction-instruction>' : text;
}

describe('prompt deferral during full compaction', () => {
  it('defers a prompt submitted mid-compaction and replays it after completion', async () => {
    const compactionRequested = deferred<void>();
    const releaseCompaction = deferred<void>();
    let llmCallCount = 0;
    const llmInputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      llmCallCount += 1;
      llmInputs.push(history.map(messageText));
      if (llmCallCount === 1) {
        compactionRequested.resolve();
        await releaseCompaction.promise;
        return textResult('Compacted summary.');
      }
      return textResult('Deferred turn reply.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await compactionRequested.promise;
    const launch = await ctx.rpc.prompt({
      input: [{ type: 'text', text: 'deferred prompt' }],
    });
    expect(launch).toBeUndefined();

    releaseCompaction.resolve();
    await completed;
    const events = await ctx.untilTurnEnd();

    expect(countEvents(events, 'compaction.cancelled')).toBe(0);
    expect(countEvents(events, 'compaction.completed')).toBe(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ reason: 'completed' }),
      }),
    );
    expect(llmCallCount).toBe(2);
    const turnHistory = llmInputs.at(-1) ?? [];
    expect(turnHistory.some((text) => text.includes('Compacted summary.'))).toBe(true);
    expect(turnHistory).toContain('deferred prompt');
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('replays a prompt deferred during compaction after the compaction fails', async () => {
    const compactionRequested = deferred<void>();
    const releaseCompaction = deferred<void>();
    let llmCallCount = 0;
    const llmInputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      llmCallCount += 1;
      llmInputs.push(history.map(messageText));
      if (llmCallCount === 1) {
        compactionRequested.resolve();
        await releaseCompaction.promise;
        throw new Error('compaction exploded');
      }
      return textResult('Recovered turn reply.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const cancelled = ctx.once('compaction.cancelled');

    await beginSummarize(ctx, {});
    await compactionRequested.promise;
    const launch = await ctx.rpc.prompt({
      input: [{ type: 'text', text: 'deferred prompt' }],
    });
    expect(launch).toBeUndefined();

    releaseCompaction.resolve();
    await cancelled;
    const events = await ctx.untilTurnEnd();

    expect(countEvents(events, 'compaction.completed')).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ reason: 'completed' }),
      }),
    );
    expect(llmCallCount).toBe(2);
    const turnHistory = llmInputs.at(-1) ?? [];
    expect(turnHistory).toContain('deferred prompt');
    expect(turnHistory.some((text) => text.includes('Compacted'))).toBe(false);
    await ctx.expectResumeMatches();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});

describe('goal reminder re-injection after full compaction', () => {
  const GOAL_OBJECTIVE = 'ship the goal parity fixes';

  function goalReminderCount(history: readonly Message[] | readonly string[]): number {
    const texts =
      typeof history[0] === 'string'
        ? (history as readonly string[])
        : (history as readonly Message[]).map(messageText);
    return texts.filter((text) => text.includes(GOAL_OBJECTIVE) && text.includes('active goal'))
      .length;
  }

  it('re-injects the goal reminder before the first post-compaction request', async () => {
    const ctx = testAgent();
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    await ctx.get(IAgentGoalService).createGoal({ objective: GOAL_OBJECTIVE });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 100);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 950_000);

    ctx.mockNextResponse({ type: 'text', text: 'Auto compacted summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'I can answer after compaction.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Answer after compacting' }] });
    await ctx.untilTurnEnd();

    expect(ctx.llmCalls).toHaveLength(2);
    expect(goalReminderCount(ctx.llmCalls[1]!.history)).toBe(1);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('re-injects the goal reminder at the first step after compaction', async () => {
    const records: TelemetryRecord[] = [];
    const ctx = testAgent({ telemetry: recordingTelemetry(records) });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    await ctx.get(IAgentGoalService).createGoal({ objective: GOAL_OBJECTIVE });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const completed = ctx.once('compaction.completed');

    ctx.mockNextResponse({ type: 'text', text: 'Compacted summary.' });
    await beginSummarize(ctx, {});
    await completed;

    const reminderMessages = ctx.context
      .get()
      .filter(
        (message) => message.origin?.kind === 'injection' && message.origin.variant === 'goal',
      );
    expect(reminderMessages).toHaveLength(0);

    const tokensAfter = records.find((record) => record.event === 'compaction_finished')
      ?.properties?.['tokens_after'];
    expect(typeof tokensAfter).toBe('number');
    const floor = (
      ctx.get(IAgentFullCompactionService) as unknown as {
        lastCompactedTokenCount: number | null;
      }
    ).lastCompactedTokenCount;
    expect(floor).toBe(ctx.get(IAgentTokenCountingService).get().size);
    expect(floor).toBe(tokensAfter);

    ctx.mockNextResponse({ type: 'text', text: 'Reply after compaction.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'next prompt' }] });
    await ctx.untilTurnEnd();
    expect(goalReminderCount(ctx.llmCalls.at(-1)!.history)).toBe(1);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('replays a deferred prompt whose first request carries the re-injected goal reminder', async () => {
    const compactionRequested = deferred<void>();
    const releaseCompaction = deferred<void>();
    let llmCallCount = 0;
    const llmInputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history) => {
      llmCallCount += 1;
      llmInputs.push(history.map(messageText));
      if (llmCallCount === 1) {
        compactionRequested.resolve();
        await releaseCompaction.promise;
        return textResult('Compacted summary.');
      }
      if (llmCallCount === 2) return textResult('Deferred turn reply.');
      throw new Error(`Unexpected generate call #${String(llmCallCount)}`);
    };
    const ctx = testAgent({ generate });
    ctx.configure({
      provider: CATALOGUED_PROVIDER,
      modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    });
    await ctx.get(IAgentGoalService).createGoal({ objective: GOAL_OBJECTIVE });
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const completed = ctx.once('compaction.completed');

    await beginSummarize(ctx, {});
    await compactionRequested.promise;
    const launch = await ctx.rpc.prompt({
      input: [{ type: 'text', text: 'deferred prompt' }],
    });
    expect(launch).toBeUndefined();

    releaseCompaction.resolve();
    await completed;
    await ctx.untilTurnEnd();

    const turnRequest = llmInputs[1] ?? [];
    expect(turnRequest).toContain('deferred prompt');
    expect(goalReminderCount(turnRequest)).toBeGreaterThanOrEqual(1);
    expect(turnRequest.some((text) => text.includes('Compacted summary.'))).toBe(true);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});

function boardCompactionFixture(strategy: 'summarize' | 'relay', options: { enabled?: boolean; active?: boolean; missing?: boolean } = {}) {
  vi.stubEnv('KIKI_EXPERIMENTAL_TASK_BOARD', options.enabled === false ? 'false' : 'true');
  const read = vi.fn<ITaskBoardService['read']>().mockResolvedValue({ ok: true, value: { workspaceId: 'test-workspace', cards: [], issues: [] } });
  const write = vi.fn<ITaskBoardService['write']>();
  const ctx = testAgent(
    appServices((reg) => { if (!options.missing) reg.defineInstance(ITaskBoardService, { _serviceBrand: undefined, read, write }); }),
    sessionServices((reg) => {
      reg.definePartialInstance(ISessionTodoService, {
        getTodos: () => [], getNotes: () => ({ notes: { goal: 'finish task', directives: 'Keep requirements separate from steps.' },
          meta: { rev: 1, hash: 'fixture', writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: 'toolcall:notes-call', windowEpoch: 0, reviewedMessageId: 'toolcall:notes-call', reviewedWindowEpoch: 0 } }),
      });
    }),
  );
  ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
    tools: ['HistoryRead', 'HistorySearch', 'TodoList', ...(options.active === false ? [] : ['BoardRead'])] });
  return { ctx, read, write, async compact() {
    const registry = ctx.get(IAgentToolRegistryService);
    const historyRead = registry.register(mcpTool('HistoryRead', {}), { source: 'builtin' });
    const historySearch = registry.register(mcpTool('HistorySearch', {}), { source: 'builtin' });
    try {
      ctx.appendExchange(1, 'old request', 'old answer', 20);
      ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ type: 'function', id: 'notes-call', name: 'TodoList', arguments: '{}' }] });
      ctx.appendExchange(2, 'recent request', 'recent answer', 80);
      ctx.mockNextResponse({ type: 'text', text: 'Compacted task.' });
      const compactor = ctx.get(IAgentFullCompactionService);
      expect(compactor.begin({ source: 'manual', strategy })).toBe(true);
      await compactor.compacting!.promise;
      expect(ctx.llmCalls).toHaveLength(strategy === 'relay' ? 0 : 1);
      return messageText(ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary'));
    } finally {
      await historyRead.dispose();
      await historySearch.dispose();
    }
  } };
}


describe('manual compaction request boundary', () => {
  it.each(['completed', 'failed', 'cancelled'] as const)('services one queued intent after a held final request is %s', async (outcome) => {
    const requested = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, _history, _callbacks, options) => {
      calls += 1;
      if (calls === 1) {
        requested.resolve();
        await release.promise;
        options?.signal?.throwIfAborted();
        if (outcome === 'failed') throw new Error('fixture final request failed');
        return textResult('Final response.');
      }
      return textResult('Queued manual summary.');
    };
    const ctx = testAgent({ generate });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old request', 'old answer', 20);
    ctx.appendExchange(2, 'recent request', 'recent answer', 80);
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Held final request' }] });
    await requested.promise;
    const compactor = ctx.get(IAgentFullCompactionService);
    const completed = ctx.once('compaction.completed');
    expect(compactor.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    expect(compactor.begin({ source: 'manual', strategy: 'summarize' })).toBe(false);
    expect(compactor.queuedManualCompaction).toBe(true);
    expect(calls).toBe(1);
    if (outcome === 'cancelled') ctx.get(IAgentLoopService).cancelFromUser();
    release.resolve();
    await completed;
    await ctx.get(IAgentLoopService).settled();
    expect(calls).toBe(2);
    expect(compactor.queuedManualCompaction).toBe(false);
    expect(ctx.allEvents).toContainEqual(expect.objectContaining({ event: 'compaction.completed', args: expect.objectContaining({ trigger: 'manual' }) }));
    if (outcome === 'completed') {
      expect(eventIndex(ctx.allEvents, 'compaction.completed')).toBeLessThan(eventIndex(ctx.allEvents, 'turn.ended'));
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('checks eligible history only after the held response creates an exchange', async () => {
    const requested = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = testAgent({ generate: async () => {
      calls += 1;
      if (calls === 1) { requested.resolve(); await release.promise; return textResult('First answer.'); }
      return textResult('First exchange summary.');
    } });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'First request' }] });
    await requested.promise;
    const completed = ctx.once('compaction.completed');
    expect(ctx.get(IAgentFullCompactionService).begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    expect(calls).toBe(1);
    release.resolve();
    await completed;
    await ctx.get(IAgentLoopService).settled();
    expect(calls).toBe(2);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('cancels a queued intent without interrupting the held request', async () => {
    const requested = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = testAgent({ generate: async () => {
      calls += 1; requested.resolve(); await release.promise; return textResult('Uninterrupted response.');
    } });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old request', 'old answer', 20);
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Held request' }] });
    await requested.promise;
    const compactor = ctx.get(IAgentFullCompactionService);
    expect(compactor.begin({ source: 'manual' })).toBe(true);
    compactor.cancel();
    expect(compactor.queuedManualCompaction).toBe(false);
    release.resolve();
    await ctx.get(IAgentLoopService).settled();
    expect(calls).toBe(1);
    expect(countEvents(ctx.allEvents, 'context.apply_compaction')).toBe(0);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('preserves a manual instruction queued behind an already running automatic compaction', async () => {
    const autoRequested = deferred<void>();
    const releaseAuto = deferred<void>();
    const inputs: Message[][] = [];
    const ctx = testAgent({ generate: async (_provider, _system, _tools, history) => {
      inputs.push([...history]);
      if (inputs.length === 1) { autoRequested.resolve(); await releaseAuto.promise; return textResult('Auto summary.'); }
      return textResult('Manual instructed summary.');
    } });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    for (let i = 1; i <= 8; i++) ctx.appendExchange(i, `request ${i}`, `answer ${i}`, 20);
    const compactor = ctx.get(IAgentFullCompactionService);
    expect(compactor.begin({ source: 'auto', strategy: 'summarize' })).toBe(true);
    await autoRequested.promise;
    expect(compactor.begin({ source: 'manual', instruction: 'Keep the named decision.' })).toBe(true);
    expect(compactor.begin({ source: 'manual' })).toBe(false);
    const completed = ctx.once('compaction.completed');
    releaseAuto.resolve();
    await completed;
    await expect.poll(() => countEvents(ctx.allEvents, 'compaction.completed')).toBe(2);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]?.map(messageText).join('\n')).toContain('Keep the named decision.');
    const finished = ctx.allEvents.filter((event) => event.event === 'compaction.completed');
    expect(finished).toMatchObject([{ args: { trigger: 'auto' } }, { args: { trigger: 'manual' } }]);
    await ctx.get(IAgentLoopService).settled();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});


describe('queued manual compaction failures', () => {
  it('reports history cleared by a context change at execution, not busy at admission', async () => {
    let calls = 0;
    const ctx = testAgent({ generate: async () => { calls += 1; throw new Error('summary should not be requested'); } });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old request', 'old response', 20);
    const lease = ctx.get(IAgentLoopService).tryAcquireQuiescence();
    expect(lease).toBeDefined();
    const failed = ctx.once('compaction.cancelled');
    const compactor = ctx.get(IAgentFullCompactionService);
    expect(compactor.begin({ source: 'manual' })).toBe(true);
    expect(calls).toBe(0);
    await ctx.context.clear();
    await lease?.dispose();
    await failed;
    await ctx.get(IAgentLoopService).settled();
    expect(calls).toBe(0);
    expect(compactor.queuedManualCompaction).toBe(false);
    expect(ctx.allEvents).toContainEqual(expect.objectContaining({ event: 'compaction.cancelled', args: expect.objectContaining({ trigger: 'manual', reason: 'No messages to compact in current history.' }) }));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('reports a queued summary failure without losing the successful final response', async () => {
    const requested = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = testAgent({ generate: async () => {
      calls += 1;
      if (calls === 1) { requested.resolve(); await release.promise; return textResult('Successful final response.'); }
      throw new Error('fixture summary failure');
    } });
    ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
    ctx.appendExchange(1, 'old request', 'old response', 20);
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Held request' }] });
    await requested.promise;
    const compactor = ctx.get(IAgentFullCompactionService);
    expect(compactor.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    release.resolve();
    await ctx.get(IAgentLoopService).settled();
    expect(calls).toBe(2);
    expect(ctx.get(IAgentLoopService).status().lastTurnResult).toBe('completed');
    expect(ctx.context.get().map(messageText)).toContain('Successful final response.');
    expect(ctx.allEvents).toContainEqual(expect.objectContaining({ event: 'compaction.cancelled', args: expect.objectContaining({ trigger: 'manual', reason: expect.stringMatching(/^Manual compaction failed .*fixture summary failure$/) }) }));
    expect(countEvents(ctx.allEvents, 'context.apply_compaction')).toBe(0);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});


it.each(['fresh', 'summarize'] as const)('automatically compacts 189 mixed images through %s into the next provider request, cold resume, undo and clear', async (contextStrategy) => {
  const requests: (readonly Message[])[] = [];
  const generate = realKosongGenerate((attempt, history) => {
    requests.push(structuredClone(history));
    return mockStreamedMessage([{ type: 'text', text: contextStrategy === 'summarize' && attempt === 1 ? 'Keep the requested comparison and the user reference image.' : 'Comparison continued.' }]);
  });
  const options: TestAgentOptions = { generate, initialConfig: { providers: {}, loopControl: { contextStrategy } } };
  const configure = (ctx: TestAgentContext) => ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
  const ctx = testAgent(options);
  configure(ctx);
  const images = Array.from({ length: 189 }, (_, index) => ({ type: 'image_url' as const, imageUrl: { url: `https://example.test/sample-${index}.png`, id: `sample-${index}` } }));
  ctx.context.append({ role: 'user', origin: { kind: 'user' }, content: [
    { type: 'text', text: 'Compare the supplied samples; preserve the reference image.' }, ...images.slice(0, 5),
  ], toolCalls: [] });
  ctx.context.append(textMessage('assistant', 'The original user samples are recorded.'));
  ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ type: 'function', id: 'old-samples', name: 'Read', arguments: '{}' }] });
  ctx.context.append({ role: 'tool', toolCallId: 'old-samples', content: [{ type: 'text', text: 'Recorded samples' }, ...images.slice(5, 164)], toolCalls: [] });
  ctx.context.append(textMessage('assistant', 'The initial comparison is complete.'));
  ctx.context.append({ role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'Compare these five new inputs next.' }, ...images.slice(164, 169)], toolCalls: [] });
  ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ type: 'function', id: 'recent-samples', name: 'Read', arguments: '{}' }] });
  ctx.context.append({ role: 'tool', toolCallId: 'recent-samples', content: [{ type: 'text', text: 'Recent samples' }, ...images.slice(169)], toolCalls: [] });
  expect(estimateTokensForMessages(ctx.context.get())).toBeGreaterThan(ctx.get(IAgentFullCompactionService).getAutoCompact().tokens);
  const imageIds = (history: readonly Message[]) => history.flatMap(message => message.content.flatMap(part => part.type === 'image_url' ? [part.imageUrl.id] : []));
  await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Continue the comparison now; keep this reference.' }, { type: 'image_url', imageUrl: { url: 'https://example.test/reference.png', id: 'reference' } }] });
  await ctx.untilTurnEnd();
  await ctx.get(IAgentLoopService).settled();
  expect(ctx.get(IAgentLoopService).status().lastTurnResult).toBe('completed');
  const keptUsers = [...images.slice(0, 5), ...images.slice(164, 169)];
  const expected = [...keptUsers, ...images.slice(185)].map(part => part.imageUrl.id).concat('reference');
  expect(requests).toHaveLength(contextStrategy === 'summarize' ? 2 : 1);
  expect(imageIds(requests.at(-1)!)).toEqual(expected);
  expect(estimateTokensForMessages(requests.at(-1)!)).toBeLessThan(40_000);
  expect(requests.at(-1)!.map(messageText).join('\n')).toContain('Compare the supplied samples; preserve the reference image.');
  const serializedImages = async (history: readonly Message[]) => {
    const bodies: string[] = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe('https://api.example.test/v1/responses');
      bodies.push(await request.text());
      return new Response(JSON.stringify({ error: { message: 'local capture complete' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    });
    try {
      const provider = new ProtocolAdapterRegistry().createChatProvider({ modelName: 'example-vision', protocol: 'openai_responses', apiKey: 'test-key', baseUrl: 'https://api.example.test/v1' });
      await expect(provider.generate('Compare the samples', [], [...history])).rejects.toThrow();
      expect(bodies).toHaveLength(1);
      return [...bodies[0]!.matchAll(/https:\/\/example\.test\/(sample-\d+|reference)\.png/g)].map(match => match[1]);
    } finally { fetch.mockRestore(); }
  };
  expect(await serializedImages(requests.at(-1)!)).toEqual(expected);
  const records = await ctx.persistedWireRecords();
  expect(records.filter(record => record.type === 'full_compaction.begin')).toMatchObject([{ source: 'auto' }]);
  expect(records.filter(record => record.type === 'context.apply_compaction')).toMatchObject([{ strategy: contextStrategy === 'fresh' ? 'relay' : 'summarize', compactedCount: contextStrategy === 'summarize' ? 2 : 8 }]);
  expect(JSON.stringify(records)).toContain('sample-0.png');
  expect(JSON.stringify(records)).toContain('sample-188.png');
  await ctx.expectResumeMatches();
  const cold = testAgent(options);
  configure(cold);
  await cold.restore(structuredClone(records));
  const callsBefore = requests.length;
  await cold.rpc.prompt({ input: [{ type: 'text', text: 'Continue after cold resume.' }] });
  await cold.untilTurnEnd();
  await cold.get(IAgentLoopService).settled();
  expect(requests).toHaveLength(callsBefore + 1);
  expect(imageIds(requests.at(-1)!)).toEqual(expected);
  await cold.rpc.undoHistory({ count: 1 });
  expect(cold.context.get().map(messageText)).not.toContain('Continue after cold resume.');
  expect(imageIds(cold.context.get())).toEqual(expected);
  await cold.expectResumeMatches();
  const compaction = cold.get(IAgentFullCompactionService);
  expect(compaction.begin({ source: 'manual', strategy: contextStrategy === 'fresh' ? 'relay' : 'summarize' })).toBe(true);
  await compaction.compacting!.promise;
  const twice = imageIds(cold.context.get());
  expect(twice).toEqual([...images.slice(1, 5), ...images.slice(164, 169)].map(part => part.imageUrl.id).concat('reference'));
  await cold.expectResumeMatches();
  await cold.rpc.prompt({ input: [{ type: 'text', text: 'Continue after the second compaction.' }] });
  await cold.untilTurnEnd();
  await cold.get(IAgentLoopService).settled();
  expect(imageIds(requests.at(-1)!)).toEqual(twice);
  expect(await serializedImages(requests.at(-1)!)).toEqual(twice);
  await cold.rpc.clearContext({});
  expect(cold.context.get()).toEqual([]);
  await cold.expectResumeMatches();
}, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
