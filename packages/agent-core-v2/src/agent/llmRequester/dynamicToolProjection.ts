import {
  isBrowserOperationToolName,
  isPluginToolName,
  isRemoteBrowserToolName,
} from '@kiki/agent-profiles/toolPolicy';
import { CALL_TOOL_NAME } from '#/agent/toolSelect/toolSelect';
import type { Message, ToolCall } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import type { Protocol } from '#/kosong/protocol/protocol';
import { isMcpToolName } from '#/tool/toolContract';

export interface RawBridgeCallRecord {
  readonly name: string;
  readonly canonicalArguments: string | null;
  readonly rawArguments: string;
}

export function isDynamicBridgeToolName(name: string): boolean {
  return (
    isPluginToolName(name) ||
    isMcpToolName(name) ||
    isBrowserOperationToolName(name) ||
    isRemoteBrowserToolName(name)
  );
}

function isObjectArgumentDialect(protocol: Protocol): boolean {
  return protocol !== 'openai_responses' && protocol !== 'openai';
}

function parseToolCallArguments(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null || raw.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

function parseStrictJsonObject(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null || raw.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

function ensureObjectDialectArguments(args: string | null): string {
  if (args === null || args.trim().length === 0) return '{}';
  return parseStrictJsonObject(args) !== undefined ? args : '{}';
}

interface PrecisionJsonNumber {
  readonly __jsonNumber: string;
}

const MAX_DECIMAL_EXPANSION_SHIFT = 1024;

function normalizeJsonNumberToken(token: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  if (match === null) return token;
  const sign = match[1]!;
  const intPart = match[2]!;
  const fracPart = match[3] ?? '';
  const expPart = match[4];
  let digits = (intPart + fracPart).replace(/^0+/, '');
  if (digits.length === 0) return '0';
  let trailingZeros = 0;
  while (trailingZeros < digits.length && digits[digits.length - 1 - trailingZeros] === '0') {
    trailingZeros += 1;
  }
  digits = digits.slice(0, digits.length - trailingZeros);
  const exp = expPart === undefined ? 0 : Number.parseInt(expPart, 10);
  if (!Number.isSafeInteger(exp)) return token;
  const scale = exp - fracPart.length + trailingZeros;
  if (Math.abs(scale) > MAX_DECIMAL_EXPANSION_SHIFT) {
    const normExp = scale + digits.length - 1;
    const mantissa = digits.length === 1 ? digits : `${digits[0]!}.${digits.slice(1)}`;
    return `${sign}${mantissa}e${normExp}`;
  }
  if (scale >= 0) {
    return `${sign}${digits}${'0'.repeat(scale)}`;
  }
  const decimalPos = digits.length + scale;
  if (decimalPos > 0) {
    return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
  }
  return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
}

function parsePrecisionJson(raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  let index = 0;
  const length = raw.length;
  const skipWs = (): void => {
    while (index < length) {
      const code = raw.codePointAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        index += 1;
        continue;
      }
      break;
    }
  };
  const parseString = (): string | undefined => {
    if (raw[index] !== '"') return undefined;
    const start = index;
    index += 1;
    while (index < length) {
      const ch = raw[index]!;
      if (ch === '\\') {
        index += 2;
        continue;
      }
      if (ch === '"') {
        const token = raw.slice(start, index + 1);
        index += 1;
        try {
          const decoded = JSON.parse(token);
          return typeof decoded === 'string' ? decoded : undefined;
        } catch {
          return undefined;
        }
      }
      index += 1;
    }
    return undefined;
  };
  const parseValue = (): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
    skipWs();
    if (index >= length) return { ok: false };
    const ch = raw[index]!;
    if (ch === '{') {
      index += 1;
      skipWs();
      const obj: Record<string, unknown> = {};
      if (raw[index] === '}') {
        index += 1;
        return { ok: true, value: obj };
      }
      while (index < length) {
        skipWs();
        const key = parseString();
        if (key === undefined) return { ok: false };
        skipWs();
        if (raw[index] !== ':') return { ok: false };
        index += 1;
        const val = parseValue();
        if (!val.ok) return { ok: false };
        obj[key] = val.value;
        skipWs();
        if (raw[index] === '}') {
          index += 1;
          return { ok: true, value: obj };
        }
        if (raw[index] !== ',') return { ok: false };
        index += 1;
      }
      return { ok: false };
    }
    if (ch === '[') {
      index += 1;
      skipWs();
      const arr: unknown[] = [];
      if (raw[index] === ']') {
        index += 1;
        return { ok: true, value: arr };
      }
      while (index < length) {
        const item = parseValue();
        if (!item.ok) return { ok: false };
        arr.push(item.value);
        skipWs();
        if (raw[index] === ']') {
          index += 1;
          return { ok: true, value: arr };
        }
        if (raw[index] !== ',') return { ok: false };
        index += 1;
      }
      return { ok: false };
    }
    if (ch === '"') {
      const str = parseString();
      return str === undefined ? { ok: false } : { ok: true, value: str };
    }
    if (raw.startsWith('true', index)) {
      index += 4;
      return { ok: true, value: true };
    }
    if (raw.startsWith('false', index)) {
      index += 5;
      return { ok: true, value: false };
    }
    if (raw.startsWith('null', index)) {
      index += 4;
      return { ok: true, value: null };
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(index));
    if (numMatch !== null) {
      const token = numMatch[0]!;
      index += token.length;
      const numVal: PrecisionJsonNumber = { __jsonNumber: normalizeJsonNumberToken(token) };
      return { ok: true, value: numVal };
    }
    return { ok: false };
  };
  const parsed = parseValue();
  if (!parsed.ok) return { ok: false };
  skipWs();
  if (index !== length) return { ok: false };
  return parsed;
}

function parsePrecisionJsonObject(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null || raw.trim().length === 0) return undefined;
  const parsed = parsePrecisionJson(raw);
  if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return undefined;
  }
  if ('__jsonNumber' in (parsed.value as Record<string, unknown>)) return undefined;
  return parsed.value as Record<string, unknown>;
}

function isEmptyJsonObjectString(raw: string | null): boolean {
  if (raw === null || raw.trim().length === 0) return true;
  const parsed = parsePrecisionJsonObject(raw);
  return parsed !== undefined && Object.keys(parsed).length === 0;
}

function stripWireToolCallFields(tc: ToolCall, name: string, args: string | null): ToolCall {
  const { wireName: _wireName, wireArguments: _wireArguments, wireRedacted: _wireRedacted, ...rest } = tc;
  return {
    ...rest,
    name,
    arguments: args,
  };
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      out[key] = canonicalizeJsonValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalizeJsonValue(left)) === JSON.stringify(canonicalizeJsonValue(right));
}

function wireBridgeEnvelopeMatchesCanonical(
  wireArguments: string | null,
  canonicalName: string,
  canonicalArguments: string | null,
): boolean {
  if (wireArguments === null) return false;
  const parsedEnvelope = parsePrecisionJsonObject(wireArguments);
  if (parsedEnvelope === undefined) return false;
  if (parsedEnvelope['name'] !== canonicalName) return false;
  const parsedCanonical =
    canonicalArguments === null || canonicalArguments.trim().length === 0
      ? {}
      : parsePrecisionJsonObject(canonicalArguments);
  if (parsedCanonical === undefined) return false;
  const envelopeArgs = parsedEnvelope['arguments'];
  if (envelopeArgs === undefined && Object.keys(parsedCanonical).length === 0) return true;
  return jsonValuesEqual(envelopeArgs, parsedCanonical);
}

function wireDirectArgumentsMatchCanonical(
  wireArguments: string | null | undefined,
  canonicalArguments: string | null,
): boolean {
  if (wireArguments === undefined) return false;
  if (wireArguments === canonicalArguments) return true;
  if ((wireArguments === null || wireArguments.trim().length === 0) && isEmptyJsonObjectString(canonicalArguments)) {
    return true;
  }
  const parsedWire = parsePrecisionJsonObject(wireArguments);
  if (parsedWire === undefined) return false;
  const parsedCanonical = parsePrecisionJsonObject(canonicalArguments);
  if (parsedCanonical === undefined) return false;
  return jsonValuesEqual(parsedWire, parsedCanonical);
}

function selectWireToolCallArguments(
  protocol: Protocol,
  wireArguments: string | null | undefined,
  fallbackArguments: string | null,
): string | null {
  if (!isObjectArgumentDialect(protocol)) {
    return wireArguments === undefined ? fallbackArguments : wireArguments;
  }
  if (wireArguments !== undefined && wireArguments !== null && wireArguments.trim().length > 0) {
    if (parseStrictJsonObject(wireArguments) !== undefined) return wireArguments;
  }
  return ensureObjectDialectArguments(fallbackArguments);
}

function projectAssistantToolCalls(
  toolCalls: readonly ToolCall[],
  protocol: Protocol,
  kimiProvider: boolean,
  rewrapActive: boolean,
  declaredWireTools: ReadonlySet<string>,
  knownDeferredTools: ReadonlySet<string>,
  rewrappedCallIds: Set<string>,
  rawBridgeCalls?: ReadonlyMap<string, RawBridgeCallRecord>,
): ToolCall[] | undefined {
  let nextCalls: ToolCall[] | undefined;
  const supportsCallToolReplay =
    !kimiProvider &&
    (protocol === 'openai_responses' || protocol === 'openai' || (protocol === 'anthropic' && rewrapActive));

  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i]!;
    const hasWireFields =
      tc.wireName !== undefined || tc.wireArguments !== undefined || tc.wireRedacted !== undefined;

    if (tc.wireName === CALL_TOOL_NAME && tc.wireArguments !== undefined) {
      nextCalls ??= toolCalls.slice(0, i);
      if (supportsCallToolReplay) {
        const fallbackWrapped = JSON.stringify({
          name: tc.name,
          arguments: parseToolCallArguments(tc.arguments) ?? {},
        });
        const wrappedArguments = wireBridgeEnvelopeMatchesCanonical(tc.wireArguments, tc.name, tc.arguments)
          ? selectWireToolCallArguments(protocol, tc.wireArguments, fallbackWrapped)
          : fallbackWrapped;
        rewrappedCallIds.add(tc.id);
        nextCalls.push(stripWireToolCallFields(tc, CALL_TOOL_NAME, wrappedArguments));
      } else {
        const directArgs = isObjectArgumentDialect(protocol)
          ? ensureObjectDialectArguments(tc.arguments)
          : tc.arguments;
        nextCalls.push(stripWireToolCallFields(tc, tc.name, directArgs));
      }
      continue;
    }

    if (hasWireFields) {
      const targetName = tc.wireName ?? tc.name;
      const targetArgs = wireDirectArgumentsMatchCanonical(tc.wireArguments, tc.arguments)
        ? selectWireToolCallArguments(protocol, tc.wireArguments, tc.arguments)
        : isObjectArgumentDialect(protocol)
          ? ensureObjectDialectArguments(tc.arguments)
          : tc.arguments;
      nextCalls ??= toolCalls.slice(0, i);
      nextCalls.push(stripWireToolCallFields(tc, targetName, targetArgs));
      continue;
    }

    if (
      !rewrapActive ||
      declaredWireTools.has(tc.name) ||
      (!knownDeferredTools.has(tc.name) && !isDynamicBridgeToolName(tc.name))
    ) {
      if (nextCalls !== undefined) nextCalls.push(tc);
      continue;
    }
    const parsedArgs = parseToolCallArguments(tc.arguments);
    if (parsedArgs === undefined) {
      if (nextCalls !== undefined) nextCalls.push(tc);
      continue;
    }
    const rawRecord = rawBridgeCalls?.get(tc.id);
    const wrappedArguments =
      rawRecord !== undefined &&
      rawRecord.name === tc.name &&
      rawRecord.canonicalArguments === tc.arguments
        ? rawRecord.rawArguments
        : JSON.stringify({ name: tc.name, arguments: parsedArgs });
    nextCalls ??= toolCalls.slice(0, i);
    rewrappedCallIds.add(tc.id);
    nextCalls.push({
      ...tc,
      name: CALL_TOOL_NAME,
      arguments: wrappedArguments,
    });
  }
  return nextCalls;
}

export function projectDynamicToolSchemas(
  messages: readonly Message[],
  protocol: Protocol,
  kimiProvider: boolean,
  tools?: readonly Tool[],
  rawBridgeCalls?: ReadonlyMap<string, RawBridgeCallRecord>,
  historicallyLoadedDynamicTools?: ReadonlySet<string>,
): readonly Message[] {
  const schemaProjectionEnabled =
    !kimiProvider && (protocol === 'openai' || protocol === 'openai_responses' || protocol === 'anthropic');
  const declaredWireTools = new Set<string>();
  const knownDeferredTools = new Set<string>();
  if (schemaProjectionEnabled && tools !== undefined) {
    for (const tool of tools) {
      if (tool.deferred === true) knownDeferredTools.add(tool.name);
      else declaredWireTools.add(tool.name);
    }
  }
  const rewrapActive = schemaProjectionEnabled && declaredWireTools.has(CALL_TOOL_NAME);
  if (rewrapActive) {
    for (const message of messages) {
      if (message.tools === undefined) continue;
      for (const tool of message.tools) knownDeferredTools.add(tool.name);
    }
    if (historicallyLoadedDynamicTools !== undefined) {
      for (const name of historicallyLoadedDynamicTools) {
        knownDeferredTools.add(name);
      }
    }
  }
  const rewrappedCallIds = new Set<string>();
  let result: Message[] | undefined;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    let next = message;
    if (schemaProjectionEnabled && next.tools !== undefined && next.tools.length > 0) {
      const { tools: messageTools, ...rest } = next;
      next = {
        ...rest,
        role: protocol === 'anthropic' ? 'user' as const : 'system' as const,
        content: [
          ...next.content,
          {
            type: 'text' as const,
            text: `<dynamic_tool_schemas>${JSON.stringify(messageTools)}</dynamic_tool_schemas>`,
          },
        ],
      };
    }
    if (next.role === 'assistant' && next.toolCalls.length > 0) {
      const projectedCalls = projectAssistantToolCalls(
        next.toolCalls,
        protocol,
        kimiProvider,
        rewrapActive,
        declaredWireTools,
        knownDeferredTools,
        rewrappedCallIds,
        rawBridgeCalls,
      );
      if (projectedCalls !== undefined) {
        next = { ...next, toolCalls: projectedCalls };
      }
    } else if (
      next.role === 'tool' &&
      next.name !== undefined &&
      next.name !== CALL_TOOL_NAME &&
      next.toolCallId !== undefined &&
      rewrappedCallIds.has(next.toolCallId)
    ) {
      next = { ...next, name: CALL_TOOL_NAME };
    }
    if (next !== message) {
      result ??= messages.slice(0, i);
      result.push(next);
    } else if (result !== undefined) {
      result.push(message);
    }
  }
  return result ?? messages;
}
