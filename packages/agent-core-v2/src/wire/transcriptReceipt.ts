import { createHash, type Hash } from 'node:crypto';

export const WIRE_TRANSCRIPT_RECEIPT_KEY = 'wire.transcript-receipt.json';

/** Sealed journal size, with a whole-journal digest only on legacy format-1 receipts. */
export interface WireTranscriptReceiptWire {
  readonly size: number;
  readonly sha256?: string;
}

export interface WireTranscriptReceipt {
  readonly format: 1 | 2;
  readonly epoch: string;
  readonly state: 'open' | 'sealed';
  readonly trusted: boolean;
  readonly wire?: WireTranscriptReceiptWire;
  /**
   * Set only on an untrusted sealed receipt whose epoch lost its proof solely because a failed append grew the
   * file within its own batch, with no unexplained source change, and whose appended bytes still match the
   * accepted records. The next epoch may start trusted from this receipt's size; this receipt itself
   * certifies nothing. Like a successful append, it cannot detect a concurrent rewrite of bytes before the
   * epoch base.
   */
  readonly reanchor?: true;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function parseWireTranscriptReceipt(value: unknown): WireTranscriptReceipt | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const receipt = value as Record<string, unknown>;
  const format = receipt['format'];
  const epoch = receipt['epoch'];
  const state = receipt['state'];
  const trusted = receipt['trusted'];
  if ((format !== 1 && format !== 2) || typeof epoch !== 'string' || epoch.length === 0 ||
      (state !== 'open' && state !== 'sealed') || typeof trusted !== 'boolean') return undefined;
  const reanchor = receipt['reanchor'];
  if (reanchor !== undefined && (reanchor !== true || state !== 'sealed' || trusted)) return undefined;
  const wire = receipt['wire'];
  if (state === 'open') return wire === undefined ? { format, epoch, state, trusted } : undefined;
  if (wire === null || typeof wire !== 'object' || Array.isArray(wire)) return undefined;
  const identity = wire as Record<string, unknown>;
  const size = identity['size'];
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return undefined;
  if (format === 1) {
    const sha256 = identity['sha256'];
    if (!isSha256Hex(sha256)) return undefined;
    return { format, epoch, state, trusted, reanchor, wire: { size, sha256 } };
  }
  return { format, epoch, state, trusted, reanchor, wire: { size } };
}

/** Resumable digest of a wire byte prefix; `hash` is owned by the state and never finalized. */
export interface WireDigestState {
  readonly hash: Hash;
  readonly size: number;
  readonly lines: number;
  readonly endsWithNewline: boolean;
}

/** Digest of an empty prefix. */
export function emptyWireDigestState(): WireDigestState {
  return { hash: createHash('sha256'), size: 0, lines: 0, endsWithNewline: false };
}

/** Extends a copy of `state` with `chunks`; the input state stays reusable. */
export async function extendWireDigest(state: WireDigestState, chunks: AsyncIterable<Uint8Array>): Promise<WireDigestState> {
  const hash = state.hash.copy();
  let { size, lines, endsWithNewline } = state;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (!Number.isSafeInteger(size)) throw new Error('wire transcript exceeds safe byte length');
    hash.update(chunk);
    for (let offset = chunk.indexOf(0x0a); offset !== -1; offset = chunk.indexOf(0x0a, offset + 1)) {
      lines += 1;
    }
    if (chunk.byteLength > 0) endsWithNewline = chunk.at(-1) === 0x0a;
  }
  return { hash, size, lines, endsWithNewline };
}

/** Final digest values of a resumable state without consuming it. */
export function wireDigestOf(state: WireDigestState): {
  size: number; sha256: string; lines: number; endsWithNewline: boolean;
} {
  return { size: state.size, sha256: state.hash.copy().digest('hex'), lines: state.lines, endsWithNewline: state.endsWithNewline };
}

export async function digestWireBytes(chunks: AsyncIterable<Uint8Array>): Promise<{
  size: number; sha256: string; lines: number; endsWithNewline: boolean;
}> {
  return wireDigestOf(await extendWireDigest(emptyWireDigestState(), chunks));
}
