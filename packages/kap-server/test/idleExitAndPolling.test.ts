import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteConnection } from '@kiki/protocol';

import { RemoteConnectionManager } from '../src/services/connections/manager';
import {
  ImInteractionSyncScheduler,
  resolveImInteractionSyncIntervals,
  startServer,
  type RunningServer,
} from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authHeaders } from './helpers/auth';

const REMOTE_ENV_KEYS = [
  'KIKI_REMOTE_SUMMARY_INTERVAL_MS',
  'KIKI_REMOTE_SUMMARY_MAX_INTERVAL_MS',
  'KIKI_REMOTE_WAKE_CHECK_INTERVAL_MS',
] as const;

const savedEnv = new Map<string, string | undefined>();
const homes: string[] = [];
const managers: RemoteConnectionManager[] = [];
const servers: RunningServer[] = [];

const identity = () => ({ homeId: randomUUID(), hostId: randomUUID(), protocol: 1 as const });
const credential = () => ({ ownerToken: 'owner-token', grant: 'grant-token', grantId: randomUUID(), revision: 1 });

let nextSummaryAsOf = 1_700_000_000_000;

function summaryResponse(revision = 'r1', overrides: { readonly busy_sessions?: number; readonly as_of?: number } = {}): Response {
  const asOf = overrides.as_of ?? ++nextSummaryAsOf;
  return new Response(JSON.stringify({
    code: 0,
    data: { online: true, busy_sessions: overrides.busy_sessions ?? 0, needs_you_sessions: 0, revision, as_of: asOf },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function summaryRecord(overrides: {
  readonly id?: string;
  readonly state?: RemoteConnection['state'];
  readonly backgroundSummary?: boolean;
} = {}): RemoteConnection {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    credentialRef: id,
    label: 'Peer',
    endpoint: 'https://127.0.0.1:1',
    target: identity(),
    enabled: true,
    purposes: ['gui'],
    backgroundSummary: overrides.backgroundSummary ?? true,
    state: overrides.state ?? 'online',
    activeLeases: 0,
  };
}

async function tempHome(prefix: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix));
  homes.push(home);
  return home;
}

async function makeManager(): Promise<{ home: string; manager: RemoteConnectionManager }> {
  const home = await tempHome('kap-idle-manager-');
  const manager = new RemoteConnectionManager(home, identity());
  managers.push(manager);
  return { home, manager };
}

async function writeOutboundRecord(home: string, record: {
  readonly id: string;
  readonly backgroundSummary: boolean;
}): Promise<void> {
  await mkdir(join(home, 'server'), { recursive: true });
  await writeFile(join(home, 'server', 'outbound-connections.json'), JSON.stringify([{
    ...record,
    label: 'Peer',
    endpoint: 'https://127.0.0.1:1',
    target: identity(),
    credentialRef: record.id,
    purposes: ['gui'],
    enabled: true,
    state: 'offline',
    activeLeases: 0,
  }]), 'utf8');
}

async function waitForClosed(server: RunningServer, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      server.closed,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error('server did not idle-exit before timeout')); }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  nextSummaryAsOf = 1_700_000_000_000;
  savedEnv.clear();
  for (const key of REMOTE_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close().catch(() => {});
  for (const server of servers.splice(0)) await server.close().catch(() => {});
  vi.useRealTimers();
  for (const key of REMOTE_ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('RemoteConnectionManager background summary scheduling', () => {
  it('excludes summary leases and passive backgroundSummary records from interactiveActiveCount', async () => {
    const { manager } = await makeManager();
    const record = summaryRecord();
    await manager.storePeer(record, credential());
    vi.spyOn(manager, 'forward').mockResolvedValue(summaryResponse());
    await manager.pollSummaries();
    const internal = manager as unknown as { summaryLeases: Map<string, { signal: AbortSignal }> };
    const summaryLease = internal.summaryLeases.get(record.id);
    if (summaryLease === undefined) throw new Error('summary lease was not retained');
    expect(manager.activeCount()).toBe(2);
    expect(manager.interactiveActiveCount()).toBe(0);
    const guiLease = manager.lease(record.id);
    expect(manager.activeCount()).toBe(3);
    expect(manager.interactiveActiveCount()).toBe(1);
    const bridgeLease = manager.lease(record.id, undefined, 'bridge');
    expect(manager.interactiveActiveCount()).toBe(2);
    bridgeLease.release();
    expect(manager.interactiveActiveCount()).toBe(1);
    guiLease.release();
    expect(manager.interactiveActiveCount()).toBe(0);
    manager.stop(record.id);
    expect(summaryLease.signal.aborted).toBe(true);
    expect(internal.summaryLeases.size).toBe(0);
    expect(manager.activeCount()).toBe(1);
    expect(manager.interactiveActiveCount()).toBe(0);
  });

  it('backs off unchanged healthy summaries from 5s up to 30s despite advancing as_of and resets on business change', async () => {
    vi.useFakeTimers();
    const { manager } = await makeManager();
    const record = summaryRecord();
    await manager.storePeer(record, credential());
    let revision = 'r1';
    let busySessions = 0;
    const forward = vi.spyOn(manager, 'forward').mockImplementation(async () => summaryResponse(revision, { busy_sessions: busySessions }));
    manager.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(forward).toHaveBeenCalledTimes(1);
    const firstAsOf = manager.get(record.id)?.summary?.value.as_of;
    expect(firstAsOf).toBeDefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forward).toHaveBeenCalledTimes(2);
    const secondAsOf = manager.get(record.id)?.summary?.value.as_of;
    expect(secondAsOf).toBeGreaterThan(firstAsOf!);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forward).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(forward).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(forward).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(forward).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(forward).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(forward).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(forward).toHaveBeenCalledTimes(6);
    expect(manager.get(record.id)?.summary?.value.as_of).toBeGreaterThan(secondAsOf!);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forward).toHaveBeenCalledTimes(7);
    revision = 'r2';
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forward).toHaveBeenCalledTimes(8);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forward).toHaveBeenCalledTimes(9);
    await manager.pollSummaries();
    expect(forward).toHaveBeenCalledTimes(9);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forward).toHaveBeenCalledTimes(10);
    await manager.pollSummaries();
    expect(forward).toHaveBeenCalledTimes(10);
    await vi.advanceTimersByTimeAsync(5_000);
    await manager.pollSummaries();
    expect(forward).toHaveBeenCalledTimes(11);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(forward).toHaveBeenCalledTimes(11);
    await vi.advanceTimersByTimeAsync(1);
    expect(forward).toHaveBeenCalledTimes(12);
    busySessions = 1;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forward).toHaveBeenCalledTimes(13);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forward).toHaveBeenCalledTimes(14);
  });

  it('treats a changed summary as due at the base interval instead of waiting for backoff', async () => {
    vi.useFakeTimers();
    const { manager } = await makeManager();
    const record = summaryRecord();
    await manager.storePeer(record, credential());
    let revision = 'r1';
    const forward = vi.spyOn(manager, 'forward').mockImplementation(async () => summaryResponse(revision));
    manager.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(forward).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forward).toHaveBeenCalledTimes(2);
    revision = 'r2';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forward).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(forward).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(forward).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forward).toHaveBeenCalledTimes(5);
  });

  it('arms no timers when there are no connections and honors KIKI_REMOTE_SUMMARY_INTERVAL_MS=0', async () => {
    vi.useFakeTimers();
    const { manager } = await makeManager();
    const internal = manager as unknown as {
      summaryTimer?: ReturnType<typeof setTimeout>;
      wakeTimer?: ReturnType<typeof setTimeout>;
    };
    manager.start();
    expect(internal.summaryTimer).toBeUndefined();
    expect(internal.wakeTimer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(internal.summaryTimer).toBeUndefined();
    expect(internal.wakeTimer).toBeUndefined();

    process.env['KIKI_REMOTE_SUMMARY_INTERVAL_MS'] = '0';
    const second = await makeManager();
    const record = summaryRecord();
    await second.manager.storePeer(record, credential());
    const forward = vi.spyOn(second.manager, 'forward').mockResolvedValue(summaryResponse());
    second.manager.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forward).not.toHaveBeenCalled();
    const secondInternal = second.manager as unknown as { summaryTimer?: ReturnType<typeof setTimeout> };
    expect(secondInternal.summaryTimer).toBeUndefined();
    await second.manager.pollSummaries();
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('polls offline recoverable connections on their retry schedule and keeps wake checks armed only for enabled records', async () => {
    vi.useFakeTimers();
    const { manager } = await makeManager();
    const record = summaryRecord({ state: 'offline' });
    await manager.storePeer(record, credential());
    const forward = vi.spyOn(manager, 'forward').mockImplementation(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    manager.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(forward.mock.calls.length).toBeGreaterThanOrEqual(1);
    const internal = manager as unknown as { summaryTimer?: ReturnType<typeof setTimeout>; wakeTimer?: ReturnType<typeof setTimeout> };
    expect(internal.summaryTimer).toBeDefined();
    expect(internal.wakeTimer).toBeDefined();
    const afterStart = forward.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    const added = forward.mock.calls.length - afterStart;
    expect(added).toBeGreaterThanOrEqual(6);
    expect(added).toBeLessThanOrEqual(12);
  });
});

describe('ImInteractionSyncScheduler', () => {
  it('resolves base and max intervals from the environment with safe fallbacks', () => {
    expect(resolveImInteractionSyncIntervals({})).toEqual({ baseIntervalMs: 2_000, maxIntervalMs: 30_000 });
    expect(resolveImInteractionSyncIntervals({ KIKI_IM_INTERACTION_SYNC_INTERVAL_MS: '0' })).toEqual({
      baseIntervalMs: 0,
      maxIntervalMs: 30_000,
    });
    expect(resolveImInteractionSyncIntervals({
      KIKI_IM_INTERACTION_SYNC_INTERVAL_MS: '5000',
      KIKI_IM_INTERACTION_SYNC_MAX_INTERVAL_MS: '120000',
    })).toEqual({ baseIntervalMs: 5_000, maxIntervalMs: 120_000 });
    expect(resolveImInteractionSyncIntervals({
      KIKI_IM_INTERACTION_SYNC_INTERVAL_MS: '5000',
      KIKI_IM_INTERACTION_SYNC_MAX_INTERVAL_MS: '1000',
    })).toEqual({ baseIntervalMs: 5_000, maxIntervalMs: 5_000 });
    expect(resolveImInteractionSyncIntervals({
      KIKI_IM_INTERACTION_SYNC_INTERVAL_MS: 'bogus',
      KIKI_IM_INTERACTION_SYNC_MAX_INTERVAL_MS: '-5',
    })).toEqual({ baseIntervalMs: 2_000, maxIntervalMs: 30_000 });
  });

  it('syncs at the base interval while active and backs off to the max interval while idle', async () => {
    vi.useFakeTimers();
    let active = true;
    const sync = vi.fn(async () => {});
    const scheduler = new ImInteractionSyncScheduler({
      sync,
      isPromptActive: () => active,
      baseIntervalMs: 2_000,
      maxIntervalMs: 8_000,
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sync).toHaveBeenCalledTimes(2);
    active = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sync).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(sync).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(sync).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sync).toHaveBeenCalledTimes(6);
    active = true;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sync).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sync).toHaveBeenCalledTimes(8);
    scheduler.stop();
  });

  it('wakes immediately and returns to the base interval after an idle backoff', async () => {
    vi.useFakeTimers();
    const sync = vi.fn(async () => {});
    const scheduler = new ImInteractionSyncScheduler({
      sync,
      isPromptActive: () => false,
      baseIntervalMs: 2_000,
      maxIntervalMs: 8_000,
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(sync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync).toHaveBeenCalledTimes(2);
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sync).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(4);
    scheduler.stop();
  });

  it('coalesces a wake during an in-flight pass into one follow-up pass', async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const sync = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const scheduler = new ImInteractionSyncScheduler({
      sync,
      isPromptActive: () => true,
      baseIntervalMs: 1_000,
      maxIntervalMs: 4_000,
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync).toHaveBeenCalledTimes(1);
    scheduler.wake();
    scheduler.wake();
    expect(sync).toHaveBeenCalledTimes(1);
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(2);
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(999);
    expect(sync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(3);
    release?.();
    scheduler.stop();
  });

  it('supports disabling periodic polling with base 0 while keeping on-demand wake passes', async () => {
    vi.useFakeTimers();
    const sync = vi.fn(async () => {});
    const scheduler = new ImInteractionSyncScheduler({
      sync,
      isPromptActive: () => true,
      baseIntervalMs: 0,
      maxIntervalMs: 30_000,
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sync).not.toHaveBeenCalled();
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sync).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('stops scheduling after stop and reports errors without killing the loop', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    let failOnce = true;
    const sync = vi.fn(async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('sync failed');
      }
    });
    const scheduler = new ImInteractionSyncScheduler({
      sync,
      isPromptActive: () => { throw new Error('probe failed'); },
      baseIntervalMs: 1_000,
      maxIntervalMs: 4_000,
      onError: (error) => errors.push(error),
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(errors).toHaveLength(2);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync).toHaveBeenCalledTimes(2);
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sync).toHaveBeenCalledTimes(2);
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(10);
    expect(sync).toHaveBeenCalledTimes(2);
  });
});

describe('idle exit with remote connection state', () => {
  it('idle-exits a server whose only outbound connection is an enabled backgroundSummary peer', async () => {
    const home = await tempHome('kap-idle-summary-');
    const id = randomUUID();
    await writeOutboundRecord(home, { id, backgroundSummary: true });
    const server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      idleExitMs: 150,
    });
    servers.push(server);
    await waitForClosed(server, 5_000);
    const receipt = await server.exitReceipt;
    expect(receipt.exitReason).toBe('idle');
    expect(server.remoteConnections.interactiveActiveCount()).toBe(0);
  });

  it('keeps an idle server alive while an interactive remote connection lease is held and exits after release', async () => {
    const home = await tempHome('kap-idle-lease-');
    const id = randomUUID();
    await writeOutboundRecord(home, { id, backgroundSummary: false });
    const server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      idleExitMs: 150,
    });
    servers.push(server);
    const lease = server.remoteConnections.lease(id, undefined, 'gui');
    let closedEarly = false;
    void server.closed.then(() => { closedEarly = true; });
    await sleep(350);
    expect(closedEarly).toBe(false);
    expect(server.remoteConnections.interactiveActiveCount()).toBe(1);
    const health = await fetch(`http://127.0.0.1:${server.port}/api/healthz`, { headers: { connection: 'close' } });
    expect(health.status).toBe(200);
    lease.release();
    await waitForClosed(server, 5_000);
    expect((await server.exitReceipt).exitReason).toBe('idle');
    expect(server.remoteConnections.interactiveActiveCount()).toBe(0);
  });

  it('idle-exits across inbound peer GET /api/space-summary polls while interactive inbound peer leases still keep it alive', async () => {
    const home = await tempHome('kap-idle-inbound-summary-');
    const server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      idleExitMs: 180,
    });
    servers.push(server);
    const peerIdentity = identity();
    const approval = await server.admission.approvePeer(peerIdentity, 'Remote Peer');
    const attachSpy = vi.spyOn(server.admission, 'attach');
    const base = `http://127.0.0.1:${server.port}`;
    const peerHeaders = { authorization: `Bearer ${approval.peerToken}`, connection: 'close' };

    const metaResponse = await fetch(`${base}/api/meta`, { headers: peerHeaders });
    expect(metaResponse.status).toBe(200);
    expect(attachSpy.mock.calls.at(-1)?.[2]).toBeUndefined();

    const interactiveClose = vi.fn();
    const detachInteractive = server.admission.attach(approval.grantId, interactiveClose);
    expect(server.admission.activeCount()).toBe(1);
    expect(server.admission.interactiveActiveCount()).toBe(1);
    let closedEarly = false;
    void server.closed.then(() => { closedEarly = true; });
    await sleep(320);
    expect(closedEarly).toBe(false);
    detachInteractive();
    expect(server.admission.interactiveActiveCount()).toBe(0);

    const passiveClose = vi.fn();
    const detachPassive = server.admission.attach(approval.grantId, passiveClose, { passive: true });
    expect(server.admission.activeCount()).toBe(1);
    expect(server.admission.interactiveActiveCount()).toBe(0);

    let summarySuccesses = 0;
    let sawPassiveAttach = false;
    let polling = true;
    const pollLoop = (async () => {
      while (polling) {
        try {
          const response = await fetch(`${base}/api/space-summary`, { headers: peerHeaders });
          if (response.status === 200) {
            const body = await response.json() as { code: number; data?: { online?: boolean } };
            if (body.code === 0 && body.data?.online === true) {
              summarySuccesses += 1;
              if (attachSpy.mock.calls.some((call) => call[2]?.passive === true)) {
                sawPassiveAttach = true;
              }
            }
          }
        } catch {
          break;
        }
        await sleep(15);
      }
    })();

    try {
      await waitForClosed(server, 5_000);
    } finally {
      polling = false;
      await pollLoop;
      detachPassive();
    }
    expect(summarySuccesses).toBeGreaterThanOrEqual(2);
    expect(sawPassiveAttach).toBe(true);
    expect(passiveClose).toHaveBeenCalledTimes(1);
    expect((await server.exitReceipt).exitReason).toBe('idle');
  });

  it('serves browse snapshots through the snapshot route without transcript capture', async () => {
    const home = await tempHome('kap-browse-snapshot-');
    const server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const headers = authHeaders(server, { 'content-type': 'application/json' });
    const create = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ metadata: { cwd: home } }),
    });
    const created = await create.json() as { code: number; data: { id: string } };
    expect(created.code).toBe(0);
    const response = await fetch(`${base}/api/sessions/${created.data.id}/snapshot?mode=browse`, {
      headers: authHeaders(server),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as {
      code: number;
      data: { session: { id: string }; messages: { items: unknown[]; has_more: boolean } };
    };
    expect(body.code).toBe(0);
    expect(body.data.session.id).toBe(created.data.id);
    expect(body.data.messages.items).toEqual([]);
    expect(body.data.messages.has_more).toBe(false);
  });
});
