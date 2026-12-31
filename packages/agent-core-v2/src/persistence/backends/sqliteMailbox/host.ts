import { Worker } from 'node:worker_threads';
import { RESOURCE_DEFAULTS, workerResourceLimits } from '#/_base/node/resourceDefaults';
import { closeWorkerWithTimeout, WORKER_CLOSE_TIMEOUT_MS } from '#/_base/node/workerClose';
import { reportUnexpectedWorkerFailure, workerErrorFields } from '#/_base/node/workerDiagnostics';
import { resolveWorkerEntry } from '#/_base/node/workerEntry';

import { MAILBOX_QUEUE_FULL, mailboxWorkerEntry, type MailboxOperation, type MailboxRequest, type MailboxResponse } from './protocol';

const MAILBOX_MAX_WAITING = RESOURCE_DEFAULTS.workerQueue;
export const MAILBOX_WORKER_REQUEST_TIMEOUT_MS = 30_000;
export class MailboxWorkerTimeoutError extends Error {}

interface Pending {
  readonly operation: MailboxOperation;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly signal?: AbortSignal;
  readonly cancellation?: Int32Array;
  readonly abort?: () => void;
  watchdog?: ReturnType<typeof setTimeout>;
}

export class MailboxWorker {
  private readonly worker: Worker;
  private readonly waiting: Pending[] = [];
  private active?: Pending;
  private serial = 0;
  private stopped = false;
  private closing?: Promise<void>;
  private readonly exited: Promise<void>;
  private readonly requestTimeoutMs: number;

  get isStopped(): boolean { return this.stopped; }

  constructor(
    database: string,
    create: boolean,
    readOnly: boolean,
    requestTimeoutMs = MAILBOX_WORKER_REQUEST_TIMEOUT_MS,
  ) {
    this.requestTimeoutMs = requestTimeoutMs;
    const entry = resolveWorkerEntry(import.meta.url, './entry.ts', 'mailbox-worker.mjs', {
      configuredEntry: mailboxWorkerEntry(),
      unavailableMessage: 'Canonical mailbox SQLite worker asset is unavailable',
    });
    this.worker = new Worker(entry, {
      name: 'kiki-canonical-mailbox', workerData: { database, create, readOnly },
      execArgv: [],
      resourceLimits: workerResourceLimits(RESOURCE_DEFAULTS.workerHeapMb),
    });
    const threadId = this.worker.threadId;
    this.worker.unref();
    this.exited = new Promise((resolve) => { this.worker.once('exit', () => resolve()); });
    this.worker.on('message', (response: MailboxResponse) => {
      const pending = this.active;
      if (pending === undefined || response.id !== this.serial) return;
      this.active = undefined;
      this.release(pending);
      if ('error' in response) pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code, committed: response.error.committed }));
      else pending.resolve(response.result);
      this.pump();
    });
    this.worker.on('error', (error) => {
      if (!this.stopped && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'error', worker: 'kiki-canonical-mailbox', threadId, ...workerErrorFields(error) });
      }
      this.fail(error);
    });
    this.worker.on('exit', (code) => {
      if (code !== 0 && !this.stopped && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'exit', worker: 'kiki-canonical-mailbox', threadId, code });
      }
      if (this.active !== undefined || this.waiting.length > 0) this.fail(new Error(`Canonical mailbox worker exited (${code})`));
      this.stopped = true;
    });
  }

  request<T>(operation: MailboxOperation, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.stopped || this.closing !== undefined) return Promise.reject(new Error('Canonical mailbox worker closed; reopen and reconcile the request receipt'));
    if (this.waiting.length >= MAILBOX_MAX_WAITING) return Promise.reject(Object.assign(new Error('Canonical mailbox queue full; request was not dispatched'), { code: MAILBOX_QUEUE_FULL, committed: false }));
    return this.enqueue<T>(operation, signal);
  }

  private enqueue<T>(operation: MailboxOperation, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const cancellation = signal === undefined ? undefined : new Int32Array(new SharedArrayBuffer(4));
      const abort = signal === undefined ? undefined : (): void => {
        const index = this.waiting.indexOf(pending);
        if (index >= 0) { this.waiting.splice(index, 1); this.release(pending); reject(signal.reason); }
        else if (this.active === pending) Atomics.store(cancellation!, 0, 1);
      };
      const pending: Pending = { operation, signal, cancellation, abort, resolve: (value) => resolve(value as T), reject };
      signal?.addEventListener('abort', abort!, { once: true });
      this.waiting.push(pending);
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
    const pending = this.waiting.shift();
    if (pending === undefined) { if (this.closing === undefined) this.worker.unref(); return; }
    this.active = pending;
    this.worker.ref();
    if (pending.operation.type !== 'close' && Number.isFinite(this.requestTimeoutMs) && this.requestTimeoutMs > 0) {
      pending.watchdog = setTimeout(() => {
        if (this.active === pending) {
          this.fail(new MailboxWorkerTimeoutError(`Canonical mailbox worker request timed out after ${this.requestTimeoutMs}ms (${pending.operation.type})`));
        }
      }, this.requestTimeoutMs);
      pending.watchdog.unref?.();
    }
    try { this.worker.postMessage({ id: ++this.serial, operation: pending.operation, cancellation: pending.cancellation?.buffer as SharedArrayBuffer | undefined } satisfies MailboxRequest); }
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
      if (pending === undefined) continue;
      this.release(pending);
      if (pending === this.active && pending.operation.type === 'quick_check') {
        pending.reject(error);
        continue;
      }
      pending.reject(Object.assign(new Error(`${error.message}; ${pending === this.active ? 'outcome unknown; reopen and read the persisted request receipt' : 'request was not dispatched'}`, { cause: error }), { committed: pending === this.active ? undefined : false }));
    }
    this.active = undefined;
    this.waiting.length = 0;
    void this.worker.terminate();
  }
}
