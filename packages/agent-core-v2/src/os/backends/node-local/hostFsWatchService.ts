import {
  createDeletedRootSpinDetector,
  guardChokidarDeletedWatchSpin,
  type FsWatchStat,
} from '#/_base/utils/fsWatchGuard';
import { existsSync, watch as fsWatch, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';

import { FSWatcher } from 'chokidar';

import type { IDisposable } from '#/_base/di/lifecycle';
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { runWithNativeFsWatchErrorOwner } from '#/_base/utils/nativeFsWatchErrorGuard';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { Emitter, Event } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { LifecycleScope } from '#/app/scopes';

import {
  type HostFsChange,
  type HostFsChangeAction,
  type HostFsChangeKind,
  type HostFsWatchIgnore,
  type HostFsWatchOptions,
  type IHostFsWatchHandle,
  IHostFsWatchService,
} from '#/os/interface/hostFsWatch';

const DEFAULT_IGNORED = (p: string): boolean => /(?:^|[/\\])\.git(?:$|[/\\])/i.test(p);

const NATIVE_RETRY_BASE_MS = 1000;
const NATIVE_RETRY_MAX_MS = 30000;
const NATIVE_ERROR_LIMIT = 5;
const WATCH_ERROR_THROTTLE_MS = 300000;
const IGNORED_TOP_LEVEL_CACHE_SIZE = 4096;

type WatchErrorReporter = (root: string, error: unknown, source: 'native' | 'chokidar') => void;

interface NativeFsWatcher {
  close(): void;
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): this;
}

interface HostFsWatchRuntime {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly resolvePath?: (path: string) => string;
  readonly exists?: (path: string) => boolean;
  readonly stat?: FsWatchStat;
  watchNative(
    root: string,
    listener: (eventType: string, filename: string | null) => void,
    onError: (error: NodeJS.ErrnoException) => void,
    recursive?: boolean,
  ): NativeFsWatcher;
  watchFallback(
    root: string,
    options: HostFsWatchOptions | undefined,
    reportError: WatchErrorReporter,
  ): IHostFsWatchHandle;
  scheduleRetry(callback: () => void, delayMs: number): IDisposable;
}

const NODE_HOST_FS_WATCH_RUNTIME: HostFsWatchRuntime = {
  platform: process.platform,
  homeDir: homedir(),
  resolvePath: (path) => process.platform === 'win32' && /~\d/.test(path) ? resolveLongWatchPath(path) : path,
  exists: existsSync,
  stat: (path) => statSync(path, { bigint: true }),
  watchNative: (root, listener, onError, recursive = true) => {
    const watcher = fsWatch(root, { persistent: false, recursive });
    watcher.on('error', onError);
    watcher.on('change', listener);
    return watcher;
  },
  watchFallback: (root, options, reportError) =>
    new HostFsWatchHandle(root, options, reportError),
  scheduleRetry: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return {
      dispose: () => {
        clearTimeout(timer);
      },
    };
  },
};

interface WatchReadiness {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

function createWatchReadiness(): WatchReadiness {
  let resolvePromise!: () => void;
  let rejectPromise!: (error: unknown) => void;
  let settled = false;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  void promise.catch(() => undefined);
  return {
    promise,
    resolve: () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    },
    reject: (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    },
  };
}

class HostFsWatchHandle implements IHostFsWatchHandle {
  readonly ready: Promise<void>;
  readonly onDidChange: Event<HostFsChange>;

  private readonly readiness = createWatchReadiness();
  private readonly emitter: Emitter<HostFsChange>;
  private readonly watcher: FSWatcher;
  private disposed = false;

  constructor(
    private readonly root: string,
    options: HostFsWatchOptions | undefined,
    private readonly reportError: WatchErrorReporter,
  ) {
    this.ready = this.readiness.promise;
    this.emitter = new Emitter<HostFsChange>();
    this.onDidChange = this.emitter.event;
    this.watcher = new FSWatcher({
      ignoreInitial: true,
      persistent: false,
      followSymlinks: false,
      depth: options?.recursive === false ? 0 : undefined,
      ignored: options?.ignored ?? DEFAULT_IGNORED,
    });
    guardChokidarDeletedWatchSpin(this.watcher);
    this.watcher.on('all', (eventName: string, absPath: string) => {
      const mapped = mapChokidarEvent(eventName, absPath);
      if (mapped !== undefined) this.emitter.fire(mapped);
    });
    this.watcher.on('error', (error: unknown) => {
      const code = watchErrorCode(error);
      const errPath = typeof error === 'object' && error !== null && 'path' in error
        ? (error as { readonly path?: unknown }).path
        : undefined;
    if (
      (code === 'EPERM' || code === 'EACCES' || code === 'ENOENT') &&
      typeof errPath === 'string' &&
      errPath.length > 0 &&
      !isSameWatchPath(errPath, this.root)
    ) {
      void this.watcher.unwatch(errPath);
    }
      this.readiness.reject(error);
      this.reportError(this.root, error, 'chokidar');
    });
    this.watcher.once('ready', () => this.readiness.resolve());
    runWithNativeFsWatchErrorOwner(
      (error) => { if (!this.disposed) this.reportError(this.root, error, 'chokidar'); },
      () => this.watcher.add(this.root),
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.readiness.resolve();
    void this.watcher.close().catch(() => undefined);
    this.emitter.dispose();
  }
}

class SignalWatchHandle implements IHostFsWatchHandle {
  readonly ready: Promise<void>;
  readonly onDidChange: Event<HostFsChange>;

  private readonly readiness = createWatchReadiness();
  private readonly emitter: Emitter<HostFsChange>;
  private readonly ignored: HostFsWatchIgnore;
  private readonly recursive: boolean;
  private readonly emitChangedPath: boolean;
  private readonly ignoredTopLevel = new Map<string, boolean>();
  private nativeWatcher: NativeFsWatcher | undefined;
  private chokidarLeg: IHostFsWatchHandle | undefined;
  private retry: IDisposable | undefined;
  private retryAttempts = 0;
  private spinAttempts = 0;
  private lastSpinAt = 0;
  private recovering = false;
  private recoveryInvalidated = false;
  private disposed = false;

  constructor(
    private readonly root: string,
    options: HostFsWatchOptions | undefined,
    private readonly runtime: HostFsWatchRuntime,
    private readonly reportError: WatchErrorReporter,
  ) {
    this.ready = this.readiness.promise;
    this.emitter = new Emitter<HostFsChange>();
    this.onDidChange = this.emitter.event;
    this.ignored = options?.ignored ?? DEFAULT_IGNORED;
    this.recursive = options?.recursive !== false;
    this.emitChangedPath = options?.emitChangedPath === true;
    this.startNativeLeg();
  }

  private startNativeLeg(): void {
    if (this.disposed) return;
    if (this.runtime.exists !== undefined && !this.runtime.exists(this.root)) {
      if (!this.recovering) {
        this.readiness.resolve();
        return;
      }
      this.onNativeError(
        undefined,
        Object.assign(new Error(`ENOENT: watched root missing: ${this.root}`), { code: 'ENOENT' }) as NodeJS.ErrnoException,
      );
      return;
    }
    try {
      let watcher: NativeFsWatcher | undefined;
      let earlyError: NodeJS.ErrnoException | undefined;
      const onError = (error: NodeJS.ErrnoException): void => {
        if (watcher === undefined) {
          earlyError = error;
          return;
        }
        this.onNativeError(watcher, error);
      };
      const isDeletedSpin = this.runtime.exists === undefined && this.runtime.stat === undefined
        ? undefined
        : createDeletedRootSpinDetector(
            this.root,
            this.runtime.exists ?? existsSync,
            this.runtime.stat,
          );
      watcher = this.runtime.watchNative(this.root, (eventType, filename) => {
        if (this.disposed || watcher !== this.nativeWatcher) return;
        if (isDeletedSpin?.()) {
          const now = Date.now();
          if (now - this.lastSpinAt > NATIVE_RETRY_MAX_MS) {
            this.spinAttempts = 0;
          }
          this.lastSpinAt = now;
          this.spinAttempts += 1;
          this.retryAttempts = Math.max(this.retryAttempts, this.spinAttempts - 1);
          this.onNativeError(
            watcher,
            Object.assign(new Error(`ENOENT: watched root removed: ${this.root}`), { code: 'ENOENT' }) as NodeJS.ErrnoException,
          );
          return;
        }
        this.retryAttempts = 0;
        this.recoveryInvalidated = false;
        if (this.isIgnoredTopLevel(filename)) return;
        const absPath = resolveNativeSignalPath(this.root, filename);
        if (absPath !== this.root && this.ignored(absPath)) return;
        if (this.emitChangedPath && absPath !== this.root) {
          const action: HostFsChangeAction = eventType === 'rename'
            ? (this.runtime.exists?.(absPath) === false ? 'deleted' : 'created')
            : 'modified';
          this.emitter.fire({ path: absPath, action, kind: 'directory' });
          return;
        }
        this.fireInvalidation();
      }, onError, this.recursive);
      if (earlyError !== undefined) {
        watcher.close();
        this.onNativeError(undefined, earlyError);
        return;
      }
      this.nativeWatcher = watcher;
      this.readiness.resolve();
      if (this.recovering) {
        this.recovering = false;
        this.fireRecoveryInvalidation();
      }
    } catch (error) {
      this.onNativeError(undefined, error as NodeJS.ErrnoException);
    }
  }

  private onNativeError(watcher: NativeFsWatcher | undefined, error: NodeJS.ErrnoException): void {
    if (this.disposed) return;
    if (watcher !== undefined && watcher !== this.nativeWatcher) return;
    watcher?.close();
    this.nativeWatcher = undefined;
    if (error.code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
      this.recovering = false;
      this.startChokidarLeg();
      this.fireRecoveryInvalidation();
      return;
    }
    this.recovering = true;
    this.retryAttempts += 1;
    const previous = this.retry?.dispose();
    if (isPromiseLike(previous)) previous.catch(onUnexpectedError);
    this.retry = undefined;
    if (this.retryAttempts >= NATIVE_ERROR_LIMIT) {
      this.recovering = false;
      this.readiness.resolve();
      this.fireRecoveryInvalidation();
      const rootMissing = error.code === 'ENOENT' && this.runtime.exists !== undefined && !this.runtime.exists(this.root);
      if (!rootMissing) this.reportError(this.root, error, 'native');
      return;
    }
    const delay = Math.min(
      NATIVE_RETRY_BASE_MS * 2 ** (this.retryAttempts - 1),
      NATIVE_RETRY_MAX_MS,
    );
    this.retry = this.runtime.scheduleRetry(() => {
      this.retry = undefined;
      this.startNativeLeg();
    }, delay);
  }

  private startChokidarLeg(): void {
    if (this.chokidarLeg !== undefined) return;
    const leg = this.runtime.watchFallback(
      this.root,
      { recursive: true, ignored: this.ignored },
      this.reportError,
    );
    leg.onDidChange((event) => {
      if (!this.disposed) this.emitter.fire(event);
    });
    void leg.ready.then(
      () => this.readiness.resolve(),
      (error: unknown) => this.readiness.reject(error),
    );
    this.chokidarLeg = leg;
  }

  private fireRecoveryInvalidation(): void {
    if (this.recoveryInvalidated) return;
    this.recoveryInvalidated = true;
    this.fireInvalidation();
  }

  private isIgnoredTopLevel(filename: string | null): boolean {
    const subtree = this.ignored.subtree;
    if (subtree === undefined || filename === null || filename === '' || isAbsolute(filename)) {
      return false;
    }
    const top = topLevelSegment(filename);
    if (top === '' || top === '.' || top === '..' || top === basename(this.root)) return false;
    let verdict = this.ignoredTopLevel.get(top);
    if (verdict === undefined) {
      verdict = subtree(join(this.root, top));
      if (this.ignoredTopLevel.size >= IGNORED_TOP_LEVEL_CACHE_SIZE) this.ignoredTopLevel.clear();
      this.ignoredTopLevel.set(top, verdict);
    }
    return verdict;
  }

  private fireInvalidation(): void {
    this.emitter.fire({ path: this.root, action: 'modified', kind: 'directory' });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.readiness.resolve();
    await this.retry?.dispose();
    this.nativeWatcher?.close();
    await this.chokidarLeg?.dispose();
    this.emitter.dispose();
  }
}

function topLevelSegment(filename: string): string {
  let end = filename.length;
  for (let i = 0; i < filename.length; i += 1) {
    /* oxlint-disable-next-line unicorn/prefer-code-point -- ASCII path separator scan checks UTF-16 code units. */
    const ch = filename.charCodeAt(i);
    if (ch === 47 || ch === 92) {
      end = i;
      break;
    }
  }
  return filename.slice(0, end);
}

export class HostFsWatchService implements IHostFsWatchService {
  declare readonly _serviceBrand: undefined;

  private readonly reportedErrors = new Map<string, number>();
  private readonly reportError: WatchErrorReporter = (root, error, source) => {
    const code = watchErrorCode(error);
    const key = `${normalizeWatchRoot(root, this.runtime.platform)}\0${code}`;
    const now = Date.now();
    const lastReported = this.reportedErrors.get(key);
    if (lastReported !== undefined && now - lastReported < WATCH_ERROR_THROTTLE_MS) return;
    if (this.reportedErrors.size >= IGNORED_TOP_LEVEL_CACHE_SIZE) this.reportedErrors.clear();
    this.reportedErrors.set(key, now);
    const message =
      source === 'native'
        ? 'native recursive filesystem watch disabled after repeated errors'
        : 'filesystem watch failed';
    const payload = { root, code, source, message: describeWatchError(error) };
    this.log?.warn(message, payload);
  };

  constructor(
    private readonly runtime: HostFsWatchRuntime = NODE_HOST_FS_WATCH_RUNTIME,
    @ILogService private readonly log?: ILogService,
  ) {}

  watch(path: string, options?: HostFsWatchOptions): IHostFsWatchHandle {
    const watched = this.runtime.resolvePath?.(path) ?? path;
    const requestedPath = (changed: string): string => {
      const pathApi = this.runtime.platform === 'win32' ? win32 : posix;
      const rel = pathApi.relative(watched, changed);
      if (rel === '..' || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel)) return changed;
      return rel === '' ? path : pathApi.join(path, rel);
    };
    const ignored = options?.ignored;
    const watchOptions = watched === path || ignored === undefined ? options : {
      ...options,
      ignored: Object.assign<HostFsWatchIgnore, { subtree?: (changed: string) => boolean }>((changed, stats) => ignored(requestedPath(changed), stats), {
        subtree: ignored.subtree === undefined ? undefined : (changed: string) => ignored.subtree!(requestedPath(changed)),
      }),
    };
    const isNonRecursiveSignal = watchOptions?.signal === true && watchOptions.recursive === false;
    const handle = useNativeRecursive(watchOptions, this.runtime.platform) && (isNonRecursiveSignal || !isExpansiveNativeRoot(watched, this.runtime, watchOptions))
      ? new SignalWatchHandle(watched, watchOptions, this.runtime, this.reportError)
      : this.runtime.watchFallback(watched, watchOptions, this.reportError);
    if (watched === path) return handle;
    return {
      ready: handle.ready,
      onDidChange: Event.map(handle.onDidChange, (change) => ({ ...change, path: requestedPath(change.path) })),
      dispose: () => handle.dispose(),
    };
  }
}

function resolveLongWatchPath(path: string): string {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function useNativeRecursive(
  options: HostFsWatchOptions | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (options?.signal !== true) return false;
  if (options.recursive === false) return true;
  return platform === 'darwin' || platform === 'win32';
}

function isExpansiveNativeRoot(
  root: string,
  runtime: HostFsWatchRuntime,
  options?: HostFsWatchOptions,
): boolean {
  const pathApi = runtime.platform === 'win32' ? win32 : posix;
  const normalizedRoot = normalizeWatchRoot(root, runtime.platform);
  const normalizedHome = normalizeWatchRoot(runtime.homeDir, runtime.platform);
  const filesystemRoot = normalizeWatchRoot(
    pathApi.parse(pathApi.resolve(root)).root,
    runtime.platform,
  );
  if (normalizedRoot === normalizedHome || normalizedRoot === filesystemRoot) {
    return true;
  }
  if (options?.ignored?.subtree !== undefined) {
    const defaultAppHome = normalizeWatchRoot(pathApi.join(runtime.homeDir, '.kiki'), runtime.platform);
    if (normalizedRoot === defaultAppHome) return true;
    for (const envKey of ['KIKI_HOME', 'KIMI_CODE_HOME'] as const) {
      const configured = process.env[envKey];
      if (configured !== undefined && configured !== '' && normalizedRoot === normalizeWatchRoot(configured, runtime.platform)) {
        return true;
      }
    }
  }
  return false;
}

function normalizeWatchRoot(root: string, platform: NodeJS.Platform): string {
  const resolved = (platform === 'win32' ? win32 : posix).resolve(root);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function watchErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) return 'UNKNOWN';
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? code : 'UNKNOWN';
}

function describeWatchError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveNativeSignalPath(root: string, filename: string | null): string {
  if (filename === null || filename === '' || filename === basename(root)) return root;
  return clampToRoot(root, isAbsolute(filename) ? filename : join(root, filename));
}

function clampToRoot(root: string, absPath: string): string {
  const rel = relative(root, absPath);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return absPath;
  return root;
}

function isSameWatchPath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function mapChokidarEvent(eventName: string, absPath: string): HostFsChange | undefined {
  const mapped = mapActionAndKind(eventName);
  if (mapped === undefined) return undefined;
  return { path: absPath, action: mapped.action, kind: mapped.kind };
}

function mapActionAndKind(
  eventName: string,
): { action: HostFsChangeAction; kind: HostFsChangeKind } | undefined {
  switch (eventName) {
    case 'add':
      return { action: 'created', kind: 'file' };
    case 'addDir':
      return { action: 'created', kind: 'directory' };
    case 'change':
      return { action: 'modified', kind: 'file' };
    case 'unlink':
      return { action: 'deleted', kind: 'file' };
    case 'unlinkDir':
      return { action: 'deleted', kind: 'directory' };
    default:
      return undefined;
  }
}

registerScopedService(
  LifecycleScope.App,
  IHostFsWatchService,
  HostFsWatchService,
  ScopeActivation.OnScopeCreated,
  'hostFsWatch',
  [NODE_HOST_FS_WATCH_RUNTIME],
);
