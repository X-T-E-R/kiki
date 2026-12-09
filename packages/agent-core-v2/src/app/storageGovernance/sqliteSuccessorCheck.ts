import { lstat, open } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'pathe';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

/** Readiness verdict returned when validating a retired storage root's SQLite successor database. */
export interface SqliteSuccessorCheckResult {
  readonly ready: boolean;
  readonly reason?: string;
}

/** Validates that a SQLite successor database exists, has a valid SQLite header, passes `PRAGMA quick_check`, and contains at least one table. */
export async function checkSqliteSuccessorReady(
  homeDir: string,
  successorRelativePath: string,
  signal?: AbortSignal,
): Promise<SqliteSuccessorCheckResult> {
  signal?.throwIfAborted();
  const fullPath = join(homeDir, successorRelativePath);
  const info = await lstat(fullPath).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink() || !info.isFile()) {
    return { ready: false, reason: 'successor_missing' };
  }
  if (info.size < 100) {
    return { ready: false, reason: 'successor_too_small' };
  }
  const handle = await open(fullPath, 'r').catch(() => undefined);
  if (handle === undefined) {
    return { ready: false, reason: 'successor_unreadable' };
  }
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    if (bytesRead !== 16 || !header.equals(SQLITE_MAGIC)) {
      return { ready: false, reason: 'successor_invalid_sqlite_header' };
    }
  } finally {
    await handle.close();
  }
  signal?.throwIfAborted();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(fullPath, { readOnly: true });
    const checkRow = db.prepare('PRAGMA quick_check').get() as { readonly quick_check?: string } | undefined;
    if (checkRow?.quick_check !== 'ok') {
      return { ready: false, reason: 'successor_quick_check_failed' };
    }
    const tablesRow = db
      .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'")
      .get() as { readonly count?: number } | undefined;
    if (typeof tablesRow?.count !== 'number' || tablesRow.count < 1) {
      return { ready: false, reason: 'successor_schema_empty' };
    }
    return { ready: true };
  } catch {
    return { ready: false, reason: 'successor_sqlite_unreadable' };
  } finally {
    db?.close();
  }
}
