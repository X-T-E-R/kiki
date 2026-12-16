import { ChatProviderError } from './errors';
import { isToolCall, isToolCallPart, mergeInPlace, type StreamedMessagePart, type ToolCall } from './message';

export const MAX_TOOL_CALL_ARGUMENTS_BYTES = 16 * 1024 * 1024;

function claimUniqueToolCallId(rawId: string, seenIds: Set<string>): string {
  if (!seenIds.has(rawId)) {
    seenIds.add(rawId);
    return rawId;
  }
  let suffix = 2;
  let candidate = `${rawId}__${suffix}`;
  while (seenIds.has(candidate)) {
    suffix += 1;
    candidate = `${rawId}__${suffix}`;
  }
  seenIds.add(candidate);
  return candidate;
}

function assertArgumentBudget(
  addedBytes: number,
  key: number | string | symbol,
  perCallBytes: Map<number | string | symbol, number>,
  totalBytes: number,
  maxBytes: number,
): number {
  const nextCallBytes = (perCallBytes.get(key) ?? 0) + addedBytes;
  const nextTotalBytes = totalBytes + addedBytes;
  if (nextCallBytes > maxBytes || nextTotalBytes > maxBytes) {
    throw new ChatProviderError(
      `Streamed tool-call arguments exceeded ${maxBytes} byte limit.`,
      undefined,
      { details: { retry: false } },
    );
  }
  perCallBytes.set(key, nextCallBytes);
  return nextTotalBytes;
}

export async function* toolCallIngress(
  stream: AsyncIterable<StreamedMessagePart>,
  scrub: ((call: ToolCall) => ToolCall) | undefined,
  maxArgumentsBytes = MAX_TOOL_CALL_ARGUMENTS_BYTES,
  toolCallOrder?: Map<string, number>,
): AsyncIterable<StreamedMessagePart> {
  const seenIds = new Set<string>();
  const perCallBytes = new Map<number | string | symbol, number>();
  let totalArgBytes = 0;
  let activeKey: number | string | symbol = Symbol('tool-call');
  let nextToolCallOrdinal = 0;
  const calls: Array<{ readonly call: ToolCall; readonly ordinal: number }> = [];
  const bufferedIndexes = new Map<number | string, ToolCall>();
  let latestBuffered: ToolCall | undefined;

  for await (const part of stream) {
    if (isToolCall(part)) {
      const ordinal = nextToolCallOrdinal;
      nextToolCallOrdinal += 1;
      const normalizedId = claimUniqueToolCallId(part.id, seenIds);
      const normalizedPart: ToolCall = normalizedId === part.id ? part : { ...part, id: normalizedId };
      activeKey = normalizedPart._streamIndex ?? Symbol('tool-call');
      if (normalizedPart.arguments !== null && normalizedPart.arguments.length > 0) {
        totalArgBytes = assertArgumentBudget(
          Buffer.byteLength(normalizedPart.arguments, 'utf8'),
          activeKey,
          perCallBytes,
          totalArgBytes,
          maxArgumentsBytes,
        );
      }
      if (scrub === undefined || (normalizedPart.name !== 'AgentRun' && normalizedPart.name !== 'CallTool')) {
        latestBuffered = undefined;
        toolCallOrder?.set(normalizedPart.id, ordinal);
        yield normalizedPart;
        continue;
      }
      const call = { ...normalizedPart };
      latestBuffered = call;
      calls.push({ call, ordinal });
      if (call._streamIndex !== undefined) bufferedIndexes.set(call._streamIndex, call);
    } else if (isToolCallPart(part)) {
      const key = part.index ?? activeKey;
      if (part.argumentsPart !== null && part.argumentsPart.length > 0) {
        totalArgBytes = assertArgumentBudget(
          Buffer.byteLength(part.argumentsPart, 'utf8'),
          key,
          perCallBytes,
          totalArgBytes,
          maxArgumentsBytes,
        );
      }
      if (scrub !== undefined) {
        const call = part.index === undefined ? latestBuffered : bufferedIndexes.get(part.index);
        if (call !== undefined) {
          mergeInPlace(call, part);
          continue;
        }
      }
      yield part;
    } else {
      yield part;
    }
  }
  if (scrub !== undefined) {
    for (const entry of calls) {
      const scrubbed = scrub(entry.call);
      toolCallOrder?.set(scrubbed.id, entry.ordinal);
      yield scrubbed;
    }
  }
}
