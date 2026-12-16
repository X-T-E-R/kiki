import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';

import { mailboxMigrationStatusSchema } from '@kiki/protocol/storage-migration';

import { HomeRuntimeError } from '#/app/runtimeHost/errors';
import type { MailboxMigrationSource, MailboxMigrationStatus } from '#/app/threadCommunication/mailboxMigration';
import { acquireFileLock } from '../node-fs/fileLock';
import { CanonicalMailboxDatabase } from './database';
import { verifyRuntimeMailbox } from './runtimeIntegrity';
import type { MailboxOwner } from './protocol';
import {
  assertMailboxStartupReady,
  assertMailboxStartupReadySync,
  authorityPath,
  checkLocalHome,
  fenceText,
  isValidMailboxAuthorityObject,
  mailboxDirectory,
  MAILBOX_SOURCE_NAMES,
  MAILBOX_SQLITE_DIRECTORY,
  migrationPath,
  migrationRequired,
  readMailboxStatusSync,
  recoveryPath,
  type MailboxAuthority,
  type SourceFile,
} from './startupReadiness';

export interface MigrationManifest {
  readonly version: 1;
  readonly status: MailboxMigrationStatus;
  readonly files: readonly SourceFile[];
  readonly copiedFiles: number;
  readonly importedSources: readonly string[];
  readonly fencedSources: readonly string[];
  readonly cutoverStarted?: boolean;
  readonly rollbackAuthority?: MailboxAuthority;
  readonly rolledBack?: boolean;
}

export {
  assertMailboxStartupReady,
  assertMailboxStartupReadySync,
  authorityPath,
  checkLocalHome,
  fenceText,
  mailboxDirectory,
  MAILBOX_SOURCE_NAMES,
  MAILBOX_SQLITE_DIRECTORY,
  migrationPath,
  migrationRequired,
  readMailboxStatusSync,
  recoveryPath,
  type MailboxAuthority,
  type SourceFile,
};

export function validateMigrationManifest(homeDir: string, manifest: MigrationManifest): void {
  const status = mailboxMigrationStatusSchema.safeParse(manifest.status);
  const id = status.success ? status.data.migrationId : undefined;
  const fail = (): never => { throw new Error('Unsupported or damaged mailbox migration checkpoint; keep the sources and use a compatible 0.5.x repair tool'); };
  if (!status.success || manifest.version !== 1 || status.data.homeDir !== homeDir || id === undefined || !/^[a-zA-Z0-9-]+$/.test(id)) fail();
  if (manifest.status.databasePath !== join(mailboxDirectory(homeDir), `mailbox-${id}.sqlite`) || manifest.status.backupPath !== undefined && manifest.status.backupPath !== join(recoveryPath(homeDir, id!), 'sources')) fail();
  if (manifest.status.sources.length !== MAILBOX_SOURCE_NAMES.length || MAILBOX_SOURCE_NAMES.some((name) => manifest.status.sources.filter((source) => source.name === name).length !== 1)) fail();
  if (!Array.isArray(manifest.files) || !Number.isSafeInteger(manifest.copiedFiles) || manifest.copiedFiles < 0 || manifest.copiedFiles > manifest.files.length || !Array.isArray(manifest.fencedSources) || manifest.fencedSources.some((source) => !MAILBOX_SOURCE_NAMES.includes(source as typeof MAILBOX_SOURCE_NAMES[number]))) fail();
  for (const file of manifest.files) {
    if (!MAILBOX_SOURCE_NAMES.includes(file.source) || typeof file.relative !== 'string' || isAbsolute(file.relative) || file.relative.split(/[\\/]/).includes('..') || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !Number.isFinite(file.mtimeMs)) fail();
  }
  if (manifest.rollbackAuthority !== undefined && (manifest.rollbackAuthority.migrationId !== id || manifest.rollbackAuthority.database !== `mailbox-${id}.sqlite` || manifest.rollbackAuthority.backend !== 'sqlite' || manifest.rollbackAuthority.version !== 1)) fail();
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

export async function saveJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value)}\n`); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, path);
  await syncDirectory(dirname(path));
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function pathKind(path: string): Promise<'missing' | 'file' | 'directory'> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw new Error(`Mailbox migration refuses a symbolic link or special file: ${path}`);
    return stat.isDirectory() ? 'directory' : 'file';
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error; }
}

export async function isFence(path: string, migrationId: string): Promise<boolean> {
  if (await pathKind(path) !== 'file') return false;
  return await readFile(path, 'utf8') === fenceText(migrationId);
}

export async function installMailboxFence(path: string, migrationId: string): Promise<void> {
  if (await isFence(path, migrationId)) return;
  const text = fenceText(migrationId);
  if (process.platform === 'android') {
    try {
      const handle = await open(path, 'wx', 0o600);
      try { await handle.writeFile(text); await handle.sync(); }
      catch (error) { await handle.close().catch(() => undefined); await unlink(path).catch(() => undefined); throw error; }
      await handle.close();
    } catch (error) {
      if (!await isFence(path, migrationId)) throw error;
    }
    await syncDirectory(dirname(path));
    return;
  }
  const temporary = `${path}.fence-${migrationId}-${randomUUID()}`;
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  try { await link(temporary, path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOSYS' || code === 'ENOTSUP') {
      try {
        const direct = await open(path, 'wx', 0o600);
        try { await direct.writeFile(text); await direct.sync(); }
        catch (writeError) { await direct.close().catch(() => undefined); await unlink(path).catch(() => undefined); throw writeError; }
        await direct.close();
      } catch (directError) {
        if (!await isFence(path, migrationId)) throw directError;
      }
    } else if (!await isFence(path, migrationId)) {
      throw error;
    }
  }
  await syncDirectory(dirname(path));
  await unlink(temporary);
}

export async function inspectSources(homeDir: string): Promise<readonly MailboxMigrationSource[]> {
  const sources: MailboxMigrationSource[] = [];
  for (const name of MAILBOX_SOURCE_NAMES) sources.push({ name, exists: await pathKind(join(homeDir, 'store', name)) === 'directory' });
  return sources;
}

export async function inventory(homeDir: string, sources: readonly MailboxMigrationSource[]): Promise<readonly SourceFile[]> {
  const result: SourceFile[] = [];
  for (const source of sources) {
    if (source.exists) result.push(...await inventorySource(join(homeDir, 'store', source.name), source.name));
  }
  return result;
}

export async function inventorySource(root: string, source: typeof MAILBOX_SOURCE_NAMES[number]): Promise<readonly SourceFile[]> {
  const result: SourceFile[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).toSorted()) {
      if (name === 'db.lock' || name.startsWith('db.lock.')) continue;
      const path = join(directory, name);
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) throw new Error(`Mailbox migration refuses a symbolic link or special file: ${path}`);
      if (stat.isDirectory()) await visit(path);
      else result.push({ source, relative: relative(root, path), bytes: stat.size, mtimeMs: stat.mtimeMs });
    }
  };
  await visit(root);
  return result;
}

export async function readMailboxAuthority(homeDir: string): Promise<MailboxAuthority | undefined> {
  const authority = await readJson<unknown>(authorityPath(homeDir));
  if (authority === undefined) return undefined;
  if (!isValidMailboxAuthorityObject(authority)) throw new HomeRuntimeError('mailbox.migration_required', 'Invalid canonical mailbox authority. Keep the mailbox files and restore a consistent backup.');
  for (const name of MAILBOX_SOURCE_NAMES) {
    if (!await isFence(join(homeDir, 'store', name), authority.migrationId)) throw new Error(`Canonical mailbox legacy fence is missing or changed: ${name}. Stop old Kiki versions and restore the fence before writing.`);
  }
  if (await pathKind(join(mailboxDirectory(homeDir), authority.database)) !== 'file') throw new Error('Canonical mailbox database is missing; restore its consistent SQLite backup before starting Kiki');
  return authority;
}

export async function openRuntimeMailbox<V>(homeDir: string, owner: MailboxOwner, assertOwner?: () => void): Promise<CanonicalMailboxDatabase<V>> {
  checkLocalHome(homeDir);
  let authority = await readMailboxAuthority(homeDir);
  const initializeFresh = async (): Promise<MailboxAuthority> => {
    const sources = await inspectSources(homeDir);
    await assertMailboxStartupReady(homeDir);
    await mkdir(mailboxDirectory(homeDir), { recursive: true, mode: 0o700 });
    const lock = await acquireFileLock(join(mailboxDirectory(homeDir), 'migration.lock'), { waitForMs: 0, owner: { kind: 'mailbox-migration' } });
    try {
      const existing = await readMailboxAuthority(homeDir);
      if (existing !== undefined) return existing;
      await assertMailboxStartupReady(homeDir);
      const id = randomUUID();
      const database = `mailbox-${id}.sqlite`;
      const db = new CanonicalMailboxDatabase<Record<string, unknown>>(join(mailboxDirectory(homeDir), database), true);
      const status: MailboxMigrationStatus = { schemaVersion: 1, homeDir, migrationId: id, authority: 'legacy', phase: 'switching', state: 'running', sources,
        progress: { items: 0, totalItems: 0, bytes: 0, totalBytes: 0 }, databasePath: db.database, canCancel: false, canRollback: false, minimumReaderVersion: '0.5.0', legacyImportRemovedVersion: '0.6.0' };
      try {
        await db.verify();
        await db.metadata('migrationReady', id);
        await db.metadata('peerHistoryComplete', true);
        await saveJson(migrationPath(homeDir), { version: 1, status, cutoverStarted: true, files: [], copiedFiles: 0, importedSources: [], fencedSources: [] } satisfies MigrationManifest);
        for (const name of MAILBOX_SOURCE_NAMES) await installMailboxFence(join(homeDir, 'store', name), id);
        await syncDirectory(join(homeDir, 'store'));
        await db.metadata('authority', 'sqlite');
        const created: MailboxAuthority = { version: 1, backend: 'sqlite', migrationId: id, database, publishedAt: Date.now() };
        await saveJson(authorityPath(homeDir), created);
        await saveJson(migrationPath(homeDir), { version: 1, status: { ...status, authority: 'sqlite', phase: 'complete', state: 'complete', canRollback: true }, files: [], copiedFiles: 0, importedSources: [], fencedSources: [...MAILBOX_SOURCE_NAMES] } satisfies MigrationManifest);
        return created;
      } finally { await db.close(); }
    } finally { await lock.release(); }
  };
  if (authority === undefined) {
    authority = await initializeFresh();
  }
  const dbPath = join(mailboxDirectory(homeDir), authority.database);
  const verifiedRevision = await verifyRuntimeMailbox(homeDir, dbPath);
  assertOwner?.();
  const db = new CanonicalMailboxDatabase<V>(dbPath);
  try {
    await db.claimOwner(owner, verifiedRevision);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
