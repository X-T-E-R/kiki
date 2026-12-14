import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { parse as parseTomlText, stringify as stringifyToml } from 'smol-toml';
import { z } from 'zod';
import type { IConfigRegistry } from '@kiki/agent-core-v2';
import { readSpaceHome } from '@kiki/agent-core-v2/app/bootstrap/spaceHome';
import { LOCAL_CONFIG_KEY } from '@kiki/agent-core-v2/app/config/configLayers';
import { serializeMemoryMarkdown } from '@kiki/agent-core-v2/app/memory/memoryMarkdown';
import type { IMemoryScopes, MemoryScope } from '@kiki/agent-core-v2/app/memory/memoryScopes';
import type { IMemoryStore } from '@kiki/agent-core-v2/app/memory/memoryStore';
import { loadNativeAgeX25519Cipher, type AgeX25519Cipher } from '@kiki/agent-core-v2/app/sync/credentialEnvelope';
import type { IHostFsWatchService } from '@kiki/agent-core-v2/os/interface/hostFsWatch';
import { spaceRecordSchema } from '@kiki/protocol';
import { readPrivateFile, writePrivateFile } from '../auth/privateFiles';
import { discoverMemoryScopes } from '../portableSpace/liveSpace';
import { isUnitId, sameUnit, unitHash } from '../portableSpace/mergeEngine';
import { checkedPath, missing, readBounded, writeFileAtomic } from '../portableSpace/spaceFiles';
import { domainForFile, toUnitsWithExcluded, type SpaceUnit, type Units } from '../portableSpace/treeProjection';
import {
  computeEffectiveCredentialScopeFingerprint,
  grantCredentialShare,
  pullVerifiedCredentials,
  revokeCredentialShare,
  rotateCredentialShare,
  verifyCredentialGrantRecord,
} from './credentials';
import {
  applyMemoryUnitOp,
  applyUnitsToSpaceHome,
  formatMemoryScopePath,
  isExternalAssetDescriptor,
  isSkillUnitPlatformExcluded,
} from './diskApply';
import { ON_DEMAND_TRANSPORT_PATH, scanPersonalSyncHome } from './homeScan';
import {
  computeSasConfirmCode,
  deviceAllowedSpaces,
  recipientsForSpace,
  unwrapMembershipSpaceKeys,
  verifyMembershipUpdate,
} from './membership';
import { decideUnit, deserializedUnits, mergeUnitText, sameSyncUnit, serializedUnits } from './merge';
import {
  sanitizedConflictPreview,
  sanitizedUnitSummary,
  sanitizedUnitView,
  sanitizeUnitsForPersonalSync,
} from './sanitize';
import { createPersonalStoreClient, StoreRequestError, type PersonalStoreClient } from './storeClient';
import {
  canonicalMembershipPayload,
  deviceIdFromPublicKey,
  generateEd25519Keypair,
  generateSpaceKey,
  openSpacePayload,
  randomHex,
  sealSpacePayload,
  sha256Hex,
  signPayload,
  type AesGcmBox,
} from './vaultCrypto';

export interface PersonalSyncEngineDeps {
  readonly homeDir: string;
  readonly spaceId?: string;
  readonly baseHomeDir?: string;
  readonly spaceHomes?: Readonly<Record<string, string>>;
  readonly memory: Pick<IMemoryStore, 'list' | 'put' | 'delete' | 'get'>;
  readonly memoryScopes?: Pick<IMemoryScopes, 'listWorkspaceIds' | 'listProjectBindings'>;
  readonly configRegistry?: Pick<IConfigRegistry, 'getSection'>;
  readonly cipher?: AgeX25519Cipher;
  readonly reloadLive?: () => Promise<void>;
  readonly watchService?: Pick<IHostFsWatchService, 'watch'>;
  readonly subscriptionLedgerPath?: string;
  readonly log?: { warn(message: string): void; error?(message: string): void; info?(message: string): void };
  readonly platform?: string;
  readonly assetBudgetBytes?: number;
}

export class PersonalSyncError extends Error {
  constructor(readonly code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

type JoinPhase = 'uninitialized' | 'awaiting_approval' | 'awaiting_confirm' | 'joined';

interface DeviceState {
  deviceId: string;
  authPubKeyPem: string;
  authPrivateKeyPem: string;
  x25519Recipient: string;
  label?: string;
  vaultId?: string;
  storeUrl?: string;
  joinPhase?: JoinPhase;
  pendingSasCode?: string;
  pendingInviteId?: string;
  confirmedSpaces?: string[];
}

interface PendingSnapshotState {
  snapshotId: string;
  batchCount: number;
  receivedBatches: number[];
  lastSeq: number;
  units: Record<string, unknown>;
}

interface SpaceState {
  spaceId: string;
  paused: boolean;
  headSeq: number;
  appliedSeq: number;
  base: Record<string, unknown>;
  remote: Record<string, unknown>;
  baseSeqByRemote: number;
  localOnly: string[];
  conflicts: Record<string, Record<string, unknown>>;
  externalAssets: Record<string, unknown>[];
  missingDependencies?: string[];
  needsNewSession: boolean;
  lastSyncedAt?: string;
  lastError?: string;
  includePortableMemories: boolean;
  memoryProjectId?: string;
  importedMemoryIds?: string[];
  knownSubscribedIds?: string[];
  optedInOnDemand: string[];
  onDemandRemoved: string[];
  uploadedSeq: number;
  epochs: Record<string, string>;
  availability?: Record<string, string>;
  overrides?: Record<string, unknown>;
  pendingEpochSnapshot?: { epoch: number };
  pendingSnapshot?: PendingSnapshotState;
}

interface CommitOp {
  id: string;
  op: 'put' | 'delete';
  unit?: Record<string, unknown>;
}

interface CommitPayload {
  format: 'kiki.personal-sync-commit.v1';
  spaceId: string;
  baseSeq: number;
  full?: boolean;
  snapshotId?: string;
  snapshotBatchIndex?: number;
  snapshotBatchCount?: number;
  ops: CommitOp[];
}

interface SubscriptionContext {
  readonly expectedHashes: Record<string, string>;
  readonly managedUnitIds: Set<string>;
}

interface SpaceSyncPlan {
  readonly scan: {
    readonly units: Units;
    readonly invalid: { path: string; reason: string }[];
    readonly assets: { path: string; sha256: string; sizeBytes: number }[];
  };
  readonly subscription: SubscriptionContext;
  readonly allowedMemoryScopePaths: Set<string>;
  readonly baseUnits: Units;
  readonly remoteUnits: Units;
  readonly allIds: Set<string>;
  readonly ops: CommitOp[];
  readonly apply: Units;
  readonly applyDeletes: string[];
  readonly mergedUploads: Units;
  readonly pendingConflicts: { id: string; conflictKind: 'modify_modify' | 'delete_modify' | 'initial_divergence'; local: SpaceUnit | undefined; remote: SpaceUnit | undefined; base: SpaceUnit | undefined }[];
  readonly clearedConflictIds: Set<string>;
  readonly deletedBaseIds: Set<string>;
  readonly localOnly: Set<string>;
  readonly frozenPaths: Set<string>;
  readonly pendingUploadCount: number;
}

interface CycleOutcome {
  readonly conflict409?: boolean;
  readonly progressed?: boolean;
  readonly conflictBackoffMs?: number;
  readonly uploadBlockedByGap?: boolean;
}

interface CycleRunContext {
  readonly generation?: number;
  readonly signal?: AbortSignal;
  readonly requireRunning?: boolean;
}

const HASH_KEY = 'personal-sync';
const WATCH_DEBOUNCE_MS = 600;
const POLL_WAIT_MS = 15_000;
const RECONCILE_MS = 30_000;
const GAP_BACKOFF_BASE_MS = 1_000;
const CONFLICT_BACKOFF_BASE_MS = 1_000;
const CONFLICT_BACKOFF_MAX_MS = 15_000;
const MAX_IMMEDIATE_CONFLICT_RERUNS = 5;
const MAX_COMMIT_BATCH_BYTES = 8 * 1024 * 1024;
const ON_DEMAND_UNIT_ID = canonicalFileUnitId('instructions', ON_DEMAND_TRANSPORT_PATH);
const homesFileSchema = z.array(spaceRecordSchema);

function canonicalFileUnitId(domain: string, path: string): string {
  return `${domain}:${path.replaceAll('%', '%25').replaceAll('.', '%2E')}`;
}

function sameNormalizedPath(left: string, right: string): boolean {
  const a = normalize(resolve(left));
  const b = normalize(resolve(right));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function emptySpaceState(spaceId: string): SpaceState {
  return {
    spaceId,
    paused: false,
    headSeq: 0,
    appliedSeq: 0,
    base: {},
    remote: {},
    baseSeqByRemote: 0,
    localOnly: [],
    conflicts: {},
    externalAssets: [],
    missingDependencies: [],
    needsNewSession: false,
    includePortableMemories: false,
    importedMemoryIds: [],
    knownSubscribedIds: [],
    optedInOnDemand: [],
    onDemandRemoved: [],
    uploadedSeq: 0,
    epochs: {},
    availability: {},
    overrides: { pinned: {}, disabled: {}, modelOverrides: {} },
  };
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function memoryUnitId(scopePath: string, id: string): string {
  return `memories:${scopePath}/${id}.md`;
}

function memoryScopePathFromUnitId(id: string): string {
  const body = id.slice('memories:'.length);
  const slash = body.lastIndexOf('/');
  return slash > 0 ? body.slice(0, slash) : 'global';
}

function unitIdForPath(path: string): string | undefined {
  const domain = domainForFile(path);
  if (!domain) return undefined;
  return canonicalFileUnitId(domain, path);
}

function remoteRevisionTag(unit: SpaceUnit | undefined): string {
  return unit === undefined ? 'deleted' : unitHash(unit, HASH_KEY);
}

function parseExternalAssetDescriptor(unit: SpaceUnit): { path: string; sha256: string; sizeBytes: number; sourceHint?: string; platforms?: string[] } | undefined {
  if (!isExternalAssetDescriptor(unit) || !Buffer.isBuffer(unit.value)) return undefined;
  try {
    const parsed = JSON.parse(unit.value.toString('utf8')) as Record<string, unknown>;
    if (typeof parsed['path'] !== 'string' || typeof parsed['sha256'] !== 'string' || typeof parsed['sizeBytes'] !== 'number') return undefined;
    return {
      path: parsed['path'],
      sha256: parsed['sha256'],
      sizeBytes: parsed['sizeBytes'],
      sourceHint: typeof parsed['sourceHint'] === 'string' ? parsed['sourceHint'] : undefined,
      platforms: Array.isArray(parsed['platforms']) ? parsed['platforms'].filter((p): p is string => typeof p === 'string') : undefined,
    };
  } catch {
    return undefined;
  }
}

function chunkCommitOps(ops: CommitOp[]): CommitOp[][] {
  const batches: CommitOp[][] = [];
  let current: CommitOp[] = [];
  let currentBytes = 0;
  for (const op of ops) {
    const data = op.unit?.['data'];
    const size = (typeof data === 'string' ? data.length : 0) + 2048;
    if (current.length > 0 && currentBytes + size > MAX_COMMIT_BATCH_BYTES) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(op);
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export class PersonalSyncEngine {
  private readonly stateDir: string;
  private readonly cipher: AgeX25519Cipher;
  private readonly currentSpaceId: string;
  private device: DeviceState | undefined;
  private client: PersonalStoreClient | undefined;
  private spaces = new Map<string, SpaceState>();
  private membershipCache: Record<string, unknown> | undefined;
  private spaceKeys = new Map<string, Map<number, Buffer>>();
  private readonly loops = new Map<string, Promise<void>>();
  private readonly cycleChains = new Map<string, Promise<CycleOutcome>>();
  private readonly kicks = new Map<string, () => void>();
  private readonly pollAborters = new Map<string, AbortController>();
  private readonly reruns = new Map<string, boolean>();
  private readonly cycleErrors = new Map<string, string>();
  private readonly observedRemoteHeads = new Map<string, number>();
  private readonly conflictBackoffAttempts = new Map<string, number>();
  private readonly watchDebounceTimers = new Map<NodeJS.Timeout, number>();
  private readonly watcherGenerations = new Map<{ dispose(): unknown }, number>();
  private readonly manualControllers = new Set<AbortController>();
  private readonly manualFlights = new Set<Promise<void>>();
  private running = false;
  private runGeneration = 0;
  private stopController: AbortController | undefined;
  private startFlight: Promise<void> | undefined;
  private watchers: { dispose(): unknown }[] = [];
  private reconcileTimer: NodeJS.Timeout | undefined;
  private startReady: Promise<void> | undefined;
  private knownCredentialRevisions = new Map<string, string>();
  private knownCredentialGrantVersions = new Map<string, number>();
  private credentialRevisionsLoaded = false;
  private credentialError: string | undefined;

  constructor(private readonly deps: PersonalSyncEngineDeps) {
    this.stateDir = join(deps.homeDir, 'personal-sync');
    this.cipher = deps.cipher ?? loadNativeAgeX25519Cipher();
    this.currentSpaceId = deps.spaceId ?? 'main';
  }

  private logWarn(message: string): void {
    this.deps.log?.warn(`personal-sync: ${message}`);
  }

  private isGenerationActive(generation: number, signal?: AbortSignal): boolean {
    return this.running && this.runGeneration === generation && signal?.aborted !== true;
  }

  private deactivateGeneration(generation: number, controller: AbortController): void {
    if (this.runGeneration !== generation) return;
    this.running = false;
    if (this.stopController === controller) this.stopController = undefined;
  }

  private isAbortError(error: unknown, signal?: AbortSignal): boolean {
    return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
  }

  private latestSpaceEpoch(spaceId: string): number {
    const epochs = this.spaceKeys.get(spaceId);
    if (!epochs || epochs.size === 0) return 0;
    return Math.max(...epochs.keys());
  }

  private recordObservedRemoteHead(spaceId: string, seq: number): void {
    if (!Number.isFinite(seq) || seq < 0) return;
    const prev = this.observedRemoteHeads.get(spaceId) ?? 0;
    if (seq > prev) this.observedRemoteHeads.set(spaceId, seq);
  }

  private clearWatchDebounceTimers(generation?: number): void {
    for (const [timer, ownerGeneration] of this.watchDebounceTimers) {
      if (generation !== undefined && ownerGeneration !== generation) continue;
      clearTimeout(timer);
      this.watchDebounceTimers.delete(timer);
    }
  }

  private async disposeWatchers(generation?: number): Promise<void> {
    this.clearWatchDebounceTimers(generation);
    let toDispose: { dispose(): unknown }[];
    if (generation === undefined) {
      toDispose = this.watchers;
      this.watchers = [];
      this.watcherGenerations.clear();
    } else {
      toDispose = [];
      const retained: { dispose(): unknown }[] = [];
      for (const watcher of this.watchers) {
        if (this.watcherGenerations.get(watcher) === generation) {
          toDispose.push(watcher);
          this.watcherGenerations.delete(watcher);
        } else {
          retained.push(watcher);
        }
      }
      this.watchers = retained;
    }
    for (const watcher of toDispose) {
      try {
        await watcher.dispose();
      } catch {
      }
    }
  }

  private awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise<T | undefined>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        resolvePromise(undefined);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolvePromise(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) resolvePromise(undefined);
          else rejectPromise(error);
        },
      );
    });
  }

  private async readJson<T>(path: string): Promise<T | undefined> {
    try {
      return JSON.parse((await readFile(path)).toString('utf8')) as T;
    } catch {
      return undefined;
    }
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, JSON.stringify(value, null, 2));
  }

  private async loadDevice(): Promise<DeviceState | undefined> {
    this.device ??= await this.readJson<DeviceState>(join(this.stateDir, 'device.json'));
    return this.device;
  }

  private async saveDevice(): Promise<void> {
    if (this.device) await writePrivateFile(join(this.stateDir, 'device.json'), JSON.stringify(this.device, null, 2));
  }

  private async ensureClientLoaded(): Promise<DeviceState | undefined> {
    const device = await this.loadDevice();
    if (device?.vaultId && device.storeUrl && !this.client) {
      this.client = createPersonalStoreClient({
        baseUrl: device.storeUrl,
        deviceId: device.deviceId,
        privateKeyPem: device.authPrivateKeyPem,
      });
    }
    return device;
  }

  private async resolveSpaceHome(spaceId: string): Promise<string> {
    const explicit = this.deps.spaceHomes?.[spaceId];
    if (explicit !== undefined) return resolve(explicit);
    if (spaceId === this.currentSpaceId) return resolve(this.deps.homeDir);
    const mainHomeDir = resolve(this.deps.baseHomeDir ?? this.deps.homeDir);
    if (spaceId === 'main') return mainHomeDir;
    let text: string | undefined;
    try {
      text = await readFile(join(mainHomeDir, 'homes.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (text !== undefined) {
      const records = homesFileSchema.parse(JSON.parse(text));
      const record = records.find((entry) => entry.id === spaceId);
      if (record !== undefined && isAbsolute(record.path)) {
        const inspected = readSpaceHome(record.path);
        if (
          inspected.diagnostic === undefined
          && inspected.space !== undefined
          && inspected.space.id === spaceId
          && !sameNormalizedPath(record.path, this.deps.homeDir)
          && !sameNormalizedPath(record.path, mainHomeDir)
        ) {
          return resolve(record.path);
        }
      }
    }
    throw new PersonalSyncError('SPACE_HOME_UNMAPPED', `Space '${spaceId}' is not mapped to a distinct registered local home`);
  }

  private async resolveDistinctSpaceHomes(spaceIds: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const seenPaths = new Map<string, string>();
    for (const spaceId of spaceIds) {
      const home = await this.resolveSpaceHome(spaceId);
      const norm = process.platform === 'win32' ? normalize(home).toLowerCase() : normalize(home);
      const existingOwner = seenPaths.get(norm);
      if (existingOwner !== undefined && existingOwner !== spaceId) {
        throw new PersonalSyncError('SPACE_HOME_UNMAPPED', `Spaces '${existingOwner}' and '${spaceId}' resolve to the same home directory`);
      }
      seenPaths.set(norm, spaceId);
      map.set(spaceId, home);
    }
    return map;
  }

  private async ensureX25519(): Promise<{ identity: string; recipient: string }> {
    const keyPath = join(this.deps.homeDir, 'credentials', 'device-x25519.key');
    try {
      const raw = (await readPrivateFile(keyPath)).toString('utf8').trim();
      if (raw.startsWith('AGE-SECRET-KEY-1')) {
        return { identity: raw, recipient: await this.cipher.recipientFromIdentity(raw) };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const generated = await this.cipher.generateX25519Keypair();
    await writePrivateFile(keyPath, `${generated.identity}\n`);
    return generated;
  }

  private async readX25519Identity(): Promise<string | undefined> {
    try {
      const raw = (await readPrivateFile(join(this.deps.homeDir, 'credentials', 'device-x25519.key'))).toString('utf8').trim();
      return raw.startsWith('AGE-SECRET-KEY-1') ? raw : undefined;
    } catch {
      return undefined;
    }
  }

  private async loadSpaceState(spaceId: string): Promise<SpaceState> {
    let state = this.spaces.get(spaceId);
    if (!state) {
      state = (await this.readJson<SpaceState>(join(this.stateDir, 'spaces', spaceId, 'state.json'))) ?? emptySpaceState(spaceId);
      if (!Array.isArray(state.onDemandRemoved)) state.onDemandRemoved = [];
      if (!Array.isArray(state.importedMemoryIds)) state.importedMemoryIds = [];
      if (!Array.isArray(state.knownSubscribedIds)) state.knownSubscribedIds = [];
      if (!Array.isArray(state.missingDependencies)) state.missingDependencies = [];
      if (typeof state.appliedSeq !== 'number') state.appliedSeq = 0;
      if (!isRecord(state.availability)) state.availability = {};
      if (!isRecord(state.overrides)) state.overrides = { pinned: {}, disabled: {}, modelOverrides: {} };
      this.spaces.set(spaceId, state);
    }
    return state;
  }

  private async saveSpaceState(state: SpaceState): Promise<void> {
    await this.writeJson(join(this.stateDir, 'spaces', state.spaceId, 'state.json'), state);
  }

  private stateOverrides(state: SpaceState): { pinned: Record<string, unknown>; disabled: Record<string, unknown>; modelOverrides: Record<string, unknown> } {
    const overrides = state.overrides ?? {};
    const result = {
      pinned: isRecord(overrides['pinned']) ? overrides['pinned'] : {},
      disabled: isRecord(overrides['disabled']) ? overrides['disabled'] : {},
      modelOverrides: isRecord(overrides['modelOverrides']) ? overrides['modelOverrides'] : {},
    };
    state.overrides = { pinned: result.pinned, disabled: result.disabled, modelOverrides: result.modelOverrides };
    return result;
  }

  private stateAvailability(state: SpaceState): Record<string, string> {
    if (!isRecord(state.availability)) state.availability = {};
    return state.availability;
  }

  private requireClient(): { client: PersonalStoreClient; device: DeviceState; vaultId: string } {
    if (!this.client || !this.device?.vaultId) throw new Error('Personal sync is not initialized on this device');
    return { client: this.client, device: this.device, vaultId: this.device.vaultId };
  }

  private isSpaceConfirmed(spaceId: string): boolean {
    if (!this.device?.vaultId) return false;
    if ((this.device.joinPhase ?? 'joined') !== 'joined') return false;
    return Array.isArray(this.device.confirmedSpaces) && this.device.confirmedSpaces.includes(spaceId);
  }

  private assertSpaceConfirmed(spaceId: string): void {
    if (!this.device?.vaultId) throw new PersonalSyncError('NOT_JOINING', 'Personal sync is not initialized on this device');
    if ((this.device.joinPhase ?? 'joined') !== 'joined') {
      throw new PersonalSyncError('NOT_CONFIRMED', `Cannot sync before join is confirmed (phase: ${this.device.joinPhase})`);
    }
    if (!Array.isArray(this.device.confirmedSpaces) || !this.device.confirmedSpaces.includes(spaceId)) {
      throw new PersonalSyncError('NOT_CONFIRMED', `Space '${spaceId}' has not been confirmed on this device`);
    }
  }

  private async loadTrustAnchor(): Promise<Record<string, unknown> | undefined> {
    if (this.membershipCache !== undefined) return this.membershipCache;
    const anchor = await this.readJson<Record<string, unknown>>(join(this.stateDir, 'membership-anchor.json'));
    if (anchor && isRecord(anchor) && this.device?.vaultId !== undefined && anchor['vaultId'] === this.device.vaultId) {
      this.membershipCache = anchor;
      return anchor;
    }
    return undefined;
  }

  private async refreshMembership(signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('PersonalSyncEngine stopped');
    await this.ensureClientLoaded();
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('PersonalSyncEngine stopped');
    const { client, vaultId } = this.requireClient();
    const { membership } = signal === undefined
      ? await client.getVault(vaultId)
      : await client.getVault(vaultId, signal);
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('PersonalSyncEngine stopped');
    if (!isRecord(membership)) throw new Error('Store returned invalid membership');
    const trusted = await this.loadTrustAnchor();
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('PersonalSyncEngine stopped');
    await verifyMembershipUpdate({ trusted, membership, vaultId, client, signal });
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('PersonalSyncEngine stopped');
    const previousEpoch = typeof this.membershipCache?.['keyEpoch'] === 'number' ? this.membershipCache['keyEpoch'] : 0;
    this.membershipCache = membership;
    const epoch = typeof membership['keyEpoch'] === 'number' ? membership['keyEpoch'] : 1;
    if (epoch !== previousEpoch || this.spaceKeys.size === 0) await this.unwrapSpaceKeys(membership);
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('PersonalSyncEngine stopped');
    await this.writeJson(join(this.stateDir, 'membership-anchor.json'), membership);
    return membership;
  }

  private async signMembership(draft: Record<string, unknown>): Promise<Record<string, unknown>> {
    const device = await this.loadDevice();
    if (!device) throw new Error('device not initialized');
    const unsigned = { ...draft, signerDeviceId: device.deviceId, updatedAt: new Date().toISOString() };
    const signature = signPayload(device.authPrivateKeyPem, canonicalMembershipPayload(unsigned));
    return { ...unsigned, signatureBase64: signature };
  }

  private async unwrapSpaceKeys(membership: Record<string, unknown>): Promise<void> {
    const identity = await this.readX25519Identity();
    if (!identity) return;
    await unwrapMembershipSpaceKeys({
      membership,
      selfDeviceId: this.device?.deviceId,
      identity,
      cipher: this.cipher,
      spaceKeys: this.spaceKeys,
    });
  }

  private spaceKey(spaceId: string, epoch?: number): Buffer {
    const epochs = this.spaceKeys.get(spaceId);
    if (!epochs || epochs.size === 0) throw new Error(`No space key available for ${spaceId}`);
    const wanted = epoch ?? Math.max(...epochs.keys());
    const key = epochs.get(wanted);
    if (!key) throw new Error(`Space key epoch ${wanted} unavailable for ${spaceId}`);
    return key;
  }

  async initialized(): Promise<boolean> {
    return (await this.loadDevice())?.vaultId !== undefined;
  }

  async initVault(input: { storeUrl: string; spaceIds: string[]; vaultId?: string; deviceLabel?: string }): Promise<{ vaultId: string; deviceId: string }> {
    if (await this.initialized()) throw new PersonalSyncError('ALREADY_INITIALIZED', 'Personal sync already initialized; leave before re-initializing');
    const uniqueSpaces = [...new Set(input.spaceIds)];
    await this.resolveDistinctSpaceHomes(uniqueSpaces);
    const keypair = generateEd25519Keypair();
    const deviceId = deviceIdFromPublicKey(keypair.publicKeyPem);
    const x25519 = await this.ensureX25519();
    const vaultId = input.vaultId ?? randomHex(16);
    const client = createPersonalStoreClient({ baseUrl: input.storeUrl, deviceId, privateKeyPem: keypair.privateKeyPem });
    const pendingKeys = new Map<string, Map<number, Buffer>>();
    const spaceKeys: Record<string, unknown> = {};
    for (const spaceId of uniqueSpaces) {
      const key = generateSpaceKey();
      const wrapped = await this.cipher.encryptMultiRecipient(key, [x25519.recipient]);
      spaceKeys[spaceId] = { epoch: 1, wrappedKeys: [{ epoch: 1, ciphertextBase64: wrapped.toString('base64') }] };
      pendingKeys.set(spaceId, new Map([[1, key]]));
    }
    const deviceEntry = {
      deviceId,
      authPubKeyPem: keypair.publicKeyPem,
      x25519Recipient: x25519.recipient,
      ...(input.deviceLabel === undefined ? {} : { label: input.deviceLabel }),
      platform: this.deps.platform ?? process.platform,
      joinedAt: new Date().toISOString(),
    };
    const draft: Record<string, unknown> = {
      format: 'kiki.personal-sync-membership.v1',
      vaultId,
      version: 1,
      keyEpoch: 1,
      activeDevices: [deviceEntry],
      revokedDeviceIds: [],
      spaceKeys,
    };
    const unsigned = { ...draft, signerDeviceId: deviceId, updatedAt: new Date().toISOString() };
    const membership = { ...unsigned, signatureBase64: signPayload(keypair.privateKeyPem, canonicalMembershipPayload(unsigned)) };
    await client.createVault(vaultId, membership);
    this.device = {
      deviceId,
      authPubKeyPem: keypair.publicKeyPem,
      authPrivateKeyPem: keypair.privateKeyPem,
      x25519Recipient: x25519.recipient,
      ...(input.deviceLabel === undefined ? {} : { label: input.deviceLabel }),
      vaultId,
      storeUrl: input.storeUrl,
      joinPhase: 'joined',
      confirmedSpaces: uniqueSpaces,
    };
    this.client = client;
    for (const [spaceId, epochs] of pendingKeys) this.spaceKeys.set(spaceId, epochs);
    this.membershipCache = membership;
    await mkdir(join(this.stateDir, 'spaces'), { recursive: true });
    await this.saveDevice();
    await this.writeJson(join(this.stateDir, 'membership-anchor.json'), membership);
    for (const spaceId of uniqueSpaces) {
      const state = emptySpaceState(spaceId);
      await this.saveSpaceState(state);
    }
    await this.start();
    return { vaultId, deviceId };
  }

  private async firstJoinScan(spaceHome: string, state: SpaceState): Promise<void> {
    const scan = await scanPersonalSyncHome(spaceHome, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    const { units } = toUnitsWithExcluded(scan.files, this.deps.configRegistry, { unknownSectionScope: 'machine' });
    sanitizeUnitsForPersonalSync(units);
    for (const id of units.keys()) {
      if (state.remote[id] === undefined && !state.localOnly.includes(id)) {
        state.localOnly.push(id);
      }
    }
  }

  async createInvite(): Promise<Record<string, unknown>> {
    await this.ensureClientLoaded();
    const { client, vaultId } = this.requireClient();
    const inviteId = randomHex(8);
    const sasCode = randomBytes(3).toString('hex').toUpperCase();
    await client.createInvite(vaultId, inviteId, sha256Hex(sasCode));
    const storeUrl = this.device?.storeUrl ?? '';
    const joinUri = `kiki-sync://join?vault=${encodeURIComponent(vaultId)}&invite=${encodeURIComponent(inviteId)}&sas=${encodeURIComponent(sasCode)}&store=${encodeURIComponent(storeUrl)}`;
    return { inviteId, vaultId, sasCode, joinUri, expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(), createdAt: new Date().toISOString(), status: 'pending' };
  }

  async cancelInvite(inviteId: string): Promise<void> {
    await this.ensureClientLoaded();
    const { client, vaultId } = this.requireClient();
    await client.cancelInvite(vaultId, inviteId);
  }

  parseJoinUri(joinUri: string): { vaultId: string; inviteId: string; sasCode: string; storeUrl: string } {
    const url = new URL(joinUri);
    const vaultId = url.searchParams.get('vault') ?? '';
    const inviteId = url.searchParams.get('invite') ?? '';
    const sasCode = url.searchParams.get('sas') ?? '';
    const storeUrl = url.searchParams.get('store') ?? '';
    if (!vaultId || !inviteId || !sasCode || !storeUrl) throw new Error('Invalid join URI: missing vault, invite, sas or store');
    return { vaultId, inviteId, sasCode, storeUrl };
  }

  private sasConfirmCode(inviteId: string, deviceId: string, authPubKeyPem: string, x25519Recipient: string): string {
    return computeSasConfirmCode(inviteId, deviceId, authPubKeyPem, x25519Recipient);
  }

  async submitJoin(joinUri: string, deviceLabel?: string): Promise<{ deviceId: string; vaultId: string; sasConfirmCode: string }> {
    if (await this.initialized()) throw new PersonalSyncError('ALREADY_INITIALIZED', 'Personal sync already initialized; leave before joining another vault');
    const parsed = this.parseJoinUri(joinUri);
    const keypair = generateEd25519Keypair();
    const deviceId = deviceIdFromPublicKey(keypair.publicKeyPem);
    const x25519 = await this.ensureX25519();
    const deviceEntry = {
      deviceId,
      authPubKeyPem: keypair.publicKeyPem,
      x25519Recipient: x25519.recipient,
      ...(deviceLabel === undefined ? {} : { label: deviceLabel }),
      platform: this.deps.platform ?? process.platform,
      joinedAt: new Date().toISOString(),
    };
    const client = createPersonalStoreClient({ baseUrl: parsed.storeUrl, deviceId, privateKeyPem: keypair.privateKeyPem });
    await client.submitJoinRequest(parsed.vaultId, parsed.inviteId, deviceEntry, sha256Hex(parsed.sasCode));
    const sasConfirmCode = this.sasConfirmCode(parsed.inviteId, deviceId, keypair.publicKeyPem, x25519.recipient);
    this.device = {
      deviceId,
      authPubKeyPem: keypair.publicKeyPem,
      authPrivateKeyPem: keypair.privateKeyPem,
      x25519Recipient: x25519.recipient,
      ...(deviceLabel === undefined ? {} : { label: deviceLabel }),
      vaultId: parsed.vaultId,
      storeUrl: parsed.storeUrl,
      joinPhase: 'awaiting_approval',
      pendingSasCode: sasConfirmCode,
      pendingInviteId: parsed.inviteId,
      confirmedSpaces: [],
    };
    this.client = client;
    await mkdir(join(this.stateDir, 'spaces'), { recursive: true });
    await this.saveDevice();
    return { deviceId, vaultId: parsed.vaultId, sasConfirmCode };
  }

  async cancelPendingJoin(): Promise<void> {
    const device = await this.ensureClientLoaded();
    if (!device?.vaultId || (device.joinPhase !== 'awaiting_approval' && device.joinPhase !== 'awaiting_confirm')) {
      throw new PersonalSyncError('NOT_PENDING', 'No pending join to cancel');
    }
    if (device.joinPhase === 'awaiting_approval' && this.client) {
      try {
        await this.client.withdrawJoinRequest(device.vaultId, device.deviceId);
      } catch (error) {
        if (!(error instanceof StoreRequestError && (error.status === 404 || error.status === 403 || error.status === 410))) {
          this.logWarn(`withdraw join request failed during cancel: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    await this.resetDeviceIdentity();
  }

  private async resetDeviceIdentity(): Promise<void> {
    this.device = undefined;
    this.client = undefined;
    this.membershipCache = undefined;
    this.spaceKeys.clear();
    this.spaces.clear();
    this.cycleErrors.clear();
    this.observedRemoteHeads.clear();
    this.conflictBackoffAttempts.clear();
    this.reruns.clear();
    this.knownCredentialRevisions.clear();
    this.knownCredentialGrantVersions.clear();
    this.credentialRevisionsLoaded = false;
    this.credentialError = undefined;
    await rm(join(this.stateDir, 'device.json'), { force: true });
    await rm(join(this.stateDir, 'membership-anchor.json'), { force: true });
    await rm(join(this.stateDir, 'credential-revisions.json'), { force: true });
    await rm(join(this.stateDir, 'spaces'), { recursive: true, force: true });
  }

  async joinApproved(): Promise<boolean> {
    await this.ensureClientLoaded();
    if (!this.client || !this.device?.vaultId) return false;
    try {
      await this.refreshMembership();
      const devices = Array.isArray(this.membershipCache?.['activeDevices']) ? this.membershipCache?.['activeDevices'] as Record<string, unknown>[] : [];
      if (devices.some((entry) => entry['deviceId'] === this.device?.deviceId)) {
        if (this.device.joinPhase === 'awaiting_approval') {
          this.device.joinPhase = 'awaiting_confirm';
          await this.saveDevice();
        }
        return true;
      }
      return false;
    } catch (error) {
      if (error instanceof StoreRequestError && (error.status === 403 || error.status === 404 || error.status === 401)) return false;
      throw error;
    }
  }

  private async grantedSpacesForSelf(membership: Record<string, unknown>): Promise<string[]> {
    const device = await this.loadDevice();
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const selfEntry = devices.find((entry) => entry['deviceId'] === device?.deviceId);
    const allSpaceIds = Object.keys(isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {});
    if (!selfEntry) return [];
    return this.deviceAllowedSpaces(selfEntry, allSpaceIds);
  }

  async joinPreview(): Promise<{ toReceive: { unitId: string; path: string; domain: string }[]; toKeepLocal: { unitId: string; path: string; domain: string }[]; conflicts: Record<string, unknown>[]; spaceIds: string[] }> {
    await this.ensureClientLoaded();
    const membership = await this.refreshMembership();
    const spaceIds = await this.grantedSpacesForSelf(membership);
    const spaceHomeMap = await this.resolveDistinctSpaceHomes(spaceIds);
    const toReceive: { unitId: string; path: string; domain: string }[] = [];
    const toKeepLocal: { unitId: string; path: string; domain: string }[] = [];
    const conflicts: Record<string, unknown>[] = [];
    for (const spaceId of spaceIds) {
      const spaceHome = spaceHomeMap.get(spaceId)!;
      const scan = await scanPersonalSyncHome(spaceHome, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
      const { units: localUnits } = toUnitsWithExcluded(scan.files, this.deps.configRegistry, { unknownSectionScope: 'machine' });
      sanitizeUnitsForPersonalSync(localUnits);
      const state = await this.loadSpaceState(spaceId);
      await this.catchUpRemote(spaceId, state);
      const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
      for (const [id, remoteUnit] of remoteUnits) {
        const local = localUnits.get(id);
        if (local === undefined) {
          toReceive.push({ unitId: id, path: remoteUnit.path, domain: remoteUnit.domain });
        } else if (!sameUnit(local, remoteUnit)) {
          conflicts.push({
            unitId: id,
            kind: 'initial_divergence',
            path: remoteUnit.path,
            domain: remoteUnit.domain,
            localSummary: sanitizedUnitSummary(local),
            remoteSummary: sanitizedUnitSummary(remoteUnit),
            state: 'open',
            detectedAt: new Date().toISOString(),
          });
        }
      }
      for (const [id, localUnit] of localUnits) {
        if (!remoteUnits.has(id)) toKeepLocal.push({ unitId: id, path: localUnit.path, domain: localUnit.domain });
      }
    }
    return { toReceive, toKeepLocal, conflicts, spaceIds };
  }

  async joinConfirm(): Promise<{ spaceIds: string[] }> {
    const device = await this.ensureClientLoaded();
    if (!device?.vaultId) throw new PersonalSyncError('NOT_JOINING', 'No join in progress');
    const membership = await this.refreshMembership();
    const spaceIds = await this.grantedSpacesForSelf(membership);
    if (spaceIds.length === 0) throw new PersonalSyncError('NOT_APPROVED', 'This device is not approved for any space yet');
    const spaceHomeMap = await this.resolveDistinctSpaceHomes(spaceIds);
    for (const spaceId of spaceIds) {
      const state = await this.loadSpaceState(spaceId);
      await this.catchUpRemote(spaceId, state);
      await this.firstJoinScan(spaceHomeMap.get(spaceId)!, state);
      await this.saveSpaceState(state);
    }
    device.joinPhase = 'joined';
    device.confirmedSpaces = spaceIds;
    delete device.pendingSasCode;
    delete device.pendingInviteId;
    await this.saveDevice();
    await this.start();
    for (const spaceId of spaceIds) this.kick(spaceId);
    return { spaceIds };
  }

  async listJoinRequests(): Promise<Record<string, unknown>[]> {
    await this.ensureClientLoaded();
    const { client, vaultId } = this.requireClient();
    const { requests } = await client.listJoinRequests(vaultId);
    return requests.map((request) => {
      const device = isRecord(request['device']) ? request['device'] : {};
      const inviteId = str(request['inviteId']);
      return {
        ...request,
        sasConfirmCode: this.sasConfirmCode(inviteId, str(device['deviceId']), str(device['authPubKeyPem']), str(device['x25519Recipient'])),
      };
    });
  }

  async approveJoin(
    deviceId?: string,
    options?: { expectedSasCode?: string; expectedInviteId?: string; spaces?: string[] },
  ): Promise<{ approved: string[]; sasConfirmCode?: string }> {
    await this.ensureClientLoaded();
    const { client, vaultId } = this.requireClient();
    const requests = await this.listJoinRequests();
    const normalizedExpectedSas = options?.expectedSasCode?.replaceAll(/[\s-]+/g, '').trim();
    const approved: string[] = [];
    let sasConfirmCode: string | undefined;
    for (const request of requests) {
      const device = isRecord(request['device']) ? request['device'] : undefined;
      if (!device) continue;
      const id = str(device['deviceId']);
      if (deviceId !== undefined && id !== deviceId) continue;
      const inviteId = str(request['inviteId']);
      if (options?.expectedInviteId !== undefined && inviteId !== options.expectedInviteId) continue;
      const requestSas = typeof request['sasConfirmCode'] === 'string'
        ? request['sasConfirmCode']
        : this.sasConfirmCode(inviteId, id, str(device['authPubKeyPem']), str(device['x25519Recipient']));
      if (normalizedExpectedSas !== undefined && normalizedExpectedSas !== '' && requestSas !== normalizedExpectedSas) {
        throw new PersonalSyncError('SAS_MISMATCH', `SAS confirmation code mismatch for device ${id}`);
      }
      const consumed = await client.consumeJoinRequest(vaultId, id, inviteId);
      const consumedDevice = isRecord(consumed.request['device']) ? { ...consumed.request['device'] } : { ...device };
      const consumedSas = this.sasConfirmCode(
        str(consumed.request['inviteId']),
        str(consumedDevice['deviceId']),
        str(consumedDevice['authPubKeyPem']),
        str(consumedDevice['x25519Recipient']),
      );
      if (consumedSas !== requestSas) {
        await client.releaseJoinRequest(vaultId, id).catch(() => undefined);
        throw new PersonalSyncError('SAS_MISMATCH', 'Consumed join request identity changed since review');
      }
      if (options?.spaces !== undefined) consumedDevice['spaces'] = options.spaces;
      try {
        await this.addDeviceToMembership(consumedDevice);
      } catch (error) {
        await client.releaseJoinRequest(vaultId, id).catch(() => undefined);
        throw error;
      }
      approved.push(id);
      sasConfirmCode = requestSas;
    }
    if (deviceId !== undefined && approved.length === 0) {
      throw new PersonalSyncError('NOT_PENDING', `No pending join request for device ${deviceId}`);
    }
    return { approved, ...(sasConfirmCode === undefined ? {} : { sasConfirmCode }) };
  }

  private deviceAllowedSpaces(entry: Record<string, unknown>, allSpaceIds: string[]): string[] {
    return deviceAllowedSpaces(entry, allSpaceIds);
  }

  private recipientsForSpace(devices: Record<string, unknown>[], spaceId: string, allSpaceIds: string[]): string[] {
    return recipientsForSpace(devices, spaceId, allSpaceIds);
  }

  private async addDeviceToMembership(deviceEntry: Record<string, unknown>): Promise<void> {
    const { client, vaultId } = this.requireClient();
    const membership = await this.refreshMembership();
    const revoked = new Set(Array.isArray(membership['revokedDeviceIds']) ? membership['revokedDeviceIds'].map(String) : []);
    if (revoked.has(str(deviceEntry['deviceId']))) {
      throw new PersonalSyncError('DEVICE_REVOKED', 'A revoked device cannot be re-approved');
    }
    if (str(deviceEntry['deviceId']) !== deviceIdFromPublicKey(str(deviceEntry['authPubKeyPem']))) {
      throw new PersonalSyncError('DEVICE_KEY_MISMATCH', 'Joining device id does not match its auth public key');
    }
    const devices = (Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : []).filter((entry) => entry['deviceId'] !== deviceEntry['deviceId']);
    devices.push(deviceEntry);
    const allSpaceIds = Object.keys(isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {});
    const spaceKeys = isRecord(membership['spaceKeys']) ? { ...membership['spaceKeys'] } : {};
    for (const [spaceId, entry] of Object.entries(spaceKeys)) {
      if (!isRecord(entry)) continue;
      if (!this.deviceAllowedSpaces(deviceEntry, allSpaceIds).includes(spaceId)) continue;
      const epoch = typeof entry['epoch'] === 'number' ? entry['epoch'] : 1;
      const key = this.spaceKeys.get(spaceId)?.get(epoch);
      if (!key) throw new Error(`Cannot approve join: local space key for ${spaceId} epoch ${epoch} unavailable`);
      const recipients = this.recipientsForSpace(devices, spaceId, allSpaceIds);
      const wrappedKeys: { epoch: number; ciphertextBase64: string }[] = [];
      const existing = Array.isArray(entry['wrappedKeys']) ? entry['wrappedKeys'] as Record<string, unknown>[] : [];
      for (const prior of existing) {
        if (typeof prior['epoch'] === 'number' && typeof prior['ciphertextBase64'] === 'string') {
          wrappedKeys.push({ epoch: prior['epoch'], ciphertextBase64: prior['ciphertextBase64'] });
        }
      }
      const freshWrap = await this.cipher.encryptMultiRecipient(key, recipients);
      const index = wrappedKeys.findIndex((item) => item.epoch === epoch);
      if (index >= 0) wrappedKeys[index] = { epoch, ciphertextBase64: freshWrap.toString('base64') };
      else wrappedKeys.push({ epoch, ciphertextBase64: freshWrap.toString('base64') });
      spaceKeys[spaceId] = { epoch, wrappedKeys };
    }
    const draft: Record<string, unknown> = {
      ...membership,
      version: (typeof membership['version'] === 'number' ? membership['version'] : 1) + 1,
      activeDevices: devices,
      spaceKeys,
    };
    delete draft['signatureBase64'];
    const signed = await this.signMembership(draft);
    try {
      await client.putMembership(vaultId, signed);
      this.membershipCache = signed;
      await this.writeJson(join(this.stateDir, 'membership-anchor.json'), signed);
    } catch (error) {
      if (error instanceof StoreRequestError && error.status === 409) {
        throw new PersonalSyncError('CONCURRENT_UPDATE', 'Concurrent membership update in progress; retry approval', { cause: error });
      }
      throw error;
    }
  }

  private async publishEpochFullSnapshot(spaceId: string, state: SpaceState, epoch: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const { client, vaultId } = this.requireClient();
    const key = this.spaceKeys.get(spaceId)?.get(epoch);
    if (!key) return false;
    const postFromRemote = async (): Promise<void> => {
      const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
      const serialized = serializedUnits(remoteUnits);
      const ops: CommitOp[] = [];
      for (const [id, unit] of remoteUnits) {
        if (unit.value !== undefined) ops.push({ id, op: 'put', unit: serialized[id] });
      }
      const batches = ops.length === 0 ? [[]] : chunkCommitOps(ops);
      const snapshotId = batches.length > 1 ? randomHex(16) : undefined;
      const prevHead = state.headSeq;
      const wasFullyApplied = state.appliedSeq === prevHead;
      for (let i = 0; i < batches.length; i++) {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('PersonalSyncEngine stopped');
        const isFinalBatch = i === batches.length - 1;
        const payload: CommitPayload = {
          format: 'kiki.personal-sync-commit.v1',
          spaceId,
          baseSeq: state.headSeq,
          ...(isFinalBatch ? { full: true } : {}),
          ...(snapshotId !== undefined ? { snapshotId, snapshotBatchIndex: i, snapshotBatchCount: batches.length } : {}),
          ops: batches[i]!,
        };
        const box = sealSpacePayload(key, Buffer.from(JSON.stringify(payload), 'utf8'));
        const result = signal === undefined
          ? await client.postCommit(vaultId, spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box })
          : await client.postCommit(vaultId, spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box }, signal);
        state.headSeq = Math.max(state.headSeq, result.seq);
        state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
        this.recordObservedRemoteHead(spaceId, state.headSeq);
      }
      if (wasFullyApplied) state.appliedSeq = state.headSeq;
      delete state.pendingEpochSnapshot;
      delete state.pendingSnapshot;
      if (state.lastError === 'epoch_snapshot_pending') state.lastError = undefined;
      await this.saveSpaceState(state);
    };
    try {
      await postFromRemote();
      return true;
    } catch (error) {
      if (this.isAbortError(error, signal)) {
        state.pendingEpochSnapshot = { epoch };
        state.lastError = 'epoch_snapshot_pending';
        await this.saveSpaceState(state).catch(() => undefined);
        return false;
      }
      if (error instanceof StoreRequestError && error.status === 409) {
        try {
          await this.catchUpRemote(spaceId, state, signal);
          if (signal?.aborted || state.lastError === 'undecryptable_commit_gap') {
            state.pendingEpochSnapshot = { epoch };
            if (state.lastError !== 'undecryptable_commit_gap') state.lastError = 'epoch_snapshot_pending';
            await this.saveSpaceState(state).catch(() => undefined);
            return false;
          }
          await postFromRemote();
          return true;
        } catch (retryError) {
          if (this.isAbortError(retryError, signal)) {
            state.pendingEpochSnapshot = { epoch };
            state.lastError = 'epoch_snapshot_pending';
            await this.saveSpaceState(state).catch(() => undefined);
            return false;
          }
          this.logWarn(`space ${spaceId}: epoch snapshot retry failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
        }
      } else {
        this.logWarn(`space ${spaceId}: epoch snapshot commit failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      state.pendingEpochSnapshot = { epoch };
      state.lastError = 'epoch_snapshot_pending';
      await this.saveSpaceState(state);
      return false;
    }
  }

  async removeDevice(deviceId: string): Promise<void> {
    await this.ensureClientLoaded();
    const { client, vaultId, device } = this.requireClient();
    if (deviceId === device.deviceId) throw new PersonalSyncError('INVALID_TARGET', 'Use leave to remove this device itself');
    const membership = await this.refreshMembership();
    const devices = (Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : []).filter((entry) => entry['deviceId'] !== deviceId);
    const revoked = Array.isArray(membership['revokedDeviceIds']) ? [...(membership['revokedDeviceIds'] as unknown[])] : [];
    if (!revoked.includes(deviceId)) revoked.push(deviceId);
    const allSpaceIds = Object.keys(isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {});
    const spaceKeys: Record<string, unknown> = {};
    const pendingKeys = new Map<string, { epoch: number; key: Buffer }>();
    for (const spaceId of allSpaceIds) {
      const inFlight = this.cycleChains.get(spaceId);
      if (inFlight) await inFlight.catch(() => undefined);
      const state = await this.loadSpaceState(spaceId);
      await this.catchUpRemote(spaceId, state).catch(() => undefined);
      await this.saveSpaceState(state);
      const newKey = generateSpaceKey();
      const priorEntry = isRecord(membership['spaceKeys']) ? membership['spaceKeys'][spaceId] : undefined;
      const priorEpoch = isRecord(priorEntry) && typeof priorEntry['epoch'] === 'number' ? priorEntry['epoch'] : 0;
      const priorEpochs = this.spaceKeys.get(spaceId) ?? new Map<number, Buffer>();
      const nextEpoch = Math.max(priorEpoch, ...priorEpochs.keys()) + 1;
      const recipients = this.recipientsForSpace(devices, spaceId, allSpaceIds);
      const wrappedKeys: { epoch: number; ciphertextBase64: string }[] = [];
      if (isRecord(priorEntry) && Array.isArray(priorEntry['wrappedKeys'])) {
        for (const prior of priorEntry['wrappedKeys'] as Record<string, unknown>[]) {
          if (typeof prior['epoch'] === 'number' && typeof prior['ciphertextBase64'] === 'string') {
            wrappedKeys.push({ epoch: prior['epoch'], ciphertextBase64: prior['ciphertextBase64'] });
          }
        }
      }
      const freshWrap = await this.cipher.encryptMultiRecipient(newKey, recipients);
      wrappedKeys.push({ epoch: nextEpoch, ciphertextBase64: freshWrap.toString('base64') });
      spaceKeys[spaceId] = { epoch: nextEpoch, wrappedKeys };
      pendingKeys.set(spaceId, { epoch: nextEpoch, key: newKey });
    }
    const draft: Record<string, unknown> = {
      ...membership,
      version: (typeof membership['version'] === 'number' ? membership['version'] : 1) + 1,
      keyEpoch: (typeof membership['keyEpoch'] === 'number' ? membership['keyEpoch'] : 1) + 1,
      activeDevices: devices,
      revokedDeviceIds: revoked,
      spaceKeys,
    };
    delete draft['signatureBase64'];
    const signed = await this.signMembership(draft);
    await client.putMembership(vaultId, signed);
    this.membershipCache = signed;
    await this.writeJson(join(this.stateDir, 'membership-anchor.json'), signed);
    for (const [spaceId, pending] of pendingKeys) {
      const epochs = this.spaceKeys.get(spaceId) ?? new Map<number, Buffer>();
      epochs.set(pending.epoch, pending.key);
      this.spaceKeys.set(spaceId, epochs);
      const state = await this.loadSpaceState(spaceId);
      state.pendingEpochSnapshot = { epoch: pending.epoch };
      await this.saveSpaceState(state);
      await this.publishEpochFullSnapshot(spaceId, state, pending.epoch, this.stopController?.signal);
    }
  }

  async pause(spaceId: string): Promise<void> {
    const state = await this.loadSpaceState(spaceId);
    state.paused = true;
    await this.saveSpaceState(state);
  }

  async resume(spaceId: string): Promise<void> {
    const state = await this.loadSpaceState(spaceId);
    state.paused = false;
    await this.saveSpaceState(state);
    this.kick(spaceId);
  }

  async leave(spaceId?: string): Promise<void> {
    const device = await this.ensureClientLoaded();
    if (!device) return;
    if (spaceId !== undefined) {
      if (Array.isArray(device.confirmedSpaces)) {
        device.confirmedSpaces = device.confirmedSpaces.filter((id) => id !== spaceId);
        await this.saveDevice();
      }
      this.kick(spaceId);
      const loop = this.loops.get(spaceId);
      this.loops.delete(spaceId);
      if (loop) await loop.catch(() => undefined);
      this.spaces.delete(spaceId);
      this.observedRemoteHeads.delete(spaceId);
      this.conflictBackoffAttempts.delete(spaceId);
      this.reruns.delete(spaceId);
      await rm(join(this.stateDir, 'spaces', spaceId), { recursive: true, force: true });
      return;
    }
    await this.stop();
    if (device.vaultId && device.joinPhase === 'awaiting_approval' && this.client) {
      try {
        await this.client.withdrawJoinRequest(device.vaultId, device.deviceId);
      } catch (error) {
        if (!(error instanceof StoreRequestError && (error.status === 404 || error.status === 403 || error.status === 410))) {
          this.logWarn(`withdraw join request failed during leave: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    await this.resetDeviceIdentity();
  }

  private async writeOnDemandTransportFile(spaceHome: string, state: SpaceState): Promise<void> {
    const availability = this.stateAvailability(state);
    const onDemandEntries: Record<string, string> = {};
    for (const [id, mode] of Object.entries(availability)) {
      if (mode === 'on_demand') onDemandEntries[id] = mode;
    }
    const target = await checkedPath(spaceHome, ON_DEMAND_TRANSPORT_PATH);
    if (Object.keys(onDemandEntries).length === 0) {
      await rm(target, { force: true });
      return;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFileAtomic(target, Buffer.from(`${JSON.stringify(onDemandEntries, null, 2)}\n`, 'utf8'));
  }

  private async mergeAvailabilityFromTransport(spaceHome: string, state: SpaceState, baseUnits: Units, remoteUnits: Units): Promise<void> {
    const parseMap = (bytes: Buffer | undefined): Record<string, string> => {
      if (!bytes) return {};
      try {
        const parsed: unknown = JSON.parse(bytes.toString('utf8'));
        if (!isRecord(parsed)) return {};
        const out: Record<string, string> = {};
        for (const [id, mode] of Object.entries(parsed)) {
          if (mode === 'on_demand') out[id] = mode;
        }
        return out;
      } catch {
        return {};
      }
    };
    const availability = this.stateAvailability(state);
    const localBytes = await missing(readBounded(join(spaceHome, ON_DEMAND_TRANSPORT_PATH))).catch(() => undefined);
    const localMap = parseMap(localBytes);
    for (const id of Object.keys(localMap)) {
      if (availability[id] !== 'device_only') availability[id] = 'on_demand';
    }
    const baseTransport = baseUnits.get(ON_DEMAND_UNIT_ID);
    const remoteTransport = remoteUnits.get(ON_DEMAND_UNIT_ID);
    if (!sameSyncUnit(baseTransport, remoteTransport)) {
      const baseMap = parseMap(baseTransport && Buffer.isBuffer(baseTransport.value) ? baseTransport.value : undefined);
      const remoteMap = parseMap(remoteTransport && Buffer.isBuffer(remoteTransport.value) ? remoteTransport.value : undefined);
      for (const id of Object.keys(remoteMap)) {
        if (availability[id] !== 'device_only') availability[id] = 'on_demand';
      }
      for (const id of Object.keys(baseMap)) {
        if (!(id in remoteMap) && !(id in localMap) && availability[id] === 'on_demand') {
          delete availability[id];
        }
      }
    }
  }

  private unitTargetsSkillOrProfile(unitId: string): { skill?: string; profile?: string } {
    if (/^skills:(?:skills%2Etoml\.)?skill_repos\./.test(unitId)) return {};
    if (unitId.startsWith('skills:skills/')) {
      const rest = unitId.slice('skills:skills/'.length);
      const name = rest.split('/')[0];
      if (name) return { skill: name.replaceAll('%2E', '.').replaceAll('%25', '%') };
    }
    if (unitId.startsWith('agents:agents/')) {
      const rest = unitId.slice('agents:agents/'.length);
      const name = rest.split('/')[0]?.replace(/\.md$/i, '') ?? rest.replace(/\.md$/i, '');
      if (name) return { profile: name.replaceAll('%2E', '.').replaceAll('%25', '%') };
    }
    return {};
  }

  private async adjustLocalDisableList(spaceHome: string, input: { unitId: string; disable: boolean }): Promise<boolean> {
    const targets = this.unitTargetsSkillOrProfile(input.unitId);
    const skillKey = targets.skill;
    const profileKey = targets.profile;
    if (skillKey === undefined && profileKey === undefined) return false;
    const file = join(spaceHome, LOCAL_CONFIG_KEY);
    const bytes = await missing(readBounded(file));
    let parsed: Record<string, unknown> = {};
    if (bytes) {
      try {
        const raw = parseTomlText(bytes.toString('utf8'));
        parsed = isRecord(raw) ? raw : {};
      } catch (error) {
        throw new PersonalSyncError('INVALID_LOCAL_CONFIG', `config.local.toml is not parseable; refusing to adjust disable lists`, { cause: error });
      }
    }
    const adjust = (key: string, value: string): void => {
      const current = Array.isArray(parsed[key]) ? [...(parsed[key] as unknown[])] : [];
      const index = current.findIndex((entry) => entry === value);
      if (input.disable && index < 0) current.push(value);
      if (!input.disable && index >= 0) current.splice(index, 1);
      if (current.length === 0) delete parsed[key];
      else parsed[key] = current;
    };
    if (skillKey !== undefined) adjust('disabled_skills', skillKey);
    if (profileKey !== undefined) adjust('disabled_named_profiles', profileKey);
    await writePrivateFile(file, stringifyToml(parsed as Parameters<typeof stringifyToml>[0]));
    if (sameNormalizedPath(spaceHome, this.deps.homeDir) && this.deps.reloadLive) await this.deps.reloadLive();
    return true;
  }

  async setAvailability(input: { spaceId: string; unitId: string; mode: 'default_on' | 'on_demand' | 'device_only' }): Promise<void> {
    const spaceHome = await this.resolveSpaceHome(input.spaceId);
    const active = this.cycleChains.get(input.spaceId);
    if (active) await active.catch(() => undefined);
    const state = await this.loadSpaceState(input.spaceId);
    if (this.client && this.device?.vaultId && this.isSpaceConfirmed(input.spaceId)) {
      await this.catchUpRemote(input.spaceId, state).catch(() => undefined);
    }
    const scan = await this.scanLocalUnits(spaceHome, state);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const baseUnits = deserializedUnits(state.base as Record<string, never>);
    const map = this.stateAvailability(state);
    if (!isUnitId(input.unitId) || (!scan.units.has(input.unitId) && !remoteUnits.has(input.unitId) && !baseUnits.has(input.unitId) && !(input.unitId in map))) {
      throw new PersonalSyncError('UNIT_NOT_FOUND', `Unknown canonical sync unit '${input.unitId}'`);
    }
    if (input.mode === 'on_demand') {
      map[input.unitId] = 'on_demand';
      state.localOnly = state.localOnly.filter((id) => id !== input.unitId);
      state.optedInOnDemand = state.optedInOnDemand.filter((id) => id !== input.unitId);
      const unit = remoteUnits.get(input.unitId);
      if (unit && Buffer.isBuffer(unit.value) && !unit.path.includes('..') && unit.domain !== 'memories' && unit.domain !== 'config' && !isExternalAssetDescriptor(unit)) {
        const base = baseUnits.get(input.unitId);
        const target = await checkedPath(spaceHome, unit.path);
        const localBytes = await missing(readBounded(target));
        if (localBytes !== undefined && !(base !== undefined && Buffer.isBuffer(base.value) && base.value.equals(localBytes)) && !unit.value.equals(localBytes)) {
          const quarantineRel = `${unit.path}.sync-conflict-local-${Date.now()}`;
          try {
            const quarantineTarget = await checkedPath(spaceHome, quarantineRel);
            await mkdir(dirname(quarantineTarget), { recursive: true });
            await writeFileAtomic(quarantineTarget, localBytes);
          } catch (error) {
            throw new PersonalSyncError('QUARANTINE_FAILED', `Failed to quarantine divergent local copy before switching '${input.unitId}' to on_demand; original file preserved`, { cause: error });
          }
        }
        if (!state.onDemandRemoved.includes(input.unitId)) state.onDemandRemoved.push(input.unitId);
        await rm(target, { force: true });
      }
      await this.saveSpaceState(state);
    } else if (input.mode === 'device_only') {
      map[input.unitId] = 'device_only';
      await this.saveSpaceState(state);
    } else {
      delete map[input.unitId];
      state.localOnly = state.localOnly.filter((id) => id !== input.unitId);
      state.onDemandRemoved = state.onDemandRemoved.filter((id) => id !== input.unitId);
      const unit = remoteUnits.get(input.unitId);
      if (unit && unit.value !== undefined && unit.domain !== 'memories' && !unit.path.includes('..') && !isExternalAssetDescriptor(unit)) {
        const existing = await missing(readBounded(await checkedPath(spaceHome, unit.path)));
        if (existing === undefined) {
          baseUnits.set(input.unitId, unit);
          state.base = serializedUnits(baseUnits) as Record<string, unknown>;
          await this.applyUnitsForSpace(input.spaceId, spaceHome, state, new Map([[input.unitId, unit]]), [], new Set(), remoteUnits);
          state.onDemandRemoved = state.onDemandRemoved.filter((id) => id !== input.unitId);
        }
      }
      await this.saveSpaceState(state);
    }
    await this.writeOnDemandTransportFile(spaceHome, state);
    this.kick(input.spaceId);
  }

  async setLocalException(input: { spaceId: string; unitId: string; action: 'pin' | 'unpin' | 'disable' | 'enable' | 'model_override' | 'restore_follow'; value?: Record<string, unknown> }): Promise<void> {
    const spaceHome = await this.resolveSpaceHome(input.spaceId);
    const state = await this.loadSpaceState(input.spaceId);
    const { pinned, disabled, modelOverrides } = this.stateOverrides(state);
    if (input.action === 'pin') pinned[input.unitId] = { at: new Date().toISOString() };
    if (input.action === 'unpin') delete pinned[input.unitId];
    if (input.action === 'disable') disabled[input.unitId] = { at: new Date().toISOString() };
    if (input.action === 'enable') delete disabled[input.unitId];
    if (input.action === 'model_override') modelOverrides[input.unitId] = input.value ?? {};
    if (input.action === 'restore_follow') delete modelOverrides[input.unitId];
    state.overrides = { pinned, disabled, modelOverrides };
    await this.saveSpaceState(state);
    if (input.action === 'disable') await this.adjustLocalDisableList(spaceHome, { unitId: input.unitId, disable: true });
    if (input.action === 'enable') await this.adjustLocalDisableList(spaceHome, { unitId: input.unitId, disable: false });
    if (input.action === 'unpin' || input.action === 'enable' || input.action === 'restore_follow') this.kick(input.spaceId);
  }

  async enableOnDemand(spaceId: string, unitId: string): Promise<void> {
    const spaceHome = await this.resolveSpaceHome(spaceId);
    const state = await this.loadSpaceState(spaceId);
    if (!state.optedInOnDemand.includes(unitId)) state.optedInOnDemand.push(unitId);
    state.onDemandRemoved = state.onDemandRemoved.filter((id) => id !== unitId);
    await this.saveSpaceState(state);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const unit = remoteUnits.get(unitId);
    if (unit) {
      await this.applyUnitsForSpace(spaceId, spaceHome, state, new Map([[unitId, unit]]), [], new Set(), remoteUnits);
      const baseUnits = deserializedUnits(state.base as Record<string, never>);
      baseUnits.set(unitId, unit);
      state.base = serializedUnits(baseUnits) as Record<string, unknown>;
      await this.saveSpaceState(state);
    }
  }

  async supplementsList(spaceId: string): Promise<{ name: string; content: string }[]> {
    const spaceHome = await this.resolveSpaceHome(spaceId);
    const state = await this.loadSpaceState(spaceId);
    const out: { name: string; content: string }[] = [];
    const seen = new Set<string>();
    const localScan = await scanPersonalSyncHome(spaceHome, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    for (const [path, bytes] of localScan.files) {
      if (!path.startsWith('personal-sync/supplements/')) continue;
      const name = path.replace('personal-sync/supplements/', '');
      seen.add(name);
      out.push({ name, content: bytes.toString('utf8') });
    }
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    for (const [id, unit] of remoteUnits) {
      if (!id.startsWith('instructions:personal-sync/supplements/') || !Buffer.isBuffer(unit.value)) continue;
      const name = unit.path.replace('personal-sync/supplements/', '');
      if (!seen.has(name)) {
        seen.add(name);
        out.push({ name, content: unit.value.toString('utf8') });
      }
    }
    return out;
  }

  async supplementPut(spaceId: string, name: string, content: string): Promise<void> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw new Error('Invalid supplement name');
    const spaceHome = await this.resolveSpaceHome(spaceId);
    const target = await checkedPath(join(spaceHome, 'personal-sync', 'supplements'), name);
    await mkdir(dirname(target), { recursive: true });
    await writeFileAtomic(target, Buffer.from(content, 'utf8'));
    const state = await this.loadSpaceState(spaceId);
    const canonicalId = canonicalFileUnitId('instructions', `personal-sync/supplements/${name}`);
    const legacyId = `instructions:personal-sync/supplements/${name}`;
    state.localOnly = state.localOnly.filter((entry) => entry !== canonicalId && entry !== legacyId);
    await this.saveSpaceState(state);
    this.kick(spaceId);
  }

  async supplementDelete(spaceId: string, name: string): Promise<void> {
    const spaceHome = await this.resolveSpaceHome(spaceId);
    const target = await checkedPath(join(spaceHome, 'personal-sync', 'supplements'), name);
    await rm(target, { force: true });
    this.kick(spaceId);
  }

  private async loadSubscriptionContext(spaceHome: string, spaceId: string): Promise<SubscriptionContext> {
    const ledgerPath = sameNormalizedPath(spaceHome, this.deps.homeDir) && this.deps.subscriptionLedgerPath
      ? this.deps.subscriptionLedgerPath
      : join(spaceHome, 'portable-spaces-center.json');
    const ledger = await this.readJson<Record<string, unknown>>(ledgerPath);
    const sourcesFile = await this.readJson<unknown[]>(join(spaceHome, 'portable-spaces.json'));
    const linkedSpaceBySource = new Map<string, string>();
    if (Array.isArray(sourcesFile)) {
      for (const entry of sourcesFile) {
        if (!isRecord(entry) || typeof entry['id'] !== 'string') continue;
        linkedSpaceBySource.set(entry['id'], typeof entry['linkedSpaceId'] === 'string' ? entry['linkedSpaceId'] : 'main');
      }
    }
    const expectedHashes: Record<string, string> = {};
    const managedUnitIds = new Set<string>();
    if (ledger && isRecord(ledger['sources'])) {
      for (const [sourceId, entry] of Object.entries(ledger['sources'])) {
        if (!isRecord(entry)) continue;
        const linkedSpace = linkedSpaceBySource.get(sourceId);
        if (linkedSpace !== undefined && linkedSpace !== spaceId) continue;
        if (isRecord(entry['appliedExpectedHashes'])) {
          for (const [unitId, hash] of Object.entries(entry['appliedExpectedHashes'])) {
            if (typeof hash === 'string') {
              expectedHashes[unitId] = hash;
              managedUnitIds.add(unitId);
            }
          }
        }
        for (const listKey of ['declaredUnitIds', 'managedIds'] as const) {
          if (Array.isArray(entry[listKey])) {
            for (const unitId of entry[listKey] as unknown[]) {
              if (typeof unitId === 'string') managedUnitIds.add(unitId);
            }
          }
        }
      }
    }
    return { expectedHashes, managedUnitIds };
  }

  private async allowedMemoryScopes(spaceHome: string, state: SpaceState): Promise<Map<string, MemoryScope>> {
    const discovered = await discoverMemoryScopes(spaceHome, this.deps.memoryScopes);
    const result = new Map<string, MemoryScope>([['global', { kind: 'global' }]]);
    const boundWorkspaces = new Set<string>();
    for (const scope of discovered) {
      if (scope.kind === 'persona') {
        result.set(formatMemoryScopePath(scope), scope);
      } else if (scope.kind === 'workspace') {
        boundWorkspaces.add(scope.workspaceId);
      } else if (scope.kind === 'persona_workspace') {
        boundWorkspaces.add(scope.workspaceId);
      }
    }
    if (state.memoryProjectId !== undefined) {
      if (boundWorkspaces.has(state.memoryProjectId) || this.deps.memoryScopes === undefined) {
        result.set(`workspace/${state.memoryProjectId}`, { kind: 'workspace', workspaceId: state.memoryProjectId });
        for (const scope of discovered) {
          if (scope.kind === 'persona_workspace' && scope.workspaceId === state.memoryProjectId) {
            result.set(formatMemoryScopePath(scope), scope);
          }
        }
      }
    } else {
      for (const scope of discovered) {
        if (scope.kind === 'workspace' || scope.kind === 'persona_workspace') {
          result.set(formatMemoryScopePath(scope), scope);
        }
      }
    }
    return result;
  }

  private async scanMemoryUnits(spaceHome: string, state: SpaceState): Promise<{ units: Units; allowedScopePaths: Set<string> }> {
    const scopes = await this.allowedMemoryScopes(spaceHome, state);
    const allowedScopePaths = new Set(scopes.keys());
    const units: Units = new Map();
    if (!sameNormalizedPath(spaceHome, this.deps.homeDir)) return { units, allowedScopePaths };
    for (const [scopePath, scope] of scopes) {
      let entries: Awaited<ReturnType<PersonalSyncEngineDeps['memory']['list']>>;
      try {
        entries = await this.deps.memory.list(scope);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.status !== 'active') continue;
        if (entry.applicability === 'machine-local') continue;
        const serialized = serializeMemoryMarkdown(scope, entry);
        const filePath = `memories/${scopePath}/${entry.id}.md`;
        units.set(memoryUnitId(scopePath, entry.id), { domain: 'memories', path: filePath, key: [filePath], value: Buffer.from(serialized, 'utf8') });
      }
    }
    return { units, allowedScopePaths };
  }

  private unitFrozenByInvalid(id: string, unit: SpaceUnit | undefined, invalidPaths: ReadonlySet<string>): boolean {
    if (invalidPaths.size === 0) return false;
    const key0 = unit?.key[0];
    if (invalidPaths.has('config.toml') && key0 !== undefined && !/^config\.(win32|darwin|linux)\.toml$/.test(key0) && id.startsWith('config:')) return true;
    for (const platform of ['win32', 'darwin', 'linux']) {
      const filename = `config.${platform}.toml`;
      if (invalidPaths.has(filename) && key0 === filename) return true;
    }
    if (invalidPaths.has('mcp.json') && id.startsWith('mcp:')) return true;
    if (invalidPaths.has('extensions.toml') && (key0 === 'skill_repos' || key0 === 'plugins')) return true;
    if (invalidPaths.has('store/recipes/installations') && id.startsWith('recipes:installation.')) return true;
    for (const invalidPath of invalidPaths) {
      const skillMatch = /^skills\/([^/]+)\//.exec(invalidPath);
      if (skillMatch && unit?.path.startsWith(`skills/${skillMatch[1]}/`)) return true;
    }
    return false;
  }

  private async scanLocalUnits(spaceHome: string, state: SpaceState): Promise<{
    units: Units;
    invalid: { path: string; reason: string }[];
    assets: { path: string; sha256: string; sizeBytes: number }[];
    allowedMemoryScopePaths: Set<string>;
  }> {
    const scan = await scanPersonalSyncHome(spaceHome, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    const { units } = toUnitsWithExcluded(scan.files, this.deps.configRegistry, { unknownSectionScope: 'machine' });
    sanitizeUnitsForPersonalSync(units);
    let allowedMemoryScopePaths = new Set<string>(['global']);
    if (state.includePortableMemories) {
      const mem = await this.scanMemoryUnits(spaceHome, state);
      allowedMemoryScopePaths = mem.allowedScopePaths;
      for (const [id, unit] of mem.units) units.set(id, unit);
    } else {
      for (const id of units.keys()) if (id.startsWith('memories:')) units.delete(id);
    }
    for (const asset of scan.assets) {
      const id = unitIdForPath(asset.path);
      const domain = domainForFile(asset.path);
      if (!id || !domain) continue;
      const descriptor = JSON.stringify({
        type: 'external_asset',
        path: asset.path,
        sha256: asset.sha256,
        sizeBytes: asset.sizeBytes,
        sourceHint: `only stored on ${this.device?.label ?? this.device?.deviceId ?? 'source device'}`,
      });
      units.set(id, { domain, path: asset.path, key: [asset.path], value: Buffer.from(descriptor, 'utf8') });
    }
    return { units, invalid: scan.invalid, assets: scan.assets, allowedMemoryScopePaths };
  }

  private buildExternalAssetsView(
    localAssets: readonly { path: string; sha256: string; sizeBytes: number }[],
    remoteUnits: Units,
  ): { externalAssets: Record<string, unknown>[]; missingDependencies: string[] } {
    const byPath = new Map<string, Record<string, unknown>>();
    const missingDependencies: string[] = [];
    for (const asset of localAssets) {
      const id = unitIdForPath(asset.path) ?? asset.path;
      byPath.set(asset.path, {
        assetId: asset.path,
        unitId: id,
        sha256: asset.sha256,
        sizeBytes: asset.sizeBytes,
        sourceHint: `only stored on ${this.device?.label ?? this.device?.deviceId ?? 'this device'}`,
        availableOnDevice: true,
      });
      missingDependencies.push(`asset ${asset.path} (${asset.sizeBytes} bytes) exceeds inline sync budget`);
    }
    for (const [id, unit] of remoteUnits) {
      const parsed = parseExternalAssetDescriptor(unit);
      if (!parsed || byPath.has(parsed.path)) continue;
      byPath.set(parsed.path, {
        assetId: parsed.path,
        unitId: id,
        sha256: parsed.sha256,
        sizeBytes: parsed.sizeBytes,
        ...(parsed.sourceHint === undefined ? {} : { sourceHint: parsed.sourceHint }),
        ...(parsed.platforms === undefined ? {} : { platforms: parsed.platforms }),
        availableOnDevice: false,
        reason: 'exceeds inline sync budget; retrieve from source device',
      });
      missingDependencies.push(`missing external asset ${parsed.path} (${parsed.sizeBytes} bytes, ${parsed.sourceHint ?? 'remote source'})`);
    }
    return { externalAssets: [...byPath.values()], missingDependencies };
  }

  private applyCommitOps(target: Units, ops: readonly CommitOp[] | undefined): void {
    for (const op of ops ?? []) {
      if (op.op === 'delete') {
        target.delete(op.id);
      } else if (op.unit) {
        const restored = deserializedUnits({ [op.id]: op.unit as never }).get(op.id);
        if (restored) target.set(op.id, restored);
      }
    }
  }

  private async catchUpRemote(spaceId: string, state: SpaceState, signal?: AbortSignal): Promise<boolean> {
    const { client, vaultId } = this.requireClient();
    let changed = false;
    for (;;) {
      if (signal?.aborted) return changed;
      const { commits, headSeq } = signal === undefined
        ? await client.getCommits(vaultId, spaceId, state.headSeq, 0)
        : await client.getCommits(vaultId, spaceId, state.headSeq, 0, signal);
      if (signal?.aborted) return changed;
      if (typeof headSeq === 'number') this.recordObservedRemoteHead(spaceId, Math.max(state.headSeq, headSeq));
      if (commits.length === 0) {
        if (typeof headSeq === 'number' && headSeq > state.headSeq) {
          this.logWarn(`space ${spaceId}: missing commit seq ${state.headSeq + 1}${headSeq > state.headSeq + 1 ? `..${headSeq}` : ''}; holding headSeq at ${state.headSeq}`);
          state.lastError = 'undecryptable_commit_gap';
        }
        return changed;
      }
      const ordered = [...commits].toSorted((a, b) => (typeof a['seq'] === 'number' ? a['seq'] : 0) - (typeof b['seq'] === 'number' ? b['seq'] : 0));
      const maxCommitSeq = ordered.reduce((max, commit) => Math.max(max, typeof commit['seq'] === 'number' ? commit['seq'] : 0), 0);
      this.recordObservedRemoteHead(spaceId, Math.max(state.headSeq, typeof headSeq === 'number' ? headSeq : 0, maxCommitSeq));
      let workingRemote = deserializedUnits(state.remote as Record<string, never>);
      let committedRemote = deserializedUnits(state.remote as Record<string, never>);
      let committedSeq = state.headSeq;
      let expectedSeq = state.headSeq + 1;
      let blockedByGap = false;
      let skippedCount = 0;
      let stagedSnapshot: {
        snapshotId: string;
        batchCount: number;
        receivedBatches: Set<number>;
        lastSeq: number;
        units: Units;
      } | undefined = state.pendingSnapshot
        ? {
          snapshotId: state.pendingSnapshot.snapshotId,
          batchCount: state.pendingSnapshot.batchCount,
          receivedBatches: new Set(state.pendingSnapshot.receivedBatches),
          lastSeq: state.pendingSnapshot.lastSeq,
          units: deserializedUnits(state.pendingSnapshot.units as Record<string, never>),
        }
        : undefined;
      let committedPendingSnapshot: PendingSnapshotState | undefined = state.pendingSnapshot;
      const serializeStaged = (): PendingSnapshotState | undefined => (
        stagedSnapshot === undefined
          ? undefined
          : {
            snapshotId: stagedSnapshot.snapshotId,
            batchCount: stagedSnapshot.batchCount,
            receivedBatches: [...stagedSnapshot.receivedBatches].toSorted((a, b) => a - b),
            lastSeq: stagedSnapshot.lastSeq,
            units: serializedUnits(stagedSnapshot.units) as Record<string, unknown>,
          }
      );

      for (const commit of ordered) {
        const rawSeq = commit['seq'];
        const seq = typeof rawSeq === 'number' && Number.isInteger(rawSeq) ? rawSeq : 0;
        if (seq <= 0) {
          blockedByGap = true;
          skippedCount += 1;
          continue;
        }
        if (seq < expectedSeq) continue;
        if (seq > expectedSeq) {
          blockedByGap = true;
          skippedCount += seq - expectedSeq;
          this.logWarn(`space ${spaceId}: missing commit seq ${expectedSeq}${seq - 1 > expectedSeq ? `..${seq - 1}` : ''}; holding headSeq at ${committedSeq}`);
        }
        expectedSeq = seq + 1;
        const epoch = typeof commit['epoch'] === 'number' ? commit['epoch'] : 1;
        const box = commit['ciphertext'] as AesGcmBox | undefined;
        if (!box || typeof box['ciphertextBase64'] !== 'string') {
          blockedByGap = true;
          skippedCount += 1;
          continue;
        }
        let payload: CommitPayload;
        try {
          const plaintext = openSpacePayload(this.spaceKey(spaceId, epoch), box);
          payload = JSON.parse(plaintext.toString('utf8')) as CommitPayload;
        } catch {
          blockedByGap = true;
          skippedCount += 1;
          continue;
        }
        const hasSnapshotMeta = payload.snapshotId !== undefined
          || payload.snapshotBatchCount !== undefined
          || payload.snapshotBatchIndex !== undefined;
        if (hasSnapshotMeta) {
          const validMeta = typeof payload.snapshotId === 'string'
            && payload.snapshotId.length > 0
            && typeof payload.snapshotBatchCount === 'number'
            && Number.isInteger(payload.snapshotBatchCount)
            && payload.snapshotBatchCount >= 1
            && typeof payload.snapshotBatchIndex === 'number'
            && Number.isInteger(payload.snapshotBatchIndex)
            && payload.snapshotBatchIndex >= 0
            && payload.snapshotBatchIndex < payload.snapshotBatchCount;
          if (!validMeta) {
            blockedByGap = true;
            skippedCount += 1;
            continue;
          }
          const batchCount = payload.snapshotBatchCount!;
          const batchIndex = payload.snapshotBatchIndex!;
          const snapshotId = payload.snapshotId!;
          if (batchIndex === 0) {
            stagedSnapshot = {
              snapshotId,
              batchCount,
              receivedBatches: new Set([0]),
              lastSeq: seq,
              units: new Map(),
            };
            this.applyCommitOps(stagedSnapshot.units, payload.ops);
          } else if (
            stagedSnapshot !== undefined
            && stagedSnapshot.snapshotId === snapshotId
            && stagedSnapshot.batchCount === batchCount
            && seq === stagedSnapshot.lastSeq + 1
          ) {
            stagedSnapshot.receivedBatches.add(batchIndex);
            stagedSnapshot.lastSeq = seq;
            this.applyCommitOps(stagedSnapshot.units, payload.ops);
          } else {
            stagedSnapshot = undefined;
          }
          const complete = stagedSnapshot !== undefined
            && payload.full === true
            && batchIndex === batchCount - 1
            && stagedSnapshot.receivedBatches.size === batchCount;
          if (complete) {
            blockedByGap = false;
            workingRemote = new Map(stagedSnapshot!.units);
            stagedSnapshot = undefined;
            committedRemote = new Map(workingRemote);
            committedPendingSnapshot = undefined;
            committedSeq = Math.max(committedSeq, seq);
            changed = true;
          } else if (!blockedByGap) {
            committedPendingSnapshot = serializeStaged();
            committedSeq = Math.max(committedSeq, seq);
            changed = true;
          }
          continue;
        }
        if (payload.full === true) {
          blockedByGap = false;
          stagedSnapshot = undefined;
          workingRemote = new Map();
          this.applyCommitOps(workingRemote, payload.ops);
          committedRemote = new Map(workingRemote);
          committedPendingSnapshot = undefined;
          committedSeq = Math.max(committedSeq, seq);
          changed = true;
          continue;
        }
        if (blockedByGap) {
          this.logWarn(`space ${spaceId}: refusing to apply incremental seq ${seq} across undecryptable commit gap`);
          skippedCount += 1;
          continue;
        }
        stagedSnapshot = undefined;
        this.applyCommitOps(workingRemote, payload.ops);
        committedRemote = new Map(workingRemote);
        committedPendingSnapshot = undefined;
        committedSeq = Math.max(committedSeq, seq);
        changed = true;
      }

      if (!blockedByGap && typeof headSeq === 'number' && headSeq > committedSeq) {
        this.logWarn(`space ${spaceId}: missing tail commit seq ${committedSeq + 1}${headSeq > committedSeq + 1 ? `..${headSeq}` : ''}; holding headSeq at ${committedSeq}`);
        blockedByGap = true;
        skippedCount += headSeq - committedSeq;
      }

      if (blockedByGap) {
        this.logWarn(`space ${spaceId}: ${skippedCount} undecryptable or missing commit(s) without a subsequent verified full snapshot; holding headSeq at ${committedSeq}`);
        state.lastError = 'undecryptable_commit_gap';
        state.remote = serializedUnits(committedRemote) as Record<string, unknown>;
        if (committedPendingSnapshot === undefined) delete state.pendingSnapshot;
        else state.pendingSnapshot = committedPendingSnapshot;
        state.headSeq = committedSeq;
        return changed;
      }

      if (state.lastError === 'undecryptable_commit_gap') state.lastError = undefined;
      state.remote = serializedUnits(committedRemote) as Record<string, unknown>;
      if (committedPendingSnapshot === undefined) delete state.pendingSnapshot;
      else state.pendingSnapshot = committedPendingSnapshot;
      if (committedSeq > state.headSeq) {
        state.headSeq = committedSeq;
        this.recordObservedRemoteHead(spaceId, committedSeq);
        changed = true;
      } else {
        return changed;
      }
    }
  }

  private async planSpaceSync(spaceId: string, spaceHome: string, state: SpaceState): Promise<SpaceSyncPlan> {
    const baseUnits = deserializedUnits(state.base as Record<string, never>);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    await this.mergeAvailabilityFromTransport(spaceHome, state, baseUnits, remoteUnits);
    const subscription = await this.loadSubscriptionContext(spaceHome, spaceId);
    const availability = this.stateAvailability(state);
    const { pinned, disabled } = this.stateOverrides(state);
    const scan = await this.scanLocalUnits(spaceHome, state);
    const localUnits = scan.units;
    const allIds = new Set<string>([...localUnits.keys(), ...remoteUnits.keys(), ...baseUnits.keys()]);
    const ops: CommitOp[] = [];
    const apply: Units = new Map();
    const applyDeletes: string[] = [];
    const mergedUploads: Units = new Map();
    const pendingConflicts: SpaceSyncPlan['pendingConflicts'] = [];
    const clearedConflictIds = new Set<string>();
    const deletedBaseIds = new Set<string>();
    const frozenPaths = new Set(scan.invalid.map((entry) => entry.path));
    const localOnly = new Set(state.localOnly);
    const importedMemoryIds = new Set(state.importedMemoryIds ?? []);
    const priorSubscribedIds = new Set(state.knownSubscribedIds ?? []);
    const platform = this.deps.platform ?? process.platform;

    for (const id of [...allIds].toSorted()) {
      const local = localUnits.get(id);
      const base = baseUnits.get(id);
      const remote = remoteUnits.get(id);
      if (pinned[id] !== undefined || disabled[id] !== undefined) continue;
      if (availability[id] === 'device_only') continue;
      if (id.startsWith('memories:')) {
        if (!state.includePortableMemories) continue;
        const scopePath = memoryScopePathFromUnitId(id);
        if (!scan.allowedMemoryScopePaths.has(scopePath)) continue;
      }
      if (availability[id] === 'on_demand' && local === undefined && !state.optedInOnDemand.includes(id)) {
        baseUnits.delete(id);
        continue;
      }
      if (this.unitFrozenByInvalid(id, local ?? remote ?? base, frozenPaths)) continue;
      const expectedSubscriptionHash = subscription.expectedHashes[id];
      if (localOnly.has(id) && remote === undefined) {
        if (expectedSubscriptionHash !== undefined && local !== undefined && unitHash(local, HASH_KEY) !== expectedSubscriptionHash) {
          localOnly.delete(id);
        } else {
          continue;
        }
      }
      if (localOnly.has(id) && remote !== undefined) localOnly.delete(id);
      if (id.startsWith('memories:') && base === undefined && remote !== undefined && local === undefined && !importedMemoryIds.has(id)) {
        apply.set(id, remote);
        continue;
      }
      const tombstoned = state.onDemandRemoved.includes(id);
      const decisionInput = tombstoned && local === undefined ? base : local;
      const decision = decideUnit(id, decisionInput, base, remote);
      if (decision.kind === 'unchanged') {
        if (local === undefined && remote === undefined && base !== undefined && !tombstoned && state.conflicts[id] === undefined) {
          deletedBaseIds.add(id);
          baseUnits.delete(id);
        } else if (base === undefined && local !== undefined && remote !== undefined) {
          baseUnits.set(id, remote);
        } else if (base !== undefined && local !== undefined && remote !== undefined && !sameSyncUnit(base, remote)) {
          baseUnits.set(id, remote);
        }
        if (state.conflicts[id] === undefined) continue;
      }
      if (decision.kind === 'upload') {
        if (decision.unit === undefined) {
          if (isExternalAssetDescriptor(remote ?? base)) continue;
          if (await isSkillUnitPlatformExcluded(spaceHome, remote ?? base, platform, remoteUnits)) continue;
          if (priorSubscribedIds.has(id) && !subscription.managedUnitIds.has(id) && remote !== undefined) {
            continue;
          }
        }
        if (expectedSubscriptionHash !== undefined && local !== undefined && unitHash(local, HASH_KEY) === expectedSubscriptionHash) {
          if (base === undefined && remote !== undefined) baseUnits.set(id, local);
          continue;
        }
        const serialized = serializedUnits(new Map(decision.unit ? [[id, decision.unit]] : []));
        ops.push({ id, op: decision.unit === undefined ? 'delete' : 'put', ...(decision.unit ? { unit: serialized[id] } : {}) });
        if (decision.unit !== undefined) mergedUploads.set(id, decision.unit);
        continue;
      }
      if (decision.kind === 'apply') {
        if (decision.unit === undefined) {
          applyDeletes.push(id);
        } else {
          if (availability[id] === 'on_demand' && !state.optedInOnDemand.includes(id)) {
            baseUnits.set(id, remote as SpaceUnit);
            continue;
          }
          apply.set(id, decision.unit);
        }
        continue;
      }
      if (decision.kind === 'conflict') {
        if (decision.conflictKind !== 'initial_divergence' && local !== undefined && remote !== undefined && base !== undefined) {
          const merged = await mergeUnitText(local, base, remote);
          if (merged !== undefined) {
            apply.set(id, merged);
            const serialized = serializedUnits(new Map([[id, merged]]));
            ops.push({ id, op: 'put', unit: serialized[id] });
            mergedUploads.set(id, merged);
            clearedConflictIds.add(id);
            continue;
          }
        }
        pendingConflicts.push({ id, conflictKind: decision.conflictKind, local, remote: decision.remote, base });
      }
    }

    return {
      scan,
      subscription,
      allowedMemoryScopePaths: scan.allowedMemoryScopePaths,
      baseUnits,
      remoteUnits,
      allIds,
      ops,
      apply,
      applyDeletes,
      mergedUploads,
      pendingConflicts,
      clearedConflictIds,
      deletedBaseIds,
      localOnly,
      frozenPaths,
      pendingUploadCount: ops.length,
    };
  }

  private async applyUnitsForSpace(
    spaceId: string,
    spaceHome: string,
    state: SpaceState,
    apply: Units,
    deleteIds: string[],
    frozenPaths: ReadonlySet<string>,
    incomingBatch: ReadonlyMap<string, SpaceUnit>,
    allowedMemoryScopePaths?: ReadonlySet<string>,
  ) {
    const scopePaths = allowedMemoryScopePaths ?? new Set((await this.allowedMemoryScopes(spaceHome, state)).keys());
    const baseLookup = deserializedUnits(state.base as Record<string, never>);
    const remoteLookup = deserializedUnits(state.remote as Record<string, never>);
    const outcome = await applyUnitsToSpaceHome({
      homeDir: spaceHome,
      apply,
      deleteIds,
      lookupPrior: (id) => baseLookup.get(id) ?? remoteLookup.get(id),
      incomingBatch,
      frozenPaths,
      platform: this.deps.platform ?? process.platform,
      memoryLaneEnabled: state.includePortableMemories,
      allowedMemoryScopePaths: scopePaths,
      memory: this.deps.memory,
      configRegistry: this.deps.configRegistry,
      reloadLive: sameNormalizedPath(spaceHome, this.deps.homeDir) ? this.deps.reloadLive : undefined,
      createError: PersonalSyncError,
      logWarn: (msg) => { this.logWarn(msg); },
    });
    if (outcome.needsNewSession) state.needsNewSession = true;
    return outcome;
  }

  private conflictSnapshotValue(unit: SpaceUnit | undefined): Record<string, unknown> | undefined {
    const safe = sanitizedUnitView(unit);
    if (!safe || safe.value === undefined) return undefined;
    const serialized = serializedUnits(new Map([['x', safe]]));
    const entry = serialized['x'];
    if (!entry || entry.data === undefined) return undefined;
    if (entry.data.length > 256 * 1024) return undefined;
    return entry as Record<string, unknown>;
  }

  private kick(spaceId: string): void {
    this.pollAborters.get(spaceId)?.abort();
    const notify = this.kicks.get(spaceId);
    if (notify) notify();
  }

  private runCycle(spaceId: string, context?: CycleRunContext): Promise<CycleOutcome> {
    const existing = this.cycleChains.get(spaceId);
    if (existing) {
      if (
        context?.signal?.aborted !== true
        && (context?.generation === undefined || context.generation === this.runGeneration)
        && (context?.requireRunning !== true || this.isGenerationActive(context.generation ?? this.runGeneration, context.signal))
      ) {
        this.reruns.set(spaceId, true);
      }
      return existing;
    }
    const startedRunning = this.running;
    const startedGeneration = context?.generation ?? this.runGeneration;
    const signal = context?.signal ?? this.stopController?.signal;
    const requireRunning = context?.requireRunning === true;
    const isStopped = (): boolean => {
      if (signal?.aborted === true) return true;
      if (this.runGeneration !== startedGeneration) return true;
      if (requireRunning) return !this.running;
      return startedRunning && !this.running;
    };
    const chain = (async (): Promise<CycleOutcome> => {
      let lastOutcome: CycleOutcome = {};
      let immediateConflictReruns = 0;
      do {
        if (isStopped()) {
          this.reruns.delete(spaceId);
          break;
        }
        this.reruns.delete(spaceId);
        try {
          const outcome = await this.cycle(spaceId, signal, isStopped);
          this.cycleErrors.delete(spaceId);
          if (outcome.conflict409) {
            if (outcome.progressed && !isStopped() && immediateConflictReruns < MAX_IMMEDIATE_CONFLICT_RERUNS) {
              immediateConflictReruns += 1;
              this.conflictBackoffAttempts.delete(spaceId);
              this.reruns.set(spaceId, true);
              lastOutcome = outcome;
            } else {
              const state = this.spaces.get(spaceId);
              const gapBlocked = state?.lastError === 'undecryptable_commit_gap';
              if (!gapBlocked && !isStopped()) {
                const attempts = (this.conflictBackoffAttempts.get(spaceId) ?? 0) + 1;
                this.conflictBackoffAttempts.set(spaceId, attempts);
                const conflictBackoffMs = Math.min(
                  CONFLICT_BACKOFF_BASE_MS * (2 ** Math.min(attempts - 1, 4)),
                  CONFLICT_BACKOFF_MAX_MS,
                );
                const conflictError = 'commit_conflict_retry_pending';
                this.cycleErrors.set(spaceId, conflictError);
                if (state) {
                  state.lastError = conflictError;
                  await this.saveSpaceState(state).catch(() => undefined);
                }
                lastOutcome = { conflict409: true, progressed: false, conflictBackoffMs };
              } else {
                this.conflictBackoffAttempts.delete(spaceId);
                if (gapBlocked && !isStopped()) {
                  this.cycleErrors.set(spaceId, 'undecryptable_commit_gap');
                }
                lastOutcome = outcome;
              }
              this.reruns.delete(spaceId);
              break;
            }
          } else {
            this.conflictBackoffAttempts.delete(spaceId);
            lastOutcome = outcome;
          }
        } catch (error) {
          if (isStopped() || this.isAbortError(error, signal)) {
            this.reruns.delete(spaceId);
            break;
          }
          const message = error instanceof Error ? error.message : String(error);
          this.cycleErrors.set(spaceId, message);
          this.logWarn(`space ${spaceId} cycle failed: ${message}`);
          const state = this.spaces.get(spaceId);
          if (state) {
            state.lastError = message;
            await this.saveSpaceState(state).catch(() => undefined);
          }
          this.reruns.delete(spaceId);
          break;
        }
      } while (this.reruns.get(spaceId) === true && !isStopped());
      return lastOutcome;
    })();
    const tracked = chain.finally(() => {
      if (this.cycleChains.get(spaceId) === tracked) this.cycleChains.delete(spaceId);
    });
    this.cycleChains.set(spaceId, tracked);
    return tracked;
  }

  private async cycle(spaceId: string, signal?: AbortSignal, isStopped?: () => boolean): Promise<CycleOutcome> {
    if (isStopped?.() || !this.isSpaceConfirmed(spaceId)) return {};
    const spaceHome = await this.resolveSpaceHome(spaceId);
    if (isStopped?.()) return {};
    const state = await this.loadSpaceState(spaceId);
    if (isStopped?.() || state.paused) return {};
    try {
      await this.refreshMembership(signal);
    } catch (error) {
      if (this.isAbortError(error, signal) || isStopped?.()) return {};
      if (error instanceof StoreRequestError && error.code === 'DEVICE_REVOKED') {
        state.lastError = 'device_revoked';
        state.paused = true;
        await this.saveSpaceState(state);
        return {};
      }
      throw error;
    }
    if (isStopped?.()) return {};
    await this.catchUpRemote(spaceId, state, signal);
    if (isStopped?.()) return {};
    if (state.pendingEpochSnapshot !== undefined && state.lastError !== 'undecryptable_commit_gap') {
      await this.publishEpochFullSnapshot(spaceId, state, state.pendingEpochSnapshot.epoch, signal);
    }
    if (isStopped?.()) return {};

    const plan = await this.planSpaceSync(spaceId, spaceHome, state);
    if (isStopped?.()) return {};
    const { baseUnits, remoteUnits, allIds, ops, apply, applyDeletes, mergedUploads, frozenPaths, localOnly } = plan;
    const availability = this.stateAvailability(state);
    const { pinned, disabled } = this.stateOverrides(state);
    const importedMemoryIds = new Set(state.importedMemoryIds ?? []);
    const conflicts = { ...state.conflicts };
    for (const id of plan.clearedConflictIds) delete conflicts[id];

    const assetView = this.buildExternalAssetsView(plan.scan.assets, remoteUnits);
    state.externalAssets = assetView.externalAssets;
    const failedIds = new Set<string>();

    for (const item of plan.pendingConflicts) {
      const { id, conflictKind, local, remote, base } = item;
      const revTag = remoteRevisionTag(remote);
      const existingConflict = conflicts[id];
      if (existingConflict !== undefined) {
        if (existingConflict['remoteRevision'] !== revTag) {
          existingConflict['remoteRevision'] = revTag;
          existingConflict['remoteSummary'] = sanitizedUnitSummary(remote);
          const nextPreview = sanitizedConflictPreview(remote);
          if (nextPreview === undefined) delete existingConflict['remotePreview'];
          else existingConflict['remotePreview'] = nextPreview;
          const nextSnap = this.conflictSnapshotValue(remote);
          if (nextSnap === undefined) delete existingConflict['remoteUnit'];
          else existingConflict['remoteUnit'] = nextSnap;
          existingConflict['headSeqAtDetection'] = state.headSeq;
        }
        continue;
      }
      const quarantines: string[] = [];
      const surviving = local ?? undefined;
      const remoteCopy = conflictKind !== 'delete_modify' ? remote : undefined;
      for (const [copy, tag] of [[surviving, 'local'] as const, [remoteCopy, 'remote'] as const, [base, 'base'] as const]) {
        if (copy && Buffer.isBuffer(copy.value) && copy.domain !== 'memories' && copy.domain !== 'config' && !copy.path.includes('..')) {
          if (tag === 'base' && copy.value.length <= 180 * 1024) continue;
          const quarantineRel = `${copy.path}.sync-conflict-${tag}-${Date.now()}`;
          const target = await checkedPath(spaceHome, quarantineRel);
          await mkdir(dirname(target), { recursive: true });
          await writeFileAtomic(target, copy.value);
          quarantines.push(quarantineRel);
        }
      }
      if (conflictKind === 'delete_modify' && local !== undefined && remote === undefined) {
        if (local.domain === 'memories') {
          const scopePath = local.path.replace(/^memories\//, '').replace(/\/[^/]+$/, '');
          const deleted = await applyMemoryUnitOp({
            memory: this.deps.memory,
            scopePath,
            unit: undefined,
            id,
            allowedScopePaths: plan.allowedMemoryScopePaths,
            logWarn: (msg) => { this.logWarn(msg); },
          });
          if (!deleted) {
            failedIds.add(id);
            continue;
          }
        } else if (Buffer.isBuffer(local.value) && !local.path.includes('..') && local.domain !== 'config') {
          await rm(await checkedPath(spaceHome, local.path), { force: true });
        }
      }
      conflicts[id] = {
        unitId: id,
        kind: conflictKind,
        path: (remote ?? local ?? base)?.path,
        domain: (remote ?? local ?? base)?.domain,
        localSummary: sanitizedUnitSummary(local),
        remoteSummary: sanitizedUnitSummary(remote),
        ...(sanitizedConflictPreview(local) === undefined ? {} : { localPreview: sanitizedConflictPreview(local) }),
        ...(sanitizedConflictPreview(remote) === undefined ? {} : { remotePreview: sanitizedConflictPreview(remote) }),
        ...(this.conflictSnapshotValue(local) === undefined ? {} : { localUnit: this.conflictSnapshotValue(local) }),
        ...(this.conflictSnapshotValue(remote) === undefined ? {} : { remoteUnit: this.conflictSnapshotValue(remote) }),
        ...(this.conflictSnapshotValue(base) === undefined ? {} : { baseUnit: this.conflictSnapshotValue(base) }),
        localWasPresent: local !== undefined,
        remoteRevision: revTag,
        headSeqAtDetection: state.headSeq,
        quarantines,
        detectedAt: new Date().toISOString(),
        state: 'open',
      };
    }

    const tombstones = new Set(state.onDemandRemoved);
    for (const id of allIds) {
      const onDemandHeld = availability[id] === 'on_demand' && !state.optedInOnDemand.includes(id);
      if (!baseUnits.has(id) && !remoteUnits.has(id)) {
        tombstones.delete(id);
        continue;
      }
      if (plan.scan.units.has(id)) {
        if (!onDemandHeld) tombstones.delete(id);
        continue;
      }
      if (onDemandHeld) tombstones.add(id);
    }
    state.onDemandRemoved = [...tombstones];

    const filteredApply: Units = new Map();
    let skippedRemoteApply = false;
    for (const [id, unit] of apply) {
      if (frozenPaths.size > 0 && this.unitFrozenByInvalid(id, unit, frozenPaths)) {
        skippedRemoteApply = true;
        continue;
      }
      if (unit.value === undefined) continue;
      filteredApply.set(id, unit);
    }
    const filteredDeletes = applyDeletes.filter((id) => {
      if (this.unitFrozenByInvalid(id, baseUnits.get(id) ?? remoteUnits.get(id), frozenPaths)) {
        skippedRemoteApply = true;
        return false;
      }
      return baseUnits.has(id) || remoteUnits.has(id);
    });

    let appliedIds = new Set<string>();
    let deletedIds = new Set<string>();
    const missingDependencies = [...assetView.missingDependencies];
    if (filteredApply.size > 0 || filteredDeletes.length > 0) {
      const outcome = await this.applyUnitsForSpace(spaceId, spaceHome, state, filteredApply, filteredDeletes, frozenPaths, remoteUnits, plan.allowedMemoryScopePaths);
      for (const failedId of outcome.failedMemoryIds) failedIds.add(failedId);
      for (const id of outcome.failedFileIds) failedIds.add(id);
      if (outcome.skippedFrozenIds.size > 0) skippedRemoteApply = true;
      missingDependencies.push(...outcome.missingDependencies);
      appliedIds = outcome.appliedIds;
      deletedIds = outcome.deletedIds;
    }
    state.missingDependencies = missingDependencies;

    if (ops.length > 0 && state.lastError !== 'undecryptable_commit_gap') {
      if (isStopped?.()) return {};
      const { client, vaultId } = this.requireClient();
      const epoch = Math.max(...(this.spaceKeys.get(spaceId)?.keys() ?? [1]));
      const batches = chunkCommitOps(ops);
      for (const batch of batches) {
        if (isStopped?.()) return {};
        const payload: CommitPayload = { format: 'kiki.personal-sync-commit.v1', spaceId, baseSeq: state.headSeq, ops: batch };
        const box = sealSpacePayload(this.spaceKey(spaceId), Buffer.from(JSON.stringify(payload), 'utf8'));
        try {
          const result = signal === undefined
            ? await client.postCommit(vaultId, spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box })
            : await client.postCommit(vaultId, spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box }, signal);
          state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
          state.headSeq = Math.max(state.headSeq, result.seq);
          this.recordObservedRemoteHead(spaceId, state.headSeq);
          for (const op of batch) {
            const unit = mergedUploads.get(op.id);
            if (unit !== undefined) {
              baseUnits.set(op.id, unit);
              remoteUnits.set(op.id, unit);
            } else {
              baseUnits.delete(op.id);
              remoteUnits.delete(op.id);
            }
          }
          state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
        } catch (error) {
          if (this.isAbortError(error, signal) || isStopped?.()) return {};
          if (error instanceof StoreRequestError && error.status === 409) {
            state.base = serializedUnits(baseUnits) as Record<string, unknown>;
            state.localOnly = [...localOnly];
            state.conflicts = conflicts;
            state.importedMemoryIds = [...importedMemoryIds];
            await this.saveSpaceState(state);
            if (isStopped?.()) return { conflict409: true, progressed: false };
            const beforeHead = state.headSeq;
            const beforeEpoch = this.latestSpaceEpoch(spaceId);
            try {
              await this.refreshMembership(signal);
            } catch (refreshError) {
              if (this.isAbortError(refreshError, signal) || isStopped?.()) {
                return { conflict409: true, progressed: false };
              }
              if (refreshError instanceof StoreRequestError && refreshError.code === 'DEVICE_REVOKED') {
                state.lastError = 'device_revoked';
                state.paused = true;
                await this.saveSpaceState(state);
                return { conflict409: true, progressed: false };
              }
              throw refreshError;
            }
            if (isStopped?.()) return { conflict409: true, progressed: false };
            await this.catchUpRemote(spaceId, state, signal);
            await this.saveSpaceState(state);
            const progressed = state.lastError !== 'undecryptable_commit_gap'
              && (state.headSeq > beforeHead || this.latestSpaceEpoch(spaceId) > beforeEpoch);
            return { conflict409: true, progressed };
          }
          if (error instanceof StoreRequestError && error.status === 413) {
            this.logWarn(`space ${spaceId}: commit batch rejected as too large`);
            failedIds.add('batch_too_large');
            break;
          }
          throw error;
        }
      }
    }

    for (const id of allIds) {
      if (ops.some((op) => op.id === id)) continue;
      if (conflicts[id] !== undefined) continue;
      if (pinned[id] !== undefined || disabled[id] !== undefined) continue;
      if (failedIds.has(id)) continue;
      if (appliedIds.has(id)) {
        const remote = remoteUnits.get(id);
        if (remote !== undefined) {
          baseUnits.set(id, remote);
          if (id.startsWith('memories:')) importedMemoryIds.add(id);
        }
        continue;
      }
      if (deletedIds.has(id) || plan.deletedBaseIds.has(id)) {
        baseUnits.delete(id);
        continue;
      }
      const scanned = plan.scan.units.get(id);
      const substituted = scanned === undefined && state.onDemandRemoved.includes(id) ? baseUnits.get(id) : scanned;
      const decision = decideUnit(id, substituted, baseUnits.get(id), remoteUnits.get(id));
      if (decision.kind === 'unchanged') {
        const remote = remoteUnits.get(id);
        if (remote === undefined && scanned === undefined && !state.onDemandRemoved.includes(id)) {
          baseUnits.delete(id);
        } else if (remote !== undefined && scanned !== undefined && sameSyncUnit(scanned, remote) && !sameSyncUnit(baseUnits.get(id), remote)) {
          baseUnits.set(id, remote);
        }
      }
    }
    state.base = serializedUnits(baseUnits) as Record<string, unknown>;
    state.localOnly = [...localOnly];
    state.conflicts = conflicts;
    state.importedMemoryIds = [...importedMemoryIds];
    state.knownSubscribedIds = [...plan.subscription.managedUnitIds];

    const blockedByGapOrPending = state.lastError === 'undecryptable_commit_gap' || state.lastError === 'epoch_snapshot_pending';
    const hasOpenConflicts = Object.keys(conflicts).length > 0;
    if (failedIds.size === 0 && !blockedByGapOrPending && !hasOpenConflicts && !skippedRemoteApply) {
      state.appliedSeq = state.headSeq;
      state.lastSyncedAt = new Date().toISOString();
      state.lastError = undefined;
    } else if (failedIds.size > 0) {
      state.lastError = `apply_failed:${[...failedIds].slice(0, 4).join(',')}`;
    }
    await this.saveSpaceState(state);
    if (!isStopped?.()) await this.pushStatusSnapshot(signal);
    if (ops.length > 0 && state.lastError === 'undecryptable_commit_gap') {
      return { uploadBlockedByGap: true };
    }
    return {};
  }

  private async pushStatusSnapshot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.client || !this.device?.vaultId) return;
    try {
      const spaces: Record<string, unknown> = {};
      for (const [spaceId, state] of this.spaces) {
        spaces[spaceId] = {
          appliedSeq: state.appliedSeq,
          remoteHeadSeq: state.headSeq,
          pendingApplyCount: Math.max(0, state.headSeq - state.appliedSeq),
          lastSyncedAt: state.lastSyncedAt,
          conflicts: Object.keys(state.conflicts).length,
          ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
        };
      }
      const snapshot = { deviceId: this.device.deviceId, spaces, at: new Date().toISOString() };
      const firstSpace = [...this.spaceKeys.keys()][0];
      if (!firstSpace) return;
      const box = sealSpacePayload(this.spaceKey(firstSpace), Buffer.from(JSON.stringify(snapshot), 'utf8'));
      if (signal === undefined) await this.client.putStatus(this.device.vaultId, this.device.deviceId, { encrypted: box });
      else await this.client.putStatus(this.device.vaultId, this.device.deviceId, { encrypted: box }, signal);
    } catch {
    }
  }

  private async decryptedDeviceStatuses(): Promise<Map<string, { at?: string; spaces: Record<string, Record<string, unknown>>; updatedAt?: string }>> {
    const result = new Map<string, { at?: string; spaces: Record<string, Record<string, unknown>>; updatedAt?: string }>();
    if (!this.client || !this.device?.vaultId) return result;
    let snapshots: Record<string, unknown>[] = [];
    try {
      snapshots = (await this.client.listStatus(this.device.vaultId)).snapshots;
    } catch {
      return result;
    }
    for (const record of snapshots) {
      const deviceId = str(record['deviceId']);
      const snapshot = isRecord(record['snapshot']) ? record['snapshot'] : undefined;
      const box = snapshot?.['encrypted'];
      if (!deviceId || !isRecord(box)) continue;
      if (typeof box['ivBase64'] !== 'string' || typeof box['ciphertextBase64'] !== 'string' || typeof box['tagBase64'] !== 'string') continue;
      const sealed: AesGcmBox = { ivBase64: box['ivBase64'], ciphertextBase64: box['ciphertextBase64'], tagBase64: box['tagBase64'] };
      for (const epochs of this.spaceKeys.values()) {
        const key = epochs.get(Math.max(...epochs.keys()));
        if (!key) continue;
        try {
          const plaintext = openSpacePayload(key, sealed);
          const decoded: unknown = JSON.parse(plaintext.toString('utf8'));
          if (!isRecord(decoded)) continue;
          const spaces: Record<string, Record<string, unknown>> = {};
          for (const [id, entry] of Object.entries(isRecord(decoded['spaces']) ? decoded['spaces'] : {})) {
            if (!isRecord(entry)) continue;
            spaces[id] = {
              ...(typeof entry['appliedSeq'] === 'number' ? { appliedSeq: entry['appliedSeq'] } : {}),
              ...(typeof entry['remoteHeadSeq'] === 'number' ? { remoteHeadSeq: entry['remoteHeadSeq'] } : {}),
              ...(typeof entry['pendingApplyCount'] === 'number' ? { pendingApplyCount: entry['pendingApplyCount'] } : {}),
              ...(typeof entry['lastSyncedAt'] === 'string' ? { lastSyncedAt: entry['lastSyncedAt'] } : {}),
              ...(typeof entry['conflicts'] === 'number' ? { conflicts: entry['conflicts'] } : {}),
              ...(typeof entry['lastError'] === 'string' ? { lastError: entry['lastError'] } : {}),
            };
          }
          result.set(deviceId, {
            ...(typeof decoded['at'] === 'string' ? { at: decoded['at'] } : {}),
            spaces,
            ...(typeof record['updatedAt'] === 'string' ? { updatedAt: record['updatedAt'] } : {}),
          });
          break;
        } catch {
        }
      }
    }
    return result;
  }

  async deviceStatuses(): Promise<Record<string, unknown>[]> {
    const decrypted = await this.decryptedDeviceStatuses();
    return [...decrypted.entries()].map(([deviceId, value]) => ({ deviceId, ...value }));
  }

  async conflictsList(spaceId: string): Promise<Record<string, unknown>[]> {
    const state = await this.loadSpaceState(spaceId);
    return Object.values(state.conflicts);
  }

  private async recoverQuarantinedUnit(
    spaceHome: string,
    conflict: Record<string, unknown>,
    tag: 'local' | 'base',
  ): Promise<SpaceUnit | undefined> {
    const quarantines = Array.isArray(conflict['quarantines']) ? conflict['quarantines'].filter((q): q is string => typeof q === 'string') : [];
    const rel = quarantines.find((entry) => entry.includes(`.sync-conflict-${tag}-`));
    const originalPath = str(conflict['path']);
    const domain = str(conflict['domain']) as SpaceUnit['domain'];
    if (!rel || !originalPath || !domain) return undefined;
    const target = await checkedPath(spaceHome, rel).catch(() => undefined);
    if (!target) return undefined;
    const bytes = await missing(readBounded(target)).catch(() => undefined);
    if (!bytes) return undefined;
    return { domain, path: originalPath, key: [originalPath], value: bytes };
  }

  private async refreshConflictRemoteView(spaceId: string, state: SpaceState, unitId: string): Promise<void> {
    await this.catchUpRemote(spaceId, state).catch(() => undefined);
    const conflict = state.conflicts[unitId];
    if (!conflict) return;
    const remote = deserializedUnits(state.remote as Record<string, never>).get(unitId);
    conflict['remoteRevision'] = remoteRevisionTag(remote);
    conflict['remoteSummary'] = sanitizedUnitSummary(remote);
    const preview = sanitizedConflictPreview(remote);
    if (preview === undefined) delete conflict['remotePreview'];
    else conflict['remotePreview'] = preview;
    const snap = this.conflictSnapshotValue(remote);
    if (snap === undefined) delete conflict['remoteUnit'];
    else conflict['remoteUnit'] = snap;
    conflict['headSeqAtDetection'] = state.headSeq;
    await this.saveSpaceState(state);
  }

  async resolveConflict(input: { spaceId: string; unitId: string; resolution: 'keep_local' | 'take_remote' | 'restore_version'; expectedRemoteRevision?: string }): Promise<void> {
    const spaceHome = await this.resolveSpaceHome(input.spaceId);
    const state = await this.loadSpaceState(input.spaceId);
    const conflict = state.conflicts[input.unitId];
    if (!conflict) throw new PersonalSyncError('CONFLICT_NOT_FOUND', `No open conflict for ${input.unitId}`);
    const baseUnits = deserializedUnits(state.base as Record<string, never>);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const scan = await this.scanLocalUnits(spaceHome, state);
    const local = scan.units.get(input.unitId);
    const remote = remoteUnits.get(input.unitId);
    const currentRemoteRevision = remoteRevisionTag(remote);
    if (input.expectedRemoteRevision !== undefined && input.expectedRemoteRevision !== currentRemoteRevision) {
      await this.refreshConflictRemoteView(input.spaceId, state, input.unitId);
      throw new PersonalSyncError('CONCURRENT_UPDATE', `Conflict remote version changed for ${input.unitId}; preview refreshed`);
    }
    const snapshotUnit = (entry: unknown): SpaceUnit | undefined => {
      if (!isRecord(entry)) return undefined;
      return deserializedUnits({ [input.unitId]: entry as never }).get(input.unitId);
    };
    const verifyApplied = async (expected: SpaceUnit): Promise<boolean> => {
      if (expected.domain === 'memories' || !Buffer.isBuffer(expected.value)) return true;
      if (expected.path.includes('..')) return false;
      const bytes = await missing(readBounded(await checkedPath(spaceHome, expected.path)));
      return bytes !== undefined && bytes.equals(expected.value);
    };
    const postSingleOp = async (op: CommitOp): Promise<number> => {
      const { client, vaultId } = this.requireClient();
      const epoch = Math.max(...(this.spaceKeys.get(input.spaceId)?.keys() ?? [1]));
      const payload: CommitPayload = { format: 'kiki.personal-sync-commit.v1', spaceId: input.spaceId, baseSeq: state.headSeq, ops: [op] };
      const box = sealSpacePayload(this.spaceKey(input.spaceId), Buffer.from(JSON.stringify(payload), 'utf8'));
      try {
        const result = await client.postCommit(vaultId, input.spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box });
        state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
        state.headSeq = Math.max(state.headSeq, result.seq);
        return result.seq;
      } catch (error) {
        if (error instanceof StoreRequestError && error.status === 409) {
          await this.refreshConflictRemoteView(input.spaceId, state, input.unitId);
          throw new PersonalSyncError('CONCURRENT_UPDATE', `Space '${input.spaceId}' changed concurrently; conflict refreshed, retry resolution`, { cause: error });
        }
        throw error;
      }
    };

    if (input.resolution === 'take_remote') {
      const outcome = remote
        ? await this.applyUnitsForSpace(input.spaceId, spaceHome, state, new Map([[input.unitId, remote]]), [], new Set(), remoteUnits)
        : await this.applyUnitsForSpace(input.spaceId, spaceHome, state, new Map(), [input.unitId], new Set(), remoteUnits);
      const applied = remote ? outcome.appliedIds.has(input.unitId) : outcome.deletedIds.has(input.unitId);
      if (!applied || outcome.failedMemoryIds.includes(input.unitId) || outcome.failedFileIds.has(input.unitId)) {
        throw new PersonalSyncError('RESOLUTION_NOT_APPLIED', `Remote version of ${input.unitId} could not be applied; conflict left open`);
      }
      if (remote) {
        if (!(await verifyApplied(remote))) {
          throw new PersonalSyncError('RESOLUTION_NOT_APPLIED', `Applied content of ${input.unitId} did not verify on disk; conflict left open`);
        }
        baseUnits.set(input.unitId, remote);
      } else {
        baseUnits.delete(input.unitId);
      }
    } else if (input.resolution === 'restore_version') {
      const base = baseUnits.get(input.unitId)
        ?? snapshotUnit(conflict['baseUnit'])
        ?? await this.recoverQuarantinedUnit(spaceHome, conflict, 'base');
      if (!base || base.value === undefined) {
        throw new PersonalSyncError('NO_COMMON_BASE', `No common base version for ${input.unitId}; restore_version is unavailable for initial divergence`);
      }
      const outcome = await this.applyUnitsForSpace(input.spaceId, spaceHome, state, new Map([[input.unitId, base]]), [], new Set(), remoteUnits);
      if (!outcome.appliedIds.has(input.unitId) || outcome.failedMemoryIds.includes(input.unitId) || outcome.failedFileIds.has(input.unitId)) {
        throw new PersonalSyncError('RESOLUTION_NOT_APPLIED', `Base version of ${input.unitId} could not be written; conflict left open`);
      }
      const serialized = serializedUnits(new Map([[input.unitId, base]]));
      await postSingleOp({ id: input.unitId, op: 'put', unit: serialized[input.unitId] });
      baseUnits.set(input.unitId, base);
      remoteUnits.set(input.unitId, base);
      state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
    } else {
      let winner = local;
      if (!winner || winner.value === undefined) {
        winner = snapshotUnit(conflict['localUnit']) ?? await this.recoverQuarantinedUnit(spaceHome, conflict, 'local');
        if (winner && winner.value !== undefined) {
          const restoreOutcome = await this.applyUnitsForSpace(input.spaceId, spaceHome, state, new Map([[input.unitId, winner]]), [], new Set(), remoteUnits);
          if (!restoreOutcome.appliedIds.has(input.unitId) || !(await verifyApplied(winner))) {
            throw new PersonalSyncError('RESOLUTION_NOT_APPLIED', `Local version of ${input.unitId} could not be restored from quarantine; conflict left open`);
          }
        }
      }
      const localWasPresent = conflict['localWasPresent'] !== false && (conflict['kind'] !== 'delete_modify' || conflict['localSummary'] !== undefined);
      if (!winner || winner.value === undefined) {
        if (localWasPresent) {
          throw new PersonalSyncError('RESOLUTION_NOT_APPLIED', `Local copy of ${input.unitId} is missing from disk and quarantine; refusing to submit a delete`);
        }
        await postSingleOp({ id: input.unitId, op: 'delete' });
        baseUnits.delete(input.unitId);
        remoteUnits.delete(input.unitId);
        state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
      } else {
        const serialized = serializedUnits(new Map([[input.unitId, winner]]));
        await postSingleOp({ id: input.unitId, op: 'put', unit: serialized[input.unitId] });
        baseUnits.set(input.unitId, winner);
        remoteUnits.set(input.unitId, winner);
        state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
      }
    }
    state.base = serializedUnits(baseUnits) as Record<string, unknown>;
    delete state.conflicts[input.unitId];
    await this.saveSpaceState(state);
    this.kick(input.spaceId);
  }

  async batchToggle(input: { spaceId: string; ops: { unitId: string; action: 'enable' | 'disable' }[]; ttlMs?: number; targetDeviceIds?: string[] }): Promise<{ commandId: string; targetDeviceIds?: string[] }> {
    await this.ensureClientLoaded();
    const { client, vaultId } = this.requireClient();
    const membership = await this.refreshMembership();
    const activeDevices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const activeIds = new Set(activeDevices.map((entry) => str(entry['deviceId'])));
    if (input.targetDeviceIds !== undefined) {
      for (const targetId of input.targetDeviceIds) {
        if (!activeIds.has(targetId)) {
          throw new PersonalSyncError('DEVICE_NOT_MEMBER', `Target device ${targetId} is not an active vault member`);
        }
      }
    }
    for (const op of input.ops) {
      const targets = this.unitTargetsSkillOrProfile(op.unitId);
      if (targets.skill === undefined && targets.profile === undefined) {
        throw new PersonalSyncError('UNIT_NOT_SUPPORTED', `Batch toggle unit '${op.unitId}' does not reference a canonical skill or agent profile`);
      }
    }
    const commandId = randomHex(8);
    const expiresAt = new Date(Date.now() + (input.ttlMs ?? 3600_000)).toISOString();
    const box = sealSpacePayload(
      this.spaceKey(input.spaceId),
      Buffer.from(JSON.stringify({ ops: input.ops, ...(input.targetDeviceIds === undefined ? {} : { targetDeviceIds: input.targetDeviceIds }) }), 'utf8'),
    );
    await client.postCommand(
      vaultId,
      commandId,
      input.spaceId,
      { ciphertextBase64: box.ciphertextBase64, ivBase64: box.ivBase64, tagBase64: box.tagBase64 },
      expiresAt,
      input.targetDeviceIds,
    );
    return { commandId, ...(input.targetDeviceIds === undefined ? {} : { targetDeviceIds: input.targetDeviceIds }) };
  }

  async commandStatus(commandId: string): Promise<Record<string, unknown>> {
    await this.ensureClientLoaded();
    const { client, vaultId } = this.requireClient();
    return (await client.getCommand(vaultId, commandId)).command;
  }

  private async processCommands(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.client || !this.device?.vaultId || (this.device.joinPhase ?? 'joined') !== 'joined') return;
    const { client, vaultId } = this.requireClient();
    let commands: Record<string, unknown>[] = [];
    try {
      commands = (signal === undefined ? await client.listCommands(vaultId) : await client.listCommands(vaultId, signal)).commands;
    } catch {
      return;
    }
    for (const command of commands) {
      if (signal?.aborted) return;
      const id = str(command['commandId']);
      if (!id) continue;
      const acks = isRecord(command['acks']) ? command['acks'] : {};
      if (acks[this.device.deviceId] !== undefined) continue;
      const outerTargets = Array.isArray(command['targetDeviceIds']) ? command['targetDeviceIds'].map(String) : undefined;
      if (outerTargets !== undefined && !outerTargets.includes(this.device.deviceId)) continue;
      const expired = Date.parse(str(command['expiresAt'])) < Date.now();
      if (expired) {
        await (signal === undefined ? client.ackCommand(vaultId, id, 'offline_not_applied') : client.ackCommand(vaultId, id, 'offline_not_applied', signal)).catch(() => undefined);
        continue;
      }
      const spaceId = str(command['spaceId']);
      if (!spaceId || !this.isSpaceConfirmed(spaceId)) continue;
      const payload = isRecord(command['payload']) ? command['payload'] : {};
      const box: AesGcmBox = {
        ciphertextBase64: str(payload['ciphertextBase64']),
        ivBase64: str(payload['ivBase64']),
        tagBase64: str(payload['tagBase64']),
      };
      if (!box.ciphertextBase64) {
        await (signal === undefined ? client.ackCommand(vaultId, id, 'offline_not_applied') : client.ackCommand(vaultId, id, 'offline_not_applied', signal)).catch(() => undefined);
        continue;
      }
      let ops: Record<string, unknown>[];
      let innerTargets: string[] | undefined;
      try {
        const epochs = this.spaceKeys.get(spaceId);
        let plaintext: Buffer | undefined;
        const attempts = epochs ? [...epochs.keys()].toSorted((a, b) => b - a) : [];
        for (const epoch of attempts) {
          try {
            plaintext = openSpacePayload(this.spaceKey(spaceId, epoch), box);
            break;
          } catch {
          }
        }
        plaintext ??= openSpacePayload(this.spaceKey(spaceId), box);
        const decoded: unknown = JSON.parse(plaintext.toString('utf8'));
        ops = isRecord(decoded) && Array.isArray(decoded['ops']) ? decoded['ops'] as Record<string, unknown>[] : [];
        innerTargets = isRecord(decoded) && Array.isArray(decoded['targetDeviceIds']) ? decoded['targetDeviceIds'].map(String) : undefined;
      } catch (error) {
        this.logWarn(`command ${id}: cannot decrypt for space ${spaceId}: ${error instanceof Error ? error.message : String(error)}`);
        await (signal === undefined ? client.ackCommand(vaultId, id, 'offline_not_applied') : client.ackCommand(vaultId, id, 'offline_not_applied', signal)).catch(() => undefined);
        continue;
      }
      if (innerTargets !== undefined && !innerTargets.includes(this.device.deviceId)) continue;
      try {
        const spaceHome = await this.resolveSpaceHome(spaceId);
        const state = await this.loadSpaceState(spaceId);
        const { pinned, disabled, modelOverrides } = this.stateOverrides(state);
        let result: 'ack' | 'offline_not_applied' = ops.length > 0 ? 'ack' : 'offline_not_applied';
        for (const op of ops) {
          const unitId = str(op['unitId']);
          if (!unitId) {
            result = 'offline_not_applied';
            continue;
          }
          try {
            if (op['action'] === 'disable') {
              const applied = await this.adjustLocalDisableList(spaceHome, { unitId, disable: true });
              if (!applied) result = 'offline_not_applied';
              else disabled[unitId] = { at: new Date().toISOString(), by: `command:${id}` };
            } else if (op['action'] === 'enable') {
              const applied = await this.adjustLocalDisableList(spaceHome, { unitId, disable: false });
              if (!applied) result = 'offline_not_applied';
              else delete disabled[unitId];
            } else {
              result = 'offline_not_applied';
            }
          } catch (error) {
            this.logWarn(`command ${id} op ${unitId} failed: ${error instanceof Error ? error.message : String(error)}`);
            result = 'offline_not_applied';
          }
        }
        state.overrides = { pinned, disabled, modelOverrides };
        await this.saveSpaceState(state);
        if (signal?.aborted) return;
        await (signal === undefined ? client.ackCommand(vaultId, id, result) : client.ackCommand(vaultId, id, result, signal)).catch(() => undefined);
        this.kick(spaceId);
      } catch (error) {
        this.logWarn(`command ${id} processing failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async grantCredential(input: { credentialId: string; authorizedDeviceIds: string[]; scopeFingerprint?: string }): Promise<void> {
    await this.ensureClientLoaded();
    const { client, vaultId, device } = this.requireClient();
    const membership = await this.refreshMembership();
    await grantCredentialShare({
      homeDir: this.deps.homeDir,
      client,
      device: { deviceId: device.deviceId, authPrivateKeyPem: device.authPrivateKeyPem, vaultId },
      membership,
      cipher: this.cipher,
      credentialId: input.credentialId,
      authorizedDeviceIds: input.authorizedDeviceIds,
      scopeFingerprint: input.scopeFingerprint,
      createError: PersonalSyncError,
    });
  }

  async revokeCredential(input: { credentialId: string; deviceId: string }): Promise<void> {
    await this.ensureClientLoaded();
    const { client, vaultId, device } = this.requireClient();
    const membership = await this.refreshMembership();
    const identity = await this.readX25519Identity();
    await revokeCredentialShare({
      homeDir: this.deps.homeDir,
      client,
      device: { deviceId: device.deviceId, authPrivateKeyPem: device.authPrivateKeyPem, vaultId },
      membership,
      cipher: this.cipher,
      identity,
      credentialId: input.credentialId,
      targetDeviceId: input.deviceId,
      createError: PersonalSyncError,
    });
  }

  async rotateCredential(credentialId: string): Promise<void> {
    await this.ensureClientLoaded();
    const { client, vaultId, device } = this.requireClient();
    const membership = await this.refreshMembership();
    await rotateCredentialShare({
      homeDir: this.deps.homeDir,
      client,
      device: { deviceId: device.deviceId, authPrivateKeyPem: device.authPrivateKeyPem, vaultId },
      membership,
      cipher: this.cipher,
      credentialId,
      createError: PersonalSyncError,
    });
  }

  async listCredentialShares(): Promise<Record<string, unknown>[]> {
    await this.ensureClientLoaded();
    if (!this.client || !this.device?.vaultId) return [];
    const { client, vaultId } = this.requireClient();
    const membership = this.membershipCache ?? await this.loadTrustAnchor();
    const { credentials } = await client.listCredentials(vaultId);
    const out: Record<string, unknown>[] = [];
    for (const record of credentials) {
      const verified = verifyCredentialGrantRecord(record, membership);
      if (!verified) continue;
      const currentScopeFingerprint = await computeEffectiveCredentialScopeFingerprint(
        this.deps.homeDir,
        verified.credentialId,
        PersonalSyncError,
      ).catch(() => undefined);
      out.push({
        credentialId: verified.credentialId,
        authorizedDeviceIds: verified.authorizedDeviceIds,
        scopeFingerprint: verified.scopeFingerprint,
        ...(currentScopeFingerprint === undefined ? {} : { currentScopeFingerprint }),
        granterDeviceId: verified.granterDeviceId,
        grantVersion: verified.grantVersion,
        revision: verified.revision,
        ...(verified.updatedAt === undefined ? {} : { updatedAt: verified.updatedAt }),
      });
    }
    return out;
  }

  private async loadCredentialRevisions(): Promise<void> {
    if (this.credentialRevisionsLoaded) return;
    this.credentialRevisionsLoaded = true;
    const persisted = await this.readJson<Record<string, unknown>>(join(this.stateDir, 'credential-revisions.json'));
    if (!persisted) return;
    if (isRecord(persisted['revisions'])) {
      for (const [id, rev] of Object.entries(persisted['revisions'])) {
        if (typeof rev === 'string') this.knownCredentialRevisions.set(id, rev);
      }
      if (isRecord(persisted['versions'])) {
        for (const [id, ver] of Object.entries(persisted['versions'])) {
          if (typeof ver === 'number') this.knownCredentialGrantVersions.set(id, ver);
        }
      }
      return;
    }
    for (const [id, rev] of Object.entries(persisted)) {
      if (typeof rev === 'string') this.knownCredentialRevisions.set(id, rev);
    }
  }

  private async saveCredentialRevisions(): Promise<void> {
    await this.writeJson(join(this.stateDir, 'credential-revisions.json'), {
      revisions: Object.fromEntries(this.knownCredentialRevisions),
      versions: Object.fromEntries(this.knownCredentialGrantVersions),
    });
  }

  private async pullCredentials(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.client || !this.device?.vaultId || (this.device.joinPhase ?? 'joined') !== 'joined') return;
    const identity = await this.readX25519Identity();
    if (signal?.aborted || !identity) return;
    await this.loadCredentialRevisions();
    if (signal?.aborted) return;
    const membership = this.membershipCache ?? await this.loadTrustAnchor();
    if (signal?.aborted || !membership) return;
    try {
      const { dirty, appliedAny } = await pullVerifiedCredentials({
        homeDir: this.deps.homeDir,
        client: this.client,
        deviceId: this.device.deviceId,
        vaultId: this.device.vaultId,
        membership,
        cipher: this.cipher,
        identity,
        knownRevisions: this.knownCredentialRevisions,
        knownGrantVersions: this.knownCredentialGrantVersions,
        createError: PersonalSyncError,
        logWarn: (msg) => { this.logWarn(msg); },
        signal,
      });
      if (signal?.aborted) return;
      this.credentialError = undefined;
      if (dirty) await this.saveCredentialRevisions();
      if (appliedAny && this.deps.reloadLive && !signal?.aborted) await this.deps.reloadLive();
    } catch (error) {
      if (this.isAbortError(error, signal)) return;
      if (error instanceof StoreRequestError) {
        this.logWarn(`pullCredentials store error: ${error.message}`);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.credentialError = message;
      this.logWarn(`pullCredentials failed: ${message}`);
      throw error;
    }
  }

  async setMemoryLane(input: { spaceId: string; enabled: boolean; projectId?: string }): Promise<void> {
    const state = await this.loadSpaceState(input.spaceId);
    state.includePortableMemories = input.enabled;
    if (input.projectId !== undefined) state.memoryProjectId = input.projectId;
    await this.saveSpaceState(state);
    this.kick(input.spaceId);
  }

  async status(): Promise<Record<string, unknown>> {
    const device = await this.ensureClientLoaded();
    const phase: JoinPhase = device?.joinPhase ?? (device?.vaultId !== undefined ? 'joined' : 'uninitialized');
    const spaces: Record<string, unknown>[] = [];
    const spaceIds = new Set<string>();
    if (phase === 'joined') {
      for (const spaceId of device?.confirmedSpaces ?? []) spaceIds.add(spaceId);
      for (const spaceId of this.spaces.keys()) spaceIds.add(spaceId);
    }
    for (const spaceId of spaceIds) {
      try {
        spaces.push(await this.spaceStatus(spaceId));
      } catch (error) {
        this.logWarn(`status for space ${spaceId} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const devices: Record<string, unknown>[] = [];
    if (this.membershipCache) {
      const entries = Array.isArray(this.membershipCache['activeDevices']) ? this.membershipCache['activeDevices'] as Record<string, unknown>[] : [];
      const snapshots = device?.vaultId ? await this.decryptedDeviceStatuses() : new Map<string, { at?: string; spaces: Record<string, Record<string, unknown>>; updatedAt?: string }>();
      for (const entry of entries) {
        const entryDeviceId = str(entry['deviceId']);
        const snapshot = entryDeviceId ? snapshots.get(entryDeviceId) : undefined;
        let lastSyncedAt: string | undefined;
        for (const space of Object.values(snapshot?.spaces ?? {})) {
          if (typeof space['lastSyncedAt'] === 'string' && (lastSyncedAt === undefined || space['lastSyncedAt'] > lastSyncedAt)) {
            lastSyncedAt = space['lastSyncedAt'];
          }
        }
        const snapshotAt = snapshot?.at;
        const online = entry['deviceId'] === device?.deviceId || (snapshotAt !== undefined && Number.isFinite(Date.parse(snapshotAt)) && Date.now() - Date.parse(snapshotAt) < 2 * 60 * 1000);
        devices.push({
          deviceId: entry['deviceId'],
          label: entry['label'],
          platform: entry['platform'],
          self: entry['deviceId'] === device?.deviceId,
          state: 'active',
          online,
          ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
          ...(snapshot === undefined ? {} : { spaces: snapshot.spaces }),
        });
      }
    }
    return {
      vaultId: device?.vaultId,
      storeUrl: device?.storeUrl,
      deviceId: device?.deviceId,
      initialized: device?.vaultId !== undefined,
      joinPhase: phase,
      ...(device?.pendingSasCode === undefined ? {} : { pendingSasCode: device.pendingSasCode }),
      ...(device?.confirmedSpaces === undefined ? {} : { confirmedSpaces: device.confirmedSpaces }),
      ...(this.credentialError === undefined ? {} : { credentialError: this.credentialError }),
      running: this.running,
      devices,
      spaces,
      credentialShares: await this.listCredentialShares().catch(() => []),
    };
  }

  async spaceStatus(spaceId: string): Promise<Record<string, unknown>> {
    const spaceHome = await this.resolveSpaceHome(spaceId);
    const state = await this.loadSpaceState(spaceId);
    const plan = await this.planSpaceSync(spaceId, spaceHome, state);
    const { units, invalid, assets } = plan.scan;
    const baseUnits = deserializedUnits(state.base as Record<string, never>);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const availability = this.stateAvailability(state);
    const overrides = this.stateOverrides(state);
    const localExceptions: Record<string, unknown>[] = [];
    for (const [group, kind] of [['pinned', 'pinned'], ['disabled', 'disabled'], ['modelOverrides', 'model_override']] as const) {
      const table = isRecord(overrides[group]) ? overrides[group] : {};
      for (const [unitId, entry] of Object.entries(table)) {
        const unit = units.get(unitId) ?? baseUnits.get(unitId) ?? remoteUnits.get(unitId);
        localExceptions.push({
          unitId,
          kind,
          ...(unit === undefined ? {} : { path: unit.path }),
          ...(isRecord(entry) && typeof entry['at'] === 'string' ? { at: entry['at'] } : {}),
        });
      }
    }
    localExceptions.sort((a, b) => (String(a['unitId']) < String(b['unitId']) ? -1 : 1));
    const onDemandCatalog: Record<string, unknown>[] = [];
    for (const [id, mode] of Object.entries(availability).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
      if (mode !== 'on_demand') continue;
      const unit = remoteUnits.get(id) ?? units.get(id);
      if (!unit) continue;
      onDemandCatalog.push({ unitId: id, path: unit.path, domain: unit.domain, enabled: state.optedInOnDemand.includes(id) || units.has(id) });
    }
    const assetView = this.buildExternalAssetsView(assets, remoteUnits);
    const missingDependencies = [...new Set([...assetView.missingDependencies, ...(state.missingDependencies ?? [])])];
    const effectiveLastError = state.lastError ?? this.credentialError;
    return {
      spaceId,
      joined: this.isSpaceConfirmed(spaceId),
      paused: state.paused,
      savedLocally: true,
      pendingUploadCount: plan.pendingUploadCount,
      uploadedSeq: state.uploadedSeq,
      appliedSeq: state.appliedSeq,
      remoteHeadSeq: state.headSeq,
      cycleError: this.cycleErrors.get(spaceId),
      ...(state.lastSyncedAt === undefined ? {} : { lastSyncedAt: state.lastSyncedAt }),
      ...(effectiveLastError === undefined ? {} : { lastError: effectiveLastError }),
      needsNewSession: state.needsNewSession,
      localExceptionCount: localExceptions.length,
      localExceptions,
      onDemandCatalog,
      unresolvedConflicts: Object.values(state.conflicts),
      missingDependencies,
      externalAssets: assetView.externalAssets,
      localInvalid: invalid,
      includePortableMemories: state.includePortableMemories,
      onDemandCatalogCount: onDemandCatalog.filter((entry) => entry['enabled'] === false).length,
    };
  }

  async syncNow(spaceId?: string): Promise<void> {
    const startedRunning = this.running;
    const generation = this.runGeneration;
    const controller = new AbortController();
    const stopSignal = this.stopController?.signal;
    const onStop = () => {
      controller.abort(stopSignal?.reason ?? new Error('PersonalSyncEngine stopped'));
    };
    if (stopSignal?.aborted) onStop();
    else stopSignal?.addEventListener('abort', onStop, { once: true });
    this.manualControllers.add(controller);
    const signal = controller.signal;
    const isStopped = (): boolean => (
      signal.aborted
      || this.runGeneration !== generation
      || (startedRunning && !this.running)
    );
    const throwIfStopped = (): void => {
      if (isStopped()) throw new PersonalSyncError('SYNC_FAILED', 'sync aborted: engine stopped');
    };
    let flight: Promise<void> | undefined;
    flight = (async () => {
      try {
        if (this.startReady !== undefined) {
          await this.awaitWithAbort(this.startReady, signal);
        }
        throwIfStopped();
        await this.ensureClientLoaded();
        throwIfStopped();
        const ids = spaceId !== undefined ? [spaceId] : [...this.loopSpaceIds()];
        if (ids.length === 0) {
          throw new PersonalSyncError('NOT_CONFIRMED', 'No confirmed sync spaces on this device');
        }
        for (const id of ids) this.assertSpaceConfirmed(id);
        const errors: string[] = [];
        for (const id of ids) {
          throwIfStopped();
          let outcome = await this.runCycle(id, { generation, signal, requireRunning: startedRunning });
          throwIfStopped();
          while (this.cycleChains.get(id) !== undefined) {
            throwIfStopped();
            outcome = await this.cycleChains.get(id)!;
            throwIfStopped();
          }
          const error = this.cycleErrors.get(id);
          if (error) {
            errors.push(`${id}: ${error}`);
          } else if (outcome.conflict409 && !outcome.progressed) {
            errors.push(`${id}: ${this.spaces.get(id)?.lastError ?? 'commit_conflict_retry_pending'}`);
          } else if (outcome.uploadBlockedByGap) {
            errors.push(`${id}: undecryptable_commit_gap`);
          }
        }
        throwIfStopped();
        try {
          await this.pullCredentials(signal);
        } catch (error) {
          if (this.isAbortError(error, signal) || isStopped()) {
            throw new PersonalSyncError('SYNC_FAILED', 'sync aborted: engine stopped', { cause: error });
          }
          errors.push(`credentials: ${error instanceof Error ? error.message : String(error)}`);
        }
        throwIfStopped();
        await this.processCommands(signal).catch((error) => {
          if (this.isAbortError(error, signal) || isStopped()) return;
          this.logWarn(`processCommands failed during syncNow: ${error instanceof Error ? error.message : String(error)}`);
        });
        throwIfStopped();
        if (errors.length > 0) throw new PersonalSyncError('SYNC_FAILED', `sync failed: ${errors.join('; ')}`);
      } finally {
        stopSignal?.removeEventListener('abort', onStop);
        this.manualControllers.delete(controller);
        if (flight !== undefined) this.manualFlights.delete(flight);
      }
    })();
    this.manualFlights.add(flight);
    return flight;
  }

  private *loopSpaceIds(): Generator<string> {
    if (!this.device?.vaultId || (this.device.joinPhase ?? 'joined') !== 'joined') return;
    for (const spaceId of this.device.confirmedSpaces ?? []) yield spaceId;
  }

  async start(): Promise<void> {
    if (this.startFlight !== undefined) return this.startFlight;
    if (this.running) return;
    const generation = ++this.runGeneration;
    const controller = new AbortController();
    this.stopController = controller;
    const signal = controller.signal;
    this.running = true;
    let flight: Promise<void> | undefined;
    flight = (async () => {
      try {
        const device = await this.ensureClientLoaded();
        if (!this.isGenerationActive(generation, signal)) return;
        if (!device?.vaultId || !device.storeUrl) {
          this.deactivateGeneration(generation, controller);
          return;
        }
        const anchor = await this.loadTrustAnchor();
        if (!this.isGenerationActive(generation, signal)) return;
        if (anchor) this.membershipCache = anchor;
        const phase = device.joinPhase ?? 'joined';
        if (phase !== 'joined') {
          this.logWarn(`device join phase is ${phase}; store client restored and sync loops stay off until join completes`);
          this.deactivateGeneration(generation, controller);
          return;
        }
        await this.restorePersistedSpaces(device);
        if (!this.isGenerationActive(generation, signal)) return;
        const ready = this.refreshMembership(signal).then(() => undefined).catch((error) => {
          if (this.isAbortError(error, signal) || !this.isGenerationActive(generation, signal)) return;
          this.logWarn(`initial membership refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        this.startReady = ready;
        await ready;
        if (!this.isGenerationActive(generation, signal)) return;
        await this.startWatcher(generation, signal);
        if (!this.isGenerationActive(generation, signal)) {
          await this.disposeWatchers(generation);
          return;
        }
        if (this.reconcileTimer !== undefined) {
          clearInterval(this.reconcileTimer);
          this.reconcileTimer = undefined;
        }
        const timer = setInterval(() => {
          if (!this.isGenerationActive(generation, signal)) return;
          for (const spaceId of this.loopSpaceIds()) {
            if (!this.isGenerationActive(generation, signal)) return;
            void this.runCycle(spaceId, { generation, signal, requireRunning: true });
          }
          if (!this.isGenerationActive(generation, signal)) return;
          void this.pullCredentials(signal).catch((error) => {
            if (this.isAbortError(error, signal) || !this.isGenerationActive(generation, signal)) return;
            this.logWarn(`scheduled pullCredentials failed: ${error instanceof Error ? error.message : String(error)}`);
          });
          if (!this.isGenerationActive(generation, signal)) return;
          void this.processCommands(signal).catch((error) => {
            if (this.isAbortError(error, signal) || !this.isGenerationActive(generation, signal)) return;
            this.logWarn(`scheduled processCommands failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        }, RECONCILE_MS);
        timer.unref();
        this.reconcileTimer = timer;
        for (const spaceId of this.loopSpaceIds()) {
          if (!this.isGenerationActive(generation, signal)) break;
          if (!this.loops.has(spaceId)) {
            const loop = this.runLoop(spaceId, generation, signal).finally(() => {
              if (this.loops.get(spaceId) === loop) this.loops.delete(spaceId);
            });
            this.loops.set(spaceId, loop);
          }
        }
      } catch (error) {
        if (this.runGeneration === generation) {
          this.deactivateGeneration(generation, controller);
        }
        throw error;
      } finally {
        if (this.startFlight === flight) this.startFlight = undefined;
      }
    })();
    this.startFlight = flight;
    return flight;
  }

  private async restorePersistedSpaces(device: DeviceState): Promise<void> {
    const confirmed = Array.isArray(device.confirmedSpaces) ? device.confirmedSpaces : [];
    for (const spaceId of confirmed) {
      await this.loadSpaceState(spaceId);
    }
  }

  private async runLoop(
    spaceId: string,
    generation = this.runGeneration,
    signal = this.stopController?.signal,
  ): Promise<void> {
    let gapBackoffMs = GAP_BACKOFF_BASE_MS;
    while (this.isGenerationActive(generation, signal) && this.isSpaceConfirmed(spaceId)) {
      let aborter: AbortController | undefined;
      const onStop = () => aborter?.abort(signal?.reason);
      try {
        const outcome = await this.runCycle(spaceId, { generation, signal, requireRunning: true });
        if (!this.isGenerationActive(generation, signal) || !this.isSpaceConfirmed(spaceId)) break;
        await this.pullCredentials(signal).catch((error) => {
          if (this.isAbortError(error, signal) || !this.isGenerationActive(generation, signal)) return;
          this.logWarn(`loop pullCredentials failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        if (!this.isGenerationActive(generation, signal) || !this.isSpaceConfirmed(spaceId)) break;
        await this.processCommands(signal);
        if (!this.isGenerationActive(generation, signal) || !this.device?.vaultId || !this.client || !this.isSpaceConfirmed(spaceId)) break;
        const state = await this.loadSpaceState(spaceId);
        if (!this.isGenerationActive(generation, signal) || !this.isSpaceConfirmed(spaceId)) break;
        if (state.paused) {
          await this.waitKickOrTimeout(spaceId, RECONCILE_MS, signal);
          continue;
        }
        if (outcome.conflictBackoffMs !== undefined && outcome.conflictBackoffMs > 0) {
          await this.waitKickOrTimeout(spaceId, outcome.conflictBackoffMs, signal);
          continue;
        }
        const gapBlocked = state.lastError === 'undecryptable_commit_gap';
        if (!gapBlocked) gapBackoffMs = GAP_BACKOFF_BASE_MS;
        const pollSince = Math.max(state.headSeq, this.observedRemoteHeads.get(spaceId) ?? 0);
        aborter = new AbortController();
        if (!this.isGenerationActive(generation, signal)) break;
        signal?.addEventListener('abort', onStop, { once: true });
        this.pollAborters.set(spaceId, aborter);
        const pollStartedAt = Date.now();
        let pollResult: { commits: Record<string, unknown>[]; headSeq: number; timeout?: boolean };
        try {
          pollResult = await this.client.getCommits(this.device.vaultId, spaceId, pollSince, POLL_WAIT_MS, aborter.signal);
        } finally {
          signal?.removeEventListener('abort', onStop);
          if (this.pollAborters.get(spaceId) === aborter) this.pollAborters.delete(spaceId);
        }
        if (!this.isGenerationActive(generation, signal) || !this.isSpaceConfirmed(spaceId)) break;
        const pollHead = typeof pollResult.headSeq === 'number' ? pollResult.headSeq : pollSince;
        if (pollHead > pollSince || pollResult.commits.length > 0) {
          this.recordObservedRemoteHead(spaceId, Math.max(pollHead, pollSince));
          gapBackoffMs = GAP_BACKOFF_BASE_MS;
          continue;
        }
        if (gapBlocked) {
          const elapsed = Date.now() - pollStartedAt;
          const remainingBackoffMs = Math.max(0, gapBackoffMs - elapsed);
          gapBackoffMs = Math.min(gapBackoffMs * 2, POLL_WAIT_MS);
          if (remainingBackoffMs > 0) {
            await this.waitKickOrTimeout(spaceId, remainingBackoffMs, signal);
          }
        }
      } catch (error) {
        signal?.removeEventListener('abort', onStop);
        if (!this.isGenerationActive(generation, signal)) break;
        if (aborter?.signal.aborted === true || this.isAbortError(error)) continue;
        this.logWarn(`space ${spaceId} loop error: ${error instanceof Error ? error.message : String(error)}`);
        await this.waitKickOrTimeout(spaceId, 5_000, signal);
      }
    }
  }

  private waitKickOrTimeout(spaceId: string, ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolvePromise) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        if (this.kicks.get(spaceId) === finish) this.kicks.delete(spaceId);
        resolvePromise();
      };
      const timer = setTimeout(finish, ms);
      timer.unref();
      signal?.addEventListener('abort', finish, { once: true });
      this.kicks.set(spaceId, finish);
    });
  }

  private async startWatcher(generation: number, signal: AbortSignal): Promise<void> {
    const watchService = this.deps.watchService;
    if (!watchService || !this.isGenerationActive(generation, signal)) return;
    const watchTargets = ['agents', 'personas', 'prompts', 'recipes', 'skills', 'store/recipes', 'personal-sync/supplements'];
    for (const spaceId of this.loopSpaceIds()) {
      if (!this.isGenerationActive(generation, signal)) {
        await this.disposeWatchers(generation);
        return;
      }
      let home: string;
      try {
        home = await this.resolveSpaceHome(spaceId);
      } catch {
        continue;
      }
      if (!this.isGenerationActive(generation, signal)) {
        await this.disposeWatchers(generation);
        return;
      }
      let debounce: NodeJS.Timeout | undefined;
      const onChange = () => {
        if (!this.isGenerationActive(generation, signal)) return;
        if (debounce) {
          clearTimeout(debounce);
          this.watchDebounceTimers.delete(debounce);
        }
        debounce = setTimeout(() => {
          if (debounce) this.watchDebounceTimers.delete(debounce);
          debounce = undefined;
          if (!this.isGenerationActive(generation, signal)) return;
          this.kick(spaceId);
        }, WATCH_DEBOUNCE_MS);
        debounce.unref();
        this.watchDebounceTimers.set(debounce, generation);
      };
      try {
        for (const rel of watchTargets) {
          if (!this.isGenerationActive(generation, signal)) {
            await this.disposeWatchers(generation);
            return;
          }
          const handle = watchService.watch(join(home, rel), { recursive: true });
          handle.onDidChange(() => { onChange(); });
          this.watchers.push(handle);
          this.watcherGenerations.set(handle, generation);
        }
        if (!this.isGenerationActive(generation, signal)) {
          await this.disposeWatchers(generation);
          return;
        }
        const configHandle = watchService.watch(home, {
          recursive: false,
          ignored: (path) => !/(?:^|[\\/])(?:config\.toml|config\.(?:win32|darwin|linux)\.toml|mcp\.json|AGENTS\.md|SYSTEM\.md|extensions\.toml)$/.test(path),
        });
        configHandle.onDidChange(() => { onChange(); });
        this.watchers.push(configHandle);
        this.watcherGenerations.set(configHandle, generation);
      } catch (error) {
        this.logWarn(`fs watch setup failed for ${spaceId}: ${error instanceof Error ? error.message : String(error)}; falling back to periodic reconcile`);
      }
    }
  }

  async stop(): Promise<void> {
    this.runGeneration += 1;
    this.running = false;
    this.startFlight = undefined;
    this.startReady = undefined;
    const stopError = new Error('PersonalSyncEngine stopped');
    const controller = this.stopController;
    this.stopController = undefined;
    const manualControllers = [...this.manualControllers];
    const settled = Promise.allSettled([
      ...this.loops.values(),
      ...this.cycleChains.values(),
      ...this.manualFlights.values(),
    ]);
    controller?.abort(stopError);
    for (const manualController of manualControllers) {
      manualController.abort(stopError);
    }
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
    await this.disposeWatchers();
    this.reruns.clear();
    for (const spaceId of [...this.kicks.keys(), ...this.pollAborters.keys()]) this.kick(spaceId);
    await settled;
    this.loops.clear();
  }
}
