import {
  isToolDeclarationOnlyMessage,
  type ContentPart,
  type Message,
  type StreamedMessagePart,
  type ThinkPart,
} from '#/kosong/contract/message';
import type { Protocol } from '#/kosong/protocol/protocol';

import type { Model } from './catalog';

export type UnmarkedOpaqueReasoningPolicy = 'retain' | 'omit';

export interface ReasoningOriginDescriptor {
  readonly protocol: Protocol;
  readonly providerType?: string;
  readonly providerName: string;
  readonly baseUrl?: string;
  readonly modelName: string;
}

export interface ProjectReasoningOptions {
  readonly unmarkedOpaquePolicy?: UnmarkedOpaqueReasoningPolicy;
}

export function normalizeReasoningEndpoint(baseUrl: string | undefined): string {
  if (baseUrl === undefined) return '';
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/u, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed.replace(/\/\/[^/@]+@/u, '//').replace(/\/+$/u, '');
  }
}

export function formatReasoningOrigin(
  target: Pick<Model, 'protocol' | 'providerType' | 'providerName' | 'baseUrl' | 'name'> | ReasoningOriginDescriptor,
  authPrincipal?: string,
): string {
  const modelName = 'name' in target ? target.name : target.modelName;
  const tuple = [
    target.protocol,
    target.providerType ?? '',
    target.providerName,
    normalizeReasoningEndpoint(target.baseUrl),
    modelName,
  ];
  if (authPrincipal !== undefined && authPrincipal.length > 0 && authPrincipal !== 'anonymous') {
    tuple.push(authPrincipal);
  }
  return JSON.stringify(tuple);
}

function parseReasoningOriginTuple(origin: string): readonly string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(origin);
    if (Array.isArray(parsed) && parsed.length >= 5 && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseReasoningOriginProtocol(origin: string): string | undefined {
  const tuple = parseReasoningOriginTuple(origin);
  if (tuple !== undefined && tuple[0]!.length > 0) return tuple[0];
  return origin.split('\u0000')[0] || undefined;
}

function isReasoningOriginCompatible(
  partOrigin: string,
  targetOrigin: string,
  targetTuple: readonly string[] | undefined,
  allowAuthScopedPrefix: boolean,
): boolean {
  if (partOrigin === targetOrigin) return true;
  if (!allowAuthScopedPrefix || targetTuple === undefined || targetTuple.length !== 5) return false;
  const partTuple = parseReasoningOriginTuple(partOrigin);
  if (partTuple === undefined || partTuple.length !== 6) return false;
  for (let i = 0; i < 5; i += 1) {
    if (partTuple[i] !== targetTuple[i]) return false;
  }
  return true;
}

export function hasOpaqueReasoningPayload(part: ThinkPart): boolean {
  return (
    part.encrypted !== undefined ||
    part.redacted !== undefined ||
    (part.reasoningDetails !== undefined && part.reasoningDetails.length > 0)
  );
}

export function stampStreamPartReasoningOrigin(
  part: StreamedMessagePart,
  origin: string,
): StreamedMessagePart {
  if (part.type !== 'think' || !hasOpaqueReasoningPayload(part) || part.reasoningOrigin === origin) {
    return part;
  }
  return {
    ...part,
    reasoningOrigin: origin,
  };
}

export function stampMessageReasoningOrigin(message: Message, origin: string): Message {
  let changed = false;
  const nextContent = message.content.map((part) => {
    if (part.type !== 'think' || !hasOpaqueReasoningPayload(part) || part.reasoningOrigin === origin) {
      return part;
    }
    changed = true;
    return {
      ...part,
      reasoningOrigin: origin,
    };
  });
  if (!changed) return message;
  return {
    ...message,
    content: nextContent,
  };
}

export function stampMessageReasoningOriginInPlace(message: Message, origin: string): void {
  for (let index = 0; index < message.content.length; index += 1) {
    const part = message.content[index];
    if (part === undefined || part.type !== 'think' || !hasOpaqueReasoningPayload(part)) continue;
    if (part.reasoningOrigin === origin) continue;
    message.content[index] = {
      ...part,
      reasoningOrigin: origin,
    };
  }
}

export function projectMessagesForModelTarget(
  messages: readonly Message[],
  target: Pick<Model, 'protocol' | 'providerType' | 'providerName' | 'baseUrl' | 'name'> | string,
  options?: ProjectReasoningOptions,
): Message[] {
  const targetOrigin = typeof target === 'string' ? target : formatReasoningOrigin(target);
  const allowAuthScopedPrefix = typeof target !== 'string';
  const targetTuple = allowAuthScopedPrefix ? parseReasoningOriginTuple(targetOrigin) : undefined;
  const targetProtocol =
    typeof target === 'string'
      ? parseReasoningOriginProtocol(target)
      : target.protocol;
  const unmarkedPolicy = options?.unmarkedOpaquePolicy ?? 'retain';
  let anyChanged = false;
  const projected: Message[] = [];

  for (const message of messages) {
    if (
      message.role !== 'assistant' ||
      (message.content.length === 0 && message.responsesNativeOutput === undefined)
    ) {
      projected.push(message);
      continue;
    }

    let messageChanged = false;
    const nextContent: ContentPart[] = [];
    for (const part of message.content) {
      if (part.type !== 'think' || !hasOpaqueReasoningPayload(part)) {
        nextContent.push(part);
        continue;
      }

      const compatible =
        part.reasoningOrigin === undefined
          ? unmarkedPolicy === 'retain'
          : isReasoningOriginCompatible(part.reasoningOrigin, targetOrigin, targetTuple, allowAuthScopedPrefix);

      if (compatible) {
        nextContent.push(part);
        continue;
      }

      messageChanged = true;
      if (part.think.trim().length > 0) {
        const stripped: ThinkPart = {
          type: 'think',
          think: part.think,
          reasoningKey: part.reasoningKey,
          hidden: part.hidden,
        };
        nextContent.push(stripped);
      }
    }

    const dropNativeOutput =
      message.responsesNativeOutput !== undefined &&
      (messageChanged || (targetProtocol !== undefined && targetProtocol !== 'openai_responses'));
    if (!messageChanged && !dropNativeOutput) {
      projected.push(message);
      continue;
    }

    anyChanged = true;
    if (
      messageChanged &&
      nextContent.length === 0 &&
      message.toolCalls.length === 0 &&
      !isToolDeclarationOnlyMessage(message)
    ) {
      continue;
    }
    projected.push({
      ...message,
      content: messageChanged ? nextContent : message.content,
      responsesNativeOutput: dropNativeOutput ? undefined : message.responsesNativeOutput,
    });
  }

  return anyChanged ? projected : (messages as Message[]);
}
