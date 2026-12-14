import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { resolveKikiHome } from '@kiki/oauth';
import { atomicWrite } from '@kiki/agent-core-v2/_base/utils/fs';
import { canonicalWorkspaceRoot } from '@kiki/agent-core-v2/_base/utils/paths';
import { ulid } from 'ulid';

/** Default cadence for refreshing `heartbeat_at`. */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/** Heartbeat age beyond which a registered instance is treated as stale even if its PID is reused. */
export const HEARTBEAT_STALE_MS = HEARTBEAT_INTERVAL_MS * 3;

export const DEFAULT_SERVER_DIR = join(resolveKikiHome(), 'server');
export const DEFAULT_SERVER_INSTANCES_DIR = join(DEFAULT_SERVER_DIR, 'instances');

/** In-memory shape of a registered instance. camelCase for TS consumers. */
export interface ServerInstanceInfo {
  readonly serverId: string;
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly startedAt: number;
  readonly heartbeatAt: number;
  readonly workspaces: readonly string[];
  readonly serverVersion?: string;
  readonly buildId?: string;
  readonly buildChannel?: string;
}

interface ServerInstanceDisk {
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

export interface InstanceRegistration {
  readonly serverId: string;
  update(patch: { port?: number; workspaces?: readonly string[]; removedWorkspaces?: readonly string[] }): Promise<void>;
  release(): Promise<void>;
}

export interface IInstanceRegistry {
  register(
    info: Omit<ServerInstanceInfo, 'serverId' | 'heartbeatAt' | 'workspaces'> & {
      readonly workspaces?: readonly string[];
    },
  ): Promise<InstanceRegistration>;
  /** List live instances; dead-pid entries are filtered and lazily removed. */
  listLive(): Promise<readonly ServerInstanceInfo[]>;
}

export interface InstanceRegistryOptions {
  /** Directory holding `<serverId>.json` files. Defaults to `<KIKI_HOME>/server/instances`. */
  readonly instancesDir?: string;
  /** Override `Date.now` — used in tests for deterministic timestamps. */
  readonly now?: () => number;
  /** Override the heartbeat cadence — used in tests to avoid a 15s wait. */
  readonly heartbeatIntervalMs?: number;
  /** Override the stale-heartbeat cutoff — defaults to `max(heartbeatIntervalMs * 3, HEARTBEAT_STALE_MS)`. */
  readonly heartbeatStaleMs?: number;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return true;
  }
}

function isInstanceFile(name: string): boolean {
  return name.endsWith('.json');
}

function encode(info: ServerInstanceInfo): string {
  const disk: ServerInstanceDisk = {
    server_id: info.serverId,
    pid: info.pid,
    host: info.host,
    port: info.port,
    started_at: info.startedAt,
    heartbeat_at: info.heartbeatAt,
    workspaces: [...info.workspaces],
    host_version: info.serverVersion,
    build_id: info.buildId,
    build_channel: info.buildChannel,
  };
  return JSON.stringify(disk);
}

function decode(raw: string): ServerInstanceInfo | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<ServerInstanceDisk>;
    if (
      typeof parsed.server_id === 'string' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.host === 'string' &&
      typeof parsed.port === 'number' &&
      typeof parsed.started_at === 'number' &&
      typeof parsed.heartbeat_at === 'number' &&
      (parsed.workspaces === undefined || parsed.workspaces.every((value) => typeof value === 'string')) &&
      (parsed.host_version === undefined || typeof parsed.host_version === 'string') &&
      (parsed.build_id === undefined || typeof parsed.build_id === 'string') &&
      (parsed.build_channel === undefined || typeof parsed.build_channel === 'string')
    ) {
      return {
        serverId: parsed.server_id,
        pid: parsed.pid,
        host: parsed.host,
        port: parsed.port,
        startedAt: parsed.started_at,
        heartbeatAt: parsed.heartbeat_at,
        workspaces: parsed.workspaces ?? [],
        serverVersion: parsed.host_version,
        buildId: parsed.build_id,
        buildChannel: parsed.build_channel,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function readInstanceFile(filePath: string): Promise<ServerInstanceInfo | undefined> {
  try {
    return decode(await readFile(filePath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

function writeFileAtomic(filePath: string, content: string): Promise<void> {
  return atomicWrite(filePath, content);
}

function isInstanceLive(info: ServerInstanceInfo, nowMs: number, staleMs: number): boolean {
  if (!pidAlive(info.pid)) return false;
  return nowMs - info.heartbeatAt <= staleMs;
}

async function sweepStale(instancesDir: string, now: () => number, staleMs: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(instancesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const currentNow = now();
  await Promise.all(
    names.filter(isInstanceFile).map(async (name) => {
      const filePath = join(instancesDir, name);
      const info = await readInstanceFile(filePath);
      if (info === undefined || isInstanceLive(info, currentNow, staleMs)) return;
      try {
        await unlink(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }),
  );
}

async function listLiveInternal(
  instancesDir: string,
  now: () => number,
  staleMs: number,
): Promise<readonly ServerInstanceInfo[]> {
  let names: string[];
  try {
    names = await readdir(instancesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const currentNow = now();
  const live: ServerInstanceInfo[] = [];
  await Promise.all(
    names.filter(isInstanceFile).map(async (name) => {
      const filePath = join(instancesDir, name);
      const info = await readInstanceFile(filePath);
      if (info === undefined) return;
      if (!isInstanceLive(info, currentNow, staleMs)) {
        try {
          await unlink(filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        return;
      }
      live.push(info);
    }),
  );
  live.sort((a, b) => a.startedAt - b.startedAt);
  return live;
}

export function createInstanceRegistry(options: InstanceRegistryOptions = {}): IInstanceRegistry {
  const instancesDir = options.instancesDir ?? DEFAULT_SERVER_INSTANCES_DIR;
  const now = options.now ?? Date.now;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const heartbeatStaleMs = options.heartbeatStaleMs ?? Math.max(heartbeatIntervalMs * 3, HEARTBEAT_STALE_MS);

  return {
    async register(info) {
      const serverId = ulid();
      const filePath = join(instancesDir, `${serverId}.json`);
      await mkdir(instancesDir, { recursive: true });
      await sweepStale(instancesDir, now, heartbeatStaleMs);

      const state = {
        port: info.port,
        released: false,
        workspaces: new Set(info.workspaces ?? []),
      };

      let pendingWrites = Promise.resolve();
      let pendingRemovals = 0;
      const isRedundantWorkspaceTouch = (patch?: Parameters<InstanceRegistration['update']>[0]): boolean =>
        patch !== undefined &&
        patch.port === undefined &&
        patch.removedWorkspaces === undefined &&
        patch.workspaces !== undefined &&
        patch.workspaces.length > 0 &&
        patch.workspaces.every((workspace) => state.workspaces.has(workspace));
      const write = (patch?: Parameters<InstanceRegistration['update']>[0]): Promise<void> => {
        const hasRemovals = (patch?.removedWorkspaces?.length ?? 0) > 0;
        if (hasRemovals) pendingRemovals += 1;
        const current = pendingWrites.then(async () => {
          if (state.released) return;
          if (isRedundantWorkspaceTouch(patch)) return;
          const port = patch?.port ?? state.port;
          const workspaces = new Set(state.workspaces);
          for (const workspace of patch?.workspaces ?? []) workspaces.add(workspace);
          if (patch?.removedWorkspaces !== undefined) {
            const removed = new Set(patch.removedWorkspaces.map(canonicalWorkspaceRoot));
            for (const workspace of workspaces) {
              if (removed.has(canonicalWorkspaceRoot(workspace))) workspaces.delete(workspace);
            }
          }
          const full: ServerInstanceInfo = {
            serverId,
            pid: info.pid,
            host: info.host,
            port,
            startedAt: info.startedAt,
            heartbeatAt: now(),
            workspaces: [...workspaces],
            serverVersion: info.serverVersion,
            buildId: info.buildId,
            buildChannel: info.buildChannel,
          };
          await writeFileAtomic(filePath, encode(full));
          state.port = port;
          state.workspaces = workspaces;
        }).finally(() => {
          if (hasRemovals) pendingRemovals -= 1;
        });
        pendingWrites = current.catch(() => undefined);
        return current;
      };

      await write();

      const timer = setInterval(() => {
        void write().catch(() => {
        });
      }, heartbeatIntervalMs);
      timer.unref();

      return {
        serverId,
        async update(patch) {
          if (state.released) return;
          if (pendingRemovals === 0 && isRedundantWorkspaceTouch(patch)) return;
          await write(patch);
        },
        async release() {
          if (state.released) return;
          state.released = true;
          clearInterval(timer);
          await pendingWrites;
          try {
            await unlink(filePath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        },
      };
    },

    listLive() {
      return listLiveInternal(instancesDir, now, heartbeatStaleMs);
    },
  };
}

const SERVER_HOME_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function writeServerHomeIdAtomically(directory: string, targetPath: string, replaceExisting: boolean): Promise<void> {
  const tmpPath = join(directory, `home-id.tmp-${process.pid}-${randomUUID()}`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, 'wx', 0o600);
    await handle.writeFile(randomUUID());
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (!replaceExisting) {
      try {
        await link(tmpPath, targetPath);
        await unlink(tmpPath).catch(() => {});
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          await unlink(tmpPath).catch(() => {});
          return;
        }
        if (code !== 'EPERM' && code !== 'EXDEV' && code !== 'ENOTSUP' && code !== 'ENOSYS') throw error;
      }
    }
    await rename(tmpPath, targetPath);
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function assertPrivateRegularHomeId(path: string): Promise<Awaited<ReturnType<typeof stat>>> {
  const info = await stat(path);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('Server home identity file must be private and regular');
  }
  return info;
}

export async function loadOrCreateServerHomeId(homeDir: string, privateDirectory = true): Promise<string> {
  const directory = join(homeDir, 'server');
  const path = join(directory, 'home-id');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && ((await stat(directory)).mode & (privateDirectory ? 0o077 : 0o022)) !== 0) {
    throw new Error('Server identity directory has unsafe permissions');
  }
  let existingInfo: Awaited<ReturnType<typeof stat>> | undefined;
  try {
    existingInfo = await assertPrivateRegularHomeId(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existingInfo === undefined) {
    await writeServerHomeIdAtomically(directory, path, false);
    existingInfo = await assertPrivateRegularHomeId(path);
  }
  const existingId = (await readFile(path, 'utf8')).trim();
  if (SERVER_HOME_ID_PATTERN.test(existingId)) return existingId;
  await rename(path, `${path}.corrupt-${Date.now()}`).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  await writeServerHomeIdAtomically(directory, path, true);
  await assertPrivateRegularHomeId(path);
  const regeneratedId = (await readFile(path, 'utf8')).trim();
  if (!SERVER_HOME_ID_PATTERN.test(regeneratedId)) {
    throw new Error('Server home identity file is incomplete or invalid');
  }
  return regeneratedId;
}

/** Resolve the instances directory for a given home (or the default kimi home). */
export function resolveServerInstancesDir(homeDir?: string): string {
  return homeDir === undefined
    ? DEFAULT_SERVER_INSTANCES_DIR
    : join(homeDir, 'server', 'instances');
}

/** Convenience one-shot read: list live instances under a home directory. */
export async function listLiveServerInstances(
  homeDir?: string,
): Promise<readonly ServerInstanceInfo[]> {
  return createInstanceRegistry({ instancesDir: resolveServerInstancesDir(homeDir) }).listLive();
}

/**
 * Convenience one-shot read: return the longest-running live instance, or
 * `undefined` when none exist. For callers that only need a single daemon to
 * talk to (e.g. the CLI's `server ps/kill` and the `kimi web` spawner).
 */
export async function getLiveServerInstance(
  homeDir?: string,
): Promise<ServerInstanceInfo | undefined> {
  const live = await listLiveServerInstances(homeDir);
  return live[0];
}
