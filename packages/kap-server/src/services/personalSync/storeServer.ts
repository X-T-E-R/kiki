import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { authCanonicalString, deviceIdFromPublicKey, sha256Hex, stableStringify, verifyPayload } from './crypto';
import { canonicalMembershipPayload } from './vaultCrypto';

export interface PersonalSyncStoreOptions {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly log?: (message: string) => void;
}

export interface PersonalSyncStoreHandle {
  readonly port: number;
  readonly host: string;
  readonly close: () => Promise<void>;
}

interface VaultPaths {
  readonly root: string;
  readonly membershipHistory: string;
  readonly spaces: string;
  readonly credentials: string;
  readonly commands: string;
  readonly status: string;
  readonly joinRequests: string;
}

const AUTH_WINDOW_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_LONG_POLL_MS = 25_000;

function vaultPaths(dataDir: string, vaultId: string): VaultPaths {
  const root = join(dataDir, 'vaults', vaultId);
  return {
    root,
    membershipHistory: join(root, 'membership-history'),
    spaces: join(root, 'spaces'),
    credentials: join(root, 'credentials'),
    commands: join(root, 'commands'),
    status: join(root, 'status'),
    joinRequests: join(root, 'join-requests'),
  };
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    await writeFile(tmp, JSON.stringify(value));
    let attempt = 0;
    for (;;) {
      try {
        await rename(tmp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code !== 'EPERM' && code !== 'EBUSY') || attempt >= 5) throw error;
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse((await readFile(path)).toString('utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeSegment(value: string): string | undefined {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value) ? value : undefined;
}

export class PersonalStoreError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export async function startPersonalSyncStore(options: PersonalSyncStoreOptions): Promise<PersonalSyncStoreHandle> {
  const dataDir = options.dataDir;
  await mkdir(join(dataDir, 'vaults'), { recursive: true });
  const nonces = new Map<string, number>();
  const noncesPath = join(dataDir, 'nonces.json');
  try {
    const persisted = await readJsonFile(noncesPath);
    if (isRecord(persisted) && isRecord(persisted['entries'])) {
      const cutoff = Date.now() - AUTH_WINDOW_MS;
      for (const [key, at] of Object.entries(persisted['entries'])) {
        if (typeof at === 'number' && at > cutoff) nonces.set(key, at);
      }
    }
  } catch (error) {
    options.log?.(`personal-sync store nonces load failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  let nonceFlushTimer: NodeJS.Timeout | undefined;
  let nonceFlushPending: Promise<void> | undefined;
  const scheduleNonceFlush = (): void => {
    if (nonceFlushTimer !== undefined) return;
    nonceFlushTimer = setTimeout(() => {
      nonceFlushTimer = undefined;
      const cutoff = Date.now() - AUTH_WINDOW_MS;
      for (const [key, at] of nonces) {
        if (at <= cutoff) nonces.delete(key);
      }
      nonceFlushPending = atomicWriteJson(noncesPath, { entries: Object.fromEntries(nonces) }).catch((error: unknown) => {
        options.log?.(`personal-sync store nonces flush failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 250);
    nonceFlushTimer.unref();
  };

  const readMembership = async (vaultId: string): Promise<Record<string, unknown> | undefined> => {
    const value = await readJsonFile(join(vaultPaths(dataDir, vaultId).root, 'membership.json'));
    return isRecord(value) ? value : undefined;
  };

  const authenticate = async (req: IncomingMessage, vaultId: string, body: Buffer): Promise<Record<string, unknown>> => {
    const deviceId = String(req.headers['x-device-id'] ?? '');
    const timestamp = String(req.headers['x-timestamp'] ?? '');
    const nonce = String(req.headers['x-nonce'] ?? '');
    const signature = String(req.headers['x-signature'] ?? '');
    if (!deviceId || !timestamp || !nonce || !signature) throw new PersonalStoreError(401, 'AUTH_REQUIRED', 'Missing authentication headers');
    const membership = await readMembership(vaultId);
    if (membership === undefined) throw new PersonalStoreError(404, 'VAULT_NOT_FOUND', 'Vault not found');
    const revoked = Array.isArray(membership['revokedDeviceIds']) ? membership['revokedDeviceIds'] as unknown[] : [];
    if (revoked.includes(deviceId)) throw new PersonalStoreError(403, 'DEVICE_REVOKED', 'Device has been revoked');
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    const device = devices.find((entry) => entry['deviceId'] === deviceId);
    if (device === undefined) throw new PersonalStoreError(403, 'DEVICE_NOT_MEMBER', 'Device is not a vault member');
    const skew = Math.abs(Date.now() - Date.parse(timestamp));
    if (!Number.isFinite(skew) || skew > AUTH_WINDOW_MS) throw new PersonalStoreError(401, 'AUTH_STALE', 'Timestamp outside acceptance window');
    const nonceKey = `${vaultId}:${deviceId}:${nonce}`;
    if (nonces.has(nonceKey)) throw new PersonalStoreError(401, 'AUTH_REPLAY', 'Nonce already used');
    if (nonces.size > 100_000) nonces.clear();
    const canonical = authCanonicalString({
      deviceId,
      timestamp,
      nonce,
      method: req.method ?? 'GET',
      path: req.url ?? '',
      bodySha256: sha256Hex(body),
    });
    if (!verifyPayload(str(device['authPubKeyPem']), canonical, signature)) {
      throw new PersonalStoreError(401, 'AUTH_INVALID', 'Signature verification failed');
    }
    nonces.set(nonceKey, Date.now());
    scheduleNonceFlush();
    return device;
  };

  const send = (res: ServerResponse, status: number, payload: unknown): void => {
    const body = JSON.stringify(payload ?? {});
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(body);
  };

  const readBody = (req: IncomingMessage): Promise<Buffer> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) {
        reject(new PersonalStoreError(413, 'BODY_TOO_LARGE', 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

  const spacePaths = (vaultId: string, spaceId: string) => {
    const safeVault = safeSegment(vaultId);
    const safeSpace = safeSegment(spaceId);
    if (!safeVault || !safeSpace) throw new PersonalStoreError(400, 'INVALID_ID', 'Invalid vault or space id');
    return join(vaultPaths(dataDir, safeVault).spaces, safeSpace);
  };

  const readHead = async (dir: string): Promise<number> => {
    const value = await readJsonFile(join(dir, 'head.json'));
    if (isRecord(value) && typeof value['seq'] === 'number') return value['seq'];
    return 0;
  };

  const writeLocks = new Map<string, Promise<unknown>>();
  const withLock = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const previous = writeLocks.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    writeLocks.set(key, next.catch(() => undefined));
    return next;
  };

  interface Waiter { resolve: () => void; timer: NodeJS.Timeout }
  const commitWaiters = new Map<string, Set<Waiter>>();
  const notifyCommit = (spaceKey: string): void => {
    const set = commitWaiters.get(spaceKey);
    if (set === undefined) return;
    commitWaiters.delete(spaceKey);
    for (const waiter of set) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  };
  const notifyVaultWaiters = (vaultId: string): void => {
    const prefix = `${vaultId}:`;
    const matchingKeys: string[] = [];
    for (const key of commitWaiters.keys()) {
      if (key.startsWith(prefix)) matchingKeys.push(key);
    }
    for (const key of matchingKeys) notifyCommit(key);
  };
  const assertDeviceActive = (membership: Record<string, unknown> | undefined, deviceId: string): void => {
    if (membership === undefined) throw new PersonalStoreError(404, 'VAULT_NOT_FOUND', 'Vault not found');
    const revoked = Array.isArray(membership['revokedDeviceIds']) ? membership['revokedDeviceIds'] as unknown[] : [];
    if (revoked.includes(deviceId)) throw new PersonalStoreError(403, 'DEVICE_REVOKED', 'Device has been revoked');
    const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
    if (!devices.some((entry) => entry['deviceId'] === deviceId)) {
      throw new PersonalStoreError(403, 'DEVICE_NOT_MEMBER', 'Device is not a vault member');
    }
  };
  const waitForCommit = (spaceKey: string, ms: number): Promise<void> => new Promise((resolve) => {
    const waiter: Waiter = {
      resolve,
      timer: setTimeout(() => {
        const set = commitWaiters.get(spaceKey);
        set?.delete(waiter);
        resolve();
      }, ms),
    };
    let set = commitWaiters.get(spaceKey);
    if (set === undefined) {
      set = new Set();
      commitWaiters.set(spaceKey, set);
    }
    set.add(waiter);
  });

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    const body = await readBody(req);
    const json = (): unknown => {
      if (body.byteLength === 0) return {};
      const parsed: unknown = JSON.parse(body.toString('utf8'));
      return parsed;
    };

    const vaultMatch = /^\/v1\/vaults(?:\/([^/]+)(?:\/(.*))?)?$/.exec(path);
    if (vaultMatch === null || vaultMatch[1] === undefined) {
      if (path === '/healthz') return send(res, 200, { ok: true });
      throw new PersonalStoreError(404, 'NOT_FOUND', 'Unknown route');
    }
    const vaultId = decodeURIComponent(vaultMatch[1]);
    if (!safeSegment(vaultId)) throw new PersonalStoreError(400, 'INVALID_ID', 'Invalid vault id');
    const rest = vaultMatch[2] ?? '';

    if (rest === '' && method === 'POST') {
      const payload = json();
      if (!isRecord(payload) || !isRecord(payload['membership'])) throw new PersonalStoreError(400, 'INVALID_BODY', 'membership object required');
      const membership = payload['membership'];
      const paths = vaultPaths(dataDir, vaultId);
      const existing = await readMembership(vaultId);
      if (existing !== undefined) throw new PersonalStoreError(409, 'VAULT_EXISTS', 'Vault already exists');
      if (membership['vaultId'] !== vaultId) throw new PersonalStoreError(400, 'VAULT_ID_MISMATCH', 'Membership vault id mismatch');
      const signerId = typeof membership['signerDeviceId'] === 'string' ? membership['signerDeviceId'] : '';
      const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
      const signer = devices.find((entry) => entry['deviceId'] === signerId);
      const createSignature = typeof membership['signatureBase64'] === 'string' ? membership['signatureBase64'] : '';
      if (!signer || !createSignature || !verifyPayload(str(signer['authPubKeyPem']), canonicalMembershipPayload(membership), createSignature)) {
        throw new PersonalStoreError(403, 'SIGNATURE_INVALID', 'Membership signature verification failed');
      }
      await mkdir(paths.membershipHistory, { recursive: true });
      await mkdir(paths.spaces, { recursive: true });
      await mkdir(paths.credentials, { recursive: true });
      await mkdir(paths.commands, { recursive: true });
      await mkdir(paths.status, { recursive: true });
      await mkdir(paths.joinRequests, { recursive: true });
      const initialVersion = typeof membership['version'] === 'number' ? membership['version'] : 1;
      await atomicWriteJson(join(paths.membershipHistory, `${initialVersion}.json`), membership);
      await atomicWriteJson(join(paths.root, 'membership.json'), membership);
      return send(res, 200, { ok: true, vaultId });
    }
    if (rest === '' && method === 'GET') {
      await authenticate(req, vaultId, body);
      const membership = await readMembership(vaultId);
      if (membership === undefined) throw new PersonalStoreError(404, 'VAULT_NOT_FOUND', 'Vault not found');
      return send(res, 200, { membership });
    }
    if (rest === 'membership-chain' && method === 'GET') {
      await authenticate(req, vaultId, body);
      const membership = await readMembership(vaultId);
      if (membership === undefined) throw new PersonalStoreError(404, 'VAULT_NOT_FOUND', 'Vault not found');
      const sinceVersion = Math.max(0, Number.parseInt(url.searchParams.get('sinceVersion') ?? '0', 10) || 0);
      const currentVersion = typeof membership['version'] === 'number' ? membership['version'] : 1;
      const historyDir = vaultPaths(dataDir, vaultId).membershipHistory;
      const chain: Record<string, unknown>[] = [];
      for (let version = sinceVersion + 1; version <= currentVersion; version++) {
        const record = await readJsonFile(join(historyDir, `${version}.json`));
        if (isRecord(record)) chain.push(record);
        else if (version === currentVersion) chain.push(membership);
      }
      return send(res, 200, { chain });
    }
    if (rest === 'membership' && method === 'PUT') {
      const device = await authenticate(req, vaultId, body);
      const payload = json();
      if (!isRecord(payload) || !isRecord(payload['membership'])) throw new PersonalStoreError(400, 'INVALID_BODY', 'membership object required');
      const next = payload['membership'];
      if (next['signerDeviceId'] !== device['deviceId']) throw new PersonalStoreError(403, 'SIGNER_MISMATCH', 'Membership signer must be the authenticated device');
      const signature = typeof next['signatureBase64'] === 'string' ? next['signatureBase64'] : '';
      if (!signature || !verifyPayload(str(device['authPubKeyPem']), canonicalMembershipPayload(next), signature)) {
        throw new PersonalStoreError(403, 'SIGNATURE_INVALID', 'Membership signature verification failed');
      }
      return withLock(`membership:${vaultId}`, async () => {
        const current = await readMembership(vaultId);
        if (current === undefined) throw new PersonalStoreError(404, 'VAULT_NOT_FOUND', 'Vault not found');
        const nextVersion = typeof next['version'] === 'number' ? next['version'] : 0;
        const currentVersion = typeof current['version'] === 'number' ? current['version'] : 0;
        if (nextVersion !== currentVersion + 1) throw new PersonalStoreError(409, 'VERSION_CONFLICT', `Membership version must be ${currentVersion + 1}`);
        if (next['vaultId'] !== current['vaultId']) throw new PersonalStoreError(400, 'VAULT_ID_MISMATCH', 'Vault id cannot change');
        const nextKeyEpoch = typeof next['keyEpoch'] === 'number' ? next['keyEpoch'] : 0;
        const currentKeyEpoch = typeof current['keyEpoch'] === 'number' ? current['keyEpoch'] : 0;
        if (nextKeyEpoch < currentKeyEpoch) throw new PersonalStoreError(409, 'EPOCH_ROLLBACK', 'keyEpoch cannot decrease');
        const currentRevoked = new Set(Array.isArray(current['revokedDeviceIds']) ? current['revokedDeviceIds'].map(String) : []);
        const nextRevoked = new Set(Array.isArray(next['revokedDeviceIds']) ? next['revokedDeviceIds'].map(String) : []);
        for (const id of currentRevoked) {
          if (!nextRevoked.has(id)) throw new PersonalStoreError(409, 'REVOCATION_ROLLBACK', 'revokedDeviceIds must be a monotone superset');
        }
        const nextDevices = Array.isArray(next['activeDevices']) ? next['activeDevices'] as Record<string, unknown>[] : [];
        const currentDevices = Array.isArray(current['activeDevices']) ? current['activeDevices'] as Record<string, unknown>[] : [];
        const signerCurrent = currentDevices.find((entry) => entry['deviceId'] === device['deviceId']);
        const signerNext = nextDevices.find((entry) => entry['deviceId'] === device['deviceId']);
        if (!signerCurrent) throw new PersonalStoreError(403, 'SIGNER_NOT_MEMBER', 'Signer is not an active member of the current membership');
        if (!signerNext) throw new PersonalStoreError(400, 'SIGNER_REMOVED', 'Membership cannot remove its own signer');
        if (str(signerNext['authPubKeyPem']) !== str(signerCurrent['authPubKeyPem'])) {
          throw new PersonalStoreError(400, 'KEY_CHANGE_FORBIDDEN', 'Active device auth keys cannot change');
        }
        for (const entry of nextDevices) {
          const id = str(entry['deviceId']);
          if (nextRevoked.has(id)) throw new PersonalStoreError(400, 'REVOKED_IN_ACTIVE', 'Active devices must not include revoked devices');
          if (id !== deviceIdFromPublicKey(str(entry['authPubKeyPem']))) {
            throw new PersonalStoreError(400, 'DEVICE_KEY_MISMATCH', 'Device id must derive from its auth public key');
          }
          const prior = currentDevices.find((item) => item['deviceId'] === id);
          if (prior && str(prior['authPubKeyPem']) !== str(entry['authPubKeyPem'])) {
            throw new PersonalStoreError(400, 'KEY_CHANGE_FORBIDDEN', 'Active device auth keys cannot change');
          }
        }
        const currentSpaceKeys = isRecord(current['spaceKeys']) ? current['spaceKeys'] : {};
        const nextSpaceKeys = isRecord(next['spaceKeys']) ? next['spaceKeys'] : {};
        for (const [spaceId, entry] of Object.entries(nextSpaceKeys)) {
          const priorEntry = isRecord(currentSpaceKeys[spaceId]) ? currentSpaceKeys[spaceId] : undefined;
          if (!isRecord(entry) || !priorEntry) continue;
          const nextEpoch = typeof entry['epoch'] === 'number' ? entry['epoch'] : 0;
          const priorEpoch = typeof priorEntry['epoch'] === 'number' ? priorEntry['epoch'] : 0;
          if (nextEpoch < priorEpoch) throw new PersonalStoreError(409, 'EPOCH_ROLLBACK', `Space ${spaceId} epoch cannot decrease`);
        }
        const paths = vaultPaths(dataDir, vaultId);
        await mkdir(paths.membershipHistory, { recursive: true });
        await atomicWriteJson(join(paths.membershipHistory, `${nextVersion}.json`), next);
        await atomicWriteJson(join(paths.root, 'membership.json'), next);
        if (nextRevoked.size > currentRevoked.size) notifyVaultWaiters(vaultId);
        send(res, 200, { ok: true, version: nextVersion });
      });
    }

    const inviteMatch = /^invites(?:\/([^/]+)(?:\/(cancel|approve|join-requests|requests))?)?$/.exec(rest);
    if (rest === 'invites' && method === 'POST') {
      const device = await authenticate(req, vaultId, body);
      const payload = json();
      if (!isRecord(payload)) throw new PersonalStoreError(400, 'INVALID_BODY', 'object body required');
      const inviteId = typeof payload['inviteId'] === 'string' && safeSegment(payload['inviteId']) ? payload['inviteId'] : undefined;
      const sasCode = typeof payload['sasCode'] === 'string' ? payload['sasCode'] : undefined;
      if (!inviteId || !sasCode) throw new PersonalStoreError(400, 'INVALID_BODY', 'inviteId and sasCode required');
      const invite = {
        inviteId,
        vaultId,
        sasCode,
        createdBy: device['deviceId'],
        createdAt: new Date().toISOString(),
        expiresAt: typeof payload['expiresAt'] === 'string' ? payload['expiresAt'] : new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        status: 'pending',
      };
      await atomicWriteJson(join(vaultPaths(dataDir, vaultId).root, `invite-${inviteId}.json`), invite);
      return send(res, 200, { invite });
    }
    if (inviteMatch && inviteMatch[1] !== undefined && inviteMatch[2] === 'cancel' && method === 'POST') {
      await authenticate(req, vaultId, body);
      const inviteId = inviteMatch[1];
      return withLock(`invite:${vaultId}:${inviteId}`, async () => {
        const invitePath = join(vaultPaths(dataDir, vaultId).root, `invite-${inviteId}.json`);
        const invite = await readJsonFile(invitePath);
        if (!isRecord(invite)) throw new PersonalStoreError(404, 'INVITE_NOT_FOUND', 'Invite not found');
        invite['status'] = 'cancelled';
        await atomicWriteJson(invitePath, invite);
        send(res, 200, { ok: true });
      });
    }
    if (inviteMatch && inviteMatch[1] !== undefined && (inviteMatch[2] === undefined || inviteMatch[2] === 'requests') && method === 'GET') {
      await authenticate(req, vaultId, body);
      const invite = await readJsonFile(join(vaultPaths(dataDir, vaultId).root, `invite-${inviteMatch[1]}.json`));
      if (!isRecord(invite)) throw new PersonalStoreError(404, 'INVITE_NOT_FOUND', 'Invite not found');
      return send(res, 200, { invite });
    }
    if (inviteMatch && inviteMatch[1] !== undefined && inviteMatch[2] === 'join-requests' && method === 'POST') {
      const payload = json();
      if (!isRecord(payload) || !isRecord(payload['device'])) throw new PersonalStoreError(400, 'INVALID_BODY', 'device object required');
      const invite = await readJsonFile(join(vaultPaths(dataDir, vaultId).root, `invite-${inviteMatch[1]}.json`));
      if (!isRecord(invite)) throw new PersonalStoreError(404, 'INVITE_NOT_FOUND', 'Invite not found');
      if (invite['status'] !== 'pending') throw new PersonalStoreError(409, 'INVITE_NOT_PENDING', `Invite is ${String(invite['status'])}`);
      if (Date.parse(String(invite['expiresAt'])) < Date.now()) throw new PersonalStoreError(410, 'INVITE_EXPIRED', 'Invite expired');
      if (payload['sasCode'] !== invite['sasCode']) throw new PersonalStoreError(403, 'SAS_MISMATCH', 'SAS verification code mismatch');
      const device = payload['device'];
      const deviceId = typeof device['deviceId'] === 'string' ? device['deviceId'] : '';
      if (!safeSegment(deviceId)) throw new PersonalStoreError(400, 'INVALID_BODY', 'Invalid device id');
      const authPubKeyPem = typeof device['authPubKeyPem'] === 'string' ? device['authPubKeyPem'] : '';
      const x25519Recipient = typeof device['x25519Recipient'] === 'string' ? device['x25519Recipient'] : '';
      if (!authPubKeyPem || deviceId !== deviceIdFromPublicKey(authPubKeyPem)) {
        throw new PersonalStoreError(400, 'DEVICE_KEY_MISMATCH', 'Device id must derive from its auth public key');
      }
      if (!x25519Recipient.startsWith('age1')) throw new PersonalStoreError(400, 'INVALID_BODY', 'Invalid x25519 recipient');
      const request = {
        vaultId,
        inviteId: inviteMatch[1],
        device,
        sasCode: payload['sasCode'],
        submittedAt: new Date().toISOString(),
        status: 'pending',
      };
      return withLock(`joinreq:${vaultId}:${deviceId}`, async () => {
        await atomicWriteJson(join(vaultPaths(dataDir, vaultId).joinRequests, `${deviceId}.json`), request);
        send(res, 200, { ok: true, request });
      });
    }
    const joinReqMatch = /^join-requests\/([^/]+)\/(consume|release|withdraw)$/.exec(rest);
    if (joinReqMatch && method === 'POST') {
      const deviceId = decodeURIComponent(joinReqMatch[1]!);
      const action = joinReqMatch[2]!;
      const requestPath = join(vaultPaths(dataDir, vaultId).joinRequests, `${deviceId}.json`);
      if (action === 'withdraw') {
        return withLock(`joinreq:${vaultId}:${deviceId}`, async () => {
          const request = await readJsonFile(requestPath);
          if (!isRecord(request)) throw new PersonalStoreError(404, 'REQUEST_NOT_FOUND', 'Join request not found');
          const device = isRecord(request['device']) ? request['device'] : {};
          const timestamp = String(req.headers['x-timestamp'] ?? '');
          const nonce = String(req.headers['x-nonce'] ?? '');
          const signature = String(req.headers['x-signature'] ?? '');
          if (!timestamp || !nonce || !signature) throw new PersonalStoreError(401, 'AUTH_REQUIRED', 'Missing authentication headers');
          const canonical = authCanonicalString({
            deviceId,
            timestamp,
            nonce,
            method,
            path: url.pathname,
            bodySha256: sha256Hex(body),
          });
          if (!verifyPayload(str(device['authPubKeyPem']), canonical, signature)) {
            throw new PersonalStoreError(403, 'SIGNATURE_INVALID', 'Withdraw signature verification failed');
          }
          await rm(requestPath, { force: true });
          return send(res, 200, { ok: true });
        });
      }
      await authenticate(req, vaultId, body);
      const payload = json();
      const expectedInviteId = isRecord(payload) && typeof payload['expectedInviteId'] === 'string' ? payload['expectedInviteId'] : undefined;
      const initial = await readJsonFile(requestPath);
      if (!isRecord(initial)) throw new PersonalStoreError(404, 'REQUEST_NOT_FOUND', 'Join request not found');
      const inviteId = str(initial['inviteId']);
      return withLock(`invite:${vaultId}:${inviteId}`, async () => {
        const request = await readJsonFile(requestPath);
        if (!isRecord(request)) throw new PersonalStoreError(404, 'REQUEST_NOT_FOUND', 'Join request not found');
        if (expectedInviteId !== undefined && str(request['inviteId']) !== expectedInviteId) {
          throw new PersonalStoreError(409, 'REQUEST_MISMATCH', 'Join request invite does not match the reviewed request');
        }
        const invitePath = join(vaultPaths(dataDir, vaultId).root, `invite-${String(request['inviteId'])}.json`);
        const invite = await readJsonFile(invitePath);
        if (action === 'consume') {
          if (request['status'] === 'consumed') return send(res, 200, { request, alreadyConsumed: true });
          if (request['status'] !== 'pending') throw new PersonalStoreError(409, 'REQUEST_NOT_PENDING', `Request is ${String(request['status'])}`);
          if (!isRecord(invite)) throw new PersonalStoreError(404, 'INVITE_NOT_FOUND', 'Invite not found');
          if (invite['status'] === 'cancelled') throw new PersonalStoreError(409, 'INVITE_CANCELLED', 'Invite was cancelled');
          if (invite['status'] === 'used') throw new PersonalStoreError(409, 'INVITE_USED', 'Invite already used');
          if (Date.parse(String(invite['expiresAt'])) < Date.now()) throw new PersonalStoreError(410, 'INVITE_EXPIRED', 'Invite expired');
          request['status'] = 'consumed';
          request['consumedAt'] = new Date().toISOString();
          invite['status'] = 'used';
          invite['usedByDeviceId'] = deviceId;
          await atomicWriteJson(requestPath, request);
          await atomicWriteJson(invitePath, invite);
          return send(res, 200, { request, alreadyConsumed: false });
        }
        if (request['status'] !== 'consumed') throw new PersonalStoreError(409, 'REQUEST_NOT_CONSUMED', 'Only consumed requests can be released');
        request['status'] = 'pending';
        delete request['consumedAt'];
        if (isRecord(invite) && invite['status'] === 'used' && invite['usedByDeviceId'] === deviceId) {
          invite['status'] = 'pending';
          delete invite['usedByDeviceId'];
          await atomicWriteJson(invitePath, invite);
        }
        await atomicWriteJson(requestPath, request);
        return send(res, 200, { ok: true });
      });
    }
    if (rest === 'join-requests' && method === 'GET') {
      await authenticate(req, vaultId, body);
      const membership = await readMembership(vaultId);
      const activeIds = new Set(Array.isArray(membership?.['activeDevices']) ? (membership['activeDevices'] as Record<string, unknown>[]).map((d) => str(d['deviceId'])) : []);
      const revokedIds = new Set(Array.isArray(membership?.['revokedDeviceIds']) ? (membership['revokedDeviceIds'] as unknown[]).map(String) : []);
      const dir = vaultPaths(dataDir, vaultId).joinRequests;
      const requests: unknown[] = [];
      try {
        const files = await readdir(dir);
        for (const file of files) {
          if (!file.endsWith('.json')) continue;
          const value = await readJsonFile(join(dir, file));
          if (!isRecord(value) || value['status'] !== 'pending') continue;
          const reqDevice = isRecord(value['device']) ? value['device'] : {};
          const reqDeviceId = str(reqDevice['deviceId']);
          if (activeIds.has(reqDeviceId)) continue;
          const inviteId = str(value['inviteId']);
          const invite = inviteId ? await readJsonFile(join(vaultPaths(dataDir, vaultId).root, `invite-${inviteId}.json`)) : undefined;
          if (!isRecord(invite) || invite['status'] !== 'pending') continue;
          if (Date.parse(String(invite['expiresAt'])) < Date.now()) continue;
          if (revokedIds.has(reqDeviceId)) {
            requests.push(value);
            continue;
          }
          requests.push(value);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return send(res, 200, { requests });
    }

    const spaceMatch = /^spaces\/([^/]+)\/commits(?:\/(\d+))?$/.exec(rest);
    if (spaceMatch && method === 'POST' && spaceMatch[2] === undefined) {
      const device = await authenticate(req, vaultId, body);
      const payload = json();
      if (!isRecord(payload) || typeof payload['ciphertext'] !== 'object' || payload['ciphertext'] === null) {
        throw new PersonalStoreError(400, 'INVALID_BODY', 'ciphertext object required');
      }
      const spaceDir = spacePaths(vaultId, decodeURIComponent(spaceMatch[1]!));
      return withLock(`space:${vaultId}:${spaceMatch[1]}`, async () => {
        await mkdir(spaceDir, { recursive: true });
        const membership = await readMembership(vaultId);
        assertDeviceActive(membership, str(device['deviceId']));
        const spaceKeys = isRecord(membership?.['spaceKeys']) ? membership['spaceKeys'] : {};
        const spaceEntry = spaceKeys[decodeURIComponent(spaceMatch[1]!)];
        if (!isRecord(spaceEntry)) throw new PersonalStoreError(404, 'SPACE_NOT_FOUND', 'Space is not part of this vault membership');
        const payloadEpoch = typeof payload['epoch'] === 'number' ? payload['epoch'] : 0;
        const membershipEpoch = typeof spaceEntry['epoch'] === 'number' ? spaceEntry['epoch'] : 0;
        if (payloadEpoch !== membershipEpoch) throw new PersonalStoreError(409, 'EPOCH_STALE', `Space epoch is ${membershipEpoch}, payload epoch is ${payloadEpoch}`);
        const head = await readHead(spaceDir);
        const expected = typeof payload['expectedHeadSeq'] === 'number' ? payload['expectedHeadSeq'] : -1;
        if (expected !== head) throw new PersonalStoreError(409, 'STALE_HEAD', `Head is ${head}, expected ${expected}`);
        const seq = head + 1;
        const record = {
          seq,
          epoch: typeof payload['epoch'] === 'number' ? payload['epoch'] : 1,
          authorDeviceId: String(req.headers['x-device-id'] ?? ''),
          createdAt: new Date().toISOString(),
          ciphertext: payload['ciphertext'],
        };
        await atomicWriteJson(join(spaceDir, `${seq}.json`), record);
        await atomicWriteJson(join(spaceDir, 'head.json'), { seq });
        notifyCommit(`${vaultId}:${spaceMatch[1]}`);
        send(res, 200, { ok: true, seq });
      });
    }
    if (spaceMatch && method === 'GET') {
      const device = await authenticate(req, vaultId, body);
      const callerDeviceId = str(device['deviceId']);
      const spaceDir = spacePaths(vaultId, decodeURIComponent(spaceMatch[1]!));
      if (spaceMatch[2] !== undefined) {
        const record = await readJsonFile(join(spaceDir, `${spaceMatch[2]}.json`));
        if (!isRecord(record)) throw new PersonalStoreError(404, 'COMMIT_NOT_FOUND', 'Commit not found');
        return send(res, 200, { commit: record });
      }
      const sinceSeq = Number.parseInt(url.searchParams.get('sinceSeq') ?? '0', 10) || 0;
      const waitMs = Math.min(Number.parseInt(url.searchParams.get('waitMs') ?? '0', 10) || 0, MAX_LONG_POLL_MS);
      const key = `${vaultId}:${spaceMatch[1]}`;
      for (;;) {
        const head = await readHead(spaceDir);
        if (head > sinceSeq) {
          const commits: unknown[] = [];
          for (let seq = sinceSeq + 1; seq <= head; seq++) {
            const record = await readJsonFile(join(spaceDir, `${seq}.json`));
            if (isRecord(record)) commits.push(record);
          }
          return send(res, 200, { commits, headSeq: head });
        }
        if (waitMs <= 0) return send(res, 200, { commits: [], headSeq: head });
        await waitForCommit(key, waitMs);
        await withLock(`membership:${vaultId}`, async () => {
          assertDeviceActive(await readMembership(vaultId), callerDeviceId);
        });
        const freshHead = await readHead(spaceDir);
        if (freshHead > sinceSeq) {
          const commits: unknown[] = [];
          for (let seq = sinceSeq + 1; seq <= freshHead; seq++) {
            const record = await readJsonFile(join(spaceDir, `${seq}.json`));
            if (isRecord(record)) commits.push(record);
          }
          return send(res, 200, { commits, headSeq: freshHead });
        }
        return send(res, 200, { commits: [], headSeq: freshHead, timeout: true });
      }
    }

    const credMatch = /^credentials\/([^/]+)$/.exec(rest);
    if (credMatch && method === 'PUT') {
      const device = await authenticate(req, vaultId, body);
      const credId = decodeURIComponent(credMatch[1]!);
      if (!safeSegment(credId)) throw new PersonalStoreError(400, 'INVALID_ID', 'Invalid credential id');
      const payload = json();
      if (!isRecord(payload) || !isRecord(payload['envelope'])) throw new PersonalStoreError(400, 'INVALID_BODY', 'envelope object required');
      return withLock(`cred:${vaultId}:${credId}`, async () => {
        const meta = payload['meta'];
        if (!isRecord(meta)) throw new PersonalStoreError(400, 'INVALID_BODY', 'meta object required');
        if (meta['granterDeviceId'] !== device['deviceId']) {
          throw new PersonalStoreError(403, 'GRANTER_MISMATCH', 'Grant meta must be authored by the authenticated device');
        }
        const grantVersion = typeof meta['grantVersion'] === 'number' ? meta['grantVersion'] : 0;
        if (!Number.isInteger(grantVersion) || grantVersion < 1) throw new PersonalStoreError(400, 'INVALID_BODY', 'grantVersion must be a positive integer');
        const innerCredentialId = typeof meta['credentialId'] === 'string' ? meta['credentialId'] : '';
        if (innerCredentialId !== credId) throw new PersonalStoreError(400, 'CREDENTIAL_ID_MISMATCH', 'meta credentialId must match the path credential id');
        const expectedEnvelopeSha = sha256Hex(stableStringify(payload['envelope']));
        if (typeof meta['envelopeSha256'] !== 'string' || meta['envelopeSha256'] !== expectedEnvelopeSha) {
          throw new PersonalStoreError(400, 'ENVELOPE_DIGEST_MISMATCH', 'meta envelopeSha256 must match the credential envelope digest');
        }
        if (!Array.isArray(meta['authorizedDeviceIds'])) {
          throw new PersonalStoreError(400, 'INVALID_BODY', 'meta authorizedDeviceIds array required');
        }
        const signature = typeof meta['granterSignatureBase64'] === 'string' ? meta['granterSignatureBase64'] : '';
        const unsignedMeta: Record<string, unknown> = { ...meta };
        delete unsignedMeta['granterSignatureBase64'];
        if (!signature || !verifyPayload(str(device['authPubKeyPem']), stableStringify(unsignedMeta), signature)) {
          throw new PersonalStoreError(403, 'GRANT_SIGNATURE_INVALID', 'Grant meta signature verification failed');
        }
        await mkdir(vaultPaths(dataDir, vaultId).credentials, { recursive: true });
        const credPath = join(vaultPaths(dataDir, vaultId).credentials, `${credId}.json`);
        const existing = await readJsonFile(credPath);
        if (isRecord(existing)) {
          const existingMeta = isRecord(existing['meta']) ? existing['meta'] : {};
          const existingVersion = typeof existingMeta['grantVersion'] === 'number' ? existingMeta['grantVersion'] : 0;
          const existingGranter = str(existingMeta['granterDeviceId']);
          if (existingGranter && existingGranter !== device['deviceId']) {
            const currentMembership = await readMembership(vaultId);
            const activeDevices = Array.isArray(currentMembership?.['activeDevices']) ? currentMembership['activeDevices'] as Record<string, unknown>[] : [];
            if (activeDevices.some((entry) => entry['deviceId'] === existingGranter)) {
              throw new PersonalStoreError(403, 'GRANTER_MISMATCH', 'Only the original granter device may update this credential grant while active');
            }
          }
          if (grantVersion !== existingVersion + 1) {
            throw new PersonalStoreError(409, 'GRANT_VERSION_CONFLICT', `grantVersion must be ${existingVersion + 1}, received ${grantVersion}`);
          }
        } else if (grantVersion !== 1) {
          throw new PersonalStoreError(409, 'GRANT_VERSION_CONFLICT', `Initial grantVersion must be 1, received ${grantVersion}`);
        }
        const record = {
          credentialId: credId,
          envelope: payload['envelope'],
          meta,
          updatedAt: new Date().toISOString(),
        };
        await atomicWriteJson(credPath, record);
        send(res, 200, { ok: true });
      });
    }
    if (credMatch && method === 'GET') {
      await authenticate(req, vaultId, body);
      const credId = decodeURIComponent(credMatch[1]!);
      if (!safeSegment(credId)) throw new PersonalStoreError(400, 'INVALID_ID', 'Invalid credential id');
      const record = await readJsonFile(join(vaultPaths(dataDir, vaultId).credentials, `${credId}.json`));
      if (!isRecord(record)) throw new PersonalStoreError(404, 'CREDENTIAL_NOT_FOUND', 'Credential not found');
      return send(res, 200, { credential: record });
    }
    if (rest === 'credentials' && method === 'GET') {
      await authenticate(req, vaultId, body);
      const dir = vaultPaths(dataDir, vaultId).credentials;
      const credentials: unknown[] = [];
      try {
        for (const file of await readdir(dir)) {
          if (!file.endsWith('.json')) continue;
          const value = await readJsonFile(join(dir, file));
          if (isRecord(value)) credentials.push(value);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return send(res, 200, { credentials });
    }

    if (rest === 'commands' && method === 'POST') {
      const device = await authenticate(req, vaultId, body);
      const payload = json();
      if (!isRecord(payload)) throw new PersonalStoreError(400, 'INVALID_BODY', 'object body required');
      const commandId = typeof payload['commandId'] === 'string' && safeSegment(payload['commandId']) ? payload['commandId'] : undefined;
      if (!commandId) throw new PersonalStoreError(400, 'INVALID_BODY', 'commandId required');
      if (typeof payload['payload'] !== 'object' || payload['payload'] === null) throw new PersonalStoreError(400, 'INVALID_BODY', 'payload ciphertext object required');
      const command = {
        commandId,
        vaultId,
        spaceId: typeof payload['spaceId'] === 'string' ? payload['spaceId'] : '',
        payload: payload['payload'],
        ...(Array.isArray(payload['targetDeviceIds']) ? { targetDeviceIds: payload['targetDeviceIds'].map(String) } : {}),
        expiresAt: typeof payload['expiresAt'] === 'string' ? payload['expiresAt'] : new Date(Date.now() + 3600_000).toISOString(),
        createdBy: device['deviceId'],
        createdAt: new Date().toISOString(),
        acks: {},
      };
      await atomicWriteJson(join(vaultPaths(dataDir, vaultId).commands, `${commandId}.json`), command);
      return send(res, 200, { ok: true, command });
    }
    const commandAckMatch = /^commands\/([^/]+)\/ack$/.exec(rest);
    if (commandAckMatch && method === 'POST') {
      const device = await authenticate(req, vaultId, body);
      const commandPath = join(vaultPaths(dataDir, vaultId).commands, `${commandAckMatch[1]}.json`);
      const payload = json();
      const state = isRecord(payload) && typeof payload['state'] === 'string' ? payload['state'] : 'ack';
      if (!['ack', 'offline_not_applied'].includes(state)) throw new PersonalStoreError(400, 'INVALID_BODY', 'state must be ack or offline_not_applied');
      return withLock(`cmd:${vaultId}:${commandAckMatch[1]}`, async () => {
        const command = await readJsonFile(commandPath);
        if (!isRecord(command)) throw new PersonalStoreError(404, 'COMMAND_NOT_FOUND', 'Command not found');
        const acks = isRecord(command['acks']) ? command['acks'] : {};
        acks[String(device['deviceId'])] = { state, at: new Date().toISOString() };
        command['acks'] = acks;
        await atomicWriteJson(commandPath, command);
        send(res, 200, { ok: true });
      });
    }
    const commandGetMatch = /^commands\/([^/]+)$/.exec(rest);
    if (commandGetMatch && method === 'GET') {
      await authenticate(req, vaultId, body);
      const command = await readJsonFile(join(vaultPaths(dataDir, vaultId).commands, `${commandGetMatch[1]}.json`));
      if (!isRecord(command)) throw new PersonalStoreError(404, 'COMMAND_NOT_FOUND', 'Command not found');
      return send(res, 200, { command });
    }
    if (rest === 'commands' && method === 'GET') {
      await authenticate(req, vaultId, body);
      const dir = vaultPaths(dataDir, vaultId).commands;
      const commands: unknown[] = [];
      try {
        for (const file of await readdir(dir)) {
          if (!file.endsWith('.json')) continue;
          const value = await readJsonFile(join(dir, file));
          if (isRecord(value)) commands.push(value);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return send(res, 200, { commands });
    }

    const statusMatch = /^status\/([^/]+)$/.exec(rest);
    if (statusMatch && method === 'PUT') {
      const device = await authenticate(req, vaultId, body);
      if (decodeURIComponent(statusMatch[1]!) !== device['deviceId']) throw new PersonalStoreError(403, 'DEVICE_MISMATCH', 'Can only write own status');
      const payload = json();
      if (!isRecord(payload) || !isRecord(payload['snapshot'])) throw new PersonalStoreError(400, 'INVALID_BODY', 'snapshot object required');
      await mkdir(vaultPaths(dataDir, vaultId).status, { recursive: true });
      await atomicWriteJson(join(vaultPaths(dataDir, vaultId).status, `${String(device['deviceId'])}.json`), {
        deviceId: device['deviceId'],
        snapshot: payload['snapshot'],
        updatedAt: new Date().toISOString(),
      });
      return send(res, 200, { ok: true });
    }
    if (rest === 'status' && method === 'GET') {
      await authenticate(req, vaultId, body);
      const dir = vaultPaths(dataDir, vaultId).status;
      const snapshots: unknown[] = [];
      try {
        for (const file of await readdir(dir)) {
          if (!file.endsWith('.json')) continue;
          const value = await readJsonFile(join(dir, file));
          if (isRecord(value)) snapshots.push(value);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return send(res, 200, { snapshots });
    }

    throw new PersonalStoreError(404, 'NOT_FOUND', 'Unknown route');
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (error instanceof PersonalStoreError) {
        send(res, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      if (!res.headersSent) {
        send(res, 500, { error: { code: 'INTERNAL', message: error instanceof Error ? error.message.slice(0, 256) : 'internal error' } });
      } else {
        res.end();
      }
      options.log?.(`personal-sync store error: ${error instanceof Error ? error.message : String(error)}`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : options.port;
  return {
    port,
    host: options.host,
    close: () => new Promise<void>((resolve) => {
      for (const set of commitWaiters.values()) for (const waiter of set) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      if (nonceFlushTimer !== undefined) {
        clearTimeout(nonceFlushTimer);
        nonceFlushTimer = undefined;
        nonceFlushPending = atomicWriteJson(noncesPath, { entries: Object.fromEntries(nonces) }).catch(() => undefined);
      }
      server.closeAllConnections?.();
      server.close(() => {
        void (nonceFlushPending ?? Promise.resolve()).then(() => resolve());
      });
      setTimeout(resolve, 2000).unref();
    }),
  };
}
