import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import type { IndexDef, StagedWrite, WriteCondition, WriteOp } from '../../interface/queryStore.ts';
import type { ReadQuery, StoreOperation, StoreRequest, StoreResponse } from './protocol.ts';
// oxlint-disable-next-line import/extensions
import { getPath, matches, scalarKey, sortValue, totalSortKey } from './querySemantics.ts';
// oxlint-disable-next-line import/extensions
import { executeSidebarGroupMembers, executeSidebarPage, executeSidebarResolveUnits, type QueryPointReader } from './sidebarQueries.ts';

import { RESOURCE_DEFAULTS } from '#/_base/node/resourceDefaults';
import { warnIfWorkerHeapLimit } from '#/_base/node/workerHeapPolicy';
import {
  QUERY_STORE_MAX_VALUE_BYTES,
  QueryStoreValueTooLargeError,
} from '#/persistence/interface/queryStoreLimits';

warnIfWorkerHeapLimit(RESOURCE_DEFAULTS.workerHeapMb);
const port = parentPort;
if (port === null) throw new Error('Query store requires a worker');
const database = (workerData as { database: string }).database;
const APPLICATION_ID = 0x4b515331;
interface QueryConnection {
  readonly connection: DatabaseSync;
  readonly get: ReturnType<DatabaseSync['prepare']>;
  readonly getCheckpoint: ReturnType<DatabaseSync['prepare']>;
  readonly reader: QueryPointReader;
  readonly put: ReturnType<DatabaseSync['prepare']>;
  readonly remove: ReturnType<DatabaseSync['prepare']>;
  readonly clearColumns: ReturnType<DatabaseSync['prepare']>;
  readonly column: ReturnType<DatabaseSync['prepare']>;
}
let db: QueryConnection | undefined;
let cancellation: Int32Array | undefined;
const sortKindCache = new Map<string, boolean>();
let sortKindDataVersion: number | undefined;

function invalidateSortKindCache(collection?: string): void {
  if (collection === undefined) {
    sortKindCache.clear();
    sortKindDataVersion = undefined;
    return;
  }
  const prefix = `${collection}\0`;
  for (const key of sortKindCache.keys()) {
    if (key.startsWith(prefix)) sortKindCache.delete(key);
  }
}

function rollbackQuietly(connection: DatabaseSync): void {
  if (!connection.isTransaction) return;
  try { connection.exec('ROLLBACK'); } catch {}
}

function check(): void { if (cancellation !== undefined && Atomics.load(cancellation, 0) !== 0) throw new DOMException('Query store read cancelled', 'AbortError'); }
function quote(value: string): string { return `'${value.replaceAll("'", "''")}'`; }
function isSqliteCorruptionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { errcode?: unknown; errstr?: unknown; message?: unknown };
  if (typeof candidate.errcode === 'number') {
    const primary = candidate.errcode & 0xff;
    if (primary === 11 || primary === 26) return true;
  }
  if (typeof candidate.errstr === 'string' && /SQLITE_CORRUPT|SQLITE_NOTADB/i.test(candidate.errstr)) return true;
  if (typeof candidate.message === 'string' && /database disk image is malformed|file is not a database|malformed database schema|SQLITE_CORRUPT|SQLITE_NOTADB|Unsupported query-store SQLite schema|Unrecognized query-store SQLite database/i.test(candidate.message)) return true;
  return false;
}

function quarantineDatabaseSync(): void {
  if (db !== undefined) {
    try { db.connection.close(); } catch {}
    db = undefined;
  }
  invalidateSortKindCache();
  const stamp = Date.now();
  if (existsSync(database)) {
    try {
      renameSync(database, `${database}.corrupt-${stamp}`);
    } catch {
      rmSync(database, { force: true });
    }
  }
  rmSync(`${database}-wal`, { force: true });
  rmSync(`${database}-shm`, { force: true });
}

function readSchemaIdentity(connection: DatabaseSync): { readonly application: number; readonly version: number; readonly complete: boolean } {
  const hasUserObjects =
    connection.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get() !== undefined;
  const application = Number(connection.prepare('PRAGMA application_id').get()!['application_id']);
  const version = Number(connection.prepare('PRAGMA user_version').get()!['user_version']);
  if ((application !== 0 && application !== APPLICATION_ID) || version > 1) {
    throw new Error('Unsupported query-store SQLite schema');
  }
  if (application === 0 && hasUserObjects) {
    throw new Error('Unrecognized query-store SQLite database');
  }
  const complete = hasUserObjects && hasCompleteSchema(connection);
  return { application, version, complete };
}

function readSchemaIdentitySnapshot(connection: DatabaseSync): { readonly application: number; readonly version: number; readonly complete: boolean } {
  connection.exec('BEGIN DEFERRED');
  try {
    const state = readSchemaIdentity(connection);
    connection.exec('COMMIT');
    return state;
  } catch (error) {
    rollbackQuietly(connection);
    throw error;
  }
}

function hasCompleteSchema(connection: DatabaseSync): boolean {
  const rows = connection.prepare(
    "SELECT name FROM sqlite_master WHERE (type='table' AND name IN ('rows','columns','definitions')) OR (type='index' AND name IN ('columns_by_key','rows_checkpoint_cover'))",
  ).all();
  return rows.length === 5;
}

function openInternal(): DatabaseSync {
  if (db !== undefined) return db.connection;
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const connection = new DatabaseSync(database);
  try {
    connection.exec('PRAGMA busy_timeout=50; PRAGMA foreign_keys=ON');
    let initial: { readonly application: number; readonly version: number; readonly complete: boolean } | undefined;
    try {
      initial = readSchemaIdentitySnapshot(connection);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (error.message !== 'Unsupported query-store SQLite schema' &&
          error.message !== 'Unrecognized query-store SQLite database')
      ) {
        throw error;
      }
      initial = undefined;
    }
    if (initial !== undefined && initial.application === APPLICATION_ID) {
      const checkRow = connection.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown> | undefined;
      const checkValue = checkRow === undefined ? undefined : Object.values(checkRow)[0];
      if (checkValue !== 'ok') {
        throw new Error(`SQLITE_CORRUPT: ${typeof checkValue === 'string' ? checkValue : 'integrity check failed'}`);
      }
    }
    connection.function('kiki_value', { deterministic: true }, (json, path) => { check(); return scalarKey(getPath(JSON.parse(String(json)), String(path))); });
    connection.function('kiki_order', { deterministic: true }, (json, path) => { check(); return sortValue(getPath(JSON.parse(String(json)), String(path))); });
    connection.function('kiki_order_key', { deterministic: true }, (json, path) => { check(); return totalSortKey(getPath(JSON.parse(String(json)), String(path))); });
    if (initial === undefined || initial.application !== APPLICATION_ID || initial.version < 1 || !initial.complete) {
      connection.exec('BEGIN IMMEDIATE');
      const locked = readSchemaIdentity(connection);
      if (locked.application !== APPLICATION_ID || locked.version < 1 || !locked.complete) {
        connection.exec(`CREATE TABLE IF NOT EXISTS rows(collection TEXT NOT NULL, key BLOB NOT NULL, json TEXT NOT NULL CHECK(json_valid(json)), PRIMARY KEY(collection,key)) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS columns(collection TEXT NOT NULL, name TEXT NOT NULL, value REAL NOT NULL, key BLOB NOT NULL, PRIMARY KEY(collection,name,value,key), FOREIGN KEY(collection,key) REFERENCES rows(collection,key) ON DELETE CASCADE) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS columns_by_key ON columns(collection,key);
          CREATE TABLE IF NOT EXISTS definitions(id INTEGER PRIMARY KEY, collection TEXT NOT NULL, name TEXT NOT NULL, json TEXT NOT NULL, UNIQUE(collection,name));
          CREATE INDEX IF NOT EXISTS rows_checkpoint_cover ON rows(collection, key, json) WHERE collection='__checkpoint__';
          PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=1; COMMIT;`);
      } else {
        connection.exec('COMMIT');
      }
    }
    const journalMode = String(connection.prepare('PRAGMA journal_mode').get()?.['journal_mode'] ?? '').toLowerCase();
    if (journalMode !== 'wal') {
      connection.exec('PRAGMA journal_mode=WAL');
    }
    connection.exec('PRAGMA synchronous=NORMAL; PRAGMA cache_size=-8192; PRAGMA temp_store=FILE; PRAGMA journal_size_limit=67108864');
    const get = connection.prepare(
      `SELECT CASE WHEN length(CAST(json AS BLOB)) <= ${QUERY_STORE_MAX_VALUE_BYTES} THEN json ELSE NULL END AS json, length(CAST(json AS BLOB)) AS bytes FROM rows WHERE collection=? AND key=?`,
    );
    const getCheckpoint = connection.prepare(
      `SELECT CASE WHEN length(CAST(json AS BLOB)) <= ${QUERY_STORE_MAX_VALUE_BYTES} THEN json ELSE NULL END AS json, length(CAST(json AS BLOB)) AS bytes FROM rows INDEXED BY rows_checkpoint_cover WHERE collection='__checkpoint__' AND key=?`,
    );
    db = {
      connection,
      get,
      getCheckpoint,
      reader: {
        get: (collection, key) => collection === '__checkpoint__' ? getCheckpoint.get(key) : get.get(collection, key),
      },
      put: connection.prepare('INSERT INTO rows VALUES(?,?,?) ON CONFLICT(collection,key) DO UPDATE SET json=excluded.json'),
      remove: connection.prepare('DELETE FROM rows WHERE collection=? AND key=?'),
      clearColumns: connection.prepare('DELETE FROM columns WHERE collection=? AND key=?'),
      column: connection.prepare('INSERT INTO columns VALUES(?,?,?,?)'),
    };
    return connection;
  } catch (error) { rollbackQuietly(connection); connection.close(); throw error; }
}

function open(): DatabaseSync {
  try {
    return openInternal();
  } catch (error) {
    if (!isSqliteCorruptionError(error)) throw error;
    quarantineDatabaseSync();
    return openInternal();
  }
}

function transaction<T>(work: (connection: DatabaseSync) => T): T {
  const connection = open();
  connection.exec('BEGIN IMMEDIATE');
  try { const result = work(connection); connection.exec('COMMIT'); return result; }
  catch (error) { rollbackQuietly(connection); throw error; }
}

function batch(ops: readonly WriteOp[], conditions?: readonly WriteCondition[], staged?: StagedWrite): boolean {
  return transaction((connection) => {
    const { reader, put, remove, clearColumns, column } = db!;
    for (const condition of conditions ?? []) {
      const row = reader.get(condition.collection, Buffer.from(condition.key));
      if (row !== undefined && row['json'] === null) {
        throw new QueryStoreValueTooLargeError(condition.collection, Number(row['bytes']));
      }
      const current: unknown = row === undefined ? undefined : JSON.parse(String(row['json']));
      const expected: unknown = condition.value === undefined ? undefined : JSON.parse(JSON.stringify(condition.value));
      if (!isDeepStrictEqual(current, expected)) return false;
    }
    if (staged !== undefined) {
      if (staged.source === staged.collection) throw new Error('Staging source must differ from target');
      if (staged.replace) connection.prepare('DELETE FROM rows WHERE collection=?').run(staged.collection);
      connection.prepare('DELETE FROM columns WHERE collection=? AND key IN (SELECT key FROM rows WHERE collection=?)').run(staged.collection, staged.source);
      connection.prepare('INSERT INTO rows SELECT ?,key,json FROM rows WHERE collection=? ON CONFLICT(collection,key) DO UPDATE SET json=excluded.json').run(staged.collection, staged.source);
      connection.prepare('INSERT INTO columns SELECT ?,name,value,key FROM columns WHERE collection=?').run(staged.collection, staged.source);
      connection.prepare('DELETE FROM rows WHERE collection=?').run(staged.source);
      invalidateSortKindCache(staged.collection);
      invalidateSortKindCache(staged.source);
    }
    for (const op of ops) {
      invalidateSortKindCache(op.collection);
      const key = Buffer.from(op.key);
      if (op.kind === 'delete') { remove.run(op.collection, key); continue; }
      const json = JSON.stringify(op.value);
      if (json === undefined) throw new TypeError('Query store values must be JSON serializable');
      const byteLength = Buffer.byteLength(json, 'utf8');
      if (byteLength > QUERY_STORE_MAX_VALUE_BYTES) {
        throw new QueryStoreValueTooLargeError(op.collection, byteLength);
      }
      put.run(op.collection, key, json);
      clearColumns.run(op.collection, key);
      for (const [name, value] of Object.entries(op.columns ?? {})) {
        if (!Number.isFinite(value)) throw new TypeError('Ordered column values must be finite numbers');
        column.run(op.collection, name, value, key);
      }
    }
    return true;
  });
}

function ensureIndex(collection: string, definition: IndexDef): void {
  if (definition.kind === 'text') throw new Error('Query store is structural-only; text indexes belong to global search');
  transaction((connection) => {
    const previous = connection.prepare('SELECT id,json FROM definitions WHERE collection=? AND name=?').get(collection, definition.name);
    if (previous !== undefined) {
      if (!isDeepStrictEqual(JSON.parse(String(previous['json'])), definition)) throw new Error(`Query store index definition changed: ${definition.name}`);
      return;
    }
    const id = connection.prepare('INSERT INTO definitions(collection,name,json) VALUES(?,?,?)').run(collection, definition.name, JSON.stringify(definition)).lastInsertRowid;
    const fields = definition.kind === 'value' ? `kiki_value(json,${quote(definition.field)})` : `kiki_value(json,${quote(definition.groupBy)}),kiki_order(json,${quote(definition.orderBy)})`;
    connection.exec(`CREATE ${definition.kind === 'value' && definition.unique ? 'UNIQUE ' : ''}INDEX query_value_${id} ON rows(collection,${fields}${definition.kind === 'value' && definition.unique ? '' : ',key'}) WHERE collection=${quote(collection)}`);
  });
}

type IndexedPredicate =
  | { readonly field: string; readonly kind: 'eq'; readonly value: unknown }
  | { readonly field: string; readonly kind: 'in'; readonly values: readonly unknown[] };

const MAX_INDEXED_IN_VALUES = 500;

function isIndexableScalar(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof value);
}

function indexedPredicates(filter: Record<string, unknown> | undefined): IndexedPredicate[] {
  const result: IndexedPredicate[] = [];
  for (const [field, value] of Object.entries(filter ?? {})) {
    if (field === '$and' && Array.isArray(value)) for (const nested of value) result.push(...indexedPredicates(nested));
    else if (!field.startsWith('$')) {
      if (isIndexableScalar(value)) result.push({ field, kind: 'eq', value });
      else if (value !== null && typeof value === 'object' && Object.keys(value).length === 1) {
        if ('$eq' in value && isIndexableScalar(value.$eq)) {
          result.push({ field, kind: 'eq', value: value.$eq });
        } else if (
          '$in' in value &&
          Array.isArray(value.$in) &&
          value.$in.length <= MAX_INDEXED_IN_VALUES &&
          value.$in.every((item) => isIndexableScalar(item) && item !== undefined && item !== null)
        ) {
          result.push({ field, kind: 'in', values: value.$in });
        }
      }
    }
  }
  return result;
}

function selectValueIndex(
  connection: DatabaseSync,
  collection: string,
  predicates: readonly IndexedPredicate[],
): string | undefined {
  if (predicates.length === 0) return undefined;
  const fields = new Set(predicates.map((predicate) => predicate.field));
  const definitions = connection.prepare('SELECT id,json FROM definitions WHERE collection=? ORDER BY id ASC').all(collection);
  let fallback: string | undefined;
  for (const row of definitions) {
    const id = Number(row['id']);
    if (!Number.isSafeInteger(id)) continue;
    const definition = JSON.parse(String(row['json'])) as IndexDef;
    if (definition.kind !== 'value' || !fields.has(definition.field)) continue;
    const indexName = `query_value_${id}`;
    if (definition.unique) return indexName;
    fallback ??= indexName;
  }
  return fallback;
}

async function query(input: ReadQuery): Promise<{ items: unknown[]; nextCursor?: string }> {
  const connection = open();
  let mixed: boolean | undefined;
  if (input.sort !== undefined) {
    const dataVersion = Number(connection.prepare('PRAGMA data_version').get()!['data_version']);
    if (sortKindDataVersion !== dataVersion) {
      sortKindCache.clear();
      sortKindDataVersion = dataVersion;
    }
    const cacheKey = `${input.collection}\0${input.sort.field}`;
    mixed = sortKindCache.get(cacheKey);
    if (mixed === undefined) {
      connection.function('kiki_sort_kind', (json) => { check(); return typeof getPath(JSON.parse(String(json)), input.sort!.field); });
      const kinds = connection.prepare('SELECT DISTINCT kiki_sort_kind(r.json) AS kind FROM rows r WHERE r.collection=?').all(input.collection);
      mixed = kinds.some((row) => row['kind'] !== 'number' && row['kind'] !== 'string') || new Set(kinds.map((row) => row['kind'])).size > 1;
      sortKindCache.set(cacheKey, mixed);
    }
  }
  const signature = JSON.stringify([input.collection, input.filter, input.column, input.sort, input.columnOrder, mixed], (_key, value: unknown) => value instanceof RegExp ? ['regexp', value.source, value.flags] : value === undefined ? ['undefined'] : value);
  let position: { key: string; value?: number | string; offset?: number } | undefined;
  if (input.cursor !== undefined) {
    const cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as { v: number; signature: string; position: typeof position };
    if (cursor.v !== 1 || cursor.signature !== signature || cursor.position === undefined || typeof cursor.position.key !== 'string') throw new Error('Invalid SQLite query cursor');
    position = cursor.position;
  }
  const limit = input.limit;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) throw new RangeError('Query limit must be a nonnegative integer');
  const predicates = indexedPredicates(input.filter);
  if (predicates.some((predicate) => predicate.kind === 'in' && predicate.values.length === 0)) {
    return { items: [] };
  }
  const clauses = input.column === undefined ? [`r.collection=${quote(input.collection)}`] : ['r.collection=?'];
  const parameters: SQLInputValue[] = input.column === undefined ? [] : [input.collection];
  let from = 'rows r';
  let order = 'r.key ASC';
  let selected = `r.key,CASE WHEN length(CAST(r.json AS BLOB)) <= ${QUERY_STORE_MAX_VALUE_BYTES} THEN r.json ELSE NULL END AS json,length(CAST(r.json AS BLOB)) AS json_bytes`;
  let orderedValue: string | undefined;
  let descending = input.columnOrder === 'desc';
  if (input.column !== undefined) {
    from = 'columns c JOIN rows r ON r.collection=c.collection AND r.key=c.key';
    clauses.push('c.collection=?', 'c.name=?'); parameters.push(input.collection, input.column.name);
    const operators = { gt: '>', gte: '>=', lt: '<', lte: '<=' };
    for (const [bound, value] of Object.entries(input.column.bounds)) if (value !== undefined) {
      const operator = operators[bound as keyof typeof operators];
      if (operator === undefined || !Number.isFinite(value)) throw new TypeError('Invalid numeric column bound');
      clauses.push(`c.value ${operator} ?`); parameters.push(value);
    }
    if (input.columnOrder !== undefined) orderedValue = 'c.value';
  } else if (input.sort === undefined) {
    const valueIndex = selectValueIndex(connection, input.collection, predicates);
    if (valueIndex !== undefined) from = `rows r INDEXED BY ${valueIndex}`;
  }
  for (const predicate of predicates) {
    if (predicate.kind === 'eq') {
      clauses.push(`kiki_value(r.json,${quote(predicate.field)}) IS ?`);
      parameters.push(scalarKey(predicate.value));
    } else {
      clauses.push(`kiki_value(r.json,${quote(predicate.field)}) IN (${predicate.values.map(() => '?').join(',')})`);
      for (const value of predicate.values) parameters.push(scalarKey(value));
    }
  }
  if (input.sort !== undefined) {
    orderedValue = mixed ? `kiki_order_key(r.json,${quote(input.sort.field)})` : `kiki_order(r.json,${quote(input.sort.field)})`;
    descending = input.sort.dir === 'desc';
  }
  if (position !== undefined) {
    if (orderedValue !== undefined) { clauses.push(`(${orderedValue} ${descending ? '<' : '>'} ? OR (${orderedValue}=? AND r.key ${input.columnOrder === 'desc' && input.sort === undefined ? '<' : '>'} ?))`); parameters.push(position.value!, position.value!, Buffer.from(position.key, 'base64')); }
    else { clauses.push('r.key>?'); parameters.push(Buffer.from(position.key, 'base64')); }
  }
  if (orderedValue !== undefined) { order = `${orderedValue} ${descending ? 'DESC' : 'ASC'},r.key ${input.columnOrder === 'desc' && input.sort === undefined ? 'DESC' : 'ASC'}`; selected += `,${orderedValue} AS value`; }
  const iterator = connection.prepare(`SELECT ${selected} FROM ${from} WHERE ${clauses.join(' AND ')} ORDER BY ${order}`).iterate(...parameters);
  const rows: Array<{ key: Uint8Array; value?: number | string; doc: unknown }> = [];
  let visits = 0;
  try {
    for (const row of iterator) {
      check();
      if (row['json'] === null) {
        throw new QueryStoreValueTooLargeError(input.collection, Number(row['json_bytes']));
      }
      const doc: unknown = JSON.parse(String(row['json']));
      if (matches(doc, input.filter ?? {})) rows.push({ key: row['key'] as Uint8Array, value: row['value'] as number | string | undefined, doc });
      if (limit !== undefined && rows.length > limit) break;
      if (++visits % 256 === 0) await yieldToEventLoop();
    }
  } finally { iterator.return?.(); }
  check();
  const page = limit === undefined ? rows : rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = limit !== undefined && rows.length > limit && last !== undefined ? Buffer.from(JSON.stringify({ v: 1, signature, position: { key: Buffer.from(last.key).toString('base64'), value: last.value } })).toString('base64url') : undefined;
  return { items: page.map((row) => row.doc), nextCursor };
}

async function execute(operation: StoreOperation): Promise<unknown> {
  check();
  if (operation.type === 'close') { invalidateSortKindCache(); try { db?.connection.exec('PRAGMA wal_checkpoint(PASSIVE)'); } finally { try { db?.connection.close(); } finally { db = undefined; } } return undefined; }
  if (operation.type === 'batch') return batch(operation.ops, operation.conditions, operation.staged);
  if (operation.type === 'query') {
    const connection = open();
    connection.exec('BEGIN');
    try { const page = await query(operation.query); connection.exec('COMMIT'); return page; }
    catch (error) { rollbackQuietly(connection); throw error; }
  }
  if (operation.type === 'sidebarPage') {
    const connection = open();
    connection.exec('BEGIN');
    try { const page = await executeSidebarPage(connection, db!.reader, operation.query, check); connection.exec('COMMIT'); return page; }
    catch (error) { rollbackQuietly(connection); throw error; }
  }
  if (operation.type === 'sidebarGroupMembers') {
    const connection = open();
    connection.exec('BEGIN');
    try { const page = await executeSidebarGroupMembers(connection, db!.reader, operation.query, check); connection.exec('COMMIT'); return page; }
    catch (error) { rollbackQuietly(connection); throw error; }
  }
  if (operation.type === 'sidebarResolveUnits') {
    const connection = open();
    connection.exec('BEGIN');
    try { const result = await executeSidebarResolveUnits(connection, db!.reader, operation.query, check); connection.exec('COMMIT'); return result; }
    catch (error) { rollbackQuietly(connection); throw error; }
  }
  if (operation.type === 'index') return ensureIndex(operation.collection, operation.definition);
  if (operation.type === 'drop') return transaction((connection) => {
    const definitions = connection.prepare('SELECT id FROM definitions WHERE collection=?').all(operation.collection);
    for (const row of definitions) connection.exec(`DROP INDEX query_value_${Number(row['id'])}`);
    connection.prepare('DELETE FROM definitions WHERE collection=?').run(operation.collection);
    connection.prepare('DELETE FROM rows WHERE collection=?').run(operation.collection);
    invalidateSortKindCache(operation.collection);
  });
  const connection = open();
  if (operation.type === 'get') {
    const { reader } = db!;
    const rows: Array<[string, unknown]> = [];
    connection.exec('BEGIN');
    try {
      for (const key of operation.keys) {
        check();
        const row = reader.get(operation.collection, Buffer.from(key));
        if (row !== undefined) {
          const json = row['json'];
          if (json === null) {
            throw new QueryStoreValueTooLargeError(operation.collection, Number(row['bytes']));
          }
          if (typeof json !== 'string') {
            throw new TypeError(`Invalid query-store JSON payload in ${operation.collection}`);
          }
          rows.push([key, JSON.parse(json)]);
        }
      }
      connection.exec('COMMIT');
    } catch (error) { rollbackQuietly(connection); throw error; }
    return rows;
  }
  const keys: string[] = [];
  for (const row of connection.prepare('SELECT key FROM rows WHERE collection=? ORDER BY key').iterate(operation.collection)) { check(); keys.push(Buffer.from(row['key'] as Uint8Array).toString('utf8')); }
  return keys;
}

async function executeWithBusyRetry(operation: StoreOperation): Promise<unknown> {
  const deadline = Date.now() + 5000;
  let delay = 25;
  for (;;) {
    try { return await execute(operation); }
    catch (error) {
      if (isSqliteCorruptionError(error)) {
        quarantineDatabaseSync();
        throw error;
      }
      const code = Number((error as { errcode?: number }).errcode) & 255;
      if (code !== 5 && code !== 6 || Date.now() + delay > deadline) throw error;
      check();
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 250);
    }
  }
}

let lane = Promise.resolve();
port.on('message', (request: StoreRequest) => {
  const receivedAt = performance.now();
  lane = lane.then(async () => {
    const startedAt = performance.now();
    cancellation = request.cancellation === undefined ? undefined : new Int32Array(request.cancellation);
    let failed = false;
    let result: unknown;
    let failure: (Error & { code?: string; errcode?: number }) | undefined;
    try { result = await executeWithBusyRetry(request.operation); }
    catch (error) {
      failed = true;
      failure = error as Error & { code?: string; errcode?: number };
    }
    const timing = { waitMs: Math.max(0, startedAt - receivedAt), execMs: Math.max(0, performance.now() - startedAt) };
    const response: StoreResponse = !failed
      ? { id: request.id, result, timing }
      : {
          id: request.id,
          error: {
            message: failure!.message,
            code: failure!.name === 'AbortError' ? 'ABORT_ERR' : failure!.code,
            errcode: typeof failure!.errcode === 'number' ? failure!.errcode : undefined,
            committed: request.operation.type === 'batch' ? false : undefined,
          },
          timing,
        };
    cancellation = undefined;
    port.postMessage(response);
    if (request.operation.type === 'close') port.close();
  });
});
