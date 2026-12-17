import { randomUUID } from 'node:crypto';
import type { IDisposable } from '#/_base/di/lifecycle';
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { IInstantiationService, ref, type LiveRef } from '#/_base/di/instantiation';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { frozenExtensionSnapshot } from '#/agent/extensionPorts/frozenSnapshot';

import { Service } from "#/_base/di/service";
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { defineState } from '#/state/state';
import { renderPrompt } from "@kiki/agent-profiles/renderPrompt";
import { buildCompactionSummaryText, buildContextCompactionShape, estimateCompactionRearm, isRealUserInput } from '#/agent/contextMemory/compactionHandoff';
import { trimToSettledContextMessages } from '#/agent/contextMemory/settledTrim';
import { IAgentContextMemoryService, type ContextCompactionInput } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { budgetFileReads, collectFileReads, fileReadLedgerBudget, renderFileReads, withoutFileReadLedgerText } from '#/agent/contextMemory/fileReadLedger';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { tokenCountingKey } from '#/agent/tokenCounting/tokenCountingOps';
import {
  IAgentLLMRequesterService,
  type AgentLLMRequestFinish,
  type LLMRequestCacheInheritanceMode,
  type LLMRequestCacheInheritanceOptions,
} from '#/agent/llmRequester/llmRequester';
import type { LLMRequestTrace } from '#/kosong/contract/requestTrace';
import { MAX_RETRY_AFTER_MS, retryBackoffDelay, sleepForRetry } from '#/_base/utils/retry';
import { RETRY_SECTION, type RetryConfig } from '#/agent/stepRetry/configSection';
import { findRetryPolicy, type RetryBindingIdentity } from '#/agent/stepRetry/retryPolicy';
import { IAgentLoopService, type AfterStepContext, type LoopErrorContext } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { IAgentTaskService } from '#/agent/task/task';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { branchToolLockKey } from '#/features/btw/branchOps';
import { TurnStarted } from '#/agent/loop/turnEvents';
import { TurnEnded } from '#/agent/loop/turnOps';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { isAbortError } from '#/_base/utils/abort';
import { IAgentProfileService, type ProfileModelContext } from '#/agent/profile/profile';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentToolSelectService } from '#/agent/toolSelect/toolSelect';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { ISessionTodoService } from '#/session/todo/sessionTodo';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { renderTodoList, type TodoItem } from '#/session/todo/todoItem';
import { compactionDirectivesBudget, renderTodoNotes } from '#/session/todo/todoNotes';
import { IAgentMemorySnapshot, memoryEntryReference } from '#/app/memory/memorySnapshot';
import { renderMemoryHandoffReferences } from '#/app/memory/memoryProjection';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IConfigService } from '#/app/config/config';
import { extractErrorSummarySource, extractRedactedErrorSummary } from '#/app/telemetry/errorTelemetrySanitize';
import { type LoopControl } from '#/agent/loop/configSection';
import { contextWindowEpochKey } from './windowEpoch';
import { ContextClear, ContextUndo } from '#/agent/contextMemory/contextEvents';
import { ContextStrategyOverrideChanged, contextStrategyOverrideKey } from './contextStrategyOps';
import { evaluateFreshEligibility, type ReasonCode } from './freshEligibility';
import { computeStandingDirectives, relayFileReads, renderLinkedBoardCards, renderPendingReceipts, renderRelay, stripPendingDirectiveSections, type RelayInput } from './relayPackage';
import {
  APIContextOverflowError,
  APIEmptyResponseError,
  APIStatusError,
  isRetryableMalformedFunctionCallError,
  requestDeliveryProvenance,
} from '#/kosong/contract/errors';
import { createUserMessage, isToolCall, isToolCallPart, type Message } from '#/kosong/contract/message';
import type { ToolChoice } from '#/kosong/contract/provider';
import type { Tool } from '#/kosong/contract/tool';
import { inputTotal, type TokenUsage } from '#/kosong/contract/usage';
import { IEventBus } from '#/app/event/eventBus';
import type { CompactionFailedEvent, CompactionFinishedEvent } from '#/app/telemetry/events';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { attachErrorDetails, ErrorCodes, Error2, isCodedError, isError2, toKimiErrorPayload, unwrapErrorCause } from "#/errors";
import { AgentErrorEvent } from '#/agent/mcp/mcpEvents';
import { IEventDispatcher } from '#/state/eventDispatcher';
import compactionInstructionTemplate from './compaction-instruction.md?raw';
import {
  IAgentFullCompactionService,
  type ContextBudgetSnapshot,
  type FullCompactionInput,
  type FullCompactionTask,
  type PrepareSummaryInput,
  type ProactiveWindowRenewalRequest,
  type ProactiveWindowRenewalRequestResult,
} from './fullCompaction';
import {
  PROACTIVE_RENEWAL_REJECTED_VARIANT,
  ProactiveRenewalRejectedError,
  buildUnavailableContextBudget,
  computeProactiveNetReleaseCheck,
  computeRemainingTokens,
  evaluateProactiveRenewalPrecheck,
  isExternalExecutorProfile,
  normalizePositiveLimit,
  type PendingProactiveRenewal,
} from './proactiveRenewal';
import {
  RuntimeCompactionStrategy,
  countCompactionSummaries,
  lastCompactionSummaryIndex,
  type CompactionStrategy,
} from './strategy';
import { reduceCompactionInput } from './compactionInput';
import {
  CompactionBlocked,
  CompactionCancelled,
  CompactionCompleted,
  fullCompactionKey,
  FullCompactionBegin,
  FullCompactionCancel,
  FullCompactionComplete,
} from './compactionOps';
import {
  type CompactionBeginData,
  type CompactionResult,
} from './types';
import { Emitter, type Event } from '#/_base/event';
import { OrderedHookSlot } from '#/hooks';
import { resolveAutoCompact, type ResolvedAutoCompact } from './autoCompact';
import { AutoCompactOverrideChanged, autoCompactOverrideKey } from './autoCompactOps';
import { AgentStatusUpdated } from '#/agent/usage/usageEvents';
import {
  compactionFailureKind,
  CompactionToolOutputError,
  describeCompactionFailure,
  isRetryableCompactionError,
  isStreamedSafetyRefusalText,
} from './compactionFailure';

export const MAX_COMPACTION_RETRY_ATTEMPTS = 3;
const DEFAULT_COMPACTION_MAX_COMPLETION_TOKENS = 128 * 1024;
const OVERFLOW_CONTEXT_SAFETY_RATIO = 0.85;
const OBSERVED_CONTEXT_LIMIT_MIN_RATIO = 0.25;
const OVERFLOW_STATUS_RECOVERY_RATIO = 0.5;
const MAX_COMPACTION_OVERFLOW_SHRINK_ATTEMPTS = 6;
const OVERFLOW_INPUT_TARGET_RATIO = 0.75;
const MIN_OVERFLOW_TIGHTEN_FACTOR = 0.125;
const OVERFLOW_TAIL_ESCALATION_RATIO = 0.5;
const EMPTY_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {},
};

type CompactionTelemetryProperties = Pick<
  CompactionFinishedEvent,
  'input_tokens' | 'output_tokens' | 'input_cache_read' | 'input_cache_creation'
>;

interface ActiveCompaction extends FullCompactionTask {
  readonly originTurnId?: number;
  readonly overflowRecovery?: { readonly attempt: number };
  readonly proactiveRenewal?: PendingProactiveRenewal;
  readonly quiescence?: IDisposable;
  trace?: LLMRequestTrace;
  committedResult?: CompactionResult;
  appliedResult?: CompactionResult;
  appliedInput?: ContextCompactionInput;
  completeDispatched?: boolean;
  committedBoundaryRan?: boolean;
  persistBlocked?: boolean;
  phase: 'preparing' | 'committing' | 'finalizing';
  blockedByTurn: boolean;
}

class CompactionPersistError extends Error {
  constructor(cause: unknown) {
    super('Compaction was not durable; the same operation can retry without changing strategy.');
    this.name = 'CompactionPersistError';
    this.cause = cause;
  }
}

interface CompactionAttemptResult {
  readonly summary: string;
  readonly summaryOutputTokens?: number;
  readonly usage: TokenUsage | null;
  readonly traceId?: string;
}

class CompactionTruncatedError extends Error {
  constructor() {
    super('Compaction response was truncated before producing a complete summary.');
    this.name = 'CompactionTruncatedError';
  }
}

export const fullCompactionCompactionCountInTurnKey = defineState<number>(
  'fullCompaction.compactionCountInTurn',
  () => 0,
);
export const fullCompactionObservedMaxContextTokensByModelKey = defineState<Map<string, number>>(
  'fullCompaction.observedMaxContextTokensByModel',
  () => new Map(),
);
export const fullCompactionProvenMaxContextTokensByModelKey = defineState<Map<string, number>>(
  'fullCompaction.provenMaxContextTokensByModel',
  () => new Map(),
);
export const fullCompactionLastCompactedTokenCountKey = defineState<number | null>(
  'fullCompaction.lastCompactedTokenCount',
  () => null,
);
export const fullCompactionConsecutiveOverflowCompactionsKey = defineState<number>(
  'fullCompaction.consecutiveOverflowCompactions',
  () => 0,
);
export const fullCompactionActiveTurnIdKey = defineState<number | undefined>(
  'fullCompaction.activeTurnId',
  () => undefined as number | undefined,
);

export class AgentFullCompactionService extends Service implements IAgentFullCompactionService {
  declare readonly _serviceBrand: undefined;
  readonly hooks: IAgentFullCompactionService['hooks'] = {
    onWillCompact: new OrderedHookSlot<FullCompactionTask>(),
    onDidCommit: new OrderedHookSlot<FullCompactionTask>(),
  };
  private readonly _onDidFinishCompaction = this._register(new Emitter<FullCompactionTask>());
  readonly onDidFinishCompaction: Event<FullCompactionTask> = this._onDidFinishCompaction.event;

  private readonly strategy: CompactionStrategy;
  private _compacting: ActiveCompaction | null = null;
  private pendingManual: CompactionBeginData | null = null;
  private pendingManualBeginTime: number | undefined;
  private queuedManualSuspendDepth = 0;
  private readonly queuedManualResumeWaiters = new Set<() => void>();
  private pendingProactiveRenewal: PendingProactiveRenewal | null = null;
  private compactedHistoryLength: number | null = null;
  private compactedWindowEpoch: number | null = null;
  private compactedSummaryMessage: ContextMessage | null = null;
  private compactedMaxContextTokens: number | null = null;
  private consecutiveLowReleases = 0;

  constructor(
    @IAgentContextMemoryService private readonly context: IAgentContextMemoryService,
    @IAgentTokenCountingService private readonly tokenCounting: IAgentTokenCountingService,
    @IAgentLLMRequesterService private readonly llmRequester: IAgentLLMRequesterService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IAgentToolRegistryService private readonly toolRegistry: IAgentToolRegistryService,
    @IAgentToolSelectService private readonly toolSelect: IAgentToolSelectService,
    @IAgentToolPolicyService private readonly toolPolicy: IAgentToolPolicyService,
    @ISessionTodoService private readonly todo: ISessionTodoService,
    @IAgentScopeContext private readonly scope: IAgentScopeContext,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @IEventBus private readonly eventBus: IEventBus,
    @ILogService private readonly log: ILogService,
    @IAgentLoopService private readonly loopService: IAgentLoopService,
    @IAgentStateService private readonly states: IAgentStateService,
    @IConfigService private readonly appConfig: IConfigService,
    @ISessionContext private readonly session: ISessionContext,
    @IAgentMemorySnapshot private readonly memorySnapshot: IAgentMemorySnapshot,
    @IInstantiationService private readonly instantiation: IInstantiationService,
    @ref(IPluginExtensionPortRegistryReader) private readonly extensions?: LiveRef<IPluginExtensionPortRegistryReader>,
    @ref(IAgentPromptService) private readonly prompts?: LiveRef<IAgentPromptService>,
    @ref(IAgentSystemReminderService) private readonly systemReminders?: LiveRef<IAgentSystemReminderService>,
    @ref(ISessionExecutionControl) private readonly executionControl?: LiveRef<ISessionExecutionControl>,
    @ref(IAgentTaskService) private readonly tasks?: LiveRef<IAgentTaskService>,
  ) {
    super();
    this.states.contributeState(contextStrategyOverrideKey);
    this.states.contributeState(contextWindowEpochKey);
    this.states.contributeState(fullCompactionKey);
    this.states.contributeState(autoCompactOverrideKey);
    this.states.contributeState(fullCompactionCompactionCountInTurnKey);
    this.states.contributeState(fullCompactionObservedMaxContextTokensByModelKey);
    this.states.contributeState(fullCompactionProvenMaxContextTokensByModelKey);
    this.states.contributeState(fullCompactionLastCompactedTokenCountKey);
    this.states.contributeState(fullCompactionConsecutiveOverflowCompactionsKey);
    this.states.contributeState(fullCompactionActiveTurnIdKey);
    this.strategy = new RuntimeCompactionStrategy(
      () => this.resolveModelContextWithEffectiveMax(),
      (message) => this.tokenCounting.estimateMessage(message),
      () => this.requestTokens([]),
    );
    this._register(this.eventBus.subscribe(AgentStatusUpdated, (event) => {
      if (event.model !== undefined) {
        this.reconcileCompactionBaseline();
        this.publishAutoCompactStatus();
      }
    }));
    this._register(
      this.dispatcher.hooks.onDidRestore.register('full-compaction', async (_ctx, next) => {
        this.normalizeAfterReplay();
        await next();
      }),
    );
    this._register(
      this.eventBus.subscribe(TurnStarted, () => this.resetForTurn()),
    );
    this._register(
      this.eventBus.subscribe(TurnEnded, () => {
        this.activeTurnId = undefined;
        this.pendingProactiveRenewal = null;
      }),
    );
    this._register(
      this.eventBus.subscribe(ContextClear, () => {
        this.pendingProactiveRenewal = null;
        this.clearCompactionBaseline();
        this.resetObservedContextEvidence();
      }),
    );
    this._register(
      this.eventBus.subscribe(ContextUndo, () => {
        this.reconcileCompactionBaseline();
      }),
    );
    this._register(
      this.loopService.hooks.onWillBeginStep.register('full-compaction', async (ctx, next) => {
        await this.beforeStep(ctx.signal, ctx.turnId);
        await next();
      }),
    );
    this._register(
      this.loopService.hooks.onDidFinishStep.register('full-compaction', async (ctx, next) => {
        await this.afterStep(ctx);
        await next();
      }),
    );
    this._register(
      this.loopService.registerLoopErrorHandler({
        id: 'full-compaction',
        match: (context) => this.shouldRecoverTurnFromContextOverflow(context.error),
        handle: (context) => this.recoverFromContextOverflow(context),
      }),
    );
  }

  private get compactionCountInTurn(): number {
    return this.states.get(fullCompactionCompactionCountInTurnKey);
  }

  private set compactionCountInTurn(value: number) {
    this.states.set(fullCompactionCompactionCountInTurnKey, value);
  }

  private get observedMaxContextTokensByModel(): Map<string, number> {
    return this.states.get(fullCompactionObservedMaxContextTokensByModelKey);
  }

  private get provenMaxContextTokensByModel(): Map<string, number> {
    return this.states.get(fullCompactionProvenMaxContextTokensByModelKey);
  }

  private get lastCompactedTokenCount(): number | null {
    return this.states.get(fullCompactionLastCompactedTokenCountKey);
  }

  private set lastCompactedTokenCount(value: number | null) {
    this.states.set(fullCompactionLastCompactedTokenCountKey, value);
  }

  private get consecutiveOverflowCompactions(): number {
    return this.states.get(fullCompactionConsecutiveOverflowCompactionsKey);
  }

  private set consecutiveOverflowCompactions(value: number) {
    this.states.set(fullCompactionConsecutiveOverflowCompactionsKey, value);
  }

  private get activeTurnId(): number | undefined {
    return this.states.get(fullCompactionActiveTurnIdKey);
  }

  private set activeTurnId(value: number | undefined) {
    this.states.set(fullCompactionActiveTurnIdKey, value);
  }

  get compacting(): FullCompactionTask | null {
    return this._compacting;
  }

  isCompacting(): boolean {
    return this._compacting !== null;
  }

  cancel(): void {
    if (this.pendingProactiveRenewal) this.pendingProactiveRenewal.cancelled = true;
    if (this.pendingManual !== null) {
      this.pendingManual = null;
      this.pendingManualBeginTime = undefined;
      void this.dispatcher.dispatch(new FullCompactionCancel({ queued: true }));
      void this.dispatcher.dispatch(new CompactionCancelled({ trigger: 'manual' }));
    }
    const active = this._compacting;
    if (active !== null && active.phase !== 'preparing') return;
    if (active !== null) {
      this.telemetry.track2('cancel', {
        from: 'compacting',
        trace_id: active.traceId,
      });
    }
    active?.abortController.abort();
  }

  cancelPreparing(): boolean {
    if (this.pendingProactiveRenewal) this.pendingProactiveRenewal.cancelled = true;
    const active = this._compacting;
    if (active === null || active.phase !== 'preparing') return false;
    this.telemetry.track2('cancel', {
      from: 'compacting',
      trace_id: active.traceId,
    });
    active.abortController.abort();
    return true;
  }

  suspendQueuedManual(): IDisposable {
    this.queuedManualSuspendDepth += 1;
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.queuedManualSuspendDepth = Math.max(0, this.queuedManualSuspendDepth - 1);
        if (this.queuedManualSuspendDepth === 0) {
          const waiters = [...this.queuedManualResumeWaiters];
          this.queuedManualResumeWaiters.clear();
          for (const wake of waiters) wake();
        }
      },
    };
  }

  private configuredMaxContextTokens(): number {
    const capability = this.profile.getModelCapabilities();
    return capability.max_input_tokens ?? capability.max_context_tokens;
  }

  private getEffectiveMaxContextTokens(): number {
    const configured = this.configuredMaxContextTokens();
    const modelAlias = this.profile.data().modelAlias;
    const observed =
      modelAlias === undefined ? undefined : this.observedMaxContextTokensByModel.get(modelAlias);
    if (observed === undefined) return configured;
    const proven = modelAlias === undefined ? undefined : this.provenMaxContextTokensByModel.get(modelAlias);
    const combined = Math.max(observed, proven ?? 0);
    if (configured <= 0) return combined;
    return Math.min(configured, combined);
  }

  private resolveModelContextWithEffectiveMax(): ProfileModelContext {
    const resolved = this.profile.resolveModelContext();
    const effectiveMax = this.getEffectiveMaxContextTokens();
    return {
      ...resolved,
      sessionAutoCompact: this.states.get(autoCompactOverrideKey)[resolved.modelAlias],
      modelCapabilities: {
        ...resolved.modelCapabilities,
        max_context_tokens: effectiveMax,
        max_input_tokens: effectiveMax,
      },
    };
  }

  private externalExecutorLabel(): string {
    const profileData = this.profile.data();
    return profileData.executorId ?? profileData.driver ?? 'external';
  }

  private assertNativeAutoCompactSupported(): void {
    if (!isExternalExecutorProfile(this.profile.data())) return;
    throw new Error2(
      ErrorCodes.REQUEST_INVALID,
      `Automatic compaction settings are unavailable for external executor "${this.externalExecutorLabel()}".`,
    );
  }

  private assertNativeCompactionSupported(operation: string): void {
    if (!isExternalExecutorProfile(this.profile.data())) return;
    throw new Error2(
      ErrorCodes.COMPACTION_UNABLE,
      `${operation} is unavailable for external executor "${this.externalExecutorLabel()}".`,
    );
  }

  getAutoCompact(): ResolvedAutoCompact {
    this.assertNativeAutoCompactSupported();
    const resolved = this.resolveModelContextWithEffectiveMax();
    return resolveAutoCompact(resolved, resolved.sessionAutoCompact, () => this.requestTokens([]));
  }

  getDefaultAutoCompact(): ResolvedAutoCompact {
    this.assertNativeAutoCompactSupported();
    return resolveAutoCompact(this.resolveModelContextWithEffectiveMax(), undefined, () => this.requestTokens([]));
  }

  getContextBudget(): ContextBudgetSnapshot {
    const epoch = this.states.get(contextWindowEpochKey);
    const profileData = this.profile.data();
    if (isExternalExecutorProfile(profileData)) {
      return buildUnavailableContextBudget(epoch);
    }
    const size = this.tokenCounting.get();
    const { hasModel, autoCompactTokens, effectiveInputTokens } = this.readBudgetLimits();
    const remainingTokens = computeRemainingTokens(size.size, autoCompactTokens, effectiveInputTokens);
    const notesState = this.todo.getNotes?.(this.scope.agentId);
    const precheck = evaluateProactiveRenewalPrecheck({
      scope: this.scope,
      profileData,
      hasModel,
      branchToolLocked: this.isBranchToolLocked(),
      strategyChoice: this.getContextStrategy(),
      autoCompactTokens,
      usedTokens: size.size,
      growthSatisfied: this.repeatCompactionGrowthSatisfied(),
      busyReason: this.proactiveBusyReason(this.activeTurnId),
      epoch,
      history: this.context.get(),
      notes: notesState?.notes,
      meta: notesState?.meta,
    });
    return {
      used_tokens: size.size,
      measured_tokens: size.measured,
      estimated_tokens: size.estimated,
      auto_compact_tokens: autoCompactTokens,
      effective_input_tokens: effectiveInputTokens,
      remaining_tokens: remainingTokens,
      window_epoch: epoch,
      renewal: precheck.ok ? 'candidate' : precheck.readiness,
    };
  }

  requestProactiveWindowRenewal(request: ProactiveWindowRenewalRequest): ProactiveWindowRenewalRequestResult {
    if (request.step === undefined) {
      return { status: 'rejected', code: 'missing_step', reason: 'NewContextWindow requires a model step.' };
    }
    if (request.stepToolCalls !== undefined) {
      if (request.stepToolCalls.length !== 1 || request.stepToolCalls[0]?.id !== request.toolCallId || request.stepToolCalls[0]?.name !== 'NewContextWindow') {
        return {
          status: 'rejected',
          code: 'not_exclusive_tool_call',
          reason: 'NewContextWindow must be the only tool call in its step.',
        };
      }
    }
    if (this.pendingProactiveRenewal !== null) {
      return {
        status: 'rejected',
        code: 'renewal_already_requested',
        reason: 'A proactive context window renewal is already pending for this step.',
      };
    }
    const epoch = this.states.get(contextWindowEpochKey);
    const profileData = this.profile.data();
    const { hasModel, autoCompactTokens } = this.readBudgetLimits();
    const notesState = this.todo.getNotes?.(this.scope.agentId);
    const precheck = evaluateProactiveRenewalPrecheck({
      scope: this.scope,
      profileData,
      hasModel,
      branchToolLocked: this.isBranchToolLocked(),
      strategyChoice: this.getContextStrategy(),
      autoCompactTokens,
      usedTokens: this.tokenCountWithPending(),
      growthSatisfied: this.repeatCompactionGrowthSatisfied(request.toolCallId),
      busyReason: this.proactiveBusyReason(request.turnId),
      epoch,
      history: this.context.get(),
      notes: notesState?.notes,
      meta: notesState?.meta,
    });
    if (!precheck.ok) {
      return {
        status: 'rejected',
        code: precheck.code,
        reason: precheck.reason,
      };
    }
    this.pendingProactiveRenewal = {
      turnId: request.turnId,
      step: request.step,
      historyLength: this.context.get().length,
      toolCallId: request.toolCallId,
      epoch: precheck.epoch,
      reviewedMessageId: precheck.reviewedMessageId,
      notesRev: precheck.notesRev,
      notesHash: precheck.notesHash,
    };
    return {
      status: 'requested',
      window_epoch: precheck.epoch,
      notes_revision: precheck.notesRev,
    };
  }

  private readBudgetLimits(): {
    readonly hasModel: boolean;
    readonly autoCompactTokens: number | null;
    readonly effectiveInputTokens: number | null;
  } {
    if (!this.profile.hasModel()) {
      return { hasModel: false, autoCompactTokens: null, effectiveInputTokens: null };
    }
    try {
      const resolved = this.getAutoCompact();
      return {
        hasModel: true,
        autoCompactTokens: normalizePositiveLimit(resolved.tokens),
        effectiveInputTokens: normalizePositiveLimit(resolved.effectiveMaxContextTokens),
      };
    } catch (error) {
      this.log.warn('Context limits unavailable', { error });
      return { hasModel: false, autoCompactTokens: null, effectiveInputTokens: null };
    }
  }

  private isBranchToolLocked(): boolean {
    return this.states.has(branchToolLockKey) && this.states.get(branchToolLockKey) === true;
  }

  private proactiveBusyReason(
    turnId?: number,
    ignoreActive?: ActiveCompaction,
  ): { readonly code: string; readonly reason: string } | undefined {
    if (this._compacting !== null && this._compacting !== ignoreActive) {
      return { code: 'compaction_active', reason: 'Another compaction is already running.' };
    }
    if (this.pendingManual !== null) {
      return { code: 'manual_compaction_queued', reason: 'A manual compaction is already queued.' };
    }
    if (ignoreActive === undefined && this.pendingProactiveRenewal !== null) {
      return { code: 'renewal_already_requested', reason: 'A proactive context window renewal is already pending for this step.' };
    }
    const execControl = this.executionControl?.current;
    if (execControl?.isPausing() === true || execControl?.isDurablyPaused() === true || execControl?.isHeld() === true) {
      return { code: 'execution_paused', reason: 'Session execution is pausing or paused.' };
    }
    const loopStatus = this.loopService.status();
    if (loopStatus.persistenceFailure !== undefined || loopStatus.finalizing) {
      return { code: 'persistence_pending', reason: 'The previous turn has not been saved.' };
    }
    if (execControl?.resumePoint(this.scope.agentId)?.pendingStep?.tools.some(tool => tool.wait !== undefined)) {
      return { code: 'unsettled_wait', reason: 'A suspended tool wait must settle first.' };
    }
    if (loopStatus.executionPaused === true) {
      return { code: 'execution_paused', reason: 'Agent execution is paused.' };
    }
    const prompts = this.prompts?.current;
    if (prompts?.listModelSwitches().some(({ receipt }) => receipt.state === 'pending' || receipt.state === 'preparing')) {
      return { code: 'model_switch_pending', reason: 'A model switch is already pending.' };
    }
    if (this.loopService.hasPendingBoundaryRequests?.(turnId) === true) {
      return { code: 'boundary_request_pending', reason: 'A pending steer or boundary request must be handled first.' };
    }
    if (prompts?.hasReadyPending() || prompts?.hasQueuedWork() || loopStatus.pendingRequestKinds?.some(kind => kind !== 'continuation' && kind !== 'task_notification')) {
      return { code: 'pending_input', reason: 'Queued user input is ready to be delivered before renewing the context window.' };
    }
    if (
      this.tasks?.current?.hasPendingWakeNotification?.() === true ||
      loopStatus.pendingRequestKinds?.includes('task_notification') === true
    ) {
      return { code: 'task_notification_pending', reason: 'A background task notification is waiting to be delivered first.' };
    }
    return undefined;
  }

  private currentCompactionCapacity(): number | null {
    if (isExternalExecutorProfile(this.profile.data()) || !this.profile.hasModel()) return null;
    try {
      return this.getEffectiveMaxContextTokens();
    } catch {
      return null;
    }
  }

  private clearCompactionBaseline(): void {
    this.lastCompactedTokenCount = null;
    this.compactedHistoryLength = null;
    this.compactedWindowEpoch = null;
    this.compactedSummaryMessage = null;
    this.compactedMaxContextTokens = null;
    this.consecutiveLowReleases = 0;
  }

  private reconcileCompactionBaseline(): void {
    if (
      this.compactedHistoryLength === null &&
      this.lastCompactedTokenCount === null &&
      this.consecutiveLowReleases === 0
    ) {
      return;
    }
    const history = this.context.get();
    if (history.length === 0) {
      this.clearCompactionBaseline();
      return;
    }
    if (
      this.compactedWindowEpoch !== null &&
      this.states.get(contextWindowEpochKey) !== this.compactedWindowEpoch
    ) {
      this.clearCompactionBaseline();
      return;
    }
    if (this.compactedHistoryLength !== null && history.length < this.compactedHistoryLength) {
      this.clearCompactionBaseline();
      return;
    }
    const summaryIndex = lastCompactionSummaryIndex(history);
    if (this.compactedSummaryMessage !== null) {
      if (
        summaryIndex < 0 ||
        (this.compactedHistoryLength !== null && summaryIndex >= this.compactedHistoryLength)
      ) {
        this.clearCompactionBaseline();
        return;
      }
      const currentSummary = history[summaryIndex];
      const sameSummary =
        currentSummary === this.compactedSummaryMessage ||
        (currentSummary?.id !== undefined && currentSummary.id === this.compactedSummaryMessage.id);
      if (!sameSummary) {
        this.clearCompactionBaseline();
        return;
      }
    }
    const currentCapacity = this.currentCompactionCapacity();
    if (
      this.compactedMaxContextTokens !== null &&
      currentCapacity !== null &&
      currentCapacity !== this.compactedMaxContextTokens
    ) {
      this.clearCompactionBaseline();
    }
  }

  private restoreCompactionBaselineFromReplay(): void {
    const history = this.context.get();
    const summaryIndex = lastCompactionSummaryIndex(history);
    if (summaryIndex < 0) return;
    const anchor = this.states.get(tokenCountingKey).anchors[0];
    if (anchor === undefined || anchor.measured || anchor.length <= summaryIndex || anchor.length > history.length) {
      return;
    }
    this.lastCompactedTokenCount = anchor.tokens;
    this.compactedHistoryLength = anchor.length;
    this.compactedWindowEpoch = this.states.get(contextWindowEpochKey);
    this.compactedSummaryMessage = history[summaryIndex]!;
    this.compactedMaxContextTokens = this.currentCompactionCapacity();
    this.consecutiveLowReleases = 0;
  }

  private nonInjectionGrowthSinceCompaction(excludeToolCallId?: string): number {
    const boundary = this.compactedHistoryLength;
    if (boundary === null) return Infinity;
    const suffix = this.context.get().slice(boundary).filter((message) => {
      if (message.partial === true || message.origin?.kind === 'injection' || message.origin?.kind === 'compaction_summary') {
        return false;
      }
      if (excludeToolCallId !== undefined) {
        if (message.role === 'tool' && message.toolCallId === excludeToolCallId) return false;
        if (
          message.role === 'assistant' &&
          message.toolCalls.length === 1 &&
          message.toolCalls[0]?.id === excludeToolCallId
        ) {
          return false;
        }
      }
      return true;
    });
    return this.tokenCounting.estimateMessages(suffix);
  }

  private repeatCompactionRequiredGrowth(): number {
    return Math.max(1, Math.min(4_000, Math.ceil(0.02 * this.getAutoCompact().tokens)));
  }

  private repeatCompactionGrowthSatisfied(excludeToolCallId?: string): boolean {
    this.reconcileCompactionBaseline();
    if (this.compactedHistoryLength === null) return true;
    return this.nonInjectionGrowthSinceCompaction(excludeToolCallId) >= this.repeatCompactionRequiredGrowth();
  }

  private lowReleaseRecoveryGrowthSatisfied(): boolean {
    if (this.compactedHistoryLength === null) return true;
    const threshold = this.getAutoCompact().tokens;
    const required = Math.max(this.repeatCompactionRequiredGrowth(), Math.ceil(0.05 * threshold));
    return this.nonInjectionGrowthSinceCompaction() >= required;
  }

  private hasAutoCompactablePrefix(): boolean {
    const history = this.context.get();
    if (history.length === 0) return false;
    return (
      Math.max(
        this.strategy.computeCompactCount(history, 'auto', true),
        this.strategy.computeCompactCount(history, 'auto', false),
      ) > 0
    );
  }

  setAutoCompactOverride(tokens: number | null): void {
    this.assertNativeAutoCompactSupported();
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens <= 0)) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'session auto_compact must be an absolute positive integer token count, not a percentage');
    }
    const modelId = this.profile.resolveModelContext().modelAlias;
    void this.dispatcher.dispatch(new AutoCompactOverrideChanged({ modelId, tokens }));
    this.publishAutoCompactStatus();
  }

  getContextStrategy(): { strategy: 'summarize' | 'auto' | 'fresh'; source: 'session' | 'profile' | 'model' | 'global' | 'default' | 'subagent' | 'executor'; shadow: boolean } {
    const profileData = this.profile.data();
    if (profileData.driver === 'external' || (profileData.executorId !== undefined && profileData.executorId !== 'native')) {
      return { strategy: 'summarize', source: 'executor', shadow: false };
    }
    const config = this.appConfig.get<LoopControl>('loopControl');
    const shadow = config?.relayShadow === true;
    const isMain = this.scope.agentId === 'main';
    const override = isMain ? this.states.get(contextStrategyOverrideKey) : null;
    if (override !== null) return { strategy: override, source: 'session', shadow };
    const profileStrategy = this.profile.resolveContextStrategy?.();
    if (profileStrategy !== undefined) return { strategy: profileStrategy, source: 'profile', shadow };
    const modelStrategy = this.profile.resolveModelContextStrategy?.();
    if (modelStrategy !== undefined) return { strategy: modelStrategy, source: 'model', shadow };
    if (!isMain && this.scope.isBranch !== true) {
      return { strategy: config?.subagentContextStrategy ?? 'summarize', source: 'subagent', shadow };
    }
    if (config?.contextStrategy !== undefined) return { strategy: config.contextStrategy, source: 'global', shadow };
    return { strategy: 'summarize', source: 'default', shadow };
  }

  setContextStrategyOverride(strategy: 'summarize' | 'auto' | 'fresh' | null): void {
    if (this.scope.agentId !== 'main') throw new Error2(ErrorCodes.REQUEST_INVALID, 'Session strategy override belongs to the main agent.');
    void this.dispatcher.dispatch(new ContextStrategyOverrideChanged({ strategy }));
    this.publishAutoCompactStatus();
  }

  private publishAutoCompactStatus(): void {
    if ((this.profile.data().executorId ?? 'native') !== 'native') return;
    if (!this.profile.hasModel() || !this.profile.isRunnable()) return;
    try {
      const resolved = this.getAutoCompact();
      void this.dispatcher.dispatch(new AgentStatusUpdated({
        autoCompactTokens: resolved.tokens,
        autoCompactSource: resolved.source,
        effectiveMaxContextTokens: resolved.effectiveMaxContextTokens,
        reservedContextTokens: resolved.reservedContextTokens,
        contextStrategy: this.getContextStrategy().strategy,
        contextStrategySource: this.getContextStrategy().source,
      }));
    } catch (error) {
      this.log.warn('failed to publish auto compaction status', { error });
    }
  }

  private currentRequestTokens(): number {
    return this.requestTokens(this.context.get());
  }

  private requestTokens(messages: readonly Message[]): number {
    return this.tokenCounting.requestSize({
      systemPrompt: this.profile.getSystemPrompt(),
      tools: this.defaultTools().filter((tool) => tool.deferred !== true),
      messages,
    });
  }

  private defaultTools(): readonly Tool[] {
    return this.toolSelect
      .shapeTools(this.toolRegistry.list())
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters ?? EMPTY_TOOL_PARAMETERS,
        deferred: tool.deferred,
      }));
  }

  private shouldRecoverTurnFromContextOverflow(error: unknown): boolean {
    if (requestDeliveryProvenance(error) !== undefined) return false;
    return this.shouldRecoverFromContextOverflow(error);
  }

  private shouldRecoverFromContextOverflow(
    error: unknown,
    estimatedRequestTokens = this.currentRequestTokens(),
  ): boolean {
    if (isCodedError(error) && error.code === ErrorCodes.CONTEXT_OVERFLOW) return true;
    const statusError = findAPIStatusError(error);
    if (statusError instanceof APIContextOverflowError) return true;
    if (statusError === undefined || statusError.statusCode !== 413) return false;
    const effectiveMax = this.getEffectiveMaxContextTokens();
    return (
      effectiveMax > 0 &&
      estimatedRequestTokens >= effectiveMax * OVERFLOW_STATUS_RECOVERY_RATIO
    );
  }

  private captureProvenContextSize(): void {
    const modelAlias = this.profile.data().modelAlias;
    if (modelAlias === undefined) return;
    const measured = this.tokenCounting.latestMeasured();
    if (measured <= 0) return;
    const configured = this.configuredMaxContextTokens();
    const evidence = configured > 0 ? Math.min(configured, measured) : measured;
    const proven = this.provenMaxContextTokensByModel;
    const current = proven.get(modelAlias);
    if (current === undefined || evidence > current) {
      proven.set(modelAlias, evidence);
    }
  }

  private resetObservedContextEvidence(): void {
    this.observedMaxContextTokensByModel.clear();
    this.provenMaxContextTokensByModel.clear();
    this.publishAutoCompactStatus();
  }

  private observeContextOverflow(estimatedRequestTokens: number, error?: unknown): void {
    if (!Number.isFinite(estimatedRequestTokens) || estimatedRequestTokens <= 0) return;
    if (error !== undefined) {
      const statusError = findAPIStatusError(error);
      if (statusError instanceof APIContextOverflowError && statusError.origin === 'local_preflight') return;
    }
    const modelAlias = this.profile.data().modelAlias;
    if (modelAlias === undefined) return;
    const proven = this.provenMaxContextTokensByModel;
    const provenCap = Math.max(1, Math.floor(estimatedRequestTokens));
    if ((proven.get(modelAlias) ?? 0) > provenCap) proven.set(modelAlias, provenCap);
    const configured = this.configuredMaxContextTokens();
    const floor = configured > 0 ? Math.max(1, Math.ceil(configured * OBSERVED_CONTEXT_LIMIT_MIN_RATIO)) : 1;
    const observed = Math.max(
      floor,
      Math.floor(estimatedRequestTokens * OVERFLOW_CONTEXT_SAFETY_RATIO),
    );
    const current = this.getEffectiveMaxContextTokens();
    if (current > 0 && observed >= current) return;
    this.observedMaxContextTokensByModel.set(modelAlias, observed);
    this.publishAutoCompactStatus();
  }

  get queuedManualCompaction(): boolean {
    return this.pendingManual !== null;
  }

  get queuedManualBeginTime(): number | undefined {
    return this.pendingManual === null ? undefined : this.pendingManualBeginTime;
  }

  begin(input: FullCompactionInput, overflowRecovery?: { readonly attempt: number }): boolean {
    this.assertNativeCompactionSupported('Native compaction');
    if (this._compacting?.persistBlocked) {
      this.resumePersist();
      return true;
    }
    const data: CompactionBeginData = { source: input.source, instruction: input.instruction, strategy: input.strategy };
    if (data.source === 'manual') {
      if (this.pendingManual !== null || this._compacting?.trigger === 'manual') return false;
      const quiescence = this._compacting === null && this.queuedManualSuspendDepth === 0
        ? this.loopService.tryAcquireQuiescence()
        : undefined;
      if (quiescence !== undefined) return this.startCompaction(data, quiescence);
      const queuedBegin = new FullCompactionBegin({ ...data, queued: true });
      this.pendingManual = data;
      this.pendingManualBeginTime = queuedBegin.time;
      void this.dispatcher.dispatch(queuedBegin);
      void this.runPendingWhenIdle(data);
      return true;
    }
    if (this._compacting || this.pendingManual !== null) return false;
    return this.startCompaction(data, undefined, overflowRecovery);
  }

  private async runPendingWhenIdle(data: CompactionBeginData): Promise<void> {
    while (this.pendingManual === data) {
      if (this.queuedManualSuspendDepth > 0) {
        await new Promise<void>((resolve) => {
          this.queuedManualResumeWaiters.add(resolve);
        });
        continue;
      }
      await this.waitForPendingManualOpportunity();
      if (this.pendingManual !== data) return;
      if (this.queuedManualSuspendDepth > 0) continue;
      const quiescence = this.loopService.tryAcquireQuiescence();
      if (quiescence === undefined) {
        if (this.loopHoldsUndrainableWork()) return;
        continue;
      }
      try {
        await this.runPendingManual();
      } finally {
        await quiescence.dispose();
      }
      return;
    }
  }

  private async waitForPendingManualOpportunity(): Promise<void> {
    const settled = this.loopService.settled();
    const workChanged = this.loopService.onDidChangeWork;
    if (workChanged === undefined) {
      await settled.catch(() => undefined);
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        subscription.dispose();
        resolve();
      };
      const subscription = workChanged(finish);
      void settled.then(finish, finish);
    });
  }

  private loopHoldsUndrainableWork(): boolean {
    const status = this.loopService.status();
    return (
      status.state === 'idle' &&
      status.finalizing !== true &&
      status.executionPaused !== true &&
      status.pendingTurnIds.length === 0 &&
      status.hasPendingRequests
    );
  }

  private async runPendingManual(): Promise<void> {
    const data = this.pendingManual;
    if (data === null) return;
    if (this._compacting !== null) await this._compacting.promise.catch(() => undefined);
    if (this.pendingManual !== data) return;
    this.pendingManual = null;
    this.pendingManualBeginTime = undefined;
    let started = false;
    try {
      started = this.startCompaction(data);
      await this._compacting?.promise;
    } catch (error) {
      if (!started) {
        const reason = error instanceof Error ? error.message : String(error);
        void this.dispatcher.dispatch(new FullCompactionCancel({ queued: true, reason }));
        void this.dispatcher.dispatch(new CompactionCancelled({ trigger: 'manual', reason }));
      }
    }
  }

  private startCompaction(
    data: CompactionBeginData,
    quiescence?: IDisposable,
    overflowRecovery?: { readonly attempt: number },
    proactiveRenewal?: PendingProactiveRenewal,
  ): boolean {
    try {
      const escalated = overflowRecovery !== undefined || proactiveRenewal !== undefined;
      if (data.source === 'auto' && !escalated && !this.hasAutoCompactablePrefix()) {
        const cleanup = quiescence?.dispose();
        if (isPromiseLike(cleanup)) Promise.resolve(cleanup).catch(onUnexpectedError);
        return false;
      }
      const tokenCount = this.validateCompactionStart(data.source, escalated);
      if (overflowRecovery === undefined && !this.reserveCompactionSlot(data.source)) {
        const cleanup = quiescence?.dispose();
        if (isPromiseLike(cleanup)) Promise.resolve(cleanup).catch(onUnexpectedError);
        return false;
      }
      const beginEvent = new FullCompactionBegin(data);
      void this.dispatcher.dispatch(beginEvent);

      const active = this.createActiveCompaction(
        data.source,
        tokenCount,
        data.source === 'auto' ? this.activeTurnId : undefined,
        quiescence,
        data.strategy,
        beginEvent.time,
        overflowRecovery,
        proactiveRenewal,
      );
      this._compacting = active.task;
      active.task.abortController.signal.addEventListener(
        'abort',
        () => this.cancelActive(active.task),
        { once: true },
      );
      void this.compactionWorker(active.task, data).then(active.resolve, active.reject);
      void active.task.promise.catch(() => undefined);
      return true;
    } catch (error) {
      const cleanup = quiescence?.dispose();
      if (isPromiseLike(cleanup)) Promise.resolve(cleanup).catch(onUnexpectedError);
      throw error;
    }
  }

  private reserveCompactionSlot(source: CompactionBeginData['source']): boolean {
    if (source === 'manual') {
      this.compactionCountInTurn = 0;
    } else {
      if (this.compactionCountInTurn >= this.strategy.maxCompactionPerTurn) return false;
      this.compactionCountInTurn += 1;
    }
    return true;
  }

  private validateCompactionStart(source: CompactionBeginData['source'], overflowRecovery = false): number {
    const history = this.context.get();
    if (history.length === 0) {
      throw new Error2(ErrorCodes.COMPACTION_UNABLE, 'No messages to compact in current history.');
    }
    const directCount = Math.max(this.strategy.computeCompactCount(history, source, true), this.strategy.computeCompactCount(history, source, false));
    const escalatedCount = overflowRecovery ? this.strategy.computeCompactCount(history, 'manual', false) : 0;
    if (Math.max(directCount, escalatedCount) <= 0) {
      throw new Error2(ErrorCodes.COMPACTION_UNABLE, 'No messages to compact in current history.');
    }
    return this.requestTokens(history);
  }

  private createActiveCompaction(
    trigger: CompactionBeginData['source'],
    tokenCount: number,
    originTurnId: number | undefined,
    quiescence: IDisposable | undefined,
    requestedStrategy?: 'summarize' | 'relay',
    beginTime?: number,
    overflowRecovery?: { readonly attempt: number },
    proactiveRenewal?: PendingProactiveRenewal,
  ): {
    readonly task: ActiveCompaction;
    readonly resolve: (result: CompactionResult) => void;
    readonly reject: (reason: unknown) => void;
  } {
    const abortController = new AbortController();
    let resolve!: (result: CompactionResult) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<CompactionResult>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return {
      task: {
        abortController,
        promise,
        trigger,
        tokenCount,
        beginTime,
        originTurnId,
        overflowRecovery,
        proactiveRenewal,
        quiescence,
        requestedStrategy,
        get traceId() {
          return this.trace?.traceId;
        },
        phase: 'preparing',
        blockedByTurn: false,
      },
      resolve,
      reject,
    };
  }

  override dispose(): void | Promise<void> {
    this.pendingManual = null;
    this.pendingManualBeginTime = undefined;
    this.queuedManualSuspendDepth = 0;
    const waiters = [...this.queuedManualResumeWaiters];
    this.queuedManualResumeWaiters.clear();
    for (const wake of waiters) wake();
    this.pendingProactiveRenewal = null;
    if (this._compacting !== null && !this._compacting.abortController.signal.aborted) {
      this._compacting.abortController.abort();
    }
    return super.dispose();
  }

  private async commitCompaction(active: ActiveCompaction, input: ContextCompactionInput): Promise<CompactionResult> {
    active.abortController.signal.throwIfAborted();
    if (this._compacting !== active) throw compactionCancelledReason(active);
    if (countCompactionSummaries(this.context.get().slice(input.compactedCount)) > 0) {
      throw new Error2(ErrorCodes.COMPACTION_UNABLE, 'Compaction boundary would strand a prior compaction summary in the uncompacted tail.');
    }
    if (active.committedResult !== undefined) return active.committedResult;
    input = { ...input, fileReads: budgetFileReads(collectFileReads(this.context.get(), input.compactedCount),
      fileReadLedgerBudget(this.getAutoCompact().tokens), text => this.tokenCounting.estimateText(text)) };
    active.phase = 'committing';
    active.appliedInput = input;
    try {
      if (active.appliedResult === undefined) active.appliedResult = this.context.applyCompaction(input);
      await this.flushDurable(active);
      if (!active.completeDispatched) {
        await this.dispatcher.dispatch(new FullCompactionComplete({
          countForPanel: this.session.isPrivate?.() === true ? false : undefined,
        }));
        active.completeDispatched = true;
      }
      await this.flushDurable(active);
      active.committedResult = active.appliedResult;
      const contextTokens = this.tokenCounting.statusSize();
      void this.instantiation.invokeFunction(accessor => accessor.get(ISessionMetadata))
        .updateAgent(this.scope.agentId, current => ({ ...current, contextTokens }))
        .catch(error => this.log.warn('Failed to mirror context tokens', { error }));
      active.phase = 'finalizing';
      active.persistBlocked = false;
      return active.appliedResult;
    } catch (error) {
      if (!(error instanceof CompactionPersistError) && active.committedResult === undefined && !active.persistBlocked) active.phase = 'preparing';
      throw error;
    }
  }

  private async flushDurable(active: ActiveCompaction): Promise<void> {
    active.abortController.signal.throwIfAborted();
    try {
      await this.dispatcher.flush();
    } catch (error) {
      if (active.abortController.signal.aborted || isAbortError(error)) throw error;
      try {
        await this.dispatcher.flush();
      } catch (retryError) {
        if (active.abortController.signal.aborted || isAbortError(retryError)) throw retryError;
        active.phase = 'preparing';
        active.persistBlocked = true;
        throw new CompactionPersistError(retryError);
      }
    }
  }

  private resumePersist(): void {
    const active = this._compacting;
    if (active === null || !active.persistBlocked || active.appliedInput === undefined) return;
    active.persistBlocked = false;
    const promise = this.finishPersist(active);
    (active as { promise: Promise<CompactionResult> }).promise = promise;
    void promise.catch(() => undefined);
  }

  private async finishPersist(active: ActiveCompaction): Promise<CompactionResult> {
    try {
      const input = active.appliedInput;
      if (input === undefined) throw new Error2(ErrorCodes.COMPACTION_UNABLE, 'Compaction recovery has no prepared result.');
      const result = await this.publishCompactionSuccess(active, await this.commitCompaction(active, input));
      await this.runCommittedBoundary(active);
      return result;
    } catch (error) {
      if (active.persistBlocked) active.phase = 'preparing';
      throw error;
    } finally {
      if (!active.persistBlocked) await this.releaseCompaction(active);
    }
  }

  private async publishCompactionSuccess(active: ActiveCompaction, result: CompactionResult): Promise<CompactionResult> {
    if (this._compacting !== active) throw compactionCancelledReason(active);
    try {
      await this.profile.refreshSystemPrompt();
    } catch (error) {
      this.log.error('failed to refresh system prompt after compaction', { error });
    }
    const history = this.context.get();
    const summaryIndex = lastCompactionSummaryIndex(history);
    this.consecutiveLowReleases = active.trigger === 'auto' && result.tokensAfter >= 0.95 * result.tokensBefore
      ? this.consecutiveLowReleases + 1 : 0;
    this.lastCompactedTokenCount = result.tokensAfter;
    this.compactedHistoryLength = history.length;
    this.compactedWindowEpoch = this.states.get(contextWindowEpochKey);
    this.compactedSummaryMessage = summaryIndex >= 0 ? history[summaryIndex]! : null;
    this.compactedMaxContextTokens = this.currentCompactionCapacity();
    if (!this.markCompleted(active)) throw compactionCancelledReason(active);
    const { contextSummary: _contextSummary, ...eventResult } = result;
    void _contextSummary;
    void this.dispatcher.dispatch(new CompactionCompleted({ trigger: active.trigger, result: eventResult }));
    return result;
  }

  private async runCommittedBoundary(active: ActiveCompaction): Promise<void> {
    if (active.committedResult === undefined || active.committedBoundaryRan === true) return;
    active.committedBoundaryRan = true;
    try {
      await this.hooks.onDidCommit.run({
        ...active,
        committedStrategy: active.committedResult.strategy,
        committedResult: active.committedResult,
      });
    } catch (error) {
      this.log.error('failed to run the committed compaction boundary', { error, committed: true });
    }
  }

  private async releaseCompaction(active: ActiveCompaction): Promise<void> {
    try {
      this._onDidFinishCompaction.fire(active);
    } finally {
      await active.quiescence?.dispose();
    }
  }

  private cancelActive(active: ActiveCompaction, reason?: string): boolean {
    if (this._compacting !== active || active.phase !== 'preparing') return false;
    const applied = active.appliedResult !== undefined;
    void this.dispatcher.dispatch(new FullCompactionCancel({ reason }));
    this._compacting = null;
    if (applied) active.persistBlocked = false;
    if (!active.abortController.signal.aborted) {
      active.abortController.abort();
    }
    void this.dispatcher.dispatch(new CompactionCancelled({ trigger: active.trigger, reason }));
    if (applied) void this.releaseCompaction(active);
    return !applied;
  }

  private markCompleted(active: ActiveCompaction): boolean {
    if (this._compacting !== active) return false;
    this._compacting = null;
    return true;
  }

  private normalizeAfterReplay(): void {
    this.restoreCompactionBaselineFromReplay();
    const state = this.states.get(fullCompactionKey);
    if (state.phase !== 'running' && state.phase !== 'queued') return;
    void this.dispatcher.dispatch(new FullCompactionCancel({ queued: true }));
    void this.dispatcher.dispatch(new FullCompactionCancel({}));
  }

  private resetForTurn(): void {
    this.compactionCountInTurn = 0;
    this.consecutiveOverflowCompactions = 0;
    this.pendingProactiveRenewal = null;
    this.reconcileCompactionBaseline();
  }

  private async recoverFromContextOverflow(
    context: LoopErrorContext,
  ): Promise<boolean> {
    this.recordOverflowRecovery(context.error);
    const beforeLength = this.context.get().length;
    let didStartCompaction: boolean;
    try {
      didStartCompaction = this.begin({ source: 'auto' }, { attempt: this.consecutiveOverflowCompactions });
    } catch (error) {
      if (isError2(error) && error.code === ErrorCodes.COMPACTION_UNABLE) {
        throw new Error2(
          ErrorCodes.CONTEXT_OVERFLOW,
          'Context overflow cannot be recovered because no compactable messages remain.',
          { cause: context.error instanceof Error ? context.error : undefined },
        );
      }
      throw error;
    }
    if (!didStartCompaction && !this._compacting) return false;

    const active = this._compacting;
    await this.block(context.signal, context.turnId);
    if (active !== null && active.overflowRecovery !== undefined) {
      let result: CompactionResult | undefined;
      try {
        result = await active.promise;
      } catch {
        result = undefined;
      }
      if (result !== undefined && result.tokensAfter >= result.tokensBefore && this.context.get().length >= beforeLength) {
        const pressureWasReal = result.tokensBefore >= 2 * this.requestTokens([]);
        if (pressureWasReal) {
          const escalatedTarget = this.strategy.computeCompactCount(this.context.get(), 'manual', false);
          if (escalatedTarget <= result.compactedCount) {
            throw new Error2(
              ErrorCodes.CONTEXT_OVERFLOW,
              'Compaction made no progress against the context overflow and no deeper compaction boundary remains.',
              { cause: context.error instanceof Error ? context.error : undefined },
            );
          }
        }
      }
    }
    return this.retryFailedDriver(context);
  }

  private recordOverflowRecovery(error: unknown): void {
    this.observeContextOverflow(this.currentRequestTokens(), error);
    this.consecutiveOverflowCompactions += 1;
    const maxAttempts = this.strategy.maxOverflowCompactionAttempts;
    if (this.consecutiveOverflowCompactions <= maxAttempts) return;
    throw new Error2(
      ErrorCodes.CONTEXT_OVERFLOW,
      `Compaction failed to bring the context under the model window after ${String(maxAttempts)} attempts.`,
      { cause: error instanceof Error ? error : undefined },
    );
  }

  private retryFailedDriver(context: LoopErrorContext): boolean {
    const driver = context.failedDriver;
    if (driver === undefined || context.currentStep?.signal.aborted === true) return false;
    context.retry(driver, { at: 'head' });
    return true;
  }

  private async beforeStep(signal: AbortSignal, turnId?: number): Promise<void> {
    this.activeTurnId = turnId;
    this.pendingProactiveRenewal = null;
    this.captureProvenContextSize();
    await this.runPendingManual();
    this.checkAutoCompaction();
    if (this._compacting?.persistBlocked || this.strategy.shouldBlock(this.tokenCountWithPending())) {
      await this.block(signal, turnId);
    }
  }

  private async afterStep(ctx: AfterStepContext): Promise<void> {
    this.captureProvenContextSize();
    const manual = this.pendingManual !== null || this._compacting?.trigger === 'manual';
    await this.runPendingManual();
    this.consecutiveOverflowCompactions = 0;
    const proactive = this.pendingProactiveRenewal;
    if (proactive !== null) {
      this.pendingProactiveRenewal = null;
      if (manual || proactive.cancelled) {
        this.appendProactiveRejectionNotice('cancelled', manual ? 'Manual compaction took precedence.' : 'The request was cancelled.');
      } else {
        try {
          await this.consumeProactiveWindowRenewal(proactive, ctx);
        } catch (error) {
          if (ctx.signal.aborted) throw error;
          if (this._compacting?.persistBlocked) {
            this.log.error('proactive renewal persistence blocked', { error });
            throw error;
          }
          if (error instanceof ProactiveRenewalRejectedError) {
            this.appendProactiveRejectionNotice(error.code, error.message);
          } else if (isAbortError(error)) {
            this.appendProactiveRejectionNotice('cancelled', 'The request was cancelled during preparation.');
          } else {
            this.log.error('proactive context window renewal failed', { error });
            this.appendProactiveRejectionNotice('preparation_failed', 'Relay preparation failed. Check the runtime log before retrying.');
          }
        }
      }
    }
    if (this.strategy.checkAfterStep) {
      this.checkAutoCompaction();
    }
  }

  private async consumeProactiveWindowRenewal(
    pending: PendingProactiveRenewal,
    ctx: AfterStepContext,
  ): Promise<void> {
    if (ctx.signal.aborted) return;
    if (pending.turnId !== ctx.turnId || pending.step !== ctx.step) {
      this.appendProactiveRejectionNotice('turn_mismatch', 'Proactive context window renewal was bound to a different turn or step.');
      return;
    }
    if (
      ctx.toolCalls?.length !== 1 || ctx.toolCalls[0]?.id !== pending.toolCallId ||
      ctx.toolCalls[0].name !== 'NewContextWindow'
    ) {
      this.appendProactiveRejectionNotice(
        'not_exclusive_tool_call',
        'NewContextWindow must be the only tool call in its step.',
      );
      return;
    }
    const settled = this.context.get().slice(pending.historyLength).filter(message => message.origin?.kind !== 'injection');
    const result = settled.at(-1);
    if (result?.role !== 'tool' || result.toolCallId !== pending.toolCallId || result.isError || result.partial ||
        result.source?.turnId !== pending.turnId || result.source.step !== pending.step ||
        (ctx.stepId !== undefined && result.source.stepId !== ctx.stepId) ||
        settled.slice(0, -1).some(message => message.role !== 'assistant' || message.toolCalls.length !== 1 || message.toolCalls[0]?.id !== pending.toolCallId)) {
      this.appendProactiveRejectionNotice('unsettled_tool', 'The matching successful tool result was not the only settlement for this step.');
      return;
    }
    this.validateProactivePreparation(pending);
    if (this.compactionCountInTurn >= this.strategy.maxCompactionPerTurn) {
      this.appendProactiveRejectionNotice(
        'compaction_limit_exceeded',
        `Compaction limit exceeded (${String(this.strategy.maxCompactionPerTurn)}) for this turn.`,
      );
      return;
    }
    let started: boolean;
    try {
      started = this.startCompaction({ source: 'auto' }, undefined, undefined, pending);
    } catch (error) {
      if (isError2(error) && error.code === ErrorCodes.COMPACTION_UNABLE) {
        this.appendProactiveRejectionNotice('nothing_to_compact', error.message);
        return;
      }
      throw error;
    }
    if (!started) {
      this.appendProactiveRejectionNotice('compaction_limit_exceeded', 'Compaction slot unavailable in this turn.');
      return;
    }
    try {
      await this.block(ctx.signal, ctx.turnId);
    } catch (error) {
      if (!this._compacting?.persistBlocked) this.compactionCountInTurn = Math.max(0, this.compactionCountInTurn - 1);
      throw error;
    }
  }

  private validateProactivePreparation(pending: PendingProactiveRenewal, active?: ActiveCompaction, original?: readonly ContextMessage[]): void {
    const history = this.context.get();
    if (original && !historySafeForProactiveRenewal(history, original)) {
      throw new ProactiveRenewalRejectedError('context_changed_during_prepare', 'Context changed while preparing renewal.');
    }
    const epoch = this.states.get(contextWindowEpochKey);
    const notes = this.todo.getNotes(this.scope.agentId);
    if (epoch !== pending.epoch || notes.meta?.rev !== pending.notesRev || notes.meta.hash !== pending.notesHash ||
        notes.meta.reviewedMessageId !== pending.reviewedMessageId) {
      throw new ProactiveRenewalRejectedError('state_drifted_before_commit', 'Context window epoch or working notes changed before renewal.');
    }
    const { hasModel, autoCompactTokens } = this.readBudgetLimits();
    const check = evaluateProactiveRenewalPrecheck({
      scope: this.scope, profileData: this.profile.data(), hasModel, branchToolLocked: this.isBranchToolLocked(),
      strategyChoice: this.getContextStrategy(), autoCompactTokens, usedTokens: this.tokenCountWithPending(),
      growthSatisfied: this.repeatCompactionGrowthSatisfied(pending.toolCallId),
      busyReason: this.proactiveBusyReason(pending.turnId, active), epoch, history, notes: notes.notes, meta: notes.meta,
    });
    if (!check.ok) throw new ProactiveRenewalRejectedError(check.code, check.reason);
  }

  private appendProactiveRejectionNotice(code: string, reason: string): void {
    const reminder = this.systemReminders?.current;
    if (reminder === undefined) return;
    reminder.appendSystemReminder(
      `Proactive context window renewal was rejected (${code}): ${reason}`,
      { kind: 'injection', variant: PROACTIVE_RENEWAL_REJECTED_VARIANT },
    );
  }

  private checkAutoCompaction(): boolean {
    if (this._compacting) return true;
    if (isExternalExecutorProfile(this.profile.data())) return false;
    this.reconcileCompactionBaseline();
    if (this.compactionCountInTurn >= this.strategy.maxCompactionPerTurn) return false;
    if (
      this.consecutiveLowReleases >= 2 &&
      (this.compactionCountInTurn > 0 || !this.lowReleaseRecoveryGrowthSatisfied())
    ) {
      return false;
    }
    this.foldReemittedRemindersIntoCompactionBaseline();
    if (
      this.lastCompactedTokenCount !== null &&
      this.tokenCountWithPending() <= this.lastCompactedTokenCount &&
      (this.compactedHistoryLength === null || !this.repeatCompactionGrowthSatisfied())
    ) {
      return false;
    }
    if (!this.strategy.shouldCompact(this.tokenCountWithPending())) return false;
    if (this.compactedHistoryLength !== null && !this.repeatCompactionGrowthSatisfied()) return false;
    if (!this.hasAutoCompactablePrefix()) return false;
    return this.begin({ source: 'auto' });
  }

  private foldReemittedRemindersIntoCompactionBaseline(): void {
    const baseline = this.lastCompactedTokenCount;
    if (baseline === null) return;
    if (!this.onlyRemindersAppendedSinceCompaction()) return;
    const pending = this.tokenCountWithPending();
    if (pending > baseline) this.lastCompactedTokenCount = pending;
  }

  private onlyRemindersAppendedSinceCompaction(): boolean {
    const boundary = this.compactedHistoryLength;
    if (boundary === null) return false;
    const history = this.context.get();
    if (history.length <= boundary) return false;
    return history.slice(boundary).every((message) => message.origin?.kind === 'injection');
  }

  private async block(signal?: AbortSignal, turnId?: number): Promise<void> {
    const active = this._compacting;
    if (active === null) return;
    active.blockedByTurn = true;
    this.propagateBlockingAbort(active, signal);
    void this.dispatcher.dispatch(new CompactionBlocked({ turnId }));
    try {
      await active.promise;
    } catch (error) {
      if (this.wasBlockingWaitAborted(active, signal, error)) return;
      throw error;
    }
  }

  private propagateBlockingAbort(active: ActiveCompaction, signal: AbortSignal | undefined): void {
    signal?.addEventListener(
      'abort',
      () => {
        if (this._compacting === active) active.abortController.abort();
      },
      { once: true },
    );
  }

  private wasBlockingWaitAborted(
    active: ActiveCompaction,
    signal: AbortSignal | undefined,
    error: unknown,
  ): boolean {
    return (
      signal?.aborted === true &&
      (active.abortController.signal.aborted || isAbortError(error))
    );
  }

  private async compactionWorker(
    active: ActiveCompaction,
    data: Readonly<CompactionBeginData>,
  ): Promise<CompactionResult> {
    try {
      const result = await this.compactionRound(active, data);
      const published = await this.publishCompactionSuccess(active, result);
      await this.runCommittedBoundary(active);
      return published;
    } catch (error) {
      if (active.persistBlocked && this._compacting === active) {
        active.phase = 'preparing';
        throw error;
      }
      if (error instanceof ProactiveRenewalRejectedError) {
        if (this._compacting === active) {
          this.cancelActive(active, error.message);
        }
        throw error;
      }
      if (active.abortController.signal.aborted || isAbortError(error)) {
        this.cancelActive(active);
        throw error;
      }
      const blockedByTurn = this._compacting === active && active.blockedByTurn;
      if (this._compacting === active) {
        this.cancelActive(active, error instanceof Error ? error.message : String(error));
      }
      if (blockedByTurn) {
        throw error;
      }
      void this.dispatcher.dispatch(new AgentErrorEvent(toKimiErrorPayload(error)));
      throw error;
    } finally {
      if (!active.persistBlocked) {
        try {
          await this.releaseCompaction(active);
        } catch (error) {
          this.log.error('failed to release compaction resources', { error, committed: active.committedResult !== undefined });
        }
      }
    }
  }

  private async runSummaryRequest(
    messages: readonly Message[],
    maxOutputSize: number,
    signal: AbortSignal,
    options?: {
      readonly active?: ActiveCompaction;
      readonly droppedCount?: number;
      readonly toolChoice?: ToolChoice;
      readonly cacheInheritance?: LLMRequestCacheInheritanceOptions;
    },
  ): Promise<{ readonly finish: AgentLLMRequestFinish; readonly sawStreamToolCall: boolean }> {
    const active = options?.active;
    const droppedCount = options?.droppedCount ?? 0;
    let rollingText = '';
    let sawFilterMarkerA = false;
    let sawFilterMarkerB = false;
    let sawStreamToolCall = false;
    const streamAbort = new AbortController();
    const onParentAbort = () => streamAbort.abort(signal.reason);
    if (signal.aborted) {
      streamAbort.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const request = this.llmRequester.start({
      messages,
      maxOutputSize,
      toolChoice: options?.toolChoice,
      cacheInheritance: options?.cacheInheritance,
      source: {
        type: 'operation',
        turnId: active?.originTurnId,
        requestKind: 'full_compaction',
        logFields: { droppedCount },
      },
      onAttemptRetry: (mode) => {
        if (mode === 'discard') {
          rollingText = '';
          sawFilterMarkerA = false;
          sawFilterMarkerB = false;
          sawStreamToolCall = false;
        }
      },
    }, (part) => {
      if (isToolCall(part) || isToolCallPart(part)) {
        sawStreamToolCall = true;
        streamAbort.abort();
        return;
      }
      if (part.type !== 'text' || part.text.length === 0) return;
      const combined = rollingText + part.text;
      if (!sawFilterMarkerA && combined.includes("This request was blocked by Gemini's filters.")) sawFilterMarkerA = true;
      if (!sawFilterMarkerB && combined.includes('generative-ai/use-policy')) sawFilterMarkerB = true;
      rollingText = combined.length > 512 ? combined.slice(-512) : combined;
    }, streamAbort.signal);
    if (active !== undefined) active.trace = request.trace;
    try {
      const finish = await request.result;
      return { finish, sawStreamToolCall };
    } catch (error) {
      if (!signal.aborted && (sawStreamToolCall || isRetryableMalformedFunctionCallError(error))) {
        throw new CompactionToolOutputError('Compaction summary attempted to call tools instead of returning text only.');
      }
      if (sawFilterMarkerA && sawFilterMarkerB && typeof error === 'object' && error !== null) {
        attachErrorDetails(error, { compaction_stream_filtered: true });
        const cause = unwrapErrorCause(error);
        if (typeof cause === 'object' && cause !== null && cause !== error) {
          attachErrorDetails(cause, { compaction_stream_filtered: true });
        }
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', onParentAbort);
    }
  }

  async prepareModelSwitchSummary(history: readonly ContextMessage[], signal: AbortSignal, onSummarizing?: () => void | Promise<void>): Promise<string | undefined> {
    return this.prepareSummary({
      authorizedHistory: history,
      compactCount: history.length,
      disposition: 'model_switch',
      scope: {
        sessionId: this.session.sessionId,
        agentId: this.scope.agentId,
        windowEpoch: this.states.get(contextWindowEpochKey),
        allowSourceCacheEnvelope: true,
      },
      onSummarizing,
    }, signal);
  }

  async prepareSummary(input: PrepareSummaryInput, signal: AbortSignal): Promise<string | undefined> {
    this.assertNativeCompactionSupported('Compact summary preparation');
    const history = input.authorizedHistory;
    const compactCount = Math.max(0, Math.min(input.compactCount, history.length));
    if (compactCount <= 0) return undefined;
    const targetSlice = history.slice(0, compactCount);
    if (!targetSlice.some((message) => message.role === 'assistant' || message.role === 'tool' || message.origin?.kind === 'compaction_summary')) {
      return undefined;
    }
    const model = this.profile.resolveModelContext();
    const baseInstruction = renderPrompt(compactionInstructionTemplate, { custom_instruction_block: '' }).trimEnd();
    const tokensBefore = this.requestTokens(history);
    const notes = this.todo.getNotes?.(this.scope.agentId) ?? {};
    const [liveEntries, memoryReferences] = await Promise.all([
      this.memorySnapshot.liveSessionEntries(),
      this.memorySnapshot.resolveReferences([notes.notes?.directives, notes.notes?.decided].filter(Boolean).join('\n')),
    ]);
    await input.onSummarizing?.();
    const relayInput: RelayInput = {
      threshold: this.getAutoCompact().tokens,
      history, compactCount, agentId: this.scope.agentId,
      sessionId: this.session.sessionId, epoch: this.states.get(contextWindowEpochKey),
      notes: notes.notes, meta: notes.meta, todos: this.currentTodos(),
      estimateText: (text) => this.tokenCounting.estimateText(text),
      memoryEntries: liveEntries.map((entry) => memoryEntryReference(entry, undefined, this.memorySnapshot.workingSet)), memoryReferences,
    };
    const startedAt = Date.now();
    const maxAttempts = model.compactionMaxAttempts ?? MAX_COMPACTION_RETRY_ATTEMPTS;
    const maxOutputSize = model.maxOutputSize ?? DEFAULT_COMPACTION_MAX_COMPLETION_TOKENS;
    const inheritanceMode: LLMRequestCacheInheritanceMode =
      input.disposition === 'branch_seed' || input.disposition === 'fork_seed'
        ? 'last_turn_envelope_readonly'
        : 'last_turn_envelope_exclusive';
    const scopeMatchesCurrent =
      (input.scope?.sessionId === undefined || input.scope.sessionId === this.session.sessionId) &&
      (input.scope?.agentId === undefined || input.scope.agentId === this.scope.agentId) &&
      (input.scope?.windowEpoch === undefined || input.scope.windowEpoch === this.states.get(contextWindowEpochKey));
    const allowWarmEnvelope = input.scope?.allowSourceCacheEnvelope !== false && scopeMatchesCurrent;
    const coldFreezeKey = randomUUID();
    let retryCount = 0;
    try {
      const attempt = await this.summarizeHistoryWithGuard({
        history,
        compactCount,
        baseInstruction,
        maxOutputSize,
        maxAttempts,
        inheritanceMode,
        allowWarmEnvelope,
        coldFreezeKey,
        signal,
        allowSegmentedCoverage: true,
        segmentDepth: 0,
        onNetworkRetry: () => { retryCount += 1; },
      });
      this.telemetry.track2('compaction_finished', {
        source: 'manual', tokens_before: tokensBefore, tokens_after: this.tokenCounting.estimateText(attempt.summary),
        duration_ms: Date.now() - startedAt, compacted_count: compactCount, retry_count: retryCount, round: 1,
        thinking_effort: model.thinkingLevel, trace_id: attempt.traceId, strategy: 'summarize', ...usageTelemetry(attempt.usage),
      });
      return this.postProcessSummary(attempt.summary, relayInput);
    } catch (error) {
      if (!isAbortError(error)) {
        const errorMessage = extractRedactedErrorSummary(extractErrorSummarySource(error) ?? '', 240);
        this.telemetry.track2('compaction_failed', {
          source: 'manual', tokens_before: tokensBefore,
          duration_ms: Date.now() - startedAt, round: 1, retry_count: retryCount,
          thinking_effort: model.thinkingLevel, error_type: error instanceof Error ? error.name : 'Unknown',
          ...(errorMessage === undefined ? {} : { error_message: errorMessage }),
          strategy: 'summarize',
        });
      }
      throw error;
    }
  }

  private async summarizeHistoryWithGuard(input: {
    readonly history: readonly ContextMessage[];
    readonly compactCount: number;
    readonly baseInstruction: string;
    readonly maxOutputSize: number;
    readonly maxAttempts: number;
    readonly inheritanceMode: LLMRequestCacheInheritanceMode;
    readonly allowWarmEnvelope: boolean;
    readonly coldFreezeKey: string;
    readonly signal: AbortSignal;
    readonly allowSegmentedCoverage: boolean;
    readonly segmentDepth: number;
    readonly onNetworkRetry?: () => void;
  }): Promise<CompactionAttemptResult> {
    const settledHistory = trimToSettledContextMessages(input.history);
    const effectiveCompactCount = Math.min(input.compactCount, settledHistory.length);
    if (effectiveCompactCount === 0) throw new Error2(ErrorCodes.COMPACTION_UNABLE, 'No settled exchange remains to summarize.');
    let useFullPrefix = effectiveCompactCount < settledHistory.length;
    let forceFullIncremental = false;
    let toolCorrectionCount = 0;
    let networkRetryCount = 0;
    let reducedInput: readonly ContextMessage[] | undefined;
    let overflowTightenFactor = 1;
    let overflowShrinkCount = 0;
    const effectiveMax = this.getEffectiveMaxContextTokens();
    if (useFullPrefix && effectiveMax > 0) {
      const a2Instruction = buildBoundedCompactionInstruction(input.baseInstruction, settledHistory, effectiveCompactCount);
      if (this.requestTokens([...settledHistory, createUserMessage(a2Instruction)]) >= effectiveMax) {
        useFullPrefix = false;
        forceFullIncremental = true;
      }
    }
    while (true) {
      input.signal.throwIfAborted();
      const baseHistory = reducedInput ?? (useFullPrefix ? settledHistory : settledHistory.slice(0, effectiveCompactCount));
      const boundedInstruction = buildBoundedCompactionInstruction(input.baseInstruction, baseHistory, effectiveCompactCount);
      const finalInstruction = toolCorrectionCount > 0 ? appendToolCallCorrection(boundedInstruction) : boundedInstruction;
      const messages: Message[] = [...baseHistory, createUserMessage(finalInstruction)];
      const estimatedTokens = this.requestTokens(messages);
      try {
        const thinkingEffort = this.profile.resolveModelContext().thinkingLevel;
        const result = await this.runSummaryRequest(messages, input.maxOutputSize, input.signal, {
          cacheInheritance: {
            mode: input.inheritanceMode,
            allowWarmEnvelope: input.allowWarmEnvelope,
            baseHistoryLength: baseHistory.length,
            forceFullIncremental,
            requireTextOnly: true,
            coldFreezeKey: input.coldFreezeKey,
          },
        });
        return collectSummary(result.finish, thinkingEffort, result.sawStreamToolCall);
      } catch (error) {
        if (isAbortError(error) || input.signal.aborted) throw error;
        if (error instanceof CompactionToolOutputError) {
          if (toolCorrectionCount === 0) {
            toolCorrectionCount = 1;
            forceFullIncremental = true;
            continue;
          }
          throw error;
        }
        if (this.shouldRecoverFromContextOverflow(error, estimatedTokens)) {
          this.observeContextOverflow(estimatedTokens, error);
          if (useFullPrefix && effectiveCompactCount < settledHistory.length) {
            useFullPrefix = false;
            forceFullIncremental = true;
            networkRetryCount = 0;
            continue;
          }
          if (input.allowSegmentedCoverage && input.segmentDepth < 2 && effectiveCompactCount > 1) {
            const targetSlice = settledHistory.slice(0, effectiveCompactCount);
            const splitPoint = this.strategy.reduceCompactOnOverflow(targetSlice);
            if (splitPoint > 0 && splitPoint < targetSlice.length) {
              const firstPart = await this.summarizeHistoryWithGuard({
                ...input,
                history: targetSlice.slice(0, splitPoint),
                compactCount: splitPoint,
                allowWarmEnvelope: false,
                coldFreezeKey: randomUUID(),
                segmentDepth: input.segmentDepth + 1,
              });
              const carrySummary: ContextMessage = createUserMessage(
                `Earlier conversation summary (messages 1-${String(splitPoint)}):\n${firstPart.summary}`,
              );
              const secondHistory: ContextMessage[] = [carrySummary, ...targetSlice.slice(splitPoint)];
              return this.summarizeHistoryWithGuard({
                ...input,
                history: secondHistory,
                compactCount: secondHistory.length,
                allowWarmEnvelope: false,
                coldFreezeKey: randomUUID(),
                segmentDepth: input.segmentDepth + 1,
              });
            }
          }
          overflowShrinkCount += 1;
          if (overflowShrinkCount <= MAX_COMPACTION_OVERFLOW_SHRINK_ATTEMPTS) {
            const currentInput = reducedInput ?? settledHistory.slice(0, effectiveCompactCount);
            if (currentInput.length > 1 || baseHistory.length > 1) {
              let reduction = reduceCompactionInput(
                currentInput,
                overflowReductionTarget(effectiveMax, estimatedTokens, overflowTightenFactor),
                (message) => this.tokenCounting.estimateMessage(message),
                (text) => this.tokenCounting.estimateText(text),
              );
              while (reduction.kind === 'none' && overflowTightenFactor > MIN_OVERFLOW_TIGHTEN_FACTOR) {
                overflowTightenFactor *= 0.5;
                reduction = reduceCompactionInput(
                  currentInput,
                  overflowReductionTarget(effectiveMax, estimatedTokens, overflowTightenFactor),
                  (message) => this.tokenCounting.estimateMessage(message),
                  (text) => this.tokenCounting.estimateText(text),
                );
              }
              if (reduction.kind !== 'none') {
                reducedInput = reduction.messages;
                forceFullIncremental = true;
                networkRetryCount = 0;
                continue;
              }
            }
          }
          throw error;
        }
        const maxRetryAfterMs = this.effectiveMaxRetryAfterMs(error);
        if (networkRetryCount + 1 >= input.maxAttempts || (!(error instanceof CompactionTruncatedError) && !isRetryableCompactionError(error, maxRetryAfterMs))) {
          throw error;
        }
        await sleepForRetry(this.compactionRetryDelayMs(error, networkRetryCount, maxRetryAfterMs), input.signal);
        networkRetryCount += 1;
        input.onNetworkRetry?.();
      }
    }
  }

  private retryBinding(): RetryBindingIdentity | undefined {
    const modelAlias = this.profile.data().modelAlias;
    if (modelAlias === undefined) return undefined;
    try {
      const model = this.profile.getRuntimeModel(modelAlias, this.profile.getRecipeModelSettings(modelAlias));
      return { model: model.id, provider: model.providerName };
    } catch {
      return undefined;
    }
  }

  private effectiveMaxRetryAfterMs(error: unknown): number {
    const retryConfig = this.appConfig.get<RetryConfig | undefined>(RETRY_SECTION);
    const raw = unwrapErrorCause(error);
    const policy = findRetryPolicy(retryConfig?.policies, raw, () => this.retryBinding());
    return policy?.maxRetryAfterMs ?? retryConfig?.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
  }

  private compactionRetryDelayMs(error: unknown, retryCount: number, maxRetryAfterMs: number): number {
    const status = findAPIStatusError(error);
    if (status?.retryAfterMs === null || status?.retryAfterMs === undefined) {
      return retryBackoffDelay(retryCount);
    }
    const cap = status.statusCode === 429 ? maxRetryAfterMs : MAX_RETRY_AFTER_MS;
    return Math.min(status.retryAfterMs, cap);
  }

  private async compactionRound(
    active: ActiveCompaction,
    data: Readonly<CompactionBeginData>,
  ): Promise<CompactionResult> {
    const startedAt = Date.now();
    const originalHistory = [...this.context.get()];
    const tokensBefore = this.requestTokens(originalHistory);
    const rearmTokens = estimateCompactionRearm(originalHistory, message => this.tokenCounting.estimateMessage(message));
    const requestOverheadTokens = this.requestTokens([]) + rearmTokens;
    const proactive = active.proactiveRenewal;
    let retryCount = 0;
    let requestAttempts = 0;
    let thinkingEffort = this.profile.data().thinkingLevel;
    let attemptedStrategy: 'summarize' | 'relay' = 'summarize';
    let failureReasons: string[] = [];

    try {
      const signal = active.abortController.signal;
      signal.throwIfAborted();

      await this.hooks.onWillCompact.run(active);
      signal.throwIfAborted();

      const resolvedModel = this.profile.resolveModelContext();
      thinkingEffort = resolvedModel.thinkingLevel;
      const compactionMaxOutputSize = resolvedModel.maxOutputSize ?? DEFAULT_COMPACTION_MAX_COMPLETION_TOKENS;

      const customInstruction = data.instruction?.trim() ?? '';
      const requested = proactive ? undefined : data.strategy ?? active.requestedStrategy;
      const choice = proactive ? { strategy: 'auto' as const, source: 'proactive_tool', shadow: false } : requested === undefined ? this.getContextStrategy() : {
        strategy: requested === 'relay' ? 'fresh' as const : 'summarize' as const,
        source: 'session' as const, shadow: false,
      };
      const requestedStrategy = proactive ? 'relay' : requested ?? choice.strategy;
      const selectionSource = requested === undefined ? choice.source : 'request';
      let modelCompactCount = this.strategy.computeCompactCount(originalHistory, data.source, true);
      const relayCompactCount = this.strategy.computeCompactCount(originalHistory, proactive ? 'manual' : data.source, false);
      if (active.overflowRecovery !== undefined) {
        const effectiveMaxTokens = this.getEffectiveMaxContextTokens();
        const tailTokens = this.tokenCounting.estimateMessages(originalHistory.slice(modelCompactCount));
        const tailOversized = effectiveMaxTokens > 0 && tailTokens > effectiveMaxTokens * OVERFLOW_TAIL_ESCALATION_RATIO;
        if (modelCompactCount <= 0 || tailOversized || active.overflowRecovery.attempt >= 2) {
          const escalatedCount = this.strategy.computeCompactCount(originalHistory, 'manual', false);
          if (escalatedCount > modelCompactCount) modelCompactCount = escalatedCount;
        }
      }
      let compactCount = (requested === 'relay' || choice.strategy !== 'summarize') && relayCompactCount > 0
        ? relayCompactCount : modelCompactCount;
      if (compactCount <= 0) {
        throw new Error2(ErrorCodes.COMPACTION_UNABLE, 'No messages to compact in current history.');
      }
      const extensions = this.extensions?.current;
      const guidance = extensions?.hasCompactionPolicies === true ? await this.instantiation.invokeFunction(() => {
        const model = this.profile.getRuntimeModel(resolvedModel.modelAlias, this.profile.getRecipeModelSettings(resolvedModel.modelAlias));
        return extensions.buildCompactionGuidance({
          modelAlias: resolvedModel.modelAlias, protocol: model.protocol, providerType: model.providerType, source: data.source,
        }, {
          sessionId: this.session.sessionId, agentId: this.scope.agentId, history: frozenExtensionSnapshot(originalHistory),
          compactCount, instruction: data.instruction, signal,
        });
      }) : undefined;
      signal.throwIfAborted();
      const instruction = [renderPrompt(compactionInstructionTemplate, {
        custom_instruction_block: customInstruction.length > 0 ? `\nOptional user instruction:\n${customInstruction}\n` : '',
      }).trimEnd(), guidance?.additionalInstructions].filter(Boolean).join('\n\n');
      const withPreservedIndex = (summary: string): string => guidance?.preservedFileIndexMarkdown === undefined
        ? summary : `${summary}\n\n${guidance.preservedFileIndexMarkdown}`;
      if (requested === 'relay') attemptedStrategy = 'relay';
      const epoch = this.states.get(contextWindowEpochKey);
      const notes = this.todo.getNotes?.(this.scope.agentId) ?? {};
      const [liveEntries, memoryReferences] = await Promise.all([
        this.memorySnapshot.liveSessionEntries(),
        this.memorySnapshot.resolveReferences([notes.notes?.directives, notes.notes?.decided].filter(Boolean).join('\n')),
      ]);
      signal.throwIfAborted();
      if (this._compacting !== active) throw compactionCancelledReason(active);
      if (proactive) this.validateProactivePreparation(proactive, active, originalHistory);
      const memoryEntries = liveEntries.map((entry) => memoryEntryReference(entry, undefined, this.memorySnapshot.workingSet));
      const autoCompact = this.getAutoCompact();
      const relayInput: RelayInput = {
        threshold: autoCompact.tokens,
        history: originalHistory, compactCount, agentId: this.scope.agentId,
        sessionId: this.session.sessionId, epoch,
        notes: notes.notes, meta: notes.meta, todos: this.currentTodos(),
        estimateText: (text) => this.tokenCounting.estimateText(text), memoryEntries, memoryReferences,
        instruction: customInstruction.length > 0 ? customInstruction : undefined,
      };
      let relaySummary: string | undefined;
      let relayError: unknown;
      let renderFailed = false;
      if (choice.strategy !== 'summarize' || choice.shadow) {
        try {
          relaySummary = withPreservedIndex(renderRelay(relayInput));
        } catch (error) {
          relayError = error;
          if (proactive || data.strategy === 'relay') throw error;
          this.log.warn('relay render failed; summarizing', { error });
          renderFailed = true;
        }
      }
      if (!proactive && data.strategy === 'relay') {
        if (relaySummary === undefined) {
          if (relayError instanceof Error) throw relayError;
          throw relayError === undefined
            ? new Error2(ErrorCodes.COMPACTION_UNABLE, 'Relay compaction did not produce a fresh context.')
            : new Error('Relay compaction failed.', { cause: relayError });
        }
        if (!historySafeToCompact(this.context.get(), originalHistory)) throw compactionCancelledReason(active);
        attemptedStrategy = 'relay';
        const relayReasons = selectionReasons(requestedStrategy, selectionSource, []);
        const result = await this.commitCompaction(active, {
          summary: relaySummary, contextSummary: relaySummary, compactedCount: compactCount, tokensBefore,
          appendedInjectionCount: countAppendedInjections(this.context.get(), originalHistory.length),
          requestOverheadTokens, rearmTokens, strategy: 'relay', shapeVersion: 1,
          reasonCodes: relayReasons,
        });
        this.telemetry.track2('compaction_finished', {
          source: data.source, turn_id: active.originTurnId, tokens_before: result.tokensBefore,
          tokens_after: result.tokensAfter, duration_ms: Date.now() - startedAt,
          compacted_count: result.compactedCount, retry_count: 0, round: 1,
          thinking_effort: thinkingEffort, strategy: 'relay', reason_codes: relayReasons,
        });
        return result;
      }
      const relayShape = {
        compactedCount: compactCount, tokensBefore,
        requestOverheadTokens, rearmTokens,
        appendedInjectionCount: proactive ? countAppendedInjections(this.context.get(), originalHistory.length) : undefined,
      };
      const projected = relaySummary === undefined ? 0 : buildContextCompactionShape(
        proactive ? this.context.get() : originalHistory, { ...relayShape, summary: relaySummary },
        proactive ? {
          text: text => this.tokenCounting.estimateText(text),
          message: message => this.tokenCounting.estimateMessage(message),
          messages: messages => this.tokenCounting.estimateMessages(messages),
        } : undefined,
      ).tokensAfter;
      const visibleTools = this.toolSelect.shapeTools(this.toolRegistry.list());
      const historyToolAvailable = (name: string) => this.toolPolicy.isToolActive(name, 'builtin') &&
        visibleTools.some((tool) => tool.name === name);
      const eligibility = choice.strategy === 'summarize' && !choice.shadow
        ? { eligible: false, safe: false, reasons: [] as ReasonCode[] }
        : renderFailed ? { eligible: false, safe: false, reasons: ['relay_render_failed'] as ReasonCode[] }
          : evaluateFreshEligibility({
            history: originalHistory, compactCount, notes: notes.notes, meta: notes.meta,
            windowEpoch: epoch, strategy: choice.strategy, threshold: autoCompact.tokens,
            projectedTokens: projected, instruction: customInstruction,
            historyAvailable: historyToolAvailable('HistoryRead'),
            historyReadAvailable: historyToolAvailable('HistoryRead'),
            windowTokens: autoCompact.effectiveMaxContextTokens,
            outputReserve: autoCompact.reservedContextTokens,
            tokensBefore,
            estimateMessage: (message) => this.tokenCounting.estimateMessage(message),
            estimateText: relayInput.estimateText, sessionId: relayInput.sessionId, agentId: relayInput.agentId,
          });
      const reasons: ReasonCode[] = [...eligibility.reasons];
      failureReasons = reasons;
      const fallbackFrom = choice.strategy !== 'summarize' && !eligibility.eligible ? 'relay' as const : undefined;
      const useRelay = choice.strategy !== 'summarize' && eligibility.eligible && relaySummary !== undefined;
      if (proactive) {
        if (!useRelay || !eligibility.safe || reasons.length > 0) {
          throw new ProactiveRenewalRejectedError('eligibility_failed', `Strict relay eligibility failed: ${reasons.join(', ')}.`);
        }
        const release = computeProactiveNetReleaseCheck(this.tokenCountWithPending(), projected, autoCompact.tokens);
        if (!release.ok) {
          throw new ProactiveRenewalRejectedError('insufficient_net_release',
            `Projected release of ${release.netRelease} tokens is below the required ${release.minNetRelease} tokens.`);
        }
      }
      if (useRelay && relaySummary !== undefined) {
        attemptedStrategy = 'relay';
        if (!historySafeToCompact(this.context.get(), originalHistory)) throw compactionCancelledReason(active);
        const relayReasons = selectionReasons(requestedStrategy, selectionSource, reasons);
        const result = await this.commitCompaction(active, {
          ...relayShape, summary: relaySummary, contextSummary: relaySummary,
          appendedInjectionCount: relayShape.appendedInjectionCount ?? countAppendedInjections(this.context.get(), originalHistory.length),
          strategy: 'relay', shapeVersion: 1,
          reasonCodes: relayReasons,
        });
        this.telemetry.track2('compaction_finished', {
          source: data.source, turn_id: active.originTurnId, tokens_before: result.tokensBefore,
          tokens_after: result.tokensAfter, duration_ms: Date.now() - startedAt,
          compacted_count: result.compactedCount, retry_count: 0, round: 1,
          thinking_effort: thinkingEffort, strategy: 'relay', reason_codes: relayReasons,
        });
        return result;
      }

      attemptedStrategy = 'summarize';
      if (modelCompactCount > 0) compactCount = modelCompactCount;
      const settledHistory = trimToSettledContextMessages(originalHistory);
      const a2History = settledHistory.length >= compactCount ? settledHistory : originalHistory.slice(0, compactCount);
      const maxAttempts = resolvedModel.compactionMaxAttempts ?? MAX_COMPACTION_RETRY_ATTEMPTS;
      let attempt: CompactionAttemptResult | undefined;
      let droppedCount = 0;
      let overflowShrinkCount = 0;
      let reducedInput: readonly ContextMessage[] | undefined;
      let overflowTightenFactor = 1;
      let useFullPrefix = compactCount < a2History.length;
      let forceFullIncremental = false;
      let toolCorrectionCount = 0;
      const coldFreezeKey = randomUUID();
      const selectHistoryForModel = (): readonly ContextMessage[] => {
        if (reducedInput !== undefined) return reducedInput;
        if (useFullPrefix) return a2History;
        return originalHistory.slice(0, compactCount);
      };
      const effectiveMaxTokens = this.getEffectiveMaxContextTokens();
      if (useFullPrefix && effectiveMaxTokens > 0) {
        const preflightInstruction = buildBoundedCompactionInstruction(instruction, a2History, compactCount);
        if (this.requestTokens([...a2History, createUserMessage(preflightInstruction)]) >= effectiveMaxTokens) {
          useFullPrefix = false;
          forceFullIncremental = true;
        }
      }
      let historyForModel = selectHistoryForModel();
      try {
      while (true) {
        const messagesToCompact = historyForModel;
        const boundedInstruction = buildBoundedCompactionInstruction(instruction, messagesToCompact, compactCount);
        const attemptInstruction = toolCorrectionCount > 0 ? appendToolCallCorrection(boundedInstruction) : boundedInstruction;
        const messages: Message[] = [...messagesToCompact, createUserMessage(attemptInstruction)];
        const estimatedCompactionRequestTokens = this.requestTokens(messages);
        requestAttempts += 1;

        try {
          thinkingEffort = this.profile.resolveModelContext().thinkingLevel;
          const result = await this.runSummaryRequest(messages, compactionMaxOutputSize, signal, {
            active,
            droppedCount,
            toolChoice: toolCorrectionCount >= 2 ? 'none' : undefined,
            cacheInheritance: {
              mode: 'last_turn_envelope_exclusive',
              allowWarmEnvelope: true,
              baseHistoryLength: messagesToCompact.length,
              forceFullIncremental,
              requireTextOnly: true,
              coldFreezeKey,
            },
          });
          attempt = collectSummary(result.finish, thinkingEffort, result.sawStreamToolCall);
          break;
        } catch (error) {
          if (isAbortError(error) || signal.aborted) throw error;
          if (error instanceof CompactionToolOutputError) {
            if (toolCorrectionCount < 2) {
              toolCorrectionCount += 1;
              forceFullIncremental = true;
              requestAttempts -= 1;
              continue;
            }
            throw error;
          }
          const isContextOverflow = this.shouldRecoverFromContextOverflow(
            error,
            estimatedCompactionRequestTokens,
          );
          if (isContextOverflow) {
            this.observeContextOverflow(estimatedCompactionRequestTokens, error);
            overflowShrinkCount += 1;
            if (
              overflowShrinkCount > MAX_COMPACTION_OVERFLOW_SHRINK_ATTEMPTS ||
              requestAttempts >= maxAttempts
            ) {
              throw error;
            }
            if (useFullPrefix && compactCount < a2History.length) {
              useFullPrefix = false;
              forceFullIncremental = true;
              historyForModel = selectHistoryForModel();
              retryCount = 0;
              continue;
            }
            const reducedCount = this.strategy.reduceCompactOnOverflow(
              originalHistory.slice(0, compactCount),
            );
            if (active.overflowRecovery === undefined && reducedCount < compactCount) {
              compactCount = reducedCount;
              reducedInput = undefined;
              forceFullIncremental = true;
              historyForModel = selectHistoryForModel();
              retryCount = 0;
              continue;
            }
            const currentInput = reducedInput ?? originalHistory.slice(0, compactCount);
            if (currentInput.length <= 1 && messagesToCompact.length <= 1) {
              throw error;
            }
            let reduction = reduceCompactionInput(
              currentInput,
              overflowReductionTarget(effectiveMaxTokens, estimatedCompactionRequestTokens, overflowTightenFactor),
              (message) => this.tokenCounting.estimateMessage(message),
              (text) => this.tokenCounting.estimateText(text),
            );
            while (reduction.kind === 'none') {
              if (overflowTightenFactor <= MIN_OVERFLOW_TIGHTEN_FACTOR) {
                throw error;
              }
              overflowTightenFactor *= 0.5;
              reduction = reduceCompactionInput(
                currentInput,
                overflowReductionTarget(effectiveMaxTokens, estimatedCompactionRequestTokens, overflowTightenFactor),
                (message) => this.tokenCounting.estimateMessage(message),
                (text) => this.tokenCounting.estimateText(text),
              );
            }
            reducedInput = reduction.messages;
            droppedCount += reduction.droppedCount;
            forceFullIncremental = true;
            historyForModel = selectHistoryForModel();
            retryCount = 0;
            continue;
          }
          const maxRetryAfterMs = this.effectiveMaxRetryAfterMs(error);
          if (!(error instanceof CompactionTruncatedError) && !isRetryableCompactionError(error, maxRetryAfterMs)) {
            throw error;
          }
          if (requestAttempts >= maxAttempts) {
            throw error;
          }
          await sleepForRetry(this.compactionRetryDelayMs(error, retryCount, maxRetryAfterMs), signal);
          retryCount += 1;
        }
      }
      } catch (error) {
        if (error instanceof CompactionPersistError || isAbortError(error) || signal.aborted) throw error;
        const filteredFailure = compactionFailureKind(error) === 'filtered';
        const overflowFailure = this.shouldRecoverFromContextOverflow(error);
        const rescueableFailure = overflowFailure || isRetryableCompactionError(error, this.effectiveMaxRetryAfterMs(error)) || error instanceof CompactionTruncatedError || error instanceof CompactionToolOutputError || filteredFailure;
        const allowAutoEmergencyRelay = data.source === 'auto' && requested !== 'summarize' && rescueableFailure;
        if ((choice.strategy === 'summarize' && !allowAutoEmergencyRelay) || customInstruction || !rescueableFailure) throw error;
        if (!historySafeToCompact(this.context.get(), originalHistory)) throw error;
        const targetCompactCount = relayCompactCount > 0 ? relayCompactCount : compactCount;
        let rescueSummary = relaySummary;
        if (rescueSummary === undefined && !renderFailed) {
          try {
            rescueSummary = withPreservedIndex(renderRelay({ ...relayInput, compactCount: targetCompactCount }));
          } catch {
            throw error;
          }
        }
        const rescueEligibility = choice.strategy === 'summarize' && !choice.shadow && rescueSummary !== undefined
          ? evaluateFreshEligibility({
            history: originalHistory, compactCount: targetCompactCount, notes: notes.notes, meta: notes.meta,
            windowEpoch: epoch, strategy: 'auto', threshold: autoCompact.tokens,
            projectedTokens: buildContextCompactionShape(originalHistory, {
              summary: rescueSummary, compactedCount: targetCompactCount, tokensBefore,
              requestOverheadTokens,
            }).tokensAfter,
            instruction: customInstruction,
            historyAvailable: historyToolAvailable('HistoryRead'),
            historyReadAvailable: historyToolAvailable('HistoryRead'),
            windowTokens: autoCompact.effectiveMaxContextTokens,
            outputReserve: autoCompact.reservedContextTokens,
            tokensBefore,
            estimateMessage: (message) => this.tokenCounting.estimateMessage(message),
            estimateText: relayInput.estimateText, sessionId: relayInput.sessionId, agentId: relayInput.agentId,
          })
          : eligibility;
        if (!rescueEligibility.safe || rescueSummary === undefined) throw error;
        const rescueReasons = selectionReasons(requestedStrategy, selectionSource, [...rescueEligibility.reasons, 'summarize_failed_relay_rescue']);
        const summary = choice.strategy === 'summarize'
          ? rescueSummary
          : withPreservedIndex(renderRelay({ ...relayInput, compactCount: targetCompactCount }));
        attemptedStrategy = 'relay';
        const result = await this.commitCompaction(active, { summary, contextSummary: summary, compactedCount: targetCompactCount,
          tokensBefore, appendedInjectionCount: countAppendedInjections(this.context.get(), originalHistory.length),
          requestOverheadTokens, rearmTokens, strategy: 'relay', shapeVersion: 1,
          reasonCodes: rescueReasons, fallbackFrom: 'summarize' });
        this.telemetry.track2('compaction_finished', { source: data.source, turn_id: active.originTurnId,
          tokens_before: result.tokensBefore, tokens_after: result.tokensAfter, duration_ms: Date.now() - startedAt,
          compacted_count: result.compactedCount, retry_count: retryCount, round: 1,
          thinking_effort: thinkingEffort, strategy: 'relay', reason_codes: rescueReasons, fallback_from: 'summarize' });
        return result;
      }

      if (attempt === undefined) {
        throw new APIEmptyResponseError(
          'The compaction response did not contain a usable summary.',
        );
      }

      if (!historySafeToCompact(this.context.get(), originalHistory)) {
        const active = this._compacting;
        if (active !== null) {
          this.cancelActive(active);
        }
        throw compactionCancelledReason(active);
      }

      const summarizedDirectives = stripPendingDirectiveSections(attempt.summary).candidate || undefined;
      const directiveBudget = summarizedDirectives && summarizedDirectives !== '(none)' ? compactionDirectivesBudget(notes.notes, summarizedDirectives) : undefined;
      if (directiveBudget?.exceeded) reasons.push('notes_directives_budget');
      const summary = withPreservedIndex(this.postProcessSummary(attempt.summary, { ...relayInput, compactCount }));
      const contextSummary = buildCompactionSummaryText(summary);
      const summarizeReasons = selectionReasons(requestedStrategy, selectionSource, reasons);
      const result = await this.commitCompaction(active, {
        summary,
        contextSummary,
        compactedCount: compactCount,
        tokensBefore,
        appendedInjectionCount: countAppendedInjections(this.context.get(), originalHistory.length),
        summaryOutputTokens: attempt.summaryOutputTokens,
        summaryAddedTokens: attempt.summaryOutputTokens === undefined ? undefined : Math.max(0,
          this.tokenCounting.estimateText(contextSummary) - this.tokenCounting.estimateText(attempt.summary)),
        requestOverheadTokens, rearmTokens,
        droppedCount: droppedCount === 0 ? undefined : droppedCount,
        strategy: 'summarize',
        shapeVersion: 1,
        reasonCodes: summarizeReasons,
        fallbackFrom,
      });

      const properties: CompactionFinishedEvent = {
        turn_id: active.originTurnId,
        source: data.source,
        tokens_before: result.tokensBefore,
        tokens_after: result.tokensAfter,
        duration_ms: Date.now() - startedAt,
        compacted_count: result.compactedCount,
        dropped_count: result.droppedCount,
        retry_count: retryCount,
        round: 1,
        thinking_effort: thinkingEffort,
        trace_id: attempt.traceId,
        strategy: 'summarize',
        reason_codes: summarizeReasons,
        fallback_from: fallbackFrom,
        ...usageTelemetry(attempt.usage),
      };
      this.telemetry.track2('compaction_finished', properties);
      return result;
    } catch (error) {
      if (error instanceof ProactiveRenewalRejectedError) throw error;
      if (active.committedResult !== undefined) {
        this.log.error('failed to report compaction telemetry after commit', { error });
        return active.committedResult;
      }
      if (error instanceof CompactionPersistError || active.persistBlocked) {
        const errorMessage = extractRedactedErrorSummary(extractErrorSummarySource(error) ?? '', 240);
        const properties: CompactionFailedEvent = {
          turn_id: active.originTurnId, source: data.source, tokens_before: tokensBefore,
          duration_ms: Date.now() - startedAt, round: 1, retry_count: retryCount,
          thinking_effort: thinkingEffort, error_type: 'CompactionPersistError',
          error_message: errorMessage,
          trace_id: active.traceId, strategy: attemptedStrategy, reason_codes: failureReasons,
        };
        this.telemetry.track2('compaction_failed', properties);
        throw error;
      }
      if (isAbortError(error)) throw error;
      const errorMessage = extractRedactedErrorSummary(extractErrorSummarySource(error) ?? '', 240);
      const properties: CompactionFailedEvent = {
        turn_id: active.originTurnId,
        source: data.source,
        tokens_before: tokensBefore,
        duration_ms: Date.now() - startedAt,
        round: 1,
        retry_count: retryCount,
        thinking_effort: thinkingEffort,
        error_type: error instanceof Error ? error.name : 'Unknown',
        error_message: errorMessage,
        trace_id: findAPIStatusError(error)?.traceId ?? active.traceId,
        strategy: attemptedStrategy,
        reason_codes: failureReasons,
      };
      this.telemetry.track2('compaction_failed', properties);
      const code = isError2(error) &&
        (error.code === ErrorCodes.AUTH_LOGIN_REQUIRED || error.code === ErrorCodes.PROVIDER_AUTH_ERROR)
        ? error.code : ErrorCodes.COMPACTION_FAILED;
      throw new Error2(code, describeCompactionFailure(
        error,
        this.profile.getModelProviderType() ?? 'unknown-provider',
        this.profile.data().modelAlias ?? 'unknown-model',
        requestAttempts,
        data.source,
      ), { cause: error, details: toKimiErrorPayload(error).details });
    }
  }

  private postProcessSummary(summary: string, input: RelayInput): string {
    const todos = this.currentTodos();
    const notes = renderTodoNotes(this.todo.getNotes?.(this.scope.agentId)?.notes);
    const receipts = renderPendingReceipts(input);
    const stripped = stripPendingDirectiveSections(withoutFileReadLedgerText(summary));
    const extracted = stripped.candidate || undefined;
    const budget = extracted && extracted !== '(none)' ? compactionDirectivesBudget(input.notes, extracted) : undefined;
    const directives = computeStandingDirectives(input, extracted);
    const completeCandidate = budget?.exceeded && directives.omittedFreshItems === 0 ? ' The complete candidate remains above.' : '';
    const notice = extracted ? `Summary candidates have not changed current notes. Reconcile them with original human sources before an explicit TodoList update.${budget?.exceeded ? ` Automatic promotion skipped: budget. Required directives ${budget.sectionChars}/1500 characters, notes total ${budget.totalChars}/7500; notes revision ${input.meta?.rev ?? 0} is unchanged.${completeCandidate}` : ''}` : '';
    return [stripped.stripped, notice ? `## Directive review status\n${notice}` : '', todos.length > 0 ? renderTodoList(todos, '## TODO List') : '',
      notes ? `## Working notes\n${notes}` : '', directives.text, renderLinkedBoardCards(input),
      renderMemoryHandoffReferences(input.history.slice(0, input.compactCount)), receipts,
      renderFileReads(relayFileReads(input))].filter(Boolean).join('\n\n');
  }

  private currentTodos(): readonly TodoItem[] {
    return this.todo.getTodos(this.scope.agentId);
  }

  private tokenCountWithPending(): number {
    return this.tokenCounting.get().size;
  }
}

function overflowReductionTarget(effectiveMaxTokens: number, estimatedRequestTokens: number, tightenFactor: number): number {
  const base = effectiveMaxTokens > 0 ? effectiveMaxTokens * OVERFLOW_INPUT_TARGET_RATIO : estimatedRequestTokens / 2;
  return Math.max(1, Math.floor(base * tightenFactor));
}

function selectionReasons(requested: string, source: string, reasons: readonly string[]): string[] {
  return [...reasons, `requested:${requested}`, `strategy_source:${source}`];
}

function findAPIStatusError(error: unknown): APIStatusError | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    if (current instanceof APIStatusError) return current;
    seen.add(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}

function collectSummary(
  finish: AgentLLMRequestFinish,
  thinkingEffort: ProfileModelContext['thinkingLevel'],
  sawStreamToolCall = false,
): CompactionAttemptResult {
  if (
    sawStreamToolCall ||
    finish.message.toolCalls.length > 0 ||
    finish.providerFinishReason === 'tool_calls'
  ) {
    throw new CompactionToolOutputError('Compaction summary attempted to call tools instead of returning text only.');
  }
  if (finish.providerFinishReason === 'truncated') {
    throw new CompactionTruncatedError();
  }

  const hasThinking =
    thinkingEffort !== 'off' ||
    finish.message.content.some((part) => part.type === 'think');
  const summary = finish.message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
    .trim();
  if (summary.length === 0) {
    throw new APIEmptyResponseError(
      'The compaction response did not contain a non-empty summary.',
    );
  }
  if (isStreamedSafetyRefusalText(summary)) {
    throw new APIEmptyResponseError(
      'The compaction response was blocked by provider content filters.',
      { finishReason: 'filtered' },
    );
  }

  const usage = finish.usageKnown === false ? null : finish.usage;
  const summaryOutputTokens = !hasThinking && usage !== null ? usage.output : undefined;
  return { summary, summaryOutputTokens, usage, traceId: finish.traceId };
}

function buildBoundedCompactionInstruction(
  baseInstruction: string,
  history: readonly ContextMessage[],
  compactCount: number,
): string {
  if (compactCount >= history.length) return baseInstruction;
  const tailStart = history[compactCount];
  if (tailStart === undefined) return baseInstruction;
  const firstText = tailStart.content.find((part) => part.type === 'text');
  const snippet = firstText?.type === 'text'
    ? firstText.text.replaceAll(/\s+/gu, ' ').trim().slice(0, 48)
    : '';
  const idPart = tailStart.id !== undefined ? `, id "${tailStart.id}"` : '';
  const snippetPart = snippet.length > 0 ? `, starting with "${snippet}"` : '';
  return `${baseInstruction}\n\nScope boundary: Summarize ONLY messages 1 through ${String(compactCount)} of the ${String(history.length)} conversation messages above. Messages ${String(compactCount + 1)} through ${String(history.length)} (starting at message ${String(compactCount + 1)}, role "${tailStart.role}"${idPart}${snippetPart}) remain verbatim immediately after your handoff note for continuity; use them only to stay aligned and do not duplicate their contents or restate them as already-completed decisions.`;
}

function appendToolCallCorrection(instruction: string): string {
  return `${instruction}\n\nCorrection: Your previous compaction attempt invoked a tool, which is forbidden during compaction. Output the plain-text handoff summary directly without calling any tools.`;
}

function countAppendedInjections(
  current: readonly ContextMessage[],
  originalLength: number,
): number | undefined {
  let count = 0;
  for (let index = originalLength; index < current.length; index++) {
    if (current[index]?.origin?.kind === 'injection') count += 1;
  }
  return count > 0 ? count : undefined;
}

function historySafeToCompact(
  current: readonly ContextMessage[],
  original: readonly ContextMessage[],
): boolean {
  if (current.length < original.length) return false;
  if (!original.every((message, index) => message === current[index])) return false;
  return current
    .slice(original.length)
    .every((message) => isRealUserInput(message) || message.origin?.kind === 'injection');
}

function historySafeForProactiveRenewal(
  current: readonly ContextMessage[],
  original: readonly ContextMessage[],
): boolean {
  if (current.length < original.length) return false;
  if (!original.every((message, index) => message === current[index])) return false;
  return current
    .slice(original.length)
    .every((message) => message.origin?.kind === 'injection');
}

function usageTelemetry(usage: TokenUsage | null): CompactionTelemetryProperties {
  if (usage === null) return {};
  return {
    input_tokens: inputTotal(usage),
    output_tokens: usage.output,
    input_cache_read: usage.inputCacheRead,
    input_cache_creation: usage.inputCacheCreation,
  };
}

function compactionCancelledReason(active: ActiveCompaction | null): Error {
  const reason = active?.abortController.signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('Compaction cancelled.');
  error.name = 'AbortError';
  return error;
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentFullCompactionService,
  AgentFullCompactionService,
  ScopeActivation.OnScopeCreated,
  'fullCompaction',
);
