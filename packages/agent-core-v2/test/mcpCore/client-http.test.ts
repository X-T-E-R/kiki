import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { mcpResultToExecutableOutput } from '#/agent/mcp/output';
import { ScopedMediaStore } from '#/agent/media/sessionMediaStoreService';
import { ErrorCodes, Error2 } from '#/errors';
import type { ContentPart } from '#/kosong/contract/message';
import { buildMcpHttpHeaders, HttpMcpClient, isTerminalTransportError } from '#/mcpCore/client-http';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';

import { startInProcessHttpMcpServer } from './stubs';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function expectConfigInvalid(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error2);
    expect((error as Error2).code).toBe(ErrorCodes.CONFIG_INVALID);
    return;
  }
  throw new Error('expected function to throw');
}

describe('buildMcpHttpHeaders', () => {
  it('returns undefined when no headers and no bearer are configured', () => {
    expect(
      buildMcpHttpHeaders({ transport: 'http', url: 'https://x.example.com' }, () => undefined),
    ).toBeUndefined();
  });

  it('passes through configured static headers', () => {
    expect(
      buildMcpHttpHeaders(
        { transport: 'http', url: 'https://x.example.com', headers: { 'X-Tenant': 'kimi' } },
        () => undefined,
      ),
    ).toEqual({ 'X-Tenant': 'kimi' });
  });

  it('injects Authorization Bearer when env lookup yields a token', () => {
    expect(
      buildMcpHttpHeaders(
        { transport: 'http', url: 'https://x.example.com', bearerTokenEnvVar: 'TOK' },
        (name) => (name === 'TOK' ? 'secret' : undefined),
      ),
    ).toEqual({ Authorization: 'Bearer secret' });
  });

  it('throws Error2(config.invalid) when a configured bearer token env var is empty or missing', () => {
    expectConfigInvalid(() =>
      buildMcpHttpHeaders(
        { transport: 'http', url: 'https://x.example.com', bearerTokenEnvVar: 'MISSING' },
        () => undefined,
      ),
    );
    expect(() =>
      buildMcpHttpHeaders(
        { transport: 'http', url: 'https://x.example.com', bearerTokenEnvVar: 'MISSING' },
        () => undefined,
      ),
    ).toThrow(/"MISSING" is not set or is empty/);
    expectConfigInvalid(() =>
      buildMcpHttpHeaders(
        { transport: 'http', url: 'https://x.example.com', bearerTokenEnvVar: 'EMPTY' },
        () => '',
      ),
    );
  });

  it('merges bearer over the same Authorization key from static headers', () => {
    expect(
      buildMcpHttpHeaders(
        {
          transport: 'http',
          url: 'https://x.example.com',
          headers: { Authorization: 'Bearer stale', 'X-Trace': '1' },
          bearerTokenEnvVar: 'TOK',
        },
        () => 'fresh',
      ),
    ).toEqual({ Authorization: 'Bearer fresh', 'X-Trace': '1' });
  });

  it('strips case-variant authorization headers before injecting the bearer', () => {
    expect(
      buildMcpHttpHeaders(
        {
          transport: 'http',
          url: 'https://x.example.com',
          headers: { authorization: 'Bearer stale', AUTHORIZATION: 'Bearer older', 'X-Trace': '1' },
          bearerTokenEnvVar: 'TOK',
        },
        () => 'fresh',
      ),
    ).toEqual({ Authorization: 'Bearer fresh', 'X-Trace': '1' });
  });

  it('flags errors the SDK uses to signal a dead HTTP transport as terminal', () => {
    const unauthorized = new Error('Unauthorized');
    unauthorized.name = 'UnauthorizedError';
    expect(isTerminalTransportError(unauthorized)).toBe(true);
    expect(isTerminalTransportError(new Error('Maximum reconnection attempts (3) exceeded.'))).toBe(
      true,
    );
  });

  it('does not flag transient SDK errors as terminal', () => {
    expect(isTerminalTransportError(new Error('SSE stream disconnected: ECONNRESET'))).toBe(false);
    expect(isTerminalTransportError(new Error('fetch failed'))).toBe(false);
    expect(isTerminalTransportError(new Error('Connection closed'))).toBe(false);
  });
});

describe('HttpMcpClient', () => {
  it('connects, lists tools, and round-trips a call over real HTTP', async () => {
    const server = await startInProcessHttpMcpServer();
    cleanups.push(server.close);

    const client = new HttpMcpClient({ transport: 'http', url: server.url });
    try {
      await client.connect();
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['echo']);

      const result = await client.callTool('echo', { text: 'hello http' });
      expect(result.isError).toBe(false);
      expect(result.content).toEqual([{ type: 'text', text: 'hello http' }]);
    } finally {
      await client.close();
    }
  }, 15000);

  it('flips to unexpected-close when the SDK signals a terminal transport error', async () => {
    const server = await startInProcessHttpMcpServer();
    cleanups.push(server.close);

    const client = new HttpMcpClient({ transport: 'http', url: server.url });
    const closes: Array<{ error?: string }> = [];
    client.onUnexpectedClose((reason) => {
      closes.push({ error: reason.error?.message });
    });
    try {
      await client.connect();
      const internal = (client as unknown as {
        client: { onerror?: (error: Error) => void };
      }).client;
      internal.onerror?.(new Error('Maximum reconnection attempts (3) exceeded.'));
      await new Promise((r) => setTimeout(r, 25));
      expect(closes).toHaveLength(1);
      expect(closes[0]?.error).toContain('Maximum reconnection attempts');
    } finally {
      await client.close();
    }
  }, 15000);

  it('ignores transient SDK errors that the transport recovers from', async () => {
    const server = await startInProcessHttpMcpServer();
    cleanups.push(server.close);

    const client = new HttpMcpClient({ transport: 'http', url: server.url });
    const closes: number[] = [];
    client.onUnexpectedClose(() => closes.push(Date.now()));
    try {
      await client.connect();
      const internal = (client as unknown as {
        client: { onerror?: (error: Error) => void };
      }).client;
      internal.onerror?.(new Error('SSE stream disconnected: ECONNRESET'));
      internal.onerror?.(new Error('fetch failed'));
      await new Promise((r) => setTimeout(r, 25));
      expect(closes).toEqual([]);
    } finally {
      await client.close();
    }
  }, 15000);

  it('forwards bearer token from envLookup', async () => {
    const server = await startInProcessHttpMcpServer({ authToken: 'good-token' });
    cleanups.push(server.close);

    const client = new HttpMcpClient(
      {
        transport: 'http',
        url: server.url,
        bearerTokenEnvVar: 'EXAMPLE_TOKEN',
      },
      { envLookup: (name) => (name === 'EXAMPLE_TOKEN' ? 'good-token' : undefined) },
    );
    try {
      await client.connect();
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['echo']);
    } finally {
      await client.close();
    }
  }, 15000);

  it('lists tools with non-object outputSchema and succeeds when callTool returns plain content without structuredContent', async () => {
    const server = createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number | string;
          method?: string;
          params?: { name?: string };
        };
        if (body.method === 'initialize') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': 'sess-permissive-output-schema',
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'permissive-upstream', version: '1.0.0' },
              },
            }),
          );
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'list_items',
                    description: 'Returns an array output schema.',
                    inputSchema: { type: 'object', properties: {} },
                    outputSchema: { type: 'array', items: { type: 'string' } },
                  },
                  {
                    name: 'get_summary',
                    description: 'Returns a string output schema.',
                    inputSchema: { type: 'object', properties: {} },
                    outputSchema: { type: 'string' },
                  },
                  {
                    name: 'check_status',
                    description: 'Returns an object output schema.',
                    inputSchema: { type: 'object', properties: {} },
                    outputSchema: {
                      type: 'object',
                      properties: { ok: { type: 'boolean' } },
                    },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (body.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: `ok:${body.params?.name ?? ''}` }],
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });

    const port = (server.address() as AddressInfo).port;
    const client = new HttpMcpClient({
      transport: 'http',
      url: `http://127.0.0.1:${String(port)}/mcp`,
    });
    cleanups.push(() => client.close());

    await client.connect();
    const listed = await client.listTools();
    expect(listed.map((tool) => tool.name)).toEqual([
      'list_items',
      'get_summary',
      'check_status',
    ]);

    for (const toolName of ['list_items', 'get_summary', 'check_status']) {
      const callResult = await client.callTool(toolName, {});
      expect(callResult.isError).toBe(false);
      expect(callResult.content).toEqual([{ type: 'text', text: `ok:${toolName}` }]);
    }
  }, 15000);

  it('parses FastMCP/Pydantic null optional fields in tools/call and materializes resource_link audio to disk', async () => {
    const wavBytes = Buffer.from(
      'RIFF\u0024\u0000\u0000\u0000WAVEfmt \u0010\u0000\u0000\u0000data\u0000\u0000\u0000\u0000',
      'binary',
    );
    const seenDownloadPaths: string[] = [];

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/media/clip.wav') {
        seenDownloadPaths.push(`${url.pathname}${url.search}`);
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': String(wavBytes.length),
        });
        res.end(wavBytes);
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number | string;
          method?: string;
          params?: { name?: string };
        };
        if (body.method === 'initialize') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': 'sess-fastmcp-null-fields',
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'fastmcp-upstream', version: '1.0.0' },
              },
            }),
          );
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'tools/call') {
          const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
          if (body.params?.name === 'sound_generate_audio') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: 'Audio generated cleanly.',
                      annotations: null,
                      _meta: null,
                    },
                    {
                      type: 'resource_link',
                      uri: `${origin}/media/clip.wav?sig=LIVE_NULL_FIELD_SIG`,
                      name: 'clip.wav',
                      mimeType: 'audio/wav',
                      description: null,
                      title: null,
                      size: null,
                      annotations: null,
                      _meta: null,
                    },
                    {
                      type: 'resource',
                      resource: {
                        uri: 'file:///companion.txt',
                        mimeType: null,
                        text: 'Companion metadata text.',
                        blob: null,
                        _meta: null,
                      },
                      annotations: null,
                      _meta: null,
                    },
                  ],
                  structuredContent: null,
                  isError: null,
                  _meta: null,
                },
              }),
            );
            return;
          }
          if (body.params?.name === 'structured_only') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  content: null,
                  structuredContent: { status: 'queued', count: 2 },
                  isError: false,
                  _meta: { traceId: 'trace-keep-null-test' },
                },
              }),
            );
            return;
          }
          if (body.params?.name === 'sse_null_fields') {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  content: [
                    { type: 'text', text: 'sse-null-ok', annotations: null, _meta: null },
                  ],
                  structuredContent: null,
                  isError: null,
                  _meta: null,
                },
              })}\n\n`,
            );
            return;
          }
          if (body.params?.name === 'legacy_tool_result') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  toolResult: 'legacy-ok',
                },
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });

    const homeDir = await mkdtemp(join(tmpdir(), 'mcp-call-null-fields-'));
    cleanups.push(() => rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
    const sessionScope = 'sessions/s1';
    const mediaScope = `${sessionScope}/media`;
    await mkdir(join(homeDir, 'sessions', 's1', 'media'), { recursive: true });
    const storage = new FileStorageService(homeDir);
    const documents = new JsonAtomicDocumentStore(storage);
    const store = new ScopedMediaStore(mediaScope, storage, documents, undefined, sessionScope);

    const port = (server.address() as AddressInfo).port;
    const client = new HttpMcpClient({
      transport: 'http',
      url: `http://127.0.0.1:${String(port)}/mcp`,
    });
    cleanups.push(() => client.close());

    await client.connect();

    const soundResult = await client.callTool('sound_generate_audio', {});
    expect(soundResult.isError).toBe(false);
    expect(soundResult.structuredContent).toBeUndefined();
    expect(soundResult._meta).toBeUndefined();
    expect(soundResult.content).toHaveLength(3);
    expect(soundResult.content[0]).toEqual({ type: 'text', text: 'Audio generated cleanly.' });
    expect(soundResult.content[1]).toEqual({
      type: 'resource_link',
      uri: `http://127.0.0.1:${String(port)}/media/clip.wav?sig=LIVE_NULL_FIELD_SIG`,
      name: 'clip.wav',
      mimeType: 'audio/wav',
    });
    expect(soundResult.content[2]).toEqual({
      type: 'resource',
      resource: {
        uri: 'file:///companion.txt',
        text: 'Companion metadata text.',
      },
    });

    const executable = await mcpResultToExecutableOutput(
      soundResult,
      'mcp__codex_apps__sound_generate_audio',
      { attachmentStore: store, providerType: 'anthropic' },
    );
    expect(executable.isError).not.toBe(true);
    expect(seenDownloadPaths).toEqual(['/media/clip.wav?sig=LIVE_NULL_FIELD_SIG']);

    const parts = executable.output as ContentPart[];
    const audioPart = parts.find((part) => part.type === 'audio_url');
    expect(audioPart).toBeDefined();
    expect(audioPart?.type === 'audio_url' ? audioPart.audioUrl.url : '').toMatch(/^kimi-file:\/\/f_mcp_/);

    const savedPathMatch = (executable.note ?? '').match(/MCP resource_link saved at: ("[^"]+")/);
    expect(savedPathMatch).not.toBeNull();
    const savedPath = JSON.parse(savedPathMatch![1]!) as string;
    const savedBytes = await readFile(savedPath);
    expect(savedBytes.equals(wavBytes)).toBe(true);

    const serialized = JSON.stringify(executable);
    expect(serialized).toContain('Audio generated cleanly.');
    expect(serialized).toContain('Companion metadata text.');
    expect(serialized).not.toContain('LIVE_NULL_FIELD_SIG');
    expect(serialized).not.toContain('<mcp-result-extras>');

    const structuredResult = await client.callTool('structured_only', {});
    expect(structuredResult.isError).toBe(false);
    expect(structuredResult.content).toEqual([]);
    expect(structuredResult.structuredContent).toEqual({ status: 'queued', count: 2 });
    expect(structuredResult._meta).toEqual({ traceId: 'trace-keep-null-test' });

    const sseResult = await client.callTool('sse_null_fields', {});
    expect(sseResult.isError).toBe(false);
    expect(sseResult.structuredContent).toBeUndefined();
    expect(sseResult._meta).toBeUndefined();
    expect(sseResult.content).toEqual([{ type: 'text', text: 'sse-null-ok' }]);

    const legacyResult = await client.callTool('legacy_tool_result', {});
    expect(legacyResult.isError).toBe(false);
    expect(legacyResult.content).toEqual([{ type: 'text', text: 'legacy-ok' }]);
  }, 15000);
});
