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

function isDynamicBridgeToolName(name: string): boolean {
  return (
    isPluginToolName(name) ||
    isMcpToolName(name) ||
    isBrowserOperationToolName(name) ||
    isRemoteBrowserToolName(name)
  );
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

function rewrapAssistantToolCalls(
  toolCalls: readonly ToolCall[],
  declaredWireTools: ReadonlySet<string>,
  knownDeferredTools: ReadonlySet<string>,
  rewrappedCallIds: Set<string>,
  rawBridgeCalls?: ReadonlyMap<string, RawBridgeCallRecord>,
): ToolCall[] | undefined {
  let nextCalls: ToolCall[] | undefined;
  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i]!;
    if (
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
  if (kimiProvider || (protocol !== 'openai' && protocol !== 'openai_responses' && protocol !== 'anthropic')) {
    return messages;
  }
  const declaredWireTools = new Set<string>();
  const knownDeferredTools = new Set<string>();
  if (tools !== undefined) {
    for (const tool of tools) {
      if (tool.deferred === true) knownDeferredTools.add(tool.name);
      else declaredWireTools.add(tool.name);
    }
  }
  const rewrapActive = declaredWireTools.has(CALL_TOOL_NAME);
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
    if (next.tools !== undefined && next.tools.length > 0) {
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
    if (rewrapActive && next.role === 'assistant' && next.toolCalls.length > 0) {
      const rewrapped = rewrapAssistantToolCalls(
        next.toolCalls,
        declaredWireTools,
        knownDeferredTools,
        rewrappedCallIds,
        rawBridgeCalls,
      );
      if (rewrapped !== undefined) {
        next = { ...next, toolCalls: rewrapped };
      }
    } else if (
      rewrapActive &&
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
