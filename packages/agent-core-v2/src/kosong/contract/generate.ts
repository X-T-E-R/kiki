import { toolCallIngress } from './toolCallIngress';
import { APIEmptyResponseError, APITimeoutError, createAbortError, isAbortError, noteConfirmedRequestExecution, noteExecutedRequestDelivery, readProviderEventErrorCode } from './errors';
import { attachErrorDetails, Error2 } from '#/_base/errors/errors';
import type { StreamTapAbortControl } from './extensionHooks';
import { LLM_EXTENSION_ERROR_CODES } from './extensionErrors';
import { attachStreamDiagnostics, type StreamDiagnostics } from './streamDiagnostics';
import {
  isContentPart,
  isToolCall,
  isToolCallPart,
  isVacuousContentPart,
  mergeInPlace,
  type Message,
  type StreamedMessagePart,
  type ThinkPart,
  type ToolCall,
} from './message';
import type { ChatProvider, FinishReason, GenerateOptions, StreamedMessage } from './provider';
import type { Tool } from './tool';
import type { TokenUsage } from './usage';
import type { NativeServerToolUsageEnvelope } from './nativeTools';

type StoredToolCall = Omit<ToolCall, '_streamIndex'>;

export interface GenerateResult {
  readonly id: string | null;
  readonly message: Message;
  readonly usage: TokenUsage | null;
  readonly serverToolUsage?: NativeServerToolUsageEnvelope;
  readonly observedReplayScope?: string;
  readonly hostedToolExecuted?: boolean;
  readonly finishReason: FinishReason | null;
  readonly rawFinishReason: string | null;
  readonly traceId?: string | null;
  readonly diagnostics?: StreamDiagnostics;
  readonly completionAuthority?: 'normal';
}

export interface GenerateFailureFacts {
  readonly message: Message;
  readonly usage: TokenUsage | null;
}

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 1_800_000;

const THINKING_ONLY_STOP_CODE = 'antigravity_thinking_only';
const generateFailureFacts = new WeakMap<object, GenerateFailureFacts>();
const generateFailureUsage = new WeakMap<object, TokenUsage>();
const generateContinuationTokens = new WeakMap<object, string>();

export function readGenerateContinuationToken(error: unknown): string | undefined {
  let current = error;
  while (typeof current === 'object' && current !== null) {
    const token = generateContinuationTokens.get(current);
    if (token !== undefined) return token;
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}

/** Provider-reported usage retained on a failed attempt without exposing response content. */
export function readGenerateFailureUsage(error: unknown): TokenUsage | undefined {
  let current = error;
  while (typeof current === 'object' && current !== null) {
    const usage = generateFailureUsage.get(current);
    if (usage !== undefined) return usage;
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}

/** The locally observed message and usage of a stream that already produced output
 *  before its provider reported a clean thinking-only stop. Content stays out of the
 *  error and its payload; only a caller recovering this exact failure may read it. */
export function readGenerateFailureFacts(error: unknown): GenerateFailureFacts | undefined {
  let current = error;
  while (typeof current === 'object' && current !== null) {
    const facts = generateFailureFacts.get(current);
    if (facts !== undefined) return facts;
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}

export interface GenerateCallbacks {
  onMessagePart?: (part: StreamedMessagePart) => void | Promise<void>;
  onToolCall?: (toolCall: ToolCall) => void | Promise<void>;
}

export async function generate(
  provider: ChatProvider,
  systemPrompt: string,
  tools: Tool[],
  history: Message[],
  callbacks?: GenerateCallbacks,
  options?: GenerateOptions,
): Promise<GenerateResult> {
  const message: Message = { role: 'assistant', content: [], toolCalls: [] };
  let pendingPart: StreamedMessagePart | null = null;
  let deferredThink: ThinkPart | null = null;

  const toolCallIndexMap = new Map<number | string, number>();
  const toolCallOrder = new Map<string, number>();

  const flushPending = (): void => {
    if (pendingPart !== null) {
      flushPart(message, pendingPart, toolCallIndexMap);
      pendingPart = null;
    }
    if (deferredThink !== null) {
      message.content.push(deferredThink);
      deferredThink = null;
    }
  };

  if (options?.signal?.aborted) {
    throw createAbortError();
  }

  let wireTools: Tool[] | undefined = tools.some((tool) => tool.deferred === true)
    ? tools.filter((tool) => tool.deferred !== true)
    : tools;

  options?.onRequestStart?.();
  const idleTimeoutMs = resolveStreamIdleTimeoutMs(options?.streamIdleTimeoutMs);
  const watchdog = idleTimeoutMs === undefined ? undefined : new StreamIdleWatchdog(idleTimeoutMs);
  const effectiveSignal =
    watchdog === undefined
      ? options?.signal
      : options?.signal === undefined
        ? watchdog.signal
        : AbortSignal.any([options.signal, watchdog.signal]);
  const providerOptions: GenerateOptions | undefined =
    watchdog === undefined
      ? options
      : {
          ...options,
          signal: effectiveSignal,
          onNativeActivity: () => {
            watchdog.arm();
            options?.onNativeActivity?.();
          },
        };
  let stream: StreamedMessage;
  try {
    watchdog?.arm();
    const pendingStream = provider.generate(systemPrompt, wireTools, history, providerOptions);
    stream = watchdog === undefined ? await pendingStream : await Promise.race([pendingStream, watchdog.promise]);
  } catch (error) {
    watchdog?.dispose();
    const resolvedError =
      watchdog?.timedOut === true && options?.signal?.aborted !== true
        ? watchdog.timeoutError
        : error;
    if (typeof resolvedError === 'object' && resolvedError !== null && options?.googleContinuationToken !== undefined &&
      !isAbortError(resolvedError) && readGenerateContinuationToken(resolvedError) === undefined) {
      generateContinuationTokens.set(resolvedError, options.googleContinuationToken);
    }
    throw resolvedError;
  }
  systemPrompt = '';
  tools = [];
  history = [];
  wireTools = undefined;
  let cancellation: Promise<void> | undefined;
  const onAbort = (): void => {
    cancellation ??= cancelStream(stream).catch(() => undefined);
  };
  effectiveSignal?.addEventListener('abort', onAbort, { once: true });
  if (effectiveSignal?.aborted) onAbort();
  if (watchdog !== undefined) {
    stream.setIdleActivityCallback?.(() => {
      watchdog.arm();
      options?.onNativeActivity?.();
    });
  }
  let messageCommitted = false;
  try {
    if (stream.traceId !== undefined) {
      options?.onTraceId?.(stream.traceId);
    }

    await throwIfAborted(options?.signal);

    let serverDecodeMs = 0;
    let clientConsumeMs = 0;
    let firstPartAt: number | undefined;
    let lastResumeAt = 0;
    const taps = options?.streamTaps;
    const tapControl = taps !== undefined && taps.length > 0 ? new RecoveryTapControl() : undefined;
    const watchedStream = watchdog === undefined ? stream : watchStreamWithIdleTimeout(stream, watchdog);

    for await (const part of toolCallIngress(watchedStream, options?.toolCallIngress, undefined, toolCallOrder)) {
      const arrivedAt = Date.now();
      if (firstPartAt === undefined) {
        firstPartAt = arrivedAt;
      } else {
        serverDecodeMs += arrivedAt - lastResumeAt;
      }

      try {
        await throwIfAborted(options?.signal);

        const onPart = callbacks?.onMessagePart;
        if (tapControl !== undefined) {
          const observed = deepCopyPart(part);
          freezeTapPart(observed);
          for (let index = 0; index < taps!.length; index++) {
            taps![index]!(observed, tapControl);
            if (tapControl.failure !== undefined) {
              onAbort();
              noteExecutedRequestDelivery(tapControl.failure);
              throw tapControl.failure;
            }
          }
          if (onPart !== undefined) await onPart(observed);
          await throwIfAborted(options?.signal);
        } else if (onPart !== undefined) {
          await onPart(deepCopyPart(part));
          await throwIfAborted(options?.signal);
        }

        if (
          isToolCallPart(part) &&
          part.index !== undefined &&
          !isPendingToolCallAtIndex(pendingPart, part.index)
        ) {
          const arrayIdx = toolCallIndexMap.get(part.index);
          if (arrayIdx !== undefined) {
            const target = message.toolCalls[arrayIdx];
            if (target !== undefined && part.argumentsPart !== null) {
              target.arguments =
                target.arguments === null
                  ? part.argumentsPart
                  : target.arguments + part.argumentsPart;
            }
            continue;
          }
        }

        if (part.type === 'text' && deferredThink !== null && isVacuousContentPart(deferredThink)) {
          deferredThink = null;
        }
        if (deferredThink !== null && part.type === 'think' && mergeInPlace(deferredThink, part)) {
          continue;
        }
        if (deferredThink !== null) flushPending();
        if (pendingPart === null) {
          pendingPart = part;
        } else if (pendingPart.type === 'text' && part.type === 'think' && isVacuousContentPart(part)) {
          deferredThink = structuredClone(part);
        } else if (!mergeInPlace(pendingPart, part)) {
          flushPending();
          pendingPart = part;
        }
      } finally {
        lastResumeAt = Date.now();
        clientConsumeMs += lastResumeAt - arrivedAt;
      }
    }

    await throwIfAborted(options?.signal);
    if (firstPartAt !== undefined) {
      serverDecodeMs += Date.now() - lastResumeAt;
    }
    options?.onStreamEnd?.(
      firstPartAt === undefined ? undefined : { serverDecodeMs, clientConsumeMs },
    );

    flushPending();
    orderToolCalls(message.toolCalls, toolCallIndexMap, stream.canonicalToolCallOrder, toolCallOrder);
    if (stream.finalizeNativeOutput !== undefined) {
      await throwIfAborted(effectiveSignal);
      await stream.finalizeNativeOutput(message, {
        materializeMedia: options?.materializeNativeMedia,
        signal: effectiveSignal,
        onPart: callbacks?.onMessagePart,
      });
    }
    if (stream.rawFinishReason === 'MALFORMED_FUNCTION_CALL') {
      throw new APIEmptyResponseError('The provider returned a malformed function call.', {
        finishReason: stream.finishReason,
        rawFinishReason: stream.rawFinishReason,
      });
    }
    const diagnostics = stream.diagnostics;
    const normallyCompleted = stream.finishReason === 'completed' && (
      diagnostics === undefined || (
        diagnostics.endSource === 'terminal' && diagnostics.terminalStatus === 'completed'
      )
    );
    const googleContinuation = stream.rawFinishReason === 'CONTINUATION';
    const hasNativeArtifacts = stream.hasNativeArtifacts === true;
    if (!googleContinuation && !normallyCompleted && !hasNativeArtifacts && message.content.length === 0 && message.toolCalls.length === 0) {
      throw new APIEmptyResponseError(
        'The API returned an empty response (no content, no tool calls).' +
          formatFinishReasonHint(stream) +
          ` Provider: ${provider.name}, model: ${provider.modelName}`,
        {
          finishReason: stream.finishReason,
          rawFinishReason: stream.rawFinishReason,
        },
      );
    }

    const hasThink = message.content.some((p) => p.type === 'think');
    const hasText = message.content.some((p) => p.type === 'text' && p.text.trim().length > 0);
    const hasMedia = message.content.some(
      (p) => p.type === 'image_url' || p.type === 'audio_url' || p.type === 'video_url',
    );
    const hasToolCalls = message.toolCalls.length > 0;

    const blockedThinking = stream.thinkingOnlyRecoveryBlocked === true && message.content.some(part => part.type === 'think' && !isVacuousContentPart(part));
    if (!googleContinuation && (!normallyCompleted || blockedThinking) && hasThink && !hasText && !hasMedia && !hasNativeArtifacts && !hasToolCalls) {
      throw new APIEmptyResponseError(
        'The API returned a response containing only thinking content ' +
          'without any text or tool calls. This usually indicates the ' +
          'stream was interrupted or the output token budget was exhausted ' +
          'during reasoning.' +
          formatFinishReasonHint(stream) +
          ` Provider: ${provider.name}, model: ${provider.modelName}`,
        {
          finishReason: stream.finishReason,
          rawFinishReason: stream.rawFinishReason,
        },
      );
    }

    if (callbacks?.onToolCall !== undefined) {
      for (const toolCall of message.toolCalls) {
        await throwIfAborted(options?.signal);
        await callbacks.onToolCall(toolCall);
      }
    }

    await throwIfAborted(options?.signal);
    stream.commitMessage?.(message);
    messageCommitted = true;
    if (stream.observedReplayScope !== undefined) {
      options?.onObservedReplayScope?.(stream.observedReplayScope);
    }

    let result: GenerateResult = {
      id: stream.id,
      message,
      usage: stream.usage,
      finishReason: stream.finishReason,
      rawFinishReason: stream.rawFinishReason,
      completionAuthority: stream.completionAuthority,
    };
    if (stream.serverToolUsage !== undefined) result = { ...result, serverToolUsage: stream.serverToolUsage };
    if (stream.observedReplayScope !== undefined) result = { ...result, observedReplayScope: stream.observedReplayScope };
    if (stream.hostedToolExecuted === true) result = { ...result, hostedToolExecuted: true };
    if (stream.diagnostics !== undefined) result = { ...result, diagnostics: stream.diagnostics };
    if (stream.traceId !== undefined) {
      return { ...result, traceId: stream.traceId };
    }
    return result;
  } catch (error) {
    watchdog?.dispose();
    const resolvedError =
      watchdog?.timedOut === true && options?.signal?.aborted !== true
        ? watchdog.timeoutError
        : error;
    flushPending();
    orderToolCalls(message.toolCalls, toolCallIndexMap, stream.canonicalToolCallOrder, toolCallOrder);
    if (stream.hostedToolExecuted) {
      noteConfirmedRequestExecution(resolvedError);
      attachErrorDetails(resolvedError, { server_tool_executed: true });
    }
    if (stream.thinkingOnlyRecoveryBlocked === true) attachErrorDetails(resolvedError, { retry: false });
    if (typeof resolvedError === 'object' && resolvedError !== null && stream.usage !== null) generateFailureUsage.set(resolvedError, stream.usage);
    if (typeof resolvedError === 'object' && resolvedError !== null && stream.continuationToken !== undefined && !isAbortError(resolvedError)) {
      generateContinuationTokens.set(resolvedError, stream.continuationToken);
    }
    recordThinkingOnlyFacts(resolvedError, message, stream);
    if (!isAbortError(resolvedError) && readGenerateFailureFacts(resolvedError) === undefined &&
      (message.toolCalls.length > 0 || message.content.some(part => !isVacuousContentPart(part)))) {
      noteExecutedRequestDelivery(resolvedError);
    }
    throw attachStreamDiagnostics(resolvedError, stream.diagnostics, isAbortError(resolvedError));
  } finally {
    if (!messageCommitted) {
      stream.discardMessage?.();
    }
    watchdog?.dispose();
    effectiveSignal?.removeEventListener('abort', onAbort);
    await cancellation;
  }
}

function resolveStreamIdleTimeoutMs(explicit: number | undefined): number | undefined {
  if (explicit !== undefined) {
    return Number.isFinite(explicit) && explicit > 0 ? explicit : undefined;
  }
  const rawEnv = process.env['KIKI_LLM_STREAM_IDLE_TIMEOUT_MS'];
  if (rawEnv !== undefined && rawEnv.trim().length > 0) {
    const parsed = Number(rawEnv);
    if (parsed === 0) return undefined;
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

class StreamIdleWatchdog {
  private readonly controller = new AbortController();
  private readonly timeoutPromise: Promise<never>;
  private rejectTimeout!: (error: APITimeoutError) => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private _timedOut = false;
  private _timeoutError: APITimeoutError | undefined;

  constructor(private readonly timeoutMs: number) {
    this.timeoutPromise = new Promise<never>((_resolve, reject) => {
      this.rejectTimeout = reject;
    });
    void this.timeoutPromise.catch(() => undefined);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get promise(): Promise<never> {
    return this.timeoutPromise;
  }

  get timedOut(): boolean {
    return this._timedOut;
  }

  get timeoutError(): APITimeoutError {
    return (
      this._timeoutError ??
      new APITimeoutError(
        `LLM stream idle timeout after ${this.timeoutMs}ms without a decoded model event.`,
      )
    );
  }

  arm(): void {
    if (this.disposed || this._timedOut) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.disposed || this._timedOut) return;
      this._timedOut = true;
      const err = new APITimeoutError(
        `LLM stream idle timeout after ${this.timeoutMs}ms without a decoded model event.`,
      );
      this._timeoutError = err;
      this.controller.abort(err);
      this.rejectTimeout(err);
    }, this.timeoutMs);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

async function* watchStreamWithIdleTimeout(
  stream: AsyncIterable<StreamedMessagePart>,
  watchdog: StreamIdleWatchdog,
): AsyncIterable<StreamedMessagePart> {
  const iterator = stream[Symbol.asyncIterator]();
  try {
    while (true) {
      watchdog.arm();
      const next = await Promise.race([iterator.next(), watchdog.promise]);
      if (next.done) return;
      watchdog.arm();
      yield next.value;
    }
  } finally {
    if (watchdog.timedOut) {
      void iterator.return?.().catch(() => undefined);
    }
  }
}

class RecoveryTapControl implements StreamTapAbortControl {
  failure: Error2 | undefined;

  abortForRecovery(reason: Parameters<StreamTapAbortControl['abortForRecovery']>[0]): void {
    this.failure ??= new Error2(LLM_EXTENSION_ERROR_CODES.STREAM_TAP_RECOVERY_ABORT,
      `Stream stopped for recovery by plugin '${reason.pluginId}'.`, { details: { ...reason, retry: false } });
  }
}

function freezeTapPart(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value) || ArrayBuffer.isView(value)) return;
  Object.freeze(value);
  for (const key in value) {
    if (Object.hasOwn(value, key)) freezeTapPart((value as Record<string, unknown>)[key]);
  }
}

function recordThinkingOnlyFacts(
  error: unknown,
  message: Message,
  stream: StreamedMessage,
): void {
  if (typeof error !== 'object' || error === null) return;
  if (readProviderEventErrorCode(error) !== THINKING_ONLY_STOP_CODE || stream.thinkingOnlyRecoveryBlocked) return;
  if (stream.finishReason !== null && stream.finishReason !== 'completed') return;
  const hasThinking = message.content.some((part) =>
    part.type === 'think' && (part.think.trim().length > 0 || (part.encrypted?.length ?? 0) > 0 || (part.redacted?.length ?? 0) > 0));
  const hasOtherOutput = message.toolCalls.length > 0 ||
    message.content.some((part) => part.type !== 'think' && !isVacuousContentPart(part));
  if (!hasThinking || hasOtherOutput) return;
  generateFailureFacts.set(error, { message, usage: stream.usage });
}

async function cancelStream(stream: StreamedMessage): Promise<void> {
  await stream.cancel?.();
}

async function throwIfAborted(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw createAbortError();
}

function isPendingToolCallAtIndex(
  pending: StreamedMessagePart | null,
  index: number | string,
): pending is ToolCall {
  return pending !== null && isToolCall(pending) && pending._streamIndex === index;
}

function orderToolCalls(
  toolCalls: ToolCall[],
  toolCallIndexMap: ReadonlyMap<number | string, number>,
  canonicalOrder: readonly (string | number)[] | undefined,
  toolCallOrder: ReadonlyMap<string, number>,
): void {
  if (toolCalls.length < 2) return;
  if (canonicalOrder !== undefined && canonicalOrder.length > 0) {
    const rankByCall = new Map<ToolCall, number>();
    for (let rank = 0; rank < canonicalOrder.length; rank += 1) {
      const ordinal = toolCallIndexMap.get(canonicalOrder[rank]!);
      if (ordinal === undefined) continue;
      const call = toolCalls[ordinal];
      if (call !== undefined && !rankByCall.has(call)) {
        rankByCall.set(call, rank);
      }
    }
    if (rankByCall.size > 0) {
      toolCalls.sort(
        (a, b) =>
          (rankByCall.get(a) ?? Number.MAX_SAFE_INTEGER) -
          (rankByCall.get(b) ?? Number.MAX_SAFE_INTEGER) ||
          (toolCallOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (toolCallOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
      return;
    }
  }
  if (toolCallOrder.size === 0) return;
  toolCalls.sort(
    (a, b) =>
      (toolCallOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (toolCallOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
}

function flushPart(
  message: Message,
  part: StreamedMessagePart,
  toolCallIndexMap: Map<number | string, number>,
): void {
  if (isContentPart(part)) {
    message.content.push(part);
    return;
  }
  if (isToolCall(part)) {
    const streamIndex = part._streamIndex;
    const stored: StoredToolCall = {
      type: 'function',
      id: part.id,
      name: part.name,
      arguments: part.arguments,
      extras: part.extras,
    };
    const ordinal = message.toolCalls.length;
    message.toolCalls.push(stored as ToolCall);
    if (streamIndex !== undefined) {
      toolCallIndexMap.set(streamIndex, ordinal);
    }
  }
}

function formatFinishReasonHint(stream: StreamedMessage): string {
  if (stream.finishReason === null && stream.rawFinishReason === null) return '';

  const raw =
    stream.rawFinishReason === null ? '' : `, rawFinishReason=${stream.rawFinishReason}`;
  const filteredHint =
    stream.finishReason === 'filtered'
      ? ' The provider filtered the response before visible output was emitted.'
      : '';

  return ` Provider stop details: finishReason=${stream.finishReason ?? 'unknown'}${raw}.${filteredHint}`;
}

function deepCopyPart(part: StreamedMessagePart): StreamedMessagePart {
  return structuredClone(part);
}
