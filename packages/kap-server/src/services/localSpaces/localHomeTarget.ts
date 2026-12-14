import { readFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, resolve } from 'node:path';
import { z } from 'zod';
import { IBootstrapService, type Scope } from '@kiki/agent-core-v2';
import { readSpaceHome } from '@kiki/agent-core-v2/app/bootstrap/spaceHome';
import { spaceRecordSchema } from '@kiki/protocol';
import { listLiveServerInstances, type ServerInstanceInfo } from '../../instanceRegistry';
import { readLocalOwnerToken } from '../auth/localOwner';
import { readPrivateFile } from '../auth/privateFiles';
import { AdmissionError } from '../connections/admission';
import { probeLocalHomeSessionCounts } from './localSpacesService';

const VALID_HOME_ID = /^[A-Za-z0-9._-]{1,128}$/;
const homesFileSchema = z.array(spaceRecordSchema);

/** Error thrown when an authorized registered local home currently has no live loopback daemon. */
export class LocalHomeColdError extends Error {
  readonly status = 503;
  readonly code = 50301;
  readonly reason = 'local_home_daemon_cold';

  constructor(readonly homeId: string) {
    super('local_home_daemon_cold');
    this.name = 'LocalHomeColdError';
  }
}

/** Validated live loopback target for a registered local home. */
export interface ResolvedLocalHome {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly baseUrl: string;
  readonly token: string;
  readonly instance: ServerInstanceInfo;
}

/** Status projection item for `GET /api/local-homes/statuses`. */
export interface LocalHomeStatusItem {
  readonly id: string;
  readonly hot: boolean;
  readonly serverHomeId?: string;
  readonly busyCount: number;
  readonly pendingCount: number;
}

function samePath(left: string, right: string): boolean {
  const a = normalize(resolve(left));
  const b = normalize(resolve(right));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isLoopbackInstance(instance: ServerInstanceInfo): boolean {
  return instance.host === '127.0.0.1' || instance.host === 'localhost' || instance.host === '::1';
}

function newestLoopbackInstance(instances: readonly ServerInstanceInfo[]): ServerInstanceInfo | undefined {
  let best: ServerInstanceInfo | undefined;
  for (const instance of instances) {
    if (!isLoopbackInstance(instance)) continue;
    if (
      best === undefined ||
      instance.heartbeatAt > best.heartbeatAt ||
      (instance.heartbeatAt === best.heartbeatAt && instance.startedAt > best.startedAt)
    ) {
      best = instance;
    }
  }
  return best;
}

function loopbackBaseUrl(instance: ServerInstanceInfo): string {
  const host = instance.host === '::1' ? '[::1]' : '127.0.0.1';
  return `http://${host}:${instance.port}`;
}

async function readHomesFile(mainHomeDir: string): Promise<z.infer<typeof spaceRecordSchema>[]> {
  let text: string;
  try {
    text = await readFile(join(mainHomeDir, 'homes.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return homesFileSchema.parse(JSON.parse(text));
}

async function readServerHomeId(homeDir: string): Promise<string | undefined> {
  try {
    const raw = (await readPrivateFile(join(homeDir, 'server', 'home-id'))).toString('utf8').trim();
    return raw === '' ? undefined : raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

function validateRegisteredChild(
  record: { readonly id: string; readonly name: string; readonly path: string },
  mainHomeDir: string,
): { readonly id: string; readonly name: string; readonly path: string } {
  if (!isAbsolute(record.path)) {
    throw new AdmissionError(409, 'registered_space_identity_changed');
  }
  const result = readSpaceHome(record.path);
  if (
    result.diagnostic !== undefined ||
    result.space === undefined ||
    result.space.id !== record.id ||
    result.space.baseHomeDir === undefined ||
    !samePath(result.space.baseHomeDir, mainHomeDir)
  ) {
    throw new AdmissionError(409, 'registered_space_identity_changed');
  }
  return { id: record.id, name: result.space.name, path: record.path };
}

function isRegisteredCurrentSpace(
  bootstrap: { readonly spaceId?: string; readonly homeDir: string; readonly baseHomeDir?: string },
  records: readonly z.infer<typeof spaceRecordSchema>[],
): boolean {
  if (bootstrap.spaceId === undefined) return true;
  if (bootstrap.baseHomeDir === undefined) return false;
  return records.some((entry) => entry.id === bootstrap.spaceId && samePath(entry.path, bootstrap.homeDir));
}

/** Revalidate a registered local home and locate its live loopback daemon and local-owner token. */
export async function resolveAuthorizedLocalHome(core: Scope, homeId: string): Promise<ResolvedLocalHome> {
  if (!VALID_HOME_ID.test(homeId) || homeId === '.' || homeId === '..') {
    throw new AdmissionError(400, 'invalid_local_home_id');
  }
  const bootstrap = core.accessor.get(IBootstrapService);
  const mainHomeDir = bootstrap.baseHomeDir ?? bootstrap.homeDir;
  if (bootstrap.spaceId !== undefined) {
    if (homeId === bootstrap.spaceId) {
      throw new AdmissionError(400, 'same_home_direct');
    }
    const currentRecords = bootstrap.baseHomeDir !== undefined ? await readHomesFile(mainHomeDir) : [];
    if (!isRegisteredCurrentSpace(bootstrap, currentRecords)) {
      throw new AdmissionError(404, 'registered_space_not_found');
    }
  }
  let target: { readonly id: string; readonly name: string; readonly path: string };
  if (homeId === 'main') {
    if (samePath(mainHomeDir, bootstrap.homeDir)) {
      throw new AdmissionError(400, 'same_home_direct');
    }
    target = { id: 'main', name: 'Main space', path: mainHomeDir };
  } else {
    const records = await readHomesFile(mainHomeDir);
    const record = records.find((entry) => entry.id === homeId);
    if (record === undefined) {
      throw new AdmissionError(404, 'registered_space_not_found');
    }
    if (samePath(record.path, bootstrap.homeDir)) {
      throw new AdmissionError(400, 'same_home_direct');
    }
    target = validateRegisteredChild(record, mainHomeDir);
  }
  const live = newestLoopbackInstance(await listLiveServerInstances(target.path));
  if (live === undefined) {
    throw new LocalHomeColdError(target.id);
  }
  const token = await readLocalOwnerToken(target.path);
  if (token === undefined) {
    throw new LocalHomeColdError(target.id);
  }
  return {
    id: target.id,
    name: target.name,
    path: target.path,
    baseUrl: loopbackBaseUrl(live),
    token,
    instance: live,
  };
}

/** Inspect registered local homes (and `main` when in a child space) without spawning cold daemons. */
export async function listAuthorizedLocalHomeStatuses(
  core: Scope,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<LocalHomeStatusItem[]> {
  const bootstrap = core.accessor.get(IBootstrapService);
  const mainHomeDir = bootstrap.baseHomeDir ?? bootstrap.homeDir;
  const records = bootstrap.spaceId !== undefined && bootstrap.baseHomeDir === undefined
    ? []
    : await readHomesFile(mainHomeDir);
  if (!isRegisteredCurrentSpace(bootstrap, records)) {
    return [];
  }
  const targets: Array<{ readonly id: string; readonly path: string }> = [];
  if (bootstrap.baseHomeDir !== undefined && !samePath(mainHomeDir, bootstrap.homeDir)) {
    targets.push({ id: 'main', path: mainHomeDir });
  }
  for (const record of records) {
    if (samePath(record.path, bootstrap.homeDir)) continue;
    try {
      const validated = validateRegisteredChild(record, mainHomeDir);
      targets.push({ id: validated.id, path: validated.path });
    } catch {
      continue;
    }
  }
  return Promise.all(
    targets.map(async (target): Promise<LocalHomeStatusItem> => {
      const [serverHomeId, instances] = await Promise.all([
        readServerHomeId(target.path),
        listLiveServerInstances(target.path),
      ]);
      const live = newestLoopbackInstance(instances);
      if (live === undefined) {
        return {
          id: target.id,
          hot: false,
          ...(serverHomeId !== undefined ? { serverHomeId } : {}),
          busyCount: 0,
          pendingCount: 0,
        };
      }
      const token = await readLocalOwnerToken(target.path).catch(() => undefined);
      const counts = token === undefined
        ? undefined
        : await probeLocalHomeSessionCounts(loopbackBaseUrl(live), token, fetchImpl).catch(() => undefined);
      return {
        id: target.id,
        hot: true,
        ...(serverHomeId !== undefined ? { serverHomeId } : {}),
        busyCount: counts?.busy ?? 0,
        pendingCount: counts?.needsYou ?? 0,
      };
    }),
  );
}
