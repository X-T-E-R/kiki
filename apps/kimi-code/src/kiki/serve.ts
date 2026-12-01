import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, mkdir, realpath, readFile, stat, unlink } from 'node:fs/promises';
import { join, normalize, resolve } from 'node:path';
import { isSea } from 'node:sea';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { resolveGlobalLogPath, sameWorkDir } from '@kiki/node-sdk';
import {
  listLiveServerInstances,
  readLocalOwnerToken,
  startServer,
  type RunningServer,
  type ServerInstanceInfo,
  type ServerLogLevel,
} from '@kiki/kap-server';
import type { Command } from 'commander';
import { connectionIdentitySchema, type ConnectionIdentity } from '@kiki/protocol';
import { readBoundedJsonBody } from '@kiki/klient/transports/http/bounded-body';

import { parseLogLevel } from '../cli/log-level';
import { mainHeapEnvironment } from '../native/main-heap';
import { createKimiCodeHostIdentity, getVersion } from '../cli/version';
import { findServerWebAssetsDir } from '../native/web-assets';
import { getBrowserDriverFile } from '../native/native-assets';
import { resolveKikiHome } from './home';
import { installServerDiagnostics } from './server-diagnostics';

export interface ServerConnection {
  readonly url: string;
  readonly token: string;
  readonly serverId: string;
  readonly identity?: ConnectionIdentity;
  readonly serverVersion?: string;
  readonly dangerousBypassAuth?: boolean;
  readonly buildChannel?: string;
}

interface ServeOptions {
  readonly home?: string;
  readonly port?: number;
  readonly idleExit: string;
  readonly ensure?: boolean;
  readonly query?: boolean;
  readonly workspace?: string;
  readonly json?: boolean;
  readonly stop?: boolean;
  readonly debugEndpoints?: boolean;
  readonly logLevel?: ServerLogLevel;
}

const execFileAsync = promisify(execFile);

const ENSURE_TIMEOUT_MS = 60_000;
const ENSURE_LOCK_STALE_MS = 65_000;
const ENSURE_LOCK_HARD_STALE_MS = 150_000;
const OWNED_CHILD_PROBE_BACKOFF_MS = [20, 40, 80, 100] as const;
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

async function readProcessStartId(pid: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const now = Date.now();
  const cached = PROCESS_START_CACHE.get(pid);
  if (cached !== undefined && now - cached.cachedAt < 5_000) return cached.value;
  let value: string | undefined;
  try {
    if (process.platform === 'linux') {
      const statText = await readFile(`/proc/${pid}/stat`, 'utf8');
      const closeParen = statText.lastIndexOf(')');
      if (closeParen !== -1) {
        const startTicks = statText.slice(closeParen + 2).trim().split(/\s+/)[19];
        if (startTicks !== undefined && /^\d+$/.test(startTicks)) value = `linux:${startTicks}`;
      }
    } else if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 1_500, windowsHide: true });
      const trimmed = stdout.trim();
      if (trimmed.length > 0) value = `darwin:${trimmed}`;
    } else if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToFileTimeUtc() }`],
        { timeout: 1_500, windowsHide: true },
      );
      const trimmed = stdout.trim();
      if (/^\d+$/.test(trimmed)) value = `win32:${trimmed}`;
    }
  } catch {
    value = undefined;
  }
  if (PROCESS_START_CACHE.size >= 128) {
    const oldest = PROCESS_START_CACHE.keys().next().value;
    if (oldest !== undefined) PROCESS_START_CACHE.delete(oldest);
  }
  PROCESS_START_CACHE.set(pid, { value, cachedAt: now });
  return value;
}

function parseEnsureLockContent(rawText: string): ParsedEnsureLock | null {
  const trimmed = rawText.trim();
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
          ...(typeof parsed.processStartId === 'string' && parsed.processStartId.length > 0 ? { processStartId: parsed.processStartId } : {}),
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
    if (Number.isSafeInteger(pid) && pid > 0) return { pid, legacy: true };
  }
  return null;
}

async function createEnsureLockString(pid: number): Promise<string> {
  const processStartId = await readProcessStartId(pid).catch(() => undefined);
  const payload: EnsureLockPayload = {
    pid,
    startedAtMs: Date.now(),
    nonce: randomUUID(),
    ...(processStartId !== undefined ? { processStartId } : {}),
  };
  return JSON.stringify(payload);
}

export function registerServeCommand(program: Command): void {
  program
    .command('serve')
    .description('Run the local daemon in the foreground, or ensure, query, or stop it.')
    .option('--home <dir>', 'Kiki home directory to operate on.')
    .option('--port <port>', 'Port to bind when starting the daemon.', parsePort)
    .option('--idle-exit <duration>', 'Idle timeout; 0ms keeps a newly started daemon running until explicit stop.', '30m')
    .option('--ensure', 'Start the daemon if none is reachable, then print the connection.')
    .option('--query', 'Query this home without starting a server; JSON contains a private local-owner capability.')
    .option('--workspace <dir>', 'Prefer the server instance serving this workspace.')
    .option('--json', 'Print the connection as JSON.')
    .option('--stop', 'Stop the daemon for this home.')
    .option('--debug-endpoints', 'Mount local-owner debug routes on a new foreground daemon only.')
    .option('--log-level <level>', 'Log level for a new foreground daemon.', parseLogLevel)
    .action(async (options: ServeOptions) => {
      const homeDir = resolveKikiHome(options.home);
      const idleExitMs = parseDuration(options.idleExit);
      if ([options.ensure, options.stop, options.query].filter(Boolean).length > 1) {
        throw new Error('--ensure, --stop and --query cannot be used together.');
      }
      if (options.debugEndpoints === true && (options.ensure || options.stop || options.query)) throw new Error('--debug-endpoints applies only to a new foreground daemon.');
      if (options.logLevel !== undefined && (options.ensure || options.stop || options.query)) throw new Error('--log-level applies only to a new foreground daemon.');
      if (options.query === true) {
        const connection = await findReachableServer(homeDir, options.workspace);
        process.stdout.write(options.json === true
          ? `${JSON.stringify(connection === undefined ? { running: false } : { ...connection, running: true })}\n`
          : connection === undefined ? 'No reachable Kiki server was found.\n' : `Kiki server: ${connection.url}\n`);
        return;
      }
      if (options.stop === true) {
        await stopServer(homeDir);
        return;
      }
      if (options.ensure === true) {
        const connection = await ensureServer({
          homeDir,
          port: options.port,
          idleExit: options.idleExit,
          workspace: options.workspace,
        });
        writeConnection(connection, options.json === true);
        return;
      }
      await runServeForeground({ homeDir, port: options.port, idleExitMs, json: options.json, debugEndpoints: options.debugEndpoints, logLevel: options.logLevel });
    });
}

export async function ensureServer(options: {
  readonly homeDir: string;
  readonly port?: number;
  readonly idleExit?: string;
  readonly workspace?: string;
  readonly signal?: AbortSignal;
}): Promise<ServerConnection> {
  const homeDir = resolve(options.homeDir);
  const workspace = options.workspace === undefined ? undefined : normalize(await realpath(resolve(options.workspace)));
  options.signal?.throwIfAborted();
  const existing = await findReachableServer(homeDir, workspace);
  if (existing !== undefined) return existing;
  const cancellation = new AbortController();
  const signal = options.signal === undefined ? cancellation.signal : AbortSignal.any([options.signal, cancellation.signal]);
  const cancel = () => { cancellation.abort(new Error('Server startup was cancelled')); };
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    return await withEnsureLock(homeDir, async (lease) => {
      const raced = await findReachableServer(homeDir, workspace);
      if (raced !== undefined) return raced;
      const drainDeadline = Date.now() + ENSURE_TIMEOUT_MS;
      while ((await listLiveServerInstances(homeDir)).length > 0) {
        signal.throwIfAborted();
        const recovered = await findReachableServer(homeDir, workspace);
        if (recovered !== undefined) return recovered;
        if (Date.now() >= drainDeadline) {
          throw new Error(`A live Kiki service in this home is still draining or unreachable. Keep its windows open and retry after it stops; no second service was started. See log: ${resolveGlobalLogPath(homeDir)}`);
        }
        await sleep(250, undefined, { signal });
      }
      signal.throwIfAborted();
      const child = spawnDetachedServer({ homeDir, port: options.port, idleExit: options.idleExit ?? '30m' });
      let spawnError: Error | undefined;
      child.on('error', (error: Error) => { spawnError = error; });
      let ready = false;
      try {
        if (child.pid === undefined) throw new Error('The server process could not be started');
        // The child PID protects the pre-registration window if this launcher
        // disappears. Only this ChildProcess is eligible for failure cleanup.
        await lease.transferTo(child.pid);
        const deadline = Date.now() + ENSURE_TIMEOUT_MS;
        let attempt = 0;
        for (;;) {
          signal.throwIfAborted();
          if (spawnError !== undefined) throw spawnError;
          if (child.exitCode !== null || child.signalCode !== null) throw new Error('The server exited during startup');
          const token = await readLocalOwnerToken(homeDir);
          const instance = (await listLiveServerInstances(homeDir)).find((item) => item.pid === child.pid);
          const connection = token === undefined || instance === undefined ? undefined : await probeInstance(instance, token);
          if (connection !== undefined) {
            signal.throwIfAborted();
            ready = true;
            child.unref();
            return connection;
          }
          signal.throwIfAborted();
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) break;
          const delayMs = OWNED_CHILD_PROBE_BACKOFF_MS[Math.min(attempt, OWNED_CHILD_PROBE_BACKOFF_MS.length - 1)]!;
          attempt += 1;
          await sleep(Math.min(delayMs, remainingMs), undefined, { signal });
          signal.throwIfAborted();
          if (Date.now() >= deadline) break;
        }
        throw new Error([
          'Kiki server did not become ready before the startup deadline.',
          `See log: ${resolveGlobalLogPath(homeDir)}`,
          `Check daemon status: kiki doctor --home "${homeDir}"`,
          `Validate configuration: kiki doctor agents --home "${homeDir}"`,
        ].join('\n'));
      } catch (error) {
        if (!ready && !await stopStartingChild(child)) {
          // Keep the child PID lease: cleanup uncertainty cannot authorize a
          // replacement daemon, even before an instance record exists.
          lease.retain();
          throw new Error(`The starting server could not be stopped; its PID lease was retained. See log: ${resolveGlobalLogPath(homeDir)}`, { cause: error });
        }
        throw error;
      }
    }, signal, () => findReachableServer(homeDir, workspace));
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

export async function findReachableServer(
  homeDir: string,
  workspace?: string,
): Promise<ServerConnection | undefined> {
  const token = await readLocalOwnerToken(homeDir);
  if (token === undefined) return undefined;
  const instances = [...await listLiveServerInstances(homeDir)];
  if (workspace !== undefined) {
    instances.sort((a, b) => {
      const aMatch = a.workspaces.some((item) => sameWorkDir(item, workspace));
      const bMatch = b.workspaces.some((item) => sameWorkDir(item, workspace));
      return Number(bMatch) - Number(aMatch) || a.startedAt - b.startedAt;
    });
  }
  for (const instance of instances) {
    const connection = await probeInstance(instance, token);
    if (connection !== undefined) return connection;
  }
  return undefined;
}

class ServerProtocolMismatchError extends Error {
  constructor() { super('A running Kiki server was found but its identity handshake could not be verified; retry or stop and upgrade it before starting another server.'); }
}

async function probeInstance(
  instance: ServerInstanceInfo,
  token: string,
): Promise<ServerConnection | undefined> {
  const url = instanceUrl(instance);
  let identified = false;
  try {
    const response = await fetch(`${url}/api/meta`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
      redirect: 'error',
    });
    if (!response.ok) return undefined;
    const envelope = await readBoundedJsonBody(response, 65536) as {
      readonly code?: number;
      readonly data?: { readonly server_id?: string; readonly server_home_id?: string; readonly server_version?: string; readonly dangerous_bypass_auth?: boolean; readonly build_channel?: string };
    };
    if (envelope.code !== 0 || envelope.data?.server_id !== instance.serverId) return undefined;
    identified = true;
    const handshake = await fetch(`${url}/api/remote-connections/handshake`, {
      headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000), redirect: 'error',
    });
    if (!handshake.ok) throw new ServerProtocolMismatchError();
    const hello = await readBoundedJsonBody(handshake, 8192) as { code: number; data?: { identity: unknown; serverId: string } };
    if (hello.code !== 0 || hello.data?.serverId !== instance.serverId) throw new ServerProtocolMismatchError();
    const parsedIdentity = connectionIdentitySchema.safeParse(hello.data.identity);
    if (!parsedIdentity.success || parsedIdentity.data.homeId !== envelope.data.server_home_id) throw new ServerProtocolMismatchError();
    const identity = parsedIdentity.data;
    return { url, token, serverId: instance.serverId, identity, serverVersion: envelope.data.server_version,
      dangerousBypassAuth: envelope.data.dangerous_bypass_auth, buildChannel: envelope.data.build_channel };
  } catch (error) {
    if (error instanceof ServerProtocolMismatchError) throw error;
    if (identified) throw new ServerProtocolMismatchError();
    return undefined;
  }
}

interface ServeStartOptions {
  readonly homeDir: string;
  readonly port?: number;
  readonly idleExitMs: number;
  readonly debugEndpoints?: boolean;
  readonly logLevel?: ServerLogLevel;
}

export function startServeServer(
  options: ServeStartOptions,
  webAssetsDir = findServerWebAssetsDir(),
  startServerImpl: typeof startServer = startServer,
): Promise<RunningServer> {
  const version = getVersion();
  return startServerImpl({
    host: '127.0.0.1',
    port: options.port,
    homeDir: options.homeDir,
    idleExitMs: options.idleExitMs === 0 ? undefined : options.idleExitMs,
    debugEndpoints: options.debugEndpoints,
    logLevel: options.logLevel,
    serverVersion: version,
    hostIdentity: createKimiCodeHostIdentity(version, { homeDir: options.homeDir }),
    webAssetsDir,
    browserDriverPath: getBrowserDriverFile() ?? undefined,
  });
}

async function runServeForeground(
  options: ServeStartOptions & { readonly json?: boolean },
): Promise<void> {
  const diagnostics = installServerDiagnostics(options.homeDir);
  const running = await startServeServer(options);
  const token = await readLocalOwnerToken(options.homeDir);
  const connection = {
    url: `http://127.0.0.1:${running.port}`,
    token: token!,
    serverId: running.serverId,
  };
  writeConnection(connection, options.json === true);
  diagnostics.record('ready', { serverId: running.serverId });
  const shutdown = (signal: string): void => {
    diagnostics.record('shutdown_signal', { signal });
    void running.close().catch((error: unknown) => {
      diagnostics.record('close_failed', { error: String(error) });
    });
  };
  const interrupt = () => shutdown('SIGINT');
  const terminate = () => shutdown('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  let exitCode = 0;
  try {
    await running.closed;
    const receipt = await running.exitReceipt;
    diagnostics.record('closed', { ...receipt, activeResources: process.getActiveResourcesInfo() });
    if (receipt.callerOutcome !== 'resolved' || receipt.cleanupOutcome !== 'closed') exitCode = 1;
  } catch (error) {
    exitCode = 1;
    diagnostics.record('close_failed', { error: error instanceof Error ? error.message : String(error) });
  } finally {
    diagnostics.stopHeartbeat();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
  // A clean receipt is not process exit. Residual handles must not keep the SEA alive,
  // and a failed receipt must still be observable as a non-zero exit.
  process.exit(exitCode);
}

async function stopServer(homeDir: string): Promise<void> {
  const connection = await findReachableServer(homeDir);
  if (connection === undefined) throw new Error('No reachable Kiki server was found.');
  const response = await fetch(`${connection.url}/api/shutdown`, {
    method: 'POST',
    headers: { authorization: `Bearer ${connection.token}` },
  });
  if (!response.ok) throw new Error(`Kiki server shutdown failed with HTTP ${response.status}.`);
}

function spawnDetachedServer(options: {
  readonly homeDir: string;
  readonly port?: number;
  readonly idleExit: string;
}): ReturnType<typeof spawn> {
  const entryArgs = isSea() ? [] : [...process.execArgv, process.argv[1]!];
  const args = [
    ...entryArgs,
    'serve',
    '--home',
    options.homeDir,
    '--idle-exit',
    options.idleExit,
    '--json',
  ];
  if (options.port !== undefined) args.push('--port', String(options.port));
  const env = mainHeapEnvironment({ ...process.env, KIKI_HOME: options.homeDir });
  for (const name of [
    'KIKI_EXTERNAL_PRINCIPAL_ID',
    'KIKI_EXTERNAL_SESSION_ID',
    'KIKI_EXTERNAL_DELEGATION_TOKEN',
    'KIKI_EXTERNAL_WORKSPACE_PATH',
    'KIKI_EXTERNAL_MODEL_ALIAS',
    'KIKI_EXTERNAL_THINKING_EFFORT',
    'KIKI_EXTERNAL_PERMISSION_MODE',
    'KIKI_EXTERNAL_PERMISSION_CEILING',
    'KIKI_EXTERNAL_SESSION_TITLE',
  ]) delete env[name];
  return spawn(process.execPath, args, {
    detached: true,
    env,
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function stopStartingChild(child: ReturnType<typeof spawn>): Promise<boolean> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return true;
  let exited!: () => void;
  const exit = new Promise<boolean>((resolve) => { exited = () => resolve(true); });
  child.once('exit', exited);
  try {
    if (process.platform === 'win32') {
      // Same tree-termination mechanism as kaos LocalProcess. The PID comes
      // only from this retained ChildProcess, never from a registry peer.
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
      const killed = await new Promise<boolean>((resolve) => {
        killer.once('error', () => resolve(false));
        killer.once('close', (code) => resolve(code === 0));
      });
      if (!killed) return false;
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    }
    if (child.exitCode !== null || child.signalCode !== null) return true;
    return await Promise.race([exit, sleep(2_000).then(() => false)]);
  } finally { child.off('exit', exited); }
}

interface EnsureLease {
  transferTo(pid: number): Promise<void>;
  retain(): void;
}

async function withEnsureLock<T>(homeDir: string, work: (lease: EnsureLease) => Promise<T>, signal: AbortSignal, onWait: () => Promise<T | undefined>): Promise<T> {
  const serverDir = join(homeDir, 'server');
  const lockPath = join(serverDir, 'ensure.lock');
  await mkdir(serverDir, { recursive: true });
  const deadline = Date.now() + 120_000;
  for (;;) {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('This space is still starting or updating. Keep its owner running and retry when it finishes; its lifecycle lock was not removed.');
    let handle;
    try { handle = await open(lockPath, 'wx'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const ready = await onWait();
      signal.throwIfAborted();
      if (ready !== undefined) return ready;
      let info;
      try { info = await stat(lockPath); }
      catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw statError;
      }
      const ownerText = await readFile(lockPath, 'utf8').catch(() => '');
      const parsedOwner = parseEnsureLockContent(ownerText);
      const nowMs = Date.now();
      const mtimeAgeMs = Math.max(0, nowMs - info.mtimeMs);
      let stale = false;
      if (parsedOwner === null) {
        stale = mtimeAgeMs >= ENSURE_LOCK_STALE_MS;
      } else {
        let ownerAlive = true;
        try { process.kill(parsedOwner.pid, 0); }
        catch (probeError) { ownerAlive = (probeError as NodeJS.ErrnoException).code !== 'ESRCH'; }
        if (!ownerAlive) {
          stale = true;
        } else if (!parsedOwner.legacy && parsedOwner.processStartId !== undefined) {
          const liveStartId = await readProcessStartId(parsedOwner.pid).catch(() => undefined);
          if (liveStartId !== undefined && liveStartId !== parsedOwner.processStartId) stale = true;
        }
        if (!stale) {
          const payloadAgeMs = !parsedOwner.legacy && nowMs >= parsedOwner.startedAtMs ? nowMs - parsedOwner.startedAtMs : 0;
          if (Math.max(mtimeAgeMs, payloadAgeMs) >= ENSURE_LOCK_HARD_STALE_MS) stale = true;
        }
      }
      if (stale && await readFile(lockPath, 'utf8').catch(() => '') === ownerText) {
        await unlink(lockPath).catch(() => {});
      } else { await sleep(100, undefined, { signal }); }
      continue;
    }
    let owner = await createEnsureLockString(process.pid);
    let release = true;
    try {
      await handle.writeFile(owner);
      await handle.sync().catch(() => {});
      await handle.close();
      return await work({
        async transferTo(pid) {
          if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('The starting server has no valid PID');
          if (await readFile(lockPath, 'utf8') !== owner) throw new Error('The service startup lease changed ownership');
          const nextOwner = await createEnsureLockString(pid);
          const lease = await open(lockPath, 'r+');
          try {
            await lease.truncate(0);
            await lease.write(nextOwner, 0, 'utf8');
            await lease.sync().catch(() => {});
            owner = nextOwner;
          } finally { await lease.close(); }
        },
        retain() { release = false; },
      });
    } finally {
      await handle.close().catch(() => {});
      if (release && await readFile(lockPath, 'utf8').catch(() => '') === owner) await unlink(lockPath).catch(() => {});
    }
  }
}

function instanceUrl(instance: ServerInstanceInfo): string {
  const host = instance.host.includes(':') ? `[${instance.host}]` : instance.host;
  return `http://${host}:${instance.port}`;
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid port.');
  return port;
}

export function parseDuration(value: string): number {
  const match = /^(\d+)(ms|s|m|h)$/.exec(value);
  if (match === null) throw new Error('Invalid duration.');
  const amount = Number(match[1]);
  const scale = match[2] === 'ms' ? 1 : match[2] === 's' ? 1_000 : match[2] === 'm' ? 60_000 : 3_600_000;
  return amount * scale;
}

function writeConnection(connection: ServerConnection, json: boolean): void {
  process.stdout.write(json
    ? `${JSON.stringify(connection)}\n`
    : `Kiki server: ${connection.url}\n`);
}
