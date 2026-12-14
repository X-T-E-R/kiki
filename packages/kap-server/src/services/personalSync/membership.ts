import type { AgeX25519Cipher } from '@kiki/agent-core-v2/app/sync/credentialEnvelope';
import type { PersonalStoreClient } from './storeClient';
import { canonicalMembershipPayload, deviceIdFromPublicKey, sha256Hex, verifyPayload } from './vaultCrypto';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Computes the 6-digit SAS confirmation code binding invite, device id, auth public key, and X25519 recipient. */
export function computeSasConfirmCode(inviteId: string, deviceId: string, authPubKeyPem: string, x25519Recipient: string): string {
  const digest = sha256Hex(`kiki-sas-v1:${inviteId}:${deviceId}:${authPubKeyPem}:${x25519Recipient}`);
  const numeric = Number.parseInt(digest.slice(0, 12), 16) % 1_000_000;
  return String(numeric).padStart(6, '0');
}

/** Resolves the spaces granted to a membership device entry. */
export function deviceAllowedSpaces(entry: Record<string, unknown>, allSpaceIds: string[]): string[] {
  const explicit = Array.isArray(entry['spaces']) ? entry['spaces'].map(String) : undefined;
  if (explicit === undefined) return allSpaceIds;
  return explicit.filter((id) => allSpaceIds.includes(id));
}

/** Collects unique age X25519 recipients for active devices authorized on a given space. */
export function recipientsForSpace(devices: Record<string, unknown>[], spaceId: string, allSpaceIds: string[]): string[] {
  const recipients: string[] = [];
  for (const entry of devices) {
    if (!deviceAllowedSpaces(entry, allSpaceIds).includes(spaceId)) continue;
    const recipient = str(entry['x25519Recipient']);
    if (recipient.startsWith('age1') && !recipients.includes(recipient)) recipients.push(recipient);
  }
  return recipients;
}

/** Verifies a single step `v -> v+1` membership transition against a trusted prior membership document. */
export function verifyMembershipTransition(trusted: Record<string, unknown>, next: Record<string, unknown>): void {
  const prevVersion = typeof trusted['version'] === 'number' ? trusted['version'] : 0;
  const nextVersion = typeof next['version'] === 'number' ? next['version'] : 0;
  if (nextVersion < prevVersion) throw new Error('Membership version rollback rejected');
  if (nextVersion > prevVersion + 1) throw new Error(`Membership chain gap from version ${prevVersion} to ${nextVersion}`);
  if (trusted['vaultId'] !== next['vaultId']) throw new Error('Membership vault id mismatch');
  const prevEpoch = typeof trusted['keyEpoch'] === 'number' ? trusted['keyEpoch'] : 0;
  const nextEpoch = typeof next['keyEpoch'] === 'number' ? next['keyEpoch'] : 0;
  if (nextEpoch < prevEpoch) throw new Error('Membership keyEpoch rollback rejected');
  const prevRevoked = new Set(Array.isArray(trusted['revokedDeviceIds']) ? trusted['revokedDeviceIds'].map(String) : []);
  const nextRevoked = new Set(Array.isArray(next['revokedDeviceIds']) ? next['revokedDeviceIds'].map(String) : []);
  for (const id of prevRevoked) {
    if (!nextRevoked.has(id)) throw new Error('Membership revocation rollback rejected');
  }
  const trustedDevices = Array.isArray(trusted['activeDevices']) ? trusted['activeDevices'] as Record<string, unknown>[] : [];
  const nextDevices = Array.isArray(next['activeDevices']) ? next['activeDevices'] as Record<string, unknown>[] : [];
  for (const entry of nextDevices) {
    const id = str(entry['deviceId']);
    if (nextRevoked.has(id)) throw new Error('Membership lists a revoked device as active');
    if (id !== deviceIdFromPublicKey(str(entry['authPubKeyPem']))) throw new Error('Membership device key mismatch');
    const prior = trustedDevices.find((item) => item['deviceId'] === id);
    if (prior && str(prior['authPubKeyPem']) !== str(entry['authPubKeyPem'])) {
      throw new Error('Membership changed an existing device auth key');
    }
  }
  const signerId = str(next['signerDeviceId']);
  const signature = str(next['signatureBase64']);
  if (!signerId || !signature) throw new Error('Membership is missing signer or signature');
  const signer = trustedDevices.find((entry) => entry['deviceId'] === signerId);
  if (!signer) throw new Error('Membership signer is not a trusted active device');
  if (!verifyPayload(str(signer['authPubKeyPem']), canonicalMembershipPayload(next), signature)) {
    throw new Error('Membership signature verification failed');
  }
}

/** Verifies the initial self-consistent signature of a membership document on first trust-on-join. */
export function verifyInitialMembership(membership: Record<string, unknown>, expectedVaultId: string | undefined): void {
  const signerId = str(membership['signerDeviceId']);
  const signature = str(membership['signatureBase64']);
  if (expectedVaultId && membership['vaultId'] !== expectedVaultId) throw new Error('Membership vault id mismatch');
  if (!signerId || !signature) throw new Error('Membership is missing signer or signature');
  const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
  const signer = devices.find((entry) => entry['deviceId'] === signerId);
  if (!signer) throw new Error('Membership signer is not a trusted active device');
  if (!verifyPayload(str(signer['authPubKeyPem']), canonicalMembershipPayload(membership), signature)) {
    throw new Error('Membership signature verification failed');
  }
}

/** Verifies an updated membership document against a local trust anchor, fetching and validating every intermediate chain step when versions jumped. */
export async function verifyMembershipUpdate(params: {
  trusted: Record<string, unknown> | undefined;
  membership: Record<string, unknown>;
  vaultId: string;
  client: PersonalStoreClient;
  signal?: AbortSignal;
}): Promise<void> {
  const { trusted, membership, vaultId, client, signal } = params;
  if (trusted === undefined) {
    verifyInitialMembership(membership, vaultId);
    return;
  }
  const prevVersion = typeof trusted['version'] === 'number' ? trusted['version'] : 0;
  const nextVersion = typeof membership['version'] === 'number' ? membership['version'] : 0;
  if (nextVersion < prevVersion) throw new Error('Membership version rollback rejected');
  if (nextVersion === prevVersion) {
    if (canonicalMembershipPayload(trusted) !== canonicalMembershipPayload(membership)) {
      throw new Error('Membership tampered at same version');
    }
    verifyInitialMembership(membership, vaultId);
    return;
  }
  if (nextVersion === prevVersion + 1) {
    verifyMembershipTransition(trusted, membership);
    return;
  }
  const { chain } = signal === undefined
    ? await client.getMembershipChain(vaultId, prevVersion)
    : await client.getMembershipChain(vaultId, prevVersion, signal);
  if (!Array.isArray(chain) || chain.length === 0) {
    throw new Error('Membership history chain missing intermediate versions');
  }
  let cursor = trusted;
  for (const step of chain) {
    if (!isRecord(step)) throw new Error('Invalid membership chain entry');
    verifyMembershipTransition(cursor, step);
    cursor = step;
  }
  if (cursor['version'] !== nextVersion || canonicalMembershipPayload(cursor) !== canonicalMembershipPayload(membership)) {
    throw new Error('Membership chain did not terminate at the latest membership');
  }
}

/** Unwraps all authorized space epoch keys from a verified membership into the provided per-space key map. */
export async function unwrapMembershipSpaceKeys(params: {
  membership: Record<string, unknown>;
  selfDeviceId: string | undefined;
  identity: string;
  cipher: AgeX25519Cipher;
  spaceKeys: Map<string, Map<number, Buffer>>;
}): Promise<void> {
  const { membership, selfDeviceId, identity, cipher, spaceKeys } = params;
  const devices = Array.isArray(membership['activeDevices']) ? membership['activeDevices'] as Record<string, unknown>[] : [];
  const selfEntry = devices.find((entry) => entry['deviceId'] === selfDeviceId);
  const allSpaceKeys = isRecord(membership['spaceKeys']) ? membership['spaceKeys'] : {};
  const allSpaceIds = Object.keys(allSpaceKeys);
  const allowed = selfEntry ? new Set(deviceAllowedSpaces(selfEntry, allSpaceIds)) : new Set(allSpaceIds);
  for (const [spaceId, entry] of Object.entries(allSpaceKeys)) {
    if (!allowed.has(spaceId) || !isRecord(entry)) continue;
    const wrapped = Array.isArray(entry['wrappedKeys']) ? entry['wrappedKeys'] as Record<string, unknown>[] : [];
    let epochs = spaceKeys.get(spaceId);
    if (!epochs) {
      epochs = new Map();
      spaceKeys.set(spaceId, epochs);
    }
    for (const item of wrapped) {
      const epoch = typeof item['epoch'] === 'number' ? item['epoch'] : 0;
      const ciphertextBase64 = typeof item['ciphertextBase64'] === 'string' ? item['ciphertextBase64'] : '';
      if (!epoch || !ciphertextBase64 || epochs.has(epoch)) continue;
      try {
        const plaintext = await cipher.decryptIdentity(Buffer.from(ciphertextBase64, 'base64'), identity);
        epochs.set(epoch, plaintext);
      } catch {
      }
    }
  }
}
