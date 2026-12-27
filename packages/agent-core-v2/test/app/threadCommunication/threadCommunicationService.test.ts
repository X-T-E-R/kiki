import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import type { ServiceIdentifier, ServicesAccessor } from '#/_base/di/instantiation';
import { DisposableStore } from '#/_base/di/lifecycle';
import { Event, Emitter } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { TestInstantiationService } from '#/_base/di/test';
import { LifecycleScope } from '#/app/scopes';
import type { IAgentScopeHandle, ISessionScopeHandle } from '#/_base/di/scope';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { HomeRuntimeError } from '#/app/runtimeHost/errors';
import { IHomeRuntimeService } from '#/app/runtimeHost/runtimeHost';
import { HomeRuntimeHostService } from '#/app/runtimeHost/runtimeHostService';
import { RuntimeThreadMailboxStore } from '#/app/threadCommunication/runtimeThreadMailboxStore';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IConfigService } from '#/app/config/config';
import { ICpuWorkerService, CpuWorkerService } from '#/app/cpuWorker/cpuWorkerService';
import { MEMORY_SECTION } from '#/app/memory/configSection';
import { ICapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshot';
import { CapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshotService';
import { ISessionIndex, type SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { DELETED_PRIVACY_DIR, RETAINED_USAGE_SCOPE, deletedPrivacyKey } from '#/app/retainedUsage/retainedUsage';
import { ISessionManager, type ISessionManager as SessionManager } from '#/app/sessionManager/sessionManager';
import {
  IThreadCommunicationService,
  type SendThreadMessageInput,
  type ThreadCaller,
  type ThreadRef,
} from '#/app/threadCommunication/threadCommunication';
import { ThreadCommunicationService } from '#/app/threadCommunication/threadCommunicationService';
import { threadDeliveryReasonCode } from '#/app/threadCommunication/deliveryFailure';
import {
  ThreadActivityCursorExpiredError,
  ThreadMailboxBacklogError,
} from '#/app/threadCommunication/mailboxErrors';
import {
  ACCEPT_BRIDGED_THREAD_MESSAGE,
  SEND_PEER_THREAD_MESSAGE,
  SPACE_THREAD_ROUTER,
  peerSendCapability,
  spaceThreadCapability,
} from '#/app/threadCommunication/peerThreadCapability';
import {
  IThreadMailboxStore,
  type AcceptedThreadMessage,
  type ReadMailboxMessagesInput,
  type StoredThreadActivity,
} from '#/app/threadCommunication/threadMailboxStore';
import { IAgentPromptService, type PromptHandle } from '#/agent/prompt/prompt';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import {
  ISessionActivityView,
  type SessionActivityChangedEvent,
  type SessionActivityState,
} from '#/session/sessionActivity/sessionActivity';
import { isUndoAnchorOrigin } from '#/agent/contextMemory/conversationTime';
import { isThreadWatchNotificationOrigin } from '#/agent/contextMemory/types';
import { LedgerDisposedError } from '#/_base/lifecycle/errors';
import { isDisplayablePromptOrigin } from '#/agent/loop/turnEvents';
import { steeringInputSource } from '#/features/modelSteering/modelSteeringSources';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import type {
  SessionArchivedEvent,
  SessionClosedEvent,
  SessionCreatedEvent,
} from '#/workspace/sessionLifecycle/sessionLifecycle';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService, StorageError, StorageErrors } from '#/persistence/interface/storage';
import { IQueryStore } from '#/persistence/interface/queryStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { SqliteQueryStore } from '#/persistence/backends/sqlite/sqliteQueryStore';
import { drainQueryStoreDisposals } from '#/persistence/queryStoreDisposals';
import { IThreadTurnStore, ThreadTurnStore } from '#/app/threadCommunication/threadTurnStore';
import type { WireRecord } from '#/wire/record';
import { stubLog } from '../../_base/log/stubs';
import { Error2, ErrorCodes } from '#/errors';
import { appServices, createTestAgent, homeDirServices } from '../../harness';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import {
  IReadThreadTool, ReadThreadTool, ReadThreadToolInputSchema,
  ISendMessageToThreadTool, SendMessageToThreadTool, SendMessageToThreadToolInputSchema,
  IWaitThreadsTool, WaitThreadsTool, WaitThreadsToolInputSchema,
} from '#/agent/tools/thread-communication/threadCommunicationTools';
import { IRoomService } from '#/app/room/room';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';

const summaries: Record<string, SessionSummary> = {
  source: {
    id: 'source',
    workspaceId: 'workspace-a',
    cwd: '/workspace-a',
    title: 'Design review',
    createdAt: 1,
    updatedAt: 2,
    archived: false,
  },
  target: {
    id: 'target',
    workspaceId: 'workspace-b',
    cwd: '/workspace-b',
    createdAt: 3,
    updatedAt: 4,
    archived: false,
  },
};

describe('thread delivery reason codes', () => {
  it.each([
    [ErrorCodes.THREAD_NOT_FOUND, 'thread_not_found'],
    [ErrorCodes.THREAD_ARCHIVED, 'thread_archived'],
    [ErrorCodes.THREAD_DISABLED, 'communication_disabled'],
    [ErrorCodes.THREAD_CROSS_HOST, 'cross_host'],
    [ErrorCodes.PROMPT_ID_CONFLICT, 'prompt_rejected'],
    [ErrorCodes.PROMPT_NOT_FOUND, 'prompt_rejected'],
    [ErrorCodes.REQUEST_INVALID, 'prompt_rejected'],
    [ErrorCodes.SESSION_CLOSED, 'session_unavailable'],
    [ErrorCodes.SESSION_INIT_FAILED, 'session_unavailable'],
    [ErrorCodes.WORKSPACE_NOT_FOUND, 'workspace_unavailable'],
    [ErrorCodes.EXECUTOR_DISCONNECTED, 'executor_unavailable'],
    [ErrorCodes.EXECUTOR_CANCELLED, 'cancelled'],
    [ErrorCodes.THREAD_DELIVERY_FAILED, 'delivery_failed'],
  ] as const)('classifies %s independently of the error text', (code, expected) => {
    expect(threadDeliveryReasonCode(new Error2(code, 'arbitrary diagnostic'))).toBe(expected);
  });

  it.each([new Error('untyped failure'), 'failure', undefined])('falls back for uncoded failures', (error) => {
    expect(threadDeliveryReasonCode(error)).toBe('delivery_failed');
  });
});

describe('ThreadCommunicationService', () => {
  let homeDir: string;
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let globalEnabled: boolean;
  let workspaceOverrides: Map<string, boolean>;
  let events: string[];
  let deliveredMessage: AcceptedThreadMessage | undefined;
  let deliveryState: 'pending' | 'delivering' | 'delivered';
  let promptState: PromptHandle['state'];
  let promptEnqueue: Mock<IAgentPromptService['enqueue']>;
  let promptInject: ReturnType<typeof vi.fn>;
  let promptAbort: ReturnType<typeof vi.fn>;
  let promptSteer: Mock<(promptIds: readonly string[]) => Promise<unknown>>;
  let steerBehavior: 'success' | 'prompt-not-found';
  let resume: Mock<SessionManager['resume']>;
  let activityEvents: Array<{
    seq: number;
    epoch: string;
    kind: 'terminal' | 'attention' | 'lifecycle' | 'message_undeliverable';
    at: number;
    reason: string;
  }>;
  let wireRecords: WireRecord[];
  let acceptError: Error | undefined;
  let mailboxClose: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let listPendingTargets: ReturnType<
    typeof vi.fn<IThreadMailboxStore['listPendingTargets']>
  >;

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'thread-service-'));
    disposables = new DisposableStore();
    ix = disposables.add(new TestInstantiationService());
    globalEnabled = true;
    workspaceOverrides = new Map();
    events = [];
    deliveredMessage = undefined;
    activityEvents = [];
    wireRecords = [];
    acceptError = undefined;
    deliveryState = 'delivered';
    mailboxClose = vi.fn(async () => {});
    listPendingTargets = vi
      .fn<IThreadMailboxStore['listPendingTargets']>()
      .mockResolvedValue([]);
    promptState = 'running';
    steerBehavior = 'success';
    promptInject = vi.fn();
    promptSteer = vi.fn<(promptIds: readonly string[]) => Promise<unknown>>(async (promptIds) => {
      events.push(`steer:${promptIds.join(',')}`);
      if (steerBehavior === 'success') return promptIds.map((id) => ({ id, state: 'steered' }));
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'no active turn to steer into');
    });
    promptEnqueue = vi.fn(async (input) => {
      events.push('enqueue');
      const launched = promptState === 'pending' ? new Promise<undefined>(() => {}) : Promise.resolve(undefined);
      const handle = {
        id: input.id,
        userMessageId: input.id,
        createdAt: new Date().toISOString(),
        get state() {
          return promptState;
        },
        message: input.message,
        launched,
        completion: new Promise(() => {}),
      } as PromptHandle;
      return handle;
    });
    promptAbort = vi.fn();
    const prompt = { lookup: () => undefined, enqueue: promptEnqueue, inject: promptInject, steer: promptSteer, abort: promptAbort } as unknown as IAgentPromptService;
    const agent: IAgentScopeHandle = {
      id: 'main',
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, prompt]]),
      dispose: () => {},
    };
    const agents = {
      create: async () => agent,
      get: () => agent,
      list: () => [agent],
    } as unknown as IAgentLifecycleService;
    const session: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, agents]]),
      dispose: () => {},
    };
    resume = vi.fn<SessionManager['resume']>(async () => {
      events.push('resume');
      return session;
    });

    ix.stub(IBootstrapService, {
      homeDir,
      storeDir: join(homeDir, 'store'),
      cacheDir: join(homeDir, 'cache'),
      scope: (name: string) => name,
    });
    ix.stub(IConfigService, {
      ready: Promise.resolve(),
      get: <T>(section: string) => (section === MEMORY_SECTION
        ? { enabled: false, approval: 'auto', workspaces: {} }
        : { enabled: globalEnabled }) as T,
    });
    ix.stub(ISessionIndex, {
      get: async (id: string) => summaries[id],
      listRecent: async () => ({ items: Object.values(summaries) }),
    });
    ix.set(ISessionManager, {
      _serviceBrand: undefined,
      resume,
      get: () => undefined,
      list: () => [],
      onDidCreateSession: Event.None,
      onDidForkSession: Event.None,
      onDidArchiveSession: Event.None,
      onDidCloseSession: Event.None,
    } as unknown as ISessionManager);
    const wireStorage = new InMemoryStorageService();
    ix.stub(IFileSystemStorageService, wireStorage);
    ix.set(IQueryStore, new SyncDescriptor(SqliteQueryStore));
    ix.set(ICpuWorkerService, new SyncDescriptor(CpuWorkerService));
    ix.set(IThreadTurnStore, new SyncDescriptor(ThreadTurnStore));
    ix.stub(IAppendLogStore, {
      generation: async () => 'legacy',
      flush: async (scope?: string, key?: string) => {
        if (scope === undefined || key === undefined) return;
        const bytes = Buffer.from(wireRecords.map((record) => JSON.stringify(record)).join('\n') + '\n');
        const previous = await wireStorage.read(scope, key);
        if (previous === undefined || !Buffer.from(previous).equals(bytes)) await wireStorage.write(scope, key, bytes);
      },
    });
    const receiptDocs = new Map<string, unknown>();
    ix.stub(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => receiptDocs.get(key) as T | undefined,
      set: async (_scope: string, key: string, value: unknown) => { receiptDocs.set(key, value); },
      delete: async (_scope: string, key: string) => { receiptDocs.delete(key); },
    });
    ix.stub(ILogService, stubLog());
    ix.stub(IThreadMailboxStore, {
      acceptMessage: async (input) => {
        if (acceptError !== undefined) throw acceptError;
        events.push('persist');
        deliveredMessage = {
          ...input,
          messageId: 'message-1',
          acceptedAt: 10,
          targetSeq: 1,
        };
        deliveryState = 'pending';
        return {
          message: deliveredMessage,
          deduplicated: false,
          delivery: 'pending',
          payloadConflict: false,
        };
      },
      claimNext: async (input) => {
        if (deliveredMessage === undefined || deliveryState !== 'pending') return undefined;
        deliveryState = 'delivering';
        return {
          message: deliveredMessage,
          consumerId: input.consumerId,
          fence: 1,
          leaseUntil: Date.now() + input.leaseMs,
          hostEpoch: 1,
        };
      },
      acknowledgeDelivery: async () => {
        if (deliveryState !== 'delivering') return false;
        deliveryState = 'delivered';
        events.push('ack');
        return true;
      },
      markUndeliverable: async () => true,
      cancelProducer: async () => 0,
      listPendingTargets,
      appendActivity: async (input) => {
        const activity = {
          seq: activityEvents.length + 1,
          epoch: 'epoch',
          kind: input.kind,
          at: Date.now(),
          reason: input.reason,
        };
        activityEvents.push(activity);
        return activity;
      },
      readActivity: async (_target, afterSeq, limit) => ({
        epoch: 'epoch',
        latestSeq: activityEvents.at(-1)?.seq ?? 0,
        activities: activityEvents.filter((activity) => activity.seq > afterSeq).slice(0, limit),
      }),
      getWorkspaceOverride: async (workspaceId: string) => workspaceOverrides.get(workspaceId),
      setWorkspaceOverride: async (workspaceId: string, enabled: boolean) => {
        workspaceOverrides.set(workspaceId, enabled);
      },
      clearWorkspaceOverride: async (workspaceId: string) => {
        workspaceOverrides.delete(workspaceId);
      },
      close: mailboxClose,
    });
    ix.set(ICapabilitySnapshotService, new SyncDescriptor(CapabilitySnapshotService));
    ix.set(IThreadCommunicationService, new SyncDescriptor(ThreadCommunicationService));
  });

  afterEach(async () => {
    await disposables.dispose();
    await drainQueryStoreDisposals();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it.each([undefined, '', 'local', 'canonical'])('resolves tool host_id=%s to the local host for read, peer send and wait', async (host) => {
    const service = ix.get(IThreadCommunicationService);
    ix.stub(ISessionContext, { sessionId: 'source', workspaceId: 'workspace-a' });
    ix.stub(IAgentScopeContext, { agentId: 'main' });
    ix.stub(IAgentContextMemoryService, { get: () => [] });
    ix.stub(IRoomService, {});
    ix.set(IReadThreadTool, new SyncDescriptor(ReadThreadTool));
    ix.set(ISendMessageToThreadTool, new SyncDescriptor(SendMessageToThreadTool));
    ix.set(IWaitThreadsTool, new SyncDescriptor(WaitThreadsTool));
    const thread = { host_id: host === 'canonical' ? service.hostId : host, workspace_id: 'workspace-b', session_id: 'target' };
    const read = ix.get(IReadThreadTool).resolveExecution(ReadThreadToolInputSchema.parse({ thread }));
    const send = ix.get(ISendMessageToThreadTool).resolveExecution(SendMessageToThreadToolInputSchema.parse({ thread, content: 'hello', idempotency_key: 'alias-send' }));
    const wait = ix.get(IWaitThreadsTool).resolveExecution(WaitThreadsToolInputSchema.parse({ threads: [{ thread }], timeout_ms: 0 }));
    if (!('execute' in read) || !('execute' in send) || !('execute' in wait)) throw new Error('Expected executable thread tools.');
    const canonical = ref(service.hostId, 'workspace-b', 'target');
    expect(JSON.parse((await read.execute({} as never)).output as string).thread).toEqual(canonical);
    expect(JSON.parse((await send.execute({} as never)).output as string).delivery).toBe('delivered');
    expect(deliveredMessage?.target).toEqual(canonical);
    expect(deliveredMessage?.producer).toMatchObject({ kind: 'peer_thread', source: ref(service.hostId, 'workspace-a', 'source') });
    const waited = JSON.parse((await wait.execute({} as never)).output as string);
    expect(waited.threads[0].thread).toEqual(canonical);
    await expect(service.waitThreads({ threads: [{ thread: canonical, cursor: waited.threads[0].cursor }], timeoutMs: 0 })).resolves.toMatchObject({ timedOut: true });
  });

  it.each(['local', ''])('canonicalizes host alias %s for external and room sends', async (hostId) => {
    const service = ix.get(IThreadCommunicationService);
    const target = ref(hostId, 'workspace-b', 'target');
    await service.sendMessage({ target, content: 'external', idempotencyKey: 'external-alias' });
    expect(deliveredMessage?.target.hostId).toBe(service.hostId);
    await service.sendRoomMessage({ target, roomId: 'room-a', content: 'room', idempotencyKey: 'room-alias', targeted: true });
    expect(deliveredMessage?.target.hostId).toBe(service.hostId);
  });

  it('preserves cross-host rejection for read, send, peer send, wait and room operations', async () => {
    const service = ix.get(IThreadCommunicationService);
    const target = ref('other-host', 'workspace-b', 'target');
    const expected = { code: ErrorCodes.THREAD_CROSS_HOST };
    await expect(service.readThread({ thread: target })).rejects.toMatchObject(expected);
    await expect(service.sendMessage({ target, content: 'hello', idempotencyKey: 'foreign' })).rejects.toMatchObject(expected);
    await expect(peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({ source: ref(service.hostId, 'workspace-a', 'source'), target, content: 'hello', idempotencyKey: 'foreign-peer' })).rejects.toMatchObject(expected);
    await expect(peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({ source: target, target: ref(service.hostId, 'workspace-a', 'source'), content: 'hello', idempotencyKey: 'foreign-source' })).rejects.toMatchObject(expected);
    await expect(service.waitThreads({ threads: [{ thread: target }], timeoutMs: 0 })).rejects.toMatchObject(expected);
    await expect(service.sendRoomMessage({ target, roomId: 'room-a', content: 'hello', idempotencyKey: 'foreign-room', targeted: true })).rejects.toMatchObject(expected);
    await expect(service.waitRoomDelivery({ target, messageId: 'absent' })).rejects.toMatchObject(expected);
    expect(deliveredMessage).toBeUndefined();
  });

  it('rejects self sends and duplicate waits across local host aliases', async () => {
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const alias = { ...source, hostId: 'local' };
    await expect(peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({ source, target: alias, content: 'self', idempotencyKey: 'self' })).rejects.toMatchObject({ code: ErrorCodes.THREAD_SELF_SEND });
    await expect(service.waitThreads({ threads: [{ thread: source }, { thread: alias }], timeoutMs: 0 })).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID, message: 'ThreadWait contains duplicate threads.' });
  });

  it.each([true, false])('delivers durable room input through a real prompt loop with queueWhenBusy=%s', async (queueWhenBusy) => {
    const ctx = createTestAgent();
    const prompts = ctx.get(IAgentPromptService);
    const loop = ctx.get(IAgentLoopService);
    const steer = vi.spyOn(prompts, 'steer');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const hook = loop.hooks.onWillBeginStep.register('hold-room-test-turn', async (_event, next) => {
      await hook.dispose();
      await held;
      await next();
    }, { before: 'context-injector' });
    const agent: IAgentScopeHandle = { id: 'main', kind: LifecycleScope.Agent, accessor: { get: (id) => ctx.get(id) }, dispose: () => {} };
    const session: ISessionScopeHandle = { id: 'target', kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => agent, get: () => agent }]]), dispose: () => {} };
    resume.mockResolvedValue(session);
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), platform: process.platform, getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);
    const service = ix.get(IThreadCommunicationService);
    const target: ThreadRef = { hostId: service.hostId, workspaceId: 'workspace-b', sessionId: 'target' };
    try {
      ctx.mockNextResponse({ type: 'text', text: 'Original work finished' });
      ctx.mockNextResponse({ type: 'text', text: 'Private room response' });
      const active = await prompts.enqueue({ id: 'original-task', message: { role: 'user', content: [{ type: 'text', text: 'Original work' }], toolCalls: [], origin: { kind: 'user' } } });
      await active.launched;
      const receipt = await service.sendRoomMessage({ target, roomId: 'room-example', content: 'Review the room contract', idempotencyKey: 'room-test', targeted: true, queueWhenBusy, requireCommunication: true });
      expect(resume).toHaveBeenCalledWith('target', { priority: 'background' });
      expect(receipt.delivery).toBe('pending');
      expect(prompts.list().active?.id).toBe('original-task');
      expect(prompts.list().pending.map((item) => item.id)).toContain(receipt.messageId);
      expect(ctx.get(IAgentContextMemoryService).get().some((message) => message.origin?.kind === 'room_message')).toBe(false);
      if (queueWhenBusy) {
        expect(steer).not.toHaveBeenCalled();
      } else {
        expect(steer).toHaveBeenCalledExactlyOnceWith([receipt.messageId]);
      }
      release();
      expect((await active.completion).state).toBe('completed');
      await service.waitRoomDelivery({ target, messageId: receipt.messageId });
      await loop.settled();
      const history = ctx.get(IAgentContextMemoryService).get();
      expect(history.filter((message) => message.origin?.kind === 'room_message')).toMatchObject([
        { origin: { kind: 'room_message', messageId: receipt.messageId } },
      ]);
      await vi.waitFor(async () => {
        const projected = await service.listMessages({ sessionId: 'target' });
        expect(projected.items).toMatchObject([{ messageId: receipt.messageId, source: { kind: 'room', roomId: 'room-example' }, delivery: 'delivered' }]);
      });
      const originalTurnId = (await active.launched)?.id;
      if (queueWhenBusy) {
        expect(steer).not.toHaveBeenCalled();
        expect(ctx.llmCalls).toHaveLength(2);
        const queuedTurnId = prompts.lookup(receipt.messageId)?.turnId;
        expect(queuedTurnId).toEqual(expect.any(Number));
        expect(queuedTurnId).not.toBe(originalTurnId);
      } else {
        expect(steer).toHaveBeenCalledExactlyOnceWith([receipt.messageId]);
        const [steered] = await steer.mock.results[0]!.value;
        expect((await steered!.launched)?.id).toBe(originalTurnId);
      }
      await ctx.expectResumeMatches();
    } finally {
      release();
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
      await ctx.dispose();
    }
  }, 60_000);

  it('recovers a timed-out committed claim with the same request identity before its lease expires', async () => {
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const mailbox = ix.get(IThreadMailboxStore);
    const runtime = ix.get(IHomeRuntimeService);
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    const claimNext = mailbox.claimNext.bind(mailbox);
    const claims = vi.spyOn(mailbox, 'claimNext');
    claims.mockImplementationOnce(async (input, options) => {
      expect(await claimNext(input, options)).toBeDefined();
      throw new HomeRuntimeError('runtime.timeout', 'claim reply lost after commit');
    });
    const input = { source, target, content: 'consume exactly once', idempotencyKey: 'claim-recovery' };
    try {
      await expect(peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE](input)).rejects.toMatchObject({ code: 'runtime.timeout' });
      expect((await service.listMessages({ sessionId: 'source' })).items).toMatchObject([
        { delivery: 'pending', content: input.content },
      ]);
      expect(promptEnqueue).not.toHaveBeenCalled();
      const recovered = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE](input);
      expect(recovered).toMatchObject({ deduplicated: true, delivery: 'delivered' });
      expect(claims.mock.calls[0]?.[1]?.requestId).toEqual(expect.any(String));
      expect(claims.mock.calls[1]?.[1]?.requestId).toBe(claims.mock.calls[0]?.[1]?.requestId);
      expect(claims.mock.calls[2]?.[1]?.requestId).not.toBe(claims.mock.calls[1]?.[1]?.requestId);
      expect(promptEnqueue).toHaveBeenCalledOnce();
      expect((await service.listMessages({ sessionId: 'source' })).items).toMatchObject([
        { messageId: recovered.messageId, delivery: 'delivered' },
      ]);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);

  it('projects real durable peer sends, failures, pair pages, archive and deletion without cross-workspace leakage', async () => {
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const mailbox = ix.get(IThreadMailboxStore);
    const runtime = ix.get(IHomeRuntimeService);
    const service = ix.get(IThreadCommunicationService);
    const source: ThreadRef = { hostId: service.hostId, workspaceId: 'workspace-a', sessionId: 'source' };
    const target: ThreadRef = { hostId: service.hostId, workspaceId: 'workspace-b', sessionId: 'target' };
    const send = peerSendCapability(service);
    try {
      const first = await send[SEND_PEER_THREAD_MESSAGE]({ source, target, content: 'first handoff', idempotencyKey: 'one' });
      expect(first.delivery).toBe('delivered');
      const duplicate = await send[SEND_PEER_THREAD_MESSAGE]({ source, target, content: 'first handoff', idempotencyKey: 'one' });
      expect(duplicate).toMatchObject({ messageId: first.messageId, deduplicated: true });
      expect(promptEnqueue).toHaveBeenCalledTimes(1);
      expect(promptEnqueue.mock.calls[0]?.[0]).toMatchObject({
        id: first.messageId, message: { id: first.messageId, origin: { messageId: first.messageId } },
      });
      await send[SEND_PEER_THREAD_MESSAGE]({ source: target, target: source, content: 'reply', idempotencyKey: 'two' });
      resume.mockRejectedValueOnce(new Error('resume failed'));
      const failed = await send[SEND_PEER_THREAD_MESSAGE]({ source, target, content: 'failed handoff', idempotencyKey: 'three' });
      expect(failed.delivery).toBe('undeliverable');
      await expect(send[SEND_PEER_THREAD_MESSAGE]({ source, target: { ...target, sessionId: 'absent' },
        content: 'not accepted', idempotencyKey: 'absent' })).rejects.toMatchObject({ code: ErrorCodes.THREAD_NOT_FOUND });
      await expect(service.listMessages({ workspaceId: 'workspace-c' })).resolves.toMatchObject({ items: [], nextCursor: undefined,
        incomplete: undefined, history: { state: 'complete' } });
      const all = await service.listMessages({ workspaceId: 'workspace-a' });
      expect(all.items).toHaveLength(3);
      expect(all.items.find((message) => message.messageId === failed.messageId)).toMatchObject({
        content: 'failed handoff', delivery: 'undeliverable', reason: 'resume failed',
        reasonCode: 'delivery_failed', reasonDetail: 'resume failed',
        source: { kind: 'thread', thread: { ref: source, title: 'Design review', deleted: false } }, target: { ref: target },
      });
      const page1 = await service.listMessages({ sessionId: 'source', peerSessionId: 'target', limit: 1 });
      const page2 = await service.listMessages({ sessionId: 'source', peerSessionId: 'target', cursor: page1.nextCursor, limit: 1 });
      const page3 = await service.listMessages({ sessionId: 'source', peerSessionId: 'target', cursor: page2.nextCursor, limit: 1 });
      expect(new Set([...page1.items, ...page2.items, ...page3.items].map((message) => message.messageId)).size).toBe(3);
      expect(page3.nextCursor).toBeUndefined();
      await expect(service.listMessages({ sessionId: 'target', cursor: page1.nextCursor })).rejects.toMatchObject({ code: ErrorCodes.THREAD_CURSOR_INVALID });
      const inventory: Record<string, SessionSummary> = { ...summaries, source: { ...summaries['source']!, archived: true } };
      ix.stub(ISessionIndex, 'get', async (id: string) => inventory[id]);
      const archived = await service.listMessages({ sessionId: 'source' });
      expect(archived.items.find((message) => message.messageId === first.messageId)?.source).toMatchObject({ kind: 'thread', thread: { archived: true } });
      await service.setWorkspaceOverride(source.workspaceId, false);
      expect((await service.listMessages({ sessionId: 'source' })).items).toHaveLength(3);
      delete inventory['source'];
      const surviving = await service.listMessages({ sessionId: 'target' });
      expect(surviving.items.find((message) => message.messageId === first.messageId)?.source).toMatchObject({ kind: 'thread', thread: { deleted: true } });
      expect((await service.listMessages({ workspaceId: 'workspace-a' })).items).toEqual([]);
      delete inventory['target'];
      expect((await service.listMessages()).items).toEqual([]);
      inventory['source'] = summaries['source']!;
      await Promise.all(Array.from({ length: 501 }, (_, index) => mailbox.acceptMessage({
        producer: { kind: 'peer_thread', source }, target: { ...target, hostId: 'another-host' },
        content: 'foreign-host mailbox traffic', idempotencyKey: `foreign-${index}`,
      })));
      const budgetPage = await service.listMessages({ sessionId: 'source', limit: 1 });
      expect(budgetPage).toMatchObject({ items: [], incomplete: 'scan_budget', nextCursor: expect.any(String) });
      const continued = await service.listMessages({ sessionId: 'source', limit: 1, cursor: budgetPage.nextCursor });
      expect(continued.items).toHaveLength(1);
      expect(continued.items[0]?.target.ref.hostId).toBe(service.hostId);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);
  it.each(['pending', 'running'] as const)('cancels only pending room prompts, not %s active work', async (initialState) => {
    promptState = initialState;
    let complete!: (value: Awaited<PromptHandle['completion']>) => void;
    const completion = new Promise<Awaited<PromptHandle['completion']>>((resolve) => { complete = resolve; });
    promptEnqueue.mockImplementationOnce(async (input) => ({
      id: input.id!, userMessageId: input.id!, createdAt: new Date().toISOString(),
      get state() { return promptState; }, message: input.message,
      launched: initialState === 'pending' ? new Promise(() => {}) : Promise.resolve(undefined), completion,
    }));
    promptAbort.mockImplementation((id: string) => { promptState = 'cancelled'; complete({ promptId: id, state: 'cancelled', result: undefined }); });
    const service = ix.get(IThreadCommunicationService);
    const target = { hostId: service.hostId, workspaceId: 'workspace-b', sessionId: 'target' };
    const receipt = await service.sendRoomMessage({ target, roomId: 'room-test', content: 'Room turn', idempotencyKey: 'cancel-room', targeted: true, generation: 2 });
    const waiting = service.waitRoomDelivery({ target, messageId: receipt.messageId });
    const observed = waiting.then(() => 'completed', () => 'cancelled');
    await service.cancelRoomDeliveries({ roomId: 'room-test' });
    if (initialState === 'pending') {
      expect(promptAbort).toHaveBeenCalledOnce();
      expect(await observed).toBe('cancelled');
    } else {
      expect(promptAbort).not.toHaveBeenCalled();
      complete({ promptId: receipt.messageId, state: 'completed', result: undefined });
      expect(await observed).toBe('completed');
    }
    await service.shutdown();
  });

  it('reads legacy string-only failed receipts with a stable delivery failure code', async () => {
    const service = ix.get(IThreadCommunicationService);
    const target = { hostId: service.hostId, workspaceId: 'workspace-b', sessionId: 'target' };
    await ix.get(IAtomicDocumentStore).set('thread-communication', 'legacy-room-message', {
      target: { target, roomId: 'room-test' }, status: 'failed', error: 'Legacy prompt failure',
    });
    await expect(service.waitRoomDelivery({ target, messageId: 'legacy-room-message' })).rejects.toMatchObject({ code: ErrorCodes.THREAD_DELIVERY_FAILED, message: 'Legacy prompt failure' });
    await service.shutdown();
  });

  it('preserves the failed prompt code, details and cause in live and persisted room receipts', async () => {
    let complete!: (value: Awaited<PromptHandle['completion']>) => void;
    const completion = new Promise<Awaited<PromptHandle['completion']>>((resolve) => { complete = resolve; });
    promptEnqueue.mockImplementationOnce(async (input) => ({
      id: input.id!, userMessageId: input.id!, createdAt: new Date().toISOString(),
      state: 'running', message: input.message, launched: Promise.resolve(undefined), completion,
    }));
    const service = ix.get(IThreadCommunicationService);
    const target = { hostId: service.hostId, workspaceId: 'workspace-b', sessionId: 'target' };
    const receipt = await service.sendRoomMessage({ target, roomId: 'room-test', content: 'Review', idempotencyKey: 'failed-room', targeted: true });
    const waiting = service.waitRoomDelivery({ target, messageId: receipt.messageId });
    const failure = new Error2(ErrorCodes.AUTH_LOGIN_REQUIRED, 'Model provider requires login.', {
      details: { provider: 'example-provider' }, cause: new Error('No token'),
    });
    const observed = expect(waiting).rejects.toMatchObject({ code: failure.code, message: failure.message, details: failure.details, cause: { message: 'No token' } });
    complete({ promptId: receipt.messageId, state: 'failed', result: { type: 'failed', steps: 0, error: failure } });
    await observed;
    await expect(service.waitRoomDelivery({ target, messageId: receipt.messageId })).rejects.toMatchObject({ code: failure.code, message: failure.message, details: failure.details, cause: { message: 'No token' } });
    await service.shutdown();
  });

  it('waits for actual room turn completion beyond the receipt retention duration', async () => {
    globalEnabled = false;
    let complete!: (value: Awaited<PromptHandle['completion']>) => void;
    const completion = new Promise<Awaited<PromptHandle['completion']>>((resolve) => { complete = resolve; });
    promptEnqueue.mockImplementationOnce(async (input) => ({
      id: input.id!, userMessageId: input.id!, createdAt: new Date().toISOString(),
      state: 'running', message: input.message, launched: Promise.resolve(undefined), completion,
    }));
    const service = ix.get(IThreadCommunicationService);
    const target = { hostId: service.hostId, workspaceId: 'workspace-b', sessionId: 'target' };
    await service.listThreads();
    vi.useFakeTimers();
    try {
      const receipt = await service.sendRoomMessage({ target, roomId: 'room-test', content: 'Room turn', idempotencyKey: 'room-1', targeted: false });
      expect(promptEnqueue.mock.calls[0]?.[0].message.origin).toMatchObject({ kind: 'room_message', targeted: false });
      let settled = false;
      const waited = service.waitRoomDelivery({ target, messageId: receipt.messageId }).then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(settled).toBe(false);
      complete({ promptId: receipt.messageId, state: 'completed', result: undefined });
      await waited;
      expect(settled).toBe(true);
      await service.shutdown();
    } finally { vi.useRealTimers(); }
  });

  it('waits for startup mailbox recovery during shutdown', async () => {
    let markRecoveryStarted!: () => void;
    const recoveryStarted = new Promise<void>((resolve) => {
      markRecoveryStarted = resolve;
    });
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    listPendingTargets.mockImplementation(async () => {
      markRecoveryStarted();
      await recoveryGate;
      return [];
    });
    const service = ix.get(IThreadCommunicationService);
    void service.listThreads().catch(() => {});
    await recoveryStarted;

    let shutdownSettled = false;
    const shutdown = service.shutdown().then(() => {
      shutdownSettled = true;
    });
    await Promise.resolve();
    expect(shutdownSettled).toBe(false);

    releaseRecovery();
    await shutdown;
    expect(shutdownSettled).toBe(true);
    await expect(service.shutdown()).resolves.toBeUndefined();
    expect(mailboxClose).not.toHaveBeenCalled();
  });

  it('propagates preparing coverage and invalidates cursors when old history is inserted', async () => {
    const history = { generation: 'example-generation', state: 'preparing' as const,
      processedMessages: 3, completedShards: 1, totalShards: 16, pending: 'all' as const };
    let changed = false;
    const read = ix.stub(IThreadMailboxStore, 'readMessages', async (input: ReadMailboxMessagesInput) => {
      if (changed) {
        expect(input.generation).toBe(history.generation);
        return { items: [], cursorExpired: true, history: { ...history, generation: 'next-generation', state: 'complete' as const } };
      }
      return { items: [], nextBefore: '0000000000000001/example-message', history };
    });
    const service = ix.get(IThreadCommunicationService);
    const first = await service.listMessages();
    expect(first).toMatchObject({ items: [], incomplete: 'history_preparing', history });
    expect(read.callCount).toBe(1);
    expect(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString())).toMatchObject({ v: 2, generation: history.generation });
    changed = true;
    await expect(service.listMessages({ cursor: first.nextCursor })).rejects.toMatchObject({ code: ErrorCodes.THREAD_CURSOR_INVALID });
    await service.shutdown();
  });

  it('does not initialize the mailbox when thread communication is disabled', async () => {
    globalEnabled = false;
    const service = ix.get(IThreadCommunicationService);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(listPendingTargets).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('isolates a permanently cold historical target from list, read and new sends', async () => {
    const service = ix.get(IThreadCommunicationService);
    const cold = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    listPendingTargets.mockResolvedValue([cold]);
    const originalClaim = ix.get(IThreadMailboxStore).claimNext;
    ix.stub(IThreadMailboxStore, 'claimNext', async (input: Parameters<IThreadMailboxStore['claimNext']>[0], options: Parameters<IThreadMailboxStore['claimNext']>[1]) => input.target.sessionId === 'source' ? {
      message: { messageId: 'historical-cold', producer: { kind: 'external_client' }, target: cold,
        content: 'old', idempotencyKey: 'old', acceptedAt: 1, targetSeq: 1 },
      consumerId: input.consumerId, fence: 1, leaseUntil: Date.now() + input.leaseMs, hostEpoch: 1,
    } : originalClaim(input, options));
    const normalResume = resume.getMockImplementation()!;
    resume.mockImplementation((id, ...rest) => id === 'source' ? new Promise(() => {}) : normalResume(id, ...rest));
    await expect(service.listThreads()).resolves.toMatchObject({ threads: expect.any(Array) });
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledWith('source', { priority: 'background' }); });
    await expect(service.readThread({ thread: target })).resolves.toMatchObject({ turns: [] });
    await expect(service.sendMessage({ target, content: 'new', idempotencyKey: 'new', deliveryTimeoutMs: 30 }))
      .resolves.toMatchObject({ delivery: 'delivered' });
    const controller = new AbortController();
    const cancelled = service.sendMessage({ target: cold, content: 'cancel waiter', idempotencyKey: 'cancel', signal: controller.signal });
    await vi.waitFor(() => { expect(events.filter(event => event === 'persist')).toHaveLength(2); });
    controller.abort();
    await expect(cancelled).resolves.toMatchObject({ delivery: 'pending' });
    expect(resume.mock.calls.filter(([id]) => id === 'source')).toHaveLength(1);
    await service.shutdown();
    expect(promptEnqueue).toHaveBeenCalledTimes(1);
  });

  it('cancels one readiness waiter without cancelling shared mailbox recovery', async () => {
    let release!: () => void;
    listPendingTargets.mockImplementation(() => new Promise(resolve => { release = () => resolve([]); }));
    const service = ix.get(IThreadCommunicationService);
    const controller = new AbortController();
    const cancelled = service.listThreads({ signal: controller.signal });
    const shared = service.listThreads();
    await vi.waitFor(() => { expect(listPendingTargets).toHaveBeenCalledOnce(); });
    controller.abort(new Error('caller cancelled'));
    await expect(cancelled).rejects.toThrow('caller cancelled');
    release();
    await expect(shared).resolves.toMatchObject({ threads: expect.any(Array) });
    expect(listPendingTargets).toHaveBeenCalledOnce();
  });

  it('counts acceptance and readiness time against the delivery wait budget', async () => {
    const accept = ix.get(IThreadMailboxStore).acceptMessage;
    ix.stub(IThreadMailboxStore, 'acceptMessage', async (input: Parameters<IThreadMailboxStore['acceptMessage']>[0], options: Parameters<IThreadMailboxStore['acceptMessage']>[1]) => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return accept(input, options);
    });
    resume.mockImplementation(() => new Promise(() => {}));
    const service = ix.get(IThreadCommunicationService);
    await service.listThreads();
    vi.useFakeTimers();
    try {
      let result: Awaited<ReturnType<IThreadCommunicationService['sendMessage']>> | undefined;
      const sending = service.sendMessage({ target: ref(service.hostId, 'workspace-b', 'target'),
        content: 'deadline', idempotencyKey: 'deadline', deliveryTimeoutMs: 20 }).then(value => { result = value; });
      await vi.advanceTimersByTimeAsync(30);
      expect(result).toMatchObject({ delivery: 'pending' });
      await sending;
      await service.shutdown();
    } finally { vi.useRealTimers(); }
  });

  it('lets a foreground target bypass a full historical recovery lane', async () => {
    const service = ix.get(IThreadCommunicationService);
    const target = ref(service.hostId, 'workspace-b', 'target');
    const cold = Array.from({ length: 4 }, (_, index) => ref(service.hostId, 'workspace-a', `cold-${index}`));
    listPendingTargets.mockResolvedValue([...cold, target]);
    ix.stub(ISessionIndex, 'get', async (id: string) => id.startsWith('cold-') ? { ...summaries['source']!, id } : summaries[id]);
    const normalClaim = ix.get(IThreadMailboxStore).claimNext;
    ix.stub(IThreadMailboxStore, 'claimNext', async (input: Parameters<IThreadMailboxStore['claimNext']>[0], options: Parameters<IThreadMailboxStore['claimNext']>[1]) => input.target.sessionId.startsWith('cold-') ? {
      message: { messageId: `old-${input.target.sessionId}`, producer: { kind: 'external_client' }, target: input.target,
        content: 'old', idempotencyKey: 'old', acceptedAt: 1, targetSeq: 1 },
      consumerId: input.consumerId, fence: 1, leaseUntil: Date.now() + input.leaseMs, hostEpoch: 1,
    } : normalClaim(input, options));
    const normalResume = resume.getMockImplementation()!;
    resume.mockImplementation((id, ...rest) => id.startsWith('cold-') ? new Promise(() => {}) : normalResume(id, ...rest));
    await service.listThreads();
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledTimes(4); });
    expect(resume.mock.calls.map(([id]) => id)).toEqual(cold.map(item => item.sessionId));
    await expect(service.sendMessage({ target, content: 'foreground', idempotencyKey: 'foreground' }))
      .resolves.toMatchObject({ delivery: 'delivered' });
    expect(promptEnqueue).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });

  it('retries disabled recovery once after enabling and shares concurrent recovery', async () => {
    globalEnabled = false;
    const service = ix.get(IThreadCommunicationService);
    await service.listThreads();
    expect(listPendingTargets).not.toHaveBeenCalled();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    listPendingTargets.mockImplementation(async () => { await gate; return []; });
    globalEnabled = true;
    const requests = [service.listThreads(), service.listThreads(), service.listThreads()];
    await vi.waitFor(() => expect(listPendingTargets).toHaveBeenCalledOnce());
    release();
    await Promise.all(requests);
    await service.listThreads();
    expect(listPendingTargets).toHaveBeenCalledOnce();
    await service.shutdown();
  });

  it('retries transient startup recovery without poisoning public readiness', async () => {
    listPendingTargets
      .mockRejectedValueOnce(new HomeRuntimeError('runtime.timeout', 'startup timeout'))
      .mockRejectedValueOnce(new HomeRuntimeError('runtime.connection_failed', 'owner transition'))
      .mockResolvedValueOnce([]);
    const service = ix.get(IThreadCommunicationService);

    await expect(service.listThreads()).rejects.toMatchObject({ code: 'runtime.timeout' });
    await expect(service.listThreads()).rejects.toMatchObject({ code: 'runtime.connection_failed' });
    await expect(service.listThreads()).resolves.toMatchObject({ threads: expect.any(Array) });
    expect(listPendingTargets).toHaveBeenCalledTimes(3);
  });

  it('startup recovery leaves pending targets owned by other mailbox hosts untouched', async () => {
    const foreign = {
      hostId: 'agent-collaboration-v2',
      workspaceId: 'session-1',
      sessionId: 'agent-target',
    };
    const claimNext = vi.fn<IThreadMailboxStore['claimNext']>(async () => undefined);
    const markUndeliverable = vi.fn<IThreadMailboxStore['markUndeliverable']>(async () => true);
    listPendingTargets.mockResolvedValue([foreign]);
    ix.stub(IThreadMailboxStore, {
      acceptMessage: async () => {
        throw new Error('unexpected accept');
      },
      claimNext,
      acknowledgeDelivery: async () => false,
      markUndeliverable,
      listPendingTargets,
      appendActivity: async (input) => ({
        seq: 1,
        epoch: 'epoch',
        kind: input.kind,
        at: Date.now(),
        reason: input.reason,
      }),
      readActivity: async () => ({ epoch: 'epoch', latestSeq: 0, activities: [] }),
      getWorkspaceOverride: async () => undefined,
      setWorkspaceOverride: async () => {},
      clearWorkspaceOverride: async () => {},
      close: mailboxClose,
    });
    const service = ix.get(IThreadCommunicationService);
    void service.listThreads().catch(() => {});

    await vi.waitFor(() => expect(listPendingTargets).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(claimNext).not.toHaveBeenCalled();
    expect(markUndeliverable).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('persists before cross-workspace resume and enqueue without injection', async () => {
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    const result = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source,
      target,
      content: 'hello',
      idempotencyKey: 'stable-key',
    });

    expect(events).toEqual(['persist', 'resume', 'enqueue', 'ack']);
    expect(result.delivery).toBe('delivered');
    expect(deliveredMessage?.producer).toEqual({ kind: 'peer_thread', source });
    expect(promptInject).not.toHaveBeenCalled();
    expect(promptEnqueue).toHaveBeenCalledWith({
      id: 'message-1',
      message: expect.objectContaining({
        role: 'user',
        content: [expect.objectContaining({ type: 'text', text: 'Message from thread "Design review" (source):\n\nhello' })],
        origin: {
          kind: 'peer_thread',
          source,
          messageId: 'message-1',
          acceptedAt: 10,
        },
      }),
    });
    expect(resume).toHaveBeenCalledWith('target', { priority: 'background' });
  });

  it('steers a queued message into the running target turn and acks it', async () => {
    promptState = 'pending';
    const service = ix.get(IThreadCommunicationService);
    const result = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: ref(service.hostId, 'workspace-a', 'source'),
      target: ref(service.hostId, 'workspace-b', 'target'),
      content: 'steered',
      idempotencyKey: 'steer-key',
    });

    expect(result.delivery).toBe('delivered');
    expect(events).toEqual(['persist', 'resume', 'enqueue', 'steer:message-1', 'ack']);
    expect(promptSteer).toHaveBeenCalledWith([result.messageId]);
    expect(promptEnqueue.mock.calls[0]?.[0]).toMatchObject({
      id: result.messageId, message: { id: result.messageId, origin: { messageId: result.messageId } },
    });
    expect(promptInject).not.toHaveBeenCalled();
    await expect(service.shutdown()).resolves.toBeUndefined();
    expect(events).toEqual(['persist', 'resume', 'enqueue', 'steer:message-1', 'ack']);
  });

  it('falls back to the queued delivery when the steer races a finished turn', async () => {
    promptState = 'pending';
    steerBehavior = 'prompt-not-found';
    const service = ix.get(IThreadCommunicationService);
    const result = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: ref(service.hostId, 'workspace-a', 'source'),
      target: ref(service.hostId, 'workspace-b', 'target'),
      content: 'raced',
      idempotencyKey: 'race-key',
    });

    expect(result.delivery).toBe('pending');
    expect(events).toEqual(['persist', 'resume', 'enqueue', 'steer:message-1']);
    expect(promptInject).not.toHaveBeenCalled();
    await expect(service.shutdown()).resolves.toBeUndefined();
    expect(events).toEqual(['persist', 'resume', 'enqueue', 'steer:message-1']);
  });

  it('returns delivery pending within bounded window when resume takes long, completing in background', async () => {
    promptState = 'pending';
    let unblockResume!: () => void;
    resume.mockImplementationOnce(() => new Promise((resolve) => {
      unblockResume = () => {
        events.push('resume');
        resolve({
          id: 'target',
          kind: LifecycleScope.Session,
          accessor: accessor([[IAgentLifecycleService, {
            create: async () => ({
              id: 'main',
              kind: LifecycleScope.Agent,
              accessor: accessor([[IAgentPromptService, {
                lookup: () => undefined,
                enqueue: promptEnqueue,
                inject: promptInject,
                steer: promptSteer,
                abort: promptAbort,
              }]]),
              dispose: () => {},
            }),
            get: () => undefined,
            list: () => [],
          } as unknown as IAgentLifecycleService]]),
          dispose: () => {},
        } as ISessionScopeHandle);
      };
    }));

    const service = ix.get(IThreadCommunicationService);
    const result = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: ref(service.hostId, 'workspace-a', 'source'),
      target: ref(service.hostId, 'workspace-b', 'target'),
      content: 'slow-resume',
      idempotencyKey: 'slow-resume-key',
      deliveryTimeoutMs: 20,
    });

    expect(result.delivery).toBe('pending');
    expect(events).toEqual(['persist']);
    expect(result.deduplicated).toBe(false);

    unblockResume();
    await vi.waitFor(() => expect(events).toEqual(['persist', 'resume', 'enqueue', 'steer:message-1', 'ack']));
    await expect(service.shutdown()).resolves.toBeUndefined();
  });

  it('preserves normal fast-delivery wait by default on bridged peer messages while honoring explicit deliveryTimeoutMs', async () => {
    promptState = 'pending';
    resume.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            events.push('resume-normal');
            resolve({
              id: 'target',
              kind: LifecycleScope.Session,
              accessor: accessor([[IAgentLifecycleService, {
                create: async () => ({
                  id: 'main',
                  kind: LifecycleScope.Agent,
                  accessor: accessor([[IAgentPromptService, {
                    lookup: () => undefined,
                    enqueue: promptEnqueue,
                    inject: promptInject,
                    steer: promptSteer,
                    abort: promptAbort,
                  }]]),
                  dispose: () => {},
                }),
                get: () => undefined,
                list: () => [],
              } as unknown as IAgentLifecycleService]]),
              dispose: () => {},
            } as ISessionScopeHandle);
          }, 150);
        }),
    );

    let unblockResume!: () => void;
    resume.mockImplementationOnce(() => new Promise((resolve) => {
      unblockResume = () => {
        events.push('resume');
        resolve({
          id: 'target',
          kind: LifecycleScope.Session,
          accessor: accessor([[IAgentLifecycleService, {
            create: async () => ({
              id: 'main',
              kind: LifecycleScope.Agent,
              accessor: accessor([[IAgentPromptService, {
                lookup: () => undefined,
                enqueue: promptEnqueue,
                inject: promptInject,
                steer: promptSteer,
                abort: promptAbort,
              }]]),
              dispose: () => {},
            }),
            get: () => undefined,
            list: () => [],
          } as unknown as IAgentLifecycleService]]),
          dispose: () => {},
        } as ISessionScopeHandle);
      };
    }));

    const service = ix.get(IThreadCommunicationService);
    const space = spaceThreadCapability(service);
    space[SPACE_THREAD_ROUTER]({
      create: async () => { throw new Error('unused'); },
      list: async () => ({ threads: [] }),
      read: async () => { throw new Error('unused'); },
      send: async () => { throw new Error('unused'); },
      wait: async () => { throw new Error('unused'); },
      beforeDelivery: async () => 'deliver',
    });

    const delivered = await space[ACCEPT_BRIDGED_THREAD_MESSAGE]({
      producer: {
        kind: 'bridged_peer',
        source: { hostId: 'remote-host', workspaceId: 'workspace-a', sessionId: 'source' },
        bridgeId: '00000000-0000-4000-8000-000000000001',
        revision: 1,
        sourceHomeId: '00000000-0000-4000-8000-000000000002',
        targetHomeId: '00000000-0000-4000-8000-000000000003',
        location: 'network',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        sourceSeq: 1,
        causeId: 'cause-normal',
        hop: 0,
      },
      target: ref(service.hostId, 'workspace-b', 'target'),
      content: 'bridged-normal-resume',
      idempotencyKey: 'bridged-normal-resume-key',
    });
    expect(delivered.delivery).toBe('delivered');

    events.length = 0;
    const started = performance.now();
    const result = await space[ACCEPT_BRIDGED_THREAD_MESSAGE]({
      producer: {
        kind: 'bridged_peer',
        source: { hostId: 'remote-host', workspaceId: 'workspace-a', sessionId: 'source' },
        bridgeId: '00000000-0000-4000-8000-000000000001',
        revision: 1,
        sourceHomeId: '00000000-0000-4000-8000-000000000002',
        targetHomeId: '00000000-0000-4000-8000-000000000003',
        location: 'network',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        sourceSeq: 2,
        causeId: 'cause-1',
        hop: 0,
      },
      target: ref(service.hostId, 'workspace-b', 'target'),
      content: 'bridged-slow-resume',
      idempotencyKey: 'bridged-slow-resume-key',
      deliveryTimeoutMs: 50,
    });
    const elapsedMs = performance.now() - started;

    expect(result.delivery).toBe('pending');
    expect(elapsedMs).toBeLessThan(1_000);
    expect(events).toEqual(['persist']);

    unblockResume();
    await vi.waitFor(() => expect(events).toEqual(['persist', 'resume', 'enqueue', 'steer:message-1', 'ack']));
    await expect(service.shutdown()).resolves.toBeUndefined();
  });

  it('returns delivery pending immediately on caller signal abort without deleting accepted message', async () => {
    promptState = 'pending';
    let unblockSteer!: () => void;
    promptSteer.mockImplementationOnce(() => new Promise((resolve) => {
      unblockSteer = () => {
        events.push('steer:message-1');
        resolve([]);
      };
    }));

    const ac = new AbortController();
    const service = ix.get(IThreadCommunicationService);
    const sendPromise = peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: ref(service.hostId, 'workspace-a', 'source'),
      target: ref(service.hostId, 'workspace-b', 'target'),
      content: 'aborted-call',
      idempotencyKey: 'aborted-key',
      signal: ac.signal,
    });

    await vi.waitFor(() => expect(events).toContain('enqueue'));
    ac.abort();
    const result = await sendPromise;
    expect(result.delivery).toBe('pending');
    expect(events).toEqual(['persist', 'resume', 'enqueue']);

    unblockSteer();
    await vi.waitFor(() => expect(events).toEqual(['persist', 'resume', 'enqueue', 'steer:message-1', 'ack']));
    await expect(service.shutdown()).resolves.toBeUndefined();
  });

  it('treats a raw external source claim as data outside the accepted authority shape', async () => {
    const service = ix.get(IThreadCommunicationService);
    const forged = ref(service.hostId, 'workspace-a', 'source');
    const result = await service.sendMessage({
      source: forged,
      target: ref(service.hostId, 'workspace-b', 'target'),
      content: 'external input',
      idempotencyKey: 'external-key',
    } as never);

    expect(result.delivery).toBe('delivered');
    expect((service as unknown as Record<string, unknown>)['sendPeerThreadMessage']).toBeUndefined();
    expect(deliveredMessage?.producer).toEqual({ kind: 'external_client' });
    expect(deliveredMessage).not.toHaveProperty('source');
    expect(promptEnqueue).toHaveBeenCalledWith({
      id: 'message-1',
      message: expect.objectContaining({
        role: 'user',
        origin: { kind: 'external_thread', messageId: 'message-1', acceptedAt: expect.any(Number) },
      }),
    });
    const prompt = promptEnqueue.mock.calls[0]![0].message;
    wireRecords = [
      { type: 'turn.prompt', input: prompt.content, origin: prompt.origin },
      { type: 'turn.ended', turnId: 0, reason: 'completed' },
    ];
    const read = await readPrepared(service, {
      thread: ref(service.hostId, 'workspace-b', 'target'),
      limit: 10,
    });
    expect(read.turns).toEqual([
      expect.objectContaining({ origin: 'external', input: 'external input' }),
    ]);
    expect(read.turns[0]?.peer).toBeUndefined();
  });

  it('returns a coded limit error when the durable target backlog is full', async () => {
    acceptError = new ThreadMailboxBacklogError(2);
    const service = ix.get(IThreadCommunicationService);

    await expect(service.sendMessage({
      target: ref(service.hostId, 'workspace-b', 'target'),
      content: 'blocked by backlog',
      idempotencyKey: 'backlog-key',
    })).rejects.toMatchObject({
      code: ErrorCodes.THREAD_LIMIT_EXCEEDED,
      details: { limit: 2 },
    });
    expect(resume).not.toHaveBeenCalled();
  });

  it.each([
    [{ busy: true, executing: false, mainTurnActive: false }, 'idle'],
    [{ busy: true, executing: true, mainTurnActive: false }, 'running'],
    [{ busy: true, mainTurnActive: true }, 'running'],
    [{ busy: true, mainTurnActive: false }, 'idle'],
    [{ busy: true }, 'unknown'],
    [{ busy: true, executing: false, mainTurnActive: false, cleanupPending: true }, 'cleanup_pending'],
    [{ busy: true, executing: true, mainTurnActive: true, cleanupPending: true }, 'cleanup_pending'],
  ] as const)('projects live execution and cleanup facts into thread summaries: %j', async (activity, expected) => {
    const live: ISessionScopeHandle = {
      id: 'target', kind: LifecycleScope.Session,
      accessor: accessor([[ISessionActivityView, { state: () => activity }]]), dispose: () => {},
    };
    ix.stub(ISessionManager, 'get', (id: string) => id === 'target' ? live : undefined);
    const service = ix.get(IThreadCommunicationService);
    const listed = await service.listThreads();
    expect(listed.threads.find((thread) => thread.ref.sessionId === 'target')?.state).toBe(expected);
    expect(listed.threads.find((thread) => thread.ref.sessionId === 'source')?.state).toBe('cold');
    expect(resume).not.toHaveBeenCalled();
  });

  it('applies global-off before workspace overrides and excludes disabled workspaces', async () => {
    const service = ix.get(IThreadCommunicationService);
    workspaceOverrides.set('workspace-b', false);
    const listed = await service.listThreads();
    expect(listed.threads.map((thread) => thread.ref.workspaceId)).toEqual(['workspace-a']);
    const caller = { workspaceId: 'workspace-b', sessionId: 'caller' };
    ix.get(ICapabilitySnapshotService).memoryAvailable(caller.workspaceId, caller.sessionId);
    globalEnabled = false;
    workspaceOverrides.set('workspace-b', true);
    expect(await service.isWorkspaceEnabled('workspace-b', caller)).toBe(true);
    expect(await service.isWorkspaceEnabled('workspace-b')).toBe(false);
    ix.get(ICapabilitySnapshotService).refresh(caller.workspaceId, caller.sessionId);
    expect(await service.isWorkspaceEnabled('workspace-b', caller)).toBe(false);
    expect(await service.listThreads()).toEqual({ threads: [] });
  });

  it('keeps ThreadCreate available independently of communication tools', async () => {
    const snapshots = ix.get(ICapabilitySnapshotService);
    await snapshots.ready;
    const names = ['ThreadList', 'ThreadRead', 'ThreadSend', 'ThreadWait'];
    const sessionId = 'tools-snapshot';
    for (const name of names) expect(snapshots.toolAvailable(name, 'workspace-a', sessionId)).toBe(true);
    globalEnabled = false;
    for (const name of names) expect(snapshots.toolAvailable(name, 'workspace-a', sessionId)).toBe(true);
    snapshots.refresh('workspace-a', sessionId);
    for (const name of names) expect(snapshots.toolAvailable(name, 'workspace-a', sessionId)).toBe(false);
    expect(snapshots.toolAvailable('ThreadCreate', 'workspace-a', sessionId)).toBe(true);
  });

  it('uses the caller session snapshot for App-scoped Thread APIs', async () => {
    const service = ix.get(IThreadCommunicationService);
    const snapshots = ix.get(ICapabilitySnapshotService);
    await snapshots.ready;
    const a = { workspaceId: 'workspace-a', sessionId: 'session-a' };
    const b = { workspaceId: 'workspace-a', sessionId: 'session-b' };
    snapshots.memoryAvailable(a.workspaceId, a.sessionId);
    snapshots.memoryAvailable(b.workspaceId, b.sessionId);
    globalEnabled = false;
    snapshots.refresh(b.workspaceId, b.sessionId);
    expect(await service.isWorkspaceEnabled('workspace-a', a)).toBe(true);
    expect((await service.listThreads({ caller: a })).threads.length).toBeGreaterThan(0);
    expect(await service.isWorkspaceEnabled('workspace-a', b)).toBe(false);
    expect(await service.listThreads({ caller: b })).toEqual({ threads: [] });
    expect(await service.isWorkspaceEnabled('workspace-a')).toBe(false);
    snapshots.refresh(a.workspaceId, a.sessionId);
    expect(await service.isWorkspaceEnabled('workspace-a', a)).toBe(false);
  });

  it('checks workspace communication once per listing and refreshes it for the next listing', async () => {
    const rows = Array.from({ length: 50 }, (_, index) => summary(`page-${index}`, 'workspace-a', 50 - index));
    ix.stub(ISessionIndex, { listRecent: async () => ({ items: rows }) });
    const checks = ix.stub(IThreadMailboxStore, 'getWorkspaceOverride', async (workspaceId: string) => workspaceOverrides.get(workspaceId));
    const service = ix.get(IThreadCommunicationService);
    expect((await service.listThreads({ limit: 50 })).threads).toHaveLength(50);
    expect(checks.callCount).toBe(1);
    workspaceOverrides.set('workspace-a', false);
    expect((await service.listThreads({ limit: 50 })).threads).toEqual([]);
    expect(checks.callCount).toBe(2);
  });

  it('paginates every enabled session when the requested limit is smaller than the index page', async () => {
    const rows: SessionSummary[] = [
      summary('page-a', 'workspace-a', 5),
      summary('page-disabled', 'workspace-disabled', 4),
      summary('page-b', 'workspace-a', 3),
      summary('page-c', 'workspace-a', 2),
    ];
    workspaceOverrides.set('workspace-disabled', false);
    ix.stub(ISessionIndex, {
      get: async (id: string) => rows.find((row) => row.id === id),
      listRecent: async (query) => {
        const start = query.before === undefined
          ? 0
          : Math.max(0, rows.findIndex((row) => row.id === query.before) + 1);
        const items = rows.slice(start, start + (query.limit ?? rows.length));
        return {
          items,
          nextCursor: start + items.length < rows.length ? items.at(-1)?.id : undefined,
        };
      },
    });
    const service = ix.get(IThreadCommunicationService);

    const first = await service.listThreads({ limit: 2 });
    expect(first.threads.map((thread) => thread.ref.sessionId)).toEqual(['page-a', 'page-b']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await service.listThreads({ limit: 2, cursor: first.nextCursor });
    expect(second.threads.map((thread) => thread.ref.sessionId)).toEqual(['page-c']);
    expect(second.nextCursor).toBeUndefined();
  });

  it('excludes private sessions from ThreadList inventory and keeps private ids out of cursors', async () => {
    const rows = [
      summary('visible-a', 'workspace-a', 5),
      { ...summary('private-a', 'workspace-a', 4), private: true },
      summary('visible-b', 'workspace-a', 3),
      { ...summary('private-b', 'workspace-a', 2), private: true },
      summary('visible-c', 'workspace-a', 1),
    ];
    ix.stub(ISessionIndex, {
      get: async (id: string) => rows.find((row) => row.id === id),
      listRecent: async (query) => {
        const start = query.before === undefined ? 0 : Math.max(0, rows.findIndex((row) => row.id === query.before) + 1);
        const items = rows.slice(start, start + (query.limit ?? rows.length));
        return { items, nextCursor: start + items.length < rows.length ? items.at(-1)?.id : undefined };
      },
    });
    const service = ix.get(IThreadCommunicationService);
    const first = await service.listThreads({ limit: 1 });
    expect(first.threads.map((thread) => thread.ref.sessionId)).toEqual(['visible-a']);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')).toContain('visible-a');
    expect(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')).not.toContain('private');
    const second = await service.listThreads({ limit: 1, cursor: first.nextCursor });
    expect(second.threads.map((thread) => thread.ref.sessionId)).toEqual(['visible-b']);
    const third = await service.listThreads({ limit: 1, cursor: second.nextCursor });
    expect(third.threads.map((thread) => thread.ref.sessionId)).toEqual(['visible-c']);
    expect(third.nextCursor).toBeUndefined();
    const own = await service.listThreads({ caller: { sessionId: 'private-a', workspaceId: 'workspace-a' } });
    expect(own.threads.map((thread) => thread.ref.sessionId)).toContain('private-a');
  });

  it('drops peer message history whenever either local endpoint is private or a deleted private session', async () => {
    ix.stub(ISessionIndex, {
      get: async (id: string) => id === 'deleted-private' ? undefined : ({ ...summary(id, 'workspace-a', 1), private: id.startsWith('private-') }),
    });
    await ix.get(IAtomicDocumentStore).set(
      `${RETAINED_USAGE_SCOPE}/${DELETED_PRIVACY_DIR}`,
      deletedPrivacyKey('workspace-a', 'deleted-private'),
      { id: 'deleted-private', workspaceId: 'workspace-a' },
    );
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'private-source');
    const deletedSource = ref(service.hostId, 'workspace-a', 'deleted-private');
    const target = ref(service.hostId, 'workspace-a', 'private-target');
    const publicSource = ref(service.hostId, 'workspace-a', 'public-source');
    const publicTarget = ref(service.hostId, 'workspace-a', 'public-target');
    const message = (messageId: string, from: ThreadRef, to: ThreadRef) => ({ messageId,
      producer: { kind: 'peer_thread' as const, source: from }, target: to,
      content: messageId, idempotencyKey: messageId, acceptedAt: 1, targetSeq: 1 });
    const records = [message('private-source-message', source, publicTarget),
      message('deleted-private-message', deletedSource, publicTarget),
      message('private-target-message', publicSource, target), message('public-pair-message', publicSource, publicTarget)];
    ix.stub(IThreadMailboxStore, 'readMessages', async () => ({
      items: records.map((entry, index) => ({ message: entry, delivery: 'delivered' as const, order: `${index + 1}` })),
      history: { generation: 'generation', state: 'complete' as const, processedMessages: 4, completedShards: 1, totalShards: 1 },
    }));
    const page = await service.listMessages({ workspaceId: 'workspace-a' });
    expect(page.items.map((item) => item.messageId)).toEqual(['public-pair-message']);
  });

  it('reads only completed displayable main turns from a cold thread', async () => {
    const service = ix.get(IThreadCommunicationService);
    const peerSource = ref(service.hostId, 'workspace-a', 'source');
    wireRecords = [
      { type: 'turn.prompt', time: 10, input: [{ type: 'text', text: 'user input' }], origin: { kind: 'user' } },
      {
        type: 'context.append_loop_event',
        event: { type: 'content.part', stepUuid: 'step-0', turnId: '0', part: { type: 'text', text: 'answer' } },
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'tool.call', stepUuid: 'step-0', turnId: '0', toolCallId: 'tool-1', name: 'Read' },
      },
      { type: 'turn.ended', time: 20, turnId: 0, reason: 'completed' },
      { type: 'turn.prompt', time: 30, input: [{ type: 'text', text: 'internal' }], origin: { kind: 'system_trigger', name: 'goal_continuation' } },
      {
        type: 'context.append_loop_event',
        event: { type: 'content.part', stepUuid: 'step-1', turnId: '1', part: { type: 'text', text: 'hidden' } },
      },
      { type: 'turn.ended', time: 40, turnId: 1, reason: 'completed' },
      {
        type: 'turn.prompt',
        time: 50,
        input: [{ type: 'text', text: 'peer input' }],
        origin: { kind: 'peer_thread', source: peerSource, messageId: 'peer-1', acceptedAt: 49 },
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'content.part', stepUuid: 'step-2', turnId: '2', part: { type: 'text', text: 'peer answer' } },
      },
      { type: 'turn.ended', time: 60, turnId: 2, reason: 'failed' },
    ];

    const result = await readPrepared(service, {
      thread: ref(service.hostId, 'workspace-b', 'target'),
      limit: 10,
    });

    expect(result.turns).toEqual([
      expect.objectContaining({ turnId: 0, origin: 'user', input: 'user input', output: 'answer' }),
      expect.objectContaining({
        turnId: 2,
        origin: 'peer',
        input: 'peer input',
        output: 'peer answer',
        peer: { source: peerSource, messageId: 'peer-1' },
      }),
    ]);
    expect(resume).not.toHaveBeenCalled();
  });

  it('reads persisted created-thread, unknown and mixed input without claiming human or peer identity', async () => {
    const service = ix.get(IThreadCommunicationService);
    const origins = [{ kind: 'system_trigger', name: 'thread_create' }, { kind: 'unknown' }, { kind: 'merged', origins: [{ kind: 'user' }, { kind: 'external_thread', messageId: 'example-external', acceptedAt: 1 }] }];
    wireRecords = origins.flatMap((origin, turnId) => [
      { type: 'turn.prompt', time: turnId * 10 + 1, input: [{ type: 'text', text: `Input ${turnId}` }], origin },
      { type: 'context.append_loop_event', event: { type: 'content.part', stepUuid: `step-${turnId}`, turnId: String(turnId), part: { type: 'text', text: `Answer ${turnId}` } } },
      { type: 'turn.ended', time: turnId * 10 + 2, turnId, reason: 'completed' },
    ]);
    const read = await readPrepared(service, { thread: ref(service.hostId, 'workspace-b', 'target'), limit: 10 });
    expect(read.turns.map((turn) => [turn.origin, turn.input, turn.output])).toEqual([
      ['thread_created', 'Input 0', 'Answer 0'], ['unknown', 'Input 1', 'Answer 1'], ['mixed', 'Input 2', 'Answer 2'],
    ]);
    expect(read.turns.every((turn) => turn.peer === undefined)).toBe(true);
    expect(resume).not.toHaveBeenCalled();
  });

  it('reconstructs queued cancellation holes with the authoritative turn clock', async () => {
    const service = ix.get(IThreadCommunicationService);
    wireRecords = [
      { type: 'turn.prompt', input: [{ type: 'text', text: 'zero' }], origin: { kind: 'user' } },
      { type: 'turn.ended', turnId: 0, reason: 'completed' },
      { type: 'turn.cancel', turnId: 2, target: 'queued' },
      { type: 'turn.prompt', input: [{ type: 'text', text: 'one' }], origin: { kind: 'user' } },
      { type: 'turn.ended', turnId: 1, reason: 'completed' },
      { type: 'turn.cancel', turnId: 3, target: 'queued' },
      { type: 'turn.prompt', input: [{ type: 'text', text: 'four' }], origin: { kind: 'user' } },
      { type: 'turn.ended', turnId: 4, reason: 'failed' },
      {
        type: 'context.append_loop_event',
        event: { type: 'content.part', stepUuid: 'legacy', turnId: '5', part: { type: 'text', text: 'legacy' } },
      },
      { type: 'turn.prompt', input: [{ type: 'text', text: 'six' }], origin: { kind: 'user' } },
      { type: 'turn.ended', turnId: 6, reason: 'completed' },
    ];

    const result = await readPrepared(service, {
      thread: ref(service.hostId, 'workspace-b', 'target'),
      limit: 10,
    });
    expect(result.turns.map((turn) => ({ turnId: turn.turnId, input: turn.input }))).toEqual([
      { turnId: 0, input: 'zero' },
      { turnId: 1, input: 'one' },
      { turnId: 4, input: 'four' },
      { turnId: 6, input: 'six' },
    ]);
  });

  it('preserves a legacy older-turn boundary through preparation and an append-pinned cursor', async () => {
    const service = ix.get(IThreadCommunicationService);
    const thread = ref(service.hostId, 'workspace-b', 'target');
    wireRecords = [
      ...Array.from({ length: 10_001 }, () => ({ type: 'fixture.padding' })),
      ...[0, 1, 2].flatMap((turnId) => [
        { type: 'turn.prompt', input: [{ type: 'text', text: `Input ${turnId}` }], origin: { kind: 'user' } },
        { type: 'turn.ended', turnId, reason: 'completed' },
      ]),
    ];
    const legacy = Buffer.from(JSON.stringify({ v: 1, kind: 'read', beforeTurnId: 2, thread: [service.hostId, 'workspace-b', 'target'].join('\u0000') })).toString('base64url');
    const preparing = await service.readThread({ thread, limit: 1, cursor: legacy });
    expect(preparing).toMatchObject({ turns: [], incomplete: 'history_preparing', nextCursor: expect.any(String) });
    const first = await readPrepared(service, { thread, limit: 1, cursor: preparing.nextCursor });
    expect(first.incomplete).toBeUndefined();
    expect(first.turns.map((turn) => turn.turnId)).toEqual([1]);
    wireRecords.push(
      { type: 'turn.prompt', input: [{ type: 'text', text: 'new input' }], origin: { kind: 'user' } },
      { type: 'turn.ended', turnId: 3, reason: 'completed' },
    );
    const next = await readPrepared(service, { thread, limit: 1, cursor: first.nextCursor });
    expect(next.turns.map((turn) => turn.turnId)).toEqual([0]);
    expect(next.nextCursor).toBeUndefined();
    expect((await readPrepared(service, { thread, limit: 1 })).turns.map((turn) => turn.turnId)).toEqual([3]);
  });

  it('auto-resolves missing workspaceId, loops bounded history_preparing on first read, and falls back to discoverAndRead for bare remote ids', async () => {
    const service = ix.get(IThreadCommunicationService);
    wireRecords = [
      ...Array.from({ length: 10_001 }, () => ({ type: 'fixture.padding' })),
      { type: 'turn.prompt', input: [{ type: 'text', text: 'Auto workspace input' }], origin: { kind: 'user' } },
      { type: 'turn.ended', turnId: 0, reason: 'completed' },
    ];
    const localPage = await service.readThread({
      thread: { hostId: '', workspaceId: '', sessionId: 'target' },
      limit: 5,
    });
    expect(localPage.incomplete).toBeUndefined();
    expect(localPage.thread).toEqual({ hostId: service.hostId, workspaceId: 'workspace-b', sessionId: 'target' });
    expect(localPage.turns.map((turn) => turn.turnId)).toEqual([0]);

    const discoveredRef = {
      hostId: 'remote-macbook-host',
      workspaceId: 'wd_remote_oracle',
      sessionId: 'session_remote_only',
      bridgeId: '11111111-2222-4333-8444-555555555555',
      connectionId: '66666666-7777-4888-8999-aaaaaaaaaaaa',
    };
    const discoverAndRead = vi.fn(async () => ({
      thread: discoveredRef,
      turns: [],
      view: {},
    }));
    spaceThreadCapability(service)[SPACE_THREAD_ROUTER]({
      create: async () => { throw new Error('unused'); },
      list: async () => ({ threads: [] }),
      read: async () => { throw new Error('unused'); },
      discoverAndRead,
      send: async () => { throw new Error('unused'); },
      wait: async () => ({ threads: [], timedOut: true }),
      beforeDelivery: async () => 'deliver',
    });
    const discovered = await service.readThread({
      caller: { workspaceId: 'workspace-a', sessionId: 'source' },
      thread: { hostId: '', workspaceId: '', sessionId: 'session_remote_only' },
      limit: 5,
    });
    expect(discoverAndRead).toHaveBeenCalledTimes(1);
    expect(discovered.thread).toEqual(discoveredRef);
  });

  it('serves local content refs without resuming the thread or dropping the bounded continuation', async () => {
    const service = ix.get(IThreadCommunicationService);
    const thread = ref(service.hostId, 'workspace-b', 'target');
    const output = 'z'.repeat(20_000);
    wireRecords = [
      { type: 'turn.prompt', input: [{ type: 'text', text: 'input' }], origin: { kind: 'user' } },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: '0', part: { type: 'text', text: output } } },
      { type: 'turn.ended', turnId: 0, reason: 'completed' },
    ];
    const page = await readPrepared(service, { thread, limit: 1 });
    const turn = page.turns[0]!;
    const first = await readPrepared(service, { thread, contentRef: turn.contentRefs![0] });
    expect(first.turns).toEqual([]);
    expect(first.view?.segment?.value).toBe(output.slice(512, 512 + 16_384));
    const last = await readPrepared(service, { thread, contentRef: first.view!.segment!.next });
    expect(last.view?.segment?.next).toBeUndefined();
    expect([turn.output, first.view!.segment!.value, last.view!.segment!.value].join('')).toBe(output);
    expect(resume).not.toHaveBeenCalled();
  });

  it('baselines a missing activity cursor and suppresses repeated terminal output', async () => {
    const service = ix.get(IThreadCommunicationService);
    const thread = ref(service.hostId, 'workspace-b', 'target');
    activityEvents.push({
      seq: 1,
      epoch: 'epoch',
      kind: 'terminal',
      at: 1,
      reason: 'completed',
    });
    const baseline = await service.waitThreads({ threads: [{ thread }], timeoutMs: 0 });
    expect(baseline).toMatchObject({ timedOut: true, threads: [{ activities: [] }] });
    activityEvents.push({
      seq: 2,
      epoch: 'epoch',
      kind: 'terminal',
      at: 2,
      reason: 'failed',
    });
    const woke = await service.waitThreads({
      threads: [{ thread, cursor: baseline.threads[0]!.cursor }],
      timeoutMs: 0,
    });
    expect(woke).toMatchObject({ timedOut: false, threads: [{ activities: [{ seq: 2 }] }] });
    const repeated = await service.waitThreads({
      threads: [{ thread, cursor: woke.threads[0]!.cursor }],
      timeoutMs: 0,
    });
    expect(repeated).toMatchObject({ timedOut: true, threads: [{ activities: [] }] });
  });

  it('waits on long workspace and session identities without leaving teardown operations', async () => {
    ix.stub(IThreadMailboxStore, inMemoryMailbox());
    const service = ix.get(IThreadCommunicationService);
    const thread = ref(service.hostId, `workspace-${'w'.repeat(300)}`, `session-${'s'.repeat(300)}`);

    const woke = await service.waitThreads({ threads: [{ thread }], timeoutMs: 0 });
    expect(woke).toMatchObject({
      timedOut: false,
      threads: [{ thread, activities: [{ kind: 'lifecycle', reason: 'deleted' }] }],
    });
    const repeated = await service.waitThreads({
      threads: [{ thread, cursor: woke.threads[0]!.cursor }],
      timeoutMs: 0,
    });
    expect(repeated).toMatchObject({ timedOut: true, threads: [{ activities: [] }] });
  });

  it('rejects a wait cursor older than retained activity with a resync cursor', async () => {
    const mailbox = inMemoryMailbox({ activityRetainedLimit: 2 });
    ix.stub(IThreadMailboxStore, mailbox);
    const service = ix.get(IThreadCommunicationService);
    const thread = ref(service.hostId, 'workspace-b', 'target');
    const baseline = await service.waitThreads({ threads: [{ thread }], timeoutMs: 0 });
    for (let index = 0; index < 3; index++) {
      await mailbox.appendActivity({
        target: thread,
        kind: 'terminal',
        reason: `event-${index}`,
      });
    }

    const expiredErr = await service.waitThreads({
      threads: [{ thread, cursor: baseline.threads[0]!.cursor }],
      timeoutMs: 0,
    }).catch((error: unknown) => error);
    expect(expiredErr).toMatchObject({
      code: ErrorCodes.THREAD_CURSOR_INVALID,
      details: { resyncCursor: expect.any(String) },
    });
    const resyncCursor = (expiredErr as Error2).details?.['resyncCursor'] as string;
    const replayed = await service.waitThreads({
      threads: [{ thread, cursor: resyncCursor }],
      timeoutMs: 0,
    });
    expect(replayed.timedOut).toBe(false);
    expect(replayed.threads[0]!.activities.map((item) => item.reason)).toEqual(['event-1', 'event-2']);
  });

  it.each([
    { transition: 'close' as const, lifecycleReason: 'closed' },
    { transition: 'archive' as const, lifecycleReason: 'archived' },
  ])('detaches $transition session activity and reattaches exactly once after restore', async ({
    transition,
    lifecycleReason,
  }) => {
    const created = new Emitter<SessionCreatedEvent>();
    const closed = new Emitter<SessionClosedEvent>();
    const archived = new Emitter<SessionArchivedEvent>();
    const firstActivity = new Emitter<SessionActivityChangedEvent>();
    const resumedActivity = new Emitter<SessionActivityChangedEvent>();
    const firstHandle = observedSessionHandle('observed', 'workspace-b', firstActivity);
    const resumedHandle = observedSessionHandle('observed', 'workspace-b', resumedActivity);
    const live = new Map<string, ISessionScopeHandle>([['observed', firstHandle]]);
    ix.stub(ISessionManager, {
      _serviceBrand: undefined,
      resume,
      list: () => [...live.values()],
      get: (sessionId: string) => live.get(sessionId),
      onDidCreateSession: created.event,
      onDidForkSession: Event.None,
      onDidArchiveSession: archived.event,
      onDidCloseSession: closed.event,
    } as unknown as ISessionManager);
    const service = ix.get(IThreadCommunicationService);

    live.delete('observed');
    if (transition === 'close') closed.fire({ sessionId: 'observed' });
    else archived.fire({ sessionId: 'observed' });
    await vi.waitFor(() =>
      expect(activityEvents.map((event) => event.reason)).toEqual([lifecycleReason]),
    );
    const baseline = await service.waitThreads({
      threads: [{ thread: ref(service.hostId, 'workspace-b', 'observed') }],
      timeoutMs: 0,
    });
    const beforeOldActivity = activityEvents.length;
    firstActivity.fire({
      cause: 'turn_ended',
      state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
    });
    await Promise.resolve();
    expect(activityEvents).toHaveLength(beforeOldActivity);

    live.set('observed', resumedHandle);
    created.fire({ sessionId: 'observed', handle: resumedHandle, source: 'resume' });
    created.fire({ sessionId: 'observed', handle: resumedHandle, source: 'resume' });
    resumedActivity.fire({
      cause: 'turn_ended',
      state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'failed' },
    });
    await vi.waitFor(() => expect(activityEvents).toHaveLength(beforeOldActivity + 1));
    const woke = await service.waitThreads({
      threads: [{
        thread: ref(service.hostId, 'workspace-b', 'observed'),
        cursor: baseline.threads[0]!.cursor,
      }],
      timeoutMs: 0,
    });
    expect(woke).toMatchObject({
      timedOut: false,
      threads: [{ activities: [{ kind: 'terminal', reason: 'failed' }] }],
    });
  });

  it('lists 50 threads from 10,000 sessions in O(page) and attaches/detaches 1,000 observed sessions in O(1)', async () => {
    const total = 10_000;
    const allSummaries: SessionSummary[] = Array.from({ length: total }, (_, index) =>
      summary(`sess-${index.toString().padStart(5, '0')}`, `ws-${index % 25}`, 1_700_000_000_000 - index),
    );
    let listRecentCalls = 0;
    let itemsScanned = 0;
    ix.stub(ISessionIndex, {
      get: async (sessionId: string) => allSummaries.find((item) => item.id === sessionId),
      listRecent: async (options?: { limit?: number; cursor?: string }) => {
        listRecentCalls += 1;
        const offset = options?.cursor === undefined ? 0 : Number(options.cursor);
        const limit = options?.limit ?? 50;
        const items = allSummaries.slice(offset, offset + limit);
        itemsScanned += items.length;
        const nextOffset = offset + items.length;
        return {
          items,
          nextCursor: nextOffset < allSummaries.length ? String(nextOffset) : undefined,
        };
      },
    } as unknown as ISessionIndex);

    const created = new Emitter<SessionCreatedEvent>();
    const closed = new Emitter<SessionClosedEvent>();
    const live = new Map<string, ISessionScopeHandle>();
    ix.stub(ISessionManager, {
      _serviceBrand: undefined,
      resume,
      list: () => [...live.values()],
      get: (sessionId: string) => live.get(sessionId),
      onDidCreateSession: created.event,
      onDidForkSession: Event.None,
      onDidArchiveSession: Event.None,
      onDidCloseSession: closed.event,
    } as unknown as ISessionManager);

    const service = ix.get(IThreadCommunicationService);
    const listStart = performance.now();
    const page = await service.listThreads({ limit: 50 });
    const listMs = performance.now() - listStart;
    expect(page.threads).toHaveLength(50);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(listRecentCalls).toBe(1);
    expect(itemsScanned).toBeLessThanOrEqual(100);
    expect(listMs).toBeLessThan(100);

    const lifecycleStart = performance.now();
    const activities: Emitter<SessionActivityChangedEvent>[] = [];
    for (let i = 0; i < 1_000; i++) {
      const activity = new Emitter<SessionActivityChangedEvent>();
      activities.push(activity);
      const id = `obs-${i}`;
      const handle = observedSessionHandle(id, `ws-${i % 10}`, activity);
      live.set(id, handle);
      created.fire({ sessionId: id, handle, source: 'resume' });
    }
    for (let i = 0; i < 1_000; i++) {
      const id = `obs-${i}`;
      live.delete(id);
      closed.fire({ sessionId: id });
    }
    const lifecycleMs = performance.now() - lifecycleStart;
    expect(lifecycleMs).toBeLessThan(200);
    for (const activity of activities) activity.dispose();
    created.dispose();
    closed.dispose();
    console.log('thread-comm-10k-scale', {
      totalSessions: total,
      listMs: Number(listMs.toFixed(2)),
      listRecentCalls,
      itemsScanned,
      lifecycle1kMs: Number(lifecycleMs.toFixed(2)),
    });
  });

  it.each(['hot', 'released', 'deleted'])('keeps terminal watch delivery bound to the originating agent across cursor resync: %s', async (residency) => {
    const mainEnqueued: string[] = [];
    const subEnqueued: string[] = [];
    const makePrompt = (sink: string[]) =>
      ({
        lookup: () => undefined,
        enqueue: vi.fn(async (input: { readonly id: string; readonly message: { readonly content: readonly { readonly text?: string }[] } }) => {
          const text = input.message.content.map((part) => part.text ?? '').join('');
          sink.push(text);
          return {
            id: input.id,
            userMessageId: input.id,
            createdAt: new Date().toISOString(),
            state: 'running',
            message: input.message,
            launched: Promise.resolve(undefined),
            completion: new Promise(() => {}),
          } as unknown as PromptHandle;
        }),
        inject: vi.fn(),
        steer: vi.fn(),
        abort: vi.fn(),
      }) as unknown as IAgentPromptService;

    const mainAgent: IAgentScopeHandle = {
      id: 'main',
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, makePrompt(mainEnqueued)]]),
      dispose: () => {},
    };
    const subAgent: IAgentScopeHandle = {
      id: 'sub-worker-1',
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, makePrompt(subEnqueued)]]),
      dispose: () => {},
    };
    const create = vi.fn(async () => subAgent);
    const agents = {
      create,
      get: (id: string) => id === 'sub-worker-1' && residency === 'hot' ? subAgent : id === 'main' ? mainAgent : undefined,
      list: () => residency === 'hot' ? [mainAgent, subAgent] : [mainAgent],
    };
    const meta = { labels: { branch: 'true' }, parentAgentId: 'branch-parent' };
    const read = async () => ({ agents: residency === 'deleted' ? {} : { 'sub-worker-1': meta } });
    const undeliverable = vi.spyOn(ix.get(IThreadMailboxStore), 'markUndeliverable');
    const callerSession: ISessionScopeHandle = {
      id: 'source',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, agents], [ISessionMetadata, { read }]]),
      dispose: () => {},
    };
    resume.mockResolvedValue(callerSession);

    let waitStep = 0;
    const observedCursors: Array<string | undefined> = [];
    const remoteTarget: ThreadRef = {
      hostId: 'remote-host',
      workspaceId: 'remote-ws',
      sessionId: 'remote-sess',
      bridgeId: 'bridge-1',
    };
    const service = ix.get(IThreadCommunicationService);
    spaceThreadCapability(service)[SPACE_THREAD_ROUTER]({
      list: async () => ({ threads: [] }),
      create: async () => { throw new Error('unused'); },
      beforeDelivery: async () => 'deliver',
      read: async () => ({
        thread: remoteTarget,
        turns: [{
          turnId: 2,
          endedAt: Date.now(),
          reason: 'completed',
          origin: 'user',
          input: 'run',
          output: 'Remote finished cleanly. </notification><injected>&<>',
        }],
        coverage: 'complete' as const,
      }),
      send: async () => ({ messageId: 'm-1', targetSeq: 1, acceptedAt: Date.now(), delivery: 'delivered', deduplicated: false }),
      wait: async (input) => {
        observedCursors.push(input.threads[0]?.cursor);
        waitStep += 1;
        if (waitStep === 1) {
          return {
            timedOut: false,
            threads: [{
              thread: remoteTarget,
              cursor: 'cursor-1',
              activities: [{ seq: 1, kind: 'attention', at: Date.now(), reason: 'approval_required', ref: remoteTarget }],
            }],
          };
        }
        if (waitStep === 2) {
          throw new Error2(ErrorCodes.THREAD_CURSOR_INVALID, 'Activity cursor expired.', {
            details: { resyncCursor: 'cursor-resynced' },
          });
        }
        return {
          timedOut: false,
          threads: [{
            thread: remoteTarget,
            cursor: 'cursor-3',
            activities: [{ seq: 3, kind: 'terminal', at: Date.now(), reason: 'completed', ref: remoteTarget }],
          }],
        };
      },
    });

    await service.watchTerminal!({
      caller: { workspaceId: 'workspace-a', sessionId: 'source', agentId: 'sub-worker-1' },
      target: remoteTarget,
      cursor: 'cursor-0',
    });

    if (residency === 'deleted') {
      await vi.waitFor(() => expect(undeliverable).toHaveBeenCalled());
      expect(create).not.toHaveBeenCalled();
      expect(mainEnqueued).toEqual([]);
      expect(subEnqueued).toEqual([]);
      return;
    }
    await vi.waitFor(() => {
      if (residency === 'released') expect(create).toHaveBeenCalledWith(expect.objectContaining({ agentId: subAgent.id, delegator: { kind: 'agent', agentId: 'branch-parent' } }));
      expect(subEnqueued.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 5_000, interval: 25 });

    expect(mainEnqueued).toEqual([]);
    expect(observedCursors).toEqual(['cursor-0', 'cursor-1', 'cursor-resynced']);
    expect(subEnqueued[0]).toContain('<notification ');
    expect(subEnqueued[0]).toContain('type="thread.attention"');
    expect(subEnqueued[0]).toContain('agent_id="sub-worker-1"');
    expect(subEnqueued[0]).not.toContain('Message from thread');
    expect(subEnqueued[1]).toContain('<notification ');
    expect(subEnqueued[1]).toContain('type="thread.terminal"');
    expect(subEnqueued[1]).toContain('agent_id="sub-worker-1"');
    expect(subEnqueued[1]).toContain('Remote finished cleanly.');
    expect(subEnqueued[1]).toContain('&lt;/notification&gt;&lt;injected&gt;&amp;&lt;&gt;');
    expect(subEnqueued[1]).not.toContain('<injected>');
    expect(subEnqueued[1]).not.toContain('Message from thread');
  });

  it('reconciles evicted terminal transitions via readThread after THREAD_CURSOR_INVALID', async () => {
    const delivered: string[] = [];
    const mainPrompt = {
      lookup: () => undefined,
      enqueue: vi.fn(async (input: { readonly id: string; readonly message: { readonly content: readonly { readonly text?: string }[] } }) => {
        delivered.push(input.message.content.map((part) => part.text ?? '').join(''));
        return {
          id: input.id,
          userMessageId: input.id,
          createdAt: new Date().toISOString(),
          state: 'running',
          message: input.message,
          launched: Promise.resolve(undefined),
          completion: new Promise(() => {}),
        } as unknown as PromptHandle;
      }),
      inject: vi.fn(),
      steer: vi.fn(),
      abort: vi.fn(),
    } as unknown as IAgentPromptService;
    const mainAgent: IAgentScopeHandle = {
      id: 'main',
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, mainPrompt]]),
      dispose: () => {},
    };
    const callerSession: ISessionScopeHandle = {
      id: 'source',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, {
        create: async () => mainAgent,
        get: () => mainAgent,
        list: () => [mainAgent],
      } as unknown as IAgentLifecycleService]]),
      dispose: () => {},
    };
    resume.mockResolvedValue(callerSession);

    const remoteTarget: ThreadRef = {
      hostId: 'remote-host',
      workspaceId: 'remote-ws',
      sessionId: 'remote-evicted',
      bridgeId: 'bridge-1',
    };
    let waitCalls = 0;
    const service = ix.get(IThreadCommunicationService);
    spaceThreadCapability(service)[SPACE_THREAD_ROUTER]({
      list: async () => ({ threads: [] }),
      create: async () => { throw new Error('unused'); },
      beforeDelivery: async () => 'deliver',
      send: async () => ({ messageId: 'm-1', targetSeq: 1, acceptedAt: Date.now(), delivery: 'delivered', deduplicated: false }),
      read: async () => ({
        thread: remoteTarget,
        turns: [{
          turnId: 5,
          endedAt: Date.now() + 1000,
          reason: 'completed',
          origin: 'user',
          input: 'run',
          output: 'Evicted terminal output.',
        }],
        coverage: 'complete' as const,
      }),
      wait: async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          throw new Error2(ErrorCodes.THREAD_CURSOR_INVALID, 'Activity cursor expired.', {
            details: { resyncCursor: 'cursor-after-eviction' },
          });
        }
        return {
          timedOut: true,
          threads: [{ thread: remoteTarget, cursor: 'cursor-after-eviction', activities: [] }],
        };
      },
    });

    await service.watchTerminal!({
      caller: { workspaceId: 'workspace-a', sessionId: 'source', agentId: 'main' },
      target: remoteTarget,
      cursor: 'cursor-stale',
    });

    await vi.waitFor(() => {
      expect(delivered.length).toBeGreaterThanOrEqual(1);
    }, { timeout: 5_000, interval: 25 });

    expect(delivered[0]).toContain('<notification ');
    expect(delivered[0]).toContain('type="thread.terminal"');
    expect(delivered[0]).toContain('Evicted terminal output.');
  });

  it('rejects self-watch, bridged self-send, and external_client notifyOnTerminal', async () => {
    const selfSummary = summary('self-session', 'ws-self', 1_700_000_000_000);
    ix.stub(ISessionIndex, {
      get: async (sessionId: string) => (sessionId === 'self-session' ? selfSummary : undefined),
      listRecent: async () => ({ items: [selfSummary] }),
    } as unknown as ISessionIndex);
    const service = ix.get(IThreadCommunicationService);
    const caller: ThreadCaller = { sessionId: 'self-session', workspaceId: 'ws-self' };
    const selfRef = ref(service.hostId, 'ws-self', 'self-session');

    await expect(service.watchTerminal!({ caller, target: selfRef })).rejects.toMatchObject({
      code: ErrorCodes.THREAD_SELF_SEND,
    });
    await expect(service.watchTerminal!({ caller, target: { ...selfRef, hostId: 'local' } })).rejects.toMatchObject({
      code: ErrorCodes.THREAD_SELF_SEND,
    });
    await expect(
      peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source: selfRef,
        target: { ...selfRef, bridgeId: '11111111-1111-4111-8111-111111111111' },
        content: 'loop',
        idempotencyKey: 'self-bridge',
      }),
    ).rejects.toMatchObject({ code: ErrorCodes.THREAD_SELF_SEND });
    await expect(
      service.sendMessage({
        target: selfRef,
        content: 'external',
        idempotencyKey: 'ext-watch',
        notifyOnTerminal: true,
      } as SendThreadMessageInput),
    ).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
  });

  it('defers terminal completed while session is busy and ignores subagent turn_ended during main turn', async () => {
    const targetSummary = summary('busy-target', 'ws-b', 1_700_000_000_000);
    const activity = new Emitter<SessionActivityChangedEvent>();
    let currentState: SessionActivityState = { busy: false, mainTurnActive: false, pendingInteraction: 'none' };
    const fireActivity = (cause: SessionActivityChangedEvent['cause'], next: SessionActivityState): void => {
      currentState = next;
      activity.fire({ cause, state: next });
    };
    const handle: ISessionScopeHandle = {
      id: 'busy-target',
      kind: LifecycleScope.Session,
      accessor: accessor([
        [ISessionContext, { _serviceBrand: undefined, sessionId: 'busy-target', workspaceId: 'ws-b', cwd: '/ws-b', createdAt: 1 }],
        [ISessionActivityView, { _serviceBrand: undefined, state: () => currentState, onDidChange: activity.event }],
      ]),
      dispose: async () => {},
    } as unknown as ISessionScopeHandle;

    ix.stub(ISessionIndex, {
      get: async (sessionId: string) => (sessionId === 'busy-target' ? targetSummary : undefined),
      listRecent: async () => ({ items: [targetSummary] }),
    } as unknown as ISessionIndex);
    ix.stub(ISessionManager, {
      list: () => [handle],
      get: (sessionId: string) => (sessionId === 'busy-target' ? handle : undefined),
      onDidCreateSession: Event.None,
      onDidForkSession: Event.None,
      onDidArchiveSession: Event.None,
      onDidCloseSession: Event.None,
    } as unknown as ISessionManager);
    ix.get(IThreadCommunicationService);

    fireActivity('turn_started', { busy: true, mainTurnActive: true, pendingInteraction: 'none' });
    fireActivity('turn_ended', { busy: true, mainTurnActive: true, pendingInteraction: 'none', lastTurnReason: 'completed' });
    fireActivity('turn_ended', { busy: true, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' });
    await Promise.resolve();
    expect(activityEvents).toEqual([]);

    fireActivity('interaction', { busy: true, mainTurnActive: false, pendingInteraction: 'approval', lastTurnReason: 'completed' });
    await vi.waitFor(() =>
      expect(activityEvents.map((e) => ({ kind: e.kind, reason: e.reason }))).toEqual([
        { kind: 'attention', reason: 'approval' },
      ]),
    );

    fireActivity('background', { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' });
    await vi.waitFor(() =>
      expect(activityEvents.map((e) => ({ kind: e.kind, reason: e.reason }))).toEqual([
        { kind: 'attention', reason: 'approval' },
        { kind: 'terminal', reason: 'completed' },
      ]),
    );
  });

  it('auto-cancels send watch on explicit peer reply and cleans watches on caller delete', async () => {
    const watcherSummary = summary('watcher-a', 'ws-shared', 1_700_000_000_000);
    const targetSummary = summary('target-b', 'ws-shared', 1_700_000_000_000);
    const targetActivity = new Emitter<SessionActivityChangedEvent>();
    const deleted = new Emitter<{ readonly sessionId: string }>();
    const deliveredToWatcher: Array<{ content: string; origin?: unknown }> = [];
    const targetHandle = observedSessionHandle('target-b', 'ws-shared', targetActivity);
    const makePromptHandle = (sessionId: string): ISessionScopeHandle => {
      const agentHandle = {
        id: MAIN_AGENT_ID,
        kind: LifecycleScope.Agent,
        accessor: accessor([
          [IAgentPromptService, {
            _serviceBrand: undefined,
            lookup: () => undefined,
            inject: vi.fn(),
            steer: vi.fn(),
            abort: vi.fn(),
            enqueue: async (input: { readonly id: string; readonly message: { readonly content: readonly { readonly text?: string }[]; readonly origin?: unknown } }) => {
              if (sessionId === 'watcher-a') {
                deliveredToWatcher.push({
                  content: input.message.content.map((p) => p.text ?? '').join(''),
                  origin: input.message.origin,
                });
              }
              return {
                id: input.id,
                userMessageId: input.id,
                createdAt: new Date().toISOString(),
                state: 'completed',
                message: input.message,
                launched: Promise.resolve(undefined),
                completion: Promise.resolve(undefined),
              } as unknown as PromptHandle;
            },
          }],
        ]),
        dispose: () => {},
      } as unknown as IAgentScopeHandle;
      return {
        id: sessionId,
        kind: LifecycleScope.Session,
        accessor: accessor([
          [ISessionContext, { _serviceBrand: undefined, sessionId, workspaceId: 'ws-shared', cwd: '/ws-shared', createdAt: 1 }],
          [ISessionActivityView, {
            _serviceBrand: undefined,
            state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' as const }),
            onDidChange: sessionId === 'target-b' ? targetActivity.event : Event.None,
          }],
          [IAgentLifecycleService, {
            _serviceBrand: undefined,
            get: () => agentHandle,
            create: async () => agentHandle,
            list: () => [agentHandle],
          }],
        ]),
        dispose: async () => {},
      } as unknown as ISessionScopeHandle;
    };
    const live = new Map<string, ISessionScopeHandle>([
      ['watcher-a', makePromptHandle('watcher-a')],
      ['target-b', makePromptHandle('target-b')],
    ]);

    const pendingByTarget = new Map<string, AcceptedThreadMessage[]>();
    let seqCounter = 1;
    const baseMailbox = inMemoryMailbox();
    ix.stub(IThreadMailboxStore, {
      ...baseMailbox,
      acceptMessage: async (input) => {
        const message: AcceptedThreadMessage = {
          ...input,
          messageId: `msg-${seqCounter++}`,
          acceptedAt: Date.now(),
          targetSeq: seqCounter,
        };
        const key = threadIdentity(input.target);
        const list = pendingByTarget.get(key) ?? [];
        list.push(message);
        pendingByTarget.set(key, list);
        return { message, deduplicated: false, delivery: 'pending', payloadConflict: false };
      },
      claimNext: async (input) => {
        const key = threadIdentity(input.target);
        const list = pendingByTarget.get(key);
        const next = list?.shift();
        if (next === undefined) return undefined;
        return { message: next, consumerId: input.consumerId, hostEpoch: 1, fence: 1, leaseUntil: Date.now() + input.leaseMs };
      },
      acknowledgeDelivery: async () => true,
    });
    ix.stub(ISessionIndex, {
      get: async (sessionId: string) => (sessionId === 'watcher-a' ? watcherSummary : sessionId === 'target-b' ? targetSummary : undefined),
      listRecent: async () => ({ items: [watcherSummary, targetSummary] }),
    } as unknown as ISessionIndex);
    ix.stub(ISessionManager, {
      list: () => [targetHandle],
      get: (sessionId: string) => live.get(sessionId),
      resume: async (sessionId: string) => live.get(sessionId),
      onDidCreateSession: Event.None,
      onDidForkSession: Event.None,
      onDidArchiveSession: Event.None,
      onDidCloseSession: Event.None,
      onDidDeleteSession: deleted.event,
    } as unknown as ISessionManager);
    const service = ix.get(IThreadCommunicationService);
    const refA = ref(service.hostId, 'ws-shared', 'watcher-a');
    const refB = ref(service.hostId, 'ws-shared', 'target-b');

    await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: refA,
      target: refB,
      content: 'please do task X',
      idempotencyKey: 'a-to-b-1',
      notifyOnTerminal: true,
    });
    await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: refB,
      target: refA,
      content: 'task X done, here is the result',
      idempotencyKey: 'b-to-a-reply',
    });
    await vi.waitFor(() =>
      expect(deliveredToWatcher.some((msg) => msg.content.includes('task X done'))).toBe(true),
    );
    targetActivity.fire({
      cause: 'turn_ended',
      state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'failed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(deliveredToWatcher.some((msg) => msg.content.includes('<notification'))).toBe(false);

    await service.watchTerminal!({ caller: { sessionId: 'watcher-a', workspaceId: 'ws-shared' }, target: refB });
    deleted.fire({ sessionId: 'watcher-a' });
    targetActivity.fire({
      cause: 'turn_ended',
      state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(deliveredToWatcher.some((msg) => msg.content.includes('<notification'))).toBe(false);
  });

  it('does not cancel a newer reverse notify_on_terminal watch on an idempotent ThreadSend replay', async () => {
    const watcherSummary = summary('watcher-a', 'ws-shared', 1_700_000_000_000);
    const targetSummary = summary('target-b', 'ws-shared', 1_700_000_000_000);
    const targetActivity = new Emitter<SessionActivityChangedEvent>();
    const deliveredToWatcher: Array<{ content: string; origin?: unknown }> = [];
    const targetHandle = observedSessionHandle('target-b', 'ws-shared', targetActivity);
    const makePromptHandle = (sessionId: string): ISessionScopeHandle => {
      const agentHandle = {
        id: MAIN_AGENT_ID,
        kind: LifecycleScope.Agent,
        accessor: accessor([
          [IAgentPromptService, {
            _serviceBrand: undefined,
            lookup: () => undefined,
            inject: vi.fn(),
            steer: vi.fn(),
            abort: vi.fn(),
            enqueue: async (input: { readonly id: string; readonly message: { readonly content: readonly { readonly text?: string }[]; readonly origin?: unknown } }) => {
              if (sessionId === 'watcher-a') {
                deliveredToWatcher.push({
                  content: input.message.content.map((part) => part.text ?? '').join(''),
                  origin: input.message.origin,
                });
              }
              return {
                id: input.id,
                userMessageId: input.id,
                createdAt: new Date().toISOString(),
                state: 'completed',
                message: input.message,
                launched: Promise.resolve(undefined),
                completion: Promise.resolve(undefined),
              } as unknown as PromptHandle;
            },
          }],
        ]),
        dispose: () => {},
      } as unknown as IAgentScopeHandle;
      return {
        id: sessionId,
        kind: LifecycleScope.Session,
        accessor: accessor([
          [ISessionContext, { _serviceBrand: undefined, sessionId, workspaceId: 'ws-shared', cwd: '/ws-shared', createdAt: 1 }],
          [ISessionActivityView, {
            _serviceBrand: undefined,
            state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' as const }),
            onDidChange: sessionId === 'target-b' ? targetActivity.event : Event.None,
          }],
          [IAgentLifecycleService, {
            _serviceBrand: undefined,
            get: () => agentHandle,
            create: async () => agentHandle,
            list: () => [agentHandle],
          }],
        ]),
        dispose: async () => {},
      } as unknown as ISessionScopeHandle;
    };
    const live = new Map<string, ISessionScopeHandle>([
      ['watcher-a', makePromptHandle('watcher-a')],
      ['target-b', makePromptHandle('target-b')],
    ]);

    const pendingByTarget = new Map<string, AcceptedThreadMessage[]>();
    const acceptedByKey = new Map<string, AcceptedThreadMessage>();
    let seqCounter = 1;
    const baseMailbox = inMemoryMailbox();
    const mailbox: IThreadMailboxStore = {
      ...baseMailbox,
      acceptMessage: async (input) => {
        const dedupeKey = `${threadIdentity(input.target)}:${input.idempotencyKey}`;
        const existing = acceptedByKey.get(dedupeKey);
        if (existing !== undefined) {
          return { message: existing, deduplicated: true, delivery: 'delivered', payloadConflict: false };
        }
        const message: AcceptedThreadMessage = {
          ...input,
          messageId: `msg-${seqCounter++}`,
          acceptedAt: Date.now(),
          targetSeq: seqCounter,
        };
        acceptedByKey.set(dedupeKey, message);
        const key = threadIdentity(input.target);
        const list = pendingByTarget.get(key) ?? [];
        list.push(message);
        pendingByTarget.set(key, list);
        return { message, deduplicated: false, delivery: 'pending', payloadConflict: false };
      },
      claimNext: async (input) => {
        const key = threadIdentity(input.target);
        const list = pendingByTarget.get(key);
        const next = list?.shift();
        if (next === undefined) return undefined;
        return { message: next, consumerId: input.consumerId, hostEpoch: 1, fence: 1, leaseUntil: Date.now() + input.leaseMs };
      },
      acknowledgeDelivery: async () => true,
    };
    ix.stub(IThreadMailboxStore, mailbox);
    ix.stub(ISessionIndex, {
      get: async (sessionId: string) => (sessionId === 'watcher-a' ? watcherSummary : sessionId === 'target-b' ? targetSummary : undefined),
      listRecent: async () => ({ items: [watcherSummary, targetSummary] }),
    } as unknown as ISessionIndex);
    ix.stub(ISessionManager, {
      list: () => [targetHandle],
      get: (sessionId: string) => live.get(sessionId),
      resume: async (sessionId: string) => live.get(sessionId),
      onDidCreateSession: Event.None,
      onDidForkSession: Event.None,
      onDidArchiveSession: Event.None,
      onDidCloseSession: Event.None,
      onDidDeleteSession: Event.None,
    } as unknown as ISessionManager);
    const service = ix.get(IThreadCommunicationService);
    const refA = ref(service.hostId, 'ws-shared', 'watcher-a');
    const refB = ref(service.hostId, 'ws-shared', 'target-b');

    const initialReply = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: refB,
      target: refA,
      content: 'earlier reply from B',
      idempotencyKey: 'b-to-a-initial',
    });
    expect(initialReply.deduplicated).toBe(false);

    await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: refA,
      target: refB,
      content: 'new task requiring watch',
      idempotencyKey: 'a-to-b-new-watch',
      notifyOnTerminal: true,
    });

    const replayedReply = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
      source: refB,
      target: refA,
      content: 'earlier reply from B',
      idempotencyKey: 'b-to-a-initial',
    });
    expect(replayedReply.deduplicated).toBe(true);

    targetActivity.fire({
      cause: 'turn_ended',
      state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
    });
    await vi.waitFor(() =>
      expect(deliveredToWatcher.some((msg) => msg.content.includes('<notification'))).toBe(true),
    );
  });

  it('excludes thread-watch peer_thread notifications from undo anchors, displayable origins, and thread steering', () => {
    const watchByFlag = {
      kind: 'peer_thread' as const,
      source: ref('h1', 'w1', 's2'),
      messageId: 'm1',
      acceptedAt: 1,
      notification: true,
    };
    const watchByLegacyName = {
      kind: 'peer_thread' as const,
      source: { ...ref('h1', 'w1', 's2'), name: 'thread-watch:s2' },
      messageId: 'm2',
      acceptedAt: 1,
    };
    const normalPeer = {
      kind: 'peer_thread' as const,
      source: ref('h1', 'w1', 's2'),
      messageId: 'm3',
      acceptedAt: 1,
    };

    expect(isUndoAnchorOrigin(watchByFlag)).toBe(false);
    expect(isUndoAnchorOrigin(watchByLegacyName)).toBe(false);
    expect(isUndoAnchorOrigin(normalPeer)).toBe(true);

    expect(isDisplayablePromptOrigin(watchByFlag)).toBe(false);
    expect(isDisplayablePromptOrigin(watchByLegacyName)).toBe(false);
    expect(isDisplayablePromptOrigin(normalPeer)).toBe(true);

    expect(steeringInputSource(watchByFlag)).toBe('task');
    expect(steeringInputSource(watchByLegacyName)).toBe('task');
    expect(steeringInputSource(normalPeer)).toBe('thread');
  });

  it.each([
    { stage: 'session-accessor' as const, error: () => new Error('InstantiationService has been disposed') },
    { stage: 'agent-accessor' as const, error: () => new Error("Scope 'target' has been disposed") },
    { stage: 'enqueue' as const, error: () => new LedgerDisposedError('InstantiationService', 'register', 'disposed') },
  ])('retries transient disposed container errors during delivery ($stage) and succeeds on a fresh handle', async ({ stage, error }) => {
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const mailbox = ix.get(IThreadMailboxStore);
    const runtime = ix.get(IHomeRuntimeService);
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    const markUndeliverable = vi.spyOn(mailbox, 'markUndeliverable');

    const freshEnqueued: string[] = [];
    const freshPrompt = {
      lookup: () => undefined,
      enqueue: vi.fn(async (input: { readonly id: string; readonly message: { readonly content: readonly { readonly text?: string }[] } }) => {
        freshEnqueued.push(input.message.content.map((part) => part.text ?? '').join(''));
        return {
          id: input.id,
          userMessageId: input.id,
          createdAt: new Date().toISOString(),
          state: 'running',
          message: input.message,
          launched: Promise.resolve(undefined),
          completion: new Promise(() => {}),
        } as unknown as PromptHandle;
      }),
      inject: vi.fn(),
      steer: vi.fn(),
      abort: vi.fn(),
    } as unknown as IAgentPromptService;
    const freshAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, freshPrompt]]),
      dispose: () => {},
    };
    const freshSession: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, {
        create: async () => freshAgent,
        get: () => freshAgent,
        list: () => [freshAgent],
      } as unknown as IAgentLifecycleService]]),
      dispose: () => {},
    };

    const stalePrompt = {
      lookup: () => undefined,
      enqueue: vi.fn(async () => { throw error(); }),
      inject: vi.fn(),
      steer: vi.fn(),
      abort: vi.fn(),
    } as unknown as IAgentPromptService;
    const staleAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: stage === 'agent-accessor'
        ? { get: () => { throw error(); } }
        : accessor([[IAgentPromptService, stalePrompt]]),
      dispose: () => {},
    };
    const staleSession: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: stage === 'session-accessor'
        ? { get: () => { throw error(); } }
        : accessor([[IAgentLifecycleService, {
            create: async () => staleAgent,
            get: () => staleAgent,
            list: () => [staleAgent],
          } as unknown as IAgentLifecycleService]]),
      dispose: () => {},
    };

    let resumeCalls = 0;
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId !== 'target') return undefined;
      resumeCalls += 1;
      return resumeCalls === 1 ? staleSession : freshSession;
    });

    try {
      const result = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: `retry after ${stage}`,
        idempotencyKey: `disposed-retry-${stage}`,
      });
      expect(result.delivery).toBe('delivered');
      expect(resumeCalls).toBe(2);
      expect(freshEnqueued).toHaveLength(1);
      expect(freshEnqueued[0]).toContain(`retry after ${stage}`);
      expect(markUndeliverable).not.toHaveBeenCalled();
      const listed = await service.listMessages({ sessionId: 'source' });
      expect(listed.items).toMatchObject([{ messageId: result.messageId, delivery: 'delivered' }]);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);

  it('delivers an undeliverable bounce notification to the peer_thread sender without bounce loops', async () => {
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const mailbox = ix.get(IThreadMailboxStore);
    const runtime = ix.get(IHomeRuntimeService);
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    const markUndeliverable = vi.spyOn(mailbox, 'markUndeliverable');

    const sourceEnqueued: Array<{ text: string; origin: unknown }> = [];
    const sourcePrompt = {
      lookup: () => undefined,
      enqueue: vi.fn(async (input: { readonly id: string; readonly message: { readonly content: readonly { readonly text?: string }[]; readonly origin?: unknown } }) => {
        sourceEnqueued.push({
          text: input.message.content.map((part) => part.text ?? '').join(''),
          origin: input.message.origin,
        });
        return {
          id: input.id,
          userMessageId: input.id,
          createdAt: new Date().toISOString(),
          state: 'running',
          message: input.message,
          launched: Promise.resolve(undefined),
          completion: new Promise(() => {}),
        } as unknown as PromptHandle;
      }),
      inject: vi.fn(),
      steer: vi.fn(),
      abort: vi.fn(),
    } as unknown as IAgentPromptService;
    const sourceAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, sourcePrompt]]),
      dispose: () => {},
    };
    const sourceSession: ISessionScopeHandle = {
      id: 'source',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, {
        create: async () => sourceAgent,
        get: () => sourceAgent,
        list: () => [sourceAgent],
      } as unknown as IAgentLifecycleService]]),
      dispose: () => {},
    };

    const disposedSession: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: { get: () => { throw new Error('InstantiationService has been disposed'); } },
      dispose: () => {},
    };

    let targetResumeCalls = 0;
    let sourceResumeCalls = 0;
    let failSource = false;
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'target') {
        targetResumeCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 35));
        return disposedSession;
      }
      if (sessionId === 'source') {
        sourceResumeCalls += 1;
        if (failSource) throw new Error('sender session unavailable');
        return sourceSession;
      }
      return undefined;
    });

    try {
      const first = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'important handoff',
        idempotencyKey: 'async-bounce-1',
        deliveryTimeoutMs: 15,
      });
      expect(first.delivery).toBe('pending');

      await vi.waitFor(() => {
        expect(sourceEnqueued).toHaveLength(1);
      }, { timeout: 10_000, interval: 25 });

      expect(targetResumeCalls).toBe(4);
      expect(sourceEnqueued[0]!.text).toContain('<notification ');
      expect(sourceEnqueued[0]!.text).toContain('type="thread.delivery_failed"');
      expect(sourceEnqueued[0]!.text).toContain(first.messageId);
      expect(sourceEnqueued[0]!.text).toContain('target');
      expect(sourceEnqueued[0]!.text).toContain('InstantiationService has been disposed');
      expect(sourceEnqueued[0]!.text).not.toContain('Message from thread');
      expect(isThreadWatchNotificationOrigin(sourceEnqueued[0]!.origin as never)).toBe(true);

      const listed = await service.listMessages({ sessionId: 'source' });
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0]).toMatchObject({
        messageId: first.messageId,
        delivery: 'undeliverable',
        reasonCode: 'delivery_failed',
        reason: 'InstantiationService has been disposed',
      });

      targetResumeCalls = 0;
      sourceResumeCalls = 0;
      markUndeliverable.mockClear();
      failSource = true;

      const second = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'both sides failing',
        idempotencyKey: 'async-bounce-no-loop',
        deliveryTimeoutMs: 15,
      });
      expect(second.delivery).toBe('pending');

      await vi.waitFor(() => {
        expect(markUndeliverable).toHaveBeenCalledTimes(2);
      }, { timeout: 10_000, interval: 25 });
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(targetResumeCalls).toBe(4);
      expect(sourceResumeCalls).toBe(1);
      expect(markUndeliverable).toHaveBeenCalledTimes(2);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);

  it('aborts disposed delivery retries cleanly on shutdown without marking messages undeliverable', async () => {
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const mailbox = ix.get(IThreadMailboxStore);
    const runtime = ix.get(IHomeRuntimeService);
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    const markUndeliverable = vi.spyOn(mailbox, 'markUndeliverable');

    let firstAttemptHit!: () => void;
    const attemptSeen = new Promise<void>((resolve) => { firstAttemptHit = resolve; });
    const disposedSession: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: {
        get: () => {
          firstAttemptHit();
          throw new Error('InstantiationService has been disposed');
        },
      },
      dispose: () => {},
    };
    let resumeCalls = 0;
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId !== 'target') return undefined;
      resumeCalls += 1;
      return disposedSession;
    });

    try {
      const pending = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'shutdown mid-retry',
        idempotencyKey: 'shutdown-disposed-retry',
        deliveryTimeoutMs: 15,
      });
      expect(pending.delivery).toBe('pending');
      await attemptSeen;
      await new Promise((resolve) => setTimeout(resolve, 25));

      const shutdownStart = performance.now();
      await service.shutdown();
      expect(performance.now() - shutdownStart).toBeLessThan(1_000);
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(resumeCalls).toBe(1);
      expect(markUndeliverable).not.toHaveBeenCalled();
      const persisted = await mailbox.readMessages({ group: 'session:source', limit: 10 });
      expect(persisted.items).toMatchObject([{ message: { messageId: pending.messageId }, delivery: 'pending' }]);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);

  it('settles the first message and drains the next message after a disposed steer failure', async () => {
    const ctx = createTestAgent();
    const prompts = ctx.get(IAgentPromptService);
    const loop = ctx.get(IAgentLoopService);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const hook = loop.hooks.onWillBeginStep.register('hold-disposed-steer-turn', async (_event, next) => {
      await hook.dispose();
      await held;
      await next();
    }, { before: 'context-injector' });
    const originalSteer = prompts.steer.bind(prompts);
    let steerFailRemaining = 1;
    vi.spyOn(prompts, 'steer').mockImplementation(async (promptIds) => {
      if (steerFailRemaining > 0) {
        steerFailRemaining -= 1;
        throw new Error('InstantiationService has been disposed');
      }
      return originalSteer(promptIds);
    });
    const agent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: { get: (id) => ctx.get(id) },
      dispose: () => {},
    };
    const session: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => agent, get: () => agent, list: () => [agent] }]]),
      dispose: () => {},
    };
    resume.mockResolvedValue(session);
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    try {
      ctx.mockNextResponse({ type: 'text', text: 'Original work done' });
      ctx.mockNextResponse({ type: 'text', text: 'First peer handled' });
      ctx.mockNextResponse({ type: 'text', text: 'Second peer handled' });
      const active = await prompts.enqueue({
        id: 'original-work',
        message: { role: 'user', content: [{ type: 'text', text: 'Original work' }], toolCalls: [], origin: { kind: 'user' } },
      });
      await active.launched;

      const first = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'first queued peer',
        idempotencyKey: 'disposed-steer-1',
        deliveryTimeoutMs: 100,
      });
      const second = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'second queued peer',
        idempotencyKey: 'disposed-steer-2',
        deliveryTimeoutMs: 100,
      });
      expect(first.delivery).toBe('pending');
      expect(second.delivery).toBe('pending');

      release();
      expect((await active.completion).state).toBe('completed');

      await vi.waitFor(async () => {
        const listed = await service.listMessages({ sessionId: 'target' });
        const byId = new Map(listed.items.map((item) => [item.messageId, item.delivery]));
        expect(byId.get(first.messageId)).toBe('delivered');
        expect(byId.get(second.messageId)).toBe('delivered');
      }, { timeout: 10_000, interval: 50 });

      await loop.settled();
      const peerHistory = ctx.get(IAgentContextMemoryService).get().filter(
        (message) => message.origin?.kind === 'peer_thread',
      );
      expect(peerHistory.map((message) => (message.origin as { readonly messageId: string }).messageId)).toEqual([
        first.messageId,
        second.messageId,
      ]);
    } finally {
      release();
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
      await ctx.dispose();
    }
  }, 60_000);

  it('recovers via a fresh session handle and drains the queue when steer fails because the old target session disposed', async () => {
    const staleReject = new Error('InstantiationService has been disposed');
    const stalePrompt = {
      lookup: () => undefined,
      enqueue: vi.fn(async (input: { readonly id: string; readonly message: unknown }) => ({
        id: input.id,
        userMessageId: input.id,
        createdAt: new Date().toISOString(),
        state: 'pending',
        message: input.message,
        launched: Promise.reject(staleReject),
        completion: Promise.reject(staleReject),
      }) as unknown as PromptHandle),
      inject: vi.fn(),
      steer: vi.fn(async () => {
        throw staleReject;
      }),
      abort: vi.fn(),
    } as unknown as IAgentPromptService;
    const staleAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, stalePrompt]]),
      dispose: () => {},
    };
    const staleSession: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => staleAgent, get: () => staleAgent, list: () => [staleAgent] }]]),
      dispose: () => {},
    };
    const freshEnqueued: string[] = [];
    const freshPrompt = {
      lookup: () => undefined,
      enqueue: vi.fn(async (input: { readonly id: string; readonly message: unknown }) => {
        freshEnqueued.push(input.id);
        return {
          id: input.id,
          userMessageId: input.id,
          createdAt: new Date().toISOString(),
          state: 'running',
          message: input.message,
          launched: Promise.resolve(undefined),
          completion: Promise.resolve({ state: 'completed' }),
        } as unknown as PromptHandle;
      }),
      inject: vi.fn(),
      steer: vi.fn(),
      abort: vi.fn(),
    } as unknown as IAgentPromptService;
    const freshAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, freshPrompt]]),
      dispose: () => {},
    };
    const freshSession: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => freshAgent, get: () => freshAgent, list: () => [freshAgent] }]]),
      dispose: () => {},
    };
    let resumeCalls = 0;
    resume.mockImplementation(async () => {
      resumeCalls += 1;
      return resumeCalls === 1 ? staleSession : freshSession;
    });
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    try {
      const first = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'first message before disposal',
        idempotencyKey: 'disposed-steer-fresh-1',
        deliveryTimeoutMs: 50,
      });
      const second = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'second message after disposal',
        idempotencyKey: 'disposed-steer-fresh-2',
        deliveryTimeoutMs: 50,
      });

      await vi.waitFor(async () => {
        const listed = await service.listMessages({ sessionId: 'target' });
        const byId = new Map(listed.items.map((item) => [item.messageId, item.delivery]));
        expect(byId.get(first.messageId)).toBe('delivered');
        expect(byId.get(second.messageId)).toBe('delivered');
      }, { timeout: 10_000, interval: 50 });

      expect(freshEnqueued).toEqual([first.messageId, second.messageId]);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);

  it('delivers async bounce to the sender loop without leaking notification XML into ThreadRead', async () => {
    const sourceCtx = createTestAgent();
    const sourceLoop = sourceCtx.get(IAgentLoopService);
    const sourceAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: { get: (id) => sourceCtx.get(id) },
      dispose: () => {},
    };
    const sourceSession: ISessionScopeHandle = {
      id: 'source',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => sourceAgent, get: () => sourceAgent, list: () => [sourceAgent] }]]),
      dispose: () => {},
    };
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'source') return sourceSession;
      if (sessionId === 'target') {
        await new Promise((resolve) => setTimeout(resolve, 35));
        throw new Error('target unreachable');
      }
      return undefined;
    });
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    try {
      sourceCtx.mockNextResponse({ type: 'text', text: 'Normal peer reply' });
      sourceCtx.mockNextResponse({ type: 'text', text: 'Acknowledged delivery failure' });

      const normalPeer = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source: target,
        target: source,
        content: 'normal peer message',
        idempotencyKey: 'm2-normal-peer',
      });
      expect(normalPeer.delivery).toBe('delivered');
      await sourceLoop.settled();

      const failed = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'will fail asynchronously',
        idempotencyKey: 'm2-async-fail',
        deliveryTimeoutMs: 10,
      });
      expect(failed.delivery).toBe('pending');

      await vi.waitFor(() => {
        expect(sourceCtx.llmCalls).toHaveLength(2);
      }, { timeout: 10_000, interval: 50 });
      await sourceLoop.settled();
      await sourceCtx.wire.flush();

      const sourceHistory = sourceCtx.get(IAgentContextMemoryService).get();
      expect(sourceHistory.some((msg) => msg.content.some((part) => part.type === 'text' && part.text.includes('thread.delivery_failed') && part.text.includes(failed.messageId)))).toBe(true);

      const records: WireRecord[] = [];
      for await (const record of sourceCtx.wire.readJournal()) {
        records.push(record);
      }
      wireRecords = records;
      const read = await readPrepared(service, { thread: source, limit: 10 });
      expect(read.turns).toHaveLength(1);
      expect(read.turns[0]).toMatchObject({
        origin: 'peer',
        output: 'Normal peer reply',
      });
      expect(read.turns.some((turn) => turn.input.includes('thread.delivery_failed'))).toBe(false);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
      await sourceCtx.dispose();
    }
  }, 60_000);

  it('does not leave a dangling terminal watch when a concurrent notifyOnTerminal send fails', async () => {
    const targetActivity = new Emitter<SessionActivityChangedEvent>();
    const targetHandle = observedSessionHandle('target', 'workspace-b', targetActivity);
    const sourceEnqueued: string[] = [];
    const sourcePrompt = {
      lookup: () => undefined,
      enqueue: vi.fn(async (input: { readonly id: string; readonly message: { readonly content: readonly { readonly text?: string }[] } }) => {
        sourceEnqueued.push(input.message.content.map((part) => part.text ?? '').join(''));
        return {
          id: input.id, userMessageId: input.id, createdAt: new Date().toISOString(),
          state: 'running', message: input.message,
          launched: Promise.resolve(undefined), completion: new Promise(() => {}),
        } as unknown as PromptHandle;
      }),
      inject: vi.fn(),
      steer: vi.fn(),
      abort: vi.fn(),
    } as unknown as IAgentPromptService;
    const sourceAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, sourcePrompt]]),
      dispose: () => {},
    };
    const sourceSession: ISessionScopeHandle = {
      id: 'source',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => sourceAgent, get: () => sourceAgent, list: () => [sourceAgent] }]]),
      dispose: () => {},
    };
    const targetAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, {
        lookup: () => undefined, enqueue: promptEnqueue, inject: promptInject, steer: promptSteer, abort: promptAbort,
      }]]),
      dispose: () => {},
    };
    const targetSession: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: accessor([
        [ISessionContext, targetHandle.accessor.get(ISessionContext)],
        [ISessionActivityView, targetHandle.accessor.get(ISessionActivityView)],
        [IAgentLifecycleService, { create: async () => targetAgent, get: () => targetAgent, list: () => [targetAgent] }],
      ]),
      dispose: () => {},
    };
    ix.stub(ISessionManager, {
      _serviceBrand: undefined,
      resume,
      list: () => [targetSession],
      get: (sessionId: string) => sessionId === 'target' ? targetSession : undefined,
      onDidCreateSession: Event.None,
      onDidForkSession: Event.None,
      onDidArchiveSession: Event.None,
      onDidCloseSession: Event.None,
    } as unknown as ISessionManager);
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);
    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');

    let releaseFirstResume!: () => void;
    const firstResumeGate = new Promise<void>((resolve) => { releaseFirstResume = resolve; });
    let targetResumeCount = 0;
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'source') return sourceSession;
      if (sessionId === 'target') {
        targetResumeCount += 1;
        if (targetResumeCount === 1) {
          await firstResumeGate;
          return targetSession;
        }
        if (targetResumeCount === 2) {
          throw new Error('second concurrent send failed');
        }
        return targetSession;
      }
      return undefined;
    });

    try {
      const sendA = peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'first concurrent message',
        idempotencyKey: 'm3-concurrent-a',
      });
      const sendB = peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'second concurrent message with watch',
        idempotencyKey: 'm3-concurrent-b',
        notifyOnTerminal: true,
      });

      await vi.waitFor(async () => {
        const items = (await service.listMessages({ sessionId: 'target' })).items;
        expect(items).toHaveLength(2);
      }, { timeout: 5_000, interval: 20 });

      releaseFirstResume();
      const [resA, resB] = await Promise.all([sendA, sendB]);
      expect(resA.delivery).toBe('delivered');
      expect(resB.delivery).toBe('undeliverable');
      expect(sourceEnqueued).toEqual([]);

      targetActivity.fire({
        cause: 'turn_ended',
        state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(sourceEnqueued.some((text) => text.includes('type="thread.terminal"'))).toBe(false);

      let releaseAsyncGate!: () => void;
      const asyncGate = new Promise<void>((resolve) => { releaseAsyncGate = resolve; });
      const prevImpl = resume.getMockImplementation()!;
      resume.mockImplementationOnce(async (sessionId: string) => {
        if (sessionId === 'target') {
          await asyncGate;
          throw new Error('async watched send failed');
        }
        return prevImpl(sessionId);
      });
      const sendBAsync = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'async failing message with watch',
        idempotencyKey: 'm3-async-fail-watch',
        notifyOnTerminal: true,
        deliveryTimeoutMs: 0,
      });
      expect(sendBAsync.delivery).toBe('pending');
      releaseAsyncGate();
      await vi.waitFor(() => {
        expect(sourceEnqueued.some((text) => text.includes('type="thread.delivery_failed"') && text.includes(sendBAsync.messageId))).toBe(true);
      }, { timeout: 5_000, interval: 25 });
      targetActivity.fire({
        cause: 'turn_ended',
        state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(sourceEnqueued.some((text) => text.includes('type="thread.terminal"'))).toBe(false);

      const sendC = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'succeeding message with watch',
        idempotencyKey: 'm3-positive-watch',
        notifyOnTerminal: true,
      });
      expect(sendC.delivery).toBe('delivered');
      targetActivity.fire({
        cause: 'turn_ended',
        state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
      });
      await vi.waitFor(() => {
        expect(sourceEnqueued.some((text) => text.includes('type="thread.terminal"'))).toBe(true);
      }, { timeout: 5_000, interval: 25 });
    } finally {
      releaseFirstResume();
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);

  it.each(['appendActivity', 'senderIndex'] as const)('still delivers undeliverable bounce when auxiliary %s fails once', async (fault) => {
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);
    const warnSpy = vi.spyOn(ix.get(ILogService), 'warn');

    const sourceEnqueued: string[] = [];
    const sourcePrompt = {
      lookup: () => undefined,
      enqueue: vi.fn(async (input: { readonly id: string; readonly message: { readonly content: readonly { readonly text?: string }[] } }) => {
        sourceEnqueued.push(input.message.content.map((part) => part.text ?? '').join(''));
        return {
          id: input.id, userMessageId: input.id, createdAt: new Date().toISOString(),
          state: 'running', message: input.message,
          launched: Promise.resolve(undefined), completion: new Promise(() => {}),
        } as unknown as PromptHandle;
      }),
      inject: vi.fn(),
      steer: vi.fn(),
      abort: vi.fn(),
    } as unknown as IAgentPromptService;
    const sourceAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, sourcePrompt]]),
      dispose: () => {},
    };
    const sourceSession: ISessionScopeHandle = {
      id: 'source',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => sourceAgent, get: () => sourceAgent, list: () => [sourceAgent] }]]),
      dispose: () => {},
    };

    let targetFailed = false;
    let failSourceIndexOnce = fault === 'senderIndex';
    ix.stub(ISessionIndex, {
      get: async (id: string) => {
        if (id === 'source' && targetFailed && failSourceIndexOnce) {
          failSourceIndexOnce = false;
          throw new Error('transient session index error');
        }
        return summaries[id];
      },
      listRecent: async () => ({ items: Object.values(summaries) }),
    });
    if (fault === 'appendActivity') {
      const originalAppendActivity = mailbox.appendActivity.bind(mailbox);
      let failOnce = true;
      vi.spyOn(mailbox, 'appendActivity').mockImplementation(async (input, options) => {
        if (failOnce && input.kind === 'message_undeliverable') {
          failOnce = false;
          throw new Error('transient activity write error');
        }
        return originalAppendActivity(input, options);
      });
    }
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'target') {
        targetFailed = true;
        throw new Error('target permanently failed');
      }
      if (sessionId === 'source') return sourceSession;
      return undefined;
    });

    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    try {
      const receipt = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: `bounce under ${fault} fault`,
        idempotencyKey: `m4-fault-${fault}`,
        deliveryTimeoutMs: 0,
      });
      expect(receipt.delivery).toBe('pending');

      await vi.waitFor(() => {
        expect(sourceEnqueued).toHaveLength(1);
      }, { timeout: 10_000, interval: 25 });

      expect(sourceEnqueued[0]).toContain('type="thread.delivery_failed"');
      expect(sourceEnqueued[0]).toContain(receipt.messageId);
      expect(sourceEnqueued[0]).toContain('target permanently failed');
      if (fault === 'appendActivity') {
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to append undeliverable thread activity',
          expect.objectContaining({ messageId: receipt.messageId }),
        );
      }
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);

  it('skips undeliverable bounce silently without retrying when the sender thread is archived', async () => {
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);
    const warnSpy = vi.spyOn(ix.get(ILogService), 'warn');
    let sourceArchived = false;
    let sourceLookupAfterArchive = 0;
    ix.stub(ISessionIndex, {
      get: async (id: string) => {
        if (id === 'source' && sourceArchived) {
          sourceLookupAfterArchive += 1;
          return { ...summaries['source']!, archived: true };
        }
        return summaries[id];
      },
      listRecent: async () => ({ items: Object.values(summaries) }),
    });
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'target') {
        sourceArchived = true;
        throw new Error('target failed after sender archived');
      }
      return undefined;
    });

    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    try {
      const receipt = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'sender archived before bounce',
        idempotencyKey: 'm4-archived-sender',
        deliveryTimeoutMs: 0,
      });
      expect(receipt.delivery).toBe('pending');
      await vi.waitFor(() => {
        expect(sourceLookupAfterArchive).toBe(1);
      }, { timeout: 5_000, interval: 25 });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(sourceLookupAfterArchive).toBe(1);
      expect(warnSpy).not.toHaveBeenCalledWith(
        'Failed to deliver undeliverable notification to sender thread',
        expect.anything(),
      );
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);

  it('cancels send watch immediately on markUndeliverable before delayed appendActivity finishes', async () => {
    const sourceCtx = createTestAgent();
    const sourceLoop = sourceCtx.get(IAgentLoopService);
    const sourceAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: { get: (id) => sourceCtx.get(id) },
      dispose: () => {},
    };
    const sourceSession: ISessionScopeHandle = {
      id: 'source',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => sourceAgent, get: () => sourceAgent, list: () => [sourceAgent] }]]),
      dispose: () => {},
    };
    const targetActivity = new Emitter<SessionActivityChangedEvent>();
    const targetHandle = observedSessionHandle('target', 'workspace-b', targetActivity);
    const targetAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: accessor([[IAgentPromptService, {
        lookup: () => undefined, enqueue: promptEnqueue, inject: promptInject, steer: promptSteer, abort: promptAbort,
      }]]),
      dispose: () => {},
    };
    const targetSession: ISessionScopeHandle = {
      id: 'target',
      kind: LifecycleScope.Session,
      accessor: accessor([
        [ISessionContext, targetHandle.accessor.get(ISessionContext)],
        [ISessionActivityView, targetHandle.accessor.get(ISessionActivityView)],
        [IAgentLifecycleService, { create: async () => targetAgent, get: () => targetAgent, list: () => [targetAgent] }],
      ]),
      dispose: () => {},
    };
    ix.stub(ISessionManager, {
      _serviceBrand: undefined,
      resume,
      list: () => [targetSession],
      get: (sessionId: string) => sessionId === 'target' ? targetSession : undefined,
      onDidCreateSession: Event.None,
      onDidForkSession: Event.None,
      onDidArchiveSession: Event.None,
      onDidCloseSession: Event.None,
    } as unknown as ISessionManager);
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);

    let failTargetOnce = true;
    let releaseTargetFail!: () => void;
    const targetFailGate = new Promise<void>((resolve) => { releaseTargetFail = resolve; });
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'source') return sourceSession;
      if (sessionId === 'target') {
        if (failTargetOnce) {
          failTargetOnce = false;
          await targetFailGate;
          throw new Error('target failed while watch active');
        }
        return targetSession;
      }
      return undefined;
    });

    const originalAppendActivity = mailbox.appendActivity.bind(mailbox);
    let injectedDelay = false;
    vi.spyOn(mailbox, 'appendActivity').mockImplementation(async (input, options) => {
      if (!injectedDelay && input.kind === 'message_undeliverable') {
        injectedDelay = true;
        targetActivity.fire({
          cause: 'turn_ended',
          state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
        });
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return originalAppendActivity(input, options);
    });

    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    try {
      sourceCtx.mockNextResponse({ type: 'text', text: 'Handled bounce' });
      sourceCtx.mockNextResponse({ type: 'text', text: 'Handled positive terminal' });

      const failed = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'watched message that fails before delayed activity',
        idempotencyKey: 'm3-activity-window-fail',
        notifyOnTerminal: true,
        deliveryTimeoutMs: 0,
      });
      expect(failed.delivery).toBe('pending');
      releaseTargetFail();

      await vi.waitFor(() => {
        expect(sourceCtx.llmCalls).toHaveLength(1);
      }, { timeout: 10_000, interval: 50 });
      await sourceLoop.settled();
      await new Promise((resolve) => setTimeout(resolve, 350));
      await sourceLoop.settled();
      await sourceCtx.wire.flush();

      const promptsAfterFail: string[] = [];
      for await (const record of sourceCtx.wire.readJournal()) {
        if (record.type === 'turn.prompt') {
          promptsAfterFail.push(JSON.stringify(record['input']));
        }
      }
      expect(promptsAfterFail).toHaveLength(1);
      expect(promptsAfterFail[0]).toContain('thread.delivery_failed');
      expect(promptsAfterFail[0]).toContain(failed.messageId);
      expect(promptsAfterFail.some((text) => text.includes('thread.terminal'))).toBe(false);

      const ok = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'positive control with watch',
        idempotencyKey: 'm3-activity-window-ok',
        notifyOnTerminal: true,
      });
      expect(ok.delivery).toBe('delivered');
      targetActivity.fire({
        cause: 'turn_ended',
        state: { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
      });
      await vi.waitFor(() => {
        expect(sourceCtx.llmCalls).toHaveLength(2);
      }, { timeout: 10_000, interval: 50 });
      await sourceLoop.settled();
      await sourceCtx.wire.flush();

      const promptsAfterPositive: string[] = [];
      for await (const record of sourceCtx.wire.readJournal()) {
        if (record.type === 'turn.prompt') {
          promptsAfterPositive.push(JSON.stringify(record['input']));
        }
      }
      expect(promptsAfterPositive).toHaveLength(2);
      expect(promptsAfterPositive[1]).toContain('thread.terminal');
    } finally {
      releaseTargetFail();
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
      await sourceCtx.dispose();
    }
  }, 60_000);

  it.each([1, 2] as const)('recovers undeliverable bounce when sender session index throws storage.io_failed on lookup #%d', async (failOnLookup) => {
    const sourceCtx = createTestAgent();
    const sourceLoop = sourceCtx.get(IAgentLoopService);
    const sourceAgent: IAgentScopeHandle = {
      id: MAIN_AGENT_ID,
      kind: LifecycleScope.Agent,
      accessor: { get: (id) => sourceCtx.get(id) },
      dispose: () => {},
    };
    const sourceSession: ISessionScopeHandle = {
      id: 'source',
      kind: LifecycleScope.Session,
      accessor: accessor([[IAgentLifecycleService, { create: async () => sourceAgent, get: () => sourceAgent, list: () => [sourceAgent] }]]),
      dispose: () => {},
    };
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);

    let targetFailed = false;
    let sourceLookupsAfterFail = 0;
    ix.stub(ISessionIndex, {
      get: async (id: string) => {
        if (id === 'source' && targetFailed) {
          sourceLookupsAfterFail += 1;
          if (sourceLookupsAfterFail === failOnLookup) {
            throw new StorageError(StorageErrors.codes.STORAGE_IO_FAILED, `transient sender index read #${failOnLookup}`);
          }
        }
        return summaries[id];
      },
      listRecent: async () => ({ items: Object.values(summaries) }),
    });
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'target') {
        targetFailed = true;
        throw new Error('target unreachable for m4 lookup fault');
      }
      if (sessionId === 'source') return sourceSession;
      return undefined;
    });

    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    try {
      sourceCtx.mockNextResponse({ type: 'text', text: 'Received bounce after transient index read error' });

      const receipt = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: `bounce lookup fault #${failOnLookup}`,
        idempotencyKey: `m4-lookup-io-failed-${failOnLookup}`,
        deliveryTimeoutMs: 0,
      });
      expect(receipt.delivery).toBe('pending');

      await vi.waitFor(() => {
        expect(sourceCtx.llmCalls).toHaveLength(1);
      }, { timeout: 10_000, interval: 50 });
      await sourceLoop.settled();
      await sourceCtx.wire.flush();

      const bouncePrompts: string[] = [];
      for await (const record of sourceCtx.wire.readJournal()) {
        if (record.type === 'turn.prompt') {
          bouncePrompts.push(JSON.stringify(record['input']));
        }
      }
      expect(bouncePrompts).toHaveLength(1);
      expect(bouncePrompts[0]).toContain('thread.delivery_failed');
      expect(bouncePrompts[0]).toContain(receipt.messageId);
      expect(sourceLookupsAfterFail).toBeGreaterThanOrEqual(failOnLookup + 1);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
      await sourceCtx.dispose();
    }
  }, 60_000);

  it('warns and terminates without recursion when post-claim sender index read persistently fails', async () => {
    ix.stub(IBootstrapService, { homeDir, storeDir: join(homeDir, 'store'), cacheDir: join(homeDir, 'cache'), platform: process.platform,
      getEnv: () => undefined, scope: (name: string) => name });
    ix.set(IHomeRuntimeService, new SyncDescriptor(HomeRuntimeHostService));
    ix.set(IHostFileSystem, new HostFileSystem());
    ix.set(IThreadMailboxStore, new SyncDescriptor(RuntimeThreadMailboxStore));
    const runtime = ix.get(IHomeRuntimeService);
    const mailbox = ix.get(IThreadMailboxStore);
    const warnSpy = vi.spyOn(ix.get(ILogService), 'warn');

    let targetFailed = false;
    let sourceLookupsAfterFail = 0;
    ix.stub(ISessionIndex, {
      get: async (id: string) => {
        if (id === 'source' && targetFailed) {
          sourceLookupsAfterFail += 1;
          if (sourceLookupsAfterFail >= 2) {
            throw new StorageError(StorageErrors.codes.STORAGE_IO_FAILED, 'persistent post-claim sender index failure');
          }
        }
        return summaries[id];
      },
      listRecent: async () => ({ items: Object.values(summaries) }),
    });
    resume.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'target') {
        targetFailed = true;
        throw new Error('target failed before persistent bounce read error');
      }
      return undefined;
    });

    const service = ix.get(IThreadCommunicationService);
    const source = ref(service.hostId, 'workspace-a', 'source');
    const target = ref(service.hostId, 'workspace-b', 'target');
    try {
      const receipt = await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source,
        target,
        content: 'persistent post-claim failure',
        idempotencyKey: 'm4-post-claim-persistent',
        deliveryTimeoutMs: 0,
      });
      expect(receipt.delivery).toBe('pending');

      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to deliver undeliverable notification to sender thread',
          expect.objectContaining({
            senderSessionId: 'source',
            targetSessionId: 'target',
          }),
        );
      }, { timeout: 10_000, interval: 50 });

      expect(sourceLookupsAfterFail).toBe(5);
    } finally {
      await service.shutdown();
      await mailbox.close();
      await runtime.close();
    }
  }, 30_000);
});

describe('agent harness mailbox teardown', () => {
  it.each([false, true])('closes the mailbox before its runtime and releases its SQLite files when shutdown fails=%s', async (failShutdown) => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agent-mailbox-close-'));
    const ctx = createTestAgent(
      homeDirServices(homeDir),
      appServices((reg) => { reg.define(IFileSystemStorageService, InMemoryStorageService); }),
    );
    const events: string[] = [];
    const failure = new Error('communication shutdown failed');
    try {
      await ctx.ready;
      const threads = ctx.get(IThreadCommunicationService);
      const mailbox = ctx.get(IThreadMailboxStore);
      const runtime = ctx.get(IHomeRuntimeService);
      await mailbox.setWorkspaceOverride('workspace-example', true);
      const shutdown = threads.shutdown.bind(threads);
      const closeMailbox = mailbox.close.bind(mailbox);
      const closeRuntime = runtime.close.bind(runtime);
      vi.spyOn(threads, 'shutdown').mockImplementation(async () => {
        events.push('communication');
        await shutdown();
        if (failShutdown) throw failure;
      });
      vi.spyOn(mailbox, 'close').mockImplementation(async () => {
        await closeMailbox();
        events.push('mailbox');
      });
      vi.spyOn(runtime, 'close').mockImplementation(async () => {
        events.push('runtime');
        await closeRuntime();
      });
      if (failShutdown) {
        await expect(ctx.dispose()).rejects.toBe(failure);
      } else {
        await ctx.dispose();
      }
      expect(events).toEqual(['communication', 'mailbox', 'runtime']);
      await drainQueryStoreDisposals();
      rmSync(homeDir, { recursive: true, force: true });
      expect(existsSync(homeDir)).toBe(false);
    } finally {
      await ctx.dispose();
      await drainQueryStoreDisposals();
      await rm(homeDir, { recursive: true, force: true });
    }
  }, 30_000);
});

function ref(hostId: string, workspaceId: string, sessionId: string): ThreadRef {
  return { hostId, workspaceId, sessionId };
}

function summary(id: string, workspaceId: string, updatedAt: number): SessionSummary {
  return { id, workspaceId, cwd: `/${workspaceId}`, createdAt: updatedAt, updatedAt, archived: false };
}

function observedSessionHandle(
  sessionId: string,
  workspaceId: string,
  activity: Emitter<SessionActivityChangedEvent>,
): ISessionScopeHandle {
  const state = { busy: false, mainTurnActive: false, pendingInteraction: 'none' as const };
  return {
    id: sessionId,
    kind: LifecycleScope.Session,
    accessor: accessor([
      [ISessionContext, {
        _serviceBrand: undefined,
        sessionId,
        workspaceId,
        sessionDir: sessionId,
        metaScope: sessionId,
        cwd: `/${workspaceId}`,
        scope: () => sessionId,
      }],
      [ISessionActivityView, {
        _serviceBrand: undefined,
        state: () => state,
        onDidChange: activity.event,
      }],
    ]),
    dispose: () => {},
  };
}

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

function inMemoryMailbox(options: { readonly activityRetainedLimit?: number } = {}): IThreadMailboxStore {
  const retainedLimit = options.activityRetainedLimit ?? 256;
  const activityByThread = new Map<string, {
    readonly epoch: string;
    readonly activities: StoredThreadActivity[];
    nextSeq: number;
    minSeq: number;
  }>();
  const overrides = new Map<string, boolean>();
  const activityState = (target: ThreadRef) => {
    const key = threadIdentity(target);
    let state = activityByThread.get(key);
    if (state === undefined) {
      state = { epoch: `epoch-${activityByThread.size + 1}`, activities: [], nextSeq: 1, minSeq: 1 };
      activityByThread.set(key, state);
    }
    return state;
  };
  return {
    _serviceBrand: undefined,
    readMessages: async () => ({ items: [] }),
    acceptMessage: async () => { throw new Error('Unexpected mailbox accept.'); },
    claimNext: async () => undefined,
    acknowledgeDelivery: async () => false,
    markUndeliverable: async () => false,
    cancelProducer: async () => 0,
    listPendingTargets: async () => [],
    appendActivity: async (input) => {
      const state = activityState(input.target);
      const activity: StoredThreadActivity = {
        seq: state.nextSeq,
        epoch: state.epoch,
        kind: input.kind,
        at: Date.now(),
        reason: input.reason,
        turnId: input.turnId,
        messageId: input.messageId,
      };
      state.nextSeq++;
      state.activities.push(activity);
      while (state.activities.length > retainedLimit) state.activities.shift();
      state.minSeq = state.activities[0]?.seq ?? state.nextSeq;
      return activity;
    },
    readActivity: async (target, afterSeq, limit) => {
      const state = activityState(target);
      if (afterSeq !== Number.MAX_SAFE_INTEGER && afterSeq < state.minSeq - 1) {
        throw new ThreadActivityCursorExpiredError(state.epoch, state.minSeq, state.nextSeq - 1);
      }
      return {
        epoch: state.epoch,
        latestSeq: state.nextSeq - 1,
        activities: state.activities.filter((activity) => activity.seq > afterSeq).slice(0, limit),
      };
    },
    getWorkspaceOverride: async (workspaceId) => overrides.get(workspaceId),
    setWorkspaceOverride: async (workspaceId, enabled) => {
      overrides.set(workspaceId, enabled);
    },
    clearWorkspaceOverride: async (workspaceId) => {
      overrides.delete(workspaceId);
    },
    close: async () => {},
  };
}

async function readPrepared(service: IThreadCommunicationService, input: Parameters<IThreadCommunicationService['readThread']>[0]) {
  let page = await service.readThread(input);
  for (let attempt = 0; page.incomplete === 'history_preparing'; attempt++) {
    expect(attempt).toBeLessThan(10);
    expect(page.nextCursor).toEqual(expect.any(String));
    page = await service.readThread({ ...input, cursor: page.nextCursor });
  }
  return page;
}

function threadIdentity(thread: ThreadRef): string {
  return `${thread.hostId}\u0000${thread.workspaceId}\u0000${thread.sessionId}`;
}
