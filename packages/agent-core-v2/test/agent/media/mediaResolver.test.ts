import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import {
  ScopeActivation,
  _clearScopedRegistryForTests,
  registerScopedService,
} from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { createScopedTestHost, createServices, stubPair } from '#/_base/di/test';
import { buildKimiFileUrl } from '#/agent/media/kimiFileUrl';
import { IAgentBlobService, MISSING_MEDIA_PLACEHOLDER } from '#/agent/blob/agentBlobService';
import { AgentBlobServiceImpl } from '#/agent/blob/agentBlobServiceImpl';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { closeCpuPool } from '#/app/cpuWorker/runtime';
import { trimMediaMemo } from '#/agent/media/mediaMemo';
import { IAgentMediaResolverService } from '#/agent/media/mediaResolver';
import { AgentMediaResolverService } from '#/agent/media/mediaResolverService';
import {
  setConfiguredAvCompressRunner,
  setConfiguredAvInlineByteBudget,
  type AvCompressRunner,
} from '#/agent/media/av-compress';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { type GetResult, IFileService } from '#/app/file/fileService';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IFlagService } from '#/app/flag/flag';
import type { ModelCapability } from '#/kosong/contract/capability';
import type { ContentPart, Message, VideoURLPart } from '#/kosong/contract/message';
import type { ModelRequester } from '#/kosong/model/modelRequester';
import type { Protocol } from '#/kosong/protocol/protocol';
import {
  providerImagePolicy,
  type ResolvedImagePolicy,
} from '#/kosong/provider/providerImagePolicy';
import { IBlobStore } from '#/persistence/interface/blobStore';
import { ErrorCodes } from '#/errors';

import { registerStateServices } from '../../state/stubs';
import { withPngChunk } from './pngFixtures';

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

const FILE_ID = 'file_abc';
function makeValidMp4(extraMoovBytes = 0): Buffer {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x00, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]);
  const moovSize = 8 + extraMoovBytes;
  const moov = Buffer.alloc(moovSize);
  moov.writeUInt32BE(moovSize, 0);
  moov.write('moov', 4, 'latin1');
  if (extraMoovBytes > 0) moov.fill(0x44, 8);
  return Buffer.concat([ftyp, moov]);
}
const VIDEO_BYTES = makeValidMp4();
const UNFINALIZED_MP4_BYTES = Buffer.concat([
  Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x00, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]),
  Buffer.from([0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65]),
  Buffer.from([0x00, 0x00, 0x00, 0x10, 0x6d, 0x64, 0x61, 0x74, 1, 2, 3, 4, 5, 6, 7, 8]),
]);
const VALID_WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF\u0024\u0000\u0000\u0000WAVEfmt '),
  Buffer.alloc(28),
]);
const VALID_MP3_BYTES = Buffer.from('ID3\u0003\u0000\u0000\u0000fake-mp3');
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const BMP_BYTES = Buffer.from(
  'Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAATCwAAEwsAAAAAAAAAAAAAAAD/AA==',
  'base64',
);
const MP4_MAGIC_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
]);
const IMAGE_UNAVAILABLE_TEXT = '[image omitted: the uploaded file is no longer available]';
const VIDEO_UNAVAILABLE_TEXT = '[video omitted: the uploaded file is no longer available]';
const VIDEO_TAG = '<video path="/cache/file_abc.mp4"></video>';
const IMAGE_TAG = '<image path="/cache/file_abc.png"></image>';
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;

function videoMessage(url: string): Message {
  return { role: 'user', content: [{ type: 'video_url', videoUrl: { url } }], toolCalls: [] };
}

function imageMessage(url: string, ...before: ContentPart[]): Message {
  return {
    role: 'user',
    content: [...before, { type: 'image_url', imageUrl: { url } }],
    toolCalls: [],
  };
}

function firstPart(messages: readonly Message[]) {
  return messages[0]!.content[0]!;
}

function fileService(files: Map<string, { name: string; bytes: Buffer }>): IFileService {
  return {
    _serviceBrand: undefined,
    save: async () => {
      throw new Error('unused');
    },
    delete: async () => {},
    get: async (fileId): Promise<GetResult> => {
      const file = files.get(fileId);
      if (file === undefined) throw new Error(`file not found: ${fileId}`);
      return {
        meta: {
          id: fileId,
          name: file.name,
          media_type: 'video/mp4',
          size: file.bytes.length,
          created_at: new Date(0).toISOString(),
        },
        stream: () => Readable.from([file.bytes]),
      };
    },
  };
}

function countingFileService(files: Map<string, { name: string; bytes: Buffer }>): {
  service: IFileService;
  readonly gets: number;
} {
  const base = fileService(files);
  let gets = 0;
  return {
    service: {
      ...base,
      get: async (fileId) => {
        gets++;
        return base.get(fileId);
      },
    },
    get gets() {
      return gets;
    },
  };
}

function blobStore(): IBlobStore {
  const data = new Map<string, Uint8Array>();
  return {
    _serviceBrand: undefined,
    put: async (scope, key, bytes) => {
      data.set(`${scope}/${key}`, bytes);
    },
    putStream: async (scope, key, source) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of source) chunks.push(chunk);
      data.set(`${scope}/${key}`, Buffer.concat(chunks));
    },
    get: async (scope, key) => data.get(`${scope}/${key}`),
    getStream: async function* () {},
    has: async (scope, key) => data.has(`${scope}/${key}`),
    delete: async (scope, key) => {
      data.delete(`${scope}/${key}`);
    },
    list: async () => [],
  };
}

const telemetry = { track2: () => {} } as unknown as ITelemetryService;

function stubMediaStore(sessionDir = '/nonexistent-session'): ISessionMediaStore {
  return {
    _serviceBrand: undefined,
    pathFor: (fileId, ext) => join(sessionDir, 'media', `${fileId}${ext}`),
    resolveDisplayPath: async (fileId) => {
      const dir = join(sessionDir, 'media');
      const keys: string[] = await readdir(dir).catch(() => []);
      const key = keys.find((name) => name === fileId || name.startsWith(`${fileId}.`));
      return key === undefined ? undefined : join(dir, key);
    },
    read: async () => undefined,
    open: async () => undefined,
    materialize: async () => {
      throw new Error('unused');
    },
  };
}

let sessionDir: string;

async function plantCanonical(fileId: string, ext: string, bytes: Buffer): Promise<string> {
  const canonical = join(sessionDir, 'media', `${fileId}${ext}`);
  await mkdir(join(sessionDir, 'media'), { recursive: true });
  await writeFile(canonical, bytes);
  return canonical;
}

function requester(opts: {
  videoIn?: boolean;
  imageIn?: boolean;
  audioIn?: boolean;
  protocol?: Protocol;
  providerType?: string;
  imagePolicy?: ResolvedImagePolicy;
  baseUrl?: string;
  providerName?: string;
  headers?: Record<string, string>;
  authProvider?: ModelRequester['model']['authProvider'];
  uploadImage?: ModelRequester['uploadImage'];
  uploadVideo?: ModelRequester['uploadVideo'];
}): ModelRequester {
  return {
    model: {
      id: 'm',
      name: 'stub',
      aliases: [],
      protocol: opts.protocol ?? 'openai',
      headers: opts.headers ?? {},
      baseUrl: opts.baseUrl,
      capabilities: {
        video_in: opts.videoIn ?? true,
        image_in: opts.imageIn ?? true,
        audio_in: opts.audioIn ?? false,
      } as unknown as ModelCapability,
      maxContextSize: 1000,
      alwaysThinking: false,
      providerName: opts.providerName ?? 'p',
      providerType: opts.providerType ?? 'kimi',
      imagePolicy: opts.imagePolicy ?? {
        acceptedTypes: providerImagePolicy(opts.providerType ?? 'kimi').acceptedMimes,
        convertUnsupported: 'off',
      },
      authProvider: opts.authProvider ?? {} as never,
    },
    request: () => {
      throw new Error('unused');
    },
    uploadImage: opts.uploadImage,
    uploadVideo: opts.uploadVideo,
  };
}

function msPart(id: string): VideoURLPart {
  return { type: 'video_url', videoUrl: { url: `ms://${id}`, id } };
}

let disposables: DisposableStore;

beforeEach(async () => {
  disposables = new DisposableStore();
  sessionDir = await mkdtemp(join(tmpdir(), 'media-resolver-'));
});

afterEach(async () => {
  setConfiguredAvCompressRunner(undefined);
  setConfiguredAvInlineByteBudget(undefined);
  await disposables.dispose();
  await rm(sessionDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

function resolver(
  files: Map<string, { name: string; bytes: Buffer }>,
  sessionDir?: string,
  mediaStore: ISessionMediaStore = stubMediaStore(sessionDir),
  blobs: IBlobStore = blobStore(),
): IAgentMediaResolverService {
  const ix = createServices(disposables, {
    base: [registerStateServices],
    additionalServices: (reg) => {
      reg.defineInstance(IFileService, fileService(files));
      reg.defineInstance(IBlobStore, blobs);
      reg.defineInstance(ITelemetryService, telemetry);
      reg.defineInstance(IFlagService, { enabled: () => true } as never);
      reg.defineInstance(ISessionMediaStore, mediaStore);
      reg.define(IAgentMediaResolverService, AgentMediaResolverService);
    },
  });
  return ix.get(IAgentMediaResolverService);
}

describe('AgentMediaResolverService audio strategy', () => {
  it('shares an encoded-byte budget across agents without cross-agent hits or stale async writes', async () => {
    const bytes = VALID_WAV_BYTES;
    const expected = `data:audio/wav;base64,${bytes.toString('base64')}`;
    const blobs = blobStore();
    const open = vi.fn(async () => ({
      name: 'voice.wav', mediaType: 'audio/wav', size: bytes.length,
      stream: async function* () { yield bytes; },
    }));
    const media = { ...stubMediaStore(), open };
    const request = requester({ audioIn: true });
    const message: Message = { role: 'user', toolCalls: [], content: [{ type: 'audio_url', audioUrl: { url: buildKimiFileUrl(FILE_ID) } }] };
    const resolve = async (agent: IAgentMediaResolverService) => {
      expect(firstPart(await agent.resolve([message], request))).toMatchObject({ type: 'audio_url', audioUrl: { url: expected } });
    };
    vi.stubEnv('KIKI_MEDIA_MEMO_BYTES', String(expected.length));
    try {
      const a = resolver(new Map(), undefined, media, blobs);
      const b = resolver(new Map(), undefined, media, blobs);
      await resolve(a);
      await resolve(a);
      expect(open).toHaveBeenCalledTimes(1);
      await resolve(b);
      await resolve(a);
      expect(open).toHaveBeenCalledTimes(3);
      const deferred = Promise.withResolvers<void>();
      open.mockImplementationOnce(async () => {
        await deferred.promise;
        return { name: 'voice.wav', mediaType: 'audio/wav', size: bytes.length, stream: async function* () { yield bytes; } };
      });
      const late = resolve(b);
      expect(trimMediaMemo(blobs)).toBe(expected.length);
      deferred.resolve();
      await late;
      await resolve(b);
      expect(open).toHaveBeenCalledTimes(5);
      await resolve(b);
      expect(open).toHaveBeenCalledTimes(5);
    } finally { vi.unstubAllEnvs(); }
  });

  it('sends the WAV derivative to an audio model without changing the original playback reference', async () => {
    const bytes = VALID_WAV_BYTES;
    const media = {
      ...stubMediaStore(),
      open: vi.fn(async (_id: string, variant?: 'wav') => variant === 'wav' ? {
        name: 'voice.wav', mediaType: 'audio/wav', size: bytes.length,
        stream: async function* () { yield bytes; },
      } : undefined),
    };
    const service = resolver(new Map(), undefined, media);
    const url = buildKimiFileUrl(FILE_ID);
    const message: Message = { role: 'user', toolCalls: [], content: [{ type: 'audio_url', audioUrl: { url, name: 'voice.amr' } }] };
    expect(firstPart(await service.resolve([message], requester({ audioIn: true })))).toEqual({
      type: 'audio_url', audioUrl: { url: `data:audio/wav;base64,${bytes.toString('base64')}`, name: 'voice.wav', mimeType: 'audio/wav', size: bytes.length },
    });
    expect(firstPart(await service.resolve([message], requester({ audioIn: false })))).toMatchObject({ type: 'text' });
    expect(firstPart([message])).toEqual({ type: 'audio_url', audioUrl: { url, name: 'voice.amr' } });
    expect(media.open.mock.calls).toEqual([[FILE_ID, 'wav']]);
  });

  it('keeps a proprietary original as a path reference when no WAV derivative exists', async () => {
    const stream = vi.fn(async function* () { yield Buffer.from('silk'); });
    const service = resolver(new Map(), undefined, {
      ...stubMediaStore(),
      open: async (_id, variant) => variant === 'wav' ? undefined : {
        name: 'voice.silk', mediaType: 'audio/silk', size: 4, stream,
      },
    });
    const message: Message = { role: 'user', toolCalls: [], content: [
      { type: 'text', text: 'Attached audio: /sessions/current/attachments/voice.silk' },
      { type: 'audio_url', audioUrl: { url: buildKimiFileUrl(FILE_ID) } },
    ] };
    const result = await service.resolve([message], requester({ audioIn: true }));
    expect(result[0]!.content).toEqual([message.content[0], expect.objectContaining({ type: 'text' })]);
    expect(stream).not.toHaveBeenCalled();
  });

  it('normalizes alias audio MIME types for daemon refs and inline data URLs, and degrades inline audio when audio_in is false', async () => {
    const wavBytes = VALID_WAV_BYTES;
    const wavB64 = wavBytes.toString('base64');
    const mp3B64 = VALID_MP3_BYTES.toString('base64');
    const media = {
      ...stubMediaStore(),
      open: async (_id: string, variant?: 'wav') => variant === 'wav' ? undefined : {
        name: 'clip', mediaType: 'audio/x-wav', size: wavBytes.length,
        stream: async function* () { yield wavBytes; },
      },
    };
    const service = resolver(new Map(), undefined, media);

    const daemonMsg: Message = {
      role: 'user',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: buildKimiFileUrl(FILE_ID) } }],
    };
    expect(firstPart(await service.resolve([daemonMsg], requester({ audioIn: true })))).toEqual({
      type: 'audio_url',
      audioUrl: { url: `data:audio/wav;base64,${wavB64}`, name: 'clip', mimeType: 'audio/wav', size: wavBytes.length },
    });

    const canonicalInline: Message[] = [{
      role: 'user',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: `data:audio/mpeg;base64,${mp3B64}`, name: 'song.mp3' } }],
    }];
    expect(await service.resolve(canonicalInline, requester({ audioIn: true }))).toBe(canonicalInline);

    const aliasInline: Message = {
      role: 'tool',
      toolCallId: 'call_audio_1',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: `data:audio/mp3;base64,${mp3B64}`, name: 'song.mp3' } }],
    };
    expect(firstPart(await service.resolve([aliasInline], requester({ audioIn: true })))).toEqual({
      type: 'audio_url',
      audioUrl: { url: `data:audio/mpeg;base64,${mp3B64}`, name: 'song.mp3' },
    });
    expect(firstPart(await service.resolve([aliasInline], requester({ audioIn: false })))).toEqual({
      type: 'text',
      text: '[audio omitted: inline audio is unavailable for this model request]',
    });
  });

  it('resolves blobref:audio/... to data:audio/...;base64,... when audio_in is true and degrades when false or missing', async () => {
    const audioBytes = Buffer.from('ID3\u0003\u0000\u0000\u0000fake-mp3');
    const hash = 'a'.repeat(64);
    const blobs = blobStore();
    await blobs.put('agents/main/blobs', hash, audioBytes);

    const ix = createServices(disposables, {
      base: [registerStateServices],
      additionalServices: (reg) => {
        reg.defineInstance(IFileService, fileService(new Map()));
        reg.defineInstance(IBlobStore, blobs);
        reg.defineInstance(ITelemetryService, telemetry);
        reg.defineInstance(IFlagService, { enabled: () => true } as never);
        reg.defineInstance(ISessionMediaStore, stubMediaStore());
        reg.definePartialInstance(IAgentScopeContext, { scope: (name) => `agents/main/${name}` });
        reg.define(IAgentMediaResolverService, AgentMediaResolverService);
      },
    });
    const service = ix.get(IAgentMediaResolverService);

    const mp3Ref: Message = {
      role: 'tool',
      toolCallId: 'call_blob_1',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: `blobref:audio/mp3;${hash}`, name: 'clip.mp3' } }],
    };
    expect(firstPart(await service.resolve([mp3Ref], requester({ audioIn: true })))).toEqual({
      type: 'audio_url',
      audioUrl: { url: `data:audio/mpeg;base64,${audioBytes.toString('base64')}`, name: 'clip.mp3' },
    });
    expect(firstPart(await service.resolve([mp3Ref], requester({ audioIn: false })))).toEqual({
      type: 'text',
      text: '[audio omitted: inline audio is unavailable for this model request]',
    });

    const missingRef: Message = {
      role: 'user',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: `blobref:audio/wav;${'b'.repeat(64)}` } }],
    };
    expect(firstPart(await service.resolve([missingRef], requester({ audioIn: true })))).toEqual({
      type: 'text',
      text: '[audio omitted: inline audio is unavailable for this model request]',
    });
  });
});

describe('AgentMediaResolverService video strategy', () => {
  it('uploads a kimi-file video once and reuses the cached reference on later steps', async () => {
    const upload = vi.fn(async (): Promise<VideoURLPart> => msPart('prov-1'));
    const res = resolver(new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]));
    const req = requester({ uploadVideo: upload });
    const message = videoMessage(buildKimiFileUrl(FILE_ID));

    const first = await res.resolve([message], req);
    const second = await res.resolve([message], req);

    expect(firstPart(first)).toEqual(msPart('prov-1'));
    expect(firstPart(second)).toEqual(msPart('prov-1'));
    expect(upload).toHaveBeenCalledTimes(1);

    const plain = [videoMessage('ms://already-uploaded')];
    expect(await res.resolve(plain, req)).toBe(plain);
  });

  it('degrades to the path tag when the current model cannot accept video, ignoring a memoized upload', async () => {
    const upload = vi.fn(async (): Promise<VideoURLPart> => msPart('prov-1'));
    const canonical = await plantCanonical(FILE_ID, '.mp4', VIDEO_BYTES);
    const res = resolver(new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]), sessionDir);
    const message = videoMessage(buildKimiFileUrl(FILE_ID));

    const capable = await res.resolve([message], requester({ uploadVideo: upload }));
    expect(firstPart(capable)).toEqual(msPart('prov-1'));

    const incapable = await res.resolve(
      [message],
      requester({ videoIn: false, uploadVideo: upload }),
    );
    expect(firstPart(incapable)).toEqual({
      type: 'text',
      text: `<video path="${canonical}"></video>`,
    });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('reuses a persisted upload across resolver instances without re-uploading', async () => {
    const files = new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]);
    const blobs = blobStore();
    const message = videoMessage(buildKimiFileUrl(FILE_ID));

    const upload1 = vi.fn(async (): Promise<VideoURLPart> => msPart('prov-1'));
    await new AgentMediaResolverService(fileService(files), blobs, telemetry, new AgentStateService(), stubMediaStore()).resolve(
      [message],
      requester({ uploadVideo: upload1 }),
    );

    const upload2 = vi.fn(async (): Promise<VideoURLPart> => msPart('prov-2'));
    const out = await new AgentMediaResolverService(fileService(files), blobs, telemetry, new AgentStateService(), stubMediaStore()).resolve(
      [message],
      requester({ uploadVideo: upload2 }),
    );

    expect(firstPart(out)).toEqual(msPart('prov-1'));
    expect(upload1).toHaveBeenCalledTimes(1);
    expect(upload2).not.toHaveBeenCalled();
  });

  type TagCase = {
    name: string;
    files: Map<string, { name: string; bytes: Buffer }>;
    fileId: string;
    req: (upload: ModelRequester['uploadVideo']) => ModelRequester;
  };

  it.each<TagCase>([
    {
      name: 'the model cannot ingest video',
      files: new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]),
      fileId: FILE_ID,
      req: (upload) => requester({ videoIn: false, uploadVideo: upload }),
    },
    {
      name: 'a no-upload provider whose wire drops inline video (openai family)',
      files: new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]),
      fileId: FILE_ID,
      req: () => requester({ protocol: 'openai', uploadVideo: undefined }),
    },
    {
      name: 'the bytes do not sniff as a video',
      files: new Map([[FILE_ID, { name: 'clip.mp4', bytes: PNG_BYTES }]]),
      fileId: FILE_ID,
      req: (upload) => requester({ uploadVideo: upload }),
    },
    {
      name: 'the reference is stale',
      files: new Map(),
      fileId: 'missing',
      req: (upload) => requester({ uploadVideo: upload }),
    },
  ])('degrades when $name', async ({ files, fileId, req }) => {
    const upload = vi.fn();
    const canonical =
      fileId === FILE_ID ? await plantCanonical(FILE_ID, '.mp4', VIDEO_BYTES) : undefined;
    const out = await resolver(files, sessionDir).resolve(
      [videoMessage(buildKimiFileUrl(fileId))],
      req(upload),
    );

    expect(firstPart(out)).toEqual({
      type: 'text',
      text: canonical === undefined ? VIDEO_UNAVAILABLE_TEXT : `<video path="${canonical}"></video>`,
    });
    expect(upload).not.toHaveBeenCalled();
  });

  it('rethrows an auth failure so it can drive credential refresh', async () => {
    const upload = vi.fn(async () => {
      throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
    });
    const res = resolver(new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]));

    await expect(
      res.resolve([videoMessage(buildKimiFileUrl(FILE_ID))], requester({ uploadVideo: upload })),
    ).rejects.toThrow('unauthorized');
  });

  it('rethrows a cancelled upload without memoizing the fallback', async () => {
    const controller = new AbortController();
    const interrupted = vi.fn(async () => {
      controller.abort();
      throw new Error('socket closed');
    });
    const res = resolver(new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]));
    const message = videoMessage(buildKimiFileUrl(FILE_ID));

    await expect(
      res.resolve([message], requester({ uploadVideo: interrupted }), controller.signal),
    ).rejects.toThrow('socket closed');

    const retry = vi.fn(async (): Promise<VideoURLPart> => msPart('prov-1'));
    const out = await res.resolve([message], requester({ uploadVideo: retry }));
    expect(firstPart(out)).toEqual(msPart('prov-1'));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('retries the upload on a later step after a transient failure instead of freezing the tag', async () => {
    let uploadCalls = 0;
    const upload = vi.fn(async (): Promise<VideoURLPart> => {
      uploadCalls += 1;
      if (uploadCalls === 1) throw new Error('files endpoint unavailable');
      return msPart('prov-1');
    });
    const canonical = await plantCanonical(FILE_ID, '.mp4', VIDEO_BYTES);
    const res = resolver(new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]), sessionDir);
    const message = videoMessage(buildKimiFileUrl(FILE_ID));
    const req = requester({ uploadVideo: upload });

    const failed = await res.resolve([message], req);
    expect(firstPart(failed)).toEqual({
      type: 'text',
      text: `<video path="${canonical}"></video>`,
    });

    const retried = await res.resolve([message], req);
    expect(firstPart(retried)).toEqual(msPart('prov-1'));
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it('emits an unavailable placeholder when a stale reference has no canonical copy', async () => {
    const out = await resolver(new Map()).resolve(
      [videoMessage(buildKimiFileUrl('missing'))],
      requester({ uploadVideo: vi.fn() }),
    );

    expect(firstPart(out)).toEqual({
      type: 'text',
      text: VIDEO_UNAVAILABLE_TEXT,
    });
  });

  it('compresses oversized inline video and audio once, memoizes across turns and instances, and honors full_resolution=1', async () => {
    const bigVideo = makeValidMp4(1024);
    const bigAudio = Buffer.concat([VALID_WAV_BYTES, Buffer.alloc(1024, 0x55)]);
    const compressedVideo = makeValidMp4(16);
    const compressedAudio = VALID_MP3_BYTES;
    const runner = vi.fn<AvCompressRunner>(async (cmd, args) => {
      if (cmd.includes('ffprobe')) return { stdout: '1/1\n', stderr: '' };
      const outPath = args.at(-1)!;
      await writeFile(outPath, outPath.endsWith('.mp4') ? compressedVideo : compressedAudio);
      return { stdout: '', stderr: '' };
    });
    setConfiguredAvInlineByteBudget(256);
    setConfiguredAvCompressRunner(runner);

    const files = new Map([[FILE_ID, { name: 'clip.mp4', bytes: bigVideo }]]);
    const blobs = blobStore();
    const media = {
      ...stubMediaStore(),
      open: vi.fn(async (_id: string, variant?: 'wav') => variant === 'wav' ? {
        name: 'voice.wav', mediaType: 'audio/wav', size: bigAudio.length,
        stream: async function* () { yield bigAudio; },
      } : undefined),
    };

    const res1 = resolver(files, undefined, media, blobs);
    const req = requester({ protocol: 'anthropic', providerType: 'anthropic', videoIn: true, audioIn: true });
    const vMsg = videoMessage(buildKimiFileUrl(FILE_ID));
    const aMsg: Message = {
      role: 'user',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: buildKimiFileUrl(FILE_ID), name: 'voice.wav' } }],
    };

    const firstVideo = await res1.resolve([vMsg], req);
    const secondVideo = await res1.resolve([vMsg], req);
    expect(firstPart(firstVideo)).toEqual({
      type: 'video_url',
      videoUrl: { url: `data:video/mp4;base64,${compressedVideo.toString('base64')}`, size: compressedVideo.length },
    });
    expect(firstPart(secondVideo)).toEqual(firstPart(firstVideo));

    const firstAudio = await res1.resolve([aMsg], req);
    const secondAudio = await res1.resolve([aMsg], req);
    expect(firstPart(firstAudio)).toEqual({
      type: 'audio_url',
      audioUrl: { url: `data:audio/mpeg;base64,${compressedAudio.toString('base64')}`, name: 'voice.wav', mimeType: 'audio/mpeg', size: compressedAudio.length },
    });
    expect(firstPart(secondAudio)).toEqual(firstPart(firstAudio));
    expect(media.open).toHaveBeenCalledTimes(1);

    const ffmpegCallsBeforeSecondInstance = runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe')).length;
    expect(ffmpegCallsBeforeSecondInstance).toBe(2);
    const firstVideoCall = runner.mock.calls.find(([cmd]) => !cmd.includes('ffprobe'));
    expect(firstVideoCall?.[1]).toContain('fps=fps=1:round=near,scale=\'trunc(min(1280,iw)/2)*2\':-2:flags=lanczos');

    const res2 = resolver(files, undefined, media, blobs);
    expect(firstPart(await res2.resolve([vMsg], req))).toEqual(firstPart(firstVideo));
    expect(firstPart(await res2.resolve([aMsg], req))).toEqual(firstPart(firstAudio));
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe')).length).toBe(2);

    const fullResVideo = await res1.resolve([videoMessage(`${buildKimiFileUrl(FILE_ID)}?full_resolution=1`)], req);
    expect(firstPart(fullResVideo)).toEqual({
      type: 'video_url',
      videoUrl: { url: `data:video/mp4;base64,${bigVideo.toString('base64')}`, size: bigVideo.length },
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe')).length).toBe(2);
  });

  it('sanitizes inline video data/blobref parts, missing placeholders, unsupported models, and poisoned media', async () => {
    const validHash = 'c'.repeat(64);
    const corruptHash = 'd'.repeat(64);
    const blobs = blobStore();
    await blobs.put('agents/main/blobs', validHash, VIDEO_BYTES);
    await blobs.put('agents/main/blobs', corruptHash, UNFINALIZED_MP4_BYTES);

    const ix = createServices(disposables, {
      base: [registerStateServices],
      additionalServices: (reg) => {
        reg.defineInstance(IFileService, fileService(new Map([[FILE_ID, { name: 'unfinalized.mp4', bytes: UNFINALIZED_MP4_BYTES }]])));
        reg.defineInstance(IBlobStore, blobs);
        reg.defineInstance(ITelemetryService, telemetry);
        reg.defineInstance(IFlagService, { enabled: () => true } as never);
        reg.defineInstance(ISessionMediaStore, stubMediaStore());
        reg.definePartialInstance(IAgentScopeContext, { agentId: 'main', scope: (name) => `agents/main/${name}` });
        reg.define(IAgentMediaResolverService, AgentMediaResolverService);
      },
    });
    const service = ix.get(IAgentMediaResolverService);
    const req = requester({ videoIn: true, audioIn: true, imageIn: true });

    const validInline = [videoMessage(`data:video/mp4;base64,${VIDEO_BYTES.toString('base64')}`)];
    expect(await service.resolve(validInline, req)).toBe(validInline);

    const corruptInline = [videoMessage(`data:video/mp4;base64,${UNFINALIZED_MP4_BYTES.toString('base64')}`)];
    expect(firstPart(await service.resolve(corruptInline, req))).toEqual({
      type: 'text',
      text: '[video omitted: the file or media data is empty, corrupted, or incomplete]',
    });

    const octetStreamCorruptInline = [
      videoMessage(`data:application/octet-stream;base64,${UNFINALIZED_MP4_BYTES.toString('base64')}`),
    ];
    expect(firstPart(await service.resolve(octetStreamCorruptInline, req))).toEqual({
      type: 'text',
      text: '[video omitted: the file or media data is empty, corrupted, or incomplete]',
    });

    const mislabeledAviCorruptInline = [
      videoMessage(`data:video/x-msvideo;base64,${UNFINALIZED_MP4_BYTES.toString('base64')}`),
    ];
    expect(firstPart(await service.resolve(mislabeledAviCorruptInline, req))).toEqual({
      type: 'text',
      text: '[video omitted: the file or media data is empty, corrupted, or incomplete]',
    });

    const octetStreamValidMp4 = [
      videoMessage(`data:application/octet-stream;base64,${VIDEO_BYTES.toString('base64')}`),
    ];
    expect(firstPart(await service.resolve(octetStreamValidMp4, req))).toEqual({
      type: 'video_url',
      videoUrl: { url: `data:video/mp4;base64,${VIDEO_BYTES.toString('base64')}` },
    });

    const octetStreamAudioCorrupt = [{
      role: 'user' as const,
      toolCalls: [],
      content: [{
        type: 'audio_url' as const,
        audioUrl: { url: `data:application/octet-stream;base64,${UNFINALIZED_MP4_BYTES.toString('base64')}` },
      }],
    }];
    expect(firstPart(await service.resolve(octetStreamAudioCorrupt, req))).toEqual({
      type: 'text',
      text: '[audio omitted: the file or media data is empty, corrupted, or incomplete]',
    });

    expect(firstPart(await service.resolve([videoMessage(`blobref:video/mp4;${validHash}`)], req))).toEqual({
      type: 'video_url',
      videoUrl: { url: `data:video/mp4;base64,${VIDEO_BYTES.toString('base64')}` },
    });

    expect(firstPart(await service.resolve([videoMessage(`blobref:video/mp4;${corruptHash}`)], req))).toEqual({
      type: 'text',
      text: '[video omitted: the file or media data is empty, corrupted, or incomplete]',
    });

    expect(firstPart(await service.resolve(validInline, requester({ videoIn: false })))).toEqual({
      type: 'text',
      text: '[video omitted: the current model does not support video input]',
    });

    expect(firstPart(await service.resolve([videoMessage(MISSING_MEDIA_PLACEHOLDER)], req))).toEqual({
      type: 'text',
      text: VIDEO_UNAVAILABLE_TEXT,
    });
    expect(firstPart(await service.resolve([imageMessage(MISSING_MEDIA_PLACEHOLDER)], req))).toEqual({
      type: 'text',
      text: IMAGE_UNAVAILABLE_TEXT,
    });
    expect(firstPart(await service.resolve([{
      role: 'user',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: MISSING_MEDIA_PLACEHOLDER } }],
    }], req))).toEqual({
      type: 'text',
      text: '[audio omitted: inline audio is unavailable for this model request]',
    });

    const upload = vi.fn();
    expect(firstPart(await service.resolve([videoMessage(buildKimiFileUrl(FILE_ID))], requester({ uploadVideo: upload })))).toEqual({
      type: 'text',
      text: '[video omitted: the file or media data is empty, corrupted, or incomplete]',
    });
    expect(upload).not.toHaveBeenCalled();

    service.markMediaPoisoned?.([`data:video/mp4;base64,${VIDEO_BYTES.toString('base64')}`]);
    expect(firstPart(await service.resolve(validInline, req))).toEqual({
      type: 'text',
      text: '[media omitted: rejected by model provider as empty, corrupted, or unsupported]',
    });
    expect(firstPart(await service.resolve([videoMessage(`blobref:video/mp4;${validHash}`)], req))).toEqual({
      type: 'text',
      text: '[media omitted: rejected by model provider as empty, corrupted, or unsupported]',
    });
  });
});

describe('AgentMediaResolverService canonical session bytes', () => {
  it.each([
    {
      kind: 'video',
      bytes: VIDEO_BYTES,
      fileName: `${FILE_ID}.mp4`,
      message: videoMessage(buildKimiFileUrl(FILE_ID)),
      expected: msPart('prov-1'),
      uploads: 1,
    },
    {
      kind: 'image',
      bytes: PNG_BYTES,
      fileName: `${FILE_ID}.png`,
      message: imageMessage(buildKimiFileUrl(FILE_ID)),
      expected: { type: 'image_url', imageUrl: { url: PNG_DATA_URL } },
      uploads: 0,
    },
  ])(
    'reads canonical session bytes for a $kind after the transient upload is released',
    async ({ bytes, fileName, message, expected, uploads }) => {
      const mediaStore = stubMediaStore();
      mediaStore.read = async () => ({ data: bytes, name: fileName });
      const res = resolver(new Map(), undefined, mediaStore);
      const upload = vi.fn(async (): Promise<VideoURLPart> => msPart('prov-1'));

      const out = await res.resolve([message], requester({ uploadVideo: upload }));

      expect(upload).toHaveBeenCalledTimes(uploads);
      expect(firstPart(out)).toEqual(expected);
    },
  );
});

describe('AgentMediaResolverService image upload references', () => {
  const imagePart = { type: 'image_url', imageUrl: { url: 'ms://image-fixture', id: 'image-fixture' } } as const;

  it('persists only the remote id and revalidates it across resolver instances with the same auth', async () => {
    const files = new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]);
    const blobs = blobStore();
    const put = vi.spyOn(blobs, 'put');
    const uploadImage = vi.fn<NonNullable<ModelRequester['uploadImage']>>().mockResolvedValue(imagePart);
    const req = requester({ baseUrl: 'https://api.kimi.com/coding/v1', authProvider: { getAuth: async () => ({ apiKey: 'fixture-token' }) }, uploadImage });
    const messages = [imageMessage(buildKimiFileUrl(FILE_ID))];
    const original = structuredClone(messages);
    const headers = { 'x-kiki-internal-suppress-request-identity': '1' };
    expect(firstPart(await resolver(files, undefined, stubMediaStore(), blobs).resolve(messages, req, undefined, headers))).toEqual(imagePart);
    expect(firstPart(await resolver(files, undefined, stubMediaStore(), blobs).resolve(messages, req, undefined, { 'User-Agent': 'another-fixture' }))).toEqual(imagePart);
    expect(uploadImage.mock.calls[0]?.[1]?.headers).toEqual(headers);
    expect(uploadImage).toHaveBeenCalledTimes(2);
    expect(uploadImage.mock.calls[0]?.[1]?.cachedFileId).toBeUndefined();
    expect(uploadImage.mock.calls[1]?.[1]?.cachedFileId).toBe('image-fixture');
    expect(uploadImage.mock.calls[0]?.[0]).toEqual({ data: PNG_BYTES, mimeType: 'image/png', filename: 'pic.png' });
    expect(put.mock.calls.every(([scope, key, value]) => {
      if (scope !== 'image-upload-cache' || key.includes('fixture-token')) return false;
      const decoded = JSON.parse(new TextDecoder().decode(value)) as { llmFileId?: string; uploadedAtMs?: number };
      return decoded.llmFileId === 'image-fixture' && typeof decoded.uploadedAtMs === 'number';
    })).toBe(true);
    expect(files.get(FILE_ID)?.bytes).toEqual(PNG_BYTES);
    expect(messages).toEqual(original);
  });

  it('isolates image references by endpoint, protocol, provider and current credentials', async () => {
    let apiKey = 'fixture-first';
    const authProvider = { getAuth: async () => ({ apiKey }) };
    const uploadImage = vi.fn<NonNullable<ModelRequester['uploadImage']>>().mockResolvedValue(imagePart);
    const opts = { baseUrl: 'https://api.kimi.com/coding/v1', authProvider, uploadImage };
    const res = resolver(new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]));
    const messages = [imageMessage(buildKimiFileUrl(FILE_ID))];
    await res.resolve(messages, requester(opts));
    await res.resolve(messages, requester({ ...opts, baseUrl: 'https://api.moonshot.ai/v1' }));
    await res.resolve(messages, requester({ ...opts, protocol: 'anthropic' }));
    await res.resolve(messages, requester({ ...opts, providerName: 'other-provider' }));
    await res.resolve(messages, requester({ ...opts, headers: { authorization: 'Bearer explicit-fixture' } }));
    apiKey = 'fixture-second';
    await res.resolve(messages, requester(opts));
    expect(uploadImage.mock.calls.every(([, options]) => options?.cachedFileId === undefined)).toBe(true);
    await res.resolve(messages, requester(opts));
    expect(uploadImage.mock.lastCall?.[1]?.cachedFileId).toBe('image-fixture');
  });

  it('retries a transient image upload without dropping bytes or freezing the inline fallback', async () => {
    const uploadImage = vi.fn<NonNullable<ModelRequester['uploadImage']>>()
      .mockRejectedValueOnce(new Error('temporary files failure')).mockResolvedValue(imagePart);
    const req = requester({ uploadImage });
    const res = resolver(new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]));
    const messages = [imageMessage(buildKimiFileUrl(FILE_ID))];
    expect(firstPart(await res.resolve(messages, req))).toEqual({ type: 'image_url', imageUrl: { url: PNG_DATA_URL } });
    expect(firstPart(await res.resolve(messages, req))).toEqual(imagePart);
    expect(uploadImage).toHaveBeenCalledTimes(2);
  });

  it('surfaces auth and cancellation failures without replacing the canonical attachment', async () => {
    const controller = new AbortController();
    const uploadImage = vi.fn<NonNullable<ModelRequester['uploadImage']>>()
      .mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { statusCode: 401 }))
      .mockImplementationOnce(async () => { controller.abort(); throw new Error('cancelled upload'); })
      .mockResolvedValue(imagePart);
    const req = requester({ uploadImage });
    const res = resolver(new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]));
    const messages = [imageMessage(buildKimiFileUrl(FILE_ID))];
    await expect(res.resolve(messages, req)).rejects.toThrow('unauthorized');
    await expect(res.resolve(messages, req, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(firstPart(await res.resolve(messages, req))).toEqual(imagePart);
    expect(messages[0]?.content[0]).toEqual({ type: 'image_url', imageUrl: { url: buildKimiFileUrl(FILE_ID) } });
  });
});

describe('AgentMediaResolverService image strategy', () => {
  it('inlines a daemon-ref image as a canonical base64 data url, leaving other parts untouched', async () => {
    const res = resolver(new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]));
    const tagPart: ContentPart = { type: 'text', text: IMAGE_TAG };
    const remotePart: ContentPart = {
      type: 'image_url',
      imageUrl: { url: 'https://example.com/pic.png' },
    };
    const message = imageMessage(buildKimiFileUrl(FILE_ID), tagPart, remotePart);

    const out = await res.resolve([message], requester({}));

    expect(out[0]!.content).toEqual([
      tagPart,
      remotePart,
      { type: 'image_url', imageUrl: { url: PNG_DATA_URL } },
    ]);
  });

  it('revalidates a rehydrated blob image with recoverable ancillary metadata without losing its bytes', async () => {
    const bytes = withPngChunk(withPngChunk(PNG_BYTES, 'tEXt', Buffer.alloc(4096, 65)), 'gAMA', Buffer.from([1]));
    const blobs = blobStore();
    const ix = createServices(disposables, { additionalServices: reg => {
      reg.defineInstance(IBlobStore, blobs);
      reg.definePartialInstance(IAgentScopeContext, { scope: name => `agents/main/${name}` });
      reg.define(IAgentBlobService, AgentBlobServiceImpl);
    } });
    const blobService = ix.get(IAgentBlobService);
    const original = imageMessage(`data:image/png;base64,${bytes.toString('base64')}`);
    const persisted = await blobService.offloadParts(original.content);
    expect(persisted[0]).toMatchObject({ type: 'image_url', imageUrl: { url: expect.stringMatching(/^blobref:image\/png;/u) } });
    const rehydrated = [{ ...original, content: [...await blobService.loadParts(persisted)] }];
    try {
      expect(await resolver(new Map(), undefined, stubMediaStore(), blobs).resolve(rehydrated, requester({ providerType: 'anthropic' }))).toBe(rehydrated);
      expect(rehydrated[0]?.content).toEqual(original.content);
    } finally { await closeCpuPool(); }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('degrades undecodable or invalid historical inline image data URLs to corrupt text placeholders', async () => {
    const res = resolver(new Map());
    expect(firstPart(await res.resolve([imageMessage('data:image/png;base64,%%%')], requester({})))).toEqual({
      type: 'text',
      text: '[image omitted: the file or media data is empty, corrupted, or incomplete]',
    });
    const url = `data:image/png;base64,${PNG_BYTES.subarray(0, -12).toString('base64')}`;
    expect(firstPart(await res.resolve([imageMessage(url)], requester({})))).toEqual({
      type: 'text',
      text: '[image omitted: the file or media data is empty, corrupted, or incomplete]',
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps every attachment when accumulated inline media exceeds 20 MiB', async () => {
    const bytes = Buffer.concat([PNG_BYTES, Buffer.alloc(11 * 1024 * 1024)]);
    const files = new Map(['first', 'second'].map((id) => [id, { name: 'original.png', bytes }]));
    const messages = ['first', 'second'].map((id) => imageMessage(buildKimiFileUrl(id)));
    const out = await resolver(files).resolve(messages, requester({ providerType: 'openai' }));
    expect(out).toHaveLength(2);
    for (const message of out) {
      expect(message.content).toHaveLength(1);
      const part = message.content[0]!;
      expect(part.type).toBe('image_url');
      if (part.type === 'image_url') expect(Buffer.compare(Buffer.from(part.imageUrl.url.split(',')[1]!, 'base64'), bytes)).toBe(0);
    }
    expect(messages.map((message) => message.content[0])).toEqual(['first', 'second'].map((id) => ({ type: 'image_url', imageUrl: { url: buildKimiFileUrl(id) } })));
  });

  it('converts an unsupported BMP to the configured PNG target before the request', async () => {
    const res = resolver(new Map());
    const message = imageMessage(`data:image/bmp;base64,${BMP_BYTES.toString('base64')}`);
    const out = await res.resolve(
      [message],
      requester({
        providerType: 'openai',
        imagePolicy: {
          acceptedTypes: new Set(['image/png']),
          convertUnsupported: 'png',
        },
      }),
    );

    const part = firstPart(out);
    expect(part.type).toBe('image_url');
    expect(part.type === 'image_url' ? part.imageUrl.url : '').toMatch(/^data:image\/png;base64,/);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not convert when the experimental conversion flag is disabled', async () => {
    const res = new AgentMediaResolverService(
      fileService(new Map()),
      blobStore(),
      telemetry,
      new AgentStateService(),
      stubMediaStore(),
      { enabled: () => false } as never,
    );
    const message = imageMessage(`data:image/bmp;base64,${BMP_BYTES.toString('base64')}`);
    const out = await res.resolve(
      [message],
      requester({
        providerType: 'openai',
        imagePolicy: {
          acceptedTypes: new Set(['image/png']),
          convertUnsupported: 'auto',
        },
      }),
    );

    expect(firstPart(out)).toMatchObject({
      type: 'text',
      text: expect.stringContaining('unsupported image format image/bmp'),
    });
  });

  it('leaves an unsupported image omitted when conversion is off', async () => {
    const res = resolver(new Map());
    const message = imageMessage(`data:image/bmp;base64,${BMP_BYTES.toString('base64')}`);
    const out = await res.resolve(
      [message],
      requester({
        providerType: 'openai',
        imagePolicy: {
          acceptedTypes: new Set(['image/png']),
          convertUnsupported: 'off',
        },
      }),
    );

    expect(firstPart(out)).toMatchObject({
      type: 'text',
      text: expect.stringContaining('unsupported image format image/bmp'),
    });
  });

  it('auto-converts only unsupported formats and preserves accepted image parts', async () => {
    const res = resolver(new Map());
    const accepted = imageMessage(PNG_DATA_URL);
    const policy: ResolvedImagePolicy = {
      acceptedTypes: new Set(['image/png', 'image/jpeg']),
      convertUnsupported: 'auto',
    };

    const acceptedMessages = [accepted];
    expect(
      await res.resolve(
        acceptedMessages,
        requester({ providerType: 'openai', imagePolicy: policy }),
      ),
    ).toBe(acceptedMessages);

    const unsupported = imageMessage(`data:image/bmp;base64,${BMP_BYTES.toString('base64')}`);
    const converted = await res.resolve(
      [unsupported],
      requester({ providerType: 'openai', imagePolicy: policy }),
    );
    const part = firstPart(converted);
    expect(part.type).toBe('image_url');
    expect(part.type === 'image_url' ? part.imageUrl.url : '').toMatch(/^data:image\/png;base64,/);
  });

  it('accepts a valid unpadded base64 image without rejecting it', async () => {
    const base64 = PNG_BYTES.toString('base64').replace(/=+$/u, '');
    const out = await resolver(new Map()).resolve(
      [imageMessage(`data:image/png;base64,${base64}`)],
      requester({}),
    );
    expect(firstPart(out)).toEqual({
      type: 'image_url',
      imageUrl: { url: `data:image/png;base64,${base64}` },
    });
  });

  it.each([
    { name: 'invalid alphabet', url: 'data:image/png;base64,%%%not-base64%%%' },
    { name: 'truncated unpadded payload', url: `data:image/png;base64,${'A'.repeat(1022)}` },
    { name: 'empty payload', url: 'data:image/png;base64,' },
  ])('degrades an incomplete inline image without changing the original composition ($name)', async ({ url }) => {
    const res = resolver(new Map());
    const messages = [imageMessage(url)];

    const out = await res.resolve(
      messages,
      requester({
        providerType: 'openai',
        imagePolicy: {
          acceptedTypes: new Set(['image/png']),
          convertUnsupported: 'off',
        },
      }),
    );
    expect(firstPart(out)).toEqual({
      type: 'text',
      text: '[image omitted: the file or media data is empty, corrupted, or incomplete]',
    });
    expect(messages[0]!.content[0]).toEqual({ type: 'image_url', imageUrl: { url } });
  });

  it('degrades zero-byte canonical files, missing image blobrefs, expired upload cache (>18h), and evicts upload cache on poison', async () => {
    const zeroImage = resolver(new Map([[FILE_ID, { name: 'empty.png', bytes: Buffer.alloc(0) }]]));
    expect(firstPart(await zeroImage.resolve([imageMessage(buildKimiFileUrl(FILE_ID))], requester({})))).toEqual({
      type: 'text',
      text: '[image omitted: the file or media data is empty, corrupted, or incomplete]',
    });

    const zeroVideo = resolver(new Map([[FILE_ID, { name: 'empty.mp4', bytes: Buffer.alloc(0) }]]));
    expect(firstPart(await zeroVideo.resolve([videoMessage(buildKimiFileUrl(FILE_ID))], requester({})))).toEqual({
      type: 'text',
      text: '[video omitted: the file or media data is empty, corrupted, or incomplete]',
    });

    const missingHash = 'c'.repeat(64);
    const blobs = blobStore();
    const res = resolver(new Map(), undefined, stubMediaStore(), blobs);
    expect(firstPart(await res.resolve([imageMessage(`blobref:image/png;${missingHash}`)], requester({})))).toEqual({
      type: 'text',
      text: IMAGE_UNAVAILABLE_TEXT,
    });

    const baseNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    try {
      const files = new Map([[FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES }]]);
      const upload = vi.fn<NonNullable<ModelRequester['uploadVideo']>>()
        .mockResolvedValueOnce(msPart('prov-fresh'))
        .mockResolvedValueOnce(msPart('prov-reuploaded'));
      const videoMsg = [videoMessage(buildKimiFileUrl(FILE_ID))];
      const sameResolver = resolver(files, undefined, stubMediaStore(), blobs);
      expect(firstPart(await sameResolver.resolve(videoMsg, requester({ uploadVideo: upload })))).toEqual(msPart('prov-fresh'));

      nowSpy.mockReturnValue(baseNow + 19 * 60 * 60 * 1000);
      expect(firstPart(await sameResolver.resolve(videoMsg, requester({ uploadVideo: upload })))).toEqual(msPart('prov-reuploaded'));
      expect(upload).toHaveBeenCalledTimes(2);

      files.delete(FILE_ID);
      expect(firstPart(await sameResolver.resolve(videoMsg, requester({ uploadVideo: upload })))).toEqual({
        type: 'text',
        text: '[video omitted: the uploaded file is no longer available]',
      });

      const delSpy = vi.spyOn(blobs, 'delete');
      files.set(FILE_ID, { name: 'clip.mp4', bytes: VIDEO_BYTES });
      upload.mockResolvedValueOnce(msPart('prov-third'));
      expect(firstPart(await sameResolver.resolve(videoMsg, requester({ uploadVideo: upload })))).toEqual(msPart('prov-third'));
      sameResolver.markMediaPoisoned?.(['ms://prov-third']);
      expect(delSpy).toHaveBeenCalledWith('video-upload-cache', expect.any(String));

      const imageFiles = new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]);
      const imgUpload = vi.fn<NonNullable<ModelRequester['uploadImage']>>(async (_input, opts) => ({
        type: 'image_url',
        imageUrl: { url: `ms://${opts?.cachedFileId ?? 'img-fresh'}` },
      }));
      const imgReq = requester({
        baseUrl: 'https://api.kimi.com/coding/v1',
        authProvider: { getAuth: async () => ({ apiKey: 'fixture-token' }) },
        uploadImage: imgUpload,
      });
      const imgMsg = [imageMessage(buildKimiFileUrl(FILE_ID))];
      const imgResolver = resolver(imageFiles, undefined, stubMediaStore(), blobs);
      nowSpy.mockReturnValue(baseNow);
      await imgResolver.resolve(imgMsg, imgReq);
      expect(imgUpload.mock.calls[0]?.[1]?.cachedFileId).toBeUndefined();
      nowSpy.mockReturnValue(baseNow + 10 * 60 * 60 * 1000);
      await imgResolver.resolve(imgMsg, imgReq);
      expect(imgUpload.mock.calls[1]?.[1]?.cachedFileId).toBe('img-fresh');
      nowSpy.mockReturnValue(baseNow + 19 * 60 * 60 * 1000);
      await imgResolver.resolve(imgMsg, imgReq);
      expect(imgUpload.mock.calls[2]?.[1]?.cachedFileId).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rethrows a cancelled image read instead of degrading to a tag', async () => {
    const controller = new AbortController();
    const files: IFileService = {
      _serviceBrand: undefined,
      save: async () => {
        throw new Error('unused');
      },
      delete: async () => {},
      get: async (fileId): Promise<GetResult> => ({
        meta: {
          id: fileId,
          name: 'pic.png',
          media_type: 'image/png',
          size: PNG_BYTES.length,
          created_at: new Date(0).toISOString(),
        },
        stream: () =>
          Readable.from(
            (async function* () {
              yield PNG_BYTES;
              controller.abort();
              throw new Error('socket closed');
            })(),
          ),
      }),
    };
    const res = new AgentMediaResolverService(
      files,
      blobStore(),
      telemetry,
      new AgentStateService(),
      stubMediaStore(),
    );

    await expect(
      res.resolve(
        [imageMessage(buildKimiFileUrl(FILE_ID))],
        requester({}),
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each([
    {
      name: 'the model cannot ingest images',
      files: new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]),
      fileId: FILE_ID,
      imageIn: false,
    },
    {
      name: 'the reference is stale',
      files: new Map<string, { name: string; bytes: Buffer }>(),
      fileId: 'missing',
      imageIn: true,
    },
    {
      name: 'the bytes sniff as a non-image media type',
      files: new Map([[FILE_ID, { name: 'pic.png', bytes: MP4_MAGIC_BYTES }]]),
      fileId: FILE_ID,
      imageIn: true,
    },
    {
      name: 'the bytes sniff as an unaccepted image mime',
      files: new Map([[FILE_ID, { name: 'pic.bmp', bytes: BMP_BYTES }]]),
      fileId: FILE_ID,
      imageIn: true,
      providerType: 'openai',
    },
  ])('degrades when $name', async ({ files, fileId, imageIn, providerType }) => {
    const canonical =
      fileId === FILE_ID ? await plantCanonical(FILE_ID, '.png', PNG_BYTES) : undefined;
    const message = imageMessage(buildKimiFileUrl(fileId));

    const out = await resolver(files, sessionDir).resolve(
      [message],
      requester({ imageIn, providerType }),
    );

    expect(out[0]!.content).toEqual([
      {
        type: 'text',
        text:
          canonical === undefined ? IMAGE_UNAVAILABLE_TEXT : `<image path="${canonical}"></image>`,
      },
    ]);
  });

  it('inlines a BMP for a provider that accepts it and re-judges the memo per provider', async () => {
    const matchingMemo = new Map([[FILE_ID, { name: 'pic.bmp', bytes: BMP_BYTES }]]);
    const counting = countingFileService(matchingMemo);
    const res = new AgentMediaResolverService(
      counting.service,
      blobStore(),
      telemetry,
      new AgentStateService(),
      stubMediaStore(),
    );
    const message = imageMessage(buildKimiFileUrl(FILE_ID));

    const kimi = await res.resolve([message], requester({ providerType: 'kimi' }));
    const other = await res.resolve(
      [message],
      requester({ providerType: 'openai', protocol: 'openai' }),
    );
    const again = await res.resolve([message], requester({ providerType: 'kimi' }));

    expect(firstPart(kimi)).toEqual({
      type: 'image_url',
      imageUrl: { url: `data:image/bmp;base64,${BMP_BYTES.toString('base64')}` },
    });
    expect(other[0]!.content).toEqual([{ type: 'text', text: IMAGE_UNAVAILABLE_TEXT }]);
    expect(firstPart(again)).toEqual(firstPart(kimi));
    expect(counting.gets).toBe(2);
  });

  it.each([
    {
      name: 'the model cannot ingest images and there is no canonical copy',
      files: new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]),
      url: buildKimiFileUrl(FILE_ID),
      imageIn: false,
      expected: IMAGE_UNAVAILABLE_TEXT,
    },
    {
      name: 'a bare stale reference has no canonical copy',
      files: new Map<string, { name: string; bytes: Buffer }>(),
      url: buildKimiFileUrl('missing'),
      imageIn: true,
      expected: IMAGE_UNAVAILABLE_TEXT,
    },
  ])('emits the fallback text part when $name', async ({ files, url, imageIn, expected }) => {
    const out = await resolver(files).resolve([imageMessage(url)], requester({ imageIn }));

    expect(out[0]!.content).toEqual([{ type: 'text', text: expected }]);
  });

  it('memoizes an inlined image across resolves without re-reading the bytes', async () => {
    const files = new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]);
    const counting = countingFileService(files);
    const res = new AgentMediaResolverService(
      counting.service,
      blobStore(),
      telemetry,
      new AgentStateService(),
      stubMediaStore(),
    );
    const message = imageMessage(buildKimiFileUrl(FILE_ID));
    const expected = { type: 'image_url', imageUrl: { url: PNG_DATA_URL } };

    const first = await res.resolve([message], requester({}));
    files.delete(FILE_ID);
    const second = await res.resolve(
      [message],
      requester({ providerType: 'other', protocol: 'anthropic' }),
    );

    expect(firstPart(first)).toEqual(expected);
    expect(firstPart(second)).toEqual(expected);
    expect(counting.gets).toBe(1);
  });

  it('re-reads an oversized image instead of memoizing its base64', async () => {
    const bigBytes = Buffer.concat([PNG_BYTES, Buffer.alloc(8 * 1024 * 1024)]);
    const files = new Map([[FILE_ID, { name: 'pic.png', bytes: bigBytes }]]);
    const counting = countingFileService(files);
    const res = new AgentMediaResolverService(
      counting.service,
      blobStore(),
      telemetry,
      new AgentStateService(),
      stubMediaStore(),
    );
    const message = imageMessage(buildKimiFileUrl(FILE_ID));

    const first = await res.resolve([message], requester({}));
    const second = await res.resolve([message], requester({}));

    expect(firstPart(first)).toEqual(firstPart(second));
    expect(counting.gets).toBe(2);
  });

  it('evicts the least-recently-hit memo entry once the total byte budget is exceeded', async () => {
    const bigPng = (): Buffer =>
      Buffer.concat([PNG_BYTES, Buffer.alloc(8 * 1024 * 1024 - PNG_BYTES.length)]);
    const ids = Array.from({ length: 9 }, (_, i) => `file_${i}`);
    const files = new Map(ids.map((id) => [id, { name: 'pic.png', bytes: bigPng() }]));
    const counting = countingFileService(files);
    const res = new AgentMediaResolverService(
      counting.service,
      blobStore(),
      telemetry,
      new AgentStateService(),
      stubMediaStore(),
    );
    const req = requester({});

    for (const id of ids.slice(0, 8)) {
      await res.resolve([imageMessage(buildKimiFileUrl(id))], req);
    }
    await res.resolve([imageMessage(buildKimiFileUrl('file_0'))], req);
    await res.resolve([imageMessage(buildKimiFileUrl('file_8'))], req);
    expect(counting.gets).toBe(9);

    await res.resolve([imageMessage(buildKimiFileUrl('file_0'))], req);
    expect(counting.gets).toBe(9);
    await res.resolve([imageMessage(buildKimiFileUrl('file_1'))], req);
    expect(counting.gets).toBe(10);
  });

  it.each([
    {
      name: 'the model cannot ingest images',
      present: true,
      imageIn: false,
      reads: 1,
    },
    {
      name: 'the bytes are initially unreadable',
      present: false,
      imageIn: true,
      reads: 2,
    },
  ])(
    'does not memoize a degrade when $name, resolving inline once it can',
    async ({ present, imageIn, reads }) => {
      const files = new Map<string, { name: string; bytes: Buffer }>();
      if (present) files.set(FILE_ID, { name: 'pic.png', bytes: PNG_BYTES });
      const counting = countingFileService(files);
      const canonical = await plantCanonical(FILE_ID, '.png', PNG_BYTES);
      const res = new AgentMediaResolverService(
        counting.service,
        blobStore(),
        telemetry,
        new AgentStateService(),
        stubMediaStore(sessionDir),
      );
      const message = imageMessage(buildKimiFileUrl(FILE_ID));

      const degraded = await res.resolve([message], requester({ imageIn }));
      if (!present) files.set(FILE_ID, { name: 'pic.png', bytes: PNG_BYTES });
      const out = await res.resolve([message], requester({}));

      expect(firstPart(degraded)).toEqual({
        type: 'text',
        text: `<image path="${canonical}"></image>`,
      });
      expect(firstPart(out)).toEqual({ type: 'image_url', imageUrl: { url: PNG_DATA_URL } });
      expect(counting.gets).toBe(reads);
    },
  );
});

describe('AgentMediaResolverService session-canonical display path', () => {
  it.each([
    {
      name: 'synthesizes the degrade tag from the canonical path when it exists',
      canonical: true,
    },
    {
      name: 'emits the unavailable placeholder when no canonical copy exists',
      canonical: false,
    },
  ])('$name', async ({ canonical: plant }) => {
    const canonical = plant ? await plantCanonical(FILE_ID, '.png', PNG_BYTES) : undefined;
    const message = imageMessage(buildKimiFileUrl(FILE_ID));

    const out = await resolver(new Map(), sessionDir).resolve([message], requester({ imageIn: false }));

    expect(out[0]!.content).toEqual([
      {
        type: 'text',
        text:
          canonical === undefined ? IMAGE_UNAVAILABLE_TEXT : `<image path="${canonical}"></image>`,
      },
    ]);
  });

  it('refreshes the degrade form when the canonical copy appears', async () => {
    const res = resolver(new Map(), sessionDir);
    const message = videoMessage(buildKimiFileUrl(FILE_ID));
    const req = requester({ videoIn: false });

    const first = await res.resolve([message], req);
    expect(firstPart(first)).toEqual({ type: 'text', text: VIDEO_UNAVAILABLE_TEXT });

    const canonical = await plantCanonical(FILE_ID, '.mp4', VIDEO_BYTES);
    const second = await res.resolve([message], req);
    expect(firstPart(second)).toEqual({ type: 'text', text: `<video path="${canonical}"></video>` });
  });

  it('keeps a legacy persisted tag as text and degrades the reference with a synthesized tag', async () => {
    const canonical = await plantCanonical(FILE_ID, '.mp4', VIDEO_BYTES);
    const message: Message = {
      role: 'user',
      toolCalls: [],
      content: [
        { type: 'text', text: VIDEO_TAG },
        { type: 'video_url', videoUrl: { url: buildKimiFileUrl(FILE_ID) } },
      ],
    };
    const out = await resolver(new Map(), sessionDir).resolve(
      [message],
      requester({ videoIn: false }),
    );
    expect(out[0]!.content).toEqual([
      { type: 'text', text: VIDEO_TAG },
      { type: 'text', text: `<video path="${canonical}"></video>` },
    ]);
  });

  it('keeps a legacy persisted tag as text when the reference degrades to the placeholder', async () => {
    const res = resolver(new Map(), sessionDir);
    const req = requester({ videoIn: false });
    const bare: Message = {
      role: 'user',
      toolCalls: [],
      content: [
        { type: 'video_url', videoUrl: { url: buildKimiFileUrl(FILE_ID) } },
      ],
    };
    const first = await res.resolve([bare], req);
    expect(firstPart(first)).toEqual({ type: 'text', text: VIDEO_UNAVAILABLE_TEXT });

    const withLegacyTag: Message = {
      role: 'user',
      toolCalls: [],
      content: [
        { type: 'text', text: VIDEO_TAG },
        { type: 'video_url', videoUrl: { url: buildKimiFileUrl(FILE_ID) } },
      ],
    };
    const second = await res.resolve([withLegacyTag], req);
    expect(second[0]!.content).toEqual([
      { type: 'text', text: VIDEO_TAG },
      { type: 'text', text: VIDEO_UNAVAILABLE_TEXT },
    ]);
  });

  it('degrades missing video/audio blobs to unavailable placeholder while propagating storage read errors', async () => {
    const missingHash = 'a'.repeat(64);
    const missingRes = resolver(new Map(), sessionDir, stubMediaStore(sessionDir), blobStore());
    const missingVideo = await missingRes.resolve(
      [
        {
          role: 'user',
          toolCalls: [],
          content: [{ type: 'video_url', videoUrl: { url: `blobref:video/mp4;${missingHash}` } }],
        },
      ],
      requester({ videoIn: true }),
    );
    expect(firstPart(missingVideo)).toEqual({ type: 'text', text: VIDEO_UNAVAILABLE_TEXT });

    const failingBlobs: IBlobStore = {
      ...blobStore(),
      get: async () => {
        throw new Error('storage.io_failed: EACCES permission denied');
      },
    };
    const failingRes = resolver(new Map(), sessionDir, stubMediaStore(sessionDir), failingBlobs);
    await expect(
      failingRes.resolve(
        [
          {
            role: 'user',
            toolCalls: [],
            content: [{ type: 'video_url', videoUrl: { url: `blobref:video/mp4;${missingHash}` } }],
          },
        ],
        requester({ videoIn: true }),
      ),
    ).rejects.toThrow(/storage\.io_failed: EACCES/);
    await expect(
      failingRes.resolve(
        [
          {
            role: 'user',
            toolCalls: [],
            content: [{ type: 'audio_url', audioUrl: { url: `blobref:audio/wav;${missingHash}` } }],
          },
        ],
        requester({ audioIn: true }),
      ),
    ).rejects.toThrow(/storage\.io_failed: EACCES/);
  });
});

describe('AgentMediaResolverService scoped registration', () => {
  let host: ReturnType<typeof createScopedTestHost>;

  beforeEach(() => {
    _clearScopedRegistryForTests();
    registerScopedService(
      LifecycleScope.Agent,
      IAgentMediaResolverService,
      AgentMediaResolverService,
      ScopeActivation.OnScopeCreated,
      'media',
    );
  });

  afterEach(async () => {
    await host.dispose();
  });

  function agentScope(files: Map<string, { name: string; bytes: Buffer }>) {
    host = createScopedTestHost([
      stubPair(IFileService, fileService(files)),
      stubPair(IBlobStore, blobStore()),
      stubPair(ITelemetryService, telemetry),
      stubPair(IFlagService, { enabled: () => true } as never),
    ]);
    return host.child(LifecycleScope.Agent, 'main', [
      stubPair(IAgentStateService, new AgentStateService()),
      stubPair(ISessionMediaStore, stubMediaStore()),
    ]);
  }

  it('resolves the media resolver token to a working instance through the scope tree', async () => {
    const agent = agentScope(new Map([[FILE_ID, { name: 'pic.png', bytes: PNG_BYTES }]]));

    const svc = agent.accessor.get(IAgentMediaResolverService);
    const out = await svc.resolve(
      [imageMessage(buildKimiFileUrl(FILE_ID))],
      requester({}),
    );

    expect(firstPart(out)).toEqual({ type: 'image_url', imageUrl: { url: PNG_DATA_URL } });
  });
});

describe('AgentMediaResolverService openai_responses audio contract', () => {
  const FLAC_BYTES = Buffer.concat([Buffer.from('fLaC\u0000\u0000\u0000\u0022', 'latin1'), Buffer.alloc(64, 0x5a)]);
  const AAC_BYTES = Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80]), Buffer.alloc(64, 0x33)]);
  const OPUS_BYTES = Buffer.concat([
    Buffer.from('OggS\u0000\u0002', 'latin1'),
    Buffer.alloc(20, 0x00),
    Buffer.from('OpusHead', 'latin1'),
    Buffer.alloc(36, 0x42),
  ]);
  const CONVERTED_MP3_BYTES = VALID_MP3_BYTES;
  const CONVERTED_M4A_BYTES = makeValidMp4(8);

  function responsesRequester(): ModelRequester {
    return requester({ protocol: 'openai_responses', providerType: 'openai', audioIn: true });
  }

  function inlineAudio(bytes: Buffer, mime: string, durationSeconds?: number): Message {
    return {
      role: 'user',
      toolCalls: [],
      content: [{
        type: 'audio_url',
        audioUrl: {
          url: `data:${mime};base64,${bytes.toString('base64')}`,
          ...(durationSeconds === undefined ? {} : { durationSeconds }),
        },
      }],
    };
  }

  function validMp3Padded(length: number): Buffer {
    return Buffer.concat([VALID_MP3_BYTES, Buffer.alloc(length - VALID_MP3_BYTES.length, 0x61)]);
  }

  function controlledRunner(options: {
    durationText?: string;
    mp3DurationText?: string;
    failMp3?: boolean;
    failAll?: boolean;
    pass1Bytes?: Buffer;
    pass2Bytes?: Buffer;
    writeOutputs?: boolean;
  }): ReturnType<typeof vi.fn<AvCompressRunner>> {
    return vi.fn<AvCompressRunner>(async (cmd, args) => {
      if (cmd.includes('ffprobe')) {
        if (options.failAll === true) throw new Error('spawn ffprobe ENOENT');
        const mp3Duration = args.at(-1)?.endsWith('.mp3') ? options.mp3DurationText : undefined;
        return { stdout: mp3Duration ?? options.durationText ?? '30\n', stderr: '' };
      }
      if (options.failAll === true) throw new Error('spawn ffmpeg ENOENT');
      const codecIndex = args.indexOf('-c:a');
      const codec = codecIndex >= 0 ? args[codecIndex + 1] : undefined;
      if (codec === 'libmp3lame' && options.failMp3 === true) {
        throw new Error('Unknown encoder libmp3lame');
      }
      if (options.writeOutputs === false) return { stdout: '', stderr: '' };
      const outPath = args.at(-1)!;
      const isPass2 = outPath.includes('pass2');
      const payload = isPass2 ? options.pass2Bytes : options.pass1Bytes;
      if (payload === undefined) return { stdout: '', stderr: '' };
      await writeFile(outPath, codec === 'aac' && !isPass2 ? CONVERTED_M4A_BYTES : payload);
      return { stdout: '', stderr: '' };
    });
  }

  it.each([
    ['flac', FLAC_BYTES, 'audio/flac'],
    ['aac', AAC_BYTES, 'audio/aac'],
  ])('remuxes raw %s through ffmpeg into a canonical container', async (_name, bytes, mime) => {
    const runner = controlledRunner({ durationText: '12\n', pass1Bytes: CONVERTED_MP3_BYTES });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());

    const result = firstPart(await service.resolve([inlineAudio(bytes, mime)], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: {
        url: `data:audio/mpeg;base64,${CONVERTED_MP3_BYTES.toString('base64')}`,
        size: CONVERTED_MP3_BYTES.length,
        mimeType: 'audio/mpeg',
        durationSeconds: 12,
      },
    });
    expect(runner.mock.calls.some(([cmd, args]) => !cmd.includes('ffprobe') && args.includes('libmp3lame'))).toBe(true);
  });

  it('rejects non-OggS bare opus bytes as corrupt instead of forging a container', async () => {
    const runner = controlledRunner({ durationText: '12\n', pass1Bytes: CONVERTED_MP3_BYTES });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());
    const bareOpus = Buffer.alloc(80, 0x42);

    const result = firstPart(await service.resolve([inlineAudio(bareOpus, 'audio/opus')], responsesRequester()));

    expect(result).toEqual({
      type: 'text',
      text: '[audio omitted: the file or media data is empty, corrupted, or incomplete]',
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe'))).toHaveLength(0);
  });

  it('passes Ogg-encapsulated opus through untouched as canonical audio/ogg', async () => {
    const runner = controlledRunner({ durationText: '5\n' });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());
    const message = inlineAudio(OPUS_BYTES, 'audio/ogg');

    const result = firstPart(await service.resolve([message], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: {
        url: `data:audio/ogg;base64,${OPUS_BYTES.toString('base64')}`,
        size: OPUS_BYTES.length,
        mimeType: 'audio/ogg',
        durationSeconds: 5,
      },
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe'))).toHaveLength(0);
  });

  it('passes opus-declared Ogg bytes through as audio/ogg without invoking ffmpeg', async () => {
    const runner = controlledRunner({ durationText: '5\n' });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());
    const message = inlineAudio(OPUS_BYTES, 'audio/opus');

    const result = firstPart(await service.resolve([message], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: {
        url: `data:audio/ogg;base64,${OPUS_BYTES.toString('base64')}`,
        size: OPUS_BYTES.length,
        mimeType: 'audio/ogg',
        durationSeconds: 5,
      },
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe'))).toHaveLength(0);
  });

  it('falls back to the aac audio/mp4 output when libmp3lame is unavailable', async () => {
    const runner = controlledRunner({ durationText: '12\n', failMp3: true, pass1Bytes: CONVERTED_MP3_BYTES });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());

    const result = firstPart(await service.resolve([inlineAudio(FLAC_BYTES, 'audio/flac')], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: {
        url: `data:audio/mp4;base64,${CONVERTED_M4A_BYTES.toString('base64')}`,
        size: CONVERTED_M4A_BYTES.length,
        mimeType: 'audio/mp4',
        durationSeconds: 12,
      },
    });
  });

  it('rejects with the unconvertible placeholder when ffmpeg is missing', async () => {
    const runner = controlledRunner({ failAll: true });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());

    const result = firstPart(await service.resolve([inlineAudio(FLAC_BYTES, 'audio/flac')], responsesRequester()));

    expect(result).toEqual({
      type: 'text',
      text: '[audio omitted: the audio format cannot be converted to a container the model accepts]',
    });
  });

  it('passes canonical containers through untouched without invoking ffmpeg', async () => {
    const runner = controlledRunner({ durationText: '5\n' });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());
    const message = inlineAudio(VALID_WAV_BYTES, 'audio/wav');

    const result = firstPart(await service.resolve([message], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: { url: `data:audio/wav;base64,${VALID_WAV_BYTES.toString('base64')}` },
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe'))).toHaveLength(0);
  });

  it('rejects audio over the 1200 second duration limit', async () => {
    const runner = controlledRunner({ durationText: '1250\n' });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());

    const result = firstPart(await service.resolve([inlineAudio(VALID_WAV_BYTES, 'audio/wav')], responsesRequester()));

    expect(result).toEqual({
      type: 'text',
      text: '[audio omitted: the audio exceeds the provider duration limit]',
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe'))).toHaveLength(0);
  });

  it('allows valid small audio when ffprobe is unavailable or returns N/A and caches the memoized pass', async () => {
    for (const options of [{ failAll: true }, { durationText: 'N/A\n' }] as const) {
      const service = resolver(new Map());
      const runner = controlledRunner(options);
      setConfiguredAvCompressRunner(runner);
      const message = inlineAudio(VALID_MP3_BYTES, 'audio/mpeg');
      expect(firstPart(await service.resolve([message], responsesRequester()))).toEqual(message.content[0]);
      expect(firstPart(await service.resolve([message], responsesRequester()))).toEqual(message.content[0]);
      expect(runner).toHaveBeenCalledTimes(1);
    }
  });

  it('allows exactly 1200 seconds with a measured duration or a hint', async () => {
    const service = resolver(new Map());
    const runner = controlledRunner({ durationText: '1200\n' });
    setConfiguredAvCompressRunner(runner);
    for (const hint of [undefined, 1200]) {
      const message = inlineAudio(VALID_MP3_BYTES, 'audio/mpeg', hint);
      expect(firstPart(await service.resolve([message], responsesRequester()))).toEqual(message.content[0]);
    }
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('rejects a transcoded MP3 whose measured duration exceeds 1200 seconds', async () => {
    setConfiguredAvCompressRunner(controlledRunner({ durationText: 'N/A', mp3DurationText: '1200.01', pass1Bytes: CONVERTED_MP3_BYTES }));
    const result = firstPart(await resolver(new Map()).resolve([inlineAudio(FLAC_BYTES, 'audio/flac')], responsesRequester()));
    expect(result).toMatchObject({ type: 'text', text: expect.stringContaining('exceeds the provider duration limit') });
  });

  it('honors the declared duration hint without probing', async () => {
    const runner = controlledRunner({ durationText: '12\n' });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());

    const result = firstPart(await service.resolve([inlineAudio(VALID_WAV_BYTES, 'audio/wav', 1300)], responsesRequester()));

    expect(result).toEqual({
      type: 'text',
      text: '[audio omitted: the audio exceeds the provider duration limit]',
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it('rejects conversion output that still exceeds the 50 MiB byte limit', async () => {
    const oversized = validMp3Padded(60 * 1024 * 1024);
    const runner = controlledRunner({ durationText: '30\n', pass1Bytes: oversized });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());

    const result = firstPart(await service.resolve([inlineAudio(FLAC_BYTES, 'audio/flac')], responsesRequester()));

    expect(result).toEqual({
      type: 'text',
      text: '[audio omitted: the audio exceeds the provider size limit]',
    });
  });

  it('emits complete pass2 output without -fs when the source duration is unknown', async () => {
    const runner = controlledRunner({
      durationText: 'N/A\n',
      mp3DurationText: '27\n',
      pass1Bytes: validMp3Padded(300 * 1024),
      pass2Bytes: validMp3Padded(256 * 1024),
    });
    setConfiguredAvInlineByteBudget(100 * 1024);
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());

    const result = firstPart(await service.resolve([inlineAudio(FLAC_BYTES, 'audio/flac')], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: {
        url: `data:audio/mpeg;base64,${validMp3Padded(256 * 1024).toString('base64')}`,
        size: 256 * 1024,
        mimeType: 'audio/mpeg',
        durationSeconds: 27,
      },
    });
    expect(runner.mock.calls.some(([, args]) => args.includes('-fs'))).toBe(false);
    const ffmpegCalls = runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe'));
    expect(ffmpegCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects already-truncated input even when the output would convert cleanly', async () => {
    const runner = controlledRunner({ durationText: '12\n', pass1Bytes: CONVERTED_MP3_BYTES });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());
    const truncatedInput = inlineAudio(FLAC_BYTES, 'audio/flac', 12);
    const part = truncatedInput.content[0]!;
    if (part.type !== 'audio_url') throw new Error('fixture must be audio_url');
    part.audioUrl.truncated = true;

    const result = firstPart(await service.resolve([truncatedInput], responsesRequester()));

    expect(result).toEqual({
      type: 'text',
      text: '[audio omitted: the compressed audio duration is unverifiable]',
    });
  });

  it('rejects truncated input that already fits a canonical container without conversion', async () => {
    const runner = controlledRunner({ durationText: '12\n', pass1Bytes: CONVERTED_MP3_BYTES });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());
    const truncatedInput = inlineAudio(VALID_MP3_BYTES, 'audio/mpeg', 12);
    const part = truncatedInput.content[0]!;
    if (part.type !== 'audio_url') throw new Error('fixture must be audio_url');
    part.audioUrl.truncated = true;

    const result = firstPart(await service.resolve([truncatedInput], responsesRequester()));

    expect(result).toEqual({
      type: 'text',
      text: '[audio omitted: the compressed audio duration is unverifiable]',
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe'))).toHaveLength(0);
  });

  it('emits complete kimi-file pass2 output without -fs when the duration is unknown', async () => {
    const bigFlac = Buffer.concat([FLAC_BYTES, Buffer.alloc(400 * 1024, 0x66)]);
    const runner = controlledRunner({
      durationText: 'N/A\n',
      mp3DurationText: '27\n',
      pass1Bytes: validMp3Padded(300 * 1024),
      pass2Bytes: validMp3Padded(256 * 1024),
    });
    setConfiguredAvInlineByteBudget(100 * 1024);
    setConfiguredAvCompressRunner(runner);
    const media = {
      ...stubMediaStore(),
      open: vi.fn(async (_id: string, variant?: 'wav') => variant === undefined ? {
        name: 'voice.flac', mediaType: 'audio/flac', size: bigFlac.length,
        stream: async function* () { yield bigFlac; },
      } : undefined),
    };
    const service = resolver(new Map(), undefined, media);
    const message: Message = {
      role: 'user',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: buildKimiFileUrl(FILE_ID), name: 'voice.flac' } }],
    };

    const result = firstPart(await service.resolve([message], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: {
        url: `data:audio/mpeg;base64,${validMp3Padded(256 * 1024).toString('base64')}`,
        name: 'voice.flac',
        mimeType: 'audio/mpeg',
        size: 256 * 1024,
        durationSeconds: 27,
      },
    });
    expect(runner.mock.calls.some(([, args]) => args.includes('-fs'))).toBe(false);
  });

  it('replaces truncated audio with a placeholder on every protocol, not only openai_responses', async () => {
    const service = resolver(new Map());
    const truncatedInput = inlineAudio(VALID_MP3_BYTES, 'audio/mpeg', 12);
    const part = truncatedInput.content[0]!;
    if (part.type !== 'audio_url') throw new Error('fixture must be audio_url');
    part.audioUrl.truncated = true;

    for (const req of [responsesRequester(), requester({ protocol: 'openai', providerType: 'kimi', audioIn: true }), requester({ protocol: 'anthropic', providerType: 'anthropic', audioIn: true }), requester({ protocol: 'google-genai', audioIn: true })]) {
      const result = firstPart(await service.resolve([truncatedInput], req));
      expect(result).toEqual({
        type: 'text',
        text: '[audio omitted: the compressed audio duration is unverifiable]',
      });
    }
  });

  it('ignores legacy v3 compression cache entries and rewrites them as v4', async () => {
    const bigFlac = Buffer.concat([FLAC_BYTES, Buffer.alloc(400 * 1024, 0x66)]);
    const bytes = bigFlac;
    const mime = 'audio/flac';
    const budget = 100 * 1024;
    const digest = createHash('sha256').update(bytes).digest('hex');
    const cacheKey = `audio\0${mime}\0${digest}\0${String(budget)}`;
    const hashedKey = createHash('sha256').update(cacheKey).digest('hex');
    const legacyPayload = Buffer.concat([
      Buffer.from('v3\naudio/mpeg\n12\n1\n', 'utf8'),
      validMp3Padded(256 * 1024),
    ]);
    const blobs = blobStore();
    await blobs.put('av-compress-cache', hashedKey, legacyPayload);

    const runner = controlledRunner({
      durationText: '12\n',
      pass1Bytes: validMp3Padded(256 * 1024),
    });
    setConfiguredAvInlineByteBudget(budget);
    setConfiguredAvCompressRunner(runner);
    const media = {
      ...stubMediaStore(),
      open: vi.fn(async (_id: string, variant?: 'wav') => variant === undefined ? {
        name: 'voice.flac', mediaType: mime, size: bytes.length,
        stream: async function* () { yield bytes; },
      } : undefined),
    };
    const service = resolver(new Map(), undefined, media, blobs);
    const message: Message = {
      role: 'user',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: buildKimiFileUrl(FILE_ID), name: 'voice.flac' } }],
    };

    const result = firstPart(await service.resolve([message], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: {
        url: `data:audio/mpeg;base64,${validMp3Padded(256 * 1024).toString('base64')}`,
        name: 'voice.flac',
        mimeType: 'audio/mpeg',
        size: 256 * 1024,
        durationSeconds: 12,
      },
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe')).length).toBeGreaterThanOrEqual(1);
    const rewritten = await blobs.get('av-compress-cache', hashedKey);
    expect(rewritten).toBeDefined();
    expect(Buffer.from(rewritten!.subarray(0, 3)).toString('latin1')).toBe('v4\n');
  });

  it('reuses the memoized responses outcome without re-probing identical bytes', async () => {
    const runner = controlledRunner({ durationText: '5\n' });
    setConfiguredAvCompressRunner(runner);
    const service = resolver(new Map());

    const firstResult = firstPart(await service.resolve([inlineAudio(VALID_WAV_BYTES, 'audio/wav')], responsesRequester()));
    const secondResult = firstPart(await service.resolve([inlineAudio(VALID_WAV_BYTES, 'audio/wav')], responsesRequester()));

    expect(secondResult).toEqual(firstResult);
    expect(runner.mock.calls.filter(([cmd]) => cmd.includes('ffprobe'))).toHaveLength(1);
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe'))).toHaveLength(0);
  });

  it('compresses uncompressed WAV files over 1 MiB even when below the 12 MiB generic AV budget', async () => {
    const bigWav = Buffer.concat([VALID_WAV_BYTES, Buffer.alloc(2 * 1024 * 1024, 0x00)]);
    const runner = controlledRunner({
      durationText: '60\n',
      pass1Bytes: validMp3Padded(120 * 1024),
    });
    setConfiguredAvCompressRunner(runner);
    const media = {
      ...stubMediaStore(),
      open: vi.fn(async (_id: string, variant?: 'wav') => variant === undefined ? {
        name: 'recording.wav', mediaType: 'audio/wav', size: bigWav.length,
        stream: async function* () { yield bigWav; },
      } : undefined),
    };
    const service = resolver(new Map(), undefined, media);
    const message: Message = {
      role: 'user',
      toolCalls: [],
      content: [{ type: 'audio_url', audioUrl: { url: buildKimiFileUrl(FILE_ID), name: 'recording.wav' } }],
    };

    const result = firstPart(await service.resolve([message], responsesRequester()));

    expect(result).toEqual({
      type: 'audio_url',
      audioUrl: {
        url: `data:audio/mpeg;base64,${validMp3Padded(120 * 1024).toString('base64')}`,
        name: 'recording.wav',
        mimeType: 'audio/mpeg',
        size: 120 * 1024,
        durationSeconds: 60,
      },
    });
    expect(runner.mock.calls.filter(([cmd]) => !cmd.includes('ffprobe')).length).toBeGreaterThanOrEqual(1);
  });
});
