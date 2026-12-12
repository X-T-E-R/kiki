import { ApiError as GoogleApiError, GoogleGenAI as GenAIClient } from '@google/genai';

import {
  APIConnectionError,
  ambiguousRequestDelivery,
  isAmbiguousRequestDelivery,
  isAmbiguousRequestDeliveryWrapper,
  APIEmptyResponseError,
  ChatProviderError,
  createConnectionError,
  createTimeoutError,
  extractNetworkErrorDetails,
  hasNetworkErrorCode,
  hasNetworkTimeoutCode,
  markProviderEventError,
  markProviderHttpError,
  normalizeAPIStatusError,
  noteExplicitUpstreamRetryDenial,
  parseRetryAfterMs,
  parseTraceId,
  readProviderErrorIdentifier,
} from '#/kosong/contract/errors';
import { attachErrorDetails, markOpaqueCauseBoundary } from '#/_base/errors/errors';
import type { Message, StreamedMessagePart, ThinkPart, ToolCall } from '#/kosong/contract/message';
import { isToolDeclarationOnlyMessage, TRUNCATED_AUDIO_OMITTED_TEXT } from '#/kosong/contract/message';
import type {
  ChatProvider,
  FinishReason,
  GenerateOptions,
  ProviderRequestAuth,
  ResponseFormat,
  StreamedMessage,
  ThinkingEffort,
} from '#/kosong/contract/provider';
import type { Tool } from '#/kosong/contract/tool';
import { addUsage, sanitizeTokenCount, type TokenUsage } from '#/kosong/contract/usage';

import { mergeConsecutiveUserMessages } from '../merge-user-messages';
import {
  googleGenAINestsFunctionResponseMedia,
  googleGenAIRejectsTrailingModelTurn,
} from './googleModelTurn';
import {
  mergeProviderRequestAuth,
  mergeRequestHeaders,
  requireProviderApiKey,
  resolveAuthBackedClient,
} from '../request-auth';
import { llmGoogleGenAIFetch } from '../http-transport';

function normalizeGoogleGenAIFinishReason(raw: unknown): {
  finishReason: FinishReason | null;
  rawFinishReason: string | null;
} {
  if (raw === null || raw === undefined) {
    return { finishReason: null, rawFinishReason: null };
  }
  let rawString: string;
  if (typeof raw === 'string') {
    rawString = raw.toUpperCase();
  } else if (typeof raw === 'number' || typeof raw === 'bigint' || typeof raw === 'boolean') {
    rawString = String(raw).toUpperCase();
  } else {
    return { finishReason: null, rawFinishReason: null };
  }
  if (rawString === 'FINISH_REASON_UNSPECIFIED' || rawString === '') {
    return { finishReason: null, rawFinishReason: null };
  }
  switch (rawString) {
    case 'STOP':
      return { finishReason: 'completed', rawFinishReason: rawString };
    case 'CONTINUATION':
      return { finishReason: 'other', rawFinishReason: rawString };
    case 'MAX_TOKENS':
      return { finishReason: 'truncated', rawFinishReason: rawString };
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'IMAGE_SAFETY':
      return { finishReason: 'filtered', rawFinishReason: rawString };
    case 'MALFORMED_FUNCTION_CALL':
    case 'OTHER':
    case 'LANGUAGE':
      return { finishReason: 'other', rawFinishReason: rawString };
    default:
      return { finishReason: 'other', rawFinishReason: rawString };
  }
}

export interface GoogleGenAIOptions {
  apiKey?: string | undefined;
  model: string;
  baseUrl?: string;
  vertexai?: boolean | undefined;
  project?: string | undefined;
  location?: string | undefined;
  stream?: boolean | undefined;
  thinkingEffort?: ThinkingEffort | undefined;
  defaultHeaders?: Record<string, string>;
  clientFactory?: (auth: ProviderRequestAuth) => GenAIClient;
}

export interface GoogleGenAIGenerationKwargs {
  maxOutputTokens?: number;
  temperature?: number;
  topK?: number;
  topP?: number;
  thinkingConfig?: ThinkingConfig;
  [key: string]: unknown;
}

interface ThinkingConfig {
  includeThoughts?: boolean;
  thinkingBudget?: number;
  thinkingLevel?: string;
}

interface GoogleFunctionDeclaration {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

interface GoogleTool {
  functionDeclarations: GoogleFunctionDeclaration[];
}

function toolToGoogleGenAI(tool: Tool): GoogleTool {
  return {
    functionDeclarations: [
      {
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: tool.parameters,
      },
    ],
  };
}

function applyResponseFormat(
  config: Record<string, unknown>,
  format: ResponseFormat | undefined,
): void {
  if (format === undefined) return;
  config['responseMimeType'] = 'application/json';
  delete config['responseSchema'];
  delete config['responseJsonSchema'];
  if (format.type === 'json_schema') {
    config['responseJsonSchema'] = format.jsonSchema.schema;
  }
}

interface GoogleContent {
  role: string;
  parts: GooglePart[];
}

interface GooglePart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: {
    name: string;
    response: Record<string, string>;
    parts: unknown[];
  };
  thoughtSignature?: string;
  [key: string]: unknown;
}

const GOOGLE_PART_KIND_ORDER = [
  'function_call',
  'function_response',
  'thought_signature',
  'media',
  'thought',
  'thought_text',
  'text',
] as const;

type GooglePartKind = (typeof GOOGLE_PART_KIND_ORDER)[number];

type GoogleContentTail =
  | 'empty'
  | 'user'
  | 'function_response'
  | 'model_prefill'
  | 'model_function_call';

const GEMINI_MODEL_TURN_SENTENCE = 'Requests ending with a model turn are not supported.';

function googlePartKinds(part: GooglePart): GooglePartKind[] {
  const kinds: GooglePartKind[] = [];
  if (part.functionCall !== undefined) kinds.push('function_call');
  if (part.functionResponse !== undefined) kinds.push('function_response');
  if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) {
    kinds.push('thought_signature');
  }
  if (part['inlineData'] !== undefined || part['fileData'] !== undefined) kinds.push('media');
  const text = typeof part.text === 'string' ? part.text.trim() : '';
  if (part.thought === true) {
    if (text.length > 0 || kinds.includes('thought_signature')) kinds.push('thought');
    if (text.length > 0) kinds.push('thought_text');
  } else if (text.length > 0) {
    kinds.push('text');
  }
  return kinds;
}

function uniqueGooglePartKinds(kinds: readonly GooglePartKind[]): GooglePartKind[] {
  return GOOGLE_PART_KIND_ORDER.filter((kind) => kinds.includes(kind));
}

function lastNonEmptyGoogleContent(contents: readonly GoogleContent[]): {
  readonly tail: GoogleContentTail;
  readonly kinds: readonly GooglePartKind[];
} {
  for (let index = contents.length - 1; index >= 0; index -= 1) {
    const content = contents[index];
    if (content === undefined) continue;
    const kinds = uniqueGooglePartKinds(content.parts.flatMap(googlePartKinds));
    if (kinds.length === 0) continue;
    if (content.role === 'model') {
      return {
        tail: kinds.includes('function_call') ? 'model_function_call' : 'model_prefill',
        kinds,
      };
    }
    return {
      tail: kinds.includes('function_response') ? 'function_response' : 'user',
      kinds,
    };
  }
  return { tail: 'empty', kinds: [] };
}

function omitEmptyTrailingGoogleContents(contents: readonly GoogleContent[]): GoogleContent[] {
  let end = contents.length;
  while (end > 0) {
    const content = contents[end - 1];
    if (content !== undefined && content.parts.some((part) => googlePartKinds(part).length > 0)) break;
    end -= 1;
  }
  return end === contents.length ? [...contents] : contents.slice(0, end);
}

function outboundGoogleGenAIContents(
  modelName: string,
  contents: readonly GoogleContent[],
): GoogleContent[] {
  if (!googleGenAIRejectsTrailingModelTurn(modelName)) return [...contents];
  const wire = omitEmptyTrailingGoogleContents(contents);
  const classified = lastNonEmptyGoogleContent(wire);
  if (classified.tail !== 'model_prefill' && classified.tail !== 'model_function_call') return wire;
  const reason = classified.tail === 'model_function_call'
    ? 'the last non-empty contents turn is a model function call without a function response'
    : 'the last non-empty contents turn has role model';
  throw new ChatProviderError(
    `Native Gemini request refused locally because ${reason}. Gemini documents this shape as HTTP 400 INVALID_ARGUMENT: '${GEMINI_MODEL_TURN_SENTENCE}'`,
    undefined,
    {
      details: {
        google_content_tail: classified.tail,
        content_count: wire.length,
        tail_role: 'model',
        tail_part_kinds: classified.kinds,
      },
    },
  );
}

function toolCallIdToName(toolCallId: string, toolNameById: Map<string, string>): string {
  const name = toolNameById.get(toolCallId);
  if (name !== undefined) return name;
  const withoutEntropy = toolCallId.replace(/_[0-9a-f]{8}$/, '');
  const match = /^(.+)_[^_]+$/.exec(withoutEntropy);
  return match?.[1] ?? withoutEntropy;
}

function convertMediaUrl(
  url: string,
  fallbackMimeType: string,
):
  | { inlineData: { mimeType: string; data: string } }
  | { fileData: { fileUri: string; mimeType: string } } {
  if (url.startsWith('data:')) {
    const commaIndex = url.indexOf(',');
    if (commaIndex === -1) {
      return { fileData: { fileUri: url, mimeType: fallbackMimeType } };
    }
    const meta = url.slice(0, commaIndex);
    const data = url.slice(commaIndex + 1);
    const colonIndex = meta.indexOf(':');
    const semiIndex = meta.indexOf(';');
    const mimeType =
      colonIndex !== -1 && semiIndex !== -1
        ? meta.slice(colonIndex + 1, semiIndex)
        : fallbackMimeType;
    return { inlineData: { mimeType, data } };
  }
  let mimeType = fallbackMimeType;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('.png')) mimeType = 'image/png';
    else if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) mimeType = 'image/jpeg';
    else if (pathname.endsWith('.gif')) mimeType = 'image/gif';
    else if (pathname.endsWith('.webp')) mimeType = 'image/webp';
    else if (pathname.endsWith('.mp3') || pathname.endsWith('.mpeg')) mimeType = 'audio/mpeg';
    else if (pathname.endsWith('.wav')) mimeType = 'audio/wav';
    else if (pathname.endsWith('.ogg')) mimeType = 'audio/ogg';
  } catch {}
  return { fileData: { fileUri: url, mimeType } };
}

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(createAbortError());
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function messageToGoogleGenAI(message: Message): GoogleContent {
  if (message.role === 'tool') {
    throw new ChatProviderError(
      'Tool messages must be converted via messagesToGoogleGenAIContents.',
    );
  }

  const role = message.role === 'assistant' ? 'model' : message.role;
  const parts: GooglePart[] = [];

  for (const part of message.content) {
    switch (part.type) {
      case 'text':
        parts.push({ text: part.text });
        break;
      case 'think': {
        const thoughtPart: GooglePart = { text: part.think, thought: true };
        if (part.encrypted !== undefined && part.encrypted.length > 0) {
          thoughtPart.thoughtSignature = part.encrypted;
        }
        parts.push(thoughtPart);
        break;
      }
      case 'image_url':
        parts.push(convertMediaUrl(part.imageUrl.url, 'image/jpeg'));
        break;
      case 'audio_url':
        parts.push(part.audioUrl.truncated === true ? { text: TRUNCATED_AUDIO_OMITTED_TEXT } : convertMediaUrl(part.audioUrl.url, 'audio/mpeg'));
        break;
      case 'video_url':
        parts.push(convertMediaUrl(part.videoUrl.url, 'video/mp4'));
        break;
    }
  }

  for (const toolCall of message.toolCalls) {
    let args: Record<string, unknown> = {};
    if (toolCall.arguments) {
      try {
        const parsed: unknown = JSON.parse(toolCall.arguments);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        } else {
          throw new ChatProviderError('Tool call arguments must be a JSON object.');
        }
      } catch (error) {
        if (error instanceof ChatProviderError) throw error;
        throw new ChatProviderError('Tool call arguments must be valid JSON.');
      }
    }

    const functionCallPart: GooglePart = {
      functionCall: {
        name: toolCall.name,
        args,
      },
    };

    if (toolCall.extras && 'thought_signature_b64' in toolCall.extras) {
      functionCallPart['thoughtSignature'] = toolCall.extras['thought_signature_b64'] as string;
    }

    parts.push(functionCallPart);
  }

  return { role, parts };
}

function toolMessageToFunctionResponseParts(
  message: Message,
  toolNameById: Map<string, string>,
  nestMedia: boolean,
): GooglePart[] {
  if (message.role !== 'tool') {
    throw new ChatProviderError('Expected a tool message.');
  }
  if (message.toolCallId === undefined) {
    throw new ChatProviderError('Tool response is missing `toolCallId`.');
  }

  let textOutput = '';
  const mediaParts: GooglePart[] = [];
  for (const part of message.content) {
    switch (part.type) {
      case 'text':
        if (part.text) textOutput += part.text;
        break;
      case 'image_url':
        mediaParts.push(convertMediaUrl(part.imageUrl.url, 'image/jpeg'));
        break;
      case 'audio_url':
        mediaParts.push(part.audioUrl.truncated === true ? { text: TRUNCATED_AUDIO_OMITTED_TEXT } : convertMediaUrl(part.audioUrl.url, 'audio/mpeg'));
        break;
      case 'video_url':
        mediaParts.push(convertMediaUrl(part.videoUrl.url, 'video/mp4'));
        break;
      case 'think':
        break;
    }
  }

  const functionResponsePart: GooglePart = {
    functionResponse: {
      name: toolCallIdToName(message.toolCallId, toolNameById),
      response: { output: textOutput },
      parts: nestMedia ? mediaParts : [],
    },
  };

  return nestMedia ? [functionResponsePart] : [functionResponsePart, ...mediaParts];
}

export function messagesToGoogleGenAIContents(messages: Message[], modelName = ''): GoogleContent[] {
  const nestFunctionResponseMedia = googleGenAINestsFunctionResponseMedia(modelName);
  const contents: GoogleContent[] = [];
  const toolNameById = new Map<string, string>();

  let i = 0;
  while (i < messages.length) {
    const message = messages[i];
    if (message === undefined) break;

    if (isToolDeclarationOnlyMessage(message)) {
      i += 1;
      continue;
    }

    if (message.role === 'system') {
      const text = message.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      if (text.length > 0) {
        contents.push({
          role: 'user',
          parts: [{ text: `<system>${text}</system>` }],
        });
      }
      i += 1;
      continue;
    }

    if (message.role === 'assistant' && message.toolCalls.length > 0) {
      contents.push(messageToGoogleGenAI(message));
      const expectedToolCallIds: string[] = [];
      for (const toolCall of message.toolCalls) {
        toolNameById.set(toolCall.id, toolCall.name);
        expectedToolCallIds.push(toolCall.id);
      }

      let j = i + 1;
      const toolMessages: Message[] = [];
      while (j < messages.length) {
        const toolMsg = messages[j];
        if (toolMsg === undefined || toolMsg.role !== 'tool') break;
        toolMessages.push(toolMsg);
        j += 1;
      }

      if (toolMessages.length > 0) {
        const toolMsgById = new Map<string, Message>();
        const seenToolCallIds = new Set<string>();
        for (const toolMsg of toolMessages) {
          if (toolMsg.toolCallId === undefined) {
            throw new ChatProviderError('Tool response is missing `toolCallId`.');
          }
          if (seenToolCallIds.has(toolMsg.toolCallId)) {
            throw new ChatProviderError(`Duplicate tool response for id: ${toolMsg.toolCallId}`);
          }
          seenToolCallIds.add(toolMsg.toolCallId);
          toolMsgById.set(toolMsg.toolCallId, toolMsg);
        }

        const sortedToolMessages: Message[] = [];
        for (const expectedId of expectedToolCallIds) {
          const msg = toolMsgById.get(expectedId);
          if (msg === undefined) {
            throw new ChatProviderError(`Missing tool responses for ids: ${expectedId}`);
          }
          sortedToolMessages.push(msg);
          toolMsgById.delete(expectedId);
        }
        if (toolMsgById.size > 0) {
          throw new ChatProviderError(
            `Unexpected tool responses for ids: ${JSON.stringify([...toolMsgById.keys()])}`,
          );
        }

        const parts: GooglePart[] = [];
        for (const toolMsg of sortedToolMessages) {
          parts.push(...toolMessageToFunctionResponseParts(toolMsg, toolNameById, nestFunctionResponseMedia));
        }
        contents.push({ role: 'user', parts });
        i = j;
        continue;
      }

      i += 1;
      continue;
    }

    if (message.role === 'tool') {
      const parts: GooglePart[] = toolMessageToFunctionResponseParts(message, toolNameById, nestFunctionResponseMedia);
      contents.push({ role: 'user', parts });
      i += 1;
      continue;
    }

    contents.push(messageToGoogleGenAI(message));
    i += 1;
  }

  return mergeConsecutiveUserMessages(contents, {
    isUser: (content) => content.role === 'user',
    isToolResultOnly: isGoogleFunctionResponseCarrier,
    canMerge: (last, next) =>
      (isGoogleFunctionResponseCarrier(last) && isGoogleFunctionResponseCarrier(next))
      || (isGoogleOrdinaryUserContent(last) && isGoogleOrdinaryUserContent(next)),
    merge: (last, next) => ({ ...last, parts: [...last.parts, ...next.parts] }),
  });
}

function googlePartHasOrdinaryText(part: GooglePart): boolean {
  return part.thought !== true && typeof part.text === 'string' && part.text.trim().length > 0;
}

function isGoogleFunctionResponseCarrier(content: GoogleContent): boolean {
  return content.parts.some((part) => part.functionResponse !== undefined)
    && !content.parts.some(googlePartHasOrdinaryText);
}

function isGoogleOrdinaryUserContent(content: GoogleContent): boolean {
  return !content.parts.some((part) => part.functionResponse !== undefined);
}

export class GoogleGenAIStreamedMessage implements StreamedMessage {
  private _id: string | null = null;
  private _usage: TokenUsage | null = null;
  private _completedUsage: TokenUsage | null = null;
  private _hopUsage: TokenUsage | null = null;
  private _finishReason: FinishReason | null = null;
  private _rawFinishReason: string | null = null;
  private readonly _iter: AsyncGenerator<StreamedMessagePart>;
  private _blocked = false;
  private _grounded = false;
  private _continuationToken: string | undefined;
  private _hopContinuationToken: string | undefined;

  get continuationToken(): string | undefined { return this._continuationToken; }

  get thinkingOnlyRecoveryBlocked(): boolean { return this._blocked || this._grounded; }

  get completionAuthority(): 'normal' | undefined {
    return this._rawFinishReason === 'STOP' && !this.thinkingOnlyRecoveryBlocked ? 'normal' : undefined;
  }

  constructor(
    response: AsyncIterable<Record<string, unknown>> | Record<string, unknown>,
    isStream: boolean,
    signal?: AbortSignal,
    private readonly _streamController?: AbortController,
    private readonly _continue?: (token: string) => Promise<AsyncIterable<Record<string, unknown>> | Record<string, unknown>>,
  ) {
    if (isStream) {
      this._iter = this._convertStreamResponse(
        response as AsyncIterable<Record<string, unknown>>,
        signal,
      );
    } else {
      this._iter = this._convertNonStreamResponse(response as Record<string, unknown>, signal);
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

  cancel(): void { this._streamController?.abort(); }

  async *[Symbol.asyncIterator](): AsyncIterator<StreamedMessagePart> {
    try {
      yield* this._iter;
    } finally {
      this.cancel();
    }
  }

  private _captureFinishReason(response: Record<string, unknown>): void {
    const blockReason = (response['promptFeedback'] as Record<string, unknown> | undefined)?.['blockReason'];
    if (blockReason !== undefined && blockReason !== null) this._blocked = true;
    const candidates = response['candidates'] as unknown[] | undefined;
    if (!candidates || candidates.length === 0) {
      return;
    }
    const first = candidates[0] as Record<string, unknown> | undefined;
    if (first === undefined) {
      return;
    }
    if (first['groundingMetadata'] !== undefined) this._grounded = true;
    const safetyRatings = first['safetyRatings'];
    if (Array.isArray(safetyRatings) && safetyRatings.some(rating => rating?.blocked === true)) this._blocked = true;
    const raw = first['finishReason'] ?? first['finish_reason'];
    const normalized = normalizeGoogleGenAIFinishReason(raw);
    if (raw === undefined || normalized.rawFinishReason === 'CONTINUATION') {
      const continuationToken = first['continuationToken'] ?? first['continuation_token'];
      const content = first['content'] as Record<string, unknown> | undefined;
      const contentParts = content?.['parts'];
      if (typeof continuationToken === 'string' && continuationToken.length > 0) {
        this._continuationToken = continuationToken;
        this._hopContinuationToken = continuationToken;
      } else if (Array.isArray(contentParts) && contentParts.length > 0) {
        this._continuationToken = undefined;
        this._hopContinuationToken = undefined;
      }
    } else {
      this._continuationToken = undefined;
      this._hopContinuationToken = undefined;
    }
    if (raw === undefined) {
      return;
    }
    if (normalized.finishReason !== null || normalized.rawFinishReason !== null) {
      this._finishReason = normalized.finishReason;
      this._rawFinishReason = normalized.rawFinishReason;
    }
  }

  private _extractChunkParts(response: Record<string, unknown>): StreamedMessagePart[] {
    const parts: StreamedMessagePart[] = [];

    const candidates = response['candidates'] as unknown[] | undefined;
    for (const candidate of candidates ?? []) {
      const cand = candidate as Record<string, unknown>;
      const content = cand['content'] as Record<string, unknown> | undefined;
      const contentParts = content?.['parts'] as unknown[] | undefined;
      if (!contentParts) continue;

      for (const part of contentParts) {
        const p = part as Record<string, unknown>;
        if (p['thought'] === true && typeof p['text'] === 'string') {
          const thoughtSignature = p['thoughtSignature'] ?? p['thought_signature'];
          const thinkPart: ThinkPart = { type: 'think', think: p['text'] };
          if (typeof thoughtSignature === 'string' && thoughtSignature.length > 0) {
            thinkPart.encrypted = thoughtSignature;
          }
          parts.push(thinkPart);
        } else if (p['text']) {
          parts.push({ type: 'text', text: p['text'] as string });
        } else if (p['functionCall'] || p['function_call']) {
          const fc = (p['functionCall'] ?? p['function_call']) as Record<string, unknown>;
          const name = fc['name'] as string;
          if (!name) continue;
          const id_ = (fc['id'] as string) ?? crypto.randomUUID();
          const toolCallId = `${name}_${id_}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
          const thoughtSigB64 = p['thoughtSignature'] ?? p['thought_signature'];
          const toolCall: ToolCall = {
            type: 'function',
            id: toolCallId,
            name,
            arguments: fc['args'] ? JSON.stringify(fc['args']) : '{}',
          };
          if (typeof thoughtSigB64 === 'string' && thoughtSigB64.length > 0) {
            toolCall.extras = { thought_signature_b64: thoughtSigB64 };
          }
          parts.push(toolCall);
        }
      }
    }

    return parts;
  }

  private _extractUsage(response: Record<string, unknown>): void {
    const usageMetadata = response['usageMetadata'] as Record<string, unknown> | undefined;
    if (usageMetadata) {
      const promptTokenCount = sanitizeTokenCount(usageMetadata['promptTokenCount']);
      const cachedContentTokenCount = Math.min(
        sanitizeTokenCount(usageMetadata['cachedContentTokenCount']),
        promptTokenCount,
      );
      const candidatesTokenCount = sanitizeTokenCount(usageMetadata['candidatesTokenCount']);
      const thoughtsTokenCount = sanitizeTokenCount(usageMetadata['thoughtsTokenCount']);
      this._hopUsage = {
        inputOther: promptTokenCount - cachedContentTokenCount,
        output: candidatesTokenCount + thoughtsTokenCount,
        inputCacheRead: cachedContentTokenCount,
        inputCacheCreation: 0,
      };
      this._usage = this._completedUsage === null ? this._hopUsage : addUsage(this._completedUsage, this._hopUsage);
    }
  }

  private _completeHopUsage(): void {
    if (this._hopUsage !== null) {
      this._completedUsage = this._completedUsage === null ? this._hopUsage : addUsage(this._completedUsage, this._hopUsage);
    }
    this._hopUsage = null;
  }

  private _extractId(response: Record<string, unknown>): void {
    if (response['responseId'] !== undefined) {
      this._id = response['responseId'] as string;
    }
  }

  private _throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal !== undefined && signal.aborted) {
      throw createAbortError();
    }
  }

  private async *_convertNonStreamResponse(
    response: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamedMessagePart> {
    let current = response;
    for (;;) {
      this._throwIfAborted(signal);
      this._extractUsage(current);
      this._extractId(current);
      this._captureFinishReason(current);
      for (const part of this._extractChunkParts(current)) {
        this._throwIfAborted(signal);
        yield part;
      }
      const token = this._rawFinishReason === 'CONTINUATION' ? this._hopContinuationToken : undefined;
      if (token === undefined || this._continue === undefined) {
        if (this._rawFinishReason === 'CONTINUATION') {
          this._continuationToken = undefined;
        }
        break;
      }
      this._completeHopUsage();
      this._hopContinuationToken = undefined;
      this._rawFinishReason = null;
      this._finishReason = null;
      current = await this._continue(token) as Record<string, unknown>;
    }
  }

  private async *_convertStreamResponse(
    response: AsyncIterable<Record<string, unknown>>,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamedMessagePart> {
    try {
      let current = response;
      for (;;) {
        for await (const chunk of current) {
          this._throwIfAborted(signal);
          this._extractUsage(chunk);
          this._extractId(chunk);
          this._captureFinishReason(chunk);
          for (const part of this._extractChunkParts(chunk)) {
            this._throwIfAborted(signal);
            yield part;
          }
        }
        this._throwIfAborted(signal);
        const token = this._rawFinishReason === 'CONTINUATION' ? this._hopContinuationToken : undefined;
        if (token === undefined || this._continue === undefined) {
          if (this._rawFinishReason === 'CONTINUATION') {
            this._continuationToken = undefined;
          }
          break;
        }
        this._completeHopUsage();
        this._hopContinuationToken = undefined;
        this._rawFinishReason = null;
        this._finishReason = null;
        current = await this._continue(token) as AsyncIterable<Record<string, unknown>>;
      }
      this._throwIfAborted(signal);
      if (this._rawFinishReason === null) {
        if (this._blocked) throw new APIEmptyResponseError('Google GenAI blocked the response.', { finishReason: 'filtered' });
        throw new APIConnectionError('Google GenAI stream ended before a finish reason.');
      }
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      this._throwIfAborted(signal);
      throw error instanceof GoogleApiError
        ? convertGoogleApiError(error, 'event')
        : markProviderEventError(convertGoogleGenAIError(error));
    }
  }
}

const NETWORK_RE = /network|connection|connect|disconnect|fetch failed|other side closed|premature close|terminated|socket hang up|econnreset|epipe|unexpected eof/i;
const TRUNCATED_STREAM_RE = /^Incomplete JSON segment at the end$/i;
const TIMEOUT_RE = /timed?\s*out|timeout|deadline/i;

interface GoogleRpcDetail {
  '@type'?: unknown;
  domain?: unknown;
  reason?: unknown;
  retryDelay?: unknown;
}

function googleRpcDetails(message: string): GoogleRpcDetail[] {
  const jsonStart = message.indexOf('{');
  if (jsonStart < 0) return [];
  try {
    const body = JSON.parse(message.slice(jsonStart)) as { error?: { details?: unknown } };
    const details = body.error?.details;
    return Array.isArray(details)
      ? details.filter((detail): detail is GoogleRpcDetail => typeof detail === 'object' && detail !== null)
      : [];
  } catch {
    return [];
  }
}

function isGatewayTerminalErrorInfo(detail: GoogleRpcDetail): boolean {
  return detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' &&
    detail.domain === 'sub2api.gateway' &&
    detail.reason === 'GATEWAY_STREAM_TERMINAL_ERROR';
}

function antigravityErrorInfoReason(details: GoogleRpcDetail[]): string | undefined {
  for (const detail of details) {
    if (typeof detail['@type'] !== 'string' || !detail['@type'].endsWith('google.rpc.ErrorInfo')) continue;
    if (detail.domain !== 'sub2api.antigravity') continue;
    if (typeof detail.reason !== 'string' || detail.reason.length === 0) continue;
    return detail.reason;
  }
  return undefined;
}

function googleErrorEnvelope(message: string): unknown {
  const jsonStart = message.indexOf('{');
  if (jsonStart < 0) return undefined;
  try {
    return JSON.parse(message.slice(jsonStart)) as unknown;
  } catch {
    return undefined;
  }
}

function googleEnvelopeStatusType(envelope: unknown): string | undefined {
  if (typeof envelope !== 'object' || envelope === null) return undefined;
  const error = (envelope as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return undefined;
  const status = readProviderErrorIdentifier((error as { status?: unknown }).status);
  return status ?? undefined;
}

function combineRetryAfterMs(infoDelayMs: number | null, headerDelayMs: number | null): number | null {
  const positiveInfo = infoDelayMs !== null && infoDelayMs > 0 ? infoDelayMs : null;
  const positiveHeader = headerDelayMs !== null && headerDelayMs > 0 ? headerDelayMs : null;
  if (positiveInfo !== null && positiveHeader !== null) return Math.max(positiveInfo, positiveHeader);
  return positiveInfo ?? positiveHeader ?? infoDelayMs ?? headerDelayMs;
}

function convertGoogleApiError(error: GoogleApiError, source: 'event' | 'http'): ChatProviderError {
  const headers = (error as { headers?: unknown }).headers;
  const details = googleRpcDetails(error.message);
  const envelope = googleErrorEnvelope(error.message);
  const retryAfterMs = combineRetryAfterMs(parseRetryInfoDelayMs(details), parseRetryAfterMs(headers));
  const traceId = parseTraceId(headers);
  const converted = normalizeAPIStatusError(error.status, error.message, undefined, retryAfterMs, traceId, envelope);
  const upstreamErrorType = googleEnvelopeStatusType(envelope);
  if (upstreamErrorType !== undefined) attachErrorDetails(converted, { upstreamErrorType });
  const marked = source === 'event'
    ? markProviderEventError(converted, details.some(isGatewayTerminalErrorInfo)
      ? 'gateway_stream_terminal_error'
      : antigravityErrorInfoReason(details))
    : markProviderHttpError(converted, antigravityErrorInfoReason(details));
  return noteExplicitUpstreamRetryDenial(marked, envelope, headers);
}

export function convertGoogleGenAIError(error: unknown): ChatProviderError {
  if (isAmbiguousRequestDelivery(error)) {
    if (error instanceof ChatProviderError) {
      if (isAmbiguousRequestDeliveryWrapper(error) && !(error.cause instanceof ChatProviderError)) {
        const converted = convertGoogleGenAISdkError(error.cause);
        if (error.details !== undefined) {
          attachErrorDetails(converted, { ...error.details, ...converted.details });
        }
        return ambiguousRequestDelivery(converted);
      }
      return ambiguousRequestDelivery(error);
    }
    return ambiguousRequestDelivery(convertGoogleGenAISdkError(error));
  }
  if (error instanceof ChatProviderError) return error;
  return convertGoogleGenAISdkError(error);
}

function convertGoogleGenAISdkError(error: unknown): ChatProviderError {
  if (error instanceof GoogleApiError) return convertGoogleApiError(error, 'http');
  if (error instanceof Error) {
    const msg = error.message;
    if (TIMEOUT_RE.test(msg) || hasNetworkTimeoutCode(error)) {
      return createTimeoutError(error, msg);
    }
    if (
      NETWORK_RE.test(msg) ||
      TRUNCATED_STREAM_RE.test(msg) ||
      (error instanceof TypeError && msg.includes('fetch')) ||
      hasNetworkErrorCode(error)
    ) {
      return createConnectionError(error, msg);
    }
    const statusCode = (error as { code?: number }).code;
    if (typeof statusCode === 'number') {
      return normalizeAPIStatusError(statusCode, msg);
    }
    const networkDetails = extractNetworkErrorDetails(error);
    return markOpaqueCauseBoundary(new ChatProviderError(`GoogleGenAI error: ${msg}`, undefined, {
      cause: error,
      details: networkDetails === undefined ? undefined : { ...networkDetails },
    }));
  }
  return new ChatProviderError(`GoogleGenAI error: ${String(error)}`);
}

function parseRetryInfoDelayMs(details: GoogleRpcDetail[]): number | null {
  for (const detail of details) {
    const type = detail['@type'];
    if (typeof type !== 'string' || !type.endsWith('google.rpc.RetryInfo')) continue;
    if (typeof detail.retryDelay !== 'string') continue;
    const match = /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay.trim());
    if (match?.[1] === undefined) continue;
    const seconds = Number.parseFloat(match[1]);
    if (!Number.isFinite(seconds) || seconds < 0) continue;
    return Math.round(seconds * 1000);
  }
  return null;
}

export class GoogleGenAIChatProvider implements ChatProvider {
  readonly name: string = 'google_genai';

  private readonly _model: string;
  private readonly _client: GenAIClient | undefined;
  private readonly _generationKwargs: GoogleGenAIGenerationKwargs;
  private readonly _vertexai: boolean;
  private readonly _stream: boolean;
  private readonly _apiKey: string | undefined;
  private readonly _baseUrl: string | undefined;
  private readonly _project: string | undefined;
  private readonly _location: string | undefined;
  private readonly _thinkingEffort: ThinkingEffort | undefined;
  private readonly _defaultHeaders: Record<string, string> | undefined;
  private readonly _clientFactory: ((auth: ProviderRequestAuth) => GenAIClient) | undefined;

  constructor(options: GoogleGenAIOptions) {
    this._model = options.model;
    this._vertexai = options.vertexai ?? false;
    this._stream = options.stream ?? true;
    this._thinkingEffort = options.thinkingEffort;
    this._generationKwargs = {};

    const apiKey = options.apiKey ?? process.env['GOOGLE_API_KEY'];
    this._apiKey = apiKey === undefined || apiKey.length === 0 ? undefined : apiKey;
    this._baseUrl =
      options.baseUrl === undefined || options.baseUrl.length === 0 ? undefined : options.baseUrl;
    this._project = options.project;
    this._location = options.location;
    this._defaultHeaders = options.defaultHeaders;
    this._clientFactory = options.clientFactory;
    this._client = this._shouldEagerBuild() ? this._buildClient(this._apiKey) : undefined;
  }

  private _shouldEagerBuild(): boolean {
    const coordinates = this._vertexCoordinates();
    if (coordinates.kind === 'partial') return false;
    if (coordinates.kind === 'complete') return true;
    return this._apiKey !== undefined;
  }

  private _vertexCoordinates(): VertexCoordinates {
    if (!this._vertexai) return { kind: 'off' };
    const project = presentString(this._project);
    const location = presentString(this._location);
    if (project !== undefined && location !== undefined) return { kind: 'complete', project, location };
    if (project !== undefined || location !== undefined) return { kind: 'partial' };
    return { kind: 'absent' };
  }

  private _httpOptions(
    auth: ProviderRequestAuth | undefined,
    baseUrl: string | undefined,
  ): { headers?: Record<string, string>; baseUrl?: string; fetch: typeof fetch } {
    const httpOptions: { headers?: Record<string, string>; baseUrl?: string; fetch: typeof fetch } = {
      fetch: llmGoogleGenAIFetch,
    };
    const headers = mergeRequestHeaders(this._defaultHeaders, undefined, auth?.headers);
    if (headers !== undefined) httpOptions.headers = headers;
    if (baseUrl !== undefined) httpOptions.baseUrl = baseUrl;
    return httpOptions;
  }

  private _vertexHost(location: string | undefined): string {
    if (this._baseUrl !== undefined) return this._baseUrl;
    if (location === undefined || location === 'global') return 'https://aiplatform.googleapis.com';
    if (location === 'us' || location === 'eu') return `https://aiplatform.${location}.rep.googleapis.com`;
    return `https://${location}-aiplatform.googleapis.com`;
  }

  private _buildClient(apiKey: string | undefined, auth?: ProviderRequestAuth): GenAIClient {
    const coordinates = this._vertexCoordinates();
    const key = configuredKey(apiKey);
    switch (coordinates.kind) {
      case 'partial':
        throw new ChatProviderError(
          'GoogleGenAIChatProvider: Vertex AI project and location must both be set, or both be omitted.',
        );
      case 'complete':
        if (key !== undefined) {
          return new GenAIClient({
            apiKey: key,
            vertexai: true,
            apiVersion: 'v1',
            httpOptions: this._httpOptions(auth, this._vertexHost(coordinates.location)),
          });
        }
        return new GenAIClient({
          vertexai: true,
          project: coordinates.project,
          location: coordinates.location,
          httpOptions: this._httpOptions(auth, this._vertexHost(coordinates.location)),
        });
      case 'absent':
        if (key === undefined) {
          throw new ChatProviderError(
            'GoogleGenAIChatProvider: apiKey is required for Vertex AI when GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION are not both set.',
          );
        }
        return new GenAIClient({
          apiKey: key,
          vertexai: true,
          apiVersion: 'v1',
          httpOptions: this._httpOptions(auth, this._vertexHost(undefined)),
        });
      case 'off':
        return new GenAIClient({
          apiKey: key,
          vertexai: false,
          httpOptions: this._httpOptions(auth, this._baseUrl),
        });
    }
  }

  get modelName(): string {
    return this._model;
  }

  get thinkingEffort(): ThinkingEffort | null {
    return this._thinkingEffort ?? null;
  }

  get maxCompletionTokens(): number | undefined {
    return this._generationKwargs.maxOutputTokens;
  }

  async generate(
    systemPrompt: string,
    tools: Tool[],
    history: Message[],
    options?: GenerateOptions,
  ): Promise<StreamedMessage> {
    if (options?.signal?.aborted === true) {
      throw createAbortError();
    }

    const contents = outboundGoogleGenAIContents(this._model, messagesToGoogleGenAIContents(history, this._model));

    let kwargs: GoogleGenAIGenerationKwargs = { ...this._generationKwargs };

    if (options?.sampling?.temperature !== undefined) {
      kwargs = { ...kwargs, temperature: options.sampling.temperature };
    }
    if (options?.sampling?.topP !== undefined) {
      kwargs = { ...kwargs, topP: options.sampling.topP };
    }

    const thinking =
      options?.thinking ??
      (this._thinkingEffort !== undefined ? { effort: this._thinkingEffort } : undefined);
    if (thinking !== undefined) {
      kwargs = { ...kwargs, thinkingConfig: this._encodeThinking(thinking.effort) };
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
      kwargs = { ...kwargs, maxOutputTokens: Math.max(1, cap) };
    }

    const config: Record<string, unknown> = {
      ...options?.deterministicVendorFields,
      ...kwargs,
      automaticContinuation: false,
      continuationToken: options?.googleContinuationToken,
      systemInstruction: systemPrompt,
      ...(tools.length > 0 ? { tools: tools.map((t) => toolToGoogleGenAI(t)) } : {}),
    };
    applyResponseFormat(config, options?.responseFormat);
    if (tools.length > 0 && options?.toolChoice !== undefined) {
      const choice = options.toolChoice;
      config['toolConfig'] = { functionCallingConfig: typeof choice === 'object'
        ? { mode: 'ANY', allowedFunctionNames: [choice.name] }
        : { mode: choice === 'auto' ? 'AUTO' : choice === 'none' ? 'NONE' : 'ANY' } };
    }

    const streamController = this._stream ? new AbortController() : undefined;
    try {
      const requestAuth = mergeProviderRequestAuth(options?.auth, options?.headers);
      const model = this._requestModel(requestAuth);
      const client = this._createClient(requestAuth);
      const models = client.models as unknown as {
        generateContent(params: Record<string, unknown>): Promise<unknown>;
        generateContentStream(params: Record<string, unknown>): Promise<AsyncGenerator<Record<string, unknown>>>;
      };

      const params = { model, contents, config };

      options?.onRequestSent?.();
      if (streamController !== undefined) {
        const signal = options?.signal === undefined
          ? streamController.signal
          : AbortSignal.any([options.signal, streamController.signal]);
        const openStream = async (continuationToken?: string): Promise<AsyncGenerator<Record<string, unknown>>> => raceAbort(
          models.generateContentStream({ ...params, config: { ...config, abortSignal: signal, continuationToken } }),
          signal,
        );
        const stream = await openStream(options?.googleContinuationToken);
        return new GoogleGenAIStreamedMessage(
          stream as AsyncIterable<Record<string, unknown>>,
          true,
          signal,
          streamController,
          openStream,
        );
      }

      const openResponse = async (continuationToken?: string): Promise<Record<string, unknown>> => await raceAbort(
        models.generateContent({ ...params, config: { ...config, abortSignal: options?.signal, continuationToken } }),
        options?.signal,
      ) as Record<string, unknown>;
      const response = await openResponse(options?.googleContinuationToken);
      return new GoogleGenAIStreamedMessage(
        response as Record<string, unknown>,
        false,
        options?.signal,
        undefined,
        openResponse,
      );
    } catch (error: unknown) {
      streamController?.abort();
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      throw convertGoogleGenAIError(error);
    }
  }

  private _encodeThinking(effort: ThinkingEffort): ThinkingConfig {
    const thinkingConfig: ThinkingConfig = { includeThoughts: true };
    const levelModel = this._model.includes('gemini-3') || this._model.includes('gemini-4');

    if (levelModel) {
      switch (effort) {
        case 'off':
          thinkingConfig.thinkingLevel = this._model.includes('gemini-4') ? 'LOW' : 'MINIMAL';
          thinkingConfig.includeThoughts = false;
          break;
        case 'low':
          thinkingConfig.thinkingLevel = 'LOW';
          break;
        case 'medium':
          thinkingConfig.thinkingLevel = 'MEDIUM';
          break;
        case 'high':
        case 'xhigh':
        case 'max':
          thinkingConfig.thinkingLevel = 'HIGH';
          break;
      }
    } else {
      switch (effort) {
        case 'off':
          thinkingConfig.thinkingBudget = 0;
          thinkingConfig.includeThoughts = false;
          break;
        case 'low':
          thinkingConfig.thinkingBudget = 1024;
          thinkingConfig.includeThoughts = true;
          break;
        case 'medium':
          thinkingConfig.thinkingBudget = 4096;
          thinkingConfig.includeThoughts = true;
          break;
        case 'high':
        case 'xhigh':
        case 'max':
          thinkingConfig.thinkingBudget = 32_000;
          thinkingConfig.includeThoughts = true;
          break;
      }
    }

    return thinkingConfig;
  }

  private _resolvedKey(auth: ProviderRequestAuth | undefined): string | undefined {
    return configuredKey(auth?.apiKey) ?? this._apiKey;
  }

  private _requestModel(auth: ProviderRequestAuth | undefined): string {
    const coordinates = this._vertexCoordinates();
    if (coordinates.kind !== 'complete') return this._model;
    if (this._model.startsWith('publishers/')) {
      throw new ChatProviderError(
        'GoogleGenAIChatProvider: a publishers/ model id cannot be combined with Vertex AI project and location.',
      );
    }
    if (this._resolvedKey(auth) === undefined || this._model.startsWith('projects/')) return this._model;
    return `projects/${coordinates.project}/locations/${coordinates.location}/publishers/google/models/${this._model}`;
  }

  private _createClient(auth: ProviderRequestAuth | undefined): GenAIClient {
    return resolveAuthBackedClient(
      { cachedClient: this._client, clientFactory: this._clientFactory },
      auth,
      (requestAuth) => {
        if (this._vertexai) return this._buildClient(this._resolvedKey(requestAuth), requestAuth);
        return this._buildClient(
          requireProviderApiKey('GoogleGenAIChatProvider', requestAuth, this._apiKey),
          requestAuth,
        );
      },
    );
  }
}

type VertexCoordinates =
  | { readonly kind: 'off' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'partial' }
  | { readonly kind: 'complete'; readonly project: string; readonly location: string };

function configuredKey(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value;
}

function presentString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

const GEMINI_CATALOGUED_PREFIXES = [
  'gemini-1.5-pro',
  'gemini-1.5-flash',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
] as const;

const GEMINI_MULTIMODAL_TOOL_CAPABILITY = Object.freeze({
  image_in: true,
  video_in: true,
  audio_in: true,
  thinking: false,
  tool_use: true,
  max_context_tokens: 0,
});

const GEMINI_THINKING_MULTIMODAL_TOOL_CAPABILITY = Object.freeze({
  image_in: true,
  video_in: true,
  audio_in: true,
  thinking: true,
  tool_use: true,
  max_context_tokens: 0,
});

export function getGoogleGenAIModelCapability(modelName: string) {
  const normalized = modelName.toLowerCase();
  if (!normalized.startsWith('gemini-')) return undefined;
  if (!GEMINI_CATALOGUED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return undefined;
  }

  if (normalized.startsWith('gemini-2.5-') || normalized.includes('thinking')) {
    return GEMINI_THINKING_MULTIMODAL_TOOL_CAPABILITY;
  }
  return GEMINI_MULTIMODAL_TOOL_CAPABILITY;
}
