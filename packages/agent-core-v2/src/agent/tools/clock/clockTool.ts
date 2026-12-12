import { ref, type LiveRef } from '#/_base/di/instantiation';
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
  CLOCK_MAX_SLEEP_SECONDS,
  CLOCK_MIN_SLEEP_SECONDS,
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
    if (typeof input === 'object' && input !== null && 'action' in input && input.action === 'sleep') {
      const invalidSleep = validateSleepSeconds('seconds' in input ? input.seconds : undefined);
      if (invalidSleep !== undefined) {
        return { isError: true, output: invalidSleep };
      }
    }
    const parsed = ClockInputSchema.safeParse(input);
    if (!parsed.success) {
      return { isError: true, output: parsed.error.message };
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
    if (
      ctx.stepToolCalls !== undefined &&
      (ctx.stepToolCalls.length !== 1 || ctx.stepToolCalls[0]?.id !== ctx.toolCallId)
    ) {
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

    return new Promise<ToolResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanups: Array<() => void> = [];

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        for (const dispose of cleanups.splice(0)) {
          dispose();
        }
      };

      const finishAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortReason(ctx.signal));
      };

      const finishInterrupted = (reason: ClockSleepInterruptReason): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(buildOutput('interrupted', reason));
      };

      const finishCompleted = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(buildOutput('completed', 'elapsed'));
      };

      const checkWake = (): boolean => {
        const wake = this.detectSleepWake(ctx);
        if (wake === undefined) return false;
        if (wake.kind === 'abort') {
          finishAbort();
        } else {
          finishInterrupted(wake.reason);
        }
        return true;
      };

      const onWakeEvent = (): void => {
        checkWake();
      };

      const addAbortListener = (signal: AbortSignal | undefined): void => {
        if (signal === undefined) return;
        signal.addEventListener('abort', onWakeEvent, { once: true });
        cleanups.push(() => signal.removeEventListener('abort', onWakeEvent));
      };

      addAbortListener(ctx.signal);
      addAbortListener(ctx.executionPauseSignal);
      addAbortListener(ctx.steerSignal);

      const tasks = this.tasks?.current;
      if (tasks?.onDidChangeWork !== undefined) {
        const sub = tasks.onDidChangeWork(onWakeEvent);
        cleanups.push(() => sub.dispose());
      }
      const loop = this.loop?.current;
      if (loop?.onDidChangeWork !== undefined) {
        const sub = loop.onDidChangeWork(onWakeEvent);
        cleanups.push(() => sub.dispose());
      }
      const bus = this.eventBus?.current;
      if (bus !== undefined) {
        const subs = [
          bus.subscribe(PromptQueued, onWakeEvent),
          bus.subscribe(PromptTimingChanged, onWakeEvent),
          bus.subscribe(PromptSteerAccepted, onWakeEvent),
          bus.subscribe(PromptReplaced, onWakeEvent),
          bus.subscribe(PromptMoved, onWakeEvent),
          bus.subscribe(PromptDeliveryReasonChanged, onWakeEvent),
        ];
        for (const sub of subs) {
          cleanups.push(() => {
            void sub.dispose();
          });
        }
      }

      if (checkWake()) return;

      timer = setTimeout(() => {
        timer = undefined;
        if (checkWake()) return;
        finishCompleted();
      }, requestedMs);
    });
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

function validateSleepSeconds(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return `Clock sleep requires an integer seconds value between ${String(CLOCK_MIN_SLEEP_SECONDS)} and ${String(CLOCK_MAX_SLEEP_SECONDS)}.`;
  }
  if (value === 0) {
    return 'Clock sleep does not accept seconds: 0. Use Clock({ action: "now" }) to read the current time.';
  }
  if (value < CLOCK_MIN_SLEEP_SECONDS) {
    return `Clock sleep requires seconds >= ${String(CLOCK_MIN_SLEEP_SECONDS)}.`;
  }
  if (value > CLOCK_MAX_SLEEP_SECONDS) {
    return `Clock sleep is capped at ${String(CLOCK_MAX_SLEEP_SECONDS)} seconds (1 hour). Use Cron for longer waits or recurring schedules.`;
  }
  return undefined;
}

function formatLocalTime(date: Date, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZoneName: 'shortOffset',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((part) => part.type === type)?.value ?? '';
    const hour = get('hour') === '24' ? '00' : get('hour');
    const offset = get('timeZoneName');
    const formatted = `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}:${get('second')}`;
    return offset ? `${formatted} ${offset}` : formatted;
  } catch {
    return date.toISOString();
  }
}

registerAgentToolService(IClockTool, ClockTool, {
  name: CLOCK_TOOL_NAME,
  domain: 'clock',
});
