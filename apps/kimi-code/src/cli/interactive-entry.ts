import { Command } from 'commander';

import type { CLIOptions } from './options';
import { getVersion } from './package-version';
import { configureRootOptions, extractRootCliOptions } from './root-options';

/**
 * Parse root CLI argv for an interactive TUI invocation.
 * Returns `null` when argv invokes a subcommand, print mode (`-p`/`--prompt`/`--prompt-file`),
 * `--help`, `--version`, or has unknown/invalid syntax so `main-runtime.ts` owns those paths.
 */
export function parseInteractiveCliArgs(argv: readonly string[], version = getVersion()): CLIOptions | null {
  const args = argv.slice(2);
  if (args.length > 0 && !args[0]!.startsWith('-')) return null;
  for (const token of args) {
    if (
      token === '-h' ||
      token === '--help' ||
      token === '-V' ||
      token === '--version' ||
      token === '-p' ||
      token === '--prompt' ||
      token.startsWith('--prompt=') ||
      token === '--prompt-file' ||
      token.startsWith('--prompt-file=')
    ) {
      return null;
    }
  }

  const program = configureRootOptions(new Command(), version)
    .exitOverride()
    .configureOutput({
      writeOut: () => {},
      writeErr: () => {},
      outputError: () => {},
    })
    .argument('[args...]');

  try {
    program.parse(argv as string[]);
  } catch {
    return null;
  }

  if (program.args.length > 0) return null;
  const opts = extractRootCliOptions(program);
  if (opts.prompt !== undefined || opts.promptFile !== undefined) return null;
  return opts;
}

export async function tryRunInteractiveCommand(argv: readonly string[]): Promise<boolean> {
  const version = getVersion();
  const opts = parseInteractiveCliArgs(argv, version);
  if (opts === null) return false;

  await import('@kiki/node-sdk/native-fs-watch-error-guard');
  const [
    { installGlobalProxyDispatcher },
    { installNativeModuleHook },
    { resolveKikiHome },
    { flushDiagnosticLogs, log, resolveGlobalLogPath },
    { OptionConflictError, PromptInputError, validateOptions },
    { drainStdio },
    { formatStartupError },
    { startupTrace },
    { runShell },
  ] = await Promise.all([
    import('@kiki/node-sdk/proxy'),
    import('../native/module-hook'),
    import('@kiki/node-sdk/client-helpers'),
    import('@kiki/node-sdk/logging'),
    import('./options'),
    import('./headless-exit'),
    import('./startup-error'),
    import('../utils/startup-trace'),
    import('./run-shell'),
  ]);

  installGlobalProxyDispatcher(process.env);
  installNativeModuleHook();

  try {
    startupTrace('main:enter');
    let validated: ReturnType<typeof validateOptions>;
    try {
      validated = validateOptions(opts);
    } catch (error) {
      if (error instanceof OptionConflictError || error instanceof PromptInputError) {
        process.stderr.write(`error${error instanceof PromptInputError && error.code ? ` [${error.code}]` : ''}: ${error.message}\n`);
        process.exit(error instanceof PromptInputError ? error.exitCode : 1);
      }
      throw error;
    }
    startupTrace('runShell:begin');
    await runShell(validated.options, version);
  } catch (error) {
    process.exitCode = 1;
    process.stderr.write(formatStartupError(error, { operation: 'start shell' }));
    process.stderr.write(`See log: ${resolveGlobalLogPath(resolveKikiHome())}\n`);
    log.error('startup failed', { operation: 'start shell', error });
    try {
      await flushDiagnosticLogs();
    } catch {
      // Best-effort diagnostic flush only.
    }
    await drainStdio([process.stdout, process.stderr]);
    process.exit(1);
  }
  return true;
}
