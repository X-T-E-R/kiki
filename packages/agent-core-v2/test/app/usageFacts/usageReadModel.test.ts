import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IUsageFactStore, UsageFactStore } from '#/app/usageFacts/usageFactStore';
import { IRetainedUsageService } from '#/app/retainedUsage/retainedUsage';
import { RetainedUsageService } from '#/app/retainedUsage/retainedUsageService';
import { IEventService } from '#/app/event/event';
import { IUsageReadModel, type UsageReadModelQuery } from '#/persistence/interface/usageReadModel';
import { UsageReadModelWorker } from '#/persistence/backends/sqlite/usageHost';
import { configureUsageReadModelWorkerRuntime } from '#/persistence/backends/sqlite/usageProtocol';
import { SqliteUsageReadModel } from '#/persistence/backends/sqlite/sqliteUsageReadModel';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IFileSystemStorageService, StorageError, StorageErrors } from '#/persistence/interface/storage';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { drainQueryStoreDisposals } from '#/persistence/queryStoreDisposals';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubLog } from '../../_base/log/stubs';

const SCOPE = 'sessions/example/session/agents/main';
const usage = (inputOther: number, output = 0) => ({ inputOther, output, inputCacheRead: 0, inputCacheCreation: 0 });
const record = (time: number, inputOther = 10, output = 0) => ({ type: 'usage.record', time, model: 'example', modelAlias: 'alias', agentId: 'main', turnId: 1, usageKnown: true, usage: usage(inputOther, output) });
const query: UsageReadModelQuery = { granularity: 'five_hour', dimension: 'model', models: [], providers: [], profiles: [], agentIds: [], workspaceIds: [], includeArchived: true, timezoneOffsetMinutes: 0, pageSize: 25, quotes: [{ model: 'example', inputOther: 0.1 }], drilldownSessionLimit: 100, drilldownTurnLimit: 100 };

describe('Usage source read model', () => {
  let home: string;
  let ix: TestInstantiationService;
  let storage: InMemoryStorageService;
  let model: IUsageReadModel;
  let facts: IUsageFactStore;
  let logs: IAppendLogStore;
  function open(): void {
    ix = new TestInstantiationService();
    ix.stub(IBootstrapService, stubBootstrap(home));
    ix.stub(ILogService, stubLog());
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    ix.set(IAtomicDocumentStore, new SyncDescriptor(JsonAtomicDocumentStore));
    ix.set(IUsageReadModel, new SyncDescriptor(SqliteUsageReadModel));
    ix.set(IUsageFactStore, new SyncDescriptor(UsageFactStore));
    ix.set(IRetainedUsageService, new SyncDescriptor(RetainedUsageService));
    ix.stub(IEventService, { publish: () => {} });
    model = ix.get(IUsageReadModel);
    facts = ix.get(IUsageFactStore);
    logs = ix.get(IAppendLogStore);
  }
  async function catalog(): Promise<void> {
    await facts.summary(SCOPE);
    await model.catalog([{ id: 'session', workspaceId: 'example', createdAt: 0, updatedAt: 1, archived: false, deleted: false }], [{ source: SCOPE, workspaceId: 'example', sessionId: 'session' }], true);
  }
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'usage-read-model-')); storage = new InMemoryStorageService(); open(); });
  afterEach(async () => { await model.close(); await ix.dispose(); await drainQueryStoreDisposals(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); });

  it('keeps the shutdown worker referenced until exit after its close acknowledgement', async () => {
    const workerEntry = join(home, 'delayed-close.mjs');
    const clientEntry = join(home, 'close-client.mts');
    await writeFile(workerEntry, `
      import { parentPort } from 'node:worker_threads';
      parentPort.on('message', ({ id, operation }) => {
        parentPort.postMessage({ id, result: undefined });
        if (operation.type === 'close') setTimeout(() => parentPort.close(), 200);
      });
    `);
    await writeFile(clientEntry, `
      import { UsageReadModelWorker } from ${JSON.stringify(new URL('../../../src/persistence/backends/sqlite/usageHost.ts', import.meta.url).href)};
      import { configureUsageReadModelWorkerRuntime } from ${JSON.stringify(new URL('../../../src/persistence/backends/sqlite/usageProtocol.ts', import.meta.url).href)};
      configureUsageReadModelWorkerRuntime(${JSON.stringify(workerEntry)});
      const worker = new UsageReadModelWorker('unused', false);
      await worker.request({ type: 'source', source: '' });
      await worker.close();
      console.log('worker closed');
    `);
    const result = await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), clientEntry], {
      env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) },
      timeout: 10_000,
    });
    expect(result.stdout.trim()).toBe('worker closed');
    expect(result.stderr).not.toContain('unsettled top-level await');
  });

  it('projects canonical commits, preserves duplicate ordinals and backdated appends, and reprices without wire reads', async () => {
    logs.append(SCOPE, 'wire.jsonl', record(2));
    logs.append(SCOPE, 'wire.jsonl', record(2));
    logs.append(SCOPE, 'wire.jsonl', record(3, 0, 1));
    await logs.flush();
    await catalog();
    const result = await model.query(query);
    expect(result.total).toMatchObject({ usage: usage(20, 1), cost: 2, costUnknown: true, knownRecords: 3 });
    expect(result.trend[0]).toMatchObject({ key: '0', requests: 3, turns: 1, groups: [{ key: 'alias' }] });
    expect((await facts.summary(SCOPE)).totals?.byModelMask).toEqual({ example: { 1: usage(20), 2: usage(0, 1) } });
    logs.append(SCOPE, 'wire.jsonl', record(1, 5));
    await logs.flush(); await facts.summary(SCOPE);
    expect((await model.query(query)).total).toMatchObject({ usage: usage(25, 1), cost: 2.5, knownRecords: 4 });
    const priced = await model.query({ ...query, quotes: [{ model: 'example', inputOther: 0.1, output: 2 }] });
    expect(priced.total).toMatchObject({ cost: 4.5, costUnknown: false });
    const snapshots = await model.summaries([SCOPE, 'sessions/example/session/agents/missing']);
    expect(snapshots[SCOPE]).toEqual(await model.summary(SCOPE));
    expect(snapshots['sessions/example/session/agents/missing']).toEqual({ head: undefined });
  });

  it('reads exact boundary facts when an hourly group crosses a range or timezone bucket', async () => {
    const edge = 18_000_000 - 17 * 60_000;
    for (const value of [record(edge - 1, 3), record(edge + 1, 7), { ...record(edge + 2, 5), modelAlias: 'other', provider: 'provider', profileName: 'profile', parentAgentId: 'parent' }]) logs.append(SCOPE, 'wire.jsonl', value);
    await logs.flush(); await catalog();
    const split = await model.query({ ...query, timezoneOffsetMinutes: 17 });
    expect(split.trend.map((item) => ({ start: item.startAt, requests: item.requests, input: item.groups.reduce((total, group) => total + group.usage.inputOther, 0) }))).toEqual([{ start: -1_020_000, requests: 1, input: 3 }, { start: edge, requests: 2, input: 12 }]);
    expect((await model.query({ ...query, startAt: edge, endAt: edge + 2 })).total).toMatchObject({ usage: usage(7), knownRecords: 1 });
    const filtered = await model.query({ ...query, dimension: 'provider', providers: ['provider'], profiles: ['profile'], agentIds: ['main'], models: ['other'] });
    expect(filtered.total).toMatchObject({ usage: usage(5), knownRecords: 1 });
    expect(filtered.trend[0]?.groups[0]).toMatchObject({ key: 'provider:"provider"', parentAgentId: 'parent', profileName: 'profile', modelAlias: 'other' });
    expect((await model.read(SCOPE)).records).toHaveLength(3);
  });

  it('backfills an older typed database in bounded restartable pages and invalidates old query revisions', async () => {
    const count = 32770;
    const checkpoint = { generation: 'legacy', offset: count, size: count, mtimeMs: 1, boundaryHash: '', valid: true };
    await model.apply({ source: SCOPE, progress: { batchStart: 0, offset: count, ordinal: count }, records: Array.from({ length: count }, (_, time) => record(time)), publish: { start: 0, checkpoint, journalSize: count } });
    await catalog();
    const original = await model.query(query);
    await model.close(); await ix.dispose(); await drainQueryStoreDisposals();
    const { DatabaseSync } = await import('node:sqlite');
    let database = new DatabaseSync(join(home, 'cache/usage-read-model-v2/index.sqlite'));
    database.exec('DROP TABLE source_hour_total_v1; DROP TABLE source_hour_head_v1'); database.close();
    open();
    await catalog();
    database = new DatabaseSync(join(home, 'cache/usage-read-model-v2/index.sqlite'), { readOnly: true });
    expect(database.prepare('SELECT ordinal FROM source_hour_head_v1 WHERE source=?').get(SCOPE)?.['ordinal']).toBe(32768); database.close();
    const follower = new TestInstantiationService();
    follower.stub(IBootstrapService, stubBootstrap(home)); follower.stub(ILogService, stubLog());
    follower.set(IUsageReadModel, new SyncDescriptor(SqliteUsageReadModel));
    const readOnly = follower.get(IUsageReadModel);
    try { expect(await readOnly.query(query)).toEqual(original); }
    finally { await readOnly.close(); await follower.dispose(); }
    await model.close(); await ix.dispose(); await drainQueryStoreDisposals();
    const { UsageDatabase } = await import('#/persistence/backends/sqlite/usageDatabase');
    let checks = 0;
    const interrupted = new UsageDatabase(join(home, 'cache/usage-read-model-v2/index.sqlite'), true, () => { if (++checks === 3) throw new Error('cancel migration'); });
    try { expect(() => interrupted.execute({ type: 'maintain' })).toThrow('cancel migration'); }
    finally { interrupted.execute({ type: 'close' }); }
    database = new DatabaseSync(join(home, 'cache/usage-read-model-v2/index.sqlite'), { readOnly: true });
    expect(database.prepare('SELECT ordinal FROM source_hour_head_v1 WHERE source=?').get(SCOPE)?.['ordinal']).toBe(32768); database.close();
    open();
    const rebuilt = await model.query(query);
    expect(rebuilt.revision).not.toBe(original.revision);
    expect({ ...rebuilt, revision: original.revision }).toEqual(original);
    await expect(model.query({ ...query, expectedRevision: original.revision })).rejects.toMatchObject({ code: 'usage.revision_changed' });
    database = new DatabaseSync(join(home, 'cache/usage-read-model-v2/index.sqlite'), { readOnly: true });
    expect(database.prepare('SELECT sum(record_count) AS records FROM source_hour_total_v1 WHERE source=?').get(SCOPE)?.['records']).toBe(count);
    expect(database.prepare('PRAGMA user_version').get()?.['user_version']).toBe(2); database.close();
  }, 15000);

  it('keeps fractional tokens on the fact path instead of rounding an hourly aggregate', async () => {
    for (const value of [record(1, 0.1), record(2, 0.2), record(3, 0.3)]) logs.append(SCOPE, 'wire.jsonl', value);
    await logs.flush(); await catalog();
    const result = await model.query(query);
    expect(result.total).toMatchObject({ usage: usage(0.6), knownRecords: 3 });
    expect(result.total.cost).toBeCloseTo(0.06, 12);
  });

  it('retains finite known costs in total, bucket and session results when record costs overflow', async () => {
    logs.append(SCOPE, 'wire.jsonl', record(1, 1));
    logs.append(SCOPE, 'wire.jsonl', record(2, 1));
    await logs.flush(); await catalog();
    const result = await model.query({ ...query, quotes: [{ model: 'example', inputOther: 1e308 }] });
    expect(result.total).toMatchObject({ cost: 1e308, costUnknown: true, knownRecords: 2, usage: usage(2) });
    expect(result.trend[0]?.groups[0]).toMatchObject({ cost: 1e308, costUnknown: true });
    expect(result.sessions[0]).toMatchObject({ cost: 1e308, costUnknown: true });
    expect(await model.models()).toEqual(['example']);
  });

  it('rolls back every page when a batched import has a changed continuation', async () => {
    const first = { source: SCOPE, progress: { batchStart: 0, offset: 10, ordinal: 1 }, records: [record(1)] };
    const second = { source: SCOPE, expected: { batchStart: 0, offset: 9, ordinal: 1 }, progress: { batchStart: 0, offset: 20, ordinal: 2 }, records: [record(2)] };
    expect(await model.applyBatch([first, second])).toBe(false);
    expect(await model.progress(SCOPE)).toBeUndefined();
    expect(await model.source(SCOPE)).toBeUndefined();
    expect(await model.applyBatch([first, { ...second, expected: first.progress }])).toBe(true);
    expect(await model.progress(SCOPE)).toEqual(second.progress);
  });

  it('keeps staged facts invisible and resumes a large batch across budgets and process restart', async () => {
    const checkpoint = { generation: 'legacy', offset: 100, size: 100, mtimeMs: 1, boundaryHash: '', valid: true };
    const records = Array.from({ length: 1200 }, (_, time) => ({ ...record(time), sourceAgentId: 'main' }));
    const { createHash } = await import('node:crypto');
    const directory = `cache/usage-facts-v1/${createHash('sha256').update(SCOPE).digest('hex')}`;
    await storage.write(directory, 'facts.jsonl', Buffer.from(`${JSON.stringify({ version: 1, start: 0, checkpoint, records })}\n`));
    const first = await facts.summary(SCOPE, undefined, { budget: { remainingRecords: 100 } });
    expect(first.readComplete).toBe(false);
    expect((await model.summary(SCOPE)).totals).toBeUndefined();
    const progress = await model.progress(SCOPE);
    expect(progress?.ordinal).toBeGreaterThan(0);
    await model.close(); await ix.dispose(); await drainQueryStoreDisposals(); open();
    let result = await facts.summary(SCOPE, undefined, { budget: { remainingRecords: 100 } });
    expect((await model.progress(SCOPE))!.offset).toBeGreaterThan(progress!.offset);
    for (let count = 0; result.readComplete === false && count < 20; count++) result = await facts.summary(SCOPE, undefined, { budget: { remainingRecords: 100 } });
    expect(result.readComplete).not.toBe(false);
    expect(result.totals?.knownUsageRecords).toBe(1200);
    expect((await facts.read(SCOPE)).records).toHaveLength(1200);
  });

  it('publishes managed rewrite as one generation and invalidates version-bound query pages', async () => {
    logs.append(SCOPE, 'wire.jsonl', record(1)); await logs.flush(); await catalog();
    const old = await model.query(query);
    await logs.rewrite(SCOPE, 'wire.jsonl', [record(2, 7)]); await facts.summary(SCOPE);
    const changed = await model.query(query);
    expect(changed.total.usage.inputOther).toBe(7);
    expect(changed.revision).not.toBe(old.revision);
    await expect(model.query({ ...query, expectedRevision: old.revision })).rejects.toMatchObject({ code: 'usage.revision_changed' });
  });

  it('continues retained transactions across a smaller budget and restart without publishing uncommitted payload', async () => {
    const key = 'deleted-sessions-v2.jsonl';
    logs.append('store', key, { kind: 'session', version: 1, id: 'deleted', workspaceId: 'example', recordCount: 3 });
    logs.append('store', key, { kind: 'meta', createdAt: 0, updatedAt: 1, archived: false, deleted: true, deletedAt: 2, complete: true });
    for (let time = 1; time <= 3; time++) logs.append('store', key, { kind: 'record', record: record(time) });
    logs.append('store', key, { kind: 'commit' });
    await logs.flush();
    const budget = { deadlineAt: Date.now() + 10000, recordLimit: 3 };
    const first = await ix.get(IRetainedUsageService).listDeletedSessions(budget);
    expect(first).toMatchObject({ complete: false, items: [], scannedRecords: 3 });
    await model.close(); await ix.dispose(); await drainQueryStoreDisposals(); open();
    let result = await ix.get(IRetainedUsageService).listDeletedSessions(budget);
    for (let attempt = 0; !result.complete && attempt < 3; attempt++) result = await ix.get(IRetainedUsageService).listDeletedSessions(budget);
    expect(result.complete).toBe(true);
    expect(result.items[0]?.records).toHaveLength(3);
    expect((await model.query(query)).total).toMatchObject({ cost: 3, knownRecords: 3 });
  });

  it.each(['unwritten', 'partial', 'unsynced'] as const)('recovers the original operation after an %s append without duplicating its Usage', async (failureMode) => {
    const key = 'session-operations-v1.jsonl';
    const session = { id: 'operation-history', workspaceId: 'example', createdAt: 0, updatedAt: 1, archived: false };
    const service = ix.get(IRetainedUsageService);
    const operation = { ...record(1, 7), turnId: undefined, provider: 'selected', requestKind: 'output_layer' };
    const append = storage.append.bind(storage);
    const calls: Uint8Array[] = [];
    let blocked = true;
    let written = 0;
    const failure = new StorageError(StorageErrors.codes.STORAGE_DISK_FULL, 'no space left on device', { details: { errno: 'ENOSPC', committed: failureMode !== 'unwritten' } });
    storage.append = async (scope, file, bytes, options) => {
      if (file !== key) { await append(scope, file, bytes, options); return; }
      calls.push(bytes.slice());
      if (!blocked) { await append(scope, file, bytes, options); return; }
      if (calls.length === 1 && failureMode !== 'unwritten') {
        written = failureMode === 'partial' ? 11 : bytes.byteLength;
        await append(scope, file, bytes.subarray(0, written), options);
      }
      throw failure;
    };
    const receipt = await service.recordOperation(session, operation).catch((error: unknown) => error);
    const budget = { deadlineAt: Date.now() + 10_000, recordLimit: 100 };
    expect(service.operationWritesPending).toBe(true);
    expect(await service.readOperationSummary(session.workspaceId, session.id, budget)).toMatchObject({ complete: false });
    await expect(storage.acquireLock('store', 'session-operations-v1.lock')).rejects.toMatchObject({ code: 'storage.locked' });
    const failedAttempts = calls.length;
    blocked = false;
    expect(await service.readOperationSummary(session.workspaceId, session.id, budget)).toMatchObject({ complete: true, totals: { records: 1, usage: usage(7) } });
    expect(service.operationWritesPending).toBe(false);
    expect(receipt).toBeUndefined();
    expect(calls.slice(failedAttempts)).toEqual([calls[0]!.subarray(written)]);
    expect(await model.query(query)).toMatchObject({ total: { usage: usage(7), knownRecords: 1 } });
    const exportUsage = async () => {
      const events = [];
      for await (const event of service.readExportUsage!(false)) if (event.kind !== 'progress') events.push(event);
      return events;
    };
    expect(await exportUsage()).toEqual([expect.objectContaining({ kind: 'operation', record: expect.objectContaining({ time: 1, usage: usage(7) }) })]);
    await service.recordOperation(session, { ...operation, time: 2, usage: usage(5) });
    expect(await service.readOperationSummary(session.workspaceId, session.id, budget)).toMatchObject({ complete: true, totals: { records: 2, usage: usage(12) } });
    expect(await model.query(query)).toMatchObject({ total: { usage: usage(12), knownRecords: 2 } });
    expect(await exportUsage()).toHaveLength(2);
  });

  it('persists independent operation usage across budgets and restart without a turn journal or duplicate accounting', async () => {
    const session = { id: 'operation-history', workspaceId: 'example', createdAt: 0, updatedAt: 1, archived: false };
    const service = ix.get(IRetainedUsageService);
    const operation = { ...record(1, 7), turnId: undefined, provider: 'selected', requestKind: 'output_layer' };
    await service.recordOperation(session, operation);
    await service.recordOperation(session, { ...operation, time: 2, usage: usage(0), usageKnown: false });
    await service.recordOperation(session, { ...operation, time: 3, usage: usage(5) });
    const first = await service.readOperationSummary('example', session.id, { deadlineAt: Date.now() + 10000, recordLimit: 1 });
    expect(first).toMatchObject({ complete: false, totals: { usage: usage(7), records: 1 } });
    expect(await storage.size('sessions/example/operation-history/agents/main', 'wire.jsonl')).toBeUndefined();
    await model.close(); await ix.dispose(); await drainQueryStoreDisposals(); open();
    const resumed = await ix.get(IRetainedUsageService).readOperationSummary('example', session.id, { deadlineAt: Date.now() + 10000, recordLimit: 100 });
    expect(resumed).toMatchObject({ complete: true, totals: { usage: usage(12), records: 3, knownUsageRecords: 2, partial: true } });
    await model.catalog([{ ...session, deleted: false }], [], true);
    const filtered = { ...query, providers: ['selected'], agentIds: ['main'], workspaceIds: ['example'], dimension: 'session' as const };
    expect(await model.query(filtered)).toMatchObject({ total: { usage: usage(12), knownRecords: 2, missingRecords: 1 }, sessionCount: 1, incompleteSessions: 0 });
    await ix.get(IRetainedUsageService).prepareReadModel!({ deadlineAt: Date.now() + 10000, recordLimit: 100 });
    expect((await model.query(filtered)).total.usage).toEqual(usage(12));
    await model.catalog([{ ...session, deleted: false, archived: true }], [], true);
    expect((await model.query({ ...filtered, includeArchived: false })).total.knownRecords).toBe(0);
    expect((await model.query(filtered)).total.knownRecords).toBe(2);
    const exported = [];
    for await (const event of ix.get(IRetainedUsageService).readExportUsage!(false)) if (event.kind === 'operation') exported.push(event);
    expect(exported).toHaveLength(3);
    await ix.get(IRetainedUsageService).retainDeletedSession({ ...session, archived: true });
    await ix.get(IRetainedUsageService).prepareReadModel!({ deadlineAt: Date.now() + 10000, recordLimit: 100 });
    await model.catalog([], [], true);
    expect(await model.query(filtered)).toMatchObject({ includesDeletedSessions: true, total: { usage: usage(12), knownRecords: 2, missingRecords: 1 }, sessionCount: 1 });
    await logs.rewrite('store', 'session-operations-v1.jsonl', []);
    await ix.get(IRetainedUsageService).prepareReadModel!({ deadlineAt: Date.now() + 10000, recordLimit: 100 });
    expect((await model.query(filtered)).total.knownRecords).toBe(0);
    expect(await ix.get(IRetainedUsageService).readOperationSummary('example', session.id, { deadlineAt: Date.now() + 10000, recordLimit: 100 })).toMatchObject({ complete: true, totals: { usage: usage(0), records: 0 } });
  });

  it.each(['agentless', 'missing-wire', 'damaged-wire'] as const)('retains an operation-only deletion with truthful %s coverage', async (coverage) => {
    const session = { id: 'operation-only', workspaceId: 'example', createdAt: 1, updatedAt: 1, archived: false };
    const service = ix.get(IRetainedUsageService);
    const scope = `sessions/${session.workspaceId}/${session.id}`;
    const complete = coverage === 'agentless';
    await ix.get(IAtomicDocumentStore).set(scope, 'state.json', { ...session, version: 2, agents: complete ? {} : { main: { type: 'main' } } });
    if (coverage === 'damaged-wire') await storage.write(`${scope}/agents/main`, 'wire.jsonl', Buffer.from('{damaged\n'));
    await service.recordOperation(session, { ...record(1, 7), requestKind: 'output_layer' });
    await model.catalog([{ ...session, deleted: false }], [], true);
    expect(await service.retainDeletedSession(session)).toMatchObject({ deleted: true, complete, records: [] });
    await service.prepareReadModel!({ deadlineAt: Date.now() + 10000, recordLimit: 100 });
    await model.catalog([], [], true);
    expect(await model.query(query)).toMatchObject({ includesDeletedSessions: true, incompleteSessions: complete ? 0 : 1, total: { usage: usage(7), knownRecords: 1 } });
    const events = [];
    for await (const event of service.readExportUsage!(false)) if (event.kind !== 'progress') events.push(event);
    expect(events).toEqual([
      expect.objectContaining({ kind: 'session', snapshot: expect.objectContaining({ complete, records: [] }) }),
      expect.objectContaining({ kind: 'operation', record: expect.objectContaining({ usage: usage(7) }) }),
    ]);
  });

  it.each(['stat', 'without-stat', 'legacy-checkpoint'] as const)('replaces visible operation changes and imports appends incrementally with %s', async (mode) => {
    const key = 'session-operations-v1.jsonl';
    const ledger = `retained-ledger:${key}`;
    if (mode !== 'stat') Object.defineProperty(storage, 'stat', { value: undefined, configurable: true });
    const session = { id: 'operation-edits', workspaceId: 'example', createdAt: 1, updatedAt: 1, archived: false };
    const service = ix.get(IRetainedUsageService);
    const operation = { ...record(1, 7), turnId: undefined, requestKind: 'output_layer' };
    const budget = { deadlineAt: Date.now() + 10000, recordLimit: 100 };
    const read = () => service.readOperationSummary(session.workspaceId, session.id, budget);
    const baseMtime = storage.mtime.bind(storage);
    let revision = 0;
    storage.mtime = async (scope, file) => file === key ? revision : baseMtime(scope, file);
    await service.recordOperation(session, operation);
    expect(await read()).toMatchObject({ complete: true, totals: { records: 1, usage: usage(7) } });
    if (mode === 'legacy-checkpoint') {
      const saved = (await model.progress(ledger))!;
      const parser = { ...saved.parser } as { stat?: unknown };
      delete parser.stat;
      expect(await model.apply({ source: ledger, expected: saved, progress: { ...saved, parser }, records: [] })).toBe(true);
      delete (storage as Partial<InMemoryStorageService>).stat;
      expect(await service.readModelImportProgress!()).toContainEqual(expect.objectContaining({ source: ledger, complete: false, readBytes: 0 }));
      expect(await service.prepareReadModel!(budget)).toMatchObject({ complete: true, scannedRecords: 1 });
      expect(await read()).toMatchObject({ complete: true, totals: { records: 1, usage: usage(7) } });
    }
    const original = (await storage.read('store', key))!;
    const edited = Buffer.from(Buffer.from(original).toString('utf8').replace('"inputOther":7', '"inputOther":9'));
    expect(edited.byteLength).toBe(original.byteLength);
    await storage.write('store', key, edited);
    if (mode !== 'stat') revision++;
    expect(await read()).toMatchObject({ complete: true, totals: { records: 1, usage: usage(9) } });
    expect(await model.query(query)).toMatchObject({ total: { usage: usage(9), knownRecords: 1 } });
    await service.recordOperation(session, { ...operation, time: 2, usage: usage(5) }); revision++;
    expect(await service.prepareReadModel!(budget)).toMatchObject({ complete: true, scannedRecords: 1 });
    expect(await read()).toMatchObject({ complete: true, totals: { records: 2, usage: usage(14) } });
    await storage.write('store', key, edited); revision++;
    expect(await read()).toMatchObject({ complete: true, totals: { records: 1, usage: usage(9) } });
    expect(await model.query(query)).toMatchObject({ total: { usage: usage(9), knownRecords: 1 } });
    const exported = [];
    for await (const event of service.readExportUsage!(false)) if (event.kind === 'operation') exported.push(event.record.usage.inputOther);
    expect(exported).toEqual([9]);
  });

  it('rejects complete operation export coverage when only the storage revision changes during the read', async () => {
    const key = 'session-operations-v1.jsonl';
    const service = ix.get(IRetainedUsageService);
    storage.mtime = async () => 0;
    await service.recordOperation({ id: 'operation-export', workspaceId: 'example', createdAt: 1, updatedAt: 1, archived: false }, { ...record(1, 9), requestKind: 'output_layer' });
    const iterator = service.readExportUsage!(false);
    let event = await iterator.next();
    while (!event.done && event.value.kind !== 'operation') event = await iterator.next();
    expect(event).toMatchObject({ done: false, value: { kind: 'operation', record: { usage: usage(9) } } });
    const before = await storage.stat('store', key);
    await storage.write('store', key, (await storage.read('store', key))!);
    const after = await storage.stat('store', key);
    expect(after?.identity).toBe(before?.identity);
    expect(after?.size).toBe(before?.size);
    expect(after?.revision).not.toBe(before?.revision);
    expect(await iterator.next()).toEqual({ done: false, value: { kind: 'incomplete' } });
    expect(await iterator.next()).toEqual({ done: true, value: { operationsComplete: false } });
  });

  it('retires a replaced retained ledger and rejects mismatched ephemeral commits', async () => {
    const key = 'ephemeral-totals-v1.jsonl';
    const service = ix.get(IRetainedUsageService);
    const budget = { deadlineAt: Date.now() + 10000, recordLimit: 100 };
    const payload = { kind: 'record', record: { ...record(1), workspaceId: 'example' } };
    for (const value of [{ kind: 'source', sourceId: 'first', recordCount: 1 }, payload, { kind: 'commit', sourceId: 'first' }]) logs.append('store', key, value);
    await logs.flush();
    expect((await service.listEphemeralUsage!(budget)).items).toHaveLength(1);
    expect((await model.query(query)).total.knownRecords).toBe(1);
    await logs.rewrite('store', key, [{ kind: 'source', sourceId: 'second', recordCount: 1 }, payload, { kind: 'commit', sourceId: 'wrong' }]);
    const failed = await service.listEphemeralUsage!(budget);
    expect(failed.complete).toBe(false);
    expect((await model.query(query)).total.knownRecords).toBe(1);
    await logs.rewrite('store', key, []);
    expect(await service.listEphemeralUsage!(budget)).toMatchObject({ items: [], complete: true });
    expect((await model.query(query)).total.knownRecords).toBe(0);
  });

  it('publishes an initial committed prefix with incomplete coverage and resumes it after restart', async () => {
    const checkpoint = { generation: 'first', offset: 5, size: 10, mtimeMs: 1, boundaryHash: '', valid: true };
    await model.apply({ source: SCOPE, progress: { batchStart: 0, offset: 50, ordinal: 1 }, records: [record(1, 10)], publish: { start: 0, checkpoint, journalSize: 100 } });
    await catalog();
    expect((await model.source(SCOPE))?.pendingCheckpoint).toBeUndefined();
    expect((await model.query(query))).toMatchObject({ total: { usage: usage(10), knownRecords: 1 }, incompleteSessions: 1 });
    await model.close(); await ix.dispose(); await drainQueryStoreDisposals(); open();
    await model.apply({ source: SCOPE, progress: { batchStart: 50, offset: 100, ordinal: 1 }, records: [record(2, 7)], publish: { start: 5, checkpoint: { ...checkpoint, offset: 10 }, journalSize: 100 } });
    expect((await model.query(query))).toMatchObject({ total: { usage: usage(17), knownRecords: 2 }, incompleteSessions: 0 });
  });

  it('keeps the previous generation visible until a multi-envelope rewrite completes after restart', async () => {
    const publish = (generation: string, offset: number) => ({ generation, offset, size: 10, mtimeMs: 1, boundaryHash: '', valid: true });
    await model.apply({ source: SCOPE, progress: { batchStart: 0, offset: 50, ordinal: 1 }, records: [record(1, 10)], publish: { start: 0, checkpoint: publish('old', 10), journalSize: 50 } });
    await catalog();
    await model.apply({ source: SCOPE, progress: { batchStart: 50, offset: 100, ordinal: 1 }, records: [record(2, 7)], publish: { start: 0, checkpoint: publish('new', 5), journalSize: 150 } });
    expect((await model.source(SCOPE))?.pendingCheckpoint?.offset).toBe(5);
    expect((await model.query(query)).total.usage.inputOther).toBe(10);
    await model.close(); await ix.dispose(); await drainQueryStoreDisposals(); open();
    await model.apply({ source: SCOPE, progress: { batchStart: 100, offset: 150, ordinal: 1 }, records: [record(3, 8)], publish: { start: 5, checkpoint: publish('new', 10), journalSize: 150 } });
    expect((await model.source(SCOPE))?.pendingCheckpoint).toBeUndefined();
    expect((await model.query(query)).total).toMatchObject({ usage: usage(15), knownRecords: 2 });
  });

  it('separates known subtotals, explicit unknown nonzero, legacy zero and genuine known zero', async () => {
    for (const value of [record(1, 10), { ...record(2, 7), usageKnown: false }, { ...record(3, 0), usageKnown: undefined }, record(4, 0)]) logs.append(SCOPE, 'wire.jsonl', value);
    await logs.flush(); await catalog();
    const result = await model.query(query);
    expect(result.total).toEqual({ usage: usage(10), cost: 1, costUnknown: true, knownRecords: 2, missingRecords: 1, legacyZeroRecords: 1 });
    expect(result.unknownPriceModels).toEqual([]);
    expect(result.sessions[0]?.unknownPriceModels).toEqual([]);
    expect((await facts.summary(SCOPE)).totals).toMatchObject({ version: 2, records: 4, knownUsageRecords: 2, partial: true, usage: usage(10) });
  });

  it('admits a read-only follower without allowing it to mutate the elected writer', async () => {
    logs.append(SCOPE, 'wire.jsonl', record(1)); await logs.flush(); await catalog();
    const follower = new TestInstantiationService();
    follower.stub(IBootstrapService, stubBootstrap(home)); follower.stub(ILogService, stubLog());
    follower.set(IUsageReadModel, new SyncDescriptor(SqliteUsageReadModel));
    const other = follower.get(IUsageReadModel);
    try {
      expect((await other.query(query)).total.knownRecords).toBe(1);
      await expect(other.catalog([], [], true)).rejects.toMatchObject({ code: 'usage.read_only', committed: false });
      const controller = new AbortController(); controller.abort(new Error('cancel read'));
      await expect(other.query(query, controller.signal)).rejects.toThrow('cancel read');
      logs.append(SCOPE, 'wire.jsonl', record(2)); await logs.flush(); await facts.summary(SCOPE);
      expect((await other.query(query)).total.knownRecords).toBe(2);
    } finally { await other.close(); await follower.dispose(); }
  });

  it('reopens a dead writer and refuses a database from a newer schema without changing canonical data', async () => {
    logs.append(SCOPE, 'wire.jsonl', record(1)); await logs.flush(); await catalog();
    const writer = Reflect.get(model, 'writer');
    await Reflect.get(writer, 'worker').terminate();
    logs.append(SCOPE, 'wire.jsonl', record(2)); await logs.flush(); await facts.summary(SCOPE);
    expect((await model.query(query)).total.knownRecords).toBe(2);
    const wire = await storage.read(SCOPE, 'wire.jsonl');
    await model.close(); await ix.dispose(); await drainQueryStoreDisposals();
    const { DatabaseSync } = await import('node:sqlite');
    const database = new DatabaseSync(join(home, 'cache/usage-read-model-v2/index.sqlite'));
    database.exec('PRAGMA user_version=99'); database.close(); open();
    await expect(model.sources()).rejects.toThrow('Unsupported Usage read-model schema');
    expect(await storage.read(SCOPE, 'wire.jsonl')).toEqual(wire);
  });

  it('reconciles repeated staged publications instead of counting them twice', async () => {
    const checkpoint = { generation: 'one', offset: 10, size: 10, mtimeMs: 1, boundaryHash: '', valid: true };
    const page = { source: SCOPE, progress: { batchStart: 0, offset: 50, ordinal: 1 }, records: [record(1)], publish: { start: 0, checkpoint, journalSize: 50 } };
    expect(await model.apply(page)).toBe(true);
    expect(await model.apply({ ...page, progress: { ...page.progress, batchStart: 50, offset: 100 }, publish: { start: 0, checkpoint, journalSize: 100 } })).toBe(true);
    expect((await model.summary(SCOPE)).totals?.records).toBe(1);
    const expected = { batchStart: 100, offset: 110, ordinal: 1 };
    expect(await model.apply({ source: SCOPE, progress: expected, records: [record(2)] })).toBe(true);
    expect(await model.apply({ source: SCOPE, progress: expected, records: [record(2)] })).toBe(false);
  });

  it('prioritizes session privacy operations ahead of queued batch work with 4:1 fairness', async () => {
    const workerEntry = join(home, 'priority-lane.mjs');
    await writeFile(workerEntry, `
      import { parentPort } from 'node:worker_threads';
      const order = [];
      let firstHeld = true;
      parentPort.on('message', ({ id, operation }) => {
        if (operation.type === 'close') {
          parentPort.postMessage({ id, result: undefined });
          parentPort.close();
          return;
        }
        const tag = operation.type === 'setSessionPrivacy'
          ? \`privacy:\${operation.sessionId}\`
          : operation.type === 'source'
            ? \`source:\${operation.source}\`
            : operation.type;
        order.push(tag);
        if (firstHeld) {
          firstHeld = false;
          setTimeout(() => parentPort.postMessage({ id, result: order.slice() }), 30);
          return;
        }
        parentPort.postMessage({ id, result: order.slice() });
      });
    `);
    configureUsageReadModelWorkerRuntime(workerEntry);
    const worker = new UsageReadModelWorker('unused', true);
    try {
      const active = worker.request<string[]>({ type: 'source', source: 'active' });
      const ord1 = worker.request<string[]>({ type: 'source', source: 'ord-1' });
      const ord2 = worker.request<string[]>({ type: 'maintain' });
      const pri1 = worker.request<string[]>({ type: 'setSessionPrivacy', workspaceId: 'w', sessionId: 'p1', private: true });
      const pri2 = worker.request<string[]>({ type: 'setSessionPrivacy', workspaceId: 'w', sessionId: 'p2', private: false });
      const pri3 = worker.request<string[]>({ type: 'isPrivateSession', workspaceId: 'w', sessionId: 'p3' });
      const pri4 = worker.request<string[]>({ type: 'privateSessions' });
      const pri5 = worker.request<string[]>({ type: 'setSessionPrivacy', workspaceId: 'w', sessionId: 'p5', private: true });
      const results = await Promise.all([active, ord1, ord2, pri1, pri2, pri3, pri4, pri5]);
      const finalOrder = results[2];
      expect(finalOrder).toEqual([
        'source:active',
        'privacy:p1',
        'privacy:p2',
        'isPrivateSession',
        'privateSessions',
        'source:ord-1',
        'privacy:p5',
        'maintain',
      ]);
    } finally {
      configureUsageReadModelWorkerRuntime(undefined);
      await worker.close();
    }
  });

  it('aggregates hour granularity directly from source_hour_total_v1 for whole-hour offsets, deduplicates summary turns across buckets, and sorts groups/sessions by tokens or cost', async () => {
    const h0 = Date.parse('2026-11-24T00:15:00Z');
    const h1 = Date.parse('2026-11-24T01:20:00Z');
    const s1 = 'sessions/example/s-high-tokens/agents/main';
    const s2 = 'sessions/example/s-high-cost/agents/main';
    logs.append(s1, 'wire.jsonl', { type: 'usage.record', time: h0, model: 'unpriced-local', modelAlias: 'unpriced-local', agentId: 'main', turnId: 1, usageKnown: true, usage: usage(1000, 500) });
    logs.append(s1, 'wire.jsonl', { type: 'usage.record', time: h1, model: 'unpriced-local', modelAlias: 'unpriced-local', agentId: 'main', turnId: 1, usageKnown: true, usage: usage(500, 0) });
    logs.append(s2, 'wire.jsonl', { type: 'usage.record', time: h0, model: 'priced-model', modelAlias: 'priced-model', agentId: 'main', turnId: 2, usageKnown: true, usage: usage(100, 100) });
    await logs.flush();
    await facts.summary(s1);
    await facts.summary(s2);
    await model.catalog(
      [
        { id: 's-high-tokens', workspaceId: 'example', createdAt: 0, updatedAt: 1, archived: false, deleted: false },
        { id: 's-high-cost', workspaceId: 'example', createdAt: 0, updatedAt: 2, archived: false, deleted: false },
      ],
      [
        { source: s1, workspaceId: 'example', sessionId: 's-high-tokens' },
        { source: s2, workspaceId: 'example', sessionId: 's-high-cost' },
      ],
      true,
    );

    const byTokens = await model.query({
      ...query,
      granularity: 'hour',
      timezoneOffsetMinutes: 480,
      sortBy: 'tokens',
      quotes: [{ model: 'priced-model', inputOther: 0.05, output: 0.05 }],
      pageSize: 1,
    });
    expect(byTokens.trend.map((item) => [item.startAt, item.endAt - item.startAt, item.requests, item.turns])).toEqual([
      [Date.parse('2026-11-24T00:00:00Z'), 3_600_000, 2, 2],
      [Date.parse('2026-11-24T01:00:00Z'), 3_600_000, 1, 1],
    ]);
    expect(byTokens.turnCount).toBe(2);
    expect(byTokens.requestCount).toBe(3);
    expect(byTokens.trend[0]!.groups.map((group) => group.key)).toEqual(['unpriced-local', 'priced-model']);
    expect(byTokens.sessions.map((item) => item.session.id)).toEqual(['s-high-tokens']);
    expect(byTokens.hasMore).toBe(true);
    const page2Tokens = await model.query({
      ...query,
      granularity: 'hour',
      timezoneOffsetMinutes: 480,
      sortBy: 'tokens',
      quotes: [{ model: 'priced-model', inputOther: 0.05, output: 0.05 }],
      pageSize: 1,
      position: [2000, 's-high-tokens'],
    });
    expect(page2Tokens.sessions.map((item) => item.session.id)).toEqual(['s-high-cost']);
    expect(page2Tokens.hasMore).toBe(false);

    const groupTokenSum = byTokens.trend.flatMap((bucket) => bucket.groups).reduce(
      (sum, group) => sum + group.usage.inputOther + group.usage.output + group.usage.inputCacheRead + group.usage.inputCacheCreation,
      0,
    );
    const totalTokens = byTokens.total.usage.inputOther + byTokens.total.usage.output + byTokens.total.usage.inputCacheRead + byTokens.total.usage.inputCacheCreation;
    expect(groupTokenSum).toBe(totalTokens);

    const byCost = await model.query({
      ...query,
      granularity: 'hour',
      timezoneOffsetMinutes: 480,
      sortBy: 'cost',
      quotes: [{ model: 'priced-model', inputOther: 0.05, output: 0.05 }],
      pageSize: 2,
    });
    expect(byCost.trend[0]!.groups.map((group) => group.key)).toEqual(['priced-model', 'unpriced-local']);
    expect(byCost.sessions.map((item) => item.session.id)).toEqual(['s-high-cost', 's-high-tokens']);

    const fractional = await model.query({
      ...query,
      granularity: 'hour',
      timezoneOffsetMinutes: 330,
      quotes: [{ model: 'priced-model', inputOther: 0.05, output: 0.05 }],
    });
    expect(fractional.trend.map((item) => [item.startAt, item.endAt - item.startAt])).toEqual([
      [Date.parse('2026-11-23T23:30:00Z'), 3_600_000],
      [Date.parse('2026-11-24T00:30:00Z'), 3_600_000],
    ]);

    const ephSource = 'retained:ephemeral:example';
    await model.apply({
      source: ephSource,
      progress: { batchStart: 0, offset: 1, ordinal: 1 },
      records: [{ time: h0, model: 'priced-model', usageKnown: true, usage: usage(50, 50) }],
      publish: {
        start: 0,
        checkpoint: { generation: 'eph-1', offset: 1, size: 1, mtimeMs: 1, boundaryHash: '', valid: true },
        journalSize: 1,
        session: { id: ephSource, workspaceId: 'example', createdAt: h0, updatedAt: h0, archived: false, deleted: true, ephemeral: true, complete: true },
      },
    });
    const bySession = await model.query({
      ...query,
      granularity: 'session',
      quotes: [{ model: 'priced-model', inputOther: 0.05, output: 0.05 }],
      pageSize: 10,
    });
    const sessionGroupTokens = bySession.trend.flatMap((bucket) => bucket.groups).reduce(
      (sum, group) => sum + group.usage.inputOther + group.usage.output + group.usage.inputCacheRead + group.usage.inputCacheCreation,
      0,
    );
    const sessionSummaryTokens = bySession.total.usage.inputOther + bySession.total.usage.output + bySession.total.usage.inputCacheRead + bySession.total.usage.inputCacheCreation;
    expect(sessionGroupTokens).toBe(sessionSummaryTokens);
    expect(bySession.trend.reduce((sum, bucket) => sum + bucket.requests, 0)).toBe(bySession.requestCount);
    expect(bySession.trend.map((bucket) => bucket.key)).not.toContain(ephSource);

    const fracSource = 'sessions/example/s-frac/agents/main';
    logs.append(fracSource, 'wire.jsonl', { type: 'usage.record', time: h0, model: 'unpriced-local', agentId: 'main', turnId: 1, usageKnown: true, usage: { inputOther: 0.1, output: 0.1, inputCacheRead: 0, inputCacheCreation: 0 } });
    logs.append(fracSource, 'wire.jsonl', { type: 'usage.record', time: h0 + 1, model: 'unpriced-local', agentId: 'main', turnId: 2, usageKnown: true, usage: { inputOther: 0.2, output: 0.2, inputCacheRead: 0, inputCacheCreation: 0 } });
    await logs.flush();
    await facts.summary(fracSource);
    await model.catalog(
      [
        { id: 's-high-tokens', workspaceId: 'example', createdAt: 0, updatedAt: 1, archived: false, deleted: false },
        { id: 's-high-cost', workspaceId: 'example', createdAt: 0, updatedAt: 2, archived: false, deleted: false },
        { id: 's-frac', workspaceId: 'example', createdAt: h0, updatedAt: h0 + 1, archived: false, deleted: false },
      ],
      [
        { source: s1, workspaceId: 'example', sessionId: 's-high-tokens' },
        { source: s2, workspaceId: 'example', sessionId: 's-high-cost' },
        { source: fracSource, workspaceId: 'example', sessionId: 's-frac' },
      ],
      true,
    );
    const fracPage1 = await model.query({ ...query, granularity: 'hour', sortBy: 'tokens', pageSize: 1, position: [10, 'z'] });
    expect(fracPage1.sessions.map((item) => item.session.id)).toEqual(['s-frac']);
    const fracPage2 = await model.query({
      ...query,
      granularity: 'hour',
      sortBy: 'tokens',
      pageSize: 1,
      position: [fracPage1.sessions[0]!.sortValue, fracPage1.sessions[0]!.session.id],
    });
    expect(fracPage2.sessions.map((item) => item.session.id)).toEqual([]);
  });

  it('keeps a single non-null attribution when legacy records lack it, but nulls genuinely conflicting non-null values', async () => {
    const dayAt = Date.parse('2026-11-25T10:00:00Z');
    logs.append(SCOPE, 'wire.jsonl', {
      type: 'usage.record', time: dayAt, model: 'gateway-x/step-5', provider: 'gateway-x', modelAlias: 'gateway-x/step-5',
      agentId: 'main', turnId: 1, usageKnown: true, usage: usage(600),
    });
    logs.append(SCOPE, 'wire.jsonl', {
      type: 'usage.record', time: dayAt + 60_000, model: 'gateway-x/step-5', provider: 'gateway-x', modelAlias: 'gateway-x/step-5',
      agentId: 'main', turnId: 2, usageKnown: true, usage: usage(300),
    });
    await logs.flush();
    await facts.summary(SCOPE);
    await model.catalog(
      [{ id: 'session', workspaceId: 'example', createdAt: 0, updatedAt: 1, archived: false, deleted: false }],
      [{ source: SCOPE, workspaceId: 'example', sessionId: 'session' }],
      true,
    );
    const dayQuery: UsageReadModelQuery = { ...query, granularity: 'day' };
    const groupOf = async () => {
      const result = await model.query(dayQuery);
      const group = result.trend[0]?.groups.find((item) => item.key === 'gateway-x/step-5');
      expect(group).toBeDefined();
      return group!;
    };
    expect(await groupOf()).toMatchObject({ modelAlias: 'gateway-x/step-5', provider: 'gateway-x', usage: usage(900) });
    const legacySource = 'retained:ephemeral:legacy:1:0';
    const legacyPublish = {
      start: 0,
      checkpoint: { generation: 'legacy-1', offset: 1, size: 1, mtimeMs: 1, boundaryHash: '', valid: true },
      journalSize: 1,
      session: { id: legacySource, workspaceId: 'example', createdAt: dayAt, updatedAt: dayAt, archived: false, deleted: true, ephemeral: true, complete: true },
    };
    await model.apply({
      source: legacySource,
      progress: { batchStart: 0, offset: 1, ordinal: 1 },
      records: [{ time: dayAt, model: 'gateway-x/step-5', usageKnown: true, usage: usage(50) }],
      publish: legacyPublish,
    });
    expect(await groupOf()).toMatchObject({ modelAlias: 'gateway-x/step-5', provider: 'gateway-x', usage: usage(950) });
    const conflictSource = 'retained:ephemeral:conflict:1:0';
    await model.apply({
      source: conflictSource,
      progress: { batchStart: 0, offset: 1, ordinal: 1 },
      records: [{ time: dayAt + 120_000, model: 'gateway-x/step-5', provider: 'other-gateway', modelAlias: 'other-alias', usageKnown: true, usage: usage(25) }],
      publish: { ...legacyPublish, checkpoint: { ...legacyPublish.checkpoint, generation: 'conflict-1' }, session: { ...legacyPublish.session, id: conflictSource } },
    });
    expect(await groupOf()).toMatchObject({ modelAlias: null, provider: null, usage: usage(975) });
  });

  it('retires idle read-only UsageReadModelWorker without retiring writable workers', async () => {
    const database = join(home, 'idle-usage.sqlite');
    const writer = new UsageReadModelWorker(database, true, undefined, 60);
    let reader: UsageReadModelWorker | undefined;
    try {
      await writer.request({ type: 'source', source: '' });
      reader = new UsageReadModelWorker(database, false, undefined, 60);
      await reader.request({ type: 'source', source: '' });

      await vi.waitFor(() => {
        expect(reader!.isIdleRetired).toBe(true);
        expect(reader!.isStopped).toBe(true);
      }, { timeout: 2_000 });

      expect(writer.isIdleRetired).toBe(false);
      expect(writer.isStopped).toBe(false);
      await expect(writer.request({ type: 'source', source: '' })).resolves.toBeUndefined();
    } finally {
      await Promise.all([writer.close(), reader?.close()]);
    }
  });

  it('polls cooperative cancellation during rolled bulk queries and keeps the reader alive for queued source lookups', async () => {
    const database = join(home, 'cancel-bulk-usage.sqlite');
    const writer = new UsageReadModelWorker(database, true);
    let reader: UsageReadModelWorker | undefined;
    try {
      const baseTime = Date.UTC(2026, 2, 1, 0, 0, 0);
      const sourceCount = 60;
      const sessions = Array.from({ length: sourceCount }, (_, index) => ({
        workspaceId: 'ws',
        id: `s-${index}`,
        title: `S ${index}`,
        createdAt: baseTime,
        updatedAt: baseTime,
        archived: false,
        deleted: false,
        ephemeral: false,
      }));
      await writer.request({
        type: 'catalog',
        sessions,
        sources: sessions.map((session) => ({ source: `sessions/ws/${session.id}/agents/main`, workspaceId: 'ws', sessionId: session.id, kind: 'wire' as const })),
        inventory: true,
      });
      for (let index = 0; index < sourceCount; index++) {
        const source = `sessions/ws/s-${index}/agents/main`;
        const records = Array.from({ length: 12 }, (_, hour) => ({
          time: baseTime + hour * 3_600_000,
          model: 'model-a',
          modelAlias: 'alias-a',
          provider: 'prov-a',
          agentId: 'main',
          sourceAgentId: 'main',
          usageKnown: true,
          usage: usage(10 + hour),
        }));
        await writer.request({
          type: 'apply',
          page: {
            source,
            progress: { batchStart: 0, offset: 1, ordinal: records.length },
            records,
            publish: {
              start: 0,
              checkpoint: { generation: `gen-${index}`, offset: 1, size: 1, mtimeMs: 1, boundaryHash: '', valid: true },
              journalSize: 1,
            },
          },
        });
      }

      const query = {
        granularity: 'day' as const,
        dimension: 'model' as const,
        sortBy: 'tokens' as const,
        timezoneOffsetMinutes: 480,
        includeArchived: true,
        workspaceIds: [],
        models: [],
        providers: [],
        profiles: [],
        agentIds: [],
        quotes: [],
        pageSize: 20,
        drilldownSessionLimit: 5,
        drilldownTurnLimit: 5,
      };

      const { UsageDatabase } = await import('#/persistence/backends/sqlite/usageDatabase');
      let totalChecks = 0;
      const countingDb = new UsageDatabase(database, false, () => { totalChecks++; });
      try {
        const result = countingDb.execute({ type: 'query', query }) as { requestCount: number };
        expect(result.requestCount).toBe(sourceCount * 12);
      } finally {
        countingDb.execute({ type: 'close' });
      }
      expect(totalChecks).toBeGreaterThan(sourceCount * 2);

      let abortChecks = 0;
      let cancelling = true;
      const abortAt = Math.floor(totalChecks / 2);
      const abortingDb = new UsageDatabase(database, false, () => {
        if (!cancelling) return;
        abortChecks++;
        if (abortChecks >= abortAt) throw new Error('bulk_cancelled');
      });
      try {
        expect(() => abortingDb.execute({ type: 'query', query })).toThrow('bulk_cancelled');
      } finally {
        cancelling = false;
        abortingDb.execute({ type: 'close' });
      }
      expect(abortChecks).toBe(abortAt);

      reader = new UsageReadModelWorker(database, false);
      const controller = new AbortController();
      const queryPromise = reader.request({ type: 'query', query }, controller.signal);
      const queuedLookup = reader.request({ type: 'source', source: 'sessions/ws/s-0/agents/main' });
      controller.abort(new Error('history_cancelled'));
      await expect(queryPromise).rejects.toThrow(/Usage read cancelled|history_cancelled/);
      const head = await queuedLookup;
      expect(head).toMatchObject({ journalOffset: 1, ordinal: 12 });
      expect(reader.isStopped).toBe(false);
    } finally {
      await Promise.all([writer.close(), reader?.close()]);
    }
  });

  it('attaches wire sources without catalog while keeping private, archived, and deleted constraints intact', async () => {
    const subScope = 'sessions/example/sub-sess/agents/agent-1';
    const subFact = {
      time: 100,
      model: 'example',
      modelAlias: 'alias',
      agentId: 'agent-1',
      sourceAgentId: 'agent-1',
      usageScope: 'turn' as const,
      executorId: 'native',
      usageKnown: true,
      usage: usage(40, 15),
    };
    await model.apply({
      source: subScope,
      progress: { batchStart: 0, offset: 50, ordinal: 1 },
      records: [subFact],
      publish: {
        start: 0,
        checkpoint: { generation: 'g1', offset: 50, size: 50, mtimeMs: 1, boundaryHash: 'b1', valid: true },
        journalSize: 50,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'sub-sess',
        session: { id: 'sub-sess', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: false, deleted: false },
      },
    });
    const head = await model.source(subScope);
    expect(head).toMatchObject({ workspaceId: 'example', sessionId: 'sub-sess', kind: 'wire', present: true });
    const stored = await model.read(subScope, undefined, 0, 10);
    expect(stored.records[0]).toMatchObject({ usageScope: 'turn', executorId: 'native' });

    const visible = await model.query({ ...query, includeArchived: false });
    expect(visible.total.usage).toEqual(usage(40, 15));
    expect(visible.incompleteSessions).toBe(0);

    const privScope = 'sessions/example/priv-sess/agents/main';
    await model.setSessionPrivacy('example', 'priv-sess', true);
    await model.apply({
      source: privScope,
      progress: { batchStart: 0, offset: 50, ordinal: 1 },
      records: [subFact],
      publish: {
        start: 0,
        checkpoint: { generation: 'gp', offset: 50, size: 50, mtimeMs: 1, boundaryHash: 'bp', valid: true },
        journalSize: 50,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'priv-sess',
        session: { id: 'priv-sess', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: false, deleted: false },
      },
    });
    expect(await model.source(privScope)).toBeUndefined();

    const archivedScope = 'sessions/example/arch-sess/agents/main';
    await model.apply({
      source: archivedScope,
      progress: { batchStart: 0, offset: 50, ordinal: 1 },
      records: [{ ...subFact, usage: usage(7, 3) }],
      publish: {
        start: 0,
        checkpoint: { generation: 'ga', offset: 50, size: 50, mtimeMs: 1, boundaryHash: 'ba', valid: true },
        journalSize: 50,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'arch-sess',
        session: { id: 'arch-sess', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: true, deleted: false },
      },
    });

    const deletedScope = 'sessions/example/del-sess/agents/main';
    await model.catalog(
      [{ id: 'del-sess', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: false, deleted: true }],
      [],
      false,
    );
    await model.apply({
      source: deletedScope,
      progress: { batchStart: 0, offset: 50, ordinal: 1 },
      records: [{ ...subFact, usage: usage(99, 99) }],
      publish: {
        start: 0,
        checkpoint: { generation: 'gd', offset: 50, size: 50, mtimeMs: 1, boundaryHash: 'bd', valid: true },
        journalSize: 50,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'del-sess',
        session: { id: 'del-sess', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: false, deleted: false },
      },
    });

    const withoutArchived = await model.query({ ...query, includeArchived: false });
    expect(withoutArchived.total.usage).toEqual(usage(40, 15));
    expect(withoutArchived.incompleteSessions).toBe(0);
    const withArchived = await model.query({ ...query, includeArchived: true });
    expect(withArchived.total.usage).toEqual(usage(47, 18));
    expect(withArchived.incompleteSessions).toBe(0);
  });

  it('freezes journal_offset on checkpoint gaps, deduplicates replayed batches, and reports honest incompleteSessions', async () => {
    const scope = 'sessions/example/gapped-sess/agents/main';
    const session = { id: 'gapped-sess', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: false, deleted: false };
    const unattachedScope = 'sessions/example/unattached-sess/agents/sub';
    const mkFact = (time: number, inputOther: number) => ({
      time,
      model: 'example',
      modelAlias: 'alias',
      agentId: 'main',
      sourceAgentId: 'main',
      usageKnown: true,
      usage: usage(inputOther, 0),
    });

    await model.apply({
      source: unattachedScope,
      progress: { batchStart: 0, offset: 40, ordinal: 1 },
      records: [mkFact(10, 5)],
      publish: {
        start: 0,
        checkpoint: { generation: 'gu', offset: 40, size: 40, mtimeMs: 1, boundaryHash: 'bu', valid: true },
        journalSize: 40,
      },
    });
    expect((await model.query(query)).incompleteSessions).toBe(1);
    expect((await model.query({ ...query, excludedSources: [unattachedScope] })).incompleteSessions).toBe(0);

    await model.apply({
      source: scope,
      progress: { batchStart: 0, offset: 100, ordinal: 1 },
      records: [mkFact(100, 10)],
      publish: {
        start: 0,
        checkpoint: { generation: 'g1', offset: 100, size: 100, mtimeMs: 1, boundaryHash: 'b1', valid: true },
        journalSize: 100,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'gapped-sess',
        session,
      },
    });
    await model.apply({
      source: scope,
      progress: { batchStart: 100, offset: 220, ordinal: 1 },
      records: [mkFact(200, 50)],
      publish: {
        start: 200,
        checkpoint: { generation: 'g1', offset: 300, size: 300, mtimeMs: 2, boundaryHash: 'b3', valid: true },
        journalSize: 220,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'gapped-sess',
        session,
      },
    });

    const afterGap = await model.source(scope);
    expect(afterGap).toMatchObject({ journalOffset: 100, journalSize: 220, ordinal: 1 });
    expect(afterGap?.checkpoint?.offset).toBe(100);
    const gapQuery = await model.query({ ...query, excludedSources: [unattachedScope] });
    expect(gapQuery.total.usage).toEqual(usage(10, 0));
    expect(gapQuery.incompleteSessions).toBe(1);

    await model.apply({
      source: scope,
      progress: { batchStart: 220, offset: 300, ordinal: 1 },
      records: [mkFact(100, 10)],
      publish: {
        start: 50,
        checkpoint: { generation: 'g1', offset: 100, size: 100, mtimeMs: 1, boundaryHash: 'b1', valid: true },
        journalSize: 300,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'gapped-sess',
        session,
      },
    });
    expect((await model.source(scope))?.ordinal).toBe(1);

    const beforeRecoveryRevision = (await model.query({ ...query, excludedSources: [unattachedScope] })).revision;
    await model.apply({
      source: scope,
      progress: { batchStart: 300, offset: 480, ordinal: 2 },
      records: [mkFact(150, 20), mkFact(200, 50)],
      publish: {
        start: 100,
        checkpoint: { generation: 'g1', offset: 300, size: 300, mtimeMs: 2, boundaryHash: 'b3', valid: true },
        journalSize: 480,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'gapped-sess',
        session,
      },
    });
    const afterContiguousOnly = await model.source(scope);
    expect(afterContiguousOnly).toMatchObject({ journalOffset: 100, journalSize: 480, ordinal: 3 });
    expect(afterContiguousOnly?.checkpoint?.offset).toBe(300);
    const midQuery = await model.query({ ...query, excludedSources: [unattachedScope] });
    expect(midQuery.revision).not.toBe(beforeRecoveryRevision);
    expect(midQuery.total.usage).toEqual(usage(80, 0));
    expect(midQuery.incompleteSessions).toBe(1);

    await model.apply({
      source: scope,
      progress: { batchStart: 100, offset: 220, ordinal: 1 },
      records: [mkFact(200, 50)],
      publish: {
        start: 200,
        checkpoint: { generation: 'g1', offset: 300, size: 300, mtimeMs: 2, boundaryHash: 'b3', valid: true },
        journalSize: 480,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'gapped-sess',
        session,
      },
    });
    await model.apply({
      source: scope,
      progress: { batchStart: 220, offset: 300, ordinal: 1 },
      records: [mkFact(100, 10)],
      publish: {
        start: 50,
        checkpoint: { generation: 'g1', offset: 100, size: 100, mtimeMs: 1, boundaryHash: 'b1', valid: true },
        journalSize: 480,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'gapped-sess',
        session,
      },
    });
    await model.apply({
      source: scope,
      progress: { batchStart: 300, offset: 480, ordinal: 0 },
      records: [],
      publish: {
        start: 300,
        checkpoint: { generation: 'g1', offset: 300, size: 300, mtimeMs: 2, boundaryHash: 'b3', valid: true },
        journalSize: 480,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'gapped-sess',
        session,
      },
    });
    const recovered = await model.source(scope);
    expect(recovered).toMatchObject({ journalOffset: 480, journalSize: 480, ordinal: 3 });
    expect(recovered?.checkpoint?.offset).toBe(300);
    const finalQuery = await model.query({ ...query, excludedSources: [unattachedScope] });
    expect(finalQuery.total.usage).toEqual(usage(80, 0));
    expect(finalQuery.incompleteSessions).toBe(0);
  });

  it('keeps journal_offset frozen and bumps revision when a stale-snapshot 0-record continuation advances only the contiguous prefix while a newer tail gap exists', async () => {
    const scope = 'sessions/example/r103-sess/agents/main';
    const session = { id: 'r103-sess', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: false, deleted: false };
    const mkFact = (time: number, inputOther: number) => ({
      time,
      model: 'example',
      modelAlias: 'alias',
      agentId: 'main',
      sourceAgentId: 'main',
      usageKnown: true,
      usage: usage(inputOther, 0),
    });

    await model.apply({
      source: scope,
      progress: { batchStart: 0, offset: 145, ordinal: 1 },
      records: [mkFact(10, 5)],
      publish: {
        start: 0,
        checkpoint: { generation: 'g1', offset: 145, size: 145, mtimeMs: 1, boundaryHash: 'b1', valid: true },
        journalSize: 145,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'r103-sess',
        session,
      },
    });
    await model.apply({
      source: scope,
      progress: { batchStart: 145, offset: 319, ordinal: 1 },
      records: [mkFact(20, 9)],
      publish: {
        start: 174,
        checkpoint: { generation: 'g1', offset: 319, size: 319, mtimeMs: 2, boundaryHash: 'b3', valid: true },
        journalSize: 319,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'r103-sess',
        session,
      },
    });
    const revBeforeEmptyCont = (await model.query(query)).revision;

    await model.apply({
      source: scope,
      progress: { batchStart: 145, offset: 174, ordinal: 0 },
      records: [],
      publish: {
        start: 145,
        checkpoint: { generation: 'g1', offset: 174, size: 174, mtimeMs: 1, boundaryHash: 'b2', valid: true },
        journalSize: 174,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'r103-sess',
        session,
      },
    });
    const afterEmptyCont = await model.source(scope);
    expect(afterEmptyCont?.checkpoint?.offset).toBe(174);
    expect(afterEmptyCont?.journalOffset).toBe(174);
    expect(afterEmptyCont?.journalSize).toBe(319);
    const queryAfterEmptyCont = await model.query(query);
    expect(queryAfterEmptyCont.revision).not.toBe(revBeforeEmptyCont);
    expect(queryAfterEmptyCont.incompleteSessions).toBe(1);
  });

  it('persists requestKind via additive schema-2 sidecar across restart and reads legacy rows without requestKind as undefined', async () => {
    const scope = 'sessions/example/req-kind/agents/main';
    const session = { id: 'req-kind', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: false, deleted: false };
    await model.apply({
      source: scope,
      progress: { batchStart: 0, offset: 100, ordinal: 2 },
      records: [
        {
          time: 10,
          model: 'example',
          usageScope: 'session',
          executorId: 'native',
          requestKind: 'memory_advice',
          usageKnown: true,
          usage: usage(12, 3),
        },
        {
          time: 20,
          model: 'example',
          usageScope: 'turn',
          executorId: 'native',
          usageKnown: true,
          usage: usage(5, 2),
        },
      ],
      publish: {
        start: 0,
        checkpoint: { generation: 'g1', offset: 100, size: 100, mtimeMs: 1, boundaryHash: 'b1', valid: true },
        journalSize: 100,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'req-kind',
        session,
      },
    });
    const immediate = await model.read(scope, undefined, 0, 10);
    expect(immediate.records[0]).toMatchObject({ usageScope: 'session', executorId: 'native', requestKind: 'memory_advice' });
    expect(immediate.records[1]?.requestKind).toBeUndefined();

    await model.close();
    await ix.dispose();
    open();
    const afterRestart = await model.read(scope, undefined, 0, 10);
    expect(afterRestart.records[0]).toMatchObject({ usageScope: 'session', executorId: 'native', requestKind: 'memory_advice' });
    expect(afterRestart.records[1]).toMatchObject({ usageScope: 'turn', executorId: 'native' });
    expect(afterRestart.records[1]?.requestKind).toBeUndefined();

    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(join(home, 'cache/usage-read-model-v2/index.sqlite'), { readOnly: true });
    try {
      expect(Number(raw.prepare('PRAGMA user_version').get()!['user_version'])).toBe(2);
      const factColumns = raw.prepare('PRAGMA table_info(fact)').all();
      expect(factColumns).toHaveLength(22);
    } finally {
      raw.close();
    }
  });

  it('deduplicates incompleteSessions per (workspace, session_id) across attached and unattached sources and retires stale unattached wires owned by deleted retained sessions', async () => {
    const mainScope = 'sessions/example/combo/agents/main';
    const subScope = 'sessions/example/combo/agents/sub-1';
    const comboSession = { id: 'combo', workspaceId: 'example', createdAt: 1, updatedAt: 100, archived: false, deleted: false };
    const mkFact = (time: number, inputOther: number) => ({
      time,
      model: 'example',
      usageKnown: true,
      usage: usage(inputOther, 0),
    });

    await model.apply({
      source: mainScope,
      progress: { batchStart: 0, offset: 50, ordinal: 1 },
      records: [mkFact(10, 10)],
      publish: {
        start: 0,
        checkpoint: { generation: 'g1', offset: 50, size: 50, mtimeMs: 1, boundaryHash: 'b1', valid: true },
        journalSize: 50,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'combo',
        session: comboSession,
      },
    });
    await model.apply({
      source: mainScope,
      progress: { batchStart: 50, offset: 120, ordinal: 1 },
      records: [mkFact(20, 10)],
      publish: {
        start: 90,
        checkpoint: { generation: 'g1', offset: 150, size: 150, mtimeMs: 2, boundaryHash: 'b2', valid: true },
        journalSize: 120,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'combo',
        session: comboSession,
      },
    });
    await model.apply({
      source: subScope,
      progress: { batchStart: 0, offset: 40, ordinal: 1 },
      records: [mkFact(30, 5)],
      publish: {
        start: 0,
        checkpoint: { generation: 'gs', offset: 40, size: 40, mtimeMs: 1, boundaryHash: 'bs', valid: true },
        journalSize: 40,
      },
    });
    expect((await model.query(query)).incompleteSessions).toBe(1);

    const staleWire = 'sessions/example/deleted-retained/agents/main';
    const deletedSession = { id: 'deleted-retained', workspaceId: 'example', createdAt: 1, updatedAt: 200, archived: false, deleted: true };
    await model.apply({
      source: staleWire,
      progress: { batchStart: 0, offset: 40, ordinal: 1 },
      records: [mkFact(40, 7)],
      publish: {
        start: 0,
        checkpoint: { generation: 'gw', offset: 40, size: 40, mtimeMs: 1, boundaryHash: 'bw', valid: true },
        journalSize: 40,
      },
    });
    await model.apply({
      source: 'retained-ledger:deleted-sessions-v1.jsonl',
      progress: { batchStart: 0, offset: 80, ordinal: 1 },
      records: [mkFact(40, 7)],
      publish: {
        source: 'retained:example\0deleted-retained',
        start: 0,
        checkpoint: { generation: 'gr', offset: 80, size: 80, mtimeMs: 2, boundaryHash: 'br', valid: true },
        journalSize: 80,
        session: deletedSession,
      },
    });
    expect((await model.query({ ...query, excludedSources: [mainScope, subScope] })).incompleteSessions).toBe(0);

    await model.catalog([comboSession], [{ source: mainScope, workspaceId: 'example', sessionId: 'combo' }], true);
    expect((await model.source(staleWire))?.present).toBe(false);
    expect((await model.query({ ...query, excludedSources: [mainScope, subScope] })).incompleteSessions).toBe(0);
  });

  it('temporarily isolates excludedSessions from query totals, trend, drilldown, and sessions without persisting privacy or retiring sources', async () => {
    const keepScope = 'sessions/example/pub-keep/agents/main';
    const unresolvedScope = 'sessions/example/pub-unresolved/agents/main';
    const privScope = 'sessions/example/real-priv/agents/main';
    const keepSession = { id: 'pub-keep', workspaceId: 'example', title: 'Keep Title', createdAt: 1, updatedAt: 100, archived: false, deleted: false };
    const unresolvedSession = { id: 'pub-unresolved', workspaceId: 'example', title: 'Unresolved Secret Title', createdAt: 1, updatedAt: 200, archived: false, deleted: false };
    const privSession = { id: 'real-priv', workspaceId: 'example', title: 'Private Title', createdAt: 1, updatedAt: 300, archived: false, deleted: false };

    await model.setSessionPrivacy('example', 'real-priv', true);
    await model.apply({
      source: keepScope,
      progress: { batchStart: 0, offset: 50, ordinal: 1 },
      records: [{ time: 1000, model: 'example', turnId: 1, usageKnown: true, usage: usage(10, 160) }],
      publish: {
        start: 0,
        checkpoint: { generation: 'gk', offset: 50, size: 50, mtimeMs: 1, boundaryHash: 'bk', valid: true },
        journalSize: 50,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'pub-keep',
        session: keepSession,
      },
    });
    await model.apply({
      source: unresolvedScope,
      progress: { batchStart: 0, offset: 50, ordinal: 1 },
      records: [{ time: 2000, model: 'unknown-unresolved-model', turnId: 2, usageKnown: true, usage: usage(10, 43) }],
      publish: {
        start: 0,
        checkpoint: { generation: 'gu', offset: 50, size: 50, mtimeMs: 1, boundaryHash: 'bu', valid: true },
        journalSize: 50,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'pub-unresolved',
        session: unresolvedSession,
      },
    });
    await model.apply({
      source: privScope,
      progress: { batchStart: 0, offset: 50, ordinal: 1 },
      records: [{ time: 3000, model: 'example', turnId: 3, usageKnown: true, usage: usage(10, 97) }],
      publish: {
        start: 0,
        checkpoint: { generation: 'gp', offset: 50, size: 50, mtimeMs: 1, boundaryHash: 'bp', valid: true },
        journalSize: 50,
        kind: 'wire',
        workspaceId: 'example',
        sessionId: 'real-priv',
        session: privSession,
      },
    });

    const baseline = await model.query(query);
    expect(baseline.total.usage.output).toBe(203);
    expect(baseline.sessionCount).toBe(2);
    expect(baseline.scannedSessions).toBe(2);
    expect(baseline.sessions.map((item) => item.session.id).toSorted()).toEqual(['pub-keep', 'pub-unresolved']);
    expect(baseline.unknownPriceModels).toContain('unknown-unresolved-model');

    const isolated = await model.query({
      ...query,
      excludedSessions: [{ workspaceId: 'example', sessionId: 'pub-unresolved' }],
    });
    expect(isolated.total.usage.output).toBe(160);
    expect(isolated.sessionCount).toBe(1);
    expect(isolated.scannedSessions).toBe(1);
    expect(isolated.sessions.map((item) => item.session.id)).toEqual(['pub-keep']);
    expect(isolated.sessions.some((item) => item.session.title === 'Unresolved Secret Title')).toBe(false);
    expect(isolated.trend.flatMap((bucket) => bucket.sessions.map((item) => item.id))).toEqual(['pub-keep']);
    expect(isolated.unknownPriceModels).not.toContain('unknown-unresolved-model');
    expect(await model.isPrivateSession('example', 'pub-unresolved')).toBe(false);
    expect(await model.isPrivateSession('example', 'real-priv')).toBe(true);
    expect((await model.source(unresolvedScope))?.present).toBe(true);

    const restored = await model.query(query);
    expect(restored.total.usage.output).toBe(203);
    expect(restored.sessionCount).toBe(2);
    expect(restored.sessions.map((item) => item.session.id).toSorted()).toEqual(['pub-keep', 'pub-unresolved']);

    await model.close();
    await ix.dispose();
    open();
    const afterRestart = await model.query(query);
    expect(afterRestart.total.usage.output).toBe(203);
    expect(afterRestart.sessions.map((item) => item.session.id).toSorted()).toEqual(['pub-keep', 'pub-unresolved']);
    expect(await model.isPrivateSession('example', 'pub-unresolved')).toBe(false);
    expect(await model.isPrivateSession('example', 'real-priv')).toBe(true);
  });
});
