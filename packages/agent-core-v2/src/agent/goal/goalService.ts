import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { TurnStarted } from '#/agent/loop/turnEvents';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { PromptCompleted, promptLaunchingKey } from '#/agent/prompt/promptService';
import { TurnEnded } from '#/agent/loop/turnOps';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { Disposable, MutableDisposable, type IDisposable } from '#/_base/di/lifecycle';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { sliceUtf16 } from '#/_base/text/utf16';
import { LifecycleScope } from '#/app/scopes';
import { IWorkAdmissionService, type WorkAdmission } from '#/app/workAdmission/workAdmission';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';

import { abortError } from '#/_base/utils/abort';
import { isPlainRecord } from '#/_base/utils/canonical-args';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { ContextAppendMessage } from '#/agent/contextMemory/contextEvents';
import type { ContextMessage, PromptOrigin } from '#/agent/contextMemory/types';
import { GoalInjection, buildGoalFollowUpGuidance } from '#/agent/goal/injection/goalInjection';
import {
  IAgentLoopService,
  type AfterStepContext,
  type BeforeStepContext,
  type EnqueueReceipt,
} from '#/agent/loop/loop';
import { LOOP_CONTROL_SECTION, type LoopControl } from '#/agent/loop/configSection';
import { LoopErrors } from '#/agent/loop/errors';
import { ContinuationStepRequest, MessageStepRequest } from '#/agent/loop/stepRequest';
import { IAgentProfileService } from '#/agent/profile/profile';
import { isExternalExecutorProfile } from '#/agent/fullCompaction/proactiveRenewal';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentSystemReminderService, wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { IAgentTaskService, timingBlockerScope } from '#/agent/task/task';
import { TaskSettlementReady } from '#/agent/task/taskOps';
import type { ExecutableToolResult } from '#/tool/toolContract';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import type { PermissionMode } from '#/agent/permissionPolicy/types';
import { IAgentToolApprovalService } from '#/agent/toolApproval/toolApproval';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import type { BeforeToolExecuteEvent } from '#/agent/toolExecutor/toolHooks';
import { IAgentUsageService, type UsageRecordedContext } from '#/agent/usage/usage';
import type { GoalBudgetProperties } from '#/app/telemetry/events';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IConfigService } from '#/app/config/config';
import { IFlagService } from '#/app/flag/flag';
import {
  ErrorCodes,
  Error2,
  toKimiErrorPayload,
  type KimiErrorPayload,
} from '#/errors';
import { IEventBus } from '#/app/event/eventBus';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { defineState } from '#/state/state';

import { IAgentGoalService, type GoalHistoryRewriteHandle, type GoalReasonInput, type ResumeGoalInput } from './goal';
import { TASK_WAIT_FLAG_ID } from '#/agent/tools/task/task-wait/flag';
import { IGoalDeadlineScheduler } from './goalDeadlineScheduler';
import { goalSnapshot } from './goalSnapshot';
import { MAX_TIMER_DELAY_MS } from '#/_base/utils/timer';
import {
  GoalClear,
  GoalCreate,
  GoalForked,
  goalKey,
  GoalUpdate,
  GoalUpdated,
  type GoalState,
} from './goalOps';
import type {
  CreateGoalInput,
  GoalActor,
  GoalBudgetLimits,
  GoalBudgetReport,
  GoalChange,
  GoalChangeStats,
  GoalSnapshot,
  GoalStatus,
  GoalToolResult,
  UpdateGoalInput,
} from './types';

const MAX_GOAL_OBJECTIVE_LENGTH = 4000;

const MAX_GOAL_COMPLETION_CRITERION_LENGTH = MAX_GOAL_OBJECTIVE_LENGTH;

const GOAL_CANCELLED_REMINDER = [
  'The user cancelled the current goal.',
  'Ignore earlier active-goal reminders for that goal.',
  'Handle the next user request normally unless the user starts or resumes a goal.',
].join(' ');

const GOAL_FORK_CLEARED_REMINDER = [
  'This fork does not have a current goal.',
  'Ignore earlier active-goal reminders from the source session.',
  'Handle requests normally unless the user starts a new goal.',
].join(' ');

const GOAL_FORK_CLEARED_REMINDER_NAME = 'goal_fork_cleared';

const GOAL_CONTINUATION_ORIGIN: PromptOrigin = {
  kind: 'system_trigger',
  name: 'goal_continuation',
};
const GOAL_RATE_LIMIT_PAUSE_REASON = 'Paused after provider rate limit';
const GOAL_PROVIDER_CONNECTION_PAUSE_PREFIX = 'Paused after provider connection error';
const GOAL_PROVIDER_AUTH_PAUSE_PREFIX = 'Paused after provider authentication error';
const GOAL_PROVIDER_API_PAUSE_PREFIX = 'Paused after provider API error';
const GOAL_MODEL_CONFIG_PAUSE_PREFIX = 'Paused after model configuration error';
const GOAL_RUNTIME_PAUSE_PREFIX = 'Paused after runtime error';
const GOAL_CONTINUATION_FAILURE_PAUSE_PREFIX = 'Paused after goal continuation failure';
const GOAL_PROVIDER_FILTERED_PAUSE_REASON = 'Paused after provider safety policy block';
const GOAL_BUDGET_BLOCK_PREFIX = 'Blocked after goal budget reached';
const LLM_NOT_SET_MESSAGE = 'LLM not set, send "/login" to login';

const GOAL_BUDGET_STOP_REMINDER_NAME = 'goal_budget_stop';

const GOAL_BUDGET_STOP_REMINDER = [
  "The goal's hard budget was reached and the goal is now blocked; the user can resume it with /goal resume.",
  'Stop immediately.',
  'Do not call any more tools: they will be rejected.',
  'Write a brief final status message summarizing the progress so far.',
].join(' ');

const GOAL_BUDGET_TOOLS_REJECTED_MESSAGE =
  'Goal budget exhausted; tool calls are rejected. Write your final message.';
const GOAL_STALE_TOOL_RESULT =
  'Goal changed since this turn started; ignored stale goal tool call.';

const GOAL_CONTINUATION_PROMPT = [
  'Continue the active goal from the current state. Apply the latest user instructions,',
  'active goal constraints, and still-valid evidence. Advance the next useful action without',
  'repeating completed work. If every explicit requirement is now verified or a genuine',
  'impasse is established, use Goal({action:"update",status:"complete"}) or',
  'Goal({action:"update",status:"blocked"}) accordingly; otherwise continue under the existing authorization.',
].join(' ');

const GOAL_STEP_CAP_CONTINUATION_PROMPT = [
  'The previous goal turn reached the per-turn step limit before finishing its work,',
  'so a new turn was started for you. Continue from its verified state.',
  GOAL_CONTINUATION_PROMPT,
].join(' ');

interface GoalForkNoticeState {
  readonly goalPresent: boolean;
  readonly reminderPending: boolean;
}

interface PendingContinuation {
  readonly receipt: Pick<EnqueueReceipt, 'abort'>;
  readonly goalId: string;
  turnId?: number;
}

interface ResumeContinuation {
  readonly turnId: number;
  readonly goalId: string;
}

export const goalForkNoticeKey = defineState(
  'goalForkNotice',
  (): GoalForkNoticeState => ({ goalPresent: false, reminderPending: false }),
).replayable({ schema: z.custom<GoalForkNoticeState>() })
  .on(GoalCreate, (s) => {
    s.goalPresent = true;
  })
  .on(GoalClear, (s) => {
    s.goalPresent = false;
  })
  .on(GoalForked, (s) => {
    s.reminderPending = s.goalPresent || s.reminderPending;
    s.goalPresent = false;
  })
  .on(ContextAppendMessage, (s, e) => {
    if (s.reminderPending && isGoalForkClearedReminder(e.message)) {
      s.reminderPending = false;
    }
  });

function isGoalForkClearedReminder(message: ContextMessage | undefined): boolean {
  const origin = message?.origin;
  if (origin?.kind === 'injection') return origin.variant === GOAL_FORK_CLEARED_REMINDER_NAME;
  return origin?.kind === 'system_trigger' && origin.name === GOAL_FORK_CLEARED_REMINDER_NAME;
}

function isGoalContinuationOrigin(origin: TurnStarted['origin']): boolean {
  return origin.kind === 'system_trigger' && origin.name === 'goal_continuation';
}

function isIndependentScheduledOrigin(origin: PromptOrigin): boolean {
  return origin.kind === 'cron_job' || origin.kind === 'cron_missed';
}

export const goalLiveTurnIdKey = defineState<number | undefined>(
  'goal.liveTurnId',
  () => undefined as number | undefined,
);
export const goalGoalDrivenTurnsKey = defineState<Map<number, string>>(
  'goal.goalDrivenTurns',
  () => new Map(),
);
export const goalCountedGoalTurnsKey = defineState<Set<number>>(
  'goal.countedGoalTurns',
  () => new Set(),
);
export const goalGoalStarterTurnsKey = defineState<Set<number>>(
  'goal.goalStarterTurns',
  () => new Set(),
);
export const goalGoalOutcomeToolResultTurnsKey = defineState<Map<number, string>>(
  'goal.goalOutcomeToolResultTurns',
  () => new Map(),
);
export const goalGoalOutcomeContinuationTurnsKey = defineState<Set<number>>(
  'goal.goalOutcomeContinuationTurns',
  () => new Set(),
);
export const goalBudgetGraceTurnsKey = defineState<Set<number>>(
  'goal.budgetGraceTurns',
  () => new Set(),
);
export const goalPendingContinuationGoalsKey = defineState<Map<number, string>>(
  'goal.pendingContinuationGoals',
  () => new Map(),
);
export const goalGoalTurnTargetsKey = defineState<Map<number, string>>(
  'goal.goalTurnTargets',
  () => new Map(),
);
export const goalGoalTurnRevisionsKey = defineState<Map<number, number>>(
  'goal.goalTurnRevisions',
  () => new Map(),
);
export const goalExhaustedTurnBudgetGoalsKey = defineState<Map<number, string>>(
  'goal.exhaustedTurnBudgetGoals',
  () => new Map(),
);
export const goalLiveWallClockStartedAtKey = defineState<number | undefined>(
  'goal.liveWallClockStartedAt',
  () => undefined as number | undefined,
);
export const goalResumeContinuationKey = defineState<ResumeContinuation | undefined>(
  'goal.resumeContinuation',
  () => undefined as ResumeContinuation | undefined,
);

export class AgentGoalService extends Disposable implements IAgentGoalService {
  declare readonly _serviceBrand: undefined;

  private readonly wallClockDeadline = this._register(new MutableDisposable<IDisposable>());
  private readonly goalAdmission = this._register(new MutableDisposable<WorkAdmission>());
  private readonly independentScheduledTurns = new Set<number>();
  private readonly notificationTurns = new Set<number>();
  private readonly continuationTurnIds = new Set<number>();
  private readonly rewriteCancelledTurnIds = new Set<number>();
  private readonly rewriteCancelledPromptIds = new Set<string>();
  private barrierBlockedPrompt = false;
  private historyRewriteBarrierDepth = 0;
  private pendingContinuation?: PendingContinuation;
  private yieldedGoalId?: string;

  constructor(
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @IEventBus private readonly eventBus: IEventBus,
    @IAgentSystemReminderService private readonly reminders: IAgentSystemReminderService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IAgentContextInjectorService injector: IAgentContextInjectorService,
    @IAgentLoopService private readonly loopService: IAgentLoopService,
    @IAgentPromptService private readonly prompts: IAgentPromptService,
    @IAgentTaskService private readonly tasks: IAgentTaskService,
    @IAgentToolExecutorService toolExecutor: IAgentToolExecutorService,
    @IAgentToolRegistryService private readonly toolRegistry: IAgentToolRegistryService,
    @IAgentToolPolicyService private readonly toolPolicy: IAgentToolPolicyService,
    @IAgentToolApprovalService private readonly toolApproval: IAgentToolApprovalService,
    @IAgentPermissionModeService private readonly permissionMode: IAgentPermissionModeService,
    @IAgentUsageService usageService: IAgentUsageService,
    @IConfigService private readonly config: IConfigService,
    @IFlagService private readonly flags: IFlagService,
    @IGoalDeadlineScheduler private readonly deadlineScheduler: IGoalDeadlineScheduler,
    @IAgentScopeContext private readonly agentContext: IAgentScopeContext,
    @IAgentStateService private readonly states: IAgentStateService,
    @ISessionExecutionControl private readonly executionControl: ISessionExecutionControl,
    @IWorkAdmissionService private readonly workAdmission: IWorkAdmissionService,
    @ref(IAgentProfileService) private readonly profileRef?: LiveRef<IAgentProfileService>,
  ) {
    super();
    this.states.contributeState(goalKey);
    this.states.contributeState(goalForkNoticeKey);
    this.states.contributeState(goalLiveTurnIdKey);
    this.states.contributeState(goalGoalDrivenTurnsKey);
    this.states.contributeState(goalCountedGoalTurnsKey);
    this.states.contributeState(goalGoalStarterTurnsKey);
    this.states.contributeState(goalGoalOutcomeToolResultTurnsKey);
    this.states.contributeState(goalGoalOutcomeContinuationTurnsKey);
    this.states.contributeState(goalBudgetGraceTurnsKey);
    this.states.contributeState(goalPendingContinuationGoalsKey);
    this.states.contributeState(goalGoalTurnTargetsKey);
    this.states.contributeState(goalGoalTurnRevisionsKey);
    this.states.contributeState(goalExhaustedTurnBudgetGoalsKey);
    this.states.contributeState(goalLiveWallClockStartedAtKey);
    this.states.contributeState(goalResumeContinuationKey);
    if (!this.isSupportedAgent) return;
    this._register(
      new GoalInjection(
        {
          getGoal: () => this.getGoal().goal,
          isTaskWaitEnabled: () => this.isTaskWaitAvailable(),
          shouldInject: () => {
            const turnId = this.liveTurnId;
            return turnId === undefined || !this.independentScheduledTurns.has(turnId);
          },
        },
        injector,
      ),
    );
    this._register(
      this.dispatcher.hooks.onDidRestore.register('goal', async (_ctx, next) => {
        this.normalizeAfterReplay();
        await next();
      }),
    );
    this._register(
      this.eventBus.subscribe(TurnStarted, (e) => {
        this.yieldedGoalId = undefined;
        this.handleTurnLaunched(e.turnId, e.origin);
      }),
    );
    this._register(
      usageService.onDidRecord((ctx) => this.handleUsageRecorded(ctx)),
    );
    this._register(
      loopService.hooks.onWillBeginStep.register('goal-count-turn', async (ctx, next) => {
        await this.handleBeforeStep(ctx);
        await next();
      }),
    );
    this._register(
      loopService.hooks.onDidFinishStep.register('goal-outcome-continuation', async (ctx, next) => {
        this.handleAfterStep(ctx);
        await next();
      }),
    );
    this._register(
      toolExecutor.onBeforeExecuteTool((event) => {
        if (
          !isGoalCreateTool(event.toolCall.name, event.args) ||
          this.permissionMode.mode === 'auto' ||
          event.execution.display?.kind !== 'goal_start'
        ) {
          return;
        }
        event.waitUntil(async () =>
          this.toolApproval.requestToolApproval(
            event,
            {
              kind: 'ask',
              resolveApproval: (approval) => {
                if (approval.decision !== 'approved') return undefined;
                const mode = toGoalStartReviewPermissionMode(approval.selectedLabel);
                if (mode !== undefined && mode !== this.permissionMode.mode) {
                  this.permissionMode.setMode(mode);
                }
                return undefined;
              },
            },
            'goal-start-review-ask',
          ),
        );
      }),
    );
    this._register(
      toolExecutor.onBeforeExecuteTool((event) => {
        if (this.budgetGraceTurns.has(event.turnId)) {
          event.veto({ output: GOAL_BUDGET_TOOLS_REJECTED_MESSAGE });
          return;
        }
        if (this.isStaleGoalToolCall(event)) {
          event.veto({ output: GOAL_STALE_TOOL_RESULT });
        }
      }),
    );
    this._register(
      toolExecutor.hooks.onDidExecuteTool.register('goal-outcome-tool-result', async (ctx, next) => {
        const goalId = this.goalTurnTarget(ctx.turnId);
        if (
          goalId !== undefined &&
          isTerminalUpdateGoalResult(ctx.toolCall.name, ctx.args, ctx.result)
        ) {
          this.goalOutcomeToolResultTurns.set(ctx.turnId, goalId);
        }
        await next();
      }),
    );
    this._register(
      this.eventBus.subscribe(TurnEnded, (e) => {
        const goalId = this.goalTurnTarget(e.turnId);
        void this.handleTurnEnded(e.turnId, { reason: e.reason, error: e.error }).catch((error) =>
          this.settleGoalAfterContinuationFailure(error, goalId),
        );
      }),
    );
    this._register(this.eventBus.subscribe(TaskSettlementReady, () => {
      const state = this.goalState;
      if (state !== null && state.status === 'active' && this.canLaunchContinuation()) {
        this.launchContinuationTurn(state.goalId);
      }
      this.syncGoalAdmission();
    }));
    if (this.tasks?.onDidChangeWork !== undefined) {
      this._register(this.tasks.onDidChangeWork(() => this.syncGoalAdmission()));
    }
    if (this.executionControl?.onDidChange !== undefined) {
      this._register(this.executionControl.onDidChange(() => this.syncGoalAdmission()));
    }
    this._register(this.eventBus.subscribe(PromptCompleted, (event) => {
      const rewriteCancelled = this.rewriteCancelledPromptIds.delete(event.promptId);
      if (rewriteCancelled) {
        this.yieldedGoalId = undefined;
        return;
      }
      if (this.historyRewriteBarrierDepth > 0) {
        if (event.reason === 'blocked') {
          this.barrierBlockedPrompt = true;
        }
        this.yieldedGoalId = undefined;
        return;
      }
      if (event.reason === 'completed' || this.yieldedGoalId === undefined) return;
      const goalId = this.yieldedGoalId;
      this.yieldedGoalId = undefined;
      if (!this.isActiveGoal(goalId) || this.liveTurnId !== undefined) return;
      const settlement = event.reason === 'blocked'
        ? this.markBlocked({ reason: 'User prompt blocked before goal continuation' }, 'runtime')
        : this.pauseActiveGoal({ reason: 'User prompt failed before goal continuation' }, 'runtime');
      void settlement.catch((error) => this.settleGoalAfterContinuationFailure(error, goalId));
    }));
  }

  private syncGoalAdmission(): void {
    const state = this.goalState;
    if (state?.status !== 'active' || this.executionControl.isDurablyPaused()) {
      this.goalAdmission.clear();
      return;
    }
    const busy = this.liveTurnId !== undefined || this.pendingContinuation !== undefined ||
      this.tasks.list(true).some((task) => timingBlockerScope(task) !== undefined);
    if (!busy) {
      this.goalAdmission.clear();
      return;
    }
    if (this.goalAdmission.value === undefined) {
      try { this.goalAdmission.value = this.workAdmission.acquire('goal'); }
      catch {}
    }
  }

  private get liveTurnId(): number | undefined {
    return this.states.get(goalLiveTurnIdKey);
  }

  private set liveTurnId(value: number | undefined) {
    this.states.set(goalLiveTurnIdKey, value);
  }

  private get goalDrivenTurns(): Map<number, string> {
    return this.states.get(goalGoalDrivenTurnsKey);
  }

  private get countedGoalTurns(): Set<number> {
    return this.states.get(goalCountedGoalTurnsKey);
  }

  private get goalStarterTurns(): Set<number> {
    return this.states.get(goalGoalStarterTurnsKey);
  }

  private get goalOutcomeToolResultTurns(): Map<number, string> {
    return this.states.get(goalGoalOutcomeToolResultTurnsKey);
  }

  private get goalOutcomeContinuationTurns(): Set<number> {
    return this.states.get(goalGoalOutcomeContinuationTurnsKey);
  }

  private get budgetGraceTurns(): Set<number> {
    return this.states.get(goalBudgetGraceTurnsKey);
  }

  private get pendingContinuationGoals(): Map<number, string> {
    return this.states.get(goalPendingContinuationGoalsKey);
  }

  private get goalTurnTargets(): Map<number, string> {
    return this.states.get(goalGoalTurnTargetsKey);
  }

  private get goalTurnRevisions(): Map<number, number> {
    return this.states.get(goalGoalTurnRevisionsKey);
  }

  private get exhaustedTurnBudgetGoals(): Map<number, string> {
    return this.states.get(goalExhaustedTurnBudgetGoalsKey);
  }

  private get liveWallClockStartedAt(): number | undefined {
    return this.states.get(goalLiveWallClockStartedAtKey);
  }

  private set liveWallClockStartedAt(value: number | undefined) {
    this.states.set(goalLiveWallClockStartedAtKey, value);
  }

  private get resumeContinuation(): ResumeContinuation | undefined {
    return this.states.get(goalResumeContinuationKey);
  }

  private set resumeContinuation(value: ResumeContinuation | undefined) {
    this.states.set(goalResumeContinuationKey, value);
  }

  private get isSupportedAgent(): boolean {
    return this.agentContext.agentId === 'main';
  }

  private assertSupportedAgent(): void {
    if (this.isSupportedAgent) return;
    throw new Error2(
      ErrorCodes.GOAL_UNSUPPORTED_AGENT,
      'Goals are only supported by the main agent',
      { details: { agentId: this.agentContext.agentId } },
    );
  }

  private get goalState(): GoalState | null {
    return this.states.get(goalKey);
  }

  getGoal(): GoalToolResult {
    this.assertSupportedAgent();
    const state = this.goalState;
    return { goal: state === null ? null : this.toSnapshot(state) };
  }

  isGoalToolTarget(turnId: number, goalId: string): boolean {
    this.assertSupportedAgent();
    return this.goalTurnTargets.get(turnId) === goalId;
  }

  beginHistoryRewrite(): GoalHistoryRewriteHandle {
    if (this.historyRewriteBarrierDepth === 0) {
      this.barrierBlockedPrompt = false;
    }
    this.historyRewriteBarrierDepth += 1;
    if (this.pendingContinuation !== undefined) {
      if (this.pendingContinuation.turnId !== undefined) {
        this.rewriteCancelledTurnIds.add(this.pendingContinuation.turnId);
      }
      this.cancelPendingContinuation(true, abortError('Goal continuation deferred for history rewrite'));
    }
    let completed = false;
    return {
      markCancellingTurn: (turnId: number | undefined): void => {
        if (turnId !== undefined) this.rewriteCancelledTurnIds.add(turnId);
      },
      markCancellingPrompt: (promptId: string | undefined): void => {
        if (promptId !== undefined) this.rewriteCancelledPromptIds.add(promptId);
      },
      complete: (options?: {
        readonly evaluateScheduling?: boolean;
        readonly replacementOutcome?: 'blocked' | 'failed' | 'cancelled';
      }): void => {
        if (completed) return;
        completed = true;
        this.historyRewriteBarrierDepth = Math.max(0, this.historyRewriteBarrierDepth - 1);
        if (this.historyRewriteBarrierDepth === 0) {
          const blockedDuringBarrier = this.barrierBlockedPrompt;
          this.barrierBlockedPrompt = false;
          if (this.isSupportedAgent) {
            const state = this.goalState;
            if (state !== null && state.status === 'active') {
              if (options?.replacementOutcome === 'blocked' || blockedDuringBarrier) {
                void this.markBlocked({ reason: 'Blocked by UserPromptSubmit hook' }, 'runtime')
                  .catch((error) => this.settleGoalAfterContinuationFailure(error, state.goalId));
              } else if (options?.replacementOutcome === 'failed') {
                void this.pauseActiveGoal({ reason: 'User prompt failed before goal continuation' }, 'runtime')
                  .catch((error) => this.settleGoalAfterContinuationFailure(error, state.goalId));
              } else if (options?.evaluateScheduling === true) {
                if (this.blockIfBudgetReached(state) === null) {
                  this.launchContinuationTurn(state.goalId);
                }
              } else if (this.liveTurnId === undefined && this.pendingContinuation === undefined) {
                this.yieldedGoalId = state.goalId;
              }
            }
          }
          this.syncGoalAdmission();
        }
      },
    };
  }

  createGoal(input: CreateGoalInput, actor: GoalActor = 'user'): Promise<GoalSnapshot> {
    return this.workAdmission.run('goal-create', () => this.createGoalAdmitted(input, actor));
  }

  private async createGoalAdmitted(input: CreateGoalInput, actor: GoalActor): Promise<GoalSnapshot> {
    this.assertSupportedAgent();
    const objective = this.validateObjective(input.objective);
    this.prepareForGoalCreation(input.replace === true);
    const status = input.initialStatus ?? 'active';
    const wallClockResumedAt = status === 'active' ? Date.now() : undefined;
    void this.dispatcher.dispatch(
      new GoalCreate({
        goalId: randomUUID(),
        objective,
        completionCriterion: normalizeCompletionCriterion(input.completionCriterion),
        wallClockResumedAt,
        status,
        followUpTiming: input.followUpTiming ?? 'subagents_done',
        controlRevision: 1,
      }),
    );
    if (status === 'active') this.liveWallClockStartedAt = this.deadlineScheduler.now();
    if (status === 'active') this.adoptStarterTurn(actor);
    const state = this.requireState();
    if (status === 'active') this.refreshWallClockDeadline(state);
    this.emitGoalUpdated(this.toSnapshot(state));
    this.telemetry.track2('goal_created', { actor, replace: input.replace === true });
    return this.toSnapshot(state);
  }

  async updateGoal(input: UpdateGoalInput, actor: GoalActor = 'user'): Promise<GoalSnapshot> {
    this.assertSupportedAgent();
    const state = this.requireState();
    if (state.goalId !== input.goalId) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The goal changed before the edit was applied');
    }
    const controlRevision = state.controlRevision ?? 1;
    if (input.expectedRevision !== undefined && input.expectedRevision !== controlRevision) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The goal definition revision changed');
    }
    const objective = input.objective === undefined ? undefined : this.validateObjective(input.objective);
    const completionCriterion = input.completionCriterion === undefined
      ? undefined
      : input.completionCriterion === null
        ? null
        : normalizeCompletionCriterion(input.completionCriterion) ?? null;
    if (input.budgetLimits !== undefined && actor !== 'user') {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Goal budgets can only be changed by the user in the goal editor');
    }
    const budgetLimits = input.budgetLimits === undefined
      ? undefined
      : this.patchBudgetLimits(state.budgetLimits, input.budgetLimits);
    const definitionChanged =
      (objective !== undefined && objective !== state.objective) ||
      (completionCriterion !== undefined && (completionCriterion ?? undefined) !== state.completionCriterion) ||
      (input.followUpTiming !== undefined && input.followUpTiming !== state.followUpTiming);
    const budgetChanged = budgetLimits !== undefined && (
      budgetLimits.tokenBudget !== state.budgetLimits.tokenBudget ||
      budgetLimits.turnBudget !== state.budgetLimits.turnBudget ||
      budgetLimits.wallClockBudgetMs !== state.budgetLimits.wallClockBudgetMs
    );
    if (!definitionChanged && !budgetChanged) return this.toSnapshot(state);
    if (definitionChanged) {
      this.cancelPendingContinuation(true, abortError('Goal definition changed'));
    }
    void this.dispatcher.dispatch(new GoalUpdate({
      goalId: state.goalId,
      objective,
      completionCriterion,
      followUpTiming: input.followUpTiming,
      budgetLimits,
      controlRevision: controlRevision + 1,
      actor,
    }));
    const next = this.requireState();
    if (budgetChanged) {
      this.telemetry.track2('goal_budget_set', { actor, ...budgetTelemetryProperties(next.budgetLimits) });
    }
    const blocked = this.blockIfBudgetReached(next);
    if (blocked !== null) return blocked;
    if (budgetChanged) this.refreshWallClockDeadline(next);
    this.emitGoalUpdated(this.toSnapshot(next));
    if (definitionChanged && next.status === 'active' && this.canLaunchContinuation()) {
      this.launchContinuationTurn(next.goalId);
    }
    return this.toSnapshot(next);
  }

  private patchBudgetLimits(
    current: GoalBudgetLimits,
    patch: NonNullable<UpdateGoalInput['budgetLimits']>,
  ): GoalBudgetLimits {
    const parsed = z.object({
      tokenBudget: z.number().int().positive().safe().nullable().optional(),
      turnBudget: z.number().int().positive().safe().nullable().optional(),
      wallClockBudgetMs: z.number().int().min(1_000).safe().nullable().optional(),
    }).strict().safeParse(patch);
    if (!parsed.success) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid goal budget limits');
    }
    const limits = { ...current };
    for (const key of ['tokenBudget', 'turnBudget', 'wallClockBudgetMs'] as const) {
      const value = parsed.data[key];
      if (value === null) delete limits[key];
      else if (value !== undefined) limits[key] = value;
    }
    return limits;
  }

  private validateObjective(value: string): string {
    const objective = value.trim();
    if (objective.length === 0) {
      throw new Error2(ErrorCodes.GOAL_OBJECTIVE_EMPTY, 'Goal objective cannot be empty');
    }
    if (objective.length > MAX_GOAL_OBJECTIVE_LENGTH) {
      throw new Error2(
        ErrorCodes.GOAL_OBJECTIVE_TOO_LONG,
        `Goal objective cannot exceed ${MAX_GOAL_OBJECTIVE_LENGTH} characters. Put long content in a file and reference the file path.`,
      );
    }
    return objective;
  }

  private prepareForGoalCreation(replace: boolean): void {
    if (this.goalState === null) return;
    if (!replace) {
      throw new Error2(
        ErrorCodes.GOAL_ALREADY_EXISTS,
        'A goal already exists; use replace to start a new one',
      );
    }
    this.clearInternal('system');
  }

  async pauseGoal(input: GoalReasonInput = {}, actor: GoalActor = 'user'): Promise<GoalSnapshot> {
    this.assertSupportedAgent();
    const state = this.requireState();
    if (state.status === 'paused') {
      return actor === 'user' && state.statusActor !== 'user'
        ? this.applyLifecycle(state, 'paused', input.reason, actor)
        : this.toSnapshot(state);
    }
    if (state.status !== 'active') {
      throw new Error2(
        ErrorCodes.GOAL_STATUS_INVALID,
        `Cannot pause a goal in status "${state.status}"`,
      );
    }
    const liveTurnId = this.liveTurnId;
    const pendingTurnId = this.pendingContinuation?.turnId;
    const snapshot = this.applyLifecycle(state, 'paused', input.reason, actor, {
      preserveLiveContinuation: actor !== 'user',
    });
    if (
      actor === 'user' && liveTurnId !== undefined && liveTurnId !== pendingTurnId &&
      this.goalTurnTarget(liveTurnId) === state.goalId
    ) {
      this.loopService.cancel(liveTurnId, abortError('Goal paused'));
    }
    return snapshot;
  }

  async pauseActiveGoal(
    input: GoalReasonInput = {},
    actor: GoalActor = 'runtime',
  ): Promise<GoalSnapshot | null> {
    this.assertSupportedAgent();
    const state = this.goalState;
    if (state === null || state.status !== 'active') return null;
    return this.applyLifecycle(state, 'paused', input.reason, actor, {
      preserveLiveContinuation: true,
    });
  }

  resumeGoal(input: ResumeGoalInput = {}, actor: GoalActor = 'user'): Promise<GoalSnapshot> {
    return this.workAdmission.run('goal-resume', () => this.resumeGoalAdmitted(input, actor));
  }

  private async resumeGoalAdmitted(input: ResumeGoalInput = {}, actor: GoalActor = 'user'): Promise<GoalSnapshot> {
    this.assertSupportedAgent();
    const state = this.requireState();
    if (state.status === 'active') return this.toSnapshot(state);
    if (state.status !== 'paused' && state.status !== 'blocked') {
      throw new Error2(
        ErrorCodes.GOAL_NOT_RESUMABLE,
        `Cannot resume a goal in status "${state.status}"`,
      );
    }
    const continuePaused =
      actor === 'user' && state.status === 'paused' && input.continueIfPaused === true;
    const shouldContinue =
      continuePaused ||
      (actor === 'user' && state.status === 'blocked' && input.continueIfBlocked === true);
    const snapshot = this.applyLifecycle(state, 'active', input.reason, actor);
    if (!shouldContinue) return snapshot;
    const budgetBlocked = this.blockIfBudgetReached(this.requireState());
    if (budgetBlocked !== null) return budgetBlocked;
    if (this.canLaunchContinuation()) {
      try {
        this.launchContinuationTurn(state.goalId);
      } catch (error) {
        await this.settleGoalAfterContinuationFailure(error, state.goalId);
        throw error;
      }
    } else if (continuePaused && this.liveTurnId !== undefined) {
      this.resumeContinuation = { turnId: this.liveTurnId, goalId: state.goalId };
    }
    return snapshot;
  }

  async setBudgetLimits(
    input: { readonly budgetLimits: GoalBudgetLimits },
    actor: GoalActor = 'user',
  ): Promise<GoalSnapshot> {
    this.assertSupportedAgent();
    const state = this.requireState();
    if (actor !== 'user') {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Goal budgets can only be changed by the user in the goal editor');
    }
    const budgetLimits = { ...state.budgetLimits, ...input.budgetLimits };
    void this.dispatcher.dispatch(new GoalUpdate({ budgetLimits }));
    const next = this.requireState();
    this.emitGoalUpdated(this.toSnapshot(next));
    this.telemetry.track2('goal_budget_set', {
      actor: actor as GoalActor,
      ...budgetTelemetryProperties(input.budgetLimits),
    });
    const blocked = this.blockIfBudgetReached(next);
    if (blocked !== null) return blocked;
    this.refreshWallClockDeadline(next);
    return this.toSnapshot(next);
  }

  async cancelGoal(_input: GoalReasonInput = {}, actor: GoalActor = 'user'): Promise<GoalSnapshot> {
    this.assertSupportedAgent();
    const state = this.requireState();
    const snapshot = this.toSnapshot(state);
    const liveTurnId = this.liveTurnId;
    const isContinuationTurn = liveTurnId !== undefined && (
      this.continuationTurnIds.has(liveTurnId) ||
      this.pendingContinuation?.turnId === liveTurnId
    );
    if (state.status === 'active' && isContinuationTurn) {
      this.loopService.cancel(liveTurnId, abortError('Goal cancelled'));
    }
    this.clearInternal(actor);
    if (actor === 'user') {
      this.reminders.appendSystemReminder(GOAL_CANCELLED_REMINDER, {
        kind: 'injection',
        variant: 'goal_cancelled',
      });
    }
    return snapshot;
  }

  async markBlocked(
    input: GoalReasonInput = {},
    actor: GoalActor = 'runtime',
  ): Promise<GoalSnapshot | null> {
    this.assertSupportedAgent();
    const state = this.goalState;
    if (state === null || state.status !== 'active') return null;
    const snapshot = this.applyLifecycle(state, 'blocked', input.reason, actor, {
      preserveLiveContinuation: true,
    });
    return snapshot;
  }

  async completeGoal(
    input: GoalReasonInput = {},
    actor: GoalActor = 'user',
  ): Promise<GoalSnapshot> {
    this.assertSupportedAgent();
    const state = this.requireState();
    if (state.status === 'complete') {
      throw new Error2(ErrorCodes.GOAL_STATUS_INVALID, 'Goal is already complete');
    }
    if (actor === 'model' && this.tasks.list(true).some((task) => task.kind === 'agent' && task.goalId === state.goalId)) {
      throw new Error2(ErrorCodes.GOAL_STATUS_INVALID, 'Cannot complete the goal while its subagents are still running');
    }
    this.dispatchCompletion(state, input.reason, actor);
    const completed = this.requireState();
    const snapshot = this.toSnapshot(completed);
    this.emitCompletion(completed, snapshot, input.reason, actor);
    this.trackStatusChanged(completed, actor);
    this.clearInternal(actor, { preserveLiveContinuation: true });
    return snapshot;
  }

  async markComplete(
    input: GoalReasonInput = {},
    actor: GoalActor = 'model',
  ): Promise<GoalSnapshot | null> {
    this.assertSupportedAgent();
    const state = this.goalState;
    if (state === null || state.status !== 'active') return null;
    if (actor === 'model' && this.tasks.list(true).some((task) => task.kind === 'agent' && task.goalId === state.goalId)) {
      throw new Error2(ErrorCodes.GOAL_STATUS_INVALID, 'Cannot complete the goal while its subagents are still running');
    }
    this.dispatchCompletion(state, input.reason, actor);
    const completed = this.requireState();
    const snapshot = this.toSnapshot(completed);
    this.emitCompletion(completed, snapshot, input.reason, actor);
    this.trackStatusChanged(completed, actor);
    this.clearInternal(actor, { preserveLiveContinuation: true });
    return snapshot;
  }

  private dispatchCompletion(state: GoalState, reason: string | undefined, actor: GoalActor): void {
    const wallClockMs = this.settleWallClock(state);
    void this.dispatcher.dispatch(new GoalUpdate({ status: 'complete', reason, wallClockMs, actor }));
  }

  private emitCompletion(
    state: GoalState,
    snapshot: GoalSnapshot,
    reason: string | undefined,
    actor: GoalActor,
  ): void {
    this.emitGoalUpdated(snapshot, {
      kind: 'completion',
      status: 'complete',
      reason,
      stats: this.statsOf(state),
      actor,
    });
  }

  async pauseOnInterrupt(input: GoalReasonInput = {}): Promise<GoalSnapshot | null> {
    this.assertSupportedAgent();
    return this.pauseActiveGoal(input, 'user');
  }

  async recordTokenUsage(tokenDelta: number): Promise<GoalSnapshot | null> {
    this.assertSupportedAgent();
    return this.accountTokenUsage(tokenDelta);
  }

  private accountTokenUsage(tokenDelta: number, goalId?: string): GoalSnapshot | null {
    const state = this.goalState;
    if (state === null || state.status !== 'active' || !matchesGoal(state, goalId)) return null;
    const tokensUsed = state.tokensUsed + Math.max(0, tokenDelta);
    void this.dispatcher.dispatch(new GoalUpdate({ tokensUsed }));
    const next = this.requireState();
    return this.blockIfBudgetReached(next) ?? this.toSnapshot(next);
  }

  async incrementTurn(): Promise<GoalSnapshot | null> {
    this.assertSupportedAgent();
    return this.incrementGoalTurn();
  }

  private incrementGoalTurn(goalId?: string): GoalSnapshot | null {
    const state = this.goalState;
    if (state === null || state.status !== 'active' || !matchesGoal(state, goalId)) return null;
    const turnsUsed = state.turnsUsed + 1;
    void this.dispatcher.dispatch(new GoalUpdate({ turnsUsed }));
    const next = this.requireState();
    this.emitGoalUpdated(this.toSnapshot(next));
    this.telemetry.track2('goal_continued', { turns_used: next.turnsUsed });
    return this.toSnapshot(next);
  }

  private handleTurnLaunched(turnId: number, origin: TurnStarted['origin']): void {
    this.liveTurnId = turnId;
    this.goalTurnTargets.delete(turnId);
    this.goalTurnRevisions.delete(turnId);
    this.exhaustedTurnBudgetGoals.delete(turnId);
    const notificationTurn = origin.kind === 'task';
    if (notificationTurn) this.notificationTurns.add(turnId);
    else this.notificationTurns.delete(turnId);
    if (isGoalContinuationOrigin(origin)) this.continuationTurnIds.add(turnId);
    else this.continuationTurnIds.delete(turnId);
    const independentScheduled = isIndependentScheduledOrigin(origin);
    if (independentScheduled || notificationTurn) {
      this.independentScheduledTurns.add(turnId);
    } else {
      this.independentScheduledTurns.delete(turnId);
    }
    if (!independentScheduled && !notificationTurn && !this.goalDrivenTurns.has(turnId)) {
      const state = this.goalState;
      const continuationGoalId = isGoalContinuationOrigin(origin)
        ? this.pendingContinuationGoals.get(turnId)
        : undefined;
      if (continuationGoalId !== undefined && state?.goalId !== continuationGoalId) {
        this.goalDrivenTurns.set(turnId, continuationGoalId);
      } else if (state?.status === 'active' && this.blockIfBudgetReached(state) === null) {
        this.goalDrivenTurns.set(turnId, state.goalId);
      }
    }
    const state = this.goalState;
    const targetGoalId = this.goalTurnTargets.get(turnId) ?? this.goalDrivenTurns.get(turnId);
    if (state !== null && targetGoalId === state.goalId) {
      this.goalTurnRevisions.set(turnId, state.controlRevision ?? 1);
    }
    this.pendingContinuationGoals.delete(turnId);
    this.goalOutcomeToolResultTurns.delete(turnId);
    this.goalOutcomeContinuationTurns.delete(turnId);
    this.syncGoalAdmission();
  }

  private adoptStarterTurn(actor: GoalActor): void {
    const turnId = this.liveTurnId;
    if (turnId === undefined) return;
    const state = this.goalState;
    if (state === null || state.status !== 'active') return;
    const goalId = this.goalDrivenTurns.get(turnId);
    if (actor === 'model') this.goalTurnTargets.set(turnId, state.goalId);
    this.goalTurnRevisions.set(turnId, state.controlRevision ?? 1);
    if (this.toSnapshot(state).budget.turnBudgetReached) {
      this.exhaustedTurnBudgetGoals.set(turnId, state.goalId);
    } else {
      this.exhaustedTurnBudgetGoals.delete(turnId);
    }
    if (goalId !== undefined) return;
    this.goalDrivenTurns.set(turnId, state.goalId);
    this.countedGoalTurns.add(turnId);
    this.goalStarterTurns.add(turnId);
  }

  private async handleBeforeStep(ctx: BeforeStepContext): Promise<void> {
    const goalId = this.goalDrivenTurns.get(ctx.turnId);
    if (goalId === undefined) return;
    if (this.countedGoalTurns.has(ctx.turnId)) return;
    this.countedGoalTurns.add(ctx.turnId);
    this.incrementGoalTurn(goalId);
  }

  private handleUsageRecorded(ctx: UsageRecordedContext): void {
    const source = ctx.source;
    if (source?.type !== 'turn') return;
    const goalId = this.goalDrivenTurns.get(source.turnId);
    if (goalId === undefined) return;
    this.accountTokenUsage(ctx.usage.output, goalId);
  }

  private handleAfterStep(ctx: AfterStepContext): void {
    if (this.stopAfterBudgetReached(ctx)) return;
    this.enqueueGoalOutcomeContinuation(ctx);
  }

  private stopAfterBudgetReached(ctx: AfterStepContext): boolean {
    const goalId = this.goalTurnTarget(ctx.turnId);
    const state = this.goalState;
    const budget = state === null ? null : this.toSnapshot(state).budget;
    const turnBudgetBlocksCurrentTurn =
      budget?.turnBudgetReached === true &&
      (this.exhaustedTurnBudgetGoals.get(ctx.turnId) === goalId ||
        (state?.status === 'blocked' &&
          state.terminalReason?.startsWith(GOAL_BUDGET_BLOCK_PREFIX) === true));
    if (
      goalId === undefined ||
      state === null ||
      state.goalId !== goalId ||
      budget === null ||
      (!budget.tokenBudgetReached &&
        !budget.wallClockBudgetReached &&
        !turnBudgetBlocksCurrentTurn)
    ) {
      return false;
    }
    const maxSteps = this.config.get<LoopControl>(LOOP_CONTROL_SECTION)?.maxStepsPerTurn;
    if (
      ctx.finishReason === 'tool_calls' &&
      !this.budgetGraceTurns.has(ctx.turnId) &&
      hasStepBudgetRemaining(maxSteps, ctx.step)
    ) {
      this.budgetGraceTurns.add(ctx.turnId);
      this.reminders.appendSystemReminder(GOAL_BUDGET_STOP_REMINDER, {
        kind: 'injection',
        variant: GOAL_BUDGET_STOP_REMINDER_NAME,
      });
      return true;
    }
    ctx.stopTurn = true;
    return true;
  }

  private enqueueGoalOutcomeContinuation(ctx: AfterStepContext): void {
    if (this.goalOutcomeContinuationTurns.has(ctx.turnId)) return;
    const goalId = this.goalTurnTarget(ctx.turnId);
    const outcomeGoalId = this.goalOutcomeToolResultTurns.get(ctx.turnId);
    this.goalOutcomeToolResultTurns.delete(ctx.turnId);
    if (goalId === undefined || outcomeGoalId !== goalId) return;
    const state = this.goalState;
    if (state !== null && state.goalId !== goalId) return;
    this.goalOutcomeContinuationTurns.add(ctx.turnId);
    const maxSteps = this.config.get<LoopControl>(LOOP_CONTROL_SECTION)?.maxStepsPerTurn;
    if (!hasStepBudgetRemaining(maxSteps, ctx.step)) return;
    this.loopService.enqueue(new ContinuationStepRequest());
  }

  private async handleTurnEnded(
    turnId: number,
    result: Pick<TurnEnded, 'reason' | 'error'>,
  ): Promise<void> {
    try {
      const notificationTurn = this.notificationTurns.has(turnId);
      const rewriteCancelled = this.rewriteCancelledTurnIds.delete(turnId);
      const { goalId, lifecycleGoalId, starterTurn } = this.clearTurnTracking(turnId);
      const resumeContinuation = this.resumeContinuation;
      if (resumeContinuation?.turnId === turnId) this.resumeContinuation = undefined;
      if (rewriteCancelled && result.reason === 'cancelled') {
        return;
      }
      if (resumeContinuation?.turnId === turnId && result.reason === 'cancelled') {
        const state = this.goalState;
        if (state === null || state.status !== 'active' || state.goalId !== resumeContinuation.goalId) {
          return;
        }
        if (this.blockIfBudgetReached(state) !== null) return;
        this.launchContinuationTurn(resumeContinuation.goalId);
        return;
      }
      if (goalId === undefined || lifecycleGoalId === undefined) {
        if (notificationTurn && result.reason === 'completed') {
          const state = this.goalState;
          if (state !== null && state.status === 'active' && this.blockIfBudgetReached(state) === null) {
            this.launchContinuationTurn(state.goalId);
          }
        }
        return;
      }
      const stepCapped = isMaxStepsTurnFailure(result);
      if (
        !stepCapped &&
        (result.reason === 'blocked' ||
          result.reason === 'cancelled' ||
          result.reason === 'failed')
      ) {
        await this.settleAbnormalTurn(result, lifecycleGoalId);
        return;
      }
      if (starterTurn) this.incrementGoalTurn(goalId);

      const state = this.goalState;
      if (state === null || state.status !== 'active' || state.goalId !== lifecycleGoalId) return;
      if (this.blockIfBudgetReached(state) !== null) return;
      this.launchContinuationTurn(lifecycleGoalId, stepCapped);
    } finally {
      this.syncGoalAdmission();
    }
  }

  private clearTurnTracking(
    turnId: number,
  ): {
    readonly goalId?: string;
    readonly lifecycleGoalId?: string;
    readonly starterTurn: boolean;
  } {
    if (this.pendingContinuation?.turnId === turnId) this.pendingContinuation = undefined;
    if (this.liveTurnId === turnId) this.liveTurnId = undefined;
    const goalId = this.goalDrivenTurns.get(turnId);
    const lifecycleGoalId = this.goalTurnTarget(turnId);
    const starterTurn = this.goalStarterTurns.delete(turnId);
    this.independentScheduledTurns.delete(turnId);
    this.notificationTurns.delete(turnId);
    this.continuationTurnIds.delete(turnId);
    this.goalDrivenTurns.delete(turnId);
    this.countedGoalTurns.delete(turnId);
    this.goalOutcomeToolResultTurns.delete(turnId);
    this.goalOutcomeContinuationTurns.delete(turnId);
    this.budgetGraceTurns.delete(turnId);
    this.pendingContinuationGoals.delete(turnId);
    this.goalTurnTargets.delete(turnId);
    this.goalTurnRevisions.delete(turnId);
    this.exhaustedTurnBudgetGoals.delete(turnId);
    return { goalId, lifecycleGoalId, starterTurn };
  }

  private async settleAbnormalTurn(
    result: Pick<TurnEnded, 'reason' | 'error'>,
    goalId: string,
  ): Promise<boolean> {
    if (!this.isActiveGoal(goalId)) return false;
    if (result.reason === 'blocked') {
      await this.markBlocked({ reason: 'Blocked by UserPromptSubmit hook' });
      return true;
    }
    if (result.reason === 'cancelled') {
      await this.pauseOnInterrupt({ reason: 'Paused after interruption' });
      return true;
    }
    if (result.reason === 'failed') {
      await this.pauseActiveGoal({ reason: goalFailurePauseReason(result.error) });
      return true;
    }
    return false;
  }

  private async settleGoalAfterContinuationFailure(
    error: unknown,
    goalId: string | undefined,
  ): Promise<void> {
    if (goalId === undefined || !this.isActiveGoal(goalId)) return;
    try {
      const reason = pauseReasonWithMessage(
        GOAL_CONTINUATION_FAILURE_PAUSE_PREFIX,
        normalizeGoalErrorPayload(error).message,
      );
      await this.pauseActiveGoal({ reason }, 'system');
    } catch (pauseError) {
      onUnexpectedError(pauseError);
    }
  }

  private isTaskWaitAvailable(): boolean {
    return (
      this.flags.enabled(TASK_WAIT_FLAG_ID) &&
      this.toolRegistry.resolve('TaskWait') !== undefined &&
      this.toolPolicy.isToolActive('TaskWait')
    );
  }

  private launchContinuationTurn(goalId: string, stepCapped = false): void {
    if (this.historyRewriteBarrierDepth > 0) return;
    if (!this.isActiveGoal(goalId)) return;
    if (this.pendingContinuation !== undefined) return;
    const state = this.goalState;
    if (
      state === null ||
      !this.isFollowUpReady(state) ||
      this.states.get(promptLaunchingKey) ||
      this.prompts.hasReadyPending()
    ) {
      this.yieldedGoalId = goalId;
      return;
    }
    this.yieldedGoalId = undefined;
    const prompt = stepCapped ? GOAL_STEP_CAP_CONTINUATION_PROMPT : GOAL_CONTINUATION_PROMPT;
    const message: ContextMessage = {
      role: 'user',
      content: [
        {
          type: 'text',
          text: wrapSystemReminder(`${prompt} ${buildGoalFollowUpGuidance(state, this.isTaskWaitAvailable())}`),
        },
      ],
      toolCalls: [],
      origin: GOAL_CONTINUATION_ORIGIN,
    };
    this.goalAdmission.value ??= this.workAdmission.acquire('goal');
    const profile = this.profileRef?.current;
    if (profile !== undefined && isExternalExecutorProfile(profile.data())) {
      let promptId: string | undefined;
      let aborted = false;
      const pending: PendingContinuation = {
        receipt: {
          abort: () => {
            aborted = true;
            return promptId !== undefined && this.prompts.abort(promptId);
          },
        },
        goalId,
      };
      this.pendingContinuation = pending;
      this.syncGoalAdmission();
      void this.goalAdmission.value.run(() =>
        this.prompts.enqueue({ message, appendTiming: 'agent_idle', parentReceiptManaged: false }),
      )
        .then(async (handle) => {
          promptId = handle.id;
          if (aborted || this.pendingContinuation !== pending) {
            this.prompts.abort(handle.id);
            return;
          }
          const turn = await handle.launched;
          if (turn === undefined) return;
          pending.turnId = turn.id;
          if (!this.goalDrivenTurns.has(turn.id)) {
            this.pendingContinuationGoals.set(turn.id, pending.goalId);
          }
          await turn.result;
        })
        .catch(async (error: unknown) => {
          if (this.pendingContinuation !== pending) return;
          await this.settleGoalAfterContinuationFailure(error, pending.goalId);
        })
        .finally(() => {
          if (pending.turnId !== undefined) this.pendingContinuationGoals.delete(pending.turnId);
          if (this.pendingContinuation === pending) this.pendingContinuation = undefined;
          this.syncGoalAdmission();
        });
      return;
    }
    const request = new MessageStepRequest(message, {
      kind: 'goal_continuation',
      admission: 'newTurn',
    });
    const receipt = this.goalAdmission.value.run(() => this.loopService.enqueue(request));
    const pending: PendingContinuation = { receipt, goalId };
    this.pendingContinuation = pending;
    this.syncGoalAdmission();
    void receipt.assigned
      .then(({ turn }) => {
        pending.turnId = turn.id;
        if (!this.goalDrivenTurns.has(turn.id)) {
          this.pendingContinuationGoals.set(turn.id, pending.goalId);
        }
        return turn.result;
      })
      .catch(async (error: unknown) => {
        if (this.pendingContinuation !== pending) return;
        await this.settleGoalAfterContinuationFailure(error, pending.goalId);
      })
      .finally(() => {
        if (pending.turnId !== undefined) this.pendingContinuationGoals.delete(pending.turnId);
        if (this.pendingContinuation === pending) this.pendingContinuation = undefined;
        this.syncGoalAdmission();
      });
  }

  private canLaunchContinuation(): boolean {
    if (this.historyRewriteBarrierDepth > 0) return false;
    if (this.liveTurnId !== undefined || this.pendingContinuation !== undefined) return false;
    const status = this.loopService.status();
    const pendingKinds = status.pendingRequestKinds;
    const onlyTaskNotifications =
      pendingKinds !== undefined &&
      pendingKinds.length > 0 &&
      pendingKinds.every((kind) => kind === 'task_notification');
    return (
      status.state === 'idle' &&
      status.pendingTurnIds.length === 0 &&
      (!status.hasPendingRequests || onlyTaskNotifications)
    );
  }

  private isFollowUpReady(state: GoalState): boolean {
    const timing = state.followUpTiming ?? 'subagents_done';
    if (this.tasks.hasTimingBlocker) return !this.tasks.hasTimingBlocker(timing);
    return !this.tasks.list(true).some((task) => timing === 'subagents_done' ? task.kind === 'agent' : timingBlockerScope(task) !== undefined);
  }

  private isActiveGoal(goalId: string): boolean {
    const state = this.goalState;
    return state?.status === 'active' && state.goalId === goalId;
  }

  private isStaleGoalToolCall(ctx: BeforeToolExecuteEvent): boolean {
    const toolName = ctx.toolCall.name;
    if (!isGoalMutationTool(toolName, ctx.args)) return false;
    const goalId = this.goalTurnTarget(ctx.turnId);
    if (goalId === undefined) return false;
    const state = this.goalState;
    if (state?.goalId !== goalId) return true;
    const revision = this.goalTurnRevisions.get(ctx.turnId);
    return revision !== undefined && revision !== (state.controlRevision ?? 1);
  }

  private goalTurnTarget(turnId: number): string | undefined {
    return this.goalTurnTargets.get(turnId) ?? this.goalDrivenTurns.get(turnId);
  }

  private cancelPendingContinuation(
    preserveLiveContinuation = false,
    reason?: unknown,
  ): void {
    const pending = this.pendingContinuation;
    const activeTurnId = this.loopService.status().activeTurnId;
    if (
      preserveLiveContinuation &&
      pending?.turnId !== undefined &&
      (pending.turnId === this.liveTurnId || pending.turnId === activeTurnId)
    ) {
      return;
    }
    this.pendingContinuation = undefined;
    const cancellation = reason ?? abortError('Goal continuation cancelled');
    const aborted = pending?.receipt.abort(cancellation);
    if (pending !== undefined && !aborted && pending.turnId !== undefined) {
      this.loopService.cancel(pending.turnId, cancellation);
    }
  }

  private normalizeAfterReplay(): void {
    this.appendForkClearedReminder();
    this.wallClockDeadline.clear();
    this.liveWallClockStartedAt = undefined;
    const state = this.goalState;
    if (state === null) return;
    if (state.status === 'complete') {
      this.clearInternal('runtime', { emit: false, track: false });
      return;
    }
    if (state.status !== 'active') return;

    const reason = 'Paused after agent resume';
    void this.dispatcher.dispatch(
      new GoalUpdate({
        status: 'paused',
        reason,
        wallClockMs: this.settleWallClock(state),
        actor: 'runtime',
      }),
    );
    this.trackStatusChanged(this.requireState(), 'runtime');
  }

  private appendForkClearedReminder(): void {
    if (!this.states.get(goalForkNoticeKey).reminderPending) return;
    this.reminders.appendSystemReminder(GOAL_FORK_CLEARED_REMINDER, {
      kind: 'injection',
      variant: GOAL_FORK_CLEARED_REMINDER_NAME,
    });
  }

  private clearInternal(
    actor: GoalActor,
    opts: { readonly emit?: boolean; readonly track?: boolean; readonly preserveLiveContinuation?: boolean } = {},
  ): void {
    if (this.goalState === null) return;
    this.resumeContinuation = undefined;
    this.cancelPendingContinuation(opts.preserveLiveContinuation === true);
    this.wallClockDeadline.clear();
    this.liveWallClockStartedAt = undefined;
    void this.dispatcher.dispatch(new GoalClear({}));
    if (opts.emit !== false) this.emitGoalUpdated(null);
    if (opts.track !== false) this.telemetry.track2('goal_cleared', { actor });
  }

  private applyLifecycle(
    state: GoalState,
    status: GoalStatus,
    reason: string | undefined,
    actor: GoalActor,
    opts: {
      readonly preserveLiveContinuation?: boolean;
      readonly cancellationReason?: unknown;
    } = {},
  ): GoalSnapshot {
    const wallClockMs = this.settleWallClock(state);
    const wallClockResumedAt = status === 'active' ? Date.now() : undefined;
    if (status === 'active') {
      this.liveWallClockStartedAt = this.deadlineScheduler.now();
    } else if (state.status === 'active' || (status === 'paused' && actor === 'user')) {
      this.resumeContinuation = undefined;
      this.cancelPendingContinuation(
        opts.preserveLiveContinuation === true,
        opts.cancellationReason,
      );
      this.wallClockDeadline.clear();
      this.liveWallClockStartedAt = undefined;
    }
    void this.dispatcher.dispatch(
      new GoalUpdate({
        status,
        reason,
        wallClockMs,
        wallClockResumedAt,
        controlRevision: (state.controlRevision ?? 1) + 1,
        actor,
      }),
    );
    const next = this.requireState();
    if (status === 'active') this.adoptStarterTurn(actor);
    if (status === 'active') this.refreshWallClockDeadline(next);
    this.emitGoalUpdated(this.toSnapshot(next), { kind: 'lifecycle', status, reason, actor });
    this.trackStatusChanged(next, actor);
    return this.toSnapshot(next);
  }

  private trackStatusChanged(state: GoalState, actor: GoalActor): void {
    this.telemetry.track2('goal_status_changed', {
      actor,
      status: state.status,
      turns_used: state.turnsUsed,
      tokens_used: state.tokensUsed,
      wall_clock_ms: this.liveWallClockMs(state),
      ...budgetTelemetryProperties(state.budgetLimits),
    });
  }

  private requireState(): GoalState {
    const state = this.goalState;
    if (state === null) {
      throw new Error2(ErrorCodes.GOAL_NOT_FOUND, 'No current goal');
    }
    return state;
  }

  private emitGoalUpdated(snapshot: GoalSnapshot | null, change?: GoalChange): void {
    this.syncGoalAdmission();
    void this.dispatcher.dispatch(new GoalUpdated({ snapshot, change }));
  }

  private settleWallClock(state: GoalState): number {
    if (state.status === 'active' && this.liveWallClockStartedAt !== undefined) {
      return (
        state.wallClockMs +
        Math.max(0, this.deadlineScheduler.now() - this.liveWallClockStartedAt)
      );
    }
    if (state.status === 'active' && state.wallClockResumedAt !== undefined) {
      return state.wallClockMs + Math.max(0, Date.now() - state.wallClockResumedAt);
    }
    return state.wallClockMs;
  }

  private liveWallClockMs(state: GoalState): number {
    if (state.status === 'active' && this.liveWallClockStartedAt !== undefined) {
      return (
        state.wallClockMs +
        Math.max(0, this.deadlineScheduler.now() - this.liveWallClockStartedAt)
      );
    }
    if (state.status === 'active' && state.wallClockResumedAt !== undefined) {
      return state.wallClockMs + Math.max(0, Date.now() - state.wallClockResumedAt);
    }
    return state.wallClockMs;
  }

  private statsOf(state: GoalState): GoalChangeStats {
    return {
      turnsUsed: state.turnsUsed,
      tokensUsed: state.tokensUsed,
      wallClockMs: this.liveWallClockMs(state),
    };
  }

  private toSnapshot(state: GoalState): GoalSnapshot {
    return goalSnapshot(state, this.liveWallClockMs(state));
  }

  private blockIfBudgetReached(state: GoalState): GoalSnapshot | null {
    if (state.status !== 'active') return null;
    const reason = goalBudgetBlockReason(this.toSnapshot(state).budget);
    if (reason === undefined) return null;
    return this.applyLifecycle(state, 'blocked', reason, 'runtime', {
      preserveLiveContinuation: true,
    });
  }

  private refreshWallClockDeadline(state: GoalState): void {
    this.wallClockDeadline.clear();
    const budgetMs = state.budgetLimits.wallClockBudgetMs;
    if (
      state.status !== 'active' ||
      budgetMs === undefined ||
      this.liveWallClockStartedAt === undefined
    ) {
      return;
    }
    const remainingMs = Math.min(
      MAX_TIMER_DELAY_MS,
      Math.max(0, budgetMs - this.liveWallClockMs(state)),
    );
    this.wallClockDeadline.value = this.deadlineScheduler.schedule(remainingMs, () => {
      this.handleWallClockDeadline();
    });
  }

  private handleWallClockDeadline(): void {
    this.wallClockDeadline.clear();
    const state = this.goalState;
    if (state === null || state.status !== 'active') return;
    const budgetMs = state.budgetLimits.wallClockBudgetMs;
    if (budgetMs === undefined) return;
    if (this.liveWallClockMs(state) < budgetMs) {
      this.refreshWallClockDeadline(state);
      return;
    }
    const reason = goalBudgetBlockReason(this.toSnapshot(state).budget);
    if (reason === undefined) return;
    const cancellation = abortError(reason);
    const liveTurnId = this.liveTurnId;
    const pendingTurnId = this.pendingContinuation?.turnId;
    this.applyLifecycle(state, 'blocked', reason, 'runtime', {
      cancellationReason: cancellation,
    });
    if (liveTurnId !== undefined && liveTurnId !== pendingTurnId) {
      this.loopService.cancel(liveTurnId, cancellation);
    }
  }
}

function matchesGoal(state: GoalState, goalId: string | undefined): boolean {
  return goalId === undefined || state.goalId === goalId;
}

function isGoalMutationTool(toolName: string, args: unknown): boolean {
  if (toolName === 'CreateGoal' || toolName === 'UpdateGoal' || toolName === 'SetGoalBudget') return true;
  if (toolName !== 'Goal' || !isPlainRecord(args)) return false;
  const action = args['action'];
  return action === 'create' || action === 'update' || action === 'set_budget';
}

function isGoalCreateTool(toolName: string, args: unknown): boolean {
  return toolName === 'CreateGoal' || (toolName === 'Goal' && isPlainRecord(args) && args['action'] === 'create');
}

function toGoalStartReviewPermissionMode(label: string | undefined): PermissionMode | undefined {
  if (label === 'auto' || label === 'yolo' || label === 'manual') return label;
  return undefined;
}

function goalBudgetBlockReason(budget: GoalBudgetReport): string | undefined {
  const reached: string[] = [];
  if (budget.turnBudgetReached) {
    reached.push(`turn budget ${budget.turnBudget ?? ''}`.trim());
  }
  if (budget.tokenBudgetReached) {
    reached.push(`token budget ${budget.tokenBudget ?? ''}`.trim());
  }
  if (budget.wallClockBudgetReached) {
    reached.push(`wall-clock budget ${budget.wallClockBudgetMs ?? ''}ms`.trim());
  }
  return reached.length === 0 ? undefined : `${GOAL_BUDGET_BLOCK_PREFIX}: ${reached.join(', ')}`;
}

function budgetTelemetryProperties(limits: GoalBudgetLimits): GoalBudgetProperties {
  return {
    has_token_budget: limits.tokenBudget !== undefined,
    has_turn_budget: limits.turnBudget !== undefined,
    has_wall_clock_budget: limits.wallClockBudgetMs !== undefined,
  };
}

function normalizeCompletionCriterion(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed?.length) return undefined;
  return trimmed.length > MAX_GOAL_COMPLETION_CRITERION_LENGTH
    ? sliceUtf16(trimmed, 0, MAX_GOAL_COMPLETION_CRITERION_LENGTH)
    : trimmed;
}

function hasStepBudgetRemaining(maxSteps: number | undefined, currentStep: number): boolean {
  return maxSteps === undefined || maxSteps <= 0 || currentStep < maxSteps;
}

function isTerminalUpdateGoalResult(
  toolName: string,
  args: unknown,
  result: ExecutableToolResult,
): boolean {
  if (result.isError === true || result.stopTurn !== true || !isPlainRecord(args)) {
    return false;
  }
  if (toolName !== 'UpdateGoal' && !(toolName === 'Goal' && args['action'] === 'update')) return false;
  const status = args['status'];
  return status === 'complete' || status === 'blocked';
}

function isMaxStepsTurnFailure(result: Pick<TurnEnded, 'reason' | 'error'>): boolean {
  return (
    result.reason === 'failed' &&
    normalizeGoalErrorPayload(result.error).code === LoopErrors.codes.LOOP_MAX_STEPS_EXCEEDED
  );
}

function goalFailurePauseReason(error: unknown): string {
  const payload = normalizeGoalErrorPayload(error);
  switch (payload.code) {
    case ErrorCodes.PROVIDER_RATE_LIMIT:
      return GOAL_RATE_LIMIT_PAUSE_REASON;
    case ErrorCodes.PROVIDER_CONNECTION_ERROR:
      return pauseReasonWithMessage(GOAL_PROVIDER_CONNECTION_PAUSE_PREFIX, payload.message);
    case ErrorCodes.PROVIDER_AUTH_ERROR:
      return pauseReasonWithMessage(GOAL_PROVIDER_AUTH_PAUSE_PREFIX, payload.message);
    case ErrorCodes.PROVIDER_FILTERED:
      return GOAL_PROVIDER_FILTERED_PAUSE_REASON;
    case ErrorCodes.PROVIDER_API_ERROR:
      return pauseReasonWithMessage(GOAL_PROVIDER_API_PAUSE_PREFIX, payload.message);
    case ErrorCodes.MODEL_NOT_CONFIGURED:
      return pauseReasonWithMessage(GOAL_MODEL_CONFIG_PAUSE_PREFIX, LLM_NOT_SET_MESSAGE);
    case ErrorCodes.MODEL_CONFIG_INVALID:
      return pauseReasonWithMessage(GOAL_MODEL_CONFIG_PAUSE_PREFIX, payload.message);
    default:
      return pauseReasonWithMessage(GOAL_RUNTIME_PAUSE_PREFIX, payload.message);
  }
}

function normalizeGoalErrorPayload(error: unknown): KimiErrorPayload {
  const payload = toKimiErrorPayload(error);
  if (payload.code === ErrorCodes.MODEL_NOT_CONFIGURED) {
    return { ...payload, message: LLM_NOT_SET_MESSAGE };
  }
  return payload;
}

function pauseReasonWithMessage(prefix: string, message: string | undefined): string {
  const trimmed = message?.trim();
  return trimmed === undefined || trimmed.length === 0 ? prefix : `${prefix}: ${trimmed}`;
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentGoalService,
  AgentGoalService,
  ScopeActivation.OnScopeCreated,
  'goal',
);
