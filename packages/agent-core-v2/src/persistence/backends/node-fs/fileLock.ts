import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BroadcastChannel, isMainThread, postMessageToThread, threadId, type Worker } from 'node:worker_threads';
import * as portablePath from 'pathe';

import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { queryWin32ProcessCreationFileTime } from '#/persistence/backends/node-fs/sparseFile';
import {
  isStorageError,
  StorageError,
  StorageErrors,
  type IStorageLock,
  type StorageLockOptions,
  toStorageIoError,
} from '#/persistence/interface/storage';

const storagePath = process.platform === 'win32' ? portablePath : posix;
const basename = (value: string): string => storagePath.basename(value);
const dirname = (value: string): string => storagePath.dirname(value);
const join = (...parts: string[]): string => storagePath.join(...parts);
const resolve = (...parts: string[]): string => storagePath.resolve(...parts);

interface FileLockPayload {
  readonly version: 1;
  readonly pid: number;
  readonly threadId?: number;
  readonly workerBeacon?: string;
  readonly processStartedAt: number;
  readonly token: string;
  readonly acquiredAt: number;
  readonly leaseMs: number;
  readonly owner?: Readonly<Record<string, unknown>>;
}

interface InspectedLock {
  readonly payload?: FileLockPayload;
  readonly malformedText?: string;
  readonly active: boolean;
  readonly mine: boolean;
}

export const SESSION_LOCK_SCOPE = 'session-locks';

export function sessionLockKey(scope: string): string {
  return `${createHash('sha256').update(scope).digest('hex')}.lock`;
}

export function promptIngressLockKey(scope: string): string {
  return `ingress-${createHash('sha256').update(scope).digest('hex')}.lock`;
}

const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_RENEW_INTERVAL_MS = 45_000;
const TAKEOVER_SETTLE_BASE_MS = 60;
const TAKEOVER_SETTLE_MAX_MS = 2_000;
const PROCESS_STARTED_AT = Math.floor(Date.now() - process.uptime() * 1_000);
const WINDOWS_EPOCH_OFFSET_MS = 11_644_473_600_000;
const TRANSIENT_DENIAL_RETRIES = 4;
const TRANSIENT_DENIAL_DELAY_MS = 10;
const LOCK_WAIT_BASE_MS = 25;
const LOCK_WAIT_MAX_MS = 250;
const PENDING_UNLINK_RETRY_BASE_MS = 25;
const PENDING_UNLINK_RETRY_MAX_MS = 100;
const RELEASED_TOKEN_HISTORY_MAX = 4_096;
const HARD_LINK_UNSUPPORTED_CODES = new Set(['ENOSYS', 'ENOTSUP']);

function preferDirectExclusiveCreate(): boolean {
  return process.platform === 'android';
}

function isHardLinkUnsupported(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code !== undefined && HARD_LINK_UNSUPPORTED_CODES.has(code);
}

const TRANSIENT_DENIAL_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const HELD = new Set<FileLock>();
const READER_HELD = new Set<ReaderLeaseHandle>();
const ACTIVE_THREAD_READER_TOKENS = new Set<string>();
const RELEASED_LOCAL_READER_TOKENS = new Set<string>();
const PENDING_READER_UNLINKS = new Set<string>();
const DEAD_LOCAL_THREAD_IDS = new Set<number>();
const TRACKED_WORKER_JOURNALS = new Map<number, Set<string>>();
const HOOKED_READER_WORKERS = new WeakSet<Worker>();
const readerGateDepth = new Map<string, number>();
const READER_GATE_WAIT_MS = 60_000;
const WORKER_BEACON_PROBE_TIMEOUT_MS = 250;
let exitHooked = false;
let workerProbeHooked = false;
let readerBroadcast: BroadcastChannel | undefined;
let pendingUnlinkTimer: ReturnType<typeof setTimeout> | undefined;
let pendingUnlinkDelayMs = PENDING_UNLINK_RETRY_BASE_MS;
let localWorkerBeaconPromise: Promise<string | undefined> | undefined;
let localWorkerBeaconAddress: string | undefined;
let localWorkerBeaconServer: net.Server | undefined;

interface ReaderLeaseHandle {
  releaseSync(): void;
}
let sidecarSequence = 0;

function nextSidecarSequence(): number {
  sidecarSequence += 1;
  return sidecarSequence;
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function ensureLocalWorkerBeacon(): Promise<string | undefined> {
  if (isMainThread || threadId === 0) return Promise.resolve(undefined);
  if (localWorkerBeaconAddress !== undefined) return Promise.resolve(localWorkerBeaconAddress);
  if (localWorkerBeaconPromise !== undefined) return localWorkerBeaconPromise;
  localWorkerBeaconPromise = new Promise<string | undefined>((resolveBeacon, rejectBeacon) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end();
    });
    server.unref();
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      localWorkerBeaconPromise = undefined;
      try {
        server.close();
      } catch {}
      rejectBeacon(error instanceof Error ? error : new Error(String(error)));
    };
    const succeed = (address: string): void => {
      if (settled) return;
      settled = true;
      localWorkerBeaconAddress = address;
      localWorkerBeaconServer = server;
      resolveBeacon(address);
    };
    server.once('error', (error) => fail(error));
    try {
      if (process.platform === 'win32') {
        const pipePath = `\\\\.\\pipe\\kiki-flk-${process.pid}-${threadId}-${randomUUID()}`;
        server.listen(pipePath, () => succeed(pipePath));
      } else {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (addr !== null && typeof addr === 'object' && typeof addr.port === 'number' && addr.port > 0) {
            succeed(`tcp:${addr.port}`);
          } else {
            fail(new Error('worker lock beacon failed to bind local port'));
          }
        });
      }
    } catch (error) {
      fail(error);
    }
  });
  return localWorkerBeaconPromise;
}

function probeForeignWorkerBeacon(beacon: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  let socket: net.Socket;
  if (beacon.startsWith('\\\\.\\pipe\\')) {
    socket = net.connect(beacon);
  } else if (beacon.startsWith('tcp:')) {
    const port = Number(beacon.slice(4));
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) {
      return Promise.resolve(true);
    }
    socket = net.connect({ host: '127.0.0.1', port });
  } else {
    return Promise.resolve(true);
  }
  socket.unref();
  return new Promise<boolean>((resolveProbe, rejectProbe) => {
    let settled = false;
    const cleanupAbort = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      socket.destroy();
      resolveProbe(alive);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      socket.destroy();
      rejectProbe(signal!.reason);
    };
    const timer = setTimeout(() => finish(true), WORKER_BEACON_PROBE_TIMEOUT_MS);
    timer.unref?.();
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    socket.once('connect', () => finish(true));
    socket.once('error', (err: NodeJS.ErrnoException) => {
      finish(err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED');
    });
  });
}

async function ownerProcessAlive(payload: FileLockPayload, signal?: AbortSignal, provedAt?: Map<string, number>): Promise<boolean> {
  signal?.throwIfAborted();
  if (!pidAlive(payload.pid)) return false;
  if (payload.pid === process.pid) {
    if (Math.abs(payload.processStartedAt - PROCESS_STARTED_AT) > 2_000) return false;
    const ownerThreadId = payload.threadId ?? 0;
    if (ownerThreadId === 0 || ownerThreadId === threadId) return true;
    return localWorkerThreadAlive(ownerThreadId);
  }
  let hostAlive = true;
  if (process.platform === 'win32') {
    const identity = `${payload.pid}:${payload.processStartedAt}`;
    const proved = provedAt?.get(identity);
    if (proved === undefined || Date.now() - proved >= 5_000) {
      const fileTime = await queryWin32ProcessCreationFileTime(payload.pid, signal);
      if (fileTime === 'dead') return false;
      if (fileTime === 'unknown') {
        hostAlive = pidAlive(payload.pid);
      } else {
        const startedAt = Number(fileTime) / 10_000 - WINDOWS_EPOCH_OFFSET_MS;
        if (Number.isFinite(startedAt) && startedAt >= 0 && startedAt <= Date.now() + 60_000) {
          hostAlive = Math.abs(startedAt - payload.processStartedAt) <= 2_000;
        }
        if (hostAlive && provedAt !== undefined) {
          if (provedAt.size >= 128) provedAt.delete(provedAt.keys().next().value!);
          provedAt.set(identity, Date.now());
        }
      }
    }
  }
  if (!hostAlive) return false;
  if ((payload.threadId ?? 0) > 0 && typeof payload.workerBeacon === 'string' && payload.workerBeacon.length > 0) {
    return probeForeignWorkerBeacon(payload.workerBeacon, signal);
  }
  return true;
}

function isPayload(value: unknown): value is FileLockPayload {
  if (value === null || typeof value !== 'object') return false;
  const payload = value as Partial<FileLockPayload>;
  if (
    payload.threadId !== undefined &&
    (typeof payload.threadId !== 'number' || !Number.isSafeInteger(payload.threadId) || payload.threadId < 0)
  ) {
    return false;
  }
  if (payload.workerBeacon !== undefined && typeof payload.workerBeacon !== 'string') {
    return false;
  }
  return (
    payload.version === 1 &&
    typeof payload.pid === 'number' &&
    Number.isSafeInteger(payload.pid) &&
    payload.pid > 0 &&
    typeof payload.processStartedAt === 'number' &&
    Number.isFinite(payload.processStartedAt) &&
    typeof payload.token === 'string' &&
    payload.token.length > 0 &&
    typeof payload.acquiredAt === 'number' &&
    Number.isFinite(payload.acquiredAt) &&
    typeof payload.leaseMs === 'number' &&
    Number.isFinite(payload.leaseMs) &&
    payload.leaseMs > 0
  );
}

function isTransientAccessDenial(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  if (TRANSIENT_DENIAL_CODES.has((error as NodeJS.ErrnoException).code ?? '')) return true;
  const errno = (error as { details?: { errno?: unknown } }).details?.errno;
  return typeof errno === 'string' && TRANSIENT_DENIAL_CODES.has(errno);
}

function tryUnlinkSyncComplete(filePath: string): boolean {
  try {
    fsSync.unlinkSync(filePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function recordReleasedReaderToken(token: string): void {
  if (RELEASED_LOCAL_READER_TOKENS.size >= RELEASED_TOKEN_HISTORY_MAX) {
    const oldest = RELEASED_LOCAL_READER_TOKENS.keys().next().value;
    if (oldest !== undefined) RELEASED_LOCAL_READER_TOKENS.delete(oldest);
  }
  RELEASED_LOCAL_READER_TOKENS.add(token);
}

function ensureReaderBroadcast(): BroadcastChannel {
  if (readerBroadcast !== undefined) return readerBroadcast;
  const channel = new BroadcastChannel('kiki.fileLock.readers.v1');
  channel.onmessage = (event: unknown) => {
    const data = (event as { data?: unknown })?.data;
    if (data === null || typeof data !== 'object') return;
    const msg = data as { pid?: unknown; token?: unknown; leasePath?: unknown; unlinked?: unknown };
    if (msg.pid !== process.pid || typeof msg.token !== 'string') return;
    recordReleasedReaderToken(msg.token);
    if (typeof msg.leasePath === 'string' && msg.leasePath.length > 0) {
      if (msg.unlinked === true) {
        PENDING_READER_UNLINKS.delete(msg.leasePath);
      } else {
        enqueuePendingReaderUnlink(msg.leasePath);
      }
    }
  };
  channel.unref();
  readerBroadcast = channel;
  return channel;
}

function notifyReaderLeaseReleased(token: string, leasePath: string, unlinked: boolean): void {
  recordReleasedReaderToken(token);
  try {
    ensureReaderBroadcast().postMessage({
      pid: process.pid,
      token,
      leasePath,
      unlinked,
    });
  } catch {}
}

function enqueuePendingReaderUnlink(leasePath: string): void {
  PENDING_READER_UNLINKS.add(leasePath);
  schedulePendingReaderUnlinkRetry();
}

function schedulePendingReaderUnlinkRetry(): void {
  if (PENDING_READER_UNLINKS.size === 0 || pendingUnlinkTimer !== undefined) return;
  const currentDelay = pendingUnlinkDelayMs;
  pendingUnlinkDelayMs = Math.min(PENDING_UNLINK_RETRY_MAX_MS, pendingUnlinkDelayMs * 2);
  pendingUnlinkTimer = setTimeout(() => {
    pendingUnlinkTimer = undefined;
    void flushPendingReaderUnlinks().finally(() => {
      if (PENDING_READER_UNLINKS.size > 0) {
        schedulePendingReaderUnlinkRetry();
      } else {
        pendingUnlinkDelayMs = PENDING_UNLINK_RETRY_BASE_MS;
      }
    });
  }, currentDelay);
  pendingUnlinkTimer.unref?.();
}

async function flushPendingReaderUnlinks(): Promise<void> {
  if (PENDING_READER_UNLINKS.size === 0) return;
  for (const leasePath of Array.from(PENDING_READER_UNLINKS)) {
    try {
      await unlink(leasePath);
      PENDING_READER_UNLINKS.delete(leasePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        PENDING_READER_UNLINKS.delete(leasePath);
      }
    }
  }
  if (PENDING_READER_UNLINKS.size === 0) {
    pendingUnlinkDelayMs = PENDING_UNLINK_RETRY_BASE_MS;
    if (pendingUnlinkTimer !== undefined) {
      clearTimeout(pendingUnlinkTimer);
      pendingUnlinkTimer = undefined;
    }
  }
}

function hookExit(): void {
  ensureReaderBroadcast();
  if (!workerProbeHooked) {
    workerProbeHooked = true;
    process.on('workerMessage', (msg: unknown) => {
      if (msg === null || typeof msg !== 'object') return;
      const probe = msg as { kikiReaderProbeToken?: unknown; state?: unknown };
      if (typeof probe.kikiReaderProbeToken === 'string' && probe.state instanceof Int32Array) {
        const active = ACTIVE_THREAD_READER_TOKENS.has(probe.kikiReaderProbeToken);
        Atomics.store(probe.state, 0, active ? 1 : 2);
        Atomics.notify(probe.state, 0);
      }
    });
  }
  if (exitHooked) return;
  exitHooked = true;
  const releaseHeld = (): void => {
    for (const lock of HELD) lock.releaseSync();
    for (const lease of Array.from(READER_HELD)) lease.releaseSync();
    for (const leasePath of Array.from(PENDING_READER_UNLINKS)) {
      if (tryUnlinkSyncComplete(leasePath)) PENDING_READER_UNLINKS.delete(leasePath);
    }
    if (localWorkerBeaconServer !== undefined) {
      try {
        localWorkerBeaconServer.close();
      } catch {}
      localWorkerBeaconServer = undefined;
      localWorkerBeaconAddress = undefined;
      localWorkerBeaconPromise = undefined;
    }
  };
  process.on('beforeExit', releaseHeld);
  process.on('exit', releaseHeld);
}

async function reapDeadThreadFileIfOwned(filePath: string, deadThreadId: number, retryReader: boolean): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isPayload(parsed) && parsed.pid === process.pid && parsed.threadId === deadThreadId) {
      if (retryReader) recordReleasedReaderToken(parsed.token);
      await unlink(filePath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && retryReader) {
          enqueuePendingReaderUnlink(filePath);
        }
      });
    }
  } catch {}
}

async function reapDeadThreadLeases(deadThreadId: number): Promise<void> {
  const journals = TRACKED_WORKER_JOURNALS.get(deadThreadId);
  TRACKED_WORKER_JOURNALS.delete(deadThreadId);
  if (journals === undefined) return;
  for (const resolvedJournal of journals) {
    const directory = sharedReadDirectory(resolvedJournal);
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith('.reader')) continue;
      await reapDeadThreadFileIfOwned(join(directory, name), deadThreadId, true);
    }
    const coldLockPath = `${resolvedJournal}.cold.lock`;
    const parentDir = dirname(coldLockPath);
    const watchPrefix = `${basename(coldLockPath)}.watch-`;
    const parentEntries = await readdir(parentDir).catch(() => [] as string[]);
    for (const entry of parentEntries) {
      if (!entry.startsWith(watchPrefix)) continue;
      await reapDeadThreadFileIfOwned(join(parentDir, entry), deadThreadId, false);
    }
  }
}

export function trackReaderWorkerThread(worker: Worker, journalPath?: string): void {
  const tid = worker.threadId;
  if (tid < 0) return;
  if (journalPath !== undefined && journalPath.length > 0) {
    let journals = TRACKED_WORKER_JOURNALS.get(tid);
    if (journals === undefined) {
      journals = new Set();
      TRACKED_WORKER_JOURNALS.set(tid, journals);
    }
    journals.add(resolve(journalPath));
  }
  if (HOOKED_READER_WORKERS.has(worker)) return;
  HOOKED_READER_WORKERS.add(worker);
  worker.once('exit', () => {
    DEAD_LOCAL_THREAD_IDS.add(tid);
    void reapDeadThreadLeases(tid);
  });
}

const STALE_LOCK_TMP_MAX_AGE_MS = 60_000;

/** Sweeps orphaned `.lock.tmp-*` sidecars and dead-owner `.lock.watch-*` sidecars in `directory`. */
export async function sweepLockDirectorySidecars(directory: string): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  const now = Date.now();
  for (const entry of entries) {
    const tmpIdx = entry.indexOf('.lock.tmp-');
    if (tmpIdx >= 0) {
      const sidecarPath = join(directory, entry);
      const pidToken = entry.slice(tmpIdx + '.lock.tmp-'.length).split('-')[0];
      const namedPid = Number(pidToken);
      const deadOwner = !Number.isSafeInteger(namedPid) || namedPid <= 0 || !pidAlive(namedPid);
      let stale = deadOwner;
      if (!stale) {
        const info = await stat(sidecarPath).catch(() => undefined);
        if (info !== undefined && now - info.mtimeMs >= STALE_LOCK_TMP_MAX_AGE_MS) {
          stale = true;
        }
      }
      if (stale) {
        try {
          await unlink(sidecarPath);
          removed += 1;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw error;
        }
      }
      continue;
    }
    const watchIdx = entry.indexOf('.lock.watch-');
    if (watchIdx >= 0) {
      const watchPath = join(directory, entry);
      let active = false;
      try {
        const raw = await readFile(watchPath, 'utf8');
        let payload: FileLockPayload | undefined;
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (isPayload(parsed)) payload = parsed;
        } catch {}
        if (payload !== undefined) {
          active = await ownerProcessAlive(payload);
        } else {
          const pidToken = entry.slice(watchIdx + '.lock.watch-'.length).split('-')[0];
          const namedPid = Number(pidToken);
          const info = await stat(watchPath);
          active =
            Number.isSafeInteger(namedPid) &&
            namedPid > 0 &&
            pidAlive(namedPid) &&
            now - info.mtimeMs < DEFAULT_LEASE_MS;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        active = false;
      }
      if (!active) {
        try {
          await unlink(watchPath);
          removed += 1;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw error;
        }
      }
    }
  }
  return removed;
}

/** Removes dead or corrupted session locks only when no live watch protects them. */
export async function cleanupExpiredSessionLocks(homeDir: string): Promise<number> {
  const directory = join(homeDir, SESSION_LOCK_SCOPE);
  let removed = await sweepLockDirectorySidecars(directory);
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return removed;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.lock')) continue;
    const lock = new FileLock(join(directory, entry), {}, {});
    try {
      if (await lock.reapIfDead()) removed += 1;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EACCES' && code !== 'EPERM') throw error;
    }
  }
  return removed;
}

export function sharedReadDirectory(journalPath: string): string {
  return `${resolve(journalPath)}.readers`;
}

export async function acquireSharedReadLease(journalPath: string): Promise<{ release(): Promise<void> }> {
  hookExit();
  const workerBeacon = await ensureLocalWorkerBeacon();
  await flushPendingReaderUnlinks();
  const directory = sharedReadDirectory(journalPath);
  await mkdir(directory, { recursive: true });
  const token = `${process.pid}:${threadId}:${randomUUID()}`;
  const leasePath = join(directory, `${createHash('sha256').update(token).digest('hex')}.reader`);
  const payload: FileLockPayload = {
    version: 1,
    pid: process.pid,
    threadId,
    workerBeacon,
    processStartedAt: PROCESS_STARTED_AT,
    token,
    acquiredAt: Date.now(),
    leaseMs: DEFAULT_LEASE_MS,
  };
  const tempPath = `${leasePath}.${process.pid}.${nextSidecarSequence()}.tmp`;
  await writeFile(tempPath, JSON.stringify(payload));
  try {
    await rename(tempPath, leasePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
  ACTIVE_THREAD_READER_TOKENS.add(token);
  let unlinked = false;
  const handle: ReaderLeaseHandle = {
    releaseSync: () => {
      ACTIVE_THREAD_READER_TOKENS.delete(token);
      if (unlinked) {
        READER_HELD.delete(handle);
        return;
      }
      if (tryUnlinkSyncComplete(leasePath)) {
        unlinked = true;
        PENDING_READER_UNLINKS.delete(leasePath);
        READER_HELD.delete(handle);
        notifyReaderLeaseReleased(token, leasePath, true);
      } else {
        enqueuePendingReaderUnlink(leasePath);
        notifyReaderLeaseReleased(token, leasePath, false);
      }
    },
  };
  READER_HELD.add(handle);
  const release = async (): Promise<void> => {
    ACTIVE_THREAD_READER_TOKENS.delete(token);
    if (unlinked) {
      READER_HELD.delete(handle);
      return;
    }
    for (let attempt = 0; attempt <= TRANSIENT_DENIAL_RETRIES; attempt += 1) {
      try {
        await unlink(leasePath);
        unlinked = true;
        PENDING_READER_UNLINKS.delete(leasePath);
        READER_HELD.delete(handle);
        notifyReaderLeaseReleased(token, leasePath, true);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          unlinked = true;
          PENDING_READER_UNLINKS.delete(leasePath);
          READER_HELD.delete(handle);
          notifyReaderLeaseReleased(token, leasePath, true);
          return;
        }
        if (!isTransientAccessDenial(error) || attempt === TRANSIENT_DENIAL_RETRIES) {
          enqueuePendingReaderUnlink(leasePath);
          notifyReaderLeaseReleased(token, leasePath, false);
          return;
        }
      }
      await delay(TRANSIENT_DENIAL_DELAY_MS * (attempt + 1));
    }
  };
  return { release };
}

export async function waitSharedReadIdle(journalPath: string, signal?: AbortSignal): Promise<void> {
  const directory = sharedReadDirectory(journalPath);
  const provedAt = new Map<string, number>();
  let delayMs = LOCK_WAIT_BASE_MS;
  for (;;) {
    signal?.throwIfAborted();
    await flushPendingReaderUnlinks();
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let live = false;
    let pending = false;
    for (const name of names) {
      signal?.throwIfAborted();
      if (!name.endsWith('.reader')) continue;
      const leasePath = join(directory, name);
      const alive = await sharedReaderAlive(leasePath, provedAt, signal);
      if (alive === undefined) {
        pending = true;
        continue;
      }
      if (alive) {
        live = true;
        continue;
      }
      await unlink(leasePath).catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return;
        if (isTransientAccessDenial(error)) {
          enqueuePendingReaderUnlink(leasePath);
          return;
        }
        throw error;
      });
    }
    if (!live && !pending) return;
    await delay(delayMs, undefined, { signal });
    delayMs = Math.min(LOCK_WAIT_MAX_MS, delayMs * 2);
  }
}

async function localWorkerThreadAlive(targetThreadId: number): Promise<boolean> {
  if (DEAD_LOCAL_THREAD_IDS.has(targetThreadId)) return false;
  try {
    await postMessageToThread(targetThreadId, { kikiLockProbe: 1 }, 500);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ERR_WORKER_MESSAGING_FAILED' || code === 'ERR_WORKER_NOT_RUNNING') {
      DEAD_LOCAL_THREAD_IDS.add(targetThreadId);
      return false;
    }
    return true;
  }
}

async function localThreadReaderTokenAlive(targetThreadId: number, token: string): Promise<boolean> {
  if (RELEASED_LOCAL_READER_TOKENS.has(token)) return false;
  if (targetThreadId !== 0 && DEAD_LOCAL_THREAD_IDS.has(targetThreadId)) return false;
  const state = new Int32Array(new SharedArrayBuffer(4));
  try {
    await postMessageToThread(targetThreadId, { kikiReaderProbeToken: token, state }, 500);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ERR_WORKER_MESSAGING_FAILED' || code === 'ERR_WORKER_NOT_RUNNING') {
      if (targetThreadId !== 0) DEAD_LOCAL_THREAD_IDS.add(targetThreadId);
      return false;
    }
    return !RELEASED_LOCAL_READER_TOKENS.has(token);
  }
  let observed = Atomics.load(state, 0);
  if (observed === 0) {
    const atomicsWithWaitAsync = Atomics as unknown as {
      waitAsync(
        typedArray: Int32Array,
        index: number,
        value: number,
        timeout?: number,
      ): { async: false; value: string } | { async: true; value: Promise<string> };
    };
    const waited = atomicsWithWaitAsync.waitAsync(state, 0, 0, 25);
    if (waited.async) await waited.value;
    observed = Atomics.load(state, 0);
  }
  if (observed === 2) {
    recordReleasedReaderToken(token);
    return false;
  }
  return !RELEASED_LOCAL_READER_TOKENS.has(token);
}

async function sharedReaderAlive(
  leasePath: string,
  provedAt: Map<string, number>,
  signal?: AbortSignal,
): Promise<boolean | undefined> {
  let raw: string;
  try {
    raw = await readFile(leasePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  let payload: FileLockPayload | undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isPayload(parsed)) payload = parsed;
  } catch {
    payload = undefined;
  }
  if (payload === undefined) {
    const info = await stat(leasePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (info === undefined) return false;
    return Date.now() - info.mtimeMs < 2_000 ? undefined : false;
  }
  if (!pidAlive(payload.pid)) return false;
  if (payload.pid === process.pid) {
    if (Math.abs(payload.processStartedAt - PROCESS_STARTED_AT) > 2_000) return false;
    if (RELEASED_LOCAL_READER_TOKENS.has(payload.token)) return false;
    const leaseThreadId = payload.threadId ?? 0;
    if (leaseThreadId === threadId) {
      return ACTIVE_THREAD_READER_TOKENS.has(payload.token);
    }
    return localThreadReaderTokenAlive(leaseThreadId, payload.token);
  }
  return ownerProcessAlive(payload, signal, provedAt);
}

export async function withColdReaderGate<T>(journalPath: string, body: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const id = resolve(journalPath);
  const depth = readerGateDepth.get(id) ?? 0;
  if (depth > 0) {
    readerGateDepth.set(id, depth + 1);
    try {
      return await body();
    } finally {
      const next = (readerGateDepth.get(id) ?? 1) - 1;
      if (next <= 0) readerGateDepth.delete(id);
      else readerGateDepth.set(id, next);
    }
  }
  const lock = await acquireReaderGate(`${id}.cold.lock`, signal);
  readerGateDepth.set(id, 1);
  try {
    signal?.throwIfAborted();
    return await body();
  } finally {
    readerGateDepth.delete(id);
    await lock.release();
  }
}

async function acquireReaderGate(lockPath: string, signal?: AbortSignal): Promise<IStorageLock> {
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await acquireFileLock(lockPath, { waitForMs: READER_GATE_WAIT_MS, signal });
    } catch (error) {
      if (!isStorageError(error, StorageErrors.codes.STORAGE_LOCKED)) throw error;
    }
  }
}

export async function isSessionLockActive(homeDir: string, scope: string): Promise<boolean> {
  return isFileLockActive(join(homeDir, SESSION_LOCK_SCOPE, sessionLockKey(scope)));
}

export async function isFileLockActive(path: string): Promise<boolean> {
  try {
    return await new FileLock(path, {}, {}).isActive();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

interface LocalLockQueue {
  held: boolean;
  readonly waiters: Array<() => void>;
}

const LOCAL_LOCK_QUEUES = new Map<string, LocalLockQueue>();

function localLockKey(lockPath: string): string {
  const normalized = resolve(lockPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function acquireLocalLockSlot(
  key: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<(() => void) | undefined> {
  signal?.throwIfAborted();
  let queue = LOCAL_LOCK_QUEUES.get(key);
  if (queue === undefined) {
    queue = { held: true, waiters: [] };
    LOCAL_LOCK_QUEUES.set(key, queue);
  } else if (!queue.held) {
    queue.held = true;
  } else {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    const granted = await new Promise<boolean>((resolveGrant, rejectGrant) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onWake = (): void => {
        cleanup();
        resolveGrant(true);
      };
      const onAbort = (): void => {
        cleanup();
        const idx = queue!.waiters.indexOf(onWake);
        if (idx !== -1) queue!.waiters.splice(idx, 1);
        rejectGrant(signal!.reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        const idx = queue!.waiters.indexOf(onWake);
        if (idx !== -1) queue!.waiters.splice(idx, 1);
        resolveGrant(false);
      }, remaining);
      timer.unref?.();
      queue!.waiters.push(onWake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    if (!granted) return undefined;
    if (signal?.aborted) {
      releaseLocalLockSlot(key, queue);
      signal.throwIfAborted();
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseLocalLockSlot(key, queue!);
  };
}

function releaseLocalLockSlot(key: string, queue: LocalLockQueue): void {
  const next = queue.waiters.shift();
  if (next !== undefined) {
    next();
    return;
  }
  queue.held = false;
  if (LOCAL_LOCK_QUEUES.get(key) === queue) {
    LOCAL_LOCK_QUEUES.delete(key);
  }
}

/** Acquires a renewable local-filesystem lock with atomic create and process-live watch arbitration
 *  for stale takeover. Reclaims dead or corrupted locks and releases only this instance's token.
 *  Retries an acquisition attempt when the filesystem reports a transient access denial
 *  (`EPERM`/`EACCES`/`EBUSY`), which is how Windows surfaces a concurrent release of the lock
 *  sidecars; a persistent denial is still reported as a permission failure. */
export async function acquireFileLock(
  lockPath: string,
  options: StorageLockOptions = {},
  modes: { readonly dirMode?: number; readonly fileMode?: number } = {},
): Promise<IStorageLock> {
  const lock = new FileLock(lockPath, options, modes);
  const waitForMs = Math.max(0, options.waitForMs ?? 0);
  const deadline = Date.now() + waitForMs;
  const useLocalQueue = waitForMs > 0;
  let releaseLocalSlot: (() => void) | undefined;
  let delayMs = LOCK_WAIT_BASE_MS;
  try {
    if (useLocalQueue) {
      releaseLocalSlot = await acquireLocalLockSlot(localLockKey(lockPath), deadline, options.signal);
    }
    for (;;) {
      options.signal?.throwIfAborted();
      if (releaseLocalSlot !== undefined || !useLocalQueue) {
        if (await lock.acquire()) {
          if (options.signal?.aborted) {
            await lock.release();
            releaseLocalSlot?.();
            releaseLocalSlot = undefined;
            options.signal.throwIfAborted();
          }
          if (releaseLocalSlot === undefined) return lock;
          const releaseSlot = releaseLocalSlot;
          releaseLocalSlot = undefined;
          return {
            async release(): Promise<void> {
              try {
                await lock.release();
              } finally {
                releaseSlot();
              }
            },
          };
        }
      }
      if (Date.now() >= deadline) {
        const inspected = await lock.inspectOwner();
        const sessionId = inspected?.owner?.['sessionId'];
        const ownerKind = inspected?.owner?.['kind'];
        const ownerDetails = inspected?.pid === undefined
          ? ''
          : ` (pid ${inspected.pid}, started ${formatProcessStart(inspected.processStartedAt)}, lock ${lockPath})`;
        const waitHint = typeof sessionId === 'string'
          ? '; retry with --wait-for-session <seconds>'
          : ownerKind === 'session-index'
            ? '; another kiki process is updating this KIKI_HOME; retry or use a separate KIKI_HOME'
            : '';
        throw new StorageError(
          StorageErrors.codes.STORAGE_LOCKED,
          typeof sessionId === 'string'
            ? `Session "${sessionId}" is active in another process${ownerDetails}${waitHint}`
            : ownerKind === 'session-index'
              ? `Session index is locked by another process${ownerDetails}${waitHint}`
              : ownerKind === 'memory-write'
                ? `Memory is being saved by another Kiki process${ownerDetails}; retried for ${waitForMs / 1_000}s. Retry once.`
                : `Storage is locked by another process${ownerDetails}`,
          {
            details: {
              path: lockPath,
              owner: inspected?.owner,
              pid: inspected?.pid,
              processStartedAt: inspected?.processStartedAt,
              acquiredAt: inspected?.acquiredAt,
              waitHint,
            },
          },
        );
      }
      const remainingMs = Math.max(1, deadline - Date.now());
      await delay(Math.min(delayMs, remainingMs), undefined, { signal: options.signal });
      delayMs = Math.min(LOCK_WAIT_MAX_MS, delayMs * 2);
    }
  } catch (error) {
    releaseLocalSlot?.();
    releaseLocalSlot = undefined;
    options.signal?.throwIfAborted();
    if (error instanceof StorageError) throw error;
    throw toStorageIoError(error, { path: lockPath, op: 'lock' });
  }
}

function formatProcessStart(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value)
    ? 'unknown'
    : new Date(value).toISOString();
}

class FileLock implements IStorageLock {
  private readonly leaseMs: number;
  private readonly renewIntervalMs: number;
  private readonly owner?: Readonly<Record<string, unknown>>;
  private readonly dirMode?: number;
  private readonly fileMode?: number;
  private readonly signal?: AbortSignal;
  private readonly provedAt = new Map<string, number>();
  private token = '';
  private workerBeacon: string | undefined;
  private acquiredAt = 0;
  private held = false;
  private watchPath: string | undefined;
  private renewTimer: ReturnType<typeof setInterval> | undefined;
  private serialized = Promise.resolve();

  constructor(
    private readonly lockPath: string,
    options: StorageLockOptions,
    modes: { readonly dirMode?: number; readonly fileMode?: number },
  ) {
    this.leaseMs = Math.max(1_000, options.leaseMs ?? DEFAULT_LEASE_MS);
    this.renewIntervalMs = Math.max(
      250,
      Math.min(options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS, this.leaseMs / 2),
    );
    this.owner = options.owner;
    this.signal = options.signal;
    this.dirMode = modes.dirMode;
    this.fileMode = modes.fileMode;
  }

  acquire(): Promise<boolean> {
    return this.runExclusive(() => this.acquireOnce());
  }

  release(): Promise<void> {
    return this.runExclusive(async () => {
      if (!this.held) return;
      this.stopHeartbeat();
      try {
        const current = await this.inspect();
        if (current?.mine === true) {
          await unlink(this.lockPath).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              onUnexpectedError(error);
            }
          });
        }
      } finally {
        await this.removeWatch();
        this.held = false;
        HELD.delete(this);
      }
    });
  }

  releaseSync(): void {
    if (!this.held) return;
    this.stopHeartbeat();
    try {
      const parsed = JSON.parse(fsSync.readFileSync(this.lockPath, 'utf8')) as unknown;
      if (isPayload(parsed) && parsed.token === this.token) fsSync.unlinkSync(this.lockPath);
    } catch {
    }
    if (this.watchPath !== undefined) {
      try { fsSync.unlinkSync(this.watchPath); } catch { }
      this.watchPath = undefined;
    }
    this.held = false;
    HELD.delete(this);
  }

  async inspectOwner(): Promise<FileLockPayload | undefined> {
    return (await this.inspect())?.payload;
  }

  async isActive(): Promise<boolean> {
    const current = await this.inspect();
    if (current === null) return false;
    if (current.payload !== undefined) return current.active;
    return this.hasLiveForeignWatch();
  }

  async reapIfDead(): Promise<boolean> {
    const seen = await this.inspect();
    if (seen === null || seen.active) return false;
    this.workerBeacon = await ensureLocalWorkerBeacon();
    this.token = `${process.pid}:${randomUUID()}`;
    this.acquiredAt = Date.now();
    await this.publishWatch(true);
    try {
      if (await this.hasLiveForeignWatch()) return false;
      const current = await this.inspect();
      if (
        current?.active !== false ||
        current.payload?.token !== seen.payload?.token ||
        current.malformedText !== seen.malformedText
      ) return false;
      try {
        await unlink(this.lockPath);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    } finally {
      await this.removeWatch();
    }
  }

  private async acquireOnce(): Promise<boolean> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.acquireAttempt();
      } catch (error) {
        if (attempt >= TRANSIENT_DENIAL_RETRIES || !isTransientAccessDenial(error)) throw error;
        await delay(TRANSIENT_DENIAL_DELAY_MS * (attempt + 1), undefined, { signal: this.signal });
      }
    }
  }

  private async acquireAttempt(): Promise<boolean> {
    this.signal?.throwIfAborted();
    if (this.held) return true;
    hookExit();
    this.workerBeacon = await ensureLocalWorkerBeacon();
    this.token = `${process.pid}:${threadId}:${randomUUID()}`;
    this.acquiredAt = Date.now();
    await mkdir(dirname(this.lockPath), { recursive: true, mode: this.dirMode });
    await this.publishWatch();
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        this.signal?.throwIfAborted();
        if (await this.tryCreate()) return true;
        if (attempt === 0) await this.reapDeadWatches();
        const seen = await this.inspect(this.signal);
        if (seen === null) continue;
        if (seen.active) return false;
        if (await this.takeOver()) return true;
      }
      return false;
    } finally {
      if (!this.held) await this.removeWatch();
    }
  }

  private async publishWatch(reaping = false): Promise<void> {
    const watchPath = `${this.lockPath}.watch-${process.pid}-${randomUUID()}${reaping ? '.reap' : ''}`;
    const tempPath = `${this.lockPath}.tmp-${process.pid}-${nextSidecarSequence()}`;
    try {
      await writeFile(tempPath, this.payloadText(), { mode: this.fileMode });
      if (preferDirectExclusiveCreate()) {
        await rename(tempPath, watchPath);
      } else {
        try {
          await link(tempPath, watchPath);
        } catch (error) {
          if (!isHardLinkUnsupported(error)) throw error;
          await rename(tempPath, watchPath);
        }
      }
      this.watchPath = watchPath;
    } finally {
      await unlink(tempPath).catch(() => undefined);
    }
  }

  private async removeWatch(): Promise<void> {
    if (this.watchPath === undefined) return;
    await unlink(this.watchPath).catch(() => undefined);
    this.watchPath = undefined;
  }

  private async tryCreate(): Promise<boolean> {
    if (preferDirectExclusiveCreate()) {
      return this.tryCreateDirect();
    }
    const tempPath = `${this.lockPath}.tmp-${process.pid}-${nextSidecarSequence()}`;
    try {
      await writeFile(tempPath, this.payloadText(), { mode: this.fileMode });
      await link(tempPath, this.lockPath);
      this.markHeld();
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (isHardLinkUnsupported(error)) {
        return await this.tryCreateDirect();
      }
      throw error;
    } finally {
      await unlink(tempPath).catch(() => undefined);
    }
  }

  private async tryCreateDirect(): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.lockPath, 'wx', this.fileMode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    try {
      await handle.writeFile(this.payloadText());
    } catch (writeError) {
      await handle.close().catch(() => undefined);
      await unlink(this.lockPath).catch(() => undefined);
      throw writeError;
    }
    await handle.close();
    this.markHeld();
    return true;
  }

  private async takeOver(): Promise<boolean> {
    const bidPath = `${this.lockPath}.bid-${process.pid}-${nextSidecarSequence()}`;
    const startedAt = Date.now();
    let renamed = false;
    try {
      await writeFile(bidPath, this.payloadText(), { mode: this.fileMode });
      for (let attempt = 0; ; attempt += 1) {
        this.signal?.throwIfAborted();
        const gate = await this.inspect(this.signal);
        if (gate === null || gate.active || gate.mine) return false;
        if (await this.hasLiveForeignWatch(gate.payload?.token)) return false;
        this.signal?.throwIfAborted();
        try {
          await rename(bidPath, this.lockPath);
          renamed = true;
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EPERM' && process.platform === 'win32' && attempt < 50) {
            await delay(20 + Math.floor(Math.random() * 30), undefined, { signal: this.signal });
            continue;
          }
          if (code === 'EEXIST' || code === 'EPERM') return false;
          throw error;
        }
      }
      let settleMs = Math.min(
        TAKEOVER_SETTLE_MAX_MS,
        Math.max(TAKEOVER_SETTLE_BASE_MS, (Date.now() - startedAt) * 4),
      );
      for (;;) {
        await delay(settleMs, undefined, { signal: this.signal });
        const current = await this.inspect(this.signal);
        if (current?.mine !== true) return false;
        if (!(await this.hasLiveForeignWatch())) break;
        settleMs = Math.min(TAKEOVER_SETTLE_MAX_MS, settleMs * 2);
      }
      this.signal?.throwIfAborted();
      this.markHeld();
      return true;
    } finally {
      if (renamed && !this.held && (await this.readPayload(this.lockPath))?.token === this.token) {
        await unlink(this.lockPath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
      }
      await unlink(bidPath).catch(() => undefined);
    }
  }

  private async inspect(signal?: AbortSignal): Promise<InspectedLock | null> {
    let raw: string;
    try {
      const handle = await open(this.lockPath, 'r');
      try {
        raw = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    let payload: FileLockPayload | undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isPayload(parsed)) payload = parsed;
    } catch {
    }
    if (payload === undefined) return { malformedText: raw, active: false, mine: false };
    return {
      payload,
      active: await ownerProcessAlive(payload, signal, this.provedAt),
      mine: payload.token === this.token,
    };
  }

  private async reapDeadWatches(): Promise<void> {
    const directory = dirname(this.lockPath);
    const prefix = `${basename(this.lockPath)}.watch-`;
    for (const entry of await readdir(directory)) {
      if (!entry.startsWith(prefix)) continue;
      const watchPath = join(directory, entry);
      if (!(await this.watchIsActive(watchPath))) await unlink(watchPath).catch(() => undefined);
    }
  }

  private async hasLiveForeignWatch(ownerToken?: string): Promise<boolean> {
    const directory = dirname(this.lockPath);
    const prefix = `${basename(this.lockPath)}.watch-`;
    for (const entry of await readdir(directory)) {
      if (!entry.startsWith(prefix)) continue;
      const watchPath = join(directory, entry);
      const payload = await this.readPayload(watchPath);
      if (payload?.token === this.token) continue;
      if (ownerToken !== undefined && payload?.token !== ownerToken && !entry.endsWith('.reap')) continue;
      if (await this.watchIsActive(watchPath, payload)) return true;
      await unlink(watchPath).catch(() => undefined);
    }
    return false;
  }

  private async watchIsActive(
    watchPath: string,
    knownPayload?: FileLockPayload,
  ): Promise<boolean> {
    try {
      const payload = knownPayload ?? await this.readPayload(watchPath);
      await stat(watchPath);
      if (payload !== undefined) return await ownerProcessAlive(payload, this.signal, this.provedAt);
      const entry = basename(watchPath);
      const prefix = `${basename(this.lockPath)}.watch-`;
      const namedPid = Number(entry.slice(prefix.length).split('-')[0]);
      return !Number.isSafeInteger(namedPid) || namedPid <= 0 || pidAlive(namedPid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async readPayload(path: string): Promise<FileLockPayload | undefined> {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
      return isPayload(parsed) ? parsed : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return undefined;
    }
  }

  private markHeld(): void {
    this.held = true;
    HELD.add(this);
    hookExit();
    this.renewTimer = setInterval(() => {
      void this.renew().catch(() => undefined);
    }, this.renewIntervalMs);
    this.renewTimer.unref?.();
  }

  private renew(): Promise<void> {
    return this.runExclusive(async () => {
      if (!this.held) return;
      const current = await this.inspect();
      if (current?.mine !== true) {
        this.stopHeartbeat();
        await this.removeWatch();
        this.held = false;
        HELD.delete(this);
        return;
      }
      const now = new Date();
      await utimes(this.lockPath, now, now);
    });
  }

  private stopHeartbeat(): void {
    if (this.renewTimer === undefined) return;
    clearInterval(this.renewTimer);
    this.renewTimer = undefined;
  }

  private payloadText(): string {
    const payload: FileLockPayload = {
      version: 1,
      pid: process.pid,
      threadId,
      workerBeacon: this.workerBeacon,
      processStartedAt: PROCESS_STARTED_AT,
      token: this.token,
      acquiredAt: this.acquiredAt,
      leaseMs: this.leaseMs,
      owner: this.owner,
    };
    return JSON.stringify(payload);
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.serialized.then(operation, operation);
    this.serialized = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
