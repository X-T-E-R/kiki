import { afterEach, describe, expect, it, vi } from 'vitest';
import { get } from 'node:http';
import { createHash } from 'node:crypto';
import { IBlobStore } from '@kiki/agent-core-v2/persistence/interface/blobStore';
import { CanonicalEntityPreparingError } from '../src/services/history/historyCanonicalReader';
import * as sessionOperation from '../src/lib/sessionOperationLease';
import * as imageValidation from '@kiki/agent-core-v2/agent/media/image-compress';
import { installErrorHandler } from '../src/error-handler';
import Fastify from 'fastify';
import { createKlient } from '@kiki/klient/http';
import { AgentTranscript, TranscriptFactReducer, TranscriptWireAdapter, contentOriginalFileId, jsonBytes, type TranscriptAttachment, transcriptTurnSchema } from '@kiki/transcript';
import { boundedEntity, readContentSegment } from '../src/transport/klient/boundedContent';
import { IAgentProfileService, IAgentPromptService, IAgentSkillService, IBootstrapService, IFileService, ISessionContext, ISessionIndex, ISessionManager, ISessionMediaStore as SessionMediaStoreToken, ISessionMetadata, ISessionSkillCatalog, ITelemetryService, type Scope } from '@kiki/agent-core-v2';
import * as mainAgent from '../src/transport/mainAgent';
import * as promptMedia from '../src/lib/promptMedia';
import { registerSkillsRoutes } from '../src/routes/skills';
import { openSessionMedia, registerSessionMediaRoutes } from '../src/routes/sessionMedia';
import type { TranscriptService } from '../src/services/transcript/transcriptService';
import { boundedTranscriptOps, boundedTranscriptSnapshot } from '../src/transport/klient/boundedTranscript';
import { inlineMediaFile, openPublishedInlineMedia, parseInlineMediaIdentity } from '../src/services/inlineMedia';
import { publishedInlineMediaReader } from '../src/services/publishedMedia';
import { resolvePromptSessionMediaRefs } from '../src/lib/promptMedia';
import type { ISessionMediaStore } from '@kiki/agent-core-v2/agent/media/sessionMediaStore';
import type { PromptSubmission } from '@kiki/protocol';

function bitmap(): Buffer {
  const bytes = Buffer.alloc(54 + 800 * 3 * 600);
  bytes.write('BM'); bytes.writeUInt32LE(bytes.length, 2); bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14); bytes.writeInt32LE(800, 18); bytes.writeInt32LE(600, 22);
  bytes.writeUInt16LE(1, 26); bytes.writeUInt16LE(24, 28);
  return bytes;
}

const servers: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });

describe('canonical inline media original', () => {
  it('hydrates published live frame and attachment handles from offloaded canonical blobs after preparing slices', async () => {
    const original = bitmap();
    const url = `data:image/bmp;base64,${original.toString('base64')}`;
    const hash = createHash('sha256').update(original.toString('base64')).digest('hex');
    const source = { kind: 'frame' as const, id: 'f1', turnId: 't1', stepId: 's1' };
    const frame = { kind: 'tool', frameId: 'f1', name: 'ReadMediaFile', toolCallId: 'call', state: 'done', output: [{ type: 'image_url', imageUrl: { url } }] };
    const attachment: TranscriptAttachment = { attachmentId: 'tool-image', name: 'image.bmp', mediaType: 'image/bmp', source: { kind: 'url', url } };
    const snapshot = boundedTranscriptSnapshot({ items: [], tasks: [], attachments: [attachment], prompts: [], interactions: [], todos: [], meta: {} }, 'child');
    const attachmentSource = snapshot.attachments[0]!.source;
    if (attachmentSource?.kind !== 'session_media') throw new Error('Expected attachment handle');
    const projected = boundedEntity(frame, source, undefined, 'child') as unknown as { output: { source: { file_id: string } }[] };
    const fileId = projected.output[0]!.source.file_id;
    const blobUrl = `blobref:image/bmp;${hash}`;
    let preparing = 2;
    let changed = false;
    const service = {
      readCanonicalEntity: vi.fn(async () => {
        if (preparing-- > 0) throw new CanonicalEntityPreparingError();
        return { ...frame, output: [{ type: 'image_url', imageUrl: { url: changed ? `blobref:image/bmp;${'0'.repeat(64)}` : blobUrl } }] };
      }),
      forSessionLive: () => undefined,
      readColdSnapshot: async () => ({ items: [], tasks: [], attachments: [{ ...attachment, source: { kind: 'url', url: blobUrl } }], prompts: [], interactions: [], todos: [], meta: {} }),
    } as unknown as TranscriptService;
    const blobs = { get: vi.fn(async (_scope: string, id: string) => id === hash ? original : undefined) };
    const services = new Map<unknown, unknown>([
      [ISessionIndex, { get: async () => ({ workspaceId: 'workspace' }) }],
      [IBootstrapService, { scope: () => 'sessions' }], [IBlobStore, blobs],
    ]);
    const core = { accessor: { get: (token: unknown) => services.get(token) } } as unknown as Scope;
    const app = Fastify(); servers.push(app); installErrorHandler(app);
    registerSessionMediaRoutes(app as unknown as Parameters<typeof registerSessionMediaRoutes>[0], core, service);
    for (const id of [fileId, attachmentSource.fileId]) {
      const path = `/sessions/example/media/${encodeURIComponent(id)}`;
      const download = await app.inject({ url: path, headers: { range: 'bytes=0-63' } });
      expect(download.statusCode).toBe(206);
      expect(download.rawPayload).toEqual(original.subarray(0, 64));
      expect(download.headers['content-type']).toContain('image/bmp');
      expect((await app.inject({ url: `${path}/preview` })).statusCode).toBe(200);
      expect((await app.inject({ url: `/sessions/example/media/${encodeURIComponent(id.replace(/:[a-f0-9]{64}$/, `:${'0'.repeat(64)}`))}` })).statusCode).toBe(404);
    }
    expect(service.readCanonicalEntity).toHaveBeenCalledTimes(5);
    expect(blobs.get).toHaveBeenCalledWith(expect.stringContaining('child/blobs'), hash);
    const reused = await resolvePromptSessionMediaRefs([{ type: 'image', source: { kind: 'session_media', file_id: fileId } }], { open: async () => undefined } as unknown as ISessionMediaStore, publishedInlineMediaReader(core, service, 'example'));
    expect(reused).toMatchObject([{ type: 'image', source: { kind: 'base64', media_type: 'image/bmp', data: original.toString('base64') } }]);
    changed = true;
    expect((await app.inject({ url: `/sessions/example/media/${encodeURIComponent(fileId)}` })).statusCode).toBe(404);
  });

  it('stops and closes an offloaded media revision stream when the request is cancelled', async () => {
    const original = bitmap();
    const source = { kind: 'frame' as const, id: 'f', turnId: 't', stepId: 's' };
    const projected = boundedEntity({ output: [{ type: 'image_url', imageUrl: { url: `data:image/bmp;base64,${original.toString('base64')}` } }] }, source, undefined, 'main') as unknown as { output: { source: { file_id: string } }[] };
    const controller = new AbortController();
    let closed = false; let readBytes = 0;
    const file = { name: 'image.bmp', mediaType: 'image/bmp', size: original.length, stream: async function* () {
      try {
        for (let index = 0; index < original.length; index += 3) {
          readBytes += 3; yield original.subarray(index, index + 3);
          controller.abort();
        }
      } finally { closed = true; }
    } };
    await expect(openPublishedInlineMedia(projected.output[0]!.source.file_id,
      async () => ({ output: [{ type: 'image_url', imageUrl: { url: `blobref:image/bmp;${'a'.repeat(64)}` } }] }),
      async () => file, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(closed).toBe(true); expect(readBytes).toBeLessThan(original.length);
  });

  it('cancels between canonical media preparing slices without retrying', async () => {
    const source = { kind: 'frame' as const, id: 'f', turnId: 't', stepId: 's' };
    const projected = boundedEntity({ output: [{ type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAAA' } }] }, source, undefined, 'main') as unknown as { output: { source: { file_id: string } }[] };
    const controller = new AbortController();
    const service = { readCanonicalEntity: vi.fn(async () => { controller.abort(); throw new CanonicalEntityPreparingError(); }) } as unknown as TranscriptService;
    await expect(openSessionMedia({} as Scope, 'example', projected.output[0]!.source.file_id, service, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(service.readCanonicalEntity).toHaveBeenCalledOnce();
  });
  it('activates a skill with its retained canonical original and rejects a replaced revision without activating again', async () => {
    const fixture = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { picture } = await import(fixture);
    const original: Buffer = picture(80, 60, [140, 50, 20]);
    const image = { type: 'image' as const, name: 'ordinary.png', source: { kind: 'base64' as const, media_type: 'image/png', data: original.toString('base64') } };
    const prompt = { promptId: 'published', status: 'completed' as const, createdAt: '2026-01-01T00:00:00.000Z', content: [image] };
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'prompt.upsert', prompt }]);
    const forSessionLive = vi.fn(() => ({ getAgent: () => transcript }));
    const service = { forSessionLive, ensureAgentHistory: async () => transcript } as unknown as TranscriptService;
    const projected = (boundedTranscriptSnapshot(transcript.snapshot(), 'main').prompts[0]! as { content: PromptSubmission['content'] }).content;
    const draft = structuredClone(projected);
    const before = JSON.stringify(draft);
    const store = { open: vi.fn(async () => undefined) };
    const activate = vi.fn(async () => {});
    const dispose = vi.fn(async () => {});
    const sessionServices = new Map<unknown, unknown>([
      [SessionMediaStoreToken, store], [ISessionContext, { sessionDir: 'unused' }],
      [ISessionSkillCatalog, { ready: Promise.resolve(), catalog: { getSkill: () => ({ name: 'welcome', metadata: {} }) } }],
    ]);
    const agentServices = new Map<unknown, unknown>([
      [IAgentPromptService, {}], [IAgentSkillService, { activate }],
      [IAgentProfileService, { data: () => ({ executorId: 'native', executorProtocol: 'native' }), getModelProviderType: () => 'kimi' }],
    ]);
    const coreServices = new Map<unknown, unknown>([
      [IFileService, {}], [IBootstrapService, { cacheDir: 'unused' }],
      [ITelemetryService, { withContext: () => ({}) }],
    ]);
    const acquire = vi.spyOn(sessionOperation, 'acquireSessionOperation').mockResolvedValue({
      handle: { accessor: { get: (token: unknown) => sessionServices.get(token) } }, dispose,
    } as unknown as sessionOperation.SessionOperationLease);
    const ensure = vi.spyOn(mainAgent, 'ensureMainAgent').mockResolvedValue({ accessor: { get: (token: unknown) => agentServices.get(token) } } as unknown as Awaited<ReturnType<typeof mainAgent.ensureMainAgent>>);
    const prepare = vi.spyOn(promptMedia, 'resolvePromptMediaFiles').mockImplementation(async (content) => ({ content, discard: async () => {} } as promptMedia.PromptMediaPreparation));
    const app = Fastify(); servers.push(app);
    installErrorHandler(app);
    app.setSerializerCompiler(() => (data) => JSON.stringify(data));
    registerSkillsRoutes(app as unknown as Parameters<typeof registerSkillsRoutes>[0], { accessor: { get: (token: unknown) => coreServices.get(token) } } as unknown as Scope, service);
    try {
      const response = await app.inject({ method: 'POST', url: '/sessions/fixture/skills/welcome:activate', payload: { attachments: draft } });
      expect(response.json()).toMatchObject({ code: 0, data: { activated: true, skill_name: 'welcome' } });
      expect(activate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: [{ type: 'image_url', imageUrl: expect.objectContaining({ url: `data:image/png;base64,${original.toString('base64')}`, name: 'ordinary.png' }) }] }));
      expect(forSessionLive).toHaveBeenCalledWith('fixture', { tailFirst: true });
      expect(store.open).not.toHaveBeenCalled();
      expect(JSON.stringify(draft)).toBe(before);
      transcript.apply([{ op: 'prompt.upsert', prompt: { ...prompt, content: [{ ...image, source: { ...image.source, data: original.subarray(0, 32).toString('base64') } }] } }]);
      const stale = await app.inject({ method: 'POST', url: '/sessions/fixture/skills/welcome:activate', payload: { attachments: draft } });
      expect(stale.json()).toMatchObject({ code: 40407 });
      expect(activate).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(draft)).toBe(before);
    } finally { acquire.mockRestore(); ensure.mockRestore(); prepare.mockRestore(); }
  });
  it('resolves an edited retained handle from the published original across queued, running and completed without changing the draft', async () => {
    const fixture = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { picture } = await import(fixture);
    const original: Buffer = picture(80, 60, [140, 50, 20]);
    const image = { type: 'image' as const, name: 'ordinary.png', source: { kind: 'base64' as const, media_type: 'image/png', data: original.toString('base64') } };
    let prompt = { promptId: 'published', userMessageId: 'logical', status: 'queued' as 'queued' | 'running' | 'completed', createdAt: '2026-01-01T00:00:00.000Z', content: [image] };
    const transcript = new AgentTranscript('main');
    const service = { forSessionLive: () => ({ getAgent: () => transcript }), ensureAgentHistory: async () => transcript } as unknown as TranscriptService;
    const reader = publishedInlineMediaReader({} as Scope, service, 'fixture');
    const store = { open: vi.fn(async () => undefined) } as unknown as ISessionMediaStore;
    let stableId: string | undefined;
    let draft!: PromptSubmission['content'];
    for (const status of ['queued', 'running', 'completed'] as const) {
      prompt = { ...prompt, status };
      transcript.apply([{ op: 'prompt.upsert', prompt }]);
      const projectedPrompt = boundedTranscriptSnapshot(transcript.snapshot(), 'main').prompts[0]! as { content: readonly unknown[] };
      const projected = projectedPrompt.content[0] as { type: 'image' | 'video'; source: { kind: 'session_media'; file_id: string }; name?: string };
      if (projected.type !== 'image' || projected.source.kind !== 'session_media') throw new Error('Expected typed media');
      stableId ??= projected.source.file_id;
      expect(projected.source.file_id).toBe(stableId);
      if (stableId === undefined) throw new Error('Expected stable media id');
      expect(parseInlineMediaIdentity(stableId)).toMatchObject({ kind: 'content', agentId: 'main', source: { kind: 'prompt', id: 'published' }, path: ['content', 0] });
      const text = { type: 'text' as const, text: 'Edited text', presentation: { spans: [{ kind: 'selection' as const, start: 0, end: 6, quote: 'Edited' }] } };
      draft = [text, { ...projected, opaque: { keep: ['original'] } } as unknown as PromptSubmission['content'][number]];
      const before = JSON.stringify(draft);
      const resolved = await resolvePromptSessionMediaRefs(draft, store, reader);
      expect(resolved[0]).toBe(text);
      expect(resolved[1]).toMatchObject({ ...image, opaque: { keep: ['original'] } });
      expect(Buffer.from((resolved[1] as typeof image).source.data, 'base64')).toEqual(original);
      expect(JSON.stringify(draft)).toBe(before);
      expect(transcript.getPrompt('published')!.content).toEqual([image]);
    }
    expect(store.open).not.toHaveBeenCalled();
    const before = JSON.stringify(draft);
    transcript.apply([{ op: 'prompt.upsert', prompt: { ...prompt, content: [{ ...image, source: { ...image.source, data: original.subarray(0, 32).toString('base64') } }] } }]);
    await expect(resolvePromptSessionMediaRefs(draft, store, reader)).rejects.toMatchObject({ code: 'file.not_found' });
    expect(JSON.stringify(draft)).toBe(before);
    await expect(resolvePromptSessionMediaRefs(draft, store)).rejects.toMatchObject({ code: 'file.not_found' });
    expect(store.open).not.toHaveBeenCalled();
  });
  it('cancels canonical inline preview lookup before decoding and leaves the next original readable', async () => {
    const original = bitmap();
    const attachment: TranscriptAttachment = { attachmentId: 'cancelled.lookup', name: 'cancel.bmp', mediaType: 'image/bmp', source: { kind: 'url', url: `data:image/bmp;base64,${original.toString('base64')}` } };
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'attachment.upsert', attachment }]);
    const source = boundedTranscriptSnapshot(transcript.snapshot(), 'main').attachments[0]!.source!;
    if (source.kind !== 'session_media') throw new Error('Expected canonical media handle');
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    let aborted!: () => void;
    const cancelled = new Promise<void>((resolve) => { aborted = resolve; });
    let slow = true;
    const service = { forSessionLive: () => undefined, readColdSnapshot: async (_session: string, _agent: string, _project: unknown, signal?: AbortSignal) => {
      if (!slow) return transcript.snapshot();
      started();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => { aborted(); reject(signal.reason); }, { once: true });
      });
    } } as unknown as TranscriptService;
    const app = Fastify(); servers.push(app);
    installErrorHandler(app);
    registerSessionMediaRoutes(app as unknown as Parameters<typeof registerSessionMediaRoutes>[0], {} as Scope, service);
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `${base}/sessions/fixture/media/${encodeURIComponent(source.fileId)}`;
    const request = get(`${url}/preview`);
    request.on('error', () => {});
    const validate = vi.spyOn(imageValidation, 'validateImageDataUrl');
    try {
      await reading;
      request.destroy();
      await cancelled;
      expect(validate).not.toHaveBeenCalled();
      slow = false;
      const next = await fetch(url);
      expect(next.status).toBe(200);
      expect(Buffer.compare(Buffer.from(await next.arrayBuffer()), original)).toBe(0);
    } finally { request.destroy(); validate.mockRestore(); }
  });

  it('closes a cancelled session preview source without affecting the next download', async () => {
    const app = Fastify(); servers.push(app);
    installErrorHandler(app);
    app.addHook('onSend', async (_req, _reply, payload) => payload);
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    let proceed!: () => void;
    const gate = new Promise<void>((resolve) => { proceed = resolve; });
    let sourceClosed!: () => void;
    const closed = new Promise<void>((resolve) => { sourceClosed = resolve; });
    let slow = true;
    const bytes = new Uint8Array(1024);
    const file = { name: 'fixture.png', mediaType: 'image/png', size: bytes.byteLength,
      stream: async function* (range?: { start: number; end: number }) {
        try {
          if (slow) { started(); await gate; }
          yield range === undefined ? bytes : bytes.subarray(range.start, range.end + 1);
        } finally { sourceClosed(); }
      },
    };
    const acquire = vi.spyOn(sessionOperation, 'acquireSessionOperation');
    const liveSession = {
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionContext) return { workspaceId: 'ws1', ephemeral: false, isPrivate: () => false };
          if (token === ISessionMetadata) return { isPrivate: () => false, snapshot: () => ({ private: false }) };
          return { open: async () => file };
        },
      },
    };
    const services = new Map<unknown, unknown>([
      [ISessionIndex, { get: async () => undefined }],
      [ISessionManager, { isEphemeral: () => false, get: () => liveSession }],
    ]);
    const core = { accessor: { get: (token: unknown) => services.get(token) } } as unknown as Scope;
    await app.register(async (router) => { registerSessionMediaRoutes(router as unknown as Parameters<typeof registerSessionMediaRoutes>[0], core); }, { prefix: '/api' });
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const disconnected = new Promise<void>((resolve) => { app.server.once('request', (_req, response) => { response.once('close', resolve); }); });
    const request = get(`${base}/api/sessions/fixture/media/file/preview`);
    request.on('error', () => {});
    try {
      await reading;
      request.destroy();
      await disconnected;
      proceed();
      await closed;
      expect(acquire).not.toHaveBeenCalled();
      slow = false;
      const normal = await fetch(`${base}/api/sessions/fixture/media/file`, { headers: { range: 'bytes=0-15' } });
      expect(normal.status).toBe(206);
      expect(new Uint8Array(await normal.arrayBuffer())).toEqual(bytes.subarray(0, 16));
      expect(acquire).not.toHaveBeenCalled();
      expect(app.server.listening).toBe(true);
    } finally {
      proceed();
      request.destroy();
      acquire.mockRestore();
    }
  });
  it('keeps delivered prompt images whole in baseline, live operations and content continuations without resuming a cold session', async () => {
    const fixture = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { pictures } = await import(fixture);
    const original: Buffer = pictures[1].bytes;
    const prompt = { promptId: 'image-prompt', userMessageId: 'image-prompt', status: 'completed' as const, createdAt: '2026-01-01T00:00:00.000Z',
      content: [{ type: 'text' as const, text: 'Example feedback' }, { type: 'image' as const, name: 'ordinary.png', source: { kind: 'base64' as const, media_type: 'image/png', data: original.toString('base64') } }] };
    const transcript = new AgentTranscript('child');
    transcript.apply([{ op: 'reset', agentId: 'child', snapshot: { items: [], tasks: [], attachments: [], prompts: [prompt], interactions: [], todos: [], meta: {} } }]);
    const snapshot = boundedTranscriptSnapshot(transcript.snapshot(), 'child');
    const media = (snapshot.prompts[0]!.content as { type: string; source: { kind: string; file_id: string } }[])[1]!;
    expect(media).toMatchObject({ type: 'image', name: 'ordinary.png', source: { kind: 'session_media' } });
    const op = boundedTranscriptOps([{ op: 'prompt.upsert', prompt }], transcript)[0]!;
    expect(op).toMatchObject({ op: 'prompt.upsert', prompt: { content: [prompt.content[0], media] } });
    const preview = boundedEntity(prompt, { kind: 'prompt', id: prompt.promptId }, 512);
    const ref = preview.contentRefs!.find((ref) => ref.path.length === 1 && ref.path[0] === 'content')!;
    const continuation = readContentSegment(prompt, ref, false, 'child');
    expect(continuation.value).toEqual([prompt.content[0], media]);
    expect(continuation.contentRefs).toEqual([]);
    expect(prompt.content[1]!.source?.data).toBe(original.toString('base64'));
    for (const status of ['queued', 'running'] as const) {
      const active = { ...prompt, status };
      const activeSnapshot = boundedTranscriptSnapshot({ ...transcript.snapshot(), prompts: [active] }, 'child');
      expect(activeSnapshot.prompts[0]!.content).toEqual([prompt.content[0], media]);
      expect(jsonBytes(activeSnapshot)).toBeLessThan(4096);
      expect(boundedTranscriptOps([{ op: 'prompt.upsert', prompt: active }], transcript)[0]).toMatchObject({ op: 'prompt.upsert', prompt: { content: [prompt.content[0], media] } });
      const activePreview = boundedEntity(active, { kind: 'prompt', id: active.promptId }, 512);
      const activeRef = activePreview.contentRefs!.find((ref) => ref.path.length === 1 && ref.path[0] === 'content')!;
      const activeSegment = readContentSegment(active, activeRef, false, 'child');
      expect(activeSegment.value).toEqual([prompt.content[0], media]);
      expect(activeSegment.contentRefs).toEqual([]);
    }
    let changed = false;
    const service = { forSessionLive: () => undefined, readColdSnapshot: async (session: string, agent: string) =>
      session === 'fixture-session' && agent === 'child' ? { ...transcript.snapshot(), prompts: changed ? [] : [prompt] } : undefined,
    } as unknown as TranscriptService;
    const app = Fastify(); servers.push(app);
    await app.register(async (router) => { registerSessionMediaRoutes(router as unknown as Parameters<typeof registerSessionMediaRoutes>[0], {} as Scope, service); }, { prefix: '/api' });
    const path = `/api/sessions/fixture-session/media/${encodeURIComponent(media.source.file_id)}`;
    const downloaded = await app.inject({ url: path });
    expect(downloaded.rawPayload).toEqual(original);
    expect(downloaded.headers['content-disposition']).toContain('ordinary.png');
    expect((await app.inject({ url: `${path}/preview` })).statusCode).toBe(200);
    expect((await app.inject({ url: path.replace('fixture-session', 'wrong-session') })).statusCode).toBe(404);
    expect((await app.inject({ url: path.replace('child', 'other') })).statusCode).toBe(404);
    const address = JSON.parse(Buffer.from(media.source.file_id.split(':')[2]!, 'base64url').toString('utf8'));
    address.path = ['content', 1, 'source'];
    const forged = `inline-content:child:${Buffer.from(JSON.stringify(address)).toString('base64url')}:${media.source.file_id.split(':')[3]}`;
    expect((await app.inject({ url: `/api/sessions/fixture-session/media/${encodeURIComponent(forged)}` })).statusCode).toBe(404);
    changed = true;
    expect((await app.inject({ url: path })).statusCode).toBe(404);
  });

  it('publishes one wire tool image through paired attachment and bounded output handles to the same original', async () => {
    const fixture = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { picture } = await import(fixture);
    const original: Buffer = picture(80, 60, [140, 50, 20]);
    const output = [{ type: 'image_url', imageUrl: { url: `data:image/png;base64,${original.toString('base64')}` } }];
    const transcript = new AgentTranscript('child');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('child');
    for (const record of [
      { type: 'turn.prompt', turnId: 0, promptId: 'prompt', input: [{ type: 'text', text: 'show' }], origin: { kind: 'user' } },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' } },
      { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 0, stepUuid: 'step-1', toolCallId: 'call-1', name: 'ReadMediaFile' } },
      { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'call-1', result: { output } } },
    ]) reducer.apply(adapter.add(record));
    const projected = boundedTranscriptSnapshot(transcript.snapshot(), 'child');
    const turn = projected.items[0];
    if (turn?.kind !== 'turn') throw new Error('Expected tool turn');
    const frame = turn.steps[0]?.frames.find((candidate) => candidate.kind === 'tool');
    if (frame?.kind !== 'tool') throw new Error('Expected tool frame');
    const attachment = projected.attachments.find((candidate) => candidate.attachmentId === frame.attachmentIds?.[0]);
    if (attachment?.source?.kind !== 'session_media') throw new Error('Expected bounded attachment');
    const part = (frame.output as { source: { kind: string; file_id: string } }[])[0]!;
    expect(part.source.kind).toBe('session_media');
    const attachmentId = attachment.source.fileId;
    const contentId = part.source.file_id;
    expect(attachmentId).toMatch(/^inline:child:/u);
    expect(contentId).toMatch(/^inline-content:child:/u);
    expect(attachmentId.split(':').at(-1)).toBe(contentId.split(':').at(-1));
    const reader = async (agentId: string, source: { kind: string; id: string; turnId?: string; stepId?: string }) => {
      if (agentId !== 'child') return undefined;
      if (source.kind === 'attachment') return transcript.getAttachment(source.id);
      return source.kind === 'frame' ? transcript.getTurn(source.turnId!)?.steps.find((step) => step.stepId === source.stepId)?.frames.find((candidate) => candidate.frameId === source.id) : undefined;
    };
    for (const fileId of [attachmentId, contentId]) {
      const file = await openPublishedInlineMedia(fileId, reader);
      expect(file).toBeDefined();
      const chunks: Uint8Array[] = [];
      for await (const chunk of file!.stream()) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(original);
    }
  });

  it('keeps two wire attachments when a bounded output exposes only the first image', async () => {
    const fixture = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { picture } = await import(fixture);
    const originals: Buffer[] = [picture(80, 60, [140, 50, 20]), picture(80, 60, [20, 140, 50])];
    const media = originals.map((bytes) => ({ type: 'image_url', imageUrl: { url: `data:image/png;base64,${bytes.toString('base64')}` } }));
    const output = [media[0], ...Array.from({ length: 3 }, (_, index) => ({ type: 'text', text: `segment ${index}` })), media[1]];
    const transcript = new AgentTranscript('child');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('child');
    for (const record of [
      { type: 'turn.prompt', turnId: 0, promptId: 'prompt', input: [{ type: 'text', text: 'show both' }], origin: { kind: 'user' } },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' } },
      { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 0, stepUuid: 'step-1', toolCallId: 'call-1', name: 'ReadMediaFile' } },
      { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'call-1', result: { output } } },
    ]) reducer.apply(adapter.add(record));
    const projected = boundedTranscriptSnapshot(transcript.snapshot(), 'child');
    const turn = projected.items[0];
    if (turn?.kind !== 'turn') throw new Error('Expected turn');
    const frame = turn.steps[0]?.frames.find((candidate) => candidate.kind === 'tool');
    if (frame?.kind !== 'tool') throw new Error('Expected tool frame');
    expect(frame.attachmentIds).toHaveLength(2);
    expect(frame.output).toHaveLength(4);
    expect(frame.contentRefs).toEqual(expect.arrayContaining([expect.objectContaining({ path: ['output'], offset: 4, total: 5 })]));
    const references = frame.attachmentIds!.map((id) => {
      const source = projected.attachments.find((candidate) => candidate.attachmentId === id)?.source;
      if (source?.kind !== 'session_media') throw new Error('Expected bounded media attachment');
      return source.fileId;
    });
    const contentId = (frame.output as { source?: { file_id?: string } }[])[0]?.source?.file_id;
    expect(references[0]).toMatch(/^inline:child:/u);
    expect(references[1]).toMatch(/^inline:child:/u);
    expect(contentId).toMatch(/^inline-content:child:/u);
    expect(references[0]!.split(':').at(-1)).toBe(contentId!.split(':').at(-1));
    expect(references[1]!.split(':').at(-1)).not.toBe(contentId!.split(':').at(-1));
    const reader = async (agentId: string, source: { kind: string; id: string; turnId?: string; stepId?: string }) => {
      if (agentId !== 'child') return undefined;
      if (source.kind === 'attachment') return transcript.getAttachment(source.id);
      return source.kind === 'frame' ? transcript.getTurn(source.turnId!)?.steps.find((step) => step.stepId === source.stepId)?.frames.find((candidate) => candidate.frameId === source.id) : undefined;
    };
    for (const [index, fileIds] of [[0, [references[0], contentId]], [1, [references[1]]]] as const) {
      for (const fileId of fileIds) {
        const file = await openPublishedInlineMedia(fileId!, reader);
        expect(file).toBeDefined();
        const chunks: Uint8Array[] = [];
        for await (const chunk of file!.stream()) chunks.push(chunk);
        expect(Buffer.concat(chunks)).toEqual(originals[index]);
      }
    }
  });

  it('projects large recorded tool images to exact revision-bound HTTP media instead of truncated data URLs', async () => {
    const fixture = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { pictures } = await import(fixture);
    const original: Buffer = pictures[1].bytes;
    expect(original.length).toBeGreaterThan(64 * 1024);
    const output = [{ type: 'image_url', imageUrl: { url: `data:image/png;base64,${original.toString('base64')}` } }];
    const turn = transcriptTurnSchema.parse({ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', turnId: 't1', stepId: 's1', ordinal: 1, state: 'completed', frames: [{ kind: 'tool', frameId: 'f1', name: 'ReadMediaFile', toolCallId: 'call1', state: 'done', output }] }] });
    const transcript = new AgentTranscript('child');
    transcript.apply([{ op: 'reset', agentId: 'child', snapshot: { items: [turn], tasks: [], attachments: [], prompts: [], interactions: [], todos: [], meta: {} } }]);
    const frame = turn.steps[0]!.frames[0]!;
    const snapshot = boundedTranscriptSnapshot(transcript.snapshot(), 'child');
    const projectedTurn = snapshot.items[0]!;
    if (projectedTurn.kind !== 'turn') throw new Error('Expected turn');
    const media = (projectedTurn.steps[0]!.frames[0] as { output: { type: string; source: { kind: string; file_id: string } }[] }).output[0]!;
    expect(media.type).toBe('image'); expect(media.source.kind).toBe('session_media');
    const fileId = media.source.file_id;
    expect(fileId).toMatch(/^inline-content:child:/u);
    expect(jsonBytes(snapshot)).toBeLessThan(16 * 1024);
    expect(projectedTurn.contentRefs).toBeUndefined();
    const op = boundedTranscriptOps([{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame }], transcript)[0]!;
    if (op.op !== 'frame.upsert' || op.frame.kind !== 'tool' || frame.kind !== 'tool') throw new Error('Expected tool frame');
    expect(op.frame.output).toEqual([media]);
    expect(frame.output).toEqual(output);
    const laterFrame = { ...frame, output: [...Array.from({ length: 4 }, () => ({ type: 'text', text: 'before media' })), ...output] };
    const source = { kind: 'frame' as const, id: frame.frameId, turnId: 't1', stepId: 's1' };
    const preview = boundedEntity(laterFrame, source, undefined, 'child');
    const ref = preview.contentRefs?.find((candidate) => candidate.path.length === 1 && candidate.path[0] === 'output');
    expect(ref).toBeDefined();
    if (ref === undefined) throw new Error('Expected array continuation');
    const continuation = readContentSegment(laterFrame, ref, false, 'child');
    const laterMedia = (continuation.value as { type: string; source: { file_id: string } }[])[0]!;
    expect(laterMedia.type).toBe('image');
    expect(laterMedia.source.file_id).toMatch(/^inline-content:child:/u);
    expect(continuation.contentRefs).toEqual([]);
    expect(continuation.next).toBeUndefined();
    let changed = false;
    const service = { readCanonicalEntity: async (session: string, agent: string, source: { id: string; turnId?: string; stepId?: string }) =>
      session === 'fixture-session' && agent === 'child' && source.id === 'f1' && source.turnId === 't1' && source.stepId === 's1'
        ? changed ? { ...frame, output: [{ type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAAA' } }] } : frame : undefined,
    } as unknown as TranscriptService;
    const app = Fastify(); servers.push(app);
    await app.register(async (router) => { registerSessionMediaRoutes(router as unknown as Parameters<typeof registerSessionMediaRoutes>[0], {} as Scope, service); }, { prefix: '/api' });
    const client = createKlient({ endpoint: await app.listen({ host: '127.0.0.1', port: 0 }) });
    try {
      const bytes: Uint8Array[] = [];
      await client.rest!.sessions.downloadMedia('fixture-session', fileId, (chunk) => { bytes.push(chunk.slice()); });
      expect(Buffer.concat(bytes)).toEqual(original);
      expect((await client.rest!.sessions.media('fixture-session', fileId, { range: 'bytes=0-63' })).bytes).toEqual(new Uint8Array(original.subarray(0, 64)));
      await expect(client.rest!.sessions.media('wrong-session', fileId)).rejects.toThrow();
      await expect(client.rest!.sessions.media('fixture-session', fileId.replace('child:', 'other:'))).rejects.toThrow();
      await expect(client.rest!.sessions.media('fixture-session', 'inline-content:child:invalid:bad')).rejects.toThrow();
      changed = true;
      await expect(client.rest!.sessions.media('fixture-session', fileId)).rejects.toThrow();
    } finally { await client.close(); }
  });

  it('reads the complete 70-KiB-key tool original as a real HTTP file without rebuilding an object in the GUI, and rejects a changed revision', async () => {
    const output = { ['key'.repeat(Math.ceil(70 * 1024 / 3))]: { text: 'Original 正文😀' } };
    const turn = transcriptTurnSchema.parse({ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', turnId: 't1', stepId: 's1', ordinal: 1, state: 'completed', frames: [{ kind: 'tool', frameId: 'f1', name: 'Read', toolCallId: 'call1', state: 'done', output }] }] });
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'reset', agentId: 'main', snapshot: { items: [turn], tasks: [], attachments: [], prompts: [], interactions: [], todos: [], meta: {} } }]);
    let preparing = 2;
    const service = { forSessionLive: (id: string) => id === 'fixture-session' ? { getAgent: () => transcript } : undefined, whenReady: async () => {}, ensureAgentHistory: async () => transcript, readColdSnapshot: async () => undefined,
      readCanonicalEntity: async (id: string, agent: string, source: { id: string; turnId?: string; stepId?: string }) => {
        if (preparing-- > 0) throw new CanonicalEntityPreparingError();
        return id === 'fixture-session' && agent === 'main'
          ? transcript.getTurn(source.turnId ?? '')?.steps.find((step) => step.stepId === source.stepId)?.frames.find((frame) => frame.frameId === source.id) : undefined;
      },
    } as unknown as TranscriptService;
    const frame = turn.steps[0]!.frames[0]!;
    const preview = boundedEntity(frame, { kind: 'frame', id: 'f1', turnId: 't1', stepId: 's1' });
    const ref = preview.contentRefs![0]!;
    const fileId = contentOriginalFileId('main', ref)!;
    expect(fileId.length).toBeLessThan(400);
    expect(contentOriginalFileId('main', { ...ref, path: ['internal', 'arbitrary'] })).toBeUndefined();
    const app = Fastify();
    servers.push(app);
    await app.register(async (router) => { registerSessionMediaRoutes(router as unknown as Parameters<typeof registerSessionMediaRoutes>[0], {} as Scope, service); }, { prefix: '/api' });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = createKlient({ endpoint: address });
    try {
      const chunks: Uint8Array[] = [];
      const receipt = await client.rest!.sessions.downloadMedia('fixture-session', fileId, (chunk) => { chunks.push(chunk.slice()); });
      expect(Buffer.concat(chunks).toString('utf8')).toBe(JSON.stringify(output));
      expect(receipt.bytes).toBe(Buffer.byteLength(JSON.stringify(output)));
      transcript.apply([{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: { ...frame, output: { changed: true } } as typeof frame }]);
      await expect(client.rest!.sessions.downloadMedia('fixture-session', fileId, () => {})).rejects.toMatchObject({ code: 40922 });
    } finally { await client.close(); }
  });
  it('projects a canonical data URI to a bounded session media handle, generates the preview at source, and reads every original byte through typed HTTP', async () => {
    const original = bitmap();
    const attachment: TranscriptAttachment = { attachmentId: 't1.att1', name: 'inline.bmp', mediaType: 'image/bmp', source: { kind: 'url', url: `data:image/bmp;charset=binary;base64,${original.toString('base64')}` } };
    const transcript = new AgentTranscript('child');
    transcript.apply([{ op: 'reset', agentId: 'child', snapshot: { items: [], tasks: [], attachments: [attachment], prompts: [], interactions: [], todos: [], meta: {} } }]);
    const service = {
      forSessionLive: (id: string) => id === 'fixture-session' ? { getAgent: (id: string) => id === 'child' ? transcript : undefined } : undefined,
      whenReady: async () => {}, ensureAgentHistory: async () => transcript, readColdSnapshot: async () => undefined,
    } as unknown as TranscriptService;
    const window = boundedTranscriptSnapshot(transcript.snapshot(), 'child');
    expect(jsonBytes(window)).toBeLessThan(64 * 1024);
    expect(window.attachments[0]?.source?.kind).toBe('session_media');
    const source = window.attachments[0]!.source!;
    if (source.kind !== 'session_media') throw new Error('Expected canonical media handle');
    expect(source.fileId).toContain('inline:child:');
    expect(transcript.getAttachment('t1.att1')!.source).toEqual(attachment.source);
    const app = Fastify();
    servers.push(app);
    await app.register(async (router) => { registerSessionMediaRoutes(router as unknown as Parameters<typeof registerSessionMediaRoutes>[0], {} as Scope, service); }, { prefix: '/api' });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = createKlient({ endpoint: address });
    const validate = vi.spyOn(imageValidation, 'validateImageDataUrl');
    try {
      const preview = await client.rest!.sessions.mediaPreview('fixture-session', source.fileId);
      expect(preview.mime).toBe('image/jpeg');
      expect(preview.bytes.byteLength).toBeLessThan(64 * 1024);
      expect(validate).toHaveBeenCalledTimes(1);
      const revalidated = await client.rest!.sessions.mediaPreview('fixture-session', source.fileId, { ifNoneMatch: preview.etag });
      expect(revalidated.notModified).toBe(true);
      expect(revalidated.bytes.byteLength).toBe(0);
      expect(validate).toHaveBeenCalledTimes(1);
      const bytes: Uint8Array[] = [];
      const receipt = await client.rest!.sessions.downloadMedia('fixture-session', source.fileId, (chunk) => { bytes.push(chunk.slice()); });
      expect(receipt.bytes).toBe(original.byteLength);
      expect(Buffer.concat(bytes)).toEqual(original);
      const range = await client.rest!.sessions.media('fixture-session', source.fileId, { range: 'bytes=0-63' });
      expect(range.bytes).toEqual(new Uint8Array(original.subarray(0, 64)));
      await expect(client.rest!.sessions.media('wrong-session', source.fileId)).rejects.toThrow();
      const changed = { ...attachment, source: { kind: 'url' as const, url: 'data:image/bmp;base64,AAAA' } };
      transcript.apply([{ op: 'attachment.upsert', attachment: changed }]);
      await expect(client.rest!.sessions.media('fixture-session', source.fileId)).rejects.toThrow();
      await expect(client.rest!.sessions.mediaPreview('fixture-session', source.fileId, { ifNoneMatch: preview.etag })).rejects.toThrow();
    } finally { validate.mockRestore(); await client.close(); }
  });

  it('streams the already-validated inline image buffer without decoding its base64 again', async () => {
    const fixture = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { pictures } = await import(fixture);
    const original: Buffer = pictures[1].bytes;
    const url = `data:image/png;base64,${original.toString('base64').replace(/=+$/u, '')}`;
    const validate = vi.spyOn(imageValidation, 'validateImageDataUrl');
    try {
      const file = await inlineMediaFile({ attachmentId: 'isolated', mediaType: 'image/png', source: { kind: 'url', url } });
      expect(file).toBeDefined();
      expect(validate).toHaveBeenCalledExactlyOnceWith(url);
      const validated = await validate.mock.results[0]!.value;
      const chunks: Uint8Array[] = [];
      for await (const chunk of file!.stream({ start: 10, end: 31 })) chunks.push(chunk);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]!.buffer).toBe(validated!.bytes.buffer);
      expect(Buffer.compare(Buffer.from(chunks[0]!), original.subarray(10, 32))).toBe(0);
      expect(file!.size).toBe(original.byteLength);
    } finally { validate.mockRestore(); }
  });

  it('preserves percent-encoded binary data, UTF-8 text, whitespace/unpadded base64, and malformed-source failure', async () => {
    for (const [url, expected] of [
      ['data:application/octet-stream,%89PNG%0D%0A%1A%0A', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
      ['data:text/plain;charset=utf-8,中文%20text', Buffer.from('中文 text')],
      ['data:application/octet-stream;base64,Z m\n8', Buffer.from('fo')],
      ['data:application/octet-stream;base64,Zg%3D%3D', Buffer.from('f')],
    ] as const) {
      const file = (await inlineMediaFile({ attachmentId: 'isolated', mediaType: 'application/octet-stream', source: { kind: 'url', url } }))!;
      const chunks: Uint8Array[] = [];
      for await (const chunk of file.stream()) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(expected);
      expect(file.size).toBe(expected.byteLength);
    }
    expect(await inlineMediaFile({ attachmentId: 'invalid', mediaType: 'image/png', source: { kind: 'url', url: 'data:image/png;base64,invalid!' } })).toBeUndefined();
  });

  it('rejects the 1044-character truncated PNG while preserving complete unpadded PNG and JPEG original bytes', async () => {
    const fixture = new URL('../../../apps/kiki-gui/fixtures/sent-images.scenario.mjs', import.meta.url).href;
    const { pictures } = await import(fixture);
    const png: Buffer = pictures[1].bytes;
    const bad = `data:image/png;base64,${png.toString('base64').slice(0, 1022)}`;
    expect(bad.length).toBe(1044);
    expect(await inlineMediaFile({ attachmentId: 'bad', mediaType: 'image/png', source: { kind: 'url', url: bad } })).toBeUndefined();
    const { compressImageForModel } = await import('@kiki/agent-core-v2/agent/media/image-compress');
    const jpeg = Buffer.from((await compressImageForModel(png, 'image/png', { maxEdge: 128, byteBudget: 16 * 1024, outputMimes: new Set(['image/jpeg']) })).data);
    for (const [mime, bytes] of [['image/png', png], ['image/jpeg', jpeg]] as const) {
      const file = await inlineMediaFile({ attachmentId: mime, mediaType: mime, source: { kind: 'url', url: `data:${mime};base64,${bytes.toString('base64').replace(/=+$/u, '')}` } });
      expect(file).toBeDefined();
      const chunks: Uint8Array[] = [];
      for await (const chunk of file!.stream()) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(bytes);
      expect(file!.size).toBe(bytes.length);
    }
  });

  it('persists rendered media previews to disk cache across memory-cache clears', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { clearMediaPreviewMemoryCacheForTest, createMediaPreview } = await import('../src/services/mediaPreview');
    const tempHome = mkdtempSync(join(tmpdir(), 'kiki-preview-cache-'));
    const rawBmp = new Uint8Array(bitmap());
    const cacheKey = `${tempHome}\0"preview-v2-session-f_1-${rawBmp.byteLength}-image/bmp"`;
    const compressSpy = vi.spyOn(imageValidation, 'compressImageForModel');
    try {
      clearMediaPreviewMemoryCacheForTest();
      const first = await createMediaPreview(
        { name: 'large.bmp', mediaType: 'image/bmp', size: rawBmp.byteLength, async *stream() { yield rawBmp; } },
        undefined,
        new AbortController().signal,
        cacheKey,
      );
      expect(compressSpy).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      clearMediaPreviewMemoryCacheForTest();
      const second = await createMediaPreview(
        { name: 'large.bmp', mediaType: 'image/bmp', size: rawBmp.byteLength, async *stream() { yield rawBmp; } },
        undefined,
        new AbortController().signal,
        cacheKey,
      );
      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(second.mime).toBe(first.mime);
      expect(Buffer.compare(Buffer.from(second.bytes), Buffer.from(first.bytes))).toBe(0);
    } finally {
      compressSpy.mockRestore();
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('skips persistent preview disk cache and sets no-store for private and ephemeral sessions', async () => {
    const { existsSync, mkdtempSync, readdirSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { clearMediaPreviewMemoryCacheForTest } = await import('../src/services/mediaPreview');
    const tempHome = mkdtempSync(join(tmpdir(), 'kiki-private-preview-cache-'));
    const diskCacheDir = join(tempHome, 'cache', 'media-previews-v1');
    const original = bitmap();
    const blobHash = createHash('sha256').update(original).digest('hex');
    const fileId = `blobref:main:${blobHash}`;
    const blobs = { get: vi.fn(async (_scope: string, id: string) => id === blobHash ? original : undefined) };
    const summaries = new Map<string, { id: string; workspaceId: string; private?: boolean }>([
      ['private-cold', { id: 'private-cold', workspaceId: 'ws1', private: true }],
      ['ephemeral-live', { id: 'ephemeral-live', workspaceId: 'ws1', private: false }],
      ['public-cold', { id: 'public-cold', workspaceId: 'ws1', private: false }],
    ]);
    const services = new Map<unknown, unknown>([
      [ISessionIndex, { get: async (id: string) => summaries.get(id) }],
      [ISessionManager, {
        isEphemeral: (id: string) => id === 'ephemeral-live',
        get: () => undefined,
      }],
      [IBootstrapService, { homeDir: tempHome, scope: () => 'sessions' }],
      [IBlobStore, blobs],
    ]);
    const core = { accessor: { get: (token: unknown) => services.get(token) } } as unknown as Scope;
    const app = Fastify();
    servers.push(app);
    installErrorHandler(app);
    registerSessionMediaRoutes(app as unknown as Parameters<typeof registerSessionMediaRoutes>[0], core);
    try {
      clearMediaPreviewMemoryCacheForTest();
      const privRes = await app.inject({
        url: `/sessions/private-cold/media/${encodeURIComponent(fileId)}/preview?media_type=image/bmp`,
      });
      expect(privRes.statusCode).toBe(200);
      expect(privRes.headers['cache-control']).toBe('private, no-store');

      const ephRes = await app.inject({
        url: `/sessions/ephemeral-live/media/${encodeURIComponent(fileId)}/preview?media_type=image/bmp`,
      });
      expect(ephRes.statusCode).toBe(200);
      expect(ephRes.headers['cache-control']).toBe('private, no-store');

      await new Promise((resolve) => setTimeout(resolve, 60));
      const filesAfterPrivate = existsSync(diskCacheDir) ? readdirSync(diskCacheDir) : [];
      expect(filesAfterPrivate).toHaveLength(0);

      const pubRes = await app.inject({
        url: `/sessions/public-cold/media/${encodeURIComponent(fileId)}/preview?media_type=image/bmp`,
      });
      expect(pubRes.statusCode).toBe(200);
      expect(pubRes.headers['cache-control']).toBe('private, max-age=31536000, immutable');
      await new Promise((resolve) => setTimeout(resolve, 60));
      const filesAfterPublic = existsSync(diskCacheDir) ? readdirSync(diskCacheDir) : [];
      expect(filesAfterPublic.length).toBeGreaterThan(0);
    } finally {
      clearMediaPreviewMemoryCacheForTest();
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('projects inline audio tool output to session_media and hydrates both inline and offloaded audio blobs', async () => {
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVE'), Buffer.from('fmt '), Buffer.alloc(24)]);
    const url = `data:audio/wav;base64,${wav.toString('base64')}`;
    const hash = createHash('sha256').update(wav.toString('base64')).digest('hex');
    const source = { kind: 'frame' as const, id: 'f-audio', turnId: 't1', stepId: 's1' };
    const frame = {
      kind: 'tool',
      frameId: 'f-audio',
      name: 'ReadMediaFile',
      toolCallId: 'call-audio',
      state: 'done',
      output: [{ type: 'audio_url', audioUrl: { url } }],
    };
    const projected = boundedEntity(frame, source, undefined, 'child') as unknown as {
      output: { type: string; source: { kind: string; file_id: string } }[];
    };
    expect(projected.output[0]).toMatchObject({
      type: 'audio',
      source: { kind: 'session_media', file_id: expect.stringMatching(/^inline-content:child:/u) },
    });
    const fileId = projected.output[0]!.source.file_id;

    const inlineFile = await openPublishedInlineMedia(fileId, async () => frame);
    expect(inlineFile).toBeDefined();
    expect(inlineFile?.mediaType).toBe('audio/wav');
    const inlineChunks: Uint8Array[] = [];
    for await (const chunk of inlineFile!.stream()) inlineChunks.push(chunk);
    expect(Buffer.concat(inlineChunks)).toEqual(wav);

    const offloadedFrame = {
      ...frame,
      output: [{ type: 'audio_url', audioUrl: { url: `blobref:audio/wav;${hash}` } }],
    };
    const blobFile = await openPublishedInlineMedia(
      fileId,
      async () => offloadedFrame,
      async (id) => id === `blobref:child:${hash}`
        ? {
          name: 'tool-result.bin',
          mediaType: 'application/octet-stream',
          size: wav.length,
          stream: async function* () { yield wav; },
        }
        : undefined,
    );
    expect(blobFile).toBeDefined();
    expect(blobFile?.mediaType).toBe('audio/wav');
    const blobChunks: Uint8Array[] = [];
    for await (const chunk of blobFile!.stream()) blobChunks.push(chunk);
    expect(Buffer.concat(blobChunks)).toEqual(wav);

    const resolved = await resolvePromptSessionMediaRefs(
      [{ type: 'audio', source: { kind: 'session_media', file_id: fileId } }],
      { open: async () => undefined } as unknown as ISessionMediaStore,
      async () => inlineFile,
    );
    expect(resolved).toMatchObject([
      { type: 'audio', source: { kind: 'base64', media_type: 'audio/wav', data: wav.toString('base64') } },
    ]);
  });
});
