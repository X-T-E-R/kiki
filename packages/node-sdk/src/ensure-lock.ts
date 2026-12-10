import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, readFile, stat, unlink, type FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROCESS_START_CACHE_TTL_MS = 5_000;
const PROCESS_START_CACHE = new Map<number, { readonly value: string | undefined; readonly cachedAt: number }>();

interface EnsureLockPayload {
  readonly pid: number;
  readonly startedAtMs: number;
  readonly nonce: string;
  readonly processStartId?: string;
}

type ParsedEnsureLock =
  | (EnsureLockPayload & { readonly legacy: false })
  | { readonly pid: number; readonly legacy: true };

export type ProcessStartIdReader = (pid: number) => Promise<string | undefined>;

export async function readProcessStartId(pid: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const now = Date.now();
  const cached = PROCESS_START_CACHE.get(pid);
  if (cached !== undefined && now - cached.cachedAt < PROCESS_START_CACHE_TTL_MS) {
    return cached.value;
  }
  let value: string | undefined;
  try {
    if (process.platform === 'linux') {
      const statText = await readFile(`/proc/${pid}/stat`, 'utf8');
      const closeParen = statText.lastIndexOf(')');
      if (closeParen !== -1) {
        const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
        const startTicks = fields[19];
        if (startTicks !== undefined && /^\d+$/.test(startTicks)) {
          value = `linux:${startTicks}`;
        }
      }
    } else if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        timeout: 1_500,
        windowsHide: true,
      });
      const trimmed = stdout.trim();
      if (trimmed.length > 0) value = `darwin:${trimmed}`;
    } else if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToFileTimeUtc() }`,
        ],
        { timeout: 1_500, windowsHide: true },
      );
      const trimmed = stdout.trim();
      if (/^\d+$/.test(trimmed)) value = `win32:${trimmed}`;
    }
  } catch {
    value = undefined;
  }
  if (PROCESS_START_CACHE.size >= 128) {
    const oldestKey = PROCESS_START_CACHE.keys().next().value;
    if (oldestKey !== undefined) PROCESS_START_CACHE.delete(oldestKey);
  }
  PROCESS_START_CACHE.set(pid, { value, cachedAt: now });
  return value;
}

async function createEnsureLockPayload(
  pid: number,
  nowMs: number,
  startIdReader: ProcessStartIdReader = readProcessStartId,
): Promise<EnsureLockPayload> {
  const processStartId = await startIdReader(pid).catch(() => undefined);
  return {
    pid,
    startedAtMs: nowMs,
    nonce: randomUUID(),
    processStartId,
  };
}

export function parseEnsureLockContent(rawText: string | null): ParsedEnsureLock | null {
  const trimmed = rawText?.trim() ?? '';
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<EnsureLockPayload> | null;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        typeof parsed.pid === 'number' &&
        Number.isSafeInteger(parsed.pid) &&
        parsed.pid > 0 &&
        typeof parsed.startedAtMs === 'number' &&
        Number.isFinite(parsed.startedAtMs) &&
        typeof parsed.nonce === 'string' &&
        parsed.nonce.length > 0
      ) {
        return {
          pid: parsed.pid,
          startedAtMs: parsed.startedAtMs,
          nonce: parsed.nonce,
          ...(typeof parsed.processStartId === 'string' && parsed.processStartId.length > 0
            ? { processStartId: parsed.processStartId }
            : {}),
          legacy: false,
        };
      }
      return null;
    } catch {
      return null;
    }
  }
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0) {
      return { pid, legacy: true };
    }
  }
  return null;
}

interface EnsureLockPolicy {
  readonly nowMs: number;
  readonly emptyStaleMs: number;
  readonly hardStaleMs: number;
  readonly isPidAlive: (pid: number) => boolean;
  readonly readProcessStartId?: ProcessStartIdReader;
}

async function isEnsureLockStale(rawText: string, mtimeMs: number, params: EnsureLockPolicy): Promise<boolean> {
  const parsed = parseEnsureLockContent(rawText);
  const mtimeAgeMs = Math.max(0, params.nowMs - mtimeMs);
  if (parsed === null) {
    return mtimeAgeMs >= params.emptyStaleMs;
  }
  if (!params.isPidAlive(parsed.pid)) {
    return true;
  }
  if (!parsed.legacy && parsed.processStartId !== undefined) {
    const reader = params.readProcessStartId ?? readProcessStartId;
    const liveStartId = await reader(parsed.pid).catch(() => undefined);
    if (liveStartId !== undefined && liveStartId !== parsed.processStartId) {
      return true;
    }
  }
  const payloadAgeMs =
    !parsed.legacy && params.nowMs >= parsed.startedAtMs
      ? params.nowMs - parsed.startedAtMs
      : 0;
  return Math.max(mtimeAgeMs, payloadAgeMs) >= params.hardStaleMs;
}

export async function readEnsureLock(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function removeEnsureLockIfOwned(path: string, owner: string): Promise<boolean> {
  const current = await readEnsureLock(path);
  if (current === null) return true;
  if (current !== owner) return false;
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return true;
}

export async function clearStaleEnsureLock(path: string, policy: EnsureLockPolicy): Promise<boolean> {
  let mtimeMs: number;
  try {
    ({ mtimeMs } = await stat(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  const owner = await readEnsureLock(path);
  if (owner === null) return true;
  return await isEnsureLockStale(owner, mtimeMs, policy) && await removeEnsureLockIfOwned(path, owner);
}

export interface EnsureLease {
  transferTo(pid: number): Promise<void>;
  retain(): void;
}

/** Runs with the caller's exclusively created ensure.lock; startup and waiting policy stay with the host. */
export async function withOwnedEnsureLock<T>(
  path: string,
  handle: FileHandle,
  work: (lease: EnsureLease) => Promise<T>,
  now = Date.now,
  readStartId = readProcessStartId,
): Promise<T> {
  const ownerFor = async (pid: number) => JSON.stringify(await createEnsureLockPayload(pid, now(), readStartId));
  let owner = await ownerFor(process.pid);
  let release = true;
  try {
    await handle.writeFile(owner);
    await handle.sync().catch(() => undefined);
    await handle.close();
    return await work({
      async transferTo(pid) {
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('The starting server has no valid PID');
        if (await readEnsureLock(path) !== owner) throw new Error('The service startup lease changed ownership');
        const nextOwner = await ownerFor(pid);
        const lease = await open(path, 'r+');
        try {
          await lease.truncate(0);
          await lease.write(nextOwner, 0, 'utf8');
          await lease.sync().catch(() => undefined);
          owner = nextOwner;
        } finally {
          await lease.close();
        }
      },
      retain() { release = false; },
    });
  } finally {
    await handle.close();
    if (release) await removeEnsureLockIfOwned(path, owner);
  }
}
