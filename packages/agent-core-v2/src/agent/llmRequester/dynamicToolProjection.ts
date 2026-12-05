import type { Message, ToolCall } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import type { Protocol } from '#/kosong/protocol/protocol';
import { CALL_TOOL_NAME } from '#/agent/toolSelect/toolSelect';

export function projectDynamicToolSchemas(
  messages: readonly Message[],
  protocol: Protocol,
  kimiProvider: boolean,
  tools?: readonly Tool[],
  historicallyLoadedDynamicTools?: ReadonlySet<string>,
): readonly Message[] {
  if (kimiProvider || (protocol !== 'openai' && protocol !== 'openai_responses' && protocol !== 'anthropic')) {
    return messages;
  }

  let hasTopLevelCallTool = false;
  const topLevelToolNames = new Set<string>();
  const dynamicToolNames = new Set<string>();
  if (tools !== undefined) {
    for (const tool of tools) {
      if (tool.deferred === true) {
        dynamicToolNames.add(tool.name);
      } else {
        topLevelToolNames.add(tool.name);
        if (tool.name === CALL_TOOL_NAME) hasTopLevelCallTool = true;
      }
    }
  }
  if (hasTopLevelCallTool) {
    for (const message of messages) {
      if (message.tools === undefined) continue;
      for (const tool of message.tools) {
        dynamicToolNames.add(tool.name);
      }
    }
    if (historicallyLoadedDynamicTools !== undefined) {
      for (const name of historicallyLoadedDynamicTools) {
        dynamicToolNames.add(name);
      }
    }
  }

  const rewrapActive = hasTopLevelCallTool && dynamicToolNames.size > 0;
  return messages.map((message) => {
    let current = message;
    if (current.tools !== undefined && current.tools.length > 0) {
      const { tools: messageTools, ...rest } = current;
      current = {
        ...rest,
        role: protocol === 'anthropic' ? 'user' as const : 'system' as const,
        content: [
          ...current.content,
          {
            type: 'text' as const,
            text: `<dynamic_tool_schemas>${JSON.stringify(messageTools)}</dynamic_tool_schemas>`,
          },
        ],
      };
    }
    if (rewrapActive && current.role === 'assistant' && current.toolCalls.length > 0) {
      let callsChanged = false;
      const nextCalls = current.toolCalls.map((call) => {
        if (!dynamicToolNames.has(call.name) || topLevelToolNames.has(call.name)) return call;
        const wrapped = rewrapDynamicToolCall(call);
        if (wrapped !== call) callsChanged = true;
        return wrapped;
      });
      if (callsChanged) {
        current = { ...current, toolCalls: nextCalls };
      }
    }
    return current;
  });
}

function rewrapDynamicToolCall(call: ToolCall): ToolCall {
  let parsedArgs: Record<string, unknown>;
  if (call.arguments === null || call.arguments.trim() === '') {
    parsedArgs = {};
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(call.arguments);
    } catch {
      return call;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return call;
    }
    parsedArgs = parsed as Record<string, unknown>;
  }
  return {
    ...call,
    name: CALL_TOOL_NAME,
    arguments: JSON.stringify({ name: call.name, arguments: parsedArgs }),
  };
}
