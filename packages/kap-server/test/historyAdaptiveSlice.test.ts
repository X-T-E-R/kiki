import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IHistoryArchive, Scope } from '@kiki/agent-core-v2';

import { HISTORY_NAV_SCAN_BYTES, HISTORY_NAV_SCAN_RECORDS, HistoryLocatorStore } from '../src/services/history/historyLocatorStore';
import { HistoryNavigationDb } from '../src/services/history/historyNavigationDb';
import { historyArchiveSeed } from '../src/services/historyArchive';
import type { TranscriptService } from '../src/services/transcript/transcriptService';

const ENV_KEYS = ['KIKI_HISTORY_NAV_SCAN_BYTES', 'KIKI_HISTORY_NAV_SCAN_RECORDS',
  'KIKI_HISTORY_NAV_SLICE_BUDGET_MS', 'KIKI_HISTORY_NAV_MAX_ADAPTIVE_BYTES'] as const;

function clearAdaptiveEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}

function noteWire(count: number, padBytes: number): string {
  return line({ type: 'note', pad: 'x'.repeat(padBytes) }).repeat(count);
}

function smallNoteWire(count: number): string {
  return Array.from({ length: count }, (_unused, index) => line({ type: 'note', index, pad: 'x'.repeat(500) })).join('');
}

function needleTurnWire(noteCount: number): string {
  return noteWire(noteCount, 1 << 20) + line({ type: 'turn.prompt', turnId: 0, promptId: 'p0',
    origin: { kind: 'user' }, time: 1000, input: [{ type: 'text', text: 'needle adaptive tail' }] });
}

function needleTurnWireWithTimes(times: readonly number[]): string {
  return times.map((time, turnId) => line({ type: 'turn.prompt', turnId, promptId: `p${turnId}`,
    origin: { kind: 'user' }, time, input: [{ type: 'text', text: `needle turn ${turnId}` }] })).join('');
}

function transcriptFor(wirePath: string): TranscriptService {
  return { historyWireLocation: async () => ({ workspaceId: 'ws', wirePath }) } as unknown as TranscriptService;
}

let dirs: string[] = [];
let closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  clearAdaptiveEnv();
  dirs = [];
  closers = [];
});

afterEach(async () => {
  for (const close of closers.toReversed()) await close().catch(() => undefined);
  closers = [];
  clearAdaptiveEnv();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function openStore(dir: string, wirePath: string, name: string): {
  readonly db: ReturnType<typeof HistoryNavigationDb.lazy>;
  readonly nav: HistoryLocatorStore;
} {
  const db = HistoryNavigationDb.lazy(join(dir, `${name}.sqlite`));
  closers.push(() => db.close());
  return { db, nav: new HistoryLocatorStore(db, transcriptFor(wirePath)) };
}

describe('history adaptive slices', () => {
  it('advances past the base slice under the default budget and stops at the base slice with a zero budget', async () => {
    expect(HISTORY_NAV_SCAN_BYTES).toBe(8 << 20);
    expect(HISTORY_NAV_SCAN_RECORDS).toBe(50_000);
    const dir = await tempDir('history-adaptive-default-');
    const wirePath = join(dir, 'wire.jsonl');
    const wire = noteWire(18, 1 << 20);
    const fileSize = Buffer.byteLength(wire);
    await writeFile(wirePath, wire);
    const adaptive = openStore(dir, wirePath, 'adaptive');
    let ticks = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
      ticks += 10;
      return ticks;
    });
    let extended: Awaited<ReturnType<HistoryLocatorStore['scan']>> | undefined;
    try {
      await adaptive.nav.scan('warm', 'main');
      extended = await adaptive.nav.scan('s', 'main');
    } finally {
      clock.mockRestore();
    }
    expect(extended).toBeDefined();
    expect(extended?.bytesRead).toBeGreaterThan(HISTORY_NAV_SCAN_BYTES);
    expect(extended?.nextByteOffset).toBeGreaterThan(HISTORY_NAV_SCAN_BYTES);
    expect(extended?.nextByteOffset).toBeLessThanOrEqual(fileSize);
    process.env['KIKI_HISTORY_NAV_SLICE_BUDGET_MS'] = '0';
    const fixed = openStore(dir, wirePath, 'fixed');
    const stopped = await fixed.nav.scan('s', 'main');
    expect(stopped?.bytesRead).toBe(HISTORY_NAV_SCAN_BYTES);
    expect(stopped?.nextByteOffset).toBeGreaterThan(0);
    expect(stopped?.nextByteOffset).toBeLessThan(fileSize);
    expect(stopped?.complete).toBe(false);
    expect(stopped?.incompleteReason).toBe('byte_budget');
  });

  it('disables artificial byte and record caps at zero while preserving explicit positive limits', async () => {
    const dir = await tempDir('history-adaptive-zero-');
    const smallPath = join(dir, 'small.jsonl');
    const small = smallNoteWire(120);
    const smallSize = Buffer.byteLength(small);
    await writeFile(smallPath, small);
    const largePath = join(dir, 'large.jsonl');
    const large = noteWire(18, 1 << 20);
    const largeSize = Buffer.byteLength(large);
    await writeFile(largePath, large);
    process.env['KIKI_HISTORY_NAV_SCAN_RECORDS'] = '3';
    const capped = openStore(dir, smallPath, 'records-capped');
    const cappedScan = await capped.nav.scan('s', 'main');
    expect(cappedScan?.recordsRead).toBe(3);
    expect(cappedScan?.complete).toBe(false);
    expect(cappedScan?.nextByteOffset).toBeLessThan(smallSize);
    process.env['KIKI_HISTORY_NAV_SCAN_RECORDS'] = '0';
    const unlimitedRecords = openStore(dir, smallPath, 'records-unlimited');
    const fullSmall = await unlimitedRecords.nav.scan('s', 'main');
    expect(fullSmall?.recordsRead).toBe(120);
    expect(fullSmall?.complete).toBe(true);
    expect(fullSmall?.nextByteOffset).toBe(smallSize);
    const explicitRecords = openStore(dir, smallPath, 'records-explicit');
    const twoRecords = await explicitRecords.nav.scan('s', 'main', undefined, undefined, undefined, { maxRecords: 2 });
    expect(twoRecords?.recordsRead).toBe(2);
    expect(twoRecords?.complete).toBe(false);
    const explicitRecordsZero = openStore(dir, smallPath, 'records-explicit-zero');
    const allRecords = await explicitRecordsZero.nav.scan('s', 'main', undefined, undefined, undefined, { maxRecords: 0 });
    expect(allRecords?.recordsRead).toBe(120);
    expect(allRecords?.complete).toBe(true);
    clearAdaptiveEnv();
    process.env['KIKI_HISTORY_NAV_SCAN_BYTES'] = '0';
    const unlimitedBytes = openStore(dir, largePath, 'bytes-unlimited');
    const fullLarge = await unlimitedBytes.nav.scan('s', 'main');
    expect(fullLarge?.complete).toBe(true);
    expect(fullLarge?.nextByteOffset).toBe(largeSize);
    expect(fullLarge?.bytesRead).toBeGreaterThanOrEqual(largeSize);
    expect(fullLarge?.recordsRead).toBe(18);
    clearAdaptiveEnv();
    const explicitBytesZero = openStore(dir, largePath, 'bytes-explicit-zero');
    const explicitFull = await explicitBytesZero.nav.scan('s', 'main', undefined, undefined, undefined, { maxBytes: 0 });
    expect(explicitFull?.complete).toBe(true);
    expect(explicitFull?.nextByteOffset).toBe(largeSize);
    expect(explicitFull?.recordsRead).toBe(18);
  });

  it('keeps explicit limits strict and forwards timeBudgetMs through scan and list', async () => {
    const dir = await tempDir('history-adaptive-limits-');
    const smallPath = join(dir, 'small.jsonl');
    await writeFile(smallPath, smallNoteWire(120));
    const smallLimited = openStore(dir, smallPath, 'small-limited');
    const smallScan = await smallLimited.nav.scan('s', 'main', undefined, undefined, undefined, { maxBytes: 4096 });
    expect(smallScan?.bytesRead).toBeLessThanOrEqual(4096);
    expect(smallScan?.nextByteOffset).toBeLessThanOrEqual(4096);
    expect(smallScan?.recordsRead).toBeGreaterThan(0);
    expect(smallScan?.recordsRead).toBeLessThan(120);
    expect(smallScan?.complete).toBe(false);
    const smallBudgetLimited = openStore(dir, smallPath, 'small-budget-limited');
    const smallBudgetScan = await smallBudgetLimited.nav.scan('s', 'main', undefined, undefined, undefined,
      { maxBytes: 4096, timeBudgetMs: 60_000 });
    expect(smallBudgetScan?.bytesRead).toBeLessThanOrEqual(4096);
    expect(smallBudgetScan?.nextByteOffset).toBeLessThanOrEqual(4096);
    expect(smallBudgetScan?.complete).toBe(false);
    const largePath = join(dir, 'large.jsonl');
    const large = noteWire(280, 65_500);
    await writeFile(largePath, large);
    const strictLarge = openStore(dir, largePath, 'large-strict');
    const strictScan = await strictLarge.nav.scan('s', 'main', undefined, undefined, undefined,
      { maxBytes: 128 << 10, maxRecords: 512, allowOversize: false });
    expect(strictScan?.bytesRead).toBeLessThanOrEqual(128 << 10);
    expect(strictScan?.recordsRead).toBeLessThanOrEqual(512);
    expect(strictScan?.complete).toBe(false);
    const strictTiny = openStore(dir, largePath, 'large-tiny');
    const tinyScan = await strictTiny.nav.scan('s', 'main', undefined, undefined, undefined,
      { maxBytes: 4096, allowOversize: false });
    expect(tinyScan?.bytesRead).toBeLessThanOrEqual(4096);
    expect(tinyScan?.recordsRead).toBe(0);
    expect(tinyScan?.complete).toBe(false);
    process.env['KIKI_HISTORY_NAV_MAX_ADAPTIVE_BYTES'] = String(9 << 20);
    const capped = openStore(dir, largePath, 'adaptive-capped');
    const cappedScan = await capped.nav.scan('s', 'main', undefined, undefined, undefined, { timeBudgetMs: 60_000 });
    expect(cappedScan?.bytesRead).toBeGreaterThan(HISTORY_NAV_SCAN_BYTES);
    expect(cappedScan?.bytesRead).toBeLessThanOrEqual(9 << 20);
    expect(cappedScan?.complete).toBe(false);
    clearAdaptiveEnv();
    const request = { workspaceId: 'ws', sessionId: 's', agentId: 'main', kind: 'turns' as const,
      order: 'oldest' as const, limit: 5 };
    const defaultList = openStore(dir, largePath, 'list-default');
    const partial = await defaultList.nav.list(request);
    expect(partial.coverage.complete).toBe(false);
    expect(partial.turns).toEqual([]);
    expect(partial.coverage.gaps).toContain('navigation_building');
    expect(partial.coverage.scanned?.bytes).toBe(HISTORY_NAV_SCAN_BYTES);
    const explicitList = openStore(dir, largePath, 'list-explicit');
    const completed = await explicitList.nav.list({ ...request, timeBudgetMs: 60_000 });
    expect(completed.coverage.complete).toBe(true);
    expect(completed.nextCursor).toBeUndefined();
    expect(completed.coverage.scanned?.bytes).toBeGreaterThan(HISTORY_NAV_SCAN_BYTES);
  });

  it('extends plain search projection under an explicit time budget', async () => {
    const dir = await tempDir('history-adaptive-search-');
    const wirePath = join(dir, 'wire.jsonl');
    await writeFile(wirePath, needleTurnWire(18));
    const fixed = openStore(dir, wirePath, 'search-fixed');
    const fixedScan = await fixed.nav.scan('s', 'main', undefined,
      { query: 'needle', mode: 'auto', pageSize: 1 }, undefined, { timeBudgetMs: 0 });
    expect(fixedScan?.hits ?? []).toEqual([]);
    expect(fixedScan?.complete).toBe(false);
    expect(fixedScan?.bytesRead ?? 0).toBeLessThanOrEqual(HISTORY_NAV_SCAN_BYTES);
    const adaptive = openStore(dir, wirePath, 'search-adaptive');
    const adaptiveScan = await adaptive.nav.scan('s', 'main', undefined,
      { query: 'needle', mode: 'auto', pageSize: 1 }, undefined, { timeBudgetMs: 60_000 });
    expect(adaptiveScan?.hits?.map((hit) => hit.turn)).toEqual([0]);
    expect(adaptiveScan?.complete).toBe(true);
    expect(adaptiveScan?.bytesRead ?? 0).toBeGreaterThan(HISTORY_NAV_SCAN_BYTES);
  });

  it('extends sorted search preparation beyond the base slice when the slice budget is configured', async () => {
    const dir = await tempDir('history-adaptive-sorted-');
    const wirePath = join(dir, 'wire.jsonl');
    await writeFile(wirePath, needleTurnWire(18));
    process.env['KIKI_HISTORY_NAV_SLICE_BUDGET_MS'] = '0';
    const fixed = openStore(dir, wirePath, 'sorted-fixed');
    const fixedScan = await fixed.nav.scan('s', 'main', undefined,
      { query: 'needle', mode: 'auto', sort: 'newest', pageSize: 1 });
    expect(fixedScan?.hits ?? []).toEqual([]);
    expect(fixedScan?.complete).toBe(false);
    expect(fixedScan?.incompleteReason).toBe('navigation_building');
    expect(fixedScan?.bytesRead).toBe(HISTORY_NAV_SCAN_BYTES);
    expect(fixedScan?.orderedNext).toBeDefined();
    process.env['KIKI_HISTORY_NAV_SLICE_BUDGET_MS'] = '60000';
    const adaptive = openStore(dir, wirePath, 'sorted-adaptive');
    const adaptiveScan = await adaptive.nav.scan('s', 'main', undefined,
      { query: 'needle', mode: 'auto', sort: 'newest', pageSize: 1 });
    expect(adaptiveScan?.hits?.map((hit) => hit.turn)).toEqual([0]);
    expect(adaptiveScan?.complete).toBe(true);
    expect(adaptiveScan?.bytesRead).toBeGreaterThan(HISTORY_NAV_SCAN_BYTES);
    expect(adaptiveScan?.orderedNext).toBeUndefined();
  });

  it('aborts between adaptive slices, preserves the committed slice, and resumes cleanly', async () => {
    const dir = await tempDir('history-adaptive-abort-');
    const wirePath = join(dir, 'wire.jsonl');
    const wire = noteWire(18, 1 << 20);
    const fileSize = Buffer.byteLength(wire);
    await writeFile(wirePath, wire);
    process.env['KIKI_HISTORY_NAV_SLICE_BUDGET_MS'] = '60000';
    const { db, nav } = openStore(dir, wirePath, 'abort');
    const disk = await db.ready();
    const originalCommit = disk.commitSlice.bind(disk);
    const controller = new AbortController();
    let commits = 0;
    const commitSpy = vi.spyOn(disk, 'commitSlice').mockImplementation((scope, manifest, cursor) => {
      originalCommit(scope, manifest, cursor);
      commits += 1;
      if (commits === 1) controller.abort(new Error('cancel adaptive slice'));
    });
    try {
      const pre = new AbortController();
      pre.abort(new Error('pre-aborted adaptive scan'));
      await expect(nav.scan('pre', 'main', pre.signal)).rejects.toThrow('pre-aborted adaptive scan');
      await expect(nav.scan('s', 'main', controller.signal)).rejects.toThrow('cancel adaptive slice');
      expect(commits).toBe(1);
      const manifest = disk.readManifest('ws\0s\0main');
      expect(manifest?.offset).toBeGreaterThan(0);
      expect(manifest?.offset).toBeLessThan(fileSize);
      commitSpy.mockRestore();
      const resumed = await nav.scan('s', 'main');
      expect(resumed?.complete).toBe(true);
      expect(resumed?.nextByteOffset).toBe(fileSize);
      expect(disk.readManifest('ws\0s\0main')?.offset).toBe(fileSize);
    } finally {
      commitSpy.mockRestore();
    }
  });

  it('reports effective scan limits including zero-unlimited in historyArchive fallback receipts', async () => {
    const dir = await tempDir('history-archive-limits-');
    const wirePath = join(dir, 'wire.jsonl');
    const wire = needleTurnWire(10);
    await writeFile(wirePath, wire);
    process.env['KIKI_HISTORY_NAV_SCAN_BYTES'] = '0';
    process.env['KIKI_HISTORY_NAV_SCAN_RECORDS'] = '0';
    const { nav } = openStore(dir, wirePath, 'archive-unlimited');
    const transcript = transcriptFor(wirePath);
    const archive = historyArchiveSeed(
      () => ({ accessor: { get: () => ({ get: async () => undefined }) } }) as unknown as Scope,
      () => transcript,
      () => nav,
    )[0]![1] as IHistoryArchive;
    const unlimitedPage = await archive.search({
      query: 'needle',
      mode: 'auto',
      workspaceId: 'ws',
      sessionId: 's',
      agentId: 'main',
      pageSize: 1,
      sort: 'newest',
    });
    expect(unlimitedPage.items.map((hit) => hit.turn)).toEqual([0]);
    expect(unlimitedPage.coverage?.complete).toBe(true);
    expect(unlimitedPage.fallback).toMatchObject({ maxBytes: 0, maxRecords: 0, truncated: false });

    process.env['KIKI_HISTORY_NAV_SCAN_BYTES'] = String(12 << 20);
    process.env['KIKI_HISTORY_NAV_SCAN_RECORDS'] = '1234';
    const custom = openStore(dir, wirePath, 'archive-custom');
    const customArchive = historyArchiveSeed(
      () => ({ accessor: { get: () => ({ get: async () => undefined }) } }) as unknown as Scope,
      () => transcript,
      () => custom.nav,
    )[0]![1] as IHistoryArchive;
    const customPage = await customArchive.search({
      query: 'needle',
      mode: 'auto',
      workspaceId: 'ws',
      sessionId: 's',
      agentId: 'main',
      pageSize: 1,
      sort: 'newest',
    });
    expect(customPage.fallback).toMatchObject({ maxBytes: 12 << 20, maxRecords: 1234 });
  });

  it('keeps sorted cursor continuation and rejects a cursor after source changes', async () => {
    const dir = await tempDir('history-adaptive-cursors-');
    const wirePath = join(dir, 'wire.jsonl');
    const wire = needleTurnWireWithTimes([1000, 2000, 3000]);
    await writeFile(wirePath, wire);
    const { nav } = openStore(dir, wirePath, 'cursor');
    const request = { query: 'needle', mode: 'auto' as const, sort: 'newest' as const, pageSize: 1 };
    const first = await nav.scan('s', 'main', undefined, request);
    expect(first?.hits?.map((hit) => hit.turn)).toEqual([2]);
    const firstRef = first?.hits?.[0]?.ref;
    expect(firstRef).toBeDefined();
    if (firstRef !== undefined) {
      expect(await nav.read(firstRef)).toMatchObject({ status: 'ok', text: expect.stringContaining('needle') });
    }
    expect(first?.orderedNext).toBeDefined();
    const second = await nav.scan('s', 'main', undefined, { ...request, orderedCursor: first?.orderedNext });
    expect(second?.hits?.map((hit) => hit.turn)).toEqual([1]);
    expect(second?.orderedNext).toBeDefined();
    const third = await nav.scan('s', 'main', undefined, { ...request, orderedCursor: second?.orderedNext });
    expect(third?.hits?.map((hit) => hit.turn)).toEqual([0]);
    expect(third?.orderedNext).toBeUndefined();
    expect(third?.complete).toBe(true);
    const fresh = await nav.scan('s', 'main', undefined, request);
    expect(fresh?.hits?.map((hit) => hit.turn)).toEqual([2]);
    expect(fresh?.orderedNext).toBeDefined();
    await appendFile(wirePath, line({ type: 'context.clear', time: 4000 }));
    await nav.scan('s', 'main', undefined, undefined, undefined, { timeBudgetMs: 0 });
    await expect(nav.scan('s', 'main', undefined, { ...request, orderedCursor: fresh?.orderedNext }))
      .rejects.toThrow('stale_scan_cursor');
    if (firstRef !== undefined) expect((await nav.read(firstRef)).status).toBe('stale_ref');
    const replacedDir = await tempDir('history-adaptive-replaced-');
    const replacedPath = join(replacedDir, 'wire.jsonl');
    await writeFile(replacedPath, wire);
    const replaced = openStore(replacedDir, replacedPath, 'replace');
    const page = await replaced.nav.scan('s', 'main', undefined, request);
    expect(page?.hits?.map((hit) => hit.turn)).toEqual([2]);
    expect(page?.orderedNext).toBeDefined();
    await writeFile(replacedPath, wire.replaceAll('needle', 'absent'));
    await expect(replaced.nav.scan('s', 'main', undefined, { ...request, orderedCursor: page?.orderedNext }))
      .rejects.toThrow('stale_scan_cursor');
  });
});
