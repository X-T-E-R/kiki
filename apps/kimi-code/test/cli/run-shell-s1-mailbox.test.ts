import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createInstanceRegistry } from '@kiki/kap-server';
import { CONNECTION_PROTOCOL } from '@kiki/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runShell } from '#/cli/run-shell';

const ttyDescriptors = [process.stdin, process.stdout].map((stream) => ({
  stream,
  descriptor: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
}));
const uncaughtExceptionListeners = new Set(process.listeners('uncaughtException'));
const unhandledRejectionListeners = new Set(process.listeners('unhandledRejection'));
const sigtermListeners = new Set(process.listeners('SIGTERM'));
const sighupListeners = new Set(process.listeners('SIGHUP'));
const stdoutErrorListeners = new Set(process.stdout.listeners('error') as Array<(error: Error) => void>);
const stderrErrorListeners = new Set(process.stderr.listeners('error') as Array<(error: Error) => void>);

const mocks = vi.hoisted(() => ({
  trust: vi.fn<() => Promise<boolean>>(),
  assertMailboxStartupReady: vi.fn(),
  ensureServer: vi.fn(),
  daemonConstructor: vi.fn(),
  tuiStart: vi.fn(async () => {}),
  tuiClose: vi.fn(async () => {}),
  tuiStop: vi.fn(async () => {}),
}));

vi.mock('@kiki/node-sdk/client-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kiki/node-sdk/client-helpers')>();
  return {
    ...actual,
    assertMailboxStartupReady: vi.fn((homeDir: string) => {
      mocks.assertMailboxStartupReady(homeDir);
      return actual.assertMailboxStartupReady(homeDir);
    }),
  };
});

vi.mock('#/kiki/serve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#/kiki/serve')>();
  return {
    ...actual,
    ensureServer: vi.fn((...args: Parameters<typeof actual.ensureServer>) => {
      mocks.ensureServer(...args);
      return actual.ensureServer(...args);
    }),
  };
});

vi.mock('../../src/tui/config', () => ({
  TuiConfigParseError: class TuiConfigParseError extends Error {},
  getTuiConfigPath: vi.fn(() => 'C:\\home\\tui.toml'),
  loadTuiConfig: vi.fn(async () => ({
    theme: 'dark',
    editorCommand: null,
    disablePasteBurst: false,
    renderLatex: true,
    cacheExpiryHint: true,
    notifications: { enabled: true, condition: 'unfocused' },
  })),
}));

vi.mock('../../src/tui/theme', () => ({
  currentTheme: { setPalette: vi.fn() },
  getColorPalette: vi.fn(async () => ({})),
}));

vi.mock('../../src/tui/daemon/workspace-trust', () => ({
  runWorkspaceTrustGate: () => mocks.trust(),
}));

vi.mock('../../src/tui/daemon/daemon-tui', () => ({
  DaemonTUI: class {
    readonly state = {
      screenController: { isStarted: () => false, getMode: () => 'main' as const },
    };
    constructor(...args: unknown[]) {
      mocks.daemonConstructor(...args);
    }
    start = mocks.tuiStart;
    close = mocks.tuiClose;
    stop = mocks.tuiStop;
  },
}));

vi.mock('../../src/utils/startup-trace', () => ({ startupTrace: vi.fn() }));
vi.mock('../../src/utils/terminal-restore', () => ({ restoreTerminalModes: vi.fn() }));
vi.mock('../../src/utils/process/resolve-command', () => ({ resolveCommandPath: vi.fn(() => undefined) }));

const baseOptions = {
  session: undefined,
  continue: false,
  yolo: false,
  auto: false,
  plan: false,
  model: undefined,
  thinking: undefined,
  outputFormat: undefined,
  prompt: undefined,
  skillsDirs: [],
  agent: undefined,
  agentFiles: [],
  addDirs: [],
};

async function startStubDaemon(homeDir: string, announcedHomeId: string) {
  const token = 'owner-secret-token';
  const hostId = '22222222-2222-4222-8222-222222222222';
  await writeFile(join(homeDir, 'server.local-owner'), token, 'utf8');
  const requests: string[] = [];
  let registeredServerId = '';
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401);
      res.end();
      return;
    }
    requests.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/api/meta') {
      res.end(JSON.stringify({
        code: 0,
        msg: 'success',
        data: { server_id: registeredServerId, server_home_id: announcedHomeId, server_version: '0.7.6' },
      }));
      return;
    }
    if (req.url === '/api/remote-connections/handshake') {
      res.end(JSON.stringify({
        code: 0,
        msg: 'success',
        data: {
          serverId: registeredServerId,
          identity: { homeId: announcedHomeId, hostId, protocol: CONNECTION_PROTOCOL },
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  const registry = createInstanceRegistry({ instancesDir: join(homeDir, 'server', 'instances') });
  const registration = await registry.register({
    pid: process.pid,
    host: '127.0.0.1',
    port,
    startedAt: Date.now(),
  });
  registeredServerId = registration.serverId;
  return {
    requests,
    close: async () => {
      await registration.release();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}

describe('runShell post-trust daemon discovery & mailbox startup readiness (S1)', () => {
  let homeDir = '';

  beforeEach(async () => {
    for (const stream of [process.stdin, process.stdout]) {
      Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
    }
    vi.clearAllMocks();
    homeDir = await mkdtemp(join(tmpdir(), 'kiki-s1-mailbox-'));
    vi.stubEnv('KIKI_HOME', homeDir);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    for (const [index, stream] of [process.stdin, process.stdout].entries()) {
      const descriptor = ttyDescriptors[index];
      if (descriptor === undefined) Reflect.deleteProperty(stream, 'isTTY');
      else Object.defineProperty(stream, 'isTTY', descriptor);
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const listener of process.listeners('uncaughtException')) {
      if (!uncaughtExceptionListeners.has(listener)) process.off('uncaughtException', listener);
    }
    for (const listener of process.listeners('unhandledRejection')) {
      if (!unhandledRejectionListeners.has(listener)) process.off('unhandledRejection', listener);
    }
    for (const listener of process.listeners('SIGTERM')) {
      if (!sigtermListeners.has(listener)) process.off('SIGTERM', listener);
    }
    for (const listener of process.listeners('SIGHUP')) {
      if (!sighupListeners.has(listener)) process.off('SIGHUP', listener);
    }
    for (const listener of process.stdout.listeners('error') as Array<(error: Error) => void>) {
      if (!stdoutErrorListeners.has(listener)) process.stdout.off('error', listener);
    }
    for (const listener of process.stderr.listeners('error') as Array<(error: Error) => void>) {
      if (!stderrErrorListeners.has(listener)) process.stderr.off('error', listener);
    }
    await rm(homeDir, { recursive: true, force: true });
  });

  it('(a) performs 0 daemon discovery requests and 0 local mailbox checks when workspace trust is declined', async () => {
    const homeId = '11111111-1111-4111-8111-111111111111';
    await mkdir(join(homeDir, 'store/thread-mailbox-v1'), { recursive: true });
    await mkdir(join(homeDir, 'server'), { recursive: true });
    await writeFile(join(homeDir, 'server', 'home-id'), `${homeId}\n`, 'utf8');
    const daemon = await startStubDaemon(homeDir, homeId);
    mocks.trust.mockResolvedValue(false);
    try {
      await runShell(baseOptions, '0.7.6');
      expect(daemon.requests).toEqual([]);
      expect(mocks.assertMailboxStartupReady).not.toHaveBeenCalled();
      expect(mocks.ensureServer).not.toHaveBeenCalled();
      expect(mocks.daemonConstructor).not.toHaveBeenCalled();
    } finally {
      await daemon.close();
    }
  });

  it('(b) runs exactly 1 discovery pass and 0 local mailbox quick_check when warm-attaching to a live same-home same-owner daemon', async () => {
    const homeId = '11111111-1111-4111-8111-111111111111';
    await mkdir(join(homeDir, 'store/thread-mailbox-v1'), { recursive: true });
    await mkdir(join(homeDir, 'server'), { recursive: true });
    await writeFile(join(homeDir, 'server', 'home-id'), `${homeId}\n`, 'utf8');
    const daemon = await startStubDaemon(homeDir, homeId);
    mocks.trust.mockResolvedValue(true);
    try {
      await runShell(baseOptions, '0.7.6');
      expect(daemon.requests).toEqual(['/api/meta', '/api/remote-connections/handshake']);
      expect(mocks.assertMailboxStartupReady).not.toHaveBeenCalled();
      expect(mocks.ensureServer).not.toHaveBeenCalled();
      expect(mocks.daemonConstructor).toHaveBeenCalledOnce();
    } finally {
      await daemon.close();
    }
  });

  it('(c) does not exempt local mailbox check when loopback handshake homeId mismatches disk server/home-id', async () => {
    const diskHomeId = '11111111-1111-4111-8111-111111111111';
    const spoofedHomeId = '99999999-9999-4999-8999-999999999999';
    await mkdir(join(homeDir, 'store/thread-mailbox-v1'), { recursive: true });
    await mkdir(join(homeDir, 'server'), { recursive: true });
    await writeFile(join(homeDir, 'server', 'home-id'), `${diskHomeId}\n`, 'utf8');
    const daemon = await startStubDaemon(homeDir, spoofedHomeId);
    mocks.trust.mockResolvedValue(true);
    try {
      await expect(runShell(baseOptions, '0.7.6')).rejects.toMatchObject({ code: 'mailbox.migration_required' });
      expect(daemon.requests).toEqual(['/api/meta', '/api/remote-connections/handshake']);
      expect(mocks.assertMailboxStartupReady).toHaveBeenCalledOnce();
      expect(mocks.daemonConstructor).not.toHaveBeenCalled();
    } finally {
      await daemon.close();
    }
  });

  it('(d) rejects cold start on a corrupted/gated mailbox before ensureServer spawns a daemon', async () => {
    await mkdir(join(homeDir, 'store/thread-mailbox-sqlite-v1'), { recursive: true });
    await writeFile(join(homeDir, 'store/thread-mailbox-sqlite-v1/authority.json'), '{not-valid-json', 'utf8');
    mocks.trust.mockResolvedValue(true);

    await expect(runShell(baseOptions, '0.7.6')).rejects.toMatchObject({ code: 'mailbox.migration_required' });
    expect(mocks.assertMailboxStartupReady).toHaveBeenCalledOnce();
    expect(mocks.ensureServer).not.toHaveBeenCalled();
    expect(mocks.daemonConstructor).not.toHaveBeenCalled();
  });
});
