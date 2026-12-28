import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncDescriptor } from '#/_base/di/descriptors';
import type { ISessionScopeHandle } from '#/_base/di/scope';
import { TestInstantiationService } from '#/_base/di/test';
import { Emitter, Event, type IWaitUntil } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ColdCompactionService } from '#/app/coldCompaction/coldCompactionService';
import { CpuWorkerPool } from '#/app/cpuWorker/host';
import { runCpuStream } from '#/app/cpuWorker/stream';
import type { FileLineRangeOperation } from '#/app/cpuWorker/tasks';
import { ISessionIndex, ISessionIndexMirror, type SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { sessionStateFingerprint } from '#/app/sessionIndex/sessionIndexSource';
import { SessionManager } from '#/app/sessionManager/sessionManagerService';
import { IUsageFactStore } from '#/app/usageFacts/usageFactStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import {
  acknowledgeResumeOutcome,
  readResumeRecord,
  writeResumeRecord,
  type DispatchResumeRecord,
} from '#/session/dispatch/resume';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import {
  AGENT_META_OVERLAY_COMPACT_LIMIT,
  AGENT_META_OVERLAY_INDEX_KEY,
  mergeAgentMetaOverlay,
  mergeOverlayAgentIds,
} from '#/session/sessionMetadata/agentMetaOverlay';
import { readCachedColdSessionMeta } from '#/session/sessionMetadata/coldSessionMetaRead';
import {
  dispatchResumePayloadRef,
  inlineExternalDispatchResumes,
} from '#/session/sessionMetadata/dispatchResumeStore';
import { ISessionMetadata, type AgentMeta, type SessionMeta } from '#/session/sessionMetadata/sessionMetadata';
import { normalizeSessionMeta, SessionMetadata } from '#/session/sessionMetadata/sessionMetadataService';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { updateColdSessionProfile } from '#/workspace/sessionLifecycle/coldSessionArchive';
import type { SessionClosedEvent, SessionCreatedEvent, SessionWillCreateEvent } from '#/workspace/sessionLifecycle/sessionLifecycle';
import type { SessionLifecycleService } from '#/workspace/sessionLifecycle/sessionLifecycleService';
import type { WorkspaceInstance } from '#/workspace/workspaceInstance/workspaceInstance';
import type { IWorkspaceInstanceManager } from '#/workspace/workspaceInstance/workspaceInstanceManager';
import { stubLog } from '../../_base/log/stubs';
import { stubSessionIndexMirror } from '../../app/sessionIndex/stubs';

const META_SCOPE = 'sessions/ws-perf/s-perf';

function createMetadataHarness() {
  const ix = new TestInstantiationService();
  const storage = new InMemoryStorageService();
  const docs = new JsonAtomicDocumentStore(storage);
  ix.set(IFileSystemStorageService, storage);
  ix.set(IAtomicDocumentStore, docs);
  ix.stub(ILogService, stubLog());
  ix.stub(ISessionIndexMirror, stubSessionIndexMirror());
  ix.stub(ISessionContext, {
    sessionId: 's-perf',
    workspaceId: 'ws-perf',
    cwd: '/tmp/ws-perf',
    ephemeral: false,
    metaScope: META_SCOPE,
    isPrivate: () => false,
  });
  ix.set(ISessionStateService, new SyncDescriptor(SessionStateService));
  ix.set(ISessionMetadata, new SyncDescriptor(SessionMetadata));
  return { ix, storage, docs };
}

function createFreshMetadata(storage: IFileSystemStorageService, docs: JsonAtomicDocumentStore): SessionMetadata {
  const ix = new TestInstantiationService();
  ix.set(IFileSystemStorageService, storage);
  ix.set(IAtomicDocumentStore, docs);
  ix.stub(ILogService, stubLog());
  ix.stub(ISessionIndexMirror, stubSessionIndexMirror());
  ix.stub(ISessionContext, {
    sessionId: 's-perf',
    workspaceId: 'ws-perf',
    cwd: '/tmp/ws-perf',
    ephemeral: false,
    metaScope: META_SCOPE,
    isPrivate: () => false,
  });
  ix.set(ISessionStateService, new SyncDescriptor(SessionStateService));
  ix.set(ISessionMetadata, new SyncDescriptor(SessionMetadata));
  return ix.get(ISessionMetadata) as SessionMetadata;
}

function makeResumeRecord(
  opId: string,
  promptText: string,
  state: DispatchResumeRecord['state'] = 'accepted',
  fingerprint = `fp-${opId}`,
): DispatchResumeRecord {
  return {
    operationId: opId,
    fingerprint,
    request: { kind: 'prompt', prompt: promptText, promptId: `resume-prompt:${opId}` },
    switchInput: { operationId: opId, mode: 'direct' },
    state,
    createdAt: 1_700_000_000_000,
    retentionVersion: 1,
  };
}

function seedManyAgents(agentCount: number): Record<string, AgentMeta> {
  const agents: Record<string, AgentMeta> = {};
  for (let i = 0; i < agentCount; i += 1) {
    agents[`agent-${i + 1}`] = {
      model: 'example/m1',
      status: 'completed',
      completedAt: 1_700_000_000_000 + i,
      labels: { padding: 'x'.repeat(256) },
    };
  }
  return agents;
}

describe('dispatchResume:* externalization, migration, outcome preservation, and O(1) metadata overlay', () => {
  const cleanupDirs: string[] = [];
  const cleanupPools: CpuWorkerPool[] = [];
  const cleanupCompactions: ColdCompactionService[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const service of cleanupCompactions.splice(0)) {
      await service.dispose();
    }
    await Promise.all(cleanupPools.splice(0).map((pool) => pool.close()));
    await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('keeps short requests (<4 KiB) inline, externalizes >=4 KiB requests, rewrites payload on fingerprint change after index failure (F3), decodes v2 honestly (S1), and reclaims on terminal ack', async () => {
    const { ix, storage, docs } = createMetadataHarness();
    const meta = ix.get(ISessionMetadata);
    await meta.ready;
    await meta.registerAgent('child-1', { model: 'example/m1' });

    const shortRecord = makeResumeRecord('op-short', 'short prompt under 4 KiB', 'accepted');
    await writeResumeRecord(meta, 'child-1', shortRecord);
    const shortRef = dispatchResumePayloadRef('child-1', 'op-short');
    expect(await docs.get(META_SCOPE, shortRef)).toBeUndefined();
    const decodedShort = readResumeRecord((await meta.read()).agents?.['child-1'], 'op-short');
    expect(decodedShort?.request).toEqual(shortRecord.request);

    const largePrompt = 'A'.repeat(20_000);
    const firstAttempt = makeResumeRecord('op-1', largePrompt, 'accepted', 'fp-binding-1');
    const expectedRef = dispatchResumePayloadRef('child-1', 'op-1');

    const origSet = docs.set.bind(docs);
    const failOnce = vi.spyOn(docs, 'set');
    let failStateWrite = true;
    failOnce.mockImplementation(async (scope, key, value, options) => {
      if (key === 'state.json' && failStateWrite) {
        failStateWrite = false;
        throw new Error('simulated index commit failure');
      }
      return origSet(scope, key, value, options);
    });

    await expect(writeResumeRecord(meta, 'child-1', firstAttempt)).rejects.toThrow('simulated index commit failure');
    expect(readResumeRecord((await meta.read()).agents?.['child-1'], 'op-1')).toBeUndefined();
    expect(await docs.get(META_SCOPE, expectedRef)).toMatchObject({ fingerprint: 'fp-binding-1' });

    failOnce.mockRestore();
    const retryDifferentBinding = makeResumeRecord('op-1', largePrompt, 'accepted', 'fp-binding-2');
    await writeResumeRecord(meta, 'child-1', retryDifferentBinding);

    const storedState = await docs.get<SessionMeta>(META_SCOPE, 'state.json');
    const rawLabel = storedState?.agents?.['child-1']?.labels?.['dispatchResume:op-1'];
    expect(rawLabel).toBeDefined();
    expect(rawLabel!.length).toBeLessThan(800);
    expect(rawLabel).not.toContain(largePrompt);

    const decodedLarge = readResumeRecord((await meta.read()).agents?.['child-1'], 'op-1');
    expect(decodedLarge?.request).toBeUndefined();
    expect(decodedLarge?.requestKind).toBe('prompt');
    expect(decodedLarge?.promptId).toBe('resume-prompt:op-1');
    expect(decodedLarge?.fingerprint).toBe('fp-binding-2');
    expect(decodedLarge?.payloadRef).toBe(expectedRef);

    const storedDoc = await docs.get<{ fingerprint?: string }>(META_SCOPE, expectedRef);
    expect(storedDoc?.fingerprint).toBe('fp-binding-2');
    const exportedMeta = await inlineExternalDispatchResumes(
      storedState!,
      (docKey) => docs.get(META_SCOPE, docKey),
    );
    const exportedRecord = readResumeRecord(exportedMeta.agents?.['child-1'], 'op-1');
    expect(exportedRecord?.request).toEqual(retryDifferentBinding.request);

    await writeResumeRecord(meta, 'child-1', { ...decodedLarge!, state: 'started', taskId: 'task-1' });
    const afterStart = readResumeRecord((await meta.read()).agents?.['child-1'], 'op-1');
    expect(afterStart?.taskId).toBe('task-1');
    expect(afterStart?.payloadRef).toBe(expectedRef);

    await expect(
      writeResumeRecord(meta, 'child-1', { ...retryDifferentBinding, fingerprint: 'fp-conflict' }),
    ).rejects.toMatchObject({ code: 'request.invalid' });

    await meta.updateAgent('child-1', (current) => acknowledgeResumeOutcome(current, 'task-1', 1_700_000_009_000));
    await vi.waitFor(async () => {
      expect(await docs.get(META_SCOPE, expectedRef)).toBeUndefined();
    });
    const afterAck = readResumeRecord((await meta.read()).agents?.['child-1'], 'op-1');
    expect(afterAck?.payloadReclaimed).toBe(true);
    expect(afterAck?.payloadRef).toBeUndefined();
    expect(await storage.size(META_SCOPE, 'state.json')).toBeLessThan(4096);
  });

  it('preserves full agent outcome sidecars when migrating legacy inline dispatchResume:* on both full persist and overlay updates (F2)', async () => {
    const { storage, docs } = createMetadataHarness();
    await docs.set(META_SCOPE, 'state.json', {
      id: 's-perf',
      version: 2,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      custom: {},
      agents: seedManyAgents(64),
    });

    const fullSummary1 = `FULL-OUTCOME-1-${'Z'.repeat(10_000)}`;
    const fullSummary2 = `FULL-OUTCOME-2-${'Y'.repeat(10_000)}`;
    const writer = createFreshMetadata(storage, docs);
    await writer.ready;
    await writer.updateAgent('agent-1', (current) => ({ ...current, resultSummary: fullSummary1 }));
    await writer.updateAgent('agent-2', (current) => ({ ...current, resultSummary: fullSummary2 }));
    await writer.setTitle('compacted-with-outcomes');

    const storedWithOutcomes = await docs.get<
      SessionMeta & { readonly agents?: Record<string, AgentMeta & { readonly outcomeRef?: string }> }
    >(META_SCOPE, 'state.json');
    expect(storedWithOutcomes?.agents?.['agent-1']?.outcomeRef).toBeDefined();
    expect(storedWithOutcomes?.agents?.['agent-2']?.outcomeRef).toBeDefined();
    expect(storedWithOutcomes?.agents?.['agent-1']?.resultSummary?.length).toBeLessThan(fullSummary1.length);

    const legacyResume1 = makeResumeRecord('op-legacy-1', 'P'.repeat(8_000), 'accepted');
    const legacyResume2 = makeResumeRecord('op-legacy-2', 'Q'.repeat(8_000), 'accepted');
    await docs.set(META_SCOPE, 'state.json', {
      ...storedWithOutcomes!,
      agents: {
        ...storedWithOutcomes!.agents!,
        'agent-1': {
          ...storedWithOutcomes!.agents!['agent-1']!,
          labels: {
            ...storedWithOutcomes!.agents!['agent-1']!.labels,
            'dispatchResume:op-legacy-1': JSON.stringify(legacyResume1),
          },
        },
        'agent-2': {
          ...storedWithOutcomes!.agents!['agent-2']!,
          labels: {
            ...storedWithOutcomes!.agents!['agent-2']!.labels,
            'dispatchResume:op-legacy-2': JSON.stringify(legacyResume2),
          },
        },
      },
    });

    const migrator = createFreshMetadata(storage, docs);
    await migrator.ready;
    await migrator.updateAgent('agent-2', (current) => ({ ...current, taskId: 'overlay-touched' }));
    await migrator.setTitle('full-persist-migrated');

    const verifier = createFreshMetadata(storage, docs);
    await verifier.ready;
    const outcome1 = await verifier.readAgentWithOutcome('agent-1');
    const outcome2 = await verifier.readAgentWithOutcome('agent-2');
    expect(outcome1?.resultSummary).toBe(fullSummary1);
    expect(outcome2?.resultSummary).toBe(fullSummary2);
  });

  it('migrates 1,116 legacy inline >=4 KiB dispatchResume:* records across 716 agents without data loss and reclaims terminal payloads', async () => {
    const { storage, docs } = createMetadataHarness();
    const agents: Record<string, AgentMeta> = {};
    let totalInline = 0;
    for (let agentIndex = 0; agentIndex < 716; agentIndex += 1) {
      const agentId = `agent-${agentIndex + 1}`;
      const countForAgent = agentIndex < 400 ? 2 : 1;
      const labels: Record<string, string> = {};
      for (let j = 0; j < countForAgent; j += 1) {
        const opId = `op-${agentIndex}-${j}`;
        const isTerminal = totalInline % 2 === 0;
        const inlineRecord: DispatchResumeRecord = {
          operationId: opId,
          fingerprint: `fp-${opId}`,
          request: { kind: 'prompt', prompt: `legacy-prompt-${opId}-${'P'.repeat(4200)}`, promptId: `resume-prompt:${opId}` },
          switchInput: { operationId: opId, mode: 'direct' },
          state: isTerminal ? 'started' : 'accepted',
          taskId: isTerminal ? `task-${opId}` : undefined,
          outcome: isTerminal ? { taskId: `task-${opId}`, completedAt: 1_700_000_005_000 } : undefined,
          createdAt: 1_700_000_000_000 + totalInline,
          retentionVersion: 1,
        };
        labels[`dispatchResume:${opId}`] = JSON.stringify(inlineRecord);
        totalInline += 1;
      }
      agents[agentId] = { model: 'example/m1', status: 'completed', labels };
    }
    expect(totalInline).toBe(1116);

    await docs.set(META_SCOPE, 'state.json', {
      id: 's-perf',
      version: 2,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      custom: {},
      agents,
    });
    const beforeSize = (await storage.size(META_SCOPE, 'state.json'))!;
    expect(beforeSize).toBeGreaterThan(4_500_000);

    const meta = createFreshMetadata(storage, docs);
    await meta.ready;
    await meta.setTitle('migrated-session');

    const afterSize = (await storage.size(META_SCOPE, 'state.json'))!;
    expect(afterSize).toBeLessThan(beforeSize / 5);

    const activeSample = readResumeRecord((await meta.read()).agents?.['agent-1'], 'op-0-1');
    expect(activeSample?.payloadRef).toBeDefined();
    const exportedMigrated = await inlineExternalDispatchResumes(
      { agents: { 'agent-1': (await meta.read()).agents!['agent-1']! } },
      (docKey) => docs.get(META_SCOPE, docKey),
    );
    const exportedActive = readResumeRecord(exportedMigrated.agents?.['agent-1'], 'op-0-1');
    expect(exportedActive?.request?.kind).toBe('prompt');
    if (exportedActive?.request?.kind === 'prompt') {
      expect(exportedActive.request.prompt).toContain('legacy-prompt-op-0-1-');
    }

    const terminalSample = readResumeRecord((await meta.read()).agents?.['agent-1'], 'op-0-0');
    expect(terminalSample?.payloadReclaimed).toBe(true);
    expect(terminalSample?.payloadRef).toBeUndefined();
    expect(await docs.get(META_SCOPE, dispatchResumePayloadRef('agent-1', 'op-0-0'))).toBeUndefined();
  });

  it('protects committed overlay rows across index commit failure and delayed compaction cleanup (F1), propagates non-ENOENT index errors, and compacts by distinct dirty IDs', async () => {
    const { storage, docs } = createMetadataHarness();
    await docs.set(META_SCOPE, 'state.json', {
      id: 's-perf',
      version: 2,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      custom: {},
      agents: seedManyAgents(64),
    });

    const meta = createFreshMetadata(storage, docs);
    await meta.ready;
    await meta.updateAgent('agent-64', (current) => ({ ...current, taskId: 'commit' }));

    const origSet = docs.set.bind(docs);
    const failIndexSpy = vi.spyOn(docs, 'set').mockImplementation(async (scope, key, value, options) => {
      if (key === AGENT_META_OVERLAY_INDEX_KEY) {
        throw new Error('simulated overlay index write failure');
      }
      return origSet(scope, key, value, options);
    });
    await expect(
      meta.updateAgent('agent-64', (current) => ({ ...current, taskId: 'aborted' })),
    ).rejects.toThrow('simulated overlay index write failure');
    failIndexSpy.mockRestore();

    expect((await meta.read()).agents?.['agent-64']?.taskId).toBe('commit');
    const reloadedAfterFail = createFreshMetadata(storage, docs);
    await reloadedAfterFail.ready;
    expect((await reloadedAfterFail.read()).agents?.['agent-64']?.taskId).toBe('commit');
    const coldAfterFail = await readCachedColdSessionMeta(storage, docs, META_SCOPE);
    expect(coldAfterFail?.agents?.['agent-64']?.taskId).toBe('commit');

    const origDelete = docs.delete.bind(docs);
    const heldDeletes: Array<() => void> = [];
    const deletePromises: Array<Promise<void>> = [];
    const delayDeleteSpy = vi.spyOn(docs, 'delete').mockImplementation(async (scope, key) => {
      if (key.startsWith('agent-meta/rows/')) {
        const waiter = new Promise<void>((resolve) => {
          heldDeletes.push(resolve);
        });
        deletePromises.push(waiter);
        await waiter;
      }
      return origDelete(scope, key);
    });

    await meta.setTitle('compacted-generation');
    await meta.updateAgent('agent-64', (current) => ({ ...current, taskId: 'after' }));
    expect(heldDeletes.length).toBeGreaterThan(0);
    for (const release of heldDeletes) release();
    await Promise.all(deletePromises);
    await new Promise((resolve) => setTimeout(resolve, 25));
    delayDeleteSpy.mockRestore();

    expect((await meta.read()).agents?.['agent-64']?.taskId).toBe('after');
    const reloadedAfterRace = createFreshMetadata(storage, docs);
    await reloadedAfterRace.ready;
    expect((await reloadedAfterRace.read()).agents?.['agent-64']?.taskId).toBe('after');
    const coldAfterRace = await readCachedColdSessionMeta(storage, docs, META_SCOPE);
    expect(coldAfterRace?.agents?.['agent-64']?.taskId).toBe('after');

    const stateWrites: string[] = [];
    const origWrite = storage.write.bind(storage);
    const writeSpy = vi.spyOn(storage, 'write').mockImplementation(async (scope, key, data, options) => {
      if (key === 'state.json') stateWrites.push(key);
      return origWrite(scope, key, data, options);
    });
    const hotBatchCount = AGENT_META_OVERLAY_COMPACT_LIMIT + 5;
    for (let i = 0; i < hotBatchCount; i += 1) {
      const pending = meta.updateAgent('agent-64', (current) => ({ ...current, taskId: `hot-${i}` }));
      await meta.drain();
      await pending;
    }
    expect(stateWrites).toHaveLength(0);
    writeSpy.mockRestore();

    const rawBase = await docs.get<SessionMeta>(META_SCOPE, 'state.json');
    const origGet = docs.get.bind(docs);
    const ioError = Object.assign(new Error('EIO reading overlay index'), { code: 'EIO' });
    const getSpy = vi.spyOn(docs, 'get').mockImplementation(async (scope, key, options) => {
      if (key === AGENT_META_OVERLAY_INDEX_KEY) throw ioError;
      return origGet(scope, key, options);
    });
    await expect(mergeOverlayAgentIds(docs, META_SCOPE, rawBase!)).rejects.toThrow('EIO reading overlay index');
    await expect(mergeAgentMetaOverlay(docs, META_SCOPE, rawBase!)).rejects.toThrow('EIO reading overlay index');
    getSpy.mockRestore();
  }, 20_000);

  it('merges and compacts overlay when toggling cold session privacy and preserves agentOverlayCompactedRevision in normalizeSessionMeta (F4-core)', async () => {
    const { storage, docs } = createMetadataHarness();
    await docs.set(META_SCOPE, 'state.json', {
      id: 's-perf',
      version: 2,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      custom: {},
      agents: seedManyAgents(64),
    });

    const live = createFreshMetadata(storage, docs);
    await live.ready;
    await live.updateAgent('agent-1', (current) => ({
      ...current,
      usage: { inputOther: 500, inputCacheRead: 0, inputCacheCreation: 0, output: 100 },
    }));
    expect(await docs.get(META_SCOPE, AGENT_META_OVERLAY_INDEX_KEY)).toBeDefined();

    const summary: SessionSummary = {
      id: 's-perf',
      workspaceId: 'ws-perf',
      cwd: '/tmp/ws-perf',
      createdAt: 1,
      updatedAt: 2,
      archived: false,
      private: false,
    };
    const ix = new TestInstantiationService();
    ix.set(IFileSystemStorageService, storage);
    ix.set(IAtomicDocumentStore, docs);
    ix.stub(IBootstrapService, {
      homeDir: '/tmp/home',
      scope: (domain: string) => domain,
    });
    ix.stub(ISessionIndexMirror, stubSessionIndexMirror());
    ix.stub(ISessionIndex, {
      get: async (id: string) => (id === 's-perf' ? summary : undefined),
    });
    ix.stub(IUsageFactStore, {
      setSessionPrivacy: vi.fn(async () => {}),
    });

    const outcome = await ix.invokeFunction((accessor) =>
      updateColdSessionProfile(accessor, 's-perf', { private: true }),
    );
    expect(outcome.kind).toBe('updated');
    expect(await docs.get(META_SCOPE, AGENT_META_OVERLAY_INDEX_KEY)).toBeUndefined();

    const storedAfterPrivate = await docs.get<SessionMeta & { agentOverlayCompactedRevision?: number }>(META_SCOPE, 'state.json');
    expect(storedAfterPrivate?.private).toBe(true);
    expect(storedAfterPrivate?.agents?.['agent-1']?.usage).toBeUndefined();
    expect(storedAfterPrivate?.agentOverlayCompactedRevision).toBeGreaterThan(0);

    const normalized = normalizeSessionMeta(storedAfterPrivate!, 's-perf') as SessionMeta & { agentOverlayCompactedRevision?: number };
    expect(normalized.agentOverlayCompactedRevision).toBe(storedAfterPrivate?.agentOverlayCompactedRevision);

    const reloaded = createFreshMetadata(storage, docs);
    await reloaded.ready;
    expect((await reloaded.read()).agents?.['agent-1']?.usage).toBeUndefined();
  });

  it('keeps tryAcquireLive fast-path active when ColdCompactionService is installed on default App and blocks only the session under active maintenance (S4)', async () => {
    const fakeHandle1 = { id: 's-live-1' } as ISessionScopeHandle;
    const fakeHandle2 = { id: 's-live-2' } as ISessionScopeHandle;
    let resolveClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { resolveClose = resolve; });
    const willCreate = new Emitter<SessionWillCreateEvent>();
    const didCreate = new Emitter<SessionCreatedEvent & IWaitUntil>();
    const didClose = new Emitter<SessionClosedEvent>();
    const liveHandles = new Map<string, ISessionScopeHandle>();
    const controller = {
      onWillCreateSession: willCreate.event,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
      onDidReadyPendingEphemeralSave: Event.None,
      create: async (opts: { sessionId?: string }) => {
        const id = opts.sessionId ?? 's-live-1';
        const handle = id === 's-live-2' ? fakeHandle2 : fakeHandle1;
        liveHandles.set(id, handle);
        didCreate.fire({ sessionId: id, handle, source: 'startup', signal: new AbortController().signal, waitUntil: () => {} });
        return handle;
      },
      get: (id: string) => liveHandles.get(id),
      list: () => [...liveHandles.values()],
      close: vi.fn(async (id: string) => {
        await closeGate;
        liveHandles.delete(id);
        didClose.fire({ sessionId: id });
      }),
      delete: vi.fn(),
      archive: vi.fn(),
      dispose: vi.fn(),
    } as Partial<SessionLifecycleService> as SessionLifecycleService;
    const wsInstance = {
      id: 'ws-1',
      program: {
        sessionControllerGeneration: 'g1',
        createSessionController: () => controller,
      },
    } as Partial<WorkspaceInstance> as WorkspaceInstance;
    const workspaces = {
      get: (id: string) => (id === 'ws-1' ? wsInstance : undefined),
      acquire: vi.fn(async () => ({ instance: wsInstance, dispose: vi.fn() })),
    } as Partial<IWorkspaceInstanceManager> as IWorkspaceInstanceManager;
    const index = {
      get: vi.fn(),
      listRecent: vi.fn(async () => ({ items: [] })),
      count: vi.fn(),
    } as Partial<ISessionIndex> as ISessionIndex;

    const manager = new SessionManager(workspaces, index);
    const storage = new InMemoryStorageService();
    const coldCompaction = new ColdCompactionService(
      { homeDir: '/tmp/home', scope: (domain: string) => domain } as Partial<IBootstrapService> as IBootstrapService,
      storage,
      index,
      manager,
      {
        get: () => ({
          enabled: false,
          minIdleAgeMs: 1_800_000,
          maxSessionsPerSweep: 4,
          reclaimSparse: true,
          slimCheckpoints: false,
          slimCheckpointMinAgeDays: 7,
          maxSlimCheckpointsPerSweep: 16,
          quarantineRetiredRoots: false,
        }),
        onDidSectionChange: Event.None,
      } as never,
    );
    cleanupCompactions.push(coldCompaction);

    await manager.create({ sessionId: 's-live-1', workDir: '/tmp/ws-1' });
    await manager.create({ sessionId: 's-live-2', workDir: '/tmp/ws-1' });

    const lease1 = manager.tryAcquireLive('s-live-1', 'snapshot');
    expect(lease1?.handle).toBe(fakeHandle1);
    await lease1?.dispose();

    let activeMaintSession: string | undefined = 's-live-1';
    const unregister = manager.registerMaintenanceBarrier(
      async () => {},
      (sessionId) => sessionId === activeMaintSession,
    );
    expect(manager.tryAcquireLive('s-live-1', 'snapshot')).toBeUndefined();
    const lease2 = manager.tryAcquireLive('s-live-2', 'snapshot');
    expect(lease2?.handle).toBe(fakeHandle2);
    await lease2?.dispose();

    activeMaintSession = undefined;
    const leaseAfterMaint = manager.tryAcquireLive('s-live-1', 'snapshot');
    expect(leaseAfterMaint?.handle).toBe(fakeHandle1);
    await leaseAfterMaint?.dispose();
    await unregister.dispose();

    const closing = manager.close('s-live-1');
    expect(manager.tryAcquireLive('s-live-1', 'snapshot')).toBeUndefined();
    resolveClose();
    await closing;
    await manager.dispose();
  });

  it('measures real worker-thread CPU via cpuWorker/bootstrap.mjs (excluding main-thread busy spin) and buckets unknown types into unknown (F6)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cpu-obs-real-'));
    cleanupDirs.push(dir);
    const fixturePath = join(dir, 'sample.txt');
    const lines = Array.from({ length: 200 }, (_, i) => `line-${i}: ${'payload'.repeat(16)}\n`);
    await writeFile(fixturePath, lines.join(''), 'utf8');

    const workers = new CpuWorkerPool(new URL('../../../src/app/cpuWorker/bootstrap.mjs', import.meta.url), {
      maxWorkers: 1,
    });
    cleanupPools.push(workers);

    const events: Array<Record<string, unknown>> = [];
    const listener = (message: unknown): void => {
      if (message !== null && typeof message === 'object') {
        events.push(message as Record<string, unknown>);
      }
    };
    subscribe('kiki.cpu-worker.operation', listener);
    try {
      const readLines = await workers.request<string[]>({
        type: 'file.lineRange',
        path: fixturePath,
        options: { startLine: 1, maxLines: 5, fileSize: Buffer.byteLength(lines.join(''), 'utf8') },
      } satisfies FileLineRangeOperation);
      expect(readLines).toHaveLength(5);

      const hasThreadCpuUsage = typeof (process as NodeJS.Process & { threadCpuUsage?: unknown }).threadCpuUsage === 'function';
      const streamed = await runCpuStream<ArrayBuffer>(
        workers.request.bind(workers),
        { type: 'wire.context', scope: 'test', key: 'wire' },
        async function* () {
          yield Buffer.from(
            `${JSON.stringify({ type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] } })}\n`,
          );
          const spinUntil = performance.now() + 140;
          while (performance.now() < spinUntil) {
            Math.sqrt(spinUntil);
          }
          yield Buffer.from(
            `${JSON.stringify({ type: 'context.append_message', message: { role: 'assistant', content: [{ type: 'text', text: 'world' }], toolCalls: [] } })}\n`,
          );
        },
      );
      expect(streamed.byteLength).toBeGreaterThan(0);

      for (const syntheticType of ['custom.dynamic.1', 'custom.dynamic.2', 'custom.dynamic.3']) {
        await expect(workers.request({ type: syntheticType })).rejects.toThrow();
      }

      const stats = workers.operationStats();
      const lineStats = stats.find((entry) => entry.type === 'file.lineRange');
      expect(lineStats).toBeDefined();
      expect(lineStats?.okCount).toBe(1);
      expect(lineStats?.totalBytes).toBeGreaterThan(0);

      const wireStats = stats.find((entry) => entry.type === 'wire.context');
      expect(wireStats).toBeDefined();
      expect(wireStats?.okCount).toBe(1);
      if (hasThreadCpuUsage) {
        expect(wireStats!.totalCpuUs).toBeLessThan(100_000);
      }

      const unknownStats = stats.find((entry) => entry.type === 'unknown');
      expect(unknownStats?.errorCount).toBe(3);
      expect(stats.some((entry) => entry.type.startsWith('custom.'))).toBe(false);

      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain(fixturePath);
      expect(serialized).not.toContain('payload');
    } finally {
      unsubscribe('kiki.cpu-worker.operation', listener);
    }
  }, 20_000);

  it('never reuses a failed overlay revision across a 17-agent batch cleanup delay and retry (F1-a)', async () => {
    const { storage, docs } = createMetadataHarness();
    await docs.set(META_SCOPE, 'state.json', {
      id: 's-perf',
      version: 2,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      custom: {},
      agents: seedManyAgents(64),
    });

    const meta = createFreshMetadata(storage, docs);
    await meta.ready;

    let failIndexOnce = true;
    const originalSet = docs.set.bind(docs);
    vi.spyOn(docs, 'set').mockImplementation(async (scope, key, value, options) => {
      if (key === AGENT_META_OVERLAY_INDEX_KEY && failIndexOnce) {
        failIndexOnce = false;
        throw new Error('injected index publish failure on 17-agent batch');
      }
      return originalSet(scope, key, value, options);
    });

    let releaseFirstDelete!: () => void;
    const firstDeleteGate = new Promise<void>((resolve) => {
      releaseFirstDelete = resolve;
    });
    let deleteCount = 0;
    let firstDeleteReached!: () => void;
    const firstDeleteStarted = new Promise<void>((resolve) => {
      firstDeleteReached = resolve;
    });
    const originalDelete = storage.delete.bind(storage);
    vi.spyOn(storage, 'delete').mockImplementation(async (scope, key) => {
      const seq = ++deleteCount;
      if (seq === 1) {
        firstDeleteReached();
        await firstDeleteGate;
      }
      return originalDelete(scope, key);
    });

    const batchUpdates = Array.from({ length: 17 }, (_, i) =>
      meta.updateAgent(`agent-${i + 1}`, (current) => ({ ...current, taskId: `failed-batch-${i + 1}` })),
    );
    const settledPromise = Promise.allSettled(batchUpdates);
    await firstDeleteStarted;

    let batchFinishedBeforeCleanup = false;
    void settledPromise.then(() => {
      batchFinishedBeforeCleanup = true;
    });
    await Promise.resolve();
    expect(batchFinishedBeforeCleanup).toBe(false);

    const retryPromise = meta.updateAgent('agent-17', (current) => ({ ...current, taskId: 'retry-ok' }));
    releaseFirstDelete();
    const settled = await settledPromise;
    expect(settled.every((item) => item.status === 'rejected')).toBe(true);
    expect(deleteCount).toBe(17);

    await retryPromise;
    expect((await meta.read()).agents?.['agent-17']?.taskId).toBe('retry-ok');

    const reloaded = createFreshMetadata(storage, docs);
    await reloaded.ready;
    expect((await reloaded.read()).agents?.['agent-17']?.taskId).toBe('retry-ok');
    const cold = await readCachedColdSessionMeta(storage, docs, META_SCOPE);
    expect(cold?.agents?.['agent-17']?.taskId).toBe('retry-ok');
  });

  it('retries cold overlay reads cleanly across concurrent generation updates while still rejecting genuine missing rows (F1-b)', async () => {
    const { storage, docs } = createMetadataHarness();
    await docs.set(META_SCOPE, 'state.json', {
      id: 's-perf',
      version: 2,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      custom: {},
      agents: seedManyAgents(64),
    });

    const writer = createFreshMetadata(storage, docs);
    await writer.ready;
    await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        writer.updateAgent(`agent-${i + 1}`, (current) => ({ ...current, taskId: `rev1-${i + 1}` })),
      ),
    );
    await writer.drain();

    const indexRev1 = await docs.get<{ entries: Record<string, { docKey: string }> }>(
      META_SCOPE,
      AGENT_META_OVERLAY_INDEX_KEY,
    );
    const agent24Rev1Key = indexRev1?.entries['agent-24']?.docKey;
    expect(agent24Rev1Key).toBeDefined();

    let pauseFirstRow = true;
    let firstRowPaused!: () => void;
    const pausedPromise = new Promise<void>((resolve) => {
      firstRowPaused = resolve;
    });
    let releaseFirstRow!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      releaseFirstRow = resolve;
    });
    const originalGet = docs.get.bind(docs);
    const getSpy = vi.spyOn(docs, 'get').mockImplementation(async (scope, key) => {
      if (pauseFirstRow && key.startsWith('agent-meta/rows/')) {
        pauseFirstRow = false;
        firstRowPaused();
        await releasePromise;
      }
      return originalGet(scope, key);
    });

    const coldReadPromise = readCachedColdSessionMeta(storage, docs, META_SCOPE);
    await pausedPromise;

    await writer.updateAgent('agent-24', (current) => ({ ...current, taskId: 'rev2-updated' }));
    await writer.drain();
    await vi.waitFor(async () => {
      expect(await originalGet(META_SCOPE, agent24Rev1Key!)).toBeUndefined();
    });

    releaseFirstRow();
    const coldMeta = await coldReadPromise;
    expect(coldMeta?.agents?.['agent-24']?.taskId).toBe('rev2-updated');
    expect(coldMeta?.agents?.['agent-1']?.taskId).toBe('rev1-1');

    getSpy.mockRestore();
    const indexRev2 = await docs.get<{ entries: Record<string, { docKey: string }> }>(
      META_SCOPE,
      AGENT_META_OVERLAY_INDEX_KEY,
    );
    await storage.delete(META_SCOPE, indexRev2!.entries['agent-24']!.docKey);
    await expect(readCachedColdSessionMeta(storage, docs, META_SCOPE)).rejects.toMatchObject({
      code: 'storage.decode_failed',
    });
  });

  it('reads compact 32-agent overlays below 1024 B consistently across cold cache, SessionMetadata, and sessionIndex fingerprint (F4-a)', async () => {
    const { storage, docs } = createMetadataHarness();
    const meta = createFreshMetadata(storage, docs);
    await meta.ready;

    await Promise.all(
      Array.from({ length: 32 }, (_, i) =>
        meta.registerAgent(`agent-${i + 1}`, { model: 'm' }),
      ),
    );
    await meta.drain();

    const baseSize = await storage.size(META_SCOPE, 'state.json');
    expect(baseSize).toBeDefined();
    expect(baseSize!).toBeLessThan(1024);

    await meta.updateAgent('agent-32', (current) => ({ ...current, taskId: 'compact-overlay-latest' }));
    await meta.registerAgent('agent-33', { model: 'm', displayName: 'Compact New' });
    await meta.drain();

    const indexExists = await docs.get(META_SCOPE, AGENT_META_OVERLAY_INDEX_KEY);
    expect(indexExists).toBeDefined();

    const cold = await readCachedColdSessionMeta(storage, docs, META_SCOPE);
    expect(cold?.agents?.['agent-32']?.taskId).toBe('compact-overlay-latest');
    expect(cold?.agents?.['agent-33']?.displayName).toBe('Compact New');

    const reloaded = createFreshMetadata(storage, docs);
    await reloaded.ready;
    expect((await reloaded.read()).agents?.['agent-32']?.taskId).toBe('compact-overlay-latest');
    expect((await reloaded.read()).agents?.['agent-33']?.displayName).toBe('Compact New');

    const fp = await sessionStateFingerprint(storage, 'sessions', 'ws-perf', 's-perf');
    expect(fp.directSize).toBeLessThan(1024);
    expect(fp.overlaySize).toBeGreaterThan(0);
  });

  it('rejects export when an active external dispatch-resume payload file is missing while allowing reclaimed terminal records (F4-b)', async () => {
    const { storage, docs } = createMetadataHarness();
    const meta = createFreshMetadata(storage, docs);
    await meta.ready;
    await meta.registerAgent('child-export', { type: 'sub' });

    const activeRecord = makeResumeRecord('op-active-missing', 'X'.repeat(5_000), 'accepted');
    const terminalRecord: DispatchResumeRecord = {
      ...makeResumeRecord('op-terminal-done', 'Y'.repeat(5_000), 'started'),
      taskId: 't-done',
    };
    await writeResumeRecord(meta, 'child-export', activeRecord);
    await writeResumeRecord(meta, 'child-export', terminalRecord);
    await meta.updateAgent('child-export', (current) => acknowledgeResumeOutcome(current, 't-done', 1_700_000_005_000));
    await meta.drain();

    const stateDoc = await docs.get<SessionMeta>(META_SCOPE, 'state.json');
    expect(stateDoc).toBeDefined();

    const exportedValid = await inlineExternalDispatchResumes(stateDoc!, (docKey) => docs.get(META_SCOPE, docKey));
    const validActive = readResumeRecord(exportedValid.agents?.['child-export'], 'op-active-missing');
    expect(validActive?.request).toEqual(activeRecord.request);
    const validTerminal = readResumeRecord(exportedValid.agents?.['child-export'], 'op-terminal-done');
    expect(validTerminal?.payloadReclaimed).toBe(true);

    const activeRef = dispatchResumePayloadRef('child-export', 'op-active-missing');
    await storage.delete(META_SCOPE, activeRef);
    await expect(
      inlineExternalDispatchResumes(stateDoc!, (docKey) => docs.get(META_SCOPE, docKey)),
    ).rejects.toMatchObject({ code: 'storage.decode_failed' });
  });

  it('drains failed-batch overlay cleanup before dispose/close handoff so a reopened instance retry is never clobbered (F1-a close->resume)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-f1a-handoff-'));
    cleanupDirs.push(dir);
    const storage = new FileStorageService(dir);
    const docs = new JsonAtomicDocumentStore(storage);
    const coldStorage = new FileStorageService(dir);
    const coldDocs = new JsonAtomicDocumentStore(coldStorage);
    try {
      await docs.set(META_SCOPE, 'state.json', {
        id: 's-perf',
        version: 2,
        createdAt: 1,
        updatedAt: 1,
        archived: false,
        custom: {},
        agents: seedManyAgents(64),
      });

      const firstInstance = createFreshMetadata(storage, docs);
      await firstInstance.ready;

      let failIndexOnce = true;
      const originalSet = docs.set.bind(docs);
      const setSpy = vi.spyOn(docs, 'set').mockImplementation(async (scope, key, value, options) => {
        if (key === AGENT_META_OVERLAY_INDEX_KEY && failIndexOnce) {
          failIndexOnce = false;
          throw new Error('injected index publish failure before close->resume');
        }
        return originalSet(scope, key, value, options);
      });

      let releaseFirstDelete!: () => void;
      const firstDeleteGate = new Promise<void>((resolve) => {
        releaseFirstDelete = resolve;
      });
      let firstDeleteReached!: () => void;
      const firstDeleteStarted = new Promise<void>((resolve) => {
        firstDeleteReached = resolve;
      });
      let completedDeletes = 0;
      const originalDelete = storage.delete.bind(storage);
      const deleteSpy = vi.spyOn(storage, 'delete').mockImplementation(async (scope, key) => {
        if (completedDeletes === 0 && key.startsWith('agent-meta/rows/')) {
          firstDeleteReached();
          await firstDeleteGate;
        }
        await originalDelete(scope, key);
        if (key.startsWith('agent-meta/rows/')) completedDeletes += 1;
      });

      const batchPromise = Promise.allSettled(
        Array.from({ length: 17 }, (_, i) =>
          firstInstance.updateAgent(`agent-${i + 1}`, (current) => ({ ...current, taskId: `failed-17-${i + 1}` })),
        ),
      );
      await firstDeleteStarted;

      let disposeFinished = false;
      const disposePromise = firstInstance.dispose().catch(() => {}).finally(() => {
        disposeFinished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(disposeFinished).toBe(false);

      releaseFirstDelete();
      const settled = await batchPromise;
      expect(settled.every((item) => item.status === 'rejected')).toBe(true);
      await disposePromise;
      expect(completedDeletes).toBe(17);

      setSpy.mockRestore();
      deleteSpy.mockRestore();

      const reopened = createFreshMetadata(storage, docs);
      await reopened.ready;
      await reopened.updateAgent('agent-17', (current) => ({ ...current, taskId: 'retry-ok' }));
      await reopened.drain();

      const indexDoc = await coldDocs.get<{ entries: Record<string, { docKey: string }> }>(
        META_SCOPE,
        AGENT_META_OVERLAY_INDEX_KEY,
      );
      const committedRowKey = indexDoc?.entries['agent-17']?.docKey;
      expect(committedRowKey).toBeDefined();
      expect((await coldStorage.size(META_SCOPE, committedRowKey!)) ?? 0).toBeGreaterThan(0);

      expect((await reopened.read()).agents?.['agent-17']?.taskId).toBe('retry-ok');
      const reloaded = createFreshMetadata(coldStorage, coldDocs);
      await reloaded.ready;
      expect((await reloaded.read()).agents?.['agent-17']?.taskId).toBe('retry-ok');
      const cold = await readCachedColdSessionMeta(coldStorage, coldDocs, META_SCOPE);
      expect(cold?.agents?.['agent-17']?.taskId).toBe('retry-ok');

      await reopened.dispose();
      await reloaded.dispose();
    } finally {
      await storage.close();
      await coldStorage.close();
    }
  });

  it('re-reads compacted state.json alongside newer overlay index during concurrent cold read so no compacted rows are dropped (F1-b compaction+overlay)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-f1b-compact-'));
    cleanupDirs.push(dir);
    const storage = new FileStorageService(dir);
    const docs = new JsonAtomicDocumentStore(storage);
    const readerStorage = new FileStorageService(dir);
    const readerDocs = new JsonAtomicDocumentStore(readerStorage);
    try {
      await docs.set(META_SCOPE, 'state.json', {
        id: 's-perf',
        version: 2,
        createdAt: 1,
        updatedAt: 1,
        archived: false,
        custom: {},
        agents: seedManyAgents(64),
      });

      const writer = createFreshMetadata(storage, docs);
      await writer.ready;
      await Promise.all(
        Array.from({ length: 24 }, (_, i) =>
          writer.updateAgent(`agent-${i + 1}`, (current) => ({ ...current, taskId: `r1-${i + 1}` })),
        ),
      );
      await writer.drain();

      const indexRev1 = await docs.get<{ entries: Record<string, { docKey: string }> }>(
        META_SCOPE,
        AGENT_META_OVERLAY_INDEX_KEY,
      );
      const agent24Rev1Key = indexRev1?.entries['agent-24']?.docKey;
      expect(agent24Rev1Key).toBeDefined();

      let pauseFirstRow = true;
      let firstRowPaused!: () => void;
      const pausedPromise = new Promise<void>((resolve) => {
        firstRowPaused = resolve;
      });
      let releaseFirstRow!: () => void;
      const releasePromise = new Promise<void>((resolve) => {
        releaseFirstRow = resolve;
      });
      const originalReaderGet = readerDocs.get.bind(readerDocs);
      const getSpy = vi.spyOn(readerDocs, 'get').mockImplementation(async (scope, key) => {
        if (pauseFirstRow && key.startsWith('agent-meta/rows/')) {
          pauseFirstRow = false;
          firstRowPaused();
          await releasePromise;
        }
        return originalReaderGet(scope, key);
      });

      const firstColdReadPromise = readCachedColdSessionMeta(readerStorage, readerDocs, META_SCOPE);
      await pausedPromise;

      await writer.setTitle('compacted title');
      await writer.updateAgent('agent-24', (current) => ({ ...current, taskId: 'r2-latest' }));
      await writer.drain();

      expect(await docs.get(META_SCOPE, agent24Rev1Key!)).toBeUndefined();
      const compactedBase = await docs.get<SessionMeta & { agentOverlayCompactedRevision?: number }>(META_SCOPE, 'state.json');
      expect(compactedBase?.agentOverlayCompactedRevision).toBe(1);
      expect(compactedBase?.agents?.['agent-1']?.taskId).toBe('r1-1');
      const indexRev2 = await docs.get<{ revision: number; entries: Record<string, unknown> }>(
        META_SCOPE,
        AGENT_META_OVERLAY_INDEX_KEY,
      );
      expect(indexRev2?.revision).toBe(2);
      expect(Object.keys(indexRev2?.entries ?? {})).toEqual(['agent-24']);

      releaseFirstRow();
      const firstColdRead = await firstColdReadPromise;
      getSpy.mockRestore();

      const secondColdRead = await readCachedColdSessionMeta(readerStorage, readerDocs, META_SCOPE);
      expect(firstColdRead?.title).toBe('compacted title');
      expect(firstColdRead?.agents?.['agent-24']?.taskId).toBe('r2-latest');
      for (let i = 1; i <= 23; i += 1) {
        expect(firstColdRead?.agents?.[`agent-${i}`]?.taskId).toBe(`r1-${i}`);
      }
      expect(firstColdRead).toEqual(secondColdRead);

      await writer.dispose();
    } finally {
      await storage.close();
      await readerStorage.close();
    }
  });
});
