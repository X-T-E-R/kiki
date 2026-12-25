import type { ContentWindow } from '../contract/content';
import type { MessageDelivery, TranscriptFrame, TranscriptUserOriginVia } from './frame';
import type { AttachmentId, StepId, TaskId, TurnId } from './ids';
import type { TranscriptMessageIdentity } from './identity';
import type { NativeFact, NativeServerToolUsage } from './native';

/**
 * What triggered this turn. Drives `inputRenderers` at the view layer. The
 * union is closed; per-origin detail rides in `payload` (open content).
 */
export type TurnOrigin =
  | { kind: 'user'; via?: TranscriptUserOriginVia; payload?: unknown }
  | { kind: 'cron'; taskId?: TaskId; payload?: unknown }
  | { kind: 'task'; taskId: TaskId; payload?: unknown }
  | { kind: 'external'; payload?: unknown }
  | { kind: 'hook'; payload?: unknown }
  | { kind: 'compaction'; payload?: unknown }
  | { kind: 'side'; payload?: unknown }
  | { kind: 'other'; payload?: unknown };

export type TurnState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

/**
 * Who or what ended a `cancelled` turn. `user` is an explicit stop request
 * (`turn.cancel` with `user_cancelled`), `aborted` is an engine or host abort,
 * `recovery` is a turn the cold replay found unfinished (the process died
 * mid-turn), and `unknown` is a cancelled turn whose records carry no
 * provenance (older wire files).
 */
export type TurnCancellation = 'user' | 'aborted' | 'recovery' | 'unknown';

export type StepState = 'running' | 'completed' | 'interrupted' | 'failed';

export interface TranscriptUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
  readonly cost?: number;
}

export interface TranscriptTurnExecution {
  readonly executorId: string;
  readonly protocol: string;
  readonly resumeMode: 'live' | 'resume' | 'load' | 'new' | 'handoff';
  readonly profileDelivery: 'native' | 'first_prompt_preamble' | 'system_prompt_override' | 'developer_instructions' | 'base_instructions';
  readonly fidelity: 'full' | 'degraded';
  readonly losses: readonly string[];
}

/**
 * Token usage of one LLM step. Same shape as the engine's `TokenUsage` wire
 * payload — the server copies it through opaquely.
 */
export interface StepUsage {
  readonly inputOther: number;
  readonly output: number;
  readonly inputCacheRead: number;
  readonly inputCacheCreation: number;
}

/** LLM latency breakdown of one step; the wire may carry any subset. */
export interface StepTiming {
  readonly llmFirstTokenLatencyMs?: number;
  readonly llmStreamDurationMs?: number;
  readonly llmRequestBuildMs?: number;
  readonly llmServerFirstTokenMs?: number;
  readonly llmServerDecodeMs?: number;
  readonly llmClientConsumeMs?: number;
}

/**
 * A retry in flight on a running step. Set while retrying; the step's
 * terminal upsert simply carries no `retry`, which clears it (step.upsert
 * replaces the whole header).
 */
export interface StepRetry {
  readonly failedAttempt: number;
  readonly nextAttempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly errorName: string;
  readonly errorMessage: string;
  readonly statusCode?: number;
}

export interface TranscriptTurn extends ContentWindow {
  readonly kind: 'turn';
  readonly turnId: TurnId;
  /** Per-agent monotonic ordinal; also the pagination cursor anchor. */
  readonly ordinal: number;
  readonly state: TurnState;
  readonly origin: TurnOrigin;
  /** Engine prompt id for this turn, including non-user-origin prompts. */
  readonly promptId?: string;
  readonly message?: TranscriptMessageIdentity;
  readonly delivery?: MessageDelivery;
  /** The raw prompt that opened the turn (user text, cron prompt, …). */
  readonly prompt?: string;
  readonly presentation?: import('../contract/presentation').TextPresentation;
  /** Attachments carried by the turn-opening input (entities in `attachments`). */
  readonly attachmentIds?: readonly AttachmentId[];
  readonly steps: TranscriptStep[];
  readonly stepsPartial?: boolean;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly usage?: TranscriptUsage;
  readonly execution?: TranscriptTurnExecution;
  /** Wall-clock duration of the turn, set on terminal upserts (`turn.ended`). */
  readonly durationMs?: number;
  readonly cancellation?: TurnCancellation;
  /**
   * Terminal error message (`turn.ended.error`); the structured payload
   * already rides the 'error' notice marker.
   */
  readonly error?: string;
  /**
   * Full formatted diagnostic details for `turn.ended.error`, including real
   * status/code/type, request/trace IDs, delivery state, structured upstream
   * fields, and cause chain when present.
   */
  readonly errorDetails?: string;
}

export interface TranscriptStep {
  readonly kind: 'step';
  readonly stepId: StepId;
  readonly turnId: TurnId;
  readonly ordinal: number;
  readonly state: StepState;
  readonly frames: TranscriptFrame[];
  readonly startedAt?: string;
  readonly endedAt?: string;
  /** Token usage of this step's LLM call (`turn.step.completed`). */
  readonly usage?: StepUsage;
  /** Provider finish reason (`finishReason ?? rawFinishReason ?? providerFinishReason`). */
  readonly finishReason?: string;
  readonly providerResponseId?: string;
  readonly timing?: StepTiming;
  readonly retry?: StepRetry;
  /** `turn.step.interrupted` reason / message. */
  readonly endReason?: string;
  readonly endMessage?: string;
  /** Structured provider-native tool facts recorded for this step. */
  readonly nativeFacts?: readonly NativeFact[];
  /** Deduplicated server-side native tool call counts for this step. */
  readonly serverToolUsage?: NativeServerToolUsage;
}
