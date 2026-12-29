import { GlobalSearchError, type GlobalSearchUnavailableReason } from '../contract';
import type { NormalizedQuery, SearchBudgets } from '../match';
import type { SearchHost, SearchHostResult, SearchHostSnapshot, SearchSessionInput, SearchSyncStatus } from '../searchHost';
import { uniquePendingCount } from '../sourceScan';
import { DEFAULT_SEARCH_BUDGETS, queryBudget } from '../sqlite/queryBudget';
import { TantivySearchIndex } from './index';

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
      filesPending: pendingSessions,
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
      this.inventoryPendingReconcile = true;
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
        (this.targeted.size > 0 || this.pending.size > 0 || this.inventoryPendingReconcile)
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
      this.inventoryPendingReconcile = true;
      this.inventoryInFlight = true;
      this.reason = undefined;
      this.lastSyncError = undefined;
      this.emitState();
      return true;
    } catch (error) {
      this.recordDrainFailure(error);
      return false;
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

    let mutated = false;
    while (!this.stopped && !this.rebuilding && (this.targeted.size > 0 || this.pending.size > 0 || this.inventoryPendingReconcile)) {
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
          mutated = false;
        } catch (error) {
          this.lastBatchMs = Date.now() - started;
          this.recordDrainFailure(error);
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

      if (this.inventoryPendingReconcile) {
        const rev = this.inventoryRevision;
        const currentIds = new Set(this.known.keys());
        try {
          await index.reconcileSessions(currentIds);
          mutated = true;
        } catch (error) {
          this.recordDrainFailure(error);
          return;
        }
        if (this.inventoryRevision === rev) {
          this.inventoryPendingReconcile = false;
        }
        continue;
      }

      const entry = this.pending.entries().next().value;
      if (entry === undefined) break;
      const [sessionId, session] = entry;
      this.inflight = session.dir;
      const started = Date.now();
      try {
        await index.syncSession(session);
        await index.flush();
        mutated = false;
      } catch (error) {
        this.lastBatchMs = Date.now() - started;
        this.recordDrainFailure(error);
        return;
      }
      this.lastBatchMs = Date.now() - started;
      if (this.pending.get(sessionId) === session) this.pending.delete(sessionId);
      if (!index.hasSession(sessionId)) this.known.delete(sessionId);
      this.inflight = undefined;
      this.reason = undefined;
      this.lastSyncError = undefined;
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }

    if (mutated && !this.stopped) {
      try {
        await index.flush();
      } catch (error) {
        this.recordDrainFailure(error);
        return;
      }
    }
    if (!this.stopped && !this.rebuilding && this.targeted.size === 0 && this.pending.size === 0 && !this.inventoryPendingReconcile) {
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
      this.known.clear();
      this.pending.clear();
      this.targeted.clear();
      for (const session of sessions) {
        this.known.set(session.id, session);
        this.pending.set(session.id, session);
      }
      this.inventoryInFlight = true;
      this.inventoryPendingReconcile = false;
      this.reason = undefined;
      this.lastSyncError = undefined;
      this.emitState();

      await index.clearForReindex();
      for (const session of sessions) {
        if (this.stopped) throw new GlobalSearchError('index_unavailable', 'search host is closed');
        this.inflight = session.dir;
        await index.syncSession(session);
        this.pending.delete(session.id);
        if (!index.hasSession(session.id)) this.known.delete(session.id);
      }
      this.inflight = undefined;
      await index.flush();
      this.inventoryInFlight = false;
      this.reason = undefined;
      this.lastSyncError = undefined;
      const status = index.syncStatus;
      return {
        sessions: status.indexedSessions ?? 0,
        documents: status.documents ?? 0,
      };
    } catch (error) {
      this.lastSyncError = error instanceof Error ? error.message : String(error);
      this.reason = 'indexer_backoff';
      throw error;
    } finally {
      this.rebuilding = false;
      this.inflight = undefined;
      this.emitState();
      if (!this.stopped && this.reason === undefined && (this.targeted.size > 0 || this.pending.size > 0)) {
        this.scheduleDrain();
      }
    }
  }

  async search(
    query: NormalizedQuery,
    pageToken?: string,
    budgets: SearchBudgets = DEFAULT_SEARCH_BUDGETS,
  ): Promise<SearchHostResult> {
    const index = await this.ensureIndex();
    if (index.readOnly) {
      await index.reloadIfReadOnly();
    }
    const result = await index.search(query, pageToken, budgets, queryBudget(budgets));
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
