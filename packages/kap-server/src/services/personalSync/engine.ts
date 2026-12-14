import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadNativeAgeX25519Cipher, type AgeX25519Cipher } from '@kiki/agent-core-v2/app/sync/credentialEnvelope';
import { sealCredentialEntry, openCredentialEnvelope } from '@kiki/agent-core-v2/app/sync/credentialEnvelope';
import { serializeMemoryMarkdown, parseMemoryMarkdown } from '@kiki/agent-core-v2/app/memory/memoryMarkdown';
import type { IMemoryStore, MemoryMutation } from '@kiki/agent-core-v2/app/memory/memoryStore';
import type { IMemoryScopes, MemoryScope } from '@kiki/agent-core-v2/app/memory/memoryScopes';
import type { IHostFsWatchService } from '@kiki/agent-core-v2/os/interface/hostFsWatch';
import { parse as parseTomlText, stringify as stringifyToml } from 'smol-toml';
import { parseSkillText } from '@kiki/agent-core-v2/app/skillCatalog/parser';
import { isSkillSyncExcluded } from '@kiki/agent-core-v2/app/skillCatalog/skillSyncTransport';
import { snakeToCamel, camelToSnake } from '@kiki/agent-core-v2/app/config/toml';
import type { CredentialPoolEntry } from '@kiki/agent-core-v2/app/config/credentialPool';
import { classifyConfigSyncScope, isMachineSpecificStringValue } from '@kiki/agent-core-v2/app/config/configLayers';
import type { IConfigRegistry } from '@kiki/agent-core-v2';
import { writePrivateFile, readPrivateFile } from '../auth/privateFiles';
import { checkedPath, missing, writeFileAtomic, readBounded } from '../portableSpace/spaceFiles';
import { toUnitsWithExcluded, type SpaceUnit, type Units } from '../portableSpace/treeProjection';
import { assignPath, sameUnit, unitHash } from '../portableSpace/mergeEngine';
import { scanPersonalSyncHome } from './homeScan';
import { decideUnit, deserializedUnits, mergeUnitText, sameSyncUnit, serializedUnits, unitSummary } from './merge';
import { canonicalMembershipPayload, deviceIdFromPublicKey, generateEd25519Keypair, generateSpaceKey, openSpacePayload, randomHex, sealSpacePayload, sha256Hex, signPayload, verifyPayload, type AesGcmBox } from './vaultCrypto';
import { stableStringify } from './crypto';
import { createPersonalStoreClient, StoreRequestError, type PersonalStoreClient } from './storeClient';

export interface PersonalSyncEngineDeps {
  readonly homeDir: string;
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
  leftSpaces?: string[];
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
  needsNewSession: boolean;
  lastSyncedAt?: string;
  lastError?: string;
  includePortableMemories: boolean;
  memoryProjectId?: string;
  importedMemoryIds?: string[];
  optedInOnDemand: string[];
  onDemandRemoved: string[];
  uploadedSeq: number;
  epochs: Record<string, string>;
  availability?: Record<string, string>;
  overrides?: Record<string, unknown>;
}

interface CommitPayload {
  format: 'kiki.personal-sync-commit.v1';
  spaceId: string;
  baseSeq: number;
  ops: { id: string; op: 'put' | 'delete'; unit?: Record<string, unknown> }[];
}

const HASH_KEY = 'personal-sync';
const WATCH_DEBOUNCE_MS = 600;
const POLL_WAIT_MS = 15_000;
const RECONCILE_MS = 30_000;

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
    needsNewSession: false,
    includePortableMemories: false,
    importedMemoryIds: [],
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

function conflictPreview(unit: SpaceUnit | undefined): string | undefined {
  if (!unit || unit.domain === 'credentials') return undefined;
  if (Buffer.isBuffer(unit.value)) {
    if (unit.value.includes(0)) return undefined;
    return unit.value.toString('utf8').slice(0, 4000);
  }
  if (unit.value === undefined) return undefined;
  try {
    return JSON.stringify(unit.value, null, 2).slice(0, 4000);
  } catch {
    return undefined;
  }
}



function memoryUnitId(scopePath: string, id: string): string {
  return `memories:${scopePath}/${id}.md`;
}

function isExternalAssetDescriptor(unit: SpaceUnit | undefined): boolean {
  if (!unit || !Buffer.isBuffer(unit.value) || unit.value.length > 4096 || unit.value.includes(0)) return false;
  try {
    const parsed: unknown = JSON.parse(unit.value.toString('utf8'));
    return isRecord(parsed) && parsed['type'] === 'external_asset' && typeof parsed['sha256'] === 'string';
  } catch {
    return false;
  }
}

export class PersonalSyncEngine {
  private readonly stateDir: string;
  private readonly cipher: AgeX25519Cipher;
  private device: DeviceState | undefined;
  private client: PersonalStoreClient | undefined;
  private spaces = new Map<string, SpaceState>();
  private membershipCache: Record<string, unknown> | undefined;
  private spaceKeys = new Map<string, Map<number, Buffer>>();
  private readonly loops = new Map<string, Promise<void>>();
  private readonly cycleChains = new Map<string, Promise<void>>();
  private readonly kicks = new Map<string, () => void>();
  private running = false;
  private watchers: { dispose(): unknown }[] = [];
  private reconcileTimer: NodeJS.Timeout | undefined;
  private subscriptionHashes: Record<string, string> = {};
  private scanDirty = true;
  private startReady: Promise<void> | undefined;

  constructor(private readonly deps: PersonalSyncEngineDeps) {
    this.stateDir = join(deps.homeDir, 'personal-sync');
    this.cipher = deps.cipher ?? loadNativeAgeX25519Cipher();
  }

  private logWarn(message: string): void {
    this.deps.log?.warn(`personal-sync: ${message}`);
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
      if (typeof state.appliedSeq !== 'number') state.appliedSeq = 0;
      if (!isRecord(state.availability)) {
        state.availability = (await this.readJson<Record<string, string>>(join(this.stateDir, 'availability.json'))) ?? {};
      }
      if (!isRecord(state.overrides)) {
        state.overrides = (await this.readJson<Record<string, unknown>>(join(this.stateDir, 'local-overrides.json'))) ?? { pinned: {}, disabled: {}, modelOverrides: {} };
      }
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
      pinned: isRecord(overrides['pinned']) ? overrides['pinned'] as Record<string, unknown> : {},
      disabled: isRecord(overrides['disabled']) ? overrides['disabled'] as Record<string, unknown> : {},
      modelOverrides: isRecord(overrides['modelOverrides']) ? overrides['modelOverrides'] as Record<string, unknown> : {},
    };
    state.overrides = { pinned: result.pinned, disabled: result.disabled, modelOverrides: result.modelOverrides };
    return result;
  }

  private stateAvailability(state: SpaceState): Record<string, string> {
    if (!isRecord(state.availability)) state.availability = {};
    return state.availability as Record<string, string>;
  }

  private requireClient(): { client: PersonalStoreClient; device: DeviceState; vaultId: string } {
    if (!this.client || !this.device?.vaultId) throw new Error('Personal sync is not initialized on this device');
    return { client: this.client, device: this.device, vaultId: this.device.vaultId };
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

  private async refreshMembership(): Promise<Record<string, unknown>> {
    const { client, vaultId } = this.requireClient();
    const { membership } = await client.getVault(vaultId);
    if (!isRecord(membership)) throw new Error('Store returned invalid membership');
    await this.loadTrustAnchor();
    this.verifyMembershipSignature(membership);
    const previousEpoch = typeof this.membershipCache?.['keyEpoch'] === 'number' ? this.membershipCache['keyEpoch'] : 0;
    this.membershipCache = membership;
    const epoch = typeof membership['keyEpoch'] === 'number' ? membership['keyEpoch'] : 1;
    if (epoch !== previousEpoch) await this.unwrapSpaceKeys(membership);
    else if (this.spaceKeys.size === 0) await this.unwrapSpaceKeys(membership);
    await this.writeJson(join(this.stateDir, 'membership-anchor.json'), membership);
    return membership;
  }

  private verifyMembershipSignature(membership: Record<string, unknown>): void {
    const signerId = typeof membership['signerDeviceId'] === 'string' ? membership['signerDeviceId'] : '';
    const signature = typeof membership['signatureBase64'] === 'string' ? membership['signatureBase64'] : '';
    if (this.device?.vaultId && membership['vaultId'] !== this.device.vaultId) throw new Error('Membership vault id mismatch');
    if (!signerId || !signature) throw new Error('Membership is missing signer or signature');
    const newDevices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    let signer: Record<string, unknown> | undefined;
    const trusted = this.membershipCache;
    if (trusted !== undefined) {
      const prevVersion = typeof trusted['version'] === 'number' ? trusted['version'] : 0;
      const nextVersion = typeof membership['version'] === 'number' ? membership['version'] : 0;
      if (nextVersion < prevVersion) throw new Error('Membership version rollback rejected');
      if (trusted['vaultId'] !== membership['vaultId']) throw new Error('Membership vault id mismatch');
      const trustedDevices = Array.isArray(trusted['activeDevices']) ? trusted['activeDevices'] as Record<string, unknown>[] : [];
      signer = trustedDevices.find((entry) => entry['deviceId'] === signerId);
    } else {
      signer = newDevices.find((entry) => entry['deviceId'] === signerId);
    }
    if (!signer) throw new Error('Membership signer is not a trusted active device');
    const payload = canonicalMembershipPayload(membership);
    if (!verifyPayload(str(signer['authPubKeyPem']), payload, signature)) {
      throw new Error('Membership signature verification failed');
    }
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
    const spaceKeys = isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {};
    for (const [spaceId, entry] of Object.entries(spaceKeys)) {
      if (!isRecord(entry)) continue;
      const wrapped = Array.isArray(entry['wrappedKeys']) ? entry['wrappedKeys'] as Record<string, unknown>[] : [];
      let epochs = this.spaceKeys.get(spaceId);
      if (!epochs) {
        epochs = new Map();
        this.spaceKeys.set(spaceId, epochs);
      }
      for (const item of wrapped) {
        const epoch = typeof item['epoch'] === 'number' ? item['epoch'] : 0;
        const ciphertextBase64 = typeof item['ciphertextBase64'] === 'string' ? item['ciphertextBase64'] : '';
        if (!epoch || !ciphertextBase64 || epochs.has(epoch)) continue;
        try {
          const plaintext = await this.cipher.decryptIdentity(Buffer.from(ciphertextBase64, 'base64'), identity);
          epochs.set(epoch, plaintext);
        } catch {
        }
      }
    }
  }

  private spaceKey(spaceId: string, epoch?: number): Buffer {
    const epochs = this.spaceKeys.get(spaceId);
    if (!epochs || epochs.size === 0) throw new Error(`No space key available for ${spaceId}`);
    const wanted = epoch ?? Math.max(...epochs.keys());
    const key = epochs.get(wanted);
    if (!key) throw new Error(`Space key epoch ${wanted} unavailable for ${spaceId} (key rotation may have excluded this device)`);
    return key;
  }

  private activeRecipients(membership: Record<string, unknown>): string[] {
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    return devices.map((entry) => str(entry['x25519Recipient'])).filter((r) => r.startsWith('age1'));
  }

  async initialized(): Promise<boolean> {
    return (await this.loadDevice())?.vaultId !== undefined;
  }

  async initVault(input: { storeUrl: string; spaceIds: string[]; vaultId?: string; deviceLabel?: string }): Promise<{ vaultId: string; deviceId: string }> {
    if (await this.initialized()) throw new PersonalSyncError('ALREADY_INITIALIZED', 'Personal sync already initialized; leave before re-initializing');
    const keypair = generateEd25519Keypair();
    const deviceId = deviceIdFromPublicKey(keypair.publicKeyPem);
    const x25519 = await this.ensureX25519();
    const vaultId = input.vaultId ?? randomHex(16);
    const client = createPersonalStoreClient({ baseUrl: input.storeUrl, deviceId, privateKeyPem: keypair.privateKeyPem });
    const pendingKeys = new Map<string, Map<number, Buffer>>();
    const spaceKeys: Record<string, unknown> = {};
    for (const spaceId of input.spaceIds) {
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
      confirmedSpaces: [...input.spaceIds],
    };
    this.client = client;
    for (const [spaceId, epochs] of pendingKeys) this.spaceKeys.set(spaceId, epochs);
    this.membershipCache = membership;
    await mkdir(join(this.stateDir, 'spaces'), { recursive: true });
    await this.saveDevice();
    await this.writeJson(join(this.stateDir, 'membership-anchor.json'), membership);
    for (const spaceId of input.spaceIds) {
      const state = emptySpaceState(spaceId);
      await this.saveSpaceState(state);
    }
    await this.start();
    return { vaultId, deviceId };
  }

  private async firstJoinScan(state: SpaceState): Promise<void> {
    const scan = await scanPersonalSyncHome(this.deps.homeDir, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    const { units } = toUnitsWithExcluded(scan.files, undefined, { unknownSectionScope: 'portable' });
    for (const id of units.keys()) {
      if (units.get(id)?.domain === 'credentials' || units.get(id)?.domain === 'sessions') continue;
      if (state.remote[id] === undefined) {
        if (!state.localOnly.includes(id)) state.localOnly.push(id);
      }
    }
  }

  async createInvite(): Promise<Record<string, unknown>> {
    const { client, vaultId } = this.requireClient();
    const inviteId = randomHex(8);
    const sasCode = randomBytes(3).toString('hex').toUpperCase();
    await client.createInvite(vaultId, inviteId, sha256Hex(sasCode));
    const storeUrl = this.device?.storeUrl ?? '';
    const joinUri = `kiki-sync://join?vault=${encodeURIComponent(vaultId)}&invite=${encodeURIComponent(inviteId)}&sas=${encodeURIComponent(sasCode)}&store=${encodeURIComponent(storeUrl)}`;
    return { inviteId, vaultId, sasCode, joinUri, expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(), createdAt: new Date().toISOString(), status: 'pending' };
  }

  async cancelInvite(inviteId: string): Promise<void> {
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
    const digest = sha256Hex(`kiki-sas-v1:${inviteId}:${deviceId}:${authPubKeyPem}:${x25519Recipient}`);
    const numeric = Number.parseInt(digest.slice(0, 12), 16) % 1_000_000;
    return String(numeric).padStart(6, '0');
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
    const device = await this.loadDevice();
    if (!device?.vaultId || device.joinPhase !== 'awaiting_approval') throw new PersonalSyncError('NOT_PENDING', 'No pending join to cancel');
    if (this.client) {
      try {
        await this.client.withdrawJoinRequest(device.vaultId, device.deviceId);
      } catch (error) {
        if (!(error instanceof StoreRequestError && error.status === 404)) throw error;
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
    await rm(join(this.stateDir, 'device.json'), { force: true });
    await rm(join(this.stateDir, 'membership-anchor.json'), { force: true });
  }

  async joinApproved(): Promise<boolean> {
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

  async joinPreview(): Promise<{ toReceive: { unitId: string; path: string; domain: string }[]; toKeepLocal: { unitId: string; path: string; domain: string }[]; conflicts: Record<string, unknown>[]; spaceIds: string[] }> {
    const membership = await this.refreshMembership();
    const spaceKeys = isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {};
    const spaceIds = Object.keys(spaceKeys);
    const toReceive: { unitId: string; path: string; domain: string }[] = [];
    const toKeepLocal: { unitId: string; path: string; domain: string }[] = [];
    const conflicts: Record<string, unknown>[] = [];
    const scan = await scanPersonalSyncHome(this.deps.homeDir, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    const { units: localUnits } = toUnitsWithExcluded(scan.files, undefined, { unknownSectionScope: 'portable' });
    for (const spaceId of spaceIds) {
      const state = await this.loadSpaceState(spaceId);
      await this.catchUpRemote(spaceId, state);
      const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
      for (const [id, remoteUnit] of remoteUnits) {
        const local = localUnits.get(id);
        if (local === undefined) {
          toReceive.push({ unitId: id, path: remoteUnit.path, domain: remoteUnit.domain });
        } else if (!sameUnit(local, remoteUnit)) {
          conflicts.push({ unitId: id, kind: 'initial_divergence', path: remoteUnit.path, domain: remoteUnit.domain, state: 'open', detectedAt: new Date().toISOString() });
        }
      }
      for (const [id, localUnit] of localUnits) {
        if (localUnit.domain === 'credentials' || localUnit.domain === 'sessions') continue;
        if (!remoteUnits.has(id)) toKeepLocal.push({ unitId: id, path: localUnit.path, domain: localUnit.domain });
      }
    }
    return { toReceive, toKeepLocal, conflicts, spaceIds };
  }

  async joinConfirm(): Promise<{ spaceIds: string[] }> {
    const device = await this.loadDevice();
    if (!device?.vaultId) throw new PersonalSyncError('NOT_JOINING', 'No join in progress');
    const membership = await this.refreshMembership();
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const selfEntry = devices.find((entry) => entry['deviceId'] === device.deviceId);
    if (!selfEntry) throw new PersonalSyncError('NOT_APPROVED', 'This device is not approved yet');
    const allSpaceKeys = isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {};
    const grantedSpaces = Array.isArray(selfEntry['spaces']) ? selfEntry['spaces'].map(String) : Object.keys(allSpaceKeys);
    const spaceIds = grantedSpaces.filter((id) => id in allSpaceKeys);
    for (const spaceId of spaceIds) {
      const state = await this.loadSpaceState(spaceId);
      await this.firstJoinScan(state);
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

  async approveJoin(deviceId?: string): Promise<{ approved: string[]; sasConfirmCode?: string }> {
    const { client, vaultId } = this.requireClient();
    const requests = await this.listJoinRequests();
    const approved: string[] = [];
    let sasConfirmCode: string | undefined;
    for (const request of requests) {
      const device = isRecord(request['device']) ? request['device'] : undefined;
      if (!device) continue;
      const id = str(device['deviceId']);
      if (deviceId !== undefined && id !== deviceId) continue;
      const consumed = await client.consumeJoinRequest(vaultId, id);
      const consumedDevice = isRecord(consumed.request['device']) ? consumed.request['device'] : device;
      try {
        await this.addDeviceToMembership(consumedDevice);
      } catch (error) {
        await client.releaseJoinRequest(vaultId, id).catch(() => undefined);
        throw error;
      }
      approved.push(id);
      sasConfirmCode = typeof request['sasConfirmCode'] === 'string' ? request['sasConfirmCode'] : this.sasConfirmCode(str(request['inviteId']), id, str(consumedDevice['authPubKeyPem']), str(consumedDevice['x25519Recipient']));
    }
    if (deviceId !== undefined && approved.length === 0) {
      throw new PersonalSyncError('NOT_PENDING', `No pending join request for device ${deviceId}`);
    }
    return { approved, ...(sasConfirmCode === undefined ? {} : { sasConfirmCode }) };
  }

  private deviceAllowedSpaces(entry: Record<string, unknown>, allSpaceIds: string[]): string[] {
    const explicit = Array.isArray(entry['spaces']) ? entry['spaces'].map(String) : undefined;
    if (explicit === undefined) return allSpaceIds;
    return explicit.filter((id) => allSpaceIds.includes(id));
  }

  private recipientsForSpace(devices: Record<string, unknown>[], spaceId: string, allSpaceIds: string[]): string[] {
    const recipients: string[] = [];
    for (const entry of devices) {
      if (!this.deviceAllowedSpaces(entry, allSpaceIds).includes(spaceId)) continue;
      const recipient = str(entry['x25519Recipient']);
      if (recipient.startsWith('age1') && !recipients.includes(recipient)) recipients.push(recipient);
    }
    return recipients;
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

  async removeDevice(deviceId: string): Promise<void> {
    const { client, vaultId, device } = this.requireClient();
    if (deviceId === device.deviceId) throw new PersonalSyncError('INVALID_TARGET', 'Use leave to remove this device itself');
    const membership = await this.refreshMembership();
    const devices = (Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : []).filter((entry) => entry['deviceId'] !== deviceId);
    const revoked = Array.isArray(membership['revokedDeviceIds']) ? [...membership['revokedDeviceIds'] as unknown[]] : [];
    if (!revoked.includes(deviceId)) revoked.push(deviceId);
    const allSpaceIds = Object.keys(isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {});
    const spaceKeys: Record<string, unknown> = {};
    const pendingKeys = new Map<string, { epoch: number; key: Buffer }>();
    const fullSnapshots = new Map<string, Record<string, unknown>>();
    for (const spaceId of allSpaceIds) {
      const newKey = generateSpaceKey();
      const priorEpochs = this.spaceKeys.get(spaceId) ?? new Map<number, Buffer>();
      const nextEpoch = Math.max(0, ...priorEpochs.keys()) + 1;
      const recipients = this.recipientsForSpace(devices, spaceId, allSpaceIds);
      const wrappedKeys: { epoch: number; ciphertextBase64: string }[] = [];
      const priorEntry = isRecord(membership['spaceKeys']) ? membership['spaceKeys'][spaceId] : undefined;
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
      const state = await this.loadSpaceState(spaceId);
      const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
      const scan = await this.scanLocalUnits(state).catch(() => undefined);
      const snapshotUnits: Units = new Map(remoteUnits);
      if (scan) for (const [id, unit] of scan.units) {
        if (!state.localOnly.includes(id)) snapshotUnits.set(id, unit);
      }
      const ops: { id: string; op: 'put' | 'delete'; unit?: Record<string, unknown> }[] = [];
      const serialized = serializedUnits(snapshotUnits);
      for (const [id, unit] of snapshotUnits) {
        if (unit.value !== undefined) ops.push({ id, op: 'put', unit: serialized[id] });
      }
      fullSnapshots.set(spaceId, { format: 'kiki.personal-sync-commit.v1', spaceId, baseSeq: 0, full: true, ops });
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
      const snapshot = fullSnapshots.get(spaceId);
      if (!snapshot) continue;
      try {
        const box = sealSpacePayload(pending.key, Buffer.from(JSON.stringify(snapshot), 'utf8'));
        const result = await client.postCommit(vaultId, spaceId, { expectedHeadSeq: state.headSeq, epoch: pending.epoch, ciphertext: box });
        state.headSeq = Math.max(state.headSeq, result.seq);
        state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
        state.appliedSeq = Math.max(state.appliedSeq, result.seq);
        await this.saveSpaceState(state);
      } catch (error) {
        this.logWarn(`space ${spaceId}: epoch base commit failed after rotation: ${error instanceof Error ? error.message : String(error)}`);
      }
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
    const device = await this.loadDevice();
    if (!device) return;
    if (spaceId !== undefined) {
      const state = await this.loadSpaceState(spaceId);
      state.paused = true;
      await this.saveSpaceState(state);
      this.loops.delete(spaceId);
      return;
    }
    device.leftSpaces = Object.keys(isRecord(this.membershipCache?.['spaceKeys']) ? this.membershipCache?.['spaceKeys'] : {});
    await this.saveDevice();
    await this.stop();
  }

  private async writeOnDemandTransportFile(state: SpaceState): Promise<void> {
    const availability = this.stateAvailability(state);
    const onDemandEntries: Record<string, string> = {};
    for (const [id, mode] of Object.entries(availability)) {
      if (mode === 'on_demand') onDemandEntries[id] = mode;
    }
    const target = await checkedPath(this.deps.homeDir, 'personal-sync/on-demand.json');
    if (Object.keys(onDemandEntries).length === 0) {
      await rm(target, { force: true });
      return;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFileAtomic(target, Buffer.from(`${JSON.stringify(onDemandEntries, null, 2)}\n`, 'utf8'));
  }

  private async mergeAvailabilityFromTransport(state: SpaceState): Promise<void> {
    const bytes = await missing(readBounded(join(this.deps.homeDir, 'personal-sync', 'on-demand.json'))).catch(() => undefined);
    if (!bytes) return;
    try {
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      if (!isRecord(parsed)) return;
      const availability = this.stateAvailability(state);
      for (const [id, mode] of Object.entries(parsed)) {
        if (mode === 'on_demand' && availability[id] !== 'device_only') availability[id] = 'on_demand';
      }
    } catch {
    }
  }

  private unitTargetsSkillOrProfile(unitId: string): { skill?: string; profile?: string } {
    const skillMatch = /^skills:(?:skills%2Etoml\.)?skill_repos\./.exec(unitId);
    if (skillMatch) return {};
    const skillsFile = /^skills:skills\//.exec(unitId);
    if (skillsFile) {
      const rest = unitId.slice('skills:skills/'.length);
      const name = rest.split('/')[0];
      if (name) return { skill: name.replaceAll('%2E', '.').replaceAll('%25', '%') };
    }
    const agentFile = /^agents:agents\//.exec(unitId);
    if (agentFile) {
      const rest = unitId.slice('agents:agents/'.length);
      const name = rest.split('/')[0]?.replace(/\.md$/i, '') ?? rest.replace(/\.md$/i, '');
      if (name) return { profile: name.replaceAll('%2E', '.').replaceAll('%25', '%') };
    }
    return {};
  }

  private async adjustLocalDisableList(input: { unitId: string; disable: boolean }): Promise<void> {
    const targets = this.unitTargetsSkillOrProfile(input.unitId);
    const skillKey = targets.skill;
    const profileKey = targets.profile;
    if (skillKey === undefined && profileKey === undefined) return;
    const file = join(this.deps.homeDir, 'config.local.toml');
    const bytes = await missing(readBounded(file));
    let parsed: Record<string, unknown> = {};
    if (bytes) {
      try {
        parsed = parseTomlText(bytes.toString('utf8')) as Record<string, unknown>;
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
    if (this.deps.reloadLive) await this.deps.reloadLive();
  }

  async setAvailability(input: { spaceId: string; unitId: string; mode: 'default_on' | 'on_demand' | 'device_only' }): Promise<void> {
    const active = this.cycleChains.get(input.spaceId);
    if (active) await active.catch(() => undefined);
    const state = await this.loadSpaceState(input.spaceId);
    const map = this.stateAvailability(state);
    if (input.mode === 'on_demand') {
      map[input.unitId] = 'on_demand';
      state.localOnly = state.localOnly.filter((id) => id !== input.unitId);
      if (!state.optedInOnDemand.includes(input.unitId)) {
        const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
        const unit = remoteUnits.get(input.unitId);
        if (unit && Buffer.isBuffer(unit.value) && !unit.path.includes('..') && unit.domain !== 'memories' && unit.domain !== 'config' && !isExternalAssetDescriptor(unit)) {
          const baseUnits = deserializedUnits(state.base as Record<string, never>);
          const base = baseUnits.get(input.unitId);
          const target = await checkedPath(this.deps.homeDir, unit.path);
          const localBytes = await missing(readBounded(target));
          if (localBytes !== undefined && !(base !== undefined && Buffer.isBuffer(base.value) && base.value.equals(localBytes)) && !(Buffer.isBuffer(unit.value) && unit.value.equals(localBytes))) {
            try {
              const quarantineRel = `${unit.path}.sync-conflict-local-${Date.now()}`;
              const quarantineTarget = await checkedPath(this.deps.homeDir, quarantineRel);
              await mkdir(dirname(quarantineTarget), { recursive: true });
              await writeFileAtomic(quarantineTarget, localBytes);
            } catch {
            }
          }
          if (!state.onDemandRemoved.includes(input.unitId)) state.onDemandRemoved.push(input.unitId);
          try {
            await rm(target, { force: true });
            this.scanDirty = true;
          } catch {
          }
        }
      }
      await this.saveSpaceState(state);
    } else if (input.mode === 'device_only') {
      map[input.unitId] = 'device_only';
      await this.saveSpaceState(state);
    } else {
      state.localOnly = state.localOnly.filter((id) => id !== input.unitId);
      state.onDemandRemoved = state.onDemandRemoved.filter((id) => id !== input.unitId);
      const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
      const unit = remoteUnits.get(input.unitId);
      if (unit && unit.value !== undefined && unit.domain !== 'memories' && !unit.path.includes('..') && !isExternalAssetDescriptor(unit)) {
        const existing = await missing(readBounded(await checkedPath(this.deps.homeDir, unit.path)));
        if (existing === undefined) {
          const baseUnits = deserializedUnits(state.base as Record<string, never>);
          baseUnits.set(input.unitId, unit);
          state.base = serializedUnits(baseUnits) as Record<string, unknown>;
          await this.applyUnitsToDisk(input.spaceId, new Map([[input.unitId, unit]]), []);
          state.onDemandRemoved = state.onDemandRemoved.filter((id) => id !== input.unitId);
        }
      }
      await this.saveSpaceState(state);
      delete map[input.unitId];
      this.scanDirty = true;
    }
    await this.writeOnDemandTransportFile(state).catch((error) => {
      this.logWarn(`on-demand transport write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.kick(input.spaceId);
  }

  async setLocalException(input: { spaceId: string; unitId: string; action: 'pin' | 'unpin' | 'disable' | 'enable' | 'model_override' | 'restore_follow'; value?: Record<string, unknown> }): Promise<void> {
    const state = await this.loadSpaceState(input.spaceId);
    const { pinned, disabled, modelOverrides } = this.stateOverrides(state);
    if (input.action === 'pin') pinned[input.unitId] = { at: new Date().toISOString() };
    if (input.action === 'unpin') delete pinned[input.unitId];
    if (input.action === 'disable') disabled[input.unitId] = { at: new Date().toISOString() };
    if (input.action === 'enable') delete disabled[input.unitId];
    if (input.action === 'model_override') modelOverrides[input.unitId] = input.value ?? {};
    if (input.action === 'restore_follow') {
      delete modelOverrides[input.unitId];
      delete pinned[input.unitId];
      delete disabled[input.unitId];
    }
    state.overrides = { pinned, disabled, modelOverrides };
    await this.saveSpaceState(state);
    if (input.action === 'disable') await this.adjustLocalDisableList({ unitId: input.unitId, disable: true });
    if (input.action === 'enable' || input.action === 'restore_follow') await this.adjustLocalDisableList({ unitId: input.unitId, disable: false });
    if (input.action === 'unpin' || input.action === 'enable' || input.action === 'restore_follow') this.kick(input.spaceId);
  }

  async enableOnDemand(spaceId: string, unitId: string): Promise<void> {
    const state = await this.loadSpaceState(spaceId);
    if (!state.optedInOnDemand.includes(unitId)) state.optedInOnDemand.push(unitId);
    await this.saveSpaceState(state);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const unit = remoteUnits.get(unitId);
    if (unit) {
      await this.applyUnitsToDisk(spaceId, new Map([[unitId, unit]]), []);
    }
    this.scanDirty = true;
  }

  async supplementsList(spaceId: string): Promise<{ name: string; content: string }[]> {
    const state = await this.loadSpaceState(spaceId);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const out: { name: string; content: string }[] = [];
    for (const [id, unit] of remoteUnits) {
      if (!id.startsWith('instructions:personal-sync/supplements/') || !Buffer.isBuffer(unit.value)) continue;
      out.push({ name: unit.path.replace('personal-sync/supplements/', ''), content: unit.value.toString('utf8') });
    }
    const localScan = await scanPersonalSyncHome(this.deps.homeDir, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    for (const [path, bytes] of localScan.files) {
      if (!path.startsWith('personal-sync/supplements/')) continue;
      const name = path.replace('personal-sync/supplements/', '');
      if (!out.some((entry) => entry.name === name)) out.push({ name, content: bytes.toString('utf8') });
    }
    return out;
  }

  async supplementPut(spaceId: string, name: string, content: string): Promise<void> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw new Error('Invalid supplement name');
    const target = await checkedPath(join(this.deps.homeDir, 'personal-sync', 'supplements'), name);
    await mkdir(dirname(target), { recursive: true });
    await writeFileAtomic(target, Buffer.from(content, 'utf8'));
    const state = await this.loadSpaceState(spaceId);
    const id = `instructions:personal-sync/supplements/${name}`;
    state.localOnly = state.localOnly.filter((entry) => entry !== id);
    await this.saveSpaceState(state);
    this.scanDirty = true;
    this.kick(spaceId);
  }

  async supplementDelete(spaceId: string, name: string): Promise<void> {
    const target = await checkedPath(join(this.deps.homeDir, 'personal-sync', 'supplements'), name);
    await rm(target, { force: true });
    this.scanDirty = true;
    this.kick(spaceId);
  }

  private async loadSubscriptionHashes(): Promise<Record<string, string>> {
    const ledgerPath = this.deps.subscriptionLedgerPath ?? join(this.deps.homeDir, 'portable-spaces-center.json');
    const ledger = await this.readJson<Record<string, unknown>>(ledgerPath);
    const hashes: Record<string, string> = {};
    if (ledger && isRecord(ledger['sources'])) {
      for (const entry of Object.values(ledger['sources'])) {
        if (!isRecord(entry) || !isRecord(entry['appliedExpectedHashes'])) continue;
        for (const [unitId, hash] of Object.entries(entry['appliedExpectedHashes'])) {
          if (typeof hash === 'string') hashes[unitId] = hash;
        }
      }
    }
    return hashes;
  }

  private async unitPlatformInvisible(unit: SpaceUnit | undefined): Promise<boolean> {
    if (!unit) return false;
    if (isExternalAssetDescriptor(unit)) {
      const scan = await scanPersonalSyncHome(this.deps.homeDir, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
      return !scan.assets.some((asset) => asset.path === unit.path);
    }
    const match = /^skills\/([^/]+)\//.exec(unit.path);
    if (!match) return false;
    const skillName = match[1]!;
    if (unit.path.endsWith('SKILL.md') && Buffer.isBuffer(unit.value)) {
      try {
        const metadata = parseSkillText({ text: unit.value.toString('utf8'), skillMdPath: unit.path, skillDirName: skillName, source: 'user' }).metadata;
        const osFilter = metadata['os'];
        if (osFilter !== undefined && isSkillSyncExcluded({ name: skillName, frontmatter: metadata, targetPlatform: (this.deps.platform ?? process.platform) as NodeJS.Platform })) return true;
        return false;
      } catch {
        return false;
      }
    }
    const rootUnitPath = `skills/${skillName}/SKILL.md`;
    const probe = await missing(readBounded(join(this.deps.homeDir, rootUnitPath)));
    if (!probe) return false;
    try {
      const metadata = parseSkillText({ text: probe.toString('utf8'), skillMdPath: rootUnitPath, skillDirName: skillName, source: 'user' }).metadata;
      return metadata['os'] !== undefined && isSkillSyncExcluded({ name: skillName, frontmatter: metadata, targetPlatform: (this.deps.platform ?? process.platform) as NodeJS.Platform });
    } catch {
      return false;
    }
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
    for (const invalidPath of invalidPaths) {
      const skillMatch = /^skills\/([^/]+)\//.exec(invalidPath);
      if (skillMatch && unit?.path.startsWith(`skills/${skillMatch[1]}/`)) return true;
    }
    return false;
  }

  private static readonly PERSONAL_CONFIG_BLOCKLIST = new Set(['disabled_skills', 'disabled_named_profiles', 'default_permission_mode', 'extra_skill_dirs']);

  private filterPortableConfigValue(value: unknown, path: readonly string[]): unknown {
    if (typeof value === 'string') {
      if (isMachineSpecificStringValue(value, path)) return undefined;
      if (/^https?:\/\//i.test(value.trim()) && URL.canParse(value.trim())) {
        try {
          const url = new URL(value.trim());
          let touched = false;
          for (const key of Array.from(url.searchParams.keys())) {
            if (/(?:token|key|secret|password|auth|signature|credential)/i.test(key)) {
              url.searchParams.delete(key);
              touched = true;
            }
          }
          if (touched) return url.toString();
        } catch {
        }
      }
      return value;
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const entry of value) {
        const filtered = this.filterPortableConfigValue(entry, path);
        if (filtered !== undefined) out.push(filtered);
      }
      return out;
    }
    if (isRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const filtered = this.filterPortableConfigValue(entry, [...path, key]);
        if (filtered !== undefined) out[key] = filtered;
      }
      return out;
    }
    return value;
  }

  private filterConfigUnitsForPersonalSync(units: Units): void {
    for (const [id, unit] of Array.from(units)) {
      if (unit.domain !== 'config') continue;
      const keyParts = unit.key[0]?.startsWith('config.') ? unit.key.slice(1) : unit.key;
      const section = keyParts[0] ?? '';
      if (PersonalSyncEngine.PERSONAL_CONFIG_BLOCKLIST.has(section)) {
        units.delete(id);
        continue;
      }
      if (unit.value === undefined || Buffer.isBuffer(unit.value)) continue;
      const filtered = this.filterPortableConfigValue(unit.value, keyParts);
      if (filtered === undefined) units.delete(id);
      else if (filtered !== unit.value) units.set(id, { ...unit, value: filtered });
    }
  }

  private async scanLocalUnits(state: SpaceState): Promise<{ units: Units; invalid: { path: string; reason: string }[]; assets: { path: string; sha256: string; sizeBytes: number }[] }> {
    const scan = await scanPersonalSyncHome(this.deps.homeDir, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    const { units } = toUnitsWithExcluded(scan.files, this.deps.configRegistry, { unknownSectionScope: 'portable' });
    for (const id of units.keys()) {
      const domain = units.get(id)?.domain;
      if (domain === 'credentials' || domain === 'sessions' || domain === 'plugins') units.delete(id);
    }
    this.filterConfigUnitsForPersonalSync(units);
    if (state.includePortableMemories) {
      for (const [id, unit] of await this.scanMemoryUnits(state)) units.set(id, unit);
    } else {
      for (const id of units.keys()) if (id.startsWith('memories:')) units.delete(id);
    }
    for (const asset of scan.assets) {
      const descriptor = JSON.stringify({
        type: 'external_asset',
        path: asset.path,
        sha256: asset.sha256,
        sizeBytes: asset.sizeBytes,
        sourceHint: `only stored on this device (${this.device?.label ?? this.device?.deviceId ?? 'unknown'})`,
      });
      const id = this.unitIdForPath(asset.path);
      if (id) units.set(id, { domain: 'instructions', path: asset.path, key: [asset.path], value: Buffer.from(descriptor, 'utf8') });
    }
    for (const [id, unit] of units) {
      if (isExternalAssetDescriptor(unit)) {
        const realAsset = scan.assets.some((asset) => asset.path === unit.path);
        if (!realAsset) units.delete(id);
      }
    }
    return { units, invalid: scan.invalid, assets: scan.assets };
  }

  private unitIdForPath(path: string): string | undefined {
    if (path.startsWith('skills/')) return `skills:${path.replaceAll('%', '%25').replaceAll('.', '%2E')}`;
    return undefined;
  }

  private async scanMemoryUnits(state: SpaceState): Promise<Units> {
    const units: Units = new Map();
    const scopes: { scope: MemoryScope; path: string }[] = [{ scope: { kind: 'global' }, path: 'global' }];
    if (state.memoryProjectId) scopes.push({ scope: { kind: 'workspace', workspaceId: state.memoryProjectId }, path: `workspace/${state.memoryProjectId}` });
    for (const { scope, path } of scopes) {
      const entries = await this.deps.memory.list(scope);
      for (const entry of entries) {
        if (entry.status !== 'active') continue;
        if (entry.applicability === 'machine-local') continue;
        const serialized = serializeMemoryMarkdown(scope, entry);
        const filePath = `memories/${path}/${entry.id}.md`;
        units.set(memoryUnitId(path, entry.id), { domain: 'memories', path: filePath, key: [filePath], value: Buffer.from(serialized, 'utf8') });
      }
    }
    return units;
  }

  private async catchUpRemote(spaceId: string, state: SpaceState): Promise<boolean> {
    const { client, vaultId } = this.requireClient();
    let changed = false;
    for (;;) {
      const { commits, headSeq } = await client.getCommits(vaultId, spaceId, state.headSeq, 0);
      if (commits.length === 0) {
        if (headSeq !== state.headSeq) state.headSeq = headSeq;
        return changed;
      }
      const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
      const maxSeq = Math.max(...commits.map((commit) => typeof commit['seq'] === 'number' ? commit['seq'] : 0));
      let undecryptablePrefix = false;
      let skippedUndecryptable = 0;
      for (const commit of commits) {
        const epoch = typeof commit['epoch'] === 'number' ? commit['epoch'] : 1;
        const box = commit['ciphertext'] as AesGcmBox | undefined;
        if (!box || typeof box['ciphertextBase64'] !== 'string') continue;
        let payload: CommitPayload;
        try {
          const plaintext = openSpacePayload(this.spaceKey(spaceId, epoch), box);
          payload = JSON.parse(plaintext.toString('utf8')) as CommitPayload;
        } catch {
          undecryptablePrefix = true;
          skippedUndecryptable += 1;
          continue;
        }
        if (undecryptablePrefix) {
          remoteUnits.clear();
          undecryptablePrefix = false;
        }
        if ((payload as { full?: boolean }).full === true) {
          remoteUnits.clear();
        }
        for (const op of payload.ops ?? []) {
          if (op.op === 'delete') {
            remoteUnits.delete(op.id);
          } else if (op.unit) {
            const restored = deserializedUnits({ [op.id]: op.unit as never });
            const unit = restored.get(op.id);
            if (unit) remoteUnits.set(op.id, unit);
          }
        }
        changed = true;
      }
      if (skippedUndecryptable > 0) {
        this.logWarn(`space ${spaceId}: skipped ${skippedUndecryptable} undecryptable commit(s) before seq ${maxSeq} (pre-join epochs are not recoverable by this device)`);
        state.lastError = `undecryptable_commits_skipped`;
      }
      if (maxSeq > state.headSeq) {
        state.headSeq = maxSeq;
        changed = true;
      }
      state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
    }
  }

  private mergeObjectPreservingMachines(domain: string, keyPath: string[], existing: unknown, incoming: unknown): unknown {
    if (!isRecord(existing) || !isRecord(incoming)) return incoming;
    const merged: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(existing)) merged[key] = value;
    for (const [key, value] of Object.entries(incoming)) {
      merged[key] = this.mergeObjectPreservingMachines(domain, [...keyPath, key], merged[key], value);
    }
    this.pruneNonPortableLeaves(domain, keyPath, merged, incoming);
    return merged;
  }

  private pruneNonPortableLeaves(domain: string, keyPath: string[], existing: Record<string, unknown>, incoming: Record<string, unknown>): void {
    for (const key of Object.keys(existing)) {
      const leafPath = domain === 'config' ? [...keyPath, key] : [];
      const isMachine = domain === 'config'
        ? classifyConfigSyncScope(keyPath[0] ?? '', leafPath.slice(1), this.deps.configRegistry, { unknownSectionScope: 'machine' }) !== 'portable'
        : ['cwd'].includes(key)
          || /(?:apikey|accesskey|token|secret|password|authorization|privatekey|cookie|auth|credential|bearer|signature)$/i.test(key.replaceAll(/[_-]/g, ''));
      if (isRecord(existing[key])) {
        if (isRecord(incoming[key])) {
          this.pruneNonPortableLeaves(domain, [...keyPath, key], existing[key] as Record<string, unknown>, incoming[key] as Record<string, unknown>);
          if (!isMachine && Object.keys(existing[key] as Record<string, unknown>).length === 0) delete existing[key];
        } else if (!(key in incoming)) {
          if (!isMachine) {
            const cleaned = { ...(existing[key] as Record<string, unknown>) };
            this.pruneNonPortableLeaves(domain, [...keyPath, key], cleaned, {});
            if (Object.keys(cleaned).length === 0) delete existing[key];
            else existing[key] = cleaned;
          }
        }
        continue;
      }
      if (!(key in incoming) && !isMachine) delete existing[key];
    }
  }

  private configFileForUnit(unit: SpaceUnit): string {
    if (unit.domain !== 'config') return '';
    return unit.key[0]?.startsWith('config.') ? unit.key[0] : 'config.toml';
  }

  private patchFileForUnit(unit: SpaceUnit): string | undefined {
    if (unit.domain === 'config') return this.configFileForUnit(unit);
    if (unit.domain === 'mcp') return 'mcp.json';
    if ((unit.domain === 'skills' || unit.domain === 'plugins') && !Buffer.isBuffer(unit.value) && unit.key[0] !== undefined && (unit.key[0] === 'skill_repos' || unit.key[0] === 'plugins')) return 'extensions.toml';
    if (unit.domain === 'recipes' && unit.key[0] === 'installation') return 'store/recipes/installations';
    return undefined;
  }

  private async applyUnitsToDisk(spaceId: string, apply: Units, deleteIds: string[], frozenPaths: ReadonlySet<string> = new Set()): Promise<{ failedMemoryIds: string[]; appliedIds: Set<string>; deletedIds: Set<string>; failedFileIds: Set<string> }> {
    const home = this.deps.homeDir;
    const state = this.spaces.get(spaceId);
    const memoryLaneEnabled = state?.includePortableMemories === true;
    const memoryOps: { scopePath: string; unit: SpaceUnit | undefined; id: string }[] = [];
    const plainPuts: [string, SpaceUnit][] = [];
    const plainDeletes: [string, SpaceUnit][] = [];
    const patchOps = new Map<string, { puts: [string, SpaceUnit][]; deletes: [string, SpaceUnit][] }>();
    const addPatchOp = (file: string, kind: 'puts' | 'deletes', id: string, unit: SpaceUnit): void => {
      let bucket = patchOps.get(file);
      if (!bucket) {
        bucket = { puts: [], deletes: [] };
        patchOps.set(file, bucket);
      }
      bucket[kind].push([id, unit]);
    };
    const pushedDeleteIds = new Set<string>();
    for (const [id, unit] of apply) {
      if (unit.value === undefined) continue;
      if (unit.domain === 'memories') {
        if (memoryLaneEnabled) memoryOps.push({ scopePath: unit.path.replace(/^memories\//, '').replace(/\/[^/]+$/, ''), unit, id });
        continue;
      }
      if (isExternalAssetDescriptor(unit)) continue;
      const patchFile = this.patchFileForUnit(unit);
      if (patchFile) {
        addPatchOp(patchFile, 'puts', id, unit);
        continue;
      }
      if (Buffer.isBuffer(unit.value)) plainPuts.push([id, unit]);
    }
    const baseLookup = new Map<string, SpaceUnit>();
    for (const id of deleteIds) {
      const prior = deserializedUnits((state?.base ?? {}) as Record<string, never>).get(id)
        ?? deserializedUnits((state?.remote ?? {}) as Record<string, never>).get(id);
      if (!prior) continue;
      baseLookup.set(id, prior);
      if (prior.domain === 'memories') {
        if (memoryLaneEnabled) memoryOps.push({ scopePath: prior.path.replace(/^memories\//, '').replace(/\/[^/]+$/, ''), unit: undefined, id });
        continue;
      }
      const patchFile = this.patchFileForUnit(prior);
      if (patchFile) {
        addPatchOp(patchFile, 'deletes', id, prior);
        continue;
      }
      plainDeletes.push([id, prior]);
    }

    const failedMemoryIds: string[] = [];
    const failedFileIds = new Set<string>();
    const appliedIds = new Set<string>();
    const deletedIds = new Set<string>();
    let configTouched = false;
    const backups = new Map<string, Buffer | undefined>();
    const backupFile = async (rel: string): Promise<void> => {
      if (!backups.has(rel)) backups.set(rel, await missing(readBounded(join(home, rel))));
    };

    for (const [file, ops] of patchOps) {
      if (frozenPaths.has(file)) continue;
      configTouched = true;
      const target = join(home, file);
      const bytes = await missing(readBounded(target));
      let parsed: Record<string, unknown> = {};
      if (bytes) {
        try {
          parsed = file === 'mcp.json' || file === 'store/recipes/installations'
            ? JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
            : parseTomlText(bytes.toString('utf8')) as Record<string, unknown>;
          if (!isRecord(parsed)) parsed = {};
        } catch {
          this.logWarn(`${file}: unparseable local file frozen during remote apply`);
          for (const [id] of [...ops.puts, ...ops.deletes]) failedFileIds.add(id);
          continue;
        }
      }
      let dirty = false;
      for (const [id, unit] of ops.puts) {
        try {
          dirty = this.applyPatchPut(file, parsed, id, unit) || dirty;
          if (!failedFileIds.has(id)) appliedIds.add(id);
        } catch (error) {
          this.logWarn(`patch put ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
          failedFileIds.add(id);
          appliedIds.delete(id);
        }
      }
      for (const [id, unit] of ops.deletes) {
        try {
          dirty = this.applyPatchDelete(file, parsed, id, unit) || dirty;
          if (!pushedDeleteIds.has(id)) deletedIds.add(id);
        } catch (error) {
          this.logWarn(`patch delete ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
          failedFileIds.add(id);
        }
      }
      if (!dirty) continue;
      await backupFile(file);
      const isEmpty = Object.keys(parsed).length === 0 || (file === 'mcp.json' && Object.keys(isRecord(parsed['mcpServers']) ? parsed['mcpServers'] as Record<string, unknown> : {}).length === 0 && Object.keys(parsed).every((key) => key === 'mcpServers'));
      if (isEmpty) {
        await rm(target, { force: true });
      } else if (file === 'mcp.json') {
        await writeFileAtomic(target, Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8'));
      } else if (file === 'store/recipes/installations') {
        await mkdir(dirname(target), { recursive: true });
        await writeFileAtomic(target, Buffer.from(JSON.stringify(parsed), 'utf8'));
      } else {
        await writeFileAtomic(target, Buffer.from(stringifyToml(parsed as Parameters<typeof stringifyToml>[0]), 'utf8'));
      }
    }

    for (const [id, unit] of plainPuts) {
      if (await this.unitPlatformInvisible(unit)) continue;
      if (unit.path.includes('..') || unit.path.includes('\0')) {
        failedFileIds.add(id);
        continue;
      }
      if (frozenPaths.has(unit.path)) continue;
      try {
        const target = await checkedPath(home, unit.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFileAtomic(target, unit.value as Buffer);
        appliedIds.add(id);
      } catch (error) {
        this.logWarn(`write ${unit.path} failed: ${error instanceof Error ? error.message : String(error)}`);
        failedFileIds.add(id);
      }
    }
    for (const [id, unit] of plainDeletes) {
      if (unit.path.includes('..')) continue;
      try {
        const target = await checkedPath(home, unit.path);
        await rm(target, { force: true });
        deletedIds.add(id);
      } catch (error) {
        this.logWarn(`delete ${unit.path} failed: ${error instanceof Error ? error.message : String(error)}`);
        failedFileIds.add(id);
      }
    }
    for (const op of memoryOps) {
      if (await this.applyMemoryOp(op)) {
        if (op.unit === undefined) deletedIds.add(op.id);
        else appliedIds.add(op.id);
      } else {
        failedMemoryIds.push(op.id);
      }
    }
    if (configTouched && this.deps.reloadLive) {
      try {
        await this.deps.reloadLive();
      } catch (error) {
        for (const [file, backup] of backups) {
          try {
            if (backup === undefined) await rm(join(home, file), { force: true });
            else await writeFileAtomic(join(home, file), backup);
          } catch {
          }
        }
        throw new PersonalSyncError('RELOAD_FAILED', `config reload failed after applying remote changes; restored previous config`, { cause: error });
      }
    }
    if (state && (configTouched || [...apply.values()].some((unit) => unit.domain === 'agents' || unit.domain === 'recipes'))) {
      state.needsNewSession = true;
    }
    return { failedMemoryIds, appliedIds, deletedIds, failedFileIds };
  }

  private applyPatchPut(file: string, parsed: Record<string, unknown>, id: string, unit: SpaceUnit): boolean {
    if (file.endsWith('.toml') && file.startsWith('config')) {
      const prefix = unit.key[0]?.startsWith('config.') ? 1 : 0;
      const keyPath = unit.key.slice(prefix);
      if (keyPath.length === 0) return false;
      const domain = keyPath[0]!;
      const existing = keyPath.length === 1 ? parsed[domain] : keyPath.reduce<unknown>((node, part, index) => {
        if (index === keyPath.length - 1) return node;
        return isRecord(node) ? node[part] : undefined;
      }, parsed);
      const priorNode = keyPath.length === 1 ? parsed[domain] : this.readPath(parsed, keyPath);
      const merged = this.mergeObjectPreservingMachines('config', keyPath, priorNode, structuredClone(unit.value));
      assignPath(parsed as Record<string, never>, keyPath, merged);
      void existing;
      void domain;
      return true;
    }
    if (file === 'mcp.json') {
      const serverId = unit.key[0]!;
      if (!isRecord(parsed['mcpServers'])) parsed['mcpServers'] = {};
      const servers = parsed['mcpServers'] as Record<string, unknown>;
      const merged = this.mergeObjectPreservingMachines('mcp', [serverId], servers[serverId], structuredClone(unit.value));
      servers[serverId] = merged;
      return true;
    }
    if (file === 'extensions.toml') {
      const section = unit.key[0]!;
      const matchKey = section === 'skill_repos' ? 'name' : 'id';
      const entryKey = unit.key[1]!;
      const list = Array.isArray(parsed[section]) ? [...parsed[section] as Record<string, unknown>[]] : [];
      const index = list.findIndex((entry) => isRecord(entry) && entry[matchKey] === entryKey);
      const value = structuredClone(isRecord(unit.value) ? unit.value : {});
      if (index >= 0) list[index] = { ...list[index], ...value };
      else list.push(value);
      parsed[section] = list;
      return true;
    }
    if (file === 'store/recipes/installations') {
      const installId = unit.key[1]!;
      if (!isRecord(unit.value)) return false;
      parsed[installId] = structuredClone(unit.value);
      return true;
    }
    return false;
  }

  private readPath(data: Record<string, unknown>, path: string[]): unknown {
    let node: unknown = data;
    for (const part of path) {
      if (!isRecord(node)) return undefined;
      node = node[part];
    }
    return node;
  }

  private applyPatchDelete(file: string, parsed: Record<string, unknown>, id: string, unit: SpaceUnit): boolean {
    void id;
    if (file.endsWith('.toml') && file.startsWith('config')) {
      const prefix = unit.key[0]?.startsWith('config.') ? 1 : 0;
      const keyPath = unit.key.slice(prefix);
      if (keyPath.length === 0) return false;
      const existing = this.readPath(parsed, keyPath);
      if (existing === undefined) return false;
      if (isRecord(existing)) {
        const cleaned = structuredClone(existing) as Record<string, unknown>;
        this.pruneNonPortableLeaves('config', keyPath, cleaned, {});
        if (Object.keys(cleaned).length === 0) {
          assignPath(parsed as Record<string, never>, keyPath, undefined);
        } else {
          assignPath(parsed as Record<string, never>, keyPath, cleaned);
        }
      } else {
        assignPath(parsed as Record<string, never>, keyPath, undefined);
      }
      return true;
    }
    if (file === 'mcp.json') {
      const serverId = unit.key[0]!;
      const servers = isRecord(parsed['mcpServers']) ? parsed['mcpServers'] as Record<string, unknown> : undefined;
      if (!servers || !(serverId in servers)) return false;
      const existing = servers[serverId];
      if (isRecord(existing)) {
        const cleaned = structuredClone(existing) as Record<string, unknown>;
        this.pruneNonPortableLeaves('mcp', [serverId], cleaned, {});
        if (Object.keys(cleaned).length === 0) delete servers[serverId];
        else servers[serverId] = cleaned;
      } else {
        delete servers[serverId];
      }
      return true;
    }
    if (file === 'extensions.toml') {
      const section = unit.key[0]!;
      const matchKey = section === 'skill_repos' ? 'name' : 'id';
      const entryKey = unit.key[1]!;
      const list = Array.isArray(parsed[section]) ? [...parsed[section] as Record<string, unknown>[]] : [];
      const index = list.findIndex((entry) => isRecord(entry) && entry[matchKey] === entryKey);
      if (index < 0) return false;
      list.splice(index, 1);
      if (list.length === 0) delete parsed[section];
      else parsed[section] = list;
      return true;
    }
    if (file === 'store/recipes/installations') {
      const installId = unit.key[1]!;
      if (!(installId in parsed)) return false;
      delete parsed[installId];
      return true;
    }
    return false;
  }

  private async applyMemoryOp(op: { scopePath: string; unit: SpaceUnit | undefined; id: string }): Promise<boolean> {
    const parts = op.scopePath.split('/');
    const scope: MemoryScope = parts[0] === 'workspace' && parts[1] ? { kind: 'workspace', workspaceId: parts[1] } : { kind: 'global' };
    const memoryId = op.unit ? op.unit.path.replace(/^memories\//, '').split('/').pop()?.replace(/\.md$/, '') : op.id.replace(/^memories:/, '').split('/').pop()?.replace(/\.md$/, '');
    if (!memoryId) return false;
    if (op.unit === undefined || !Buffer.isBuffer(op.unit.value)) {
      try {
        const existing = await this.deps.memory.get(scope, memoryId);
        if (!existing) return true;
        await this.deps.memory.delete(scope, memoryId, existing.revision, 'import');
        return true;
      } catch (error) {
        this.logWarn(`memory delete failed for ${memoryId}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }
    try {
      const doc = parseMemoryMarkdown(op.unit.value.toString('utf8'));
      const existing = await this.deps.memory.get(scope, memoryId);
      const mutation: MemoryMutation = {
        action: existing ? 'update' : 'create',
        scope,
        id: existing ? memoryId : undefined,
        importedId: existing ? undefined : memoryId,
        ...(existing ? { expectedRevision: existing.revision } : {}),
        type: doc.type,
        title: doc.title,
        body: doc.body,
        pinned: doc.pinned,
        ...(doc.basis === undefined ? {} : { basis: doc.basis }),
        ...(doc.validity === undefined ? {} : { validity: doc.validity }),
        reason: 'personal-sync remote apply',
        source: { writer: 'import' },
      };
      await this.deps.memory.put(mutation);
      return true;
    } catch (error) {
      this.logWarn(`memory apply failed for ${memoryId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private readonly pollAborters = new Map<string, AbortController>();

  private kick(spaceId: string): void {
    this.pollAborters.get(spaceId)?.abort();
    const notify = this.kicks.get(spaceId);
    if (notify) notify();
  }

  private readonly reruns = new Map<string, boolean>();

  private readonly cycleErrors = new Map<string, string>();

  private runCycle(spaceId: string): Promise<void> {
    const existing = this.cycleChains.get(spaceId);
    if (existing) {
      this.reruns.set(spaceId, true);
      return existing;
    }
    const chain = (async () => {
      do {
        this.reruns.delete(spaceId);
        try {
          await this.cycle(spaceId);
          this.cycleErrors.delete(spaceId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.cycleErrors.set(spaceId, message);
          this.logWarn(`space ${spaceId} cycle failed: ${message}`);
          const state = this.spaces.get(spaceId);
          if (state) {
            state.lastError = message;
            await this.saveSpaceState(state).catch(() => undefined);
          }
          break;
        }
      } while (this.reruns.get(spaceId) === true);
    })();
    const tracked = chain.finally(() => {
      if (this.cycleChains.get(spaceId) === tracked) this.cycleChains.delete(spaceId);
    });
    this.cycleChains.set(spaceId, tracked);
    return tracked;
  }

  private conflictSnapshotValue(unit: SpaceUnit | undefined): Record<string, unknown> | undefined {
    if (!unit || unit.domain === 'credentials') return undefined;
    const serialized = serializedUnits(new Map(unit.value === undefined ? [] : [['x', unit]]));
    const entry = serialized['x'];
    if (!entry || entry.data === undefined) return undefined;
    if (entry.data.length > 256 * 1024) return undefined;
    return entry as Record<string, unknown>;
  }

  private async cycle(spaceId: string): Promise<void> {
    const state = await this.loadSpaceState(spaceId);
    if (state.paused) return;
    if (!this.device?.vaultId) return;
    try {
      await this.refreshMembership();
    } catch (error) {
      if (error instanceof StoreRequestError && error.code === 'DEVICE_REVOKED') {
        state.lastError = 'device_revoked';
        state.paused = true;
        await this.saveSpaceState(state);
        return;
      }
      throw error;
    }
    await this.catchUpRemote(spaceId, state);
    this.subscriptionHashes = await this.loadSubscriptionHashes();
    await this.mergeAvailabilityFromTransport(state);
    const availability = this.stateAvailability(state);
    const { pinned, disabled } = this.stateOverrides(state);
    const scan = await this.scanLocalUnits(state);
    const localUnits = scan.units;
    state.externalAssets = scan.assets.map((asset) => ({
      assetId: asset.path,
      unitId: this.unitIdForPath(asset.path) ?? asset.path,
      sha256: asset.sha256,
      sizeBytes: asset.sizeBytes,
      sourceHint: `only stored on this device`,
      availableOnDevice: true,
    }));
    const baseUnits = deserializedUnits(state.base as Record<string, never>);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const allIds = new Set<string>([...localUnits.keys(), ...remoteUnits.keys(), ...baseUnits.keys()]);
    const ops: { id: string; op: 'put' | 'delete'; unit?: Record<string, unknown> }[] = [];
    const apply: Units = new Map();
    const applyDeletes: string[] = [];
    const mergedUploads: Units = new Map();
    const convergedApplyOnly = new Set<string>();
    const conflicts = { ...state.conflicts };
    const frozenPaths = new Set(scan.invalid.map((entry) => entry.path));
    const localOnly = new Set(state.localOnly);
    const importedMemoryIds = new Set(state.importedMemoryIds ?? []);

    for (const id of [...allIds].toSorted()) {
      const local = localUnits.get(id);
      const base = baseUnits.get(id);
      const remote = remoteUnits.get(id);
      if (pinned[id] !== undefined || disabled[id] !== undefined) continue;
      if (availability[id] === 'device_only') continue;
      if (!state.includePortableMemories && id.startsWith('memories:')) continue;
      if (availability[id] === 'on_demand' && !state.optedInOnDemand.includes(id)) {
        if (local === undefined) baseUnits.delete(id);
        continue;
      }
      if (this.unitFrozenByInvalid(id, local ?? remote ?? base, frozenPaths)) continue;
      if (localOnly.has(id) && remote === undefined) continue;
      if (localOnly.has(id) && remote !== undefined) localOnly.delete(id);
      if (id.startsWith('memories:') && base === undefined && remote !== undefined && local === undefined && !importedMemoryIds.has(id)) {
        apply.set(id, remote);
        continue;
      }
      const tombstoned = state.onDemandRemoved.includes(id);
      const decisionInput = tombstoned && local === undefined ? base : local;
      const decision = decideUnit(id, decisionInput, base, remote);
      if (decision.kind === 'unchanged') {
        if (base === undefined && local !== undefined && remote !== undefined) baseUnits.set(id, remote);
        else if (base !== undefined && local !== undefined && remote !== undefined && !sameSyncUnit(base, remote)) baseUnits.set(id, remote);
        if (conflicts[id] === undefined) continue;
      }
      if (decision.kind === 'upload') {
        if (decision.unit === undefined && await this.unitPlatformInvisible(remote ?? base)) continue;
        const subscriptionHash = this.subscriptionHashes[id];
        if (subscriptionHash !== undefined && local !== undefined && unitHash(local, HASH_KEY) === subscriptionHash) {
          if (base === undefined && remote !== undefined) baseUnits.set(id, local);
          continue;
        }
        const serialized = serializedUnits(new Map(decision.unit ? [[id, decision.unit]] : []));
        ops.push({ id, op: decision.unit === undefined ? 'delete' : 'put', ...(decision.unit ? { unit: serialized[id] } : {}) });
        mergedUploads.set(id, decision.unit as SpaceUnit);
        continue;
      }
      if (decision.kind === 'apply') {
        if (decision.unit === undefined) {
          applyDeletes.push(id);
        } else {
          const mode = availability[id];
          if (mode === 'on_demand' && !state.optedInOnDemand.includes(id)) {
            baseUnits.set(id, remote as SpaceUnit);
            continue;
          }
          if (disabled[id] !== undefined) continue;
          apply.set(id, decision.unit);
        }
        continue;
      }
      if (decision.kind === 'merged') {
        apply.set(id, decision.unit);
        convergedApplyOnly.add(id);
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
            delete conflicts[id];
            continue;
          }
        }
        if (conflicts[id] === undefined) {
          const quarantines: string[] = [];
          const surviving = local ?? undefined;
          const remoteCopy = decision.conflictKind !== 'delete_modify' ? decision.remote : undefined;
          for (const [copy, tag] of [[surviving, 'local'] as const, [remoteCopy, 'remote'] as const]) {
            if (copy && Buffer.isBuffer(copy.value) && copy.domain !== 'memories' && copy.domain !== 'config' && !copy.path.includes('..')) {
              const quarantineRel = `${copy.path}.sync-conflict-${tag}-${Date.now()}`;
              const target = await checkedPath(this.deps.homeDir, quarantineRel);
              await mkdir(dirname(target), { recursive: true });
              await writeFileAtomic(target, copy.value);
              quarantines.push(quarantineRel);
            }
          }
          if (decision.conflictKind === 'delete_modify' && local !== undefined && remote === undefined) {
            if (local.domain === 'memories') {
              const scopePath = local.path.replace(/^memories\//, '').replace(/\/[^/]+$/, '');
              await this.applyMemoryOp({ scopePath, unit: undefined, id });
            } else if (Buffer.isBuffer(local.value) && !local.path.includes('..') && local.domain !== 'config') {
              await rm(await checkedPath(this.deps.homeDir, local.path), { force: true });
            }
          }
          conflicts[id] = {
            unitId: id,
            kind: decision.conflictKind,
            path: (remote ?? local ?? base)?.path,
            domain: (remote ?? local ?? base)?.domain,
            localSummary: unitSummary(local),
            remoteSummary: unitSummary(decision.remote),
            ...(conflictPreview(local) === undefined ? {} : { localPreview: conflictPreview(local) }),
            ...(conflictPreview(decision.remote) === undefined ? {} : { remotePreview: conflictPreview(decision.remote) }),
            ...(this.conflictSnapshotValue(local) === undefined ? {} : { localUnit: this.conflictSnapshotValue(local) }),
            ...(this.conflictSnapshotValue(decision.remote) === undefined ? {} : { remoteUnit: this.conflictSnapshotValue(decision.remote) }),
            ...(this.conflictSnapshotValue(base) === undefined ? {} : { baseUnit: this.conflictSnapshotValue(base) }),
            quarantines,
            detectedAt: new Date().toISOString(),
            state: 'open',
          };
        }
        continue;
      }
    }

    const tombstones = new Set(state.onDemandRemoved);
    for (const id of allIds) {
      const onDemandHeld = availability[id] === 'on_demand' && !state.optedInOnDemand.includes(id);
      if (!baseUnits.has(id) && !remoteUnits.has(id)) {
        tombstones.delete(id);
        continue;
      }
      if (localUnits.has(id)) {
        if (onDemandHeld) continue;
        tombstones.delete(id);
        continue;
      }
      if (onDemandHeld) tombstones.add(id);
    }
    state.onDemandRemoved = [...tombstones];
    const filteredApply: Units = new Map();
    for (const [id, unit] of apply) {
      if (frozenPaths.size > 0 && this.unitFrozenByInvalid(id, unit, frozenPaths)) continue;
      if (unit.value === undefined) continue;
      filteredApply.set(id, unit);
    }
    const filteredDeletes = applyDeletes.filter((id) => !this.unitFrozenByInvalid(id, baseUnits.get(id) ?? remoteUnits.get(id), frozenPaths));

    const hadWrites = filteredApply.size > 0 || filteredDeletes.length > 0;
    const failedMemoryIds = new Set<string>();
    let appliedIds = new Set<string>();
    let deletedIds = new Set<string>();
    if (hadWrites) {
      const outcome = await this.applyUnitsToDisk(spaceId, filteredApply, filteredDeletes.filter((unitId) => baseUnits.has(unitId) || remoteUnits.has(unitId)), frozenPaths);
      for (const failedId of outcome.failedMemoryIds) failedMemoryIds.add(failedId);
      appliedIds = outcome.appliedIds;
      deletedIds = outcome.deletedIds;
      for (const id of outcome.failedFileIds) failedMemoryIds.add(id);
      this.scanDirty = true;
    }

    if (ops.length > 0) {
      const { client, vaultId } = this.requireClient();
        const epoch = Math.max(...(this.spaceKeys.get(spaceId)?.keys() ?? [1]));
      const batches: typeof ops[] = [];
      let current: typeof ops = [];
      let currentBytes = 0;
      for (const op of ops) {
        const data = op.unit?.['data'];
        const size = (typeof data === 'string' ? data.length : 0) + 2048;
        if (current.length > 0 && currentBytes + size > 8 * 1024 * 1024) {
          batches.push(current);
          current = [];
          currentBytes = 0;
        }
        current.push(op);
        currentBytes += size;
      }
      if (current.length > 0) batches.push(current);
      const posted: typeof ops = [];
      let failedBatch = false;
      for (const batch of batches) {
        const payload: CommitPayload = { format: 'kiki.personal-sync-commit.v1', spaceId, baseSeq: state.headSeq, ops: batch };
        const box = sealSpacePayload(this.spaceKey(spaceId), Buffer.from(JSON.stringify(payload), 'utf8'));
        try {
          const result = await client.postCommit(vaultId, spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box });
          state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
          state.headSeq = Math.max(state.headSeq, result.seq);
          posted.push(...batch);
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
          if (error instanceof StoreRequestError && error.status === 409) {
            state.base = serializedUnits(baseUnits) as Record<string, unknown>;
            await this.saveSpaceState(state);
            this.reruns.set(spaceId, true);
            return;
          }
          if (error instanceof StoreRequestError && error.status === 413) {
            this.logWarn(`space ${spaceId}: commit batch rejected as too large; remaining ops deferred`);
            failedBatch = true;
            break;
          }
          throw error;
        }
      }
      void posted;
      void failedBatch;
    }

    for (const id of allIds) {
      if (ops.some((op) => op.id === id)) continue;
      if (convergedApplyOnly.has(id)) {
        if (appliedIds.has(id) && !failedMemoryIds.has(id)) {
          const remote = remoteUnits.get(id);
          if (remote !== undefined) baseUnits.set(id, remote);
        }
        continue;
      }
      if (conflicts[id] !== undefined) continue;
      if (pinned[id] !== undefined || disabled[id] !== undefined) continue;
      if (failedMemoryIds.has(id)) continue;
      if (appliedIds.has(id)) {
        const remote = remoteUnits.get(id);
        if (remote !== undefined) {
          baseUnits.set(id, remote);
          if (id.startsWith('memories:')) importedMemoryIds.add(id);
        }
        continue;
      }
      if (deletedIds.has(id)) {
        baseUnits.delete(id);
        continue;
      }
      const scanned = localUnits.get(id);
      const substituted = scanned === undefined && state.onDemandRemoved.includes(id) ? baseUnits.get(id) : scanned;
      const decision = decideUnit(id, substituted, baseUnits.get(id), remoteUnits.get(id));
      if (decision.kind === 'unchanged') {
        const remote = remoteUnits.get(id);
        if (remote !== undefined && scanned !== undefined && sameSyncUnit(scanned, remote) && !sameSyncUnit(baseUnits.get(id), remote)) {
          baseUnits.set(id, remote);
        }
      }
    }
    state.base = serializedUnits(baseUnits) as Record<string, unknown>;
    state.localOnly = [...localOnly];
    state.conflicts = conflicts;
    state.importedMemoryIds = [...importedMemoryIds];
    if (failedMemoryIds.size === 0) {
      state.appliedSeq = state.headSeq;
      state.lastSyncedAt = new Date().toISOString();
      if (!state.lastError?.startsWith('undecryptable_commit_')) state.lastError = undefined;
    } else {
      state.lastError = `apply_failed:${[...failedMemoryIds].slice(0, 4).join(',')}`;
    }
    await this.saveSpaceState(state);
    await this.pushStatusSnapshot();
  }

  private async pushStatusSnapshot(): Promise<void> {
    if (!this.client || !this.device?.vaultId) return;
    try {
      const spaces: Record<string, unknown> = {};
      for (const [spaceId, state] of this.spaces) {
        spaces[spaceId] = {
          appliedSeq: state.headSeq,
          lastSyncedAt: state.lastSyncedAt,
          conflicts: Object.keys(state.conflicts).length,
        };
      }
      const snapshot = { deviceId: this.device.deviceId, spaces, at: new Date().toISOString() };
      const firstSpace = [...this.spaceKeys.keys()][0];
      if (!firstSpace) return;
      const box = sealSpacePayload(this.spaceKey(firstSpace), Buffer.from(JSON.stringify(snapshot), 'utf8'));
      await this.client.putStatus(this.device.vaultId, this.device.deviceId, { encrypted: box });
    } catch {
    }
  }

  private async decryptedDeviceStatuses(): Promise<Map<string, { at?: string; spaces: Record<string, unknown>; updatedAt?: string }>> {
    const result = new Map<string, { at?: string; spaces: Record<string, unknown>; updatedAt?: string }>();
    if (!this.client || !this.device?.vaultId) return result;
    let snapshots: Record<string, unknown>[] = [];
    try {
      snapshots = (await this.client.listStatus(this.device.vaultId)).snapshots;
    } catch {
      return result;
    }
    for (const record of snapshots) {
      const deviceId = typeof record['deviceId'] === 'string' ? record['deviceId'] : '';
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
          const spaces: Record<string, unknown> = {};
          for (const [id, entry] of Object.entries(isRecord(decoded['spaces']) ? decoded['spaces'] : {})) {
            if (!isRecord(entry)) continue;
            spaces[id] = {
              ...(typeof entry['appliedSeq'] === 'number' ? { appliedSeq: entry['appliedSeq'] } : {}),
              ...(typeof entry['lastSyncedAt'] === 'string' ? { lastSyncedAt: entry['lastSyncedAt'] } : {}),
              ...(typeof entry['conflicts'] === 'number' ? { conflicts: entry['conflicts'] } : {}),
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

  async resolveConflict(input: { spaceId: string; unitId: string; resolution: 'keep_local' | 'take_remote' | 'restore_version' }): Promise<void> {
    const state = await this.loadSpaceState(input.spaceId);
    const conflict = state.conflicts[input.unitId];
    if (!conflict) throw new Error(`No open conflict for ${input.unitId}`);
    const baseUnits = deserializedUnits(state.base as Record<string, never>);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const scan = await this.scanLocalUnits(state);
    const local = scan.units.get(input.unitId);
    const remote = remoteUnits.get(input.unitId);
    const snapshotUnit = (entry: unknown): SpaceUnit | undefined => {
      if (!isRecord(entry)) return undefined;
      const restored = deserializedUnits({ [input.unitId]: entry as never });
      return restored.get(input.unitId);
    };
    const verifyApplied = async (expected: SpaceUnit): Promise<boolean> => {
      if (expected.domain === 'memories') return true;
      if (!Buffer.isBuffer(expected.value)) return true;
      if (expected.path.includes('..')) return false;
      const bytes = await missing(readBounded(await checkedPath(this.deps.homeDir, expected.path)));
      return bytes !== undefined && bytes.equals(expected.value);
    };
    if (input.resolution === 'take_remote') {
      const outcome = remote
        ? await this.applyUnitsToDisk(input.spaceId, new Map([[input.unitId, remote]]), [])
        : await this.applyUnitsToDisk(input.spaceId, new Map(), [input.unitId]);
      const applied = remote
        ? outcome.appliedIds.has(input.unitId)
        : outcome.deletedIds.has(input.unitId);
      if (!applied || outcome.failedMemoryIds.includes(input.unitId)) {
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
      const base = baseUnits.get(input.unitId) ?? snapshotUnit(conflict['baseUnit']);
      if (!base || base.value === undefined) {
        throw new PersonalSyncError('NO_COMMON_BASE', `No common base version for ${input.unitId}; restore_version is unavailable for initial divergence`);
      }
      const outcome = await this.applyUnitsToDisk(input.spaceId, new Map([[input.unitId, base]]), []);
      if (!outcome.appliedIds.has(input.unitId) || outcome.failedMemoryIds.includes(input.unitId)) {
        throw new PersonalSyncError('RESOLUTION_NOT_APPLIED', `Base version of ${input.unitId} could not be written; conflict left open`);
      }
      const { client, vaultId } = this.requireClient();
      const serialized = serializedUnits(new Map([[input.unitId, base]]));
      const epoch = Math.max(...(this.spaceKeys.get(input.spaceId)?.keys() ?? [1]));
      const payload: CommitPayload = { format: 'kiki.personal-sync-commit.v1', spaceId: input.spaceId, baseSeq: state.headSeq, ops: [{ id: input.unitId, op: 'put', unit: serialized[input.unitId] }] };
      const box = sealSpacePayload(this.spaceKey(input.spaceId), Buffer.from(JSON.stringify(payload), 'utf8'));
      const result = await client.postCommit(vaultId, input.spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box });
      state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
      state.headSeq = Math.max(state.headSeq, result.seq);
      remoteUnits.set(input.unitId, base);
      state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
    } else {
      let winner = local;
      if (!winner || winner.value === undefined) {
        winner = snapshotUnit(conflict['localUnit']);
        if (winner && winner.value !== undefined) {
          const restoreOutcome = await this.applyUnitsToDisk(input.spaceId, new Map([[input.unitId, winner]]), []);
          if (!restoreOutcome.appliedIds.has(input.unitId) && !winner.path.includes('personal-sync')) {
            throw new PersonalSyncError('RESOLUTION_NOT_APPLIED', `Local version of ${input.unitId} could not be restored from the conflict snapshot; conflict left open`);
          }
        }
      }
      if (!winner || winner.value === undefined) {
        const { client, vaultId } = this.requireClient();
        const epoch = Math.max(...(this.spaceKeys.get(input.spaceId)?.keys() ?? [1]));
        const payload: CommitPayload = { format: 'kiki.personal-sync-commit.v1', spaceId: input.spaceId, baseSeq: state.headSeq, ops: [{ id: input.unitId, op: 'delete' }] };
        const box = sealSpacePayload(this.spaceKey(input.spaceId), Buffer.from(JSON.stringify(payload), 'utf8'));
        const result = await client.postCommit(vaultId, input.spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box });
        state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
        state.headSeq = Math.max(state.headSeq, result.seq);
        baseUnits.delete(input.unitId);
        remoteUnits.delete(input.unitId);
        state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
      } else {
        const { client, vaultId } = this.requireClient();
        const serialized = serializedUnits(new Map([[input.unitId, winner]]));
        const epoch = Math.max(...(this.spaceKeys.get(input.spaceId)?.keys() ?? [1]));
        const payload: CommitPayload = { format: 'kiki.personal-sync-commit.v1', spaceId: input.spaceId, baseSeq: state.headSeq, ops: [{ id: input.unitId, op: 'put', unit: serialized[input.unitId] }] };
        const box = sealSpacePayload(this.spaceKey(input.spaceId), Buffer.from(JSON.stringify(payload), 'utf8'));
        const result = await client.postCommit(vaultId, input.spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box });
        state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
        state.headSeq = Math.max(state.headSeq, result.seq);
        baseUnits.set(input.unitId, winner);
        remoteUnits.set(input.unitId, winner);
        state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
      }
    }
    state.base = serializedUnits(baseUnits) as Record<string, unknown>;
    delete state.conflicts[input.unitId];
    await this.saveSpaceState(state);
    this.scanDirty = true;
    this.kick(input.spaceId);
  }

  async batchToggle(input: { spaceId: string; ops: { unitId: string; action: 'enable' | 'disable' }[]; ttlMs?: number }): Promise<{ commandId: string }> {
    const { client, vaultId } = this.requireClient();
    const commandId = randomHex(8);
    const expiresAt = new Date(Date.now() + (input.ttlMs ?? 3600_000)).toISOString();
    const box = sealSpacePayload(this.spaceKey(input.spaceId), Buffer.from(JSON.stringify({ ops: input.ops }), 'utf8'));
    await client.postCommand(vaultId, commandId, input.spaceId, { ciphertextBase64: box.ciphertextBase64, ivBase64: box.ivBase64, tagBase64: box.tagBase64 }, expiresAt);
    return { commandId };
  }

  async commandStatus(commandId: string): Promise<Record<string, unknown>> {
    const { client, vaultId } = this.requireClient();
    return (await client.getCommand(vaultId, commandId)).command;
  }

  private async processCommands(): Promise<void> {
    if (!this.client || !this.device?.vaultId) return;
    const { client, vaultId } = this.requireClient();
    let commands: Record<string, unknown>[] = [];
    try {
      commands = (await client.listCommands(vaultId)).commands;
    } catch {
      return;
    }
    for (const command of commands) {
      const id = str(command['commandId']);
      if (!id) continue;
      const acks = isRecord(command['acks']) ? command['acks'] : {};
      if (acks[this.device.deviceId] !== undefined) continue;
      const expired = Date.parse(str(command['expiresAt'])) < Date.now();
      if (expired) {
        await client.ackCommand(vaultId, id, 'offline_not_applied').catch(() => undefined);
        continue;
      }
      const spaceId = str(command['spaceId']);
      const payload = isRecord(command['payload']) ? command['payload'] : {};
      const box: AesGcmBox = {
        ciphertextBase64: str(payload['ciphertextBase64']),
        ivBase64: str(payload['ivBase64']),
        tagBase64: str(payload['tagBase64']),
      };
      if (!box.ciphertextBase64 || !spaceId) {
        await client.ackCommand(vaultId, id, 'offline_not_applied').catch(() => undefined);
        continue;
      }
      let ops: Record<string, unknown>[];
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
        if (!plaintext) plaintext = openSpacePayload(this.spaceKey(spaceId), box);
        const decoded: unknown = JSON.parse(plaintext.toString('utf8'));
        ops = isRecord(decoded) && Array.isArray(decoded['ops']) ? decoded['ops'] as Record<string, unknown>[] : [];
      } catch (error) {
        this.logWarn(`command ${id}: cannot decrypt for space ${spaceId}: ${error instanceof Error ? error.message : String(error)}`);
        await client.ackCommand(vaultId, id, 'offline_not_applied').catch(() => undefined);
        continue;
      }
      try {
        const state = await this.loadSpaceState(spaceId);
        const { pinned, disabled, modelOverrides } = this.stateOverrides(state);
        let result: 'ack' | 'offline_not_applied' = 'ack';
        for (const op of ops) {
          const unitId = str(op['unitId']);
          if (!unitId) continue;
          try {
            if (op['action'] === 'disable') {
              disabled[unitId] = { at: new Date().toISOString(), by: `command:${id}` };
              await this.adjustLocalDisableList({ unitId, disable: true });
            }
            if (op['action'] === 'enable') {
              delete disabled[unitId];
              await this.adjustLocalDisableList({ unitId, disable: false });
            }
          } catch (error) {
            this.logWarn(`command ${id} op ${unitId} failed: ${error instanceof Error ? error.message : String(error)}`);
            result = 'offline_not_applied';
          }
        }
        state.overrides = { pinned, disabled, modelOverrides };
        await this.saveSpaceState(state);
        await client.ackCommand(vaultId, id, result).catch(() => undefined);
        this.kick(spaceId);
      } catch (error) {
        this.logWarn(`command ${id} processing failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private credentialGrantMeta(device: DeviceState, input: {
    credentialId: string;
    authorizedDeviceIds: string[];
    scopeFingerprint: string;
    revision: string;
    priorVersion: number;
  }): Record<string, unknown> {
    const unsigned: Record<string, unknown> = {
      credentialId: input.credentialId,
      granterDeviceId: device.deviceId,
      grantVersion: Math.max(1, input.priorVersion + 1),
      authorizedDeviceIds: input.authorizedDeviceIds,
      scopeFingerprint: input.scopeFingerprint,
      revision: input.revision,
    };
    return {
      ...unsigned,
      granterSignatureBase64: signPayload(device.authPrivateKeyPem, stableStringify(unsigned)),
    };
  }

  private async readCredentialGrantMeta(vaultId: string, credentialId: string): Promise<{ meta: Record<string, unknown>; recordExists: boolean }> {
    const { client } = this.requireClient();
    try {
      const record = await client.getCredential(vaultId, credentialId);
      const meta = isRecord(record.credential['meta']) ? record.credential['meta'] as Record<string, unknown> : {};
      return { meta, recordExists: true };
    } catch (error) {
      if (error instanceof StoreRequestError && error.status === 404) return { meta: {}, recordExists: false };
      throw new PersonalSyncError('GRANT_META_UNREADABLE', `Failed to read credential '${credentialId}' grant metadata; refusing to treat the authorized device list as empty`, { cause: error });
    }
  }

  async grantCredential(input: { credentialId: string; authorizedDeviceIds: string[]; scopeFingerprint?: string }): Promise<void> {
    const { client, vaultId, device } = this.requireClient();
    const membership = await this.refreshMembership();
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const entry = await this.readCredentialEntry(input.credentialId);
    if (!entry) throw new PersonalSyncError('CREDENTIAL_NOT_FOUND', `Credential '${input.credentialId}' not found in local pool`);
    if (entry.kind !== undefined && entry.kind !== 'api_key') {
      throw new PersonalSyncError('CREDENTIAL_KIND_UNSUPPORTED', `Credential '${input.credentialId}' kind '${entry.kind}' cannot be granted through personal sync`);
    }
    const scopeFingerprint = input.scopeFingerprint ?? await this.credentialScopeFingerprint(input.credentialId);
    const recipients = new Set<string>();
    for (const id of [...input.authorizedDeviceIds, device.deviceId]) {
      const target = devices.find((item) => item['deviceId'] === id);
      if (!target) throw new PersonalSyncError('DEVICE_NOT_MEMBER', `Device ${id} is not an active vault member`);
      recipients.add(String(target['x25519Recipient']));
    }
    const { meta: priorMeta } = await this.readCredentialGrantMeta(vaultId, input.credentialId);
    const priorVersion = typeof priorMeta['grantVersion'] === 'number' ? priorMeta['grantVersion'] : 0;
    const envelope = await sealCredentialEntry(input.credentialId, { ...entry, syncPolicy: 'synced' }, [...recipients], this.cipher);
    await client.putCredential(vaultId, input.credentialId, envelope, this.credentialGrantMeta(device, {
      credentialId: input.credentialId,
      authorizedDeviceIds: input.authorizedDeviceIds,
      scopeFingerprint,
      revision: envelope.revision,
      priorVersion,
    }));
  }

  async revokeCredential(input: { credentialId: string; deviceId: string }): Promise<void> {
    const { client, vaultId, device } = this.requireClient();
    const { meta, recordExists } = await this.readCredentialGrantMeta(vaultId, input.credentialId);
    if (!recordExists) throw new PersonalSyncError('CREDENTIAL_NOT_GRANTED', `Credential '${input.credentialId}' has no grant to revoke`);
    const authorized = (Array.isArray(meta['authorizedDeviceIds']) ? meta['authorizedDeviceIds'] as unknown[] : []).filter((id) => id !== input.deviceId && typeof id === 'string') as string[];
    const entry = await this.readCredentialEntry(input.credentialId);
    if (!entry) throw new PersonalSyncError('CREDENTIAL_NOT_FOUND', `Credential '${input.credentialId}' not found in local pool`);
    const membership = await this.refreshMembership();
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const recipients = new Set<string>();
    for (const id of [...authorized, device.deviceId]) {
      const target = devices.find((item) => item['deviceId'] === id);
      if (target) recipients.add(String(target['x25519Recipient']));
    }
    const scopeFingerprint = typeof meta['scopeFingerprint'] === 'string' ? meta['scopeFingerprint'] : await this.credentialScopeFingerprint(input.credentialId);
    const priorVersion = typeof meta['grantVersion'] === 'number' ? meta['grantVersion'] : 0;
    const envelope = await sealCredentialEntry(input.credentialId, { ...entry, syncPolicy: 'synced', revision: randomHex(16) }, [...recipients], this.cipher);
    await client.putCredential(vaultId, input.credentialId, envelope, this.credentialGrantMeta(device, {
      credentialId: input.credentialId,
      authorizedDeviceIds: authorized,
      scopeFingerprint,
      revision: envelope.revision,
      priorVersion,
    }));
  }

  async rotateCredential(credentialId: string): Promise<void> {
    const { client, vaultId, device } = this.requireClient();
    const { meta } = await this.readCredentialGrantMeta(vaultId, credentialId);
    const authorized = (Array.isArray(meta['authorizedDeviceIds']) ? meta['authorizedDeviceIds'] as unknown[] : []).filter((id): id is string => typeof id === 'string');
    const entry = await this.readCredentialEntry(credentialId);
    if (!entry) throw new PersonalSyncError('CREDENTIAL_NOT_FOUND', `Credential '${credentialId}' not found in local pool`);
    const scopeFingerprint = typeof meta['scopeFingerprint'] === 'string' ? meta['scopeFingerprint'] : '';
    if (scopeFingerprint && scopeFingerprint !== await this.credentialScopeFingerprint(credentialId)) {
      throw new PersonalSyncError('SCOPE_CHANGED', `Credential '${credentialId}' scope changed; re-approval required before rotation`);
    }
    const membership = await this.refreshMembership();
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const recipients = new Set<string>();
    for (const id of [...authorized, device.deviceId]) {
      const target = devices.find((item) => item['deviceId'] === id);
      if (target) recipients.add(String(target['x25519Recipient']));
    }
    const priorVersion = typeof meta['grantVersion'] === 'number' ? meta['grantVersion'] : 0;
    const envelope = await sealCredentialEntry(credentialId, { ...entry, syncPolicy: 'synced', revision: randomHex(16) }, [...recipients], this.cipher);
    await client.putCredential(vaultId, credentialId, envelope, this.credentialGrantMeta(device, {
      credentialId,
      authorizedDeviceIds: authorized,
      scopeFingerprint: scopeFingerprint || await this.credentialScopeFingerprint(credentialId),
      revision: envelope.revision,
      priorVersion,
    }));
  }

  async listCredentialShares(): Promise<Record<string, unknown>[]> {
    if (!this.client || !this.device?.vaultId) return [];
    const { client, vaultId } = this.requireClient();
    const { credentials } = await client.listCredentials(vaultId);
    return credentials.map((record) => {
      const meta = isRecord(record['meta']) ? record['meta'] : {};
      return {
        credentialId: record['credentialId'],
        authorizedDeviceIds: Array.isArray(meta['authorizedDeviceIds']) ? meta['authorizedDeviceIds'] : [],
        scopeFingerprint: typeof meta['scopeFingerprint'] === 'string' ? meta['scopeFingerprint'] : '',
        revision: typeof meta['revision'] === 'string' ? meta['revision'] : undefined,
        updatedAt: record['updatedAt'],
      };
    });
  }

  private async credentialScopeFingerprint(credentialId: string): Promise<string> {
    const file = join(this.deps.homeDir, 'config.toml');
    const bytes = await missing(readBounded(file));
    const baseUrls: string[] = [];
    if (bytes) {
      try {
        const parsed = parseTomlText(bytes.toString('utf8')) as Record<string, unknown>;
        const providers = isRecord(parsed['providers']) ? parsed['providers'] : {};
        for (const provider of Object.values(providers)) {
          if (!isRecord(provider)) continue;
          if (provider['credential_id'] !== credentialId) continue;
          if (typeof provider['base_url'] === 'string') baseUrls.push(provider['base_url']);
        }
      } catch {
      }
    }
    baseUrls.sort();
    return sha256Hex(`credential:${credentialId}:${baseUrls.join('|')}`);
  }

  private async readCredentialEntry(credentialId: string): Promise<CredentialPoolEntry | undefined> {
    const sections: Record<string, unknown> = {};
    let found = false;
    for (const file of [join(this.deps.homeDir, 'config.toml'), join(this.deps.homeDir, 'credentials', 'credentials.toml')]) {
      const bytes = await missing(readBounded(file));
      if (!bytes) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = parseTomlText(bytes.toString('utf8')) as Record<string, unknown>;
      } catch (error) {
        throw new PersonalSyncError('CREDENTIAL_FILE_UNREADABLE', `Credential file '${file}' exists but cannot be parsed; refusing to overwrite it`, { cause: error });
      }
      const section = isRecord(parsed['credentials']) ? parsed['credentials'] : isRecord(parsed['pool']) ? parsed['pool'] : undefined;
      if (section && isRecord(section[credentialId])) {
        Object.assign(sections, section[credentialId] as Record<string, unknown>);
        found = true;
      }
    }
    if (!found) return undefined;
    const converted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(sections)) converted[snakeToCamel(key)] = value;
    return converted as CredentialPoolEntry;
  }

  private async writeCredentialEntry(credentialId: string, entry: CredentialPoolEntry): Promise<void> {
    const snake: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entry)) {
      if (value !== undefined) snake[camelToSnake(key)] = value;
    }
    const secretKeys = new Set(['api_key', 'secret']);
    const publicEntry: Record<string, unknown> = {};
    const secretEntry: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(snake)) {
      if (secretKeys.has(key)) secretEntry[key] = value;
      else publicEntry[key] = value;
    }
    const writeSection = async (file: string, sectionEntry: Record<string, unknown>): Promise<void> => {
      const bytes = await missing(readBounded(file));
      let parsed: Record<string, unknown> = {};
      if (bytes) {
        try {
          parsed = parseTomlText(bytes.toString('utf8')) as Record<string, unknown>;
        } catch (error) {
          throw new PersonalSyncError('CREDENTIAL_FILE_UNREADABLE', `Credential file '${file}' exists but cannot be parsed; refusing to overwrite it`, { cause: error });
        }
      }
      const section = isRecord(parsed['credentials']) ? { ...parsed['credentials'] as Record<string, unknown> } : {};
      section[credentialId] = sectionEntry;
      parsed['credentials'] = section;
      await mkdir(dirname(file), { recursive: true });
      await writePrivateFile(file, stringifyToml(parsed as Parameters<typeof stringifyToml>[0]));
    };
    await writeSection(join(this.deps.homeDir, 'config.toml'), publicEntry);
    await writeSection(join(this.deps.homeDir, 'credentials', 'credentials.toml'), secretEntry);
  }

  private knownCredentialRevisions = new Map<string, string>();
  private credentialRevisionsLoaded = false;

  private async loadCredentialRevisions(): Promise<void> {
    if (this.credentialRevisionsLoaded) return;
    this.credentialRevisionsLoaded = true;
    const persisted = await this.readJson<Record<string, string>>(join(this.stateDir, 'credential-revisions.json'));
    if (persisted) for (const [id, revision] of Object.entries(persisted)) this.knownCredentialRevisions.set(id, revision);
  }

  private async saveCredentialRevisions(): Promise<void> {
    await this.writeJson(join(this.stateDir, 'credential-revisions.json'), Object.fromEntries(this.knownCredentialRevisions));
  }

  private async pullCredentials(): Promise<void> {
    if (!this.client || !this.device?.vaultId) return;
    const identity = await this.readX25519Identity();
    if (!identity) return;
    await this.loadCredentialRevisions();
    const { client, vaultId } = this.requireClient();
    let credentials: Record<string, unknown>[] = [];
    try {
      credentials = (await client.listCredentials(vaultId)).credentials;
    } catch {
      return;
    }
    let dirty = false;
    for (const record of credentials) {
      const credId = str(record['credentialId']);
      const meta = isRecord(record['meta']) ? record['meta'] : {};
      const revision = typeof meta['revision'] === 'string' ? meta['revision'] : '';
      if (!credId || !revision) continue;
      if (this.knownCredentialRevisions.get(credId) === revision) continue;
      const envelope = record['envelope'];
      try {
        const opened = await openCredentialEnvelope(envelope as never, identity, this.cipher);
        if (opened.credentialId !== credId) {
          this.logWarn(`credential '${credId}' envelope id mismatch '${opened.credentialId}'; refusing to write`);
          continue;
        }
        const storedFingerprint = typeof meta['scopeFingerprint'] === 'string' ? meta['scopeFingerprint'] : '';
        const computedFingerprint = await this.credentialScopeFingerprint(credId);
        if (storedFingerprint && storedFingerprint !== computedFingerprint) {
          this.logWarn(`credential '${credId}' scope fingerprint mismatch (authorized providers differ locally); refusing to write`);
          continue;
        }
        const local = await this.readCredentialEntry(credId);
        const localPolicy = local?.syncPolicy;
        if (local !== undefined && (localPolicy === undefined || localPolicy === 'machine') && local.revision !== revision) {
          this.logWarn(`credential '${credId}' is pinned machine-local; refusing to overwrite with synced revision`);
          continue;
        }
        await this.writeCredentialEntry(credId, { ...opened.entry });
        this.knownCredentialRevisions.set(credId, revision);
        dirty = true;
      } catch (error) {
        if (error instanceof PersonalSyncError) throw error;
        this.logWarn(`credential '${credId}' decryption failed; skipping: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (dirty) await this.saveCredentialRevisions();
  }

  async setMemoryLane(input: { spaceId: string; enabled: boolean; projectId?: string }): Promise<void> {
    const state = await this.loadSpaceState(input.spaceId);
    state.includePortableMemories = input.enabled;
    if (input.projectId !== undefined) state.memoryProjectId = input.projectId;
    await this.saveSpaceState(state);
    this.scanDirty = true;
    this.kick(input.spaceId);
  }

  async status(): Promise<Record<string, unknown>> {
    const device = await this.loadDevice();
    const spaces: Record<string, unknown>[] = [];
    for (const spaceId of this.spaces.keys()) {
      spaces.push(await this.spaceStatus(spaceId));
    }
    if (device?.vaultId && this.membershipCache) {
      const spaceKeys = isRecord(this.membershipCache['spaceKeys']) ? this.membershipCache['spaceKeys'] : {};
      for (const spaceId of Object.keys(spaceKeys)) {
        if (!this.spaces.has(spaceId)) {
          spaces.push(await this.spaceStatus(spaceId));
        }
      }
    }
    const devices: Record<string, unknown>[] = [];
    if (this.membershipCache) {
      const entries = Array.isArray(this.membershipCache['activeDevices']) ? this.membershipCache['activeDevices'] as Record<string, unknown>[] : [];
      const snapshots = device?.vaultId ? await this.decryptedDeviceStatuses() : new Map<string, { at?: string; spaces: Record<string, unknown>; updatedAt?: string }>();
      for (const entry of entries) {
        const entryDeviceId = typeof entry['deviceId'] === 'string' ? entry['deviceId'] : '';
        const snapshot = entryDeviceId ? snapshots.get(entryDeviceId) : undefined;
        let lastSyncedAt: string | undefined;
        for (const space of Object.values(snapshot?.spaces ?? {})) {
          if (isRecord(space) && typeof space['lastSyncedAt'] === 'string' && (lastSyncedAt === undefined || space['lastSyncedAt'] > lastSyncedAt)) lastSyncedAt = space['lastSyncedAt'];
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
        });
      }
    }
    return {
      vaultId: device?.vaultId,
      storeUrl: device?.storeUrl,
      deviceId: device?.deviceId,
      initialized: device?.vaultId !== undefined,
      ...(device?.joinPhase === undefined ? {} : { joinPhase: device.joinPhase }),
      ...(device?.pendingSasCode === undefined ? {} : { pendingSasCode: device.pendingSasCode }),
      ...(device?.confirmedSpaces === undefined ? {} : { confirmedSpaces: device.confirmedSpaces }),
      running: this.running,
      devices,
      spaces,
      credentialShares: await this.listCredentialShares().catch(() => []),
    };
  }

  async spaceStatus(spaceId: string): Promise<Record<string, unknown>> {
    const state = await this.loadSpaceState(spaceId);
    const scan = await scanPersonalSyncHome(this.deps.homeDir, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    const baseUnits = deserializedUnits(state.base as Record<string, never>);
    const { units } = toUnitsWithExcluded(scan.files, this.deps.configRegistry, { unknownSectionScope: 'portable' });
    for (const id of units.keys()) {
      const domain = units.get(id)?.domain;
      if (domain === 'credentials' || domain === 'sessions' || domain === 'plugins') units.delete(id);
    }
    this.filterConfigUnitsForPersonalSync(units);
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const availability = this.stateAvailability(state);
    const overrides = this.stateOverrides(state);
    let pendingUpload = 0;
    for (const [id, unit] of units) {
      if (state.localOnly.includes(id)) continue;
      if (availability[id] !== undefined) continue;
      if (isRecord(overrides.pinned) && overrides.pinned[id] !== undefined) continue;
      if (isRecord(overrides.disabled) && overrides.disabled[id] !== undefined) continue;
      if (!state.includePortableMemories && id.startsWith('memories:')) continue;
      if (!sameSyncUnit(unit, baseUnits.get(id))) pendingUpload++;
    }
    for (const id of Object.keys(state.base)) {
      if (units.has(id)) continue;
      if (remoteUnits.has(id)) continue;
      if (!baseUnits.has(id)) continue;
      if (state.localOnly.includes(id) || availability[id] !== undefined) continue;
      pendingUpload++;
    }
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
    localExceptions.sort((a, b) => String(a['unitId']) < String(b['unitId']) ? -1 : 1);
    const onDemandCatalog: Record<string, unknown>[] = [];
    for (const [id, mode] of Object.entries(availability).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
      if (mode !== 'on_demand') continue;
      const unit = remoteUnits.get(id) ?? units.get(id);
      if (!unit) continue;
      onDemandCatalog.push({ unitId: id, path: unit.path, domain: unit.domain, enabled: state.optedInOnDemand.includes(id) });
    }
    return {
      spaceId,
      joined: true,
      paused: state.paused,
      savedLocally: true,
      pendingUploadCount: pendingUpload,
      uploadedSeq: state.uploadedSeq,
      appliedSeq: state.appliedSeq,
      remoteHeadSeq: state.headSeq,
      cycleError: this.cycleErrors.get(spaceId),
      ...(state.lastSyncedAt === undefined ? {} : { lastSyncedAt: state.lastSyncedAt }),
      ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
      needsNewSession: state.needsNewSession,
      localExceptionCount: localExceptions.length,
      localExceptions,
      onDemandCatalog,
      unresolvedConflicts: Object.values(state.conflicts),
      missingDependencies: scan.assets.map((asset) => `asset ${asset.path} (${asset.sizeBytes} bytes) exceeds inline sync budget`),
      externalAssets: state.externalAssets,
      localInvalid: scan.invalid,
      includePortableMemories: state.includePortableMemories,
      onDemandCatalogCount: onDemandCatalog.filter((entry) => entry['enabled'] === false).length,
    };
  }

  async syncNow(spaceId?: string): Promise<void> {
    if (this.startReady !== undefined) await this.startReady;
    const ids = spaceId !== undefined ? [spaceId] : [...this.loopSpaceIds()];
    const errors: string[] = [];
    for (const id of ids) {
      await this.runCycle(id);
      while (this.cycleChains.get(id) !== undefined) {
        await this.cycleChains.get(id);
      }
      const error = this.cycleErrors.get(id);
      if (error) errors.push(`${id}: ${error}`);
    }
    void this.processCommands();
    if (errors.length > 0) throw new PersonalSyncError('SYNC_FAILED', `sync failed: ${errors.join('; ')}`);
  }

  private *loopSpaceIds(): Generator<string> {
    const spaceKeys = isRecord(this.membershipCache?.['spaceKeys']) ? this.membershipCache?.['spaceKeys'] ?? {} : {};
    for (const spaceId of Object.keys(spaceKeys)) yield spaceId;
    for (const spaceId of this.spaces.keys()) if (!(spaceId in spaceKeys)) yield spaceId;
  }

  async start(): Promise<void> {
    if (this.running) return;
    const device = await this.loadDevice();
    if (!device?.vaultId || !device.storeUrl) return;
    const phase = device.joinPhase ?? 'joined';
    if (phase !== 'joined') {
      this.logWarn(`device join phase is ${phase}; sync loops stay off until join completes`);
      return;
    }
    this.client ??= createPersonalStoreClient({ baseUrl: device.storeUrl, deviceId: device.deviceId, privateKeyPem: device.authPrivateKeyPem });
    this.running = true;
    const anchor = await this.loadTrustAnchor();
    if (anchor) this.membershipCache = anchor;
    await this.restorePersistedSpaces(device);
    this.startReady = this.refreshMembership().then(() => undefined).catch((error) => {
      this.logWarn(`initial membership refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await this.startReady;
    this.startWatcher();
    this.reconcileTimer = setInterval(() => {
      for (const spaceId of this.loopSpaceIds()) void this.runCycle(spaceId);
      void this.pullCredentials();
      void this.processCommands();
    }, RECONCILE_MS);
    this.reconcileTimer.unref();
    for (const spaceId of this.loopSpaceIds()) {
      if (!this.loops.has(spaceId)) {
        this.loops.set(spaceId, this.runLoop(spaceId));
      }
    }
  }

  private async restorePersistedSpaces(device: DeviceState): Promise<void> {
    const confirmed = Array.isArray(device.confirmedSpaces) ? device.confirmedSpaces : undefined;
    const anchorKeys = isRecord(this.membershipCache?.['spaceKeys']) ? Object.keys(this.membershipCache['spaceKeys'] as Record<string, unknown>) : [];
    const ids = new Set<string>([...(confirmed ?? []), ...anchorKeys]);
    try {
      const { readdir } = await import('node:fs/promises');
      const entries = await readdir(join(this.stateDir, 'spaces'), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isDirectory()) ids.add(entry.name);
      }
    } catch {
    }
    for (const spaceId of ids) {
      if (confirmed !== undefined && !confirmed.includes(spaceId) && !anchorKeys.includes(spaceId)) continue;
      await this.loadSpaceState(spaceId);
    }
  }

  private async runLoop(spaceId: string): Promise<void> {
    while (this.running) {
      let aborter: AbortController | undefined;
      try {
        await this.runCycle(spaceId);
        await this.pullCredentials();
        await this.processCommands();
        if (!this.device?.vaultId || !this.client) break;
        const state = await this.loadSpaceState(spaceId);
        if (state.paused) {
          await this.waitKickOrTimeout(spaceId, RECONCILE_MS);
          continue;
        }
        aborter = new AbortController();
        this.pollAborters.set(spaceId, aborter);
        try {
          await this.client.getCommits(this.device.vaultId, spaceId, state.headSeq, POLL_WAIT_MS, aborter.signal);
        } finally {
          if (this.pollAborters.get(spaceId) === aborter) this.pollAborters.delete(spaceId);
        }
      } catch (error) {
        if (!this.running) break;
        if (aborter?.signal.aborted === true || (error instanceof Error && error.name === 'AbortError')) continue;
        this.logWarn(`space ${spaceId} loop error: ${error instanceof Error ? error.message : String(error)}`);
        await this.waitKickOrTimeout(spaceId, 5_000);
      }
    }
  }

  private waitKickOrTimeout(spaceId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.kicks.delete(spaceId);
        resolve();
      }, ms);
      timer.unref();
      this.kicks.set(spaceId, () => {
        clearTimeout(timer);
        this.kicks.delete(spaceId);
        resolve();
      });
    });
  }

  private startWatcher(): void {
    const watchService = this.deps.watchService;
    if (!watchService) return;
    const home = this.deps.homeDir;
    const watchTargets = ['agents', 'personas', 'prompts', 'recipes', 'skills', 'personal-sync/supplements'];
    let debounce: NodeJS.Timeout | undefined;
    const onChange = () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        this.scanDirty = true;
        for (const spaceId of this.loopSpaceIds()) this.kick(spaceId);
      }, WATCH_DEBOUNCE_MS);
      debounce.unref();
    };
    try {
      for (const rel of watchTargets) {
        const handle = watchService.watch(join(home, rel), { recursive: true });
        handle.onDidChange(() => onChange());
        this.watchers.push(handle);
      }
      const configHandle = watchService.watch(home, {
        recursive: false,
        ignored: (path) => !/(?:^|[\\/])(?:config\.toml|config\.(?:win32|darwin|linux)\.toml|mcp\.json|AGENTS\.md|SYSTEM\.md|extensions\.toml)$/.test(path),
      });
      configHandle.onDidChange(() => onChange());
      this.watchers.push(configHandle);
    } catch (error) {
      this.logWarn(`fs watch setup failed: ${error instanceof Error ? error.message : String(error)}; falling back to periodic reconcile`);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
    for (const watcher of this.watchers) {
      try {
        await watcher.dispose();
      } catch {
      }
    }
    this.watchers = [];
    for (const spaceId of this.kicks.keys()) this.kick(spaceId);
    await Promise.allSettled(this.loops.values());
    this.loops.clear();
  }
}
