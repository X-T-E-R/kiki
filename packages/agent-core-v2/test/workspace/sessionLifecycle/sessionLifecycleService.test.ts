import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { describe, expect, it, vi } from 'vitest';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';

import { resetUnexpectedErrorHandler, setUnexpectedErrorHandler } from '#/_base/errors/unexpectedError';
import { CordisRuntimeService } from '#/app/cordisRuntime/cordisRuntimeService';
import { noopTelemetryService } from '#/app/telemetry/telemetry';
import type { CordisPluginContext } from '@kiki/cordis-runtime';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';
import { WIRE_TRANSCRIPT_RECEIPT_KEY, parseWireTranscriptReceipt } from '#/wire/transcriptReceipt';
import { IWireService } from '#/wire/wire';
import { SessionManager } from '#/app/sessionManager/sessionManagerService';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { IConfigService } from '#/app/config/config';
import { IFlagService } from '#/app/flag/flag';
import { noopLogger, registerTestAgentWire, testWireScope } from '../../wire/stubs';

import { createDecorator, type IInstantiationService, type ServiceIdentifier, type ServicesAccessor } from '#/_base/di/instantiation';
import { Error2, ErrorCodes } from '#/errors';
import { DisposableStore, type IDisposable } from '#/_base/di/lifecycle';
import { getScopedServiceDescriptors, type IAgentScopeHandle, type ISessionScopeHandle } from '#/_base/di/scope';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { InstantiationService } from '#/_base/di/instantiationService';
import { ScopeUnits } from '#/_base/di/fiber';
import { Service } from '#/_base/di/service';
import { Emitter, Event } from '#/_base/event';
import { createServices, TestInstantiationService } from '#/_base/di/test';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import type { TerminalProcess } from '#/os/interface/terminal';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionActivityView } from '#/session/sessionActivity/sessionActivity';
import { IAgentActivityView } from '#/agent/activityView/activityView';
import { IAgentProfileService } from '#/agent/profile/profile';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { drainSessionMetadataWrites, SessionMetadata, trackSessionMetadataWork } from '#/session/sessionMetadata/sessionMetadataService';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IUsageFactStore } from '#/app/usageFacts/usageFactStore';
import { ISessionIndex, ISessionIndexMirror } from '#/app/sessionIndex/sessionIndex';
import { readSessionMetadataResult, SESSION_STAGING_MARKER_KEY } from '#/app/sessionIndex/sessionIndexSource';
import { ILogService } from '#/_base/log/log';
import { stubLog } from '../../_base/log/stubs';
import { stubSessionIndexMirror } from '../../app/sessionIndex/stubs';
import { ISessionTerminalService, SessionTerminalService } from '#/session/terminal/terminalService';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import type { SessionClosedEvent, SessionCreatedEvent } from '#/workspace/sessionLifecycle/sessionLifecycle';
import { IRuntimeResolver, IWorkspaceInstanceManager } from '#/workspace/workspaceInstance/workspaceInstanceManager';
import { SessionLifecycleService } from '#/workspace/sessionLifecycle/sessionLifecycleService';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentTaskService } from '#/agent/task/task';
import type { AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { createTestAgent, permissionModeServices } from '../../harness';
import { PromptEnqueued } from '#/agent/prompt/promptService';

function accessor(
  entries: ReadonlyArray<readonly [ServiceIdentifier<unknown>, unknown]>,
): ServicesAccessor {
  return {
    get<T>(id: ServiceIdentifier<T>): T {
      for (const [key, value] of entries) {
        if (key === id) return value as T;
      }
      throw new Error(`Unexpected service request: ${String(id)}`);
    },
  };
}

async function drainMicrotasks(ticks = 50): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

interface Fixture {
  readonly service: SessionLifecycleService;
  readonly handle: ISessionScopeHandle;
  readonly dispose: ReturnType<typeof vi.fn>;
  readonly closed: SessionClosedEvent[];
  readonly terminals: { live: number };
  readonly metadata: { hold(): void; release(): void };
  readonly mirror: { hold(): void; release(): void };
  readonly activity: { busy: boolean; mainTurnActive: boolean; pendingInteraction: string };
  readonly drainRetirements: { fail: boolean };
  readonly cleanupStages: Array<{ operationId: string; sessionId: string; stage: string }>;
}

interface FactoryDependencies {
  readonly instantiation: IInstantiationService;
  readonly acquireLock: () => Promise<{ release(): Promise<void> }>;
  readonly acquireWorkspaceReference: () => IDisposable;
}

function fixture(terminalService?: ISessionTerminalService, agentAccessor?: ServicesAccessor, factory?: FactoryDependencies): Fixture {
  const terminals = { live: 0 };
  const drainRetirements = { fail: false };
  const cleanupStages: Fixture['cleanupStages'] = [];
  const closed: SessionClosedEvent[] = [];
  const activity: Fixture['activity'] = { busy: false, mainTurnActive: false, pendingInteraction: 'none' };
  const dispose = vi.fn<() => Promise<void>>(() => Promise.resolve());
  let releaseMetadata: () => void = () => {};
  const metadata = {
    gate: Promise.resolve(),
    hold(): void {
      metadata.gate = new Promise<void>((resolve) => {
        releaseMetadata = resolve;
      });
    },
    release(): void {
      releaseMetadata();
    },
  };
  let releaseMirror: () => void = () => {};
  const mirror = {
    gate: Promise.resolve(),
    hold(): void {
      mirror.gate = new Promise<void>((resolve) => {
        releaseMirror = resolve;
      });
    },
    release(): void {
      releaseMirror();
    },
  };
  const sessionAccessor = accessor([
    [ISessionContext, makeSessionContext({
      sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/session-1',
      sessionScope: 'sessions/workspace-1/session-1', cwd: '/workspace',
    })],
    [
      ISessionActivityView,
      { state: () => activity },
    ],
    [IAgentLifecycleService, {
      countPendingBackgroundTasks: () => 0,
      list: () => agentAccessor === undefined ? [] : [{ id: 'main', accessor: agentAccessor }],
      remove: (...args: unknown[]) => {
        const candidate = agentAccessor as unknown as { remove?: (...values: unknown[]) => unknown } | undefined;
        return candidate?.remove?.(...args) ?? Promise.reject(new Error('unload must not cancel logical work'));
      },
    }],
    [ISessionTerminalService, terminalService ?? { countLiveTerminals: () => terminals.live }],
    [ISessionMetadata, {
      drain: () => metadata.gate,
      read: async () => ({ agents: {} }),
      snapshot: () => ({ id: 'session-1', createdAt: 0, updatedAt: 0, archived: false }),
      usage: () => undefined,
      update: async () => {},
      setArchived: async () => {},
    }],
  ]);
  const handle = {
    id: 'session-1',
    dispose,
    accessor: sessionAccessor,
  } as unknown as ISessionScopeHandle;
  const loader = { ready: Promise.resolve(), reload: async () => {} };
  const service = Reflect.construct(SessionLifecycleService, [
    factory?.instantiation ?? {},
    { workspaceId: 'workspace-1', persistenceScope: 'workspace-1', cwd: '/workspace' },
    { homeDir: '/home', scope: () => 'sessions' },
    { get: () => undefined },
    { get: async () => undefined, remove: async () => {} },
    { drain: () => mirror.gate },
    { retainDeletedSession: async () => {} },
    {
      append: () => {},
      flush: async () => {},
      drainRetirements: async () => {
        if (drainRetirements.fail) throw new Error('drain failed');
      },
    },
    { get: async () => undefined },
    { acquireLock: factory?.acquireLock ?? (async () => ({ release: async () => {} })) },
    { error: () => {}, warn: () => {}, info: (message: string, payload: Fixture['cleanupStages'][number]) => {
      if (message === 'session cleanup waiting') cleanupStages.push(payload);
    }, debug: () => {} },
    { remove: async () => {}, readdir: async () => [], stat: async () => { throw Object.assign(new Error('missing session'), { code: 'ENOENT' }); } },
    { publish: () => {} },
    { track2: () => {}, withContext: () => ({ track2: () => {} }) },
    loader,
    loader,
    loader,
    loader,
    loader,
    { ready: Promise.resolve(), mergeAdditionalDirs: async () => {}, sessionInfo: () => ({}) },
    { reloadSources: async () => {}, sessionData: () => ({}) },
    { sessionProvider: () => ({}), snapshot: {}, reload: async () => {} },
    { sessionHandle: () => ({}) },
    {
      reloadPlugins: async () => {},
      enabledSystemPrompts: async () => [],
      enabledSessionStarts: async () => [],
      enabledMcpServers: async () => ({}),
    },
    { ready: Promise.resolve() },
    { ready: Promise.resolve() },
    factory?.acquireWorkspaceReference ?? (() => ({ dispose: () => {} })),
  ]) as SessionLifecycleService;
  service.onDidCloseSession((event) => closed.push(event));
  const sessions = (service as unknown as { sessions: Map<string, ISessionScopeHandle> }).sessions;
  sessions.set(handle.id, handle);
  return { service, handle, dispose, closed, terminals, metadata, mirror, activity, drainRetirements, cleanupStages };
}

describe('SessionLifecycleService resume history quiescence', () => {
  it.each(['idle', 'active-turn', 'queued-prompt', 'pending-task', 'referenced', 'cold', 'busy'] as const)(
    'prunes turnless legacy records only after a current agent idle proof: %s', async (state) => {
      const fx = fixture();
      let meta: AgentMeta = { status: 'completed', labels: Object.fromEntries(Array.from({ length: 40 }, (_, i) => {
        const operationId = `operation-${i}`;
        return [`dispatchResume:${operationId}`, JSON.stringify({ operationId, fingerprint: 'example',
          request: { kind: 'prompt', prompt: 'continue' }, switchInput: { operationId }, state: 'started' })];
      })) };
      const target = { kind: 'agent', id: 'child', dispose: () => {}, accessor: accessor([
        [IAgentPromptService, { list: () => ({ pending: state === 'queued-prompt' ? [{}] : [] }) }],
        [IAgentLoopService, { status: () => ({ state: state === 'active-turn' ? 'running' : 'idle', pendingTurnIds: [], hasPendingRequests: false }) }],
        [IAgentExecutionService, { status: () => ({ state: 'idle' }) }],
        [IAgentTaskService, { list: () => [], getTask: () => undefined, hasUnfinishedWork: () => state === 'pending-task' }],
      ]) } as IAgentScopeHandle;
      const parent = { ...target, id: 'parent', accessor: accessor([
        [IAgentTaskService, { list: () => state === 'referenced' ? [{ kind: 'agent', agentId: 'child' }] : [], getTask: () => undefined }],
      ]) };
      const handle = { ...fx.handle, accessor: accessor([
        [ISessionMetadata, {
          read: async () => ({ agents: { child: meta } }),
          updateAgent: async (_id: string, updater: (current: AgentMeta) => AgentMeta) => { meta = updater(meta); },
        }],
        [ISessionActivityView, { state: () => ({ busy: state === 'busy', pendingInteraction: 'none' }) }],
        [IAgentLifecycleService, { get: () => state === 'cold' ? undefined : target, list: () => [target, parent] }],
      ]) };
      try {
        await (fx.service as unknown as { pruneResumeHistory(handle: ISessionScopeHandle): Promise<void> }).pruneResumeHistory(handle);
        expect(Object.keys(meta.labels ?? {})).toHaveLength(state === 'idle' || state === 'busy' ? 32 : 40);
      } finally { await fx.service.dispose(); }
    },
  );

  it('prunes settled legacy records in a busy session while keeping every unproven record', async () => {
    const fx = fixture();
    const overrides: Record<number, Record<string, unknown>> = {
      0: { turnId: 1, taskId: 'task-done' },
      1: { turnId: 2, taskId: 'task-running' },
      2: { turnId: 7 },
      3: { turnId: 3, request: { kind: 'prompt', prompt: 'continue', promptId: 'prompt-queued' } },
      4: { turnId: 4 },
      5: {},
      6: { turnId: 5, taskId: 'task-missing' },
      7: { turnId: 6 },
    };
    let meta: AgentMeta = { status: 'completed', labels: Object.fromEntries(Array.from({ length: 40 }, (_, i) => {
      const operationId = `operation-${i}`;
      return [`dispatchResume:${operationId}`, JSON.stringify({ operationId, fingerprint: 'example',
        request: { kind: 'prompt', prompt: 'continue' }, switchInput: { operationId }, state: 'started', ...overrides[i] })];
    })) };
    const tasks = new Map([['task-done', { status: 'completed' }], ['task-running', { status: 'running' }]]);
    const target = { kind: 'agent', id: 'child', dispose: () => {}, accessor: accessor([
      [IAgentPromptService, { list: () => ({ active: { id: 'resume-prompt:operation-4' }, pending: [{ id: 'prompt-queued' }] }) }],
      [IAgentLoopService, { status: () => ({ state: 'running', activeTurnId: 7, pendingTurnIds: [], hasPendingRequests: true }) }],
      [IAgentExecutionService, { status: () => ({ state: 'running' }) }],
      [IAgentTaskService, { list: () => [], getTask: (id: string) => tasks.get(id), hasUnfinishedWork: () => true }],
    ]) } as IAgentScopeHandle;
    const handle = { ...fx.handle, accessor: accessor([
      [ISessionMetadata, {
        read: async () => ({ agents: { child: meta } }),
        updateAgent: async (_id: string, updater: (current: AgentMeta) => AgentMeta) => { meta = updater(meta); },
      }],
      [ISessionActivityView, { state: () => ({ busy: true, pendingInteraction: 'none' }) }],
      [IAgentLifecycleService, { get: () => target, list: () => [target] }],
    ]) };
    try {
      await (fx.service as unknown as { pruneResumeHistory(handle: ISessionScopeHandle): Promise<void> }).pruneResumeHistory(handle);
      const kept = new Set(Object.keys(meta.labels ?? {}));
      expect(kept.size).toBe(38);
      expect(kept.has('dispatchResume:operation-0')).toBe(false);
      expect(kept.has('dispatchResume:operation-7')).toBe(false);
      for (const i of [1, 2, 3, 4, 5, 6]) expect(kept.has(`dispatchResume:operation-${i}`)).toBe(true);
    } finally { await fx.service.dispose(); }
  });

});

describe('SessionLifecycleService create persistence ownership', () => {
  it.each(['blocked', 'failed'] as const)('does not couple a new session to an unrelated %s append', async (unrelated) => {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    let releaseOther!: () => void;
    let releaseIndex!: () => void;
    const otherGate = new Promise<void>((resolve) => { releaseOther = resolve; });
    const indexGate = new Promise<void>((resolve) => { releaseIndex = resolve; });
    const originalAppend = storage.append.bind(storage);
    storage.append = async (scope, key, bytes, options) => {
      if (scope === 'unrelated-agent') {
        if (unrelated === 'failed') throw new Error('unrelated append failed');
        await otherGate;
      }
      if (key === 'session_index.jsonl') await indexGate;
      return originalAppend(scope, key, bytes, options);
    };
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    const logs = ix.get(IAppendLogStore);
    logs.append('unrelated-agent', 'wire.jsonl', { value: 'unrelated' });
    const fx = fixture();
    Object.assign(fx.service, { appendLogStore: logs });
    const handle = {
      id: 'new-session', dispose: vi.fn(async () => {}),
      accessor: accessor([
        [ITelemetryService, { track2: () => {} }],
        [ISessionContext, { sessionDir: '/home/new-session' }],
        [IAgentLifecycleService, { list: () => [] }],
      ]),
    } as unknown as ISessionScopeHandle;
    const owner = fx.service as unknown as { materializeSession(opts: unknown): Promise<ISessionScopeHandle> };
    const materialize = vi.spyOn(owner, 'materializeSession').mockResolvedValue(handle);
    const created: string[] = [];
    fx.service.onDidCreateSession((event) => created.push(event.sessionId));
    let result: { value?: ISessionScopeHandle; error?: unknown } | undefined;
    const pending = fx.service.create({ sessionId: handle.id, workDir: '/empty-workspace' }).then(
      (value) => { result = { value }; }, (error: unknown) => { result = { error }; },
    );
    try {
      await drainMicrotasks();
      expect(result).toBeUndefined();
      expect(created).toEqual([]);
      releaseIndex();
      await drainMicrotasks();
      expect(result).toEqual({ value: handle });
      expect(created).toEqual([handle.id]);
      const records = [];
      for await (const record of logs.read('', 'session_index.jsonl')) records.push(record);
      expect(records).toEqual([expect.objectContaining({ sessionId: handle.id, workDir: '/empty-workspace' })]);
    } finally {
      releaseOther();
      releaseIndex();
      await pending;
      materialize.mockRestore();
      await fx.service.dispose();
      await disposables.dispose();
    }
  });

  it('rejects its own index failure and rolls back the created scope and lock', async () => {
    const failure = new Error2(ErrorCodes.STORAGE_DISK_FULL, 'Example index storage is full');
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    storage.append = async () => { throw failure; };
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    const fx = fixture();
    Object.assign(fx.service, { appendLogStore: ix.get(IAppendLogStore) });
    const dispose = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    const handle = {
      id: 'failed-session', dispose,
      accessor: accessor([
        [ISessionContext, { sessionDir: '/home/failed-session' }],
        [IAgentLifecycleService, { list: () => [] }],
        [ISessionMetadata, { drain: async () => {} }],
      ]),
    } as unknown as ISessionScopeHandle;
    const owner = fx.service as unknown as {
      materializeSession(opts: unknown): Promise<ISessionScopeHandle>;
      sessionLocks: Map<string, { release(): Promise<void> }>;
    };
    const materialize = vi.spyOn(owner, 'materializeSession').mockResolvedValue(handle);
    owner.sessionLocks.set(handle.id, { release });
    const created: string[] = [];
    fx.service.onDidCreateSession((event) => created.push(event.sessionId));
    try {
      await expect(fx.service.create({ sessionId: handle.id, workDir: '/empty-workspace' })).rejects.toBe(failure);
      expect(dispose).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      expect(fx.service.get(handle.id)).toBeUndefined();
      expect(created).toEqual([]);
    } finally {
      materialize.mockRestore();
      await fx.service.dispose();
      await disposables.dispose();
    }
  });

  it('still creates the session when plugin MCP enumeration fails', async () => {
    const failure = new Error('corrupt installed.json');
    const parent = new InstantiationService();
    const createChild = parent.createChild.bind(parent);
    const childSpy = vi.spyOn(parent, 'createChild').mockImplementation((collection, store) => {
      for (const entry of getScopedServiceDescriptors('session')) {
        if (collection.get(entry.id) !== undefined) continue;
        collection.set(entry.id, {
          get ready() {
            return Promise.resolve();
          },
          snapshot: () => ({ id: 'plugin-mcp-session', createdAt: 0, updatedAt: 0, archived: false }),
          usage: () => undefined,
          drain: async () => {},
          update: async () => {},
          list: () => [],
          countPendingBackgroundTasks: () => 0,
          countLiveTerminals: () => 0,
          state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' }),
          onDidChange: Event.None,
        });
      }
      return createChild(collection, store);
    });
    const warnings: string[] = [];
    const fx = fixture(undefined, undefined, {
      instantiation: parent,
      acquireLock: async () => ({ release: async () => {} }),
      acquireWorkspaceReference: () => ({ dispose: () => {} }),
    });
    Object.assign(fx.service, {
      plugins: {
        reloadPlugins: async () => {},
        enabledSystemPrompts: async () => [],
        enabledSessionStarts: async () => [],
        enabledMcpServers: async () => {
          throw failure;
        },
      },
      log: {
        error: () => {}, info: () => {}, debug: () => {},
        warn: (message: string) => {
          warnings.push(message);
        },
      },
    });
    const created: string[] = [];
    fx.service.onDidCreateSession((event) => created.push(event.sessionId));
    try {
      const handle = await fx.service.create({ sessionId: 'plugin-mcp-session', workDir: '/workspace' });
      expect(fx.service.get('plugin-mcp-session')).toBe(handle);
      expect(created).toEqual(['plugin-mcp-session']);
      expect(warnings.some((message) => message.includes('plugin MCP enumeration degraded'))).toBe(true);
      expect(warnings.some((message) => message.includes('session plugin MCP enumeration degraded'))).toBe(true);
    } finally {
      childSpy.mockRestore();
      await fx.service.dispose();
      await parent.dispose();
    }
  });
});

describe('SessionLifecycleService factory ownership', () => {
  it.each([false, true])('preserves the initial metadata failure and releases ownership during rollback=%s', async (rollback) => {
    const failure = new Error('initial metadata write failed');
    const parent = new InstantiationService();
    const createChild = parent.createChild.bind(parent);
    const childSpy = vi.spyOn(parent, 'createChild').mockImplementation((collection, store) => {
      collection.set(ISessionMetadata, new SyncDescriptor(SessionMetadata));
      collection.set(ISessionStateService, new SyncDescriptor(SessionStateService));
      collection.set(ILogService, stubLog());
      collection.set(ISessionIndexMirror, stubSessionIndexMirror());
      collection.set(IAtomicDocumentStore, { _serviceBrand: undefined,
        get: async () => undefined, set: async () => { throw failure; }, update: async () => undefined,
        delete: async () => {}, list: async () => [], watch: () => Event.None as Event<void>, acquire: () => ({ dispose: () => {} }),
      });
      collection.set(ISessionContext, makeSessionContext({
        sessionId: 'failed-initial-write', workspaceId: 'workspace-1', sessionDir: '/home/failed-initial-write',
        sessionScope: 'sessions/workspace-1/failed-initial-write', cwd: '/workspace',
      }));
      collection.set(IUsageFactStore, { _serviceBrand: undefined, setSessionPrivacy: async () => {} } as unknown as IUsageFactStore);
      for (const entry of getScopedServiceDescriptors('session')) {
        if (collection.get(entry.id) !== undefined) continue;
        collection.set(entry.id, { ready: Promise.resolve(), list: () => [],
          countPendingBackgroundTasks: () => 0, countLiveTerminals: () => 0,
          state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' }), onDidChange: Event.None,
        });
      }
      return createChild(collection, store);
    });
    const releaseLock = vi.fn(async () => {});
    const releaseWorkspace = vi.fn();
    const fx = fixture(undefined, undefined, { instantiation: parent,
      acquireLock: async () => ({ release: releaseLock }), acquireWorkspaceReference: () => ({ dispose: releaseWorkspace }),
    });
    try {
      const operation = (fx.service as unknown as {
        materializeSession(opts: { sessionId: string; workDir: string; rollbackOnMaterializationFailure: boolean }): Promise<ISessionScopeHandle>;
      }).materializeSession({ sessionId: 'failed-initial-write', workDir: '/workspace', rollbackOnMaterializationFailure: rollback });
      await expect(operation).rejects.toBe(failure);
      expect(failure.message).toBe('initial metadata write failed');
      expect(fx.service.get('failed-initial-write')).toBeUndefined();
      expect(releaseLock).toHaveBeenCalledOnce();
      expect(releaseWorkspace).toHaveBeenCalledOnce();
      await expect(drainSessionMetadataWrites()).resolves.toBeUndefined();
    } finally {
      childSpy.mockRestore();
      await fx.service.dispose();
      await parent.dispose();
    }
  });

  it.each(['close', 'unload', 'parent-dispose', 'materialization-error', 'rollback', 'factory-error'] as const)(
    'awaits contributed cleanup and asynchronous lock release during %s', async (phase) => {
      let releaseCleanup!: () => void;
      let releaseLock!: () => void;
      const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
      const lockGate = new Promise<void>((resolve) => { releaseLock = resolve; });
      const events: string[] = [];
      const failure = new Error('materialization failed');
      class SlowSession extends Service {
        constructor() {
          super();
          this.effect(() => async () => {
            events.push('cleanup start');
            await cleanupGate;
            events.push('cleanup end');
          });
        }
      }
      class Pack extends Service {
        constructor() { super(); this.provide(ScopeUnits('session'), SlowSession); }
      }
      const parent = new InstantiationService();
      const packId = createDecorator<Pack>('session-ownership-pack');
      parent.provide(packId, new SyncDescriptor(Pack));
      parent.invokeFunction((a) => a.get(packId));
      const createChild = parent.createChild.bind(parent);
      const childSpy = vi.spyOn(parent, 'createChild').mockImplementation((collection, store) => {
        for (const entry of getScopedServiceDescriptors('session')) {
          if (collection.get(entry.id) !== undefined) continue;
          if (entry.id === ISessionContext) {
            collection.set(entry.id, makeSessionContext({
              sessionId: 'factory-session', workspaceId: 'workspace-1', sessionDir: '/home/factory-session',
              sessionScope: 'sessions/workspace-1/factory-session', cwd: '/workspace',
            }));
            continue;
          }
          collection.set(entry.id, {
            get ready() {
              return entry.id === ISessionMetadata && (phase === 'materialization-error' || phase === 'rollback')
                ? Promise.reject(failure) : Promise.resolve();
            },
            snapshot: () => ({ id: 'factory-session', createdAt: 0, updatedAt: 0, archived: false }),
            usage: () => undefined,
            drain: async () => {},
            update: async () => {},
            list: () => [],
            countPendingBackgroundTasks: () => 0,
            countLiveTerminals: () => 0,
            state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' }),
            onDidChange: Event.None,
          });
        }
        const child = createChild(collection, store);
        if (phase === 'factory-error') vi.spyOn(child, 'provideAll').mockImplementation(() => { throw failure; });
        return child;
      });
      const workspaceDispose = vi.fn(() => { events.push('workspace released'); });
      const lockDispose = vi.fn(async () => {
        events.push('lock release start');
        await lockGate;
        events.push('lock release end');
      });
      const fx = fixture(undefined, undefined, {
        instantiation: parent,
        acquireLock: async () => ({ release: lockDispose }),
        acquireWorkspaceReference: () => ({ dispose: workspaceDispose }),
      });
      const materialize = () => (fx.service as unknown as {
        materializeSession(opts: { sessionId: string; workDir: string; rollbackOnMaterializationFailure: boolean }): Promise<ISessionScopeHandle>;
      }).materializeSession({ sessionId: 'factory-session', workDir: '/workspace', rollbackOnMaterializationFailure: phase === 'rollback' });
      let pending: Promise<unknown> | undefined;
      try {
        let settled = false;
        const operation = phase === 'parent-dispose'
          ? materialize().then(async (handle) => {
            const scheduling = fx.service as unknown as {
              scheduleCheckpoint(id: string, handle: ISessionScopeHandle, delay: number): void;
              checkpointTimers: Map<string, unknown>;
            };
            scheduling.scheduleCheckpoint(handle.id, handle, 60_000);
            const disposing = parent.dispose();
            expect(fx.service.get(handle.id)).toBeUndefined();
            expect(scheduling.checkpointTimers.size).toBe(0);
            await disposing;
          })
          : phase === 'close' || phase === 'unload'
            ? materialize().then<unknown>(() => fx.service[phase]('factory-session'))
            : materialize();
        pending = operation.then(
          (value) => { settled = true; return { value }; },
          (error: unknown) => { settled = true; return { error }; },
        );
        await drainMicrotasks();
        const duringCleanup = { events: [...events], settled, closed: [...fx.closed] };
        releaseCleanup();
        await drainMicrotasks();
        const duringLock = { events: [...events], settled, closed: [...fx.closed] };
        releaseLock();
        const result = await pending;
        expect(duringCleanup).toEqual({ events: ['cleanup start'], settled: false, closed: [] });
        expect(duringLock).toEqual({ events: ['cleanup start', 'cleanup end', 'workspace released', 'lock release start'], settled: false, closed: [] });
        expect(events).toEqual(['cleanup start', 'cleanup end', 'workspace released', 'lock release start', 'lock release end']);
        expect(workspaceDispose).toHaveBeenCalledTimes(1);
        expect(lockDispose).toHaveBeenCalledTimes(1);
        expect(result).toEqual(phase === 'close' || phase === 'parent-dispose' ? { value: undefined } : phase === 'unload' ? { value: true } : { error: failure });
        expect(fx.closed).toEqual(phase === 'close' || phase === 'unload' ? [{ sessionId: 'factory-session', reason: phase === 'close' ? 'exit' : 'evict' }] : []);
      } finally {
        releaseCleanup();
        releaseLock();
        await pending;
        childSpy.mockRestore();
        await fx.service.dispose();
        await parent.dispose();
      }
    },
  );

  it.each(['close', 'unload'] as const)('drains session Cordis after final lifecycle checks during %s', async (operation) => {
    const events: string[] = [];
    const sessionServiceAlive = { value: false };
    let sessionServiceAliveDuringCleanup = false;
    let releaseCleanup!: () => void;
    let markCleanupStarted!: () => void;
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const cleanupStarted = new Promise<void>((resolve) => { markCleanupStarted = resolve; });
    class SessionLifetime extends Service {
      constructor() {
        super();
        sessionServiceAlive.value = true;
        this.effect(() => () => {
          sessionServiceAlive.value = false;
          events.push('session service disposed');
        });
      }
    }
    class Pack extends Service {
      constructor() {
        super();
        this.provide(ScopeUnits('session'), SessionLifetime);
      }
    }
    const parent = new InstantiationService();
    const packId = createDecorator<Pack>('session-cordis-drain-pack');
    parent.provide(packId, new SyncDescriptor(Pack));
    parent.invokeFunction((accessor) => accessor.get(packId));
    const cordisOwner = new TestInstantiationService();
    const cordis = cordisOwner.createInstance(CordisRuntimeService);
    let pluginReady: Promise<void> | undefined;
    const fx = fixture(undefined, undefined, {
      instantiation: parent,
      acquireLock: async () => ({ release: async () => { events.push('session lock released'); } }),
      acquireWorkspaceReference: () => ({ dispose: () => { events.push('workspace reference released'); } }),
    });
    const sessionMetadata: ISessionMetadata = {
      _serviceBrand: undefined,
      ready: Promise.resolve(),
      onDidChangeMetadata: Event.None as ISessionMetadata['onDidChangeMetadata'],
      read: async () => ({ id: 'session-1', createdAt: 0, updatedAt: 0, archived: false }),
      drain: async () => { events.push('session metadata drained'); },
      snapshot: () => ({ id: 'session-1', createdAt: 0, updatedAt: 0, archived: false }),
      getAgentExecutor: async () => undefined,
      usage: () => undefined,
      recordUsage: () => {},
      update: async () => {},
      setTitle: async () => {},
      setGeneratedTitleIfUncustomized: async () => false,
      setArchived: async () => {},
      registerAgent: async () => {},
      updateAgent: async () => {},
    };
    const sessionActivity: ISessionActivityView = {
      _serviceBrand: undefined,
      state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' }),
      onDidChange: Event.None as ISessionActivityView['onDidChange'],
    };
    let terminalChecks = 0;
    const sessionTerminals: ISessionTerminalService = {
      _serviceBrand: undefined,
      create: async () => { throw new Error('unexpected terminal creation'); },
      list: async () => [],
      countLiveTerminals: () => {
        terminalChecks += 1;
        if (operation === 'unload') events.push('terminal blocker check');
        return 0;
      },
      get: async () => { throw new Error('unexpected terminal lookup'); },
      attach: async () => { throw new Error('unexpected terminal attach'); },
      detach: () => {},
      detachAllForSink: () => {},
      write: async () => {},
      resize: async () => {},
      close: async () => ({ closed: true }),
    };
    const sessionAgents: IAgentLifecycleService = {
      _serviceBrand: undefined,
      onWillCreate: Event.None as IAgentLifecycleService['onWillCreate'],
      onDidCreate: Event.None as IAgentLifecycleService['onDidCreate'],
      onDidDispose: Event.None as IAgentLifecycleService['onDidDispose'],
      onWillRemove: Event.None as NonNullable<IAgentLifecycleService['onWillRemove']>,
      onDidCleanup: Event.None as NonNullable<IAgentLifecycleService['onDidCleanup']>,
      onWillSealTranscript: Event.None as NonNullable<IAgentLifecycleService['onWillSealTranscript']>,
      create: async () => { throw new Error('unexpected agent creation'); },
      commitCreate: () => {},
      discard: async () => {},
      fork: async () => { throw new Error('unexpected agent fork'); },
      get: () => undefined,
      list: () => [],
      broadcastPermissionMode: () => {},
      countPendingBackgroundTasks: () => 0,
      drainBackgroundTasks: async () => {},
      remove: async () => {},
    };
    const createChild = parent.createChild.bind(parent);
    const childSpy = vi.spyOn(parent, 'createChild').mockImplementation((collection, store) => {
      for (const entry of getScopedServiceDescriptors('session')) {
        if (collection.get(entry.id) !== undefined) continue;
        collection.set(entry.id, {
          ready: Promise.resolve(),
          usage: () => undefined,
          drain: async () => {},
          update: async () => {},
          read: async () => ({ agents: {} }),
          list: () => [],
          countPendingBackgroundTasks: () => 0,
          countLiveTerminals: () => 0,
          state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' }),
          onDidChange: Event.None,
        });
      }
      collection.set(ISessionMetadata, sessionMetadata);
      collection.set(ISessionActivityView, sessionActivity);
      collection.set(ISessionTerminalService, sessionTerminals);
      collection.set(IAgentLifecycleService, sessionAgents);
      return createChild(collection, store);
    });
    const willCreate = fx.service.onWillCreateSession((event) => {
      cordis.attachSession(event);
      pluginReady = cordis.mountInProcessPlugin({
        pluginId: 'session-cordis-cleanup',
        declaredSlots: [],
        scope: { sessionId: event.sessionId },
        plugin: (context: CordisPluginContext) => {
          context.effect(() => async () => {
            sessionServiceAliveDuringCleanup = sessionServiceAlive.value;
            events.push('cordis session cleanup start');
            markCleanupStarted();
            await cleanupGate;
            events.push('cordis session cleanup end');
          });
        },
      }).ready;
    });
    let handle: ISessionScopeHandle | undefined;
    let closing: Promise<void | boolean> | undefined;
    const canCommit = vi.fn(() => {
      events.push('canCommit');
      expect(cordis.admissionGateForSession('session-1')?.revoked).toBe(false);
      return true;
    });
    try {
      handle = await (fx.service as unknown as {
        materializeSession(opts: { sessionId: string; workDir: string; rollbackOnMaterializationFailure: boolean }): Promise<ISessionScopeHandle>;
      }).materializeSession({ sessionId: 'session-1', workDir: '/workspace', rollbackOnMaterializationFailure: false });
      if (pluginReady === undefined) throw new Error('Session Cordis plugin was not mounted');
      await pluginReady;
      const gate = cordis.admissionGateForSession('session-1');
      expect(gate?.revoked).toBe(false);
      const dispose = vi.spyOn(handle, 'dispose');
      closing = operation === 'close'
        ? fx.service.close('session-1')
        : fx.service.unload('session-1', canCommit);
      expect(gate?.revoked).toBe(operation === 'close');
      await cleanupStarted;
      expect(sessionServiceAliveDuringCleanup).toBe(true);
      expect(sessionServiceAlive.value).toBe(true);
      expect(fx.service.get('session-1')).toBe(handle);
      expect(dispose).not.toHaveBeenCalled();
      expect(gate?.revoked).toBe(true);
      if (operation === 'close') {
        expect(events).not.toContain('session metadata drained');
        expect(fx.cleanupStages.at(-1)?.stage).toBe('scope_producers');
        expect(events).toEqual(['cordis session cleanup start']);
      } else {
        expect(canCommit).toHaveBeenCalledOnce();
        expect(terminalChecks).toBe(2);
        expect(events.indexOf('canCommit')).toBeLessThan(events.indexOf('cordis session cleanup start'));
        expect(events.lastIndexOf('terminal blocker check')).toBeLessThan(events.indexOf('cordis session cleanup start'));
      }

      releaseCleanup();
      await closing;

      expect(dispose).toHaveBeenCalledOnce();
      expect(events.indexOf('cordis session cleanup end')).toBeLessThan(events.lastIndexOf('session metadata drained'));
      expect(events.lastIndexOf('session metadata drained')).toBeLessThan(events.indexOf('session service disposed'));
      expect(events.indexOf('session service disposed')).toBeLessThan(events.indexOf('session lock released'));
      expect(sessionServiceAlive.value).toBe(false);
      expect(cordis.sessionScopeKey('session-1')).toBeUndefined();
      expect(await closing).toBe(operation === 'close' ? undefined : true);
      if (operation === 'close') {
        expect(fx.cleanupStages.map((stage) => stage.stage)).toEqual([
          'will_close', 'replay_checkpoints', 'checkpoint_scheduling', 'usage_snapshot', 'agents',
          'scope_producers', 'usage_persistence', 'append_retirements', 'metadata_writes',
          'session_scope', 'log_closes', 'session_lock',
        ]);
      }
    } finally {
      releaseCleanup();
      await closing?.catch(() => undefined);
      willCreate.dispose();
      await cordis.dispose();
      await cordisOwner.dispose();
      childSpy.mockRestore();
      await fx.service.dispose();
      await parent.dispose();
    }
  });
});

describe('SessionLifecycleService unload', () => {
  it('keeps the session while a terminal spawn is pending and after it resolves', async () => {
    const disposables = new DisposableStore();
    let resolveSpawn!: (process: TerminalProcess) => void;
    const spawn = vi.fn(() => new Promise<TerminalProcess>((resolve) => {
      resolveSpawn = resolve;
    }));
    const runtime = Object.assign(
      new FakeRuntime(
        { workspaceId: 'workspace-1', runtimeId: 'local', generation: 'test' },
        { capabilities: ['terminal'] },
      ),
      { terminal: { spawn } },
    );
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.define(ISessionTerminalService, SessionTerminalService);
        reg.definePartialInstance(IRuntimeResolver, {
          acquire: () => ({
            runtime,
            track: <T extends { dispose(): void | Promise<void> }>(resource: T): T => resource,
            dispose: () => {},
          }),
        });
        reg.definePartialInstance(ISessionWorkspaceContext, {
          workDir: '/workspace', additionalDirs: [],
        });
        reg.defineInstance(ISessionContext, makeSessionContext({
          sessionId: 'session-1',
          workspaceId: 'workspace-1',
          sessionDir: '/workspace/.session',
          sessionScope: 'session:session-1',
          metaScope: 'session:session-1',
          cwd: '/workspace',
        }));
      },
    });
    const terminals = ix.get(ISessionTerminalService);
    const fx = fixture(terminals);
    try {
      const creating = terminals.create({ runtime_id: 'local' });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(await terminals.list()).toHaveLength(0);
      await expect(fx.service.unload('session-1')).resolves.toBe(false);
      expect(fx.dispose).not.toHaveBeenCalled();

      const kill = vi.fn();
      resolveSpawn({
        onProcessData: () => ({ dispose: () => {} }),
        onProcessExit: () => ({ dispose: () => {} }),
        write: () => {},
        resize: () => {},
        kill,
      });
      const created = await creating;
      expect(kill).not.toHaveBeenCalled();
      expect(terminals.countLiveTerminals()).toBe(1);
      expect(fx.service.get('session-1')).toBe(fx.handle);
      await expect(fx.service.unload('session-1')).resolves.toBe(false);

      await terminals.close(created.id);
      await expect(fx.service.unload('session-1')).resolves.toBe(true);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(fx.dispose).toHaveBeenCalledTimes(1);
    } finally {
      await disposables.dispose();
      await fx.service.dispose();
    }
  });

  it('refuses to evict a session that owns a live terminal', async () => {
    const fx = fixture();
    fx.terminals.live = 1;
    const refused = vi.fn();

    await expect(fx.service.unload('session-1', undefined, refused)).resolves.toBe(false);
    expect(refused.mock.calls).toEqual([['live_terminals']]);
    await expect(fx.service.unload('missing-session', undefined, refused)).resolves.toBe(false);
    expect(refused).toHaveBeenLastCalledWith('not_live');

    expect(fx.dispose).not.toHaveBeenCalled();
    expect(fx.closed).toEqual([]);
    expect(fx.service.get('session-1')).toBe(fx.handle);
  });

  it('publishes a settled cleanup receipt after close disposes the session owner', async () => {
    const fx = fixture();
    const receipts: unknown[] = [];
    fx.service.onDidCleanup!((receipt) => receipts.push(receipt));

    await fx.service.close('session-1');

    expect(receipts).toContainEqual(expect.objectContaining({
      sessionId: 'session-1', reason: 'exit', callerOutcome: 'resolved',
      terminalOwner: 'session', cleanupOutcome: 'closed', resourcesBefore: 1, resourcesAfter: 0,
    }));
  });

  it('identifies the awaited session tail after agent disposal without announcing premature close', async () => {
    const remove = vi.fn(async () => {});
    const agentAccessor = Object.assign(accessor([
      [IAgentPromptService, { preservePendingForClose: () => {} }],
      [IEventDispatcher, { saveReplayCheckpoint: async () => true }],
    ]), { remove });
    const fx = fixture(undefined, agentAccessor);
    let releaseScope!: () => void;
    let releaseLock!: () => void;
    const scopeGate = new Promise<void>((resolve) => { releaseScope = resolve; });
    const lockGate = new Promise<void>((resolve) => { releaseLock = resolve; });
    fx.dispose.mockReturnValue(scopeGate);
    const release = vi.fn(() => lockGate);
    const internals = fx.service as unknown as { sessionLocks: Map<string, { release(): Promise<void> }> };
    internals.sessionLocks.set('session-1', { release });
    const receipts: unknown[] = [];
    fx.service.onDidCleanup!((receipt) => receipts.push(receipt));
    fx.metadata.hold();
    fx.mirror.hold();
    let settled = false;
    const closing = fx.service.close('session-1').then(() => { settled = true; });
    try {
      await drainMicrotasks();
      expect(remove).toHaveBeenCalledOnce();
      expect(fx.cleanupStages.at(-1)?.stage).toBe('metadata_writes');
      expect(fx.dispose).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(settled).toBe(false);
      expect(fx.closed).toEqual([]);
      expect(receipts).toEqual([]);
      fx.metadata.release();
      await drainMicrotasks();
      expect(fx.cleanupStages.at(-1)?.stage).toBe('session_scope');
      expect(fx.dispose).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
      releaseScope();
      await drainMicrotasks();
      expect(fx.cleanupStages.at(-1)?.stage).toBe('session_lock');
      expect(release).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
      expect(fx.closed).toEqual([]);
      releaseLock();
      await closing;
      const operationId = fx.cleanupStages[0]!.operationId;
      expect(operationId).toMatch(/^[a-f0-9-]{36}$/);
      expect(fx.cleanupStages.every((stage) => stage.operationId === operationId && stage.sessionId === 'session-1')).toBe(true);
      expect(fx.cleanupStages.map((entry) => entry.stage)).toEqual([
        'will_close', 'replay_checkpoints', 'checkpoint_scheduling', 'usage_snapshot',
        'agents', 'scope_producers', 'usage_persistence', 'append_retirements', 'metadata_writes',
        'session_scope', 'log_closes', 'session_lock',
      ]);
      expect(receipts).toContainEqual(expect.objectContaining({ operationId, callerOutcome: 'resolved', resourcesAfter: 0 }));
      expect(fx.closed).toEqual([{ sessionId: 'session-1', reason: 'exit' }]);
    } finally {
      fx.metadata.release();
      fx.mirror.release();
      releaseScope();
      releaseLock();
      await closing;
      await fx.service.dispose();
    }
  });

  it('keeps idle checkpoint scheduling after an eviction is superseded', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => true);
    const fx = fixture(undefined, accessor([
      [IEventDispatcher, { saveReplayCheckpoint: save }],
      [IAgentPromptService, { list: () => ({ pending: [] }) }],
      [IAgentLoopService, { status: () => ({ state: 'idle', pendingTurnIds: [] }) }],
      [IAgentExecutionService, { status: () => ({ state: 'idle' }) }],
    ]));
    const changes = new Emitter<{ cause: string }>();
    Object.assign(fx.handle.accessor.get(ISessionActivityView), { onDidChange: changes.event });
    const scheduling = fx.service as unknown as { installCheckpointScheduling(id: string, handle: ISessionScopeHandle): void };
    try {
      scheduling.installCheckpointScheduling('session-1', fx.handle);
      expect(await fx.service.unload('session-1', () => false)).toBe(false);
      expect(save).toHaveBeenCalledOnce();
      changes.fire({ cause: 'turn_ended' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(save).toHaveBeenCalledTimes(2);
      expect(fx.dispose).not.toHaveBeenCalled();
    } finally {
      changes.dispose();
      await fx.service.dispose();
      vi.useRealTimers();
    }
  });

  it('retries a changed checkpoint while idle and bounds persistent failures with diagnostics', async () => {
    vi.useFakeTimers();
    const save = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const warn = vi.fn();
    const debug = vi.fn();
    const fx = fixture(undefined, accessor([[IEventDispatcher, {
      saveReplayCheckpoint: save,
      replayCheckpointSkipReason: () => 'state_changed',
    }]]));
    Object.assign(fx.service, { log: { warn, debug } });
    const scheduling = fx.service as unknown as {
      scheduleCheckpoint(id: string, handle: ISessionScopeHandle, delay: number): void;
      disposeCheckpointScheduling(id: string): void;
    };
    try {
      scheduling.scheduleCheckpoint('session-1', fx.handle, 1_000);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(save).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith('session replay checkpoint deferred', expect.objectContaining({ reasons: [{ agentId: 'main', reason: 'state_changed' }] }));
      save.mockRejectedValue(new Error('replay checkpoint write failed: injected disk failure'));
      scheduling.scheduleCheckpoint('session-1', fx.handle, 1_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(save).toHaveBeenCalledTimes(6);
      expect(warn.mock.calls.filter(([message]) => message === 'agent replay checkpoint failed; keeping canonical journal')).toHaveLength(4);
      expect(warn).toHaveBeenCalledWith('agent replay checkpoint failed; keeping canonical journal', expect.objectContaining({ sessionId: 'session-1', agentId: 'main', error: 'replay checkpoint write failed: injected disk failure' }));
      expect(warn).toHaveBeenLastCalledWith('session replay checkpoint recovery exhausted', expect.objectContaining({ attempts: 4 }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(save).toHaveBeenCalledTimes(6);
    } finally {
      scheduling.disposeCheckpointScheduling('session-1');
      vi.useRealTimers();
    }
  });

  it('retires checkpoint continuations before asynchronous subscription disposal', async () => {
    vi.useFakeTimers();
    let finishSave!: (saved: boolean) => void;
    let releaseSubscription!: () => void;
    const save = vi.fn(() => new Promise<boolean>((resolve) => { finishSave = resolve; }));
    const fx = fixture(undefined, accessor([[IEventDispatcher, { saveReplayCheckpoint: save }]]));
    const scheduling = fx.service as unknown as {
      scheduleCheckpoint(id: string, handle: ISessionScopeHandle, delay: number): void;
      checkpointSubscriptions: Map<string, { dispose(): Promise<void> }>;
    };
    scheduling.checkpointSubscriptions.set('session-1', {
      dispose: () => new Promise<void>((resolve) => { releaseSubscription = resolve; }),
    });
    try {
      scheduling.scheduleCheckpoint('session-1', fx.handle, 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledOnce();
      const disposing = fx.service.dispose();
      expect(fx.service.list()).toEqual([]);
      const get = vi.spyOn(fx.handle.accessor, 'get').mockImplementation(() => { throw new Error('retired accessor'); });
      finishSave(false);
      await drainMicrotasks();
      expect(get).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      releaseSubscription();
      await disposing;
      expect(fx.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates derived checkpoint failures from other agents, the ninth resume and archive', async () => {
    const failed = vi.fn(async () => { throw new Error('replay checkpoint write failed: injected disk failure'); });
    const saved = vi.fn(async () => true);
    const remove = vi.fn(async () => {});
    const agentAccessor = Object.assign(accessor([
      [IEventDispatcher, { saveReplayCheckpoint: failed }],
      [IAgentPromptService, { preservePendingForClose: () => {}, list: () => ({ pending: [] }) }],
      [IAgentLoopService, { status: () => ({ state: 'idle', pendingTurnIds: [], hasPendingRequests: false }) }],
      [IAgentExecutionService, { status: () => ({ state: 'idle' }) }],
    ]), { remove });
    const fx = fixture(undefined, agentAccessor);
    const agents = fx.handle.accessor.get(IAgentLifecycleService);
    const main = agents.list()[0]!;
    vi.spyOn(agents, 'list').mockReturnValue([main, {
      ...main, id: 'child', accessor: accessor([[IEventDispatcher, { saveReplayCheckpoint: saved }],
        [IAgentPromptService, { preservePendingForClose: () => {}, list: () => ({ pending: [] }) }],
        [IAgentLoopService, { status: () => ({ state: 'idle', pendingTurnIds: [], hasPendingRequests: false }) }],
        [IAgentExecutionService, { status: () => ({ state: 'idle' }) }]]),
    }]);
    const warn = vi.fn();
    Object.assign(fx.service, { log: { warn, info: () => {}, debug: () => {} } });
    const release = vi.fn(async () => {});
    (fx.service as unknown as { sessionLocks: Map<string, { release(): Promise<void> }> }).sessionLocks.set('session-1', { release });
    await expect(fx.service.unload('session-1')).resolves.toBe(false);
    expect(saved).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    expect(fx.dispose).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('agent replay checkpoint failed; keeping canonical journal', {
      sessionId: 'session-1', agentId: 'main', error: 'replay checkpoint write failed: injected disk failure',
    });
    const created = new Emitter<SessionCreatedEvent>();
    const controller = {
      onWillCreateSession: Event.None, onDidCreateSession: created.event,
      onWillCloseSession: Event.None, onDidCloseSession: Event.None,
      onDidArchiveSession: Event.None, onDidForkSession: Event.None, onDidReadyPendingEphemeralSave: Event.None,
      resume: async (id: string) => {
        const handle = { id } as ISessionScopeHandle;
        created.fire({ sessionId: id, handle, source: 'resume' });
        return handle;
      },
      unload: () => fx.service.unload('session-1'),
      close: async () => {}, dispose: () => {},
    };
    const workspace = { id: 'workspace-1', program: { sessionControllerGeneration: 'generation-1', createSessionController: () => controller } };
    const disposables = new DisposableStore();
    const services = createServices(disposables, { additionalServices: (reg) => {
      reg.defineInstance(IWorkspaceInstanceManager, { get: () => workspace, acquire: async () => ({ instance: workspace, dispose: () => {} }) } as unknown as IWorkspaceInstanceManager);
      reg.defineInstance(ISessionIndex, { get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }) } as unknown as ISessionIndex);
      reg.defineInstance(IConfigService, { get: () => ({ minIdleMs: 0, maxLiveSessions: 8, maxResidentHeapBytes: 0 }) } as unknown as IConfigService);
      reg.definePartialInstance(IFlagService, { enabled: () => true });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    try {
      for (let id = 1; id <= 8; id++) await manager.resume(`resident-${id}`);
      await expect(manager.resume('ninth-session')).resolves.toMatchObject({ id: 'ninth-session' });
      await vi.waitFor(() => expect(manager.residencyReport?.()).toMatchObject({ liveSessions: 9, evictionAttempts: 8, evictionFailures: 0 }));
      expect(saved).toHaveBeenCalledTimes(9);
      expect(fx.service.get('session-1')).toBe(fx.handle);
      await expect(fx.service.archive('session-1')).resolves.toBeUndefined();
      expect(saved).toHaveBeenCalledTimes(10);
      expect(remove).toHaveBeenCalledTimes(2);
      expect(fx.dispose).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await disposables.dispose();
      created.dispose();
      await fx.service.dispose();
    }
  });

  it('closes all resources when an optional replay checkpoint fails', async () => {
    const durableFailure = new Error2(ErrorCodes.STORAGE_DISK_FULL, 'Example checkpoint storage is full');
    const remove = vi.fn(async () => {});
    const agentAccessor = Object.assign(accessor([
      [IAgentPromptService, { preservePendingForClose: () => {} }],
      [IEventDispatcher, { saveReplayCheckpoint: async () => { throw durableFailure; } }],
    ]), { remove });
    const fx = fixture(undefined, agentAccessor);
    const release = vi.fn(async () => {});
    const internals = fx.service as unknown as { sessionLocks: Map<string, { release(): Promise<void> }> };
    internals.sessionLocks.set('session-1', { release });
    const receipts: unknown[] = [];
    fx.service.onDidCleanup!((receipt) => receipts.push(receipt));
    await expect(fx.service.close('session-1')).resolves.toBeUndefined();
    expect(remove).toHaveBeenCalledOnce();
    expect(fx.dispose).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(receipts).toContainEqual(expect.objectContaining({
      callerOutcome: 'resolved', cleanupOutcome: 'closed', resourcesAfter: 0,
    }));
  });

  it('cancels a busy session without waiting for a regenerative checkpoint', async () => {
    let release!: () => void;
    const checkpointGate = new Promise<void>((resolve) => { release = resolve; });
    const checkpoint = vi.fn(async () => {
      await checkpointGate;
      return true;
    });
    const remove = vi.fn(async () => {});
    const agentAccessor = Object.assign(accessor([
      [IAgentPromptService, { preservePendingForClose: () => {} }],
      [IEventDispatcher, { saveReplayCheckpoint: checkpoint }],
    ]), { remove });
    const fx = fixture(undefined, agentAccessor);
    fx.activity.busy = true;

    const closing = fx.service.close('session-1');
    await drainMicrotasks();
    expect(remove).toHaveBeenCalledOnce();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(fx.dispose).toHaveBeenCalledOnce();
    await closing;
    release();
    await fx.service.dispose();
  });

  it('bounds a stalled replay checkpoint on exit while still draining agents and releasing the session', async () => {
    let checkpointSignal: AbortSignal | undefined;
    const checkpoint = vi.fn((signal?: AbortSignal) => {
      checkpointSignal = signal;
      return new Promise<boolean>(() => {});
    });
    const remove = vi.fn(async () => {});
    const agentAccessor = Object.assign(accessor([
      [IAgentPromptService, { preservePendingForClose: () => {} }],
      [IEventDispatcher, { saveReplayCheckpoint: checkpoint }],
    ]), { remove });
    const fx = fixture(undefined, agentAccessor);
    const release = vi.fn(async () => {});
    const internals = fx.service as unknown as { sessionLocks: Map<string, { release(): Promise<void> }> };
    internals.sessionLocks.set('session-1', { release });
    try {
      const started = performance.now();
      await expect(fx.service.close('session-1')).resolves.toBeUndefined();
      const elapsedMs = performance.now() - started;
      expect(elapsedMs).toBeLessThan(1_500);
      expect(checkpoint).toHaveBeenCalledOnce();
      expect(checkpointSignal?.aborted).toBe(true);
      expect(remove).toHaveBeenCalledOnce();
      expect(fx.dispose).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await fx.service.dispose();
    }
  });

  it('retains the session and writer lock on canonical failure and closes after recovery', async () => {
    const durableFailure = new Error2(ErrorCodes.STORAGE_DISK_FULL, 'no space left on device');
    const remove = vi.fn<() => Promise<void>>().mockRejectedValueOnce(durableFailure).mockResolvedValue(undefined);
    const agentAccessor = Object.assign(accessor([
      [IAgentPromptService, { preservePendingForClose: () => {} }],
      [IEventDispatcher, { saveReplayCheckpoint: async () => true }],
    ]), { remove });
    const fx = fixture(undefined, agentAccessor);
    const release = vi.fn(async () => {});
    const internals = fx.service as unknown as {
      sessionLocks: Map<string, { release(): Promise<void> }>;
    };
    internals.sessionLocks.set('session-1', { release });
    const receipts: unknown[] = [];
    fx.service.onDidCleanup!((receipt) => receipts.push(receipt));

    await expect(fx.service.close('session-1')).rejects.toBe(durableFailure);

    expect(remove).toHaveBeenCalledOnce();
    expect(fx.dispose).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(fx.service.get('session-1')).toBe(fx.handle);
    expect(receipts).toContainEqual(expect.objectContaining({
      sessionId: 'session-1', callerOutcome: 'rejected', cleanupOutcome: 'cleanup_failed',
      failureDomain: 'persistence', errorCode: 'storage.disk_full', resourcesAfter: 1,
    }));
    await fx.service.close('session-1');
    expect(fx.dispose).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    await fx.service.dispose();
  });

  it.each(['close', 'archive', 'delete'] as const)('preserves durable pending only for normal exit, not %s cancellation', async (operation) => {
    const fx = fixture();
    const owner = fx.service as unknown as { drainAgents(handle: ISessionScopeHandle, mode?: 'cancel' | 'preserve-pending'): Promise<void> };
    const drain = vi.spyOn(owner, 'drainAgents');
    await fx.service[operation]('session-1');
    expect(drain).toHaveBeenCalledWith(fx.handle, ...(operation === 'archive' ? [] : [operation === 'close' ? 'preserve-pending' : 'cancel']));
    await fx.service.dispose();
  });

  it.each(['unload', 'close', 'archive'] as const)('does not wait for activity propagation behind the lifecycle lock during %s', async (operation) => {
    const fx = fixture();
    let release!: () => void;
    const lock = new Promise<void>((resolve) => { release = resolve; });
    trackSessionMetadataWork(lock);
    let closed = false;
    let drained = false;
    const closing = fx.service[operation]('session-1').then(() => { closed = true; });
    const shutdown = drainSessionMetadataWrites().then(() => { drained = true; });
    try {
      await drainMicrotasks();
      expect(closed).toBe(true);
      expect(fx.dispose).toHaveBeenCalledTimes(1);
      expect(drained).toBe(false);
    } finally {
      release();
      await closing;
      await shutdown;
      await fx.service.dispose();
    }
    expect(drained).toBe(true);
  });

  it.each(['unload', 'close'] as const)('awaits asynchronous scope disposal before announcing %s', async (operation) => {
    const fx = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fx.dispose.mockReturnValue(gate);
    let settled = false;
    const pending = fx.service[operation]('session-1').then((result) => { settled = true; return result; });
    await drainMicrotasks();
    expect(fx.dispose).toHaveBeenCalledTimes(1);
    expect(fx.closed).toEqual([]);
    expect(settled).toBe(false);
    release();
    await expect(pending).resolves.toBe(operation === 'unload' ? true : undefined);
    expect(fx.closed).toEqual([{ sessionId: 'session-1', reason: operation === 'unload' ? 'evict' : 'exit' }]);
    await expect(fx.service[operation]('session-1')).resolves.toBe(operation === 'unload' ? false : undefined);
    expect(fx.dispose).toHaveBeenCalledTimes(1);
  });

  it('evicts once the terminal blocker is released', async () => {
    const fx = fixture();
    fx.terminals.live = 1;
    await expect(fx.service.unload('session-1')).resolves.toBe(false);

    fx.terminals.live = 0;
    await expect(fx.service.unload('session-1')).resolves.toBe(true);

    expect(fx.dispose).toHaveBeenCalledTimes(1);
    expect(fx.closed).toEqual([{ sessionId: 'session-1', reason: 'evict' }]);
    expect(fx.service.get('session-1')).toBeUndefined();
  });

  it('rechecks the terminal blocker before commit', async () => {
    const fx = fixture();
    fx.metadata.hold();
    fx.mirror.hold();
    const unload = fx.service.unload('session-1');
    try {
      await drainMicrotasks();
      fx.terminals.live = 1;
      fx.metadata.release();

      await expect(unload).resolves.toBe(false);

      expect(fx.dispose).not.toHaveBeenCalled();
      expect(fx.service.get('session-1')).toBe(fx.handle);
    } finally {
      fx.metadata.release();
      fx.mirror.release();
      await fx.service.dispose();
    }
  });

  it('keeps the session and its terminals live when preparation fails', async () => {
    const fx = fixture();
    fx.drainRetirements.fail = true;

    await expect(fx.service.unload('session-1')).rejects.toThrow('drain failed');
    expect(fx.dispose).not.toHaveBeenCalled();

    fx.drainRetirements.fail = false;
    fx.terminals.live = 1;
    await expect(fx.service.unload('session-1')).resolves.toBe(false);
    expect(fx.service.get('session-1')).toBe(fx.handle);
    expect(fx.closed).toEqual([]);

    fx.terminals.live = 0;
    await expect(fx.service.unload('session-1')).resolves.toBe(true);
    expect(fx.dispose).toHaveBeenCalledTimes(1);
  });
});

it.each(['pending', 'launching', 'recovery', 'finalizing'] as const)('blocks runtime unload for %s work and never calls cancellation', async (kind) => {
  const promptState = { pending: kind === 'pending' || kind === 'recovery' ? [{ id: 'queued' }] : [], launching: kind === 'launching' ? { id: 'launching' } : undefined, hold: kind === 'recovery' ? { reason: 'recovery', count: 1 } : undefined };
  const fx = fixture(undefined, accessor([
    [IAgentPromptService, { list: () => promptState }],
    [IAgentLoopService, { status: () => ({ state: kind === 'finalizing' ? 'running' : 'idle', pendingTurnIds: [], hasPendingRequests: false }) }],
    [IAgentExecutionService, { status: () => ({ state: 'idle' }) }],
    [IEventDispatcher, { saveReplayCheckpoint: async () => true }],
  ]));
  try {
    expect(await fx.service.unload('session-1')).toBe(false);
    expect(fx.service.get('session-1')).toBe(fx.handle);
    expect(fx.dispose).not.toHaveBeenCalled();
  } finally { await fx.service.dispose(); }
});

it('allows runtime unload after execution has reached the closed terminal state', async () => {
  const fx = fixture(undefined, accessor([
    [IAgentPromptService, { list: () => ({ active: undefined, launching: undefined, pending: [], hold: undefined }) }],
    [IAgentLoopService, { status: () => ({ state: 'idle', pendingTurnIds: [], hasPendingRequests: false }) }],
    [IAgentExecutionService, { status: () => ({ state: 'closed' }) }],
    [IEventDispatcher, { saveReplayCheckpoint: async () => true }],
  ]));
  try {
    await expect(fx.service.unload('session-1')).resolves.toBe(true);
    expect(fx.dispose).toHaveBeenCalledOnce();
  } finally { await fx.service.dispose(); }
});

it('rechecks queued prompts after asynchronous preparation before disposing the runtime', async () => {
  let pending: object[] = [];
  const fx = fixture(undefined, accessor([
    [IAgentPromptService, { list: () => ({ pending }) }],
    [IAgentLoopService, { status: () => ({ state: 'idle', pendingTurnIds: [], hasPendingRequests: false }) }],
    [IAgentExecutionService, { status: () => ({ state: 'idle' }) }],
    [IEventDispatcher, { saveReplayCheckpoint: async () => true }],
  ]));
  try {
    fx.metadata.hold();
    fx.mirror.hold();
    const unloading = fx.service.unload('session-1');
    await drainMicrotasks();
    pending = [{ id: 'arrived-during-save' }];
    fx.metadata.release();
    expect(await unloading).toBe(false);
    expect(fx.dispose).not.toHaveBeenCalled();
  } finally {
    fx.metadata.release();
    fx.mirror.release();
    await fx.service.dispose();
  }
});

it('keeps a durable recovered prompt through an unload attempt and resumes its own message', async () => {
  const ctx = createTestAgent(permissionModeServices('yolo'));
  const fx = fixture(undefined, { get: (id) => ctx.get(id) });
  try {
    const dispatcher = ctx.get(IEventDispatcher);
    await dispatcher.dispatch(new PromptEnqueued({ schemaVersion: 1, promptId: 'recovered', userMessageId: 'recovered', createdAt: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', id: 'recovered', origin: { kind: 'user' }, content: [{ type: 'text', text: 'Retained task' }], toolCalls: [] },
      goalId: null, alreadyMaterialized: false, appendTiming: 'agent_idle', revision: 0, queueIndex: 0,
    }));
    await dispatcher.hooks.onDidRestore.run({});
    const prompt = ctx.get(IAgentPromptService);
    expect(prompt.list().hold).toEqual({ reason: 'recovery', count: 1 });
    expect(await fx.service.unload('session-1')).toBe(false);
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['recovered']);
    expect((await ctx.persistedWireRecords()).some((record) => record.type === 'prompt.aborted')).toBe(false);
    ctx.mockNextResponse({ type: 'text', text: 'Resumed retained task' });
    await prompt.steer(['recovered']);
    await ctx.untilTurnEnd();
    expect(prompt.list().pending).toEqual([]);
    expect(JSON.stringify(ctx.lastLlmInput())).toContain('Retained task');
  } finally { await fx.service.dispose(); await ctx.dispose(); }
});


describe('SessionLifecycleService fork file copying', () => {
  it.each(['present', 'removed'] as const)('excludes %s journal coordination files without excluding conversation attachments', async (sidecarState) => {
    const fx = fixture();
    const sidecars = ['wire.jsonl.cold.lock', 'wire.jsonl.cold.lock.tmp-123-1',
      'wire.jsonl.cold.lock.watch-123-example', 'wire.jsonl.cold.lock.bid-123-2'];
    const kept = ['attachment.txt', 'wire.jsonl.cold.lock.notes', 'ordinary.lock', 'ordinary.tmp-123-1'];
    const file = (name: string) => ({ name, isFile: true, isDirectory: false });
    const directory = (name: string) => ({ name, isFile: false, isDirectory: true });
    const read = vi.fn(async (path: string) => {
      if (sidecarState === 'removed' && sidecars.some(name => path === `/source/agents/main/${name}`)) {
        throw Object.assign(new Error('removed coordination file'), { code: 'ENOENT' });
      }
      return new TextEncoder().encode(path);
    });
    const write = vi.fn(async () => {});
    const readdir = vi.fn(async (path: string) => {
      if (path === '/source') return [directory('agents'), directory('attachments'), file('execution-control.json'), directory('prompt-ingress'), directory('replay-checkpoints'), directory('autonomous-receipts-v1')];
      if (path === '/source/agents') return [directory('main')];
      if (path === '/source/agents/main') return [...sidecars.map(file), ...kept.map(file),
        directory('wire.jsonl.readers'), directory('cron'), directory('prompt-ingress'), directory('replay-checkpoints'), directory('autonomous-receipts-v1'), directory('attachments'), file(AGENT_WIRE_RECORD_KEY), file(WIRE_TRANSCRIPT_RECEIPT_KEY)];
      if (path.endsWith('/attachments')) return sidecars.map(file);
      if (path.endsWith('/wire.jsonl.readers')) throw Object.assign(new Error('removed lease directory'), { code: 'ENOENT' });
      throw new Error(`Unexpected directory: ${path}`);
    });
    Object.assign(fx.service, { hostFs: { readdir, readBytes: read, writeBytes: write, mkdir: async () => {} } });
    try {
      await (fx.service as unknown as { copySessionFiles(source: string, target: string): Promise<void> }).copySessionFiles('/source', '/target');
      const copied = [...kept.map(name => `agents/main/${name}`),
        ...sidecars.map(name => `attachments/${name}`), ...sidecars.map(name => `agents/main/attachments/${name}`)];
      expect(read.mock.calls.map(([path]) => path).toSorted()).toEqual(copied.map(path => `/source/${path}`).toSorted());
      expect(write.mock.calls).toHaveLength(copied.length);
      for (const path of copied) expect(write).toHaveBeenCalledWith(`/target/${path}`, new TextEncoder().encode(`/source/${path}`));
      expect(readdir).not.toHaveBeenCalledWith('/source/agents/main/wire.jsonl.readers');
    } finally { await fx.service.dispose(); }
  });

  it('propagates a required source file disappearing after directory enumeration', async () => {
    const fx = fixture();
    const failure = Object.assign(new Error('missing attachment'), { code: 'ENOENT' });
    const write = vi.fn(async () => {});
    Object.assign(fx.service, { hostFs: {
      readdir: async () => [{ name: 'attachment.txt', isFile: true, isDirectory: false }],
      readBytes: async () => { throw failure; }, writeBytes: write, mkdir: async () => {},
    } });
    try {
      await expect((fx.service as unknown as { copySessionFiles(source: string, target: string): Promise<void> })
        .copySessionFiles('/source', '/target')).rejects.toBe(failure);
      expect(write).not.toHaveBeenCalled();
    } finally { await fx.service.dispose(); }
  });
});

describe('SessionLifecycleService fork cron ownership', () => {
  it.each(['completed', 'running', 'orphan'])('preserves idle descendant metadata and quiets copied %s tasks on an untruncated cold fork', async (status) => {
    const fx = fixture();
    const child: AgentMeta = { type: 'sub', userLabel: 'Research child', status: 'completed', resultSummary: 'Saved summary', parentAgentId: 'main', labels: { profileName: 'example' } };
    const sourceMeta = { title: 'Source', agents: { main: { type: 'main' }, child } };
    const registerAgent = vi.fn(async () => {});
    const create = vi.fn(async () => {});
    const target = { id: 'idle-fork', dispose: vi.fn(), accessor: accessor([
      [ISessionContext, { sessionId: 'idle-fork' }],
      [ISessionMetadata, { registerAgent, update: async () => {}, drain: async () => {} }],
      [IAgentLifecycleService, { list: () => [], create }],
    ]) } as unknown as ISessionScopeHandle;
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(): Promise<ISessionScopeHandle>;
      announceCreated(): Promise<void>;
      copySessionFiles(): Promise<void>;
    };
    internals.sessions.delete('session-1');
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    const copy = vi.spyOn(internals, 'copySessionFiles').mockResolvedValue();
    const records = [{ type: 'metadata', created_at: 1 }, { type: 'turn.ended', turnId: 0, reason: 'completed', time: 2 }];
    const task = { taskId: 'saved-task', ownerAgentId: 'main', kind: status === 'orphan' ? 'agent' : 'process', agentId: status === 'orphan' ? 'removed-child' : undefined, status: status === 'orphan' ? 'completed' : status, endedAt: status === 'running' ? null : 2 };
    const writes = new Map<string, Uint8Array>();
    Object.assign(fx.service, {
      index: { get: async (id: string) => id === 'session-1' ? { workspaceId: 'workspace-1' } : undefined },
      docs: { get: async (scope: string, key: string) => scope.endsWith('/session-1') && key === 'state.json' ? sourceMeta : undefined },
      appendLogStore: { append: () => {}, flush: async () => {}, read: async function* () { yield* records; }, rewrite: async () => {} },
      hostFs: {
        stat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
        readdir: async (path: string) => path === '/home/workspace-1/idle-fork/agents/main/tasks'
          ? [{ name: 'saved-task.json', isFile: true, isDirectory: false }] : [],
        readBytes: async (path: string) => path.endsWith('saved-task.json') ? new TextEncoder().encode(JSON.stringify(task)) : (() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); })(),
        writeBytes: async (path: string, bytes: Uint8Array) => { writes.set(path, bytes); },
        mkdir: async () => {}, remove: async () => {},
      },
    });
    try {
      await fx.service.fork({ sourceSessionId: 'session-1', newSessionId: target.id });
      expect(registerAgent).toHaveBeenCalledWith('child', { ...child, homedir: '/home/workspace-1/idle-fork/agents/child' });
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'main' }));
      const saved = writes.get('/home/workspace-1/idle-fork/agents/main/tasks/saved-task.json');
      expect(JSON.parse(new TextDecoder().decode(saved))).toMatchObject({ taskId: task.taskId, status: status === 'running' ? 'killed' : 'completed', terminalNotificationSuppressed: true });
    } finally {
      materialize.mockRestore(); announce.mockRestore(); copy.mockRestore();
      await fx.service.dispose();
    }
  });
  it('supports an external-material-only fork without cloning child agents or main task state', async () => {
    const fx = fixture();
    const sourceRecords = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1 },
      {
        type: 'external.activity', activityId: 'op-1', phase: 'started', operationId: 'op-1',
        toolCallId: 'call-1', toolName: 'Read', turnId: 0,
        source: { connectionId: 'conn-1', clientName: 'Example Client', sessionRef: 'session-1', driver: 'external' },
        time: 2,
      },
      {
        type: 'external.text', recordId: 'text-1', turnId: 0, text: 'saved material', kind: 'handoff',
        source: { connectionId: 'conn-1', clientName: 'Example Client', sessionRef: 'session-1', driver: 'external' },
        time: 3,
      },
      { type: 'task.started', info: { taskId: 'task-1', status: 'running' }, time: 4 },
      { type: 'subagent.spawned', subagentId: 'child', parentToolCallId: 'call-1', runInBackground: true, time: 5 },
      {
        type: 'context.append_message', time: 6,
        message: { role: 'user', content: [{ type: 'text', text: 'task notification' }], toolCalls: [], origin: { kind: 'task', taskId: 'task-1' } },
      },
    ];
    const rewrite = vi.fn();
    const createAgent = vi.fn(async () => {});
    const update = vi.fn(async (_patch?: Record<string, unknown>) => {});
    const target = {
      id: 'external-fork',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'external-fork' }],
        [ISessionMetadata, { drain: async () => {}, update }],
        [IAgentLifecycleService, { list: () => [], create: createAgent }],
      ]),
    } as unknown as ISessionScopeHandle;
    const child = {
      id: 'child',
      accessor: accessor([[IAgentActivityView, { state: () => ({ turn: { id: 1 } }) }]]),
    } as unknown as IAgentScopeHandle;
    const source = {
      ...fx.handle,
      accessor: accessor([
        [ISessionMetadata, {
          drain: async () => {},
          read: async () => ({
            title: 'External source',
            agents: { main: { type: 'main' }, child: { type: 'sub', parentAgentId: 'main' } },
            custom: { externalClient: {
              connectionId: 'conn-1', clientName: 'Example Client', sessionRef: 'session-1', driver: 'external',
            } },
          }),
        }],
        [IAgentLifecycleService, { list: () => [child], get: () => undefined }],
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/workspace-1/session-1',
          sessionScope: 'workspace-1/session-1', cwd: '/workspace',
        })],
      ]),
    };
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(opts: { sessionId: string; workDir: string }): Promise<ISessionScopeHandle>;
      announceCreated(event: unknown): Promise<void>;
    };
    internals.sessions.set('session-1', source);
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    Object.assign(fx.service, {
      appendLogStore: { append: vi.fn(), flush: async () => {}, read: async function* () { yield* sourceRecords; }, rewrite },
    });
    try {
      await fx.service.fork({
        sourceSessionId: 'session-1',
        newSessionId: target.id,
        externalMaterialOnly: true,
      });
      expect(createAgent).toHaveBeenCalledOnce();
      expect(createAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'main' }));
      const copied = rewrite.mock.calls[0]![2] as typeof sourceRecords;
      expect(copied).toContainEqual(sourceRecords[1]);
      expect(copied).toContainEqual(sourceRecords[2]);
      expect(copied.some((record) => record.type === 'task.started' || record.type === 'subagent.spawned')).toBe(false);
      expect(copied.some((record) => record.type === 'context.append_message' && record.message?.origin?.kind === 'task')).toBe(false);
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        custom: {
          forked_from: expect.objectContaining({
            sessionId: 'session-1',
            title: 'External source',
            seed: 'verbatim',
          }),
        },
      }), { allowReservedGroupWrite: false });
      expect((update.mock.calls[0]?.[0] as { custom?: Record<string, unknown> } | undefined)?.custom?.['externalClient']).toBeUndefined();
    } finally {
      materialize.mockRestore();
      announce.mockRestore();
      await fx.service.dispose();
    }
  });

  it.each(['full', 'turn-boundary', 'child'] as const)('does not inherit schedules during a %s fork or change existing tasks', async (kind) => {
    const fx = fixture();
    const original = { id: '1234abcd', cron: '0 9 * * *', prompt: 'Original reminder', createdAt: 1, recurring: true, paused: false, lastFiredAt: 2, tags: { sessionId: 'session-1' } };
    const existingCopy = { ...original, id: '2345bcde', tags: { sessionId: 'existing-fork' } };
    const tasks = new Map([[original.id, structuredClone(original)], [existingCopy.id, structuredClone(existingCopy)]]);
    const before = structuredClone([...tasks.values()]);
    const list = vi.fn(async () => [...tasks.values()]);
    const save = vi.fn(async (_workspaceId: string, task: typeof original) => { tasks.set(task.id, task); });
    const removeTask = vi.fn(async (_workspaceId: string, id: string) => { tasks.delete(id); });
    const records = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1 },
      { type: 'cron.add', task: original, time: 2 },
      { type: 'cron.cursor', id: original.id, lastFiredAt: 2, time: 3 },
      { type: 'cron.delete', ids: ['removed-task'], time: 4 },
      { type: 'cron.fired', origin: { kind: 'cron_job', jobId: original.id, cron: original.cron, recurring: true, coalescedCount: 1, stale: false }, prompt: 'Historical reminder', time: 5 },
      { type: 'context.append_message', time: 6, message: { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'First turn' }], toolCalls: [], origin: { kind: 'user' } } },
      { type: 'context.append_message', time: 7, message: { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'First reply' }], toolCalls: [] } },
      { type: 'context.append_message', time: 8, message: { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'Second turn' }], toolCalls: [], origin: { kind: 'user' } } },
    ];
    const sourceRecords = structuredClone(records);
    const rewrite = vi.fn();
    const update = vi.fn(async () => {});
    const createAgent = vi.fn(async () => {});
    const target = {
      id: 'new-fork',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'new-fork' }],
        [ISessionMetadata, { drain: async () => {}, update }],
        [IAgentLifecycleService, { list: () => [], create: createAgent }],
      ]),
    } as unknown as ISessionScopeHandle;
    const source = {
      ...fx.handle,
      accessor: accessor([
        [ISessionMetadata, { drain: async () => {}, read: async () => ({ title: 'Source', agents: { main: {} } }) }],
        [IAgentLifecycleService, { list: () => [], get: () => undefined }],
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/workspace-1/session-1',
          sessionScope: 'workspace-1/session-1', cwd: '/workspace',
        })],
      ]),
    };
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(opts: { sessionId: string; workDir: string }): Promise<ISessionScopeHandle>;
      announceCreated(event: unknown): Promise<void>;
    };
    internals.sessions.set('session-1', source);
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    Object.assign(fx.service, {
      cronStore: { list, save, delete: removeTask },
      appendLogStore: { append: vi.fn(), flush: async () => {}, read: async function* () { yield* records; }, rewrite },
    });
    try {
      const result = kind === 'child'
        ? await fx.service.createChild({ sourceSessionId: 'session-1', newSessionId: target.id })
        : await fx.service.fork({ sourceSessionId: 'session-1', newSessionId: target.id, turnIndex: kind === 'turn-boundary' ? 0 : undefined });
      expect(result).toBe(target);
      expect(materialize).toHaveBeenCalledWith({ sessionId: target.id, workDir: '/workspace' });
      expect(createAgent).toHaveBeenCalledOnce();
      if (kind !== 'child') expect(createAgent).toHaveBeenCalledWith(expect.objectContaining({ copiedIdentity: true }));
      expect(announce).toHaveBeenCalledOnce();
      expect(save).not.toHaveBeenCalled();
      expect(removeTask).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect([...tasks.values()]).toEqual(before);
      expect([...tasks.values()].filter((task) => task.tags.sessionId === target.id)).toEqual([]);
      const copied = rewrite.mock.calls[0]![2] as typeof records;
      expect(copied.filter((record) => ['cron.add', 'cron.cursor', 'cron.delete'].includes(record.type))).toEqual([]);
      expect(copied).toContainEqual(records[4]);
      expect(copied).toContainEqual(records[5]);
      expect(copied).toContainEqual(records[6]);
      expect(copied.some((record) => record.type === 'context.append_message' && record.message?.id === 'user-2')).toBe(kind !== 'turn-boundary');
      expect(copied.at(-1)?.type).toBe('forked');
      expect(records).toEqual(sourceRecords);
    } finally {
      materialize.mockRestore();
      announce.mockRestore();
      await fx.service.dispose();
    }
  });
});

describe('SessionLifecycleService active-turn fork', () => {
  it('forks a session with active main and subagent turns at settled boundaries without repairing live journals', async () => {
    const fx = fixture();
    const mainRecords = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1 },
      { type: 'profile.bind', profile: 'agent', time: 2 },
      { type: 'tools.set_active_tools', tools: ['Read'], time: 3 },
      { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, time: 4 },
      {
        type: 'context.append_message',
        time: 5,
        message: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'First turn' }], toolCalls: [], origin: { kind: 'user' } },
      },
      {
        type: 'context.append_message',
        time: 6,
        message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'First reply' }], toolCalls: [] },
      },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 7 },
      { type: 'prompt.submitted', id: 'p2', time: 8 },
      { type: 'turn.prompt', turnId: 2, origin: { kind: 'user' }, time: 9 },
      {
        type: 'context.append_message',
        time: 10,
        message: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Active turn' }], toolCalls: [], origin: { kind: 'user' } },
      },
      { type: 'task.started', info: { taskId: 'task-sub', kind: 'agent', agentId: 'child-1', status: 'running' }, time: 11 },
      { type: 'subagent.spawned', subagentId: 'child-1', taskId: 'task-sub', parentAgentId: 'main', time: 12 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 2, stepIndex: 0 }, time: 13 },
    ];
    const childRecords = [
      { type: 'metadata', protocol_version: '1.5', created_at: 11 },
      { type: 'profile.bind', profile: 'worker', time: 12 },
      { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, time: 13 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, stepIndex: 0 }, time: 14 },
    ];
    const rewrite = vi.fn();
    const registerAgent = vi.fn(async () => {});
    const update = vi.fn(async () => {});
    const createAgent = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    const target = {
      id: 'active-fork',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'active-fork' }],
        [ISessionMetadata, { drain: async () => {}, registerAgent, update }],
        [IAgentLifecycleService, { list: () => [], create: createAgent }],
      ]),
    } as unknown as ISessionScopeHandle;
    const liveMain = {
      id: 'main',
      accessor: accessor([
        [IAgentActivityView, { state: () => ({ turn: { id: 2 } }) }],
        [IAgentLoopService, { tryAcquireQuiescence: () => ({ dispose: () => {} }) }],
        [IEventDispatcher, { flush: async () => {} }],
      ]),
    } as unknown as IAgentScopeHandle;
    const liveChild = {
      id: 'child-1',
      accessor: accessor([
        [IAgentActivityView, { state: () => ({ turn: { id: 1 } }) }],
        [IAgentLoopService, { tryAcquireQuiescence: () => ({ dispose: () => {} }) }],
        [IEventDispatcher, { flush: async () => {} }],
      ]),
    } as unknown as IAgentScopeHandle;
    const source = {
      ...fx.handle,
      accessor: accessor([
        [ISessionMetadata, {
          drain: async () => {},
          read: async () => ({
            title: 'Running source',
            lastPrompt: 'Active turn',
            lastTurnReason: 'completed',
            agents: {
              main: { type: 'main' },
              'child-1': {
                type: 'sub',
                parentAgentId: 'main',
                delegator: { kind: 'agent', agentId: 'main' },
                taskId: 'task-sub',
                labels: { parentAgentId: 'main', profileName: 'worker' },
              },
            },
          }),
        }],
        [IAgentLifecycleService, {
          list: () => [liveMain, liveChild],
          get: (id: string) => (id === 'main' ? liveMain : id === 'child-1' ? liveChild : undefined),
        }],
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/workspace-1/session-1',
          sessionScope: 'workspace-1/session-1', cwd: '/workspace',
        })],
      ]),
    };
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(opts: { sessionId: string; workDir: string }): Promise<ISessionScopeHandle>;
      announceCreated(event: unknown): Promise<void>;
    };
    internals.sessions.set('session-1', source);
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    Object.assign(fx.service, {
      hostFs: {
        readdir: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
        readBytes: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
        writeBytes: async () => {},
        mkdir: async () => {},
        remove,
        stat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      },
      appendLogStore: {
        append: vi.fn(),
        flush: async () => {},
        read: async function* (scope: string, _key: string, opts?: { onTruncate?: (info: { byteOffset: number; droppedBytes: number }) => void }) {
          opts?.onTruncate?.({ byteOffset: 64, droppedBytes: 12 });
          if (scope.endsWith('/agents/main')) yield* mainRecords;
          else yield* childRecords;
        },
        rewrite,
      },
    });
    try {
      const forked = await fx.service.fork({
        sourceSessionId: 'session-1',
        newSessionId: target.id,
      });
      expect(forked).toBe(target);
      expect(rewrite).toHaveBeenCalledTimes(2);
      expect(rewrite.mock.calls.every(([scope]) => String(scope).includes(target.id))).toBe(true);
      const forkedMain = rewrite.mock.calls.find(([scope]) => String(scope).endsWith('/agents/main'))![2] as Array<Record<string, unknown>>;
      expect(forkedMain.some((record) => record['type'] === 'profile.bind')).toBe(true);
      expect(forkedMain.some((record) => record['type'] === 'tools.set_active_tools')).toBe(true);
      expect(forkedMain.some((record) => String(record['type']).startsWith('prompt.'))).toBe(false);
      expect(forkedMain.some((record) => record['type'] === 'context.append_loop_event')).toBe(false);
      expect(forkedMain.some((record) => record['type'] === 'turn.ended' && record['turnId'] === 2 && record['reason'] === 'cancelled')).toBe(true);
      expect(forkedMain.some((record) => record['type'] === 'task.terminated')).toBe(true);
      expect(forkedMain.some((record) => record['type'] === 'subagent.failed' && record['subagentId'] === 'child-1')).toBe(true);
      expect(forkedMain.at(-1)?.['type']).toBe('forked');
      expect(registerAgent).toHaveBeenCalledWith('child-1', expect.objectContaining({
        status: 'cancelled',
        parentAgentId: 'main',
      }));
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        forkedFrom: 'session-1',
        lastTurnReason: 'cancelled',
      }), { allowReservedGroupWrite: false });
      expect(remove).toHaveBeenCalled();
    } finally {
      materialize.mockRestore();
      announce.mockRestore();
      await fx.service.dispose();
    }
  });

  it('preserves open-tail user boundary when forking throughUserMessage while a later turn is active', async () => {
    const fx = fixture();
    const mainRecords = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1 },
      { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, time: 2 },
      {
        type: 'context.append_message',
        time: 3,
        message: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Turn one user' }], toolCalls: [], origin: { kind: 'user' } },
      },
      {
        type: 'context.append_message',
        time: 4,
        message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Turn one reply' }], toolCalls: [] },
      },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 5 },
      { type: 'turn.prompt', turnId: 2, origin: { kind: 'user' }, time: 6 },
      {
        type: 'context.append_message',
        time: 7,
        message: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Turn two running' }], toolCalls: [], origin: { kind: 'user' } },
      },
    ];
    const rewrite = vi.fn();
    const update = vi.fn(async () => {});
    const target = {
      id: 'open-tail-fork',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'open-tail-fork' }],
        [ISessionMetadata, { drain: async () => {}, registerAgent: async () => {}, update }],
        [IAgentLifecycleService, { list: () => [], create: async () => {} }],
      ]),
    } as unknown as ISessionScopeHandle;
    const liveMain = {
      id: 'main',
      accessor: accessor([
        [IAgentActivityView, { state: () => ({ turn: { id: 2 } }) }],
        [IAgentLoopService, { tryAcquireQuiescence: () => ({ dispose: () => {} }) }],
        [IEventDispatcher, { flush: async () => {} }],
      ]),
    } as unknown as IAgentScopeHandle;
    const source = {
      ...fx.handle,
      accessor: accessor([
        [ISessionMetadata, {
          drain: async () => {},
          read: async () => ({ title: 'Source', agents: { main: { type: 'main' } } }),
        }],
        [IAgentLifecycleService, { list: () => [liveMain], get: () => liveMain }],
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/workspace-1/session-1',
          sessionScope: 'workspace-1/session-1', cwd: '/workspace',
        })],
      ]),
    };
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(opts: { sessionId: string; workDir: string }): Promise<ISessionScopeHandle>;
      announceCreated(event: unknown): Promise<void>;
    };
    internals.sessions.set('session-1', source);
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    Object.assign(fx.service, {
      appendLogStore: { append: vi.fn(), flush: async () => {}, read: async function* () { yield* mainRecords; }, rewrite },
    });
    try {
      await fx.service.fork({
        sourceSessionId: 'session-1',
        newSessionId: target.id,
        turnIndex: 0,
        throughUserMessage: true,
      });
      const copied = rewrite.mock.calls[0]![2] as Array<Record<string, unknown>>;
      expect(copied.some((record) => record['type'] === 'turn.ended')).toBe(false);
      expect(copied.some((record) => record['type'] === 'context.append_message' && (record['message'] as { id?: string })?.id === 'u1')).toBe(true);
      expect(copied.some((record) => record['type'] === 'context.append_message' && (record['message'] as { id?: string })?.id === 'a1')).toBe(false);
    } finally {
      materialize.mockRestore();
      announce.mockRestore();
      await fx.service.dispose();
    }
  });

  it('normalizes and isolates a live session that transitions from idle to running mid-fork during metadata.drain()', async () => {
    const fx = fixture();
    const mainRecords: Array<Record<string, unknown>> = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1 },
      { type: 'profile.bind', profile: 'agent', time: 2 },
      {
        type: 'executor.session.updated',
        executorId: 'codex',
        descriptorRevision: 'r1',
        sessionEpoch: 1,
        sessionRef: { executorId: 'codex', version: 1, ref: { threadId: 'live-thread-9' } },
        time: 3,
      },
      {
        type: 'cron.fired',
        origin: { kind: 'cron_job', jobId: 'job-1', cron: '0 9 * * *', recurring: true, coalescedCount: 1, stale: false },
        prompt: 'Scheduled check',
        time: 4,
      },
      { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, time: 5 },
      {
        type: 'context.append_message',
        time: 6,
        message: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'First turn' }], toolCalls: [], origin: { kind: 'user' } },
      },
      {
        type: 'context.append_message',
        time: 7,
        message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'First reply' }], toolCalls: [] },
      },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 8 },
    ];
    let currentTurn: { id: number } | undefined;
    const rewrite = vi.fn();
    const update = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    const target = {
      id: 'mid-fork',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'mid-fork' }],
        [ISessionMetadata, { drain: async () => {}, registerAgent: async () => {}, update }],
        [IAgentLifecycleService, { list: () => [], create: async () => {} }],
      ]),
    } as unknown as ISessionScopeHandle;
    const liveMain = {
      id: 'main',
      accessor: accessor([
        [IAgentActivityView, { state: () => ({ turn: currentTurn }) }],
        [IAgentLoopService, { tryAcquireQuiescence: () => ({ dispose: () => {} }) }],
        [IEventDispatcher, { flush: async () => {} }],
      ]),
    } as unknown as IAgentScopeHandle;
    const source = {
      ...fx.handle,
      accessor: accessor([
        [ISessionMetadata, {
          drain: async () => {
            currentTurn = { id: 2 };
            mainRecords.push(
              { type: 'prompt.submitted', id: 'p-mid', time: 9 },
              { type: 'turn.prompt', turnId: 2, origin: { kind: 'user' }, time: 10 },
              {
                type: 'context.append_message',
                time: 11,
                message: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Mid-fork turn' }], toolCalls: [], origin: { kind: 'user' } },
              },
              { type: 'task.started', info: { taskId: 'bash-mid-1', kind: 'process', status: 'running', startedAt: 12 }, time: 12 },
              { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 2, stepIndex: 0 }, time: 13 },
            );
          },
          read: async () => ({
            title: 'Idle at entry',
            lastPrompt: 'Mid-fork turn',
            lastTurnReason: 'completed',
            agents: { main: { type: 'main' } },
          }),
        }],
        [IAgentLifecycleService, { list: () => [liveMain], get: () => liveMain }],
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/workspace-1/session-1',
          sessionScope: 'workspace-1/session-1', cwd: '/workspace',
        })],
      ]),
    };
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(opts: { sessionId: string; workDir: string }): Promise<ISessionScopeHandle>;
      announceCreated(event: unknown): Promise<void>;
    };
    internals.sessions.set('session-1', source);
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    Object.assign(fx.service, {
      hostFs: {
        readdir: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
        mkdir: async () => {},
        readBytes: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
        writeBytes: async () => {},
        remove,
        stat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      },
      appendLogStore: {
        append: vi.fn(),
        flush: async () => {},
        read: async function* (
          _scope: string,
          _key: string,
          options?: { onTruncate?: (info: { lineNumber: number; reason: 'corrupted' | 'truncated' }) => void },
        ) {
          options?.onTruncate?.({ lineNumber: mainRecords.length, reason: 'truncated' });
          yield* mainRecords;
        },
        rewrite,
      },
    });
    try {
      await fx.service.fork({ sourceSessionId: 'session-1', newSessionId: target.id });
      expect(rewrite).toHaveBeenCalledTimes(1);
      expect(rewrite.mock.calls[0]![0]).toBe('workspace-1/mid-fork/agents/main');
      const copied = rewrite.mock.calls[0]![2] as Array<Record<string, unknown>>;
      expect(copied.some((record) => record['type'] === 'cron.fired')).toBe(true);
      expect(copied.some((record) => record['type'] === 'prompt.submitted')).toBe(false);
      expect(copied.some((record) => record['type'] === 'context.append_loop_event')).toBe(false);
      expect(copied.some((record) =>
        record['type'] === 'context.append_message' && (record['message'] as { id?: string })?.id === 'a1',
      )).toBe(true);
      expect(copied.some((record) =>
        record['type'] === 'turn.ended' && record['turnId'] === 2 && record['reason'] === 'cancelled',
      )).toBe(true);
      expect(copied.some((record) => {
        if (record['type'] !== 'task.terminated') return false;
        const info = record['info'] as Record<string, unknown> | undefined;
        return info?.['taskId'] === 'bash-mid-1' && info['status'] === 'killed';
      })).toBe(true);
      expect(copied.find((record) => record['type'] === 'executor.session.updated')).toMatchObject({
        sessionRef: { executorId: 'codex', version: 1, ref: { copiedIdentity: true } },
      });
      expect(JSON.stringify(copied)).not.toContain('live-thread-9');
      expect(remove).toHaveBeenCalledWith('/home/workspace-1/mid-fork/agents/main/tasks');
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ lastTurnReason: 'cancelled' }),
        { allowReservedGroupWrite: false },
      );
    } finally {
      materialize.mockRestore();
      announce.mockRestore();
      await fx.service.dispose();
    }
  });

  it('detaches non-ACP executor session identity even when a live source starts a turn during readPromotedTaskDocuments', async () => {
    const fx = fixture();
    const settledRecords: Array<Record<string, unknown>> = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1 },
      {
        type: 'executor.session.updated',
        time: 2,
        executorId: 'codex',
        sessionRef: { executorId: 'codex', version: 1, ref: { threadId: 'live-thread-9' } },
      },
      { type: 'turn.started', turnId: 1, time: 3 },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 4 },
    ];
    let currentTurn: { id: number } | undefined;
    const rewrite = vi.fn();
    const update = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    const target = {
      id: 'late-fork',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'late-fork' }],
        [ISessionMetadata, { drain: async () => {}, registerAgent: async () => {}, update }],
        [IAgentLifecycleService, { list: () => [], create: async () => {} }],
      ]),
    } as unknown as ISessionScopeHandle;
    const liveMain = {
      id: 'main',
      accessor: accessor([
        [IAgentActivityView, { state: () => ({ turn: currentTurn }) }],
        [IAgentLoopService, { tryAcquireQuiescence: () => ({ dispose: () => {} }) }],
        [IEventDispatcher, { flush: async () => {} }],
      ]),
    } as unknown as IAgentScopeHandle;
    const source = {
      ...fx.handle,
      accessor: accessor([
        [ISessionMetadata, {
          drain: async () => {},
          read: async () => ({
            title: 'Live Late Turn',
            lastTurnReason: 'completed',
            agents: { main: { type: 'main', executor: 'codex' } },
          }),
        }],
        [IAgentLifecycleService, { list: () => [liveMain], get: () => liveMain }],
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/workspace-1/session-1',
          sessionScope: 'workspace-1/session-1', cwd: '/workspace',
        })],
      ]),
    };
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(opts: { sessionId: string; workDir: string }): Promise<ISessionScopeHandle>;
      announceCreated(event: unknown): Promise<void>;
    };
    internals.sessions.set('session-1', source);
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    Object.assign(fx.service, {
      hostFs: {
        readdir: async (dir: string) => {
          if (dir.endsWith('/agents/main/tasks')) {
            currentTurn = { id: 2 };
          }
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
        mkdir: async () => {},
        readBytes: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
        writeBytes: async () => {},
        remove,
        stat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      },
      appendLogStore: {
        append: vi.fn(),
        flush: async () => {},
        read: async function* () {
          yield* settledRecords;
        },
        rewrite,
      },
    });
    try {
      await fx.service.fork({ sourceSessionId: 'session-1', newSessionId: target.id });
      const copied = rewrite.mock.calls[0]![2] as Array<Record<string, unknown>>;
      expect(copied.find((record) => record['type'] === 'executor.session.updated')).toMatchObject({
        sessionRef: { executorId: 'codex', version: 1, ref: { copiedIdentity: true } },
      });
      expect(JSON.stringify(copied)).not.toContain('live-thread-9');
    } finally {
      materialize.mockRestore();
      announce.mockRestore();
      await fx.service.dispose();
    }
  });

  it('freezes source prompt admission across fork wire snapshot and releases quiescence afterward', async () => {
    const fx = fixture();
    const settledRecords: Array<Record<string, unknown>> = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1 },
      { type: 'turn.started', turnId: 1, time: 2 },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 3 },
    ];
    let quiescenceHeld = false;
    let releaseReadGate: () => void = () => {};
    let resolveRead: () => void = () => {};
    const readEntered = new Promise<void>((resolve) => {
      resolveRead = resolve;
    });
    const origGate = new Promise<void>((resolveGate) => {
      releaseReadGate = resolveGate;
    });
    const events: string[] = [];
    const tryAcquireQuiescence = vi.fn((options?: { readonly pendingSteps?: string }) => {
      expect(options).toEqual({ pendingSteps: 'preserve' });
      if (quiescenceHeld) return undefined;
      quiescenceHeld = true;
      events.push('acquire');
      return {
        dispose: () => {
          if (quiescenceHeld) {
            quiescenceHeld = false;
            events.push('release');
          }
        },
      };
    });
    const rewrite = vi.fn(async () => {
      expect(quiescenceHeld).toBe(false);
      events.push('rewrite');
    });
    const target = {
      id: 'frozen-fork',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'frozen-fork' }],
        [ISessionMetadata, { drain: async () => {}, registerAgent: async () => {}, update: async () => {} }],
        [IAgentLifecycleService, { list: () => [], create: async () => {} }],
      ]),
    } as unknown as ISessionScopeHandle;
    const liveMain = {
      id: 'main',
      accessor: accessor([
        [IAgentActivityView, { state: () => ({ turn: undefined }) }],
        [IAgentLoopService, { tryAcquireQuiescence }],
        [IEventDispatcher, { flush: async () => {} }],
      ]),
    } as unknown as IAgentScopeHandle;
    const source = {
      ...fx.handle,
      accessor: accessor([
        [ISessionMetadata, {
          drain: async () => {
            expect(quiescenceHeld).toBe(true);
            events.push('drain');
          },
          read: async () => ({ title: 'Frozen source', agents: { main: { type: 'main' } } }),
        }],
        [IAgentLifecycleService, { list: () => [liveMain], get: () => liveMain }],
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/workspace-1/session-1',
          sessionScope: 'workspace-1/session-1', cwd: '/workspace',
        })],
      ]),
    };
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(opts: { sessionId: string; workDir: string }): Promise<ISessionScopeHandle>;
      announceCreated(event: unknown): Promise<void>;
    };
    internals.sessions.set('session-1', source);
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    let readCalls = 0;
    Object.assign(fx.service, {
      appendLogStore: {
        append: vi.fn(),
        flush: async () => {},
        read: async function* () {
          readCalls += 1;
          if (readCalls === 1) {
            resolveRead();
            await origGate;
          }
          yield* settledRecords;
        },
        rewrite,
      },
      readPromotedTaskDocuments: async () => new Map(),
      copySessionFiles: async () => {},
      pruneTruncatedForkFiles: async () => {},
      acquireSessionLock: async () => {},
      releaseSessionLock: async () => {},
      appendSessionIndexEntry: async () => {},
    });

    try {
      const forkPromise = fx.service.fork({ sourceSessionId: 'session-1', newSessionId: target.id });
      await readEntered;
      expect(quiescenceHeld).toBe(true);
      expect(liveMain.accessor.get(IAgentLoopService).tryAcquireQuiescence({ pendingSteps: 'preserve' })).toBeUndefined();
      releaseReadGate();
      await forkPromise;
      expect(quiescenceHeld).toBe(false);
      expect(events).toEqual(['acquire', 'drain', 'release', 'rewrite']);
      const afterFork = liveMain.accessor.get(IAgentLoopService).tryAcquireQuiescence({ pendingSteps: 'preserve' });
      expect(afterFork).toBeDefined();
      await afterFork?.dispose();
    } finally {
      releaseReadGate();
      materialize.mockRestore();
      announce.mockRestore();
      await fx.service.dispose();
    }
  });
});

describe('SessionLifecycleService subagent promotion', () => {
  const hash = 'c'.repeat(64);
  const parentHash = 'd'.repeat(64);
  const agentMeta: AgentMeta = {
    type: 'sub',
    homedir: '/home/workspace-1/session-1/agents/agent-3',
    delegator: { kind: 'agent', agentId: 'main' },
    userLabel: 'Researcher',
    model: 'model-a',
    labels: {
      parentAgentId: 'main',
      profileName: 'coder',
      agentWorkspaceRoots: JSON.stringify({ workDir: '/repo/feature', additionalDirs: ['/repo/shared'] }),
    },
  };

  function promotionFixture(meta: Record<string, AgentMeta>, sessionScope = 'workspace-1/session-1') {
    const fx = fixture();
    const sourceRecords: Array<Record<string, unknown>> = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1 },
      { type: 'profile.bind', profile: 'coder', time: 2 },
      { type: 'executor.session.updated', sessionRef: { ref: { sessionId: 'remote-1' } }, time: 3 },
      {
        type: 'context.append_message', time: 4,
        message: { id: 'u1', role: 'user', content: [
          { type: 'image_url', imageUrl: { url: `blobref:agent-3:${hash}` } },
          { type: 'image_url', imageUrl: { url: `blobref:main:${parentHash}` } },
        ], toolCalls: [] },
      },
      { type: 'tools.update_store', key: 'todo', value: [{ title: 'ship', status: 'in_progress' }], time: 5 },
      { type: 'tools.update_store', key: 'todo_notes', value: { notes: { findings: 'kept' } }, time: 6 },
      { type: 'subagent.spawned', subagentId: 'agent-9', time: 7 },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 8 },
    ];
    const snapshot = structuredClone(sourceRecords);
    const readScopes: string[] = [];
    const read = vi.fn(async function* (
      scope: string,
      _key: string,
      _options?: { onTruncate?: (info: { lineNumber: number; reason: 'corrupted' | 'truncated'; cause?: unknown }) => void },
    ) {
      readScopes.push(scope);
      yield* sourceRecords;
    });
    const rewrite = vi.fn();
    const createAgent = vi.fn(async () => {});
    const registerAgent = vi.fn(async () => {});
    const update = vi.fn(async () => {});
    const writes: Array<{ scope: string; key: string }> = [];
    const target = {
      id: 'promoted',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'promoted' }],
        [ISessionMetadata, { drain: async () => {}, registerAgent, update }],
        [IAgentLifecycleService, { list: () => [], create: createAgent }],
        [ISessionAgentProfileCatalog, {
          ready: Promise.resolve(),
          get: (name: string) => name === 'coder' ? { name: 'coder', main: true } : undefined,
          getDefault: () => ({ name: 'default', main: true }),
        }],
      ]),
    } as unknown as ISessionScopeHandle;
    const source = {
      ...fx.handle,
      accessor: accessor([
        [ISessionMetadata, { drain: async () => {}, read: async () => ({ title: 'Source', agents: meta }) }],
        [IAgentLifecycleService, { list: () => [], get: () => undefined }],
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: `/home/${sessionScope}`,
          sessionScope, cwd: '/workspace', ephemeral: sessionScope !== 'workspace-1/session-1',
        })],
      ]),
    };
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      materializeSession(opts: { sessionId: string; workDir: string; additionalDirs?: readonly string[] }): Promise<ISessionScopeHandle>;
      announceCreated(event: unknown): Promise<void>;
    };
    internals.sessions.set('session-1', source);
    const materialize = vi.spyOn(internals, 'materializeSession').mockResolvedValue(target);
    const announce = vi.spyOn(internals, 'announceCreated').mockResolvedValue();
    const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
    Object.assign(fx.service, {
      appendLogStore: { append: vi.fn(), flush: async () => {}, read, rewrite },
      hostFs: {
        stat: async (path: string) => {
          if (path.replaceAll('\\', '/') === '/repo/feature') return { isDirectory: true };
          throw missing();
        },
        readdir: async () => { throw missing(); },
        remove: async () => {},
      },
      storage: {
        acquireLock: async () => ({ release: async () => {} }),
        read: async () => new Uint8Array([1]),
        write: async (scope: string, key: string) => { writes.push({ scope, key }); },
        list: async () => [],
      },
      models: { ready: Promise.resolve(), resolveId: (id: string) => id },
    });
    return { fx, sourceRecords, snapshot, read, readScopes, rewrite, createAgent, registerAgent, update, writes, materialize, announce };
  }

  it.each([
    ['merged', { branchSealed: 'true' }, [{ type: 'agent.branch_sealed', sealed: true }]],
    ['open', {}, []],
    ['revived', {}, [{ type: 'agent.branch_sealed', sealed: true }, { type: 'agent.branch_turn_merged', turnId: 0 }, { type: 'agent.branch_sealed', sealed: false }]],
  ] as const)('promotes a %s branch into a standalone main thread without branch execution locks', async (_state, sealLabels, sealRecords) => {
    const p = promotionFixture({ main: { type: 'main' }, 'agent-3': {
      ...agentMeta, userLabel: undefined, displayName: 'BTW', labels: { branch: 'true', toolsLocked: 'true', ...sealLabels },
    } });
    p.sourceRecords[1] = { type: 'profile.bind', profileName: 'coder', time: 2 };
    p.sourceRecords.push(...sealRecords, { type: 'agent.tool_lock_changed', locked: true }, { type: 'branch.base', parentAgentId: 'main' });
    try {
      const source = await p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'agent-3' });
      await p.fx.service.materializePromotion(source, { sourceSessionId: 'session-1', agentId: 'agent-3', newSessionId: 'promoted' });
      expect(p.createAgent).toHaveBeenCalledWith({
        agentId: 'main', copiedIdentity: true, binding: expect.objectContaining({ profile: 'coder' }),
      });
      const copied = p.rewrite.mock.calls[0]![2] as Array<Record<string, unknown>>;
      expect(copied.some((record) => ['agent.branch_sealed', 'agent.branch_turn_merged', 'agent.tool_lock_changed', 'branch.base'].includes(String(record['type'])))).toBe(false);
      expect(copied.some((record) => record['type'] === 'executor.session.updated')).toBe(true);
      expect(p.update).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'BTW', titleKind: 'generated' }),
        { allowReservedGroupWrite: false },
      );
    } finally {
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
    }
  });

  it('settles a revived unmerged descendant branch without fabricating branch_sealed', async () => {
    const p = promotionFixture({
      main: { type: 'main' },
      'agent-3': agentMeta,
      'agent-branch': {
        type: 'sub',
        parentAgentId: 'agent-3',
        forkedFrom: 'agent-3',
        displayName: 'Revived side check',
        labels: { parentAgentId: 'agent-3', branch: 'true', branchSeed: 'fresh' },
      },
    });
    const wiresByScope: Record<string, Array<Record<string, unknown>>> = {
      'workspace-1/session-1/agents/agent-3': p.sourceRecords,
      'workspace-1/session-1/agents/agent-branch': [
        { type: 'metadata', protocol_version: '1.5', created_at: 10 },
        { type: 'branch.base', version: 1, parentAgentId: 'agent-3', seed: 'fresh', inheritedCount: 0, time: 10 },
        { type: 'agent.branch_sealed', sealed: true, time: 11 },
        { type: 'agent.branch_sealed', sealed: false, time: 12 },
        { type: 'turn.ended', turnId: 1, reason: 'completed', time: 13 },
      ],
    };
    p.read.mockImplementation(async function* (scope: string) {
      p.readScopes.push(scope);
      yield* (wiresByScope[scope] ?? []);
    });
    try {
      const source = await p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'agent-3' });
      await p.fx.service.materializePromotion(source, { sourceSessionId: 'session-1', agentId: 'agent-3', newSessionId: 'promoted' });
      const writtenByScope = new Map(
        p.rewrite.mock.calls.map(([scope, , records]) => [scope as string, records as Array<Record<string, unknown>>]),
      );
      const branchWritten = writtenByScope.get('workspace-1/promoted/agents/agent-branch')!;
      const sealRecords = branchWritten.filter((record) => record['type'] === 'agent.branch_sealed');
      expect(sealRecords.at(-1)).toMatchObject({ type: 'agent.branch_sealed', sealed: false });
      const registered = new Map(
        p.registerAgent.mock.calls.map((call) => {
          const [id, meta] = call as unknown as [string, AgentMeta];
          return [id, meta] as const;
        }),
      );
      expect(registered.get('agent-branch')?.labels?.['branchSealed']).toBeUndefined();
      expect(registered.get('agent-branch')?.status).toBe('cancelled');
    } finally {
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
    }
  });

  it('copies a subagent into a new main-agent thread without touching the source', async () => {
    const p = promotionFixture({ main: { type: 'main' }, 'agent-3': agentMeta });
    try {
      const source = await p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'agent-3' });
      expect(source.workDir).toBe('/repo/feature');
      expect(source.sourceMediaDirs).toEqual([
        '/home/workspace-1/session-1/media', '/home/sessions/workspace-1/session-1/media',
      ]);
      const handle = await p.fx.service.materializePromotion(source, { sourceSessionId: 'session-1', agentId: 'agent-3', newSessionId: 'promoted' });
      expect(handle.id).toBe('promoted');
      expect(p.sourceRecords).toEqual(p.snapshot);
      expect(p.materialize).toHaveBeenCalledWith({ sessionId: 'promoted', workDir: '/repo/feature', additionalDirs: ['/repo/shared'] });
      const [scope, , copied] = p.rewrite.mock.calls[0]! as [string, string, Array<Record<string, unknown>>];
      expect(scope).toBe('workspace-1/promoted/agents/main');
      const text = JSON.stringify(copied);
      expect(text).toContain(`blobref:main:${hash}`);
      expect(text).toContain(`blobref:main:${parentHash}`);
      expect(text).not.toContain('blobref:agent-3');
      expect(text).toContain('remote-1');
      expect(copied.map((record) => record['type'])).toContain('subagent.spawned');
      expect(copied).toContainEqual({
        type: 'subagent.failed',
        subagentId: 'agent-9',
        error: 'terminated',
        time: 8,
      });
      expect(copied.map((record) => record['type'])).not.toContain('profile.bind');
      expect(copied.filter((record) => record['type'] === 'tools.update_store').map((record) => record['key'])).toEqual(['todo', 'todo_notes']);
      expect(copied.at(-1)?.['type']).toBe('forked');
      expect(p.writes).toContainEqual({ scope: 'workspace-1/promoted/agents/main/blobs', key: parentHash });
      expect(p.createAgent).toHaveBeenCalledOnce();
      const created = (p.createAgent.mock.calls[0] as unknown as [Record<string, unknown>])[0];
      expect(created).toEqual({
        agentId: 'main',
        copiedIdentity: true,
        binding: { profile: 'coder', model: 'model-a', thinking: undefined, strictThinking: false },
      });
      expect(p.update).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Researcher',
        forkedFrom: 'session-1',
        lastTurnReason: 'completed',
        promotedFrom: expect.objectContaining({ sessionId: 'session-1', agentId: 'agent-3', agentName: 'Researcher', profile: 'coder' }),
      }), { allowReservedGroupWrite: false });
      expect(p.announce).toHaveBeenCalledOnce();
    } finally {
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
    }
  });

  it('copies child, grandchild, and branch subtrees with reparented metadata and settled in-flight state', async () => {
    const childHash = 'e'.repeat(64);
    const grandchildHash = 'f'.repeat(64);
    const p = promotionFixture({
      main: { type: 'main' },
      'agent-3': agentMeta,
      'agent-sibling': {
        type: 'sub',
        delegator: { kind: 'agent', agentId: 'main' },
        labels: { parentAgentId: 'main', profileName: 'worker' },
        status: 'completed',
      },
      'agent-child': {
        type: 'sub',
        homedir: '/home/workspace-1/session-1/agents/agent-child',
        delegator: { kind: 'agent', agentId: 'agent-3' },
        userLabel: 'Worker child',
        model: 'model-b',
        status: 'completed',
        completedAt: 12,
        resultSummary: 'Child finished.',
        labels: { parentAgentId: 'agent-3', profileName: 'worker' },
      },
      'agent-grandchild': {
        type: 'sub',
        homedir: '/home/workspace-1/session-1/agents/agent-grandchild',
        delegator: { kind: 'agent', agentId: 'agent-child' },
        userLabel: 'Explore grandchild',
        model: 'model-c',
        status: 'completed',
        completedAt: 11,
        resultSummary: 'Found files.',
        labels: { parentAgentId: 'agent-child', profileName: 'explore', requestIdentityRootAgent: 'agent-3' },
      },
      'agent-branch': {
        type: 'sub',
        homedir: '/home/workspace-1/session-1/agents/agent-branch',
        delegator: { kind: 'agent', agentId: 'agent-3' },
        forkedFrom: 'agent-3',
        labels: { parentAgentId: 'agent-3', branch: 'true', branchSeed: 'verbatim', branchSealed: 'true' },
        status: 'completed',
        completedAt: 13,
      },
      'agent-running': {
        type: 'sub',
        homedir: '/home/workspace-1/session-1/agents/agent-running',
        delegator: { kind: 'agent', agentId: 'agent-3' },
        labels: { parentAgentId: 'agent-3', profileName: 'worker' },
      },
    });
    const wiresByScope: Record<string, Array<Record<string, unknown>>> = {
      'workspace-1/session-1/agents/agent-3': [
        { type: 'metadata', protocol_version: '1.5', created_at: 1 },
        {
          type: 'subagent.spawned',
          subagentId: 'agent-child',
          taskId: 'subagent-child-11111111',
          parentAgentId: 'agent-3',
          callerAgentId: 'agent-3',
          parentToolCallId: 'tc-1',
          runInBackground: false,
          time: 9,
        },
        {
          type: 'subagent.completed',
          subagentId: 'agent-child',
          taskId: 'subagent-child-11111111',
          resultSummary: 'Child finished.',
          time: 12,
        },
        {
          type: 'subagent.spawned',
          subagentId: 'agent-running',
          taskId: 'subagent-open-22222222',
          parentAgentId: 'agent-3',
          callerAgentId: 'agent-3',
          parentToolCallId: 'tc-2',
          runInBackground: true,
          time: 14,
        },
        { type: 'turn.ended', turnId: 0, reason: 'completed', time: 15 },
      ],
      'workspace-1/session-1/agents/agent-child': [
        { type: 'metadata', protocol_version: '1.5', created_at: 9 },
        { type: 'profile.bind', profile: 'worker', time: 9 },
        {
          type: 'context.append_message',
          time: 10,
          message: {
            id: 'c1',
            role: 'user',
            content: [
              { type: 'image_url', imageUrl: { url: `blobref:agent-3:${hash}` } },
              { type: 'image_url', imageUrl: { url: `blobref:agent-child:${childHash}` } },
              { type: 'image_url', imageUrl: { url: `blobref:main:${parentHash}` } },
            ],
            toolCalls: [],
          },
        },
        {
          type: 'usage.record',
          model: 'model-b',
          agentId: 'agent-child',
          parentAgentId: 'agent-3',
          usage: { inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 },
          time: 11,
        },
        { type: 'turn.ended', turnId: 0, reason: 'completed', time: 12 },
      ],
      'workspace-1/session-1/agents/agent-grandchild': [
        { type: 'metadata', protocol_version: '1.5', created_at: 10 },
        {
          type: 'context.append_message',
          time: 10,
          message: {
            id: 'gc1',
            role: 'user',
            content: [{ type: 'image_url', imageUrl: { url: `blobref:agent-grandchild:${grandchildHash}` } }],
            toolCalls: [],
          },
        },
        { type: 'turn.ended', turnId: 0, reason: 'completed', time: 11 },
      ],
      'workspace-1/session-1/agents/agent-branch': [
        { type: 'metadata', protocol_version: '1.5', created_at: 12 },
        { type: 'branch.base', version: 1, parentAgentId: 'agent-3', seed: 'verbatim', inheritedCount: 1, time: 12 },
        { type: 'agent.branch_sealed', sealed: true, time: 13 },
      ],
      'workspace-1/session-1/agents/agent-running': [
        { type: 'metadata', protocol_version: '1.5', created_at: 14 },
        { type: 'turn.prompt', turnId: 0, input: [{ type: 'text', text: 'still running' }], origin: { kind: 'user' }, time: 14 },
        {
          type: 'context.append_loop_event',
          time: 15,
          event: { type: 'step.begin', uuid: 's-open', turnId: '0', step: 1 },
        },
      ],
    };
    p.read.mockImplementation(async function* (scope: string) {
      p.readScopes.push(scope);
      yield* (wiresByScope[scope] ?? []);
    });
    try {
      const source = await p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'agent-3' });
      expect(source.descendants?.map((item) => ({ id: item.agentId, parent: item.parentAgentId }))).toEqual([
        { id: 'agent-child', parent: 'main' },
        { id: 'agent-branch', parent: 'main' },
        { id: 'agent-running', parent: 'main' },
        { id: 'agent-grandchild', parent: 'agent-child' },
      ]);
      await p.fx.service.materializePromotion(source, {
        sourceSessionId: 'session-1',
        agentId: 'agent-3',
        newSessionId: 'promoted',
      });
      const writtenByScope = new Map(
        p.rewrite.mock.calls.map(([scope, , records]) => [scope as string, records as Array<Record<string, unknown>>]),
      );
      expect([...writtenByScope.keys()]).toEqual([
        'workspace-1/promoted/agents/main',
        'workspace-1/promoted/agents/agent-child',
        'workspace-1/promoted/agents/agent-branch',
        'workspace-1/promoted/agents/agent-running',
        'workspace-1/promoted/agents/agent-grandchild',
      ]);
      const mainWritten = writtenByScope.get('workspace-1/promoted/agents/main')!;
      expect(mainWritten).toContainEqual(expect.objectContaining({
        type: 'subagent.spawned',
        subagentId: 'agent-child',
        parentAgentId: 'main',
        callerAgentId: 'main',
      }));
      expect(mainWritten).toContainEqual({
        type: 'subagent.failed',
        subagentId: 'agent-running',
        taskId: 'subagent-open-22222222',
        error: 'terminated',
        time: 15,
      });

      const childWrittenText = JSON.stringify(writtenByScope.get('workspace-1/promoted/agents/agent-child'));
      expect(childWrittenText).toContain(`blobref:main:${hash}`);
      expect(childWrittenText).toContain(`blobref:agent-child:${childHash}`);
      expect(childWrittenText).toContain(`blobref:agent-child:${parentHash}`);
      expect(p.writes).toContainEqual({ scope: 'workspace-1/promoted/agents/agent-child/blobs', key: parentHash });

      const runningWritten = writtenByScope.get('workspace-1/promoted/agents/agent-running')!;
      expect(runningWritten).toContainEqual(expect.objectContaining({
        type: 'turn.ended',
        turnId: 0,
        reason: 'cancelled',
      }));

      const registered = new Map(
        p.registerAgent.mock.calls.map((call) => {
          const [id, meta] = call as unknown as [string, AgentMeta];
          return [id, meta] as const;
        }),
      );
      expect(registered.get('agent-child')).toMatchObject({
        parentAgentId: 'main',
        delegator: { kind: 'agent', agentId: 'main' },
        status: 'completed',
        resultSummary: 'Child finished.',
      });
      expect(registered.get('agent-grandchild')).toMatchObject({
        parentAgentId: 'agent-child',
        delegator: { kind: 'agent', agentId: 'agent-child' },
        status: 'completed',
        labels: expect.objectContaining({ parentAgentId: 'agent-child', requestIdentityRootAgent: 'main' }),
      });
      expect(registered.get('agent-branch')).toMatchObject({
        parentAgentId: 'main',
        forkedFrom: 'main',
        status: 'completed',
        labels: expect.objectContaining({ branch: 'true', branchSealed: 'true', parentAgentId: 'main' }),
      });
      expect(registered.get('agent-running')).toMatchObject({
        parentAgentId: 'main',
        delegator: { kind: 'agent', agentId: 'main' },
        status: 'cancelled',
      });
      expect(p.update).toHaveBeenCalledWith(expect.objectContaining({
        usage: {
          total: { inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 },
          byModel: { 'model-b': { inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 } },
          wireComplete: true,
        },
      }), { allowReservedGroupWrite: false });
    } finally {
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
    }
  });

  it('uses the live ephemeral scope and keeps a readable prefix without repairing the source', async () => {
    const p = promotionFixture({ main: { type: 'main' }, 'agent-3': agentMeta }, 'ephemeral/session-1');
    p.read.mockImplementation(async function* (scope, _key, options) {
      p.readScopes.push(scope);
      options?.onTruncate?.({ lineNumber: 2, reason: 'truncated' });
      yield p.sourceRecords[0]!;
    });
    try {
      const source = await p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'agent-3' });
      expect(source.sourceSessionScope).toBe('ephemeral/session-1');
      expect(source.sourceSessionDir).toBe('/home/ephemeral/session-1');
      expect(source.records).toEqual([p.sourceRecords[0]]);
      expect(p.readScopes).toEqual(['ephemeral/session-1/agents/agent-3']);
      expect(p.rewrite).not.toHaveBeenCalled();
      expect(p.sourceRecords).toEqual(p.snapshot);
    } finally {
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
    }
  });

  it('refuses the main agent and externally delegated agents', async () => {
    const p = promotionFixture({
      main: { type: 'main' },
      external: { type: 'sub', delegator: { kind: 'external', delegationId: 'd-1' } },
    });
    try {
      await expect(p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'main' }))
        .rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
      await expect(p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'external' }))
        .rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
      await expect(p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'ghost' }))
        .rejects.toMatchObject({ code: ErrorCodes.AGENT_NOT_FOUND });
      expect(p.rewrite).not.toHaveBeenCalled();
    } finally {
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
    }
  });

  it('materializes state.json before writing promoted wires, strips /btw reminders, and preserves external executor model', async () => {
    const events: string[] = [];
    const p = promotionFixture({
      main: { type: 'main' },
      'agent-3': {
        ...agentMeta,
        executor: 'codex',
        model: 'external-opaque-model-v9',
        thinkingEffort: 'high',
        labels: {
          parentAgentId: 'main',
          profileName: 'codex-main',
          branch: 'true',
          toolsLocked: 'true',
        },
      },
    });
    p.sourceRecords.push(
      {
        type: 'context.append_message',
        time: 9,
        message: {
          id: 'btw-reminder',
          role: 'user',
          content: [{ type: 'text', text: 'Tool calls are disabled for side questions.' }],
          toolCalls: [],
          origin: { kind: 'injection', variant: 'btw' },
        },
      },
      {
        type: 'context.append_message',
        time: 10,
        message: {
          id: 'other-reminder',
          role: 'user',
          content: [{ type: 'text', text: 'Keep non-btw injection.' }],
          toolCalls: [],
          origin: { kind: 'injection', variant: 'agents_md' },
        },
      },
    );
    const originalMaterialize = p.materialize.getMockImplementation();
    const createPromotedMain = vi.fn(async () => ({
      id: 'main',
      accessor: accessor([
        [IAgentProfileService, { data: () => ({ executorId: 'codex', executorDescriptorRevision: 'r1' }) }],
        [IEventDispatcher, { dispatch: async () => {} }],
      ]),
    }));
    const targetWithExternalCatalog = {
      id: 'promoted',
      dispose: vi.fn(),
      accessor: accessor([
        [ISessionContext, { sessionId: 'promoted' }],
        [ISessionMetadata, { drain: async () => {}, registerAgent: p.registerAgent, update: p.update }],
        [IAgentLifecycleService, { list: () => [], create: createPromotedMain }],
        [ISessionAgentProfileCatalog, {
          ready: Promise.resolve(),
          get: (name: string) => name === 'codex-main' ? { name: 'codex-main', main: true, executor: 'codex' } : undefined,
          getDefault: () => ({ name: 'default', main: true }),
        }],
      ]),
    } as unknown as ISessionScopeHandle;
    p.materialize.mockImplementation(async () => {
      events.push('materialize');
      return targetWithExternalCatalog;
    });
    p.rewrite.mockImplementation(async (scope: string) => {
      events.push(`rewrite:${scope}`);
    });
    p.update.mockImplementation(async () => {
      events.push('meta.update');
    });
    p.announce.mockImplementation(async () => {
      events.push('announce');
    });
    const stagingState = new Set<string>();
    Object.assign(p.fx.service, {
      models: { ready: Promise.resolve(), resolveId: () => undefined },
      storage: {
        acquireLock: async () => ({ release: async () => {} }),
        read: async () => new Uint8Array([1]),
        write: async (scope: string, key: string) => {
          p.writes.push({ scope, key });
          if (key === SESSION_STAGING_MARKER_KEY) {
            stagingState.add(`${scope}/${key}`);
            events.push(`stage.begin:${scope}`);
          }
        },
        delete: async (scope: string, key: string) => {
          if (key === SESSION_STAGING_MARKER_KEY) {
            stagingState.delete(`${scope}/${key}`);
            events.push(`stage.end:${scope}`);
          }
        },
        size: async (scope: string, key: string) => (stagingState.has(`${scope}/${key}`) ? 1 : undefined),
        list: async () => [],
      },
    });
    const stagingTempDir = await mkdtemp(join(tmpdir(), 'kiki-staging-'));
    try {
      const source = await p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'agent-3' });
      await p.fx.service.materializePromotion(source, {
        sourceSessionId: 'session-1',
        agentId: 'agent-3',
        newSessionId: 'promoted',
      });
      expect(events).toEqual([
        'stage.begin:workspace-1/promoted',
        'rewrite:workspace-1/promoted/agents/main',
        'materialize',
        'meta.update',
        'stage.end:workspace-1/promoted',
        'announce',
      ]);
      const realStorage = new FileStorageService(stagingTempDir);
      const realDocs = new JsonAtomicDocumentStore(realStorage);
      try {
        await realStorage.write('sessions/workspace-1/promoted', SESSION_STAGING_MARKER_KEY, new Uint8Array([49]), { atomic: false });
        await realStorage.write('sessions/workspace-1/promoted/agents/main', 'wire.jsonl', new TextEncoder().encode('{"type":"metadata","created_at":1}\n'), { atomic: false });
        const hiddenWhileStaging = await readSessionMetadataResult(
          realDocs,
          'sessions',
          'workspace-1',
          'promoted',
          undefined,
          realStorage,
        );
        expect(hiddenWhileStaging).toEqual({ kind: 'missing' });
        expect(await realDocs.get('sessions/workspace-1/promoted', 'state.json')).toBeUndefined();
        await realStorage.delete('sessions/workspace-1/promoted', SESSION_STAGING_MARKER_KEY);
        await realDocs.set('sessions/workspace-1/promoted', 'state.json', { version: 2, id: 'promoted', createdAt: 1, updatedAt: 1, archived: false, agents: { main: { type: 'main' } } });
        const visibleAfterCommit = await readSessionMetadataResult(
          realDocs,
          'sessions',
          'workspace-1',
          'promoted',
          undefined,
          realStorage,
        );
        expect(visibleAfterCommit.kind).toBe('found');
      } finally {
        await realStorage.close();
      }
      const written = p.rewrite.mock.calls[0]![2] as Array<Record<string, unknown>>;
      expect(written.some((record) => (record['message'] as { id?: string } | undefined)?.id === 'btw-reminder')).toBe(false);
      expect(written.some((record) => (record['message'] as { id?: string } | undefined)?.id === 'other-reminder')).toBe(true);
      expect(createPromotedMain).toHaveBeenCalledWith({
        agentId: 'main',
        copiedIdentity: true,
        binding: expect.objectContaining({
          profile: 'codex-main',
          model: 'external-opaque-model-v9',
          thinking: 'high',
        }),
      });
    } finally {
      if (originalMaterialize !== undefined) p.materialize.mockImplementation(originalMaterialize);
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
      await rm(stagingTempDir, { recursive: true, force: true });
    }
  });

  it('aborts and rolls back materializePromotion when caller signal fires before commit boundary', async () => {
    const p = promotionFixture({ main: { type: 'main' }, 'agent-3': agentMeta });
    const controller = new AbortController();
    p.update.mockImplementation(async () => {
      controller.abort(new Error('client disconnected'));
    });
    try {
      const source = await p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'agent-3' });
      await expect(p.fx.service.materializePromotion(source, {
        sourceSessionId: 'session-1',
        agentId: 'agent-3',
        newSessionId: 'promoted-aborted',
        signal: controller.signal,
      })).rejects.toThrow('client disconnected');
      expect(p.announce).not.toHaveBeenCalled();
    } finally {
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
    }
  });

  it('drains started copy workers before rolling back and releasing the target lock on mid-copy failure', async () => {
    const p = promotionFixture({ main: { type: 'main' }, 'agent-3': agentMeta });
    const order: string[] = [];
    let releaseSlowWorker!: () => void;
    const slowWorkerGate = new Promise<void>((resolve) => { releaseSlowWorker = resolve; });
    const lockReleased = vi.fn(async () => { order.push('lock.release'); });
    const removeDir = vi.fn(async () => { order.push('rollback.remove'); });
    Object.assign(p.fx.service, {
      hostFs: {
        stat: async (path: string) => {
          if (path.replaceAll('\\', '/') === '/repo/feature') return { isDirectory: true };
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
        readdir: async (path: string) => {
          if (path.replaceAll('\\', '/').endsWith('/blobs')) {
            return [
              { name: 'fail.bin', isFile: true, isDirectory: false },
              { name: 'slow.bin', isFile: true, isDirectory: false },
            ];
          }
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
        mkdir: async () => {},
        copyFile: async (src: string) => {
          if (src.endsWith('fail.bin')) {
            order.push('fail.start');
            throw new Error('injected copy failure');
          }
          order.push('slow.start');
          await slowWorkerGate;
          order.push('slow.end');
        },
        remove: removeDir,
      },
      storage: {
        acquireLock: async () => ({ release: lockReleased }),
        read: async () => new Uint8Array([1]),
        write: async () => {},
        list: async () => [],
      },
    });
    try {
      const source = await p.fx.service.readPromotionSource({ sourceSessionId: 'session-1', agentId: 'agent-3' });
      const pending = p.fx.service.materializePromotion(source, {
        sourceSessionId: 'session-1',
        agentId: 'agent-3',
        newSessionId: 'promoted-copy-fail',
      });
      await vi.waitFor(() => expect(order).toContain('slow.start'));
      expect(order).not.toContain('rollback.remove');
      expect(order).not.toContain('lock.release');
      releaseSlowWorker();
      await expect(pending).rejects.toThrow('injected copy failure');
      expect(order.indexOf('slow.end')).toBeLessThan(order.indexOf('rollback.remove'));
      expect(order.indexOf('rollback.remove')).toBeLessThan(order.indexOf('lock.release'));
    } finally {
      releaseSlowWorker();
      p.materialize.mockRestore();
      p.announce.mockRestore();
      await p.fx.service.dispose();
    }
  });
});

describe('SessionLifecycleService archive transcript certification', () => {
  async function divergentWire(): Promise<{
    readonly ix: TestInstantiationService;
    readonly wire: IWireService;
    readonly storage: InMemoryStorageService;
    readonly changed: string;
  }> {
    const ix = new TestInstantiationService();
    const storage = new InMemoryStorageService();
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    const wire = registerTestAgentWire(ix, testWireScope('archive', 'child'), {
      log: ix.get(IAppendLogStore), storage, logger: noopLogger, telemetry: noopTelemetryService,
    });
    await wire.seal();
    await wire.beginTranscriptEpoch!();
    wire.appendRecord({
      type: 'turn.prompt', turnId: 0, input: [{ type: 'text', text: 'kept' }], origin: { kind: 'user' },
    });
    await wire.flush();
    const scope = testWireScope('archive', 'child');
    const original = Buffer.from((await storage.read(scope, AGENT_WIRE_RECORD_KEY))!).toString('utf8');
    const changed = original.replace('"text":"kept"', '"text":"held"');
    await storage.write(scope, AGENT_WIRE_RECORD_KEY, Buffer.from(changed));
    return { ix, wire, storage, changed };
  }

  function installArchiveHandle(
    fx: ReturnType<typeof fixture>,
    remove: () => Promise<void>,
  ): { readonly archived: { value: boolean }; readonly order: string[]; readonly release: ReturnType<typeof vi.fn> } {
    const archived = { value: false };
    const order: string[] = [];
    const release = vi.fn(async () => { order.push('lock'); });
    const handle = {
      id: 'session-1',
      dispose: vi.fn(async () => { order.push('dispose'); }),
      accessor: accessor([
        [ISessionContext, makeSessionContext({
          sessionId: 'session-1', workspaceId: 'workspace-1', sessionDir: '/home/session-1',
          sessionScope: 'sessions/workspace-1/session-1', cwd: '/workspace',
        })],
        [ISessionActivityView, { state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' }) }],
        [IAgentLifecycleService, {
          countPendingBackgroundTasks: () => 0,
          list: () => [{ id: 'child', accessor: accessor([[IEventDispatcher, { saveReplayCheckpoint: async () => true }]]) }],
          remove: async () => {
            order.push('drain');
            await remove();
          },
        }],
        [ISessionTerminalService, { countLiveTerminals: () => 0 }],
        [ISessionMetadata, {
          drain: async () => { order.push('metadata'); },
          snapshot: () => ({ id: 'session-1', createdAt: 0, updatedAt: 0, archived: false }),
          usage: () => undefined,
          update: async () => {},
          setArchived: async (value: boolean) => { archived.value = value; order.push('meta'); },
        }],
      ]),
    } as unknown as ISessionScopeHandle;
    const internals = fx.service as unknown as {
      sessions: Map<string, ISessionScopeHandle>;
      sessionLocks: Map<string, { release(): Promise<void> }>;
      indexMirror: { drain(): Promise<void> };
      event: { publish(event: { readonly type: string }): void };
    };
    internals.sessions.set('session-1', handle);
    internals.sessionLocks.set('session-1', { release });
    internals.indexMirror = { drain: async () => { order.push('index'); } };
    internals.event = { publish: (event) => { order.push(event.type); } };
    return { archived, order, release };
  }

  it('archives a session after transcript bytes diverge and releases its resources', async () => {
    const prepared = await divergentWire();
    const fx = fixture();
    const installed = installArchiveHandle(fx, async () => { await prepared.wire.sealTranscriptEpoch!(); });
    const archivedIds: string[] = [];
    const receipts: unknown[] = [];
    fx.service.onDidArchiveSession((event) => archivedIds.push(event.sessionId));
    fx.service.onDidCleanup((receipt) => receipts.push(receipt));
    const unexpected: unknown[] = [];
    setUnexpectedErrorHandler((error) => unexpected.push(error));
    try {
      await fx.service.archive('session-1');
      expect(installed.archived.value).toBe(true);
      expect(installed.order).toEqual(['drain', 'meta', 'event.session.archived', 'metadata', 'dispose', 'lock']);
      expect(fx.service.get('session-1')).toBeUndefined();
      expect(installed.release).toHaveBeenCalledOnce();
      expect(archivedIds).toEqual(['session-1']);
      expect(receipts).toContainEqual(expect.objectContaining({
        sessionId: 'session-1', reason: 'archive', callerOutcome: 'resolved', cleanupOutcome: 'closed', resourcesAfter: 0,
      }));
      const scope = testWireScope('archive', 'child');
      expect(Buffer.from((await prepared.storage.read(scope, AGENT_WIRE_RECORD_KEY))!).toString('utf8')).toBe(prepared.changed);
      const sealed = parseWireTranscriptReceipt(JSON.parse(Buffer.from(
        (await prepared.storage.read(scope, WIRE_TRANSCRIPT_RECEIPT_KEY))!,
      ).toString('utf8')));
      expect(sealed).toMatchObject({ state: 'sealed', trusted: false });
      expect(unexpected).toEqual([expect.objectContaining({ message: 'Transcript wire contents do not match accepted events' })]);
    } finally {
      resetUnexpectedErrorHandler();
      await prepared.ix.dispose();
      await fx.service.dispose();
    }
  });

  it('does not archive successfully when transcript flush fails', async () => {
    const ix = new TestInstantiationService();
    const storage = new InMemoryStorageService();
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    const wire = registerTestAgentWire(ix, testWireScope('archive', 'flush'), {
      log: ix.get(IAppendLogStore), storage, logger: noopLogger, telemetry: noopTelemetryService,
    });
    await wire.seal();
    await wire.beginTranscriptEpoch!();
    const failure = new Error('dehydration failed');
    const unexpected: unknown[] = [];
    setUnexpectedErrorHandler((error) => unexpected.push(error));
    const fx = fixture();
    const installed = installArchiveHandle(fx, async () => { await wire.sealTranscriptEpoch!(); });
    const archivedIds: string[] = [];
    const receipts: unknown[] = [];
    fx.service.onDidArchiveSession((event) => archivedIds.push(event.sessionId));
    fx.service.onDidCleanup((receipt) => receipts.push(receipt));
    wire.appendRecord({ type: 'turn.prompt', turnId: 0 }, async () => { throw failure; });
    try {
      await expect(fx.service.archive('session-1')).rejects.toBe(failure);
      expect(installed.archived.value).toBe(false);
      expect(installed.order).toEqual(['drain']);
      expect(archivedIds).toEqual([]);
      expect(receipts).toEqual([]);
      expect(fx.service.get('session-1')).toBeDefined();
      expect(installed.release).not.toHaveBeenCalled();
      const scope = testWireScope('archive', 'flush');
      const receipt = parseWireTranscriptReceipt(JSON.parse(Buffer.from(
        (await storage.read(scope, WIRE_TRANSCRIPT_RECEIPT_KEY))!,
      ).toString('utf8')));
      expect(receipt).toMatchObject({ state: 'open', trusted: true });
      expect(unexpected).toEqual([failure]);
    } finally {
      resetUnexpectedErrorHandler();
      await ix.dispose();
      await fx.service.dispose();
    }
  });

  it('does not archive successfully when the transcript receipt write fails', async () => {
    const ix = new TestInstantiationService();
    const storage = new InMemoryStorageService();
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    const wire = registerTestAgentWire(ix, testWireScope('archive', 'receipt'), {
      log: ix.get(IAppendLogStore), storage, logger: noopLogger, telemetry: noopTelemetryService,
    });
    await wire.seal();
    await wire.beginTranscriptEpoch!();
    const failure = new Error('receipt write failed');
    const original = storage.write.bind(storage);
    storage.write = async (scope, key, data, options) => {
      if (key === WIRE_TRANSCRIPT_RECEIPT_KEY) throw failure;
      return original(scope, key, data, options);
    };
    const fx = fixture();
    const installed = installArchiveHandle(fx, async () => { await wire.sealTranscriptEpoch!(); });
    const archivedIds: string[] = [];
    const receipts: unknown[] = [];
    fx.service.onDidArchiveSession((event) => archivedIds.push(event.sessionId));
    fx.service.onDidCleanup((receipt) => receipts.push(receipt));
    try {
      await expect(fx.service.archive('session-1')).rejects.toBe(failure);
      expect(installed.archived.value).toBe(false);
      expect(installed.order).toEqual(['drain']);
      expect(archivedIds).toEqual([]);
      expect(receipts).toEqual([]);
      expect(fx.service.get('session-1')).toBeDefined();
      expect(installed.release).not.toHaveBeenCalled();
      const scope = testWireScope('archive', 'receipt');
      const receipt = parseWireTranscriptReceipt(JSON.parse(Buffer.from(
        (await storage.read(scope, WIRE_TRANSCRIPT_RECEIPT_KEY))!,
      ).toString('utf8')));
      expect(receipt).toMatchObject({ state: 'open', trusted: true });
      expect(receipt?.wire).toBeUndefined();
    } finally {
      await ix.dispose();
      await fx.service.dispose();
    }
  });
});
