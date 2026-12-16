import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, backup, type SQLInputValue } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';

import { MAILBOX_SQLITE_APPLICATION_ID as APPLICATION_ID, type LegacyDeliveryCursor, type MailboxOperation, type MailboxOwner, type MailboxRequest, type MailboxResponse, type MailboxRow } from '#/persistence/backends/sqliteMailbox/protocol';

import { mailboxRevision } from '#/persistence/backends/sqliteMailbox/revision';
import { RESOURCE_DEFAULTS } from '#/_base/node/resourceDefaults';
import { warnIfWorkerHeapLimit } from '#/_base/node/workerHeapPolicy';

warnIfWorkerHeapLimit(RESOURCE_DEFAULTS.workerHeapMb);
const port = parentPort;
if (port === null) throw new Error('Canonical mailbox requires a worker');
const configuration = workerData as { readonly database: string; readonly create: boolean; readonly readOnly?: boolean };
const DEFAULT_PURGE_EXPIRED_LIMIT = 1024;
const PERIODIC_PURGE_BATCH_INTERVAL = 64;
const PERIODIC_PURGE_LIMIT = 256;
let connection: DatabaseSync | undefined;
let findMessageByIdStmt: ReturnType<DatabaseSync['prepare']> | undefined;
let findActivityByIdentityStmt: ReturnType<DatabaseSync['prepare']> | undefined;
let ownerBatchCount = 0;
let cancellation: Int32Array | undefined;

function check(): void {
  if (cancellation !== undefined && Atomics.load(cancellation, 0) !== 0) throw new DOMException('Mailbox operation cancelled before commit', 'AbortError');
}

function rollbackQuietly(db: DatabaseSync): void {
  if (!db.isTransaction) return;
  try { db.exec('ROLLBACK'); } catch {}
}

function open(verifiedRevision?: string): DatabaseSync {
  if (connection !== undefined) return connection;
  if (!configuration.create && !existsSync(configuration.database)) throw new Error('Canonical mailbox database is missing; restore its consistent backup');
  if (configuration.create) mkdirSync(dirname(configuration.database), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(configuration.database, { readOnly: configuration.readOnly === true });
  try {
    db.exec('PRAGMA busy_timeout=100; PRAGMA foreign_keys=ON');
    if (configuration.readOnly === true) {
      const application = Number(db.prepare('PRAGMA application_id').get()!['application_id']);
      const version = Number(db.prepare('PRAGMA user_version').get()!['user_version']);
      if (application !== APPLICATION_ID || version !== 1) throw new Error('Unsupported canonical mailbox SQLite schema');
      db.exec('PRAGMA query_only=ON; PRAGMA cache_size=-8192');
      findMessageByIdStmt = db.prepare("SELECT key,json,expire_at FROM records WHERE kind='message' AND json_extract(json,'$.message.messageId')=? AND key>=? AND key<? LIMIT 1");
      findActivityByIdentityStmt = db.prepare("SELECT key,json,expire_at FROM records WHERE kind='activity' AND json_extract(json,'$.legacyIdentity')=? AND key>=? AND key<? LIMIT 1");
      connection = db;
      return db;
    }
    const initialApp = Number(db.prepare('PRAGMA application_id').get()!['application_id']);
    if (initialApp === 0 && db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get() === undefined) {
      db.exec('PRAGMA auto_vacuum=INCREMENTAL');
    }
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-8192; PRAGMA journal_size_limit=67108864');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (verifiedRevision !== undefined && mailboxRevision(configuration.database) !== verifiedRevision) {
        throw Object.assign(new Error('The verified canonical mailbox or WAL changed before acquiring the writer.'), { code: 'mailbox.migration_required' });
      }
      const application = Number(db.prepare('PRAGMA application_id').get()!['application_id']);
      const version = Number(db.prepare('PRAGMA user_version').get()!['user_version']);
      if ((application !== 0 && application !== APPLICATION_ID) || version > 1 || (!configuration.create && (application !== APPLICATION_ID || version !== 1))) throw new Error('Unsupported canonical mailbox SQLite schema');
      if (application === 0 && db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get() !== undefined) throw new Error('Unrecognized canonical mailbox database');
      db.exec(`
        CREATE TABLE IF NOT EXISTS records(key TEXT PRIMARY KEY COLLATE BINARY, json TEXT NOT NULL CHECK(json_valid(json)), expire_at INTEGER NOT NULL DEFAULT 0 CHECK(expire_at>=0),
          kind TEXT GENERATED ALWAYS AS (json_extract(json,'$.kind')) VIRTUAL,
          peer_group TEXT GENERATED ALWAYS AS (json_extract(json,'$.peerGroup')) VIRTUAL,
          peer_order TEXT GENERATED ALWAYS AS (json_extract(json,'$.peerOrder')) VIRTUAL) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS records_by_kind ON records(kind,key);
        CREATE INDEX IF NOT EXISTS records_pending_by_scope ON records(json_extract(json,'$.target.hostId'),json_extract(json,'$.target.workspaceId'),key)
          WHERE kind='target_meta' AND json_extract(json,'$.pendingCount')>0;
        CREATE INDEX IF NOT EXISTS records_by_peer ON records(peer_group,peer_order,key) WHERE kind='peer_index';
        CREATE INDEX IF NOT EXISTS records_by_expiry ON records(expire_at) WHERE expire_at>0;
        CREATE INDEX IF NOT EXISTS records_by_message ON records(json_extract(json,'$.message.messageId'),key) WHERE kind='message';
        CREATE INDEX IF NOT EXISTS records_by_legacy_activity ON records(json_extract(json,'$.legacyIdentity'),key) WHERE kind='activity';
        CREATE TABLE IF NOT EXISTS legacy_archive(source TEXT NOT NULL,key TEXT NOT NULL,json TEXT NOT NULL CHECK(json_valid(json)),expire_at INTEGER NOT NULL,PRIMARY KEY(source,key)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, json TEXT NOT NULL CHECK(json_valid(json))) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS imports(source TEXT PRIMARY KEY, after_key TEXT NOT NULL, items INTEGER NOT NULL, bytes INTEGER NOT NULL) WITHOUT ROWID;
        PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=1;`);
      db.exec('COMMIT');
    } catch (error) {
      rollbackQuietly(db);
      throw error;
    }
    findMessageByIdStmt = db.prepare("SELECT key,json,expire_at FROM records WHERE kind='message' AND json_extract(json,'$.message.messageId')=? AND key>=? AND key<? LIMIT 1");
    findActivityByIdentityStmt = db.prepare("SELECT key,json,expire_at FROM records WHERE kind='activity' AND json_extract(json,'$.legacyIdentity')=? AND key>=? AND key<? LIMIT 1");
    connection = db;
    return db;
  } catch (error) { db.close(); throw error; }
}

function transaction<T>(run: (db: DatabaseSync) => T): T {
  const db = open();
  check();
  db.exec('BEGIN IMMEDIATE');
  try { const result = run(db); check(); db.exec('COMMIT'); return result; }
  catch (error) { rollbackQuietly(db); throw error; }
}

function purgeExpiredRows(db: DatabaseSync, now: number, limit: number): number {
  const result = db.prepare('DELETE FROM records WHERE key IN (SELECT key FROM records WHERE expire_at>0 AND expire_at<=? LIMIT ?)').run(now, limit);
  return Number(result.changes);
}

function incrementalVacuumIfEnabled(db: DatabaseSync, pages: number): void {
  try {
    if (Number(db.prepare('PRAGMA auto_vacuum').get()!['auto_vacuum']) === 2) {
      db.exec(`PRAGMA incremental_vacuum(${pages})`);
    }
  } catch {}
}

function metadata(db: DatabaseSync, key: string): unknown {
  const row = db.prepare('SELECT json FROM metadata WHERE key=?').get(key);
  return row === undefined ? undefined : JSON.parse(String(row['json']));
}

function assertOwner(db: DatabaseSync, owner: MailboxOwner | undefined): void {
  if (owner === undefined) {
    if (metadata(db, 'authority') === 'sqlite') throw new Error('Import cannot write an active canonical mailbox');
    return;
  }
  const current = metadata(db, 'owner') as MailboxOwner | undefined;
  if (metadata(db, 'authority') !== 'sqlite' || current?.epoch !== owner.epoch || current.hostId !== owner.hostId) throw Object.assign(new Error('Canonical mailbox owner epoch is no longer active'), { code: 'runtime.owner_gone' });
}

function row(value: Record<string, SQLInputValue>): MailboxRow {
  const key = value['key'];
  const json = value['json'];
  if (typeof key !== 'string' || typeof json !== 'string') throw new Error('Canonical mailbox row is not text');
  return { key, value: JSON.parse(json), expireAt: Number(value['expire_at']) };
}

function archiveDigest(json: string): string { return createHash('sha256').update(json).digest('base64url'); }

function ensureLegacyOrder(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_delivery_order'").get() !== undefined) return;
  db.exec('CREATE TABLE legacy_delivery_order(source TEXT NOT NULL,target TEXT NOT NULL,seq INTEGER NOT NULL,key TEXT NOT NULL,PRIMARY KEY(source,target,seq,key)) WITHOUT ROWID');
  db.prepare(`INSERT OR IGNORE INTO legacy_delivery_order
    SELECT source,json_array(json_extract(json,'$.message.target.hostId'),json_extract(json,'$.message.target.workspaceId'),json_extract(json,'$.message.target.sessionId')),
      coalesce(json_extract(json,'$.message.targetSeq'),-1),key FROM legacy_archive
    WHERE json_extract(json,'$.kind')='delivery'`).run();
}

function verify(db: DatabaseSync): { readonly counts: Record<string, number>; readonly items: number; readonly bytes: number } {
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0]!['integrity_check'] !== 'ok') throw new Error(`Canonical mailbox integrity check failed: ${JSON.stringify(integrity)}`);
  const counts: Record<string, number> = {};
  let items = 0;
  let bytes = 0;
  const allowed = new Set(['target_meta', 'message', 'idempotency', 'activity', 'workspace_override', 'receipt', 'migration_marker', 'active_backend', 'peer_index', 'peer_index_marker']);
  const get = db.prepare('SELECT json FROM records WHERE key=?');
  for (const record of db.prepare('SELECT key,json,expire_at,kind FROM records ORDER BY key').iterate()) {
    check();
    const key = String(record['key']);
    const kind = String(record['kind']);
    if (!allowed.has(kind)) throw new Error(`Unknown canonical record kind at ${key}`);
    const value = JSON.parse(String(record['json'])) as Record<string, unknown>;
    counts[kind] = (counts[kind] ?? 0) + 1;
    items++;
    bytes += Buffer.byteLength(key) + Buffer.byteLength(String(record['json']));
    if (kind === 'peer_index') {
      const target = get.get(String(value['messageKey']));
      if (target === undefined || JSON.parse(String(target['json'])).kind !== 'message') throw new Error(`Dangling peer index at ${key}`);
    }
    if (kind === 'message') {
      const message = value['message'] as Record<string, unknown> | undefined;
      if (message === undefined || !Number.isSafeInteger(message['targetSeq']) || Number(message['targetSeq']) < 1 || typeof message['messageId'] !== 'string' || typeof value['idempotencyStorageKey'] !== 'string') throw new Error(`Invalid message at ${key}`);
    }
    if (kind === 'idempotency' && (Number(record['expire_at']) === 0 || Number(record['expire_at']) > Date.now())) {
      if (typeof value['messageKey'] !== 'string') throw new Error(`Invalid idempotency message reference at ${key}`);
      const target = get.get(value['messageKey']);
      if (target === undefined && !value['messageKey'].includes('/legacy-message/')) throw new Error(`Missing idempotency message at ${key}`);
      if (target !== undefined) {
        const delivery = JSON.parse(String(target['json'])) as Record<string, unknown>;
        const message = delivery['message'] as Record<string, unknown> | undefined;
        if (delivery['kind'] !== 'message' || delivery['idempotencyStorageKey'] !== key || message === undefined
          || value['payloadHash'] !== delivery['payloadHash'] || value['idempotencyKey'] !== message['idempotencyKey']
          || !isDeepStrictEqual(value['producer'], message['producer']) || !isDeepStrictEqual(value['target'], message['target'])
          || value['messageId'] !== undefined && value['messageId'] !== message['messageId']) throw new Error(`Idempotency reference does not match its message at ${key}`);
      }
    }
    if (kind === 'target_meta') {
      const partition = key.slice(0, -'/meta'.length);
      const pending = Number(db.prepare("SELECT count(*) AS n FROM records WHERE key>=? AND key<? AND kind='message' AND json_extract(json,'$.state') IN ('pending','delivering')").get(`${partition}/message/`, `${partition}/message0`)!['n']);
      const max = Number(db.prepare("SELECT coalesce(max(json_extract(json,'$.message.targetSeq')),0) AS n FROM records WHERE key>=? AND key<? AND kind='message'").get(`${partition}/message/`, `${partition}/message0`)!['n']);
      if (value['pendingCount'] !== pending || Number(value['nextMessageSeq']) <= max) throw new Error(`Mailbox metadata does not match messages at ${key}`);
    }
  }
  if (metadata(db, 'authority') === undefined) {
    const current = db.prepare('SELECT json,expire_at FROM records WHERE key=?');
    for (const archived of db.prepare("SELECT key,json,expire_at FROM legacy_archive WHERE source LIKE 'thread-mailbox-v3/%'").iterate()) {
      check();
      const key = String(archived['key']);
      const source = JSON.parse(String(archived['json'])) as Record<string, unknown>;
      if (source['kind'] === 'target_meta' || source['kind'] === 'workspace_override') continue;
      const found = current.get(key);
      if (found === undefined || Number(found['expire_at']) !== Number(archived['expire_at']) ||
        (typeof source['digest'] === 'string' ? archiveDigest(String(found['json'])) !== source['digest'] : String(found['json']) !== String(archived['json']))) {
        throw new Error(`Imported canonical record differs from its frozen source at ${key}`);
      }
    }
  }
  return { counts, items, bytes };
}

async function execute(operation: MailboxOperation): Promise<unknown> {
  check();
  if (operation.type === 'close') {
    findMessageByIdStmt = undefined;
    findActivityByIdentityStmt = undefined;
    connection?.close();
    connection = undefined;
    return undefined;
  }
  const db = open(operation.type === 'owner' ? operation.verifiedRevision : undefined);
  switch (operation.type) {
    case 'owner': return transaction((db) => {
      if (metadata(db, 'authority') !== 'sqlite') throw new Error('Mailbox migration has not published SQLite authority');
      const prior = metadata(db, 'owner') as MailboxOwner | undefined;
      if (prior !== undefined && (prior.epoch > operation.owner.epoch || prior.epoch === operation.owner.epoch && prior.hostId !== operation.owner.hostId)) throw Object.assign(new Error('Mailbox owner epoch is stale'), { code: 'runtime.owner_gone' });
      db.prepare('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json').run('owner', JSON.stringify(operation.owner));
      return undefined;
    });
    case 'get': {
      const get = db.prepare('SELECT json FROM records WHERE key=? AND (expire_at=0 OR expire_at>?)');
      const now = Date.now();
      return operation.keys.map((key) => { check(); const record = get.get(key, now); return record === undefined ? undefined : JSON.parse(String(record['json'])); });
    }
    case 'find_identity': {
      const statement = operation.field === 'messageId' ? findMessageByIdStmt! : findActivityByIdentityStmt!;
      const found = statement.get(operation.value, `${operation.partition}/`, `${operation.partition}0`);
      return found === undefined ? undefined : row(found);
    }
    case 'purge_expired': {
      const limit = Math.max(1, Math.min(operation.limit ?? DEFAULT_PURGE_EXPIRED_LIMIT, 4096));
      const deleted = transaction((connection) => {
        assertOwner(connection, operation.owner);
        return purgeExpiredRows(connection, Date.now(), limit);
      });
      if (deleted > 0) incrementalVacuumIfEnabled(db, 64);
      return deleted;
    }
    case 'batch': {
      let purged = 0;
      transaction((db) => {
        assertOwner(db, operation.owner);
        const put = db.prepare('INSERT INTO records(key,json,expire_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json,expire_at=excluded.expire_at');
        const putMissing = db.prepare('INSERT INTO records(key,json,expire_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING');
        const remove = db.prepare('DELETE FROM records WHERE key=?');
        const now = Date.now();
        for (const op of operation.ops) {
          check();
          if (op.op === 'del') remove.run(op.key);
          else {
            const expireAt = op.expireAt ?? (op.ttl === undefined ? 0 : now + Math.floor(op.ttl));
            if (!Number.isSafeInteger(expireAt) || expireAt < 0) throw new TypeError('Invalid absolute mailbox expiration');
            (op.onlyIfMissing === true ? putMissing : put).run(op.key, JSON.stringify(op.value), expireAt);
          }
        }
        if (operation.archive !== undefined) {
          const archive = db.prepare('INSERT INTO legacy_archive VALUES(?,?,?,?) ON CONFLICT(source,key) DO UPDATE SET json=excluded.json,expire_at=excluded.expire_at');
          const order = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_delivery_order'").get() === undefined ? undefined
            : db.prepare(`INSERT OR IGNORE INTO legacy_delivery_order
              SELECT source,json_array(json_extract(json,'$.message.target.hostId'),json_extract(json,'$.message.target.workspaceId'),json_extract(json,'$.message.target.sessionId')),
                coalesce(json_extract(json,'$.message.targetSeq'),-1),key FROM legacy_archive WHERE source=? AND key=?`);
          for (const item of operation.archive.rows) {
            check();
            const json = JSON.stringify(item.value);
            const retained = operation.archive.source.startsWith('thread-mailbox-v3/') ? JSON.stringify({ kind: item.value['kind'], digest: archiveDigest(json) }) : json;
            archive.run(operation.archive.source, item.key, retained, item.expireAt);
            if (order !== undefined && item.value['kind'] === 'delivery') order.run(operation.archive.source, item.key);
          }
        }
        if (operation.importCheckpoint !== undefined) {
          const point = operation.importCheckpoint;
          db.prepare('INSERT INTO imports VALUES(?,?,?,?) ON CONFLICT(source) DO UPDATE SET after_key=excluded.after_key,items=excluded.items,bytes=excluded.bytes').run(point.source, point.after, point.items, point.bytes);
        } else if (operation.ops.length > 0 && operation.owner !== undefined) {
          db.prepare('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json').run('hasNewWrites', 'true');
          ownerBatchCount += 1;
          if (ownerBatchCount % PERIODIC_PURGE_BATCH_INTERVAL === 0) {
            purged = purgeExpiredRows(db, now, PERIODIC_PURGE_LIMIT);
          }
        }
        return undefined;
      });
      if (purged > 0) incrementalVacuumIfEnabled(db, 32);
      return undefined;
    }
    case 'scan': {
      const values: SQLInputValue[] = [operation.prefix, `${operation.prefix}\uFFFF`, operation.after ?? '', Date.now()];
      let sql = 'SELECT key,json,expire_at FROM records WHERE key>=? AND key<? AND key>? AND (expire_at=0 OR expire_at>?)';
      if (operation.kind !== undefined) { sql += ' AND kind=?'; values.push(operation.kind); }
      values.push(operation.limit);
      return db.prepare(`${sql} ORDER BY key LIMIT ?`).all(...values).map(row);
    }
    case 'pending_targets': {
      const values: SQLInputValue[] = [operation.after ?? '', Date.now()];
      let sql = "SELECT key,json,expire_at FROM records WHERE kind='target_meta' AND key>? AND (expire_at=0 OR expire_at>?) AND json_extract(json,'$.pendingCount')>0";
      if (operation.scope !== undefined) {
        sql += " AND json_extract(json,'$.target.hostId')=? AND json_extract(json,'$.target.workspaceId')=?";
        values.push(operation.scope.hostId, operation.scope.workspaceId);
      }
      return db.prepare(`${sql} ORDER BY key LIMIT ?`).all(...values, operation.limit).map(row);
    }
    case 'peer': {
      const values: SQLInputValue[] = [operation.group, Date.now()];
      let sql = "SELECT key,json,expire_at FROM records WHERE kind='peer_index' AND peer_group=? AND (expire_at=0 OR expire_at>?)";
      if (operation.before !== undefined) { sql += ' AND peer_order<?'; values.push(operation.before); }
      values.push(operation.limit);
      return db.prepare(`${sql} ORDER BY peer_order DESC,key DESC LIMIT ?`).all(...values).map((record) => ({ ...row(record), orderValue: (JSON.parse(String(record['json'])) as { peerOrder: string }).peerOrder }));
    }
    case 'checkpoint': return db.prepare('SELECT after_key AS after,items,bytes FROM imports WHERE source=?').get(operation.source);
    case 'legacy_deliveries': {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_delivery_order'").get() === undefined) transaction((connection) => {
        assertOwner(connection, undefined);
        ensureLegacyOrder(connection);
      });
      const after = operation.after;
      const rows = db.prepare(`SELECT target,seq,key FROM legacy_delivery_order WHERE source=?
        AND (? IS NULL OR (target,seq,key)>(?,?,?)) ORDER BY target,seq,key LIMIT ?`).all(
        operation.source, after?.target ?? null, after?.target ?? '', after?.seq ?? 0, after?.key ?? '', operation.limit);
      return { rows: rows.map((entry) => ({ target: String(entry['target']), seq: Number(entry['seq']), key: String(entry['key']) } satisfies LegacyDeliveryCursor)) };
    }
    case 'discard_archive': {
      transaction((connection) => {
        if (operation.completedMigrationId === undefined) assertOwner(connection, undefined);
        else if (metadata(connection, 'authority') !== 'sqlite' || metadata(connection, 'migrationReady') !== operation.completedMigrationId || metadata(connection, 'hasNewWrites') !== true) {
          throw new Error('Only a completed mailbox migration with new SQLite writes can discard its old import archive');
        }
        connection.exec(`DROP TABLE IF EXISTS legacy_archive;
          CREATE TABLE legacy_archive(source TEXT NOT NULL,key TEXT NOT NULL,json TEXT NOT NULL CHECK(json_valid(json)),expire_at INTEGER NOT NULL,PRIMARY KEY(source,key)) WITHOUT ROWID;
          DROP TABLE IF EXISTS legacy_delivery_order`);
      });
      const free = (): number => Number(db.prepare('PRAGMA freelist_count').get()!['freelist_count']);
      if (Number(db.prepare('PRAGMA auto_vacuum').get()!['auto_vacuum']) === 2) {
        while (free() > 0) { check(); db.exec('PRAGMA incremental_vacuum(256)'); }
      } else if (operation.completedMigrationId !== undefined && free() > 0) { check(); db.exec('VACUUM'); }
      if (operation.completedMigrationId !== undefined) {
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!;
        if (Number(checkpoint['busy']) !== 0) throw new Error('SQLite archive cleanup cannot checkpoint while another reader holds the database');
      }
      return undefined;
    }
    case 'metadata': {
      if (operation.value === undefined) return metadata(db, operation.key);
      return transaction((db) => { db.prepare('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json').run(operation.key, JSON.stringify(operation.value)); });
    }
    case 'quick_check': return db.prepare('PRAGMA quick_check(1)').get()?.['quick_check'];
    case 'verify': return verify(db);
    case 'backup': {
      if (existsSync(operation.destination)) throw new Error('Mailbox backup destination already exists');
      mkdirSync(dirname(operation.destination), { recursive: true, mode: 0o700 });
      let pages = 0;
      await backup(db, operation.destination, { rate: 128, progress: ({ remainingPages, totalPages }) => { check(); pages = totalPages - remainingPages; return 128; } });
      check();
      const restored = new DatabaseSync(operation.destination, { readOnly: true });
      try { return { ...verify(restored), pages }; } finally { restored.close(); }
    }
  }
}

let chain = Promise.resolve();
port.on('message', (request: MailboxRequest) => {
  chain = chain.then(async () => {
    cancellation = request.cancellation === undefined ? undefined : new Int32Array(request.cancellation);
    try { port.postMessage({ id: request.id, result: await execute(request.operation) } satisfies MailboxResponse); }
    catch (error) {
      const cause = error as { message?: string; code?: string };
      port.postMessage({ id: request.id, error: { message: cause.message ?? String(error), code: cause.code, committed: request.operation.type === 'batch' ? false : undefined } } satisfies MailboxResponse);
    } finally { cancellation = undefined; }
    if (request.operation.type === 'close') port.close();
  });
});
