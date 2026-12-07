import type { AgentActivityUpdated } from '@kiki/agent-core-v2/agent/activityView/activityView';
import type { ContextSpliced } from '@kiki/agent-core-v2/agent/contextMemory/contextEvents';
import type { HookResult } from '@kiki/agent-core-v2/features/externalHooks/agent/agentExternalHooksService';
import type {
  CompactionBlocked,
  CompactionCancelled,
  CompactionCompleted,
  CompactionStarted,
} from '@kiki/agent-core-v2/agent/fullCompaction/compactionOps';
import type { GoalUpdated } from '@kiki/agent-core-v2/agent/goal/goalOps';
import type {
  AssistantDelta,
  ResponseAttemptDiscarded,
  ThinkingDelta,
  ToolCallDelta,
  TurnStarted,
  TurnStepCompleted,
  TurnStepInterrupted,
  TurnStepStarted,
} from '@kiki/agent-core-v2/agent/loop/turnEvents';
import type { TurnEnded } from '@kiki/agent-core-v2/agent/loop/turnOps';
import type { AgentErrorEvent } from '@kiki/agent-core-v2/agent/mcp/mcpEvents';
import type { PluginCommandActivated } from '@kiki/agent-core-v2/agent/pluginCommand/pluginCommand';
import type { WarningIssued } from '@kiki/agent-core-v2/agent/profile/profileOps';
import type { PromptTerminalResult } from '@kiki/agent-core-v2/agent/prompt/prompt';
import type { PromptOutcomeCommitted } from '@kiki/agent-core-v2/agent/prompt/promptReplay';
import type {
  PromptAborted,
  PromptCompleted,
  PromptDeliveryReasonChanged,
  PromptMoved,
  PromptQueued,
  PromptQueueHoldChanged,
  PromptReplaced,
  PromptStarted,
  PromptSteered,
  PromptSubmitted,
} from '@kiki/agent-core-v2/agent/prompt/promptService';
import type {
  ShellCompleted,
  ShellOutput,
  ShellStarted,
} from '@kiki/agent-core-v2/agent/shellCommand/shellCommandService';
import type { SkillActivated } from '@kiki/agent-core-v2/agent/skill/skillOps';
import type { TurnStepRetrying } from '@kiki/agent-core-v2/agent/stepRetry/stepRetryService';
import type {
  TaskNotified,
  TaskStarted,
  TaskTerminatedNotice,
} from '@kiki/agent-core-v2/agent/task/taskOps';
import type {
  ToolCallStarted,
  ToolProgress,
  ToolResultEvent,
} from '@kiki/agent-core-v2/agent/toolExecutor/toolExecutorEvents';
import type { AgentStatusUpdated } from '@kiki/agent-core-v2/agent/usage/usageEvents';
import type { ExecutorRuntimeUpdate } from '@kiki/agent-core-v2/agent/execution/externalExecutorOps';
import type { PlanRevision } from '@kiki/agent-core-v2/features/plan/planOps';
import type { SubagentSuspended } from '@kiki/agent-core-v2/session/subagent/subagentSuspended';
import type { CronFired } from '@kiki/agent-core-v2/session/cron/cronOps';
import type {
  SubagentCompleted,
  SubagentFailed,
  SubagentSpawned,
  SubagentStarted,
} from '@kiki/agent-core-v2/session/subagent/mirrorAgentRun';
import {
  projectInteractionEndState,
  projectGoalChange,
  projectTurnError,
  type GoalMeta,
  mediaUrlFromPart,
  parseDaemonFileRefFileId,
  sessionMediaIdFromBlobUrl,
  releaseToolFramePayload,
  taskNotificationFrameId,
  transcriptResidentValueEquals,
  type AgentRef,
  type AgentUsageMeta,
  type StepHeader,
  type StepUsage,
  type TextFrame,
  type ToolCallFrame,
  type ToolFrameProgress,
  type TranscriptAttachment,
  type AttachmentSource,
  type TranscriptFrame,
  type TranscriptInteraction,
  type TranscriptMarker,
  type TranscriptOperation,
  type TranscriptPrompt,
  type TranscriptTask,
  type TranscriptTodo,
  type TranscriptTurn,
  type TranscriptUsage,
  type TurnHeader,
  type TurnOrigin,
  type TurnState,
} from '@kiki/transcript';

import { toLegacyPhase } from './legacyPhase';
import { projectPromptContentParts } from './promptProjection';
import type { DeferredAppendTiming } from '@kiki/protocol';

export interface LiveAdapterInteraction {
  readonly id: string;
  readonly kind: 'approval' | 'question';
  readonly payload: unknown;
  readonly origin: { readonly agentId?: string; readonly turnId?: number };
  readonly createdAt?: number;
}

type PlanRevisionEvent = { readonly type: 'plan.revision' } & PlanRevision;

interface PromptSchedulingFields {
  readonly appendTiming?: DeferredAppendTiming;
  readonly revision?: number;
}

type AgentActivityUpdatedEvent = { readonly type: 'agent.activity.updated' } & AgentActivityUpdated;
type PromptSubmittedEvent = { readonly type: 'prompt.submitted' } & PromptSubmitted & PromptSchedulingFields;
type PromptStartedEvent = { readonly type: 'prompt.started' } & PromptStarted;
type PromptCompletedEvent = { readonly type: 'prompt.completed' } & PromptCompleted;
type PromptAbortedEvent = { readonly type: 'prompt.aborted' } & PromptAborted;
type PromptOutcomeCommittedEvent = { readonly type: 'prompt.outcome_committed'; readonly terminal: PromptTerminalResult; readonly time?: number } & PromptOutcomeCommitted;
type PromptSteeredEvent = { readonly type: 'prompt.steered' } & PromptSteered;
type PromptQueuedEvent = { readonly type: 'prompt.queued' } & PromptQueued & PromptSchedulingFields;
type PromptQueueHoldChangedEvent = {
  readonly type: 'prompt.queue_hold_changed';
} & PromptQueueHoldChanged;
type PromptDeliveryReasonChangedEvent = {
  readonly type: 'prompt.delivery_reason_changed';
} & PromptDeliveryReasonChanged;
type PromptReplacedEvent = { readonly type: 'prompt.replaced' } & PromptReplaced & PromptSchedulingFields;
type PromptMovedEvent = { readonly type: 'prompt.moved' } & PromptMoved;
interface PromptTimingChangedPayload {
  readonly promptId: string;
  readonly appendTiming: DeferredAppendTiming;
  readonly revision: number;
  readonly changedAt: string;
}
type PromptTimingChangedEvent = {
  readonly type: 'prompt.timing_changed';
  readonly time: number;
  serialize(): {
    readonly type: string;
    readonly time: number;
    readonly [key: string]: unknown;
  };
} & PromptTimingChangedPayload;
type TaskNotifiedEvent = { readonly type: 'task.notified' } & TaskNotified;

export type LiveAdapterBusEvent =
  | PlanRevisionEvent
  | ({ readonly type: 'turn.started' } & TurnStarted)
  | ({ readonly type: 'turn.ended' } & TurnEnded)
  | ({ readonly type: 'turn.step.started' } & TurnStepStarted)
  | ({ readonly type: 'turn.step.completed' } & TurnStepCompleted)
  | ({ readonly type: 'turn.step.interrupted' } & TurnStepInterrupted)
  | ({ readonly type: 'turn.step.retrying' } & TurnStepRetrying)
  | ({ readonly type: 'assistant.delta' } & AssistantDelta)
  | ({ readonly type: 'thinking.delta' } & ThinkingDelta)
  | ({ readonly type: 'response.attempt.discarded' } & ResponseAttemptDiscarded)
  | ({ readonly type: 'tool.call.delta' } & ToolCallDelta)
  | ({ readonly type: 'tool.progress' } & ToolProgress)
  | ({ readonly type: 'tool.call.started' } & ToolCallStarted)
  | ({ readonly type: 'tool.result' } & ToolResultEvent)
  | ({ readonly type: 'task.started' } & TaskStarted)
  | ({ readonly type: 'task.terminated' } & TaskTerminatedNotice)
  | TaskNotifiedEvent
  | ({ readonly type: 'shell.started' } & ShellStarted)
  | ({ readonly type: 'shell.output' } & ShellOutput)
  | ({ readonly type: 'shell.completed' } & ShellCompleted)
  | ({ readonly type: 'subagent.spawned' } & SubagentSpawned)
  | ({ readonly type: 'subagent.started' } & SubagentStarted)
  | ({ readonly type: 'subagent.completed' } & SubagentCompleted)
  | ({ readonly type: 'subagent.failed' } & SubagentFailed)
  | ({ readonly type: 'subagent.suspended' } & SubagentSuspended)
  | ({ readonly type: 'goal.updated' } & GoalUpdated)
  | ({ readonly type: 'agent.status.updated' } & AgentStatusUpdated)
  | ({ readonly type: 'executor.runtime.update' } & ExecutorRuntimeUpdate)
  | AgentActivityUpdatedEvent
  | PromptSubmittedEvent
  | PromptStartedEvent
  | PromptCompletedEvent
  | PromptAbortedEvent
  | PromptOutcomeCommittedEvent
  | PromptSteeredEvent
  | PromptQueuedEvent
  | PromptQueueHoldChangedEvent
  | PromptDeliveryReasonChangedEvent
  | PromptReplacedEvent
  | PromptMovedEvent
  | PromptTimingChangedEvent
  | ({ readonly type: 'hook.result' } & HookResult)
  | ({ readonly type: 'skill.activated' } & SkillActivated)
  | ({ readonly type: 'plugin_command.activated' } & PluginCommandActivated)
  | ({ readonly type: 'cron.fired' } & CronFired)
  | ({ readonly type: 'compaction.started' } & CompactionStarted)
  | ({ readonly type: 'compaction.blocked' } & CompactionBlocked)
  | ({ readonly type: 'compaction.cancelled' } & CompactionCancelled)
  | ({ readonly type: 'compaction.completed' } & CompactionCompleted)
  | ({ readonly type: 'context.spliced' } & ContextSpliced)
  | ({ readonly type: 'error' } & AgentErrorEvent)
  | ({ readonly type: 'warning' } & WarningIssued);

/**
 * Read access to one step's current frames (the producer store). Used for
 * mid-stream attach adoption — see `adoptStreamFrame`.
 */
export type LiveAdapterFrameLookup = (
  turnId: string,
  stepId: string,
) => readonly TranscriptFrame[] | undefined;

/**
 * Locate a tool frame by its toolCallId across the producer store. Used for
 * mid-bind result adoption — see `adoptToolFrame`.
 */
export type LiveAdapterToolFrameLookup = (toolCallId: string) => ToolFrameRecord | undefined;

/**
 * The engine-reported current step ordinal for a turn (the activity view).
 * Used to place deltas correctly when the projector attached after
 * `turn.step.started` for a later step — see `ensureStep`.
 */
export type LiveAdapterStepOrdinalLookup = (turnId: string) => number | undefined;

const INSTRUCTION_VOLUME_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  'agents-md-oversized',
]);

export type LiveAdapterTurnLookup = (turnId: string) => TurnHeader | undefined;
export type LiveAdapterTurnDetailsLookup = (turnId: string) => TranscriptTurn | undefined;

/** Optional producer-store lookups that let the projector adopt seeded state. */
export interface LiveAdapterLookups {
  readonly stepFrames?: LiveAdapterFrameLookup;
  readonly toolFrame?: LiveAdapterToolFrameLookup;
  readonly stepOrdinal?: LiveAdapterStepOrdinalLookup;
  readonly turn?: LiveAdapterTurnLookup;
  readonly turnDetails?: LiveAdapterTurnDetailsLookup;
  readonly task?: (taskId: string) => TranscriptTask | undefined;
  readonly goal?: () => GoalMeta | undefined;
}

interface OpenTextFrame {
  readonly responseInstanceId?: string;
  readonly frameId: string;
  offset: number;
  text: string;
}

export interface ToolFrameRecord {
  readonly turnId: string;
  readonly stepId: string;
  readonly frame: ToolCallFrame;
}

export class AgentTranscriptLiveAdapter {
  /** Latest header of the in-flight (or most recent) turn; kept whole so terminal upserts preserve `origin` / `startedAt` by reference. */
  private currentTurn: TurnHeader | undefined;
  private currentStep: StepHeader | undefined;
  /** turnId → highest step ordinal seen (engine-reported placement hint). */
  private readonly stepOrdinals = new Map<string, number>();
  private frameOrdinal = 0;
  private openText: OpenTextFrame | undefined;
  private openThinking: OpenTextFrame | undefined;
  private readonly toolFrames = new Map<string, ToolFrameRecord>();
  private readonly releasedTurnIds = new Set<string>();
  /** Last whole TranscriptTask emitted per task id (`task.upsert` replaces, so the local copy must carry `outputTail` forward). */
  private readonly tasks = new Map<string, TranscriptTask>();
  /** shell `commandId` → transcript `taskId` (`shell.output` is keyed by command id only). */
  private readonly shellTasks = new Map<string, string>();
  /** subagent agent id → registered task id, for Agent-tool runs whose spawned
      carried the registration (`taskId`): the task row keys by the task id so
      `/tasks/{id}` actions resolve, and lifecycle events fold back to it. */
  private readonly subagentTaskIds = new Map<string, string>();
  private readonly replayedSubagentSpawns = new Map<string, string>();

  /** Pre-seed the association and the row for a task registered before
      attach: a foreground Agent run emits no `task.started` at all, so
      without this a late-bound projector never learns the mapping, shows no
      cancellable row, and lets the terminal event invent foreground-wrong
      defaults. Only in-flight tasks seed (a terminal one has no lifecycle
      left to fold). */
  seedSubagentTask(info: {
    readonly taskId: string;
    readonly agentId: string;
    readonly name?: string;
    readonly subagentName?: string;
    readonly model?: string;
    readonly thinkingEffort?: string;
    readonly thinkingEffortExplicit?: boolean;
    readonly executorId?: string;
    readonly executorProtocol?: string;
    readonly sourceRef?: import('@kiki/transcript').AgentRunSource;
    readonly description: string;
    readonly status: string;
    readonly detached: boolean;
    readonly startedAt: number;
  }): TranscriptOperation[] {
    if (info.status !== 'running') return [];
    this.subagentTaskIds.set(info.agentId, info.taskId);
    const task = this.upsertTask(info.taskId, (prev) => ({
      taskId: info.taskId,
      kind: 'subagent',
      state: 'running',
      detached: info.detached,
      name: info.name,
      subagentName: info.subagentName,
      model: info.model ?? prev?.model,
      thinkingEffort: info.thinkingEffort ?? prev?.thinkingEffort,
      thinkingEffortExplicit: info.thinkingEffortExplicit ?? prev?.thinkingEffortExplicit,
      executorId: info.executorId ?? prev?.executorId,
      executorProtocol: info.executorProtocol ?? prev?.executorProtocol,
      sourceRef: info.sourceRef ?? prev?.sourceRef,
      description: info.description,
      agentId: info.agentId,
      outputTail: prev?.outputTail ?? '',
      startedAt: prev?.startedAt ?? epochMsToIso(info.startedAt),
      endedAt: prev?.endedAt,
    }));
    return [{ op: 'task.upsert', task }];
  }
  /** interaction id → the pending entity as last emitted (resolve spreads it). */
  private readonly interactions = new Map<string, TranscriptInteraction>();
  /** promptId → the prompt queue entity as last emitted (`prompt.upsert` replaces). */
  private readonly prompts = new Map<string, TranscriptPrompt>();
  private readonly queueOrderList: string[] = [];
  private readonly emittedSwitchPositions = new Map<string, number>();
  private readonly pendingTaskNotifications: TaskNotifiedEvent[] = [];
  /** turnId → step usages reported so far; folded into the turn header at `turn.ended`. */
  private readonly stepUsageByTurn = new Map<string, StepUsage[]>();
  private markerSeq = 0;
  /** Tracked from `agent.status.updated` planMode slices; gates the badge refinement on `plan.revision`. */
  private planModeActive = false;

  constructor(
    readonly agentId: string,
    private readonly lookups?: LiveAdapterLookups,
  ) {}

  /** Keep only routing identity for turns the binding has reproduced from durable history. */
  releaseDurableTurns(turnIds: readonly string[], promptIds: readonly string[] = []): void {
    for (const turnId of turnIds) this.releasedTurnIds.add(turnId);
    for (const [toolId, hit] of this.toolFrames) {
      if (this.releasedTurnIds.has(hit.turnId)) this.toolFrames.set(toolId, { ...hit, frame: releaseToolFramePayload(hit.frame) });
    }
    for (const promptId of promptIds) {
      const prompt = this.prompts.get(promptId);
      if (prompt !== undefined && prompt.status !== 'running' && prompt.status !== 'queued') this.prompts.set(promptId, { ...prompt, content: undefined });
    }
    if (this.currentTurn !== undefined && this.releasedTurnIds.has(this.currentTurn.turnId)) this.currentTurn = { ...this.currentTurn, prompt: undefined };
  }

  map(event: LiveAdapterBusEvent): TranscriptOperation[] {
    const operations = this.mapEvent(event);
    for (const operation of operations) {
      if (operation.op !== 'frame.upsert' || operation.frame.kind !== 'tool' || !this.releasedTurnIds.has(operation.turnId)) continue;
      const hit = this.toolFrames.get(operation.frame.toolCallId);
      if (hit !== undefined) this.toolFrames.set(operation.frame.toolCallId, { ...hit, frame: releaseToolFramePayload(hit.frame) });
    }
    return operations;
  }

  private mapEvent(event: LiveAdapterBusEvent): TranscriptOperation[] {
    switch (event.type) {
      case 'plan.revision':
        return this.onPlanRevision(event);
      case 'turn.started':
        return this.onTurnStarted(event);
      case 'turn.ended':
        return this.onTurnEnded(event);
      case 'turn.step.started':
        return this.onStepStarted(event);
      case 'turn.step.completed':
        return this.onStepCompleted(event);
      case 'turn.step.interrupted':
        return this.onStepFinished(event);
      case 'turn.step.retrying':
        return this.onStepRetrying(event);
      case 'assistant.delta':
        return this.onTextDelta(event, 'assistant');
      case 'thinking.delta':
        return this.onTextDelta(event, 'thinking');
      case 'response.attempt.discarded':
        return this.onAttemptDiscarded(event);
      case 'tool.call.delta':
        return this.onToolCallDelta(event);
      case 'tool.progress':
        return this.onToolProgress(event);
      case 'tool.call.started':
        return this.onToolCallStarted(event);
      case 'tool.result':
        return this.onToolResult(event);
      case 'task.started':
      case 'task.terminated':
        return this.onTaskLifecycle(event);
      case 'task.notified':
        return this.onTaskNotified(event);
      case 'shell.started':
        return this.onShellStarted(event);
      case 'shell.output':
        return this.onShellOutput(event);
      case 'shell.completed':
        return this.onShellCompleted(event);
      case 'subagent.spawned':
        return this.onSubagentSpawned(event);
      case 'subagent.started':
      case 'subagent.completed':
      case 'subagent.failed':
      case 'subagent.suspended':
        return this.onSubagentRun(event);
      case 'goal.updated':
        return this.onGoalUpdated(event);
      case 'agent.status.updated':
        return this.onAgentStatusUpdated(event);
      case 'executor.runtime.update':
        return this.onExecutorRuntimeUpdate(event);
      case 'agent.activity.updated':
        return this.onAgentActivityUpdated(event);
      case 'prompt.submitted':
        return this.onPromptSubmitted(event);
      case 'prompt.started':
        return this.onPromptStarted(event);
      case 'prompt.queued':
        return this.onPromptQueued(event);
      case 'prompt.queue_hold_changed':
        return this.onPromptQueueHoldChanged(event);
      case 'prompt.delivery_reason_changed':
        return this.onPromptDeliveryReasonChanged(event);
      case 'prompt.replaced':
        return this.onPromptReplaced(event);
      case 'prompt.moved':
        return this.onPromptMoved(event);
      case 'prompt.timing_changed':
        return this.onPromptTimingChanged(event);
      case 'prompt.completed':
        return this.onPromptCompleted(event);
      case 'prompt.outcome_committed':
        return this.onPromptOutcomeCommitted(event);
      case 'prompt.aborted':
        return this.onPromptAborted(event);
      case 'prompt.steered':
        return this.onPromptSteered(event);
      case 'hook.result':
        return this.onHookResult(event);
      case 'skill.activated':
      case 'plugin_command.activated':
        // The delivered message owns the skill's position and content.
        return [];
      case 'cron.fired':
        return [this.markerOp('cron.fired', restOf(event))];
      case 'compaction.started':
      case 'compaction.blocked':
      case 'compaction.cancelled':
      case 'compaction.completed':
        return [
          this.markerOp('compaction', {
            phase: event.type.slice('compaction.'.length),
            ...restOf(event),
          }),
        ];
      case 'context.spliced':
        return [this.markerOp('undo', restOf(event))];
      case 'error':
        return [this.noticeOp('error', event.message, restOf(event))];
      case 'warning':
        if (event.code !== undefined && INSTRUCTION_VOLUME_DIAGNOSTIC_CODES.has(event.code)) return [];
        return [this.noticeOp('warning', event.message, restOf(event))];
      default:
        return [];
    }
  }

  private onTurnStarted(event: {
    turnId: number;
    origin: unknown;
    prompt?: string;
    promptId?: string;
    promptAttachments?: readonly {
      kind: 'image' | 'video' | 'audio';
      fileId: string;
      name?: string;
    }[];
  }): TranscriptOperation[] {
    const n = event.turnId;
    const turnId = `t${n}`;
    this.releasedTurnIds.delete(turnId);
    const existing = this.lookups?.turn?.(turnId);
    if (existing !== undefined) {
      const current = existing.state === 'running'
        ? existing
        : { ...existing, state: 'running' as const, endedAt: undefined, error: undefined, cancellation: undefined };
      this.currentTurn = current;
      this.currentStep = undefined;
      this.openText = undefined;
      this.openThinking = undefined;
      return current === existing ? [] : [{ op: 'turn.upsert', turn: current }];
    }
    const ops: TranscriptOperation[] = [];
    const attachmentIds: string[] = [];
    for (const input of event.promptAttachments ?? []) {
      const attachment: TranscriptAttachment = {
        attachmentId: `${turnId}.att${attachmentIds.length + 1}`,
        mediaType: `${input.kind}/*`,
        name: input.name,
        source: { kind: 'session_media', fileId: input.fileId },
        owner: { kind: 'turn', turnId },
      };
      ops.push({ op: 'attachment.upsert', attachment });
      attachmentIds.push(attachment.attachmentId);
    }
    this.currentTurn = {
      kind: 'turn',
      turnId,
      ordinal: n,
      state: 'running',
      origin: mapTurnOrigin(event.origin),
      promptId: event.promptId,
      message:
        event.promptId === undefined
          ? undefined
          : {
              messageId: event.promptId,
              role: 'user',
              revision: 0,
              provenance: { source: 'engine' },
            },
      prompt: event.prompt,
      attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
      startedAt: nowIso(),
    };
    this.currentStep = undefined;
    this.openText = undefined;
    this.openThinking = undefined;
    ops.push({ op: 'turn.upsert', turn: this.currentTurn });
    return ops;
  }

  private onTurnEnded(event: {
    time?: number;
    turnId: number;
    reason: 'completed' | 'cancelled' | 'failed' | 'blocked';
    error?: { message: string };
    durationMs?: number;
    interruptReason?: string;
  }): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    this.pendingTaskNotifications.length = 0;
    this.flushOpenFrames(ops);
    const turnId = `t${event.turnId}`;
    const endedAt = event.time === undefined ? nowIso() : epochMsToIso(event.time);
    const closedFrames = new Set<string>();
    const closeFrame = (hit: ToolFrameRecord): void => {
      const looked = this.lookups?.toolFrame?.(hit.frame.toolCallId);
      const current =
        looked !== undefined && looked.stepId === hit.stepId && looked.frame.frameId === hit.frame.frameId
          ? looked
          : hit;
      const key = `${current.stepId}\0${current.frame.frameId}`;
      if (current.frame.state !== 'running' || closedFrames.has(key)) return;
      closedFrames.add(key);
      const frame: ToolCallFrame = { ...current.frame, state: 'interrupted', endedAt };
      this.toolFrames.set(frame.toolCallId, { ...current, frame });
      ops.push({ op: 'frame.upsert', turnId: current.turnId, stepId: current.stepId, frame });
    };
    const closedSteps = new Set<string>();
    const details = this.lookups?.turnDetails?.(turnId);
    for (const persistedStep of details?.steps ?? []) {
      const { frames, ...previous } = persistedStep;
      for (const frame of frames) {
        if (frame.kind === 'tool') closeFrame({ turnId, stepId: persistedStep.stepId, frame });
      }
      if (persistedStep.state !== 'running') continue;
      const step: StepHeader = { ...previous, state: 'interrupted', endedAt };
      closedSteps.add(step.stepId);
      ops.push({ op: 'step.upsert', turnId, step });
    }
    for (const hit of this.toolFrames.values()) {
      if (hit.turnId === turnId) closeFrame(hit);
    }
    if (
      this.currentStep !== undefined &&
      this.currentStep.state === 'running' &&
      !closedSteps.has(this.currentStep.stepId)
    ) {
      const step: StepHeader = { ...this.currentStep, state: 'interrupted', endedAt };
      ops.push({ op: 'step.upsert', turnId: step.turnId, step });
    }
    const prev =
      this.currentTurn?.turnId === turnId ? this.currentTurn : this.lookups?.turn?.(turnId);
    const persisted = this.lookups?.turn?.(turnId);
    const state = mapTurnEndState(event.reason);
    const projectedError = projectTurnError(event.error);
    this.currentTurn = {
      kind: 'turn',
      turnId,
      ordinal: event.turnId,
      state,
      origin: prev?.origin ?? persisted?.origin ?? { kind: 'other' },
      promptId: prev?.promptId ?? persisted?.promptId,
      message: prev?.message ?? persisted?.message,
      delivery: prev?.delivery ?? persisted?.delivery,
      prompt: prev?.prompt ?? persisted?.prompt,
      attachmentIds: prev?.attachmentIds ?? persisted?.attachmentIds,
      startedAt: prev?.startedAt ?? persisted?.startedAt,
      endedAt,
      durationMs: event.durationMs,
      error: projectedError.error,
      errorDetails: projectedError.errorDetails,
      usage: this.takeTurnUsage(turnId),
      execution: prev?.execution ?? persisted?.execution,
    };
    ops.push({ op: 'turn.upsert', turn: this.currentTurn });
    this.currentStep = undefined;
    if (event.reason === 'cancelled' && event.interruptReason === 'user_cancelled') {
      const item: TranscriptMarker = {
        kind: 'marker',
        markerId: `turn:${event.turnId}:interruption`,
        marker: 'interruption',
        payload: { turnId: event.turnId, reason: event.interruptReason },
        at: endedAt,
      };
      ops.push({ op: 'marker.upsert', item });
    }
    return ops;
  }

  /**
   * Fold this turn's accumulated step usages into the turn header's
   * `TranscriptUsage` and drop the accumulator. Step usages are the engine's
   * four-component `TokenUsage`; the header maps them to the render vocabulary
   * (`inputTokens = inputOther + inputCacheCreation`,
   * `cachedTokens = inputCacheRead`, `outputTokens = output`). A turn whose
   * steps all reported no usage gets no `usage` at all (the components have
   * no data either way — the wire never omits a single component).
   */
  private takeTurnUsage(turnId: string): TranscriptUsage | undefined {
    const usages = this.stepUsageByTurn.get(turnId);
    this.stepUsageByTurn.delete(turnId);
    if (usages === undefined || usages.length === 0) return undefined;
    let inputOther = 0;
    let output = 0;
    let inputCacheRead = 0;
    let inputCacheCreation = 0;
    for (const usage of usages) {
      inputOther += usage.inputOther;
      output += usage.output;
      inputCacheRead += usage.inputCacheRead;
      inputCacheCreation += usage.inputCacheCreation;
    }
    return {
      inputTokens: inputOther + inputCacheCreation,
      cachedTokens: inputCacheRead,
      outputTokens: output,
    };
  }

  private onStepStarted(event: { turnId: number; step: number; stepId?: string; time?: number }): TranscriptOperation[] {
    const turnId = `t${event.turnId}`;
    const stepId = event.stepId ?? `${turnId}.${event.step}`;
    const persisted = this.lookups?.turnDetails?.(turnId)?.steps.find((step) => step.stepId === stepId);
    this.stepOrdinals.set(turnId, event.step);
    this.currentStep = {
      kind: 'step',
      stepId,
      turnId,
      ordinal: event.step,
      state: persisted?.state ?? 'running',
      startedAt: persisted?.startedAt ?? (event.time === undefined ? nowIso() : epochMsToIso(event.time)),
      endedAt: persisted?.endedAt,
      providerResponseId: persisted?.providerResponseId,
    };
    this.frameOrdinal = 0;
    this.openText = undefined;
    this.openThinking = undefined;
    const operations: TranscriptOperation[] = [{ op: 'step.upsert', turnId, step: this.currentStep }];
    for (const notification of this.pendingTaskNotifications.splice(0)) {
      operations.push(this.taskNotificationOp(notification, turnId, stepId));
    }
    return operations;
  }

  private onStepCompleted(event: {
    turnId: number;
    step: number;
    stepId?: string;
    usage?: StepUsage;
    finishReason?: string;
    rawFinishReason?: string;
    providerFinishReason?: string;
    providerMessageId?: string;
    llmFirstTokenLatencyMs?: number;
    llmStreamDurationMs?: number;
    llmRequestBuildMs?: number;
    llmServerFirstTokenMs?: number;
    llmServerDecodeMs?: number;
    llmClientConsumeMs?: number;
  }): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    this.flushOpenFrames(ops);
    const turnId = `t${event.turnId}`;
    const stepId = event.stepId ?? `${turnId}.${event.step}`;
    const prev = this.currentStep?.stepId === stepId ? this.currentStep : undefined;
    const persisted = this.lookups?.turnDetails?.(turnId)?.steps.find((step) => step.stepId === stepId);
    if (event.usage !== undefined) {
      const usages = this.stepUsageByTurn.get(turnId) ?? [];
      usages.push(event.usage);
      this.stepUsageByTurn.set(turnId, usages);
    }
    const finishReason = event.finishReason ?? event.rawFinishReason ?? event.providerFinishReason;
    const interrupted = finishReason === 'interrupted' || finishReason === 'error';
    const eventProviderResponseId =
      typeof event.providerMessageId === 'string' && event.providerMessageId.trim().length > 0
        ? event.providerMessageId
        : undefined;
    const providerResponseId =
      interrupted || finishReason === undefined
        ? undefined
        : (eventProviderResponseId ?? persisted?.providerResponseId ?? prev?.providerResponseId);
    this.currentStep = {
      kind: 'step',
      stepId,
      turnId,
      ordinal: event.step,
      state: 'completed',
      startedAt: persisted?.startedAt ?? prev?.startedAt,
      endedAt: persisted?.endedAt ?? nowIso(),
      usage: event.usage,
      finishReason,
      providerResponseId,
      timing: {
        llmFirstTokenLatencyMs: event.llmFirstTokenLatencyMs,
        llmStreamDurationMs: event.llmStreamDurationMs,
        llmRequestBuildMs: event.llmRequestBuildMs,
        llmServerFirstTokenMs: event.llmServerFirstTokenMs,
        llmServerDecodeMs: event.llmServerDecodeMs,
        llmClientConsumeMs: event.llmClientConsumeMs,
      },
    };
    ops.push({ op: 'step.upsert', turnId, step: this.currentStep });
    return ops;
  }

  private onStepFinished(event: {
    type: 'turn.step.interrupted';
    turnId: number;
    step: number;
    stepId?: string;
    reason: string;
    message?: string;
  }): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    this.flushOpenFrames(ops);
    const turnId = `t${event.turnId}`;
    const stepId = event.stepId ?? `${turnId}.${event.step}`;
    const prev = this.currentStep?.stepId === stepId ? this.currentStep : undefined;
    const persisted = this.lookups?.turnDetails?.(turnId)?.steps.find((step) => step.stepId === stepId);
    this.currentStep = {
      kind: 'step',
      stepId,
      turnId,
      ordinal: event.step,
      state: 'interrupted',
      startedAt: persisted?.startedAt ?? prev?.startedAt,
      endedAt: persisted?.endedAt ?? nowIso(),
      usage: persisted?.usage ?? prev?.usage,
      finishReason: persisted?.finishReason ?? prev?.finishReason,
      timing: persisted?.timing ?? prev?.timing,
      endReason: persisted?.endReason ?? event.reason,
      endMessage: event.message ?? persisted?.endMessage,
    };
    ops.push({ op: 'step.upsert', turnId, step: this.currentStep });
    return ops;
  }

  /**
   * `turn.step.retrying` — a claimed provider failure is being retried on the
   * same step. The step stays 'running' with the retry detail on the header;
   * the terminal step upsert simply carries no `retry`, which clears it
   * (step.upsert replaces the whole header).
   */
  private onStepRetrying(event: {
    turnId: number;
    step: number;
    stepId?: string;
    failedAttempt: number;
    nextAttempt: number;
    maxAttempts: number;
    delayMs: number;
    errorName: string;
    errorMessage: string;
    statusCode?: number;
  }): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    const turnId = `t${event.turnId}`;
    const steps = this.lookups?.turnDetails?.(turnId)?.steps;
    const persisted =
      (event.stepId === undefined ? undefined : steps?.find((step) => step.stepId === event.stepId)) ??
      steps?.findLast((step) => step.ordinal === event.step);
    const matchingCurrent =
      this.currentStep !== undefined &&
      this.currentStep.turnId === turnId &&
      (event.stepId !== undefined ? this.currentStep.stepId === event.stepId : this.currentStep.ordinal === event.step)
        ? this.currentStep
        : undefined;
    const stepId = event.stepId ?? persisted?.stepId ?? matchingCurrent?.stepId ?? `${turnId}.${event.step}`;
    const prev = matchingCurrent?.stepId === stepId ? matchingCurrent : undefined;
    let persistedHeader: StepHeader | undefined;
    if (persisted !== undefined) {
      const { frames: _frames, ...header } = persisted;
      void _frames;
      persistedHeader = header;
    }
    this.currentStep = {
      ...persistedHeader,
      ...prev,
      kind: 'step',
      stepId,
      turnId,
      ordinal: event.step,
      state: 'running',
      startedAt: persisted?.startedAt ?? prev?.startedAt,
      retry: {
        failedAttempt: event.failedAttempt,
        nextAttempt: event.nextAttempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        errorName: event.errorName,
        errorMessage: event.errorMessage,
        statusCode: event.statusCode,
      },
    };
    ops.push({ op: 'step.upsert', turnId, step: this.currentStep });
    return ops;
  }

  private onAttemptDiscarded(event: ResponseAttemptDiscarded): TranscriptOperation[] {
    const turnId = `t${event.turnId}`;
    const frameIds = new Set(event.partIds);
    for (const toolCallId of event.toolCallIds) {
      const hit = this.adoptToolFrame(toolCallId) ?? this.toolFrames.get(toolCallId);
      if (hit === undefined || hit.turnId !== turnId || hit.stepId !== event.stepId) continue;
      frameIds.add(hit.frame.frameId);
      this.toolFrames.delete(toolCallId);
    }
    if (this.currentStep?.turnId === turnId && this.currentStep.stepId === event.stepId) {
      if (this.openText !== undefined && frameIds.has(this.openText.frameId)) this.openText = undefined;
      if (this.openThinking !== undefined && frameIds.has(this.openThinking.frameId)) this.openThinking = undefined;
    }
    return [...frameIds].map((frameId) => ({ op: 'frame.remove', turnId, stepId: event.stepId, frameId }));
  }

  private onTextDelta(
    event: { turnId: number; step?: number; stepId?: string; partId?: string; delta: string; part?: unknown; responseInstanceId?: string },
    kind: 'assistant' | 'thinking',
  ): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    const turnId = `t${event.turnId}`;
    const step = this.ensureStep(turnId, ops, event.stepId, event.step);
    if (kind === 'assistant') {
      const resourceLink = contentPartResourceLink(event.part);
      if (resourceLink !== undefined) {
        this.flushOpenFrames(ops);
        const frameId = event.partId ?? `${step.stepId}.f${++this.frameOrdinal}`;
        const part = {
          partId: frameId,
          messageId: step.stepId,
          revision: 0,
          provenance: { source: 'engine' as const },
        };
        ops.push({
          op: 'frame.upsert', turnId, stepId: step.stepId,
          frame: { kind: 'text', frameId, part, role: 'assistant', text: event.delta, resourceLink },
        });
        return ops;
      }
      const media = contentPartMedia(event.part);
      if (media !== undefined) {
        this.flushOpenFrames(ops);
        const frameId = event.partId ?? `${step.stepId}.f${++this.frameOrdinal}`;
        const attachmentId = `${frameId}.att1`;
        const part = {
          partId: frameId,
          messageId: step.stepId,
          revision: 0,
          provenance: { source: 'engine' as const },
        };
        ops.push({
          op: 'attachment.upsert',
          attachment: {
            attachmentId,
            mediaType: media.mediaType,
            name: media.name,
            size: media.size,
            source: media.source,
            owner: { kind: 'frame', turnId, stepId: step.stepId, frameId },
          },
        });
        ops.push({
          op: 'frame.upsert',
          turnId,
          stepId: step.stepId,
          frame: {
            kind: 'text', frameId, part, role: 'assistant', text: event.delta,
            attachmentIds: [attachmentId],
          },
        });
        return ops;
      }
    }
    let open = kind === 'assistant' ? this.openText : this.openThinking;
    const partId = event.partId ?? open?.frameId ?? `${step.stepId}.f${++this.frameOrdinal}`;
    if (open !== undefined && open.frameId !== partId) {
      this.flushOpenFrames(ops);
      open = undefined;
    }
    open ??= this.adoptStreamFrame(turnId, step.stepId, kind, partId);
    if (open === undefined) {
      const frameId = partId;
      open = { frameId, offset: 0, text: '', responseInstanceId: event.responseInstanceId };
      const part = {
        partId: frameId,
        messageId: step.stepId,
        revision: 0,
        provenance: { source: 'engine' as const },
      };
      ops.push({
        op: 'frame.upsert',
        turnId,
        stepId: step.stepId,
        frame:
          kind === 'assistant'
            ? { kind: 'text', frameId, part, role: 'assistant', text: '' }
            : { kind: 'thinking', frameId, part, text: '', responseInstanceId: open.responseInstanceId },
      });
    }
    ops.push({
      op: 'append',
      target: { type: 'frame', turnId, stepId: step.stepId, frameId: open.frameId },
      offset: open.offset,
      text: event.delta,
    });
    open.offset += event.delta.length;
    open.text += event.delta;
    if (kind === 'assistant') this.openText = open;
    else this.openThinking = open;
    return ops;
  }

  /**
   * Mid-stream attach adoption. When the projector starts streaming a step it
   * has never seen, the history backfill may already have seeded that step's
   * stream frame with the text persisted so far (the in-flight turn's deltas
   * are persisted upstream). Opening a fresh frame here would emit an empty
   * `frame.upsert` that clobbers the seeded text, followed by offset-0
   * appends that cannot land past it — corrupting the live transcript until
   * the next cold rebuild. Instead adopt the seeded frame: continue its id
   * and offset (the persisted text is a prefix of the same stream), and
   * advance `frameOrdinal` past the step's existing `.fN` frames so later
   * frames cannot collide. Known limitation: deltas observed between bind
   * and the backfill landing still open a fresh frame (the backfill's later
   * upsert then replaces it wholesale).
   */
  private adoptStreamFrame(
    turnId: string,
    stepId: string,
    kind: 'assistant' | 'thinking',
    partId: string,
  ): OpenTextFrame | undefined {
    const frame = this.lookups
      ?.stepFrames?.(turnId, stepId)
      ?.find((candidate) => candidate.frameId === partId);
    if (kind === 'assistant' && frame?.kind === 'text' && frame.role === 'assistant') {
      return { frameId: frame.frameId, offset: frame.text.length, text: frame.text };
    }
    if (kind === 'thinking' && frame?.kind === 'thinking') {
      return { frameId: frame.frameId, offset: frame.text.length, text: frame.text, responseInstanceId: frame.responseInstanceId };
    }
    return undefined;
  }

  /** Re-emit every open text/thinking frame with its full text (the 'block'-grade convergence point). */
  private flushOpenFrames(ops: TranscriptOperation[]): void {
    const step = this.currentStep;
    for (const open of [this.openText, this.openThinking]) {
      if (open === undefined || step === undefined) continue;
      const isText = open === this.openText;
      ops.push({
        op: 'frame.upsert',
        turnId: step.turnId,
        stepId: step.stepId,
        frame: isText
          ? {
              kind: 'text',
              frameId: open.frameId,
              part: {
                partId: open.frameId,
                messageId: step.stepId,
                revision: 0,
                provenance: { source: 'engine' },
              },
              role: 'assistant',
              text: open.text,
            }
          : {
              kind: 'thinking',
              responseInstanceId: open.responseInstanceId,
              frameId: open.frameId,
              part: {
                partId: open.frameId,
                messageId: step.stepId,
                revision: 0,
                provenance: { source: 'engine' },
              },
              text: open.text,
            },
      });
    }
    this.openText = undefined;
    this.openThinking = undefined;
  }

  /**
   * Resolve the step a content event belongs to. When the projector missed
   * `turn.step.started` (mid-stream attach), prefer the engine-reported
   * active step from the activity view; then the latest step this projector
   * saw; only then the `t<N>.1` fallback (the store skeleton-fills anything
   * still missing). Without the lookup a late attach at step ≥ 2 would
   * stream into the wrong step.
   */
  private ensureStep(
    turnId: string,
    ops: TranscriptOperation[],
    stepIdHint?: string,
    ordinalHint?: number,
  ): StepHeader {
    if (
      this.currentStep !== undefined &&
      this.currentStep.turnId === turnId &&
      (stepIdHint === undefined || this.currentStep.stepId === stepIdHint)
    ) {
      return this.currentStep;
    }
    const ordinal =
      ordinalHint ?? this.lookups?.stepOrdinal?.(turnId) ?? this.stepOrdinals.get(turnId) ?? 1;
    if (stepIdHint === undefined) {
      const details = this.lookups?.turnDetails?.(turnId);
      const persisted =
        details?.steps.findLast((step) => step.state === 'running') ??
        details?.steps.findLast((step) => step.ordinal === ordinal);
      if (persisted !== undefined) {
        const { frames: _frames, ...header } = persisted;
        void _frames;
        this.currentStep = header;
        this.stepOrdinals.set(turnId, Math.max(this.stepOrdinals.get(turnId) ?? 0, header.ordinal));
        return this.currentStep;
      }
    }
    this.currentStep = {
      kind: 'step',
      stepId: stepIdHint ?? `${turnId}.${ordinal}`,
      turnId,
      ordinal,
      state: 'running',
      startedAt: nowIso(),
    };
    ops.push({ op: 'step.upsert', turnId, step: this.currentStep });
    return this.currentStep;
  }

  /**
   * `tool.call.delta` — raw argument streaming. The deltas accumulate into the
   * frame's `inputText` (the verbatim counterpart of the parsed `input`). A
   * delta can arrive before `tool.call.started` (the stream reports arguments
   * as they generate): the frame is then created here, and the later started
   * event fills in name/input/display while keeping the accumulated text.
   */
  private onToolCallDelta(event: {
    turnId: number;
    step?: number;
    stepId?: string;
    toolCallId: string;
    name?: string;
    argumentsPart?: string;
  }): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    this.flushOpenFrames(ops);
    const prev = this.adoptToolFrame(event.toolCallId) ?? this.toolFrames.get(event.toolCallId);
    if (prev !== undefined) {
      const frame: ToolCallFrame = {
        ...prev.frame,
        inputText: (prev.frame.inputText ?? '') + (event.argumentsPart ?? ''),
      };
      this.toolFrames.set(event.toolCallId, { ...prev, frame });
      ops.push({ op: 'frame.upsert', turnId: prev.turnId, stepId: prev.stepId, frame });
      return ops;
    }
    const turnId = `t${event.turnId}`;
    const step = this.ensureStep(turnId, ops, event.stepId, event.step);
    const frameId = `${step.stepId}.${event.toolCallId}`;
    const frame: ToolCallFrame = {
      kind: 'tool',
      frameId,
      part: {
        partId: event.toolCallId,
        messageId: step.stepId,
        revision: 0,
        provenance: { source: 'engine' },
      },
      toolCallId: event.toolCallId,
      name: event.name ?? '',
      state: 'running',
      inputText: event.argumentsPart ?? '',
    };
    this.toolFrames.set(event.toolCallId, { turnId, stepId: step.stepId, frame });
    ops.push({ op: 'frame.upsert', turnId, stepId: step.stepId, frame });
    return ops;
  }

  /**
   * `tool.progress` — the newest execution update overwrites the frame's
   * `progress` (whole-frame upsert, as for every tool frame mutation).
   */
  private onToolProgress(event: {
    toolCallId: string;
    update: ToolFrameProgress;
  }): TranscriptOperation[] {
    const hit = this.adoptToolFrame(event.toolCallId) ?? this.toolFrames.get(event.toolCallId);
    if (hit === undefined) return [];
    const frame: ToolCallFrame = {
      ...hit.frame,
      progress: {
        kind: event.update.kind,
        text: event.update.text,
        percent: event.update.percent,
        customKind: event.update.customKind,
        customData: event.update.customData,
      },
    };
    this.toolFrames.set(event.toolCallId, { ...hit, frame });
    return [{ op: 'frame.upsert', turnId: hit.turnId, stepId: hit.stepId, frame }];
  }

  private onToolCallStarted(event: {
    time?: number;
    turnId: number;
    toolCallId: string;
    name: string;
    args: unknown;
    display?: unknown;
  }): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    const turnId = `t${event.turnId}`;
    const existing = this.adoptToolFrame(event.toolCallId) ?? this.toolFrames.get(event.toolCallId);
    const targetTurnId = existing?.turnId ?? turnId;
    const stepId = existing?.stepId ?? this.ensureStep(turnId, ops).stepId;
    const frameId = existing?.frame.frameId ?? `${stepId}.${event.toolCallId}`;
    const input = parseToolArgs(event.args);
    const previous = existing?.frame;
    const terminal = previous !== undefined && previous.state !== 'running';
    const frame: ToolCallFrame = {
      ...previous,
      kind: 'tool',
      frameId,
      part:
        previous?.part ?? {
          partId: event.toolCallId,
          messageId: stepId,
          revision: 0,
          provenance: { source: 'engine' },
        },
      toolCallId: event.toolCallId,
      name: event.name || previous?.name || '',
      state: terminal ? previous.state : 'running',
      input: input ?? previous?.input,
      inputText: previous?.inputText,
      display: event.display ?? previous?.display,
      startedAt: previous?.startedAt ?? (event.time === undefined ? nowIso() : epochMsToIso(event.time)),
      todoId: previous?.todoId ?? (!event.toolCallId.startsWith('external:') && event.name === TODO_LIST_TOOL_NAME && todoWriteItems(input) !== undefined ? TODO_ENTITY_ID : undefined),
    };
    this.toolFrames.set(event.toolCallId, { turnId: targetTurnId, stepId, frame });
    ops.push({ op: 'frame.upsert', turnId: targetTurnId, stepId, frame });
    return ops;
  }

  private onToolResult(event: {
    time?: number;
    toolCallId: string;
    output: unknown;
    isError?: boolean;
  }): TranscriptOperation[] {
    const hit = this.adoptToolFrame(event.toolCallId) ?? this.toolFrames.get(event.toolCallId);
    if (hit === undefined) return [];
    const isError = event.isError === true;
    const media = contentPartMediaList(event.output);
    const attachmentIds = media.length === 0
      ? hit.frame.attachmentIds
      : media.map((_, index) => `${hit.frame.frameId}.att${index + 1}`);
    const frame: ToolCallFrame = {
      ...hit.frame,
      state: isError ? 'error' : 'done',
      output: event.output,
      attachmentIds,
      error: isError && typeof event.output === 'string' ? event.output : undefined,
      endedAt: event.time === undefined ? nowIso() : epochMsToIso(event.time),
    };
    this.toolFrames.set(event.toolCallId, { ...hit, frame });
    const ops: TranscriptOperation[] = media.map((item, index) => ({
      op: 'attachment.upsert',
      attachment: {
        attachmentId: attachmentIds![index]!,
        mediaType: item.mediaType,
        name: item.name,
        size: item.size,
        source: item.source,
        owner: { kind: 'frame', turnId: hit.turnId, stepId: hit.stepId, frameId: hit.frame.frameId },
      },
    }));
    ops.push({ op: 'frame.upsert', turnId: hit.turnId, stepId: hit.stepId, frame });
    return ops;
  }

  /**
   * Mid-bind adoption: the transcript may have attached after `tool.call.started`
   * (the backfill seeded the frame from the persisted assistant toolCalls) but
   * before `tool.result`. This projector's map is empty then and the result
   * would be dropped; adopt the seeded frame so the result lands where a live
   * observer put it.
   */
  private adoptToolFrame(toolCallId: string): ToolFrameRecord | undefined {
    const hit = this.lookups?.toolFrame?.(toolCallId);
    if (hit === undefined) return undefined;
    this.toolFrames.set(toolCallId, hit);
    return hit;
  }

  /**
   * `task.notified` — a background task's completion notification. Mid-turn
   * the engine injects the notification message into the running turn's
   * context, so it surfaces as a user input frame inside the open step,
   * linked to the task entity (`text.taskId`). When no step is open the
   * notification opens a fresh turn with `origin.kind === 'task'` instead
   * (the `turn.started` path owns that case).
   */
  private onTaskNotified(event: TaskNotifiedEvent): TranscriptOperation[] {
    const turn = this.currentTurn;
    if (
      turn === undefined ||
      turn.state !== 'running' ||
      (turn.origin.kind === 'task' && turn.origin.taskId === event.sourceId)
    ) {
      return [];
    }
    const step = this.currentStep;
    if (step?.state === 'running') {
      return [this.taskNotificationOp(event, turn.turnId, step.stepId)];
    }
    this.pendingTaskNotifications.push(event);
    return [];
  }

  private taskNotificationOp(
    event: TaskNotifiedEvent,
    turnId: string,
    stepId: string,
  ): TranscriptOperation {
    const frame: TextFrame = {
      kind: 'text',
      frameId: taskNotificationFrameId(event.sourceId),
      role: 'user',
      text: `${event.title}\n${event.body}`.trim(),
      taskId: event.sourceId,
      origin: { kind: 'task', taskId: event.sourceId },
    };
    return { op: 'frame.upsert', turnId, stepId, frame };
  }

  private onTaskLifecycle(event: {
    type: 'task.started' | 'task.terminated';
    outputTail?: string;
    info: {
      taskId: string;
      kind: string;
      command?: string;
      description: string;
      status: TranscriptTask['state'];
      detached?: boolean;
      lifetime?: 'finite' | 'service';
      ownerAgentId?: string;
      ownerTurnId?: number;
      goalId?: string;
      receipt?: TranscriptTask['receipt'];
      receiptVerification?: TranscriptTask['receiptVerification'];
      agentId?: string;
      profile?: string;
      parentToolCallId?: string;
      model?: string;
      thinkingEffort?: string;
      thinkingEffortExplicit?: boolean;
      executorId?: string;
      executorProtocol?: string;
      sourceRef?: TranscriptTask['sourceRef'];
      toolCallId?: string;
      questionCount?: number;
      exitCode?: number | null;
      collaborationTaskName?: string;
      stopReason?: string;
      startedAt: number;
      endedAt: number | null;
    };
  }): TranscriptOperation[] {
    const { info } = event;
    const task = this.upsertTask(info.taskId, (prev) => ({
      ...prev,
      taskId: info.taskId,
      kind: mapTaskKind(info.kind),
      state: info.status,
      detached: info.detached ?? prev?.detached ?? true,
      lifetime: info.lifetime ?? prev?.lifetime,
      ownerAgentId: info.ownerAgentId ?? prev?.ownerAgentId,
      ownerTurnId: info.ownerTurnId ?? prev?.ownerTurnId,
      goalId: info.goalId ?? prev?.goalId,
      receipt: info.receiptVerification === 'invalid' ? undefined : info.receipt ?? prev?.receipt,
      receiptVerification: info.receiptVerification ?? prev?.receiptVerification,
      name: info.collaborationTaskName ?? prev?.name,
      subagentName: info.profile ?? prev?.subagentName,
      model: info.model ?? prev?.model,
      thinkingEffort: info.thinkingEffort ?? prev?.thinkingEffort,
      thinkingEffortExplicit: info.thinkingEffortExplicit ?? prev?.thinkingEffortExplicit,
      executorId: info.executorId ?? prev?.executorId,
      executorProtocol: info.executorProtocol ?? prev?.executorProtocol,
      sourceRef: info.sourceRef ?? prev?.sourceRef,
      parentToolCallId: info.parentToolCallId ?? prev?.parentToolCallId,
      toolCallId: info.toolCallId ?? prev?.toolCallId,
      questionCount: info.questionCount ?? prev?.questionCount,
      exitCode: info.exitCode !== undefined ? info.exitCode : prev?.exitCode,
      taskKind: info.kind ?? prev?.taskKind,
      description: info.description || prev?.description,
      command: info.command ?? prev?.command,
      agentId: info.agentId ?? prev?.agentId,
      outputTail: event.outputTail ?? prev?.outputTail ?? '',
      startedAt: prev?.startedAt ?? epochMsToIso(info.startedAt),
      endedAt: info.endedAt === null ? prev?.endedAt : epochMsToIso(info.endedAt),
      resultSummary: prev?.resultSummary,
      usage: prev?.usage,
      error:
        info.status === 'failed' || info.status === 'timed_out' || info.status === 'lost'
          ? (info.stopReason ?? prev?.error)
          : undefined,
      stateReason: info.stopReason ?? prev?.stateReason,
    }));
    const ops: TranscriptOperation[] = [{ op: 'task.upsert', task }];
    if (event.type === 'task.started') {
      if (info.kind === 'agent' && typeof info.agentId === 'string' && info.agentId.length > 0) {
        this.subagentTaskIds.set(info.agentId, info.taskId);
      }
      const beforeTurn = task.ownerTurnId !== undefined && Number.isSafeInteger(task.ownerTurnId)
        ? task.ownerTurnId + 1
        : this.currentTurn !== undefined
          ? this.currentTurn.ordinal + 1
          : undefined;
      ops.push({
        op: 'taskref.upsert',
        item: { kind: 'taskref', refId: `ref-${info.taskId}`, taskId: info.taskId, at: task.startedAt ?? nowIso() },
        beforeTurn,
      });
    }
    return ops;
  }

  private onShellStarted(event: { commandId: string; taskId: string }): TranscriptOperation[] {
    this.shellTasks.set(event.commandId, event.taskId);
    const task = this.upsertTask(event.taskId, (prev) => ({
      ...prev,
      taskId: event.taskId,
      kind: 'shell',
      state: 'running',
      detached: prev?.detached ?? false,
      description: prev?.description,
      agentId: prev?.agentId,
      outputTail: prev?.outputTail ?? '',
      startedAt: prev?.startedAt ?? nowIso(),
      endedAt: prev?.endedAt,
    }));
    return [
      { op: 'task.upsert', task },
      {
        op: 'taskref.upsert',
        item: { kind: 'taskref', refId: `ref-${event.taskId}`, taskId: event.taskId, at: nowIso() },
      },
    ];
  }

  /**
   * Resolve the transcript task for a `shell.*` event: the id learned at
   * `shell.started`, else the id the event carries (mid-command attach), else
   * a synthetic per-command id. The fallback matters for commands that fail
   * before `onForegroundTaskStart` runs (Bash validation/spawn errors): their
   * events all arrive taskId-less, and dropping them would lose the stderr
   * and the terminal state of a command that did run.
   */
  private shellTaskId(event: { commandId: string; taskId?: string }): string {
    const taskId = this.shellTasks.get(event.commandId) ?? event.taskId ?? `shell-${event.commandId}`;
    this.shellTasks.set(event.commandId, taskId);
    return taskId;
  }

  private onShellOutput(event: {
    commandId: string;
    taskId?: string;
    update: { kind: string; text?: string };
  }): TranscriptOperation[] {
    const taskId = this.shellTaskId(event);
    const text = event.update.text;
    if (typeof text !== 'string' || text.length === 0) return [];
    const ops: TranscriptOperation[] = [];
    let task = this.tasks.get(taskId);
    if (task === undefined) {
      task = this.upsertTask(taskId, (prev) => ({
        taskId,
        kind: 'shell',
        state: 'running',
        detached: prev?.detached ?? false,
        description: prev?.description,
        agentId: prev?.agentId,
        outputTail: prev?.outputTail ?? '',
        startedAt: prev?.startedAt ?? nowIso(),
        endedAt: prev?.endedAt,
      }));
      ops.push(
        { op: 'task.upsert', task },
        {
          op: 'taskref.upsert',
          item: { kind: 'taskref', refId: `ref-${taskId}`, taskId, at: nowIso() },
        },
      );
    }
    const offset = task.outputTail.length;
    this.tasks.set(taskId, { ...task, outputTail: task.outputTail + text });
    ops.push({ op: 'append', target: { type: 'task', taskId }, offset, text });
    return ops;
  }

  /**
   * `shell.completed` — terminal state for a foreground `!` command (the task
   * lifecycle never reports foreground tasks, so without this the transcript
   * task would stay 'running' forever). Detached runs report through
   * `task.*` instead.
   */
  private onShellCompleted(event: {
    commandId: string;
    taskId?: string;
    isError: boolean;
  }): TranscriptOperation[] {
    const taskId = this.shellTaskId(event);
    const hadTask = this.tasks.has(taskId);
    const task = this.upsertTask(taskId, (prev) => ({
      ...prev,
      taskId,
      kind: prev?.kind ?? 'shell',
      state: event.isError ? 'failed' : 'completed',
      detached: prev?.detached ?? false,
      description: prev?.description,
      agentId: prev?.agentId,
      outputTail: prev?.outputTail ?? '',
      startedAt: prev?.startedAt ?? nowIso(),
      endedAt: nowIso(),
    }));
    const ops: TranscriptOperation[] = [{ op: 'task.upsert', task }];
    if (!hadTask) {
      ops.push({
        op: 'taskref.upsert',
        item: { kind: 'taskref', refId: `ref-${taskId}`, taskId, at: nowIso() },
      });
    }
    return ops;
  }

  private upsertTask(
    taskId: string,
    build: (prev: TranscriptTask | undefined) => TranscriptTask,
  ): TranscriptTask {
    const task = build(this.tasks.get(taskId) ?? this.lookups?.task?.(taskId));
    this.tasks.set(taskId, task);
    return task;
  }

  private onSubagentSpawned(event: {
    time: number;
    subagentId: string;
    subagentName: string;
    name?: string;
    parentToolCallId: string;
    description?: string;
    runInBackground: boolean;
    taskId?: string;
    model?: string;
    thinkingEffort?: string;
    thinkingEffortExplicit?: boolean;
    executorId?: string;
    executorProtocol?: string;
  }): TranscriptOperation[] {
    const taskKey = event.taskId ?? event.subagentId;
    const parentToolCallId = event.parentToolCallId === '' ? undefined : event.parentToolCallId;
    if (event.taskId !== undefined) {
      this.subagentTaskIds.set(event.subagentId, event.taskId);
    } else {
      this.subagentTaskIds.delete(event.subagentId);
    }
    const startedAt = epochMsToIso(event.time);
    const hit =
      parentToolCallId === undefined
        ? undefined
        : this.adoptToolFrame(parentToolCallId) ?? this.toolFrames.get(parentToolCallId);
    const inferredOwnerTurnId =
      turnOrdinalOf(hit?.turnId) ??
      (this.currentTurn?.state === 'running' ? this.currentTurn.ordinal : undefined);
    const previous = this.tasks.get(taskKey) ?? this.lookups?.task?.(taskKey);
    const sameRun =
      previous?.taskId === taskKey &&
      previous.kind === 'subagent' &&
      previous.agentId === event.subagentId &&
      (event.taskId !== undefined || previous.startedAt === startedAt);
    const ops: TranscriptOperation[] = [];
    if (sameRun) {
      const task: TranscriptTask = {
        ...previous,
        ownerTurnId: previous.ownerTurnId ?? inferredOwnerTurnId,
        name: event.name ?? previous.name,
        subagentName: event.subagentName,
        model: event.model ?? previous.model,
        thinkingEffort: event.thinkingEffort ?? previous.thinkingEffort,
        thinkingEffortExplicit: event.thinkingEffortExplicit ?? previous.thinkingEffortExplicit,
        executorId: event.executorId ?? previous.executorId,
        executorProtocol: event.executorProtocol ?? previous.executorProtocol,
        parentToolCallId: parentToolCallId ?? previous.parentToolCallId,
        description: event.description ?? previous.description,
      };
      const enriched = transcriptResidentValueEquals(previous, task) ? previous : task;
      this.tasks.set(taskKey, enriched);
      if (enriched !== previous) ops.push({ op: 'task.upsert', task: enriched });
      this.replayedSubagentSpawns.set(event.subagentId, taskKey);
    } else {
      this.replayedSubagentSpawns.delete(event.subagentId);
      const task: TranscriptTask = {
        taskId: taskKey,
        kind: 'subagent',
        state: 'running',
        detached: event.runInBackground,
        ownerTurnId: event.taskId === undefined ? inferredOwnerTurnId : previous?.ownerTurnId ?? inferredOwnerTurnId,
        name: event.name,
        subagentName: event.subagentName,
        model: event.model,
        thinkingEffort: event.thinkingEffort,
        thinkingEffortExplicit: event.thinkingEffortExplicit,
        executorId: event.executorId,
        executorProtocol: event.executorProtocol,
        parentToolCallId,
        description: event.description,
        agentId: event.subagentId,
        outputTail: '',
        startedAt: event.taskId === undefined ? startedAt : previous?.startedAt ?? startedAt,
      };
      this.tasks.set(taskKey, task);
      ops.push({ op: 'task.upsert', task });
    }
    if (parentToolCallId !== undefined && hit !== undefined && !hit.frame.agentRefs?.some((ref) => ref.agentId === event.subagentId)) {
      const ref: AgentRef = {
        agentId: event.subagentId,
        role: 'child',
      };
      const frame: ToolCallFrame = {
        ...hit.frame,
        agentRefs: [...(hit.frame.agentRefs ?? []), ref],
      };
      this.toolFrames.set(parentToolCallId, { ...hit, frame });
      ops.push({ op: 'frame.upsert', turnId: hit.turnId, stepId: hit.stepId, frame });
    }
    return ops;
  }

  private onSubagentRun(event: {
    type: 'subagent.started' | 'subagent.completed' | 'subagent.failed' | 'subagent.suspended';
    time?: number;
    subagentId: string;
    resultSummary?: string;
    usage?: StepUsage;
    error?: string;
    reason?: string;
    taskId?: string;
  }): TranscriptOperation[] {
    const at = event.time === undefined ? nowIso() : epochMsToIso(event.time);
    const taskKey = event.taskId ?? this.subagentTaskIds.get(event.subagentId) ?? event.subagentId;
    if (
      event.type === 'subagent.started' &&
      this.replayedSubagentSpawns.get(event.subagentId) === taskKey
    ) {
      return [];
    }
    this.replayedSubagentSpawns.delete(event.subagentId);
    if (event.type === 'subagent.started') {
      const task = this.upsertTask(taskKey, (prev) => ({
        ...prev,
        taskId: taskKey,
        kind: 'subagent',
        state: 'running',
        detached: prev?.detached ?? true,
        name: prev?.name,
        subagentName: prev?.subagentName,
        description: prev?.description,
        agentId: event.subagentId,
        outputTail: prev?.outputTail ?? '',
        startedAt:
          prev?.kind === 'subagent' &&
          prev.agentId === event.subagentId &&
          prev.state === 'running'
            ? (prev.startedAt ?? at)
            : at,
      }));
      return [{ op: 'task.upsert', task }];
    }
    const terminal = event.type === 'subagent.completed' || event.type === 'subagent.failed';
    const state =
      event.type === 'subagent.completed'
        ? 'completed'
        : event.type === 'subagent.failed'
          ? event.error === 'terminated'
            ? 'killed'
            : 'failed'
          : 'running';
    const task = this.upsertTask(taskKey, (prev) => ({
      ...prev,
      taskId: taskKey,
      kind: 'subagent',
      state,
      detached: prev?.detached ?? true,
      name: prev?.name,
      subagentName: prev?.subagentName,
      description: prev?.description,
      agentId: event.subagentId,
      outputTail: prev?.outputTail ?? '',
      startedAt: prev?.startedAt ?? at,
      endedAt: terminal ? at : prev?.endedAt,
      resultSummary: event.resultSummary ?? prev?.resultSummary,
      usage: event.usage ?? prev?.usage,
      error: state === 'failed' ? (event.error ?? prev?.error) : undefined,
      stateReason: event.reason ?? event.error ?? prev?.stateReason,
    }));
    return [{ op: 'task.upsert', task }];
  }

  private goal: GoalMeta | undefined;

  private onGoalUpdated(event: Pick<GoalUpdated, 'snapshot' | 'change'>): TranscriptOperation[] {
    const snapshot = event.snapshot;
    const before = this.lookups?.goal === undefined ? this.goal : this.lookups.goal();
    const goal: GoalMeta | undefined = snapshot === null ? undefined : {
      goalId: snapshot.goalId,
      objective: snapshot.objective,
      status: snapshot.status,
      completionCriterion: snapshot.completionCriterion,
      followUpTiming: snapshot.followUpTiming,
      controlRevision: snapshot.controlRevision,
      budgetUsed: snapshot.tokensUsed,
      turnsUsed: snapshot.turnsUsed,
      wallClockMs: snapshot.wallClockMs,
      budgetLimit: snapshot.budget.tokenBudget ?? undefined,
      turnBudget: snapshot.budget.turnBudget ?? undefined,
      wallClockBudgetMs: snapshot.budget.wallClockBudgetMs ?? undefined,
      terminalReason: snapshot.terminalReason,
    };
    this.goal = goal;
    const change = projectGoalChange(before, goal, event.change);
    const ops: TranscriptOperation[] = [{ op: 'meta.merge', meta: { goal: goal ?? null } }];
    if (change !== undefined) ops.push(this.markerOp('goal', { change, snapshot: goal ?? null }));
    return ops;
  }

  private onExecutorRuntimeUpdate(event: ExecutorRuntimeUpdate): TranscriptOperation[] {
    if (event.kind !== 'usage' || typeof event.value !== 'object' || event.value === null || Array.isArray(event.value)) return [];
    const value = event.value as { readonly used?: unknown; readonly size?: unknown };
    if (typeof value.used !== 'number' || !Number.isFinite(value.used)) return [];
    const size = typeof value.size === 'number' && Number.isFinite(value.size) ? value.size : undefined;
    return [{ op: 'meta.merge', meta: { agent: {
      contextTokens: value.used,
      maxContextTokens: size,
      contextUsage: size !== undefined && size > 0 ? value.used / size : undefined,
    } } }];
  }

  private onAgentStatusUpdated(event: {
    planMode?: boolean;
    model?: string;
    thinkingEffort?: string;
    usage?: AgentUsageMeta;
    contextTokens?: number;
    maxContextTokens?: number;
    contextUsage?: number;
    permission?: 'manual' | 'auto' | 'review' | 'yolo';
  }): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    const modes: { plan?: Record<string, never> | null } = {};
    if (event.planMode === true) {
      modes.plan = {};
      this.planModeActive = true;
    } else if (event.planMode === false) {
      modes.plan = null;
      this.planModeActive = false;
    }
    if (modes.plan !== undefined) {
      ops.push({ op: 'meta.merge', meta: { modes } });
    }
    const agent: {
      model?: string;
      thinkingEffort?: string;
      usage?: AgentUsageMeta;
      contextTokens?: number;
      maxContextTokens?: number;
      contextUsage?: number;
      permission?: 'manual' | 'auto' | 'review' | 'yolo';
    } = {};
    let hasStatusSlice = false;
    if (event.model !== undefined) {
      agent.model = event.model;
      hasStatusSlice = true;
    }
    if (event.thinkingEffort !== undefined) {
      agent.thinkingEffort = event.thinkingEffort;
      hasStatusSlice = true;
    }
    if (event.usage !== undefined) {
      agent.usage = event.usage;
      hasStatusSlice = true;
    }
    if (event.contextTokens !== undefined) {
      agent.contextTokens = event.contextTokens;
      hasStatusSlice = true;
    }
    if (event.maxContextTokens !== undefined) {
      agent.maxContextTokens = event.maxContextTokens;
      hasStatusSlice = true;
    }
    if (event.contextUsage !== undefined) {
      agent.contextUsage = event.contextUsage;
      hasStatusSlice = true;
    }
    if (event.permission !== undefined) {
      agent.permission = event.permission;
      hasStatusSlice = true;
    }
    if (hasStatusSlice) {
      ops.push({ op: 'meta.merge', meta: { agent } });
    }
    return ops;
  }

  /**
   * `agent.activity.updated` — the engine's folded activity view. Projected
   * through `toLegacyPhase` (the same v1 phase projection the WS edge uses —
   * see `sessionEventBroadcaster.ts`) into `meta.agent.phase`; `disposing` /
   * `disposed` states map to `undefined` and emit nothing, as at the edge.
   */
  private onAgentActivityUpdated(event: AgentActivityUpdatedEvent): TranscriptOperation[] {
    const phase = toLegacyPhase(event);
    if (phase === undefined) return [];
    return [{ op: 'meta.merge', meta: { agent: { phase } } }];
  }

  /**
   * `plan.revision` — a plan content version was offloaded on review
   * submission. Always lands as a 'plan.revision' timeline marker (it stays
   * after plan mode exits); while plan mode is still active it also refines
   * the plan badge with the revision reference (`exit`/`cancel` later clear
   * the badge via the `planMode: false` slice, as before).
   */
  private onPlanRevision(event: PlanRevisionEvent): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [this.markerOp('plan.revision', restOf(event))];
    if (this.planModeActive) {
      ops.push({
        op: 'meta.merge',
        meta: { modes: { plan: { reviewPath: event.path, version: event.version } } },
      });
    }
    return ops;
  }

  private markerOp(marker: string, payload: unknown): TranscriptOperation {
    this.markerSeq += 1;
    const item: TranscriptMarker = {
      kind: 'marker',
      markerId: `live-m${this.markerSeq}`,
      marker,
      payload,
      at: nowIso(),
    };
    return { op: 'marker.upsert', item };
  }

  private noticeOp(
    level: 'error' | 'warning' | 'info',
    message: string,
    eventPayload: unknown,
  ): TranscriptOperation {
    return this.markerOp('notice', { level, message, event: eventPayload });
  }

  private onPromptSubmitted(event: PromptSubmittedEvent): TranscriptOperation[] {
    const prompt = this.upsertPrompt(event.promptId, (prev) => ({
      promptId: event.promptId,
      status: prev !== undefined && isTerminalPromptStatus(prev.status) ? prev.status : event.status,
      runtimeControls: prev?.runtimeControls,
      userMessageId: event.userMessageId,
      content: projectPromptContentParts(event.content),
      createdAt: prev?.createdAt ?? event.createdAt,
      finishedAt: prev?.finishedAt,
      queuePosition: event.status === 'queued' ? prev?.queuePosition : undefined,
      abortedBeforeStart: prev?.abortedBeforeStart,
      steeredAt: prev?.steeredAt,
      appendTiming: event.appendTiming ?? prev?.appendTiming,
      revision: event.revision ?? prev?.revision,
    }));
    if (prompt.status === 'queued') {
      this.insertQueueSlot(prompt.promptId, prompt.queuePosition);
      return [{ op: 'prompt.upsert', prompt }];
    }
    this.removeQueueSlot(prompt.promptId);
    return [{ op: 'prompt.upsert', prompt }, ...this.compactQueuedPositions()];
  }

  queueOrder(): readonly string[] {
    return this.queueOrderList;
  }

  syncQueueOrder(ids: readonly string[]): void {
    this.queueOrderList.splice(0, this.queueOrderList.length, ...ids);
  }

  switchPositions(): Readonly<Record<string, number>> | undefined {
    return this.emittedSwitchPositions.size === 0 ? undefined : Object.fromEntries(this.emittedSwitchPositions);
  }

  syncSwitchPositions(positions: Readonly<Record<string, number>> | undefined): void {
    this.emittedSwitchPositions.clear();
    if (positions !== undefined) {
      for (const [operationId, slot] of Object.entries(positions)) {
        this.emittedSwitchPositions.set(operationId, slot);
      }
    }
  }

  syncPrompt(prompt: TranscriptPrompt): void {
    this.prompts.set(prompt.promptId, prompt);
    if (prompt.status === 'queued') {
      this.insertQueueSlot(prompt.promptId, prompt.queuePosition);
    } else {
      this.removeQueueSlot(prompt.promptId);
    }
  }

  dropQueueSlot(id: string): TranscriptOperation[] {
    this.removeQueueSlot(id);
    return this.compactQueuedPositions();
  }

  seedPrompt(prompt: TranscriptPrompt): TranscriptOperation[] {
    this.syncPrompt(prompt);
    return [{ op: 'prompt.upsert', prompt }, ...(prompt.status === 'queued' ? [] : this.compactQueuedPositions())];
  }

  private onPromptQueued(event: PromptQueuedEvent): TranscriptOperation[] {
    const prompt = this.upsertPrompt(event.promptId, (prev) => ({
      promptId: event.promptId,
      status: 'queued',
      userMessageId: prev?.userMessageId,
      content: projectPromptContentParts(event.content),
      createdAt: prev?.createdAt ?? nowIso(),
      finishedAt: prev?.finishedAt,
      queuePosition: prev?.queuePosition,
      abortedBeforeStart: prev?.abortedBeforeStart,
      steerAccepted: prev?.steerAccepted,
      deliveryReason: prev?.deliveryReason,
      steeredAt: prev?.steeredAt,
      appendTiming: event.appendTiming ?? prev?.appendTiming,
      revision: event.revision ?? prev?.revision,
    }));
    this.insertQueueSlot(prompt.promptId, prompt.queuePosition);
    return [{ op: 'prompt.upsert', prompt }];
  }

  private onPromptQueueHoldChanged(event: PromptQueueHoldChangedEvent): TranscriptOperation[] {
    return [{ op: 'meta.merge', meta: { promptQueueHold: event.hold } }];
  }

  private onPromptDeliveryReasonChanged(event: PromptDeliveryReasonChangedEvent): TranscriptOperation[] {
    const existing = this.prompts.get(event.promptId);
    if (existing === undefined) return [];
    const prompt = this.upsertPrompt(event.promptId, (prev) => ({
      ...(prev ?? existing),
      deliveryReason: event.deliveryReason ?? undefined,
    }));
    return [{ op: 'prompt.upsert', prompt }];
  }

  private onPromptTimingChanged(event: PromptTimingChangedEvent): TranscriptOperation[] {
    const prompt = this.upsertPrompt(event.promptId, (prev) => ({
      promptId: event.promptId,
      status: prev?.status ?? 'queued',
      userMessageId: prev?.userMessageId,
      content: prev?.content,
      createdAt: prev?.createdAt ?? event.changedAt,
      finishedAt: prev?.finishedAt,
      queuePosition: prev?.queuePosition,
      abortedBeforeStart: prev?.abortedBeforeStart,
      steerAccepted: prev?.steerAccepted,
      deliveryReason: prev?.deliveryReason,
      steeredAt: prev?.steeredAt,
      appendTiming: event.appendTiming,
      revision: event.revision,
    }));
    return [{ op: 'prompt.upsert', prompt }];
  }

  private onPromptStarted(event: PromptStartedEvent): TranscriptOperation[] {
    this.removeQueueSlot(event.promptId);
    const prompt = this.upsertPrompt(event.promptId, (prev) => ({
      promptId: event.promptId,
      status: 'running',
      userMessageId: prev?.userMessageId,
      content: prev?.content,
      createdAt: prev?.createdAt ?? nowIso(),
      finishedAt: prev?.finishedAt,
      steeredAt: prev?.steeredAt,
      appendTiming: prev?.appendTiming,
      revision: prev?.revision,
    }));
    return [{ op: 'prompt.upsert', prompt }, ...this.compactQueuedPositions()];
  }

  private onPromptReplaced(event: PromptReplacedEvent): TranscriptOperation[] {
    const prompt = this.upsertPrompt(event.promptId, (prev) => ({
      promptId: event.promptId,
      status: prev?.status ?? 'queued',
      userMessageId: prev?.userMessageId,
      content: projectPromptContentParts(event.content),
      createdAt: prev?.createdAt ?? event.replacedAt,
      finishedAt: prev?.finishedAt,
      queuePosition: prev?.queuePosition,
      abortedBeforeStart: prev?.abortedBeforeStart,
      steerAccepted: prev?.steerAccepted,
      deliveryReason: prev?.deliveryReason,
      steeredAt: prev?.steeredAt,
      appendTiming: event.appendTiming ?? prev?.appendTiming,
      revision: event.revision ?? prev?.revision,
    }));
    return [{ op: 'prompt.upsert', prompt }];
  }

  private onPromptMoved(event: PromptMovedEvent): TranscriptOperation[] {
    this.queueOrderList.splice(0, this.queueOrderList.length, ...event.queuedPromptIds);
    const ops: TranscriptOperation[] = [];
    for (const [queuePosition, promptId] of event.queuedPromptIds.entries()) {
      if (promptId.startsWith('\u0000model-switch:')) continue;
      const prompt = this.upsertPrompt(promptId, (prev) => ({
        promptId,
        status: prev?.status ?? 'queued',
        userMessageId: prev?.userMessageId,
        content: prev?.content,
        createdAt: prev?.createdAt ?? event.movedAt,
        finishedAt: prev?.finishedAt,
        queuePosition,
        abortedBeforeStart: prev?.abortedBeforeStart,
        steerAccepted: prev?.steerAccepted,
        deliveryReason: prev?.deliveryReason,
        steeredAt: prev?.steeredAt,
        appendTiming: prev?.appendTiming,
        revision: prev?.revision,
      }));
      ops.push({ op: 'prompt.upsert', prompt });
    }
    return [...ops, ...this.syncSwitchPositionOps()];
  }

  private onHookResult(event: { readonly type: 'hook.result' } & HookResult): TranscriptOperation[] {
    if (event.blocked) {
      this.pendingHookBlockError = event.content.trim() || undefined;
    }
    return [this.markerOp('hook', restOf(event))];
  }

  private pendingHookBlockError: string | undefined;

  private onPromptCompleted(event: PromptCompletedEvent): TranscriptOperation[] {
    this.removeQueueSlot(event.promptId);
    const projectedError = projectTurnError(event.error);
    const blockError = event.reason === 'blocked' ? this.pendingHookBlockError : undefined;
    if (event.reason === 'blocked') this.pendingHookBlockError = undefined;
    const prompt = this.upsertPrompt(event.promptId, (prev) => ({
      promptId: event.promptId,
      status: event.reason ?? 'completed',
      userMessageId: prev?.userMessageId,
      content: prev?.content,
      createdAt: prev?.createdAt ?? event.finishedAt,
      finishedAt: event.finishedAt,
      steeredAt: prev?.steeredAt,
      appendTiming: prev?.appendTiming,
      revision: prev?.revision,
      error: projectedError.error ?? blockError ?? prev?.error,
      errorDetails: projectedError.errorDetails ?? prev?.errorDetails,
    }));
    return [{ op: 'prompt.upsert', prompt }, ...this.compactQueuedPositions()];
  }

  private onPromptOutcomeCommitted(event: PromptOutcomeCommittedEvent): TranscriptOperation[] {
    const terminal = event.terminal;
    this.removeQueueSlot(terminal.promptId);
    const status: TranscriptPrompt['status'] = terminal.state === 'cancelled' ? 'aborted' : terminal.state;
    const finishedAt = epochMsToIso(event.time ?? Date.now());
    const resultError =
      terminal.result?.type === 'failed'
        ? terminal.result.error
        : terminal.result?.type === 'cancelled'
          ? terminal.result.reason
          : undefined;
    const projectedError = projectTurnError(resultError);
    const prompt = this.upsertPrompt(terminal.promptId, (prev) => ({
      promptId: terminal.promptId,
      status,
      userMessageId: prev?.userMessageId,
      content: prev?.content,
      createdAt: prev?.createdAt ?? finishedAt,
      finishedAt,
      abortedBeforeStart: status === 'aborted' ? prev?.abortedBeforeStart : undefined,
      steeredAt: prev?.steeredAt,
      appendTiming: prev?.appendTiming,
      revision: prev?.revision,
      error: projectedError.error ?? prev?.error,
      errorDetails: projectedError.errorDetails ?? prev?.errorDetails,
    }));
    return [{ op: 'prompt.upsert', prompt }, ...this.compactQueuedPositions()];
  }

  private onPromptAborted(event: PromptAbortedEvent): TranscriptOperation[] {
    this.removeQueueSlot(event.promptId);
    const prompt = this.upsertPrompt(event.promptId, (prev) => ({
      promptId: event.promptId,
      status: 'aborted',
      userMessageId: prev?.userMessageId,
      content: prev?.content,
      createdAt: prev?.createdAt ?? event.abortedAt,
      finishedAt: event.abortedAt,
      abortedBeforeStart: event.beforeStart === true ? true : undefined,
      steeredAt: prev?.steeredAt,
      appendTiming: prev?.appendTiming,
      revision: prev?.revision,
    }));
    return [{ op: 'prompt.upsert', prompt }, ...this.compactQueuedPositions()];
  }

  /**
   * `prompt.steered` — queued prompts were merged into the running prompt's
   * turn (`AgentPromptService.steer`). The active prompt keeps running with
   * the merged content and the steer timestamp; the absorbed prompts leave
   * the queue — the engine marks them 'steered' and later settles them with
   * the active prompt's outcome, so the transcript settles them as
   * 'completed' (their content was delivered, not aborted).
   */
  private onPromptSteered(event: PromptSteeredEvent): TranscriptOperation[] {
    this.removeQueueSlot(event.activePromptId);
    for (const promptId of event.promptIds) this.removeQueueSlot(promptId);
    const ops: TranscriptOperation[] = [];
    const active = this.upsertPrompt(event.activePromptId, (prev) => ({
      promptId: event.activePromptId,
      status: prev !== undefined && isTerminalPromptStatus(prev.status) ? prev.status : 'running',
      queuePosition: undefined,
      userMessageId: prev?.userMessageId,
      content: prev?.originKind === 'cron_job' ? prev.content : projectPromptContentParts(event.content),
      createdAt: prev?.createdAt ?? event.steeredAt,
      finishedAt: prev?.finishedAt,
      steeredAt: event.steeredAt,
      appendTiming: prev?.appendTiming,
      revision: prev?.revision,
    }));
    ops.push({ op: 'prompt.upsert', prompt: active });
    for (const promptId of event.promptIds) {
      if (promptId === event.activePromptId) continue;
      const steered = this.upsertPrompt(promptId, (prev) => ({
        promptId,
        status: 'completed',
        queuePosition: undefined,
        userMessageId: prev?.userMessageId,
        content: prev?.content,
        createdAt: prev?.createdAt ?? event.steeredAt,
        finishedAt: event.steeredAt,
        steeredAt: event.steeredAt,
        appendTiming: prev?.appendTiming,
        revision: prev?.revision,
      }));
      ops.push({ op: 'prompt.upsert', prompt: steered });
    }
    return [...ops, ...this.compactQueuedPositions()];
  }

  private insertQueueSlot(id: string, queueIndex: number | undefined): void {
    if (this.queueOrderList.includes(id)) return;
    const slot = queueIndex === undefined
      ? this.queueOrderList.length
      : Math.min(Math.max(0, queueIndex), this.queueOrderList.length);
    this.queueOrderList.splice(slot, 0, id);
  }

  private removeQueueSlot(id: string): void {
    const index = this.queueOrderList.indexOf(id);
    if (index >= 0) this.queueOrderList.splice(index, 1);
  }

  private compactQueuedPositions(): TranscriptOperation[] {
    const ops: TranscriptOperation[] = [];
    for (const [slot, id] of this.queueOrderList.entries()) {
      if (id.startsWith('\u0000model-switch:')) continue;
      const prior = this.prompts.get(id);
      if (prior?.status !== 'queued' || prior.queuePosition === undefined || prior.queuePosition === slot) continue;
      const updated = { ...prior, queuePosition: slot };
      this.prompts.set(id, updated);
      ops.push({ op: 'prompt.upsert', prompt: updated });
    }
    return [...ops, ...this.syncSwitchPositionOps()];
  }

  private syncSwitchPositionOps(): TranscriptOperation[] {
    const next = new Map<string, number>();
    for (const [slot, id] of this.queueOrderList.entries()) {
      if (id.startsWith('\u0000model-switch:')) {
        next.set(id.slice('\u0000model-switch:'.length), slot);
      }
    }
    if (
      next.size === this.emittedSwitchPositions.size &&
      [...next.entries()].every(([operationId, slot]) => this.emittedSwitchPositions.get(operationId) === slot)
    ) {
      return [];
    }
    this.emittedSwitchPositions.clear();
    for (const [operationId, slot] of next) this.emittedSwitchPositions.set(operationId, slot);
    return [{
      op: 'meta.merge',
      meta: { modelSwitchQueuePositions: next.size === 0 ? null : Object.fromEntries(next) },
    }];
  }

  private upsertPrompt(
    promptId: string,
    build: (prev: TranscriptPrompt | undefined) => TranscriptPrompt,
  ): TranscriptPrompt {
    const previous = this.prompts.get(promptId);
    const built = build(previous);
    const next = built.runtimeControls !== undefined || previous?.runtimeControls === undefined
      ? built : { ...built, runtimeControls: previous.runtimeControls };
    const withSteer = next.steerAccepted !== undefined || previous?.steerAccepted === undefined
      ? next : { ...next, steerAccepted: previous.steerAccepted };
    const prompt = previous?.originKind === undefined ? withSteer : {
      ...withSteer,
      originKind: previous.originKind,
      originDeliveryMode: previous.originDeliveryMode,
    };
    this.prompts.set(promptId, prompt);
    return prompt;
  }

  /**
   * `requested` — entity-only emission: the global interaction entity
   * (`interaction.upsert`), addressed by id, pagination-proof, visible at
   * 'turn' grade. Interactions never appear as inline step frames. The
   * entity's `toolCallId` (the timeline anchor) is read from the payload
   * when present and omitted otherwise; an unanchored interaction renders
   * floating in consumers.
   */
  mapInteractionRequested(interaction: LiveAdapterInteraction): TranscriptOperation[] {
    const request = projectQuestionRequest(interaction);
    const payload = interaction.payload as { toolCallId?: unknown };
    const toolCallId = typeof payload.toolCallId === 'string' ? payload.toolCallId : undefined;
    const entity: TranscriptInteraction = {
      interactionId: interaction.id,
      interactionKind: interaction.kind,
      toolCallId,
      origin: interaction.origin,
      anchor: toolCallId === undefined ? undefined : { kind: 'tool_call', toolCallId },
      state: 'pending',
      request,
    };
    this.interactions.set(interaction.id, entity);
    return [{ op: 'interaction.upsert', interaction: entity }];
  }

  /**
   * `resolved` — terminal state plus the raw engine response on the entity;
   * when the linked tool call is known, re-emit its frame with the
   * `approvalId` back-link.
   */
  mapInteractionResolved(id: string, response: unknown): TranscriptOperation[] {
    const record = this.interactions.get(id);
    if (record === undefined) return [];
    this.interactions.delete(id);
    const state = projectInteractionEndState(record.interactionKind, response);
    const ops: TranscriptOperation[] = [
      { op: 'interaction.upsert', interaction: { ...record, state, response } },
    ];
    const toolCallId = record.toolCallId;
    if (toolCallId !== undefined) {
      const hit = this.adoptToolFrame(toolCallId) ?? this.toolFrames.get(toolCallId);
      if (hit !== undefined) {
        const toolFrame: ToolCallFrame = { ...hit.frame, approvalId: id };
        this.toolFrames.set(toolCallId, { ...hit, frame: toolFrame });
        ops.push({ op: 'frame.upsert', turnId: hit.turnId, stepId: hit.stepId, frame: toolFrame });
      }
    }
    return ops;
  }
}

function projectQuestionRequest(interaction: LiveAdapterInteraction): unknown {
  if (interaction.kind !== 'question') return interaction.payload;
  type Question = {
    readonly question?: unknown;
    readonly header?: unknown;
    readonly body?: unknown;
    readonly options?: readonly { readonly label?: unknown; readonly description?: unknown }[];
    readonly multiSelect?: unknown;
    readonly otherLabel?: unknown;
    readonly otherDescription?: unknown;
  };
  const payload = interaction.payload as {
    readonly questions?: readonly Question[];
    readonly turnId?: unknown;
    readonly toolCallId?: unknown;
  };
  if (!Array.isArray(payload.questions)) return interaction.payload;
  return {
    ...payload,
    question_id: interaction.id,
    turn_id: typeof payload.turnId === 'number' ? payload.turnId : undefined,
    tool_call_id: typeof payload.toolCallId === 'string' ? payload.toolCallId : undefined,
    questions: (payload.questions as readonly Question[]).map((question, questionIndex) => ({
      id: `q_${questionIndex}`,
      question: question.question,
      header: question.header,
      body: question.body,
      options: (question.options ?? []).map((option, optionIndex) => ({
        id: `opt_${questionIndex}_${optionIndex}`,
        label: option.label,
        description: option.description,
      })),
      multi_select: question.multiSelect,
      allow_other: true,
      other_label: question.otherLabel,
      other_description: question.otherDescription,
    })),
    created_at:
      interaction.createdAt === undefined
        ? undefined
        : new Date(interaction.createdAt).toISOString(),
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function isTerminalPromptStatus(status: TranscriptPrompt['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted' || status === 'blocked';
}

function epochMsToIso(value: number): string {
  return new Date(value).toISOString();
}

function restOf(event: { readonly type: string; readonly time?: number }): Record<string, unknown> {
  const { type: _type, time: _time, ...rest } = event;
  return rest;
}

function mapTurnOrigin(origin: unknown): TurnOrigin {
  const candidate = origin as { kind?: unknown } | null | undefined;
  const kind = typeof candidate?.kind === 'string' ? candidate.kind : undefined;
  switch (kind) {
    case 'user':
      return { kind: 'user', payload: origin };
    case 'cron_job':
    case 'cron_missed': {
      const jobId = (candidate as { jobId?: unknown }).jobId;
      return {
        kind: 'cron',
        taskId: typeof jobId === 'string' ? jobId : undefined,
        payload: origin,
      };
    }
    case 'task':
    case 'background_task': {
      const taskId = (candidate as { taskId?: unknown }).taskId;
      return typeof taskId === 'string'
        ? { kind: 'task', taskId, payload: origin }
        : { kind: 'other', payload: origin };
    }
    case 'hook_result':
      return { kind: 'hook', payload: origin };
    case 'compaction_summary':
      return { kind: 'compaction', payload: origin };
    case 'shell_command':
      return { kind: 'user', payload: origin };
    default:
      return { kind: 'other', payload: origin };
  }
}

function mapTurnEndState(reason: 'completed' | 'cancelled' | 'failed' | 'blocked'): TurnState {
  switch (reason) {
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
    case 'blocked':
      return 'failed';
  }
}

function turnOrdinalOf(turnId: string | undefined): number | undefined {
  if (turnId === undefined || !/^t\d+$/.test(turnId)) return undefined;
  const ordinal = Number(turnId.slice(1));
  return Number.isSafeInteger(ordinal) ? ordinal : undefined;
}

function mapTaskKind(kind: string): TranscriptTask['kind'] {
  switch (kind) {
    case 'process':
    case 'shell':
      return 'shell';
    case 'agent':
    case 'subagent':
      return 'subagent';
    default:
      return 'other';
  }
}

interface LiveContentMedia {
  readonly mediaType: string;
  readonly source?: AttachmentSource;
  readonly name?: string;
  readonly size?: number;
}

function contentPartResourceLink(value: unknown): {
  readonly uri: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly title?: string;
  readonly description?: string;
} | undefined {
  const part = objectRecord(value);
  const link = objectRecord(part?.['resourceLink']);
  const uri = stringValue(link?.['uri']);
  if (uri === undefined) return undefined;
  return {
    uri,
    name: stringValue(link?.['name']),
    mimeType: stringValue(link?.['mimeType']),
    size: numberValue(link?.['size']),
    title: stringValue(link?.['title']),
    description: stringValue(link?.['description']),
  };
}

function contentPartMedia(value: unknown): LiveContentMedia | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const part = value as Record<string, unknown>;
  const type = typeof part['type'] === 'string' ? part['type'] : undefined;
  const attachment = objectRecord(part['attachment']);
  const nestedKey = type === 'image_url' ? 'imageUrl' : type === 'video_url' ? 'videoUrl' : type === 'audio_url' ? 'audioUrl' : undefined;
  const nested = nestedKey === undefined ? objectRecord(part['source']) : objectRecord(part[nestedKey]);
  const nestedAttachment = objectRecord(nested?.['attachment']);
  const metadata = nestedAttachment ?? attachment;
  const fileId = stringValue(metadata?.['fileId']) ?? stringValue(metadata?.['file_id'])
    ?? stringValue(nested?.['fileId']) ?? stringValue(nested?.['file_id']) ?? stringValue(part['fileId']);
  const mimeType = stringValue(metadata?.['mimeType']) ?? stringValue(metadata?.['mediaType'])
    ?? stringValue(nested?.['mimeType']) ?? stringValue(nested?.['media_type']);
  const kind = type === 'image_url' || type === 'image' ? 'image'
    : type === 'video_url' || type === 'video' ? 'video'
      : type === 'audio_url' || type === 'audio' ? 'audio' : undefined;
  if (type === 'text' && metadata !== undefined) {
    return {
      mediaType: mimeType ?? 'application/octet-stream',
      source: fileId === undefined ? undefined : { kind: 'session_media', fileId },
      name: stringValue(metadata['name']),
      size: numberValue(metadata['size']),
    };
  }
  if (kind === undefined) return undefined;
  const url = mediaUrlFromPart(part)?.url ?? stringValue(nested?.['url']);
  const managedId = fileId ?? (url === undefined ? undefined : sessionMediaIdFromBlobUrl(url) ?? parseDaemonFileRefFileId(url));
  const source = managedId === undefined
    ? url === undefined ? undefined : { kind: 'url' as const, url }
    : { kind: 'session_media' as const, fileId: managedId };
  return {
    mediaType: mimeType ?? `${kind}/*`,
    source,
    name: stringValue(metadata?.['name']) ?? stringValue(nested?.['name']) ?? stringValue(part['name']),
    size: numberValue(metadata?.['size']) ?? numberValue(nested?.['size']),
  };
}

function contentPartMediaList(value: unknown): LiveContentMedia[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((part) => {
    const media = contentPartMedia(part);
    return media === undefined ? [] : [media];
  });
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const TODO_LIST_TOOL_NAME = 'TodoList';
const TODO_ENTITY_ID = 'todo';

function todoWriteItems(input: unknown): TranscriptTodo['items'] | undefined {
  const todos = (input as { todos?: unknown } | undefined)?.todos;
  if (!Array.isArray(todos)) return undefined;
  const items: { title: string; status: 'pending' | 'in_progress' | 'done' }[] = [];
  for (const entry of todos) {
    const title = (entry as { title?: unknown } | undefined)?.title;
    const status = (entry as { status?: unknown } | undefined)?.status;
    if (typeof title !== 'string') return undefined;
    if (status !== 'pending' && status !== 'in_progress' && status !== 'done') return undefined;
    items.push({ title, status });
  }
  return items;
}

function parseToolArgs(args: unknown): unknown {
  if (typeof args !== 'string' || args.length === 0) return args;
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
}
