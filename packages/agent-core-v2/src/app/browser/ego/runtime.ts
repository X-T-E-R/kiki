import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { isAbsolute, join } from 'pathe';

import type { ILogger } from '#/_base/log/log';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { HostFsError, OsFsErrors } from '#/os/interface/hostFsErrors';
import type { IHostProcessService } from '#/os/interface/hostProcess';
import type { BrowserTab } from '#/app/browser/browser';
import type { BrowserResolvedConnection } from '#/app/browser/browserConfig';
import { BrowserError } from '#/app/browser/errors';

import { egoChildNames, egoFileExists, egoPathDelimiter, egoPathHits, readEgoUninstallRecords, readRegisteredEgoPath } from './hints';
import { readEgoStream, runEgoDetectionCommand, type EgoDetectionOutput } from './process';
import {
  EGO_CLEANUP_TIMEOUT_MS, EGO_NAME_IN_USE, EGO_READY_MARKER, EGO_RUN_TIMEOUT_ENV, EGO_RUN_TIMEOUT_MS,
  EGO_SDK_ENV, EGO_SPACE_FILE, EGO_USER_IN_CONTROL, classifyEgoCheck, egoSpaceName, extractEgoDiagnostic,
  resolveEgoCli, type EgoCliResolution,
} from './resolveCli';
import {
  FINISH, OWNED, PAGE, PRELUDE, REFUSED, TABS, egoCleanupScript,
  egoNumericSpaceId, egoPrelude, egoProgram, type EgoBound,
} from './script';
import {
  copyRemoteShots, egoFileUrl, remoteEgoJoin, removeRemoteTree, resolveRemoteEgoCli,
  type RemoteEgoHost,
} from './remoteSsh';
import { analyzeEgoScriptBindings, type EgoScriptBindingAnalysis } from './scriptBindings';

export {
  EGO_CLEANUP_TIMEOUT_MS, EGO_RUN_TIMEOUT_ENV, EGO_RUN_TIMEOUT_MS, analyzeEgoScriptBindings,
  egoCleanupScript, egoNumericSpaceId, egoPrelude, egoProgram, type EgoBound, type EgoScriptBindingAnalysis,
};

export interface EgoSpaceBinding {
  readonly connectionId: string;
  readonly targetKey?: string;
  readonly spaceId?: string;
  readonly name: string;
  readonly ownedSpaceIds?: readonly number[];
}

export function egoTargetKey(connection: BrowserResolvedConnection): string | undefined {
  if (connection.type !== 'ego-lite') return undefined;
  const sshHost = connection.sshHost?.trim() ?? '';
  const serverName = connection.serverName?.trim() ?? '';
  if (sshHost !== '') return `ssh:${sshHost}\0${serverName}`;
  if (serverName !== '') return `local\0${serverName}`;
  return undefined;
}

export interface EgoRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly aborted: boolean;
  readonly scriptPath: string;
  readonly argv: readonly string[];
}

const EGO_PROBE_TIMEOUT_MS = 5_000;
const EGO_REMOTE_PROBE_TIMEOUT_MS = 15_000;
const EGO_KILL_WAIT_GRACE_MS = 3_000;

export class EgoProbeTimeoutError extends BrowserError {
  constructor(message: string) {
    super('browser.execution_failed', message);
  }
}

export class EgoRunTimeoutError extends BrowserError {
  constructor(message: string) {
    super('browser.execution_failed', message);
    this.name = 'EgoRunTimeoutError';
  }
}

const fileTails = new Map<string, Promise<unknown>>();

function withFile<T>(file: string, body: () => Promise<T>): Promise<T> {
  const previous = fileTails.get(file) ?? Promise.resolve();
  const run = previous.then(body, body);
  fileTails.set(file, run.then(() => undefined, () => undefined));
  return run;
}

export function egoReadyScript(): string {
  return `console.log(${JSON.stringify(EGO_READY_MARKER)});\n`;
}

export function egoImportArg(file: string, platform?: NodeJS.Platform): string {
  const url = platform === undefined ? pathToFileURL(file).href : egoFileUrl(file, platform);
  const escaped = url.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
  return `await import('${escaped}')`;
}

export function egoArgv(serverName: string | undefined, file: string, sdkPath?: string, platform?: NodeJS.Platform): string[] {
  const args: string[] = [];
  if (serverName !== undefined && serverName !== '') args.push('--ego-server-name', serverName);
  if (sdkPath !== undefined) args.push('--sdk-path', sdkPath);
  args.push('nodejs', '-e', egoImportArg(file, platform));
  return args;
}

interface ParsedLine { readonly spaceId?: string; readonly name?: string; readonly closed?: boolean; readonly label?: string }

function parseMarker(text: string, marker: string): ParsedLine | undefined {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(marker));
  if (line === undefined) return undefined;
  try {
    const value = JSON.parse(line.slice(marker.length)) as { spaceId?: unknown; name?: unknown; closed?: unknown; label?: unknown };
    const spaceId = typeof value.spaceId === 'number' && Number.isSafeInteger(value.spaceId) && value.spaceId >= 0
      ? String(value.spaceId)
      : typeof value.spaceId === 'string' && value.spaceId !== '' ? value.spaceId : undefined;
    return {
      spaceId,
      name: typeof value.name === 'string' ? value.name : undefined,
      closed: value.closed === true ? true : undefined,
      label: typeof value.label === 'string' ? value.label : undefined,
    };
  } catch {
    return undefined;
  }
}

function parseOwnedMarker(text: string): readonly number[] {
  const lines = text.split(/\r?\n/).filter((item) => item.startsWith(OWNED));
  const line = lines.at(-1);
  if (line === undefined) return [];
  try {
    const value = JSON.parse(line.slice(OWNED.length)) as { spaceIds?: unknown };
    if (!Array.isArray(value.spaceIds)) return [];
    const ids = value.spaceIds
      .map((item) => egoNumericSpaceId(item))
      .filter((item): item is number => item !== undefined);
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

export function egoOutputFlags(output: string): { readonly nameInUse: boolean; readonly userInControl: boolean; readonly sdkRejected: boolean } {
  return {
    nameInUse: output.includes(EGO_NAME_IN_USE),
    userInControl: output.includes(EGO_USER_IN_CONTROL),
    sdkRejected: /(?:^|\s)--sdk-path\b|unknown option|unrecognized option|KIKI_EGO_SDK_REJECT/i.test(output),
  };
}

function spaceFile(sessionDir: string): string {
  return join(sessionDir, EGO_SPACE_FILE);
}

function isMissingFile(error: unknown): boolean {
  return error instanceof HostFsError && error.code === OsFsErrors.codes.OS_FS_NOT_FOUND;
}

function normalizeSpaces(parsed: unknown): Record<string, EgoSpaceBinding> | undefined {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const normalized: Record<string, EgoSpaceBinding> = {};
  for (const [key, raw] of Object.entries(parsed)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry['connectionId'] !== 'string' || typeof entry['name'] !== 'string') continue;
    const spaceId = typeof entry['spaceId'] === 'number' && Number.isSafeInteger(entry['spaceId']) && entry['spaceId'] >= 0
      ? String(entry['spaceId'])
      : typeof entry['spaceId'] === 'string' && entry['spaceId'] !== '' ? entry['spaceId'] : undefined;
    const ownedRaw = Array.isArray(entry['ownedSpaceIds'])
      ? entry['ownedSpaceIds'].map((id) => egoNumericSpaceId(id)).filter((id): id is number => id !== undefined)
      : [];
    const ownedSpaceIds = ownedRaw.length > 0 ? [...new Set(ownedRaw)] : undefined;
    const targetKey = typeof entry['targetKey'] === 'string' && entry['targetKey'] !== '' ? entry['targetKey'] : undefined;
    normalized[key] = { connectionId: entry['connectionId'], targetKey, name: entry['name'], spaceId, ownedSpaceIds };
  }
  return normalized;
}

function parseSpaces(text: string): Record<string, EgoSpaceBinding> | undefined {
  try {
    return normalizeSpaces(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function atomicReplace(files: IHostFileSystem): (path: string, data: string) => Promise<void> {
  if (files.replaceText === undefined) {
    throw new BrowserError('browser.execution_failed', 'Ego Lite space bindings need a host filesystem with atomic replace');
  }
  return files.replaceText.bind(files);
}

async function preserveCorruptSpaces(files: IHostFileSystem, file: string, text: string, log: Pick<ILogger, 'warn'> | undefined): Promise<void> {
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
  const backup = `${file}.corrupt-${digest}`;
  try {
    if (await files.readText(backup) === text) return;
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  await atomicReplace(files)(backup, text);
  log?.warn('Ego Lite space bindings file is corrupt; preserved a backup before rewriting it', { path: file, backup });
}

async function readSpaces(files: IHostFileSystem, sessionDir: string, log: Pick<ILogger, 'warn'> | undefined): Promise<Record<string, EgoSpaceBinding>> {
  const file = spaceFile(sessionDir);
  let text: string;
  try {
    text = await files.readText(file);
  } catch (error) {
    if (isMissingFile(error)) return {};
    throw error;
  }
  const spaces = parseSpaces(text);
  if (spaces !== undefined) return spaces;
  await preserveCorruptSpaces(files, file, text, log);
  return {};
}

async function writeSpaces(files: IHostFileSystem, sessionDir: string, value: Record<string, EgoSpaceBinding>): Promise<void> {
  const replace = atomicReplace(files);
  await files.mkdir(sessionDir, { recursive: true });
  await replace(spaceFile(sessionDir), `${JSON.stringify(value)}\n`);
}

function normalizedTargetKey(binding: Pick<EgoSpaceBinding, 'targetKey'> | undefined): string {
  return binding?.targetKey ?? 'local';
}

function sameLease(current: EgoSpaceBinding | undefined, started: EgoSpaceBinding): current is EgoSpaceBinding {
  return current !== undefined
    && current.connectionId === started.connectionId
    && normalizedTargetKey(current) === normalizedTargetKey(started)
    && current.name === started.name
    && (current.spaceId ?? undefined) === (started.spaceId ?? undefined);
}

function mergeSignals(...signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((item): item is AbortSignal => item !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return AbortSignal.any(present);
}

async function listShots(files: IHostFileSystem, directory: string): Promise<readonly string[]> {
  try {
    const entries = await files.readdir(directory);
    return entries
      .filter((entry) => entry.isFile && /\.(?:png|jpe?g)$/i.test(entry.name))
      .map((entry) => join(directory, entry.name));
  } catch {
    return [];
  }
}

export class EgoBrowserRuntime {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly agentStops = new Map<string, AbortController>();

  constructor(
    private readonly processes: IHostProcessService,
    private readonly files: IHostFileSystem,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly log?: Pick<ILogger, 'warn'>,
    private readonly resolveRemoteHost?: (sshHost: string, signal?: AbortSignal) => Promise<RemoteEgoHost>,
  ) {}

  private remoteSshHost(connection: BrowserResolvedConnection | undefined): string | undefined {
    if (connection?.type !== 'ego-lite') return undefined;
    const trimmed = connection.sshHost?.trim();
    return trimmed !== undefined && trimmed !== '' ? trimmed : undefined;
  }

  private async connectRemote(sshHost: string, signal?: AbortSignal): Promise<RemoteEgoHost> {
    if (this.resolveRemoteHost === undefined) {
      throw new BrowserError('browser.unsupported', 'Remote SSH Ego Lite requires the SSH host service');
    }
    return this.resolveRemoteHost(sshHost, signal);
  }

  arm(connectionId: string): void {
    const current = this.agentStops.get(connectionId);
    if (current === undefined || current.signal.aborted) this.agentStops.set(connectionId, new AbortController());
  }

  abort(connectionId: string): void {
    const reason = new BrowserError('browser.disconnected', 'Ego Lite connection was disconnected');
    const current = this.agentStops.get(connectionId);
    if (current === undefined) {
      const stopped = new AbortController();
      stopped.abort(reason);
      this.agentStops.set(connectionId, stopped);
      return;
    }
    current.abort(reason);
  }

  private agentStop(connectionId: string): AbortSignal {
    const current = this.agentStops.get(connectionId);
    if (current === undefined) {
      const created = new AbortController();
      this.agentStops.set(connectionId, created);
      return created.signal;
    }
    if (current.signal.aborted) throw new BrowserError('browser.disconnected', 'Ego Lite connection is disconnected');
    return current.signal;
  }

  private resolveRunTimeoutMs(explicit?: number): number {
    if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
    const raw = this.env[EGO_RUN_TIMEOUT_ENV]?.trim();
    if (raw !== undefined && /^\d+$/.test(raw)) {
      const parsed = Number(raw);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
    return EGO_RUN_TIMEOUT_MS;
  }

  async resolve(connection: BrowserResolvedConnection | undefined, signal?: AbortSignal): Promise<EgoCliResolution> {
    const sshHost = this.remoteSshHost(connection);
    if (sshHost !== undefined) {
      const host = await this.connectRemote(sshHost, signal);
      return resolveRemoteEgoCli(host, connection?.type === 'ego-lite' ? connection.cliPath : undefined, signal);
    }
    const exists = async (file: string): Promise<boolean> => {
      signal?.throwIfAborted();
      const found = await egoFileExists(this.files, file);
      signal?.throwIfAborted();
      return found;
    };
    const cliPath = connection?.type === 'ego-lite' ? connection.cliPath?.trim() : undefined;
    if (cliPath !== undefined && cliPath !== '' && isAbsolute(cliPath) && await exists(cliPath)) {
      return { kind: 'found', path: cliPath };
    }
    const [recordsResult, registeredResult] = await Promise.allSettled([
      readEgoUninstallRecords(this.processes, this.platform, signal),
      readRegisteredEgoPath(this.processes, this.env, this.platform, signal),
    ]);
    if (recordsResult.status === 'rejected') throw recordsResult.reason;
    if (registeredResult.status === 'rejected') throw registeredResult.reason;
    const records = recordsResult.value;
    const registered = registeredResult.value;
    signal?.throwIfAborted();
    const pathEnv = [registered, this.env['PATH']].filter((part): part is string => part !== undefined && part.trim() !== '').join(egoPathDelimiter(this.platform));
    const pathHits = await egoPathHits(pathEnv === '' ? undefined : pathEnv, exists, this.platform);
    const syncExists = new Map<string, boolean>();
    const remember = async (file: string): Promise<boolean> => {
      const known = syncExists.get(file);
      if (known !== undefined) return known;
      const found = await exists(file);
      syncExists.set(file, found);
      return found;
    };
    const locations = [...new Set(records.map((record) => record.installLocation))];
    for (const location of locations) {
      for (const child of await egoChildNames(this.files, location)) {
        await remember(join(location, child, 'ego-browser.exe'));
      }
      for (const record of records) {
        if (record.installLocation === location && record.displayVersion !== undefined) await remember(join(location, record.displayVersion, 'ego-browser.exe'));
      }
    }
    if (cliPath !== undefined) await remember(cliPath);
    for (const hit of pathHits) syncExists.set(hit, true);
    const children = new Map<string, string[]>();
    for (const location of locations) children.set(location, [...await egoChildNames(this.files, location)]);
    return resolveEgoCli({
      cliPath,
      exists: (file) => syncExists.get(file) === true,
      children: (directory) => children.get(directory) ?? [],
      records,
      pathHits,
    });
  }

  async readBinding(sessionDir: string, agentId: string): Promise<EgoSpaceBinding | undefined> {
    try {
      return (await readSpaces(this.files, sessionDir, this.log))[agentId];
    } catch {
      return undefined;
    }
  }

  private async updateSpace(
    sessionDir: string,
    agentId: string,
    started: EgoSpaceBinding,
    spaceId: string | undefined,
    createdOwned: readonly number[],
    connectionId: string,
  ): Promise<void> {
    await withFile(spaceFile(sessionDir), async () => {
      const all = await readSpaces(this.files, sessionDir, this.log);
      const current = all[agentId];
      const retargeted = current !== undefined
        && started.spaceId === undefined
        && (current.connectionId !== started.connectionId || normalizedTargetKey(current) !== normalizedTargetKey(started));
      if (current === undefined) {
        if (started.spaceId !== undefined) return;
      } else if (!retargeted && !sameLease(current, started)) return;
      const nextSpaceId = spaceId ?? (retargeted ? undefined : current?.spaceId);
      const baseOwned = retargeted ? [] : (current?.ownedSpaceIds ?? []);
      const mergedOwned = [...new Set([...baseOwned, ...createdOwned])];
      const ownedSpaceIds = mergedOwned.length > 0 ? mergedOwned : undefined;
      if (nextSpaceId === undefined && ownedSpaceIds === undefined) return;
      all[agentId] = {
        connectionId: retargeted ? connectionId : (current?.connectionId ?? connectionId),
        ...(started.targetKey === undefined ? {} : { targetKey: started.targetKey }),
        name: started.name,
        spaceId: nextSpaceId,
        ownedSpaceIds,
      };
      await writeSpaces(this.files, sessionDir, all);
    });
  }

  private async deleteIfStarted(sessionDir: string, agentId: string, started: EgoSpaceBinding, writtenSpaceId: string | undefined): Promise<void> {
    await withFile(spaceFile(sessionDir), async () => {
      const all = await readSpaces(this.files, sessionDir, this.log);
      const current = all[agentId];
      const expected = writtenSpaceId ?? started.spaceId;
      const owned = current !== undefined
        && current.connectionId === started.connectionId
        && normalizedTargetKey(current) === normalizedTargetKey(started)
        && current.name === started.name
        && (current.spaceId ?? undefined) === (expected ?? undefined);
      if (!owned) return;
      const closedNumeric = egoNumericSpaceId(expected);
      const remaining = (current.ownedSpaceIds ?? []).filter((id) => id !== closedNumeric);
      if (remaining.length > 0) {
        all[agentId] = { connectionId: current.connectionId, targetKey: current.targetKey, name: current.name, ownedSpaceIds: remaining };
      } else {
        delete all[agentId];
      }
      await writeSpaces(this.files, sessionDir, all);
    });
  }

  private async reconcileAgentLease(
    sessionDir: string,
    agentId: string,
    started: EgoSpaceBinding,
    aliveIds: readonly number[],
  ): Promise<void> {
    await withFile(spaceFile(sessionDir), async () => {
      const all = await readSpaces(this.files, sessionDir, this.log);
      const current = all[agentId];
      if (!sameLease(current, started)) return;
      const aliveSet = new Set(aliveIds);
      const currentPrimary = egoNumericSpaceId(current.spaceId);
      const nextPrimary = currentPrimary !== undefined && aliveSet.has(currentPrimary) ? String(currentPrimary) : undefined;
      const remainingOwned = (current.ownedSpaceIds ?? []).filter((id) => aliveSet.has(id));
      const ownedSpaceIds = remainingOwned.length > 0 ? remainingOwned : undefined;
      if (nextPrimary === undefined && ownedSpaceIds === undefined) {
        delete all[agentId];
      } else {
        all[agentId] = {
          connectionId: current.connectionId,
          targetKey: current.targetKey,
          name: current.name,
          spaceId: nextPrimary,
          ownedSpaceIds,
        };
      }
      await writeSpaces(this.files, sessionDir, all);
    });
  }

  private lock<T>(key: string, body: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const run = previous.then(body, body);
    this.tails.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  private async sdkPath(): Promise<string | undefined> {
    const value = this.env[EGO_SDK_ENV];
    if (value === undefined || value.trim() === '') return undefined;
    return await egoFileExists(this.files, value) ? value : undefined;
  }

  private async spawnOn(
    processes: IHostProcessService,
    platform: NodeJS.Platform,
    cli: string,
    args: readonly string[],
    signal?: AbortSignal,
    output: EgoDetectionOutput = { stdout: [], stderr: [] },
    exitTracker?: { exitConfirmed: boolean },
  ): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string; readonly aborted: boolean }> {
    signal?.throwIfAborted();
    const child = await processes.spawn(cli, args, {
      shell: false,
      windowsHide: true,
      ownedProcessTree: true,
      ownedProcessLifetime: platform === 'win32' && process.platform === 'win32' ? 'owner' : undefined,
    });
    const stdoutPromise = readEgoStream(child.stdout, output.stdout);
    const stderrPromise = readEgoStream(child.stderr, output.stderr);
    (child.stdin as { end?: () => void } | undefined)?.end?.();
    let cleanup: Promise<void> | undefined;
    let stop: (() => void) | undefined;
    let exited = false;
    const waitPromise = child.wait();
    const waitTracked = waitPromise.then(
      () => { exited = true; },
      () => { exited = true; },
    );
    const work = Promise.all([waitPromise, stdoutPromise, stderrPromise]);
    stdoutPromise.catch(() => {});
    stderrPromise.catch(() => {});
    waitPromise.catch(() => {});
    work.catch(() => {});
    const cancelled = signal === undefined ? undefined : new Promise<never>((_resolve, reject) => {
      stop = () => {
        cleanup ??= (async () => {
          try {
            await child.kill();
          } catch {}
          if (exitTracker !== undefined) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const settled = await Promise.race([
              waitTracked.then(() => true),
              new Promise<boolean>((resolve) => {
                timer = setTimeout(() => resolve(false), EGO_KILL_WAIT_GRACE_MS);
                timer.unref?.();
              }),
            ]);
            if (timer !== undefined) clearTimeout(timer);
            if (!settled) exitTracker.exitConfirmed = false;
          }
          await child.dispose();
        })();
        void cleanup.then(() => {
          reject(signal.reason ?? new BrowserError('browser.execution_failed', 'Ego Lite script was cancelled'));
        }, reject);
      };
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
    try {
      const [code, stdout, stderr] = await (cancelled === undefined ? work : Promise.race([work, cancelled]));
      signal?.throwIfAborted();
      return { code, stdout, stderr, aborted: false };
    } catch (error) {
      if (signal?.aborted === true && cleanup !== undefined) {
        await cleanup;
        throw signal.reason ?? error;
      }
      throw error;
    } finally {
      if (stop !== undefined) signal?.removeEventListener('abort', stop);
      if (cleanup !== undefined) await cleanup;
      else await child.dispose();
      if (exitTracker !== undefined && !exited) {
        exitTracker.exitConfirmed = false;
      }
    }
  }

  private async writeProgramOn(files: IHostFileSystem, directory: string, source: string, subdir = 'ego-scripts'): Promise<string> {
    const folder = join(directory, subdir);
    await files.mkdir(folder, { recursive: true });
    const file = join(folder, `${randomUUID()}.mjs`);
    await files.writeText(file, source);
    return file;
  }

  private async runOn(
    target: {
      readonly files: IHostFileSystem;
      readonly processes: IHostProcessService;
      readonly platform: NodeJS.Platform;
      readonly remote: boolean;
      readonly scriptSubdir?: string;
      readonly exitTracker?: { exitConfirmed: boolean };
    },
    cli: string,
    connection: BrowserResolvedConnection,
    directory: string,
    source: string,
    signal?: AbortSignal,
    detectionOutput?: EgoDetectionOutput,
    removeScript = detectionOutput !== undefined,
    capturedOutput?: EgoDetectionOutput,
  ): Promise<EgoRunResult> {
    const exitTracker = target.exitTracker ?? (target.remote ? { exitConfirmed: true } : undefined);
    const scriptPath = await this.writeProgramOn(target.files, directory, source, target.scriptSubdir);
    const cleanupScript = async (): Promise<void> => {
      if (!removeScript) return;
      if (target.remote && exitTracker?.exitConfirmed === false) {
        this.log?.warn('Skipped remote Ego script cleanup because remote process did not confirm exit', { path: scriptPath });
        return;
      }
      try {
        await target.files.remove(scriptPath);
      } catch {
        if (!target.remote) throw new BrowserError('browser.execution_failed', `Failed to remove Ego Lite script ${scriptPath}`);
      }
    };
    try {
      const sdk = target.remote ? undefined : await this.sdkPath();
      const serverName = connection.type === 'ego-lite' ? connection.serverName : undefined;
      const targetPlatform = target.remote ? target.platform : undefined;
      const execute = async (args: readonly string[]) => detectionOutput !== undefined && !target.remote
        ? { ...await runEgoDetectionCommand(target.processes, cli, args, signal, detectionOutput), aborted: false }
        : this.spawnOn(target.processes, target.platform, cli, args, signal, detectionOutput ?? capturedOutput, exitTracker);
      let argv = egoArgv(serverName, scriptPath, sdk, targetPlatform);
      let outcome = await execute(argv);
      const first = `${outcome.stdout}\n${outcome.stderr}`;
      const flags = egoOutputFlags(first);
      if (!outcome.aborted && sdk !== undefined && outcome.code !== 0 && flags.sdkRejected && !flags.nameInUse && !flags.userInControl && parseMarker(first, PRELUDE) === undefined) {
        argv = egoArgv(serverName, scriptPath, undefined, targetPlatform);
        if (detectionOutput !== undefined) {
          detectionOutput.stdout.length = 0;
          detectionOutput.stderr.length = 0;
        }
        if (capturedOutput !== undefined) {
          capturedOutput.stdout.length = 0;
          capturedOutput.stderr.length = 0;
        }
        outcome = await execute(argv);
      }
      await cleanupScript();
      return { ...outcome, scriptPath, argv };
    } catch (error) {
      if (signal?.aborted === true && error === signal.reason) {
        await cleanupScript();
      }
      throw error;
    }
  }

  async run(
    cli: string,
    connection: BrowserResolvedConnection,
    directory: string,
    source: string,
    signal?: AbortSignal,
    detectionOutput?: EgoDetectionOutput,
    removeScript = detectionOutput !== undefined,
    capturedOutput?: EgoDetectionOutput,
  ): Promise<EgoRunResult> {
    return this.runOn(
      { files: this.files, processes: this.processes, platform: this.platform, remote: false },
      cli,
      connection,
      directory,
      source,
      signal,
      detectionOutput,
      removeScript,
      capturedOutput,
    );
  }

  async probe(connection: BrowserResolvedConnection, callerSignal?: AbortSignal): Promise<{ readonly resolution: EgoCliResolution; readonly output: string; readonly kind: 'ready' | 'onboarding' | 'not_ready' | 'missing' | 'choose' }> {
    const sshHost = this.remoteSshHost(connection);
    const probeTimeoutMs = sshHost !== undefined ? EGO_REMOTE_PROBE_TIMEOUT_MS : EGO_PROBE_TIMEOUT_MS;
    const deadline = new AbortController();
    const timeoutError = new EgoProbeTimeoutError(`Ego Lite probe timed out after ${String(probeTimeoutMs)}ms; check that the browser is started and onboarding is complete, then retry.`);
    const captured: EgoDetectionOutput = { stdout: [], stderr: [] };
    const timer = setTimeout(() => deadline.abort(timeoutError), probeTimeoutMs);
    timer.unref?.();
    const signal = mergeSignals(callerSignal, deadline.signal) ?? deadline.signal;
    try {
      if (sshHost !== undefined) {
        const host = await this.connectRemote(sshHost, signal);
        const resolution = await resolveRemoteEgoCli(host, connection.type === 'ego-lite' ? connection.cliPath : undefined, signal);
        signal.throwIfAborted();
        if (resolution.kind !== 'found') return { resolution, output: '', kind: resolution.kind };
        const remoteRunDir = remoteEgoJoin(host.homeDir, '.kiki', 'tmp', 'remote-ego', randomUUID());
        const exitTracker = { exitConfirmed: true };
        try {
          const result = await this.runOn(
            { files: host.files, processes: host.processes, platform: host.platform, remote: true, scriptSubdir: 'scripts', exitTracker },
            resolution.path,
            connection,
            remoteRunDir,
            egoReadyScript(),
            signal,
            captured,
            true,
          );
          signal.throwIfAborted();
          const output = `${result.stdout}\n${result.stderr}`;
          if (result.aborted) throw callerSignal?.reason ?? deadline.signal.reason ?? new BrowserError('browser.execution_failed', 'Ego Lite check was cancelled');
          return { resolution, output, kind: classifyEgoCheck(output) };
        } finally {
          if (exitTracker.exitConfirmed) {
            await removeRemoteTree(host.files, remoteRunDir);
          } else {
            this.log?.warn('Skipped remote Ego probe scratch cleanup because remote process did not confirm exit', { sshHost: host.sshHost, path: remoteRunDir });
          }
        }
      }
      const resolution = await this.resolve(connection, signal);
      signal.throwIfAborted();
      if (resolution.kind !== 'found') return { resolution, output: '', kind: resolution.kind };
      const directory = join(tmpdir(), 'kiki-ego');
      const result = await this.run(resolution.path, connection, directory, egoReadyScript(), signal, captured, true);
      signal.throwIfAborted();
      const output = `${result.stdout}\n${result.stderr}`;
      if (result.aborted) throw callerSignal?.reason ?? deadline.signal.reason ?? new BrowserError('browser.execution_failed', 'Ego Lite check was cancelled');
      return { resolution, output, kind: classifyEgoCheck(output) };
    } catch (error) {
      if (error === signal.reason && error instanceof EgoProbeTimeoutError) {
        const diagnostic = extractEgoDiagnostic(`${Buffer.concat(captured.stdout).toString('utf8')}\n${Buffer.concat(captured.stderr).toString('utf8')}`);
        if (diagnostic !== undefined) error.message = `${error.message.replace(/\.$/, '')}: ${diagnostic}`;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async runAgent(input: {
    readonly connection: BrowserResolvedConnection;
    readonly sessionDir: string;
    readonly sessionId: string;
    readonly agentId: string;
    readonly label?: string;
    readonly url?: string;
    readonly body: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<{ readonly result: EgoRunResult; readonly binding: EgoSpaceBinding; readonly tabs?: readonly BrowserTab[]; readonly pageLabel?: string; readonly refused: boolean; readonly shots: readonly string[] }> {
    const sshHost = this.remoteSshHost(input.connection);
    const remoteHost = sshHost === undefined ? undefined : await this.connectRemote(sshHost, input.signal);
    const resolution = remoteHost === undefined
      ? await this.resolve(input.connection, input.signal)
      : await resolveRemoteEgoCli(remoteHost, input.connection.type === 'ego-lite' ? input.connection.cliPath : undefined, input.signal);
    if (resolution.kind === 'missing') throw new BrowserError('browser.disconnected', 'Ego Lite is not installed');
    if (resolution.kind === 'choose') throw new BrowserError('browser.requires_action', 'Choose one Ego Lite CLI path');
    const name = egoSpaceName(input.sessionId, input.agentId);
    const targetKey = egoTargetKey(input.connection);
    const stop = this.agentStop(input.connection.id);
    const key = `${input.connection.id}\0${input.sessionDir}\0${input.agentId}`;
    return this.lock(key, async () => {
      input.signal?.throwIfAborted();
      if (stop.aborted) throw stop.reason ?? new BrowserError('browser.disconnected', 'Ego Lite connection is disconnected');
      const existing = await this.readBinding(input.sessionDir, input.agentId);
      const expectedTarget = targetKey ?? 'local';
      const started: EgoSpaceBinding = existing !== undefined
        && existing.connectionId === input.connection.id
        && normalizedTargetKey(existing) === expectedTarget
        ? (targetKey === undefined ? existing : { ...existing, targetKey })
        : { connectionId: input.connection.id, ...(targetKey === undefined ? {} : { targetKey }), name };
      return this.lock(`${input.connection.id}\0${expectedTarget}\0space\0${started.spaceId ?? started.name}`, async () => {
        input.signal?.throwIfAborted();
        if (stop.aborted) throw stop.reason ?? new BrowserError('browser.disconnected', 'Ego Lite connection is disconnected');
        const numericSpaceId = egoNumericSpaceId(started.spaceId);
        const bound: EgoBound = {
          spaceId: numericSpaceId,
          name: started.name,
          label: input.label !== undefined && input.label !== '' ? input.label : undefined,
          profileId: input.connection.type === 'ego-lite' ? input.connection.profileId : undefined,
          connectionId: input.connection.id,
          url: input.url,
        };
        const runId = randomUUID();
        const localShotDir = join(input.sessionDir, 'ego-shots', runId);
        await this.files.mkdir(localShotDir, { recursive: true });
        const remoteRunDir = remoteHost === undefined ? undefined : remoteEgoJoin(remoteHost.homeDir, '.kiki', 'tmp', 'remote-ego', runId);
        const remoteShotDir = remoteRunDir === undefined ? undefined : remoteEgoJoin(remoteRunDir, 'shots');
        if (remoteHost !== undefined && remoteShotDir !== undefined) {
          await remoteHost.files.mkdir(remoteShotDir, { recursive: true });
        }
        const scriptShotDir = remoteShotDir ?? localShotDir;
        const timeoutMs = this.resolveRunTimeoutMs(input.timeoutMs);
        const deadline = new AbortController();
        const timeoutError = new EgoRunTimeoutError(`Ego Lite script timed out after ${String(timeoutMs)}ms`);
        const captured: EgoDetectionOutput = { stdout: [], stderr: [] };
        const timer = setTimeout(() => deadline.abort(timeoutError), timeoutMs);
        timer.unref?.();
        const execSignal = mergeSignals(input.signal, stop, deadline.signal);
        const exitTracker = { exitConfirmed: true };
        let result: EgoRunResult;
        let shots: readonly string[] = [];
        try {
          result = remoteHost !== undefined && remoteRunDir !== undefined
            ? await this.runOn(
              { files: remoteHost.files, processes: remoteHost.processes, platform: remoteHost.platform, remote: true, scriptSubdir: 'scripts', exitTracker },
              resolution.path,
              input.connection,
              remoteRunDir,
              egoProgram(bound, input.body, scriptShotDir),
              execSignal,
              undefined,
              false,
              captured,
            )
            : await this.run(
              resolution.path,
              input.connection,
              input.sessionDir,
              egoProgram(bound, input.body, scriptShotDir),
              execSignal,
              undefined,
              false,
              captured,
            );
          if (remoteHost !== undefined && remoteShotDir !== undefined && !result.aborted) {
            shots = await copyRemoteShots(remoteHost.files, remoteShotDir, this.files, localShotDir, execSignal);
          }
        } catch (error) {
          if (error === timeoutError) {
            const diagnostic = extractEgoDiagnostic(`${Buffer.concat(captured.stdout).toString('utf8')}\n${Buffer.concat(captured.stderr).toString('utf8')}`);
            if (diagnostic !== undefined) timeoutError.message = `${timeoutError.message}: ${diagnostic}`;
          }
          throw error;
        } finally {
          clearTimeout(timer);
          if (remoteHost !== undefined && remoteRunDir !== undefined) {
            if (exitTracker.exitConfirmed) {
              await removeRemoteTree(remoteHost.files, remoteRunDir);
            } else {
              this.log?.warn('Skipped remote Ego scratch cleanup because remote process did not confirm exit', { sshHost: remoteHost.sshHost, path: remoteRunDir });
            }
          }
        }
        const output = `${result.stdout}\n${result.stderr}`;
        const flags = egoOutputFlags(output);
        if (result.aborted) {
          throw (input.signal?.aborted === true ? input.signal.reason : undefined)
            ?? (deadline.signal.aborted ? deadline.signal.reason : undefined)
            ?? new BrowserError('browser.execution_failed', 'Ego Lite script was cancelled');
        }
        if (result.code !== 0) {
          if (flags.nameInUse) throw new BrowserError('browser.execution_failed', EGO_NAME_IN_USE);
          if (flags.userInControl) throw new BrowserError('browser.execution_failed', EGO_USER_IN_CONTROL);
        }
        const prelude = parseMarker(output, PRELUDE);
        const finish = parseMarker(output, FINISH);
        const createdOwned = parseOwnedMarker(output);
        let written: string | undefined;
        if ((prelude?.spaceId !== undefined && prelude.spaceId !== '') || createdOwned.length > 0) {
          const nextSpaceId = prelude?.spaceId !== undefined && prelude.spaceId !== '' ? prelude.spaceId : undefined;
          await this.updateSpace(input.sessionDir, input.agentId, started, nextSpaceId, createdOwned, input.connection.id);
          written = nextSpaceId;
        }
        if (result.code === 0 && finish?.closed === true) await this.deleteIfStarted(input.sessionDir, input.agentId, started, written);
        const binding = (await this.readBinding(input.sessionDir, input.agentId))
          ?? { ...started, spaceId: written ?? started.spaceId };
        if (remoteHost === undefined) {
          shots = await listShots(this.files, localShotDir);
        }
        return { result, binding, tabs: parseTabs(output), pageLabel: parseMarker(output, PAGE)?.label, refused: output.includes(REFUSED), shots };
      });
    });
  }

  async cleanupAgent(input: {
    readonly connection: BrowserResolvedConnection;
    readonly sessionDir: string;
    readonly agentId: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<boolean> {
    if (input.agentId === 'main' || input.agentId === '') return false;
    const targetKey = egoTargetKey(input.connection);
    const expectedTarget = targetKey ?? 'local';
    const key = `${input.connection.id}\0${input.sessionDir}\0${input.agentId}`;
    return this.lock(key, async () => {
      const started = await this.readBinding(input.sessionDir, input.agentId);
      if (started === undefined || started.connectionId !== input.connection.id || normalizedTargetKey(started) !== expectedTarget) return false;
      const stop = this.agentStops.get(input.connection.id)?.signal;
      if (stop?.aborted === true) return false;
      const sshHost = this.remoteSshHost(input.connection);
      const remoteHost = sshHost === undefined ? undefined : await this.connectRemote(sshHost, input.signal);
      const resolution = remoteHost === undefined
        ? await this.resolve(input.connection, input.signal)
        : await resolveRemoteEgoCli(remoteHost, input.connection.type === 'ego-lite' ? input.connection.cliPath : undefined, input.signal);
      if (resolution.kind !== 'found') return false;
      return this.lock(`${input.connection.id}\0${expectedTarget}\0space\0${started.spaceId ?? started.name}`, async () => {
        const current = await this.readBinding(input.sessionDir, input.agentId);
        if (!sameLease(current, started)) return false;
        const spaceIds = [...new Set([
          egoNumericSpaceId(current?.spaceId),
          ...(current?.ownedSpaceIds ?? []),
        ].filter((id): id is number => id !== undefined))];
        const timeoutMs = input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
          ? Math.floor(input.timeoutMs)
          : EGO_CLEANUP_TIMEOUT_MS;
        const deadline = new AbortController();
        const timeoutError = new EgoRunTimeoutError(`Ego Lite cleanup timed out after ${String(timeoutMs)}ms`);
        const timer = setTimeout(() => deadline.abort(timeoutError), timeoutMs);
        timer.unref?.();
        const execSignal = mergeSignals(input.signal, stop, deadline.signal);
        const remoteRunDir = remoteHost === undefined ? undefined : remoteEgoJoin(remoteHost.homeDir, '.kiki', 'tmp', 'remote-ego', randomUUID());
        const exitTracker = { exitConfirmed: true };
        try {
          const result = remoteHost !== undefined && remoteRunDir !== undefined
            ? await this.runOn(
              { files: remoteHost.files, processes: remoteHost.processes, platform: remoteHost.platform, remote: true, scriptSubdir: 'scripts', exitTracker },
              resolution.path,
              input.connection,
              remoteRunDir,
              egoCleanupScript({ name: started.name, spaceIds }),
              execSignal,
              undefined,
              true,
            )
            : await this.run(
              resolution.path,
              input.connection,
              input.sessionDir,
              egoCleanupScript({ name: started.name, spaceIds }),
              execSignal,
              undefined,
              true,
            );
          if (result.code === 0) {
            const output = `${result.stdout}\n${result.stderr}`;
            const finish = parseMarker(output, FINISH);
            const stillAlive = finish?.closed === true ? [] : parseOwnedMarker(output);
            await this.reconcileAgentLease(input.sessionDir, input.agentId, started, stillAlive);
            return true;
          }
          return false;
        } finally {
          clearTimeout(timer);
          if (remoteHost !== undefined && remoteRunDir !== undefined) {
            if (exitTracker.exitConfirmed) {
              await removeRemoteTree(remoteHost.files, remoteRunDir);
            } else {
              this.log?.warn('Skipped remote Ego cleanup scratch deletion because remote process did not confirm exit', { sshHost: remoteHost.sshHost, path: remoteRunDir });
            }
          }
        }
      });
    });
  }
}

function parseTabs(output: string): readonly BrowserTab[] | undefined {
  const line = output.split(/\r?\n/).find((item) => item.startsWith(TABS));
  if (line === undefined) return undefined;
  try {
    const value = JSON.parse(line.slice(TABS.length)) as unknown;
    const rows = Array.isArray(value) ? value : [];
    const byLabel = new Map<string, BrowserTab>();
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue;
      const record = row as Record<string, unknown>;
      const label = typeof record['label'] === 'string' && record['label'] !== '' ? record['label'] : undefined;
      if (label === undefined) continue;
      const prev = byLabel.get(label);
      byLabel.set(label, {
        ...prev,
        tabId: label,
        targetId: label,
        label,
        title: typeof record['title'] === 'string' ? record['title'] : prev?.title,
        url: typeof record['url'] === 'string' ? record['url'] : prev?.url,
        active: typeof record['active'] === 'boolean' ? record['active'] : prev?.active,
      });
    }
    return [...byLabel.values()];
  } catch {
    return undefined;
  }
}

export function egoTabBody(action: 'list' | 'open' | 'select' | 'close'): string {
  if (action === 'list') return `const pages = await task.pages();\nconst tabs = await task.tabs();\nconsole.log(${JSON.stringify(TABS)} + JSON.stringify([].concat(pages ?? [], tabs ?? [])));`;
  if (action === 'open') return `const opened = await task.newPage();\nif (__kikiBound.url) await opened.goto(__kikiBound.url);\nconsole.log(${JSON.stringify(PAGE)} + JSON.stringify({ label: opened && opened.label }));`;
  if (action === 'select') return `console.log(${JSON.stringify(PAGE)} + JSON.stringify({ label: __kikiBound.label }));`;
  return `const found = (await task.tabs()).find((tab) => tab && tab.label === __kikiBound.label);\nif (!found || !found.label || found.openedBy !== 'agent') console.log(${JSON.stringify(REFUSED)});\nelse { await task.page(found.label).close(); console.log(${JSON.stringify(PAGE)} + JSON.stringify({ label: found.label })); }`;
}

export function egoUserOutput(result: { readonly stdout: string; readonly stderr: string }): string {
  const isInternalMarker = (line: string): boolean =>
    line.startsWith(PRELUDE)
    || line.startsWith(FINISH)
    || line.startsWith(TABS)
    || line.startsWith(PAGE)
    || line.startsWith(OWNED)
    || line === REFUSED;
  const clean = (text: string): string =>
    text
      .split(/\r?\n/)
      .filter((line) => !isInternalMarker(line))
      .join('\n')
      .trim();
  const stdout = clean(result.stdout);
  if (stdout !== '') return stdout;
  return clean(result.stderr);
}
