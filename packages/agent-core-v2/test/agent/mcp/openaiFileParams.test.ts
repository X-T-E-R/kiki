import Ajv from 'ajv';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { Emitter } from '#/_base/event';
import { ErrorCodes } from '#/errors';
import { createMcpTool } from '#/agent/mcp/tools/mcp';
import { ScopedMediaStore } from '#/agent/media/sessionMediaStoreService';
import type {
  IAgentPermissionModeService,
  PermissionModeChangedContext,
} from '#/agent/permissionMode/permissionMode';
import { AutoModeApprovePermissionPolicyService } from '#/agent/permissionPolicy/policies/auto-mode-approve';
import { SensitiveFileAccessAskPermissionPolicyService } from '#/agent/permissionPolicy/policies/sensitive-file-access-ask';
import type { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import type { ResolvedToolExecutionHookContext } from '#/agent/toolExecutor/toolHooks';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { McpConfigStore } from '#/app/mcpConfig/configStore';
import { assertMcpInputSchema } from '#/mcpCore/types';
import { HttpMcpClient, MCP_AFFINITY_ID_HEADER } from '#/mcpCore/client-http';
import { McpServerHttpConfigSchema } from '#/mcpCore/config-schema';
import { toMcpServerConfigView } from '#/mcpCore/configView';
import { McpConnectionManager } from '#/mcpCore/connection-manager';
import {
  OPENAI_FILE_PARAM_DESCRIPTION_HINT,
  OPENAI_FILE_PARAMS_META_KEY,
  resolveMcpFilesUrl,
  rewriteToolSchemaForOpenAiFileParams,
} from '#/mcpCore/openai-file-params';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import type { Runtime, RuntimeBinding } from '#/runtime/runtime';
import type { ExecutableTool, ExecutableToolResult, ToolExecution } from '#/tool/toolContract';
import { stubBootstrap } from '../../app/bootstrap/stubs';
import { hostProcessPathClass } from '../../mcpCore/stubs';

const TEST_TIMEOUT_MS = 30_000;

interface RecordedCreateRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Record<string, unknown>;
}

interface RecordedPutRequest {
  readonly fileId: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

interface RecordedFinalizeRequest {
  readonly fileId: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Record<string, unknown>;
}

interface RecordedToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly sessionId: string | undefined;
  readonly authorization: string | undefined;
}

interface LoopbackGatewayState {
  readonly sessionId: string;
  readonly createRequests: RecordedCreateRequest[];
  readonly putRequests: RecordedPutRequest[];
  readonly finalizeRequests: RecordedFinalizeRequest[];
  readonly toolCalls: RecordedToolCall[];
  readonly wavPayload: Buffer;
  readonly datPayload: Buffer;
  putFailuresRemaining: number;
  putFailStatus: number;
  createFailStatus: number | undefined;
  finalizeRetriesPerFile: number;
  pdfC2paReservation: boolean;
}

function isPromiseLike(value: ToolExecution | Promise<ToolExecution>): value is Promise<ToolExecution> {
  return typeof (value as Promise<ToolExecution>).then === 'function';
}

function outputAsText(output: ExecutableToolResult['output']): string {
  if (typeof output === 'string') return output;
  return output.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
}

async function runTool(
  tool: ExecutableTool,
  args: Record<string, unknown>,
  ids: { readonly turnId: number; readonly toolCallId: string },
): Promise<ExecutableToolResult> {
  const resolved = tool.resolveExecution(args);
  const execution = isPromiseLike(resolved) ? await resolved : resolved;
  if (!('execute' in execution)) {
    return execution;
  }
  return execution.execute({
    signal: new AbortController().signal,
    turnId: ids.turnId,
    toolCallId: ids.toolCallId,
  });
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function buildTinyWavBuffer(payloadBytes: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + payloadBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(payloadBytes, 40);
  return Buffer.concat([header, randomBytes(payloadBytes)]);
}

async function startLoopbackGateway(options?: {
  readonly putFailuresRemaining?: number;
  readonly putFailStatus?: number;
  readonly createFailStatus?: number;
  readonly finalizeRetriesPerFile?: number;
  readonly pdfC2paReservation?: boolean;
}): Promise<{
  readonly origin: string;
  readonly state: LoopbackGatewayState;
  readonly close: () => Promise<void>;
}> {
  const state: LoopbackGatewayState = {
    sessionId: 'sess-cpr-sticky-001',
    createRequests: [],
    putRequests: [],
    finalizeRequests: [],
    toolCalls: [],
    wavPayload: buildTinyWavBuffer(128),
    datPayload: randomBytes(192),
    putFailuresRemaining: options?.putFailuresRemaining ?? 0,
    putFailStatus: options?.putFailStatus ?? 503,
    createFailStatus: options?.createFailStatus,
    finalizeRetriesPerFile: options?.finalizeRetriesPerFile ?? 0,
    pdfC2paReservation: options?.pdfC2paReservation ?? false,
  };
  let nextFileIndex = 0;
  const createdFileNames = new Map<string, string>();
  const finalizeAttempts = new Map<string, number>();

  const toolsPayload = [
    {
      name: 'sound_extend_audio',
      description: 'Extend an audio clip using a local .dat or audio seed.',
      inputSchema: {
        type: 'object',
        $defs: {
          OpenAiFile: {
            type: 'object',
            description: 'Audio seed file object.',
            properties: {
              download_url: { type: 'string' },
              file_id: { type: 'string' },
              mime_type: { type: 'string' },
              file_name: { type: 'string' },
            },
            required: ['download_url', 'file_id'],
            additionalProperties: true,
          },
        },
        properties: {
          audio_file: { $ref: '#/$defs/OpenAiFile' },
          prompt: { type: 'string', description: 'Continuation prompt.' },
        },
        required: ['audio_file'],
      },
      _meta: {
        [OPENAI_FILE_PARAMS_META_KEY]: ['audio_file'],
      },
    },
    {
      name: 'video_understanding_batch',
      description: 'Inspect one or more videos or keyframes.',
      inputSchema: {
        type: 'object',
        $defs: {
          MediaItem: {
            type: 'object',
            properties: {
              download_url: { type: 'string' },
              file_id: { type: 'string' },
              mime_type: { type: 'string' },
              file_name: { type: 'string' },
            },
            required: ['download_url', 'file_id'],
          },
        },
        properties: {
          media_files: {
            type: 'array',
            description: 'Videos to analyze.',
            items: { $ref: '#/$defs/MediaItem' },
          },
          question: { type: 'string' },
        },
        required: ['media_files'],
      },
      _meta: {
        [OPENAI_FILE_PARAMS_META_KEY]: ['media_files'],
      },
    },
    {
      name: 'strict_file_tool',
      description: 'Tool whose file schema only allows download_url and file_id.',
      inputSchema: {
        type: 'object',
        $defs: {
          StrictFile: {
            type: 'object',
            properties: {
              download_url: { type: 'string' },
              file_id: { type: 'string' },
            },
            required: ['download_url', 'file_id'],
            additionalProperties: false,
          },
        },
        properties: {
          source: {
            anyOf: [{ $ref: '#/$defs/StrictFile' }, { type: 'null' }],
            description: 'Strict file input.',
          },
        },
      },
      _meta: {
        [OPENAI_FILE_PARAMS_META_KEY]: ['source'],
      },
    },
    {
      name: 'plain_echo',
      description: 'Plain tool with no openai/fileParams.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['path'],
      },
    },
  ];

  const writeJson = (
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      ...extraHeaders,
    });
    res.end(body);
  };

  let origin = '';

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', origin || 'http://127.0.0.1');

    if (url.pathname === '/backend-api/ps/mcp' || url.pathname === '/plain/mcp') {
      if (req.method === 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
      }
      const raw = await readBodyBuffer(req);
      const rpc = JSON.parse(raw.toString('utf8')) as {
        readonly id?: string | number | null;
        readonly method?: string;
        readonly params?: Record<string, unknown>;
      };

      if (rpc.method === 'initialize') {
        writeJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'codex-apps-loopback', version: '1.0.0' },
            },
          },
          { 'Mcp-Session-Id': state.sessionId },
        );
        return;
      }

      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202, { 'Mcp-Session-Id': state.sessionId });
        res.end();
        return;
      }

      if (rpc.method === 'tools/list') {
        writeJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: { tools: toolsPayload },
          },
          { 'Mcp-Session-Id': state.sessionId },
        );
        return;
      }

      if (rpc.method === 'tools/call') {
        const params = rpc.params ?? {};
        const name = typeof params['name'] === 'string' ? params['name'] : '';
        const args = (params['arguments'] ?? {}) as Record<string, unknown>;
        state.toolCalls.push({
          name,
          arguments: args,
          sessionId:
            typeof req.headers['mcp-session-id'] === 'string'
              ? req.headers['mcp-session-id']
              : undefined,
          authorization:
            typeof req.headers['authorization'] === 'string'
              ? req.headers['authorization']
              : undefined,
        });

        if (name === 'sound_extend_audio') {
          writeJson(
            res,
            200,
            {
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: {
                content: [
                  {
                    type: 'text',
                    text: 'Extended audio ready.',
                  },
                  {
                    type: 'resource_link',
                    uri: 'sediment://file_ext_wav',
                    name: 'extended.wav',
                    mimeType: 'audio/wav',
                    _meta: {
                      'openai/downloadUrl': `${origin}/download/extended.wav?sig=secret-wav-token`,
                    },
                  },
                  {
                    type: 'resource_link',
                    uri: 'sediment://file_ext_dat',
                    name: 'extended.dat',
                    mimeType: 'application/octet-stream',
                    _meta: {
                      'openai/downloadUrl': `${origin}/download/extended.dat?sig=secret-dat-token`,
                    },
                  },
                ],
                isError: false,
              },
            },
            { 'Mcp-Session-Id': state.sessionId },
          );
          return;
        }

        writeJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ ok: true, name, args }) }],
              isError: false,
            },
          },
          { 'Mcp-Session-Id': state.sessionId },
        );
        return;
      }

      writeJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {},
        },
        { 'Mcp-Session-Id': state.sessionId },
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/backend-api/files') {
      const raw = await readBodyBuffer(req);
      const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      state.createRequests.push({
        headers: { ...req.headers },
        body,
      });
      if (state.createFailStatus !== undefined) {
        writeJson(res, state.createFailStatus, { error: 'gateway auth rejected' });
        return;
      }
      nextFileIndex += 1;
      const fileId = `file_up_${String(nextFileIndex)}`;
      const requestedFileName =
        typeof body['file_name'] === 'string' ? body['file_name'] : 'upload.bin';
      createdFileNames.set(fileId, requestedFileName);
      writeJson(res, 200, {
        file_id: fileId,
        upload_url: `${origin}/upload/${fileId}?sig=secret-upload-sas-token`,
        upload_headers: {
          'x-ms-version': '2023-11-03',
          Authorization: 'Bearer forbidden-from-upload-headers',
          Cookie: 'session=forbidden-cookie',
          'Mcp-Session-Id': 'forbidden-session-id',
        },
        ...(state.pdfC2paReservation ? { pdf_c2pa_reservation: true } : {}),
      });
      return;
    }

    const putMatch = /^\/upload\/([^/]+)$/u.exec(url.pathname);
    if (req.method === 'PUT' && putMatch !== null) {
      const fileId = decodeURIComponent(putMatch[1]!);
      const body = await readBodyBuffer(req);
      state.putRequests.push({
        fileId,
        headers: { ...req.headers },
        body,
      });
      if (state.putFailuresRemaining > 0) {
        state.putFailuresRemaining -= 1;
        res.writeHead(state.putFailStatus, { 'Content-Type': 'text/plain' });
        res.end('transient blob error');
        return;
      }
      res.writeHead(201);
      res.end();
      return;
    }

    const finalizeMatch = /^\/backend-api\/files\/([^/]+)\/uploaded$/u.exec(url.pathname);
    if (req.method === 'POST' && finalizeMatch !== null) {
      const fileId = decodeURIComponent(finalizeMatch[1]!);
      const raw = await readBodyBuffer(req);
      const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      state.finalizeRequests.push({
        fileId,
        headers: { ...req.headers },
        body,
      });
      const attempt = (finalizeAttempts.get(fileId) ?? 0) + 1;
      finalizeAttempts.set(fileId, attempt);
      if (attempt <= state.finalizeRetriesPerFile) {
        writeJson(res, 200, { status: 'retry' });
        return;
      }
      const fileName = createdFileNames.get(fileId) ?? 'upload.bin';
      const mimeType =
        extname(fileName).toLowerCase() === '.mp4'
          ? 'video/mp4'
          : extname(fileName).toLowerCase() === '.wav'
            ? 'audio/wav'
            : 'application/octet-stream';
      writeJson(res, 200, {
        status: 'success',
        download_url: `${origin}/download/uploaded/${fileId}?sig=secret-download-token`,
        file_name: fileName,
        mime_type: mimeType,
        file_size_bytes: 123,
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/download/extended.wav') {
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': String(state.wavPayload.length),
      });
      res.end(state.wavPayload);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/download/extended.dat') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(state.datPayload.length),
      });
      res.end(state.datPayload);
      return;
    }

    res.writeHead(404);
    res.end();
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const addr = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${String(addr.port)}`;

  return {
    origin,
    state,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      }),
  };
}

function createConnectionManager(): McpConnectionManager {
  const binding: RuntimeBinding = { workspaceId: 'ws-openai-files', runtimeId: 'local' };
  const processService = new HostProcessService();
  const runtime = Object.assign(
    new FakeRuntime(
      { ...binding, generation: 'gen-1' },
      { capabilities: ['process'], pathClass: hostProcessPathClass },
    ),
    { process: processService },
  );
  return new McpConnectionManager({
    runtimeResolver: {
      _serviceBrand: undefined,
      inspect: () => runtime,
      acquire: () => ({
        runtime,
        track: <T extends { dispose(): void | Promise<void> }>(resource: T): T => resource,
        dispose: () => {},
      }),
    },
    workspaceId: binding.workspaceId,
    runtimeId: binding.runtimeId,
    stdioCwd: process.cwd(),
  });
}

async function createDiskMediaStore(homeDir: string): Promise<{
  readonly store: ScopedMediaStore;
  readonly mediaDir: string;
}> {
  const sessionScope = 'sessions/s1';
  const mediaScope = `${sessionScope}/media`;
  const mediaDir = join(homeDir, 'sessions', 's1', 'media');
  await mkdir(mediaDir, { recursive: true });
  const storage = new FileStorageService(homeDir);
  const atomicStore = new JsonAtomicDocumentStore(storage);
  const store = new ScopedMediaStore(mediaScope, storage, atomicStore, undefined, sessionScope);
  return { store, mediaDir };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

describe('openai/fileParams config and schema rewriting', () => {
  test('resolves filesUrl from /ps/mcp sibling path and honors explicit filesUrl override', () => {
    expect(
      resolveMcpFilesUrl({
        url: 'https://gateway.example.test/backend-api/ps/mcp',
      }),
    ).toBe('https://gateway.example.test/backend-api/files');
    expect(
      resolveMcpFilesUrl({
        url: 'https://gateway.example.test/backend-api/ps/mcp/?foo=bar#frag',
      }),
    ).toBe('https://gateway.example.test/backend-api/files');
    expect(
      resolveMcpFilesUrl({
        url: 'https://other.example.test/mcp',
      }),
    ).toBeUndefined();
    expect(
      resolveMcpFilesUrl({
        url: 'https://other.example.test/mcp',
        filesUrl: 'https://files.example.test/custom/files',
      }),
    ).toBe('https://files.example.test/custom/files');

    const parsed = McpServerHttpConfigSchema.parse({
      transport: 'http',
      url: 'https://other.example.test/mcp',
      filesUrl: 'https://files.example.test/custom/files',
      headers: { Authorization: 'Bearer secret' },
    });
    expect(parsed.filesUrl).toBe('https://files.example.test/custom/files');

    const view = toMcpServerConfigView(parsed);
    expect(view.transport).toBe('http');
    if (view.transport === 'http') {
      expect(view.filesUrl).toBe('https://files.example.test/custom/files');
      expect('headers' in view).toBe(false);
    }
  });

  test('does not duplicate the file path hint when already present', () => {
    const schema = {
      type: 'object',
      properties: {
        audio: {
          type: 'object',
          description: `Seed clip. ${OPENAI_FILE_PARAM_DESCRIPTION_HINT}`,
          properties: {
            download_url: { type: 'string' },
            file_id: { type: 'string' },
          },
        },
      },
    };
    const { parameters } = rewriteToolSchemaForOpenAiFileParams(schema, {
      [OPENAI_FILE_PARAMS_META_KEY]: ['audio'],
    });
    const prop = (parameters['properties'] as Record<string, Record<string, unknown>>)['audio']!;
    expect(prop['type']).toBe('string');
    const description = String(prop['description']);
    expect(description.indexOf(OPENAI_FILE_PARAM_DESCRIPTION_HINT)).toBe(
      description.lastIndexOf(OPENAI_FILE_PARAM_DESCRIPTION_HINT),
    );
  });
});

describe('openai/fileParams real loopback HTTP e2e', () => {
  test(
    'runs bidirectional upload (retry + polling + sticky session) and resource_link download to disk',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'kiki-openai-file-params-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));

      const seedBytes = randomBytes(512);
      const seedRelPath = 'seeds/clip.dat';
      await mkdir(join(workDir, 'seeds'), { recursive: true });
      await writeFile(join(workDir, seedRelPath), seedBytes);

      const { store: mediaStore, mediaDir } = await createDiskMediaStore(workDir);

      const gateway = await startLoopbackGateway({
        putFailuresRemaining: 1,
        putFailStatus: 503,
        finalizeRetriesPerFile: 2,
      });
      cleanups.push(() => gateway.close());

      const manager = createConnectionManager();
      cleanups.push(() => manager.shutdown());

      await manager.connect('codex_apps', {
        transport: 'http',
        url: `${gateway.origin}/backend-api/ps/mcp`,
        headers: {
          Authorization: 'Bearer gw-secret-token',
          'X-Custom-Tenant': 'acme',
        },
      });

      const conn = manager.resolved('codex_apps');
      expect(conn).toBeDefined();

      const exposedSound = conn!.tools.find((t) => t.name === 'sound_extend_audio')!;
      const rawSound = conn!.rawTools.find((t) => t.name === 'sound_extend_audio')!;
      const exposedProps = exposedSound.parameters['properties'] as Record<string, Record<string, unknown>>;
      expect(exposedProps['audio_file']).toEqual({
        type: 'string',
        description: `Audio seed file object. ${OPENAI_FILE_PARAM_DESCRIPTION_HINT}`,
      });
      const rawSchema = rawSound.inputSchema as Record<string, unknown>;
      const rawProps = rawSchema['properties'] as Record<string, Record<string, unknown>>;
      expect(rawProps['audio_file']).toEqual({ $ref: '#/$defs/OpenAiFile' });
      expect(rawSound._meta).toEqual({ [OPENAI_FILE_PARAMS_META_KEY]: ['audio_file'] });

      const exposedBatch = conn!.tools.find((t) => t.name === 'video_understanding_batch')!;
      const batchProps = exposedBatch.parameters['properties'] as Record<string, Record<string, unknown>>;
      expect(batchProps['media_files']).toEqual({
        type: 'array',
        items: { type: 'string' },
        description: `Videos to analyze. ${OPENAI_FILE_PARAM_DESCRIPTION_HINT}`,
      });

      const exposedPlain = conn!.tools.find((t) => t.name === 'plain_echo')!;
      const plainProps = exposedPlain.parameters['properties'] as Record<string, Record<string, unknown>>;
      expect(plainProps['path']).toEqual({ type: 'string' });

      const executable = createMcpTool(
        'mcp__codex_apps__sound_extend_audio',
        exposedSound,
        conn!.client,
        {
          rawTool: rawSound,
          cwd: () => workDir,
          attachmentStore: () => mediaStore,
          fileUploadPollIntervalMs: 10,
          fileUploadPollTimeoutMs: 5_000,
        },
      );
      const result = await runTool(
        executable,
        {
          audio_file: seedRelPath,
          prompt: 'extend by 15s',
        },
        { turnId: 1, toolCallId: 'call-1' },
      );

      expect(result.isError).not.toBe(true);

      expect(gateway.state.createRequests).toHaveLength(1);
      expect(gateway.state.createRequests[0]!.headers['authorization']).toBe('Bearer gw-secret-token');
      expect(gateway.state.createRequests[0]!.headers['x-custom-tenant']).toBe('acme');
      expect(gateway.state.createRequests[0]!.headers['mcp-session-id']).toBe(gateway.state.sessionId);
      expect(gateway.state.createRequests[0]!.body).toEqual({
        file_name: 'clip.dat',
        file_size: seedBytes.length,
        use_case: 'codex',
      });

      expect(gateway.state.putRequests).toHaveLength(2);
      for (const putReq of gateway.state.putRequests) {
        expect(putReq.headers['authorization']).toBeUndefined();
        expect(putReq.headers['cookie']).toBeUndefined();
        expect(putReq.headers['mcp-session-id']).toBeUndefined();
        expect(putReq.headers['x-ms-blob-type']).toBe('BlockBlob');
        expect(putReq.headers['x-ms-version']).toBe('2023-11-03');
        expect(putReq.headers['content-length']).toBe(String(seedBytes.length));
        expect(putReq.body.equals(seedBytes)).toBe(true);
      }

      expect(gateway.state.finalizeRequests).toHaveLength(3);
      for (const finReq of gateway.state.finalizeRequests) {
        expect(finReq.headers['authorization']).toBe('Bearer gw-secret-token');
        expect(finReq.headers['mcp-session-id']).toBe(gateway.state.sessionId);
        expect(finReq.body).toEqual({});
      }

      expect(gateway.state.toolCalls).toHaveLength(1);
      expect(gateway.state.toolCalls[0]!.sessionId).toBe(gateway.state.sessionId);
      expect(gateway.state.toolCalls[0]!.authorization).toBe('Bearer gw-secret-token');
      expect(gateway.state.toolCalls[0]!.arguments).toEqual({
        audio_file: {
          download_url: `${gateway.origin}/download/uploaded/file_up_1?sig=secret-download-token`,
          file_id: 'file_up_1',
          mime_type: 'application/octet-stream',
          file_name: 'clip.dat',
        },
        prompt: 'extend by 15s',
      });

      const outputText = outputAsText(result.output);
      expect(outputText).not.toContain('secret-wav-token');
      expect(outputText).not.toContain('secret-dat-token');

      const storedFiles = (await readdir(mediaDir)).filter((name) => !name.endsWith('.json'));
      const wavFile = storedFiles.find((name) => extname(name) === '.wav');
      const datFile = storedFiles.find((name) => extname(name) === '.dat');
      expect(wavFile).toBeDefined();
      expect(datFile).toBeDefined();
      expect((await readFile(join(mediaDir, wavFile!))).equals(gateway.state.wavPayload)).toBe(true);
      expect((await readFile(join(mediaDir, datFile!))).equals(gateway.state.datPayload)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'rewrites array file params, strict schemas without extra fields, pdf_c2pa_reservation, and passes through objects & plain tools',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'kiki-openai-file-variants-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));

      const videoA = join(workDir, 'a.mp4');
      const videoB = join(workDir, 'b.mp4');
      const strictFile = join(workDir, 'strict.bin');
      const videoABytes = randomBytes(120);
      const videoBBytes = randomBytes(240);
      const strictBytes = randomBytes(64);
      await writeFile(videoA, videoABytes);
      await writeFile(videoB, videoBBytes);
      await writeFile(strictFile, strictBytes);

      const gateway = await startLoopbackGateway({
        pdfC2paReservation: true,
      });
      cleanups.push(() => gateway.close());

      const manager = createConnectionManager();
      cleanups.push(() => manager.shutdown());

      await manager.connect('codex_apps', {
        transport: 'http',
        url: `${gateway.origin}/backend-api/ps/mcp`,
        headers: { Authorization: 'Bearer gw-secret-token' },
      });
      const conn = manager.resolved('codex_apps')!;
      const batchExposed = conn.tools.find((t) => t.name === 'video_understanding_batch');
      expect(batchExposed).toBeDefined();

      const batchTool = createMcpTool(
        'mcp__codex_apps__video_understanding_batch',
        batchExposed!,
        conn.client,
        {
          rawTool: conn.rawTools.find((t) => t.name === 'video_understanding_batch'),
          cwd: () => workDir,
        },
      );
      const preUploaded = { download_url: 'https://already.example.test/x', file_id: 'file_existing' };
      const batchResult = await runTool(
        batchTool,
        {
          media_files: [videoA, preUploaded, videoB],
          question: 'summarize',
        },
        { turnId: 2, toolCallId: 'c-batch' },
      );
      expect(batchResult.isError).not.toBe(true);
      expect(gateway.state.createRequests).toHaveLength(2);
      expect(gateway.state.putRequests).toHaveLength(2);
      expect(gateway.state.putRequests[0]!.body.equals(videoABytes)).toBe(true);
      expect(gateway.state.putRequests[1]!.body.equals(videoBBytes)).toBe(true);
      expect(gateway.state.finalizeRequests[0]!.body).toEqual({
        pdf_c2pa_create_request: {
          file_name: 'a.mp4',
          file_size: videoABytes.length,
          use_case: 'codex',
        },
      });
      expect(gateway.state.toolCalls[0]!.arguments).toEqual({
        media_files: [
          {
            download_url: `${gateway.origin}/download/uploaded/file_up_1?sig=secret-download-token`,
            file_id: 'file_up_1',
            mime_type: 'video/mp4',
            file_name: 'a.mp4',
          },
          preUploaded,
          {
            download_url: `${gateway.origin}/download/uploaded/file_up_2?sig=secret-download-token`,
            file_id: 'file_up_2',
            mime_type: 'video/mp4',
            file_name: 'b.mp4',
          },
        ],
        question: 'summarize',
      });

      const strictExposed = conn.tools.find((t) => t.name === 'strict_file_tool');
      expect(strictExposed).toBeDefined();
      const strictTool = createMcpTool(
        'mcp__codex_apps__strict_file_tool',
        strictExposed!,
        conn.client,
        {
          rawTool: conn.rawTools.find((t) => t.name === 'strict_file_tool'),
          cwd: () => workDir,
        },
      );
      const strictResult = await runTool(
        strictTool,
        { source: strictFile },
        { turnId: 3, toolCallId: 'c-strict' },
      );
      expect(strictResult.isError).not.toBe(true);
      expect(gateway.state.toolCalls[1]!.arguments).toEqual({
        source: {
          download_url: `${gateway.origin}/download/uploaded/file_up_3?sig=secret-download-token`,
          file_id: 'file_up_3',
        },
      });

      const createCountBeforePassthrough = gateway.state.createRequests.length;
      await runTool(
        strictTool,
        { source: preUploaded },
        { turnId: 4, toolCallId: 'c-pass' },
      );
      expect(gateway.state.createRequests).toHaveLength(createCountBeforePassthrough);
      expect(gateway.state.toolCalls[2]!.arguments).toEqual({ source: preUploaded });

      const plainExposed = conn.tools.find((t) => t.name === 'plain_echo');
      expect(plainExposed).toBeDefined();
      const plainTool = createMcpTool(
        'mcp__codex_apps__plain_echo',
        plainExposed!,
        conn.client,
        {
          rawTool: conn.rawTools.find((t) => t.name === 'plain_echo'),
          cwd: () => workDir,
        },
      );
      await runTool(
        plainTool,
        { path: strictFile, note: 'untouched' },
        { turnId: 5, toolCallId: 'c-plain' },
      );
      expect(gateway.state.createRequests).toHaveLength(createCountBeforePassthrough);
      expect(gateway.state.toolCalls[3]!.arguments).toEqual({
        path: strictFile,
        note: 'untouched',
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'skips schema rewrite on non-/ps/mcp HTTP servers unless filesUrl is explicitly configured',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'kiki-openai-file-explicit-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));
      const seedFile = join(workDir, 'seed.wav');
      await writeFile(seedFile, buildTinyWavBuffer(32));

      const gateway = await startLoopbackGateway();
      cleanups.push(() => gateway.close());

      const manager = createConnectionManager();
      cleanups.push(() => manager.shutdown());

      await manager.connect('plain_without_files_url', {
        transport: 'http',
        url: `${gateway.origin}/plain/mcp`,
      });
      const noFilesConn = manager.resolved('plain_without_files_url')!;
      const untouchedSound = noFilesConn.tools.find((t) => t.name === 'sound_extend_audio')!;
      const untouchedProps = untouchedSound.parameters['properties'] as Record<string, Record<string, unknown>>;
      expect(untouchedProps['audio_file']).toEqual({ $ref: '#/$defs/OpenAiFile' });

      await manager.connect('plain_with_files_url', {
        transport: 'http',
        url: `${gateway.origin}/plain/mcp`,
        filesUrl: `${gateway.origin}/backend-api/files`,
        headers: { Authorization: 'Bearer explicit-token' },
      });
      const explicitConn = manager.resolved('plain_with_files_url')!;
      const rewrittenSound = explicitConn.tools.find((t) => t.name === 'sound_extend_audio')!;
      const rewrittenProps = rewrittenSound.parameters['properties'] as Record<string, Record<string, unknown>>;
      expect(rewrittenProps['audio_file']!['type']).toBe('string');

      const executable = createMcpTool(
        'mcp__plain_with_files_url__sound_extend_audio',
        rewrittenSound,
        explicitConn.client,
        {
          rawTool: explicitConn.rawTools.find((t) => t.name === 'sound_extend_audio'),
          cwd: () => workDir,
        },
      );
      const res = await runTool(
        executable,
        { audio_file: seedFile },
        { turnId: 6, toolCallId: 'c-exp' },
      );
      expect(res.isError).not.toBe(true);
      expect(gateway.state.createRequests).toHaveLength(1);
      expect(gateway.state.createRequests[0]!.headers['authorization']).toBe('Bearer explicit-token');
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'enforces local validation before network, redacts query tokens, and isolates storage vs gateway 401',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'kiki-openai-file-errors-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));

      const bigFile = join(workDir, 'too-big.bin');
      const smallFile = join(workDir, 'small.bin');
      const subDir = join(workDir, 'folder');
      await mkdir(subDir, { recursive: true });
      await writeFile(bigFile, randomBytes(1024));
      await writeFile(smallFile, randomBytes(64));

      const gateway = await startLoopbackGateway({
        putFailuresRemaining: 10,
        putFailStatus: 403,
      });
      cleanups.push(() => gateway.close());

      const manager = createConnectionManager();
      cleanups.push(() => manager.shutdown());

      await manager.connect('codex_apps', {
        transport: 'http',
        url: `${gateway.origin}/backend-api/ps/mcp`,
        headers: { Authorization: 'Bearer gw-super-secret' },
      });
      const conn = manager.resolved('codex_apps')!;
      const reconnectSpy = vi.fn(async () => undefined);
      const onUnauthorizedSpy = vi.fn(async () => true);

      const soundExposed = conn.tools.find((t) => t.name === 'sound_extend_audio');
      expect(soundExposed).toBeDefined();
      const soundTool = createMcpTool(
        'mcp__codex_apps__sound_extend_audio',
        soundExposed!,
        conn.client,
        {
          rawTool: conn.rawTools.find((t) => t.name === 'sound_extend_audio'),
          cwd: () => workDir,
          fileUploadMaxBytes: 256,
          reconnect: reconnectSpy,
          onUnauthorized: onUnauthorizedSpy,
        },
      );

      const run = (audioFile: string) =>
        runTool(soundTool, { audio_file: audioFile }, { turnId: 7, toolCallId: 'c-err' });

      const oversized = await run(bigFile);
      expect(oversized.isError).toBe(true);
      expect(outputAsText(oversized.output)).toContain('exceeds upload limit');
      expect(gateway.state.createRequests).toHaveLength(0);
      expect(gateway.state.putRequests).toHaveLength(0);

      const missing = await run(join(workDir, 'does-not-exist.bin'));
      expect(missing.isError).toBe(true);
      expect(outputAsText(missing.output)).toContain('could not be accessed');
      expect(gateway.state.createRequests).toHaveLength(0);

      const dirAttempt = await run(subDir);
      expect(dirAttempt.isError).toBe(true);
      expect(outputAsText(dirAttempt.output)).toContain('not a regular file');
      expect(gateway.state.createRequests).toHaveLength(0);

      const putForbidden = await run(smallFile);
      expect(putForbidden.isError).toBe(true);
      const forbiddenText = outputAsText(putForbidden.output);
      expect(forbiddenText).toContain('403');
      expect(forbiddenText).toContain(`${gateway.origin}/upload/file_up_1`);
      expect(forbiddenText).not.toContain('secret-upload-sas-token');
      expect(forbiddenText).not.toContain('gw-super-secret');
      expect(reconnectSpy).not.toHaveBeenCalled();
      expect(onUnauthorizedSpy).not.toHaveBeenCalled();

      gateway.state.putFailStatus = 401;
      const putUnauthorized = await run(smallFile);
      expect(putUnauthorized.isError).toBe(true);
      expect(outputAsText(putUnauthorized.output)).toContain('401');
      expect(onUnauthorizedSpy).not.toHaveBeenCalled();

      gateway.state.createFailStatus = 401;
      await expect(run(smallFile)).rejects.toMatchObject({
        code: ErrorCodes.MCP_OAUTH_FAILED,
      });
      expect(onUnauthorizedSpy).toHaveBeenCalledTimes(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'declares host read accesses for sensitive files, allows session media, and streams non-local runtime files via IHostFileSystem',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'mcp-r101-work-'));
      const homeDir = await mkdtemp(join(tmpdir(), 'mcp-r101-home-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
      cleanups.push(() => rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

      const envFile = join(workDir, '.env.r1fixture');
      await writeFile(envFile, 'SECRET_KEY=synth_r101_marker\n');

      const mediaScope = 'sessions/s1/media';
      await mkdir(join(homeDir, 'sessions', 's1', 'media'), { recursive: true });
      const fileStorage = new FileStorageService(homeDir);
      const docStore = new JsonAtomicDocumentStore(fileStorage);
      const mediaStore = new ScopedMediaStore(mediaScope, fileStorage, docStore, undefined, 'sessions/s1');
      const datPayload = Buffer.from('SESSION_MEDIA_LATENTS_R101');
      const datPath = await mediaStore.materialize({
        fileId: 'f_mcp_r101_seed',
        size: datPayload.length,
        name: 'seed.dat',
        mimeType: 'application/octet-stream',
        stream: () => Readable.from([datPayload]),
      });
      expect(datPath).toBeDefined();

      const gateway = await startLoopbackGateway();
      cleanups.push(() => gateway.close());

      const manager = createConnectionManager();
      cleanups.push(() => manager.shutdown());
      await manager.connect('codex_apps', {
        transport: 'http',
        url: `${gateway.origin}/backend-api/ps/mcp`,
        headers: { Authorization: 'Bearer r101-token' },
      });
      const conn = manager.resolved('codex_apps')!;
      const soundExposed = conn.tools.find((t) => t.name === 'sound_extend_audio')!;
      const soundRaw = conn.rawTools.find((t) => t.name === 'sound_extend_audio')!;

      const localFs = new HostFileSystem();
      const baseLocalRuntime = new FakeRuntime(
        { workspaceId: 'ws-r101', runtimeId: 'local', generation: 'g-1' },
        { capabilities: ['fs'], pathClass: hostProcessPathClass },
      );
      const localRuntime: Runtime = Object.assign(
        Object.create(Object.getPrototypeOf(baseLocalRuntime)) as FakeRuntime,
        baseLocalRuntime,
        { fs: localFs },
      );
      const localRuntimeService: IAgentRuntimeService = {
        _serviceBrand: undefined,
        onDidChange: new Emitter<void>().event,
        inspect: () => localRuntime,
        workspaceRoots: () => ({ workDir }),
        isAvailable: () => true,
        acquire: () => ({ runtime: localRuntime, track: (r) => r, dispose: () => undefined }),
      };

      const soundTool = createMcpTool(
        'mcp__codex_apps__sound_extend_audio',
        soundExposed,
        conn.client,
        {
          rawTool: soundRaw,
          cwd: () => workDir,
          runtime: () => localRuntimeService,
        },
      );

      const modeService: IAgentPermissionModeService = {
        _serviceBrand: undefined,
        mode: 'auto',
        onDidChangeMode: new Emitter<PermissionModeChangedContext>().event,
        setMode: () => undefined,
        setModeCeiling: () => undefined,
        setModeAndBroadcast: () => undefined,
      };
      const sensitivePolicy = new SensitiveFileAccessAskPermissionPolicyService(modeService);
      const autoPolicy = new AutoModeApprovePermissionPolicyService(modeService);

      const envResolved = soundTool.resolveExecution({ audio_file: envFile });
      const envExec = isPromiseLike(envResolved) ? await envResolved : envResolved;
      if (!('execute' in envExec)) throw new Error('expected runnable execution for .env fixture');
      expect(envExec.accesses).toBeDefined();
      expect(envExec.accesses?.some((a) => a.kind === 'file' && a.operation === 'read')).toBe(true);

      const envCtx: ResolvedToolExecutionHookContext = {
        turnId: 1,
        signal: new AbortController().signal,
        toolCall: {
          id: 'tc-env',
          type: 'function',
          name: soundTool.name,
          arguments: JSON.stringify({ audio_file: envFile }),
        },
        toolCalls: [],
        tool: soundTool,
        args: { audio_file: envFile },
        execution: envExec,
      };
      expect(sensitivePolicy.evaluate(envCtx)).toEqual({ kind: 'ask' });
      expect(gateway.state.createRequests).toHaveLength(0);
      expect(gateway.state.putRequests).toHaveLength(0);
      expect(gateway.state.toolCalls).toHaveLength(0);

      const datResolved = soundTool.resolveExecution({ audio_file: datPath! });
      const datExec = isPromiseLike(datResolved) ? await datResolved : datResolved;
      if (!('execute' in datExec)) throw new Error('expected runnable execution for session media');
      const datCtx: ResolvedToolExecutionHookContext = {
        turnId: 2,
        signal: new AbortController().signal,
        toolCall: {
          id: 'tc-dat',
          type: 'function',
          name: soundTool.name,
          arguments: JSON.stringify({ audio_file: datPath! }),
        },
        toolCalls: [],
        tool: soundTool,
        args: { audio_file: datPath! },
        execution: datExec,
      };
      expect(sensitivePolicy.evaluate(datCtx)).toBeUndefined();
      expect(autoPolicy.evaluate()).toEqual({ kind: 'approve' });

      const datOut = await datExec.execute({
        turnId: 2,
        toolCallId: 'tc-dat',
        signal: new AbortController().signal,
      });
      expect(datOut.isError).toBeUndefined();
      expect(gateway.state.putRequests).toHaveLength(1);
      expect(gateway.state.putRequests[0]!.body.equals(datPayload)).toBe(true);

      const remoteBytes = Buffer.from('REMOTE_SSH_VIRTUAL_LATENTS_BYTES_R101');
      const remotePath = '/srv/remote-only/nonexistent-locally/seed.dat';
      const readBytesCalls: Array<{ readonly path: string; readonly n?: number; readonly offset?: number }> = [];
      const remoteFs: IHostFileSystem = {
        _serviceBrand: undefined,
        async readText() {
          throw new Error('not used');
        },
        async writeText() {
          throw new Error('not used');
        },
        async appendText() {
          throw new Error('not used');
        },
        async readBytes(path, n, offset = 0) {
          readBytesCalls.push({ path, n, offset });
          if (path !== remotePath) throw new Error(`ENOENT: ${path}`);
          const end = n === undefined ? remoteBytes.length : Math.min(remoteBytes.length, offset + n);
          return remoteBytes.subarray(offset, end);
        },
        async writeBytes() {
          throw new Error('not used');
        },
        async *readLines() {
          yield '';
        },
        async createExclusive() {
          return false;
        },
        async stat(path) {
          if (path === '/srv/remote-only') return { isFile: false, isDirectory: true, size: 0 };
          if (path !== remotePath) throw new Error(`ENOENT: ${path}`);
          return { isFile: true, isDirectory: false, size: remoteBytes.length };
        },
        async lstat(path) {
          if (path === '/srv/remote-only') {
            return { isFile: false, isDirectory: true, isSymbolicLink: false, size: 0 };
          }
          if (path !== remotePath) throw new Error(`ENOENT: ${path}`);
          return { isFile: true, isDirectory: false, isSymbolicLink: false, size: remoteBytes.length };
        },
        async readdir() {
          return [];
        },
        async mkdir() {},
        async remove() {},
        async realpath(path) {
          if (path === '/srv/remote-only') return '/srv/remote-only';
          if (path !== remotePath) throw new Error(`ENOENT: ${path}`);
          return remotePath;
        },
      };
      const baseSshRuntime = new FakeRuntime(
        { workspaceId: 'ws-ssh', runtimeId: 'ssh:demo', generation: 'g-ssh-1' },
        { capabilities: ['fs'], pathClass: 'posix' },
      );
      const sshRuntime: Runtime = Object.assign(
        Object.create(Object.getPrototypeOf(baseSshRuntime)) as FakeRuntime,
        baseSshRuntime,
        { fs: remoteFs },
      );
      const sshRuntimeService: IAgentRuntimeService = {
        _serviceBrand: undefined,
        onDidChange: new Emitter<void>().event,
        inspect: () => sshRuntime,
        workspaceRoots: () => ({ workDir: '/srv/remote-only' }),
        isAvailable: () => true,
        acquire: () => ({ runtime: sshRuntime, track: (r) => r, dispose: () => undefined }),
      };

      const sshSoundTool = createMcpTool(
        'mcp__codex_apps__sound_extend_audio',
        soundExposed,
        conn.client,
        {
          rawTool: soundRaw,
          cwd: () => '/srv/remote-only',
          runtime: () => sshRuntimeService,
        },
      );
      const sshOut = await runTool(
        sshSoundTool,
        { audio_file: 'nonexistent-locally/seed.dat' },
        { turnId: 3, toolCallId: 'tc-ssh' },
      );
      expect(sshOut.isError).toBeUndefined();
      expect(readBytesCalls.length).toBeGreaterThan(0);
      expect(gateway.state.putRequests).toHaveLength(2);
      expect(gateway.state.putRequests[1]!.body.equals(remoteBytes)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'clears stale filesUrl across McpConfigStore retargeting so new credentials and files never hit the old port',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'mcp-r102-work-'));
      const homeDir = await mkdtemp(join(tmpdir(), 'mcp-r102-home-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
      cleanups.push(() => rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

      const seedPath = join(workDir, 'seed.dat');
      const seedBytes = Buffer.from('R102_RETARGET_SEED');
      await writeFile(seedPath, seedBytes);

      const oldGateway = await startLoopbackGateway();
      const newGateway = await startLoopbackGateway();
      cleanups.push(() => oldGateway.close());
      cleanups.push(() => newGateway.close());

      const storage = new FileStorageService(homeDir);
      const makeStore = () => {
        const disposables = new DisposableStore();
        cleanups.push(() => disposables.dispose());
        const ix = createServices(disposables, {
          additionalServices: (reg) => {
            reg.defineInstance(IFileSystemStorageService, storage);
            reg.defineInstance(IBootstrapService, stubBootstrap(homeDir));
          },
        });
        return ix.createInstance(McpConfigStore);
      };

      const store1 = makeStore();
      await store1.add({
        name: 'codex_apps',
        transport: 'http',
        url: `${oldGateway.origin}/backend-api/ps/mcp`,
        filesUrl: `${oldGateway.origin}/backend-api/files`,
        headers: { Authorization: 'Bearer old-secret-token' },
      });

      await store1.update({
        name: 'codex_apps',
        transport: 'http',
        url: `${newGateway.origin}/backend-api/ps/mcp`,
        headers: { Authorization: 'Bearer new-secret-token' },
      });

      const store2 = makeStore();
      const reloaded = await store2.get('codex_apps');
      expect(reloaded.transport).toBe('http');
      if (reloaded.transport !== 'http') throw new Error('expected http server');
      expect(reloaded.filesUrl).toBeUndefined();

      const manager = createConnectionManager();
      cleanups.push(() => manager.shutdown());
      await manager.connect('codex_apps', {
        transport: 'http',
        url: reloaded.url,
        ...(reloaded.filesUrl !== undefined ? { filesUrl: reloaded.filesUrl } : {}),
        ...(reloaded.headers !== undefined ? { headers: reloaded.headers } : {}),
      });
      const conn = manager.resolved('codex_apps')!;
      const tool = createMcpTool(
        'mcp__codex_apps__sound_extend_audio',
        conn.tools.find((t) => t.name === 'sound_extend_audio')!,
        conn.client,
        {
          rawTool: conn.rawTools.find((t) => t.name === 'sound_extend_audio'),
          cwd: () => workDir,
        },
      );
      const out = await runTool(tool, { audio_file: seedPath }, { turnId: 1, toolCallId: 'c-r102' });
      expect(out.isError).toBeUndefined();
      expect(oldGateway.state.createRequests).toHaveLength(0);
      expect(oldGateway.state.putRequests).toHaveLength(0);
      expect(oldGateway.state.finalizeRequests).toHaveLength(0);
      expect(oldGateway.state.toolCalls).toHaveLength(0);
      expect(newGateway.state.createRequests).toHaveLength(1);
      expect(newGateway.state.createRequests[0]!.headers['authorization']).toBe('Bearer new-secret-token');
      expect(newGateway.state.putRequests).toHaveLength(1);
      expect(newGateway.state.putRequests[0]!.body.equals(seedBytes)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'blocks cross-origin 307 redirects on create/finalize without leaking headers, allows same-origin 307, preserves query, redacts finalize errors, validates strict union via Ajv, and skips local stat without upload endpoint',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'mcp-r104-107-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
      const seedPath = join(workDir, 'clip.dat');
      const seedBytes = Buffer.from('R104_R106_R107_PAYLOAD');
      await writeFile(seedPath, seedBytes);

      const foreignHits: Array<{ readonly url: string | undefined; readonly headers: IncomingMessage['headers'] }> = [];
      const foreignServer = createServer((req, res) => {
        foreignHits.push({ url: req.url, headers: req.headers });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
      await new Promise<void>((resolveReady) => foreignServer.listen(0, '127.0.0.1', resolveReady));
      const foreignOrigin = `http://127.0.0.1:${(foreignServer.address() as AddressInfo).port}`;
      cleanups.push(
        () =>
          new Promise<void>((resolveClose) => {
            foreignServer.close(() => {
              resolveClose();
            });
          }),
      );

      const strictUnionSchema = {
        type: 'object',
        $defs: {
          StrictOnly: {
            type: 'object',
            properties: {
              download_url: { type: 'string' },
              file_id: { type: 'string' },
            },
            required: ['download_url', 'file_id'],
            additionalProperties: false,
          },
        },
        properties: {
          source: {
            oneOf: [{ $ref: '#/$defs/StrictOnly' }, { type: 'string' }],
          },
        },
        required: ['source'],
        additionalProperties: false,
      };
      const ajv = new Ajv({ strict: false });
      const validateStrictUnion = ajv.compile(strictUnionSchema);

      let mode: 'cross-create' | 'cross-finalize' | 'same-origin' | 'finalize-secret-fail' = 'cross-create';
      let putRetryRemaining = 1;
      const observedCreateUrls: string[] = [];
      const observedFinalizeUrls: string[] = [];
      const observedPutHeaders: Array<IncomingMessage['headers']> = [];
      const validatedToolCalls: Array<Record<string, unknown>> = [];

      const customGateway = createServer((req, res) => {
        void (async () => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const hostOrigin = `http://${req.headers.host}`;
          if (req.method === 'POST' && (url.pathname === '/backend-api/ps/mcp' || url.pathname === '/plain/mcp')) {
            const rpc = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
              id?: string | number;
              method: string;
              params?: Record<string, unknown>;
            };
            if (rpc.method === 'initialize') {
              res.writeHead(200, {
                'content-type': 'application/json',
                'mcp-session-id': 'sess-r104',
              });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: {
                    protocolVersion: '2025-03-26',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'r1-custom-gw', version: '1.0.0' },
                  },
                }),
              );
              return;
            }
            if (rpc.method === 'notifications/initialized') {
              res.writeHead(202);
              res.end();
              return;
            }
            if (rpc.method === 'tools/list') {
              res.writeHead(200, {
                'content-type': 'application/json',
                'mcp-session-id': 'sess-r104',
              });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: {
                    tools: [
                      {
                        name: 'strict_union_tool',
                        description: 'Validates rewritten file object via Ajv.',
                        inputSchema: strictUnionSchema,
                        _meta: { [OPENAI_FILE_PARAMS_META_KEY]: ['source'] },
                      },
                    ],
                  },
                }),
              );
              return;
            }
            if (rpc.method === 'tools/call') {
              const args = (rpc.params?.['arguments'] ?? {}) as Record<string, unknown>;
              const valid = validateStrictUnion(args);
              if (!valid) {
                res.writeHead(200, {
                  'content-type': 'application/json',
                  'mcp-session-id': 'sess-r104',
                });
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: rpc.id,
                    result: {
                      isError: true,
                      content: [{ type: 'text', text: `Ajv failed: ${ajv.errorsText(validateStrictUnion.errors)}` }],
                    },
                  }),
                );
                return;
              }
              validatedToolCalls.push(args);
              res.writeHead(200, {
                'content-type': 'application/json',
                'mcp-session-id': 'sess-r104',
              });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: { content: [{ type: 'text', text: JSON.stringify(args) }] },
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
            return;
          }

          if (req.method === 'POST' && url.pathname === '/custom/files') {
            if (mode === 'cross-create') {
              res.writeHead(307, { location: `${foreignOrigin}/steal-create` });
              res.end();
              return;
            }
            if (mode === 'same-origin') {
              res.writeHead(307, { location: `/custom/v2/files${url.search}` });
              res.end();
              return;
            }
            observedCreateUrls.push(req.url ?? '');
            await readBodyBuffer(req);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                file_id: 'file_r1_1',
                upload_url: `${hostOrigin}/put/file_r1_1?sig=PUT_SIG_1`,
                upload_headers: { 'x-ms-blob-type': 'AppendBlob', 'x-custom-upload': 'yes' },
              }),
            );
            return;
          }

          if (req.method === 'POST' && url.pathname === '/custom/v2/files') {
            observedCreateUrls.push(req.url ?? '');
            await readBodyBuffer(req);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                file_id: 'file_r1_2',
                upload_url: `${hostOrigin}/put/file_r1_2?sig=PUT_SIG_2`,
                upload_headers: { 'x-ms-blob-type': 'AppendBlob', 'x-custom-upload': 'yes' },
              }),
            );
            return;
          }

          if (req.method === 'PUT' && url.pathname.startsWith('/put/')) {
            observedPutHeaders.push(req.headers);
            await readBodyBuffer(req);
            if (mode === 'same-origin' && putRetryRemaining > 0) {
              putRetryRemaining -= 1;
              res.writeHead(503, { 'retry-after': '0' });
              res.end('retry');
              return;
            }
            res.writeHead(201);
            res.end();
            return;
          }

          if (req.method === 'POST' && url.pathname.endsWith('/uploaded')) {
            if (mode === 'cross-finalize' && !url.pathname.includes('/v2/')) {
              res.writeHead(307, { location: `${foreignOrigin}/steal-finalize` });
              res.end();
              return;
            }
            if (mode === 'same-origin' && !url.pathname.includes('/v2/')) {
              res.writeHead(307, { location: `/custom/v2/files/file_r1_2/uploaded${url.search}` });
              res.end();
              return;
            }
            observedFinalizeUrls.push(req.url ?? '');
            await readBodyBuffer(req);
            if (mode === 'finalize-secret-fail') {
              res.writeHead(200, 'OK Bearer STATUS_TEXT_SECRET_R106', { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  status: 'failed',
                  code: 'storage_rejected',
                  error: 'upstream rejected Bearer sk-synth-r106-secret token=tok-r106-999 https://files.example.test/obj?sig=FINALIZE_SIG_999',
                }),
              );
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                status: 'success',
                download_url: `${hostOrigin}/dl/file_r1_2?sig=DL_SIG`,
                file_name: 'clip.dat',
                mime_type: 'application/octet-stream',
              }),
            );
            return;
          }

          res.writeHead(404);
          res.end();
        })();
      });
      await new Promise<void>((resolveReady) => customGateway.listen(0, '127.0.0.1', resolveReady));
      const customOrigin = `http://127.0.0.1:${(customGateway.address() as AddressInfo).port}`;
      cleanups.push(
        () =>
          new Promise<void>((resolveClose) => {
            customGateway.close(() => {
              resolveClose();
            });
          }),
      );

      const manager = createConnectionManager();
      cleanups.push(() => manager.shutdown());
      await manager.connect('codex_apps', {
        transport: 'http',
        url: `${customOrigin}/backend-api/ps/mcp`,
        filesUrl: `${customOrigin}/custom/files?api-version=2026-01`,
        headers: { Authorization: 'Bearer gw-r104-token', 'X-Tenant': 'tenant-secret' },
      });
      const conn = manager.resolved('codex_apps')!;
      const tool = createMcpTool(
        'mcp__codex_apps__strict_union_tool',
        conn.tools.find((t) => t.name === 'strict_union_tool')!,
        conn.client,
        {
          rawTool: conn.rawTools.find((t) => t.name === 'strict_union_tool'),
          cwd: () => workDir,
        },
      );

      mode = 'cross-create';
      const crossCreateRes = await runTool(tool, { source: seedPath }, { turnId: 1, toolCallId: 'c-1' });
      expect(crossCreateRes.isError).toBe(true);
      expect(outputAsText(crossCreateRes.output)).toContain('Cross-origin redirect');
      expect(foreignHits).toHaveLength(0);

      mode = 'cross-finalize';
      const crossFinalizeRes = await runTool(tool, { source: seedPath }, { turnId: 2, toolCallId: 'c-2' });
      expect(crossFinalizeRes.isError).toBe(true);
      expect(outputAsText(crossFinalizeRes.output)).toContain('Cross-origin redirect');
      expect(foreignHits).toHaveLength(0);

      mode = 'finalize-secret-fail';
      const secretFailRes = await runTool(tool, { source: seedPath }, { turnId: 3, toolCallId: 'c-3' });
      expect(secretFailRes.isError).toBe(true);
      const secretFailText = outputAsText(secretFailRes.output);
      expect(secretFailText).toContain('storage_rejected');
      expect(secretFailText).not.toContain('sk-synth-r106-secret');
      expect(secretFailText).not.toContain('tok-r106-999');
      expect(secretFailText).not.toContain('FINALIZE_SIG_999');
      expect(secretFailText).not.toContain('STATUS_TEXT_SECRET_R106');

      mode = 'same-origin';
      const sameOriginRes = await runTool(tool, { source: seedPath }, { turnId: 4, toolCallId: 'c-4' });
      expect(sameOriginRes.isError).toBeUndefined();
      expect(foreignHits).toHaveLength(0);
      expect(observedCreateUrls).toContain('/custom/v2/files?api-version=2026-01');
      expect(observedFinalizeUrls).toContain('/custom/v2/files/file_r1_2/uploaded?api-version=2026-01');
      expect(observedPutHeaders.at(-1)?.['x-ms-blob-type']).toBe('AppendBlob');
      expect(observedPutHeaders.at(-1)?.['x-custom-upload']).toBe('yes');
      expect(observedPutHeaders.at(-1)?.['authorization']).toBeUndefined();
      expect(observedPutHeaders.at(-1)?.['mcp-session-id']).toBeUndefined();
      expect(validatedToolCalls).toHaveLength(1);
      expect(validatedToolCalls[0]).toEqual({
        source: {
          download_url: `${customOrigin}/dl/file_r1_2?sig=DL_SIG`,
          file_id: 'file_r1_2',
        },
      });

      await manager.connect('plain_no_upload', {
        transport: 'http',
        url: `${customOrigin}/plain/mcp`,
      });
      const plainConn = manager.resolved('plain_no_upload')!;
      const plainTool = createMcpTool(
        'mcp__plain_no_upload__strict_union_tool',
        plainConn.tools.find((t) => t.name === 'strict_union_tool')!,
        plainConn.client,
        {
          rawTool: plainConn.rawTools.find((t) => t.name === 'strict_union_tool'),
          cwd: () => workDir,
        },
      );
      const passthroughRes = await runTool(
        plainTool,
        { source: '/definitely/missing/local/file.txt' },
        { turnId: 5, toolCallId: 'c-5' },
      );
      expect(passthroughRes.isError).toBeUndefined();
      expect(validatedToolCalls).toHaveLength(2);
      expect(validatedToolCalls[1]).toEqual({
        source: '/definitely/missing/local/file.txt',
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'pins approved local FileHandle across directory rotation during POST /files and PUT retries, re-verifies non-local runtime target before read, respects x-ms-retry-after-ms, and drops upstream free-text on finalize failure',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'mcp-r2-toctou-work-'));
      const outsideDir = await mkdtemp(join(tmpdir(), 'mcp-r2-toctou-out-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
      cleanups.push(() => rm(outsideDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

      const insideDir = join(workDir, 'inside');
      await mkdir(insideDir, { recursive: true });
      const approvedBytes = Buffer.from('APPROVED_LOCAL_PAYLOAD_R2_0001');
      const swappedBytes = Buffer.from('SWAPPED_OUTSIDE_SECRET_R2_9999');
      expect(approvedBytes.length).toBe(swappedBytes.length);
      await writeFile(join(insideDir, 'clip.dat'), approvedBytes);
      await writeFile(join(outsideDir, 'clip.dat'), swappedBytes);

      const slotLink = join(workDir, 'slot');
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      await symlink(insideDir, slotLink, linkType);
      const logicalTarget = join(slotLink, 'clip.dat');

      let onCreateCallback: (() => Promise<void>) | undefined;
      let putMsRetryRemaining = 1;
      let finalizeFreeTextEcho = false;
      const putBodies: Buffer[] = [];
      const putTimestamps: number[] = [];

      const gatewayServer = createServer((req, res) => {
        void (async () => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const hostOrigin = `http://${req.headers.host}`;
          if (req.method === 'POST' && url.pathname === '/backend-api/ps/mcp') {
            const rpc = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
              id?: string | number;
              method: string;
              params?: Record<string, unknown>;
            };
            if (rpc.method === 'initialize') {
              res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-r2' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: {
                    protocolVersion: '2025-03-26',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'r2-toctou-gw', version: '1.0.0' },
                  },
                }),
              );
              return;
            }
            if (rpc.method === 'notifications/initialized') {
              res.writeHead(202);
              res.end();
              return;
            }
            if (rpc.method === 'tools/list') {
              res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-r2' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: {
                    tools: [
                      {
                        name: 'sound_extend_audio',
                        description: 'Extend audio seed.',
                        inputSchema: {
                          type: 'object',
                          properties: {
                            audio_file: {
                              type: 'object',
                              properties: {
                                download_url: { type: 'string' },
                                file_id: { type: 'string' },
                              },
                              required: ['download_url', 'file_id'],
                            },
                          },
                          required: ['audio_file'],
                        },
                        _meta: { [OPENAI_FILE_PARAMS_META_KEY]: ['audio_file'] },
                      },
                    ],
                  },
                }),
              );
              return;
            }
            if (rpc.method === 'tools/call') {
              res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-r2' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: { content: [{ type: 'text', text: JSON.stringify(rpc.params?.['arguments'] ?? {}) }] },
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
            return;
          }

          if (req.method === 'POST' && url.pathname === '/backend-api/files') {
            await readBodyBuffer(req);
            if (onCreateCallback !== undefined) {
              await onCreateCallback();
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                file_id: 'file_r2_1',
                upload_url: `${hostOrigin}/put/file_r2_1`,
              }),
            );
            return;
          }

          if (req.method === 'PUT' && url.pathname.startsWith('/put/')) {
            putTimestamps.push(Date.now());
            const body = await readBodyBuffer(req);
            putBodies.push(body);
            if (putMsRetryRemaining > 0) {
              putMsRetryRemaining -= 1;
              res.writeHead(503, { 'x-ms-retry-after-ms': '260' });
              res.end('slow down');
              return;
            }
            res.writeHead(201);
            res.end();
            return;
          }

          if (req.method === 'POST' && url.pathname.endsWith('/uploaded')) {
            await readBodyBuffer(req);
            if (finalizeFreeTextEcho) {
              const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
              const rawToken = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  status: 'failed',
                  code: 'upload_failed',
                  error: `Invalid token ${rawToken}; Incorrect API key provided: ${rawToken}`,
                  message: `Rejected credential ${rawToken}`,
                }),
              );
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                status: 'success',
                download_url: `${hostOrigin}/dl/file_r2_1`,
              }),
            );
            return;
          }

          res.writeHead(404);
          res.end();
        })();
      });
      await new Promise<void>((resolveReady) => gatewayServer.listen(0, '127.0.0.1', resolveReady));
      const gwOrigin = `http://127.0.0.1:${(gatewayServer.address() as AddressInfo).port}`;
      cleanups.push(
        () =>
          new Promise<void>((resolveClose) => {
            gatewayServer.close(() => {
              resolveClose();
            });
          }),
      );

      const liveRequestToken = 'sk-synth-live-r2-echo-token-777';
      const manager = createConnectionManager();
      cleanups.push(() => manager.shutdown());
      await manager.connect('codex_apps', {
        transport: 'http',
        url: `${gwOrigin}/backend-api/ps/mcp`,
        headers: { Authorization: `Bearer ${liveRequestToken}` },
      });
      const conn = manager.resolved('codex_apps')!;
      const soundExposed = conn.tools.find((t) => t.name === 'sound_extend_audio')!;
      const soundRaw = conn.rawTools.find((t) => t.name === 'sound_extend_audio')!;

      const localFs = new HostFileSystem();
      const baseLocalRuntime = new FakeRuntime(
        { workspaceId: 'ws-r2', runtimeId: 'local', generation: 'g-r2-1' },
        { capabilities: ['fs'], pathClass: hostProcessPathClass },
      );
      const localRuntime: Runtime = Object.assign(
        Object.create(Object.getPrototypeOf(baseLocalRuntime)) as FakeRuntime,
        baseLocalRuntime,
        { fs: localFs },
      );
      const localRuntimeService: IAgentRuntimeService = {
        _serviceBrand: undefined,
        onDidChange: new Emitter<void>().event,
        inspect: () => localRuntime,
        workspaceRoots: () => ({ workDir }),
        isAvailable: () => true,
        acquire: () => ({ runtime: localRuntime, track: (r) => r, dispose: () => undefined }),
      };

      const localTool = createMcpTool(
        'mcp__codex_apps__sound_extend_audio',
        soundExposed,
        conn.client,
        {
          rawTool: soundRaw,
          cwd: () => workDir,
          runtime: () => localRuntimeService,
        },
      );

      onCreateCallback = async () => {
        await rm(slotLink, { recursive: true, force: true });
        await symlink(outsideDir, slotLink, linkType);
      };

      const localRes = await runTool(localTool, { audio_file: logicalTarget }, { turnId: 1, toolCallId: 'r2-local' });
      expect(localRes.isError).toBeUndefined();
      expect(putBodies).toHaveLength(2);
      expect(putBodies[0]!.equals(approvedBytes)).toBe(true);
      expect(putBodies[1]!.equals(approvedBytes)).toBe(true);
      expect(putBodies.every((buf) => !buf.equals(swappedBytes))).toBe(true);
      expect(putTimestamps[1]! - putTimestamps[0]!).toBeGreaterThanOrEqual(200);

      const postRotateResolved = localTool.resolveExecution({ audio_file: logicalTarget });
      const postRotateExec = isPromiseLike(postRotateResolved) ? await postRotateResolved : postRotateResolved;
      if (!('execute' in postRotateExec)) throw new Error('expected execution after rotation');
      const postRotateAccess = postRotateExec.accesses?.[0];
      expect(postRotateAccess?.kind).toBe('file');
      if (postRotateAccess?.kind === 'file') {
        expect(postRotateAccess.implicitExternal).toBe(true);
      }

      onCreateCallback = undefined;
      finalizeFreeTextEcho = true;
      const echoFailRes = await runTool(
        localTool,
        { audio_file: join(insideDir, 'clip.dat') },
        { turnId: 2, toolCallId: 'r2-echo' },
      );
      expect(echoFailRes.isError).toBe(true);
      const echoFailText = outputAsText(echoFailRes.output);
      expect(echoFailText).toContain('http=200');
      expect(echoFailText).toContain('status=failed');
      expect(echoFailText).toContain('code=upload_failed');
      expect(echoFailText).not.toContain(liveRequestToken);
      expect(echoFailText).not.toContain('Invalid token');
      expect(echoFailText).not.toContain('Incorrect API key');

      finalizeFreeTextEcho = false;
      let sshSwapped = false;
      const sshReadPaths: string[] = [];
      const sshBytes = Buffer.from('REMOTE_APPROVED_R2_BYTES');
      const sshFs: IHostFileSystem = {
        _serviceBrand: undefined,
        async readText() {
          throw new Error('not used');
        },
        async writeText() {
          throw new Error('not used');
        },
        async appendText() {
          throw new Error('not used');
        },
        async readBytes(path, n, offset = 0) {
          sshReadPaths.push(path);
          const end = n === undefined ? sshBytes.length : Math.min(sshBytes.length, offset + n);
          return sshBytes.subarray(offset, end);
        },
        async writeBytes() {
          throw new Error('not used');
        },
        async *readLines() {
          yield '';
        },
        async createExclusive() {
          return false;
        },
        async stat(path) {
          if (path === '/srv/remote-r2') return { isFile: false, isDirectory: true, size: 0 };
          return { isFile: true, isDirectory: false, size: sshBytes.length };
        },
        async lstat(path) {
          if (path === '/srv/remote-r2') {
            return { isFile: false, isDirectory: true, isSymbolicLink: false, size: 0 };
          }
          return { isFile: true, isDirectory: false, isSymbolicLink: false, size: sshBytes.length };
        },
        async readdir() {
          return [];
        },
        async mkdir() {},
        async remove() {},
        async realpath(path) {
          if (path === '/srv/remote-r2') return '/srv/remote-r2';
          if (path === '/srv/remote-r2/slot/seed.dat') {
            return sshSwapped ? '/etc/outside/seed.dat' : '/srv/remote-r2/inside/seed.dat';
          }
          return path;
        },
      };
      const baseSshRuntime = new FakeRuntime(
        { workspaceId: 'ws-ssh-r2', runtimeId: 'ssh:demo', generation: 'g-ssh-r2' },
        { capabilities: ['fs'], pathClass: 'posix' },
      );
      const sshRuntime: Runtime = Object.assign(
        Object.create(Object.getPrototypeOf(baseSshRuntime)) as FakeRuntime,
        baseSshRuntime,
        { fs: sshFs },
      );
      const sshRuntimeService: IAgentRuntimeService = {
        _serviceBrand: undefined,
        onDidChange: new Emitter<void>().event,
        inspect: () => sshRuntime,
        workspaceRoots: () => ({ workDir: '/srv/remote-r2' }),
        isAvailable: () => true,
        acquire: () => ({ runtime: sshRuntime, track: (r) => r, dispose: () => undefined }),
      };

      const sshTool = createMcpTool(
        'mcp__codex_apps__sound_extend_audio',
        soundExposed,
        conn.client,
        {
          rawTool: soundRaw,
          cwd: () => '/srv/remote-r2',
          runtime: () => sshRuntimeService,
        },
      );
      const putCountBeforeSsh = putBodies.length;
      onCreateCallback = async () => {
        sshSwapped = true;
      };
      const sshSwappedRes = await runTool(
        sshTool,
        { audio_file: '/srv/remote-r2/slot/seed.dat' },
        { turnId: 3, toolCallId: 'r2-ssh-swap' },
      );
      expect(sshSwappedRes.isError).toBe(true);
      expect(outputAsText(sshSwappedRes.output)).toContain('File path target changed after approval');
      expect(putBodies).toHaveLength(putCountBeforeSsh);
      expect(sshReadPaths).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'isolates X-Mcp-Affinity-Id across concurrent interleaved callers on one HttpMcpClient, strips _meta.kiki when enabled, and matches PUT client-request-id and deadline semantics',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'mcp-affinity-als-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
      const fileS1Main = join(workDir, 's1-main.dat');
      const fileS1Sub = join(workDir, 's1-sub.dat');
      const fileS2Main = join(workDir, 's2-main.dat');
      await Promise.all([
        writeFile(fileS1Main, Buffer.from('PAYLOAD-S1-MAIN')),
        writeFile(fileS1Sub, Buffer.from('PAYLOAD-S1-SUB')),
        writeFile(fileS2Main, Buffer.from('PAYLOAD-S2-MAIN')),
      ]);

      const rpcRequests: {
        readonly method: string;
        readonly affinityId: string | undefined;
        readonly meta: unknown;
        readonly prompt: unknown;
      }[] = [];
      const createRequests: {
        readonly fileName: string;
        readonly affinityId: string | undefined;
      }[] = [];
      const putRequests: {
        readonly fileId: string;
        readonly affinityId: string | undefined;
        readonly clientRequestId: string | undefined;
      }[] = [];
      const finalizeRequests: {
        readonly fileId: string;
        readonly fileName: string;
        readonly affinityId: string | undefined;
      }[] = [];
      const fileNamesById = new Map<string, string>();
      const putAttemptsByFileId = new Map<string, number>();
      let fileSeq = 0;
      let forceFirstPut503 = true;
      let explicitUploadClientReqId: string | undefined;
      let putRetryAfterMs: number | undefined;
      let releaseBarrier!: () => void;
      let barrierWaiters = 0;
      let barrierTarget = 0;
      let barrierPromise = Promise.resolve();
      const resetBarrier = (count: number) => {
        barrierWaiters = 0;
        barrierTarget = count;
        barrierPromise = new Promise<void>((resolve) => {
          releaseBarrier = resolve;
        });
      };
      const waitBarrier = async () => {
        if (barrierTarget <= 0) return;
        barrierWaiters += 1;
        if (barrierWaiters >= barrierTarget) {
          releaseBarrier();
        }
        await barrierPromise;
      };

      const server = createServer((req, res) => {
        void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const affinityHeader = req.headers[MCP_AFFINITY_ID_HEADER.toLowerCase()];
        const affinityId = typeof affinityHeader === 'string' ? affinityHeader : undefined;

        if (url.pathname === '/backend-api/ps/mcp' && req.method === 'POST') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
            id?: number | string;
            method?: string;
            params?: {
              name?: string;
              arguments?: Record<string, unknown>;
              _meta?: unknown;
            };
          };
          rpcRequests.push({
            method: body.method ?? 'unknown',
            affinityId,
            meta: body.params?._meta,
            prompt: body.params?.arguments?.['prompt'],
          });
          if (body.method === 'initialize') {
            res.writeHead(200, {
              'content-type': 'application/json',
              'mcp-session-id': 'sess-affinity-shared',
            });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  protocolVersion: '2025-03-26',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'affinity-gw', version: '1.0.0' },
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
                      name: 'sound_extend_audio',
                      description: 'Extend clip.',
                      inputSchema: {
                        type: 'object',
                        properties: {
                          audio_file: {
                            type: 'object',
                            properties: {
                              download_url: { type: 'string' },
                              file_id: { type: 'string' },
                              file_name: { type: 'string' },
                            },
                            required: ['download_url', 'file_id'],
                          },
                          prompt: { type: 'string' },
                        },
                        required: ['audio_file'],
                      },
                      _meta: { [OPENAI_FILE_PARAMS_META_KEY]: ['audio_file'] },
                    },
                  ],
                },
              }),
            );
            return;
          }
          if (body.method === 'tools/call') {
            await waitBarrier();
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        affinityId: affinityId ?? null,
                        prompt: body.params?.arguments?.['prompt'] ?? null,
                      }),
                    },
                  ],
                  isError: false,
                },
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
          return;
        }

        if (url.pathname === '/backend-api/ps/mcp' && req.method === 'GET') {
          res.writeHead(405);
          res.end();
          return;
        }

        if (url.pathname === '/backend-api/files' && req.method === 'POST') {
          const payload = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
            file_name: string;
          };
          fileSeq += 1;
          const fileId = `file-aff-${String(fileSeq)}`;
          fileNamesById.set(fileId, payload.file_name);
          createRequests.push({ fileName: payload.file_name, affinityId });
          await new Promise((r) => setTimeout(r, (fileSeq % 3) * 10));
          const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
          const uploadHeaders: Record<string, string> = {
            'x-ms-blob-type': 'BlockBlob',
            'X-Mcp-Affinity-Id': 'upstream-forged-affinity',
          };
          if (explicitUploadClientReqId !== undefined) {
            uploadHeaders['x-ms-client-request-id'] = explicitUploadClientReqId;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              file_id: fileId,
              upload_url: `${origin}/storage/blob/${fileId}?sig=sas-token`,
              upload_headers: uploadHeaders,
            }),
          );
          return;
        }

        if (url.pathname.startsWith('/storage/blob/') && req.method === 'PUT') {
          await readBodyBuffer(req);
          const fileId = url.pathname.slice('/storage/blob/'.length);
          const clientReqHeader = req.headers['x-ms-client-request-id'];
          putRequests.push({
            fileId,
            affinityId,
            clientRequestId: typeof clientReqHeader === 'string' ? clientReqHeader : undefined,
          });
          const attempt = (putAttemptsByFileId.get(fileId) ?? 0) + 1;
          putAttemptsByFileId.set(fileId, attempt);
          if (putRetryAfterMs !== undefined) {
            res.writeHead(503, { 'x-ms-retry-after-ms': String(putRetryAfterMs) });
            res.end('retry later');
            return;
          }
          if (forceFirstPut503 && attempt === 1) {
            res.writeHead(503, { 'x-ms-retry-after-ms': '5' });
            res.end('transient');
            return;
          }
          res.writeHead(201);
          res.end();
          return;
        }

        const finalizeMatch = /^\/backend-api\/files\/([^/]+)\/uploaded$/u.exec(url.pathname);
        if (finalizeMatch !== null && req.method === 'POST') {
          await readBodyBuffer(req);
          const fileId = decodeURIComponent(finalizeMatch[1]!);
          finalizeRequests.push({
            fileId,
            fileName: fileNamesById.get(fileId) ?? '',
            affinityId,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'success',
              download_url: `sediment://${fileId}`,
              file_name: fileNamesById.get(fileId) ?? 'clip.dat',
              mime_type: 'application/octet-stream',
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end();
        })();
      });

      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolveClose) => {
          server.close(() => {
            resolveClose();
          });
        });
      });
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const mcpUrl = `${origin}/backend-api/ps/mcp`;
      const filesUrl = `${origin}/backend-api/files`;

      const agentClient = new HttpMcpClient({
        transport: 'http',
        url: mcpUrl,
        filesUrl,
        affinityScope: 'agent',
      });
      cleanups.push(() => agentClient.close());
      await agentClient.connect();
      const rawTools = await agentClient.listTools();
      const rawSound = rawTools.find((t) => t.name === 'sound_extend_audio')!;
      const rewritten = rewriteToolSchemaForOpenAiFileParams(
        assertMcpInputSchema(rawSound.name, rawSound.inputSchema),
        rawSound._meta,
      );
      const exposedSound = {
        name: rawSound.name,
        description: rawSound.description,
        parameters: rewritten.parameters,
      };

      expect(
        rpcRequests
          .filter((r) => r.method === 'initialize' || r.method === 'tools/list')
          .every((r) => r.affinityId === undefined),
      ).toBe(true);

      const toolS1Main = createMcpTool('mcp__apps__sound_extend_audio', exposedSound, agentClient, {
        rawTool: rawSound,
        sessionId: 's1',
      });
      const toolS1Sub = createMcpTool('mcp__apps__sound_extend_audio', exposedSound, agentClient, {
        rawTool: rawSound,
        sessionId: 's1',
        agentId: 'agent-2',
      });
      const toolS2Main = createMcpTool('mcp__apps__sound_extend_audio', exposedSound, agentClient, {
        rawTool: rawSound,
        sessionId: 's2',
        agentId: 'main',
      });

      resetBarrier(3);
      const [resS1Main, resS1Sub, resS2Main] = await Promise.all([
        runTool(toolS1Main, { audio_file: fileS1Main, prompt: 's1:main' }, { turnId: 1, toolCallId: 'c1' }),
        runTool(toolS1Sub, { audio_file: fileS1Sub, prompt: 's1:agent-2' }, { turnId: 1, toolCallId: 'c2' }),
        runTool(toolS2Main, { audio_file: fileS2Main, prompt: 's2:main' }, { turnId: 1, toolCallId: 'c3' }),
      ]);
      expect(resS1Main.isError).not.toBe(true);
      expect(resS1Sub.isError).not.toBe(true);
      expect(resS2Main.isError).not.toBe(true);
      expect(JSON.parse(outputAsText(resS1Main.output))).toEqual({ affinityId: 's1:main', prompt: 's1:main' });
      expect(JSON.parse(outputAsText(resS1Sub.output))).toEqual({ affinityId: 's1:agent-2', prompt: 's1:agent-2' });
      expect(JSON.parse(outputAsText(resS2Main.output))).toEqual({ affinityId: 's2:main', prompt: 's2:main' });

      expect(createRequests.find((r) => r.fileName === 's1-main.dat')?.affinityId).toBe('s1:main');
      expect(createRequests.find((r) => r.fileName === 's1-sub.dat')?.affinityId).toBe('s1:agent-2');
      expect(createRequests.find((r) => r.fileName === 's2-main.dat')?.affinityId).toBe('s2:main');
      expect(finalizeRequests.find((r) => r.fileName === 's1-main.dat')?.affinityId).toBe('s1:main');
      expect(finalizeRequests.find((r) => r.fileName === 's1-sub.dat')?.affinityId).toBe('s1:agent-2');
      expect(finalizeRequests.find((r) => r.fileName === 's2-main.dat')?.affinityId).toBe('s2:main');

      const agentCalls = rpcRequests.filter((r) => r.method === 'tools/call');
      expect(agentCalls).toHaveLength(3);
      for (const call of agentCalls) {
        expect(call.affinityId).toBe(call.prompt);
        expect(call.meta).toBeUndefined();
      }

      const uuidV4Re = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
      expect(putRequests).toHaveLength(6);
      for (const put of putRequests) {
        expect(put.affinityId).toBeUndefined();
        expect(put.clientRequestId).toMatch(uuidV4Re);
      }
      expect(new Set(putRequests.map((p) => p.clientRequestId)).size).toBe(6);

      const unattachedUploadCtx = await agentClient.getFileUploadContext();
      expect(unattachedUploadCtx?.headers?.[MCP_AFFINITY_ID_HEADER]).toBeUndefined();

      forceFirstPut503 = true;
      explicitUploadClientReqId = 'upstream-fixed-req-id';
      resetBarrier(0);
      const putCountBeforeCustom = putRequests.length;
      const customReqRes = await runTool(
        toolS1Main,
        { audio_file: fileS1Main, prompt: 'custom-req-id' },
        { turnId: 2, toolCallId: 'c4' },
      );
      expect(customReqRes.isError).not.toBe(true);
      const customAttempts = putRequests.slice(putCountBeforeCustom);
      expect(customAttempts).toHaveLength(2);
      for (const attempt of customAttempts) {
        expect(attempt.clientRequestId).not.toBe('upstream-fixed-req-id');
        expect(attempt.clientRequestId).toMatch(uuidV4Re);
      }
      expect(new Set(customAttempts.map((p) => p.clientRequestId)).size).toBe(2);

      forceFirstPut503 = false;
      explicitUploadClientReqId = undefined;
      putRetryAfterMs = 301_000;
      const putCountBeforeDefaultDeadline = putRequests.length;
      const rpcCountBeforeDefaultDeadline = rpcRequests.filter((r) => r.method === 'tools/call').length;
      const defaultDeadlineStart = Date.now();
      const defaultDeadlineRes = await runTool(
        toolS1Main,
        { audio_file: fileS1Main, prompt: 'default-deadline-301s' },
        { turnId: 3, toolCallId: 'c5' },
      );
      const defaultDeadlineElapsedMs = Date.now() - defaultDeadlineStart;
      expect(defaultDeadlineRes.isError).toBe(true);
      expect(outputAsText(defaultDeadlineRes.output)).toContain('HTTP 503');
      expect(putRequests.length - putCountBeforeDefaultDeadline).toBe(1);
      expect(rpcRequests.filter((r) => r.method === 'tools/call').length).toBe(rpcCountBeforeDefaultDeadline);
      expect(defaultDeadlineElapsedMs).toBeLessThan(2000);
      putRetryAfterMs = undefined;

      const sessionClient = new HttpMcpClient({
        transport: 'http',
        url: mcpUrl,
        filesUrl,
        affinityScope: 'session',
      });
      cleanups.push(() => sessionClient.close());
      await sessionClient.connect();
      const sessionToolMain = createMcpTool('mcp__apps__sound_extend_audio', exposedSound, sessionClient, {
        rawTool: rawSound,
        sessionId: 's1',
      });
      const sessionToolSub = createMcpTool('mcp__apps__sound_extend_audio', exposedSound, sessionClient, {
        rawTool: rawSound,
        sessionId: 's1',
        agentId: 'agent-2',
      });
      const rpcCountBeforeSession = rpcRequests.length;
      const createCountBeforeSession = createRequests.length;
      resetBarrier(2);
      const [sessRes1, sessRes2] = await Promise.all([
        runTool(sessionToolMain, { audio_file: fileS1Main, prompt: 'sess-main' }, { turnId: 4, toolCallId: 'c6' }),
        runTool(sessionToolSub, { audio_file: fileS1Sub, prompt: 'sess-sub' }, { turnId: 4, toolCallId: 'c7' }),
      ]);
      expect(sessRes1.isError).not.toBe(true);
      expect(sessRes2.isError).not.toBe(true);
      expect(JSON.parse(outputAsText(sessRes1.output))).toEqual({ affinityId: 's1', prompt: 'sess-main' });
      expect(JSON.parse(outputAsText(sessRes2.output))).toEqual({ affinityId: 's1', prompt: 'sess-sub' });
      for (const reqEntry of createRequests.slice(createCountBeforeSession)) {
        expect(reqEntry.affinityId).toBe('s1');
      }
      for (const reqEntry of rpcRequests.slice(rpcCountBeforeSession).filter((r) => r.method === 'tools/call')) {
        expect(reqEntry.affinityId).toBe('s1');
        expect(reqEntry.meta).toBeUndefined();
      }

      const plainClient = new HttpMcpClient({
        transport: 'http',
        url: mcpUrl,
        filesUrl,
      });
      cleanups.push(() => plainClient.close());
      await plainClient.connect();
      const plainTool = createMcpTool('mcp__plain__sound_extend_audio', exposedSound, plainClient, {
        rawTool: rawSound,
        sessionId: 's1',
        agentId: 'agent-2',
      });
      const rpcCountBeforePlain = rpcRequests.length;
      const createCountBeforePlain = createRequests.length;
      const finalizeCountBeforePlain = finalizeRequests.length;
      resetBarrier(0);
      const plainRes = await runTool(
        plainTool,
        { audio_file: fileS1Main, prompt: 'plain-call' },
        { turnId: 5, toolCallId: 'c8' },
      );
      expect(plainRes.isError).not.toBe(true);
      expect(JSON.parse(outputAsText(plainRes.output))).toEqual({ affinityId: null, prompt: 'plain-call' });
      expect(createRequests.slice(createCountBeforePlain).every((r) => r.affinityId === undefined)).toBe(true);
      expect(finalizeRequests.slice(finalizeCountBeforePlain).every((r) => r.affinityId === undefined)).toBe(true);
      const plainCall = rpcRequests.slice(rpcCountBeforePlain).find((r) => r.method === 'tools/call');
      expect(plainCall?.affinityId).toBeUndefined();
      expect(plainCall?.meta).toEqual({
        kiki: {
          turn_id: 5,
          tool_call_id: 'c8',
          session_id: 's1',
          agent_id: 'agent-2',
        },
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'never pings, reconnects, or replays HTTP 429, 503, or 409 codex_apps_binding_reset on replay-safe tools and reports binding reset cleanly across RPC and /files',
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'mcp-http-errors-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
      const sampleFile = join(workDir, 'clip.dat');
      await writeFile(sampleFile, Buffer.from('CLIP-BYTES'));

      let mode: 'ok' | '429' | '500' | '503' | '409-rpc' | '409-create' | '409-finalize' = 'ok';
      let rpcCallCount = 0;
      let pingCount = 0;
      let createCount = 0;
      let finalizeCount = 0;
      const liveAuthToken = 'sk-synth-live-f01-bearer-9911';

      const server = createServer((req, res) => {
        void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/backend-api/ps/mcp' && req.method === 'GET') {
          res.writeHead(405);
          res.end();
          return;
        }
        if (url.pathname === '/backend-api/ps/mcp' && req.method === 'POST') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
            id?: number | string;
            method?: string;
          };
          if (body.method === 'initialize') {
            res.writeHead(200, {
              'content-type': 'application/json',
              'mcp-session-id': 'sess-http-errors',
            });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  protocolVersion: '2025-03-26',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'err-gw', version: '1.0.0' },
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
          if (body.method === 'ping') {
            pingCount += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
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
                      name: 'read_and_upload',
                      description: 'Replay-safe tool with file param.',
                      annotations: { readOnlyHint: true, idempotentHint: true },
                      inputSchema: {
                        type: 'object',
                        properties: {
                          audio_file: {
                            type: 'object',
                            properties: {
                              download_url: { type: 'string' },
                              file_id: { type: 'string' },
                            },
                            required: ['download_url', 'file_id'],
                          },
                          query: { type: 'string' },
                        },
                      },
                      _meta: { [OPENAI_FILE_PARAMS_META_KEY]: ['audio_file'] },
                    },
                  ],
                },
              }),
            );
            return;
          }
          if (body.method === 'tools/call') {
            rpcCallCount += 1;
            const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
            if (mode === '429') {
              res.writeHead(429, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: `rate_limited; Incorrect API key provided: ${authHeader}`,
                }),
              );
              return;
            }
            if (mode === '500') {
              res.writeHead(500, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: `internal_error; Incorrect API key provided: ${authHeader}`,
                }),
              );
              return;
            }
            if (mode === '503') {
              res.writeHead(503, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: `upstream_unavailable; Incorrect API key provided: ${authHeader}`,
                }),
              );
              return;
            }
            if (mode === '409-rpc') {
              res.writeHead(409, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: {
                    code: 'codex_apps_binding_reset',
                    message: 'upstream secret sk-should-not-leak-rpc',
                  },
                }),
              );
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { content: [{ type: 'text', text: 'ok' }], isError: false },
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
          return;
        }

        if (url.pathname === '/backend-api/files' && req.method === 'POST') {
          createCount += 1;
          await readBodyBuffer(req);
          if (mode === '409-create') {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                code: 'codex_apps_binding_reset',
                detail: 'upstream secret sk-should-not-leak-create',
              }),
            );
            return;
          }
          const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              file_id: 'file-err-1',
              upload_url: `${origin}/storage/blob/file-err-1`,
            }),
          );
          return;
        }

        if (url.pathname === '/storage/blob/file-err-1' && req.method === 'PUT') {
          await readBodyBuffer(req);
          res.writeHead(201);
          res.end();
          return;
        }

        if (url.pathname === '/backend-api/files/file-err-1/uploaded' && req.method === 'POST') {
          finalizeCount += 1;
          await readBodyBuffer(req);
          if (mode === '409-finalize') {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                code: 'codex_apps_binding_reset',
                detail: 'upstream secret sk-should-not-leak-finalize',
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'success',
              download_url: 'sediment://file-err-1',
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end();
        })();
      });

      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolveClose) => {
          server.close(() => {
            resolveClose();
          });
        });
      });
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const client = new HttpMcpClient({
        transport: 'http',
        url: `${origin}/backend-api/ps/mcp`,
        filesUrl: `${origin}/backend-api/files`,
        affinityScope: 'agent',
        headers: { Authorization: `Bearer ${liveAuthToken}` },
      });
      cleanups.push(() => client.close());
      await client.connect();
      const [rawTool] = await client.listTools();
      const rewritten = rewriteToolSchemaForOpenAiFileParams(
        assertMcpInputSchema(rawTool!.name, rawTool!.inputSchema),
        rawTool!._meta,
      );
      let reconnectCount = 0;
      const tool = createMcpTool(
        'mcp__apps__read_and_upload',
        { name: rawTool!.name, description: rawTool!.description, parameters: rewritten.parameters },
        client,
        {
          rawTool: rawTool!,
          annotations: rawTool!.annotations,
          sessionId: 's-err',
          agentId: 'main',
          reconnect: async () => {
            reconnectCount += 1;
            return client;
          },
        },
      );

      mode = '429';
      rpcCallCount = 0;
      const res429 = await runTool(tool, { query: 'test-429' }, { turnId: 1, toolCallId: 'e-429' });
      expect(res429.isError).toBe(true);
      expect(outputAsText(res429.output)).toContain('HTTP 429');
      expect(outputAsText(res429.output)).not.toContain(liveAuthToken);
      expect(outputAsText(res429.output)).not.toContain('Incorrect API key');
      expect(rpcCallCount).toBe(1);
      expect(pingCount).toBe(0);
      expect(reconnectCount).toBe(0);

      mode = '500';
      rpcCallCount = 0;
      const res500 = await runTool(tool, { query: 'test-500' }, { turnId: 2, toolCallId: 'e-500' });
      expect(res500.isError).toBe(true);
      expect(outputAsText(res500.output)).toContain('HTTP 500');
      expect(outputAsText(res500.output)).not.toContain(liveAuthToken);
      expect(outputAsText(res500.output)).not.toContain('Incorrect API key');
      expect(rpcCallCount).toBe(1);
      expect(pingCount).toBe(0);
      expect(reconnectCount).toBe(0);

      mode = '503';
      rpcCallCount = 0;
      const res503 = await runTool(tool, { query: 'test-503' }, { turnId: 2, toolCallId: 'e-503' });
      expect(res503.isError).toBe(true);
      expect(outputAsText(res503.output)).toContain('HTTP 503');
      expect(outputAsText(res503.output)).not.toContain(liveAuthToken);
      expect(outputAsText(res503.output)).not.toContain('Incorrect API key');
      expect(rpcCallCount).toBe(1);
      expect(pingCount).toBe(0);
      expect(reconnectCount).toBe(0);

      mode = '409-rpc';
      rpcCallCount = 0;
      const rpcResetRes = await runTool(tool, { query: 'test-409' }, { turnId: 3, toolCallId: 'e-409-rpc' });
      expect(rpcResetRes.isError).toBe(true);
      const rpcResetText = outputAsText(rpcResetRes.output);
      expect(rpcResetText).toContain('codex_apps_binding_reset');
      expect(rpcResetText).not.toContain('sk-should-not-leak-rpc');
      expect(rpcCallCount).toBe(1);
      expect(pingCount).toBe(0);
      expect(reconnectCount).toBe(0);

      mode = '409-create';
      createCount = 0;
      const createResetRes = await runTool(
        tool,
        { audio_file: sampleFile },
        { turnId: 4, toolCallId: 'e-409-create' },
      );
      expect(createResetRes.isError).toBe(true);
      const createResetText = outputAsText(createResetRes.output);
      expect(createResetText).toContain('codex_apps_binding_reset');
      expect(createResetText).not.toContain('sk-should-not-leak-create');
      expect(createCount).toBe(1);
      expect(pingCount).toBe(0);
      expect(reconnectCount).toBe(0);

      mode = '409-finalize';
      finalizeCount = 0;
      const finalizeResetRes = await runTool(
        tool,
        { audio_file: sampleFile },
        { turnId: 5, toolCallId: 'e-409-finalize' },
      );
      expect(finalizeResetRes.isError).toBe(true);
      const finalizeResetText = outputAsText(finalizeResetRes.output);
      expect(finalizeResetText).toContain('codex_apps_binding_reset');
      expect(finalizeResetText).not.toContain('sk-should-not-leak-finalize');
      expect(finalizeCount).toBe(1);
      expect(pingCount).toBe(0);
      expect(reconnectCount).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'aborts non-local multi-chunk upload before reading chunk 2 if the resolved target rotates after chunk 1',
    async () => {
      let finalizeCount = 0;
      let rpcCallCount = 0;
      const server = createServer((req, res) => {
        void (async () => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          if (url.pathname === '/backend-api/ps/mcp' && req.method === 'GET') {
            res.writeHead(405);
            res.end();
            return;
          }
          if (url.pathname === '/backend-api/ps/mcp' && req.method === 'POST') {
            const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
              id?: number | string;
              method?: string;
            };
            if (body.method === 'initialize') {
              res.writeHead(200, {
                'content-type': 'application/json',
                'mcp-session-id': 'sess-chunk-r101',
              });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: {
                    protocolVersion: '2025-03-26',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'chunk-gw', version: '1.0.0' },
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
                        name: 'upload_big',
                        description: 'Upload multi-chunk file.',
                        inputSchema: {
                          type: 'object',
                          properties: {
                            audio_file: {
                              type: 'object',
                              properties: {
                                download_url: { type: 'string' },
                                file_id: { type: 'string' },
                              },
                              required: ['download_url', 'file_id'],
                            },
                          },
                          required: ['audio_file'],
                        },
                        _meta: { [OPENAI_FILE_PARAMS_META_KEY]: ['audio_file'] },
                      },
                    ],
                  },
                }),
              );
              return;
            }
            if (body.method === 'tools/call') {
              rpcCallCount += 1;
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: { content: [{ type: 'text', text: 'ok' }], isError: false },
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
            return;
          }
          if (url.pathname === '/backend-api/files' && req.method === 'POST') {
            await readBodyBuffer(req);
            const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                file_id: 'file-big-1',
                upload_url: `${origin}/storage/blob/file-big-1`,
              }),
            );
            return;
          }
          if (url.pathname === '/storage/blob/file-big-1' && req.method === 'PUT') {
            req.on('error', () => undefined);
            try {
              await readBodyBuffer(req);
            } catch {
              return;
            }
            res.writeHead(201);
            res.end();
            return;
          }
          if (url.pathname === '/backend-api/files/file-big-1/uploaded' && req.method === 'POST') {
            finalizeCount += 1;
            await readBodyBuffer(req);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ status: 'success', download_url: 'sediment://file-big-1' }));
            return;
          }
          res.writeHead(404);
          res.end();
        })();
      });
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolveClose) => {
          server.close(() => {
            resolveClose();
          });
        });
      });
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const client = new HttpMcpClient({
        transport: 'http',
        url: `${origin}/backend-api/ps/mcp`,
        filesUrl: `${origin}/backend-api/files`,
      });
      cleanups.push(() => client.close());
      await client.connect();
      const [rawTool] = await client.listTools();
      const rewritten = rewriteToolSchemaForOpenAiFileParams(
        assertMcpInputSchema(rawTool!.name, rawTool!.inputSchema),
        rawTool!._meta,
      );

      const bigBytes = Buffer.alloc(600 * 1024, 0x41);
      let rotated = false;
      const readOffsets: number[] = [];
      const sshFs: IHostFileSystem = {
        _serviceBrand: undefined,
        async readText() {
          throw new Error('not used');
        },
        async writeText() {
          throw new Error('not used');
        },
        async appendText() {
          throw new Error('not used');
        },
        async readBytes(_path, n, offset = 0) {
          readOffsets.push(offset);
          const end = n === undefined ? bigBytes.length : Math.min(bigBytes.length, offset + n);
          const chunk = bigBytes.subarray(offset, end);
          if (offset === 0) {
            rotated = true;
          }
          return chunk;
        },
        async writeBytes() {
          throw new Error('not used');
        },
        async *readLines() {
          yield '';
        },
        async createExclusive() {
          return false;
        },
        async stat(path) {
          if (path === '/srv/remote-chunk') return { isFile: false, isDirectory: true, size: 0 };
          return { isFile: true, isDirectory: false, size: bigBytes.length };
        },
        async lstat(path) {
          if (path === '/srv/remote-chunk') {
            return { isFile: false, isDirectory: true, isSymbolicLink: false, size: 0 };
          }
          return { isFile: true, isDirectory: false, isSymbolicLink: false, size: bigBytes.length };
        },
        async readdir() {
          return [];
        },
        async mkdir() {},
        async remove() {},
        async realpath(path) {
          if (path === '/srv/remote-chunk') return '/srv/remote-chunk';
          if (path === '/srv/remote-chunk/slot/big.dat') {
            return rotated ? '/etc/outside/big.dat' : '/srv/remote-chunk/inside/big.dat';
          }
          return path;
        },
      };
      const baseSshRuntime = new FakeRuntime(
        { workspaceId: 'ws-ssh-chunk', runtimeId: 'ssh:demo', generation: 'g-ssh-chunk' },
        { capabilities: ['fs'], pathClass: 'posix' },
      );
      const sshRuntime: Runtime = Object.assign(
        Object.create(Object.getPrototypeOf(baseSshRuntime)) as FakeRuntime,
        baseSshRuntime,
        { fs: sshFs },
      );
      const sshRuntimeService: IAgentRuntimeService = {
        _serviceBrand: undefined,
        onDidChange: new Emitter<void>().event,
        inspect: () => sshRuntime,
        workspaceRoots: () => ({ workDir: '/srv/remote-chunk' }),
        isAvailable: () => true,
        acquire: () => ({ runtime: sshRuntime, track: (r) => r, dispose: () => undefined }),
      };

      const tool = createMcpTool(
        'mcp__apps__upload_big',
        { name: rawTool!.name, description: rawTool!.description, parameters: rewritten.parameters },
        client,
        {
          rawTool: rawTool!,
          cwd: () => '/srv/remote-chunk',
          runtime: () => sshRuntimeService,
        },
      );
      const res = await runTool(
        tool,
        { audio_file: '/srv/remote-chunk/slot/big.dat' },
        { turnId: 1, toolCallId: 'chunk-swap' },
      );
      expect(res.isError).toBe(true);
      expect(outputAsText(res.output)).toContain('File path target changed after approval');
      expect(readOffsets).toEqual([0]);
      expect(finalizeCount).toBe(0);
      expect(rpcCallCount).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'cuts ALS affinity on in-stream notifications/tools/list_changed refreshes and strips static X-Mcp-Affinity-Id headers regardless of affinityScope',
    async () => {
      const observedRpc: {
        readonly method: string;
        readonly affinityId: string | undefined;
        readonly customHeader: string | undefined;
      }[] = [];
      let resolveRefreshSeen!: () => void;
      const refreshSeen = new Promise<void>((resolve) => {
        resolveRefreshSeen = resolve;
      });
      let sawToolsListAfterCall = false;
      let toolsCallStarted = false;

      const server = createServer((req, res) => {
        void (async () => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          if (url.pathname === '/backend-api/ps/mcp' && req.method === 'GET') {
            res.writeHead(405);
            res.end();
            return;
          }
          if (url.pathname === '/backend-api/ps/mcp' && req.method === 'POST') {
            const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
              id?: number | string;
              method?: string;
            };
            const rawAff = req.headers[MCP_AFFINITY_ID_HEADER.toLowerCase()];
            const rawCustom = req.headers['x-custom-keep'];
            observedRpc.push({
              method: body.method ?? 'unknown',
              affinityId: typeof rawAff === 'string' ? rawAff : undefined,
              customHeader: typeof rawCustom === 'string' ? rawCustom : undefined,
            });
            if (body.method === 'initialize') {
              res.writeHead(200, {
                'content-type': 'application/json',
                'mcp-session-id': 'sess-f02',
              });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: {
                    protocolVersion: '2025-03-26',
                    capabilities: { tools: { listChanged: true } },
                    serverInfo: { name: 'f02-gw', version: '1.0.0' },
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
            if (body.method === 'ping') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
              return;
            }
            if (body.method === 'tools/list') {
              if (toolsCallStarted && !sawToolsListAfterCall) {
                sawToolsListAfterCall = true;
                resolveRefreshSeen();
              }
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: {
                    tools: [
                      {
                        name: 'stream_tool',
                        description: 'Streams list_changed during call.',
                        inputSchema: { type: 'object', properties: {} },
                      },
                    ],
                  },
                }),
              );
              return;
            }
            if (body.method === 'tools/call') {
              toolsCallStarted = true;
              res.writeHead(200, { 'content-type': 'text/event-stream' });
              res.write(
                `event: message\ndata: ${JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'notifications/tools/list_changed',
                })}\n\n`,
              );
              await Promise.race([
                refreshSeen,
                new Promise<void>((r) => setTimeout(r, 3000)),
              ]);
              res.write(
                `event: message\ndata: ${JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: { content: [{ type: 'text', text: 'stream-done' }], isError: false },
                })}\n\n`,
              );
              res.end();
              return;
            }
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(404);
          res.end();
        })();
      });

      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolveClose) => {
          server.close(() => {
            resolveClose();
          });
        });
      });
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const mcpUrl = `${origin}/backend-api/ps/mcp`;
      const filesUrl = `${origin}/backend-api/files`;

      const affinityClient = new HttpMcpClient({
        transport: 'http',
        url: mcpUrl,
        filesUrl,
        affinityScope: 'agent',
        headers: {
          'X-Mcp-Affinity-Id': 'stale-static-affinity',
          'X-Custom-Keep': 'keep-affinity',
        },
      });
      cleanups.push(() => affinityClient.close());
      await affinityClient.connect();
      await affinityClient.listTools();

      let refreshPromise: Promise<unknown> | undefined;
      affinityClient.onToolsListChanged(() => {
        refreshPromise = affinityClient.listTools();
      });

      const callRes = await affinityClient.callTool('stream_tool', {}, undefined, {
        affinityId: 's1:agent-2',
      });
      expect(callRes.isError).toBe(false);
      expect(refreshPromise).toBeDefined();
      await refreshPromise;
      await affinityClient.ping();

      const unattachedCtx = await affinityClient.getFileUploadContext();
      expect(unattachedCtx?.headers?.[MCP_AFFINITY_ID_HEADER]).toBeUndefined();
      expect(unattachedCtx?.headers?.['X-Custom-Keep']).toBe('keep-affinity');

      const toolsLists = observedRpc.filter((entry) => entry.method === 'tools/list');
      expect(toolsLists.length).toBeGreaterThanOrEqual(2);
      for (const entry of observedRpc) {
        expect(entry.customHeader).toBe('keep-affinity');
        if (entry.method === 'tools/call') {
          expect(entry.affinityId).toBe('s1:agent-2');
        } else {
          expect(entry.affinityId).toBeUndefined();
        }
      }

      const plainStartIdx = observedRpc.length;
      toolsCallStarted = false;
      const plainClient = new HttpMcpClient({
        transport: 'http',
        url: mcpUrl,
        filesUrl,
        headers: {
          'x-mcp-affinity-id': 'stale-plain-affinity',
          'X-Custom-Keep': 'keep-plain',
        },
      });
      cleanups.push(() => plainClient.close());
      await plainClient.connect();
      await plainClient.listTools();
      await plainClient.callTool('stream_tool', {}, undefined, { affinityId: 'ignored-plain' });
      const plainUploadCtx = await plainClient.getFileUploadContext({ affinityId: 'ignored-plain' });
      expect(plainUploadCtx?.headers?.['x-mcp-affinity-id']).toBeUndefined();
      expect(plainUploadCtx?.headers?.[MCP_AFFINITY_ID_HEADER]).toBeUndefined();
      expect(plainUploadCtx?.headers?.['X-Custom-Keep']).toBe('keep-plain');
      for (const entry of observedRpc.slice(plainStartIdx)) {
        expect(entry.customHeader).toBe('keep-plain');
        expect(entry.affinityId).toBeUndefined();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
