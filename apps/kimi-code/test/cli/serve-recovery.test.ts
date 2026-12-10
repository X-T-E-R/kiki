import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { resolveGlobalLogPath } from '@kiki/node-sdk';
import { createInstanceRegistry } from '@kiki/kap-server';
import { CONNECTION_PROTOCOL } from '@kiki/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createProgram } from '../../src/cli/commands';
import { ensureServer } from '../../src/kiki/serve';

vi.mock('node:sea', () => ({ isSea: () => mocks.sea }));

const mocks = vi.hoisted(() => ({
  sea: false,
  unref: vi.fn(),
  spawn: vi.fn(),
  sleep: vi.fn(async (_ms?: number, _value?: unknown, _options?: { signal?: AbortSignal }) => {}),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: mocks.spawn,
}));
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: mocks.sleep,
}));

let root: string | undefined;
let denied = false;
const children: Array<EventEmitter & { pid: number; exitCode: number | null; signalCode: string | null; unref: typeof mocks.unref }> = [];
const originalArgv = process.argv;
const originalExecArgv = process.execArgv;

function stop(child: typeof children[number]): void {
  child.exitCode = 137;
  child.emit('exit', 137, null);
}

beforeEach(() => {
  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    const child = children.find((entry) => entry.pid === Math.abs(pid));
    if (child === undefined) return kill(pid, signal);
    if (signal === 0 && child.exitCode === null) return true;
    if (denied) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    if (pid < 0) { stop(child); return true; }
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  mocks.spawn.mockImplementation((exe: string, args: string[]) => {
    if (exe === 'taskkill') {
      const killer = new EventEmitter();
      queueMicrotask(() => {
        if (!denied) stop(children.find((entry) => String(entry.pid) === args.at(-1))!);
        killer.emit('close', denied ? 1 : 0);
      });
      return killer;
    }
    const child = Object.assign(new EventEmitter(), { pid: 800_001 + children.length, exitCode: null as number | null, signalCode: null as string | null, unref: mocks.unref });
    children.push(child);
    return child;
  });
});

afterEach(async () => {
  process.argv = originalArgv;
  process.execArgv = originalExecArgv;
  mocks.sea = false;
  denied = false;
  children.length = 0;
  vi.clearAllMocks();
  mocks.sleep.mockImplementation(async () => {});
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

async function home(): Promise<string> {
  const scratch = resolve(import.meta.dirname, '../../../../.tmp/serve-recovery');
  await mkdir(scratch, { recursive: true });
  root = await mkdtemp(join(scratch, 'serve-test-'));
  return join(root, 'custom home');
}

function daemonSpawns() { return mocks.spawn.mock.calls.filter(([exe]) => exe === process.execPath); }

function stubReadyChildSync(homeDir: string, pid: number, port = 43_210): {
  readonly serverId: string;
  readonly token: string;
  readonly url: string;
  readonly fetch: ReturnType<typeof vi.fn>;
  release(): Promise<void>;
} {
  const token = 'owner-token-fixture';
  const homeId = '11111111-1111-4111-8111-111111111111';
  const serverId = `server-${pid}`;
  const instancesDir = join(homeDir, 'server', 'instances');
  const instanceFile = join(instancesDir, `${serverId}.json`);
  mkdirSync(instancesDir, { recursive: true });
  writeFileSync(join(homeDir, 'server.local-owner'), token, { mode: 0o600 });
  writeFileSync(instanceFile, JSON.stringify({
    server_id: serverId,
    pid,
    host: '127.0.0.1',
    port,
    started_at: Date.now(),
    heartbeat_at: Date.now(),
    workspaces: [],
  }));
  const url = `http://127.0.0.1:${port}`;
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (href === `${url}/api/meta`) {
      return new Response(JSON.stringify({
        code: 0,
        data: {
          server_id: serverId,
          server_home_id: homeId,
          server_version: '0.7.2-test',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (href === `${url}/api/remote-connections/handshake`) {
      return new Response(JSON.stringify({
        code: 0,
        data: {
          serverId,
          identity: { homeId, hostId: 'host-fixture', protocol: CONNECTION_PROTOCOL },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { serverId, token, url, fetch: fetchMock, release: () => rm(instanceFile, { force: true }) };
}

it('reports the requested home and stops its pre-ready tree before releasing the lease at the startup deadline', async () => {
  const homeDir = await home();
  vi.stubEnv('KIKI_HOME', join(root!, 'other-home'));
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  mocks.sleep.mockImplementation(async () => {
    const lock = JSON.parse(await readFile(join(homeDir, 'server', 'ensure.lock'), 'utf8')) as { pid: number; startedAtMs: number; nonce: string };
    expect(lock).toMatchObject({ pid: children[0]!.pid, startedAtMs: expect.any(Number), nonce: expect.any(String) });
    now += 60_000;
  });
  const fetch = vi.fn(() => { throw new Error('Unexpected network request'); });
  vi.stubGlobal('fetch', fetch);

  await expect(ensureServer({ homeDir })).rejects.toThrow([
    'Kiki server did not become ready before the startup deadline.',
    `See log: ${resolveGlobalLogPath(homeDir)}`,
    `Check daemon status: kiki doctor --home "${homeDir}"`,
    `Validate configuration: kiki doctor agents --home "${homeDir}"`,
  ].join('\n'));
  expect(daemonSpawns()).toHaveLength(1);
  expect(daemonSpawns()[0]?.[1]).toEqual(expect.arrayContaining(['serve', '--home', homeDir]));
  expect(daemonSpawns()[0]?.[2].env['KIKI_HOME']).toBe(homeDir);
  expect(children[0]!.exitCode).toBe(137);
  expect(mocks.unref).not.toHaveBeenCalled();
  expect(mocks.sleep).toHaveBeenCalledExactlyOnceWith(20, undefined, { signal: expect.any(AbortSignal) });
  expect(fetch).not.toHaveBeenCalled();
  expect(await readdir(join(homeDir, 'server'))).toEqual([]);
});

it.each([true, false])('routes owned startup to serve for SEA=%s without recursively ensuring', async (sea) => {
  const homeDir = await home();
  mocks.sea = sea;
  const script = join(root!, 'main.mjs');
  process.argv = [process.execPath, sea ? process.execPath : script];
  process.execArgv = ['--import', 'example-loader'];
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  mocks.sleep.mockImplementation(async () => { now += 60_000; });
  await expect(ensureServer({ homeDir, port: 0 })).rejects.toThrow('startup deadline');
  const args = daemonSpawns()[0]![1] as string[];
  expect(args).toEqual([
    ...(sea ? [] : ['--import', 'example-loader', script]),
    'serve', '--home', homeDir, '--idle-exit', '30m', '--json', '--port', '0',
  ]);
  expect(args).not.toContain('--ensure');
  const program = createProgram('test', () => { throw new Error('Unexpected main action'); }).exitOverride();
  const serve = program.commands.find((command) => command.name() === 'serve')!;
  const action = vi.fn();
  serve.action(action);
  await program.parseAsync([process.execPath, sea ? process.execPath : script, ...args.slice(sea ? 0 : 3)]);
  expect(action).toHaveBeenCalledOnce();
  expect(serve.opts()).toMatchObject({ home: homeDir, idleExit: '30m', json: true, port: 0 });
  expect(await readdir(join(homeDir, 'server'))).toEqual([]);
});

it('waits for a live unreachable registered instance to drain before spawning', async () => {
  const homeDir = await home();
  const registration = await createInstanceRegistry({ instancesDir: join(homeDir, 'server', 'instances') }).register({ pid: process.pid, host: '127.0.0.1', port: 1, startedAt: Date.now() });
  let now = 0;
  let released = false;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  mocks.sleep.mockImplementation(async () => {
    if (!released) {
      expect(daemonSpawns()).toHaveLength(0);
      await registration.release();
      released = true;
    } else { now = 60_000; }
  });
  try {
    await expect(ensureServer({ homeDir })).rejects.toThrow('startup deadline');
    expect(released).toBe(true);
    expect(daemonSpawns()).toHaveLength(1);
    expect(mocks.sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 20]);
  } finally { await registration.release(); }
});

it('never stops or duplicates an unreachable live registry peer', async () => {
  const homeDir = await home();
  const registration = await createInstanceRegistry({ instancesDir: join(homeDir, 'server', 'instances') }).register({ pid: process.pid, host: '127.0.0.1', port: 1, startedAt: Date.now() });
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  mocks.sleep.mockImplementation(async () => { now = 60_000; });
  try {
    await expect(ensureServer({ homeDir })).rejects.toThrow('no second service was started');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.sleep).toHaveBeenCalledExactlyOnceWith(250, undefined, { signal: expect.any(AbortSignal) });
    expect(await readdir(join(homeDir, 'server', 'instances'))).toEqual([`${registration.serverId}.json`]);
  } finally { await registration.release(); }
});

it('cancels and stops only its retained pre-registration child', async () => {
  const homeDir = await home();
  const controller = new AbortController();
  mocks.sleep.mockImplementation(async () => {
    const lock = JSON.parse(await readFile(join(homeDir, 'server', 'ensure.lock'), 'utf8')) as { pid: number; startedAtMs: number; nonce: string };
    expect(lock).toMatchObject({ pid: children[0]!.pid, startedAtMs: expect.any(Number), nonce: expect.any(String) });
    controller.abort(new Error('fixture cancellation'));
    throw controller.signal.reason;
  });
  await expect(ensureServer({ homeDir, signal: controller.signal })).rejects.toThrow('fixture cancellation');
  expect(daemonSpawns()).toHaveLength(1);
  expect(children[0]!.exitCode).toBe(137);
  expect(mocks.unref).not.toHaveBeenCalled();
  expect(await readdir(join(homeDir, 'server'))).toEqual([]);
});

it('retains the child PID lease rather than authorizing another launch when cleanup fails', async () => {
  const homeDir = await home();
  denied = true;
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  mocks.sleep.mockImplementation(async () => { now += 60_000; });
  await expect(ensureServer({ homeDir })).rejects.toThrow('PID lease was retained');
  expect(daemonSpawns()).toHaveLength(1);
  expect(JSON.parse(await readFile(join(homeDir, 'server', 'ensure.lock'), 'utf8'))).toMatchObject({ pid: children[0]!.pid });
  await expect(ensureServer({ homeDir })).rejects.toThrow('lifecycle lock was not removed');
  expect(daemonSpawns()).toHaveLength(1);
});

it('reclaims a stale JSON ensure.lock past the hard ceiling even if its PID is still alive', async () => {
  const homeDir = await home();
  await mkdir(join(homeDir, 'server'), { recursive: true });
  const staleStartedAt = Date.now() - 200_000;
  await writeFile(
    join(homeDir, 'server', 'ensure.lock'),
    JSON.stringify({ pid: process.pid, startedAtMs: staleStartedAt, nonce: 'stale-nonce' }),
  );
  const controller = new AbortController();
  mocks.sleep.mockImplementation(async () => {
    controller.abort(new Error('spawned after reclaim'));
    throw controller.signal.reason;
  });
  await expect(ensureServer({ homeDir, signal: controller.signal })).rejects.toThrow('spawned after reclaim');
  expect(daemonSpawns()).toHaveLength(1);
});

it('reports an unreadable ensure.lock instead of treating it as an empty stale lock', async () => {
  const homeDir = await home();
  const lock = join(homeDir, 'server', 'ensure.lock');
  await mkdir(lock, { recursive: true });
  const controller = new AbortController();
  mocks.sleep.mockImplementation(async () => { controller.abort(); });
  await expect(ensureServer({ homeDir, signal: controller.signal })).rejects.toMatchObject({
    code: expect.stringMatching(/^(?:EISDIR|EACCES|EPERM)$/),
  });
  expect(await readdir(lock)).toEqual([]);
  expect(daemonSpawns()).toHaveLength(0);
});

it('protects a live child PID lease even with no instance record and allows cancellation without killing that peer', async () => {
  const homeDir = await home();
  await mkdir(join(homeDir, 'server'), { recursive: true });
  await writeFile(join(homeDir, 'server', 'ensure.lock'), String(process.pid));
  const controller = new AbortController();
  mocks.sleep.mockImplementation(async () => { controller.abort(new Error('stop waiting')); throw controller.signal.reason; });
  await expect(ensureServer({ homeDir, signal: controller.signal })).rejects.toThrow('stop waiting');
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(await readFile(join(homeDir, 'server', 'ensure.lock'), 'utf8')).toBe(String(process.pid));
});

it('connects on the first probe without sleeping when its spawned child is already ready', async () => {
  const homeDir = await home();
  let readyChild: ReturnType<typeof stubReadyChildSync> | undefined;
  const originalSpawnImpl = mocks.spawn.getMockImplementation()!;
  mocks.spawn.mockImplementation((exe: string, args: string[]) => {
    const child = originalSpawnImpl(exe, args);
    if (exe === process.execPath) {
      readyChild = stubReadyChildSync(homeDir, child.pid);
    }
    return child;
  });
  const connection = await ensureServer({ homeDir });
  try {
    expect(daemonSpawns()).toHaveLength(1);
    expect(mocks.sleep).not.toHaveBeenCalled();
    expect(mocks.unref).toHaveBeenCalledOnce();
    expect(connection).toMatchObject({
      url: readyChild!.url,
      token: readyChild!.token,
      serverId: readyChild!.serverId,
    });
    expect(await readdir(join(homeDir, 'server'))).toEqual(['instances']);
  } finally {
    await readyChild?.release();
  }
});

it('retries its spawned child with bounded 20/40/80/100ms backoff until ready', async () => {
  const homeDir = await home();
  let readyChild: ReturnType<typeof stubReadyChildSync> | undefined;
  let sleepCalls = 0;
  mocks.sleep.mockImplementation(async () => {
    sleepCalls += 1;
    if (sleepCalls === 5) {
      readyChild = stubReadyChildSync(homeDir, children[0]!.pid);
    }
  });
  const connection = await ensureServer({ homeDir });
  try {
    expect(daemonSpawns()).toHaveLength(1);
    expect(mocks.sleep.mock.calls.map(([ms]) => ms)).toEqual([20, 40, 80, 100, 100]);
    expect(mocks.unref).toHaveBeenCalledOnce();
    expect(connection).toMatchObject({
      url: readyChild!.url,
      token: readyChild!.token,
      serverId: readyChild!.serverId,
    });
    expect(await readdir(join(homeDir, 'server'))).toEqual(['instances']);
  } finally {
    await readyChild?.release();
  }
});

it('does not start another probe after the final truncated backoff reaches the deadline', async () => {
  const homeDir = await home();
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let readyChild: ReturnType<typeof stubReadyChildSync> | undefined;
  let sleepCalls = 0;
  mocks.sleep.mockImplementation(async (ms?: number) => {
    sleepCalls += 1;
    if (sleepCalls === 1) {
      now = 59_985;
      return;
    }
    now += ms ?? 0;
    readyChild = stubReadyChildSync(homeDir, children[0]!.pid);
  });
  const fetchSpy = vi.fn(() => { throw new Error('Unexpected post-deadline probe'); });
  vi.stubGlobal('fetch', fetchSpy);

  try {
    await expect(ensureServer({ homeDir })).rejects.toThrow([
      'Kiki server did not become ready before the startup deadline.',
      `See log: ${resolveGlobalLogPath(homeDir)}`,
      `Check daemon status: kiki doctor --home "${homeDir}"`,
      `Validate configuration: kiki doctor agents --home "${homeDir}"`,
    ].join('\n'));
    expect(mocks.sleep.mock.calls.map(([ms]) => ms)).toEqual([20, 15]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readyChild!.fetch).not.toHaveBeenCalled();
    expect(children[0]!.exitCode).toBe(137);
    expect(mocks.unref).not.toHaveBeenCalled();
    expect(await readdir(join(homeDir, 'server'))).toEqual(['instances']);
  } finally {
    await readyChild?.release();
  }
});

it('allows only one spawner under concurrent ensureServer calls and keeps lock contention wait at 100ms', async () => {
  const homeDir = await home();
  let readyChild: ReturnType<typeof stubReadyChildSync> | undefined;
  const winnerSleeping = Promise.withResolvers<void>();
  const contenderWaited = Promise.withResolvers<void>();
  const allowWinner = Promise.withResolvers<void>();
  const allowContender = Promise.withResolvers<void>();

  mocks.sleep.mockImplementation(async (ms?: number) => {
    if (ms === 20) {
      winnerSleeping.resolve();
      await allowWinner.promise;
      readyChild = stubReadyChildSync(homeDir, children[0]!.pid);
      allowContender.resolve();
      return;
    }
    if (ms === 100) {
      contenderWaited.resolve();
      await allowContender.promise;
    }
  });

  const first = ensureServer({ homeDir });
  await winnerSleeping.promise;
  const second = ensureServer({ homeDir });
  await contenderWaited.promise;
  allowWinner.resolve();

  const [connA, connB] = await Promise.all([first, second]);
  try {
    expect(daemonSpawns()).toHaveLength(1);
    expect(connA.serverId).toBe(readyChild!.serverId);
    expect(connB.serverId).toBe(readyChild!.serverId);
    expect(connA.url).toBe(readyChild!.url);
    expect(connB.url).toBe(readyChild!.url);
    expect(mocks.sleep.mock.calls.map(([ms]) => ms)).toEqual([20, 100]);
    expect(await readdir(join(homeDir, 'server'))).toEqual(['instances']);
  } finally {
    await readyChild?.release();
  }
});

it.each(['exit', 'exception', 'rejection', 'oom'] as const)('preserves %s diagnostics in an isolated home', async (mode) => {
  const homeDir = await home();
  const diagnostics = pathToFileURL(resolve(import.meta.dirname, '../../src/kiki/server-diagnostics.ts')).href;
  const action = {
    exit: 'process.exit(7)',
    exception: 'setImmediate(() => { throw new Error("fixture exception"); })',
    rejection: 'Promise.reject(new Error("fixture rejection"))',
    oom: 'const retained=[];while(true)retained.push(new Array(1000000).fill(Math.random()))',
  }[mode];
  const child = spawnSync(process.execPath, [
    '--max-old-space-size=32', '--input-type=module', '-e',
    `import {installServerDiagnostics} from ${JSON.stringify(diagnostics)};installServerDiagnostics(${JSON.stringify(homeDir)});${action}`,
  ], {
    env: { ...process.env, NODE_OPTIONS: '', DIAGNOSTIC_SECRET_FIXTURE: 'must-not-appear' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(child.error).toBeUndefined();
  expect(child.status).not.toBe(0);
  const records = (await readFile(join(homeDir, 'logs/server-runtime.log'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  expect(records[0]).toMatchObject({ event: 'starting', pid: expect.any(Number), heapLimitBytes: expect.any(Number) });
  if (mode === 'exit') expect(records.at(-1)).toMatchObject({ event: 'exit', code: 7 });
  else {
    const reports = await readdir(join(homeDir, 'logs/reports'));
    expect(reports).toHaveLength(1);
    const report = JSON.parse(await readFile(join(homeDir, 'logs/reports', reports[0]!), 'utf8'));
    expect(report.environmentVariables).toBeUndefined();
    expect(report.header.networkInterfaces).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain('must-not-appear');
    if (mode === 'oom') expect(report.header.event).toContain('Allocation failed');
    else expect(records).toContainEqual(expect.objectContaining({
      event: 'uncaught_exception',
      origin: mode === 'rejection' ? 'unhandledRejection' : 'uncaughtException',
    }));
  }
}, 30_000);

it('records periodic memory heartbeats without keeping the process alive', async () => {
  const homeDir = await home();
  const diagnostics = pathToFileURL(resolve(import.meta.dirname, '../../src/kiki/server-diagnostics.ts')).href;
  const child = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    `import {installServerDiagnostics} from ${JSON.stringify(diagnostics)};const d = installServerDiagnostics(${JSON.stringify(homeDir)}, 20);setTimeout(() => { d.stopHeartbeat(); }, 75);`,
  ], {
    env: { ...process.env, NODE_OPTIONS: '' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  const records = (await readFile(join(homeDir, 'logs/server-runtime.log'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  expect(records[0]).toMatchObject({ event: 'starting' });
  expect(records).toContainEqual(expect.objectContaining({
    event: 'heartbeat',
    rss: expect.any(Number),
    heapUsed: expect.any(Number),
    osFreeMemBytes: expect.any(Number),
    osTotalMemBytes: expect.any(Number),
    mallocedMemory: expect.any(Number),
    totalAvailableSize: expect.any(Number),
    numberOfNativeContexts: expect.any(Number),
    activeResourceCounts: expect.any(Object),
  }));
  expect(records.at(-1)).toMatchObject({ event: 'exit', code: 0 });
}, 30_000);

it('emits rate-limited host_memory_pressure and records unexpected worker diagnostics in server-runtime.log', async () => {
  const homeDir = await home();
  const diagnostics = pathToFileURL(resolve(import.meta.dirname, '../../src/kiki/server-diagnostics.ts')).href;
  const child = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    [
      `import { channel } from 'node:diagnostics_channel';`,
      `import { installServerDiagnostics } from ${JSON.stringify(diagnostics)};`,
      `let nowMs = 1_000_000;`,
      `const d = installServerDiagnostics(${JSON.stringify(homeDir)}, 15, {`,
      `  memoryPressureCooldownMs: 60_000,`,
      `  getFreeMemBytes: () => 2 * 1024 * 1024 * 1024,`,
      `  getTotalMemBytes: () => 32 * 1024 * 1024 * 1024,`,
      `  now: () => nowMs,`,
      `});`,
      `const ch = channel('kiki:worker-diagnostic');`,
      `ch.publish({ kind: 'error', worker: 'kiki-cpu', threadId: 7, errorName: 'RangeError', errorMessage: 'oom fixture' });`,
      `ch.publish({ kind: 'exit', worker: 'kiki-query-store', threadId: 9, code: 134 });`,
      `setTimeout(() => {`,
      `  d.dispose();`,
      `  ch.publish({ kind: 'exit', worker: 'kiki-cpu', threadId: 7, code: 99 });`,
      `}, 65);`,
    ].join('\n'),
  ], {
    env: { ...process.env, NODE_OPTIONS: '' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  const records = (await readFile(join(homeDir, 'logs/server-runtime.log'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  const pressures = records.filter((entry) => entry.event === 'host_memory_pressure');
  expect(pressures).toHaveLength(1);
  expect(pressures[0]).toMatchObject({
    event: 'host_memory_pressure',
    osFreeMemBytes: 2 * 1024 * 1024 * 1024,
    osTotalMemBytes: 32 * 1024 * 1024 * 1024,
    thresholdBytes: 4 * 1024 * 1024 * 1024,
  });
  expect(records).toContainEqual(expect.objectContaining({
    event: 'worker_error',
    worker: 'kiki-cpu',
    threadId: 7,
    errorName: 'RangeError',
    errorMessage: 'oom fixture',
  }));
  expect(records).toContainEqual(expect.objectContaining({
    event: 'worker_exit',
    worker: 'kiki-query-store',
    threadId: 9,
    code: 134,
  }));
  expect(records.some((entry) => entry.event === 'worker_exit' && entry.code === 99)).toBe(false);
}, 30_000);
