import { toDisposable, type IDisposable } from "#/_base/di/lifecycle";
import { Service } from "#/_base/di/service";
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';

import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { isCompactionSummaryMessage } from '#/agent/contextMemory/compactionHandoff';
import { isDeliveryVisibleMessage } from '#/agent/contextMemory/messageDelivery';
import { IAgentLoopService, type BeforeStepContext } from '#/agent/loop/loop';
import { IAgentSystemReminderService, wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { IEventBus } from '#/app/event/eventBus';
import type { ContentPart } from '#/kosong/contract/message';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { CAPABILITY_PROVIDERS, capabilityDeltaParts, capabilitySourceMessage, type CapabilityDeltaPart } from './capabilityDelta';
import {
  IAgentContextInjectorService,
  type ContextInjectionContent,
  type ContextInjectionContext,
  type ContextInjectionMessage,
  type ContextInjectionProvider,
  type ContextInjectionResult,
} from './contextInjector';

interface ContextInjectionEntry {
  readonly provider: ContextInjectionProvider<unknown>;
  readonly name: string;
}

export class AgentContextInjectorService extends Service implements IAgentContextInjectorService {
  declare readonly _serviceBrand: undefined;
  private readonly entries = new Set<ContextInjectionEntry>();
  private compactionRearmPending = false;
  private indexedHistory: readonly ContextMessage[] | undefined;
  private indexedLength = 0;
  private indexedFirst: ContextMessage | undefined;
  private indexedMid: ContextMessage | undefined;
  private indexedPrevLast: ContextMessage | undefined;
  private indexedLast: ContextMessage | undefined;
  private readonly indexedInjections = new Map<number, ContextMessage>();
  private readonly positionsByVariant = new Map<string, number[]>();

  constructor(
    @IAgentContextMemoryService private readonly context: IAgentContextMemoryService,
    @IAgentLoopService private readonly loopService: IAgentLoopService,
    @IAgentSystemReminderService private readonly reminders: IAgentSystemReminderService,
    @IEventBus private readonly eventBus: IEventBus,
    @ILogService private readonly log: ILogService,
    @IAgentToolRegistryService private readonly tools: IAgentToolRegistryService,
  ) {
    super();
    this._register(
      loopService.hooks.onWillBeginStep.register('context-injector', (ctx, next) =>
        this.reconcileAroundStep(ctx, next),
      ),
    );
    this._register(
      this.eventBus.subscribe(ContextSpliced, (splice) => {
        if (splice.deleteCount > 0) this.resetInjectionIndex();
        if (isCompactionSplice(splice)) this.compactionRearmPending = true;
      }),
    );
  }

  register<D = unknown>(
    name: string,
    provider: ContextInjectionProvider<D>,
  ): IDisposable {
    const entry: ContextInjectionEntry = {
      provider: provider as ContextInjectionProvider<unknown>,
      name,
    };
    this.entries.add(entry);
    return toDisposable(() => {
      this.entries.delete(entry);
    });
  }

  async reconcileWhenIdle(name: string): Promise<void> {
    const quiescence = this.loopService.tryAcquireQuiescence();
    if (quiescence === undefined) return;
    try {
      await this.reconcileAtSafeBoundary(name);
    } finally {
      await quiescence.dispose();
    }
  }

  async reconcileAtSafeBoundary(name: string): Promise<void> {
    const parts: CapabilityDeltaPart[] = [];
    for (const entry of this.entries) {
      if (entry.name !== name && !(CAPABILITY_PROVIDERS.has(name) && CAPABILITY_PROVIDERS.has(entry.name))) continue;
      await this.injectEntry(entry, false, parts);
    }
    this.appendCapabilities(parts);
  }

  async reconcileAllAtSafeBoundary(): Promise<void> {
    await this.inject(false);
  }

  private async reconcileAroundStep(
    ctx: BeforeStepContext,
    next: (context?: BeforeStepContext) => Promise<void>,
  ): Promise<void> {
    const rearmed = this.takeCompactionRearm();
    await this.inject(ctx.firstStepOfTurn || rearmed, ctx, rearmed && !ctx.firstStepOfTurn);
    await next();
    if (this.takeCompactionRearm()) {
      await this.inject(true, ctx, true);
    }
  }

  /** Reads and clears the flag set when a compaction splice arrives. */
  private takeCompactionRearm(): boolean {
    const pending = this.compactionRearmPending;
    this.compactionRearmPending = false;
    return pending;
  }

  private async inject(isNewTurn: boolean, step?: BeforeStepContext, isCompactionRearm = false): Promise<void> {
    await this.tools.prepare(step?.signal);
    const parts: CapabilityDeltaPart[] = [];
    const priority = (name: string) => name === 'profile_capabilities_changed' || name === 'capabilities_rebuilt' ? -2
      : name === 'runtime_snapshot' ? -1 : name === 'agents_md' ? 1 : 0;
    const entries = [...this.entries].toSorted((a, b) => priority(a.name) - priority(b.name));
    for (const entry of entries.filter((entry) => !entry.name.startsWith('hook_rule/') && entry.name !== 'model_steering')) {
      await this.injectEntry(entry, isNewTurn, parts, step, isCompactionRearm);
    }
    this.appendCapabilities(parts);
    for (const entry of entries.filter((entry) => entry.name === 'model_steering')) {
      await this.injectEntry(entry, isNewTurn, [], step, isCompactionRearm);
    }
    for (const entry of entries.filter((entry) => entry.name.startsWith('hook_rule/'))) {
      await this.injectEntry(entry, isNewTurn, [], step, isCompactionRearm);
    }
  }

  private appendCapabilities(parts: readonly CapabilityDeltaPart[]): void {
    if (parts.length === 0) return;
    this.reminders.appendSystemReminder(parts.map((part) => part.content).join('\n\n'),
      { kind: 'injection', variant: 'capability_delta', disclosure: { parts } });
  }

  private async injectEntry(entry: ContextInjectionEntry, isNewTurn: boolean, parts: CapabilityDeltaPart[], step?: BeforeStepContext, isCompactionRearm = false): Promise<void> {
    let content: Awaited<ReturnType<ContextInjectionProvider>>;
    try {
      content = await entry.provider(this.providerContext(entry, isNewTurn, step, isCompactionRearm));
    } catch (error) {
      step?.signal.throwIfAborted();
      this.log.error('context provider failed; skipping it', { name: entry.name, error });
      return;
    }
    step?.signal.throwIfAborted();
    if (!this.entries.has(entry)) return;
    const result = content !== undefined && isInjectionResult(content) ? content : { content, disclosure: undefined };
    if (CAPABILITY_PROVIDERS.has(entry.name) && typeof result.content === 'string' && result.content.trim()) {
      parts.push({ variant: entry.name, content: result.content, disclosure: result.disclosure });
      return;
    }
    try {
      this.appendResult(entry, content);
    } catch (error) {
      this.log.error('context injection failed; skipping it', { name: entry.name, error });
    }
  }

  private resetInjectionIndex(): void {
    this.indexedHistory = undefined;
    this.indexedLength = 0;
    this.indexedFirst = undefined;
    this.indexedMid = undefined;
    this.indexedPrevLast = undefined;
    this.indexedLast = undefined;
    this.indexedInjections.clear();
    this.positionsByVariant.clear();
  }

  private indexMessageAt(index: number, message: ContextMessage): void {
    const origin = message.origin;
    if (origin?.kind !== 'injection') return;
    this.indexedInjections.set(index, message);
    const variant = origin.variant;
    let list = this.positionsByVariant.get(variant);
    if (list === undefined) {
      list = [index];
      this.positionsByVariant.set(variant, list);
    } else {
      list.push(index);
    }
    if (variant === 'capability_delta') {
      const seen = new Set<string>([variant]);
      for (const part of capabilityDeltaParts(message)) {
        if (seen.has(part.variant)) continue;
        seen.add(part.variant);
        let partList = this.positionsByVariant.get(part.variant);
        if (partList === undefined) {
          partList = [index];
          this.positionsByVariant.set(part.variant, partList);
        } else {
          partList.push(index);
        }
      }
    }
  }

  private removeIndexedInjectionAt(index: number): void {
    const previous = this.indexedInjections.get(index);
    if (previous === undefined) return;
    this.indexedInjections.delete(index);
    const origin = previous.origin;
    if (origin?.kind !== 'injection') return;
    const removeFromVariant = (variant: string): void => {
      const list = this.positionsByVariant.get(variant);
      if (list === undefined) return;
      const pos = list.lastIndexOf(index);
      if (pos !== -1) list.splice(pos, 1);
      if (list.length === 0) this.positionsByVariant.delete(variant);
    };
    removeFromVariant(origin.variant);
    if (origin.variant === 'capability_delta') {
      const seen = new Set<string>([origin.variant]);
      for (const part of capabilityDeltaParts(previous)) {
        if (seen.has(part.variant)) continue;
        seen.add(part.variant);
        removeFromVariant(part.variant);
      }
    }
  }

  private canExtendPrefix(history: readonly ContextMessage[], prefixLen: number): boolean {
    if (prefixLen === 0) return true;
    if (history.length < prefixLen) return false;
    if (history[0] !== this.indexedFirst) return false;
    const midIndex = this.indexedLength >> 1;
    if (midIndex < prefixLen && history[midIndex] !== this.indexedMid) return false;
    if (prefixLen === this.indexedLength) {
      if (history[prefixLen - 1] !== this.indexedLast) return false;
    } else if (prefixLen === this.indexedLength - 1) {
      if (history[prefixLen - 1] !== this.indexedPrevLast) return false;
    }
    for (const [pos, expected] of this.indexedInjections) {
      if (pos < prefixLen && history[pos] !== expected) return false;
    }
    return true;
  }

  private syncInjectionIndex(history: readonly ContextMessage[]): void {
    const len = history.length;
    if (this.indexedHistory === history && this.indexedLength === len) return;
    let startIndex = 0;
    if (this.indexedLength > 0 && len >= this.indexedLength) {
      if (this.canExtendPrefix(history, this.indexedLength)) {
        startIndex = this.indexedLength;
      } else if (this.indexedLength > 1 && this.canExtendPrefix(history, this.indexedLength - 1)) {
        startIndex = this.indexedLength - 1;
        this.removeIndexedInjectionAt(startIndex);
      } else {
        this.resetInjectionIndex();
      }
    } else {
      this.resetInjectionIndex();
    }
    for (let i = startIndex; i < len; i += 1) {
      this.indexMessageAt(i, history[i]!);
    }
    this.indexedHistory = history;
    this.indexedLength = len;
    this.indexedFirst = len > 0 ? history[0] : undefined;
    this.indexedMid = len > 0 ? history[len >> 1] : undefined;
    this.indexedPrevLast = len > 1 ? history[len - 2] : undefined;
    this.indexedLast = len > 0 ? history[len - 1] : undefined;
  }

  private providerContext(
    entry: ContextInjectionEntry,
    isNewTurn: boolean,
    step?: BeforeStepContext,
    isCompactionRearm = false,
  ): ContextInjectionContext<unknown> {
    const history = this.context.get();
    this.syncInjectionIndex(history);
    const indexed = this.positionsByVariant.get(entry.name);
    const injectedPositions = indexed === undefined ? [] : [...indexed];
    const lastInjectedAt = injectedPositions.at(-1) ?? null;
    const lastInjection = lastInjectedAt === null ? undefined : capabilitySourceMessage(history[lastInjectedAt]!, entry.name);
    return {
      injectedPositions,
      lastInjectedAt,
      lastInjection,
      lastDisclosure:
        lastInjection?.origin?.kind === 'injection'
          ? lastInjection.origin.disclosure
          : undefined,
      isNewTurn,
      isCompactionRearm,
      step: step === undefined ? undefined : { turnId: step.turnId, step: step.step, signal: step.signal },
    };
  }

  private appendResult(
    entry: ContextInjectionEntry,
    content: ContextInjectionContent | ContextInjectionResult<unknown> | undefined,
  ): void {
    if (content === undefined) return;
    const result: ContextInjectionResult<unknown> = isInjectionResult(content)
      ? content
      : { content };
    const origin = {
      kind: 'injection' as const,
      variant: entry.name,
      disclosure: result.disclosure,
    };
    const resolved = result.content;
    if (typeof resolved === 'string') {
      if (resolved.trim().length === 0) return;
      this.reminders.appendSystemReminder(resolved, origin);
      return;
    }
    if (isRawInjectionMessage(resolved)) {
      const message = resolved.message;
      if (
        message.content.length === 0 &&
        (message.tools === undefined || message.tools.length === 0)
      ) {
        return;
      }
      this.appendContext({
        role: message.role,
        content: message.role === 'user' ? wrapUserInjectionParts(message.content) : [...message.content],
        toolCalls: [],
        tools: message.tools,
        origin,
      });
      return;
    }
    if (resolved.length === 0) return;
    this.appendContext({
      role: 'user',
      content: wrapUserInjectionParts(resolved),
      toolCalls: [],
      origin,
    });
  }

  private appendContext(message: ContextMessage): void {
    if (isDeliveryVisibleMessage(message)) {
      this.context.appendObservable(message);
      return;
    }
    this.context.append(message);
  }
}

function wrapUserInjectionParts(parts: readonly ContentPart[]): ContentPart[] {
  return parts.map((part) => (
    part.type === 'text' && part.text.trim().length > 0
      ? { ...part, text: wrapSystemReminder(part.text) }
      : part
  ));
}

function isCompactionSplice(splice: {
  readonly deleteCount: number;
  readonly messages: readonly ContextMessage[];
}): boolean {
  return splice.deleteCount > 0 && splice.messages.some(isCompactionSummaryMessage);
}

function isRawInjectionMessage(
  content: Exclude<ContextInjectionContent, string>,
): content is { readonly message: ContextInjectionMessage } {
  return !Array.isArray(content);
}

function isInjectionResult(
  content: ContextInjectionContent | ContextInjectionResult<unknown>,
): content is ContextInjectionResult<unknown> {
  return (
    typeof content === 'object' &&
    content !== null &&
    !Array.isArray(content) &&
    'content' in content
  );
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentContextInjectorService,
  AgentContextInjectorService,
  ScopeActivation.OnScopeCreated,
  'contextInjector',
);
