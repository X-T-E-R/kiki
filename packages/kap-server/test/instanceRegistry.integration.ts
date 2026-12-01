import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ISessionActivityView, ISessionInteractionService, ISessionManager, IWorkAdmissionService } from '@kiki/agent-core-v2';
import { RuntimeStore } from '../src/runtime/runtimeStore';
import { createServerLogger } from '../src/services/pinoLoggerService';

import {
  createInstanceRegistry,
  getLiveServerInstance,
  HEARTBEAT_STALE_MS,
  listLiveServerInstances,
  loadOrCreateServerHomeId,
  type ServerInstanceInfo,
} from '../src/instanceRegistry';
import { loadPeerTlsIdentity } from '../src/services/connections/tlsIdentity';
import { UsageExportStore } from '../src/usage/export/store';
import { type RunningServer, idleExitBlocked, startServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authHeaders } from './helpers/auth';

let tmpDir: string;
let instancesDir: string;

const DEAD_PID = 0x7fffffff;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'kimi-instance-registry-test-'));
  instancesDir = join(tmpDir, 'instances');
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

interface DiskInstance {
  server_id: string;
  pid: number;
  host: string;
  port: number;
  started_at: number;
  heartbeat_at: number;
  workspaces?: string[];
  host_version?: string;
  build_id?: string;
  build_channel?: string;
}

function writeInstance(serverId: string, fields: Partial<DiskInstance> & { pid: number }): void {
  mkdirSync(instancesDir, { recursive: true });
  const disk: DiskInstance = {
    server_id: serverId,
    pid: fields.pid,
    host: fields.host ?? '127.0.0.1',
    port: fields.port ?? 58627,
    started_at: fields.started_at ?? 1000,
    heartbeat_at: fields.heartbeat_at ?? Date.now(),
    ...(fields.workspaces !== undefined ? { workspaces: fields.workspaces } : {}),
    ...(fields.host_version !== undefined ? { host_version: fields.host_version } : {}),
    ...(fields.build_id !== undefined ? { build_id: fields.build_id } : {}),
    ...(fields.build_channel !== undefined ? { build_channel: fields.build_channel } : {}),
  };
  writeFileSync(join(instancesDir, `${serverId}.json`), JSON.stringify(disk));
}

function readInstance(serverId: string): DiskInstance {
  return JSON.parse(readFileSync(join(instancesDir, `${serverId}.json`), 'utf8')) as DiskInstance;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

const baseInfo = {
  pid: process.pid,
  host: '127.0.0.1',
  port: 58627,
  startedAt: 1000,
};

describe('createInstanceRegistry — register / release', () => {
  it('writes a <serverId>.json file and release removes it', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 2000 });
    const reg = await registry.register(baseInfo);

    expect(typeof reg.serverId).toBe('string');
    expect(reg.serverId.length).toBeGreaterThan(0);
    const filePath = join(instancesDir, `${reg.serverId}.json`);
    expect(existsSync(filePath)).toBe(true);
    expect(readInstance(reg.serverId)).toEqual({
      server_id: reg.serverId,
      pid: process.pid,
      host: '127.0.0.1',
      port: 58627,
      started_at: 1000,
      heartbeat_at: 2000,
      workspaces: [],
    });

    await reg.release();
    expect(existsSync(filePath)).toBe(false);
  });

  it('records the server version and build identity when provided', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1 });
    const reg = await registry.register({
      ...baseInfo,
      serverVersion: '1.2.3',
      buildId: 'build-42',
      buildChannel: 'beta',
    });
    expect(readInstance(reg.serverId)).toMatchObject({
      host_version: '1.2.3',
      build_id: 'build-42',
      build_channel: 'beta',
    });
    expect((await registry.listLive())[0]).toMatchObject({
      serverVersion: '1.2.3',
      buildId: 'build-42',
      buildChannel: 'beta',
    });
    await reg.release();
  });

  it('assigns distinct serverIds to concurrent registrations', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1 });
    const a = await registry.register(baseInfo);
    const b = await registry.register(baseInfo);
    expect(a.serverId).not.toBe(b.serverId);
    await a.release();
    await b.release();
  });

  it('release is idempotent', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1 });
    const reg = await registry.register(baseInfo);
    await reg.release();
    await expect(reg.release()).resolves.toBeUndefined();
  });

  it('update is a no-op after release', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1 });
    const reg = await registry.register(baseInfo);
    const filePath = join(instancesDir, `${reg.serverId}.json`);
    await reg.release();
    await expect(reg.update({ port: 9999 })).resolves.toBeUndefined();
    expect(existsSync(filePath)).toBe(false);
  });
});

describe('createInstanceRegistry — stale sweep on register', () => {
  it('removes dead-pid entries and keeps live ones when registering', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1 });
    writeInstance('stale', { pid: DEAD_PID });
    writeInstance('live-peer', { pid: process.pid, started_at: 500 });

    const reg = await registry.register(baseInfo);

    expect(existsSync(join(instancesDir, 'stale.json'))).toBe(false);
    expect(existsSync(join(instancesDir, 'live-peer.json'))).toBe(true);
    expect(existsSync(join(instancesDir, `${reg.serverId}.json`))).toBe(true);
    await reg.release();
  });

  it('leaves unparseable entries alone (may be a live peer mid-write)', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1 });
    mkdirSync(instancesDir, { recursive: true });
    writeFileSync(join(instancesDir, 'garbage.json'), '{not valid');
    const reg = await registry.register(baseInfo);
    expect(existsSync(join(instancesDir, 'garbage.json'))).toBe(true);
    await reg.release();
  });

  it('prunes a live-pid entry whose heartbeat_at is older than HEARTBEAT_STALE_MS (PID reuse guard)', async () => {
    const nowMs = 1_000_000;
    const registry = createInstanceRegistry({ instancesDir, now: () => nowMs });
    writeInstance('reused-pid-stale', {
      pid: process.pid,
      started_at: nowMs - HEARTBEAT_STALE_MS - 10_000,
      heartbeat_at: nowMs - HEARTBEAT_STALE_MS - 1,
    });
    writeInstance('fresh-peer', {
      pid: process.pid,
      started_at: nowMs - 5_000,
      heartbeat_at: nowMs - 5_000,
    });

    const reg = await registry.register(baseInfo);
    expect(existsSync(join(instancesDir, 'reused-pid-stale.json'))).toBe(false);
    expect(existsSync(join(instancesDir, 'fresh-peer.json'))).toBe(true);
    await reg.release();
  });
});

describe('createInstanceRegistry — listLive', () => {
  it('returns live instances, drops dead ones, and sorts by startedAt', async () => {
    const registry = createInstanceRegistry({ instancesDir });
    writeInstance('dead', { pid: DEAD_PID, started_at: 1 });
    writeInstance('older', { pid: process.pid, started_at: 100 });
    writeInstance('newer', { pid: process.pid, started_at: 200 });

    const live = await registry.listLive();
    expect(live.map((i) => i.serverId)).toEqual(['older', 'newer']);
    expect(existsSync(join(instancesDir, 'dead.json'))).toBe(false);
  });

  it('drops and deletes live-pid entries with stale heartbeats', async () => {
    const nowMs = 1_000_000;
    const registry = createInstanceRegistry({ instancesDir, now: () => nowMs });
    writeInstance('stale-reused-pid', {
      pid: process.pid,
      started_at: nowMs - HEARTBEAT_STALE_MS - 5_000,
      heartbeat_at: nowMs - HEARTBEAT_STALE_MS - 1,
    });
    writeInstance('active', {
      pid: process.pid,
      started_at: nowMs - 1_000,
      heartbeat_at: nowMs - 1_000,
    });

    const live = await registry.listLive();
    expect(live.map((i) => i.serverId)).toEqual(['active']);
    expect(existsSync(join(instancesDir, 'stale-reused-pid.json'))).toBe(false);
  });

  it('returns an empty array when the directory is missing', async () => {
    const registry = createInstanceRegistry({ instancesDir });
    await expect(registry.listLive()).resolves.toEqual([]);
  });
});

describe('createInstanceRegistry — update', () => {
  it('rewrites the port and refreshes heartbeatAt', async () => {
    let t = 1000;
    const registry = createInstanceRegistry({ instancesDir, now: () => t });
    const reg = await registry.register(baseInfo);
    expect(readInstance(reg.serverId).port).toBe(58627);
    expect(readInstance(reg.serverId).heartbeat_at).toBe(1000);

    t = 2000;
    await reg.update({ port: 58628 });

    const after = readInstance(reg.serverId);
    expect(after.port).toBe(58628);
    expect(after.heartbeat_at).toBe(2000);
    expect(after.pid).toBe(process.pid);
    expect(after.started_at).toBe(1000);
    await reg.release();
  });

  it('updates while an ordinary reader handle remains open and preserves the registration identity', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 2000 });
    const reg = await registry.register(baseInfo);
    const filePath = join(instancesDir, `${reg.serverId}.json`);
    const reader = await open(filePath, 'r');
    try {
      await reg.update({ port: 58628, workspaces: ['example-workspace'] });
      expect(readInstance(reg.serverId)).toMatchObject({
        server_id: reg.serverId,
        pid: process.pid,
        port: 58628,
        workspaces: ['example-workspace'],
      });
    } finally {
      await reader.close();
      await reg.release();
    }
  });

  it('refreshes heartbeat without changing port when patch is empty', async () => {
    let t = 1000;
    const registry = createInstanceRegistry({ instancesDir, now: () => t });
    const reg = await registry.register(baseInfo);
    t = 3000;
    await reg.update({});
    const after = readInstance(reg.serverId);
    expect(after.port).toBe(58627);
    expect(after.heartbeat_at).toBe(3000);
    await reg.release();
  });

  it('records served workspaces without duplicates', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1000 });
    const reg = await registry.register({ ...baseInfo, workspaces: ['C:\\repo-a'] });
    await reg.update({ workspaces: ['C:\\repo-b', 'C:\\repo-a'] });
    expect(readInstance(reg.serverId).workspaces).toEqual(['C:\\repo-a', 'C:\\repo-b']);
    await reg.release();
  });

  it('removes equivalent served roots without dropping a neighboring root or later additions', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1000 });
    const reg = await registry.register({ ...baseInfo, workspaces: ['C:\\repo-a', 'c:/REPO-A/', 'C:\\repo-ab'] });
    await Promise.all([
      reg.update({ removedWorkspaces: ['C:/Repo-A/'] }),
      reg.update({ workspaces: ['C:\\repo-c'] }),
    ]);
    await reg.update({});
    expect(readInstance(reg.serverId).workspaces).toEqual(['C:\\repo-ab', 'C:\\repo-c']);
    await reg.release();
  });

  it('withdraws an unregistered served workspace while retaining another root', async () => {
    const first = join(tmpDir, 'first');
    const second = join(tmpDir, 'second');
    mkdirSync(first);
    mkdirSync(second);
    const server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0,
      homeDir: join(tmpDir, 'home'), instancesDir, logLevel: 'silent' });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const create = async (cwd: string) => {
        const response = await fetch(`${base}/api/sessions`, { method: 'POST',
          headers: authHeaders(server, { 'content-type': 'application/json' }),
          body: JSON.stringify({ metadata: { cwd } }) });
        const body = await response.json() as { code: number; data: { workspace_id: string } };
        expect(body.code).toBe(0);
        return body.data.workspace_id;
      };
      const firstId = await create(first);
      await create(second);
      const registry = createInstanceRegistry({ instancesDir });
      expect((await registry.listLive())[0]?.workspaces).toEqual([first, second]);
      const response = await fetch(`${base}/api/workspaces/${firstId}`, {
        method: 'DELETE', headers: authHeaders(server),
      });
      expect((await response.json() as { code: number }).code).toBe(0);
      expect((await registry.listLive())[0]?.workspaces).toEqual([second]);
      expect(existsSync(first)).toBe(true);
    } finally { await server.close(); }
  });

  it('does not retain a failed workspace update for the next heartbeat', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1000 });
    const reg = await registry.register(baseInfo);
    const backupDir = join(tmpDir, 'instances-backup');
    renameSync(instancesDir, backupDir);
    try {
      await expect(reg.update({ port: 9000, workspaces: ['failed-workspace'] })).rejects.toThrow();
    } finally {
      renameSync(backupDir, instancesDir);
    }
    await reg.update({});
    expect(readInstance(reg.serverId).port).toBe(baseInfo.port);
    expect(readInstance(reg.serverId).workspaces).toEqual([]);
    await reg.release();
  });

  it('preserves both workspaces from concurrent successful updates', async () => {
    const registry = createInstanceRegistry({ instancesDir, now: () => 1000 });
    const reg = await registry.register(baseInfo);
    await Promise.all([
      reg.update({ workspaces: ['first'] }),
      reg.update({ workspaces: ['second'] }),
    ]);
    expect(readInstance(reg.serverId).workspaces).toEqual(['first', 'second']);
    await reg.release();
  });
});

describe('createInstanceRegistry — heartbeat', () => {
  it('periodically rewrites heartbeatAt until released', async () => {
    let tick = 0;
    const registry = createInstanceRegistry({
      instancesDir,
      heartbeatIntervalMs: 1,
      now: () => ++tick,
    });
    const reg = await registry.register(baseInfo);
    const first = readInstance(reg.serverId).heartbeat_at;

    await sleep(90);
    const later = readInstance(reg.serverId).heartbeat_at;
    expect(later).toBeGreaterThan(first);

    await reg.release();
    expect(existsSync(join(instancesDir, `${reg.serverId}.json`))).toBe(false);
    await sleep(30);
    expect(existsSync(join(instancesDir, `${reg.serverId}.json`))).toBe(false);
  });
});

describe('convenience readers', () => {
  it('listLiveServerInstances reads <homeDir>/server/instances', async () => {
    const dir = join(tmpDir, 'server', 'instances');
    const registry = createInstanceRegistry({ instancesDir: dir });
    const reg = await registry.register({ ...baseInfo, startedAt: 100 });

    const live = await listLiveServerInstances(tmpDir);
    expect(live.map((i: ServerInstanceInfo) => i.serverId)).toEqual([reg.serverId]);
    await reg.release();
  });

  it('getLiveServerInstance returns the longest-running live instance', async () => {
    const dir = join(tmpDir, 'server', 'instances');
    const registry = createInstanceRegistry({ instancesDir: dir });
    const older = await registry.register({ ...baseInfo, startedAt: 100 });
    const newer = await registry.register({ ...baseInfo, startedAt: 200 });

    const first = await getLiveServerInstance(tmpDir);
    expect(first?.serverId).toBe(older.serverId);
    await older.release();
    await newer.release();
  });

  it('getLiveServerInstance returns undefined when no live instance exists', async () => {
    await expect(getLiveServerInstance(tmpDir)).resolves.toBeUndefined();
  });
});

describe('startServer — instance registry wiring', () => {
  let home: string | undefined;
  const servers: RunningServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    if (home !== undefined) {
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      home = undefined;
    }
  });

  it('keeps unmanaged peers visible but permits only one managed writer and naturally drains admitted work', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-managed-'));
    const external = await startServer({ hostIdentity: TEST_HOST_IDENTITY, port: 0, homeDir: home, logLevel: 'silent', runtimeManaged: false });
    servers.push(external);
    const logger = createServerLogger({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    const managed = await startServer({ hostIdentity: TEST_HOST_IDENTITY, port: 0, homeDir: home, logger, runtimeManaged: true });
    servers.push(managed);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ server_ids: [external.serverId] }), expect.stringContaining('recent heartbeat'));
    await expect(startServer({ hostIdentity: TEST_HOST_IDENTITY, port: 0, homeDir: home, runtimeManaged: true })).rejects.toThrow('already owned');
    const admission = managed.core.accessor.get(IWorkAdmissionService);
    const accepted = admission.acquire('example-tool-preparation');
    const call = async (body?: object) => {
      const response = await managed.app.inject({ method: body === undefined ? 'GET' : 'POST', url: '/api/runtime-switch',
        headers: { authorization: `Bearer ${managed.localOwnerToken}` }, payload: body });
      return response.json() as { code: number; data: { writer: { phase: string; warnings: unknown[] } } };
    };
    try {
      expect((await call()).data.writer.warnings).toEqual([{ code: 'other_home_instances', serverIds: [external.serverId] }]);
      const request = { operationId: 'example-switch', serverId: managed.serverId, action: 'prepare' };
      expect((await call({ ...request, serverId: 'stale-example' })).code).not.toBe(0);
      expect((await call(request)).data.writer.phase).toBe('draining');
      expect(() => admission.acquire('after-fence')).toThrow();
      expect((await managed.app.inject({ url: '/api/meta', headers: { authorization: `Bearer ${managed.localOwnerToken}` } })).statusCode).toBe(200);
      expect((await call({ ...request, action: 'cancel' })).data.writer.phase).toBe('ready');
      const later = admission.acquire('after-cancel'); later.dispose();
      expect((await call(request)).data.writer.phase).toBe('draining');
      accepted.dispose();
      await managed.closed;
      expect(await managed.exitReceipt).toMatchObject({ callerOutcome: 'resolved', cleanupOutcome: 'closed', resourcesAfter: 0 });
      const store = new RuntimeStore(home);
      try { expect(store.writer()).toMatchObject({ phase: 'exited', operationId: 'example-switch', exitReceipt: { cleanupOutcome: 'closed' } }); }
      finally { store.close(); }
      expect((await external.app.inject({ url: '/api/meta', headers: { authorization: `Bearer ${external.localOwnerToken}` } })).statusCode).toBe(200);
      const externalAdmission = external.core.accessor.get(IWorkAdmissionService);
      const externalFence = await external.app.inject({
        method: 'POST',
        url: '/api/runtime-switch',
        headers: { authorization: `Bearer ${external.localOwnerToken}` },
        payload: { operationId: 'headless-fence-test', serverId: external.serverId, action: 'fence' },
      });
      expect(externalFence.statusCode).toBe(200);
      expect((externalFence.json() as { code: number; data: { writer: { phase: string } } })).toMatchObject({
        code: 0,
        data: { writer: { phase: 'draining' } },
      });
      expect(() => externalAdmission.acquire('prompt-after-headless-fence')).toThrow();
      const externalCancel = await external.app.inject({
        method: 'POST',
        url: '/api/runtime-switch',
        headers: { authorization: `Bearer ${external.localOwnerToken}` },
        payload: { operationId: 'headless-fence-test', serverId: external.serverId, action: 'cancel' },
      });
      expect(externalCancel.statusCode).toBe(200);
      expect((externalCancel.json() as { code: number; data: { writer: { phase: string } } })).toMatchObject({
        code: 0,
        data: { writer: { phase: 'ready' } },
      });
      const reopenedLease = externalAdmission.acquire('after-headless-cancel');
      reopenedLease.dispose();
    } finally { accepted.dispose(); }
  });

  it('lets two servers share one homeDir, each registering a distinct instance and port', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-multi-server-'));
    const a = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
    servers.push(a);
    const b = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
    servers.push(b);

    expect(b.port).not.toBe(a.port);

    const live = await listLiveServerInstances(home);
    expect(live).toHaveLength(2);
    expect(new Set(live.map((i) => i.serverId)).size).toBe(2);
    expect(live.map((i) => i.port).sort((x, y) => x - y)).toEqual(
      [a.port, b.port].sort((x, y) => x - y),
    );
    expect(existsSync(join(home, 'server', 'lock'))).toBe(false);
  });

  it('removes its instance file on close so peers no longer list it', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-multi-server-'));
    const a = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
    servers.push(a);
    const b = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
    servers.push(b);
    expect(await listLiveServerInstances(home)).toHaveLength(2);

    await a.close();
    servers.splice(servers.indexOf(a), 1);

    const live = await listLiveServerInstances(home);
    expect(live).toHaveLength(1);
    expect(live[0]?.port).toBe(b.port);
  });

  it('releases its registration on close so a fresh instance on the same home can start', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-multi-server-'));
    const first = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
    });
    await first.close();

    const restarted = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
    });
    servers.push(restarted);
    expect(await listLiveServerInstances(home)).toHaveLength(1);
    expect((await listLiveServerInstances(home))[0]?.port).toBe(restarted.port);
  });

  it('keeps an otherwise idle server alive while an approval, question or user tool awaits input', () => {
    expect(idleExitBlocked({ busy: false, pendingInteraction: 'approval' }, 0)).toBe(true);
    expect(idleExitBlocked({ busy: false, pendingInteraction: 'question' }, 0)).toBe(true);
    expect(idleExitBlocked({ busy: false, pendingInteraction: 'none' }, 1)).toBe(true);
    expect(idleExitBlocked({ busy: true, pendingInteraction: 'none' }, 0)).toBe(true);
    expect(idleExitBlocked({ busy: false, pendingInteraction: 'none' }, 0)).toBe(false);
  });

  it('does not idle-exit while a non-busy session is awaiting approval', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-idle-approval-'));
    const running = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      idleExitMs: 100,
    });
    servers.push(running);
    const sessions = running.core.accessor.get(ISessionManager);
    let pendingInteraction = 'approval';
    const fakeSession = {
      accessor: {
        get(identifier: unknown) {
          if (identifier === ISessionActivityView) {
            return { state: () => ({ busy: false, pendingInteraction }) };
          }
          if (identifier === ISessionInteractionService) {
            return { listPending: () => [] };
          }
          throw new Error('Unexpected session service');
        },
      },
    };
    const stub = vi.spyOn(sessions, 'list').mockReturnValue(
      [fakeSession] as unknown as ReturnType<typeof sessions.list>,
    );
    try {
      await sleep(180);
      expect((await fetch(`http://127.0.0.1:${running.port}/api/healthz`)).status).toBe(200);
      pendingInteraction = 'none';
      await running.closed;
      servers.splice(servers.indexOf(running), 1);
      expect(await listLiveServerInstances(home)).toHaveLength(0);
    } finally {
      stub.mockRestore();
    }
  });

  it('keeps an idle server alive for an active lease and closes after the lease expires', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-idle-lease-'));
    const running = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      idleExitMs: 100,
      leaseTtlMs: 200,
    });
    servers.push(running);
    const base = `http://127.0.0.1:${running.port}`;
    const lease = await fetch(`${base}/api/leases`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${running.localOwnerToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(await lease.json()).toMatchObject({ code: 0, data: { lease_id: expect.any(String) } });
    await sleep(150);
    expect((await fetch(`${base}/api/healthz`)).status).toBe(200);
    await running.closed;
    servers.splice(servers.indexOf(running), 1);
    expect(await listLiveServerInstances(home)).toHaveLength(0);
  });

  it('keeps an idle server alive while a local klient websocket is open without leases and closes after it disconnects', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-idle-klient-ws-'));
    const running = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      idleExitMs: 200,
    });
    servers.push(running);
    const base = `http://127.0.0.1:${running.port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/api/klient/events`, {
      headers: { authorization: `Bearer ${running.localOwnerToken}` },
    });
    let closedEarly = false;
    void running.closed.then(() => { closedEarly = true; });
    try {
      await once(ws, 'open');
      await sleep(450);
      expect(closedEarly).toBe(false);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect((await fetch(`${base}/api/healthz`, { headers: { connection: 'close' } })).status).toBe(200);
      const wsClosed = once(ws, 'close');
      ws.close();
      await wsClosed;
      await running.closed;
      expect((await running.exitReceipt).exitReason).toBe('idle');
      servers.splice(servers.indexOf(running), 1);
      expect(await listLiveServerInstances(home)).toHaveLength(0);
    } finally {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    }
  });

  it('does not extend idle exit when only read-only meta and desktop-lifecycle probes run', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-idle-readonly-probe-'));
    const running = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      idleExitMs: 300,
    });
    servers.push(running);
    const base = `http://127.0.0.1:${running.port}`;
    const headers = authHeaders(running, { connection: 'close' });
    const controller = new AbortController();
    const startedAt = Date.now();
    let idleCloseObservedAt: number | undefined;
    let metaOk = 0;
    let lifecycleOk = 0;
    const closedPromise = running.closed.then(() => {
      idleCloseObservedAt ??= Date.now();
      controller.abort();
    });
    const probeLoop = (async () => {
      while (!controller.signal.aborted && Date.now() - startedAt < 2_500) {
        try {
          const [metaRes, lifecycleRes] = await Promise.all([
            fetch(`${base}/api/meta`, { headers, signal: controller.signal }),
            fetch(`${base}/api/desktop-lifecycle`, { headers, signal: controller.signal }),
          ]);
          if (metaRes.status === 200) metaOk += 1;
          if (lifecycleRes.status === 200) lifecycleOk += 1;
        } catch {
          idleCloseObservedAt ??= Date.now();
          break;
        }
        await sleep(30);
      }
    })();
    try {
      await probeLoop;
      expect(metaOk).toBeGreaterThanOrEqual(2);
      expect(lifecycleOk).toBeGreaterThanOrEqual(2);
      expect(idleCloseObservedAt).toBeDefined();
      expect(idleCloseObservedAt! - startedAt).toBeLessThan(2_000);
      await closedPromise;
    } finally {
      controller.abort();
      await probeLoop;
    }
    expect((await running.exitReceipt).exitReason).toBe('idle');
    servers.splice(servers.indexOf(running), 1);
    expect(await listLiveServerInstances(home)).toHaveLength(0);
  });

  it('quarantines corrupt home-id, peer-tls.json, export.sqlite, web-access.json, and outbox.sqlite and boots cleanly', async () => {
    home = mkdtempSync(join(tmpdir(), 'kimi-server-corrupt-aux-'));
    mkdirSync(join(home, 'server'), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, 'notifications'), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, 'usage-export'), { recursive: true, mode: 0o700 });

    writeFileSync(join(home, 'server', 'home-id'), '', { mode: 0o600 });
    const recoveredFromEmpty = await loadOrCreateServerHomeId(home);
    expect(recoveredFromEmpty).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    writeFileSync(join(home, 'server', 'home-id'), 'corrupt-home-id', { mode: 0o600 });
    const recoveredFromGarbage = await loadOrCreateServerHomeId(home);
    expect(recoveredFromGarbage).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(readdirSync(join(home, 'server')).some((f) => f.startsWith('home-id.corrupt-'))).toBe(true);

    writeFileSync(join(home, 'server', 'peer-tls.json'), '{broken', { mode: 0o600 });
    const tls = await loadPeerTlsIdentity(home);
    expect(tls.tlsFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(readdirSync(join(home, 'server')).some((f) => f.startsWith('peer-tls.json.corrupt-'))).toBe(true);

    const exportDbPath = join(home, 'usage-export', 'export.sqlite');
    writeFileSync(exportDbPath, Buffer.alloc(8192, 0x5a));
    const exportStore = new UsageExportStore(exportDbPath);
    try {
      expect(exportStore.writer).toBe(true);
    } finally {
      exportStore.close();
    }
    expect(readdirSync(join(home, 'usage-export')).some((f) => f.startsWith('export.sqlite.corrupt-'))).toBe(true);

    writeFileSync(join(home, 'server', 'web-access.json'), '{truncated', { mode: 0o600 });
    writeFileSync(join(home, 'notifications', 'outbox.sqlite'), Buffer.alloc(8192, 0x5a));
    const running = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
    });
    servers.push(running);
    const health = await fetch(`http://127.0.0.1:${running.port}/api/healthz`);
    expect(health.status).toBe(200);
    expect(readdirSync(join(home, 'notifications')).some((f) => f.startsWith('outbox.sqlite.corrupt-'))).toBe(true);
    expect(readdirSync(join(home, 'server')).some((f) => f.startsWith('web-access.json.corrupt-'))).toBe(true);
  });
});
