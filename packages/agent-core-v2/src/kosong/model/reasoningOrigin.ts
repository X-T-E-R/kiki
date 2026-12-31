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

const NATIVE_SCOPE_MARKER = '\u0000scope:';

function splitReasoningOriginScope(origin: string): { readonly base: string; readonly scope?: string } {
  const idx = origin.indexOf(NATIVE_SCOPE_MARKER);
  if (idx === -1) return { base: origin };
  const scope = origin.slice(idx + NATIVE_SCOPE_MARKER.length);
  return { base: origin.slice(0, idx), ...(scope.length > 0 ? { scope } : {}) };
}

function parseReasoningOriginTuple(origin: string): readonly string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(splitReasoningOriginScope(origin).base);
    if (Array.isArray(parsed) && parsed.length >= 5 && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseReasoningOriginProtocol(origin: string): string | undefined {
  const base = splitReasoningOriginScope(origin).base;
  const tuple = parseReasoningOriginTuple(base);
  if (tuple !== undefined && tuple[0]!.length > 0) return tuple[0];
  return base.split('\u0000')[0] || undefined;
}

function isReasoningOriginCompatible(
  partOrigin: string,
  targetOrigin: string,
  targetTuple: readonly string[] | undefined,
  allowAuthScopedPrefix: boolean,
): boolean {
  const partBase = splitReasoningOriginScope(partOrigin).base;
  const targetBase = splitReasoningOriginScope(targetOrigin).base;
  if (partBase === targetBase) return true;
  if (!allowAuthScopedPrefix || targetTuple === undefined || targetTuple.length !== 5) return false;
  const partTuple = parseReasoningOriginTuple(partBase);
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

function withoutNativeReplay(native: Message['native']): Message['native'] {
  return native !== undefined && native.facts.length > 0 ? { facts: native.facts } : undefined;
}

function isNativeReplayOriginCompatible(
  replayOrigin: string,
  targetOrigin: string,
  targetTuple: readonly string[] | undefined,
  allowAuthScopedPrefix: boolean,
): boolean {
  const replayParts = splitReasoningOriginScope(replayOrigin);
  const targetParts = splitReasoningOriginScope(targetOrigin);
  if (
    replayParts.scope !== undefined &&
    targetParts.scope !== undefined &&
    replayParts.scope !== targetParts.scope
  ) {
    return false;
  }
  if (replayParts.base === targetParts.base) return true;
  const parsedReplay = parseReasoningOriginTuple(replayParts.base);
  const parsedTarget = targetTuple ?? parseReasoningOriginTuple(targetParts.base);
  if (parsedReplay === undefined || parsedTarget === undefined) return false;
  if (parsedReplay.length < 5 || parsedTarget.length < 5) return false;
  for (let i = 0; i < 5; i += 1) {
    if (parsedReplay[i] !== parsedTarget[i]) return false;
  }
  if (parsedTarget.length >= 6) {
    return parsedReplay.length >= 6 && parsedReplay[5] === parsedTarget[5];
  }
  if (parsedReplay.length >= 6) {
    return allowAuthScopedPrefix && parsedTarget.length === 5;
  }
  return true;
}

export function projectMessagesForModelTarget(
  messages: readonly Message[],
  target: Pick<Model, 'protocol' | 'providerType' | 'providerName' | 'baseUrl' | 'name'> | string,
  options?: ProjectReasoningOptions,
): Message[] {
  const targetOrigin = typeof target === 'string' ? target : formatReasoningOrigin(target);
  const targetBaseOrigin = splitReasoningOriginScope(targetOrigin).base;
  const allowAuthScopedPrefix = typeof target !== 'string';
  const targetTuple = parseReasoningOriginTuple(targetBaseOrigin);
  const targetProtocol =
    typeof target === 'string'
      ? parseReasoningOriginProtocol(targetBaseOrigin)
      : target.protocol;
  const unmarkedPolicy = options?.unmarkedOpaquePolicy ?? 'retain';
  let anyChanged = false;
  const projected: Message[] = [];

  for (const message of messages) {
    if (
      message.role !== 'assistant' ||
      (message.content.length === 0 && message.toolCalls.length === 0 &&
        message.responsesNativeOutput === undefined &&
        (message.native === undefined || (message.native.facts.length === 0 && message.native.replay === undefined)))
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
          : isReasoningOriginCompatible(part.reasoningOrigin, targetBaseOrigin, targetTuple, allowAuthScopedPrefix);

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

    let toolCalls = message.toolCalls;
    for (const [index, call] of message.toolCalls.entries()) {
      if (call.extras?.['thought_signature_b64'] === undefined) continue;
      const { thought_signature_origin: origin, thought_signature_b64: _signature, ...extras } = call.extras;
      if (typeof origin === 'string'
        ? isNativeReplayOriginCompatible(origin, targetOrigin, targetTuple, allowAuthScopedPrefix)
        : unmarkedPolicy === 'retain') continue;
      if (toolCalls === message.toolCalls) toolCalls = message.toolCalls.slice();
      toolCalls[index] = { ...call, extras: Object.keys(extras).length > 0 ? extras : undefined };
      messageChanged = true;
    }

    const dropNativeOutput =
      message.responsesNativeOutput !== undefined &&
      (messageChanged || (targetProtocol !== undefined && targetProtocol !== 'openai_responses'));
    const replay = message.native?.replay;
    const dropNativeReplay =
      replay !== undefined &&
      (messageChanged ||
        (targetProtocol !== undefined && targetProtocol !== replay.protocol) ||
        !isNativeReplayOriginCompatible(replay.origin, targetOrigin, targetTuple, allowAuthScopedPrefix));
    if (!messageChanged && !dropNativeOutput && !dropNativeReplay) {
      projected.push(message);
      continue;
    }

    anyChanged = true;
    if (
      messageChanged &&
      nextContent.length === 0 &&
      message.toolCalls.length === 0 &&
      !isToolDeclarationOnlyMessage(message) &&
      (message.native === undefined || message.native.facts.length === 0)
    ) {
      continue;
    }
    projected.push({
      ...message,
      content: messageChanged ? nextContent : message.content,
      toolCalls,
      responsesNativeOutput: dropNativeOutput ? undefined : message.responsesNativeOutput,
      native: dropNativeReplay ? withoutNativeReplay(message.native) : message.native,
    });
  }

  return anyChanged ? projected : (messages as Message[]);
}
