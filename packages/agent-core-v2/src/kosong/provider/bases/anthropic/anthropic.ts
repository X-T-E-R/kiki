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
import { normalizeAudioMimeType } from '#/kosong/contract/audioMime';
import { decodeValidatedBase64DataUrl } from '#/kosong/contract/dataUrl';
import { RequestIdentityErrors } from '#/kosong/requestIdentity/errors';
import type {
  ContentPart,
  Message,
  StreamedMessagePart,
  ToolCall,
} from '#/kosong/contract/message';
import { isToolDeclarationOnlyMessage, TRUNCATED_AUDIO_OMITTED_TEXT } from '#/kosong/contract/message';
import {
  DEFAULT_REPLAY_SCOPE_HEADERS,
  asNativeToolRequestPlan,
  computeNativeContentDigest,
  extractReplayScopeFromHeaders,
  formatNativeFactsForCrossModelContext,
  formatNativeReplayOrigin,
  readEffectiveMessageNativeFacts,
  sanitizeNativeRequestHeaders,
  serverToolUsageFromFacts,
  type MessageNative,
  type MessageNativeReplay,
  type NativeCodeExecutionFact,
  type NativeFact,
  type NativeFactCategory,
  type NativeFactStatus,
  type NativeServerToolUsage,
  type NativeSourceCitation,
  type NativeSummaryLimits,
} from '#/kosong/protocol/nativeTools';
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
import { addUsage, sanitizeTokenCount, type TokenUsage } from '#/kosong/contract/usage';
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
  authPrincipalFingerprint,
  mergeProviderRequestAuth,
  requestIdentityFetchForAuth,
  requireProviderApiKey,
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
  maxPauseTurnHops?: number | undefined;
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
    const decoded = decodeValidatedBase64DataUrl(url);
    if (decoded === null) {
      throw new ChatProviderError('Invalid data URL for image.');
    }
    const mediaType = decoded.mimeType;
    if (!acceptedImageMimes.has(mediaType)) {
      throw new ChatProviderError(
        `Unsupported media type for base64 image: ${mediaType}`,
      );
    }
    return {
      type: 'image',
      source: { type: 'base64', data: decoded.base64, media_type: mediaType },
    };
  }
  return {
    type: 'image',
    source: { type: 'url', url },
  };
}

function videoUrlPartToAnthropic(url: string): AnthropicVideoBlock {
  if (url.startsWith('data:')) {
    const decoded = decodeValidatedBase64DataUrl(url);
    if (decoded === null) {
      throw new ChatProviderError('Invalid data URL for video.');
    }
    const mediaType = decoded.mimeType;
    if (!SUPPORTED_B64_VIDEO_TYPES.has(mediaType)) {
      throw new ChatProviderError(
        `Unsupported media type for base64 video: ${mediaType}`,
      );
    }
    return {
      type: 'video',
      source: { type: 'base64', media_type: mediaType, data: decoded.base64 },
    };
  }

  return {
    type: 'video',
    source: { type: 'url', url },
  };
}

function audioUrlPartToAnthropic(url: string): AnthropicAudioBlock {
  if (url.startsWith('data:')) {
    const decoded = decodeValidatedBase64DataUrl(url);
    if (decoded === null) {
      throw new ChatProviderError('Invalid data URL for audio.');
    }
    const mediaType = normalizeAudioMimeType(decoded.mimeType);
    if (!SUPPORTED_B64_AUDIO_TYPES.has(mediaType)) {
      throw new ChatProviderError(
        `Unsupported media type for base64 audio: ${mediaType}`,
      );
    }
    return {
      type: 'audio',
      source: { type: 'base64', media_type: mediaType, data: decoded.base64 },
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
      if (part.audioUrl.truncated === true) {
        blocks.push({ type: 'text', text: TRUNCATED_AUDIO_OMITTED_TEXT });
      } else if (audioIn) {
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
      if (part.audioUrl.truncated === true) {
        blocks.push({ type: 'text', text: TRUNCATED_AUDIO_OMITTED_TEXT } satisfies TextBlockParam);
      } else if (audioIn) {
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
    for (const block of toolCallsToAnthropicBlocks(message.toolCalls, includeToolSignature)) {
      blocks.push(block);
    }
  }

  return attach({ role: role, content: blocks });
}

function toolCallsToAnthropicBlocks(
  toolCalls: readonly ToolCall[],
  includeToolSignature: boolean,
): ToolUseBlockParam[] {
  const out: ToolUseBlockParam[] = [];
  for (const tc of toolCalls) {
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
    out.push(block);
  }
  return out;
}

function shouldKeepConvertedMessage(message: MessageParam): boolean {
  return message.role !== 'assistant' || message.content.length > 0;
}

const ANTHROPIC_NON_SERVER_BLOCK_TYPES: ReadonlySet<string> = new Set([
  'text',
  'thinking',
  'redacted_thinking',
  'tool_use',
  'fallback',
]);

const DEFAULT_ANTHROPIC_PAUSE_TURN_MAX_HOPS = 16;
const DEFAULT_ANTHROPIC_TOOL_INPUT_SUMMARY_CHARS = 300;
const DEFAULT_ANTHROPIC_TOOL_OUTPUT_SUMMARY_CHARS = 500;

interface WritableNativeCodeFact {
  language?: string;
  code?: string;
  stdout?: string;
  stderr?: string;
  outcome?: string;
}

interface AnthropicFactDraft {
  id?: string;
  category: NativeFactCategory;
  toolName: string;
  status: NativeFactStatus;
  query?: string;
  sources: NativeSourceCitation[];
  codeExecution?: WritableNativeCodeFact;
  summary?: string;
  sawResult?: boolean;
}

interface AnthropicServerToolCounters {
  webSearch: number;
  webFetch: number;
  code: number;
  image: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function positiveCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function normalizeAnthropicEndpointForOrigin(baseUrl: string | undefined): string {
  const raw = (baseUrl ?? 'https://api.anthropic.com').trim();
  if (raw.length === 0) return 'https://api.anthropic.com';
  try {
    const parsed = new URL(raw);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

function defaultAnthropicNativeBaseOrigin(baseUrl: string | undefined, model: string): string {
  return JSON.stringify(['anthropic', normalizeAnthropicEndpointForOrigin(baseUrl), model]);
}

function isAnthropicServerToolResultType(type: string): boolean {
  return type !== 'tool_result' && type.endsWith('_tool_result');
}

function isAnthropicServerToolUseType(type: string): boolean {
  return type === 'server_tool_use' || type === 'mcp_tool_use';
}

function isAnthropicServerExecutionBlockType(type: string): boolean {
  return isAnthropicServerToolUseType(type) || isAnthropicServerToolResultType(type);
}

function isAnthropicServerStateBlockType(type: string): boolean {
  return !ANTHROPIC_NON_SERVER_BLOCK_TYPES.has(type);
}

function nativeReplayDigest(message: Pick<Message, 'content' | 'toolCalls'>): string {
  const content = message.content.map((part) => {
    if (part.type !== 'think' || part.reasoningOrigin === undefined) return part;
    const { reasoningOrigin: _origin, ...rest } = part;
    return rest;
  });
  return computeNativeContentDigest({ content, toolCalls: message.toolCalls });
}

function anthropicServerToolCategory(name: string, rawType: string): NativeFactCategory {
  const n = name.toLowerCase();
  const t = rawType.toLowerCase();
  if (t.startsWith('mcp_')) return 'mcp';
  if (n.includes('fetch') || n.includes('url') || t.includes('web_fetch')) return 'web';
  if (n.includes('search') || t.includes('web_search')) return 'web';
  if (n.includes('code') || n.includes('bash') || n.includes('execution') || t.includes('code_execution')) return 'code';
  if (n.startsWith('mcp') || t.startsWith('mcp_')) return 'mcp';
  return 'custom';
}

function mergeAnthropicSource(
  list: readonly NativeSourceCitation[],
  source: NativeSourceCitation,
): NativeSourceCitation[] {
  const sourceKey = `${source.url ?? ''}\0${source.title ?? ''}`;
  const idx = list.findIndex(
    (item) =>
      (source.url !== undefined && item.url === source.url) ||
      `${item.url ?? ''}\0${item.title ?? ''}` === sourceKey,
  );
  if (idx === -1) return [...list, source];
  const existing = list[idx]!;
  const merged: NativeSourceCitation = {
    url: source.url ?? existing.url,
    title: existing.title ?? source.title,
    snippet: existing.snippet ?? source.snippet,
    startIndex: existing.startIndex ?? source.startIndex,
    endIndex: existing.endIndex ?? source.endIndex,
  };
  const next = [...list];
  next[idx] = merged;
  return next;
}

function finalizeAnthropicRawBlockInput(
  block: Record<string, unknown>,
  inputJson: string,
): void {
  if (inputJson.trim().length === 0) return;
  try {
    block['input'] = JSON.parse(inputJson) as unknown;
  } catch {
    return;
  }
}

function resolveSummaryCharLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function clipSummaryText(text: string, limit: number): string {
  return limit === 0 ? text : text.slice(0, limit);
}

function anthropicToolResultErrorSummary(content: unknown): string | undefined {
  const candidates = Array.isArray(content)
    ? content.filter(isPlainRecord)
    : isPlainRecord(content)
      ? [content]
      : [];
  for (const entry of candidates) {
    const errCode = entry['error_code'];
    const type = stringOrUndefined(entry['type']);
    if (errCode !== undefined && errCode !== null) {
      return typeof errCode === 'string' ? errCode : JSON.stringify(errCode);
    }
    if (type !== undefined && (type.endsWith('_error') || type === 'error')) {
      return stringOrUndefined(entry['message']) ?? type;
    }
  }
  return undefined;
}

function anthropicToolResultTextContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content.length > 0 ? content : undefined;
  if (Array.isArray(content)) {
    const text = content
      .map((item) => (isPlainRecord(item) ? stringOrUndefined(item['text']) : undefined))
      .filter((t): t is string => t !== undefined && t.length > 0)
      .join('\n');
    return text.length > 0 ? text : undefined;
  }
  if (isPlainRecord(content)) {
    return stringOrUndefined(content['message']) ?? stringOrUndefined(content['error']);
  }
  return undefined;
}

function buildAnthropicNativeFacts(
  rawBlocks: readonly Record<string, unknown>[],
  summaryLimits?: NativeSummaryLimits,
): NativeFact[] {
  const maxInputChars = resolveSummaryCharLimit(
    summaryLimits?.max_tool_input_chars ?? summaryLimits?.maxToolInputChars,
    DEFAULT_ANTHROPIC_TOOL_INPUT_SUMMARY_CHARS,
  );
  const maxOutputChars = resolveSummaryCharLimit(
    summaryLimits?.max_tool_output_chars ?? summaryLimits?.maxToolOutputChars,
    DEFAULT_ANTHROPIC_TOOL_OUTPUT_SUMMARY_CHARS,
  );
  const drafts: AnthropicFactDraft[] = [];
  const byServerToolId = new Map<string, AnthropicFactDraft>();

  for (const block of rawBlocks) {
    const type = stringOrUndefined(block['type']) ?? '';
    if (isAnthropicServerToolUseType(type)) {
      const id = stringOrUndefined(block['id']);
      const name = stringOrUndefined(block['name']) || (type === 'mcp_tool_use' ? 'mcp_tool' : 'server_tool');
      const input = isPlainRecord(block['input']) ? block['input'] : undefined;
      const category = anthropicServerToolCategory(name, type);
      const query = stringOrUndefined(input?.['query']);
      const url = stringOrUndefined(input?.['url']);
      const code = stringOrUndefined(input?.['code'] ?? input?.['command']);
      const language = stringOrUndefined(input?.['language']);
      const draft: AnthropicFactDraft = {
        id,
        category,
        toolName: name,
        status: 'incomplete',
        sources: url !== undefined ? [{ url }] : [],
        sawResult: false,
      };
      if (query !== undefined) draft.query = query;
      else if (input === undefined && typeof block['input'] === 'string' && category === 'web') {
        draft.query = block['input'];
      }
      if (category === 'code' && (code !== undefined || language !== undefined)) {
        const ce: WritableNativeCodeFact = {};
        if (code !== undefined) ce.code = code;
        if (language !== undefined) ce.language = language;
        draft.codeExecution = ce;
      }
      if (category === 'custom' && block['input'] !== undefined) {
        draft.summary = clipSummaryText(JSON.stringify(block['input']) ?? '', maxInputChars);
      }
      drafts.push(draft);
      if (id !== undefined) byServerToolId.set(id, draft);
      continue;
    }

    if (!isAnthropicServerToolResultType(type)) continue;

    const toolUseId = stringOrUndefined(block['tool_use_id']);
    const inferredName = type.slice(0, -'_tool_result'.length);
    let draft = toolUseId !== undefined ? byServerToolId.get(toolUseId) : undefined;
    if (draft === undefined) {
      draft = {
        id: toolUseId,
        category: anthropicServerToolCategory(inferredName, type),
        toolName: inferredName,
        status: 'completed',
        sources: [],
        sawResult: true,
      };
      drafts.push(draft);
      if (toolUseId !== undefined) byServerToolId.set(toolUseId, draft);
    }
    draft.sawResult = true;

    const content = block['content'];
    const errorSummary = anthropicToolResultErrorSummary(content) ??
      (block['error_code'] !== undefined && block['error_code'] !== null
        ? typeof block['error_code'] === 'string' ? block['error_code'] : JSON.stringify(block['error_code'])
        : undefined);
    if (block['is_error'] === true) {
      draft.status = 'failed';
      draft.summary = clipSummaryText(
        anthropicToolResultTextContent(content) ?? errorSummary ?? 'Tool execution failed',
        maxOutputChars,
      );
      continue;
    }
    if (errorSummary !== undefined) {
      draft.status = 'failed';
      draft.summary = clipSummaryText(errorSummary, maxOutputChars);
      continue;
    }
    if (type === 'mcp_tool_result') {
      const textContent = anthropicToolResultTextContent(content);
      if (textContent !== undefined) draft.summary = clipSummaryText(textContent, maxOutputChars);
      draft.status = 'completed';
      continue;
    }

    if (type === 'web_search_tool_result') {
      if (Array.isArray(content)) {
        let sources = draft.sources;
        for (const item of content) {
          if (!isPlainRecord(item)) continue;
          const url = stringOrUndefined(item['url']);
          const title = stringOrUndefined(item['title']);
          const snippet = stringOrUndefined(item['snippet']);
          if (url === undefined && title === undefined) continue;
          sources = mergeAnthropicSource(sources, {
            ...(url !== undefined ? { url } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(snippet !== undefined ? { snippet } : {}),
          });
        }
        draft.sources = sources;
        draft.status = 'completed';
      } else if (isPlainRecord(content)) {
        draft.status = 'completed';
      }
    } else if (type === 'web_fetch_tool_result') {
      if (isPlainRecord(content)) {
        const url = stringOrUndefined(content['url']);
        const title = stringOrUndefined(content['title']);
        if (url !== undefined || title !== undefined) {
          draft.sources = mergeAnthropicSource(draft.sources, {
            ...(url !== undefined ? { url } : {}),
            ...(title !== undefined ? { title } : {}),
          });
        }
        draft.status = 'completed';
      }
    } else if (
      type === 'code_execution_tool_result' ||
      type === 'bash_code_execution_tool_result' ||
      type === 'text_editor_code_execution_tool_result' ||
      (draft.category === 'code' && isPlainRecord(content))
    ) {
      const payload = isPlainRecord(content) ? content : block;
      const stdout = stringOrUndefined(payload['stdout']) ?? stringOrUndefined(payload['output']);
      const stderr = stringOrUndefined(payload['stderr']);
      const returnCode = typeof payload['return_code'] === 'number' ? payload['return_code'] : undefined;
      const outcome = stringOrUndefined(payload['outcome']);
      const ce: WritableNativeCodeFact = { ...draft.codeExecution };
      if (stdout !== undefined) ce.stdout = stdout;
      if (stderr !== undefined) ce.stderr = stderr;
      if (outcome !== undefined) ce.outcome = outcome;
      else if (returnCode !== undefined) ce.outcome = String(returnCode);
      draft.codeExecution = ce;
      draft.category = 'code';
      draft.status =
        returnCode !== undefined
          ? returnCode === 0 ? 'completed' : 'failed'
          : outcome !== undefined && !outcome.includes('OK') && outcome !== 'completed'
            ? 'failed'
            : 'completed';
    } else if (typeof content === 'string' && content.length > 0) {
      draft.summary = clipSummaryText(content, maxOutputChars);
      draft.status = 'completed';
    } else if (Array.isArray(content)) {
      const text = content
        .map((item) => (isPlainRecord(item) ? stringOrUndefined(item['text']) : undefined))
        .filter((t): t is string => t !== undefined && t.length > 0)
        .join('\n');
      if (text.length > 0) draft.summary = clipSummaryText(text, maxOutputChars);
      draft.status = 'completed';
    } else if (isPlainRecord(content)) {
      draft.status = 'completed';
    }
  }

  let allCitations: NativeSourceCitation[] = [];
  for (const block of rawBlocks) {
    if (block['type'] !== 'text' || !Array.isArray(block['citations'])) continue;
    for (const rawCitation of block['citations']) {
      if (!isPlainRecord(rawCitation)) continue;
      const url = stringOrUndefined(rawCitation['url']);
      const title = stringOrUndefined(rawCitation['title']) ?? stringOrUndefined(rawCitation['document_title']);
      const snippet = stringOrUndefined(rawCitation['cited_text']);
      if (url === undefined && title === undefined && snippet === undefined) continue;
      allCitations = mergeAnthropicSource(allCitations, {
        ...(url !== undefined ? { url } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
      });
    }
  }

  if (allCitations.length > 0) {
    const webDrafts = drafts.filter((d) => d.category === 'web');
    const unmatched: NativeSourceCitation[] = [];
    for (const citation of allCitations) {
      const matchingDraft =
        citation.url !== undefined
          ? webDrafts.find((d) => d.sources.some((s) => s.url === citation.url))
          : undefined;
      if (matchingDraft !== undefined) {
        matchingDraft.sources = mergeAnthropicSource(matchingDraft.sources, citation);
      } else {
        unmatched.push(citation);
      }
    }
    if (unmatched.length > 0) {
      const firstWeb = webDrafts[0];
      if (firstWeb !== undefined) {
        for (const citation of unmatched) {
          firstWeb.sources = mergeAnthropicSource(firstWeb.sources, citation);
        }
      } else {
        drafts.push({
          category: 'web',
          toolName: 'web_search',
          status: 'completed',
          sources: unmatched,
        });
      }
    }
  }

  return drafts.map((draft) => {
    const sources = dedupeAnthropicSources(draft.sources);
    const fact: NativeFact = {
      protocol: 'anthropic',
      category: draft.category,
      toolName: draft.toolName,
      status: draft.status,
      ...(draft.id !== undefined ? { id: draft.id } : {}),
      ...(draft.query !== undefined ? { query: draft.query } : {}),
      ...(sources.length > 0 ? { sources } : {}),
      ...(draft.codeExecution !== undefined ? { codeExecution: { ...draft.codeExecution } satisfies NativeCodeExecutionFact } : {}),
      ...(draft.summary !== undefined ? { summary: draft.summary } : {}),
    };
    return fact;
  });
}

function dedupeAnthropicSources(
  sources: readonly NativeSourceCitation[],
): NativeSourceCitation[] {
  let out: NativeSourceCitation[] = [];
  for (const s of sources) out = mergeAnthropicSource(out, s);
  return out;
}

function combineAnthropicServerToolUsage(
  factsUsage: NativeServerToolUsage | undefined,
  counters: AnthropicServerToolCounters,
): NativeServerToolUsage | undefined {
  const pick = (a?: number, b?: number): number | undefined => {
    const v = Math.max(a ?? 0, b ?? 0);
    return v > 0 ? v : undefined;
  };
  const webSearchCalls = pick(factsUsage?.webSearchCalls, counters.webSearch);
  const webFetchCalls = pick(factsUsage?.webFetchCalls, counters.webFetch);
  const codeExecutionCalls = pick(factsUsage?.codeExecutionCalls, counters.code);
  const imageGenerationCalls = pick(factsUsage?.imageGenerationCalls, counters.image);
  const fileSearchCalls = factsUsage?.fileSearchCalls;
  const mcpCalls = factsUsage?.mcpCalls;
  const otherCalls = factsUsage?.otherCalls;
  if (
    webSearchCalls === undefined &&
    webFetchCalls === undefined &&
    codeExecutionCalls === undefined &&
    imageGenerationCalls === undefined &&
    fileSearchCalls === undefined &&
    mcpCalls === undefined &&
    otherCalls === undefined
  ) {
    return undefined;
  }
  return {
    ...(webSearchCalls !== undefined ? { webSearchCalls } : {}),
    ...(webFetchCalls !== undefined ? { webFetchCalls } : {}),
    ...(codeExecutionCalls !== undefined ? { codeExecutionCalls } : {}),
    ...(imageGenerationCalls !== undefined ? { imageGenerationCalls } : {}),
    ...(fileSearchCalls !== undefined ? { fileSearchCalls } : {}),
    ...(mcpCalls !== undefined ? { mcpCalls } : {}),
    ...(otherCalls !== undefined ? { otherCalls } : {}),
  };
}

function anthropicBlockProgressKey(block: Record<string, unknown>): string | undefined {
  const type = stringOrUndefined(block['type']) ?? '';
  if (type === 'text' && (stringOrUndefined(block['text'])?.trim().length ?? 0) === 0) {
    return undefined;
  }
  if (
    type === 'thinking' &&
    (stringOrUndefined(block['thinking'])?.trim().length ?? 0) === 0 &&
    (stringOrUndefined(block['signature'])?.length ?? 0) === 0
  ) {
    return undefined;
  }
  if (typeof block['id'] === 'string' && block['id'].length > 0) {
    return `id:${type}:${block['id']}:${JSON.stringify(block['input'] ?? null)}`;
  }
  return `json:${JSON.stringify(block)}`;
}

function anthropicHopHasProgress(
  hopBlocks: readonly Record<string, unknown>[],
  seenKeys: Set<string>,
): boolean {
  let progress = false;
  for (const block of hopBlocks) {
    const key = anthropicBlockProgressKey(block);
    if (key === undefined) continue;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      progress = true;
    }
  }
  return progress;
}

function resolveMaxPauseTurnHops(...candidates: readonly unknown[]): number | null {
  for (const candidate of candidates) {
    if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate < 0) continue;
    if (candidate === 0) return null;
    return Math.max(1, Math.floor(candidate));
  }
  return DEFAULT_ANTHROPIC_PAUSE_TURN_MAX_HOPS;
}

function splitNativeReplayOrigin(origin: string): { base: string; scope?: string } {
  const idx = origin.indexOf('\0scope:');
  if (idx === -1) return { base: origin };
  const scope = origin.slice(idx + '\0scope:'.length);
  return { base: origin.slice(0, idx), ...(scope.length > 0 ? { scope } : {}) };
}

function resolveAnthropicNativeBaseOrigin(
  nativeReplayOrigin: string | undefined,
  baseUrl: string | undefined,
  model: string,
  authPrincipal: string,
): string {
  const rawBase = nativeReplayOrigin === undefined
    ? defaultAnthropicNativeBaseOrigin(baseUrl, model)
    : splitNativeReplayOrigin(nativeReplayOrigin).base;
  let tuple: unknown;
  try {
    tuple = JSON.parse(rawBase) as unknown;
  } catch {
    tuple = undefined;
  }
  const hasAuthPrincipal = authPrincipal.length > 0 && authPrincipal !== 'anonymous';
  if (Array.isArray(tuple) && tuple.length >= 5 && tuple.slice(0, 5).every((item) => typeof item === 'string')) {
    if (tuple.length >= 6 && (!hasAuthPrincipal || tuple[5] === authPrincipal)) return rawBase;
    if (tuple.length === 5 && !hasAuthPrincipal) return rawBase;
    return JSON.stringify([...tuple.slice(0, 5), authPrincipal]);
  }
  const fallbackPrefix = ['anthropic', 'anthropic', '', normalizeAnthropicEndpointForOrigin(baseUrl), model];
  return hasAuthPrincipal ? JSON.stringify([...fallbackPrefix, authPrincipal]) : JSON.stringify(fallbackPrefix);
}

function compactStringHeaders(
  source: Readonly<Record<string, string | null>> | undefined,
): Record<string, string> | undefined {
  if (source === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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

interface AnthropicContinuationHop {
  readonly response: unknown;
  readonly headers?: Headers;
}

interface AnthropicStreamedMessageOptions {
  readonly baseOrigin?: string;
  readonly observedReplayScope?: string;
  readonly requestReplayScope?: string;
  readonly replayScopeHeaders?: readonly string[];
  readonly maxPauseTurnHops?: number | null;
  readonly summaryLimits?: NativeSummaryLimits;
  readonly signal?: AbortSignal;
  readonly onContinuePauseTurn?: (
    assistantBlocks: readonly Record<string, unknown>[],
  ) => Promise<AnthropicContinuationHop>;
}

type AssembledAnthropicBlock =
  | { readonly kind: 'text'; text: string }
  | { readonly kind: 'think'; think: string; encrypted?: string; redacted?: string }
  | { readonly kind: 'tool_use'; id: string; name: string; arguments: string; signature?: string };

class AnthropicStreamedMessage implements StreamedMessage {
  private _id: string | null = null;
  private _usage: TokenUsage | null = null;
  private _completedUsage: TokenUsage | null = null;
  private _hopUsage: TokenUsage | null = null;
  private _finishReason: FinishReason | null = null;
  private _rawFinishReason: string | null = null;
  private readonly _iter: AsyncGenerator<StreamedMessagePart>;
  private _controller?: AbortController;
  private _completedNormally = false;
  private _continuationBlocked = false;
  private _sawMessageStop = false;
  private _sawFallbackMessage = false;
  private _sawToolUse = false;
  private _hostedToolExecuted = false;
  private _hasNativeArtifacts = false;
  private _serverToolUsage: NativeServerToolUsage | undefined;
  private _observedReplayScope: string | undefined;
  private _rawOrderedBlocks: Record<string, unknown>[] = [];
  private _hopServerTool: AnthropicServerToolCounters = { webSearch: 0, webFetch: 0, code: 0, image: 0 };
  private _totalServerTool: AnthropicServerToolCounters = { webSearch: 0, webFetch: 0, code: 0, image: 0 };
  private _onIdleActivity?: () => void;
  private readonly _baseOrigin: string;
  private readonly _requestReplayScope?: string;
  private readonly _replayScopeHeaders: readonly string[];
  private readonly _maxPauseTurnHops: number | null;
  private readonly _summaryLimits?: NativeSummaryLimits;
  private readonly _signal?: AbortSignal;
  private readonly _onContinuePauseTurn?: (
    assistantBlocks: readonly Record<string, unknown>[],
  ) => Promise<AnthropicContinuationHop>;

  get completionAuthority(): 'normal' | undefined { return this._completedNormally && !this._continuationBlocked ? 'normal' : undefined; }
  get thinkingOnlyRecoveryBlocked(): boolean { return this._continuationBlocked; }
  get hostedToolExecuted(): boolean { return this._hostedToolExecuted; }
  get hasNativeArtifacts(): boolean { return this._hasNativeArtifacts; }
  get serverToolUsage(): NativeServerToolUsage | undefined { return this._serverToolUsage; }
  get observedReplayScope(): string | undefined { return this._observedReplayScope; }

  setIdleActivityCallback(onActivity: () => void): void {
    this._onIdleActivity = onActivity;
  }

  cancel(): void { this._controller?.abort(); }

  commitMessage(message: Message): void {
    if (!this._sawMessageStop) return;
    this._settleThread(message);
    const facts = buildAnthropicNativeFacts(this._rawOrderedBlocks, this._summaryLimits);
    this._serverToolUsage = combineAnthropicServerToolUsage(serverToolUsageFromFacts(facts), this._totalServerTool);
    const hasNativeBlocks = this._rawOrderedBlocks.some((block) => {
      if (!isPlainRecord(block)) return false;
      const type = stringOrUndefined(block['type']);
      return type !== undefined && isAnthropicServerStateBlockType(type);
    });
    if (facts.length === 0 && !hasNativeBlocks) {
      delete message.native;
      return;
    }
    let replay: MessageNativeReplay | undefined;
    if (
      this._completedNormally &&
      this._finishReason === 'completed' &&
      this._rawFinishReason !== 'pause_turn' &&
      this._rawOrderedBlocks.length > 0
    ) {
      replay = {
        protocol: 'anthropic',
        origin: formatNativeReplayOrigin(this._baseOrigin, this._observedReplayScope ?? this._requestReplayScope),
        contentDigest: nativeReplayDigest(message),
        items: structuredClone(this._rawOrderedBlocks),
      };
    }
    const native: MessageNative = {
      facts,
      ...(replay !== undefined ? { replay } : {}),
    };
    message.native = native;
  }

  constructor(
    response: unknown,
    isStream: boolean,
    private readonly _convertErrorHook?:
      | ((error: unknown) => ChatProviderError | undefined)
      | undefined,
    private readonly _onThreadSettle?: (settlement: AnthropicThreadSettlement | null) => void,
    nativeOptions?: AnthropicStreamedMessageOptions,
  ) {
    this._baseOrigin = nativeOptions?.baseOrigin ?? defaultAnthropicNativeBaseOrigin(undefined, '');
    this._observedReplayScope = nativeOptions?.observedReplayScope;
    this._requestReplayScope = nativeOptions?.requestReplayScope;
    this._replayScopeHeaders = nativeOptions?.replayScopeHeaders ?? DEFAULT_REPLAY_SCOPE_HEADERS;
    this._maxPauseTurnHops = nativeOptions !== undefined && 'maxPauseTurnHops' in nativeOptions
      ? nativeOptions.maxPauseTurnHops ?? null
      : DEFAULT_ANTHROPIC_PAUSE_TURN_MAX_HOPS;
    this._summaryLimits = nativeOptions?.summaryLimits;
    this._signal = nativeOptions?.signal;
    this._onContinuePauseTurn = nativeOptions?.onContinuePauseTurn;
    if (isStream) {
      this._controller = (response as { controller?: AbortController }).controller;
      this._iter = this._convertStreamResponse(response as AsyncIterable<MessageStreamEvent>);
    } else {
      this._iter = this._convertNonStreamResponse(response as Record<string, unknown>);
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

  private _extractUsage(usage: Record<string, unknown>): void {
    const inputOther = typeof usage['input_tokens'] === 'number'
      ? sanitizeTokenCount(usage['input_tokens'])
      : undefined;
    const output = typeof usage['output_tokens'] === 'number'
      ? sanitizeTokenCount(usage['output_tokens'])
      : undefined;
    const inputCacheRead = typeof usage['cache_read_input_tokens'] === 'number'
      ? sanitizeTokenCount(usage['cache_read_input_tokens'])
      : undefined;
    const inputCacheCreation = typeof usage['cache_creation_input_tokens'] === 'number'
      ? sanitizeTokenCount(usage['cache_creation_input_tokens'])
      : undefined;
    if (
      inputOther === undefined && output === undefined &&
      inputCacheRead === undefined && inputCacheCreation === undefined
    ) return;
    const current = this._hopUsage ?? {
      inputOther: 0,
      output: 0,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    };
    this._hopUsage = {
      inputOther: inputOther ?? current.inputOther,
      output: output ?? current.output,
      inputCacheRead: inputCacheRead ?? current.inputCacheRead,
      inputCacheCreation: inputCacheCreation ?? current.inputCacheCreation,
    };
    this._usage = this._completedUsage === null ? this._hopUsage : addUsage(this._completedUsage, this._hopUsage);
  }

  private _completeHopUsage(): void {
    if (this._hopUsage !== null) {
      this._completedUsage =
        this._completedUsage === null ? this._hopUsage : addUsage(this._completedUsage, this._hopUsage);
    }
    this._hopUsage = null;
    this._usage = this._completedUsage;
  }

  private _extractServerToolCounters(usage: Record<string, unknown>): void {
    const stu = usage['server_tool_use'];
    if (!isPlainRecord(stu)) return;
    for (const value of Object.values(stu)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        this._hostedToolExecuted = true;
        break;
      }
    }
    this._hopServerTool.webSearch = Math.max(this._hopServerTool.webSearch, positiveCount(stu['web_search_requests']));
    this._hopServerTool.webFetch = Math.max(this._hopServerTool.webFetch, positiveCount(stu['web_fetch_requests']));
    this._hopServerTool.code = Math.max(this._hopServerTool.code, positiveCount(stu['code_execution_requests']));
    this._hopServerTool.image = Math.max(this._hopServerTool.image, positiveCount(stu['image_generation_requests']));
  }

  private _completeHopServerToolCounters(): void {
    this._totalServerTool = {
      webSearch: this._totalServerTool.webSearch + this._hopServerTool.webSearch,
      webFetch: this._totalServerTool.webFetch + this._hopServerTool.webFetch,
      code: this._totalServerTool.code + this._hopServerTool.code,
      image: this._totalServerTool.image + this._hopServerTool.image,
    };
    this._hopServerTool = { webSearch: 0, webFetch: 0, code: 0, image: 0 };
  }

  private _captureObservedScope(headers: Headers | undefined): void {
    if (headers === undefined) return;
    const scope = extractReplayScopeFromHeaders(headers, this._replayScopeHeaders);
    if (scope !== undefined) this._observedReplayScope = scope;
  }

  private _canContinuePauseTurn(hopProgress: boolean, pauseContinuations: number): boolean {
    return (
      this._rawFinishReason === 'pause_turn' &&
      this._onContinuePauseTurn !== undefined &&
      this._signal?.aborted !== true &&
      this._controller?.signal.aborted !== true &&
      hopProgress &&
      (this._maxPauseTurnHops === null || pauseContinuations < this._maxPauseTurnHops)
    );
  }

  private _notePauseStoppedWithArtifacts(): void {
    this._completedNormally = false;
    this._hasNativeArtifacts = true;
  }

  private async *_convertNonStreamResponse(
    firstResponse: Record<string, unknown>,
  ): AsyncGenerator<StreamedMessagePart> {
    const allRawBlocks: Record<string, unknown>[] = [];
    const assembledContent: ContentPart[] = [];
    const assembledToolCalls: ToolCall[] = [];
    const seenBlockKeys = new Set<string>();
    let current = firstResponse;
    let pauseContinuations = 0;

    for (;;) {
      if (this._signal?.aborted === true || this._controller?.signal.aborted === true) {
        throw createAbortError();
      }
      if (typeof current['id'] === 'string') this._id = current['id'];
      const usage = current['usage'];
      if (isPlainRecord(usage)) {
        if (hasFallbackMessageIteration(usage)) this._sawFallbackMessage = true;
        this._extractUsage(usage);
        this._extractServerToolCounters(usage);
      }
      const rawStop = current['stop_reason'];
      this._captureStopReason(typeof rawStop === 'string' || rawStop === null ? rawStop : undefined);
      this._completedNormally = this._finishReason === 'completed';

      const rawContent = Array.isArray(current['content'])
        ? current['content'].filter(isPlainRecord).map((block) => structuredClone(block))
        : [];
      const hopRawBlocks: Record<string, unknown>[] = [];

      for (const block of rawContent) {
        const blockType = stringOrUndefined(block['type']) ?? '';
        hopRawBlocks.push(block);
        if (blockType === 'fallback') this._sawFallbackMessage = true;
        if (blockType === 'tool_use') this._sawToolUse = true;
        if (!ANTHROPIC_NON_SERVER_BLOCK_TYPES.has(blockType) || blockType === 'fallback') {
          this._continuationBlocked = true;
        }
        if (isAnthropicServerExecutionBlockType(blockType)) this._hostedToolExecuted = true;

        switch (blockType) {
          case 'text': {
            const text = stringOrUndefined(block['text']);
            if (text !== undefined) {
              const part: ContentPart = { type: 'text', text };
              assembledContent.push(part);
              yield part;
            }
            break;
          }
          case 'thinking': {
            const signature = stringOrUndefined(block['signature']);
            const part: ContentPart = signature !== undefined
              ? { type: 'think', think: stringOrUndefined(block['thinking']) ?? '', encrypted: signature }
              : { type: 'think', think: stringOrUndefined(block['thinking']) ?? '' };
            assembledContent.push(part);
            yield part;
            break;
          }
          case 'redacted_thinking': {
            const data = stringOrUndefined(block['data']);
            const part: ContentPart = data !== undefined && data.length > 0
              ? { type: 'think', think: '', redacted: data }
              : { type: 'think', think: '' };
            assembledContent.push(part);
            yield part;
            break;
          }
          case 'tool_use': {
            const signature = stringOrUndefined(block['signature']);
            const toolCall: ToolCall = {
              type: 'function',
              id: stringOrUndefined(block['id']) ?? crypto.randomUUID(),
              name: stringOrUndefined(block['name']) ?? '',
              arguments: block['input'] !== undefined ? JSON.stringify(block['input']) : null,
              extras: signature !== undefined && signature.length > 0 ? { anthropic_tool_signature: signature } : undefined,
            };
            assembledToolCalls.push(toolCall);
            yield toolCall;
            break;
          }
          default:
            break;
        }
      }

      allRawBlocks.push(...hopRawBlocks);
      this._sawMessageStop = true;
      this._completeHopUsage();
      this._completeHopServerToolCounters();
      this._rawOrderedBlocks = allRawBlocks;
      this._refreshFactsAndUsage();
      const hopProgress = anthropicHopHasProgress(hopRawBlocks, seenBlockKeys);

      if (!this._canContinuePauseTurn(hopProgress, pauseContinuations)) {
        if (this._rawFinishReason === 'pause_turn') this._notePauseStoppedWithArtifacts();
        break;
      }

      pauseContinuations += 1;
      const hop = await this._onContinuePauseTurn!(allRawBlocks).catch((error: unknown) => {
        throw convertAnthropicError(error, this._convertErrorHook);
      });
      this._captureObservedScope(hop.headers);
      current = hop.response as Record<string, unknown>;
    }

    this._settleThread({
      role: 'assistant',
      content: assembledContent,
      toolCalls: assembledToolCalls,
    });
  }

  private _refreshFactsAndUsage(): void {
    this._serverToolUsage = combineAnthropicServerToolUsage(
      serverToolUsageFromFacts(buildAnthropicNativeFacts(this._rawOrderedBlocks, this._summaryLimits)),
      this._totalServerTool,
    );
  }

  private async *_convertStreamResponse(
    firstResponse: AsyncIterable<MessageStreamEvent>,
  ): AsyncGenerator<StreamedMessagePart> {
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

    const allRawBlocks: Record<string, unknown>[] = [];
    const seenBlockKeys = new Set<string>();
    let currentResponse = firstResponse;
    let hopBlockOffset = 0;
    let pauseContinuations = 0;

    for (;;) {
      try {
        const toolUseBlockIndexes = new Set<number>();
        const serverBlockByIndex = new Map<number, { raw: Record<string, unknown>; inputJson: string }>();
        const rawBlocksByIndex = new Map<number, Record<string, unknown>>();
        const toolInputJsonByIndex = new Map<number, string>();
        const assembledBlocks = new Map<number, AssembledAnthropicBlock>();
        const assembledOrder: number[] = [];
        let maxBlockIndexSeen = -1;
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

        let sawMessageStop = false;
        for await (const event of currentResponse) {
          this._onIdleActivity?.();
          const evt = event as unknown as Record<string, unknown>;
          const eventType = stringOrUndefined(evt['type']) ?? '';

          if (eventType === 'message_start') {
            const message = isPlainRecord(evt['message']) ? evt['message'] : {};
            if (typeof message['id'] === 'string') this._id = message['id'];
            const usage = isPlainRecord(message['usage']) ? message['usage'] : undefined;
            if (usage !== undefined) {
              if (hasFallbackMessageIteration(usage)) this._sawFallbackMessage = true;
              this._extractUsage(usage);
              this._extractServerToolCounters(usage);
            }
          } else if (eventType === 'content_block_start') {
            const blockRec = isPlainRecord(evt['content_block']) ? evt['content_block'] : {};
            const rawBlock = structuredClone(blockRec);
            const blockType = stringOrUndefined(rawBlock['type']) ?? '';
            const blockIndex = typeof evt['index'] === 'number' ? evt['index'] : 0;
            maxBlockIndexSeen = Math.max(maxBlockIndexSeen, blockIndex);
            rawBlocksByIndex.set(blockIndex, rawBlock);
            if (blockType === 'fallback') this._sawFallbackMessage = true;
            if (blockType === 'tool_use') this._sawToolUse = true;
            if (!ANTHROPIC_NON_SERVER_BLOCK_TYPES.has(blockType)) this._continuationBlocked = true;
            if (isAnthropicServerExecutionBlockType(blockType)) this._hostedToolExecuted = true;
            if (isAnthropicServerStateBlockType(blockType)) {
              serverBlockByIndex.set(blockIndex, { raw: rawBlock, inputJson: '' });
            }

            switch (blockType) {
              case 'text': {
                const text = stringOrUndefined(rawBlock['text']) ?? '';
                if (text.trim().length > 0) streamed.text = true;
                assembledOrder.push(blockIndex);
                assembledBlocks.set(blockIndex, { kind: 'text', text });
                if (text.length > 0) yield { type: 'text', text };
                break;
              }
              case 'thinking': {
                const thinking = stringOrUndefined(rawBlock['thinking']) ?? '';
                const signature = stringOrUndefined(rawBlock['signature']);
                const sigStr = signature !== undefined && signature.length > 0 ? signature : undefined;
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
                const data = stringOrUndefined(rawBlock['data']);
                const hasData = data !== undefined && data.length > 0;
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
                const id = stringOrUndefined(rawBlock['id']) ?? '';
                const name = stringOrUndefined(rawBlock['name']) ?? '';
                const signature = stringOrUndefined(rawBlock['signature']);
                const sigStr = signature !== undefined && signature.length > 0 ? signature : undefined;
                streamed.tool = true;
                toolUseBlockIndexes.add(blockIndex);
                toolInputJsonByIndex.set(blockIndex, '');
                assembledOrder.push(blockIndex);
                assembledBlocks.set(blockIndex, {
                  kind: 'tool_use',
                  id,
                  name,
                  arguments: '',
                  signature: sigStr,
                });
                yield {
                  type: 'function',
                  id,
                  name,
                  arguments: '',
                  _streamIndex: blockIndex + hopBlockOffset,
                  extras: sigStr !== undefined ? { anthropic_tool_signature: sigStr } : undefined,
                } satisfies ToolCall;
                break;
              }
              default:
                break;
            }
          } else if (eventType === 'content_block_delta') {
            const delta = isPlainRecord(evt['delta']) ? evt['delta'] : {};
            const deltaType = stringOrUndefined(delta['type']) ?? '';
            const blockIndex = typeof evt['index'] === 'number' ? evt['index'] : 0;
            switch (deltaType) {
              case 'text_delta': {
                const text = stringOrUndefined(delta['text']) ?? '';
                if (text.trim().length > 0) streamed.text = true;
                const entry = assembledBlocks.get(blockIndex);
                if (entry?.kind === 'text') entry.text += text;
                const raw = rawBlocksByIndex.get(blockIndex);
                if (raw !== undefined && raw['type'] === 'text') {
                  raw['text'] = (stringOrUndefined(raw['text']) ?? '') + text;
                }
                if (text.length > 0) yield { type: 'text', text };
                break;
              }
              case 'thinking_delta': {
                const thinking = stringOrUndefined(delta['thinking']) ?? '';
                const entry = assembledBlocks.get(blockIndex);
                if (entry?.kind === 'think') entry.think += thinking;
                const raw = rawBlocksByIndex.get(blockIndex);
                if (raw !== undefined && raw['type'] === 'thinking') {
                  raw['thinking'] = (stringOrUndefined(raw['thinking']) ?? '') + thinking;
                }
                if (thinking.length > 0) yield { type: 'think', think: thinking };
                break;
              }
              case 'input_json_delta': {
                const partialJson = stringOrUndefined(delta['partial_json']) ?? '';
                if (toolUseBlockIndexes.has(blockIndex)) {
                  const entry = assembledBlocks.get(blockIndex);
                  if (entry?.kind === 'tool_use') entry.arguments += partialJson;
                  toolInputJsonByIndex.set(blockIndex, (toolInputJsonByIndex.get(blockIndex) ?? '') + partialJson);
                  yield {
                    type: 'tool_call_part',
                    argumentsPart: partialJson,
                    index: blockIndex + hopBlockOffset,
                  };
                } else {
                  const serverBlock = serverBlockByIndex.get(blockIndex);
                  if (serverBlock !== undefined) {
                    serverBlock.inputJson += partialJson;
                  }
                }
                break;
              }
              case 'signature_delta': {
                if (toolUseBlockIndexes.has(blockIndex)) break;
                const signature = stringOrUndefined(delta['signature']) ?? '';
                if (signature.length > 0) {
                  streamed.signed = true;
                  const entry = assembledBlocks.get(blockIndex);
                  if (entry?.kind === 'think') {
                    entry.encrypted = (entry.encrypted ?? '') + signature;
                  }
                  const raw = rawBlocksByIndex.get(blockIndex);
                  if (raw !== undefined && raw['type'] === 'thinking') {
                    raw['signature'] = (stringOrUndefined(raw['signature']) ?? '') + signature;
                  }
                  yield {
                    type: 'think',
                    think: '',
                    encrypted: signature,
                  };
                }
                break;
              }
              case 'citations_delta': {
                const citation = delta['citation'];
                if (isPlainRecord(citation)) {
                  const raw = rawBlocksByIndex.get(blockIndex);
                  if (raw !== undefined) {
                    const existing = Array.isArray(raw['citations']) ? raw['citations'] : [];
                    raw['citations'] = [...existing, structuredClone(citation)];
                  }
                }
                break;
              }
              default:
                break;
            }
          } else if (eventType === 'content_block_stop') {
            const blockIndex = typeof evt['index'] === 'number' ? evt['index'] : 0;
            const raw = rawBlocksByIndex.get(blockIndex);
            if (raw !== undefined) {
              const serverBlock = serverBlockByIndex.get(blockIndex);
              const jsonText = serverBlock !== undefined
                ? serverBlock.inputJson
                : (toolInputJsonByIndex.get(blockIndex) ?? '');
              finalizeAnthropicRawBlockInput(raw, jsonText);
            }
          } else if (eventType === 'error') {
            const streamedError = anthropicApiErrorFromStreamEvent(evt);
            const streamErrorCode = anthropicStreamErrorCode(evt);
            if (streamErrorCode === undefined && preserveSignedThink(streamedError)) return;
            throw markProviderEventError(
              convertAnthropicError(streamedError, this._convertErrorHook),
              streamErrorCode,
            );
          } else if (eventType === 'message_delta') {
            const deltaUsage = isPlainRecord(evt['usage']) ? evt['usage'] : undefined;
            if (deltaUsage !== undefined) {
              if (hasFallbackMessageIteration(deltaUsage)) this._sawFallbackMessage = true;
              this._extractUsage(deltaUsage);
              this._extractServerToolCounters(deltaUsage);
            }
            const messageDeltaPayload = isPlainRecord(evt['delta']) ? evt['delta'] : undefined;
            if (messageDeltaPayload !== undefined && 'stop_reason' in messageDeltaPayload) {
              const rawStop = messageDeltaPayload['stop_reason'];
              this._captureStopReason(typeof rawStop === 'string' || rawStop === null ? rawStop : undefined);
            }
          } else if (eventType === 'message_stop') {
            sawMessageStop = true;
            this._sawMessageStop = true;
            this._completedNormally = this._finishReason === 'completed';
            this._settleThread(buildAssembledMessage());
          }
        }
        if (this._controller?.signal.aborted || this._signal?.aborted) throw createAbortError();
        if (!sawMessageStop) throw new APIConnectionError('Anthropic stream ended before message_stop.');

        for (const [idx, raw] of rawBlocksByIndex) {
          const serverBlock = serverBlockByIndex.get(idx);
          const jsonText = serverBlock !== undefined
            ? serverBlock.inputJson
            : (toolInputJsonByIndex.get(idx) ?? '');
          finalizeAnthropicRawBlockInput(raw, jsonText);
        }
        const hopRawBlocks = [...rawBlocksByIndex.entries()]
          .toSorted(([a], [b]) => a - b)
          .map(([, block]) => block);
        allRawBlocks.push(...hopRawBlocks);
        this._completeHopUsage();
        this._completeHopServerToolCounters();
        this._rawOrderedBlocks = allRawBlocks;
        this._refreshFactsAndUsage();
        const hopProgress = anthropicHopHasProgress(hopRawBlocks, seenBlockKeys);

        if (!this._canContinuePauseTurn(hopProgress, pauseContinuations)) {
          if (this._rawFinishReason === 'pause_turn') this._notePauseStoppedWithArtifacts();
          break;
        }
        hopBlockOffset += maxBlockIndexSeen + 1;
      } catch (error: unknown) {
        this._completedNormally = false;
        this._onThreadSettle?.(null);
        const code = error instanceof AnthropicAPIError
          ? anthropicStreamErrorCode(error.error)
          : readProviderEventErrorCode(error);
        if (code === undefined && preserveSignedThink(error)) return;
        throw markProviderEventError(convertAnthropicError(error, this._convertErrorHook), code);
      }

      pauseContinuations += 1;
      const hop = await this._onContinuePauseTurn!(allRawBlocks);
      this._captureObservedScope(hop.headers);
      this._controller = (hop.response as { controller?: AbortController } | null)?.controller;
      currentResponse = hop.response as AsyncIterable<MessageStreamEvent>;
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
  private readonly _maxPauseTurnHops: number | undefined;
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
    this._maxPauseTurnHops = options.maxPauseTurnHops;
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
    const nativeTools = asNativeToolRequestPlan(options?.nativeTools);
    const auth = mergeProviderRequestAuth(options?.auth, options?.headers);
    const nativeHeaders = sanitizeNativeRequestHeaders(nativeTools?.headers);
    const summaryLimits = nativeTools?.summaryLimits;
    const replayScopeHeaders = nativeTools !== undefined
      ? (nativeTools.replayScopeHeaders ?? [])
      : DEFAULT_REPLAY_SCOPE_HEADERS;
    const replayScopeEnabled = replayScopeHeaders.length > 0;
    const effectiveRequestHeaders = mergeRequestHeaders(
      compactStringHeaders(this._defaultHeaders),
      nativeHeaders,
      auth?.headers,
    );
    const authPrincipal = authPrincipalFingerprint(auth, effectiveRequestHeaders, this._apiKey);
    const baseOrigin = resolveAnthropicNativeBaseOrigin(
      options?.nativeReplayOrigin,
      this._baseUrl,
      this._model,
      authPrincipal,
    );
    const embeddedReplayScope = replayScopeEnabled && options?.nativeReplayOrigin !== undefined
      ? splitNativeReplayOrigin(options.nativeReplayOrigin).scope
      : undefined;
    const requestReplayScope = replayScopeEnabled
      ? extractReplayScopeFromHeaders(effectiveRequestHeaders, replayScopeHeaders)
      : undefined;
    const effectiveOrigin = formatNativeReplayOrigin(baseOrigin, requestReplayScope ?? embeddedReplayScope);
    const { messages: convertedHistory, usedDeferredImages } = this._convertHistoryWithNative(history, {
      effectiveOrigin,
      ...(summaryLimits !== undefined ? { summaryLimits } : {}),
      targetSupportsImageInput: options?.targetSupportsImageInput,
    });
    const messages = mergeConsecutiveUserMessages(
      convertedHistory,
      {
        isUser: (message) => message.role === 'user',
        isToolResultOnly,
        ...(usedDeferredImages
          ? {
              canMerge: (last: MessageParam, next: MessageParam) =>
                (isToolResultOnly(last) && isToolResultOnly(next)) ||
                (!isToolResultOnly(last) && !isToolResultOnly(next)),
            }
          : {}),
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
    if (
      (options?.requestIdentity?.suppressMessagesMetadataUserId === true ||
        options?.requestIdentity?.suppressIdentity === true) &&
      metadata !== undefined
    ) {
      metadata = { ...metadata };
      delete metadata['user_id'];
      if (Object.keys(metadata).length === 0) metadata = undefined;
    }
    if (options?.cacheKey !== undefined && options?.requestIdentity?.suppressIdentity !== true) {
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

    const nativeWireTools: Record<string, unknown>[] = [];
    for (const descriptor of nativeTools?.descriptors ?? []) {
      if (descriptor.wire !== undefined) {
        nativeWireTools.push(structuredClone(descriptor.wire) as Record<string, unknown>);
      }
    }
    const anthropicTools: Record<string, unknown>[] = [
      ...tools.map((t) => convertTool(t) as unknown as Record<string, unknown>),
      ...nativeWireTools,
    ];
    if (anthropicTools.length > 0) {
      const lastTool = anthropicTools.at(-1);
      if (lastTool !== undefined && lastTool['cache_control'] === undefined) {
        lastTool['cache_control'] = CACHE_CONTROL;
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
    const defaultHeaderBetas = extractHeaderBetaTokens(this._defaultHeaders);
    const authHeaderBetas = extractHeaderBetaTokens(auth?.headers);
    const nativeHeaderBetas = extractHeaderBetaTokens(nativeHeaders);
    const baseBetas = mergeBetaTokens(betas, defaultHeaderBetas, authHeaderBetas, nativeHeaderBetas);
    const authHeadersWithoutBeta = stripAnthropicBetaHeader(auth?.headers);
    const nativeHeadersWithoutBeta = stripAnthropicBetaHeader(nativeHeaders);
    const client = this._createClient(auth, options?.rawResponseObserver);
    const maxPauseTurnHops = resolveMaxPauseTurnHops(
      nativeTools?.maxPauseTurns,
      nativeTools?.requestConfig?.['maxPauseTurnHops'],
      this._maxPauseTurnHops,
    );

    let notifiedRequestSent = false;
    const sendAttempt = async (
      body: Record<string, unknown>,
      attemptBetas: readonly string[],
    ): Promise<{ data: unknown; headers?: Headers }> => {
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
      const mergedHeaders = mergeRequestHeaders(nativeHeadersWithoutBeta, extraHeaders, authHeadersWithoutBeta);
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
      return withRequestCompressionDelivery(options?.signal, async () => {
        const pending: unknown = this._stream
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
              );
        const withResponseMethod = isPlainRecord(pending) || typeof pending === 'object'
          ? (pending as { withResponse?: unknown } | null)?.withResponse
          : undefined;
        if (typeof withResponseMethod === 'function') {
          const wrapped = await (pending as { withResponse(): Promise<{ data: unknown; response: { headers?: Headers } }> }).withResponse();
          return wrapped.response.headers !== undefined
            ? { data: wrapped.data, headers: wrapped.response.headers }
            : { data: wrapped.data };
        }
        return { data: await (pending as PromiseLike<unknown>) };
      });
    };

    const buildStreamNativeOptions = (
      headers: Headers | undefined,
      continuationBase?: { body: Record<string, unknown>; betas: readonly string[] },
    ): AnthropicStreamedMessageOptions => {
      const scope = replayScopeEnabled
        ? extractReplayScopeFromHeaders(headers, replayScopeHeaders)
        : undefined;
      return {
        baseOrigin,
        replayScopeHeaders,
        maxPauseTurnHops,
        ...(summaryLimits !== undefined ? { summaryLimits } : {}),
        ...(requestReplayScope !== undefined ? { requestReplayScope } : {}),
        ...(scope !== undefined ? { observedReplayScope: scope } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        ...(continuationBase !== undefined
          ? {
              onContinuePauseTurn: async (assistantBlocks) => {
                const baseMessages = Array.isArray(continuationBase.body['messages'])
                  ? (continuationBase.body['messages'] as MessageParam[])
                  : [];
                const nextBody: Record<string, unknown> = {
                  ...continuationBase.body,
                  messages: [
                    ...baseMessages,
                    { role: 'assistant', content: structuredClone(assistantBlocks) as unknown as ContentBlockParam[] },
                  ],
                };
                const hopResult = await sendAttempt(nextBody, continuationBase.betas);
                return hopResult.headers !== undefined
                  ? { response: hopResult.data, headers: hopResult.headers }
                  : { response: hopResult.data };
              },
            }
          : {}),
      };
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
        const { data, headers } = await sendAttempt(createParams, baseBetas);
        return guardRequestDelivery(
          new AnthropicStreamedMessage(
            data,
            this._stream,
            this._hooks?.convertError,
            undefined,
            buildStreamNativeOptions(headers, { body: createParams, betas: baseBetas }),
          ),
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
        const { data, headers } = await sendAttempt(currentAttempt.body, currentAttempt.betas);
        const settlementContext = commitThread ? extractAnthropicThreadSettlementContext(currentAttempt) : undefined;
        return guardRequestDelivery(
          new AnthropicStreamedMessage(
            data,
            this._stream,
            this._hooks?.convertError,
            settlementContext === undefined ? undefined : this._createThreadSettlementCallback(settlementContext),
            buildStreamNativeOptions(headers),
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
      const { data, headers } = await sendAttempt(unthreaded.body, unthreaded.betas);
      return guardRequestDelivery(
        new AnthropicStreamedMessage(
          data,
          this._stream,
          this._hooks?.convertError,
          undefined,
          buildStreamNativeOptions(headers, { body: unthreaded.body, betas: unthreaded.betas }),
        ),
        this._guardDelivery,
      );
    } catch (error: unknown) {
      throw convertAnthropicError(error, this._hooks?.convertError);
    }
  }

  private _convertHistoryWithNative(
    history: readonly Message[],
    ctx: {
      readonly effectiveOrigin: string;
      readonly targetSupportsImageInput?: boolean;
      readonly summaryLimits?: NativeSummaryLimits;
    },
  ): { messages: MessageParam[]; usedDeferredImages: boolean } {
    const filtered = history.filter((msg) => !isToolDeclarationOnlyMessage(msg));
    const normalized = normalizeToolCallIdsForProvider(filtered, ANTHROPIC_TOOL_CALL_ID_POLICY);
    const out: MessageParam[] = [];
    let usedDeferredImages = false;
    const convertStandard = (msg: Message): MessageParam =>
      convertMessage(msg, this._model, this._acceptedImageMimes, this._isGemini, this._audioIn);
    const bindDigest = (msg: Message, param: MessageParam): MessageParam => {
      bindThreadMessageDigestKey(
        param,
        getMessageDigestToken(msg, this._model, this._acceptedImageMimes, this._isGemini, this._audioIn),
      );
      return param;
    };

    for (let i = 0; i < normalized.length; i += 1) {
      const msg = normalized[i]!;
      const orig = filtered[i] ?? msg;
      if (msg.role !== 'assistant') {
        const param = convertStandard(msg);
        if (shouldKeepConvertedMessage(param)) out.push(param);
        continue;
      }

      const replay = msg.native?.replay;
      const digestMatches =
        replay !== undefined &&
        (replay.contentDigest === nativeReplayDigest(msg) ||
          replay.contentDigest === nativeReplayDigest(orig));
      const originMatches =
        replay !== undefined &&
        replay.protocol === 'anthropic' &&
        replay.origin === ctx.effectiveOrigin;

      if (
        replay !== undefined &&
        originMatches &&
        digestMatches &&
        msg.partial !== true &&
        Array.isArray(replay.items) &&
        replay.items.length > 0
      ) {
        const param: MessageParam = {
          role: 'assistant',
          content: structuredClone(replay.items) as unknown as ContentBlockParam[],
        };
        bindDigest(msg, param);
        if (shouldKeepConvertedMessage(param)) out.push(param);
        continue;
      }

      if (msg.native !== undefined && (msg.native.facts.length > 0 || msg.native.replay !== undefined)) {
        const facts = readEffectiveMessageNativeFacts(msg);
        const evidenceText = formatNativeFactsForCrossModelContext(facts, ctx.summaryLimits);
        const blocks: ContentBlockParam[] = [];
        for (const part of msg.content) {
          if (part.type === 'text' && part.text.length > 0) {
            blocks.push({ type: 'text', text: part.text });
          } else if (
            part.type === 'think' &&
            part.encrypted === undefined &&
            part.redacted === undefined &&
            part.think.length > 0 &&
            shouldPreserveUnsignedThinking(this._model)
          ) {
            blocks.push({ type: 'thinking', thinking: part.think } as unknown as ContentBlockParam);
          }
        }
        if (evidenceText !== undefined && evidenceText.length > 0) {
          blocks.push({ type: 'text', text: evidenceText });
        }
        for (const block of toolCallsToAnthropicBlocks(msg.toolCalls, this._isGemini)) {
          blocks.push(block);
        }
        const assistantParam: MessageParam = { role: 'assistant', content: blocks };
        bindDigest(msg, assistantParam);
        if (shouldKeepConvertedMessage(assistantParam)) out.push(assistantParam);

        const imageBlocks = msg.content.flatMap((part) =>
          part.type === 'image_url'
            ? [imageUrlPartToAnthropic(part.imageUrl.url, this._acceptedImageMimes) as unknown as ContentBlockParam]
            : [],
        );
        if (imageBlocks.length > 0 && ctx.targetSupportsImageInput !== false) {
          usedDeferredImages = true;
          let j = i + 1;
          while (j < normalized.length && normalized[j]!.role === 'tool') {
            const toolParam = convertStandard(normalized[j]!);
            if (shouldKeepConvertedMessage(toolParam)) out.push(toolParam);
            j += 1;
          }
          i = j - 1;
          out.push({ role: 'user', content: imageBlocks });
        }
        continue;
      }

      const param = convertStandard(msg);
      if (shouldKeepConvertedMessage(param)) out.push(param);
    }

    return { messages: out, usedDeferredImages };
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
    if (auth?.gateway) return requireProviderApiKey('AnthropicChatProvider', auth);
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
      fetch: observer === undefined ? fetchImpl : observeResponseFetch(fetchImpl, observer, auth?.gateway ? auth.apiKey : undefined),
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
