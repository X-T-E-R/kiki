import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SqliteSearchHost } from '../../src/search/sqlite/host';

const hosts: SqliteSearchHost[] = [];
const homes: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0)) await host.close();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

describe('SqliteSearchHost IPC disconnect handling', () => {
  it('handles IPC channel close before process exit with a single onExit and no spawn-error', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-sqlite-ipc-'));
    homes.push(home);
    const script = join(home, 'disconnect-then-exit.mjs');
    await writeFile(
      script,
      [
        "process.send?.({ type: 'ready', writer: true });",
        "process.on('message', (msg) => {",
        "  if (msg?.type === 'sync') {",
        '    process.disconnect?.();',
        '    setTimeout(() => process.exit(1), 150);',
        '  }',
        '});',
      ].join('\n'),
    );

    const stderrLines: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array, ...args: unknown[]) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return origWrite(chunk, ...(args as []));
    }) as typeof process.stderr.write);

    let restartCount = 0;
    const timers: NodeJS.Timeout[] = [];
    const host = new SqliteSearchHost({
      database: join(home, 'index.sqlite'),
      indexerEntry: script,
      heartbeatMs: 15,
      backoffMs: [5_000],
      scheduleRestart: () => {
        restartCount++;
        const timer = setTimeout(() => {}, 60_000);
        timers.push(timer);
        return timer;
      },
    });
    hosts.push(host);

    await host.open();
    const child = host['child']!;
    try { if (child.pid) setPriority(child.pid, 0); } catch {}
    await expect.poll(() => host['ready'], { timeout: 10_000 }).toBe(true);

    const closedErr = Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' });
    child.emit('error', closedErr);

    expect(host['child']).toBe(child);
    expect(restartCount).toBe(0);

    host.sync([{ id: 'trigger', dir: home, workspaceId: 'w1', updatedAt: 1 }]);
    await expect.poll(() => child.connected, { timeout: 5_000 }).toBe(false);
    expect(() => host.sync([{ id: 'after-disconnect', dir: home, workspaceId: 'w1', updatedAt: 2 }])).not.toThrow();

    await expect.poll(() => restartCount, { timeout: 5_000 }).toBe(1);
    for (const timer of timers) clearTimeout(timer);

    const joined = stderrLines.join('');
    expect(joined).not.toContain('search indexer spawn:');
    expect(joined).not.toContain('signal=spawn-error');
    expect(joined).toContain('search indexer exited code=1 signal=null');
    expect(host['failures']).toBe(1);
  });

  it('completes multi-page inventory sync when child.send signals backpressure (returns false)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-sqlite-backpressure-'));
    homes.push(home);
    const script = join(home, 'paged-indexer.mjs');
    await writeFile(
      script,
      [
        "process.send?.({ type: 'ready', writer: true });",
        'let pages = 0;',
        'let total = 0;',
        "process.on('message', (msg) => {",
        "  if (msg?.type === 'sync') {",
        '    pages += 1;',
        '    total += (msg.sessions ?? []).length;',
        '    if (msg.last) {',
        "      process.send?.({ type: 'inventory_synced', revision: msg.revision, pages, total });",
        "      process.send?.({ type: 'status', status: { state: 'ready', indexedSessions: total, totalSessions: total, documents: total, filesPending: 0, stale: false, lastBatchMs: 1 } });",
        '    }',
        '  }',
        '});',
      ].join('\n'),
    );

    const host = new SqliteSearchHost({
      database: join(home, 'index.sqlite'),
      indexerEntry: script,
      heartbeatMs: 5_000,
    });
    hosts.push(host);

    await host.open();
    const child = host['child']!;
    try { if (child.pid) setPriority(child.pid, 0); } catch {}
    await expect.poll(() => host['ready'], { timeout: 10_000 }).toBe(true);

    const origSend = child.send.bind(child);
    let syncCalls = 0;
    vi.spyOn(child, 'send').mockImplementation(((message: unknown, ...rest: unknown[]) => {
      const result = (origSend as (...args: unknown[]) => boolean)(message, ...rest);
      if (typeof message === 'object' && message !== null && (message as { type?: string }).type === 'sync') {
        syncCalls += 1;
        if (syncCalls === 1) return false;
      }
      return result;
    }) as typeof child.send);

    const sessions = Array.from({ length: 2_050 }, (_, idx) => ({
      id: `session-${idx}`,
      dir: home,
      workspaceId: 'w1',
      updatedAt: idx + 1,
    }));
    host.sync(sessions);

    await expect.poll(() => host.snapshot().indexedSessions, { timeout: 10_000 }).toBe(2_050);
    expect(syncCalls).toBe(3);
  });

  it('clears in-flight inventoryBatch on reindex and handles synchronous send callback without wedging', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-sqlite-reindex-race-'));
    homes.push(home);
    const script = join(home, 'reindex-indexer.mjs');
    await writeFile(
      script,
      [
        "process.send?.({ type: 'ready', writer: true });",
        'const seenSyncRevisions = [];',
        "process.on('message', (msg) => {",
        "  if (msg?.type === 'sync') {",
        '    seenSyncRevisions.push(msg.revision);',
        '    if (msg.last) {',
        "      process.send?.({ type: 'inventory_synced', revision: msg.revision });",
        "      process.send?.({ type: 'status', status: { state: 'ready', indexedSessions: seenSyncRevisions.length, totalSessions: seenSyncRevisions.length, documents: 0, filesPending: 0, stale: false, lastBatchMs: 1 } });",
        '    }',
        "  } else if (msg?.type === 'reindex') {",
        "    process.send?.({ type: 'reindexed', id: msg.id, sessions: msg.sessions.length, documents: 0 });",
        '  }',
        '});',
      ].join('\n'),
    );

    const host = new SqliteSearchHost({
      database: join(home, 'index.sqlite'),
      indexerEntry: script,
      heartbeatMs: 5_000,
    });
    hosts.push(host);

    await host.open();
    const child = host['child']!;
    try { if (child.pid) setPriority(child.pid, 0); } catch {}
    await expect.poll(() => host['ready'], { timeout: 10_000 }).toBe(true);

    const origSend = child.send.bind(child);
    let syncSendCount = 0;
    let deferredCallback: ((err: Error | null) => void) | undefined;
    vi.spyOn(child, 'send').mockImplementation(((message: unknown, ...rest: unknown[]) => {
      const cb = typeof rest[0] === 'function' ? (rest[0] as (err: Error | null) => void) : undefined;
      if (typeof message === 'object' && message !== null && (message as { type?: string }).type === 'sync') {
        syncSendCount += 1;
        if (syncSendCount === 1) {
          deferredCallback = cb;
          return false;
        }
        if (cb) cb(null);
        return false;
      }
      return (origSend as (...args: unknown[]) => boolean)(message, ...rest);
    }) as typeof child.send);

    const initialSessions = Array.from({ length: 2_050 }, (_, idx) => ({
      id: `stale-${idx}`,
      dir: home,
      workspaceId: 'w1',
      updatedAt: idx + 1,
    }));
    host.sync(initialSessions);
    expect(syncSendCount).toBe(1);
    expect(host['inventoryBatch']?.draining).toBe(true);

    const reindexResult = await host.reindex([{ id: 'fresh-1', dir: home, workspaceId: 'w1', updatedAt: 9999 }]);
    expect(reindexResult.sessions).toBe(1);
    expect(host['inventoryBatch']).toBeUndefined();

    deferredCallback?.(null);
    expect(syncSendCount).toBe(1);

    host.sync(initialSessions);
    expect(syncSendCount).toBe(4);
    expect(host['inventoryBatch']).toBeUndefined();
  });

  it('retires idle query reader workers after readerIdleTimeoutMs and reopens cleanly on next search', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-sqlite-reader-idle-'));
    homes.push(home);
    const queryScript = join(home, 'fake-query-worker.mjs');
    await writeFile(
      queryScript,
      [
        "import { parentPort, threadId } from 'node:worker_threads';",
        "parentPort.postMessage({ type: 'ready' });",
        "parentPort.on('message', (msg) => {",
        "  if (msg?.type === 'search') {",
        "    parentPort.postMessage({ type: 'result', id: msg.id, value: { rows: [], hasMore: false, pageToken: String(threadId) } });",
        '  }',
        '});',
      ].join('\n'),
    );

    const host = new SqliteSearchHost({
      database: join(home, 'index.sqlite'),
      queryEntry: queryScript,
      readerIdleTimeoutMs: 60,
    });
    hosts.push(host);

    const fakeQuery = { raw: 'hello', mode: 'terms', phrases: ['hello'], terms: ['hello'], sort: 'score', limit: 10, role: 'all', includeToolOutput: false } as unknown as Parameters<SqliteSearchHost['search']>[0];
    const first = await host.search(fakeQuery);
    expect(host.snapshot().queryWorkers).toBe(1);

    await vi.waitFor(() => {
      expect(host.snapshot().queryWorkers).toBe(0);
    }, { timeout: 2_000 });

    const second = await host.search(fakeQuery);
    expect(host.snapshot().queryWorkers).toBe(1);
    expect(second.pageToken).not.toBe(first.pageToken);
  });
});
