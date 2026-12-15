import { Worker } from 'node:worker_threads';
import { RESOURCE_DEFAULTS, workerResourceLimits } from '#/_base/node/resourceDefaults';
import { closeWorkerWithTimeout, WORKER_CLOSE_TIMEOUT_MS } from '#/_base/node/workerClose';
import { reportUnexpectedWorkerFailure, workerErrorFields } from '#/_base/node/workerDiagnostics';
import { resolveWorkerEntry } from '#/_base/node/workerEntry';
import { queryStoreWorkerEntry, type StoreOperation, type StoreRequest, type StoreResponse } from './protocol';
import { QueryStoreBusyError } from '#/persistence/interface/queryStore';

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly operation: StoreOperation;
  readonly priority: boolean;
  readonly signal?: AbortSignal;
  readonly cancellation?: Int32Array;
  readonly abort?: () => void;
  watchdog?: ReturnType<typeof setTimeout>;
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
      this.active = undefined;
      this.release(pending);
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
      const pending: Pending = { operation, priority, signal, cancellation, abort, resolve: (value) => resolve(value as T), reject };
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
