import { mkdirSync } from 'node:fs';
import { readdir, readFile, unlink } from 'node:fs/promises';
import { atomicWriteJson, atomicWriteSync } from '@kiki/kaos/atomic-fs';
import { join, resolve } from 'pathe';
import { z } from 'zod';

export interface DisplayWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PersistedWindowState {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
  readonly isMaximized: boolean;
  readonly isFullScreen: boolean;
}

export interface WindowBoundsSnapshot {
  readonly bounds: DisplayWorkArea;
  readonly normalBounds: DisplayWorkArea;
  readonly isMaximized: boolean;
  readonly isFullScreen: boolean;
  readonly isHtmlFullScreen: boolean;
}

export function selectPersistedWindowState(
  snapshot: WindowBoundsSnapshot,
  preHtmlFullScreenState: PersistedWindowState | null,
): PersistedWindowState | null {
  if (snapshot.isHtmlFullScreen) {
    return preHtmlFullScreenState;
  }
  const normalBounds = snapshot.isMaximized || snapshot.isFullScreen ? snapshot.normalBounds : snapshot.bounds;
  return {
    x: normalBounds.x,
    y: normalBounds.y,
    width: normalBounds.width,
    height: normalBounds.height,
    isMaximized: snapshot.isMaximized,
    isFullScreen: snapshot.isFullScreen,
  };
}

const MIN_WINDOW_WIDTH = 960;
const MIN_WINDOW_HEIGHT = 640;
const MIN_VISIBLE_OVERLAP_X = 120;
const MIN_VISIBLE_OVERLAP_Y = 80;

const windowStateSchema = z.object({
  x: z.number().int().finite().optional(),
  y: z.number().int().finite().optional(),
  width: z.number().int().finite().min(MIN_WINDOW_WIDTH),
  height: z.number().int().finite().min(MIN_WINDOW_HEIGHT),
  isMaximized: z.boolean().optional(),
  isFullScreen: z.boolean().optional(),
});

export function windowStateFilePath(userDataDir: string): string {
  return join(userDataDir, 'window-state.json');
}

function intersectionMetrics(
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  area: DisplayWorkArea,
): { readonly width: number; readonly height: number; readonly area: number } {
  const overlapLeft = Math.max(bounds.x, area.x);
  const overlapTop = Math.max(bounds.y, area.y);
  const overlapRight = Math.min(bounds.x + bounds.width, area.x + area.width);
  const overlapBottom = Math.min(bounds.y + bounds.height, area.y + area.height);
  const width = Math.max(0, overlapRight - overlapLeft);
  const height = Math.max(0, overlapBottom - overlapTop);
  return { width, height, area: width * height };
}

function hasVisibleIntersection(
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  area: DisplayWorkArea,
): boolean {
  const overlap = intersectionMetrics(bounds, area);
  return (
    overlap.width >= Math.min(MIN_VISIBLE_OVERLAP_X, bounds.width) &&
    overlap.height >= Math.min(MIN_VISIBLE_OVERLAP_Y, bounds.height)
  );
}

function clampSizeToWorkArea(
  rawWidth: number,
  rawHeight: number,
  area: DisplayWorkArea | undefined,
): { readonly width: number; readonly height: number } {
  const maxWidth = area !== undefined ? Math.max(MIN_WINDOW_WIDTH, area.width) : rawWidth;
  const maxHeight = area !== undefined ? Math.max(MIN_WINDOW_HEIGHT, area.height) : rawHeight;
  return {
    width: Math.min(Math.max(MIN_WINDOW_WIDTH, Math.trunc(rawWidth)), maxWidth),
    height: Math.min(Math.max(MIN_WINDOW_HEIGHT, Math.trunc(rawHeight)), maxHeight),
  };
}

export function rescueWindowBounds(
  saved: PersistedWindowState | null,
  workAreas: readonly DisplayWorkArea[],
  defaults: { readonly width: number; readonly height: number },
  primaryWorkArea?: DisplayWorkArea,
): PersistedWindowState {
  const primary = primaryWorkArea ?? workAreas[0];
  const rawWidth = Math.max(MIN_WINDOW_WIDTH, Math.trunc(saved?.width ?? defaults.width));
  const rawHeight = Math.max(MIN_WINDOW_HEIGHT, Math.trunc(saved?.height ?? defaults.height));
  const isMaximized = saved?.isMaximized === true;
  const isFullScreen = saved?.isFullScreen === true;

  if (saved?.x !== undefined && saved.y !== undefined && workAreas.length > 0) {
    const rawCandidate = { x: Math.trunc(saved.x), y: Math.trunc(saved.y), width: rawWidth, height: rawHeight };
    let bestArea: DisplayWorkArea | undefined;
    let bestOverlapArea = -1;
    for (const area of workAreas) {
      if (!hasVisibleIntersection(rawCandidate, area)) continue;
      const overlap = intersectionMetrics(rawCandidate, area);
      if (overlap.area > bestOverlapArea) {
        bestOverlapArea = overlap.area;
        bestArea = area;
      }
    }
    if (bestArea !== undefined) {
      const { width, height } = clampSizeToWorkArea(rawWidth, rawHeight, bestArea);
      let x = rawCandidate.x;
      let y = rawCandidate.y;
      if (!hasVisibleIntersection({ x, y, width, height }, bestArea)) {
        x = Math.min(Math.max(x, bestArea.x), bestArea.x + Math.max(0, bestArea.width - width));
        y = Math.min(Math.max(y, bestArea.y), bestArea.y + Math.max(0, bestArea.height - height));
      }
      return {
        x,
        y,
        width,
        height,
        isMaximized,
        isFullScreen,
      };
    }
  }

  const { width, height } = clampSizeToWorkArea(rawWidth, rawHeight, primary);
  if (primary !== undefined) {
    return {
      x: Math.round(primary.x + Math.max(0, (primary.width - width) / 2)),
      y: Math.round(primary.y + Math.max(0, (primary.height - height) / 2)),
      width,
      height,
      isMaximized,
      isFullScreen,
    };
  }

  return {
    width,
    height,
    isMaximized,
    isFullScreen,
  };
}

const ORPHAN_WINDOW_STATE_TEMP_RE =
  /^window-state\.json\.(?:stage|tmp)\.(\d+)\.[0-9a-f]+(?:\.ready)?$/i;

function canonicalDirKey(userDataDir: string): string {
  const normalized = resolve(userDataDir);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isOrphanWindowStateTempFileName(
  fileName: string,
  currentPid: number = process.pid,
): boolean {
  const match = ORPHAN_WINDOW_STATE_TEMP_RE.exec(fileName);
  if (match === null) return false;
  const pid = Number.parseInt(match[1]!, 10);
  return Number.isFinite(pid) && pid !== currentPid;
}

export async function cleanupOrphanWindowStateTempFiles(
  userDataDir: string,
  currentPid: number = process.pid,
): Promise<number> {
  let entries;
  try {
    entries = await readdir(userDataDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!isOrphanWindowStateTempFileName(entry.name, currentPid)) continue;
    try {
      await unlink(join(userDataDir, entry.name));
      removed += 1;
    } catch {
      // Ignore transient lock or already-removed errors so startup is never blocked.
    }
  }
  return removed;
}

const DEFAULT_ABORT_CLEANUP_GRACE_MS = 150;
const DEFAULT_QUIT_FLUSH_TIMEOUT_MS = 1_000;

export type FlushWindowStateResult =
  | { readonly status: 'drained' }
  | { readonly status: 'failed'; readonly error: unknown }
  | { readonly status: 'timed_out'; readonly aborted: boolean; readonly error: unknown };

export type FlushWindowStateSyncResult =
  | { readonly status: 'flushed' }
  | { readonly status: 'in_flight' }
  | { readonly status: 'failed'; readonly error: unknown };

export interface FlushWindowStateOptions {
  readonly timeoutMs?: number;
  readonly abortCleanupGraceMs?: number;
}

interface WriteWaiter {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

interface DirWriteQueue {
  readonly key: string;
  readonly dirPath: string;
  scheduled: boolean;
  writing: boolean;
  pendingState: PersistedWindowState | null;
  pendingWaiters: WriteWaiter[];
  activeAbortController: AbortController | null;
  hasLastError: boolean;
  lastError: unknown;
  readonly drainPromise: Promise<void>;
  readonly resolveDrain: () => void;
}

export interface WindowStateWriterDeps {
  readonly writeJson?: (
    filePath: string,
    state: PersistedWindowState,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly writeSync?: (userDataDir: string, state: PersistedWindowState) => void;
}

function defaultWriteWindowStateJson(
  filePath: string,
  state: PersistedWindowState,
  signal?: AbortSignal,
): Promise<void> {
  return atomicWriteJson(filePath, state, {
    indent: 2,
    preserveDestinationOnError: true,
    signal,
  });
}

function defaultWriteWindowStateSync(userDataDir: string, state: PersistedWindowState): void {
  mkdirSync(userDataDir, { recursive: true });
  atomicWriteSync(windowStateFilePath(userDataDir), `${JSON.stringify(state, null, 2)}\n`);
}

function createFlushTimeoutAbortError(timeoutMs: number): Error {
  const error = new Error(`Window state flush timed out after ${timeoutMs}ms`);
  error.name = 'AbortError';
  return error;
}

export class WindowStatePersistence {
  private readonly queues = new Map<string, DirWriteQueue>();
  private readonly writeJson: (
    filePath: string,
    state: PersistedWindowState,
    signal?: AbortSignal,
  ) => Promise<void>;
  private readonly writeSyncImpl: (userDataDir: string, state: PersistedWindowState) => void;

  constructor(deps: WindowStateWriterDeps = {}) {
    this.writeJson = deps.writeJson ?? defaultWriteWindowStateJson;
    this.writeSyncImpl = deps.writeSync ?? defaultWriteWindowStateSync;
  }

  write(userDataDir: string, state: PersistedWindowState): Promise<void> {
    const key = canonicalDirKey(userDataDir);
    let queue = this.queues.get(key);
    if (queue === undefined) {
      let resolveDrain!: () => void;
      const drainPromise = new Promise<void>((resolve) => {
        resolveDrain = resolve;
      });
      queue = {
        key,
        dirPath: userDataDir,
        scheduled: false,
        writing: false,
        pendingState: null,
        pendingWaiters: [],
        activeAbortController: null,
        hasLastError: false,
        lastError: undefined,
        drainPromise,
        resolveDrain,
      };
      this.queues.set(key, queue);
    }

    queue.pendingState = state;
    const promise = new Promise<void>((resolve, reject) => {
      queue.pendingWaiters.push({ resolve, reject });
    });

    if (!queue.scheduled && !queue.writing) {
      queue.scheduled = true;
      queueMicrotask(() => {
        void this.drainQueue(key, queue);
      });
    }

    return promise;
  }

  hasInFlightWrite(userDataDir?: string): boolean {
    if (userDataDir !== undefined) {
      return this.queues.get(canonicalDirKey(userDataDir))?.writing === true;
    }
    for (const queue of this.queues.values()) {
      if (queue.writing) return true;
    }
    return false;
  }

  flushSync(userDataDir: string): FlushWindowStateSyncResult {
    const key = canonicalDirKey(userDataDir);
    const queue = this.queues.get(key);
    if (queue === undefined) return { status: 'flushed' };
    if (queue.writing) return { status: 'in_flight' };

    const stateToWrite = queue.pendingState;
    const waiters = queue.pendingWaiters;
    queue.pendingState = null;
    queue.pendingWaiters = [];
    queue.scheduled = false;
    this.queues.delete(key);

    if (stateToWrite === null) {
      queue.resolveDrain();
      return { status: 'flushed' };
    }

    try {
      this.writeSyncImpl(queue.dirPath, stateToWrite);
      for (const waiter of waiters) {
        waiter.resolve();
      }
      return { status: 'flushed' };
    } catch (error) {
      queue.hasLastError = true;
      queue.lastError = error;
      for (const waiter of waiters) {
        waiter.reject(error);
      }
      return { status: 'failed', error };
    } finally {
      queue.resolveDrain();
    }
  }

  async flush(
    userDataDir?: string,
    timeoutMsOrOptions?: number | FlushWindowStateOptions,
  ): Promise<FlushWindowStateResult> {
    const options: FlushWindowStateOptions =
      typeof timeoutMsOrOptions === 'number'
        ? { timeoutMs: timeoutMsOrOptions }
        : (timeoutMsOrOptions ?? {});
    const timeoutMs = options.timeoutMs;
    const abortCleanupGraceMs = options.abortCleanupGraceMs ?? DEFAULT_ABORT_CLEANUP_GRACE_MS;

    const collectMatchingQueues = (): DirWriteQueue[] => {
      if (userDataDir !== undefined) {
        const queue = this.queues.get(canonicalDirKey(userDataDir));
        return queue !== undefined ? [queue] : [];
      }
      return [...this.queues.values()];
    };

    const observedQueues = new Set<DirWriteQueue>();
    const drainLoop = async (): Promise<void> => {
      for (;;) {
        const active = collectMatchingQueues();
        if (active.length === 0) return;
        for (const queue of active) {
          observedQueues.add(queue);
        }
        await Promise.all(active.map((queue) => queue.drainPromise));
      }
    };

    const resolveCompletedResult = (): FlushWindowStateResult => {
      for (const queue of observedQueues) {
        if (queue.hasLastError) {
          return { status: 'failed', error: queue.lastError };
        }
      }
      return { status: 'drained' };
    };

    if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await drainLoop();
      return resolveCompletedResult();
    }

    const drainPromise = drainLoop();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        drainPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }

    if (!timedOut) {
      return resolveCompletedResult();
    }

    const abortError = createFlushTimeoutAbortError(timeoutMs);
    let aborted = false;
    for (const queue of collectMatchingQueues()) {
      if (queue.pendingState !== null) {
        const cancelledWaiters = queue.pendingWaiters;
        queue.pendingState = null;
        queue.pendingWaiters = [];
        queue.hasLastError = true;
        queue.lastError = abortError;
        aborted = true;
        for (const waiter of cancelledWaiters) {
          waiter.reject(abortError);
        }
      }
      if (queue.activeAbortController !== null) {
        aborted = true;
        queue.activeAbortController.abort(abortError);
      } else if (!queue.writing) {
        queue.scheduled = false;
        if (this.queues.get(queue.key) === queue) {
          this.queues.delete(queue.key);
        }
        queue.resolveDrain();
      }
    }

    if (abortCleanupGraceMs > 0) {
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          drainPromise,
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, abortCleanupGraceMs);
            graceTimer.unref?.();
          }),
        ]);
      } finally {
        if (graceTimer !== null) clearTimeout(graceTimer);
      }
    }

    return { status: 'timed_out', aborted, error: abortError };
  }

  private async drainQueue(key: string, queue: DirWriteQueue): Promise<void> {
    if (this.queues.get(key) !== queue) return;
    queue.scheduled = false;
    if (queue.writing) return;

    queue.writing = true;
    try {
      while (queue.pendingState !== null) {
        const stateToWrite = queue.pendingState;
        const waiters = queue.pendingWaiters;
        queue.pendingState = null;
        queue.pendingWaiters = [];

        const abortController = new AbortController();
        queue.activeAbortController = abortController;
        try {
          await this.writeJson(
            windowStateFilePath(queue.dirPath),
            stateToWrite,
            abortController.signal,
          );
          queue.hasLastError = false;
          queue.lastError = undefined;
          for (const waiter of waiters) {
            waiter.resolve();
          }
        } catch (error) {
          queue.hasLastError = true;
          queue.lastError = error;
          for (const waiter of waiters) {
            waiter.reject(error);
          }
        } finally {
          if (queue.activeAbortController === abortController) {
            queue.activeAbortController = null;
          }
        }
      }
    } finally {
      queue.writing = false;
      if (queue.pendingState !== null) {
        if (!queue.scheduled) {
          queue.scheduled = true;
          queueMicrotask(() => {
            void this.drainQueue(key, queue);
          });
        }
      } else {
        if (this.queues.get(key) === queue) {
          this.queues.delete(key);
        }
        queue.resolveDrain();
      }
    }
  }
}

export type WindowStateDiagnosticEvent =
  | 'write_failed'
  | 'sync_flush_failed'
  | 'drain_failed'
  | 'drain_timed_out';

export interface WindowStateLifecycleOptions {
  readonly userDataDir: string;
  readonly persistence?: WindowStatePersistence;
  readonly quitFlushTimeoutMs?: number;
  readonly abortCleanupGraceMs?: number;
  readonly onDiagnostic?: (event: WindowStateDiagnosticEvent, error: unknown) => void;
}

export class WindowStateLifecycle {
  private readonly userDataDir: string;
  private readonly persistence: WindowStatePersistence;
  private readonly quitFlushTimeoutMs: number;
  private readonly abortCleanupGraceMs: number;
  private readonly onDiagnostic?: (event: WindowStateDiagnosticEvent, error: unknown) => void;
  private frozen = false;
  private exitFinalizing = false;
  private lastSyncFlushError: unknown;

  constructor(options: WindowStateLifecycleOptions) {
    this.userDataDir = options.userDataDir;
    this.persistence = options.persistence ?? defaultWindowStatePersistence;
    this.quitFlushTimeoutMs = options.quitFlushTimeoutMs ?? DEFAULT_QUIT_FLUSH_TIMEOUT_MS;
    this.abortCleanupGraceMs = options.abortCleanupGraceMs ?? DEFAULT_ABORT_CLEANUP_GRACE_MS;
    this.onDiagnostic = options.onDiagnostic;
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  get isExitFinalizing(): boolean {
    return this.exitFinalizing;
  }

  persistWindowBounds(state: PersistedWindowState | null): void {
    if (this.frozen || this.exitFinalizing || state === null) return;
    void this.persistence.write(this.userDataDir, state).catch((error: unknown) => {
      if (error === this.lastSyncFlushError) return;
      if (error instanceof Error && error.name === 'AbortError') return;
      this.onDiagnostic?.('write_failed', error);
    });
  }

  beginImmediateQuit(input: {
    readonly captureFinalBounds: () => PersistedWindowState | null;
    readonly hideUi: () => void;
    readonly flushSyncAfterHide?: boolean;
  }): FlushWindowStateSyncResult | null {
    const finalBounds = this.frozen ? null : input.captureFinalBounds();
    this.frozen = true;
    input.hideUi();

    if (finalBounds !== null) {
      void this.persistence.write(this.userDataDir, finalBounds).catch((error: unknown) => {
        if (error === this.lastSyncFlushError) return;
        if (error instanceof Error && error.name === 'AbortError') return;
        this.onDiagnostic?.('write_failed', error);
      });
    }

    if (input.flushSyncAfterHide === true) {
      const syncResult = this.persistence.flushSync(this.userDataDir);
      if (syncResult.status === 'failed') {
        this.lastSyncFlushError = syncResult.error;
        this.onDiagnostic?.('sync_flush_failed', syncResult.error);
      } else if (syncResult.status === 'in_flight') {
        void this.drainBeforeExit();
      }
      return syncResult;
    }

    return null;
  }

  resetAfterAbortedUpdate(): void {
    if (!this.exitFinalizing) {
      this.frozen = false;
    }
  }

  async drainBeforeExit(): Promise<FlushWindowStateResult> {
    const result = await this.persistence.flush(this.userDataDir, {
      timeoutMs: this.quitFlushTimeoutMs,
      abortCleanupGraceMs: this.abortCleanupGraceMs,
    });
    if (result.status === 'failed') {
      this.onDiagnostic?.('drain_failed', result.error);
    } else if (result.status === 'timed_out') {
      this.onDiagnostic?.('drain_timed_out', result.error);
    }
    return result;
  }

  finalizeExit(input: { readonly hideUi: () => void; readonly exit: () => void }): void {
    if (this.exitFinalizing) return;
    this.exitFinalizing = true;
    this.frozen = true;
    input.hideUi();

    const syncResult = this.persistence.flushSync(this.userDataDir);
    if (syncResult.status === 'flushed') {
      input.exit();
      return;
    }
    if (syncResult.status === 'failed') {
      this.lastSyncFlushError = syncResult.error;
      this.onDiagnostic?.('sync_flush_failed', syncResult.error);
      input.exit();
      return;
    }
    void this.drainBeforeExit().finally(() => {
      input.exit();
    });
  }
}

const defaultWindowStatePersistence = new WindowStatePersistence();

async function readWindowStateFile(userDataDir: string): Promise<PersistedWindowState | null> {
  try {
    const raw = await readFile(windowStateFilePath(userDataDir), 'utf8');
    const parsed = windowStateSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return {
      ...(parsed.data.x !== undefined ? { x: parsed.data.x } : {}),
      ...(parsed.data.y !== undefined ? { y: parsed.data.y } : {}),
      width: parsed.data.width,
      height: parsed.data.height,
      isMaximized: parsed.data.isMaximized === true,
      isFullScreen: parsed.data.isFullScreen === true,
    };
  } catch {
    return null;
  }
}

export async function readWindowState(userDataDir: string): Promise<PersistedWindowState | null> {
  const [, state] = await Promise.all([
    cleanupOrphanWindowStateTempFiles(userDataDir),
    readWindowStateFile(userDataDir),
  ]);
  return state;
}

export function writeWindowState(
  userDataDir: string,
  state: PersistedWindowState,
): Promise<void> {
  return defaultWindowStatePersistence.write(userDataDir, state);
}

export function flushWindowState(
  userDataDir?: string,
  timeoutMsOrOptions?: number | FlushWindowStateOptions,
): Promise<FlushWindowStateResult> {
  return defaultWindowStatePersistence.flush(userDataDir, timeoutMsOrOptions);
}

export function flushWindowStateSync(userDataDir: string): FlushWindowStateSyncResult {
  return defaultWindowStatePersistence.flushSync(userDataDir);
}
