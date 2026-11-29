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
      if (typeof args[0] === 'string' && args[0].endsWith('hang-helper.mjs')) {
        return actual.spawn(process.execPath, [args[0]], args[2]);
      }
      if (typeof args[0] === 'string' && args[0].endsWith('ok-helper.mjs')) {
        return actual.spawn(process.execPath, [args[0]], args[2]);
      }
      return actual.spawn(...args);
    }),
  };
});

import {
  _setSparseCommandTimeoutMsForTests,
  closeSparseFileWorker,
  detectOrphanedSparseJournal,
  queryWin32SparseAttribute,
  warmSparseFileWorker,
} from '#/persistence/backends/node-fs/sparseFile';

describe('sparseFile — windows-process-helper unavailable fallback', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    _setSparseCommandTimeoutMsForTests(undefined);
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

  it('times out a silent win32 sparse helper command, tears down the hung worker, and unblocks subsequent commands', async () => {
    if (process.platform !== 'win32') return;
    const dir = await mkdtemp(join(tmpdir(), 'sparse-timeout-'));
    dirs.push(dir);
    const hangingHelper = join(dir, 'hang-helper.mjs');
    const healthyHelper = join(dir, 'ok-helper.mjs');
    await writeFile(
      hangingHelper,
      `process.stdout.write('ready\\tsparse-v1\\n'); setInterval(() => {}, 60000);\n`,
    );
    await writeFile(
      healthyHelper,
      `import { createInterface } from 'node:readline';\nprocess.stdout.write('ready\\tsparse-v1\\n');\nconst rl = createInterface({ input: process.stdin });\nrl.on('line', () => process.stdout.write('ok\\n'));\n`,
    );
    const prevEnv = process.env['KIKI_WINDOWS_PROCESS_HELPER'];
    _setSparseCommandTimeoutMsForTests(200);
    try {
      process.env['KIKI_WINDOWS_PROCESS_HELPER'] = hangingHelper;
      await expect(warmSparseFileWorker()).rejects.toThrow(/timed out/i);

      process.env['KIKI_WINDOWS_PROCESS_HELPER'] = healthyHelper;
      await expect(warmSparseFileWorker()).resolves.toBeUndefined();
    } finally {
      if (prevEnv === undefined) delete process.env['KIKI_WINDOWS_PROCESS_HELPER'];
      else process.env['KIKI_WINDOWS_PROCESS_HELPER'] = prevEnv;
    }
  }, 15_000);
});
