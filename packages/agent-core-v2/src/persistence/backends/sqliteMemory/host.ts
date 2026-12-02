import { Worker } from 'node:worker_threads';
import { RESOURCE_DEFAULTS, workerResourceLimits } from '#/_base/node/resourceDefaults';
import { closeWorkerWithTimeout, WORKER_CLOSE_TIMEOUT_MS } from '#/_base/node/workerClose';
import { reportUnexpectedWorkerFailure, workerErrorFields } from '#/_base/node/workerDiagnostics';
import { resolveWorkerEntry } from '#/_base/node/workerEntry';
import { memoryWorkerEntry, type MemoryOperation, type MemoryRequest, type MemoryResponse } from './protocol';

export const MEMORY_WORKER_REQUEST_TIMEOUT_MS = 30_000;

interface Pending {
  readonly operation: MemoryOperation;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  watchdog?: ReturnType<typeof setTimeout>;
}
export class MemoryWorker {
  private readonly worker: Worker;
  private readonly waiting: Pending[] = [];
  private active?: Pending;
  private serial = 0;
  private stopped = false;
  private closing?: Promise<void>;
  private readonly exited: Promise<void>;
  private readonly requestTimeoutMs: number;
  get isStopped(): boolean { return this.stopped; }
  constructor(database: string, requestTimeoutMs = MEMORY_WORKER_REQUEST_TIMEOUT_MS) {
    this.requestTimeoutMs = requestTimeoutMs;
    const entry = resolveWorkerEntry(import.meta.url, './entry.ts', 'memory-worker.mjs', {
      configuredEntry: memoryWorkerEntry(),
      unavailableMessage: 'Memory SQLite worker asset is unavailable',
    });
    this.worker = new Worker(entry, { name: 'kiki-memory', workerData: { database }, execArgv: entry.pathname.endsWith('.ts') ? ['--experimental-transform-types', '--disable-warning=ExperimentalWarning'] : [], resourceLimits: workerResourceLimits(RESOURCE_DEFAULTS.workerHeapMb) });
    const threadId = this.worker.threadId;
    this.worker.unref();
    this.exited = new Promise((resolve) => { this.worker.once('exit', () => { resolve(); }); });
    this.worker.on('message', (response: MemoryResponse) => {
      const pending = this.active;
      if (pending === undefined || response.id !== this.serial) return;
      this.active = undefined;
      if (pending.watchdog !== undefined) clearTimeout(pending.watchdog);
      if ('error' in response) pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code, committed: response.error.committed }));
      else pending.resolve(response.result);
      this.pump();
    });
    this.worker.on('error', (error) => {
      if (!this.stopped && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'error', worker: 'kiki-memory', threadId, ...workerErrorFields(error) });
      }
      this.fail(error);
    });
    this.worker.on('exit', (code) => {
      if (code !== 0 && !this.stopped && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'exit', worker: 'kiki-memory', threadId, code });
      }
      this.stopped = true;
      if (this.active !== undefined || this.waiting.length > 0) this.fail(new Error(`Memory worker exited (${code})`));
    });
  }
  request<T>(operation: MemoryOperation): Promise<T> {
    if (this.stopped || this.closing !== undefined) return Promise.reject(new Error('Memory worker closed; reopen and reconcile the operation receipt'));
    if (this.waiting.length >= RESOURCE_DEFAULTS.workerQueue) return Promise.reject(Object.assign(new Error('Memory queue full'), { committed: false }));
    return this.enqueue(operation);
  }
  private enqueue<T>(operation: MemoryOperation): Promise<T> {
    return new Promise<T>((resolve, reject) => { this.waiting.push({ operation, resolve: (value) => { resolve(value as T); }, reject }); this.pump(); });
  }
  private pump(): void {
    if (this.active !== undefined || this.stopped) return;
    const pending = this.waiting.shift();
    if (pending === undefined) { if (this.closing === undefined) this.worker.unref(); return; }
    this.active = pending;
    this.worker.ref();
    if (pending.operation.type !== 'close' && Number.isFinite(this.requestTimeoutMs) && this.requestTimeoutMs > 0) {
      pending.watchdog = setTimeout(() => {
        if (this.active === pending) {
          this.fail(new Error(`Memory worker request timed out after ${this.requestTimeoutMs}ms (${pending.operation.type})`));
        }
      }, this.requestTimeoutMs);
      pending.watchdog.unref?.();
    }
    try { this.worker.postMessage({ id: ++this.serial, operation: pending.operation } satisfies MemoryRequest, []); }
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
    for (const pending of [this.active, ...this.waiting]) {
      if (pending !== undefined) {
        if (pending.watchdog !== undefined) clearTimeout(pending.watchdog);
        pending.reject(Object.assign(new Error(`${error.message}; ${pending === this.active ? 'outcome unknown; reopen and read the persisted operation receipt' : 'request was not dispatched'}`, { cause: error }), { committed: pending === this.active ? undefined : false }));
      }
    }
    this.active = undefined;
    this.waiting.length = 0;
    void this.worker.terminate();
  }
}
