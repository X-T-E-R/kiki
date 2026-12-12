import { afterEach, describe, expect, it, vi } from 'vitest';

import { Emitter } from '#/_base/event';
import { isAbortError } from '#/_base/utils/abort';
import { DefaultToolApprovePermissionPolicyService } from '#/agent/permissionPolicy/policies/default-tool-approve';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { runAgentTurn } from '#/session/subagent/runAgentTurn';
import { PromptQueued } from '#/agent/prompt/promptService';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IHostProcessService } from '#/os/interface/hostProcess';
import { ProcessTask } from '#/agent/tools/os/bash/process-task';
import { SubagentTask } from '#/agent/tools/agent/subagent-task';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentTaskService } from '#/agent/task/task';
import type { AgentTaskInfo } from '#/agent/task/types';
import { CLOCK_TOOL_NAME, type ClockNowOutput, type ClockSleepOutput } from '#/agent/tools/clock/clock';
import { ClockTool } from '#/agent/tools/clock/clockTool';
import { countCoalescedSteps } from '#/features/modelSteering/modelSteeringService';
import { ContextAppendLoopEvent } from '#/agent/contextMemory/contextEvents';
import { advanceContinuityClock, initialContinuityClock } from '#/session/todo/continuityState';
import { todoListStaleReminder } from '#/session/todo/todoListReminder';
import type { ContextMessage } from '#/agent/contextMemory/types';
import type { ToolCall } from '#/kosong/contract/message';
import type { ExecutableToolContext, ExecutableToolOutput } from '#/tool/toolContract';

import { permissionModeServices, testAgent, type TestAgentContext } from '../../harness';

function liveRef<T>(value: T | undefined) {
  const emitter = new Emitter<T | undefined>();
  return {
    get current() {
      return value;
    },
    onDidChange: emitter.event,
    dispose: () => emitter.dispose(),
  };
}

function outputText(output: ExecutableToolOutput): string {
  return typeof output === 'string'
    ? output
    : output.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function toolCall(id: string, name: string, args: unknown): ToolCall {
  return {
    type: 'function',
    id,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  };
}

function makeTaskInfo(
  overrides: Partial<AgentTaskInfo> & { kind?: AgentTaskInfo['kind'] },
): AgentTaskInfo {
  const kind = overrides.kind ?? 'agent';
  if (kind === 'process') {
    return {
      taskId: 'bash-1',
      kind: 'process',
      command: 'echo work',
      pid: 1234,
      exitCode: null,
      description: 'Background process',
      status: 'running',
      startedAt: Date.now(),
      detached: true,
      ...overrides,
    } as AgentTaskInfo;
  }
  if (kind === 'media') {
    return {
      taskId: 'media-1',
      kind: 'media',
      jobId: 'job-1',
      description: 'Background media',
      status: 'running',
      startedAt: Date.now(),
      detached: true,
      ...overrides,
    } as AgentTaskInfo;
  }
  return {
    taskId: 'agent-1',
    kind: 'agent',
    agentId: 'sub-1',
    description: 'Background work',
    status: 'running',
    startedAt: Date.now(),
    detached: true,
    ...overrides,
  } as AgentTaskInfo;
}

function makeExecCtx(overrides: Partial<ExecutableToolContext> = {}): ExecutableToolContext {
  return {
    signal: new AbortController().signal,
    turnId: 0,
    step: 1,
    toolCallId: 'clock-call-1',
    stepToolCalls: [toolCall('clock-call-1', CLOCK_TOOL_NAME, { action: 'sleep', seconds: 5 })],
    ...overrides,
  };
}

describe('P0-4 Clock tool (now + interruptible sleep + anti-polling guards)', () => {
  const activeContexts: TestAgentContext[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (activeContexts.length > 0) {
      await activeContexts.pop()?.dispose();
    }
    vi.restoreAllMocks();
  });

  function createClockHarness(options?: {
    scope?: { agentId: string; parentAgentId?: string; isBranch?: boolean };
    goalActive?: boolean;
    tasks?: AgentTaskInfo[];
    pendingWakeNotification?: boolean;
    pendingRequestKinds?: readonly string[];
    hasReadyPending?: boolean;
    nowIso?: string;
    timeZone?: string;
  }) {
    const taskWork = new Emitter<void>();
    const loopWork = new Emitter<void>();
    const eventListeners = new Map<unknown, Set<() => void>>();
    let pendingWake = options?.pendingWakeNotification ?? false;
    let pendingKinds = [...(options?.pendingRequestKinds ?? [])];
    let readyPending = options?.hasReadyPending ?? false;
    let currentTime = new Date(options?.nowIso ?? '2026-12-13T06:20:00.000Z');
    const tasksList = options?.tasks ?? [];

    const taskSpy = {
      list: vi.fn(() => tasksList),
      hasPendingWakeNotification: vi.fn(() => pendingWake),
      onDidChangeWork: taskWork.event,
      wait: vi.fn(),
      markTasksDeliveredViaWait: vi.fn(),
      suppressTerminalNotification: vi.fn(),
      stop: vi.fn(),
    };
    const loopSpy = {
      status: vi.fn(() => ({
        state: 'running' as const,
        pendingRequestKinds: pendingKinds,
      })),
      onDidChangeWork: loopWork.event,
    };
    const promptSpy = {
      hasReadyPending: vi.fn(() => readyPending),
    };
    const busSpy = {
      subscribe: vi.fn((eventType: unknown, handler: () => void) => {
        const set = eventListeners.get(eventType) ?? new Set<() => void>();
        set.add(handler);
        eventListeners.set(eventType, set);
        return {
          dispose: () => {
            set.delete(handler);
          },
        };
      }),
    };
    const clock = new ClockTool(
      {
        _serviceBrand: undefined,
        now: () => new Date(currentTime.getTime()),
        timeZone: () => options?.timeZone ?? 'Asia/Singapore',
      },
      {
        _serviceBrand: undefined,
        scope: (subKey?: string) => (subKey === undefined ? 'main' : `main:${subKey}`),
        agentId: options?.scope?.agentId ?? 'main',
        parentAgentId: options?.scope?.parentAgentId,
        isBranch: options?.scope?.isBranch,
      },
      liveRef({
        getGoal: () => ({ goal: options?.goalActive ? { status: 'active' } : undefined }),
      } as never),
      liveRef({
        isToolActive: () => true,
      } as never),
      liveRef(taskSpy as never),
      liveRef(loopSpy as never),
      liveRef(promptSpy as never),
      liveRef(busSpy as never),
    );

    return {
      clock,
      taskSpy,
      loopSpy,
      promptSpy,
      busSpy,
      setPendingWake: (value: boolean) => {
        pendingWake = value;
        taskWork.fire();
      },
      setPendingRequestKinds: (kinds: string[]) => {
        pendingKinds = kinds;
        loopWork.fire();
      },
      setReadyPending: (value: boolean, emitEvent = true) => {
        readyPending = value;
        if (emitEvent) {
          for (const handler of eventListeners.get(PromptQueued) ?? []) {
            handler();
          }
        }
      },
      advanceClockMs: (ms: number) => {
        currentTime = new Date(currentTime.getTime() + ms);
      },
      activeListenerCount: () => {
        let total = taskWork.listenerCount + loopWork.listenerCount;
        for (const set of eventListeners.values()) total += set.size;
        return total;
      },
    };
  }

  it('implements action=now, strict parameter bounds (0, 1, 3600, 3601, float), permission policy, and >15s sleep without detach', async () => {
    vi.useFakeTimers();
    const policy = new DefaultToolApprovePermissionPolicyService();
    expect(policy.evaluate({
      toolCall: { id: 'c1', name: CLOCK_TOOL_NAME, arguments: '{"action":"now"}' },
      args: { action: 'now' },
      execution: { description: 'Reading current time', approvalRule: CLOCK_TOOL_NAME, execute: async () => ({ isError: false, output: '' }) },
    } as never)).toEqual({ kind: 'approve' });
    expect(policy.evaluate({
      toolCall: { id: 'c2', name: CLOCK_TOOL_NAME, arguments: '{"action":"sleep","seconds":5}' },
      args: { action: 'sleep', seconds: 5 },
      execution: { description: 'Sleeping for 5s', approvalRule: CLOCK_TOOL_NAME, execute: async () => ({ isError: false, output: '' }) },
    } as never)).toBeUndefined();

    const harness = createClockHarness();
    const nowExec = harness.clock.resolveExecution({ action: 'now' });
    expect('isError' in nowExec).toBe(false);
    if ('isError' in nowExec) return;
    expect(nowExec.foregroundPolicy).toBe('instant');
    const nowRes = await nowExec.execute(makeExecCtx());
    expect(nowRes.isError).toBe(false);
    const nowData = JSON.parse(outputText(nowRes.output)) as ClockNowOutput;
    expect(nowData.utc).toBe('2026-12-13T06:20:00.000Z');
    expect(nowData.timezone).toBe('Asia/Singapore');
    expect(nowData.local_time).toContain('2026-12-13');

    const extraArgNow = harness.clock.resolveExecution({ action: 'now', seconds: 1 } as never);
    expect('isError' in extraArgNow && extraArgNow.isError).toBe(true);

    const zeroExec = harness.clock.resolveExecution({ action: 'sleep', seconds: 0 });
    expect('isError' in zeroExec && zeroExec.isError).toBe(true);
    if ('isError' in zeroExec && zeroExec.isError) expect(outputText(zeroExec.output)).toContain('action: "now"');

    const floatExec = harness.clock.resolveExecution({ action: 'sleep', seconds: 1.5 });
    expect('isError' in floatExec && floatExec.isError).toBe(true);

    const overMaxExec = harness.clock.resolveExecution({ action: 'sleep', seconds: 3601 });
    expect('isError' in overMaxExec && overMaxExec.isError).toBe(true);
    if ('isError' in overMaxExec && overMaxExec.isError) expect(outputText(overMaxExec.output)).toContain('Cron');

    const minExec = harness.clock.resolveExecution({ action: 'sleep', seconds: 1 });
    expect('isError' in minExec).toBe(false);
    if ('isError' in minExec) return;
    expect(minExec.foregroundPolicy).toBe('steerable_wait');
    const minPromise = minExec.execute(makeExecCtx());
    harness.advanceClockMs(1000);
    await vi.advanceTimersByTimeAsync(1000);
    const minResult = JSON.parse(outputText((await minPromise).output)) as ClockSleepOutput;
    expect(minResult).toMatchObject({
      status: 'completed',
      reason: 'elapsed',
      requested_ms: 1000,
      elapsed_ms: 1000,
    });

    const over15Exec = harness.clock.resolveExecution({ action: 'sleep', seconds: 30 });
    if ('isError' in over15Exec) return;
    const over15Promise = over15Exec.execute(makeExecCtx());
    await vi.advanceTimersByTimeAsync(15_000);
    harness.advanceClockMs(30_000);
    await vi.advanceTimersByTimeAsync(15_000);
    const over15Result = JSON.parse(outputText((await over15Promise).output)) as ClockSleepOutput;
    expect(over15Result).toMatchObject({
      status: 'completed',
      reason: 'elapsed',
      requested_ms: 30_000,
      elapsed_ms: 30_000,
    });

    const maxExec = harness.clock.resolveExecution({ action: 'sleep', seconds: 3600 });
    if ('isError' in maxExec) return;
    const maxPromise = maxExec.execute(makeExecCtx());
    await vi.advanceTimersByTimeAsync(3_600_000);
    const maxResult = JSON.parse(outputText((await maxPromise).output)) as ClockSleepOutput;
    expect(maxResult.status).toBe('completed');
    expect(maxResult.requested_ms).toBe(3_600_000);
    expect(harness.activeListenerCount()).toBe(0);
  });

  it('wakes on pre-existing pending, live task_notification, steer, ready user_input, pause, hard abort, and obeys same-tick priority with full cleanup', async () => {
    vi.useFakeTimers();

    const prePending = createClockHarness({ pendingWakeNotification: true });
    const exec1 = prePending.clock.resolveExecution({ action: 'sleep', seconds: 30 });
    if ('isError' in exec1) return;
    const res1 = JSON.parse(outputText((await exec1.execute(makeExecCtx())).output)) as ClockSleepOutput;
    expect(res1).toMatchObject({ status: 'interrupted', reason: 'task_notification', elapsed_ms: 0 });
    expect(prePending.activeListenerCount()).toBe(0);

    const liveTask = createClockHarness();
    const exec2 = liveTask.clock.resolveExecution({ action: 'sleep', seconds: 30 });
    if ('isError' in exec2) return;
    const p2 = exec2.execute(makeExecCtx());
    await vi.advanceTimersByTimeAsync(7284);
    liveTask.advanceClockMs(7284);
    liveTask.setPendingWake(true);
    const res2 = JSON.parse(outputText((await p2).output)) as ClockSleepOutput;
    expect(res2).toMatchObject({
      status: 'interrupted',
      reason: 'task_notification',
      requested_ms: 30_000,
      elapsed_ms: 7284,
    });
    expect(liveTask.taskSpy.wait).not.toHaveBeenCalled();
    expect(liveTask.taskSpy.markTasksDeliveredViaWait).not.toHaveBeenCalled();
    expect(liveTask.taskSpy.suppressTerminalNotification).not.toHaveBeenCalled();
    expect(liveTask.taskSpy.stop).not.toHaveBeenCalled();
    expect(liveTask.activeListenerCount()).toBe(0);

    const steerHarness = createClockHarness();
    const steerCtrl = new AbortController();
    const exec3 = steerHarness.clock.resolveExecution({ action: 'sleep', seconds: 30 });
    if ('isError' in exec3) return;
    const p3 = exec3.execute(makeExecCtx({ steerSignal: steerCtrl.signal }));
    await vi.advanceTimersByTimeAsync(2000);
    steerCtrl.abort();
    const res3 = JSON.parse(outputText((await p3).output)) as ClockSleepOutput;
    expect(res3).toMatchObject({ status: 'interrupted', reason: 'steer', elapsed_ms: 2000 });

    const userHarness = createClockHarness();
    const exec4 = userHarness.clock.resolveExecution({ action: 'sleep', seconds: 30 });
    if ('isError' in exec4) return;
    const p4 = exec4.execute(makeExecCtx());
    await vi.advanceTimersByTimeAsync(1000);
    userHarness.setReadyPending(false, true);
    await vi.advanceTimersByTimeAsync(1500);
    userHarness.setReadyPending(true, true);
    const res4 = JSON.parse(outputText((await p4).output)) as ClockSleepOutput;
    expect(res4).toMatchObject({ status: 'interrupted', reason: 'user_input', elapsed_ms: 2500 });

    const pauseHarness = createClockHarness();
    const pauseCtrl = new AbortController();
    const exec5 = pauseHarness.clock.resolveExecution({ action: 'sleep', seconds: 30 });
    if ('isError' in exec5) return;
    const p5 = exec5.execute(makeExecCtx({ executionPauseSignal: pauseCtrl.signal }));
    await vi.advanceTimersByTimeAsync(500);
    pauseCtrl.abort();
    const res5 = JSON.parse(outputText((await p5).output)) as ClockSleepOutput;
    expect(res5).toMatchObject({ status: 'interrupted', reason: 'execution_paused', elapsed_ms: 500 });

    const abortHarness = createClockHarness();
    const abortCtrl = new AbortController();
    const exec6 = abortHarness.clock.resolveExecution({ action: 'sleep', seconds: 30 });
    if ('isError' in exec6) return;
    const p6 = exec6.execute(makeExecCtx({ signal: abortCtrl.signal }));
    await vi.advanceTimersByTimeAsync(300);
    abortCtrl.abort();
    await expect(p6).rejects.toSatisfy((error: unknown) => isAbortError(error));
    expect(abortHarness.activeListenerCount()).toBe(0);

    const priorityHarness = createClockHarness({
      pendingWakeNotification: true,
      hasReadyPending: true,
    });
    const abortP = new AbortController();
    const pauseP = new AbortController();
    const steerP = new AbortController();
    abortP.abort();
    pauseP.abort();
    steerP.abort();
    const exec7 = priorityHarness.clock.resolveExecution({ action: 'sleep', seconds: 10 });
    if ('isError' in exec7) return;
    await expect(exec7.execute(makeExecCtx({
      signal: abortP.signal,
      executionPauseSignal: pauseP.signal,
      steerSignal: steerP.signal,
    }))).rejects.toSatisfy((error: unknown) => isAbortError(error));

    const resPauseWins = JSON.parse(outputText((await exec7.execute(makeExecCtx({
      executionPauseSignal: pauseP.signal,
      steerSignal: steerP.signal,
    }))).output)) as ClockSleepOutput;
    expect(resPauseWins.reason).toBe('execution_paused');

    const resSteerWins = JSON.parse(outputText((await exec7.execute(makeExecCtx({
      steerSignal: steerP.signal,
    }))).output)) as ClockSleepOutput;
    expect(resSteerWins.reason).toBe('steer');

    const resTaskWins = JSON.parse(outputText((await exec7.execute(makeExecCtx())).output)) as ClockSleepOutput;
    expect(resTaskWins.reason).toBe('task_notification');

    const sameTickHarness = createClockHarness();
    setTimeout(() => {
      sameTickHarness.setPendingRequestKinds(['task_notification']);
    }, 5000);
    const exec8 = sameTickHarness.clock.resolveExecution({ action: 'sleep', seconds: 5 });
    if ('isError' in exec8) return;
    const p8 = exec8.execute(makeExecCtx());
    await vi.advanceTimersByTimeAsync(5000);
    const res8 = JSON.parse(outputText((await p8).output)) as ClockSleepOutput;
    expect(res8).toMatchObject({ status: 'interrupted', reason: 'task_notification' });
  });

  it('enforces exclusivity and caller/task-type anti-polling matrix (main, branch, goal, subagent, service, suppressed, terminal)', async () => {
    vi.useFakeTimers();

    const nonExclusive = createClockHarness();
    const execNonExcl = nonExclusive.clock.resolveExecution({ action: 'sleep', seconds: 5 });
    if ('isError' in execNonExcl) return;
    const nonExclRes = await execNonExcl.execute(makeExecCtx({
      stepToolCalls: [
        toolCall('agent-run-1', 'AgentRun', {}),
        toolCall('clock-call-1', CLOCK_TOOL_NAME, { action: 'sleep', seconds: 5 }),
      ],
    }));
    expect(nonExclRes.isError).toBe(true);

    const cases: Array<{
      name: string;
      scope: { agentId: string; parentAgentId?: string; isBranch?: boolean };
      goalActive?: boolean;
      tasks: AgentTaskInfo[];
      shouldReject: boolean;
    }> = [
      {
        name: 'main outside goal with running detached agent',
        scope: { agentId: 'main' },
        tasks: [makeTaskInfo({ kind: 'agent', status: 'running', detached: true })],
        shouldReject: true,
      },
      {
        name: 'main outside goal with running detached finite process',
        scope: { agentId: 'main' },
        tasks: [makeTaskInfo({ kind: 'process', lifetime: 'finite', status: 'running', detached: true })],
        shouldReject: true,
      },
      {
        name: 'main outside goal with running detached media task',
        scope: { agentId: 'main' },
        tasks: [makeTaskInfo({ kind: 'media', lifetime: 'finite', status: 'running', detached: true })],
        shouldReject: true,
      },
      {
        name: 'branch outside goal with running detached agent',
        scope: { agentId: 'branch-1', isBranch: true },
        tasks: [makeTaskInfo({ kind: 'agent', status: 'running', detached: true })],
        shouldReject: true,
      },
      {
        name: 'main outside goal with long-lived service',
        scope: { agentId: 'main' },
        tasks: [makeTaskInfo({ kind: 'process', lifetime: 'service', status: 'running', detached: true })],
        shouldReject: false,
      },
      {
        name: 'main outside goal with notification-suppressed task',
        scope: { agentId: 'main' },
        tasks: [makeTaskInfo({ kind: 'agent', status: 'running', detached: true, terminalNotificationSuppressed: true })],
        shouldReject: false,
      },
      {
        name: 'main outside goal with terminal task',
        scope: { agentId: 'main' },
        tasks: [makeTaskInfo({ kind: 'agent', status: 'completed', detached: true })],
        shouldReject: false,
      },
      {
        name: 'main outside goal with non-detached foreground task',
        scope: { agentId: 'main' },
        tasks: [makeTaskInfo({ kind: 'process', lifetime: 'finite', status: 'running', detached: false })],
        shouldReject: false,
      },
      {
        name: 'main inside active goal mode with running detached agent',
        scope: { agentId: 'main' },
        goalActive: true,
        tasks: [makeTaskInfo({ kind: 'agent', status: 'running', detached: true })],
        shouldReject: false,
      },
      {
        name: 'subagent with running detached child task',
        scope: { agentId: 'sub-1', parentAgentId: 'main' },
        tasks: [makeTaskInfo({ kind: 'agent', status: 'running', detached: true })],
        shouldReject: false,
      },
    ];

    for (const entry of cases) {
      const harness = createClockHarness({
        scope: entry.scope,
        goalActive: entry.goalActive,
        tasks: entry.tasks,
      });
      const exec = harness.clock.resolveExecution({ action: 'sleep', seconds: 2 });
      if ('isError' in exec) throw new Error(`unexpected error for ${entry.name}`);
      const promise = exec.execute(makeExecCtx());
      if (!entry.shouldReject) {
        await vi.advanceTimersByTimeAsync(2000);
      }
      const res = await promise;
      expect(res.isError, entry.name).toBe(entry.shouldReject);
    }
  });

  it('excludes Clock from modelSteering coalesced steps and todo continuity workStepOrdinal', () => {
    const history: ContextMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: [{ type: 'text', text: 'Wait for external build' }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
      {
        id: 'a1',
        role: 'assistant',
        content: [],
        toolCalls: [toolCall('c-clock', CLOCK_TOOL_NAME, { action: 'sleep', seconds: 5 })],
      },
      {
        id: 't1',
        role: 'tool',
        toolCallId: 'c-clock',
        content: [{ type: 'text', text: '{"status":"completed","reason":"elapsed","requested_ms":5000,"elapsed_ms":5000}' }],
        toolCalls: [],
      },
    ];
    expect(countCoalescedSteps(history, 0)).toBe(0);

    let clockState = initialContinuityClock();
    clockState = advanceContinuityClock(clockState, new ContextAppendLoopEvent({
      event: {
        type: 'tool.call',
        uuid: 'u-call',
        turnId: '0',
        step: 1,
        stepUuid: 's1',
        toolCallId: 'c-clock',
        name: CLOCK_TOOL_NAME,
        args: { action: 'sleep', seconds: 5 },
      },
    }));
    clockState = advanceContinuityClock(clockState, new ContextAppendLoopEvent({
      event: {
        type: 'tool.result',
        parentUuid: 'u-call',
        toolCallId: 'c-clock',
        result: { output: '{"status":"completed"}' },
      },
    }));
    clockState = advanceContinuityClock(clockState, new ContextAppendLoopEvent({
      event: {
        type: 'step.end',
        uuid: 's1',
        turnId: '0',
        step: 1,
        finishReason: 'tool_use',
      },
    }));
    expect(clockState.workStepOrdinal).toBe(0);

    let observedStep = -1;
    todoListStaleReminder({
      active: true,
      history,
      todos: [{ title: 'Wait', status: 'in_progress' }],
      onDecision: (decision) => {
        observedStep = decision.workStepOrdinal;
      },
    });
    expect(observedStep).toBe(0);
  });

  it.each(['process', 'agent', 'prompt'])('wakes for a %s and delivers exactly one receipt', async (kind) => {
    const sleeping = Promise.withResolvers<void>();
    let step = 0;
    const ctx = testAgent(
      {
        generate: async (_provider, _system, _tools, _history, callbacks) => {
          step += 1;
          if (step === 1) {
            const call = toolCall('call-clock-real', CLOCK_TOOL_NAME, { action: 'sleep', seconds: 30 });
            await callbacks?.onMessagePart?.(call);
            return {
              id: 'msg-clock-1',
              message: { role: 'assistant', content: [], toolCalls: [call] },
              usage: { inputOther: 100, output: 15, inputCacheRead: 0, inputCacheCreation: 0 },
              finishReason: 'tool_calls',
              rawFinishReason: 'tool_calls',
            };
          }
          const text = { type: 'text' as const, text: 'Observed notification after sleep.' };
          await callbacks?.onMessagePart?.(text);
          return {
            id: `msg-clock-${String(step)}`,
            message: { role: 'assistant', content: [text], toolCalls: [] },
            usage: { inputOther: 150, output: 15, inputCacheRead: 0, inputCacheCreation: 0 },
            finishReason: 'completed',
            rawFinishReason: 'stop',
          };
        },
      },
      permissionModeServices('yolo'),
    );
    activeContexts.push(ctx);
    ctx.configure({ tools: ['Clock', 'TaskList', 'TaskOutput', 'TaskStop'] });
    await ctx.ready;

    const tasks = ctx.get(IAgentTaskService);
    const original = tasks.hasPendingWakeNotification!.bind(tasks);
    vi.spyOn(tasks, 'hasPendingWakeNotification').mockImplementation(() => {
      if (step === 1 && ctx.get(IAgentContextMemoryService).get().at(-1)?.toolCalls.some(call => call.name === 'Clock')) sleeping.resolve();
      return original();
    });
    const input = ctx.rpc.prompt({ input: [{ type: 'text', text: 'Wait briefly for completion.' }] });
    await sleeping.promise;
    expect(tasks.list(false)).toHaveLength(0);
    const marker = 'background-job-done-marker';
    let taskId: string | undefined;
    let promptCompletion: Promise<unknown> | undefined;
    if (kind === 'prompt') {
      const prompt = await ctx.get(IAgentPromptService).enqueue({ waitForLaunch: false,
        message: { role: 'user', content: [{ type: 'text', text: marker }], toolCalls: [], origin: { kind: 'user' } } });
      promptCompletion = prompt.completion;
    } else if (kind === 'process') {
      const proc = await ctx.get(IHostProcessService).spawn(process.execPath, ['-e', `console.log('${marker}')`]);
      taskId = tasks.registerTask(new ProcessTask(proc, 'node', 'External build'), { detached: true });
    } else {
      const child = testAgent();
      activeContexts.push(child);
      await child.ready;
      child.mockNextResponse({ type: 'text', text: marker });
      const controller = new AbortController();
      const run = await runAgentTurn({ id: 'agent-child', accessor: { get: child.get.bind(child) } },
        { kind: 'prompt', prompt: 'Report the result.' }, { signal: controller.signal });
      const completion = run.completion.then(result => ({ result: result.summary }));
      taskId = tasks.registerTask(new SubagentTask({ agentId: 'agent-child', profileName: 'coder', completion },
        'Background worker', controller), { detached: true });
    }
    await input;
    if (promptCompletion) await promptCompletion;
    else await ctx.untilTurnEnd();
    await ctx.get(IAgentLoopService).settled();

    const clockToolResult = ctx
      .get(IAgentContextMemoryService)
      .get()
      .find((m) => m.role === 'tool' && m.toolCallId === 'call-clock-real');
    expect(clockToolResult).toBeDefined();
    const clockResultText = clockToolResult!.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(JSON.parse(clockResultText)).toMatchObject({
      status: 'interrupted',
      reason: kind === 'prompt' ? 'user_input' : 'task_notification',
      requested_ms: 30_000,
    });
    expect(tasks.list(false)).toMatchObject(kind === 'prompt' ? [] : [{ taskId, kind, status: 'completed' }]);
    const receipts = ctx.get(IAgentContextMemoryService).get().filter(m => m.role === 'user' &&
      m.content.some(p => p.type === 'text' && p.text.includes(marker)));
    expect(receipts).toHaveLength(1);
  });
});
