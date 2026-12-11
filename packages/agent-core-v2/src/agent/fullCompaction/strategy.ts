import type { Message } from '#/kosong/contract/message';
import type { ContextMessage } from '#/agent/contextMemory/types';
import type { ProfileModelContext } from '#/agent/profile/profile';
import { DEFAULT_COMPACTION_SOFT_CONTEXT_SIZE } from '#/agent/loop/configSection';
import type { CompactionSource } from './types';
import { estimateTokensForMessage } from '#/kosong/contract/tokens';
import { resolveAutoCompact } from './autoCompact';

export interface CompactionConfig {
  triggerRatio: number;
  blockRatio: number;
  reservedContextSize: number;
  maxCompactionPerTurn: number;
  maxOverflowCompactionAttempts: number;
  maxRecentMessages: number;
  maxRecentUserMessages: number;
  maxRecentSizeRatio: number;
  minOverflowReductionRatio: number;
}

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  triggerRatio: 0.85,
  blockRatio: 0.85,
  reservedContextSize: 50_000,
  maxCompactionPerTurn: Infinity,
  maxOverflowCompactionAttempts: 3,
  maxRecentMessages: 4,
  maxRecentUserMessages: Infinity,
  maxRecentSizeRatio: 0.2,
  minOverflowReductionRatio: 0.05,
};

export interface CompactionStrategy {
  shouldCompact(usedSize: number): boolean;
  shouldBlock(usedSize: number): boolean;
  computeCompactCount(messages: readonly ContextMessage[], source: CompactionSource, limitToModel?: boolean): number;
  reduceCompactOnOverflow(messages: readonly ContextMessage[]): number;
  readonly checkAfterStep: boolean;
  readonly maxCompactionPerTurn: number;
  readonly maxOverflowCompactionAttempts: number;
}

export class RuntimeCompactionStrategy implements CompactionStrategy {
  constructor(
    private readonly context: () => ProfileModelContext,
    private readonly estimateMessage: (message: Message) => number = estimateTokensForMessage,
    private readonly fixedCost: () => number = () => 0,
  ) { }

  shouldCompact(usedSize: number): boolean {
    const model = this.context();
    return usedSize >= this.automaticThreshold(model, this.config(model).triggerRatio);
  }

  shouldBlock(usedSize: number): boolean {
    const model = this.context();
    return usedSize >= this.automaticThreshold(model, this.config(model).blockRatio);
  }

  computeCompactCount(messages: readonly ContextMessage[], source: CompactionSource, limitToModel = true): number {
    const model = this.context();
    const maxSize = source === 'auto' ? this.compactionWindowSize(model) : this.modelWindowSize(model);
    const recentBase = source === 'auto' && this.hasAutoCompact(model)
      ? this.automaticThreshold(model, this.config(model).triggerRatio)
      : maxSize;
    return this.windowDelegate(maxSize, recentBase).computeCompactCount(messages, source, limitToModel);
  }

  reduceCompactOnOverflow(messages: readonly ContextMessage[]): number {
    const model = this.context();
    return this.windowDelegate(this.modelWindowSize(model)).reduceCompactOnOverflow(messages);
  }

  get checkAfterStep(): boolean {
    const model = this.context();
    if (this.hasAutoCompact(model)) return false;
    const config = this.config(model);
    return this.automaticThreshold(model, config.triggerRatio) !==
      this.automaticThreshold(model, config.blockRatio);
  }

  get maxCompactionPerTurn(): number {
    return DEFAULT_COMPACTION_CONFIG.maxCompactionPerTurn;
  }

  get maxOverflowCompactionAttempts(): number {
    return DEFAULT_COMPACTION_CONFIG.maxOverflowCompactionAttempts;
  }

  private windowDelegate(maxSize: number, recentBase = maxSize): DefaultCompactionStrategy {
    return new DefaultCompactionStrategy(
      () => maxSize,
      DEFAULT_COMPACTION_CONFIG,
      this.estimateMessage,
      () => recentBase,
    );
  }

  private modelWindowSize(model: ProfileModelContext): number {
    return model.modelCapabilities.max_input_tokens ?? model.modelCapabilities.max_context_tokens;
  }

  private compactionWindowSize(model: ProfileModelContext): number {
    const maxSize = this.modelWindowSize(model);
    if (this.hasAutoCompact(model)) return maxSize;
    const softContextSize =
      model.compactionSoftContextSize ?? DEFAULT_COMPACTION_SOFT_CONTEXT_SIZE;
    return softContextSize > 0 ? Math.min(maxSize, softContextSize) : maxSize;
  }

  private hasAutoCompact(model: ProfileModelContext): boolean {
    return model.sessionAutoCompact !== undefined || model.profileAutoCompact !== undefined ||
      model.modelAutoCompact !== undefined || model.globalAutoCompact !== undefined;
  }

  private automaticThreshold(model: ProfileModelContext, ratio: number): number {
    if (this.hasAutoCompact(model)) return resolveAutoCompact(model, model.sessionAutoCompact, this.fixedCost).tokens;
    const maxSize = this.modelWindowSize(model);
    if (maxSize <= 0) return Infinity;
    let threshold = maxSize * ratio;
    const reservedSize = model.reservedContextSize ?? DEFAULT_COMPACTION_CONFIG.reservedContextSize;
    if (reservedSize > 0 && reservedSize < maxSize) {
      threshold = Math.min(threshold, maxSize - reservedSize);
    }
    const softContextSize =
      model.compactionSoftContextSize ?? DEFAULT_COMPACTION_SOFT_CONTEXT_SIZE;
    if (softContextSize > 0) {
      threshold = Math.min(threshold, softContextSize);
    }
    return threshold;
  }

  private config(model: ProfileModelContext): CompactionConfig {
    const triggerRatio = model.compactionTriggerRatio ?? DEFAULT_COMPACTION_CONFIG.triggerRatio;
    return {
      ...DEFAULT_COMPACTION_CONFIG,
      triggerRatio,
      blockRatio: Math.max(triggerRatio, DEFAULT_COMPACTION_CONFIG.blockRatio),
      reservedContextSize:
        model.reservedContextSize ?? DEFAULT_COMPACTION_CONFIG.reservedContextSize,
    };
  }
}


export class DefaultCompactionStrategy implements CompactionStrategy {
  constructor(
    protected readonly maxSizeProvider: () => number,
    protected readonly config: CompactionConfig = DEFAULT_COMPACTION_CONFIG,
    protected readonly estimateMessage: (message: Message) => number = estimateTokensForMessage,
    protected readonly recentBaseProvider: () => number = maxSizeProvider,
  ) { }

  protected get maxSize(): number {
    return this.maxSizeProvider();
  }

  shouldCompact(usedSize: number): boolean {
    if (this.maxSize <= 0) return false;
    return (
      usedSize >= this.maxSize * this.config.triggerRatio ||
      this.shouldUseReservedContext(usedSize)
    );
  }

  shouldBlock(usedSize: number): boolean {
    if (this.maxSize <= 0) return false;
    return (
      usedSize >= this.maxSize * this.config.blockRatio ||
      this.shouldUseReservedContext(usedSize)
    );
  }

  private shouldUseReservedContext(usedSize: number): boolean {
    const reservedSize = this.config.reservedContextSize;
    return reservedSize > 0 && reservedSize < this.maxSize && usedSize + reservedSize >= this.maxSize;
  }

  computeCompactCount(messages: readonly ContextMessage[], source: CompactionSource, limitToModel = true): number {
    const lastSummaryIndex = lastCompactionSummaryIndex(messages);

    if (source === 'manual') {
      for (let i = messages.length - 1; i > Math.max(0, lastSummaryIndex); i--) {
        if (canSplitAfter(messages, i)) {
          return this.fitCompactCountToWindow(messages, i + 1, limitToModel);
        }
      }
      return selfHealCompactCount(messages, lastSummaryIndex);
    }


    let recentMessages = 1;
    let recentUserMessages = 0;
    let recentSize = 0;
    let bestN: number | undefined;

    for (; recentMessages < messages.length; recentMessages++) {
      const splitIndex = messages.length - recentMessages - 1;
      const m2 = messages[messages.length - recentMessages]!;

      if (m2.role === 'user') {
        recentUserMessages++;
      }
      recentSize += this.estimateMessage(m2);

      if (splitIndex > lastSummaryIndex && canSplitAfter(messages, splitIndex)) {
        bestN = splitIndex + 1;
      }

      const reachesMax = recentMessages >= this.config.maxRecentMessages
        || recentUserMessages >= this.config.maxRecentUserMessages
        || recentSize >= this.recentBaseProvider() * this.config.maxRecentSizeRatio;
      if (reachesMax && bestN !== undefined) {
        break;
      }
    }

    if (bestN === undefined) {
      return selfHealCompactCount(messages, lastSummaryIndex);
    }

    return this.fitCompactCountToWindow(messages, bestN, limitToModel);
  }

  reduceCompactOnOverflow(messages: readonly ContextMessage[]): number {
    const minReducedSize = Math.max(
      1,
      Math.ceil(this.maxSize * this.config.minOverflowReductionRatio),
    );
    const floor = Math.max(0, lastCompactionSummaryIndex(messages));
    let reducedSize = 0;
    let bestN: number | undefined;

    for (let i = messages.length - 2; i > floor; i--) {
      reducedSize += this.estimateMessage(messages[i + 1]!);
      if (canSplitAfter(messages, i)) {
        bestN = i + 1;
        if (reducedSize >= minReducedSize) {
          return i + 1;
        }
      }
    }
    return bestN ?? messages.length;
  }

  private fitCompactCountToWindow(
    messages: readonly ContextMessage[],
    compactedCount: number,
    limitToModel = true,
  ): number {
    if (!limitToModel || this.maxSize <= 0 || compactedCount <= 0) {
      return compactedCount;
    }

    let compactedSize = 0;
    for (let i = 0; i < compactedCount; i++) {
      compactedSize += this.estimateMessage(messages[i]!);
    }
    if (compactedSize <= this.maxSize) {
      return compactedCount;
    }

    const minCount = Math.max(1, lastCompactionSummaryIndex(messages) + 2);
    let bestN: number | undefined;
    for (let n = compactedCount - 1; n >= minCount; n--) {
      compactedSize -= this.estimateMessage(messages[n]!);
      if (!canSplitAfter(messages, n - 1)) {
        continue;
      }
      bestN = n;
      if (compactedSize <= this.maxSize) {
        return n;
      }
    }

    return bestN ?? compactedCount;
  }

  get checkAfterStep(): boolean {
    return this.config.triggerRatio !== this.config.blockRatio;
  }

  get maxCompactionPerTurn(): number {
    return this.config.maxCompactionPerTurn;
  }

  get maxOverflowCompactionAttempts(): number {
    return this.config.maxOverflowCompactionAttempts;
  }
}

export function lastCompactionSummaryIndex(messages: readonly ContextMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.origin?.kind === 'compaction_summary') return i;
  }
  return -1;
}

export function countCompactionSummaries(messages: readonly ContextMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (message.origin?.kind === 'compaction_summary') count += 1;
  }
  return count;
}

function selfHealCompactCount(messages: readonly ContextMessage[], lastSummaryIndex: number): number {
  if (lastSummaryIndex < 0) return 0;
  return countCompactionSummaries(messages) >= 2 ? lastSummaryIndex + 1 : 0;
}

function canSplitAfter(messages: readonly Message[], index: number): boolean {
  const m = messages[index];
  if (m === undefined) return false;
  if (m.role === 'user') return false;
  if (m.role === 'assistant' && m.toolCalls.length > 0) return false;
  if (messages[index + 1]?.role === 'tool') return false;
  if (prefixEndsWithOpenToolExchange(messages, index)) return false;
  return true;
}

function prefixEndsWithOpenToolExchange(messages: readonly Message[], index: number): boolean {
  if (messages[index]?.role !== 'tool') return false;

  let toolResultCount = 0;
  for (let i = index; i >= 0; i--) {
    const message = messages[i];
    if (message === undefined) return false;
    if (message.role === 'tool') {
      toolResultCount++;
      continue;
    }
    return message.role === 'assistant' && message.toolCalls.length > toolResultCount;
  }
  return false;
}
