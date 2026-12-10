import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { ICpuWorkerService } from '#/app/cpuWorker/cpuWorkerService';
import type { WorkspacePathSnapshot } from './workspacePathIndex';
import type { WorkspacePathEntry } from './workspacePathInventory';

const TRIGRAM_MIN_FILES = 1500;
const TRIGRAM_REBUILD_BATCH_SIZE = 64;
const TRIGRAM_PATCH_BATCH_SIZE = 256;
const TRIGRAM_MAX_BATCH_BYTES = 16 << 20;
const TRIGRAM_MAX_FILE_BYTES = 1 << 20;
const TRIGRAM_FLUSH_WINDOW_MS = 2_000;
const TRIGRAM_MAX_FILES = 20_000;
const TRIGRAM_MAX_CORPUS_BYTES = 64 << 20;

export function requiredGrepLiteral(pattern: string, literal: boolean): string | undefined {
  if (/[\n\r\0]/u.test(pattern)) return undefined;
  if (literal) return Array.from(pattern).length >= 3 ? pattern : undefined;
  for (let index = 0; index < pattern.length; index++) {
    if (pattern[index] === '\\') index++;
    else if (pattern[index] === '|') return undefined;
  }
  const prefix: string[] = [];
  const chars = Array.from(pattern);
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index]!;
    if (char === '\\') {
      const next = chars[index + 1];
      if (next === undefined || !/[\\[\]().*+?{}|^$]/u.test(next)) break;
      prefix.push(next);
      index++;
    } else if (/[[\]().*+?{}^$]/u.test(char)) {
      if (/[*+?{]/u.test(char)) prefix.pop();
      break;
    } else prefix.push(char);
  }
  return prefix.length >= 3 ? prefix.join('') : undefined;
}

export class WorkspaceTrigramIndex {
  readonly dirtyPaths = new Set<string>();
  private readonly path: string;
  private readonly owner = `${process.pid}:${randomUUID()}`;
  private readonly controller = new AbortController();
  private epoch?: string;
  private revision = -1;
  private generation = 0;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private maintenance?: Promise<void>;
  private nextMaintenanceAt = 0;
  private latest?: WorkspacePathSnapshot;
  private rebuildRequested = false;
  private readonly updates = new Map<string, WorkspacePathEntry | undefined>();
  private readonly eligibleCache = new WeakMap<WorkspacePathSnapshot, ReadonlySet<string>>();
  private readonly budget = new WeakMap<WorkspacePathSnapshot, number>();
  error?: unknown;

  constructor(private readonly root: string, cacheDir: string, private readonly cpu: ICpuWorkerService) {
    const key = createHash('sha256').update(root).digest('hex');
    this.path = join(cacheDir, 'workspace-trigram-v1', `${key}.sqlite`);
  }

  maintain(): void {
    if (this.maintenance || Date.now() < this.nextMaintenanceAt) return;
    this.nextMaintenanceAt = Date.now() + 10 * 60_000;
    this.maintenance = this.cpu.request<void>({ type: 'workspace.trigram.maintain', path: this.path },
      { signal: this.controller.signal, priority: 'low' }).catch(error => {
        if (!this.controller.signal.aborted) this.error = error;
      }).finally(() => { this.maintenance = undefined; });
  }

  dirty(path: string): void {
    this.dirtyPaths.add(path.replaceAll('\\', '/'));
  }

  invalidate(): void {
    this.revision = -1;
  }

  reset(): void {
    this.clearFlushTimer();
    this.generation += 1;
    this.revision = -1;
    this.epoch = undefined;
    this.latest = undefined;
    this.rebuildRequested = false;
    this.updates.clear();
    this.dirtyPaths.clear();
  }

  reconcile(
    snapshot: WorkspacePathSnapshot,
    patches: readonly (readonly [string, WorkspacePathEntry | undefined])[],
  ): void {
    if (!this.admit(snapshot)) return;
    if (this.latest === undefined || (this.epoch === undefined && this.pending === undefined)) {
      this.rebuild(snapshot);
      return;
    }
    this.latest = snapshot;
    if (this.epoch !== undefined) this.revision = snapshot.revision;
    if (patches.length === 0) {
      for (const path of this.dirtyPaths) if (!this.updates.has(path)) this.dirtyPaths.delete(path);
      this.scheduleFlushUpdates();
      return;
    }
    this.patchBatch(snapshot, patches);
  }

  patch(snapshot: WorkspacePathSnapshot, path: string, entry: WorkspacePathEntry | undefined): void {
    this.patchBatch(snapshot, [[path, entry]]);
  }

  patchBatch(
    snapshot: WorkspacePathSnapshot,
    patches: readonly (readonly [string, WorkspacePathEntry | undefined])[],
  ): void {
    if (!this.admit(snapshot)) return;
    if (this.latest === undefined) {
      this.rebuild(snapshot);
      return;
    }
    if (this.epoch === undefined && this.pending === undefined) {
      this.dirtyPaths.clear();
      this.updates.clear();
      return;
    }
    this.latest = snapshot;
    for (const [path, entry] of patches) {
      this.dirtyPaths.add(path);
      this.updates.set(path, entry?.kind === 'file' && !entry.sensitive ? entry : undefined);
    }
    if (this.epoch !== undefined && this.revision !== -1) this.revision = snapshot.revision;
    this.scheduleFlushUpdates();
  }

  private admit(snapshot: WorkspacePathSnapshot): boolean {
    this.maintain();
    if (!this.budget.has(snapshot)) {
      let files = 0;
      let bytes = 0;
      for (const entry of snapshot.entries) {
        if (entry.kind !== 'file' || entry.sensitive) continue;
        files++;
        if (entry.size <= TRIGRAM_MAX_FILE_BYTES) bytes += entry.size;
        if (files > TRIGRAM_MAX_FILES || bytes > TRIGRAM_MAX_CORPUS_BYTES) {
          files = 0;
          break;
        }
      }
      this.budget.set(snapshot, files);
    }
    if (this.budget.get(snapshot)! >= TRIGRAM_MIN_FILES) return true;
    this.reset();
    return false;
  }

  private clearFlushTimer(): void {
    if (this.flushTimer === undefined) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  private scheduleFlushUpdates(): void {
    if (this.pending !== undefined || this.flushTimer !== undefined || this.epoch === undefined || this.revision === -1 || this.updates.size === 0 || this.controller.signal.aborted) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushUpdates();
    }, TRIGRAM_FLUSH_WINDOW_MS);
    this.flushTimer.unref?.();
  }

  private flushUpdates(): void {
    this.clearFlushTimer();
    if (this.pending !== undefined || this.epoch === undefined || this.revision === -1 || this.updates.size === 0 || this.controller.signal.aborted) return;
    const epoch = this.epoch;
    const generation = this.generation;
    this.pending = (async () => {
      const window = [...this.updates];
      let offset = 0;
      while (offset < window.length && !this.controller.signal.aborted && !this.rebuildRequested && generation === this.generation && this.epoch === epoch && this.revision !== -1) {
        if (offset > 0) await yieldToEventLoop();
        if (this.controller.signal.aborted || this.rebuildRequested || generation !== this.generation || this.epoch !== epoch || this.revision === -1) return;
        const updates: Array<readonly [string, WorkspacePathEntry | undefined]> = [];
        let batchBytes = 0;
        while (offset < window.length) {
          const pair = window[offset]!;
          const entry = pair[1];
          const entryBytes = entry !== undefined && entry.size <= TRIGRAM_MAX_FILE_BYTES ? entry.size : 0;
          if (updates.length > 0 && batchBytes + entryBytes > TRIGRAM_MAX_BATCH_BYTES) break;
          updates.push(pair);
          offset++;
          batchBytes += entryBytes;
          if (updates.length >= TRIGRAM_PATCH_BATCH_SIZE) break;
        }
        const accepted = await this.cpu.request<boolean | undefined>({ type: 'workspace.trigram.update', path: this.path, epoch, root: this.root,
          entries: updates.flatMap(([, entry]) => entry === undefined ? [] : [entry]),
          removed: updates.flatMap(([path, entry]) => entry === undefined ? [path] : []) },
          { signal: this.controller.signal, priority: 'low' });
        if (generation !== this.generation || this.controller.signal.aborted) return;
        if (!accepted) {
          this.revision = -1;
          this.epoch = undefined;
          this.rebuildRequested = accepted !== false;
          if (!this.rebuildRequested) {
            this.updates.clear();
            this.dirtyPaths.clear();
          }
          return;
        }
        for (const [path, entry] of updates) {
          if (this.updates.has(path) && this.updates.get(path) === entry) {
            this.updates.delete(path);
            this.dirtyPaths.delete(path);
          }
        }
      }
    })().catch(error => {
      if (generation !== this.generation) return;
      this.error = error;
      this.revision = -1;
      this.epoch = undefined;
    }).finally(() => {
      this.pending = undefined;
      if (this.rebuildRequested && this.latest !== undefined) {
        this.rebuildRequested = false;
        this.rebuild(this.latest);
      } else {
        this.rebuildRequested = false;
        this.scheduleFlushUpdates();
      }
    });
  }

  rebuild(snapshot: WorkspacePathSnapshot): void {
    this.clearFlushTimer();
    if (!this.admit(snapshot)) return;
    const files = snapshot.entries.filter(entry => entry.kind === 'file' && !entry.sensitive);
    this.latest = snapshot;
    this.revision = -1;
    this.epoch = undefined;
    if (this.pending !== undefined) {
      this.generation += 1;
      this.rebuildRequested = true;
      return;
    }
    this.rebuildRequested = false;
    if (this.controller.signal.aborted) return;
    const generation = ++this.generation;
    const epoch = randomUUID();
    this.pending = (async () => {
      const options = { signal: this.controller.signal, priority: 'low' as const };
      const started = await this.cpu.request<boolean>({ type: 'workspace.trigram.begin', path: this.path, epoch, owner: this.owner }, options);
      if (!started || generation !== this.generation || this.controller.signal.aborted) return;
      let offset = 0;
      while (offset < files.length) {
        if (offset > 0) await yieldToEventLoop();
        if (generation !== this.generation || this.controller.signal.aborted) return;
        const batch: WorkspacePathEntry[] = [];
        let batchBytes = 0;
        while (offset < files.length && batch.length < TRIGRAM_REBUILD_BATCH_SIZE) {
          const entry = files[offset]!;
          const entryBytes = entry.size <= TRIGRAM_MAX_FILE_BYTES ? entry.size : 0;
          if (batch.length > 0 && batchBytes + entryBytes > TRIGRAM_MAX_BATCH_BYTES) break;
          batch.push(entry);
          batchBytes += entryBytes;
          offset += 1;
        }
        const accepted = await this.cpu.request<boolean>({ type: 'workspace.trigram.update', path: this.path, epoch,
          root: this.root, entries: batch, owner: this.owner }, options);
        if (!accepted || generation !== this.generation || this.controller.signal.aborted) return;
      }
      const accepted = await this.cpu.request<boolean>({ type: 'workspace.trigram.finish', path: this.path, epoch, owner: this.owner }, options);
      if (accepted && generation === this.generation && !this.controller.signal.aborted) {
        this.epoch = epoch;
        this.revision = this.latest?.revision ?? snapshot.revision;
        for (const path of this.dirtyPaths) if (!this.updates.has(path)) this.dirtyPaths.delete(path);
        this.error = undefined;
      }
    })().catch(error => {
      if (generation === this.generation) this.error = error;
    }).finally(() => {
      this.pending = undefined;
      if (this.rebuildRequested && this.latest !== undefined) {
        this.rebuildRequested = false;
        this.rebuild(this.latest);
      } else {
        this.rebuildRequested = false;
        this.scheduleFlushUpdates();
      }
    });
  }

  async whenReady(): Promise<void> {
    await this.maintenance;
    if (this.flushTimer !== undefined) {
      this.clearFlushTimer();
      this.flushUpdates();
    }
    while (this.pending !== undefined) {
      await this.pending;
      if (this.flushTimer !== undefined) {
        this.clearFlushTimer();
        this.flushUpdates();
      }
    }
  }

  async candidates(snapshot: WorkspacePathSnapshot, pattern: string, literal: boolean, insensitive: boolean): Promise<readonly string[] | undefined> {
    const required = requiredGrepLiteral(pattern, literal);
    if (required === undefined || insensitive && /[^\u0000-\u007F]/u.test(required) ||
      this.epoch === undefined || this.revision !== snapshot.revision) return undefined;
    const limit = Math.min(2000, Math.ceil((this.budget.get(snapshot) ?? 0) / 4) - 1);
    if (this.dirtyPaths.size > limit) return undefined;
    const dirty = [...this.dirtyPaths];
    let paths: readonly string[] | undefined;
    try {
      paths = await this.cpu.request<readonly string[] | undefined>({ type: 'workspace.trigram.query',
        path: this.path, epoch: this.epoch, literal: required, insensitive, limit }, { signal: this.controller.signal, timeoutMs: 5000, priority: 'normal' });
    } catch (error) {
      this.error = error;
      return undefined;
    }
    if (paths === undefined || this.revision !== snapshot.revision) return undefined;
    const candidates = [...new Set([...paths, ...dirty, ...this.dirtyPaths])];
    const eligible = this.eligiblePaths(snapshot);
    const current = candidates.filter(path => eligible.has(path));
    return current.length > limit ? undefined : current;
  }

  private eligiblePaths(snapshot: WorkspacePathSnapshot): ReadonlySet<string> {
    let eligible = this.eligibleCache.get(snapshot);
    if (eligible === undefined) {
      const paths = new Set<string>();
      for (const entry of snapshot.entries) {
        if (entry.kind === 'file' && !entry.sensitive) paths.add(entry.path);
      }
      eligible = paths;
      this.eligibleCache.set(snapshot, eligible);
    }
    return eligible;
  }

  async dispose(): Promise<void> {
    this.clearFlushTimer();
    this.controller.abort();
    await this.whenReady();
  }
}
