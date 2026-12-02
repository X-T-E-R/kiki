import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CpuWorkerPool } from '#/app/cpuWorker/host';
import {
  KIKI_WORKER_DIAGNOSTIC_CHANNEL,
  type WorkerDiagnosticEvent,
} from '#/_base/node/workerDiagnostics';

const pools: CpuWorkerPool[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('worker diagnostics channel', () => {
  it('publishes unexpected CpuWorkerPool exit with preserved positive threadId and stays silent on clean close', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'worker-diag-test-'));
    dirs.push(dir);
    const entry = join(dir, 'entry.mjs');
    await writeFile(
      entry,
      `import { parentPort, threadId } from 'node:worker_threads';
parentPort.on('message', ({ id, operation }) => {
  if (operation.type === 'crash') process.exit(17);
  parentPort.postMessage({ id, result: threadId });
});`,
    );
    const events: WorkerDiagnosticEvent[] = [];
    const listener = (message: unknown): void => {
      events.push(message as WorkerDiagnosticEvent);
    };
    subscribe(KIKI_WORKER_DIAGNOSTIC_CHANNEL, listener);
    try {
      const pool = new CpuWorkerPool(pathToFileURL(entry), { maxWorkers: 1, warmWorkers: 0 });
      pools.push(pool);
      const threadId = await pool.request<number>({ type: 'ping' });
      expect(threadId).toBeGreaterThan(0);
      await expect(pool.request({ type: 'crash' })).rejects.toThrow(/exited \(17\)/);
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'exit',
        worker: 'kiki-cpu',
        threadId,
        code: 17,
      }));

      const countBeforeClose = events.length;
      const healthyId = await pool.request<number>({ type: 'ping' });
      expect(healthyId).toBeGreaterThan(0);
      await pool.close();
      expect(events).toHaveLength(countBeforeClose);
    } finally {
      unsubscribe(KIKI_WORKER_DIAGNOSTIC_CHANNEL, listener);
    }
  });
});
