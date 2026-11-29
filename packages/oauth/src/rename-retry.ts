import { renameSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const RETRYABLE_WIN32_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const syncSleepSignal = new Int32Array(new SharedArrayBuffer(4));

export async function renameWithRetry(
  srcPath: string,
  destPath: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (process.platform !== 'win32') {
    await rename(srcPath, destPath);
    return;
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    signal?.throwIfAborted();
    try {
      await rename(srcPath, destPath);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !RETRYABLE_WIN32_CODES.has(code)) throw error;
    }
    await delay(10 * (attempt + 1), undefined, { signal });
  }
  throw lastError;
}

export function renameWithRetrySync(srcPath: string, destPath: string): void {
  if (process.platform !== 'win32') {
    renameSync(srcPath, destPath);
    return;
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(srcPath, destPath);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !RETRYABLE_WIN32_CODES.has(code)) throw error;
    }
    Atomics.wait(syncSleepSignal, 0, 0, 10 * (attempt + 1));
  }
  throw lastError;
}
