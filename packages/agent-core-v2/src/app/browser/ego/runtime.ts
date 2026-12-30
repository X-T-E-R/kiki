import { createHash, randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { isAbsolute, join } from 'pathe';

import type { ILogger } from '#/_base/log/log';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { HostFsError, OsFsErrors } from '#/os/interface/hostFsErrors';
import type { IHostProcessService } from '#/os/interface/hostProcess';
import type { BrowserProfileEntry, BrowserProfilesDiscovery, BrowserTab } from '#/app/browser/browser';
import { BrowserProfileIdSchema, type BrowserResolvedConnection } from '#/app/browser/browserConfig';
import { BrowserError } from '#/app/browser/errors';

import { egoChildNames, egoFileExists, egoPathDelimiter, egoPathHits, readEgoUninstallRecords, readRegisteredEgoPath } from './hints';
import { readEgoStream, runEgoDetectionCommand, type EgoDetectionOutput } from './process';
import {
  EGO_CLEANUP_TIMEOUT_MS, EGO_NAME_IN_USE, EGO_ONBOARDING_SENTENCE, EGO_READY_MARKER, EGO_RUN_TIMEOUT_ENV, EGO_RUN_TIMEOUT_MS,
  EGO_SDK_ENV, EGO_SPACE_FILE, EGO_USER_IN_CONTROL, classifyEgoCheck, egoSpaceName, extractEgoDiagnostic,
  resolveEgoCli, type EgoCliResolution,
} from './resolveCli';
import {
  FINISH, OWNED, PAGE, PAGE_MISMATCH, PRELUDE, PROFILES, PROFILE_MISMATCH, PROFILE_REQUIRED, REFUSED, TABS,
  egoCleanupScript, egoNumericSpaceId, egoPrelude, egoProfilesScript, egoProgram, egoScriptRequirements,
  type EgoBound, type EgoCleanupTarget,
} from './script';
import {
  copyRemoteShots, egoFileUrl, remoteEgoJoin, removeRemoteTree, resolveRemoteEgoCli,
  type RemoteEgoHost,
} from './remoteSsh';
import { analyzeEgoScriptBindings, type EgoScriptBindingAnalysis } from './scriptBindings';

export {
  EGO_CLEANUP_TIMEOUT_MS, EGO_RUN_TIMEOUT_ENV, EGO_RUN_TIMEOUT_MS, analyzeEgoScriptBindings,
  egoCleanupScript, egoNumericSpaceId, egoPrelude, egoProfilesScript, egoProgram, type EgoBound, type EgoScriptBindingAnalysis,
};

export interface EgoSpaceBinding {
  readonly connectionId: string;
  readonly targetKey?: string;
  readonly bindingKey?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly place?: string;
  readonly executionHost?: string;
  readonly serverName?: string;
  readonly profileId?: string;
  readonly spaceId?: string;
  readonly name: string;
  readonly ownedSpaceIds?: readonly number[];
  readonly unownedPrimary?: true;
}

export interface EgoBindingKeyInput {
  readonly place?: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly connectionId: string;
  readonly executionHost: string;
  readonly serverName?: string;
  readonly effectiveProfileId?: string;
}

export interface EgoProfilesDiscoveryResult {
  readonly discovery: BrowserProfilesDiscovery;
  readonly profiles: readonly BrowserProfileEntry[];
  readonly foregroundProfileId?: string;
}

export function egoExecutionHost(connection: BrowserResolvedConnection, localHost = hostname()): string {
  if (connection.type === 'ego-lite' && connection.sshHost !== undefined && connection.sshHost.trim() !== '') {
    return `ssh:${connection.sshHost.trim()}`;
  }
  return localHost;
}

export function egoBindingKey(input: EgoBindingKeyInput): string {
  return JSON.stringify([
    input.place?.trim() ?? '',
    input.sessionId,
    input.agentId,
    input.connectionId,
    input.executionHost,
    input.serverName?.trim() ?? '',
    input.effectiveProfileId?.trim() ?? '',
  ]);
}

export function egoTargetKey(connection: BrowserResolvedConnection, profileId?: string): string | undefined {
  if (connection.type !== 'ego-lite') return undefined;
  const sshHost = connection.sshHost?.trim() ?? '';
  const serverName = connection.serverName?.trim() ?? '';
  const effectiveProfile = (profileId ?? connection.profileId)?.trim() ?? '';
  const base = sshHost !== '' ? `ssh:${sshHost}\0${serverName}` : serverName !== '' ? `local\0${serverName}` : undefined;
  if (effectiveProfile !== '') {
    return base !== undefined ? `${base}\0profile:${effectiveProfile}` : `local\0\0profile:${effectiveProfile}`;
  }
  return base;
}

function egoHostTargetKey(connection: BrowserResolvedConnection): string {
  if (connection.type !== 'ego-lite') return 'local';
  const sshHost = connection.sshHost?.trim() ?? '';
  const serverName = connection.serverName?.trim() ?? '';
  if (sshHost !== '') return `ssh:${sshHost}\0${serverName}`;
  if (serverName !== '') return `local\0${serverName}`;
  return 'local';
}

function hostPartOfTargetKey(targetKey: string | undefined): string {
  if (targetKey === undefined || targetKey === '') return 'local';
  const idx = targetKey.indexOf('\0profile:');
  if (idx === -1) return targetKey;
  const base = targetKey.slice(0, idx);
  return base === 'local\0' ? 'local' : base;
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

interface ParsedLine {
  readonly spaceId?: string;
  readonly name?: string;
  readonly closed?: boolean;
  readonly created?: boolean;
  readonly label?: string;
  readonly profileId?: string;
  readonly pageInstance?: string;
  readonly errors?: readonly { readonly spaceId?: number; readonly message: string }[];
}

function parseOptionalId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '') return trimmed;
  }
  return undefined;
}

function parseMarker(text: string, marker: string): ParsedLine | undefined {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(marker));
  if (line === undefined) return undefined;
  try {
    const value = JSON.parse(line.slice(marker.length)) as {
      spaceId?: unknown;
      name?: unknown;
      closed?: unknown;
      created?: unknown;
      label?: unknown;
      profileId?: unknown;
      pageInstance?: unknown;
      errors?: unknown;
    };
    const spaceId = typeof value.spaceId === 'number' && Number.isSafeInteger(value.spaceId) && value.spaceId >= 0
      ? String(value.spaceId)
      : typeof value.spaceId === 'string' && value.spaceId !== '' ? value.spaceId : undefined;
    const rawProfileId = typeof value.profileId === 'string' ? BrowserProfileIdSchema.safeParse(value.profileId) : undefined;
    const errors = Array.isArray(value.errors)
      ? value.errors.flatMap((entry) => {
          if (entry === null || typeof entry !== 'object') return [];
          const record = entry as Record<string, unknown>;
          const message = typeof record['message'] === 'string' && record['message'].trim() !== '' ? record['message'].trim() : undefined;
          if (message === undefined) return [];
          const sid = egoNumericSpaceId(record['spaceId']);
          return [{ ...(sid !== undefined ? { spaceId: sid } : {}), message }];
        })
      : undefined;
    return {
      spaceId,
      name: typeof value.name === 'string' ? value.name : undefined,
      closed: value.closed === true ? true : undefined,
      created: typeof value.created === 'boolean' ? value.created : undefined,
      label: typeof value.label === 'string' ? value.label : undefined,
      profileId: rawProfileId?.success === true ? rawProfileId.data : undefined,
      pageInstance: parseOptionalId(value.pageInstance),
      ...(errors !== undefined && errors.length > 0 ? { errors } : {}),
    };
  } catch {
    return undefined;
  }
}

function normalizeProfileEntries(raw: unknown): readonly BrowserProfileEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: BrowserProfileEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const rawId = typeof record['id'] === 'string'
      ? record['id']
      : typeof record['profileId'] === 'string'
        ? record['profileId']
        : undefined;
    const parsedId = BrowserProfileIdSchema.safeParse(rawId);
    if (!parsedId.success || seen.has(parsedId.data)) continue;
    seen.add(parsedId.data);
    const rawLabel = typeof record['name'] === 'string' && record['name'].trim() !== ''
      ? record['name'].trim()
      : typeof record['label'] === 'string' && record['label'].trim() !== ''
        ? record['label'].trim()
        : undefined;
    entries.push({
      profileId: parsedId.data,
      ...(rawLabel !== undefined ? { label: rawLabel } : {}),
      ...(typeof record['isDefault'] === 'boolean' ? { isDefault: record['isDefault'] } : {}),
      ...(typeof record['active'] === 'boolean' ? { active: record['active'] } : {}),
    });
  }
  return entries;
}

function parseProfilesMarker(text: string): EgoProfilesDiscoveryResult | undefined {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(PROFILES));
  if (line === undefined) return undefined;
  try {
    const value = JSON.parse(line.slice(PROFILES.length)) as { supported?: unknown; profiles?: unknown };
    if (value.supported !== true) return { discovery: 'unsupported', profiles: [] };
    const profiles = normalizeProfileEntries(value.profiles);
    const active = profiles.filter((item) => item.active === true);
    const foregroundProfileId = active.length === 1 ? active[0]!.profileId : undefined;
    return {
      discovery: 'supported',
      profiles,
      ...(foregroundProfileId !== undefined ? { foregroundProfileId } : {}),
    };
  } catch {
    return undefined;
  }
}

function parseProfileRequiredError(text: string): BrowserError | undefined {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(PROFILE_REQUIRED));
  if (line === undefined) return undefined;
  try {
    const value = JSON.parse(line.slice(PROFILE_REQUIRED.length)) as {
      reason?: unknown;
      requestedProfileId?: unknown;
      profiles?: unknown;
    };
    const reason = typeof value.reason === 'string' ? value.reason : 'profile_required';
    const requestedProfileId = typeof value.requestedProfileId === 'string' ? value.requestedProfileId : undefined;
    const profiles = normalizeProfileEntries(value.profiles);
    const message = requestedProfileId !== undefined
      ? `Ego Lite profile "${requestedProfileId}" is not available; choose one of the listed profiles explicitly`
      : 'Multiple Ego Lite profiles are available and no unique default is set; choose a profileId explicitly';
    return new BrowserError('browser.requires_action', message, {
      details: {
        reason,
        ...(requestedProfileId !== undefined ? { requestedProfileId } : {}),
        profiles,
      },
    });
  } catch {
    return new BrowserError('browser.requires_action', 'Choose an Ego Lite profileId explicitly');
  }
}

function parseProfileMismatchError(text: string): BrowserError | undefined {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(PROFILE_MISMATCH));
  if (line === undefined) return undefined;
  try {
    const value = JSON.parse(line.slice(PROFILE_MISMATCH.length)) as Record<string, unknown>;
    const reason = typeof value['reason'] === 'string' ? value['reason'] : 'profile_mismatch';
    const expectedProfileId = typeof value['expectedProfileId'] === 'string' ? value['expectedProfileId'] : undefined;
    const actualProfileId = typeof value['actualProfileId'] === 'string' ? value['actualProfileId'] : undefined;
    const expectedSpaceId = parseOptionalId(value['expectedSpaceId']);
    const actualSpaceId = parseOptionalId(value['actualSpaceId'] ?? value['spaceId']);
    const profiles = normalizeProfileEntries(value['profiles']);
    const message = reason === 'space_changed'
      ? `Pinned Ego Lite space ${expectedSpaceId ?? ''} is no longer active or changed; re-list tabs and retry`
      : reason === 'profile_unverified'
        ? `Ego Lite could not verify that space ${actualSpaceId ?? ''} belongs to profile "${expectedProfileId ?? 'unknown'}"; check Ego Lite profile support or select a verified profile explicitly`
        : `Ego Lite space belongs to profile "${actualProfileId ?? 'unknown'}" instead of "${expectedProfileId ?? 'unknown'}"; select the intended profile explicitly`;
    return new BrowserError('browser.requires_action', message, {
      details: {
        reason,
        ...(expectedProfileId !== undefined ? { expectedProfileId } : {}),
        ...(actualProfileId !== undefined ? { actualProfileId } : {}),
        ...(expectedSpaceId !== undefined ? { expectedSpaceId } : {}),
        ...(actualSpaceId !== undefined ? { actualSpaceId } : {}),
        ...(profiles.length > 0 ? { profiles } : {}),
      },
    });
  } catch {
    return new BrowserError('browser.requires_action', 'Ego Lite profile or space binding no longer matches the expected target');
  }
}

function parsePageMismatchError(text: string): BrowserError | undefined {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(PAGE_MISMATCH));
  if (line === undefined) return undefined;
  try {
    const value = JSON.parse(line.slice(PAGE_MISMATCH.length)) as Record<string, unknown>;
    const label = typeof value['label'] === 'string' ? value['label'] : undefined;
    const expectedPageInstance = parseOptionalId(value['expectedPageInstance']);
    const actualPageInstance = parseOptionalId(value['actualPageInstance']);
    return new BrowserError(
      'browser.target',
      `Selected Ego Lite tab "${label ?? ''}" changed page instance or closed; list and select the tab again`,
      {
        details: {
          reason: 'page_instance_mismatch',
          ...(label !== undefined ? { label } : {}),
          ...(expectedPageInstance !== undefined ? { expectedPageInstance } : {}),
          ...(actualPageInstance !== undefined ? { actualPageInstance } : {}),
        },
      },
    );
  } catch {
    return new BrowserError('browser.target', 'Selected Ego Lite tab changed page instance; list and select the tab again');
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
    const bindingKey = typeof entry['bindingKey'] === 'string' && entry['bindingKey'] !== '' ? entry['bindingKey'] : undefined;
    const agentId = typeof entry['agentId'] === 'string' && entry['agentId'] !== '' ? entry['agentId'] : undefined;
    const sessionId = typeof entry['sessionId'] === 'string' && entry['sessionId'] !== '' ? entry['sessionId'] : undefined;
    const place = typeof entry['place'] === 'string' && entry['place'] !== '' ? entry['place'] : undefined;
    const executionHost = typeof entry['executionHost'] === 'string' && entry['executionHost'] !== '' ? entry['executionHost'] : undefined;
    const serverName = typeof entry['serverName'] === 'string' && entry['serverName'] !== '' ? entry['serverName'] : undefined;
    const parsedProfile = typeof entry['profileId'] === 'string' ? BrowserProfileIdSchema.safeParse(entry['profileId']) : undefined;
    const profileId = parsedProfile?.success === true ? parsedProfile.data : undefined;
    normalized[key] = {
      connectionId: entry['connectionId'],
      ...(targetKey !== undefined ? { targetKey } : {}),
      ...(bindingKey !== undefined ? { bindingKey } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(place !== undefined ? { place } : {}),
      ...(executionHost !== undefined ? { executionHost } : {}),
      ...(serverName !== undefined ? { serverName } : {}),
      ...(profileId !== undefined ? { profileId } : {}),
      name: entry['name'],
      ...(spaceId !== undefined ? { spaceId } : {}),
      ...(ownedSpaceIds !== undefined ? { ownedSpaceIds } : {}),
      ...(entry['unownedPrimary'] === true ? { unownedPrimary: true as const } : {}),
    };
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
    && (current.profileId ?? undefined) === (started.profileId ?? undefined)
    && current.name === started.name
    && (current.spaceId ?? undefined) === (started.spaceId ?? undefined);
}

function bindingRecord(binding: EgoSpaceBinding, overrides?: Partial<EgoSpaceBinding>): EgoSpaceBinding {
  const merged = { ...binding, ...overrides };
  return {
    connectionId: merged.connectionId,
    ...(merged.targetKey !== undefined ? { targetKey: merged.targetKey } : {}),
    ...(merged.bindingKey !== undefined ? { bindingKey: merged.bindingKey } : {}),
    ...(merged.agentId !== undefined ? { agentId: merged.agentId } : {}),
    ...(merged.sessionId !== undefined ? { sessionId: merged.sessionId } : {}),
    ...(merged.place !== undefined ? { place: merged.place } : {}),
    ...(merged.executionHost !== undefined ? { executionHost: merged.executionHost } : {}),
    ...(merged.serverName !== undefined ? { serverName: merged.serverName } : {}),
    ...(merged.profileId !== undefined ? { profileId: merged.profileId } : {}),
    name: merged.name,
    ...(merged.spaceId !== undefined ? { spaceId: merged.spaceId } : {}),
    ...(merged.ownedSpaceIds !== undefined && merged.ownedSpaceIds.length > 0 ? { ownedSpaceIds: merged.ownedSpaceIds } : {}),
    ...(merged.unownedPrimary === true ? { unownedPrimary: true as const } : {}),
  };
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

  currentStopSignal(connectionId: string): AbortSignal {
    return this.agentStop(connectionId);
  }

  private agentStop(connectionId: string): AbortSignal {
    const current = this.agentStops.get(connectionId);
    if (current === undefined) {
      const created = new AbortController();
      this.agentStops.set(connectionId, created);
      return created.signal;
    }
    if (current.signal.aborted) throw current.signal.reason ?? new BrowserError('browser.disconnected', 'Ego Lite connection is disconnected');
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

  async readBinding(sessionDir: string, agentId: string, storageKey?: string): Promise<EgoSpaceBinding | undefined> {
    try {
      const all = await readSpaces(this.files, sessionDir, this.log);
      if (storageKey !== undefined) return all[storageKey];
      if (all[agentId] !== undefined) return all[agentId];
      for (const [key, binding] of Object.entries(all)) {
        if (binding.agentId === agentId || (binding.agentId === undefined && key === agentId)) return binding;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async readBindingsForAgent(
    sessionDir: string,
    agentId: string,
    options?: { readonly throwOnError?: boolean },
  ): Promise<readonly { readonly storageKey: string; readonly binding: EgoSpaceBinding }[]> {
    try {
      const all = await readSpaces(this.files, sessionDir, this.log);
      const matches: { readonly storageKey: string; readonly binding: EgoSpaceBinding }[] = [];
      for (const [storageKey, binding] of Object.entries(all)) {
        if (binding.agentId === agentId || (binding.agentId === undefined && storageKey === agentId)) {
          matches.push({ storageKey, binding });
        }
      }
      return matches;
    } catch (error) {
      if (options?.throwOnError === true) throw error;
      this.log?.warn('Failed to read Ego Lite space bindings', {
        sessionDir,
        agentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  async findExistingSpace(input: {
    readonly sessionDir: string;
    readonly sessionId: string;
    readonly agentId: string;
    readonly connection: BrowserResolvedConnection;
    readonly place?: string;
    readonly executionHost?: string;
    readonly effectiveProfileId?: string;
    readonly profileDiscovery: BrowserProfilesDiscovery;
    readonly implicit?: boolean;
  }): Promise<{ readonly effectiveProfileId?: string; readonly spaceId?: string; readonly name?: string }> {
    const entries = await this.readBindingsForAgent(input.sessionDir, input.agentId, { throwOnError: true });
    const serverName = input.connection.type === 'ego-lite' ? (input.connection.serverName?.trim() || undefined) : undefined;
    const executionHost = input.executionHost ?? egoExecutionHost(input.connection);
    const place = input.place?.trim() || undefined;
    const hostTarget = egoHostTargetKey(input.connection);
    const lookupExact = (profileId: string | undefined) => {
      const key = egoBindingKey({
        place,
        sessionId: input.sessionId,
        agentId: input.agentId,
        connectionId: input.connection.id,
        executionHost,
        serverName,
        effectiveProfileId: profileId,
      });
      return entries.find((entry) => entry.storageKey === key);
    };
    const defaultSpaceName = egoSpaceName(input.sessionId, input.agentId, undefined, { connectionId: input.connection.id, place });
    if (input.implicit === true) {
      const implicitScope = lookupExact(undefined);
      if (
        implicitScope !== undefined
        && implicitScope.binding.name === defaultSpaceName
        && (input.effectiveProfileId === undefined || implicitScope.binding.profileId === input.effectiveProfileId)
      ) {
        return {
          effectiveProfileId: implicitScope.binding.profileId ?? input.effectiveProfileId,
          spaceId: implicitScope.binding.spaceId,
          name: implicitScope.binding.name,
        };
      }
    }
    const exact = lookupExact(input.effectiveProfileId);
    if (exact !== undefined) {
      return {
        effectiveProfileId: exact.binding.profileId ?? input.effectiveProfileId,
        spaceId: exact.binding.spaceId,
        name: exact.binding.name,
      };
    }
    if (input.effectiveProfileId === undefined && input.profileDiscovery === 'unsupported') {
      const verifiedSameTarget = entries.filter((entry) =>
        entry.binding.bindingKey !== undefined
        && entry.binding.connectionId === input.connection.id
        && hostPartOfTargetKey(entry.binding.targetKey) === hostTarget
        && (entry.binding.place ?? undefined) === place
        && entry.binding.profileId !== undefined);
      const implicitDefaultEntry = verifiedSameTarget.find((entry) => entry.binding.name === defaultSpaceName);
      if (implicitDefaultEntry !== undefined) {
        return {
          effectiveProfileId: implicitDefaultEntry.binding.profileId,
          spaceId: implicitDefaultEntry.binding.spaceId,
          name: implicitDefaultEntry.binding.name,
        };
      }
      const uniqueProfiles = [...new Set(verifiedSameTarget.map((entry) => entry.binding.profileId!))];
      if (uniqueProfiles.length > 1) {
        throw new BrowserError(
          'browser.requires_action',
          'Multiple Ego Lite profiles have been observed on this connection and no unique default can be verified; choose a profileId explicitly',
          { details: { reason: 'profile_ambiguous', profiles: uniqueProfiles.map((profileId) => ({ profileId })) } },
        );
      }
      const expectedTarget = egoTargetKey(input.connection, undefined) ?? 'local';
      const legacy = entries.find((entry) =>
        entry.storageKey === input.agentId
        && entry.binding.bindingKey === undefined
        && entry.binding.connectionId === input.connection.id
        && hostPartOfTargetKey(entry.binding.targetKey) === hostTarget
        && entry.binding.name === defaultSpaceName
        && entry.binding.profileId === undefined
        && normalizedTargetKey(entry.binding) === expectedTarget);
      if (legacy !== undefined) {
        return {
          spaceId: legacy.binding.spaceId,
          name: legacy.binding.name,
        };
      }
    }
    return { effectiveProfileId: input.effectiveProfileId };
  }

  private async updateSpace(
    sessionDir: string,
    storageKey: string,
    started: EgoSpaceBinding,
    spaceId: string | undefined,
    createdOwned: readonly number[],
    connectionId: string,
    options?: { readonly primaryCreated?: boolean; readonly agentId?: string },
  ): Promise<void> {
    await withFile(spaceFile(sessionDir), async () => {
      const all = await readSpaces(this.files, sessionDir, this.log);
      const current = all[storageKey];
      const retargeted = current !== undefined
        && started.spaceId === undefined
        && (current.connectionId !== started.connectionId
          || normalizedTargetKey(current) !== normalizedTargetKey(started)
          || (current.profileId ?? undefined) !== (started.profileId ?? undefined));
      if (current === undefined) {
        if (started.spaceId !== undefined) return;
      } else if (!retargeted && !sameLease(current, started)) return;
      const nextSpaceId = spaceId ?? (retargeted ? undefined : current?.spaceId);
      const nextNumeric = egoNumericSpaceId(nextSpaceId);
      const claimedByOtherAgent = nextSpaceId !== undefined && options?.agentId !== undefined
        && Object.values(all).some((other) =>
          other.agentId !== options.agentId
          && other.connectionId === connectionId
          && (other.spaceId === nextSpaceId || (nextNumeric !== undefined && other.ownedSpaceIds?.includes(nextNumeric) === true)));
      const alreadyOwnedSamePrimary = !retargeted
        && current !== undefined
        && current.unownedPrimary !== true
        && current.spaceId !== undefined
        && current.spaceId === nextSpaceId;
      const unownedPrimary = nextSpaceId !== undefined && (
        claimedByOtherAgent
        || (options?.primaryCreated === false && !alreadyOwnedSamePrimary)
      ) ? true as const : undefined;
      const baseOwned = retargeted ? [] : (current?.ownedSpaceIds ?? []);
      const mergedOwned = [...new Set([...baseOwned, ...createdOwned])];
      const ownedSpaceIds = mergedOwned.length > 0 ? mergedOwned : undefined;
      if (nextSpaceId === undefined && ownedSpaceIds === undefined) return;
      all[storageKey] = bindingRecord(started, {
        connectionId: retargeted ? connectionId : (current?.connectionId ?? connectionId),
        spaceId: nextSpaceId,
        ownedSpaceIds,
        unownedPrimary,
      });
      await writeSpaces(this.files, sessionDir, all);
    });
  }

  private async deleteIfStarted(sessionDir: string, storageKey: string, started: EgoSpaceBinding, writtenSpaceId: string | undefined): Promise<void> {
    await withFile(spaceFile(sessionDir), async () => {
      const all = await readSpaces(this.files, sessionDir, this.log);
      const current = all[storageKey];
      const expected = writtenSpaceId ?? started.spaceId;
      const owned = current !== undefined
        && current.connectionId === started.connectionId
        && normalizedTargetKey(current) === normalizedTargetKey(started)
        && (current.profileId ?? undefined) === (started.profileId ?? undefined)
        && current.name === started.name
        && (current.spaceId ?? undefined) === (expected ?? undefined);
      if (!owned) return;
      const closedNumeric = egoNumericSpaceId(expected);
      const remaining = (current.ownedSpaceIds ?? []).filter((id) => id !== closedNumeric);
      if (remaining.length > 0) {
        all[storageKey] = bindingRecord(current, { spaceId: undefined, ownedSpaceIds: remaining });
      } else {
        delete all[storageKey];
      }
      await writeSpaces(this.files, sessionDir, all);
    });
  }

  private async reconcileAgentLease(
    sessionDir: string,
    storageKey: string,
    started: EgoSpaceBinding,
    aliveIds: readonly number[],
  ): Promise<void> {
    await withFile(spaceFile(sessionDir), async () => {
      const all = await readSpaces(this.files, sessionDir, this.log);
      const current = all[storageKey];
      if (!sameLease(current, started)) return;
      const aliveSet = new Set(aliveIds);
      const currentPrimary = current.unownedPrimary === true ? undefined : egoNumericSpaceId(current.spaceId);
      const nextPrimary = currentPrimary !== undefined && aliveSet.has(currentPrimary) ? String(currentPrimary) : undefined;
      const remainingOwned = (current.ownedSpaceIds ?? []).filter((id) => aliveSet.has(id));
      const ownedSpaceIds = remainingOwned.length > 0 ? remainingOwned : undefined;
      if (nextPrimary === undefined && ownedSpaceIds === undefined) {
        delete all[storageKey];
      } else {
        all[storageKey] = bindingRecord(current, {
          spaceId: nextPrimary,
          ownedSpaceIds,
          ...(nextPrimary === undefined ? { unownedPrimary: undefined } : {}),
        });
      }
      await writeSpaces(this.files, sessionDir, all);
    });
  }

  private lock<T>(key: string, body: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const run = previous.then(body, body);
    let tail!: Promise<void>;
    const clear = (): void => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
    tail = run.then(clear, clear);
    this.tails.set(key, tail);
    return run;
  }

  private lockAll<T>(
    keys: readonly string[],
    body: () => Promise<T>,
    waitOnlyKeys: readonly string[] = [],
  ): Promise<T> {
    const uniqueWrite = [...new Set(keys)].toSorted();
    const uniqueWait = [...new Set([...uniqueWrite, ...waitOnlyKeys])];
    if (uniqueWait.length === 0) return body();
    if (uniqueWrite.length === 1 && uniqueWait.length === 1) return this.lock(uniqueWrite[0]!, body);
    const priors = uniqueWait.map((key) => this.tails.get(key) ?? Promise.resolve());
    const run = Promise.all(priors).then(body, body);
    let tail!: Promise<void>;
    const clear = (): void => {
      for (const key of uniqueWrite) {
        if (this.tails.get(key) === tail) this.tails.delete(key);
      }
    };
    tail = run.then(clear, clear);
    for (const key of uniqueWrite) this.tails.set(key, tail);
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

  private async runProbeScript(
    connection: BrowserResolvedConnection,
    source: string,
    label: string,
    callerSignal?: AbortSignal,
  ): Promise<{ readonly resolution: EgoCliResolution; readonly result?: EgoRunResult; readonly output: string }> {
    const sshHost = this.remoteSshHost(connection);
    const probeTimeoutMs = sshHost !== undefined ? EGO_REMOTE_PROBE_TIMEOUT_MS : EGO_PROBE_TIMEOUT_MS;
    const deadline = new AbortController();
    const timeoutError = new EgoProbeTimeoutError(`Ego Lite ${label} timed out after ${String(probeTimeoutMs)}ms; check that the browser is started and onboarding is complete, then retry.`);
    const captured: EgoDetectionOutput = { stdout: [], stderr: [] };
    const timer = setTimeout(() => deadline.abort(timeoutError), probeTimeoutMs);
    timer.unref?.();
    const signal = mergeSignals(callerSignal, deadline.signal) ?? deadline.signal;
    try {
      let resolution: EgoCliResolution;
      let result: EgoRunResult;
      if (sshHost !== undefined) {
        const host = await this.connectRemote(sshHost, signal);
        resolution = await resolveRemoteEgoCli(host, connection.type === 'ego-lite' ? connection.cliPath : undefined, signal);
        signal.throwIfAborted();
        if (resolution.kind !== 'found') return { resolution, output: '' };
        const remoteRunDir = remoteEgoJoin(host.homeDir, '.kiki', 'tmp', 'remote-ego', randomUUID());
        const exitTracker = { exitConfirmed: true };
        try {
          result = await this.runOn(
            { files: host.files, processes: host.processes, platform: host.platform, remote: true, scriptSubdir: 'scripts', exitTracker },
            resolution.path,
            connection,
            remoteRunDir,
            source,
            signal,
            captured,
            true,
          );
        } finally {
          if (exitTracker.exitConfirmed) {
            await removeRemoteTree(host.files, remoteRunDir);
          } else {
            this.log?.warn(`Skipped remote Ego ${label} scratch cleanup because remote process did not confirm exit`, { sshHost: host.sshHost, path: remoteRunDir });
          }
        }
      } else {
        resolution = await this.resolve(connection, signal);
        signal.throwIfAborted();
        if (resolution.kind !== 'found') return { resolution, output: '' };
        const directory = join(tmpdir(), 'kiki-ego');
        result = await this.run(resolution.path, connection, directory, source, signal, captured, true);
      }
      signal.throwIfAborted();
      const output = `${result.stdout}\n${result.stderr}`;
      if (result.aborted) {
        throw callerSignal?.reason ?? deadline.signal.reason ?? new BrowserError('browser.execution_failed', `Ego Lite ${label} was cancelled`);
      }
      return { resolution, result, output };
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

  async probe(connection: BrowserResolvedConnection, callerSignal?: AbortSignal): Promise<{ readonly resolution: EgoCliResolution; readonly output: string; readonly kind: 'ready' | 'onboarding' | 'not_ready' | 'missing' | 'choose' }> {
    const ran = await this.runProbeScript(connection, egoReadyScript(), 'probe', callerSignal);
    if (ran.resolution.kind !== 'found') return { resolution: ran.resolution, output: '', kind: ran.resolution.kind };
    return { resolution: ran.resolution, output: ran.output, kind: classifyEgoCheck(ran.output) };
  }

  async listProfiles(connection: BrowserResolvedConnection, callerSignal?: AbortSignal): Promise<EgoProfilesDiscoveryResult> {
    const ran = await this.runProbeScript(connection, egoProfilesScript(), 'profile discovery', callerSignal);
    if (ran.resolution.kind === 'missing') throw new BrowserError('browser.disconnected', 'Ego Lite is not installed');
    if (ran.resolution.kind === 'choose') throw new BrowserError('browser.requires_action', 'Choose one Ego Lite CLI path');
    const parsed = parseProfilesMarker(ran.output);
    if (parsed !== undefined) return parsed;
    if (classifyEgoCheck(ran.output) === 'onboarding') {
      throw new BrowserError('browser.requires_action', EGO_ONBOARDING_SENTENCE);
    }
    if (ran.result !== undefined && ran.result.code !== 0) {
      const diagnostic = extractEgoDiagnostic(ran.output);
      throw new BrowserError('browser.execution_failed', diagnostic ?? (ran.result.stderr.trim() || ran.result.stdout.trim() || 'Ego Lite profile discovery failed'));
    }
    return { discovery: 'unsupported', profiles: [] };
  }

  async runAgent(input: {
    readonly connection: BrowserResolvedConnection;
    readonly sessionDir: string;
    readonly sessionId: string;
    readonly agentId: string;
    readonly place?: string;
    readonly executionHost?: string;
    readonly explicitProfileId?: string;
    readonly selectedProfileId?: string;
    readonly resolvedProfileId?: string;
    readonly expectedProfileId?: string;
    readonly expectedSpaceId?: string | null;
    readonly pageInstance?: string;
    readonly label?: string;
    readonly url?: string;
    readonly body: string;
    readonly signal?: AbortSignal;
    readonly stopSignal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<{
    readonly result: EgoRunResult;
    readonly binding: EgoSpaceBinding;
    readonly tabs?: readonly BrowserTab[];
    readonly pageLabel?: string;
    readonly pageInstance?: string;
    readonly profileId?: string;
    readonly refused: boolean;
    readonly shots: readonly string[];
  }> {
    const stop = input.stopSignal ?? this.agentStop(input.connection.id);
    if (stop.aborted) throw stop.reason ?? new BrowserError('browser.disconnected', 'Ego Lite connection is disconnected');
    const resolveSignal = mergeSignals(input.signal, stop);
    const sshHost = this.remoteSshHost(input.connection);
    const remoteHost = sshHost === undefined ? undefined : await this.connectRemote(sshHost, resolveSignal);
    const resolution = remoteHost === undefined
      ? await this.resolve(input.connection, resolveSignal)
      : await resolveRemoteEgoCli(remoteHost, input.connection.type === 'ego-lite' ? input.connection.cliPath : undefined, resolveSignal);
    if (stop.aborted) throw stop.reason ?? new BrowserError('browser.disconnected', 'Ego Lite connection is disconnected');
    if (resolution.kind === 'missing') throw new BrowserError('browser.disconnected', 'Ego Lite is not installed');
    if (resolution.kind === 'choose') throw new BrowserError('browser.requires_action', 'Choose one Ego Lite CLI path');
    const explicitProfileId = input.explicitProfileId?.trim() || undefined;
    const selectedProfileId = input.selectedProfileId?.trim() || undefined;
    const configuredProfileId = input.connection.type === 'ego-lite' ? (input.connection.profileId?.trim() || undefined) : undefined;
    const resolvedHintProfileId = input.resolvedProfileId?.trim() || undefined;
    const initialProfileId = explicitProfileId ?? selectedProfileId ?? configuredProfileId ?? resolvedHintProfileId;
    const serverName = input.connection.type === 'ego-lite' ? (input.connection.serverName?.trim() || undefined) : undefined;
    const executionHost = input.executionHost ?? egoExecutionHost(input.connection);
    const place = input.place?.trim() || undefined;
    const hostTarget = egoHostTargetKey(input.connection);
    const scopeKey = egoBindingKey({
      place,
      sessionId: input.sessionId,
      agentId: input.agentId,
      connectionId: input.connection.id,
      executionHost,
      serverName,
      effectiveProfileId: undefined,
    });
    const scopePrefix = `${JSON.stringify([place ?? '', input.sessionId, input.agentId, input.connection.id, executionHost, serverName ?? '']).slice(0, -1)},`;
    const bindingKey = initialProfileId === undefined
      ? scopeKey
      : egoBindingKey({
          place,
          sessionId: input.sessionId,
          agentId: input.agentId,
          connectionId: input.connection.id,
          executionHost,
          serverName,
          effectiveProfileId: initialProfileId,
        });
    const isImplicitCall = explicitProfileId === undefined && selectedProfileId === undefined && configuredProfileId === undefined;
    const defaultSpaceName = egoSpaceName(input.sessionId, input.agentId, undefined, { connectionId: input.connection.id, place });
    const name = egoSpaceName(input.sessionId, input.agentId, initialProfileId, { connectionId: input.connection.id, place });
    const targetKey = egoTargetKey(input.connection, initialProfileId);
    const writeKeys = initialProfileId === undefined ? [scopeKey] : [bindingKey];
    const waitOnlyKeys = initialProfileId === undefined
      ? [...this.tails.keys()].filter((key) => key.startsWith(scopePrefix))
      : (this.tails.has(scopeKey) ? [scopeKey] : []);
    return this.lockAll(writeKeys, async () => {
      input.signal?.throwIfAborted();
      if (stop.aborted) throw stop.reason ?? new BrowserError('browser.disconnected', 'Ego Lite connection is disconnected');
      const agentEntries = await this.readBindingsForAgent(input.sessionDir, input.agentId, { throwOnError: true });
      const implicitScopeEntry = isImplicitCall
        ? agentEntries.find((entry) =>
            entry.storageKey === scopeKey
            && entry.binding.name === defaultSpaceName
            && (initialProfileId === undefined || entry.binding.profileId === initialProfileId))
        : undefined;
      const exactEntry = implicitScopeEntry ?? agentEntries.find((entry) => entry.storageKey === bindingKey);
      const legacyEntry = exactEntry === undefined
        ? agentEntries.find((entry) => entry.storageKey === input.agentId && entry.binding.bindingKey === undefined)
        : undefined;
      const expectedTarget = targetKey ?? 'local';
      const canUseLegacy = legacyEntry !== undefined
        && legacyEntry.binding.connectionId === input.connection.id
        && hostPartOfTargetKey(legacyEntry.binding.targetKey) === hostTarget
        && legacyEntry.binding.name === name
        && (
          (initialProfileId !== undefined && legacyEntry.binding.profileId === initialProfileId)
          || (initialProfileId === undefined && legacyEntry.binding.profileId === undefined && normalizedTargetKey(legacyEntry.binding) === expectedTarget)
        );
      const startedFromLegacy = exactEntry === undefined && canUseLegacy;
      const storageKey = startedFromLegacy ? input.agentId : (implicitScopeEntry !== undefined ? scopeKey : bindingKey);
      const matched = exactEntry?.binding ?? (canUseLegacy ? legacyEntry.binding : undefined);
      const matchedSameTarget = matched !== undefined
        && matched.connectionId === input.connection.id
        && (implicitScopeEntry !== undefined
          ? hostPartOfTargetKey(matched.targetKey) === hostTarget && (initialProfileId === undefined || matched.profileId === initialProfileId)
          : normalizedTargetKey(matched) === expectedTarget && (matched.profileId ?? undefined) === initialProfileId);
      const started: EgoSpaceBinding = matchedSameTarget
        ? bindingRecord(matched, {
            ...(targetKey !== undefined && implicitScopeEntry === undefined ? { targetKey } : {}),
            ...(startedFromLegacy ? {} : { bindingKey: storageKey, agentId: input.agentId, sessionId: input.sessionId, place, executionHost, serverName, profileId: initialProfileId ?? matched.profileId }),
          })
        : bindingRecord({
            connectionId: input.connection.id,
            ...(targetKey !== undefined ? { targetKey } : {}),
            bindingKey: storageKey,
            agentId: input.agentId,
            sessionId: input.sessionId,
            place,
            executionHost,
            serverName,
            profileId: initialProfileId,
            name,
          });
      const existingByProfile = new Map<string, { readonly storageKey: string; readonly binding: EgoSpaceBinding }>();
      const profileSpaces: Record<string, { readonly spaceId?: number; readonly name: string }> = {};
      for (const entry of agentEntries) {
        const pid = entry.binding.profileId;
        if (pid === undefined) continue;
        if (entry.binding.connectionId !== input.connection.id) continue;
        if (hostPartOfTargetKey(entry.binding.targetKey) !== hostTarget) continue;
        if (entry.binding.place !== undefined && place !== undefined && entry.binding.place !== place) continue;
        existingByProfile.set(pid, entry);
        profileSpaces[pid] = { spaceId: egoNumericSpaceId(entry.binding.spaceId), name: entry.binding.name };
      }
      const scriptRequirements = egoScriptRequirements(input.body, input.label);
      if (input.expectedSpaceId === null) {
        if (scriptRequirements.needsTask && started.spaceId !== undefined) {
          throw new BrowserError('browser.requires_action', `Ego Lite space ${started.spaceId} appeared after approval; retry the call to re-approve against the updated target.`, {
            details: { reason: 'space_changed', expectedSpaceId: null, actualSpaceId: started.spaceId },
          });
        }
      } else if (input.expectedSpaceId !== undefined) {
        const expectedNumeric = egoNumericSpaceId(input.expectedSpaceId);
        if (expectedNumeric === undefined && started.spaceId !== input.expectedSpaceId) {
          throw new BrowserError('browser.requires_action', `Pinned Ego Lite space ${input.expectedSpaceId} is no longer active or changed; re-list tabs and retry`, {
            details: { reason: 'space_changed', expectedSpaceId: input.expectedSpaceId, actualSpaceId: started.spaceId },
          });
        }
        if (expectedNumeric !== undefined && started.spaceId !== undefined && started.spaceId !== input.expectedSpaceId) {
          throw new BrowserError('browser.requires_action', `Pinned Ego Lite space ${input.expectedSpaceId} no longer matches bound space ${started.spaceId}; re-list tabs and retry`, {
            details: { reason: 'space_changed', expectedSpaceId: input.expectedSpaceId, actualSpaceId: started.spaceId },
          });
        }
      }
      const numericSpaceId = egoNumericSpaceId(started.spaceId);
      const bound: EgoBound = {
        spaceId: numericSpaceId,
        name: started.name,
        label: input.label !== undefined && input.label !== '' ? input.label : undefined,
        profileId: initialProfileId,
        connectionId: input.connection.id,
        url: input.url,
        explicitProfileId,
        selectedProfileId,
        configuredProfileId,
        expectedProfileId: input.expectedProfileId?.trim() || undefined,
        expectedSpaceId: typeof input.expectedSpaceId === 'string' ? egoNumericSpaceId(input.expectedSpaceId) : undefined,
        pageInstance: input.pageInstance,
        sessionId: input.sessionId,
        agentId: input.agentId,
        place,
        profileSpaces: Object.keys(profileSpaces).length > 0 ? profileSpaces : undefined,
        selectedBound: selectedProfileId !== undefined ? true : undefined,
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
            egoProgram(bound, input.body, scriptShotDir, scriptRequirements),
            execSignal,
            undefined,
            false,
            captured,
          )
          : await this.run(
            resolution.path,
            input.connection,
            input.sessionDir,
            egoProgram(bound, input.body, scriptShotDir, scriptRequirements),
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
      const profileRequired = parseProfileRequiredError(output);
      if (profileRequired !== undefined) throw profileRequired;
      const profileMismatch = parseProfileMismatchError(output);
      if (profileMismatch !== undefined) throw profileMismatch;
      const pageMismatch = parsePageMismatchError(output);
      if (pageMismatch !== undefined) throw pageMismatch;
      if (result.code !== 0) {
        if (flags.nameInUse) throw new BrowserError('browser.execution_failed', EGO_NAME_IN_USE);
        if (flags.userInControl) throw new BrowserError('browser.execution_failed', EGO_USER_IN_CONTROL);
      }
      const prelude = parseMarker(output, PRELUDE);
      const finish = parseMarker(output, FINISH);
      const pageMarker = parseMarker(output, PAGE);
      const createdOwned = parseOwnedMarker(output);
      const resolvedProfileId = prelude?.profileId ?? initialProfileId;
      const keepImplicitScopeKey = isImplicitCall
        && (prelude?.name === undefined || prelude.name === defaultSpaceName)
        && (initialProfileId === undefined || implicitScopeEntry !== undefined);
      const finalBindingKey = keepImplicitScopeKey
        ? scopeKey
        : egoBindingKey({
            place,
            sessionId: input.sessionId,
            agentId: input.agentId,
            connectionId: input.connection.id,
            executionHost,
            serverName,
            effectiveProfileId: resolvedProfileId,
          });
      const finalStorageKey = startedFromLegacy && resolvedProfileId === undefined ? input.agentId : finalBindingKey;
      const resolvedExisting = !keepImplicitScopeKey && resolvedProfileId !== undefined ? existingByProfile.get(resolvedProfileId) : undefined;
      const finalTargetKey = egoTargetKey(input.connection, resolvedProfileId);
      const effectiveStarted: EgoSpaceBinding = finalStorageKey === storageKey
        ? (keepImplicitScopeKey && resolvedProfileId !== undefined && started.profileId !== resolvedProfileId
            ? bindingRecord(started, {
                ...(finalTargetKey !== undefined ? { targetKey: finalTargetKey } : {}),
                profileId: resolvedProfileId,
                name: prelude?.name ?? started.name,
              })
            : started)
        : resolvedExisting !== undefined
          && resolvedExisting.storageKey === finalStorageKey
          && (prelude?.name === undefined || resolvedExisting.binding.name === prelude.name)
          ? resolvedExisting.binding
          : bindingRecord({
              connectionId: input.connection.id,
              ...(finalTargetKey !== undefined ? { targetKey: finalTargetKey } : {}),
              bindingKey: finalBindingKey,
              agentId: input.agentId,
              sessionId: input.sessionId,
              place,
              executionHost,
              serverName,
              profileId: resolvedProfileId,
              name: prelude?.name ?? egoSpaceName(input.sessionId, input.agentId, resolvedProfileId, { connectionId: input.connection.id, place }),
            });
      let written: string | undefined;
      if ((prelude?.spaceId !== undefined && prelude.spaceId !== '') || createdOwned.length > 0) {
        const nextSpaceId = prelude?.spaceId !== undefined && prelude.spaceId !== '' ? prelude.spaceId : undefined;
        await this.updateSpace(input.sessionDir, finalStorageKey, effectiveStarted, nextSpaceId, createdOwned, input.connection.id, {
          primaryCreated: prelude?.created,
          agentId: input.agentId,
        });
        written = nextSpaceId;
      }
      if (result.code === 0 && finish?.closed === true) await this.deleteIfStarted(input.sessionDir, finalStorageKey, effectiveStarted, written);
      const binding = (await this.readBinding(input.sessionDir, input.agentId, finalStorageKey))
        ?? bindingRecord(effectiveStarted, { spaceId: written ?? effectiveStarted.spaceId });
      if (remoteHost === undefined) {
        shots = await listShots(this.files, localShotDir);
      }
      const effectiveProfile = binding.profileId ?? resolvedProfileId;
      return {
        result,
        binding,
        tabs: parseTabs(output, binding.spaceId, effectiveProfile),
        pageLabel: pageMarker?.label,
        pageInstance: pageMarker?.pageInstance,
        profileId: effectiveProfile,
        refused: output.includes(REFUSED),
        shots,
      };
    }, waitOnlyKeys);
  }

  async cleanupAgent(input: {
    readonly connection: BrowserResolvedConnection;
    readonly sessionDir: string;
    readonly agentId: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<boolean> {
    if (input.agentId === 'main' || input.agentId === '') return false;
    const hostTarget = egoHostTargetKey(input.connection);
    const verifiedEntries = async () => (await this.readBindingsForAgent(input.sessionDir, input.agentId, { throwOnError: true }))
      .filter((entry) =>
        entry.binding.bindingKey !== undefined
        && entry.binding.agentId === input.agentId
        && entry.binding.connectionId === input.connection.id
        && hostPartOfTargetKey(entry.binding.targetKey) === hostTarget);
    const initialEntries = await verifiedEntries();
    if (initialEntries.length === 0) return false;
    const cleanupKey = `${input.connection.id}\0${hostTarget}\0cleanup\0${input.sessionDir}\0${input.agentId}`;
    const lockKeys = [
      cleanupKey,
      ...initialEntries.map((entry) => entry.binding.bindingKey!),
    ];
    return this.lockAll(lockKeys, async () => {
      const entries = await verifiedEntries();
      if (entries.length === 0) return false;
      const sshHost = this.remoteSshHost(input.connection);
      const remoteHost = sshHost === undefined ? undefined : await this.connectRemote(sshHost, input.signal);
      const resolution = remoteHost === undefined
        ? await this.resolve(input.connection, input.signal)
        : await resolveRemoteEgoCli(remoteHost, input.connection.type === 'ego-lite' ? input.connection.cliPath : undefined, input.signal);
      const targets: EgoCleanupTarget[] = entries.flatMap((entry) => {
        if (entry.binding.unownedPrimary === true) return [];
        const spaceId = egoNumericSpaceId(entry.binding.spaceId);
        if (spaceId === undefined) return [];
        return [{
          name: entry.binding.name,
          spaceId,
          ...(entry.binding.profileId !== undefined ? { profileId: entry.binding.profileId } : {}),
        }];
      });
      const ownedSpaceIds = [...new Set(entries.flatMap((entry) => entry.binding.ownedSpaceIds ?? []))];
      if (targets.length === 0 && ownedSpaceIds.length === 0) {
        for (const entry of entries) {
          if (entry.binding.unownedPrimary === true) {
            await this.reconcileAgentLease(input.sessionDir, entry.storageKey, entry.binding, []);
          }
        }
        return entries.some((entry) => entry.binding.unownedPrimary === true);
      }
      if (resolution.kind !== 'found') {
        throw new BrowserError('browser.execution_failed', resolution.kind === 'choose' ? 'Choose one Ego Lite CLI path before cleaning up spaces' : 'Ego Lite CLI is unavailable for subagent space cleanup');
      }
      const timeoutMs = input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.floor(input.timeoutMs)
        : EGO_CLEANUP_TIMEOUT_MS;
      const deadline = new AbortController();
      const timeoutError = new EgoRunTimeoutError(`Ego Lite cleanup timed out after ${String(timeoutMs)}ms`);
      const timer = setTimeout(() => deadline.abort(timeoutError), timeoutMs);
      timer.unref?.();
      const execSignal = mergeSignals(input.signal, deadline.signal);
      const remoteRunDir = remoteHost === undefined ? undefined : remoteEgoJoin(remoteHost.homeDir, '.kiki', 'tmp', 'remote-ego', randomUUID());
      const exitTracker = { exitConfirmed: true };
      const script = egoCleanupScript({ name: targets[0]?.name ?? entries[0]!.binding.name, targets, spaceIds: ownedSpaceIds, ownedSpaceIds });
      try {
        const result = remoteHost !== undefined && remoteRunDir !== undefined
          ? await this.runOn(
            { files: remoteHost.files, processes: remoteHost.processes, platform: remoteHost.platform, remote: true, scriptSubdir: 'scripts', exitTracker },
            resolution.path,
            input.connection,
            remoteRunDir,
            script,
            execSignal,
            undefined,
            true,
          )
          : await this.run(
            resolution.path,
            input.connection,
            input.sessionDir,
            script,
            execSignal,
            undefined,
            true,
          );
        const output = `${result.stdout}\n${result.stderr}`;
        const finish = result.code === 0 ? parseMarker(output, FINISH) : undefined;
        if (result.code !== 0 || finish === undefined) {
          throw new BrowserError('browser.execution_failed', result.stderr.trim() || result.stdout.trim() || 'Ego Lite subagent space cleanup did not confirm completion');
        }
        const stillAlive = finish.closed === true ? [] : parseOwnedMarker(output);
        for (const entry of entries) {
          await this.reconcileAgentLease(input.sessionDir, entry.storageKey, entry.binding, stillAlive);
        }
        if (finish.errors !== undefined && finish.errors.length > 0) {
          const detail = finish.errors
            .map((entry) => (entry.spaceId !== undefined ? `space ${String(entry.spaceId)}: ${entry.message}` : entry.message))
            .join('; ');
          throw new BrowserError('browser.execution_failed', `Failed to close owned Ego Lite space(s): ${detail}`);
        }
        return true;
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
  }
}

function parseTabs(output: string, spaceId?: string, profileId?: string): readonly BrowserTab[] | undefined {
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
      const pageInstance = parseOptionalId(record['pageInstance'] ?? record['targetId'] ?? record['pageId'] ?? record['id']) ?? prev?.pageInstance;
      byLabel.set(label, {
        ...prev,
        tabId: label,
        targetId: label,
        label,
        title: typeof record['title'] === 'string' ? record['title'] : prev?.title,
        url: typeof record['url'] === 'string' ? record['url'] : prev?.url,
        active: typeof record['active'] === 'boolean' ? record['active'] : prev?.active,
        ...(spaceId !== undefined ? { spaceId } : {}),
        ...(pageInstance !== undefined ? { pageInstance } : {}),
        ...(profileId !== undefined ? { profileId } : {}),
      });
    }
    return [...byLabel.values()];
  } catch {
    return undefined;
  }
}

export function egoTabBody(action: 'list' | 'open' | 'select' | 'close'): string {
  if (action === 'list') return `const pages = await task.pages();\nconst tabs = await task.tabs();\nconsole.log(${JSON.stringify(TABS)} + JSON.stringify([].concat(pages ?? [], tabs ?? [])));`;
  if (action === 'open') return `const opened = await task.newPage();\nif (__kikiBound.url) await opened.goto(__kikiBound.url);\nconst __kikiPi = typeof __kikiPageInstanceOf === "function" ? __kikiPageInstanceOf(opened) : undefined;\nconsole.log(${JSON.stringify(PAGE)} + JSON.stringify({ label: opened && opened.label, ...(__kikiPi !== undefined ? { pageInstance: __kikiPi } : {}) }));`;
  if (action === 'select') return `let __kikiPi;\nif (typeof task.tabs === "function") { const __kikiTabs = await task.tabs(); const __kikiTab = Array.isArray(__kikiTabs) ? __kikiTabs.find((tab) => tab && tab.label === __kikiBound.label) : undefined; __kikiPi = typeof __kikiPageInstanceOf === "function" ? __kikiPageInstanceOf(__kikiTab) : undefined; }\nconsole.log(${JSON.stringify(PAGE)} + JSON.stringify({ label: __kikiBound.label, ...(__kikiPi !== undefined ? { pageInstance: __kikiPi } : {}) }));`;
  return `const found = (await task.tabs()).find((tab) => tab && tab.label === __kikiBound.label);\nif (!found || !found.label || found.openedBy !== 'agent') console.log(${JSON.stringify(REFUSED)});\nelse { await task.page(found.label).close(); console.log(${JSON.stringify(PAGE)} + JSON.stringify({ label: found.label })); }`;
}

export function egoUserOutput(result: { readonly stdout: string; readonly stderr: string }): string {
  const isInternalMarker = (line: string): boolean =>
    line.startsWith(PRELUDE)
    || line.startsWith(FINISH)
    || line.startsWith(TABS)
    || line.startsWith(PAGE)
    || line.startsWith(OWNED)
    || line.startsWith(PROFILES)
    || line.startsWith(PROFILE_REQUIRED)
    || line.startsWith(PROFILE_MISMATCH)
    || line.startsWith(PAGE_MISMATCH)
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
