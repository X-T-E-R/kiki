import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { NavigationAnchor, NavigationAnchorSequence, NavigationTurnSequence } from '@kiki/transcript/navigationSequence';

const statementCaches = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
const MAX_CACHED_STATEMENTS = 128;
const scopeCaches = new WeakMap<DatabaseSync, Map<string, number>>();

function toSqliteInt(value: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}

export function clearNavigationScopes(db: DatabaseSync): void { scopeCaches.delete(db); }

export function navigationScope(db: DatabaseSync, name: string, create = true): number {
  let cache = db.isTransaction ? scopeCaches.get(db) : undefined;
  if (db.isTransaction && cache === undefined) { cache = new Map(); scopeCaches.set(db, cache); }
  const cached = cache?.get(name);
  if (cached !== undefined) return cached;
  const lookup = navigationStatement(db, 'SELECT id FROM scopes WHERE name=?');
  let row = lookup.get(name) as { id: number } | undefined;
  if (row === undefined) {
    if (!create) return -1;
    const parts = name.split('\0');
    const projection = parts[0]?.startsWith('directory:') && parts.length >= 4 ? parts.shift()!.slice(10) : '';
    const [workspace = '', session = '', agent = ''] = parts;
    navigationStatement(db, 'INSERT OR IGNORE INTO scopes(name,projection,workspace,session,agent) VALUES(?,?,?,?,?)')
      .run(name, projection, workspace, session, agent);
    row = lookup.get(name) as { id: number };
  }
  if (cache !== undefined) {
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    cache.set(name, row.id);
  }
  return row.id;
}

export function navigationStatement(db: DatabaseSync, sql: string): StatementSync {
  let statements = statementCaches.get(db);
  if (statements === undefined) {
    statements = new Map();
    statementCaches.set(db, statements);
  }
  const existing = statements.get(sql);
  if (existing !== undefined) return existing;
  const statement = db.prepare(sql);
  if (statements.size >= MAX_CACHED_STATEMENTS) statements.delete(statements.keys().next().value!);
  statements.set(sql, statement);
  return statement;
}

/** A Map-compatible scalar store backed by the navigation sidecar's keyed state table. */
export class SqliteNavigationMap<V> extends Map<string, V> {
  constructor(private readonly db: DatabaseSync, private readonly scope: number,
    private readonly bucket: string) { super(); }

  override get(key: string): V | undefined {
    const row = navigationStatement(this.db, 'SELECT value FROM state WHERE scope=? AND bucket=? AND key=?')
      .get(this.scope, this.bucket, key) as { value: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.value) as V;
  }

  override has(key: string): boolean {
    return navigationStatement(this.db, 'SELECT 1 FROM state WHERE scope=? AND bucket=? AND key=?')
      .get(this.scope, this.bucket, key) !== undefined;
  }

  override set(key: string, value: V): this {
    navigationStatement(this.db, `INSERT INTO state(scope,bucket,key,value) VALUES(?,?,?,?)
      ON CONFLICT(scope,bucket,key) DO UPDATE SET value=excluded.value`)
      .run(this.scope, this.bucket, key, JSON.stringify(value));
    return this;
  }

  override delete(key: string): boolean {
    return navigationStatement(this.db, 'DELETE FROM state WHERE scope=? AND bucket=? AND key=?')
      .run(this.scope, this.bucket, key).changes > 0;
  }

  override clear(): void {
    navigationStatement(this.db, 'DELETE FROM state WHERE scope=? AND bucket=?').run(this.scope, this.bucket);
  }

  override get size(): number {
    const row = navigationStatement(this.db, 'SELECT COUNT(*) AS count FROM state WHERE scope=? AND bucket=?')
      .get(this.scope, this.bucket) as { count: number };
    return row.count;
  }

  override *entries(): MapIterator<[string, V]> {
    const rows = this.db.prepare('SELECT CAST(key AS BLOB) AS key,value FROM state WHERE scope=? AND bucket=? ORDER BY key')
      .iterate(this.scope, this.bucket) as IterableIterator<{ key: Uint8Array; value: string }>;
    for (const row of rows) yield [Buffer.from(row.key).toString('utf8'), JSON.parse(row.value) as V];
  }

  override *keys(): MapIterator<string> {
    for (const [key] of this.entries()) yield key;
  }

  override *values(): MapIterator<V> {
    for (const [, value] of this.entries()) yield value;
  }

  override [Symbol.iterator](): MapIterator<[string, V]> { return this.entries(); }

  override forEach(callbackfn: (value: V, key: string, map: Map<string, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this) callbackfn.call(thisArg, value, key, this);
  }
}

export class SqliteNavigationSet extends Set<string> {
  private readonly valuesByKey: SqliteNavigationMap<boolean>;
  constructor(db: DatabaseSync, scope: number, bucket: string) {
    super();
    this.valuesByKey = new SqliteNavigationMap<boolean>(db, scope, bucket);
  }
  override has(key: string): boolean { return this.valuesByKey.has(key); }
  override add(key: string): this { this.valuesByKey.set(key, true); return this; }
  override delete(key: string): boolean { return this.valuesByKey.delete(key); }
  override clear(): void { this.valuesByKey.clear(); }
  override get size(): number { return this.valuesByKey.size; }
  override *values(): SetIterator<string> { yield* this.valuesByKey.keys(); }
  override keys(): SetIterator<string> { return this.values(); }
  override *entries(): SetIterator<[string, string]> {
    for (const key of this.valuesByKey.keys()) yield [key, key];
  }
  override [Symbol.iterator](): SetIterator<string> { return this.values(); }
  override forEach(callbackfn: (value: string, value2: string, set: Set<string>) => void, thisArg?: unknown): void {
    for (const key of this) callbackfn.call(thisArg, key, key, this);
  }
}

/** Suffixes stay on disk as tombstones until their visibility effect is applied. */
export class SqliteNavigationTurnSequence implements NavigationTurnSequence {
  constructor(private readonly db: DatabaseSync, private readonly scope: number) {}
  get length(): number {
    return (navigationStatement(this.db, 'SELECT COUNT(*) AS n FROM turn_sequence WHERE scope=? AND active=1')
      .get(this.scope) as { n: number }).n;
  }
  push(id: string, startOrdinal: number): void {
    navigationStatement(this.db, `INSERT INTO turn_sequence(scope,seq,id,start_ordinal,active)
      VALUES(?,(SELECT COALESCE(MAX(seq),0)+1 FROM turn_sequence WHERE scope=?),?,?,1)`)
      .run(this.scope, this.scope, id, toSqliteInt(startOrdinal));
  }
  at(_index: -1): string | undefined {
    return (navigationStatement(this.db, 'SELECT id FROM turn_sequence WHERE scope=? AND active=1 ORDER BY seq DESC LIMIT 1')
      .get(this.scope) as { id: string } | undefined)?.id;
  }
  indexOf(id: string): number {
    const row = navigationStatement(this.db, 'SELECT seq FROM turn_sequence WHERE scope=? AND active=1 AND id=? ORDER BY seq DESC LIMIT 1')
      .get(this.scope, id) as { seq: number } | undefined;
    return row === undefined ? -1 : (navigationStatement(this.db, 'SELECT COUNT(*) AS n FROM turn_sequence WHERE scope=? AND active=1 AND seq<?')
      .get(this.scope, row.seq) as { n: number }).n;
  }
  findFromOrdinal(ordinal: number): number {
    const row = navigationStatement(this.db, `SELECT seq FROM turn_sequence WHERE scope=? AND active=1 AND start_ordinal>=?
      ORDER BY seq LIMIT 1`).get(this.scope, ordinal) as { seq: number } | undefined;
    return row === undefined ? -1 : (navigationStatement(this.db, 'SELECT COUNT(*) AS n FROM turn_sequence WHERE scope=? AND active=1 AND seq<?')
      .get(this.scope, row.seq) as { n: number }).n;
  }
  removeFrom(index: number): { sequenceRange?: readonly [number, number] } {
    const first = navigationStatement(this.db, `SELECT seq FROM turn_sequence WHERE scope=? AND active=1 ORDER BY seq LIMIT 1 OFFSET ?`)
      .get(this.scope, index) as { seq: number } | undefined;
    if (first === undefined) return {};
    const last = navigationStatement(this.db, 'SELECT MAX(seq) AS seq FROM turn_sequence WHERE scope=? AND active=1')
      .get(this.scope) as { seq: number };
    navigationStatement(this.db, 'UPDATE turn_sequence SET active=0 WHERE scope=? AND active=1 AND seq>=? AND seq<=?')
      .run(this.scope, first.seq, last.seq);
    return { sequenceRange: [first.seq, last.seq] };
  }
}

export class SqliteNavigationAnchorSequence implements NavigationAnchorSequence {
  constructor(private readonly db: DatabaseSync, private readonly scope: number) {}
  push(anchor: NavigationAnchor): void {
    navigationStatement(this.db, `INSERT INTO anchor_sequence(scope,seq,ordinal,turn_id,message_id,active)
      VALUES(?,(SELECT COALESCE(MAX(seq),0)+1 FROM anchor_sequence WHERE scope=?),?,?,?,1)`)
      .run(this.scope, this.scope, toSqliteInt(anchor.ordinal), anchor.turnId ?? null, anchor.messageId ?? null);
  }
  nthFromLast(count: number): NavigationAnchor | undefined {
    const row = navigationStatement(this.db, `SELECT ordinal,turn_id,message_id FROM anchor_sequence
      WHERE scope=? AND active=1 ORDER BY ordinal DESC,seq ASC LIMIT 1 OFFSET ?`)
      .get(this.scope, count - 1) as { ordinal: number; turn_id: string | null; message_id: string | null } | undefined;
    return row === undefined ? undefined : { ordinal: row.ordinal,
      turnId: row.turn_id ?? undefined, messageId: row.message_id ?? undefined };
  }
  hasTurn(turnId: string): boolean {
    return navigationStatement(this.db, 'SELECT 1 FROM anchor_sequence WHERE scope=? AND active=1 AND turn_id=? LIMIT 1')
      .get(this.scope, turnId) !== undefined;
  }
  discardFromOrdinal(ordinal: number): void {
    navigationStatement(this.db, 'UPDATE anchor_sequence SET active=0 WHERE scope=? AND active=1 AND ordinal>=?')
      .run(this.scope, ordinal);
  }
  discardRemovedTurns(range: readonly [number, number] | undefined, ids: readonly string[] | undefined): void {
    if (range !== undefined) {
      navigationStatement(this.db, `UPDATE anchor_sequence SET active=0 WHERE scope=? AND active=1 AND turn_id IN
        (SELECT id FROM turn_sequence WHERE scope=? AND seq>=? AND seq<=?)`)
        .run(this.scope, this.scope, range[0], range[1]);
    } else if (ids !== undefined) {
      for (const id of ids) navigationStatement(this.db, 'UPDATE anchor_sequence SET active=0 WHERE scope=? AND turn_id=?')
        .run(this.scope, id);
    }
  }
}
