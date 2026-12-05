import Anthropic, {
  APIError as AnthropicAPIError,
  APIConnectionError as AnthropicConnectionError,
  AnthropicError,
  APIConnectionTimeoutError as AnthropicTimeoutError,
} from '@anthropic-ai/sdk';
import type { ErrorType } from '@anthropic-ai/sdk/resources/shared.js';
import type {
  Tool as AnthropicTool,
  ContentBlockParam,
  MessageCreateParams,
  MessageCreateParamsStreaming,
  MessageParam,
  MessageStreamEvent,
  RawContentBlockDeltaEvent,
  RawContentBlockStartEvent,
  RawMessageStartEvent,
  TextBlockParam,
  ThinkingBlockParam,
  ToolResultBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/messages/messages.js';

import {
  APIConnectionError,
  ambiguousRequestDelivery,
  isAmbiguousRequestDelivery,
  isAmbiguousRequestDeliveryWrapper,
  ChatProviderError,
  classifyBaseApiError,
  createAbortError,
  createConnectionError,
  createTimeoutError,
  extractNetworkErrorDetails,
  hasNetworkErrorCode,
  markProviderEventError,
  markProviderHttpError,
  readProviderEventErrorCode,
  normalizeAPIStatusError,
  noteExplicitUpstreamRetryDenial,
  parseRetryAfterMs,
  parseTraceId,
  providerStreamErrorDetails,
  throwIfAbortError,
} from '#/kosong/contract/errors';
import { attachErrorDetails, Error2, markOpaqueCauseBoundary, readAttachedErrorDetails } from '#/_base/errors/errors';
import { RequestIdentityErrors } from '#/kosong/requestIdentity/errors';
import type {
  ContentPart,
  Message,
  StreamedMessagePart,
  ToolCall,
} from '#/kosong/contract/message';
import { isToolDeclarationOnlyMessage } from '#/kosong/contract/message';
import type {
  ChatProvider,
  FinishReason,
  GenerateOptions,
  ProviderRequestAuth,
  RawResponseObserver,
  ResponseFormat,
  StreamedMessage,
  ThinkingEffort,
  ToolCallIdPolicy,
} from '#/kosong/contract/provider';
import type { Tool } from '#/kosong/contract/tool';
import { sanitizeTokenCount, type TokenUsage } from '#/kosong/contract/usage';
import type {
  AnthropicMessageThreadsConfig,
  AnthropicMessageThreadsMode,
} from '#/kosong/contract/anthropicThreads';
import type { RequestCompression } from '#/kosong/contract/requestCompression';
import { createRequestCompressionFetch, withRequestCompressionDelivery } from '../request-compression';
import { guardRequestDelivery } from '../request-delivery';
import { matchesProviderTarget } from '../../providerTarget';

import { providerImagePolicy } from '../../providerImagePolicy';
import {
  BUDGET_THINKING_EFFORTS,
  inferAnthropicModelProfile,
  matchKnownAnthropicModelProfile,
  parseAnthropicModelVersion,
  type AnthropicModelProfile,
  type AnthropicModelVersion,
} from './anthropic-profile';
import {
  AnthropicThreadTracker,
  MESSAGE_THREADS_BETA,
  bindThreadMessageDigestKey,
  classifyAnthropicThreadError,
  extractAnthropicThreadSettlementContext,
  extractHeaderBetaTokens,
  hashThreadFixedFields,
  hashThreadMessagePrefixDigests,
  isUnfinishedAnthropicStopReason,
  mergeBetaTokens,
  stripAnthropicBetaHeader,
  type AnthropicThreadSettlementContext,
  type AnthropicThreadTrackerOptions,
  type PreparedAnthropicThreadRequest,
} from './anthropic-threads';
import {
  assertAnthropicBreakpointsValid,
  planAndApplyAnthropicMessageBreakpoints,
} from './anthropic-cache-breakpoints';
import { projectAnthropicToolInputSchema } from './anthropicToolSchema';
import { mergeConsecutiveUserMessages } from '../merge-user-messages';
import { isGeminiModel } from '#/kosong/contract/modelFamily';
import {
  mergeProviderRequestAuth,
  requestIdentityFetchForAuth,
  mergeRequestHeaders,
  resolveAuthBackedClient,
} from '../request-auth';
import { normalizeToolCallIdsForProvider, sanitizeToolCallId } from '../tool-call-id';
import { observeResponseFetch } from '../observe-response';

function normalizeAnthropicStopReason(raw: string | null | undefined): {
  finishReason: FinishReason | null;
  rawFinishReason: string | null;
} {
  if (raw === null || raw === undefined) {
    return { finishReason: null, rawFinishReason: null };
  }
  switch (raw) {
    case 'end_turn':
    case 'stop_sequence':
      return { finishReason: 'completed', rawFinishReason: raw };
    case 'max_tokens':
      return { finishReason: 'truncated', rawFinishReason: raw };
    case 'tool_use':
      return { finishReason: 'tool_calls', rawFinishReason: raw };
    case 'pause_turn':
      return { finishReason: 'paused', rawFinishReason: raw };
    case 'refusal':
      return { finishReason: 'filtered', rawFinishReason: raw };
    default:
      return { finishReason: 'other', rawFinishReason: raw };
  }
}

export interface AnthropicGenerationKwargs {
  max_tokens?: number | undefined;
  temperature?: number | undefined;
  top_k?: number | undefined;
  top_p?: number | undefined;
  thinking?: MessageCreateParams['thinking'] | undefined;
  output_config?: MessageCreateParams['output_config'] | undefined;
  betaFeatures?: string[] | undefined;
  contextManagement?: AnthropicContextManagement;
}

interface AnthropicContextManagement {
  edits: Array<{ type: string; keep?: unknown }>;
}

export interface AnthropicHooks {
  uploadImage?: ChatProvider['uploadImage'];
  withThinking?(
    effort: ThinkingEffort,
    options: { readonly keep?: string },
    generationKwargs: AnthropicGenerationKwargs,
  ): AnthropicGenerationKwargs | undefined;
  convertError?: (error: unknown) => ChatProviderError | undefined;
}

export interface AnthropicOptions {
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  model: string;
  pricingModel?: string;
  defaultMaxTokens?: number | undefined;
  betaFeatures?: string[] | undefined;
  defaultHeaders?: Record<string, string>;
  requestCompression?: RequestCompression;
  anthropicMessageThreads?: AnthropicMessageThreadsConfig;
  threadTrackerOptions?: AnthropicThreadTrackerOptions;
  metadata?: Record<string, string> | undefined;
  stream?: boolean | undefined;
  adaptiveThinking?: boolean | undefined;
  supportEfforts?: readonly string[] | undefined;
  betaApi?: boolean | undefined;
  thinkingEffort?: ThinkingEffort | undefined;
  clientFactory?: (auth: ProviderRequestAuth) => Anthropic;
  hooks?: AnthropicHooks | undefined;
  acceptedImageMimes?: ReadonlySet<string> | undefined;
  audioIn?: boolean;
}

const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14';
const CONTEXT_MANAGEMENT_BETA = 'context-management-2025-06-27';
const CLEAR_THINKING_EDIT = 'clear_thinking_20251015';
const ANTHROPIC_TOOL_CALL_ID_POLICY: ToolCallIdPolicy = {
  normalize: (id) => sanitizeToolCallId(id, 64),
  maxLength: 64,
};

function applyResponseFormat(
  kwargs: Record<string, unknown>,
  format: ResponseFormat | undefined,
): void {
  if (format === undefined) return;
  if (format.type === 'json_object') {
    throw new ChatProviderError(
      'Anthropic provider requires a JSON schema for structured response output.',
    );
  }
  const outputConfig =
    kwargs['output_config'] !== undefined && kwargs['output_config'] !== null
      ? { ...(kwargs['output_config'] as Record<string, unknown>) }
      : {};
  outputConfig['format'] = {
    type: 'json_schema',
    schema: format.jsonSchema.schema,
  };
  kwargs['output_config'] = outputConfig;
}

const CEILING_BY_FAMILY_VERSION: Readonly<Record<string, number>> = {
  'fable-5': 128000,
  'mythos-5': 128000,
  'opus-4-8': 128000,
  'opus-4-7': 128000,
  'opus-4-6': 128000,
  'opus-4-5': 64000,
  'opus-4-1': 32000,
  'opus-4-0': 32000,
  'opus-4': 32000,
  'sonnet-5': 128000,
  'sonnet-4-6': 128000,
  'sonnet-4-5': 64000,
  'sonnet-4-0': 64000,
  'sonnet-4': 64000,
  'haiku-4-5': 64000,
  'haiku-4': 64000,
  'opus-3-5': 8192,
  'sonnet-3-5': 8192,
  'sonnet-3-7': 8192,
  'haiku-3-5': 8192,
  'opus-3': 4096,
  'sonnet-3': 4096,
  'haiku-3': 4096,
};

const FALLBACK_MAX_TOKENS = 128000;

function lookupClaudeCeiling(version: AnthropicModelVersion): number | undefined {
  const { family, major, minor } = version;
  if (minor !== null) {
    for (let candidate = minor; candidate >= 0; candidate--) {
      const ceiling = CEILING_BY_FAMILY_VERSION[`${family}-${major}-${candidate}`];
      if (ceiling !== undefined) return ceiling;
    }
  }
  return CEILING_BY_FAMILY_VERSION[`${family}-${major}`];
}

export function resolveDefaultMaxTokens(model: string, override?: number): number {
  const parsed = parseAnthropicModelVersion(model, true);
  const ceiling = parsed === null ? undefined : lookupClaudeCeiling(parsed);
  if (ceiling === undefined) {
    return override ?? FALLBACK_MAX_TOKENS;
  }
  return override === undefined ? ceiling : Math.min(override, ceiling);
}

function requiresAdaptiveThinking(efforts: readonly string[]): boolean {
  return efforts.some((effort) => effort !== 'low' && effort !== 'medium' && effort !== 'high');
}

function resolveThinkingProfile(
  model: string,
  supportEfforts: readonly string[] | undefined,
  adaptiveThinking: boolean | undefined,
): AnthropicModelProfile {
  const inferred = inferAnthropicModelProfile(model);
  if (adaptiveThinking === false) {
    return {
      ...inferred,
      mode: 'budget',
      efforts: supportEfforts ?? BUDGET_THINKING_EFFORTS,
      supportsEffortParam: false,
    };
  }

  if (adaptiveThinking === true) {
    return {
      ...inferred,
      mode: 'adaptive',
      efforts: supportEfforts ?? inferred.efforts,
      supportsEffortParam: true,
    };
  }

  if (supportEfforts === undefined) {
    return inferred;
  }
  return {
    ...inferred,
    mode: requiresAdaptiveThinking(supportEfforts) ? 'adaptive' : inferred.mode,
    efforts: supportEfforts,
    supportsEffortParam: requiresAdaptiveThinking(supportEfforts) || inferred.supportsEffortParam,
  };
}

function budgetTokensForEffort(effort: ThinkingEffort): number | undefined {
  if (effort === 'low') return 1024;
  if (effort === 'medium') return 4096;
  if (effort === 'on' || effort === 'high') return 32_000;
  return undefined;
}

const CACHE_CONTROL = { type: 'ephemeral' as const };

function shouldPreserveUnsignedThinking(model: string): boolean {
  return (
    parseAnthropicModelVersion(model) === null &&
    matchKnownAnthropicModelProfile(model) === undefined
  );
}

function isToolResultOnly(message: MessageParam): boolean {
  if (message.role !== 'user') return false;
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((block) => block.type === 'tool_result');
}

interface AnthropicImageBlock {
  type: 'image';
  source: { type: 'base64'; data: string; media_type: string } | { type: 'url'; url: string };
  cache_control?: { type: 'ephemeral' };
}

interface AnthropicVideoBlock {
  type: 'video';
  source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
}

interface AnthropicAudioBlock {
  type: 'audio';
  source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
}

const OMITTED_MEDIA_PLACEHOLDER = {
  audio_url: '(audio omitted: not supported by this provider)',
} as const;

const AUDIO_MIME_ALIASES: Readonly<Record<string, string>> = {
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/mp3': 'audio/mpeg',
  'audio/x-m4a': 'audio/mp4',
};

const SUPPORTED_B64_AUDIO_TYPES = new Set([
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/ogg',
  'audio/flac',
  'audio/aac',
  'audio/opus',
  'audio/webm',
  'audio/x-ms-wma',
]);

function normalizeAudioMimeType(raw: string): string {
  const base = (raw.split(';', 1)[0] ?? '').trim().toLowerCase();
  return AUDIO_MIME_ALIASES[base] ?? base;
}

const SUPPORTED_B64_VIDEO_TYPES = new Set([
  'video/mp4',
  'video/mpeg',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/x-msvideo',
  'video/x-flv',
  'video/3gpp',
]);

function imageUrlPartToAnthropic(
  url: string,
  acceptedImageMimes: ReadonlySet<string>,
): AnthropicImageBlock {
  if (url.startsWith('data:')) {
    const withoutScheme = url.slice(5);
    const parts = withoutScheme.split(';base64,', 2);
    if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) {
      throw new ChatProviderError(`Invalid data URL for image: ${url}`);
    }
    const mediaType = parts[0];
    const data = parts[1];
    if (!acceptedImageMimes.has(mediaType)) {
      throw new ChatProviderError(
        `Unsupported media type for base64 image: ${mediaType}, url: ${url}`,
      );
    }
    return {
      type: 'image',
      source: { type: 'base64', data, media_type: mediaType },
    };
  }
  return {
    type: 'image',
    source: { type: 'url', url },
  };
}

function videoUrlPartToAnthropic(url: string): AnthropicVideoBlock {
  if (url.startsWith('data:')) {
    const withoutScheme = url.slice(5);
    const parts = withoutScheme.split(';base64,', 2);
    if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) {
      throw new ChatProviderError(`Invalid data URL for video: ${url}`);
    }
    const mediaType = parts[0];
    const data = parts[1];
    if (!SUPPORTED_B64_VIDEO_TYPES.has(mediaType)) {
      throw new ChatProviderError(
        `Unsupported media type for base64 video: ${mediaType}, url: ${url}`,
      );
    }
    return {
      type: 'video',
      source: { type: 'base64', media_type: mediaType, data },
    };
  }

  return {
    type: 'video',
    source: { type: 'url', url },
  };
}

function audioUrlPartToAnthropic(url: string): AnthropicAudioBlock {
  if (url.startsWith('data:')) {
    const withoutScheme = url.slice(5);
    const parts = withoutScheme.split(';base64,', 2);
    if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) {
      throw new ChatProviderError(`Invalid data URL for audio: ${url}`);
    }
    const mediaType = normalizeAudioMimeType(parts[0]);
    const data = parts[1];
    if (!SUPPORTED_B64_AUDIO_TYPES.has(mediaType)) {
      throw new ChatProviderError(
        `Unsupported media type for base64 audio: ${mediaType}, url: ${url}`,
      );
    }
    return {
      type: 'audio',
      source: { type: 'base64', media_type: mediaType, data },
    };
  }

  return {
    type: 'audio',
    source: { type: 'url', url },
  };
}

interface AnthropicToolParam extends AnthropicTool {
  cache_control?: { type: 'ephemeral' } | null;
}

function convertTool(tool: Tool): AnthropicToolParam {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: projectAnthropicToolInputSchema(tool.parameters),
  };
}

function toolResultToBlock(
  toolCallId: string,
  content: ContentPart[],
  acceptedImageMimes: ReadonlySet<string>,
  audioIn: boolean,
): ToolResultBlockParam {
  const blocks: Array<
    TextBlockParam | AnthropicImageBlock | AnthropicVideoBlock | AnthropicAudioBlock
  > = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) {
        blocks.push({ type: 'text', text: part.text });
      }
    } else if (part.type === 'image_url') {
      blocks.push(imageUrlPartToAnthropic(part.imageUrl.url, acceptedImageMimes));
    } else if (part.type === 'video_url') {
      blocks.push(videoUrlPartToAnthropic(part.videoUrl.url));
    } else if (part.type === 'audio_url') {
      if (audioIn) {
        blocks.push(audioUrlPartToAnthropic(part.audioUrl.url));
      } else {
        const placeholder = OMITTED_MEDIA_PLACEHOLDER[part.type];
        const last = blocks.at(-1);
        if (!(last?.type === 'text' && last.text === placeholder)) {
          blocks.push({ type: 'text', text: placeholder });
        }
      }
    }
  }
  return {
    type: 'tool_result',
    tool_use_id: toolCallId,
    content: blocks,
  } as ToolResultBlockParam;
}

const messageConversionTokens = new WeakMap<Message, Map<string, object>>();

function getMessageDigestToken(
  message: Message,
  model: string,
  acceptedImageMimes: ReadonlySet<string>,
  includeToolSignature: boolean,
  audioIn: boolean,
): object {
  const configKey = `${model}\0${includeToolSignature ? '1' : '0'}\0${audioIn ? '1' : '0'}\0${[...acceptedImageMimes].toSorted().join(',')}`;
  let byConfig = messageConversionTokens.get(message);
  if (byConfig === undefined) {
    byConfig = new Map();
    messageConversionTokens.set(message, byConfig);
  }
  let token = byConfig.get(configKey);
  if (token === undefined) {
    token = {};
    byConfig.set(configKey, token);
  }
  return token;
}

function convertMessage(
  message: Message,
  model: string,
  acceptedImageMimes: ReadonlySet<string>,
  includeToolSignature: boolean,
  audioIn: boolean,
): MessageParam {
  const token = getMessageDigestToken(message, model, acceptedImageMimes, includeToolSignature, audioIn);
  const attach = (result: MessageParam): MessageParam => {
    bindThreadMessageDigestKey(result, token);
    return result;
  };
  const role = message.role;

  if (role === 'system') {
    const text = message.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    return attach({
      role: 'user',
      content: [{ type: 'text', text: `<system>${text}</system>` }],
    });
  }

  if (role === 'tool') {
    if (message.toolCallId === undefined) {
      throw new ChatProviderError('Tool message missing `toolCallId`.');
    }
    const block = toolResultToBlock(
      message.toolCallId,
      message.content,
      acceptedImageMimes,
      audioIn,
    );
    return attach({ role: 'user', content: [block as ContentBlockParam] });
  }

  const blocks: ContentBlockParam[] = [];
  for (const part of message.content) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text } satisfies TextBlockParam);
    } else if (part.type === 'image_url') {
      blocks.push(
        imageUrlPartToAnthropic(part.imageUrl.url, acceptedImageMimes) as unknown as ContentBlockParam,
      );
    } else if (part.type === 'think') {
      if ((part.redacted?.length ?? 0) > 0) {
        blocks.push({ type: 'redacted_thinking', data: part.redacted } as ContentBlockParam);
      }
      if (part.encrypted !== undefined) {
        blocks.push({
          type: 'thinking',
          thinking: part.think,
          signature: part.encrypted,
        } satisfies ThinkingBlockParam);
      } else if ((part.redacted?.length ?? 0) === 0 && shouldPreserveUnsignedThinking(model)) {
        blocks.push({ type: 'thinking', thinking: part.think } as unknown as ThinkingBlockParam);
      }
    } else if (part.type === 'video_url') {
      blocks.push(videoUrlPartToAnthropic(part.videoUrl.url) as unknown as ContentBlockParam);
    } else if (part.type === 'audio_url') {
      if (audioIn) {
        blocks.push(audioUrlPartToAnthropic(part.audioUrl.url) as unknown as ContentBlockParam);
      } else {
        const placeholder = OMITTED_MEDIA_PLACEHOLDER[part.type];
        const last = blocks.at(-1);
        if (!(last?.type === 'text' && last.text === placeholder)) {
          blocks.push({ type: 'text', text: placeholder } satisfies TextBlockParam);
        }
      }
    }
  }

  if (message.toolCalls.length > 0) {
    for (const tc of message.toolCalls) {
      let toolInput: Record<string, unknown> = {};
      if (tc.arguments) {
        try {
          const parsed: unknown = JSON.parse(tc.arguments);
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            toolInput = parsed as Record<string, unknown>;
          } else {
            throw new ChatProviderError('Tool call arguments must be a JSON object.');
          }
        } catch (error) {
          if (error instanceof ChatProviderError) throw error;
          throw new ChatProviderError('Tool call arguments must be valid JSON.');
        }
      }
      const block: ToolUseBlockParam & { signature?: string } = {
        type: 'tool_use',
        id: tc.id,
        name: tc.name,
        input: toolInput,
      };
      const signature = tc.extras?.['anthropic_tool_signature'];
      if (includeToolSignature && typeof signature === 'string' && signature.length > 0) {
        block.signature = signature;
      }
      blocks.push(block);
    }
  }

  return attach({ role: role, content: blocks });
}

function shouldKeepConvertedMessage(message: MessageParam): boolean {
  return message.role !== 'assistant' || message.content.length > 0;
}

export function convertAnthropicError(
  error: unknown,
  convertErrorHook?: (error: unknown) => ChatProviderError | undefined,
): ChatProviderError {
  throwIfAbortError(error);
  if (isAmbiguousRequestDelivery(error)) {
    if (error instanceof ChatProviderError) {
      if (isAmbiguousRequestDeliveryWrapper(error) && !(error.cause instanceof ChatProviderError)) {
        const converted = convertAnthropicSdkError(error.cause, convertErrorHook);
        if (error.details !== undefined) {
          attachErrorDetails(converted, { ...error.details, ...converted.details });
        }
        return ambiguousRequestDelivery(converted);
      }
      return ambiguousRequestDelivery(error);
    }
    return ambiguousRequestDelivery(convertAnthropicSdkError(error, convertErrorHook));
  }
  if (error instanceof ChatProviderError) {
    return error;
  }
  return convertAnthropicSdkError(error, convertErrorHook);
}

function convertAnthropicSdkError(
  error: unknown,
  convertErrorHook?: (error: unknown) => ChatProviderError | undefined,
): ChatProviderError {
  const hooked = convertErrorHook?.(error);
  if (hooked !== undefined) {
    return error instanceof AnthropicAPIError ? noteExplicitUpstreamRetryDenial(hooked, error.error, error.headers) : hooked;
  }
  if (error instanceof AnthropicTimeoutError) {
    return createTimeoutError(error);
  }
  if (error instanceof AnthropicConnectionError) {
    return createConnectionError(error);
  }
  if (error instanceof AnthropicAPIError && typeof error.status === 'number') {
    const reqId = error.requestID ?? null;
    const normalized = normalizeAPIStatusError(
      error.status,
      error.message,
      reqId,
      parseRetryAfterMs(error.headers),
      parseTraceId(error.headers),
      error.error,
    );
    const streamCode = anthropicStreamErrorCode(error.error);
    const normalizedCode = readAttachedErrorDetails(normalized)?.['upstreamErrorCode'];
    const httpCode = streamCode ?? (normalizedCode === 'antigravity_malformed_response' ? normalizedCode : undefined);
    return noteExplicitUpstreamRetryDenial(markProviderHttpError(normalized, httpCode), error.error, error.headers);
  }
  if (error instanceof AnthropicAPIError) {
    const permanentStatus = permanentAnthropicStreamStatus(anthropicStreamErrorType(error));
    if (permanentStatus !== undefined) {
      return noteExplicitUpstreamRetryDenial(normalizeAPIStatusError(
        permanentStatus,
        error.message,
        error.requestID,
        parseRetryAfterMs(error.headers),
        parseTraceId(error.headers),
        error.error,
      ), error.error, error.headers);
    }
  }
  if (error instanceof AnthropicAPIError && error.error !== undefined) {
    const displayMessage = `Anthropic error: ${error.message}`;
    return noteExplicitUpstreamRetryDenial(new ChatProviderError(displayMessage, undefined, {
      details: providerStreamErrorDetails(error.error, error.requestID, parseTraceId(error.headers), displayMessage),
    }), error.error, error.headers);
  }
  if (error instanceof AnthropicError) {
    if (hasNetworkErrorCode(error)) {
      return createConnectionError(error, `Anthropic error: ${error.message}`);
    }
    const networkDetails = extractNetworkErrorDetails(error);
    return markOpaqueCauseBoundary(new ChatProviderError(`Anthropic error: ${error.message}`, undefined, {
      cause: error,
      details: networkDetails === undefined ? undefined : { ...networkDetails },
    }));
  }
  if (error instanceof Error) {
    return classifyBaseApiError(error);
  }
  return new ChatProviderError(`Error: ${String(error)}`);
}

interface AnthropicThreadSettlement {
  readonly responseId: string;
  readonly rawFinishReason: string | null;
  readonly message: Message;
}

function hasFallbackMessageIteration(usage: unknown): boolean {
  if (typeof usage !== 'object' || usage === null) return false;
  const iterations = (usage as { iterations?: unknown }).iterations;
  if (!Array.isArray(iterations)) return false;
  return iterations.some(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as { type?: unknown }).type === 'fallback_message',
  );
}

class AnthropicStreamedMessage implements StreamedMessage {
  private _id: string | null = null;
  private _usage: TokenUsage | null = null;
  private _finishReason: FinishReason | null = null;
  private _rawFinishReason: string | null = null;
  private readonly _iter: AsyncGenerator<StreamedMessagePart>;
  private readonly _controller?: AbortController;
  private _completedNormally = false;
  private _continuationBlocked = false;
  private _sawMessageStop = false;
  private _sawFallbackMessage = false;
  private _sawToolUse = false;

  get completionAuthority(): 'normal' | undefined { return this._completedNormally && !this._continuationBlocked ? 'normal' : undefined; }
  get thinkingOnlyRecoveryBlocked(): boolean { return this._continuationBlocked; }

  cancel(): void { this._controller?.abort(); }

  commitMessage(message: Message): void {
    if (!this._sawMessageStop) return;
    this._settleThread(message);
  }

  constructor(
    response: unknown,
    isStream: boolean,
    private readonly _convertErrorHook?:
      | ((error: unknown) => ChatProviderError | undefined)
      | undefined,
    private readonly _onThreadSettle?: (settlement: AnthropicThreadSettlement | null) => void,
  ) {
    if (isStream) {
      this._controller = (response as { controller?: AbortController }).controller;
      this._iter = this._convertStreamResponse(response as AsyncIterable<MessageStreamEvent>);
    } else {
      this._iter = this._convertNonStreamResponse(
        response as {
          id: string;
          stop_reason?: string | null;
          usage: {
            input_tokens: number;
            output_tokens: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
          content: Array<{
            type: string;
            text?: string;
            thinking?: string;
            signature?: string;
            data?: string;
            id?: string;
            name?: string;
            input?: unknown;
          }>;
        },
      );
    }
  }

  get id(): string | null {
    return this._id;
  }

  get usage(): TokenUsage | null {
    return this._usage;
  }

  get finishReason(): FinishReason | null {
    return this._finishReason;
  }

  get rawFinishReason(): string | null {
    return this._rawFinishReason;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<StreamedMessagePart> {
    yield* this._iter;
  }

  private _settleThread(message: Message): void {
    if (this._onThreadSettle === undefined) return;
    const truncatedToolUse =
      this._rawFinishReason === 'max_tokens' && (this._sawToolUse || message.toolCalls.length > 0);
    if (
      this._id === null ||
      !this._sawMessageStop ||
      this._rawFinishReason === 'refusal' ||
      this._sawFallbackMessage ||
      truncatedToolUse
    ) {
      this._onThreadSettle(null);
      return;
    }
    this._onThreadSettle({
      responseId: this._id,
      rawFinishReason: this._rawFinishReason,
      message,
    });
  }

  private _captureStopReason(raw: string | null | undefined): void {
    const normalized = normalizeAnthropicStopReason(raw);
    this._finishReason = normalized.finishReason;
    this._rawFinishReason = normalized.rawFinishReason;
  }

  private _extractUsage(usage: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  }): void {
    const inputOther = typeof usage.input_tokens === 'number'
      ? sanitizeTokenCount(usage.input_tokens)
      : undefined;
    const output = typeof usage.output_tokens === 'number'
      ? sanitizeTokenCount(usage.output_tokens)
      : undefined;
    const inputCacheRead = typeof usage.cache_read_input_tokens === 'number'
      ? sanitizeTokenCount(usage.cache_read_input_tokens)
      : undefined;
    const inputCacheCreation = typeof usage.cache_creation_input_tokens === 'number'
      ? sanitizeTokenCount(usage.cache_creation_input_tokens)
      : undefined;
    if (
      inputOther === undefined && output === undefined &&
      inputCacheRead === undefined && inputCacheCreation === undefined
    ) return;
    const current = this._usage ?? {
      inputOther: 0,
      output: 0,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    };
    this._usage = {
      inputOther: inputOther ?? current.inputOther,
      output: output ?? current.output,
      inputCacheRead: inputCacheRead ?? current.inputCacheRead,
      inputCacheCreation: inputCacheCreation ?? current.inputCacheCreation,
    };
  }

  private async *_convertNonStreamResponse(response: {
    id: string;
    stop_reason?: string | null;
    usage: {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    content: Array<{
      type: string;
      text?: string;
      thinking?: string;
      signature?: string;
      data?: string;
      id?: string;
      name?: string;
      input?: unknown;
    }>;
  }): AsyncGenerator<StreamedMessagePart> {
    this._id = response.id;
    if (hasFallbackMessageIteration(response.usage)) this._sawFallbackMessage = true;
    this._extractUsage(response.usage);
    this._captureStopReason(response.stop_reason);
    this._completedNormally = this._finishReason === 'completed';

    const assembledContent: ContentPart[] = [];
    const assembledToolCalls: ToolCall[] = [];

    for (const block of response.content) {
      if (block.type === 'fallback') this._sawFallbackMessage = true;
      if (block.type === 'tool_use') this._sawToolUse = true;
      if (!['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(block.type)) this._continuationBlocked = true;
      switch (block.type) {
        case 'text':
          if (block.text !== undefined) {
            const part: ContentPart = { type: 'text', text: block.text };
            assembledContent.push(part);
            yield part;
          }
          break;
        case 'thinking': {
          const part: ContentPart = block.signature !== undefined
            ? { type: 'think' as const, think: block.thinking ?? '', encrypted: block.signature }
            : { type: 'think' as const, think: block.thinking ?? '' };
          assembledContent.push(part);
          yield part;
          break;
        }
        case 'redacted_thinking': {
          const part: ContentPart = typeof block.data === 'string' && block.data.length > 0
            ? { type: 'think' as const, think: '', redacted: block.data }
            : { type: 'think' as const, think: '' };
          assembledContent.push(part);
          yield part;
          break;
        }
        case 'tool_use': {
          const signature: unknown = block.signature;
          const toolCall: ToolCall = {
            type: 'function',
            id: block.id ?? crypto.randomUUID(),
            name: block.name ?? '',
            arguments: block.input !== undefined ? JSON.stringify(block.input) : null,
            extras: typeof signature === 'string' && signature.length > 0 ? { anthropic_tool_signature: signature } : undefined,
          };
          assembledToolCalls.push(toolCall);
          yield toolCall;
          break;
        }
      }
    }
    this._sawMessageStop = true;
    this._settleThread({
      role: 'assistant',
      content: assembledContent,
      toolCalls: assembledToolCalls,
    });
  }

  private async *_convertStreamResponse(
    response: AsyncIterable<MessageStreamEvent>,
  ): AsyncGenerator<StreamedMessagePart> {
    const toolUseBlockIndexes = new Set<number>();
    let sawMessageStop = false;
    const assembledBlocks = new Map<
      number,
      | { readonly kind: 'text'; text: string }
      | { readonly kind: 'think'; think: string; encrypted?: string; redacted?: string }
      | { readonly kind: 'tool_use'; id: string; name: string; arguments: string; signature?: string }
    >();
    const assembledOrder: number[] = [];
    const buildAssembledMessage = (): Message => {
      const content: ContentPart[] = [];
      const toolCalls: ToolCall[] = [];
      for (const idx of assembledOrder) {
        const entry = assembledBlocks.get(idx);
        if (entry === undefined) continue;
        if (entry.kind === 'text') {
          content.push({ type: 'text', text: entry.text });
        } else if (entry.kind === 'think') {
          if (entry.redacted !== undefined) {
            content.push({ type: 'think', think: entry.think, redacted: entry.redacted });
          } else if (entry.encrypted !== undefined) {
            content.push({ type: 'think', think: entry.think, encrypted: entry.encrypted });
          } else {
            content.push({ type: 'think', think: entry.think });
          }
        } else {
          toolCalls.push({
            type: 'function',
            id: entry.id,
            name: entry.name,
            arguments: entry.arguments,
            extras: entry.signature !== undefined ? { anthropic_tool_signature: entry.signature } : undefined,
          });
        }
      }
      return { role: 'assistant', content, toolCalls };
    };
    const streamed: { signed: boolean; text: boolean; tool: boolean } = {
      signed: false,
      text: false,
      tool: false,
    };
    const preserveSignedThink = (error: unknown): boolean => {
      if (!streamed.signed || streamed.text || streamed.tool) return false;
      if (anthropicStreamErrorType(error) !== 'api_error') return false;
      if (this._finishReason !== null && this._finishReason !== 'completed') return false;
      if (this._finishReason === null) {
        this._finishReason = 'completed';
        this._rawFinishReason = 'api_error';
      }
      return true;
    };

    try {
      for await (const event of response) {
        const evt = event as unknown as Record<string, unknown>;
        const eventType = evt['type'] as string;

        if (eventType === 'message_start') {
          const startEvt = evt as unknown as RawMessageStartEvent;
          this._id = startEvt.message.id;
          if (hasFallbackMessageIteration(startEvt.message.usage)) this._sawFallbackMessage = true;
          this._extractUsage(
            startEvt.message.usage as {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            },
          );
        } else if (eventType === 'content_block_start') {
          const blockEvt = evt as unknown as RawContentBlockStartEvent;
          const block = blockEvt.content_block;
          const blockIndex = blockEvt.index;
          if ((block as { type?: unknown }).type === 'fallback') this._sawFallbackMessage = true;
          if (block.type === 'tool_use') this._sawToolUse = true;
          if (!['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(block.type)) this._continuationBlocked = true;
          switch (block.type) {
            case 'text': {
              const text = typeof block.text === 'string' ? block.text : '';
              if (text.trim().length > 0) streamed.text = true;
              assembledOrder.push(blockIndex);
              assembledBlocks.set(blockIndex, { kind: 'text', text });
              if (text.length > 0) yield { type: 'text', text };
              break;
            }
            case 'thinking': {
              const thinking = block.thinking ?? '';
              const signature = (block as { signature?: unknown }).signature;
              const sigStr = typeof signature === 'string' && signature.length > 0 ? signature : undefined;
              if (sigStr !== undefined) streamed.signed = true;
              assembledOrder.push(blockIndex);
              assembledBlocks.set(
                blockIndex,
                sigStr !== undefined
                  ? { kind: 'think', think: thinking, encrypted: sigStr }
                  : { kind: 'think', think: thinking },
              );
              if (sigStr !== undefined) {
                yield { type: 'think', think: thinking, encrypted: sigStr };
              } else if (thinking.length > 0) {
                yield { type: 'think', think: thinking };
              }
              break;
            }
            case 'redacted_thinking': {
              const data = (block as unknown as { data?: string }).data;
              const hasData = typeof data === 'string' && data.length > 0;
              if (hasData) streamed.signed = true;
              assembledOrder.push(blockIndex);
              assembledBlocks.set(
                blockIndex,
                hasData
                  ? { kind: 'think', think: '', redacted: data }
                  : { kind: 'think', think: '' },
              );
              if (hasData) yield { type: 'think' as const, think: '', redacted: data };
              break;
            }
            case 'tool_use': {
              const signature = (block as { signature?: unknown }).signature;
              const sigStr = typeof signature === 'string' && signature.length > 0 ? signature : undefined;
              streamed.tool = true;
              toolUseBlockIndexes.add(blockIndex);
              assembledOrder.push(blockIndex);
              assembledBlocks.set(blockIndex, {
                kind: 'tool_use',
                id: block.id,
                name: block.name,
                arguments: '',
                signature: sigStr,
              });
              yield {
                type: 'function',
                id: block.id,
                name: block.name,
                arguments: '',
                _streamIndex: blockIndex,
                extras: sigStr !== undefined ? { anthropic_tool_signature: sigStr } : undefined,
              } satisfies ToolCall;
              break;
            }
          }
        } else if (eventType === 'content_block_delta') {
          const deltaEvt = evt as unknown as RawContentBlockDeltaEvent;
          const delta = deltaEvt.delta;
          const blockIndex = deltaEvt.index;
          switch (delta.type) {
            case 'text_delta': {
              const text = typeof delta.text === 'string' ? delta.text : '';
              if (text.trim().length > 0) streamed.text = true;
              const entry = assembledBlocks.get(blockIndex);
              if (entry?.kind === 'text') entry.text += text;
              if (text.length > 0) yield { type: 'text', text };
              break;
            }
            case 'thinking_delta': {
              const thinking = delta.thinking ?? '';
              const entry = assembledBlocks.get(blockIndex);
              if (entry?.kind === 'think') entry.think += thinking;
              if (thinking.length > 0) yield { type: 'think', think: thinking };
              break;
            }
            case 'input_json_delta': {
              const entry = assembledBlocks.get(blockIndex);
              if (entry?.kind === 'tool_use') entry.arguments += delta.partial_json;
              yield {
                type: 'tool_call_part',
                argumentsPart: delta.partial_json,
                index: blockIndex,
              };
              break;
            }
            case 'signature_delta': {
              if (toolUseBlockIndexes.has(blockIndex)) break;
              if (delta.signature.length > 0) {
                streamed.signed = true;
                const entry = assembledBlocks.get(blockIndex);
                if (entry?.kind === 'think') {
                  entry.encrypted = (entry.encrypted ?? '') + delta.signature;
                }
                yield {
                  type: 'think',
                  think: '',
                  encrypted: delta.signature,
                };
              }
              break;
            }
          }
        } else if (eventType === 'error') {
          const streamedError = anthropicApiErrorFromStreamEvent(evt);
          const streamErrorCode = anthropicStreamErrorCode(evt);
          if (streamErrorCode === undefined && preserveSignedThink(streamedError)) return;
          throw markProviderEventError(
            convertAnthropicError(streamedError, this._convertErrorHook),
            streamErrorCode,
          );
        } else if (eventType === 'content_block_stop') {
        } else if (eventType === 'message_delta') {
          const deltaUsage = (evt as { usage?: Record<string, unknown> }).usage;
          if (deltaUsage !== undefined) {
            if (hasFallbackMessageIteration(deltaUsage)) this._sawFallbackMessage = true;
            this._extractUsage({
              input_tokens:
                typeof deltaUsage['input_tokens'] === 'number'
                  ? deltaUsage['input_tokens']
                  : undefined,
              output_tokens:
                typeof deltaUsage['output_tokens'] === 'number'
                  ? deltaUsage['output_tokens']
                  : undefined,
              cache_read_input_tokens:
                typeof deltaUsage['cache_read_input_tokens'] === 'number'
                  ? deltaUsage['cache_read_input_tokens']
                  : undefined,
              cache_creation_input_tokens:
                typeof deltaUsage['cache_creation_input_tokens'] === 'number'
                  ? deltaUsage['cache_creation_input_tokens']
                  : undefined,
            });
          }
          const messageDeltaPayload = (evt as { delta?: Record<string, unknown> }).delta;
          if (messageDeltaPayload !== undefined && 'stop_reason' in messageDeltaPayload) {
            this._captureStopReason(
              messageDeltaPayload['stop_reason'] as string | null | undefined,
            );
          }
        } else if (eventType === 'message_stop') {
          sawMessageStop = true;
          this._sawMessageStop = true;
          this._completedNormally = this._finishReason === 'completed';
          this._settleThread(buildAssembledMessage());
        }
      }
      if (this._controller?.signal.aborted) throw createAbortError();
      if (!sawMessageStop) throw new APIConnectionError('Anthropic stream ended before message_stop.');
    } catch (error: unknown) {
      this._completedNormally = false;
      this._onThreadSettle?.(null);
      const code = error instanceof AnthropicAPIError
        ? anthropicStreamErrorCode(error.error)
        : readProviderEventErrorCode(error);
      if (code === undefined && preserveSignedThink(error)) return;
      throw markProviderEventError(convertAnthropicError(error, this._convertErrorHook), code);
    }
  }
}

const PERMANENT_ANTHROPIC_STREAM_STATUS: Readonly<Record<string, number>> = {
  invalid_request_error: 400,
  authentication_error: 401,
  permission_error: 403,
  not_found_error: 404,
  billing_error: 402,
};

function permanentAnthropicStreamStatus(type: string | undefined): number | undefined {
  if (type === undefined) return undefined;
  return PERMANENT_ANTHROPIC_STREAM_STATUS[type];
}

function anthropicStreamErrorCode(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const error = (event as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function anthropicStreamErrorType(error: unknown): string | undefined {
  if (error instanceof AnthropicAPIError && typeof error.type === 'string' && error.type.length > 0) {
    return error.type;
  }
  const body = error instanceof AnthropicAPIError ? error.error : error;
  if (typeof body !== 'object' || body === null) return undefined;
  const nested = (body as { error?: { type?: unknown } }).error?.type;
  return typeof nested === 'string' && nested.length > 0 ? nested : undefined;
}

function anthropicApiErrorFromStreamEvent(event: unknown): AnthropicAPIError {
  const type = anthropicStreamErrorType(event);
  return new AnthropicAPIError(
    undefined,
    event as object,
    undefined,
    undefined,
    (type ?? null) as ErrorType | null,
  );
}

export class AnthropicChatProvider implements ChatProvider {
  readonly name: string = 'anthropic';

  private readonly _model: string;
  private readonly _isGemini: boolean;
  private readonly _stream: boolean;
  private readonly _client: Anthropic | undefined;
  private readonly _generationKwargs: AnthropicGenerationKwargs;
  private readonly _metadata: Record<string, string> | undefined;
  private readonly _apiKey: string | undefined;
  private readonly _baseUrl: string | undefined;
  private readonly _defaultHeaders: Record<string, string | null> | undefined;
  private readonly _requestCompression: ReturnType<typeof createRequestCompressionFetch>;
  private readonly _guardDelivery: boolean;
  private readonly _clientFactory: ((auth: ProviderRequestAuth) => Anthropic) | undefined;
  private readonly _adaptiveThinking: boolean | undefined;
  private readonly _supportEfforts: readonly string[] | undefined;
  private readonly _betaApi: boolean;
  private readonly _thinkingEffort: ThinkingEffort | undefined;
  private readonly _hooks: AnthropicHooks | undefined;
  private readonly _acceptedImageMimes: ReadonlySet<string>;
  private readonly _audioIn: boolean;
  private readonly _messageThreadsMode: AnthropicMessageThreadsMode;
  private readonly _threadTracker: AnthropicThreadTracker;
  readonly uploadImage: ChatProvider['uploadImage'];

  constructor(options: AnthropicOptions) {
    this._model = options.model;
    this._isGemini = isGeminiModel(options.model) || (options.pricingModel !== undefined && isGeminiModel(options.pricingModel));
    this._stream = options.stream ?? true;
    this._metadata = options.metadata;
    this._adaptiveThinking = options.adaptiveThinking;
    this._supportEfforts = options.supportEfforts;
    this._betaApi = options.betaApi ?? false;
    this._thinkingEffort = options.thinkingEffort;
    this._hooks = options.hooks;
    this.uploadImage = this._hooks?.uploadImage;
    this._acceptedImageMimes =
      options.acceptedImageMimes ?? providerImagePolicy().acceptedMimes;
    this._audioIn = options.audioIn ?? false;
    this._messageThreadsMode = options.anthropicMessageThreads?.mode ?? 'off';
    this._threadTracker = new AnthropicThreadTracker(options.threadTrackerOptions);
    this._apiKey =
      options.apiKey === undefined || options.apiKey.length === 0 ? undefined : options.apiKey;
    this._baseUrl = options.baseUrl;
    this._defaultHeaders = options.defaultHeaders;
    this._requestCompression = createRequestCompressionFetch(options.requestCompression);
    this._guardDelivery = options.requestCompression !== undefined && options.requestCompression.encoding !== 'off' &&
      matchesProviderTarget(`${(this._baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`, options.requestCompression.targets);
    this._clientFactory = options.clientFactory;
    this._client = this._apiKey === undefined ? undefined : this._buildClient(this._apiKey);
    this._generationKwargs = {
      max_tokens: options.defaultMaxTokens ?? resolveDefaultMaxTokens(options.model),
      betaFeatures: options.betaFeatures ?? [INTERLEAVED_THINKING_BETA],
    };
  }

  get modelName(): string {
    return this._model;
  }

  get thinkingEffort(): ThinkingEffort | null {
    return this._thinkingEffort ?? null;
  }

  get maxCompletionTokens(): number | undefined {
    return this._generationKwargs.max_tokens;
  }

  async generate(
    systemPrompt: string,
    tools: Tool[],
    history: Message[],
    options?: GenerateOptions,
  ): Promise<StreamedMessage> {
    const system: TextBlockParam[] = systemPrompt
      ? [
          {
            type: 'text',
            text: systemPrompt,
            cache_control: CACHE_CONTROL,
          } as TextBlockParam,
        ]
      : [];
    const messages = mergeConsecutiveUserMessages(
      normalizeToolCallIdsForProvider(
        history.filter((msg) => !isToolDeclarationOnlyMessage(msg)),
        ANTHROPIC_TOOL_CALL_ID_POLICY,
      )
        .map((msg) => convertMessage(msg, this._model, this._acceptedImageMimes, this._isGemini, this._audioIn))
        .filter(shouldKeepConvertedMessage),
      {
        isUser: (message) => message.role === 'user',
        isToolResultOnly,
        merge: (last, next) => ({
          ...last,
          content: [
            ...(last.content as ContentBlockParam[]),
            ...(next.content as ContentBlockParam[]),
          ],
        }),
      },
    );

    let kwargs: AnthropicGenerationKwargs = { ...this._generationKwargs };
    let useBetaApi = this._betaApi;

    let metadata = this._metadata;
    if (options?.requestIdentity?.suppressMessagesMetadataUserId === true && metadata !== undefined) {
      metadata = { ...metadata };
      delete metadata['user_id'];
      if (Object.keys(metadata).length === 0) metadata = undefined;
    }
    if (options?.cacheKey !== undefined) {
      metadata = { ...metadata, user_id: options.cacheKey };
    }

    if (options?.sampling?.temperature !== undefined) {
      kwargs = { ...kwargs, temperature: options.sampling.temperature };
    }
    if (options?.sampling?.topP !== undefined) {
      kwargs = { ...kwargs, top_p: options.sampling.topP };
    }

    const thinking =
      options?.thinking ??
      (this._thinkingEffort !== undefined ? { effort: this._thinkingEffort } : undefined);
    if (thinking !== undefined) {
      const hooked = this._hooks?.withThinking?.(
        thinking.effort,
        { keep: thinking.keep },
        { ...kwargs },
      );
      if (hooked !== undefined) {
        kwargs = { ...kwargs, ...hooked };
      } else {
        kwargs = { ...kwargs, ...this._encodeThinking(thinking.effort, kwargs) };
      }
      if (thinking.keep !== undefined) {
        kwargs = { ...kwargs, ...applyThinkingKeep(kwargs, thinking.keep) };
        useBetaApi = true;
      }
    }

    if (options?.maxCompletionTokens !== undefined) {
      let cap = options.maxCompletionTokens;
      if (
        options.usedContextTokens !== undefined &&
        options.maxContextTokens !== undefined &&
        options.maxContextTokens > 0
      ) {
        cap = Math.min(cap, options.maxContextTokens - options.usedContextTokens);
      }
      cap = Math.max(1, cap);
      const requestedCap = resolveDefaultMaxTokens(this._model, cap);
      const existingCap = kwargs.max_tokens;
      kwargs = {
        ...kwargs,
        max_tokens: existingCap === undefined ? requestedCap : Math.min(existingCap, requestedCap),
      };
    }

    if (kwargs.thinking?.type === 'enabled' && kwargs.thinking.budget_tokens !== undefined && kwargs.max_tokens !== undefined) {
      if (kwargs.max_tokens <= 1024) {
        throw new ChatProviderError(
          'Anthropic budget thinking requires max_tokens greater than 1024; increase the output cap or disable thinking for a model that supports it.',
        );
      }
      const requestedBudget = options?.anthropicThinkingBudgetOverride ?? kwargs.thinking.budget_tokens;
      kwargs = {
        ...kwargs,
        thinking: { ...kwargs.thinking, budget_tokens: Math.max(1024, Math.min(requestedBudget, kwargs.max_tokens - 1)) },
      };
    }

    const requestKwargs: Record<string, unknown> = {};
    if (kwargs.max_tokens !== undefined) {
      requestKwargs['max_tokens'] = kwargs.max_tokens;
    }
    if (kwargs.temperature !== undefined) {
      requestKwargs['temperature'] = kwargs.temperature;
    }
    if (kwargs.top_k !== undefined) {
      requestKwargs['top_k'] = kwargs.top_k;
    }
    if (kwargs.top_p !== undefined) {
      requestKwargs['top_p'] = kwargs.top_p;
    }
    if (kwargs.thinking !== undefined) {
      requestKwargs['thinking'] = kwargs.thinking;
    }
    if (kwargs.output_config !== undefined) {
      requestKwargs['output_config'] = kwargs.output_config;
    }
    if (kwargs.contextManagement !== undefined) {
      requestKwargs['context_management'] = kwargs.contextManagement;
    }
    applyResponseFormat(requestKwargs, options?.responseFormat);

    const betas = kwargs.betaFeatures ?? [];

    const anthropicTools: AnthropicToolParam[] = tools.map((t) => convertTool(t));
    if (anthropicTools.length > 0) {
      const lastTool = anthropicTools.at(-1);
      if (lastTool !== undefined) {
        lastTool.cache_control = CACHE_CONTROL;
      }
    }

    const createParams: Record<string, unknown> = {
      ...options?.deterministicVendorFields,
      model: this._model,
      messages,
      ...requestKwargs,
    };

    if (system.length > 0) {
      createParams['system'] = system;
    }

    if (anthropicTools.length > 0) {
      createParams['tools'] = anthropicTools;
      const choice = options?.toolChoice;
      if (choice !== undefined) {
        createParams['tool_choice'] = typeof choice === 'object'
          ? { type: 'tool', name: choice.name }
          : { type: choice === 'required' ? 'any' : choice };
      }
    }

    if (metadata !== undefined) {
      createParams['metadata'] = metadata;
    }

    const breakpointPlan = planAndApplyAnthropicMessageBreakpoints(
      createParams,
      messages,
      options?.inheritedAnthropicBreakpoints,
    );
    assertAnthropicBreakpointsValid(createParams);
    options?.onProviderCacheEvidence?.({
      anthropic: {
        messageBreakpoints: breakpointPlan.applied,
        fixedBreakpointCount: breakpointPlan.fixedCount,
        effectiveMaxTokens: kwargs.max_tokens,
        effectiveThinkingBudget:
          kwargs.thinking?.type === 'enabled' ? kwargs.thinking.budget_tokens : undefined,
      },
    });

    if (
      options?.requestIdentity?.suppressUserAgent === true &&
      this._clientFactory !== undefined
    ) {
      throw new Error2(
        RequestIdentityErrors.codes.REQUEST_IDENTITY_UNSUPPORTED,
        'request identity none requires the final fetch suppression seam',
      );
    }
    const auth = mergeProviderRequestAuth(options?.auth, options?.headers);
    const defaultHeaderBetas = extractHeaderBetaTokens(this._defaultHeaders);
    const authHeaderBetas = extractHeaderBetaTokens(auth?.headers);
    const baseBetas = mergeBetaTokens(betas, defaultHeaderBetas, authHeaderBetas);
    const authHeadersWithoutBeta = stripAnthropicBetaHeader(auth?.headers);
    const client = this._createClient(auth, options?.rawResponseObserver);

    let notifiedRequestSent = false;
    const sendAttempt = async (
      body: Record<string, unknown>,
      attemptBetas: readonly string[],
    ): Promise<unknown> => {
      const requestBody: Record<string, unknown> = { ...body };
      const extraHeaders: Record<string, string> = {};
      if (useBetaApi) {
        if (attemptBetas.length > 0) {
          requestBody['betas'] = [...attemptBetas];
        } else {
          delete requestBody['betas'];
        }
      } else {
        delete requestBody['betas'];
        if (attemptBetas.length > 0) {
          extraHeaders['anthropic-beta'] = attemptBetas.join(',');
        }
      }
      const requestOptions: Record<string, unknown> = {};
      const mergedHeaders = mergeRequestHeaders(extraHeaders, undefined, authHeadersWithoutBeta);
      if (mergedHeaders !== undefined) {
        requestOptions['headers'] = mergedHeaders;
      }
      if (options?.signal) {
        requestOptions['signal'] = options.signal;
      }
      const finalRequestOptions =
        Object.keys(requestOptions).length > 0 ? requestOptions : undefined;
      if (!notifiedRequestSent) {
        notifiedRequestSent = true;
        options?.onRequestSent?.();
      }
      return withRequestCompressionDelivery(options?.signal, async () =>
        this._stream
          ? useBetaApi
            ? client.beta.messages.create(
                { ...requestBody, stream: true } as unknown as MessageCreateParamsStreaming,
                finalRequestOptions,
              )
            : client.messages.create(
                { ...requestBody, stream: true } as unknown as MessageCreateParamsStreaming,
                finalRequestOptions,
              )
          : useBetaApi
            ? client.beta.messages.create(
                { ...requestBody, stream: false } as unknown as MessageCreateParams,
                finalRequestOptions,
              )
            : client.messages.create(
                { ...requestBody, stream: false } as unknown as MessageCreateParams,
                finalRequestOptions,
              ),
      );
    };

    const normalizedEndpoint = client.baseURL?.replace(/\/$/, '');
    const targetKey = `${normalizedEndpoint}\0${this._model}`;
    const threadScopeKey = options?.threadScopeKey ?? metadata?.['user_id'];
    const threadingActive =
      this._messageThreadsMode === 'auto' &&
      normalizedEndpoint === 'https://api.anthropic.com' &&
      threadScopeKey !== undefined &&
      threadScopeKey.length > 0 &&
      !this._threadTracker.isTargetUnsupported(targetKey);

    if (!threadingActive) {
      try {
        const response = await sendAttempt(createParams, baseBetas);
        return guardRequestDelivery(
          new AnthropicStreamedMessage(response, this._stream, this._hooks?.convertError),
          this._guardDelivery,
        );
      } catch (error: unknown) {
        throw convertAnthropicError(error, this._hooks?.convertError);
      }
    }

    const fixedHash = hashThreadFixedFields({
      endpoint: normalizedEndpoint,
      model: this._model,
      system: createParams['system'],
      tools: createParams['tools'],
      toolChoice: createParams['tool_choice'],
      thinking: createParams['thinking'],
      outputConfig: createParams['output_config'],
      contextManagement: createParams['context_management'],
      cacheControl: createParams['cache_control'],
      fallbacks: createParams['fallbacks'],
      betas: mergeBetaTokens(baseBetas, [MESSAGE_THREADS_BETA]),
    });
    const threadDisposition = options?.anthropicThreadDisposition ?? 'turn';
    const commitThread = threadDisposition === 'turn';
    const readonlyThread = threadDisposition === 'auxiliary_readonly';
    const threadInput = {
      scopeKey: threadScopeKey,
      baseBody: createParams,
      messages,
      baseBetas,
      fixedHash,
      allowedBreakpoints: breakpointPlan.allowedKeys,
      fixedBreakpointCount: breakpointPlan.fixedCount,
      serverFixedBreakpointCount: breakpointPlan.serverFixedCount,
      serverSawFiveMinute: breakpointPlan.serverSawFiveMinute,
      threadDisposition,
    };
    let currentAttempt: PreparedAnthropicThreadRequest = this._threadTracker.prepare(threadInput);
    let replayedAsCreate = false;

    for (;;) {
      try {
        assertAnthropicBreakpointsValid(
          currentAttempt.body,
          currentAttempt.kind === 'continue' ? breakpointPlan.serverFixedCount : 0,
          currentAttempt.kind === 'continue' ? breakpointPlan.serverSawFiveMinute : false,
        );
        const response = await sendAttempt(currentAttempt.body, currentAttempt.betas);
        const settlementContext = commitThread ? extractAnthropicThreadSettlementContext(currentAttempt) : undefined;
        return guardRequestDelivery(
          new AnthropicStreamedMessage(
            response,
            this._stream,
            this._hooks?.convertError,
            settlementContext === undefined ? undefined : this._createThreadSettlementCallback(settlementContext),
          ),
          this._guardDelivery,
        );
      } catch (error: unknown) {
        if (options?.signal?.aborted === true) {
          throw convertAnthropicError(error, this._hooks?.convertError);
        }
        const classified = classifyAnthropicThreadError(error, currentAttempt.kind);
        if (classified.kind === 'replay' && currentAttempt.kind === 'continue' && !replayedAsCreate) {
          if (!readonlyThread) this._threadTracker.delete(threadScopeKey);
          if (classified.errorCode === 'thread_not_found' && currentAttempt.replacesLostThread) {
            this._threadTracker.markTargetUnsupported(targetKey);
            break;
          }
          replayedAsCreate = true;
          currentAttempt = this._threadTracker.buildCreate(
            threadInput,
            classified.errorCode === 'thread_not_found',
          );
          continue;
        }
        if (classified.kind === 'unsupported') {
          if (!readonlyThread) this._threadTracker.delete(threadScopeKey);
          this._threadTracker.markTargetUnsupported(targetKey);
          break;
        }
        throw convertAnthropicError(error, this._hooks?.convertError);
      }
    }

    const unthreaded = this._threadTracker.buildUnthreaded(threadInput);
    assertAnthropicBreakpointsValid(unthreaded.body);
    try {
      const response = await sendAttempt(unthreaded.body, unthreaded.betas);
      return guardRequestDelivery(
        new AnthropicStreamedMessage(response, this._stream, this._hooks?.convertError),
        this._guardDelivery,
      );
    } catch (error: unknown) {
      throw convertAnthropicError(error, this._hooks?.convertError);
    }
  }

  private _createThreadSettlementCallback(
    attempt: AnthropicThreadSettlementContext,
  ): (settlement: AnthropicThreadSettlement | null) => void {
    return (settlement) => this._commitThreadSettlement(attempt, settlement);
  }

  private _commitThreadSettlement(
    attempt: AnthropicThreadSettlementContext,
    settlement: AnthropicThreadSettlement | null,
  ): void {
    if (settlement === null) {
      this._threadTracker.delete(attempt.scopeKey);
      return;
    }
    try {
      const converted = convertMessage(
        settlement.message,
        this._model,
        this._acceptedImageMimes,
        this._isGemini,
        this._audioIn,
      );
      if (!shouldKeepConvertedMessage(converted)) {
        this._threadTracker.delete(attempt.scopeKey);
        return;
      }
      this._threadTracker.commit(attempt.scopeKey, {
        responseId: settlement.responseId,
        prefixCount: attempt.prefixDigests.length + 1,
        prefixHash: hashThreadMessagePrefixDigests(attempt.prefixDigests, converted),
        fixedHash: attempt.fixedHash,
        createBetas: attempt.betas,
        replacesLostThread: attempt.kind === 'create' && attempt.replacesLostThread,
        unfinishedTurn: isUnfinishedAnthropicStopReason(settlement.rawFinishReason),
      });
    } catch {
      this._threadTracker.delete(attempt.scopeKey);
    }
  }

  private _encodeThinking(
    effort: ThinkingEffort,
    kwargs: AnthropicGenerationKwargs,
  ): AnthropicGenerationKwargs {
    const profile = resolveThinkingProfile(
      this._model,
      this._supportEfforts,
      this._adaptiveThinking,
    );

    let newBetas = [...(kwargs.betaFeatures ?? [])];
    if (profile.mode === 'adaptive') {
      newBetas = newBetas.filter((b) => b !== INTERLEAVED_THINKING_BETA);
    }

    if (effort === 'off') {
      return {
        thinking: { type: 'disabled' },
        output_config: undefined,
        betaFeatures: newBetas,
      };
    }

    if (profile.mode === 'adaptive') {
      return {
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config:
          effort === 'on' ? undefined : ({ effort } as MessageCreateParams['output_config']),
        betaFeatures: newBetas,
      };
    }

    const budgetTokens = budgetTokensForEffort(effort);
    const patch: AnthropicGenerationKwargs = {
      thinking:
        budgetTokens === undefined
          ? ({ type: 'enabled' } as MessageCreateParams['thinking'])
          : { type: 'enabled', budget_tokens: budgetTokens },
      betaFeatures: newBetas,
    };
    if ((profile.supportsEffortParam || budgetTokens === undefined) && effort !== 'on') {
      patch.output_config = { effort } as MessageCreateParams['output_config'];
    } else {
      patch.output_config = undefined;
    }
    return patch;
  }

  private _createClient(auth: ProviderRequestAuth | undefined, observer?: RawResponseObserver): Anthropic {
    if (observer !== undefined && this._clientFactory === undefined) {
      return this._buildClient(this._requireApiKey(auth), auth, observer);
    }
    if (observer !== undefined) { try { observer.end('unsupported-client-factory'); } catch {} }
    return resolveAuthBackedClient(
      { cachedClient: this._client, clientFactory: this._clientFactory },
      auth,
      (a) => this._buildClient(this._requireApiKey(a), a),
    );
  }

  private _requireApiKey(auth: ProviderRequestAuth | undefined): string {
    const apiKey = auth?.apiKey ?? this._apiKey;
    if (apiKey === undefined || apiKey.length === 0) {
      throw new ChatProviderError(
        'AnthropicChatProvider: apiKey is required. Provide it via constructor options, options.auth.apiKey on each request, or an OAuth login. The Anthropic adapter does not read shell API-key environment variables.',
      );
    }
    return apiKey;
  }

  private _anthropicCustomHeaderEnvNames(): string[] {
    const customHeaders = process.env['ANTHROPIC_CUSTOM_HEADERS'];
    if (customHeaders === undefined || customHeaders.length === 0) return [];

    const names: string[] = [];
    for (const line of customHeaders.split('\n')) {
      const colonIndex = line.indexOf(':');
      if (colonIndex < 0) continue;

      const name = line.slice(0, colonIndex).trim().toLowerCase();
      if (name.length > 0) names.push(name);
    }
    return names;
  }

  private _buildDefaultHeaders(apiKey: string): Record<string, string | null> {
    const defaultHeaders: Record<string, string | null> = { authorization: null };
    for (const name of this._anthropicCustomHeaderEnvNames()) {
      defaultHeaders[name] = null;
    }
    for (const [name, value] of Object.entries(this._defaultHeaders ?? {})) {
      const normalized = name.toLowerCase();
      if (normalized.startsWith('x-kiki-')) continue;
      defaultHeaders[normalized] = value;
    }
    defaultHeaders['x-api-key'] = apiKey;
    return defaultHeaders;
  }

  private _buildClient(apiKey: string, auth?: ProviderRequestAuth, observer?: RawResponseObserver): Anthropic {
    const fetchImpl = this._requestCompression(requestIdentityFetchForAuth(auth));
    return new Anthropic({
      apiKey,
      authToken: null,
      baseURL: this._baseUrl ?? null,
      defaultHeaders: this._buildDefaultHeaders(apiKey),
      fetch: observer === undefined ? fetchImpl : observeResponseFetch(fetchImpl, observer),
      maxRetries: 0,
    });
  }
}

function applyThinkingKeep(
  kwargs: AnthropicGenerationKwargs,
  keep: string,
): AnthropicGenerationKwargs {
  const current = kwargs.betaFeatures ?? [];
  const betaFeatures = current.includes(CONTEXT_MANAGEMENT_BETA)
    ? current
    : [...current, CONTEXT_MANAGEMENT_BETA];
  const existingEdits = kwargs.contextManagement?.edits ?? [];
  const edits = [
    { type: CLEAR_THINKING_EDIT, keep },
    ...existingEdits.filter((edit) => edit.type !== CLEAR_THINKING_EDIT),
  ];
  return {
    contextManagement: { edits },
    betaFeatures,
  };
}

const CLAUDE_VISION_TOOL_PREFIXES = ['claude-3-', 'claude-3.5-', 'claude-3.7-'] as const;

const CLAUDE_THINKING_VISION_TOOL_PREFIXES = [
  'claude-opus-4',
  'claude-sonnet-4',
  'claude-haiku-4',
  'claude-fable',
] as const;

const ANTHROPIC_VISION_TOOL_CAPABILITY = Object.freeze({
  image_in: true,
  video_in: false,
  audio_in: false,
  thinking: false,
  tool_use: true,
  max_context_tokens: 0,
});

const ANTHROPIC_THINKING_VISION_TOOL_CAPABILITY = Object.freeze({
  image_in: true,
  video_in: false,
  audio_in: false,
  thinking: true,
  tool_use: true,
  max_context_tokens: 0,
});

export function getAnthropicModelCapability(modelName: string) {
  const normalized = modelName.toLowerCase();
  if (CLAUDE_VISION_TOOL_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return ANTHROPIC_VISION_TOOL_CAPABILITY;
  }
  if (CLAUDE_THINKING_VISION_TOOL_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return ANTHROPIC_THINKING_VISION_TOOL_CAPABILITY;
  }
  return undefined;
}
