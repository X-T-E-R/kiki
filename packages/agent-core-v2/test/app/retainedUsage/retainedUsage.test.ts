import { promises as fsp } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IEventService } from '#/app/event/event';
import { EventService } from '#/app/event/eventService';
import {
  IRetainedUsageService,
  RETAINED_USAGE_VERSION,
  RETAINED_USAGE_KEY,
  EPHEMERAL_USAGE_KEY,
  OPERATION_USAGE_KEY,
  IMPORTED_USAGE_DIR,
  IMPORTED_USAGE_INDEX_KEY,
  type ImportedUsageLedgerWrite,
  type RetainedDeletedSessionUsage,
  type RetainedUsageListQuery,
  type RetainedUsageRecord,
} from '#/app/retainedUsage/retainedUsage';
import { RetainedUsageService } from '#/app/retainedUsage/retainedUsageService';
import type { SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { SqliteUsageReadModel } from '#/persistence/backends/sqlite/sqliteUsageReadModel';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IUsageReadModel } from '#/persistence/interface/usageReadModel';
import {
  IFileSystemStorageService,
  type StorageReadOptions,
  type StorageReadRange,
} from '#/persistence/interface/storage';
import { drainQueryStoreDisposals } from '#/persistence/queryStoreDisposals';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';

import { stubBootstrap } from '../bootstrap/stubs';
import { stubLog } from '../../_base/log/stubs';

class BlockingFileStorageService extends FileStorageService {
  readonly started: Promise<void>;
  private markStarted!: () => void;

  constructor(baseDir: string) {
    super(baseDir);
    this.started = new Promise<void>((resolve) => {
      this.markStarted = resolve;
    });
  }

  override async *readStream(
    _scope: string,
    _key: string,
    _range?: StorageReadRange,
    options: StorageReadOptions = {},
  ): AsyncIterable<Uint8Array> {
    yield* [];
    this.markStarted();
    options.signal?.throwIfAborted();
    await new Promise<void>((_resolve, reject) => {
      const abort = (): void => reject(options.signal?.reason);
      options.signal?.addEventListener('abort', abort, { once: true });
    });
  }
}

class MeasuringFileStorageService extends FileStorageService {
  bytesRead = 0;
  chunksRead = 0;

  override async *readStream(
    scope: string,
    key: string,
    range?: StorageReadRange,
    options: StorageReadOptions = {},
  ): AsyncIterable<Uint8Array> {
    for await (const chunk of super.readStream(scope, key, range, options)) {
      this.bytesRead += chunk.byteLength;
      this.chunksRead += 1;
      yield chunk;
    }
  }
}

const usage = {
  inputOther: 11,
  output: 7,
  inputCacheRead: 5,
  inputCacheCreation: 3,
};

const summary: SessionSummary = {
  id: 'session-1',
  workspaceId: 'workspace-1',
  cwd: '/workspace',
  title: 'Retained session',
  createdAt: 100,
  updatedAt: 200,
  archived: false,
  usage: {
    total: usage,
    byModel: { 'model-a': usage },
    wireComplete: true,
  },
};

function listQuery(overrides: Partial<RetainedUsageListQuery> = {}): RetainedUsageListQuery {
  return {
    deadlineAt: Number.MAX_SAFE_INTEGER,
    recordLimit: Number.MAX_SAFE_INTEGER,
    ...overrides,
  };
}

async function listItems(
  service: IRetainedUsageService,
  overrides: Partial<RetainedUsageListQuery> = {},
): Promise<readonly RetainedDeletedSessionUsage[]> {
  return (await service.listDeletedSessions(listQuery(overrides))).items;
}

describe('RetainedUsageService', () => {
  let homeDir: string;
  let stores: DisposableStore[];
  let models: IUsageReadModel[];

  beforeEach(async () => {
    homeDir = await fsp.mkdtemp(join(os.tmpdir(), 'retained-usage-'));
    stores = [];
    models = [];
  });

  afterEach(async () => {
    for (const model of models.toReversed()) await model.close();
    for (const store of stores.toReversed()) await store.dispose();
    await drainQueryStoreDisposals();
    await fsp.rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  function build(
    storage: IFileSystemStorageService = new FileStorageService(homeDir),
  ): {
    readonly service: IRetainedUsageService;
    readonly appendLog: IAppendLogStore;
    readonly events: IEventService;
    readonly model: IUsageReadModel;
    readonly documents: IAtomicDocumentStore;
    readonly storage: IFileSystemStorageService;
  } {
    const disposables = new DisposableStore();
    stores.push(disposables);
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(IBootstrapService, stubBootstrap(homeDir));
    ix.stub(ILogService, stubLog());
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    ix.set(IAtomicDocumentStore, new SyncDescriptor(JsonAtomicDocumentStore));
    ix.set(IUsageReadModel, new SyncDescriptor(SqliteUsageReadModel));
    ix.set(IEventService, new SyncDescriptor(EventService));
    ix.set(IRetainedUsageService, new SyncDescriptor(RetainedUsageService));
    const model = ix.get(IUsageReadModel);
    models.push(model);
    return {
      service: ix.get(IRetainedUsageService),
      appendLog: ix.get(IAppendLogStore),
      events: ix.get(IEventService),
      model,
      documents: ix.get(IAtomicDocumentStore),
      storage,
    };
  }

  async function writeLedger(entries: readonly unknown[]): Promise<void> {
    await fsp.mkdir(join(homeDir, 'store'), { recursive: true });
    await fsp.writeFile(
      join(homeDir, 'store/deleted-sessions-v2.jsonl'),
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    );
  }

  it('skips operation, deleted-session and ephemeral retention for a privately marked session', async () => {
    const { service, appendLog, documents, storage } = build();
    const session = { ...summary, id: 'private-session' };
    const sessionScope = `sessions/${session.workspaceId}/${session.id}`;
    await documents.set(sessionScope, 'state.json', { ...session, private: true, agents: { main: { type: 'main' } } });
    await storage.write(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, Buffer.from(`${JSON.stringify({
      type: 'usage.record', time: 150, model: 'model-a', usage, agentId: 'main',
    })}\n`));
    const reads = vi.spyOn(appendLog, 'read');

    await service.recordOperation(session, { time: 160, model: 'model-a', usage, agentId: 'main', usageKnown: true, requestKind: 'output_layer' });
    await expect(service.retainDeletedSession(session)).resolves.toMatchObject({ deleted: true, records: [], complete: true });
    await service.retainEphemeralUsage!(sessionScope, session.workspaceId);

    expect(reads).not.toHaveBeenCalled();
    await expect(storage.size('store', OPERATION_USAGE_KEY)).resolves.toBeUndefined();
    await expect(storage.size('store', RETAINED_USAGE_KEY)).resolves.toBeUndefined();
    await expect(storage.size('store', EPHEMERAL_USAGE_KEY)).resolves.toBeUndefined();
  });

  it('restores deleted privacy exclusions after rebuilding the Usage cache', async () => {
    const first = build();
    await first.service.recordOperation(summary, { time: 160, model: 'model-a', usage, agentId: 'main', usageKnown: true, requestKind: 'output_layer' });
    const sessionScope = `sessions/${summary.workspaceId}/${summary.id}`;
    await first.documents.set(sessionScope, 'state.json', { ...summary, private: true });
    await first.service.retainDeletedSession({ ...summary, private: true });
    await first.documents.delete(sessionScope, 'state.json');
    await first.model.close();
    await fsp.rm(join(homeDir, 'cache', 'usage-read-model-v2'), { recursive: true, force: true });

    const restarted = build();
    await expect(restarted.service.privateSessions()).resolves.toEqual([{ id: summary.id, workspaceId: summary.workspaceId }]);
    await expect(restarted.model.isPrivateSession(summary.workspaceId, summary.id)).resolves.toBe(true);
    await expect(restarted.service.readOperationSummary(summary.workspaceId, summary.id, listQuery())).resolves.toMatchObject({ totals: undefined, complete: true });
    const exported = [];
    for await (const event of restarted.service.readExportUsage!(false)) if (event.kind === 'operation' || event.kind === 'session') exported.push(event);
    expect(exported).toEqual([]);
    await expect(listItems(restarted.service)).resolves.toEqual([]);
  });

  it('retains deleted session aggregates and attributed records across restart', async () => {
    const first = build();
    const sessionScope = 'sessions/workspace-1/session-1';
    first.appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record',
      time: 150,
      model: 'model-a',
      usage,
      usageScope: 'turn',
      turnId: 3,
      agentId: 'main',
      provider: 'provider-a',
      modelAlias: 'model-a',
      profileName: 'coder',
      executorId: 'native',
    });
    await first.appendLog.flush();

    await first.service.retainDeletedSession(summary);
    await fsp.rm(join(homeDir, sessionScope), { recursive: true, force: true });
    await first.model.close();

    const restarted = build();
    await expect(listItems(restarted.service)).resolves.toEqual([
      {
        version: RETAINED_USAGE_VERSION,
        ...summary,
        deleted: true,
        deletedAt: expect.any(Number),
        records: [
          {
            time: 150,
            model: 'model-a',
            usage,
            usageScope: 'turn',
            turnId: 3,
            agentId: 'main',
            provider: 'provider-a',
            modelAlias: 'model-a',
            profileName: 'coder',
            executorId: 'native',
          },
        ],
        complete: true,
      },
    ]);
  });

  it('retains temporary usage without session identifiers, titles, or prompts', async () => {
    const first = build();
    const published = vi.spyOn(first.events, 'publish');
    const sessionScope = 'ephemeral/workspace-1/private-session';
    first.appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record', time: 150, model: 'model-a', usage,
      agentId: 'main', profileName: 'secret title', turnId: 3,
    });
    await first.appendLog.flush();
    expect(published).not.toHaveBeenCalled();
    await first.service.retainEphemeralUsage!(sessionScope, 'workspace-1');
    expect(published).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'event.usage.settled', payload: {} }));
    await first.service.retainEphemeralUsage!(sessionScope, 'workspace-1');
    expect(published).toHaveBeenCalledTimes(1);
    await fsp.rm(join(homeDir, sessionScope), { recursive: true, force: true });
    const ledger = await fsp.readFile(join(homeDir, 'store/ephemeral-totals-v1.jsonl'), 'utf8');
    expect(ledger).not.toMatch(/private-session|secret title|turnId|agentId/);
    await first.model.close();
    const restarted = build();
    expect((await restarted.service.listEphemeralUsage!(listQuery())).items).toEqual([
      { workspaceId: 'workspace-1', time: 150, model: 'model-a', usage },
    ]);
    expect(await listItems(restarted.service)).toEqual([]);
  });

  it('does not double-count a committed ephemeral source after removal fails and retention retries', async () => {
    const first = build();
    const scope = 'ephemeral/workspace-1/retry-source';
    first.appendLog.append(`${scope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record', time: 150, model: 'model-a', usage,
    });
    await first.appendLog.flush();
    await first.service.retainEphemeralUsage!(scope, 'workspace-1');
    const remove = vi.spyOn(fsp, 'rm').mockRejectedValueOnce(new Error('source-remove-failed'));
    await expect(fsp.rm(join(homeDir, scope), { recursive: true })).rejects.toThrow('source-remove-failed');
    remove.mockRestore();
    const ledgerBefore = await fsp.readFile(join(homeDir, 'store/ephemeral-totals-v1.jsonl'), 'utf8');
    await first.model.close();
    const restarted = build();
    await restarted.service.retainEphemeralUsage!(scope, 'workspace-1');
    expect(await fsp.readFile(join(homeDir, 'store/ephemeral-totals-v1.jsonl'), 'utf8')).toBe(ledgerBefore);
    const native = await restarted.service.listEphemeralUsage!(listQuery());
    const exported = [];
    for await (const event of restarted.service.readExportUsage!(true)) if (event.kind === 'ephemeral') exported.push(event.record);
    expect(native.complete).toBe(true);
    expect(native.items).toEqual([{ workspaceId: 'workspace-1', time: 150, model: 'model-a', usage }]);
    expect(exported).toEqual(native.items);
  });

  it.each([RETAINED_USAGE_KEY, EPHEMERAL_USAGE_KEY])('commits the EOF continuation of %s once and reuses it after reopening', async (key) => {
    const first = build();
    const sessionScope = 'sessions/workspace-1/session-1';
    first.appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, { type: 'usage.record', time: 150, model: 'model-a', usage });
    await first.appendLog.flush();
    if (key === RETAINED_USAGE_KEY) await first.service.retainDeletedSession(summary);
    else await first.service.retainEphemeralUsage!(sessionScope, 'workspace-1');
    const apply = vi.spyOn(first.model, 'apply');
    expect((await first.service.prepareReadModel!(listQuery())).complete).toBe(true);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]![0]).toMatchObject({ source: `retained-ledger:${key}`, publish: expect.any(Object), continuation: expect.any(Object) });
    await first.model.close();
    const reopened = build();
    const replay = vi.spyOn(reopened.model, 'apply');
    expect((await reopened.service.prepareReadModel!(listQuery())).complete).toBe(true);
    expect(replay).not.toHaveBeenCalled();
    const rows = await reopened.model.retained();
    expect(rows).toHaveLength(1);
    expect((await reopened.model.read(rows[0]!.source)).records).toMatchObject([{ usage }]);
  });

  it('persists an unfinished ledger tail through reopening and publishes its later commit once', async () => {
    const first = build();
    first.appendLog.append('store', EPHEMERAL_USAGE_KEY, { kind: 'source', sourceId: 'tail', recordCount: 1 });
    first.appendLog.append('store', EPHEMERAL_USAGE_KEY, { kind: 'record', record: { workspaceId: 'workspace-1', time: 150, model: 'model-a', usage } });
    await first.appendLog.flush();
    const apply = vi.spyOn(first.model, 'apply');
    expect((await first.service.prepareReadModel!(listQuery())).complete).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
    const saved = await first.model.progress(`retained-ledger:${EPHEMERAL_USAGE_KEY}`);
    expect(saved?.parser).toMatchObject({ current: { observed: 1, count: 1 } });
    await first.model.close();
    const reopened = build();
    reopened.appendLog.append('store', EPHEMERAL_USAGE_KEY, { kind: 'commit', sourceId: 'tail' });
    await reopened.appendLog.flush();
    const resumed = vi.spyOn(reopened.model, 'apply');
    expect((await reopened.service.prepareReadModel!(listQuery())).complete).toBe(true);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(resumed.mock.calls[0]![0].expected?.offset).toBe(saved?.offset);
    expect((await reopened.service.listEphemeralUsage!(listQuery())).items).toEqual([{ workspaceId: 'workspace-1', time: 150, model: 'model-a', usage }]);
  });

  it('resumes a budgeted transaction after cancellation and reopening from its durable offset', async () => {
    const first = build();
    await first.appendLog.rewrite('store', EPHEMERAL_USAGE_KEY, [
      { kind: 'source', sourceId: 'budgeted', recordCount: 2 },
      ...[150, 160].map((time) => ({ kind: 'record', record: { workspaceId: 'workspace-1', time, model: 'model-a', usage } })),
      { kind: 'commit', sourceId: 'budgeted' },
    ]);
    expect(await first.service.prepareReadModel!(listQuery({ recordLimit: 1 }))).toMatchObject({ complete: false, incompleteReason: 'record_budget', scannedRecords: 1 });
    const saved = await first.model.progress(`retained-ledger:${EPHEMERAL_USAGE_KEY}`);
    expect(saved?.parser).toMatchObject({ current: { observed: 0, count: 2 } });
    const controller = new AbortController();
    controller.abort();
    await expect(first.service.prepareReadModel!(listQuery({ signal: controller.signal }))).rejects.toThrow();
    expect(await first.model.progress(`retained-ledger:${EPHEMERAL_USAGE_KEY}`)).toEqual(saved);
    await first.model.close();
    const reopened = build();
    const apply = vi.spyOn(reopened.model, 'apply');
    expect(await reopened.service.prepareReadModel!(listQuery())).toMatchObject({ complete: true, scannedRecords: 2 });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]![0].expected?.offset).toBe(saved?.offset);
    const rows = await reopened.model.retained();
    expect((await reopened.model.read(rows[0]!.source)).records).toHaveLength(2);
  });

  it('persists damage after a committed EOF and replaces it only after a ledger generation change', async () => {
    const first = build();
    const transaction = (sourceId: string) => [
      { kind: 'source', sourceId, recordCount: 1 },
      { kind: 'record', record: { workspaceId: 'workspace-1', time: 150, model: 'model-a', usage } },
      { kind: 'commit', sourceId },
    ];
    await first.appendLog.rewrite('store', EPHEMERAL_USAGE_KEY, transaction('damaged'));
    await fsp.appendFile(join(homeDir, 'store', EPHEMERAL_USAGE_KEY), '{"kind":');
    const apply = vi.spyOn(first.model, 'apply');
    expect((await first.service.prepareReadModel!(listQuery())).complete).toBe(false);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1]![0].progress.parser).toMatchObject({ damaged: true, current: undefined });
    expect(apply.mock.calls[1]![0].progress.offset).toBe(apply.mock.calls[0]![0].continuation?.offset);
    await first.model.close();
    const reopened = build();
    const replay = vi.spyOn(reopened.model, 'apply');
    expect((await reopened.service.prepareReadModel!(listQuery())).complete).toBe(false);
    expect(replay).not.toHaveBeenCalled();
    await reopened.appendLog.rewrite('store', EPHEMERAL_USAGE_KEY, transaction('repaired'));
    expect((await reopened.service.prepareReadModel!(listQuery())).complete).toBe(true);
    expect(replay).toHaveBeenCalledTimes(1);
    expect(replay.mock.calls[0]![0].expected).toBeUndefined();
    expect(await reopened.model.retained()).toMatchObject([{ source: 'retained:ephemeral:repaired' }]);
  });

  it('completes a partially appended ephemeral source once and preserves genuine equal records', async () => {
    const { service, appendLog, events } = build();
    const published = vi.spyOn(events, 'publish');
    const scope = 'ephemeral/workspace-1/partial-source';
    for (let i = 0; i < 2; i++) appendLog.append(`${scope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record', time: 150, model: 'model-a', usage,
    });
    await appendLog.flush();
    const original = appendLog.append.bind(appendLog);
    let writes = 0;
    const failure = vi.spyOn(appendLog, 'append').mockImplementation((scope, key, record, options) => {
      if (key === 'ephemeral-totals-v1.jsonl' && ++writes === 3) throw new Error('append-failed');
      original(scope, key, record, options);
    });
    await expect(service.retainEphemeralUsage!(scope, 'workspace-1')).rejects.toThrow('append-failed');
    expect(published).not.toHaveBeenCalled();
    failure.mockRestore();
    await appendLog.flush();
    expect(await service.listEphemeralUsage!(listQuery())).toMatchObject({ items: [], complete: false });
    await service.retainEphemeralUsage!(scope, 'workspace-1');
    await service.retainEphemeralUsage!(scope, 'workspace-1');
    const native = await service.listEphemeralUsage!(listQuery());
    const exported = [];
    for await (const event of service.readExportUsage!(true)) if (event.kind === 'ephemeral') exported.push(event.record);
    expect(native.complete).toBe(true);
    expect(native.items).toHaveLength(2);
    expect(native.items.reduce((n, record) => n + record.usage.inputOther, 0)).toBe(usage.inputOther * 2);
    expect(exported).toEqual(native.items);
    expect((await service.listEphemeralUsage!(listQuery({ workspaceIds: ['workspace-2'], recordLimit: 0 }))).complete).toBe(true);
  });

  it('keeps anonymous ephemeral history distinct without guessing from equal token values', async () => {
    const { service, appendLog } = build();
    for (let i = 0; i < 2; i++) appendLog.append('store', 'ephemeral-totals-v1.jsonl', {
      workspaceId: 'workspace-1', time: 150, model: 'model-a', usage,
    });
    await appendLog.flush();
    expect((await service.listEphemeralUsage!(listQuery())).items).toHaveLength(2);
    const exported = [];
    for await (const event of service.readExportUsage!(true)) if (event.kind === 'ephemeral') exported.push(event.record);
    expect(exported).toHaveLength(2);
  });

  it('preserves known, unknown, and absent usage provenance across retention restart', async () => {
    const first = build();
    const sessionScope = 'sessions/workspace-1/session-1';
    const zeroUsage = {
      inputOther: 0,
      output: 0,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    };
    for (const record of [
      {
        type: 'usage.record',
        time: 150,
        model: 'missing-usage',
        usage: zeroUsage,
        usageKnown: false,
      },
      {
        type: 'usage.record',
        time: 160,
        model: 'provider-zero',
        usage: zeroUsage,
        usageKnown: true,
      },
      {
        type: 'usage.record',
        time: 170,
        model: 'legacy-zero',
        usage: zeroUsage,
      },
    ]) {
      first.appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, record);
    }
    await first.appendLog.flush();

    const retained = await first.service.retainDeletedSession(summary);
    expect(retained.records).toEqual([
      { time: 150, model: 'missing-usage', usage: zeroUsage, usageKnown: false },
      { time: 160, model: 'provider-zero', usage: zeroUsage, usageKnown: true },
      { time: 170, model: 'legacy-zero', usage: zeroUsage },
    ]);
    expect(retained.records[2]).not.toHaveProperty('usageKnown');

    await fsp.rm(join(homeDir, sessionScope), { recursive: true, force: true });
    await first.model.close();
    const restarted = build();
    const items = await listItems(restarted.service);
    expect(items[0]?.records).toEqual(retained.records);
    expect(items[0]?.records[2]).not.toHaveProperty('usageKnown');
  });

  it('does not fail when no retained ledger exists', async () => {
    const { service } = build();

    await expect(listItems(service)).resolves.toEqual([]);
  });

  it('ignores a v1 ledger without blocking v2 reads and writes', async () => {
    const storeDir = join(homeDir, 'store');
    const v1Path = join(storeDir, 'deleted-sessions-v1.jsonl');
    const v2Path = join(storeDir, 'deleted-sessions-v2.jsonl');
    const v1Ledger = `${JSON.stringify({
      version: RETAINED_USAGE_VERSION,
      ...summary,
      deleted: true,
      deletedAt: 250,
      records: [],
      complete: true,
    })}\n`;
    await fsp.mkdir(storeDir, { recursive: true });
    await fsp.writeFile(v1Path, v1Ledger);
    const { service, appendLog } = build();

    await expect(service.listDeletedSessions(listQuery())).resolves.toEqual({
      items: [],
      complete: true,
      incompleteReason: undefined,
      scannedRecords: 0,
    });
    await expect(fsp.stat(v2Path)).rejects.toMatchObject({ code: 'ENOENT' });

    const sessionScope = 'sessions/workspace-1/session-1';
    appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'metadata',
      protocol_version: '1',
      created_at: 100,
    });
    await appendLog.flush();
    await service.retainDeletedSession(summary);

    await expect(listItems(service)).resolves.toEqual([
      expect.objectContaining({ id: 'session-1', workspaceId: 'workspace-1' }),
    ]);
    await expect(fsp.readFile(v1Path, 'utf8')).resolves.toBe(v1Ledger);
    await expect(fsp.stat(v2Path)).resolves.toMatchObject({ isFile: expect.any(Function) });
  });

  it('preserves archive state only when an archived session is later deleted', async () => {
    const { service, appendLog } = build();
    const archived = { ...summary, archived: true, archivedAt: 250 };
    const sessionScope = 'sessions/workspace-1/session-1';
    appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'metadata',
      protocol_version: '1',
      created_at: 100,
    });
    await appendLog.flush();

    await expect(listItems(service)).resolves.toEqual([]);
    await service.retainDeletedSession(archived);

    await expect(listItems(service)).resolves.toEqual([
      expect.objectContaining({ archived: true, archivedAt: 250, deleted: true }),
    ]);
  });

  it('uses the latest immutable snapshot when a failed delete is retried', async () => {
    const { service, appendLog } = build();
    const sessionScope = 'sessions/workspace-1/session-1';
    appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'metadata',
      protocol_version: '1',
      created_at: 100,
    });
    await appendLog.flush();

    await service.retainDeletedSession(summary);
    await service.retainDeletedSession({ ...summary, updatedAt: 300 });

    await expect(listItems(service)).resolves.toEqual([
      expect.objectContaining({ id: 'session-1', updatedAt: 300, deleted: true }),
    ]);
  });

  it('returns an incomplete prefix when the usage-record budget is exhausted', async () => {
    const { service, appendLog } = build();
    const sessionScope = 'sessions/workspace-1/session-1';
    appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record',
      time: 150,
      model: 'model-a',
      usage,
      agentId: 'main',
    });
    await appendLog.flush();
    await service.retainDeletedSession(summary);

    await expect(
      service.listDeletedSessions(listQuery({ recordLimit: 0 })),
    ).resolves.toEqual({
      items: [],
      complete: false,
      incompleteReason: 'record_budget',
      scannedRecords: 0,
    });
  });

  it('maps an expired deadline and an aborted signal to deadline incompleteness', async () => {
    const { service } = build();
    const controller = new AbortController();
    controller.abort();

    await expect(
      service.listDeletedSessions(listQuery({ deadlineAt: 0 })),
    ).resolves.toEqual({
      items: [],
      complete: false,
      incompleteReason: 'deadline',
      scannedRecords: 0,
    });
    await expect(
      service.listDeletedSessions(listQuery({ signal: controller.signal })),
    ).resolves.toEqual({
      items: [],
      complete: false,
      incompleteReason: 'deadline',
      scannedRecords: 0,
    });
  });

  it('returns when the deadline expires after the storage read blocks', async () => {
    const storage = new BlockingFileStorageService(homeDir);
    const { service, model } = build(storage);
    await writeLedger([{ kind: 'session', version: 1, id: summary.id, workspaceId: summary.workspaceId, recordCount: 1 }]);
    await model.source('');
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    try {
      const startedAt = Date.now();
      const pending = service.listDeletedSessions(listQuery({ deadlineAt: startedAt + 10 }));
      await storage.started;
      await vi.advanceTimersByTimeAsync(10);

      await expect(pending).resolves.toEqual({
        items: [],
        complete: false,
        incompleteReason: 'deadline',
        scannedRecords: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns when the signal aborts after the storage read blocks', async () => {
    const storage = new BlockingFileStorageService(homeDir);
    const { service, model } = build(storage);
    await writeLedger([{ kind: 'session', version: 1, id: summary.id, workspaceId: summary.workspaceId, recordCount: 1 }]);
    await model.source('');
    const controller = new AbortController();
    const pending = service.listDeletedSessions(listQuery({ signal: controller.signal }));
    await storage.started;
    const abortedAt = Date.now();

    controller.abort();

    await expect(pending).resolves.toEqual({
      items: [],
      complete: false,
      incompleteReason: 'deadline',
      scannedRecords: 0,
    });
    expect(Date.now() - abortedAt).toBeLessThan(250);
  });

  it('does not materialize an oversized snapshot when the record budget is zero', async () => {
    const storage = new MeasuringFileStorageService(homeDir);
    const ledgerPath = join(homeDir, 'store/deleted-sessions-v2.jsonl');
    const usageLine = JSON.stringify({
      kind: 'record',
      record: { time: 150, model: 'model-a', usage, agentId: 'main' },
    });
    const ledger = [
      JSON.stringify({
        kind: 'session',
        version: RETAINED_USAGE_VERSION,
        id: summary.id,
        workspaceId: summary.workspaceId,
        recordCount: 20_000,
      }),
      JSON.stringify({
        kind: 'meta',
        cwd: summary.cwd,
        title: summary.title,
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
        archived: summary.archived,
        usage: summary.usage,
        deleted: true,
        deletedAt: 300,
        complete: true,
      }),
      ...Array.from({ length: 20_000 }, () => usageLine),
      JSON.stringify({ kind: 'commit' }),
      '',
    ].join('\n');
    await fsp.mkdir(join(homeDir, 'store'), { recursive: true });
    await fsp.writeFile(ledgerPath, ledger);
    const { service } = build(storage);

    await expect(
      service.listDeletedSessions(listQuery({ recordLimit: 0 })),
    ).resolves.toEqual({
      items: [],
      complete: false,
      incompleteReason: 'record_budget',
      scannedRecords: 0,
    });
    expect(storage.chunksRead).toBe(0);
    expect(storage.bytesRead).toBe(0);
    storage.bytesRead = 0; storage.chunksRead = 0;
    const full = await service.listDeletedSessions(listQuery({ recordLimit: 20_001 }));
    expect(full.complete).toBe(true);
    expect(full.scannedRecords).toBe(20_001);
    expect(full.items[0]?.records).toHaveLength(20_000);
    expect(full.items[0]?.records.reduce((sum, record) => sum + record.usage.inputOther, 0)).toBe(20_000 * usage.inputOther);
    expect(storage.bytesRead).toBe(Buffer.byteLength(ledger));
    expect(storage.chunksRead).toBeGreaterThan(1);
    const iterator = service.readExportUsage!(false);
    const exported: RetainedUsageRecord[] = [];
    for (let i = 0; i < 100; i++) expect(await iterator.next()).toEqual({ done: false, value: { kind: 'progress' } });
    for await (const event of iterator) if (event.kind === 'session') exported.push(...event.snapshot.records);
    expect(exported).toHaveLength(20_000);
    expect(exported.reduce((sum, record) => sum + record.usage.inputOther, 0)).toBe(20_000 * usage.inputOther);
  });

  it('does not read or parse an oversized record beyond the record budget', async () => {
    const storage = new MeasuringFileStorageService(homeDir);
    const ledgerPath = join(homeDir, 'store/deleted-sessions-v2.jsonl');
    const ledger = [
      JSON.stringify({
        kind: 'session',
        version: RETAINED_USAGE_VERSION,
        id: summary.id,
        workspaceId: summary.workspaceId,
        recordCount: 1,
      }),
      JSON.stringify({
        kind: 'meta',
        cwd: summary.cwd,
        title: summary.title,
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
        archived: summary.archived,
        usage: summary.usage,
        deleted: true,
        deletedAt: 300,
        complete: true,
      }),
      JSON.stringify({
        kind: 'record',
        record: { time: 150, model: 'm'.repeat(5_000_000), usage, agentId: 'main' },
      }),
      JSON.stringify({ kind: 'commit' }),
      '',
    ].join('\n');
    const fileBytes = new TextEncoder().encode(ledger).byteLength;
    await fsp.mkdir(join(homeDir, 'store'), { recursive: true });
    await fsp.writeFile(ledgerPath, ledger);
    const { service } = build(storage);
    const originalParse = JSON.parse;
    let parsedOversizedEntry = false;
    const parse = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (text.length > 1_000_000) parsedOversizedEntry = true;
      return originalParse(text, reviver);
    });

    try {
      await expect(
        service.listDeletedSessions(listQuery({ recordLimit: 1 })),
      ).resolves.toEqual({
        items: [],
        complete: false,
        incompleteReason: 'record_budget',
        scannedRecords: 1,
      });
    } finally {
      parse.mockRestore();
    }
    expect(storage.chunksRead).toBe(1);
    expect(storage.bytesRead).toBeLessThan(fileBytes / 10);
    expect(storage.bytesRead).toBe(64 * 1024);
    expect(parsedOversizedEntry).toBe(false);
  });

  it('filters workspaces from the shared imported source without spending another record budget', async () => {
    const { service, appendLog } = build();
    const sessionScope = 'sessions/workspace-1/session-1';
    appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record',
      time: 150,
      model: 'model-a',
      usage,
      agentId: 'main',
    });
    await appendLog.flush();
    await service.retainDeletedSession(summary);
    expect((await service.listDeletedSessions(listQuery())).items).toHaveLength(1);

    await expect(
      service.listDeletedSessions(
        listQuery({ workspaceIds: ['workspace-2'], recordLimit: 0 }),
      ),
    ).resolves.toEqual({
      items: [],
      complete: true,
      incompleteReason: undefined,
      scannedRecords: 0,
    });
  });

  it('marks a truncated retained ledger prefix incomplete', async () => {
    const { service, appendLog } = build();
    const sessionScope = 'sessions/workspace-1/session-1';
    appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'metadata',
      protocol_version: '1',
      created_at: 100,
    });
    await appendLog.flush();
    await service.retainDeletedSession(summary);
    await fsp.appendFile(join(homeDir, 'store/deleted-sessions-v2.jsonl'), '{"version":1');

    const result = await service.listDeletedSessions(listQuery());

    expect(result.items).toHaveLength(1);
    expect(result.complete).toBe(false);
    expect(result.incompleteReason).toBeUndefined();
  });

  it.each([
    ['fewer than declared', 2],
    ['more than declared', 0],
  ] as const)(
    'marks a committed snapshot with %s records incomplete',
    async (_kind, recordCount) => {
      await writeLedger([
        {
          kind: 'session',
          version: RETAINED_USAGE_VERSION,
          id: summary.id,
          workspaceId: summary.workspaceId,
          recordCount,
        },
        {
          kind: 'meta',
          cwd: summary.cwd,
          title: summary.title,
          createdAt: summary.createdAt,
          updatedAt: summary.updatedAt,
          archived: summary.archived,
          usage: summary.usage,
          deleted: true,
          deletedAt: 300,
          complete: true,
        },
        {
          kind: 'record',
          record: { time: 150, model: 'model-a', usage, agentId: 'main' },
        },
        { kind: 'commit' },
      ]);
      const { service } = build();

      await expect(service.listDeletedSessions(listQuery())).resolves.toEqual({
        items: [],
        complete: false,
        incompleteReason: undefined,
        scannedRecords: 2,
      });
    },
  );

  it('marks an uncommitted transaction before a valid transaction incomplete', async () => {
    const meta = {
      kind: 'meta',
      cwd: summary.cwd,
      title: summary.title,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      archived: summary.archived,
      usage: summary.usage,
      deleted: true,
      deletedAt: 300,
      complete: true,
    };
    await writeLedger([
      {
        kind: 'session',
        version: RETAINED_USAGE_VERSION,
        id: 'incomplete-session',
        workspaceId: summary.workspaceId,
        recordCount: 1,
      },
      meta,
      {
        kind: 'record',
        record: { time: 150, model: 'model-a', usage, agentId: 'main' },
      },
      {
        kind: 'session',
        version: RETAINED_USAGE_VERSION,
        id: 'valid-session',
        workspaceId: summary.workspaceId,
        recordCount: 0,
      },
      meta,
      { kind: 'commit' },
    ]);
    const { service } = build();

    await expect(service.listDeletedSessions(listQuery())).resolves.toEqual({
      items: [expect.objectContaining({ id: 'valid-session' })],
      complete: false,
      incompleteReason: undefined,
      scannedRecords: 3,
    });
  });

  it('retains usage from the main agent and a forked subagent', async () => {
    const { service, appendLog } = build();
    const sessionScope = 'sessions/workspace-1/session-1';
    appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record',
      time: 150,
      model: 'model-a',
      usage,
      agentId: 'main',
    });
    appendLog.append(`${sessionScope}/agents/worker`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record',
      time: 160,
      model: 'model-b',
      usage,
      agentId: 'worker',
      parentAgentId: 'main',
    });
    await appendLog.flush();

    const retained = await service.retainDeletedSession(summary);

    expect(retained.complete).toBe(true);
    expect(retained.records.map((record) => record.agentId).toSorted()).toEqual([
      'main',
      'worker',
    ]);
  });

  it.each(['missing', 'empty', 'truncated'] as const)(
    'marks a %s agent wire incomplete',
    async (kind) => {
      const { service } = build();
      const agentDir = join(homeDir, 'sessions/workspace-1/session-1/agents/main');
      await fsp.mkdir(agentDir, { recursive: true });
      if (kind === 'empty') {
        await fsp.writeFile(join(agentDir, AGENT_WIRE_RECORD_KEY), '');
      } else if (kind === 'truncated') {
        await fsp.writeFile(
          join(agentDir, AGENT_WIRE_RECORD_KEY),
          `${JSON.stringify({ type: 'metadata', protocol_version: '1', created_at: 100 })}\n{"type":"usage.record"`,
        );
      }

      await expect(service.retainDeletedSession(summary)).resolves.toMatchObject({
        complete: false,
      });
    },
  );

  it('filters deleted records by workspace without rewriting the ledger', async () => {
    const { service, appendLog } = build();
    for (const [workspaceId, id] of [
      ['workspace-1', 'session-1'],
      ['workspace-2', 'session-2'],
    ] as const) {
      const sessionScope = `sessions/${workspaceId}/${id}`;
      appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
        type: 'metadata',
        protocol_version: '1',
        created_at: 100,
      });
      await appendLog.flush();
      await service.retainDeletedSession({ ...summary, id, workspaceId });
    }

    await expect(
      listItems(service, { workspaceIds: ['workspace-2'] }),
    ).resolves.toEqual([
      expect.objectContaining({ id: 'session-2', workspaceId: 'workspace-2', deleted: true }),
    ]);
  });

  it('preserves provider and modelAlias attribution through ephemeral retention, export and restart', async () => {
    const first = build();
    const sessionScope = 'ephemeral/workspace-1/attributed-source';
    first.appendLog.append(`${sessionScope}/agents/main`, AGENT_WIRE_RECORD_KEY, {
      type: 'usage.record',
      time: 150,
      model: 'gateway-x/step-5',
      usage,
      provider: 'gateway-x',
      modelAlias: 'gateway-x/step-5',
      agentId: 'main',
      turnId: 4,
      profileName: 'coder',
    });
    await first.appendLog.flush();

    await first.service.retainEphemeralUsage!(sessionScope, 'workspace-1');

    const ledger = await fsp.readFile(join(homeDir, 'store/ephemeral-totals-v1.jsonl'), 'utf8');
    expect(ledger).toContain('"provider":"gateway-x"');
    expect(ledger).toContain('"modelAlias":"gateway-x/step-5"');
    expect(ledger).not.toMatch(/turnId|agentId|profileName/);

    const exported = [];
    for await (const event of first.service.readExportUsage!(true)) if (event.kind === 'ephemeral') exported.push(event.record);
    expect(exported).toEqual([
      { workspaceId: 'workspace-1', time: 150, model: 'gateway-x/step-5', usage, provider: 'gateway-x', modelAlias: 'gateway-x/step-5' },
    ]);

    await first.model.close();
    const restarted = build();
    expect((await restarted.service.listEphemeralUsage!(listQuery())).items).toEqual([
      { workspaceId: 'workspace-1', time: 150, model: 'gateway-x/step-5', usage, provider: 'gateway-x', modelAlias: 'gateway-x/step-5' },
    ]);
  });

  describe('imported usage ledgers', () => {
    function importedTransaction(
      sessionId: string,
      workspaceId: string,
      records: readonly { time: number; model?: string; provider?: string; modelAlias?: string; agentId?: string }[],
    ): unknown[] {
      return [
        { kind: 'session', version: RETAINED_USAGE_VERSION, id: sessionId, workspaceId, recordCount: records.length },
        {
          kind: 'meta',
          title: `${workspaceId} · #${sessionId.slice(-16, -8)}`,
          createdAt: Math.min(...records.map((record) => record.time)),
          updatedAt: Math.max(...records.map((record) => record.time)),
          archived: false,
          deleted: true,
          deletedAt: 500,
          complete: true,
        },
        ...records.map((record) => ({
          kind: 'record',
          record: {
            time: record.time,
            model: record.model ?? 'model-a',
            usage,
            provider: record.provider,
            modelAlias: record.modelAlias,
            agentId: record.agentId,
          },
        })),
        { kind: 'commit' },
      ];
    }

    function ledgerWrite(lines: readonly unknown[], overrides: Partial<ImportedUsageLedgerWrite> = {}): ImportedUsageLedgerWrite {
      const rows = lines as { kind: string; record?: { time: number } }[];
      const times = rows.flatMap(({ record }) => record === undefined ? [] : [record.time]);
      return {
        sourceId: 'remote-box', label: 'Remote Box', hostId: 'host-1', exportedAt: 400, lines,
        sessionCount: rows.filter(({ kind }) => kind === 'session').length, recordCount: times.length, totalTokens: times.length * 26,
        earliestAt: times.length > 0 ? Math.min(...times) : null, latestAt: times.length > 0 ? Math.max(...times) : null,
        ...overrides,
      };
    }

    it('rejects unclosed, orphaned, count-mismatched or malformed ledgers without writing state', async () => {
      const { service, storage, documents } = build();
      const valid = importedTransaction('imported:remote-box:abcd0123456789ab', 'ws-remote', [{ time: 150 }]);
      for (const lines of [
        [],
        [{ kind: 'commit' }],
        valid.slice(0, -1),
        [...valid.slice(0, 2), { kind: 'record', record: { time: 150, model: 'model-a', usage } }],
        [{ kind: 'session', version: RETAINED_USAGE_VERSION, id: 'x', workspaceId: 'w', recordCount: 1 }, { kind: 'record', record: { time: 150, model: 'model-a', usage } }, { kind: 'commit' }],
        valid.map((line) => JSON.parse(JSON.stringify(line).replace('"time":150', '"time":-1'))),
      ]) {
        await expect(service.putImportedUsageLedger!(ledgerWrite(lines))).rejects.toMatchObject({ code: 'request.invalid' });
      }
      await expect(storage.size('store', IMPORTED_USAGE_INDEX_KEY)).resolves.toBeUndefined();
      await expect(documents.get('store', IMPORTED_USAGE_INDEX_KEY)).resolves.toBeUndefined();
      await expect(service.listImportedUsageSources!()).resolves.toEqual([]);
    });

    it('rejects invalid source ids before touching storage', async () => {
      const { service } = build();
      const lines = importedTransaction('imported:x:abcd', 'ws-remote', [{ time: 150 }]);
      for (const sourceId of ['', 'UPPER', 'a/b', 'peers', ' white']) {
        await expect(service.putImportedUsageLedger!(ledgerWrite(lines, { sourceId }))).rejects.toMatchObject({ code: 'request.invalid' });
      }
    });

    it.each([
      { scenario: 'PUT A + PUT B', expected: [['a', 1], ['b', 2]] },
      { scenario: 'DELETE A + PUT B', expected: [['b', 2]] },
      { scenario: 'PUT A + DELETE A + PUT A', expected: [['a', 3]] },
    ] as const)('keeps receipts, catalog and SQLite aligned after $scenario and restart', async ({ scenario, expected }) => {
      const first = build();
      const { service } = first;
      const put = (sourceId: string, count: number) => service.putImportedUsageLedger(ledgerWrite(
        importedTransaction(`imported:${sourceId}:0123456789abcdef`, 'ws', Array.from({ length: count }, (_, i) => ({ time: 150 + i }))),
        { sourceId },
      ));
      const remove = () => service.removeImportedUsageLedger('a');
      const run = async () => {
        if (scenario === 'PUT A + PUT B') return Promise.all([put('a', 1), put('b', 2)]);
        if (scenario === 'DELETE A + PUT B') {
          await put('a', 1);
          expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
          const [removed, b] = await Promise.all([remove(), put('b', 2)]);
          expect(removed).toBe(true);
          return [b];
        }
        const [original, removed, replacement] = await Promise.all([put('a', 1), remove(), put('a', 3)]);
        expect(original.recordCount).toBe(1);
        expect(removed).toBe(true);
        return [replacement];
      };
      const remaining = await run();
      expect(remaining).toMatchObject(expected.map(([sourceId, count]) => ({ sourceId, recordCount: count, totalTokens: 26 * count })));
      const check = async ({ service, model }: ReturnType<typeof build>) => {
        expect(await service.listImportedUsageSources()).toEqual(remaining);
        expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
        const rows = (await model.retained()).toSorted((a, b) => a.source.localeCompare(b.source));
        expect(rows).toHaveLength(expected.length);
        for (const [index, row] of rows.entries()) {
          const [sourceId, count] = expected[index]!;
          expect(row.session.id).toBe(`imported:${sourceId}:0123456789abcdef`);
          const { totals } = await model.summary(row.source);
          expect(totals).toMatchObject({ records: count, usage: { inputOther: 11 * count, output: 7 * count, inputCacheRead: 5 * count, inputCacheCreation: 3 * count } });
        }
      };
      await check(first);
      await first.model.close();
      await stores.at(-1)!.dispose();
      await check(build());
    });

    it('refuses to replace a ledger or drop neighboring sources when the catalog is corrupt', async () => {
      const { service, documents, storage } = build();
      const write = (time: number) => service.putImportedUsageLedger(ledgerWrite(importedTransaction('imported:remote-box:0123456789abcdef', 'ws', [{ time }])));
      const entry = await write(150);
      const broken = { version: 1, sources: { 'remote-box': entry, other: { ...entry, sourceId: 'other', totalTokens: 0.5 } } };
      await documents.set('store', IMPORTED_USAGE_INDEX_KEY, broken);
      const ledger = () => storage.read('store', `${IMPORTED_USAGE_DIR}/remote-box.jsonl`);
      const prior = await ledger();
      await expect(write(160)).rejects.toMatchObject({ code: 'storage.corrupted' });
      await expect(service.removeImportedUsageLedger('remote-box')).rejects.toMatchObject({ code: 'storage.corrupted' });
      expect(await documents.get('store', IMPORTED_USAGE_INDEX_KEY)).toEqual(broken);
      expect(await ledger()).toEqual(prior);
    });

    it('imports, lists and re-imports a ledger idempotently while excluding it from deleted exports', async () => {
      const { service, model } = build();
      const lines = importedTransaction('imported:remote-box:abcd0123456789ab', 'ws-remote', [
        { time: 150, provider: 'gateway-x', modelAlias: 'gateway-x/step-5', agentId: 'main' },
        { time: 160, provider: 'gateway-x', modelAlias: 'gateway-x/step-5', agentId: 'sub_0123456789' },
      ]);
      const written = await service.putImportedUsageLedger!(ledgerWrite(lines));
      expect(written).toMatchObject({
        sourceId: 'remote-box', label: 'Remote Box', hostId: 'host-1', exportedAt: 400,
        sessionCount: 1, recordCount: 2, totalTokens: 2 * (usage.inputOther + usage.output + usage.inputCacheRead + usage.inputCacheCreation),
        earliestAt: 150, latestAt: 160, importedAt: expect.any(Number),
      });
      await expect(service.listImportedUsageSources!()).resolves.toHaveLength(1);

      expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
      const source = 'retained:imported:remote-box:ws-remote\0imported:remote-box:abcd0123456789ab';
      const rows = (await model.retained()).filter((row) => row.source === source);
      expect(rows).toHaveLength(1);
      expect((await model.read(source)).records).toMatchObject([
        { time: 150, provider: 'gateway-x', modelAlias: 'gateway-x/step-5' },
        { time: 160, provider: 'gateway-x', modelAlias: 'gateway-x/step-5' },
      ]);
      expect(await listItems(service)).toEqual([]);
      const exported = [];
      for await (const event of service.readExportUsage!(true)) if (event.kind === 'session' || event.kind === 'ephemeral') exported.push(event);
      expect(exported).toEqual([]);

      const progress = await service.readModelImportProgress!();
      const importedRow = progress.find((row) => row.source === 'retained-ledger:imported-usage/remote-box.jsonl');
      expect(importedRow).toMatchObject({ complete: true });
      expect(importedRow!.readBytes).toBe(importedRow!.size);

      const second = await service.putImportedUsageLedger!(ledgerWrite(lines));
      expect(second.importedAt).toBeGreaterThanOrEqual(written.importedAt);
      expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
      expect((await model.read(source)).records).toHaveLength(2);
      await expect(service.listImportedUsageSources!()).resolves.toHaveLength(1);
    });

    it('retires imported rows on remove so deletion leaves no usage residue', async () => {
      const { service, model, storage, documents } = build();
      const lines = importedTransaction('imported:remote-box:abcd0123456789ab', 'ws-remote', [{ time: 150 }]);
      await service.putImportedUsageLedger!(ledgerWrite(lines));
      expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
      const source = 'retained:imported:remote-box:ws-remote\0imported:remote-box:abcd0123456789ab';
      expect((await model.retained()).some((row) => row.source === source)).toBe(true);

      const fired: number[] = [];
      const subscription = service.onDidChangeImportedUsage!(() => fired.push(1));
      await expect(service.removeImportedUsageLedger!('remote-box')).resolves.toBe(true);
      expect(fired).toHaveLength(1);
      expect((await model.retained()).some((row) => row.source === source)).toBe(false);
      expect((await service.listImportedUsageSources!())).toEqual([]);
      await expect(storage.size('store', `${IMPORTED_USAGE_DIR}/remote-box.jsonl`)).resolves.toBeUndefined();
      await expect(storage.size('store', `${IMPORTED_USAGE_DIR}/remote-box.jsonl.generation`)).resolves.toBeUndefined();
      await expect(documents.get('store', IMPORTED_USAGE_INDEX_KEY)).resolves.toBeUndefined();
      await expect(service.removeImportedUsageLedger!('remote-box')).resolves.toBe(false);
      subscription.dispose();
      expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
      expect((await service.readModelImportProgress!()).some((row) => row.source.includes('imported-usage'))).toBe(false);
    });

    it('self-heals a manually deleted ledger file on the next preparation', async () => {
      const { service, model, storage } = build();
      const lines = importedTransaction('imported:remote-box:abcd0123456789ab', 'ws-remote', [{ time: 150 }]);
      await service.putImportedUsageLedger!(ledgerWrite(lines));
      expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
      const source = 'retained:imported:remote-box:ws-remote\0imported:remote-box:abcd0123456789ab';
      expect((await model.retained()).some((row) => row.source === source)).toBe(true);

      await storage.delete('store', `${IMPORTED_USAGE_DIR}/remote-box.jsonl`);
      expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
      expect((await model.retained()).some((row) => row.source === source)).toBe(false);
      await expect(service.listImportedUsageSources!()).resolves.toEqual([]);
    });

    it('re-imports a rewritten ledger and expires rows of sessions dropped upstream', async () => {
      const { service, model } = build();
      const firstLines = [
        ...importedTransaction('imported:remote-box:aaaaaaaaaaaaaaaa', 'ws-remote', [{ time: 150 }]),
        ...importedTransaction('imported:remote-box:bbbbbbbbbbbbbbbb', 'ws-remote', [{ time: 160 }]),
      ];
      await service.putImportedUsageLedger!(ledgerWrite(firstLines));
      expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
      const second = 'retained:imported:remote-box:ws-remote\0imported:remote-box:bbbbbbbbbbbbbbbb';
      expect((await model.retained()).filter((row) => row.source.startsWith('retained:imported:'))).toHaveLength(2);

      const secondLines = importedTransaction('imported:remote-box:bbbbbbbbbbbbbbbb', 'ws-remote', [{ time: 160 }, { time: 170 }]);
      await service.putImportedUsageLedger!(ledgerWrite(secondLines));
      expect((await service.prepareReadModel!(listQuery())).complete).toBe(true);
      const rows = (await model.retained()).filter((row) => row.source.startsWith('retained:imported:'));
      expect(rows.map((row) => row.source)).toEqual([second]);
      expect((await model.read(second)).records).toHaveLength(2);
      await expect(service.listImportedUsageSources!()).resolves.toMatchObject([{ sessionCount: 1, recordCount: 2 }]);
    });
  });
});
