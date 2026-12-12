import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import { redactCtx } from '#/_base/log/formatter';
import { sliceUtf16 } from '#/_base/text/utf16';
import { redactMemorySecrets } from '#/app/memory/memorySafety';

import {
  externalToolKindConflicts,
  projectExternalToolDisplay,
  type NormalizedExecutorContent,
  type NormalizedExecutorEvent,
} from '@kiki/protocol';

import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { deliveryOriginOf, newDeliveryId, type MessageDelivery } from '#/agent/contextMemory/messageDelivery';
import { newMessageId } from '#/agent/contextMemory/messageId';
import type { ContextMessage, PromptOrigin } from '#/agent/contextMemory/types';
import {
  AssistantDelta,
  ThinkingDelta,
  TurnStarted,
  TurnStepCompleted,
  TurnStepInterrupted,
  TurnStepStarted,
} from '#/agent/loop/turnEvents';
import { TurnEnded, TurnPrompt } from '#/agent/loop/turnOps';
import { ToolCallStarted, ToolProgress, ToolResultEvent } from '#/agent/toolExecutor/toolExecutorEvents';
import { IAgentUsageService } from '#/agent/usage/usage';
import type { ToolInputDisplay } from '#/tool/toolInputDisplay';
import type { AgentExecutorAgentContext } from '#/app/agentExecutor/agentExecutor';
import { toKimiErrorPayload } from '#/errors';
import type {
  ContentPart,
  ContentPartAttachment,
  ResourceLinkMetadata,
} from '#/kosong/contract/message';
import { mediaExtensionForMime, mediaKindForMime, buildDaemonFileUrl } from '#/agent/media/mediaRef';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { emptyUsage, type TokenUsage } from '#/kosong/contract/usage';
import { IModelCatalog } from '#/kosong/model/catalog';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IWireService } from '#/wire/wire';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';

import { acpToolDisplay, acpToolOutput, mergeAcpToolState, type AcpToolState } from './acpToolDisplay';
import {
  extractStreamingRateLimitResetAt,
  normalizeExternalExecutorError,
} from './externalUsageLimitParser';
import { parseClaudeUsageWindows, type ClaudeUsageWindow } from './claudeUsageWindowParser';

import {
  ExecutorToolDisplay,
  ExecutorPlanRemove,
  ExecutorPlanUpdate,
  ExecutorRuntimeUpdate,
  ExecutorTurnMetadata,
  type ExecutorLossCode,
  type ExecutorProfileDelivery,
  type ExecutorResumeMode,
} from './externalExecutorOps';

type ExternalStructuredToolContent =
  | {
      readonly type: 'diff';
      readonly path: string;
      readonly oldText?: string | null;
      readonly newText: string;
      readonly meta?: unknown;
    }
  | {
      readonly type: 'terminal';
      readonly terminalId: string;
      readonly output?: string;
      readonly meta?: unknown;
    };

export type ExternalExecutorContent = NormalizedExecutorContent | ExternalStructuredToolContent;
export type ExternalExecutorEvent = NormalizedExecutorEvent;

export interface ExternalTurnRecorderMetadata {
  readonly parentReceiptManaged?: boolean;
  readonly executorId: string;
  readonly protocol: string;
  readonly model: string;
  readonly modelAlias?: string;
  readonly provider?: string;
  readonly resumeMode: ExecutorResumeMode;
  readonly profileDelivery: ExecutorProfileDelivery;
  readonly outboundPrompt?: string;
  readonly initialLosses?: readonly ExecutorLossCode[];
}

export function resolveExternalModelProvider(
  agent: AgentExecutorAgentContext,
  modelAlias: string | undefined,
): string | undefined {
  if (modelAlias === undefined) return undefined;
  try {
    return agent.accessor.get(IModelCatalog).get(modelAlias).providerName;
  } catch {
    return undefined;
  }
}

interface Segment {
  readonly id: string;
  readonly kind: 'text' | 'think';
  readonly messageId?: string;
  text: string;
}

interface UserSegment {
  readonly messageId?: string;
  text: string;
}

interface RecordedTool {
  readonly remoteId: string;
  readonly namespacedId: string;
  title: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  acp?: AcpToolState;
  outputSnapshot?: string | readonly ContentPart[] | null;
  lastDisplayDigest?: string;
  terminal: boolean;
}

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed']);
const MAX_BOUNDED_JSON_BYTES = 32 * 1024;

function mergeToolSnapshot(
  previous: RecordedTool['outputSnapshot'],
  incoming: string | readonly ContentPart[] | undefined,
): RecordedTool['outputSnapshot'] {
  if (incoming === undefined) return previous;
  if (!Array.isArray(previous) || typeof incoming !== 'string') return incoming;
  if (incoming.length === 0 || previous.some((part) => part.type === 'text' && part.text === incoming)) return previous;
  return [...previous, { type: 'text', text: incoming }];
}

export class ExternalTurnRecorder {
  readonly stepId: string;
  readonly losses = new Set<ExecutorLossCode>();
  readonly #dispatcher: IEventDispatcher;
  readonly #wire: IWireService;
  readonly #context: IAgentContextMemoryService;
  readonly #usage: IAgentUsageService;
  readonly #session: ISessionContext;
  readonly #mediaStore: ISessionMediaStore | undefined;
  #segment: Segment | undefined;
  #prompt = '';
  #promptId: string | undefined;
  #outboundEchoSuppressed = false;
  #promptEchoSuppressed = false;
  readonly #expectedUserEchoes: Array<{ readonly text: string; readonly attemptId?: string }> = [];
  readonly #userSegments: UserSegment[] = [];
  readonly #committedUsers = new Map<string, { text: string; origin: PromptOrigin }>();
  readonly #tools = new Map<string, RecordedTool>();
  readonly #toolInputs = new Map<number, { toolCallId: string; name?: string; inputText: string }>();
  #partOrdinal = 0;
  #ended = false;
  #lastAssistantText = '';
  #observedResetAt: string | undefined;
  readonly #observedWindows = new Map<string, ClaudeUsageWindow>();
  readonly #settledWaiters = new Set<(settled: boolean) => void>();

  constructor(
    private readonly agent: AgentExecutorAgentContext,
    readonly turnId: number,
    readonly remoteSessionId: string,
    readonly metadata: ExternalTurnRecorderMetadata,
  ) {
    this.stepId = `external-step-${turnId}-${randomUUID()}`;
    this.#dispatcher = agent.accessor.get(IEventDispatcher);
    this.#wire = agent.accessor.get(IWireService);
    this.#context = agent.accessor.get(IAgentContextMemoryService);
    this.#usage = agent.accessor.get(IAgentUsageService);
    this.#session = agent.accessor.get(ISessionContext);
    try {
      this.#mediaStore = agent.accessor.get(ISessionMediaStore);
    } catch {
      this.#mediaStore = undefined;
    }
    for (const loss of metadata.initialLosses ?? []) this.losses.add(loss);
  }

  async begin(prompt: string, origin: PromptOrigin, attachments: readonly ContentPart[] = [], promptId?: string, contextMessages?: readonly ContextMessage[]): Promise<void> {
    this.#prompt = prompt;
    this.#promptId = promptId;
    await this.#dispatcher.dispatch(
      new TurnPrompt({
        turnId: this.turnId,
        input: [{ type: 'text', text: prompt }, ...attachments],
        origin,
        promptId,
        parentReceiptManaged: this.metadata.parentReceiptManaged === true,
      }),
    );
    await this.#dispatcher.dispatch(
      new TurnStarted({ turnId: this.turnId, origin, prompt, promptId, parentReceiptManaged: this.metadata.parentReceiptManaged }),
    );
    await this.#dispatcher.dispatch(
      new TurnStepStarted({ turnId: this.turnId, step: 1, stepId: this.stepId }),
    );
    this.#context.appendLoopEvent({
      type: 'step.begin',
      uuid: this.stepId,
      turnId: String(this.turnId),
      step: 1,
    });
    let messages = contextMessages;
    if (messages === undefined && origin.kind === 'user' && origin.agentRefs?.length) {
      const visibleRefs = new Set(this.#context.get().flatMap(message => message.role === 'user' && message.origin?.kind === 'user'
        ? message.origin.agentRefs?.map(ref => ref.refId) ?? [] : []));
      if (origin.agentRefs.some(ref => !visibleRefs.has(ref.refId))) {
        messages = [{ role: 'user', id: promptId, content: [{ type: 'text', text: prompt }, ...attachments], toolCalls: [], origin }];
      }
    }
    for (const message of messages ?? []) {
      const messageId = message.id ?? newMessageId();
      this.#context.appendManaged({ ...message, id: messageId }, {
        deliveryId: newDeliveryId(), messageId, turnId: this.turnId, stepId: this.stepId, step: 1,
        deliveredAt: new Date().toISOString(), origin: deliveryOriginOf(message.origin),
      });
    }
  }

  expectUserEcho(text: string, attemptId?: string): () => void {
    const echo = attemptId === undefined ? { text } : { text, attemptId };
    this.#expectedUserEchoes.push(echo);
    return () => {
      const index = this.#expectedUserEchoes.indexOf(echo);
      if (index >= 0) this.#expectedUserEchoes.splice(index, 1);
    };
  }

  async record(event: ExternalExecutorEvent): Promise<void> {
    try {
      await this.#record(event);
    } finally {
      this.#notifyToolsSettled();
    }
  }

  /** Resolves `true` once no recorded tool call is still running, or `false` when the turn ends or `signal` aborts first. */
  toolsSettled(signal: AbortSignal): Promise<boolean> {
    if (this.#ended || signal.aborted) return Promise.resolve(false);
    if (![...this.#tools.values()].some((tool) => !tool.terminal)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = (settled: boolean) => {
        signal.removeEventListener('abort', aborted);
        resolve(settled);
      };
      const aborted = () => {
        this.#settledWaiters.delete(waiter);
        resolve(false);
      };
      this.#settledWaiters.add(waiter);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  #notifyToolsSettled(): void {
    if (this.#settledWaiters.size === 0) return;
    if (!this.#ended && [...this.#tools.values()].some((tool) => !tool.terminal)) return;
    const waiters = [...this.#settledWaiters];
    this.#settledWaiters.clear();
    for (const waiter of waiters) waiter(!this.#ended);
  }

  async #record(event: ExternalExecutorEvent): Promise<void> {
    if (!(event.type === 'message.delta' && event.role === 'user')) {
      this.#commitUserSegments();
    }
    switch (event.type) {
      case 'message.delta':
        await this.#messageDelta(event);
        return;
      case 'thought.delta':
        await this.#thoughtDelta(event);
        return;
      case 'tool.call':
        await this.#toolCall(event);
        return;
      case 'tool.update':
        await this.#toolUpdate(event);
        return;
      case 'tool.input.delta':
        await this.#toolInputDelta(event);
        return;
      case 'tool.interaction':
        await this.#toolInteraction(event);
        return;
      case 'response.completed':
        this.#toolInputs.clear();
        await this.#runtimeUpdate('session', boundedUnknown({ response: event.meta }));
        return;
      case 'plan.update':
        if (event.unstable) this.losses.add('unstable_acp_plan');
        await this.#dispatcher.dispatch(
          new ExecutorPlanUpdate({
            turnId: this.turnId,
            plan: boundedUnknown(event.plan),
            unstable: event.unstable,
          }),
        );
        return;
      case 'plan.remove':
        this.losses.add('unstable_acp_plan');
        await this.#dispatcher.dispatch(
          new ExecutorPlanRemove({
            turnId: this.turnId,
            planId: event.planId,
            unstable: true,
          }),
        );
        return;
      case 'commands.update':
        await this.#runtimeUpdate('commands', boundedUnknown(event.commands));
        return;
      case 'mode.update':
        await this.#runtimeUpdate('mode', event.currentModeId);
        return;
      case 'config.update':
        await this.#runtimeUpdate('config', boundedUnknown(event.configOptions));
        return;
      case 'session.info': {
        const resetAt = extractStreamingRateLimitResetAt(event.meta);
        if (resetAt !== undefined) this.#observedResetAt = resetAt;
        for (const window of parseClaudeUsageWindows(event.meta)) {
          this.#observedWindows.set(window.id, window);
        }
        if (this.agent.id === 'main' && event.title?.trim()) {
          await this.agent.accessor.get(ISessionMetadata).setGeneratedTitleIfUncustomized(sliceUtf16(event.title.trim(), 0, 100));
        }
        await this.#runtimeUpdate(
          'session',
          boundedUnknown({ title: event.title, meta: event.meta }),
        );
        return;
      }
      case 'usage':
        this.losses.add('usage_context_only');
        await this.#runtimeUpdate('usage', boundedUnknown(event));
        return;
      case 'turn.diff':
        await this.#runtimeUpdate('diff', boundedUnknown(event.diff));
        return;
      case 'context.compacted':
        await this.#runtimeUpdate('compaction', { threadId: event.threadId });
        return;
      case 'unknown':
        this.losses.add('unknown_update_dropped');
        await this.#runtimeUpdate('unknown', {
          updateType: sliceUtf16(event.updateType, 0, 256), method: event.method,
          payload: diagnosticPayload(event.payload),
        });
    }
  }

  async reportedUsage(value: unknown): Promise<void> {
    await this.#runtimeUpdate('usage', boundedUnknown({ source: 'prompt_response', reported: value }));
  }

  async complete(finishReason?: string, usage?: TokenUsage): Promise<void> {
    await this.#end('completed', finishReason, undefined, usage);
  }

  async fail(error: unknown): Promise<void> {
    const normalized = normalizeExternalExecutorError(error, {
      executorId: this.metadata.executorId,
      observedResetAt: this.#observedResetAt,
      observedWindows: [...this.#observedWindows.values()],
    });
    await this.#end('failed', 'error', normalized);
  }

  async cancel(reason: unknown): Promise<void> {
    await this.#end('cancelled', 'cancelled', reason);
  }

  summary(): string {
    return this.#lastAssistantText;
  }

  toolCallId(remoteToolCallId: string): string {
    return `external:${encodeURIComponent(this.remoteSessionId)}:${remoteToolCallId}`;
  }

  async #messageDelta(
    event: Extract<ExternalExecutorEvent, { type: 'message.delta' }>,
  ): Promise<void> {
    if (event.role === 'user') {
      this.#userDelta(event);
      return;
    }
    if (event.messageId === undefined) this.losses.add('message_id_missing');
    const part = await this.#contentPart(event.content);
    if (part === undefined) {
      this.losses.add('unknown_update_dropped');
      return;
    }
    if (part.type === 'text' && part.attachment === undefined && part.resourceLink === undefined) {
      if (part.text.length === 0) return;
      const segment = this.#appendSegment('text', event.messageId, part.text);
      this.#lastAssistantText += part.text;
      await this.#dispatcher.dispatch(
        new AssistantDelta({
          turnId: this.turnId,
          step: 1,
          stepId: this.stepId,
          partId: segment.id,
          delta: part.text,
        }),
      );
      return;
    }
    this.#flushSegment();
    const partId = `${this.stepId}:part:${this.#partOrdinal++}`;
    this.#context.appendLoopEvent({
      type: 'content.part', stepUuid: this.stepId, part, uuid: partId,
      turnId: String(this.turnId), step: 1,
    });
    const delta = part.type === 'text' ? part.text : '';
    if (delta.length > 0) this.#lastAssistantText += delta;
    await this.#dispatcher.dispatch(
      new AssistantDelta({
        turnId: this.turnId,
        step: 1,
        stepId: this.stepId,
        partId,
        delta,
        part,
      }),
    );
  }

  async #thoughtDelta(
    event: Extract<ExternalExecutorEvent, { type: 'thought.delta' }>,
  ): Promise<void> {
    if (event.content.type !== 'text') {
      this.losses.add('unknown_update_dropped');
      return;
    }
    if (event.content.text.length === 0) return;
    if (event.messageId === undefined) this.losses.add('message_id_missing');
    const segment = this.#appendSegment('think', event.messageId, event.content.text);
    await this.#dispatcher.dispatch(
      new ThinkingDelta({
        turnId: this.turnId,
        step: 1,
        stepId: this.stepId,
        partId: segment.id,
        delta: event.content.text,
      }),
    );
  }

  async #contentPart(content: ExternalExecutorContent): Promise<ContentPart | undefined> {
    switch (content.type) {
      case 'text':
        return { type: 'text', text: content.text };
      case 'image':
        return this.#materializeMedia(content.data, content.mimeType, content.uri, 'image');
      case 'audio':
        return this.#materializeMedia(content.data, content.mimeType, undefined, 'audio');
      case 'resource_link': {
        const resourceLink: ResourceLinkMetadata = {
          uri: content.uri,
          name: content.name,
          mimeType: content.mimeType,
          size: content.size,
          title: content.title,
          description: content.description,
        };
        return {
          type: 'text',
          text: resourceLinkText(content.name, content.uri),
          resourceLink,
        };
      }
      case 'resource':
        if (content.resource.type === 'text') {
          return { type: 'text', text: content.resource.text, resourceLink: {
            uri: content.resource.uri,
            mimeType: content.resource.mimeType,
          } };
        }
        return this.#materializeMedia(
          content.resource.blob,
          content.resource.mimeType ?? 'application/octet-stream',
          content.resource.uri,
          'resource',
        );
      case 'diff':
      case 'terminal':
        return { type: 'text', text: stringifyKnownToolContent(content) };
      case 'opaque': {
        const detail = diagnosticPayload(content.payload);
        const suffix = detail === undefined ? '' : `${String.fromCodePoint(10)}${stringifyOutput(detail)}`;
        return { type: 'text', text: `[Unsupported external content: ${content.contentType}]${suffix}` };
      }
    }
  }

  async #toolContentParts(content: readonly unknown[] | undefined): Promise<readonly ContentPart[] | undefined> {
    if (content === undefined) return undefined;
    const parts: ContentPart[] = [];
    let diagnostic = false;
    let structured = false;
    for (const value of content) {
      const normalized = normalizeRawExternalContent(value);
      if (normalized === undefined) continue;
      diagnostic ||= normalized.type === 'opaque';
      structured ||= normalized.type === 'diff' || normalized.type === 'terminal';
      const part = await this.#contentPart(normalized);
      diagnostic ||= (normalized.type === 'image' || normalized.type === 'audio' ||
        (normalized.type === 'resource' && normalized.resource.type === 'blob')) &&
        part?.type === 'text' && part.attachment === undefined;
      if (part !== undefined) parts.push(part);
    }
    if (parts.length === 0) return undefined;
    return !diagnostic && !structured && parts.every((part) => part.type === 'text' && part.attachment === undefined && part.resourceLink === undefined)
      ? undefined : parts;
  }

  async #toolSnapshot(content: readonly unknown[]): Promise<string | readonly ContentPart[] | undefined> {
    const parts = await this.#toolContentParts(content);
    if (parts !== undefined) return parts;
    const summary = summarizeContent(content);
    return summary.length === 0 ? undefined : summary;
  }

  async #rawOutput(value: unknown): Promise<string | readonly ContentPart[] | undefined> {
    if (typeof value === 'string') return value;
    const values = Array.isArray(value) ? value : [value];
    const parts: ContentPart[] = [];
    for (const item of values) {
      const normalized = normalizeRawExternalContent(item);
      if (normalized === undefined) continue;
      const part = await this.#contentPart(normalized);
      if (part !== undefined) parts.push(part);
    }
    return parts.length === 0 ? undefined : parts;
  }

  async #materializeMedia(
    encoded: string,
    mimeType: string,
    sourceUri: string | undefined,
    kind: 'image' | 'audio' | 'resource',
  ): Promise<ContentPart> {
    const bytes = decodeAcpBase64(encoded);
    const mime = normalizeMimeType(mimeType);
    if (bytes === undefined) {
      this.losses.add('unknown_update_dropped');
      return { type: 'text', text: `[External ${kind} body unavailable: invalid base64]` };
    }
    if (this.#mediaStore === undefined) {
      this.losses.add('unknown_update_dropped');
      return { type: 'text', text: `[External ${kind} body unavailable: media storage is unavailable]` };
    }
    const hash = createHash('sha256').update(mime).update(String.fromCodePoint(0)).update(bytes).digest('hex');
    const fileId = `f_acp_${hash}`;
    const extension = mediaExtensionForMime(mime) ?? '.bin';
    const name = resourceName(sourceUri, extension);
    const path = await this.#mediaStore.materialize({
      fileId,
      size: bytes.length,
      name,
      mimeType: mime,
      stream: () => Readable.from([bytes]),
    }).catch(() => undefined);
    if (path === undefined) {
      this.losses.add('unknown_update_dropped');
      return { type: 'text', text: `[External ${kind} body unavailable: media storage rejected it]` };
    }
    const attachment: ContentPartAttachment = { fileId, mimeType: mime, size: bytes.length, name };
    const mediaKind = mediaKindForMime(mime);
    if (mediaKind === 'image') {
      return { type: 'image_url', imageUrl: {
        url: buildDaemonFileUrl(fileId), id: fileId, name, mimeType: mime, size: bytes.length, attachment,
      } };
    }
    if (mediaKind === 'audio') {
      return { type: 'audio_url', audioUrl: {
        url: buildDaemonFileUrl(fileId), id: fileId, name, mimeType: mime, size: bytes.length, attachment,
      } };
    }
    if (mediaKind === 'video') {
      return { type: 'video_url', videoUrl: {
        url: buildDaemonFileUrl(fileId), id: fileId, name, mimeType: mime, size: bytes.length, attachment,
      } };
    }
    return { type: 'text', text: resourceText(sourceUri), attachment };
  }

  #userDelta(event: Extract<ExternalExecutorEvent, { type: 'message.delta' }>): void {
    if (this.metadata.outboundPrompt === undefined) {
      this.losses.add('user_message_attribution_missing');
    }
    if (event.messageId === undefined) {
      this.losses.add('message_id_missing');
      this.losses.add('user_message_attribution_missing');
    }
    const text = externalContentText(event.content);
    const current = this.#userSegments.at(-1);
    if (current !== undefined && current.messageId === event.messageId) {
      current.text += text;
      return;
    }
    this.#userSegments.push({ messageId: event.messageId, text });
  }

  #appendSegment(kind: Segment['kind'], messageId: string | undefined, text: string): Segment {
    const current = this.#segment;
    if (current !== undefined && current.kind === kind && current.messageId === messageId) {
      current.text += text;
      return current;
    }
    this.#flushSegment();
    const segment = { id: `${this.stepId}:part:${this.#partOrdinal++}`, kind, messageId, text };
    this.#segment = segment;
    return segment;
  }

  #flushSegment(): void {
    const segment = this.#segment;
    if (segment === undefined) return;
    this.#segment = undefined;
    const part: ContentPart = segment.kind === 'text'
      ? { type: 'text', text: segment.text } : { type: 'think', think: segment.text };
    this.#context.appendLoopEvent({
      type: 'content.part', stepUuid: this.stepId, part, uuid: segment.id,
      turnId: String(this.turnId), step: 1,
    });
  }

  async #toolInputDelta(event: Extract<ExternalExecutorEvent, { type: 'tool.input.delta' }>): Promise<void> {
    this.#flushSegment();
    const previous = this.#toolInputs.get(event.toolIndex);
    const toolCallId = event.toolCallId ?? previous?.toolCallId;
    if (toolCallId === undefined) {
      await this.record({ type: 'unknown', updateType: 'tool_call_delta_chunk:missing_tool_call_id', payload: event });
      return;
    }
    if (this.#tools.get(toolCallId)?.terminal) return;
    const sameTool = previous?.toolCallId === toolCallId;
    const text = (sameTool ? previous.inputText : '') + (event.delta ?? '');
    const inputText = new StringDecoder('utf8').write(Buffer.from(text).subarray(0, MAX_BOUNDED_JSON_BYTES));
    if (inputText !== text) this.losses.add('tool_input_partial');
    const input = { toolCallId, name: event.name ?? (sameTool ? previous.name : undefined), inputText };
    this.#toolInputs.set(event.toolIndex, input);
    await this.#runtimeUpdate('tool_input', {
      toolCallId: this.toolCallId(toolCallId), stepId: this.stepId,
      name: input.name, inputText, truncated: inputText !== text,
    });
  }

  async #toolInteraction(event: Extract<ExternalExecutorEvent, { type: 'tool.interaction' }>): Promise<void> {
    await this.#runtimeUpdate('session', { interaction: event });
    const tool = this.#tools.get(event.toolCallId);
    if (tool === undefined || tool.terminal) return;
    const text = event.state === 'resolved' ? 'Interaction resolved'
      : event.kind === 'permission' ? 'Waiting for permission'
      : event.kind === 'plan_approval' ? 'Waiting for plan review'
      : 'Waiting for input';
    const update = { kind: 'status' as const, text, customData: { interaction: event.state, kind: event.kind } };
    await this.#runtimeUpdate('tool_progress', { toolCallId: tool.namespacedId, update });
    await this.#dispatcher.dispatch(new ToolProgress({ turnId: this.turnId, toolCallId: tool.namespacedId, update }));
  }

  async #toolCall(event: Extract<ExternalExecutorEvent, { type: 'tool.call' }>): Promise<void> {
    this.#flushSegment();
    if (this.#tools.has(event.toolCallId)) {
      await this.#toolUpdate({ ...event, type: 'tool.update' });
      return;
    }
    const namespacedId = this.toolCallId(event.toolCallId);
    const acp = this.metadata.protocol === 'acp-v1' ? mergeAcpToolState(undefined, event) : undefined;
    const tool: RecordedTool = {
      remoteId: event.toolCallId,
      namespacedId,
      title: event.title,
      kind: event.kind,
      status: event.status,
      rawInput: this.metadata.protocol === 'acp-v1' ? event.rawInput : boundedUnknown(event.rawInput),
      acp,
      outputSnapshot: acp !== undefined || event.content === undefined ? undefined : (await this.#toolSnapshot(event.content)) ?? null,
      terminal: false,
    };
    if (event.rawInput === undefined) this.losses.add('tool_input_partial');
    this.#tools.set(event.toolCallId, tool);
    this.#context.appendLoopEvent({
      type: 'tool.call',
      stepUuid: this.stepId,
      toolCallId: namespacedId,
      name: event.title,
      args: tool.rawInput,
      extras: boundedRecord({
        remoteToolCallId: event.toolCallId,
        display: externalToolDisplay(event),
        kind: event.kind,
        status: event.status,
        locations: event.locations,
      }),
      uuid: `${this.stepId}:tool:${event.toolCallId}`,
      turnId: String(this.turnId),
      step: 1,
    });
    await this.#dispatcher.dispatch(
      new ToolCallStarted({
        turnId: this.turnId,
        toolCallId: namespacedId,
        name: event.title,
        args: tool.rawInput,
        description: event.kind,
        display: tool.acp === undefined ? externalToolDisplay(event) : acpToolDisplay(tool.acp),
      }),
    );
    if (tool.acp !== undefined) await this.#acpToolUpdate(tool, event);
    else if (TERMINAL_TOOL_STATUSES.has(event.status ?? '')) {
      await this.#toolUpdate({ ...event, type: 'tool.update' });
    }
  }

  async #toolUpdate(event: Extract<ExternalExecutorEvent, { type: 'tool.update' }>): Promise<void> {
    this.#flushSegment();
    let tool = this.#tools.get(event.toolCallId);
    if (tool?.terminal === true && tool.acp === undefined) return;
    if (tool === undefined) {
      tool = {
        remoteId: event.toolCallId,
        namespacedId: this.toolCallId(event.toolCallId),
        title: event.title ?? event.kind ?? 'External tool',
        kind: event.kind,
        status: event.status,
        rawInput: boundedUnknown(event.rawInput),
        terminal: false,
      };
      await this.#toolCall({
        type: 'tool.call',
        toolCallId: event.toolCallId,
        title: tool.title,
        name: event.name,
        kind: event.kind,
        status: event.status,
        rawInput: event.rawInput,
        rawOutput: event.rawOutput,
        content: event.content,
        locations: event.locations,
      });
      tool = this.#tools.get(event.toolCallId)!;
      if (tool.acp !== undefined) {
        tool.acp.syntheticLabel = event.title === undefined;
        await this.#acpToolSnapshot(tool);
        return;
      }
      if (tool.terminal) return;
    }
    if (tool.acp !== undefined) {
      await this.#acpToolUpdate(tool, event);
      return;
    }
    if (event.title !== undefined) tool.title = event.title;
    if (event.kind !== undefined) tool.kind = event.kind;
    if (event.status !== undefined) tool.status = event.status;
    if (event.rawInput !== undefined) tool.rawInput = boundedUnknown(event.rawInput);
    if (event.content !== undefined) tool.outputSnapshot = (await this.#toolSnapshot(event.content)) ?? null;
    if (!TERMINAL_TOOL_STATUSES.has(event.status ?? '')) {
      await this.#dispatcher.dispatch(
        new ToolProgress({
          turnId: this.turnId,
          toolCallId: tool.namespacedId,
          update: {
            kind: 'status',
            text: event.status ?? summarizeContent(event.content),
            customData: boundedUnknown({
              title: event.title,
              kind: event.kind,
              locations: event.locations,
            }),
          },
        }),
      );
      return;
    }
    const isError = event.status === 'failed';
    let output: string | readonly ContentPart[];
    let summarized = false;
    if (event.rawOutput !== undefined) {
      const rawOutput = await this.#rawOutput(event.rawOutput);
      output = rawOutput ?? stringifyOutput(event.rawOutput);
      summarized = rawOutput === undefined;
    } else if (tool.outputSnapshot !== undefined) {
      output = tool.outputSnapshot ?? '';
      summarized = typeof output === 'string';
    } else {
      output = summarizeContent(event.content);
      summarized = true;
    }
    if (summarized) this.losses.add('tool_output_summary_only');
    const note = summarized
      ? 'External tool output summarized from external executor content'
      : undefined;
    this.#context.appendLoopEvent({
      type: 'tool.result',
      toolCallId: tool.namespacedId,
      result: {
        output,
        isError,
        note,
        errorCode: isError ? event.errorCode : undefined,
      },
      parentUuid: `${this.stepId}:tool:${event.toolCallId}`,
    });
    tool.terminal = true;
    await this.#dispatcher.dispatch(
      new ToolResultEvent({
        turnId: this.turnId,
        toolCallId: tool.namespacedId,
        output,
        note,
        isError,
        synthetic: true,
      }),
    );
  }

  async #acpToolUpdate(tool: RecordedTool, event: Extract<ExternalExecutorEvent, { type: 'tool.call' | 'tool.update' }>): Promise<void> {
    tool.acp = mergeAcpToolState(tool.acp, event);
    tool.title = tool.acp.title;
    tool.rawInput = tool.acp.rawInput;
    if (event.content?.length) tool.outputSnapshot = mergeToolSnapshot(tool.outputSnapshot, await this.#toolSnapshot(event.content));
    if (event.rawOutput !== undefined) {
      tool.outputSnapshot = mergeToolSnapshot(tool.outputSnapshot, await this.#rawOutput(event.rawOutput));
    }
    const terminal = ['completed', 'failed', 'cancelled'].includes(tool.acp.status ?? '');
    if (terminal && !tool.terminal) {
      const output = tool.outputSnapshot ?? (tool.acp.text || (tool.acp.rawOutput === undefined ? '' : JSON.stringify(tool.acp.rawOutput) ?? ''));
      const isError = tool.acp.status === 'failed';
      this.#context.appendLoopEvent({
        type: 'tool.result', toolCallId: tool.namespacedId,
        result: { output, isError, errorCode: isError && event.type === 'tool.update' ? event.errorCode : undefined },
        parentUuid: `${this.stepId}:tool:${tool.remoteId}`,
      });
      await this.#dispatcher.dispatch(new ToolResultEvent({ turnId: this.turnId, toolCallId: tool.namespacedId, output, isError }));
      tool.terminal = true;
    }
    await this.#acpToolSnapshot(tool);
  }

  async #acpToolSnapshot(tool: RecordedTool, state?: 'running' | 'done' | 'error' | 'interrupted', synthetic?: boolean): Promise<void> {
    const acp = tool.acp!;
    const payload = {
      turnId: this.turnId,
      stepId: this.stepId,
      toolCallId: tool.namespacedId,
      name: acp.title,
      input: acp.rawInput,
      display: acpToolDisplay(acp),
      output: {
        ...acpToolOutput(acp, this.remoteSessionId, tool.remoteId),
        content: Array.isArray(tool.outputSnapshot) ? tool.outputSnapshot : acp.content,
        rawOutput: Array.isArray(tool.outputSnapshot) ? tool.outputSnapshot : acp.rawOutput,
        text: Array.isArray(tool.outputSnapshot) ? tool.outputSnapshot.map((part) => part.type === 'text' ? part.text : '').filter(Boolean).join('\n') : acp.text,
        media: Array.isArray(tool.outputSnapshot) ? tool.outputSnapshot : [],
        synthetic,
      },
      state: state ?? (acp.status === 'completed' ? 'done' : acp.status === 'failed' ? 'error' : acp.status === 'cancelled' ? 'interrupted' : 'running'),
      synthetic,
    };
    const digest = executorToolDisplayDigest(payload);
    if (digest !== undefined && tool.lastDisplayDigest === digest) return;
    tool.lastDisplayDigest = digest;
    await this.#dispatcher.dispatch(new ExecutorToolDisplay(payload));
  }

  async #runtimeUpdate(
    kind: ExecutorRuntimeUpdate['kind'],
    value: unknown,
  ): Promise<void> {
    await this.#dispatcher.dispatch(
      new ExecutorRuntimeUpdate({ id: randomUUID(), turnId: this.turnId, executorId: this.metadata.executorId, kind, value }),
    );
  }

  async #end(
    reason: 'completed' | 'failed' | 'cancelled',
    finishReason?: string,
    error?: unknown,
    usage?: TokenUsage,
  ): Promise<void> {
    if (this.#ended) return;
    this.#ended = true;
    this.#notifyToolsSettled();
    this.#flushSegment();
    this.#commitUserSegments();
    for (const tool of this.#tools.values()) {
      if (tool.terminal) continue;
      if (tool.acp !== undefined) {
        const synthetic = reason === 'failed' && !tool.acp.content?.length && tool.acp.rawOutput === undefined;
        if (synthetic) tool.acp.text = 'External tool did not report a terminal result before the turn ended.';
        this.#context.appendLoopEvent({
          type: 'tool.result', toolCallId: tool.namespacedId,
          result: { output: tool.outputSnapshot ?? tool.acp.text, isError: synthetic },
          parentUuid: `${this.stepId}:tool:${tool.remoteId}`,
        });
        await this.#acpToolSnapshot(tool, synthetic ? 'error' : 'interrupted', synthetic);
        tool.terminal = true;
        continue;
      }
      const output = tool.outputSnapshot === undefined || tool.outputSnapshot === null
        ? 'External tool did not report a terminal result before the turn ended.'
        : tool.outputSnapshot;
      this.#context.appendLoopEvent({
        type: 'tool.result',
        toolCallId: tool.namespacedId,
        result: {
          output,
          isError: true,
        },
        parentUuid: `${this.stepId}:tool:${tool.remoteId}`,
      });
      await this.#dispatcher.dispatch(
        new ToolResultEvent({
          turnId: this.turnId,
          toolCallId: tool.namespacedId,
          output,
          isError: true,
          synthetic: true,
        }),
      );
    }
    await this.#dispatcher.dispatch(
      new ExecutorTurnMetadata({
        turnId: this.turnId,
        executorId: this.metadata.executorId,
        protocol: this.metadata.protocol,
        resumeMode: this.metadata.resumeMode,
        profileDelivery: this.metadata.profileDelivery,
        fidelity: this.losses.size === 0 ? 'full' : 'degraded',
        losses: [...this.losses].toSorted(),
      }),
    );
    if (reason === 'completed') {
      const context = {
        provider: this.metadata.provider,
        modelAlias: this.metadata.modelAlias,
        executorId: this.metadata.executorId,
      };
      this.#usage.record(
        this.metadata.model,
        usage ?? emptyUsage(),
        { type: 'turn', turnId: this.turnId, step: 1 },
        usage === undefined ? { ...context, usageKnown: false } : context,
      );
    }
    await this.#wire.flush();
    this.#context.appendLoopEvent(this.#session?.isPrivate?.() === true
      ? {
          type: 'step.end',
          uuid: this.stepId,
          turnId: String(this.turnId),
          step: 1,
          finishReason,
          rawFinishReason: finishReason,
        }
      : {
          type: 'step.end',
          uuid: this.stepId,
          turnId: String(this.turnId),
          step: 1,
          finishReason,
          usage,
          rawFinishReason: finishReason,
        });
    if (reason === 'completed') {
      await this.#dispatcher.dispatch(
        new TurnStepCompleted({
          turnId: this.turnId,
          step: 1,
          stepId: this.stepId,
          usage,
          finishReason,
          rawFinishReason: finishReason,
        }),
      );
    } else {
      await this.#dispatcher.dispatch(
        new TurnStepInterrupted({
          turnId: this.turnId,
          step: 1,
          stepId: this.stepId,
          reason: reason === 'cancelled' ? 'aborted' : 'error',
          message: error instanceof Error ? error.message : error === undefined ? undefined : stringifyOutput(error),
        }),
      );
    }
    await this.#dispatcher.dispatch(
      new TurnEnded({
        turnId: this.turnId,
        reason,
        error: reason === 'failed'
          ? toKimiErrorPayload(error ?? new Error('External executor failed'))
          : undefined,
        interruptReason: reason === 'failed' ? 'error' : reason === 'cancelled' ? 'aborted' : undefined,
      }),
    );
    await this.#wire.flush();
  }

  #commitUserSegments(): void {
    const segments = this.#userSegments.splice(0);
    for (const segment of segments) {
      if (segment.text.length === 0 || this.#suppressEcho(segment.text)) continue;
      const committed = segment.messageId === undefined ? undefined : this.#committedUsers.get(segment.messageId);
      if (committed !== undefined && segment.messageId !== undefined) {
        const text = committed.text + segment.text;
        const variant = preambleVariant(text, this.metadata.outboundPrompt, this.#prompt);
        const origin: PromptOrigin = variant === undefined
          ? committed.origin
          : { kind: 'injection', variant, ownerPromptId: this.#promptId };
        this.#committedUsers.set(segment.messageId, { text, origin });
        this.#appendUserMessage(segment.messageId, text, origin, false, segment.messageId);
        continue;
      }
      const variant = preambleVariant(segment.text, this.metadata.outboundPrompt, this.#prompt);
      const origin: PromptOrigin = variant === undefined
        ? { kind: 'unknown' }
        : { kind: 'injection', variant, ownerPromptId: this.#promptId };
      const messageId = segment.messageId ?? newMessageId();
      if (segment.messageId !== undefined) this.#committedUsers.set(segment.messageId, { text: segment.text, origin });
      this.#appendUserMessage(messageId, segment.text, origin, variant !== undefined, segment.messageId);
    }
  }

  #appendUserMessage(messageId: string, text: string, origin: PromptOrigin, place: boolean, providerMessageId?: string): void {
    const delivery: MessageDelivery = {
      deliveryId: newDeliveryId(),
      messageId,
      turnId: this.turnId,
      stepId: this.stepId,
      step: 1,
      deliveredAt: new Date().toISOString(),
      origin: deliveryOriginOf(origin),
      placement: place ? 'safety_boundary' : undefined,
    };
    this.#context.appendManaged({
      role: 'user',
      content: [{ type: 'text', text }],
      toolCalls: [],
      id: messageId,
      providerMessageId,
      origin,
    }, delivery);
  }

  #suppressEcho(text: string): boolean {
    if (!this.#outboundEchoSuppressed && this.metadata.outboundPrompt !== undefined && text === this.metadata.outboundPrompt) {
      this.#outboundEchoSuppressed = true;
      return true;
    }
    if (!this.#promptEchoSuppressed && this.#prompt.length > 0 && text === this.#prompt) {
      this.#promptEchoSuppressed = true;
      return true;
    }
    const index = this.#expectedUserEchoes.findIndex(echo => echo.text === text);
    if (index >= 0) {
      this.#expectedUserEchoes.splice(index, 1);
      return true;
    }
    return false;
  }
}

function preambleVariant(text: string, outbound: string | undefined, prompt: string): string | undefined {
  if (outbound === undefined || text.length === 0 || text === outbound || text === prompt) return undefined;
  const separated = `\n\n${prompt}`;
  const head = prompt.length === 0 ? ''
    : outbound.endsWith(separated) ? outbound.slice(0, -separated.length)
      : outbound.endsWith(prompt) ? outbound.slice(0, -prompt.length)
        : '';
  if (head.length === 0 || !head.includes(text)) return undefined;
  const labeled = /^\[Kiki ([^\]]+)\]\n/.exec(text);
  if (labeled?.[1] !== undefined) return labeled[1];
  if (text.includes('<system-reminder>')) return 'system_reminder';
  return undefined;
}

export function externalToolDisplay(event: Extract<ExternalExecutorEvent, { type: 'tool.call' }>): ToolInputDisplay {
  const projected = projectExternalToolDisplay({
    name: event.name,
    title: event.title,
    kind: event.kind,
    rawInput: event.rawInput,
    content: event.content,
    locations: event.locations,
    summary: event.title,
    titleFallback: true,
  });
  if (projected.kind !== 'generic') return projected;
  const detail = projected.detail;
  if (typeof detail === 'object' && detail !== null && !Array.isArray(detail)) {
    const record = detail as Readonly<Record<string, unknown>>;
    if (Array.isArray(record['diffs']) || Array.isArray(record['paths'])) return projected;
  }
  const input = objectOf(event.rawInput);
  if (input?.['truncated'] === true || externalToolKindConflicts({ name: event.name, title: event.title, kind: event.kind })) {
    return { kind: 'generic', summary: event.title, detail: boundedUnknown({ kind: event.kind, locations: event.locations }) };
  }
  return legacyExternalToolDisplay(event);
}

function legacyExternalToolDisplay(event: Extract<ExternalExecutorEvent, { type: 'tool.call' }>): ToolInputDisplay {
  const input = objectOf(event.rawInput);
  const location = objectOf(event.locations?.[0]);
  const change = Array.isArray(event.rawInput) ? objectOf(event.rawInput[0]) : undefined;
  const path = stringOf(location?.['path']) ?? stringOf(input?.['path']) ?? stringOf(input?.['file_path'])
    ?? stringOf(change?.['path']);
  const command = stringOf(input?.['command']) ?? stringOf(input?.['cmd']);
  if (event.kind === 'execute' || event.kind === 'command') return { kind: 'command', command: command ?? event.title };
  if (event.kind === 'search' || event.kind === 'webSearch') {
    return { kind: 'search', query: stringOf(input?.['query']) ?? event.title };
  }
  if (event.kind === 'collabAgentToolCall' || event.kind === 'subAgentActivity') {
    return { kind: 'agent_call', agent_name: stringOf(input?.['agent']) ?? stringOf(input?.['recipient']) ?? event.title,
      prompt: stringOf(input?.['prompt']) ?? stringOf(input?.['message']) ?? event.title };
  }
  if (event.kind === 'fetch') {
    const url = stringOf(input?.['url']);
    if (url !== undefined) return { kind: 'url_fetch', url };
  }
  if (path !== undefined) {
    if (event.kind === 'read') return { kind: 'file_io', operation: 'read', path };
    if (event.kind === 'edit' || event.kind === 'delete' || event.kind === 'move' || event.kind === 'file') {
      const diff = event.content?.map((item) => objectOf(item)).find((item) => item?.['type'] === 'diff');
      const before = stringOf(diff?.['oldText']);
      const after = stringOf(diff?.['newText']);
      if (before !== undefined && after !== undefined) return { kind: 'diff', path, before, after };
      return { kind: 'file_io', operation: 'edit', path };
    }
  }
  return { kind: 'generic', summary: event.title,
    detail: boundedUnknown({ kind: event.kind, locations: event.locations }) };
}

function externalContentText(content: ExternalExecutorContent): string {
  switch (content.type) {
    case 'text':
      return content.text;
    case 'image':
      return `[External image: ${content.mimeType}]`;
    case 'audio':
      return `[External audio: ${content.mimeType}]`;
    case 'resource_link':
      return resourceLinkText(content.name, content.uri);
    case 'resource':
      return content.resource.type === 'text'
        ? content.resource.text
        : `[External resource body: ${content.resource.mimeType ?? 'application/octet-stream'}]`;
    case 'diff':
    case 'terminal':
      return stringifyKnownToolContent(content);
    case 'opaque': {
      const detail = diagnosticPayload(content.payload);
      return `[External content: ${content.contentType}]${detail === undefined ? '' : ` ${stringifyOutput(detail)}`}`;
    }
  }
}

function normalizeRawExternalContent(value: unknown): ExternalExecutorContent | undefined {
  const candidate = objectOf(value);
  const block = objectOf(candidate?.['content']) ?? candidate;
  if (block === undefined) return undefined;
  const type = stringOf(block['type']);
  if (type === 'text') {
    const text = stringOf(block['text']);
    return text === undefined ? undefined : { type, text };
  }
  if (type === 'image') {
    const mimeType = stringOf(block['mimeType']);
    const data = stringOf(block['data']);
    return mimeType === undefined || data === undefined ? undefined : {
      type, mimeType, data, uri: stringOf(block['uri']),
    };
  }
  if (type === 'audio') {
    const mimeType = stringOf(block['mimeType']);
    const data = stringOf(block['data']);
    return mimeType === undefined || data === undefined ? undefined : { type, mimeType, data };
  }
  if (type === 'diff') {
    const path = stringOf(block['path']);
    const newText = stringOf(block['newText']);
    const oldTextValue = block['oldText'];
    const oldText = oldTextValue === null ? null : stringOf(oldTextValue);
    if (path === undefined || newText === undefined || oldTextValue !== undefined && oldTextValue !== null && oldText === undefined) {
      return { type: 'opaque', contentType: type, payload: diagnosticPayload(block) };
    }
    return {
      type,
      path: redactMemorySecrets(path),
      oldText: oldText === null || oldText === undefined ? oldText : redactMemorySecrets(oldText),
      newText: redactMemorySecrets(newText),
      meta: block['_meta'] === undefined || block['_meta'] === null ? undefined : diagnosticPayload(block['_meta']),
    };
  }
  if (type === 'terminal') {
    const terminalId = stringOf(block['terminalId']);
    if (terminalId === undefined) return { type: 'opaque', contentType: type, payload: diagnosticPayload(block) };
    const output = stringOf(block['output']) ?? stringOf(block['text']);
    return {
      type,
      terminalId: redactMemorySecrets(terminalId),
      output: output === undefined ? undefined : redactMemorySecrets(output),
      meta: block['_meta'] === undefined || block['_meta'] === null ? undefined : diagnosticPayload(block['_meta']),
    };
  }
  if (type === 'resource_link') {
    const uri = stringOf(block['uri']);
    if (uri === undefined) return undefined;
    return {
      type,
      uri,
      name: stringOf(block['name']),
      mimeType: stringOf(block['mimeType']),
      size: numberOf(block['size']),
      description: stringOf(block['description']),
      title: stringOf(block['title']),
    };
  }
  if (type === 'resource') {
    const resource = objectOf(block['resource']);
    const uri = stringOf(resource?.['uri']);
    if (resource === undefined || uri === undefined) return undefined;
    const mimeType = stringOf(resource['mimeType']);
    const text = stringOf(resource['text']);
    if (text !== undefined) return { type, resource: { type: 'text', uri, text, mimeType } };
    const blob = stringOf(resource['blob']);
    if (blob !== undefined) return { type, resource: { type: 'blob', uri, blob, mimeType } };
    return { type: 'opaque', contentType: type, payload: diagnosticPayload(block) };
  }
  if (type === undefined) return undefined;
  return { type: 'opaque', contentType: type, payload: diagnosticPayload(block) };
}

function decodeAcpBase64(value: string): Buffer | undefined {
  const compact = value.replaceAll(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return undefined;
  const bytes = Buffer.from(compact, 'base64');
  const canonical = bytes.toString('base64');
  if (canonical !== compact && canonical.replace(/=+$/, '') !== compact) return undefined;
  return bytes;
}

function normalizeMimeType(value: string): string {
  const mime = value.split(';', 1)[0]!.trim().toLowerCase();
  return mime.length === 0 ? 'application/octet-stream' : mime;
}

function resourceName(uri: string | undefined, extension: string): string {
  if (uri !== undefined) {
    const withoutQuery = uri.split(/[?#]/, 1)[0]!;
    const last = withoutQuery.slice(Math.max(withoutQuery.lastIndexOf('/'), withoutQuery.lastIndexOf('\\')) + 1);
    if (/^[A-Za-z0-9._-]{1,128}$/.test(last)) return last;
  }
  return `external-resource${extension}`;
}

function resourceLinkText(name: string | undefined, uri: string): string {
  return `[External resource: ${name ?? uri} (${uri})]`;
}

function resourceText(uri: string | undefined): string {
  return uri === undefined ? '[Embedded external resource]' : `[Embedded external resource: ${uri}]`;
}

function stringifyKnownToolContent(
  content: Extract<ExternalExecutorContent, { type: 'diff' | 'terminal' }>,
): string {
  const value = content.type === 'diff'
    ? { type: 'diff', path: content.path, oldText: content.oldText, newText: content.newText, _meta: content.meta }
    : { type: 'terminal', terminalId: content.terminalId, output: content.output, _meta: content.meta };
  try {
    const json = JSON.stringify(value);
    return json === undefined ? Object.prototype.toString.call(value) : json;
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function boundedRecord(value: Record<string, unknown>): Record<string, unknown> {
  return boundedUnknown(value) as Record<string, unknown>;
}

function boundedUnknown(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return Object.prototype.toString.call(value);
    if (Buffer.byteLength(json, 'utf8') <= MAX_BOUNDED_JSON_BYTES) return JSON.parse(json) as unknown;
    return { truncated: true, preview: sliceUtf16(json, 0, MAX_BOUNDED_JSON_BYTES) };
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function diagnosticPayload(value: unknown): unknown {
  if (value === undefined) return undefined;
  const scrub = (input: unknown): unknown => {
    if (typeof input === 'string') return redactMemorySecrets(input);
    if (Array.isArray(input)) return input.map(scrub);
    if (input !== null && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input).map(([key, item]) => [key,
        /credential|private.?key|signature/i.test(key) ? '[REDACTED]' : scrub(item)]));
    }
    return input;
  };
  try {
    const sanitized = scrub(redactCtx({ payload: value })['payload']);
    const json = JSON.stringify(sanitized);
    if (json === undefined) return undefined;
    if (Buffer.byteLength(json) <= 8192) return sanitized;
    return { truncated: true, preview: new StringDecoder('utf8').write(Buffer.from(json).subarray(0, 8192)) };
  } catch {
    return { unavailable: true };
  }
}

function summarizeContent(content: readonly unknown[] | undefined): string {
  if (content === undefined || content.length === 0) return '';
  const texts: string[] = [];
  for (const item of content) {
    const record = objectOf(item);
    const nested = objectOf(record?.['content']);
    const text = stringOf(nested?.['text']) ?? stringOf(record?.['text']);
    if (text !== undefined) texts.push(text);
  }
  if (texts.length > 0) return texts.join('\n');
  return stringifyOutput(content);
}

function stringifyOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? Object.prototype.toString.call(value) : sliceUtf16(json, 0, MAX_BOUNDED_JSON_BYTES);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function objectOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function executorToolDisplayDigest(payload: unknown): string | undefined {
  try {
    return createHash('sha256').update(canonicalJson(payload)).digest('hex');
  } catch {
    return undefined;
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).toSorted();
  const entries: string[] = [];
  for (const key of keys) {
    const item = record[key];
    if (item === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
  }
  return `{${entries.join(',')}}`;
}
