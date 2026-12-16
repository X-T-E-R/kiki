import { EventEmitter } from 'node:events';
import { closeSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDaemonNodeOptions,
  buildDaemonSpawnEnv,
  computeDaemonHeapMb,
  DaemonSupervisor,
  defaultCaptureWindowsCrashContext,
  resolveDaemonHeapCliArg,
  type SpawnedDaemonChild,
} from '#/main/daemonSupervisor';
import { PrefsAndUpdateService } from '#/main/prefsAndUpdateService';
import {
  openDetachedBackendLogFd,
  readBackendLogTail,
} from '#/main/rotatingLog';
import { executeStopBackgroundSpace, executeTrayQuit } from '#/main/trayService';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kiki-desktop-daemon-'));
  tempDirs.push(dir);
  return dir;
}

class FakeDaemonChild extends EventEmitter implements SpawnedDaemonChild {
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  unrefCalled = false;

  constructor(readonly pid: number) {
    super();
  }

  unref(): void {
    this.unrefCalled = true;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrlString(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('DaemonSupervisor', () => {
  it('computes uncaged bundled Node 24 heap policy and omits ELECTRON_RUN_AS_NODE while injecting KIKI_INJECTED_HEAP_OPTION without leaking redirect guard', () => {
    expect(computeDaemonHeapMb(4 * 1024 * 1024 * 1024)).toBe(2048);
    expect(computeDaemonHeapMb(8 * 1024 * 1024 * 1024)).toBe(2048);
    expect(computeDaemonHeapMb(16 * 1024 * 1024 * 1024)).toBe(4096);
    expect(computeDaemonHeapMb(32 * 1024 * 1024 * 1024)).toBe(8192);
    expect(computeDaemonHeapMb(64 * 1024 * 1024 * 1024)).toBe(8192);
    expect(buildDaemonNodeOptions('--max_old_space_size=2048', 64 * 1024 * 1024 * 1024)).toEqual({
      nodeOptions: '--max_old_space_size=2048',
      injectedHeapOption: '',
    });
    expect(buildDaemonNodeOptions('--max_old_space_size=8192', 64 * 1024 * 1024 * 1024)).toEqual({
      nodeOptions: '--max_old_space_size=8192',
      injectedHeapOption: '',
    });
    expect(resolveDaemonHeapCliArg('--max-old-space-size=2048', 64 * 1024 * 1024 * 1024)).toEqual({
      cliHeapArg: '--max-old-space-size=2048',
      injectedHeapOption: '',
    });
    expect(resolveDaemonHeapCliArg('--max-old-space-size=16384', 64 * 1024 * 1024 * 1024)).toEqual({
      cliHeapArg: '--max-old-space-size=16384',
      injectedHeapOption: '',
    });
    expect(
      resolveDaemonHeapCliArg('--max-old-space-size=2048 --max-old-space-size=16384', 64 * 1024 * 1024 * 1024),
    ).toEqual({
      cliHeapArg: '--max-old-space-size=16384',
      injectedHeapOption: '',
    });
    expect(
      buildDaemonNodeOptions('--max-old-space-size=2048 --max-old-space-size=16384', 64 * 1024 * 1024 * 1024),
    ).toEqual({
      nodeOptions: '--max-old-space-size=2048 --max-old-space-size=16384',
      injectedHeapOption: '',
    });
    expect(resolveDaemonHeapCliArg('', 64 * 1024 * 1024 * 1024)).toEqual({
      cliHeapArg: '--max-old-space-size=8192',
      injectedHeapOption: '--max-old-space-size=8192',
    });

    const env = buildDaemonSpawnEnv(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        shellBinary: '/opt/kiki/kiki-desktop',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: '/home/user/.kiki',
        oauthHomeDir: '/home/user/.kiki',
      },
      {
        ELECTRON_RUN_AS_NODE: '1',
        KIKI_NO_RELEASE_REDIRECT: '1',
        NODE_OPTIONS: '--trace-warnings',
      },
      64 * 1024 * 1024 * 1024,
    );

    expect(env['ELECTRON_RUN_AS_NODE']).toBeUndefined();
    expect(env['KIKI_DESKTOP_BUNDLED']).toBe('1');
    expect(env['KIKI_NO_RELEASE_REDIRECT']).toBeUndefined();
    expect(env['NODE_OPTIONS']).toBe('--trace-warnings --max-old-space-size=8192');
    expect(env['KIKI_INJECTED_HEAP_OPTION']).toBe('--max-old-space-size=8192');
    expect(env['NODE_COMPILE_CACHE']).toBe(join('/opt/kiki', 'compile-cache'));
    expect(env['NODE_COMPILE_CACHE_PORTABLE']).toBe('1');
    expect(env['KIKI_INJECTED_COMPILE_CACHE']).toBe('1');
  });

  it('spawns detached bundled Node 24 daemon with --use-system-ca, unrefs on ready, and survives window close (detachDesktop)', async () => {
    const home = makeTempHome();
    const child = new FakeDaemonChild(4242);
    let capturedCmd: string | undefined;
    let capturedArgs: readonly string[] | undefined;
    let capturedOptions: { detached?: boolean; env?: NodeJS.ProcessEnv } | undefined;
    const priorityCalls: Array<readonly [number, number]> = [];

    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        shellBinary: '/opt/kiki/kiki-desktop',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: (pid) => pid === 4242,
        setProcessPriority: (pid, priority) => {
          priorityCalls.push([pid, priority]);
        },
        spawnFn: (cmd, args, options) => {
          capturedCmd = cmd;
          capturedArgs = args;
          capturedOptions = { detached: options.detached, env: options.env };
          mkdirSync(join(home, 'server', 'instances'), { recursive: true });
          writeFileSync(join(home, 'server.local-owner'), 'owner-secret-token');
          writeFileSync(
            join(home, 'server', 'instances', '4242.json'),
            JSON.stringify({ pid: 4242, port: 19001, serverId: 'srv-1' }),
          );
          return child;
        },
        fetchFn: async (input) => {
          const url = requestUrlString(input);
          if (url.endsWith('/api/meta')) {
            return jsonResponse({
              code: 0,
              msg: 'ok',
              data: { server_id: 'srv-1', home_id: 'main', desktop_managed: true },
            });
          }
          return jsonResponse({ code: 1, msg: 'unexpected' }, 404);
        },
      },
    );

    const connection = await supervisor.discoverConnection();
    expect(connection).toEqual({
      config: { url: 'http://127.0.0.1:19001', token: 'owner-secret-token' },
      persist: false,
    });
    expect(capturedCmd).toBe('/opt/kiki/resources/runtime/node/bin/node');
    expect(capturedArgs?.[0]).toBe('--use-system-ca');
    expect(capturedArgs?.[1]).toMatch(/^--max-old-space-size=\d+$/);
    expect(capturedArgs?.[2]).toBe('/opt/kiki/server-entry.mjs');
    expect(capturedOptions?.detached).toBe(true);
    expect(capturedOptions?.env?.['ELECTRON_RUN_AS_NODE']).toBeUndefined();
    expect(priorityCalls).toEqual([[4242, 0]]);
    expect(child.unrefCalled).toBe(true);

    // Closing the desktop window or calling cancelStartup after readiness MUST NOT kill the daemon.
    supervisor.detachDesktop();
    await supervisor.cancelStartup();
    expect(child.killedSignals).toEqual([]);
  });

  it('kills ONLY the pre-ready child when cancelStartup() fires before readiness', async () => {
    const home = makeTempHome();
    const child = new FakeDaemonChild(5151);

    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: () => true,
        spawnFn: () => child,
        fetchFn: async () => jsonResponse({ code: 1 }, 503),
        pollIntervalMs: 50,
      },
    );

    const pending = supervisor.discoverConnection();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await supervisor.cancelStartup();

    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(child.killedSignals).toEqual(['SIGTERM']);
    expect(child.unrefCalled).toBe(false);
  });

  it('tray Quit confirms pending work, stops ONLY desktop-managed local daemons, and never kills external daemons', async () => {
    const home = makeTempHome();
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.local-owner'), 'tok');
    writeFileSync(join(home, 'server', 'instances', '777.json'), JSON.stringify({ pid: 777, port: 19002 }));

    const lifecyclePosts: Array<{ action: string; interrupt_work: boolean }> = [];
    let managed = true;
    let pendingWork = ['session-1'];

    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: (pid) => pid === 777,
        shutdownGraceMs: 10,
        fetchFn: async (input, init) => {
          const url = requestUrlString(input);
          if (url.endsWith('/api/meta')) {
            return jsonResponse({
              code: 0,
              msg: 'ok',
              data: { server_id: 'srv-managed', home_id: 'main', desktop_managed: managed },
            });
          }
          if (url.endsWith('/api/desktop-lifecycle') && (!init?.method || init.method === 'GET')) {
            return jsonResponse({
              code: 0,
              msg: 'ok',
              data: {
                server_id: 'srv-managed',
                home_id: 'main',
                managed,
                draining: false,
                work_pending: pendingWork,
              },
            });
          }
          if (url.endsWith('/api/desktop-lifecycle') && init?.method === 'POST') {
            const rawBody = typeof init.body === 'string' ? init.body : '';
            const body = JSON.parse(rawBody) as { action: string; interrupt_work: boolean };
            lifecyclePosts.push(body);
            return jsonResponse({ code: 0, msg: 'ok', data: { ok: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    // Non-spawning attach works for --tray-only
    const attached = await supervisor.attachIfRunning();
    expect(attached?.config.url).toBe('http://127.0.0.1:19002');

    // User cancels quit when pending work exists -> daemon stays running, app does not quit.
    let released = false;
    const cancelledQuit = await executeTrayQuit({
      stopManagedDaemon: (opts) => supervisor.stopManagedDaemon(opts),
      confirmInterruptPendingWork: async () => false,
      detachDesktop: () => {
        supervisor.detachDesktop();
      },
      releaseQuit: () => {
        released = true;
      },
    });
    expect(cancelledQuit.quit).toBe(false);
    expect(released).toBe(false);
    expect(lifecyclePosts).toEqual([]);

    // User confirms quit -> POST /api/desktop-lifecycle stops managed daemon.
    const confirmedQuit = await executeTrayQuit({
      stopManagedDaemon: (opts) => supervisor.stopManagedDaemon(opts),
      confirmInterruptPendingWork: async (work) => work.includes('session-1'),
      detachDesktop: () => {
        supervisor.detachDesktop();
      },
      releaseQuit: () => {
        released = true;
      },
    });
    expect(confirmedQuit.quit).toBe(true);
    expect(released).toBe(true);
    expect(lifecyclePosts).toEqual([
      { action: 'quit', server_id: 'srv-managed', consent: true, interrupt_work: true },
    ]);

    // External daemon (managed=false) is NEVER stopped by Tray Quit.
    managed = false;
    pendingWork = [];
    lifecyclePosts.length = 0;
    await supervisor.attachIfRunning();
    const externalStop = await supervisor.stopManagedDaemon({ action: 'quit', interruptWork: true });
    expect(externalStop).toEqual({ stopped: false, reason: 'external' });
    expect(lifecyclePosts).toEqual([]);
  });

  it('stops a background space via home-scoped stopManagedDaemonForHome after confirmation without detaching active window daemon', async () => {
    const activeHome = makeTempHome();
    const bgHome = makeTempHome();
    mkdirSync(join(activeHome, 'server', 'instances'), { recursive: true });
    mkdirSync(join(bgHome, 'server', 'instances'), { recursive: true });
    writeFileSync(join(activeHome, 'server.local-owner'), 'tok-active');
    writeFileSync(join(bgHome, 'server.local-owner'), 'tok-bg');
    writeFileSync(join(activeHome, 'server', 'instances', '101.json'), JSON.stringify({ pid: 101, port: 19101 }));
    writeFileSync(join(bgHome, 'server', 'instances', '202.json'), JSON.stringify({ pid: 202, port: 19202 }));

    const stoppedPorts: number[] = [];
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: activeHome,
      },
      {
        isPidAlive: (pid) => pid === 101 || pid === 202,
        shutdownGraceMs: 10,
        fetchFn: async (input, init) => {
          const url = new URL(requestUrlString(input));
          const port = Number(url.port);
          if (url.pathname === '/api/meta') {
            return jsonResponse({
              code: 0,
              msg: 'ok',
              data: { server_id: `srv-${port}`, home_id: port === 19101 ? 'main' : 'bg', desktop_managed: true },
            });
          }
          if (url.pathname === '/api/desktop-lifecycle' && (!init?.method || init.method === 'GET')) {
            return jsonResponse({
              code: 0,
              msg: 'ok',
              data: { server_id: `srv-${port}`, home_id: port === 19101 ? 'main' : 'bg', managed: true, draining: false, work_pending: [] },
            });
          }
          if (url.pathname === '/api/desktop-lifecycle' && init?.method === 'POST') {
            stoppedPorts.push(port);
            return jsonResponse({ code: 0, msg: 'ok', data: { ok: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    await supervisor.attachIfRunning();
    expect(supervisor.currentConnection?.url).toBe('http://127.0.0.1:19101');

    const cancelled = await executeStopBackgroundSpace({
      spaceName: 'Background',
      spacePath: bgHome,
      confirmStopSpace: async () => false,
      stopManagedDaemonForHome: (homeDir, opts) => supervisor.stopManagedDaemonForHome(homeDir, opts),
    });
    expect(cancelled).toEqual({ stopped: false, reason: 'cancelled' });
    expect(stoppedPorts).toEqual([]);

    const stopped = await executeStopBackgroundSpace({
      spaceName: 'Background',
      spacePath: bgHome,
      confirmStopSpace: async () => true,
      stopManagedDaemonForHome: (homeDir, opts) => supervisor.stopManagedDaemonForHome(homeDir, opts),
    });
    expect(stopped).toEqual({ stopped: true, reason: 'stopped' });
    expect(stoppedPorts).toEqual([19202]);
    // Active window's target home and attached connection remain completely untouched!
    expect(supervisor.activeHomeDir).toBe(activeHome);
    expect(supervisor.currentConnection?.url).toBe('http://127.0.0.1:19101');
  });

  it('delegates SSH, spaces, and plugin-focus calls to kap-server /api/desktop/* endpoints', async () => {
    const home = makeTempHome();
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.local-owner'), 'tok');
    writeFileSync(join(home, 'server', 'instances', '888.json'), JSON.stringify({ pid: 888, port: 19003 }));

    const calls: string[] = [];
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: (pid) => pid === 888,
        fetchFn: async (input, init) => {
          const url = new URL(requestUrlString(input));
          const method = init?.method ?? 'GET';
          calls.push(`${method} ${url.pathname}${url.search}`);
          if (url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, msg: 'ok', data: { server_id: 's8', home_id: 'main', desktop_managed: true } });
          }
          if (url.pathname === '/api/desktop/ssh/profiles') {
            return jsonResponse({ code: 0, msg: 'ok', data: { profiles: [] } });
          }
          if (url.pathname === '/api/desktop/spaces') {
            return jsonResponse({ code: 0, msg: 'ok', data: { spaces: [], statuses: [] } });
          }
          if (url.pathname === '/api/desktop/plugin-focus') {
            return jsonResponse({
              code: 0,
              msg: 'ok',
              data: { focus: { homeId: 'main', route: '/s/session-brief', requestId: 42 } },
            });
          }
          if (url.pathname === '/api/desktop/plugin-focus/ack') {
            return jsonResponse({ code: 0, msg: 'ok', data: { cleared: true } });
          }
          if (url.pathname === '/api/desktop/plugin-focus/remember') {
            return jsonResponse({ code: 0, msg: 'ok', data: { remembered: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    expect(await supervisor.listSshProfiles()).toEqual([]);
    expect(await supervisor.listSpacesAndStatuses()).toEqual({ spaces: [], statuses: [] });
    expect(await supervisor.readPluginFocus('main')).toEqual({
      homeId: 'main',
      route: '/s/session-brief',
      requestId: 42,
    });
    await supervisor.ackPluginFocus('main', 42);
    await supervisor.rememberPluginFocus('main', 42);

    expect(calls).toContain('GET /api/desktop/ssh/profiles');
    expect(calls).toContain('GET /api/desktop/spaces');
    expect(calls).toContain('GET /api/desktop/plugin-focus?home_id=main');
    expect(calls).toContain('POST /api/desktop/plugin-focus/ack');
    expect(calls).toContain('POST /api/desktop/plugin-focus/remember');
  });

  it('rotates desktop-backend.log via openDetachedBackendLogFd and decodes UTF-8 tails via TextDecoder', async () => {
    const home = makeTempHome();
    const first = openDetachedBackendLogFd(home, 32, 2);
    closeSync(first.fd);
    writeFileSync(first.path, `${'x'.repeat(40)}\n`);

    const second = openDetachedBackendLogFd(home, 32, 2);
    closeSync(second.fd);
    expect(statSync(`${first.path}.1`).size).toBeGreaterThanOrEqual(40);

    const multiLine = ['alpha-1', '测试中文日志-2', 'FATAL_BOOT_ERR-3'].join('\n');
    writeFileSync(first.path, `${'p'.repeat(200)}\n${multiLine}\n`, 'utf8');
    const tail = await readBackendLogTail(home, 2, 64);
    expect(tail).toEqual(['测试中文日志-2', 'FATAL_BOOT_ERR-3']);
    expect(tail.join('\n')).not.toContain('\uFFFD');
  });

  it('emits connection.tsx-compatible stage payloads, serializes concurrent ensure.lock, and isolates sibling restartSpace', async () => {
    const activeHome = makeTempHome();
    const siblingHome = makeTempHome();
    let spawnCount = 0;
    const stages: unknown[] = [];

    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: activeHome,
      },
      {
        isPidAlive: (pid) => pid === 3101 || pid === 3202,
        spawnFn: (_cmd, _args, opts) => {
          spawnCount += 1;
          const targetHome = opts.env?.['KIKI_HOME'] ?? activeHome;
          const pid = targetHome === activeHome ? 3101 : 3202;
          const port = targetHome === activeHome ? 29101 : 29202;
          mkdirSync(join(targetHome, 'server', 'instances'), { recursive: true });
          writeFileSync(join(targetHome, 'server.local-owner'), `tok-${port}`);
          writeFileSync(
            join(targetHome, 'server', 'instances', `${pid}.json`),
            JSON.stringify({ pid, port, serverId: `srv-${port}` }),
          );
          return new FakeDaemonChild(pid);
        },
        fetchFn: async (input, init) => {
          const url = new URL(requestUrlString(input));
          const port = Number(url.port);
          if (url.pathname === '/api/meta') {
            return jsonResponse({
              code: 0,
              msg: 'ok',
              data: {
                server_id: `srv-${port}`,
                home_id: port === 29101 ? 'main' : 'sibling',
                desktop_managed: true,
              },
            });
          }
          if (url.pathname === '/api/desktop-lifecycle' && (!init?.method || init.method === 'GET')) {
            return jsonResponse({
              code: 0,
              msg: 'ok',
              data: {
                server_id: `srv-${port}`,
                home_id: port === 29101 ? 'main' : 'sibling',
                managed: true,
                draining: false,
                work_pending: [],
              },
            });
          }
          if (url.pathname === '/api/desktop-lifecycle' && init?.method === 'POST') {
            return jsonResponse({ code: 0, msg: 'ok', data: { ok: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    supervisor.onBackendStage((payload) => stages.push(payload));
    const [c1, c2] = await Promise.all([supervisor.discoverConnection(), supervisor.discoverConnection()]);
    expect(c1.config.url).toBe('http://127.0.0.1:29101');
    expect(c2.config.url).toBe('http://127.0.0.1:29101');
    expect(spawnCount).toBe(1);
    expect(stages).toContain('waiting');
    expect(stages).toContainEqual({
      stage: 'ready',
      connection: { url: 'http://127.0.0.1:29101', token: 'tok-29101' },
      homeId: 'main',
    });

    const siblingConn = await supervisor.restartSpace(siblingHome);
    expect(siblingConn.config.url).toBe('http://127.0.0.1:29202');
    expect(supervisor.activeHomeDir).toBe(activeHome);
    expect(supervisor.currentConnection?.url).toBe('http://127.0.0.1:29101');
  });

  it('includes stderrTail and logPath in failed stage and discoverConnectionEnvelope on startup crash', async () => {
    const home = makeTempHome();
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(join(home, 'logs', 'desktop-backend.log'), 'BOOT_LINE_1\nBOOT_CRASH_REASON\n', 'utf8');

    const stages: unknown[] = [];
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: () => false,
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        spawnFn: () => {
          const failing = new FakeDaemonChild(9090);
          queueMicrotask(() => {
            failing.emit('exit', 1, null);
          });
          return failing;
        },
        fetchFn: async () => jsonResponse({ code: 1 }, 503),
        pollIntervalMs: 10,
      },
    );
    supervisor.onBackendStage((p) => stages.push(p));

    const envelope = await supervisor.discoverConnectionEnvelope();
    expect(envelope.ok).toBe(false);
    if (!envelope.ok) {
      expect(envelope.failure.message).toContain('BOOT_CRASH_REASON');
      expect(envelope.failure.stderrTail).toContain('BOOT_CRASH_REASON');
      expect(envelope.failure.logPath).toContain('desktop-backend.log');
    }
    expect(
      stages.some(
        (s) =>
          typeof s === 'object' &&
          s !== null &&
          'stage' in s &&
          (s as { stage: string }).stage === 'failed',
      ),
    ).toBe(true);
  });

  it('aborts an in-flight discoveryFlight when setTargetHome switches spaces so the new space never inherits the old flight', async () => {
    const homeA = makeTempHome();
    const homeB = makeTempHome();
    mkdirSync(join(homeB, 'server', 'instances'), { recursive: true });
    writeFileSync(join(homeB, 'server.local-owner'), 'token-b');
    writeFileSync(
      join(homeB, 'server', 'instances', 'srv-b.json'),
      JSON.stringify({ server_id: 'srv-b', pid: 7777, port: 42002 }),
    );

    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: homeA,
      },
      {
        isPidAlive: (pid) => pid === 7777 || pid === 6666,
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        spawnFn: () => new FakeDaemonChild(6666),
        fetchFn: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === 'http://127.0.0.1:42002/api/meta') {
            return jsonResponse({
              code: 0,
              data: { server_id: 'srv-b', server_home_id: 'space-b', desktop_managed: true },
            });
          }
          if (url === 'http://127.0.0.1:42002/api/remote-connections/handshake') {
            return jsonResponse({
              code: 0,
              data: { server_id: 'srv-b', server_home_id: 'space-b' },
            });
          }
          return jsonResponse({ code: 1 }, 503);
        },
        pollIntervalMs: 50,
      },
    );

    const staleFlight = supervisor.discoverConnection();
    const staleRejected = expect(staleFlight).rejects.toThrow(/newer space switch/i);
    supervisor.setTargetHome(homeB);
    const nextConn = await supervisor.discoverConnection();
    expect(nextConn.config.url).toBe('http://127.0.0.1:42002');
    await staleRejected;
  });

  it('force-kills hung managed daemons across all tracked spaces on Quit, hides UI immediately, and blocks health recovery', async () => {
    const mainHome = makeTempHome();
    const childHome = makeTempHome();
    mkdirSync(join(mainHome, 'server', 'instances'), { recursive: true });
    mkdirSync(join(childHome, 'server', 'instances'), { recursive: true });
    writeFileSync(join(mainHome, 'server.local-owner'), 'tok-main');
    writeFileSync(join(childHome, 'server.local-owner'), 'tok-child');
    writeFileSync(
      join(mainHome, 'server', 'instances', 'm.json'),
      JSON.stringify({ server_id: 'srv-main', pid: 5101, port: 51001, started_at: 1000 }),
    );
    writeFileSync(
      join(childHome, 'server', 'instances', 'c.json'),
      JSON.stringify({ server_id: 'srv-child', pid: 5202, port: 52002, started_at: 2000 }),
    );

    const alivePids = new Set<number>([5101, 5202]);
    const treeKilledPids: number[] = [];
    const events: string[] = [];
    const lifecycleGetCounts = new Map<number, number>();

    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: mainHome,
      },
      {
        isPidAlive: (pid) => alivePids.has(pid),
        forceKillPidTree: async (pid) => {
          treeKilledPids.push(pid);
          alivePids.delete(pid);
          events.push(`tree-kill:${pid}`);
        },
        pollIntervalMs: 10,
        quitProbeTimeoutMs: 50,
        shutdownGraceMs: 30,
        fetchFn: async (input, init) => {
          const url = new URL(requestUrlString(input));
          const port = Number(url.port);
          if (url.pathname === '/api/meta') {
            return jsonResponse({
              code: 0,
              data: {
                server_id: port === 51001 ? 'srv-main' : 'srv-child',
                home_id: port === 51001 ? 'main' : 'child',
                desktop_managed: true,
              },
            });
          }
          if (url.pathname === '/api/desktop-lifecycle' && (!init?.method || init.method === 'GET')) {
            lifecycleGetCounts.set(port, (lifecycleGetCounts.get(port) ?? 0) + 1);
            return jsonResponse({
              code: 0,
              data: {
                server_id: port === 51001 ? 'srv-main' : 'srv-child',
                home_id: port === 51001 ? 'main' : 'child',
                managed: true,
                draining: false,
                work_pending: [],
              },
            });
          }
          if (url.pathname === '/api/desktop-lifecycle' && init?.method === 'POST') {
            events.push(`post:${port}`);
            // Simulate t1026: kap-server replies 200 ok BEFORE setImmediate(onShutdown), then hangs forever!
            return jsonResponse({ code: 0, data: { ok: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    await supervisor.discoverConnection();
    supervisor.setTargetHome(childHome, childHome);
    await supervisor.discoverConnection();

    await executeTrayQuit({
      collectPendingWork: () => supervisor.collectManagedQuitPendingWork(),
      beginImmediateQuitUi: () => {
        events.push('hide-windows-immediately');
        supervisor.markShuttingDown();
      },
      stopManagedDaemon: ({ interruptWork }) =>
        supervisor.shutdownAllManagedDaemons({ interruptWork }),
      confirmInterruptPendingWork: async () => true,
      detachDesktop: () => supervisor.detachDesktop(),
      releaseQuit: () => {
        events.push('app-exit-0');
      },
    });

    // Window hides BEFORE waiting on daemon shutdown, GET /api/desktop-lifecycle runs ONLY ONCE per space (zero duplicate round-trip), both hung PIDs are tree-killed, and stale instance records are cleaned!
    expect(events[0]).toBe('hide-windows-immediately');
    expect(events.at(-1)).toBe('app-exit-0');
    expect(lifecycleGetCounts.get(51001)).toBe(1);
    expect(lifecycleGetCounts.get(52002)).toBe(1);
    expect(treeKilledPids.toSorted()).toEqual([5101, 5202]);
    expect(supervisor.isShuttingDown).toBe(true);
    await supervisor.checkHealthAndRecoverIfNeeded();
    await expect(supervisor.discoverConnection()).rejects.toThrow(/shutting down/i);

    // Update-install drain sends action: 'update' and uses shutdownGraceMs instead of quitGraceMs!
    const updateHome = makeTempHome();
    mkdirSync(join(updateHome, 'server', 'instances'), { recursive: true });
    writeFileSync(join(updateHome, 'server.local-owner'), 'tok-upd');
    writeFileSync(
      join(updateHome, 'server', 'instances', 'u.json'),
      JSON.stringify({ server_id: 'srv-upd', pid: 5303, port: 53003, started_at: 3000 }),
    );
    const updatePostedActions: string[] = [];
    let updAlive = true;
    const updSupervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: updateHome,
      },
      {
        isPidAlive: () => updAlive,
        quitGraceMs: 10,
        shutdownGraceMs: 25,
        fetchFn: async (input, init) => {
          const url = new URL(requestUrlString(input));
          if (url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-upd', home_id: 'main', desktop_managed: true } });
          }
          if (url.pathname === '/api/desktop-lifecycle' && (!init?.method || init.method === 'GET')) {
            return jsonResponse({ code: 0, data: { server_id: 'srv-upd', home_id: 'main', managed: true, draining: false, work_pending: [] } });
          }
          if (url.pathname === '/api/desktop-lifecycle' && init?.method === 'POST') {
            const parsed = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { action?: string };
            if (parsed.action) updatePostedActions.push(parsed.action);
            updAlive = false;
            return jsonResponse({ code: 0, data: { ok: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );
    await updSupervisor.discoverConnection();
    await updSupervisor.shutdownAllManagedDaemons({ action: 'update', interruptWork: true });
    expect(updatePostedActions).toEqual(['update']);
  });

  it('scrubs inherited parent SEA/daemon runtime env keys in buildDaemonSpawnEnv', () => {
    const env = buildDaemonSpawnEnv(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: '/tmp/kiki-home',
        buildId: '070-new-sha',
      },
      {
        PATH: '/usr/bin',
        KIKI_BUILD_ID: '061-old-sha',
        KIKI_BUILD_CHANNEL: 'dev',
        KIKI_SQLITE_INDEXER_SEA: '1',
        KIKI_PLUGIN_HOST_RUNNER: 'C:\\old\\hostRunner.mjs',
        KIKI_WINDOWS_PROCESS_HELPER: 'C:\\old\\helper.exe',
        KIKI_CLI: 'C:\\old\\kiki-server.exe',
      },
      32 * 1024 * 1024 * 1024,
      { heapPassedViaArgv: true },
    );
    expect(env['KIKI_BUILD_ID']).toBe('070-new-sha');
    expect(env['KIKI_BUILD_CHANNEL']).toBeUndefined();
    expect(env['KIKI_SQLITE_INDEXER_SEA']).toBeUndefined();
    expect(env['KIKI_PLUGIN_HOST_RUNNER']).toBeUndefined();
    expect(env['KIKI_WINDOWS_PROCESS_HELPER']).toBeUndefined();
    expect(env['KIKI_CLI']).toBeUndefined();
  });

  it('suppresses automatic daemon recovery while an external hot-switch.json is active', async () => {
    const runtimeRoot = makeTempHome();
    const activeDir = join(runtimeRoot, 'active');
    const homeDir = makeTempHome();
    mkdirSync(activeDir, { recursive: true });
    mkdirSync(join(homeDir, 'server', 'instances'), { recursive: true });
    writeFileSync(join(homeDir, 'server.local-owner'), 'tok-hs');
    writeFileSync(
      join(homeDir, 'server', 'instances', 'hs.json'),
      JSON.stringify({ server_id: 'srv-hs', pid: 7701, port: 57701, started_at: 1000 }),
    );

    let serverReachable = true;
    let spawnCount = 0;
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: join(activeDir, 'resources', 'runtime', 'node', 'node.exe'),
        shellBinary: join(activeDir, 'kiki-desktop.exe'),
        serverEntry: join(activeDir, 'resources', 'app.asar.unpacked', 'dist', 'server', 'server-entry.mjs'),
        homeDir,
      },
      {
        isPidAlive: () => serverReachable,
        spawnFn: () => {
          spawnCount += 1;
          return new FakeDaemonChild(9999);
        },
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (!serverReachable) throw new Error('ECONNREFUSED');
          if (url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-hs', home_id: 'main', desktop_managed: true } });
          }
          if (url.pathname === '/api/desktop-lifecycle') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-hs', home_id: 'main', managed: true, draining: false, work_pending: [] } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    await supervisor.discoverConnection();
    writeFileSync(join(runtimeRoot, 'hot-switch.json'), JSON.stringify({ schemaVersion: 1, phase: 'stopping' }));
    serverReachable = false;
    await supervisor.checkHealthAndRecoverIfNeeded();
    expect(spawnCount).toBe(0);
  });

  it('coalesces concurrent ensureSpaceDaemon starts without mutating active targetHome or attached connection', async () => {
    const mainHome = makeTempHome();
    const childHome = makeTempHome();
    const childOauthHome = makeTempHome();
    mkdirSync(join(mainHome, 'server', 'instances'), { recursive: true });
    writeFileSync(join(mainHome, 'server.local-owner'), 'tok-main');
    writeFileSync(
      join(mainHome, 'server', 'instances', 'm.json'),
      JSON.stringify({ server_id: 'srv-main', pid: 6101, port: 56101, started_at: 1000 }),
    );

    const spawnCalls: Array<{ readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    const stageEvents: unknown[] = [];
    let childReady = false;
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: mainHome,
        oauthHomeDir: mainHome,
      },
      {
        pollIntervalMs: 5,
        startupTimeoutMs: 5_000,
        isPidAlive: (pid) => pid === 6101 || (childReady && pid === 6202),
        spawnFn: (_cmd, args, opts) => {
          spawnCalls.push({ args, env: opts.env });
          const child = new FakeDaemonChild(6202);
          setTimeout(() => {
            mkdirSync(join(childHome, 'server', 'instances'), { recursive: true });
            writeFileSync(join(childHome, 'server.local-owner'), 'tok-child');
            writeFileSync(
              join(childHome, 'server', 'instances', 'c.json'),
              JSON.stringify({ server_id: 'srv-child', pid: 6202, port: 56202, started_at: 2000 }),
            );
            childReady = true;
          }, 15);
          return child;
        },
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (url.port === '56101' && url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-main', home_id: 'main', desktop_managed: true } });
          }
          if (url.port === '56202' && url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-child', home_id: 'h-child', desktop_managed: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    await supervisor.discoverConnection();
    supervisor.on('stage', (payload) => stageEvents.push(payload));

    const [first, second, third] = await Promise.all([
      supervisor.ensureSpaceDaemon(childHome, childOauthHome, 'debug'),
      supervisor.ensureSpaceDaemon(childHome, childOauthHome, 'debug'),
      supervisor.ensureSpaceDaemon(childHome, childOauthHome, 'debug'),
    ]);

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.args).toContain('--idle-exit');
    expect(spawnCalls[0]?.args).toContain('30m');
    expect(spawnCalls[0]?.env?.['KIKI_HOME']).toBe(childHome);
    expect(spawnCalls[0]?.env?.['KIKI_DESKTOP_OAUTH_HOME']).toBe(childOauthHome);
    expect(first.config.url).toBe('http://127.0.0.1:56202');
    expect(second.config.url).toBe('http://127.0.0.1:56202');
    expect(third.config.url).toBe('http://127.0.0.1:56202');
    expect(supervisor.activeHomeDir).toBe(mainHome);
    expect(supervisor.currentConnection?.url).toBe('http://127.0.0.1:56101');
    expect(stageEvents).toEqual([]);
  });

  it('reads main remote fleet from live daemon when hot and falls back to sanitized outbound-connections.json when cold', async () => {
    const mainHome = makeTempHome();
    const childHome = makeTempHome();
    const connId = '11111111-1111-4111-8111-111111111111';
    const rawRecord = {
      id: connId,
      label: 'Mac Studio',
      endpoint: 'https://mac.example.test:19918',
      target: { homeId: '22222222-2222-4222-8222-222222222222', hostId: 'mac-host-1', protocol: 1 },
      credentialRef: connId,
      enabled: true,
      backgroundSummary: true,
      purposes: ['gui'],
      state: 'online',
      activeLeases: 3,
      summary: {
        value: { online: true, busy_sessions: 1, needs_you_sessions: 0, revision: 'rev-1', as_of: 1000 },
        lastSeen: 1000,
        stale: false,
      },
      secretToken: 'MUST_BE_STRIPPED',
      internalCredential: 'ALSO_STRIPPED',
    };
    mkdirSync(join(mainHome, 'server'), { recursive: true });
    writeFileSync(join(mainHome, 'server', 'outbound-connections.json'), JSON.stringify([rawRecord]));

    let mainHot = false;
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: childHome,
      },
      {
        isPidAlive: () => mainHot,
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (mainHot && url.port === '56301' && url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-main', home_id: 'main', desktop_managed: true } });
          }
          if (mainHot && url.port === '56301' && url.pathname === '/api/remote-connections') {
            return jsonResponse({ code: 0, data: [rawRecord] });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    const coldFleet = await supervisor.readMainRemoteConnections(mainHome);
    expect(coldFleet).toHaveLength(1);
    expect(coldFleet[0]).toMatchObject({
      id: connId,
      label: 'Mac Studio',
      state: 'offline',
      activeLeases: 0,
      summary: { stale: true },
    });
    expect((coldFleet[0] as unknown as Record<string, unknown>)['secretToken']).toBeUndefined();
    expect((coldFleet[0] as unknown as Record<string, unknown>)['internalCredential']).toBeUndefined();

    mkdirSync(join(mainHome, 'server', 'instances'), { recursive: true });
    writeFileSync(join(mainHome, 'server.local-owner'), 'tok-main-hot');
    writeFileSync(
      join(mainHome, 'server', 'instances', 'm.json'),
      JSON.stringify({ server_id: 'srv-main', pid: 6301, port: 56301, started_at: 1000 }),
    );
    mainHot = true;

    const hotFleet = await supervisor.readMainRemoteConnections(mainHome);
    expect(hotFleet).toHaveLength(1);
    expect(hotFleet[0]).toMatchObject({
      id: connId,
      label: 'Mac Studio',
      state: 'online',
      activeLeases: 3,
    });
    expect((hotFleet[0] as unknown as Record<string, unknown>)['secretToken']).toBeUndefined();
  });

  it('logs daemon exit code, unsigned 32-bit NTSTATUS hex, signal, and intentionality to desktop-backend.log', async () => {
    const home = makeTempHome();
    const child = new FakeDaemonChild(53448);
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: (pid) => pid === 53448,
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        autoRecoverManagedExit: false,
        spawnFn: () => {
          mkdirSync(join(home, 'server', 'instances'), { recursive: true });
          writeFileSync(join(home, 'server.local-owner'), 'tok-crash');
          writeFileSync(
            join(home, 'server', 'instances', 'srv-crash.json'),
            JSON.stringify({ server_id: 'srv-crash', pid: 53448, port: 44123, started_at: 1000 }),
          );
          return child;
        },
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (url.port === '44123' && url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-crash', home_id: 'main', desktop_managed: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
        pollIntervalMs: 10,
      },
    );

    await supervisor.discoverConnection();
    child.emit('exit', -2147483645, null);

    const logContent = readFileSync(join(home, 'logs', 'desktop-backend.log'), 'utf8').trim();
    const record = JSON.parse(logContent) as Record<string, unknown>;
    expect(record).toMatchObject({
      source: 'desktop-supervisor',
      event: 'daemon_exit',
      serverId: 'srv-crash',
      pid: 53448,
      code: -2147483645,
      codeHex: '0x80000003',
      signal: null,
      intentional: false,
      osFreeMemBytes: expect.any(Number),
      osTotalMemBytes: expect.any(Number),
    });
  });

  it('captures Windows daemon_exit_context asynchronously on NTSTATUS crashes and skips normal or intentional exits', async () => {
    const home = makeTempHome();
    const child = new FakeDaemonChild(39276);
    let captureCalls = 0;
    let resolveCapture!: (value: Record<string, unknown> | null) => void;
    const capturePromise = new Promise<Record<string, unknown> | null>((resolve) => {
      resolveCapture = resolve;
    });
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: 'C:/Programs/Kiki/resources/runtime/node/node.exe',
        serverEntry: 'C:/Programs/Kiki/resources/app.asar.unpacked/dist/server/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: (pid) => pid === 39276,
        platform: 'win32',
        freeMemoryBytes: () => 1_500_000_000,
        totalMemoryBytes: () => 34_359_738_368,
        captureCrashContext: async () => {
          captureCalls += 1;
          return capturePromise;
        },
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        autoRecoverManagedExit: false,
        spawnFn: () => {
          mkdirSync(join(home, 'server', 'instances'), { recursive: true });
          writeFileSync(join(home, 'server.local-owner'), 'tok-commit');
          writeFileSync(
            join(home, 'server', 'instances', 'srv-commit.json'),
            JSON.stringify({ server_id: 'srv-commit', pid: 39276, port: 44124, started_at: 1000 }),
          );
          return child;
        },
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (url.port === '44124' && url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-commit', home_id: 'main', desktop_managed: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
        pollIntervalMs: 10,
      },
    );

    await supervisor.discoverConnection();
    child.emit('exit', -1073740791, null);

    const immediateLines = readFileSync(join(home, 'logs', 'desktop-backend.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(immediateLines).toHaveLength(1);
    expect(immediateLines[0]).toMatchObject({
      event: 'daemon_exit',
      code: -1073740791,
      codeHex: '0xc0000409',
      intentional: false,
      osFreeMemBytes: 1_500_000_000,
      osTotalMemBytes: 34_359_738_368,
    });

    resolveCapture({
      TotalVirtualMemorySize: 67_108_864,
      FreeVirtualMemory: 128_000,
      FreePhysicalMemory: 1_464_843,
      topCommitProcesses: [
        { pid: 74948, name: 'vmmemWSL', commitBytes: 34_000_000_000, workingSetBytes: 24_000_000_000 },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const finalLines = readFileSync(join(home, 'logs', 'desktop-backend.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(captureCalls).toBe(1);
    expect(finalLines).toHaveLength(2);
    expect(finalLines[1]).toMatchObject({
      source: 'desktop-supervisor',
      event: 'daemon_exit_context',
      serverId: 'srv-commit',
      pid: 39276,
      codeHex: '0xc0000409',
      TotalVirtualMemorySize: 67_108_864,
      FreeVirtualMemory: 128_000,
      FreePhysicalMemory: 1_464_843,
      topCommitProcesses: [
        expect.objectContaining({ pid: 74948, name: 'vmmemWSL', commitBytes: 34_000_000_000 }),
      ],
    });

    const nonCrashHome = makeTempHome();
    const normalChild = new FakeDaemonChild(40111);
    let nonCrashCaptureCalls = 0;
    const normalSupervisor = new DaemonSupervisor(
      {
        nodeBinary: 'C:/Programs/Kiki/resources/runtime/node/node.exe',
        serverEntry: 'C:/Programs/Kiki/resources/app.asar.unpacked/dist/server/server-entry.mjs',
        homeDir: nonCrashHome,
      },
      {
        isPidAlive: (pid) => pid === 40111,
        platform: 'win32',
        captureCrashContext: async () => {
          nonCrashCaptureCalls += 1;
          throw new Error('should not be called');
        },
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        autoRecoverManagedExit: false,
        spawnFn: () => {
          mkdirSync(join(nonCrashHome, 'server', 'instances'), { recursive: true });
          writeFileSync(join(nonCrashHome, 'server.local-owner'), 'tok-normal');
          writeFileSync(
            join(nonCrashHome, 'server', 'instances', 'srv-normal.json'),
            JSON.stringify({ server_id: 'srv-normal', pid: 40111, port: 44125, started_at: 1000 }),
          );
          return normalChild;
        },
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (url.port === '44125' && url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-normal', home_id: 'main', desktop_managed: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
        pollIntervalMs: 10,
      },
    );
    await normalSupervisor.discoverConnection();
    normalChild.emit('exit', 1, null);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(nonCrashCaptureCalls).toBe(0);
    const normalRecord = JSON.parse(readFileSync(join(nonCrashHome, 'logs', 'desktop-backend.log'), 'utf8').trim()) as Record<string, unknown>;
    expect(normalRecord['osFreeMemBytes']).toBeUndefined();
    expect(normalRecord['osTotalMemBytes']).toBeUndefined();
  });

  it('records daemon_exit and daemon_exit_context when a spawned daemon crashes with an NTSTATUS code before becoming ready', async () => {
    const home = makeTempHome();
    const child = new FakeDaemonChild(41234);
    let captureCalls = 0;
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: 'C:/Programs/Kiki/resources/runtime/node/node.exe',
        serverEntry: 'C:/Programs/Kiki/resources/app.asar.unpacked/dist/server/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: () => false,
        platform: 'win32',
        freeMemoryBytes: () => 2_000_000_000,
        totalMemoryBytes: () => 34_359_738_368,
        captureCrashContext: async () => {
          captureCalls += 1;
          return {
            TotalVirtualMemorySize: 67_108_864,
            FreeVirtualMemory: 64_000,
            FreePhysicalMemory: 1_953_125,
            topCommitProcesses: [
              { pid: 1001, name: 'vmmemWSL', commitBytes: 30_000_000_000, workingSetBytes: 20_000_000_000 },
            ],
          };
        },
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        autoRecoverManagedExit: false,
        spawnFn: () => {
          setTimeout(() => child.emit('exit', -1073740791, null), 10);
          return child;
        },
        pollIntervalMs: 5,
      },
    );

    await expect(supervisor.discoverConnection()).rejects.toThrow(/exited during startup/i);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const lines = readFileSync(join(home, 'logs', 'desktop-backend.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(captureCalls).toBe(1);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      event: 'daemon_exit',
      serverId: null,
      pid: 41234,
      code: -1073740791,
      codeHex: '0xc0000409',
      intentional: false,
      osFreeMemBytes: 2_000_000_000,
      osTotalMemBytes: 34_359_738_368,
    });
    expect(lines[1]).toMatchObject({
      event: 'daemon_exit_context',
      serverId: null,
      pid: 41234,
      codeHex: '0xc0000409',
      TotalVirtualMemorySize: 67_108_864,
      FreeVirtualMemory: 64_000,
      FreePhysicalMemory: 1_953_125,
    });
  });

  it.skipIf(process.platform !== 'win32')(
    'executes defaultCaptureWindowsCrashContext on Windows and returns commit telemetry plus top processes',
    async () => {
      const snapshot = await defaultCaptureWindowsCrashContext(4_000);
      expect(snapshot).not.toBeNull();
      expect(typeof snapshot?.TotalVirtualMemorySize).toBe('number');
      expect(typeof snapshot?.FreeVirtualMemory).toBe('number');
      expect(typeof snapshot?.FreePhysicalMemory).toBe('number');
      expect(snapshot?.topCommitProcesses.length).toBeGreaterThan(0);
      expect(snapshot?.topCommitProcesses.length).toBeLessThanOrEqual(5);
      expect(snapshot?.topCommitProcesses[0]).toMatchObject({
        pid: expect.any(Number),
        name: expect.any(String),
        commitBytes: expect.any(Number),
        workingSetBytes: expect.any(Number),
      });
    },
    10_000,
  );

  it('reclaims ensure.lock immediately when PID reuse changes processStartId and respects hard staleness ceiling', async () => {
    const home = makeTempHome();
    mkdirSync(join(home, 'server'), { recursive: true });
    writeFileSync(
      join(home, 'server', 'ensure.lock'),
      JSON.stringify({
        pid: 42424,
        startedAtMs: 1_000,
        nonce: 'old-owner-nonce',
        processStartId: 'win32:111111111111',
      }),
    );

    let spawned = 0;
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: home,
      },
      {
        isPidAlive: (pid) => pid === 42424 || pid === 55555,
        readProcessStartId: async (pid) => (pid === 42424 ? 'win32:222222222222' : 'win32:333333333333'),
        now: () => 5_000,
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        autoRecoverManagedExit: false,
        spawnFn: () => {
          spawned += 1;
          mkdirSync(join(home, 'server', 'instances'), { recursive: true });
          writeFileSync(join(home, 'server.local-owner'), 'tok-reclaimed');
          writeFileSync(
            join(home, 'server', 'instances', 'srv-reclaimed.json'),
            JSON.stringify({ server_id: 'srv-reclaimed', pid: 55555, port: 44199, started_at: 5000 }),
          );
          return new FakeDaemonChild(55555);
        },
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (url.port === '44199' && url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-reclaimed', home_id: 'main', desktop_managed: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
        pollIntervalMs: 10,
      },
    );

    const conn = await supervisor.discoverConnection();
    expect(spawned).toBe(1);
    expect(conn.config.url).toBe('http://127.0.0.1:44199');
  });

  it('does not suppress automatic recovery when hot-switch.json has a dead conductor PID or stale timestamp', async () => {
    const runtimeRoot = makeTempHome();
    const activeDir = join(runtimeRoot, 'active');
    const home = makeTempHome();
    mkdirSync(activeDir, { recursive: true });

    let nowMs = 1_000_000;
    let spawnCount = 0;
    let alivePid = 0;
    let serverReachable = true;
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: join(activeDir, 'resources', 'runtime', 'node', 'node.exe'),
        shellBinary: join(activeDir, 'kiki-desktop.exe'),
        serverEntry: join(activeDir, 'server-entry.mjs'),
        homeDir: home,
      },
      {
        isPidAlive: (pid) => pid === alivePid,
        now: () => nowMs,
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        autoRecoverManagedExit: true,
        spawnFn: () => {
          spawnCount += 1;
          const pid = 77000 + spawnCount;
          alivePid = pid;
          const port = 44200 + spawnCount;
          mkdirSync(join(home, 'server', 'instances'), { recursive: true });
          writeFileSync(join(home, 'server.local-owner'), `tok-hs-${spawnCount}`);
          writeFileSync(
            join(home, 'server', 'instances', `srv-hs-${spawnCount}.json`),
            JSON.stringify({ server_id: `srv-hs-${spawnCount}`, pid, port, started_at: nowMs }),
          );
          serverReachable = true;
          return new FakeDaemonChild(pid);
        },
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (url.pathname === '/api/meta' && serverReachable) {
            return jsonResponse({
              code: 0,
              data: { server_id: `srv-hs-${spawnCount}`, home_id: 'main', desktop_managed: true },
            });
          }
          throw new Error('unreachable');
        },
        pollIntervalMs: 10,
      },
    );

    await supervisor.discoverConnection();
    expect(spawnCount).toBe(1);

    writeFileSync(
      join(runtimeRoot, 'hot-switch.json'),
      JSON.stringify({
        schemaVersion: 1,
        phase: 'stopping',
        pid: 999_999,
        updatedAtUtc: new Date(nowMs).toISOString(),
      }),
    );
    alivePid = 0;
    serverReachable = false;
    await supervisor.checkHealthAndRecoverIfNeeded();
    expect(spawnCount).toBe(2);

    writeFileSync(
      join(runtimeRoot, 'hot-switch.json'),
      JSON.stringify({
        schemaVersion: 1,
        phase: 'stopping',
        updatedAtUtc: new Date(nowMs - 10 * 60_000).toISOString(),
      }),
    );
    alivePid = 0;
    serverReachable = false;
    await supervisor.checkHealthAndRecoverIfNeeded();
    expect(spawnCount).toBe(3);
  });

  it('detects hot-switch.json from nested bundled nodeBinary even when shellBinary is omitted', async () => {
    const runtimeRoot = makeTempHome();
    const activeDir = join(runtimeRoot, 'active');
    const homeDir = makeTempHome();
    mkdirSync(join(activeDir, 'resources', 'runtime', 'node'), { recursive: true });
    mkdirSync(join(homeDir, 'server', 'instances'), { recursive: true });
    writeFileSync(join(homeDir, 'server.local-owner'), 'tok-hs-nested');
    writeFileSync(
      join(homeDir, 'server', 'instances', 'hs.json'),
      JSON.stringify({ server_id: 'srv-hs-nested', pid: 7702, port: 57702, started_at: 1000 }),
    );

    let serverReachable = true;
    let spawnCount = 0;
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: join(activeDir, 'resources', 'runtime', 'node', 'node.exe'),
        serverEntry: join(activeDir, 'resources', 'app.asar.unpacked', 'dist', 'server', 'server-entry.mjs'),
        homeDir,
      },
      {
        isPidAlive: () => serverReachable,
        spawnFn: () => {
          spawnCount += 1;
          return new FakeDaemonChild(9998);
        },
        fetchFn: async (input) => {
          const url = new URL(requestUrlString(input));
          if (!serverReachable) throw new Error('ECONNREFUSED');
          if (url.pathname === '/api/meta') {
            return jsonResponse({ code: 0, data: { server_id: 'srv-hs-nested', home_id: 'main', desktop_managed: true } });
          }
          return jsonResponse({ code: 1 }, 404);
        },
      },
    );

    await supervisor.discoverConnection();
    writeFileSync(join(runtimeRoot, 'hot-switch.json'), JSON.stringify({ schemaVersion: 1, phase: 'stopping' }));
    serverReachable = false;
    await supervisor.checkHealthAndRecoverIfNeeded();
    expect(spawnCount).toBe(0);
  });

  it('drains all install-root bundled node.exe server & helper holders on update shutdown without touching system node', async () => {
    const mainHome = makeTempHome();
    const siblingHome = makeTempHome();
    const nodeExe = 'C:/Users/demo/AppData/Local/Programs/Kiki/resources/runtime/node/node.exe';
    mkdirSync(join(siblingHome, 'server', 'instances'), { recursive: true });
    writeFileSync(join(siblingHome, 'server.local-owner'), 'tok-sib-update');
    writeFileSync(
      join(siblingHome, 'server', 'instances', 'sib.json'),
      JSON.stringify({ server_id: 'srv-sib', pid: 88101, port: 58801, started_at: 2000 }),
    );

    const alive = new Set<number>([88101, 88102]);
    const lifecycleStops: string[] = [];
    const killedPids: number[] = [];

    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: nodeExe,
        serverEntry: 'C:/Users/demo/AppData/Local/Programs/Kiki/resources/app.asar.unpacked/dist/server/server-entry.mjs',
        homeDir: mainHome,
      },
      {
        isPidAlive: (pid) => alive.has(pid),
        forceKillPidTree: async (pid) => {
          killedPids.push(pid);
          alive.delete(pid);
        },
        listInstallRootNodeProcesses: async () =>
          [
            {
              pid: 88101,
              executablePath: nodeExe,
              commandLine: `"${nodeExe}" --use-system-ca server-entry.mjs serve --port 0`,
            },
            {
              pid: 88102,
              executablePath: nodeExe,
              commandLine: `"${nodeExe}" sqlite-indexer.mjs`,
            },
          ].filter((row) => alive.has(row.pid)),
        fetchFn: async (input, init) => {
          const url = new URL(requestUrlString(input));
          const auth = new Headers(init?.headers).get('Authorization');
          if (url.port === '58801' && auth === 'Bearer tok-sib-update') {
            if (url.pathname === '/api/meta') {
              return jsonResponse({ code: 0, data: { server_id: 'srv-sib', home_id: 'h-sib', desktop_managed: false } });
            }
            if (url.pathname === '/api/desktop-lifecycle' && init?.method === 'GET') {
              return jsonResponse({
                code: 0,
                data: { server_id: 'srv-sib', home_id: 'h-sib', managed: false, draining: false, work_pending: [] },
              });
            }
            if (url.pathname === '/api/desktop-lifecycle' && init?.method === 'POST') {
              lifecycleStops.push(typeof init.body === 'string' ? init.body : '');
              alive.delete(88101);
              return jsonResponse({ code: 0, data: { ok: true } });
            }
          }
          throw new Error('unreachable');
        },
        pollIntervalMs: 5,
        shutdownGraceMs: 50,
      },
    );

    const res = await supervisor.shutdownAllManagedDaemons({
      action: 'update',
      interruptWork: true,
      drainInstallRoot: true,
      knownSpaceHomes: [mainHome, siblingHome],
    });
    expect(res.stopped).toBe(true);
    expect(lifecycleStops).toHaveLength(1);
    expect(lifecycleStops[0]).toContain('"action":"update"');
    expect(killedPids).toEqual([88102]);
    expect(alive.size).toBe(0);
  });

  it('restarts an older-build managed sibling daemon across a desktop buildId upgrade without stalling on drain', async () => {
    const mainHome = makeTempHome();
    const siblingHome = makeTempHome();
    mkdirSync(join(siblingHome, 'server', 'instances'), { recursive: true });
    writeFileSync(join(siblingHome, 'server.local-owner'), 'tok-sib-upgrade');
    writeFileSync(
      join(siblingHome, 'server', 'instances', 'old.json'),
      JSON.stringify({ server_id: 'srv-old', pid: 71001, port: 57101, started_at: 1000 }),
    );

    const alive = new Set<number>([71001]);
    let spawnedNew = false;
    let stoppedOld = false;
    const supervisor = new DaemonSupervisor(
      {
        nodeBinary: '/opt/kiki/resources/runtime/node/bin/node',
        serverEntry: '/opt/kiki/server-entry.mjs',
        homeDir: mainHome,
        buildId: 'new-build-sha',
      },
      {
        pollIntervalMs: 5,
        startupTimeoutMs: 5_000,
        shutdownGraceMs: 100,
        isPidAlive: (pid) => alive.has(pid),
        openLogFd: (h) => ({ path: join(h, 'logs', 'desktop-backend.log'), fd: -1 }),
        closeFd: () => undefined,
        spawnFn: () => {
          spawnedNew = true;
          alive.add(71002);
          writeFileSync(
            join(siblingHome, 'server', 'instances', 'new.json'),
            JSON.stringify({ server_id: 'srv-new', pid: 71002, port: 57102, started_at: 2000 }),
          );
          return new FakeDaemonChild(71002);
        },
        fetchFn: async (input, init) => {
          const url = new URL(requestUrlString(input));
          if (url.port === '57101' && alive.has(71001)) {
            if (url.pathname === '/api/meta') {
              return jsonResponse({
                code: 0,
                data: {
                  server_id: 'srv-old',
                  home_id: 'h-work',
                  desktop_managed: true,
                  build_id: 'old-build-sha',
                },
              });
            }
            if (url.pathname === '/api/desktop-lifecycle' && init?.method === 'GET') {
              return jsonResponse({
                code: 0,
                data: {
                  server_id: 'srv-old',
                  home_id: 'h-work',
                  managed: true,
                  draining: false,
                  work_pending: [],
                },
              });
            }
            if (url.pathname === '/api/desktop-lifecycle' && init?.method === 'POST') {
              stoppedOld = true;
              alive.delete(71001);
              return jsonResponse({ code: 0, data: { ok: true } });
            }
          }
          if (url.port === '57102' && alive.has(71002) && url.pathname === '/api/meta') {
            return jsonResponse({
              code: 0,
              data: {
                server_id: 'srv-new',
                home_id: 'h-work',
                desktop_managed: true,
                build_id: 'new-build-sha',
              },
            });
          }
          throw new Error(`unexpected fetch ${url.href}`);
        },
      },
    );

    const conn = await supervisor.restartSpace(siblingHome);
    expect(stoppedOld).toBe(true);
    expect(spawnedNew).toBe(true);
    expect(conn.config.url).toBe('http://127.0.0.1:57102');
    expect(alive.has(71001)).toBe(false);
    expect(alive.has(71002)).toBe(true);
  });

  it('quarantines corrupt desktop.json in PrefsAndUpdateService before falling back to defaults', async () => {
    const home = makeTempHome();
    writeFileSync(join(home, 'desktop.json'), '{truncated-prefs');
    const prefs = new PrefsAndUpdateService({
      mainHome: home,
      getActiveHome: () => home,
      resolveLaunchExecutable: () => '/opt/kiki/kiki-desktop',
      now: () => 123456789,
    });
    expect(await prefs.readWindowTheme()).toBe('system');
    const files = readdirSync(home);
    expect(files.some((name) => name.startsWith('desktop.json.corrupt-'))).toBe(true);
  });
});
