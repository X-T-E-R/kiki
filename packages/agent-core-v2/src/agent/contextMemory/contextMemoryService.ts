import { Disposable } from '#/_base/di/lifecycle';
import { Service } from '#/_base/di/service';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import {
  TokenCountingRebased,
  TokenCountingTruncated,
  tokenCountingKey,
} from '#/agent/tokenCounting/tokenCountingOps';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { IAgentProfileService } from '#/agent/profile/profile';
import { BugIndicatingError } from '#/_base/errors/errors';
import { ErrorCodes, Error2 } from '#/errors';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { OrderedHookSlot } from '#/hooks';

import {
  IAgentContextMemoryService,
  IAgentContextMutationService,
  type ContextCompactionInput,
  type ContextCompactionResult,
} from './contextMemory';
import { buildContextCompactionShape, type TokenEstimate } from './compactionHandoff';
import {
  ContextApplyCompaction,
  ContextAppendLoopEvent,
  ContextAppendMessage,
  ContextAppendObservableMessage,
  ContextClear,
  ContextSpliced,
  ContextUndo,
  type ContextSplicedPayload,
} from './contextEvents';
import { deliveryOriginOf, newDeliveryId } from './messageDelivery';
import type { MessageDelivery } from './messageDelivery';
import { newMessageId } from './messageId';
import {
  assertContextImportFits,
  computeUndoCut,
  contextMemoryKey,
  contextRevisionKey,
  isFullyUndoable,
  type UndoCut,
} from './contextOps';
import type { LoopRecordedEvent } from './loopEventFold';
import type { ContextMessage, ContextMessageSource } from './types';

export class AgentContextMemoryService extends Disposable implements IAgentContextMemoryService {
  declare readonly _serviceBrand: undefined;
  readonly hooks: IAgentContextMemoryService['hooks'] = {
    onDidClear: new OrderedHookSlot(),
  };

  constructor(
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @IAgentTokenCountingService private readonly tokenCounting: IAgentTokenCountingService,
    @IAgentStateService private readonly agentState: IAgentStateService,
  ) {
    super();
    this.agentState.contributeState(contextMemoryKey);
    this.agentState.contributeState(contextRevisionKey);
  }

  private get tokenEstimateFns(): TokenEstimate {
    return {
      text: (text) => this.tokenCounting.estimateText(text),
      message: (message) => this.tokenCounting.estimateMessage(message),
      messages: (messages) => this.tokenCounting.estimateMessages(messages),
    };
  }

  get(): readonly ContextMessage[] {
    return this.agentState.get(contextMemoryKey) as readonly ContextMessage[];
  }

  append(...messages: readonly ContextMessage[]): void {
    if (messages.length === 0) return;
    const start = this.get().length;
    for (const message of messages) {
      void this.dispatcher.dispatch(new ContextAppendMessage({ message }));
    }
    this.publishSplice({ start, deleteCount: 0, messages: [...messages] });
  }

  appendObservable(message: ContextMessage): void {
    this.appendManaged(message, {
      deliveryId: newDeliveryId(),
      messageId: message.id ?? newMessageId(),
      deliveredAt: new Date().toISOString(),
      origin: deliveryOriginOf(message.origin),
    });
  }

  appendManaged(message: ContextMessage, delivery: MessageDelivery): void {
    const start = this.get().length;
    const messageId = message.id ?? delivery.messageId;
    const source = message.source ?? sourceOfDelivery(delivery, message);
    const normalized: ContextMessage = messageId === message.id && source === message.source
      ? message
      : { ...message, id: messageId, source };
    if (messageId !== delivery.messageId) {
      throw new BugIndicatingError(
        'Message delivery identity mismatch: delivery.messageId must equal the stored message id',
      );
    }
    void this.dispatcher.dispatch(new ContextAppendObservableMessage({ message: normalized, delivery }));
    this.publishSplice({ start, deleteCount: 0, messages: [normalized] });
  }

  appendLoopEvent(event: LoopRecordedEvent): void {
    void this.dispatcher.dispatch(new ContextAppendLoopEvent({ event }));
  }

  publishTrailingRemoval(previous: readonly ContextMessage[]): boolean {
    const cutIndex = previous.length - 1;
    if (cutIndex < 0) return false;
    const current = this.get();
    if (
      current.length !== cutIndex ||
      current.some((message, index) => message !== previous[index])
    ) {
      return false;
    }
    this.dispatchCutEvents(cutIndex);
    this.publishSplice({ start: cutIndex, deleteCount: 1, messages: [] });
    return true;
  }

  async clear(): Promise<void> {
    const deleteCount = this.get().length;
    if (deleteCount === 0) return;
    void this.dispatcher.dispatch(new ContextClear({}));
    void this.dispatcher.dispatch(
      new TokenCountingRebased({ length: 0, tokens: 0, measured: true }),
    );
    this.publishSplice({ start: 0, deleteCount, messages: [] });
    await this.hooks.onDidClear.run({ deleteCount });
  }

  undo(count: number): UndoCut {
    const history = this.get();
    const cut = computeUndoCut(history, count);
    if (isFullyUndoable(cut, count)) {
      void this.dispatcher.dispatch(new ContextUndo({ count }));
      this.dispatchCutEvents(cut.cutIndex);
      this.publishSplice({ start: cut.cutIndex, deleteCount: history.length - cut.cutIndex, messages: [] });
    }
    return cut;
  }

  async undoAndReplace(count: number, replacementPrompt: import('#/agent/prompt/promptService').PromptEnqueuedPayload): Promise<UndoCut> {
    const history = this.get();
    const cut = computeUndoCut(history, count);
    if (isFullyUndoable(cut, count)) {
      await this.dispatcher.dispatch(new ContextUndo({ count, replacementPrompt }));
      this.dispatchCutEvents(cut.cutIndex);
      this.publishSplice({ start: cut.cutIndex, deleteCount: history.length - cut.cutIndex, messages: [replacementPrompt.message] });
    }
    return cut;
  }

  applyCompaction(input: ContextCompactionInput): ContextCompactionResult {
    const history = this.get();
    const result = buildContextCompactionShape(history, input, this.tokenEstimateFns);
    void this.dispatcher.dispatch(
      new ContextApplyCompaction({
        summary: result.summary,
        contextSummary: result.contextSummary === result.summary ? undefined : result.contextSummary,
        fileReads: input.fileReads,
        compactedCount: result.compactedCount,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        summaryOutputTokens: input.summaryOutputTokens,
        keptUserMessageCount: result.keptUserMessageCount,
        userMessageLimit: result.userMessageLimit,
        keptHeadUserMessageCount: result.keptHeadUserMessageCount,
        appendedInjectionCount: result.appendedInjectionCount > 0 ? result.appendedInjectionCount : undefined,
        droppedCount: result.droppedCount,
        strategy: input.strategy,
        shapeVersion: input.shapeVersion,
        reasonCodes: input.reasonCodes,
        fallbackFrom: input.fallbackFrom,
      }),
    );
    void this.dispatcher.dispatch(
      new TokenCountingRebased({
        length: result.messages.length,
        tokens: result.tokensAfter,
        measured: false,
        rearmTokens: input.rearmTokens,
      }),
    );
    this.publishSplice({
      start: 0,
      deleteCount: history.length,
      messages: [...result.messages],
      tokens: result.tokensAfter,
    });
    const { messages: _messages, ...publicResult } = result;
    void _messages;
    return { ...publicResult, strategy: input.strategy, shapeVersion: input.shapeVersion, reasonCodes: input.reasonCodes, fallbackFrom: input.fallbackFrom };
  }

  private publishSplice(input: ContextSplicedPayload): void {
    void this.dispatcher.dispatch(new ContextSpliced(input));
  }

  private dispatchCutEvents(cutIndex: number): void {
    const model = this.agentState.get(tokenCountingKey);
    if (!model.anchors.some((anchor) => anchor.length > cutIndex)) return;
    void this.dispatcher.dispatch(
      new TokenCountingTruncated({
        length: cutIndex,
        tokens: this.tokenCounting.get(0, cutIndex).size,
      }),
    );
  }
}

export class AgentContextMutationService extends Service implements IAgentContextMutationService {
  declare readonly _serviceBrand: undefined;

  constructor(
    @IAgentLoopService private readonly loop: IAgentLoopService,
    @IAgentFullCompactionService private readonly fullCompaction: IAgentFullCompactionService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IAgentTokenCountingService private readonly tokenCounting: IAgentTokenCountingService,
    @IAgentContextMemoryService private readonly context: IAgentContextMemoryService,
  ) {
    super();
  }

  appendImported(message: ContextMessage): void {
    if (this.loop.status().state === 'running' || this.fullCompaction.isCompacting()) {
      throw new Error2(
        ErrorCodes.TURN_AGENT_BUSY,
        'Cannot import context while the agent is busy',
      );
    }
    const capability = this.profile.getModelCapabilities();
    assertContextImportFits(
      message,
      this.tokenCounting.get().size,
      capability.max_input_tokens ?? capability.max_context_tokens,
    );
    this.context.append(message);
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentContextMemoryService,
  AgentContextMemoryService,
  ScopeActivation.OnScopeCreated,
  'contextMemory',
);

registerScopedService(
  LifecycleScope.Agent,
  IAgentContextMutationService,
  AgentContextMutationService,
  ScopeActivation.OnScopeCreated,
  'contextMutation',
);

function sourceOfDelivery(
  delivery: MessageDelivery,
  message: ContextMessage,
): ContextMessageSource | undefined {
  const source: ContextMessageSource = {
    turnId: delivery.turnId,
    stepId: delivery.stepId,
    step: delivery.step,
    frameId: delivery.stepId === undefined || message.toolCallId === undefined
      ? undefined
      : `${delivery.stepId}.${message.toolCallId}`,
    toolCallId: message.toolCallId,
  };
  return Object.values(source).some((value) => value !== undefined) ? source : undefined;
}
