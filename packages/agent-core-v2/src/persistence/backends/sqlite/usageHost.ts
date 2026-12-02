import { Worker } from 'node:worker_threads';
import { isSharedPointerCage, RESOURCE_DEFAULTS, SHARED_POINTER_CAGE_WORKER_IDLE_MS, workerResourceLimits } from '#/_base/node/resourceDefaults';
import { closeWorkerWithTimeout, WORKER_CLOSE_TIMEOUT_MS } from '#/_base/node/workerClose';
import { reportUnexpectedWorkerFailure, workerErrorFields } from '#/_base/node/workerDiagnostics';
import { resolveWorkerEntry } from '#/_base/node/workerEntry';
import { usageReadModelWorkerEntry, type UsageStoreOperation, type UsageStoreRequest, type UsageStoreResponse } from './usageProtocol';

interface Pending {
  readonly operation: UsageStoreOperation;
  readonly priority: boolean;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
  readonly cancellation?: Int32Array;
  readonly abort?: () => void;
  watchdog?: ReturnType<typeof setTimeout>;
  requestWatchdog?: ReturnType<typeof setTimeout>;
}

const MAX_PRIORITY_BURST = 4;
const USAGE_WORKER_REQUEST_TIMEOUT_MS = 30_000;

function isPriorityOperation(operation: UsageStoreOperation): boolean {
  return operation.type === 'setSessionPrivacy' || operation.type === 'isPrivateSession' || operation.type === 'privateSessions';
}

export class UsageReadModelWorker {
  private readonly worker: Worker;
  private readonly priorityWaiting: Pending[] = [];
  private readonly waiting: Pending[] = [];
  private priorityStreak = 0;
  private active?: Pending;
  private serial = 0;
  private stopped = false;
  private closing?: Promise<void>;
  private readonly exited: Promise<void>;
  private readonly writable: boolean;
  private readonly requestTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private idleRetired = false;

  constructor(
    database: string,
    writable: boolean,
    requestTimeoutMs = USAGE_WORKER_REQUEST_TIMEOUT_MS,
    idleTimeoutMs = !writable && isSharedPointerCage() ? SHARED_POINTER_CAGE_WORKER_IDLE_MS : 0,
  ) {
    this.writable = writable;
    this.requestTimeoutMs = requestTimeoutMs;
    this.idleTimeoutMs = writable ? 0 : idleTimeoutMs;
    const entry = resolveWorkerEntry(import.meta.url, './usageEntry.ts', 'usage-read-model-worker.mjs', {
      configuredEntry: usageReadModelWorkerEntry(),
      unavailableMessage: 'Usage read-model worker asset is unavailable',
    });
    const workerName = writable ? 'kiki-usage-writer' : 'kiki-usage-reader';
    this.worker = new Worker(entry, { name: workerName, workerData: { database, writable }, execArgv: entry.pathname.endsWith('.ts') ? ['--experimental-transform-types', '--disable-warning=ExperimentalWarning'] : [], resourceLimits: workerResourceLimits(RESOURCE_DEFAULTS.workerHeapMb) });
    const threadId = this.worker.threadId;
    this.worker.unref();
    this.exited = new Promise((resolve) => { this.worker.once('exit', () => resolve()); });
    this.worker.on('message', (response: UsageStoreResponse) => {
      if (this.active === undefined || response.id !== this.serial) return;
      const pending = this.active;
      this.active = undefined;
      this.release(pending);
      if ('error' in response) pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code, committed: response.error.committed }));
      else pending.resolve(response.result);
      this.pump();
    });
    this.worker.on('error', (error) => {
      if (!this.stopped && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'error', worker: workerName, threadId, ...workerErrorFields(error) });
      }
      this.fail(error);
    });
    this.worker.on('exit', (code) => {
      this.clearIdleTimer();
      if (code !== 0 && !this.stopped && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'exit', worker: workerName, threadId, code });
      }
      if (this.active !== undefined || this.priorityWaiting.length > 0 || this.waiting.length > 0) this.fail(new Error(`Usage worker exited (${code})`));
      this.stopped = true;
    });
    this.armIdleTimer();
  }
  get isStopped(): boolean { return this.stopped; }
  get isClosing(): boolean { return this.closing !== undefined; }
  get isIdleRetired(): boolean { return this.idleRetired; }
  request<T>(operation: UsageStoreOperation, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.stopped || this.closing !== undefined) return Promise.reject(new Error('Usage worker closed'));
    const queue = isPriorityOperation(operation) ? this.priorityWaiting : this.waiting;
    if (queue.length >= RESOURCE_DEFAULTS.workerQueue) return Promise.reject(Object.assign(new Error('Usage queue full; retry'), { code: 'usage.busy' }));
    return this.enqueue(operation, signal);
  }
  private enqueue<T>(operation: UsageStoreOperation, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const priority = isPriorityOperation(operation);
      const queue = priority ? this.priorityWaiting : this.waiting;
      const cancellation = signal === undefined ? undefined : new Int32Array(new SharedArrayBuffer(4));
      const abort = signal === undefined ? undefined : (): void => {
        const index = queue.indexOf(pending);
        if (index >= 0) { queue.splice(index, 1); this.release(pending); reject(signal.reason); }
        else if (this.active === pending) {
          Atomics.store(cancellation!, 0, 1);
          if (!this.writable) pending.watchdog ??= setTimeout(() => this.fail(signal.reason), 100);
        }
      };
      const pending: Pending = { operation, priority, signal, cancellation, abort, resolve: (value) => resolve(value as T), reject };
      signal?.addEventListener('abort', abort!, { once: true });
      this.clearIdleTimer();
      queue.push(pending);
      this.pump();
    });
  }
  private release(pending: Pending): void {
    if (pending.abort !== undefined) pending.signal?.removeEventListener('abort', pending.abort);
    if (pending.watchdog !== undefined) clearTimeout(pending.watchdog);
    if (pending.requestWatchdog !== undefined) clearTimeout(pending.requestWatchdog);
  }
  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }
  private armIdleTimer(): void {
    if (
      this.writable ||
      this.idleTimeoutMs <= 0 ||
      this.idleTimer !== undefined ||
      this.stopped ||
      this.closing !== undefined ||
      this.active !== undefined ||
      this.waiting.length > 0 ||
      this.priorityWaiting.length > 0
    ) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (
        !this.writable &&
        !this.stopped &&
        this.closing === undefined &&
        this.active === undefined &&
        this.waiting.length === 0 &&
        this.priorityWaiting.length === 0
      ) {
        this.idleRetired = true;
        void this.close();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }
  private pump(): void {
    if (this.stopped || this.active !== undefined) return;
    const takePriority = this.priorityWaiting.length > 0 &&
      (this.waiting.length === 0 || this.priorityStreak < MAX_PRIORITY_BURST);
    const pending = takePriority ? this.priorityWaiting.shift() : this.waiting.shift() ?? this.priorityWaiting.shift();
    if (pending === undefined) {
      if (this.closing === undefined) {
        this.worker.unref();
        this.armIdleTimer();
      }
      return;
    }
    this.clearIdleTimer();
    this.priorityStreak = pending.priority ? this.priorityStreak + 1 : 0;
    this.active = pending;
    this.worker.ref();
    if (pending.operation.type !== 'close' && Number.isFinite(this.requestTimeoutMs) && this.requestTimeoutMs > 0) {
      pending.requestWatchdog = setTimeout(() => {
        if (this.active === pending) {
          this.fail(new Error(`Usage worker request timed out after ${this.requestTimeoutMs}ms (${pending.operation.type})`));
        }
      }, this.requestTimeoutMs);
      pending.requestWatchdog.unref?.();
    }
    try { this.worker.postMessage({ id: ++this.serial, operation: pending.operation, cancellation: pending.cancellation?.buffer as SharedArrayBuffer | undefined } satisfies UsageStoreRequest); }
    catch (error) { this.fail(error); }
  }
  close(timeoutMs = WORKER_CLOSE_TIMEOUT_MS): Promise<void> {
    this.clearIdleTimer();
    if (this.closing !== undefined) return this.closing;
    if (this.stopped) return this.exited;
    const drain = this.enqueue<void>({ type: 'close' });
    this.closing = closeWorkerWithTimeout(this.worker, drain, this.exited, timeoutMs);
    return this.closing;
  }
  private fail(error: unknown): void {
    this.clearIdleTimer();
    this.stopped = true;
    for (const pending of [this.active, ...this.priorityWaiting, ...this.waiting]) {
      if (pending === undefined) continue;
      this.release(pending);
      const writing = ['apply', 'applyBatch', 'catalog', 'maintain', 'abandon', 'invalidate', 'settleRetained', 'setSessionPrivacy'].includes(pending.operation.type);
      pending.reject(writing ? Object.assign(new Error('Usage worker stopped; reconcile persisted source progress before retry', { cause: error }), { committed: pending === this.active ? undefined : false }) : error);
    }
    this.active = undefined;
    this.priorityWaiting.length = 0;
    this.waiting.length = 0;
    void this.worker.terminate();
  }
}
