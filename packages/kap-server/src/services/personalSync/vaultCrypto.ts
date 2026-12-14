import { deviceIdFromPublicKey, generateEd25519Keypair, generateSpaceKey, openSpacePayload, randomHex, sealSpacePayload, sha256Hex, signPayload, stableStringify, verifyPayload, type AesGcmBox } from './crypto';

export { deviceIdFromPublicKey, generateEd25519Keypair, generateSpaceKey, openSpacePayload, randomHex, sealSpacePayload, sha256Hex, signPayload, verifyPayload };
export type { AesGcmBox };

/** Canonical signing payload for a membership manifest: stable field ordering without the signature itself. */
export function canonicalMembershipPayload(membership: Record<string, unknown>): string {
  const { signatureBase64: _omitted, ...rest } = membership;
  return stableStringify(rest);
}
