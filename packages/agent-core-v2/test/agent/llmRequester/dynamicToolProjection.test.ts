import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { generate } from '#/kosong/contract/generate';
import type { Message } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { projectDynamicToolSchemas } from '#/agent/llmRequester/dynamicToolProjection';

const schema: Message = {
  role: 'system', content: [], toolCalls: [],
  tools: [{ name: 'mcp__srv__read', description: 'Read a record.', parameters: { type: 'object' } }],
};
const user: Message = { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] };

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

  it.each(['openai', 'openai_responses', 'anthropic'] as const)('rewraps loaded and deferred dynamic assistant tool calls into CallTool for %s while preserving extras', (protocol) => {
    const assistant: Message = {
      role: 'assistant',
      content: [],
      toolCalls: [
        {
          type: 'function',
          id: 'tc-plugin',
          name: deferredPluginTool.name,
          arguments: '{"keyword":"rust"}',
          extras: { anthropic_tool_signature: 'sig-plugin', thought_signature_b64: 'thought-1' },
        },
        {
          type: 'function',
          id: 'tc-mcp-empty',
          name: 'mcp__srv__read',
          arguments: null,
        },
        {
          type: 'function',
          id: 'tc-resident',
          name: 'Read',
          arguments: '{"path":"a.ts"}',
        },
        {
          type: 'function',
          id: 'tc-bare-error',
          name: 'bilibili_discover',
          arguments: '{"keyword":"rust"}',
        },
      ],
    };

    const projected = projectDynamicToolSchemas(
      [user, schema, assistant],
      protocol,
      false,
      [readTool, callTool, deferredPluginTool],
    );

    expect(projected[2]?.toolCalls).toEqual([
      {
        type: 'function',
        id: 'tc-plugin',
        name: 'CallTool',
        arguments: JSON.stringify({ name: deferredPluginTool.name, arguments: { keyword: 'rust' } }),
        extras: { anthropic_tool_signature: 'sig-plugin', thought_signature_b64: 'thought-1' },
      },
      {
        type: 'function',
        id: 'tc-mcp-empty',
        name: 'CallTool',
        arguments: JSON.stringify({ name: 'mcp__srv__read', arguments: {} }),
      },
      assistant.toolCalls[2],
      assistant.toolCalls[3],
    ]);
    expect(Object.keys(projected[2]!.toolCalls[0]!.extras!)).toEqual([
      'anthropic_tool_signature',
      'thought_signature_b64',
    ]);
  });

  it('rewraps historically disabled dynamic tools without wrapping bare mistakes or malformed arguments', () => {
    const assistant: Message = {
      role: 'assistant',
      content: [],
      toolCalls: [
        { type: 'function', id: 'tc-old', name: 'plugin__old__run', arguments: '{"step":1}' },
        { type: 'function', id: 'tc-bad-json', name: 'plugin__old__run', arguments: '{not-json' },
        { type: 'function', id: 'tc-array', name: 'plugin__old__run', arguments: '[1,2]' },
        { type: 'function', id: 'tc-bare', name: 'bilibili_discover', arguments: '{"q":"x"}' },
      ],
    };

    const projected = projectDynamicToolSchemas(
      [assistant],
      'anthropic',
      false,
      [readTool, callTool],
      new Set(['plugin__old__run']),
    );

    expect(projected[0]?.toolCalls).toEqual([
      {
        type: 'function',
        id: 'tc-old',
        name: 'CallTool',
        arguments: JSON.stringify({ name: 'plugin__old__run', arguments: { step: 1 } }),
      },
      assistant.toolCalls[1],
      assistant.toolCalls[2],
      assistant.toolCalls[3],
    ]);
  });

  it('does not rewrap for Kimi, google-genai, or when CallTool is absent from top-level tools', () => {
    const assistant: Message = {
      role: 'assistant',
      content: [],
      toolCalls: [{ type: 'function', id: 'tc-1', name: deferredPluginTool.name, arguments: '{"k":"v"}' }],
    };

    expect(projectDynamicToolSchemas([assistant], 'openai', true, [readTool, callTool, deferredPluginTool])).toEqual([assistant]);
    expect(projectDynamicToolSchemas([assistant], 'google-genai', false, [readTool, callTool, deferredPluginTool])).toEqual([assistant]);
    expect(projectDynamicToolSchemas([assistant], 'anthropic', false, [readTool, deferredPluginTool])).toEqual([assistant]);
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
