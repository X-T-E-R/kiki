import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseTomlText, stringify as stringifyToml } from 'smol-toml';
import { mergeConfigLayers, LOCAL_CONFIG_KEY } from '@kiki/agent-core-v2/app/config/configLayers';
import { effectiveCredentialSyncPolicy, type CredentialPoolEntry } from '@kiki/agent-core-v2/app/config/credentialPool';
import { camelToSnake, snakeToCamel } from '@kiki/agent-core-v2/app/config/toml';
import { openCredentialEnvelope, sealCredentialEntry, type AgeX25519Cipher } from '@kiki/agent-core-v2/app/sync/credentialEnvelope';
import { writePrivateFile } from '../auth/privateFiles';
import { missing, readBounded } from '../portableSpace/spaceFiles';
import { stableStringify } from './crypto';
import { StoreRequestError, type PersonalStoreClient } from './storeClient';
import { randomHex, sha256Hex, signPayload, verifyPayload } from './vaultCrypto';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export interface CredentialManagerErrorCtor {
  new (code: string, message: string, options?: { cause?: unknown }): Error;
}

export interface CredentialDeviceContext {
  readonly deviceId: string;
  readonly authPrivateKeyPem: string;
  readonly vaultId: string;
}

export interface VerifiedCredentialGrant {
  readonly credentialId: string;
  readonly granterDeviceId: string;
  readonly grantVersion: number;
  readonly authorizedDeviceIds: string[];
  readonly scopeFingerprint: string;
  readonly revision: string;
  readonly envelopeSha256: string;
  readonly updatedAt?: string;
}

/** Computes a deterministic credential scope fingerprint from the effective merged config (`config.toml` + `config.local.toml`). */
export async function computeEffectiveCredentialScopeFingerprint(
  homeDir: string,
  credentialId: string,
  createError: CredentialManagerErrorCtor,
): Promise<string> {
  const readTomlLayer = async (filename: string): Promise<Record<string, unknown>> => {
    const full = join(homeDir, filename);
    const bytes = await missing(readBounded(full));
    if (!bytes) return {};
    try {
      const parsed = parseTomlText(bytes.toString('utf8'));
      return isRecord(parsed) ? parsed : {};
    } catch (error) {
      throw new createError('CREDENTIAL_FILE_UNREADABLE', `Config file '${filename}' cannot be parsed; refusing to compute credential scope`, { cause: error });
    }
  };
  const [homeLayer, localLayer] = await Promise.all([
    readTomlLayer('config.toml'),
    readTomlLayer(LOCAL_CONFIG_KEY),
  ]);
  const effective = mergeConfigLayers({}, homeLayer, localLayer);
  const providers = isRecord(effective['providers']) ? effective['providers'] : {};
  const baseUrls: string[] = [];
  for (const provider of Object.values(providers)) {
    if (!isRecord(provider)) continue;
    const refId = typeof provider['credential_id'] === 'string'
      ? provider['credential_id']
      : typeof provider['credentialId'] === 'string'
        ? provider['credentialId']
        : undefined;
    if (refId !== credentialId) continue;
    const baseUrl = typeof provider['base_url'] === 'string'
      ? provider['base_url']
      : typeof provider['baseUrl'] === 'string'
        ? provider['baseUrl']
        : undefined;
    if (baseUrl !== undefined) baseUrls.push(baseUrl);
  }
  baseUrls.sort();
  return sha256Hex(`credential:${credentialId}:${baseUrls.join('|')}`);
}

/** Reads a merged `[credentials.<id>]` entry across `config.toml` and `credentials/credentials.toml`, failing closed on parse errors. */
export async function readLocalCredentialEntry(
  homeDir: string,
  credentialId: string,
  createError: CredentialManagerErrorCtor,
): Promise<CredentialPoolEntry | undefined> {
  const sections: Record<string, unknown> = {};
  let found = false;
  for (const file of [join(homeDir, 'config.toml'), join(homeDir, 'credentials', 'credentials.toml')]) {
    const bytes = await missing(readBounded(file));
    if (!bytes) continue;
    let parsed: Record<string, unknown>;
    try {
      const raw = parseTomlText(bytes.toString('utf8'));
      parsed = isRecord(raw) ? raw : {};
    } catch (error) {
      throw new createError('CREDENTIAL_FILE_UNREADABLE', `Credential file '${file}' exists but cannot be parsed; refusing to overwrite it`, { cause: error });
    }
    const section = isRecord(parsed['credentials']) ? parsed['credentials'] : isRecord(parsed['pool']) ? parsed['pool'] : undefined;
    if (section && isRecord(section[credentialId])) {
      Object.assign(sections, section[credentialId]);
      found = true;
    }
  }
  if (!found) return undefined;
  const converted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sections)) converted[snakeToCamel(key)] = value;
  return converted as CredentialPoolEntry;
}

/** Persists public credential metadata into `config.toml` and secret material into `credentials/credentials.toml` with rollback if the second write fails. */
export async function writeLocalCredentialEntry(
  homeDir: string,
  credentialId: string,
  entry: CredentialPoolEntry,
  createError: CredentialManagerErrorCtor,
): Promise<void> {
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
  const configPath = join(homeDir, 'config.toml');
  const secretPath = join(homeDir, 'credentials', 'credentials.toml');
  const parseExisting = async (file: string): Promise<{ bytes: Buffer | undefined; parsed: Record<string, unknown> }> => {
    const bytes = await missing(readBounded(file));
    if (!bytes) return { bytes: undefined, parsed: {} };
    try {
      const raw = parseTomlText(bytes.toString('utf8'));
      return { bytes, parsed: isRecord(raw) ? raw : {} };
    } catch (error) {
      throw new createError('CREDENTIAL_FILE_UNREADABLE', `Credential file '${file}' exists but cannot be parsed; refusing to overwrite it`, { cause: error });
    }
  };
  const [configBefore, secretBefore] = await Promise.all([parseExisting(configPath), parseExisting(secretPath)]);
  const nextSecretDoc: Record<string, unknown> = { ...secretBefore.parsed };
  const nextSecretSection = isRecord(nextSecretDoc['credentials']) ? { ...nextSecretDoc['credentials'] } : {};
  nextSecretSection[credentialId] = secretEntry;
  nextSecretDoc['credentials'] = nextSecretSection;

  const nextConfigDoc: Record<string, unknown> = { ...configBefore.parsed };
  const nextConfigSection = isRecord(nextConfigDoc['credentials']) ? { ...nextConfigDoc['credentials'] } : {};
  nextConfigSection[credentialId] = publicEntry;
  nextConfigDoc['credentials'] = nextConfigSection;

  await mkdir(dirname(secretPath), { recursive: true });
  await writePrivateFile(secretPath, stringifyToml(nextSecretDoc as Parameters<typeof stringifyToml>[0]));
  try {
    await mkdir(dirname(configPath), { recursive: true });
    await writePrivateFile(configPath, stringifyToml(nextConfigDoc as Parameters<typeof stringifyToml>[0]));
  } catch (error) {
    try {
      if (secretBefore.bytes === undefined) await rm(secretPath, { force: true });
      else await writePrivateFile(secretPath, secretBefore.bytes);
    } catch (rollbackError) {
      throw new createError('CREDENTIAL_WRITE_FAILED', `Failed to persist config.toml and rollback credentials/credentials.toml`, { cause: rollbackError });
    }
    throw new createError('CREDENTIAL_WRITE_FAILED', `Failed to persist config.toml for credential '${credentialId}'; rolled back secret file`, { cause: error });
  }
}

/** Verifies a store credential record's granter signature, envelope digest binding, and active-member provenance against the trusted membership. */
export function verifyCredentialGrantRecord(
  record: Record<string, unknown>,
  membership: Record<string, unknown> | undefined,
): VerifiedCredentialGrant | undefined {
  const credId = str(record['credentialId']);
  const meta = isRecord(record['meta']) ? record['meta'] : undefined;
  const envelope = isRecord(record['envelope']) ? record['envelope'] : undefined;
  if (!credId || !meta || !envelope) return undefined;
  if (meta['credentialId'] !== credId) return undefined;
  const granterDeviceId = str(meta['granterDeviceId']);
  const grantVersion = typeof meta['grantVersion'] === 'number' ? meta['grantVersion'] : 0;
  const signature = str(meta['granterSignatureBase64']);
  const envelopeSha256 = str(meta['envelopeSha256']);
  const scopeFingerprint = str(meta['scopeFingerprint']);
  const revision = str(meta['revision']);
  if (!granterDeviceId || !Number.isInteger(grantVersion) || grantVersion < 1 || !signature || !envelopeSha256 || !revision) {
    return undefined;
  }
  if (!Array.isArray(meta['authorizedDeviceIds'])) return undefined;
  const authorizedDeviceIds = meta['authorizedDeviceIds'].filter((id): id is string => typeof id === 'string');
  if (sha256Hex(stableStringify(envelope)) !== envelopeSha256) return undefined;
  const activeDevices = Array.isArray(membership?.['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
  const granter = activeDevices.find((entry) => entry['deviceId'] === granterDeviceId);
  if (!granter) return undefined;
  const unsignedMeta: Record<string, unknown> = { ...meta };
  delete unsignedMeta['granterSignatureBase64'];
  if (!verifyPayload(str(granter['authPubKeyPem']), stableStringify(unsignedMeta), signature)) return undefined;
  return {
    credentialId: credId,
    granterDeviceId,
    grantVersion,
    authorizedDeviceIds,
    scopeFingerprint,
    revision,
    envelopeSha256,
    updatedAt: typeof record['updatedAt'] === 'string' ? record['updatedAt'] : undefined,
  };
}

function buildSignedGrantMeta(
  device: CredentialDeviceContext,
  input: {
    credentialId: string;
    authorizedDeviceIds: string[];
    scopeFingerprint: string;
    revision: string;
    envelope: unknown;
    priorVersion: number;
  },
): Record<string, unknown> {
  const unsigned: Record<string, unknown> = {
    credentialId: input.credentialId,
    granterDeviceId: device.deviceId,
    grantVersion: input.priorVersion + 1,
    authorizedDeviceIds: input.authorizedDeviceIds,
    scopeFingerprint: input.scopeFingerprint,
    revision: input.revision,
    envelopeSha256: sha256Hex(stableStringify(input.envelope)),
  };
  return {
    ...unsigned,
    granterSignatureBase64: signPayload(device.authPrivateKeyPem, stableStringify(unsigned)),
  };
}

function assertShareableApiKey(credentialId: string, entry: CredentialPoolEntry | undefined, createError: CredentialManagerErrorCtor): CredentialPoolEntry {
  if (!entry) throw new createError('CREDENTIAL_NOT_FOUND', `Credential '${credentialId}' not found in local pool`);
  if (entry.kind !== undefined && entry.kind !== 'api_key') {
    throw new createError('CREDENTIAL_KIND_UNSUPPORTED', `Credential '${credentialId}' kind '${entry.kind}' cannot be shared through personal sync`);
  }
  const hasSecret = (entry.apiKey !== undefined && entry.apiKey.length > 0) || (entry.secret !== undefined && entry.secret.length > 0);
  if (!hasSecret) {
    throw new createError('CREDENTIAL_KIND_UNSUPPORTED', `Credential '${credentialId}' has no inline secret to share`);
  }
  return entry;
}

async function readVerifiedStoreGrant(
  client: PersonalStoreClient,
  vaultId: string,
  credentialId: string,
  membership: Record<string, unknown>,
  createError: CredentialManagerErrorCtor,
): Promise<{ record?: Record<string, unknown>; verified?: VerifiedCredentialGrant }> {
  try {
    const { credential } = await client.getCredential(vaultId, credentialId);
    const verified = verifyCredentialGrantRecord(credential, membership);
    if (!verified) {
      throw new createError('GRANT_META_UNREADABLE', `Stored credential '${credentialId}' failed grant signature or envelope digest verification`);
    }
    return { record: credential, verified };
  } catch (error) {
    if (error instanceof StoreRequestError && error.status === 404) return {};
    if (error instanceof createError) throw error;
    throw new createError('GRANT_META_UNREADABLE', `Failed to read credential '${credentialId}' grant metadata`, { cause: error });
  }
}

function assertGranterAuthority(
  existing: VerifiedCredentialGrant | undefined,
  deviceId: string,
  membership: Record<string, unknown>,
  createError: CredentialManagerErrorCtor,
): void {
  if (!existing || existing.granterDeviceId === deviceId) return;
  const activeDevices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
  if (activeDevices.some((entry) => entry['deviceId'] === existing.granterDeviceId)) {
    throw new createError('GRANTER_MISMATCH', `Credential '${existing.credentialId}' is owned by active granter ${existing.granterDeviceId}`);
  }
}

function wrapPutCredentialError(error: unknown, createError: CredentialManagerErrorCtor): never {
  if (error instanceof StoreRequestError && error.status === 409) {
    throw new createError('CONCURRENT_UPDATE', `Concurrent credential grant update detected: ${error.message}`, { cause: error });
  }
  if (error instanceof StoreRequestError && error.status === 403) {
    throw new createError(error.code || 'GRANTER_MISMATCH', error.message, { cause: error });
  }
  throw error;
}

/** Grants a local `api_key` credential to authorized active devices with effective-config scope binding and signed CAS metadata. */
export async function grantCredentialShare(params: {
  homeDir: string;
  client: PersonalStoreClient;
  device: CredentialDeviceContext;
  membership: Record<string, unknown>;
  cipher: AgeX25519Cipher;
  credentialId: string;
  authorizedDeviceIds: string[];
  scopeFingerprint?: string;
  createError: CredentialManagerErrorCtor;
}): Promise<void> {
  const { homeDir, client, device, membership, cipher, credentialId, authorizedDeviceIds, scopeFingerprint, createError } = params;
  const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
  const entry = assertShareableApiKey(credentialId, await readLocalCredentialEntry(homeDir, credentialId, createError), createError);
  const actualFingerprint = await computeEffectiveCredentialScopeFingerprint(homeDir, credentialId, createError);
  if (scopeFingerprint !== undefined && scopeFingerprint !== actualFingerprint) {
    throw new createError('SCOPE_CHANGED', `Credential '${credentialId}' effective scope changed; confirm the current provider binding before granting`);
  }
  const recipients = new Set<string>();
  const uniqueAuthorized = [...new Set(authorizedDeviceIds)];
  for (const id of [...uniqueAuthorized, device.deviceId]) {
    const target = devices.find((item) => item['deviceId'] === id);
    if (!target) throw new createError('DEVICE_NOT_MEMBER', `Device ${id} is not an active vault member`);
    recipients.add(String(target['x25519Recipient']));
  }
  const { verified: prior } = await readVerifiedStoreGrant(client, device.vaultId, credentialId, membership, createError);
  assertGranterAuthority(prior, device.deviceId, membership, createError);
  const envelope = await sealCredentialEntry(credentialId, { ...entry, syncPolicy: 'synced', revision: randomHex(16) }, [...recipients], cipher);
  const meta = buildSignedGrantMeta(device, {
    credentialId,
    authorizedDeviceIds: uniqueAuthorized,
    scopeFingerprint: actualFingerprint,
    revision: envelope.revision,
    envelope,
    priorVersion: prior?.grantVersion ?? 0,
  });
  try {
    await client.putCredential(device.vaultId, credentialId, envelope, meta);
  } catch (error) {
    wrapPutCredentialError(error, createError);
  }
}

/** Revokes one device from a credential share without distributing unapproved new local values or crossing a changed scope. */
export async function revokeCredentialShare(params: {
  homeDir: string;
  client: PersonalStoreClient;
  device: CredentialDeviceContext;
  membership: Record<string, unknown>;
  cipher: AgeX25519Cipher;
  identity: string | undefined;
  credentialId: string;
  targetDeviceId: string;
  createError: CredentialManagerErrorCtor;
}): Promise<void> {
  const { homeDir, client, device, membership, cipher, identity, credentialId, targetDeviceId, createError } = params;
  const { record, verified: prior } = await readVerifiedStoreGrant(client, device.vaultId, credentialId, membership, createError);
  if (!record || !prior) throw new createError('CREDENTIAL_NOT_GRANTED', `Credential '${credentialId}' has no grant to revoke`);
  assertGranterAuthority(prior, device.deviceId, membership, createError);
  const localEntry = assertShareableApiKey(credentialId, await readLocalCredentialEntry(homeDir, credentialId, createError), createError);
  const actualFingerprint = await computeEffectiveCredentialScopeFingerprint(homeDir, credentialId, createError);
  if (prior.scopeFingerprint && prior.scopeFingerprint !== actualFingerprint) {
    throw new createError('SCOPE_CHANGED', `Credential '${credentialId}' effective scope changed; re-confirm scope before modifying recipients`);
  }
  let sealedEntry: CredentialPoolEntry = localEntry;
  if (identity && isRecord(record['envelope'])) {
    try {
      const opened = await openCredentialEnvelope(record['envelope'] as never, identity, cipher);
      if (opened.credentialId === credentialId) sealedEntry = opened.entry;
    } catch {
    }
  }
  const authorized = prior.authorizedDeviceIds.filter((id) => id !== targetDeviceId);
  const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
  const recipients = new Set<string>();
  for (const id of [...authorized, device.deviceId]) {
    const target = devices.find((item) => item['deviceId'] === id);
    if (target) recipients.add(String(target['x25519Recipient']));
  }
  const envelope = await sealCredentialEntry(credentialId, { ...sealedEntry, syncPolicy: 'synced', revision: prior.revision }, [...recipients], cipher);
  const meta = buildSignedGrantMeta(device, {
    credentialId,
    authorizedDeviceIds: authorized,
    scopeFingerprint: actualFingerprint,
    revision: envelope.revision,
    envelope,
    priorVersion: prior.grantVersion,
  });
  try {
    await client.putCredential(device.vaultId, credentialId, envelope, meta);
  } catch (error) {
    wrapPutCredentialError(error, createError);
  }
}

/** Rotates a previously granted `api_key` credential to its verified recipient set after checking type, granter, and effective scope. */
export async function rotateCredentialShare(params: {
  homeDir: string;
  client: PersonalStoreClient;
  device: CredentialDeviceContext;
  membership: Record<string, unknown>;
  cipher: AgeX25519Cipher;
  credentialId: string;
  createError: CredentialManagerErrorCtor;
}): Promise<void> {
  const { homeDir, client, device, membership, cipher, credentialId, createError } = params;
  const { verified: prior } = await readVerifiedStoreGrant(client, device.vaultId, credentialId, membership, createError);
  if (!prior) throw new createError('CREDENTIAL_NOT_GRANTED', `Credential '${credentialId}' has no existing grant to rotate`);
  assertGranterAuthority(prior, device.deviceId, membership, createError);
  const entry = assertShareableApiKey(credentialId, await readLocalCredentialEntry(homeDir, credentialId, createError), createError);
  const actualFingerprint = await computeEffectiveCredentialScopeFingerprint(homeDir, credentialId, createError);
  if (prior.scopeFingerprint && prior.scopeFingerprint !== actualFingerprint) {
    throw new createError('SCOPE_CHANGED', `Credential '${credentialId}' scope changed; re-approval required before rotation`);
  }
  const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
  const recipients = new Set<string>();
  for (const id of [...prior.authorizedDeviceIds, device.deviceId]) {
    const target = devices.find((item) => item['deviceId'] === id);
    if (target) recipients.add(String(target['x25519Recipient']));
  }
  const envelope = await sealCredentialEntry(credentialId, { ...entry, syncPolicy: 'synced', revision: randomHex(16) }, [...recipients], cipher);
  const meta = buildSignedGrantMeta(device, {
    credentialId,
    authorizedDeviceIds: prior.authorizedDeviceIds,
    scopeFingerprint: actualFingerprint,
    revision: envelope.revision,
    envelope,
    priorVersion: prior.grantVersion,
  });
  try {
    await client.putCredential(device.vaultId, credentialId, envelope, meta);
  } catch (error) {
    wrapPutCredentialError(error, createError);
  }
}

/** Pulls verified credential grants for this device, enforcing read-side signature/digest/version/recipient checks and unconditional `machine`-pinned local protection. */
export async function pullVerifiedCredentials(params: {
  homeDir: string;
  client: PersonalStoreClient;
  deviceId: string;
  vaultId: string;
  membership: Record<string, unknown>;
  cipher: AgeX25519Cipher;
  identity: string;
  knownRevisions: Map<string, string>;
  knownGrantVersions: Map<string, number>;
  createError: CredentialManagerErrorCtor;
  logWarn: (message: string) => void;
  signal?: AbortSignal;
}): Promise<{ dirty: boolean; appliedAny: boolean }> {
  const { homeDir, client, deviceId, vaultId, membership, cipher, identity, knownRevisions, knownGrantVersions, createError, logWarn, signal } = params;
  if (signal?.aborted) return { dirty: false, appliedAny: false };
  const { credentials } = signal === undefined
    ? await client.listCredentials(vaultId)
    : await client.listCredentials(vaultId, signal);
  let dirty = false;
  let appliedAny = false;
  for (const record of credentials) {
    if (signal?.aborted) break;
    const verified = verifyCredentialGrantRecord(record, membership);
    if (!verified) {
      logWarn(`credential '${str(record['credentialId'])}' failed grant signature or envelope digest verification; skipping`);
      continue;
    }
    const { credentialId: credId, grantVersion, revision, scopeFingerprint, authorizedDeviceIds } = verified;
    const prevVersion = knownGrantVersions.get(credId) ?? 0;
    if (grantVersion < prevVersion) {
      logWarn(`credential '${credId}' grantVersion ${grantVersion} is older than known ${prevVersion}; skipping`);
      continue;
    }
    if (!authorizedDeviceIds.includes(deviceId)) continue;
    if (knownRevisions.get(credId) === revision && grantVersion === prevVersion) continue;
    let opened: Awaited<ReturnType<typeof openCredentialEnvelope>>;
    try {
      opened = await openCredentialEnvelope(record['envelope'] as never, identity, cipher);
    } catch (error) {
      logWarn(`credential '${credId}' decryption failed; skipping: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (opened.credentialId !== credId) {
      logWarn(`credential '${credId}' envelope id mismatch '${opened.credentialId}'; refusing to write`);
      continue;
    }
    if (opened.entry.kind !== undefined && opened.entry.kind !== 'api_key') {
      logWarn(`credential '${credId}' unsupported kind '${opened.entry.kind}'; refusing to write`);
      continue;
    }
    const computedFingerprint = await computeEffectiveCredentialScopeFingerprint(homeDir, credId, createError);
    if (scopeFingerprint && scopeFingerprint !== computedFingerprint) {
      logWarn(`credential '${credId}' scope fingerprint mismatch (effective providers differ locally); refusing to write`);
      continue;
    }
    const local = await readLocalCredentialEntry(homeDir, credId, createError);
    if (local !== undefined && effectiveCredentialSyncPolicy(local) !== 'synced') {
      logWarn(`credential '${credId}' is pinned machine-local; refusing to overwrite with synced revision`);
      continue;
    }
    await writeLocalCredentialEntry(homeDir, credId, { ...opened.entry, syncPolicy: 'synced', revision }, createError);
    knownRevisions.set(credId, revision);
    knownGrantVersions.set(credId, grantVersion);
    dirty = true;
    appliedAny = true;
  }
  return { dirty, appliedAny };
}
