import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { atomicWrite, atomicWriteJson, atomicWriteSync } from '@kiki/kaos/atomic-fs';
import { join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupOrphanWindowStateTempFiles,
  flushWindowState,
  flushWindowStateSync,
  isOrphanWindowStateTempFileName,
  readWindowState,
  windowStateFilePath,
  WindowStateLifecycle,
  WindowStatePersistence,
  writeWindowState,
  type PersistedWindowState,
  type WindowStateDiagnosticEvent,
} from '#/main/windowState';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kiki-window-state-'));
  tempDirs.push(dir);
  return dir;
}

function makeState(index: number): PersistedWindowState {
  return {
    x: 100 + index * 10,
    y: 80 + index * 5,
    width: 1200 + index,
    height: 800 + index,
    isMaximized: false,
    isFullScreen: false,
  };
}

function createDeferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(async () => {
  await flushWindowState();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('windowState persistence', () => {
  it('serializes and coalesces concurrent writeWindowState calls without leaving .stage/.tmp files', async () => {
    const dir = makeTempDir();
    const states = Array.from({ length: 30 }, (_, index) => makeState(index));

    // Burst 1: same-tick concurrent calls, followed by staggered waves across ticks.
    const firstBatch = states.slice(0, 15).map((state) => writeWindowState(dir, state));
    await Promise.resolve();
    const secondBatch = states.slice(15).map((state) => writeWindowState(dir, state));

    await Promise.all([...firstBatch, ...secondBatch]);

    const persisted = await readWindowState(dir);
    expect(persisted).toEqual(states.at(-1));
    expect(readdirSync(dir)).toEqual(['window-state.json']);
  });

  it('guarantees max concurrency of 1, coalesces superseded writes, and reports failed vs drained flush outcomes', async () => {
    const dir = makeTempDir();
    const firstStarted = createDeferred();
    const releaseFirst = createDeferred();

    let inFlight = 0;
    let maxConcurrency = 0;
    const writtenWidths: number[] = [];

    const persistence = new WindowStatePersistence({
      writeJson: async (filePath, state, signal) => {
        inFlight += 1;
        maxConcurrency = Math.max(maxConcurrency, inFlight);
        writtenWidths.push(state.width);
        try {
          if (writtenWidths.length === 1) {
            firstStarted.resolve();
            await releaseFirst.promise;
          }
          await atomicWriteJson(filePath, state, {
            indent: 2,
            preserveDestinationOnError: true,
            signal,
          });
        } finally {
          inFlight -= 1;
        }
      },
    });

    const p1 = persistence.write(dir, makeState(1));
    await firstStarted.promise;

    // Enqueue 8 more updates while write #1 is actively running on disk.
    const queued = Array.from({ length: 8 }, (_, idx) => persistence.write(dir, makeState(idx + 2)));
    expect(persistence.hasInFlightWrite(dir)).toBe(true);

    releaseFirst.resolve();
    const drainResult = await persistence.flush(dir);
    await Promise.all([p1, ...queued]);

    expect(drainResult).toEqual({ status: 'drained' });
    expect(maxConcurrency).toBe(1);
    // Only state 1 and coalesced final state 9 hit disk; intermediate states 2..8 were coalesced.
    expect(writtenWidths).toEqual([1201, 1209]);
    expect(persistence.hasInFlightWrite(dir)).toBe(false);
    expect(await readWindowState(dir)).toEqual(makeState(9));
    expect(readdirSync(dir)).toEqual(['window-state.json']);

    // A terminal write failure must report status: 'failed' from flush(), and a subsequent write must recover.
    const failGate = createDeferred();
    let failCount = 1;
    const resilient = new WindowStatePersistence({
      writeJson: async (filePath, state, signal) => {
        if (failCount > 0) {
          failCount -= 1;
          await failGate.promise;
          throw new Error('simulated EPERM');
        }
        await atomicWriteJson(filePath, state, {
          indent: 2,
          preserveDestinationOnError: true,
          signal,
        });
      },
    });

    const failingOnlyError = resilient.write(dir, makeState(20)).then(
      () => null,
      (error: unknown) => error,
    );
    await Promise.resolve();
    const failFlushPromise = resilient.flush(dir);
    failGate.resolve();

    const failFlushResult = await failFlushPromise;
    expect(await failingOnlyError).toBeInstanceOf(Error);
    expect(((await failingOnlyError) as Error).message).toBe('simulated EPERM');
    expect(failFlushResult.status).toBe('failed');
    if (failFlushResult.status === 'failed') {
      expect(failFlushResult.error).toBeInstanceOf(Error);
      expect((failFlushResult.error as Error).message).toBe('simulated EPERM');
    }

    const recoveredWrite = resilient.write(dir, makeState(21));
    expect(await resilient.flush(dir)).toEqual({ status: 'drained' });
    await expect(recoveredWrite).resolves.toBeUndefined();
    expect(await readWindowState(dir)).toEqual(makeState(21));
    expect(readdirSync(dir)).toEqual(['window-state.json']);
  });

  it('sweeps only stale orphan window-state temp files on startup/read while preserving current-process temps and unrelated files', async () => {
    const dir = makeTempDir();
    const oldPid = process.pid + 10_000;
    const saved = makeState(5);

    writeFileSync(windowStateFilePath(dir), `${JSON.stringify(saved, null, 2)}\n`, 'utf8');
    writeFileSync(join(dir, `window-state.json.stage.${oldPid}.deadbeef`), 'partial', 'utf8');
    writeFileSync(join(dir, `window-state.json.tmp.${oldPid}.cafebabe`), 'partial', 'utf8');
    writeFileSync(join(dir, `window-state.json.tmp.${oldPid}.0123abcd.ready`), 'partial', 'utf8');
    writeFileSync(join(dir, `window-state.json.stage.${process.pid}.11223344`), 'in-flight', 'utf8');
    writeFileSync(join(dir, `window-state.json.tmp.${process.pid}.55667788`), 'in-flight', 'utf8');
    writeFileSync(join(dir, 'window-state.json.bak'), 'backup', 'utf8');
    writeFileSync(join(dir, 'Preferences'), '{}', 'utf8');
    writeFileSync(join(dir, `notifications-registry.json.stage.${oldPid}.abcdef01`), '{}', 'utf8');
    mkdirSync(join(dir, `window-state.json.stage.${oldPid}.faceb00c`));

    expect(isOrphanWindowStateTempFileName(`window-state.json.stage.${oldPid}.deadbeef`)).toBe(true);
    expect(isOrphanWindowStateTempFileName(`window-state.json.stage.${process.pid}.deadbeef`)).toBe(false);
    expect(isOrphanWindowStateTempFileName('window-state.json')).toBe(false);

    const loaded = await readWindowState(dir);
    expect(loaded).toEqual(saved);

    const remaining = readdirSync(dir).toSorted();
    expect(remaining).toEqual(
      [
        'Preferences',
        `notifications-registry.json.stage.${oldPid}.abcdef01`,
        'window-state.json',
        'window-state.json.bak',
        `window-state.json.stage.${oldPid}.faceb00c`,
        `window-state.json.stage.${process.pid}.11223344`,
        `window-state.json.tmp.${process.pid}.55667788`,
      ].toSorted(),
    );

    // Even when window-state.json is absent, readWindowState still removes historical orphans.
    const emptyDir = makeTempDir();
    writeFileSync(join(emptyDir, `window-state.json.stage.${oldPid}.99887766`), 'partial', 'utf8');
    expect(await readWindowState(emptyDir)).toBeNull();
    expect(readdirSync(emptyDir)).toEqual([]);

    // Nonexistent directory never throws.
    expect(await cleanupOrphanWindowStateTempFiles(join(emptyDir, 'missing-subdir'))).toBe(0);
  });

  it('freezes writes after update-install final snapshot so updater-triggered close never enqueues an orphaned write, while hiding UI before slow I/O', async () => {
    const dir = makeTempDir();
    const events: string[] = [];
    let asyncWriteCount = 0;
    let syncWriteCount = 0;

    const persistence = new WindowStatePersistence({
      writeJson: async (filePath, state, signal) => {
        asyncWriteCount += 1;
        events.push(`async-write:${state.width}`);
        await atomicWriteJson(filePath, state, {
          indent: 2,
          preserveDestinationOnError: true,
          signal,
        });
      },
      writeSync: (userDataDir, state) => {
        syncWriteCount += 1;
        events.push(`sync-write-start:${state.width}`);
        // Simulate noticeably slow sync disk I/O to prove UI/tray hide happens strictly before it.
        const until = Date.now() + 15;
        while (Date.now() < until) {
          // intentional short busy spin for ordering proof
        }
        atomicWriteSync(windowStateFilePath(userDataDir), `${JSON.stringify(state, null, 2)}\n`);
        events.push(`sync-write-end:${state.width}`);
      },
    });

    const diagnostics: WindowStateDiagnosticEvent[] = [];
    const lifecycle = new WindowStateLifecycle({
      userDataDir: dir,
      persistence,
      onDiagnostic: (event) => {
        diagnostics.push(event);
      },
    });

    // 1. Existing window normal resize and close-to-tray saves work normally.
    lifecycle.persistWindowBounds(makeState(1));
    expect(await persistence.flush(dir)).toEqual({ status: 'drained' });
    expect(asyncWriteCount).toBe(1);
    expect(await readWindowState(dir)).toEqual(makeState(1));

    // 2. Update install sequence: prepareDaemonForUpdate drains -> markInstallingUpdate(true) hides UI/tray then sync-flushes final snapshot.
    expect(await lifecycle.drainBeforeExit()).toEqual({ status: 'drained' });
    const finalUpdateBounds = makeState(50);
    const syncResult = lifecycle.beginImmediateQuit({
      captureFinalBounds: () => {
        events.push('capture-final-bounds');
        return finalUpdateBounds;
      },
      hideUi: () => {
        events.push('hide-window-and-destroy-tray');
      },
      flushSyncAfterHide: true,
    });
    expect(syncResult).toEqual({ status: 'flushed' });

    // Window & tray MUST be hidden strictly before slow sync disk I/O begins.
    expect(events.slice(-4)).toEqual([
      'capture-final-bounds',
      'hide-window-and-destroy-tray',
      'sync-write-start:1250',
      'sync-write-end:1250',
    ]);
    expect(syncWriteCount).toBe(1);

    // 3. Updater calls app.quit() -> Electron fires win.on('close') and trailing resize/move -> must enqueue ZERO new writes.
    lifecycle.persistWindowBounds(makeState(51));
    lifecycle.persistWindowBounds(makeState(52));
    await Promise.resolve();
    expect(persistence.hasInFlightWrite(dir)).toBe(false);
    expect(asyncWriteCount).toBe(1);
    expect(syncWriteCount).toBe(1);
    expect(await readWindowState(dir)).toEqual(finalUpdateBounds);
    expect(readdirSync(dir)).toEqual(['window-state.json']);
    expect(diagnostics).toEqual([]);

    // 4. If downloadAndInstall fails before quitting, resetAfterAbortedUpdate restores normal bounds saving.
    lifecycle.resetAfterAbortedUpdate();
    lifecycle.persistWindowBounds(makeState(60));
    expect(await persistence.flush(dir)).toEqual({ status: 'drained' });
    expect(asyncWriteCount).toBe(2);
    expect(await readWindowState(dir)).toEqual(makeState(60));

    // 5. Ordinary first close (closeToTray=false): persistWindowBounds -> finalizeExit flushes synchronously and freezes subsequent close.
    const ordinaryDir = makeTempDir();
    let exited = 0;
    const ordinaryLifecycle = new WindowStateLifecycle({
      userDataDir: ordinaryDir,
      persistence,
    });
    const closeBounds = makeState(70);
    ordinaryLifecycle.persistWindowBounds(closeBounds);
    ordinaryLifecycle.finalizeExit({
      hideUi: () => {
        events.push('ordinary-hide');
      },
      exit: () => {
        exited += 1;
      },
    });
    expect(exited).toBe(1);
    expect(JSON.parse(readFileSync(windowStateFilePath(ordinaryDir), 'utf8'))).toEqual(closeBounds);
    expect(readdirSync(ordinaryDir)).toEqual(['window-state.json']);

    // Trailing close after finalizeExit is ignored cleanly.
    const countBefore = asyncWriteCount;
    ordinaryLifecycle.persistWindowBounds(makeState(71));
    await Promise.resolve();
    expect(asyncWriteCount).toBe(countBefore);
  });

  it('aborts a slow write already in real atomicWrite staging phase on timeout, unlinks .stage.*, preserves last good file, and recovers', async () => {
    const dir = makeTempDir();
    const goodState = makeState(3);
    writeFileSync(windowStateFilePath(dir), `${JSON.stringify(goodState, null, 2)}\n`, 'utf8');

    const stagingCreated = createDeferred();
    let seenStageFileDuringSync: string | undefined;
    let simulateSlowStage = true;

    const persistence = new WindowStatePersistence({
      writeJson: async (filePath, state, signal) => {
        if (!simulateSlowStage) {
          await atomicWriteJson(filePath, state, {
            indent: 2,
            preserveDestinationOnError: true,
            signal,
          });
          return;
        }
        await atomicWrite(
          filePath,
          `${JSON.stringify(state, null, 2)}\n`,
          async () => {
            seenStageFileDuringSync = readdirSync(dir).find((name) =>
              name.startsWith(`window-state.json.stage.${process.pid}.`),
            );
            stagingCreated.resolve();
            // Stay parked until flush() aborts the signal — never manually released by the test.
            await new Promise<void>((_, reject) => {
              if (signal?.aborted) {
                reject(signal.reason ?? new Error('aborted'));
                return;
              }
              signal?.addEventListener(
                'abort',
                () => {
                  reject(signal.reason ?? new Error('aborted'));
                },
                { once: true },
              );
            });
          },
          undefined,
          signal,
          true,
        );
      },
    });

    const slowWriteError = persistence.write(dir, makeState(99)).then(
      () => null,
      (error: unknown) => error,
    );
    await stagingCreated.promise;
    // Prove a real .stage.<pid>.<hex> file is actively sitting on disk right now.
    expect(seenStageFileDuringSync).toMatch(new RegExp(`^window-state\\.json\\.stage\\.${process.pid}\\.[0-9a-f]+$`));
    expect(readdirSync(dir)).toContain(seenStageFileDuringSync);

    // Enqueue a trailing write and verify flushSync refuses to race while staging write is in flight.
    const trailingWriteError = persistence.write(dir, makeState(100)).then(
      () => null,
      (error: unknown) => error,
    );
    expect(persistence.flushSync(dir)).toEqual({ status: 'in_flight' });

    const diagnostics: Array<{ event: WindowStateDiagnosticEvent; error: unknown }> = [];
    const lifecycle = new WindowStateLifecycle({
      userDataDir: dir,
      persistence,
      quitFlushTimeoutMs: 50,
      abortCleanupGraceMs: 250,
      onDiagnostic: (event, error) => {
        diagnostics.push({ event, error });
      },
    });

    const drainResult = await lifecycle.drainBeforeExit();

    // Immediately upon timeout return (without manually releasing anything), stage file is gone and last good file is intact.
    expect(drainResult.status).toBe('timed_out');
    if (drainResult.status === 'timed_out') {
      expect(drainResult.aborted).toBe(true);
    }
    expect(persistence.hasInFlightWrite(dir)).toBe(false);
    expect(readdirSync(dir)).toEqual(['window-state.json']);
    expect(JSON.parse(readFileSync(windowStateFilePath(dir), 'utf8'))).toEqual(goodState);
    expect(diagnostics.map((item) => item.event)).toEqual(['drain_timed_out']);
    expect(await slowWriteError).toMatchObject({ name: 'AbortError' });
    expect(await trailingWriteError).toMatchObject({ name: 'AbortError' });

    // Subsequent normal writes recover cleanly.
    simulateSlowStage = false;
    const recoveredState = makeState(101);
    await persistence.write(dir, recoveredState);
    expect(await persistence.flush(dir)).toEqual({ status: 'drained' });
    expect(await readWindowState(dir)).toEqual(recoveredState);
    expect(readdirSync(dir)).toEqual(['window-state.json']);
  });

  it('reports sync flush failures honestly and still exits in bounded time on un-abortable I/O', async () => {
    // 1. Default sync flush path succeeds cleanly and leaves zero temp files.
    const syncDir = makeTempDir();
    const closeState = makeState(42);
    const queuedPromise = writeWindowState(syncDir, closeState);
    expect(flushWindowStateSync(syncDir)).toEqual({ status: 'flushed' });
    expect(JSON.parse(readFileSync(windowStateFilePath(syncDir), 'utf8'))).toEqual(closeState);
    expect(readdirSync(syncDir)).toEqual(['window-state.json']);
    await expect(queuedPromise).resolves.toBeUndefined();

    // 2. Sync flush failure is reported as status: 'failed' + diagnostic, never misclassified as 'flushed'.
    const failSyncDir = makeTempDir();
    const failingPersistence = new WindowStatePersistence({
      writeSync: () => {
        throw new Error('EACCES: read-only directory');
      },
    });
    const diagnostics: WindowStateDiagnosticEvent[] = [];
    let exitedOnSyncFail = 0;
    const failLifecycle = new WindowStateLifecycle({
      userDataDir: failSyncDir,
      persistence: failingPersistence,
      onDiagnostic: (event) => {
        diagnostics.push(event);
      },
    });
    failLifecycle.persistWindowBounds(makeState(12));
    failLifecycle.finalizeExit({
      hideUi: () => undefined,
      exit: () => {
        exitedOnSyncFail += 1;
      },
    });
    await Promise.resolve();
    expect(exitedOnSyncFail).toBe(1);
    expect(diagnostics).toEqual(['sync_flush_failed']);

    // 3. Un-abortable wedged I/O still exits within bounded timeout + cleanup grace without hanging indefinitely.
    const wedgedDir = makeTempDir();
    const releaseWedged = createDeferred();
    const wedgedStarted = createDeferred();
    const wedgedPersistence = new WindowStatePersistence({
      writeJson: async () => {
        wedgedStarted.resolve();
        await releaseWedged.promise;
      },
    });
    const wedgedWrite = wedgedPersistence.write(wedgedDir, makeState(7));
    await wedgedStarted.promise;

    const wedgedDiagnostics: WindowStateDiagnosticEvent[] = [];
    const exitDone = createDeferred();
    const wedgedLifecycle = new WindowStateLifecycle({
      userDataDir: wedgedDir,
      persistence: wedgedPersistence,
      quitFlushTimeoutMs: 30,
      abortCleanupGraceMs: 40,
      onDiagnostic: (event) => {
        wedgedDiagnostics.push(event);
      },
    });

    const before = Date.now();
    wedgedLifecycle.finalizeExit({
      hideUi: () => undefined,
      exit: () => {
        exitDone.resolve();
      },
    });
    await exitDone.promise;
    expect(Date.now() - before).toBeLessThan(1_000);
    expect(wedgedDiagnostics).toEqual(['drain_timed_out']);

    // Release the test handle only after exit already fired so afterEach can remove temp dir cleanly.
    releaseWedged.resolve();
    await wedgedWrite.catch(() => undefined);
  });
});
