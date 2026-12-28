import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { CpuWorkerPool } from '#/app/cpuWorker/host';
import { ISessionIndexMirror } from '#/app/sessionIndex/sessionIndex';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import {
  acknowledgeResumeOutcome,
  readHydratedResumeRecord,
  readResumeRecord,
  writeResumeRecord,
  type DispatchResumeRecord,
} from '#/session/dispatch/resume';
import { AGENT_META_OVERLAY_INDEX_KEY, mergeOverlayAgentIds } from '#/session/sessionMetadata/agentMetaOverlay';
import { readCachedColdSessionMeta } from '#/session/sessionMetadata/coldSessionMetaRead';
import { dispatchResumePayloadRef } from '#/session/sessionMetadata/dispatchResumeStore';
import { ISessionMetadata, type AgentMeta, type SessionMeta } from '#/session/sessionMetadata/sessionMetadata';
import { SessionMetadata } from '#/session/sessionMetadata/sessionMetadataService';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { SessionManager } from '#/app/sessionManager/sessionManagerService';
import { IWorkspaceInstanceManager } from '#/workspace/workspaceInstance/workspaceInstanceManager';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { Emitter, Event, type IWaitUntil } from '#/_base/event';
import { stubLog } from '../../_base/log/stubs';
import { stubSessionIndexMirror } from '../../app/sessionIndex/stubs';
import type { ISessionScopeHandle } from '#/_base/di/scope';
import type { SessionClosedEvent, SessionCreatedEvent, SessionWillCreateEvent } from '#/workspace/sessionLifecycle/sessionLifecycle';
import type { SessionLifecycleService } from '#/workspace/sessionLifecycle/sessionLifecycleService';
import type { WorkspaceInstance } from '#/workspace/workspaceInstance/workspaceInstance';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

function createFreshMetadata(storage: InMemoryStorageService, docs: JsonAtomicDocumentStore): SessionMetadata {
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

function makeResumeRecord(opId: string, promptText: string, state: DispatchResumeRecord['state'] = 'accepted'): DispatchResumeRecord {
  return {
    operationId: opId,
    fingerprint: `fp-${opId}`,
    request: { kind: 'prompt', prompt: promptText, promptId: `resume-prompt:${opId}` },
    switchInput: { operationId: opId, mode: 'direct' },
    state,
    createdAt: 1_700_000_000_000,
    retentionVersion: 1,
  };
}

describe('dispatchResume:* externalization, migration, reclamation, and O(1) metadata overlay', () => {
  const cleanupDirs: string[] = [];
  const cleanupPools: CpuWorkerPool[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(cleanupPools.splice(0).map((pool) => pool.close()));
    await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('writes payload before index, rolls back cleanly on index failure, hydrates on demand, degrades when payload missing, and reclaims on terminal ack', async () => {
    const { ix, storage, docs } = createMetadataHarness();
    const meta = ix.get(ISessionMetadata);
    await meta.ready;
    await meta.registerAgent('child-1', { model: 'example/m1' });

    const largePrompt = 'A'.repeat(20_000);
    const record = makeResumeRecord('op-1', largePrompt, 'accepted');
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

    await expect(writeResumeRecord(meta, 'child-1', record)).rejects.toThrow('simulated index commit failure');
    expect(readResumeRecord((await meta.read()).agents?.['child-1'], 'op-1')).toBeUndefined();
    expect(await docs.get(META_SCOPE, expectedRef)).toBeDefined();

    failOnce.mockRestore();
    await writeResumeRecord(meta, 'child-1', record);

    const storedState = await docs.get<SessionMeta>(META_SCOPE, 'state.json');
    const rawLabel = storedState?.agents?.['child-1']?.labels?.['dispatchResume:op-1'];
    expect(rawLabel).toBeDefined();
    expect(rawLabel!.length).toBeLessThan(800);
    expect(rawLabel).not.toContain(largePrompt);

    const hydrated = await readHydratedResumeRecord(meta, 'child-1', 'op-1');
    expect(hydrated).toMatchObject({ hydrated: true, payloadMissing: false });
    expect(hydrated?.record.request).toEqual(record.request);

    await writeResumeRecord(meta, 'child-1', { ...readResumeRecord((await meta.read()).agents?.['child-1'], 'op-1')!, state: 'started', taskId: 'task-1' });
    const reHydrated = await readHydratedResumeRecord(meta, 'child-1', 'op-1');
    expect(reHydrated?.hydrated).toBe(true);
    expect(reHydrated?.record.request).toEqual(record.request);
    expect(reHydrated?.record.taskId).toBe('task-1');

    await expect(
      writeResumeRecord(meta, 'child-1', { ...record, fingerprint: 'fp-conflict' }),
    ).rejects.toMatchObject({ code: 'request.invalid' });

    await docs.delete(META_SCOPE, expectedRef);
    const degraded = await readHydratedResumeRecord(meta, 'child-1', 'op-1');
    expect(degraded).toMatchObject({ hydrated: false, payloadMissing: true });
    expect(degraded?.record.operationId).toBe('op-1');

    await docs.set(META_SCOPE, expectedRef, {
      version: 1,
      agentId: 'child-1',
      operationId: 'op-1',
      fingerprint: record.fingerprint,
      request: record.request,
    });
    await meta.updateAgent('child-1', (current) => acknowledgeResumeOutcome(current, 'task-1', 1_700_000_009_000));
    await vi.waitFor(async () => {
      expect(await docs.get(META_SCOPE, expectedRef)).toBeUndefined();
    });
    const afterAck = readResumeRecord((await meta.read()).agents?.['child-1'], 'op-1');
    expect(afterAck?.payloadReclaimed).toBe(true);
    expect(afterAck?.payloadRef).toBeUndefined();
    expect(await storage.size(META_SCOPE, 'state.json')).toBeLessThan(4096);
  });

  it('migrates 1,116 legacy inline dispatchResume:* records across 716 agents (<=32/agent) without data loss and reclaims terminal payloads', async () => {
    const { storage, docs } = createMetadataHarness();
    const agents: Record<string, AgentMeta> = {};
    let totalInline = 0;
    let activeRecords = 0;
    let terminalRecords = 0;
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
          request: { kind: 'prompt', prompt: `legacy-prompt-${opId}-${'P'.repeat(4000)}`, promptId: `resume-prompt:${opId}` },
          switchInput: { operationId: opId, mode: 'direct' },
          state: isTerminal ? 'started' : 'accepted',
          taskId: isTerminal ? `task-${opId}` : undefined,
          outcome: isTerminal ? { taskId: `task-${opId}`, completedAt: 1_700_000_005_000 } : undefined,
          createdAt: 1_700_000_000_000 + totalInline,
          retentionVersion: 1,
        };
        labels[`dispatchResume:${opId}`] = JSON.stringify(inlineRecord);
        totalInline += 1;
        if (isTerminal) terminalRecords += 1;
        else activeRecords += 1;
      }
      agents[agentId] = { model: 'example/m1', status: 'completed', labels };
    }
    expect(totalInline).toBe(1116);

    const legacyMeta: SessionMeta = {
      id: 's-perf',
      version: 2,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      custom: {},
      agents,
    };
    await docs.set(META_SCOPE, 'state.json', legacyMeta);
    const beforeSize = (await storage.size(META_SCOPE, 'state.json'))!;
    expect(beforeSize).toBeGreaterThan(4_500_000);

    const meta = createFreshMetadata(storage, docs);
    await meta.ready;
    await meta.setTitle('migrated-session');

    const afterSize = (await storage.size(META_SCOPE, 'state.json'))!;
    expect(afterSize).toBeLessThan(beforeSize / 5);

    const activeSample = await readHydratedResumeRecord(meta, 'agent-1', 'op-0-1');
    expect(activeSample?.hydrated).toBe(true);
    expect(activeSample?.record.request.kind).toBe('prompt');
    if (activeSample?.record.request.kind === 'prompt') {
      expect(activeSample.record.request.prompt).toContain('legacy-prompt-op-0-1-');
    }

    const terminalSample = readResumeRecord((await meta.read()).agents?.['agent-1'], 'op-0-0');
    expect(terminalSample?.payloadReclaimed).toBe(true);
    expect(terminalSample?.payloadRef).toBeUndefined();
    expect(await docs.get(META_SCOPE, dispatchResumePayloadRef('agent-1', 'op-0-0'))).toBeUndefined();
    expect(activeRecords + terminalRecords).toBe(1116);
  });

  it.each([64, 1788, 3576] as const)('keeps single-agent update O(1) via overlay at %i-agent scale with cold read & compaction consistency', async (agentCount) => {
    const { storage, docs } = createMetadataHarness();
    const agents: Record<string, AgentMeta> = {};
    for (let i = 0; i < agentCount; i += 1) {
      agents[`agent-${i + 1}`] = {
        model: 'example/m1',
        status: 'completed',
        completedAt: 1_700_000_000_000 + i,
        labels: { padding: 'x'.repeat(256) },
      };
    }
    await docs.set(META_SCOPE, 'state.json', {
      id: 's-perf',
      version: 2,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      custom: {},
      agents,
    });
    const baseStateBytes = (await storage.size(META_SCOPE, 'state.json'))!;

    const meta = createFreshMetadata(storage, docs);
    await meta.ready;

    const writeLog: Array<{ key: string; bytes: number }> = [];
    const origWrite = storage.write.bind(storage);
    vi.spyOn(storage, 'write').mockImplementation(async (scope, key, data, options) => {
      writeLog.push({ key, bytes: data.byteLength });
      return origWrite(scope, key, data, options);
    });

    const revBefore = meta.agentsRevision();
    const startedAt = performance.now();
    await meta.updateAgent(`agent-${agentCount}`, (current) => ({ ...current, taskId: 'task-updated-1' }));
    const elapsedMs = performance.now() - startedAt;

    expect(writeLog.some((entry) => entry.key === 'state.json')).toBe(false);
    expect(writeLog.some((entry) => entry.key === AGENT_META_OVERLAY_INDEX_KEY)).toBe(true);
    const totalWrittenBytes = writeLog.reduce((sum, entry) => sum + entry.bytes, 0);
    expect(totalWrittenBytes).toBeLessThan(Math.max(4096, baseStateBytes / 10));
    expect(meta.getChangedAgentIdsSince(revBefore)).toEqual([`agent-${agentCount}`]);
    expect(elapsedMs).toBeLessThan(2000);

    const cold = await readCachedColdSessionMeta(storage, docs, META_SCOPE);
    expect(cold?.agents?.[`agent-${agentCount}`]?.taskId).toBe('task-updated-1');

    await meta.registerAgent(`agent-${agentCount + 1}`, { model: 'example/m2' });
    const rawBase = await docs.get<{ agents?: Record<string, unknown>; agentOverlayCompactedRevision?: unknown }>(META_SCOPE, 'state.json');
    const mergedIds = await mergeOverlayAgentIds(docs, META_SCOPE, rawBase!);
    expect(mergedIds.has(`agent-${agentCount + 1}`)).toBe(true);

    const reloaded = createFreshMetadata(storage, docs);
    await reloaded.ready;
    expect((await reloaded.read()).agents?.[`agent-${agentCount}`]?.taskId).toBe('task-updated-1');
    expect((await reloaded.read()).agents?.[`agent-${agentCount + 1}`]?.model).toBe('example/m2');

    await reloaded.setTitle('compacted-now');
    const compactedBase = await docs.get<SessionMeta & { agentOverlayCompactedRevision?: number }>(META_SCOPE, 'state.json');
    expect(compactedBase?.agentOverlayCompactedRevision).toBeGreaterThan(0);
    expect(compactedBase?.agents?.[`agent-${agentCount}`]?.taskId).toBe('task-updated-1');
  });

  it('tryAcquireLive pins healthy live sessions synchronously and returns undefined when closing', async () => {
    const fakeHandle = { id: 's-live' } as ISessionScopeHandle;
    let resolveClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { resolveClose = resolve; });
    const willCreate = new Emitter<SessionWillCreateEvent>();
    const didCreate = new Emitter<SessionCreatedEvent & IWaitUntil>();
    const didClose = new Emitter<SessionClosedEvent>();
    const controller = {
      onWillCreateSession: willCreate.event,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
      onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        didCreate.fire({ sessionId: 's-live', handle: fakeHandle, source: 'startup', signal: new AbortController().signal, waitUntil: () => {} });
        return fakeHandle;
      },
      get: (id: string) => (id === 's-live' ? fakeHandle : undefined),
      list: () => [fakeHandle],
      close: vi.fn(async (id: string) => {
        await closeGate;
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
      listRecent: vi.fn(),
      count: vi.fn(),
    } as Partial<ISessionIndex> as ISessionIndex;
    const manager = new SessionManager(workspaces, index);
    await manager.create({ sessionId: 's-live', workDir: '/tmp/ws-1' });
    const lease = manager.tryAcquireLive('s-live', 'snapshot');
    expect(lease).toBeDefined();
    expect(lease?.handle).toBe(fakeHandle);
    await lease?.dispose();

    const closing = manager.close('s-live');
    expect(manager.tryAcquireLive('s-live', 'snapshot')).toBeUndefined();
    resolveClose();
    await closing;
    await manager.dispose();
  });

  it('captures per-operation CPU worker telemetry and publishes diagnostics without leaking payloads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cpu-obs-test-'));
    cleanupDirs.push(dir);
    const entry = join(dir, 'entry.mjs');
    await writeFile(
      entry,
      `import { parentPort } from 'node:worker_threads';
parentPort.on('message', ({ id, operation }) => {
  if (operation.type === 'fail.op') {
    parentPort.postMessage({
      id,
      error: { name: 'Error', message: 'boom' },
      metrics: {
        type: operation.type,
        wallMs: 4,
        cpuUserUs: 1200,
        cpuSystemUs: 300,
        inputBytes: 128,
        heapUsedBeforeBytes: 1000,
        heapUsedAfterBytes: 1500,
        heapDeltaBytes: 500,
        outcome: 'error',
      },
    });
    return;
  }
  parentPort.postMessage({
    id,
    result: 'ok',
    metrics: {
      type: operation.type,
      wallMs: 7,
      cpuUserUs: 2500,
      cpuSystemUs: 500,
      inputBytes: 4096,
      heapUsedBeforeBytes: 1000,
      heapUsedAfterBytes: 3000,
      heapDeltaBytes: 2000,
      outcome: 'ok',
    },
  });
});
parentPort.postMessage({ type: 'ready' });`,
    );
    const pool = new CpuWorkerPool(pathToFileURL(entry), { maxWorkers: 1 });
    cleanupPools.push(pool);

    const events: unknown[] = [];
    const listener = (message: unknown): void => { events.push(message); };
    subscribe('kiki.cpu-worker.operation', listener);
    try {
      await expect(pool.request({ type: 'wire.context', secretPrompt: 'TOP_SECRET_CONTENT' }, { bytes: 4096 })).resolves.toBe('ok');
      await expect(pool.request({ type: 'fail.op', secretPrompt: 'TOP_SECRET_CONTENT' }, { bytes: 128 })).rejects.toThrow('boom');
    } finally {
      unsubscribe('kiki.cpu-worker.operation', listener);
    }

    const stats = pool.operationStats();
    const wireStats = stats.find((item) => item.type === 'wire.context');
    expect(wireStats).toMatchObject({
      type: 'wire.context',
      count: 1,
      okCount: 1,
      errorCount: 0,
      cancelledCount: 0,
      totalCpuUs: 3000,
      totalBytes: 4096,
      totalHeapDeltaBytes: 2000,
    });
    const failStats = stats.find((item) => item.type === 'fail.op');
    expect(failStats).toMatchObject({ type: 'fail.op', count: 1, errorCount: 1 });
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain('TOP_SECRET_CONTENT');
  });
});
