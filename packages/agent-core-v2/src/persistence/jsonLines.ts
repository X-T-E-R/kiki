const encoder = new TextEncoder();
const CHUNK_BYTES = 1 << 20;

function concatByteParts(parts: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined;
}

export function* encodeJsonLines(records: Iterable<unknown>): Generator<Uint8Array> {
  let parts: Uint8Array[] = [];
  let bufferedBytes = 0;
  for (const record of records) {
    const lineBytes = encoder.encode(`${JSON.stringify(record)}\n`);
    if (bufferedBytes > 0 && bufferedBytes + lineBytes.byteLength > CHUNK_BYTES) {
      yield concatByteParts(parts, bufferedBytes);
      parts = [];
      bufferedBytes = 0;
    }
    if (lineBytes.byteLength >= CHUNK_BYTES) {
      for (let offset = 0; offset < lineBytes.byteLength; offset += CHUNK_BYTES) {
        yield lineBytes.subarray(offset, Math.min(lineBytes.byteLength, offset + CHUNK_BYTES));
      }
      continue;
    }
    parts.push(lineBytes);
    bufferedBytes += lineBytes.byteLength;
  }
  if (bufferedBytes > 0) {
    yield concatByteParts(parts, bufferedBytes);
  }
}

export async function* encodeJsonLinesAsync(records: AsyncIterable<unknown>): AsyncGenerator<Uint8Array> {
  let parts: Uint8Array[] = [];
  let bufferedBytes = 0;
  for await (const record of records) {
    const lineBytes = encoder.encode(`${JSON.stringify(record)}\n`);
    if (bufferedBytes > 0 && bufferedBytes + lineBytes.byteLength > CHUNK_BYTES) {
      yield concatByteParts(parts, bufferedBytes);
      parts = [];
      bufferedBytes = 0;
    }
    if (lineBytes.byteLength >= CHUNK_BYTES) {
      for (let offset = 0; offset < lineBytes.byteLength; offset += CHUNK_BYTES) {
        yield lineBytes.subarray(offset, Math.min(lineBytes.byteLength, offset + CHUNK_BYTES));
      }
      continue;
    }
    parts.push(lineBytes);
    bufferedBytes += lineBytes.byteLength;
  }
  if (bufferedBytes > 0) {
    yield concatByteParts(parts, bufferedBytes);
  }
}

export async function* readJsonLinesAsync<R>(
  chunks: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<R> {
  let pendingChunks: Uint8Array[] = [];
  let pendingBytes = 0;
  for await (const chunk of chunks) {
    signal?.throwIfAborted();
    let cursor = 0;
    if (pendingBytes > 0) {
      const firstNewline = chunk.indexOf(0x0a, 0);
      if (firstNewline === -1) {
        const tail = Buffer.from(chunk);
        pendingChunks.push(tail);
        pendingBytes += tail.byteLength;
        continue;
      }
      const head = chunk.subarray(0, firstNewline);
      pendingChunks.push(head);
      const merged = Buffer.concat(pendingChunks, pendingBytes + head.byteLength);
      pendingChunks = [];
      pendingBytes = 0;
      cursor = firstNewline + 1;
      const trimEnd = merged.byteLength > 0 && merged[merged.byteLength - 1] === 0x0d
        ? merged.byteLength - 1
        : merged.byteLength;
      if (trimEnd > 0) {
        try {
          yield JSON.parse(merged.toString('utf8', 0, trimEnd)) as R;
        } catch {
          return;
        }
      }
    }
    let newlineIndex = chunk.indexOf(0x0a, cursor);
    while (newlineIndex !== -1) {
      const trimEnd = newlineIndex > cursor && chunk[newlineIndex - 1] === 0x0d
        ? newlineIndex - 1
        : newlineIndex;
      const lineStart = cursor;
      cursor = newlineIndex + 1;
      if (trimEnd > lineStart) {
        const line = Buffer.from(chunk.buffer, chunk.byteOffset + lineStart, trimEnd - lineStart).toString('utf8');
        try {
          yield JSON.parse(line) as R;
        } catch {
          return;
        }
      }
      newlineIndex = chunk.indexOf(0x0a, cursor);
    }
    if (cursor < chunk.byteLength) {
      const tail = Buffer.from(chunk.subarray(cursor));
      pendingChunks.push(tail);
      pendingBytes += tail.byteLength;
    }
  }
  if (pendingBytes > 0) {
    signal?.throwIfAborted();
    const merged = pendingChunks.length === 1
      ? Buffer.from(pendingChunks[0]!.buffer, pendingChunks[0]!.byteOffset, pendingChunks[0]!.byteLength)
      : Buffer.concat(pendingChunks, pendingBytes);
    const raw = merged.toString('utf8');
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.length > 0) {
      try {
        yield JSON.parse(line) as R;
      } catch {
        return;
      }
    }
  }
}
