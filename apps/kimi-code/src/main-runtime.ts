import '@kiki/node-sdk/native-fs-watch-error-guard';
import { initializeNbSearchWorkerEntry } from './native/nb-search-worker';
import { runSqliteIndexerCommand } from '@kiki/kap-server/sqlite-indexer-runtime';
import { CommanderError } from 'commander';

import {
  assertMailboxStartupReady,
  flushDiagnosticLogs,
  log,
  resolveGlobalLogPath,
  resolveKikiHome,
} from '@kiki/node-sdk';

import { createProgram } from './cli/commands';
import { drainStdio, finalizeHeadlessRun } from './cli/headless-exit';
import { startupTrace } from './utils/startup-trace';
import type { CLIOptions } from './cli/options';
import type { MainCommandOutcome } from './main';
import { OptionConflictError, PromptInputError, validateOptions } from './cli/options';
import { runPrompt, waitForPrintOperation, withPrintTimeout } from './cli/run-prompt';
import { invocationStartedAtMs } from './native/main-heap';
import { runShell } from './cli/run-shell';
import { formatStartupError } from './cli/startup-error';
import { runPluginNodeEntry } from './cli/sub/plugin-run-node';
import { getVersion } from './cli/version';
import { installKikiDocs } from './native/product-docs';
import { cleanupStaleAssetCachesForCurrent } from './native/native-assets';
import { getCurrentWebAssetCacheManifestDir } from './native/web-assets';
import { prepareNativeRuntime } from './native-runtime';
import { runNativeAssetSmokeIfRequested } from './native/smoke';

export async function handleMainCommand(
  opts: CLIOptions,
  version: string,
  startedAtMs = Date.now(),
): Promise<MainCommandOutcome> {
  let validated: ReturnType<typeof validateOptions>;
  startupTrace('main:enter');
  try {
    validated = validateOptions(opts);
    if (validated.uiMode === 'print') {
      const { options } = validated;
      await withPrintTimeout(options, async (signal) => {
        await waitForPrintOperation(assertMailboxStartupReady(resolveKikiHome()), signal);
        await runPrompt(options, version, undefined, signal);
      }, startedAtMs);
      return { headlessCompleted: true };
    }
  } catch (error) {
    if (error instanceof OptionConflictError || error instanceof PromptInputError) {
      process.stderr.write(`error${error instanceof PromptInputError && error.code ? ` [${error.code}]` : ''}: ${error.message}\n`);
      process.exit(error instanceof PromptInputError ? error.exitCode : 1);
    }
    throw error;
  }

  startupTrace('runShell:begin');
  await runShell(validated.options, version);
  return { headlessCompleted: false };
}

export function main(): void {
  if (process.argv[2] === '__search-indexer') {
    const path = process.argv[3];
    void runSqliteIndexerCommand(path ?? '').then(
      () => process.exit(0),
      (error: unknown) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exit(1); },
    );
    return;
  }
  if (initializeNbSearchWorkerEntry()) return;
  bootstrap();
}

function bootstrap(): void {
  prepareNativeRuntime();
  if (runNativeAssetSmokeIfRequested()) return;

  const gcTimer = setTimeout(() => {
    void cleanupStaleAssetCachesForCurrent({
      currentWebManifestDir: getCurrentWebAssetCacheManifestDir(),
    }).catch(() => {
      // Cache GC must never affect process startup.
    });
  }, 0);
  gcTimer.unref?.();

  const version = getVersion();

  const program = createProgram(
    version,
    (opts) => {
      void handleMainCommand(opts, version, invocationStartedAtMs)
        .then(async (outcome) => {
          if (outcome.headlessCompleted) {
            await finalizeHeadlessRun(
              process,
              [process.stdout, process.stderr],
              () => Number(process.exitCode) || 0,
            );
          }
        })
        .catch(async (error: unknown) => {
          process.exitCode = 1;
          const operation = opts.prompt !== undefined || opts.promptFile !== undefined ? 'run prompt' : 'start shell';
          process.stderr.write(formatStartupError(error, { operation }));
          process.stderr.write(`See log: ${resolveGlobalLogPath(resolveKikiHome())}\n`);
          await logStartupFailure(operation, error);
          await drainStdio([process.stdout, process.stderr]);
          process.exit(1);
        });
    },
    (entry, args) => {
      void runPluginNodeEntry(entry, args).catch(async (error: unknown) => {
        await logStartupFailure('run plugin node entry', error);
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
      });
    },
  );

  program.hook('preAction', (_root, command) => {
    let selected = command;
    while (selected.parent !== null) {
      if (selected.name() === 'tools') return;
      selected = selected.parent;
    }
    const options = command.optsWithGlobals<{ home?: string }>();
    const docsInstall = installKikiDocs({ kikiHome: resolveKikiHome(options.home) });
    startupTrace(
      docsInstall.status === 'installed'
        ? `product-docs:installed source=${docsInstall.source} files=${docsInstall.fileCount} written=${docsInstall.writtenFiles} removed=${docsInstall.removedFiles} backed-up=${docsInstall.backedUpFiles} sha256=${docsInstall.contentSha256}`
        : docsInstall.status === 'failed'
          ? `product-docs:failed code=${docsInstall.errorCode}`
          : `product-docs:${docsInstall.status}`,
    );
  });

  void program.parseAsync(process.argv).catch((error: unknown) => {
    if (error instanceof CommanderError && error.exitCode === 0) {
      process.exitCode = 0;
      return;
    }
    const code = typeof error === 'object' && error !== null && 'exitCode' in error ? Number(error.exitCode) : 1;
    process.exitCode = Number.isInteger(code) && code > 0 ? code : 1;
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  });
}

async function logStartupFailure(operation: string, error: unknown): Promise<void> {
  log.error('startup failed', { operation, error });
  try {
    await flushDiagnosticLogs();
  } catch {
    // Best-effort diagnostic flush only.
  }
}
