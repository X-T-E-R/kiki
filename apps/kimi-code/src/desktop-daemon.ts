import '@kiki/node-sdk/native-fs-watch-error-guard';
import { Command } from 'commander';
import { registerServeCommand } from './kiki/serve';
import { initializeNbSearchWorkerEntry } from './native/nb-search-worker';
import { prepareNativeRuntime } from './native-runtime';

export async function serveDesktop(): Promise<void> {
  initializeNbSearchWorkerEntry();
  prepareNativeRuntime();
  const program = new Command().name('kiki');
  registerServeCommand(program);
  await program.parseAsync(process.argv);
}
