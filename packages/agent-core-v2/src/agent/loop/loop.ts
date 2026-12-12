import { createDecorator } from '#/_base/di/instantiation';
import type { IDisposable } from '#/_base/di/lifecycle';
import type { Event } from '#/_base/event';
import { Error2, isError2, type Error2Options } from '#/_base/errors/errors';
import type { FinishReason } from '#/kosong/contract/provider';
import type { TokenUsage } from '#/kosong/contract/usage';
import type { Hooks } from '#/hooks';
import { LoopErrors } from './errors';
import type { StepRequest } from './stepRequest';

export type LoopErrorCode = (typeof LoopErrors.codes)[keyof typeof LoopErrors.codes];

export class LoopError extends Error2 {
  constructor(code: LoopErrorCode, message: string, options?: Error2Options) {
    super(code, message, options);
    this.name = 'LoopError';
  }
}

export function createMaxStepsExceededError(maxSteps: number, message?: string): LoopError {
  return new LoopError(
    LoopErrors.codes.LOOP_MAX_STEPS_EXCEEDED,
    message ??
      `Turn exceeded maxSteps=${maxSteps}. If max_steps_per_turn is too small, raise it in config.toml (loop_control.max_steps_per_turn), or run "/kiki-ops update loop_control.max_steps_per_turn", then "/reload".`,
    { details: { maxSteps } },
  );
}

export function isMaxStepsExceededError(error: unknown): boolean {
  return isError2(error) && error.code === LoopErrors.codes.LOOP_MAX_STEPS_EXCEEDED;
}

export interface BeforeStepContext {
  readonly turnId: number;
  readonly step: number;
  readonly firstStepOfTurn: boolean;
  readonly stepId?: string;
  readonly logicalStepId?: string;
  readonly attempt?: number;
  readonly signal: AbortSignal;
  readonly continuedParentPhase?: { readonly stepId: string; readonly summary: string };
}

export interface AfterStepContext extends BeforeStepContext {
  readonly usage: TokenUsage;
  readonly finishReason: FinishReason;
  readonly modelResponseCompleted?: boolean;
  readonly toolCalls?: readonly import('#/kosong/contract/message').ToolCall[];
  stopTurn: boolean;
}

export interface AppendedToolResultContext {
  readonly toolCallId: string;
  readonly isError?: boolean;
}

export interface LoopErrorContext {
  readonly currentStep?: Step;
  readonly turnId: number;
  readonly step?: number;
  readonly stepId?: string;
  readonly signal: AbortSignal;
  readonly error: unknown;
  /** True only when the active model request failed before tool execution. */
  readonly requestFailed?: boolean;
  readonly failedDriver?: StepRequest;
  retry(request: StepRequest, options?: StepEnqueueOptions): Step;
}

export interface LoopErrorHandler {
  readonly id: string;
  match(context: LoopErrorContext): boolean;
  handle(context: LoopErrorContext): Promise<boolean | undefined>;
}

export interface LoopErrorHandlerRegistrationOptions {
  readonly before?: string;
  readonly after?: string;
  /** Fallback handlers run only after the selected native handler declines recovery. Ordering targets stay in the same phase. */
  readonly phase?: 'fallback';
}

export interface LoopRunOptions {
  readonly turnId: number;
  readonly signal?: AbortSignal;
  readonly onStarted?: (step: number) => void;
}

export type LoopRunResult =
  | {
      readonly type: 'completed';
      readonly steps: number;
      readonly truncated: boolean;
    }
  | {
      readonly type: 'failed';
      readonly steps: number;
      readonly error: unknown;
    }
  | {
      readonly type: 'cancelled';
      readonly steps: number;
      readonly reason: unknown;
    };

export type TurnResult = LoopRunResult;

export class TurnPersistenceError extends Error2 {
  constructor(readonly turnId: number, readonly executionResult: TurnResult, cause: unknown) {
    const storageDetails = isError2(cause) ? cause.details : undefined;
    super(isError2(cause) ? cause.code : 'internal',
      `Turn execution ended, but saving failed. Restore writable storage; the pending save can recover without rerunning this work. Last failure: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause, details: { ...storageDetails, turnId, executionOutcome: executionResult.type, persistenceOutcome: 'failed' } });
  }
}

export type StepState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type StepResult =
  | { readonly type: 'completed' }
  | { readonly type: 'failed'; readonly error: unknown }
  | { readonly type: 'cancelled'; readonly reason: unknown };

export interface Step {
  readonly id: string;
  readonly turnId: number;
  readonly state: StepState;
  readonly signal: AbortSignal;
  readonly result: Promise<StepResult>;
  cancel(reason?: unknown): boolean;
}

export interface Turn {
  readonly id: number;
  readonly state?: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  readonly steps?: number;
  readonly signal: AbortSignal;
  readonly ready: Promise<void>;
  readonly result: Promise<LoopRunResult>;
  /** The same native execution result after its final save succeeds, including recovery from a rejected result. */
  readonly durableResult?: Promise<TurnResult>;
  cancel(reason?: unknown): boolean;
}

export interface StepAssignment {
  readonly turn: Turn;
  readonly step: Step;
}

export interface EnqueueReceipt {
  readonly assigned: Promise<StepAssignment>;
  abort(reason?: unknown): boolean;
}

export interface AgentLoopStatus {
  readonly state: 'idle' | 'running';
  readonly activeTurnId?: number;
  readonly lastTurnResult?: TurnResult['type'];
  readonly finalizing?: boolean;
  readonly executionPaused?: boolean;
  readonly persistenceFailure?: { readonly executionOutcome: TurnResult['type']; readonly message: string };
  readonly pendingTurnIds: readonly number[];
  readonly hasPendingRequests: boolean;
  readonly pendingRequestKinds?: readonly string[];
  readonly activeTraceId?: string;
}

export interface StepEnqueueOptions {
  readonly at?: 'head' | 'tail';
}

export interface StepBoundary {
  readonly turnId: number;
}

export interface StepBoundaryOptions {
  /** Whether requesting this boundary should preempt active foreground tools via steerSignal. Defaults to true. */
  readonly preemptForeground?: boolean;
}

export interface IAgentLoopService {
  readonly _serviceBrand: undefined;

  /** Active-or-turn admissions join the active turn or the earliest queued turn before creating or awaiting another turn. */
  enqueue(request: StepRequest, options?: StepEnqueueOptions): EnqueueReceipt;

  run(options: LoopRunOptions): Promise<LoopRunResult>;

  status(): AgentLoopStatus;
  hasQueuedWorkPreventingPausedExit?(): boolean;
  readonly onDidChangePersistence?: Event<void>;
  /** Invalidates work facts after admission or cancellation changes pending requests. */
  readonly onDidChangeWork?: Event<void>;

  /** Retries the original completion event, never the model turn. Explicit callers can request the original turn's save error instead of a false result. Admission stays held until durable success. */
  recoverPersistence(options?: { readonly throwOnFailure?: boolean }): Promise<boolean>;

  cancel(turnId?: number, reason?: unknown): boolean;

  cancelFromUser(turnId?: number): void;

  preservePausedForExit?(): boolean;

  /**
   * A new turn may preserve standalone steps for its own admission; history mutations require the default empty queue.
   * Release admits all held requests before starting a turn, so mergeable events can enter its first step.
   */
  tryAcquireQuiescence(options?: { readonly pendingSteps?: 'preserve'; readonly boundary?: StepBoundary }): IDisposable | undefined;

  /** Runs a control operation after the active request and its tool results, before another request. */
  atStepBoundary(
    run: (boundary: StepBoundary | undefined) => Promise<void>,
    options?: StepBoundaryOptions,
  ): Promise<void>;

  /** Preempts active foreground tools for incoming input and holds the next step boundary until released. */
  preemptForegroundForInput?(turnId: number, timeoutMs?: number): () => void;

  /** Returns true when the active turn currently has foreground work that preemptForegroundForInput can release cleanly. */
  hasPreemptibleForegroundWork?(turnId: number): boolean;

  /** Failure-sensitive waiters reject when finalization is blocked; ordinary waiters remain held until the loop is idle. */
  settled(options?: { readonly rejectOnPersistenceFailure?: boolean }): Promise<void>;

  hasPendingRequests(): boolean;

  hasPendingBoundaryRequests?(turnId?: number): boolean;

  registerLoopErrorHandler(
    handler: LoopErrorHandler,
    options?: LoopErrorHandlerRegistrationOptions,
  ): IDisposable;

  readonly hooks: Hooks<{
    onWillBeginStep: BeforeStepContext;
    onDidAppendToolResult: AppendedToolResultContext;
    onDidFinishStep: AfterStepContext;
  }>;
}

export const IAgentLoopService = createDecorator<IAgentLoopService>('agentLoopService');
