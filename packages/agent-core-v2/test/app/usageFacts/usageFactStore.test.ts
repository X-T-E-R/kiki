import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IUsageFactStore, UsageFactStore, type UsageFactCheckpoint } from '#/app/usageFacts/usageFactStore';
import { normalizeUsageFact } from '#/agent/usage/usageFact';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import type { SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { IUsageReadModel, type UsageReadModelQuery } from '#/persistence/interface/usageReadModel';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { SqliteUsageReadModel } from '#/persistence/backends/sqlite/sqliteUsageReadModel';
import { drainQueryStoreDisposals } from '#/persistence/queryStoreDisposals';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubLog } from '../../_base/log/stubs';

const SCOPE = 'sessions/example/session/agents/main';
const KEY = 'wire.jsonl';
const DIRECTORY = `cache/usage-facts-v1/${createHash('sha256').update(SCOPE).digest('hex')}`;
const fact = (time = 1, known = true) => ({ type: 'usage.record', time, model: 'example', usageKnown: known, usage: { inputOther: 1, output: 2, inputCacheRead: 3, inputCacheCreation: 4 } });
const checkpoint = (offset: number): UsageFactCheckpoint => ({ generation: 'legacy', offset, size: offset, mtimeMs: 1, boundaryHash: '', valid: true });
const session: SessionSummary = { id: 'session', workspaceId: 'example', createdAt: 0, updatedAt: 1, archived: false };
const query: UsageReadModelQuery = {
  granularity: 'day', dimension: 'model', models: [], providers: [], profiles: [], agentIds: [], workspaceIds: [],
  includeArchived: true, timezoneOffsetMinutes: 0, pageSize: 25, quotes: [], drilldownSessionLimit: 100, drilldownTurnLimit: 100,
};

describe('UsageFactStore', () => {
  let home: string;
  let ix: TestInstantiationService;
  let storage: InMemoryStorageService;
  let facts: IUsageFactStore;
  let logs: IAppendLogStore;
  let model: IUsageReadModel;
  function open(): void {
    ix = new TestInstantiationService();
    ix.stub(IBootstrapService, stubBootstrap(home));
    ix.stub(ILogService, stubLog());
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicDocumentStore, new SyncDescriptor(JsonAtomicDocumentStore));
    ix.set(IUsageReadModel, new SyncDescriptor(SqliteUsageReadModel));
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    ix.set(IUsageFactStore, new SyncDescriptor(UsageFactStore));
    model = ix.get(IUsageReadModel); facts = ix.get(IUsageFactStore); logs = ix.get(IAppendLogStore);
  }
  async function close(): Promise<void> { await ix.dispose(); await model.close(); await drainQueryStoreDisposals(); }
  async function journal(count: number): Promise<void> {
    await storage.write(DIRECTORY, 'facts.jsonl', Buffer.from(`${JSON.stringify({ version: 1, start: 0, checkpoint: checkpoint(count), records: Array.from({ length: count }, (_, index) => normalizeUsageFact(fact(index), 'main')!) })}\n`));
  }
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'usage-facts-')); storage = new InMemoryStorageService(); open(); });
  afterEach(async () => { await close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); });

  it('suppresses canonical projections when private metadata is present in the atomic store', async () => {
    const documents = ix.get(IAtomicDocumentStore);
    await documents.set('sessions/example/session', 'state.json', { id: 'session', private: true, agents: {} });
    logs.append(SCOPE, KEY, fact());
    await logs.flush();

    await expect(facts.read(SCOPE)).resolves.toEqual({ records: [] });
    await expect(facts.summary(SCOPE)).resolves.toEqual({});
    expect((await model.summary(SCOPE)).totals).toBeUndefined();
  });

  it('hides existing fact rows and totals after the session document becomes private', async () => {
    logs.append(SCOPE, KEY, fact());
    await logs.flush();
    expect((await facts.read(SCOPE)).records).toHaveLength(1);
    await ix.get(IAtomicDocumentStore).set('sessions/example/session', 'state.json', { id: 'session', private: true, agents: {} });

    await expect(facts.read(SCOPE)).resolves.toEqual({ records: [] });
    await expect(facts.summary(SCOPE)).resolves.toEqual({});
  });

  it.each(['fingerprint', 'epoch'] as const)('rechecks a blocked public privacy flight after a %s change before publishing usage', async (change) => {
    const documents = ix.get(IAtomicDocumentStore);
    const sessionScope = 'sessions/example/session';
    await documents.set(sessionScope, 'state.json', { id: 'session', private: false, agents: {} });
    let release!: () => void, enter!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const get = documents.get.bind(documents);
    vi.spyOn(documents, 'get').mockImplementationOnce(async <T>(scope: string, key: string) => {
      const value = await get<T>(scope, key);
      enter();
      await blocked;
      return value;
    });
    const first = facts.commit(SCOPE, 0, checkpoint(1), [normalizeUsageFact(fact(), 'main')!]);
    await entered;
    const other = `${sessionScope}/agents/other`;
    try {
      if (change === 'fingerprint') await documents.set(sessionScope, 'state.json', { id: 'session', private: true, agents: {} });
      else await facts.setSessionPrivacy({ ...session, private: true });
      const second = facts.commit(other, 0, checkpoint(1), [normalizeUsageFact(fact(), 'other')!]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      await Promise.all([first, second]);
      for (const source of [SCOPE, other]) {
        const directory = `cache/usage-facts-v1/${createHash('sha256').update(source).digest('hex')}`;
        expect(await storage.size(directory, 'facts.jsonl')).toBeUndefined();
        expect((await model.summary(source)).totals).toBeUndefined();
      }
    } finally { release(); await first; }
  });

  it.each([false, true])('accepts usage for a recreated public session after an intervening private read: %s', async (readPrivate) => {
    const documents = ix.get(IAtomicDocumentStore);
    const sessionScope = 'sessions/example/session';
    await documents.set(sessionScope, 'state.json', { ...session, private: false, agents: {} });
    await facts.setSessionPrivacy({ ...session, private: true });
    await facts.commit(SCOPE, 0, checkpoint(1), [normalizeUsageFact(fact(), 'main')!]);
    expect(await storage.size(DIRECTORY, 'facts.jsonl')).toBeUndefined();
    await documents.set(sessionScope, 'state.json', { ...session, private: true, agents: {} });
    if (readPrivate) await expect(facts.summary(SCOPE)).resolves.toEqual({});
    await storage.delete(sessionScope, 'state.json');
    const replacement = { ...session, createdAt: 2, private: false };
    await documents.set(sessionScope, 'state.json', { ...replacement, agents: {} });
    await model.catalog([{ ...replacement, deleted: false }], [{ source: SCOPE, workspaceId: session.workspaceId, sessionId: session.id }]);
    await facts.commit(SCOPE, 0, checkpoint(1), [normalizeUsageFact(fact(), 'main')!]);
    expect(await facts.journalSize(SCOPE)).toBeGreaterThan(0);
    expect((await facts.read(SCOPE)).records).toHaveLength(1);
    expect((await model.query(query)).total).toMatchObject({ usage: fact().usage, knownRecords: 1 });
  });

  it('hides SQL totals through privacy cataloging and restores them when privacy is cleared', async () => {
    logs.append(SCOPE, KEY, fact());
    await logs.flush();
    await facts.summary(SCOPE);
    await model.catalog([{ ...session, deleted: false }], [{ source: SCOPE, workspaceId: session.workspaceId, sessionId: session.id }]);
    expect((await model.query(query)).total).toMatchObject({ usage: fact().usage, knownRecords: 1 });
    await facts.setSessionPrivacy({ ...session, private: true });
    expect((await model.query(query)).total).toMatchObject({ usage: { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0 }, knownRecords: 0 });
    await facts.setSessionPrivacy({ ...session, private: false });
    expect((await model.query(query)).total).toMatchObject({ usage: fact().usage, knownRecords: 1 });
  });

  it('reads aligned checkpoint metadata without reading fact rows and rejects stale generation or journal length', async () => {
    logs.append(SCOPE, KEY, fact()); await logs.flush();
    const expected = (await facts.read(SCOPE)).checkpoint;
    const rows = vi.spyOn(model, 'read'), streams = vi.spyOn(storage, 'readStream');
    expect(await facts.checkpoint(SCOPE)).toEqual(expected);
    expect(rows).not.toHaveBeenCalled(); expect(streams).not.toHaveBeenCalled();
    await storage.append(DIRECTORY, 'facts.jsonl', Buffer.from(' '));
    expect(await facts.checkpoint(SCOPE)).toBeUndefined();
    await logs.rewrite(SCOPE, KEY, [fact(2)]);
    expect((await facts.checkpoint(SCOPE))?.generation).not.toBe(expected?.generation);
  });

  it('propagates checkpoint IO failures and cancels a stalled same-source read', async () => {
    logs.append(SCOPE, KEY, fact()); await logs.flush();
    await facts.checkpoint(SCOPE);
    vi.spyOn(logs, 'flush').mockRejectedValueOnce(new Error('checkpoint flush failed'));
    await expect(facts.checkpoint(SCOPE)).rejects.toThrow('checkpoint flush failed');
    vi.spyOn(storage, 'size').mockRejectedValueOnce(new Error('checkpoint stat failed'));
    await expect(facts.checkpoint(SCOPE)).rejects.toThrow('checkpoint stat failed');
    vi.spyOn(model, 'source').mockRejectedValueOnce(new Error('checkpoint head failed'));
    await expect(facts.checkpoint(SCOPE)).rejects.toThrow('checkpoint head failed');
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    vi.spyOn(logs, 'flush').mockImplementationOnce(async () => { enter(); await new Promise<void>((resolve) => { release = resolve; }); });
    const controller = new AbortController();
    const reading = expect(facts.checkpoint(SCOPE, controller.signal)).rejects.toThrow('checkpoint cancelled');
    await entered; controller.abort(new Error('checkpoint cancelled')); await reading; release();
  });

  it('keeps canonical appends moving while an earlier usage publication is blocked', async () => {
    let entered!: () => void;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const apply = model.apply.bind(model);
    vi.spyOn(model, 'apply').mockImplementationOnce(async (page) => {
      entered();
      await blocked;
      return apply(page);
    });
    const owner = logs.acquire(SCOPE, KEY);
    let flushed = false;
    logs.append(SCOPE, KEY, fact(1));
    const first = logs.flush(SCOPE, KEY).then(() => { flushed = true; });
    await started;
    try {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(flushed).toBe(true);
      logs.append(SCOPE, KEY, fact(2));
      await logs.flush(SCOPE, KEY);
      const controller = new AbortController();
      const reading = facts.read(SCOPE, undefined, controller.signal);
      controller.abort(new Error('usage is still publishing'));
      await expect(reading).rejects.toThrow('usage is still publishing');
    } finally {
      release();
      await first;
      await owner.dispose();
    }
    expect((await facts.read(SCOPE)).records.map((row) => row.time)).toEqual([1, 2]);
  });

  it('drains accepted usage publication before disposing its reader dependency', async () => {
    let entered!: () => void;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const apply = model.apply.bind(model);
    vi.spyOn(model, 'apply').mockImplementationOnce(async (page) => {
      entered();
      await blocked;
      return apply(page);
    });
    logs.append(SCOPE, KEY, fact(1));
    await logs.flush(SCOPE, KEY);
    await started;
    let disposed = false;
    const disposal = Promise.resolve(ix.dispose()).then(() => { disposed = true; });
    try {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(disposed).toBe(false);
    } finally {
      release();
      await disposal;
    }
    open();
    expect((await facts.read(SCOPE)).records.map((row) => row.time)).toEqual([1]);
  });

  it('writes known, missing and genuine zero occurrences and advances non-usage coverage without wire reads', async () => {
    const read = vi.spyOn(storage, 'readStream');
    const zero = { ...fact(3), usage: { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0 } };
    for (const value of [fact(1), fact(2, false), zero, { type: 'message', time: 4, text: 'body'.repeat(10000) }]) logs.append(SCOPE, KEY, value);
    await logs.flush();
    const snapshot = await facts.read(SCOPE);
    expect(snapshot.checkpoint).toMatchObject({ generation: 'legacy', offset: await storage.size(SCOPE, KEY), valid: true });
    expect(snapshot.records.map((row) => row.usageKnown)).toEqual([true, false, true]);
    expect(snapshot.records[2]?.usage.output).toBe(0);
    expect((await facts.read(SCOPE, { startAt: 2, endAt: 3 })).records).toEqual([snapshot.records[1]]);
    logs.append(SCOPE, KEY, fact(5)); await logs.flush();
    const wire = (await storage.read(SCOPE, KEY))!;
    expect((await facts.read(SCOPE)).checkpoint?.boundaryHash).toBe(createHash('sha256').update(wire.slice(-4096)).digest('base64url'));
    expect(read.mock.calls.every(([, key]) => key !== KEY)).toBe(true);
  });

  it('atomically replaces a growing managed rewrite even when old boundary bytes are preserved', async () => {
    const padding = { type: 'message', time: 2, text: 'x'.repeat(5000) };
    logs.append(SCOPE, KEY, fact(1)); logs.append(SCOPE, KEY, padding); await logs.flush();
    const before = await facts.read(SCOPE);
    await logs.rewrite(SCOPE, KEY, [fact(9), padding, { type: 'message', time: 3 }]);
    const after = await facts.read(SCOPE);
    expect(after.checkpoint?.generation).not.toBe(before.checkpoint?.generation);
    expect(after.records.map((row) => row.time)).toEqual([9]);
    expect(after.checkpoint?.offset).toBe(await storage.size(SCOPE, KEY));
  });

  it('keeps canonical success and prior coverage after a derived append failure, then fills the missing prefix once', async () => {
    logs.append(SCOPE, KEY, fact(1)); await logs.flush();
    const first = await facts.read(SCOPE);
    const append = storage.append.bind(storage);
    const warnings = vi.spyOn(ix.get(ILogService), 'warn');
    storage.append = async (scope, key, bytes, options) => { if (key === 'facts.jsonl') throw new Error('derived disk unavailable'); await append(scope, key, bytes, options); };
    logs.append(SCOPE, KEY, fact(2)); await expect(logs.flush()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(warnings).toHaveBeenCalledWith('Usage projection pending; canonical source remains recoverable', expect.any(Error)));
    await logs.drainRetirements();
    expect(await storage.size(SCOPE, KEY)).toBeGreaterThan(first.checkpoint!.offset);
    storage.append = append;
    logs.append(SCOPE, KEY, fact(3)); await logs.flush();
    expect((await facts.read(SCOPE)).checkpoint).toEqual(first.checkpoint);
    const wire = (await storage.read(SCOPE, KEY))!;
    const next = { ...checkpoint(wire.length), mtimeMs: (await storage.mtime(SCOPE, KEY))!, boundaryHash: createHash('sha256').update(wire.slice(-4096)).digest('base64url') };
    const tail = [normalizeUsageFact(fact(2), 'main')!, normalizeUsageFact(fact(3), 'main')!];
    await facts.commit(SCOPE, first.checkpoint!.offset, next, tail);
    await facts.commit(SCOPE, first.checkpoint!.offset, next, tail);
    expect((await facts.read(SCOPE)).records.map((row) => row.time)).toEqual([1, 2, 3]);
  });

  it('reopens the typed index and rebuilds a lost database only from unchanged lightweight journals', async () => {
    logs.append(SCOPE, KEY, fact(1)); logs.append(SCOPE, KEY, fact(2, false)); await logs.flush();
    const expected = await facts.read(SCOPE);
    await close(); open();
    const read = vi.spyOn(storage, 'readStream');
    expect(await facts.read(SCOPE)).toEqual(expected); expect(read).not.toHaveBeenCalled();
    await close(); await rm(join(home, 'cache/usage-read-model-v2'), { recursive: true, force: true, maxRetries: 5 }); open();
    expect(await facts.read(SCOPE)).toEqual(expected);
    expect(read.mock.calls.length).toBeGreaterThan(0); expect(read.mock.calls.every(([, key]) => key === 'facts.jsonl')).toBe(true);
  });

  it('preserves duplicate ordinals without claiming coverage across a missing prefix', async () => {
    await storage.write(SCOPE, KEY, Buffer.from('{"type":"old"}\n'));
    logs.append(SCOPE, KEY, fact()); await logs.flush();
    expect(await facts.read(SCOPE)).toEqual({ records: [] });
    const normalized = normalizeUsageFact(fact(), 'main')!;
    await facts.commit(SCOPE, 0, checkpoint((await storage.size(SCOPE, KEY))!), [normalized, normalized]);
    expect((await facts.read(SCOPE)).records).toEqual([normalized, normalized]);
  });

  it('bounds range reads and retains unknown and out-of-range invalid facts', async () => {
    const records = Array.from({ length: 620 }, (_, index) => normalizeUsageFact(fact(index, index % 3 !== 0), 'main')!);
    records.push({ ...records[0]!, time: -1, invalid: true });
    await facts.commit(SCOPE, 0, { ...checkpoint(620), valid: false }, records);
    let cursor: string | undefined;
    const selected = [];
    for (let pass = 0; pass < 10; pass++) {
      const budget = { remainingRecords: 100 };
      const page = await facts.read(SCOPE, { startAt: 0, endAt: 1000 }, undefined, { budget, cursor });
      expect(page.records.length).toBeLessThanOrEqual(100); expect(budget.remainingRecords).toBeGreaterThanOrEqual(0);
      selected.push(...page.records); cursor = page.nextCursor;
      if (page.readComplete !== false) break;
      expect(cursor).toBeDefined();
    }
    expect(cursor).toBeUndefined(); expect(selected).toHaveLength(621);
    expect(selected.filter((row) => row.usageKnown === false)).toHaveLength(208);
    expect(selected.filter((row) => row.invalid)).toHaveLength(1);
  });

  it('freezes paged ordinals across backdated appends and rejects a rewritten generation', async () => {
    for (const value of [fact(1), fact(2, false), fact(3)]) logs.append(SCOPE, KEY, value);
    await logs.flush();
    const first = await facts.read(SCOPE, { startAt: 0, endAt: 10 }, undefined, { pageSize: 0 });
    expect(first.nextCursor).toBeDefined();
    logs.append(SCOPE, KEY, fact(0)); await logs.flush();
    const records = [...first.records]; let cursor = first.nextCursor;
    for (let pass = 0; cursor !== undefined && pass < 5; pass++) {
      const next = await facts.read(SCOPE, { startAt: 0, endAt: 10 }, undefined, { pageSize: 1, cursor });
      expect(next.records.length).toBeLessThanOrEqual(1); expect(next.checkpoint).toEqual(first.checkpoint);
      records.push(...next.records); cursor = next.nextCursor;
    }
    expect(cursor).toBeUndefined(); expect(records.map((record) => record.time)).toEqual([1, 2, 3]);
    expect((await facts.read(SCOPE)).records).toHaveLength(4);
    await logs.rewrite(SCOPE, KEY, [fact(9)]);
    await expect(facts.read(SCOPE, { startAt: 0, endAt: 10 }, undefined, { cursor: first.nextCursor })).rejects.toThrow('Usage fact cursor changed');
  });

  it('resumes journal import across fact budgets and restart without publishing an unfinished envelope', async () => {
    await journal(900);
    const first = await facts.summary(SCOPE, undefined, { budget: { remainingRecords: 100 } });
    expect(first).toEqual({ readComplete: false }); expect((await model.summary(SCOPE)).head?.checkpoint).toBeUndefined();
    const progress = await model.progress(SCOPE); expect(progress?.ordinal).toBeGreaterThan(0);
    await close(); open();
    let complete = false;
    for (let pass = 0; pass < 20; pass++) {
      const budget = { remainingRecords: 100 };
      const result = await facts.summary(SCOPE, undefined, { budget });
      expect(budget.remainingRecords).toBeGreaterThanOrEqual(0);
      if (result.readComplete !== false) { expect(result.totals?.records).toBe(900); complete = true; break; }
    }
    expect(complete).toBe(true); expect((await facts.read(SCOPE)).records).toHaveLength(900);
  });

  it('imports thousands of small legacy envelopes in bounded transactions and resumes exact occurrences', async () => {
    const count = 2000;
    const records = Array.from({ length: count }, (_, index) => ({ version: 1, start: index, checkpoint: checkpoint(index + 1), records: [normalizeUsageFact(fact(index % 3), 'main')!] }));
    await storage.write(DIRECTORY, 'facts.jsonl', Buffer.from(records.map((row) => JSON.stringify(row)).join('\n') + '\n'));
    const apply = vi.spyOn(model, 'apply');
    const batches = vi.spyOn(model, 'applyBatch');
    const first = await facts.summary(SCOPE, undefined, { budget: { remainingRecords: 17 } });
    expect(first.readComplete).toBe(false);
    expect((await model.summary(SCOPE)).totals?.records).toBe(16);
    expect((await model.progress(SCOPE))?.ordinal).toBe(1);
    await close(); open();
    const single = vi.spyOn(model, 'apply'), batch = vi.spyOn(model, 'applyBatch');
    const result = await facts.summary(SCOPE);
    expect(result.totals?.records).toBe(count);
    expect(result.totals?.usage).toEqual({ inputOther: count, output: 2 * count, inputCacheRead: 3 * count, inputCacheCreation: 4 * count });
    expect((await facts.read(SCOPE)).records).toHaveLength(count);
    expect(apply.mock.calls.length + batches.mock.calls.length + single.mock.calls.length + batch.mock.calls.length).toBeLessThan(100);
  }, 30_000);

  it('reconciles a publication whose acknowledgement was lost without counting a retry twice', async () => {
    const apply = model.apply.bind(model);
    vi.spyOn(model, 'apply').mockImplementationOnce(async (page) => { await apply(page); throw new Error('worker acknowledgement lost'); });
    logs.append(SCOPE, KEY, fact(1)); await expect(logs.flush()).resolves.toBeUndefined();
    expect((await facts.read(SCOPE)).records).toHaveLength(1);
    logs.append(SCOPE, KEY, fact(2)); await logs.flush();
    expect((await facts.read(SCOPE)).records.map((row) => row.time)).toEqual([1, 2]);
  });

  it('invalidates a damaged journal and lets canonical recovery replace it instead of trusting old coverage', async () => {
    logs.append(SCOPE, KEY, fact()); await logs.flush();
    await storage.append(DIRECTORY, 'facts.jsonl', Buffer.from('{broken}\n'));
    expect((await facts.summary(SCOPE)).checkpoint).toBeUndefined();
    expect((await model.summary(SCOPE)).totals).toBeUndefined();
    await facts.commit(SCOPE, 0, checkpoint(1), [normalizeUsageFact(fact(), 'main')!]);
    expect((await facts.read(SCOPE)).records).toHaveLength(1);
  });

  it('reserves a shared fact allowance before concurrent source reads', async () => {
    const scopes = [SCOPE, 'sessions/example/session/agents/child'];
    const records = Array.from({ length: 300 }, (_, index) => normalizeUsageFact(fact(index, false), 'main')!);
    for (const source of scopes) await facts.commit(source, 0, checkpoint(300), records);
    const budget = { remainingRecords: 350 };
    const pages = await Promise.all(scopes.map((source) => facts.read(source, undefined, undefined, { budget })));
    expect(pages.reduce((total, page) => total + page.records.length, 0)).toBe(350); expect(budget.remainingRecords).toBe(0);
  });

  it('passes read signals to the typed reader and leaves another read usable after cancellation', async () => {
    logs.append(SCOPE, KEY, fact()); await logs.flush();
    const controller = new AbortController();
    const read = vi.spyOn(model, 'read');
    expect((await facts.read(SCOPE, undefined, controller.signal)).records).toHaveLength(1);
    expect(read.mock.calls[0]?.[4]).toBe(controller.signal);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const source = model.source.bind(model);
    vi.spyOn(model, 'source').mockImplementationOnce(async (...args) => { enter(); await new Promise<void>((resolve) => { release = resolve; }); return source(...args); });
    const reading = facts.read(SCOPE, undefined, controller.signal);
    await entered; controller.abort(); await expect(reading).rejects.toMatchObject({ name: 'AbortError' }); release();
    expect((await facts.read(SCOPE)).records).toHaveLength(1);
  });

  it('caches session privacy across agent scopes until state.json changes on disk', async () => {
    const documents = ix.get(IAtomicDocumentStore);
    await documents.set('sessions/example/session', 'state.json', { id: 'session', private: false, agents: {} });
    const getSpy = vi.spyOn(documents, 'get');
    const agentScopes = Array.from({ length: 48 }, (_, index) => `sessions/example/session/agents/agent-${index}`);
    for (const agentScope of agentScopes.slice(0, 4)) {
      logs.append(agentScope, KEY, fact(1));
    }
    await logs.flush();

    await Promise.all(agentScopes.map((agentScope) => facts.journalSize(agentScope)));
    await Promise.all(agentScopes.slice(0, 8).map((agentScope) => facts.summary(agentScope)));
    expect(getSpy).toHaveBeenCalledTimes(1);

    await documents.set('sessions/example/session', 'state.json', { id: 'session', private: true, agents: {} });
    const summaries = await Promise.all(agentScopes.slice(0, 8).map((agentScope) => facts.summary(agentScope)));
    expect(summaries.every((entry) => entry.totals === undefined)).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(2);

    await documents.set('sessions/example/cold-public', 'state.json', { id: 'cold-public', private: false, agents: {} });
    logs.append('sessions/example/cold-public/agents/main', KEY, fact(2));
    await logs.flush();
    expect((await facts.summary('sessions/example/cold-public/agents/main')).totals).toBeDefined();
    const readsBeforeOtherFlip = getSpy.mock.calls.length;
    await facts.setSessionPrivacy({ ...session, id: 'other-session', private: true });
    await facts.summary('sessions/example/cold-public/agents/main');
    expect(getSpy.mock.calls.length).toBe(readsBeforeOtherFlip);
  });

  it('reads live session privacy from ISessionManager without touching state.json on disk', async () => {
    const liveDocs = new JsonAtomicDocumentStore(storage);
    const getSpy = vi.spyOn(liveDocs, 'get');
    const sessionManager = {
      get: (sessionId: string) =>
        sessionId === 'live-private'
          ? ({
              accessor: {
                get: (token: unknown) => {
                  if (token === ISessionContext) return { workspaceId: 'example', isPrivate: () => true };
                  throw new Error('unexpected token');
                },
              },
            } as never)
          : undefined,
    };
    const liveFacts = new UsageFactStore(
      logs,
      storage,
      model,
      stubLog(),
      liveDocs,
      { current: sessionManager as unknown as ISessionManager, onDidChange: () => ({ dispose: () => {} }) } as never,
    );
    try {
      await liveFacts.commit('sessions/example/live-private/agents/main', 0, checkpoint(1), [normalizeUsageFact(fact(), 'main')!]);
      expect(await liveFacts.summary('sessions/example/live-private/agents/main')).toEqual({});
      expect(getSpy).not.toHaveBeenCalled();
    } finally {
      await liveFacts.dispose();
    }
  });

  it('coalesces contiguous non-usage wire appends and folds them into the next usage batch without intermediate journal writes', async () => {
    const appendSpy = vi.spyOn(storage, 'append');
    const applySpy = vi.spyOn(model, 'apply');
    for (let i = 0; i < 20; i++) {
      logs.append(SCOPE, KEY, { type: 'message', time: i + 1, text: `msg-${i}` });
      await logs.flush(SCOPE, KEY);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(appendSpy.mock.calls.filter(([, key]) => key === 'facts.jsonl')).toHaveLength(0);
    expect(applySpy).not.toHaveBeenCalled();

    logs.append(SCOPE, KEY, fact(100));
    await logs.flush(SCOPE, KEY);
    const snapshot = await facts.read(SCOPE);
    expect(snapshot.checkpoint).toMatchObject({ generation: 'legacy', offset: await storage.size(SCOPE, KEY), valid: true });
    expect(snapshot.records).toHaveLength(1);
    expect(snapshot.records[0]?.time).toBe(100);
    expect(appendSpy.mock.calls.filter(([, key]) => key === 'facts.jsonl')).toHaveLength(1);
    expect(applySpy).toHaveBeenCalledTimes(1);
  });

  it('retains the derived AppendLogStore owner across consecutive commits instead of retiring and re-acquiring on each write', async () => {
    const acquireSpy = vi.spyOn(logs, 'acquire');
    for (let i = 1; i <= 5; i++) {
      logs.append(SCOPE, KEY, fact(i));
      await logs.flush(SCOPE, KEY);
      await facts.summary(SCOPE);
    }
    const factAcquires = acquireSpy.mock.calls.filter(([dir, key]) => dir === DIRECTORY && key === 'facts.jsonl');
    expect(factAcquires).toHaveLength(1);
    expect((await facts.read(SCOPE)).records.map((row) => row.time)).toEqual([1, 2, 3, 4, 5]);
  });

  it('flushes coalesced non-usage coverage on demand for checkpoint and journalSize reads', async () => {
    logs.append(SCOPE, KEY, { type: 'message', time: 1, text: 'hello' });
    await logs.flush(SCOPE, KEY);
    logs.append(SCOPE, KEY, { type: 'message', time: 2, text: 'world' });
    await logs.flush(SCOPE, KEY);
    const expectedOffset = await storage.size(SCOPE, KEY);
    const cp = await facts.checkpoint(SCOPE);
    expect(cp).toMatchObject({ generation: 'legacy', offset: expectedOffset, size: expectedOffset, valid: true });
    expect(await facts.journalSize(SCOPE)).toBeGreaterThan(0);
  });

  it('preserves source ordering when a read queues while publication is in flight and later appends include non-usage records', async () => {
    let releaseFirstApply!: () => void;
    let firstApplyStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstApplyStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseFirstApply = resolve; });
    const originalApply = model.apply.bind(model);
    let intercepted = false;
    const applySpy = vi.spyOn(model, 'apply').mockImplementation(async (page) => {
      if (!intercepted) {
        intercepted = true;
        firstApplyStarted();
        await gate;
      }
      return originalApply(page);
    });
    try {
      logs.append(SCOPE, KEY, fact(1));
      await logs.flush(SCOPE, KEY);
      await started;

      const summaryPromise = facts.summary(SCOPE);
      logs.append(SCOPE, KEY, fact(2));
      await logs.flush(SCOPE, KEY);
      logs.append(SCOPE, KEY, { type: 'message', time: 3, text: 'between-facts' });
      await logs.flush(SCOPE, KEY);

      releaseFirstApply();
      await summaryPromise;

      logs.append(SCOPE, KEY, fact(4));
      await logs.flush(SCOPE, KEY);

      const snapshot = await facts.read(SCOPE);
      const expectedOffset = await storage.size(SCOPE, KEY);
      expect(snapshot.records.map((row) => row.time)).toEqual([1, 2, 4]);
      expect(snapshot.checkpoint).toMatchObject({ offset: expectedOffset, size: expectedOffset, valid: true });
    } finally {
      applySpy.mockRestore();
    }
  });

  it('discards buffered non-usage coverage when a session is marked private', async () => {
    logs.append(SCOPE, KEY, { type: 'message', time: 1, text: 'buffered-before-private' });
    await logs.flush(SCOPE, KEY);
    await facts.setSessionPrivacy({ ...session, updatedAt: 1, private: true });
    expect(await facts.journalSize(SCOPE)).toBe(0);
    await facts.setSessionPrivacy({ ...session, updatedAt: 2, private: false });
    expect(await facts.journalSize(SCOPE)).toBe(0);
  });

  it('trims surplus idle retained AppendLogStore owners after a concurrent burst', async () => {
    const scopes = Array.from({ length: 72 }, (_, index) => `sessions/example/burst-${index}/agents/main`);
    await Promise.all(scopes.map((scope, index) =>
      facts.commit(scope, 0, checkpoint(index + 1), [normalizeUsageFact(fact(index + 1), 'main')!])));
    const retained = Reflect.get(facts, 'retainedLogs') as Map<string, unknown>;
    expect(retained.size).toBeLessThanOrEqual(64);
  });

  it('attaches subagent wire projections immediately when session state.json exists while honoring private and archived flags', async () => {
    const documents = ix.get(IAtomicDocumentStore);
    const subScope = 'sessions/example/live-sub/agents/agent-7';
    await documents.set('sessions/example/live-sub', 'state.json', { id: 'live-sub', createdAt: 1, updatedAt: 10, archived: false, private: false, agents: {} });
    logs.append(subScope, KEY, { ...fact(10), usageScope: 'turn', executorId: 'native' });
    await logs.flush(subScope, KEY);
    await facts.summary(subScope);

    expect(await model.source(subScope)).toMatchObject({ workspaceId: 'example', sessionId: 'live-sub', kind: 'wire' });
    const visible = await model.query({ ...query, includeArchived: false });
    expect(visible.total.usage).toEqual({ inputOther: 1, output: 2, inputCacheRead: 3, inputCacheCreation: 4 });
    expect(visible.incompleteSessions).toBe(0);

    const archivedScope = 'sessions/example/arch-sub/agents/agent-8';
    await documents.set('sessions/example/arch-sub', 'state.json', { id: 'arch-sub', createdAt: 1, updatedAt: 10, archived: true, private: false, agents: {} });
    logs.append(archivedScope, KEY, fact(20));
    await logs.flush(archivedScope, KEY);
    await facts.summary(archivedScope);
    expect((await model.query({ ...query, includeArchived: false })).total.usage.output).toBe(2);
    expect((await model.query({ ...query, includeArchived: true })).total.usage.output).toBe(4);

    const privScope = 'sessions/example/priv-sub/agents/agent-9';
    await documents.set('sessions/example/priv-sub', 'state.json', { id: 'priv-sub', createdAt: 1, updatedAt: 10, archived: false, private: true, agents: {} });
    logs.append(privScope, KEY, fact(30));
    await logs.flush(privScope, KEY);
    await facts.summary(privScope);
    expect((await model.query({ ...query, includeArchived: true })).total.usage.output).toBe(4);
    expect((await model.query({ ...query, includeArchived: true })).incompleteSessions).toBe(0);
  });

  it('freezes journal_offset on Sample D checkpoint gap, deduplicates Sample E replay, and recovers cleanly across restart and rebuild', async () => {
    const documents = ix.get(IAtomicDocumentStore);
    await documents.set('sessions/example/session', 'state.json', { id: 'session', createdAt: 1, updatedAt: 10, archived: false, private: false, agents: {} });
    const f1 = normalizeUsageFact(fact(1), 'main')!;
    const f2 = normalizeUsageFact(fact(2), 'main')!;
    const f3 = normalizeUsageFact(fact(3), 'main')!;
    const batch1 = { version: 1, start: 0, checkpoint: checkpoint(100), records: [f1] };
    const sampleDGap = { version: 1, start: 250, checkpoint: checkpoint(400), records: [f3] };
    const sampleEReplay = { version: 1, start: 50, checkpoint: checkpoint(100), records: [f1] };
    const raw = [batch1, sampleDGap, sampleEReplay].map((row) => JSON.stringify(row)).join('\n') + '\n';
    await storage.write(DIRECTORY, 'facts.jsonl', Buffer.from(raw));

    const beforeRecovery = await facts.read(SCOPE);
    expect(beforeRecovery.records.map((row) => row.time)).toEqual([1]);
    expect(beforeRecovery.checkpoint?.offset).toBe(100);
    const gappedHead = await model.source(SCOPE);
    expect(gappedHead).toBeDefined();
    expect(gappedHead!.journalOffset).toBeLessThan(gappedHead!.journalSize);
    expect((await model.query(query)).incompleteSessions).toBe(1);

    await facts.commit(SCOPE, 100, checkpoint(400), [f2, f3]);
    const afterRecovery = await facts.read(SCOPE);
    expect(afterRecovery.records.map((row) => row.time)).toEqual([1, 2, 3]);
    expect(afterRecovery.checkpoint?.offset).toBe(400);
    const recoveredHead = await model.source(SCOPE);
    expect(recoveredHead!.journalOffset).toBe(recoveredHead!.journalSize);
    expect((await model.query(query)).incompleteSessions).toBe(0);

    await close();
    open();
    const afterRestart = await facts.read(SCOPE);
    expect(afterRestart.records.map((row) => row.time)).toEqual([1, 2, 3]);
    expect((await model.query(query)).total.usage.output).toBe(6);

    await close();
    await rm(join(home, 'cache', 'usage-read-model-v2'), { recursive: true, force: true });
    open();
    const afterRebuild = await facts.read(SCOPE);
    expect(afterRebuild.records.map((row) => row.time)).toEqual([1, 2, 3]);
    expect((await model.query(query)).total.usage.output).toBe(6);
    expect((await model.query(query)).incompleteSessions).toBe(0);
  });

  it('re-absorbs bridged tail batches after a 0-record prefix recovery and keeps journal_offset frozen when a second gap remains', async () => {
    const documents = ix.get(IAtomicDocumentStore);
    await documents.set('sessions/example/session', 'state.json', { id: 'session', createdAt: 1, updatedAt: 10, archived: false, private: false, agents: {} });
    const f1 = normalizeUsageFact(fact(1), 'main')!;
    const f2 = normalizeUsageFact(fact(2), 'main')!;

    await facts.commit(SCOPE, 0, checkpoint(145), [f1]);
    await facts.commit(SCOPE, 174, checkpoint(319), [f2]);
    const gapped = await model.source(SCOPE);
    expect(gapped?.checkpoint?.offset).toBe(145);
    expect(gapped!.journalOffset).toBeLessThan(gapped!.journalSize);

    await facts.commit(SCOPE, 145, checkpoint(174), []);
    const bridged = await facts.read(SCOPE);
    expect(bridged.records.map((row) => row.time)).toEqual([1, 2]);
    expect(bridged.checkpoint?.offset).toBe(319);
    const bridgedHead = await model.source(SCOPE);
    expect(bridgedHead!.journalOffset).toBe(bridgedHead!.journalSize);
    expect((await model.query(query)).incompleteSessions).toBe(0);

    const secondScope = 'sessions/example/session-r103-still-gapped/agents/main';
    await documents.set('sessions/example/session-r103-still-gapped', 'state.json', { id: 'session-r103-still-gapped', createdAt: 1, updatedAt: 10, archived: false, private: false, agents: {} });
    await facts.commit(secondScope, 0, checkpoint(145), [f1]);
    await facts.commit(secondScope, 200, checkpoint(319), [f2]);
    const revBefore = (await model.query(query)).revision;
    await facts.commit(secondScope, 145, checkpoint(174), []);
    const stillGapped = await model.source(secondScope);
    expect(stillGapped?.checkpoint?.offset).toBe(174);
    expect(stillGapped!.journalOffset).toBeLessThan(stillGapped!.journalSize);
    const afterPartial = await model.query(query);
    expect(afterPartial.revision).not.toBe(revBefore);
    expect(afterPartial.incompleteSessions).toBe(1);
  });

  it('round-trips wire usageScope, executorId, and requestKind through facts journal and SQLite across restart', async () => {
    const documents = ix.get(IAtomicDocumentStore);
    const rkScope = 'sessions/example/rk-wire/agents/main';
    await documents.set('sessions/example/rk-wire', 'state.json', { id: 'rk-wire', createdAt: 1, updatedAt: 10, archived: false, private: false, agents: {} });
    logs.append(rkScope, KEY, { ...fact(55), usageScope: 'session', executorId: 'native', requestKind: 'memory_advice' });
    await logs.flush(rkScope, KEY);

    const immediate = await facts.read(rkScope);
    expect(immediate.records).toHaveLength(1);
    expect(immediate.records[0]).toMatchObject({ usageScope: 'session', executorId: 'native', requestKind: 'memory_advice' });

    await close();
    open();
    const afterRestart = await model.read(rkScope, undefined, 0, 10);
    expect(afterRestart.records).toHaveLength(1);
    expect(afterRestart.records[0]).toMatchObject({ usageScope: 'session', executorId: 'native', requestKind: 'memory_advice' });
  });
});
