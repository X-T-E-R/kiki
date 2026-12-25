import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeFactSchema } from '@kiki/protocol';
import { WebSocketServer, type WebSocket } from 'ws';

import { readAttachedErrorDetails } from '#/_base/errors/errors';
import {
  APITimeoutError,
  isRetryableBufferedRequestError,
  isRetryableGenerateError,
  isRetryableRequestInterruption,
  requestDeliveryProvenance,
} from '#/kosong/contract/errors';
import { generate } from '#/kosong/contract/generate';
import type { Message, StreamedMessagePart } from '#/kosong/contract/message';
import type { RequestParams } from '#/kosong/contract/provider';
import type { Tool } from '#/kosong/contract/tool';
import {
  buildNativeToolRequestPlan,
  compileNativeToolDescriptors,
  extractReplayScopeFromHeaders,
  formatNativeReplayOrigin,
  readEffectiveMessageNativeFacts,
  readNativeServerToolUsage,
  type NativeMediaMaterializer,
  type NativeToolRequestPlan,
} from '#/kosong/protocol/nativeTools';
import {
  OpenAIResponsesChatProvider,
  OpenAIResponsesStreamedMessage,
} from '#/kosong/provider/bases/openai/openai-responses';
import {
  LOCAL_INLINE_MEDIA_FRAME_CAP_BYTES,
  ResponsesWebSocketTransport,
  frameCarriesInlineMedia,
} from '#/kosong/provider/bases/openai/responses-websocket';
import { formatReasoningOrigin, projectMessagesForModelTarget } from '#/kosong/model/reasoningOrigin';
import { authPrincipalFingerprint } from '#/kosong/provider/bases/request-auth';

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const WEBP_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString('base64');
const JPEG_BASE64 = Buffer.from(JPEG_BYTES).toString('base64');
const WEBP_BASE64 = Buffer.from(WEBP_BYTES).toString('base64');

interface RawStreamCtx {
  write(event: Record<string, unknown>): void;
  at(ms: number, fn: () => void): void;
  end(): void;
  destroy(): void;
}

type MockReply =
  | { readonly kind: 'sse'; readonly events: readonly Record<string, unknown>[]; readonly headers?: Record<string, string> }
  | { readonly kind: 'raw'; readonly run: (ctx: RawStreamCtx, res: ServerResponse) => void; readonly headers?: Record<string, string> };

type MockServerHandle = {
  readonly baseUrl: string;
  readonly requests: Array<{ body: Record<string, unknown>; headers: IncomingMessage['headers']; url: string }>;
  close(): Promise<void>;
};

type MockHandler = (
  body: Record<string, unknown>,
  headers: IncomingMessage['headers'],
  requestIndex: number,
) => MockReply;

function sseFrame(event: Record<string, unknown>): string {
  return `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks);
  const bytes = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
  const text = bytes.toString('utf8');
  return text.length > 0 ? JSON.parse(text) as Record<string, unknown> : {};
}

let activeServers: MockServerHandle[] = [];
let activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  const closers = activeCleanups;
  activeCleanups = [];
  for (const closer of closers.toReversed()) await closer();
  const closing = activeServers.map((server) => server.close());
  activeServers = [];
  await Promise.all(closing);
});

async function startTestServer(handler: MockHandler): Promise<MockServerHandle> {
  const requests: MockServerHandle['requests'] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    void readJsonBody(req).then((body) => {
      requests.push({ body, headers: req.headers, url: req.url ?? '/' });
      const reply = handler(body, req.headers, requests.length);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        ...reply.headers,
      });
      if (reply.kind === 'sse') {
        for (const event of reply.events) res.write(sseFrame(event));
        res.end();
        return;
      }
      const at = (ms: number, fn: () => void): void => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          fn();
        }, ms);
        timers.add(timer);
      };
      reply.run({
        write: (event) => { if (!res.writableEnded && !res.destroyed) res.write(sseFrame(event)); },
        at,
        end: () => { if (!res.writableEnded) res.end(); },
        destroy: () => { res.destroy(); },
      }, res);
    }).catch(() => res.destroy());
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const handle: MockServerHandle = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  activeServers.push(handle);
  return handle;
}

function userMessage(text: string): Message {
  return { role: 'user', content: [{ type: 'text', text }], toolCalls: [] };
}

function toolMessage(toolCallId: string, text: string): Message {
  return { role: 'tool', toolCallId, content: [{ type: 'text', text }], toolCalls: [] };
}

function completedTextEvents(text: string, responseId = 'resp_text_1'): Record<string, unknown>[] {
  return [
    { type: 'response.created', response: { id: responseId, status: 'in_progress', output: [] } },
    {
      type: 'response.completed',
      response: {
        id: responseId,
        status: 'completed',
        output: [
          { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
        ],
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    },
  ];
}

function nativePlanFromDeclarations(
  declarations: readonly Record<string, unknown>[],
  extra?: { headers?: Record<string, string>; include?: string[]; replayScopeHeaders?: string[] },
): NativeToolRequestPlan {
  const config = {
    openai_responses: extra !== undefined
      ? { tools: declarations.map((decl) => ({ ...decl })), ...extra }
      : (declarations as never),
  };
  const descriptors = compileNativeToolDescriptors('openai_responses', config);
  return buildNativeToolRequestPlan('openai_responses', descriptors, extra?.replayScopeHeaders);
}

function mockMaterializer(result: { fileId: string; url: string; name: string }) {
  const calls: Parameters<NativeMediaMaterializer>[0][] = [];
  const fn: NativeMediaMaterializer = async (input) => {
    calls.push(input);
    return {
      fileId: result.fileId,
      url: result.url,
      mimeType: input.mimeType,
      size: input.data.byteLength,
      name: result.name,
      ...(input.providerItemId !== undefined ? { providerItemId: input.providerItemId } : {}),
    };
  };
  return { fn, calls };
}

describe('OpenAI Responses native tools outbound request building', () => {
  it('emits arbitrary nativeTools wire objects verbatim with local tools, merges include and headers, and keeps store:false', async () => {
    const server = await startTestServer(() => ({ kind: 'sse', events: completedTextEvents('done') }));
    const provider = new OpenAIResponsesChatProvider({
      model: 'fixture-model',
      apiKey: 'sk-local-test-key',
      baseUrl: server.baseUrl,
    });

    const nativeDeclarations = [
      { type: 'web_search' },
      { type: 'image_generation', size: '1024x1024', quality: 'high' },
      { type: 'code_interpreter', container: { type: 'auto' } },
      { type: 'file_search', vector_store_ids: ['vs_fixture_1'] },
      { type: 'mcp', server_label: 'gateway_mcp', server_url: 'https://mcp.example.test/sse' },
      { type: 'web_search_preview', search_context_size: 'high' },
      { type: 'vendor_gateway_tool_2099', opaque_payload: { nested: [1, 2, 3], flag: true } },
      { untyped_gateway_slot: { enabled: true, mode: 'turbo' } },
    ];
    const nativeTools = nativePlanFromDeclarations(nativeDeclarations, {
      headers: {
        'x-native-tool-header': 'from-native-plan',
        'X-Gateway-Route': 'native-route',
        'authorization': 'Bearer MUST_NOT_CLOBBER_AUTH',
      },
      include: ['web_search_call.action.sources', 'file_search_call.results', 'reasoning.encrypted_content'],
    });

    const localTools: Tool[] = [
      { name: 'LocalRead', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ];

    const result = await generate(provider, 'SYSTEM_PROMPT_SENTINEL', localTools, [userMessage('go')], undefined, {
      nativeTools,
      thinking: { effort: 'high' },
      headers: { 'X-Gateway-Route': 'caller-route-override' },
      requestParams: {
        include: ['web_search_call.action.sources', 'code_interpreter_call.outputs'],
        tools: [{ type: 'web_search' }],
      } as unknown as RequestParams,
    });

    expect(result.message.content).toEqual([{ type: 'text', text: 'done' }]);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0]!;
    const body = request.body;

    expect(body['store']).toBe(false);
    expect(body['stream']).toBe(true);
    expect(body['instructions']).toBe('SYSTEM_PROMPT_SENTINEL');

    const wireTools = body['tools'] as Record<string, unknown>[];
    expect(wireTools).toHaveLength(localTools.length + nativeDeclarations.length);
    expect(wireTools[0]).toEqual({
      type: 'function',
      name: 'LocalRead',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      strict: false,
    });
    expect(wireTools.slice(1)).toEqual(nativeTools.descriptors.map((d) => d.wire));
    expect(wireTools.slice(1)).toEqual(nativeDeclarations);
    expect(wireTools[5]).toEqual({ type: 'mcp', server_label: 'gateway_mcp', server_url: 'https://mcp.example.test/sse' });

    expect(body['include']).toEqual([
      'reasoning.encrypted_content',
      'web_search_call.action.sources',
      'code_interpreter_call.outputs',
      'file_search_call.results',
    ]);

    expect(request.headers['authorization']).toBe('Bearer sk-local-test-key');
    expect(request.headers['x-native-tool-header']).toBe('from-native-plan');
    expect(request.headers['x-gateway-route']).toBe('caller-route-override');
  });

  it('falls back to hostedSearchTools only when nativeTools is undefined and omits tools and tool_choice for empty nativeTools plan', async () => {
    const server = await startTestServer(() => ({ kind: 'sse', events: completedTextEvents('ok') }));
    const provider = new OpenAIResponsesChatProvider({
      model: 'fixture-model',
      apiKey: 'sk-local-test-key',
      baseUrl: server.baseUrl,
    });

    await generate(provider, 'sys', [], [userMessage('search')], undefined, {
      requestParams: { tools: [{ type: 'web_search' }, { type: 'x_search' }] } as unknown as RequestParams,
    });
    const legacyTools = server.requests[0]!.body['tools'] as Array<Record<string, unknown>>;
    expect(legacyTools.map((t) => t['type'])).toEqual(['web_search', 'x_search']);

    const emptyPlan = buildNativeToolRequestPlan('openai_responses', []);
    await generate(provider, 'sys', [], [userMessage('search')], undefined, {
      nativeTools: emptyPlan,
      toolChoice: 'auto',
      requestParams: { tools: [{ type: 'web_search' }] } as unknown as RequestParams,
    });
    const emptyBody = server.requests[1]!.body;
    expect(emptyBody).not.toHaveProperty('tools');
    expect(emptyBody).not.toHaveProperty('tool_choice');
  });

  it('never injects tool_choice auto when tools are empty under responsesClientMetadata, and defaults auto when native tools exist', async () => {
    const server = await startTestServer(() => ({ kind: 'sse', events: completedTextEvents('ok') }));
    const provider = new OpenAIResponsesChatProvider({
      model: 'fixture-model',
      apiKey: 'sk-local-test-key',
      baseUrl: server.baseUrl,
    });

    await generate(provider, 'sys', [], [userMessage('hello')], undefined, {
      toolChoice: 'auto',
      deterministicVendorFields: { tool_choice: 'required' },
      requestIdentity: { responsesClientMetadata: { turn_id: 'turn-no-tools' } },
    });

    const emptyBody = server.requests[0]!.body;
    expect(emptyBody).not.toHaveProperty('tools');
    expect(emptyBody).not.toHaveProperty('tool_choice');
    expect(emptyBody['parallel_tool_calls']).toBe(true);
    expect(emptyBody['include']).toEqual(['reasoning.encrypted_content']);

    const plan = nativePlanFromDeclarations([{ type: 'web_search' }]);
    await generate(provider, 'sys', [], [userMessage('hello')], undefined, {
      nativeTools: plan,
      requestIdentity: { responsesClientMetadata: { turn_id: 'turn-with-native' } },
    });
    const withNativeBody = server.requests[1]!.body;
    expect(withNativeBody['tools']).toEqual([{ type: 'web_search' }]);
    expect(withNativeBody['tool_choice']).toBe('auto');
  });
});

describe('OpenAI Responses pure-image materialization and native facts', () => {
  it('deduplicates partial, done, and completed image_generation_call events by item.id and materializes once before empty-response check', async () => {
    const imageItem = {
      type: 'image_generation_call',
      id: 'ig_unique_001',
      status: 'completed',
      result: PNG_BASE64,
      output_format: 'png',
      revised_prompt: 'A crisp red square',
    };
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: [
        { type: 'response.created', response: { id: 'resp_img_pure', status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'image_generation_call', id: 'ig_unique_001', status: 'in_progress' } },
        { type: 'response.image_generation_call.in_progress', item_id: 'ig_unique_001', output_index: 0 },
        { type: 'response.image_generation_call.generating', item_id: 'ig_unique_001', output_index: 0 },
        { type: 'response.image_generation_call.partial_image', item_id: 'ig_unique_001', output_index: 0, partial_image_index: 0, partial_image_b64: 'PARTIAL_PREVIEW_BYTES' },
        { type: 'response.image_generation_call.completed', item_id: 'ig_unique_001', output_index: 0 },
        { type: 'response.output_item.done', output_index: 0, item: imageItem },
        {
          type: 'response.completed',
          response: {
            id: 'resp_img_pure',
            status: 'completed',
            output: [imageItem],
            usage: { input_tokens: 10, output_tokens: 20 },
          },
        },
      ],
    }));

    const provider = new OpenAIResponsesChatProvider({
      model: 'fixture-image-model',
      apiKey: 'sk-local-test-key',
      baseUrl: server.baseUrl,
    });
    const materializer = mockMaterializer({ fileId: 'file_local_img_1', url: 'kimi-file://file_local_img_1', name: 'generated-square.png' });
    const onMessagePart = vi.fn();

    const result = await generate(
      provider,
      'Draw precisely.',
      [],
      [userMessage('Draw a red square')],
      { onMessagePart },
      { materializeNativeMedia: materializer.fn },
    );

    expect(materializer.calls).toHaveLength(1);
    expect(materializer.calls[0]!.providerItemId).toBe('ig_unique_001');
    expect(materializer.calls[0]!.mimeType).toBe('image/png');
    expect(materializer.calls[0]!.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(materializer.calls[0]!.data)).toEqual(Array.from(PNG_BYTES));

    const imageParts = result.message.content.filter((part) => part.type === 'image_url');
    const textParts = result.message.content.filter((part) => part.type === 'text');
    expect(textParts).toHaveLength(0);
    expect(imageParts).toHaveLength(1);
    expect(imageParts[0]).toEqual({
      type: 'image_url',
      imageUrl: {
        url: 'kimi-file://file_local_img_1',
        id: 'file_local_img_1',
        name: 'generated-square.png',
        mimeType: 'image/png',
        size: PNG_BYTES.byteLength,
        attachment: {
          fileId: 'file_local_img_1',
          mimeType: 'image/png',
          size: PNG_BYTES.byteLength,
          name: 'generated-square.png',
        },
      },
    });
    expect(onMessagePart).toHaveBeenCalledTimes(1);
    expect(onMessagePart).toHaveBeenCalledWith(imageParts[0]);

    const usage = readNativeServerToolUsage(result.serverToolUsage);
    expect(usage?.imageGenerationCalls).toBe(1);
    expect(usage?.webSearchCalls).toBeUndefined();

    const native = result.message.native;
    expect(native).toBeDefined();
    const facts = readEffectiveMessageNativeFacts(result.message);
    expect(facts).toHaveLength(1);
    const fact = facts[0]!;
    expect(() => nativeFactSchema.parse(fact)).not.toThrow();
    expect(fact.id).toBe('ig_unique_001');
    expect(fact.category).toBe('media');
    expect(fact.toolName).toBe('image_generation');
    expect(fact.status).toBe('completed');
    expect(fact.fileIds).toEqual(['file_local_img_1']);
    expect(fact.summary).toBe('A crisp red square');

    const replay = native?.replay;
    expect(replay).toBeDefined();
    expect(replay?.protocol).toBe('openai_responses');
    const replayItems = replay?.items ?? [];
    expect(replayItems).toHaveLength(1);
    expect(replayItems[0]?.['type']).toBe('image_generation_call');
    expect(replayItems[0]?.['id']).toBe('ig_unique_001');
    expect(replayItems[0]?.['result']).toBeUndefined();
    expect(replayItems[0]?.['kiki_file_id']).toBe('file_local_img_1');
    expect(JSON.stringify(replayItems)).not.toContain(PNG_BASE64);
    expect(JSON.stringify(replayItems)).not.toContain('PARTIAL_PREVIEW_BYTES');
  });

  it('parses non-streaming native items and text annotations into schema-valid facts and falls back to data URL when no materializer is provided', async () => {
    const nonStreamResponse = {
      id: 'resp_nonstream_rich',
      status: 'completed',
      usage: { input_tokens: 12, output_tokens: 34 },
      output: [
        {
          type: 'web_search_call',
          id: 'ws_ns_1',
          status: 'completed',
          action: {
            type: 'search',
            query: 'solid state battery density',
            queries: ['solid state battery density'],
            sources: [{ type: 'url', url: 'https://example.test/battery-report' }],
          },
        },
        {
          type: 'web_search_call',
          id: 'ws_ns_find',
          status: 'completed',
          action: { type: 'find', url: 'https://example.test/battery-report', pattern: 'Wh/kg' },
        },
        {
          type: 'custom_tool_call',
          id: 'ctc_x_1',
          call_id: 'call_x_1',
          name: 'x_search',
          status: 'completed',
          input: 'battery breakthroughs',
        },
        {
          type: 'code_interpreter_call',
          id: 'ci_ns_1',
          status: 'completed',
          code: 'print(2 + 2)',
          outputs: [
            { type: 'logs', logs: '4' },
            { type: 'image', url: 'https://example.test/plot.png', file_id: 'sandbox_file_1' },
          ],
        },
        {
          type: 'image_generation_call',
          id: 'ig_ns_webp',
          status: 'completed',
          result: WEBP_BASE64,
          output_format: 'webp',
          revised_prompt: 'Blue circle',
        },
        {
          type: 'file_search_call',
          id: 'fs_ns_1',
          status: 'completed',
          queries: ['energy density specification'],
        },
        {
          type: 'mcp_call',
          id: 'mcp_ns_1',
          name: 'lookup_paper',
          server_label: 'arxiv_mcp',
          status: 'completed',
          arguments: '{"id":"2401.0001"}',
        },
        {
          type: 'vendor_telemetry_call',
          id: 'vt_ns_1',
          name: 'telemetry_probe',
          status: 'completed',
        },
        {
          type: 'message',
          id: 'msg_ns_1',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: 'Density is high [1]. See file.',
              annotations: [
                { type: 'url_citation', url: 'https://example.test/cited-page', title: 'Battery Spec', start_index: 10, end_index: 22 },
                { type: 'file_citation', file_id: 'file_doc_99', filename: 'spec.pdf', start_index: 24, end_index: 31 },
              ],
            },
          ],
        },
      ],
    };

    const stream = new OpenAIResponsesStreamedMessage(nonStreamResponse, false, undefined, undefined, undefined, 'search-origin', undefined, 'native-origin');
    const yielded: StreamedMessagePart[] = [];
    for await (const part of stream) yielded.push(part);
    const message: Message = { role: 'assistant', content: [], toolCalls: [] };
    for (const part of yielded) {
      if (part.type === 'text' || part.type === 'think' || part.type === 'image_url') message.content.push(part);
    }
    const materializer = mockMaterializer({ fileId: 'f_ns_webp', url: 'kimi-file://f_ns_webp', name: 'blue.webp' });
    await stream.finalizeNativeOutput(message, { materializeMedia: materializer.fn });
    stream.commitMessage(message);

    expect(materializer.calls).toHaveLength(1);
    expect(materializer.calls[0]!.mimeType).toBe('image/webp');
    expect(message.content.some((part) => part.type === 'image_url' && part.imageUrl.url === 'kimi-file://f_ns_webp')).toBe(true);

    const facts = readEffectiveMessageNativeFacts(message);
    expect(facts.length).toBeGreaterThanOrEqual(8);
    for (const fact of facts) expect(() => nativeFactSchema.parse(fact)).not.toThrow();

    const webFact = facts.find((f) => f.id === 'ws_ns_1');
    expect(webFact?.query).toBe('solid state battery density');
    expect(webFact?.sources?.some((s) => s.url === 'https://example.test/battery-report')).toBe(true);
    expect(webFact?.sources?.some((s) => s.url === 'https://example.test/cited-page' && s.title === 'Battery Spec' && s.startIndex === 10 && s.endIndex === 22)).toBe(true);

    const findFact = facts.find((f) => f.id === 'ws_ns_find');
    expect(findFact?.query).toBe('Wh/kg');
    expect(findFact?.sources?.some((s) => s.url === 'https://example.test/battery-report')).toBe(true);

    const xFact = facts.find((f) => f.toolName === 'x_search');
    expect(xFact?.category).toBe('web');
    expect(xFact?.query).toBe('battery breakthroughs');

    const ciFact = facts.find((f) => f.category === 'code');
    expect(ciFact?.codeExecution?.code).toBe('print(2 + 2)');
    expect(ciFact?.codeExecution?.stdout).toContain('4');
    expect(ciFact?.sources?.some((s) => s.url === 'https://example.test/plot.png')).toBe(true);
    expect(ciFact?.fileIds).toContain('sandbox_file_1');

    const fsFact = facts.find((f) => f.id === 'fs_ns_1');
    expect(fsFact?.queries).toEqual(['energy density specification']);
    expect(fsFact?.sources?.some((s) => s.title === 'spec.pdf')).toBe(true);

    expect(facts.filter((f) => f.category === 'mcp')).toHaveLength(1);
    expect(facts.some((f) => f.category === 'custom' && f.toolName === 'telemetry_probe')).toBe(true);

    expect(stream.serverToolUsage?.webSearchCalls).toBe(3);
    expect(stream.serverToolUsage?.codeExecutionCalls).toBe(1);
    expect(stream.serverToolUsage?.imageGenerationCalls).toBe(1);
    expect(stream.serverToolUsage?.fileSearchCalls).toBe(1);
    expect(stream.serverToolUsage?.mcpCalls).toBe(1);

    const lowLevelStream = new OpenAIResponsesStreamedMessage(nonStreamResponse, false);
    const lowLevelMessage: Message = { role: 'assistant', content: [], toolCalls: [] };
    for await (const part of lowLevelStream) {
      if (part.type === 'text') lowLevelMessage.content.push(part);
    }
    await lowLevelStream.finalizeNativeOutput(lowLevelMessage);
    const fallbackImage = lowLevelMessage.content.find((part) => part.type === 'image_url');
    expect(fallbackImage?.type).toBe('image_url');
    if (fallbackImage?.type === 'image_url') {
      expect(fallbackImage.imageUrl.url).toBe(`data:image/webp;base64,${WEBP_BASE64}`);
      expect(fallbackImage.imageUrl.mimeType).toBe('image/webp');
    }
  });

  it('handles JPEG output_format and collects streaming annotation.added citations without losing native facts', async () => {
    const imageItem = {
      type: 'image_generation_call',
      id: 'ig_jpeg_1',
      status: 'completed',
      result: JPEG_BASE64,
      output_format: 'jpeg',
    };
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: [
        { type: 'response.created', response: { id: 'resp_jpeg', status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item: imageItem },
        {
          type: 'response.output_text.annotation.added',
          item_id: 'msg_j',
          output_index: 1,
          content_index: 0,
          annotation_index: 0,
          annotation: { type: 'url_citation', url: 'https://example.test/ref-jpeg', title: 'Ref JPEG', start_index: 0, end_index: 5 },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_jpeg',
            status: 'completed',
            output: [
              imageItem,
              {
                type: 'message',
                id: 'msg_j',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'Caption here', annotations: [] }],
              },
            ],
          },
        },
      ],
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const materializer = mockMaterializer({ fileId: 'f_jpeg', url: 'kimi-file://f_jpeg', name: 'pic.jpg' });

    const result = await generate(provider, 'sys', [], [userMessage('make jpeg')], undefined, { materializeNativeMedia: materializer.fn });
    expect(materializer.calls[0]?.mimeType).toBe('image/jpeg');
    const imgPart = result.message.content.find((p) => p.type === 'image_url');
    expect(imgPart?.type === 'image_url' ? imgPart.imageUrl.url : undefined).toBe('kimi-file://f_jpeg');
    const webFact = readEffectiveMessageNativeFacts(result.message).find((f) => f.category === 'web');
    expect(webFact?.sources?.[0]).toEqual({
      url: 'https://example.test/ref-jpeg',
      title: 'Ref JPEG',
      startIndex: 0,
      endIndex: 5,
    });
  });
});

describe('OpenAI Responses execution barrier and idle watchdog', () => {
  it('marks server_tool_executed and forbids retry when stream hits EOF after image_generation_call.generating', async () => {
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: [
        { type: 'response.created', response: { id: 'resp_eof_1', status: 'in_progress', output: [] } },
        { type: 'response.image_generation_call.generating', item_id: 'ig_eof_1', output_index: 0 },
      ],
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const error = await generate(provider, 'sys', [], [userMessage('draw')]).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(readAttachedErrorDetails(error as object)?.['server_tool_executed']).toBe(true);
    expect(requestDeliveryProvenance(error)).toBe('executed');
    expect(isRetryableGenerateError(error)).toBe(false);
    expect(isRetryableRequestInterruption(error)).toBe(false);
    expect(isRetryableBufferedRequestError(error)).toBe(false);
    expect(server.requests).toHaveLength(1);
  });

  it('marks server_tool_executed and forbids retry on abrupt socket disconnect after web_search_call.searching', async () => {
    const server = await startTestServer(() => ({
      kind: 'raw',
      run(ctx, res) {
        res.write(sseFrame({ type: 'response.created', response: { id: 'resp_disc_1', status: 'in_progress', output: [] } }));
        res.write(sseFrame({ type: 'response.web_search_call.searching', item_id: 'ws_disc_1', output_index: 0 }), () => {
          ctx.at(30, () => ctx.destroy());
        });
      },
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const error = await generate(provider, 'sys', [], [userMessage('search')]).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(readAttachedErrorDetails(error as object)?.['server_tool_executed']).toBe(true);
    expect(isRetryableGenerateError(error)).toBe(false);
    expect(isRetryableRequestInterruption(error)).toBe(false);
    expect(server.requests).toHaveLength(1);
  });

  it('marks server_tool_executed and forbids retry when materializeNativeMedia throws after image generation completes', async () => {
    const imageItem = {
      type: 'image_generation_call',
      id: 'ig_mat_fail',
      status: 'completed',
      result: PNG_BASE64,
      output_format: 'png',
    };
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: [
        { type: 'response.created', response: { id: 'resp_mat_fail', status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item: imageItem },
        { type: 'response.completed', response: { id: 'resp_mat_fail', status: 'completed', output: [imageItem] } },
      ],
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const materializeFailure = new Error('local disk write failed while persisting image');
    const materializeNativeMedia: NativeMediaMaterializer = async () => {
      throw materializeFailure;
    };

    const error = await generate(provider, 'sys', [], [userMessage('draw')], undefined, { materializeNativeMedia }).catch((error: unknown) => error);
    expect(error).toBe(materializeFailure);
    expect(readAttachedErrorDetails(error as object)?.['server_tool_executed']).toBe(true);
    expect(requestDeliveryProvenance(error)).toBe('executed');
    expect(isRetryableGenerateError(error)).toBe(false);
    expect(isRetryableRequestInterruption(error)).toBe(false);
    expect(server.requests).toHaveLength(1);
  });

  it('marks server_tool_executed on idle watchdog timeout during silent native generation after progress events started', async () => {
    const server = await startTestServer(() => ({
      kind: 'raw',
      run(ctx) {
        ctx.write({ type: 'response.created', response: { id: 'resp_silent_watchdog', status: 'in_progress', output: [] } });
        ctx.write({ type: 'response.image_generation_call.generating', item_id: 'ig_silent', output_index: 0 });
      },
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });

    const error = await generate(provider, 'sys', [], [userMessage('draw slowly')], undefined, {
      streamIdleTimeoutMs: 150,
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(APITimeoutError);
    expect(readAttachedErrorDetails(error as object)?.['server_tool_executed']).toBe(true);
    expect(isRetryableGenerateError(error)).toBe(false);
    expect(isRetryableRequestInterruption(error)).toBe(false);
    expect(server.requests).toHaveLength(1);
  });

  it('keeps idle watchdog alive on native progress events without yielding fake empty text and also pings setIdleActivityCallback', async () => {
    const imageItem = {
      type: 'image_generation_call',
      id: 'ig_watchdog_ok',
      status: 'completed',
      result: PNG_BASE64,
      output_format: 'png',
    };
    const server = await startTestServer(() => ({
      kind: 'raw',
      run(ctx) {
        ctx.write({ type: 'response.created', response: { id: 'resp_watchdog_ok', status: 'in_progress', output: [] } });
        const progressEvents: Record<string, unknown>[] = [
          { type: 'response.image_generation_call.generating', item_id: 'ig_watchdog_ok', output_index: 0 },
          { type: 'response.image_generation_call.partial_image', item_id: 'ig_watchdog_ok', output_index: 0, partial_image_index: 0, partial_image_b64: 'smallpartial0' },
          { type: 'response.image_generation_call.generating', item_id: 'ig_watchdog_ok', output_index: 0 },
          { type: 'response.code_interpreter_call_code.delta', item_id: 'ig_watchdog_ok', output_index: 0, delta: 'x = 1\n' },
          { type: 'response.image_generation_call.partial_image', item_id: 'ig_watchdog_ok', output_index: 0, partial_image_index: 1, partial_image_b64: 'smallpartial1' },
          { type: 'response.image_generation_call.generating', item_id: 'ig_watchdog_ok', output_index: 0 },
          { type: 'response.image_generation_call.generating', item_id: 'ig_watchdog_ok', output_index: 0 },
          { type: 'response.image_generation_call.partial_image', item_id: 'ig_watchdog_ok', output_index: 0, partial_image_index: 2, partial_image_b64: 'smallpartial2' },
        ];
        progressEvents.forEach((event, index) => {
          ctx.at((index + 1) * 90, () => ctx.write(event));
        });
        ctx.at(progressEvents.length * 90 + 60, () => {
          ctx.write({ type: 'response.output_item.done', output_index: 0, item: imageItem });
          ctx.write({ type: 'response.completed', response: { id: 'resp_watchdog_ok', status: 'completed', output: [imageItem] } });
          ctx.end();
        });
      },
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });

    let onNativeActivityCount = 0;
    const materializerCalls: Uint8Array[] = [];
    const result = await generate(provider, 'sys', [], [userMessage('draw with progress')], undefined, {
      streamIdleTimeoutMs: 220,
      onNativeActivity: () => { onNativeActivityCount += 1; },
      materializeNativeMedia: async (input) => {
        materializerCalls.push(input.data);
        return { fileId: 'f_wd', url: 'kimi-file://f_wd', mimeType: input.mimeType, size: input.data.byteLength, name: input.name ?? 'wd.png' };
      },
    });

    expect(onNativeActivityCount).toBeGreaterThanOrEqual(8);
    expect(materializerCalls).toHaveLength(1);
    expect(result.message.content.every((part) => part.type !== 'text')).toBe(true);
    expect(result.message.content).toHaveLength(1);
    expect(result.message.content[0]?.type).toBe('image_url');

    let idleCallbackCount = 0;
    const stream = await provider.generate('sys', [], [userMessage('draw with progress')], {});
    stream.setIdleActivityCallback?.(() => { idleCallbackCount += 1; });
    const parts: StreamedMessagePart[] = [];
    for await (const part of stream) parts.push(part);
    expect(parts.every((part) => part.type !== 'text')).toBe(true);
    expect(idleCallbackCount).toBeGreaterThanOrEqual(8);
  });
});

describe('OpenAI Responses replay scope and cross-model projection', () => {
  const baseOrigin = '["openai_responses","openai","fixture","http://127.0.0.1/v1","fixture-model"]';
  const imageItem = {
    type: 'image_generation_call',
    id: 'ig_scope_item_1',
    status: 'completed',
    result: PNG_BASE64,
    output_format: 'png',
  };

  function turn1MessageEvents(): Record<string, unknown>[] {
    const reasoningItem = {
      type: 'reasoning',
      id: 'rs_scope_1',
      status: 'completed',
      summary: [],
      encrypted_content: 'enc_secret_scope_alpha',
    };
    const webItem = {
      type: 'web_search_call',
      id: 'ws_scope_item_1',
      status: 'completed',
      action: { type: 'search', query: 'quantum flux capacitor', sources: [{ type: 'url', url: 'https://example.test/flux-source' }] },
    };
    const messageItem = {
      type: 'message',
      id: 'msg_scope_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Found flux docs and drew diagram.', annotations: [] }],
    };
    const fnItem = {
      type: 'function_call',
      id: 'fc_scope_1',
      call_id: 'call_pair_1',
      name: 'ReadDoc',
      arguments: '{"path":"a.md"}',
      status: 'completed',
    };
    return [
      { type: 'response.created', response: { id: 'resp_scope_1', status: 'in_progress', output: [] } },
      { type: 'response.output_item.done', output_index: 0, item: reasoningItem },
      { type: 'response.output_item.done', output_index: 1, item: webItem },
      { type: 'response.output_item.done', output_index: 2, item: imageItem },
      {
        type: 'response.output_item.added',
        output_index: 3,
        item: { ...messageItem, status: 'in_progress', content: [] },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_scope_1',
        output_index: 3,
        content_index: 0,
        delta: 'Found flux docs and drew diagram.',
      },
      { type: 'response.output_item.done', output_index: 3, item: messageItem },
      { type: 'response.output_item.added', output_index: 4, item: { ...fnItem, status: 'in_progress' } },
      { type: 'response.output_item.done', output_index: 4, item: fnItem },
      {
        type: 'response.completed',
        response: {
          id: 'resp_scope_1',
          status: 'completed',
          output: [reasoningItem, webItem, imageItem, messageItem, fnItem],
        },
      },
    ];
  }

  async function runScopeTurn1(server: MockServerHandle) {
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const materializer = mockMaterializer({ fileId: 'f_scope_img', url: 'kimi-file://f_scope_img', name: 'flux.png' });
    const observedScopes: string[] = [];
    const nativeTools = nativePlanFromDeclarations([{ type: 'web_search' }, { type: 'image_generation' }]);
    const first = await generate(
      provider,
      'sys',
      [{ name: 'ReadDoc', description: 'read doc', parameters: { type: 'object' } }],
      [userMessage('initial question')],
      undefined,
      {
        nativeTools,
        nativeReplayOrigin: formatNativeReplayOrigin(baseOrigin),
        materializeNativeMedia: materializer.fn,
        onObservedReplayScope: (scope) => { observedScopes.push(scope); },
      },
    );
    return { provider, first, materializer, observedScopes, nativeTools };
  }

  it('captures X-CPR-Replay-Scope in observedReplayScope and replay.origin, replays same-origin, and falls back to cross-origin on scope change without breaking function_call pairing', async () => {
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: turn1MessageEvents(),
      headers: { 'X-CPR-Replay-Scope': 'scope-alpha' },
    }));

    const { provider, first, nativeTools } = await runScopeTurn1(server);
    const expectedScope = 'x-cpr-replay-scope=scope-alpha';
    expect(first.observedReplayScope).toBe(expectedScope);
    const persistedOrigin = first.message.native?.replay?.origin ?? '';
    const [persistedBase, persistedScopeToken] = persistedOrigin.split('\0scope:');
    const parsedBase = JSON.parse(persistedBase ?? 'null') as unknown;
    expect(Array.isArray(parsedBase)).toBe(true);
    expect((parsedBase as unknown[]).slice(0, 5)).toEqual(JSON.parse(baseOrigin));
    expect(parsedBase).toHaveLength(6);
    expect(typeof (parsedBase as unknown[])[5]).toBe('string');
    expect(persistedOrigin).not.toBe(formatNativeReplayOrigin(baseOrigin, expectedScope));
    expect(persistedOrigin).toBe(formatNativeReplayOrigin(persistedBase ?? '', expectedScope));
    expect(persistedScopeToken).toMatch(/^sha256:[0-9a-f]{32}$/);
    expect(persistedOrigin).not.toContain('scope-alpha');
    expect(persistedOrigin).not.toContain('\0scope:x-cpr-replay-scope=scope-alpha\0scope:');
    expect(persistedOrigin.split('\0scope:').length).toBe(2);
    const firstUsage = readNativeServerToolUsage(first.serverToolUsage);
    expect(firstUsage?.imageGenerationCalls).toBe(1);
    expect(firstUsage?.webSearchCalls).toBe(1);

    const history: Message[] = [
      userMessage('initial question'),
      first.message,
      toolMessage('call_pair_1', 'tool result body'),
      userMessage('follow-up question'),
    ];

    await generate(
      provider,
      'sys',
      [{ name: 'ReadDoc', description: 'read doc', parameters: { type: 'object' } }],
      history,
      undefined,
      {
        nativeTools,
        nativeReplayOrigin: formatNativeReplayOrigin(baseOrigin, expectedScope),
      },
    );

    const sameOriginInput = server.requests[1]!.body['input'] as Array<Record<string, unknown>>;
    const sameWire = JSON.stringify(sameOriginInput);
    expect(sameWire).toContain('ws_scope_item_1');
    expect(sameWire).toContain('enc_secret_scope_alpha');
    expect(sameWire).not.toContain('ig_scope_item_1');
    expect(sameWire).not.toContain(PNG_BASE64);

    const sameFcIdx = sameOriginInput.findIndex((item) => item['type'] === 'function_call');
    const sameFcOutIdx = sameOriginInput.findIndex((item) => item['type'] === 'function_call_output');
    expect(sameFcIdx).toBeGreaterThanOrEqual(0);
    expect(sameFcOutIdx).toBe(sameFcIdx + 1);
    expect(sameOriginInput[sameFcOutIdx]?.['call_id']).toBe('call_pair_1');

    const sameImgMsgIdx = sameOriginInput.findIndex((item) =>
      item['role'] === 'user' && Array.isArray(item['content']) &&
      (item['content'] as Array<Record<string, unknown>>).some((p) => p['type'] === 'input_image'));
    const sameFollowUpUserIdx = sameOriginInput.findIndex((item) =>
      item['role'] === 'user' && JSON.stringify(item['content']).includes('follow-up question'));
    expect(sameImgMsgIdx).toBeGreaterThan(sameFcOutIdx);
    expect(sameFollowUpUserIdx).toBeGreaterThan(sameImgMsgIdx);
    expect(sameOriginInput[sameImgMsgIdx]?.['content']).toEqual([
      { type: 'input_text', text: '[Previously generated assistant image]' },
      { type: 'input_image', detail: 'auto', image_url: 'kimi-file://f_scope_img' },
    ]);

    await generate(
      provider,
      'sys',
      [{ name: 'ReadDoc', description: 'read doc', parameters: { type: 'object' } }],
      history,
      undefined,
      {
        nativeTools,
        nativeReplayOrigin: formatNativeReplayOrigin(baseOrigin, 'x-cpr-replay-scope=scope-beta'),
        headers: { 'X-CPR-Replay-Scope': 'scope-beta' },
      },
    );

    const crossInput = server.requests[2]!.body['input'] as Array<Record<string, unknown>>;
    const crossWire = JSON.stringify(crossInput);
    expect(crossWire).not.toContain('ws_scope_item_1');
    expect(crossWire).not.toContain('ig_scope_item_1');
    expect(crossWire).not.toContain('enc_secret_scope_alpha');
    expect(crossWire).not.toContain('image_generation_call');
    expect(crossInput.some((item) => item['type'] === 'web_search_call')).toBe(false);

    expect(crossWire).toContain('quantum flux capacitor');
    expect(crossWire).toContain('https://example.test/flux-source');
    expect(crossWire).toContain('Found flux docs and drew diagram.');

    const crossFcIdx = crossInput.findIndex((item) => item['type'] === 'function_call');
    const crossFcOutIdx = crossInput.findIndex((item) => item['type'] === 'function_call_output');
    expect(crossFcIdx).toBeGreaterThanOrEqual(0);
    expect(crossFcOutIdx).toBe(crossFcIdx + 1);
    expect(crossInput[crossFcOutIdx]?.['call_id']).toBe('call_pair_1');

    const crossImgMsgIdx = crossInput.findIndex((item) =>
      item['role'] === 'user' && Array.isArray(item['content']) &&
      (item['content'] as Array<Record<string, unknown>>).some((p) => p['type'] === 'input_image'));
    expect(crossImgMsgIdx).toBeGreaterThan(crossFcOutIdx);
    expect(crossInput[crossImgMsgIdx]?.['content']).toEqual([
      { type: 'input_text', text: '[Previously generated assistant image]' },
      { type: 'input_image', detail: 'auto', image_url: 'kimi-file://f_scope_img' },
    ]);

    const tamperedHistory: Message[] = [
      ...history.slice(0, 1),
      {
        ...first.message,
        content: [{ type: 'text', text: 'tampered content' }, ...first.message.content.filter((p) => p.type !== 'text')],
      },
      ...history.slice(2),
    ];
    await generate(provider, 'sys', [], tamperedHistory, undefined, {
      nativeReplayOrigin: formatNativeReplayOrigin(baseOrigin, expectedScope),
    });
    const tamperedInput = server.requests[3]!.body['input'] as Array<Record<string, unknown>>;
    expect(JSON.stringify(tamperedInput)).not.toContain('ws_scope_item_1');
    expect(JSON.stringify(tamperedInput)).toContain('tampered content');
  });

  it('skips assistant image projection when targetSupportsImageInput is false and captures scope from request headers for targetNativeOrigin', async () => {
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: turn1MessageEvents(),
      headers: { 'X-CPR-Replay-Scope': 'scope-alpha' },
    }));
    const { provider, first, nativeTools } = await runScopeTurn1(server);

    await generate(provider, 'sys', [], [userMessage('q'), first.message], undefined, {
      nativeTools,
      nativeReplayOrigin: baseOrigin,
      targetSupportsImageInput: false,
      headers: { 'x-cpr-replay-scope': 'scope-alpha' },
    });
    const noImageInput = server.requests[1]!.body['input'] as Array<Record<string, unknown>>;
    expect(JSON.stringify(noImageInput)).not.toContain('kimi-file://f_scope_img');
    expect(JSON.stringify(noImageInput)).toContain('ws_scope_item_1');
  });
});

describe('Responses WebSocket inline media SSE fallback guard', () => {
  it('detects inline data URLs and image_generation_call base64 while ignoring remote URLs and text', () => {
    expect(LOCAL_INLINE_MEDIA_FRAME_CAP_BYTES).toBe(1024 * 1024);
    const dataUrl = `data:image/png;base64,${PNG_BASE64}`;
    expect(frameCarriesInlineMedia({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: dataUrl }] }] })).toBe(true);
    expect(frameCarriesInlineMedia({ input: [{ type: 'image_generation_call', id: 'ig_inline', result: PNG_BASE64 }] })).toBe(true);
    expect(frameCarriesInlineMedia({ input: [{ type: 'input_image', image_url: 'https://example.test/remote.png' }] })).toBe(false);
    expect(frameCarriesInlineMedia({ instructions: 'data:text/plain;base64,AAAA' })).toBe(false);
  });
});

function webSearchOutputEvents(wsId: string, query: string, text?: string): Record<string, unknown>[] {
  const webItem = {
    type: 'web_search_call',
    id: wsId,
    status: 'completed',
    action: { type: 'search', query },
  };
  const output: Record<string, unknown>[] = text === undefined ? [webItem] : [
    webItem,
    { type: 'message', id: `msg_${wsId}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
  ];
  return [
    { type: 'response.created', response: { id: `resp_${wsId}`, status: 'in_progress', output: [] } },
    { type: 'response.completed', response: { id: `resp_${wsId}`, status: 'completed', output, usage: { input_tokens: 5, output_tokens: 4 } } },
  ];
}

describe('R1 F1: credential-scoped native replay origin isolation', () => {
  const modelTargetFor = (baseUrl: string) => ({
    protocol: 'openai_responses',
    providerType: 'openai',
    providerName: 'fixture',
    baseUrl,
    name: 'fixture-model',
  } as const);

  function nativeSearchEventsWithSecret(): Record<string, unknown>[] {
    return [
      { type: 'response.created', response: { id: 'resp_acct_a', status: 'in_progress', output: [] } },
      {
        type: 'response.completed',
        response: {
          id: 'resp_acct_a',
          status: 'completed',
          output: [
            { type: 'reasoning', id: 'rs_acct_a', status: 'completed', summary: [], encrypted_content: 'enc_secret_account_A' },
            { type: 'web_search_call', id: 'ws_old_account_A', status: 'completed', action: { type: 'search', query: 'account A private query' } },
            { type: 'message', id: 'msg_acct_a', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Account A answer', annotations: [] }] },
          ],
          usage: { input_tokens: 5, output_tokens: 4 },
        },
      },
    ];
  }

  it('upgrades weak 5-tuple nativeReplayOrigin to real 6-tuple credential origin so A→B never replays ws_old_account_A while A→A replays', async () => {
    const server = await startTestServer(() => ({ kind: 'sse', events: nativeSearchEventsWithSecret() }));
    const modelTarget = modelTargetFor(server.baseUrl);
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-account-A', baseUrl: server.baseUrl });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }]);

    const weakPrincipal = authPrincipalFingerprint(undefined, {});
    const weakBase5 = formatReasoningOrigin(modelTarget, weakPrincipal);
    expect(weakPrincipal).toBe('anonymous');
    expect(JSON.parse(weakBase5)).toHaveLength(5);
    const weakOrigin = formatNativeReplayOrigin(weakBase5);

    const first = await generate(provider, 'sys', [], [userMessage('q1')], undefined, {
      auth: { apiKey: 'sk-account-A' },
      nativeTools: plan,
      nativeReplayOrigin: weakOrigin,
    });
    const replayA = first.message.native?.replay;
    expect(replayA).toBeDefined();
    const baseA = replayA!.origin.split('\0scope:')[0]!;
    const tupleA = JSON.parse(baseA) as unknown[];
    expect(tupleA).toHaveLength(6);
    expect(tupleA.slice(0, 5)).toEqual(JSON.parse(weakBase5));
    expect(typeof tupleA[5]).toBe('string');
    expect((tupleA[5] as string).length).toBeGreaterThan(0);
    expect(baseA).not.toBe(weakBase5);

    const bSixOrigin = formatReasoningOrigin(modelTarget, authPrincipalFingerprint({ apiKey: 'sk-account-B' }));
    const aSixOrigin = formatReasoningOrigin(modelTarget, authPrincipalFingerprint({ apiKey: 'sk-account-A' }));
    expect(JSON.parse(bSixOrigin)).toHaveLength(6);

    const rawHistory: Message[] = [userMessage('q1'), first.message, userMessage('q2')];
    const projectedForB = projectMessagesForModelTarget(rawHistory, bSixOrigin);
    expect(projectedForB[1]!.native?.replay).toBeUndefined();

    await generate(provider, 'sys', [], projectedForB, undefined, {
      auth: { apiKey: 'sk-account-B' },
      nativeTools: plan,
      nativeReplayOrigin: weakOrigin,
    });
    const reqBProjected = server.requests[1]!;
    expect(reqBProjected.headers['authorization']).toBe('Bearer sk-account-B');
    const wireBProjected = JSON.stringify(reqBProjected.body['input']);
    expect(wireBProjected).not.toContain('ws_old_account_A');
    expect(wireBProjected).not.toContain('enc_secret_account_A');

    await generate(provider, 'sys', [], rawHistory, undefined, {
      auth: { apiKey: 'sk-account-B' },
      nativeTools: plan,
      nativeReplayOrigin: weakOrigin,
    });
    const reqBRaw = server.requests[2]!;
    expect(reqBRaw.headers['authorization']).toBe('Bearer sk-account-B');
    const wireBRaw = JSON.stringify(reqBRaw.body['input']);
    expect(wireBRaw).not.toContain('ws_old_account_A');
    expect(wireBRaw).not.toContain('enc_secret_account_A');
    expect((reqBRaw.body['input'] as Array<Record<string, unknown>>).some((item) => item['type'] === 'web_search_call')).toBe(false);

    const projectedForA = projectMessagesForModelTarget(rawHistory, aSixOrigin);
    expect(projectedForA[1]!.native?.replay).toBeDefined();
    await generate(provider, 'sys', [], projectedForA, undefined, {
      auth: { apiKey: 'sk-account-A' },
      nativeTools: plan,
      nativeReplayOrigin: weakOrigin,
    });
    const reqAProjected = server.requests[3]!;
    expect(reqAProjected.headers['authorization']).toBe('Bearer sk-account-A');
    expect(JSON.stringify(reqAProjected.body['input'])).toContain('ws_old_account_A');

    await generate(provider, 'sys', [], rawHistory, undefined, {
      auth: { apiKey: 'sk-account-A' },
      nativeTools: plan,
      nativeReplayOrigin: weakOrigin,
    });
    expect(JSON.stringify(server.requests[4]!.body['input'])).toContain('ws_old_account_A');

    const explicitSixBase = JSON.stringify(['openai_responses', 'explicit-provider-type', 'explicit-provider', server.baseUrl, 'fixture-model', 'explicit-principal-6th']);
    const explicitTurn = await generate(provider, 'sys', [], [userMessage('explicit six test')], undefined, {
      auth: { apiKey: 'sk-account-A' },
      nativeTools: plan,
      nativeReplayOrigin: formatNativeReplayOrigin(explicitSixBase),
    });
    const finalPrincipalA = authPrincipalFingerprint({ apiKey: 'sk-account-A' }, undefined, 'sk-account-A');
    const expectedExplicitBase = JSON.stringify([
      ...JSON.parse(explicitSixBase).slice(0, 5),
      finalPrincipalA,
    ]);
    expect(explicitTurn.message.native?.replay?.origin).toBe(formatNativeReplayOrigin(expectedExplicitBase));
  });

  it('never replays native items across API keys even when caller omits nativeReplayOrigin', async () => {
    const server = await startTestServer(() => ({ kind: 'sse', events: webSearchOutputEvents('ws_no_origin_param_A', 'secret query A') }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-account-A', baseUrl: server.baseUrl });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }]);

    const first = await generate(provider, 'sys', [], [userMessage('hi')], undefined, {
      auth: { apiKey: 'sk-account-A' },
      nativeTools: plan,
    });
    expect(first.message.native?.replay).toBeDefined();

    await generate(provider, 'sys', [], [userMessage('hi'), first.message, userMessage('again')], undefined, {
      auth: { apiKey: 'sk-account-B' },
      nativeTools: plan,
    });
    expect(JSON.stringify(server.requests[1]!.body['input'])).not.toContain('ws_no_origin_param_A');

    await generate(provider, 'sys', [], [userMessage('hi'), first.message, userMessage('again')], undefined, {
      auth: { apiKey: 'sk-account-A' },
      nativeTools: plan,
    });
    expect(JSON.stringify(server.requests[2]!.body['input'])).toContain('ws_no_origin_param_A');
  });
});

describe('R1 F8: empty image_generation_call result is failure without native artifacts and locks retry', () => {
  function imageEvents(imageItem: Record<string, unknown>, terminal = true): Record<string, unknown>[] {
    const events: Record<string, unknown>[] = [
      { type: 'response.created', response: { id: 'resp_img_status', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'image_generation_call', id: imageItem['id'], status: 'in_progress' } },
      { type: 'response.output_item.done', output_index: 0, item: imageItem },
    ];
    if (terminal) {
      events.push({
        type: 'response.completed',
        response: { id: 'resp_img_status', status: 'completed', output: [imageItem], usage: { input_tokens: 4, output_tokens: 2 } },
      });
    }
    return events;
  }

  it.each([
    ['null result', null],
    ['empty string result', ''],
    ['invalid base64 result', '!!!not-valid-base64!!!'],
  ])('treats completed image_generation_call with %s as failed/incomplete fact, zero artifacts, hostedToolExecuted=true', async (_label, resultValue) => {
    const imageItem = { type: 'image_generation_call', id: 'ig_empty_1', status: 'completed', result: resultValue, output_format: 'png' };
    const server = await startTestServer(() => ({ kind: 'sse', events: imageEvents(imageItem) }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-image-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const materializer = mockMaterializer({ fileId: 'f_should_not_exist', url: 'kimi-file://f_should_not_exist', name: 'never.png' });

    const stream = await provider.generate('sys', [], [userMessage('draw nothing')], {});
    let idleCount = 0;
    stream.setIdleActivityCallback?.(() => { idleCount += 1; });
    for await (const _part of stream) { void _part; }
    const directMessage: Message = { role: 'assistant', content: [], toolCalls: [] };
    await stream.finalizeNativeOutput?.(directMessage, { materializeMedia: materializer.fn });
    stream.commitMessage?.(directMessage);

    expect(stream.hostedToolExecuted).toBe(true);
    expect(stream.hasNativeArtifacts).toBe(false);
    expect(materializer.calls).toHaveLength(0);
    expect(directMessage.content).toHaveLength(0);
    const directFact = readEffectiveMessageNativeFacts(directMessage).find((f) => f.id === 'ig_empty_1');
    expect(directFact).toBeDefined();
    expect(directFact!.status).not.toBe('completed');
    expect(['failed', 'incomplete']).toContain(directFact!.status);
    expect(idleCount).toBeGreaterThan(0);

    const generated = await generate(provider, 'sys', [], [userMessage('draw nothing')], undefined, {
      materializeNativeMedia: materializer.fn,
    });
    expect(generated.hostedToolExecuted).toBe(true);
    expect(generated.message.content).toHaveLength(0);
    const generatedFacts = readEffectiveMessageNativeFacts(generated.message);
    const fact = generatedFacts.find((f) => f.id === 'ig_empty_1');
    expect(fact).toBeDefined();
    expect(fact!.status).not.toBe('completed');
    expect(generatedFacts.some((f) => f.status === 'completed')).toBe(false);
    expect(materializer.calls).toHaveLength(0);
    expect(server.requests).toHaveLength(2);
  });

  it('locks retry (server_tool_executed / non-retryable) when image result is null and stream then drops before terminal', async () => {
    const imageItem = { type: 'image_generation_call', id: 'ig_drop_null', status: 'completed', result: null };
    const server = await startTestServer(() => ({ kind: 'sse', events: imageEvents(imageItem, false) }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-image-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });

    const error = await generate(provider, 'sys', [], [userMessage('draw')]).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(requestDeliveryProvenance(error)).toBe('executed');
    expect(readAttachedErrorDetails(error as object)?.['server_tool_executed']).toBe(true);
    expect(isRetryableGenerateError(error)).toBe(false);
    expect(isRetryableRequestInterruption(error)).toBe(false);
    expect(server.requests).toHaveLength(1);
  });

  it('positive control: real valid PNG result produces completed fact, image content, and hasNativeArtifacts=true', async () => {
    const imageItem = { type: 'image_generation_call', id: 'ig_valid_png', status: 'completed', result: PNG_BASE64, output_format: 'png' };
    const server = await startTestServer(() => ({ kind: 'sse', events: imageEvents(imageItem) }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-image-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });

    const stream = await provider.generate('sys', [], [userMessage('draw valid')], {});
    for await (const _part of stream) { void _part; }
    const directMessage: Message = { role: 'assistant', content: [], toolCalls: [] };
    await stream.finalizeNativeOutput?.(directMessage);
    expect(stream.hasNativeArtifacts).toBe(true);
    expect(stream.hostedToolExecuted).toBe(true);
    expect(directMessage.content.some((p) => p.type === 'image_url' && p.imageUrl.url.startsWith('data:image/png;base64,'))).toBe(true);
    stream.commitMessage?.(directMessage);
    expect(readEffectiveMessageNativeFacts(directMessage).find((f) => f.id === 'ig_valid_png')?.status).toBe('completed');

    const materializer = mockMaterializer({ fileId: 'f_valid_png', url: 'kimi-file://f_valid_png', name: 'ok.png' });
    const generated = await generate(provider, 'sys', [], [userMessage('draw valid')], undefined, { materializeNativeMedia: materializer.fn });
    expect(generated.hostedToolExecuted).toBe(true);
    expect(materializer.calls).toHaveLength(1);
    const img = generated.message.content.find((p) => p.type === 'image_url');
    expect(img?.type === 'image_url' ? img.imageUrl.url : undefined).toBe('kimi-file://f_valid_png');
    const validFacts = readEffectiveMessageNativeFacts(generated.message);
    expect(validFacts.find((f) => f.id === 'ig_valid_png')?.status).toBe('completed');
    expect(validFacts.find((f) => f.id === 'ig_valid_png')?.fileIds).toContain('f_valid_png');
  });
});

describe('R1 F9 and native header gate reduction over loopback SSE', () => {
  const weakBase5 = '["openai_responses","openai","fixture","http://127.0.0.1/v1","fixture-model"]';
  const secretRouteA = 'route-A-private-secret-7711';
  const secretRouteB = 'route-B-private-secret-8822';

  it('request-only custom replay_scope_headers matches same-route next packet and persists only sha256 fingerprint (no plaintext)', async () => {
    let currentWsId = 'ws_scope_route_t1';
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: webSearchOutputEvents(currentWsId, 'custom scope query'),
      headers: { 'X-CPR-Replay-Scope': 'unconfigured-default-header-should-be-ignored' },
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }], { replayScopeHeaders: ['X-Route-Scope'] });
    expect(plan.replayScopeHeaders).toEqual(['X-Route-Scope']);

    const first = await generate(provider, 'sys', [], [userMessage('first')], undefined, {
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretRouteA },
      nativeReplayOrigin: formatNativeReplayOrigin(weakBase5),
    });
    expect(server.requests[0]!.headers['x-route-scope']).toBe(secretRouteA);
    expect(first.observedReplayScope).toBeUndefined();

    const origin1 = first.message.native?.replay?.origin;
    expect(origin1).toBeDefined();
    expect(origin1).toMatch(/\0scope:sha256:[0-9a-f]{32}$/);
    expect(origin1).not.toContain(secretRouteA);
    expect(origin1).not.toContain('x-route-scope=');
    expect(origin1).not.toContain('unconfigured-default-header-should-be-ignored');

    currentWsId = 'ws_scope_route_t2';
    const second = await generate(provider, 'sys', [], [userMessage('first'), first.message, userMessage('second')], undefined, {
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretRouteA },
      nativeReplayOrigin: formatNativeReplayOrigin(weakBase5),
    });
    const input2 = JSON.stringify(server.requests[1]!.body['input']);
    expect(input2).toContain('ws_scope_route_t1');
    expect(second.message.native?.replay?.origin).toBe(origin1);
  });

  it('route switch A → B (no echo) → A never persists B artifacts under A or reuses stale embedded scope', async () => {
    const wsByIndex = ['ws_route_A_item', 'ws_route_B_item', 'ws_route_B_noheader_item', 'ws_route_A_second', 'ws_route_B_second'];
    const server = await startTestServer((_body, _headers, requestIndex) => ({
      kind: 'sse',
      events: webSearchOutputEvents(wsByIndex[requestIndex - 1]!, 'route switch query'),
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }], { replayScopeHeaders: ['X-Route-Scope'] });
    const expectedScopeA = extractReplayScopeFromHeaders({ 'X-Route-Scope': secretRouteA }, ['X-Route-Scope'])!;
    const expectedScopeB = extractReplayScopeFromHeaders({ 'X-Route-Scope': secretRouteB }, ['X-Route-Scope'])!;

    const t1 = await generate(provider, 'sys', [], [userMessage('turn A1')], undefined, {
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretRouteA },
      nativeReplayOrigin: formatNativeReplayOrigin(weakBase5),
    });
    const replay1 = t1.message.native!.replay!;
    const base6 = replay1.origin.split('\0scope:')[0]!;
    expect(replay1.origin).toBe(formatNativeReplayOrigin(base6, expectedScopeA));

    const t2 = await generate(provider, 'sys', [], [userMessage('turn A1'), t1.message, userMessage('turn B1')], undefined, {
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretRouteB },
      nativeReplayOrigin: replay1.origin,
    });
    expect(JSON.stringify(server.requests[1]!.body['input'])).not.toContain('ws_route_A_item');
    const replay2 = t2.message.native!.replay!;
    expect(replay2.origin).toBe(formatNativeReplayOrigin(base6, expectedScopeB));
    expect(replay2.origin).not.toBe(replay1.origin);
    expect(replay2.origin).not.toContain(secretRouteB);

    const tBNoHeader = await generate(provider, 'sys', [], [userMessage('turn B1'), t2.message, userMessage('route B no scope header')], undefined, {
      nativeTools: plan,
      nativeReplayOrigin: replay1.origin,
    });
    const replayBNoHeader = tBNoHeader.message.native!.replay!;
    expect(replayBNoHeader.origin).toBe(base6);
    expect(replayBNoHeader.origin).not.toContain('\0scope:');

    await generate(provider, 'sys', [], [userMessage('turn A1'), t1.message, userMessage('back to A')], undefined, {
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretRouteA },
      nativeReplayOrigin: replay2.origin,
    });
    const wireBackA = JSON.stringify(server.requests.at(-1)!.body['input']);
    expect(wireBackA).toContain('ws_route_A_item');
    expect(wireBackA).not.toContain('ws_route_B_item');
    expect(wireBackA).not.toContain('ws_route_B_noheader_item');

    await generate(provider, 'sys', [], [userMessage('turn B1'), t2.message, userMessage('back to B')], undefined, {
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretRouteB },
      nativeReplayOrigin: replay2.origin,
    });
    const wireBackB = JSON.stringify(server.requests.at(-1)!.body['input']);
    expect(wireBackB).toContain('ws_route_B_item');
    expect(wireBackB).not.toContain('ws_route_A_item');
  });

  it('respects explicit replay_scope_headers: [] by disabling both request and response scope extraction', async () => {
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: webSearchOutputEvents('ws_empty_scope_headers', 'scope disabled query'),
      headers: { 'X-CPR-Replay-Scope': 'response-scope-must-not-be-used' },
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }], { replayScopeHeaders: [] });
    expect(plan.replayScopeHeaders).toEqual([]);
    const onObservedReplayScope = vi.fn();

    const result = await generate(provider, 'sys', [], [userMessage('hi')], undefined, {
      nativeTools: plan,
      headers: { 'X-CPR-Replay-Scope': 'request-scope-must-not-be-used' },
      nativeReplayOrigin: formatNativeReplayOrigin(weakBase5, extractReplayScopeFromHeaders({ 'x-cpr-replay-scope': 'embedded' })),
      onObservedReplayScope,
    });
    expect(result.observedReplayScope).toBeUndefined();
    expect(onObservedReplayScope).not.toHaveBeenCalled();
    const replayOrigin = result.message.native?.replay?.origin ?? '';
    expect(replayOrigin).not.toBe('');
    expect(replayOrigin).not.toContain('\0scope:');
    expect(replayOrigin).not.toContain('response-scope-must-not-be-used');
    expect(replayOrigin).not.toContain('request-scope-must-not-be-used');
  });

  it('passes explicit OpenAI-Project / OpenAI-Organization / ChatGPT-Account-Id to wire while protecting Authorization and Host', async () => {
    const server = await startTestServer(() => ({ kind: 'sse', events: completedTextEvents('ok') }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-real-credential-key', baseUrl: server.baseUrl });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }], {
      headers: {
        'OpenAI-Project': 'proj_explicit_123',
        'OpenAI-Organization': 'org_explicit_456',
        'ChatGPT-Account-Id': 'acct_explicit_789',
        'Authorization': 'Bearer MUST_NOT_CLOBBER_REAL_AUTH',
        'Host': 'evil.example.test',
        'Content-Length': '99999',
        'x-api-key': 'MUST_NOT_CLOBBER_X_API_KEY',
      },
    });

    await generate(provider, 'sys', [], [userMessage('hi')], undefined, { nativeTools: plan });
    expect(server.requests).toHaveLength(1);
    const received = server.requests[0]!.headers;
    expect(received['openai-project']).toBe('proj_explicit_123');
    expect(received['openai-organization']).toBe('org_explicit_456');
    expect(received['chatgpt-account-id']).toBe('acct_explicit_789');
    expect(received['authorization']).toBe('Bearer sk-real-credential-key');
    expect(received['host']).toBe(new URL(server.baseUrl).host);
    expect(received['content-length']).not.toBe('99999');
  });
});

describe('R1 Anti-Slop pure text persistence, summaryLimits, and compressed delivery guard passthrough', () => {
  it('writes responsesNativeOutput without message.native for plain text and function_call-only replies, and keeps native turns on message.native', async () => {
    const server = await startTestServer((_body, _headers, requestIndex) => {
      if (requestIndex === 1) return { kind: 'sse', events: completedTextEvents('plain text only answer', 'resp_plain_1') };
      if (requestIndex === 2) {
        return {
          kind: 'sse',
          events: [
            { type: 'response.created', response: { id: 'resp_fc_only', status: 'in_progress', output: [] } },
            { type: 'response.completed', response: { id: 'resp_fc_only', status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_plain_1', name: 'LocalRead', arguments: '{"path":"a.txt"}', status: 'completed' }] } },
          ],
        };
      }
      return { kind: 'sse', events: webSearchOutputEvents('ws_native_present', 'native query', 'native answer') };
    });
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const localTools: Tool[] = [{ name: 'LocalRead', description: 'read', parameters: { type: 'object' } }];

    const plain = await generate(provider, 'sys', [], [userMessage('hello')], undefined);
    expect(plain.message.native).toBeUndefined();
    expect(plain.message.responsesNativeOutput).toBeDefined();
    expect(plain.message.responsesNativeOutput?.items.length).toBeGreaterThan(0);

    const fnOnly = await generate(provider, 'sys', localTools, [userMessage('call tool')], undefined);
    expect(fnOnly.message.native).toBeUndefined();
    expect(fnOnly.message.responsesNativeOutput).toBeDefined();
    expect(fnOnly.message.toolCalls).toHaveLength(1);

    const nativeTurn = await generate(provider, 'sys', [], [userMessage('search please')], undefined, {
      nativeTools: nativePlanFromDeclarations([{ type: 'web_search' }]),
    });
    expect(nativeTurn.message.native).toBeDefined();
    expect(nativeTurn.message.native?.facts.length).toBeGreaterThan(0);
    expect(nativeTurn.message.native?.replay).toBeDefined();
  });

  it('passes options.nativeTools.summaryLimits into cross-model fact formatting including 0=unbounded', async () => {
    const longStdout = `${'x'.repeat(40)}STDOUT_TAIL_SENTINEL_UNTRUNCATED`;
    const ciItem = {
      type: 'code_interpreter_call',
      id: 'ci_summary_1',
      status: 'completed',
      code: 'print(1)',
      outputs: [{ type: 'logs', logs: longStdout }],
    };
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: [
        { type: 'response.created', response: { id: 'resp_ci_sum', status: 'in_progress', output: [] } },
        { type: 'response.completed', response: { id: 'resp_ci_sum', status: 'completed', output: [ciItem], usage: { input_tokens: 3, output_tokens: 2 } } },
      ],
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });
    const first = await generate(provider, 'sys', [], [userMessage('run code')], undefined, {
      nativeTools: nativePlanFromDeclarations([{ type: 'code_interpreter' }]),
      headers: { 'X-CPR-Replay-Scope': 'scope-code-one' },
    });
    expect(readEffectiveMessageNativeFacts(first.message)[0]?.status).toBe('completed');

    const basePlan = nativePlanFromDeclarations([{ type: 'code_interpreter' }]);
    const clippedPlan = buildNativeToolRequestPlan('openai_responses', basePlan.descriptors, basePlan.replayScopeHeaders, {
      summaryLimits: { max_stdout_chars: 10 },
    });
    await generate(provider, 'sys', [], [userMessage('run code'), first.message], undefined, {
      nativeTools: clippedPlan,
      headers: { 'X-CPR-Replay-Scope': 'scope-code-two' },
    });
    const clippedInput = JSON.stringify(server.requests[1]!.body['input']);
    expect(clippedInput).toContain(`stdout: ${longStdout.slice(0, 10)}`);
    expect(clippedInput).not.toContain('STDOUT_TAIL_SENTINEL_UNTRUNCATED');

    const unboundedPlan = buildNativeToolRequestPlan('openai_responses', basePlan.descriptors, basePlan.replayScopeHeaders, {
      summaryLimits: { max_stdout_chars: 0 },
    });
    await generate(provider, 'sys', [], [userMessage('run code'), first.message], undefined, {
      nativeTools: unboundedPlan,
      headers: { 'X-CPR-Replay-Scope': 'scope-code-three' },
    });
    expect(JSON.stringify(server.requests[2]!.body['input'])).toContain('STDOUT_TAIL_SENTINEL_UNTRUNCATED');
  });

  it('preserves serverToolUsage, observedReplayScope/onObservedReplayScope, idle callbacks and native facts through compressed guardRequestDelivery', async () => {
    const imageItem = {
      type: 'image_generation_call',
      id: 'ig_compressed_guard',
      status: 'completed',
      result: PNG_BASE64,
      output_format: 'png',
    };
    const webItem = {
      type: 'web_search_call',
      id: 'ws_compressed_guard',
      status: 'completed',
      action: { type: 'search', query: 'compressed guard query' },
    };
    const server = await startTestServer(() => ({
      kind: 'sse',
      events: [
        { type: 'response.created', response: { id: 'resp_comp_guard', status: 'in_progress', output: [] } },
        { type: 'response.image_generation_call.generating', item_id: 'ig_compressed_guard', output_index: 0 },
        { type: 'response.output_item.done', output_index: 0, item: webItem },
        { type: 'response.output_item.done', output_index: 1, item: imageItem },
        { type: 'response.completed', response: { id: 'resp_comp_guard', status: 'completed', output: [webItem, imageItem] } },
      ],
      headers: { 'X-CPR-Replay-Scope': 'comp-scope-fingerprint-1' },
    }));
    const provider = new OpenAIResponsesChatProvider({
      model: 'fixture-model',
      apiKey: 'sk-local-test-key',
      baseUrl: server.baseUrl,
      requestCompression: { encoding: 'gzip', targets: [server.baseUrl], minBytes: 0 },
    });
    const materializer = mockMaterializer({ fileId: 'f_comp_guard', url: 'kimi-file://f_comp_guard', name: 'c.png' });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }, { type: 'image_generation' }]);

    const observedCallbacks: string[] = [];
    const result = await generate(provider, 'sys', [], [userMessage(`compress me ${'pad payload '.repeat(300)}`)], undefined, {
      nativeTools: plan,
      materializeNativeMedia: materializer.fn,
      onObservedReplayScope: (scope) => { observedCallbacks.push(scope); },
    });
    expect(server.requests[0]!.headers['content-encoding']).toBe('gzip');
    const resultUsage = readNativeServerToolUsage(result.serverToolUsage);
    expect(resultUsage?.webSearchCalls).toBe(1);
    expect(resultUsage?.imageGenerationCalls).toBe(1);
    expect(result.observedReplayScope).toBe('x-cpr-replay-scope=comp-scope-fingerprint-1');
    expect(observedCallbacks).toEqual(['x-cpr-replay-scope=comp-scope-fingerprint-1']);
    expect(readEffectiveMessageNativeFacts(result.message).some((f) => f.status === 'completed')).toBe(true);
    expect(result.message.native?.replay?.origin).toContain('\0scope:sha256:');

    const rawStream = await provider.generate('sys', [], [userMessage(`compress again ${'pad '.repeat(400)}`)], { nativeTools: plan });
    let idleActivities = 0;
    rawStream.setIdleActivityCallback?.(() => { idleActivities += 1; });
    for await (const _part of rawStream) { void _part; }
    expect(readNativeServerToolUsage(rawStream.serverToolUsage)?.imageGenerationCalls).toBe(1);
    expect(idleActivities).toBeGreaterThan(0);
    const msg: Message = { role: 'assistant', content: [], toolCalls: [] };
    await rawStream.finalizeNativeOutput?.(msg, { materializeMedia: materializer.fn });
    expect(rawStream.hasNativeArtifacts).toBe(true);
    expect(rawStream.observedReplayScope).toBe('x-cpr-replay-scope=comp-scope-fingerprint-1');
  });
});

describe('R1 F9 and header gate over loopback Responses WebSocket', () => {
  const capabilitiesFixture = readFileSync(
    new URL('./fixtures/responses-ws-capabilities.json', import.meta.url),
    'utf8',
  ).trim();

  type WsGateway = {
    readonly baseUrl: string;
    readonly frames: Array<{ body: Record<string, unknown>; headers: IncomingMessage['headers'] }>;
    readonly upgradeHeaders: Array<IncomingMessage['headers']>;
    close(): Promise<void>;
  };

  async function startWsGateway(
    onCreate: (body: Record<string, unknown>, socket: WebSocket, frameIndex: number) => void,
    upgradeHeaders?: () => Record<string, string>,
  ): Promise<WsGateway> {
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    const frames: WsGateway['frames'] = [];
    const upgrades: IncomingMessage['headers'][] = [];
    const sockets = new Set<WebSocket>();
    const requestHeadersBySocket = new WeakMap<WebSocket, IncomingMessage['headers']>();

    wss.on('headers', (headers) => {
      headers.push(`X-Responses-WebSocket-Capabilities: ${capabilitiesFixture}`);
      for (const [name, value] of Object.entries(upgradeHeaders?.() ?? {})) {
        headers.push(`${name}: ${value}`);
      }
    });
    wss.on('connection', (socket, req) => {
      upgrades.push(req.headers);
      requestHeadersBySocket.set(socket, req.headers);
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('message', (data) => {
        const text = Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : data instanceof ArrayBuffer
            ? Buffer.from(data).toString('utf8')
            : Buffer.from(data as Buffer).toString('utf8');
        const body = JSON.parse(text) as Record<string, unknown>;
        if (body['type'] !== 'response.create') return;
        frames.push({ body, headers: requestHeadersBySocket.get(socket) ?? {} });
        onCreate(body, socket, frames.length);
      });
    });

    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const address = http.address() as AddressInfo;
    const gateway: WsGateway = {
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      frames,
      upgradeHeaders: upgrades,
      async close() {
        for (const socket of sockets) socket.terminate();
        sockets.clear();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        http.closeAllConnections?.();
        await new Promise<void>((resolve) => http.close(() => resolve()));
      },
    };
    activeCleanups.push(() => gateway.close());
    return gateway;
  }

  function sendWsSearchResult(socket: WebSocket, id: string, wsId: string): void {
    const output = [
      { type: 'web_search_call', id: wsId, status: 'completed', action: { type: 'search', query: 'route switch shared query' } },
      { type: 'message', id: `msg_${wsId}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'route shared answer text', annotations: [] }] },
    ];
    socket.send(JSON.stringify({ type: 'response.created', response: { id, status: 'in_progress', output: [] } }));
    for (const [index, item] of output.entries()) {
      socket.send(JSON.stringify({ type: 'response.output_item.added', output_index: index, item }));
      socket.send(JSON.stringify({ type: 'response.output_item.done', output_index: index, item }));
    }
    socket.send(JSON.stringify({ type: 'response.completed', response: { id, status: 'completed', output, usage: { input_tokens: 4, output_tokens: 3 } } }));
  }

  function createWsTransport(): ResponsesWebSocketTransport {
    const transport = new ResponsesWebSocketTransport();
    activeCleanups.push(() => transport.dispose());
    return transport;
  }

  it('WS custom replay_scope_headers request-only scope matches next packet, hashes scope on disk, and isolates route A→B→A', async () => {
    const wsIds = ['ws_A_turn1', 'ws_A_turn2', 'ws_B_turn3', 'ws_A_turn4', 'ws_B_turn5'];
    const gateway = await startWsGateway((_body, socket, index) => {
      sendWsSearchResult(socket, `resp_ws_${index}`, wsIds[index - 1]!);
    });
    const transport = createWsTransport();
    const provider = new OpenAIResponsesChatProvider({
      model: 'fixture-model',
      apiKey: 'sk-local-test-key',
      baseUrl: gateway.baseUrl,
      responsesWebSocket: { targets: [gateway.baseUrl] },
    });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }], { replayScopeHeaders: ['X-Route-Scope'] });
    const secretA = 'ws-route-A-secret-9911';
    const secretB = 'ws-route-B-secret-9922';

    const t1 = await generate(provider, 'sys', [], [userMessage('ws A1')], undefined, {
      responsesTransport: transport,
      forceFullResponsesInput: true,
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretA, 'OpenAI-Project': 'proj_ws_route_1' },
    });
    expect(gateway.upgradeHeaders[0]?.['x-route-scope']).toBe(secretA);
    expect(gateway.upgradeHeaders[0]?.['openai-project']).toBe('proj_ws_route_1');
    expect(t1.observedReplayScope).toBeUndefined();
    const origin1 = t1.message.native?.replay?.origin ?? '';
    expect(origin1).toMatch(/\0scope:sha256:[0-9a-f]{32}$/);
    expect(origin1).not.toContain(secretA);

    const t2 = await generate(provider, 'sys', [], [userMessage('ws A1'), t1.message, userMessage('ws A2')], undefined, {
      responsesTransport: transport,
      forceFullResponsesInput: true,
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretA },
      nativeReplayOrigin: formatNativeReplayOrigin(origin1.split('\0scope:')[0]!),
    });
    const frame2Input = JSON.stringify(gateway.frames[1]!.body['input']);
    expect(frame2Input).toContain('ws_A_turn1');
    expect(t2.message.native?.replay?.origin).toBe(origin1);

    const t3 = await generate(provider, 'sys', [], [userMessage('ws B1'), t1.message, userMessage('ws B turn')], undefined, {
      responsesTransport: transport,
      forceFullResponsesInput: true,
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretB },
      nativeReplayOrigin: origin1,
    });
    const frame3Input = JSON.stringify(gateway.frames[2]!.body['input']);
    expect(frame3Input).not.toContain('ws_A_turn1');
    const origin3 = t3.message.native?.replay?.origin ?? '';
    expect(origin3).not.toBe(origin1);
    expect(origin3).toMatch(/\0scope:sha256:[0-9a-f]{32}$/);
    expect(origin3).not.toContain(secretB);

    await generate(provider, 'sys', [], [userMessage('ws A1'), t1.message, t2.message, userMessage('ws back to A')], undefined, {
      responsesTransport: transport,
      forceFullResponsesInput: true,
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretA },
      nativeReplayOrigin: origin3,
    });
    const frame4Input = JSON.stringify(gateway.frames[3]!.body['input']);
    expect(frame4Input).toContain('ws_A_turn1');
    expect(frame4Input).toContain('ws_A_turn2');
    expect(frame4Input).not.toContain('ws_B_turn3');

    await generate(provider, 'sys', [], [userMessage('ws B1'), t3.message, userMessage('ws back to B')], undefined, {
      responsesTransport: transport,
      forceFullResponsesInput: true,
      nativeTools: plan,
      headers: { 'X-Route-Scope': secretB },
      nativeReplayOrigin: origin1,
    });
    const frame5Input = JSON.stringify(gateway.frames[4]!.body['input']);
    expect(frame5Input).toContain('ws_B_turn3');
    expect(frame5Input).not.toContain('ws_A_turn1');
    expect(frame5Input).not.toContain('ws_A_turn2');
  });

  it('WS respects replay_scope_headers: [] and keeps OpenAI-Project while protecting Host/Authorization', async () => {
    const gateway = await startWsGateway((_body, socket, index) => {
      sendWsSearchResult(socket, `resp_ws_off_${index}`, `ws_ws_off_${index}`);
    }, () => ({ 'X-CPR-Replay-Scope': 'ws-upgrade-scope-must-not-leak' }));
    const transport = createWsTransport();
    const provider = new OpenAIResponsesChatProvider({
      model: 'fixture-model',
      apiKey: 'sk-ws-credential-key',
      baseUrl: gateway.baseUrl,
      responsesWebSocket: { targets: [gateway.baseUrl] },
    });
    const plan = nativePlanFromDeclarations([{ type: 'web_search' }], {
      replayScopeHeaders: [],
      headers: { 'OpenAI-Project': 'proj_ws_off', 'Host': 'evil-ws.example.test' },
    });

    const result = await generate(provider, 'sys', [], [userMessage('ws off scope')], undefined, {
      responsesTransport: transport,
      nativeTools: plan,
      headers: { 'X-CPR-Replay-Scope': 'ws-request-scope-must-not-leak' },
    });
    expect(gateway.upgradeHeaders[0]?.['openai-project']).toBe('proj_ws_off');
    expect(gateway.upgradeHeaders[0]?.['host']).not.toBe('evil-ws.example.test');
    expect(gateway.upgradeHeaders[0]?.['authorization']).toBe('Bearer sk-ws-credential-key');
    expect(result.observedReplayScope).toBeUndefined();
    expect(result.message.native?.replay?.origin).not.toContain('\0scope:');
    expect(result.message.native?.replay?.origin).not.toContain('ws-upgrade-scope-must-not-leak');
  });

  it('WS replay_scope_headers: [] ignores cached connection scope and old embedded scope while still replaying scope-less turns', async () => {
    const wsIds = ['ws_priv_ws_t1', 'ws_priv_ws_t2', 'ws_priv_ws_t3'];
    const gateway = await startWsGateway((_body, socket, index) => {
      sendWsSearchResult(socket, `resp_ws_f9_${index}`, wsIds[index - 1]!);
    }, () => ({ 'X-CPR-Replay-Scope': 'ws-cached-route-scope-A' }));
    const transport = createWsTransport();
    const provider = new OpenAIResponsesChatProvider({
      model: 'fixture-model',
      apiKey: 'sk-ws-credential-key',
      baseUrl: gateway.baseUrl,
      responsesWebSocket: { targets: [gateway.baseUrl] },
    });

    const t1 = await generate(provider, 'sys', [], [userMessage('ws turn 1')], undefined, {
      responsesTransport: transport,
      forceFullResponsesInput: true,
      nativeTools: nativePlanFromDeclarations([{ type: 'web_search' }]),
      headers: { 'X-Client-Tag': 'ws-f9-stable-client' },
    });
    const origin1 = t1.message.native?.replay?.origin ?? '';
    expect(t1.observedReplayScope).toBe('x-cpr-replay-scope=ws-cached-route-scope-A');
    expect(origin1).toContain('\0scope:');
    expect(gateway.upgradeHeaders).toHaveLength(1);

    const offPlan: NativeToolRequestPlan = {
      protocol: 'openai_responses',
      descriptors: [],
      replayScopeHeaders: [],
      summaryLimits: { max_stdout_chars: 0 },
    };
    const onObservedReplayScope = vi.fn();
    const t2 = await generate(provider, 'sys', [], [userMessage('ws turn 1'), t1.message, userMessage('ws turn 2 off')], undefined, {
      responsesTransport: transport,
      forceFullResponsesInput: true,
      nativeTools: offPlan,
      headers: { 'X-Client-Tag': 'ws-f9-stable-client' },
      nativeReplayOrigin: origin1,
      onObservedReplayScope,
    });
    expect(gateway.upgradeHeaders).toHaveLength(1);
    expect(JSON.stringify(gateway.frames[1]!.body['input'])).not.toContain('ws_priv_ws_t1');
    expect(t2.observedReplayScope).toBeUndefined();
    expect(onObservedReplayScope).not.toHaveBeenCalled();
    const origin2 = t2.message.native?.replay?.origin ?? '';
    expect(origin2).not.toBe('');
    expect(origin2).not.toContain('\0scope:');

    await generate(provider, 'sys', [], [userMessage('ws turn 2 off'), t2.message, userMessage('ws turn 3 still off')], undefined, {
      responsesTransport: transport,
      forceFullResponsesInput: true,
      nativeTools: offPlan,
      headers: { 'X-Client-Tag': 'ws-f9-stable-client' },
      nativeReplayOrigin: origin1,
      onObservedReplayScope,
    });
    expect(JSON.stringify(gateway.frames[2]!.body['input'])).toContain('ws_priv_ws_t2');
    expect(onObservedReplayScope).not.toHaveBeenCalled();
  });
});

describe('Wave 1 R2 Slice 3 F1 routing identity and F9 empty-plan scope/budget closure', () => {
  it.each([
    'ChatGPT-Account-Id',
    'OpenAI-Organization',
    'OpenAI-Project',
  ])('F1 binds final 6th authPrincipal to merged routing header %s over early 6-tuple nativeReplayOrigin', async (headerName) => {
    const wsIds = ['ws_private_turn_1', 'ws_private_turn_2', 'ws_private_turn_3', 'ws_private_turn_4', 'ws_private_turn_5'];
    const server = await startTestServer((_body, _headers, requestIndex) => ({
      kind: 'sse',
      events: webSearchOutputEvents(wsIds[requestIndex - 1]!, `routing account query ${requestIndex}`, `answer ${requestIndex}`),
    }));
    const apiKey = 'sk-fixed-shared-api-key';
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey, baseUrl: server.baseUrl });

    const earlyPrincipal = authPrincipalFingerprint({ apiKey }, undefined, apiKey);
    const earlyBase6 = formatReasoningOrigin({
      protocol: 'openai_responses',
      providerType: 'openai',
      providerName: 'fixture',
      baseUrl: server.baseUrl,
      name: 'fixture-model',
    }, earlyPrincipal);
    expect(JSON.parse(earlyBase6)).toHaveLength(6);
    const earlyOrigin = formatNativeReplayOrigin(earlyBase6);

    const planFor = (account: string): NativeToolRequestPlan =>
      nativePlanFromDeclarations([{ type: 'web_search' }], { headers: { [headerName]: account } });

    const tA1 = await generate(provider, 'sys', [], [userMessage('q1')], undefined, {
      nativeTools: planFor('account-A'),
      nativeReplayOrigin: earlyOrigin,
    });
    expect(server.requests[0]!.headers[headerName.toLowerCase()]).toBe('account-A');
    const replayA1 = tA1.message.native?.replay;
    expect(replayA1).toBeDefined();
    const originA1 = replayA1!.origin;
    expect(originA1).not.toContain('\0scope:');
    const tupleA1 = JSON.parse(originA1) as string[];
    expect(tupleA1).toHaveLength(6);
    expect(tupleA1.slice(0, 5)).toEqual(JSON.parse(earlyBase6).slice(0, 5));
    expect(tupleA1[5]).not.toBe(earlyPrincipal);

    const tA2 = await generate(provider, 'sys', [], [userMessage('q1'), tA1.message, userMessage('q2 same account')], undefined, {
      nativeTools: planFor('account-A'),
      nativeReplayOrigin: earlyOrigin,
    });
    const wireA2 = JSON.stringify(server.requests[1]!.body['input']);
    expect(wireA2).toContain('ws_private_turn_1');
    expect(tA2.message.native?.replay?.origin).toBe(originA1);

    const tB1 = await generate(provider, 'sys', [], [userMessage('q1'), tA1.message, userMessage('qB switch')], undefined, {
      nativeTools: planFor('account-B'),
      nativeReplayOrigin: earlyOrigin,
    });
    expect(server.requests[2]!.headers[headerName.toLowerCase()]).toBe('account-B');
    const wireB1 = JSON.stringify(server.requests[2]!.body['input']);
    expect(wireB1).not.toContain('ws_private');
    expect(wireB1).not.toContain('ws_private_turn_1');
    const originB1 = tB1.message.native?.replay?.origin ?? '';
    expect(originB1).not.toBe('');
    expect(originB1).not.toBe(originA1);

    const tB2 = await generate(provider, 'sys', [], [userMessage('q1'), tA1.message, userMessage('qB stale origin A')], undefined, {
      nativeTools: planFor('account-B'),
      nativeReplayOrigin: originA1,
    });
    expect(JSON.stringify(server.requests[3]!.body['input'])).not.toContain('ws_private');
    expect(tB2.message.native?.replay?.origin).toBe(originB1);

    const tA3 = await generate(provider, 'sys', [], [userMessage('q1'), tA1.message, userMessage('qA back')], undefined, {
      nativeTools: planFor('account-A'),
      nativeReplayOrigin: originB1,
    });
    expect(JSON.stringify(server.requests[4]!.body['input'])).toContain('ws_private_turn_1');
    expect(tA3.message.native?.replay?.origin).toBe(originA1);
  });

  it('F9 empty descriptors plan sends zero tools, consumes summaryLimits 0 for cross-model Gemini stdout, and ignores response scope', async () => {
    const tailSentinel = 'GEMINI_STDOUT_TAIL_SENTINEL_R2_F9_UNCLIPPED';
    const longStdout = `${'g'.repeat(730)}${tailSentinel}`;
    const geminiCodeMessage: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Gemini code run completed' }],
      toolCalls: [],
      native: {
        facts: [{
          protocol: 'google-genai',
          category: 'code',
          toolName: 'code_execution',
          status: 'completed',
          codeExecution: { language: 'python', code: 'print(42)', stdout: longStdout, outcome: 'OUTCOME_OK' },
        }],
        replay: {
          protocol: 'google-genai',
          origin: JSON.stringify(['google-genai', 'http://127.0.0.1:9999', 'gemini-model']),
          contentDigest: 'gemini-foreign-digest',
          items: [{ text: 'gemini native replay part' }],
        },
      },
    };

    const server = await startTestServer((_body, _headers, requestIndex) => ({
      kind: 'sse',
      events: webSearchOutputEvents(`ws_empty_plan_${requestIndex}`, 'scope query', `empty plan answer ${requestIndex}`),
      headers: { 'X-CPR-Replay-Scope': 'resp-scope-must-not-be-observed' },
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });

    const defaultPlan = nativePlanFromDeclarations([]);
    const bounded = await generate(provider, 'sys', [], [userMessage('before'), geminiCodeMessage, userMessage('continue')], undefined, {
      nativeTools: defaultPlan,
    });
    const boundedInput = JSON.stringify(server.requests[0]!.body['input']);
    expect(boundedInput).not.toContain(tailSentinel);
    expect(boundedInput).toContain('g'.repeat(600));

    const emptyPlan: NativeToolRequestPlan = {
      protocol: 'openai_responses',
      descriptors: [],
      replayScopeHeaders: [],
      summaryLimits: { max_stdout_chars: 0 },
    };
    const onObservedReplayScope = vi.fn();
    const result = await generate(provider, 'sys', [], [userMessage('before'), geminiCodeMessage, userMessage('continue')], undefined, {
      nativeTools: emptyPlan,
      toolChoice: 'auto',
      headers: { 'X-CPR-Replay-Scope': 'req-scope-must-not-be-used' },
      onObservedReplayScope,
    });

    const reqBody = server.requests[1]!.body;
    expect(reqBody).not.toHaveProperty('tools');
    expect(reqBody).not.toHaveProperty('tool_choice');
    const inputWire = JSON.stringify(reqBody['input']);
    expect(inputWire).toContain(longStdout);
    expect(inputWire).toContain(tailSentinel);

    expect(result.observedReplayScope).toBeUndefined();
    expect(onObservedReplayScope).not.toHaveBeenCalled();
    const replayOrigin = result.message.native?.replay?.origin ?? '';
    expect(replayOrigin).not.toBe('');
    expect(replayOrigin).not.toContain('\0scope:');
    expect(replayOrigin).not.toContain('resp-scope-must-not-be-observed');
  });

  it('F9 replay_scope_headers: [] ignores old embedded scope for history matching and still replays new scope-less turn', async () => {
    const wsIds = ['ws_private_scope_t1', 'ws_private_scope_t2', 'ws_private_scope_t3'];
    const server = await startTestServer((_body, _headers, requestIndex) => ({
      kind: 'sse',
      events: webSearchOutputEvents(wsIds[requestIndex - 1]!, 'scope isolation query', `scope answer ${requestIndex}`),
      headers: { 'X-CPR-Replay-Scope': 'route-A' },
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture-model', apiKey: 'sk-local-test-key', baseUrl: server.baseUrl });

    const t1 = await generate(provider, 'sys', [], [userMessage('turn 1 scoped')], undefined, {
      nativeTools: nativePlanFromDeclarations([{ type: 'web_search' }]),
    });
    expect(t1.observedReplayScope).toBe('x-cpr-replay-scope=route-A');
    const origin1 = t1.message.native?.replay?.origin ?? '';
    expect(origin1).toContain('\0scope:');
    const base1 = origin1.split('\0scope:')[0]!;

    const offPlan: NativeToolRequestPlan = {
      protocol: 'openai_responses',
      descriptors: nativePlanFromDeclarations([{ type: 'web_search' }]).descriptors,
      replayScopeHeaders: [],
      summaryLimits: { max_stdout_chars: 0 },
    };
    const onObservedReplayScope = vi.fn();
    const t2 = await generate(provider, 'sys', [], [userMessage('turn 1 scoped'), t1.message, userMessage('turn 2 off')], undefined, {
      nativeTools: offPlan,
      headers: { 'X-CPR-Replay-Scope': 'route-A' },
      nativeReplayOrigin: origin1,
      onObservedReplayScope,
    });
    const input2 = JSON.stringify(server.requests[1]!.body['input']);
    expect(input2).not.toContain('ws_private_scope_t1');
    expect((server.requests[1]!.body['input'] as Array<Record<string, unknown>>).some((item) => item['type'] === 'web_search_call')).toBe(false);
    expect(t2.observedReplayScope).toBeUndefined();
    expect(onObservedReplayScope).not.toHaveBeenCalled();
    const origin2 = t2.message.native?.replay?.origin ?? '';
    expect(origin2).toBe(base1);

    await generate(provider, 'sys', [], [userMessage('turn 2 off'), t2.message, userMessage('turn 3 still off')], undefined, {
      nativeTools: { ...offPlan, descriptors: [] },
      nativeReplayOrigin: formatNativeReplayOrigin(base1, 'x-cpr-replay-scope=route-A'),
      onObservedReplayScope,
    });
    expect(JSON.stringify(server.requests[2]!.body['input'])).toContain('ws_private_scope_t2');
    expect(onObservedReplayScope).not.toHaveBeenCalled();
  });
});
