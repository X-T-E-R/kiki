import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCodes, KimiError } from '@kiki/node-sdk';
import { Command, CommanderError } from 'commander';

import { validateOptions } from '#/cli/options';
import type { CLIOptions } from '#/cli/options';
import type * as OptionsModule from '#/cli/options';
import { runPrompt } from '#/cli/run-prompt';
import { runShell } from '#/cli/run-shell';
import { formatStartupError } from '#/cli/startup-error';
import { registerStorageCommand } from '#/cli/sub/storage';
import { main } from '#/main';
import { getSourceOwnedAdapterRoot } from '#/native/native-assets';
import { handleMainCommand } from '#/main-runtime';

const mocks = vi.hoisted(() => {
  const parse = vi.fn();
  const parseAsync = vi.fn(() => Promise.resolve());
  const hook = vi.fn();
  return {
    parse,
    parseAsync,
    hook,
    installKikiDocs: vi.fn(() => ({ status: 'source-missing' })),
    nativeAssetSmoke: vi.fn(() => false),
    createProgram: vi.fn(() => ({ parse, parseAsync, hook })),
    getVersion: vi.fn(() => '0.0.1-alpha.2'),
    validateOptions: vi.fn(),
    runShell: vi.fn(),
    runPrompt: vi.fn(),
    flushDiagnosticLogs: vi.fn(),
    finalizeHeadlessRun: vi.fn(),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    harness: {
      homeDir: '/tmp/kimi-home',
      ensureConfigFile: vi.fn(),
      getConfig: vi.fn(),
      close: vi.fn(),
      track: vi.fn(),
    },
    KimiHarness: vi.fn(),
    createKimiHarness: vi.fn(),
  };
});

vi.mock('@kiki/node-sdk', async () => {
  const actual = await vi.importActual<typeof import('@kiki/node-sdk')>(
    '@kiki/node-sdk',
  );
  class MockKimiHarness {
    readonly homeDir = mocks.harness.homeDir;
    readonly ensureConfigFile = mocks.harness.ensureConfigFile;
    readonly getConfig = mocks.harness.getConfig;
    readonly close = mocks.harness.close;
    readonly track = mocks.harness.track;

    constructor(...args: unknown[]) {
      mocks.KimiHarness(...args);
    }
  }
  return {
    ...actual,
    createKimiHarness: (...args: unknown[]) => {
      mocks.createKimiHarness(...args);
      return mocks.harness;
    },
    flushDiagnosticLogs: mocks.flushDiagnosticLogs,
    KimiHarness: MockKimiHarness,
    log: mocks.log,
  };
});

vi.mock('../../src/cli/commands', () => ({
  createProgram: mocks.createProgram,
}));

vi.mock('../../src/native/product-docs', () => ({ installKikiDocs: mocks.installKikiDocs }));
vi.mock('../../src/native/main-heap', () => ({ initializeMainHeap: () => false, invocationStartedAtMs: performance.timeOrigin }));
vi.mock('../../src/native/smoke', () => ({ runNativeAssetSmokeIfRequested: mocks.nativeAssetSmoke }));

vi.mock('../../src/cli/version', async () => {
  const actual = await vi.importActual<typeof import('../../src/cli/version.js')>(
    '../../src/cli/version.js',
  );
  return {
    ...actual,
    getVersion: mocks.getVersion,
  };
});

vi.mock('../../src/cli/options', async () => {
  const actual = await vi.importActual<typeof OptionsModule>('../../src/cli/options.js');
  return {
    ...actual,
    validateOptions: mocks.validateOptions,
  };
});

vi.mock('../../src/cli/run-shell', () => ({
  runShell: mocks.runShell,
}));

vi.mock(import('../../src/cli/run-prompt'), async (importOriginal) => ({
  ...await importOriginal(),
  runPrompt: mocks.runPrompt,
}));

vi.mock('../../src/cli/headless-exit', () => ({
  finalizeHeadlessRun: mocks.finalizeHeadlessRun,
}));

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit(${code})`);
  }
}

function defaultOpts(): CLIOptions {
  return {
    session: undefined,
    continue: false,
    yolo: false,
    auto: false,
    plan: false,
    model: undefined,
    outputFormat: undefined,
    prompt: undefined,
    skillsDirs: [],
    agent: undefined,
    agentFiles: [],
  };
}

async function waitForAssertion(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
}

async function waitForProgramArgs(): Promise<unknown[]> {
  await waitForAssertion(() => {
    expect(mocks.createProgram).toHaveBeenCalled();
  });
  return mocks.createProgram.mock.calls[0] as unknown as unknown[];
}

async function runHandleMainCommand(opts: CLIOptions): Promise<number | null> {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new ExitCalled(Number(code ?? 0));
  });
  try {
    await handleMainCommand(opts, '0.0.1-alpha.2');
    return null;
  } catch (error) {
    if (error instanceof ExitCalled) {
      return error.code;
    }
    throw error;
  } finally {
    exitSpy.mockRestore();
  }
}

describe('main entry command handling', () => {
  let homeDir: string;

  it('installs docs only after parsing the selected command home', async () => {
    await main();
    await waitForProgramArgs();
    expect(mocks.installKikiDocs).not.toHaveBeenCalled();
    const preAction = mocks.hook.mock.calls.find(([name]) => name === 'preAction')?.[1] as (_: unknown, command: Command) => void;
    expect(preAction).toBeTypeOf('function');
    const command = new Command('fixture').option('--home <dir>').action(() => {});
    await command.parseAsync(['--home', join(homeDir, 'selected-space')], { from: 'user' });
    preAction(undefined, command);
    expect(mocks.installKikiDocs).toHaveBeenCalledWith({ kikiHome: join(homeDir, 'selected-space') });
    expect(await readdir(homeDir)).not.toContain('docs');
  });
  it('does not sync docs for tools selected under root options', async () => {
    await main();
    await waitForProgramArgs();
    const preAction = mocks.hook.mock.calls.find(([name]) => name === 'preAction')?.[1] as (_: unknown, command: Command) => void;
    const program = new Command('kiki');
    const command = program.command('tools').command('list').action(() => {});
    preAction(undefined, command);
    expect(mocks.installKikiDocs).not.toHaveBeenCalled();
  });

  it.each(['KIKI_NATIVE_ASSET_SMOKE', 'KIKI_AUTH_NATIVE_SMOKE'])('preserves explicit %s on version invocations', async (flag) => {
    const argv = process.argv;
    process.argv = [process.execPath, 'kiki', '--version'];
    vi.stubEnv(flag, '1');
    mocks.nativeAssetSmoke.mockReturnValueOnce(true);
    try {
      await main();
      expect(mocks.nativeAssetSmoke).toHaveBeenCalledOnce();
      expect(mocks.createProgram).not.toHaveBeenCalled();
    } finally { process.argv = argv; }
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'kiki-main-storage-gate-'));
    vi.stubEnv('KIKI_HOME', homeDir);
    vi.clearAllMocks();
    mocks.harness.ensureConfigFile.mockResolvedValue(undefined);
    mocks.harness.getConfig.mockResolvedValue({
      defaultModel: 'kimi-k2',
    });
    mocks.harness.close.mockResolvedValue(undefined);
    mocks.flushDiagnosticLogs.mockResolvedValue(undefined);
  });

  it.each(['print', 'shell'])('stops %s startup before prompt or daemon work when the home requires migration', async (uiMode) => {
    await mkdir(join(homeDir, 'store/thread-mailbox-v1'), { recursive: true });
    const opts = defaultOpts();
    mocks.validateOptions.mockReturnValue({ options: opts, uiMode });
    await expect(handleMainCommand(opts, '0.5.0')).rejects.toMatchObject({ code: 'mailbox.migration_required' });
    expect(mocks.runPrompt).not.toHaveBeenCalled();
    expect(mocks.runShell).not.toHaveBeenCalled();
    expect(await readdir(homeDir)).toEqual(['store']);
  });

  it('keeps explicit storage status available on a gated home without starting migration or the daemon', async () => {
    await mkdir(join(homeDir, 'store/thread-mailbox-v1'), { recursive: true });
    const program = new Command('kiki');
    registerStorageCommand(program);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['node', 'kiki', 'storage', 'status', '--home', homeDir, '--json']);
      const status = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(status).toMatchObject({ schemaVersion: 1, homeDir, authority: 'legacy', state: 'ready', phase: 'detecting', canCancel: false });
      expect(mocks.runShell).not.toHaveBeenCalled();
      expect(mocks.runPrompt).not.toHaveBeenCalled();
      expect(await readdir(join(homeDir, 'store'))).toEqual(['thread-mailbox-v1']);
    } finally { output.mockRestore(); }
  });

  it('clears inherited SEA indexer mode before parsing Node CLI arguments', async () => {
    vi.stubEnv('KIKI_SQLITE_INDEXER_SEA', '1');

    await main();
    await waitForProgramArgs();

    expect(process.env['KIKI_SQLITE_INDEXER_SEA']).toBeUndefined();
  });

  it('uses only this installation’s source-owned adapter root, including when it has none', async () => {
    const ownRoot = getSourceOwnedAdapterRoot();
    vi.stubEnv('KIKI_SOURCE_OWNED_ADAPTER_ROOT', 'C:\\inherited\\external-harness');

    await main();
    await waitForProgramArgs();

    expect(process.env['KIKI_SOURCE_OWNED_ADAPTER_ROOT']).toBe(ownRoot ?? undefined);
  });

  it('does not force-exit from the reusable handler in print mode', async () => {
    const opts: CLIOptions = { ...defaultOpts(), prompt: 'explain the repo' };
    mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'print' });
    mocks.runPrompt.mockResolvedValue(void 0);

    const outcome = await handleMainCommand(opts, '0.0.1-alpha.2');

    // Process disposition belongs to the entrypoint, never to this reusable,
    // unit-tested handler: arming a process.exit here would kill the test runner
    // or any embedding host. The handler only reports what ran.
    expect(mocks.finalizeHeadlessRun).not.toHaveBeenCalled();
    expect(outcome).toEqual({ headlessCompleted: true });
  });

  it('rejects before starting a prompt when bootstrap has spent the CLI timeout', async () => {
    const opts: CLIOptions = { ...defaultOpts(), prompt: 'example', timeout: '1' };
    mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'print' });
    await expect(handleMainCommand(opts, 'test', Date.now() - 1_001)).rejects.toThrow('Print run timed out');
    expect(mocks.runPrompt).not.toHaveBeenCalled();
  });

  it('reports no headless completion for interactive (shell) mode', async () => {
    const opts = defaultOpts();
    mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'shell' });
    mocks.runShell.mockResolvedValue(void 0);

    const outcome = await handleMainCommand(opts, '0.0.1-alpha.2');

    expect(outcome).toEqual({ headlessCompleted: false });
    expect(mocks.finalizeHeadlessRun).not.toHaveBeenCalled();
  });

  it('uses exit code 2 and preserves the IO code when a prompt file is unreadable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-prompt-io-'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const opts: CLIOptions = { ...defaultOpts(), promptFile: join(dir, 'missing.txt') };
    mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'print' });
    mocks.runPrompt.mockImplementationOnce(async (input: CLIOptions) => {
      const actual = await vi.importActual<typeof OptionsModule>('../../src/cli/options.js');
      await actual.resolvePromptInput(input);
    });
    try {
      expect(await runHandleMainCommand(opts)).toBe(2);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('[ENOENT]'));
      expect(mocks.runPrompt).toHaveBeenCalledExactlyOnceWith(opts, '0.0.1-alpha.2', undefined, expect.any(AbortSignal));
    } finally {
      stderr.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('arms the force-exit fallback at the entrypoint after a completed headless run', async () => {
    const opts: CLIOptions = { ...defaultOpts(), prompt: 'explain the repo' };
    mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'print' });
    mocks.runPrompt.mockResolvedValue(void 0);
    mocks.finalizeHeadlessRun.mockResolvedValue(void 0);

    await main();
    const programArgs = await waitForProgramArgs();
    const mainAction = programArgs[1] as (opts: CLIOptions) => void;
    mainAction(opts);

    await waitForAssertion(() => {
      expect(mocks.finalizeHeadlessRun).toHaveBeenCalledTimes(1);
    });
    // The exit code is resolved lazily so a goal turn that sets process.exitCode wins.
    const forceExitArgs = mocks.finalizeHeadlessRun.mock.calls[0] as unknown as unknown[];
    expect(typeof forceExitArgs[2]).toBe('function');
  });

  it('sets the failure exit code before awaiting startup failure logging', async () => {
    const originalExitCode = process.exitCode;
    const opts: CLIOptions = { ...defaultOpts(), prompt: 'explain the repo' };
    mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'print' });
    mocks.runPrompt.mockRejectedValue(new Error('provider failed'));
    mocks.flushDiagnosticLogs.mockImplementation(() => new Promise(() => {}));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
      throw new ExitCalled(Number(code ?? 0));
    });

    try {
      await main();
      const programArgs = await waitForProgramArgs();
      const mainAction = programArgs[1] as (opts: CLIOptions) => void;
      mainAction(opts);

      await waitForAssertion(() => {
        expect(mocks.flushDiagnosticLogs).toHaveBeenCalledTimes(1);
      });
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('provider failed'));
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      exitSpy.mockRestore();
      process.exitCode = originalExitCode;
    }
  });

  it('parses CLI arguments during startup', async () => {
    await main();

    await waitForAssertion(() => {
      expect(mocks.parseAsync).toHaveBeenCalledWith(process.argv);
    });
  });

  it.each(['commander.helpDisplayed', 'commander.version'])('treats successful Commander termination as success: %s', async (code) => {
    const originalExitCode = process.exitCode;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mocks.parseAsync.mockRejectedValueOnce(new CommanderError(0, code, '(outputHelp)'));
    try {
      process.exitCode = undefined;
      await main();
      await waitForAssertion(() => { expect(process.exitCode).toBe(0); });
      expect(stderr).not.toHaveBeenCalled();
      expect(mocks.runShell).not.toHaveBeenCalled();
      expect(mocks.runPrompt).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      process.exitCode = originalExitCode;
    }
  });

  it.each([
    { error: new CommanderError(2, 'commander.missingArgument', 'Missing message.'), expected: 2 },
    { error: Object.assign(new Error('Action failed.'), { exitCode: 0 }), expected: 1 },
  ])('preserves parse failures instead of swallowing them: $expected', async ({ error, expected }) => {
    const originalExitCode = process.exitCode;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mocks.parseAsync.mockRejectedValueOnce(error);
    try {
      process.exitCode = undefined;
      await main();
      await waitForAssertion(() => { expect(process.exitCode).toBe(expected); });
      expect(stderr).toHaveBeenCalledWith(`${error.message}\n`);
    } finally {
      stderr.mockRestore();
      process.exitCode = originalExitCode;
    }
  });

  it('sets the process title during startup', async () => {
    const originalTitle = process.title;
    try {
      process.title = 'kimi-test-runner';
      await main();

      expect(process.title).toBe('kiki');
    } finally {
      process.title = originalTitle;
    }
  });

  it('formats Kimi startup errors with structured fields', () => {
    const error = new KimiError(
      ErrorCodes.SHELL_GIT_BASH_NOT_FOUND,
      'Git Bash was not found on this Windows host. Checked: C:\\Program Files\\Git\\bin\\bash.exe.',
    );
    const red = (text: string): string => `\u001B[31m${text}\u001B[39m`;

    expect(formatStartupError(error, { errorStyle: red })).toBe(
      [
        '\u001B[31merror: Git Bash not found\u001B[39m',
        '',
        '\u001B[31mmessage:\u001B[39m',
        '\u001B[31mGit Bash was not found on this Windows host. Checked: C:\\Program Files\\Git\\bin\\bash.exe.\u001B[39m',
        '',
      ].join('\n'),
    );
  });

  it('keeps generic startup errors on the legacy fallback path', () => {
    expect(formatStartupError(new Error('Provider not set'), { errorStyle: (text) => text })).toBe(
      'error: failed to start shell: Provider not set\n',
    );
  });

  it('formats generic prompt mode errors without saying shell', () => {
    expect(
      formatStartupError(new Error('Provider not set'), {
        errorStyle: (text) => text,
        operation: 'run prompt',
      }),
    ).toBe('error: failed to run prompt: Provider not set\n');
  });
});
