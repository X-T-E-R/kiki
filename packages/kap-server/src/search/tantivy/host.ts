import { GlobalSearchError, type GlobalSearchUnavailableReason } from '../contract';
import type { NormalizedQuery, SearchBudgets } from '../match';
import type { SearchHost, SearchHostResult, SearchHostSnapshot, SearchSessionInput, SearchSyncStatus } from '../searchHost';
import { uniquePendingCount } from '../sourceScan';
import { DEFAULT_SEARCH_BUDGETS, queryBudget } from '../sqlite/queryBudget';
import { TantivySearchIndex } from './index';

const INVENTORY_PUBLISH_BATCH_SESSIONS = 64;
const EVENT_LOOP_YIELD_INTERVAL = 8;

export interface TantivyHostOptions {
  readonly directory: string;
  readonly indexSubagents?: boolean;
  readonly writerHeapBytes?: number;
  readonly writerThreads?: number;
  readonly mergeThreads?: number;
  readonly onStateChange?: (snapshot: SearchHostSnapshot) => void;
}

export class TantivySearchHost implements SearchHost {
  private index?: TantivySearchIndex;
  private opening?: Promise<TantivySearchIndex>;
  private drainPromise?: Promise<void>;
  private readonly known = new Map<string, SearchSessionInput>();
  private readonly pending = new Map<string, SearchSessionInput>();
  private readonly targeted = new Map<string, { revision: number; session?: SearchSessionInput }>();
  private revision = 0;
  private inventoryRevision = 0;
  private hasAuthoritativeInventory = false;
  private inventoryPendingReconcile = false;
  private inventoryInFlight = false;
  private rebuilding = false;
  private stopped = false;
  private reason?: GlobalSearchUnavailableReason;
  private lastSyncError?: string;
  private lastBatchMs?: number;
  private inflight?: string;

  constructor(private readonly options: TantivyHostOptions) {}

  snapshot(): SearchHostSnapshot {
    const status: SearchSyncStatus | undefined = this.index?.syncStatus;
    const indexedSessions = status?.indexedSessions ?? 0;
    const totalSessions = Math.max(indexedSessions, this.known.size);
    const pendingSessions = uniquePendingCount(this.pending, this.targeted);
    const readOnly = this.index?.readOnly === true;
    const hasFailure = this.reason !== undefined || this.lastSyncError !== undefined;
    const ready = this.index !== undefined &&
      !hasFailure &&
      !this.rebuilding &&
      !this.inventoryInFlight &&
      pendingSessions === 0 &&
      indexedSessions >= totalSessions;
    return {
      state: this.reason !== undefined ? 'unavailable' : readOnly ? 'readonly' : ready ? 'ready' : 'building',
      reason: this.reason,
      degraded: this.lastSyncError,
      stale: hasFailure || this.rebuilding || this.inventoryInFlight || pendingSessions > 0,
      indexedSessions,
      totalSessions,
      documents: status?.documents ?? 0,
      indexerPid: process.pid,
      dbBytes: this.index?.dbBytes,
      lastBatchMs: this.lastBatchMs,
      indexerStatus: status,
      inflight: this.inflight,
      pendingSessions,
    };
  }

  private emitState(): void {
    if (!this.stopped) this.options.onStateChange?.(this.snapshot());
  }

  async open(): Promise<void> {
    if (this.stopped) throw new GlobalSearchError('index_unavailable', 'search host is closed');
    await this.ensureIndex();
  }

  private async ensureIndex(): Promise<TantivySearchIndex> {
    if (this.stopped) throw new GlobalSearchError('index_unavailable', 'search host is closed');
    if (this.index !== undefined) return this.index;
    this.opening ??= TantivySearchIndex.open(this.options.directory, {
      indexSubagents: this.options.indexSubagents,
      writerHeapBytes: this.options.writerHeapBytes,
      writerThreads: this.options.writerThreads,
      mergeThreads: this.options.mergeThreads,
      isStopped: () => this.stopped,
    }).then((index) => {
      if (this.stopped) {
        void index.close().catch(() => {});
        throw new GlobalSearchError('index_unavailable', 'search host is closed');
      }
      this.index = index;
      this.reason = undefined;
      this.lastSyncError = undefined;
      if (index.readOnly) {
        this.inventoryInFlight = false;
      }
      this.emitState();
      return index;
    }).catch((error: unknown) => {
      if (!this.stopped) {
        this.reason = 'indexer_backoff';
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.emitState();
      }
      throw error;
    }).finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  sync(sessions: readonly SearchSessionInput[]): void {
    if (this.stopped) return;
    this.inventoryRevision = ++this.revision;
    this.hasAuthoritativeInventory = true;
    this.known.clear();
    this.pending.clear();
    this.targeted.clear();
    for (const session of sessions) {
      this.known.set(session.id, session);
      this.pending.set(session.id, session);
    }
    this.inventoryPendingReconcile = true;
    this.inventoryInFlight = this.index?.readOnly !== true;
    this.emitState();
    this.scheduleDrain();
  }

  syncSession(session: SearchSessionInput): void {
    if (this.stopped) return;
    this.known.set(session.id, session);
    this.pending.set(session.id, session);
    this.targeted.set(session.id, { revision: ++this.revision, session });
    this.emitState();
    this.scheduleDrain();
  }

  retireSession(sessionId: string): void {
    if (this.stopped) return;
    this.known.delete(sessionId);
    this.pending.delete(sessionId);
    this.targeted.set(sessionId, { revision: ++this.revision });
    this.emitState();
    this.scheduleDrain();
  }

  invalidateQueryCache(): void {
  }

  retryIndexer(): void {
    if (this.stopped) return;
    this.reason = undefined;
    this.lastSyncError = undefined;
    if (this.index?.readOnly === true) {
      for (const [id, session] of this.known) {
        if (!this.pending.has(id)) this.pending.set(id, session);
      }
      this.inventoryPendingReconcile = this.hasAuthoritativeInventory;
    }
    this.emitState();
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.stopped || this.rebuilding || this.drainPromise !== undefined) return;
    this.drainPromise = this.drain().finally(() => {
      this.drainPromise = undefined;
      if (
        !this.stopped &&
        !this.rebuilding &&
        this.reason === undefined &&
        this.index?.readOnly !== true &&
        (
          this.targeted.size > 0 ||
          this.pending.size > 0 ||
          (this.inventoryPendingReconcile && this.hasAuthoritativeInventory) ||
          this.index?.hasPendingManifest() === true
        )
      ) {
        this.scheduleDrain();
      }
    });
    void this.drainPromise.catch(() => {});
  }

  private recordDrainFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.lastSyncError = message;
    this.reason = 'indexer_backoff';
    this.inflight = undefined;
    this.emitState();
  }

  private async tryPromoteReadOnly(index: TantivySearchIndex): Promise<boolean> {
    if (!index.readOnly) return true;
    try {
      const acquired = await index.tryAcquireWriter();
      if (!acquired) return false;
      for (const [id, session] of this.known) {
        if (!this.pending.has(id)) this.pending.set(id, session);
      }
      this.inventoryPendingReconcile = this.hasAuthoritativeInventory;
      this.inventoryInFlight = this.hasAuthoritativeInventory;
      this.reason = undefined;
      this.lastSyncError = undefined;
      this.emitState();
      return true;
    } catch (error) {
      this.recordDrainFailure(error);
      return false;
    }
  }

  private confirmPublishedSessions(
    index: TantivySearchIndex,
    entries: readonly { id: string; session: SearchSessionInput }[],
  ): void {
    for (const { id, session } of entries) {
      if (this.pending.get(id) === session) this.pending.delete(id);
      if (!index.hasSession(id) && this.known.get(id) === session) {
        this.known.delete(id);
      }
    }
  }

  private async drain(): Promise<void> {
    if (this.stopped || this.rebuilding) return;
    let index: TantivySearchIndex;
    try {
      index = await this.ensureIndex();
    } catch {
      return;
    }
    if (index.readOnly) {
      const promoted = await this.tryPromoteReadOnly(index);
      if (!promoted) {
        this.inventoryInFlight = false;
        this.emitState();
        return;
      }
    }

    if (index.hasPendingManifest()) {
      const started = Date.now();
      try {
        await index.reconcilePendingManifest();
      } catch (error) {
        this.lastBatchMs = Date.now() - started;
        this.recordDrainFailure(error);
        return;
      }
      this.lastBatchMs = Date.now() - started;
      this.emitState();
    }

    while (
      !this.stopped &&
      !this.rebuilding &&
      (this.targeted.size > 0 || this.pending.size > 0 || (this.inventoryPendingReconcile && this.hasAuthoritativeInventory))
    ) {
      if (this.targeted.size > 0) {
        const entry = this.targeted.entries().next().value as [string, { revision: number; session?: SearchSessionInput }] | undefined;
        if (entry === undefined) break;
        const [sessionId, work] = entry;
        this.inflight = work.session?.dir ?? sessionId;
        const started = Date.now();
        try {
          if (work.session === undefined) {
            await index.removeSession(sessionId);
          } else {
            await index.syncSession(work.session);
          }
          await index.flush();
        } catch (error) {
          const recorded = await index.recoverWriteError(error);
          this.lastBatchMs = Date.now() - started;
          this.recordDrainFailure(recorded);
          return;
        }
        this.lastBatchMs = Date.now() - started;
        if (this.targeted.get(sessionId) === work) this.targeted.delete(sessionId);
        if (this.pending.get(sessionId) === work.session || work.session === undefined) {
          this.pending.delete(sessionId);
        }
        if (!index.hasSession(sessionId)) this.known.delete(sessionId);
        this.inflight = undefined;
        this.reason = undefined;
        this.lastSyncError = undefined;
        this.emitState();
        continue;
      }

      const batchStarted = Date.now();
      let lastGen = index.publishedGeneration;
      let reconcileRev: number | undefined;
      const unflushed: Array<{ id: string; session: SearchSessionInput }> = [];
      try {
        if (this.inventoryPendingReconcile && this.hasAuthoritativeInventory) {
          const rev = this.inventoryRevision;
          const currentIds = new Set(this.known.keys());
          await index.reconcileSessions(currentIds);
          reconcileRev = rev;
        }

        let processed = 0;
        for (const [sessionId, session] of Array.from(this.pending)) {
          if (this.stopped || this.rebuilding || this.targeted.size > 0) break;
          if (processed >= INVENTORY_PUBLISH_BATCH_SESSIONS) break;
          this.inflight = session.dir;
          await index.syncSession(session);
          processed += 1;

          if (index.publishedGeneration > lastGen) {
            this.confirmPublishedSessions(index, unflushed);
            unflushed.length = 0;
            if (reconcileRev !== undefined && this.inventoryRevision === reconcileRev) {
              this.inventoryPendingReconcile = false;
              reconcileRev = undefined;
            }
            lastGen = index.publishedGeneration;
          }

          if (index.hasUnflushedChanges()) {
            unflushed.push({ id: sessionId, session });
          } else {
            this.confirmPublishedSessions(index, [{ id: sessionId, session }]);
          }

          if (processed % EVENT_LOOP_YIELD_INTERVAL === 0) {
            await new Promise<void>((resolve) => { setImmediate(resolve); });
          }
        }

        if (unflushed.length > 0 || reconcileRev !== undefined || index.hasUnflushedChanges()) {
          await index.flush();
          this.confirmPublishedSessions(index, unflushed);
          unflushed.length = 0;
          if (reconcileRev !== undefined && this.inventoryRevision === reconcileRev) {
            this.inventoryPendingReconcile = false;
            reconcileRev = undefined;
          }
        }
      } catch (error) {
        const recorded = await index.recoverWriteError(error);
        this.lastBatchMs = Date.now() - batchStarted;
        this.recordDrainFailure(recorded);
        return;
      }

      this.lastBatchMs = Date.now() - batchStarted;
      this.inflight = undefined;
      this.reason = undefined;
      this.lastSyncError = undefined;
      this.emitState();
      if (this.pending.size > 0 || this.targeted.size > 0) {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
    }

    if (
      !this.stopped &&
      !this.rebuilding &&
      this.targeted.size === 0 &&
      this.pending.size === 0 &&
      !(this.inventoryPendingReconcile && this.hasAuthoritativeInventory)
    ) {
      this.inventoryInFlight = false;
      this.reason = undefined;
      this.lastSyncError = undefined;
      this.emitState();
    }
  }

  async reindex(sessions: readonly SearchSessionInput[]): Promise<{ sessions: number; documents: number }> {
    const index = await this.ensureIndex();
    if (index.readOnly) {
      const promoted = await this.tryPromoteReadOnly(index);
      if (!promoted) {
        throw new GlobalSearchError('readonly_index', 'another process owns the search index');
      }
    }
    if (this.rebuilding) {
      throw new GlobalSearchError('index_unavailable', 'search reindex is already running');
    }
    this.rebuilding = true;
    try {
      await this.drainPromise?.catch(() => {});
      if (this.stopped) throw new GlobalSearchError('index_unavailable', 'search host is closed');
      this.inventoryRevision = ++this.revision;
      this.hasAuthoritativeInventory = true;
      this.known.clear();
      this.pending.clear();
      this.targeted.clear();
      for (const session of sessions) {
        this.known.set(session.id, session);
        this.pending.set(session.id, session);
      }
      this.inventoryInFlight = true;
      this.inventoryPendingReconcile = true;
      this.reason = undefined;
      this.lastSyncError = undefined;
      this.emitState();

      await index.clearForReindex();
      this.inventoryPendingReconcile = false;
      let lastGen = index.publishedGeneration;
      const unflushed: Array<{ id: string; session: SearchSessionInput }> = [];
      for (const session of sessions) {
        if (this.stopped) throw new GlobalSearchError('index_unavailable', 'search host is closed');
        this.inflight = session.dir;
        await index.syncSession(session);
        if (index.publishedGeneration > lastGen) {
          this.confirmPublishedSessions(index, unflushed);
          unflushed.length = 0;
          lastGen = index.publishedGeneration;
        }
        if (index.hasUnflushedChanges()) {
          unflushed.push({ id: session.id, session });
        } else {
          this.confirmPublishedSessions(index, [{ id: session.id, session }]);
        }
      }
      this.inflight = undefined;
      await index.flush();
      this.confirmPublishedSessions(index, unflushed);
      unflushed.length = 0;
      this.inventoryInFlight = false;
      this.reason = undefined;
      this.lastSyncError = undefined;
      const status = index.syncStatus;
      return {
        sessions: status.indexedSessions ?? 0,
        documents: status.documents ?? 0,
      };
    } catch (error) {
      const recorded = await index.recoverWriteError(error);
      this.lastSyncError = recorded instanceof Error ? recorded.message : String(recorded);
      this.reason = 'indexer_backoff';
      throw recorded;
    } finally {
      this.rebuilding = false;
      this.inflight = undefined;
      this.emitState();
      if (
        !this.stopped &&
        this.reason === undefined &&
        (
          this.targeted.size > 0 ||
          this.pending.size > 0 ||
          (this.inventoryPendingReconcile && this.hasAuthoritativeInventory)
        )
      ) {
        this.scheduleDrain();
      }
    }
  }

  async search(
    query: NormalizedQuery,
    pageToken?: string,
    budgets: SearchBudgets = DEFAULT_SEARCH_BUDGETS,
    signal?: AbortSignal,
  ): Promise<SearchHostResult> {
    const index = await this.ensureIndex();
    if (index.readOnly) {
      await index.reloadIfReadOnly();
    }
    const result = await index.search(query, pageToken, budgets, queryBudget(budgets), signal);
    return { ...result, stale: this.snapshot().stale };
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.drainPromise?.catch(() => {});
    const opening = this.opening;
    if (opening !== undefined) {
      await opening.then((index) => index.close()).catch(() => {});
    }
    const index = this.index;
    this.index = undefined;
    if (index !== undefined) {
      await index.close();
    }
  }
}
