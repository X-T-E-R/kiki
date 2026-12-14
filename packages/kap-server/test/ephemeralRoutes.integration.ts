import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  IAgentLifecycleService,
  IAgentProfileService,
  IAgentPromptService,
  IAgentTaskService,
  IAppendLogStore,
  IAuthSummaryService,
  IBlobStore,
  IFileSystemStorageService,
  IModelCatalog,
  IPluginService,
  ISessionActivityView,
  ISessionContext,
  ISessionIndex,
  ISessionManager,
  MAIN_AGENT_ID,
  agentScopeOf,
  closeSessionById,
  ensureMainAgent,
  getLiveSessionById,
  type ScopeSeed,
} from '@kiki/agent-core-v2';
import type { Model } from '@kiki/agent-core-v2/kosong/model/catalog';
import { ISessionMediaStore } from '@kiki/agent-core-v2/agent/media/sessionMediaStore';
import { UsageRecord } from '@kiki/agent-core-v2/agent/usage/usageOps';
import type { SessionMeta } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetadata';
import { ErrorCode } from '@kiki/protocol';
import type { TranscriptResponse } from '@kiki/transcript';
import { agentTranscriptToBlocks, assistantMessageIdFromBlock } from '../../session-core/src/session/transcript';

import { startServer, type RunningServer } from '../src/start';
import { openPersistedToolMedia, resolveSessionMediaScope } from '../src/services/persistedToolMedia';
import { usageRuntime } from '../src/usage/usageRuntime';
import { authHeaders } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { solidPng } from './helpers/png';

interface Envelope<T> {
  readonly code: number;
  readonly msg: string;
  readonly data: T;
}

interface SessionWire {
  readonly id: string;
  readonly workspace_id: string;
  readonly title: string;
  readonly ephemeral?: boolean;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readZipEntries(archive: Buffer): Map<string, Buffer> {
  const endSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const endOffset = archive.lastIndexOf(endSignature);
  if (endOffset < 0) throw new Error('ZIP end record not found');

  const entryCount = archive.readUInt16LE(endOffset + 10);
  let centralOffset = archive.readUInt32LE(endOffset + 16);
  const entries = new Map<string, Buffer>();

  for (let index = 0; index < entryCount; index += 1) {
    if (archive.readUInt32LE(centralOffset) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory entry');
    }
    const method = archive.readUInt16LE(centralOffset + 10);
    const compressedSize = archive.readUInt32LE(centralOffset + 20);
    const nameLength = archive.readUInt16LE(centralOffset + 28);
    const extraLength = archive.readUInt16LE(centralOffset + 30);
    const commentLength = archive.readUInt16LE(centralOffset + 32);
    const localOffset = archive.readUInt32LE(centralOffset + 42);
    const name = archive
      .subarray(centralOffset + 46, centralOffset + 46 + nameLength)
      .toString('utf8');

    if (archive.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('Invalid ZIP local entry');
    }
    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
    if (method === 0) entries.set(name, Buffer.from(compressed));
    else if (method === 8) entries.set(name, inflateRawSync(compressed));
    else throw new Error(`Unsupported ZIP compression method: ${method}`);

    centralOffset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

function fetchPreviewDocument(rawUrl: string): Promise<{ readonly status: number; readonly body: string }> {
  const parsed = new URL(rawUrl);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: Number(parsed.port || 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: { host: parsed.host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

function makeWav(byteLength: number): Buffer {
  const payload = Buffer.alloc(byteLength);
  payload.write('RIFF', 0, 'latin1');
  payload.writeUInt32LE(byteLength - 8, 4);
  payload.write('WAVE', 8, 'latin1');
  payload.write('fmt ', 12, 'latin1');
  payload.writeUInt32LE(16, 16);
  payload.writeUInt16LE(1, 20);
  payload.writeUInt16LE(1, 22);
  payload.writeUInt32LE(8000, 24);
  payload.writeUInt32LE(8000, 28);
  payload.writeUInt16LE(1, 32);
  payload.writeUInt16LE(8, 34);
  payload.write('data', 36, 'latin1');
  payload.writeUInt32LE(byteLength - 44, 40);
  return payload;
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await listFilesRecursive(full)));
      else if (entry.isFile()) out.push(full);
    }
    return out;
  } catch {
    return [];
  }
}

describe('ephemeral session live-scope routes and lifecycle', () => {
  let home: string;
  let cwd: string;
  let server: RunningServer | undefined;
  let base = '';

  const startTestServer = async (extraConfig = '', seeds?: ScopeSeed): Promise<void> => {
    await writeFile(
      join(home, 'config.toml'),
      [
        'default_model = "stub"',
        '[providers.stub]',
        'type = "openai"',
        'base_url = "http://127.0.0.1:9999"',
        'api_key = "YOUR_API_KEY"',
        '[models.stub]',
        'provider = "stub"',
        'model = "stub"',
        'max_context_size = 1000',
        'capabilities = ["thinking"]',
        'support_efforts = ["low", "high"]',
        'default_effort = "high"',
        '[models.stub-alt]',
        'provider = "stub"',
        'model = "stub-alt"',
        'max_context_size = 2000',
        'capabilities = ["thinking"]',
        'support_efforts = ["low", "high"]',
        'default_effort = "high"',
        '[search]',
        'enabled = false',
        '[cron]',
        'manualTick = true',
        extraConfig,
        '',
      ].join('\n'),
      'utf8',
    );
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      seeds,
    });
    base = `http://127.0.0.1:${server.port}`;
  };

  const getJson = async <T>(path: string): Promise<{ readonly status: number; readonly body: Envelope<T> }> => {
    const res = await fetch(`${base}${path}`, { headers: authHeaders(server!) });
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  };

  const postJson = async <T>(path: string, body: unknown): Promise<{ readonly status: number; readonly body: Envelope<T> }> => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: authHeaders(server!, { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-ephemeral-routes-'));
    cwd = join(home, 'workspace');
    await mkdir(cwd, { recursive: true });
    await startTestServer();
  });

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('M1/E03: serves ephemeral blobrefs, previews, playback, HTML preview, and cold reads after save without disk cache or host fallback', async () => {
    const fixtureUrl = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { picture } = await import(fixtureUrl);
    const pngV1: Buffer = picture(64, 48, [180, 40, 30]);
    const pngV2: Buffer = picture(64, 48, [30, 140, 200]);
    const pngOrig: Buffer = picture(96, 72, [220, 190, 40]);
    const wavAudio = makeWav(1024);
    const htmlBytes = Buffer.from('<!doctype html><html><body><h1>Ephemeral Preview</h1></body></html>', 'utf8');

    const hostPngPath = join(cwd, 'shot.png');
    await writeFile(hostPngPath, pngV2);

    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral media',
    });
    expect(created.body.code).toBe(0);
    expect(created.body.data.ephemeral).toBe(true);
    const sessionId = created.body.data.id;

    const other = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      title: 'other persistent',
    });
    expect(other.body.code).toBe(0);
    const otherId = other.body.data.id;

    const live = getLiveSessionById(server!.core.accessor, sessionId)!;
    const sessionScope = live.accessor.get(ISessionContext).scope();
    const blobs = server!.core.accessor.get(IBlobStore);
    const mainBlobScope = `${agentScopeOf(sessionScope, MAIN_AGENT_ID)}/blobs`;
    const subBlobScope = `${agentScopeOf(sessionScope, 'sub-media')}/blobs`;

    const hashV1 = sha256Hex(pngV1);
    const hashV2 = sha256Hex(pngV2);
    const hashOrig = sha256Hex(pngOrig);
    const hashWav = sha256Hex(wavAudio);
    const hashHtml = sha256Hex(htmlBytes);

    await blobs.put(mainBlobScope, hashV1, pngV1);
    await blobs.put(mainBlobScope, hashV2, pngV2);
    await blobs.put(mainBlobScope, hashOrig, pngOrig);
    await blobs.put(mainBlobScope, hashHtml, htmlBytes);
    await blobs.put(subBlobScope, hashWav, wavAudio);

    const htmlFileId = 'f_ephemeral_preview_html';
    const materializedHtml = await live.accessor.get(ISessionMediaStore).materialize({
      fileId: htmlFileId,
      size: htmlBytes.byteLength,
      name: 'ephemeral-card.html',
      mimeType: 'text/html',
      stream: () => Readable.from([htmlBytes]),
      data: htmlBytes,
    });
    expect(materializedHtml).toBeDefined();

    for (const [hash, expected] of [
      [hashV1, pngV1],
      [hashV2, pngV2],
      [hashOrig, pngOrig],
    ] as const) {
      const fileId = `blobref:main:${hash}`;
      const rawRes = await fetch(`${base}/api/sessions/${sessionId}/media/${encodeURIComponent(fileId)}`, {
        headers: authHeaders(server!),
      });
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get('cache-control')).toBe('private, no-store');
      const rawBuf = Buffer.from(await rawRes.arrayBuffer());
      expect(sha256Hex(rawBuf)).toBe(hash);
      expect(rawBuf).toEqual(expected);
    }

    const ranged = await fetch(
      `${base}/api/sessions/${sessionId}/media/${encodeURIComponent(`blobref:main:${hashV2}`)}`,
      { headers: authHeaders(server!, { range: 'bytes=0-15' }) },
    );
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await ranged.arrayBuffer())).toEqual(pngV2.subarray(0, 16));

    const previewRes = await fetch(
      `${base}/api/sessions/${sessionId}/media/${encodeURIComponent(`blobref:main:${hashV1}`)}/preview?media_type=image/png`,
      { headers: authHeaders(server!) },
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-type')).toMatch(/^image\//u);
    expect(previewRes.headers.get('cache-control')).toBe('private, no-store');
    expect((await previewRes.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(await listFilesRecursive(join(home, 'cache', 'media-previews-v1'))).toEqual([]);

    const resolvedScope = await resolveSessionMediaScope(server!.core, sessionId);
    expect(resolvedScope).toBe(sessionScope);
    const persistedToolFile = await openPersistedToolMedia(server!.core, resolvedScope!, `blobref:main:${hashV1}`);
    expect(persistedToolFile).toBeDefined();
    const inlineChunks: Buffer[] = [];
    for await (const chunk of persistedToolFile!.stream()) inlineChunks.push(Buffer.from(chunk));
    expect(Buffer.concat(inlineChunks)).toEqual(pngV1);

    const playbackMint = await postJson<{ preview_id: string; mime: string; size: number }>(
      `/api/sessions/${sessionId}/media-playback`,
      { file_id: `blobref:sub-media:${hashWav}` },
    );
    expect(playbackMint.status).toBe(200);
    expect(playbackMint.body.code).toBe(0);
    expect(playbackMint.body.data.mime).toBe('audio/wav');
    expect(playbackMint.body.data.size).toBe(wavAudio.byteLength);

    const playbackRange = await fetch(`${base}/media-preview/${playbackMint.body.data.preview_id}`, {
      headers: { range: 'bytes=0-15' },
    });
    expect(playbackRange.status).toBe(206);
    expect(playbackRange.headers.get('content-type')).toContain('audio/wav');
    expect(playbackRange.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await playbackRange.arrayBuffer())).toEqual(wavAudio.subarray(0, 16));

    const revokeRes = await fetch(
      `${base}/api/sessions/media-playback/${playbackMint.body.data.preview_id}`,
      { method: 'DELETE', headers: authHeaders(server!) },
    );
    expect(revokeRes.status).toBe(200);
    const afterRevoke = await fetch(`${base}/media-preview/${playbackMint.body.data.preview_id}`);
    expect(afterRevoke.status).toBe(404);

    const htmlPreviewRes = await postJson<{ preview_id: string; url: string }>(
      '/api/fs:html-preview',
      { session_id: sessionId, file_id: htmlFileId },
    );
    expect(htmlPreviewRes.status).toBe(200);
    expect(htmlPreviewRes.body.code, JSON.stringify(htmlPreviewRes.body)).toBe(0);
    expect(htmlPreviewRes.body.data.url).toContain(htmlPreviewRes.body.data.preview_id);
    const previewDoc = await fetchPreviewDocument(htmlPreviewRes.body.data.url);
    expect(previewDoc.status).toBe(200);
    expect(previewDoc.body).toContain('Ephemeral Preview');
    await fetch(
      `${base}/api/fs:html-preview/${htmlPreviewRes.body.data.preview_id}`,
      { method: 'DELETE', headers: authHeaders(server!) },
    );

    const htmlBlobPreviewRes = await postJson<{ preview_id: string; url: string }>(
      '/api/fs:html-preview',
      { session_id: sessionId, file_id: `blobref:main:${hashHtml}`, name: 'tool-card.html' },
    );
    expect(htmlBlobPreviewRes.status).toBe(200);
    expect(htmlBlobPreviewRes.body.code, JSON.stringify(htmlBlobPreviewRes.body)).toBe(0);
    const blobPreviewDoc = await fetchPreviewDocument(htmlBlobPreviewRes.body.data.url);
    expect(blobPreviewDoc.status).toBe(200);
    expect(blobPreviewDoc.body).toContain('Ephemeral Preview');
    await fetch(
      `${base}/api/fs:html-preview/${htmlBlobPreviewRes.body.data.preview_id}`,
      { method: 'DELETE', headers: authHeaders(server!) },
    );

    await rm(join(home, mainBlobScope, hashV1), { force: true });
    expect((await stat(hostPngPath)).isFile()).toBe(true);
    const missingBlob = await fetch(
      `${base}/api/sessions/${sessionId}/media/${encodeURIComponent(`blobref:main:${hashV1}`)}`,
      { headers: authHeaders(server!) },
    );
    expect(missingBlob.status).toBe(404);
    expect(((await missingBlob.json()) as Envelope<unknown>).code).toBe(ErrorCode.FILE_NOT_FOUND);

    const crossSession = await fetch(
      `${base}/api/sessions/${otherId}/media/${encodeURIComponent(`blobref:main:${hashV2}`)}`,
      { headers: authHeaders(server!) },
    );
    expect(crossSession.status).toBe(404);
    expect(((await crossSession.json()) as Envelope<unknown>).code).toBe(ErrorCode.FILE_NOT_FOUND);

    const badHash = await fetch(
      `${base}/api/sessions/${sessionId}/media/${encodeURIComponent('blobref:main:not-a-sha256')}`,
      { headers: authHeaders(server!) },
    );
    expect(badHash.status).toBe(404);

    const saved = await postJson<SessionWire>(`/api/sessions/${sessionId}/ephemeral/save`, {});
    expect(saved.body.code).toBe(0);
    expect(getLiveSessionById(server!.core.accessor, sessionId)).toBeUndefined();

    const coldRead = await fetch(
      `${base}/api/sessions/${sessionId}/media/${encodeURIComponent(`blobref:main:${hashV2}`)}`,
      { headers: authHeaders(server!) },
    );
    expect(coldRead.status).toBe(200);
    expect(sha256Hex(Buffer.from(await coldRead.arrayBuffer()))).toBe(hashV2);
    expect(getLiveSessionById(server!.core.accessor, sessionId)).toBeUndefined();
  });

  it('S1: preserves ephemeral flag across snapshot, browse snapshot, and live :restore', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral snapshot flag',
    });
    expect(created.body.code).toBe(0);
    const sessionId = created.body.data.id;

    const fullSnap = await getJson<{ session: SessionWire }>(`/api/sessions/${sessionId}/snapshot`);
    expect(fullSnap.body.code).toBe(0);
    expect(fullSnap.body.data.session.ephemeral).toBe(true);

    const browseSnap = await getJson<{ session: SessionWire; messages?: { items: unknown[] } }>(
      `/api/sessions/${sessionId}/snapshot?view=browse&fields=session,messages`,
    );
    expect(browseSnap.body.code).toBe(0);
    expect(browseSnap.body.data.session.ephemeral).toBe(true);
    expect(browseSnap.body.data.messages).toBeDefined();

    const restored = await postJson<SessionWire>(`/api/sessions/${sessionId}:restore`, {});
    expect(restored.body.code).toBe(0);
    expect(restored.body.data.ephemeral).toBe(true);

    const saved = await postJson<SessionWire>(`/api/sessions/${sessionId}/ephemeral/save`, {});
    expect(saved.body.code).toBe(0);
    expect(saved.body.data.ephemeral).toBeUndefined();

    const savedSnap = await getJson<{ session: SessionWire }>(`/api/sessions/${sessionId}/snapshot`);
    expect(savedSnap.body.code).toBe(0);
    expect(savedSnap.body.data.session.ephemeral).toBeUndefined();
  });

  it('Q1: serves ephemeral tasks list, detail, output, agent-tasks, and cancel with terminal & cross-session guards', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral tasks',
    });
    expect(created.body.code).toBe(0);
    const sessionId = created.body.data.id;

    const other = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      title: 'other task session',
    });
    const otherId = other.body.data.id;

    const live = getLiveSessionById(server!.core.accessor, sessionId)!;
    const main = await ensureMainAgent(live);
    const taskService = main.accessor.get(IAgentTaskService);

    const doneTaskId = taskService.registerTask({
      idPrefix: 'bash',
      kind: 'process',
      description: 'ephemeral finished job',
      toInfo: (info) => ({ ...info, kind: 'process', command: 'echo hi', pid: 0, exitCode: 0 }),
      start: async (sink) => {
        sink.appendOutput('ephemeral task stdout line\n');
        await sink.settle({ status: 'completed' });
      },
    });
    await taskService.wait(doneTaskId);

    let releaseRunning!: () => void;
    const runningGate = new Promise<void>((r) => { releaseRunning = r; });
    const runningTaskId = taskService.registerTask({
      idPrefix: 'bash',
      kind: 'process',
      description: 'ephemeral running job',
      toInfo: (info) => ({ ...info, kind: 'process', command: 'sleep 30', pid: 0, exitCode: null }),
      start: async (sink) => {
        sink.signal.addEventListener('abort', () => releaseRunning(), { once: true });
        await runningGate;
        await sink.settle({ status: sink.signal.aborted ? 'killed' : 'completed' });
      },
    });

    const list = await getJson<{ items: { id: string }[] }>(`/api/sessions/${sessionId}/tasks`);
    expect(list.body.code).toBe(0);
    expect(list.body.data.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([doneTaskId, runningTaskId]),
    );

    const detail = await getJson<{ id: string; output_preview?: string }>(
      `/api/sessions/${sessionId}/tasks/${doneTaskId}?with_output=true`,
    );
    expect(detail.body.code).toBe(0);
    expect(detail.body.data.output_preview).toContain('ephemeral task stdout line');

    const output = await getJson<{ id: string; output_preview?: string }>(
      `/api/sessions/${sessionId}/tasks/${doneTaskId}?with_output=true&output_offset=0&output_bytes=1024`,
    );
    expect(output.body.code, JSON.stringify(output.body)).toBe(0);
    expect(output.body.data.output_preview).toContain('ephemeral task stdout line');

    const agentTasks = await getJson<{ items: { id: string }[] }>(
      `/api/sessions/${sessionId}/agent-tasks`,
    );
    expect(agentTasks.body.code).toBe(0);
    expect(agentTasks.body.data.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([doneTaskId, runningTaskId]),
    );

    const cancelRunning = await postJson<{ id: string; status: string }>(
      `/api/sessions/${sessionId}/tasks/${runningTaskId}:cancel`,
      {},
    );
    expect(cancelRunning.body.code).toBe(0);
    await taskService.wait(runningTaskId);

    const cancelTerminal = await postJson<unknown>(
      `/api/sessions/${sessionId}/tasks/${doneTaskId}:cancel`,
      {},
    );
    expect(cancelTerminal.body.code).toBe(ErrorCode.TASK_ALREADY_FINISHED);

    const crossDetail = await getJson<unknown>(`/api/sessions/${otherId}/tasks/${doneTaskId}`);
    expect(crossDetail.body.code).toBe(ErrorCode.TASK_NOT_FOUND);
  });

  it('P1: isolates ephemeral plugin usage overrides from persistent storage and promotes them on save', async () => {
    await server!.close();
    server = undefined;

    const pluginSrc = join(home, 'local-plugin-src');
    await mkdir(join(pluginSrc, 'panels'), { recursive: true });
    await mkdir(join(pluginSrc, 'commands'), { recursive: true });
    await writeFile(
      join(pluginSrc, 'kimi.plugin.json'),
      JSON.stringify({
        name: 'ephemeral-demo',
        version: '1.0.0',
        displayName: 'Ephemeral Demo',
        commands: ['./commands'],
        'x-kiki': {
          engines: { kiki: '^0.4.0' },
          permissions: { uiPanel: true },
          panels: [
            {
              schemaVersion: 1,
              id: 'demo-panel',
              label: 'Demo Panel',
              slot: 'workspace',
              path: './panels/index.html',
            },
          ],
        },
      }),
      'utf8',
    );
    await writeFile(join(pluginSrc, 'panels', 'index.html'), '<html><body>demo</body></html>', 'utf8');
    await writeFile(
      join(pluginSrc, 'commands', 'ping.md'),
      '---\ndescription: Demo ping\n---\nPing from demo plugin.\n',
      'utf8',
    );

    await startTestServer('[experimental]\nworkspace_plugin_selection = true');
    const pluginService = server!.core.accessor.get(IPluginService);
    const plan = await pluginService.previewPlugin({ source: pluginSrc });
    await pluginService.installPlugin({
      source: pluginSrc,
      fingerprint: plan.fingerprint,
      consent: true,
      defaultEnabled: true,
    });

    const created1 = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral plugin 1',
    });
    expect(created1.body.code).toBe(0);
    const eph1 = created1.body.data.id;

    const usageBefore = await getJson<{ plugins: { id: string; effective: boolean; session_override?: string }[] }>(
      `/api/plugins/usage?session_id=${eph1}`,
    );
    expect(usageBefore.body.code).toBe(0);
    expect(usageBefore.body.data.plugins.find((p) => p.id === 'ephemeral-demo')?.effective).toBe(true);

    const panels = await getJson<{ panels: { pluginId: string; id: string }[] }>(
      `/api/plugins/panels?session_id=${eph1}`,
    );
    expect(panels.body.code).toBe(0);
    expect(panels.body.data.panels.some((p) => p.pluginId === 'ephemeral-demo' && p.id === 'demo-panel')).toBe(true);

    const panelDoc = await getJson<{ html: string; url: string }>(
      `/api/plugins/ephemeral-demo/panels/demo-panel/document?session_id=${eph1}`,
    );
    expect(panelDoc.body.code).toBe(0);
    expect(panelDoc.body.data.html).toContain('demo');

    const commands = await getJson<{ commands: { pluginId: string; name: string }[] }>(
      `/api/plugins/commands?session_id=${eph1}`,
    );
    expect(commands.body.code).toBe(0);
    expect(commands.body.data.commands.some((c) => c.pluginId === 'ephemeral-demo')).toBe(true);

    const bridgeSummary = await postJson<{ result: { id: string; title: string } }>(
      '/api/plugins/ephemeral-demo/panels/demo-panel/bridge',
      { method: 'session.summary', session_id: eph1 },
    );
    expect(bridgeSummary.body.code).toBe(0);
    expect(bridgeSummary.body.data.result).toMatchObject({ id: eph1, title: 'ephemeral plugin 1' });

    const toggleOff = await postJson<{ plugins: { id: string; effective: boolean; session_override?: string }[] }>(
      '/api/plugins/usage',
      { target: { session_id: eph1 }, plugin_id: 'ephemeral-demo', override: 'off' },
    );
    expect(toggleOff.body.code).toBe(0);
    expect(toggleOff.body.data.plugins.find((p) => p.id === 'ephemeral-demo')).toMatchObject({
      effective: false,
      session_override: 'off',
    });

    const usageDir = join(home, 'session-plugin-usage');
    expect(await listFilesRecursive(usageDir)).toEqual([]);

    const ended = await postJson<{ ended: boolean }>(`/api/sessions/${eph1}/ephemeral/end`, {});
    expect(ended.body.code).toBe(0);
    expect(await listFilesRecursive(usageDir)).toEqual([]);

    const created2 = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral plugin 2',
    });
    const eph2 = created2.body.data.id;
    const toggle2 = await postJson<unknown>('/api/plugins/usage', {
      target: { session_id: eph2 },
      plugin_id: 'ephemeral-demo',
      override: 'off',
    });
    expect(toggle2.body.code).toBe(0);
    expect(await listFilesRecursive(usageDir)).toEqual([]);

    const saved2 = await postJson<SessionWire>(`/api/sessions/${eph2}/ephemeral/save`, {});
    expect(saved2.body.code).toBe(0);

    const persistedUsage = await getJson<{ plugins: { id: string; effective: boolean; session_override?: string }[] }>(
      `/api/plugins/usage?session_id=${eph2}`,
    );
    expect(persistedUsage.body.code).toBe(0);
    expect(persistedUsage.body.data.plugins.find((p) => p.id === 'ephemeral-demo')).toMatchObject({
      effective: false,
      session_override: 'off',
    });
  });

  it('X1 & F1: exports and forks an ephemeral session from live scope without saving or mutating the source', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral export fork',
    });
    expect(created.body.code).toBe(0);
    const srcId = created.body.data.id;
    const workspaceId = created.body.data.workspace_id;

    const live = getLiveSessionById(server!.core.accessor, srcId)!;
    const main = await ensureMainAgent(live);
    const sessionScope = live.accessor.get(ISessionContext).scope();
    const blobBytes = Buffer.from('ephemeral-fork-and-export-blob-payload', 'utf8');
    const blobHash = sha256Hex(blobBytes);
    await server!.core.accessor.get(IBlobStore).put(`${agentScopeOf(sessionScope, MAIN_AGENT_ID)}/blobs`, blobHash, blobBytes);

    const taskId = main.accessor.get(IAgentTaskService).registerTask({
      idPrefix: 'bash',
      kind: 'process',
      description: 'forked task item',
      toInfo: (info) => ({ ...info, kind: 'process', command: 'echo fork', pid: 0, exitCode: 0 }),
      start: async (sink) => {
        sink.appendOutput('forked output bytes\n');
        await sink.settle({ status: 'completed' });
      },
    });
    await main.accessor.get(IAgentTaskService).wait(taskId);

    const exportRes = await fetch(`${base}/api/sessions/${srcId}/export`, {
      method: 'POST',
      headers: authHeaders(server!, { 'content-type': 'application/json' }),
      body: JSON.stringify({}),
    });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get('content-type')).toContain('application/zip');
    const zipBytes = Buffer.from(await exportRes.arrayBuffer());
    expect(zipBytes.byteLength).toBeGreaterThan(100);
    expect(zipBytes.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(zipBytes.includes(Buffer.from(blobHash, 'utf8'))).toBe(true);

    expect(server!.core.accessor.get(ISessionManager).isEphemeral(srcId)).toBe(true);
    expect(await server!.core.accessor.get(ISessionIndex).get(srcId)).toBeUndefined();
    expect((await stat(join(home, 'ephemeral', workspaceId, srcId))).isDirectory()).toBe(true);

    const forked = await postJson<SessionWire>(`/api/sessions/${srcId}:fork`, {
      title: 'forked from ephemeral',
    });
    expect(forked.body.code, JSON.stringify(forked.body)).toBe(0);
    const forkId = forked.body.data.id;
    expect(forked.body.data.ephemeral).toBeUndefined();

    expect(server!.core.accessor.get(ISessionManager).isEphemeral(srcId)).toBe(true);
    const endedSrc = await postJson<{ ended: boolean }>(`/api/sessions/${srcId}/ephemeral/end`, {});
    expect(endedSrc.body.code).toBe(0);
    await expect(stat(join(home, 'ephemeral', workspaceId, srcId))).rejects.toMatchObject({ code: 'ENOENT' });

    await closeSessionById(server!.core.accessor, forkId);
    const forkedBlobRes = await fetch(
      `${base}/api/sessions/${forkId}/media/${encodeURIComponent(`blobref:main:${blobHash}`)}`,
      { headers: authHeaders(server!) },
    );
    expect(forkedBlobRes.status).toBe(200);
    expect(Buffer.from(await forkedBlobRes.arrayBuffer())).toEqual(blobBytes);

    const forkedTasks = await getJson<{ items: { id: string }[] }>(`/api/sessions/${forkId}/tasks`);
    expect(forkedTasks.body.code).toBe(0);
    expect(forkedTasks.body.data.items.map((item) => item.id)).toContain(taskId);
  });

  it('L1: recovers live handle on pre-move save failure, retries post-move publish without repeating move, and rewrites agents.*.homedir', async () => {
    const created1 = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'l1 pre-move recovery',
    });
    const id1 = created1.body.data.id;
    const wsId = created1.body.data.workspace_id;
    const live1 = getLiveSessionById(server!.core.accessor, id1)!;
    await ensureMainAgent(live1);
    await vi.waitFor(() => {
      expect(live1.accessor.get(ISessionActivityView).state().busy).toBe(false);
    }, { timeout: 5_000 });

    const storage = server!.core.accessor.get(IFileSystemStorageService);
    const origMove = storage.moveDirectory.bind(storage);
    const moveSpy = vi.spyOn(storage, 'moveDirectory').mockImplementationOnce(async () => {
      throw new Error('simulated pre-move disk failure');
    });

    const failedPreMove = await postJson<unknown>(`/api/sessions/${id1}/ephemeral/save`, {});
    expect(failedPreMove.body.code, JSON.stringify(failedPreMove.body)).not.toBe(0);
    expect(failedPreMove.body.msg, JSON.stringify(failedPreMove.body)).toContain('simulated pre-move disk failure');
    expect(server!.core.accessor.get(ISessionManager).isEphemeral(id1)).toBe(true);
    expect(getLiveSessionById(server!.core.accessor, id1)).toBeDefined();
    expect(
      (await getJson<{ items: SessionWire[] }>('/api/sessions/ephemeral')).body.data.items.map((s) => s.id),
    ).toContain(id1);
    expect((await stat(join(home, 'ephemeral', wsId, id1))).isDirectory()).toBe(true);

    moveSpy.mockImplementation(origMove);
    const retried1 = await postJson<SessionWire>(`/api/sessions/${id1}/ephemeral/save`, {});
    expect(retried1.body.code, JSON.stringify(retried1.body)).toBe(0);
    await expect(stat(join(home, 'ephemeral', wsId, id1))).rejects.toMatchObject({ code: 'ENOENT' });

    const savedState1 = JSON.parse(
      await readFile(join(home, 'sessions', wsId, id1, 'state.json'), 'utf8'),
    ) as SessionMeta;
    const expectedMainHome1 = resolve(join(home, 'sessions', wsId, id1, 'agents', MAIN_AGENT_ID));
    expect(resolve(savedState1.agents?.[MAIN_AGENT_ID]?.homedir ?? '')).toBe(expectedMainHome1);

    moveSpy.mockRestore();

    const created2 = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'l1 post-move publish retry',
    });
    const id2 = created2.body.data.id;
    const live2 = getLiveSessionById(server!.core.accessor, id2)!;
    await ensureMainAgent(live2);
    await vi.waitFor(() => {
      expect(live2.accessor.get(ISessionActivityView).state().busy).toBe(false);
    }, { timeout: 5_000 });

    const moveCountSpy = vi.spyOn(storage, 'moveDirectory');
    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const origFlush = appendLog.flush.bind(appendLog);
    let failedIndexFlushOnce = false;
    const flushSpy = vi.spyOn(appendLog, 'flush').mockImplementation(async (scope: string, key: string) => {
      if (!failedIndexFlushOnce && scope === '' && key === 'session_index.jsonl') {
        failedIndexFlushOnce = true;
        throw new Error('simulated post-move index flush failure');
      }
      return origFlush(scope, key);
    });

    const failedPostMove = await postJson<unknown>(`/api/sessions/${id2}/ephemeral/save`, {});
    expect(failedPostMove.body.code).not.toBe(0);
    expect(moveCountSpy).toHaveBeenCalledTimes(1);
    expect(server!.core.accessor.get(ISessionManager).isEphemeral(id2)).toBe(true);
    expect((await stat(join(home, 'sessions', wsId, id2))).isDirectory()).toBe(true);

    const retried2 = await postJson<SessionWire>(`/api/sessions/${id2}/ephemeral/save`, {});
    expect(retried2.body.code).toBe(0);
    expect(moveCountSpy).toHaveBeenCalledTimes(1);
    expect(server!.core.accessor.get(ISessionManager).isEphemeral(id2)).toBe(false);
    await expect(stat(join(home, 'ephemeral', wsId, id2))).rejects.toMatchObject({ code: 'ENOENT' });

    const savedState2 = JSON.parse(
      await readFile(join(home, 'sessions', wsId, id2, 'state.json'), 'utf8'),
    ) as SessionMeta;
    expect(resolve(savedState2.agents?.[MAIN_AGENT_ID]?.homedir ?? '')).toBe(
      resolve(join(home, 'sessions', wsId, id2, 'agents', MAIN_AGENT_ID)),
    );

    flushSpy.mockRestore();
    moveCountSpy.mockRestore();
  });

  it('A1/U1: resolves released subagent profile, compaction, references, and panel metrics from ephemeral scope without creating SQLite usage read model', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral released subagent',
    });
    expect(created.body.code).toBe(0);
    const sessionId = created.body.data.id;

    const live = getLiveSessionById(server!.core.accessor, sessionId)!;
    const lifecycle = live.accessor.get(IAgentLifecycleService);
    const sessionScope = live.accessor.get(ISessionContext).scope();

    const child = await lifecycle.create({
      agentId: 'sub-released-eph',
      delegator: { kind: 'agent', agentId: MAIN_AGENT_ID },
      binding: { profile: 'explore', model: 'stub-alt', thinking: 'high' },
    });
    const childWireScope = agentScopeOf(sessionScope, child.id);
    await lifecycle.remove(child.id);
    expect(lifecycle.get(child.id)).toBeUndefined();

    const appendLog = server!.core.accessor.get(IAppendLogStore);
    appendLog.append(
      childWireScope,
      'wire.jsonl',
      new UsageRecord({
        model: 'stub-alt',
        usage: { inputOther: 40, output: 15, inputCacheRead: 5, inputCacheCreation: 0 },
        usageScope: 'turn',
        turnId: 1,
        usageKnown: true,
      }).serialize(),
    );
    await appendLog.flush(childWireScope, 'wire.jsonl');

    const caps = await getJson<{
      profile?: { model?: string; thinking_effort?: string };
      metrics?: Record<string, {
        inputTokens: number | null;
        outputTokens: number | null;
        totalTokens: number | null;
        usageComplete: boolean;
      }>;
    }>(`/api/agents/capabilities?session_id=${sessionId}&agent_id=${child.id}`);
    expect(caps.body.code).toBe(0);
    expect(caps.body.data.profile).toMatchObject({
      model: 'stub-alt',
      thinking_effort: 'high',
    });
    expect(caps.body.data.metrics?.[child.id]).toMatchObject({
      inputTokens: 45,
      outputTokens: 15,
      totalTokens: 60,
      usageComplete: true,
    });

    const compact = await getJson<{ effectiveMaxContextTokens: number }>(
      `/api/sessions/${sessionId}/agents/${child.id}/auto-compact?observe=true`,
    );
    expect(compact.body.code).toBe(0);
    expect(compact.body.data.effectiveMaxContextTokens).toBe(2000);

    const strategy = await getJson<{ strategy: string }>(
      `/api/sessions/${sessionId}/agents/${child.id}/context-strategy?observe=true`,
    );
    expect(strategy.body.code).toBe(0);
    expect(strategy.body.data.strategy).toBeTruthy();

    const refs = await getJson<{ items: unknown[]; delegation_available: boolean }>(
      `/api/agents/references?session_id=${sessionId}&agent_id=${child.id}`,
    );
    expect(refs.body.code).toBe(0);

    const workspaceId = created.body.data.workspace_id;
    const publishedSqlUsage = await usageRuntime(server!.core).service.readPublishedAgentUsage(
      workspaceId,
      sessionId,
      [child.id],
    );
    expect(publishedSqlUsage[child.id]?.records ?? []).toEqual([]);
    expect(publishedSqlUsage[child.id]?.totals).toBeUndefined();
    expect(await server!.core.accessor.get(ISessionIndex).get(sessionId)).toBeUndefined();
  });

  it('F1: targeted ephemeral fork excludes truncated turn media, metadata, attachments, and export ZIP entries while full fork retains all', async () => {
    await server!.close();
    server = undefined;

    const fixtureModel = {
      id: 'stub',
      name: 'stub',
      aliases: [],
      protocol: 'openai',
      headers: {},
      capabilities: {
        image_in: true,
        video_in: false,
        audio_in: true,
        thinking: true,
        tool_use: false,
        max_context_tokens: 100000,
      },
      maxContextSize: 100000,
      supportEfforts: ['low', 'high'],
      defaultEffort: 'high',
      alwaysThinking: false,
      providerName: 'stub',
      imagePolicy: { acceptedTypes: new Set(['image/png']), convertUnsupported: 'off' },
      authProvider: { getAuth: async () => ({ apiKey: 'fixture' }) },
    } as Model;

    const modelCatalog: IModelCatalog = {
      _serviceBrand: undefined,
      get: () => fixtureModel,
      getRequester: () => ({
        model: fixtureModel,
        request: async function* () {
          yield {
            type: 'finish' as const,
            message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'ack' }], toolCalls: [] },
            providerFinishReason: 'completed' as const,
          };
        },
      }),
      getConnectionRequester: () => { throw new Error('not exercised'); },
      getConnectionEndpoint: () => { throw new Error('not exercised'); },
      inspect: () => { throw new Error('not exercised'); },
      ping: () => { throw new Error('not exercised'); },
      findByName: () => [],
      listModels: async () => [],
      listProviders: async () => [],
      getProvider: async () => { throw new Error('not exercised'); },
      setDefaultModel: async () => { throw new Error('not exercised'); },
    };

    await startTestServer('', [
      [IModelCatalog, modelCatalog],
      [IAuthSummaryService, {
        _serviceBrand: undefined,
        summarize: async () => [],
        ensureReady: async () => {},
      }],
    ]);

    const uploadFile = async (bytes: Uint8Array, name: string, mediaType: string): Promise<string> => {
      const form = new FormData();
      form.set('file', new Blob([Uint8Array.from(bytes).buffer], { type: mediaType }), name);
      const res = await fetch(`${base}/api/files`, {
        method: 'POST',
        headers: authHeaders(server!),
        body: form,
      });
      const body = (await res.json()) as Envelope<{ id: string }>;
      expect(body.code, JSON.stringify(body)).toBe(0);
      return body.data.id;
    };

    const deleteStagedFile = async (fileId: string): Promise<void> => {
      const res = await fetch(`${base}/api/files/${fileId}`, {
        method: 'DELETE',
        headers: authHeaders(server!),
      });
      const body = (await res.json()) as Envelope<{ deleted: boolean }>;
      expect(body.code, JSON.stringify(body)).toBe(0);
      expect(body.data.deleted).toBe(true);
    };

    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral targeted fork media',
    });
    expect(created.body.code, JSON.stringify(created.body)).toBe(0);
    const srcId = created.body.data.id;
    const workspaceId = created.body.data.workspace_id;

    const live = getLiveSessionById(server!.core.accessor, srcId)!;
    const main = await ensureMainAgent(live);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });

    const pngA = solidPng(4, 4);
    const oggB = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
    const fileA = await uploadFile(pngA, 'keep-a.png', 'image/png');
    const fileB = await uploadFile(oggB, 'drop-b.ogg', 'audio/ogg');

    const promptA = await postJson<{ prompt_id: string; user_message_id: string }>(
      `/api/sessions/${srcId}/prompts`,
      {
        content: [
          { type: 'text', text: 'Turn A with kept image' },
          { type: 'image', source: { kind: 'file', file_id: fileA }, name: 'keep-a.png' },
        ],
      },
    );
    expect(promptA.body.code, JSON.stringify(promptA.body)).toBe(0);
    await vi.waitFor(() => {
      const prompts = main.accessor.get(IAgentPromptService).list();
      expect(prompts.active).toBeUndefined();
      expect(prompts.pending).toEqual([]);
      expect(live.accessor.get(ISessionActivityView).state().busy).toBe(false);
    }, { timeout: 5_000 });

    const promptB = await postJson<{ prompt_id: string; user_message_id: string }>(
      `/api/sessions/${srcId}/prompts`,
      {
        content: [
          { type: 'text', text: 'Turn B with truncated audio' },
          { type: 'audio', source: { kind: 'file', file_id: fileB }, name: 'drop-b.ogg' },
        ],
      },
    );
    expect(promptB.body.code, JSON.stringify(promptB.body)).toBe(0);
    await vi.waitFor(() => {
      const prompts = main.accessor.get(IAgentPromptService).list();
      expect(prompts.active).toBeUndefined();
      expect(prompts.pending).toEqual([]);
      expect(live.accessor.get(ISessionActivityView).state().busy).toBe(false);
    }, { timeout: 5_000 });

    await deleteStagedFile(fileA);
    await deleteStagedFile(fileB);

    const targetedFork = await postJson<SessionWire>(`/api/sessions/${srcId}:fork`, {
      through_message_id: promptA.body.data.user_message_id,
      title: 'targeted fork through A',
    });
    expect(targetedFork.body.code, JSON.stringify(targetedFork.body)).toBe(0);
    const targetedForkId = targetedFork.body.data.id;

    const fullFork = await postJson<SessionWire>(`/api/sessions/${srcId}:fork`, {
      title: 'full fork keeps all',
    });
    expect(fullFork.body.code, JSON.stringify(fullFork.body)).toBe(0);
    const fullForkId = fullFork.body.data.id;

    const ended = await postJson<{ ended: boolean }>(`/api/sessions/${srcId}/ephemeral/end`, {});
    expect(ended.body.code, JSON.stringify(ended.body)).toBe(0);
    await expect(stat(join(home, 'ephemeral', workspaceId, srcId))).rejects.toMatchObject({ code: 'ENOENT' });

    const targetedMediaA = await fetch(`${base}/api/sessions/${targetedForkId}/media/${encodeURIComponent(fileA)}`, {
      headers: authHeaders(server!),
    });
    expect(targetedMediaA.status).toBe(200);
    expect(Buffer.from(await targetedMediaA.arrayBuffer())).toEqual(pngA);

    const targetedMediaB = await fetch(`${base}/api/sessions/${targetedForkId}/media/${encodeURIComponent(fileB)}`, {
      headers: authHeaders(server!),
    });
    expect(targetedMediaB.status).toBe(404);
    expect(((await targetedMediaB.json()) as Envelope<unknown>).code).toBe(ErrorCode.FILE_NOT_FOUND);

    const targetedFiles = await listFilesRecursive(join(home, 'sessions', workspaceId, targetedForkId));
    expect(targetedFiles.some((file) => file.includes(fileA))).toBe(true);
    expect(targetedFiles.filter((file) => file.includes(fileB))).toEqual([]);

    const exportRes = await fetch(`${base}/api/sessions/${targetedForkId}/export`, {
      method: 'POST',
      headers: authHeaders(server!, { 'content-type': 'application/json' }),
      body: JSON.stringify({}),
    });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get('content-type')).toContain('application/zip');
    const zipBytes = Buffer.from(await exportRes.arrayBuffer());
    expect(zipBytes.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(zipBytes.includes(Buffer.from(fileA, 'utf8'))).toBe(true);
    expect(zipBytes.includes(Buffer.from(fileB, 'utf8'))).toBe(false);
    expect(zipBytes.includes(oggB)).toBe(false);

    const fullMediaA = await fetch(`${base}/api/sessions/${fullForkId}/media/${encodeURIComponent(fileA)}`, {
      headers: authHeaders(server!),
    });
    expect(fullMediaA.status).toBe(200);
    expect(Buffer.from(await fullMediaA.arrayBuffer())).toEqual(pngA);

    const fullMediaB = await fetch(`${base}/api/sessions/${fullForkId}/media/${encodeURIComponent(fileB)}`, {
      headers: authHeaders(server!),
    });
    expect(fullMediaB.status).toBe(200);
    expect(Buffer.from(await fullMediaB.arrayBuffer())).toEqual(oggB);
  });

  it('F1 (R2): targeted ephemeral fork after :edit undo excludes undone B media, wire, and decompressed ZIP entries while preserving A prime, cold restore, and continuation', async () => {
    await server!.close();
    server = undefined;

    let replyCounter = 0;
    const fixtureModel = {
      id: 'stub',
      name: 'stub',
      aliases: [],
      protocol: 'openai',
      headers: {},
      capabilities: {
        image_in: true,
        video_in: false,
        audio_in: true,
        thinking: true,
        tool_use: false,
        max_context_tokens: 100000,
      },
      maxContextSize: 100000,
      supportEfforts: ['low', 'high'],
      defaultEffort: 'high',
      alwaysThinking: false,
      providerName: 'stub',
      imagePolicy: { acceptedTypes: new Set(['image/png']), convertUnsupported: 'off' },
      authProvider: { getAuth: async () => ({ apiKey: 'fixture' }) },
    } as Model;

    const modelCatalog: IModelCatalog = {
      _serviceBrand: undefined,
      get: () => fixtureModel,
      getRequester: () => ({
        model: fixtureModel,
        request: async function* () {
          replyCounter += 1;
          yield {
            type: 'finish' as const,
            message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: `ack-${String(replyCounter)}` }], toolCalls: [] },
            providerFinishReason: 'completed' as const,
          };
        },
      }),
      getConnectionRequester: () => { throw new Error('not exercised'); },
      getConnectionEndpoint: () => { throw new Error('not exercised'); },
      inspect: () => { throw new Error('not exercised'); },
      ping: () => { throw new Error('not exercised'); },
      findByName: () => [],
      listModels: async () => [],
      listProviders: async () => [],
      getProvider: async () => { throw new Error('not exercised'); },
      setDefaultModel: async () => { throw new Error('not exercised'); },
    };

    await startTestServer('', [
      [IModelCatalog, modelCatalog],
      [IAuthSummaryService, {
        _serviceBrand: undefined,
        summarize: async () => [],
        ensureReady: async () => {},
      }],
    ]);

    const uploadFile = async (bytes: Uint8Array, name: string, mediaType: string): Promise<string> => {
      const form = new FormData();
      form.set('file', new Blob([Uint8Array.from(bytes).buffer], { type: mediaType }), name);
      const res = await fetch(`${base}/api/files`, {
        method: 'POST',
        headers: authHeaders(server!),
        body: form,
      });
      const body = (await res.json()) as Envelope<{ id: string }>;
      expect(body.code, JSON.stringify(body)).toBe(0);
      return body.data.id;
    };

    const deleteStagedFile = async (fileId: string): Promise<void> => {
      const res = await fetch(`${base}/api/files/${fileId}`, {
        method: 'DELETE',
        headers: authHeaders(server!),
      });
      const body = (await res.json()) as Envelope<{ deleted: boolean }>;
      expect(body.code, JSON.stringify(body)).toBe(0);
      expect(body.data.deleted).toBe(true);
    };

    const waitIdle = async (sessionId: string): Promise<void> => {
      await vi.waitFor(() => {
        const liveSession = getLiveSessionById(server!.core.accessor, sessionId);
        expect(liveSession).toBeDefined();
        const mainAgent = liveSession!.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
        expect(mainAgent).toBeDefined();
        const prompts = mainAgent!.accessor.get(IAgentPromptService).list();
        expect(prompts.active).toBeUndefined();
        expect(prompts.pending).toEqual([]);
        expect(liveSession!.accessor.get(ISessionActivityView).state().busy).toBe(false);
      }, { timeout: 5_000 });
    };

    const stableCursor = async (sessionId: string): Promise<{ seq: number; epoch: string }> =>
      vi.waitFor(async () => {
        const first = await getJson<{ as_of_seq: number; epoch: string }>(`/api/sessions/${sessionId}/snapshot`);
        expect(first.body.code, JSON.stringify(first.body)).toBe(0);
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
        const second = await getJson<{ as_of_seq: number; epoch: string }>(`/api/sessions/${sessionId}/snapshot`);
        expect(second.body.code, JSON.stringify(second.body)).toBe(0);
        expect(second.body.data.as_of_seq).toBe(first.body.data.as_of_seq);
        expect(second.body.data.epoch).toBe(first.body.data.epoch);
        return { seq: second.body.data.as_of_seq, epoch: second.body.data.epoch };
      }, { timeout: 5_000 });

    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd },
      ephemeral: true,
      title: 'ephemeral edit undo targeted fork',
    });
    expect(created.body.code, JSON.stringify(created.body)).toBe(0);
    const srcId = created.body.data.id;
    const workspaceId = created.body.data.workspace_id;

    const live = getLiveSessionById(server!.core.accessor, srcId)!;
    const main = await ensureMainAgent(live);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });

    const pngA = solidPng(4, 4);
    const oggB = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09]);
    const fileA = await uploadFile(pngA, 'shared-a.png', 'image/png');
    const fileB = await uploadFile(oggB, 'second-only.ogg', 'audio/ogg');

    const promptA = await postJson<{ prompt_id: string; user_message_id: string }>(
      `/api/sessions/${srcId}/prompts`,
      {
        content: [
          { type: 'text', text: 'first-original' },
          { type: 'image', source: { kind: 'file', file_id: fileA }, name: 'shared-a.png' },
        ],
      },
    );
    expect(promptA.body.code, JSON.stringify(promptA.body)).toBe(0);
    await waitIdle(srcId);

    const msgA = promptA.body.data.user_message_id;

    const promptB = await postJson<{ prompt_id: string; user_message_id: string }>(
      `/api/sessions/${srcId}/prompts`,
      {
        content: [
          { type: 'text', text: 'EXCLUDED-B-1636' },
          { type: 'audio', source: { kind: 'file', file_id: fileB }, name: 'second-only.ogg' },
        ],
      },
    );
    expect(promptB.body.code, JSON.stringify(promptB.body)).toBe(0);
    await waitIdle(srcId);

    await deleteStagedFile(fileA);
    await deleteStagedFile(fileB);

    const controlFork = await postJson<SessionWire>(`/api/sessions/${srcId}:fork`, {
      through_message_id: msgA,
      expected_cursor: await stableCursor(srcId),
      title: 'control fork through A before edit',
    });
    expect(controlFork.body.code, JSON.stringify(controlFork.body)).toBe(0);
    const controlForkId = controlFork.body.data.id;

    const edited = await postJson<{ prompt_id: string; user_message_id: string }>(
      `/api/sessions/${srcId}/messages/${encodeURIComponent(msgA)}:edit`,
      {
        expected_cursor: await stableCursor(srcId),
        content: [
          { type: 'text', text: 'revised-first' },
          { type: 'image', source: { kind: 'file', file_id: fileA }, name: 'shared-a.png' },
        ],
      },
    );
    expect(edited.body.code, JSON.stringify(edited.body)).toBe(0);
    expect(edited.body.data.user_message_id).toBe(msgA);
    await waitIdle(srcId);

    const editedFork = await postJson<SessionWire>(`/api/sessions/${srcId}:fork`, {
      through_message_id: msgA,
      expected_cursor: await stableCursor(srcId),
      title: 'targeted fork through edited A prime',
    });
    expect(editedFork.body.code, JSON.stringify(editedFork.body)).toBe(0);
    const editedForkId = editedFork.body.data.id;

    const srcAfterEditTranscript = await getJson<TranscriptResponse>(
      `/api/sessions/${srcId}/transcript?agent_id=main&transcript_coverage_version=2`,
    );
    expect(srcAfterEditTranscript.body.code, JSON.stringify(srcAfterEditTranscript.body)).toBe(0);
    const assistantBlockAfterEdit = agentTranscriptToBlocks(srcAfterEditTranscript.body.data)
      .findLast((block) => block.kind === 'assistant');
    const assistantMessageIdAfterEdit = assistantBlockAfterEdit === undefined
      ? undefined
      : assistantMessageIdFromBlock(assistantBlockAfterEdit);
    expect(assistantMessageIdAfterEdit).toBeTruthy();

    const editedAssistantFork = await postJson<SessionWire>(`/api/sessions/${srcId}:fork`, {
      through_message_id: assistantMessageIdAfterEdit!,
      expected_cursor: await stableCursor(srcId),
      title: 'targeted fork through edited A prime assistant reply',
    });
    expect(editedAssistantFork.body.code, JSON.stringify(editedAssistantFork.body)).toBe(0);
    const editedAssistantForkId = editedAssistantFork.body.data.id;

    const fullFork = await postJson<SessionWire>(`/api/sessions/${srcId}:fork`, {
      title: 'full fork after edit keeps raw source history',
    });
    expect(fullFork.body.code, JSON.stringify(fullFork.body)).toBe(0);
    const fullForkId = fullFork.body.data.id;

    const ended = await postJson<{ ended: boolean }>(`/api/sessions/${srcId}/ephemeral/end`, {});
    expect(ended.body.code, JSON.stringify(ended.body)).toBe(0);
    await expect(stat(join(home, 'ephemeral', workspaceId, srcId))).rejects.toMatchObject({ code: 'ENOENT' });

    await closeSessionById(server!.core.accessor, controlForkId);
    await closeSessionById(server!.core.accessor, editedForkId);
    await closeSessionById(server!.core.accessor, editedAssistantForkId);
    await closeSessionById(server!.core.accessor, fullForkId);

    const verifyExcludedFromFork = async (
      forkId: string,
      expectedUserText: string,
      expectedAssistantCount: number,
    ): Promise<void> => {
      const messagesRes = await getJson<{ items: Array<{ id: string; role: string; content: Array<{ type: string; text?: string }> }> }>(
        `/api/sessions/${forkId}/messages?page_size=100`,
      );
      expect(messagesRes.body.code, JSON.stringify(messagesRes.body)).toBe(0);
      const userItems = messagesRes.body.data.items.filter((item) => item.role === 'user');
      const assistantItems = messagesRes.body.data.items.filter((item) => item.role === 'assistant');
      expect(userItems.some((item) => item.id === msgA)).toBe(true);
      expect(assistantItems).toHaveLength(expectedAssistantCount);
      expect(JSON.stringify(messagesRes.body.data.items)).toContain(expectedUserText);
      expect(JSON.stringify(messagesRes.body.data.items)).not.toContain('EXCLUDED-B-1636');

      const transcriptRes = await getJson<{ items?: Array<{ kind?: string; message?: { messageId?: string }; prompt?: string }> }>(
        `/api/sessions/${forkId}/transcript?agent_id=main&transcript_coverage_version=2`,
      );
      expect(transcriptRes.body.code, JSON.stringify(transcriptRes.body)).toBe(0);
      expect(JSON.stringify(transcriptRes.body.data)).toContain(expectedUserText);
      expect(JSON.stringify(transcriptRes.body.data)).not.toContain('EXCLUDED-B-1636');

      const mediaA = await fetch(`${base}/api/sessions/${forkId}/media/${encodeURIComponent(fileA)}`, {
        headers: authHeaders(server!),
      });
      expect(mediaA.status).toBe(200);
      expect(Buffer.from(await mediaA.arrayBuffer())).toEqual(pngA);

      const mediaB = await fetch(`${base}/api/sessions/${forkId}/media/${encodeURIComponent(fileB)}`, {
        headers: authHeaders(server!),
      });
      expect(mediaB.status).toBe(404);
      expect(((await mediaB.json()) as Envelope<unknown>).code).toBe(ErrorCode.FILE_NOT_FOUND);

      const forkDir = join(home, 'sessions', workspaceId, forkId);
      const forkFiles = await listFilesRecursive(forkDir);
      expect(forkFiles.some((file) => file.includes(fileA))).toBe(true);
      expect(forkFiles.filter((file) => file.includes(fileB) || file.includes('second-only.ogg'))).toEqual([]);
      for (const filePath of forkFiles) {
        const bytes = await readFile(filePath);
        expect(bytes.includes(oggB), `unexpected B audio bytes in ${filePath}`).toBe(false);
        expect(bytes.includes(Buffer.from(fileB, 'utf8')), `unexpected B file id in ${filePath}`).toBe(false);
        expect(bytes.includes(Buffer.from('EXCLUDED-B-1636', 'utf8')), `unexpected B marker in ${filePath}`).toBe(false);
        expect(bytes.includes(Buffer.from('second-only.ogg', 'utf8')), `unexpected B name in ${filePath}`).toBe(false);
      }

      const exportRes = await fetch(`${base}/api/sessions/${forkId}/export`, {
        method: 'POST',
        headers: authHeaders(server!, { 'content-type': 'application/json' }),
        body: JSON.stringify({}),
      });
      expect(exportRes.status).toBe(200);
      const zipEntries = readZipEntries(Buffer.from(await exportRes.arrayBuffer()));
      expect([...zipEntries.keys()].some((name) => name.includes(fileA))).toBe(true);
      for (const [entryName, entryBytes] of zipEntries) {
        expect(entryName.includes(fileB), `unexpected B entry name ${entryName}`).toBe(false);
        expect(entryName.includes('second-only.ogg'), `unexpected B filename ${entryName}`).toBe(false);
        expect(entryBytes.includes(oggB), `unexpected B audio bytes in ZIP ${entryName}`).toBe(false);
        expect(entryBytes.includes(Buffer.from(fileB, 'utf8')), `unexpected B file id in ZIP ${entryName}`).toBe(false);
        expect(entryBytes.includes(Buffer.from('EXCLUDED-B-1636', 'utf8')), `unexpected B marker in ZIP ${entryName}`).toBe(false);
        expect(entryBytes.includes(Buffer.from('second-only.ogg', 'utf8')), `unexpected B name in ZIP ${entryName}`).toBe(false);
      }
    };

    await verifyExcludedFromFork(controlForkId, 'first-original', 0);
    await verifyExcludedFromFork(editedForkId, 'revised-first', 0);
    await verifyExcludedFromFork(editedAssistantForkId, 'revised-first', 1);

    const fullMediaA = await fetch(`${base}/api/sessions/${fullForkId}/media/${encodeURIComponent(fileA)}`, {
      headers: authHeaders(server!),
    });
    expect(fullMediaA.status).toBe(200);
    expect(Buffer.from(await fullMediaA.arrayBuffer())).toEqual(pngA);

    const fullMediaB = await fetch(`${base}/api/sessions/${fullForkId}/media/${encodeURIComponent(fileB)}`, {
      headers: authHeaders(server!),
    });
    expect(fullMediaB.status).toBe(200);
    expect(Buffer.from(await fullMediaB.arrayBuffer())).toEqual(oggB);

    const resumedFollowUp = await postJson<{ prompt_id: string; user_message_id: string }>(
      `/api/sessions/${editedForkId}/prompts`,
      { content: [{ type: 'text', text: 'follow-up after cold edit fork' }] },
    );
    expect(resumedFollowUp.body.code, JSON.stringify(resumedFollowUp.body)).toBe(0);
    await waitIdle(editedForkId);

    const resumedMessages = await getJson<{ items: Array<{ id: string; role: string; content: Array<{ type: string; text?: string }> }> }>(
      `/api/sessions/${editedForkId}/messages?page_size=100`,
    );
    expect(resumedMessages.body.code, JSON.stringify(resumedMessages.body)).toBe(0);
    const resumedJson = JSON.stringify(resumedMessages.body.data.items);
    expect(resumedJson).toContain('revised-first');
    expect(resumedJson).toContain('follow-up after cold edit fork');
    expect(resumedJson).not.toContain('EXCLUDED-B-1636');
  });
});
