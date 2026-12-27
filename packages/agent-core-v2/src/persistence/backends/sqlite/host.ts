import { Worker } from 'node:worker_threads';
import { RESOURCE_DEFAULTS, workerResourceLimits } from '#/_base/node/resourceDefaults';
import { closeWorkerWithTimeout, WORKER_CLOSE_TIMEOUT_MS } from '#/_base/node/workerClose';
import { reportUnexpectedWorkerFailure, workerErrorFields } from '#/_base/node/workerDiagnostics';
import { resolveWorkerEntry } from '#/_base/node/workerEntry';
import {
  queryStoreOperationCollectionCategory,
  queryStoreWorkerEntry,
  type QueryStoreCollectionCategory,
  type StoreOperation,
  type StoreRequest,
  type StoreResponse,
} from './protocol';
import { QueryStoreBusyError } from '#/persistence/interface/queryStore';

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly operation: StoreOperation;
  readonly priority: boolean;
  readonly queuedAt: number;
  readonly signal?: AbortSignal;
  readonly cancellation?: Int32Array;
  readonly abort?: () => void;
  watchdog?: ReturnType<typeof setTimeout>;
  dispatchedAt?: number;
  statKey?: string;
}

interface OperationStatAccumulator {
  readonly operation: StoreOperation['type'];
  readonly collection: QueryStoreCollectionCategory;
  count: number;
  errors: number;
  waitMs: number;
  execMs: number;
  maxWaitMs: number;
  maxExecMs: number;
}

export interface QueryStoreWorkerStat {
  readonly operation: StoreOperation['type'];
  readonly collection: QueryStoreCollectionCategory;
  readonly count: number;
  readonly errors: number;
  readonly waitMs: number;
  readonly execMs: number;
  readonly maxWaitMs: number;
  readonly maxExecMs: number;
}

const MAX_PRIORITY_BURST = 4;
export const SQLITE_WORKER_REQUEST_TIMEOUT_MS = 30_000;

function isPriorityRead(operation: StoreOperation): boolean {
  return operation.type === 'get' && operation.priority === true;
}

function isWriteOperation(operation: StoreOperation): boolean {
  return operation.type === 'batch' || operation.type === 'drop' || operation.type === 'index';
}

export class QueryStoreWorker {
  private readonly worker: Worker;
  private readonly priorityWaiting: Pending[] = [];
  private readonly waiting: Pending[] = [];
  private priorityStreak = 0;
  private active?: Pending;
  private serial = 0;
  private stopped = false;
  private timedOut = false;
  private closing?: Promise<void>;
  private readonly exited: Promise<void>;
  private readonly requestTimeoutMs: number;
  private readonly operationStats = new Map<string, OperationStatAccumulator>();

  constructor(database: string, requestTimeoutMs = SQLITE_WORKER_REQUEST_TIMEOUT_MS) {
    this.requestTimeoutMs = requestTimeoutMs;
    const entry = resolveWorkerEntry(import.meta.url, './entry.ts', 'query-store-worker.mjs', {
      configuredEntry: queryStoreWorkerEntry(),
      unavailableMessage: 'Query-store SQLite worker asset is unavailable',
    });
    this.worker = new Worker(entry, {
      name: 'kiki-query-store', workerData: { database },
      execArgv: entry.pathname.endsWith('.ts') ? ['--experimental-transform-types', '--disable-warning=ExperimentalWarning'] : [],
      resourceLimits: workerResourceLimits(RESOURCE_DEFAULTS.workerHeapMb),
    });
    const threadId = this.worker.threadId;
    this.worker.unref();
    this.exited = new Promise((resolve) => { this.worker.once('exit', () => resolve()); });
    this.worker.on('message', (response: StoreResponse) => {
      const pending = this.active;
      if (pending === undefined || response.id !== this.serial) return;
      const receivedAt = performance.now();
      this.active = undefined;
      this.release(pending);
      this.recordStat(pending, response, receivedAt);
      if ('error' in response) pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code, errcode: response.error.errcode, committed: response.error.committed }));
      else pending.resolve(response.result);
      this.pump();
    });
    this.worker.on('error', (error) => {
      if (!this.stopped && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'error', worker: 'kiki-query-store', threadId, ...workerErrorFields(error) });
      }
      this.fail(error);
    });
    this.worker.on('exit', (code) => {
      if (code !== 0 && !this.stopped && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'exit', worker: 'kiki-query-store', threadId, code });
      }
      if (this.active !== undefined || this.priorityWaiting.length > 0 || this.waiting.length > 0) this.fail(new Error(`Query store worker exited (${code})`));
      this.stopped = true;
    });
  }

  request<T>(operation: StoreOperation, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.stopped || this.closing !== undefined) {
      const error = new Error('Query store worker closed');
      return Promise.reject(this.timedOut && !isWriteOperation(operation) ? Object.assign(error, { code: 'query_store.busy' }) : error);
    }
    const queue = isPriorityRead(operation) ? this.priorityWaiting : this.waiting;
    if (queue.length >= RESOURCE_DEFAULTS.workerQueue) return Promise.reject(new QueryStoreBusyError());
    return this.enqueue<T>(operation, signal);
  }

  get isStopped(): boolean { return this.stopped; }

  stats(): readonly QueryStoreWorkerStat[] {
    return [...this.operationStats.values()]
      .map((stat) => ({ ...stat }))
      .toSorted((left, right) => `${left.operation}:${left.collection}`.localeCompare(`${right.operation}:${right.collection}`));
  }

  private recordStat(pending: Pending, response: StoreResponse, receivedAt: number): void {
    const key = pending.statKey;
    if (key === undefined) return;
    const stat = this.operationStats.get(key);
    if (stat === undefined) return;
    const timing = response.timing;
    const dispatchedAt = pending.dispatchedAt ?? receivedAt;
    const hostWaitMs = Math.max(0, dispatchedAt - pending.queuedAt);
    const workerWaitMs = timing === undefined ? 0 : Math.max(0, timing.waitMs);
    const waitMs = hostWaitMs + workerWaitMs;
    const execMs = timing === undefined ? Math.max(0, receivedAt - dispatchedAt) : Math.max(0, timing.execMs);
    stat.waitMs += waitMs;
    stat.execMs += execMs;
    if (waitMs > stat.maxWaitMs) stat.maxWaitMs = waitMs;
    if (execMs > stat.maxExecMs) stat.maxExecMs = execMs;
    if ('error' in response) stat.errors += 1;
  }

  private enqueue<T>(operation: StoreOperation, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const priority = isPriorityRead(operation);
      const queue = priority ? this.priorityWaiting : this.waiting;
      const cancellation = signal === undefined ? undefined : new Int32Array(new SharedArrayBuffer(4));
      const abort = signal === undefined ? undefined : (): void => {
        const index = queue.indexOf(pending);
        if (index >= 0) { queue.splice(index, 1); this.release(pending); reject(signal.reason); }
        else if (this.active === pending) Atomics.store(cancellation!, 0, 1);
      };
      const pending: Pending = { operation, priority, queuedAt: performance.now(), signal, cancellation, abort, resolve: (value) => resolve(value as T), reject };
      signal?.addEventListener('abort', abort!, { once: true });
      queue.push(pending);
      this.pump();
    });
  }

  private release(pending: Pending): void {
    if (pending.abort !== undefined) pending.signal?.removeEventListener('abort', pending.abort);
    if (pending.watchdog !== undefined) {
      clearTimeout(pending.watchdog);
      pending.watchdog = undefined;
    }
  }

  private pump(): void {
    if (this.active !== undefined || this.stopped) return;
    const takePriority = this.priorityWaiting.length > 0 &&
      (this.waiting.length === 0 || this.priorityStreak < MAX_PRIORITY_BURST);
    const pending = takePriority ? this.priorityWaiting.shift() : this.waiting.shift() ?? this.priorityWaiting.shift();
    if (pending === undefined) { if (this.closing === undefined) this.worker.unref(); return; }
    this.priorityStreak = pending.priority ? this.priorityStreak + 1 : 0;
    this.active = pending;
    if (pending.operation.type !== 'close') {
      const collection = queryStoreOperationCollectionCategory(pending.operation);
      const statKey = `${pending.operation.type}:${collection}`;
      pending.statKey = statKey;
      pending.dispatchedAt = performance.now();
      const existing = this.operationStats.get(statKey);
      if (existing === undefined) {
        this.operationStats.set(statKey, {
          operation: pending.operation.type,
          collection,
          count: 1,
          errors: 0,
          waitMs: 0,
          execMs: 0,
          maxWaitMs: 0,
          maxExecMs: 0,
        });
      } else {
        existing.count += 1;
      }
    }
    this.worker.ref();
    if (pending.operation.type !== 'close' && Number.isFinite(this.requestTimeoutMs) && this.requestTimeoutMs > 0) {
      pending.watchdog = setTimeout(() => {
        if (this.active === pending) {
          this.timedOut = true;
          this.fail(Object.assign(
            new Error(`Query store worker request timed out after ${this.requestTimeoutMs}ms (${pending.operation.type})`),
            { code: 'query_store.busy' },
          ));
        }
      }, this.requestTimeoutMs);
      pending.watchdog.unref?.();
    }
    try { this.worker.postMessage({ id: ++this.serial, operation: pending.operation, cancellation: pending.cancellation?.buffer as SharedArrayBuffer | undefined } satisfies StoreRequest); }
    catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
  }

  close(timeoutMs = WORKER_CLOSE_TIMEOUT_MS): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    if (this.stopped) return this.exited;
    const drain = this.enqueue<void>({ type: 'close' });
    this.closing = closeWorkerWithTimeout(this.worker, drain, this.exited, timeoutMs);
    return this.closing;
  }

  private fail(error: Error): void {
    this.stopped = true;
    if (this.active?.statKey !== undefined) {
      this.recordStat(this.active, { id: this.serial, error: { message: error.message } }, performance.now());
    }
    for (const pending of [this.active, ...this.priorityWaiting, ...this.waiting]) {
      if (pending === undefined) continue;
      this.release(pending);
      const writing = isWriteOperation(pending.operation);
      pending.reject(writing ? Object.assign(new Error(`${error.message}${pending === this.active ? '; write outcome must be reconciled from source' : '; write was not dispatched'}`, { cause: error }), { committed: pending === this.active ? undefined : false }) : error);
    }
    this.active = undefined;
    this.priorityWaiting.length = 0;
    this.waiting.length = 0;
    void this.worker.terminate();
  }
}
