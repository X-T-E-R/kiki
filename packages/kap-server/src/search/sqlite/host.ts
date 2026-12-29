import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setPriority } from 'node:os';
import { safeWriteStream } from '../../lib/stdioGuard';
import { resolve, sep } from 'node:path';
import { isSea } from 'node:sea';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { isSharedPointerCage, RESOURCE_DEFAULTS, SHARED_POINTER_CAGE_WORKER_IDLE_MS, workerResourceLimits } from '@kiki/agent-core-v2/_base/node/resourceDefaults';
import { reportUnexpectedWorkerFailure, workerErrorFields } from '@kiki/agent-core-v2/_base/node/workerDiagnostics';

import { GlobalSearchError, type GlobalSearchUnavailableReason } from '../contract';
import type { NormalizedQuery, SearchBudgets } from '../match';
import type { SearchHostSnapshot } from '../searchHost';
import { uniquePendingCount } from '../sourceScan';
import type { SqliteSearchResult, SqliteSessionInput, SqliteSyncStatus } from './index';
import { INDEXER_COMMAND, MEMORY_BUDGET_EXIT, type IndexerEvent, type IndexerRequest, type QueryEvent, type QueryRequest } from './processProtocol';
import { deadlineFromMs } from './queryBudget';

export interface SqliteHostOptions {
  readonly database: string;
  readonly indexerHardMb?: number;
  readonly indexerSoftMb?: number;
  readonly indexerEntry?: string;
  readonly queryEntry?: string;
  readonly heartbeatMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly backoffMs?: readonly number[];
  readonly memoryBackoffMs?: readonly number[];
  readonly queryTimeoutMs?: number;
  readonly readerIdleTimeoutMs?: number;
  readonly indexSubagents?: boolean;
  readonly onStateChange?: (snapshot: SqliteHostSnapshot) => void;
  readonly scheduleRestart?: (callback: () => void, delay: number) => NodeJS.Timeout;
}

export type SqliteHostSnapshot = SearchHostSnapshot & {
  readonly indexerTerminal: boolean;
  readonly indexerStatus?: SqliteSyncStatus;
  readonly queryWorkers: number;
  readonly watchdogTimeouts: number;
};

const INDEXER_BACKOFF = [1000, 10_000, 60_000, 600_000];
const MEMORY_BACKOFF = [1000, 10_000, 60_000];
const QUERY_ACTIVE_SLOTS = 8;
const QUERY_WORKER_COUNT = 1;

export function seaIndexerArgs(database: string, execArgv: readonly string[]): string[] {
  return [
    ...(execArgv.some(value => /^--max[-_]old[-_]space[-_]size(?:=|$)/.test(value)) ? [`--node-options=--max-old-space-size=${RESOURCE_DEFAULTS.workerHeapMb}`] : []),
    INDEXER_COMMAND, database,
  ];
}

export function seaIndexerSelected(flag: string | undefined, runningInsideSea: boolean): boolean {
  return flag === '1' && runningInsideSea;
}

export class SqliteSearchHost {
  private child?: ChildProcess;
  private readonly readers: Worker[] = [];
  private readonly readerLoads = [0];
  private readonly bootSalt = randomUUID();
  private readonly pending = new Map<string, SqliteSessionInput>();
  private readonly targeted = new Map<string, { revision: number; session?: SqliteSessionInput; sent: boolean }>();
  private inventoryRevision = 0;
  private revision = 0;
  private inventoryToSend = false;
  private inventoryInFlight = false;
  private inventoryBatch?: {
    readonly revision: number;
    readonly sessions: readonly SqliteSessionInput[];
    offset: number;
    draining: boolean;
  };
  private targetedDraining = false;
  private readonly known = new Map<string, SqliteSessionInput>();
  private reindexRequest?: { id: number; resolve: (value: { sessions: number; documents: number }) => void;
    reject: (error: Error) => void; timer: NodeJS.Timeout };
  private rebuilding = false;
  private readonly queries = new Map<number, { resolve: (result: SqliteSearchResult) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; release: () => void }>();
  private readonly queryWaiters: Array<{ resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = [];
  private reservedQuerySlots = 0;
  private id = 0;
  private timer?: NodeJS.Timeout;
  private restart?: NodeJS.Timeout;
  private lastPong = 0;
  private retryAt = 0;
  private failures = 0;
  private memoryFailures = 0;
  private terminal = false;
  private stopped = false;
  private ready = false;
  private readonlyWriter = false;
  private reason?: GlobalSearchUnavailableReason;
  private lastError?: string;
  private rss?: number;
  private heapLimit?: number;
  private dbBytes?: number;
  private filesPending?: number;
  private lastBatchMs?: number;
  private status?: SqliteSyncStatus;
  private inflight?: string;
  private timeouts = 0;
  private readerOpening?: Promise<void>;
  private readerClosing?: Promise<void>;
  private readerIdleTimer?: NodeJS.Timeout;

  constructor(private readonly options: SqliteHostOptions) {}

  snapshot(): SqliteHostSnapshot {
    const indexedSessions = this.status?.indexedSessions ?? 0;
    const totalSessions = Math.max(indexedSessions, this.known.size);
    return { state: this.reason ? 'unavailable' : this.readonlyWriter ? 'readonly' :
      this.ready && !this.rebuilding && !this.inventoryInFlight && this.pending.size === 0 && this.targeted.size === 0 && indexedSessions >= totalSessions ? 'ready' : 'building',
      reason: this.reason, degraded: this.lastError, stale: !!this.reason || this.rebuilding || this.inventoryInFlight || this.pending.size > 0 || this.targeted.size > 0,
      indexedSessions, totalSessions, documents: this.status?.documents ?? 0,
      retryAfterMs: this.retryAt > Date.now() ? this.retryAt - Date.now() : undefined,
      indexerTerminal: this.terminal, indexerPid: this.child?.pid, indexerRss: this.rss, indexerHeapLimit: this.heapLimit, indexerStatus: this.status,
      dbBytes: this.dbBytes, filesPending: this.filesPending, lastBatchMs: this.lastBatchMs,
      inflight: this.inflight, pendingSessions: uniquePendingCount(this.pending, this.targeted),
      queryWorkers: this.readers.length, watchdogTimeouts: this.timeouts };
  }

  async open(): Promise<void> {
    if (this.stopped) throw new GlobalSearchError('index_unavailable', 'search host is closed');
    this.startIndexer();
  }

  retryIndexer(): void {
    if (this.stopped) return;
    if (this.restart) clearTimeout(this.restart);
    this.restart = undefined;
    this.retryAt = 0;
    this.failures = 0;
    this.memoryFailures = 0;
    this.terminal = false;
    this.reason = undefined;
    this.lastError = undefined;
    if (this.child?.connected) {
      this.safeSend(this.child, { type: 'retry' });
      this.flushPending();
      this.flushTargeted();
      this.options.onStateChange?.(this.snapshot());
      return;
    }
    this.startIndexer();
    this.options.onStateChange?.(this.snapshot());
  }

  private setInventory(sessions: readonly SqliteSessionInput[]): void {
    this.inventoryRevision = ++this.revision;
    this.targeted.clear();
    this.known.clear();
    this.pending.clear();
    for (const session of sessions) {
      this.known.set(session.id, session);
      if (!this.readonlyWriter) this.pending.set(session.id, session);
    }
    this.inventoryInFlight = !this.readonlyWriter;
  }

  sync(sessions: readonly SqliteSessionInput[]): void {
    if (this.stopped) return;
    this.setInventory(sessions);
    this.inventoryToSend = true;
    this.startIndexer();
    this.flushPending();
    this.flushTargeted();
    this.options.onStateChange?.(this.snapshot());
  }

  syncSession(session: SqliteSessionInput): void {
    if (this.stopped) return;
    this.known.set(session.id, session);
    this.pending.set(session.id, session);
    this.targeted.set(session.id, { revision: ++this.revision, session, sent: false });
    this.startIndexer();
    this.flushTargeted();
    this.options.onStateChange?.(this.snapshot());
  }

  retireSession(sessionId: string): void {
    if (this.stopped) return;
    this.known.delete(sessionId);
    this.pending.delete(sessionId);
    this.targeted.set(sessionId, { revision: ++this.revision, sent: false });
    this.startIndexer();
    this.flushTargeted();
    this.options.onStateChange?.(this.snapshot());
  }

  invalidateQueryCache(): void {
    for (const reader of this.readers) {
      try { reader.postMessage({ type: 'invalidate' }); } catch {}
    }
  }

  async reindex(sessions: readonly SqliteSessionInput[]): Promise<{ sessions: number; documents: number }> {
    await this.open();
    const starting = this.child;
    if (!this.ready && starting) {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error): void => {
          clearTimeout(timer);
          starting.off('message', message);
          starting.off('exit', exited);
          starting.off('error', failed);
          if (error) reject(error);
          else resolve();
        };
        const message = (event: IndexerEvent): void => {
          if (event.type === 'ready') finish();
          else if (event.type === 'error') finish(new GlobalSearchError('index_unavailable', event.message));
        };
        const exited = (): void => finish(new GlobalSearchError('index_unavailable', 'search indexer exited while opening'));
        const failed = (error: Error): void => finish(error);
        const timer = setTimeout(() => finish(new GlobalSearchError('index_unavailable', 'search indexer opening timed out')), this.options.queryTimeoutMs ?? 10_000);
        starting.on('message', message);
        starting.once('exit', exited);
        starting.once('error', failed);
      });
    }
    if (this.stopped || !this.child || !this.ready) throw new GlobalSearchError('index_unavailable', 'search indexer is unavailable');
    if (this.readonlyWriter) throw new GlobalSearchError('readonly_index', 'another process owns the search index');
    if (this.reindexRequest) throw new GlobalSearchError('index_unavailable', 'search reindex is already running');
    const child = this.child;
    const id = ++this.id;
    this.rebuilding = true;
    this.setInventory(sessions);
    this.inventoryBatch = undefined;
    this.inventoryToSend = false;
    const revision = this.inventoryRevision;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finishReindex(new Error('search reindex timed out'));
      }, 30 * 60_000);
      this.reindexRequest = { id, resolve, reject, timer };
      if (!child.connected) {
        this.finishReindex(new Error('search indexer IPC channel is closed'));
        return;
      }
      try {
        child.send({ type: 'reindex', id, revision, sessions: [...sessions] } satisfies IndexerRequest, (error) => {
          if (error) this.finishReindex(error);
        });
      } catch (error) {
        this.finishReindex(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private finishReindex(error?: Error, result?: { sessions: number; documents: number }): void {
    const request = this.reindexRequest;
    if (!request) return;
    this.reindexRequest = undefined;
    this.rebuilding = false;
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve(result!);
    if (!error) {
      this.flushPending();
      this.flushTargeted();
    }
  }

  private clearReaderIdleTimer(): void {
    if (this.readerIdleTimer !== undefined) {
      clearTimeout(this.readerIdleTimer);
      this.readerIdleTimer = undefined;
    }
  }

  private armReaderIdleTimer(): void {
    const idleMs = this.options.readerIdleTimeoutMs ?? (isSharedPointerCage() ? SHARED_POINTER_CAGE_WORKER_IDLE_MS : 0);
    if (
      idleMs <= 0 ||
      this.stopped ||
      this.readerIdleTimer !== undefined ||
      this.readerClosing !== undefined ||
      this.readerOpening !== undefined ||
      this.readers.length === 0 ||
      this.queries.size > 0 ||
      this.reservedQuerySlots > 0 ||
      this.queryWaiters.length > 0
    ) {
      return;
    }
    this.readerIdleTimer = setTimeout(() => {
      this.readerIdleTimer = undefined;
      void this.retireIdleReaders();
    }, idleMs);
    this.readerIdleTimer.unref?.();
  }

  private retireIdleReaders(): Promise<void> {
    if (
      this.stopped ||
      this.readerClosing !== undefined ||
      this.readerOpening !== undefined ||
      this.readers.length === 0 ||
      this.queries.size > 0 ||
      this.reservedQuerySlots > 0 ||
      this.queryWaiters.length > 0
    ) {
      return Promise.resolve();
    }
    const readers = this.readers.splice(0);
    this.readerLoads.fill(0);
    const closing = Promise.all(readers.map((reader) => reader.terminate())).then(() => undefined);
    this.readerClosing = closing.finally(() => {
      if (this.readerClosing === closing) this.readerClosing = undefined;
    });
    return this.readerClosing;
  }

  private releaseQuerySlot(): void {
    const waiter = this.queryWaiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      this.reservedQuerySlots++;
      waiter.resolve();
      return;
    }
    this.armReaderIdleTimer();
  }

  async search(query: NormalizedQuery, pageToken?: string, budgets?: SearchBudgets): Promise<SqliteSearchResult & { stale: boolean }> {
    await this.openReader();
    if (this.queries.size + this.reservedQuerySlots >= QUERY_ACTIVE_SLOTS || this.queryWaiters.length > 0) {
      if (this.queryWaiters.length >= RESOURCE_DEFAULTS.workerQueue) throw new GlobalSearchError('index_unavailable', 'search queue full');
      await new Promise<void>((resolve, reject) => {
        const waiter = { resolve, reject, timer: setTimeout(() => {
          this.queryWaiters.splice(this.queryWaiters.indexOf(waiter), 1);
          this.armReaderIdleTimer();
          reject(new GlobalSearchError('index_unavailable', 'search queue timed out'));
        }, this.options.queryTimeoutMs ?? 10_000) };
        this.queryWaiters.push(waiter);
      });
      this.reservedQuerySlots--;
    }
    const id = ++this.id;
    const slot = this.readerLoads.indexOf(Math.min(...this.readerLoads));
    const reader = this.readers[slot];
    if (!reader || this.stopped) throw new GlobalSearchError('index_unavailable', 'search database is unavailable');
    this.readerLoads[slot]!++;
    return new Promise((resolve, reject) => {
      const release = (): void => { this.readerLoads[slot]!--; this.releaseQuerySlot(); };
      const timer = setTimeout(() => {
        this.timeouts++;
        void this.failReader(new Error('query worker watchdog timed out'));
      }, this.options.queryTimeoutMs ?? 10_000);
      this.queries.set(id, { resolve: (value) => resolve({ ...value, stale: this.snapshot().stale }), reject, timer, release });
      const request: QueryRequest = { id, type: 'search', query, pageToken, budgets,
        deadlineAt: deadlineFromMs(budgets?.queryDeadlineMs ?? 500) };
      try { reader.postMessage(request); }
      catch (error) { clearTimeout(timer); this.queries.delete(id); release(); reject(error); }
    });
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.clearReaderIdleTimer();
    this.finishReindex(new Error('search host closed'));
    if (this.timer) clearInterval(this.timer);
    if (this.restart) clearTimeout(this.restart);
    const child = this.child;
    this.child = undefined;
    const readers = this.readers.splice(0);
    for (const request of this.queries.values()) {
      clearTimeout(request.timer);
      request.release();
      request.reject(new Error('search host closed'));
    }
    this.queries.clear();
    for (const waiter of this.queryWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('search host closed'));
    }
    await Promise.all([
      ...readers.map((reader) => reader.terminate()),
      this.readerClosing?.catch(() => undefined),
    ]);
    if (child && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        const deadline = setTimeout(() => child.kill(), 5000);
        child.once('exit', () => { clearTimeout(deadline); resolve(); });
        if (!child.connected) {
          child.kill();
          return;
        }
        try {
          child.send({ type: 'close' } satisfies IndexerRequest, (error) => { if (error) child.kill(); });
        } catch {
          child.kill();
        }
      });
    }
  }

  private startIndexer(): void {
    if (this.stopped || this.terminal || this.child || this.restart || this.retryAt > Date.now()) return;
    const sea = seaIndexerSelected(process.env['KIKI_SQLITE_INDEXER_SEA'], isSea());
    const entry = this.options.indexerEntry ?? process.env['KIKI_SQLITE_INDEXER_PATH'] ??
      fileURLToPath(new URL('./indexerDev.ts', import.meta.url));
    const source = entry.endsWith('.ts');
    const args = sea ? seaIndexerArgs(this.options.database, process.execArgv) :
      [`--max-old-space-size=${RESOURCE_DEFAULTS.workerHeapMb}`, ...(source ? ['--experimental-transform-types', '--import', 'tsx',
        '--import', new URL('./register-dev-hooks.mjs', import.meta.url).href] : []),
      entry, this.options.database];
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: `--max-old-space-size=${RESOURCE_DEFAULTS.workerHeapMb}`,
        KIKI_SEARCH_INDEXER_HARD_MB: String(this.options.indexerHardMb ?? process.env['KIKI_SEARCH_INDEXER_HARD_MB'] ?? RESOURCE_DEFAULTS.searchIndexerHardMb),
        KIKI_SEARCH_INDEXER_SOFT_MB: String(this.options.indexerSoftMb ?? process.env['KIKI_SEARCH_INDEXER_SOFT_MB'] ?? RESOURCE_DEFAULTS.searchIndexerSoftMb),
        KIKI_SEARCH_INDEX_SUBAGENTS: this.options.indexSubagents ? '1' : '0' },
    });
    this.child = child;
    child.stderr?.on('data', (data: Buffer) => { safeWriteStream(process.stderr, data); });
    try { if (child.pid) setPriority(child.pid, 10); } catch {}
    this.lastPong = Date.now();
    child.on('message', (message: IndexerEvent) => {
      if (this.child !== child) return;
      if (message.type === 'ready') {
        const promoted = this.readonlyWriter && message.writer !== false;
        this.ready = true;
        this.readonlyWriter = message.writer === false;
        if (this.readonlyWriter) { this.pending.clear(); this.inventoryInFlight = false; }
        else if (promoted) {
          for (const [id, session] of this.known) this.pending.set(id, session);
          this.inventoryToSend = this.inventoryRevision > 0;
          this.inventoryInFlight = this.inventoryToSend;
        }
        if (this.failures === 0) this.reason = undefined;
        this.retryAt = 0;
        this.flushPending();
        this.flushTargeted();
      } else if (message.type === 'heartbeat') this.lastPong = Date.now();
      else if (message.type === 'release_reader') {
        this.reason = 'corrupt_rebuilding';
        this.inventoryBatch = undefined;
        this.inventoryToSend = this.inventoryRevision > 0;
        this.inventoryInFlight = this.inventoryToSend;
        for (const [id, session] of this.known) this.pending.set(id, session);
        const released = this.failReader(new Error('search database is rebuilding'));
        void (released ?? Promise.resolve()).then(() => {
          if (this.child === child) this.safeSend(child, { type: 'reader_released' });
        });
      } else if (message.type === 'status') {
        this.rss = message.rss;
        this.heapLimit = message.heapLimit;
        this.status = message.status;
        this.dbBytes = message.dbBytes;
        this.filesPending = message.pending;
        this.lastBatchMs = message.lastBatchMs;
        this.inflight = message.inflight;
        if (message.status.state === 'wal_stuck') this.reason = 'wal_stuck';
        else if (this.reason === 'wal_stuck' ||
          (this.pending.size === 0 && this.targeted.size === 0 && this.lastError === undefined && !message.inflight && message.rss <=
            Number(this.options.indexerHardMb ?? process.env['KIKI_SEARCH_INDEXER_HARD_MB'] ?? RESOURCE_DEFAULTS.searchIndexerHardMb) * 1048576 &&
            (this.reason === 'indexer_backoff' || this.reason === 'memory_budget'))) {
          this.reason = undefined;
          this.failures = 0;
          this.memoryFailures = 0;
        }
      } else if (message.type === 'session_synced') {
        const targeted = this.targeted.get(message.sessionId);
        if (targeted?.revision !== message.revision) return;
        this.targeted.delete(message.sessionId);
        this.pending.delete(message.sessionId);
        if (message.missing) this.known.delete(message.sessionId);
        this.lastError = undefined;
        if (this.reason === 'disk_low' || this.reason === 'indexer_backoff' || this.reason === 'memory_budget') {
          this.reason = undefined;
        }
      } else if (message.type === 'synced') {
        if (message.revision !== this.inventoryRevision || this.targeted.has(message.sessionId)) return;
        this.lastError = undefined;
        if (this.reason === 'disk_low' || this.reason === 'indexer_backoff' ||
          this.reason === 'memory_budget') this.reason = undefined;
        this.pending.delete(message.sessionId);
        if (message.missing) this.known.delete(message.sessionId);
        if (this.pending.size === 0) { this.failures = 0; this.memoryFailures = 0; }
      } else if (message.type === 'inventory_synced') {
        if (message.revision === this.inventoryRevision) {
          this.inventoryInFlight = false;
          this.lastError = undefined;
        }
      } else if (message.type === 'reindexed') {
        if (this.reindexRequest?.id === message.id) this.finishReindex(
          message.error ? new Error(message.error) : undefined,
          { sessions: message.sessions, documents: message.documents });
      } else if (message.type === 'error') {
        this.lastError = message.message;
        if (message.message === 'disk_low' || message.message === 'sqlite_unavailable' || message.message === 'corrupt_rebuilding') {
          this.reason = message.message;
        } else {
          this.reason = 'indexer_backoff';
          process.stderr.write(`search indexer: ${message.message}\n`);
        }
      }
      if (message.type !== 'heartbeat') this.options.onStateChange?.(this.snapshot());
    });
    const onExit = (code: number | null, signal: string | null): void => {
      if (this.child !== child) return;
      this.child = undefined;
      this.finishReindex(new Error('search indexer exited during reindex'));
      if (this.stopped) return;
      this.inventoryToSend = this.inventoryRevision > 0;
      this.inventoryInFlight = this.inventoryToSend;
      if (this.inflight) {
        const path = resolve(this.inflight);
        for (const session of this.known.values()) {
          if (path.startsWith(`${resolve(session.dir)}${sep}`)) this.pending.set(session.id, session);
        }
      }
      this.inflight = undefined;
      this.inventoryBatch = undefined;
      this.targetedDraining = false;
      for (const work of this.targeted.values()) work.sent = false;
      this.ready = false;
      if (this.reason === 'sqlite_unavailable' || this.reason === 'disk_low') {
        this.terminal = true;
        this.options.onStateChange?.(this.snapshot());
        return;
      }
      this.failures++;
      if (code === MEMORY_BUDGET_EXIT) this.memoryFailures++;
      else this.memoryFailures = 0;
      const memory = this.memoryFailures >= 3;
      this.reason = memory ? 'memory_budget' : 'indexer_backoff';
      const schedule = memory ? this.options.memoryBackoffMs ?? MEMORY_BACKOFF : this.options.backoffMs ?? INDEXER_BACKOFF;
      const delay = schedule[Math.min(memory ? this.memoryFailures - 3 : this.failures - 1, schedule.length - 1)]!;
      const terminal = memory && this.memoryFailures >= 3 + schedule.length;
      this.terminal = terminal;
      this.retryAt = terminal ? 0 : Date.now() + delay;
      this.options.onStateChange?.(this.snapshot());
      if (code !== 0 || signal !== null) {
        reportUnexpectedWorkerFailure({
          kind: 'exit',
          worker: 'kiki-search-indexer',
          pid: child.pid,
          code,
          signal,
        });
      }
      process.stderr.write(`search indexer exited code=${code} signal=${signal} reason=${this.reason} backoffMs=${terminal ? 0 : delay}\n`);
      if (terminal) return;
      const arm = this.options.scheduleRestart ?? ((callback: () => void, wait: number) => setTimeout(callback, wait));
      this.restart = arm(() => { this.restart = undefined; this.retryAt = 0; this.startIndexer(); }, delay);
      this.restart.unref();
    };
    let spawned = false;
    child.once('spawn', () => { spawned = true; });
    child.on('error', (error) => {
      if (!spawned) {
        process.stderr.write(`search indexer spawn: ${error.message}\n`);
        onExit(null, 'spawn-error');
        return;
      }
      if (isIpcChannelClosedError(error)) return;
      process.stderr.write(`search indexer ipc error: ${error.message}\n`);
    });
    child.on('exit', onExit);
    this.timer ??= setInterval(() => {
      if (!this.child) return;
      if (Date.now() - this.lastPong > (this.options.heartbeatTimeoutMs ?? 120_000)) {
        this.child.kill();
        return;
      }
      this.safeSend(this.child, { type: 'heartbeat' });
    }, this.options.heartbeatMs ?? 15_000);
    this.timer.unref();
  }

  private safeSend(
    child: ChildProcess,
    request: IndexerRequest,
    callbacks?: { readonly onDrained?: () => void; readonly onError?: () => void },
  ): 'sent' | 'backpressure' | 'failed' {
    if (!child.connected) return 'failed';
    let callbackSettled = false;
    let callbackErrored = false;
    try {
      const flushed = child.send(request, (error) => {
        callbackSettled = true;
        if (error !== null && error !== undefined) {
          callbackErrored = true;
          callbacks?.onError?.();
          return;
        }
        callbacks?.onDrained?.();
      });
      if (callbackErrored) return 'failed';
      return flushed || callbackSettled ? 'sent' : 'backpressure';
    } catch {
      return 'failed';
    }
  }

  private flushPending(): void {
    if (!this.ready || this.readonlyWriter || !this.child || !this.child.connected || this.rebuilding) return;
    if (this.inventoryBatch === undefined) {
      if (!this.inventoryToSend) return;
      this.inventoryToSend = false;
      this.inventoryBatch = {
        revision: this.inventoryRevision,
        sessions: [...this.known.values()],
        offset: 0,
        draining: false,
      };
    } else if (this.inventoryBatch.draining) {
      return;
    } else if (this.inventoryToSend && this.inventoryBatch.revision !== this.inventoryRevision) {
      this.inventoryToSend = false;
      this.inventoryBatch = {
        revision: this.inventoryRevision,
        sessions: [...this.known.values()],
        offset: 0,
        draining: false,
      };
    }

    const batch = this.inventoryBatch;
    const child = this.child;
    const total = Math.max(1, batch.sessions.length);
    while (batch.offset < total) {
      const i = batch.offset;
      const status = this.safeSend(
        child,
        {
          type: 'sync',
          revision: batch.revision,
          first: i === 0,
          last: i + 1000 >= batch.sessions.length,
          sessions: batch.sessions.slice(i, i + 1000),
        },
        {
          onDrained: () => {
            if (this.child !== child || this.inventoryBatch !== batch) return;
            if (!batch.draining) return;
            batch.draining = false;
            this.flushPending();
          },
          onError: () => {
            if (this.child !== child) return;
            if (this.inventoryBatch === batch) this.inventoryBatch = undefined;
            this.inventoryToSend = true;
          },
        },
      );
      if (status === 'failed') {
        this.inventoryBatch = undefined;
        this.inventoryToSend = true;
        return;
      }
      batch.offset += 1000;
      if (status === 'backpressure') {
        batch.draining = true;
        return;
      }
    }
    this.inventoryBatch = undefined;
    if (this.inventoryToSend) this.flushPending();
  }

  private flushTargeted(): void {
    if (!this.ready || this.readonlyWriter || !this.child || !this.child.connected || this.rebuilding || this.targetedDraining) return;
    const child = this.child;
    for (const [sessionId, work] of this.targeted) {
      if (work.sent) continue;
      const request: IndexerRequest = work.session === undefined
        ? { type: 'retire_session', revision: work.revision, sessionId }
        : { type: 'sync_session', revision: work.revision, session: work.session };
      const status = this.safeSend(child, request, {
        onDrained: () => {
          if (this.child !== child || !this.targetedDraining) return;
          this.targetedDraining = false;
          this.flushTargeted();
        },
        onError: () => {
          if (this.child !== child) return;
          if (this.targeted.get(sessionId) === work) work.sent = false;
          this.targetedDraining = false;
        },
      });
      if (status === 'failed') return;
      work.sent = true;
      if (status === 'backpressure') {
        this.targetedDraining = true;
        return;
      }
    }
  }

  private async openReader(): Promise<void> {
    this.clearReaderIdleTimer();
    if (this.readerClosing !== undefined) await this.readerClosing;
    if (this.stopped) throw new GlobalSearchError('index_unavailable', 'search database is unavailable');
    if (this.readers.length >= QUERY_WORKER_COUNT || this.readerOpening) return this.readerOpening;
    this.readerOpening = (async () => {
      while (!this.stopped && this.readers.length < QUERY_WORKER_COUNT) await this.spawnReader();
    })().finally(() => { this.readerOpening = undefined; });
    return this.readerOpening;
  }

  private spawnReader(): Promise<void> {
    const entry = this.options.queryEntry ?? process.env['KIKI_SQLITE_QUERY_WORKER_PATH'] ??
      fileURLToPath(new URL('./queryEntry.ts', import.meta.url));
    const source = entry.endsWith('.ts');
    return new Promise<void>((resolve, reject) => {
      const worker = new Worker(pathToFileURL(entry), { name: 'kiki-search-query', workerData: { database: this.options.database, bootSalt: this.bootSalt },
        execArgv: source ? ['--experimental-transform-types', '--import', 'tsx', '--import',
          new URL('./register-dev-hooks.mjs', import.meta.url).href] : [],
        resourceLimits: workerResourceLimits(RESOURCE_DEFAULTS.workerHeapMb, 32) });
      const threadId = worker.threadId;
      let ready = false;
      let openingTimedOut = false;
      const opening = setTimeout(() => { openingTimedOut = true; void worker.terminate(); reject(new Error('query worker ready timed out')); }, 5000);
      worker.on('message', (event: QueryEvent) => {
        if (event.type === 'ready') {
          ready = true;
          clearTimeout(opening);
          if (this.stopped) { void worker.terminate(); reject(new Error('search host closed')); return; }
          this.readers.push(worker);
          resolve();
        } else if (event.type === 'result' || event.type === 'error') {
          if (event.id === 0 && event.type === 'error') {
            clearTimeout(opening);
            void worker.terminate();
            reject(new Error(event.message));
            return;
          }
          const request = this.queries.get(event.id);
          if (!request) return;
          clearTimeout(request.timer);
          this.queries.delete(event.id);
          request.release();
          if (event.type === 'result') request.resolve(event.value);
          else request.reject(event.reason === undefined ? new Error(event.message) : new GlobalSearchError(event.reason, event.message));
        }
      });
      worker.on('error', (error) => {
        clearTimeout(opening);
        if (!this.stopped && !openingTimedOut) {
          reportUnexpectedWorkerFailure({ kind: 'error', worker: 'kiki-search-query', threadId, ...workerErrorFields(error) });
        }
        reject(error);
        void this.failReader(error);
      });
      worker.on('exit', (code) => {
        clearTimeout(opening);
        const activeReader = this.readers.includes(worker);
        if (code !== 0 && !this.stopped && !openingTimedOut && (activeReader || !ready)) {
          reportUnexpectedWorkerFailure({ kind: 'exit', worker: 'kiki-search-query', threadId, code });
        }
        if (activeReader) void this.failReader(new Error(`query worker exited (${code})`));
      });
    });
  }

  private failReader(error: Error): Promise<void> {
    this.clearReaderIdleTimer();
    const readers = this.readers.splice(0);
    const exit = Promise.all(readers.map((reader) => reader.terminate())).then(() => {});
    for (const [id, request] of this.queries) {
      clearTimeout(request.timer);
      request.release();
      request.reject(error);
      this.queries.delete(id);
    }
    for (const waiter of this.queryWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    return exit;
  }
}

function isIpcChannelClosedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ERR_IPC_CHANNEL_CLOSED'
    || code === 'EPIPE'
    || code === 'ECONNRESET'
    || error.message.includes('Channel closed');
}
