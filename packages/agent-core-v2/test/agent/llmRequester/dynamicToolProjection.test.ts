import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { generate } from '#/kosong/contract/generate';
import type { Message } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import {
  projectDynamicToolSchemas,
  type RawBridgeCallRecord,
} from '#/agent/llmRequester/dynamicToolProjection';

const schema: Message = {
  role: 'system', content: [], toolCalls: [],
  tools: [{ name: 'mcp__srv__read', description: 'Read a record.', parameters: { type: 'object' } }],
};
const user: Message = { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] };

const bridgeTools: readonly Tool[] = [
  { name: 'Read', description: 'Read a file.', parameters: { type: 'object' } },
  { name: 'SelectTools', description: 'Load tools.', parameters: { type: 'object' } },
  { name: 'CallTool', description: 'Run a loaded tool.', parameters: { type: 'object' } },
  { name: 'browser__ego_run', description: 'Run host browser script.', parameters: { type: 'object' } },
  { name: 'plugin__records__discover', description: 'Discover records.', parameters: { type: 'object' }, deferred: true },
  { name: 'mcp__srv__read', description: 'Read a record.', parameters: { type: 'object' }, deferred: true },
  { name: 'browser__agent_browser_snapshot', description: 'Snapshot.', parameters: { type: 'object' }, deferred: true },
  { name: 'custom_deferred_tool', description: 'Deferred tool.', parameters: { type: 'object' }, deferred: true },
];
const callTool: Tool = { name: 'CallTool', description: 'Run loaded tool.', parameters: { type: 'object' } };
const readTool: Tool = { name: 'Read', description: 'Read file.', parameters: { type: 'object' } };
const deferredPluginTool: Tool = {
  name: 'plugin__kiki_bilibili__bilibili_discover',
  description: 'Discover videos.',
  parameters: { type: 'object' },
  deferred: true,
};

describe('projectDynamicToolSchemas', () => {
  it.each(['openai', 'openai_responses', 'anthropic'] as const)('%s renders each loaded schema as one stable chronological message', (protocol) => {
    const history = [user, schema, user];
    const first = projectDynamicToolSchemas(history, protocol, false);
    const second = projectDynamicToolSchemas(history, protocol, false);
    expect(first).toEqual(second);
    expect(first[0]).toBe(user);
    expect(first[2]).toBe(user);
    expect(first[1]).toEqual({
      role: protocol === 'anthropic' ? 'user' : 'system', toolCalls: [],
      content: [{ type: 'text', text: '<dynamic_tool_schemas>[{"name":"mcp__srv__read","description":"Read a record.","parameters":{"type":"object"}}]</dynamic_tool_schemas>' }],
    });
    expect(schema.tools).toHaveLength(1);
  });

  it('keeps the native message tools field for Kimi', () => {
    expect(projectDynamicToolSchemas([schema], 'openai', true)).toEqual([schema]);
  });

  it('projects a deferred browser schema for the selecting protocols and leaves google-genai unchanged', () => {
    const browser: Message = {
      role: 'system', content: [], toolCalls: [],
      tools: [{ name: 'browser__agent_browser_snapshot', description: 'Snapshot.', parameters: { type: 'object' } }],
    };
    expect(projectDynamicToolSchemas([browser], 'openai', false)[0]?.content).toEqual([
      { type: 'text', text: '<dynamic_tool_schemas>[{"name":"browser__agent_browser_snapshot","description":"Snapshot.","parameters":{"type":"object"}}]</dynamic_tool_schemas>' },
    ]);
    expect(projectDynamicToolSchemas([browser], 'openai_responses', false)[0]?.content?.[0]).toMatchObject({ type: 'text' });
    expect(projectDynamicToolSchemas([browser], 'anthropic', false)[0]?.role).toBe('user');
    expect(projectDynamicToolSchemas([browser], 'google-genai', false)).toEqual([browser]);
  });

  it.each(['anthropic', 'openai', 'openai_responses'] as const)('%s re-wraps deferred and unloaded bridge calls into CallTool while preserving id and extras', (protocol) => {
    const historySchema: Message = {
      role: 'system',
      content: [],
      toolCalls: [],
      tools: [
        { name: 'plugin__records__discover', description: 'Discover records.', parameters: { type: 'object' } },
        { name: 'history_only_deferred', description: 'Previously loaded tool.', parameters: { type: 'object' } },
      ],
    };
    const assistant: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'calling bridge tools' }],
      toolCalls: [
        {
          type: 'function',
          id: 'tc-plugin',
          name: 'plugin__records__discover',
          arguments: '{"query":"alpha"}',
          extras: { anthropic_tool_signature: 'sig-plugin-1', thought_signature_b64: 'thought-1' },
        },
        {
          type: 'function',
          id: 'tc-mcp-null',
          name: 'mcp__srv__read',
          arguments: null,
        },
        {
          type: 'function',
          id: 'tc-browser-empty',
          name: 'browser__agent_browser_snapshot',
          arguments: '   ',
        },
        {
          type: 'function',
          id: 'tc-remote-browser',
          name: 'browser__remote_edge__click',
          arguments: '{"x":10}',
        },
        {
          type: 'function',
          id: 'tc-unloaded-plugin',
          name: 'plugin__retired__lookup',
          arguments: '{"id":7}',
        },
        {
          type: 'function',
          id: 'tc-unloaded-mcp',
          name: 'mcp__retired__fetch',
          arguments: '{"path":"/items"}',
        },
        {
          type: 'function',
          id: 'tc-custom-deferred',
          name: 'custom_deferred_tool',
          arguments: '{"flag":true}',
        },
        {
          type: 'function',
          id: 'tc-history-only',
          name: 'history_only_deferred',
          arguments: '{"step":2}',
        },
      ],
    };
    const projected = projectDynamicToolSchemas([user, historySchema, assistant], protocol, false, bridgeTools);
    expect(projected[0]).toBe(user);
    expect(projected[2]?.toolCalls).toEqual([
      {
        type: 'function',
        id: 'tc-plugin',
        name: 'CallTool',
        arguments: '{"name":"plugin__records__discover","arguments":{"query":"alpha"}}',
        extras: { anthropic_tool_signature: 'sig-plugin-1', thought_signature_b64: 'thought-1' },
      },
      {
        type: 'function',
        id: 'tc-mcp-null',
        name: 'CallTool',
        arguments: '{"name":"mcp__srv__read","arguments":{}}',
      },
      {
        type: 'function',
        id: 'tc-browser-empty',
        name: 'CallTool',
        arguments: '{"name":"browser__agent_browser_snapshot","arguments":{}}',
      },
      {
        type: 'function',
        id: 'tc-remote-browser',
        name: 'CallTool',
        arguments: '{"name":"browser__remote_edge__click","arguments":{"x":10}}',
      },
      {
        type: 'function',
        id: 'tc-unloaded-plugin',
        name: 'CallTool',
        arguments: '{"name":"plugin__retired__lookup","arguments":{"id":7}}',
      },
      {
        type: 'function',
        id: 'tc-unloaded-mcp',
        name: 'CallTool',
        arguments: '{"name":"mcp__retired__fetch","arguments":{"path":"/items"}}',
      },
      {
        type: 'function',
        id: 'tc-custom-deferred',
        name: 'CallTool',
        arguments: '{"name":"custom_deferred_tool","arguments":{"flag":true}}',
      },
      {
        type: 'function',
        id: 'tc-history-only',
        name: 'CallTool',
        arguments: '{"name":"history_only_deferred","arguments":{"step":2}}',
      },
    ]);
    expect(assistant.toolCalls[0]?.name).toBe('plugin__records__discover');
    expect(assistant.toolCalls[0]?.arguments).toBe('{"query":"alpha"}');
  });

  it('leaves declared tools, disabled ordinary tools, hallucinated bare names, and malformed/non-object arguments untouched', () => {
    const untouchedAssistant: Message = {
      role: 'assistant',
      content: [],
      toolCalls: [
        { type: 'function', id: 'tc-read', name: 'Read', arguments: '{"path":"a.ts"}' },
        { type: 'function', id: 'tc-call', name: 'CallTool', arguments: '{"name":"mcp__srv__read","arguments":{}}' },
        { type: 'function', id: 'tc-select', name: 'SelectTools', arguments: '{"names":["mcp__srv__read"]}' },
        { type: 'function', id: 'tc-ego', name: 'browser__ego_run', arguments: '{"code":"1"}' },
        { type: 'function', id: 'tc-write', name: 'Write', arguments: '{"path":"a.ts","content":"x"}' },
        { type: 'function', id: 'tc-hallucinated', name: 'records_discover', arguments: '{"query":"x"}' },
        { type: 'function', id: 'tc-bad-json', name: 'plugin__records__discover', arguments: '{broken' },
        { type: 'function', id: 'tc-null-json', name: 'plugin__records__discover', arguments: 'null' },
        { type: 'function', id: 'tc-array-json', name: 'plugin__records__discover', arguments: '[1,2]' },
        { type: 'function', id: 'tc-string-json', name: 'plugin__records__discover', arguments: '"raw"' },
        { type: 'function', id: 'tc-number-json', name: 'plugin__records__discover', arguments: '42' },
      ],
    };
    const history = [user, untouchedAssistant];
    const projected = projectDynamicToolSchemas(history, 'anthropic', false, bridgeTools);
    expect(projected).toBe(history);
    expect(projected[0]).toBe(user);
    expect(projected[1]).toBe(untouchedAssistant);
  });

  it('skips re-wrapping for Kimi, google-genai, missing CallTool, or deferred CallTool', () => {
    const assistant: Message = {
      role: 'assistant',
      content: [],
      toolCalls: [{ type: 'function', id: 'tc-1', name: 'plugin__records__discover', arguments: '{"q":"1"}' }],
    };
    const history = [user, assistant];
    expect(projectDynamicToolSchemas(history, 'openai', true, bridgeTools)).toBe(history);
    expect(projectDynamicToolSchemas(history, 'google-genai', false, bridgeTools)).toBe(history);
    expect(projectDynamicToolSchemas(history, 'anthropic', false)).toBe(history);
    expect(projectDynamicToolSchemas(history, 'anthropic', false, bridgeTools.filter((tool) => tool.name !== 'CallTool'))).toBe(history);
    const deferredCallTool: readonly Tool[] = bridgeTools.map((tool) =>
      tool.name === 'CallTool' ? { ...tool, deferred: true } : tool,
    );
    expect(projectDynamicToolSchemas(history, 'anthropic', false, deferredCallTool)).toBe(history);
  });

  it('aligns tool result message.name only for rewrapped call IDs and preserves untouched message references', () => {
    const assistant: Message = {
      role: 'assistant',
      content: [],
      toolCalls: [
        { type: 'function', id: 'tc-wrapped', name: 'plugin__records__discover', arguments: '{"q":"1"}' },
        { type: 'function', id: 'tc-declared', name: 'Read', arguments: '{"path":"a.ts"}' },
        { type: 'function', id: 'tc-malformed', name: 'plugin__records__discover', arguments: '{bad' },
      ],
    };
    const wrappedWithName: Message = {
      role: 'tool',
      name: 'plugin__records__discover',
      toolCallId: 'tc-wrapped',
      content: [{ type: 'text', text: 'ok' }],
      toolCalls: [],
    };
    const wrappedWithoutName: Message = {
      role: 'tool',
      toolCallId: 'tc-wrapped',
      content: [{ type: 'text', text: 'ok-no-name' }],
      toolCalls: [],
    };
    const declaredWithName: Message = {
      role: 'tool',
      name: 'Read',
      toolCallId: 'tc-declared',
      content: [{ type: 'text', text: 'file' }],
      toolCalls: [],
    };
    const malformedWithName: Message = {
      role: 'tool',
      name: 'plugin__records__discover',
      toolCallId: 'tc-malformed',
      content: [{ type: 'text', text: 'err' }],
      toolCalls: [],
    };
    const projected = projectDynamicToolSchemas(
      [user, assistant, wrappedWithName, wrappedWithoutName, declaredWithName, malformedWithName],
      'openai',
      false,
      bridgeTools,
    );
    expect(projected[0]).toBe(user);
    expect(projected[1]?.toolCalls[0]).toMatchObject({ id: 'tc-wrapped', name: 'CallTool' });
    expect(projected[1]?.toolCalls[1]).toBe(assistant.toolCalls[1]);
    expect(projected[1]?.toolCalls[2]).toBe(assistant.toolCalls[2]);
    expect(projected[2]).toEqual({ ...wrappedWithName, name: 'CallTool' });
    expect(projected[3]).toBe(wrappedWithoutName);
    expect(projected[4]).toBe(declaredWithName);
    expect(projected[5]).toBe(malformedWithName);
  });

  it('reuses rawBridgeCalls verbatim only when name and canonicalArguments match, and falls back after PreToolUse argument rewrite', () => {
    const rawReversed = '{"arguments":{"id":"item-1"},"name":"plugin__records__discover"}';
    const rawPretty = '{\n  "arguments": { "a": 1 },\n  "name": "mcp__srv__read"\n}';
    const rawBridgeCalls = new Map<string, RawBridgeCallRecord>([
      [
        'tc-reversed',
        {
          name: 'plugin__records__discover',
          canonicalArguments: '{"id":"item-1"}',
          rawArguments: rawReversed,
        },
      ],
      [
        'tc-pretty',
        {
          name: 'mcp__srv__read',
          canonicalArguments: '{"a":1}',
          rawArguments: rawPretty,
        },
      ],
      [
        'tc-rewritten',
        {
          name: 'plugin__records__discover',
          canonicalArguments: '{"query":"original"}',
          rawArguments: '{"arguments":{"query":"original"},"name":"plugin__records__discover"}',
        },
      ],
      [
        'tc-name-mismatch',
        {
          name: 'mcp__srv__read',
          canonicalArguments: '{"q":"real"}',
          rawArguments: '{"name":"mcp__srv__read","arguments":{"q":"real"}}',
        },
      ],
    ]);
    const assistant: Message = {
      role: 'assistant',
      content: [],
      toolCalls: [
        {
          type: 'function',
          id: 'tc-reversed',
          name: 'plugin__records__discover',
          arguments: '{"id":"item-1"}',
          extras: { anthropic_tool_signature: 'sig-keep' },
        },
        {
          type: 'function',
          id: 'tc-pretty',
          name: 'mcp__srv__read',
          arguments: '{"a":1}',
        },
        {
          type: 'function',
          id: 'tc-rewritten',
          name: 'plugin__records__discover',
          arguments: '{"query":"approved"}',
        },
        {
          type: 'function',
          id: 'tc-name-mismatch',
          name: 'plugin__records__discover',
          arguments: '{"q":"real"}',
        },
        {
          type: 'function',
          id: 'tc-absent',
          name: 'plugin__records__discover',
          arguments: '{"q":"legacy"}',
        },
      ],
    };
    const projected = projectDynamicToolSchemas([assistant], 'anthropic', false, bridgeTools, rawBridgeCalls);
    expect(projected[0]?.toolCalls).toEqual([
      {
        type: 'function',
        id: 'tc-reversed',
        name: 'CallTool',
        arguments: rawReversed,
        extras: { anthropic_tool_signature: 'sig-keep' },
      },
      {
        type: 'function',
        id: 'tc-pretty',
        name: 'CallTool',
        arguments: rawPretty,
      },
      {
        type: 'function',
        id: 'tc-rewritten',
        name: 'CallTool',
        arguments: '{"name":"plugin__records__discover","arguments":{"query":"approved"}}',
      },
      {
        type: 'function',
        id: 'tc-name-mismatch',
        name: 'CallTool',
        arguments: '{"name":"plugin__records__discover","arguments":{"q":"real"}}',
      },
      {
        type: 'function',
        id: 'tc-absent',
        name: 'CallTool',
        arguments: '{"name":"plugin__records__discover","arguments":{"q":"legacy"}}',
      },
    ]);
    expect('extras' in (projected[0]?.toolCalls[1] ?? {})).toBe(false);
    expect(projectDynamicToolSchemas([assistant], 'openai', true, bridgeTools, rawBridgeCalls)).toBeInstanceOf(Array);
    expect(projectDynamicToolSchemas([assistant], 'openai', true, bridgeTools, rawBridgeCalls)[0]).toBe(assistant);
  });

  it('rewraps historically disabled dynamic tools without wrapping bare mistakes or malformed arguments', () => {
    const assistant: Message = {
      role: 'assistant',
      content: [],
      toolCalls: [
        { type: 'function', id: 'tc-old', name: 'custom_old_run', arguments: '{"step":1}' },
        { type: 'function', id: 'tc-bad-json', name: 'custom_old_run', arguments: '{not-json' },
        { type: 'function', id: 'tc-array', name: 'custom_old_run', arguments: '[1,2]' },
        { type: 'function', id: 'tc-bare', name: 'bilibili_discover', arguments: '{"q":"x"}' },
      ],
    };

    const projected = projectDynamicToolSchemas(
      [assistant],
      'anthropic',
      false,
      [readTool, callTool],
      undefined,
      new Set(['custom_old_run']),
    );

    expect(projected[0]?.toolCalls).toEqual([
      {
        type: 'function',
        id: 'tc-old',
        name: 'CallTool',
        arguments: JSON.stringify({ name: 'custom_old_run', arguments: { step: 1 } }),
      },
      assistant.toolCalls[1],
      assistant.toolCalls[2],
      assistant.toolCalls[3],
    ]);
  });

  it('keeps Anthropic message threads on continue across CallTool unwrap and rewrap even when server returns reversed JSON key order', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    let callIndex = 0;
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      stream: false,
      defaultMaxTokens: 1024,
      anthropicMessageThreads: { mode: 'auto' },
      clientFactory: () => new Anthropic({
        apiKey: 'YOUR_API_KEY',
        baseURL: 'https://api.anthropic.com',
        maxRetries: 0,
        fetch: async (input, init) => {
          sentBodies.push(JSON.parse(await new Request(input, init).text()) as Record<string, unknown>);
          callIndex += 1;
          const payload = callIndex === 1
            ? {
                id: 'msg_calltool_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-6',
                stop_reason: 'tool_use',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 5 },
                content: [
                  {
                    type: 'tool_use',
                    id: 'toolu_bili_1',
                    name: 'CallTool',
                    input: {
                      arguments: { z: 2, a: 1 },
                      name: deferredPluginTool.name,
                    },
                  },
                ],
              }
            : {
                id: 'msg_calltool_2',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-6',
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 12, output_tokens: 4 },
                content: [{ type: 'text', text: 'done' }],
              };
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }),
    });

    const tools: readonly Tool[] = [readTool, callTool, deferredPluginTool];
    const baseHistory: Message[] = [
      user,
      { role: 'system', content: [], toolCalls: [], tools: [deferredPluginTool] },
    ];

    const turn1 = await generate(
      provider,
      'stable system',
      [...tools],
      [...projectDynamicToolSchemas(baseHistory, 'anthropic', false, tools)],
      undefined,
      { threadScopeKey: 'sess-calltool\0main' },
    );
    expect(sentBodies[0]?.['thread']).toEqual({ type: 'create' });

    const unwrappedCall = turn1.message.toolCalls[0]!;
    const parsedCall = JSON.parse(unwrappedCall.arguments!) as { name: string; arguments: Record<string, unknown> };
    const storedAssistant: Message = {
      ...turn1.message,
      toolCalls: [
        {
          ...unwrappedCall,
          name: parsedCall.name,
          arguments: JSON.stringify(parsedCall.arguments),
        },
      ],
    };
    const toolResult: Message = {
      role: 'tool',
      toolCallId: unwrappedCall.id,
      content: [{ type: 'text', text: 'ok' }],
      toolCalls: [],
    };
    const turn2History = [...baseHistory, storedAssistant, toolResult];

    await generate(
      provider,
      'stable system',
      [...tools],
      [...projectDynamicToolSchemas(turn2History, 'anthropic', false, tools)],
      undefined,
      { threadScopeKey: 'sess-calltool\0main' },
    );
    expect(sentBodies[1]?.['thread']).toEqual({
      type: 'continue',
      previous_message_id: 'msg_calltool_1',
    });
  });
});
