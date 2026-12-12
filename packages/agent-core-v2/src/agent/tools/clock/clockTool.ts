import { ref, type LiveRef } from '#/_base/di/instantiation';
import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { abortReason } from '#/_base/utils/abort';
import { IAgentGoalService } from '#/agent/goal/goal';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import {
  PromptDeliveryReasonChanged,
  PromptMoved,
  PromptQueued,
  PromptReplaced,
  PromptSteerAccepted,
  PromptTimingChanged,
} from '#/agent/prompt/promptService';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { resolveForegroundCallerPolicy } from '#/agent/task/foregroundPolicy';
import { IAgentTaskService, timingBlockerScope } from '#/agent/task/task';
import { TERMINAL_STATUSES } from '#/agent/task/types';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';
import { IEventBus } from '#/app/event/eventBus';
import { IHostClock } from '#/os/interface/hostClock';
import { toInputJsonSchema } from '#/tool/input-schema';
import type { ExecutableToolContext, ToolExecution, ToolResult } from '#/tool/toolContract';

import {
  CLOCK_TOOL_NAME,
  ClockInputSchema,
  IClockTool,
  type ClockInput,
  type ClockNowOutput,
  type ClockSleepInterruptReason,
  type ClockSleepOutput,
} from './clock';
import DESCRIPTION from './clock.md?raw';

type SleepWake =
  | { readonly kind: 'abort' }
  | { readonly kind: 'interrupted'; readonly reason: ClockSleepInterruptReason };

export class ClockTool implements IClockTool {
  declare readonly _serviceBrand: undefined;
  readonly name = CLOCK_TOOL_NAME;
  readonly foregroundPolicy = 'instant' as const;
  readonly description: string = DESCRIPTION;
  readonly parameters: Record<string, unknown> = toInputJsonSchema(ClockInputSchema);

  constructor(
    @IHostClock private readonly clock: IHostClock,
    @IAgentScopeContext private readonly scope: IAgentScopeContext,
    @ref(IAgentGoalService) private readonly goals?: LiveRef<IAgentGoalService>,
    @ref(IAgentToolPolicyService) private readonly toolPolicy?: LiveRef<IAgentToolPolicyService>,
    @ref(IAgentTaskService) private readonly tasks?: LiveRef<IAgentTaskService>,
    @ref(IAgentLoopService) private readonly loop?: LiveRef<IAgentLoopService>,
    @ref(IAgentPromptService) private readonly prompts?: LiveRef<IAgentPromptService>,
    @ref(IEventBus) private readonly eventBus?: LiveRef<IEventBus>,
  ) {}

  resolveExecution(input: ClockInput): ToolExecution {
    const parsed = ClockInputSchema.safeParse(input);
    if (!parsed.success) {
      return { isError: true, output: parsed.error.issues.map(issue => issue.message).join(' ') };
    }
    if (parsed.data.action === 'now') {
      return {
        description: 'Reading current time',
        approvalRule: this.name,
        foregroundPolicy: 'instant',
        matchesRule: (rule) => rule === 'now',
        execute: async () => this.executeNow(),
      };
    }
    const seconds = parsed.data.seconds;
    return {
      description: `Sleeping for ${String(seconds)}s`,
      approvalRule: this.name,
      foregroundPolicy: 'steerable_wait',
      matchesRule: (rule) => rule === 'sleep',
      execute: (ctx) => this.executeSleep(seconds, ctx),
    };
  }

  private executeNow(): ToolResult {
    const now = this.clock.now();
    const timezone = this.clock.timeZone();
    const output: ClockNowOutput = {
      utc: now.toISOString(),
      timezone,
      local_time: formatLocalTime(now, timezone),
    };
    return {
      isError: false,
      allowsTurnEndWithSendMessage: true,
      output: JSON.stringify(output),
    };
  }

  private async executeSleep(seconds: number, ctx: ExecutableToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) throw abortReason(ctx.signal);
    if (ctx.stepToolCalls?.length !== 1 || ctx.stepToolCalls[0]?.id !== ctx.toolCallId) {
      return {
        isError: true,
        output: 'Clock sleep must be the only tool call in its step. Do not combine Clock sleep with AgentRun, Bash, or other tool calls in the same response.',
      };
    }

    const callerPolicy = resolveForegroundCallerPolicy({
      scope: this.scope,
      goals: this.goals?.current,
      toolPolicy: this.toolPolicy?.current,
      callerKind: 'model',
    });
    if (callerPolicy.mainOutsideGoal) {
      const blockingTasks = (this.tasks?.current?.list(true) ?? []).filter(
        (task) =>
          !TERMINAL_STATUSES.has(task.status) &&
          task.detached !== false &&
          task.terminalNotificationSuppressed !== true &&
          timingBlockerScope(task) !== undefined,
      );
      if (blockingTasks.length > 0) {
        const summary = blockingTasks
          .map((task) => `${task.taskId} (${task.kind})`)
          .join(', ');
        return {
          isError: true,
          output: `Cannot use Clock sleep outside goal mode while automatically notifying background task(s) are active: ${summary}. Continue independent work, or end your turn normally to wait for their automatic completion notification.`,
        };
      }
    }

    const requestedMs = seconds * 1000;
    const startMonotonicMs = performance.now();
    const buildOutput = (
      status: ClockSleepOutput['status'],
      reason: ClockSleepOutput['reason'],
    ): ToolResult => {
      const elapsedMs = Math.max(0, Math.round(performance.now() - startMonotonicMs));
      const payload: ClockSleepOutput = {
        status,
        reason,
        requested_ms: requestedMs,
        elapsed_ms: elapsedMs,
        current_time: this.clock.now().toISOString(),
      };
      return {
        isError: false,
        allowsTurnEndWithSendMessage: true,
        output: JSON.stringify(payload),
      };
    };

    const listeners = new DisposableStore();
    const wake = Promise.withResolvers<SleepWake | undefined>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onWake = (): void => {
      const reason = this.detectSleepWake(ctx);
      if (reason) wake.resolve(reason);
    };
    try {
      for (const signal of [ctx.signal, ctx.executionPauseSignal, ctx.steerSignal]) {
        if (!signal) continue;
        signal.addEventListener('abort', onWake, { once: true });
        listeners.add(toDisposable(() => signal.removeEventListener('abort', onWake)));
      }
      this.tasks?.current?.onDidChangeWork?.(onWake, undefined, listeners);
      this.loop?.current?.onDidChangeWork?.(onWake, undefined, listeners);
      const bus = this.eventBus?.current;
      if (bus) {
        listeners.add(bus.subscribe(PromptQueued, onWake));
        listeners.add(bus.subscribe(PromptTimingChanged, onWake));
        listeners.add(bus.subscribe(PromptSteerAccepted, onWake));
        listeners.add(bus.subscribe(PromptReplaced, onWake));
        listeners.add(bus.subscribe(PromptMoved, onWake));
        listeners.add(bus.subscribe(PromptDeliveryReasonChanged, onWake));
      }
      const pending = this.detectSleepWake(ctx);
      if (pending) wake.resolve(pending);
      else timer = setTimeout(() => wake.resolve(undefined), requestedMs);
      const first = await wake.promise;
      const reason = this.detectSleepWake(ctx) ?? first;
      if (reason?.kind === 'abort') throw abortReason(ctx.signal);
      return reason ? buildOutput('interrupted', reason.reason) : buildOutput('completed', 'elapsed');
    } finally {
      clearTimeout(timer);
      await listeners.dispose();
    }
  }

  private detectSleepWake(ctx: ExecutableToolContext): SleepWake | undefined {
    if (ctx.signal.aborted) {
      return { kind: 'abort' };
    }
    if (ctx.executionPauseSignal?.aborted === true) {
      return { kind: 'interrupted', reason: 'execution_paused' };
    }
    if (ctx.steerSignal?.aborted === true) {
      return { kind: 'interrupted', reason: 'steer' };
    }
    if (
      this.tasks?.current?.hasPendingWakeNotification?.() === true ||
      this.loop?.current?.status().pendingRequestKinds?.includes('task_notification') === true
    ) {
      return { kind: 'interrupted', reason: 'task_notification' };
    }
    if (this.prompts?.current?.hasReadyPending() === true) {
      return { kind: 'interrupted', reason: 'user_input' };
    }
    return undefined;
  }
}

function formatLocalTime(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset',
  }).format(date);
}

registerAgentToolService(IClockTool, ClockTool, {
  name: CLOCK_TOOL_NAME,
  domain: 'clock',
});
