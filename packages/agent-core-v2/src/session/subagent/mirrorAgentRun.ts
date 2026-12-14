/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { z } from 'zod';

import type { IAgentScopeHandle } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { toErrorDisplayMessage } from '#/_base/errors/errorMessage';
import {
  isAbortError,
  isSessionCloseCancellation,
  userCancellationReason,
  type CancellationSource,
} from '#/_base/utils/abort';
import { ISessionMetadata, type AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { acknowledgeResumeOutcome } from '#/session/dispatch/resume';
import { IAgentActivityView } from '#/agent/activityView/activityView';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IAgentProfileService } from '#/agent/profile/profile';
import { isProviderRateLimitError } from '#/kosong/contract/errors';
import { type TokenUsage } from '#/kosong/contract/usage';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import type { SubagentCreatedEvent } from '#/app/telemetry/events';
import { Event2, registerEvent2Class } from '#/app/event/event2';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { IAgentCollaborationMessagingService } from '#/session/agentCollaboration/messageMailbox';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentTaskService } from '#/agent/task/task';
import { SESSION_CLOSED_REASON } from '#/agent/task/types';
import { AGENT_SEND_CONTINUED } from '#/agent/tools/agent/subagent-task';
import { IWireService } from '#/wire/wire';

import { type AgentRunHandle, ISessionSubagentService } from './subagent';

export interface SubagentSpawnedPayload {
  readonly subagentId: string;
  readonly subagentName: string;
  readonly name?: string;
  readonly parentToolCallId: string;
  readonly parentToolCallUuid?: string;
  readonly parentAgentId?: string;
  readonly callerAgentId?: string;
  readonly description?: string;
  readonly userLabel?: string;
  readonly runInBackground: boolean;
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly taskId?: string;
}

const subagentSpawnedSchema: z.ZodType<SubagentSpawnedPayload> = z.object({
  subagentId: z.string(),
  subagentName: z.string(),
  name: z.string().optional(),
  parentToolCallId: z.string(),
  parentToolCallUuid: z.string().optional(),
  parentAgentId: z.string().optional(),
  callerAgentId: z.string().optional(),
  description: z.string().optional(),
  userLabel: z.string().optional(),
  runInBackground: z.boolean(),
  model: z.string().optional(),
  thinkingEffort: z.string().optional(),
  thinkingEffortExplicit: z.boolean().optional(),
  executorId: z.string().optional(),
  executorProtocol: z.string().optional(),
  taskId: z.string().optional(),
});

export class SubagentSpawned extends Event2<SubagentSpawnedPayload> {
  static override readonly type = 'subagent.spawned';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = subagentSpawnedSchema;
}
export interface SubagentSpawned extends SubagentSpawnedPayload {}
registerEvent2Class(SubagentSpawned);

export interface SubagentStartedPayload {
  readonly subagentId: string;
  /** The task this run registered under, when the producer knows it. The
   *  subagent id is reused across runs while each run gets its own task, so a
   *  consumer must key lifecycle state by this id rather than by the latest
   *  task seen for the agent. Optional for cross-version tolerance. */
  readonly taskId?: string;
}

const subagentStartedSchema: z.ZodType<SubagentStartedPayload> = z.object({
  subagentId: z.string(),
  taskId: z.string().optional(),
});

export class SubagentStarted extends Event2<SubagentStartedPayload> {
  static override readonly type = 'subagent.started';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = subagentStartedSchema;
}
export interface SubagentStarted extends SubagentStartedPayload {}
registerEvent2Class(SubagentStarted);

export interface SubagentCompletedPayload {
  readonly subagentId: string;
  readonly resultSummary: string;
  readonly usage?: TokenUsage;
  readonly contextTokens?: number;
  /** The task this run registered under (see `SubagentStartedPayload.taskId`).
   *  Optional for cross-version tolerance. */
  readonly taskId?: string;
}

const subagentCompletedSchema: z.ZodType<SubagentCompletedPayload> = z.object({
  subagentId: z.string(),
  resultSummary: z.string(),
  usage: z.custom<TokenUsage>().optional(),
  contextTokens: z.number().optional(),
  taskId: z.string().optional(),
});

export class SubagentCompleted extends Event2<SubagentCompletedPayload> {
  static override readonly type = 'subagent.completed';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = subagentCompletedSchema;
}
export interface SubagentCompleted extends SubagentCompletedPayload {}
registerEvent2Class(SubagentCompleted);

export interface SubagentFailedPayload {
  readonly subagentId: string;
  readonly error: string;
  /** The task this run registered under (see `SubagentStartedPayload.taskId`).
   *  Optional for cross-version tolerance. */
  readonly taskId?: string;
  /** Structured cancellation source distinguishing real session shutdown from explicit user/parent stops. */
  readonly cancelSource?: CancellationSource;
}

const subagentFailedSchema: z.ZodType<SubagentFailedPayload> = z.object({
  subagentId: z.string(),
  error: z.string(),
  taskId: z.string().optional(),
  cancelSource: z.enum(['user', 'session_close']).optional(),
});

export class SubagentFailed extends Event2<SubagentFailedPayload> {
  static override readonly type = 'subagent.failed';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = subagentFailedSchema;
}
export interface SubagentFailed extends SubagentFailedPayload {}
registerEvent2Class(SubagentFailed);

export interface AgentRunSpawnedMeta {
  readonly profileName: string;
  readonly name?: string;
  readonly parentToolCallId?: string;
  readonly parentToolCallUuid?: string;
  readonly description?: string;
  readonly userLabel?: string;
  readonly runInBackground?: boolean;
  readonly model?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly taskId?: string;
}

export interface MirrorAgentRunOptions {
  readonly profileName: string;
  readonly prompt?: string;
  readonly suppressRateLimitFailureEvent?: boolean;
  readonly signal: AbortSignal;
  readonly cancel?: (reason?: unknown) => void;
  readonly deferStarted?: boolean;
  /** Waits for task registration and startup publication before emitting run-specific lifecycle facts. */
  readonly resolveTaskId?: () => string | undefined | Promise<string | undefined>;
}

export function emitAgentRunSpawned(
  requester: IAgentScopeHandle,
  targetAgentId: string,
  meta: AgentRunSpawnedMeta,
): void {
  const childProfile = requester.accessor
    .get(IAgentLifecycleService)
    ?.get(targetAgentId)
    ?.accessor.get(IAgentProfileService);
  void requester.accessor.get(IEventDispatcher)?.dispatch(
    new SubagentSpawned({
      subagentId: targetAgentId,
      subagentName: meta.profileName,
      name: meta.name,
      parentToolCallId: meta.parentToolCallId ?? '',
      parentToolCallUuid: meta.parentToolCallUuid,
      parentAgentId: requester.id,
      callerAgentId: requester.id,
      description: meta.description,
      userLabel: meta.userLabel ?? meta.description,
      runInBackground: meta.runInBackground ?? false,
      model: meta.model,
      thinkingEffort: childProfile?.getEffectiveThinkingLevel(),
      thinkingEffortExplicit: meta.thinkingEffortExplicit ?? childProfile?.data().thinkingEffortExplicit,
      executorId: meta.executorId ?? childProfile?.data().executorId,
      executorProtocol: meta.executorProtocol ?? childProfile?.data().executorProtocol,
      taskId: meta.taskId,
    }),
  );
  childProfile?.republishStatus();
  const telemetryEvent: SubagentCreatedEvent = {
    subagent_name: meta.profileName,
    run_in_background: meta.runInBackground ?? false,
    agent_id: targetAgentId,
    parent_agent_id: requester.id,
    parent_tool_call_id: meta.parentToolCallId ?? '',
    model: meta.model,
  };
  requester.accessor.get(ITelemetryService)?.track2('subagent_created', telemetryEvent);
}

export async function mirrorAgentRun(
  requester: IAgentScopeHandle,
  run: Pick<AgentRunHandle, 'agentId' | 'completion'> & { readonly turn?: AgentRunHandle['turn'] | Promise<AgentRunHandle['turn']> },
  options: MirrorAgentRunOptions,
): Promise<{ summary: string; usage?: TokenUsage; continued?: boolean }> {
  const dispatcher = requester.accessor.get(IEventDispatcher);
  const subagents = requester.accessor.get(ISessionSubagentService);
  const agentLifecycle = requester.accessor.get(IAgentLifecycleService);
  if (options.deferStarted !== true) {
    void dispatcher?.dispatch(
      new SubagentStarted({ subagentId: run.agentId, taskId: await options.resolveTaskId?.() }),
    );
  }
  let finished = false;
  let phaseSubscription: { dispose(): unknown } | undefined;
  const attachPhase = (turn: AgentRunHandle['turn'] | undefined): void => {
    const resolveTaskId = options.resolveTaskId;
    const child = turn === undefined || resolveTaskId === undefined || finished ? undefined : agentLifecycle?.get(run.agentId);
    if (turn === undefined || resolveTaskId === undefined || child === undefined) return;
    phaseSubscription = child.accessor.get(IAgentLoopService)?.hooks?.onWillBeginStep.register(
      `subagent-phase:${run.agentId}:${turn.id}`, async (step, next) => {
        const phase = step.continuedParentPhase;
        if (step.turnId === turn.id && phase !== undefined) {
          const id = await resolveTaskId();
          const tasks = requester.accessor.get(IAgentTaskService);
          const task = id === undefined ? undefined : tasks.getTask(id);
          if (task?.kind === 'agent' && task.status === 'running' && task.detached === true && task.terminalNotificationSuppressed !== true) {
            const key = phase.stepId.replaceAll('-', '');
            try {
              await child.accessor.get(IWireService).flush();
              await tasks.recordCompletedTask({ ...task, taskId: `agent-phase-${key.slice(0, -8)}-${key.slice(-8)}`, status: 'completed', continued: true, endedAt: Date.now(),
                description: `${task.description} — phase completed; child already continued after AgentSend`,
              }, `${AGENT_SEND_CONTINUED}\n\n${phase.summary}`);
            } catch (error) {
              requester.accessor.get(ILogService).error('failed to record continued AgentSend phase', { agentId: run.agentId, stepId: phase.stepId, error });
            }
          }
        }
        await next();
      });
  };
  if (!(run.turn instanceof Promise)) attachPhase(run.turn);
  const turnReady = run.turn instanceof Promise
    ? run.turn.then((turn) => { attachPhase(turn); return turn; }, () => undefined)
    : Promise.resolve(run.turn);
  try {
    if (options.prompt !== undefined && options.signal.aborted) {
      void run.completion.catch(() => {});
      throw options.signal.reason ?? userCancellationReason();
    }
    const completed = await run.completion;
    const summary = await subagents?.adviseReturn?.({
      parentAgentId: requester.id, childAgentId: run.agentId, profileName: options.profileName,
      summary: completed.summary, signal: options.signal,
    }) ?? completed.summary;
    const result = summary === completed.summary ? completed : { ...completed, summary };
    const contextTokens = childContextTokens(agentLifecycle, run.agentId);
    const toolCallCount = childToolCallCount(agentLifecycle, run.agentId);
    const parentSteering = agentLifecycle?.get(run.agentId)?.accessor.get(IAgentProfileService)?.getParentSteering?.();
    const taskId = await options.resolveTaskId?.();
    await recordAgentOutcome(requester, run.agentId, taskId, {
      status: 'completed',
      completedAt: Date.now(),
      resultSummary: result.summary,
      usage: result.usage,
      contextTokens,
      toolCallCount,
      error: undefined,
      cancelSource: undefined,
      parentSteering: parentSteering ?? null,
    });
    await dispatcher?.dispatch(
      new SubagentCompleted({
        subagentId: run.agentId,
        resultSummary: result.summary,
        usage: result.usage,
        contextTokens,
        taskId,
      }),
    );
    subagents?.notifyAgentTaskStopped({
      agentId: run.agentId,
      agentName: options.profileName,
      response: result.summary,
    });
    const turn = await turnReady;
    const continued = turn !== undefined && requester.accessor.get(IAgentCollaborationMessagingService)?.hasOwnedContinuation?.(run.agentId, turn.id);
    return continued === true ? { ...result, continued } : result;
  } catch (error) {
    if (requester.accessor.get(ISessionExecutionControl).isParked(run.agentId)) throw error;
    const cancelled = isAbortError(error) || (options.signal.aborted && error === options.signal.reason);
    const sessionClosed = cancelled && isSessionClosedCancellation(error, options.signal);
    const cancelSource: CancellationSource | undefined = cancelled
      ? (sessionClosed ? 'session_close' : 'user')
      : undefined;
    const taskId = await options.resolveTaskId?.();
    if ((options.deferStarted !== true || taskId !== undefined) && (cancelled || !shouldSuppressFailure(options, error))) {
      const reason = sessionClosed ? SESSION_CLOSED_REASON : cancelled ? 'terminated' : errorMessage(error);
      await recordAgentOutcome(requester, run.agentId, taskId, {
        status: cancelled ? 'cancelled' : 'failed',
        completedAt: Date.now(),
        resultSummary: undefined,
        usage: undefined,
        contextTokens: childContextTokens(agentLifecycle, run.agentId),
        toolCallCount: childToolCallCount(agentLifecycle, run.agentId),
        error: reason,
        cancelSource,
      });
      await dispatcher?.dispatch(
        new SubagentFailed({
          subagentId: run.agentId,
          error: reason,
          taskId,
          cancelSource,
        }),
      );
    }
    throw error;
  } finally {
    finished = true;
    await phaseSubscription?.dispose();
  }
}

async function recordAgentOutcome(
  requester: IAgentScopeHandle,
  agentId: string,
  taskId: string | undefined,
  outcome: Pick<AgentMeta, 'status' | 'completedAt' | 'resultSummary' | 'usage' | 'contextTokens' | 'toolCallCount' | 'error' | 'cancelSource' | 'parentSteering'>,
): Promise<void> {
  try {
    const metadata = requester.accessor.get(ISessionMetadata);
    await metadata.updateAgent(agentId, (current) => acknowledgeResumeOutcome({
      ...current,
      ...outcome,
      contextTokens: outcome.contextTokens ?? current.contextTokens,
      toolCallCount: outcome.toolCallCount ?? current.toolCallCount,
      taskId,
    }, taskId, outcome.completedAt ?? Date.now()));
  } catch (error) {
    requester.accessor.get(ILogService)?.warn('subagent outcome metadata write failed', {
      agentId,
      error: errorMessage(error),
    });
  }
}

function isSessionClosedCancellation(error: unknown, signal: AbortSignal): boolean {
  if (isSessionCloseCancellation(error)) return true;
  if (signal.aborted && isSessionCloseCancellation(signal.reason)) return true;
  return false;
}

function shouldSuppressFailure(options: MirrorAgentRunOptions, error: unknown): boolean {
  return options.suppressRateLimitFailureEvent === true && isProviderRateLimitError(error);
}

function errorMessage(error: unknown): string {
  return toErrorDisplayMessage(error);
}

function childContextTokens(
  agentLifecycle: IAgentLifecycleService | undefined,
  agentId: string,
): number | undefined {
  const child = agentLifecycle?.get(agentId);
  return child?.accessor.get(IAgentTokenCountingService)?.statusSize();
}

function childToolCallCount(
  agentLifecycle: IAgentLifecycleService | undefined,
  agentId: string,
): number | undefined {
  const child = agentLifecycle?.get(agentId);
  return child?.accessor.get(IAgentActivityView)?.telemetry?.().toolCallCount;
}
