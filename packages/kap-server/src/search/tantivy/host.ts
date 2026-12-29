import { GlobalSearchError, type GlobalSearchUnavailableReason } from '../contract';
import type { NormalizedQuery, SearchBudgets } from '../match';
import type { SearchHost, SearchHostResult, SearchHostSnapshot, SearchSessionInput, SearchSyncStatus } from '../searchHost';
import { DEFAULT_SEARCH_BUDGETS, queryBudget } from '../sqlite/queryBudget';
import { TantivySearchIndex } from './index';

export interface TantivyHostOptions {
  readonly directory: string;
  readonly indexSubagents?: boolean;
  readonly writerHeapBytes?: number;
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
  private lastBatchMs?: number;
  private inflight?: string;
  private retryTimer?: NodeJS.Timeout;

  constructor(private readonly options: TantivyHostOptions) {}

  private uniquePendingCount(): number {
    let count = this.pending.size;
    for (const id of this.targeted.keys()) {
      if (!this.pending.has(id)) count += 1;
    }
    return count;
  }

  snapshot(): SearchHostSnapshot {
    const status: SearchSyncStatus | undefined = this.index?.syncStatus;
    const indexedSessions = status?.indexedSessions ?? 0;
    const totalSessions = Math.max(indexedSessions, this.known.size);
    const pendingSessions = this.uniquePendingCount();
    const readOnly = this.index?.readOnly === true;
    const ready = this.index !== undefined &&
      !this.rebuilding &&
      !this.inventoryInFlight &&
      pendingSessions === 0 &&
      indexedSessions >= totalSessions;
    return {
      state: this.reason ? 'unavailable' : readOnly ? 'readonly' : ready ? 'ready' : 'building',
      reason: this.reason,
      stale: !!this.reason || this.rebuilding || this.inventoryInFlight || pendingSessions > 0,
      indexedSessions,
      totalSessions,
      documents: status?.documents ?? 0,
      indexerTerminal: false,
      indexerPid: process.pid,
      dbBytes: this.index?.dbBytes,
      filesPending: pendingSessions,
      lastBatchMs: this.lastBatchMs,
      indexerStatus: status,
      inflight: this.inflight,
      pendingSessions,
      queryWorkers: this.index !== undefined ? 1 : 0,
      watchdogTimeouts: 0,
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
    if (this.opening === undefined) {
      this.opening = TantivySearchIndex.open(this.options.directory, {
        indexSubagents: this.options.indexSubagents,
        writerHeapBytes: this.options.writerHeapBytes,
        isStopped: () => this.stopped,
      }).then((index) => {
        if (this.stopped) {
          void index.close().catch(() => {});
          throw new GlobalSearchError('index_unavailable', 'search host is closed');
        }
        this.index = index;
        this.reason = undefined;
        if (index.readOnly) {
          this.pending.clear();
          this.targeted.clear();
          this.inventoryInFlight = false;
        }
        this.emitState();
        return index;
      }).catch((error: unknown) => {
        if (!this.stopped) {
          this.reason = 'indexer_backoff';
          this.emitState();
        }
        throw error;
      }).finally(() => {
        this.opening = undefined;
      });
    }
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
      if (this.index?.readOnly !== true) {
        this.pending.set(session.id, session);
      }
    }
    this.inventoryInFlight = this.index?.readOnly !== true;
    this.inventoryPendingReconcile = this.index?.readOnly !== true;
    this.emitState();
    this.scheduleDrain();
  }

  syncSession(session: SearchSessionInput): void {
    if (this.stopped) return;
    this.known.set(session.id, session);
    if (this.index?.readOnly !== true) {
      this.pending.set(session.id, session);
      this.targeted.set(session.id, { revision: ++this.revision, session });
    }
    this.emitState();
    this.scheduleDrain();
  }

  retireSession(sessionId: string): void {
    if (this.stopped) return;
    this.known.delete(sessionId);
    this.pending.delete(sessionId);
    if (this.index?.readOnly !== true) {
      this.targeted.set(sessionId, { revision: ++this.revision });
    }
    this.emitState();
    this.scheduleDrain();
  }

  invalidateQueryCache(): void {
  }

  retryIndexer(): void {
    if (this.stopped) return;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.reason = undefined;
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.stopped || this.rebuilding || this.drainPromise !== undefined) return;
    this.drainPromise = this.drain().finally(() => {
      this.drainPromise = undefined;
      if (!this.stopped && !this.rebuilding && (this.targeted.size > 0 || this.pending.size > 0 || this.inventoryPendingReconcile)) {
        if (this.reason === undefined && this.index?.readOnly !== true) {
          this.scheduleDrain();
        }
      }
    });
    void this.drainPromise.catch(() => {});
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
      this.pending.clear();
      this.targeted.clear();
      this.inventoryInFlight = false;
      this.inventoryPendingReconcile = false;
      this.emitState();
      return;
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
          mutated = true;
        } catch {
        }
        this.lastBatchMs = Date.now() - started;
        if (this.targeted.get(sessionId) === work) this.targeted.delete(sessionId);
        this.pending.delete(sessionId);
        if (!index.hasSession(sessionId)) this.known.delete(sessionId);
        this.inflight = undefined;
        await index.flush();
        mutated = false;
        this.emitState();
        continue;
      }

      if (this.inventoryPendingReconcile) {
        const rev = this.inventoryRevision;
        const currentIds = new Set(this.known.keys());
        await index.reconcileSessions(currentIds);
        mutated = true;
        if (this.inventoryRevision === rev) {
          this.inventoryPendingReconcile = false;
        }
        continue;
      }

      const entry = this.pending.entries().next().value as [string, SearchSessionInput] | undefined;
      if (entry === undefined) break;
      const [sessionId, session] = entry;
      this.inflight = session.dir;
      const started = Date.now();
      try {
        await index.syncSession(session);
        mutated = true;
      } catch {
      }
      this.lastBatchMs = Date.now() - started;
      if (this.pending.get(sessionId) === session) this.pending.delete(sessionId);
      if (!index.hasSession(sessionId)) this.known.delete(sessionId);
      this.inflight = undefined;
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }

    if (mutated && !this.stopped) {
      await index.flush();
    }
    if (!this.stopped && !this.rebuilding && this.targeted.size === 0 && this.pending.size === 0 && !this.inventoryPendingReconcile) {
      this.inventoryInFlight = false;
      this.emitState();
    }
  }

  async reindex(sessions: readonly SearchSessionInput[]): Promise<{ sessions: number; documents: number }> {
    const index = await this.ensureIndex();
    if (index.readOnly) {
      throw new GlobalSearchError('readonly_index', 'another process owns the search index');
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
      this.emitState();

      await index.clearForReindex();
      for (const session of sessions) {
        if (this.stopped) throw new GlobalSearchError('index_unavailable', 'search host is closed');
        this.inflight = session.dir;
        try {
          await index.syncSession(session);
        } catch {
        }
        this.pending.delete(session.id);
        if (!index.hasSession(session.id)) this.known.delete(session.id);
      }
      this.inflight = undefined;
      await index.flush();
      this.inventoryInFlight = false;
      const status = index.syncStatus;
      return {
        sessions: status.indexedSessions ?? 0,
        documents: status.documents ?? 0,
      };
    } finally {
      this.rebuilding = false;
      this.inflight = undefined;
      this.emitState();
      if (!this.stopped && (this.targeted.size > 0 || this.pending.size > 0)) {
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
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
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
