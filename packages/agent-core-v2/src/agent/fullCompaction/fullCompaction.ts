import type {
  CompactionResult,
  CompactionSource,
} from './types';
import { createDecorator } from "#/_base/di/instantiation";
import type { Event } from '#/_base/event';
import type { Hooks } from '#/hooks';

export interface FullCompactionInput {
  readonly source: CompactionSource;
  readonly instruction?: string;
  readonly strategy?: 'summarize' | 'relay';
}

export type ContextRenewalReadiness =
  | 'unavailable'
  | 'too_early'
  | 'review_required'
  | 'candidate'
  | 'busy';

export interface ContextBudgetSnapshot {
  readonly used_tokens: number | null;
  readonly measured_tokens: number | null;
  readonly estimated_tokens: number | null;
  readonly auto_compact_tokens: number | null;
  readonly effective_input_tokens: number | null;
  readonly remaining_tokens: number | null;
  readonly window_epoch: number;
  readonly renewal: ContextRenewalReadiness;
}

export interface ProactiveWindowRenewalRequest {
  readonly turnId: number;
  readonly step?: number;
  readonly toolCallId: string;
  readonly stepToolCalls?: readonly import('#/kosong/contract/message').ToolCall[];
}

export type ProactiveWindowRenewalRequestResult =
  | {
      readonly status: 'requested';
      readonly window_epoch: number;
      readonly notes_revision: number;
    }
  | {
      readonly status: 'rejected';
      readonly code: string;
      readonly reason: string;
    };

export interface FullCompactionTask {
  readonly abortController: AbortController;
  readonly promise: Promise<CompactionResult>;
  readonly trigger: CompactionSource;
  readonly tokenCount: number;
  readonly beginTime?: number;
  readonly traceId?: string;
  readonly phase?: 'preparing' | 'committing' | 'finalizing';
  requestedStrategy?: 'summarize' | 'relay';
  /** Strategy recorded on the durable result. Absent until that result is committed. */
  readonly committedStrategy?: 'summarize' | 'relay';
  /** Committed compaction result. Absent until that result is committed. */
  readonly committedResult?: CompactionResult;
}

export type SummaryScopeDisposition =
  | 'replace_window'
  | 'branch_seed'
  | 'fork_seed'
  | 'model_switch';

export interface PrepareSummaryScope {
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly windowEpoch?: number;
  readonly allowSourceCacheEnvelope?: boolean;
}

export interface PrepareSummaryInput {
  readonly authorizedHistory: readonly import('#/agent/contextMemory/types').ContextMessage[];
  readonly compactCount: number;
  readonly disposition: SummaryScopeDisposition;
  readonly scope?: PrepareSummaryScope;
  readonly onSummarizing?: () => void | Promise<void>;
}

export interface IAgentFullCompactionService {
  readonly _serviceBrand: undefined;

  readonly compacting: FullCompactionTask | null;
  readonly queuedManualCompaction: boolean;
  readonly queuedManualBeginTime?: number;
  isCompacting(): boolean;
  begin(input: FullCompactionInput): boolean;
  cancel(): void;
  /** Cancels only an active compaction still in preparing phase, leaving queued manual compaction intact. */
  cancelPreparing?(): boolean;
  /** Temporarily holds queued manual compaction from starting until disposed. */
  suspendQueuedManual?(): import('#/_base/di/lifecycle').IDisposable;
  prepareSummary(input: PrepareSummaryInput, signal: AbortSignal): Promise<string | undefined>;
  prepareModelSwitchSummary(history: readonly import('#/agent/contextMemory/types').ContextMessage[], signal: AbortSignal, onSummarizing?: () => void | Promise<void>): Promise<string | undefined>;
  getAutoCompact(): import('./autoCompact').ResolvedAutoCompact;
  getDefaultAutoCompact(): import('./autoCompact').ResolvedAutoCompact;
  getContextBudget(): ContextBudgetSnapshot;
  requestProactiveWindowRenewal(request: ProactiveWindowRenewalRequest): ProactiveWindowRenewalRequestResult;
  setAutoCompactOverride(tokens: number | null): void;
  getContextStrategy(): { strategy: 'summarize' | 'auto' | 'fresh'; source: 'session' | 'profile' | 'model' | 'global' | 'default' | 'subagent' | 'executor'; shadow: boolean };
  setContextStrategyOverride(strategy: 'summarize' | 'auto' | 'fresh' | null): void;

  readonly hooks: Hooks<{
    onWillCompact: FullCompactionTask;
    /** Runs after the compaction result is durable and before the next model request. */
    onDidCommit: FullCompactionTask;
  }>;

  readonly onDidFinishCompaction: Event<FullCompactionTask>;
}

export const IAgentFullCompactionService = createDecorator<IAgentFullCompactionService>('agentFullCompactionService');
