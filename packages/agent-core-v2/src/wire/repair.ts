import type { ILogService } from '#/_base/log/log';
import { extractErrorSummarySource, extractRedactedErrorSummary } from '#/app/telemetry/errorTelemetrySanitize';
import type { ITelemetryService } from '#/app/telemetry/telemetry';
import { openPinnedLogicalRead } from '#/persistence/coldSegmentLog';
import type {
  AppendLogTruncation,
  IAppendLogStore,
} from '#/persistence/interface/appendLogStore';
import { StorageError, StorageErrors, type IFileSystemStorageService } from '#/persistence/interface/storage';

export interface WireJournalRepairServices {
  readonly appendLog: IAppendLogStore;
  readonly storage: IFileSystemStorageService;
  readonly log: ILogService;
  readonly telemetry: ITelemetryService;
}

export const WIRE_JOURNAL_BACKUP_RETENTION = 5;

export function wireJournalBackupKey(key: string, generation = 0): string {
  return generation === 0 ? `${key}.bak` : `${key}.bak.${generation}`;
}

function wireJournalBackupGeneration(key: string, candidate: string): number | undefined {
  const base = wireJournalBackupKey(key);
  if (candidate === base) return 0;
  if (!candidate.startsWith(`${base}.`)) return undefined;
  const suffix = candidate.slice(base.length + 1);
  if (!/^[1-9]\d*$/.test(suffix)) return undefined;
  const generation = Number(suffix);
  return Number.isSafeInteger(generation) ? generation : undefined;
}

async function listWireJournalBackups(
  storage: IFileSystemStorageService,
  scope: string,
  key: string,
): Promise<number[]> {
  const generations: number[] = [];
  for (const candidate of await storage.list(scope, wireJournalBackupKey(key))) {
    const generation = wireJournalBackupGeneration(key, candidate);
    if (generation !== undefined) generations.push(generation);
  }
  return generations.toSorted((a, b) => a - b);
}

async function sameBytes(
  left: AsyncIterable<Uint8Array>,
  right: AsyncIterable<Uint8Array>,
): Promise<boolean> {
  const a = left[Symbol.asyncIterator]();
  const b = right[Symbol.asyncIterator]();
  let aChunk: Uint8Array = new Uint8Array(0);
  let bChunk: Uint8Array = new Uint8Array(0);
  let aDone = false;
  let bDone = false;
  try {
    for (;;) {
      if (aChunk.length === 0 && !aDone) {
        const next = await a.next();
        if (next.done) aDone = true;
        else aChunk = next.value;
        continue;
      }
      if (bChunk.length === 0 && !bDone) {
        const next = await b.next();
        if (next.done) bDone = true;
        else bChunk = next.value;
        continue;
      }
      if (aChunk.length === 0 || bChunk.length === 0) return aChunk.length === bChunk.length;
      const length = Math.min(aChunk.length, bChunk.length);
      for (let i = 0; i < length; i++) {
        if (aChunk[i] !== bChunk[i]) return false;
      }
      aChunk = aChunk.subarray(length);
      bChunk = bChunk.subarray(length);
    }
  } finally {
    await a.return?.();
    await b.return?.();
  }
}

async function pruneWireJournalBackups(
  storage: IFileSystemStorageService,
  scope: string,
  key: string,
  generations: readonly number[],
): Promise<void> {
  const excess = generations.length - WIRE_JOURNAL_BACKUP_RETENTION;
  for (const generation of generations.slice(0, Math.max(0, excess))) {
    await storage.delete(scope, wireJournalBackupKey(key, generation));
  }
}

export interface WireRepairRecordStream {
  readonly recordCount: number;
  stream(): AsyncIterable<unknown>;
}

function isWireRepairRecordStream(
  value: readonly unknown[] | WireRepairRecordStream,
): value is WireRepairRecordStream {
  return !Array.isArray(value);
}

function isPlainJsonObjectLine(line: string): boolean {
  const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (trimmed.length === 0) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** Returns true when at least one valid JSON object line exists after `lineNumber` in the logical journal. */
export async function hasValidRecordsAfterLine(
  storage: IFileSystemStorageService,
  scope: string,
  key: string,
  lineNumber: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const pinned = await openPinnedLogicalRead(storage, scope, key, signal);
  try {
    if (pinned.size === undefined || pinned.size === 0) return false;
    let currentLine = 0;
    let pending: Uint8Array[] = [];
    let pendingLen = 0;
    for await (const chunk of pinned.read(undefined, { signal })) {
      let cursor = 0;
      if (pendingLen > 0) {
        const nl = chunk.indexOf(0x0a, 0);
        if (nl === -1) {
          const tail = Buffer.from(chunk);
          pending.push(tail);
          pendingLen += tail.byteLength;
          continue;
        }
        const head = chunk.subarray(0, nl);
        pending.push(head);
        const merged = Buffer.concat(pending, pendingLen + head.byteLength);
        pending = [];
        pendingLen = 0;
        cursor = nl + 1;
        currentLine += 1;
        if (currentLine > lineNumber && isPlainJsonObjectLine(merged.toString('utf8'))) return true;
      }
      let nl = chunk.indexOf(0x0a, cursor);
      while (nl !== -1) {
        const lineBuf = Buffer.from(chunk.buffer, chunk.byteOffset + cursor, nl - cursor);
        cursor = nl + 1;
        currentLine += 1;
        if (currentLine > lineNumber && isPlainJsonObjectLine(lineBuf.toString('utf8'))) return true;
        nl = chunk.indexOf(0x0a, cursor);
      }
      if (cursor < chunk.byteLength) {
        const tail = Buffer.from(chunk.subarray(cursor));
        pending.push(tail);
        pendingLen += tail.byteLength;
      }
    }
    if (pendingLen > 0) {
      currentLine += 1;
      const merged = pending.length === 1 ? Buffer.from(pending[0]!) : Buffer.concat(pending, pendingLen);
      if (currentLine > lineNumber && isPlainJsonObjectLine(merged.toString('utf8'))) return true;
    }
    return false;
  } finally {
    pinned.close();
  }
}

export async function repairWireJournal(
  services: WireJournalRepairServices,
  scope: string,
  key: string,
  records: readonly unknown[] | WireRepairRecordStream,
  truncation: AppendLogTruncation,
): Promise<'repaired' | 'failed'> {
  const { appendLog, storage, log, telemetry } = services;
  const interior = truncation.interior === true
    || (truncation.reason === 'corrupted'
      && await hasValidRecordsAfterLine(storage, scope, key, truncation.lineNumber));
  if (interior) {
    throw new StorageError(
      StorageErrors.codes.STORAGE_CORRUPTED,
      `Refusing to truncate wire journal ${scope}/${key} at corrupted line ${truncation.lineNumber}: valid records follow`,
      {
        cause: truncation.cause,
        details: { scope, key, lineNumber: truncation.lineNumber, interior: true },
      },
    );
  }
  const recordCount = isWireRepairRecordStream(records) ? records.recordCount : records.length;
  let backupCreated = false;
  let outcome: 'repaired' | 'failed' = 'repaired';
  let droppedCount = 0;
  let repairError: unknown;
  let backupKey: string | undefined;
  let backupGenerations: number[] = [];
  try {
    const pinned = await openPinnedLogicalRead(storage, scope, key);
    try {
      if (pinned.size !== undefined) {
        const original = async function* () {
          let lines = 0;
          let hasContent = false;
          for await (const chunk of pinned.read()) {
            for (const byte of chunk) {
              if (byte === 0x0a) {
                lines++;
                hasContent = false;
              } else {
                hasContent = true;
              }
            }
            yield chunk;
          }
          droppedCount = Math.max(0, lines + Number(hasContent) - recordCount);
        };
        const existing = await listWireJournalBackups(storage, scope, key);
        const latest = existing.at(-1);
        const latestKey = latest === undefined ? undefined : wireJournalBackupKey(key, latest);
        if (
          latestKey !== undefined
          && (await storage.size(scope, latestKey)) === pinned.size
          && (await sameBytes(original(), storage.readStream(scope, latestKey)))
        ) {
          backupKey = latestKey;
        } else {
          const generation = latest === undefined ? 0 : latest + 1;
          backupKey = wireJournalBackupKey(key, generation);
          await storage.writeStream(scope, backupKey, original(), { atomic: true });
          backupCreated = true;
          backupGenerations = [...existing, generation];
        }
      }
    } finally {
      pinned.close();
    }
    if (!isWireRepairRecordStream(records)) {
      await appendLog.rewrite(scope, key, records);
    } else if (appendLog.rewriteStream !== undefined) {
      await appendLog.rewriteStream(scope, key, records.stream());
    } else {
      const collected: unknown[] = [];
      for await (const record of records.stream()) collected.push(record);
      await appendLog.rewrite(scope, key, collected);
    }
  } catch (error) {
    outcome = 'failed';
    repairError = error;
  }
  let pruneError: unknown;
  if (backupGenerations.length > WIRE_JOURNAL_BACKUP_RETENTION) {
    try {
      await pruneWireJournalBackups(storage, scope, key, backupGenerations);
    } catch (error) {
      pruneError = error;
    }
  }
  log.warn('corrupted wire journal truncated to its valid prefix', {
    scope,
    key,
    lineNumber: truncation.lineNumber,
    reason: truncation.reason,
    outcome,
    droppedCount,
    backupCreated,
    backupKey,
    error: repairError instanceof Error ? repairError.message : undefined,
    pruneError: pruneError instanceof Error ? pruneError.message : undefined,
  });
  const errorMessage =
    outcome === 'failed' && repairError !== undefined
      ? extractRedactedErrorSummary(extractErrorSummarySource(repairError) ?? '', 240)
      : undefined;
  telemetry.track2('wire_repair', {
    kind: truncation.reason,
    outcome,
    dropped_count: droppedCount,
    backup_created: backupCreated,
    ...(errorMessage === undefined ? {} : { error_message: errorMessage }),
  });
  return outcome;
}
