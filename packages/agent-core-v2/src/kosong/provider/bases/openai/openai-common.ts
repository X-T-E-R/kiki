import {
  APIConnectionError as OpenAIConnectionError,
  APIConnectionTimeoutError as OpenAITimeoutError,
  APIError as OpenAIAPIError,
  OpenAIError,
} from 'openai';

import { attachErrorDetails, BugIndicatingError, markOpaqueCauseBoundary } from '#/_base/errors/errors';
import {
  ambiguousRequestDelivery,
  isAmbiguousRequestDelivery,
  isAmbiguousRequestDeliveryWrapper,
  isStructuredQuotaExhaustedCode,
  APIProviderQuotaExhaustedError,
  ChatProviderError,
  classifyBaseApiError,
  createConnectionError,
  createTimeoutError,
  extractNetworkErrorDetails,
  hasNetworkErrorCode,
  normalizeAPIStatusError,
  noteExplicitUpstreamRetryDenial,
  markProviderEventError,
  markProviderHttpError,
  parseRetryAfterMs,
  parseTraceId,
  providerStreamErrorDetails,
  throwIfAbortError,
} from '#/kosong/contract/errors';
import { extractText, TRUNCATED_AUDIO_OMITTED_TEXT } from '#/kosong/contract/message';
import type { ContentPart, Message } from '#/kosong/contract/message';
import type { FinishReason } from '#/kosong/contract/provider';
import type { Tool } from '#/kosong/contract/tool';
import { sanitizeTokenCount, type TokenUsage } from '#/kosong/contract/usage';

export function applyMissingProperties(
  target: Record<string, unknown>,
  source: Readonly<Record<string, unknown>> | undefined,
): void {
  if (source === undefined) return;
  for (const [key, value] of Object.entries(source)) {
    if (Object.hasOwn(target, key)) continue;
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

export interface OpenAIContentPart {
  type: string;
  text?: string | undefined;
  image_url?: { url: string; id?: string | null } | undefined;
  audio_url?: { url: string; id?: string | null } | undefined;
  video_url?: { url: string; id?: string | null } | undefined;
}

export function convertContentPart(part: ContentPart): OpenAIContentPart | null {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text };
    case 'think':
      return null;
    case 'image_url':
      return {
        type: 'image_url',
        image_url:
          part.imageUrl.id === undefined
            ? { url: part.imageUrl.url }
            : { url: part.imageUrl.url, id: part.imageUrl.id },
      };
    case 'audio_url':
      if (part.audioUrl.truncated === true) return { type: 'text', text: TRUNCATED_AUDIO_OMITTED_TEXT };
      return {
        type: 'audio_url',
        audio_url:
          part.audioUrl.id === undefined
            ? { url: part.audioUrl.url }
            : { url: part.audioUrl.url, id: part.audioUrl.id },
      };
    case 'video_url':
      return {
        type: 'video_url',
        video_url:
          part.videoUrl.id === undefined
            ? { url: part.videoUrl.url }
            : { url: part.videoUrl.url, id: part.videoUrl.id },
      };
    default:
      throw new BugIndicatingError(`Unknown content part type: ${(part as ContentPart).type}`);
  }
}

export type OpenAIToolParam = {
  type: string;
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

export function toolToOpenAI(tool: Tool): OpenAIToolParam {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

export function isOpenAIInsufficientQuotaCode(code: string | null | undefined): boolean {
  return isStructuredQuotaExhaustedCode(code);
}

function isOpenAIInsufficientQuotaError(error: OpenAIAPIError): boolean {
  if (error.status !== 429) return false;
  if (typeof error.code === 'string' && isOpenAIInsufficientQuotaCode(error.code)) return true;
  if (typeof error.type === 'string' && isOpenAIInsufficientQuotaCode(error.type)) return true;
  return error.message.toLowerCase().includes('insufficient_quota');
}

export function convertOpenAIError(
  error: unknown,
  convertErrorHook?: (error: unknown) => ChatProviderError | undefined,
): ChatProviderError {
  throwIfAbortError(error);
  if (isAmbiguousRequestDelivery(error)) {
    if (error instanceof ChatProviderError) {
      if (isAmbiguousRequestDeliveryWrapper(error) && !(error.cause instanceof ChatProviderError)) {
        const converted = convertOpenAISdkError(error.cause, convertErrorHook);
        if (error.details !== undefined) {
          attachErrorDetails(converted, { ...error.details, ...converted.details });
        }
        return ambiguousRequestDelivery(converted);
      }
      return ambiguousRequestDelivery(error);
    }
    return ambiguousRequestDelivery(convertOpenAISdkError(error, convertErrorHook));
  }
  if (error instanceof ChatProviderError) {
    return error;
  }
  return convertOpenAISdkError(error, convertErrorHook);
}

function convertOpenAISdkError(
  error: unknown,
  convertErrorHook?: (error: unknown) => ChatProviderError | undefined,
): ChatProviderError {
  const hooked = convertErrorHook?.(error);
  if (hooked !== undefined) {
    return error instanceof OpenAIAPIError ? noteExplicitUpstreamRetryDenial(hooked, error.error, error.headers) : hooked;
  }
  if (error instanceof OpenAITimeoutError) {
    return createTimeoutError(error);
  }
  if (error instanceof OpenAIConnectionError) {
    return createConnectionError(error);
  }
  if (error instanceof OpenAIAPIError && typeof error.status === 'number') {
    const reqId = error.requestID ?? null;
    const retryAfterMs = parseRetryAfterMs(error.headers);
    const traceId = parseTraceId(error.headers);
    if (isOpenAIInsufficientQuotaError(error)) {
      return noteExplicitUpstreamRetryDenial(new APIProviderQuotaExhaustedError(error.message, reqId, retryAfterMs, traceId), error.error, error.headers);
    }
    return noteExplicitUpstreamRetryDenial(markProviderHttpError(normalizeAPIStatusError(
      error.status,
      error.message,
      reqId,
      retryAfterMs,
      traceId,
      error.error,
    ), error.code), error.error, error.headers);
  }
  if (
    error instanceof OpenAIAPIError &&
    error.constructor === OpenAIAPIError &&
    error.error === undefined
  ) {
    return classifyBaseApiError(error);
  }
  if (error instanceof OpenAIAPIError && error.error !== undefined) {
    const displayMessage = `Error: ${error.message}`;
    return noteExplicitUpstreamRetryDenial(markProviderEventError(new ChatProviderError(displayMessage, undefined, {
      details: providerStreamErrorDetails(error.error, error.requestID, parseTraceId(error.headers), displayMessage),
    }), error.code), error.error, error.headers);
  }
  if (error instanceof OpenAIError) {
    if (hasNetworkErrorCode(error)) {
      return createConnectionError(error, `Error: ${error.message}`);
    }
    const networkDetails = extractNetworkErrorDetails(error);
    return markOpaqueCauseBoundary(new ChatProviderError(`Error: ${error.message}`, undefined, {
      cause: error,
      details: networkDetails === undefined ? undefined : { ...networkDetails },
    }));
  }
  if (error instanceof Error) {
    return classifyBaseApiError(error);
  }
  return new ChatProviderError(`Error: ${String(error)}`);
}

export interface FunctionToolCallShape {
  type: 'function';
  id: string;
  function: { name: string; arguments: string | null };
}

export function isFunctionToolCall<T extends { type: string }>(
  tc: T,
): tc is T & FunctionToolCallShape {
  return tc.type === 'function';
}

export function extractUsage(usage: unknown): TokenUsage | null {
  if (usage === null || usage === undefined || typeof usage !== 'object') {
    return null;
  }
  const u = usage as Record<string, unknown>;
  const promptTokens = sanitizeTokenCount(u['prompt_tokens']);
  const completionTokens = sanitizeTokenCount(u['completion_tokens']);

  let rawCached: unknown = 0;
  if (typeof u['cached_tokens'] === 'number') {
    rawCached = u['cached_tokens'];
  } else if (
    typeof u['prompt_tokens_details'] === 'object' &&
    u['prompt_tokens_details'] !== null
  ) {
    const details = u['prompt_tokens_details'] as Record<string, unknown>;
    if (typeof details['cached_tokens'] === 'number') {
      rawCached = details['cached_tokens'];
    }
  } else if (typeof u['prompt_cache_hit_tokens'] === 'number') {
    rawCached = u['prompt_cache_hit_tokens'];
  }
  const cached = Math.min(sanitizeTokenCount(rawCached), promptTokens);

  return {
    inputOther: promptTokens - cached,
    output: completionTokens,
    inputCacheRead: cached,
    inputCacheCreation: 0,
  };
}

export function normalizeOpenAIFinishReason(raw: string | null | undefined): {
  finishReason: FinishReason | null;
  rawFinishReason: string | null;
} {
  if (raw === null || raw === undefined) {
    return { finishReason: null, rawFinishReason: null };
  }
  switch (raw) {
    case 'stop':
      return { finishReason: 'completed', rawFinishReason: raw };
    case 'tool_calls':
    case 'function_call':
      return { finishReason: 'tool_calls', rawFinishReason: raw };
    case 'length':
      return { finishReason: 'truncated', rawFinishReason: raw };
    case 'content_filter':
      return { finishReason: 'filtered', rawFinishReason: raw };
    default:
      return { finishReason: 'other', rawFinishReason: raw };
  }
}

export type ToolMessageConversion = 'extract_text' | null;

export const TOOL_RESULT_MEDIA_PROMPT = 'Attached media from tool result:';
export const TOOL_RESULT_MEDIA_PLACEHOLDER = '(see attached media)';

export function isMediaPart(part: ContentPart): boolean {
  return part.type !== 'text' && part.type !== 'think';
}

export function convertToolMessageContent(
  message: Message,
  conversion: ToolMessageConversion,
): string | OpenAIContentPart[] {
  if (conversion === 'extract_text') {
    return extractText(message);
  }
  return message.content
    .map((p) => convertContentPart(p))
    .filter((p): p is OpenAIContentPart => p !== null);
}

export const OPENAI_REASONING_CAPABILITY = Object.freeze({
  image_in: false,
  video_in: false,
  audio_in: false,
  thinking: true,
  tool_use: true,
  max_context_tokens: 0,
});

export const OPENAI_VISION_TOOL_CAPABILITY = Object.freeze({
  image_in: true,
  video_in: false,
  audio_in: false,
  thinking: false,
  tool_use: true,
  max_context_tokens: 0,
});

export const OPENAI_TEXT_TOOL_CAPABILITY = Object.freeze({
  image_in: false,
  video_in: false,
  audio_in: false,
  thinking: false,
  tool_use: true,
  max_context_tokens: 0,
});

export const OPENAI_VISION_TOOL_PREFIXES = ['gpt-4o', 'gpt-4-turbo', 'gpt-4.1', 'gpt-4.5'] as const;

export function isOpenAIReasoningModel(normalizedModelName: string): boolean {
  return /^o\d/.test(normalizedModelName);
}

export function hasModelPrefix(modelName: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => modelName.startsWith(prefix));
}
