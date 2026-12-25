import type { Tool } from './tool';
import type { MessageNative } from './nativeTools';

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ContentPartAttachment {
  readonly fileId: string;
  readonly mimeType: string;
  readonly size: number;
  readonly name?: string;
}

export interface ResourceLinkMetadata {
  readonly uri: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly title?: string;
  readonly description?: string;
}

export interface TextPart {
  type: 'text';
  text: string;
  presentation?: unknown;
  attachment?: ContentPartAttachment;
  resourceLink?: ResourceLinkMetadata;
}

export interface ThinkPart {
  type: 'think';
  think: string;
  encrypted?: string;
  /** Anthropic `redacted_thinking` data. A signature stays in `encrypted`. */
  redacted?: string;
  /** Original string field name to echo on subsequent provider requests. */
  reasoningKey?: string;
  /** Opaque provider detail fragments; an empty array marks display-only summary text. */
  reasoningDetails?: readonly Record<string, unknown>[];
  /** Suppresses display without removing provider round-trip material. */
  hidden?: boolean;
  /** Provenance key of the originating model target for opaque reasoning replay. */
  reasoningOrigin?: string;
}

export interface ImageURLPart {
  type: 'image_url';
  imageUrl: { url: string; id?: string; name?: string; originalFileId?: string; mimeType?: string; size?: number; attachment?: ContentPartAttachment };
}

export interface AudioURLPart {
  type: 'audio_url';
  audioUrl: { url: string; id?: string; name?: string; mimeType?: string; size?: number; attachment?: ContentPartAttachment; durationSeconds?: number; truncated?: boolean };
}

export interface VideoURLPart {
  type: 'video_url';
  videoUrl: { url: string; id?: string; name?: string; mimeType?: string; size?: number; attachment?: ContentPartAttachment; durationSeconds?: number };
}

export type ContentPart = TextPart | ThinkPart | ImageURLPart | AudioURLPart | VideoURLPart;

/** Model-facing substitute for audio flagged as truncated and unsafe to send. */
export const TRUNCATED_AUDIO_OMITTED_TEXT = '[audio omitted: the compressed audio duration is unverifiable]';

export interface ToolCall {
  type: 'function';
  id: string;
  name: string;
  arguments: string | null;
  wireName?: string;
  wireArguments?: string | null;
  wireRedacted?: boolean;
  extras?: Record<string, unknown>;
  _streamIndex?: number | string;
}

export interface ToolCallPart {
  type: 'tool_call_part';
  argumentsPart: string | null;
  index?: number | string;
}

export type StreamedMessagePart = ContentPart | ToolCall | ToolCallPart;

export interface ResponsesHostedSearchEntry {
  readonly origin: string;
  readonly call: Readonly<Record<string, unknown>>;
}

export interface ResponsesNativeOutput {
  readonly origin: string;
  readonly items: readonly Readonly<Record<string, unknown>>[];
}

export interface Message {
  readonly role: Role;
  readonly name?: string;
  readonly content: ContentPart[];
  readonly toolCalls: ToolCall[];
  readonly toolCallId?: string;
  readonly partial?: boolean;
  readonly tools?: readonly Tool[];
  responsesHostedSearch?: readonly ResponsesHostedSearchEntry[];
  responsesNativeOutput?: ResponsesNativeOutput;
  native?: MessageNative;
}

export function isContentPart(part: StreamedMessagePart): part is ContentPart {
  const t = part.type;
  return (
    t === 'text' || t === 'think' || t === 'image_url' || t === 'audio_url' || t === 'video_url'
  );
}

export function isToolDeclarationOnlyMessage(message: Message): boolean {
  return (
    message.tools !== undefined &&
    message.tools.length > 0 &&
    message.content.length === 0 &&
    message.toolCalls.length === 0
  );
}

export function isToolCall(part: StreamedMessagePart): part is ToolCall {
  return part.type === 'function';
}

export function isToolCallPart(part: StreamedMessagePart): part is ToolCallPart {
  return part.type === 'tool_call_part';
}

export function mergeInPlace(target: StreamedMessagePart, source: StreamedMessagePart): boolean {
  if (target.type === 'text' && source.type === 'text') {
    target.text += source.text;
    return true;
  }

  if (target.type === 'think' && source.type === 'think') {
    if (target.encrypted !== undefined || target.redacted !== undefined || source.redacted !== undefined || target.reasoningDetails !== undefined || source.reasoningDetails !== undefined ||
      target.reasoningKey !== source.reasoningKey || target.hidden !== source.hidden ||
      (target.reasoningOrigin !== undefined && source.reasoningOrigin !== undefined && target.reasoningOrigin !== source.reasoningOrigin)) {
      return false;
    }
    target.think += source.think;
    if (source.encrypted !== undefined) {
      target.encrypted = source.encrypted;
    }
    if (source.reasoningOrigin !== undefined) {
      target.reasoningOrigin = source.reasoningOrigin;
    }
    return true;
  }

  if (target.type === 'function' && source.type === 'tool_call_part') {
    if (source.argumentsPart !== null) {
      target.arguments =
        target.arguments === null
          ? source.argumentsPart
          : target.arguments + source.argumentsPart;
    }
    return true;
  }

  return false;
}

export function isVacuousContentPart(part: ContentPart): boolean {
  switch (part.type) {
    case 'text':
      return part.text.trim().length === 0 && part.attachment === undefined && part.resourceLink === undefined;
    case 'think':
      return (part.encrypted?.length ?? 0) === 0 && (part.redacted?.length ?? 0) === 0 && (part.reasoningDetails?.length ?? 0) === 0 && part.think.trim().length === 0;
    case 'image_url':
    case 'audio_url':
    case 'video_url':
      return false;
    default: {
      const exhaustive: never = part;
      void exhaustive;
      return false;
    }
  }
}

export function extractText(message: Message, sep: string = ''): string {
  return message.content
    .filter((part): part is TextPart => part.type === 'text')
    .map((part) => part.text)
    .join(sep);
}

export function getTextContent(message: Message): string {
  return extractText(message);
}

export function createUserMessage(content: string): Message {
  return {
    role: 'user',
    content: [{ type: 'text', text: content }],
    toolCalls: [],
  };
}

export function createAssistantMessage(content: ContentPart[], toolCalls?: ToolCall[]): Message {
  return {
    role: 'assistant',
    content,
    toolCalls: toolCalls ?? [],
  };
}

export function createToolMessage(toolCallId: string, output: string | ContentPart[]): Message {
  const content: ContentPart[] =
    typeof output === 'string' ? [{ type: 'text', text: output }] : output;
  return {
    role: 'tool',
    content,
    toolCalls: [],
    toolCallId,
  };
}
