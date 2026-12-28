import { channel } from 'node:diagnostics_channel';
import { availableParallelism } from 'node:os';
import { Worker, type Transferable } from 'node:worker_threads';
import type { CpuRequest, CpuResponse } from './protocol';
import { normalizeCpuOperationType, type CpuOperationMetrics } from './tasks';
import { fromErrorPayload } from '#/_base/errors/serialize';
import { isSharedPointerCage, RESOURCE_DEFAULTS, SHARED_POINTER_CAGE_WORKER_IDLE_MS, workerResourceLimits } from '#/_base/node/resourceDefaults';
import { reportUnexpectedWorkerFailure, workerErrorFields } from '#/_base/node/workerDiagnostics';

const cpuOpChannel = channel('kiki.cpu-worker.operation');

/** Privacy-safe per-operation-type aggregate telemetry collected by `CpuWorkerPool`. */
export interface CpuOperationStats {
  readonly type: string;
  readonly count: number;
  readonly okCount: number;
  readonly errorCount: number;
  readonly cancelledCount: number;
  readonly totalQueueWaitMs: number;
  readonly maxQueueWaitMs: number;
  readonly totalWallMs: number;
  readonly maxWallMs: number;
  readonly totalCpuUs: number;
  readonly totalBytes: number;
  readonly totalHeapDeltaBytes: number;
  readonly maxHeapDeltaBytes: number;
}

interface MutableCpuOperationStats {
  count: number;
  okCount: number;
  errorCount: number;
  cancelledCount: number;
  totalQueueWaitMs: number;
  maxQueueWaitMs: number;
  totalWallMs: number;
  maxWallMs: number;
  totalCpuUs: number;
  totalBytes: number;
  totalHeapDeltaBytes: number;
  maxHeapDeltaBytes: number;
}

function operationTypeOf(operation: unknown): string {
  if (operation !== null && typeof operation === 'object' && 'type' in operation) {
    return normalizeCpuOperationType((operation as { readonly type?: unknown }).type);
  }
  return 'unknown';
}

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const HARD_TERMINATE_GRACE_MS = 5_000;
const DEFAULT_BOOT_TIMEOUT_MS = 15_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const WARM_WORKER_FLOOR = 1;

export interface CpuPoolOptions {
  readonly maxWorkers?: number;
  readonly maxQueue?: number;
  readonly maxQueuedBytes?: number;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly bootTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly warmWorkers?: number;
  readonly maxRetainedHeapBytes?: number;
}

export interface CpuRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly transferList?: readonly Transferable[];
  readonly bytes?: number;
  readonly priority?: 'high' | 'normal' | 'low';
}

export class CpuWorkerError extends Error {
  constructor(readonly code: 'CPU_QUEUE_FULL' | 'CPU_TIMEOUT' | 'CPU_WORKER_EXIT' | 'CPU_POOL_CLOSED', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CpuWorkerError';
  }
}

interface Pending {
  readonly id: number;
  readonly operation: unknown;
  readonly operationType: string;
  readonly options: CpuRequestOptions;
  readonly bytes: number;
  readonly enqueuedAt: number;
  dispatchedAt?: number;
  readonly deadlineAt: number;
  readonly cancellation: SharedArrayBuffer;
  readonly cancelFlag: Int32Array;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
  abort?: () => void;
}

interface DrainingCancel {
  readonly id: number;
  readonly deadlineAt: number;
  timer?: ReturnType<typeof setTimeout>;
  readonly hardTimeout: boolean;
  readonly priority?: CpuRequestOptions['priority'];
  waitingForDetachSlot: boolean;
}

interface DetachedDraining {
  readonly worker: Worker;
  readonly id: number;
  readonly exited: Promise<void>;
  closeTimer?: ReturnType<typeof setTimeout>;
  retiring?: Promise<number>;
}

interface Slot {
  worker?: Worker;
  ready?: boolean;
  active?: Pending;
  drainingCancel?: DrainingCancel;
  retiring?: Promise<number>;
  exited?: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  checkHeapOnIdle?: boolean;
  bootTimer?: ReturnType<typeof setTimeout>;
}

export class CpuWorkerPool {
  readonly size: number;
  readonly maxLowConcurrency: number;
  private readonly slots: Slot[] = [];
  private readonly detachedDraining: DetachedDraining[] = [];
  private readonly retiringExits = new Set<Promise<void>>();
  private readonly waiting: Pending[] = [];
  private readonly highWaiting: Pending[] = [];
  private readonly lowWaiting: Pending[] = [];
  private consecutiveHigh = 0;
  private readonly maxQueue: number;
  private readonly maxQueuedBytes: number;
  private readonly maxDetachedDraining: number;
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly bootTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly warmWorkerFloor: number;
  private readonly maxRetainedHeapBytes: number;
  private queuedBytes = 0;
  private serial = 0;
  private closing?: Promise<void>;
  private readonly statsByType = new Map<string, MutableCpuOperationStats>();

  constructor(private readonly entry: URL, options: CpuPoolOptions = {}) {
    const cap = positiveInteger(options.maxWorkers ?? RESOURCE_DEFAULTS.cpuWorkers, 'maxWorkers');
    this.size = Math.max(1, Math.min(availableParallelism() - 1, cap));
    this.maxLowConcurrency = this.size > 1 ? Math.max(1, Math.floor(this.size / 2)) : 1;
    this.maxQueue = positiveInteger(options.maxQueue ?? RESOURCE_DEFAULTS.cpuQueue, 'maxQueue');
    this.maxQueuedBytes = positiveInteger(options.maxQueuedBytes ?? RESOURCE_DEFAULTS.cpuQueuedBytes, 'maxQueuedBytes');
    this.maxDetachedDraining = Math.max(2, this.size * 2);
    this.timeoutMs = positiveInteger(options.timeoutMs ?? 30_000, 'timeoutMs');
    this.idleTimeoutMs = positiveInteger(
      options.idleTimeoutMs ?? (isSharedPointerCage() ? SHARED_POINTER_CAGE_WORKER_IDLE_MS : DEFAULT_IDLE_TIMEOUT_MS),
      'idleTimeoutMs',
    );
    this.cancelGraceMs = positiveInteger(options.cancelGraceMs ?? HARD_TERMINATE_GRACE_MS, 'cancelGraceMs');
    this.bootTimeoutMs = positiveInteger(options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS, 'bootTimeoutMs');
    this.closeTimeoutMs = positiveInteger(options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS, 'closeTimeoutMs');
    const requestedWarm = options.warmWorkers === undefined ? WARM_WORKER_FLOOR : Math.max(0, Math.floor(options.warmWorkers));
    this.warmWorkerFloor = Math.min(this.size, requestedWarm);
    this.maxRetainedHeapBytes = options.maxRetainedHeapBytes === undefined
      ? defaultMaxRetainedHeapBytes()
      : nonnegativeInteger(options.maxRetainedHeapBytes, 'maxRetainedHeapBytes');
  }

  get liveWorkerCount(): number {
    let count = 0;
    for (const slot of this.slots) {
      if (slot.worker !== undefined && slot.retiring === undefined) count += 1;
    }
    return count;
  }

  warm(count = this.warmWorkerFloor): void {
    if (this.closing !== undefined) return;
    const target = Math.min(this.size, Math.max(0, Math.floor(count)));
    while (this.liveWorkerCount < target && this.slots.length < this.size) {
      const slot: Slot = {};
      this.slots.push(slot);
      try {
        const worker = this.spawn(slot);
        worker.unref();
      } catch {
        const idx = this.slots.indexOf(slot);
        if (idx >= 0) this.slots.splice(idx, 1);
        break;
      }
    }
  }

  /** Returns privacy-safe per-operation-type CPU, queue wait, byte, and heap-delta statistics. */
  operationStats(): readonly CpuOperationStats[] {
    const result: CpuOperationStats[] = [];
    for (const [type, stats] of this.statsByType) {
      result.push({ type, ...stats });
    }
    return result;
  }

  private recordOperationMetrics(
    pending: Pending,
    outcome: 'ok' | 'cancelled' | 'error',
    metrics?: CpuOperationMetrics,
    heapTotalBytes?: number,
  ): void {
    const type = normalizeCpuOperationType(metrics?.type ?? pending.operationType);
    const now = performance.now();
    const queueWaitMs = pending.dispatchedAt === undefined
      ? Math.max(0, now - pending.enqueuedAt)
      : Math.max(0, pending.dispatchedAt - pending.enqueuedAt);
    const wallMs = metrics?.wallMs ?? (pending.dispatchedAt === undefined ? 0 : Math.max(0, now - pending.dispatchedAt));
    const cpuUserUs = metrics?.cpuUserUs ?? 0;
    const cpuSystemUs = metrics?.cpuSystemUs ?? 0;
    const cpuUs = cpuUserUs + cpuSystemUs;
    const bytes = Math.max(pending.bytes, metrics?.inputBytes ?? 0);
    const heapDeltaBytes = metrics?.heapDeltaBytes ?? 0;
    let bucket = this.statsByType.get(type);
    if (bucket === undefined) {
      bucket = {
        count: 0,
        okCount: 0,
        errorCount: 0,
        cancelledCount: 0,
        totalQueueWaitMs: 0,
        maxQueueWaitMs: 0,
        totalWallMs: 0,
        maxWallMs: 0,
        totalCpuUs: 0,
        totalBytes: 0,
        totalHeapDeltaBytes: 0,
        maxHeapDeltaBytes: 0,
      };
      this.statsByType.set(type, bucket);
    }
    bucket.count += 1;
    if (outcome === 'ok') bucket.okCount += 1;
    else if (outcome === 'cancelled') bucket.cancelledCount += 1;
    else bucket.errorCount += 1;
    bucket.totalQueueWaitMs += queueWaitMs;
    if (queueWaitMs > bucket.maxQueueWaitMs) bucket.maxQueueWaitMs = queueWaitMs;
    bucket.totalWallMs += wallMs;
    if (wallMs > bucket.maxWallMs) bucket.maxWallMs = wallMs;
    bucket.totalCpuUs += cpuUs;
    bucket.totalBytes += bytes;
    bucket.totalHeapDeltaBytes += heapDeltaBytes;
    if (heapDeltaBytes > bucket.maxHeapDeltaBytes) bucket.maxHeapDeltaBytes = heapDeltaBytes;
    if (cpuOpChannel.hasSubscribers) {
      cpuOpChannel.publish({
        type,
        priority: pending.options.priority ?? 'normal',
        outcome,
        queueWaitMs,
        wallMs,
        cpuUserUs,
        cpuSystemUs,
        bytes,
        heapDeltaBytes,
        heapTotalBytes,
      });
    }
  }

  request<T>(operation: unknown, options: CpuRequestOptions = {}): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    if (this.closing !== undefined) return Promise.reject(new CpuWorkerError('CPU_POOL_CLOSED', 'CPU worker pool is closed'));
    const timeoutMs = positiveInteger(options.timeoutMs ?? this.timeoutMs, 'timeoutMs');
    const bytes = options.bytes ?? options.transferList?.reduce((sum, value) => sum + (value instanceof ArrayBuffer ? value.byteLength : 0), 0) ?? 0;
    if (!Number.isSafeInteger(bytes) || bytes < 0) return Promise.reject(new RangeError('CPU request bytes must be a nonnegative safe integer'));
    if (this.waiting.length + this.highWaiting.length + this.lowWaiting.length >= this.maxQueue || this.queuedBytes + bytes > this.maxQueuedBytes) {
      return Promise.reject(new CpuWorkerError('CPU_QUEUE_FULL', 'CPU worker queue is full; retry after active work completes'));
    }
    const cancellation = new SharedArrayBuffer(4);
    const cancelFlag = new Int32Array(cancellation);
    return new Promise<T>((resolve, reject) => {
      const enqueuedAt = performance.now();
      const deadlineAt = Date.now() + timeoutMs;
      const pending: Pending = { id: ++this.serial, operation, operationType: operationTypeOf(operation), options, bytes, enqueuedAt, deadlineAt, cancellation, cancelFlag, resolve: (value) => { resolve(value as T); }, reject };
      pending.abort = () => { this.cancel(pending, options.signal!.reason, false); };
      options.signal?.addEventListener('abort', pending.abort, { once: true });
      pending.timer = setTimeout(() => { this.cancel(pending, new CpuWorkerError('CPU_TIMEOUT', 'CPU worker request timed out'), true); }, timeoutMs);
      if (options.priority === 'high') this.highWaiting.push(pending);
      else if (options.priority === 'low') this.lowWaiting.push(pending);
      else this.waiting.push(pending);
      this.queuedBytes += bytes;
      this.pump();
    });
  }

  private activeSlotCount(): number {
    let count = 0;
    for (const slot of this.slots) {
      if (slot.active !== undefined || slot.drainingCancel !== undefined) count += 1;
    }
    return count;
  }

  private activeLowSlotCount(): number {
    let count = 0;
    for (const slot of this.slots) {
      if (slot.active?.options.priority === 'low' || slot.drainingCancel?.priority === 'low') count += 1;
    }
    return count;
  }

  private canRunLow(activeCount: number, activeLowCount: number): boolean {
    if (this.size <= 1) return activeCount === 0;
    return activeLowCount < this.maxLowConcurrency && activeCount < this.size - 1;
  }

  private hasRunnableWaiting(activeCount: number, activeLowCount: number): boolean {
    if (this.highWaiting.length > 0 || this.waiting.length > 0) return true;
    if (this.lowWaiting.length === 0) return false;
    return this.canRunLow(activeCount, activeLowCount);
  }

  private dequeueNext(allowLow: boolean): Pending | undefined {
    if (this.highWaiting.length > 0 && (this.waiting.length === 0 || this.consecutiveHigh < 4)) {
      this.consecutiveHigh += 1;
      return this.highWaiting.shift();
    }
    if (this.waiting.length > 0) {
      this.consecutiveHigh = 0;
      return this.waiting.shift();
    }
    if (this.highWaiting.length > 0) {
      this.consecutiveHigh += 1;
      return this.highWaiting.shift();
    }
    if (allowLow && this.lowWaiting.length > 0) {
      this.consecutiveHigh = 0;
      return this.lowWaiting.shift();
    }
    return undefined;
  }

  private pump(): void {
    if (this.closing !== undefined) return;
    let activeCount = this.activeSlotCount();
    let activeLowCount = this.activeLowSlotCount();
    while (this.hasRunnableWaiting(activeCount, activeLowCount)) {
      const onlyLowWaiting = this.highWaiting.length === 0 && this.waiting.length === 0 && this.lowWaiting.length > 0;
      const hasReadyWorker = this.slots.some(
        (candidate) => candidate.worker !== undefined && candidate.ready === true && candidate.retiring === undefined,
      );
      let readyIdleCount = 0;
      let slot: Slot | undefined;
      for (const candidate of this.slots) {
        if (
          candidate.worker !== undefined &&
          candidate.ready === true &&
          candidate.active === undefined &&
          candidate.drainingCancel === undefined &&
          candidate.retiring === undefined
        ) {
          readyIdleCount += 1;
          slot ??= candidate;
        }
      }
      const reserveWarmForHigh = onlyLowWaiting && this.warmWorkerFloor >= 2 && this.size >= 2 && readyIdleCount <= 1 && this.liveWorkerCount < this.size;
      if ((slot === undefined || reserveWarmForHigh) && hasReadyWorker) {
        const hasBootingWorker = this.slots.some(
          (candidate) => candidate.worker !== undefined && candidate.ready !== true && candidate.active === undefined && candidate.retiring === undefined,
        );
        if (!hasBootingWorker) {
          let warmup = this.slots.find(
            (candidate) => candidate.worker === undefined && candidate.active === undefined && candidate.drainingCancel === undefined && candidate.retiring === undefined,
          );
          if (warmup === undefined && this.slots.length < this.size) {
            warmup = {};
            this.slots.push(warmup);
          }
          if (warmup !== undefined) {
            this.clearIdleTimer(warmup);
            try {
              const worker = this.spawn(warmup);
              worker.unref();
            } catch {
              void this.retire(warmup);
            }
          }
        }
        break;
      }
      slot ??= this.slots.find((candidate) => candidate.worker !== undefined && candidate.active === undefined && candidate.drainingCancel === undefined && candidate.retiring === undefined)
        ?? this.slots.find((candidate) => candidate.active === undefined && candidate.drainingCancel === undefined && candidate.retiring === undefined);
      if (slot === undefined) {
        if (this.slots.length >= this.size) break;
        slot = {};
        this.slots.push(slot);
      }
      this.clearIdleTimer(slot);
      const pending = this.dequeueNext(this.canRunLow(activeCount, activeLowCount));
      if (pending === undefined) break;
      this.queuedBytes -= pending.bytes;
      pending.dispatchedAt = performance.now();
      slot.active = pending;
      activeCount += 1;
      if (pending.options.priority === 'low') activeLowCount += 1;
      try {
        const worker = slot.worker ?? this.spawn(slot);
        worker.ref();
        worker.postMessage({ id: pending.id, operation: pending.operation, cancellation: pending.cancellation } satisfies CpuRequest, optionsTransfer(pending.options));
      } catch (error) {
        this.settle(pending, new CpuWorkerError('CPU_WORKER_EXIT', 'CPU worker dispatch failed', { cause: error }));
        slot.active = undefined;
        activeCount -= 1;
        if (pending.options.priority === 'low') activeLowCount -= 1;
        void this.retire(slot);
      }
    }
    this.reconcileIdleTimers();
  }

  private clearIdleTimer(slot: Slot): void {
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
    }
  }

  private clearBootTimer(slot: Slot): void {
    if (slot.bootTimer !== undefined) {
      clearTimeout(slot.bootTimer);
      slot.bootTimer = undefined;
    }
  }

  private clearDrainingCancel(slot: Slot): void {
    if (slot.drainingCancel !== undefined) {
      if (slot.drainingCancel.timer !== undefined) {
        clearTimeout(slot.drainingCancel.timer);
      }
      slot.drainingCancel = undefined;
    }
  }

  private clearDetachedCloseTimer(detached: DetachedDraining): void {
    if (detached.closeTimer !== undefined) {
      clearTimeout(detached.closeTimer);
      detached.closeTimer = undefined;
    }
  }

  private trackRetiringExit(exited: Promise<void> | undefined): void {
    if (exited === undefined) return;
    this.retiringExits.add(exited);
    void exited.finally(() => {
      this.retiringExits.delete(exited);
    });
  }

  private beginDrainingCancel(slot: Slot, id: number, hardTimeout: boolean, priority?: CpuRequestOptions['priority'], deadlineAt = Date.now() + this.timeoutMs): void {
    this.clearIdleTimer(slot);
    this.clearDrainingCancel(slot);
    if (slot.worker === undefined || slot.retiring !== undefined) return;
    const timer = setTimeout(() => {
      const draining = slot.drainingCancel;
      if (draining?.id !== id) return;
      draining.timer = undefined;
      if (hardTimeout || this.closing !== undefined) {
        slot.drainingCancel = undefined;
        void this.retire(slot);
      } else if (this.detachedDraining.length < this.maxDetachedDraining) {
        this.detachDrainingSlot(slot, id, draining.deadlineAt);
      } else {
        draining.waitingForDetachSlot = true;
        const remaining = Math.max(0, draining.deadlineAt - Date.now());
        draining.timer = setTimeout(() => {
          if (slot.drainingCancel?.id !== id) return;
          slot.drainingCancel = undefined;
          void this.retire(slot);
          this.reconcileIdleTimers();
        }, remaining);
        draining.timer.unref?.();
      }
      this.reconcileIdleTimers();
    }, this.cancelGraceMs);
    timer.unref?.();
    slot.drainingCancel = { id, deadlineAt, timer, hardTimeout, priority, waitingForDetachSlot: false };
  }

  private detachDrainingSlot(slot: Slot, id: number, deadlineAt: number): void {
    const worker = slot.worker;
    const exited = slot.exited;
    if (worker === undefined || exited === undefined) return;
    this.clearIdleTimer(slot);
    this.clearDrainingCancel(slot);
    const index = this.slots.indexOf(slot);
    if (index >= 0) this.slots.splice(index, 1);
    slot.worker = undefined;
    slot.ready = undefined;
    slot.exited = undefined;
    worker.unref();
    const detached: DetachedDraining = { worker, id, exited };
    const remaining = Math.max(0, deadlineAt - Date.now());
    detached.closeTimer = setTimeout(() => {
      detached.closeTimer = undefined;
      const idx = this.detachedDraining.indexOf(detached);
      if (idx >= 0) this.detachedDraining.splice(idx, 1);
      this.retireDetached(detached);
      this.promoteWaitingDetaches();
    }, remaining);
    detached.closeTimer.unref?.();
    this.detachedDraining.push(detached);
    this.pump();
  }

  private promoteWaitingDetaches(): void {
    if (this.closing !== undefined) return;
    while (this.detachedDraining.length < this.maxDetachedDraining) {
      const candidate = this.slots.find(
        (slot) => slot.drainingCancel?.waitingForDetachSlot === true && slot.worker !== undefined && slot.retiring === undefined,
      );
      if (candidate === undefined) break;
      this.detachDrainingSlot(candidate, candidate.drainingCancel!.id, candidate.drainingCancel!.deadlineAt);
    }
  }

  private retireDetached(detached: DetachedDraining): void {
    this.clearDetachedCloseTimer(detached);
    if (detached.retiring !== undefined) return;
    this.trackRetiringExit(detached.exited);
    detached.retiring = detached.worker.terminate();
    void detached.retiring.catch(() => {});
  }

  private reconcileIdleTimers(): void {
    if (this.closing !== undefined || this.hasRunnableWaiting(this.activeSlotCount(), this.activeLowSlotCount())) {
      for (const slot of this.slots) this.clearIdleTimer(slot);
      return;
    }
    const live = this.slots.filter((slot) => slot.worker !== undefined && slot.retiring === undefined);
    let warmReserved = live.filter((slot) => slot.active !== undefined || slot.drainingCancel !== undefined).length;
    for (const slot of live) {
      if (slot.active !== undefined || slot.drainingCancel !== undefined) {
        this.clearIdleTimer(slot);
        continue;
      }
      if (warmReserved < this.warmWorkerFloor) {
        warmReserved += 1;
        if (!slot.checkHeapOnIdle) {
          this.clearIdleTimer(slot);
          continue;
        }
      }
      if (slot.idleTimer === undefined) {
        slot.idleTimer = setTimeout(() => { void this.onIdleTimeout(slot); }, this.idleTimeoutMs);
        slot.idleTimer.unref?.();
      }
    }
  }

  private async onIdleTimeout(slot: Slot): Promise<void> {
    const timer = slot.idleTimer;
    if (
      this.closing !== undefined ||
      slot.active !== undefined ||
      slot.drainingCancel !== undefined ||
      slot.worker === undefined ||
      slot.retiring !== undefined ||
      this.hasRunnableWaiting(this.activeSlotCount(), this.activeLowSlotCount())
    ) {
      this.clearIdleTimer(slot);
      this.reconcileIdleTimers();
      return;
    }
    if (this.liveWorkerCount <= this.warmWorkerFloor) {
      const worker = slot.worker;
      let overBudget = false;
      if (slot.checkHeapOnIdle) {
        try {
          const stats = await worker.getHeapStatistics();
          overBudget = stats.used_heap_size > this.maxRetainedHeapBytes;
        } catch (error) {
          if (slot.idleTimer === timer && worker.threadId !== -1) {
            reportUnexpectedWorkerFailure({ kind: 'error', worker: 'kiki-cpu', threadId: worker.threadId, ...workerErrorFields(error) });
          }
        }
        if (slot.idleTimer !== timer) return;
        slot.checkHeapOnIdle = false;
      }
      if (!overBudget) {
        this.clearIdleTimer(slot);
        return;
      }
    }
    void this.retire(slot);
    this.reconcileIdleTimers();
  }

  private spawn(slot: Slot): Worker {
    const worker = new Worker(this.entry, {
      name: 'kiki-cpu',
      execArgv: [],
      resourceLimits: workerResourceLimits(RESOURCE_DEFAULTS.workerHeapMb),
    });
    const threadId = worker.threadId;
    slot.worker = worker;
    slot.ready = undefined;
    this.clearBootTimer(slot);
    if (slot.active === undefined) {
      slot.bootTimer = setTimeout(() => {
        slot.bootTimer = undefined;
        if (slot.worker !== worker || slot.ready === true || slot.active !== undefined || slot.retiring !== undefined) return;
        void this.retire(slot);
        this.pump();
      }, this.bootTimeoutMs);
      slot.bootTimer.unref?.();
    }
    slot.exited = new Promise<void>((resolve) => {
      worker.once('exit', () => { resolve(); });
    });
    worker.on('message', (response: CpuResponse) => {
      if (!('id' in response)) {
        if (slot.worker === worker && slot.retiring === undefined) {
          this.clearBootTimer(slot);
          slot.ready = true;
          if (slot.active === undefined && slot.drainingCancel === undefined) {
            worker.unref();
          }
          this.pump();
        }
        return;
      }
      const detachedIndex = this.detachedDraining.findIndex((entry) => entry.worker === worker);
      if (detachedIndex >= 0) {
        const detached = this.detachedDraining[detachedIndex]!;
        if (response.id !== detached.id) return;
        this.detachedDraining.splice(detachedIndex, 1);
        this.retireDetached(detached);
        this.promoteWaitingDetaches();
        return;
      }
      if (slot.worker !== worker || slot.retiring !== undefined) return;
      const draining = slot.drainingCancel;
      if (draining !== undefined && response.id === draining.id) {
        this.clearDrainingCancel(slot);
        if (this.closing !== undefined) {
          void this.retire(slot);
          return;
        }
      } else {
        const pending = slot.active;
        if (pending === undefined || response.id !== pending.id) return;
        slot.active = undefined;
        if ('cancelled' in response) {
          this.recordOperationMetrics(pending, 'cancelled', response.metrics, response.heapTotalBytes);
          this.settle(pending, new DOMException('CPU operation cancelled', 'AbortError'));
        } else if ('error' in response) {
          this.recordOperationMetrics(pending, 'error', response.metrics, response.heapTotalBytes);
          this.settle(pending, response.error.payload === undefined
            ? Object.assign(new Error(response.error.message), { name: response.error.name, code: response.error.code })
            : fromErrorPayload(response.error.payload));
        } else {
          this.recordOperationMetrics(pending, 'ok', response.metrics, response.heapTotalBytes);
          this.settle(pending, undefined, response.result);
        }
      }
      slot.checkHeapOnIdle = this.maxRetainedHeapBytes > 0 && (response.heapTotalBytes ?? 0) > this.maxRetainedHeapBytes;
      worker.unref();
      this.pump();
    });
    worker.on('error', (cause) => {
      const detachedIndex = this.detachedDraining.findIndex((entry) => entry.worker === worker);
      if (detachedIndex >= 0) {
        const [detached] = this.detachedDraining.splice(detachedIndex, 1);
        if (detached!.retiring === undefined && this.closing === undefined) {
          reportUnexpectedWorkerFailure({ kind: 'error', worker: 'kiki-cpu', threadId, ...workerErrorFields(cause) });
        }
        this.retireDetached(detached!);
        this.promoteWaitingDetaches();
        return;
      }
      if (slot.worker !== worker) return;
      if (slot.retiring === undefined && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'error', worker: 'kiki-cpu', threadId, ...workerErrorFields(cause) });
      }
      this.clearBootTimer(slot);
      this.clearDrainingCancel(slot);
      if (slot.active !== undefined) this.settle(slot.active, new CpuWorkerError('CPU_WORKER_EXIT', 'CPU worker failed', { cause }));
      slot.active = undefined;
      void this.retire(slot);
      this.reconcileIdleTimers();
    });
    worker.on('exit', (code) => {
      const detachedIndex = this.detachedDraining.findIndex((entry) => entry.worker === worker);
      if (detachedIndex >= 0) {
        const [detached] = this.detachedDraining.splice(detachedIndex, 1);
        if (code !== 0 && detached!.retiring === undefined && this.closing === undefined) {
          reportUnexpectedWorkerFailure({ kind: 'exit', worker: 'kiki-cpu', threadId, code });
        }
        this.clearDetachedCloseTimer(detached!);
        this.promoteWaitingDetaches();
        return;
      }
      if (slot.worker !== worker) return;
      if (code !== 0 && slot.retiring === undefined && this.closing === undefined) {
        reportUnexpectedWorkerFailure({ kind: 'exit', worker: 'kiki-cpu', threadId, code });
      }
      this.clearIdleTimer(slot);
      this.clearBootTimer(slot);
      this.clearDrainingCancel(slot);
      if (slot.active !== undefined) this.settle(slot.active, new CpuWorkerError('CPU_WORKER_EXIT', `CPU worker exited (${code})`));
      slot.active = undefined;
      slot.worker = undefined;
      slot.ready = undefined;
      slot.retiring = undefined;
      slot.exited = undefined;
      const index = this.slots.indexOf(slot);
      if (index >= 0) this.slots.splice(index, 1);
      this.pump();
    });
    return worker;
  }

  private cancel(pending: Pending, error: unknown, hardTimeout: boolean): void {
    Atomics.store(pending.cancelFlag, 0, 1);
    const outcome = hardTimeout ? 'error' : 'cancelled';
    const highIndex = this.highWaiting.indexOf(pending);
    if (highIndex >= 0) {
      this.highWaiting.splice(highIndex, 1);
      this.queuedBytes -= pending.bytes;
      this.recordOperationMetrics(pending, outcome);
      this.settle(pending, error);
      return;
    }
    const index = this.waiting.indexOf(pending);
    if (index >= 0) {
      this.waiting.splice(index, 1);
      this.queuedBytes -= pending.bytes;
      this.recordOperationMetrics(pending, outcome);
      this.settle(pending, error);
      return;
    }
    const lowIndex = this.lowWaiting.indexOf(pending);
    if (lowIndex >= 0) {
      this.lowWaiting.splice(lowIndex, 1);
      this.queuedBytes -= pending.bytes;
      this.recordOperationMetrics(pending, outcome);
      this.settle(pending, error);
      return;
    }
    const slot = this.slots.find((candidate) => candidate.active === pending);
    if (slot === undefined) return;
    slot.active = undefined;
    this.recordOperationMetrics(pending, outcome);
    this.settle(pending, error);
    this.beginDrainingCancel(slot, pending.id, hardTimeout, pending.options.priority, pending.deadlineAt);
    this.reconcileIdleTimers();
  }

  private retire(slot: Slot): Promise<number> | undefined {
    this.clearIdleTimer(slot);
    this.clearBootTimer(slot);
    this.clearDrainingCancel(slot);
    if (slot.worker === undefined || slot.retiring !== undefined) return slot.retiring;
    this.trackRetiringExit(slot.exited);
    slot.retiring = slot.worker.terminate();
    void slot.retiring.catch(() => {});
    return slot.retiring;
  }

  private settle(pending: Pending, error?: unknown, value?: unknown): void {
    clearTimeout(pending.timer);
    pending.options.signal?.removeEventListener('abort', pending.abort!);
    if (error === undefined) pending.resolve(value);
    else pending.reject(error);
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    const error = new CpuWorkerError('CPU_POOL_CLOSED', 'CPU worker pool is closed');
    this.closing = Promise.resolve();
    for (const pending of [...this.highWaiting.splice(0), ...this.waiting.splice(0), ...this.lowWaiting.splice(0)]) {
      Atomics.store(pending.cancelFlag, 0, 1);
      this.settle(pending, error);
    }
    this.queuedBytes = 0;
    const exits: Promise<void>[] = [...this.retiringExits];
    for (const detached of Array.from(this.detachedDraining)) {
      exits.push(detached.exited);
      if (detached.retiring === undefined) {
        this.clearDetachedCloseTimer(detached);
        detached.closeTimer = setTimeout(() => {
          detached.closeTimer = undefined;
          const idx = this.detachedDraining.indexOf(detached);
          if (idx >= 0) this.detachedDraining.splice(idx, 1);
          this.retireDetached(detached);
        }, this.cancelGraceMs);
        detached.closeTimer.unref?.();
      }
    }
    for (const slot of Array.from(this.slots)) {
      this.clearIdleTimer(slot);
      if (slot.worker === undefined) continue;
      if (slot.exited !== undefined) exits.push(slot.exited);
      if (slot.active !== undefined) {
        const pending = slot.active;
        slot.active = undefined;
        Atomics.store(pending.cancelFlag, 0, 1);
        this.settle(pending, error);
        this.beginDrainingCancel(slot, pending.id, true, pending.options.priority);
      } else if (slot.drainingCancel === undefined) {
        void this.retire(slot);
      } else if (slot.drainingCancel.timer === undefined || slot.drainingCancel.waitingForDetachSlot) {
        this.beginDrainingCancel(slot, slot.drainingCancel.id, true, slot.drainingCancel.priority, Date.now() + this.cancelGraceMs);
      }
    }
    const waitBudgetMs = this.cancelGraceMs + this.closeTimeoutMs;
    this.closing = new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, waitBudgetMs);
      timer.unref?.();
      void Promise.allSettled(exits).then(done);
    });
    return this.closing;
  }
}

function optionsTransfer(options: CpuRequestOptions): Transferable[] {
  return [...(options.transferList ?? [])];
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

function nonnegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a nonnegative safe integer`);
  return value;
}

function defaultMaxRetainedHeapBytes(): number {
  const capMiB = isSharedPointerCage() ? 192 : 512;
  const targetMiB = Math.max(64, Math.min(capMiB, Math.floor(RESOURCE_DEFAULTS.workerHeapMb * 0.75)));
  return targetMiB * 1024 * 1024;
}
