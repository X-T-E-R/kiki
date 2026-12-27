import type { ContentPart, Message } from './message';
import type { Tool } from './tool';

const messageTokenEstimateCache = new WeakMap<Message, number>();
const parameterTokenEstimateCache = new WeakMap<object, number>();

export function estimateTokens(text: string): number {
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (const char of text) {
    if (char.codePointAt(0)! <= 127) {
      asciiCount++;
    } else {
      nonAsciiCount++;
    }
  }
  return Math.ceil(asciiCount / 4) + nonAsciiCount;
}

export function truncateTextToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return '';
  let asciiCount = 0;
  let nonAsciiCount = 0;
  let end = 0;
  for (const char of text) {
    if (char.codePointAt(0)! <= 127) asciiCount++;
    else nonAsciiCount++;
    if (Math.ceil(asciiCount / 4) + nonAsciiCount > maxTokens) break;
    end += char.length;
  }
  return text.slice(0, end);
}

export function estimateTokensForMessages(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateTokensForMessage(message);
  }
  return total;
}

export function estimateTokensForTools(tools: readonly Tool[]): number {
  let total = 0;
  for (const tool of tools) {
    total += estimateTokens(tool.name);
    total += estimateTokens(tool.description);
    total += estimateParameterTokens(tool.parameters);
  }
  return total;
}

function estimateParameterTokens(parameters: Tool['parameters']): number {
  const cached = parameterTokenEstimateCache.get(parameters);
  if (cached !== undefined) return cached;
  const tokens = estimateTokens(JSON.stringify(parameters));
  parameterTokenEstimateCache.set(parameters, tokens);
  return tokens;
}

export function estimateTokensForMessage(message: Message): number {
  const cached = messageTokenEstimateCache.get(message);
  if (cached !== undefined) {
    return cached;
  }

  let total = estimateTokens(message.role);
  total += estimateTokensForContentParts(message.content);
  if (message.toolCalls !== undefined) {
    for (const call of message.toolCalls) {
      total += estimateTokens(call.name);
      total += estimateTokens(JSON.stringify(call.arguments));
    }
  }
  messageTokenEstimateCache.set(message, total);
  return total;
}

export function estimateTokensForContentParts(parts: readonly ContentPart[]): number {
  let total = 0;
  for (const part of parts) {
    total += estimateTokensForContentPart(part);
  }
  return total;
}

export const MEDIA_TOKEN_ESTIMATE = 2000;
export const AUDIO_TOKENS_PER_SECOND = 32;
export const VIDEO_TOKENS_PER_SECOND = 258;

const AUDIO_TOKENS_PER_KIB = 8;
const VIDEO_TOKENS_PER_KIB = 2;
const DATA_URL_PREFIX = /^data:([^;,]*)(;base64)?,/;

export function mediaByteLength(part: { readonly url: string; readonly size?: number; readonly attachment?: { readonly size: number } }): number | undefined {
  if (typeof part.size === 'number' && Number.isFinite(part.size) && part.size > 0) return part.size;
  if (part.attachment !== undefined && Number.isFinite(part.attachment.size) && part.attachment.size > 0) return part.attachment.size;
  const match = DATA_URL_PREFIX.exec(part.url);
  if (match === null) return undefined;
  const payload = part.url.length - match[0].length;
  return match[2] === undefined ? payload : Math.floor((payload * 3) / 4);
}

function estimateAudioVideoTokens(meta: { readonly url: string; readonly size?: number; readonly attachment?: { readonly size: number }; readonly durationSeconds?: number }, tokensPerSecond: number, tokensPerKib: number): number {
  if (typeof meta.durationSeconds === 'number' && Number.isFinite(meta.durationSeconds) && meta.durationSeconds > 0) {
    return Math.max(MEDIA_TOKEN_ESTIMATE, Math.ceil(meta.durationSeconds * tokensPerSecond));
  }
  const bytes = mediaByteLength(meta);
  if (bytes === undefined) return MEDIA_TOKEN_ESTIMATE;
  return Math.max(MEDIA_TOKEN_ESTIMATE, Math.ceil((bytes / 1024) * tokensPerKib));
}

export function estimateTokensForContentPart(part: ContentPart): number {
  switch (part.type) {
    case 'text':
      return estimateTokens(part.text);
    case 'think':
      return estimateTokens(part.think);
    case 'image_url':
      return MEDIA_TOKEN_ESTIMATE;
    case 'audio_url':
      return estimateAudioVideoTokens(part.audioUrl, AUDIO_TOKENS_PER_SECOND, AUDIO_TOKENS_PER_KIB);
    case 'video_url':
      return estimateAudioVideoTokens(part.videoUrl, VIDEO_TOKENS_PER_SECOND, VIDEO_TOKENS_PER_KIB);
    default: {
      const exhaustive: never = part;
      void exhaustive;
      return 0;
    }
  }
}
