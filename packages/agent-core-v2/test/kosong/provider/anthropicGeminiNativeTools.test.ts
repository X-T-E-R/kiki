import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readAttachedErrorDetails } from '#/_base/errors/errors';
import { AgentMediaResolverService } from '#/agent/media/mediaResolverService';
import { buildKimiFileUrl } from '#/agent/media/kimiFileUrl';
import { SessionMediaStoreService } from '#/agent/media/sessionMediaStoreService';
import { AgentStateService } from '#/agent/state/agentStateService';
import { type IFileService } from '#/app/file/fileService';
import { type IFlagService } from '#/app/flag/flag';
import { type ITelemetryService } from '#/app/telemetry/telemetry';
import type { ModelCapability } from '#/kosong/contract/capability';
import { generate } from '#/kosong/contract/generate';
import type { Message, StreamedMessagePart } from '#/kosong/contract/message';
import {
  buildNativeToolRequestPlan,
  compileNativeToolDescriptors,
  computeNativeContentDigest,
  formatNativeReplayOrigin,
  readEffectiveMessageNativeFacts,
  readNativeServerToolUsage,
  type NativeMediaMaterializeInput,
  type NativeMediaMaterializer,
  type NativeToolProtocol,
  type NativeToolsConfig,
  type NativeToolRequestPlan,
} from '#/kosong/protocol/nativeTools';
import {
  APITimeoutError,
  hasExplicitRetryVeto,
  isRetryableGenerateError,
  isRetryableRequestInterruption,
} from '#/kosong/contract/errors';
import type { Tool } from '#/kosong/contract/tool';
import type { ModelRequester } from '#/kosong/model/modelRequester';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { isCacheableAnthropicBlock } from '#/kosong/provider/bases/anthropic/anthropic-cache-breakpoints';
import { GoogleGenAIChatProvider } from '#/kosong/provider/bases/google-genai/google-genai';
import { authPrincipalFingerprint } from '#/kosong/provider/bases/request-auth';
import { providerImagePolicy } from '#/kosong/provider/providerImagePolicy';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { BlobStoreService } from '#/persistence/backends/node-fs/blobStoreService';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { makeSessionContext } from '#/session/sessionContext/sessionContext';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_B64 = PNG_BYTES.toString('base64');
const PNG_DATA_URL = `data:image/png;base64,${PNG_B64}`;

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly json: Record<string, unknown>;
}

type LoopbackHandler = (
  req: RecordedRequest,
  res: ServerResponse,
  rawReq: IncomingMessage,
) => void | Promise<void>;

interface LoopbackServer {
  readonly origin: string;
  readonly requests: RecordedRequest[];
  readonly close: () => Promise<void>;
}

const activeServers: LoopbackServer[] = [];
const activeTempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'KIKI_LLM_STREAM_IDLE_TIMEOUT_MS'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Expected object, got ${typeof value}`);
  return value;
}

function asRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('Expected array of objects');
  return value.map((item) => asRecord(item));
}

function messagesOf(req: RecordedRequest): Record<string, unknown>[] {
  return asRecords(req.json['messages']);
}

function contentsOf(req: RecordedRequest): Record<string, unknown>[] {
  return asRecords(req.json['contents']);
}

function toolsOf(req: RecordedRequest): Record<string, unknown>[] {
  return asRecords(req.json['tools']);
}

function partsOfTurn(turn: Record<string, unknown>): Record<string, unknown>[] {
  return asRecords(turn['parts']);
}

async function startLoopback(handler: LoopbackHandler): Promise<LoopbackServer> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBytes = Buffer.concat(chunks);
      const bodyBytes = req.headers['content-encoding'] === 'gzip' ? gunzipSync(rawBytes) : rawBytes;
      const bodyText = bodyBytes.toString('utf8');
      let parsed: Record<string, unknown> = {};
      if (bodyText.length > 0) {
        const decoded: unknown = JSON.parse(bodyText);
        if (isRecord(decoded)) parsed = decoded;
      }
      const record: RecordedRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        json: parsed,
      };
      requests.push(record);
      void Promise.resolve(handler(record, res, req)).catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error) }));
      });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address !== 'object') throw new Error('Loopback server failed to bind');
  const loopback: LoopbackServer = {
    origin: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
  activeServers.push(loopback);
  return loopback;
}

function sendJson(res: ServerResponse, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function anthropicSseString(events: readonly Record<string, unknown>[]): string {
  return events
    .map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

function sendAnthropicSse(
  res: ServerResponse,
  events: readonly Record<string, unknown>[],
  headers: Record<string, string> = {},
): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers });
  res.end(anthropicSseString(events));
}

function sendGeminiSse(
  res: ServerResponse,
  chunks: readonly Record<string, unknown>[],
  headers: Record<string, string> = {},
): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers });
  res.end(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(''));
}

function anthropicStart(id = 'msg_loopback'): Record<string, unknown> {
  return {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: 'fixture-model',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  };
}

function blockStart(index: number, contentBlock: Record<string, unknown>): Record<string, unknown> {
  return { type: 'content_block_start', index, content_block: contentBlock };
}

function blockDelta(index: number, delta: Record<string, unknown>): Record<string, unknown> {
  return { type: 'content_block_delta', index, delta };
}

function blockStop(index: number): Record<string, unknown> {
  return { type: 'content_block_stop', index };
}

function anthropicEnd(stopReason: string, usage?: Record<string, unknown>): Record<string, unknown>[] {
  return [
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      ...(usage !== undefined ? { usage } : {}),
    },
    { type: 'message_stop' },
  ];
}

function anthropicJsonResponse(
  content: readonly Record<string, unknown>[],
  stopReason: string,
  usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 5 },
): Record<string, unknown> {
  return {
    id: 'msg_json_loopback',
    type: 'message',
    role: 'assistant',
    model: 'fixture-model',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
}

function geminiTextChunk(text: string, finishReason = 'STOP'): Record<string, unknown> {
  return {
    candidates: [
      {
        content: { role: 'model', parts: [{ text }] },
        finishReason,
      },
    ],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
  };
}

function nativePlan(
  protocol: NativeToolProtocol,
  slot: NativeToolsConfig['anthropic'],
  replayScopeHeaders?: readonly string[],
): NativeToolRequestPlan {
  const config: NativeToolsConfig = protocol === 'anthropic'
    ? { anthropic: slot }
    : { 'google-genai': slot as NativeToolsConfig['google-genai'] };
  const descriptors = compileNativeToolDescriptors(protocol, config);
  return buildNativeToolRequestPlan(protocol, descriptors, replayScopeHeaders);
}

function userMessage(text: string): Message {
  return { role: 'user', content: [{ type: 'text', text }], toolCalls: [] };
}

const LOOKUP_TOOL: Tool = {
  name: 'Lookup',
  description: 'Look up a record by query.',
  parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) await server.close();
  }
  while (activeTempDirs.length > 0) {
    const dir = activeTempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('Anthropic native tools loopback', () => {
  it('sends mixed local and native wire tools with last-tool cache breakpoint, merged betas, custom headers, and replay scope', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendAnthropicSse(
        res,
        [
          anthropicStart(),
          blockStart(0, { type: 'server_tool_use', id: 'srv_scope_1', name: 'web_search', input: {} }),
          blockDelta(0, { type: 'input_json_delta', partial_json: '{"query":"scope test"}' }),
          blockStop(0),
          blockStart(1, { type: 'text', text: '' }),
          blockDelta(1, { type: 'text_delta', text: 'Native ok' }),
          blockStop(1),
          ...anthropicEnd('end_turn', { output_tokens: 8 }),
        ],
        { 'x-cpr-replay-scope': 'scope-abc' },
      );
    });
    const plan = nativePlan('anthropic', {
      tools: [
        { type: 'web_search_20250305', max_uses: 3 },
        { type: 'custom_future_tool_20990101', foo: 'bar' },
      ],
      headers: {
        'anthropic-beta': 'custom-beta-2026-01, interleaved-thinking-2025-05-14, custom-beta-2026-01',
        'x-custom-native': 'yes',
      },
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      defaultHeaders: { 'anthropic-beta': 'default-beta-2025-01' },
    });

    const result = await generate(provider, 'You are concise.', [LOOKUP_TOOL], [userMessage('Hi')], undefined, {
      nativeTools: plan,
    });

    expect(loopback.requests).toHaveLength(1);
    const req = loopback.requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/v1/messages');
    expect(req.headers['x-api-key']).toBe('YOUR_API_KEY');
    expect(req.headers['x-custom-native']).toBe('yes');

    const betaHeader = String(req.headers['anthropic-beta'] ?? '');
    const betaTokens = betaHeader.split(',').map((token) => token.trim()).filter((token) => token.length > 0);
    expect(betaTokens).toEqual(expect.arrayContaining([
      'custom-beta-2026-01',
      'interleaved-thinking-2025-05-14',
      'default-beta-2025-01',
    ]));
    expect(new Set(betaTokens).size).toBe(betaTokens.length);
    expect('betas' in req.json).toBe(false);

    const wireTools = toolsOf(req);
    expect(wireTools).toHaveLength(3);
    expect(wireTools[0]!['name']).toBe('Lookup');
    expect(wireTools[0]!['cache_control']).toBeUndefined();
    expect(wireTools[1]).toMatchObject({ type: 'web_search_20250305', max_uses: 3 });
    expect(wireTools[1]!['cache_control']).toBeUndefined();
    expect(wireTools[2]).toMatchObject({
      type: 'custom_future_tool_20990101',
      foo: 'bar',
      cache_control: { type: 'ephemeral' },
    });
    expect(wireTools.filter((tool) => tool['cache_control'] !== undefined)).toHaveLength(1);

    expect(result.observedReplayScope).toBe('x-cpr-replay-scope=scope-abc');
    const replay = result.message.native?.replay;
    expect(replay).toBeDefined();
    expect(replay?.origin).toBe(
      formatNativeReplayOrigin(replay!.origin.split('\0scope:')[0]!, result.observedReplayScope),
    );
    expect(replay?.origin).not.toContain('scope-abc');
    expect(replay?.origin).toContain('\0scope:sha256:');
    expect(JSON.parse(replay!.origin.split('\0scope:')[0]!) as unknown[]).toHaveLength(6);
  });

  it('omits tools and tool_choice when local tools and native tools are both empty', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendAnthropicSse(res, [
        anthropicStart(),
        blockStart(0, { type: 'text', text: '' }),
        blockDelta(0, { type: 'text_delta', text: 'plain answer' }),
        blockStop(0),
        ...anthropicEnd('end_turn', { output_tokens: 4 }),
      ]);
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
    });

    const result = await generate(provider, '', [], [userMessage('Hi')], undefined, {
      toolChoice: 'auto',
    });

    expect(result.finishReason).toBe('completed');
    const req = loopback.requests[0]!;
    expect('tools' in req.json).toBe(false);
    expect('tool_choice' in req.json).toBe(false);
    expect(result.message.native).toBeUndefined();
  });

  it('routes interleaved input_json_delta only to tool_use blocks and merges citations into deduped native facts', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendAnthropicSse(res, [
        anthropicStart('msg_interleaved'),
        blockStart(0, { type: 'server_tool_use', id: 'srv_search_1', name: 'web_search', input: {} }),
        blockDelta(0, { type: 'input_json_delta', partial_json: '{"query"' }),
        blockDelta(0, { type: 'input_json_delta', partial_json: ':"anthropic ' }),
        blockDelta(0, { type: 'input_json_delta', partial_json: 'native"}' }),
        blockStop(0),
        blockStart(1, {
          type: 'web_search_tool_result',
          tool_use_id: 'srv_search_1',
          content: [
            {
              type: 'web_search_result',
              url: 'https://example.test/result',
              title: 'Result Title',
              encrypted_content: 'opaque-encrypted-blob',
            },
          ],
        }),
        blockStop(1),
        blockStart(2, { type: 'tool_use', id: 'toolu_local1', name: 'Lookup', input: {} }),
        blockDelta(2, { type: 'input_json_delta', partial_json: '{"q"' }),
        blockDelta(2, { type: 'input_json_delta', partial_json: ':"x"}' }),
        blockStop(2),
        blockStart(3, { type: 'text', text: '' }),
        blockDelta(3, { type: 'text_delta', text: 'Here is the cited answer.' }),
        blockDelta(3, {
          type: 'citations_delta',
          citation: {
            type: 'web_search_result_location',
            url: 'https://example.test/result',
            title: 'Result Title',
            cited_text: 'anthropic native snippet',
          },
        }),
        blockStop(3),
        ...anthropicEnd('end_turn', {
          output_tokens: 15,
          server_tool_use: { web_search_requests: 1 },
        }),
      ]);
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
    });
    const receivedParts: StreamedMessagePart[] = [];

    const result = await generate(
      provider,
      '',
      [LOOKUP_TOOL],
      [userMessage('Search and look up')],
      {
        onMessagePart: (part) => {
          receivedParts.push(part);
        },
      },
      { nativeTools: nativePlan('anthropic', [{ type: 'web_search_20250305' }]) },
    );

    expect(result.message.toolCalls).toHaveLength(1);
    expect(result.message.toolCalls[0]).toMatchObject({
      id: 'toolu_local1',
      name: 'Lookup',
      arguments: '{"q":"x"}',
    });
    const toolParts = receivedParts.filter((part) => part.type === 'tool_call_part');
    expect(toolParts.map((part) => (part.type === 'tool_call_part' ? part.argumentsPart : ''))).toEqual([
      '{"q"',
      ':"x"}',
    ]);
    for (const part of toolParts) {
      if (part.type === 'tool_call_part') expect(part.index).toBe(2);
    }
    expect(JSON.stringify(receivedParts)).not.toContain('srv_search_1');

    const facts = readEffectiveMessageNativeFacts(result.message);
    const searchFacts = facts.filter((fact) => fact.category === 'web' && fact.toolName === 'web_search');
    expect(searchFacts).toHaveLength(1);
    expect(searchFacts[0]).toMatchObject({
      protocol: 'anthropic',
      category: 'web',
      toolName: 'web_search',
      status: 'completed',
      query: 'anthropic native',
    });
    expect(searchFacts[0]?.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'https://example.test/result',
          title: 'Result Title',
          snippet: 'anthropic native snippet',
        }),
      ]),
    );
    expect(JSON.stringify(facts)).not.toContain('opaque-encrypted-blob');
    expect(readNativeServerToolUsage(result.serverToolUsage)?.webSearchCalls).toBe(1);
    expect(result.message.native?.replay?.items.length).toBeGreaterThanOrEqual(4);
  });

  it('parses non-stream web_fetch, search error, code/bash results, and custom server tools into native facts', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendJson(res, anthropicJsonResponse([
        {
          type: 'server_tool_use',
          id: 'srv_fetch_1',
          name: 'web_fetch',
          input: { url: 'https://example.test/page' },
        },
        {
          type: 'web_fetch_tool_result',
          tool_use_id: 'srv_fetch_1',
          content: { type: 'web_fetch_result', url: 'https://example.test/page', title: 'Fetched Title' },
        },
        {
          type: 'server_tool_use',
          id: 'srv_err_1',
          name: 'web_search',
          input: { query: 'too many searches' },
        },
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srv_err_1',
          content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
        },
        {
          type: 'server_tool_use',
          id: 'srv_code_1',
          name: 'code_execution',
          input: { code: 'print(6*7)', language: 'python' },
        },
        {
          type: 'code_execution_tool_result',
          tool_use_id: 'srv_code_1',
          content: { type: 'code_execution_result', stdout: '42\n', stderr: '', return_code: 0 },
        },
        {
          type: 'server_tool_use',
          id: 'srv_bash_1',
          name: 'bash_code_execution',
          input: { command: 'echo hello' },
        },
        {
          type: 'bash_code_execution_tool_result',
          tool_use_id: 'srv_bash_1',
          content: { type: 'bash_code_execution_result', stdout: 'hello\n', stderr: '', return_code: 0 },
        },
        {
          type: 'server_tool_use',
          id: 'srv_custom_1',
          name: 'future_sandbox_tool',
          input: { mode: 'fast' },
        },
        {
          type: 'future_sandbox_tool_tool_result',
          tool_use_id: 'srv_custom_1',
          content: 'custom sandbox output',
        },
      ], 'end_turn', {
        input_tokens: 12,
        output_tokens: 20,
        server_tool_use: { web_fetch_requests: 1, web_search_requests: 1 },
      }));
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: false,
      defaultMaxTokens: 1024,
    });

    const result = await generate(provider, '', [], [userMessage('Run native tools')]);

    const facts = readEffectiveMessageNativeFacts(result.message);
    const fetchFact = facts.find((fact) => fact.toolName === 'web_fetch');
    expect(fetchFact).toMatchObject({ category: 'web', status: 'completed' });
    expect(fetchFact?.sources).toEqual(
      expect.arrayContaining([expect.objectContaining({ url: 'https://example.test/page', title: 'Fetched Title' })]),
    );

    const failedSearch = facts.find((fact) => fact.id === 'srv_err_1');
    expect(failedSearch).toMatchObject({ status: 'failed', summary: 'max_uses_exceeded' });

    const codeFacts = facts.filter((fact) => fact.category === 'code');
    expect(codeFacts.length).toBe(2);
    const codeFact = facts.find((fact) => fact.id === 'srv_code_1');
    expect(codeFact?.codeExecution).toMatchObject({ language: 'python', code: 'print(6*7)', stdout: '42\n' });
    const bashFact = facts.find((fact) => fact.id === 'srv_bash_1');
    expect(bashFact?.codeExecution?.stdout).toBe('hello\n');

    const customFact = facts.find((fact) => fact.id === 'srv_custom_1');
    expect(customFact).toMatchObject({ category: 'custom', status: 'completed', summary: 'custom sandbox output' });

    const serverUsage = readNativeServerToolUsage(result.serverToolUsage);
    expect(serverUsage?.webFetchCalls).toBe(1);
    expect(serverUsage?.webSearchCalls).toBe(1);
    expect(serverUsage?.codeExecutionCalls).toBe(2);
    expect(serverUsage?.otherCalls).toBe(1);

    for (const blockType of [
      'web_fetch_tool_result',
      'code_execution_tool_result',
      'bash_code_execution_tool_result',
      'text_editor_code_execution_tool_result',
    ]) {
      expect(isCacheableAnthropicBlock({ type: blockType })).toBe(true);
    }
    expect(isCacheableAnthropicBlock({ type: 'definitely_not_cacheable_block_xyz' })).toBe(false);
  });

  it('continues stream pause_turn by appending raw assistant blocks, summing usage, and merging replay items', async () => {
    const loopback = await startLoopback((_req, res) => {
      const callIndex = loopback.requests.length;
      if (callIndex === 1) {
        sendAnthropicSse(res, [
          anthropicStart('msg_hop_1'),
          blockStart(0, { type: 'server_tool_use', id: 'srv_pause_1', name: 'web_search', input: {} }),
          blockDelta(0, { type: 'input_json_delta', partial_json: '{"query":"hop one"}' }),
          blockStop(0),
          blockStart(1, { type: 'text', text: '' }),
          blockDelta(1, { type: 'text_delta', text: 'Partial answer' }),
          blockStop(1),
          ...anthropicEnd('pause_turn', { output_tokens: 20, server_tool_use: { web_search_requests: 1 } }),
        ]);
        return;
      }
      sendAnthropicSse(res, [
        anthropicStart('msg_hop_2'),
        blockStart(0, { type: 'text', text: '' }),
        blockDelta(0, { type: 'text_delta', text: 'Done final' }),
        blockStop(0),
        ...anthropicEnd('end_turn', { output_tokens: 15 }),
      ]);
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
    });

    const result = await generate(provider, '', [], [userMessage('Search until done')]);

    expect(loopback.requests).toHaveLength(2);
    const m0 = messagesOf(loopback.requests[0]!);
    const m1 = messagesOf(loopback.requests[1]!);
    expect(m0).toHaveLength(1);
    expect(m1).toHaveLength(2);
    expect(m1.slice(0, m0.length)).toEqual(m0);
    expect(m1[1]!['role']).toBe('assistant');
    const assistantBlocks = asRecords(m1[1]!['content']);
    expect(assistantBlocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'server_tool_use',
          id: 'srv_pause_1',
          name: 'web_search',
          input: { query: 'hop one' },
        }),
        expect.objectContaining({ type: 'text', text: 'Partial answer' }),
      ]),
    );

    expect(result.finishReason).toBe('completed');
    expect(result.rawFinishReason).toBe('end_turn');
    expect(result.usage?.output).toBe(35);
    const textOut = result.message.content
      .filter((part) => part.type === 'text')
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('');
    expect(textOut).toContain('Partial answer');
    expect(textOut).toContain('Done final');
    const replayItems = result.message.native?.replay?.items ?? [];
    expect(replayItems.some((block) => block['id'] === 'srv_pause_1')).toBe(true);
    expect(replayItems.some((block) => block['text'] === 'Done final')).toBe(true);
    expect(readNativeServerToolUsage(result.serverToolUsage)?.webSearchCalls).toBe(1);
  });

  it('stops pause_turn without infinite loops on empty, repeated, or max-hop-bounded responses', async () => {
    const emptyLoopback = await startLoopback((_req, res) => {
      sendAnthropicSse(res, [anthropicStart(), ...anthropicEnd('pause_turn', { output_tokens: 3 })]);
    });
    const emptyProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: emptyLoopback.origin,
      stream: true,
    });
    const emptyResult = await generate(emptyProvider, '', [], [userMessage('Pause')]);
    expect(emptyLoopback.requests).toHaveLength(1);
    expect(emptyResult.finishReason).toBe('paused');
    expect(emptyResult.rawFinishReason).toBe('pause_turn');

    const repeatLoopback = await startLoopback((_req, res) => {
      sendAnthropicSse(res, [
        anthropicStart(),
        blockStart(0, { type: 'server_tool_use', id: 'srv_same_id', name: 'web_search', input: { query: 'same' } }),
        blockStop(0),
        ...anthropicEnd('pause_turn', { output_tokens: 4 }),
      ]);
    });
    const repeatProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: repeatLoopback.origin,
      stream: true,
    });
    const repeatResult = await generate(repeatProvider, '', [], [userMessage('Pause')]);
    expect(repeatLoopback.requests).toHaveLength(2);
    expect(repeatResult.finishReason).toBe('paused');

    const maxHopLoopback = await startLoopback((_req, res) => {
      const hop = maxHopLoopback.requests.length;
      sendAnthropicSse(res, [
        anthropicStart(`msg_max_${String(hop)}`),
        blockStart(0, {
          type: 'server_tool_use',
          id: `srv_hop_${String(hop)}`,
          name: 'web_search',
          input: { query: `hop ${String(hop)}` },
        }),
        blockStop(0),
        ...anthropicEnd('pause_turn', { output_tokens: 4 }),
      ]);
    });
    const basePlan = nativePlan('anthropic', [{ type: 'web_search_20250305' }]);
    const maxHopPlan: NativeToolRequestPlan = {
      ...basePlan,
      requestConfig: { maxPauseTurnHops: 3 },
    };
    const maxHopProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: maxHopLoopback.origin,
      stream: true,
    });
    const maxHopResult = await generate(maxHopProvider, '', [], [userMessage('Pause')], undefined, {
      nativeTools: maxHopPlan,
    });
    expect(maxHopLoopback.requests).toHaveLength(4);
    expect(maxHopResult.finishReason).toBe('paused');
    expect(maxHopResult.rawFinishReason).toBe('pause_turn');
  });

  it('continues non-stream pause_turn JSON responses to completion', async () => {
    const loopback = await startLoopback((_req, res) => {
      if (loopback.requests.length === 1) {
        sendJson(res, anthropicJsonResponse([
          { type: 'server_tool_use', id: 'srv_np_1', name: 'web_search', input: { query: 'nonstream pause' } },
          { type: 'text', text: 'Working' },
        ], 'pause_turn', { input_tokens: 9, output_tokens: 7 }));
        return;
      }
      sendJson(res, anthropicJsonResponse([
        { type: 'text', text: 'Finished' },
      ], 'end_turn', { input_tokens: 12, output_tokens: 5 }));
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: false,
      defaultMaxTokens: 1024,
    });

    const result = await generate(provider, '', [], [userMessage('Nonstream pause')]);

    expect(loopback.requests).toHaveLength(2);
    const m1 = messagesOf(loopback.requests[1]!);
    expect(m1).toHaveLength(2);
    expect(m1[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'server_tool_use', id: 'srv_np_1', name: 'web_search', input: { query: 'nonstream pause' } },
        { type: 'text', text: 'Working' },
      ],
    });
    expect(result.finishReason).toBe('completed');
    expect(result.usage?.output).toBe(12);
  });

  it.each(['socket_drop', 'overloaded_error'] as const)(
    'marks mid-stream failure after server_tool_use as executed and non-retryable (%s)',
    async (mode) => {
      const loopback = await startLoopback((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(anthropicSseString([
          anthropicStart('msg_barrier'),
          blockStart(0, { type: 'server_tool_use', id: 'srv_barrier_1', name: 'web_search', input: {} }),
          blockDelta(0, { type: 'input_json_delta', partial_json: '{"query":"barrier"}' }),
        ]));
        setTimeout(() => {
          if (mode === 'socket_drop') {
            res.destroy();
          } else {
            res.end(anthropicSseString([
              { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded mid-search' } },
            ]));
          }
        }, 20);
      });
      const provider = new AnthropicChatProvider({
        model: 'fixture-model',
        apiKey: 'YOUR_API_KEY',
        baseUrl: loopback.origin,
        stream: true,
      });

      let caught: unknown;
      try {
        await generate(provider, '', [], [userMessage('Trigger barrier')]);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(readAttachedErrorDetails(caught as object)?.['server_tool_executed']).toBe(true);
      expect(isRetryableGenerateError(caught)).toBe(false);
    },
  );

  it('replays same-origin native blocks verbatim on Anthropic follow-up', async () => {
    let turn = 0;
    const loopback = await startLoopback((_req, res) => {
      turn += 1;
      if (turn === 1) {
        sendAnthropicSse(
          res,
          [
            anthropicStart('msg_same_a'),
            blockStart(0, { type: 'server_tool_use', id: 'srv_same_a', name: 'web_search', input: {} }),
            blockDelta(0, { type: 'input_json_delta', partial_json: '{"query":"same origin"}' }),
            blockStop(0),
            blockStart(1, {
              type: 'web_search_tool_result',
              tool_use_id: 'srv_same_a',
              content: [{ type: 'web_search_result', url: 'https://example.test/same', title: 'Same Source' }],
            }),
            blockStop(1),
            blockStart(2, { type: 'text', text: '' }),
            blockDelta(2, { type: 'text_delta', text: 'Answer with search' }),
            blockStop(2),
            ...anthropicEnd('end_turn', { output_tokens: 9 }),
          ],
          { 'x-cpr-replay-scope': 'anth-scope-1' },
        );
        return;
      }
      sendAnthropicSse(res, [
        anthropicStart('msg_same_b'),
        blockStart(0, { type: 'text', text: '' }),
        blockDelta(0, { type: 'text_delta', text: 'Follow up ok' }),
        blockStop(0),
        ...anthropicEnd('end_turn', { output_tokens: 5 }),
      ]);
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
    });

    const first = await generate(provider, '', [], [userMessage('Turn 1')]);
    const replay = first.message.native?.replay;
    expect(replay).toBeDefined();
    expect(replay!.items.length).toBeGreaterThanOrEqual(3);

    await generate(provider, '', [], [userMessage('Turn 1'), first.message], undefined, {
      nativeReplayOrigin: replay!.origin,
    });

    const m2 = messagesOf(loopback.requests[1]!);
    const assistantTurn = m2.find((m) => m['role'] === 'assistant');
    expect(assistantTurn).toBeDefined();
    const outboundBlocks = asRecords(assistantTurn!['content']).map((block) =>
      Object.fromEntries(Object.entries(block).filter(([key]) => key !== 'cache_control')));
    expect(outboundBlocks).toEqual(replay!.items);
  });

  it.each([true, false])(
    'projects cross-origin Anthropic native facts without server blocks and respects image support (%s)',
    async (targetSupportsImageInput) => {
      const loopback = await startLoopback((_req, res) => {
        sendJson(res, anthropicJsonResponse([{ type: 'text', text: 'ok' }], 'end_turn'));
      });
      const provider = new AnthropicChatProvider({
        model: 'fixture-model',
        apiKey: 'YOUR_API_KEY',
        baseUrl: loopback.origin,
        stream: false,
        defaultMaxTokens: 1024,
      });
      const foreignAssistant: Message = {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I searched earlier.' },
          { type: 'think', think: 'foreign reasoning', encrypted: 'opaque-thinking-sig' },
          { type: 'image_url', imageUrl: { url: PNG_DATA_URL, mimeType: 'image/png' } },
        ],
        toolCalls: [{ type: 'function', id: 'toolu_cross_1', name: 'Lookup', arguments: '{"q":"hi"}' }],
        native: {
          facts: [
            {
              id: 'srv_cross_1',
              protocol: 'anthropic',
              category: 'web',
              toolName: 'web_search',
              status: 'completed',
              query: 'prior native query',
              sources: [{ url: 'https://example.test/prior', title: 'Prior Source' }],
            },
          ],
          replay: {
            protocol: 'anthropic',
            origin: '["anthropic","https://other-endpoint.test","other-model"]',
            contentDigest: 'foreign-digest',
            items: [
              { type: 'server_tool_use', id: 'srv_cross_1', name: 'web_search', input: { query: 'prior native query' } },
              { type: 'web_search_tool_result', tool_use_id: 'srv_cross_1', content: [] },
              { type: 'thinking', thinking: 'foreign sig', signature: 'sig_foreign' },
            ],
          },
        },
      };
      const toolMsg: Message = {
        role: 'tool',
        toolCallId: 'toolu_cross_1',
        name: 'Lookup',
        content: [{ type: 'text', text: 'lookup result text' }],
        toolCalls: [],
      };

      await generate(
        provider,
        '',
        [LOOKUP_TOOL],
        [userMessage('Earlier question'), foreignAssistant, toolMsg, userMessage('Next question')],
        undefined,
        { targetSupportsImageInput },
      );

      const outbound = messagesOf(loopback.requests[0]!);
      const assistantIdx = outbound.findIndex((m) =>
        asRecords(m['content']).some((b) => b['type'] === 'tool_use'));
      expect(assistantIdx).toBeGreaterThanOrEqual(0);
      const assistantBlocks = asRecords(outbound[assistantIdx]!['content']);
      expect(assistantBlocks.some((b) => b['type'] === 'server_tool_use')).toBe(false);
      expect(assistantBlocks.some((b) => b['type'] === 'web_search_tool_result')).toBe(false);
      expect(assistantBlocks.some((b) => b['type'] === 'thinking')).toBe(false);
      expect(assistantBlocks.some((b) => b['type'] === 'image')).toBe(false);

      const serialized = JSON.stringify(outbound);
      expect(serialized).toContain('prior native query');
      expect(serialized).toContain('Prior Source');
      expect(serialized).not.toContain('srv_cross_1');

      const nextTurn = outbound[assistantIdx + 1]!;
      expect(nextTurn['role']).toBe('user');
      const nextBlocks = asRecords(nextTurn['content']);
      expect(nextBlocks.some((b) => b['type'] === 'tool_result' && b['tool_use_id'] === 'toolu_cross_1')).toBe(true);

      const hasAnyImage = outbound.some((m) => asRecords(m['content']).some((b) => b['type'] === 'image'));
      if (targetSupportsImageInput) {
        expect(hasAnyImage).toBe(true);
        const afterTool = outbound[assistantIdx + 2];
        expect(afterTool?.['role']).toBe('user');
        expect(asRecords(afterTool?.['content']).some((b) => b['type'] === 'image')).toBe(true);
      } else {
        expect(hasAnyImage).toBe(false);
      }
    },
  );

  it('touches stream idle activity on server tool deltas without forging text and still times out on true silence', async () => {
    const activeLoopback = await startLoopback((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(anthropicSseString([
        anthropicStart('msg_idle_active'),
        blockStart(0, { type: 'server_tool_use', id: 'srv_idle_1', name: 'web_search', input: {} }),
      ]));
      let step = 0;
      const timer = setInterval(() => {
        step += 1;
        res.write(': ping\n\n');
        res.write(anthropicSseString([
          blockDelta(0, { type: 'input_json_delta', partial_json: step % 2 === 0 ? '{"a":' : '"x"}' }),
        ]));
        if (step >= 7) {
          clearInterval(timer);
          res.end(anthropicSseString([
            blockStop(0),
            blockStart(1, { type: 'text', text: '' }),
            blockDelta(1, { type: 'text_delta', text: 'Idle survived' }),
            blockStop(1),
            ...anthropicEnd('end_turn', { output_tokens: 6 }),
          ]));
        }
      }, 40);
      res.on('close', () => clearInterval(timer));
    });
    const activeProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: activeLoopback.origin,
      stream: true,
    });
    const nativeActivity = vi.fn();
    const receivedParts: StreamedMessagePart[] = [];

    const activeResult = await generate(
      activeProvider,
      '',
      [],
      [userMessage('Idle active')],
      {
        onMessagePart: (part) => {
          receivedParts.push(part);
        },
      },
      { streamIdleTimeoutMs: 150, onNativeActivity: nativeActivity },
    );

    expect(activeResult.finishReason).toBe('completed');
    expect(nativeActivity.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(receivedParts.filter((part) => part.type === 'tool_call_part')).toHaveLength(0);

    const silentLoopback = await startLoopback((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(anthropicSseString([
        anthropicStart('msg_idle_silent'),
        blockStart(0, { type: 'server_tool_use', id: 'srv_silent_1', name: 'web_search', input: {} }),
      ]));
      const timer = setTimeout(() => {
        res.end(anthropicSseString([
          blockDelta(0, { type: 'input_json_delta', partial_json: '{"query":"late"}' }),
          blockStop(0),
          ...anthropicEnd('end_turn', { output_tokens: 2 }),
        ]));
      }, 450);
      res.on('close', () => clearTimeout(timer));
    });
    const silentProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: silentLoopback.origin,
      stream: true,
    });

    let caught: unknown;
    try {
      await generate(silentProvider, '', [], [userMessage('Idle silent')], undefined, {
        streamIdleTimeoutMs: 120,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(APITimeoutError);
  });
});

describe('Google Gemini native tools loopback', () => {
  it('sends verbatim native-only tools, generationConfig extras, custom headers, and captures stream replay scope', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendGeminiSse(
        res,
        [
          {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'gemini native ok' }] },
                groundingMetadata: {
                  webSearchQueries: ['gemini scope query'],
                  groundingChunks: [{ web: { uri: 'https://example.test/g-scope', title: 'G Scope' } }],
                },
              },
            ],
          },
          {
            candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
          },
        ],
        { 'x-cpr-replay-scope': 'gem-scope-1' },
      );
    });
    const plan = nativePlan('google-genai', {
      tools: [
        { googleSearch: {} },
        { urlContext: {} },
        { codeExecution: {} },
        { customSearchTool: { mode: 'deep' } },
      ],
      headers: { 'x-native-gemini': 'g1' },
      request_config: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: '16:9' },
      },
    });
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });

    const result = await generate(provider, 'Gemini system', [], [userMessage('Hello gemini')], undefined, {
      nativeTools: plan,
    });

    expect(loopback.requests).toHaveLength(1);
    const req = loopback.requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.path).toContain('/models/fixture-gemini:streamGenerateContent');
    expect(req.headers['x-native-gemini']).toBe('g1');
    expect(req.headers['x-goog-api-key']).toBe('YOUR_API_KEY');

    expect(req.json['tools']).toEqual([
      { googleSearch: {} },
      { urlContext: {} },
      { codeExecution: {} },
      { customSearchTool: { mode: 'deep' } },
    ]);
    expect('toolConfig' in req.json).toBe(false);
    const generationConfig = asRecord(req.json['generationConfig']);
    expect(generationConfig['responseModalities']).toEqual(['TEXT', 'IMAGE']);
    expect(generationConfig['imageConfig']).toEqual({ aspectRatio: '16:9' });

    expect(result.finishReason).toBe('completed');
    expect(result.observedReplayScope).toBe('x-cpr-replay-scope=gem-scope-1');
    expect(result.message.native?.replay?.origin).not.toContain('gem-scope-1');
    expect(result.message.native?.replay?.origin).toContain('\0scope:sha256:');
    expect(result.message.native?.replay?.origin).toBe(
      formatNativeReplayOrigin(result.message.native!.replay!.origin.split('\0scope:')[0]!, result.observedReplayScope),
    );
  });

  it('omits tools and toolConfig when both local and native tools are empty, and mixes local tools verbatim otherwise', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendGeminiSse(res, [geminiTextChunk('ok')]);
    });
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });

    await generate(provider, '', [], [userMessage('Empty tools')], undefined, { toolChoice: 'auto' });
    const emptyReq = loopback.requests[0]!;
    expect('tools' in emptyReq.json).toBe(false);
    expect('toolConfig' in emptyReq.json).toBe(false);

    const plan = nativePlan('google-genai', [{ googleSearch: {} }]);
    await generate(provider, '', [LOOKUP_TOOL], [userMessage('Mixed tools')], undefined, {
      nativeTools: plan,
      toolChoice: 'auto',
    });
    const mixedReq = loopback.requests[1]!;
    const wireTools = toolsOf(mixedReq);
    expect(wireTools).toHaveLength(2);
    expect(wireTools[0]!['functionDeclarations']).toEqual([
      expect.objectContaining({ name: 'Lookup' }),
    ]);
    expect(wireTools[1]).toEqual({ googleSearch: {} });
    expect(wireTools[0]).not.toHaveProperty('googleSearch');
    expect(mixedReq.json['toolConfig']).toBeDefined();
  });

  it('accumulates grounding, urlContext, codeExecution, and materialized inlineData into facts, usage, and base64-free replay', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendGeminiSse(
        res,
        [
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { text: 'Searching and running code.' },
                    { executableCode: { language: 'python', code: 'print(40+2)' } },
                    { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '42\n' } },
                    { inlineData: { mimeType: 'image/png', data: PNG_B64 }, thoughtSignature: 'sig-img-1' },
                  ],
                },
                groundingMetadata: {
                  webSearchQueries: ['gemini query'],
                  groundingChunks: [{ web: { uri: 'https://example.test/g1', title: 'G1' } }],
                  groundingSupports: [
                    {
                      segment: { text: 'Searching and running code.', startIndex: 0, endIndex: 10 },
                      groundingChunkIndices: [0],
                    },
                  ],
                },
                urlContextMetadata: {
                  urlMetadata: [
                    {
                      retrievedUrl: 'https://example.test/fetch-me',
                      urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS',
                    },
                  ],
                },
              },
            ],
          },
          {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: ' Done.' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
          },
        ],
        { 'x-cpr-replay-scope': 'gem-native-scope' },
      );
    });
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });
    const materializeNativeMedia = vi.fn(async (_input: NativeMediaMaterializeInput) => ({
      fileId: 'file_img_1',
      url: 'kimi-file://file_img_1',
      mimeType: 'image/png',
      size: PNG_BYTES.byteLength,
      name: 'img.png',
    }));
    const partsSeen: StreamedMessagePart[] = [];

    const result = await generate(
      provider,
      '',
      [],
      [userMessage('Run all gemini native tools')],
      {
        onMessagePart: (part) => {
          partsSeen.push(part);
        },
      },
      { nativeTools: nativePlan('google-genai', [{ googleSearch: {} }]), materializeNativeMedia },
    );

    expect(materializeNativeMedia).toHaveBeenCalledTimes(1);
    const materializeArg = materializeNativeMedia.mock.calls[0]?.[0];
    expect(materializeArg?.mimeType).toBe('image/png');
    expect(materializeArg?.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(materializeArg!.data).equals(PNG_BYTES)).toBe(true);

    const imagePartsInCallback = partsSeen.filter((part) => part.type === 'image_url');
    expect(imagePartsInCallback).toHaveLength(1);
    const imageInMessage = result.message.content.find((part) => part.type === 'image_url');
    expect(imageInMessage).toBeDefined();
    if (imageInMessage?.type === 'image_url') {
      expect(imageInMessage.imageUrl.url).toBe('kimi-file://file_img_1');
      expect(imageInMessage.imageUrl.attachment?.fileId).toBe('file_img_1');
      expect(imageInMessage.imageUrl.mimeType).toBe('image/png');
    }

    const facts = readEffectiveMessageNativeFacts(result.message);
    const searchFact = facts.find((fact) => fact.toolName === 'google_search');
    expect(searchFact).toMatchObject({ category: 'web', status: 'completed', query: 'gemini query' });
    expect(searchFact?.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'https://example.test/g1',
          title: 'G1',
          startIndex: 0,
          endIndex: 10,
        }),
      ]),
    );

    const urlFact = facts.find((fact) => fact.toolName === 'url_context');
    expect(urlFact).toMatchObject({
      category: 'web',
      status: 'completed',
      id: 'https://example.test/fetch-me',
    });

    const codeFact = facts.find((fact) => fact.category === 'code');
    expect(codeFact).toMatchObject({
      category: 'code',
      status: 'completed',
      codeExecution: {
        language: 'python',
        code: 'print(40+2)',
        stdout: '42\n',
        outcome: 'OUTCOME_OK',
      },
    });

    const mediaFact = facts.find((fact) => fact.category === 'media');
    expect(mediaFact).toMatchObject({
      toolName: 'image_generation',
      status: 'completed',
      fileIds: ['file_img_1'],
    });

    expect(result.serverToolUsage).toMatchObject({
      webSearchCalls: 1,
      webFetchCalls: 1,
      codeExecutionCalls: 1,
      imageGenerationCalls: 1,
    });

    const replayItems = result.message.native?.replay?.items ?? [];
    expect(replayItems.length).toBeGreaterThan(0);
    const serializedReplay = JSON.stringify(replayItems);
    expect(serializedReplay).not.toContain(PNG_B64);
    expect(serializedReplay).toContain('kiki_file_id');
    expect(serializedReplay).toContain('file_img_1');
    expect(serializedReplay).toContain('sig-img-1');
    expect(serializedReplay).toContain('thoughtSignature');
    expect(serializedReplay).toContain('executableCode');
    expect(serializedReplay).toContain('codeExecutionResult');
    expect(result.observedReplayScope).toBe('x-cpr-replay-scope=gem-native-scope');
  });

  it('materializes pure inlineData image before empty-response checks even with non-STOP finishReason', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendGeminiSse(res, [
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { inlineData: { mimeType: 'image/png', data: PNG_B64 }, thoughtSignature: 'sig-only-img' },
                ],
              },
              finishReason: 'MAX_TOKENS',
            },
          ],
        },
      ]);
    });
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });
    const materializeNativeMedia = vi.fn(async () => ({
      fileId: 'file_only_img',
      url: 'kimi-file://file_only_img',
      mimeType: 'image/png',
      size: PNG_BYTES.byteLength,
      name: 'only.png',
    }));

    const result = await generate(provider, '', [], [userMessage('Draw only')], undefined, {
      materializeNativeMedia,
    });

    expect(materializeNativeMedia).toHaveBeenCalledTimes(1);
    expect(result.finishReason).toBe('truncated');
    expect(result.message.content).toHaveLength(1);
    expect(result.message.content[0]?.type).toBe('image_url');
    expect(readEffectiveMessageNativeFacts(result.message).some((fact) => fact.category === 'media')).toBe(true);
    expect(readNativeServerToolUsage(result.serverToolUsage)?.imageGenerationCalls).toBe(1);
  });

  it('replays same-origin Gemini native parts from resolved data bytes with original order and thoughtSignatures', async () => {
    let turn = 0;
    const loopback = await startLoopback((_req, res) => {
      turn += 1;
      if (turn === 1) {
        sendGeminiSse(res, [
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { executableCode: { language: 'python', code: 'print(6*7)' }, thoughtSignature: 'sig-code-1' },
                    { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '42\n' } },
                    { inlineData: { mimeType: 'image/png', data: PNG_B64 }, thoughtSignature: 'sig-img-replay' },
                    { text: 'Image ready' },
                  ],
                },
              },
            ],
          },
          {
            candidates: [{ content: { role: 'model', parts: [], }, finishReason: 'STOP' }],
          },
        ]);
        return;
      }
      sendGeminiSse(res, [geminiTextChunk('turn 2 done')]);
    });
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });
    const materializeNativeMedia = vi.fn(async () => ({
      fileId: 'file_turn1_img',
      url: 'kimi-file://file_turn1_img',
      mimeType: 'image/png',
      size: PNG_BYTES.byteLength,
      name: 'turn1.png',
    }));

    const first = await generate(provider, '', [], [userMessage('Turn 1 gemini')], undefined, {
      materializeNativeMedia,
    });
    const replay = first.message.native?.replay;
    expect(replay).toBeDefined();

    const resolvedContent = first.message.content.map((part) =>
      part.type === 'image_url'
        ? { ...part, imageUrl: { ...part.imageUrl, id: 'file_turn1_img', url: PNG_DATA_URL } }
        : part);
    const resolvedMessage: Message = {
      ...first.message,
      content: resolvedContent,
      native: first.message.native === undefined
        ? undefined
        : {
            ...first.message.native,
            replay: {
              ...replay!,
              contentDigest: computeNativeContentDigest({ content: resolvedContent, toolCalls: first.message.toolCalls }),
            },
          },
    };

    await generate(
      provider,
      '',
      [],
      [userMessage('Turn 1 gemini'), resolvedMessage, userMessage('Continue')],
      undefined,
      { nativeReplayOrigin: replay!.origin, targetSupportsImageInput: true },
    );

    const modelTurns = contentsOf(loopback.requests[1]!).filter((turn) => turn['role'] === 'model');
    const replayTurn = modelTurns.find((turn) =>
      partsOfTurn(turn).some((part) => part['executableCode'] !== undefined));
    expect(replayTurn).toBeDefined();
    const parts = partsOfTurn(replayTurn!);
    const codeIdx = parts.findIndex((part) => isRecord(part['executableCode']));
    const resultIdx = parts.findIndex((part) => isRecord(part['codeExecutionResult']));
    const imgIdx = parts.findIndex((part) => isRecord(part['inlineData']));
    const textIdx = parts.findIndex((part) => part['text'] === 'Image ready');
    expect(codeIdx).toBeGreaterThanOrEqual(0);
    expect(resultIdx).toBeGreaterThan(codeIdx);
    expect(imgIdx).toBeGreaterThan(resultIdx);
    expect(textIdx).toBeGreaterThan(imgIdx);
    expect(parts[imgIdx]).toEqual({
      inlineData: { mimeType: 'image/png', data: PNG_B64 },
      thoughtSignature: 'sig-img-replay',
    });
    expect(JSON.stringify(loopback.requests[1]!.json)).not.toContain('kiki_file_id');
    expect(JSON.stringify(loopback.requests[1]!.json)).not.toContain('kimi-file://');
  });

  it('falls back to cross-origin without kimi-file:// when Gemini replay image bytes are unresolved or missing', async () => {
    let turn = 0;
    const loopback = await startLoopback((_req, res) => {
      turn += 1;
      if (turn === 1) {
        sendGeminiSse(res, [
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { executableCode: { language: 'python', code: 'print(9)' }, thoughtSignature: 'sig-code-missing' },
                    { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '9\n' } },
                    { inlineData: { mimeType: 'image/png', data: PNG_B64 }, thoughtSignature: 'sig-img-missing' },
                  ],
                },
              },
            ],
          },
          { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
        ]);
        return;
      }
      sendGeminiSse(res, [geminiTextChunk('cross fallback ok')]);
    });
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });
    const materializeNativeMedia = vi.fn(async () => ({
      fileId: 'file_missing_img',
      url: 'kimi-file://file_missing_img',
      mimeType: 'image/png',
      size: PNG_BYTES.byteLength,
      name: 'missing.png',
    }));

    const first = await generate(provider, '', [], [userMessage('Turn 1')], undefined, { materializeNativeMedia });
    const replayOrigin = first.message.native!.replay!.origin;

    await generate(
      provider,
      '',
      [],
      [userMessage('Turn 1'), first.message, userMessage('Unresolved kimi-file ref')],
      undefined,
      { nativeReplayOrigin: replayOrigin, targetSupportsImageInput: true },
    );
    const unresolvedBody = JSON.stringify(loopback.requests[1]!.json);
    expect(unresolvedBody).not.toContain('kimi-file://');
    expect(unresolvedBody).not.toContain('kiki_file_id');
    expect(unresolvedBody).not.toContain('sig-img-missing');
    expect(unresolvedBody).not.toContain('sig-code-missing');

    const noImageMessage: Message = {
      ...first.message,
      content: first.message.content.filter((part) => part.type !== 'image_url'),
    };
    await generate(
      provider,
      '',
      [],
      [userMessage('Turn 1'), noImageMessage, userMessage('Image deleted')],
      undefined,
      { nativeReplayOrigin: replayOrigin, targetSupportsImageInput: true },
    );
    const missingBody = JSON.stringify(loopback.requests[2]!.json);
    expect(missingBody).not.toContain('kimi-file://');
    expect(missingBody).not.toContain('kiki_file_id');
    expect(missingBody).not.toContain('sig-img-missing');
    expect(missingBody).not.toContain('sig-code-missing');
  });

  it.each([true, false])(
    'projects cross-origin Gemini native facts as evidence text with functionResponse adjacency and image policy (%s)',
    async (targetSupportsImageInput) => {
      const loopback = await startLoopback((_req, res) => {
        sendGeminiSse(res, [geminiTextChunk('cross ok')]);
      });
      const provider = new GoogleGenAIChatProvider({
        model: 'fixture-gemini',
        apiKey: 'YOUR_API_KEY',
        baseUrl: loopback.origin,
        stream: true,
        vertexai: false,
      });
      const foreignAssistant: Message = {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Earlier gemini answer' },
          { type: 'think', think: 'foreign thought', encrypted: 'foreign-thought-sig' },
          { type: 'image_url', imageUrl: { url: PNG_DATA_URL, mimeType: 'image/png' } },
        ],
        toolCalls: [
          {
            type: 'function',
            id: 'call_cross_1',
            name: 'Lookup',
            arguments: '{"a":1}',
            extras: { thought_signature_b64: 'sig-fn-call' },
          },
        ],
        native: {
          facts: [
            {
              id: 'gem-cross-1',
              protocol: 'google-genai',
              category: 'web',
              toolName: 'google_search',
              status: 'completed',
              query: 'cross gemini query',
              sources: [{ url: 'https://example.test/cross', title: 'Cross Source' }],
            },
          ],
          replay: {
            protocol: 'google-genai',
            origin: '["google-genai","https://other.test","other-gemini"]',
            contentDigest: 'foreign-gemini-digest',
            items: [
              { functionCall: { name: 'ServerSideHidden' }, thoughtSignature: 'native-handle-sig' },
            ],
          },
        },
      };
      const toolMsg: Message = {
        role: 'tool',
        toolCallId: 'call_cross_1',
        name: 'Lookup',
        content: [{ type: 'text', text: 'function result payload' }],
        toolCalls: [],
      };

      await generate(
        provider,
        '',
        [LOOKUP_TOOL],
        [userMessage('Before'), foreignAssistant, toolMsg, userMessage('After')],
        undefined,
        { targetSupportsImageInput },
      );

      const turns = contentsOf(loopback.requests[0]!);
      const fcIdx = turns.findIndex((turn) =>
        partsOfTurn(turn).some((part) => isRecord(part['functionCall']) && part['functionCall']['name'] === 'Lookup'));
      expect(fcIdx).toBeGreaterThanOrEqual(0);
      const modelParts = partsOfTurn(turns[fcIdx]!);
      expect(modelParts.some((part) => part['thoughtSignature'] !== undefined)).toBe(false);
      expect(modelParts.some((part) => isRecord(part['functionCall']) && part['functionCall']['name'] === 'ServerSideHidden')).toBe(false);
      expect(modelParts.some((part) => part['inlineData'] !== undefined)).toBe(false);
      expect(JSON.stringify(modelParts)).toContain('cross gemini query');
      expect(JSON.stringify(modelParts)).not.toContain('foreign-thought-sig');

      const responseTurn = turns[fcIdx + 1];
      expect(responseTurn?.['role']).toBe('user');
      const responseParts = partsOfTurn(responseTurn!);
      expect(responseParts.some((part) =>
        isRecord(part['functionResponse']) && part['functionResponse']['name'] === 'Lookup')).toBe(true);
      expect(responseParts.some((part) => part['inlineData'] !== undefined)).toBe(false);

      const hasInlineImage = turns.some((turn) => partsOfTurn(turn).some((part) => part['inlineData'] !== undefined));
      if (targetSupportsImageInput) {
        expect(hasInlineImage).toBe(true);
        const imageTurn = turns[fcIdx + 2];
        expect(imageTurn?.['role']).toBe('user');
        expect(partsOfTurn(imageTurn!).some((part) => isRecord(part['inlineData']) && part['inlineData']['data'] === PNG_B64)).toBe(true);
      } else {
        expect(hasInlineImage).toBe(false);
      }
    },
  );
});

function causeChainHasDetail(error: unknown, key: string, expected: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if (readAttachedErrorDetails(current)?.[key] === expected) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

function geminiModelTurnsWithReplay(req: RecordedRequest): Record<string, unknown>[] {
  return contentsOf(req).filter((turn) => turn['role'] === 'model');
}

describe('Wave 1 R1 slice D native tool invariants', () => {
  it('F1 Anthropic: weak 5-tuple baseline never overrides real auth principal for A to B while A to A still replays', async () => {
    let call = 0;
    const loopback = await startLoopback((_req, res) => {
      call += 1;
      sendAnthropicSse(res, [
        anthropicStart(`msg_acct_${String(call)}`),
        blockStart(0, { type: 'server_tool_use', id: 'srv_acct_A_block', name: 'web_search', input: { query: 'acct query' } }),
        blockStop(0),
        blockStart(1, {
          type: 'web_search_tool_result',
          tool_use_id: 'srv_acct_A_block',
          content: [{ type: 'web_search_result', url: 'https://example.test/acct', title: 'Acct Source', encrypted_content: 'enc-cipher-acct-A' }],
        }),
        blockStop(1),
        blockStart(2, { type: 'text', text: `answer ${String(call)}` }),
        blockDelta(2, { type: 'text_delta', text: `answer ${String(call)}` }),
        blockStop(2),
        ...anthropicEnd('end_turn', { output_tokens: 6, server_tool_use: { web_search_requests: 1 } }),
      ], { 'x-cpr-replay-scope': 'shared-gateway-scope' });
    });
    const weakBase5 = JSON.stringify(['anthropic', 'anthropic', 'fixture-provider', loopback.origin, 'fixture-model']);
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'sk-account-A-secret',
      baseUrl: loopback.origin,
      stream: true,
    });

    const first = await generate(provider, '', [], [userMessage('A first')], undefined, {
      auth: { apiKey: 'sk-account-A-secret' },
      nativeReplayOrigin: weakBase5,
    });
    expect(loopback.requests[0]!.headers['x-api-key']).toBe('sk-account-A-secret');
    const replayOrigin = first.message.native!.replay!.origin;
    const base6 = replayOrigin.split('\0scope:')[0]!;
    const tuple6 = JSON.parse(base6) as unknown[];
    expect(tuple6).toHaveLength(6);
    expect(tuple6[5]).toBe(authPrincipalFingerprint({ apiKey: 'sk-account-A-secret' }, undefined, 'sk-account-A-secret'));

    const sharedCallerOrigin = formatNativeReplayOrigin(weakBase5, first.observedReplayScope);
    await generate(provider, '', [], [userMessage('A first'), first.message, userMessage('A second')], undefined, {
      auth: { apiKey: 'sk-account-A-secret' },
      nativeReplayOrigin: sharedCallerOrigin,
    });
    expect(loopback.requests[1]!.headers['x-api-key']).toBe('sk-account-A-secret');
    const sameAcctBody = JSON.stringify(loopback.requests[1]!.json);
    expect(sameAcctBody).toContain('srv_acct_A_block');
    expect(sameAcctBody).toContain('enc-cipher-acct-A');

    await generate(provider, '', [], [userMessage('A first'), first.message, userMessage('B asks')], undefined, {
      auth: { apiKey: 'sk-account-B-secret' },
      nativeReplayOrigin: replayOrigin,
    });
    expect(loopback.requests[2]!.headers['x-api-key']).toBe('sk-account-B-secret');
    const crossAcctBody = JSON.stringify(loopback.requests[2]!.json);
    expect(crossAcctBody).not.toContain('srv_acct_A_block');
    expect(crossAcctBody).not.toContain('enc-cipher-acct-A');
    expect(crossAcctBody).toContain('Acct Source');
  });

  it('F1 Gemini: weak 5-tuple baseline never overrides real auth principal for A to B while A to A still replays', async () => {
    let call = 0;
    const loopback = await startLoopback((_req, res) => {
      call += 1;
      sendGeminiSse(res, [
        {
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { executableCode: { language: 'python', code: `print(${String(call)})` }, thoughtSignature: 'sig-private-acct-A' },
                { codeExecutionResult: { outcome: 'OUTCOME_OK', output: `${String(call)}\n` } },
              ],
            },
          }],
        },
        { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
      ], { 'x-cpr-replay-scope': 'gem-shared-scope' });
    });
    const weakBase5 = JSON.stringify(['google-genai', 'google-genai', 'fixture-provider', loopback.origin, 'fixture-gemini']);
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'gem-key-A',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });

    const first = await generate(provider, '', [], [userMessage('A first')], undefined, {
      auth: { apiKey: 'gem-key-A' },
      nativeReplayOrigin: weakBase5,
    });
    expect(loopback.requests[0]!.headers['x-goog-api-key']).toBe('gem-key-A');
    const replayOrigin = first.message.native!.replay!.origin;
    expect(JSON.parse(replayOrigin.split('\0scope:')[0]!) as unknown[]).toHaveLength(6);

    await generate(provider, '', [], [userMessage('A first'), first.message, userMessage('A second')], undefined, {
      auth: { apiKey: 'gem-key-A' },
      nativeReplayOrigin: formatNativeReplayOrigin(weakBase5, first.observedReplayScope),
    });
    expect(loopback.requests[1]!.headers['x-goog-api-key']).toBe('gem-key-A');
    expect(JSON.stringify(loopback.requests[1]!.json)).toContain('sig-private-acct-A');

    await generate(provider, '', [], [userMessage('A first'), first.message, userMessage('B asks')], undefined, {
      auth: { apiKey: 'gem-key-B' },
      nativeReplayOrigin: replayOrigin,
    });
    expect(loopback.requests[2]!.headers['x-goog-api-key']).toBe('gem-key-B');
    const crossBody = loopback.requests[2]!.json;
    expect(JSON.stringify(crossBody)).not.toContain('sig-private-acct-A');
    const hasCodePart = geminiModelTurnsWithReplay(loopback.requests[2]!).some((turn) =>
      partsOfTurn(turn).some((part) => part['executableCode'] !== undefined));
    expect(hasCodePart).toBe(false);
  });

  it.each([
    {
      name: 'positive web_search_requests usage counter without blocks or message_stop',
      events: [
        anthropicStart('msg_cnt_only'),
        { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 2, server_tool_use: { web_search_requests: 2 } } },
      ],
    },
    {
      name: 'mcp_tool_use start without message_stop',
      events: [
        anthropicStart('msg_mcp_eof'),
        blockStart(0, { type: 'mcp_tool_use', id: 'mcp_exec_1', name: 'mcp_srv_run', input: {} }),
      ],
    },
    {
      name: 'non-standard positive server_tool_use counter without blocks or message_stop',
      events: [
        anthropicStart('msg_other_cnt'),
        { type: 'message_delta', delta: {}, usage: { output_tokens: 1, server_tool_use: { future_billing_calls: 3 } } },
      ],
    },
  ])('F5 Anthropic: locks retry on $name', async ({ events }) => {
    const loopback = await startLoopback((_req, res) => {
      sendAnthropicSse(res, events);
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
    });

    let caught: unknown;
    try {
      await generate(provider, '', [], [userMessage('trigger')]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(loopback.requests).toHaveLength(1);
    expect(causeChainHasDetail(caught, 'server_tool_executed', true)).toBe(true);
    expect(hasExplicitRetryVeto(caught)).toBe(true);
    expect(isRetryableRequestInterruption(caught)).toBe(false);
    expect(isRetryableGenerateError(caught)).toBe(false);
  });

  it('F5 Anthropic positive control: zero server_tool_use counts and early EOF remain retryable without retry veto', async () => {
    const loopback = await startLoopback((_req, res) => {
      sendAnthropicSse(res, [
        anthropicStart('msg_zero_cnt'),
        { type: 'message_delta', delta: {}, usage: { output_tokens: 1, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } } },
      ]);
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
    });

    let caught: unknown;
    try {
      await generate(provider, '', [], [userMessage('trigger zero')]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(loopback.requests).toHaveLength(1);
    expect(causeChainHasDetail(caught, 'server_tool_executed', true)).toBe(false);
    expect(hasExplicitRetryVeto(caught)).toBe(false);
    expect(isRetryableRequestInterruption(caught)).toBe(true);
  });

  it('F5/F8 Gemini: bare executableCode is incomplete without artifacts and non-OK codeExecutionResult is failed with execution barrier', async () => {
    const bareLoopback = await startLoopback((_req, res) => {
      sendGeminiSse(res, [
        {
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { text: 'thinking about code', thought: true },
                { executableCode: { language: 'python', code: 'print(5)' } },
                { text: 'partial text' },
              ],
            },
          }],
        },
        { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
      ]);
    });
    const bareProvider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: bareLoopback.origin,
      stream: true,
      vertexai: false,
    });
    const bareStream = await bareProvider.generate('', [], [userMessage('code only')], undefined);
    for await (const _part of bareStream) {
      void _part;
    }
    expect(bareStream.hostedToolExecuted).toBe(true);
    expect(bareStream.hasNativeArtifacts).toBe(false);
    const bareMsg: Message = { role: 'assistant', content: [], toolCalls: [] };
    bareStream.commitMessage?.(bareMsg);
    const bareCodeFact = readEffectiveMessageNativeFacts(bareMsg).find((fact) => fact.category === 'code');
    expect(bareCodeFact).toMatchObject({ status: 'incomplete' });

    for (const outcome of ['OUTCOME_FAILED', 'OUTCOME_DEADLINE_EXCEEDED']) {
      const failedLoopback = await startLoopback((_req, res) => {
        sendGeminiSse(res, [
          {
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { text: 'internal thought', thought: true },
                  { executableCode: { language: 'python', code: 'raise RuntimeError()' } },
                  { codeExecutionResult: { outcome, output: 'boom' } },
                ],
              },
            }],
          },
          { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
        ]);
      });
      const failedProvider = new GoogleGenAIChatProvider({
        model: 'fixture-gemini',
        apiKey: 'YOUR_API_KEY',
        baseUrl: failedLoopback.origin,
        stream: true,
        vertexai: false,
      });
      const result = await generate(failedProvider, '', [], [userMessage('run failing code')]);
      expect(result.hostedToolExecuted).toBe(true);
      const codeFact = readEffectiveMessageNativeFacts(result.message).find((fact) => fact.category === 'code');
      expect(codeFact).toMatchObject({ status: 'failed', codeExecution: { outcome } });

      const directStream = await failedProvider.generate('', [], [userMessage('run failing code direct')], undefined);
      for await (const _part of directStream) {
        void _part;
      }
      expect(directStream.hostedToolExecuted).toBe(true);
      expect(directStream.hasNativeArtifacts).toBe(false);
    }

    const okLoopback = await startLoopback((_req, res) => {
      sendGeminiSse(res, [
        {
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { executableCode: { language: 'python', code: 'print(42)' } },
                { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '42\n' } },
              ],
            },
          }],
        },
        { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] },
      ]);
    });
    const okProvider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: okLoopback.origin,
      stream: true,
      vertexai: false,
    });
    const okStream = await okProvider.generate('', [], [userMessage('ok code')], undefined);
    for await (const _part of okStream) {
      void _part;
    }
    expect(okStream.hasNativeArtifacts).toBe(true);
    const okMsg: Message = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] };
    okStream.commitMessage?.(okMsg);
    expect(readEffectiveMessageNativeFacts(okMsg).find((fact) => fact.category === 'code')?.status).toBe('completed');
  });

  it('F8 Anthropic: bare server_tool_use and mcp_tool_use are incomplete and error_code / *_error results are failed', async () => {
    const loopback = await startLoopback((_req, res) => {
      if (loopback.requests.length === 1) {
        sendAnthropicSse(res, [
          anthropicStart('msg_f8_all'),
          blockStart(0, { type: 'server_tool_use', id: 'srv_open_search', name: 'web_search', input: { query: 'unfinished' } }),
          blockStop(0),
          blockStart(1, { type: 'server_tool_use', id: 'srv_code_err', name: 'code_execution', input: { code: '1/0' } }),
          blockStop(1),
          blockStart(2, {
            type: 'code_execution_tool_result',
            tool_use_id: 'srv_code_err',
            content: { type: 'code_execution_tool_result_error', error_code: 'timeout' },
          }),
          blockStop(2),
          blockStart(3, { type: 'server_tool_use', id: 'srv_fetch_err', name: 'web_fetch', input: { url: 'https://example.test/x' } }),
          blockStop(3),
          blockStart(4, {
            type: 'web_fetch_tool_result',
            tool_use_id: 'srv_fetch_err',
            content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_allowed' },
          }),
          blockStop(4),
          blockStart(5, { type: 'server_tool_use', id: 'srv_custom_err', name: 'future_tool_xyz', input: {} }),
          blockStop(5),
          blockStart(6, { type: 'future_tool_xyz_tool_result', tool_use_id: 'srv_custom_err', content: { error_code: 'custom_denied' } }),
          blockStop(6),
          blockStart(7, { type: 'mcp_tool_use', id: 'mcp_open_1', name: 'mcp_srv_open', input: {} }),
          blockStop(7),
          blockStart(8, { type: 'mcp_tool_use', id: 'mcp_done_1', name: 'mcp_srv_done', input: {} }),
          blockStop(8),
          blockStart(9, { type: 'mcp_tool_result', tool_use_id: 'mcp_done_1', content: 'mcp ok' }),
          blockStop(9),
          blockStart(10, { type: 'text', text: '' }),
          blockDelta(10, { type: 'text_delta', text: 'done' }),
          blockStop(10),
          ...anthropicEnd('end_turn', { output_tokens: 10 }),
        ]);
        return;
      }
      sendJson(res, anthropicJsonResponse([
        { type: 'server_tool_use', id: 'srv_np_open', name: 'web_search', input: { query: 'np unfinished' } },
        { type: 'text', text: 'np answer' },
      ], 'end_turn'));
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
    });

    const result = await generate(provider, '', [], [userMessage('F8 statuses')]);
    const byId = new Map(readEffectiveMessageNativeFacts(result.message).map((fact) => [fact.id, fact]));
    expect(byId.get('srv_open_search')?.status).toBe('incomplete');
    expect(byId.get('mcp_open_1')).toMatchObject({ status: 'incomplete', category: 'mcp' });
    expect(byId.get('srv_code_err')?.status).toBe('failed');
    expect(byId.get('srv_fetch_err')).toMatchObject({ status: 'failed', summary: 'url_not_allowed' });
    expect(byId.get('srv_custom_err')).toMatchObject({ status: 'failed', summary: 'custom_denied' });
    expect(byId.get('mcp_done_1')).toMatchObject({ status: 'completed', category: 'mcp', summary: 'mcp ok' });

    const nonStreamProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: false,
      defaultMaxTokens: 1024,
    });
    const nonStreamResult = await generate(nonStreamProvider, '', [], [userMessage('F8 non-stream')]);
    expect(readEffectiveMessageNativeFacts(nonStreamResult.message).find((fact) => fact.id === 'srv_np_open')?.status).toBe('incomplete');
  });

  it('F6 Anthropic: gzip target hit preserves idle activity, upstream counts greater than block count, scope, and follow-up replay', async () => {
    const loopback = await startLoopback((req, res) => {
      if (messagesOf(req).length > 1) {
        sendAnthropicSse(res, [
          anthropicStart('msg_follow_plain'),
          blockStart(0, { type: 'text', text: '' }),
          blockDelta(0, { type: 'text_delta', text: 'follow ok' }),
          blockStop(0),
          ...anthropicEnd('end_turn', { output_tokens: 4 }),
        ], { 'x-cpr-replay-scope': 'fixture' });
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'x-cpr-replay-scope': 'fixture',
      });
      res.write(anthropicSseString([
        anthropicStart('msg_gzip_search'),
        blockStart(0, { type: 'server_tool_use', id: 'srv_gzip_1', name: 'web_search', input: {} }),
      ]));
      const pieces = ['{"query":"', 'gzip', ' search', '"}'];
      let index = 0;
      const timer = setInterval(() => {
        const piece = pieces[index];
        if (piece !== undefined) {
          res.write(anthropicSseString([blockDelta(0, { type: 'input_json_delta', partial_json: piece })]));
          index += 1;
          return;
        }
        clearInterval(timer);
        res.end(anthropicSseString([
          blockStop(0),
          blockStart(1, {
            type: 'web_search_tool_result',
            tool_use_id: 'srv_gzip_1',
            content: [{ type: 'web_search_result', url: 'https://example.test/gz', title: 'Gzip Source' }],
          }),
          blockStop(1),
          blockStart(2, { type: 'text', text: '' }),
          blockDelta(2, { type: 'text_delta', text: 'search finished' }),
          blockStop(2),
          ...anthropicEnd('end_turn', { output_tokens: 14, server_tool_use: { web_search_requests: 2 } }),
        ]));
      }, 30);
      res.on('close', () => clearInterval(timer));
    });

    const uncompressedActivity = vi.fn();
    const plainProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
    });
    const plainResult = await generate(plainProvider, 'System filler '.repeat(80), [], [userMessage('plain')], undefined, {
      onNativeActivity: uncompressedActivity,
    });
    expect(readNativeServerToolUsage(plainResult.serverToolUsage)?.webSearchCalls).toBe(2);
    expect(uncompressedActivity.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(loopback.requests[0]!.headers['content-encoding']).toBeUndefined();

    const gzipActivity = vi.fn();
    const gzipProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      requestCompression: { encoding: 'gzip', minBytes: 0, targets: [loopback.origin] },
    });
    const gzipResult = await generate(gzipProvider, 'System filler '.repeat(80), [], [userMessage('gzip')], undefined, {
      onNativeActivity: gzipActivity,
    });
    expect(loopback.requests[1]!.headers['content-encoding']).toBe('gzip');
    expect(gzipActivity.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(readNativeServerToolUsage(gzipResult.serverToolUsage)?.webSearchCalls).toBe(2);
    expect(gzipResult.observedReplayScope).toBe('x-cpr-replay-scope=fixture');
    expect(readEffectiveMessageNativeFacts(gzipResult.message).some((fact) => fact.status === 'completed')).toBe(true);
    const replay = gzipResult.message.native?.replay;
    expect(replay).toBeDefined();

    await generate(
      gzipProvider,
      'System filler '.repeat(80),
      [],
      [userMessage('gzip'), gzipResult.message, userMessage('next')],
      undefined,
      { nativeReplayOrigin: replay!.origin, onNativeActivity: gzipActivity },
    );
    expect(loopback.requests[2]!.headers['content-encoding']).toBe('gzip');
    expect(JSON.stringify(loopback.requests[2]!.json)).toContain('srv_gzip_1');
  });

  it.each(['deleted', 'image_in_disabled'] as const)(
    'F7 Gemini negative control (%s): real resolver degradation drops replay without kimi-file:// or leaked signatures',
    async (mode) => {
      const loopback = await startLoopback((_req, res) => {
        sendGeminiSse(res, [
          {
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { executableCode: { language: 'python', code: 'print(7)' }, thoughtSignature: 'sig-f7-neg-code' },
                  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '7\n' } },
                  { inlineData: { mimeType: 'image/png', data: PNG_B64 }, thoughtSignature: 'sig-f7-neg-img' },
                ],
              },
            }],
          },
          { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
        ]);
      });
      const stack = await createRealDiskMediaStack();
      const provider = new GoogleGenAIChatProvider({
        model: 'fixture-gemini',
        apiKey: 'YOUR_API_KEY',
        baseUrl: loopback.origin,
        stream: true,
        vertexai: false,
      });
      const first = await generate(provider, '', [], [userMessage('draw')], undefined, {
        materializeNativeMedia: stack.materializeNativeMedia,
      });
      const imagePart = first.message.content.find((part) => part.type === 'image_url');
      expect(imagePart?.type).toBe('image_url');
      const fileId = imagePart?.type === 'image_url' ? imagePart.imageUrl.attachment?.fileId : undefined;
      expect(fileId).toBeDefined();
      const diskPath = stack.mediaStore.pathFor(fileId!, '.png');
      expect(diskPath).toBeDefined();

      let resolvedFirst: Message;
      if (mode === 'deleted') {
        await rm(diskPath!, { force: true });
        expect(await stack.mediaStore.read(fileId!)).toBeUndefined();
        const resolved = await stack.resolver.resolve([userMessage('draw'), first.message], stack.requesterFor(true));
        resolvedFirst = resolved[1]!;
      } else {
        const resolved = await stack.resolver.resolve([userMessage('draw'), first.message], stack.requesterFor(false));
        resolvedFirst = resolved[1]!;
      }

      const result = await generate(
        provider,
        '',
        [],
        [userMessage('draw'), resolvedFirst, userMessage('follow')],
        undefined,
        {
          nativeReplayOrigin: first.message.native?.replay?.origin,
          targetSupportsImageInput: mode !== 'image_in_disabled',
        },
      );
      expect(result.finishReason).toBe('completed');
      expect(loopback.requests).toHaveLength(2);
      const body = loopback.requests[1]!.json;
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('kimi-file://');
      expect(serialized).not.toContain('kiki_file_id');
      expect(serialized).not.toContain('sig-f7-neg-img');
      expect(serialized).not.toContain('sig-f7-neg-code');
      const hasModelInlineImage = geminiModelTurnsWithReplay(loopback.requests[1]!).some((turn) =>
        partsOfTurn(turn).some((part) => part['inlineData'] !== undefined));
      expect(hasModelInlineImage).toBe(false);
    },
  );
});

async function createRealDiskMediaStack(): Promise<{
  readonly mediaStore: SessionMediaStoreService;
  readonly resolver: AgentMediaResolverService;
  readonly materializeNativeMedia: NativeMediaMaterializer;
  readonly requesterFor: (imageIn: boolean) => ModelRequester;
}> {
  const homeDir = await mkdtemp(join(tmpdir(), 'kiki-gemini-f7-'));
  activeTempDirs.push(homeDir);
  const sessionDir = join(homeDir, 'sessions', 's1');
  await mkdir(sessionDir, { recursive: true });
  const storage = new FileStorageService(homeDir);
  const documents = new JsonAtomicDocumentStore(storage);
  const blobs = new BlobStoreService(storage);
  const sessionContext = makeSessionContext({
    sessionId: 's1',
    workspaceId: 'w1',
    sessionDir,
    sessionScope: join('sessions', 's1'),
    cwd: homeDir,
    ephemeral: false,
  });
  const mediaStore = new SessionMediaStoreService(sessionContext, storage, documents, blobs);
  const filesStub = {
    get: async () => {
      throw new Error('daemon file service does not hold session media; read canonical disk copy');
    },
  } as unknown as IFileService;
  const resolver = new AgentMediaResolverService(
    filesStub,
    blobs,
    { track2: () => {} } as unknown as ITelemetryService,
    new AgentStateService(),
    mediaStore,
    { enabled: () => false } as unknown as IFlagService,
  );
  const materializeNativeMedia: NativeMediaMaterializer = async (input) => {
    const fileId = `f_${randomUUID()}`;
    const name = 'native-image.png';
    const size = input.data.byteLength;
    await mediaStore.materialize({
      fileId,
      size,
      name,
      mimeType: input.mimeType,
      stream: () => Readable.from([input.data]),
      data: input.data,
      signal: input.signal,
    });
    return {
      fileId,
      url: buildKimiFileUrl(fileId),
      mimeType: input.mimeType,
      size,
      name,
    };
  };
  const requesterFor = (imageIn: boolean): ModelRequester => ({
    model: {
      id: 'fixture-gemini',
      name: 'fixture-gemini',
      aliases: [],
      protocol: 'google-genai',
      headers: {},
      baseUrl: undefined,
      capabilities: {
        video_in: false,
        image_in: imageIn,
        audio_in: false,
      } as unknown as ModelCapability,
      maxContextSize: 100_000,
      alwaysThinking: false,
      providerName: 'fixture-gemini-provider',
      providerType: 'google-genai',
      imagePolicy: {
        acceptedTypes: providerImagePolicy('google-genai').acceptedMimes,
        convertUnsupported: 'off',
      },
      authProvider: {} as never,
    },
    request: () => {
      throw new Error('unused requester');
    },
  } as unknown as ModelRequester);

  return { mediaStore, resolver, materializeNativeMedia, requesterFor };
}

describe('Wave 1 R1 slice D Gemini media replay and scope/gate policies', () => {
  it('F7 Gemini: real AgentMediaResolverService and real disk SessionMediaStoreService restore inlineData bytes and original thoughtSignature without kimi-file://', async () => {
    let call = 0;
    const loopback = await startLoopback((_req, res) => {
      call += 1;
      if (call === 1) {
        sendGeminiSse(res, [
          {
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { executableCode: { language: 'python', code: 'print(6*7)' }, thoughtSignature: 'sig-f7-code-real' },
                  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '42\n' } },
                  { inlineData: { mimeType: 'image/png', data: PNG_B64 }, thoughtSignature: 'sig-f7-img-real' },
                  { text: 'Generated image ready' },
                ],
              },
            }],
          },
          { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
        ], { 'x-cpr-replay-scope': 'f7-real-scope' });
        return;
      }
      sendGeminiSse(res, [geminiTextChunk('turn two received image')]);
    });
    const stack = await createRealDiskMediaStack();
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });

    const first = await generate(provider, '', [], [userMessage('Draw PNG')], undefined, {
      materializeNativeMedia: stack.materializeNativeMedia,
    });
    expect(first.message.native?.replay).toBeDefined();
    const persistedImage = first.message.content.find((part) => part.type === 'image_url');
    expect(persistedImage?.type).toBe('image_url');
    const fileId = persistedImage?.type === 'image_url' ? persistedImage.imageUrl.attachment?.fileId : undefined;
    expect(fileId).toBeDefined();
    const diskPath = stack.mediaStore.pathFor(fileId!, '.png');
    expect(diskPath).toBeDefined();
    const diskBytes = await readFile(diskPath!);
    expect(diskBytes.equals(PNG_BYTES)).toBe(true);
    const persistedReplayJson = JSON.stringify(first.message.native!.replay!.items);
    expect(persistedReplayJson).not.toContain(PNG_B64);
    expect(persistedReplayJson).toContain('kiki_file_id');

    const resolved = await stack.resolver.resolve(
      [userMessage('Draw PNG'), first.message],
      stack.requesterFor(true),
    );
    const resolvedFirst = resolved[1]!;
    const resolvedDataImage = resolvedFirst.content.find(
      (part) => part.type === 'image_url' && part.imageUrl.url.startsWith('data:image/png;base64,'),
    );
    expect(resolvedDataImage).toBeDefined();

    const replayOrigin = resolvedFirst.native?.replay?.origin ?? first.message.native!.replay!.origin;
    const second = await generate(
      provider,
      '',
      [],
      [userMessage('Draw PNG'), resolvedFirst, userMessage('Describe it again')],
      undefined,
      {
        nativeReplayOrigin: replayOrigin,
        targetSupportsImageInput: true,
      },
    );
    expect(second.finishReason).toBe('completed');
    expect(loopback.requests).toHaveLength(2);

    const secondReq = loopback.requests[1]!;
    const modelTurns = geminiModelTurnsWithReplay(secondReq);
    const replayTurn = modelTurns.find((turn) =>
      partsOfTurn(turn).some((part) => isRecord(part['executableCode'])));
    expect(replayTurn).toBeDefined();
    const parts = partsOfTurn(replayTurn!);
    const codeIdx = parts.findIndex((part) => isRecord(part['executableCode']));
    const resultIdx = parts.findIndex((part) => isRecord(part['codeExecutionResult']));
    const imgIdx = parts.findIndex((part) => isRecord(part['inlineData']));
    const textIdx = parts.findIndex((part) => part['text'] === 'Generated image ready');
    expect(codeIdx).toBeGreaterThanOrEqual(0);
    expect(resultIdx).toBeGreaterThan(codeIdx);
    expect(imgIdx).toBeGreaterThan(resultIdx);
    expect(textIdx).toBeGreaterThan(imgIdx);

    const imgPart = parts[imgIdx]!;
    const inlineData = asRecord(imgPart['inlineData']);
    expect(inlineData['mimeType']).toBe('image/png');
    expect(typeof inlineData['data']).toBe('string');
    expect(Buffer.from(String(inlineData['data']), 'base64').equals(PNG_BYTES)).toBe(true);
    expect(imgPart['thoughtSignature']).toBe('sig-f7-img-real');
    expect(parts[codeIdx]!['thoughtSignature']).toBe('sig-f7-code-real');

    const fullWireJson = JSON.stringify(secondReq.json);
    expect(fullWireJson).not.toContain('kimi-file://');
    expect(fullWireJson).not.toContain('kiki_file_id');
    const anyFileData = modelTurns.some((turn) => partsOfTurn(turn).some((part) => part['fileData'] !== undefined));
    expect(anyFileData).toBe(false);
  });

  it.each(['anthropic', 'google-genai'] as const)(
    'F9 (%s): custom request-only X-Route-Scope writes SHA-256 fingerprint, matches consecutive turns, and isolates A to B to A',
    async (protocol) => {
      let call = 0;
      const loopback = await startLoopback((req, res) => {
        call += 1;
        if (protocol === 'anthropic') {
          sendAnthropicSse(res, [
            anthropicStart(`msg_scope_${String(call)}`),
            blockStart(0, { type: 'server_tool_use', id: `srv_call_${String(call)}`, name: 'web_search', input: { query: `q${String(call)}` } }),
            blockStop(0),
            blockStart(1, {
              type: 'web_search_tool_result',
              tool_use_id: `srv_call_${String(call)}`,
              content: [{ type: 'web_search_result', url: `https://example.test/r${String(call)}`, title: `R${String(call)}` }],
            }),
            blockStop(1),
            blockStart(2, { type: 'text', text: '' }),
            blockDelta(2, { type: 'text_delta', text: `route answer ${String(call)}` }),
            blockStop(2),
            ...anthropicEnd('end_turn', { output_tokens: 8, server_tool_use: { web_search_requests: 1 } }),
          ]);
          return;
        }
        sendGeminiSse(res, [
          {
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { executableCode: { language: 'python', code: `print(${String(call)})` }, thoughtSignature: `sig_call_${String(call)}` },
                  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: `${String(call)}\n` } },
                ],
              },
            }],
          },
          { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
        ]);
      });

      const plan = nativePlan(
        protocol,
        protocol === 'anthropic' ? [{ type: 'web_search_20250305' }] : [{ codeExecution: {} }],
        ['X-Route-Scope'],
      );
      expect(plan.replayScopeHeaders).toEqual(['X-Route-Scope']);
      const base5 = protocol === 'anthropic'
        ? JSON.stringify(['anthropic', 'anthropic', 'p', loopback.origin, 'fixture-model'])
        : JSON.stringify(['google-genai', 'google-genai', 'p', loopback.origin, 'fixture-gemini']);

      const runTurn = async (routeScope: string | undefined, history: Message[], replayOrigin?: string) => {
        const common = {
          nativeTools: plan,
          ...(routeScope !== undefined ? { headers: { 'X-Route-Scope': routeScope } } : {}),
          ...(replayOrigin !== undefined ? { nativeReplayOrigin: replayOrigin } : {}),
        };
        if (protocol === 'anthropic') {
          const provider = new AnthropicChatProvider({ model: 'fixture-model', apiKey: 'k', baseUrl: loopback.origin, stream: true });
          return generate(provider, '', [], history, undefined, common);
        }
        const provider = new GoogleGenAIChatProvider({ model: 'fixture-gemini', apiKey: 'k', baseUrl: loopback.origin, stream: true, vertexai: false });
        return generate(provider, '', [], history, undefined, common);
      };

      const marker1 = protocol === 'anthropic' ? 'srv_call_1' : 'sig_call_1';
      const marker2 = protocol === 'anthropic' ? 'srv_call_2' : 'sig_call_2';
      const marker3 = protocol === 'anthropic' ? 'srv_call_3' : 'sig_call_3';

      const u1 = userMessage('turn one');
      const t1 = await runTurn('route-A', [u1], base5);
      expect(loopback.requests[0]!.headers['x-route-scope']).toBe('route-A');
      expect(t1.observedReplayScope).toBeUndefined();
      const replay1 = t1.message.native!.replay!;
      const base6 = replay1.origin.split('\0scope:')[0]!;
      expect(replay1.origin).not.toContain('route-A');
      expect(replay1.origin).not.toContain('x-route-scope=');
      expect(replay1.origin).toBe(formatNativeReplayOrigin(base6, 'x-route-scope=route-A'));

      const t2 = await runTurn('route-A', [u1, t1.message, userMessage('turn two same route A')], base5);
      expect(loopback.requests[1]!.headers['x-route-scope']).toBe('route-A');
      expect(JSON.stringify(loopback.requests[1]!.json)).toContain(marker1);

      const t3 = await runTurn('route-B', [u1, t1.message, t2.message, userMessage('switch to route B')], replay1.origin);
      expect(loopback.requests[2]!.headers['x-route-scope']).toBe('route-B');
      const req3Wire = JSON.stringify(loopback.requests[2]!.json);
      expect(req3Wire).not.toContain(marker1);
      expect(req3Wire).not.toContain(marker2);
      expect(t3.message.native!.replay!.origin).toBe(formatNativeReplayOrigin(base6, 'x-route-scope=route-B'));

      const t4 = await runTurn(undefined, [u1, t3.message, userMessage('route B without scope header')], replay1.origin);
      expect(t4.message.native!.replay!.origin).toBe(base6);

      await runTurn('route-A', [u1, t1.message, userMessage('back to route A')], base5);
      expect(loopback.requests[4]!.headers['x-route-scope']).toBe('route-A');
      const req5Wire = JSON.stringify(loopback.requests[4]!.json);
      expect(req5Wire).toContain(marker1);
      expect(req5Wire).not.toContain(marker3);
    },
  );

  it.each(['anthropic', 'google-genai'] as const)(
    'F9 (%s): explicit replay_scope_headers [] disables both request and response scope extraction',
    async (protocol) => {
      const loopback = await startLoopback((_req, res) => {
        if (protocol === 'anthropic') {
          sendAnthropicSse(res, [
            anthropicStart(),
            blockStart(0, { type: 'server_tool_use', id: 'srv_disabled_scope', name: 'web_search', input: { query: 's' } }),
            blockStop(0),
            blockStart(1, { type: 'text', text: '' }),
            blockDelta(1, { type: 'text_delta', text: 'scope off' }),
            blockStop(1),
            ...anthropicEnd('end_turn', { output_tokens: 4 }),
          ], { 'x-cpr-replay-scope': 'resp-scope-off' });
          return;
        }
        sendGeminiSse(res, [
          {
            candidates: [{
              content: { role: 'model', parts: [{ text: 'scope off gem' }] },
              groundingMetadata: {
                webSearchQueries: ['scope off q'],
                groundingChunks: [{ web: { uri: 'https://example.test/s', title: 'S' } }],
              },
            }],
          },
          { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
        ], { 'x-cpr-replay-scope': 'resp-scope-off' });
      });

      const disabledPlan = nativePlan(
        protocol,
        protocol === 'anthropic' ? [{ type: 'web_search_20250305' }] : [{ googleSearch: {} }],
        [],
      );
      expect(disabledPlan.replayScopeHeaders).toEqual([]);

      const providerA = protocol === 'anthropic'
        ? new AnthropicChatProvider({ model: 'fixture-model', apiKey: 'k', baseUrl: loopback.origin, stream: true })
        : new GoogleGenAIChatProvider({ model: 'fixture-gemini', apiKey: 'k', baseUrl: loopback.origin, stream: true, vertexai: false });
      const off = await generate(providerA, '', [], [userMessage('off')], undefined, {
        nativeTools: disabledPlan,
        headers: { 'X-CPR-Replay-Scope': 'req-scope-off' },
      });
      expect(loopback.requests[0]!.headers['x-cpr-replay-scope']).toBe('req-scope-off');
      expect(off.observedReplayScope).toBeUndefined();
      const replayOrigin = off.message.native?.replay?.origin;
      expect(replayOrigin).toBeDefined();
      expect(replayOrigin).not.toContain('scope:');
      expect(replayOrigin).not.toContain('scope-off');

      const providerDefault = protocol === 'anthropic'
        ? new AnthropicChatProvider({ model: 'fixture-model', apiKey: 'k', baseUrl: loopback.origin, stream: true })
        : new GoogleGenAIChatProvider({ model: 'fixture-gemini', apiKey: 'k', baseUrl: loopback.origin, stream: true, vertexai: false });
      const on = await generate(providerDefault, '', [], [userMessage('default')], undefined, {
        headers: { 'X-CPR-Replay-Scope': 'req-scope-default' },
      });
      expect(on.observedReplayScope).toBe('x-cpr-replay-scope=resp-scope-off');
      expect(on.message.native?.replay?.origin).toContain('\0scope:sha256:');
    },
  );

  it('Gate: max_pause_turns 0 disables fixed hop cap beyond default 16 while no-progress guard still stops, and default is 16', async () => {
    const zeroCapLoopback = await startLoopback((_req, res) => {
      const hop = zeroCapLoopback.requests.length;
      if (hop <= 20) {
        sendAnthropicSse(res, [
          anthropicStart(`msg_zero_cap_${String(hop)}`),
          blockStart(0, { type: 'server_tool_use', id: `srv_zero_cap_${String(hop)}`, name: 'web_search', input: { query: `hop ${String(hop)}` } }),
          blockStop(0),
          ...anthropicEnd('pause_turn', { output_tokens: 4 }),
        ]);
        return;
      }
      sendAnthropicSse(res, [
        anthropicStart('msg_zero_cap_final'),
        blockStart(0, { type: 'text', text: '' }),
        blockDelta(0, { type: 'text_delta', text: 'terminal after twenty pauses' }),
        blockStop(0),
        ...anthropicEnd('end_turn', { output_tokens: 5 }),
      ]);
    });
    const zeroPlan = nativePlan('anthropic', {
      tools: [{ type: 'web_search_20250305' }],
      max_pause_turns: 0,
    });
    expect(zeroPlan.maxPauseTurns).toBe(0);
    const zeroProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: zeroCapLoopback.origin,
      stream: true,
    });
    const zeroResult = await generate(zeroProvider, '', [], [userMessage('keep going')], undefined, { nativeTools: zeroPlan });
    expect(zeroCapLoopback.requests).toHaveLength(21);
    expect(zeroResult.finishReason).toBe('completed');
    expect(JSON.stringify(zeroResult.message.content)).toContain('terminal after twenty pauses');

    const defaultLoopback = await startLoopback((_req, res) => {
      const hop = defaultLoopback.requests.length;
      sendAnthropicSse(res, [
        anthropicStart(`msg_def_${String(hop)}`),
        blockStart(0, { type: 'server_tool_use', id: `srv_def_${String(hop)}`, name: 'web_search', input: { query: `def ${String(hop)}` } }),
        blockStop(0),
        ...anthropicEnd('pause_turn', { output_tokens: 4 }),
      ]);
    });
    const defaultProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: defaultLoopback.origin,
      stream: true,
    });
    const defaultResult = await generate(defaultProvider, '', [], [userMessage('default cap')]);
    expect(defaultLoopback.requests).toHaveLength(17);
    expect(defaultResult.finishReason).toBe('paused');

    const stuckLoopback = await startLoopback((_req, res) => {
      sendAnthropicSse(res, [
        anthropicStart('msg_stuck_zero_cap'),
        blockStart(0, { type: 'server_tool_use', id: 'srv_stuck_same', name: 'web_search', input: { query: 'identical' } }),
        blockStop(0),
        ...anthropicEnd('pause_turn', { output_tokens: 4 }),
      ]);
    });
    const stuckProvider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: stuckLoopback.origin,
      stream: true,
    });
    const stuckResult = await generate(stuckProvider, '', [], [userMessage('stuck')], undefined, { nativeTools: zeroPlan });
    expect(stuckLoopback.requests).toHaveLength(2);
    expect(stuckResult.finishReason).toBe('paused');
  });

  it('Gate: summary_limits 0 disables Anthropic input/output and cross-model stdout truncation while defaults still bound', async () => {
    const longInput = 'I'.repeat(900);
    const longOutput = 'O'.repeat(1200);
    const longStdout = 'S'.repeat(1500);
    const customInputJson = JSON.stringify({ payload: longInput });
    const loopback = await startLoopback((_req, res) => {
      sendJson(res, anthropicJsonResponse([
        { type: 'server_tool_use', id: 'srv_long_in', name: 'future_custom_tool', input: { payload: longInput } },
        { type: 'server_tool_use', id: 'srv_long_out', name: 'future_out_tool', input: {} },
        { type: 'future_out_tool_tool_result', tool_use_id: 'srv_long_out', content: longOutput },
        { type: 'text', text: 'summary done' },
      ], 'end_turn'));
    });
    const provider = new AnthropicChatProvider({
      model: 'fixture-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: false,
      defaultMaxTokens: 1024,
    });

    const defaultResult = await generate(provider, '', [], [userMessage('default summary')]);
    const defaultFacts = readEffectiveMessageNativeFacts(defaultResult.message);
    const defaultIn = defaultFacts.find((fact) => fact.id === 'srv_long_in');
    const defaultOut = defaultFacts.find((fact) => fact.id === 'srv_long_out');
    expect(defaultIn?.summary).toHaveLength(300);
    expect(defaultOut?.summary).toHaveLength(500);

    const summaryPlan: NativeToolRequestPlan = {
      ...nativePlan('anthropic', [{ type: 'web_search_20250305' }]),
      summaryLimits: { max_tool_input_chars: 0, max_tool_output_chars: 0, max_stdout_chars: 0 },
    };
    const unlimitedResult = await generate(provider, '', [], [userMessage('unlimited summary')], undefined, {
      nativeTools: summaryPlan,
    });
    const unlimitedFacts = readEffectiveMessageNativeFacts(unlimitedResult.message);
    const unclippedIn = unlimitedFacts.find((fact) => fact.id === 'srv_long_in');
    const unclippedOut = unlimitedFacts.find((fact) => fact.id === 'srv_long_out');
    expect(unclippedIn?.summary).toBe(customInputJson);
    expect(unclippedOut?.summary).toBe(longOutput);

    const crossAssistant: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'previous native code answer' }],
      toolCalls: [],
      native: {
        facts: [{
          id: 'code-cross-summary',
          protocol: 'anthropic',
          category: 'code',
          toolName: 'code_execution',
          status: 'completed',
          codeExecution: { language: 'python', code: 'print(1)', stdout: longStdout, outcome: '0' },
        }],
        replay: {
          protocol: 'anthropic',
          origin: JSON.stringify(['anthropic', 'https://foreign-gateway.test', 'other-model']),
          contentDigest: 'foreign-digest',
          items: [{ type: 'text', text: 'foreign' }],
        },
      },
    };
    await generate(provider, '', [], [userMessage('q'), crossAssistant, userMessage('continue')]);
    const boundedCrossBody = JSON.stringify(loopback.requests[2]!.json);
    expect(boundedCrossBody).toContain('S'.repeat(600));
    expect(boundedCrossBody).not.toContain(longStdout);

    await generate(
      provider,
      '',
      [],
      [userMessage('q'), crossAssistant, userMessage('continue with full summary')],
      undefined,
      { nativeTools: summaryPlan },
    );
    expect(JSON.stringify(loopback.requests[3]!.json)).toContain(longStdout);
  });
});

describe('Gemini inline image fallback without materializeMedia', () => {
  it('emits data URL image without fabricating kimi-file:// or kiki_file_id and replays it same-origin on follow-up', async () => {
    let call = 0;
    const loopback = await startLoopback((_req, res) => {
      call += 1;
      if (call === 1) {
        sendGeminiSse(res, [
          {
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { inlineData: { mimeType: 'image/png', data: PNG_B64 }, thoughtSignature: 'sig-no-store-inline' },
                  { text: 'inline without store' },
                ],
              },
            }],
          },
          { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
        ]);
        return;
      }
      sendGeminiSse(res, [geminiTextChunk('second ok')]);
    });
    const provider = new GoogleGenAIChatProvider({
      model: 'fixture-gemini',
      apiKey: 'YOUR_API_KEY',
      baseUrl: loopback.origin,
      stream: true,
      vertexai: false,
    });

    const first = await generate(provider, '', [], [userMessage('draw without store')]);
    const imagePart = first.message.content.find((part) => part.type === 'image_url');
    expect(imagePart?.type).toBe('image_url');
    if (imagePart?.type === 'image_url') {
      expect(imagePart.imageUrl.url).toBe(PNG_DATA_URL);
      expect(imagePart.imageUrl.attachment).toBeUndefined();
    }
    const mediaFact = readEffectiveMessageNativeFacts(first.message).find((fact) => fact.category === 'media');
    expect(mediaFact).toMatchObject({ status: 'completed', toolName: 'image_generation' });
    expect(mediaFact?.fileIds).toBeUndefined();
    const replayItemsJson = JSON.stringify(first.message.native?.replay?.items);
    expect(replayItemsJson).not.toContain('kiki_file_id');
    expect(replayItemsJson).not.toContain(PNG_B64);

    await generate(provider, '', [], [userMessage('draw without store'), first.message, userMessage('again')], undefined, {
      targetSupportsImageInput: true,
    });
    const secondBody = JSON.stringify(loopback.requests[1]!.json);
    expect(secondBody).not.toContain('kimi-file://');
    const inlineOnWire = geminiModelTurnsWithReplay(loopback.requests[1]!).flatMap((turn) => partsOfTurn(turn))
      .find((part) => isRecord(part['inlineData']));
    expect(inlineOnWire).toBeDefined();
    expect(asRecord(inlineOnWire!['inlineData'])['data']).toBe(PNG_B64);
    expect(inlineOnWire!['thoughtSignature']).toBe('sig-no-store-inline');
  });
});

describe('Wave 1 R2 Slice 3 F8 MCP is_error and F9 empty-plan scope/budget closure', () => {
  it.each([false, true])(
    'F8 Anthropic mcp_tool_result honors is_error boolean and preserves status/barrier (stream=%s)',
    async (stream) => {
      const resultBlocks: Record<string, unknown>[] = [
        { type: 'mcp_tool_use', id: 'mcp_err_arr', name: 'search_docs', server_name: 'docs_srv', input: { q: 'secret' } },
        {
          type: 'mcp_tool_result',
          tool_use_id: 'mcp_err_arr',
          is_error: true,
          content: [{ type: 'text', text: 'Permission denied', citations: null }],
        },
        { type: 'mcp_tool_use', id: 'mcp_ok_bool', name: 'search_docs', server_name: 'docs_srv', input: { q: 'public' } },
        {
          type: 'mcp_tool_result',
          tool_use_id: 'mcp_ok_bool',
          is_error: false,
          content: [{ type: 'text', text: 'found', citations: null }],
        },
        { type: 'mcp_tool_use', id: 'mcp_only_use', name: 'search_docs', server_name: 'docs_srv', input: { q: 'pending' } },
        { type: 'mcp_tool_use', id: 'mcp_err_str', name: 'search_docs', server_name: 'docs_srv', input: {} },
        {
          type: 'mcp_tool_result',
          tool_use_id: 'mcp_err_str',
          is_error: true,
          content: 'string failure detail',
        },
        { type: 'mcp_tool_use', id: 'mcp_err_empty', name: 'search_docs', server_name: 'docs_srv', input: {} },
        {
          type: 'mcp_tool_result',
          tool_use_id: 'mcp_err_empty',
          is_error: true,
          content: '',
        },
        { type: 'mcp_tool_use', id: 'mcp_err_struct', name: 'search_docs', server_name: 'docs_srv', input: {} },
        {
          type: 'mcp_tool_result',
          tool_use_id: 'mcp_err_struct',
          is_error: true,
          content: { type: 'mcp_tool_error', message: 'Structured MCP denied', error_code: null },
        },
      ];
      const loopback = await startLoopback((req, res) => {
        if (req.json['stream'] === true) {
          const events: Record<string, unknown>[] = [anthropicStart('msg_f8_mcp_stream')];
          resultBlocks.forEach((block, index) => {
            events.push(blockStart(index, block));
            events.push(blockStop(index));
          });
          events.push(blockStart(resultBlocks.length, { type: 'text', text: '' }));
          events.push(blockDelta(resultBlocks.length, { type: 'text_delta', text: 'mcp turn finished' }));
          events.push(blockStop(resultBlocks.length));
          events.push(...anthropicEnd('end_turn', { output_tokens: 24 }));
          sendAnthropicSse(res, events);
          return;
        }
        sendJson(res, anthropicJsonResponse(
          [...resultBlocks, { type: 'text', text: 'mcp turn finished' }],
          'end_turn',
        ));
      });

      const provider = new AnthropicChatProvider({
        model: 'fixture-model',
        apiKey: 'YOUR_API_KEY',
        baseUrl: loopback.origin,
        stream,
        defaultMaxTokens: 1024,
      });
      const result = await generate(provider, '', [], [userMessage('run mcp tools')]);
      const facts = readEffectiveMessageNativeFacts(result.message);
      const byId = new Map(facts.map((fact) => [fact.id, fact]));

      expect(byId.get('mcp_err_arr')).toMatchObject({
        category: 'mcp',
        status: 'failed',
        summary: 'Permission denied',
      });
      expect(byId.get('mcp_ok_bool')).toMatchObject({
        category: 'mcp',
        status: 'completed',
        summary: 'found',
      });
      expect(byId.get('mcp_only_use')).toMatchObject({
        category: 'mcp',
        status: 'incomplete',
      });
      expect(byId.get('mcp_err_str')).toMatchObject({
        category: 'mcp',
        status: 'failed',
        summary: 'string failure detail',
      });
      expect(byId.get('mcp_err_empty')).toMatchObject({
        category: 'mcp',
        status: 'failed',
        summary: 'Tool execution failed',
      });
      expect(byId.get('mcp_err_struct')?.status).toBe('failed');
      expect(result.hostedToolExecuted).toBe(true);

      const replayMcpErr = result.message.native?.replay?.items.find(
        (item) => item['type'] === 'mcp_tool_result' && item['tool_use_id'] === 'mcp_err_arr',
      );
      expect(replayMcpErr).toBeDefined();
      expect(replayMcpErr!['is_error']).toBe(true);
      const replayMcpOk = result.message.native?.replay?.items.find(
        (item) => item['type'] === 'mcp_tool_result' && item['tool_use_id'] === 'mcp_ok_bool',
      );
      expect(replayMcpOk!['is_error']).toBe(false);

      const clippedPlan: NativeToolRequestPlan = {
        ...nativePlan('anthropic', []),
        summaryLimits: { max_tool_output_chars: 10 },
      };
      const clipped = await generate(provider, '', [], [userMessage('clip mcp error')], undefined, {
        nativeTools: clippedPlan,
      });
      const clippedErr = readEffectiveMessageNativeFacts(clipped.message).find((fact) => fact.id === 'mcp_err_arr');
      expect(clippedErr).toMatchObject({ status: 'failed', summary: 'Permission denied'.slice(0, 10) });
      expect(clipped.hostedToolExecuted).toBe(true);
    },
  );

  it.each(['anthropic', 'google-genai'] as const)(
    'F9 (%s) empty descriptors plan consumes replayScopeHeaders [] and summaryLimits 0 without native tools',
    async (protocol) => {
      const loopback = await startLoopback((_req, res) => {
        const call = loopback.requests.length;
        if (protocol === 'anthropic') {
          sendAnthropicSse(res, [
            anthropicStart(`msg_f9_${String(call)}`),
            blockStart(0, { type: 'server_tool_use', id: `srv_priv_f9_${String(call)}`, name: 'web_search', input: { query: `f9 q${String(call)}` } }),
            blockStop(0),
            blockStart(1, {
              type: 'web_search_tool_result',
              tool_use_id: `srv_priv_f9_${String(call)}`,
              content: [{ type: 'web_search_result', url: `https://example.test/f9-${String(call)}`, title: `F9 Source ${String(call)}` }],
            }),
            blockStop(1),
            blockStart(2, { type: 'text', text: '' }),
            blockDelta(2, { type: 'text_delta', text: `f9 answer ${String(call)}` }),
            blockStop(2),
            ...anthropicEnd('end_turn', { output_tokens: 8, server_tool_use: { web_search_requests: 1 } }),
          ], { 'x-cpr-replay-scope': 'f9-resp-scope-A' });
          return;
        }
        sendGeminiSse(res, [
          {
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { executableCode: { language: 'python', code: `print(${String(call)})` }, thoughtSignature: `sig_priv_f9_${String(call)}` },
                  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: `out ${String(call)}\n` } },
                ],
              },
            }],
          },
          { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
        ], { 'x-cpr-replay-scope': 'f9-resp-scope-A' });
      });

      const provider = protocol === 'anthropic'
        ? new AnthropicChatProvider({ model: 'fixture-model', apiKey: 'k', baseUrl: loopback.origin, stream: true })
        : new GoogleGenAIChatProvider({ model: 'fixture-model', apiKey: 'k', baseUrl: loopback.origin, stream: true, vertexai: false });

      const scopedPlan = nativePlan(
        protocol,
        protocol === 'anthropic' ? [{ type: 'web_search_20250305', name: 'web_search' }] : [{ googleSearch: {} }],
      );
      const tailSentinel = `F9_${protocol}_CROSS_STDOUT_TAIL_SENTINEL_UNCLIPPED`;
      const longStdout = `${'s'.repeat(735)}${tailSentinel}`;
      const crossCodeMessage: Message = {
        role: 'assistant',
        content: [{ type: 'text', text: 'cross model code summary' }],
        toolCalls: [],
        native: {
          facts: [{
            protocol: 'openai_responses',
            category: 'code',
            toolName: 'code_execution',
            status: 'completed',
            codeExecution: { language: 'python', code: 'print(1)', stdout: longStdout, outcome: '0' },
          }],
          replay: {
            protocol: 'openai_responses',
            origin: JSON.stringify(['openai_responses', 'foreign-model']),
            contentDigest: 'foreign-cross-code-digest',
            items: [{ type: 'message', text: 'foreign' }],
          },
        },
      };

      const t1 = await generate(provider, '', [], [userMessage('turn 1 scoped')], undefined, {
        nativeTools: scopedPlan,
      });
      const tools1 = toolsOf(loopback.requests[0]!);
      expect(tools1.length).toBeGreaterThan(0);
      expect(t1.observedReplayScope).toBe('x-cpr-replay-scope=f9-resp-scope-A');
      const replay1Origin = t1.message.native!.replay!.origin;
      expect(replay1Origin).toContain('\0scope:');
      const base6 = replay1Origin.split('\0scope:')[0]!;

      await generate(provider, '', [], [userMessage('before'), crossCodeMessage, userMessage('bounded default')], undefined, {
        nativeTools: scopedPlan,
      });
      const boundedWire = JSON.stringify(loopback.requests[1]!.json);
      expect(boundedWire).toContain('s'.repeat(600));
      expect(boundedWire).not.toContain(tailSentinel);

      const offPlan: NativeToolRequestPlan = {
        protocol,
        descriptors: [],
        replayScopeHeaders: [],
        summaryLimits: { max_stdout_chars: 0 },
      };
      const onObservedReplayScope = vi.fn();
      const tOff = await generate(
        provider,
        '',
        [],
        [userMessage('turn 1 scoped'), t1.message, crossCodeMessage, userMessage('turn 2 scope disabled')],
        undefined,
        {
          nativeTools: offPlan,
          nativeReplayOrigin: replay1Origin,
          headers: { 'X-CPR-Replay-Scope': 'req-scope-must-not-be-used' },
          onObservedReplayScope,
        },
      );

      const reqOff = loopback.requests[2]!;
      expect(reqOff.json).not.toHaveProperty('tools');
      expect(reqOff.json).not.toHaveProperty('toolConfig');
      expect(reqOff.json).not.toHaveProperty('tool_choice');
      const wireOff = JSON.stringify(reqOff.json);
      expect(wireOff).toContain(longStdout);
      expect(wireOff).toContain(tailSentinel);
      expect(wireOff).not.toContain(`srv_priv_f9_1`);
      expect(wireOff).not.toContain('sig_priv_f9_1');
      expect(tOff.observedReplayScope).toBeUndefined();
      expect(onObservedReplayScope).not.toHaveBeenCalled();
      const replayOffOrigin = tOff.message.native?.replay?.origin;
      expect(replayOffOrigin).toBe(base6);
      expect(replayOffOrigin).not.toContain('\0scope:');

      await generate(provider, '', [LOOKUP_TOOL], [userMessage('local tool only with empty plan')], undefined, {
        nativeTools: offPlan,
      });
      const localToolsOnWire = toolsOf(loopback.requests[3]!);
      expect(localToolsOnWire).toHaveLength(1);
      if (protocol === 'anthropic') {
        expect(localToolsOnWire[0]!['name']).toBe('Lookup');
      } else {
        expect(asRecords(localToolsOnWire[0]!['functionDeclarations'])[0]!['name']).toBe('Lookup');
        expect(localToolsOnWire[0]).not.toHaveProperty('googleSearch');
      }

      await generate(
        provider,
        '',
        [],
        [userMessage('turn 2 scope disabled'), tOff.message, userMessage('turn 3 still off')],
        undefined,
        {
          nativeTools: offPlan,
          nativeReplayOrigin: formatNativeReplayOrigin(base6, t1.observedReplayScope),
          onObservedReplayScope,
        },
      );
      const thirdOffWire = JSON.stringify(loopback.requests[4]!.json);
      if (protocol === 'anthropic') {
        expect(thirdOffWire).toContain('srv_priv_f9_3');
      } else {
        expect(thirdOffWire).toContain('sig_priv_f9_3');
      }
      expect(onObservedReplayScope).not.toHaveBeenCalled();
    },
  );
});
