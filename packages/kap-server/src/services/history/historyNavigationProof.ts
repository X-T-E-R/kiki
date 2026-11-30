import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';

import { openLogicalWire, type LogicalWire } from './logicalWireRead';

const PROOF_BYTES = 64 << 10;
const PREFIX_WITNESS_BYTES = 4096;

export interface HistoryNavigationProof {
  readonly identity: string;
  readonly size: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly head: string;
  readonly tail: string;
}

export interface HistoryNavigationProofWithPrefix {
  readonly proof: HistoryNavigationProof;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeMs: bigint;
  readonly mtimeMs: bigint;
  readonly headPrefixSha256: string;
  readonly boundaryOffset: number;
  readonly boundarySha256: string;
  readonly completeTailOffset?: number;
}

function completeTailOffsetOf(bytes: Uint8Array, boundaryOffset: number, through: number): number | undefined {
  if (bytes.byteLength === 0) return boundaryOffset;
  if (bytes[bytes.byteLength - 1] === 0x0a) return through;
  const view = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lastNewline = view.lastIndexOf(0x0a);
  if (lastNewline >= 0) return boundaryOffset + lastNewline + 1;
  return boundaryOffset === 0 ? 0 : undefined;
}

/**
 * Computes both the 64 KiB navigation proof and the 4 KiB prefix witness hashes
 * from a single bounded read of `[0, min(through, 64 KiB))` and `[max(0, through - 64 KiB), through)`.
 */
export async function historyNavigationProofWithPrefix(
  path: string,
  through: number,
  signal?: AbortSignal,
  existingWire?: LogicalWire,
): Promise<HistoryNavigationProofWithPrefix> {
  signal?.throwIfAborted();
  const before = await stat(path, { bigint: true });
  const identity = `${before.dev}:${before.ino}:${before.birthtimeNs}`;
  let opened: LogicalWire | undefined = existingWire;
  const ownsWire = existingWire === undefined;
  const boundaryOffset = Math.max(0, through - PREFIX_WITNESS_BYTES);
  const sample = async (): Promise<{
    head: string;
    tail: string;
    headPrefixSha256: string;
    boundarySha256: string;
    completeTailOffset?: number;
  }> => {
    if (through === 0) {
      const emptyHash = createHash('sha256').update(new Uint8Array()).digest('hex');
      return {
        head: emptyHash,
        tail: emptyHash,
        headPrefixSha256: '',
        boundarySha256: '',
        completeTailOffset: 0,
      };
    }
    const size = Math.min(through, PROOF_BYTES);
    const tailStart = Math.max(0, through - PROOF_BYTES);
    const read = async (position: number, length: number): Promise<Uint8Array> => {
      signal?.throwIfAborted();
      const bytes = length === 0 ? new Uint8Array() : await opened!.readAt(position, length);
      signal?.throwIfAborted();
      if (bytes.byteLength !== length) throw new Error('history_source_changed');
      return bytes;
    };
    const shared = through <= PROOF_BYTES * 2 ? await read(0, through) : undefined;
    const headBytes = shared?.subarray(0, size) ?? await read(0, size);
    const tailBytes = tailStart === 0 ? headBytes : shared?.subarray(tailStart) ?? await read(tailStart, size);
    const head = createHash('sha256').update(headBytes).digest('hex');
    const tail = tailStart === 0 ? head : createHash('sha256').update(tailBytes).digest('hex');
    const prefixLen = Math.min(through, PREFIX_WITNESS_BYTES);
    const headPrefixBytes = headBytes.subarray(0, prefixLen);
    const headPrefixSha256 = prefixLen === headBytes.byteLength
      ? head
      : createHash('sha256').update(headPrefixBytes).digest('hex');
    const boundaryLen = through - boundaryOffset;
    const boundaryBytes = tailBytes.subarray(tailBytes.byteLength - boundaryLen);
    const boundarySha256 = boundaryOffset === 0 && boundaryLen === prefixLen
      ? headPrefixSha256
      : boundaryLen === tailBytes.byteLength
        ? tail
        : createHash('sha256').update(boundaryBytes).digest('hex');
    return {
      head,
      tail,
      headPrefixSha256,
      boundarySha256,
      completeTailOffset: completeTailOffsetOf(boundaryBytes, boundaryOffset, through),
    };
  };
  const unchangedOrAppended = (info: typeof before, previous: typeof before): void => {
    if (!info.isFile() || `${info.dev}:${info.ino}:${info.birthtimeNs}` !== identity || info.size < previous.size ||
        info.size === previous.size && (info.mtimeNs !== previous.mtimeNs || info.ctimeNs !== previous.ctimeNs)) {
      throw new Error('history_source_changed');
    }
  };
  try {
    opened ??= await openLogicalWire(path, signal);
    if (!before.isFile() || opened === undefined || !Number.isSafeInteger(through) || through < 0 ||
        BigInt(through) > before.size || through > opened.size) {
      throw new Error('history_source_changed');
    }
    unchangedOrAppended(await stat(path, { bigint: true }), before);
    const sampled = await sample();
    const after = await stat(path, { bigint: true });
    unchangedOrAppended(after, before);
    if (after.size > before.size) {
      const current = await sample();
      if (current.head !== sampled.head || current.tail !== sampled.tail) {
        throw new Error('history_source_changed');
      }
      unchangedOrAppended(await stat(path, { bigint: true }), after);
    }
    signal?.throwIfAborted();
    return {
      proof: {
        identity,
        size: Number(before.size),
        mtimeNs: String(before.mtimeNs),
        ctimeNs: String(before.ctimeNs),
        head: sampled.head,
        tail: sampled.tail,
      },
      dev: before.dev,
      ino: before.ino,
      birthtimeMs: before.birthtimeMs,
      mtimeMs: before.mtimeMs,
      headPrefixSha256: sampled.headPrefixSha256,
      boundaryOffset,
      boundarySha256: sampled.boundarySha256,
      completeTailOffset: sampled.completeTailOffset,
    };
  } finally { if (ownsWire) opened?.close(); }
}

/**
 * A bounded prefix witness for Kiki's own append-only wire writer. Recovery checks
 * file identity and modification times, and the first and last 64 KiB of the logical
 * journal through `through`. A sealed manifest supplies those bytes; without one they
 * are the file bytes. Growth during proof IO rechecks those samples without relabeling
 * the captured stat revision as latest. A same-size mtime or ctime change still fails.
 * Exact record digests are a separate check.
 */
export async function historyNavigationProof(
  path: string,
  through: number,
  signal?: AbortSignal,
  existingWire?: LogicalWire,
): Promise<HistoryNavigationProof> {
  return (await historyNavigationProofWithPrefix(path, through, signal, existingWire)).proof;
}

export function matchesNavigationProof(saved: HistoryNavigationProof, current: HistoryNavigationProof): boolean {
  return saved.identity === current.identity && saved.head === current.head && saved.tail === current.tail &&
    current.size >= saved.size &&
    (current.size > saved.size || current.mtimeNs === saved.mtimeNs && current.ctimeNs === saved.ctimeNs);
}
