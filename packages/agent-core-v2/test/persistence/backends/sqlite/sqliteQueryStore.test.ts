import { mkdtemp, readdir, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { execFile, execFileSync, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import type { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { RESOURCE_DEFAULTS } from '#/_base/node/resourceDefaults';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ILogService } from '#/_base/log/log';
import {
  IQueryStore,
  QUERY_STORE_MAX_VALUE_BYTES,
  isQueryStoreValueTooLarge,
  type WriteOp,
} from '#/persistence/interface/queryStore';
import { QueryStoreWorker } from '#/persistence/backends/sqlite/host';
import { SqliteQueryStore, SQLITE_QUERY_STORE_SUBDIR, configureQueryStoreWorkerRuntime } from '#/persistence/backends/sqlite/sqliteQueryStore';
import { drainQueryStoreDisposals } from '#/persistence/queryStoreDisposals';
import { stubBootstrap } from '../../../app/bootstrap/stubs';
import { stubLog } from '../../../_base/log/stubs';

describe('SqliteQueryStore', () => {
  let home: string;
  const containers: TestInstantiationService[] = [];
  function open(): IQueryStore {
    const ix = new TestInstantiationService();
    containers.push(ix);
    ix.stub(IBootstrapService, stubBootstrap(home)); ix.stub(ILogService, stubLog());
    ix.set(IQueryStore, new SyncDescriptor(SqliteQueryStore));
    return ix.get(IQueryStore);
  }
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'sqlite-qs-')); });
  afterEach(async () => { for (const ix of containers.splice(0)) await ix.dispose(); await drainQueryStoreDisposals(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });

  it('persists CRUD, checkpoints and atomic rollback across reopen', async () => {
    const store = open();
    await store.put('a', 'x', { value: 1 }, { columns: { time: 10 } });
    await store.setCheckpoint('source', { seq: 3 });
    await expect(store.batch([
      { kind: 'put', collection: 'a', key: 'x', value: { value: 2 } },
      { kind: 'put', collection: 'a', key: 'bad', value: {}, columns: { time: Infinity } },
    ])).rejects.toThrow('finite');
    expect(await store.get('a', 'x')).toEqual({ value: 1 });
    expect(await store.get('a', 'bad')).toBeUndefined();
    await store.close();
    const peer = open();
    expect(await peer.get('a', 'x')).toEqual({ value: 1 });
    expect(await peer.getCheckpoint('source')).toEqual({ seq: 3 });
    expect(await readFile(join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR, 'index.sqlite')).then((bytes) => bytes.subarray(0, 16).toString())).toBe('SQLite format 3\0');
    await peer.delete('a', 'x'); expect(await peer.getMany('a', ['x', 'bad'])).toEqual(new Map());
  });

  it('preserves trigger rollback errors and keeps the connection usable', async () => {
    const store = open();
    await store.put('stable', 'existing', { value: 1 });
    const database = new DatabaseSync(join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR, 'index.sqlite'));
    try {
      database.exec(`CREATE TRIGGER automatic_rollback BEFORE INSERT ON rows WHEN NEW.collection='rollback-trigger' BEGIN SELECT RAISE(ROLLBACK, 'trigger forced rollback'); END;`);
      await expect(store.batch([
        { kind: 'put', collection: 'rolled-back', key: 'first', value: { value: 2 } },
        { kind: 'put', collection: 'rollback-trigger', key: 'failure', value: { value: 3 } },
      ])).rejects.toThrow('trigger forced rollback');
      expect(await store.get('rolled-back', 'first')).toBeUndefined();
      expect(await store.get('stable', 'existing')).toEqual({ value: 1 });
      await store.put('stable', 'after-rollback', { value: 4 });
      expect(await store.get('stable', 'after-rollback')).toEqual({ value: 4 });
    } finally { database.close(); }
  });

  it('applies collection before column bounds, filter, ordering and limit', async () => {
    const store = open();
    const ops: WriteOp[] = [];
    for (const collection of ['other', 'target']) for (let id = 0; id < 20; id++) ops.push({ kind: 'put', collection, key: String(id), value: { collection, id, eligible: id % 2 === 0 }, columns: { turnId: id } });
    await store.batch(ops);
    const result = await store.pageByColumn<{ collection: string; id: number }>('target', { column: 'turnId', dir: 'desc', bounds: { lt: 18 }, filter: { eligible: true }, limit: 3 });
    expect(result.items.map((row) => [row.collection, row.id])).toEqual([['target', 16], ['target', 14], ['target', 12]]);
    await store.dropCollection('other'); expect(await store.listKeys('other')).toEqual([]);
    expect(await store.listKeys('target')).toHaveLength(20);
  });

  it('keeps JSON missing/null, nested arrays, logical filters and stable sorting', async () => {
    const store = open();
    await store.batch([
      { kind: 'put', collection: 'a', key: '1', value: { id: 1, n: 3, value: null, nested: [{ name: 'alpha' }] } },
      { kind: 'put', collection: 'a', key: '2', value: { id: 2, n: 1, nested: [{ name: 'beta' }] } },
      { kind: 'put', collection: 'a', key: '3', value: { id: 3, n: 2, value: 0 } },
    ]);
    expect((await store.query('a').where({ value: null }).execute()).items).toHaveLength(1);
    expect((await store.query('a').where({ value: { $exists: false } }).execute()).items).toEqual([expect.objectContaining({ id: 2 })]);
    expect((await store.query('a').where({ value: { $eq: undefined } }).execute()).items).toEqual([expect.objectContaining({ id: 2 })]);
    expect((await store.query('a').where({ $or: [{ 'nested[0].name': 'alpha' }, { n: { $gte: 2 } }] }).orderBy('n').execute()).items).toEqual([expect.objectContaining({ id: 3 }), expect.objectContaining({ id: 1 })]);
    const first = await store.query<{ id: number }>('a').orderBy('n').limit(2).execute();
    expect(first.items.map((row) => row.id)).toEqual([2, 3]); expect(first.nextCursor).toBeDefined();
    expect((await store.query<{ id: number }>('a').orderBy('n').limit(2).cursor(first.nextCursor).execute()).items.map((row) => row.id)).toEqual([1]);
    await expect(store.query('a').limit(2).cursor('2').execute()).rejects.toThrow();
  });

  it('enforces value/compound definitions and rolls unique violations back', async () => {
    const store = open();
    await store.ensureIndex('a', { kind: 'value', name: 'unique', field: 'id', unique: true });
    await store.ensureIndex('a', { kind: 'compound', name: 'group', groupBy: 'group', orderBy: 'time' });
    await store.put('a', '1', { id: 'id', group: 'x', time: 1 });
    await expect(store.put('a', '2', { id: 'id', group: 'x', time: 2 })).rejects.toThrow('UNIQUE');
    expect(await store.get('a', '2')).toBeUndefined();
    await store.put('b', '2', { id: 'id' });
    await expect(store.ensureIndex('a', { kind: 'text', name: 'text' })).rejects.toThrow('structural');
    await store.recover!();
    expect((await store.query('a').where({ group: 'x' }).execute()).items).toHaveLength(1);
  });

  it('retires definitions and physical indexes across 84 session generations and reopen', async () => {
    const store = open();
    await store.put('other', 'preserved', { custom: { parent_session_id: 'parent' } });
    const database = new DatabaseSync(join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR, 'index.sqlite'), { readOnly: true });
    const counts = () => [database.prepare('SELECT count(*) AS n FROM definitions').get()!['n'],
      database.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='index' AND name GLOB 'query_value_*'").get()!['n']];
    try {
      for (let generation = 1; generation <= 84; generation++) {
        const collection = `session:v4:g${generation}`;
        await store.ensureIndex(collection, { kind: 'value', name: 'byParent', field: 'custom.parent_session_id' });
        await store.put(collection, 'child', { custom: { parent_session_id: 'parent' } });
        if (generation > 1) await store.dropCollection(`session:v4:g${generation - 1}`);
        expect(counts()).toEqual([1, 1]);
        expect(await store.query(collection).where({ 'custom.parent_session_id': 'parent' }).execute()).toMatchObject({ items: [{ custom: { parent_session_id: 'parent' } }] });
      }
      await store.dropCollection('session:v4:g84');
      expect(counts()).toEqual([0, 0]);
      await store.close();
      const reopened = open();
      expect(await reopened.get('other', 'preserved')).toEqual({ custom: { parent_session_id: 'parent' } });
      expect(counts()).toEqual([0, 0]);
    } finally { database.close(); }
  }, 20_000);

  it('reuses fixed statements through CAS, rollback, columns, staging and a new connection', async () => {
    const entry = new URL('../../../../src/persistence/backends/sqlite/entry.ts', import.meta.url);
    const wrapper = join(home, 'prepared-statements.mjs');
    const fixed = [
      `SELECT CASE WHEN length(CAST(json AS BLOB)) <= ${QUERY_STORE_MAX_VALUE_BYTES} THEN json ELSE NULL END AS json, length(CAST(json AS BLOB)) AS bytes FROM rows WHERE collection=? AND key=?`,
      'INSERT INTO rows VALUES(?,?,?) ON CONFLICT(collection,key) DO UPDATE SET json=excluded.json',
      'DELETE FROM rows WHERE collection=? AND key=?',
      'DELETE FROM columns WHERE collection=? AND key=?',
      'INSERT INTO columns VALUES(?,?,?,?)',
    ];
    await writeFile(wrapper, `
      import {DatabaseSync} from 'node:sqlite'; import {parentPort as port} from 'node:worker_threads';
      const fixed=new Set(${JSON.stringify(fixed)}), counts={};
      const prepare=DatabaseSync.prototype.prepare, post=port.postMessage.bind(port);
      DatabaseSync.prototype.prepare=function(sql) { if(fixed.has(sql)) counts[sql]=(counts[sql]??0)+1; return prepare.call(this,sql); };
      port.postMessage=response=>post({...response,prepared:counts});
      await import(${JSON.stringify(entry.href)});
    `);
    configureQueryStoreWorkerRuntime(wrapper);
    try {
      const store = open();
      await store.put('prepared', 'head', { revision: 0 });
      const host = Reflect.get(store, 'worker') as object;
      const thread = Reflect.get(host, 'worker') as Worker;
      let prepared: Record<string, number> = {};
      thread.on('message', (message: { prepared?: Record<string, number> }) => { if (message.prepared !== undefined) prepared = message.prepared; });
      await store.ensureIndex('prepared', { kind: 'value', name: 'byId', field: 'id', unique: true });
      for (let revision = 1; revision <= 3; revision++) {
        const ops: WriteOp[] = [
          { kind: 'put', collection: 'prepared', key: 'head', value: { revision } },
          { kind: 'put', collection: 'prepared', key: 'row', value: { id: 'row', time: revision }, columns: { time: revision } },
        ];
        expect(await store.batchIf!([{ collection: 'prepared', key: 'head', value: { revision: revision - 1 } }], ops)).toBe(true);
        expect(await store.batchIf!([{ collection: 'prepared', key: 'head', value: { revision: revision - 1 } }], ops)).toBe(false);
        expect((await store.pageByColumn('prepared', { column: 'time', bounds: { gte: revision }, limit: 10 })).items).toEqual([{ id: 'row', time: revision }]);
      }
      await expect(store.batch([
        { kind: 'delete', collection: 'prepared', key: 'row' },
        { kind: 'put', collection: 'prepared', key: 'bad', value: { id: 'bad' }, columns: { time: Infinity } },
      ])).rejects.toThrow('finite');
      expect(await store.get('prepared', 'row')).toEqual({ id: 'row', time: 3 });
      await store.put('prepared', 'row', { id: 'row', time: 4 });
      expect((await store.pageByColumn('prepared', { column: 'time', limit: 10 })).items).toEqual([]);
      await store.delete('prepared', 'row');
      expect(await store.get('prepared', 'row')).toBeUndefined();
      for (const replace of [false, true]) {
        await store.put('stage:prepared', 'staged', { id: 'staged', time: 5 }, { columns: { time: 5 } });
        expect(await store.batchIf!([{ collection: 'prepared', key: 'head', value: replace ? undefined : { revision: 3 } }], [], { source: 'stage:prepared', collection: 'prepared', replace })).toBe(!replace);
        if (replace) expect(await store.batchIf!([{ collection: 'prepared', key: 'head', value: { revision: 3 } }], [], { source: 'stage:prepared', collection: 'prepared', replace })).toBe(true);
        expect(await store.listKeys('stage:prepared')).toEqual([]);
        expect((await store.pageByColumn('prepared', { column: 'time', limit: 10 })).items).toEqual([{ id: 'staged', time: 5 }]);
      }
      expect(fixed.map((sql) => prepared[sql])).toEqual([1, 1, 1, 1, 1]);
      await store.close();
      expect(thread.threadId).toBe(-1);
      const reopened = open();
      await reopened.put('prepared', 'head', { revision: 4 });
      const reopenedThread = Reflect.get(Reflect.get(reopened, 'worker') as object, 'worker') as Worker;
      expect(reopenedThread).not.toBe(thread);
      reopenedThread.on('message', (message: { prepared?: Record<string, number> }) => { if (message.prepared !== undefined) prepared = message.prepared; });
      expect(await reopened.get('prepared', 'head')).toEqual({ revision: 4 });
      expect(fixed.map((sql) => prepared[sql])).toEqual([1, 1, 1, 1, 1]);
    } finally { configureQueryStoreWorkerRuntime(fileURLToPath(entry)); }
  });

  it('publishes stage and head atomically with two connections and rejects stale CAS', async () => {
    const first = open(), peer = open();
    await first.put('facts', 'head', { offset: 1 });
    await first.put('facts', 'old', { time: 1 }, { columns: { time: 1 } });
    await first.put('stage:owned', 'new', { time: 2 }, { columns: { time: 2 } });
    expect(await peer.listKeys('facts')).toEqual(['head', 'old']);
    expect(await peer.batchIf!([{ collection: 'facts', key: 'head', value: { offset: 0 } }], [{ kind: 'put', collection: 'facts', key: 'head', value: { offset: 3 } }], { source: 'stage:owned', collection: 'facts', replace: true })).toBe(false);
    expect(await first.listKeys('stage:owned')).toEqual(['new']);
    expect(await first.batchIf!([{ collection: 'facts', key: 'head', value: { offset: 1 } }], [{ kind: 'put', collection: 'facts', key: 'head', value: { offset: 2 } }], { source: 'stage:owned', collection: 'facts', replace: true })).toBe(true);
    expect(await peer.listKeys('facts')).toEqual(['head', 'new']);
    expect((await peer.pageByColumn('facts', { column: 'time', limit: 3 })).items).toEqual([{ time: 2 }]);
    expect(await peer.get('facts', 'head')).toEqual({ offset: 2 });
    const won = await Promise.all([first, peer].map((store, index) => store.batchIf!([{ collection: 'facts', key: 'head', value: { offset: 2 } }], [{ kind: 'put', collection: 'facts', key: 'head', value: { offset: 3 + index } }])));
    expect(won.filter(Boolean)).toHaveLength(1);
  });

  it('cancels queued reads without cancelling writes and drains close before reopening', async () => {
    const store = open();
    const write = store.batch(Array.from({ length: 2000 }, (_, id) => ({ kind: 'put', collection: 'a', key: String(id), value: { id } })));
    const abort = new AbortController();
    const read = store.query('a').limit(10).execute(abort.signal);
    abort.abort();
    await expect(read).rejects.toThrow();
    await write;
    await store.close();
    const peer = open(); expect(await peer.listKeys('a')).toHaveLength(2000);
    await expect(store.get('a', '1')).rejects.toThrow('closed');
  });

  it('interrupts an active worker read and keeps the connection usable', async () => {
    const store = open();
    await store.batch(Array.from({ length: 20_000 }, (_, id) => ({ kind: 'put', collection: 'a', key: String(id), value: { id, text: 'x'.repeat(256) } })));
    const abort = new AbortController();
    const read = store.query('a').where({ id: { $gte: 0 } }).execute(abort.signal);
    const rejected = expect(read).rejects.toMatchObject({ message: 'Query store read cancelled' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const host = Reflect.get(store, 'worker') as object;
    expect(Reflect.get(host, 'active')).toBeDefined();
    abort.abort();
    await rejected;
    expect(await store.get('a', '19999')).toEqual({ id: 19999, text: 'x'.repeat(256) });
  });

  it('rejects a crashed worker write and reconciles its atomic outcome after recovery', async () => {
    const store = open();
    await store.put('a', 'head', { offset: 0 });
    const write = store.batch([
      ...Array.from({ length: 20_000 }, (_, id): WriteOp => ({ kind: 'put', collection: 'a', key: String(id), value: { id } })),
      { kind: 'put', collection: 'a', key: 'head', value: { offset: 20_000 } },
    ]);
    const rejected = expect(write).rejects.toMatchObject({ message: expect.stringMatching(/worker exited.*write outcome must be reconciled/), committed: undefined });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const host = Reflect.get(store, 'worker') as object;
    expect(Reflect.get(host, 'active')).toBeDefined();
    await (Reflect.get(host, 'worker') as Worker).terminate();
    await rejected;
    const head = await store.get<{ offset: number }>('a', 'head');
    expect([0, 20_000]).toContain(head?.offset);
    const keys = await store.listKeys('a');
    expect(keys).toHaveLength(head!.offset + 1);
    expect(await store.get('a', '19999')).toEqual(head?.offset === 0 ? undefined : { id: 19999 });
  });

  it('serializes conditional commits across real OS processes without head rollback', async () => {
    const store = open();
    await store.put('source', 'head', { offset: 0 });
    const entry = fileURLToPath(new URL('../../../../src/persistence/backends/sqlite/entry.ts', import.meta.url));
    const script = `import { Worker } from 'node:worker_threads';
      const worker = new Worker(new URL(process.argv[2]), { workerData: { database: process.argv[1] }, execArgv: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning'] });
      let id = 0;
      const call = (operation) => new Promise((resolve, reject) => { const serial = ++id; const receive = (message) => { if(message.id !== serial) return; worker.off('message', receive); message.error ? reject(new Error(message.error.message)) : resolve(message.result); }; worker.on('message', receive); worker.postMessage({id:serial,operation}); });
      try { const result = await call({type:'batch',conditions:[{collection:'source',key:'head',value:{offset:0}}],ops:[{kind:'put',collection:'source',key:'head',value:{offset:Number(process.argv[3])}},{kind:'put',collection:'source',key:'row',value:{offset:Number(process.argv[3])}}]}); console.log(JSON.stringify(result)); await call({type:'close'}); } catch(error) { await worker.terminate(); throw error; }`;
    const database = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR, 'index.sqlite');
    const url = new URL(`file:///${entry.replaceAll('\\', '/')}`).href;
    const run = promisify(execFile);
    const results = await Promise.all([1, 2].map((offset) => run(process.execPath, ['--input-type=module', '--eval', script, database, url, String(offset)], { timeout: 10_000 })));
    expect(results.map((result) => JSON.parse(result.stdout.trim())).filter(Boolean)).toHaveLength(1);
    const head = await store.get('source', 'head'); expect(await store.get('source', 'row')).toEqual(head);
    expect(await store.batchIf!([{ collection: 'source', key: 'head', value: { offset: 0 } }], [{ kind: 'put', collection: 'source', key: 'head', value: { offset: -1 } }])).toBe(false);
  });

  it.each(['where', 'sort'] as const)('interrupts SQL %s work before it produces result rows', async (phase) => {
    const entry = new URL('../../../../src/persistence/backends/sqlite/entry.ts', import.meta.url);
    const wrapper = join(home, 'sql-phase.mjs');
    const target = phase === 'where' ? 'kiki_value' : 'kiki_order';
    await writeFile(wrapper, `
      import {DatabaseSync} from 'node:sqlite'; import {parentPort as port} from 'node:worker_threads';
      let cancellation, visits=0; const post=port.postMessage.bind(port);
      port.on('message', request => { cancellation=request.cancellation && new Int32Array(request.cancellation); visits=0; });
      port.postMessage = response => { post({visits}); return post(response); };
      const register=DatabaseSync.prototype.function;
      DatabaseSync.prototype.function = function(name,...args) {
        const callback=args.pop();
        const call=values => {
          if(name===${JSON.stringify(target)} && ++visits===1) {
            post({phase:name});
            while(Atomics.load(cancellation,0)===0) Atomics.wait(cancellation,0,0,1000);
          }
          return callback(...values);
        };
        const wrapped=callback.length===1 ? value=>call([value]) : (value,path)=>call([value,path]);
        return Reflect.apply(register,this,[name,...args,wrapped]);
      };
      await import(${JSON.stringify(entry.href)});
    `);
    configureQueryStoreWorkerRuntime(wrapper);
    try {
      const store = open();
      await store.batch(Array.from({ length: 1000 }, (_, id) => ({ kind: 'put', collection: 'sql-cancel', key: String(id), value: { id: 1000 - id, eligible: false } })));
      const controller = new AbortController();
      const host = Reflect.get(store, 'worker') as object;
      const thread = Reflect.get(host, 'worker') as Worker;
      let visits = 0;
      const reached = new Promise<void>((resolve) => { thread.on('message', (message: { phase?: string; visits?: number }) => {
        if (message.phase === target) resolve();
        if (message.visits !== undefined) visits = message.visits;
      }); });
      const selection = phase === 'where' ? store.query('sql-cancel').where({ eligible: true }) : store.query('sql-cancel').orderBy('id').limit(1);
      const reading = selection.execute(controller.signal);
      const rejected = expect(reading).rejects.toMatchObject({ code: 'ABORT_ERR' });
      await reached;
      controller.abort();
      Atomics.notify((Reflect.get(host, 'active') as { cancellation: Int32Array }).cancellation, 0);
      await rejected;
      expect(visits).toBe(1);
      expect(await store.get('sql-cancel', '0')).toMatchObject({ eligible: false });
    } finally { configureQueryStoreWorkerRuntime(fileURLToPath(entry)); }
  });

  it.each(['close', 'recover'] as const)('drains an exactly full waiting queue during %s and awaits worker exit', async (action) => {
    const store = open();
    await store.put('queue', 'head', { ready: true });
    const write = store.batch(Array.from({ length: 20_000 }, (_, id) => ({ kind: 'put', collection: 'queue', key: String(id), value: { id } })));
    const queued = Array.from({ length: RESOURCE_DEFAULTS.workerQueue }, (_, id) => store.get('queue', String(id)));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const host = Reflect.get(store, 'worker') as object;
    const thread = Reflect.get(host, 'worker') as Worker;
    expect(Reflect.get(host, 'waiting')).toHaveLength(RESOURCE_DEFAULTS.workerQueue);
    await expect(store.get('queue', 'overflow')).rejects.toThrow('queue full');
    const retiring = action === 'close' ? store.close() : store.recover!();
    expect(Reflect.get(store, 'worker')).toBe(host);
    await Promise.all([write, ...queued, retiring]);
    expect(thread.threadId).toBe(-1);
    expect(Reflect.get(store, 'worker')).toBeUndefined();
    const next = action === 'close' ? open() : store;
    expect(await next.get('queue', '19999')).toEqual({ id: 19999 });
  });

  it('reclaims a killed process staging pair while a real peer finishes its staged fact publication', async () => {
    const script = join(home, 'staging-owner.mts');
    const loader = new URL('../../../../../../build/register-raw-text-loader.mjs', import.meta.url).href;
    const module = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);
    await writeFile(script, `
      import { SyncDescriptor } from ${module('../../../../src/_base/di/descriptors.ts')};
      import { TestInstantiationService } from ${module('../../../../src/_base/di/test.ts')};
      import { IBootstrapService } from ${module('../../../../src/app/bootstrap/bootstrap.ts')};
      import { ILogService } from ${module('../../../../src/_base/log/log.ts')};
      import { IQueryStore } from ${module('../../../../src/persistence/interface/queryStore.ts')};
      import { IFileSystemStorageService } from ${module('../../../../src/persistence/interface/storage.ts')};
      import { IAtomicDocumentStore } from ${module('../../../../src/persistence/interface/atomicDocumentStore.ts')};
      import { JsonAtomicDocumentStore } from ${module('../../../../src/persistence/backends/node-fs/atomicDocumentStore.ts')};
      import { IAppendLogStore } from ${module('../../../../src/persistence/interface/appendLogStore.ts')};
      import { FileStorageService } from ${module('../../../../src/persistence/backends/node-fs/fileStorageService.ts')};
      import { AppendLogStore } from ${module('../../../../src/persistence/backends/node-fs/appendLogStore.ts')};
      import { SqliteQueryStore } from ${module('../../../../src/persistence/backends/sqlite/sqliteQueryStore.ts')};
      import { IUsageFactStore, UsageFactStore } from ${module('../../../../src/app/usageFacts/usageFactStore.ts')};
      import { IUsageReadModel } from ${module('../../../../src/persistence/interface/usageReadModel.ts')};
      import { SqliteUsageReadModel } from ${module('../../../../src/persistence/backends/sqlite/sqliteUsageReadModel.ts')};
      import { stubBootstrap } from ${module('../../../app/bootstrap/stubs.ts')};
      import { stubLog } from ${module('../../../_base/log/stubs.ts')};
      const scope = 'sessions/example/session/agents/main';
      const target = 'usage-build-target';
      const ix = new TestInstantiationService();
      const storage = new FileStorageService(process.argv[2]);
      ix.stub(IBootstrapService, stubBootstrap(process.argv[2])); ix.stub(ILogService, stubLog()); ix.stub(IFileSystemStorageService, storage);
      ix.set(IAtomicDocumentStore, new SyncDescriptor(JsonAtomicDocumentStore)); ix.set(IQueryStore, new SyncDescriptor(SqliteQueryStore)); ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore)); ix.set(IUsageReadModel, new SyncDescriptor(SqliteUsageReadModel)); ix.set(IUsageFactStore, new SyncDescriptor(UsageFactStore));
      const model = ix.get(IUsageReadModel), facts = ix.get(IUsageFactStore), logs = ix.get(IAppendLogStore), query = ix.get(IQueryStore);
      const staging = await query.createStaging!(scope);
      if (process.argv[3] === 'seed') await facts.commit(scope, 0, { generation:'legacy', offset:800, size:800, mtimeMs:1, boundaryHash:'', valid:true }, Array.from({length:800}, (_,time) => ({time,model:'example',usageKnown:true,usage:{inputOther:1,output:2,inputCacheRead:0,inputCacheCreation:0}})));
      const put = <T extends { readonly time: number }>(collection: string, rows: readonly T[], start = 0) => rows.map((row,index) => ({kind:'put' as const,collection,key:String(start+index),value:row,columns:{time:row.time}}));
      const first = await facts.read(scope, undefined, undefined, {budget:{remainingRecords:256}});
      const records = [...first.records];
      let cursor = first.nextCursor;
      while (cursor !== undefined) { const page = await facts.read(scope, undefined, undefined, {budget:{remainingRecords:256}, cursor}); records.push(...page.records); cursor = page.nextCursor; }
      if (records.length !== 800) throw new Error('expected 800 facts, got ' + records.length);
      await query.batch(put(staging.stage, records));
      await query.batch(put(staging.publication, records.slice(0, 256)));
      process.send({type:'ready',stage:staging.stage,publication:staging.publication});
      process.on('message', async () => {
        try {
          for (let start = 256; start < records.length; start += 256) {
            const end = Math.min(start + 256, records.length);
            const page = await query.pageByColumn<typeof records[number]>(staging.stage, {column:'time',bounds:{gte:start,lt:end},limit:end-start});
            if (page.items.length !== end - start) throw new Error('expected ' + (end - start) + ' staged facts, got ' + page.items.length);
            await query.batch(put(staging.publication, page.items, start));
          }
          const committed = await query.batchIf!([{collection:target,key:'head',value:undefined}], [{kind:'put',collection:target,key:'head',value:{count:records.length}}], {source:staging.publication,collection:target,replace:true});
          if (!committed) throw new Error('usage build target already committed');
          await staging.dispose();
          const result = await query.pageByColumn<typeof records[number]>(target, {column:'time',limit:records.length});
          process.send({type:'complete',count:result.items.length,output:result.items.reduce((sum,row) => sum+row.usage.output,0)});
          await model.close(); await logs.close(); await logs.drainRetirements(); await query.close(); await ix.dispose(); await storage.close(); process.disconnect();
        } catch (error) { process.send({type:'failure',message:String(error.stack)}); process.exit(1); }
      });
    `);
    const children: ChildProcess[] = [];
    function receive(child: ChildProcess, type: string): Promise<Record<string, unknown>> {
      return new Promise((resolve, reject) => {
        let stderr = '';
        child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
        const message = (value: Record<string, unknown>) => {
          if (value['type'] === type) { child.off('message', message); child.off('exit', exit); resolve(value); }
          else if (value['type'] === 'failure') reject(new Error(String(value['message'])));
        };
        const exit = (code: number | null) => { reject(new Error(`stage child exited ${code}: ${stderr}`)); };
        child.on('message', message); child.once('exit', exit); child.once('error', reject);
      });
    }
    function start(seed: boolean): ChildProcess {
      const child = fork(script, [home, seed ? 'seed' : 'peer'], {
        execPath: process.execPath, execArgv: ['--import', loader, '--import', 'tsx'],
        env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)) },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      children.push(child); return child;
    }
    try {
      const dead = start(true), abandoned = await receive(dead, 'ready');
      const peer = start(false), paused = await receive(peer, 'ready');
      const exited = once(dead, 'exit'); dead.kill('SIGKILL'); await exited;
      const store = open();
      expect(await store.listKeys(String(abandoned['stage']))).toEqual([]);
      expect(await store.listKeys(String(abandoned['publication']))).toEqual([]);
      expect((await store.listKeys(String(paused['stage']))).length).toBe(800);
      expect((await store.listKeys(String(paused['publication']))).length).toBeGreaterThan(0);
      const completed = receive(peer, 'complete'); peer.send('continue');
      expect(await completed).toMatchObject({ count: 800, output: 1600 });
      await once(peer, 'exit');
      expect(await store.listKeys(String(paused['stage']))).toEqual([]);
      expect(await store.listKeys(String(paused['publication']))).toEqual([]);
      expect((await store.query('__query_staging_v1__').execute()).items).toEqual([]);
    } finally {
      await Promise.all(children.map(async (child) => { if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; } }));
    }
  }, 20_000);

  it('quarantines corrupt derived database, recovers cleanly, and leaves canonical and legacy data intact', async () => {
    const directory = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR);
    await mkdir(directory, { recursive: true });
    const bytes = Buffer.from('invalid derived SQLite database');
    await writeFile(join(directory, 'index.sqlite'), bytes);
    await mkdir(join(home, 'store'), { recursive: true });
    await writeFile(join(home, 'store', 'mailbox-preserved'), 'canonical');
    const store = open();
    expect(await store.get('a', 'missing')).toBeUndefined();
    const quarantined = (await readdir(directory)).find((name) => name.startsWith('index.sqlite.corrupt-'));
    expect(quarantined).toBeDefined();
    expect(await readFile(join(directory, quarantined!))).toEqual(bytes);
    expect(await readFile(join(home, 'store', 'mailbox-preserved'), 'utf8')).toBe('canonical');
  });

  it('rejects a sort cursor when a later write flips the collection between homogeneous and mixed sort keys', async () => {
    const store = open();
    await store.put('sort_mix', 'k1', { id: 1, v: 10 });
    await store.put('sort_mix', 'k2', { id: 2, v: 20 });
    await store.put('sort_mix', 'k3', { id: 3, v: 30 });
    const first = await store.query<{ id: number; v: number | string }>('sort_mix').orderBy('v').limit(1).execute();
    expect(first.items.map((row) => row.id)).toEqual([1]);
    expect(first.nextCursor).toBeDefined();
    await store.put('sort_mix', 'k4', { id: 4, v: 'mixed-string' });
    await expect(store.query('sort_mix').orderBy('v').limit(1).cursor(first.nextCursor).execute()).rejects.toThrow('Invalid SQLite query cursor');
  });

  it('rejects oversized values cleanly on write and read without crashing the SQLite worker', async () => {
    const store = open();
    await store.put('healthy', 'ok', { status: 'ready' });
    const huge = { blob: 'x'.repeat(QUERY_STORE_MAX_VALUE_BYTES + 1024) };
    await expect(store.put('oversized', 'too-big', huge)).rejects.toSatisfy(isQueryStoreValueTooLarge);
    await expect(
      store.batch([{ kind: 'put', collection: 'oversized', key: 'batch-big', value: huge }]),
    ).rejects.toSatisfy(isQueryStoreValueTooLarge);
    expect(await store.get('healthy', 'ok')).toEqual({ status: 'ready' });

    const dbPath = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR, 'index.sqlite');
    const direct = new DatabaseSync(dbPath);
    try {
      direct
        .prepare('INSERT INTO rows(collection, key, json) VALUES (?, ?, ?)')
        .run('legacy_spill', Buffer.from('giant'), JSON.stringify(huge));
    } finally {
      direct.close();
    }

    await expect(store.get('legacy_spill', 'giant')).rejects.toSatisfy(isQueryStoreValueTooLarge);
    await expect(store.getMany('legacy_spill', ['giant'])).rejects.toSatisfy(isQueryStoreValueTooLarge);
    await expect(store.query('legacy_spill').execute()).rejects.toSatisfy(isQueryStoreValueTooLarge);
    await store.delete('legacy_spill', 'giant');
    expect(await store.get('legacy_spill', 'giant')).toBeUndefined();
    expect(await store.get('healthy', 'ok')).toEqual({ status: 'ready' });
  });

  it('sweeps stale lock tmp and dead-PID watch sidecars on query-store startup while keeping live-PID sidecars', async () => {
    const directory = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR);
    await mkdir(directory, { recursive: true });
    const deadTmp = join(directory, 'staging.lock.tmp-999999999-1-dead');
    const liveTmp = join(directory, `staging.lock.tmp-${process.pid}-1-live`);
    const deadWatch = join(directory, 'staging.lock.watch-999999999-1');
    const liveWatch = join(directory, `staging.lock.watch-${process.pid}-1`);
    await writeFile(deadTmp, JSON.stringify({ pid: 999_999_999 }));
    await writeFile(liveTmp, JSON.stringify({ pid: process.pid }));
    await writeFile(deadWatch, 'unparsed-dead-watch');
    await writeFile(liveWatch, 'unparsed-live-watch');

    const store = open();
    await store.put('sweep_check', 'k1', { ok: true });
    await expect(readFile(deadTmp)).rejects.toThrow();
    await expect(readFile(deadWatch)).rejects.toThrow();
    expect(JSON.parse(await readFile(liveTmp, 'utf8'))).toMatchObject({ pid: process.pid });
    expect(await readFile(liveWatch, 'utf8')).toBe('unparsed-live-watch');
  });

  it('terminates a wedged QueryStoreWorker via the per-request watchdog', async () => {
    const directory = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR);
    await mkdir(directory, { recursive: true });
    const dbPath = join(directory, 'watchdog.sqlite');
    const worker = new QueryStoreWorker(dbPath, 40);
    try {
      const internalWorker = (worker as unknown as { worker: Worker }).worker;
      internalWorker.postMessage = (() => {}) as typeof internalWorker.postMessage;
      await expect(worker.request({ type: 'get', collection: 'c', keys: ['k'] })).rejects.toThrow(
        /timed out after 40ms/i,
      );
      expect(worker.isStopped).toBe(true);
    } finally {
      await worker.close(100).catch(() => undefined);
    }
  });

  it('quarantines corrupt index.sqlite (0x5a overwrite, truncation, and mid-file page corruption) and recovers cleanly', async () => {
    const directory = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR);
    const dbPath = join(directory, 'index.sqlite');

    const initial = open();
    for (let i = 0; i < 40; i++) {
      await initial.put('sessions', `s-${i}`, { id: `s-${i}`, title: 'x'.repeat(256) });
    }
    await initial.close();

    await writeFile(dbPath, Buffer.alloc(8192, 0x5a));
    const afterGarbage = open();
    await afterGarbage.put('sessions', 'recovered-1', { id: 'recovered-1' });
    expect(await afterGarbage.get('sessions', 'recovered-1')).toEqual({ id: 'recovered-1' });
    await afterGarbage.close();
    const afterGarbageFiles = await readdir(directory);
    expect(afterGarbageFiles.some((f) => f.startsWith('index.sqlite.corrupt-'))).toBe(true);

    const healthyBytes = await readFile(dbPath);
    await writeFile(dbPath, healthyBytes.subarray(0, Math.floor(healthyBytes.length * 0.6)));
    const afterTrunc = open();
    await afterTrunc.put('sessions', 'recovered-2', { id: 'recovered-2' });
    expect(await afterTrunc.get('sessions', 'recovered-2')).toEqual({ id: 'recovered-2' });
    await afterTrunc.close();

    const populated = open();
    for (let i = 0; i < 60; i++) {
      await populated.put('sessions', `p-${i}`, { id: `p-${i}`, payload: 'y'.repeat(512) });
    }
    await populated.close();
    const fullBytes = Buffer.from(await readFile(dbPath));
    expect(fullBytes.length).toBeGreaterThan(8192);
    fullBytes.fill(0x5a, 4096, Math.min(8192, fullBytes.length));
    await writeFile(dbPath, fullBytes);

    const afterPageCorrupt = open();
    await afterPageCorrupt.put('sessions', 'recovered-3', { id: 'recovered-3' });
    expect(await afterPageCorrupt.get('sessions', 'recovered-3')).toEqual({ id: 'recovered-3' });
  });

  it('opens a healthy WAL index.sqlite and serves concurrent point reads without blocking on an external BEGIN IMMEDIATE lock', async () => {
    const dbPath = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR, 'index.sqlite');
    const seeded = open();
    await seeded.put('sessions', 'k1', { id: 'k1', status: 'ready' });
    await seeded.close();

    const locker = new DatabaseSync(dbPath);
    try {
      locker.exec('PRAGMA busy_timeout=50; BEGIN IMMEDIATE');
      const reader = open();
      const startedAt = performance.now();
      const row = await reader.get<{ id: string; status: string }>('sessions', 'k1');
      const elapsedMs = performance.now() - startedAt;
      expect(row).toEqual({ id: 'k1', status: 'ready' });
      expect(elapsedMs).toBeLessThan(2_000);
      await reader.close();
      locker.exec('ROLLBACK');
    } finally {
      locker.close();
    }
  });

  it('quarantines unrecognized foreign sqlite databases and unsupported schema versions while supporting concurrent first-time initialization', async () => {
    const directory = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR);
    const dbPath = join(directory, 'index.sqlite');
    await mkdir(directory, { recursive: true });

    const foreign = new DatabaseSync(dbPath);
    try {
      foreign.exec('CREATE TABLE unrelated_app (id INTEGER PRIMARY KEY, note TEXT)');
      foreign.exec("INSERT INTO unrelated_app(id, note) VALUES (1, 'do-not-treat-as-empty')");
    } finally {
      foreign.close();
    }

    const workerForeign = new QueryStoreWorker(dbPath);
    try {
      expect(await workerForeign.request({ type: 'get', collection: 'sessions', keys: ['k1'] })).toEqual([]);
    } finally {
      await workerForeign.close(500).catch(() => undefined);
    }
    const filesAfterForeign = await readdir(directory);
    const quarantinedForeign = filesAfterForeign.find((name) => name.startsWith('index.sqlite.corrupt-'));
    expect(quarantinedForeign).toBeDefined();
    const verifyQuarantined = new DatabaseSync(join(directory, quarantinedForeign!));
    try {
      expect(verifyQuarantined.prepare('SELECT note FROM unrelated_app WHERE id = 1').get()).toEqual({
        note: 'do-not-treat-as-empty',
      });
    } finally {
      verifyQuarantined.close();
    }
    const verifyRebuilt = new DatabaseSync(dbPath);
    try {
      expect(
        verifyRebuilt.prepare("SELECT name FROM sqlite_master WHERE name = 'unrelated_app'").get(),
      ).toBeUndefined();
      expect(Number(verifyRebuilt.prepare('PRAGMA user_version').get()!['user_version'])).toBe(1);
    } finally {
      verifyRebuilt.close();
    }

    const unsupportedPath = join(directory, 'unsupported.sqlite');
    const unsupported = new DatabaseSync(unsupportedPath);
    try {
      unsupported.exec('PRAGMA application_id = 1263620913; PRAGMA user_version = 99;');
    } finally {
      unsupported.close();
    }
    const workerUnsupported = new QueryStoreWorker(unsupportedPath);
    try {
      expect(await workerUnsupported.request({ type: 'get', collection: 'sessions', keys: ['k1'] })).toEqual([]);
    } finally {
      await workerUnsupported.close(500).catch(() => undefined);
    }
    const filesAfterUnsupported = await readdir(directory);
    expect(filesAfterUnsupported.some((name) => name.startsWith('unsupported.sqlite.corrupt-'))).toBe(true);
    const verifyVersion = new DatabaseSync(unsupportedPath);
    try {
      expect(Number(verifyVersion.prepare('PRAGMA user_version').get()!['user_version'])).toBe(1);
    } finally {
      verifyVersion.close();
    }

    await rm(dbPath, { force: true });
    const first = open();
    const second = open();
    await Promise.all([
      first.put('concurrent', 'a', { owner: 'first' }),
      second.put('concurrent', 'b', { owner: 'second' }),
    ]);
    expect(await first.get('concurrent', 'b')).toEqual({ owner: 'second' });
    expect(await second.get('concurrent', 'a')).toEqual({ owner: 'first' });
  });

  it('handles repeated concurrent first-time initialization across two QueryStoreWorkers without false quarantine', async () => {
    const rounds = 20;
    for (let round = 0; round < rounds; round += 1) {
      const roundDir = join(home, `race-${round}`);
      const dbPath = join(roundDir, 'index.sqlite');
      const w1 = new QueryStoreWorker(dbPath);
      const w2 = new QueryStoreWorker(dbPath);
      try {
        await Promise.all([
          w1.request({
            type: 'batch',
            ops: [{ kind: 'put', collection: 'race', key: 'k1', value: { round, worker: 1 } }],
          }),
          w2.request({
            type: 'batch',
            ops: [{ kind: 'put', collection: 'race', key: 'k2', value: { round, worker: 2 } }],
          }),
        ]);
        const [r1, r2] = await Promise.all([
          w1.request({ type: 'get', collection: 'race', keys: ['k1', 'k2'] }),
          w2.request({ type: 'get', collection: 'race', keys: ['k1', 'k2'] }),
        ]);
        expect(r1).toEqual([
          ['k1', { round, worker: 1 }],
          ['k2', { round, worker: 2 }],
        ]);
        expect(r2).toEqual([
          ['k1', { round, worker: 1 }],
          ['k2', { round, worker: 2 }],
        ]);
      } finally {
        await Promise.all([
          w1.close(1_000).catch(() => undefined),
          w2.close(1_000).catch(() => undefined),
        ]);
      }
      const files = await readdir(roundDir);
      expect(files.some((name) => name.includes('.corrupt-'))).toBe(false);
    }
  }, 60_000);

  interface ProcessIoCounters {
    readonly reads: number;
    readonly bytes: number;
  }

  function readProcessIoCounters(): ProcessIoCounters | undefined {
    if (process.platform === 'win32') {
      const script = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class KikiQueryStoreIo { [StructLayout(LayoutKind.Sequential)] public struct IO_COUNTERS { public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount; public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount; } [DllImport("kernel32.dll")] public static extern bool GetProcessIoCounters(IntPtr hProcess, out IO_COUNTERS c); [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h); }'; $h=[KikiQueryStoreIo]::OpenProcess(0x1000,$false,${process.pid}); $c=New-Object KikiQueryStoreIo+IO_COUNTERS; [void][KikiQueryStoreIo]::GetProcessIoCounters($h,[ref]$c); [void][KikiQueryStoreIo]::CloseHandle($h); Write-Output "$($c.ReadOperationCount) $($c.ReadTransferCount)"`;
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 20_000 }).trim();
      const [reads, bytes] = output.split(/\s+/).map(Number);
      return Number.isFinite(reads) && Number.isFinite(bytes) ? { reads: reads!, bytes: bytes! } : undefined;
    }
    if (process.platform === 'linux') {
      const text = readFileSync('/proc/self/io', 'utf8');
      const syscr = /syscr:\s*(\d+)/.exec(text);
      const rchar = /rchar:\s*(\d+)/.exec(text);
      return syscr === null || rchar === null ? undefined : { reads: Number(syscr[1]), bytes: Number(rchar[1]) };
    }
    return undefined;
  }

  function legacySchemaSql(): string {
    return `CREATE TABLE rows(collection TEXT NOT NULL, key BLOB NOT NULL, json TEXT NOT NULL CHECK(json_valid(json)), PRIMARY KEY(collection,key)) WITHOUT ROWID;
      CREATE TABLE columns(collection TEXT NOT NULL, name TEXT NOT NULL, value REAL NOT NULL, key BLOB NOT NULL, PRIMARY KEY(collection,name,value,key), FOREIGN KEY(collection,key) REFERENCES rows(collection,key) ON DELETE CASCADE) WITHOUT ROWID;
      CREATE INDEX columns_by_key ON columns(collection,key);
      CREATE TABLE definitions(id INTEGER PRIMARY KEY, collection TEXT NOT NULL, name TEXT NOT NULL, json TEXT NOT NULL, UNIQUE(collection,name));
      PRAGMA application_id=1263620913; PRAGMA user_version=1; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;`;
  }

  it('auto-builds and serves __checkpoint__ reads from the partial covering index without touching adjacent spill pages', async () => {
    const directory = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR);
    await mkdir(directory, { recursive: true });
    const dbPath = join(directory, 'index.sqlite');
    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec(legacySchemaSql());
      const insert = seed.prepare('INSERT INTO rows(collection, key, json) VALUES (?, ?, ?)');
      for (let version = 0; version <= 9; version += 1) {
        insert.run('__checkpoint__', Buffer.from(`sessionIndex:v${version}`), JSON.stringify({ seq: version }));
      }
      insert.run('__checkpoint__', Buffer.from('sessionIndex:v9:revision'), JSON.stringify({ seq: 7 }));
      insert.run('__checkpoint__', Buffer.from('sessionIndex:v9:manifest'), JSON.stringify({ seq: 8, padding: 'm'.repeat(20) }));
      insert.run('__checkpoint__', Buffer.from('sidebar:revision'), JSON.stringify({ seq: 7 }));
      insert.run('__message_history_spill__', Buffer.from('legacy-spill'), JSON.stringify({ padding: 's'.repeat(QUERY_STORE_MAX_VALUE_BYTES - 128) }));
      for (let page = 0; page < 4; page += 1) {
        insert.run('__transcript_projection_checkpoint__', Buffer.from(`legacy-checkpoint-${page}`), JSON.stringify({ padding: 't'.repeat((4 << 20) - 128) }));
      }
    } finally { seed.close(); }

    const legacyReader = new DatabaseSync(dbPath);
    let legacyPlan: string[] = [];
    let legacyColdIo: ProcessIoCounters | undefined;
    let legacyColdMs = 0;
    let legacyIo: ProcessIoCounters | undefined;
    let legacyMs = 0;
    try {
      legacyReader.exec('PRAGMA busy_timeout=50; PRAGMA cache_size=-8192; PRAGMA temp_store=FILE; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
      const legacySql = `SELECT CASE WHEN length(CAST(json AS BLOB)) <= ${QUERY_STORE_MAX_VALUE_BYTES} THEN json ELSE NULL END AS json, length(CAST(json AS BLOB)) AS bytes FROM rows WHERE collection=? AND key=?`;
      legacyPlan = legacyReader.prepare(`EXPLAIN QUERY PLAN ${legacySql}`).all('__checkpoint__', Buffer.from('sessionIndex:v9')).map((row) => String(row['detail']));
      expect(legacyPlan.join('\n')).toContain('USING PRIMARY KEY');
      const legacyRead = legacyReader.prepare(legacySql);
      const coldBefore = readProcessIoCounters();
      const coldStarted = performance.now();
      legacyRead.get('__checkpoint__', Buffer.from('sessionIndex:v9:manifest'));
      legacyColdMs = performance.now() - coldStarted;
      const coldAfter = readProcessIoCounters();
      if (coldBefore !== undefined && coldAfter !== undefined) legacyColdIo = { reads: coldAfter.reads - coldBefore.reads, bytes: coldAfter.bytes - coldBefore.bytes };
      const lookupKeys = ['sessionIndex:v9', 'sessionIndex:v9:revision'];
      const before = readProcessIoCounters();
      const started = performance.now();
      for (let index = 0; index < 100; index += 1) legacyRead.get('__checkpoint__', Buffer.from(lookupKeys[index % 2]!));
      legacyMs = performance.now() - started;
      const after = readProcessIoCounters();
      if (before !== undefined && after !== undefined) legacyIo = { reads: after.reads - before.reads, bytes: after.bytes - before.bytes };
    } finally { legacyReader.close(); }

    const legacyPagesBefore = (() => {
      const probe = new DatabaseSync(dbPath);
      try {
        return {
          rows: Number(probe.prepare("SELECT count(*) AS n FROM dbstat WHERE name='rows'").get()!['n']),
          index: probe.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='rows_checkpoint_cover'").get(),
        };
      } finally { probe.close(); }
    })();
    expect(legacyPagesBefore.rows).toBeGreaterThan(1000);
    expect(legacyPagesBefore.index).toBeUndefined();

    const store = open();
    const openStarted = performance.now();
    expect(await store.getCheckpoint('sessionIndex:v9')).toEqual({ seq: 9 });
    const firstOpenMs = performance.now() - openStarted;
    expect(firstOpenMs).toBeLessThan(10_000);

    const inspector = new DatabaseSync(dbPath);
    let indexedPlan: string[] = [];
    let openReadCount = 0;
    let rowsPages = 0;
    let indexPages = 0;
    let indexedColdIo: ProcessIoCounters | undefined;
    let indexedColdMs = 0;
    try {
      inspector.exec('PRAGMA busy_timeout=50; PRAGMA cache_size=-8192; PRAGMA temp_store=FILE; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
      const indexRow = inspector.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='rows_checkpoint_cover'").get() as { sql?: string } | undefined;
      expect(indexRow?.sql).toContain('ON rows(collection, key, json) WHERE collection=\'__checkpoint__\'');
      expect(Number(inspector.prepare('PRAGMA user_version').get()!['user_version'])).toBe(1);
      expect(inspector.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('rows','columns','definitions')").all().map((row) => String(row['name'])).toSorted()).toEqual(['columns', 'definitions', 'rows']);
      expect(inspector.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('columns_by_key','rows_checkpoint_cover')").all().map((row) => String(row['name'])).toSorted()).toEqual(['columns_by_key', 'rows_checkpoint_cover']);
      const indexedSql = `SELECT CASE WHEN length(CAST(json AS BLOB)) <= ${QUERY_STORE_MAX_VALUE_BYTES} THEN json ELSE NULL END AS json, length(CAST(json AS BLOB)) AS bytes FROM rows INDEXED BY rows_checkpoint_cover WHERE collection='__checkpoint__' AND key=?`;
      indexedPlan = inspector.prepare(`EXPLAIN QUERY PLAN ${indexedSql}`).all().map((row) => String(row['detail']));
      expect(indexedPlan).toEqual([expect.stringContaining('USING COVERING INDEX rows_checkpoint_cover')]);
      expect(indexedPlan.join('\n')).not.toContain('USING PRIMARY KEY');
      expect(indexedPlan.join('\n')).not.toContain('SCAN');
      const vdbe = inspector.prepare(`EXPLAIN ${indexedSql}`).all();
      openReadCount = vdbe.filter((row) => String(row['opcode']) === 'OpenRead').length;
      expect(openReadCount).toBe(1);
      const coldStmt = inspector.prepare(indexedSql);
      const coldBefore = readProcessIoCounters();
      const coldStarted = performance.now();
      const coldRow = coldStmt.get(Buffer.from('sessionIndex:v9:manifest'));
      indexedColdMs = performance.now() - coldStarted;
      const coldAfter = readProcessIoCounters();
      expect(coldRow).toBeDefined();
      if (coldBefore !== undefined && coldAfter !== undefined) indexedColdIo = { reads: coldAfter.reads - coldBefore.reads, bytes: coldAfter.bytes - coldBefore.bytes };
      const pages = (name: string): number => Number(inspector.prepare('SELECT count(*) AS n FROM dbstat WHERE name=?').get(name)!['n']);
      rowsPages = pages('rows');
      indexPages = pages('rows_checkpoint_cover');
      expect(rowsPages).toBeGreaterThan(1000);
      expect(indexPages).toBeLessThanOrEqual(8);
    } finally { inspector.close(); }

    await store.getCheckpoint('sessionIndex:v9:manifest');
    const lookupKeys = ['sessionIndex:v9', 'sessionIndex:v9:revision'];
    const indexedBefore = readProcessIoCounters();
    const indexedStarted = performance.now();
    for (let index = 0; index < 100; index += 1) {
      const key = lookupKeys[index % 2]!;
      expect(await store.getCheckpoint(key)).toEqual(key === 'sessionIndex:v9' ? { seq: 9 } : { seq: 7 });
    }
    const indexedMs = performance.now() - indexedStarted;
    const indexedAfter = readProcessIoCounters();
    const indexedIo = indexedBefore !== undefined && indexedAfter !== undefined ? { reads: indexedAfter.reads - indexedBefore.reads, bytes: indexedAfter.bytes - indexedBefore.bytes } : undefined;
    if (legacyIo !== undefined && indexedIo !== undefined) {
      expect(legacyIo.reads).toBeGreaterThan(10_000);
      expect(indexedIo.reads / Math.max(1, legacyIo.reads)).toBeLessThanOrEqual(0.05);
      expect(legacyIo.bytes === 0 ? 0 : indexedIo.bytes / legacyIo.bytes).toBeLessThanOrEqual(0.05);
      expect(indexedIo.reads / 100).toBeLessThan(10);
      if (indexedColdIo !== undefined) expect(indexedColdIo.reads).toBeLessThan(10);
    }

    expect(await store.get('__checkpoint__', 'sessionIndex:v9')).toEqual({ seq: 9 });
    expect(await store.getMany('__checkpoint__', ['sessionIndex:v9', 'sessionIndex:v9:revision', 'missing'])).toEqual(new Map([
      ['sessionIndex:v9', { seq: 9 }],
      ['sessionIndex:v9:revision', { seq: 7 }],
    ]));
    expect(await store.getCheckpoint('missing')).toBeUndefined();

    expect(await store.batchIf!(
      [{ collection: '__checkpoint__', key: 'sessionIndex:v9:revision', value: { seq: 7 } }],
      [{ kind: 'put', collection: '__checkpoint__', key: 'sessionIndex:v9:revision', value: { seq: 8 } }],
    )).toBe(true);
    expect(await store.getCheckpoint('sessionIndex:v9:revision')).toEqual({ seq: 8 });
    expect(await store.batchIf!(
      [{ collection: '__checkpoint__', key: 'sessionIndex:v9:revision', value: { seq: 7 } }],
      [{ kind: 'put', collection: '__checkpoint__', key: 'sessionIndex:v9:revision', value: { seq: 9 } }],
    )).toBe(false);
    expect(await store.getCheckpoint('sessionIndex:v9:revision')).toEqual({ seq: 8 });

    await expect(store.batch([
      { kind: 'put', collection: '__checkpoint__', key: 'rollback', value: { seq: 1 } },
      { kind: 'put', collection: 'rollback', key: 'bad', value: {}, columns: { time: Number.POSITIVE_INFINITY } },
    ])).rejects.toThrow('finite');
    expect(await store.getCheckpoint('rollback')).toBeUndefined();
    expect(await store.getCheckpoint('sessionIndex:v9:revision')).toEqual({ seq: 8 });

    await store.put('session:v9:ws', 's-1', { id: 's-1', workspaceId: 'ws', createdAt: 1, updatedAt: 2, archived: false }, { columns: { updatedAt: 2 } });
    await store.put('session:v9:ws', 's-2', { id: 's-2', workspaceId: 'ws', groupId: 'g1', createdAt: 1, updatedAt: 1, archived: false }, { columns: { updatedAt: 1 } });
    await store.put('sidebar:units', 's:s-1', { id: 's-1' }, { columns: { sortAt: 20 } });
    await store.ensureIndex('session:v9:ws', { kind: 'value', name: 'byGroup', field: 'groupId' });

    const page = await store.sidebarPage!<{ id: string }>({
      sessionCollection: 'session:v9:ws',
      unitCollection: 'sidebar:units',
      unitColumn: 'sortAt',
      recencyField: 'updatedAt',
      filter: { archived: 'include', privacy: 'include' },
      sort: 'updated_desc',
      limit: 10,
      memberLimit: 10,
      maxRows: 100,
      revisionCheckpointKey: 'sidebar:revision',
      explain: true,
    });
    expect(page.revision).toBe(7);
    expect(page.units.map((unit) => unit.id)).toEqual(['s-1']);
    expect(page.stats.indexPlan?.length).toBeGreaterThan(0);

    const group = await store.sidebarGroupMembers!<{ id: string }>({
      sessionCollection: 'session:v9:ws',
      recencyField: 'updatedAt',
      groupId: 'g1',
      filter: { archived: 'include', privacy: 'include' },
      limit: 10,
      revisionCheckpointKey: 'sidebar:revision',
    });
    expect(group.revision).toBe(7);
    expect(group.members.map((member) => member.id)).toEqual(['s-2']);

    const resolved = await store.sidebarResolveUnits!<{ id: string }>({
      sessionCollection: 'session:v9:ws',
      recencyField: 'updatedAt',
      sessionIds: ['s-1'],
      groupIds: ['g1'],
      filter: { archived: 'include', privacy: 'include' },
      memberLimit: 10,
      revisionCheckpointKey: 'sidebar:revision',
    });
    expect(resolved.revision).toBe(7);
    expect(resolved.units.map((unit) => unit.id).toSorted()).toEqual(['g1', 's-1']);

    const peer = open();
    expect(await peer.getCheckpoint('sessionIndex:v9:revision')).toEqual({ seq: 8 });
    const contested = await Promise.all([store, peer].map((candidate, index) => candidate.batchIf!(
      [{ collection: '__checkpoint__', key: 'sessionIndex:v9:revision', value: { seq: 8 } }],
      [{ kind: 'put', collection: '__checkpoint__', key: 'sessionIndex:v9:revision', value: { seq: 10 + index } }],
    )));
    expect(contested.filter(Boolean)).toHaveLength(1);
    const settled = await store.getCheckpoint('sessionIndex:v9:revision');
    expect(settled?.seq).toBeGreaterThanOrEqual(10);
    expect(await peer.getCheckpoint('sessionIndex:v9:revision')).toEqual(settled);

    await store.close();
    await peer.close();
    const reopened = open();
    expect(await reopened.getCheckpoint('sessionIndex:v9:revision')).toEqual(settled);
    const writeStarted = performance.now();
    await reopened.setCheckpoint('sessionIndex:v9:revision', { seq: 42 });
    const writeRevisionMs = performance.now() - writeStarted;
    expect(writeRevisionMs).toBeLessThan(5_000);
    expect(await reopened.getCheckpoint('sessionIndex:v9:revision')).toEqual({ seq: 42 });
    expect(await reopened.get('__checkpoint__', 'sessionIndex:v9')).toEqual({ seq: 9 });
    process.stdout.write(`${JSON.stringify({
      queryStoreCheckpointIndex: {
        legacyPlan,
        indexedPlan,
        openReadCount,
        rowsPages,
        indexPages,
        legacyColdIo,
        legacyColdMs,
        legacyIo,
        legacyMs,
        indexedColdIo,
        indexedColdMs,
        indexedIo,
        indexedMs,
        firstOpenMs,
        writeRevisionMs,
      },
    })}\n`);
  }, 120_000);

  it('routes __checkpoint__ reads through rows_checkpoint_cover while other collections keep the primary-key statement', async () => {
    const store = open();
    await store.setCheckpoint('manifest', { seq: 3 });
    await store.put('other', 'k', { value: 1 });
    const direct = new DatabaseSync(join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR, 'index.sqlite'));
    try {
      direct.exec('DROP INDEX rows_checkpoint_cover');
      await expect(store.getCheckpoint('manifest')).rejects.toThrow(/no such index: rows_checkpoint_cover/i);
      await expect(store.get('__checkpoint__', 'manifest')).rejects.toThrow(/no such index: rows_checkpoint_cover/i);
      expect(await store.get('other', 'k')).toEqual({ value: 1 });
      await expect(store.sidebarResolveUnits!({
        sessionCollection: 'other',
        recencyField: 'updatedAt',
        sessionIds: [],
        groupIds: [],
        filter: { archived: 'include', privacy: 'include' },
        memberLimit: 10,
        revisionCheckpointKey: 'manifest',
      })).rejects.toThrow(/no such index: rows_checkpoint_cover/i);
    } finally { direct.close(); }
    await store.close();
    const reopened = open();
    expect(await reopened.getCheckpoint('manifest')).toEqual({ seq: 3 });
  });

  it('rejects pre-existing oversized __checkpoint__ rows through the covering index and keeps the worker usable', async () => {
    const directory = join(home, 'cache', SQLITE_QUERY_STORE_SUBDIR);
    await mkdir(directory, { recursive: true });
    const dbPath = join(directory, 'index.sqlite');
    const direct = new DatabaseSync(dbPath);
    try {
      direct.exec(legacySchemaSql());
      direct.prepare('INSERT INTO rows(collection, key, json) VALUES (?, ?, ?)').run(
        '__checkpoint__',
        Buffer.from('oversized'),
        JSON.stringify({ blob: 'x'.repeat(QUERY_STORE_MAX_VALUE_BYTES + 1024) }),
      );
    } finally { direct.close(); }
    const store = open();
    await expect(store.getCheckpoint('oversized')).rejects.toSatisfy(isQueryStoreValueTooLarge);
    await expect(store.get('__checkpoint__', 'oversized')).rejects.toSatisfy(isQueryStoreValueTooLarge);
    await expect(store.getMany('__checkpoint__', ['oversized'])).rejects.toSatisfy(isQueryStoreValueTooLarge);
    await store.setCheckpoint('healthy', { seq: 2 });
    expect(await store.getCheckpoint('healthy')).toEqual({ seq: 2 });
    const inspector = new DatabaseSync(dbPath);
    try {
      expect(inspector.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='rows_checkpoint_cover'").get()).toBeDefined();
    } finally { inspector.close(); }
  }, 60_000);

  it('aggregates worker operations and timings by operation and collection category without recording raw names or payloads', async () => {
    const store = open() as SqliteQueryStore;
    const secretKey = 'session-secret-key-1234';
    const secretValue = 'private-payload-value-5678';
    await store.setCheckpoint('manifest', { seq: 1 });
    await store.put('other', secretKey, { text: secretValue });
    await store.put('session:v9:g1', secretKey, { id: secretKey, workspaceId: 'ws', createdAt: 1, updatedAt: 2, archived: false }, { columns: { updatedAt: 2 } });
    await store.put('sidebarUnit:v9:g1', `s:${secretKey}`, { id: secretKey }, { columns: { sortAt: 2 } });
    await store.put('__message_history_spill__', secretKey, { text: secretValue });
    await store.put('__query_staging_v1__', 'owner', { id: 'owner', source: 'source-secret-9999' });
    await store.batch([
      { kind: 'put', collection: '__checkpoint__', key: 'manifest', value: { seq: 2 } },
      { kind: 'put', collection: 'other', key: `${secretKey}-2`, value: { text: secretValue } },
    ]);
    await store.getCheckpoint('manifest');
    await store.get('__checkpoint__', 'missing');
    await store.get('other', secretKey);
    await store.get('__message_history_spill__', secretKey);
    await store.get('session:v9:g1', secretKey);
    await store.getMany('session:v9:g1', [secretKey]);
    await store.query('sidebarUnit:v9:g1').where({}).execute();
    await store.sidebarPage!({
      sessionCollection: 'session:v9:g1',
      unitCollection: 'sidebarUnit:v9:g1',
      unitColumn: 'sortAt',
      recencyField: 'updatedAt',
      filter: { archived: 'include', privacy: 'include' },
      sort: 'updated_desc',
      limit: 10,
      memberLimit: 10,
      maxRows: 100,
      revisionCheckpointKey: 'manifest',
    });
    await expect(store.put('other', 'oversized', { text: 'x'.repeat(QUERY_STORE_MAX_VALUE_BYTES + 1) })).rejects.toSatisfy(isQueryStoreValueTooLarge);
    const stats = store.workerStats();
    const serialized = JSON.stringify(stats);
    expect(serialized).not.toContain(secretKey);
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain('manifest');
    expect(serialized).not.toContain('source-secret-9999');
    expect(stats.some((stat) => stat.operation === 'close')).toBe(false);
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'get', collection: 'checkpoint', count: 2, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'get', collection: 'other', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'get', collection: 'message_spill', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'get', collection: 'session', count: 2, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'batch', collection: 'checkpoint', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'batch', collection: 'message_spill', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'batch', collection: 'mixed', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'batch', collection: 'staging', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'batch', collection: 'session', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'batch', collection: 'sidebar', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'batch', collection: 'other', count: 2, errors: 1 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'query', collection: 'sidebar', count: 1, errors: 0 }));
    expect(stats).toContainEqual(expect.objectContaining({ operation: 'sidebarPage', collection: 'sidebar', count: 1, errors: 0 }));
    for (const stat of stats) {
      expect(stat.count).toBeGreaterThan(0);
      expect(stat.errors).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(stat.waitMs) && stat.waitMs >= 0).toBe(true);
      expect(Number.isFinite(stat.execMs) && stat.execMs >= 0).toBe(true);
      expect(stat.maxWaitMs).toBeGreaterThanOrEqual(0);
      expect(stat.maxWaitMs).toBeLessThanOrEqual(stat.waitMs);
      expect(stat.maxExecMs).toBeGreaterThanOrEqual(0);
      expect(stat.maxExecMs).toBeLessThanOrEqual(stat.execMs);
      expect(stat.waitMs).toBeLessThan(60_000);
      expect(stat.execMs).toBeLessThan(60_000);
    }
    await store.close();
  }, 60_000);
});
