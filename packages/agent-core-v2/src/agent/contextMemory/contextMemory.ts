import { createDecorator } from "#/_base/di/instantiation";
import type { Hooks } from '#/hooks';

import type { UndoCut } from './contextOps';
import type { LoopRecordedEvent } from './loopEventFold';
import type { MessageDelivery } from './messageDelivery';
import type { ContextMessage } from './types';

export interface ContextCompactionInput {
  readonly summary: string;
  readonly contextSummary?: string;
  readonly fileReads?: import('./fileReadLedger').FileReadLedger;
  readonly compactedCount: number;
  readonly tokensBefore: number;
  readonly tokensAfter?: number;
  /** Measured output tokens of the compaction LLM exchange (the REAL summary
   *  size); preferred over the summary-text estimate in the `tokensAfter`
   *  fallback when present. */
  readonly summaryOutputTokens?: number;
  /** Estimated deterministic text added after the measured model summary. */
  readonly summaryAddedTokens?: number;
  /** Estimated fixed request overhead (system prompt + non-deferred tool
   *  schemas) that every post-compaction exchange still carries. Counted into
   *  the `tokensAfter` fallback so the result stays on the same full-request
   *  basis as the measured exchange anchors. */
  readonly requestOverheadTokens?: number;
  readonly rearmTokens?: number;
  readonly keptUserMessageCount?: number;
  readonly keptHeadUserMessageCount?: number;
  readonly appendedInjectionCount?: number;
  readonly droppedCount?: number;
  readonly strategy?: 'summarize' | 'relay';
  readonly shapeVersion?: number;
  readonly reasonCodes?: string[];
  readonly fallbackFrom?: 'relay' | 'summarize';
}

export interface ContextCompactionResult {
  summary: string;
  contextSummary: string;
  compactedCount: number;
  tokensBefore: number;
  tokensAfter: number;
  keptUserMessageCount: number;
  keptHeadUserMessageCount?: number;
  appendedInjectionCount?: number;
  droppedCount?: number;
  strategy?: 'summarize' | 'relay';
  shapeVersion?: number;
  reasonCodes?: string[];
  fallbackFrom?: 'relay' | 'summarize';
}

export interface IAgentContextMemoryService {
  readonly _serviceBrand: undefined;

  get(): readonly ContextMessage[];

  append(...messages: readonly ContextMessage[]): void;

  appendObservable(message: ContextMessage): void;

  appendManaged(message: ContextMessage, delivery: MessageDelivery): void;

  appendLoopEvent(event: LoopRecordedEvent): void;

  publishTrailingRemoval(previous: readonly ContextMessage[]): boolean;

  /**
   * Runs after a non-empty clear is applied and before clear resolves.
   * Replaying a stored clear during session restore does not run this.
   */
  readonly hooks: Hooks<{
    onDidClear: { readonly deleteCount: number };
  }>;

  clear(): Promise<void>;

  undo(count: number): UndoCut;

  undoAndReplace(count: number, replacementPrompt: import('#/agent/prompt/promptService').PromptEnqueuedPayload): Promise<UndoCut>;

  applyCompaction(input: ContextCompactionInput): ContextCompactionResult;
}

export const IAgentContextMemoryService = createDecorator<IAgentContextMemoryService>('agentContextMemoryService');

export interface IAgentContextMutationService {
  readonly _serviceBrand: undefined;

  appendImported(message: ContextMessage): void;
}

export const IAgentContextMutationService = createDecorator<IAgentContextMutationService>(
  'agentContextMutationService',
);
