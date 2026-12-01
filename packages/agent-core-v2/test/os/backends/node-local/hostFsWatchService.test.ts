import { EventEmitter } from 'node:events';
import { readdirSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FSWatcher } from 'chokidar';

import {
  resetUnexpectedErrorHandler,
  setUnexpectedErrorHandler,
} from '#/_base/errors/unexpectedError';
import {
  createDeletedRootSpinDetector,
  guardChokidarDeletedWatchSpin,
} from '#/_base/utils/fsWatchGuard';
import { subtreeWatchFilter } from '#/_base/utils/paths';
import { HostFsWatchService } from '#/os/backends/node-local/hostFsWatchService';
import type {
  HostFsChange,
  IHostFsWatchHandle,
  IHostFsWatchService,
} from '#/os/interface/hostFsWatch';

import { stubLog } from '../../../_base/log/stubs';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type HostFsWatchRuntime = NonNullable<ConstructorParameters<typeof HostFsWatchService>[0]>;

class TestNativeWatcher {
  private errorListener: ((error: NodeJS.ErrnoException) => void) | undefined;
  closed = false;

  on(_event: 'error', listener: (error: NodeJS.ErrnoException) => void): this {
    this.errorListener = listener;
    return this;
  }

  close(): void {
    this.closed = true;
  }

  fail(code = 'EIO'): void {
    this.errorListener?.(Object.assign(new Error('native watch failed'), { code }));
  }
}

interface TestNativeAttempt {
  readonly root: string;
  readonly watcher: TestNativeWatcher;
  emit(filename: string | null): void;
}

interface TestRetry {
  readonly delayMs: number;
  readonly active: boolean;
  run(): void;
}

function signalRig(options?: {
  readonly synchronousFailures?: number;
  readonly earlyError?: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly resolvePath?: (path: string) => string;
}): {
  readonly service: IHostFsWatchService;
  readonly attempts: TestNativeAttempt[];
  readonly retries: TestRetry[];
  readonly fallbackRoots: string[];
  readonly warnings: { readonly message: string; readonly payload: unknown }[];
  attempt(index: number): TestNativeAttempt;
  retry(index: number): TestRetry;
} {
  const attempts: TestNativeAttempt[] = [];
  const retries: TestRetry[] = [];
  const fallbackRoots: string[] = [];
  const warnings: { message: string; payload: unknown }[] = [];
  let synchronousFailures = options?.synchronousFailures ?? 0;
  const runtime: HostFsWatchRuntime = {
    platform: options?.platform ?? 'darwin',
    homeDir: options?.homeDir ?? '/Users/example',
    resolvePath: options?.resolvePath,
    watchNative: (root, listener, onError) => {
      if (synchronousFailures > 0) {
        synchronousFailures -= 1;
        throw Object.assign(new Error('native watch creation failed'), { code: 'EIO' });
      }
      const watcher = new TestNativeWatcher();
      watcher.on('error', onError);
      attempts.push({
        root,
        watcher,
        emit: (filename) => {
          listener('rename', filename);
        },
      });
      if (options?.earlyError !== undefined) watcher.fail(options.earlyError);
      return watcher;
    },
    watchFallback: (path) => {
      fallbackRoots.push(path);
      return {
        ready: Promise.resolve(),
        onDidChange: () => ({ dispose: () => {} }),
        dispose: () => {},
      };
    },
    scheduleRetry: (callback, delayMs) => {
      let active = true;
      retries.push({
        delayMs,
        get active() {
          return active;
        },
        run: () => {
          if (!active) return;
          active = false;
          callback();
        },
      });
      return {
        dispose: () => {
          active = false;
        },
      };
    },
  };
  const log = {
    ...stubLog(),
    warn: (message: string, payload?: unknown) => warnings.push({ message, payload }),
  };
  return {
    service: new HostFsWatchService(runtime, log),
    attempts,
    retries,
    fallbackRoots,
    warnings,
    attempt: (index) => requiredAt(attempts, index),
    retry: (index) => requiredAt(retries, index),
  };
}

function requiredAt<T>(values: readonly T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`missing test value at index ${index}`);
  return value;
}

describe('host filesystem change notifications', () => {
  let root: string;
  let handle: IHostFsWatchHandle | undefined;

  beforeEach(() => {
    setUnexpectedErrorHandler(() => undefined);
  });

  afterEach(async () => {
    await handle?.dispose();
    handle = undefined;
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    root = '';
    resetUnexpectedErrorHandler();
  });

  async function start(recursive = true): Promise<HostFsChange[]> {
    const events: HostFsChange[] = [];
    const svc = new HostFsWatchService();
    handle = svc.watch(root, { recursive });
    handle.onDidChange((e) => events.push(e));
    await handle.ready;
    return events;
  }

  async function startSignal(ignored?: (path: string) => boolean): Promise<HostFsChange[]> {
    const events: HostFsChange[] = [];
    const svc = new HostFsWatchService();
    handle = svc.watch(root, { recursive: true, signal: true, ignored });
    handle.onDidChange((e) => events.push(e));
    await handle.ready;
    return events;
  }

  it('watches resolved Windows short paths while keeping requested paths in filters and events', () => {
    const requested = 'C:\\SHORT~1\\repo';
    const watched = 'C:\\Long Folder\\repo';
    const rig = signalRig({ platform: 'win32', resolvePath: () => watched });
    const filtered: string[] = [];
    const events: HostFsChange[] = [];
    const ignored = Object.assign((path: string) => { filtered.push(path); return path.endsWith('ignored.txt'); }, {
      subtree: (path: string) => path.endsWith('node_modules'),
    });
    handle = rig.service.watch(requested, { signal: true, ignored });
    handle.onDidChange((event) => events.push(event));
    expect(rig.attempt(0).root).toBe(watched);
    rig.attempt(0).emit('ignored.txt');
    rig.attempt(0).emit('node_modules/pkg/index.js');
    expect(events).toEqual([]);
    rig.attempt(0).emit('AGENTS.md');
    expect(filtered).toEqual([`${requested}\\ignored.txt`, `${requested}\\AGENTS.md`]);
    expect(events).toEqual([{ path: requested, action: 'modified', kind: 'directory' }]);
  });

  it('emits a coarse root invalidation when a native signal path changes', () => {
    const rig = signalRig();
    const events: HostFsChange[] = [];
    handle = rig.service.watch('/repo', { signal: true });
    handle.onDidChange((event) => events.push(event));

    rig.attempt(0).emit('skills/demo/SKILL.md');

    expect(events).toEqual([{ path: '/repo', action: 'modified', kind: 'directory' }]);
  });

  it('does not invalidate when a native signal path is ignored', () => {
    const rig = signalRig();
    const events: HostFsChange[] = [];
    handle = rig.service.watch('/repo', {
      signal: true,
      ignored: (path) => path.includes('node_modules'),
    });
    handle.onDidChange((event) => events.push(event));

    rig.attempt(0).emit('node_modules/pkg/index.js');

    expect(events).toEqual([]);
  });

  it('drops native signals under pruned top-level directories without resolving them', () => {
    const rig = signalRig();
    const events: HostFsChange[] = [];
    const filter = subtreeWatchFilter('/repo', ['/repo/.agents', '/repo/.kiki/agents']);
    const seen: string[] = [];
    const ignored = Object.assign(
      (path: string): boolean => {
        seen.push(path);
        return filter(path);
      },
      { subtree: filter.subtree },
    );
    handle = rig.service.watch('/repo', { signal: true, ignored });
    handle.onDidChange((event) => events.push(event));

    rig.attempt(0).emit('node_modules\\pkg\\index.js');
    rig.attempt(0).emit('node_modules\\other\\SKILL.md');
    rig.attempt(0).emit('packages/core/src/a.ts');
    expect(events).toEqual([]);
    expect(seen).toEqual([]);

    rig.attempt(0).emit('.kiki\\agents\\worker.md');
    rig.attempt(0).emit('.kiki');
    rig.attempt(0).emit('README.md');
    expect(events).toEqual([
      { path: '/repo', action: 'modified', kind: 'directory' },
      { path: '/repo', action: 'modified', kind: 'directory' },
    ]);
    expect(seen).toHaveLength(2);
  });

  it('increases the retry delay after consecutive native failures', () => {
    const rig = signalRig();
    handle = rig.service.watch('/repo', { signal: true });

    rig.attempt(0).watcher.fail();
    rig.retry(0).run();
    rig.attempt(1).watcher.fail();
    rig.retry(1).run();
    rig.attempt(2).watcher.fail();

    expect(rig.retries.map((retry) => retry.delayMs)).toEqual([1000, 2000, 4000]);
  });

  it('catches a native error emitted before watchNative returns', () => {
    const rig = signalRig({ earlyError: 'EPERM' });
    handle = rig.service.watch('/repo', { signal: true });
    expect(rig.attempts).toHaveLength(1);
    expect(rig.retries).toHaveLength(1);
    expect(rig.retry(0).delayMs).toBe(1000);
  });

  it('invalidates once after a native watch is rearmed', () => {
    const rig = signalRig();
    const events: HostFsChange[] = [];
    handle = rig.service.watch('/repo', { signal: true });
    handle.onDidChange((event) => events.push(event));

    rig.attempt(0).watcher.fail();
    rig.retry(0).run();

    expect(events).toEqual([{ path: '/repo', action: 'modified', kind: 'directory' }]);
  });

  it('opens the native circuit after five errors and deduplicates the warning', async () => {
    const unexpected: unknown[] = [];
    setUnexpectedErrorHandler((error) => unexpected.push(error));
    const rig = signalRig();
    const events: HostFsChange[] = [];
    handle = rig.service.watch('/repo', { signal: true });
    handle.onDidChange((event) => events.push(event));

    for (let index = 0; index < 4; index += 1) {
      rig.attempt(index).watcher.fail('EPERM');
      rig.retry(index).run();
    }
    rig.attempt(4).watcher.fail('EPERM');

    expect(rig.attempts).toHaveLength(5);
    expect(rig.retries).toHaveLength(4);
    expect(events).toEqual([{ path: '/repo', action: 'modified', kind: 'directory' }]);
    expect(rig.warnings).toEqual([
      {
        message: 'native recursive filesystem watch disabled after repeated errors',
        payload: {
          root: '/repo',
          code: 'EPERM',
          source: 'native',
          message: 'native watch failed',
        },
      },
    ]);
    expect(unexpected).toEqual([]);

    await handle.dispose();
    handle = rig.service.watch('/repo', { signal: true });
    for (let index = 5; index < 9; index += 1) {
      rig.attempt(index).watcher.fail('EPERM');
      rig.retry(index - 1).run();
    }
    rig.attempt(9).watcher.fail('EPERM');

    expect(rig.attempts).toHaveLength(10);
    expect(rig.retries).toHaveLength(8);
    expect(rig.warnings).toHaveLength(1);
  });

  it('uses the filtered fallback watcher for an OS home directory, app home, or filesystem root', async () => {
    const rig = signalRig({ platform: 'win32', homeDir: 'C:\\Users\\Example' });

    handle = rig.service.watch('c:\\users\\example\\', { signal: true, recursive: true });
    expect(rig.fallbackRoots).toEqual(['c:\\users\\example\\']);
    expect(rig.attempts).toEqual([]);

    await handle.dispose();
    handle = rig.service.watch('C:\\Users\\Example\\.kiki', {
      signal: true,
      recursive: true,
      ignored: subtreeWatchFilter('C:\\Users\\Example\\.kiki', ['C:\\Users\\Example\\.kiki\\agents']),
    });
    expect(rig.fallbackRoots).toEqual(['c:\\users\\example\\', 'C:\\Users\\Example\\.kiki']);
    expect(rig.attempts).toEqual([]);

    await handle.dispose();
    handle = rig.service.watch('D:\\', { signal: true, recursive: true });
    expect(rig.fallbackRoots).toEqual(['c:\\users\\example\\', 'C:\\Users\\Example\\.kiki', 'D:\\']);
    expect(rig.attempts).toEqual([]);
  });

  it('invalidates after recovering from a synchronous native-watch creation failure', () => {
    const rig = signalRig({ synchronousFailures: 1 });
    const events: HostFsChange[] = [];
    handle = rig.service.watch('/repo', { signal: true });
    handle.onDidChange((event) => events.push(event));

    rig.retry(0).run();

    expect(rig.attempts).toHaveLength(1);
    expect(events).toEqual([{ path: '/repo', action: 'modified', kind: 'directory' }]);
  });

  it('resets the retry delay after the recovered native watch emits an event', () => {
    const rig = signalRig();
    handle = rig.service.watch('/repo', { signal: true });

    rig.attempt(0).watcher.fail();
    rig.retry(0).run();
    rig.attempt(1).emit('skills/demo/SKILL.md');
    rig.attempt(1).watcher.fail();

    expect(rig.retries.map((retry) => retry.delayMs)).toEqual([1000, 1000]);
  });

  it('cancels a pending native retry when the watch handle is disposed', async () => {
    const rig = signalRig();
    handle = rig.service.watch('/repo', { signal: true });
    rig.attempt(0).watcher.fail();

    await handle.dispose();
    handle = undefined;
    rig.retry(0).run();

    expect(rig.retry(0).active).toBe(false);
    expect(rig.attempt(0).watcher.closed).toBe(true);
    expect(rig.attempts).toHaveLength(1);
  });

  it('reports create / modify / delete for a file', async () => {
    root = await mkdtemp(join(tmpdir(), 'hostfswatch-'));
    const events = await start();

    const file = join(root, 'a.txt');
    await writeFile(file, 'v1');
    await wait(300);
    await writeFile(file, 'v2');
    await wait(300);
    await rm(file);
    await wait(300);

    const actions = events.filter((e) => e.path === file).map((e) => e.action);
    expect(actions).toContain('created');
    expect(actions).toContain('modified');
    expect(actions).toContain('deleted');
    expect(events.find((e) => e.path === file)?.kind).toBe('file');
  });

  it('does not fire for paths ignored by default (.git)', async () => {
    root = await mkdtemp(join(tmpdir(), 'hostfswatch-'));
    const events = await start();

    await mkdir(join(root, '.git'));
    await writeFile(join(root, '.git', 'config'), 'x');
    await wait(300);

    expect(events.some((e) => e.path.includes('/.git/') || e.path.endsWith('/.git'))).toBe(false);
  });

  it('passes directory stats to the ignore predicate before crawling directory contents', async () => {
    root = await mkdtemp(join(tmpdir(), 'hostfswatch-'));
    const ignoredDir = join(root, 'dist');
    const hiddenFile = join(ignoredDir, 'hidden.txt');
    await mkdir(ignoredDir);
    await writeFile(hiddenFile, 'hidden');
    let directoryChecked = false;
    let childChecked = false;
    handle = new HostFsWatchService().watch(root, {
      recursive: true,
      ignored: (path, stats) => {
        if (path.replaceAll('\\', '/') === hiddenFile.replaceAll('\\', '/')) childChecked = true;
        if (path.replaceAll('\\', '/') === ignoredDir.replaceAll('\\', '/') && stats?.isDirectory()) { directoryChecked = true; return true; }
        return false;
      },
    });
    await handle.ready;
    expect(directoryChecked).toBe(true);
    expect(childChecked).toBe(false);
  });

  it('does not fire for pre-existing files (ignoreInitial)', async () => {
    root = await mkdtemp(join(tmpdir(), 'hostfswatch-'));
    const preexisting = join(root, 'pre.txt');
    await writeFile(preexisting, 'v0');

    const events = await start();
    await wait(300);

    expect(events.some((e) => e.path === preexisting)).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')(
    'reports native watch failures of a deleted subtree as one throttled warning instead of unexpected errors',
    async () => {
      root = await mkdtemp(join(tmpdir(), 'hostfswatch-deleted-'));
      for (let index = 0; index < 8; index += 1) {
        await mkdir(join(root, 'tree', `d${index}`, 'nested'), { recursive: true });
        await writeFile(join(root, 'tree', `d${index}`, 'nested', 'f.txt'), 'x');
      }
      const unexpected: unknown[] = [];
      setUnexpectedErrorHandler((error) => unexpected.push(error));
      const warnings: string[] = [];
      const svc = new HostFsWatchService(undefined, { ...stubLog(), warn: (message: string) => warnings.push(message) });
      handle = svc.watch(root, { recursive: true });
      await handle.ready;

      await rm(join(root, 'tree'), { recursive: true, force: true });
      await wait(1000);

      expect(unexpected).toEqual([]);
      expect(warnings.filter((message) => message === 'filesystem watch failed')).toHaveLength(1);
    },
  );

  it('stops firing after the handle is disposed', async () => {
    root = await mkdtemp(join(tmpdir(), 'hostfswatch-'));
    const events = await start();

    await handle?.dispose();
    handle = undefined;

    await writeFile(join(root, 'after-dispose.txt'), 'x');
    await wait(300);

    expect(events).toHaveLength(0);
  });

  it.skipIf(process.platform !== 'darwin')(
    'signal mode keeps the fd footprint bounded on a fat subtree',
    async () => {
      root = await mkdtemp(join(tmpdir(), 'hostfswatch-fat-'));
      const fat = join(root, 'fat');
      await mkdir(fat, { recursive: true });
      for (let i = 0; i < 1200; i++) {
        await writeFile(join(fat, `f${i}.txt`), 'x');
      }

      const fdsBefore = readdirSync('/dev/fd').length;
      await startSignal();
      const fdsAfter = readdirSync('/dev/fd').length;

      expect(fdsAfter - fdsBefore).toBeLessThan(50);
    },
    30000,
  );

  it('detects deleted-root spin bursts and ignores existing directories', () => {
    let exists = true;
    const detector = createDeletedRootSpinDetector('/deleted/root', () => exists);
    for (let i = 0; i < 6; i += 1) {
      expect(detector()).toBe(false);
    }
    exists = false;
    let triggered = false;
    for (let i = 0; i < 4; i += 1) {
      if (detector()) triggered = true;
    }
    expect(triggered).toBe(true);
  });

  it('unwatches deleted chokidar paths once raw rename bursts indicate a Windows watch spin', () => {
    const emitter = new EventEmitter();
    const unwatched: string[] = [];
    const fakeWatcher = Object.assign(emitter, {
      unwatch(path: string): Promise<void> {
        unwatched.push(path);
        return Promise.resolve();
      },
    });
    let exists = false;
    guardChokidarDeletedWatchSpin(fakeWatcher, () => exists);
    const details = { watchedPath: '/gone/dir' };
    for (let i = 0; i < 4; i += 1) {
      emitter.emit('raw', 'rename', '/gone/dir', details);
    }
    expect(unwatched).toEqual(['/gone/dir']);
    exists = true;
    for (let i = 0; i < 6; i += 1) {
      emitter.emit('raw', 'rename', '/live/dir', { watchedPath: '/live/dir' });
    }
    expect(unwatched).toEqual(['/gone/dir']);
  });

  it('skips native watch startup for missing roots and retries quietly without ENOENT warning spam when a root disappears', async () => {
    const watchNative = vi.fn<HostFsWatchRuntime['watchNative']>(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const retries: Array<() => void> = [];
    const scheduleRetry = vi.fn((callback: () => void) => {
      retries.push(callback);
      return { dispose: vi.fn() };
    });
    const logWarn = vi.fn();
    let dirExists = false;
    const runtime: HostFsWatchRuntime = {
      platform: 'win32',
      homeDir: '/Users/example',
      watchNative,
      watchFallback: vi.fn(() => { throw new Error('unexpected fallback'); }),
      scheduleRetry,
      exists: () => dirExists,
    };
    const service = new HostFsWatchService(
      runtime,
      { ...stubLog(), warn: logWarn },
    );
    const missingHandle = service.watch('/deleted-worktree', { signal: true });
    await missingHandle.ready;
    expect(watchNative).not.toHaveBeenCalled();
    expect(scheduleRetry).not.toHaveBeenCalled();
    expect(logWarn).not.toHaveBeenCalled();
    await missingHandle.dispose();

    dirExists = true;
    let emitError: ((error: NodeJS.ErrnoException) => void) | undefined;
    const close = vi.fn();
    watchNative.mockImplementation((_root, _onEvent, onError) => {
      emitError = onError;
      return { close, on: vi.fn() };
    });
    const liveHandle = service.watch('/ephemeral-worktree', { signal: true });
    await liveHandle.ready;
    dirExists = false;
    emitError?.(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    expect(close).toHaveBeenCalledTimes(1);
    while (retries.length > 0) {
      retries.shift()!();
    }
    expect(watchNative).toHaveBeenCalledTimes(1);
    expect(logWarn).not.toHaveBeenCalled();
    await liveHandle.dispose();
  });

  it('emits actual changed paths over a single native recursive watch when emitChangedPath is enabled', async () => {
    const existing = new Set<string>(['/sessions', '/sessions/ws1/s1/session-meta/state.json']);
    let listener: ((eventType: string, filename: string | null) => void) | undefined;
    const watchNative = vi.fn((_root, cb) => {
      listener = cb;
      return { close: vi.fn(), on: vi.fn() };
    });
    const watchFallback = vi.fn(() => { throw new Error('unexpected chokidar fallback'); });
    const service = new HostFsWatchService({
      platform: 'win32',
      homeDir: '/Users/example',
      exists: (p) => existing.has(p.replaceAll('\\', '/')),
      watchNative,
      watchFallback,
      scheduleRetry: () => ({ dispose: () => {} }),
    });
    const events: HostFsChange[] = [];
    handle = service.watch('/sessions', {
      signal: true,
      emitChangedPath: true,
      ignored: (p) => p.replaceAll('\\', '/').includes('wire.jsonl'),
    });
    handle.onDidChange((event) => events.push(event));
    await handle.ready;

    expect(watchNative).toHaveBeenCalledTimes(1);
    expect(watchFallback).not.toHaveBeenCalled();

    listener?.('change', 'ws1/s1/agents/main/wire.jsonl');
    listener?.('change', 'ws1/s1/session-meta/state.json');
    listener?.('rename', 'ws1/s2');
    expect(events.map((e) => ({ path: e.path.replaceAll('\\', '/'), action: e.action }))).toEqual([
      { path: '/sessions/ws1/s1/session-meta/state.json', action: 'modified' },
      { path: '/sessions/ws1/s2', action: 'deleted' },
    ]);
  });

  it('detects replaced-directory inode swaps in createDeletedRootSpinDetector without false-positiving on unchanged or zero-inode directories', async () => {
    let identity: { dev: bigint; ino: bigint } | undefined = { dev: 1n, ino: 100n };
    let statError: NodeJS.ErrnoException | undefined;
    const detector = createDeletedRootSpinDetector(
      '/replaced/root',
      () => true,
      () => {
        if (statError !== undefined) throw statError;
        return identity;
      },
    );
    for (let i = 0; i < 8; i += 1) {
      expect(detector()).toBe(false);
    }

    identity = { dev: 1n, ino: 200n };
    let triggered = false;
    for (let i = 0; i < 4; i += 1) {
      if (detector()) triggered = true;
    }
    expect(triggered).toBe(true);

    identity = { dev: 1n, ino: 100n };
    statError = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    let missingTriggered = false;
    for (let i = 0; i < 4; i += 1) {
      if (detector()) missingTriggered = true;
    }
    expect(missingTriggered).toBe(true);

    let zeroExists = true;
    const zeroInoDetector = createDeletedRootSpinDetector(
      '/fat/root',
      () => zeroExists,
      () => ({ dev: 1n, ino: 0n }),
    );
    for (let i = 0; i < 8; i += 1) {
      expect(zeroInoDetector()).toBe(false);
    }
    zeroExists = false;
    let zeroMissing = false;
    for (let i = 0; i < 4; i += 1) {
      if (zeroInoDetector()) zeroMissing = true;
    }
    expect(zeroMissing).toBe(true);

    root = await mkdtemp(join(tmpdir(), 'hostfswatch-inode-swap-'));
    const realDetector = createDeletedRootSpinDetector(root);
    for (let i = 0; i < 8; i += 1) {
      expect(realDetector()).toBe(false);
    }
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    let realTriggered = false;
    for (let i = 0; i < 4; i += 1) {
      if (realDetector()) realTriggered = true;
    }
    expect(realTriggered).toBe(true);
  });

  it('unwatches replaced chokidar paths whose inode changes after observation or ready attachment', () => {
    const emitter = new EventEmitter();
    const unwatched: string[] = [];
    const watchedMap: Record<string, string[]> = { '/ready/dir': [] };
    const fakeWatcher = Object.assign(emitter, {
      getWatched: () => watchedMap,
      unwatch(path: string): Promise<void> {
        unwatched.push(path);
        return Promise.resolve();
      },
    });
    const inodes = new Map<string, bigint>([
      ['/ready/dir', 10n],
      ['/observed/dir', 20n],
      ['/steady/dir', 30n],
    ]);
    guardChokidarDeletedWatchSpin(
      fakeWatcher,
      () => true,
      (path) => {
        const ino = inodes.get(path);
        return ino === undefined ? undefined : { dev: 1n, ino };
      },
    );

    emitter.emit('ready');
    emitter.emit('raw', 'change', '/observed/dir/a.png', { watchedPath: '/observed/dir' });
    emitter.emit('raw', 'change', '/steady/dir/a.png', { watchedPath: '/steady/dir' });

    for (let i = 0; i < 8; i += 1) {
      emitter.emit('raw', 'change', '/steady/dir/a.png', { watchedPath: '/steady/dir' });
    }
    expect(unwatched).toEqual([]);

    inodes.set('/ready/dir', 11n);
    for (let i = 0; i < 4; i += 1) {
      emitter.emit('raw', 'change', '/ready/dir', { watchedPath: '/ready/dir' });
    }
    expect(unwatched).toEqual(['/ready/dir']);

    inodes.set('/observed/dir', 21n);
    for (let i = 0; i < 4; i += 1) {
      emitter.emit('raw', 'change', '/observed/dir', { watchedPath: '/observed/dir' });
    }
    expect(unwatched).toEqual(['/ready/dir', '/observed/dir']);
  });

  it('closes the real chokidar closer for a replaced nested directory on Windows and POSIX', async () => {
    root = await mkdtemp(join(tmpdir(), 'hostfswatch-chokidar-nested-'));
    const nested = join(root, 'nested');
    await mkdir(nested, { recursive: true });
    const watcher = new FSWatcher({
      ignoreInitial: true,
      persistent: false,
      followSymlinks: false,
    });
    try {
      guardChokidarDeletedWatchSpin(watcher);
      const ready = new Promise<void>((resolve) => {
        watcher.once('ready', () => resolve());
      });
      watcher.add(root);
      await ready;

      const normalizeKey = (value: string): string => {
        const slash = value.replaceAll('\\', '/').replace(/\/+$/u, '');
        return process.platform === 'win32' ? slash.toLowerCase() : slash;
      };
      const nestedKey = normalizeKey(nested);
      expect(
        [...watcher._closers.keys()].some((key) => normalizeKey(key) === nestedKey),
      ).toBe(true);

      await rm(nested, { recursive: true, force: true });
      await mkdir(nested, { recursive: true });

      for (let i = 0; i < 4; i += 1) {
        watcher.emit('raw', 'change', nested, { watchedPath: nested });
      }
      expect(
        [...watcher._closers.keys()].some((key) => normalizeKey(key) === nestedKey),
      ).toBe(false);

      let postCloseNestedEvents = 0;
      watcher.on('raw', (_eventName, _path, details) => {
        const watchedPath = typeof details === 'object' && details !== null && 'watchedPath' in details
          ? (details as { readonly watchedPath?: unknown }).watchedPath
          : undefined;
        if (typeof watchedPath === 'string' && normalizeKey(watchedPath) === nestedKey) {
          postCloseNestedEvents += 1;
        }
      });
      await writeFile(join(nested, 'after-replace.txt'), 'fresh');
      await wait(150);
      expect(postCloseNestedEvents).toBe(0);
    } finally {
      await watcher.close();
    }
  });

  it('closes a spinning SignalWatchHandle on directory replacement, rebinds to the new inode, and bounds repeated replacement loops', async () => {
    let currentIno = 100n;
    const attempts: Array<{
      readonly watcher: TestNativeWatcher;
      readonly emit: (eventType: string, filename: string | null) => void;
    }> = [];
    const retries: Array<{ readonly delayMs: number; readonly run: () => void }> = [];
    const warnings: string[] = [];
    const runtime: HostFsWatchRuntime = {
      platform: 'win32',
      homeDir: '/Users/example',
      exists: () => true,
      stat: () => ({ dev: 1n, ino: currentIno }),
      watchNative: (_root, listener, onError) => {
        const watcher = new TestNativeWatcher();
        watcher.on('error', onError);
        attempts.push({
          watcher,
          emit: (eventType, filename) => listener(eventType, filename),
        });
        return watcher;
      },
      watchFallback: () => {
        throw new Error('unexpected fallback');
      },
      scheduleRetry: (callback, delayMs) => {
        retries.push({ delayMs, run: callback });
        return { dispose: () => {} };
      },
    };
    const service = new HostFsWatchService(runtime, {
      ...stubLog(),
      warn: (message: string) => warnings.push(message),
    });
    const events: HostFsChange[] = [];
    handle = service.watch('/ephemeral/render', { signal: true, recursive: false });
    handle.onDidChange((event) => events.push(event));
    await handle.ready;

    currentIno = 200n;
    for (let i = 0; i < 6; i += 1) {
      attempts[0]!.emit('change', 'page_1.png');
    }
    expect(attempts[0]!.watcher.closed).toBe(true);
    expect(retries).toHaveLength(1);
    expect(retries[0]!.delayMs).toBe(1000);

    retries[0]!.run();
    expect(attempts).toHaveLength(2);
    const eventsAfterRebind = events.length;
    attempts[1]!.emit('change', 'page_2.png');
    expect(events.length).toBe(eventsAfterRebind + 1);

    for (let round = 1; round <= 4; round += 1) {
      currentIno += 1n;
      const active = attempts.at(-1)!;
      for (let i = 0; i < 4; i += 1) {
        active.emit('change', 'spin.png');
      }
      expect(active.watcher.closed).toBe(true);
      if (round < 4) {
        retries.at(-1)!.run();
      }
    }

    expect(attempts).toHaveLength(5);
    expect(retries.map((retry) => retry.delayMs)).toEqual([1000, 2000, 4000, 8000]);
    expect(warnings).toEqual(['native recursive filesystem watch disabled after repeated errors']);
  });
});
