import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCodes, KimiError } from '@kiki/node-sdk';
import { createInstanceRegistry } from '@kiki/kap-server';
import { CONNECTION_PROTOCOL } from '@kiki/protocol';
import { Command, CommanderError } from 'commander';

import { parseInteractiveCliArgs } from '#/cli/interactive-entry';
import { validateOptions } from '#/cli/options';
import type { CLIOptions } from '#/cli/options';
import type * as OptionsModule from '#/cli/options';
import { runPrompt } from '#/cli/run-prompt';
import { runShell } from '#/cli/run-shell';
import { parseLightServeArgs } from '#/cli/serve-entry';
import { formatStartupError } from '#/cli/startup-error';
import { registerStorageCommand } from '#/cli/sub/storage';
import { DaemonClient } from '#/tui/daemon/client';
import { main } from '#/main';
import { getSourceOwnedAdapterRoot } from '#/native/native-assets';
import { handleMainCommand } from '#/main-runtime';

const mocks = vi.hoisted(() => {
  // Prevent the top-level `void main()` on module load from entering interactive-entry
  // with Vitest's empty worker argv before per-test stubs are installed.
  if (process.argv.length <= 2) {
    process.argv = [...process.argv, 'doctor'];
  }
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
    drainStdio: vi.fn(() => Promise.resolve()),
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
  drainStdio: mocks.drainStdio,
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
  let originalArgv: string[];

  it('installs docs only after parsing the selected command home', async () => {
    process.argv = [process.execPath, 'kiki', 'doctor'];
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
    process.argv = [process.execPath, 'kiki', 'doctor'];
    await main();
    await waitForProgramArgs();
    const preAction = mocks.hook.mock.calls.find(([name]) => name === 'preAction')?.[1] as (_: unknown, command: Command) => void;
    const program = new Command('kiki');
    const command = program.command('tools').command('list').action(() => {});
    preAction(undefined, command);
    expect(mocks.installKikiDocs).not.toHaveBeenCalled();
  });

  it.each(['KIKI_NATIVE_ASSET_SMOKE', 'KIKI_AUTH_NATIVE_SMOKE'])('preserves explicit %s on version invocations', async (flag) => {
    process.argv = [process.execPath, 'kiki', '--version'];
    vi.stubEnv(flag, '1');
    mocks.nativeAssetSmoke.mockReturnValueOnce(true);
    await main();
    expect(mocks.nativeAssetSmoke).toHaveBeenCalledOnce();
    expect(mocks.createProgram).not.toHaveBeenCalled();
  });

  afterEach(async () => {
    process.argv = originalArgv;
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    originalArgv = process.argv;
    homeDir = await mkdtemp(join(tmpdir(), 'kiki-main-storage-gate-'));
    vi.stubEnv('KIKI_HOME', homeDir);
    vi.clearAllMocks();
    mocks.harness.ensureConfigFile.mockResolvedValue(undefined);
    mocks.harness.getConfig.mockResolvedValue({
      defaultModel: 'kimi-k2',
    });
    mocks.harness.close.mockResolvedValue(undefined);
    mocks.flushDiagnosticLogs.mockResolvedValue(undefined);
    mocks.drainStdio.mockResolvedValue(undefined);
  });

  it('stops print startup before prompt or daemon work when the home requires migration', async () => {
    await mkdir(join(homeDir, 'store/thread-mailbox-v1'), { recursive: true });
    const opts = defaultOpts();
    mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'print' });
    await expect(handleMainCommand(opts, '0.5.0')).rejects.toMatchObject({ code: 'mailbox.migration_required' });
    expect(mocks.runPrompt).not.toHaveBeenCalled();
    expect(mocks.runShell).not.toHaveBeenCalled();
    expect(await readdir(homeDir)).toEqual(['store']);
  });

  it('defers interactive shell daemon discovery and mailbox check into runShell so workspace trust runs first', async () => {
    await mkdir(join(homeDir, 'store/thread-mailbox-v1'), { recursive: true });
    const token = 'owner-secret-token';
    const homeId = '11111111-1111-4111-8111-111111111111';
    const hostId = '22222222-2222-4222-8222-222222222222';
    await writeFile(join(homeDir, 'server.local-owner'), token, 'utf8');
    await mkdir(join(homeDir, 'server'), { recursive: true });
    await writeFile(join(homeDir, 'server', 'home-id'), `${homeId}\n`, 'utf8');
    const requests: string[] = [];
    let registeredServerId = '';
    const daemon = createServer((req, res) => {
      requests.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/meta') {
        res.end(JSON.stringify({ code: 0, msg: 'success', data: { server_id: registeredServerId, server_home_id: homeId, server_version: '0.7.6' } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, msg: 'success', data: { serverId: registeredServerId, identity: { homeId, hostId, protocol: CONNECTION_PROTOCOL } } }));
    });
    await new Promise<void>((resolve) => { daemon.listen(0, '127.0.0.1', resolve); });
    const { port } = daemon.address() as AddressInfo;
    const registry = createInstanceRegistry({ instancesDir: join(homeDir, 'server', 'instances') });
    const registration = await registry.register({ pid: process.pid, host: '127.0.0.1', port, startedAt: Date.now() });
    registeredServerId = registration.serverId;
    try {
      const opts = defaultOpts();
      mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'shell' });
      await expect(handleMainCommand(opts, '0.5.0')).resolves.toEqual({ headlessCompleted: false });
      expect(mocks.runShell).toHaveBeenCalledOnce();
      expect(requests).toEqual([]);
    } finally {
      await registration.release();
      await new Promise<void>((resolve, reject) => {
        daemon.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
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
    process.argv = [process.execPath, 'kiki', 'doctor'];
    vi.stubEnv('KIKI_SQLITE_INDEXER_SEA', '1');

    await main();
    await waitForProgramArgs();

    expect(process.env['KIKI_SQLITE_INDEXER_SEA']).toBeUndefined();
  });

  it('uses only this installation’s source-owned adapter root, including when it has none', async () => {
    process.argv = [process.execPath, 'kiki', 'doctor'];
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
    process.argv = [process.execPath, 'kiki', '-p', 'explain the repo'];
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
    process.argv = [process.execPath, 'kiki', '-p', 'explain the repo'];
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
    process.argv = [process.execPath, 'kiki', 'doctor'];
    await main();

    await waitForAssertion(() => {
      expect(mocks.parseAsync).toHaveBeenCalledWith(process.argv);
    });
  });

  it.each(['commander.helpDisplayed', 'commander.version'])('treats successful Commander termination as success: %s', async (code) => {
    process.argv = [process.execPath, 'kiki', '--help'];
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
    process.argv = [process.execPath, 'kiki', 'doctor'];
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
    process.argv = [process.execPath, 'kiki', 'doctor'];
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

  describe('lightweight fast-path routing', () => {
    it('routes serve --query/--stop/--ensure without booting main-runtime or docs sync', async () => {
      process.argv = [process.execPath, 'kiki', 'serve', '--home', homeDir, '--query', '--json'];
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        await main();
        expect(mocks.createProgram).not.toHaveBeenCalled();
        expect(mocks.installKikiDocs).not.toHaveBeenCalled();
        expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toEqual({ running: false });
      } finally {
        stdout.mockRestore();
      }
    });

    it('falls back to main-runtime for foreground serve and excluded serve flags', () => {
      expect(parseLightServeArgs(['serve'])).toBeNull();
      expect(parseLightServeArgs(['serve', '--port', '0'])).toBeNull();
      expect(parseLightServeArgs(['serve', '--query', '--debug-endpoints'])).toBeNull();
      expect(parseLightServeArgs(['serve', '--query', '--log-level', 'debug'])).toBeNull();
      expect(parseLightServeArgs(['serve', '--query', '--help'])).toBeNull();
      expect(parseLightServeArgs(['serve', '--query', '--unknown'])).toBeNull();
      expect(parseLightServeArgs(['serve', '--home', '/tmp/h', '--ensure', '--json', '--port=0', '--idle-exit=5m'])).toEqual({
        home: '/tmp/h',
        workspace: undefined,
        port: 0,
        idleExit: '5m',
        ensure: true,
        query: undefined,
        stop: undefined,
        json: true,
      });
      expect(() => parseLightServeArgs(['serve', '--query', '--port', 'not-a-port'])).toThrow('Invalid port');
      expect(() => parseLightServeArgs(['serve', '--stop', '--json', '--port', 'bad', '--port', '0'])).toThrow('Invalid port');
      expect(() => parseLightServeArgs(['serve', '--query', '--port', 'bad', '--port', '0'])).toThrow('Invalid port');
      expect(parseLightServeArgs(['serve', '--query', '--port', '1234', '--port', '0'])).toMatchObject({
        query: true,
        port: 0,
      });
    });

    it('routes interactive CLI startup through interactive-entry without booting main-runtime or docs sync', async () => {
      process.argv = [process.execPath, 'kiki', '--yolo'];
      const opts = { ...defaultOpts(), yolo: true };
      mocks.validateOptions.mockReturnValue({ options: opts, uiMode: 'shell' });
      mocks.runShell.mockResolvedValue(undefined);

      await main();

      expect(mocks.createProgram).not.toHaveBeenCalled();
      expect(mocks.installKikiDocs).not.toHaveBeenCalled();
      expect(mocks.runShell).toHaveBeenCalledWith(opts, expect.any(String));
    });

    it('falls back to main-runtime for subcommands, print flags, help/version, and unknown flags', () => {
      expect(parseInteractiveCliArgs(['node', 'kiki'])).toMatchObject({ yolo: false, continue: false });
      expect(parseInteractiveCliArgs(['node', 'kiki', '--yolo', '-r', 'sess-1', '--skills-dir', '/s1', '--skills-dir', '/s2'])).toMatchObject({
        yolo: true,
        session: 'sess-1',
        skillsDirs: ['/s1', '/s2'],
      });
      expect(parseInteractiveCliArgs(['node', 'kiki', 'doctor'])).toBeNull();
      expect(parseInteractiveCliArgs(['node', 'kiki', '--yolo', 'tools', 'list'])).toBeNull();
      expect(parseInteractiveCliArgs(['node', 'kiki', '-p', 'hi'])).toBeNull();
      expect(parseInteractiveCliArgs(['node', 'kiki', '--prompt=hi'])).toBeNull();
      expect(parseInteractiveCliArgs(['node', 'kiki', '--prompt-file', 'p.txt'])).toBeNull();
      expect(parseInteractiveCliArgs(['node', 'kiki', '--help'])).toBeNull();
      expect(parseInteractiveCliArgs(['node', 'kiki', '--version'])).toBeNull();
      expect(parseInteractiveCliArgs(['node', 'kiki', '--nonexistent-flag'])).toBeNull();
    });

    it.each(['KIKI_NATIVE_ASSET_SMOKE', 'KIKI_AUTH_NATIVE_SMOKE'])(
      'preserves %s bypass to main-runtime on serve --query and interactive startup',
      async (flag) => {
        for (const args of [['serve', '--query'], []]) {
          vi.clearAllMocks();
          process.argv = [process.execPath, 'kiki', ...args];
          vi.stubEnv(flag, '1');
          mocks.nativeAssetSmoke.mockReturnValueOnce(true);
          await main();
          expect(mocks.nativeAssetSmoke).toHaveBeenCalledOnce();
          expect(mocks.runShell).not.toHaveBeenCalled();
        }
      },
    );

    it('forwards captureOperation in DaemonClient.sessions so rebind fences lazy writes before hitting daemon B', async () => {
      const startStub = async (tag: string) => {
        const requests: string[] = [];
        const server = createServer((req, res) => {
          requests.push(`${req.method ?? 'GET'} ${req.url ?? ''}`);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'success', data: { id: `${tag}-fork` } }));
        });
        await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
        const { port } = server.address() as AddressInfo;
        return {
          url: `http://127.0.0.1:${port}`,
          requests,
          close: () => new Promise<void>((resolve, reject) => { server.close((err) => (err ? reject(err) : resolve())); }),
        };
      };
      const serverA = await startStub('a');
      const serverB = await startStub('b');
      const client = new DaemonClient({ url: serverA.url, token: 'tok-a' });
      try {
        const pending = client.sessions.forkSession('s1', { title: 'tui-rebind' });
        queueMicrotask(() => { client.rebind({ url: serverB.url, token: 'tok-b' }); });
        await expect(pending).rejects.toMatchObject({ reason: 'transport.connection_changed' });
        expect(serverB.requests).toEqual([]);
        await expect(client.sessions.forkSession('s1', { title: 'tui-after' })).resolves.toMatchObject({ id: 'b-fork' });
        expect(serverB.requests).toEqual(['POST /api/sessions/s1:fork']);
      } finally {
        await client.close();
        await Promise.all([serverA.close(), serverB.close()]);
      }
    });
  });
});
