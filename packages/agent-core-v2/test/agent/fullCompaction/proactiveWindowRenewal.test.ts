import { afterEach, describe, expect, it, vi } from 'vitest';

import { LifecycleScope } from '#/app/scopes';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { renderStateReceipt } from '#/agent/contextProjector/stateReceipt';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { PROACTIVE_RENEWAL_REJECTED_VARIANT } from '#/agent/fullCompaction/proactiveRenewal';
import { contextWindowEpochKey } from '#/agent/fullCompaction/windowEpoch';
import { IAgentLoopService, type AfterStepContext } from '#/agent/loop/loop';
import type { ToolCall } from '#/kosong/contract/message';
import type { ExecutableToolOutput } from '#/tool/toolContract';
import { DefaultToolApprovePermissionPolicyService } from '#/agent/permissionPolicy/policies/default-tool-approve';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentTaskService } from '#/agent/task/task';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { NEW_CONTEXT_WINDOW_TOOL_NAME } from '#/agent/tools/context-window/new-context-window';
import { IAgentMemorySnapshot } from '#/app/memory/memorySnapshot';
import { branchToolLockKey } from '#/features/btw/branchOps';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { ISessionTodoService } from '#/session/todo/sessionTodo';
import { todoListStaleReminder } from '#/session/todo/todoListReminder';
import { IEventDispatcher } from '#/state/eventDispatcher';

import { agentService, permissionModeServices, testAgent, type TestAgentContext, type TestAgentOptions, type TestAgentServiceOverride } from '../../harness';

function toolCall(id: string, name: string, args: unknown): ToolCall {
  return {
    type: 'function',
    id,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  };
}

function outputText(output: ExecutableToolOutput): string {
  return typeof output === 'string'
    ? output
    : output.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function afterStepCtx(overrides: {
  turnId: number;
  step: number;
  toolCalls?: readonly ToolCall[];
}): AfterStepContext {
  return {
    turnId: overrides.turnId,
    step: overrides.step,
    signal: new AbortController().signal,
    usage: { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0 },
    finishReason: 'tool_calls',
    stopTurn: false,
    firstStepOfTurn: overrides.step === 1,
    toolCalls: overrides.toolCalls,
  };
}

function appendRenewalResult(ctx: TestAgentContext, toolCallId: string, step: number, isError = false): void {
  const source = { turnId: 1, step, stepId: `renew-${toolCallId}` };
  ctx.get(IAgentContextMemoryService).append({
    role: 'assistant', content: [], toolCalls: [toolCall(toolCallId, NEW_CONTEXT_WINDOW_TOOL_NAME, {})], source,
  }, {
    role: 'tool', toolCalls: [], toolCallId, isError, source,
    content: [{ type: 'text', text: isError ? 'denied' : '{"status":"requested"}' }],
  });
}

function largeText(seed: string, repeats: number): string {
  return Array.from({ length: repeats }, (_, index) => `${seed}-${String(index)}`).join(' ');
}

function makeFakeContext(ctx: TestAgentContext, count: number, chunkSize = 400): void {
  const memory = ctx.get(IAgentContextMemoryService);
  for (let i = 0; i < count; i++) {
    memory.append({
      id: `u-${String(i)}`,
      role: 'user',
      content: [{ type: 'text', text: `User requirement ${String(i)}: ${largeText('req', chunkSize)}` }],
      toolCalls: [],
      origin: { kind: 'user' },
      source: { turnId: i, stepId: `step-u-${String(i)}`, step: 1 },
    });
    memory.append({
      id: `a-${String(i)}`,
      role: 'assistant',
      content: [{ type: 'text', text: `Assistant analysis ${String(i)}: ${largeText('ans', chunkSize)}` }],
      toolCalls: [],
      source: { turnId: i, stepId: `step-a-${String(i)}`, step: 1 },
    });
  }
}

function setMeasuredTokens(ctx: TestAgentContext, tokens: number): void {
  const memory = ctx.get(IAgentContextMemoryService);
  const counting = ctx.get(IAgentTokenCountingService);
  const history = memory.get();
  counting.measured(history, [], {
    inputOther: tokens,
    output: 0,
    inputCacheRead: 0,
    inputCacheCreation: 0,
  });
}

const DEFAULT_REVIEW_NOTES = {
  goal: 'Finish P0 context budget and proactive renewal',
  directives: 'Keep summary-free relay strict',
  next: 'Run verification tests',
} as const;

function reviewCurrentNotes(
  ctx: TestAgentContext,
  notes: { goal?: string; directives?: string; next?: string } = DEFAULT_REVIEW_NOTES,
  reviewHandoff = true,
): void {
  const memory = ctx.get(IAgentContextMemoryService);
  const todo = ctx.get(ISessionTodoService);
  const assistantId = `review-assistant-${String(memory.get().length)}`;
  const callId = `todo-review-${String(memory.get().length)}`;
  memory.append({
    id: assistantId,
    role: 'assistant',
    content: [],
    toolCalls: [toolCall(callId, 'TodoList', { notes, review_handoff: reviewHandoff })],
    source: { turnId: 1, stepId: 'step-review', step: 1 },
  });
  todo.setNotes(notes, { turnId: 1, step: 1, toolCallId: callId, reviewHandoff }, 'main');
  memory.append({
    id: `review-tool-${String(memory.get().length)}`,
    role: 'tool',
    toolCallId: callId,
    content: [{ type: 'text', text: '{"changed":["notes.goal","notes.next"],"cleared":[],"unchanged":false}' }],
    toolCalls: [],
    source: { turnId: 1, stepId: 'step-review', step: 1 },
  });
}

describe('P0-3 context budget query and strict proactive window renewal', () => {
  const activeContexts: TestAgentContext[] = [];

  afterEach(async () => {
    while (activeContexts.length > 0) {
      await activeContexts.pop()?.dispose();
    }
    vi.restoreAllMocks();
  });

  async function createNativeMain(
    overrides?: TestAgentOptions & {
      maxContextTokens?: number;
      extraServices?: readonly TestAgentServiceOverride[];
    },
  ): Promise<TestAgentContext> {
    const { maxContextTokens = 200_000, extraServices = [], ...rest } = overrides ?? {};
    const ctx = testAgent(
      rest,
      permissionModeServices('yolo'),
      ...extraServices,
    );
    activeContexts.push(ctx);
    vi.spyOn(ctx.get(IAgentLifecycleService), 'get').mockImplementation((agentId) =>
      agentId === 'main'
        ? {
            id: 'main',
            kind: LifecycleScope.Agent,
            accessor: { get: (id) => ctx.get(id) },
            dispose: () => {},
          }
        : undefined,
    );
    ctx.configure({
      tools: ['TodoList', 'HistoryRead', 'NewContextWindow', 'SendMessage'],
      modelCapabilities: {
        image_in: true,
        video_in: false,
        audio_in: false,
        thinking: true,
        tool_use: true,
        max_context_tokens: maxContextTokens,
      },
    });
    await ctx.ready;
    return ctx;
  }

  it('reports exact context budget via TodoList({ context: true }), read, write, stateReceipt, and T2 reminder', async () => {
    const ctx = await createNativeMain();
    const compaction = ctx.get(IAgentFullCompactionService);
    const autoCompact = compaction.getAutoCompact().tokens;
    makeFakeContext(ctx, 2, 10);

    const lowTokens = Math.floor(autoCompact * 0.1);
    setMeasuredTokens(ctx, lowTokens);

    const todoTool = ctx.get(IAgentToolRegistryService).resolve('TodoList');
    expect(todoTool).toBeDefined();

    const contextOnlyExec = await todoTool!.resolveExecution({ context: true });
    expect('isError' in contextOnlyExec).toBe(false);
    if ('isError' in contextOnlyExec) return;
    const contextOnlyResult = await contextOnlyExec.execute({
      signal: new AbortController().signal,
      turnId: 0,
      step: 1,
      toolCallId: 'call-ctx-only',
    });
    expect(contextOnlyResult.isError).toBe(false);
    const parsedOnly = JSON.parse(outputText(contextOnlyResult.output)) as { context: Record<string, unknown> };
    expect(parsedOnly.context).toEqual({
      used_tokens: lowTokens,
      measured_tokens: lowTokens,
      estimated_tokens: 0,
      auto_compact_tokens: autoCompact,
      effective_input_tokens: 200_000,
      remaining_tokens: Math.max(0, Math.floor(Math.min(autoCompact, 200_000) - lowTokens)),
      window_epoch: 0,
      renewal: 'too_early',
    });

    const readExec = await todoTool!.resolveExecution({});
    if ('isError' in readExec) return;
    const readResult = await readExec.execute({
      signal: new AbortController().signal,
      turnId: 0,
      step: 1,
      toolCallId: 'call-read',
    });
    expect(readResult.output).toContain('Context: {');
    expect(readResult.output).toContain('"renewal":"too_early"');

    const writeExec = await todoTool!.resolveExecution({
      notes: { goal: 'Ship P0', next: 'Check budget' },
    });
    if ('isError' in writeExec) return;
    const writeResult = await writeExec.execute({
      signal: new AbortController().signal,
      turnId: 0,
      step: 1,
      toolCallId: 'call-write',
    });
    const parsedWrite = JSON.parse(outputText(writeResult.output)) as Record<string, unknown>;
    expect(parsedWrite['context']).toBeDefined();
    const projected = renderStateReceipt('TodoList', parsedWrite);
    expect(projected).toContain('Context:');
    expect(projected).toContain('renewal: too_early');

    const preT2Tokens = Math.ceil(autoCompact * 0.75);
    setMeasuredTokens(ctx, preT2Tokens);
    reviewCurrentNotes(ctx);
    setMeasuredTokens(ctx, preT2Tokens);
    expect(compaction.getContextBudget().renewal).toBe('candidate');

    const t2Tokens = Math.ceil(autoCompact * 0.9);
    const t2ExpectedRemaining = Math.max(0, Math.floor(autoCompact - t2Tokens));
    const reminder = todoListStaleReminder({
      active: true,
      history: ctx.get(IAgentContextMemoryService).get(),
      todos: [],
      threshold: autoCompact,
      currentTokens: t2Tokens,
      remainingTokens: t2ExpectedRemaining,
      epoch: 0,
      estimateMessage: () => 500,
    });
    expect(reminder).toContain('The context window will be renewed soon');
    expect(reminder).toContain(`(~${String(t2ExpectedRemaining)} tokens remaining before automatic compaction)`);
  });

  it('returns null limits and unavailable renewal for unknown limits or external executors and keeps NewContextWindow off default approve', async () => {
    const policy = new DefaultToolApprovePermissionPolicyService();
    expect(policy.evaluate({
      toolCall: { id: 'c1', name: NEW_CONTEXT_WINDOW_TOOL_NAME, arguments: '{}' },
      args: {},
      execution: { description: 'Requesting new context window', approvalRule: NEW_CONTEXT_WINDOW_TOOL_NAME, execute: async () => ({ isError: false, output: '' }) },
    } as never)).toBeUndefined();

    const ctx = await createNativeMain();
    const profile = ctx.get(IAgentProfileService);
    const compaction = ctx.get(IAgentFullCompactionService);
    vi.spyOn(profile, 'hasModel').mockReturnValue(false);
    const unknownBudget = compaction.getContextBudget();
    expect(unknownBudget.auto_compact_tokens).toBeNull();
    expect(unknownBudget.effective_input_tokens).toBeNull();
    expect(unknownBudget.remaining_tokens).toBeNull();
    expect(unknownBudget.renewal).toBe('unavailable');

    vi.spyOn(profile, 'data').mockReturnValue({
      ...profile.data(),
      driver: 'external',
      executorId: 'codex',
    });
    const externalBudget = compaction.getContextBudget();
    expect(externalBudget).toEqual({
      used_tokens: null,
      measured_tokens: null,
      estimated_tokens: null,
      auto_compact_tokens: null,
      effective_input_tokens: null,
      remaining_tokens: null,
      window_epoch: 0,
      renewal: 'unavailable',
    });
    const rejected = compaction.requestProactiveWindowRenewal({
      turnId: 0,
      step: 1,
      toolCallId: 'ncw-ext',
    });
    expect(rejected).toMatchObject({ status: 'rejected', code: 'identity_not_allowed' });
  });

  it('enforces 70% threshold, strategy, identity, notes, review watermark, and human-input-since-review gates', async () => {
    const ctx = await createNativeMain();
    const compaction = ctx.get(IAgentFullCompactionService);
    const autoCompact = compaction.getAutoCompact().tokens;
    makeFakeContext(ctx, 2, 10);

    const request = { turnId: 1, step: 1, toolCallId: 'ncw' };
    setMeasuredTokens(ctx, Math.floor(autoCompact * 0.1));
    expect(compaction.requestProactiveWindowRenewal(request)).toMatchObject({ code: 'below_threshold' });
    setMeasuredTokens(ctx, Math.ceil(autoCompact * 0.7));
    expect(compaction.requestProactiveWindowRenewal(request)).toMatchObject({ code: 'notes_incomplete' });
    reviewCurrentNotes(ctx, { next: 'Finish' }, false);
    expect(compaction.requestProactiveWindowRenewal(request)).toMatchObject({ code: 'notes_incomplete' });
    reviewCurrentNotes(ctx, DEFAULT_REVIEW_NOTES, false);
    expect(compaction.getContextBudget().renewal).toBe('review_required');

    const below70 = Math.ceil(autoCompact * 0.7) - 1;
    setMeasuredTokens(ctx, below70);
    reviewCurrentNotes(ctx);
    setMeasuredTokens(ctx, below70);
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 1, toolCallId: 'c-below' })).toMatchObject({
      status: 'rejected',
      code: 'below_threshold',
    });

    const at70 = Math.ceil(autoCompact * 0.7);
    setMeasuredTokens(ctx, at70);
    expect(compaction.getContextBudget().renewal).toBe('candidate');

    compaction.setContextStrategyOverride('summarize');
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 1, toolCallId: 'c-sum' })).toMatchObject({
      status: 'rejected',
      code: 'strategy_summarize',
    });
    compaction.setContextStrategyOverride(null);

    const states = ctx.get(IAgentStateService);
    if (states.has(branchToolLockKey)) {
      states.set(branchToolLockKey, true);
      expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 1, toolCallId: 'c-btw' })).toMatchObject({
        status: 'rejected',
        code: 'identity_not_allowed',
      });
      states.set(branchToolLockKey, false);
    }

    reviewCurrentNotes(ctx, { goal: 'Only goal', next: '' }, true);
    setMeasuredTokens(ctx, at70);
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 2, toolCallId: 'c-miss-next' })).toMatchObject({
      status: 'rejected',
      code: 'notes_incomplete',
    });

    const todo = ctx.get(ISessionTodoService);
    reviewCurrentNotes(ctx, { goal: 'Goal', next: 'Next' }, true);
    setMeasuredTokens(ctx, at70);
    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({
      id: 'human-after-review',
      role: 'user',
      content: [{ type: 'text', text: 'Wait, do not skip the database migration check.' }],
      toolCalls: [],
      origin: { kind: 'user' },
      source: { turnId: 2, stepId: 'step-human-2', step: 1 },
    });
    setMeasuredTokens(ctx, at70);
    expect(compaction.requestProactiveWindowRenewal({ turnId: 2, step: 1, toolCallId: 'c-post-user' })).toMatchObject({
      status: 'rejected',
      code: 'user_input_since_review',
    });
    expect(compaction.getContextBudget().renewal).toBe('review_required');

    todo.setNotes({ directives: 'Updated without review' }, { turnId: 2, step: 2, toolCallId: 'c-unrev', reviewHandoff: false }, 'main');
    expect(compaction.requestProactiveWindowRenewal({ turnId: 2, step: 2, toolCallId: 'c-still-unrev' })).toMatchObject({
      status: 'rejected',
      code: 'user_input_since_review',
    });

    states.set(contextWindowEpochKey, 2);
    expect(compaction.requestProactiveWindowRenewal({ turnId: 2, step: 3, toolCallId: 'c-prev-epoch' })).toMatchObject({
      status: 'rejected',
      code: 'notes_previous_window',
    });
  });

  it('rejects non-exclusive calls, duplicate calls, pause, manual compaction, model switch, and pending inputs', async () => {
    const ctx = await createNativeMain();
    const compaction = ctx.get(IAgentFullCompactionService);
    const autoCompact = compaction.getAutoCompact().tokens;
    const at75 = Math.ceil(autoCompact * 0.75);
    makeFakeContext(ctx, 3, 20);
    reviewCurrentNotes(ctx);
    setMeasuredTokens(ctx, at75);

    expect(compaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 1,
      toolCallId: 'call-ncw',
      stepToolCalls: [
        toolCall('call-todo', 'TodoList', {}),
        toolCall('call-ncw', NEW_CONTEXT_WINDOW_TOOL_NAME, {}),
      ],
    })).toMatchObject({ status: 'rejected', code: 'not_exclusive_tool_call' });

    expect(compaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 1,
      toolCallId: 'call-ncw',
      stepToolCalls: [
        toolCall('call-send', 'SendMessage', {}),
        toolCall('call-ncw', NEW_CONTEXT_WINDOW_TOOL_NAME, {}),
      ],
    })).toMatchObject({ status: 'rejected', code: 'not_exclusive_tool_call' });

    const execControl = ctx.get(ISessionExecutionControl);
    const pauseSpy = vi.spyOn(execControl, 'isPausing').mockReturnValue(true);
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 1, toolCallId: 'call-pause' })).toMatchObject({
      status: 'rejected',
      code: 'execution_paused',
    });
    pauseSpy.mockRestore();

    const prompts = ctx.get(IAgentPromptService);
    const msSpy = vi.spyOn(prompts, 'listModelSwitches').mockReturnValue([{ receipt: { state: 'pending' } } as never]);
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 1, toolCallId: 'call-ms' })).toMatchObject({
      status: 'rejected',
      code: 'model_switch_pending',
    });
    msSpy.mockRestore();

    const inputSpy = vi.spyOn(prompts, 'hasReadyPending').mockReturnValue(true);
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 1, toolCallId: 'call-input' })).toMatchObject({
      status: 'rejected',
      code: 'pending_input',
    });
    inputSpy.mockRestore();

    const tasks = ctx.get(IAgentTaskService);
    const taskSpy = vi.spyOn(tasks, 'hasPendingWakeNotification').mockReturnValue(true);
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 1, toolCallId: 'call-task' })).toMatchObject({
      status: 'rejected',
      code: 'task_notification_pending',
    });
    taskSpy.mockRestore();

    const first = compaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 1,
      toolCallId: 'call-ncw-1',
      stepToolCalls: [toolCall('call-ncw-1', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    });
    expect(first).toMatchObject({ status: 'requested', window_epoch: 0 });
    const duplicate = compaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 1,
      toolCallId: 'call-ncw-2',
      stepToolCalls: [toolCall('call-ncw-2', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    });
    expect(duplicate).toMatchObject({ status: 'rejected', code: 'renewal_already_requested' });
  });

  it.each(['missing', 'failed', 'wrong_step', 'cancelled', 'different_call'])('keeps the window for a %s tool settlement', async (scenario) => {
    const ctx = await createNativeMain();
    const compaction = ctx.get(IAgentFullCompactionService);
    makeFakeContext(ctx, 6, 300);
    reviewCurrentNotes(ctx);
    setMeasuredTokens(ctx, Math.ceil(compaction.getAutoCompact().tokens * 0.78));
    const call = toolCall('renew', NEW_CONTEXT_WINDOW_TOOL_NAME, {});
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 2, toolCallId: call.id, stepToolCalls: [call] }).status).toBe('requested');
    if (scenario !== 'missing') appendRenewalResult(ctx, scenario === 'different_call' ? 'other' : call.id, 2, scenario === 'failed');
    if (scenario === 'cancelled') compaction.cancel();
    await ctx.get(IAgentLoopService).hooks.onDidFinishStep.run(afterStepCtx({
      turnId: 1, step: scenario === 'wrong_step' ? 3 : 2, toolCalls: [call],
    }));
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(0);
    expect(ctx.get(IAgentContextMemoryService).get().at(-1)?.origin).toMatchObject({ kind: 'injection', variant: PROACTIVE_RENEWAL_REJECTED_VARIANT });
  });

  it('commits strict summary-free relay renewal at step boundary with zero summary LLM calls and preserves notes and constraints', async () => {
    let stepCalls = 0;
    let summaryCalls = 0;
    const ctx = await createNativeMain({
      generate: async (_provider, _system, _tools, history, callbacks) => {
        const lastText = history.at(-1)?.content.map((p) => (p.type === 'text' ? p.text : '')).join('') ?? '';
        if (lastText.includes('Scope boundary:') || lastText.includes('Summarize')) {
          summaryCalls += 1;
        }
        stepCalls += 1;
        if (stepCalls === 1) {
          const call = {
            type: 'function' as const,
            id: 'call-todo-review',
            name: 'TodoList',
            arguments: JSON.stringify({
              notes: {
                goal: 'Complete strict summary-free renewal',
                directives: 'Preserve constraint alpha',
                next: 'Request new context window',
              },
              review_handoff: true,
            }),
          };
          await callbacks?.onMessagePart?.(call);
          return {
            id: 'msg-1',
            message: { role: 'assistant', content: [], toolCalls: [call] },
            usage: { inputOther: 135_000, output: 40, inputCacheRead: 0, inputCacheCreation: 0 },
            finishReason: 'tool_calls',
            rawFinishReason: 'tool_calls',
          };
        }
        if (stepCalls === 2) {
          const call = {
            type: 'function' as const,
            id: 'call-ncw-step2',
            name: NEW_CONTEXT_WINDOW_TOOL_NAME,
            arguments: '{}',
          };
          await callbacks?.onMessagePart?.(call);
          return {
            id: 'msg-2',
            message: { role: 'assistant', content: [], toolCalls: [call] },
            usage: { inputOther: 136_000, output: 20, inputCacheRead: 0, inputCacheCreation: 0 },
            finishReason: 'tool_calls',
            rawFinishReason: 'tool_calls',
          };
        }
        expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);
        expect(JSON.stringify(history)).toContain('Preserve constraint alpha');
        expect(JSON.stringify(history)).toContain('Review notes then renew context window cleanly.');
        const text = { type: 'text' as const, text: 'Done in new window.' };
        await callbacks?.onMessagePart?.(text);
        return {
          id: 'msg-3',
          message: { role: 'assistant', content: [text], toolCalls: [] },
          usage: { inputOther: 3_000, output: 15, inputCacheRead: 0, inputCacheCreation: 0 },
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      },
    });
    makeFakeContext(ctx, 6, 300);
    setMeasuredTokens(ctx, 135_000);

    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(0);
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Review notes then renew context window cleanly.' }] });
    await ctx.untilTurnEnd();

    expect(summaryCalls).toBe(0);
    expect(stepCalls).toBe(3);
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);
    const finalHistory = ctx.get(IAgentContextMemoryService).get();
    const summaryMsg = finalHistory.find((message) => message.origin?.kind === 'compaction_summary');
    expect(summaryMsg).toBeDefined();
    const summaryText = summaryMsg!.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
    expect(summaryText).toContain('Complete strict summary-free renewal');
    expect(summaryText).toContain('Preserve constraint alpha');
  });

  it('rejects at afterStep without LLM fallback when tool error, non-continuable media, insufficient release, or mid-prepare user input occurs', async () => {
    let summaryCalls = 0;
    const ctx = await createNativeMain({
      generate: async () => {
        summaryCalls += 1;
        return {
          id: 'unexpected',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Should never summarize' }], toolCalls: [] },
          usage: { inputOther: 100, output: 10, inputCacheRead: 0, inputCacheCreation: 0 },
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      },
    });
    const compaction = ctx.get(IAgentFullCompactionService);
    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    const autoCompact = compaction.getAutoCompact().tokens;
    const highUsage = Math.ceil(autoCompact * 0.78);

    makeFakeContext(ctx, 4, 250);
    reviewCurrentNotes(ctx);
    memory.append({
      id: 'err-after-review',
      role: 'tool',
      toolCallId: 'bad-tool',
      isError: true,
      content: [{ type: 'text', text: 'Command failed with exit code 1' }],
      toolCalls: [],
      source: { turnId: 1, stepId: 'step-err', step: 2 },
    });
    setMeasuredTokens(ctx, highUsage);

    const req1 = compaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 3,
      toolCallId: 'ncw-err',
      stepToolCalls: [toolCall('ncw-err', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    });
    expect(req1.status).toBe('requested');

    appendRenewalResult(ctx, 'ncw-err', 3);
    const beforeLen = memory.get().length;
    await loop.hooks.onDidFinishStep.run(afterStepCtx({
      turnId: 1,
      step: 3,
      toolCalls: [toolCall('ncw-err', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    }));

    expect(summaryCalls).toBe(0);
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(0);
    const afterMessages = memory.get().slice(beforeLen);
    expect(JSON.stringify(afterMessages)).toContain('tool_error');
    expect(afterMessages.some((m) => m.origin?.kind === 'injection' && m.origin.variant === PROACTIVE_RENEWAL_REJECTED_VARIANT)).toBe(true);

    reviewCurrentNotes(ctx);
    memory.append({
      id: 'media-after-review',
      role: 'tool',
      toolCallId: 'media-tool',
      content: [{ type: 'image_url', imageUrl: { url: '' } }],
      toolCalls: [],
      source: { turnId: 1, stepId: 'step-media', step: 4 },
    });
    setMeasuredTokens(ctx, highUsage);
    expect(compaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 5,
      toolCallId: 'ncw-media',
      stepToolCalls: [toolCall('ncw-media', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    }).status).toBe('requested');

    appendRenewalResult(ctx, 'ncw-media', 5);
    await loop.hooks.onDidFinishStep.run(afterStepCtx({
      turnId: 1,
      step: 5,
      toolCalls: [toolCall('ncw-media', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    }));
    expect(summaryCalls).toBe(0);
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(0);

    expect(JSON.stringify(memory.get().at(-1))).toContain('non_text_result');

    const ctxSmallRelease = await createNativeMain({
      maxContextTokens: 8_000,
    });
    const smallCompaction = ctxSmallRelease.get(IAgentFullCompactionService);
    const smallThreshold = smallCompaction.getAutoCompact().tokens;
    const smallTarget = Math.ceil(smallThreshold * 0.72);
    makeFakeContext(ctxSmallRelease, 1, 5);
    reviewCurrentNotes(ctxSmallRelease, {
      goal: largeText('goal', 150),
      directives: largeText('dir', 150),
      next: largeText('next', 150),
    });
    setMeasuredTokens(ctxSmallRelease, smallTarget);

    expect(smallCompaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 1,
      toolCallId: 'ncw-no-release',
      stepToolCalls: [toolCall('ncw-no-release', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    }).status).toBe('requested');

    appendRenewalResult(ctxSmallRelease, 'ncw-no-release', 1);
    await ctxSmallRelease.get(IAgentLoopService).hooks.onDidFinishStep.run(afterStepCtx({
      turnId: 1,
      step: 1,
      toolCalls: [toolCall('ncw-no-release', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    }));
    expect(ctxSmallRelease.get(IAgentStateService).get(contextWindowEpochKey)).toBe(0);
    const smallReminder = ctxSmallRelease.get(IAgentContextMemoryService).get().at(-1);
    expect(JSON.stringify(smallReminder)).toContain('projected_too_large');
    expect(smallReminder?.origin?.kind).toBe('injection');
    expect(smallReminder?.origin?.kind === 'injection' && smallReminder.origin.variant).toBe(PROACTIVE_RENEWAL_REJECTED_VARIANT);

    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    const ctxRace = await createNativeMain({
      extraServices: [
        agentService(IAgentMemorySnapshot, {
          workingSet: [],
          invalidate: () => {},
          liveSessionEntries: async () => {
            await snapshotGate;
            return [];
          },
          resolveReferences: async () => [],
        } as never),
      ],
    });
    const raceCompaction = ctxRace.get(IAgentFullCompactionService);
    const raceThreshold = raceCompaction.getAutoCompact().tokens;
    const raceUsage = Math.ceil(raceThreshold * 0.8);
    makeFakeContext(ctxRace, 5, 250);
    reviewCurrentNotes(ctxRace);
    setMeasuredTokens(ctxRace, raceUsage);

    expect(raceCompaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 1,
      toolCallId: 'ncw-race',
      stepToolCalls: [toolCall('ncw-race', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    }).status).toBe('requested');

    appendRenewalResult(ctxRace, 'ncw-race', 1);
    const afterStepPromise = ctxRace.get(IAgentLoopService).hooks.onDidFinishStep.run(afterStepCtx({
      turnId: 1,
      step: 1,
      toolCalls: [toolCall('ncw-race', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    }));
    await Promise.resolve();
    ctxRace.get(IAgentContextMemoryService).append({
      id: 'late-human',
      role: 'user',
      content: [{ type: 'text', text: 'Hold on, change of plans!' }],
      toolCalls: [],
      origin: { kind: 'user' },
      source: { turnId: 2, stepId: 'step-late', step: 1 },
    });
    releaseSnapshot();
    await afterStepPromise;

    expect(ctxRace.get(IAgentStateService).get(contextWindowEpochKey)).toBe(0);
    const raceMessages = ctxRace.get(IAgentContextMemoryService).get();
    expect(raceMessages.some((m) => m.id === 'late-human')).toBe(true);
    expect(raceMessages.some((m) => m.origin?.kind === 'injection' && m.origin.variant === PROACTIVE_RENEWAL_REJECTED_VARIANT)).toBe(true);
  });

  it('requires at least 10% release after retaining the real user messages and relay overhead', async () => {
    const ctx = await createNativeMain();
    const compaction = ctx.get(IAgentFullCompactionService);
    const threshold = compaction.getAutoCompact().tokens;
    makeFakeContext(ctx, 3, 100);
    reviewCurrentNotes(ctx);
    setMeasuredTokens(ctx, Math.ceil(threshold * 0.7));
    const call = toolCall('tight', NEW_CONTEXT_WINDOW_TOOL_NAME, {});
    expect(compaction.requestProactiveWindowRenewal({ turnId: 1, step: 2, toolCallId: call.id, stepToolCalls: [call] }).status).toBe('requested');
    appendRenewalResult(ctx, call.id, 2);
    const counting = ctx.get(IAgentTokenCountingService);
    const realSize = counting.requestSize.bind(counting);
    vi.spyOn(counting, 'requestSize').mockImplementation(input => realSize(input) + Math.ceil(threshold * 0.65));
    await ctx.get(IAgentLoopService).hooks.onDidFinishStep.run(afterStepCtx({ turnId: 1, step: 2, toolCalls: [call] }));
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(0);
    expect(JSON.stringify(ctx.get(IAgentContextMemoryService).get().at(-1))).toContain('insufficient_net_release');
  });

  it('recovers a persistence-blocked proactive renewal without running a second renewal', async () => {
    const ctx = await createNativeMain();
    const compaction = ctx.get(IAgentFullCompactionService);
    const dispatcher = ctx.get(IEventDispatcher);
    const autoCompact = compaction.getAutoCompact().tokens;
    const highUsage = Math.ceil(autoCompact * 0.8);
    makeFakeContext(ctx, 6, 300);
    reviewCurrentNotes(ctx);
    setMeasuredTokens(ctx, highUsage);

    let flushFailures = 2;
    const originalFlush = dispatcher.flush.bind(dispatcher);
    vi.spyOn(dispatcher, 'flush').mockImplementation(async () => {
      if (flushFailures > 0) {
        flushFailures -= 1;
        throw new Error('simulated disk busy');
      }
      return originalFlush();
    });

    expect(compaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 1,
      toolCallId: 'ncw-persist',
      stepToolCalls: [toolCall('ncw-persist', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
    }).status).toBe('requested');

    appendRenewalResult(ctx, 'ncw-persist', 1);
    await expect(
      ctx.get(IAgentLoopService).hooks.onDidFinishStep.run(afterStepCtx({
        turnId: 1,
        step: 1,
        toolCalls: [toolCall('ncw-persist', NEW_CONTEXT_WINDOW_TOOL_NAME, {})],
      })),
    ).rejects.toThrow(/Compaction was not durable/);

    expect(compaction.isCompacting()).toBe(true);
    await expect(ctx.get(IAgentLoopService).hooks.onWillBeginStep.run(afterStepCtx({ turnId: 1, step: 2 }))).rejects.toThrow(/Compaction was not durable/);
    expect(compaction.begin({ source: 'auto' })).toBe(true);
    await compaction.compacting?.promise;
    expect(compaction.isCompacting()).toBe(false);
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);

    await ctx.get(IAgentLoopService).hooks.onDidFinishStep.run(afterStepCtx({
      turnId: 1,
      step: 2,
    }));
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);
  });

  it('rejects relayShadow mode, injection-only post-compaction repeat renewal, and keeps manual relay working', async () => {
    const shadowCtx = await createNativeMain({
      initialConfig: { loopControl: { relayShadow: true } },
    });
    const shadowCompaction = shadowCtx.get(IAgentFullCompactionService);
    const shadowThreshold = shadowCompaction.getAutoCompact().tokens;
    makeFakeContext(shadowCtx, 3, 40);
    reviewCurrentNotes(shadowCtx);
    setMeasuredTokens(shadowCtx, Math.ceil(shadowThreshold * 0.8));
    expect(shadowCompaction.getContextBudget().renewal).toBe('unavailable');
    expect(shadowCompaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 1,
      toolCallId: 'ncw-shadow',
    })).toMatchObject({ status: 'rejected', code: 'strategy_shadow_only' });

    const ctx = await createNativeMain();
    const compaction = ctx.get(IAgentFullCompactionService);
    const autoCompact = compaction.getAutoCompact().tokens;
    makeFakeContext(ctx, 6, 300);
    reviewCurrentNotes(ctx);
    setMeasuredTokens(ctx, Math.ceil(autoCompact * 0.8));

    expect(compaction.begin({ source: 'manual', strategy: 'relay' })).toBe(true);
    const manualResult = await compaction.compacting!.promise;
    expect(manualResult.strategy).toBe('relay');
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);

    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({
      id: 'reemitted-inj',
      role: 'user',
      content: [{ type: 'text', text: '<system-reminder>re-emitted reminder</system-reminder>' }],
      toolCalls: [],
      origin: { kind: 'injection', variant: 'test_reemit' },
    });
    setMeasuredTokens(ctx, Math.ceil(autoCompact * 0.8));
    expect(compaction.requestProactiveWindowRenewal({
      turnId: 1,
      step: 2,
      toolCallId: 'ncw-no-growth',
    })).toMatchObject({ status: 'rejected', code: 'no_growth_since_compaction' });
  });

  it('hides NewContextWindow from subagents, branches, /btw locks, and external executors via tool activation', async () => {
    const { getAgentToolContributions } = await import('#/agent/toolRegistry/toolContribution');
    const contribution = getAgentToolContributions().find((entry) => entry.options.name === NEW_CONTEXT_WINDOW_TOOL_NAME);
    expect(contribution?.options.when).toBeDefined();
    const when = contribution!.options.when!;

    const makeAccessor = (input: {
      agentId?: string;
      parentAgentId?: string;
      isBranch?: boolean;
      driver?: 'native' | 'external';
      executorId?: string;
      branchLocked?: boolean;
    }) => ({
      get: (token: unknown) => {
        if (token === IAgentProfileService) {
          return {
            data: () => ({
              driver: input.driver ?? 'native',
              executorId: input.executorId ?? 'native',
            }),
          };
        }
        if (token === IAgentStateService) {
          return {
            has: (key: unknown) => key === branchToolLockKey && input.branchLocked !== undefined,
            get: () => input.branchLocked === true,
          };
        }
        return {
          agentId: input.agentId ?? 'main',
          parentAgentId: input.parentAgentId,
          isBranch: input.isBranch,
        };
      },
    });

    expect(when(makeAccessor({}) as never)).toBe(true);
    expect(when(makeAccessor({ agentId: 'sub-1', parentAgentId: 'main' }) as never)).toBe(false);
    expect(when(makeAccessor({ isBranch: true }) as never)).toBe(false);
    expect(when(makeAccessor({ branchLocked: true }) as never)).toBe(false);
    expect(when(makeAccessor({ driver: 'external', executorId: 'codex' }) as never)).toBe(false);
  });
});
