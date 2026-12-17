import { Worker } from 'node:worker_threads';

declare const __KIKI_DESKTOP_SERVER__: boolean | undefined;

export const deferDesktopDocs =
  typeof __KIKI_DESKTOP_SERVER__ === 'boolean' &&
  __KIKI_DESKTOP_SERVER__ &&
  process.env['KIKI_DESKTOP_BUNDLED'] === '1';

export function installDesktopDocs(homeDir: string): void {
  const worker = new Worker(new URL('./product-docs-worker.mjs', import.meta.url), {
    name: 'kiki-product-docs', workerData: homeDir, execArgv: [],
  });
  worker.once('error', error => process.stderr.write(`Product docs install failed: ${error.message}\n`));
  worker.unref();
}
