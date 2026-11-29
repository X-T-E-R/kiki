import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { join } from 'pathe';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((...args: Parameters<typeof actual.spawn>) => {
      if (typeof args[0] === 'string' && args[0].endsWith('windows-process-helper.exe')) {
        throw new Error('spawn windows-process-helper.exe UNKNOWN');
      }
      return actual.spawn(...args);
    }),
  };
});

import {
  closeSparseFileWorker,
  detectOrphanedSparseJournal,
  queryWin32SparseAttribute,
} from '#/persistence/backends/node-fs/sparseFile';

describe('sparseFile — windows-process-helper unavailable fallback', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    closeSparseFileWorker();
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  });

  it('queryWin32SparseAttribute returns "unknown" instead of throwing when the helper binary fails to spawn', async () => {
    if (process.platform !== 'win32') return;
    const result = await queryWin32SparseAttribute('C:\\nonexistent\\probe.bin');
    expect(result).toBe('unknown');
  });

  it('detectOrphanedSparseJournal falls back to pure-Node unit scanning when the helper binary fails to spawn', async () => {
    if (process.platform !== 'win32') return;
    const dir = await mkdtemp(join(tmpdir(), 'sparse-fallback-'));
    dirs.push(dir);
    const filePath = join(dir, 'journal.bin');

    const denseBytes = Buffer.alloc(256 * 1024, 0x41);
    await writeFile(filePath, denseBytes);
    expect(await detectOrphanedSparseJournal(filePath)).toBe(false);

    const sparseBytes = Buffer.alloc(256 * 1024, 0x41);
    sparseBytes[0] = 0;
    await writeFile(filePath, sparseBytes);
    expect(await detectOrphanedSparseJournal(filePath)).toBe(true);
  });
});
