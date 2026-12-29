import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';

import {
  createDecorator,
  IBootstrapService,
  IConfigService,
  IEventService,
  IFlagService,
  ILogService,
  ISessionIndex,
  ISessionIndexMirror,
  LifecycleScope,
  ScopeActivation,
  registerFlagDefinition,
  registerScopedService,
  sessionDirOf,
  workspacePersistenceScope,
  type IDisposable,
  type SessionSummary,
} from '@kiki/agent-core-v2';
import { normalizeLiteral, tokenize } from '@kiki/lexical';
import type { SearchMessagesResponse } from '@kiki/protocol';
import type { TranscriptStore } from '@kiki/transcript';
import { LiveSearch } from './liveSearch';
import type { HistoryLocatorStore } from '../services/history/historyLocatorStore';

import {
  GlobalSearchError,
  type GlobalSearchHit,
  type GlobalSearchPage,
  type GlobalSearchUnavailableReason,
  type GlobalSearchQuery,
} from './contract';
import { decodePageToken, type MatchedRow, type NormalizedQuery, type SearchBudgets } from './match';
import { makeSnippet } from './snippet';
import { SearchIndexStateChanged } from './events';
import { matchHistoryText, originalRange, planHistoryQuery } from '../services/history/historyQuery';
import { SEARCH_BACKEND_SECTION, type SearchConfig } from './searchConfig';
import type { SearchHost, SearchHostSnapshot, SearchSessionInput } from './searchHost';
import { SqliteSearchHost } from './sqlite/host';
import { deadlineFromMs } from './sqlite/queryBudget';
import { TantivySearchHost } from './tantivy/host';
import { isTantivyAvailable, tantivyLoadError } from './tantivy/loader';

export { GlobalSearchError } from './contract';
export type { GlobalSearchErrorReason } from './contract';

const SESSION_PAGE_SIZE = 500;
const CHANGED_SESSION_PAGE_SIZE = 100;
const SESSION_MTIME_CONCURRENCY = 16;
const FULL_SESSION_SCAN_INTERVAL_MS = 30 * 60_000;
const SESSION_SOURCE_SCAN_INTERVAL_MS = 10 * 60_000;
const SESSION_INDEX_RETRY_BASE_MS = 2_000;
const SESSION_INDEX_RETRY_MAX_MS = 60_000;

const MAX_QUERY_TERMS = 32;
const MAX_LITERAL_QUERY_CHARS = 1_024;
const MAX_POSTINGS_VISITS = 250_000;
const QUERY_DEADLINE_MS = 500;
const QUERY_TEXT_BUDGET_CHARS = 16_000_000;
const MAX_TEXT_HITS = 100_000;
const LITERAL_CANDIDATE_CAP = 10_000;

function isSessionIndexBuilding(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'session.index_building';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

registerFlagDefinition({
  id: 'desktop_search',
  title: 'desktop content search',
  description: 'Enable the content search index in the desktop runtime.',
  env: 'KIKI_EXPERIMENTAL_DESKTOP_SEARCH',
  default: true,
  surface: 'core',
});

const pendingDisposals = new Set<Promise<void>>();

export async function drainGlobalSearchDisposals(): Promise<void> {
  while (pendingDisposals.size > 0) {
    await Promise.all(pendingDisposals);
  }
}

export interface IGlobalSearchService {
  readonly _serviceBrand: undefined;
  search(query: GlobalSearchQuery): Promise<GlobalSearchPage>;
  /** Full rebuild: wipe the index and rescan every wire file. */
  reindex(): Promise<{ sessions: number; documents: number }>;
  /** Reset the SQLite indexer's retry backoff after a user-requested retry. */
  retryIndexer(): void;
  /**
   * Diagnostic status (the `/api/debug` surface reflects it). Never
   * throws: a backend that cannot answer (failed open, worker down) reports
   * a degraded lifecycle instead of rejecting. `lifecycle` is the aggregate
   * state machine (stage 5): stopped → opening → ready → building/degraded →
   * closing. NOTE the historical contract: the call may kick/await the
   * backend's open and read-only refresh — use `lifecycleReport()` for a
   * non-intrusive local read.
   */
  status(): Promise<{
    sessions: number;
    documents: number;
    lastIndexedAt: number | null;
    /** Identity of the published base; bumps invalidate v2 page tokens. */
    generation: number;
    /** Last background refresh/sync/reindex failure, if serving stale. */
    degraded?: string;
    lifecycle: SearchLifecycleReport;
    indexer?: SearchHostSnapshot;
  }>;
  /**
   * Synchronous local lifecycle report (stage 5): never kicks an open, never
   * spawns the worker, never awaits. Answers the transitional states
   * (stopped/opening/degraded-backoff/closing) that status() would block on.
   */
  lifecycleReport(): SearchLifecycleReport;
  /**
   * Wire the live-transcript source for the in-memory search route. Called
   * once from the composition root (start.ts) after `TranscriptService` is
   * constructed; until then every search takes the index route.
   */
  setLiveTranscriptSource(source: LiveTranscriptSource, navigation?: Pick<HistoryLocatorStore, 'scan'>): void;
}

export const IGlobalSearchService = createDecorator<IGlobalSearchService>('globalSearch');

/**
 * Structural contract implemented by `TranscriptService` without importing
 * its dependency stack. Search uses the live store and readiness, never the
 * source's history materialization method.
 */
export interface LiveTranscriptSource {
  /** Transcript store of a session live in this process; undefined when not in memory. */
  forSessionLive(sessionId: string): TranscriptStore | undefined;
  /** Resolves when the session's initial history backfill has landed. */
  whenReady(sessionId: string): Promise<void>;
  /** Return the request's live or dormant history projection. */
  ensureAgentHistory(sessionId: string, agentId: string, options?: { readonly fullHistory?: boolean }): Promise<import('@kiki/transcript').AgentTranscript | undefined>;
}

function normalizeQuery(input: GlobalSearchQuery, maxQueryTerms: number): NormalizedQuery {
  const mode = input.mode ?? 'terms';
  const query = mode === 'literal' ? input.query : input.query.trim();
  if (query.length === 0) {
    throw new GlobalSearchError('invalid_query', 'query must be a non-empty string');
  }
  if (input.historyMode !== undefined && (mode !== 'terms' || input.indexOnly !== true ||
      input.workspaceId === undefined || input.role === 'title')) {
    throw new GlobalSearchError('invalid_query', 'history phrase matching requires scoped indexed terms');
  }
  const historyPlan = input.historyMode === undefined ? undefined : planHistoryQuery(query, input.historyMode);
  const literalQuery = mode === 'literal' ? normalizeLiteral(query) : undefined;
  const termsQuery = mode === 'terms' ? [...new Set(historyPlan === undefined ? tokenize(query) :
    historyPlan.clauses.flatMap((clause) => tokenize(clause.text)))] : undefined;
  if (termsQuery !== undefined && termsQuery.length > maxQueryTerms) {
    throw new GlobalSearchError(
      'invalid_query',
      `query has too many terms (${termsQuery.length} > ${maxQueryTerms}); narrow it down`,
    );
  }
  const pageSize = input.pageSize ?? 20;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) {
    throw new GlobalSearchError('invalid_query', 'pageSize must be an integer between 1 and 50');
  }
  return {
    query,
    mode,
    literalQuery,
    termsQuery,
    historyPlan,
    op: historyPlan === undefined ? input.op ?? 'AND' : 'OR',
    container: input.container,
    workspaceId: input.workspaceId,
    role: input.role,
    includeToolOutput: input.includeToolOutput === true || input.role === 'tool',
    startTime: input.startTime,
    endTime: input.endTime,
    sort: input.sort ?? 'score',
    pageSize,
  };
}

export interface SearchLifecycleReport {
  readonly state: 'stopped' | 'opening' | 'building' | 'ready' | 'degraded' | 'closing';
  readonly detail?: string;
}

export class GlobalSearchService implements IGlobalSearchService {
  declare readonly _serviceBrand: undefined;

  /** Minimum interval between search-triggered sync passes (test knob). */
  syncDebounceMs = 2_000;
  fullSessionScanIntervalMs = FULL_SESSION_SCAN_INTERVAL_MS;
  sourceStatIntervalMs = SESSION_SOURCE_SCAN_INTERVAL_MS;

  /** Literal-mode candidate cap (test knob, see LITERAL_CANDIDATE_CAP). */
  literalCandidateCap = LITERAL_CANDIDATE_CAP;

  /** Terms-mode candidate cap (test knob, see MAX_TEXT_HITS). */
  maxTextHits = MAX_TEXT_HITS;

  /** Postings-visit budget per query (test knob, see MAX_POSTINGS_VISITS). */
  postingsVisitBudget = MAX_POSTINGS_VISITS;

  /** Query wall-clock budget, including live preparation (test knob). */
  queryDeadlineMs = QUERY_DEADLINE_MS;

  /** Literal-confirmation text-volume budget per query (test knob). */
  queryTextBudgetChars = QUERY_TEXT_BUDGET_CHARS;

  /** Max distinct query terms in terms mode (test knob). */
  maxQueryTerms = MAX_QUERY_TERMS;

  private lastEmittedIndexState = '';
  private readonly searchHost: SearchHost;
  private readonly searchBackend: 'tantivy' | 'sqlite';
  private readonly sqliteDisabled: boolean;
  private readonly indexSubagents: boolean;
  private syncPromise: Promise<void> | null = null;
  private lastSyncStartedAt = 0;
  private lastFullSessionScanAt = 0;
  private lastSourceScanAt = 0;
  private inventoryDirty = true;
  private summaries = new Map<string, SessionSummary>();
  private allSummaries = new Map<string, SessionSummary>();
  private readonly privateSessions = new Set<string>();
  private readonly sessionMirrorRevisions = new Map<string, { revision: number; pending: number }>();
  private privateRevision = 0;
  private sessionSourceMtimes = new Map<string, number>();
  private readonly dirtySessions = new Map<string, { workspaceId?: string }>();
  private readonly forceSessionSyncs = new Set<string>();
  private sourceWatcher: FSWatcher | null = null;
  private readonly mirrorSubscription: IDisposable | undefined;
  private nextWatchRetryAt = 0;
  private disposed = false;
  private resolveSyncStop!: () => void;
  private readonly syncStop = new Promise<void>((resolve) => {
    this.resolveSyncStop = resolve;
  });
  /** Set while `reindex()` swaps the db — syncs started meanwhile are no-ops. */
  private reindexing = false;
  /** Live-transcript source for the in-memory route; null until start.ts wires it. */
  private liveSource: LiveTranscriptSource | null = null;
  /** One queued follow-up pass behind the in-flight one (backpressure). */
  private syncQueued = false;
  private syncSkippedForReadiness = false;
  private sessionIndexStatusWaiter: IDisposable | null = null;
  private sessionIndexRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionIndexRetryMs = 0;
  /** Trailing-pass timer behind the debounce window. */
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last background sync/reindex/worker failure — surfaced as degraded. */
  private lastRefreshError: { at: number; message: string } | null = null;
  /** Set when dispose()'s async drain finished — lifecycle 'stopped'. */
  private drainSettled = false;

  constructor(
    @ISessionIndex private readonly sessionIndex: ISessionIndex,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @ILogService private readonly log: ILogService,
    @IFlagService private readonly flags: IFlagService,
    @IConfigService private readonly config?: IConfigService,
    @IEventService private readonly events?: IEventService,
    @ISessionIndexMirror private readonly mirror?: ISessionIndexMirror,
  ) {
    const search = this.config?.get<SearchConfig>('search');
    this.indexSubagents = search?.index_subagents === true;
    if (search?.query_deadline_ms !== undefined) this.queryDeadlineMs = search.query_deadline_ms;
    if (search?.max_candidates !== undefined) {
      this.literalCandidateCap = search.max_candidates;
      this.maxTextHits = search.max_candidates;
    }
    const configuredBackend = process.env['KIKI_SEARCH_BACKEND'] ?? this.config?.get<string>(SEARCH_BACKEND_SECTION);
    this.sqliteDisabled = search?.enabled === false || process.env['KIKI_SEARCH_DISABLED'] === '1' ||
      (process.env['KIKI_DESKTOP_BUNDLED'] === '1' && !this.flags.enabled('desktop_search'));
    if (configuredBackend === 'minidb') {
      this.log.warn('global search: minidb is a deprecated alias for sqlite; remove search_backend or set it to sqlite, and unset KIKI_SEARCH_BACKEND=minidb before 0.6. The old search-index directory is preserved; SQLite uses search-index-v2 or rebuilds from canonical sessions. Explicit search disable settings remain in effect.');
    }
    const onStateChange = (snapshot: SearchHostSnapshot): void => {
      if (this.disposed) return;
      const state: SearchMessagesResponse['index_state'] = {
        state: snapshot.state, reason: snapshot.reason, degraded: snapshot.degraded,
        indexed_sessions: snapshot.indexedSessions, total_sessions: snapshot.totalSessions,
        documents: snapshot.documents, stale: snapshot.stale,
      };
      const key = JSON.stringify(state);
      if (key === this.lastEmittedIndexState) return;
      this.lastEmittedIndexState = key;
      this.events?.publish(new SearchIndexStateChanged({ payload: state }));
    };
    const wantsSqlite = configuredBackend === 'sqlite' || configuredBackend === 'minidb';
    const useTantivy = !wantsSqlite && isTantivyAvailable();
    if (!wantsSqlite && !useTantivy && !this.sqliteDisabled) {
      this.log.info('global search: tantivy-native unavailable on this host; falling back to sqlite', {
        reason: tantivyLoadError() ?? 'unavailable',
      });
    }
    this.searchBackend = useTantivy ? 'tantivy' : 'sqlite';
    this.searchHost = useTantivy
      ? new TantivySearchHost({
          directory: join(this.bootstrap.homeDir, 'search-index-tantivy-v1'),
          indexSubagents: this.indexSubagents,
          writerHeapBytes: search?.writer_heap_mb !== undefined && search.writer_heap_mb > 0
            ? Math.trunc(search.writer_heap_mb * 1024 * 1024)
            : undefined,
          writerThreads: search?.writer_threads,
          mergeThreads: search?.merge_threads,
          onStateChange,
        })
      : new SqliteSearchHost({
          database: join(this.bootstrap.homeDir, 'search-index-v2', 'index.sqlite'),
          indexSubagents: this.indexSubagents,
          onStateChange,
        });
    this.mirrorSubscription = this.mirror?.onDidChange(({ id, private: isPrivate }) => { this.handleSessionMirrorChange(id, isPrivate); });
  }

  private readonly liveSearch = new LiveSearch();
  private liveNavigation?: Pick<HistoryLocatorStore, 'scan'>;

  setLiveTranscriptSource(source: LiveTranscriptSource, navigation?: Pick<HistoryLocatorStore, 'scan'>): void {
    this.liveSource = source;
    this.liveNavigation = navigation;
    this.liveSearch.clear();
    this.requestSync();
  }

  private ensureSourceWatcher(): void {
    if (this.sourceWatcher !== null || this.disposed || Date.now() < this.nextWatchRetryAt) return;
    try {
      const watcher = watch(join(this.bootstrap.homeDir, this.bootstrap.scope('sessions')), {
        recursive: true,
        persistent: false,
      }, (event, filename) => {
        const raw = filename?.toString();
        const parts = raw === undefined || raw === '' ? undefined : raw.split(/[\\/]/);
        if (parts !== undefined) {
          const leaf = parts.at(-1)!;
          if (leaf.includes('.tmp.') || leaf.endsWith('.tmp') || leaf.endsWith('.lock') || leaf.endsWith('.seal')) return;
        }
        if (parts === undefined) {
          this.inventoryDirty = true;
          this.lastSourceScanAt = 0;
          this.requestSync();
          return;
        }
        if (parts.length < 2) {
          if (event !== 'rename') return;
          this.inventoryDirty = true;
          this.lastSourceScanAt = 0;
          this.requestSync();
          return;
        }
        const sessionId = parts[1]!;
        const markDirty = (): void => {
          this.dirtySessions.set(sessionId, { workspaceId: parts[0] });
        };
        if (parts.length === 2) {
          if (event !== 'rename') return;
          markDirty();
          this.inventoryDirty = true;
          this.requestSync();
          return;
        }
        if (parts.length === 3 && (parts[2] === 'state.json' || parts[2] === 'wire.jsonl')) {
          markDirty();
          this.forceSessionSyncs.add(sessionId);
          this.requestSync();
          return;
        }
        if (parts.length === 4 && parts[2] === 'session-meta' && parts[3] === 'state.json') {
          markDirty();
          this.forceSessionSyncs.add(sessionId);
          this.requestSync();
          return;
        }
        if (
          (parts.length === 4 && parts[2] === 'agents' && event === 'rename') ||
          (parts.length === 5 && parts[2] === 'agents' && parts[4] === 'wire.jsonl')
        ) {
          const agentId = parts[3]!;
          if (!this.indexSubagents && agentId !== 'main') return;
          markDirty();
          this.forceSessionSyncs.add(sessionId);
          this.requestSync();
        }
      });
      watcher.on('error', (error: unknown) => {
        this.log.warn('global search: session source watch failed; using periodic stat scan', {
          error: errorMessage(error),
        });
        watcher.close();
        if (this.sourceWatcher === watcher) this.sourceWatcher = null;
        this.nextWatchRetryAt = Date.now() + this.sourceStatIntervalMs;
        this.lastSourceScanAt = 0;
      });
      this.sourceWatcher = watcher;
    } catch {
      this.nextWatchRetryAt = Date.now() + this.sourceStatIntervalMs;
    }
  }

  private handleSessionMirrorChange(sessionId: string, isPrivate?: boolean): void {
    this.privateRevision += 1;
    const state = this.sessionMirrorRevisions.get(sessionId) ?? { revision: 0, pending: 0 };
    state.revision += 1;
    state.pending += 1;
    this.sessionMirrorRevisions.set(sessionId, state);
    if (isPrivate === true && !this.privateSessions.has(sessionId)) {
      this.privateSessions.add(sessionId);
      this.retirePrivateSession(sessionId);
    }
    const revision = state.revision;
    const settled = (): void => {
      state.pending -= 1;
      if (state.pending === 0 && this.sessionMirrorRevisions.get(sessionId) === state) this.sessionMirrorRevisions.delete(sessionId);
    };
    void this.refreshSessionMirror(sessionId, revision, isPrivate).then(settled, (error: unknown) => {
      if (!this.disposed) this.log.warn('global search: session mirror refresh failed', { sessionId, error: errorMessage(error) });
      settled();
    });
  }

  private async refreshSessionMirror(sessionId: string, revision: number, hintedPrivate?: boolean): Promise<void> {
    if (this.disposed) return;
    const summary = await this.sessionIndex.get(sessionId);
    if (this.disposed || this.sessionMirrorRevisions.get(sessionId)?.revision !== revision) return;
    this.privateRevision += 1;
    const previous = this.allSummaries.get(sessionId);
    if (summary === undefined) {
      if (previous === undefined && !this.privateSessions.has(sessionId)) return;
      this.allSummaries.delete(sessionId);
      this.summaries.delete(sessionId);
      if (hintedPrivate !== true) this.privateSessions.delete(sessionId);
      this.sessionSourceMtimes.delete(sessionId);
      this.liveSearch.clearSession(sessionId);
      if (!this.sqliteDisabled) {
        this.searchHost.invalidateQueryCache();
        this.searchHost.retireSession(sessionId);
        this.requestSync();
      }
      return;
    }
    const currentSummary = hintedPrivate === undefined || summary.private === hintedPrivate
      ? summary : { ...summary, private: hintedPrivate };
    this.allSummaries.set(sessionId, currentSummary);
    const previouslyPrivate = previous?.private === true || this.privateSessions.has(sessionId);
    const isPrivate = currentSummary.private === true;
    if (isPrivate) {
      this.privateSessions.add(sessionId);
      this.summaries.delete(sessionId);
    } else {
      this.privateSessions.delete(sessionId);
      this.summaries.set(sessionId, currentSummary);
    }
    if (previous !== undefined && previouslyPrivate === isPrivate) return;
    if (isPrivate) {
      this.retirePrivateSession(sessionId);
    } else {
      this.sessionSourceMtimes.delete(sessionId);
      this.dirtySessions.set(sessionId, { workspaceId: currentSummary.workspaceId });
      if (!this.sqliteDisabled) {
        this.searchHost.invalidateQueryCache();
        this.searchHost.syncSession(this.toSyncInput(currentSummary));
        this.requestSync();
      }
    }
  }

  private retirePrivateSession(sessionId: string): void {
    this.summaries.delete(sessionId);
    this.sessionSourceMtimes.delete(sessionId);
    this.dirtySessions.set(sessionId, { workspaceId: this.dirtySessions.get(sessionId)?.workspaceId });
    this.liveSearch.clearSession(sessionId);
    if (!this.sqliteDisabled) {
      this.searchHost.invalidateQueryCache();
      this.searchHost.retireSession(sessionId);
      this.requestSync();
    }
  }

  private toSyncInput(summary: SessionSummary): SearchSessionInput {
    return {
      id: summary.id,
      workspaceId: summary.workspaceId,
      title: summary.title ?? '',
      updatedAt: summary.updatedAt,
      dir: sessionDirOf(
        this.bootstrap.homeDir,
        workspacePersistenceScope(this.bootstrap.scope('sessions'), summary.workspaceId),
        summary.id,
      ),
    };
  }

  dispose(): void {
    this.disposed = true;
    void this.mirrorSubscription?.dispose();
    this.liveSearch.clear();
    this.resolveSyncStop();
    this.clearSessionIndexStatusWaiter();
    this.sourceWatcher?.close();
    this.sourceWatcher = null;
    this.privateSessions.clear();
    this.sessionMirrorRevisions.clear();
    this.summaries.clear();
    this.allSummaries.clear();
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    const closing = this.searchHost.close();
    const pending = (async () => {
      await this.syncPromise?.catch(() => {});
      await closing;
      this.drainSettled = true;
    })();
    pendingDisposals.add(pending);
    pending.finally(() => pendingDisposals.delete(pending)).catch(() => {});
  }

  private requestSync(): void {
    if (this.disposed || this.reindexing || this.sqliteDisabled || this.sessionIndexStatusWaiter !== null) return;
    if (this.syncPromise !== null) {
      this.syncQueued = true;
      return;
    }
    const wait = this.syncDebounceMs - (Date.now() - this.lastSyncStartedAt);
    if (wait > 0) {
      this.scheduleSync(wait);
      return;
    }
    this.startSyncPass();
  }

  private scheduleSync(wait: number): void {
    if (this.syncTimer !== null || this.disposed || this.reindexing) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.requestSync();
    }, wait);
    this.syncTimer.unref?.();
  }

  private clearSessionIndexStatusWaiter(): void {
    if (this.sessionIndexRetryTimer !== null) {
      clearTimeout(this.sessionIndexRetryTimer);
      this.sessionIndexRetryTimer = null;
    }
    const waiter = this.sessionIndexStatusWaiter;
    this.sessionIndexStatusWaiter = null;
    const disposed = waiter?.dispose();
    if (!(disposed instanceof Promise)) return;
    pendingDisposals.add(disposed);
    disposed.finally(() => pendingDisposals.delete(disposed)).catch(() => {});
  }

  private sessionIndexUsable(status: ReturnType<ISessionIndex['status']>): boolean {
    return status.source === 'authoritative' || status.state === 'ready';
  }

  private waitForSessionIndexReady(retryAfterMs?: number): void {
    if (this.sessionIndexStatusWaiter !== null || this.disposed) return;
    const resume = (): void => {
      if (this.disposed) return;
      this.clearSessionIndexStatusWaiter();
      this.requestSync();
    };
    this.sessionIndexStatusWaiter = this.sessionIndex.onDidChangeStatus((status) => {
      if (this.sessionIndexUsable(status)) resume();
    });
    if (retryAfterMs === undefined) {
      if (this.sessionIndexUsable(this.sessionIndex.status())) resume();
      return;
    }
    this.sessionIndexRetryTimer = setTimeout(resume, retryAfterMs);
    this.sessionIndexRetryTimer.unref?.();
  }

  private startSyncPass(): void {
    this.syncQueued = false;
    this.syncSkippedForReadiness = false;
    void this.ensureSyncStarted().then(
      () => {
        if (!this.syncSkippedForReadiness) this.lastRefreshError = null;
        if (this.syncQueued) {
          this.syncQueued = false;
          this.requestSync();
        }
      },
      (error: unknown) => {
        if (this.sqliteDisabled || this.disposed) return;
        this.lastRefreshError = { at: Date.now(), message: errorMessage(error) };
        this.log.warn('global search: background sync failed', { error: errorMessage(error) });
      },
    );
  }

  /** Single-flight: concurrent callers share the in-flight sync. */
  private ensureSyncStarted(): Promise<void> {
    if (this.syncPromise === null) {
      const p = this.runSync().finally(() => {
        if (this.syncPromise === p) this.syncPromise = null;
      });
      this.syncPromise = p;
    }
    return this.syncPromise;
  }

  private async runSync(): Promise<void> {
    if (this.disposed || this.reindexing || this.sqliteDisabled) return;
    const indexStatus = await Promise.race([this.sessionIndex.prepare(), this.syncStop]);
    if (indexStatus === undefined || this.disposed || this.reindexing) return;
    if (!this.sessionIndexUsable(indexStatus)) {
      this.syncSkippedForReadiness = true;
      this.waitForSessionIndexReady();
      return;
    }
    this.clearSessionIndexStatusWaiter();
    const dirtyAtStart = new Map(this.dirtySessions);
    const forcedAtStart = new Set(this.forceSessionSyncs);
    const privateRevisionAtStart = this.privateRevision;
    const before = new Map(this.allSummaries);
    let plan: Awaited<ReturnType<GlobalSearchService['listSessionsForSync']>>;
    try {
      plan = await this.listSessionsForSync(dirtyAtStart, forcedAtStart);
    } catch (error) {
      if (!isSessionIndexBuilding(error)) throw error;
      this.syncSkippedForReadiness = true;
      this.sessionIndexRetryMs = Math.min(SESSION_INDEX_RETRY_MAX_MS, this.sessionIndexRetryMs === 0 ? SESSION_INDEX_RETRY_BASE_MS : this.sessionIndexRetryMs * 2);
      this.waitForSessionIndexReady(this.sessionIndexRetryMs);
      return;
    }
    this.sessionIndexRetryMs = 0;
    if (this.disposed) return;
    const previousIndexable = this.summaries;
    const { fullSync, changedIds } = plan;
    const next = new Map(plan.sessions.map((summary) => [summary.id, summary]));
    if (privateRevisionAtStart !== this.privateRevision) {
      for (const id of before.keys()) if (!this.allSummaries.has(id)) next.delete(id);
      for (const [id, summary] of this.allSummaries) if (before.get(id) !== summary) next.set(id, summary);
    }
    this.allSummaries = next;
    const sessions = [...next.values()];
    if (privateRevisionAtStart === this.privateRevision && this.sessionMirrorRevisions.size === 0) {
      this.privateSessions.clear();
      for (const summary of sessions) if (summary.private === true) this.privateSessions.add(summary.id);
    }
    const indexable = sessions.filter((summary) => summary.private !== true && !this.privateSessions.has(summary.id));
    const nextIndexable = new Map(indexable.map((summary) => [summary.id, summary]));
    this.summaries = nextIndexable;
    this.lastSyncStartedAt = Date.now();
    if (fullSync) {
      this.searchHost.sync(indexable.map((summary) => this.toSyncInput(summary)));
    } else {
      for (const id of previousIndexable.keys()) {
        if (!nextIndexable.has(id)) this.searchHost.retireSession(id);
      }
      for (const [id, summary] of nextIndexable) {
        const prev = previousIndexable.get(id);
        if (
          prev === undefined ||
          changedIds.has(id) ||
          prev.title !== summary.title ||
          prev.workspaceId !== summary.workspaceId
        ) {
          this.searchHost.syncSession(this.toSyncInput(summary));
        }
      }
    }
    this.ensureSourceWatcher();
    for (const [id, dirty] of dirtyAtStart) {
      if (this.dirtySessions.get(id) !== dirty) continue;
      if (!next.has(id) && dirty.workspaceId !== undefined && !await this.sessionDirectoryAbsent(dirty.workspaceId, id)) continue;
      if (this.dirtySessions.get(id) === dirty) {
        this.dirtySessions.delete(id);
        this.forceSessionSyncs.delete(id);
      }
    }
  }

  private async sessionDirectoryAbsent(workspaceId: string, sessionId: string): Promise<boolean> {
    const dir = sessionDirOf(this.bootstrap.homeDir, workspacePersistenceScope(this.bootstrap.scope('sessions'), workspaceId), sessionId);
    try { return !(await stat(dir)).isDirectory(); }
    catch (error) { return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''); }
  }

  private async listSessionsForSync(
    dirtyAtStart: ReadonlyMap<string, { workspaceId?: string }>,
    forcedAtStart: ReadonlySet<string>,
  ): Promise<{ sessions: SessionSummary[]; fullSync: boolean; changedIds: ReadonlySet<string> }> {
    if (
      this.inventoryDirty ||
      this.allSummaries.size === 0 ||
      Date.now() - this.lastFullSessionScanAt >= this.fullSessionScanIntervalMs
    ) {
      return { sessions: await this.refreshFullSessionInventory(), fullSync: true, changedIds: new Set() };
    }
    const count = await this.sessionIndex.count({});
    if (count !== this.allSummaries.size) {
      return { sessions: await this.refreshFullSessionInventory(), fullSync: true, changedIds: new Set() };
    }
    const fullStat = Date.now() - this.lastSourceScanAt >= this.sourceStatIntervalMs;
    const candidates = [...this.allSummaries.values()].filter(
      (summary) => fullStat || dirtyAtStart.has(summary.id) || forcedAtStart.has(summary.id),
    );
    const sampled = await this.readSessionSourceMtimes(candidates);
    const changedIds = new Set<string>([...dirtyAtStart.keys(), ...forcedAtStart]);
    const merged = new Map(this.allSummaries);
    for (const [id, dirty] of dirtyAtStart) {
      if (merged.has(id)) continue;
      const summary = await this.sessionIndex.get(id, dirty.workspaceId);
      if (summary !== undefined) merged.set(id, summary);
    }
    for (const [id, mtimeMs] of sampled) {
      const previousMtime = this.sessionSourceMtimes.get(id);
      if (mtimeMs < 0 && (previousMtime === undefined || previousMtime >= 0)) {
        return { sessions: await this.refreshFullSessionInventory(), fullSync: true, changedIds: new Set() };
      }
      if (previousMtime === mtimeMs && !dirtyAtStart.has(id) && !forcedAtStart.has(id)) continue;
      const summary = await this.sessionIndex.get(id);
      if (summary === undefined) {
        return { sessions: await this.refreshFullSessionInventory(), fullSync: true, changedIds: new Set() };
      }
      merged.set(id, summary);
      changedIds.add(id);
    }
    const newest = [...this.allSummaries.values()].reduce((current, summary) =>
      compareSessionRecency(summary, current) > 0 ? summary : current,
    );
    let cursor: string | undefined;
    let reachedWatermark = false;
    do {
      const page = await this.sessionIndex.listRecent({
        before: cursor,
        limit: CHANGED_SESSION_PAGE_SIZE,
      });
      for (const summary of page.items) {
        if (compareSessionRecency(summary, newest) <= 0) {
          reachedWatermark = true;
          break;
        }
        if (!merged.has(summary.id)) {
          return { sessions: await this.refreshFullSessionInventory(), fullSync: true, changedIds: new Set() };
        }
        const prev = merged.get(summary.id);
        if (
          prev === undefined ||
          prev.updatedAt !== summary.updatedAt ||
          prev.title !== summary.title ||
          prev.workspaceId !== summary.workspaceId ||
          prev.private !== summary.private
        ) {
          merged.set(summary.id, summary);
          changedIds.add(summary.id);
        }
      }
      cursor = page.nextCursor;
    } while (!reachedWatermark && cursor !== undefined);
    if (!reachedWatermark) {
      return { sessions: await this.refreshFullSessionInventory(), fullSync: true, changedIds: new Set() };
    }
    for (const [id, mtimeMs] of sampled) this.sessionSourceMtimes.set(id, mtimeMs);
    if (fullStat) this.lastSourceScanAt = Date.now();
    return { sessions: [...merged.values()], fullSync: fullStat, changedIds };
  }

  private async refreshFullSessionInventory(): Promise<SessionSummary[]> {
    const sessions = await this.listAllSessions();
    this.sessionSourceMtimes = await this.readSessionSourceMtimes(sessions);
    this.lastSourceScanAt = Date.now();
    this.lastFullSessionScanAt = Date.now();
    this.inventoryDirty = false;
    return sessions;
  }

  private async readSessionSourceMtimes(
    sessions: readonly SessionSummary[],
  ): Promise<Map<string, number>> {
    const rows = await mapConcurrent(sessions, SESSION_MTIME_CONCURRENCY, async (summary) => [
      summary.id,
      await sessionSourceMtime(this.toSyncInput(summary).dir),
    ] as const);
    return new Map(rows);
  }

  private async listAllSessions(): Promise<SessionSummary[]> {
    const out: SessionSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.sessionIndex.listRecent({ before: cursor, limit: SESSION_PAGE_SIZE });
      out.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return out;
  }

  /**
   * Route: a container-scoped query on a session that is live in this process
   * scans bounded resident text and canonical history unless indexOnly is set,
   * in both terms and literal mode. Anything else takes the index route. The live route
   * never falls back on error — the store being in hand means the session is
   * alive, so a scan failure is a real error, not a degradation signal.
   */
  async search(input: GlobalSearchQuery): Promise<GlobalSearchPage> {
    const deadlineAt = deadlineFromMs(this.queryDeadlineMs);
    input.signal?.throwIfAborted();
    const q = normalizeQuery(input, this.maxQueryTerms);
    if (this.disposed) throw new GlobalSearchError('index_unavailable', 'search service is disposed');
    if (this.sqliteDisabled) return this.unavailablePage('disabled');
    const sessionId = q.container?.sessionId;
    const liveStore = sessionId !== undefined && input.indexOnly !== true
      ? this.liveSource?.forSessionLive(sessionId) : undefined;
    if (liveStore !== undefined && sessionId !== undefined) {
      const summary = await this.sessionSummary(sessionId, input.signal);
      if (summary?.private === true || this.privateSessions.has(sessionId)) return this.privateLivePage();
      const page = await this.searchLive(q, sessionId, liveStore, input.pageToken, deadlineAt, input.signal);
      return this.privateSessions.has(sessionId) ? this.privateLivePage() : page;
    }
    return this.searchIndex(q, input.pageToken, input.signal);
  }

  private async sessionSummary(sessionId: string, signal?: AbortSignal): Promise<SessionSummary | undefined> {
    return await this.sessionIndex.get(sessionId, undefined, signal) ?? this.allSummaries.get(sessionId);
  }

  private async filterPrivateRows(rows: readonly MatchedRow[], signal?: AbortSignal): Promise<MatchedRow[]> {
    signal?.throwIfAborted();
    const sessionIds = [...new Set(rows.map((row) => row.value.sessionId))];
    const summaries = await Promise.all(sessionIds.map(async (sessionId) => [sessionId, await this.sessionSummary(sessionId, signal)] as const));
    signal?.throwIfAborted();
    const privateIds = new Set(summaries.filter(([, summary]) => summary === undefined || summary.private === true).map(([sessionId]) => sessionId));
    for (const sessionId of this.privateSessions) privateIds.add(sessionId);
    return rows.filter((row) => !privateIds.has(row.value.sessionId));
  }

  private privateLivePage(): GlobalSearchPage {
    return {
      items: [],
      hasMore: false,
      pageToken: undefined,
      incomplete: undefined,
      indexState: { state: 'ready', indexedSessions: 0, totalSessions: 0, documents: 0 },
      source: 'live',
    };
  }

  private async searchLive(
    q: NormalizedQuery,
    sessionId: string,
    store: TranscriptStore,
    pageToken: string | undefined,
    deadlineAt: number,
    signal?: AbortSignal,
  ): Promise<GlobalSearchPage> {
    const source = this.liveSource;
    if (source === null) throw new GlobalSearchError('index_unavailable', 'live transcript source is not wired');
    return this.liveSearch.search({ query: q, sessionId, store, pageToken, signal, deadlineAt,
      textBudget: this.queryTextBudgetChars, maxHits: this.maxTextHits,
      ready: () => source.whenReady(sessionId), summary: () => this.sessionIndex.get(sessionId),
      navigation: this.liveNavigation });
  }

  private budgets(): SearchBudgets {
    return {
      literalCandidateCap: this.literalCandidateCap,
      maxTextHits: this.maxTextHits,
      postingsVisitBudget: this.postingsVisitBudget,
      queryDeadlineMs: this.queryDeadlineMs,
      queryTextBudgetChars: this.queryTextBudgetChars,
    };
  }

  private async searchIndex(
    q: NormalizedQuery,
    pageToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<GlobalSearchPage> {
    if (q.mode === 'literal') {
      const literalLength = Array.from(q.literalQuery ?? '').length;
      if (literalLength < 2) {
        throw new GlobalSearchError(
          'invalid_query',
          'literal queries need at least 2 characters (after Unicode normalization)',
        );
      }
      if (literalLength > MAX_LITERAL_QUERY_CHARS) {
        throw new GlobalSearchError(
          'invalid_query',
          `literal queries are limited to ${MAX_LITERAL_QUERY_CHARS} characters`,
        );
      }
    }

    return this.searchSqlite(q, pageToken, signal);
  }

  private async searchSqlite(q: NormalizedQuery, pageToken?: string, signal?: AbortSignal): Promise<GlobalSearchPage> {
    if (pageToken !== undefined) decodePageToken(q, 'index', pageToken, undefined);
    if (this.sqliteDisabled) return this.unavailablePage('disabled');
    const host = this.searchHost;
    this.requestSync();
    const before = host.snapshot();
    if (before.reason === 'corrupt_rebuilding') return this.sqliteBuildingPage(before);
    if (process.env['KIKI_DESKTOP_BUNDLED'] === '1' && this.searchBackend === 'sqlite' && before.indexerStatus === undefined) {
      return before.reason ? this.unavailablePage(before.reason, undefined, before) : this.sqliteBuildingPage(before);
    }
    try {
      const result = await host.search(q, pageToken, this.budgets(), signal);
      const snapshot = host.snapshot();
      const rows = await this.filterPrivateRows(result.rows, signal);
      return {
        items: rows.map((row) => this.projectHit(q, row)),
        hasMore: result.hasMore,
        pageToken: result.pageToken,
        incomplete: result.incomplete,
        indexState: { state: snapshot.state, reason: snapshot.reason,
          indexedSessions: snapshot.indexedSessions, totalSessions: snapshot.totalSessions,
          documents: snapshot.documents, stale: result.stale || undefined,
          hasQuarantinedFiles: snapshot.indexerStatus?.hasQuarantinedFiles,
          degraded: snapshot.degraded ?? this.lastRefreshError?.message },
        unavailable: snapshot.state === 'unavailable' || undefined,
        source: 'index',
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GlobalSearchError && error.reason === 'invalid_page_token') throw error;
      const snapshot = host.snapshot();
      if (snapshot.reason === 'corrupt_rebuilding' || snapshot.state === 'building') return this.sqliteBuildingPage(snapshot);
      return this.unavailablePage(snapshot.reason ?? 'sqlite_unavailable', errorMessage(error), snapshot);
    }
  }

  private sqliteBuildingPage(snapshot: SearchHostSnapshot): GlobalSearchPage {
    return { items: [], hasMore: false, source: 'index', indexState: {
      state: 'building', indexedSessions: snapshot.indexedSessions,
      totalSessions: snapshot.totalSessions, documents: snapshot.documents, stale: true,
    } };
  }

  private projectHit(q: NormalizedQuery, row: MatchedRow): GlobalSearchHit {
    const doc = row.value;
    let snippet: string;
    if (doc.kind === 'title') {
      snippet = doc.text;
    } else if (q.literalQuery !== undefined) {
      const normalized = normalizeLiteral(doc.text);
      const normAt = normalized.indexOf(q.literalQuery);
      if (normAt >= 0) {
        const [origStart, origEnd] = originalRange(doc.text, normAt, normAt + q.literalQuery.length);
        snippet = makeSnippet(doc.text, q.query, 80, { at: origStart, len: Math.max(1, origEnd - origStart) });
      } else if (row.anchor !== undefined) {
        snippet = makeSnippet(doc.text, q.query, 80, { at: row.anchor, len: q.literalQuery.length });
      } else {
        snippet = makeSnippet(doc.text, q.query);
      }
    } else if (q.historyPlan !== undefined) {
      const matched = matchHistoryText(doc.text, q.historyPlan);
      if (matched !== undefined && matched.end > matched.start) {
        snippet = makeSnippet(doc.text, q.query, 80, { at: matched.start, len: matched.end - matched.start });
      } else {
        snippet = makeSnippet(doc.text, q.query);
      }
    } else {
      const normalized = normalizeLiteral(doc.text);
      let normStart = -1;
      let normLen = 0;
      for (const term of q.termsQuery ?? []) {
        const at = normalized.indexOf(term);
        if (at >= 0 && (normStart === -1 || at < normStart || (at === normStart && term.length > normLen))) {
          normStart = at;
          normLen = term.length;
        }
      }
      if (normStart >= 0) {
        const [origStart, origEnd] = originalRange(doc.text, normStart, normStart + normLen);
        snippet = makeSnippet(doc.text, q.query, 80, { at: origStart, len: Math.max(1, origEnd - origStart) });
      } else {
        snippet = makeSnippet(doc.text, q.query);
      }
    }
    return {
      sessionId: doc.sessionId,
      workspaceId: doc.workspaceId,
      sessionTitle: doc.sessionTitle,
      agentId: doc.agentId,
      role: doc.role,
      snippet,
      time: doc.time,
      turn: doc.kind === 'message' ? doc.turn : undefined,
      stepId: doc.kind === 'message' ? doc.stepId : undefined,
      score: row.score,
    };
  }

  private unavailablePage(
    reason: GlobalSearchUnavailableReason,
    detail?: string,
    snapshot?: SearchHostSnapshot,
  ): GlobalSearchPage {
    return {
      items: [],
      hasMore: false,
      pageToken: undefined,
      incomplete: undefined,
      indexState: {
        state: 'unavailable',
        indexedSessions: snapshot?.indexedSessions ?? 0,
        totalSessions: snapshot !== undefined ? Math.max(snapshot.totalSessions, this.summaries.size) : this.summaries.size,
        documents: snapshot?.documents ?? 0,
        stale: true,
        reason,
        degraded: detail ?? this.lastRefreshError?.message,
      },
      unavailable: true,
      source: 'index',
    };
  }

  retryIndexer(): void {
    if (this.sqliteDisabled || this.disposed) return;
    this.searchHost.retryIndexer();
    this.requestSync();
  }

  async reindex(): Promise<{ sessions: number; documents: number }> {
    if (this.sqliteDisabled || this.disposed) throw new GlobalSearchError('index_unavailable', 'Search index is disabled or closed');
    this.reindexing = true;
    try {
      await this.syncPromise?.catch(() => {});
      const sessions = await this.listAllSessions();
      this.allSummaries = new Map(sessions.map((summary) => [summary.id, summary]));
      this.privateSessions.clear();
      for (const summary of sessions) if (summary.private === true) this.privateSessions.add(summary.id);
      const indexable = sessions.filter((summary) => summary.private !== true);
      this.summaries = new Map(indexable.map((summary) => [summary.id, summary]));
      this.sessionSourceMtimes = await this.readSessionSourceMtimes(sessions);
      this.lastSourceScanAt = Date.now();
      this.lastFullSessionScanAt = Date.now();
      this.inventoryDirty = false;
      this.ensureSourceWatcher();
      const stats = await this.searchHost.reindex(indexable.map((summary) => this.toSyncInput(summary)));
      this.lastRefreshError = null;
      return stats;
    } catch (error) {
      this.lastRefreshError = { at: Date.now(), message: errorMessage(error) };
      throw error;
    } finally {
      this.reindexing = false;
      this.requestSync();
    }
  }

  async status(): Promise<{
    sessions: number;
    documents: number;
    lastIndexedAt: number | null;
    generation: number;
    degraded?: string;
    lifecycle: SearchLifecycleReport;
    indexer?: SearchHostSnapshot;
  }> {
    if (this.disposed) return { sessions: 0, documents: 0, lastIndexedAt: null, generation: 0,
      lifecycle: this.lifecycleReport() };
    this.requestSync();
    const indexer = this.searchHost.snapshot();
    return { sessions: indexer.indexedSessions, documents: indexer.documents,
      lastIndexedAt: null, generation: 0, indexer, degraded: indexer.degraded ?? this.lastRefreshError?.message,
      lifecycle: this.lifecycleReport() };
  }

  lifecycleReport(): SearchLifecycleReport {
    if (this.disposed) return { state: this.drainSettled ? 'stopped' : 'closing' };
    const snapshot = this.searchHost.snapshot();
    return this.sqliteDisabled ? { state: 'degraded', detail: 'disabled' } :
      { state: snapshot.state === 'ready' || snapshot.state === 'readonly' ? 'ready' :
        snapshot.state === 'unavailable' ? 'degraded' : 'building', detail: snapshot.reason };
  }
}

async function sessionSourceMtime(sessionDir: string): Promise<number> {
  for (const path of [join(sessionDir, 'state.json'), join(sessionDir, 'session-meta', 'state.json')]) {
    try {
      return (await stat(path)).mtimeMs;
    } catch {
    }
  }
  try {
    return (await stat(sessionDir)).isDirectory() ? 0 : -1;
  } catch {
    return -1;
  }
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  results.length = values.length;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= values.length) return;
        results[index] = await operation(values[index]!);
      }
    }),
  );
  return results;
}

function compareSessionRecency(left: SessionSummary, right: SessionSummary): number {
  if (left.updatedAt !== right.updatedAt) return left.updatedAt - right.updatedAt;
  return left.id.localeCompare(right.id);
}

registerScopedService(
  LifecycleScope.App,
  IGlobalSearchService,
  GlobalSearchService,
  ScopeActivation.OnDemand,
  'globalSearch',
);
