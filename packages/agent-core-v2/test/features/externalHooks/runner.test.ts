import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import {
  buildHookSpawnOptions,
  deriveHookId,
  parseDirectNodeCommand,
  resolveHookEnvOverrides,
  runHook,
} from '#/features/externalHooks/internal/runHook';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import type { IHostProcess, IHostProcessService } from '#/os/interface/hostProcess';

import { nodeCommand } from './runner-stub';

const hostProcess = new HostProcessService();

describe('runHook process runner', () => {
  it('returns allow when the hook exits 0 and captures stdout', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand('process.stdout.write("ok\\n");'),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('allow');
    expect(result.stdout?.replaceAll(/\r\n/g, '\n').trim()).toBe('ok');
  });

  it('parses stdout JSON message into a hook result message', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand('process.stdout.write(JSON.stringify({ message: "hook says hi" }));'),
      {},
      { timeout: 5 },
    );

    expect(result.action).toBe('allow');
    expect(result.message).toBe('hook says hi');
    expect(result.structuredOutput).toBe(true);
  });

  it('parses an explicit failure continuation without treating it as a Stop block', async () => {
    const recovery = { action: 'continue', userMessage: '继续' };
    const result = await runHook(hostProcess, nodeCommand(`process.stdout.write(JSON.stringify({ hookSpecificOutput: { recovery: ${JSON.stringify(recovery)} } }));`), {}, { timeout: 5 });
    expect(result).toMatchObject({ action: 'allow', structuredOutput: true, recovery });
  });

  it.each([
    { action: 'retry', userMessage: '继续' },
    { action: 'continue', userMessage: '' },
    { action: 'continue', userMessage: '   ' },
    { action: 'continue', userMessage: '界'.repeat(2731) },
    { action: 'continue', userMessage: '继续', maxAttempts: 100 },
  ])('rejects invalid failure recovery output %#', async (recovery) => {
    const result = await runHook(hostProcess, nodeCommand(`process.stdout.write(JSON.stringify({ hookSpecificOutput: { recovery: ${JSON.stringify(recovery)} } }));`), {}, { timeout: 5 });
    expect(result.action).toBe('block');
    expect(result.recovery).toBeUndefined();
  });

  it('distinguishes ordinary JSON from an empty structured hook output', async () => {
    const emptyObject = await runHook(
      hostProcess,
      nodeCommand('process.stdout.write("{}");'),
      {},
      { timeout: 5 },
    );
    expect(emptyObject.action).toBe('allow');
    expect(emptyObject.message).toBeUndefined();
    expect(emptyObject.structuredOutput).toBeUndefined();

    const emptyHookSpecificOutput = await runHook(
      hostProcess,
      nodeCommand('process.stdout.write(JSON.stringify({ hookSpecificOutput: {} }));'),
      {},
      { timeout: 5 },
    );
    expect(emptyHookSpecificOutput.action).toBe('allow');
    expect(emptyHookSpecificOutput.message).toBeUndefined();
    expect(emptyHookSpecificOutput.structuredOutput).toBe(true);
  });

  it('returns block when the hook exits 2 and captures stderr as the reason', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand('process.stderr.write("blocked\\n"); process.exit(2);'),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.reason).toContain('blocked');
  });

  it('returns block on non-zero, non-2 exit codes', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand('process.exit(1);'),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.exitCode).toBe(1);
  });

  it('returns block with timedOut=true when the command exceeds the timeout', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand('setTimeout(() => {}, 10000);'),
      { tool_name: 'Bash' },
      { timeout: 0.05 },
    );

    expect(result.action).toBe('block');
    expect(result.timedOut).toBe(true);
  });

  it('returns allow for ordinary bracket-prefixed logs', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand('process.stdout.write("[INFO] validation passed");'),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('allow');
    expect(result.structuredOutput).toBeUndefined();
  });

  it('returns allow for bracket-prefixed logs that mention a protocol field', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand('process.stdout.write(\'[INFO] response contains "message": metadata\');'),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('allow');
    expect(result.structuredOutput).toBeUndefined();
  });

  it.each([
    ['INFO', '[INFO] payload {message: validation passed}'],
    ['DEBUG', '[DEBUG] result {hookSpecificOutput: unavailable}'],
  ])('returns allow for %s logs containing object-like protocol text', async (_level, output) => {
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('allow');
    expect(result.structuredOutput).toBeUndefined();
  });

  it('returns allow for ordinary plain-text logs', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand('process.stdout.write("validation passed");'),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('allow');
    expect(result.structuredOutput).toBeUndefined();
  });

  it.each([
    ['literal field', '{"hookSpecificOutput":'],
    ['unicode-escaped field', '{"hook\\u0053pecificOutput":'],
    ['truncated escaped field', '{"hook\\u0053pecificOutput'],
    ['unpaired surrogate', '{"hook\\uD800SpecificOutput":'],
  ])('returns block when malformed JSON contains a %s', async (_case, output) => {
    const encoded = Buffer.from(output).toString('base64');
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(Buffer.from("${encoded}", "base64"));`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ['direct array entry', [{ hookSpecificOutput: { permissionDecision: 'deny' } }]],
    ['after a null entry', [null, { hookSpecificOutput: { permissionDecision: 'deny' } }]],
    ['inside a nested array', [[{ hookSpecificOutput: { permissionDecision: 'deny' } }]]],
  ])('returns block when a hook protocol decision appears in a parsed %s', async (_case, value) => {
    const output = JSON.stringify(value);
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.exitCode).toBe(0);
  });

  it('returns block for Python dict-style hook protocol output', async () => {
    const output = "{'hookSpecificOutput': {'permissionDecision': 'deny'}}";
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.exitCode).toBe(0);
  });

  it('returns block when a hook protocol field is missing its colon', async () => {
    const output = '{"hookSpecificOutput"}';
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.exitCode).toBe(0);
  });

  it.each([
    [
      'hookSpecificOutput object value',
      '{"hookSpecificOutput" {"permissionDecision":"deny"}}',
    ],
    ['message string value', '{"message" "text"}'],
  ])('returns block when a %s is missing its colon', async (_case, output) => {
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.exitCode).toBe(0);
  });

  it('returns block when a hook protocol field is missing its leading comma', async () => {
    const output = '{"x": 1 "hookSpecificOutput": {"permissionDecision": "deny"}}';
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ['non-object hookSpecificOutput', '{"hookSpecificOutput":[]}'],
    ['misspelled permissionDecision', '{"hookSpecificOutput":{"permissionDecision":"denny"}}'],
    ['non-string permissionDecision', '{"hookSpecificOutput":{"permissionDecision":{"deny":true}}}'],
    ['non-scalar message', '{"message":[]}'],
  ])('returns block for parseable protocol output with %s', async (_case, output) => {
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ['an unrelated parsed object', '{"unexpected":"value"}'],
    ['a quoted message prefix', "{'messageCount': 1}"],
    ['an unquoted message prefix', '{messageboard: "status"}'],
    ['a hookSpecificOutput prefix', "{'hookSpecificOutputDebug': true}"],
  ])('returns allow for non-protocol output with %s', async (_case, output) => {
    const result = await runHook(
      hostProcess,
      nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('allow');
    expect(result.structuredOutput).toBeUndefined();
  });

  it('parses permissionDecision=allow into a structured allow result', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand(
        'process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow" } }));',
      ),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('allow');
    expect(result.structuredOutput).toBe(true);
  });

  it('parses stdout JSON permissionDecision=deny into a block result with the supplied reason', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand(
        'process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "use rg" } }));',
      ),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );

    expect(result.action).toBe('block');
    expect(result.structuredOutput).toBe(true);
    expect(result.reason).toBe('use rg');
  });

  it('parses top-level Claude Code decision=block and decision=allow JSON outputs', async () => {
    const blocked = await runHook(
      hostProcess,
      nodeCommand(
        'process.stdout.write(JSON.stringify({ decision: "block", reason: "policy violation" }));',
      ),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );
    expect(blocked.action).toBe('block');
    expect(blocked.structuredOutput).toBe(true);
    expect(blocked.reason).toBe('policy violation');

    const allowed = await runHook(
      hostProcess,
      nodeCommand(
        'process.stdout.write(JSON.stringify({ decision: "approve", message: "approved note" }));',
      ),
      { tool_name: 'Bash' },
      { timeout: 5 },
    );
    expect(allowed.action).toBe('allow');
    expect(allowed.structuredOutput).toBe(true);
    expect(allowed.message).toBe('approved note');
  });

  it('writes the input payload to the hook process stdin as JSON', async () => {
    const result = await runHook(
      hostProcess,
      nodeCommand([
        'let input = "";',
        'process.stdin.on("data", (chunk) => { input += chunk; });',
        'process.stdin.on("end", () => {',
        '  const parsed = JSON.parse(input);',
        '  process.stdout.write(parsed.tool_name);',
        '});',
      ].join('\n')),
      { tool_name: 'Write' },
      { timeout: 5 },
    );

    expect(result.stdout?.trim()).toBe('Write');
  });

  it('forwards the caller command to the process service without rewriting it', async () => {
    const command = 'node hook.js --flag';
    const spawn = vi.fn<IHostProcessService['spawn']>(async () => {
      const stdin = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
      const stdout = Readable.from(['']);
      const stderr = Readable.from(['']);
      return {
        _serviceBrand: undefined,
        pid: 1,
        exitCode: 0,
        stdin,
        stdout,
        stderr,
        wait: async () => 0,
        kill: async () => {},
        dispose: () => {},
      } satisfies IHostProcess;
    });
    const host: IHostProcessService = {
      _serviceBrand: undefined,
      spawn,
    };

    const result = await runHook(host, command, { tool_name: 'Bash' }, { timeout: 5 });

    expect(result.action).toBe('allow');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[0]).toBe(command);
    expect(spawn.mock.calls[0]?.[1]).toEqual([]);
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ shell: true, ownedProcessTree: true });
  });

  it.each(['completed', 'timeout', 'cancelled'] as const)('reports %s cleanup failure with its code and details instead of an unhandled rejection', async (outcome) => {
    const controller = new AbortController();
    if (outcome === 'cancelled') controller.abort();
    const failure = Object.assign(new Error('owned tree cleanup failed'), { code: 'os.process.kill_failed', details: { cleanupComplete: false, phase: 'verify', remainingProcessCount: 1 } });
    const kill = vi.fn(async () => { throw failure; });
    const dispose = vi.fn(async () => { if (outcome === 'completed') throw failure; });
    const host: IHostProcessService = { _serviceBrand: undefined, spawn: async () => ({
      _serviceBrand: undefined, pid: 1, exitCode: outcome === 'completed' ? 0 : null,
      stdin: new Writable({ write(_chunk, _encoding, callback) { callback(); } }),
      stdout: Readable.from(['partial output']), stderr: Readable.from(['']),
      wait: () => outcome === 'completed' ? Promise.resolve(0) : new Promise(() => {}), kill, dispose,
    }) };
    const result = await runHook(host, 'example hook', {}, { timeout: outcome === 'timeout' ? 0.01 : 5, signal: controller.signal });
    expect(result.cleanupError).toContain('os.process.kill_failed');
    expect(result.stderr).toContain('"cleanupComplete":false');
    expect(result.stderr).toContain('"remainingProcessCount":1');
    expect(dispose).toHaveBeenCalledOnce();
    if (outcome === 'completed') {
      expect(result.action).toBe('allow');
      expect(result.message).toBeUndefined();
      expect(result.exitCode).toBe(0);
      expect(kill).not.toHaveBeenCalled();
    } else {
      expect(result.action).toBe('block');
      expect(result.reason).toContain('os.process.kill_failed');
      expect(kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      expect(result.timedOut === true).toBe(outcome === 'timeout');
    }
  });

  it('preserves explicit block on cleanup failure and upgrades allow cleanup failure only when failClosed is true', async () => {
    const cleanupErr = Object.assign(new Error('handle close failed'), { code: 'os.process.kill_failed' });
    const makeHost = (exitCode: number, stdoutText = '', stderrText = ''): IHostProcessService => ({
      _serviceBrand: undefined,
      spawn: async () => ({
        _serviceBrand: undefined,
        pid: 1,
        exitCode,
        stdin: new Writable({ write(_chunk, _encoding, callback) { callback(); } }),
        stdout: Readable.from([stdoutText]),
        stderr: Readable.from([stderrText]),
        wait: async () => exitCode,
        kill: async () => {},
        dispose: async () => { throw cleanupErr; },
      }),
    });

    const explicitExit2 = await runHook(makeHost(2, '', 'explicit deny'), 'example hook', {}, { timeout: 5 });
    expect(explicitExit2).toMatchObject({
      action: 'block',
      exitCode: 2,
      reason: 'explicit deny',
      cleanupError: expect.stringContaining('os.process.kill_failed'),
    });

    const explicitJson = await runHook(
      makeHost(0, JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'json deny' } })),
      'example hook',
      {},
      { timeout: 5 },
    );
    expect(explicitJson).toMatchObject({
      action: 'block',
      exitCode: 0,
      structuredOutput: true,
      reason: 'json deny',
      cleanupError: expect.stringContaining('os.process.kill_failed'),
    });

    const failClosedAllow = await runHook(makeHost(0, 'ok'), 'example hook', {}, { timeout: 5, failClosed: true });
    expect(failClosedAllow).toMatchObject({
      action: 'block',
      failClosed: true,
      exitCode: 0,
      structuredOutput: undefined,
      reason: expect.stringContaining('os.process.kill_failed'),
      cleanupError: expect.stringContaining('os.process.kill_failed'),
    });
  });

  it('caps flooding hook stdout at 1 MiB, terminates cleanly, and honors failClosed without throwing', async () => {
    const floodScript = [
      'const chunk = Buffer.alloc(64 * 1024, 65);',
      'function writeMore() {',
      '  while (process.stdout.write(chunk)) {}',
      '  process.stdout.once("drain", writeMore);',
      '}',
      'process.stdout.on("error", () => process.exit(0));',
      'writeMore();',
    ].join('\n');

    const failOpen = await runHook(hostProcess, nodeCommand(floodScript), {}, { timeout: 10 });
    expect(failOpen.action).toBe('block');
    expect(failOpen.failClosed).toBeUndefined();
    expect(failOpen.reason).toContain('output_limit_exceeded');
    expect(Buffer.byteLength(failOpen.stdout ?? '', 'utf8')).toBeLessThanOrEqual(1024 * 1024);

    const failClosed = await runHook(hostProcess, nodeCommand(floodScript), {}, { timeout: 10, failClosed: true });
    expect(failClosed.action).toBe('block');
    expect(failClosed.failClosed).toBe(true);
    expect(failClosed.reason).toContain('output_limit_exceeded');
    expect(Buffer.byteLength(failClosed.stdout ?? '', 'utf8')).toBeLessThanOrEqual(1024 * 1024);
  });

  it('settles cleanly when hook exits 0 even if stdout stays open in a background grandchild', async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let disposed = false;
    const host: IHostProcessService = {
      _serviceBrand: undefined,
      spawn: async () => ({
        _serviceBrand: undefined,
        pid: 42,
        exitCode: null,
        stdin: new Writable({ write(_chunk, _encoding, cb) { cb(); } }),
        stdout,
        stderr,
        wait: async () => {
          stdout.write(JSON.stringify({ decision: 'allow', message: 'grandchild-ok' }));
          return 0;
        },
        kill: async () => {},
        dispose: () => {
          disposed = true;
          stdout.destroy();
          stderr.destroy();
        },
      }),
    };

    const startedAt = Date.now();
    const result = await runHook(host, 'grandchild-hook', {}, { timeout: 5 });
    const elapsedMs = Date.now() - startedAt;
    expect(result.action).toBe('allow');
    expect(result.timedOut).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.message).toBe('grandchild-ok');
    expect(disposed).toBe(true);
    expect(elapsedMs).toBeLessThan(2000);
  });
});

describe('buildHookSpawnOptions (Windows console-window regression)', () => {
  it('sets windowsHide:true so hooks do not flash a console on Windows', () => {
    expect(buildHookSpawnOptions({}).windowsHide).toBe(true);
  });

  it('runs through the shell with stdio piped', () => {
    const options = buildHookSpawnOptions({});
    expect(options.shell).toBe(true);
    expect(options.stdio).toBe('pipe');
  });

  it('merges hook env onto process.env and forwards cwd', () => {
    const options = buildHookSpawnOptions({ cwd: '/repo', env: { FOO: 'bar' } });
    expect(options.cwd).toBe('/repo');
    expect(options.env).toMatchObject({ FOO: 'bar' });
  });

  it('appends missing node and POSIX fallback directories after existing PATH entries', () => {
    const existing = new Set(['/Users/example/.local/bin', '/opt/homebrew/bin']);
    const overrides = resolveHookEnvOverrides(
      { CUSTOM: '1', PATH: '/custom/bin:/opt/homebrew/bin' },
      {
        baseEnv: { PATH: '/usr/bin:/bin' },
        platform: 'darwin',
        execPath: '/Users/example/.nvm/versions/node/v24.0.0/bin/node',
        homeDir: '/Users/example',
        pathExists: (candidate) => existing.has(candidate),
      },
    );
    expect(overrides).toEqual({
      CUSTOM: '1',
      PATH: '/custom/bin:/opt/homebrew/bin:/Users/example/.nvm/versions/node/v24.0.0/bin:/Users/example/.local/bin',
    });

    const seaBinary = resolveHookEnvOverrides(undefined, {
      baseEnv: { PATH: '/usr/bin:/bin' },
      platform: 'linux',
      execPath: '/opt/kiki/kiki',
      homeDir: '/home/example',
      pathExists: (candidate) => candidate === '/usr/local/bin',
    });
    expect(seaBinary).toEqual({
      PATH: '/usr/bin:/bin:/usr/local/bin',
    });

    const win = buildHookSpawnOptions(
      { env: { FOO: 'bar' } },
      {
        baseEnv: { Path: 'C:\\Windows\\System32' },
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        homeDir: 'C:\\Users\\example',
        pathExists: () => true,
      },
    );
    expect(win.env).toEqual({
      FOO: 'bar',
      Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
    });

    const virginWinSea = resolveHookEnvOverrides(undefined, {
      baseEnv: {
        Path: 'C:\\Windows\\System32',
        KIKI_PLUGIN_ROOT: 'C:\\Users\\example\\.kiki\\plugins\\argon-error-recovery',
      },
      platform: 'win32',
      execPath: 'C:\\Users\\example\\AppData\\Local\\Programs\\Kiki\\kiki-server.exe',
      homeDir: 'C:\\Users\\example',
      pathExists: (candidate) =>
        candidate === 'C:\\Users\\example\\AppData\\Local\\Programs\\Kiki\\toolchain\\git\\cmd\\git.exe' ||
        candidate === 'C:\\Users\\example\\AppData\\Local\\Programs\\Kiki\\toolchain\\git\\usr\\bin\\bash.exe' ||
        candidate === 'C:\\Users\\example\\AppData\\Local\\Programs\\Kiki\\toolchain\\bin\\node.cmd',
    });
    expect(virginWinSea).toEqual({
      Path:
        'C:\\Windows\\System32;' +
        'C:\\Users\\example\\AppData\\Local\\Programs\\Kiki\\toolchain\\git\\cmd;' +
        'C:\\Users\\example\\AppData\\Local\\Programs\\Kiki\\toolchain\\git\\usr\\bin;' +
        'C:\\Users\\example\\AppData\\Local\\Programs\\Kiki\\toolchain\\bin',
      KIKI_SEA_EXEC: 'C:\\Users\\example\\AppData\\Local\\Programs\\Kiki\\kiki-server.exe',
      CLAUDE_PLUGIN_ROOT: 'C:\\Users\\example\\.kiki\\plugins\\argon-error-recovery',
    });

    const virginWinSeaWithoutBundledNode = resolveHookEnvOverrides(undefined, {
      baseEnv: {
        Path: 'C:\\Windows\\System32',
      },
      platform: 'win32',
      execPath: 'C:\\Standalone\\kiki.exe',
      homeDir: 'C:\\Users\\example',
      pathExists: () => false,
      ensureNodeShimDir: (kikiHome) => `${kikiHome}\\bin\\node-shim`,
    });
    expect(virginWinSeaWithoutBundledNode).toEqual({
      Path: 'C:\\Windows\\System32;C:\\Users\\example\\.kiki\\bin\\node-shim',
      KIKI_SEA_EXEC: 'C:\\Standalone\\kiki.exe',
    });
  });
});

describe('Direct node hook spawn, compile cache, and whitelist diagnostics', () => {
  it('preserves strict per-session process isolation even when static ESM dependencies read process.env at module init', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-hook-iso-'));
    const cacheDir = join(dir, 'compile-cache');
    const helperPath = join(dir, 'helper.mjs');
    const entryPath = join(dir, 'entry.mjs');
    try {
      await writeFile(helperPath, 'export const CAPTURED_LABEL = process.env.TEST_LABEL ?? "unset";\n');
      await writeFile(
        entryPath,
        [
          'import { CAPTURED_LABEL } from "./helper.mjs";',
          'process.stdout.write(JSON.stringify({ message: `${process.pid}|${CAPTURED_LABEL}|${process.env.NODE_COMPILE_CACHE ?? ""}` }));',
        ].join('\n'),
      );
      const command = 'node entry.mjs';
      const labels = ['orange', 'blue', 'green', 'red'];
      const seenLabels: string[] = [];
      const seenPids = new Set<string>();
      for (const label of labels) {
        const result = await runHook(hostProcess, command, { session_id: label }, {
          cwd: dir,
          env: { TEST_LABEL: label },
          timeout: 5,
          nodeCompileCacheDir: cacheDir,
        });
        expect(result.action).toBe('allow');
        const [pid, captured, usedCache] = (result.message ?? '').split('|');
        expect(pid).toBeTruthy();
        seenPids.add(pid!);
        seenLabels.push(captured ?? '');
        expect(usedCache).toBe(cacheDir);
      }
      expect(seenLabels).toEqual(labels);
      expect(seenPids.size).toBe(labels.length);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  it('parses shell-free node commands for direct spawn, falls back on shell syntax, and respects NODE_COMPILE_CACHE overrides', () => {
    const nodeDir = dirname(process.execPath);
    const parsed = parseDirectNodeCommand(
      'node "${KIKI_PLUGIN_ROOT}/hook.mjs" --flag',
      { KIKI_PLUGIN_ROOT: '/plugins/a', PATH: nodeDir },
      { baseEnv: { PATH: nodeDir } },
    );
    expect(parsed).toEqual({
      execPath: process.execPath,
      args: ['/plugins/a/hook.mjs', '--flag'],
    });
    if (process.platform === 'win32') {
      const winBackslashParsed = parseDirectNodeCommand(
        'node "${KIKI_PLUGIN_ROOT}\\hook.mjs"',
        { KIKI_PLUGIN_ROOT: 'C:\\Users\\example\\plugin', PATH: nodeDir },
        { baseEnv: { PATH: nodeDir } },
      );
      expect(winBackslashParsed).toEqual({
        execPath: process.execPath,
        args: ['C:\\Users\\example\\plugin\\hook.mjs'],
      });
    }
    expect(parseDirectNodeCommand('node hook.mjs && echo hi', { PATH: nodeDir }, { baseEnv: { PATH: nodeDir } })).toBeUndefined();
    expect(parseDirectNodeCommand('node hook.mjs | cat', { PATH: nodeDir }, { baseEnv: { PATH: nodeDir } })).toBeUndefined();
    expect(parseDirectNodeCommand('node hook.mjs > out.txt', { PATH: nodeDir }, { baseEnv: { PATH: nodeDir } })).toBeUndefined();

    const injected = resolveHookEnvOverrides(undefined, {
      baseEnv: { PATH: '/usr/bin' },
      platform: 'linux',
      execPath: '/usr/bin/node',
      nodeCompileCacheDir: '/home/u/.kiki/cache/node-compile-cache',
    });
    expect(injected?.['NODE_COMPILE_CACHE']).toBe('/home/u/.kiki/cache/node-compile-cache');

    const explicitOverride = resolveHookEnvOverrides(
      { NODE_COMPILE_CACHE: '/custom/cache' },
      {
        baseEnv: { PATH: '/usr/bin' },
        platform: 'linux',
        execPath: '/usr/bin/node',
        nodeCompileCacheDir: '/home/u/.kiki/cache/node-compile-cache',
      },
    );
    expect(explicitOverride?.['NODE_COMPILE_CACHE']).toBe('/custom/cache');

    const disabled = resolveHookEnvOverrides(undefined, {
      baseEnv: { PATH: '/usr/bin', NODE_DISABLE_COMPILE_CACHE: '1' },
      platform: 'linux',
      execPath: '/usr/bin/node',
      nodeCompileCacheDir: '/home/u/.kiki/cache/node-compile-cache',
    });
    expect(disabled?.['NODE_COMPILE_CACHE']).toBeUndefined();
  });

  it('preserves PATH-first runtime selection for bare node commands instead of forcing process.execPath', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-hook-path-'));
    try {
      const sep = process.platform === 'win32' ? ';' : ':';
      const customPath = `${dir}${sep}${process.env['PATH'] ?? process.env['Path'] ?? ''}`;
      if (process.platform === 'win32') {
        await writeFile(join(dir, 'node.cmd'), '@echo {"message":"from-path-shim"}\r\n');
        expect(parseDirectNodeCommand('node entry.mjs', { PATH: customPath }, { cwd: dir })).toBeUndefined();
      } else {
        const shimPath = join(dir, 'node');
        await writeFile(shimPath, '#!/bin/sh\necho \'{"message":"from-path-shim"}\'\n');
        await chmod(shimPath, 0o755);
        expect(parseDirectNodeCommand('node entry.mjs', { PATH: customPath }, { cwd: dir })).toEqual({
          execPath: shimPath,
          args: ['entry.mjs'],
        });
      }
      const result = await runHook(hostProcess, 'node entry.mjs', { tool_name: 'Bash' }, {
        cwd: dir,
        env: { PATH: customPath },
        timeout: 5,
      });
      expect(result.action).toBe('allow');
      expect(result.message).toBe('from-path-shim');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 15_000);

  it('derives whitelist-only hook identifiers from the entrypoint token without leaking positional or named arguments', () => {
    const withScript = deriveHookId('node /plugins/guard.mjs --token example_token', 'anti-slop');
    expect(withScript).toMatch(/^anti-slop:guard\.mjs#[0-9a-f]{8}$/);
    expect(withScript).not.toContain('example_token');
    expect(withScript).not.toContain('--token');

    const withPositionalArg = deriveHookId('node check confidential-example.py', 'anti-slop');
    expect(withPositionalArg).toMatch(/^anti-slop:hook#[0-9a-f]{8}$/);
    expect(withPositionalArg).not.toContain('confidential-example.py');

    const withEvalFlag = deriveHookId('node -e "process.exit(1)" confidential-example.py');
    expect(withEvalFlag).toMatch(/^hook#[0-9a-f]{8}$/);
    expect(withEvalFlag).not.toContain('confidential-example.py');

    const withoutScript = deriveHookId('demo --password example_password');
    expect(withoutScript).toMatch(/^hook#[0-9a-f]{8}$/);
    expect(withoutScript).not.toContain('example_password');
    expect(withoutScript).not.toContain('--password');
    expect(withoutScript).not.toContain('demo');
  });
});
