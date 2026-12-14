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
import { snakeToCamel } from '@kiki/agent-core-v2/app/config/toml';
import { writePrivateFile, readPrivateFile } from '../auth/privateFiles';
import { checkedPath, missing, writeFileAtomic, readBounded } from '../portableSpace/spaceFiles';
import { configProjection, toUnitsWithExcluded, filesFromUnits, type SpaceUnit, type Units } from '../portableSpace/treeProjection';
import { sameUnit, unitHash } from '../portableSpace/mergeEngine';
import { scanPersonalSyncHome } from './homeScan';
import { decideUnit, deserializedUnits, mergeUnitText, sameSyncUnit, serializedUnits, unitSummary } from './merge';
import { canonicalMembershipPayload, deviceIdFromPublicKey, generateEd25519Keypair, generateSpaceKey, openSpacePayload, randomHex, sealSpacePayload, sha256Hex, signPayload, verifyPayload, type AesGcmBox } from './vaultCrypto';
import { createPersonalStoreClient, StoreRequestError, type PersonalStoreClient } from './storeClient';

export interface PersonalSyncEngineDeps {
  readonly homeDir: string;
  readonly memory: Pick<IMemoryStore, 'list' | 'put' | 'delete' | 'get'>;
  readonly memoryScopes?: Pick<IMemoryScopes, 'listWorkspaceIds' | 'listProjectBindings'>;
  readonly cipher?: AgeX25519Cipher;
  readonly reloadLive?: () => Promise<void>;
  readonly watchService?: Pick<IHostFsWatchService, 'watch'>;
  readonly subscriptionLedgerPath?: string;
  readonly log?: { warn(message: string): void; error?(message: string): void; info?(message: string): void };
  readonly platform?: string;
  readonly assetBudgetBytes?: number;
}

interface DeviceState {
  deviceId: string;
  authPubKeyPem: string;
  authPrivateKeyPem: string;
  x25519Recipient: string;
  label?: string;
  vaultId?: string;
  storeUrl?: string;
  leftSpaces?: string[];
}

interface SpaceState {
  spaceId: string;
  paused: boolean;
  headSeq: number;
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
  optedInOnDemand: string[];
  onDemandRemoved: string[];
  uploadedSeq: number;
  epochs: Record<string, string>;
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
    base: {},
    remote: {},
    baseSeqByRemote: 0,
    localOnly: [],
    conflicts: {},
    externalAssets: [],
    needsNewSession: false,
    includePortableMemories: false,
    optedInOnDemand: [],
    onDemandRemoved: [],
    uploadedSeq: 0,
    epochs: {},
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
      this.spaces.set(spaceId, state);
    }
    return state;
  }

  private async saveSpaceState(state: SpaceState): Promise<void> {
    await this.writeJson(join(this.stateDir, 'spaces', state.spaceId, 'state.json'), state);
  }

  private async loadOverrides(): Promise<Record<string, unknown>> {
    return (await this.readJson<Record<string, unknown>>(join(this.stateDir, 'local-overrides.json'))) ?? { pinned: {}, disabled: {}, modelOverrides: {} };
  }

  private async saveOverrides(overrides: Record<string, unknown>): Promise<void> {
    await this.writeJson(join(this.stateDir, 'local-overrides.json'), overrides);
  }

  private async loadAvailability(): Promise<Record<string, string>> {
    return (await this.readJson<Record<string, string>>(join(this.stateDir, 'availability.json'))) ?? {};
  }

  private async saveAvailability(map: Record<string, string>): Promise<void> {
    await this.writeJson(join(this.stateDir, 'availability.json'), map);
  }

  private requireClient(): { client: PersonalStoreClient; device: DeviceState; vaultId: string } {
    if (!this.client || !this.device?.vaultId) throw new Error('Personal sync is not initialized on this device');
    return { client: this.client, device: this.device, vaultId: this.device.vaultId };
  }

  private async refreshMembership(): Promise<Record<string, unknown>> {
    const { client, vaultId } = this.requireClient();
    const { membership } = await client.getVault(vaultId);
    if (!isRecord(membership)) throw new Error('Store returned invalid membership');
    this.verifyMembershipSignature(membership);
    const previousEpoch = typeof this.membershipCache?.['keyEpoch'] === 'number' ? this.membershipCache['keyEpoch'] : 0;
    this.membershipCache = membership;
    const epoch = typeof membership['keyEpoch'] === 'number' ? membership['keyEpoch'] : 1;
    if (epoch !== previousEpoch) await this.unwrapSpaceKeys(membership);
    else if (this.spaceKeys.size === 0) await this.unwrapSpaceKeys(membership);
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
    if (await this.initialized()) throw new Error('Personal sync already initialized; leave before re-initializing');
    const keypair = generateEd25519Keypair();
    const deviceId = deviceIdFromPublicKey(keypair.publicKeyPem);
    const x25519 = await this.ensureX25519();
    const vaultId = input.vaultId ?? randomHex(16);
    this.device = {
      deviceId,
      authPubKeyPem: keypair.publicKeyPem,
      authPrivateKeyPem: keypair.privateKeyPem,
      x25519Recipient: x25519.recipient,
      ...(input.deviceLabel === undefined ? {} : { label: input.deviceLabel }),
      vaultId,
      storeUrl: input.storeUrl,
    };
    this.client = createPersonalStoreClient({ baseUrl: input.storeUrl, deviceId, privateKeyPem: keypair.privateKeyPem });
    const spaceKeys: Record<string, unknown> = {};
    for (const spaceId of input.spaceIds) {
      const key = generateSpaceKey();
      const wrapped = await this.cipher.encryptMultiRecipient(key, [x25519.recipient]);
      spaceKeys[spaceId] = { epoch: 1, wrappedKeys: [{ epoch: 1, ciphertextBase64: wrapped.toString('base64') }] };
      this.spaceKeys.set(spaceId, new Map([[1, key]]));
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
    const membership = await this.signMembership(draft);
    await this.client.createVault(vaultId, membership);
    this.membershipCache = membership;
    await mkdir(join(this.stateDir, 'spaces'), { recursive: true });
    await this.saveDevice();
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

  async listJoinRequests(): Promise<Record<string, unknown>[]> {
    const { client, vaultId } = this.requireClient();
    return (await client.listJoinRequests(vaultId)).requests;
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

  async submitJoin(joinUri: string, deviceLabel?: string): Promise<{ deviceId: string; vaultId: string }> {
    if (await this.initialized()) throw new Error('Personal sync already initialized; leave before joining another vault');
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
    this.device = {
      deviceId,
      authPubKeyPem: keypair.publicKeyPem,
      authPrivateKeyPem: keypair.privateKeyPem,
      x25519Recipient: x25519.recipient,
      ...(deviceLabel === undefined ? {} : { label: deviceLabel }),
      vaultId: parsed.vaultId,
      storeUrl: parsed.storeUrl,
    };
    this.client = client;
    await mkdir(join(this.stateDir, 'spaces'), { recursive: true });
    await this.saveDevice();
    return { deviceId, vaultId: parsed.vaultId };
  }

  async joinApproved(): Promise<boolean> {
    if (!this.client || !this.device?.vaultId) return false;
    try {
      await this.refreshMembership();
      return true;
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
    const membership = await this.refreshMembership();
    const spaceKeys = isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {};
    const spaceIds = Object.keys(spaceKeys);
    for (const spaceId of spaceIds) {
      const state = await this.loadSpaceState(spaceId);
      await this.firstJoinScan(state);
      await this.saveSpaceState(state);
    }
    await this.start();
    for (const spaceId of spaceIds) this.kick(spaceId);
    return { spaceIds };
  }

  async approveJoin(deviceId?: string): Promise<{ approved: string[] }> {
    const requests = await this.listJoinRequests();
    const approved: string[] = [];
    for (const request of requests) {
      const device = isRecord(request['device']) ? request['device'] : undefined;
      if (!device) continue;
      const id = str(device['deviceId']);
      if (deviceId !== undefined && id !== deviceId) continue;
      await this.addDeviceToMembership(device);
      approved.push(id);
    }
    return { approved };
  }

  private async addDeviceToMembership(deviceEntry: Record<string, unknown>): Promise<void> {
    const { client, vaultId } = this.requireClient();
    const membership = await this.refreshMembership();
    const devices = (Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : []).filter((entry) => entry['deviceId'] !== deviceEntry['deviceId']);
    devices.push(deviceEntry);
    const recipients = devices.map((entry) => str(entry['x25519Recipient'])).filter((r) => r.startsWith('age1'));
    const spaceKeys = isRecord(membership['spaceKeys']) ? { ...membership['spaceKeys'] } : {};
    for (const [spaceId, entry] of Object.entries(spaceKeys)) {
      if (!isRecord(entry)) continue;
      const epoch = typeof entry['epoch'] === 'number' ? entry['epoch'] : 1;
      const key = this.spaceKeys.get(spaceId)?.get(epoch);
      if (!key) throw new Error(`Cannot approve join: local space key for ${spaceId} epoch ${epoch} unavailable`);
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
    } catch (error) {
      if (error instanceof StoreRequestError && error.status === 409) {
        throw new Error('Concurrent membership update in progress; retry approval', { cause: error });
      }
      throw error;
    }
  }

  async removeDevice(deviceId: string): Promise<void> {
    const { client, vaultId, device } = this.requireClient();
    if (deviceId === device.deviceId) throw new Error('Use leave to remove this device itself');
    const membership = await this.refreshMembership();
    const devices = (Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : []).filter((entry) => entry['deviceId'] !== deviceId);
    const revoked = Array.isArray(membership['revokedDeviceIds']) ? [...membership['revokedDeviceIds'] as unknown[]] : [];
    if (!revoked.includes(deviceId)) revoked.push(deviceId);
    const recipients = devices.map((entry) => str(entry['x25519Recipient'])).filter((r) => r.startsWith('age1'));
    const spaceKeys: Record<string, unknown> = {};
    for (const spaceId of Object.keys(isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {})) {
      const newKey = generateSpaceKey();
      const priorEpochs = this.spaceKeys.get(spaceId) ?? new Map<number, Buffer>();
      const nextEpoch = Math.max(0, ...priorEpochs.keys()) + 1;
      priorEpochs.set(nextEpoch, newKey);
      this.spaceKeys.set(spaceId, priorEpochs);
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

  async setAvailability(input: { spaceId: string; unitId: string; mode: 'default_on' | 'on_demand' | 'device_only' }): Promise<void> {
    const active = this.cycleChains.get(input.spaceId);
    if (active) await active.catch(() => undefined);
    const map = await this.loadAvailability();
    const state = await this.loadSpaceState(input.spaceId);
    if (input.mode === 'on_demand') {
      map[input.unitId] = 'on_demand';
      await this.saveAvailability(map);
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
      await this.saveAvailability(map);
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
      await this.saveAvailability(map);
      this.scanDirty = true;
    }
    this.kick(input.spaceId);
  }

  async setLocalException(input: { spaceId: string; unitId: string; action: 'pin' | 'unpin' | 'disable' | 'enable' | 'model_override' | 'restore_follow'; value?: Record<string, unknown> }): Promise<void> {
    const overrides = await this.loadOverrides();
    const pinned = isRecord(overrides['pinned']) ? overrides['pinned'] : {};
    const disabled = isRecord(overrides['disabled']) ? overrides['disabled'] : {};
    const modelOverrides = isRecord(overrides['modelOverrides']) ? overrides['modelOverrides'] : {};
    if (input.action === 'pin') pinned[input.unitId] = { at: new Date().toISOString() };
    if (input.action === 'unpin') delete pinned[input.unitId];
    if (input.action === 'disable') disabled[input.unitId] = { at: new Date().toISOString() };
    if (input.action === 'enable') delete disabled[input.unitId];
    if (input.action === 'model_override') modelOverrides[input.unitId] = input.value ?? {};
    if (input.action === 'restore_follow') delete modelOverrides[input.unitId];
    overrides['pinned'] = pinned;
    overrides['disabled'] = disabled;
    overrides['modelOverrides'] = modelOverrides;
    await this.saveOverrides(overrides);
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

  private async scanLocalUnits(state: SpaceState): Promise<{ units: Units; invalid: { path: string; reason: string }[]; assets: { path: string; sha256: string; sizeBytes: number }[] }> {
    const scan = await scanPersonalSyncHome(this.deps.homeDir, { assetBudgetBytes: this.deps.assetBudgetBytes, platform: this.deps.platform });
    const { units } = toUnitsWithExcluded(scan.files, undefined, { unknownSectionScope: 'portable' });
    for (const id of units.keys()) {
      const domain = units.get(id)?.domain;
      if (domain === 'credentials' || domain === 'sessions' || domain === 'plugins') units.delete(id);
    }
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
      for (const commit of commits) {
        const seq = typeof commit['seq'] === 'number' ? commit['seq'] : 0;
        const epoch = typeof commit['epoch'] === 'number' ? commit['epoch'] : 1;
        const box = commit['ciphertext'] as AesGcmBox | undefined;
        if (!box || typeof box['ciphertextBase64'] !== 'string') continue;
        let payload: CommitPayload;
        try {
          const plaintext = openSpacePayload(this.spaceKey(spaceId, epoch), box);
          payload = JSON.parse(plaintext.toString('utf8')) as CommitPayload;
        } catch {
          this.logWarn(`space ${spaceId}: cannot decrypt commit ${seq} (epoch ${epoch})`);
          state.headSeq = Math.max(state.headSeq, seq);
          continue;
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
        state.headSeq = Math.max(state.headSeq, seq);
        changed = true;
      }
      state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
    }
  }

  private async applyUnitsToDisk(spaceId: string, apply: Units, deleteIds: string[], frozenPaths: ReadonlySet<string> = new Set()): Promise<{ failedMemoryIds: string[] }> {
    const home = this.deps.homeDir;
    const memoryLaneEnabled = this.spaces.get(spaceId)?.includePortableMemories === true;
    let configTouched = false;
    const memoryOps: { scopePath: string; unit: SpaceUnit | undefined; id: string }[] = [];
    const fileUnits: Units = new Map();
    for (const [id, unit] of apply) {
      if (unit.domain === 'memories') {
        if (memoryLaneEnabled) memoryOps.push({ scopePath: unit.path.replace(/^memories\//, '').replace(/\/[^/]+$/, ''), unit, id });
        continue;
      }
      if (isExternalAssetDescriptor(unit)) continue;
      fileUnits.set(id, unit);
      if (unit.domain === 'config') configTouched = true;
    }
    for (const [id, unit] of fileUnits) {
      if (await this.unitPlatformInvisible(unit)) fileUnits.delete(id);
    }
    const files = filesFromUnits(fileUnits);
    const baseUnits = new Map<string, SpaceUnit>();
    for (const id of deleteIds) {
      const state = this.spaces.get(spaceId);
      const prior = deserializedUnits((state?.base ?? {}) as Record<string, never>).get(id)
        ?? deserializedUnits((state?.remote ?? {}) as Record<string, never>).get(id);
      if (prior) baseUnits.set(id, prior);
    }
    for (const id of deleteIds) {
      const unit = baseUnits.get(id);
      if (!unit) continue;
      if (unit.domain === 'memories') {
        if (memoryLaneEnabled) memoryOps.push({ scopePath: unit.path.replace(/^memories\//, '').replace(/\/[^/]+$/, ''), unit: undefined, id });
        continue;
      }
      if (unit.domain === 'config') {
        configTouched = true;
        continue;
      }
      if (isExternalAssetDescriptor(unit)) continue;
      const rel = unit.path;
      if (rel.includes('..')) continue;
      try {
        const target = await checkedPath(home, rel);
        await rm(target, { force: true });
      } catch {
      }
    }
    const configUnits = new Map([...fileUnits].filter(([, unit]) => unit.domain === 'config'));
    const nonConfigFiles = new Map([...files].filter(([path]) => path !== 'config.toml' && !/^config\.(win32|darwin|linux)\.toml$/.test(path) && path !== 'mcp.json'));
    for (const [rel, bytes] of nonConfigFiles) {
      if (rel.includes('..') || rel.includes('\0')) continue;
      const target = await checkedPath(home, rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFileAtomic(target, bytes);
    }
    if (configUnits.size > 0 || [...deleteIds].some((id) => id.startsWith('config:'))) {
      configTouched = true;
    }
    if (configTouched) {
      await this.applyConfigUnits(spaceId, frozenPaths);
    }
    const failedMemoryIds: string[] = [];
    for (const op of memoryOps) {
      if (!(await this.applyMemoryOp(op))) failedMemoryIds.push(op.id);
    }
    if (configTouched && this.deps.reloadLive) {
      await this.deps.reloadLive();
    }
    const state = this.spaces.get(spaceId);
    if (state && (configTouched || [...apply.values()].some((unit) => unit.domain === 'agents' || unit.domain === 'recipes'))) {
      state.needsNewSession = true;
    }
    return { failedMemoryIds };
  }

  private async applyConfigUnits(spaceId: string, frozenPaths: ReadonlySet<string> = new Set()): Promise<void> {
    const state = this.spaces.get(spaceId);
    if (!state) return;
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const configUnits: Units = new Map();
    const availability = await this.loadAvailability();
    const overrides = await this.loadOverrides();
    const disabled = isRecord(overrides['disabled']) ? overrides['disabled'] : {};
    for (const [id, unit] of remoteUnits) {
      if (unit.domain !== 'config') continue;
      if (disabled[id] !== undefined) continue;
      const mode = availability[id];
      if (mode === 'on_demand' && !state.optedInOnDemand.includes(id)) continue;
      configUnits.set(id, unit);
    }
    const shared = filesFromUnits(configUnits);
    const home = this.deps.homeDir;
    for (const filename of ['config.toml', 'config.win32.toml', 'config.darwin.toml', 'config.linux.toml']) {
      if (frozenPaths.has(filename)) continue;
      const incoming = shared.get(filename);
      const currentBytes = await missing(readBounded(join(home, filename)));
      const currentRaw: Record<string, unknown> = currentBytes ? (() => { try { return parseTomlText(currentBytes.toString('utf8')) as Record<string, unknown>; } catch { return {}; } })() : {};
      if (incoming === undefined) {
        if (filename === 'config.toml') {
          const { extractMachineLocalConfigLayer } = await import('@kiki/agent-core-v2/app/config/configLayers');
          const machine = extractMachineLocalConfigLayer(currentRaw);
          if (Object.keys(machine).length > 0) {
            await writeFileAtomic(join(home, filename), Buffer.from(stringifyToml(machine as Parameters<typeof stringifyToml>[0])));
          }
        }
        continue;
      }
      const sharedRaw = parseTomlText(incoming.toString('utf8')) as Record<string, unknown>;
      const { extractMachineLocalConfigLayer } = await import('@kiki/agent-core-v2/app/config/configLayers');
      const machine = extractMachineLocalConfigLayer(currentRaw);
      const localProjection = configProjection(currentRaw, undefined, { unknownSectionScope: 'portable' }).config;
      const baseUnitsForConfig = deserializedUnits(state.base as Record<string, never>);
      const keyPrefix = filename === 'config.toml' ? '' : `${filename}/`;
      for (const [domain, sectionData] of Object.entries(localProjection)) {
        if (!isRecord(sectionData)) continue;
        for (const [section, localContent] of Object.entries(sectionData)) {
          const unitId = `config:${keyPrefix}${snakeToCamel(domain)}/${section}`;
          const baseUnit = baseUnitsForConfig.get(unitId);
          const remoteContent = isRecord(sharedRaw[domain]) ? (sharedRaw[domain] as Record<string, unknown>)[section] : undefined;
          const baseContent = baseUnit && !Buffer.isBuffer(baseUnit.value) ? baseUnit.value : undefined;
          const localDiffersBase = JSON.stringify(localContent) !== JSON.stringify(baseContent ?? undefined);
          const localDiffersRemote = JSON.stringify(localContent) !== JSON.stringify(remoteContent ?? undefined);
          if (localContent !== undefined && localDiffersBase && localDiffersRemote) {
            if (!isRecord(sharedRaw[domain])) sharedRaw[domain] = {};
            (sharedRaw[domain] as Record<string, unknown>)[section] = localContent;
          }
        }
      }
      const merged = deepMergeRecords(machine, sharedRaw);
      await mkdir(home, { recursive: true });
      await writeFileAtomic(join(home, filename), Buffer.from(stringifyToml(merged as Parameters<typeof stringifyToml>[0])));
    }
    const mcpIncoming = shared.get('mcp.json');
    if (mcpIncoming !== undefined) {
      await writeFileAtomic(join(home, 'mcp.json'), mcpIncoming);
    }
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
        } catch (error) {
          this.logWarn(`space ${spaceId} cycle failed: ${error instanceof Error ? error.message : String(error)}`);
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
    const availability = await this.loadAvailability();
    const overrides = await this.loadOverrides();
    const pinned = isRecord(overrides['pinned']) ? overrides['pinned'] : {};
    const disabled = isRecord(overrides['disabled']) ? overrides['disabled'] : {};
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
    const conflicts = { ...state.conflicts };
    const frozenPaths = new Set(scan.invalid.map((entry) => entry.path));
    const localOnly = new Set(state.localOnly);
    let pendingUpload = 0;

    for (const id of [...allIds].toSorted()) {
      const local = localUnits.get(id);
      const base = baseUnits.get(id);
      const remote = remoteUnits.get(id);
      if (pinned[id] !== undefined || disabled[id] !== undefined) continue;
      if (availability[id] === 'device_only') continue;
      if (!state.includePortableMemories && id.startsWith('memories:')) {
        if (remote !== undefined && !conflicts[id]) baseUnits.set(id, remote);
        continue;
      }
      if (availability[id] === 'on_demand' && !state.optedInOnDemand.includes(id)) {
        if (local === undefined) baseUnits.delete(id);
        continue;
      }
      if (this.unitFrozenByInvalid(id, local ?? remote ?? base, frozenPaths)) continue;
      if (localOnly.has(id) && remote === undefined) continue;
      if (localOnly.has(id) && remote !== undefined) localOnly.delete(id);
      const tombstoned = state.onDemandRemoved.includes(id);
      const decisionInput = tombstoned && local === undefined ? base : local;
      const decision = decideUnit(id, decisionInput, base, remote);
      if (decision.kind === 'unchanged') {
        if (conflicts[id] === undefined) continue;
      }
      if (decision.kind === 'upload') {
        if (decision.unit === undefined && await this.unitPlatformInvisible(remote ?? base)) continue;
        const subscriptionHash = this.subscriptionHashes[id];
        if (subscriptionHash !== undefined && local !== undefined && unitHash(local, HASH_KEY) === subscriptionHash && base === undefined) {
          continue;
        }
        const serialized = serializedUnits(new Map(decision.unit ? [[id, decision.unit]] : []));
        ops.push({ id, op: decision.unit === undefined ? 'delete' : 'put', ...(decision.unit ? { unit: serialized[id] } : {}) });
        mergedUploads.set(id, decision.unit as SpaceUnit);
        pendingUpload++;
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
        const serialized = serializedUnits(new Map([[id, decision.unit]]));
        ops.push({ id, op: 'put', unit: serialized[id] });
        mergedUploads.set(id, decision.unit);
        pendingUpload++;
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
            pendingUpload++;
            delete conflicts[id];
            continue;
          }
        }
        if (conflicts[id] === undefined) {
          const quarantines: string[] = [];
          const surviving = local ?? undefined;
          const remoteCopy = decision.conflictKind !== 'delete_modify' ? decision.remote : undefined;
          for (const [copy, tag] of [[surviving, 'local'] as const, [remoteCopy, 'remote'] as const]) {
            if (copy && Buffer.isBuffer(copy.value) && copy.domain !== 'memories' && !copy.path.includes('..')) {
              const quarantineRel = `${copy.path}.sync-conflict-${tag}-${Date.now()}`;
              try {
                const target = await checkedPath(this.deps.homeDir, quarantineRel);
                await mkdir(dirname(target), { recursive: true });
                await writeFileAtomic(target, copy.value);
                quarantines.push(quarantineRel);
              } catch {
              }
            }
          }
          if (decision.conflictKind === 'delete_modify' && local !== undefined && remote === undefined) {
            if (Buffer.isBuffer(local.value) && !local.path.includes('..') && local.domain !== 'memories' && local.domain !== 'config') {
              try {
                await rm(await checkedPath(this.deps.homeDir, local.path), { force: true });
              } catch {
              }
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

    const hadWrites = filteredApply.size > 0 || applyDeletes.length > 0;
    const failedMemoryIds = new Set<string>();
    if (hadWrites) {
      const outcome = await this.applyUnitsToDisk(spaceId, filteredApply, filteredDeletes.filter((unitId) => baseUnits.has(unitId) || remoteUnits.has(unitId)), frozenPaths);
      for (const failedId of outcome.failedMemoryIds) failedMemoryIds.add(failedId);
      this.scanDirty = true;
    }

    if (ops.length > 0) {
      const { client, vaultId } = this.requireClient();
      const epoch = Math.max(...(this.spaceKeys.get(spaceId)?.keys() ?? [1]));
      const payload: CommitPayload = { format: 'kiki.personal-sync-commit.v1', spaceId, baseSeq: state.headSeq, ops };
      const box = sealSpacePayload(this.spaceKey(spaceId), Buffer.from(JSON.stringify(payload), 'utf8'));
      try {
        const result = await client.postCommit(vaultId, spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box });
        state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
        state.headSeq = Math.max(state.headSeq, result.seq);
        for (const [id, unit] of mergedUploads) {
          if (unit !== undefined) baseUnits.set(id, unit);
          if (unit === undefined) remoteUnits.delete(id);
          else remoteUnits.set(id, unit);
        }
        state.remote = serializedUnits(remoteUnits) as Record<string, unknown>;
      } catch (error) {
        if (error instanceof StoreRequestError && error.status === 409) {
          await this.saveSpaceState(state);
          this.reruns.set(spaceId, true);
          return;
        }
        throw error;
      }
    }

    for (const id of allIds) {
      if (ops.some((op) => op.id === id)) continue;
      if (conflicts[id] !== undefined) continue;
      if (pinned[id] !== undefined || disabled[id] !== undefined) continue;
      const scanned = localUnits.get(id);
      const substituted = scanned === undefined && state.onDemandRemoved.includes(id) ? baseUnits.get(id) : scanned;
      const decision = decideUnit(id, substituted, baseUnits.get(id), remoteUnits.get(id));
      if (decision.kind === 'apply') {
        const remote = remoteUnits.get(id);
        if (remote !== undefined && !failedMemoryIds.has(id)) baseUnits.set(id, remote);
      }
    }
    state.base = serializedUnits(baseUnits) as Record<string, unknown>;
    state.localOnly = [...localOnly];
    state.conflicts = conflicts;
    state.lastSyncedAt = new Date().toISOString();
    state.lastError = undefined;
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
    if (input.resolution === 'take_remote') {
      if (remote) {
        await this.applyUnitsToDisk(input.spaceId, new Map([[input.unitId, remote]]), []);
        baseUnits.set(input.unitId, remote);
      } else {
        await this.applyUnitsToDisk(input.spaceId, new Map(), [input.unitId]);
        baseUnits.delete(input.unitId);
      }
    } else if (input.resolution === 'restore_version') {
      const base = baseUnits.get(input.unitId);
      if (base) {
        await this.applyUnitsToDisk(input.spaceId, new Map([[input.unitId, base]]), []);
      }
    } else {
      if (local) {
        const { client, vaultId } = this.requireClient();
        const serialized = serializedUnits(new Map([[input.unitId, local]]));
        const epoch = Math.max(...(this.spaceKeys.get(input.spaceId)?.keys() ?? [1]));
        const payload: CommitPayload = { format: 'kiki.personal-sync-commit.v1', spaceId: input.spaceId, baseSeq: state.headSeq, ops: [{ id: input.unitId, op: 'put', unit: serialized[input.unitId] }] };
        const box = sealSpacePayload(this.spaceKey(input.spaceId), Buffer.from(JSON.stringify(payload), 'utf8'));
        const result = await client.postCommit(vaultId, input.spaceId, { expectedHeadSeq: state.headSeq, epoch, ciphertext: box });
        state.uploadedSeq = Math.max(state.uploadedSeq, result.seq);
        state.headSeq = Math.max(state.headSeq, result.seq);
        baseUnits.set(input.unitId, local);
        remoteUnits.set(input.unitId, local);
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
    await client.postCommand(vaultId, commandId, input.ops, expiresAt);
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
      const overrides = await this.loadOverrides();
      const disabled = isRecord(overrides['disabled']) ? overrides['disabled'] : {};
      for (const op of Array.isArray(command['ops']) ? command['ops'] as Record<string, unknown>[] : []) {
        const unitId = str(op['unitId']);
        if (!unitId) continue;
        if (op['action'] === 'disable') disabled[unitId] = { at: new Date().toISOString(), by: `command:${id}` };
        if (op['action'] === 'enable') delete disabled[unitId];
      }
      overrides['disabled'] = disabled;
      await this.saveOverrides(overrides);
      await client.ackCommand(vaultId, id, 'ack').catch(() => undefined);
    }
  }

  async grantCredential(input: { credentialId: string; authorizedDeviceIds: string[]; scopeFingerprint?: string }): Promise<void> {
    const { client, vaultId, device } = this.requireClient();
    const membership = await this.refreshMembership();
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const entry = await this.readCredentialEntry(input.credentialId);
    if (!entry) throw new Error(`Credential '${input.credentialId}' not found in local pool`);
    const scopeFingerprint = input.scopeFingerprint ?? this.credentialScopeFingerprint(input.credentialId);
    const recipients = new Set<string>();
    for (const id of [...input.authorizedDeviceIds, device.deviceId]) {
      const target = devices.find((item) => item['deviceId'] === id);
      if (!target) throw new Error(`Device ${id} is not an active vault member`);
      recipients.add(String(target['x25519Recipient']));
    }
    const envelope = await sealCredentialEntry(input.credentialId, entry, [...recipients], this.cipher);
    await client.putCredential(vaultId, input.credentialId, envelope, {
      authorizedDeviceIds: input.authorizedDeviceIds,
      scopeFingerprint,
      revision: envelope.revision,
    });
  }

  async revokeCredential(input: { credentialId: string; deviceId: string }): Promise<void> {
    const { client, vaultId, device } = this.requireClient();
    const record = await client.getCredential(vaultId, input.credentialId).catch(() => undefined);
    const meta = record && isRecord(record.credential['meta']) ? record.credential['meta'] as Record<string, unknown> : {};
    const authorized = (Array.isArray(meta['authorizedDeviceIds']) ? meta['authorizedDeviceIds'] as unknown[] : []).filter((id) => id !== input.deviceId && typeof id === 'string') as string[];
    const entry = await this.readCredentialEntry(input.credentialId);
    if (!entry) throw new Error(`Credential '${input.credentialId}' not found in local pool`);
    const membership = await this.refreshMembership();
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const recipients = new Set<string>();
    for (const id of [...authorized, device.deviceId]) {
      const target = devices.find((item) => item['deviceId'] === id);
      if (target) recipients.add(String(target['x25519Recipient']));
    }
    const envelope = await sealCredentialEntry(input.credentialId, entry, [...recipients], this.cipher);
    await client.putCredential(vaultId, input.credentialId, envelope, {
      ...meta,
      authorizedDeviceIds: authorized,
      revision: envelope.revision,
    });
  }

  async rotateCredential(credentialId: string): Promise<void> {
    const { client, vaultId, device } = this.requireClient();
    const record = await client.getCredential(vaultId, credentialId);
    const meta = isRecord(record.credential['meta']) ? record.credential['meta'] as Record<string, unknown> : {};
    const authorized = (Array.isArray(meta['authorizedDeviceIds']) ? meta['authorizedDeviceIds'] as unknown[] : []).filter((id): id is string => typeof id === 'string');
    const entry = await this.readCredentialEntry(credentialId);
    if (!entry) throw new Error(`Credential '${credentialId}' not found in local pool`);
    const scopeFingerprint = typeof meta['scopeFingerprint'] === 'string' ? meta['scopeFingerprint'] : '';
    if (scopeFingerprint && scopeFingerprint !== this.credentialScopeFingerprint(credentialId)) {
      throw new Error(`Credential '${credentialId}' scope changed; re-approval required before rotation`);
    }
    const membership = await this.refreshMembership();
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const recipients = new Set<string>();
    for (const id of [...authorized, device.deviceId]) {
      const target = devices.find((item) => item['deviceId'] === id);
      if (target) recipients.add(String(target['x25519Recipient']));
    }
    const envelope = await sealCredentialEntry(credentialId, entry, [...recipients], this.cipher);
    await client.putCredential(vaultId, credentialId, envelope, { ...meta, revision: envelope.revision });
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

  private credentialScopeFingerprint(credentialId: string): string {
    return sha256Hex(`credential:${credentialId}`);
  }

  private async readCredentialEntry(credentialId: string): Promise<{ kind?: 'api_key' | 'bearer_token' | 'oauth' | 'env_ref' | 'keyring_ref'; apiKey?: string; secret?: string; label?: string; updatedAt?: string; revision?: string } | undefined> {
    for (const file of [join(this.deps.homeDir, 'credentials', 'credentials.toml'), join(this.deps.homeDir, 'config.toml')]) {
      const bytes = await missing(readBounded(file));
      if (!bytes) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = parseTomlText(bytes.toString('utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      const pool = isRecord(parsed['pool']) ? parsed['pool'] : isRecord(parsed['credentials']) ? parsed['credentials'] : undefined;
      if (pool && isRecord(pool[credentialId])) {
        const raw = pool[credentialId] as Record<string, unknown>;
        const converted: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(raw)) converted[snakeToCamel(key)] = value;
        return converted as { apiKey?: string; secret?: string };
      }
    }
    return undefined;
  }

  private async writeCredentialEntry(credentialId: string, entry: Record<string, unknown>): Promise<void> {
    const file = join(this.deps.homeDir, 'credentials', 'credentials.toml');
    const bytes = await missing(readBounded(file));
    let parsed: Record<string, unknown> = {};
    if (bytes) {
      try {
        parsed = parseTomlText(bytes.toString('utf8')) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    const pool = isRecord(parsed['pool']) ? { ...parsed['pool'] as Record<string, unknown> } : {};
    pool[credentialId] = entry;
    parsed['pool'] = pool;
    await mkdir(dirname(file), { recursive: true });
    await writePrivateFile(file, stringifyToml(parsed as Parameters<typeof stringifyToml>[0]));
  }

  private knownCredentialRevisions = new Map<string, string>();

  private async pullCredentials(): Promise<void> {
    if (!this.client || !this.device?.vaultId) return;
    const identity = await this.readX25519Identity();
    if (!identity) return;
    const { client, vaultId } = this.requireClient();
    let credentials: Record<string, unknown>[] = [];
    try {
      credentials = (await client.listCredentials(vaultId)).credentials;
    } catch {
      return;
    }
    for (const record of credentials) {
      const credId = str(record['credentialId']);
      const meta = isRecord(record['meta']) ? record['meta'] : {};
      const revision = typeof meta['revision'] === 'string' ? meta['revision'] : '';
      if (!credId || !revision) continue;
      if (this.knownCredentialRevisions.get(credId) === revision) continue;
      const envelope = record['envelope'];
      try {
        const opened = await openCredentialEnvelope(envelope as never, identity, this.cipher);
        await this.writeCredentialEntry(credId, { ...opened.entry });
        this.knownCredentialRevisions.set(credId, revision);
      } catch {
      }
    }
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
    const { units } = toUnitsWithExcluded(scan.files, undefined, { unknownSectionScope: 'portable' });
    let pendingUpload = 0;
    for (const [id, unit] of units) {
      if (state.localOnly.includes(id)) continue;
      if (!sameSyncUnit(unit, baseUnits.get(id))) pendingUpload++;
    }
    const remoteUnits = deserializedUnits(state.remote as Record<string, never>);
    const availability = await this.loadAvailability();
    const overrides = await this.loadOverrides();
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
      appliedSeq: state.headSeq,
      remoteHeadSeq: state.headSeq,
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
    for (const id of ids) {
      await this.runCycle(id);
      while (this.cycleChains.get(id) !== undefined) {
        await this.cycleChains.get(id);
      }
    }
    void this.processCommands();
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
    this.client ??= createPersonalStoreClient({ baseUrl: device.storeUrl, deviceId: device.deviceId, privateKeyPem: device.authPrivateKeyPem });
    this.running = true;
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

function deepMergeRecords(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (isRecord(value) && isRecord(out[key])) out[key] = deepMergeRecords(out[key] as Record<string, unknown>, value);
    else out[key] = value;
  }
  return out;
}
