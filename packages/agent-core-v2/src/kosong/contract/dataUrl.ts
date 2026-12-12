export interface DecodedBase64DataUrl {
  readonly mimeType: string;
  readonly base64: string;
  readonly bytes: Buffer;
}

/**
 * Parses a base64-encoded `data:` URL with strict payload validation.
 * Returns null for non-base64 URLs, malformed base64 (bad length or alphabet),
 * and empty payloads.
 */
export function decodeValidatedBase64DataUrl(url: string): DecodedBase64DataUrl | null {
  const match = /^data:([^;,]+)(?:;[^;,]+)*?;base64,(.*)$/si.exec(url);
  if (match === null) return null;
  const mimeType = match[1]!.trim();
  const base64 = match[2]!;
  if (base64.length === 0 || base64.length % 4 === 1) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(base64)) return null;
  if (base64.includes('=') && base64.length % 4 !== 0) return null;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length === 0) return null;
  return { mimeType, base64, bytes };
}
