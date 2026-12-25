import { isDraft, original } from 'immer';

import type { FinishReason } from '#/kosong/contract/provider';
import { createToolMessage, type ContentPart, type ThinkPart, type ToolCall } from '#/kosong/contract/message';
import type { TokenUsage } from '#/kosong/contract/usage';
import type { NativeServerToolUsage } from '#/kosong/protocol/nativeTools';

import type { ContextMessage, ContextMessageSource } from './types';
import { isSubstantiveContentPart, isVacuousContentPart } from './vacuousContent';

const TOOL_INTERRUPTED_ON_RESUME_OUTPUT =
  'Tool execution was interrupted before its result was recorded. Do not assume the tool completed successfully.';

export type LoopRecordedEvent =
  | {
      readonly type: 'step.begin';
      readonly uuid: string;
      readonly turnId?: string;
      readonly step?: number;
    }
  | {
      readonly type: 'step.end';
      readonly uuid: string;
      readonly turnId?: string;
      readonly step?: number;
      readonly finishReason?: string;
      readonly usage?: TokenUsage;
      readonly llmFirstTokenLatencyMs?: number;
      readonly llmStreamDurationMs?: number;
      readonly llmRequestBuildMs?: number;
      readonly llmServerFirstTokenMs?: number;
      readonly llmServerDecodeMs?: number;
      readonly llmClientConsumeMs?: number;
      readonly messageId?: string;
      readonly providerFinishReason?: FinishReason;
      readonly rawFinishReason?: string;
      readonly responsesHostedSearch?: ContextMessage['responsesHostedSearch'];
      readonly responsesNativeOutput?: ContextMessage['responsesNativeOutput'];
      readonly native?: ContextMessage['native'];
      readonly serverToolUsage?: NativeServerToolUsage;
    }
  | {
      readonly type: 'content.part';
      readonly responseInstanceId?: string;
      readonly stepUuid: string;
      readonly part: ContentPart;
      readonly uuid?: string;
      readonly turnId?: string;
      readonly step?: number;
    }
  | {
      readonly type: 'tool.call';
      readonly stepUuid: string;
      readonly toolCallId: string;
      readonly name: string;
      readonly args?: unknown;
      readonly wireName?: string;
      readonly wireArguments?: string | null;
      readonly wireRedacted?: boolean;
      readonly extras?: Record<string, unknown>;
      readonly uuid?: string;
      readonly turnId?: string;
      readonly step?: number;
    }
  | {
      readonly type: 'tool.result';
      readonly toolCallId: string;
      readonly result: {
        readonly output: string | readonly ContentPart[];
        readonly isError?: boolean;
        readonly note?: string;
        readonly runtimeId?: string;
        readonly errorCode?: string;
        readonly fileRead?: import('#/agent/agentsMdReminder/instructionCoverage').FileReadDisclosure;
        readonly memoryReceipt?: import('#/tool/toolContract').MemoryWriteReceipt;
      };
      readonly parentUuid?: string;
    };

export interface LoopEventFoldSink {
  openAssistant(time: number | undefined, source?: ContextMessageSource): void;
  appendOpenContent(part: ContentPart): void;
  appendOpenToolCall(call: ToolCall, source?: ContextMessageSource): void;
  dropOpenAssistant(): void;
  sealOpenAssistant(
    search?: ContextMessage['responsesHostedSearch'],
    nativeOutput?: ContextMessage['responsesNativeOutput'],
    native?: ContextMessage['native'],
  ): void;
  pushToolMessage(message: ContextMessage, time: number | undefined, source?: ContextMessageSource): void;
  pushMessage(message: ContextMessage, time: number | undefined): void;
}

export interface LoopEventFold {
  appendMessage(message: ContextMessage, time?: number): void;
  loopEvent(event: LoopRecordedEvent, time?: number): void;
  settle(time?: number): void;
  reset(): void;
}

export function createLoopEventFold(sink: LoopEventFoldSink): LoopEventFold {
  return createLoopEventFoldWithState(sink);
}

interface InitialFoldState {
  readonly openHasToolCalls: boolean;
  readonly openVacuous: boolean;
  readonly openHasSubstantiveOutput: boolean;
  readonly pendingToolCallIds: readonly string[];
  readonly pendingToolSources?: ReadonlyMap<string, ContextMessageSource>;
}

function createLoopEventFoldWithState(
  sink: LoopEventFoldSink,
  initial?: InitialFoldState,
): LoopEventFold {
  let openStepUuid: string | null | undefined = initial === undefined ? undefined : null;
  let openHasToolCalls = initial?.openHasToolCalls ?? false;
  let openVacuous = initial?.openVacuous ?? true;
  let openHasSubstantiveOutput = initial?.openHasSubstantiveOutput ?? false;
  const pending = new Map<string, ContextMessageSource | undefined>(
    initial?.pendingToolCallIds.map((id) => [id, initial.pendingToolSources?.get(id)]),
  );
  let deferred: { message: ContextMessage; time: number | undefined }[] = [];

  const flushDeferred = (): void => {
    if (pending.size > 0 || deferred.length === 0) return;
    for (const entry of deferred) sink.pushMessage(entry.message, entry.time);
    deferred = [];
  };
  const closePending = (time: number | undefined): void => {
    if (pending.size === 0) return;
    for (const [toolCallId, source] of pending) {
      sink.pushToolMessage(interruptedToolMessage(toolCallId), time, source);
    }
    pending.clear();
    flushDeferred();
  };
  const settleOpen = (
    time: number | undefined,
    search?: ContextMessage['responsesHostedSearch'],
    nativeOutput?: ContextMessage['responsesNativeOutput'],
    native?: ContextMessage['native'],
  ): void => {
    if (openStepUuid === undefined) return;
    closePending(time);
    if (
      !openHasToolCalls &&
      openVacuous &&
      !search?.length &&
      !nativeOutput?.items.length &&
      !native?.facts.length &&
      !native?.replay?.items.length
    ) {
      sink.dropOpenAssistant();
    } else {
      sink.sealOpenAssistant(search, nativeOutput, native);
    }
    openStepUuid = undefined;
  };
  const acceptsOpenStep = (stepUuid: string): boolean => {
    if (openStepUuid === undefined) return false;
    if (openStepUuid === null) {
      openStepUuid = stepUuid;
      return true;
    }
    return stepUuid === openStepUuid;
  };

  return {
    appendMessage(message, time) {
      if (pending.size > 0) {
        deferred.push({ message, time });
        return;
      }
      sink.pushMessage(message, time);
    },
    loopEvent(event, time) {
      switch (event.type) {
        case 'step.begin': {
          settleOpen(time);
          sink.openAssistant(time, sourceOf(event.turnId, event.step, event.uuid));
          openStepUuid = event.uuid;
          openHasToolCalls = false;
          openVacuous = true;
          openHasSubstantiveOutput = false;
          return;
        }
        case 'step.end': {
          if (event.finishReason === 'interrupted') return;
          if (event.finishReason === 'error') {
            if (acceptsOpenStep(event.uuid) && !openHasSubstantiveOutput) {
              sink.dropOpenAssistant();
              openStepUuid = undefined;
              flushDeferred();
            }
            return;
          }
          const matchedStep = acceptsOpenStep(event.uuid);
          settleOpen(
            time,
            matchedStep ? event.responsesHostedSearch : undefined,
            matchedStep ? event.responsesNativeOutput : undefined,
            matchedStep ? event.native : undefined,
          );
          flushDeferred();
          return;
        }
        case 'content.part': {
          if (!acceptsOpenStep(event.stepUuid)) return;
          sink.appendOpenContent(event.part);
          openVacuous = openVacuous && isVacuousContentPart(event.part);
          openHasSubstantiveOutput ||= isSubstantiveContentPart(event.part);
          return;
        }
        case 'tool.call': {
          if (!acceptsOpenStep(event.stepUuid)) return;
          const source = sourceOf(event.turnId, event.step, event.stepUuid, event.toolCallId);
          const call: ToolCall = {
            type: 'function',
            id: event.toolCallId,
            name: event.name,
            arguments: event.args === undefined ? null : JSON.stringify(event.args),
            ...(event.wireName !== undefined ? { wireName: event.wireName } : {}),
            ...(event.wireArguments !== undefined ? { wireArguments: event.wireArguments } : {}),
            ...(event.wireRedacted === true ? { wireRedacted: true } : {}),
            extras: event.extras,
          };
          sink.appendOpenToolCall(call, source);
          pending.set(event.toolCallId, source);
          openHasToolCalls = true;
          openHasSubstantiveOutput = true;
          return;
        }
        case 'tool.result': {
          const source = pending.get(event.toolCallId);
          if (!pending.has(event.toolCallId)) return;
          pending.delete(event.toolCallId);
          const output = event.result.output;
          sink.pushToolMessage(
            {
              ...createToolMessage(
                event.toolCallId,
                typeof output === 'string' ? output : [...output],
              ),
              isError: event.result.isError,
              note: event.result.note,
              runtimeId: event.result.runtimeId,
              fileRead: event.result.fileRead,
              memoryReceipt: event.result.memoryReceipt,
            },
            time,
            source,
          );
          flushDeferred();
          return;
        }
      }
    },
    settle(time) {
      settleOpen(time);
      flushDeferred();
    },
    reset() {
      openStepUuid = undefined;
      openHasToolCalls = false;
      openVacuous = true;
      openHasSubstantiveOutput = false;
      pending.clear();
      deferred = [];
    },
  };
}

interface ImmutableFoldSink extends LoopEventFoldSink {
  current(): readonly ContextMessage[];
}

interface BoundFold {
  readonly fold: LoopEventFold;
  readonly sink: ImmutableFoldSink;
}

const boundFoldMap = new WeakMap<object, BoundFold>();
const boundSilentFoldMap = new WeakMap<object, BoundFold>();

export function foldAppendMessage(
  state: readonly ContextMessage[],
  message: ContextMessage,
): readonly ContextMessage[] {
  const bound = boundOf(state);
  bound.fold.appendMessage(message, undefined);
  return bind(bound, bound.sink.current());
}

export function foldAppendMessageSilent(
  state: readonly ContextMessage[],
  message: ContextMessage,
): readonly ContextMessage[] {
  const bound = boundSilentOf(state);
  bound.fold.appendMessage(message, undefined);
  return bound.sink.current();
}

export function foldLoopEvent(
  state: readonly ContextMessage[],
  event: LoopRecordedEvent,
): readonly ContextMessage[] {
  const bound = boundOf(state);
  bound.fold.loopEvent(event, undefined);
  return bind(bound, bound.sink.current());
}

export function foldLoopEventSilent(
  state: readonly ContextMessage[],
  event: LoopRecordedEvent,
): readonly ContextMessage[] {
  const bound = boundSilentOf(state);
  bound.fold.loopEvent(event, undefined);
  return bound.sink.current();
}

export function foldExternalMessageSilent(
  state: readonly ContextMessage[],
  message: ContextMessage,
): readonly ContextMessage[] {
  const bound = boundSilentOf(state);
  const current = bound.sink.current() as ContextMessage[];
  current.push(message);
  return current;
}

export function resetFold(state: readonly ContextMessage[]): readonly ContextMessage[] {
  const sink = createImmutableFoldSink(state);
  boundFoldMap.set(state, { fold: createLoopEventFold(sink), sink });
  return state;
}

function boundSilentOf(state: readonly ContextMessage[]): BoundFold {
  let bound = boundSilentFoldMap.get(state);
  if (bound === undefined || bound.sink.current() !== state || Object.isFrozen(state)) {
    const sink = createMutableSilentFoldSink(state);
    const current = sink.current();
    bound = { fold: createLoopEventFoldWithState(sink, recoverFoldState(current)), sink };
    boundSilentFoldMap.set(current, bound);
  }
  return bound;
}

function findTrailingMergeableThinkIndex(content: readonly ContentPart[], part: ContentPart): number {
  if (
    part.type !== 'think' ||
    part.reasoningDetails !== undefined ||
    part.encrypted !== undefined ||
    part.redacted !== undefined
  ) {
    return -1;
  }
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const candidate = content[index]!;
    if (
      candidate.type !== 'think' ||
      candidate.reasoningDetails !== undefined ||
      candidate.encrypted !== undefined ||
      candidate.redacted !== undefined
    ) {
      break;
    }
    if (
      candidate.reasoningKey === part.reasoningKey &&
      candidate.hidden === part.hidden &&
      candidate.reasoningOrigin === part.reasoningOrigin
    ) {
      return index;
    }
    if ((candidate.hidden === true) === (part.hidden === true)) {
      break;
    }
  }
  return -1;
}

/** Appends a content part onto a mutable message content array, coalescing trailing plain think parts of the same dialect. */
export function appendContentPart(content: ContentPart[], part: ContentPart): void {
  const mergeIndex = findTrailingMergeableThinkIndex(content, part);
  if (mergeIndex !== -1 && part.type === 'think') {
    const target = content[mergeIndex] as ThinkPart;
    content[mergeIndex] = { ...target, think: target.think + part.think };
    return;
  }
  content.push(part);
}

function createMutableSilentFoldSink(initial: readonly ContextMessage[]): ImmutableFoldSink {
  const current: ContextMessage[] = initial.slice();
  let openIndex = findOpenAssistantIndex(current);
  if (openIndex !== -1) {
    const existing = current[openIndex]!;
    current[openIndex] = {
      ...existing,
      content: [...existing.content],
      toolCalls: [...existing.toolCalls],
      toolCallSources: existing.toolCallSources === undefined ? undefined : { ...existing.toolCallSources },
    };
  }
  return {
    current: () => current,
    openAssistant: (_time, source) => {
      current.push({ role: 'assistant', content: [], toolCalls: [], partial: true, source });
      openIndex = current.length - 1;
    },
    appendOpenContent: (part) => {
      if (openIndex === -1) return;
      appendContentPart(current[openIndex]!.content as ContentPart[], part);
    },
    appendOpenToolCall: (call, source) => {
      if (openIndex === -1) return;
      const open = current[openIndex]!;
      (open.toolCalls as ToolCall[]).push(call);
      if (source !== undefined) {
        if (open.toolCallSources === undefined) {
          (open as { toolCallSources?: Record<string, ContextMessageSource> }).toolCallSources = { [call.id]: source };
        } else {
          (open.toolCallSources as Record<string, ContextMessageSource>)[call.id] = source;
        }
      }
    },
    dropOpenAssistant: () => {
      if (openIndex === -1) return;
      current.splice(openIndex, 1);
      openIndex = -1;
    },
    sealOpenAssistant: (search, nativeOutput, native) => {
      if (openIndex === -1) return;
      const open = current[openIndex]! as { partial?: true };
      delete open.partial;
      if (search !== undefined) current[openIndex]!.responsesHostedSearch = search;
      if (nativeOutput !== undefined) current[openIndex]!.responsesNativeOutput = nativeOutput;
      if (native !== undefined) current[openIndex]!.native = native;
      openIndex = -1;
    },
    pushToolMessage: (message, _time, source) => {
      current.push(source === undefined ? message : { ...message, source });
    },
    pushMessage: (message) => {
      const revision = findProviderMessageRevision(current, message, (entry) => entry);
      if (revision !== undefined) {
        current[revision.index] = revision.message;
        return;
      }
      current.push(message);
    },
  };
}

function boundOf(state: readonly ContextMessage[]): BoundFold {
  const key = keyOf(state);
  let bound = boundFoldMap.get(key);
  if (bound === undefined || bound.sink.current() !== key) {
    const sink = createImmutableFoldSink(key);
    bound = { fold: createLoopEventFoldWithState(sink, recoverFoldState(key)), sink };
    boundFoldMap.set(key, bound);
  }
  return bound;
}

function bind(bound: BoundFold, state: readonly ContextMessage[]): readonly ContextMessage[] {
  boundFoldMap.set(state, bound);
  return state;
}

function keyOf(state: readonly ContextMessage[]): readonly ContextMessage[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (isDraft(state) ? original(state as any) : state) as readonly ContextMessage[];
}

function createImmutableFoldSink(initial: readonly ContextMessage[]): ImmutableFoldSink {
  let current = initial;
  let openIndex = findOpenAssistantIndex(initial);
  const updateOpen = (update: (message: ContextMessage) => ContextMessage): void => {
    if (openIndex === -1) return;
    const next = current.slice();
    next[openIndex] = update(next[openIndex]!);
    current = next;
  };
  return {
    current: () => current,
    openAssistant: (_time, source) => {
      current = [...current, { role: 'assistant', content: [], toolCalls: [], partial: true, source }];
      openIndex = current.length - 1;
    },
    appendOpenContent: (part) => {
      updateOpen((message) => {
        const mergeIndex = findTrailingMergeableThinkIndex(message.content, part);
        if (mergeIndex !== -1 && part.type === 'think') {
          const nextContent = message.content.slice();
          const target = nextContent[mergeIndex] as ThinkPart;
          nextContent[mergeIndex] = { ...target, think: target.think + part.think };
          return { ...message, content: nextContent };
        }
        return { ...message, content: [...message.content, part] };
      });
    },
    appendOpenToolCall: (call, source) => {
      updateOpen((message) => ({
        ...message,
        toolCalls: [...message.toolCalls, call],
        toolCallSources: source === undefined
          ? message.toolCallSources
          : { ...message.toolCallSources, [call.id]: source },
      }));
    },
    dropOpenAssistant: () => {
      if (openIndex === -1) return;
      current = [...current.slice(0, openIndex), ...current.slice(openIndex + 1)];
      openIndex = -1;
    },
    sealOpenAssistant: (search, nativeOutput, native) => {
      updateOpen((message) => ({
        ...message,
        partial: undefined,
        responsesHostedSearch: search,
        ...(nativeOutput !== undefined ? { responsesNativeOutput: nativeOutput } : {}),
        ...(native !== undefined ? { native } : {}),
      }));
      openIndex = -1;
    },
    pushToolMessage: (message, _time, source) => {
      current = [...current, source === undefined ? message : { ...message, source }];
    },
    pushMessage: (message) => {
      const revision = findProviderMessageRevision(current, message, (entry) => entry);
      if (revision !== undefined) {
        const next = current.slice();
        next[revision.index] = revision.message;
        current = next;
        return;
      }
      current = [...current, message];
    },
  };
}

export function findProviderMessageIndex<T>(state: readonly T[], message: ContextMessage, readMessage: (entry: T) => ContextMessage): number {
  if (message.role !== 'user' || message.id === undefined || message.providerMessageId === undefined) return -1;
  for (let index = state.length - 1; index >= 0; index--) {
    const previous = readMessage(state[index]!);
    if (previous.role === 'user' && previous.id === message.id && previous.providerMessageId === message.providerMessageId) return index;
  }
  return -1;
}

export function findProviderMessageRevision<T>(state: readonly T[], message: ContextMessage, readMessage: (entry: T) => ContextMessage): { index: number; message: ContextMessage } | undefined {
  const index = findProviderMessageIndex(state, message, readMessage);
  if (index < 0) return undefined;
  const previous = readMessage(state[index]!);
  const before = previous.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
  const incoming = message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
  const content = before.length > 0 && !incoming.startsWith(before) ? [...previous.content, ...message.content] : message.content;
  return { index, message: { ...previous, content, origin: message.origin ?? previous.origin } };
}

function findOpenAssistantIndex(state: readonly ContextMessage[]): number {
  for (let i = state.length - 1; i >= 0; i--) {
    if (state[i]!.partial === true) return i;
  }
  return -1;
}

function recoverFoldState(state: readonly ContextMessage[]): InitialFoldState | undefined {
  const openIndex = findOpenAssistantIndex(state);
  if (openIndex === -1) return undefined;
  const open = state[openIndex]!;
  const resolvedToolCallIds = new Set<string>();
  for (let i = openIndex + 1; i < state.length; i++) {
    const message = state[i]!;
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      resolvedToolCallIds.add(message.toolCallId);
    }
  }
  const pendingToolCallIds = open.toolCalls
    .map((call) => call.id)
    .filter((toolCallId) => !resolvedToolCallIds.has(toolCallId));
  return {
    openHasToolCalls: open.toolCalls.length > 0,
    openVacuous: open.content.every(isVacuousContentPart),
    openHasSubstantiveOutput: open.toolCalls.length > 0 || open.content.some(isSubstantiveContentPart),
    pendingToolCallIds,
    pendingToolSources: new Map(
      pendingToolCallIds.map((toolCallId) => [toolCallId, open.toolCallSources?.[toolCallId]])
        .filter((entry): entry is [string, ContextMessageSource] => entry[1] !== undefined),
    ),
  };
}

function sourceOf(
  turnId: string | undefined,
  step: number | undefined,
  stepId: string | undefined,
  toolCallId?: string,
): ContextMessageSource | undefined {
  const numericTurnId = turnId === undefined ? undefined : Number(turnId);
  const source: ContextMessageSource = {
    turnId: numericTurnId !== undefined && Number.isSafeInteger(numericTurnId) && numericTurnId >= 0
      ? numericTurnId
      : undefined,
    stepId,
    step,
    frameId: stepId === undefined || toolCallId === undefined ? undefined : `${stepId}.${toolCallId}`,
    toolCallId,
  };
  return Object.values(source).some((value) => value !== undefined) ? source : undefined;
}

function interruptedToolMessage(toolCallId: string): ContextMessage {
  return {
    ...createToolMessage(toolCallId, TOOL_INTERRUPTED_ON_RESUME_OUTPUT),
    isError: true,
  };
}
