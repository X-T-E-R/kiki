import { existsSync, statSync } from 'node:fs';

import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import {
  installNativeFsWatchErrorGuard,
  isNativeFsWatchErrorGuardInstalled,
  setNativeFsWatchErrorReporter,
} from '#/_base/utils/nativeFsWatchErrorGuard';

installNativeFsWatchErrorGuard();
setNativeFsWatchErrorReporter(onUnexpectedError);

export interface FsWatchPathIdentity {
  readonly dev: bigint | number;
  readonly ino: bigint | number;
}

export type FsWatchStat = (path: string) => FsWatchPathIdentity | undefined;

interface ChokidarRawWatcher {
  on(event: 'raw', listener: (eventName: string, path: string, details: unknown) => void): unknown;
  on(event: 'ready', listener: () => void): unknown;
  on(event: 'addDir' | 'unlinkDir', listener: (path: string) => void): unknown;
  getWatched?(): Record<string, string[]>;
  unwatch(paths: string | readonly string[]): unknown;
  _closePath?(path: string): void;
  _closers?: Map<string, Array<() => unknown>>;
}

const DELETED_WATCH_BURST_WINDOW_MS = 100;
const DELETED_WATCH_BURST_THRESHOLD = 4;
const DELETED_WATCH_TRACKED_CAP = 256;
const DELETED_WATCH_IDENTITY_CAP = 1024;

type PathIdentityProbe =
  | { readonly kind: 'identity'; readonly identity: FsWatchPathIdentity }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable' };

function defaultStatPath(path: string): FsWatchPathIdentity {
  return statSync(path, { bigint: true });
}

function resolveWatchStat(
  exists: (path: string) => boolean,
  stat: FsWatchStat | undefined,
): FsWatchStat | undefined {
  return stat ?? (exists === existsSync ? defaultStatPath : undefined);
}

function probePathIdentity(path: string, stat: FsWatchStat): PathIdentityProbe {
  try {
    const info = stat(path);
    if (info === undefined) return { kind: 'unavailable' };
    if (
      (typeof info.dev !== 'bigint' && typeof info.dev !== 'number') ||
      (typeof info.ino !== 'bigint' && typeof info.ino !== 'number')
    ) {
      return { kind: 'unavailable' };
    }
    if (info.ino === 0 || info.ino === 0n) return { kind: 'unavailable' };
    return { kind: 'identity', identity: { dev: info.dev, ino: info.ino } };
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? (error as { readonly code?: unknown }).code
      : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'missing' };
    }
    return { kind: 'unavailable' };
  }
}

function isDeletedOrReplaced(
  path: string,
  exists: (path: string) => boolean,
  stat: FsWatchStat | undefined,
  initialIdentity: FsWatchPathIdentity | undefined,
): boolean {
  if (!exists(path)) return true;
  if (stat === undefined) return false;
  const current = probePathIdentity(path, stat);
  if (current.kind === 'missing') return true;
  if (initialIdentity === undefined || current.kind === 'unavailable') return false;
  return current.identity.dev !== initialIdentity.dev || current.identity.ino !== initialIdentity.ino;
}

function normalizeWatchPathKey(path: string): string {
  const slash = path.replaceAll('\\', '/').replace(/\/+$/u, '') || '/';
  return process.platform === 'win32' ? slash.toLowerCase() : slash;
}

function closeChokidarPath(watcher: ChokidarRawWatcher, watchedPath: string, key: string): void {
  void watcher.unwatch(watchedPath);
  watcher._closePath?.(watchedPath);
  if (watcher._closers === undefined) return;
  for (const [closerKey, closers] of watcher._closers.entries()) {
    if (normalizeWatchPathKey(closerKey) !== key) continue;
    watcher._closers.delete(closerKey);
    for (const close of closers) {
      const result = close();
      if (result instanceof Promise) void result.catch(() => undefined);
    }
  }
}

export function guardChokidarDeletedWatchSpin(
  watcher: ChokidarRawWatcher,
  exists: (path: string) => boolean = existsSync,
  stat?: FsWatchStat,
): void {
  const resolvedStat = resolveWatchStat(exists, stat);
  const bursts = new Map<string, { start: number; count: number }>();
  const identities = new Map<string, FsWatchPathIdentity | undefined>();

  const recordIdentity = (watchedPath: string, overwrite = false): void => {
    if (resolvedStat === undefined) return;
    const key = normalizeWatchPathKey(watchedPath);
    if (!overwrite && identities.has(key)) return;
    const probe = probePathIdentity(watchedPath, resolvedStat);
    if (probe.kind === 'missing') return;
    if (!identities.has(key) && identities.size >= DELETED_WATCH_IDENTITY_CAP) {
      const oldest = identities.keys().next().value;
      if (oldest !== undefined) identities.delete(oldest);
    }
    identities.set(key, probe.kind === 'identity' ? probe.identity : undefined);
  };

  watcher.on('ready', () => {
    if (resolvedStat === undefined || typeof watcher.getWatched !== 'function') return;
    for (const dirPath of Object.keys(watcher.getWatched())) {
      if (identities.size >= DELETED_WATCH_IDENTITY_CAP) break;
      if (dirPath.length > 0) recordIdentity(dirPath);
    }
  });

  watcher.on('addDir', (dirPath: string) => {
    if (typeof dirPath === 'string' && dirPath.length > 0) {
      recordIdentity(dirPath, true);
    }
  });

  watcher.on('unlinkDir', (dirPath: string) => {
    if (typeof dirPath !== 'string' || dirPath.length === 0) return;
    const key = normalizeWatchPathKey(dirPath);
    identities.delete(key);
    bursts.delete(key);
  });

  watcher.on('raw', (eventName: string, _path: string, details: unknown) => {
    if (eventName !== 'rename' && eventName !== 'change') return;
    const watchedPath = typeof details === 'object' && details !== null && 'watchedPath' in details
      ? (details as { readonly watchedPath?: unknown }).watchedPath
      : undefined;
    if (typeof watchedPath !== 'string' || watchedPath.length === 0) return;
    const key = normalizeWatchPathKey(watchedPath);
    recordIdentity(watchedPath);
    const now = performance.now();
    const prev = bursts.get(key);
    if (prev === undefined || now - prev.start > DELETED_WATCH_BURST_WINDOW_MS) {
      if (bursts.size >= DELETED_WATCH_TRACKED_CAP) bursts.clear();
      bursts.set(key, { start: now, count: 1 });
      return;
    }
    prev.count += 1;
    if (prev.count < DELETED_WATCH_BURST_THRESHOLD) return;
    bursts.delete(key);
    if (isDeletedOrReplaced(watchedPath, exists, resolvedStat, identities.get(key))) {
      identities.delete(key);
      closeChokidarPath(watcher, watchedPath, key);
    }
  });
}

export function createDeletedRootSpinDetector(
  root: string,
  exists: (path: string) => boolean = existsSync,
  stat?: FsWatchStat,
): () => boolean {
  const resolvedStat = resolveWatchStat(exists, stat);
  const initialProbe = resolvedStat === undefined ? undefined : probePathIdentity(root, resolvedStat);
  const initialIdentity = initialProbe?.kind === 'identity' ? initialProbe.identity : undefined;
  let windowStart = 0;
  let count = 0;
  return () => {
    const now = performance.now();
    if (count === 0 || now - windowStart > DELETED_WATCH_BURST_WINDOW_MS) {
      windowStart = now;
      count = 1;
      return false;
    }
    count += 1;
    if (count < DELETED_WATCH_BURST_THRESHOLD) return false;
    count = 0;
    return isDeletedOrReplaced(root, exists, resolvedStat, initialIdentity);
  };
}

export { installNativeFsWatchErrorGuard, isNativeFsWatchErrorGuardInstalled };
