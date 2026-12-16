import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { describe, expect, it } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import {
  foldAppendMessage,
  foldLoopEvent,
  type LoopRecordedEvent,
} from '#/agent/contextMemory/loopEventFold';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { project, projectStrict } from '#/agent/contextProjector/projection';
import { projectDynamicToolSchemas } from '#/agent/llmRequester/dynamicToolProjection';
import { ToolCallIdNormalizer } from '#/agent/llmRequester/toolCallIdNormalizer';
import { projectCurrentMemory } from '#/app/memory/memoryProjection';
import { isAbortError } from '#/kosong/contract/errors';
import { generate } from '#/kosong/contract/generate';
import { isToolCall, type Message, type StreamedMessagePart, type ToolCall } from '#/kosong/contract/message';
import type { ChatProvider, ProviderRequestAuth, StreamedMessage } from '#/kosong/contract/provider';
import type { ResponsesRequestTransport } from '#/kosong/contract/responsesTransport';
import type { Tool } from '#/kosong/contract/tool';
import { UNKNOWN_CAPABILITY } from '#/kosong/contract/capability';
import type { Model } from '#/kosong/model/catalog';
import { ModelRequesterImpl } from '#/kosong/model/modelRequesterImpl';
import { projectMessagesForModelTarget } from '#/kosong/model/reasoningOrigin';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { GoogleGenAIChatProvider } from '#/kosong/provider/bases/google-genai/google-genai';
import { OpenAIResponsesChatProvider } from '#/kosong/provider/bases/openai/openai-responses';
import {
  ResponsesWebSocketError,
  ResponsesWebSocketTransport,
} from '#/kosong/provider/bases/openai/responses-websocket';
import '#/kosong/provider/bases/openai/openai-responses.contrib';
import '#/kosong/provider/provider';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import { resolveAuthoredRequestIdentity } from '#/kosong/requestIdentity/requestIdentityPolicy';
import {
  codexRequestKindForPurpose,
  codexThreadSourceForPurpose,
  projectRequestIdentity,
} from '#/kosong/requestIdentity/requestIdentityProjector';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { AdhocEndpointVault } from '#/session/adhocEndpoint/adhocEndpointVault';
import {
  IRequestIdentityInstallation,
  IRequestIdentityRegistry,
  RequestIdentityRegistry,
  operationRequestIdentity,
} from '#/session/requestIdentity/requestIdentityRegistry';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { isValidLoopRecordedEvent } from '#/wire/recordValidation';

function fakeStreamedMessage(
  parts: readonly StreamedMessagePart[],
  onCommit?: (message: Message) => void,
): StreamedMessage {
  return {
    id: 'resp_test_1',
    usage: null,
    finishReason: 'tool_calls',
    rawFinishReason: 'tool_calls',
    commitMessage: onCommit,
    async *[Symbol.asyncIterator]() {
      for (const part of parts) {
        yield part;
      }
    },
  };
}

function createTestRegistry(sessionId = 'session-fidelity'): IRequestIdentityRegistry {
  let storedValue: unknown;
  const ix = new TestInstantiationService();
  ix.stub(ISessionContext, {
    sessionId,
    scope: (key?: string) => `sessions/${sessionId}/${key ?? ''}`,
  });
  ix.stub(ISessionMetadata, {
    read: async () => ({
      id: sessionId,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      archived: false,
    }),
    getAgentExecutor: async () => undefined,
  });
  ix.stub(IRequestIdentityInstallation, {
    get: async () => '00000000-0000-4000-8000-000000000001',
  });
  ix.stub(IAtomicDocumentStore, {
    get: async <T>() => structuredClone(storedValue) as T | undefined,
    set: async (_scope, _key, value) => {
      storedValue = structuredClone(value);
    },
  });
  ix.set(IRequestIdentityRegistry, new SyncDescriptor(RequestIdentityRegistry));
  return ix.get(IRequestIdentityRegistry);
}

function ssePayload(events: readonly Record<string, unknown>[]): string {
  return events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function startLocalSseServer(
  handler: (
    body: Record<string, unknown>,
    headers: Record<string, string | string[] | undefined>,
  ) => { readonly status?: number; readonly headers?: Record<string, string>; readonly events: readonly Record<string, unknown>[] },
): Promise<{ readonly baseUrl: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const reply = handler(parsed, req.headers);
      const status = reply.status ?? 200;
      if (status !== 200) {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          ...reply.headers,
        });
        res.end(JSON.stringify(reply.events[0] ?? { error: { message: `HTTP ${status}` } }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        ...reply.headers,
      });
      res.end(ssePayload(reply.events));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('wire fidelity round-trip contracts', () => {
  it('(a) preserves arrival order across mixed AgentRun + normal tools, zero-rewrites non-secret calls, redacts secrets, and clears mismatched WS baseline', async () => {
    const vault = new AdhocEndpointVault();
    const rawNoSecretArgs = '{  "prompt": "inspect",   "profile": "explore"  }';
    const rawSecretArgs = JSON.stringify({
      prompt: 'eval',
      endpoint: {
        base_url: 'https://eval.example.test/v1',
        model: 'eval-model',
        api_key: 'sk-live-secret-9999',
      },
    });
    const observedStreamedParts: string[] = [];
    const callbackToolCalls: ToolCall[] = [];
    let committedMessage: Message | undefined;

    const provider: ChatProvider = {
      name: 'fake',
      modelName: 'gpt-5',
      thinkingEffort: null,
      async generate() {
        return fakeStreamedMessage(
          [
            {
              type: 'function',
              id: 'call_agent_plain',
              name: 'AgentRun',
              arguments: rawNoSecretArgs,
            },
            {
              type: 'function',
              id: 'call_read',
              name: 'ReadFile',
              arguments: '{"path":"README.md"}',
            },
            {
              type: 'function',
              id: 'call_agent_secret',
              name: 'AgentRun',
              arguments: rawSecretArgs,
            },
          ],
          (msg) => {
            committedMessage = msg;
          },
        );
      },
    };

    const result = await generate(
      provider,
      'sys',
      [],
      [{ role: 'user', content: [{ type: 'text', text: 'go' }], toolCalls: [] }],
      {
        onMessagePart: (part) => {
          if (part.type === 'function') {
            observedStreamedParts.push(part.id);
          }
        },
        onToolCall: (call) => {
          callbackToolCalls.push(call);
        },
      },
      {
        toolCallIngress: (call) => vault.scrub('main', call),
      },
    );

    expect(observedStreamedParts).toEqual([
      'call_read',
      'call_agent_plain',
      'call_agent_secret',
    ]);
    expect(result.message.toolCalls.map((call) => call.id)).toEqual([
      'call_agent_plain',
      'call_read',
      'call_agent_secret',
    ]);
    expect(callbackToolCalls.map((call) => call.id)).toEqual([
      'call_agent_plain',
      'call_read',
      'call_agent_secret',
    ]);
    expect(committedMessage?.toolCalls.map((call) => call.id)).toEqual([
      'call_agent_plain',
      'call_read',
      'call_agent_secret',
    ]);
    expect(result.message.toolCalls[0]?.arguments).toBe(rawNoSecretArgs);
    expect(result.message.toolCalls[2]?.arguments).toContain('[REDACTED]');
    expect(result.message.toolCalls[2]?.arguments).not.toContain('sk-live-secret-9999');

    const plainCall: ToolCall = {
      type: 'function',
      id: 'call_identity_check',
      name: 'AgentRun',
      arguments: rawNoSecretArgs,
    };
    expect(vault.scrub('main', plainCall)).toBe(plainCall);

    const wsCapabilities = readFileSync(
      new URL('../kosong/provider/fixtures/responses-ws-capabilities.json', import.meta.url),
      'utf8',
    ).trim();
    const receivedFrames: Record<string, unknown>[] = [];
    const httpServer = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: httpServer, path: '/v1/responses' });
    wss.on('headers', (headers) => {
      headers.push(`X-Responses-WebSocket-Capabilities: ${wsCapabilities}`);
    });
    let wsTurn = 0;
    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const text = typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)]).toString('utf8');
        const frame = JSON.parse(text) as Record<string, unknown>;
        receivedFrames.push(frame);
        wsTurn += 1;
        if (wsTurn === 1) {
          const rawItem = {
            type: 'function_call',
            id: 'fc_secret_1',
            call_id: 'call_agent_secret',
            name: 'AgentRun',
            arguments: rawSecretArgs,
            status: 'completed',
          };
          socket.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_ws_1' } }));
          socket.send(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { ...rawItem, arguments: '' } }));
          socket.send(JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_secret_1', output_index: 0, delta: rawSecretArgs }));
          socket.send(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: rawItem }));
          socket.send(JSON.stringify({
            type: 'response.completed',
            response: { id: 'resp_ws_1', status: 'completed', output: [rawItem] },
          }));
          return;
        }
        const okMsg = {
          type: 'message',
          id: 'msg_ws_2',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'done', annotations: [] }],
        };
        socket.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_ws_2' } }));
        socket.send(JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_ws_2', output_index: 0, content_index: 0, delta: 'done' }));
        socket.send(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: okMsg }));
        socket.send(JSON.stringify({
          type: 'response.completed',
          response: { id: 'resp_ws_2', status: 'completed', output: [okMsg] },
        }));
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const wsPort = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${wsPort}/v1`;
    const transport = new ResponsesWebSocketTransport();
    try {
      const wsProvider = new OpenAIResponsesChatProvider({
        model: 'gpt-5',
        apiKey: 'test-key',
        baseUrl,
      });
      const wsOpts = {
        responsesTransport: transport,
        responsesWebSocket: { targets: [`${baseUrl}/responses`] },
      };
      const turn1 = await generate(
        wsProvider,
        'sys',
        [{ name: 'AgentRun', description: 'run', parameters: { type: 'object' } }],
        [{ role: 'user', content: [{ type: 'text', text: 'start' }], toolCalls: [] }],
        undefined,
        {
          ...wsOpts,
          toolCallIngress: (call) => vault.scrub('main', call),
        },
      );
      expect(turn1.message.toolCalls[0]?.arguments).toContain('[REDACTED]');

      await generate(
        wsProvider,
        'sys',
        [{ name: 'AgentRun', description: 'run', parameters: { type: 'object' } }],
        [
          { role: 'user', content: [{ type: 'text', text: 'start' }], toolCalls: [] },
          turn1.message,
          { role: 'tool', toolCallId: 'call_agent_secret', content: [{ type: 'text', text: 'ran' }], toolCalls: [] },
        ],
        undefined,
        wsOpts,
      );

      expect(receivedFrames).toHaveLength(2);
      expect(receivedFrames[1]?.['previous_response_id']).toBeUndefined();
      const secondWire = JSON.stringify(receivedFrames[1]);
      expect(secondWire).toContain('[REDACTED]');
      expect(secondWire).not.toContain('sk-live-secret-9999');
    } finally {
      transport.dispose();
      await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())));
    }
  });

  it('(b) replays >260 persisted CallTool envelopes across cold restore and resident transitions, never wraps direct dynamic calls, preserves raw args, and strips wire fidelity on MemoryWrite redaction', () => {
    let history: readonly ContextMessage[] = foldAppendMessage([], {
      role: 'user',
      content: [{ type: 'text', text: 'start' }],
      toolCalls: [],
    });
    const totalBridgeCalls = 265;
    for (let index = 0; index < totalBridgeCalls; index += 1) {
      const stepUuid = `step-bridge-${index}`;
      const wireArgs = `{  "name": "mcp__demo__ping",  "arguments": { "z": ${index}, "a": 1 }  }`;
      const events: LoopRecordedEvent[] = [
        { type: 'step.begin', uuid: stepUuid, step: index + 1 },
        {
          type: 'tool.call',
          stepUuid,
          toolCallId: `call_bridge_${index}`,
          name: 'mcp__demo__ping',
          args: { z: index, a: 1 },
          wireName: 'CallTool',
          wireArguments: wireArgs,
        },
        {
          type: 'tool.result',
          toolCallId: `call_bridge_${index}`,
          result: { output: `ok-${index}`, isError: false },
        },
        { type: 'step.end', uuid: stepUuid, step: index + 1, finishReason: 'tool_calls' },
      ];
      for (const event of events) {
        expect(isValidLoopRecordedEvent(event)).toBe(true);
        history = foldLoopEvent(history, event);
      }
    }

    const directRawArgs = '{  "z": 9,   "a": 1  }';
    const malformedRawArgs = '{"broken": ';
    const extraEvents: LoopRecordedEvent[] = [
      { type: 'step.begin', uuid: 'step-extra', step: 300 },
      {
        type: 'tool.call',
        stepUuid: 'step-extra',
        toolCallId: 'call_direct_dyn',
        name: 'mcp__demo__direct',
        args: { z: 9, a: 1 },
        wireName: 'mcp__demo__direct',
        wireArguments: directRawArgs,
      },
      {
        type: 'tool.call',
        stepUuid: 'step-extra',
        toolCallId: 'call_malformed',
        name: 'ReadFile',
        args: { path: 'fallback.txt' },
        wireName: 'ReadFile',
        wireArguments: malformedRawArgs,
      },
      { type: 'tool.result', toolCallId: 'call_direct_dyn', result: { output: 'direct-ok', isError: false } },
      { type: 'tool.result', toolCallId: 'call_malformed', result: { output: 'err', isError: true } },
      { type: 'step.end', uuid: 'step-extra', step: 300, finishReason: 'tool_calls' },
    ];
    for (const event of extraEvents) {
      expect(isValidLoopRecordedEvent(event)).toBe(true);
      history = foldLoopEvent(history, event);
    }

    const foldedBridgeResult = history.find((message) => message.role === 'tool' && message.toolCallId === 'call_bridge_0');
    expect(foldedBridgeResult?.isError).toBe(false);
    expect(foldedBridgeResult?.content).toEqual([{ type: 'text', text: 'ok-0' }]);

    const activeTools: readonly Tool[] = [
      { name: 'CallTool', description: 'bridge', parameters: { type: 'object' } },
      { name: 'mcp__demo__ping', description: 'now resident', parameters: { type: 'object' } },
      { name: 'mcp__demo__direct', description: 'direct dynamic', parameters: { type: 'object' } },
      { name: 'ReadFile', description: 'read', parameters: { type: 'object' } },
    ];

    const coldMessages = project(history);
    const emptyVolatileCache = new Map();
    const responsesProjected = projectDynamicToolSchemas(
      coldMessages,
      'openai_responses',
      false,
      activeTools,
      emptyVolatileCache,
    );
    const anthropicProjected = projectDynamicToolSchemas(
      coldMessages,
      'anthropic',
      false,
      activeTools,
      emptyVolatileCache,
    );

    const firstBridge = responsesProjected.find(
      (message) => message.role === 'assistant' && message.toolCalls[0]?.id === 'call_bridge_0',
    )?.toolCalls[0];
    const lastBridge = responsesProjected.find(
      (message) => message.role === 'assistant' && message.toolCalls[0]?.id === `call_bridge_${totalBridgeCalls - 1}`,
    )?.toolCalls[0];
    expect(firstBridge?.name).toBe('CallTool');
    expect(firstBridge?.arguments).toBe('{  "name": "mcp__demo__ping",  "arguments": { "z": 0, "a": 1 }  }');
    expect(firstBridge?.wireName).toBeUndefined();
    expect(firstBridge?.wireArguments).toBeUndefined();
    expect(lastBridge?.name).toBe('CallTool');
    expect(lastBridge?.arguments).toBe(`{  "name": "mcp__demo__ping",  "arguments": { "z": ${totalBridgeCalls - 1}, "a": 1 }  }`);

    const directResponses = responsesProjected.find(
      (message) => message.role === 'assistant' && message.toolCalls.some((tc) => tc.id === 'call_direct_dyn'),
    );
    expect(directResponses?.toolCalls[0]?.name).toBe('mcp__demo__direct');
    expect(directResponses?.toolCalls[0]?.arguments).toBe(directRawArgs);
    expect(directResponses?.toolCalls[1]?.name).toBe('ReadFile');
    expect(directResponses?.toolCalls[1]?.arguments).toBe('{"path":"fallback.txt"}');

    const directAnthropic = anthropicProjected.find(
      (message) => message.role === 'assistant' && message.toolCalls.some((tc) => tc.id === 'call_malformed'),
    );
    expect(directAnthropic?.toolCalls[1]?.arguments).toBe('{"path":"fallback.txt"}');

    const secretMemoryHistory: readonly ContextMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'saving' }],
        toolCalls: [
          {
            type: 'function',
            id: 'call_mem_1',
            name: 'MemoryWrite',
            arguments: JSON.stringify({ action: 'create', body: 'REVOKED_SECRET_CONTENT', title: 'Secret' }),
            wireName: 'MemoryWrite',
            wireArguments: JSON.stringify({ action: 'create', body: 'REVOKED_SECRET_CONTENT', title: 'Secret' }),
          },
        ],
        responsesNativeOutput: {
          origin: 'origin-1',
          items: [
            {
              type: 'function_call',
              call_id: 'call_mem_1',
              name: 'MemoryWrite',
              arguments: JSON.stringify({ action: 'create', body: 'REVOKED_SECRET_CONTENT', title: 'Secret' }),
            },
          ],
        },
      },
      {
        role: 'tool',
        toolCallId: 'call_mem_1',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              entry: {
                id: 'mem_revoked_1',
                revision: 'rev-1',
                status: 'active',
                body: 'REVOKED_SECRET_CONTENT',
              },
              owner_scope: { kind: 'global' },
            }),
          },
        ],
        toolCalls: [],
      },
    ];
    const memoryProjected = projectCurrentMemory(secretMemoryHistory, {
      generation: 'g1',
      scopes: [{ kind: 'global' }],
      entries: [],
    });
    const serialized = JSON.stringify(memoryProjected);
    expect(serialized).not.toContain('REVOKED_SECRET_CONTENT');
    expect(memoryProjected[0]?.toolCalls[0]?.wireName).toBeUndefined();
    expect(memoryProjected[0]?.toolCalls[0]?.wireArguments).toBeUndefined();
    expect(memoryProjected[0]?.responsesNativeOutput).toBeUndefined();
  });

  it('(c) round-trips Responses native output items with phase, summary:[], interleaved hosted search/function_call, strips across model origins, and stops non-adjacent/cross-origin thinking folds', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const nativeOutputItems = [
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc_empty_1' },
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Checking docs...', annotations: [] }],
      },
      {
        type: 'web_search_call',
        id: 'ws_1',
        status: 'completed',
        action: { type: 'search', query: 'kiki responses' },
      },
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_native_1',
        name: 'ReadFile',
        arguments: '{"path":"a.ts"}',
        status: 'completed',
      },
      {
        type: 'reasoning',
        id: 'rs_2',
        summary: [
          { type: 'summary_text', text: 'step one' },
          { type: 'summary_text', text: 'step two' },
        ],
        encrypted_content: 'enc_multi_2',
      },
      {
        type: 'message',
        id: 'msg_2',
        role: 'assistant',
        status: 'completed',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'All set.', annotations: [] }],
      },
    ];

    const sseChunks: readonly Record<string, unknown>[] = [
      { type: 'response.created', response: { id: 'resp_native_1' } },
      { type: 'response.output_item.done', output_index: 0, item: nativeOutputItems[0] },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Checking docs...' },
      { type: 'response.output_item.done', output_index: 1, item: nativeOutputItems[1] },
      { type: 'response.output_item.done', output_index: 2, item: nativeOutputItems[2] },
      { type: 'response.output_item.added', output_index: 3, item: { ...nativeOutputItems[3], arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 3, delta: '{"path":"a.ts"}' },
      { type: 'response.output_item.done', output_index: 3, item: nativeOutputItems[3] },
      { type: 'response.output_item.done', output_index: 4, item: nativeOutputItems[4] },
      { type: 'response.output_text.delta', item_id: 'msg_2', output_index: 5, content_index: 0, delta: 'All set.' },
      { type: 'response.output_item.done', output_index: 5, item: nativeOutputItems[5] },
      {
        type: 'response.completed',
        response: {
          id: 'resp_native_1',
          status: 'completed',
          output: nativeOutputItems,
          usage: { input_tokens: 10, output_tokens: 20 },
        },
      },
    ];

    let callCount = 0;
    const server = await startLocalSseServer((body) => {
      capturedBodies.push(body);
      callCount += 1;
      return {
        events: callCount === 1
          ? sseChunks
          : [
              { type: 'response.created', response: { id: 'resp_native_2' } },
              { type: 'response.output_text.delta', item_id: 'msg_3', output_index: 0, content_index: 0, delta: 'Confirmed' },
              {
                type: 'response.completed',
                response: {
                  id: 'resp_native_2',
                  status: 'completed',
                  output: [
                    {
                      type: 'message',
                      id: 'msg_3',
                      role: 'assistant',
                      status: 'completed',
                      content: [{ type: 'output_text', text: 'Confirmed', annotations: [] }],
                    },
                  ],
                },
              },
            ],
      };
    });

    try {
      const provider = new OpenAIResponsesChatProvider({
        model: 'gpt-5',
        apiKey: 'test-key',
        baseUrl: server.baseUrl,
      });

      const first = await generate(
        provider,
        'sys',
        [{ name: 'ReadFile', description: 'read', parameters: { type: 'object' } }],
        [{ role: 'user', content: [{ type: 'text', text: 'start' }], toolCalls: [] }],
      );

      expect(first.message.responsesNativeOutput).toBeDefined();
      expect(first.message.responsesNativeOutput?.items).toHaveLength(6);

      let history: readonly ContextMessage[] = foldAppendMessage([], {
        role: 'user',
        content: [{ type: 'text', text: 'start' }],
        toolCalls: [],
      });
      const persistEvents: LoopRecordedEvent[] = [
        { type: 'step.begin', uuid: 'step-native-1', step: 1 },
        ...first.message.content.map((part): LoopRecordedEvent => ({
          type: 'content.part',
          stepUuid: 'step-native-1',
          part,
        })),
        {
          type: 'tool.call',
          stepUuid: 'step-native-1',
          toolCallId: 'call_native_1',
          name: 'ReadFile',
          args: { path: 'a.ts' },
          wireName: 'ReadFile',
          wireArguments: '{"path":"a.ts"}',
        },
        {
          type: 'tool.result',
          toolCallId: 'call_native_1',
          result: { output: 'file-contents', isError: false },
        },
        {
          type: 'step.end',
          uuid: 'step-native-1',
          step: 1,
          finishReason: 'tool_calls',
          responsesHostedSearch: first.message.responsesHostedSearch,
          responsesNativeOutput: first.message.responsesNativeOutput,
        },
      ];
      for (const event of persistEvents) {
        expect(isValidLoopRecordedEvent(event)).toBe(true);
        history = foldLoopEvent(history, event);
      }

      const foldedNativeToolResult = history.find((m) => m.role === 'tool' && m.toolCallId === 'call_native_1');
      expect(foldedNativeToolResult?.isError).toBe(false);
      expect(foldedNativeToolResult?.content).toEqual([{ type: 'text', text: 'file-contents' }]);

      const wireHistory = project(history);
      expect(wireHistory[1]?.responsesNativeOutput).toEqual(first.message.responsesNativeOutput);

      await generate(
        provider,
        'sys',
        [{ name: 'ReadFile', description: 'read', parameters: { type: 'object' } }],
        wireHistory,
      );

      const secondInput = capturedBodies[1]?.['input'] as readonly Record<string, unknown>[];
      expect(secondInput).toBeDefined();
      const firstAssistantIndex = secondInput.findIndex((item) => item['type'] === 'reasoning');
      expect(firstAssistantIndex).toBeGreaterThan(0);
      const replayedItems = secondInput.slice(firstAssistantIndex, firstAssistantIndex + 6);
      expect(replayedItems.map((item) => item['type'])).toEqual([
        'reasoning',
        'message',
        'web_search_call',
        'function_call',
        'reasoning',
        'message',
      ]);
      expect(replayedItems[0]?.['summary']).toEqual([]);
      expect(replayedItems[0]?.['encrypted_content']).toBe('enc_empty_1');
      expect(replayedItems[1]?.['phase']).toBe('commentary');
      expect(replayedItems[4]?.['summary']).toEqual([
        { type: 'summary_text', text: 'step one' },
        { type: 'summary_text', text: 'step two' },
      ]);
      expect(replayedItems[5]?.['phase']).toBe('final_answer');

      const crossOriginProjected = projectMessagesForModelTarget(wireHistory, {
        name: 'claude-4',
        providerName: 'anthropic',
        protocol: 'anthropic',
      });
      expect(crossOriginProjected[1]?.responsesNativeOutput).toBeUndefined();
    } finally {
      await server.close();
    }

    let thinkHistory: readonly ContextMessage[] = [];
    const thinkEvents: LoopRecordedEvent[] = [
      { type: 'step.begin', uuid: 'step-think', step: 1 },
      { type: 'content.part', stepUuid: 'step-think', part: { type: 'think', think: 'first', reasoningOrigin: 'origin-a' } },
      { type: 'content.part', stepUuid: 'step-think', part: { type: 'text', text: 'middle' } },
      { type: 'content.part', stepUuid: 'step-think', part: { type: 'think', think: 'second', reasoningOrigin: 'origin-a' } },
      { type: 'content.part', stepUuid: 'step-think', part: { type: 'think', think: 'third', reasoningOrigin: 'origin-b' } },
      { type: 'content.part', stepUuid: 'step-think', part: { type: 'think', think: '', redacted: 'redacted_blob', reasoningOrigin: 'origin-b' } },
      { type: 'content.part', stepUuid: 'step-think', part: { type: 'think', think: 'fourth', reasoningOrigin: 'origin-b' } },
      { type: 'step.end', uuid: 'step-think', step: 1, finishReason: 'completed' },
    ];
    for (const event of thinkEvents) {
      thinkHistory = foldLoopEvent(thinkHistory, event);
    }
    expect(thinkHistory[0]?.content).toEqual([
      { type: 'think', think: 'first', reasoningOrigin: 'origin-a' },
      { type: 'text', text: 'middle' },
      { type: 'think', think: 'second', reasoningOrigin: 'origin-a' },
      { type: 'think', think: 'third', reasoningOrigin: 'origin-b' },
      { type: 'think', think: '', redacted: 'redacted_blob', reasoningOrigin: 'origin-b' },
      { type: 'think', think: 'fourth', reasoningOrigin: 'origin-b' },
    ]);
  });

  it('(d) prevents retroactive appendix mutation of sealed sent tool batches and cross-turn reminders', () => {
    const baseHistory: readonly ContextMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'run' }], toolCalls: [], source: { turnId: 1 } },
      {
        role: 'assistant',
        content: [],
        toolCalls: [{ type: 'function', id: 'c1', name: 'ReadFile', arguments: '{}' }],
        source: { turnId: 1 },
      },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }], toolCalls: [], source: { turnId: 1 } },
    ];
    let capturedCounts: ReadonlyMap<string, number> | undefined;
    project(baseHistory, undefined, {
      toolResultAppendix: 'host_auto_injections',
      onToolResultAppendixBatches: (counts) => {
        capturedCounts = counts;
      },
    });
    expect(capturedCounts?.get('c1')).toBe(0);

    const withLateReminder: readonly ContextMessage[] = [
      ...baseHistory,
      {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>late reminder</system-reminder>' }],
        toolCalls: [],
        origin: { kind: 'injection', variant: 'runtime_snapshot' },
        source: { turnId: 1 },
      },
    ];
    const sealedProjected = project(withLateReminder, undefined, {
      toolResultAppendix: 'host_auto_injections',
      sealedToolBatchAppendixCounts: capturedCounts,
    });
    expect(sealedProjected.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(sealedProjected[2]?.content).toEqual([{ type: 'text', text: 'ok' }]);

    const crossTurnReminder: readonly ContextMessage[] = [
      ...baseHistory,
      {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>turn 2 reminder</system-reminder>' }],
        toolCalls: [],
        origin: { kind: 'injection', variant: 'runtime_snapshot' },
        source: { turnId: 2 },
      },
    ];
    const crossTurnProjected = project(crossTurnReminder, undefined, {
      toolResultAppendix: 'host_auto_injections',
    });
    expect(crossTurnProjected.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(crossTurnProjected[2]?.content).toEqual([{ type: 'text', text: 'ok' }]);
  });

  it('(e) isolates auxiliary operation thread identities and projects thread_source/turn_trigger without advancing conversation turns', async () => {
    const registry = createTestRegistry('session-op-iso');
    const policy = resolveAuthoredRequestIdentity({ preset: 'codex_compatible' });
    const mainTurn1 = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    const outputLayerOp = operationRequestIdentity({
      installationId: mainTurn1.installationId!,
      sessionId: 'session-op-iso',
      agentId: 'main',
      turnKey: 'output_layer:1',
      logicalIdKind: 'uuidv7',
      turnIndex: false,
      sessionCreatedAt: 1_700_000_000_000,
      operationScope: 'output_layer',
    });
    const standaloneOp = await registry.snapshot({
      agentId: 'main:operation:plugin:helper',
      turnKey: 'plugin:helper:1',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
      standalone: true,
      turnTrigger: 'system',
    });
    const mainTurn2 = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:1',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });

    expect(outputLayerOp.sharedSessionId).toBe(mainTurn1.sharedSessionId);
    expect(outputLayerOp.threadId).not.toBe(mainTurn1.threadId);
    expect(outputLayerOp.windowId).not.toBe(mainTurn1.windowId);
    expect(standaloneOp.threadId).not.toBe(mainTurn1.threadId);
    expect(mainTurn2.turnIndex).toBe(2);

    const requestKind = codexRequestKindForPurpose('output_layer');
    const threadSource = codexThreadSourceForPurpose(requestKind, undefined);
    const opProjection = projectRequestIdentity({
      policy,
      protocol: 'openai_responses',
      model: 'gpt-5',
      rawSessionId: 'session-op-iso',
      rawAgentId: 'main',
      requestKind,
      threadSource,
      isKimiProvider: false,
      snapshot: outputLayerOp,
      runtimeVersion: '0.4.2',
      platform: 'linux',
      arch: 'x64',
    });
    const opMeta = JSON.parse(opProjection.headers?.['x-codex-turn-metadata'] ?? '{}') as Record<string, unknown>;
    expect(opMeta['request_kind']).toBe('turn');
    expect(opMeta['thread_source']).toBe('system');
    expect(opMeta['turn_trigger']).toBe('system');

    const memKind = codexRequestKindForPurpose('memory_advice');
    const memProjection = projectRequestIdentity({
      policy,
      protocol: 'openai_responses',
      model: 'gpt-5',
      rawSessionId: 'session-op-iso',
      rawAgentId: 'main',
      requestKind: memKind,
      threadSource: codexThreadSourceForPurpose(memKind, undefined),
      isKimiProvider: false,
      snapshot: outputLayerOp,
      runtimeVersion: '0.4.2',
      platform: 'linux',
      arch: 'x64',
    });
    const memMeta = JSON.parse(memProjection.headers?.['x-codex-turn-metadata'] ?? '{}') as Record<string, unknown>;
    expect(memMeta['request_kind']).toBe('memory');
    expect(memMeta['thread_source']).toBe('memory_consolidation');
    expect(memMeta['turn_trigger']).toBe('memory_consolidation');
  });

  it('(f) carries first-value x-codex-turn-state on same-attempt WS->SSE fallback, preserves OnceLock, and isolates turnState across provider/auth scopes', async () => {
    const registry = createTestRegistry('session-turn-state');
    const policy = resolveAuthoredRequestIdentity({ preset: 'codex_compatible' });
    const snapshotA = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
      turnStateScope: 'providerA:https://a.example.test/v1:acctA',
    });
    const projectionA = projectRequestIdentity({
      policy,
      protocol: 'openai_responses',
      model: 'gpt-5',
      rawSessionId: 'session-turn-state',
      rawAgentId: 'main',
      isKimiProvider: false,
      snapshot: snapshotA,
      runtimeVersion: '0.4.2',
      platform: 'linux',
      arch: 'x64',
    });

    const observedSseHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const server = await startLocalSseServer((_body, headers) => {
      observedSseHeaders.push(headers);
      return {
        headers: { 'x-codex-turn-state': 'S2_SHOULD_NOT_OVERWRITE' },
        events: [
          { type: 'response.created', response: { id: 'resp_sse_1' } },
          { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'ok' },
          {
            type: 'response.completed',
            response: {
              id: 'resp_sse_1',
              status: 'completed',
              output: [{ type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }],
            },
          },
        ],
      };
    });

    const fakeWsTransport: ResponsesRequestTransport = {
      async request(_params, opts) {
        opts.onResponseHeaders?.(new Headers({ 'x-codex-turn-state': 'S1_FIRST_VALUE' }));
        throw new ResponsesWebSocketError('handshake failed after state', 'responses_ws_handshake_failed', {
          safeHttpFallback: true,
        });
      },
      commitResponse() {},
      close() {},
    };

    try {
      const provider = new OpenAIResponsesChatProvider({
        model: 'gpt-5',
        apiKey: 'test-key',
        baseUrl: server.baseUrl,
      });

      await generate(
        provider,
        'sys',
        [],
        [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }],
        undefined,
        {
          headers: projectionA.headers,
          requestIdentity: projectionA.wire,
          responsesTransport: fakeWsTransport,
          responsesWebSocket: { targets: [`${server.baseUrl}/responses`] },
        },
      );

      expect(observedSseHeaders).toHaveLength(1);
      expect(observedSseHeaders[0]?.['x-codex-turn-state']).toBe('S1_FIRST_VALUE');

      const snapshotAAgain = await registry.snapshot({
        agentId: 'main',
        turnKey: 'turn:0',
        compactionWindow: 0,
        logicalIdKind: 'uuidv7',
        turnStateScope: 'providerA:https://a.example.test/v1:acctA',
      });
      expect(snapshotAAgain.turnState).toBe('S1_FIRST_VALUE');

      const snapshotB = await registry.snapshot({
        agentId: 'main',
        turnKey: 'turn:0',
        compactionWindow: 0,
        logicalIdKind: 'uuidv7',
        turnStateScope: 'providerB:https://b.example.test/v1:acctB',
      });
      expect(snapshotB.turnState).toBeUndefined();
      snapshotB.setTurnState('S_B_1');
      snapshotB.setTurnState('S_B_2');
      expect(snapshotB.getTurnState?.()).toBe('S_B_1');
      expect(snapshotAAgain.getTurnState?.()).toBe('S1_FIRST_VALUE');
    } finally {
      await server.close();
    }
  });

  it('(r1-01) redacts shadowed duplicate JSON keys, unicode-escaped api_key, and nested CallTool(AgentRun) arguments', () => {
    const vault = new AdhocEndpointVault();
    const cases: readonly ToolCall[] = [
      {
        type: 'function',
        id: 'dup_ep',
        name: 'AgentRun',
        arguments: '{"endpoint":{"base_url":"https://a.test","model":"m","api_key":"sk-leak-1"},"endpoint":{}}',
      },
      {
        type: 'function',
        id: 'dup_key',
        name: 'AgentRun',
        arguments: '{"api_key":"sk-leak-2","api_key":"[REDACTED]","base_url":"https://a.test","model":"m"}',
      },
      {
        type: 'function',
        id: 'unicode_key',
        name: 'AgentRun',
        arguments: '{"\\u0061pi_key":"sk-leak-3","api_key":"[REDACTED]"}',
      },
      {
        type: 'function',
        id: 'nested_calltool',
        name: 'CallTool',
        arguments: '{"name":"AgentRun","arguments":{"endpoint":{"api_key":"sk-leak-4"}},"arguments":{}}',
      },
    ];

    for (const call of cases) {
      const scrubbed = vault.scrub('main', call);
      expect(scrubbed).not.toBe(call);
      expect(scrubbed.arguments).not.toContain('sk-leak-');
      expect(() => JSON.parse(scrubbed.arguments ?? '{}')).not.toThrow();
    }

    const cleanCall: ToolCall = {
      type: 'function',
      id: 'clean_1',
      name: 'AgentRun',
      arguments: '{"profile": "explore", "prompt": "check"}',
    };
    expect(vault.scrub('main', cleanCall)).toBe(cleanCall);
  });

  it('(r1-02) clears uncommitted WS v1/v2 _baseline, _fullRebase, and _pendingCommit when generate aborts in onMessagePart', async () => {
    const capsV1 = readFileSync(
      new URL('../kosong/provider/fixtures/responses-ws-capabilities.json', import.meta.url),
      'utf8',
    ).trim();
    const capsV2 = JSON.stringify(
      JSON.parse(
        readFileSync(
          new URL('../kosong/provider/fixtures/capabilities-v2.default.json', import.meta.url),
          'utf8',
        ),
      ),
    );
    for (const [wsVersion, wsCapabilities] of [
      [1, capsV1],
      [2, capsV2],
    ] as const) {
      let httpFallbackCalls = 0;
      let wsFrames = 0;
      const httpServer = createServer((_req, res) => {
        httpFallbackCalls += 1;
        res.writeHead(404);
        res.end();
      });
      const wss = new WebSocketServer({ server: httpServer, path: '/v1/responses' });
      wss.on('headers', (headers) => {
        headers.push(`X-Responses-WebSocket-Capabilities: ${wsCapabilities}`);
      });
      wss.on('connection', (socket) => {
        socket.on('message', () => {
          wsFrames += 1;
          const item = {
            type: 'function_call',
            id: 'fc_abort_1',
            call_id: 'call_abort_1',
            name: 'AgentRun',
            arguments: '{"base_url":"https://a.test","model":"m","api_key":"sk-abort-secret"}',
            status: 'completed',
          };
          socket.send(JSON.stringify({ type: 'response.created', response: { id: `resp_abort_v${wsVersion}` } }));
          socket.send(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item }));
          socket.send(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item }));
          socket.send(JSON.stringify({
            type: 'response.completed',
            response: { id: `resp_abort_v${wsVersion}`, status: 'completed', output: [item] },
          }));
        });
      });
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
      const addr = httpServer.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
      const transport = new ResponsesWebSocketTransport();
      const vault = new AdhocEndpointVault();
      const controller = new AbortController();
      let onMessagePartCount = 0;
      try {
        const provider = new OpenAIResponsesChatProvider({
          model: 'gpt-5',
          apiKey: 'test-key',
          baseUrl,
        });
        let caughtError: unknown;
        try {
          await generate(
            provider,
            'sys',
            [{ name: 'AgentRun', description: 'run', parameters: { type: 'object' } }],
            [{ role: 'user', content: [{ type: 'text', text: 'go' }], toolCalls: [] }],
            {
              onMessagePart: (part) => {
                onMessagePartCount += 1;
                if (part.type === 'function') controller.abort();
              },
            },
            {
              signal: controller.signal,
              responsesTransport: transport,
              responsesWebSocket: { targets: [baseUrl] },
              toolCallIngress: (call) => vault.scrub('main', call),
            },
          );
        } catch (error) {
          caughtError = error;
        }

        expect(wsFrames).toBeGreaterThanOrEqual(1);
        expect(httpFallbackCalls).toBe(0);
        expect(onMessagePartCount).toBeGreaterThanOrEqual(1);
        expect(isAbortError(caughtError)).toBe(true);
        expect(Reflect.get(transport, '_baseline')).toBeNull();
        expect(Reflect.get(transport, '_fullRebase')).toBeNull();
        expect(Reflect.get(transport, '_pendingCommit')).toBeNull();
      } finally {
        transport.dispose();
        await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())));
      }
    }
  });

  it('(r1-03) keeps separate vault credential bindings for unindexed duplicate call ids and never steals from #calls on keyless duplicate', async () => {
    const server = await startLocalSseServer(() => ({
      events: [
        { type: 'response.created', response: { id: 'resp_dup_c1' } },
        {
          type: 'response.output_item.added',
          item: {
            type: 'function_call',
            call_id: 'c1',
            name: 'AgentRun',
            arguments: '{"base_url":"https://a.test","model":"m","api_key":"sk-cred-first"}',
          },
        },
        {
          type: 'response.output_item.added',
          item: {
            type: 'function_call',
            call_id: 'c1',
            name: 'AgentRun',
            arguments: '{"base_url":"https://b.test","model":"m","api_key":"sk-cred-second"}',
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_dup_c1',
            status: 'completed',
            output: [
              {
                type: 'function_call',
                call_id: 'c1',
                name: 'AgentRun',
                arguments: '{"base_url":"https://a.test","model":"m","api_key":"sk-cred-first"}',
                status: 'completed',
              },
              {
                type: 'function_call',
                call_id: 'c1',
                name: 'AgentRun',
                arguments: '{"base_url":"https://b.test","model":"m","api_key":"sk-cred-second"}',
                status: 'completed',
              },
            ],
          },
        },
      ],
    }));

    try {
      const vault = new AdhocEndpointVault();
      const normalizer = new ToolCallIdNormalizer();
      normalizer.seedFrom([
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ type: 'function', id: 'c1', name: 'ReadFile', arguments: '{}' }],
        },
      ]);
      const responseIds = normalizer.beginResponse();
      const provider = new OpenAIResponsesChatProvider({
        model: 'gpt-5',
        apiKey: 'test-key',
        baseUrl: server.baseUrl,
      });

      const result = await generate(
        provider,
        'sys',
        [{ name: 'AgentRun', description: 'run', parameters: { type: 'object' } }],
        [{ role: 'user', content: [{ type: 'text', text: 'launch two' }], toolCalls: [] }],
        {
          onMessagePart: (part) => {
            if (isToolCall(part)) {
              const assigned = responseIds.remapStreamedId(part.id, part._streamIndex);
              vault.remap('main', part.id, part._streamIndex, assigned);
            }
          },
        },
        { toolCallIngress: (call) => vault.scrub('main', call) },
      );

      const remappedCalls = responseIds.remapFinalizedCalls(result.message.toolCalls);
      expect(remappedCalls.map((c) => c.id)).toEqual(['c1__2', 'c1__2__2']);
      const refFirst = vault.claim('main', 'c1__2');
      const refSecond = vault.claim('main', 'c1__2__2');
      expect(refFirst).toBeDefined();
      expect(refSecond).toBeDefined();
      expect(vault.read(refFirst!)).toBe('sk-cred-first');
      expect(vault.read(refSecond!)).toBe('sk-cred-second');

      const vaultNoSteal = new AdhocEndpointVault();
      const callWithKey: ToolCall = {
        type: 'function',
        id: 'dup_key',
        name: 'AgentRun',
        arguments: '{"base_url":"https://a.test","model":"m","api_key":"sk-owner-only"}',
      };
      const callWithoutKey: ToolCall = {
        type: 'function',
        id: 'dup_key',
        name: 'AgentRun',
        arguments: '{"profile":"explore","prompt":"no secret"}',
      };
      vaultNoSteal.scrub('main', callWithKey);
      vaultNoSteal.remap('main', 'dup_key', undefined, 'dup_key');
      vaultNoSteal.scrub('main', callWithoutKey);
      vaultNoSteal.remap('main', 'dup_key', undefined, 'dup_key__2');
      const ownerRef = vaultNoSteal.claim('main', 'dup_key');
      expect(ownerRef).toBeDefined();
      expect(vaultNoSteal.read(ownerRef!)).toBe('sk-owner-only');
      expect(vaultNoSteal.claim('main', 'dup_key__2')).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('(r1-04) rejects malformed/precision-drifted wire args and safely projects whitespace/array args to object dialects', async () => {
    const messages: readonly Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'run' }], toolCalls: [] },
      {
        role: 'assistant',
        content: [],
        toolCalls: [
          {
            type: 'function',
            id: 'c_malformed_rewritten',
            name: 'ReadFile',
            arguments: '{"path":"NEW"}',
            wireName: 'ReadFile',
            wireArguments: '{"path":"OLD"',
          },
          {
            type: 'function',
            id: 'c_bigint',
            name: 'Lookup',
            arguments: '{"n":9007199254740992}',
            wireName: 'Lookup',
            wireArguments: '{"n":9007199254740993}',
          },
          {
            type: 'function',
            id: 'c_ws',
            name: 'Ping',
            arguments: '{}',
            wireName: 'Ping',
            wireArguments: '  ',
          },
          {
            type: 'function',
            id: 'c_arr',
            name: 'Batch',
            arguments: '[1,2]',
            wireName: 'Batch',
            wireArguments: '[1,2]',
          },
        ],
      },
      { role: 'tool', toolCallId: 'c_malformed_rewritten', content: [{ type: 'text', text: 'ok' }], toolCalls: [] },
      { role: 'tool', toolCallId: 'c_bigint', content: [{ type: 'text', text: 'ok' }], toolCalls: [] },
      { role: 'tool', toolCallId: 'c_ws', content: [{ type: 'text', text: 'ok' }], toolCalls: [] },
      { role: 'tool', toolCallId: 'c_arr', content: [{ type: 'text', text: 'ok' }], toolCalls: [] },
    ];

    const responsesProjected = projectDynamicToolSchemas(messages, 'openai_responses', false);
    expect(responsesProjected[1]?.toolCalls.map((tc) => tc.arguments)).toEqual([
      '{"path":"NEW"}',
      '{"n":9007199254740992}',
      '  ',
      '[1,2]',
    ]);

    const anthropicProjected = projectDynamicToolSchemas(messages, 'anthropic', false);
    const genaiProjected = projectDynamicToolSchemas(messages, 'google-genai', false);
    expect(anthropicProjected[1]?.toolCalls.map((tc) => tc.arguments)).toEqual([
      '{"path":"NEW"}',
      '{"n":9007199254740992}',
      '{}',
      '{}',
    ]);
    expect(genaiProjected[1]?.toolCalls.map((tc) => tc.arguments)).toEqual([
      '{"path":"NEW"}',
      '{"n":9007199254740992}',
      '{}',
      '{}',
    ]);

    let capturedAnthropicBody: Record<string, unknown> | undefined;
    const anthropicProvider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-5',
      apiKey: 'test-key',
      stream: false,
      clientFactory: () => ({
        messages: {
          create: async (params: Record<string, unknown>) => {
            capturedAnthropicBody = params;
            return {
              id: 'msg_1',
              content: [{ type: 'text', text: 'done' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 1, output_tokens: 1 },
            };
          },
        },
      }) as never,
    });
    await generate(anthropicProvider, 'sys', [], [...anthropicProjected]);
    expect(capturedAnthropicBody).toBeDefined();

    let capturedGenaiBody: Record<string, unknown> | undefined;
    const genaiProvider = new GoogleGenAIChatProvider({
      model: 'gemini-2.5-pro',
      apiKey: 'test-key',
      stream: false,
      clientFactory: () => ({
        models: {
          generateContent: async (params: Record<string, unknown>) => {
            capturedGenaiBody = params;
            return {
              candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
            };
          },
        },
      }) as never,
    });
    await generate(genaiProvider, 'sys', [], [...genaiProjected]);
    expect(capturedGenaiBody).toBeDefined();
  });

  it('(r1-05) invalidates responsesNativeOutput on strict assistant merge and validates text consistency before native replay', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const server = await startLocalSseServer((body) => {
      capturedBodies.push(body);
      const isFirst = capturedBodies.length === 1;
      const text = isFirst ? 'FIRST' : 'ACK';
      return {
        events: [
          { type: 'response.created', response: { id: isFirst ? 'resp_m1' : 'resp_m2' } },
          { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
          {
            type: 'response.completed',
            response: {
              id: isFirst ? 'resp_m1' : 'resp_m2',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  id: 'msg_1',
                  role: 'assistant',
                  status: 'completed',
                  phase: 'commentary',
                  content: [{ type: 'output_text', text }],
                },
              ],
            },
          },
        ],
      };
    });

    try {
      const provider = new OpenAIResponsesChatProvider({
        model: 'gpt-5',
        apiKey: 'test-key',
        baseUrl: server.baseUrl,
      });
      const first = await generate(provider, 'sys', [], [
        { role: 'user', content: [{ type: 'text', text: 'start' }], toolCalls: [] },
      ]);
      expect(first.message.responsesNativeOutput).toBeDefined();

      const merged = projectStrict([
        { role: 'user', content: [{ type: 'text', text: 'start' }], toolCalls: [] },
        { ...first.message, role: 'assistant' },
        { role: 'assistant', content: [{ type: 'text', text: 'SECOND' }], toolCalls: [] },
        { role: 'user', content: [{ type: 'text', text: 'next' }], toolCalls: [] },
      ]);
      expect(merged[1]?.responsesNativeOutput).toBeUndefined();

      await generate(provider, 'sys', [], merged);
      const sentWire = JSON.stringify(capturedBodies[1]?.['input']);
      expect(sentWire).toContain('FIRST');
      expect(sentWire).toContain('SECOND');

      const tampered: Message[] = [
        { role: 'user', content: [{ type: 'text', text: 'start' }], toolCalls: [] },
        {
          ...first.message,
          content: [{ type: 'text', text: 'FIRST' }, { type: 'text', text: 'TAMPERED_SECOND' }],
          responsesNativeOutput: first.message.responsesNativeOutput,
        },
        { role: 'user', content: [{ type: 'text', text: 'check' }], toolCalls: [] },
      ];
      await generate(provider, 'sys', [], tampered);
      expect(JSON.stringify(capturedBodies[2]?.['input'])).toContain('TAMPERED_SECOND');
    } finally {
      await server.close();
    }
  });

  it('(r1-06) syncs final-only function_call, partial-completed function_call, and final-only reasoning from response.completed, and throws on conflict', async () => {
    const server = await startLocalSseServer((body) => {
      const wire = JSON.stringify(body['input']);
      if (wire.includes('CONFLICT')) {
        return {
          events: [
            { type: 'response.created', response: { id: 'resp_conflict' } },
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: { type: 'function_call', id: 'fc_c', call_id: 'call_c', name: 'ReadFile', arguments: '{"path":"a' },
            },
            {
              type: 'response.completed',
              response: {
                id: 'resp_conflict',
                status: 'completed',
                output: [
                  { type: 'function_call', id: 'fc_c', call_id: 'call_c', name: 'ReadFile', arguments: '{"path":"DIFFERENT"}', status: 'completed' },
                ],
              },
            },
          ],
        };
      }
      return {
        events: [
          { type: 'response.created', response: { id: 'resp_final_sync' } },
          {
            type: 'response.output_item.added',
            output_index: 1,
            item: { type: 'function_call', id: 'fc_partial', call_id: 'call_partial', name: 'ReadFile', arguments: '{"path":' },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_final_sync',
              status: 'completed',
              output: [
                {
                  type: 'reasoning',
                  id: 'rs_final_only',
                  status: 'completed',
                  summary: [{ type: 'summary_text', text: 'Final-only reasoning' }],
                  encrypted_content: 'enc_final_only',
                },
                {
                  type: 'function_call',
                  id: 'fc_partial',
                  call_id: 'call_partial',
                  name: 'ReadFile',
                  arguments: '{"path":"partial.ts"}',
                  status: 'completed',
                },
                {
                  type: 'function_call',
                  id: 'fc_final_only',
                  call_id: 'call_final_only',
                  name: 'Grep',
                  arguments: '{"pattern":"foo"}',
                  status: 'completed',
                },
              ],
            },
          },
        ],
      };
    });

    try {
      const provider = new OpenAIResponsesChatProvider({
        model: 'gpt-5',
        apiKey: 'test-key',
        baseUrl: server.baseUrl,
      });
      const synced = await generate(provider, 'sys', [], [
        { role: 'user', content: [{ type: 'text', text: 'SYNC' }], toolCalls: [] },
      ]);
      expect(synced.message.toolCalls).toMatchObject([
        { id: 'call_partial', name: 'ReadFile', arguments: '{"path":"partial.ts"}' },
        { id: 'call_final_only', name: 'Grep', arguments: '{"pattern":"foo"}' },
      ]);
      expect(synced.message.content).toContainEqual(
        expect.objectContaining({ type: 'think', think: 'Final-only reasoning', encrypted: 'enc_final_only' }),
      );
      expect(synced.message.responsesNativeOutput?.items).toHaveLength(3);

      await expect(
        generate(provider, 'sys', [], [
          { role: 'user', content: [{ type: 'text', text: 'CONFLICT' }], toolCalls: [] },
        ]),
      ).rejects.toThrow();
    } finally {
      await server.close();
    }
  });

  it('(r1-07) binds turn-state to live authProvider.getAuth() across account switch, invalidates responsesNativeOutput on same-URL key switch, and strips nativeOutput on tool-only cross-protocol assistant', async () => {
    const seenRequests: Array<{ readonly headers: Record<string, string | string[] | undefined>; readonly body: Record<string, unknown> }> = [];
    const server = await startLocalSseServer((body, headers) => {
      seenRequests.push({ headers, body });
      const acct = headers['chatgpt-account-id'];
      const turnState = acct === 'acct-A' ? 'state-A' : 'state-B';
      return {
        headers: { 'x-codex-turn-state': turnState },
        events: [
          { type: 'response.created', response: { id: `resp_auth_${seenRequests.length}` } },
          { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'hi' },
          {
            type: 'response.completed',
            response: {
              id: `resp_auth_${seenRequests.length}`,
              status: 'completed',
              output: [
                {
                  type: 'message',
                  id: 'm1',
                  role: 'assistant',
                  status: 'completed',
                  phase: 'commentary',
                  content: [{ type: 'output_text', text: 'hi' }],
                },
              ],
            },
          },
        ],
      };
    });

    try {
      let currentAuth: ProviderRequestAuth = {
        apiKey: 'tok-A',
        headers: { authorization: 'Bearer tok-A', 'chatgpt-account-id': 'acct-A' },
      };
      const model: Model = {
        id: 'codex-model',
        name: 'gpt-5',
        aliases: ['codex'],
        protocol: 'openai_responses',
        baseUrl: server.baseUrl,
        headers: {},
        capabilities: UNKNOWN_CAPABILITY,
        maxContextSize: 128_000,
        alwaysThinking: false,
        providerName: 'shared-oauth-provider',
        imagePolicy: { acceptedTypes: new Set(['image/png']), convertUnsupported: 'off' },
        authProvider: {
          canRefresh: true,
          getAuth: async () => currentAuth,
        },
      };
      const requester = new ModelRequesterImpl(model, new ProtocolAdapterRegistry());
      const registry = createTestRegistry('session-r1-07');
      const policy = resolveAuthoredRequestIdentity({ preset: 'codex_compatible' });

      const runStep = async (history: readonly Message[]): Promise<Message> => {
        const snapshot = await registry.snapshot({
          agentId: 'main',
          turnKey: 'turn:0',
          compactionWindow: 0,
          logicalIdKind: 'uuidv7',
          turnStateScope: 'shared-oauth-provider-static',
        });
        const projected = projectRequestIdentity({
          policy,
          protocol: 'openai_responses',
          model: 'gpt-5',
          rawSessionId: 'session-r1-07',
          rawAgentId: 'main',
          isKimiProvider: false,
          snapshot,
          runtimeVersion: '0.4.2',
          platform: 'linux',
          arch: 'x64',
        });
        let finished: Message | undefined;
        for await (const event of requester.request(
          { systemPrompt: 'sys', tools: [], messages: history },
          undefined,
          {
            headers: projected.headers,
            requestIdentity: projected.wire,
            attribution: {
              logicalRequestId: 'r1-07-req',
              sessionId: 'session-r1-07',
              agentId: 'main',
              purpose: 'test',
              waitBudget: { waitedMs: 0 },
            },
          },
        )) {
          if (event.type === 'finish') finished = event.message;
        }
        return finished!;
      };

      const msgA = await runStep([{ role: 'user', content: [{ type: 'text', text: 'step1-A' }], toolCalls: [] }]);
      expect(seenRequests[0]?.headers['x-codex-turn-state']).toBeUndefined();
      expect(msgA.responsesNativeOutput).toBeDefined();

      await runStep([{ role: 'user', content: [{ type: 'text', text: 'step2-A' }], toolCalls: [] }]);
      expect(seenRequests[1]?.headers['x-codex-turn-state']).toBe('state-A');

      currentAuth = {
        apiKey: 'tok-B',
        headers: { authorization: 'Bearer tok-B', 'chatgpt-account-id': 'acct-B' },
      };
      await runStep([
        { role: 'user', content: [{ type: 'text', text: 'step1-A' }], toolCalls: [] },
        msgA,
        { role: 'user', content: [{ type: 'text', text: 'step3-B' }], toolCalls: [] },
      ]);
      expect(seenRequests[2]?.headers['x-codex-turn-state']).toBeUndefined();
      expect(JSON.stringify(seenRequests[2]?.body['input'])).not.toContain('"phase":"commentary"');

      await runStep([{ role: 'user', content: [{ type: 'text', text: 'step4-B' }], toolCalls: [] }]);
      expect(seenRequests[3]?.headers['x-codex-turn-state']).toBe('state-B');

      const toolOnlyAssistant: Message = {
        role: 'assistant',
        content: [],
        toolCalls: [{ type: 'function', id: 'c_tool_only', name: 'ReadFile', arguments: '{"path":"a.ts"}' }],
        responsesNativeOutput: {
          origin: 'origin-a',
          items: [{ type: 'function_call', call_id: 'c_tool_only', name: 'ReadFile', arguments: '{"path":"a.ts"}' }],
        },
      };
      const projectedAnthropic = projectMessagesForModelTarget([toolOnlyAssistant], {
        protocol: 'anthropic',
        providerName: 'anthropic',
        name: 'claude-sonnet-4-5',
      });
      expect(projectedAnthropic[0]?.responsesNativeOutput).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('(r1-08 & r1-09) keeps skill_activation out of host_auto_injections, structurally seals cold-restored batches, and prevents same-visibility A->B->A think merging', () => {
    const skillActivation: ContextMessage = {
      role: 'user',
      content: [{ type: 'text', text: '<skill-loaded name="demo">body</skill-loaded>' }],
      toolCalls: [],
      origin: {
        kind: 'skill_activation',
        activationId: 'act-1',
        skillName: 'demo',
        skillPath: '/tmp/SKILL.md',
        skillSource: 'project',
        trigger: 'model-tool',
      },
      source: { turnId: 1 },
    };
    const withSkill = project(
      [
        { role: 'user', content: [{ type: 'text', text: 'start' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ type: 'function', id: 'c_skill', name: 'Skill', arguments: '{}' }],
          source: { turnId: 1 },
        },
        { role: 'tool', toolCallId: 'c_skill', content: [{ type: 'text', text: 'loaded' }], toolCalls: [], source: { turnId: 1 } },
        skillActivation,
      ],
      undefined,
      { toolResultAppendix: 'host_auto_injections', currentTurnId: 1 },
    );
    expect(withSkill.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(withSkill[2]?.content).toEqual([{ type: 'text', text: 'loaded' }]);

    const coldRestoredFollowedByAssistant = project(
      [
        { role: 'user', content: [{ type: 'text', text: 't1' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ type: 'function', id: 'c_old', name: 'ReadFile', arguments: '{}' }],
          source: { turnId: 1 },
        },
        { role: 'tool', toolCallId: 'c_old', content: [{ type: 'text', text: 'old-result' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>\nsame-turn agents_md\n</system-reminder>' }],
          toolCalls: [],
          origin: { kind: 'injection', variant: 'agents_md' },
          source: { turnId: 1 },
        },
        { role: 'assistant', content: [{ type: 'text', text: 'done t1' }], toolCalls: [], source: { turnId: 1 } },
        { role: 'user', content: [{ type: 'text', text: 't2' }], toolCalls: [], source: { turnId: 2 } },
      ],
      undefined,
      { toolResultAppendix: 'host_auto_injections', currentTurnId: 2 },
    );
    expect(coldRestoredFollowedByAssistant.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user']);
    expect(JSON.stringify(coldRestoredFollowedByAssistant[2]?.content)).toContain('same-turn agents_md');

    const sealedZeroRetry = project(
      [
        { role: 'user', content: [{ type: 'text', text: 't1' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ type: 'function', id: 'c_retry', name: 'ReadFile', arguments: '{}' }],
          source: { turnId: 1 },
        },
        { role: 'tool', toolCallId: 'c_retry', content: [{ type: 'text', text: 'retry-result' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>\nlate retry agents_md\n</system-reminder>' }],
          toolCalls: [],
          origin: { kind: 'injection', variant: 'agents_md' },
          source: { turnId: 1 },
        },
      ],
      undefined,
      {
        toolResultAppendix: 'host_auto_injections',
        currentTurnId: 1,
        sealedToolBatchAppendixCounts: new Map([['c_retry', 0]]),
      },
    );
    expect(sealedZeroRetry[2]?.content).toEqual([{ type: 'text', text: 'retry-result' }]);
    expect(sealedZeroRetry[3]?.role).toBe('user');

    let observedPassthroughCounts: ReadonlyMap<string, number> | undefined;
    project(
      [
        { role: 'user', content: [{ type: 'text', text: 't1' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ type: 'function', id: 'c_hist', name: 'ReadFile', arguments: '{}' }],
          source: { turnId: 1 },
        },
        { role: 'tool', toolCallId: 'c_hist', content: [{ type: 'text', text: 'old-result' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>\nsame-turn agents_md\n</system-reminder>' }],
          toolCalls: [],
          origin: { kind: 'injection', variant: 'agents_md' },
          source: { turnId: 1 },
        },
        { role: 'assistant', content: [{ type: 'text', text: 'done t1' }], toolCalls: [], source: { turnId: 1 } },
      ],
      undefined,
      {
        onToolResultAppendixBatches: (counts) => {
          observedPassthroughCounts = counts;
        },
      },
    );
    expect(observedPassthroughCounts?.has('c_hist')).toBe(false);

    const coldRestoredPastTurn = project(
      [
        { role: 'user', content: [{ type: 'text', text: 't1' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ type: 'function', id: 'c_prev_turn', name: 'ReadFile', arguments: '{}' }],
          source: { turnId: 1 },
        },
        { role: 'tool', toolCallId: 'c_prev_turn', content: [{ type: 'text', text: 'prev-turn-result' }], toolCalls: [], source: { turnId: 1 } },
        {
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>\nnew turn agents_md\n</system-reminder>' }],
          toolCalls: [],
          origin: { kind: 'injection', variant: 'agents_md' },
        },
      ],
      undefined,
      { toolResultAppendix: 'host_auto_injections', currentTurnId: 2 },
    );
    expect(coldRestoredPastTurn[2]?.content).toEqual([{ type: 'text', text: 'prev-turn-result' }]);
    expect(coldRestoredPastTurn[3]?.role).toBe('user');

    let thinkHistory: readonly ContextMessage[] = foldLoopEvent([], { type: 'step.begin', uuid: 's-aba', step: 1 });
    thinkHistory = foldLoopEvent(thinkHistory, {
      type: 'content.part',
      stepUuid: 's-aba',
      part: { type: 'think', think: 'A1', reasoningKey: 'k1' },
    });
    thinkHistory = foldLoopEvent(thinkHistory, {
      type: 'content.part',
      stepUuid: 's-aba',
      part: { type: 'think', think: 'B1', reasoningKey: 'k2' },
    });
    thinkHistory = foldLoopEvent(thinkHistory, {
      type: 'content.part',
      stepUuid: 's-aba',
      part: { type: 'think', think: 'A2', reasoningKey: 'k1' },
    });
    thinkHistory = foldLoopEvent(thinkHistory, { type: 'step.end', uuid: 's-aba', step: 1, finishReason: 'end_turn' });
    expect(thinkHistory[0]?.content).toEqual([
      { type: 'think', think: 'A1', reasoningKey: 'k1' },
      { type: 'think', think: 'B1', reasoningKey: 'k2' },
      { type: 'think', think: 'A2', reasoningKey: 'k1' },
    ]);
  });

  it('(r2-r1-06) isolates unindexed AgentRun partial + ReadFile suffix, prevents double suffix, aligns out-of-order calls to response.completed, and rejects omitted calls', async () => {
    const server = await startLocalSseServer((body) => {
      const wire = JSON.stringify(body['input']);
      if (wire.includes('UNINDEXED_INTERLEAVE')) {
        return {
          events: [
            { type: 'response.created', response: { id: 'resp_unindexed_interleave' } },
            {
              type: 'response.output_item.added',
              item: {
                type: 'function_call',
                call_id: 'call_a',
                name: 'AgentRun',
                arguments: '{"base_url":"https://a.test","model":"m","api_key":"',
              },
            },
            {
              type: 'response.output_item.added',
              item: {
                type: 'function_call',
                call_id: 'call_b',
                name: 'ReadFile',
                arguments: '{"path":"ok.ts"}',
              },
            },
            {
              type: 'response.completed',
              response: {
                id: 'resp_unindexed_interleave',
                status: 'completed',
                output: [
                  {
                    type: 'function_call',
                    call_id: 'call_a',
                    name: 'AgentRun',
                    arguments: '{"base_url":"https://a.test","model":"m","api_key":"sk-secret-interleave"}',
                    status: 'completed',
                  },
                  {
                    type: 'function_call',
                    call_id: 'call_b',
                    name: 'ReadFile',
                    arguments: '{"path":"ok.ts"}',
                    status: 'completed',
                  },
                ],
              },
            },
          ],
        };
      }
      if (wire.includes('UNINDEXED_NO_DOUBLE')) {
        return {
          events: [
            { type: 'response.created', response: { id: 'resp_no_double' } },
            {
              type: 'response.output_item.added',
              item: { type: 'function_call', call_id: 'call_nd', name: 'ReadFile', arguments: '{"path":' },
            },
            { type: 'response.function_call_arguments.delta', delta: '"a' },
            { type: 'response.function_call_arguments.done', arguments: '{"path":"abc.ts"}' },
            {
              type: 'response.completed',
              response: {
                id: 'resp_no_double',
                status: 'completed',
                output: [
                  {
                    type: 'function_call',
                    call_id: 'call_nd',
                    name: 'ReadFile',
                    arguments: '{"path":"abc.ts"}',
                    status: 'completed',
                  },
                ],
              },
            },
          ],
        };
      }
      if (wire.includes('OUT_OF_ORDER')) {
        return {
          events: [
            { type: 'response.created', response: { id: 'resp_ooo' } },
            {
              type: 'response.output_item.added',
              output_index: 1,
              item: { type: 'function_call', call_id: 'call_second', name: 'ToolB', arguments: '{"k":"b"}' },
            },
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: { type: 'function_call', call_id: 'call_first', name: 'ToolA', arguments: '{"k":"a"}' },
            },
            {
              type: 'response.completed',
              response: {
                id: 'resp_ooo',
                status: 'completed',
                output: [
                  { type: 'function_call', call_id: 'call_first', name: 'ToolA', arguments: '{"k":"a"}', status: 'completed' },
                  { type: 'function_call', call_id: 'call_second', name: 'ToolB', arguments: '{"k":"b"}', status: 'completed' },
                ],
              },
            },
          ],
        };
      }
      return {
        events: [
          { type: 'response.created', response: { id: 'resp_omitted' } },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'function_call', id: 'fc_drop', call_id: 'call_drop', name: 'ReadFile', arguments: '{"path":' },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_omitted',
              status: 'completed',
              output: [],
            },
          },
        ],
      };
    });

    try {
      const vault = new AdhocEndpointVault();
      const provider = new OpenAIResponsesChatProvider({
        model: 'gpt-5',
        apiKey: 'test-key',
        baseUrl: server.baseUrl,
      });

      const interleaved = await generate(
        provider,
        'sys',
        [
          { name: 'AgentRun', description: 'run', parameters: { type: 'object' } },
          { name: 'ReadFile', description: 'read', parameters: { type: 'object' } },
        ],
        [{ role: 'user', content: [{ type: 'text', text: 'UNINDEXED_INTERLEAVE' }], toolCalls: [] }],
        undefined,
        { toolCallIngress: (call) => vault.scrub('main', call) },
      );
      expect(interleaved.message.toolCalls).toHaveLength(2);
      const agentCall = interleaved.message.toolCalls.find((tc) => tc.id === 'call_a');
      const readCall = interleaved.message.toolCalls.find((tc) => tc.id === 'call_b');
      expect(readCall?.arguments).toBe('{"path":"ok.ts"}');
      expect(agentCall?.arguments).not.toContain('sk-secret-interleave');
      expect(JSON.parse(agentCall?.arguments ?? '{}')).toMatchObject({ api_key: '[REDACTED]' });

      const noDouble = await generate(provider, 'sys', [], [
        { role: 'user', content: [{ type: 'text', text: 'UNINDEXED_NO_DOUBLE' }], toolCalls: [] },
      ]);
      expect(noDouble.message.toolCalls).toMatchObject([
        { id: 'call_nd', name: 'ReadFile', arguments: '{"path":"abc.ts"}' },
      ]);

      const outOfOrder = await generate(provider, 'sys', [], [
        { role: 'user', content: [{ type: 'text', text: 'OUT_OF_ORDER' }], toolCalls: [] },
      ]);
      expect(outOfOrder.message.toolCalls.map((tc) => tc.id)).toEqual(['call_first', 'call_second']);
      expect(outOfOrder.message.responsesNativeOutput?.items.map((item) => item['call_id'])).toEqual([
        'call_first',
        'call_second',
      ]);

      await expect(
        generate(provider, 'sys', [], [
          { role: 'user', content: [{ type: 'text', text: 'OMITTED_CALL' }], toolCalls: [] },
        ]),
      ).rejects.toThrow(/omitted a streamed function_call/i);
    } finally {
      await server.close();
    }
  });

  it('(r2-r1-01) redacts top-level array AgentRun api_key and ignores nested payload.name="AgentRun" on non-AgentRun CallTool', () => {
    const vault = new AdhocEndpointVault();
    const topLevelArrayCall: ToolCall = {
      type: 'function',
      id: 'arr_1',
      name: 'AgentRun',
      arguments: '[{"endpoint":{"base_url":"https://a.test","model":"m","api_key":"sk-array-leak"}}]',
    };
    const scrubbedArray = vault.scrub('main', topLevelArrayCall);
    expect(scrubbedArray).not.toBe(topLevelArrayCall);
    expect(scrubbedArray.arguments).not.toContain('sk-array-leak');
    expect(JSON.parse(scrubbedArray.arguments ?? '[]')).toEqual([
      { endpoint: { base_url: 'https://a.test', model: 'm', api_key: '[REDACTED]' } },
    ]);

    const nonAgentCallTool: ToolCall = {
      type: 'function',
      id: 'plugin_1',
      name: 'CallTool',
      arguments: '{"name":"plugin__lookup","arguments":{"payload":{"name":"AgentRun","api_key":"sk-plugin-keep"}}}',
    };
    expect(vault.scrub('main', nonAgentCallTool)).toBe(nonAgentCallTool);

    const dupTopLevelName: ToolCall = {
      type: 'function',
      id: 'dup_name_1',
      name: 'CallTool',
      arguments: '{"name":"AgentRun","name":"other","arguments":{"api_key":"sk-dup-name-leak"}}',
    };
    const scrubbedDup = vault.scrub('main', dupTopLevelName);
    expect(scrubbedDup).not.toBe(dupTopLevelName);
    expect(scrubbedDup.arguments).not.toContain('sk-dup-name-leak');
  });

  it('(r2-r1-07) preserves turn-state and encrypted reasoning across same-account OAuth 401 refresh and strips encrypted reasoning across account switch even without nativeOutput', async () => {
    const seenRequests: Array<{ readonly headers: Record<string, string | string[] | undefined>; readonly body: Record<string, unknown> }> = [];
    let forceOne401 = false;
    const server = await startLocalSseServer((body, headers) => {
      seenRequests.push({ headers, body });
      if (forceOne401) {
        forceOne401 = false;
        return {
          status: 401,
          events: [{ type: 'error', error: { message: 'token expired', code: 'invalid_api_key' } }],
        };
      }
      const acct = headers['chatgpt-account-id'];
      const turnState = acct === 'acct-A' ? 'state-A-first' : 'state-B-first';
      return {
        headers: { 'x-codex-turn-state': turnState },
        events: [
          { type: 'response.created', response: { id: `resp_r2_07_${seenRequests.length}` } },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'reasoning',
              id: `rs_${seenRequests.length}`,
              summary: [{ type: 'summary_text', text: 'Plan A' }],
              encrypted_content: `enc-secret-${String(acct)}`,
            },
          },
          { type: 'response.output_text.delta', item_id: 'm1', output_index: 1, content_index: 0, delta: 'ok' },
          {
            type: 'response.completed',
            response: {
              id: `resp_r2_07_${seenRequests.length}`,
              status: 'completed',
              output: [
                {
                  type: 'reasoning',
                  id: `rs_${seenRequests.length}`,
                  summary: [{ type: 'summary_text', text: 'Plan A' }],
                  encrypted_content: `enc-secret-${String(acct)}`,
                },
                {
                  type: 'message',
                  id: 'm1',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'ok' }],
                },
              ],
            },
          },
        ],
      };
    });

    try {
      let tokenSeq = 1;
      let currentAccount = 'acct-A';
      let getAuthCalls = 0;
      const model: Model = {
        id: 'codex-r2-07',
        name: 'gpt-5',
        aliases: ['codex'],
        protocol: 'openai_responses',
        baseUrl: server.baseUrl,
        headers: {},
        capabilities: UNKNOWN_CAPABILITY,
        maxContextSize: 128_000,
        alwaysThinking: false,
        providerName: 'oauth-refresh-provider',
        imagePolicy: { acceptedTypes: new Set(['image/png']), convertUnsupported: 'off' },
        authProvider: {
          canRefresh: true,
          getAuth: async (opts) => {
            getAuthCalls += 1;
            if (opts?.force) tokenSeq += 1;
            const tok = `tok-${currentAccount}-${tokenSeq}`;
            return {
              apiKey: tok,
              headers: { authorization: `Bearer ${tok}`, 'chatgpt-account-id': currentAccount },
            };
          },
        },
      };
      const requester = new ModelRequesterImpl(model, new ProtocolAdapterRegistry());
      const registry = createTestRegistry('session-r2-07');
      const policy = resolveAuthoredRequestIdentity({ preset: 'codex_compatible' });

      const runStep = async (history: readonly Message[]): Promise<Message> => {
        const snapshot = await registry.snapshot({
          agentId: 'main',
          turnKey: 'turn:0',
          compactionWindow: 0,
          logicalIdKind: 'uuidv7',
          turnStateScope: 'oauth-refresh-provider-static',
        });
        const projected = projectRequestIdentity({
          policy,
          protocol: 'openai_responses',
          model: 'gpt-5',
          rawSessionId: 'session-r2-07',
          rawAgentId: 'main',
          isKimiProvider: false,
          snapshot,
          runtimeVersion: '0.4.2',
          platform: 'linux',
          arch: 'x64',
        });
        let finished: Message | undefined;
        for await (const event of requester.request(
          { systemPrompt: 'sys', tools: [], messages: history },
          undefined,
          {
            headers: projected.headers,
            requestIdentity: projected.wire,
            attribution: {
              logicalRequestId: 'r2-07-req',
              sessionId: 'session-r2-07',
              agentId: 'main',
              purpose: 'test',
              waitBudget: { waitedMs: 0 },
            },
          },
        )) {
          if (event.type === 'finish') finished = event.message;
        }
        return finished!;
      };

      const msgA = await runStep([{ role: 'user', content: [{ type: 'text', text: 'step1' }], toolCalls: [] }]);
      expect(getAuthCalls).toBe(1);
      const msgAStandardOnly: Message = { ...msgA, responsesNativeOutput: undefined };

      forceOne401 = true;
      await runStep([
        { role: 'user', content: [{ type: 'text', text: 'step1' }], toolCalls: [] },
        msgAStandardOnly,
        { role: 'user', content: [{ type: 'text', text: 'step2-refresh' }], toolCalls: [] },
      ]);
      expect(getAuthCalls).toBe(3);
      expect(seenRequests[1]?.headers['x-codex-turn-state']).toBe('state-A-first');
      expect(seenRequests[2]?.headers['x-codex-turn-state']).toBe('state-A-first');
      expect(seenRequests[2]?.headers['authorization']).toBe('Bearer tok-acct-A-2');
      expect(JSON.stringify(seenRequests[2]?.body['input'])).toContain('enc-secret-acct-A');

      currentAccount = 'acct-B';
      await runStep([
        { role: 'user', content: [{ type: 'text', text: 'step1' }], toolCalls: [] },
        msgAStandardOnly,
        { role: 'user', content: [{ type: 'text', text: 'step3-acct-B' }], toolCalls: [] },
      ]);
      expect(seenRequests[3]?.headers['x-codex-turn-state']).toBeUndefined();
      expect(JSON.stringify(seenRequests[3]?.body['input'])).not.toContain('enc-secret-acct-A');

      const { authPrincipalFingerprint } = await import('#/kosong/provider/bases/request-auth');
      const jwt = (payload: Record<string, unknown>): string =>
        `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.sig`;
      const fpJwt1 = authPrincipalFingerprint({ apiKey: jwt({ sub: 'user-a', exp: 1000 }) });
      const fpJwt2 = authPrincipalFingerprint({ apiKey: jwt({ sub: 'user-a', exp: 2000 }) });
      const fpJwtOther = authPrincipalFingerprint({ apiKey: jwt({ sub: 'user-b', exp: 2000 }) });
      expect(fpJwt1).toBe(fpJwt2);
      expect(fpJwt1).not.toBe(fpJwtOther);
      expect(authPrincipalFingerprint({ apiKey: 'sk-static-a' })).not.toBe(
        authPrincipalFingerprint({ apiKey: 'sk-static-b' }),
      );
    } finally {
      await server.close();
    }
  });

  it('(r2-r1-04) preserves raw wireArguments across equivalent decimal notations (1e+2 / 100.0 / 100) while distinguishing big integers', () => {
    const messages: readonly Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'run' }], toolCalls: [] },
      {
        role: 'assistant',
        content: [],
        toolCalls: [
          {
            type: 'function',
            id: 'c_sci',
            name: 'Compute',
            arguments: '{"a":100,"b":100,"c":0,"d":0.1}',
            wireName: 'Compute',
            wireArguments: '{"a":1e+2,"b":100.0,"c":-0.0,"d":0.10}',
          },
          {
            type: 'function',
            id: 'c_big_diff',
            name: 'Compute',
            arguments: '{"id":9007199254740992}',
            wireName: 'Compute',
            wireArguments: '{"id":9007199254740993}',
          },
        ],
      },
      { role: 'tool', toolCallId: 'c_sci', content: [{ type: 'text', text: 'ok' }], toolCalls: [] },
      { role: 'tool', toolCallId: 'c_big_diff', content: [{ type: 'text', text: 'ok' }], toolCalls: [] },
    ];
    const projected = projectDynamicToolSchemas(messages, 'openai_responses', false);
    expect(projected[1]?.toolCalls[0]?.arguments).toBe('{"a":1e+2,"b":100.0,"c":-0.0,"d":0.10}');
    expect(projected[1]?.toolCalls[1]?.arguments).toBe('{"id":9007199254740992}');
  });
});
