import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ContentPart } from '#/kosong/contract/message';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { type ServiceIdentifier } from '#/_base/di/instantiation';
import { LifecycleScope } from '#/app/scopes';
import { createScopedTestHost, stubPair } from '#/_base/di/test';
import {
  BLOBREF_PROTOCOL,
  DEFAULT_AGENT_BLOB_CACHE_BYTES,
  IAgentBlobCache,
  IAgentBlobService,
  MAX_SINGLE_CACHEABLE_BLOB_BYTES,
  MISSING_MEDIA_PLACEHOLDER,
  SHARED_CAGE_AGENT_BLOB_CACHE_BYTES,
  defaultAgentBlobCacheMaxBytes,
} from '#/agent/blob/agentBlobService';
import { AgentBlobCacheService, AgentBlobServiceImpl } from '#/agent/blob/agentBlobServiceImpl';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { BlobStoreService } from '#/persistence/backends/node-fs/blobStoreService';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { IBlobStore } from '#/persistence/interface/blobStore';
import {
  IFileSystemStorageService,
  StorageError,
  StorageErrors,
} from '#/persistence/interface/storage';

const LARGE = 'A'.repeat(5000);
const SMALL = 'AQID';

function dataUri(mimeType: string, payload: string): string {
  return `data:${mimeType};base64,${payload}`;
}

function imagePart(url: string): ContentPart {
  return { type: 'image_url', imageUrl: { url } };
}

function videoPart(url: string): ContentPart {
  return { type: 'video_url', videoUrl: { url } };
}

function imageUrl(part: ContentPart): string {
  return (part as { imageUrl: { url: string } }).imageUrl.url;
}

function videoUrl(part: ContentPart): string {
  return (part as { videoUrl: { url: string } }).videoUrl.url;
}

describe('agent blob service (offload/load of inline media)', () => {
  let host: ReturnType<typeof createScopedTestHost>;
  let blobs: IBlobStore;

  beforeEach(() => {
    host = createScopedTestHost([
      stubPair(IFileSystemStorageService, new InMemoryStorageService()),
      [IBlobStore as ServiceIdentifier<unknown>, new SyncDescriptor(BlobStoreService, [])],
    ]);
    blobs = host.app.accessor.get(IBlobStore);
  });

  afterEach(async () => {
    await host.dispose();
  });

  function createService(agentId: string, agentScope: string): IAgentBlobService {
    const agent = host.child(LifecycleScope.Agent, agentId, [
      stubPair(IAgentScopeContext, makeAgentScopeContext({ agentId, agentScope })),
      [IAgentBlobService as ServiceIdentifier<unknown>, new SyncDescriptor(AgentBlobServiceImpl)],
    ]);
    return agent.accessor.get(IAgentBlobService);
  }

  function service(): IAgentBlobService {
    return createService('agent', '');
  }

  it('offload leaves a sub-threshold data URI unchanged and returns the same array', async () => {
    const svc = service();
    const uri = dataUri('image/png', SMALL);
    const parts: ContentPart[] = [imagePart(uri)];

    const out = await svc.offloadParts(parts);

    expect(out).toBe(parts);
    expect(imageUrl(out[0]!)).toBe(uri);
  });

  it('offload rewrites a large data URI to a blobref persisted under the agent scope', async () => {
    const svc = service();
    const uri = dataUri('image/png', LARGE);

    const out = await svc.offloadParts([imagePart(uri)]);

    const ref = imageUrl(out[0]!);
    expect(svc.isBlobRef(ref)).toBe(true);
    expect(ref.startsWith(`${BLOBREF_PROTOCOL}image/png;`)).toBe(true);

    const keys = await blobs.list('blobs');
    expect(keys).toHaveLength(1);
    expect(Buffer.from((await blobs.get('blobs', keys[0]!))!).toString('base64')).toBe(LARGE);
  });

  it('offload then load restores the original data URI', async () => {
    const svc = service();
    const uri = dataUri('image/jpeg', LARGE);

    const out = await svc.offloadParts([imagePart(uri)]);
    const back = await svc.loadParts(out);

    expect(imageUrl(back[0]!)).toBe(uri);
  });

  it('offload does not mutate the input array or its media objects', async () => {
    const svc = service();
    const uri = dataUri('image/png', LARGE);
    const inner = { url: uri };
    const part = { type: 'image_url', imageUrl: inner } as ContentPart;
    const parts = [part];

    const out = await svc.offloadParts(parts);

    expect(out).not.toBe(parts);
    expect(out[0]).not.toBe(part);
    expect((out[0]! as { imageUrl: { url: string } }).imageUrl).not.toBe(inner);
    expect(inner.url).toBe(uri);
  });

  it('offload rewrites every media container in the part list', async () => {
    const svc = service();
    const uri = dataUri('image/png', LARGE);

    const out = await svc.offloadParts([imagePart(uri), videoPart(uri)]);

    expect(svc.isBlobRef(imageUrl(out[0]!))).toBe(true);
    expect(svc.isBlobRef(videoUrl(out[1]!))).toBe(true);

    const back = await svc.loadParts(out);
    expect(imageUrl(back[0]!)).toBe(uri);
    expect(videoUrl(back[1]!)).toBe(uri);
  });

  it('offload returns the input unchanged when no part carries media', async () => {
    const svc = service();
    const parts: ContentPart[] = [{ type: 'text', text: 'just text' }];

    expect(await svc.offloadParts(parts)).toBe(parts);
  });

  it('offload leaves an existing blobref untouched', async () => {
    const svc = service();
    const parts: ContentPart[] = [imagePart('blobref:image/png;deadbeef')];

    expect(await svc.offloadParts(parts)).toBe(parts);
  });

  it('offload maps identical payloads to the same blobref and stores them once', async () => {
    const svc = service();
    const uri = dataUri('image/png', LARGE);

    const first = await svc.offloadParts([imagePart(uri)]);
    const second = await svc.offloadParts([imagePart(uri)]);

    expect(imageUrl(first[0]!)).toBe(imageUrl(second[0]!));
    expect(await blobs.list('blobs')).toHaveLength(1);
  });

  it('offload isolates blobs per agent scope so agents do not collide', async () => {
    const a1 = createService('a1', 'sessions/s1/agents/a1');
    const a2 = createService('a2', 'sessions/s1/agents/a2');
    const uri = dataUri('image/png', LARGE);

    const out1 = await a1.offloadParts([imagePart(uri)]);
    const out2 = await a2.offloadParts([imagePart(uri)]);

    expect(await blobs.list('sessions/s1/agents/a1/blobs')).toHaveLength(1);
    expect(await blobs.list('sessions/s1/agents/a2/blobs')).toHaveLength(1);
    expect(imageUrl((await a1.loadParts(out1))[0]!)).toBe(uri);
    expect(imageUrl((await a2.loadParts(out2))[0]!)).toBe(uri);
  });

  it('load leaves non-blobref URLs unchanged and returns the same array', async () => {
    const svc = service();
    const parts: ContentPart[] = [
      imagePart('https://example.com/a.png'),
      imagePart(dataUri('image/png', SMALL)),
    ];

    expect(await svc.loadParts(parts)).toBe(parts);
  });

  it('load substitutes the missing-media placeholder when the blob is absent', async () => {
    const svc = service();

    const out = await svc.loadParts([imagePart('blobref:image/png;deadbeef')]);

    expect(imageUrl(out[0]!)).toBe(MISSING_MEDIA_PLACEHOLDER);
  });

  it('isBlobRef recognizes only the blobref protocol', () => {
    const svc = service();

    expect(svc.isBlobRef('blobref:image/png;abc')).toBe(true);
    expect(svc.isBlobRef('data:image/png;base64,AQID')).toBe(false);
    expect(svc.isBlobRef('https://example.com/a.png')).toBe(false);
  });

  it('keeps the inline media part intact on storage.disk_full and offloads once space recovers', async () => {
    const svc = service();
    const uri = dataUri('image/png', LARGE);
    const part = imagePart(uri);
    const origPut = blobs.put.bind(blobs);
    let failWithDiskFull = true;
    blobs.put = async (scope, key, data) => {
      if (failWithDiskFull) {
        throw new StorageError(StorageErrors.codes.STORAGE_DISK_FULL, 'no space left on device');
      }
      await origPut(scope, key, data);
    };

    try {
      const duringEnospc = await svc.offloadParts([part]);
      expect(duringEnospc[0]).toBe(part);
      expect(imageUrl(duringEnospc[0]!)).toBe(uri);
      expect(await blobs.list('blobs')).toHaveLength(0);

      failWithDiskFull = false;
      const recovered = await svc.offloadParts([part]);
      expect(svc.isBlobRef(imageUrl(recovered[0]!))).toBe(true);
      expect(await blobs.list('blobs')).toHaveLength(1);
    } finally {
      blobs.put = origPut;
    }
  });

  it('still propagates non-disk-full storage errors during blob offload', async () => {
    const svc = service();
    const uri = dataUri('image/png', LARGE);
    const origPut = blobs.put.bind(blobs);
    blobs.put = async () => {
      throw new StorageError(StorageErrors.codes.STORAGE_PERMISSION_DENIED, 'permission denied');
    };

    try {
      await expect(svc.offloadParts([imagePart(uri)])).rejects.toThrow(/permission denied/);
    } finally {
      blobs.put = origPut;
    }
  });

  it('bounds default cache budget by pointer-cage mode and enforces a 2 MiB single-blob cap', () => {
    expect(defaultAgentBlobCacheMaxBytes(true)).toBe(64 * 1024 * 1024);
    expect(defaultAgentBlobCacheMaxBytes(true)).toBe(SHARED_CAGE_AGENT_BLOB_CACHE_BYTES);
    expect(defaultAgentBlobCacheMaxBytes(false)).toBe(128 * 1024 * 1024);
    expect(defaultAgentBlobCacheMaxBytes(false)).toBe(DEFAULT_AGENT_BLOB_CACHE_BYTES);
    expect(MAX_SINGLE_CACHEABLE_BLOB_BYTES).toBe(2 * 1024 * 1024);
  });

  it('shares a single process-wide LRU budget across 15 live agents, isolates keys per agent, skips >2 MiB blobs, and clears on dispose', async () => {
    const sharedBudget = 4 * 1024 * 1024;
    const sharedCache = new AgentBlobCacheService(sharedBudget);
    const multiHost = createScopedTestHost([
      stubPair(IFileSystemStorageService, new InMemoryStorageService()),
      [IBlobStore as ServiceIdentifier<unknown>, new SyncDescriptor(BlobStoreService, [])],
      stubPair(IAgentBlobCache, sharedCache),
    ]);
    try {
      const store = multiHost.app.accessor.get(IBlobStore);
      const agents = Array.from({ length: 15 }, (_, index) => {
        const agentId = `agent-${index}`;
        const scope = multiHost.child(LifecycleScope.Agent, agentId, [
          stubPair(IAgentScopeContext, makeAgentScopeContext({ agentId, agentScope: `sessions/s${index}/agents/${agentId}` })),
          [IAgentBlobService as ServiceIdentifier<unknown>, new SyncDescriptor(AgentBlobServiceImpl)],
        ]);
        return { agentId, scope, service: scope.accessor.get(IAgentBlobService) };
      });

      const agent = agents[0]!.service;
      const pending = agent.offloadBytes!('image/png', Buffer.alloc(64, 3));
      sharedCache.clear();
      const durable = await pending;
      expect(sharedCache.sizeBytes).toBe(0);
      const loading = agent.loadParts([imagePart(durable)]);
      sharedCache.clear();
      expect(await loading).toEqual([imagePart(dataUri('image/png', Buffer.alloc(64, 3).toString('base64')))]);
      expect(sharedCache.sizeBytes).toBe(0);

      const chunkBytes = 512 * 1024;
      const refs: string[][] = [];
      for (let agentIndex = 0; agentIndex < agents.length; agentIndex += 1) {
        const agent = agents[agentIndex]!;
        const agentRefs: string[] = [];
        for (let blobIndex = 0; blobIndex < 2; blobIndex += 1) {
          const payload = Buffer.alloc(chunkBytes, (agentIndex * 7 + blobIndex + 1) & 0xff);
          const ref = await agent.service.offloadBytes!('image/png', payload);
          agentRefs.push(ref);
          expect(sharedCache.sizeBytes).toBeLessThanOrEqual(sharedBudget);
        }
        refs.push(agentRefs);
      }

      expect(sharedCache.sizeBytes).toBeGreaterThan(0);
      expect(sharedCache.sizeBytes).toBeLessThanOrEqual(sharedBudget);

      for (let agentIndex = 0; agentIndex < agents.length; agentIndex += 1) {
        const agent = agents[agentIndex]!;
        for (let blobIndex = 0; blobIndex < 2; blobIndex += 1) {
          const loaded = await agent.service.loadParts([imagePart(refs[agentIndex]![blobIndex]!)]);
          const expected = dataUri('image/png', Buffer.alloc(chunkBytes, (agentIndex * 7 + blobIndex + 1) & 0xff).toString('base64'));
          expect(imageUrl(loaded[0]!)).toBe(expected);
          expect(sharedCache.sizeBytes).toBeLessThanOrEqual(sharedBudget);
        }
      }

      const sizeBeforeOversized = sharedCache.sizeBytes;
      const oversized = Buffer.alloc(MAX_SINGLE_CACHEABLE_BLOB_BYTES + 1, 0xab);
      const oversizedRef = await agents[0]!.service.offloadBytes!('image/png', oversized);
      expect(sharedCache.sizeBytes).toBe(sizeBeforeOversized);
      const loadedOversized = await agents[0]!.service.loadParts([imagePart(oversizedRef)]);
      expect(imageUrl(loadedOversized[0]!)).toBe(dataUri('image/png', oversized.toString('base64')));
      expect(sharedCache.sizeBytes).toBe(sizeBeforeOversized);

      const samePayload = Buffer.alloc(16 * 1024, 0x55);
      const refA = await agents[0]!.service.offloadBytes!('image/png', samePayload);
      const refB = await agents[1]!.service.offloadBytes!('image/png', samePayload);
      expect(refA).toBe(refB);
      const hash = refA.slice('blobref:image/png;'.length);
      await store.delete('sessions/s0/agents/agent-0/blobs', hash);
      expect(imageUrl((await agents[0]!.service.loadParts([imagePart(refA)]))[0]!)).toBe(MISSING_MEDIA_PLACEHOLDER);
      expect(imageUrl((await agents[1]!.service.loadParts([imagePart(refB)]))[0]!)).toBe(dataUri('image/png', samePayload.toString('base64')));

      const beforeDisposeBytes = sharedCache.sizeBytes;
      expect(beforeDisposeBytes).toBeGreaterThan(0);
      for (const agent of agents) {
        await agent.scope.dispose();
      }
      expect(sharedCache.sizeBytes).toBe(0);
    } finally {
      await multiHost.dispose();
    }
  });
});
