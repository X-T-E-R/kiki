import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { HomeRuntimeError } from '#/app/runtimeHost/errors';
import { MAILBOX_SQLITE_APPLICATION_ID } from './protocol';

export const MAILBOX_SOURCE_NAMES = ['thread-mailbox-v3', 'thread-mailbox-v1', 'agent-collaboration-mailbox-v2'] as const;
export const MAILBOX_SQLITE_DIRECTORY = 'thread-mailbox-sqlite-v1';

export interface MailboxAuthority {
  readonly version: 1;
  readonly backend: 'sqlite';
  readonly migrationId: string;
  readonly database: string;
  readonly publishedAt: number;
}

export interface SourceFile {
  readonly source: typeof MAILBOX_SOURCE_NAMES[number];
  readonly relative: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

interface StartupMigrationManifest {
  readonly status?: { readonly phase?: string };
  readonly rollbackAuthority?: MailboxAuthority;
  readonly rolledBack?: boolean;
}

export function mailboxDirectory(homeDir: string): string { return join(resolve(homeDir), 'store', MAILBOX_SQLITE_DIRECTORY); }
export function authorityPath(homeDir: string): string { return join(mailboxDirectory(homeDir), 'authority.json'); }
export function migrationPath(homeDir: string): string { return join(mailboxDirectory(homeDir), 'migration.json'); }
export function recoveryPath(homeDir: string, migrationId: string): string { return join(mailboxDirectory(homeDir), 'recovery', migrationId); }
export function fenceText(migrationId: string): string { return `Kiki mailbox SQLite authority ${migrationId}\nUse Kiki 0.5.x or later. Do not remove this file or reopen the recovery copy for writing.\n`; }

export function checkLocalHome(homeDir: string): string {
  if (!isAbsolute(homeDir) || homeDir.startsWith('\\\\') || homeDir.startsWith('//')) throw new Error('Mailbox SQLite requires an absolute home on a local filesystem; network shares are not supported');
  return resolve(homeDir);
}

function readOptionalJsonSync<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new HomeRuntimeError('mailbox.migration_required', `Cannot read canonical mailbox state at ${path}. Keep the mailbox files and restore a consistent backup before starting Kiki.`, { cause: error });
  }
}

export function isValidMailboxAuthorityObject(value: unknown): value is MailboxAuthority {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const authority = value as Partial<MailboxAuthority>;
  return (
    authority.version === 1 &&
    authority.backend === 'sqlite' &&
    typeof authority.migrationId === 'string' &&
    /^[a-zA-Z0-9-]+$/.test(authority.migrationId) &&
    authority.database === `mailbox-${authority.migrationId}.sqlite`
  );
}

export async function assertMailboxStartupReady(homeDir: string): Promise<void> {
  assertMailboxStartupReadySync(homeDir);
}

export function assertMailboxStartupReadySync(homeDir: string): void {
  inspectMailboxStartup(homeDir, (database) => database);
}

export interface DeferredMailbox {
  readonly database: string;
  readonly bytes: number;
}

export function inspectRuntimeMailbox(homeDir: string, expected?: string): DeferredMailbox | undefined {
  let deferred: DeferredMailbox | undefined;
  const result = inspectMailboxStartup(homeDir, (database) => {
    if (expected !== undefined && database !== expected) throw migrationRequired(homeDir);
    return database;
  }, (target) => { deferred = target; });
  if (expected !== undefined && result === undefined) throw migrationRequired(homeDir);
  return deferred;
}

export function readMailboxStatusSync(homeDir: string): { hasNewWrites: boolean } | undefined {
  return inspectMailboxStartup(homeDir, (database) => {
    if (lstatSync(database + '-wal', { throwIfNoEntry: false })?.size) {
      if (!lstatSync(database + '-shm', { throwIfNoEntry: false })?.size) {
        throw new Error('Mailbox WAL needs its shared-memory index before status can read it without changing the database files.');
      }
      return database;
    }
    const uri = pathToFileURL(database);
    uri.searchParams.set('immutable', '1');
    return uri.href;
  });
}

function inspectMailboxStartup(homeDir: string, location: (database: string) => string, deferLarge?: (target: DeferredMailbox) => void): { hasNewWrites: boolean } | undefined {
  checkLocalHome(homeDir);
  const manifest = readOptionalJsonSync<StartupMigrationManifest>(migrationPath(homeDir));
  if (manifest !== undefined && (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest))) {
    throw new HomeRuntimeError('mailbox.migration_required', 'Invalid mailbox migration checkpoint. Keep the mailbox files and restore a consistent backup.');
  }
  if (manifest !== undefined && (manifest.rollbackAuthority !== undefined && manifest.rolledBack !== true || manifest.status?.phase === 'rolling_back')) {
    throw new HomeRuntimeError('mailbox.migration_required', `Mailbox rollback is incomplete. Review kiki storage status --home "${homeDir}", then finish kiki storage rollback --home "${homeDir}" before starting Kiki.`);
  }
  const authority = readOptionalJsonSync<unknown>(authorityPath(homeDir));
  if (authority !== undefined) {
    if (!isValidMailboxAuthorityObject(authority)) {
      throw new HomeRuntimeError('mailbox.migration_required', 'Invalid canonical mailbox authority. Keep the mailbox files and restore a consistent backup.');
    }
    for (const name of MAILBOX_SOURCE_NAMES) {
      const path = join(homeDir, 'store', name);
      try { if (!lstatSync(path).isFile() || readFileSync(path, 'utf8') !== fenceText(authority.migrationId)) throw migrationRequired(homeDir); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw migrationRequired(homeDir); throw error; }
    }
    const database = join(mailboxDirectory(homeDir), authority.database);
    try { if (!lstatSync(database).isFile()) throw migrationRequired(homeDir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw migrationRequired(homeDir); throw error; }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(location(database), { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100');
      const header = db.prepare('SELECT application_id, user_version FROM pragma_application_id, pragma_user_version').get();
      if (header?.['application_id'] !== MAILBOX_SQLITE_APPLICATION_ID || header['user_version'] !== 1) {
        throw new Error('Unsupported canonical mailbox SQLite schema');
      }
      const metadata = db.prepare("SELECT key, json FROM metadata WHERE key IN ('authority', 'hasNewWrites', 'migrationReady')").all();
      const authRow = metadata.find((row) => row['key'] === 'authority');
      if (authRow?.['json'] !== '"sqlite"') {
        throw new HomeRuntimeError('mailbox.migration_required', `Mailbox database authority is not active. Review kiki storage status --home "${homeDir}" and finish its recovery action before starting Kiki.`);
      }
      if (metadata.find((row) => row['key'] === 'migrationReady')?.['json'] !== JSON.stringify(authority.migrationId)) {
        throw new Error('Mailbox migration identity does not match its authority');
      }
      const size = db.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size').get();
      const bytes = Number(size?.['bytes']);
      if (deferLarge && bytes >= 16 * 1024 * 1024) {
        db.prepare('SELECT key, json, kind, expire_at, peer_group, peer_order FROM records LIMIT 1').get();
        deferLarge({ database, bytes });
      } else {
        const checkValue = db.prepare('PRAGMA quick_check(1)').get()?.['quick_check'];
        if (checkValue !== 'ok') {
          throw new Error(typeof checkValue === 'string' ? checkValue : 'Mailbox integrity check failed');
        }
      }
      return { hasNewWrites: metadata.some((row) => row['key'] === 'hasNewWrites' && row['json'] === 'true') };
    } catch (error) {
      if (error instanceof HomeRuntimeError) throw error;
      throw new HomeRuntimeError('mailbox.migration_required', `Cannot verify the canonical mailbox database at ${database}. Keep the database and its WAL and restore a consistent backup before starting Kiki.`, { cause: error });
    } finally {
      db?.close();
    }
  }
  for (const path of [migrationPath(homeDir), ...MAILBOX_SOURCE_NAMES.map((name) => join(homeDir, 'store', name))]) {
    try { lstatSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    throw migrationRequired(homeDir);
  }
  try {
    if (readdirSync(mailboxDirectory(homeDir)).some((name) => /^mailbox-.+\.sqlite(?:-wal|-shm)?$/.test(name))) {
      throw new HomeRuntimeError('mailbox.migration_required', 'Canonical mailbox database files exist without an authority. Keep them and restore a consistent backup.');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function migrationRequired(homeDir: string): HomeRuntimeError {
  return new HomeRuntimeError('mailbox.migration_required', `This home has legacy canonical mailbox data. Close all Kiki writers, then run: kiki storage migrate --home "${homeDir}". Kiki 0.6.0 requires migration with the latest 0.5.x tool; no empty mailbox was created.`);
}
