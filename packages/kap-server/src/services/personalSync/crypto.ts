import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, sign, verify, type KeyObject, createPrivateKey, createPublicKey } from 'node:crypto';

export interface Ed25519KeypairPem {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export function generateEd25519Keypair(): Ed25519KeypairPem {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function deviceIdFromPublicKey(publicKeyPem: string): string {
  return createHash('sha256').update(publicKeyPem).digest('hex').slice(0, 32);
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function signPayload(privateKeyPem: string, payload: string): string {
  return sign(null, Buffer.from(payload, 'utf8'), createPrivateKey(privateKeyPem)).toString('base64');
}

export function verifyPayload(publicKeyPem: string, payload: string, signatureBase64: string): boolean {
  try {
    return verify(null, Buffer.from(payload, 'utf8'), createPublicKey(publicKeyPem) as KeyObject, Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

export function authCanonicalString(parts: {
  readonly deviceId: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly method: string;
  readonly path: string;
  readonly bodySha256: string;
}): string {
  return [parts.deviceId, parts.timestamp, parts.nonce, parts.method.toUpperCase(), parts.path, parts.bodySha256].join('\n');
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function randomHex(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}

export interface AesGcmBox {
  readonly ivBase64: string;
  readonly ciphertextBase64: string;
  readonly tagBase64: string;
}

export function sealSpacePayload(key: Buffer, plaintext: Buffer): AesGcmBox {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ivBase64: iv.toString('base64'),
    ciphertextBase64: ciphertext.toString('base64'),
    tagBase64: cipher.getAuthTag().toString('base64'),
  };
}

export function openSpacePayload(key: Buffer, box: AesGcmBox): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.ivBase64, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tagBase64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.ciphertextBase64, 'base64')), decipher.final()]);
}

export function generateSpaceKey(): Buffer {
  return randomBytes(32);
}
