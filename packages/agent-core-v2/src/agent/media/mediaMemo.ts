import { LRUCache } from 'lru-cache';

import { parseNonNegativeIntEnv } from '#/_base/utils/env';
import { defaultAgentBlobCacheMaxBytes } from '#/agent/blob/agentBlobService';
import type { IBlobStore } from '#/persistence/interface/blobStore';

interface MemoKey {
  readonly urls: readonly string[];
  readonly forget: () => void;
}

class MediaMemoBudget {
  readonly cache?: LRUCache<MemoKey, true>;
  generation = 0;

  constructor() {
    const maxSize = parseNonNegativeIntEnv(process.env['KIKI_MEDIA_MEMO_BYTES']) ?? defaultAgentBlobCacheMaxBytes();
    if (maxSize > 0) {
      this.cache = new LRUCache({ maxSize, dispose: (_, key) => key.forget() });
    }
  }

  trim(): void {
    this.generation++;
    this.cache?.clear();
  }
}

const budgets = new WeakMap<IBlobStore, MediaMemoBudget>();

export function trimMediaMemo(blobs: IBlobStore): number {
  const budget = budgets.get(blobs);
  const bytes = budget?.cache?.calculatedSize ?? 0;
  budget?.trim();
  return bytes;
}

export class MediaMemo {
  private readonly budget: MediaMemoBudget;
  private readonly keys = new Map<string, MemoKey>();
  private disposed = false;

  constructor(blobs: IBlobStore) {
    const budget = budgets.get(blobs) ?? new MediaMemoBudget();
    budgets.set(blobs, budget);
    this.budget = budget;
  }

  get generation(): number {
    return this.budget.generation;
  }

  touch(id: string): void {
    const key = this.keys.get(id);
    if (key !== undefined) this.budget.cache?.get(key);
  }

  retain(id: string, size: number, urls: readonly string[], generation: number, forget: () => void): boolean {
    const { cache } = this.budget;
    if (this.disposed || !cache || generation !== this.generation || size > cache.maxSize) return false;
    this.delete(id);
    const key = { urls, forget: () => { this.keys.delete(id); forget(); } };
    this.keys.set(id, key);
    cache.set(key, true, { size: Math.max(1, size) });
    return true;
  }

  delete(id: string): void {
    const key = this.keys.get(id);
    if (key !== undefined) this.budget.cache?.delete(key);
  }

  invalidate(url: string): void {
    for (const [id, key] of this.keys) if (key.urls.includes(url)) this.delete(id);
  }

  dispose(): void {
    this.disposed = true;
    for (const id of this.keys.keys()) this.delete(id);
  }
}
