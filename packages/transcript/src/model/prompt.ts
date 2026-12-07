import type { ContentWindow } from '../contract/content';
import type { PromptId } from './ids';

export type TranscriptPromptStatus =
  | 'running'
  | 'queued'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'aborted';

export type TranscriptPromptAppendTiming = 'agent_idle' | 'subagents_done' | 'tasks_done';

export type TranscriptPromptDeliveryReason =
  | 'model_switch_boundary'
  | 'no_active_turn'
  | 'executor_deferred'
  | 'external_retry'
  | 'interrupted_turn';

export interface TranscriptPromptDetailRef {
  readonly kind: 'prompt';
  readonly promptId: PromptId;
}

export interface TranscriptPromptRuntimeControls {
  readonly execution?: {
    readonly executor: string;
    readonly profile?: string;
    readonly profile_file?: string;
    readonly overrides?: {
      readonly model?: string | null;
      readonly thinking?: string | null;
      readonly permission_mode?: 'manual' | 'auto' | 'review' | 'yolo' | null;
      readonly kiki_context?: readonly ('memory' | 'board' | 'cron' | 'threads' | 'history' | 'hooks')[] | null;
      readonly allow_kiki_subagents?: boolean | null;
    };
  };
  readonly profile?: string;
  readonly model?: string;
  readonly modelSwitchMode?: 'direct' | 'compact' | 'fresh';
  readonly thinking?: string | null;
  readonly permissionMode?: 'manual' | 'auto' | 'review' | 'yolo';
  readonly planGate?: 'free' | 'gated';
  readonly planMode?: boolean;
}

export interface TranscriptPrompt extends ContentWindow {
  readonly runtimeControls?: TranscriptPromptRuntimeControls;
  readonly promptId: PromptId;
  readonly status: TranscriptPromptStatus;
  /** The user message this prompt materialized as, when it did. */
  readonly userMessageId?: string;
  /** Open content envelope (the engine's message content parts). */
  readonly content?: unknown;
  readonly originKind?: 'cron_job';
  /** Scheduled origin's delivery mode; absent on records admitted without one. */
  readonly originDeliveryMode?: 'queue' | 'steer' | 'idle';
  readonly createdAt: string;
  readonly finishedAt?: string;
  /** Zero-based position while the prompt is queued. */
  readonly queuePosition?: number;
  /** True when the prompt was aborted before it ever started. */
  readonly abortedBeforeStart?: boolean;
  readonly steerAccepted?: true;
  readonly deliveryReason?: TranscriptPromptDeliveryReason;
  /** Set when the prompt was rerouted by a steer. */
  readonly steeredAt?: string;
  /** Effective deferred-append timing; absent on older projections. */
  readonly appendTiming?: TranscriptPromptAppendTiming;
  /** Scheduling revision; absent on older projections. */
  readonly revision?: number;
  readonly error?: string;
  readonly errorDetails?: string;
  readonly detailRef?: TranscriptPromptDetailRef;
}
