import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ISessionExecutionControl, type ExecutionPendingStep, type ExecutionPendingTool, type ExecutionResumePoint } from '#/session/executionControl/executionControl';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentTaskService } from '#/agent/task/task';
import { ResumeStepRequest } from './stepRequest';
import { IInstantiationService, ref, type LiveRef } from '#/_base/di/instantiation';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import type { AttemptDeliveryPhase, LoopBoundarySnapshot } from '#/app/plugin/extensionSlots';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { isExternalExecutorProfile } from '#/agent/fullCompaction/proactiveRenewal';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { sleepForRetry, retryErrorFields } from '#/_base/utils/retry';
import { ILogService } from '#/_base/log/log';
import { IWorkAdmissionService } from '#/app/workAdmission/workAdmission';
import { timeRestorePhase } from '#/session/agentLifecycle/restoreTiming';
import { acquireAgentActivityPermit } from '#/agent/execution/agentActivityPermit';
import type { RequestPermit } from '#/kosong/model/requestAdmission';
import { EventEmitter } from 'node:events';

import { createControlledPromise } from '@antfu/utils';

import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { Disposable, toDisposable, type IDisposable } from '#/_base/di/lifecycle';
import { Emitter } from '#/_base/event';
import { LifecycleScope } from '#/app/scopes';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ISessionDispatchService } from '#/session/dispatch/dispatch';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { defineState } from '#/state/state';
import { abortable, abortError, isAbortError, isUserCancellation, userCancellationReason } from '#/_base/utils/abort';
import { toErrorDisplayMessage, toErrorMessage } from '#/_base/errors/errorMessage';
import { IAgentLLMRequesterService, isLLMRetryYieldedError, type AgentLLMAttemptRetryMode, type AgentLLMRequestFinish } from '#/agent/llmRequester/llmRequester';
import { isDynamicBridgeToolName } from '#/agent/llmRequester/dynamicToolProjection';
import type { LLMRequestTrace } from '#/kosong/contract/requestTrace';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import {
  formatToolArgsTruncationRejection,
  parseToolCallArguments,
} from '#/tool/tool-args-parse';
import { IConfigService } from '#/app/config/config';
import { extractRedactedErrorSummary } from '#/app/telemetry/errorTelemetrySanitize';
import { AgentErrorEvent } from '#/agent/mcp/mcpEvents';
import { type FinishReason } from '#/kosong/contract/provider';
import {
  isContentPart,
  mergeInPlace,
  type ContentPart,
  type StreamedMessagePart,
  type ToolCall,
} from '#/kosong/contract/message';
import { addUsage, emptyUsage, type TokenUsage } from '#/kosong/contract/usage';
import { APIEmptyResponseError, ChatProviderError, noteExecutedRequestDelivery, readProviderEventErrorCode } from '#/kosong/contract/errors';
import { readGenerateFailureFacts, readGenerateFailureUsage } from '#/kosong/contract/generate';
import { BugIndicatingError, ErrorCodes, Error2, isError2, toKimiErrorPayload } from '#/errors';
import { OrderedHookSlot } from '#/hooks';

import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentBlobService } from '#/agent/blob/agentBlobService';
import type { LoopRecordedEvent } from '#/agent/contextMemory/loopEventFold';
import type { ContextMessage, PromptOrigin } from '#/agent/contextMemory/types';
import { deliveryOriginOf, newDeliveryId } from '#/agent/contextMemory/messageDelivery';
import { newMessageId } from '#/agent/contextMemory/messageId';
import { isVacuousContentPart } from '#/agent/contextMemory/vacuousContent';
import { readEffectiveMessageNativeFacts, serverToolUsageFromFacts } from '#/kosong/protocol/nativeTools';
import { isDeliveryVisibleMessage } from '#/agent/contextMemory/messageDelivery';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentTelemetryContextService } from '#/app/telemetry/agentTelemetryContext';
import type {
  TurnEndedEvent as TurnEndedTelemetryEvent,
  TurnInterruptedEvent,
  TurnStartedEvent as TurnStartedTelemetryEvent,
} from '#/app/telemetry/events';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { StorageErrors } from '#/persistence/interface/storage';
import { LOOP_CONTROL_SECTION, type LoopControl } from './configSection';
import {
  createMaxStepsExceededError,
  IAgentLoopService,
  isMaxStepsExceededError,
  TurnPersistenceError,
  type AfterStepContext,
  type BeforeStepContext,
  type AgentLoopStatus,
  type EnqueueReceipt,
  type LoopErrorContext,
  type LoopErrorHandler,
  type LoopErrorHandlerRegistrationOptions,
  type LoopRunOptions,
  type LoopRunResult,
  type Step,
  type StepEnqueueOptions,
  type StepResult,
  type Turn,
  type TurnResult,
} from './loop';
import {
  ContinuationStepRequest,
  ThinkingOnlyContinuationStepRequest,
  type StepRequest,
  type TurnSeed,
} from './stepRequest';
import { StepRequestQueue, type StepRequestBatch } from './stepRequestQueue';
import {
  AssistantDelta,
  ResponseAttemptDiscarded,
  isDisplayablePromptOrigin,
  ThinkingDelta,
  ToolCallDelta,
  turnPromptAttachments,
  turnPromptText,
  TurnStarted,
  TurnStepCompleted,
  TurnStepInterrupted,
  TurnStepStarted,
  type TurnInterruptReason,
} from './turnEvents';
import { TurnStepRetrying } from '#/agent/stepRetry/stepRetryService';
import { TurnCancel, TurnEnded, turnKey, TurnPrompt } from './turnOps';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';

export type LoopInterruptReason = 'aborted' | 'max_steps' | 'error';

export const loopNextReservedTurnIdKey = defineState<number | undefined>(
  'loop.nextReservedTurnId',
  () => undefined as number | undefined,
);
export const loopLastRequestTraceIdKey = defineState<string | undefined>(
  'loop.lastRequestTraceId',
  () => undefined as string | undefined,
);
export const loopDisposingKey = defineState<boolean>('loop.disposing', () => false);

const MAX_STEP_SIGNAL_LISTENERS = 64;
const MAX_EXTENSION_RECOVERY_BUDGET = 2;
const PERSISTENCE_SLOW_RECOVERY_DELAY_MS = 300_000;
const PERSISTENCE_RECOVERY_DELAYS_MS = [100, 500, 2000, 10_000, 30_000, 60_000, PERSISTENCE_SLOW_RECOVERY_DELAY_MS] as const;
const PERSISTENCE_CONTINUING_RECOVERY_CODES = new Set<string>([StorageErrors.codes.STORAGE_DISK_FULL, ...StorageErrors.retryable]);
const PERSISTENCE_WRITE_WAKE_COOLDOWN_MS = 30_000;

export class AgentLoopService extends Disposable implements IAgentLoopService {
  declare readonly _serviceBrand: undefined;

  readonly hooks: IAgentLoopService['hooks'] = {
    onWillBeginStep: new OrderedHookSlot(),
    onDidAppendToolResult: new OrderedHookSlot(),
    onDidFinishStep: new OrderedHookSlot(),
  };

  private readonly persistenceChanged = this._register(new Emitter<void>());
  readonly onDidChangePersistence = this.persistenceChanged.event;
  private readonly workChanged = this._register(new Emitter<void>());
  readonly onDidChangeWork = this.workChanged.event;

  private readonly standaloneStepQueue = new StepRequestQueue();
  private readonly pendingAssignments = new Map<StepRequest, ReturnType<typeof createControlledPromise<import('./loop').StepAssignment>>>();
  private readonly errorHandlers: LoopErrorHandler[] = [];
  private readonly fallbackErrorHandlers: LoopErrorHandler[] = [];
  private readonly pendingTurns: TurnJob[] = [];
  private readonly heldAdmissions: HeldAdmission[] = [];
  private activeTurnJob: TurnJob | undefined;
  private lastTurnResult: TurnResult['type'] | undefined;
  private readonly settleWaiters: Array<{ resolve: () => void; reject?: (error: unknown) => void }> = [];
  private quiescenceDepth = 0;
  private activeBoundary?: import('./loop').StepBoundary;
  private boundaryWake?: ReturnType<typeof createControlledPromise<void>>;
  private readonly steerPreemptHolds = new Map<number, Set<{ readonly promise: Promise<void>; readonly release: () => void }>>();
  private readonly boundaryRequests: Array<{
    readonly turnId: number;
    preemptForeground: boolean;
    readonly run: (boundary: import('./loop').StepBoundary | undefined) => Promise<void>;
    readonly result: ReturnType<typeof createControlledPromise<void>>;
  }> = [];
  private activeRequestTrace: LLMRequestTrace | undefined;
  private finalization: { readonly turn: Turn; readonly result: TurnResult; readonly event: TurnEnded; recoveryAttempts?: number; error?: unknown } | undefined;
  private persistenceRecoveryTimer?: ReturnType<typeof setTimeout>;
  private persistenceWriteWakeAfter = 0;
  private pauseReady?: ReturnType<typeof createControlledPromise<void>>;
  private pauseWake?: ReturnType<typeof createControlledPromise<void>>;
  private pausedRuntime?: LoopRuntime;
  private parkedForExit = false;
  private readonly turnHolds = new Map<Turn, Set<IDisposable>>();

  private releaseTurnHolds(turn: Turn | undefined): void {
    if (turn === undefined) return;
    const holds = this.turnHolds.get(turn);
    if (holds === undefined) return;
    this.turnHolds.delete(turn);
    for (const hold of holds) void hold.dispose();
  }

  private holdTurnAdmission(turn: Turn): void {
    const admission = this.workAdmission.acquire('step:resume');
    try {
      const hold = admission.hold(turn.durableResult ?? turn.result);
      let holds = this.turnHolds.get(turn);
      if (holds === undefined) {
        holds = new Set();
        this.turnHolds.set(turn, holds);
        void (turn.durableResult ?? turn.result).then(
          () => this.turnHolds.delete(turn),
          () => this.turnHolds.delete(turn),
        );
      }
      holds.add(hold);
    } finally {
      admission.dispose();
    }
  }

  private async pauseExecution(signal: AbortSignal): Promise<ExecutionResumePoint | undefined> {
    signal.throwIfAborted();
    const profile = this.instantiation.invokeFunction(accessor => accessor.get(IAgentProfileService).data());
    if ((profile.executorId ?? 'native') !== 'native') {
      const execution = this.instantiation.invokeFunction(accessor => accessor.get(IAgentExecutionService));
      await abortable(execution.settled(), signal);
    }
    if (this.activeTurnJob !== undefined && this.pausedRuntime === undefined) {
      this.pauseReady ??= createControlledPromise<void>();
      await abortable(this.pauseReady, signal);
    }
    signal.throwIfAborted();
    const runtime = this.pausedRuntime;
    const point = runtime === undefined ? undefined : await this.captureResumePoint(runtime);
    const job = this.activeTurnJob;
    if (job?.turn.signal.aborted) await abortable(job.durableResult, signal);
    if (runtime === undefined) await this.dispatcher.flush();
    return this.activeTurnJob?.turn.id === point?.turnId ? point : undefined;
  }

  private async captureResumePoint(runtime: LoopRuntime): Promise<ExecutionResumePoint | undefined> {
    if (runtime.pendingStep === undefined && runtime.queue.pendingKinds().some(kind => kind !== 'continuation')) {
      for (;;) {
        const batch = runtime.queue.takeNextBatch();
        if (batch === undefined) break;
        const materialized = this.materializeBatch(batch, { turnId: runtime.turnId, stepId: randomUUID(), step: runtime.steps });
        if (materialized.invalidatesUserDelivery) {
          runtime.userDeliveryConfirmed = false;
          runtime.backgroundWakeupActive = false;
          runtime.lastStepBlockedSilentWakeup = false;
        } else if (materialized.hasBackgroundNotification && runtime.userDeliveryConfirmed && this.scope.parentAgentId === undefined) {
          runtime.backgroundWakeupActive = true;
        }
      }
      runtime.queue.enqueue(new ResumeStepRequest(runtime.job?.seed ?? { input: [], origin: { kind: 'unknown' } }));
    }
    await this.dispatcher.flush();
    for (const tool of runtime.pendingStep?.tools ?? []) {
      if (tool.wait?.kind === 'agent') {
        const tasks = this.instantiation.invokeFunction(accessor => accessor.get(IAgentTaskService));
        await tasks.checkpointExecutionWait(tool.wait.taskId);
      }
    }
    if (runtime.turnSignal.aborted || runtime.job === undefined || this.activeTurnJob !== runtime.job ||
      this.states.get(turnKey).lastEnded?.turnId === runtime.turnId) return undefined;
    const binding = this.instantiation.invokeFunction(accessor => accessor.get(IAgentProfileService).data());
    return {
      turnId: runtime.turnId, completedSteps: runtime.steps,
      userDeliveryConfirmed: runtime.userDeliveryConfirmed,
      backgroundWakeupActive: runtime.backgroundWakeupActive,
      pendingStep: runtime.pendingStep,
      seed: runtime.job.seed, binding: structuredClone(binding),
    };
  }

  private async pauseAtBoundary(runtime: LoopRuntime): Promise<void> {
    await this.executionControl.ready();
    if (!this.executionControl.isHeld()) return;
    runtime.turnSignal.throwIfAborted();
    this.pausedRuntime = runtime;
    this.pauseReady?.resolve();
    try {
      while (this.executionControl.isHeld() && !this.parkedForExit) {
        const wake = this.pauseWake ??= createControlledPromise<void>();
        await abortable(wake, runtime.turnSignal);
        if (this.pauseWake === wake) this.pauseWake = undefined;
      }
      if (this.parkedForExit) throw abortError('Execution checkpoint parked for restart');
      runtime.turnSignal.throwIfAborted();
    } finally {
      this.pauseWake?.resolve();
      this.pausedRuntime = undefined;
      this.pauseWake = undefined;
      this.pauseReady = undefined;
    }
  }

  private async resumeExecution(point?: ExecutionResumePoint): Promise<Turn | undefined> {
    if (point === undefined) return;
    const ended = this.states.get(turnKey).lastEnded;
    const prompt = point.seed.promptId === undefined ? undefined : this.instantiation.invokeFunction(accessor =>
      accessor.get(IAgentPromptService).lookup(point.seed.promptId!));
    if ((ended !== undefined && ended.turnId >= point.turnId) || (prompt?.phase === 'terminal' && prompt.terminal?.turnId === point.turnId)) return;
    const binding = this.instantiation.invokeFunction(accessor => accessor.get(IAgentProfileService).data());
    if (binding.modelAlias !== point.binding.modelAlias || binding.thinkingLevel !== point.binding.thinkingLevel ||
      binding.executorId !== point.binding.executorId || binding.executorProtocol !== point.binding.executorProtocol ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify(binding.boundProfile ?? null)), JSON.parse(JSON.stringify(point.binding.boundProfile ?? null)))) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The saved execution binding changed; restore its original binding before resuming');
    }
    if (this.activeTurnJob !== undefined) return;
    const existing = this.pendingTurns.find(job => job.turn.id === point.turnId);
    if (existing !== undefined) return existing.turn;
    for (const tool of point.pendingStep?.tools ?? []) {
      if (tool.wait?.kind === 'agent') {
        const tasks = this.instantiation.invokeFunction(accessor => accessor.get(IAgentTaskService));
        await tasks.restoreExecutionWait(tool.wait.taskId);
      }
    }
    const job = this.createPendingTurn(new ResumeStepRequest(point.seed), point.seed, point);
    this.holdTurnAdmission(job.turn);
    this.pendingTurns.unshift(job);
    return job.turn;
  }

  preservePausedForExit(): boolean {
    if (this.parkedForExit) return true;
    if (this.pausedRuntime === undefined || this.pausedRuntime.turnSignal.aborted || this.executionControl.resumePoint(this.scope.agentId)?.turnId !== this.pausedRuntime.turnId) return false;
    this.parkedForExit = true;
    this.releaseTurnHolds(this.pausedRuntime.job?.turn);
    this.executionControl.park(this.scope.agentId);
    this.pauseWake?.resolve();
    return true;
  }

  constructor(
    @IAgentContextMemoryService private readonly context: IAgentContextMemoryService,
    @IAgentLLMRequesterService private readonly llmRequester: IAgentLLMRequesterService,
    @IAgentToolExecutorService private readonly toolExecutor: IAgentToolExecutorService,
    @IConfigService private readonly config: IConfigService,
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IAgentTelemetryContextService private readonly telemetryContext: IAgentTelemetryContextService,
    @IAgentStateService private readonly states: IAgentStateService,
    @IAgentScopeContext private readonly scope: IAgentScopeContext,
    @ISessionDispatchService private readonly dispatch: ISessionDispatchService,
    @IInstantiationService private readonly instantiation: IInstantiationService,
    @IAppendLogStore appendLog: IAppendLogStore,
    @ILogService private readonly log: ILogService,
    @ISessionExecutionControl private readonly executionControl: ISessionExecutionControl,
    @IWorkAdmissionService private readonly workAdmission: IWorkAdmissionService,
    @ref(IPluginExtensionPortRegistryReader) private readonly extensions?: LiveRef<IPluginExtensionPortRegistryReader>,
    @ref(IAgentBlobService) private readonly blobServiceRef?: LiveRef<IAgentBlobService>,
    @ref(IAgentProfileService) private readonly profileRef?: LiveRef<IAgentProfileService>,
  ) {
    super();
    this._register(executionControl.register(scope.agentId, {
      turnId: () => this.activeTurnJob?.turn.id,
      pause: signal => this.pauseExecution(signal),
      resume: point => this.resumeExecution(point),
    }));
    this._register(executionControl.onDidChange(() => {
      if (executionControl.isDurablyPaused()) {
        if (this.pausedRuntime !== undefined && executionControl.resumePoint(this.scope.agentId)?.turnId === this.pausedRuntime.turnId) {
          this.releaseTurnHolds(this.pausedRuntime.job?.turn);
        }
        return;
      }
      if (!executionControl.isHeld()) {
        if (this.pausedRuntime?.job !== undefined && !this.parkedForExit && !this.turnHolds.has(this.pausedRuntime.job.turn)) {
          this.holdTurnAdmission(this.pausedRuntime.job.turn);
        }
        this.pauseReady?.resolve(undefined);
        this.pauseReady = undefined;
        this.pauseWake?.resolve();
        this.pumpTurns();
      }
    }));
    this._register(appendLog.onDidWrite(() => {
      const finalization = this.finalization;
      if (this.disposing || finalization?.error === undefined || Date.now() < this.persistenceWriteWakeAfter) return;
      if (isError2(finalization.error) && finalization.error.code === StorageErrors.codes.STORAGE_CORRUPTED) return;
      if (this.persistenceRecoveryTimer !== undefined && (finalization.recoveryAttempts ?? 0) < PERSISTENCE_RECOVERY_DELAYS_MS.length) return;
      clearTimeout(this.persistenceRecoveryTimer);
      this.persistenceRecoveryTimer = undefined;
      this.persistenceWriteWakeAfter = Date.now() + PERSISTENCE_WRITE_WAKE_COOLDOWN_MS;
      void this.recoverPersistence();
    }));
    this.states.contributeState(turnKey);
    this.states.contributeState(loopNextReservedTurnIdKey);
    this.states.contributeState(loopLastRequestTraceIdKey);
    this.states.contributeState(loopDisposingKey);
  }

  private get nextReservedTurnId(): number | undefined {
    return this.states.get(loopNextReservedTurnIdKey);
  }

  private set nextReservedTurnId(value: number | undefined) {
    this.states.set(loopNextReservedTurnIdKey, value);
  }

  private get lastRequestTraceId(): string | undefined {
    return this.states.get(loopLastRequestTraceIdKey);
  }

  private set lastRequestTraceId(value: string | undefined) {
    this.states.set(loopLastRequestTraceIdKey, value);
  }

  private get disposing(): boolean {
    return this.states.get(loopDisposingKey);
  }

  private set disposing(value: boolean) {
    this.states.set(loopDisposingKey, value);
  }

  override dispose(): void | Promise<void> {
    if (this.disposing) return;
    this.disposing = true;
    clearTimeout(this.persistenceRecoveryTimer);
    this.persistenceRecoveryTimer = undefined;
    const reason = abortError('Agent loop disposed');
    for (const job of this.pendingTurns.slice()) this.cancel(job.turn.id, reason);
    this.activeTurnJob?.turn.cancel(reason);
    this.releaseSteerPreemptHolds();
    for (const request of this.standaloneStepQueue.drain()) {
      request.abort();
      this.rejectAssignment(request, reason);
    }
    for (const { request } of this.heldAdmissions.splice(0)) {
      request.abort();
      this.rejectAssignment(request, reason);
    }
    this.maybeSettle();
    return super.dispose();
  }

  enqueue(request: StepRequest, options?: StepEnqueueOptions): EnqueueReceipt {
    if (this.activeTurnJob !== undefined && (request.admission === 'activeTurnOnly' || request instanceof ContinuationStepRequest)) return this.enqueueAdmitted(request, options);
    const admission = this.workAdmission.acquire(`step:${request.kind}`);
    try {
      return admission.run(() => {
        const receipt = this.enqueueAdmitted(request, options);
        const hold = admission.hold(receipt.assigned.then(({ turn }) => turn.durableResult ?? turn.result));
        void receipt.assigned.then(({ turn }) => {
          let holds = this.turnHolds.get(turn);
          if (holds === undefined) {
            holds = new Set();
            this.turnHolds.set(turn, holds);
            void (turn.durableResult ?? turn.result).then(
              () => this.turnHolds.delete(turn),
              () => this.turnHolds.delete(turn),
            );
          }
          holds.add(hold);
          if (this.executionControl.isDurablyPaused() && this.pausedRuntime?.job?.turn === turn &&
              this.executionControl.resumePoint(this.scope.agentId)?.turnId === turn.id) {
            this.releaseTurnHolds(turn);
          }
        }, () => hold.dispose());
        return receipt;
      });
    } finally { admission.dispose(); }
  }

  private enqueueAdmitted(request: StepRequest, options?: StepEnqueueOptions): EnqueueReceipt {
    if (this.disposing) throw abortError('Agent loop disposed');
    const assignment = createControlledPromise<import('./loop').StepAssignment>();
    void assignment.catch(() => undefined);
    this.pendingAssignments.set(request, assignment);

    if (this.quiescenceDepth > 0 || this.finalization !== undefined) {
      if (options?.at === 'head') this.heldAdmissions.unshift({ request, options });
      else this.heldAdmissions.push({ request, options });
      if (this.finalization?.error !== undefined) void this.recoverPersistence();
    } else {
      this.admit(request, options);
    }
    this.workChanged.fire();
    return {
      assigned: assignment,
      abort: (reason) => {
        const aborted = this.abortRequest(request, reason);
        this.workChanged.fire();
        return aborted;
      },
    };
  }

  private admit(request: StepRequest, options?: StepEnqueueOptions): void {
    const active = this.activeTurnJob;
    const available = active ?? this.pendingTurns[0];
    switch (request.admission) {
      case 'newTurn':
        this.createAndQueueTurn(request);
        break;
      case 'activeOrNewTurn':
        if (available === undefined) this.createAndQueueTurn(request);
        else this.assignStep(available, request, options);
        break;
      case 'activeOrNextTurn':
        if (available === undefined) this.standaloneStepQueue.enqueue(request, options?.at ?? 'tail');
        else this.assignStep(available, request, options);
        break;
      case 'activeTurnOnly':
        if (active === undefined) {
          const error = new BugIndicatingError(`Step request "${request.kind}" requires an active turn`);
          this.rejectAssignment(request, error);
          throw error;
        }
        if (active.controller.signal.aborted) {
          const error = abortError('Active turn is already cancelled');
          this.rejectAssignment(request, error);
          throw error;
        }
        this.assignStep(active, request, options);
        break;
    }
  }

  private createAndQueueTurn(request: StepRequest): void {
    const profileData = this.profileRef?.current?.data();
    if (profileData !== undefined && isExternalExecutorProfile(profileData)) {
      const error = new Error2(
        ErrorCodes.REQUEST_INVALID,
        `Native agent loop cannot start a turn for external executor "${profileData.executorId ?? 'external'}"`,
      );
      this.rejectAssignment(request, error);
      throw error;
    }
    const seed = request.turnSeed;
    if (seed === undefined) {
      const error = new BugIndicatingError(`Step request "${request.kind}" cannot start a turn without turnSeed`);
      this.rejectAssignment(request, error);
      throw error;
    }
    const job = this.createPendingTurn(request, seed);
    this.pendingTurns.push(job);
    this.pumpTurns();
  }

  status(): AgentLoopStatus {
    return {
      state: this.activeTurnJob === undefined ? 'idle' : 'running',
      activeTurnId: this.activeTurnJob?.turn.id,
      finalizing: this.finalization !== undefined,
      executionPaused: this.pausedRuntime !== undefined,
      persistenceFailure: this.finalization?.error === undefined ? undefined : {
        executionOutcome: this.finalization.result.type,
        message: new TurnPersistenceError(this.finalization.turn.id, this.finalization.result, this.finalization.error).message,
      },
      lastTurnResult: this.lastTurnResult,
      pendingTurnIds: this.pendingTurns.map((job) => job.turn.id),
      hasPendingRequests: this.hasPendingRequests(),
      pendingRequestKinds: [
        ...(this.activeTurnJob?.queue.pendingKinds() ?? []),
        ...this.standaloneStepQueue.pendingKinds(),
        ...this.pendingTurns.flatMap((job) => job.queue.pendingKinds()),
        ...this.heldAdmissions.filter(({ request }) => !request.aborted).map(({ request }) => request.kind),
      ],
      activeTraceId: this.activeRequestTrace?.traceId,
    };
  }

  cancel(turnId?: number, reason?: unknown): boolean {
    const cancellation = reason ?? userCancellationReason();
    return (
      this.cancelActiveTurn(turnId, cancellation) ||
      (turnId !== undefined && this.cancelQueuedTurn(turnId, cancellation))
    );
  }

  cancelFromUser(turnId?: number): void {
    const status = this.status();
    if (status.state === 'running') {
      this.telemetry.track2('cancel', {
        from: 'streaming',
        trace_id: status.activeTraceId,
      });
    }
    this.cancel(turnId);
  }

  tryAcquireQuiescence(options?: { readonly pendingSteps?: 'preserve'; readonly boundary?: import('./loop').StepBoundary }): IDisposable | undefined {
    if (this.disposing) throw abortError('Agent loop disposed');
    const boundary = options?.boundary !== undefined && options.boundary === this.activeBoundary &&
      options.boundary.turnId === this.activeTurnJob?.turn.id && this.activeTurnJob?.controller.signal.aborted === false;
    if (
      this.quiescenceDepth > 0 ||
      (!boundary && (this.activeTurnJob !== undefined || this.pendingTurns.length > 0 ||
        this.heldAdmissions.some(({ request }) => !request.aborted) ||
        (options?.pendingSteps !== 'preserve' && this.standaloneStepQueue.hasPendingRequests())))
    ) {
      return undefined;
    }
    this.quiescenceDepth += 1;
    return toDisposable(() => this.releaseQuiescence());
  }

  atStepBoundary(
    run: (boundary: import('./loop').StepBoundary | undefined) => Promise<void>,
    options?: import('./loop').StepBoundaryOptions,
  ): Promise<void> {
    if (this.disposing) return Promise.reject(abortError('Agent loop disposed'));
    const job = this.activeTurnJob;
    if (job === undefined) return run(undefined);
    const preemptForeground = options?.preemptForeground !== false;
    const result = createControlledPromise<void>();
    this.boundaryRequests.push({ turnId: job.turn.id, preemptForeground, run, result });
    if (preemptForeground) {
      job.steerController.abort(abortError('New input awaiting a model boundary'));
    }
    this.boundaryWake?.resolve();
    return result;
  }

  preemptForegroundForInput(turnId: number, timeoutMs = 10_000): () => void {
    if (this.disposing) return () => {};
    const job = this.activeTurnJob;
    if (job === undefined || job.turn.id !== turnId || job.controller.signal.aborted) return () => {};
    let holds = this.steerPreemptHolds.get(turnId);
    if (holds === undefined) {
      holds = new Set();
      this.steerPreemptHolds.set(turnId, holds);
    }
    const hold = createControlledPromise<void>();
    let released = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entry = {
      promise: hold,
      release: (): void => {
        if (released) return;
        released = true;
        if (timer !== undefined) clearTimeout(timer);
        const current = this.steerPreemptHolds.get(turnId);
        current?.delete(entry);
        if (current !== undefined && current.size === 0) this.steerPreemptHolds.delete(turnId);
        hold.resolve();
      },
    };
    holds.add(entry);
    if (timeoutMs > 0) {
      timer = setTimeout(() => entry.release(), timeoutMs);
      timer.unref?.();
    }
    for (const request of this.boundaryRequests) {
      if (request.turnId === turnId) request.preemptForeground = true;
    }
    job.steerController.abort(abortError('New input awaiting a model boundary'));
    return entry.release;
  }

  hasPreemptibleForegroundWork(turnId: number): boolean {
    const job = this.activeTurnJob;
    if (job === undefined || job.turn.id !== turnId || job.controller.signal.aborted) return false;
    return this.toolExecutor.hasPreemptibleForegroundWork?.(turnId) === true;
  }

  private releaseSteerPreemptHolds(turnId?: number): void {
    if (turnId === undefined) {
      for (const holds of Array.from(this.steerPreemptHolds.values())) {
        for (const entry of Array.from(holds)) entry.release();
      }
      this.steerPreemptHolds.clear();
      return;
    }
    const holds = this.steerPreemptHolds.get(turnId);
    if (holds === undefined) return;
    for (const entry of Array.from(holds)) entry.release();
    this.steerPreemptHolds.delete(turnId);
  }

  private async runBoundaryRequests(turnId: number, signal: AbortSignal): Promise<void> {
    while (true) {
      const holds = this.steerPreemptHolds.get(turnId);
      if (holds === undefined || holds.size === 0) break;
      signal.throwIfAborted();
      await abortable(Promise.all([...holds].map(entry => entry.promise)), signal);
    }
    if (!this.boundaryRequests.some(request => request.turnId === turnId)) return;
    const boundary = { turnId };
    this.activeBoundary = boundary;
    try {
      while (true) {
        signal.throwIfAborted();
        const index = this.boundaryRequests.findIndex(request => request.turnId === turnId);
        if (index >= 0) {
          const [request] = this.boundaryRequests.splice(index, 1);
          try { await request!.run(boundary); request!.result.resolve(); }
          catch (error) { request!.result.reject(error); }
          if (this.quiescenceDepth === 0) return;
          continue;
        }
        if (this.quiescenceDepth === 0) return;
        const wake = createControlledPromise<void>();
        this.boundaryWake = wake;
        const aborted = () => wake.reject(signal.reason);
        signal.addEventListener('abort', aborted, { once: true });
        try { await wake; }
        finally { signal.removeEventListener('abort', aborted); this.boundaryWake = undefined; }
      }
    } finally { this.activeBoundary = undefined; }
  }

  private releaseQuiescence(): void {
    if (this.quiescenceDepth === 0) return;
    if (this.disposing) {
      this.quiescenceDepth = 0;
      this.maybeSettle();
      return;
    }
    for (const admission of this.heldAdmissions.splice(0)) {
      if (admission.request.aborted) continue;
      try {
        this.admit(admission.request, admission.options);
      } catch (error) {
        admission.request.abort();
        this.rejectAssignment(admission.request, error);
      }
    }
    this.quiescenceDepth = 0;
    this.boundaryWake?.resolve();
    this.pumpTurns();
  }

  private cancelActiveTurn(turnId: number | undefined, cancellation: unknown): boolean {
    const job = this.activeTurnJob;
    if (job === undefined || (turnId !== undefined && job.turn.id !== turnId)) return false;
    if (job.controller.signal.aborted || this.finalization?.turn === job.turn) return true;
    void this.dispatcher.dispatch(
      new TurnCancel({ turnId: job.turn.id, target: 'active', reason: cancelReasonFor(cancellation) }),
    );
    job.controller.abort(cancellation);
    return true;
  }

  private cancelQueuedTurn(turnId: number, cancellation: unknown): boolean {
    const index = this.pendingTurns.findIndex((job) => job.turn.id === turnId);
    if (index < 0) return false;
    const [job] = this.pendingTurns.splice(index, 1);
    if (job === undefined || job.turn.state !== 'queued') return false;
    void this.dispatcher.dispatch(new TurnCancel({ turnId, target: 'queued', reason: cancelReasonFor(cancellation) }));
    for (const step of job.steps.values()) step.cancel(cancellation);
    job.controller.abort(cancellation);
    job.turn.state = 'cancelled';
    job.turn.steps = 0;
    job.ready.reject(cancellation instanceof Error ? cancellation : abortError('Turn cancelled'));
    job.result.resolve({ type: 'cancelled', steps: 0, reason: cancellation });
    job.durableResult.resolve({ type: 'cancelled', steps: 0, reason: cancellation });
    this.maybeSettle();
    return true;
  }

  hasPendingRequests(): boolean {
    return (
      this.activeTurnJob?.queue.hasPendingRequests() === true ||
      this.standaloneStepQueue.hasPendingRequests() ||
      this.pendingTurns.length > 0 ||
      this.heldAdmissions.some(({ request }) => !request.aborted)
    );
  }

  hasPendingBoundaryRequests(turnId?: number): boolean {
    if (turnId === undefined) {
      return this.boundaryRequests.length > 0 || this.steerPreemptHolds.size > 0;
    }
    return (
      this.boundaryRequests.some((request) => request.turnId === turnId) ||
      (this.steerPreemptHolds.get(turnId)?.size ?? 0) > 0
    );
  }

  hasQueuedWorkPreventingPausedExit(): boolean {
    const active = this.activeTurnJob;
    const checkpointedTurn = active !== undefined && this.executionControl.resumePoint(this.scope.agentId)?.turnId === active.turn.id;
    return active?.queue.hasWorkPreventingPausedExit(checkpointedTurn) === true ||
      this.standaloneStepQueue.hasWorkPreventingPausedExit() ||
      this.pendingTurns.some(job => job.queue.hasWorkPreventingPausedExit()) ||
      this.heldAdmissions.some(({ request }) => !request.aborted && !request.recoverableAfterExit);
  }

  settled(options?: { readonly rejectOnPersistenceFailure?: boolean }): Promise<void> {
    if (options?.rejectOnPersistenceFailure && this.finalization?.error !== undefined) {
      return Promise.reject(new TurnPersistenceError(this.finalization.turn.id, this.finalization.result, this.finalization.error));
    }
    if (
      this.quiescenceDepth === 0 &&
      this.activeTurnJob === undefined &&
      this.pendingTurns.length === 0 &&
      this.heldAdmissions.length === 0
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.settleWaiters.push({ resolve, reject: options?.rejectOnPersistenceFailure ? reject : undefined });
    });
  }

  private maybeSettle(): void {
    if (
      this.quiescenceDepth > 0 ||
      this.activeTurnJob !== undefined ||
      this.pendingTurns.length > 0 ||
      this.heldAdmissions.length > 0
    ) return;
    if (this.settleWaiters.length === 0) return;
    const waiters = this.settleWaiters.splice(0);
    for (const { resolve } of waiters) resolve();
  }

  private createPendingTurn(request: StepRequest, seed: TurnSeed, restored?: ExecutionResumePoint): TurnJob {
    const id = restored?.turnId ?? this.reserveTurnId();
    const controller = new AbortController();
    const ready = createControlledPromise<void>();
    const result = createControlledPromise<TurnResult>();
    const durableResult = createControlledPromise<TurnResult>();
    const queue = new StepRequestQueue();
    const steps = new Map<string, MutableStep>();
    void ready.catch(() => undefined);
    void result.catch(() => undefined);
    void durableResult.catch(() => undefined);
    const turn: MutableTurn = {
      id,
      state: 'queued',
      signal: controller.signal,
      ready,
      result,
      durableResult,
      cancel: (reason) => this.cancel(id, reason),
    };
    const job = { request, seed, controller, ready, result, durableResult, queue, steps, turn, restored, steerController: new AbortController() };
    if (restored?.pendingStep === undefined) this.assignStep(job, request);
    this.moveStandaloneStepsTo(job);
    return job;
  }

  private reserveTurnId(): number {
    const modelNextId = this.states.get(turnKey).nextTurnId;
    const id = Math.max(modelNextId, this.nextReservedTurnId ?? modelNextId);
    this.nextReservedTurnId = id + 1;
    return id;
  }

  private moveStandaloneStepsTo(job: TurnJob): void {
    for (const pending of this.standaloneStepQueue.drain()) {
      if (!pending.aborted) this.assignStep(job, pending);
    }
  }

  private assignStep(job: TurnJob, request: StepRequest, options?: StepEnqueueOptions): Step {
    if (request.kind === 'steer') job.steerController.abort(abortError('Steered by new input'));
    const step = this.enqueueStep(job, request, options);
    const assignment = this.pendingAssignments.get(request);
    assignment?.resolve({ turn: job.turn, step });
    this.pendingAssignments.delete(request);
    return step;
  }

  private rejectAssignment(request: StepRequest, reason: unknown): void {
    const assignment = this.pendingAssignments.get(request);
    assignment?.reject(reason instanceof Error ? reason : abortError('Step request aborted'));
    this.pendingAssignments.delete(request);
  }

  private abortRequest(request: StepRequest, reason?: unknown): boolean {
    const heldIndex = this.heldAdmissions.findIndex((entry) => entry.request === request);
    if (heldIndex >= 0) {
      this.heldAdmissions.splice(heldIndex, 1);
      if (!request.abort()) return false;
      this.rejectAssignment(request, reason ?? userCancellationReason());
      this.maybeSettle();
      return true;
    }
    for (const job of [this.activeTurnJob, ...this.pendingTurns]) {
      if (job === undefined) continue;
      if (job.turn.state === 'queued' && job.request === request) {
        return this.cancel(job.turn.id, reason);
      }
      const step = job.steps.get(request.id);
      if (step !== undefined) return step.cancel(reason);
    }
    if (!request.abort()) return false;
    this.rejectAssignment(request, reason ?? userCancellationReason());
    return true;
  }

  private enqueueStep(job: TurnJob, request: StepRequest, options?: StepEnqueueOptions): Step {
    const existing = job.steps.get(request.id);
    if (existing !== undefined && existing.state !== 'cancelled') {
      job.queue.enqueue(request, options?.at ?? 'tail');
      existing.state = 'queued';
      return existing;
    }
    const controller = new AbortController();
    const result = createControlledPromise<StepResult>();
    const step: MutableStep = {
      id: request.id,
      turnId: job.turn.id,
      state: 'queued',
      signal: controller.signal,
      result,
      controller,
      resultControl: result,
      cancel: (reason) => this.cancelStep(job, step, request, reason),
    };
    job.steps.set(step.id, step);
    job.queue.enqueue(request, options?.at ?? 'tail');
    return step;
  }

  private cancelStep(job: TurnJob, step: MutableStep, request: StepRequest, reason?: unknown): boolean {
    if (step.state === 'completed' || step.state === 'failed' || step.state === 'cancelled') return false;
    const cancellation = reason ?? userCancellationReason();
    step.state = 'cancelled';
    request.abort();
    step.controller?.abort(cancellation);
    step.resultControl?.resolve({ type: 'cancelled', reason: cancellation });
    return true;
  }

  private pumpTurns(): void {
    if (this.disposing || this.quiescenceDepth > 0 || this.activeTurnJob !== undefined) return;
    if (this.pendingTurns.length === 0) {
      this.maybeSettle();
      return;
    }
    if (this.executionControl.isHeld() && !(this.executionControl.isPausing() && this.scope.parentAgentId !== undefined && this.pendingTurns[0]?.seed.parentReceiptManaged)) return;
    const job = this.pendingTurns.shift()!;
    this.workAdmission.detach(() => this.startTurn(job));
  }

  private startTurn(job: TurnJob): void {
    const origin = job.seed.origin;
    if (job.restored === undefined) void this.dispatcher.dispatch(
      new TurnPrompt({
        turnId: job.turn.id,
        promptId: job.seed.promptId,
        revision: undefined,
        lineage: undefined,
        input: job.seed.input,
        origin,
        managed: true,
        parentReceiptManaged: job.seed.parentReceiptManaged === true,
      }),
    );
    job.turn.state = 'running';
    this.activeTurnJob = job;
    void this.dispatcher.dispatch(
      new TurnStarted({
        parentReceiptManaged: job.seed.parentReceiptManaged,
        turnId: job.turn.id,
        origin,
        prompt: isDisplayablePromptOrigin(origin) ? turnPromptText(job.seed.input, origin) : undefined,
        promptId: job.seed.promptId,
        promptAttachments: turnPromptAttachments(job.seed.input),
      }),
    );
    void this.runTurn(job.turn, job.ready).then(job.result.resolve, job.result.reject);
  }

  private async runTurn(
    turn: Turn,
    ready: ReturnType<typeof createControlledPromise<void>>,
  ): Promise<TurnResult> {
    const startedAt = Date.now();
    this.telemetryContext.set({ turn_id: turn.id });
    const telemetryContext = this.telemetryContext.get();
    const turnTelemetry = this.telemetry.withContext(telemetryContext);
    const { mode, provider_type, protocol } = telemetryContext;
    let thinkingEffort: string | undefined;
    let result: TurnResult | undefined;
    let releaseCapacity: (() => void) | undefined;
    let activityPermit: RequestPermit | undefined;
    let executionStarted = false;
    try {
      turn.signal.throwIfAborted();
      activityPermit = await this.instantiation.invokeFunction((accessor) => acquireAgentActivityPermit(accessor, turn.signal, () =>
        this.finalization?.turn === turn ? 'finalizing' : turn.signal.aborted ? 'cancelling' : executionStarted ? 'running' : 'starting'));
      turn.signal.throwIfAborted();
      executionStarted = true;
      releaseCapacity = this.dispatch.reserveTurnExecution(this.scope.agentId, this.scope.parentAgentId);
      thinkingEffort = this.llmRequester.prepareTurnConfig(turn.id)?.thinkingEffort;
      const started: TurnStartedTelemetryEvent = {
        turn_id: turn.id,
        mode,
        provider_type,
        protocol,
        thinking_effort: thinkingEffort,
      };
      turnTelemetry.track2('turn_started', started);
      result = await this.run({
        turnId: turn.id,
        signal: turn.signal,
        onStarted: () => ready.resolve(),
      });
      return result;
    } catch (error) {
      result = this.resultFromTurnError(turn, error);
      return result;
    } finally {
      if (this.parkedForExit) {
        releaseCapacity?.();
        activityPermit?.release();
        this.releaseActiveTurn(turn, result);
      } else {
        try {
          this.settleTurnReady(ready, result);
          releaseCapacity?.();
          const traceId =
            result?.type === 'completed'
              ? this.lastRequestTraceId
              : this.activeRequestTrace?.traceId;
          if (result !== undefined) {
            const error = result.type === 'failed'
              ? { ...toKimiErrorPayload(result.error), message: toErrorDisplayMessage(result.error) } : undefined;
            const errorMessage = error === undefined ? undefined : extractRedactedErrorSummary(error.message, 240);
            const interruptReason =
              result.type === 'completed' ? undefined : interruptReasonFor(result);
            const durationMs = Date.now() - startedAt;
            this.finalization = { turn, result, event: new TurnEnded({ turnId: turn.id, reason: result.type, error, durationMs, interruptReason }) };
            if (error !== undefined) void this.dispatcher.dispatch(new AgentErrorEvent(error));
            if (interruptReason !== undefined) {
              const interrupted: TurnInterruptedEvent = {
                turn_id: turn.id,
                at_step: result.steps,
                mode,
                interrupt_reason: interruptReason,
                provider_type,
                protocol,
                thinking_effort: thinkingEffort,
                error_type: error?.code,
                error_message: errorMessage,
                trace_id: traceId,
              };
              turnTelemetry.track2('turn_interrupted', interrupted);
            }
          }
          const endedError = this.finalization?.event.error;
          const endedErrorMessage =
            endedError === undefined ? undefined : extractRedactedErrorSummary(endedError.message, 240);
          const ended: TurnEndedTelemetryEvent = {
            turn_id: turn.id,
            reason: result?.type ?? 'failed',
            duration_ms: Date.now() - startedAt,
            mode,
            provider_type,
            protocol,
            thinking_effort: thinkingEffort,
            error_type: endedError?.code,
            error_message: endedErrorMessage,
            trace_id: traceId,
          };
          turnTelemetry.track2('turn_ended', ended);
          await this.persistTurnEnd(turn, result);
        } finally {
          activityPermit?.release();
        }
      }
    }
  }

  private async persistTurnEnd(turn: Turn, result: TurnResult | undefined): Promise<void> {
    if (!(await this.recoverPersistence())) {
      throw new TurnPersistenceError(turn.id, result ?? { type: 'failed', steps: 0, error: this.finalization?.error }, this.finalization?.error);
    }
  }

  async recoverPersistence(options?: { readonly throwOnFailure?: boolean }): Promise<boolean> {
    const finalization = this.finalization;
    if (finalization === undefined) return true;
    try {
      await timeRestorePhase(this.log, { agentId: this.scope.agentId, turnId: finalization.turn.id },
        'turn_end_commit', () => this.dispatcher.dispatchDurably(finalization.event));
      if (this.executionControl.isHeld()) {
        await this.executionControl.invalidate(this.scope.agentId, finalization.turn.id);
      }
    } catch (error) {
      finalization.error = error;
      this.persistenceChanged.fire();
      onUnexpectedError(error);
      this.schedulePersistenceRecovery(finalization);
      const failure = new TurnPersistenceError(finalization.turn.id, finalization.result, error);
      for (let index = this.settleWaiters.length - 1; index >= 0; index--) {
        const waiter = this.settleWaiters[index]!;
        if (waiter.reject !== undefined) {
          this.settleWaiters.splice(index, 1);
          waiter.reject(failure);
        }
      }
      if (options?.throwOnFailure) throw failure;
      return false;
    }
    if (this.finalization !== finalization) return true;
    const contextTokens = this.instantiation.invokeFunction(accessor => accessor.get(IAgentTokenCountingService).statusSize());
    void this.instantiation.invokeFunction(accessor => accessor.get(ISessionMetadata))
      .updateAgent(this.scope.agentId, current => ({ ...current, contextTokens }))
      .catch(error => this.log.warn('Failed to mirror context tokens', { error }));
    clearTimeout(this.persistenceRecoveryTimer);
    this.persistenceRecoveryTimer = undefined;
    this.finalization = undefined;
    if (this.activeTurnJob?.turn === finalization.turn) {
      this.activeRequestTrace = undefined;
      this.lastRequestTraceId = undefined;
    }
    this.quiescenceDepth += 1;
    this.releaseActiveTurn(finalization.turn, finalization.result);
    this.persistenceChanged.fire();
    this.releaseQuiescence();
    return true;
  }

  private schedulePersistenceRecovery(finalization: NonNullable<AgentLoopService['finalization']>): void {
    if (
      this.disposing ||
      this.finalization !== finalization ||
      this.persistenceRecoveryTimer !== undefined ||
      (finalization.error instanceof Error && finalization.error.message === 'Transcript epoch has been sealed')
    ) {
      return;
    }
    const attempt = finalization.recoveryAttempts ?? 0;
    const continuing = isError2(finalization.error) && PERSISTENCE_CONTINUING_RECOVERY_CODES.has(finalization.error.code);
    const delay = PERSISTENCE_RECOVERY_DELAYS_MS[attempt] ?? (continuing ? PERSISTENCE_SLOW_RECOVERY_DELAY_MS : undefined);
    if (delay === undefined) return;
    finalization.recoveryAttempts = attempt + 1;
    this.persistenceRecoveryTimer = setTimeout(() => {
      this.persistenceRecoveryTimer = undefined;
      if (!this.disposing && this.finalization === finalization) void this.recoverPersistence();
    }, delay);
    this.persistenceRecoveryTimer.unref?.();
  }

  private resultFromTurnError(turn: Turn, error: unknown): TurnResult {
    const signal = turn.signal;
    if (!signal?.aborted) return { type: 'failed', error, steps: 0 };
    return { type: 'cancelled', steps: 0, reason: signal.reason ?? error };
  }

  private settleTurnReady(
    ready: ReturnType<typeof createControlledPromise<void>>,
    result: TurnResult | undefined,
  ): void {
    if (result?.type === 'failed') {
      ready.reject(result.error);
    } else if (result?.type === 'cancelled') {
      ready.reject(result.reason instanceof Error ? result.reason : abortError('Turn cancelled'));
    } else {
      ready.reject(new Error2(ErrorCodes.INTERNAL, 'Turn ended before first step'));
    }
  }

  private releaseActiveTurn(turn: Turn, result: TurnResult | undefined): void {
    (turn as MutableTurn).state = result?.type ?? 'failed';
    (turn as MutableTurn).steps = result?.steps ?? 0;
    const job = this.activeTurnJob?.turn === turn ? this.activeTurnJob : undefined;
    if (job === undefined) return;
    const reason = result?.type === 'cancelled' ? result.reason : abortError('Turn ended');
    for (const step of job.steps.values()) {
      if (step.state === 'queued' || step.state === 'running') step.cancel(reason);
    }
    for (let index = this.boundaryRequests.length - 1; index >= 0; index--) {
      if (this.boundaryRequests[index]!.turnId === turn.id) this.boundaryRequests.splice(index, 1)[0]!.result.reject(reason);
    }
    this.releaseSteerPreemptHolds(turn.id);
    this.lastTurnResult = result?.type ?? 'failed';
    job.durableResult.resolve(result ?? { type: 'failed', steps: 0, error: new Error2(ErrorCodes.INTERNAL, 'Turn ended without an execution result') });
    this.activeTurnJob = undefined;
    if (this.executionControl.isHeld() && !this.parkedForExit) this.pauseReady?.resolve(undefined);
    this.maybeSettle();
  }

  registerLoopErrorHandler(
    handler: LoopErrorHandler,
    options: LoopErrorHandlerRegistrationOptions = {},
  ): IDisposable {
    if (options.before !== undefined && options.after !== undefined) {
      throw new BugIndicatingError('Loop error handler registration cannot specify both before and after');
    }
    this.deleteErrorHandler(handler.id);
    const handlers = options.phase === 'fallback' ? this.fallbackErrorHandlers : this.errorHandlers;
    const target = options.before ?? options.after;
    if (target === undefined) {
      handlers.push(handler);
    } else {
      const targetIndex = handlers.findIndex((entry) => entry.id === target);
      if (targetIndex < 0) {
        throw new BugIndicatingError(`Loop error handler target "${target}" is not registered`);
      }
      const insertAt = options.before !== undefined ? targetIndex : targetIndex + 1;
      handlers.splice(insertAt, 0, handler);
    }
    return toDisposable(() => {
      this.deleteErrorHandler(handler.id);
    });
  }

  private deleteErrorHandler(id: string): boolean {
    for (const handlers of [this.errorHandlers, this.fallbackErrorHandlers]) {
      const index = handlers.findIndex((entry) => entry.id === id);
      if (index < 0) continue;
      handlers.splice(index, 1);
      return true;
    }
    return false;
  }

  run(options: LoopRunOptions): Promise<LoopRunResult> {
    if (this.activeTurnJob?.turn.id === options.turnId) return this.runAdmitted(options);
    const admission = this.workAdmission.acquire('loop');
    return this.workAdmission.detach(() => this.runAdmitted(options)).finally(() => admission.dispose());
  }

  private async runAdmitted(options: LoopRunOptions): Promise<LoopRunResult> {
    const runtime = this.createLoopRuntime(options);
    try {
      while (true) {
        try {
          if (runtime.pendingStep !== undefined) {
            const step = runtime.pendingStep;
            options.onStarted?.(step.step);
            let reason: FinishReason;
            try {
              reason = await this.executeStepTools(runtime.turnId, runtime.turnSignal, step.step, step.stepId,
                step.response, step.trace, runtime.job?.steerController.signal, runtime, step);
              this.finishStep(runtime.turnId, runtime.turnSignal, step.step, step.stepId, step.response, reason, () => {});
            } catch (error) {
              if (!this.parkedForExit) this.appendStepEnd({ type: 'step.end', uuid: step.stepId,
                turnId: String(runtime.turnId), step: step.step, finishReason: isAbortError(error) || runtime.turnSignal.aborted ? 'interrupted' : 'error' });
              throw error;
            }
            const stopped = await this.runAfterStep(runtime.turnId, runtime.turnSignal, step.step, step.step === 1,
              step.response.usage, reason, step, hasCompletedModelResponse(step.response, reason), runtime, step.response.message.toolCalls);
            await this.runBoundaryRequests(runtime.turnId, runtime.turnSignal);
            runtime.lastStopReason = reason;
            if (stopped) return { type: 'completed', steps: runtime.steps, truncated: reason === 'truncated' };
          }
          if (runtime.queue.hasPendingRequests()) await this.pauseAtBoundary(runtime);
          const begun = this.beginLoopStep(runtime);
          if ('result' in begun) return begun.result;
          runtime.current = begun.step;
          const result = await this.executeLoopStep(
            runtime.turnId,
            begun.step.signal,
            runtime.turnSignal,
            begun.step.number,
            runtime.job !== undefined && begun.step.number === 1,
            begun.step.uuid,
            options.onStarted,
            runtime.job?.steerController.signal,
            { stepId: begun.step.uuid, logicalStepId: `${runtime.turnId}/${begun.step.batch.driver.id}`, attempt: begun.step.attempt },
            runtime,
            begun.step.batch.driver instanceof ThinkingOnlyContinuationStepRequest,
            begun.step.allowsSilentPostDelivery,
          );
          const completed = this.completeLoopStep(runtime, result);
          if (completed !== undefined) return completed;
        } catch (error) {
          const disposition = await this.handleLoopStepError(runtime, error);
          if (disposition.type === 'return') return disposition.result;
        }
      }
    } finally {
      runtime.queue.abortTurnScoped();
    }
  }

  private createLoopRuntime(options: LoopRunOptions): LoopRuntime {
    const job = this.activeTurnJob?.turn.id === options.turnId ? this.activeTurnJob : undefined;
    return {
      turnId: options.turnId,
      turnSignal: options.signal ?? new AbortController().signal,
      job,
      queue: job?.queue ?? this.standaloneStepQueue,
      steps: job?.restored?.completedSteps ?? 0,
      pendingStep: job?.restored?.pendingStep,
      userDeliveryConfirmed: job?.restored?.userDeliveryConfirmed
        ?? job?.restored?.pendingStep?.userDeliveryConfirmed
        ?? (this.scope.parentAgentId === undefined && isBackgroundWakeupSeed(job?.seed.origin)),
      backgroundWakeupActive: job?.restored?.backgroundWakeupActive
        ?? job?.restored?.pendingStep?.backgroundWakeupActive
        ?? (this.scope.parentAgentId === undefined && isBackgroundWakeupSeed(job?.seed.origin)),
      lastStepBlockedSilentWakeup: false,
      thinkingOnlyContinuations: 0,
      extensionRecoveryStreak: 0,
      extensionBudgetUsed: 0,
      deliveryPhase: job?.restored?.pendingStep === undefined ? 'not_sent' : 'tools_already_executed',
      thinkingOnlySnapshotActive: false,
      attempts: new Map(),
      lastStopReason: undefined,
      current: undefined,
    };
  }

  private beginLoopStep(runtime: LoopRuntime): BeginStepResult {
    runtime.current = undefined;
    runtime.requestFailure = undefined;
    runtime.deliveryPhase = 'not_sent';
    runtime.thinkingOnlySnapshotActive = false;
    runtime.turnSignal.throwIfAborted();
    if (!runtime.queue.hasPendingRequests()) {
      return {
        result: {
          type: 'completed',
          steps: runtime.steps,
          truncated: runtime.lastStopReason === 'truncated',
        },
      };
    }
    const maxSteps = this.config.get<LoopControl>(LOOP_CONTROL_SECTION)?.maxStepsPerTurn;
    if (maxSteps !== undefined && maxSteps > 0 && runtime.steps >= maxSteps) {
      throw createMaxStepsExceededError(maxSteps);
    }
    const batch = runtime.queue.takeNextBatch()!;
    const phase = runtime.completedPhase;
    runtime.completedPhase = undefined;
    const parentId = this.scope.parentAgentId;
    const continuedParentPhase = phase !== undefined && [batch.driver, ...batch.merged].some(request => {
      const origin = request.turnSeed?.origin;
      return request.kind === 'steer' && origin?.kind === 'agent_message' && origin.senderAgentId === parentId;
    }) ? phase : undefined;
    if (runtime.job !== undefined) {
      runtime.job.steerController = new AbortController();
      if (
        this.boundaryRequests.some((request) => request.turnId === runtime.turnId && request.preemptForeground) ||
        (this.steerPreemptHolds.get(runtime.turnId)?.size ?? 0) > 0 ||
        runtime.queue.pendingKinds().includes('steer')
      ) {
        runtime.job.steerController.abort(abortError('New input awaiting a model boundary'));
      }
    }
    const mutableStep = runtime.job?.steps.get(batch.driver.id);
    if (mutableStep !== undefined) {
      mutableStep.state = 'running';
      mutableStep.controller = new AbortController();
      mutableStep.signal = mutableStep.controller.signal;
    }
    const attempt = (runtime.attempts.get(batch.driver.id) ?? 0) + 1;
    runtime.attempts.set(batch.driver.id, attempt);
    const stepNumber = ++runtime.steps;
    const stepUuid = randomUUID();
    const { invalidatesUserDelivery, allowsSilentPostDelivery, hasBackgroundNotification } = this.materializeBatch(batch, {
      turnId: runtime.turnId,
      stepId: stepUuid,
      step: stepNumber,
    });
    if (invalidatesUserDelivery) {
      runtime.userDeliveryConfirmed = false;
      runtime.backgroundWakeupActive = false;
      runtime.lastStepBlockedSilentWakeup = false;
    } else if (hasBackgroundNotification && runtime.userDeliveryConfirmed && this.scope.parentAgentId === undefined) {
      runtime.backgroundWakeupActive = true;
    }
    const step: StepRuntime = {
      attempt,
      number: stepNumber,
      uuid: stepUuid,
      batch,
      mutableStep,
      allowsSilentPostDelivery,
      continuedParentPhase,
      signal: mutableStep?.controller === undefined
        ? runtime.turnSignal
        : AbortSignal.any([runtime.turnSignal, mutableStep.controller.signal]),
    };
    EventEmitter.setMaxListeners(MAX_STEP_SIGNAL_LISTENERS, step.signal);
    return { step };
  }

  private completeLoopStep(
    runtime: LoopRuntime,
    result: StepExecutionResult,
  ): LoopRunResult | undefined {
    const current = runtime.current!;
    if (current.mutableStep !== undefined) {
      current.mutableStep.state = 'completed';
      current.mutableStep.resultControl?.resolve({ type: 'completed' });
    }
    runtime.current = undefined;
    runtime.lastStopReason = result.stopReason;
    if (result.stopReason === 'filtered') {
      throw new Error2(ErrorCodes.PROVIDER_FILTERED, 'Provider safety policy blocked the response.', {
        name: 'ProviderFilteredError',
        details: { finishReason: 'filtered' },
      });
    }
    if (!result.hookStopTurn) {
      if (runtime.job?.seed.parentReceiptManaged === true && result.phaseSummary !== undefined && runtime.queue.pendingKinds().every(kind => kind === 'steer')) {
        runtime.completedPhase = { stepId: current.uuid, summary: result.phaseSummary };
      }
      return undefined;
    }
    return { type: 'completed', steps: runtime.steps, truncated: result.stopReason === 'truncated' };
  }

  private async handleLoopStepError(
    runtime: LoopRuntime,
    error: unknown,
  ): Promise<LoopErrorDisposition> {
    const cancellation = this.handleLoopCancellation(runtime, error);
    if (cancellation !== undefined) return cancellation;
    if (
      readProviderEventErrorCode(error) === THINKING_ONLY_PROVIDER_ERROR_CODE ||
      runtime.thinkingOnlySnapshotActive ||
      runtime.current?.batch.driver instanceof ThinkingOnlyContinuationStepRequest
    ) return this.failLoopStep(runtime, error);
    try {
      const extensionRecovery = await this.tryExtensionRecovery(runtime, error);
      if (extensionRecovery !== undefined) return extensionRecovery;
      if (runtime.deliveryPhase === 'tools_already_executed' || error instanceof TurnPersistenceError) return this.failLoopStep(runtime, error);
      const recovery = await this.tryRecoverLoopError(runtime, error);
      return recovery ?? this.failLoopStep(runtime, error);
    } catch (recoveryError) {
      return this.handleLoopCancellation(runtime, recoveryError) ?? this.failLoopStep(runtime, recoveryError);
    }
  }

  private async tryExtensionRecovery(runtime: LoopRuntime, error: unknown): Promise<LoopErrorDisposition | undefined> {
    const extensions = this.extensions?.current;
    const current = runtime.current;
    if (extensions?.hasRecoveryPolicies !== true || current === undefined) return undefined;
    const phase = error instanceof TurnPersistenceError ? 'persistence_only_failure' : runtime.deliveryPhase;
    const snapshot = this.instantiation.invokeFunction(accessor => {
      const profile = accessor.get(IAgentProfileService);
      const modelAlias = profile.data().modelAlias ?? '';
      const model = profile.getRuntimeModel(modelAlias, profile.getRecipeModelSettings(modelAlias));
      return {
        sessionId: accessor.get(ISessionContext).sessionId, agentId: this.scope.agentId,
        turnId: runtime.turnId, step: current.number,
        logicalStepId: `${runtime.turnId}/${current.batch.driver.id}`, attempt: current.attempt,
        deliveryPhase: phase, errorCode: isError2(error) ? error.code : undefined,
        providerErrorCode: readProviderEventErrorCode(error), statusCode: retryErrorFields(error).statusCode,
        errorMessage: toErrorMessage(error), modelAlias, protocol: model.protocol, providerType: model.providerType,
        recoveryStreakCount: runtime.extensionRecoveryStreak, maxRecoveryBudget: MAX_EXTENSION_RECOVERY_BUDGET,
      };
    });
    const proposal = await extensions.proposeRecovery(Object.freeze(snapshot), current.signal);
    current.signal.throwIfAborted();
    if (proposal.action === 'pass') return undefined;
    if (proposal.action === 'abort_with_diagnostic') return this.failLoopStep(runtime,
      new Error2(ErrorCodes.PROVIDER_API_ERROR, proposal.userFacingMessage, { cause: error }));
    if (phase === 'persistence_only_failure') return this.failLoopStep(runtime, error);
    if (runtime.extensionBudgetUsed >= MAX_EXTENSION_RECOVERY_BUDGET) return this.failLoopStep(runtime,
      new Error2(ErrorCodes.PROVIDER_API_ERROR, 'Extension recovery budget exhausted.', { cause: error }));
    runtime.extensionBudgetUsed += 1;
    runtime.extensionRecoveryStreak += 1;
    if (proposal.action === 'retry_same_step') {
      if (phase !== 'not_sent') return this.failLoopStep(runtime, error);
      if (proposal.fallbackModelAlias !== undefined || proposal.rotateCredentialAccountRef !== undefined) {
        this.log.warn('Rejected extension recovery binding change', { action: proposal.action, phase });
        return this.failLoopStep(runtime, error);
      }
      await sleepForRetry(proposal.delayMs, current.signal);
      runtime.recoveryThinking = proposal.thinkingEffortOverride;
      runtime.queue.enqueue(current.batch.driver, 'head');
    } else if (proposal.action === 'compact_and_retry') {
      const compaction = this.instantiation.invokeFunction(accessor => accessor.get(IAgentFullCompactionService));
      if (!compaction.begin({ source: 'auto', instruction: proposal.instruction }) && compaction.compacting === null) return this.failLoopStep(runtime, error);
      await abortable(compaction.compacting!.promise, current.signal);
      if (phase === 'not_sent') runtime.queue.enqueue(current.batch.driver, 'head');
      else {
        this.appendExtensionReminder('Continue from the preserved work after compaction. Do not repeat completed tool effects.', 'extension_recovery');
        runtime.pendingStep = undefined;
        runtime.queue.enqueue(new ContinuationStepRequest({ admission: 'activeTurnOnly' }), 'head');
      }
    } else {
      await sleepForRetry(proposal.delayMs ?? 0, current.signal);
      this.appendExtensionReminder(proposal.reminderText, proposal.variant);
      runtime.pendingStep = undefined;
      runtime.queue.enqueue(new ContinuationStepRequest({ admission: 'activeTurnOnly' }), 'head');
    }
    runtime.current = undefined;
    return { type: 'continue' };
  }

  private appendExtensionReminder(text: string, variant: string): void {
    this.instantiation.invokeFunction(accessor => accessor.get(IAgentSystemReminderService)
      .appendSystemReminder(text, { kind: 'injection', variant }));
  }

  private loopExtensionSnapshot(runtime: LoopRuntime, step: number, firstStepOfTurn: boolean): LoopBoundarySnapshot {
    return this.instantiation.invokeFunction(accessor => {
      const profile = accessor.get(IAgentProfileService).data();
      return {
        sessionId: accessor.get(ISessionContext).sessionId, agentId: this.scope.agentId,
        turnId: runtime.turnId, step, firstStepOfTurn, modelAlias: profile.modelAlias ?? '',
        thinkingEffort: profile.thinkingLevel, continuationStreakCount: runtime.extensionBudgetUsed,
      };
    });
  }

  private thinkingOnlyContinuationEnabled(): boolean {
    return this.config.get<LoopControl>(LOOP_CONTROL_SECTION)?.thinkingOnlyContinuation !== false;
  }

  private zeroOutputContinuationEnabled(): boolean {
    return this.config.get<LoopControl>(LOOP_CONTROL_SECTION)?.zeroOutputContinuation === true;
  }

  private skipUnstartedToolsOnInputEnabled(): boolean {
    return this.config.get<LoopControl>(LOOP_CONTROL_SECTION)?.skipUnstartedToolsOnInput === true;
  }

  private handleLoopCancellation(
    runtime: LoopRuntime,
    error: unknown,
  ): LoopErrorDisposition | undefined {
    const step = runtime.current?.mutableStep;
    if (!isAbortError(error) && !runtime.turnSignal.aborted && step?.signal.aborted !== true) return undefined;
    const reason = runtime.turnSignal.reason ?? step?.signal.reason ?? error;
    this.emitStepInterrupted(
      runtime.turnId,
      runtime.current?.number,
      runtime.current?.uuid,
      'aborted',
      isUserCancellation(reason) ? undefined : toErrorMessage(reason),
    );
    if (!runtime.turnSignal.aborted && step?.state === 'cancelled') {
      runtime.current = undefined;
      return { type: 'continue' };
    }
    return { type: 'return', result: { type: 'cancelled', reason, steps: runtime.steps } };
  }

  private async tryRecoverLoopError(
    runtime: LoopRuntime,
    error: unknown,
  ): Promise<LoopErrorDisposition | undefined> {
    const current = runtime.current;
    const context: LoopErrorContext = {
      currentStep: current?.mutableStep,
      turnId: runtime.turnId,
      step: current?.number,
      stepId: current?.uuid,
      signal: runtime.turnSignal,
      error,
      requestFailed: runtime.requestFailure !== undefined && runtime.requestFailure.error === error,
      failedDriver: current?.batch.driver,
      retry: (request, options) => {
        if (runtime.job !== undefined) return this.enqueueStep(runtime.job, request, options);
        runtime.queue.enqueue(request, options?.at ?? 'tail');
        return current?.mutableStep ?? {
          id: request.id,
          turnId: runtime.turnId,
          state: 'queued',
          signal: runtime.turnSignal,
          result: Promise.resolve({ type: 'completed' }),
          cancel: () => request.abort(),
        };
      },
    };
    const primary = this.errorHandlers.find((entry) => entry.match(context));
    const handlers = primary === undefined ? this.fallbackErrorHandlers : [primary, ...this.fallbackErrorHandlers];
    for (const handler of handlers) {
      /* oxlint-disable-next-line unicorn/prefer-regexp-test -- LoopErrorHandler.match is a domain predicate, not String.prototype.match. */
      if (handler !== primary && !handler.match(context)) continue;
      try {
        if (await handler.handle(context)) {
          runtime.current = undefined;
          return { type: 'continue' };
        }
      } catch (handlerError) {
        return this.handleLoopCancellation(runtime, handlerError) ?? this.failLoopStep(runtime, handlerError);
      }
    }
    return undefined;
  }

  private failLoopStep(runtime: LoopRuntime, error: unknown): LoopErrorDisposition {
    const reason: LoopInterruptReason = isMaxStepsExceededError(error) ? 'max_steps' : 'error';
    const interruptedError =
      isError2(error) && error.code === ErrorCodes.INTERNAL && error.cause !== undefined ? error.cause : error;
    this.emitStepInterrupted(
      runtime.turnId,
      runtime.current?.number,
      runtime.current?.uuid,
      reason,
      toErrorMessage(interruptedError),
    );
    return { type: 'return', result: { type: 'failed', error, steps: runtime.steps } };
  }

  private materializeBatch(
    batch: StepRequestBatch,
    anchor: MaterializeAnchor,
  ): { readonly invalidatesUserDelivery: boolean; readonly allowsSilentPostDelivery: boolean; readonly hasBackgroundNotification: boolean } {
    const evaluation = evaluateStepBatchDelivery(batch);
    const delivery = {};
    this.materializeRequest(batch.driver, delivery, anchor);
    for (const request of batch.merged) {
      this.materializeRequest(request, delivery, anchor);
    }
    return evaluation;
  }

  private materializeRequest(
    request: StepRequest,
    delivery: object,
    anchor: MaterializeAnchor,
  ): void {
    if (request.state !== 'pending') return;
    request.onWillMaterialize();
    const messages = request.resolveContextMessages(delivery);
    for (const message of messages) {
      if (!isDeliveryVisibleMessage(message)) {
        this.context.append(message);
        continue;
      }
      const messageId = message.id ?? newMessageId();
      this.context.appendManaged(
        message.id === messageId ? message : { ...message, id: messageId },
        {
          deliveryId: newDeliveryId(),
          messageId,
          turnId: anchor.turnId,
          stepId: anchor.stepId,
          step: anchor.step,
          deliveredAt: new Date().toISOString(),
          origin: request.deliveryOrigin ?? deliveryOriginOf(message.origin),
        },
      );
    }
    request.markMaterialized();
  }

  private async executeLoopStep(
    turnId: number,
    signal: AbortSignal,
    turnSignal: AbortSignal,
    currentStep: number,
    firstStepOfTurn: boolean,
    stepUuid: string,
    onStarted: ((step: number) => void) | undefined,
    steerSignal: AbortSignal | undefined,
    stepIdentity: Pick<BeforeStepContext, 'stepId' | 'logicalStepId' | 'attempt'>,
    continuationBudget: LoopRuntime,
    thinkingOnlyFollowup: boolean,
    plainToolContinuation: boolean,
  ): Promise<StepExecutionResult> {
    this.activeRequestTrace = undefined;
    let thinkingEffort = continuationBudget.recoveryThinking;
    continuationBudget.recoveryThinking = undefined;
    const extensions = this.extensions?.current;
    if (extensions?.hasLoopPolicies === true) {
      const proposal = await extensions.proposePreStep(this.loopExtensionSnapshot(continuationBudget, currentStep, firstStepOfTurn), signal);
      signal.throwIfAborted();
      if (proposal.action === 'request_turn_stop') return { stopReason: 'completed', hookStopTurn: true };
      if (proposal.action === 'override_step_thinking') thinkingEffort = proposal.thinkingEffort;
      await this.pauseAtBoundary(continuationBudget);
    }
    this.llmRequester.prepareStepToolPolicy?.();
    await timeRestorePhase(this.log, { agentId: this.scope.agentId, turnId, step: currentStep, firstStepOfTurn },
      'turn_context_ready', () => this.hooks.onWillBeginStep.run({ turnId, step: currentStep, firstStepOfTurn, signal, ...stepIdentity,
        continuedParentPhase: continuationBudget.current?.continuedParentPhase }));
    const markStepStarted = this.beginStep(turnId, signal, currentStep, stepUuid, onStarted);
    let stepEndAppended = false;
    try {
      const streamParts = this.createStreamPartHandler(
        turnId,
        currentStep,
        stepUuid,
        markStepStarted,
        signal,
      );
      const snapshot = sealedGoogleRequestSnapshot(this.context.get());
      const request = this.llmRequester.start(
        {
          retry: thinkingOnlyFollowup ? 'never' : undefined,
          retryYieldSignal: steerSignal,
          thinkingEffort,
          responseFormat: continuationBudget.job?.seed.responseFormat,
          source: { type: 'turn', turnId, step: currentStep, origin: continuationBudget.job?.seed.origin },
          onRequestAttempt: () => { continuationBudget.deliveryPhase = 'sent_outcome_unknown'; },
          onAttemptRetry: (mode) => {
            streamParts.retryAttempt(mode);
          },
        },
        streamParts.handle,
        signal,
      );
      this.activeRequestTrace = request.trace;
      let response: AgentLLMRequestFinish;
      try {
        response = await request.result;
        signal.throwIfAborted();
      } catch (error) {
        if (isLLMRetryYieldedError(error) && !signal.aborted && !turnSignal.aborted) {
          markStepStarted();
          this.appendStepEnd({
            type: 'step.end',
            uuid: stepUuid,
            turnId: String(turnId),
            step: currentStep,
            finishReason: 'other',
          });
          stepEndAppended = true;
          await this.runBoundaryRequests(turnId, signal);
          if (!continuationBudget.queue.hasPendingRequests()) {
            this.enqueue(new ContinuationStepRequest({ admission: 'activeTurnOnly' }));
          }
          return { stopReason: 'other', hookStopTurn: false };
        }
        continuationBudget.requestFailure = { error };
        const retained = this.appendInterruptedStreamContent(turnId, currentStep, stepUuid, streamParts);
        if (retained.hasOutput) {
          noteExecutedRequestDelivery(error);
          continuationBudget.deliveryPhase = 'partial_output_unclosed';
        }
        const facts = readGenerateFailureFacts(error);
        const canSilentlyEndTurn = continuationBudget.userDeliveryConfirmed ||
          (continuationBudget.backgroundWakeupActive && (!continuationBudget.lastStepBlockedSilentWakeup || thinkingOnlyFollowup));
        if (
          !signal.aborted &&
          !turnSignal.aborted &&
          !isAbortError(error) &&
          this.scope.parentAgentId === undefined &&
          plainToolContinuation &&
          canSilentlyEndTurn &&
          retained.thinkingOnly &&
          isSilentPostDeliveryTurnEnd(error)
        ) {
          const usage = readGenerateFailureUsage(error);
          markStepStarted();
          this.appendStepEnd({
            type: 'step.end',
            uuid: stepUuid,
            turnId: String(turnId),
            step: currentStep,
            finishReason: 'end_turn',
            usage,
            providerFinishReason: 'completed',
          });
          stepEndAppended = true;
          this.emitStepCompleted(turnId, currentStep, stepUuid, usage ?? emptyUsage(), 'end_turn');
          const hookStopTurn = await this.runAfterStep(
            turnId,
            signal,
            currentStep,
            firstStepOfTurn,
            usage ?? emptyUsage(),
            'completed',
            stepIdentity,
            false,
            continuationBudget,
          );
          await this.runBoundaryRequests(turnId, signal);
          return { stopReason: 'completed', hookStopTurn };
        }
        if (
          !signal.aborted &&
          !turnSignal.aborted &&
          !isAbortError(error) &&
          readProviderEventErrorCode(error) === THINKING_ONLY_PROVIDER_ERROR_CODE &&
          facts !== undefined &&
          facts.message.partial !== true &&
          retained.thinkingOnly &&
          retained.hasRealThinking &&
          this.thinkingOnlyContinuationEnabled() &&
          continuationBudget.thinkingOnlyContinuations < 1
        ) {
          const usage = facts.usage ?? undefined;
          this.appendStepEnd({
            type: 'step.end',
            uuid: stepUuid,
            turnId: String(turnId),
            step: currentStep,
            finishReason: 'other',
            usage,
          });
          stepEndAppended = true;
          continuationBudget.thinkingOnlyContinuations += 1;
          this.enqueue(new ThinkingOnlyContinuationStepRequest());
          await this.runBoundaryRequests(turnId, signal);
          return { stopReason: 'other', hookStopTurn: false };
        }
        throw error;
      }
      continuationBudget.deliveryPhase = 'partial_output_unclosed';
      continuationBudget.extensionRecoveryStreak = 0;
      this.lastRequestTraceId = request.trace.traceId;
      const canSilentlyEndTurn = continuationBudget.userDeliveryConfirmed ||
        (continuationBudget.backgroundWakeupActive && (!continuationBudget.lastStepBlockedSilentWakeup || thinkingOnlyFollowup));
      const silentPostDeliveryTurnEnd = this.scope.parentAgentId === undefined &&
        plainToolContinuation &&
        canSilentlyEndTurn &&
        response.completionAuthority === 'normal' &&
        response.providerFinishReason === 'completed' && response.message.partial !== true &&
        response.rawFinishReason !== 'CONTINUATION' && !hasAnswerOrToolCall(response);
      const googleThinkSnapshot = !silentPostDeliveryTurnEnd &&
        isThinkOnlyCompletion(response) && this.llmRequester.supportsAssistantPrefill?.() === false;
      if (googleThinkSnapshot && continuationBudget.thinkingOnlyContinuations >= 1) {
        response = this.appendResponseContent(turnId, currentStep, stepUuid, response, streamParts);
        this.sealGoogleProtocolStep(turnId, currentStep, stepUuid, response, markStepStarted);
        stepEndAppended = true;
        throw googleThinkSnapshotExhausted(response);
      }
      if (googleThinkSnapshot) {
        continuationBudget.thinkingOnlyContinuations += 1;
        await this.dispatcher.dispatch(new TurnStepRetrying({
          turnId,
          step: currentStep,
          stepId: stepUuid,
          failedAttempt: 1,
          nextAttempt: 2,
          maxAttempts: 2,
          delayMs: 0,
          errorName: 'GeminiThinkOnlyStop',
          errorMessage:
            'Gemini finished with STOP and only thinking. This response did not expose a usable continuationToken for another provider hop. Retrying the original request snapshot once.',
        }));
        continuationBudget.thinkingOnlySnapshotActive = true;
        streamParts.retryAttempt('retain');
        const retryTask = this.llmRequester.start(
          {
            messages: snapshot,
            retry: 'never',
            source: { type: 'turn', turnId, step: currentStep, origin: continuationBudget.job?.seed.origin },
            onAttemptRetry: (mode) => {
              streamParts.retryAttempt(mode);
            },
          },
          streamParts.handle,
          signal,
        );
        this.activeRequestTrace = retryTask.trace;
        let retry: AgentLLMRequestFinish;
        try {
          retry = await retryTask.result;
          signal.throwIfAborted();
        } catch (error) {
          this.appendInterruptedStreamContent(turnId, currentStep, stepUuid, streamParts);
          this.sealGoogleProtocolStep(turnId, currentStep, stepUuid, response, markStepStarted);
          stepEndAppended = true;
          throw error;
        }
        this.lastRequestTraceId = retryTask.trace.traceId;
        retry = this.appendResponseContent(turnId, currentStep, stepUuid, retry, streamParts);
        response = { ...retry, usage: addUsage(response.usage, retry.usage) };
        if (response.rawFinishReason === 'CONTINUATION' || !hasAnswerOrToolCall(response)) {
          this.sealGoogleProtocolStep(turnId, currentStep, stepUuid, response, markStepStarted);
          stepEndAppended = true;
          throw response.rawFinishReason === 'CONTINUATION'
            ? googleContinuationUnsupported(response)
            : googleThinkSnapshotExhausted(response);
        }
      } else {
        response = this.appendResponseContent(turnId, currentStep, stepUuid, response, streamParts);
      }
      if (response.rawFinishReason === 'CONTINUATION') {
        this.sealGoogleProtocolStep(turnId, currentStep, stepUuid, response, markStepStarted);
        stepEndAppended = true;
        throw googleContinuationUnsupported(response);
      }
      if (
        this.scope.parentAgentId !== undefined &&
        response.providerFinishReason === 'completed' &&
        response.message.content.length === 0 &&
        response.message.toolCalls.length === 0 &&
        !hasNativeArtifacts(response) &&
        !(this.zeroOutputContinuationEnabled() && isZeroOutputCompletion(response))
      ) {
        markStepStarted();
        this.appendStepEnd({
          type: 'step.end',
          uuid: stepUuid,
          turnId: String(turnId),
          step: currentStep,
          finishReason: 'error',
          usage: response.usage,
          messageId: response.providerMessageId,
          providerFinishReason: response.providerFinishReason,
          rawFinishReason: response.rawFinishReason,
        });
        stepEndAppended = true;
        const details = {
          turnId,
          step: currentStep,
          messageId: response.providerMessageId,
          providerFinishReason: response.providerFinishReason,
          rawFinishReason: response.rawFinishReason,
        };
        throw new Error2(ErrorCodes.LOOP_EMPTY_COMPLETION,
          'The subagent provider completed without content or tool calls; no task receipt was produced. Inspect preserved work before resuming with a new prompt ID.',
          { details: this.isPrivateSession() ? details : { ...details, usage: response.usage } });
      }
      const finishReason = await this.executeStepTools(
        turnId,
        signal,
        currentStep,
        stepUuid,
        response,
        request.trace,
        steerSignal,
        continuationBudget,
        stepIdentity,
      );
      this.finishStep(turnId, signal, currentStep, stepUuid, response, finishReason, markStepStarted);
      stepEndAppended = true;
      if (!silentPostDeliveryTurnEnd && thinkingOnlyFollowup && !hasAnswerOrToolCall(response)) {
        throw thinkingOnlyContinuationExhausted(response);
      }
      const hookStopTurn = await this.runAfterStep(
        turnId,
        signal,
        currentStep,
        firstStepOfTurn,
        response.usage,
        finishReason,
        stepIdentity,
        hasCompletedModelResponse(response, finishReason),
        continuationBudget,
        response.message.toolCalls,
      );
      if (!silentPostDeliveryTurnEnd && !hookStopTurn && isThinkOnlyCompletion(response)) {
        if (this.llmRequester.supportsAssistantPrefill?.() === false) {
          throw googleThinkSnapshotExhausted(response);
        }
        if (this.thinkingOnlyContinuationEnabled()) {
          if (continuationBudget.thinkingOnlyContinuations >= 1) throw thinkingOnlyContinuationExhausted(response);
          continuationBudget.thinkingOnlyContinuations += 1;
          this.enqueue(new ThinkingOnlyContinuationStepRequest());
        }
      }
      if (
        !silentPostDeliveryTurnEnd &&
        !hookStopTurn &&
        continuationBudget.thinkingOnlyContinuations < 1 &&
        this.zeroOutputContinuationEnabled() &&
        isZeroOutputCompletion(response)
      ) {
        continuationBudget.thinkingOnlyContinuations += 1;
        this.enqueue(new ThinkingOnlyContinuationStepRequest());
      }
      await this.runBoundaryRequests(turnId, signal);
      const phaseSummary = finishReason === 'completed' && response.message.toolCalls.length === 0 && response.message.partial !== true
        ? response.message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('') : '';
      return { stopReason: finishReason, hookStopTurn, phaseSummary: phaseSummary.trim() ? phaseSummary : undefined };
    } catch (error) {
      if (!stepEndAppended && !this.parkedForExit) {
        this.appendStepEnd({
          type: 'step.end',
          uuid: stepUuid,
          turnId: String(turnId),
          step: currentStep,
          finishReason:
            isAbortError(error) || signal.aborted || turnSignal.aborted ? 'interrupted' : 'error',
        });
      }
      throw error;
    }
  }

  private beginStep(
    turnId: number,
    signal: AbortSignal,
    currentStep: number,
    stepUuid: string,
    onStarted: ((step: number) => void) | undefined,
  ): () => void {
    signal.throwIfAborted();
    void this.dispatcher.dispatch(new TurnStepStarted({ turnId, step: currentStep, stepId: stepUuid }));
    this.context.appendLoopEvent({
      type: 'step.begin',
      uuid: stepUuid,
      turnId: String(turnId),
      step: currentStep,
    });
    let stepStarted = false;
    return () => {
      if (stepStarted) return;
      stepStarted = true;
      onStarted?.(currentStep);
    };
  }

  private appendResponseContent(
    turnId: number,
    currentStep: number,
    stepUuid: string,
    response: AgentLLMRequestFinish,
    streamParts: StreamPartCollector,
  ): AgentLLMRequestFinish {
    const entries = streamParts.resolveContent(response.message.content);
    for (const entry of entries) {
      this.context.appendLoopEvent({
        type: 'content.part',
        uuid: entry.id,
        turnId: String(turnId),
        step: currentStep,
        stepUuid,
        part: entry.part,
        responseInstanceId: entry.responseInstanceId,
      });
    }
    return { ...response, message: { ...response.message, content: entries.map(entry => entry.part) } };
  }

  private appendInterruptedStreamContent(
    turnId: number,
    currentStep: number,
    stepUuid: string,
    streamParts: StreamPartCollector,
  ): InterruptedThinkingOnly {
    const hasToolCallOutput = streamParts.hasToolCallOutput();
    const entries = streamParts.drainInterruptedContent();
    for (const entry of entries) {
      this.context.appendLoopEvent({
        type: 'content.part',
        uuid: entry.id,
        turnId: String(turnId),
        step: currentStep,
        stepUuid,
        part: entry.part,
        responseInstanceId: entry.responseInstanceId,
      });
    }
    return interruptedThinkingOnly(entries, hasToolCallOutput);
  }

  private async executeStepTools(
    turnId: number,
    signal: AbortSignal,
    currentStep: number,
    stepUuid: string,
    response: AgentLLMRequestFinish,
    trace: LLMRequestTrace,
    steerSignal: AbortSignal | undefined,
    runtime: LoopRuntime,
    stepIdentity: Pick<BeforeStepContext, 'logicalStepId' | 'attempt'>,
  ): Promise<FinishReason> {
    const finishReason = response.providerFinishReason ?? 'completed';
    if (response.message.toolCalls.length === 0) {
      runtime.lastStepBlockedSilentWakeup = false;
      return finishReason === 'tool_calls' ? 'other' : finishReason;
    }
    let pending: readonly ExecutionPendingTool[] = runtime.pendingStep?.tools ?? response.message.toolCalls.map(call => ({ call }));
    let sendMessageStopRequested = runtime.pendingStep?.stopTurn ?? false;
    let forcedStopTurn = runtime.pendingStep?.forcedStopTurn ?? false;
    let sendMessageCompletionBlocked = runtime.pendingStep?.sendMessageCompletionBlocked ?? false;
    let anySendMessageUnconfirmed = runtime.pendingStep?.anySendMessageUnconfirmed ?? false;
    let anyToolError = runtime.pendingStep?.anyToolError ?? false;
    const systemReminders: Array<{ readonly text: string; readonly variant: string }> = [];
    while (pending.length > 0) {
      runtime.pendingStep = {
        step: currentStep,
        stepId: stepUuid,
        ...stepIdentity,
        response,
        trace,
        tools: pending,
        stopTurn: sendMessageStopRequested,
        forcedStopTurn,
        sendMessageCompletionBlocked,
        anySendMessageUnconfirmed,
        anyToolError,
        userDeliveryConfirmed: runtime.userDeliveryConfirmed,
        backgroundWakeupActive: runtime.backgroundWakeupActive,
      };
      try { await this.pauseAtBoundary(runtime); }
      finally { runtime.pendingStep = undefined; }
      signal.throwIfAborted();
      const suspended: ExecutionPendingTool[] = [];
      const batches: Array<{ kind: 'execute'; tools: ExecutionPendingTool[] } |
        { kind: 'withhold'; call: ToolCall; args: unknown; output: string }> = [];
      const uuids = new Map(pending.flatMap(tool => tool.callUuid === undefined ? [] : [[tool.call.id, tool.callUuid] as const]));
      for (const tool of pending) {
        const { call } = tool;
        if (tool.wait === undefined && isTruncatingProviderFinishReason(response.providerFinishReason)) {
          const parsed = parseToolCallArguments(call.arguments);
          if (parsed.parseFailed || parsed.repaired === true) {
            batches.push({ kind: 'withhold', call, args: parsed.data,
              output: parsed.truncation === undefined ? UNEXECUTED_TOOL_CALL_OUTPUT
                : formatToolArgsTruncationRejection(call.name, call.arguments, parsed.truncation, true) });
            continue;
          }
        }
        const last = batches.at(-1);
        if (last?.kind === 'execute') last.tools.push(tool);
        else batches.push({ kind: 'execute', tools: [tool] });
      }
      let processed = 0;
      for (const batch of batches) {
        if (processed > 0 && (suspended.length > 0 || this.executionControl.isHeld())) break;
        processed += batch.kind === 'withhold' ? 1 : batch.tools.length;
        if (batch.kind === 'withhold') {
          const callUuid = randomUUID();
          this.context.appendLoopEvent({ type: 'tool.call', uuid: callUuid, turnId: String(turnId), step: currentStep, stepUuid,
            toolCallId: batch.call.id, name: batch.call.name, args: batch.args,
            ...wireToolCallRecordFields(batch.call, batch.call.name, batch.args),
            extras: batch.call.extras });
          this.context.appendLoopEvent({ type: 'tool.result', parentUuid: callUuid, toolCallId: batch.call.id,
            result: { isError: true, output: batch.output } });
          if (batch.call.name === 'SendMessage') {
            anySendMessageUnconfirmed = true;
            sendMessageStopRequested = false;
          }
          sendMessageCompletionBlocked = true;
          anyToolError = true;
          continue;
        }
        for await (const toolResult of this.toolExecutor.execute(batch.tools.map(tool => tool.call), {
          signal, taskOwnerSignal: runtime.turnSignal, executionPauseSignal: this.executionControl.pauseSignal(),
          executionWaits: Object.fromEntries(batch.tools.flatMap(tool => tool.wait === undefined ? [] : [[tool.call.id, tool.wait]])),
          steerSignal, skipUnstartedToolsOnInput: this.skipUnstartedToolsOnInputEnabled(), turnId, step: currentStep, stepToolCalls: response.message.toolCalls, trace,
          onToolBodyStart: () => { runtime.deliveryPhase = 'tools_already_executed'; },
          onToolCall: ({ toolCallId, name, args }) => {
            const callUuid = randomUUID();
            uuids.set(toolCallId, callUuid);
            const sourceCall = response.message.toolCalls.find(call => call.id === toolCallId);
            this.context.appendLoopEvent({ type: 'tool.call', uuid: callUuid, turnId: String(turnId), step: currentStep,
              stepUuid, toolCallId, name, args,
              ...wireToolCallRecordFields(sourceCall, name, args),
              extras: sourceCall?.extras });
          },
        })) {
          const { result, toolCallId } = toolResult;
          if (toolResult.systemReminders !== undefined) systemReminders.push(...toolResult.systemReminders);
          if (result.isError !== true && result.executionWait !== undefined) {
            suspended.push({ call: batch.tools.find(tool => tool.call.id === toolCallId)!.call,
              callUuid: uuids.get(toolCallId), wait: result.executionWait });
            continue;
          }
          let toolOutput = result.output;
          let toolIsError = result.isError;
          if (Array.isArray(toolOutput) && this.blobServiceRef?.current !== undefined) {
            try {
              toolOutput = [...(await this.blobServiceRef.current.offloadParts(toolOutput))];
            } catch (error) {
              if (isError2(error) && error.code === StorageErrors.codes.STORAGE_DISK_FULL) {
                toolOutput = `Failed to persist large tool media output: ${error.message}`;
                toolIsError = true;
              } else {
                throw error;
              }
            }
          }
          this.context.appendLoopEvent({ type: 'tool.result', parentUuid: uuids.get(toolCallId), toolCallId,
            result: { output: toolOutput, isError: toolIsError, note: result.note, runtimeId: result.runtimeId, memoryReceipt: result.memoryReceipt,
              fileRead: result.fileRead === undefined ? undefined : { ...result.fileRead, truncated: result.truncated === true || result.fileRead.truncated } } });
          await this.hooks.onDidAppendToolResult.run({ toolCallId, isError: toolIsError });
          if (toolIsError === true) anyToolError = true;
          if (toolResult.toolName === 'SendMessage') {
            if (result.isError === true || result.userDeliveryConfirmed !== true) {
              anySendMessageUnconfirmed = true;
              sendMessageCompletionBlocked = true;
              sendMessageStopRequested = false;
            } else if (!anySendMessageUnconfirmed) {
              runtime.userDeliveryConfirmed = true;
              if (result.stopTurn === true) sendMessageStopRequested = true;
            }
          } else {
            if (result.isError === true || result.allowsTurnEndWithSendMessage !== true) sendMessageCompletionBlocked = true;
            if (result.stopTurn === true) forcedStopTurn = true;
          }
        }
      }
      pending = [...suspended, ...pending.slice(processed)];
    }
    signal.throwIfAborted();
    for (const reminder of systemReminders) this.appendExtensionReminder(reminder.text, reminder.variant);
    runtime.lastStepBlockedSilentWakeup = anySendMessageUnconfirmed || anyToolError;
    if (anySendMessageUnconfirmed || (sendMessageCompletionBlocked && (!sendMessageStopRequested || anyToolError))) {
      runtime.userDeliveryConfirmed = false;
    }
    return (sendMessageStopRequested && !sendMessageCompletionBlocked && !anySendMessageUnconfirmed) || forcedStopTurn
      ? 'completed'
      : 'tool_calls';
  }

  private isPrivateSession(): boolean {
    return this.instantiation.invokeFunction(accessor => accessor.get(ISessionContext).isPrivate?.() === true);
  }

  private appendStepEnd(event: Extract<LoopRecordedEvent, { type: 'step.end' }>): void {
    if (!this.isPrivateSession()) {
      this.context.appendLoopEvent(event);
      return;
    }
    this.context.appendLoopEvent({
      type: 'step.end',
      uuid: event.uuid,
      turnId: event.turnId,
      step: event.step,
      finishReason: event.finishReason,
      messageId: event.messageId,
      providerFinishReason: event.providerFinishReason,
      rawFinishReason: event.rawFinishReason,
      responsesHostedSearch: event.responsesHostedSearch,
      responsesNativeOutput: event.responsesNativeOutput,
      native: event.native,
      serverToolUsage: event.serverToolUsage,
    });
  }

  private sealGoogleProtocolStep(
    turnId: number,
    currentStep: number,
    stepUuid: string,
    response: AgentLLMRequestFinish,
    markStepStarted: () => void,
  ): void {
    markStepStarted();
    const timing = response.timing;
    this.appendStepEnd({
      type: 'step.end',
      uuid: stepUuid,
      turnId: String(turnId),
      step: currentStep,
      finishReason: 'other',
      usage: response.usage,
      llmFirstTokenLatencyMs: timing?.firstTokenLatencyMs,
      llmStreamDurationMs: timing?.streamDurationMs,
      llmRequestBuildMs: timing?.requestBuildMs,
      llmServerFirstTokenMs: timing?.serverFirstTokenMs,
      llmServerDecodeMs: timing?.serverDecodeMs,
      llmClientConsumeMs: timing?.clientConsumeMs,
      messageId: response.providerMessageId,
      providerFinishReason: response.providerFinishReason,
      rawFinishReason: response.rawFinishReason,
    });
  }

  private finishStep(
    turnId: number,
    signal: AbortSignal,
    currentStep: number,
    stepUuid: string,
    response: AgentLLMRequestFinish,
    finishReason: FinishReason,
    markStepStarted: () => void,
  ): void {
    signal.throwIfAborted();
    markStepStarted();
    const timing = response.timing;
    const stepFinishReason = normalizeFinishReason(finishReason);
    this.appendStepEnd({
      type: 'step.end',
      uuid: stepUuid,
      turnId: String(turnId),
      step: currentStep,
      finishReason: stepFinishReason,
      usage: response.usage,
      llmFirstTokenLatencyMs: timing?.firstTokenLatencyMs,
      llmStreamDurationMs: timing?.streamDurationMs,
      llmRequestBuildMs: timing?.requestBuildMs,
      llmServerFirstTokenMs: timing?.serverFirstTokenMs,
      llmServerDecodeMs: timing?.serverDecodeMs,
      llmClientConsumeMs: timing?.clientConsumeMs,
      messageId: response.providerMessageId,
      providerFinishReason: response.providerFinishReason,
      rawFinishReason: response.rawFinishReason,
      responsesHostedSearch: response.message.responsesHostedSearch,
      responsesNativeOutput: response.message.responsesNativeOutput,
      native: response.message.native,
      serverToolUsage: response.serverToolUsage,
    });
    this.emitStepCompleted(
      turnId,
      currentStep,
      stepUuid,
      response.usage,
      stepFinishReason,
      response,
    );
  }

  private async runAfterStep(
    turnId: number,
    signal: AbortSignal,
    currentStep: number,
    firstStepOfTurn: boolean,
    usage: TokenUsage,
    finishReason: FinishReason,
    stepIdentity: Pick<BeforeStepContext, 'stepId' | 'logicalStepId' | 'attempt'>,
    modelResponseCompleted?: boolean,
    runtime?: LoopRuntime,
    toolCalls?: readonly ToolCall[],
  ): Promise<boolean> {
    if (modelResponseCompleted && runtime !== undefined) runtime.thinkingOnlyContinuations = 0;
    const context: AfterStepContext = {
      ...stepIdentity,
      turnId,
      step: currentStep,
      firstStepOfTurn,
      signal,
      usage,
      finishReason,
      modelResponseCompleted,
      toolCalls,
      stopTurn: false,
    };
    try {
      await this.hooks.onDidFinishStep.run(context);
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw error;
    }
    signal.throwIfAborted();
    const extensions = this.extensions?.current;
    if (runtime === undefined || extensions?.hasLoopPolicies !== true || finishReason === 'filtered') return context.stopTurn;
    const proposal = await extensions.proposePostStep({
      ...this.loopExtensionSnapshot(runtime, currentStep, firstStepOfTurn),
      finishReason, usage: Object.freeze({ ...usage }), stopTurnRequested: context.stopTurn,
    }, signal);
    signal.throwIfAborted();
    if (proposal.action === 'request_turn_stop') return true;
    const maxSteps = this.config.get<LoopControl>(LOOP_CONTROL_SECTION)?.maxStepsPerTurn;
    if (proposal.action === 'prevent_stop_and_continue' && (context.stopTurn || !runtime.queue.hasPendingRequests())
      && runtime.extensionBudgetUsed < MAX_EXTENSION_RECOVERY_BUDGET && !this.executionControl.isHeld()
      && (maxSteps === undefined || maxSteps === 0 || runtime.steps < maxSteps)) {
      runtime.extensionBudgetUsed += 1;
      this.appendExtensionReminder(proposal.reminderText, proposal.variant);
      if (!runtime.queue.hasPendingRequests()) runtime.queue.enqueue(new ContinuationStepRequest({ admission: 'activeTurnOnly' }));
      return false;
    }
    return context.stopTurn;
  }

  private emitStepCompleted(
    turnId: number,
    step: number,
    stepId: string,
    usage: TokenUsage,
    finishReason: string,
    response?: AgentLLMRequestFinish,
  ): void {
    const nativeFacts = response === undefined ? undefined : readEffectiveMessageNativeFacts(response.message);
    const serverToolUsage =
      response?.serverToolUsage ?? (nativeFacts !== undefined ? serverToolUsageFromFacts(nativeFacts) : undefined);
    void this.dispatcher.dispatch(
      new TurnStepCompleted({
        turnId,
        step,
        stepId,
        usage,
        finishReason,
        llmFirstTokenLatencyMs: response?.timing?.firstTokenLatencyMs,
        llmStreamDurationMs: response?.timing?.streamDurationMs,
        llmRequestBuildMs: response?.timing?.requestBuildMs,
        llmServerFirstTokenMs: response?.timing?.serverFirstTokenMs,
        llmServerDecodeMs: response?.timing?.serverDecodeMs,
        llmClientConsumeMs: response?.timing?.clientConsumeMs,
        providerFinishReason: response?.providerFinishReason,
        rawFinishReason: response?.rawFinishReason,
        providerMessageId: response?.providerMessageId,
        ...(nativeFacts !== undefined && nativeFacts.length > 0 ? { nativeFacts } : {}),
        ...(serverToolUsage !== undefined ? { serverToolUsage } : {}),
      }),
    );
  }

  private emitStepInterrupted(
    turnId: number,
    activeStep: number | undefined,
    stepId: string | undefined,
    reason: LoopInterruptReason,
    message?: string,
  ): void {
    if (activeStep === undefined) return;
    void this.dispatcher.dispatch(
      new TurnStepInterrupted({
        turnId,
        step: activeStep,
        stepId,
        reason,
        message,
      }),
    );
  }

  private createStreamPartHandler(
    turnId: number,
    step: number,
    stepId: string,
    onResponseEvent: () => void,
    signal: AbortSignal,
  ): StreamPartCollector {
    type Entry = { id: string; part: ContentPart; responseInstanceId?: string };
    type Emission = { index: number; emit: () => void };
    const callsByIndex = new Map<number | string | undefined, { id: string; name: string }>();
    const partialContent: Entry[] = [];
    let currentContent: Entry[] = [];
    let referenceContent: Entry[] = [];
    let continuationContent: Entry[] = [];
    let currentEmissions: Emission[] = [];
    let responseInstanceId: string | undefined;
    const emittedToolCallIds = new Set<string>();
    let forceContentPartBoundary = false;
    let retryMode: AgentLLMAttemptRetryMode | undefined;
    let replaying = false;
    const beginResponseEvent = () => {
      signal.throwIfAborted();
      onResponseEvent();
      signal.throwIfAborted();
    };
    const cloneEntries = (entries: readonly Entry[]): Entry[] => entries.map(entry => ({
      ...entry,
      part: structuredClone(entry.part),
    }));
    const clearRecovery = () => {
      retryMode = undefined;
      referenceContent = [];
      continuationContent = [];
      replaying = false;
    };
    const discardAttemptToolCalls = () => {
      const toolCallIds = [...emittedToolCallIds];
      if (toolCallIds.length > 0) {
        void this.dispatcher.dispatch(new ResponseAttemptDiscarded({ turnId, stepId, partIds: [], toolCallIds }));
      }
      callsByIndex.clear();
      emittedToolCallIds.clear();
    };
    const discardAttemptParts = () => {
      const partIds = partialContent.map(entry => entry.id);
      const toolCallIds = [...emittedToolCallIds];
      if (partIds.length > 0 || toolCallIds.length > 0) {
        void this.dispatcher.dispatch(new ResponseAttemptDiscarded({ turnId, stepId, partIds, toolCallIds }));
      }
      partialContent.length = 0;
      currentContent = [];
      currentEmissions = [];
      callsByIndex.clear();
      emittedToolCallIds.clear();
      forceContentPartBoundary = false;
      responseInstanceId = undefined;
      clearRecovery();
    };
    const sameVisibleContent = (left: ContentPart, right: ContentPart): boolean => {
      if (left.type !== right.type) return false;
      if (left.type === 'text' && right.type === 'text') return left.text === right.text;
      if (left.type === 'think' && right.type === 'think') return left.think === right.think && left.hidden === right.hidden;
      return JSON.stringify(left) === JSON.stringify(right);
    };
    const prefixRelation = (reference: ContentPart, current: ContentPart): 'equal' | 'prefix' | 'different' => {
      if (reference.type !== current.type) return 'different';
      if (reference.type === 'text' && current.type === 'text') {
        if (reference.text === current.text) return 'equal';
        return reference.text.startsWith(current.text) ? 'prefix' : 'different';
      }
      if (reference.type === 'think' && current.type === 'think') {
        if (reference.hidden !== current.hidden) return 'different';
        if (reference.think === current.think) return 'equal';
        return reference.think.startsWith(current.think) ? 'prefix' : 'different';
      }
      return sameVisibleContent(reference, current) ? 'equal' : 'different';
    };
    const discardVisibleFrom = (index: number) => {
      const discarded = partialContent.splice(index);
      if (discarded.length > 0) {
        void this.dispatcher.dispatch(new ResponseAttemptDiscarded({
          turnId,
          stepId,
          partIds: discarded.map(entry => entry.id),
          toolCallIds: [],
        }));
      }
    };
    const rollback = (index: number) => {
      discardVisibleFrom(index);
      replaying = false;
      partialContent.push(...currentContent.slice(index));
      const emissions = currentEmissions.filter(emission => emission.index >= index);
      if (emissions.length > 0) beginResponseEvent();
      for (const emission of emissions) emission.emit();
    };
    const accumulateCurrent = (part: ContentPart): { readonly entry: Entry; readonly prevLength: number } => {
      const last = currentContent.at(-1);
      const prevLength =
        last === undefined
          ? 0
          : last.part.type === 'text'
            ? last.part.text.length
            : last.part.type === 'think'
              ? last.part.think.length
              : 0;
      if (!forceContentPartBoundary && last !== undefined && mergeInPlace(last.part, part)) {
        return { entry: last, prevLength };
      }
      forceContentPartBoundary = false;
      const entry = { id: randomUUID(), part: { ...part }, responseInstanceId };
      currentContent.push(entry);
      if (!replaying) partialContent.push(entry);
      return { entry, prevLength: 0 };
    };
    const reconcileCurrent = (index: number, delta?: ContentPart, prevLength?: number) => {
      if (!replaying) return;
      const reference = referenceContent[index];
      if (reference === undefined) {
        replaying = false;
        partialContent.push(currentContent[index]!);
        return;
      }
      const current = currentContent[index]!.part;
      if (delta !== undefined && prevLength !== undefined) {
        if (reference.part.type === 'text' && current.type === 'text' && delta.type === 'text') {
          if (
            prevLength + delta.text.length > reference.part.text.length ||
            !reference.part.text.startsWith(delta.text, prevLength)
          ) {
            rollback(index);
          }
          return;
        }
        if (reference.part.type === 'think' && current.type === 'think' && delta.type === 'think') {
          if (
            reference.part.hidden !== current.hidden ||
            prevLength + delta.think.length > reference.part.think.length ||
            !reference.part.think.startsWith(delta.think, prevLength)
          ) {
            rollback(index);
          }
          return;
        }
      }
      if (prefixRelation(reference.part, current) === 'different') rollback(index);
    };
    const finishReplay = () => {
      if (!replaying || currentContent.length === 0) return;
      for (let index = 0; index < currentContent.length; index += 1) {
        const reference = referenceContent[index];
        if (reference === undefined) break;
        if (prefixRelation(reference.part, currentContent[index]!.part) !== 'equal') {
          rollback(index);
          return;
        }
      }
      const matched = Math.min(currentContent.length, referenceContent.length);
      replaying = false;
      discardVisibleFrom(matched);
    };
    const retryAttempt = (mode: AgentLLMAttemptRetryMode) => {
      if (mode === 'discard') {
        discardAttemptParts();
        return;
      }
      finishReplay();
      discardAttemptToolCalls();
      retryMode = mode;
      referenceContent = mode === 'retain' ? cloneEntries(partialContent) : [];
      continuationContent = mode === 'continue' ? cloneEntries(partialContent) : [];
      currentContent = [];
      currentEmissions = [];
      replaying = mode === 'retain' && referenceContent.length > 0;
      forceContentPartBoundary = false;
      responseInstanceId = undefined;
    };
    const recordEmission = (index: number, emit: () => void) => {
      currentEmissions.push({ index, emit });
      if (!replaying) {
        beginResponseEvent();
        emit();
      }
    };

    return {
      handle: (part, instanceId) => {
        signal.throwIfAborted();
        if (!replaying && isContentPart(part)) beginResponseEvent();
        if (instanceId !== responseInstanceId) {
          if (retryMode === undefined) discardAttemptParts();
          responseInstanceId = instanceId;
        }
        switch (part.type) {
          case 'text': {
            const { entry, prevLength } = accumulateCurrent(part);
            const index = currentContent.length - 1;
            reconcileCurrent(index, part, prevLength);
            recordEmission(index, () => {
              void this.dispatcher.dispatch(
                new AssistantDelta({ turnId, step, stepId, partId: entry.id, delta: part.text }),
              );
            });
            return;
          }
          case 'think': {
            if (isVacuousContentPart(part) && currentContent.at(-1)?.part.type === 'text') return;
            const { entry, prevLength } = accumulateCurrent(part);
            const index = currentContent.length - 1;
            reconcileCurrent(index, part, prevLength);
            if (part.hidden === true || part.think.length === 0) {
              if (!replaying) beginResponseEvent();
              return;
            }
            recordEmission(index, () => {
              void this.dispatcher.dispatch(
                new ThinkingDelta({ turnId, step, stepId, partId: entry.id, delta: part.think, responseInstanceId: entry.responseInstanceId }),
              );
            });
            return;
          }
          case 'image_url':
          case 'audio_url':
          case 'video_url': {
            const { entry } = accumulateCurrent(part);
            const index = currentContent.length - 1;
            reconcileCurrent(index);
            recordEmission(index, () => {
              void this.dispatcher.dispatch(
                new AssistantDelta({ turnId, step, stepId, partId: entry.id, delta: '', part }),
              );
            });
            return;
          }
          case 'function': {
            beginResponseEvent();
            forceContentPartBoundary = true;
            callsByIndex.set(part._streamIndex, { id: part.id, name: part.name });
            emittedToolCallIds.add(part.id);
            void this.dispatcher.dispatch(
              new ToolCallDelta({
                turnId,
                step,
                stepId,
                toolCallId: part.id,
                name: part.name,
                argumentsPart: part.arguments ?? undefined,
              }),
            );
            return;
          }
          case 'tool_call_part': {
            if (part.argumentsPart === null) return;
            const toolCall = callsByIndex.get(part.index);
            if (toolCall === undefined) return;
            beginResponseEvent();
            void this.dispatcher.dispatch(
              new ToolCallDelta({
                turnId,
                step,
                stepId,
                toolCallId: toolCall.id,
                name: toolCall.name,
                argumentsPart: part.argumentsPart,
              }),
            );
            return;
          }
          default: {
            const _exhaustive: never = part;
            return _exhaustive;
          }
        }
      },
      resolveContent: (content) => {
        signal.throwIfAborted();
        if (retryMode === 'retain') {
          if (currentContent.length === 0 && content.length === 0) discardVisibleFrom(0);
          else finishReplay();
        }
        const retained = retryMode === 'continue' ? continuationContent.map(entry => entry.part) : [];
        const unused = partialContent.slice();
        const missing: Array<{ id: string; part: ContentPart }> = [];
        const resolved = [...retained, ...content].map(part => {
          const index = unused.findIndex(entry => sameVisibleContent(entry.part, part));
          if (index >= 0) {
            const [entry] = unused.splice(index, 1);
            return { id: entry!.id, part, responseInstanceId };
          }
          const id = randomUUID();
          missing.push({ id, part });
          return { id, part, responseInstanceId };
        });
        if (unused.length > 0) {
          void this.dispatcher.dispatch(new ResponseAttemptDiscarded({
            turnId,
            stepId,
            partIds: unused.map(entry => entry.id),
            toolCallIds: [],
          }));
        }
        for (const entry of missing) {
          if (entry.part.type === 'text' && entry.part.text.length > 0) {
            void this.dispatcher.dispatch(new AssistantDelta({ turnId, step, stepId, partId: entry.id, delta: entry.part.text }));
          } else if (entry.part.type === 'think' && entry.part.hidden !== true && entry.part.think.length > 0) {
            void this.dispatcher.dispatch(new ThinkingDelta({ turnId, step, stepId, partId: entry.id, delta: entry.part.think, responseInstanceId }));
          } else if (entry.part.type === 'image_url' || entry.part.type === 'audio_url' || entry.part.type === 'video_url') {
            void this.dispatcher.dispatch(new AssistantDelta({ turnId, step, stepId, partId: entry.id, delta: '', part: entry.part }));
          }
        }
        signal.throwIfAborted();
        partialContent.length = 0;
        currentContent = [];
        currentEmissions = [];
        forceContentPartBoundary = false;
        clearRecovery();
        return resolved;
      },
      hasToolCallOutput: () => emittedToolCallIds.size > 0,
      retryAttempt,
      drainInterruptedContent: () => {
        const entries = partialContent.splice(0).filter(entry => !isVacuousContentPart(entry.part));
        currentContent = [];
        currentEmissions = [];
        clearRecovery();
        return entries;
      },
    };
  }
}

function sealedGoogleRequestSnapshot(messages: readonly ContextMessage[]): ContextMessage[] {
  return messages.filter((message) => message.partial !== true).map((message) => ({
    ...message,
    content: message.content.slice(),
    toolCalls: message.toolCalls.slice(),
  }));
}

function googleContinuationUnsupported(response: AgentLLMRequestFinish): ChatProviderError {
  return new ChatProviderError(
    'Gemini finished with CONTINUATION without a usable continuationToken for another provider-managed hop. Official continuation resends the same contents, system instruction, tools, and config with the latest token and does not append partial output. The turn stopped with the partial response kept and no completed answer.',
    undefined,
    { details: {
      google_stop: 'continuation_unsupported',
      raw_finish_reason: response.rawFinishReason ?? 'CONTINUATION',
    } },
  );
}

function googleThinkSnapshotExhausted(response: AgentLLMRequestFinish): ChatProviderError {
  return new ChatProviderError(
    'Gemini returned no answer or tool call after the single recovery allowed for consecutive thinking-only responses. The turn stopped with the thinking kept in history.',
    undefined,
    { details: {
      google_stop: 'think_snapshot_exhausted',
      google_think_snapshot_retries: 1,
      raw_finish_reason: response.rawFinishReason ?? 'STOP',
    } },
  );
}

function isBackgroundWakeupOrigin(origin: PromptOrigin | undefined): boolean {
  if (origin === undefined) return false;
  switch (origin.kind) {
    case 'task':
    case 'agent_message':
    case 'peer_thread':
    case 'bridged_peer':
    case 'cron_job':
    case 'cron_missed':
    case 'branch_fold':
      return true;
    case 'room_message':
      return origin.targeted !== true;
    default:
      return false;
  }
}

function isBackgroundNotificationOrigin(origin: PromptOrigin | undefined): boolean {
  if (origin === undefined) return false;
  if (origin.kind === 'merged') return origin.origins.length > 0 && origin.origins.every(isBackgroundNotificationOrigin);
  return origin.kind === 'injection' || isBackgroundWakeupOrigin(origin);
}

function isBackgroundWakeupSeed(origin: PromptOrigin | undefined): boolean {
  if (origin === undefined) return false;
  if (isBackgroundWakeupOrigin(origin)) return true;
  if (origin.kind !== 'merged' || origin.origins.length === 0) return false;
  return origin.origins.every(isBackgroundNotificationOrigin) && origin.origins.some(isBackgroundWakeupSeed);
}

function isBackgroundNotificationRequest(request: StepRequest): boolean {
  if (request.kind === 'task_notification') return true;
  if (request.kind !== 'steer' && request.kind !== 'prompt' && request.kind !== 'message') return false;
  const messages = request.resolveContextMessages();
  if (messages.length > 0) {
    return messages.every((message) => isBackgroundNotificationOrigin(message.origin));
  }
  return isBackgroundNotificationOrigin(request.turnSeed?.origin);
}

function requestInvalidatesUserDelivery(request: StepRequest): boolean {
  if (request.kind === 'continuation' || request.kind === 'thinking-only-continuation') return false;
  return !isBackgroundNotificationRequest(request);
}

function evaluateStepBatchDelivery(batch: StepRequestBatch): {
  readonly invalidatesUserDelivery: boolean;
  readonly allowsSilentPostDelivery: boolean;
  readonly hasBackgroundNotification: boolean;
} {
  const requests = [batch.driver, ...batch.merged];
  const invalidatesUserDelivery = requests.some(requestInvalidatesUserDelivery);
  const allowsSilentPostDelivery = !invalidatesUserDelivery && requests.every(
    (request) =>
      request.kind === 'continuation' ||
      request.kind === 'thinking-only-continuation' ||
      isBackgroundNotificationRequest(request),
  );
  const hasBackgroundNotification = !invalidatesUserDelivery && requests.some(isBackgroundNotificationRequest);
  return { invalidatesUserDelivery, allowsSilentPostDelivery, hasBackgroundNotification };
}

function hasCompletedNativeFacts(response: AgentLLMRequestFinish): boolean {
  return readEffectiveMessageNativeFacts(response.message).some((fact) => fact.status === 'completed');
}

function hasNativeArtifacts(response: AgentLLMRequestFinish): boolean {
  return (
    response.message.content.some((part) => part.type !== 'think' && !isVacuousContentPart(part)) ||
    hasCompletedNativeFacts(response)
  );
}

function isThinkOnlyCompletion(response: AgentLLMRequestFinish): boolean {
  if (response.hostedToolExecuted === true) return false;
  if ((response.message.native?.facts.length ?? 0) > 0) return false;
  if (response.completionAuthority !== 'normal') return false;
  if (response.message.partial === true) return false;
  if (response.providerFinishReason !== 'completed') return false;
  if (response.message.toolCalls.length > 0) return false;
  if (hasCompletedNativeFacts(response)) return false;
  let realThink = false;
  for (const part of response.message.content) {
    if (part.type === 'text') {
      if (!isVacuousContentPart(part)) return false;
      continue;
    }
    if (part.type === 'think') {
      if (part.think.trim().length > 0) realThink = true;
      continue;
    }
    return false;
  }
  return realThink;
}

function isZeroOutputCompletion(response: AgentLLMRequestFinish): boolean {
  if (response.hostedToolExecuted === true) return false;
  if ((response.message.native?.facts.length ?? 0) > 0) return false;
  if (response.completionAuthority !== 'normal') return false;
  if (response.message.partial === true) return false;
  if (response.providerFinishReason !== 'completed') return false;
  if (response.message.toolCalls.length > 0) return false;
  if (hasNativeArtifacts(response)) return false;
  return response.message.content.every(isZeroOutputContentPart);
}

function isZeroOutputContentPart(part: ContentPart): boolean {
  if (part.type === 'think') {
    return part.think.trim().length === 0 && (part.redacted?.length ?? 0) === 0 && (part.reasoningDetails?.length ?? 0) === 0;
  }
  return isVacuousContentPart(part);
}

const THINKING_ONLY_PROVIDER_ERROR_CODE = 'antigravity_thinking_only';
const EMPTY_RESPONSE_PROVIDER_ERROR_CODE = 'antigravity_empty_response';
function isSilentPostDeliveryTurnEnd(error: unknown): boolean {
  if (readGenerateFailureFacts(error)?.message.partial === true) return false;
  const code = readProviderEventErrorCode(error);
  if (code === EMPTY_RESPONSE_PROVIDER_ERROR_CODE || code === THINKING_ONLY_PROVIDER_ERROR_CODE) return true;
  if (error instanceof APIEmptyResponseError) {
    return error.finishReason === 'completed' || error.finishReason === null || error.finishReason === undefined;
  }
  return false;
}

interface InterruptedThinkingOnly {
  readonly thinkingOnly: boolean;
  readonly hasRealThinking: boolean;
  readonly hasOutput: boolean;
}

function interruptedThinkingOnly(
  entries: ReadonlyArray<{ readonly part: ContentPart }>,
  hasToolCallOutput: boolean,
): InterruptedThinkingOnly {
  let thinkingOnly = !hasToolCallOutput;
  let hasRealThinking = false;
  for (const { part } of entries) {
    if (part.type !== 'think') {
      thinkingOnly = false;
      continue;
    }
    if (part.think.trim().length > 0) hasRealThinking = true;
  }
  return { thinkingOnly, hasRealThinking, hasOutput: hasToolCallOutput || entries.length > 0 };
}

function hasAnswerOrToolCall(response: AgentLLMRequestFinish): boolean {
  return response.message.toolCalls.length > 0 || hasNativeArtifacts(response);
}

function hasCompletedModelResponse(response: AgentLLMRequestFinish, finishReason: FinishReason): boolean {
  if (response.message.partial === true || finishReason === 'filtered') return false;
  if (response.providerFinishReason !== 'completed' && response.providerFinishReason !== 'tool_calls') return false;
  return hasAnswerOrToolCall(response);
}

function thinkingOnlyContinuationExhausted(response: AgentLLMRequestFinish): Error2 {
  return new Error2(
    ErrorCodes.LOOP_EMPTY_COMPLETION,
    'The model returned no answer or tool call after the single automatic continuation. The turn stopped with the thinking kept in history.',
    {
      name: 'ThinkingOnlyContinuationError',
      details: {
        thinking_only: 'continuation_exhausted',
        raw_finish_reason: response.rawFinishReason ?? 'STOP',
      },
    },
  );
}

function normalizeFinishReason(reason: FinishReason): string {
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'completed') return 'end_turn';
  if (reason === 'truncated') return 'max_tokens';
  return reason;
}

function isTruncatingProviderFinishReason(reason: FinishReason | undefined): boolean {
  return reason === 'truncated' || reason === 'paused' || reason === 'other';
}

const UNEXECUTED_TOOL_CALL_OUTPUT =
  'This tool call was not executed: the model response ended before tool execution could start ' +
  '(the provider stream was interrupted). Do not assume the tool ran — ' +
  're-issue the call if it is still needed.';

type MutableTurn = {
  -readonly [K in keyof Turn]: Turn[K];
};

type MutableStep = {
  -readonly [K in keyof Step]: Step[K];
} & {
  controller?: AbortController;
  resultControl?: ReturnType<typeof createControlledPromise<StepResult>>;
};

interface TurnJob {
  readonly restored?: ExecutionResumePoint;
  readonly request: StepRequest;
  readonly seed: TurnSeed;
  readonly controller: AbortController;
  readonly ready: ReturnType<typeof createControlledPromise<void>>;
  readonly result: ReturnType<typeof createControlledPromise<TurnResult>>;
  readonly durableResult: ReturnType<typeof createControlledPromise<TurnResult>>;
  readonly queue: StepRequestQueue;
  readonly steps: Map<string, MutableStep>;
  readonly turn: MutableTurn;
  steerController: AbortController;
}

interface HeldAdmission {
  readonly request: StepRequest;
  readonly options?: StepEnqueueOptions;
}

interface LoopRuntime {
  readonly turnId: number;
  readonly turnSignal: AbortSignal;
  readonly job: TurnJob | undefined;
  readonly queue: StepRequestQueue;
  readonly attempts: Map<string, number>;
  pendingStep?: ExecutionPendingStep;
  userDeliveryConfirmed: boolean;
  backgroundWakeupActive: boolean;
  lastStepBlockedSilentWakeup: boolean;
  steps: number;
  thinkingOnlyContinuations: number;
  extensionRecoveryStreak: number;
  extensionBudgetUsed: number;
  deliveryPhase: AttemptDeliveryPhase;
  recoveryThinking?: import('#/kosong/contract/provider').ThinkingEffort;
  thinkingOnlySnapshotActive: boolean;
  requestFailure?: { readonly error: unknown };
  lastStopReason: FinishReason | undefined;
  completedPhase?: BeforeStepContext['continuedParentPhase'];
  current: StepRuntime | undefined;
}

interface StepRuntime {
  readonly attempt: number;
  readonly number: number;
  readonly uuid: string;
  readonly batch: StepRequestBatch;
  readonly mutableStep: MutableStep | undefined;
  readonly allowsSilentPostDelivery: boolean;
  readonly continuedParentPhase?: BeforeStepContext['continuedParentPhase'];
  readonly signal: AbortSignal;
}

type BeginStepResult = { readonly step: StepRuntime } | { readonly result: LoopRunResult };

interface MaterializeAnchor {
  readonly turnId: number;
  readonly stepId: string;
  readonly step: number;
}

interface StreamPartCollector {
  readonly handle: (part: StreamedMessagePart, responseInstanceId?: string) => void;
  retryAttempt(mode: AgentLLMAttemptRetryMode): void;
  resolveContent(content: readonly ContentPart[]): Array<{ id: string; part: ContentPart; responseInstanceId?: string }>;
  hasToolCallOutput(): boolean;
  drainInterruptedContent(): Array<{ id: string; part: ContentPart; responseInstanceId?: string }>;
}

function wireToolCallRecordFields(
  call: ToolCall | undefined,
  canonicalName: string,
  canonicalArgs: unknown,
): {
  readonly wireName?: string;
  readonly wireArguments?: string | null;
  readonly wireRedacted?: boolean;
} {
  if (call === undefined) return {};
  const wireName = call.wireName ?? call.name;
  const wireArguments = call.wireArguments !== undefined ? call.wireArguments : call.arguments;
  const canonicalArgsJson = canonicalArgs !== undefined ? JSON.stringify(canonicalArgs) : '{}';
  const needsWireName =
    wireName !== canonicalName ||
    call.wireName !== undefined ||
    isDynamicBridgeToolName(canonicalName);
  const canonicalArgsIsNonObject =
    canonicalArgs !== undefined &&
    (canonicalArgs === null || typeof canonicalArgs !== 'object' || Array.isArray(canonicalArgs));
  const needsWireArgs =
    wireArguments !== canonicalArgsJson ||
    canonicalArgsIsNonObject ||
    needsWireName ||
    call.wireRedacted === true;
  return {
    ...(needsWireName ? { wireName } : {}),
    ...(needsWireArgs ? { wireArguments } : {}),
    ...(call.wireRedacted === true ? { wireRedacted: true } : {}),
  };
}

function cancelReasonFor(cancellation: unknown): 'user_cancelled' | 'aborted' {
  return isUserCancellation(cancellation) ? 'user_cancelled' : 'aborted';
}

function interruptReasonFor(
  result: Extract<TurnResult, { readonly type: 'cancelled' | 'failed' }>,
): TurnInterruptReason {
  if (result.type === 'cancelled') {
    return isUserCancellation(result.reason) ? 'user_cancelled' : 'aborted';
  }
  if (isMaxStepsExceededError(result.error)) return 'max_steps';
  if (isError2(result.error) && result.error.code === ErrorCodes.PROVIDER_FILTERED) {
    return 'filtered';
  }
  return 'error';
}

type StepExecutionResult = {
  readonly stopReason: FinishReason;
  readonly hookStopTurn: boolean;
  readonly phaseSummary?: string;
};

type LoopErrorDisposition =
  | { readonly type: 'continue' }
  | { readonly type: 'return'; readonly result: LoopRunResult };

registerScopedService(
  LifecycleScope.Agent,
  IAgentLoopService,
  AgentLoopService,
  ScopeActivation.OnScopeCreated,
  'loop',
);
