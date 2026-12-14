import { Readable, type Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { attachErrorDetails } from '#/_base/errors/errors';
import { APIStatusError } from '#/kosong/contract/errors';
import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { createServices, TestInstantiationService } from '#/_base/di/test';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { SessionExecutionControl } from '#/session/executionControl/executionControlService';
import { IAgentConversationUndoParticipantRegistry } from '#/agent/contextMemory/conversationUndoParticipants';
import {
  IAgentContextInjectorService,
  type ContextInjectionContext,
  type ContextInjectionProvider,
} from '#/agent/contextInjector/contextInjector';
import { AgentContextInjectorService } from '#/agent/contextInjector/contextInjectorService';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { AgentSystemReminderService } from '#/agent/systemReminder/systemReminderService';
import {
  IAgentTaskService,
  type AgentTask,
  type AgentTaskInfo,
} from '#/agent/task/task';
import { renderNotificationXml } from '#/agent/task/notificationXml';
import { runningSubagentStatus } from '#/agent/task/runningSubagentStatus';
import { AgentTaskService, taskNotificationDeliveryKey } from '#/agent/task/taskService';
import { TaskNotified, TaskRestorationSettled, TaskStarted, TaskTerminated, TaskWaitDelivered } from '#/agent/task/taskOps';
import { ProcessTask } from '#/agent/tools/os/bash/process-task';
import { BashTool } from '#/agent/tools/os/bash/bashTool';
import { SubagentTool } from '#/agent/tools/agent/agentTool';
import { LocalRuntime } from '#/runtime/localRuntime';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import type { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { stubWorkspaceContext } from '../../session/workspaceContext/stub-workspace-context';
import { stubPermissionModeService } from '../permissionMode/stubs';
import { TaskStopTool } from '#/agent/tools/task/task-stop/taskStopTool';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { HostProcessError, type IHostProcess, type IHostProcessService } from '#/os/interface/hostProcess';
import { IConfigRegistry, IConfigService } from '#/app/config/config';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage, TaskOrigin } from '#/agent/contextMemory/types';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IFlagService } from '#/app/flag/flag';
import { IAgentGoalService } from '#/agent/goal/goal';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { SubagentTask } from '#/agent/tools/agent/subagent-task';
import { ITaskWaitTool, type TaskWaitInput } from '#/agent/tools/task/task-wait/task-wait';
import { TaskWaitTool } from '#/agent/tools/task/task-wait/taskWaitTool';
import { IWireService } from '#/wire/wire';
import { WireService } from '#/wire/wireService';
import { IEventBus } from '#/app/event/eventBus';
import { Emitter, Event } from '#/_base/event';
import { createTestAgent, sessionService, taskServices } from '../../harness';
import { AgentTaskPersistence } from '#/agent/task/persist';
import { createWireMetadataRecord } from '#/wire/record';
import { EventBusService } from '#/app/event/eventBusService';
import { IAgentBlobService } from '#/agent/blob/agentBlobService';
import { ContextAppendMessage, ContextApplyCompaction, ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { EventDispatcherService } from '#/state/eventDispatcherService';
import { ITaskService } from '#/app/task/task';
import { TaskService } from '#/app/task/taskService';
import { QuestionBackgroundTask } from '#/agent/tools/ask-user-question/question-background-task';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';

import { stubLog } from '../../_base/log/stubs';
import { stubContextMemory, type StubContextMemory } from '../contextMemory/stubs';
import { runWillBeginStepHooks, stubLoopWithHooks, type StubLoop } from '../loop/stubs';
import { stubFlag } from '../../app/flag/stubs';
import { executeTool } from '../../tools/fixtures/execute-tool';
import type { TaskServiceTestManager } from './stubs';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { stubExecutionControl } from '../../session/executionControl/stubs';

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

function fakeProcessTask(): AgentTask {
  return {
    idPrefix: 'test',
    kind: 'process',
    description: 'fake process task',
    start: () => {},
    toInfo: (base) => ({ ...base, kind: 'process', command: 'echo', pid: 0, exitCode: null }),
  };
}

type RestoreHook = IEventDispatcher['hooks']['onDidRestore'];

const noopBlob: IAgentBlobService = {
  _serviceBrand: undefined,
  offloadParts: async (parts) => parts,
  loadParts: async (parts) => parts,
  isBlobRef: () => false,
};

const runningExecution: Pick<ISessionExecutionControl, '_serviceBrand' | 'ready' | 'isHeld' | 'resumePoint' | 'isParked' | 'onDidChange'> = {
  _serviceBrand: undefined,
  onDidChange: Event.None as ISessionExecutionControl['onDidChange'],
  ready: async () => {},
  isHeld: () => false,
  resumePoint: () => undefined,
  isParked: () => false,
};

function stubWireService(): IWireService {
  return {
    _serviceBrand: undefined,
    seal: async () => {},
    appendRecord: () => {},
    readJournal: async function* () {},
    flush: async () => {},
  };
}

describe('AgentTaskService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let eventBus: EventBusService;
  let injectionProviders: Map<string, ContextInjectionProvider>;
  let agentHandles: Map<string, IAgentScopeHandle>;

  beforeEach(() => {
    disposables = new DisposableStore();
    ix = disposables.add(new TestInstantiationService());
    eventBus = disposables.add(new EventBusService());
    injectionProviders = new Map();
    agentHandles = new Map();
    ix.stub(IAgentLifecycleService, { get: (agentId) => agentHandles.get(agentId), list: () => [] });
    ix.stub(ILogService, stubLog());
    ix.stub(IAgentConversationUndoParticipantRegistry, {
      register: () => toDisposable(() => {}),
      list: () => [],
    });
    ix.stub(IWireService, stubWireService());
    ix.stub(IEventBus, eventBus);
    ix.stub(IAgentContextInjectorService, {
      register: (name, provider) => {
        injectionProviders.set(name, provider as ContextInjectionProvider);
        return toDisposable(() => {
          injectionProviders.delete(name);
        });
      },
    });
    ix.stub(ITaskService, {
      run: () => {
        throw new Error('ITaskService.run is not used by this test');
      },
      defer: () => {
        throw new Error('ITaskService.defer is not used by this test');
      },
    });
    ix.stub(IAgentContextMemoryService, stubContextMemory());
    ix.stub(ITelemetryService, { track: () => {}, track2: () => {} });
    ix.stub(IAgentToolRegistryService, {
      register: () => toDisposable(() => {}),
    });
    const loop = stubLoopWithHooks();
    loop.hooks.onWillBeginStep.register('context-injector', async (_ctx, next) => next());
    ix.stub(IAgentLoopService, loop);
    ix.stub(IConfigRegistry, { registerSection: () => {} });
    ix.stub(IConfigService, {
      get: (() => undefined) as IConfigService['get'],
    });
    ix.stub(
      ISessionContext,
      makeSessionContext({
        sessionId: 'test-session',
        workspaceId: 'test-ws',
        sessionDir: '/tmp/test-session',
        sessionScope: 'sessions/test-ws/test-session',
        cwd: '/tmp/test-session',
      }),
    );
    ix.stub(
      IAgentScopeContext,
      makeAgentScopeContext({
        agentId: 'main',
        agentScope: 'sessions/test-ws/test-session/agents/main',
      }),
    );
    ix.stub(IAtomicDocumentStore, {
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
      list: async () => [],
    });
    ix.stub(IFileSystemStorageService, {
      read: async () => undefined,
      readStream: async function* () {},
      write: async () => {},
      writeStream: async () => {},
      append: async () => {},
      list: async () => [],
      delete: async () => {},
      flush: async () => {},
      close: async () => {},
    });
    ix.stub(IAgentBlobService, noopBlob);
    ix.set(IAgentStateService, new AgentStateService());
    ix.stub(ISessionExecutionControl, runningExecution);
    ix.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    ix.set(IAgentTaskService, new SyncDescriptor(AgentTaskService));
  });
  afterEach(() => disposables.dispose());

  it('unfinished work excludes resident services but includes terminal results until delivered', async () => {
    const svc = ix.get(IAgentTaskService);
    const workStates: boolean[] = [];
    svc.onDidChangeWork?.(() => workStates.push(svc.hasUnfinishedWork()));
    let settle!: Parameters<AgentTask['start']>[0]['settle'];
    const finite = svc.registerTask({ ...fakeProcessTask(), start: (sink) => { settle = sink.settle; } });
    const resident = svc.registerTask(fakeProcessTask(), { lifetime: 'service' });
    await Promise.resolve();
    expect(svc.hasUnfinishedWork()).toBe(true);
    await settle({ status: 'completed' });
    expect(svc.hasUnfinishedWork()).toBe(true);
    expect(workStates.at(-1)).toBe(true);
    const loop = ix.get(IAgentLoopService) as StubLoop;
    await vi.waitFor(() => { expect(loop.queue.hasPendingRequests()).toBe(true); });
    loop.drainNextBatch(ix.get(IAgentContextMemoryService));
    await runWillBeginStepHooks(loop);
    await ix.get(IEventDispatcher).flush();
    expect(svc.getTask(finite)?.status).toBe('completed');
    expect(svc.hasUnfinishedWork()).toBe(false);
    expect(workStates.at(-1)).toBe(false);
    await svc.suppressTerminalNotification(resident);
    await svc.stop(resident);
  });

  it('invalidates work after foreground and invisible registration, and after rollback', async () => {
    const svc = ix.get(IAgentTaskService);
    const snapshots: Array<{ taskIds: string[]; unfinished: boolean }> = [];
    disposables.add(svc.onDidChangeWork!(() => snapshots.push({
      taskIds: svc.list(false).map((info) => info.taskId),
      unfinished: svc.hasUnfinishedWork(),
    })));

    const foregroundId = svc.registerTask(fakeProcessTask(), { detached: false });
    expect(snapshots.at(-1)).toEqual({ taskIds: [foregroundId], unfinished: true });

    const invisibleId = svc.registerTask(fakeProcessTask(), { deferVisibility: true });
    expect(svc.getTask(invisibleId)).toBeUndefined();
    expect(snapshots.at(-1)).toEqual({ taskIds: [foregroundId], unfinished: true });

    await svc.rollbackTaskRegistration!(invisibleId);
    expect(snapshots.at(-1)).toEqual({ taskIds: [foregroundId], unfinished: true });

    const eventCount = snapshots.length;
    svc.commitTaskRegistration!(foregroundId);
    expect(snapshots).toHaveLength(eventCount);
    await svc.stop(foregroundId);
  });

  it('registerTask / list / readOutput / stop', async () => {
    const svc = ix.get(IAgentTaskService);
    const id = svc.registerTask(fakeProcessTask());
    const listed = svc.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.taskId).toBe(id);
    expect(listed[0]?.kind).toBe('process');
    expect(await svc.readOutput(id)).toBe('');
    await svc.stop(id);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['TaskStop', 'stopByUser'] as const)(
    '%s aborts task-owned runs before waiting for descendant cleanup, retaining resumable scopes',
    async (path) => {
      const docs = mapBackedDocs();
      const bytes = new InMemoryStorageService();
      const childIx = buildAgentIx('agent-child', docs, bytes);
      const grandchildIx = buildAgentIx('agent-grandchild', docs, bytes);
      agentHandles.set('agent-child', { id: 'agent-child', accessor: childIx } as unknown as IAgentScopeHandle);
      agentHandles.set('agent-grandchild', { id: 'agent-grandchild', accessor: grandchildIx } as unknown as IAgentScopeHandle);
      const order: string[] = [];
      let rejectGrandchild!: (reason: unknown) => void;
      const grandchildCompletion = new Promise<{ result: string }>((_resolve, reject) => {
        rejectGrandchild = reject;
      });
      let rejectChild!: (reason: unknown) => void;
      const childCompletion = new Promise<{ result: string }>((_resolve, reject) => {
        rejectChild = reject;
      });
      const cancelGrandchild = vi.fn(() => true);
      const cancelChild = vi.fn(() => true);
      grandchildIx.stub(IAgentExecutionService, {
        cancel: cancelGrandchild,
        status: () => ({ state: order.includes('grandchild execution') ? 'cancelling' : 'running' }),
      });
      childIx.stub(IAgentExecutionService, {
        cancel: cancelChild,
        status: () => ({ state: order.includes('child execution') ? 'cancelling' : 'running' }),
      });
      const rootTasks = ix.get(IAgentTaskService);
      const childTasks = childIx.get(IAgentTaskService);
      const grandchildTasks = grandchildIx.get(IAgentTaskService);
      const grandchildTaskId = grandchildTasks.registerTask({
        ...fakeProcessTask(),
        start: async (sink) => {
          await new Promise<void>((resolve) => {
            sink.signal.addEventListener('abort', () => {
              order.push('grandchild task');
              resolve();
            }, { once: true });
          });
          await sink.settle({ status: 'killed' });
        },
      });
      const childController = new AbortController();
      childController.signal.addEventListener('abort', () => {
        order.push('child task', 'grandchild execution');
        rejectGrandchild(childController.signal.reason);
      });
      const childTaskId = childTasks.registerTask(new SubagentTask(
        { agentId: 'agent-grandchild', profileName: 'coder', completion: grandchildCompletion },
        'run grandchild',
        childController,
      ));
      const rootController = new AbortController();
      rootController.signal.addEventListener('abort', () => {
        order.push('parent task', 'child execution');
        rejectChild(rootController.signal.reason);
      });
      const rootTaskId = rootTasks.registerTask(new SubagentTask(
        { agentId: 'agent-child', profileName: 'coder', completion: childCompletion },
        'run child',
        rootController,
      ));
      await Promise.resolve();

      if (path === 'TaskStop') {
        const result = await executeTool(new TaskStopTool(rootTasks, ix.get(IAgentLifecycleService)), {
          turnId: 0,
          toolCallId: 'stop-parent',
          args: { task_id: rootTaskId, reason: 'stop the tree' },
          signal: new AbortController().signal,
        });
        expect(result.isError).not.toBe(true);
      } else {
        await rootTasks.stopByUser(rootTaskId);
      }

      expect(order).toEqual([
        'parent task', 'child execution', 'child task', 'grandchild execution', 'grandchild task',
      ]);
      expect(grandchildTasks.getTask(grandchildTaskId)).toMatchObject({ status: 'killed' });
      expect(childTasks.getTask(childTaskId)).toMatchObject({ status: 'killed' });
      expect(rootTasks.getTask(rootTaskId)).toMatchObject({ status: 'killed' });
      expect(grandchildIx.get(IAgentExecutionService).status().state).toBe('cancelling');
      expect(childIx.get(IAgentExecutionService).status().state).toBe('cancelling');
      expect(cancelGrandchild).not.toHaveBeenCalled();
      expect(cancelChild).not.toHaveBeenCalled();
      expect(agentHandles.has('agent-child')).toBe(true);
      expect(agentHandles.has('agent-grandchild')).toBe(true);
    },
    PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
  );

  it.each(['user', 'timeout'] as const)('aborts the task-owned run on %s before descendant force-stop completes without publishing an early terminal', async (path) => {
    const childIx = buildAgentIx('agent-child', mapBackedDocs(), new InMemoryStorageService());
    agentHandles.set('agent-child', { id: 'agent-child', accessor: childIx } as unknown as IAgentScopeHandle);
    childIx.stub(IConfigService, { get: (() => ({ killGracePeriodMs: 0 })) as IConfigService['get'] });
    const childTasks = childIx.get(IAgentTaskService);
    let enterForceStop!: () => void;
    const forceStopEntered = new Promise<void>((resolve) => { enterForceStop = resolve; });
    let releaseCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const descendantTaskId = childTasks.registerTask({
      ...fakeProcessTask(),
      start: async () => { await cleanup; },
      forceStop: async () => { enterForceStop(); await cleanup; },
    });
    const controller = new AbortController();
    const abort = vi.fn();
    const completion = new Promise<{ result: string }>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => { abort(); reject(controller.signal.reason); }, { once: true });
    });
    const rootTasks = ix.get(IAgentTaskService);
    const taskId = rootTasks.registerTask(new SubagentTask(
      { agentId: 'agent-child', profileName: 'coder', completion }, 'run child', controller,
    ), { timeoutMs: path === 'timeout' ? 1 : undefined });
    const expectedStatus = path === 'timeout' ? 'timed_out' : 'killed';
    const dispatch = vi.spyOn(ix.get(IEventDispatcher), 'dispatch');
    await Promise.resolve();
    let receiptSettled = false;
    const stopped = (path === 'timeout' ? rootTasks.wait(taskId) : rootTasks.stopByUser(taskId))
      .then((info) => { receiptSettled = true; return info; });
    try {
      await forceStopEntered;
      expect(controller.signal.aborted).toBe(true);
      expect(abort).toHaveBeenCalledOnce();
      expect(receiptSettled).toBe(false);
      expect(rootTasks.getTask(taskId)).toMatchObject({ status: 'running' });
      expect(childTasks.getTask(descendantTaskId)).toMatchObject({ status: 'running' });
      expect(dispatch.mock.calls.filter(([event]) => event.type === 'task.terminated')).toHaveLength(0);
    } finally {
      releaseCleanup();
      await stopped;
    }
    expect(await stopped).toMatchObject({ status: expectedStatus });
    expect(childTasks.getTask(descendantTaskId)).toMatchObject({ status: 'killed' });
    await ix.get(IEventDispatcher).flush();
    expect(dispatch.mock.calls.filter(([event]) => event.type === 'task.terminated')).toHaveLength(1);
    expect(await rootTasks.stopByUser(taskId)).toMatchObject({ status: expectedStatus });
    expect(abort).toHaveBeenCalledOnce();
    expect(agentHandles.has('agent-child')).toBe(true);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('shares concurrent stops and cancels only the task-owned run without child tasks', async () => {
    const childIx = buildAgentIx('agent-child', mapBackedDocs(), new InMemoryStorageService());
    agentHandles.set('agent-child', { id: 'agent-child', accessor: childIx } as unknown as IAgentScopeHandle);
    const childTasks = childIx.get(IAgentTaskService);
    expect(childTasks.list()).toEqual([]);
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    const stopAll = vi.spyOn(childTasks, 'stopAll').mockImplementation(async () => {
      await stopGate;
      return [];
    });
    let rejectChild!: (reason: unknown) => void;
    const completion = new Promise<{ result: string }>((_resolve, reject) => {
      rejectChild = reject;
    });
    const cancel = vi.fn(() => true);
    childIx.stub(IAgentExecutionService, { cancel });
    const controller = new AbortController();
    controller.signal.addEventListener('abort', () => rejectChild(controller.signal.reason));
    const rootTasks = ix.get(IAgentTaskService);
    const taskId = rootTasks.registerTask(new SubagentTask(
      { agentId: 'agent-child', profileName: 'coder', completion },
      'run child',
      controller,
    ));
    await Promise.resolve();

    const firstStop = rootTasks.stop(taskId, 'first stop');
    const secondStop = rootTasks.stop(taskId, 'second stop');
    expect(controller.signal.aborted).toBe(true);
    await Promise.resolve();
    expect(stopAll).toHaveBeenCalledTimes(1);
    expect(rootTasks.getTask(taskId)).toMatchObject({ status: 'running' });
    releaseStop();
    const [first, second] = await Promise.all([firstStop, secondStop]);
    expect(first).toMatchObject({ status: 'killed', stopReason: 'first stop' });
    expect(second).toEqual(first);
    expect(controller.signal.aborted).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('retries a rejected tracked cancel and merges a stop reentered by its synchronous cancellation event', async () => {
    ix.set(ITaskService, new SyncDescriptor(TaskService));
    const rootTasks = ix.get(IAgentTaskService);
    const handle = disposables.add(ix.get(ITaskService).defer());
    const originalCancel = handle.cancel.bind(handle);
    const cancel = vi.spyOn(handle, 'cancel').mockImplementationOnce(() => { throw new Error('cancel failed'); });
    const entry = rootTasks.track(handle, {
      description: 'tracked child', toInfo: (base) => ({ ...base, kind: 'question', questionCount: 1 }),
    });
    await expect(rootTasks.stopByUser(entry.taskId)).rejects.toThrow('cancel failed');
    expect(rootTasks.getTask(entry.taskId)).toMatchObject({ status: 'running' });
    let reentered: Promise<AgentTaskInfo | undefined> | undefined;
    cancel.mockImplementation(() => {
      reentered = rootTasks.stopByUser(entry.taskId);
      originalCancel();
    });
    const dispatch = vi.spyOn(ix.get(IEventDispatcher), 'dispatch');
    const stopped = await rootTasks.stopByUser(entry.taskId);
    expect(stopped).toMatchObject({ status: 'killed' });
    expect(await reentered).toEqual(stopped);
    expect(cancel).toHaveBeenCalledTimes(2);
    await ix.get(IEventDispatcher).flush();
    expect(dispatch.mock.calls.filter(([event]) => event.type === 'task.terminated')).toHaveLength(1);
    expect(await rootTasks.stopByUser(entry.taskId)).toEqual(stopped);
    expect(cancel).toHaveBeenCalledTimes(2);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('waits for all descendant stop attempts and retains the parent when a sibling cancel fails', async () => {
    ix.set(IFileSystemStorageService, new InMemoryStorageService());
    const childIx = buildAgentIx('agent-child', mapBackedDocs(), new InMemoryStorageService());
    agentHandles.set('agent-child', { id: 'agent-child', accessor: childIx } as unknown as IAgentScopeHandle);
    childIx.stub(IConfigService, { get: (() => ({ killGracePeriodMs: 0 })) as IConfigService['get'] });
    childIx.set(ITaskService, new SyncDescriptor(TaskService));
    const childTasks = childIx.get(IAgentTaskService);
    const handle = disposables.add(childIx.get(ITaskService).defer());
    const cancelError = new Error('cancel failed');
    const cancel = vi.spyOn(handle, 'cancel').mockImplementationOnce(() => { throw cancelError; });
    const failed = childTasks.track(handle, {
      description: 'failed cancel', toInfo: (base) => ({ ...base, kind: 'question', questionCount: 1 }),
    });
    let enterForceStop!: () => void;
    const forceStopEntered = new Promise<void>((resolve) => { enterForceStop = resolve; });
    let releaseCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    let cleanupFinished = false;
    const slowId = childTasks.registerTask({
      ...fakeProcessTask(),
      start: async () => { await cleanup; },
      forceStop: async () => { enterForceStop(); await cleanup; cleanupFinished = true; },
    });
    const controller = new AbortController();
    const completion = new Promise<{ result: string }>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => { reject(controller.signal.reason); }, { once: true });
    });
    const rootTasks = ix.get(IAgentTaskService);
    const taskId = rootTasks.registerTask(new SubagentTask(
      { agentId: 'agent-child', profileName: 'coder', completion }, 'run child', controller,
    ));
    const stopAll = vi.spyOn(childTasks, 'stopAll');
    const dispatch = vi.spyOn(ix.get(IEventDispatcher), 'dispatch');
    const logError = vi.spyOn(ix.get(ILogService), 'error');
    await Promise.resolve();
    let receiptSettled = false;
    const stopped = rootTasks.stopByUser(taskId).then(
      (info) => { receiptSettled = true; return info; },
      (error) => { receiptSettled = true; throw error; },
    );
    const rejected = expect(stopped).rejects.toBe(cancelError);
    try {
      await forceStopEntered;
      await ix.get(IEventDispatcher).flush();
      expect(controller.signal.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
      expect(childTasks.getTask(failed.taskId)).toMatchObject({ status: 'running' });
      expect(childTasks.getTask(slowId)).toMatchObject({ status: 'running' });
      expect(cleanupFinished).toBe(false);
      expect(rootTasks.getTask(taskId)).toMatchObject({ status: 'running' });
      expect(receiptSettled).toBe(false);
      expect(dispatch.mock.calls.filter(([event]) => event.type === 'task.terminated')).toHaveLength(0);
      expect(logError).not.toHaveBeenCalled();
    } finally {
      releaseCleanup();
      await rejected;
    }
    expect(rootTasks.getTask(taskId)?.status).toBe('running');
    expect(rootTasks.getTask(taskId)?.stopReason).toContain('cancel failed');
    expect(cleanupFinished).toBe(true);
    expect(childTasks.getTask(slowId)).toMatchObject({ status: 'killed' });
    expect(childTasks.getTask(failed.taskId)).toMatchObject({ status: 'running' });
    await expect(stopAll.mock.results[0]!.value).rejects.toBe(cancelError);
    expect(logError).toHaveBeenCalledWith('task cleanup failed; execution retained without terminal receipt', { taskId, error: cancelError });
    await ix.get(IEventDispatcher).flush();
    expect(dispatch.mock.calls.filter(([event]) => event.type === 'task.terminated')).toHaveLength(0);
    expect(await rootTasks.stopByUser(taskId)).toMatchObject({ status: 'killed' });
    expect(childTasks.getTask(failed.taskId)?.status).toBe('killed');
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(stopAll).toHaveBeenCalledTimes(2);
    expect(agentHandles.has('agent-child')).toBe(true);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('stops one prompt-owned subagent task without cancelling another run on its child scope', async () => {
    const childIx = buildAgentIx('agent-child', mapBackedDocs(), new InMemoryStorageService());
    agentHandles.set('agent-child', { id: 'agent-child', accessor: childIx } as unknown as IAgentScopeHandle);
    const rootTasks = ix.get(IAgentTaskService);
    const registerPromptRun = (label: string) => {
      const controller = new AbortController();
      const completion = new Promise<{ result: string }>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      const taskId = rootTasks.registerTask(new SubagentTask(
        { agentId: 'agent-child', profileName: 'coder', completion },
        label,
        controller,
      ));
      return { taskId, controller };
    };
    const first = registerPromptRun('first prompt');
    const second = registerPromptRun('queued prompt');
    const cancelScope = vi.fn((reason?: unknown) => {
      first.controller.abort(reason);
      second.controller.abort(reason);
      return true;
    });
    childIx.stub(IAgentExecutionService, { cancel: cancelScope });
    await Promise.resolve();

    expect(await rootTasks.stopByUser(first.taskId)).toMatchObject({ status: 'killed' });
    expect(first.controller.signal.aborted).toBe(true);
    expect(rootTasks.getTask(second.taskId)).toMatchObject({ status: 'running' });
    expect(second.controller.signal.aborted).toBe(false);
    expect(cancelScope).not.toHaveBeenCalled();
    expect(await rootTasks.stopByUser(second.taskId)).toMatchObject({ status: 'killed' });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('wait with a timeout beyond the timer ceiling does not resolve immediately', async () => {
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(fakeProcessTask());
    const waited = svc.wait(taskId, 10 * 365 * 24 * 3600 * 1000);
    const early = await Promise.race([
      waited.then(() => 'returned' as const),
      new Promise<'waiting'>((resolve) => setTimeout(() => {
        resolve('waiting');
      }, 50)),
    ]);
    expect(early).toBe('waiting');
    await svc.stop(taskId);
    await expect(waited).resolves.toMatchObject({ taskId });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  function capturingWire(): { records: Record<string, unknown>[] } {
    const records: Record<string, unknown>[] = [];
    ix.stub(IWireService, {
      ...stubWireService(),
      appendRecord: (record: Record<string, unknown>) => {
        records.push(record);
      },
    } as IWireService);
    return { records };
  }

  function outputtingTask(output: string): AgentTask {
    return {
      ...fakeProcessTask(),
      start: async (sink) => {
        sink.appendOutput(output);
        await sink.settle({ status: 'completed' });
      },
    };
  }

  it('task.terminated dispatch carries the retained output tail as outputTail', async () => {
    const { records } = capturingWire();
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('line one\nline two\n'));

    await svc.wait(taskId, 1000);

    const terminated = records.filter((record) => record['type'] === 'task.terminated');
    expect(terminated).toHaveLength(1);
    expect(terminated[0]).toMatchObject({
      info: { taskId, status: 'completed' },
      outputTail: 'line one\nline two\n',
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('task.terminated outputTail is bounded to the last 4 KiB of retained output', async () => {
    const { records } = capturingWire();
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('x'.repeat(8 * 1024)));

    await svc.wait(taskId, 1000);

    const terminated = records.find((record) => record['type'] === 'task.terminated');
    expect(terminated?.['outputTail']).toBe('x'.repeat(4 * 1024));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('task.terminated dispatch omits outputTail when the task produced no output', async () => {
    const { records } = capturingWire();
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => {
        await sink.settle({ status: 'completed' });
      },
    });

    await svc.wait(taskId, 1000);

    const terminated = records.find((record) => record['type'] === 'task.terminated');
    expect(terminated?.['outputTail']).toBeUndefined();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  function stubLoop(): StubLoop {
    return ix.get(IAgentLoopService) as unknown as StubLoop;
  }

  async function waitForCondition(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }

  it('bounds output retained across simultaneous active tasks without evicting execution records', async () => {
    ix.set(IFileSystemStorageService, new InMemoryStorageService());
    const svc = ix.get(IAgentTaskService);
    const output = 'x'.repeat(256 * 1024);
    const ids = Array.from({ length: 12 }, () => svc.registerTask({
      ...fakeProcessTask(),
      start: (sink) => sink.appendOutput(output),
    }, { detached: false }));
    await vi.waitFor(() => {
      const stats = svc.getRetentionStats!();
      expect(stats.activeTaskCount).toBe(12);
      expect(stats.taskOutputSizes.every((size) => size === output.length)).toBe(true);
      expect(stats.retainedOutputBytes).toBeLessThanOrEqual(1024 * 1024);
    });
    for (const taskId of ids) {
      expect(svc.getTask(taskId)?.status).toBe('running');
      expect(await svc.readOutput(taskId)).toBe(output);
    }
    await svc.stopAll();
    await vi.waitFor(() => expect(svc.getRetentionStats!().activeTaskCount).toBe(0));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('archives process, subagent, question and tracked executions while preserving output and notification deduplication', async () => {
    ix.set(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(ITaskService, new SyncDescriptor(TaskService));
    const svc = ix.get(IAgentTaskService);
    const ids: string[] = [];
    for (let batch = 0; batch < 3; batch++) {
      for (let i = 0; i < 8; i++) {
        const tasks: AgentTask[] = [
          outputtingTask('process-output'),
          new SubagentTask({ agentId: 'child', profileName: 'coder', completion: Promise.resolve({ result: 'agent-output' }) }, 'child', new AbortController()),
          new QuestionBackgroundTask(async () => ({ output: '{"answers":{"choice":"yes"}}' }), 'question', { questionCount: 1 }),
        ];
        for (const task of tasks) {
          const taskId = svc.registerTask(task);
          ids.push(taskId);
          await svc.wait(taskId);
        }
        const handle = disposables.add(ix.get(ITaskService).run(async (_signal, output) => {
          await Promise.resolve();
          output('tracked-output');
        }));
        const entry = svc.track(handle, {
          description: 'tracked',
          toInfo: (base) => ({ ...base, kind: 'question', questionCount: 1 }),
        });
        ids.push(entry.taskId);
        await svc.wait(entry.taskId);
      }
      await vi.waitFor(() => expect(svc.getRetentionStats!().activeTaskCount).toBe(0));
      expect(svc.getRetentionStats!().cachedOutputCount).toBe(0);
    }
    expect(svc.list(false).map((info) => info.taskId)).toEqual(ids);
    expect(svc.list(false, 40, 0).map((info) => info.taskId)).toEqual(ids.slice(0, 40));
    expect(svc.list(false, 40, 40).map((info) => info.taskId)).toEqual(ids.slice(40, 80));
    expect(svc.list(false, 40, 80).map((info) => info.taskId)).toEqual(ids.slice(80));
    expect(svc.list(false, 40, ids.length)).toEqual([]);
    for (let i = 0; i < ids.length; i++) {
      expect(await svc.readOutput(ids[i]!)).toBe([
        'process-output', 'agent-output', '{"answers":{"choice":"yes"}}', 'tracked-output',
      ][i % 4]);
      expect(await svc.wait(ids[i]!)).toMatchObject({ status: 'completed' });
    }
    const requests = stubLoop().queue.drain();
    expect(requests).toHaveLength(ids.length);
    for (const request of requests) stubLoop().queue.enqueue(request);
    await (svc as TaskServiceTestManager).reconcile();
    expect(stubLoop().queue.drain()).toEqual(requests);
    svc.markTasksDeliveredViaWait(ids.map((taskId) => ({ taskId, status: 'completed' })));
    await (svc as TaskServiceTestManager).reconcile();
    expect(requests.every((request) => request.aborted)).toBe(true);
    expect(stubLoop().hasPendingRequests()).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('logs a failed live task metadata write and rewrites the record on the next write', async () => {
    const docs = ix.get(IAtomicDocumentStore);
    const error = new Error('disk full');
    const setDoc = vi.spyOn(docs, 'set').mockRejectedValueOnce(error);
    const logError = vi.spyOn(ix.get(ILogService), 'error');
    const svc = ix.get(IAgentTaskService);
    let release!: () => void;
    const running = new Promise<void>((resolve) => { release = resolve; });
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => { await running; await sink.settle({ status: 'completed' }); },
    });
    try {
      await vi.waitFor(() => {
        expect(logError).toHaveBeenCalledWith('task metadata persistence failed; retrying on next write', { taskId, error });
      });

      await svc.suppressTerminalNotification(taskId);
      expect(setDoc).toHaveBeenCalledTimes(2);
      expect(setDoc.mock.calls[1]![2]).toMatchObject({
        taskId,
        terminalNotificationSuppressed: true,
      });
    } finally {
      release();
      await svc.wait(taskId);
    }
  });

  it('retains all unpersisted output after an append failure rather than advertising a partial file as complete', async () => {
    const storage = new InMemoryStorageService();
    ix.set(IFileSystemStorageService, storage);
    const append = vi.spyOn(storage, 'append');
    const svc = ix.get(IAgentTaskService);
    const prefix = 'persisted-prefix\n';
    const failed = 'not-on-disk\n' + 'x'.repeat(2 * 1024 * 1024);
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => {
        sink.appendOutput(prefix);
        await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(1));
        append.mockRejectedValue(new Error('storage unavailable'));
        sink.appendOutput(failed);
        sink.appendOutput('after-failure');
        await sink.settle({ status: 'completed' });
      },
    });
    await svc.wait(taskId);
    const internals = svc as unknown as { tasks: Map<string, unknown>; cachedOutputs: Map<string, unknown> };
    await vi.waitFor(() => expect(internals.tasks.size).toBe(0));
    expect(internals.cachedOutputs.has(taskId)).toBe(true);
    expect(await svc.readOutput(taskId)).toBe(prefix + failed + 'after-failure');
    expect(await svc.getOutputSnapshot(taskId, 13)).toMatchObject({
      fullOutputAvailable: false,
      outputSizeBytes: Buffer.byteLength(prefix + failed + 'after-failure'),
      truncated: true,
      preview: 'after-failure',
    });
    vi.spyOn(storage, 'read').mockRejectedValue(new Error('prefix unavailable'));
    expect(await svc.getOutputSnapshot(taskId, Number.MAX_SAFE_INTEGER)).toMatchObject({
      preview: failed + 'after-failure',
      outputSizeBytes: Buffer.byteLength(prefix + failed + 'after-failure'),
      truncated: true,
      fullOutputAvailable: false,
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('retains ownership when a spill replaces the output queue after archive has read the old queue', async () => {
    const storage = new InMemoryStorageService();
    ix.set(IFileSystemStorageService, storage);
    let failWrite!: () => void;
    const writeGate = new Promise<void>((_resolve, reject) => {
      failWrite = () => reject(new Error('late spill failed'));
    });
    const append = vi.spyOn(storage, 'append').mockImplementation(() => writeGate);
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => {
        sink.appendOutput('only-output');
        await sink.settle({ status: 'completed' });
        await cleanupGate;
      },
    }, { detached: false });
    const internals = svc as unknown as {
      tasks: Map<string, { outputWriteQueue: Promise<void> }>;
      cachedOutputs: Map<string, unknown>;
    };
    const entry = internals.tasks.get(taskId)!;
    let queue = entry.outputWriteQueue;
    let oldQueueRead = false;
    Object.defineProperty(entry, 'outputWriteQueue', {
      get: () => {
        if (!oldQueueRead) {
          oldQueueRead = true;
          queueMicrotask(() => svc.persistOutput(taskId));
        }
        return queue;
      },
      set: (value: Promise<void>) => { queue = value; },
    });
    await svc.wait(taskId);
    releaseCleanup();
    await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(1));
    expect(oldQueueRead).toBe(true);
    expect(internals.tasks.has(taskId)).toBe(true);
    failWrite();
    await vi.waitFor(() => expect(internals.tasks.has(taskId)).toBe(false));
    expect(internals.cachedOutputs.has(taskId)).toBe(true);
    expect(await svc.getOutputSnapshot(taskId, 1_000)).toMatchObject({
      preview: 'only-output',
      outputSizeBytes: 11,
      fullOutputAvailable: false,
      truncated: false,
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['commit', 'rollback'] as const)('keeps pressure-spilled private metadata unpublished through settlement until %s', async (action) => {
    const docs = mapBackedDocs();
    const storage = new InMemoryStorageService();
    ix.set(IAtomicDocumentStore, docs);
    ix.set(IFileSystemStorageService, storage);
    const svc = ix.get(IAgentTaskService);
    let finish!: () => void;
    const completion = new Promise<void>((resolve) => { finish = resolve; });
    const output = 'p'.repeat(600 * 1024);
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => {
        sink.appendOutput(output);
        await completion;
        await sink.settle({ status: 'completed' });
      },
    }, { deferVisibility: true });
    const otherId = svc.registerTask({
      ...fakeProcessTask(),
      start: (sink) => sink.appendOutput('q'.repeat(600 * 1024)),
    }, { detached: false });
    const scope = 'sessions/test-ws/test-session/agents/main/tasks';
    await vi.waitFor(async () => {
      expect(await storage.read(`${scope}/${taskId}`, 'output.log')).toHaveLength(output.length);
    });
    finish();
    await svc.wait(taskId);
    expect(await docs.get(scope, `${taskId}.json`)).toBeUndefined();
    expect(svc.getTask(taskId)).toBeUndefined();
    expect(stubLoop().hasPendingRequests()).toBe(false);
    const freshIx = buildAgentIx('main', docs, storage);
    const fresh = freshIx.get(IAgentTaskService) as TaskServiceTestManager;
    await fresh.loadFromDisk();
    await fresh.reconcile();
    expect(fresh.getTask(taskId)).toBeUndefined();
    expect(freshIx.get(IAgentContextMemoryService).get()).toEqual([]);
    if (action === 'commit') {
      svc.commitTaskRegistration!(taskId);
      await vi.waitFor(async () => {
        expect(await docs.get(scope, `${taskId}.json`)).toMatchObject({ taskId, status: 'completed' });
      });
      await fresh.loadFromDisk();
      await fresh.reconcile();
      expect(fresh.getTask(taskId)).toMatchObject({ taskId, status: 'completed' });
      expect(await fresh.readOutput(taskId)).toBe(output);
      expect(freshIx.get(IAgentContextMemoryService).get()).toHaveLength(1);
      await fresh.reconcile();
      expect(freshIx.get(IAgentContextMemoryService).get()).toHaveLength(1);
    } else {
      await svc.rollbackTaskRegistration!(taskId);
      expect(await storage.read(`${scope}/${taskId}`, 'output.log')).toBeUndefined();
      await fresh.loadFromDisk();
      await fresh.reconcile();
      expect(fresh.getTask(taskId)).toBeUndefined();
    }
    await svc.stop(otherId);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps the execution record until lifecycle cleanup and output persistence have both finished', async () => {
    const storage = new InMemoryStorageService();
    ix.set(IFileSystemStorageService, storage);
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const append = storage.append.bind(storage);
    vi.spyOn(storage, 'append').mockImplementation(async (...args) => {
      await writeGate;
      await append(...args);
    });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => {
        sink.appendOutput('held output');
        await sink.settle({ status: 'completed' });
        await cleanupGate;
      },
    });
    const internals = svc as unknown as { tasks: Map<string, unknown> };
    await vi.waitFor(() => expect(svc.getTask(taskId)?.status).toBe('completed'));
    expect(internals.tasks.has(taskId)).toBe(true);
    releaseWrite();
    await svc.wait(taskId);
    expect(await svc.readOutput(taskId)).toBe('held output');
    expect(internals.tasks.has(taskId)).toBe(true);
    releaseCleanup();
    await vi.waitFor(() => expect(internals.tasks.has(taskId)).toBe(false));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps a completed private registration invisible until commit and then archives it once', async () => {
    ix.set(IFileSystemStorageService, new InMemoryStorageService());
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('private result'), { deferVisibility: true });
    await svc.wait(taskId);
    const internals = svc as unknown as { tasks: Map<string, unknown> };
    expect(svc.getTask(taskId)).toBeUndefined();
    expect(svc.list(false)).toEqual([]);
    expect(stubLoop().hasPendingRequests()).toBe(false);
    expect(internals.tasks.has(taskId)).toBe(true);
    svc.commitTaskRegistration!(taskId);
    await vi.waitFor(() => expect(internals.tasks.has(taskId)).toBe(false));
    expect(await svc.readOutput(taskId)).toBe('private result');
    expect(stubLoop().queue.drain()).toHaveLength(1);
    svc.commitTaskRegistration!(taskId);
    expect(stubLoop().hasPendingRequests()).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('rolls back a completed private registration without leaving an output cache or notification', async () => {
    const storage = new InMemoryStorageService();
    ix.set(IFileSystemStorageService, storage);
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('private result'), { deferVisibility: true });
    await svc.wait(taskId);
    await svc.rollbackTaskRegistration!(taskId);
    expect(svc.getTask(taskId)).toBeUndefined();
    expect(await svc.readOutput(taskId)).toBe('');
    expect(stubLoop().hasPendingRequests()).toBe(false);
    expect(await storage.read(`sessions/test-ws/test-session/agents/main/tasks/${taskId}`, 'output.log')).toBeUndefined();
    const internals = svc as unknown as { tasks: Map<string, unknown>; cachedOutputs: Map<string, unknown> };
    expect(internals.tasks.size).toBe(0);
    expect(internals.cachedOutputs.size).toBe(0);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('enqueues a terminal notification for a finished detached task', async () => {
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('done\n'));

    await svc.wait(taskId, 1000);
    const loop = stubLoop();
    await waitForCondition(() => loop.hasPendingRequests());

    expect(loop.hasPendingRequests()).toBe(true);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['agent', 'process'] as const)('delivers the exhausted retry count and original failure in a %s task notification', async kind => {
    const error = attachErrorDetails(new APIStatusError(500, 'generation_failed: Generation failed.'), {
      retry: false, retry_exhausted: true, retry_attempts: 5, retry_max_attempts: 5,
    });
    const svc = ix.get(IAgentTaskService);
    const task: AgentTask = kind === 'agent'
      ? new SubagentTask({ agentId: 'fixture-child', profileName: 'example-worker', completion: Promise.reject(error) },
        'Synthetic work', new AbortController())
      : { ...fakeProcessTask(), start: async () => { throw error; } };
    const taskId = svc.registerTask(task);
    expect(await svc.wait(taskId)).toMatchObject({ status: 'failed',
      stopReason: 'Retry attempts exhausted (5/5). generation_failed: Generation failed.' });
    const loop = stubLoop();
    await waitForCondition(() => loop.hasPendingRequests());
    const context = ix.get(IAgentContextMemoryService) as StubContextMemory;
    loop.drainNextBatch(context);
    await runWillBeginStepHooks(loop);
    const notification = context.messages.find(message => message.origin?.kind === 'task' && message.origin.taskId === taskId);
    expect(JSON.stringify(notification?.content)).toContain('Retry attempts exhausted (5/5). generation_failed: Generation failed.');
    expect(error.message).toBe('generation_failed: Generation failed.');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('records external-main task notifications without enqueueing a model step', async () => {
    ix.stub(ISessionMetadata, {
      onDidChangeMetadata: Event.None as ISessionMetadata['onDidChangeMetadata'],
      snapshot: () => ({ id: 'test-session', createdAt: 0, updatedAt: 0, archived: false }),
      read: async () => ({
        id: 'test-session',
        createdAt: 0,
        updatedAt: 0,
        archived: false,
        custom: { externalClient: {
          connectionId: 'conn-1', clientName: 'Example Client', sessionRef: 'session-1', driver: 'external' as const,
        } },
      }),
    });
    const notified: string[] = [];
    disposables.add(eventBus.subscribe(TaskNotified, (event) => notified.push(event.sourceId)));
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('done\n'));

    await svc.wait(taskId, 1000);
    await waitForCondition(() => notified.includes(taskId));

    expect(notified).toEqual([taskId]);
    expect(stubLoop().hasPendingRequests()).toBe(false);
    expect((ix.get(IAgentContextMemoryService) as StubContextMemory).messages).toEqual([]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('injects and records only one terminal notification when the same task changes from failed to lost', async () => {
    const notified: string[] = [];
    disposables.add(eventBus.subscribe(TaskNotified, (event) => notified.push(event.sourceId)));
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => { await sink.settle({ status: 'failed' }); },
    });
    await svc.wait(taskId);
    const loop = stubLoop();
    await waitForCondition(() => loop.hasPendingRequests());
    const context = ix.get(IAgentContextMemoryService) as StubContextMemory;
    loop.drainNextBatch(context);
    await runWillBeginStepHooks(loop);
    await waitForCondition(() => (svc as AgentTaskService)['ghosts'].has(taskId));

    const ghosts = (svc as AgentTaskService)['ghosts'];
    ghosts.set(taskId, { ...ghosts.get(taskId)!, status: 'lost' });
    await runWillBeginStepHooks(loop, true);
    expect(context.messages.filter((message) => message.origin?.kind === 'task' && message.origin.taskId === taskId))
      .toHaveLength(1);
    expect(notified).toEqual([taskId]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('injects one terminal notification for each of two different tasks', async () => {
    const svc = ix.get(IAgentTaskService);
    const taskA = svc.registerTask(outputtingTask('a'));
    const taskB = svc.registerTask(outputtingTask('b'));
    await svc.wait(taskA);
    await svc.wait(taskB);
    const loop = stubLoop();
    await waitForCondition(() => loop.queue.pendingKinds().length === 2);
    const context = ix.get(IAgentContextMemoryService) as StubContextMemory;
    loop.drainNextBatch(context);
    expect(context.messages.filter((message) => message.origin?.kind === 'task')
      .map((message) => (message.origin as TaskOrigin).taskId).toSorted())
      .toEqual([taskA, taskB].toSorted());
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('recognizes status-qualified task wait keys recorded by older sessions', async () => {
    ix.get(IAgentTaskService);
    const taskId = 'test-legacy';
    await ix.get(IEventDispatcher).dispatch(new TaskWaitDelivered({
      keys: [`${taskId}\0failed\0task:${taskId}:failed`],
    }));
    await ix.get(IEventDispatcher).flush();
    expect(ix.get(IAgentStateService).get(taskNotificationDeliveryKey)).toContain(taskId);
  });

  it('does not mark a TaskWait delivery until its tool result is appended and flushed', async () => {
    const svc = ix.get(IAgentTaskService);
    const workStates: boolean[] = [];
    svc.onDidChangeWork?.(() => workStates.push(svc.hasUnfinishedWork()));
    const taskId = svc.registerTask(outputtingTask('report'));
    await svc.wait(taskId);
    const loop = stubLoop();
    await waitForCondition(() => loop.hasPendingRequests());
    const deliveryKey = taskId;
    svc.markTasksDeliveredViaWait([{ taskId, status: 'completed' }], 'tool-call-1');
    expect(ix.get(IAgentStateService).get(taskNotificationDeliveryKey)).not.toContain(deliveryKey);
    expect(loop.hasPendingRequests()).toBe(true);
    await loop.hooks.onDidAppendToolResult.run({ toolCallId: 'tool-call-1', isError: true });
    expect(ix.get(IAgentStateService).get(taskNotificationDeliveryKey)).not.toContain(deliveryKey);
    expect(workStates.at(-1)).toBe(true);
    svc.markTasksDeliveredViaWait([{ taskId, status: 'completed' }], 'tool-call-2');
    await loop.hooks.onDidAppendToolResult.run({ toolCallId: 'tool-call-2', isError: false });
    expect(ix.get(IAgentStateService).get(taskNotificationDeliveryKey)).toContain(deliveryKey);
    expect(loop.hasPendingRequests()).toBe(false);
    expect(workStates.at(-1)).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('markTasksDeliveredViaWait suppresses the automatic terminal notification', async () => {
    const svc = ix.get(IAgentTaskService);
    const workStates: boolean[] = [];
    svc.onDidChangeWork?.(() => workStates.push(svc.hasUnfinishedWork()));
    const taskId = svc.registerTask(outputtingTask('done\n'));
    svc.markTasksDeliveredViaWait([{ taskId, status: 'completed' }]);

    await svc.wait(taskId, 1000);
    const loop = stubLoop();
    await waitForCondition(() => loop.hasPendingRequests());
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(loop.hasPendingRequests()).toBe(false);
    expect(loop.launches).toEqual([]);

    const deliveryKey = taskId;
    const states = ix.get(IAgentStateService);
    await waitForCondition(() => states.get(taskNotificationDeliveryKey).length > 0);
    expect(states.get(taskNotificationDeliveryKey)).toContain(deliveryKey);
    expect(workStates.at(-1)).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('aborts an already-enqueued terminal notification when the task is marked delivered via wait', async () => {
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('done\n'));

    await svc.wait(taskId, 1000);
    const loop = stubLoop();
    await waitForCondition(() => loop.hasPendingRequests());
    expect(loop.hasPendingRequests()).toBe(true);

    svc.markTasksDeliveredViaWait([{ taskId, status: 'completed' }]);

    expect(loop.hasPendingRequests()).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('suppresses only the notification whose status was reported via wait', async () => {
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('done\n'));
    await svc.wait(taskId, 1000);
    svc.markTasksDeliveredViaWait([{ taskId, status: 'failed' }]);
    const loop = stubLoop();
    await waitForCondition(() => loop.hasPendingRequests());

    expect(loop.hasPendingRequests()).toBe(true);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps the automatic notification of tasks that were not reported via wait', async () => {
    const svc = ix.get(IAgentTaskService);
    const taskA = svc.registerTask(outputtingTask('a\n'));
    const taskB = svc.registerTask(outputtingTask('b\n'));
    svc.markTasksDeliveredViaWait([{ taskId: taskA, status: 'completed' }]);

    await svc.wait(taskA, 1000);
    await svc.wait(taskB, 1000);
    const loop = stubLoop();
    await waitForCondition(() => loop.hasPendingRequests());

    const context = ix.get(IAgentContextMemoryService) as StubContextMemory;
    loop.drainNextBatch(context);

    const delivered = context.messages.filter((message) => message.origin?.kind === 'task');
    expect(delivered.map((message) => (message.origin as TaskOrigin).taskId)).toEqual([taskB]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('invalidates work after undo rebuilds delivered notification keys', async () => {
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('done\n'));
    await svc.wait(taskId, 1000);

    ix.get(IAgentStateService).set(taskNotificationDeliveryKey, [taskId]);
    const workStates: boolean[] = [];
    svc.onDidChangeWork?.(() => workStates.push(svc.hasUnfinishedWork()));
    expect(svc.hasUnfinishedWork()).toBe(true);

    await (svc as unknown as {
      reconcileNotificationDeliveryAfterUndo(): Promise<void>;
    }).reconcileNotificationDeliveryAfterUndo();

    expect(workStates.at(-1)).toBe(false);
    expect(svc.hasUnfinishedWork()).toBe(false);
  });

  function waitContext(toolCallId: string, args: TaskWaitInput) {
    return { turnId: 0, toolCallId, args, signal: new AbortController().signal };
  }

  function waitResultString(result: { readonly output: string | readonly unknown[] }): string {
    expect(typeof result.output).toBe('string');
    return result.output as string;
  }

  function pendingSubagentTask(agentId: string, description: string): {
    task: SubagentTask;
    settle: (value: { result: string }) => void;
  } {
    let settle!: (value: { result: string }) => void;
    const completion = new Promise<{ result: string }>((resolve) => {
      settle = resolve;
    });
    return {
      task: new SubagentTask(
        { agentId, profileName: 'coder', completion },
        description,
        new AbortController(),
      ),
      settle,
    };
  }

  it('unwinds a nested wait chain leaf-first without deadlocking', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const mainIx = buildAgentIx('main', docs, bytes);
    const childIx = buildAgentIx('child-1', docs, bytes);
    const mainSvc = mainIx.get(IAgentTaskService);
    const childSvc = childIx.get(IAgentTaskService);
    const mainTool = mainIx.get(ITaskWaitTool);
    const childTool = childIx.get(ITaskWaitTool);

    const leaf = pendingSubagentTask('agent-grandchild', 'leaf work');
    const taskC = childSvc.registerTask(leaf.task);
    await childSvc.suppressTerminalNotification(taskC);

    const childWait = executeTool(
      childTool,
      waitContext('wait_child', { timeout: 30, task_id: taskC }),
    );
    const order: string[] = [];
    void childWait.then(() => {
      order.push('childWait');
    });
    const completionM = childWait.then(() => {
      order.push('taskM');
      return { result: 'parent done after child' };
    });
    const taskM = mainSvc.registerTask(
      new SubagentTask(
        { agentId: 'agent-parent', profileName: 'coder', completion: completionM },
        'parent work',
        new AbortController(),
      ),
      { terminalNotificationSuppressed: true },
    );
    const mainWait = executeTool(
      mainTool,
      waitContext('wait_main', {
        timeout: 30, task_id: taskM,
      }),
    );
    void mainWait.then(() => {
      order.push('mainWait');
    });

    leaf.settle({ result: 'leaf findings' });

    const childResult = waitResultString(await childWait);
    const mainResult = waitResultString(await mainWait);
    expect(childResult).toContain('wait_status: completed');
    expect(childResult).toContain('leaf findings');
    expect(mainResult).toContain('wait_status: completed');
    expect(mainResult).toContain('parent done after child');
    expect(order).toEqual(['childWait', 'taskM', 'mainWait']);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('rejects waiting on a task owned by another agent, so a wait cycle cannot form', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const mainIx = buildAgentIx('main', docs, bytes);
    const childIx = buildAgentIx('child-1', docs, bytes);
    const mainSvc = mainIx.get(IAgentTaskService);
    const childSvc = childIx.get(IAgentTaskService);
    const mainTool = mainIx.get(ITaskWaitTool);
    const childTool = childIx.get(ITaskWaitTool);

    const parent = pendingSubagentTask('agent-parent', 'parent work');
    const taskM = mainSvc.registerTask(parent.task);
    const leaf = pendingSubagentTask('agent-grandchild', 'leaf work');
    const taskC = childSvc.registerTask(leaf.task);

    const childWaitingOnParent = await executeTool(
      childTool,
      waitContext('wait_cross_up', { timeout: 30, task_id: taskM }),
    );
    expect(childWaitingOnParent.isError).toBe(true);
    expect(waitResultString(childWaitingOnParent)).toContain(`Task not found: ${taskM}`);

    const parentWaitingOnChild = await executeTool(
      mainTool,
      waitContext('wait_cross_down', { timeout: 30, task_id: taskC }),
    );
    expect(parentWaitingOnChild.isError).toBe(true);
    expect(waitResultString(parentWaitingOnChild)).toContain(`Task not found: ${taskC}`);

    parent.settle({ result: 'parent done' });
    leaf.settle({ result: 'leaf done' });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  function stubTaskConfig(value: unknown): void {
    ix.stub(IConfigService, {
      get: ((domain: string) => (domain === 'task' ? value : undefined)) as IConfigService['get'],
    });
  }

  function stubTaskWrites(): AgentTaskInfo[] {
    const writes: AgentTaskInfo[] = [];
    ix.stub(IAtomicDocumentStore, {
      get: async () => undefined,
      set: async <T,>(_scope: string, _key: string, value: T) => {
        writes.push(value as AgentTaskInfo);
      },
      delete: async () => {},
      list: async () => [],
    });
    return writes;
  }

  function abortObservingTask(onAbort: (reason: unknown) => void): AgentTask {
    return {
      ...fakeProcessTask(),
      start: ({ signal }) => {
        if (signal.aborted) {
          onAbort(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => onAbort(signal.reason));
      },
    };
  }

  it('stopAllOnExit suppresses and persists terminal state for detached tasks', async () => {
    const writes = stubTaskWrites();
    const { records } = capturingWire();
    const svc = ix.get(IAgentTaskService);
    const first = svc.registerTask(fakeProcessTask());
    const second = svc.registerTask(fakeProcessTask());

    await svc.suppressAllTerminalNotifications();
    const third = svc.registerTask(fakeProcessTask());

    const stopped = await svc.stopAllOnExit('Session closed');

    expect(stopped.map((info) => info.taskId).toSorted()).toEqual(
      [first, second, third].toSorted(),
    );
    for (const taskId of [first, second, third]) {
      const info = svc.getTask(taskId);
      expect(info?.status).toBe('killed');
      expect(info?.stopReason).toBe('Session closed');
      expect(info?.terminalNotificationSuppressed).toBe(true);
      expect(writes.filter((write) => write.taskId === taskId).at(-1)).toMatchObject({
        status: 'killed',
        terminalNotificationSuppressed: true,
      });
    }
    expect(records.filter((record) => record['type'] === 'task.terminated')).toHaveLength(3);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('stopAllOnExit does not persist a foreground-only task', async () => {
    const writes = stubTaskWrites();
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(fakeProcessTask(), { detached: false });

    await svc.stopAllOnExit('Session closed');

    expect(writes).toEqual([]);
    expect(svc.getTask(taskId)).toMatchObject({
      status: 'killed',
      detached: false,
      terminalNotificationSuppressed: undefined,
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('stopAllOnExit leaves tasks running when keepAliveOnExit is set', async () => {
    stubTaskConfig({ keepAliveOnExit: true });
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(fakeProcessTask());

    const stopped = await svc.stopAllOnExit('Session closed');

    expect(stopped).toEqual([]);
    expect(svc.getTask(taskId)?.status).toBe('running');

    await svc.stop(taskId);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('silences a settlement that lands after suppression armed while still recording the terminal state', async () => {
    const { records } = capturingWire();
    const svc = ix.get(IAgentTaskService);
    const loop = stubLoop();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => {
        await gate;
        await sink.settle({ status: 'completed' });
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(svc.getTask(taskId)?.status).toBe('running');

    await svc.suppressAllTerminalNotifications();
    release();
    await vi.waitFor(() => {
      expect(svc.getTask(taskId)?.status).toBe('completed');
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(records.filter((record) => record['type'] === 'task.terminated')).toHaveLength(1);
    expect(loop.hasPendingRequests()).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('suppresses in-flight terminal notifications on exit even when tasks stay alive', async () => {
    stubTaskConfig({ keepAliveOnExit: true });
    const svc = ix.get(IAgentTaskService);
    const loop = stubLoop();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: async (sink) => {
        await gate;
        await sink.settle({ status: 'completed' });
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stopped = await svc.stopAllOnExit('Session closed');

    expect(stopped).toEqual([]);
    expect(svc.getTask(taskId)?.status).toBe('running');

    release();
    await vi.waitFor(() => {
      expect(svc.getTask(taskId)?.status).toBe('completed');
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(svc.getTask(taskId)?.terminalNotificationSuppressed).toBeUndefined();
    expect(loop.hasPendingRequests()).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('dispose aborts live tasks as a last resort', async () => {
    const svc = ix.get(IAgentTaskService);
    let abortReason: unknown;
    svc.registerTask(abortObservingTask((reason) => (abortReason = reason)), {
      timeoutMs: 60_000,
    });

    await disposables.dispose();
    await Promise.resolve();

    expect(abortReason).toBe('Session closed');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('scope disposal requests SIGKILL when a process ignores SIGTERM', async () => {
    const stdout = new Readable({ read() {} });
    const stderr = new Readable({ read() {} });
    let resolveWait!: (code: number) => void;
    const wait = new Promise<number>((resolve) => {
      resolveWait = resolve;
    });
    const kill = vi.fn(async (signal: NodeJS.Signals) => {
      if (signal !== 'SIGKILL') return;
      stdout.push(null);
      stderr.push(null);
      resolveWait(137);
    });
    const proc = {
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout,
      stderr,
      pid: 4244,
      exitCode: null,
      wait: () => wait,
      kill,
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as IHostProcess;
    const svc = ix.get(IAgentTaskService);
    svc.registerTask(new ProcessTask(proc, 'ignore-term', 'long-running process'));
    await Promise.resolve();

    await disposables.dispose();
    await Promise.resolve();

    expect(kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('dispose leaves tasks running when keepAliveOnExit is set', async () => {
    stubTaskConfig({ keepAliveOnExit: true });
    const svc = ix.get(IAgentTaskService);
    let aborted = false;
    const forceStop = vi.fn(async () => {});
    svc.registerTask({
      ...abortObservingTask(() => (aborted = true)),
      forceStop,
    });
    await Promise.resolve();

    await disposables.dispose();

    expect(aborted).toBe(false);
    expect(forceStop).not.toHaveBeenCalled();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('scope disposal leaves a process running when keepAliveOnExit is set', async () => {
    stubTaskConfig({ keepAliveOnExit: true });
    const stdout = new Readable({ read() {} });
    const stderr = new Readable({ read() {} });
    let resolveWait!: (code: number) => void;
    const wait = new Promise<number>((resolve) => {
      resolveWait = resolve;
    });
    const proc = {
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout,
      stderr,
      pid: 4245,
      exitCode: null,
      wait: () => wait,
      kill: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as IHostProcess;
    const svc = ix.get(IAgentTaskService);
    svc.registerTask(new ProcessTask(proc, 'keep-running', 'long-running process'));
    await Promise.resolve();

    await disposables.dispose();
    await Promise.resolve();

    expect(proc.kill).not.toHaveBeenCalled();
    expect(proc.dispose).not.toHaveBeenCalled();

    stdout.push(null);
    stderr.push(null);
    resolveWait(0);
    await Promise.resolve();
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('stop requests force-stop when killGracePeriodMs is zero', async () => {
    stubTaskConfig({ killGracePeriodMs: 0 });
    const svc = ix.get(IAgentTaskService);
    let forceStopped = false;
    const taskId = svc.registerTask({
      ...fakeProcessTask(),
      start: () => new Promise<void>(() => {}),
      forceStop: async () => {
        forceStopped = true;
      },
    });

    const info = await svc.stop(taskId);

    expect(forceStopped).toBe(true);
    expect(info?.status).toBe('killed');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('retains exit-code-zero process cleanup as unconfirmed until TaskStop confirms ownership cleanup', async () => {
    stubTaskConfig({ killGracePeriodMs: 0 });
    const error = new HostProcessError('os.process.kill_failed', 'helper control channel closed', {
      details: { cleanupComplete: false, phase: 'control', controlClosed: true, pid: 4245 },
    });
    const proc = {
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout: Readable.from([]), stderr: Readable.from([]), pid: 4245, exitCode: 0,
      wait: async () => 0,
      kill: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}).mockRejectedValueOnce(error),
    } as unknown as IHostProcess;
    const service = ix.get(IAgentTaskService);
    const workChanged = vi.fn();
    if (service.onDidChangeWork === undefined) throw new Error('Task work change event is unavailable');
    disposables.add(service.onDidChangeWork(workChanged));
    const taskId = service.registerTask(new ProcessTask(proc, 'fixture', 'completed root process'));
    await vi.waitFor(() => expect(service.getTask(taskId)?.cleanupPending).toBe(true));
    expect(service.getTask(taskId)).toMatchObject({ status: 'running', exitCode: 0, endedAt: null, cleanupPending: true, receipt: undefined });
    expect(service.hasUnfinishedWork()).toBe(true);
    expect(workChanged).toHaveBeenCalled();
    expect(await service.stop(taskId)).toMatchObject({ status: 'completed', exitCode: 0, cleanupPending: undefined });
    expect(proc.dispose).toHaveBeenCalledTimes(2);
  });

  it.each(['force', 'lifecycle', 'timeout'] as const)('retains typed %s cleanup failure and confirms cleanup on a later stop', async (path) => {
    stubTaskConfig({ killGracePeriodMs: 0 });
    const service = ix.get(IAgentTaskService);
    const error = new HostProcessError('os.process.kill_failed', 'owned tree still has processes', {
      details: { cleanupComplete: false, phase: 'verify', pid: 42, remainingProcessCount: 1, win32Error: 5 },
    });
    let rejectLifecycle!: (error: unknown) => void;
    const lifecycle = new Promise<void>((_resolve, reject) => { rejectLifecycle = reject; });
    const forceStop = vi.fn(async () => {});
    if (path !== 'lifecycle') forceStop.mockRejectedValueOnce(error);
    const taskId = service.registerTask({ ...fakeProcessTask(), start: () => lifecycle, forceStop }, { timeoutMs: path === 'timeout' ? 1 : undefined });
    await Promise.resolve();
    if (path === 'lifecycle') {
      rejectLifecycle(error);
      await vi.waitFor(() => expect(service.getTask(taskId)?.stopReason).toContain('os.process.kill_failed'));
    } else {
      if (path === 'force') await expect(service.stop(taskId)).rejects.toBe(error);
      else await vi.waitFor(() => expect(service.getTask(taskId)?.stopReason).toContain('os.process.kill_failed'));
      rejectLifecycle(error);
      await vi.waitFor(() => expect(service.getTask(taskId)?.stopReason).toContain('os.process.kill_failed'));
    }
    expect(service.getTask(taskId)).toMatchObject({ status: 'running', endedAt: null, receipt: undefined, cleanupPending: true });
    expect(service.getTask(taskId)?.stopReason).toContain('"cleanupComplete":false');
    expect(service.getTask(taskId)?.stopReason).toContain('"remainingProcessCount":1');
    expect(await service.stop(taskId)).toMatchObject({ status: 'killed', cleanupPending: undefined });
    expect(forceStop).toHaveBeenCalledTimes(path === 'lifecycle' ? 1 : 2);
  });

  it('reproduces the timed_out plus cleanupPending race during commitTerminal and publishes verified receipt and notification only once after retry', async () => {
    stubTaskConfig({ killGracePeriodMs: 0 });
    const docs = mapBackedDocs();
    let releaseReceiptWrite!: () => void;
    let blockNextReceiptWrite = false;
    const baseSet = docs.set.bind(docs);
    docs.set = async (scope, key, value) => {
      if (blockNextReceiptWrite && (value as { receipt?: unknown } | null)?.receipt !== undefined) {
        blockNextReceiptWrite = false;
        await new Promise<void>((resolve) => { releaseReceiptWrite = resolve; });
      }
      await baseSet(scope, key, value);
    };
    const bytes = new InMemoryStorageService();
    ix.stub(IAtomicDocumentStore, docs);
    ix.stub(IFileSystemStorageService, bytes);
    const service = ix.get(IAgentTaskService);
    const persistence = new AgentTaskPersistence(
      '/tmp/test-session',
      'sessions/test-ws/test-session/agents/main',
      docs,
      bytes,
    );
    const loop = ix.get(IAgentLoopService) as StubLoop;
    const error = new HostProcessError('os.process.kill_failed', 'Windows process helper did not confirm cleanup before its deadline.', {
      details: { cleanupComplete: false, phase: 'deadline', pid: 67460 },
    });
    let resolveWait!: (code: number) => void;
    const wait = new Promise<number>((resolve) => { resolveWait = resolve; });
    let rejectLifecycleDispose!: (reason: unknown) => void;
    const lifecycleDispose = new Promise<void>((_resolve, reject) => { rejectLifecycleDispose = reject; });
    const kill = vi.fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(undefined);
    const dispose = vi.fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(lifecycleDispose)
      .mockResolvedValue(undefined);
    const release = vi.fn();
    const proc = {
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout: Readable.from(['> tsc -p tsconfig.json --noEmit\n']),
      stderr: Readable.from([]),
      pid: 67460,
      exitCode: 1,
      wait: () => wait,
      kill,
      dispose,
    } as unknown as IHostProcess;

    blockNextReceiptWrite = true;
    const taskId = service.registerTask(new ProcessTask(proc, 'pnpm --filter @kiki/kap-server typecheck', 'typecheck', undefined, release), { timeoutMs: 1 });
    const waitPromise = service.wait(taskId, 5_000);
    await vi.waitFor(() => expect(releaseReceiptWrite).toBeTypeOf('function'));
    resolveWait(1);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(2));
    rejectLifecycleDispose(error);
    await vi.waitFor(() => expect(service.getTask(taskId)?.cleanupPending).toBe(true));

    releaseReceiptWrite();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(service.getTask(taskId)).toMatchObject({
      taskId,
      status: 'timed_out',
      endedAt: expect.any(Number),
      exitCode: 1,
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
      stopReason: expect.stringContaining('Windows process helper did not confirm cleanup before its deadline.'),
    });
    expect(await persistence.readTask(taskId)).toMatchObject({
      taskId,
      status: 'timed_out',
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
    });
    expect(loop.queue.hasPendingRequests()).toBe(false);
    expect(await service.wait(taskId, 0)).toMatchObject({
      taskId,
      status: 'timed_out',
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
    });
    let waitSettled = false;
    void waitPromise.then(() => { waitSettled = true; });
    await Promise.resolve();
    expect(waitSettled).toBe(false);
    expect(service.list(true).map((info) => info.taskId)).toContain(taskId);
    expect(service.hasUnfinishedWork()).toBe(true);

    await expect(service.stop(taskId, 'first retry')).rejects.toBe(error);
    expect(service.getTask(taskId)).toMatchObject({
      taskId,
      status: 'timed_out',
      endedAt: expect.any(Number),
      exitCode: 1,
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
    });
    expect(await persistence.readTask(taskId)).toMatchObject({
      taskId,
      status: 'timed_out',
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
    });
    expect(loop.queue.hasPendingRequests()).toBe(false);
    expect(waitSettled).toBe(false);

    const settled = await service.stop(taskId, 'second retry');
    expect(settled).toMatchObject({
      taskId,
      status: 'timed_out',
      exitCode: 1,
      cleanupPending: undefined,
      receiptVerification: 'verified',
      stopReason: 'second retry',
    });
    expect(await waitPromise).toMatchObject({
      taskId,
      status: 'timed_out',
      cleanupPending: undefined,
      receiptVerification: 'verified',
      stopReason: 'second retry',
    });
    expect(await service.getTaskSnapshot(taskId)).toMatchObject({
      taskId,
      status: 'timed_out',
      cleanupPending: undefined,
      receiptVerification: 'verified',
      stopReason: 'second retry',
    });
    expect(await persistence.readTask(taskId)).toMatchObject({
      taskId,
      status: 'timed_out',
      cleanupPending: undefined,
      receiptVerification: 'verified',
      stopReason: 'second retry',
    });
    await vi.waitFor(() => expect(loop.queue.hasPendingRequests()).toBe(true));
    loop.drainNextBatch(ix.get(IAgentContextMemoryService));
    await runWillBeginStepHooks(loop);
    await ix.get(IEventDispatcher).flush();
    const notifications = ix.get(IAgentContextMemoryService).get().filter((message) =>
      (message.origin as TaskOrigin | undefined)?.kind === 'task' &&
      (message.origin as TaskOrigin | undefined)?.taskId === taskId);
    expect(notifications).toHaveLength(1);
    expect(service.list(true).map((info) => info.taskId)).not.toContain(taskId);
    expect(release).toHaveBeenCalledTimes(1);

    const callsAfterSettle = kill.mock.calls.length;
    const idempotent = await service.stop(taskId, 'later stop');
    expect(idempotent).toMatchObject({
      taskId,
      status: 'timed_out',
      cleanupPending: undefined,
      receiptVerification: 'verified',
    });
    expect(kill).toHaveBeenCalledTimes(callsAfterSettle);
    expect(loop.queue.hasPendingRequests()).toBe(false);
  });

  it('prevents checkpointExecutionWait and restoreExecutionWait from certifying cleanupPending tasks and reuses confirmed forceStop when initial stopPromise rejects', async () => {
    stubTaskConfig({ killGracePeriodMs: 0 });
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    ix.stub(IAtomicDocumentStore, docs);
    ix.stub(IFileSystemStorageService, bytes);
    const service = ix.get(IAgentTaskService);
    const persistence = new AgentTaskPersistence(
      '/tmp/test-session',
      'sessions/test-ws/test-session/agents/main',
      docs,
      bytes,
    );
    const error = new HostProcessError('os.process.kill_failed', 'Windows process helper did not confirm cleanup before its deadline.', {
      details: { cleanupComplete: false, phase: 'deadline', pid: 67460 },
    });

    let resolveWait!: (code: number) => void;
    const wait = new Promise<number>((resolve) => { resolveWait = resolve; });
    let rejectInitialKill!: (reason: unknown) => void;
    const initialKill = new Promise<void>((_resolve, reject) => { rejectInitialKill = reject; });
    const kill = vi.fn<() => Promise<void>>()
      .mockReturnValueOnce(initialKill)
      .mockResolvedValueOnce(undefined);
    const dispose = vi.fn(async () => {});
    const proc = {
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout: Readable.from(['> tsc -p tsconfig.json --noEmit\n']),
      stderr: Readable.from([]),
      pid: 67460,
      exitCode: 1,
      wait: () => wait,
      kill,
      dispose,
    } as unknown as IHostProcess;

    const reusedTaskId = service.registerTask(new ProcessTask(proc, 'pnpm --filter @kiki/kap-server typecheck', 'reused stop confirmation'), { timeoutMs: 1 });
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    resolveWait(1);
    rejectInitialKill(error);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(2));
    expect(service.getTask(reusedTaskId)).toMatchObject({
      taskId: reusedTaskId,
      status: 'timed_out',
      cleanupPending: undefined,
      receiptVerification: 'verified',
    });

    let resolvePendingWait!: (code: number) => void;
    const pendingWait = new Promise<number>((resolve) => { resolvePendingWait = resolve; });
    let rejectPendingDispose!: (reason: unknown) => void;
    const pendingDispose = new Promise<void>((_resolve, reject) => { rejectPendingDispose = reject; });
    const pendingProc = {
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout: Readable.from(['partial output\n']),
      stderr: Readable.from([]),
      pid: 67460,
      exitCode: 1,
      wait: () => pendingWait,
      kill: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      dispose: vi.fn<() => Promise<void>>()
        .mockResolvedValueOnce(undefined)
        .mockReturnValueOnce(pendingDispose)
        .mockResolvedValue(undefined),
    } as unknown as IHostProcess;

    const livePendingId = service.registerTask(new ProcessTask(pendingProc, 'pnpm --filter @kiki/kap-server typecheck', 'live pending'), { timeoutMs: 1 });
    await vi.waitFor(() => expect(pendingProc.dispose).toHaveBeenCalledTimes(1));
    resolvePendingWait(1);
    await vi.waitFor(() => expect(pendingProc.dispose).toHaveBeenCalledTimes(2));
    rejectPendingDispose(error);
    await vi.waitFor(() => expect(service.getTask(livePendingId)?.cleanupPending).toBe(true));

    await service.checkpointExecutionWait!(livePendingId);
    expect(service.getTask(livePendingId)).toMatchObject({
      taskId: livePendingId,
      status: 'timed_out',
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
    });
    expect(await persistence.readTask(livePendingId)).toMatchObject({
      taskId: livePendingId,
      status: 'timed_out',
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
    });

    const ghostPendingId = 'agent-cd8my91y';
    await persistence.writeTask({
      taskId: ghostPendingId,
      description: 'ghost cleanup pending',
      status: 'timed_out',
      detached: true,
      startedAt: 1_794_163_427_162,
      endedAt: 1_794_163_612_175,
      stopReason: 'Task cleanup is unconfirmed',
      cleanupPending: true,
      receiptVerification: 'invalid',
      kind: 'agent',
      agentId: 'agent-child',
    });
    await (service as TaskServiceTestManager).loadFromDisk();
    await service.checkpointExecutionWait!(ghostPendingId);
    expect(service.getTask(ghostPendingId)).toMatchObject({
      taskId: ghostPendingId,
      status: 'timed_out',
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
    });
    expect(await persistence.readTask(ghostPendingId)).toMatchObject({
      taskId: ghostPendingId,
      status: 'timed_out',
      cleanupPending: true,
      receipt: undefined,
      receiptVerification: 'invalid',
    });

    const freshIx = buildAgentIx('main', docs, bytes);
    const freshService = freshIx.get(IAgentTaskService);
    await expect(freshService.restoreExecutionWait!(ghostPendingId)).rejects.toThrow(
      'The original execution wait result is unavailable',
    );
    await service.stop(livePendingId, 'confirm cleanup');
  });

  it('clears stale cleanupPending on cold restore without replaying commands or certifying unconfirmed exit outcomes', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const persistence = new AgentTaskPersistence(
      '/tmp/test-session',
      'sessions/test-ws/test-session/agents/main',
      docs,
      bytes,
    );
    const runningCleanupTaskId = 'bash-stale001';
    const timedOutCleanupTaskId = 'bash-stale002';
    const pausedAgentTaskId = 'agent-paused01';
    const committedAgentTaskId = 'agent-done0001';
    await persistence.writeTask({
      taskId: runningCleanupTaskId,
      description: 'Run go test',
      status: 'running',
      detached: true,
      startedAt: 1_794_250_000_000,
      endedAt: null,
      stopReason: 'Task cleanup is unconfirmed; retry TaskStop for the same task (bash-stale001) before replacing its work. os.process.kill_failed: Windows process helper did not confirm cleanup before its deadline.; details={"cleanupComplete":false,"phase":"deadline","pid":214628}',
      cleanupPending: true,
      kind: 'process',
      command: 'go test ./...',
      pid: 214628,
      exitCode: 0,
    });
    await persistence.writeTask({
      taskId: timedOutCleanupTaskId,
      description: 'Timed out typecheck with pending cleanup',
      status: 'timed_out',
      detached: true,
      startedAt: 1_794_250_000_000,
      endedAt: 1_794_250_010_000,
      stopReason: 'Task cleanup is unconfirmed; retry TaskStop for the same task (bash-stale002) before replacing its work. os.process.kill_failed: Windows process helper did not confirm cleanup before its deadline.; details={"cleanupComplete":false,"phase":"deadline","pid":67460}',
      cleanupPending: true,
      receiptVerification: 'invalid',
      kind: 'process',
      command: 'pnpm typecheck',
      pid: 67460,
      exitCode: 1,
    });
    await persistence.writeTask({
      taskId: pausedAgentTaskId,
      description: 'Paused subagent with unconfirmed descendant cleanup',
      status: 'running',
      detached: true,
      startedAt: 1_794_250_000_000,
      endedAt: null,
      stopReason: 'Task cleanup is unconfirmed; retry TaskStop for the same task (agent-paused01) before replacing its work. os.process.kill_failed: cleanup deadline',
      cleanupPending: true,
      kind: 'agent',
      agentId: 'agent-paused',
    });
    await persistence.writeTask({
      taskId: committedAgentTaskId,
      description: 'Subagent with durable completed outcome',
      status: 'running',
      detached: true,
      startedAt: 1_794_250_000_000,
      endedAt: null,
      stopReason: 'Task cleanup is unconfirmed; retry TaskStop for the same task (agent-done0001) before replacing its work. os.process.kill_failed: cleanup deadline',
      cleanupPending: true,
      kind: 'agent',
      agentId: 'agent-done',
    });

    const freshIx = buildAgentIx('main', docs, bytes);
    freshIx.stub(ISessionExecutionControl, {
      ...runningExecution,
      resumePoint: (id: string) => (id === 'agent-paused' ? ({ agentId: id } as never) : undefined),
    });
    freshIx.stub(ISessionMetadata, {
      onDidChangeMetadata: Event.None as ISessionMetadata['onDidChangeMetadata'],
      snapshot: () => ({ id: 'test-session', createdAt: 0, updatedAt: 0, archived: false }),
      read: async () => ({
        id: 'test-session',
        createdAt: 0,
        updatedAt: 0,
        archived: false,
        agents: {
          'agent-done': {
            parentAgentId: 'main',
            taskId: committedAgentTaskId,
            status: 'completed',
            resultSummary: 'subagent finished cleanly',
            completedAt: 1_794_250_020_000,
          },
        },
      }),
    });
    const freshService = freshIx.get(IAgentTaskService);
    await (freshService as TaskServiceTestManager).loadFromDisk();
    const reconciled = await (freshService as TaskServiceTestManager).reconcile();

    expect(reconciled.map((info) => info.taskId)).toEqual(
      expect.arrayContaining([runningCleanupTaskId, timedOutCleanupTaskId, committedAgentTaskId]),
    );
    expect(reconciled.map((info) => info.taskId)).not.toContain(pausedAgentTaskId);
    expect(freshService.getTask(runningCleanupTaskId)).toMatchObject({
      taskId: runningCleanupTaskId,
      status: 'lost',
      exitCode: 0,
      endedAt: expect.any(Number),
      cleanupPending: undefined,
      receipt: undefined,
      receiptVerification: 'invalid',
      stopReason: expect.stringContaining('Process cleanup was never confirmed before restart, and no ownership handle remains'),
    });
    expect(freshService.getTask(runningCleanupTaskId)?.stopReason).toContain(
      'Previous diagnostic: os.process.kill_failed: Windows process helper did not confirm cleanup before its deadline.; details={"cleanupComplete":false,"phase":"deadline","pid":214628}',
    );
    expect(freshService.getTask(runningCleanupTaskId)?.stopReason).not.toContain('retry TaskStop');
    expect(await persistence.readTask(runningCleanupTaskId)).toMatchObject({
      taskId: runningCleanupTaskId,
      status: 'lost',
      exitCode: 0,
      cleanupPending: undefined,
      receipt: undefined,
      receiptVerification: 'invalid',
    });

    expect(freshService.getTask(timedOutCleanupTaskId)).toMatchObject({
      taskId: timedOutCleanupTaskId,
      status: 'timed_out',
      exitCode: 1,
      endedAt: 1_794_250_010_000,
      cleanupPending: undefined,
      receipt: undefined,
      receiptVerification: 'invalid',
      stopReason: expect.stringContaining('Process cleanup was never confirmed before restart, and no ownership handle remains'),
    });
    expect(freshService.getTask(timedOutCleanupTaskId)?.stopReason).not.toContain('retry TaskStop');
    expect(freshService.getTask(pausedAgentTaskId)).toMatchObject({
      taskId: pausedAgentTaskId,
      status: 'running',
      agentId: 'agent-paused',
      cleanupPending: true,
    });
    expect(freshService.getTask(committedAgentTaskId)).toMatchObject({
      taskId: committedAgentTaskId,
      status: 'completed',
      agentId: 'agent-done',
      endedAt: 1_794_250_020_000,
      cleanupPending: undefined,
      receiptVerification: 'verified',
      stopReason: undefined,
    });
    expect(freshService.list(true)).toEqual([]);
  });

  it('does not publish a parent terminal when a descendant cleanup fails', async () => {
    stubTaskConfig({ killGracePeriodMs: 0 });
    const childIx = buildAgentIx('agent-child', mapBackedDocs(), new InMemoryStorageService());
    childIx.stub(IConfigService, { get: (() => ({ killGracePeriodMs: 0 })) as IConfigService['get'] });
    agentHandles.set('agent-child', { id: 'agent-child', accessor: childIx } as unknown as IAgentScopeHandle);
    const childTasks = childIx.get(IAgentTaskService);
    const error = new HostProcessError('os.process.kill_failed', 'cleanup deadline', {
      details: { cleanupComplete: false, phase: 'deadline', pid: 42 },
    });
    const forceStop = vi.fn(async () => {}).mockRejectedValueOnce(error);
    const descendantId = childTasks.registerTask({ ...fakeProcessTask(), start: () => new Promise<void>(() => {}), forceStop });
    const controller = new AbortController();
    const completion = new Promise<{ result: string }>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    const rootTasks = ix.get(IAgentTaskService);
    const taskId = rootTasks.registerTask(new SubagentTask({ agentId: 'agent-child', profileName: 'coder', completion }, 'child run', controller));
    await expect(rootTasks.stop(taskId)).rejects.toBe(error);
    expect(rootTasks.getTask(taskId)).toMatchObject({ status: 'running', endedAt: null });
    expect(childTasks.getTask(descendantId)?.status).toBe('running');
    expect(rootTasks.getTask(taskId)?.stopReason).toContain('os.process.kill_failed');
    expect((await rootTasks.stop(taskId))?.status).toBe('killed');
    expect(childTasks.getTask(descendantId)?.status).toBe('killed');
  });

  it('releases foreground Bash and AgentRun waits with a retryable cleanup error including task_id, then settles after TaskStop', async () => {
    stubTaskConfig({ killGracePeriodMs: 0, bashAutoBackgroundOnTimeout: false });
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    ix.stub(IAtomicDocumentStore, docs);
    ix.stub(IFileSystemStorageService, bytes);
    const service = ix.get(IAgentTaskService);
    const error = new HostProcessError('os.process.kill_failed', 'Windows process helper did not confirm cleanup before its deadline.', {
      details: { cleanupComplete: false, phase: 'deadline', pid: 67460 },
    });

    const proc = {
      _serviceBrand: undefined,
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout: Readable.from(['partial stdout\n']),
      stderr: Readable.from([]),
      pid: 67460,
      exitCode: 0,
      wait: async () => 0,
      kill: vi.fn(async () => {}),
      dispose: vi.fn<() => Promise<void>>()
        .mockRejectedValueOnce(error)
        .mockResolvedValue(undefined),
    } as unknown as IHostProcess;

    const env: IHostEnvironment = {
      _serviceBrand: undefined,
      osKind: 'Linux',
      osArch: 'x64',
      osVersion: 'test',
      shellPath: '/bin/bash',
      shellName: 'bash',
      pathClass: 'posix',
      homeDir: '/home/test',
      ready: Promise.resolve(),
    };
    const runner: IHostProcessService = {
      _serviceBrand: undefined,
      spawn: vi.fn(async () => proc),
    };
    const backend = disposables.add(new LocalRuntime('test-ws', env, undefined, runner, undefined, undefined));
    const runtime: IAgentRuntimeService = {
      _serviceBrand: undefined,
      onDidChange: () => ({ dispose: () => {} }),
      isAvailable: () => true,
      inspect: () => backend,
      prepareFor: async () => backend,
      acquire: () => ({ runtime: backend, track: (r) => r, dispose: () => {} }),
    };
    const toolPolicy: IAgentToolPolicyService = {
      _serviceBrand: undefined,
      isToolActive: () => true,
    } as unknown as IAgentToolPolicyService;
    const bash = new BashTool(
      runtime,
      ix.get(ISessionContext),
      stubWorkspaceContext('/tmp/test-session'),
      service,
      toolPolicy,
      ix.get(IConfigService),
      stubFlag(),
      stubPermissionModeService(() => 'manual'),
    );

    let bashTaskId!: string;
    const bashResult = await executeTool(bash, {
      turnId: 1,
      toolCallId: 'call_fg_bash',
      args: { command: 'echo ok' },
      signal: new AbortController().signal,
      onForegroundTaskStart: (id) => { bashTaskId = id; },
    });
    expect(bashResult.isError).toBe(true);
    const bashOutput = typeof bashResult.output === 'string' ? bashResult.output : JSON.stringify(bashResult.output);
    expect(bashOutput).toContain(bashTaskId);
    expect(bashOutput).toContain('Task cleanup is unconfirmed; retry TaskStop');
    expect(bashOutput).not.toContain('Command executed successfully');
    expect(service.getTask(bashTaskId)).toMatchObject({
      taskId: bashTaskId,
      cleanupPending: true,
    });

    const settledBash = await service.stop(bashTaskId, 'Confirm bash cleanup');
    expect(settledBash).toMatchObject({
      taskId: bashTaskId,
      status: 'completed',
      cleanupPending: undefined,
      stopReason: undefined,
    });

    const childIx = buildAgentIx('agent-fg-child', docs, bytes);
    childIx.stub(IConfigService, { get: (() => ({ killGracePeriodMs: 0 })) as IConfigService['get'] });
    agentHandles.set('agent-fg-child', { id: 'agent-fg-child', accessor: childIx } as unknown as IAgentScopeHandle);
    const childTasks = childIx.get(IAgentTaskService);
    const childForceStop = vi.fn(async () => {}).mockRejectedValueOnce(error);
    childTasks.registerTask({
      ...fakeProcessTask(),
      start: () => new Promise<void>(() => {}),
      forceStop: childForceStop,
    });

    const subagentController = new AbortController();
    const completion = new Promise<{ result: string }>((_resolve, reject) => {
      subagentController.signal.addEventListener('abort', () => reject(subagentController.signal.reason), { once: true });
    });
    const agentTaskId = service.registerTask(
      new SubagentTask({ agentId: 'agent-fg-child', profileName: 'worker', completion }, 'fg agent', subagentController),
      { detached: false, timeoutMs: 1 },
    );

    const subagentTool = Object.assign(Object.create(SubagentTool.prototype), {
      tasks: service,
      isMainCaller: false,
      withMainProfileNotice: (_handle: unknown, text: string) => text,
    }) as SubagentTool;

    const agentResult = await subagentTool.resumeExecutionWait(
      { prompt: 'work', description: 'fg agent' },
      {
        turnId: 1,
        toolCallId: 'call_fg_agent',
        signal: new AbortController().signal,
        executionWait: {
          kind: 'agent',
          taskId: agentTaskId,
          handle: { agentId: 'agent-fg-child', profileName: 'worker' },
          runLabel: 'fg agent',
          timeoutMs: 1,
        },
      },
    );
    expect(agentResult.isError).toBe(true);
    const agentOutput = typeof agentResult.output === 'string' ? agentResult.output : JSON.stringify(agentResult.output);
    expect(agentOutput).toContain(`task_id: ${agentTaskId}`);
    expect(agentOutput).toContain(agentTaskId);
    expect(agentOutput).toContain('Task cleanup is unconfirmed; retry TaskStop');
    expect(agentOutput).not.toContain('resume_hint:');
    expect(service.getTask(agentTaskId)).toMatchObject({
      taskId: agentTaskId,
      cleanupPending: true,
    });

    const settledAgent = await service.stop(agentTaskId, 'Confirm agent cleanup');
    expect(settledAgent).toMatchObject({
      taskId: agentTaskId,
      status: 'killed',
      cleanupPending: undefined,
      stopReason: 'Confirm agent cleanup',
    });
  });

  it('auto-backgrounds foreground Bash at 15s and detaches on steerSignal via real AgentTaskService while Stop still kills non-steered Bash', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      stubTaskConfig({ killGracePeriodMs: 0, bashAutoBackgroundOnTimeout: true, bashTaskTimeoutS: 300 });
      const docs = mapBackedDocs();
      const bytes = new InMemoryStorageService();
      ix.stub(IAtomicDocumentStore, docs);
      ix.stub(IFileSystemStorageService, bytes);
      const service = ix.get(IAgentTaskService);

      const makePendingProc = (pid: number) => {
        let resolveWait!: (code: number) => void;
        let exitCode: number | null = null;
        const waitPromise = new Promise<number>((resolve) => {
          resolveWait = (code) => {
            exitCode = code;
            resolve(code);
          };
        });
        const stdout = new Readable({ read() {} });
        const stderr = new Readable({ read() {} });
        const kill = vi.fn(async () => {
          stdout.push(null);
          stderr.push(null);
          resolveWait(143);
        });
        const proc = {
          _serviceBrand: undefined,
          stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
          stdout,
          stderr,
          pid,
          get exitCode() {
            return exitCode;
          },
          wait: () => waitPromise,
          kill,
          dispose: vi.fn(async () => {}),
        } as unknown as IHostProcess;
        const finish = (code = 0): void => {
          stdout.push(null);
          stderr.push(null);
          resolveWait(code);
        };
        return { proc, kill, finish };
      };

      const env: IHostEnvironment = {
        _serviceBrand: undefined,
        osKind: 'Linux',
        osArch: 'x64',
        osVersion: 'test',
        shellPath: '/bin/bash',
        shellName: 'bash',
        pathClass: 'posix',
        homeDir: '/home/test',
        ready: Promise.resolve(),
      };
      const queue = [makePendingProc(71001), makePendingProc(71002), makePendingProc(71003)];
      let spawnIndex = 0;
      const runner: IHostProcessService = {
        _serviceBrand: undefined,
        spawn: vi.fn(async () => queue[spawnIndex++]!.proc),
      };
      const backend = disposables.add(new LocalRuntime('test-ws', env, undefined, runner, undefined, undefined));
      const runtime: IAgentRuntimeService = {
        _serviceBrand: undefined,
        onDidChange: () => ({ dispose: () => {} }),
        isAvailable: () => true,
        inspect: () => backend,
        prepareFor: async () => backend,
        acquire: () => ({ runtime: backend, track: (r) => r, dispose: () => {} }),
      };
      const toolPolicy: IAgentToolPolicyService = {
        _serviceBrand: undefined,
        isToolActive: () => true,
      } as unknown as IAgentToolPolicyService;
      const mainScope = {
        current: ix.get(IAgentScopeContext),
        onDidChange: () => ({ dispose: () => {} }),
      };
      const bash = new BashTool(
        runtime,
        ix.get(ISessionContext),
        stubWorkspaceContext('/tmp/test-session'),
        service,
        toolPolicy,
        ix.get(IConfigService),
        stubFlag(),
        stubPermissionModeService(() => 'manual'),
        mainScope,
      );

      let resolveAutoStart!: (id: string) => void;
      const autoStarted = new Promise<string>((resolve) => { resolveAutoStart = resolve; });
      const autoRun = executeTool(bash, {
        turnId: 1,
        toolCallId: 'call_real_auto_bg',
        args: { command: 'sleep 60', timeout: 60 },
        signal: new AbortController().signal,
        onForegroundTaskStart: (id) => { resolveAutoStart(id); },
      });
      const autoTaskId = await autoStarted;
      await vi.advanceTimersByTimeAsync(14_900);
      expect(service.getTask(autoTaskId)).toMatchObject({ detached: false, status: 'running' });
      await vi.advanceTimersByTimeAsync(200);
      const autoResult = await autoRun;
      expect(autoResult.isError).toBe(false);
      const autoOutput = typeof autoResult.output === 'string' ? autoResult.output : JSON.stringify(autoResult.output);
      expect(autoOutput).toContain(autoTaskId);
      expect(queue[0]!.kill).not.toHaveBeenCalled();
      expect(service.getTask(autoTaskId)).toMatchObject({ detached: true, status: 'running', timeoutMs: 300_000 });
      vi.useRealTimers();
      queue[0]!.finish(0);
      expect((await service.wait(autoTaskId))?.status).toBe('completed');

      let resolveSteeredStart!: (id: string) => void;
      const steeredStarted = new Promise<string>((resolve) => { resolveSteeredStart = resolve; });
      const steerTurnSignal = new AbortController();
      const steerSignal = new AbortController();
      const steeredRun = executeTool(bash, {
        turnId: 2,
        toolCallId: 'call_real_steer_detach',
        args: { command: 'sleep 60', timeout: 60 },
        signal: steerTurnSignal.signal,
        steerSignal: steerSignal.signal,
        onForegroundTaskStart: (id) => { resolveSteeredStart(id); },
      });
      const steeredTaskId = await steeredStarted;
      steerSignal.abort(new Error('Send now'));
      const steeredResult = await steeredRun;
      expect(steeredResult.isError).toBe(false);
      expect(service.getTask(steeredTaskId)).toMatchObject({ detached: true, status: 'running' });
      steerTurnSignal.abort(new Error('Stop after detach'));
      expect(queue[1]!.kill).not.toHaveBeenCalled();
      queue[1]!.finish(0);
      expect((await service.wait(steeredTaskId))?.status).toBe('completed');

      let resolveStoppedStart!: (id: string) => void;
      const stoppedStarted = new Promise<string>((resolve) => { resolveStoppedStart = resolve; });
      const stopTurnSignal = new AbortController();
      const nonSteeredSignal = new AbortController();
      const stoppedRun = executeTool(bash, {
        turnId: 3,
        toolCallId: 'call_real_stop_kills',
        args: { command: 'sleep 60', timeout: 60 },
        signal: stopTurnSignal.signal,
        steerSignal: nonSteeredSignal.signal,
        onForegroundTaskStart: (id) => { resolveStoppedStart(id); },
      });
      const stoppedTaskId = await stoppedStarted;
      stopTurnSignal.abort(new Error('Stop while foreground'));
      await stoppedRun;
      expect(queue[2]!.kill).toHaveBeenCalled();
      expect((await service.wait(stoppedTaskId))?.status).toBe('killed');
    } finally {
      vi.useRealTimers();
    }
  });

  function mapBackedDocs(): IAtomicDocumentStore {
    const map = new Map<string, unknown>();
    return {
      _serviceBrand: undefined,
      get: async <T,>(scope: string, key: string): Promise<T | undefined> =>
        map.get(`${scope}/${key}`) as T | undefined,
      set: async <T,>(scope: string, key: string, value: T): Promise<void> => {
        map.set(`${scope}/${key}`, value);
      },
      delete: async (scope: string, key: string): Promise<void> => {
        map.delete(`${scope}/${key}`);
      },
      list: async (scope: string, prefix = ''): Promise<readonly string[]> =>
        [...map.keys()]
          .filter((key) => key.startsWith(`${scope}/${prefix}`))
          .map((key) => key.slice(scope.length + 1)),
    } as unknown as IAtomicDocumentStore;
  }

  function buildAgentIx(
    agentId: string,
    docs: IAtomicDocumentStore,
    bytes: IFileSystemStorageService,
  ): TestInstantiationService {
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(IAgentLifecycleService, { get: (id) => agentHandles.get(id), list: () => [] });
    ix.stub(ILogService, stubLog());
    ix.stub(IAgentConversationUndoParticipantRegistry, {
      register: () => toDisposable(() => {}),
      list: () => [],
    });
    ix.stub(IWireService, stubWireService());
    ix.stub(IEventBus, disposables.add(new EventBusService()));
    ix.stub(IAgentContextInjectorService, {
      register: () => toDisposable(() => {}),
    });
    ix.stub(ITaskService, {
      run: () => {
        throw new Error('ITaskService.run is not used by this test');
      },
      defer: () => {
        throw new Error('ITaskService.defer is not used by this test');
      },
    });
    ix.stub(IAgentContextMemoryService, stubContextMemory());
    ix.stub(ITelemetryService, { track: () => {}, track2: () => {} });
    const loop = stubLoopWithHooks();
    loop.hooks.onWillBeginStep.register('context-injector', async (_ctx, next) => next());
    ix.stub(IAgentLoopService, loop);
    ix.stub(IConfigService, {
      get: (() => undefined) as IConfigService['get'],
    });
    ix.stub(
      ISessionContext,
      makeSessionContext({
        sessionId: 'test-session',
        workspaceId: 'test-ws',
        sessionDir: '/tmp/test-session',
        sessionScope: 'sessions/test-ws/test-session',
        cwd: '/tmp/test-session',
      }),
    );
    ix.stub(
      IAgentScopeContext,
      makeAgentScopeContext({
        agentId,
        agentScope: `sessions/test-ws/test-session/agents/${agentId}`,
      }),
    );
    ix.stub(IAtomicDocumentStore, docs);
    ix.stub(IFileSystemStorageService, bytes);
    ix.stub(IAgentBlobService, noopBlob);
    ix.set(IAgentStateService, new AgentStateService());
    ix.stub(ISessionExecutionControl, runningExecution);
    ix.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    ix.set(IAgentTaskService, new SyncDescriptor(AgentTaskService));
    ix.stub(IFlagService, stubFlag(true));
    ix.stub(IAgentGoalService, { getGoal: () => ({ goal: null }) });
    ix.set(ITaskWaitTool, new SyncDescriptor(TaskWaitTool));
    return ix;
  }

  function buildWiredAgentIx(
    agentId: string,
    docs: IAtomicDocumentStore,
    bytes: IFileSystemStorageService,
    context: StubContextMemory,
  ): TestInstantiationService {
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(IAgentLifecycleService, { get: (id) => agentHandles.get(id), list: () => [] });
    ix.stub(ILogService, stubLog());
    ix.stub(IAgentConversationUndoParticipantRegistry, {
      register: () => toDisposable(() => {}),
      list: () => [],
    });
    ix.stub(IEventBus, disposables.add(new EventBusService()));
    ix.stub(IAgentContextInjectorService, {
      register: () => toDisposable(() => {}),
    });
    ix.stub(ITaskService, {
      run: () => {
        throw new Error('ITaskService.run is not used by this test');
      },
      defer: () => {
        throw new Error('ITaskService.defer is not used by this test');
      },
    });
    ix.stub(IAgentContextMemoryService, context);
    ix.stub(ITelemetryService, { track: () => {}, track2: () => {} });
    const loop = stubLoopWithHooks();
    loop.hooks.onWillBeginStep.register('context-injector', async (_ctx, next) => next());
    ix.stub(IAgentLoopService, loop);
    ix.stub(IConfigService, {
      get: (() => undefined) as IConfigService['get'],
    });
    ix.stub(
      ISessionContext,
      makeSessionContext({
        sessionId: 'test-session',
        workspaceId: 'test-ws',
        sessionDir: '/tmp/test-session',
        sessionScope: 'sessions/test-ws/test-session',
        cwd: '/tmp/test-session',
      }),
    );
    ix.stub(
      IAgentScopeContext,
      makeAgentScopeContext({
        agentId,
        agentScope: `sessions/test-ws/test-session/agents/${agentId}`,
      }),
    );
    ix.stub(IAtomicDocumentStore, docs);
    ix.stub(IFileSystemStorageService, bytes);
    ix.stub(IAgentBlobService, noopBlob);
    ix.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
    ix.set(IWireService, new SyncDescriptor(WireService));
    ix.set(IAgentStateService, new AgentStateService());
    ix.stub(ISessionExecutionControl, runningExecution);
    ix.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    ix.set(IAgentTaskService, new SyncDescriptor(AgentTaskService));
    return ix;
  }

  it('retains a replayed terminal result owner and parent for cold pause release and delivers the original result once', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const roster = vi.spyOn(docs, 'list');
    const session = makeSessionContext({
      sessionId: 'test-session', workspaceId: 'test-ws', sessionDir: '/tmp/test-session',
      sessionScope: 'sessions/test-ws/test-session', cwd: '/tmp/test-session',
    });
    let control!: ISessionExecutionControl;
    const registerOwner = (agentId: string) => {
      const agent = buildWiredAgentIx(agentId, docs, bytes, stubContextMemory());
      agent.stub(ISessionExecutionControl, control);
      agent.stub(IAgentPromptService, { hasQueuedWork: () => false });
      const tasks = agent.get(IAgentTaskService);
      agentHandles.set(agentId, { kind: 'agent', id: agentId, accessor: agent, dispose: () => agent.dispose() });
      const registration = control.register(agentId, { pause: async () => undefined, resume: async () => undefined });
      return { agent, tasks, registration };
    };
    const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
      if (agentId === undefined) throw new Error('The original owner identity is required');
      const owner = registerOwner(agentId);
      await owner.agent.get(IEventDispatcher).restore();
      return agentHandles.get(agentId)!;
    });
    const controlServices = () => createServices(disposables, { additionalServices: reg => {
      reg.definePartialInstance(IAtomicDocumentStore, docs);
      reg.definePartialInstance(ISessionContext, session);
      reg.definePartialInstance(ISessionMetadata, { onDidChangeMetadata: Event.None as ISessionMetadata['onDidChangeMetadata'], update: async () => {}, snapshot: () => ({ id: 'test-session', createdAt: 0, updatedAt: 0, archived: false, agents: { 'receipt-owner': { parentAgentId: 'main' }, main: { parentAgentId: null }, idle: { parentAgentId: null } } }) });
      reg.definePartialInstance(IAgentLifecycleService, { list: () => [...agentHandles.values()], get: id => agentHandles.get(id), create });
      reg.define(ISessionExecutionControl, SessionExecutionControl);
    } });
    control = controlServices().get(ISessionExecutionControl);
    await control.ready();
    const warm = registerOwner('receipt-owner');
    const idle = registerOwner('idle');
    const info = { taskId: 'task-12345678', kind: 'process', command: 'isolated fixture', pid: 1, exitCode: 0,
      description: 'original undelivered result', detached: true, status: 'completed', startedAt: 1, endedAt: 2 } as const;
    const persistence = new AgentTaskPersistence('/tmp/test-session/agents/receipt-owner', warm.agent.get(IAgentScopeContext).scope(), docs, bytes);
    const receipt = await persistence.commitTerminalTask(info, 'original finite result');
    warm.agent.get(IWireService).appendRecord(new TaskTerminated({ info: { ...info, receipt, receiptVerification: 'verified' } }).serialize());
    await warm.agent.get(IEventDispatcher).restore();
    expect(warm.tasks.list(false)).toEqual([expect.objectContaining({ taskId: info.taskId, receiptVerification: 'verified' })]);
    expect(warm.tasks.hasUnfinishedWork(false)).toBe(true);
    await control.pause({ operationId: 'pause-terminal-owner' });
    await vi.waitFor(async () => expect((await control.read()).phase).toBe('paused'));
    expect(await docs.get(session.scope(), 'execution-control.json')).toMatchObject({ requiredAgents: ['receipt-owner'], points: {} });
    expect(roster).not.toHaveBeenCalled();
    expect((warm.agent.get(IAgentLoopService) as StubLoop).launches).toEqual([]);
    await warm.registration.dispose();
    await idle.registration.dispose();
    await warm.agent.dispose();
    await idle.agent.dispose();
    agentHandles.clear();
    control = controlServices().get(ISessionExecutionControl);
    await control.ready();
    await expect(control.resume({ operationId: 'release-terminal-owner', pauseOperationId: 'pause-terminal-owner' })).resolves.toMatchObject({ phase: 'running' });
    expect(create.mock.calls.map(([input]) => input.agentId)).toEqual(['main', 'receipt-owner']);
    const cold = agentHandles.get('receipt-owner')!;
    const tasks = cold.accessor.get(IAgentTaskService);
    await tasks.resumeRestoration!();
    const loop = cold.accessor.get(IAgentLoopService) as StubLoop;
    const context = cold.accessor.get(IAgentContextMemoryService) as StubContextMemory;
    expect(loop.launches).toHaveLength(1);
    loop.drainNextBatch(context);
    await runWillBeginStepHooks(loop, true);
    expect(loop.drainNextBatch(context)).toBeUndefined();
    expect(loop.launches).toHaveLength(1);
    expect(context.messages).toEqual([expect.objectContaining({ origin: { kind: 'task', taskId: info.taskId, status: 'completed', notificationId: `task:${info.taskId}:completed` } })]);
    expect(JSON.stringify(context.messages)).toContain('original finite result');
    expect(tasks.hasUnfinishedWork(false)).toBe(false);
    await cold.accessor.get(IEventDispatcher).flush();
    await cold.dispose();
    const replay = buildWiredAgentIx('receipt-owner', docs, bytes, stubContextMemory());
    const replayedTasks = replay.get(IAgentTaskService);
    await replay.get(IEventDispatcher).restore();
    expect(replayedTasks.hasUnfinishedWork(false)).toBe(false);
    await replayedTasks.resumeRestoration!();
    expect((replay.get(IAgentLoopService) as StubLoop).launches).toEqual([]);
  });

  it.each(['delivered', 'suppressed', 'service', 'foreground', 'legacy', 'running'] as const)('does not retain replayed %s task history as a pending finite result owner', async mode => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const agent = buildWiredAgentIx('receipt-owner', docs, bytes, stubContextMemory());
    const tasks = agent.get(IAgentTaskService);
    const info: AgentTaskInfo = { taskId: 'task-12345678', kind: 'process', command: 'isolated fixture', pid: 1, exitCode: 0,
      description: 'replayed history', detached: mode !== 'foreground', status: mode === 'running' ? 'running' : 'completed',
      startedAt: 1, endedAt: mode === 'running' ? null : 2,
      lifetime: mode === 'service' ? 'service' : 'finite', terminalNotificationSuppressed: mode === 'suppressed' };
    const persistence = new AgentTaskPersistence('/tmp/test-session/agents/receipt-owner', agent.get(IAgentScopeContext).scope(), docs, bytes);
    const receipt = mode === 'legacy' || mode === 'running' ? undefined : await persistence.commitTerminalTask(info, 'original finite result');
    const event = mode === 'running' ? new TaskStarted({ info }) : new TaskTerminated({ info: { ...info, receipt } });
    agent.get(IWireService).appendRecord(event.serialize());
    if (mode === 'delivered') agent.get(IWireService).appendRecord(new TaskWaitDelivered({ keys: [info.taskId] }).serialize());
    await agent.get(IEventDispatcher).restore();
    expect(tasks.hasUnfinishedWork()).toBe(true);
    expect(tasks.hasUnfinishedWork(false)).toBe(false);
    expect((agent.get(IAgentLoopService) as StubLoop).launches).toEqual([]);
  });

  it('finishes replay before task inventory recovery and keeps recovery single-flight', async () => {
    const docs = mapBackedDocs();
    let release!: (keys: readonly string[]) => void;
    const gate = new Promise<readonly string[]>((resolve) => { release = resolve; });
    const list = vi.spyOn(docs, 'list').mockReturnValue(gate);
    const ix = buildWiredAgentIx('main', docs, new InMemoryStorageService(), stubContextMemory());
    const tasks = ix.get(IAgentTaskService);
    const workStates: boolean[] = [];
    tasks.onDidChangeWork?.(() => workStates.push(tasks.hasUnfinishedWork()));
    await ix.get(IEventDispatcher).restore();
    expect(list).not.toHaveBeenCalled();
    expect(tasks.hasUnfinishedWork()).toBe(true);
    const recovery = tasks.resumeRestoration!();
    expect(tasks.resumeRestoration!()).toBe(recovery);
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    await ix.get(IEventDispatcher).dispatch(new TaskWaitDelivered({ keys: ['fixture-admission'] }));
    await ix.get(IEventDispatcher).flush();
    const persisted = [];
    for await (const record of ix.get(IWireService).readJournal()) persisted.push(record);
    expect(persisted).toContainEqual(expect.objectContaining({ type: 'task.waitDelivered', keys: ['fixture-admission'] }));
    release([]);
    await recovery;
    expect(tasks.hasUnfinishedWork()).toBe(false);
    expect(workStates.at(-1)).toBe(false);
  });

  it('rebuilds wait-delivered keys on restore and wakes an idle main once for an undelivered completion', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();

    const one = buildWiredAgentIx('main', docs, bytes, stubContextMemory());
    const svc1 = one.get(IAgentTaskService);
    await one.get(IEventDispatcher).restore();

    const taskA = svc1.registerTask(outputtingTask('a\n'));
    const taskB = svc1.registerTask(outputtingTask('b\n'));
    svc1.markTasksDeliveredViaWait([{ taskId: taskA, status: 'completed' }]);
    await svc1.wait(taskA, 1000);
    await svc1.wait(taskB, 1000);
    await one.get(IEventDispatcher).flush();

    const context2 = stubContextMemory();
    const two = buildWiredAgentIx('main', docs, bytes, context2);
    const restoredTasks = two.get(IAgentTaskService);
    const workStates: boolean[] = [];
    restoredTasks.onDidChangeWork?.(() => workStates.push(restoredTasks.hasUnfinishedWork()));
    await two.get(IEventDispatcher).restore();
    await restoredTasks.resumeRestoration?.();
    const restoredLoop = two.get(IAgentLoopService) as StubLoop;
    expect(restoredLoop.launches).toHaveLength(1);
    restoredLoop.drainNextBatch(context2);
    await runWillBeginStepHooks(restoredLoop);
    await restoredTasks.resumeRestoration?.();
    expect(restoredLoop.drainNextBatch(context2)).toBeUndefined();
    expect(restoredLoop.launches).toHaveLength(1);

    const keyA = taskA;
    expect(two.get(IAgentStateService).get(taskNotificationDeliveryKey)).toContain(keyA);
    const redelivered = context2.messages.filter((message) => message.origin?.kind === 'task');
    expect(redelivered.map((message) => (message.origin as TaskOrigin).taskId)).toEqual([taskB]);
    expect(workStates.at(-1)).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('restore touches only the agent own task records', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const subScope = 'sessions/test-ws/test-session/agents/agent-1';
    await docs.set(`${subScope}/tasks`, 'bash-abcdef01.json', {
      taskId: 'bash-abcdef01',
      kind: 'process',
      command: 'sleep 60',
      description: 'sub task',
      pid: 4242,
      startedAt: 1,
      endedAt: null,
      exitCode: null,
      status: 'running',
      detached: true,
    });

    const main = buildAgentIx('main', docs, bytes).get(
      IAgentTaskService,
    ) as TaskServiceTestManager;
    await main.loadFromDisk();
    const lost = await main.reconcile();

    expect(lost).toEqual([]);
    expect(main.list(false)).toEqual([]);
    const untouched = await docs.get<{ status: string }>(
      `${subScope}/tasks`,
      'bash-abcdef01.json',
    );
    expect(untouched?.status).toBe('running');

    const sub = buildAgentIx('agent-1', docs, bytes).get(
      IAgentTaskService,
    ) as TaskServiceTestManager;
    await sub.loadFromDisk();
    const subLost = await sub.reconcile();
    expect(subLost.map((info) => info.taskId)).toEqual(['bash-abcdef01']);
    expect(subLost[0]?.status).toBe('lost');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('restores unconfirmed agent tracking with a diagnostic and never replays terminal execution', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const scope = 'sessions/test-ws/test-session/agents/main/tasks';
    const pending = {
      taskId: 'agent-pending1', kind: 'agent', agentId: 'agent-child', description: 'pending child',
      executorId: 'native', status: 'running', detached: true, startedAt: 1, endedAt: null,
      stopReason: 'runtime.timeout ownerPhase=claim_read',
    };
    const terminal = { ...pending, taskId: 'agent-done0001', status: 'completed', endedAt: 2, stopReason: undefined };
    await docs.set(scope, `${pending.taskId}.json`, pending);
    await docs.set(scope, `${terminal.taskId}.json`, terminal);
    const service = buildAgentIx('main', docs, bytes).get(IAgentTaskService) as TaskServiceTestManager;
    await service.loadFromDisk();
    const restored = await service.reconcile();
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ status: 'lost', receipt: { contentState: 'unavailable' } });
    expect(restored[0]?.stopReason).toContain('Interrupted when the host process restarted');
    expect(restored[0]?.stopReason).not.toContain('external execution outcome');
    expect(restored[0]?.stopReason).toContain('resume the same agent (agent-child)');
    expect(restored[0]?.stopReason).toContain(pending.stopReason);
    expect(service.getTask(terminal.taskId)?.status).toBe('completed');
    expect(await service.reconcile()).toEqual([]);
    expect((await docs.get<{ stopReason: string }>(scope, `${pending.taskId}.json`))?.stopReason).toBe(restored[0]?.stopReason);
  });

  it('main restore claims a previous v2 session task with its legacy output path', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const sessionScope = 'sessions/test-ws/test-session';
    const taskId = 'bash-legacy01';
    await docs.set(`${sessionScope}/tasks`, `${taskId}.json`, {
      taskId,
      kind: 'process',
      command: 'echo legacy',
      description: 'legacy task',
      pid: 4242,
      startedAt: 1,
      endedAt: 2,
      exitCode: 0,
      status: 'completed',
      detached: true,
    });
    await bytes.write(
      `${sessionScope}/tasks/${taskId}`,
      'output.log',
      new TextEncoder().encode('legacy output'),
    );
    let restoreHook!: RestoreHook;
    const mainIx = buildAgentIx('main', docs, bytes);
    const main = mainIx.get(IAgentTaskService);
    restoreHook = mainIx.get(IEventDispatcher).hooks.onDidRestore;

    await restoreHook.run({});
    await main.resumeRestoration?.();

    expect(main.list(false)).toEqual([
      expect.objectContaining({ taskId, description: 'legacy task', status: 'completed', receiptVerification: 'legacy_unverified' }),
    ]);
    expect(await main.getOutputSnapshot(taskId, 100)).toEqual({
      outputPath: undefined,
      outputSizeBytes: 13,
      previewBytes: 13,
      truncated: false,
      fullOutputAvailable: false,
      preview: 'legacy output',
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([false, true])('retains a complete large UTF-8 final receipt across archive and restore, detached=%s', async (detached) => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    ix.set(IAtomicDocumentStore, docs);
    ix.set(IFileSystemStorageService, bytes);
    const svc = ix.get(IAgentTaskService);
    const text = 'HEAD-MUST-SURVIVE\n' + '🙂'.repeat(512 * 1024) + '\nTAIL-MUST-SURVIVE';
    const task: AgentTask = {
      idPrefix: 'agent', kind: 'agent', description: 'large final result',
      start: async (sink) => {
        sink.setFinalOutput!(text);
        await sink.settle({ status: 'completed' });
      },
      toInfo: (base) => ({ ...base, kind: 'agent', agentId: 'child' }),
    };
    const taskId = svc.registerTask(task, { detached });
    await svc.wait(taskId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const snapshot = await svc.getOutputSnapshot(taskId, 32 * 1024);
    expect(snapshot).toMatchObject({
      truncated: true, fullOutputAvailable: true,
      outputSizeBytes: Buffer.byteLength(text, 'utf8'),
    });
    expect(snapshot.preview.endsWith('TAIL-MUST-SURVIVE')).toBe(true);
    expect(snapshot.preview).not.toContain('\uFFFD');
    expect(snapshot.previewBytes).toBeLessThanOrEqual(32 * 1024);
    expect(svc.getTask(taskId)).toMatchObject({ receiptVerification: 'verified', receipt: { contentState: 'final' } });
    expect(await svc.readOutput(taskId)).toBe(text);
    const restored = buildAgentIx('main', docs, bytes).get(IAgentTaskService) as TaskServiceTestManager;
    await restored.loadFromDisk();
    expect(await restored.readOutput(taskId)).toBe(text);
    let offset = 0;
    let paged = '';
    for (;;) {
      const page = await restored.getOutputPage(taskId, offset, 32 * 1024);
      expect(page).toBeDefined();
      paged += page!.text;
      offset = page!.nextOffset;
      if (!page!.hasMore) break;
    }
    expect(paged).toBe(text);
    expect(offset).toBe(Buffer.byteLength(text, 'utf8'));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1])('preserves final output at the foreground byte boundary %s', async (size) => {
    ix.set(IFileSystemStorageService, new InMemoryStorageService());
    const svc = ix.get(IAgentTaskService);
    const text = 'H' + 'x'.repeat(size - 2) + 'T';
    const taskId = svc.registerTask({
      idPrefix: 'agent', kind: 'agent', description: 'boundary result',
      start: async (sink) => { sink.setFinalOutput!(text); await sink.settle({ status: 'completed' }); },
      toInfo: (base) => ({ ...base, kind: 'agent' }),
    }, { detached: false });
    await svc.wait(taskId);
    expect(await svc.readOutput(taskId)).toBe(text);
    expect((await svc.getOutputSnapshot(taskId, 0)).fullOutputAvailable).toBe(size > 1024 * 1024);
  });

  it('keeps a buffered UTF-8 tail within the byte limit without splitting a character', async () => {
    ix.set(IFileSystemStorageService, new InMemoryStorageService());
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(outputtingTask('prefix🙂tail'), { detached: false });
    await svc.wait(taskId);
    expect(await svc.getOutputSnapshot(taskId, 5)).toMatchObject({
      preview: 'tail',
      previewBytes: 4,
      truncated: true,
      fullOutputAvailable: false,
    });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('subagent restore does not claim previous v2 session tasks', async () => {
    const docs = mapBackedDocs();
    const bytes = new InMemoryStorageService();
    const sessionScope = 'sessions/test-ws/test-session';
    const taskId = 'bash-legacy02';
    await docs.set(`${sessionScope}/tasks`, `${taskId}.json`, {
      taskId,
      kind: 'process',
      command: 'echo legacy',
      description: 'legacy task',
      pid: 4242,
      startedAt: 1,
      endedAt: 2,
      exitCode: 0,
      status: 'completed',
      detached: true,
    });
    let restoreHook!: RestoreHook;
    const subIx = buildAgentIx('agent-1', docs, bytes);
    const subagent = subIx.get(IAgentTaskService);
    restoreHook = subIx.get(IEventDispatcher).hooks.onDidRestore;

    await restoreHook.run({});

    expect(subagent.list(false)).toEqual([]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  function compactionSummary(text: string): ContextMessage {
    return {
      role: 'user',
      content: [{ type: 'text', text }],
      toolCalls: [],
      origin: { kind: 'compaction_summary' },
    };
  }

  function publishCompactionSplice(): void {
    const context = ix.get(IAgentContextMemoryService) as StubContextMemory;
    const summary = compactionSummary('Compacted summary.');
    (context.messages as ContextMessage[]).splice(0, context.messages.length, summary);
    eventBus.publish(new ContextSpliced({
      start: 0,
      deleteCount: 2,
      messages: [summary],
    }));
  }

  async function backgroundTaskReminder(
    options: {
      readonly context?: ContextInjectionContext;
      readonly deliver?: boolean;
    } = {},
  ): Promise<string | undefined> {
    const provider = injectionProviders.get('background_task_status');
    expect(provider).toBeDefined();
    const memory = ix.get(IAgentContextMemoryService) as StubContextMemory;
    const positions: number[] = [];
    for (let i = 0; i < memory.messages.length; i++) {
      const origin = memory.messages[i]?.origin;
      if (origin?.kind === 'injection' && origin.variant === 'background_task_status') {
        positions.push(i);
      }
    }
    const injectionContext: ContextInjectionContext = options.context ?? {
      injectedPositions: positions,
      lastInjectedAt: positions.at(-1) ?? null,
      isNewTurn: false,
    };
    const content = await provider!(injectionContext);
    const text = typeof content === 'string' ? content : undefined;
    if (text !== undefined && options.deliver !== false) {
      const msg: ContextMessage = {
        role: 'user',
        content: [{ type: 'text', text }],
        toolCalls: [],
        origin: { kind: 'injection', variant: 'background_task_status' },
      };
      const start = memory.messages.length;
      memory.append(msg);
      eventBus.publish(new ContextSpliced({ start, deleteCount: 0, messages: [msg] }));
    }
    return text;
  }

  it('injects active background task status when compaction dropped the original launch context', async () => {
    const svc = ix.get(IAgentTaskService);
    const taskId = svc.registerTask(fakeProcessTask());

    expect(await backgroundTaskReminder()).toBeUndefined();

    publishCompactionSplice();

    const reminder = await backgroundTaskReminder();
    expect(reminder).toContain('still running after compaction. Do not start duplicates.');
    expect(reminder).toContain('Completion arrives via automatic notification.');
    expect(reminder).toContain('active_background_tasks: 1');
    expect(reminder).toContain(taskId);
    expect(await backgroundTaskReminder()).toBeUndefined();

    await svc.stop(taskId);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('retries post-compaction background_task_status after a real append failure and settles only once visible', async () => {
    const localDisposables = new DisposableStore();
    try {
      const realIx = localDisposables.add(new TestInstantiationService());
      const bus = localDisposables.add(new EventBusService());
      const memory = stubContextMemory(bus);
      const loop = stubLoopWithHooks();
      realIx.stub(IAgentLifecycleService, { get: () => undefined, list: () => [] });
      realIx.stub(ILogService, stubLog());
      realIx.stub(IAgentConversationUndoParticipantRegistry, {
        register: () => toDisposable(() => {}),
        list: () => [],
      });
      realIx.stub(IWireService, stubWireService());
      realIx.stub(IEventBus, bus);
      realIx.stub(ITaskService, {
        run: () => { throw new Error('unused'); },
        defer: () => { throw new Error('unused'); },
      });
      realIx.stub(IAgentContextMemoryService, memory);
      realIx.stub(ITelemetryService, { track: () => {}, track2: () => {} });
      realIx.stub(IAgentToolRegistryService, {
        register: () => toDisposable(() => {}),
        prepare: async () => {},
      });
      realIx.stub(IAgentLoopService, loop);
      realIx.stub(IConfigRegistry, { registerSection: () => {} });
      realIx.stub(IConfigService, { get: (() => undefined) as IConfigService['get'] });
      realIx.stub(ISessionContext, makeSessionContext({
        sessionId: 'test-session',
        workspaceId: 'test-ws',
        sessionDir: '/tmp/test-session',
        sessionScope: 'sessions/test-ws/test-session',
        cwd: '/tmp/test-session',
      }));
      realIx.stub(IAgentScopeContext, makeAgentScopeContext({
        agentId: 'main',
        agentScope: 'sessions/test-ws/test-session/agents/main',
      }));
      realIx.stub(IAtomicDocumentStore, mapBackedDocs());
      realIx.stub(IFileSystemStorageService, new InMemoryStorageService());
      realIx.stub(IAgentBlobService, noopBlob);
      realIx.set(IAgentStateService, new AgentStateService());
      realIx.stub(ISessionExecutionControl, runningExecution);
      realIx.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
      realIx.set(IAgentSystemReminderService, new SyncDescriptor(AgentSystemReminderService));
      realIx.set(IAgentContextInjectorService, new SyncDescriptor(AgentContextInjectorService));
      realIx.set(IAgentTaskService, new SyncDescriptor(AgentTaskService));

      realIx.get(IAgentContextInjectorService);
      const svc = realIx.get(IAgentTaskService);
      const taskId = svc.registerTask(fakeProcessTask());

      const summary = compactionSummary('Compacted while task running.');
      (memory.messages as ContextMessage[]).splice(0, memory.messages.length, summary);
      bus.publish(new ContextSpliced({ start: 0, deleteCount: 3, messages: [summary] }));

      const appendSpy = vi.spyOn(memory, 'appendObservable').mockImplementationOnce(() => {
        throw new Error('simulated append failure');
      });
      await runWillBeginStepHooks(loop, false);
      appendSpy.mockRestore();
      expect(
        memory.messages.filter((m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status'),
      ).toHaveLength(0);

      await runWillBeginStepHooks(loop, false);
      const injected = memory.messages.filter(
        (m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status',
      );
      expect(injected).toHaveLength(1);
      expect(injected[0]?.content[0]).toEqual(expect.objectContaining({
        type: 'text',
        text: expect.stringContaining(taskId),
      }));

      await runWillBeginStepHooks(loop, false);
      expect(
        memory.messages.filter((m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status'),
      ).toHaveLength(1);

      await svc.stop(taskId);
    } finally {
      await localDisposables.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('recovers post-compaction background_task_status after restart for surviving tasks without mis-firing on reconciled ghosts or post-restore new tasks', async () => {
    const localDisposables = new DisposableStore();
    try {
      const makeRestoredEnv = async (
        docs: IAtomicDocumentStore,
        bytes: IFileSystemStorageService,
        initialMessages: readonly ContextMessage[],
        events: readonly (TaskStarted | ContextApplyCompaction | ContextAppendMessage)[],
      ) => {
        const subIx = localDisposables.add(new TestInstantiationService());
        const bus = localDisposables.add(new EventBusService());
        const memory = stubContextMemory(bus);
        if (initialMessages.length > 0) memory.append(...initialMessages);
        const loop = stubLoopWithHooks();
        subIx.stub(IAgentLifecycleService, { get: () => undefined, list: () => [] });
        subIx.stub(ILogService, stubLog());
        subIx.stub(IAgentConversationUndoParticipantRegistry, {
          register: () => toDisposable(() => {}),
          list: () => [],
        });
        subIx.stub(IWireService, stubWireService());
        subIx.stub(IEventBus, bus);
        subIx.stub(ITaskService, {
          run: () => { throw new Error('unused'); },
          defer: () => { throw new Error('unused'); },
        });
        subIx.stub(IAgentContextMemoryService, memory);
        subIx.stub(ITelemetryService, { track: () => {}, track2: () => {} });
        subIx.stub(IAgentToolRegistryService, {
          register: () => toDisposable(() => {}),
          prepare: async () => {},
        });
        subIx.stub(IAgentLoopService, loop);
        subIx.stub(IConfigRegistry, { registerSection: () => {} });
        subIx.stub(IConfigService, { get: (() => undefined) as IConfigService['get'] });
        subIx.stub(ISessionContext, makeSessionContext({
          sessionId: 'test-session',
          workspaceId: 'test-ws',
          sessionDir: '/tmp/test-session',
          sessionScope: 'sessions/test-ws/test-session',
          cwd: '/tmp/test-session',
        }));
        subIx.stub(IAgentScopeContext, makeAgentScopeContext({
          agentId: 'main',
          agentScope: 'sessions/test-ws/test-session/agents/main',
        }));
        subIx.stub(IAtomicDocumentStore, docs);
        subIx.stub(IFileSystemStorageService, bytes);
        subIx.stub(IAgentBlobService, noopBlob);
        const stateService = new AgentStateService();
        subIx.set(IAgentStateService, stateService);
        subIx.stub(ISessionExecutionControl, runningExecution);
        subIx.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
        subIx.set(IAgentSystemReminderService, new SyncDescriptor(AgentSystemReminderService));
        subIx.set(IAgentContextInjectorService, new SyncDescriptor(AgentContextInjectorService));
        subIx.set(IAgentTaskService, new SyncDescriptor(AgentTaskService));
        subIx.get(IAgentContextInjectorService);
        const taskSvc = subIx.get(IAgentTaskService);
        const dispatcher = subIx.get(IEventDispatcher);
        for (const event of events) {
          await dispatcher.dispatch(event);
        }
        return { taskSvc, dispatcher, memory, loop };
      };

      const mediaDocs = mapBackedDocs();
      const mediaBytes = new InMemoryStorageService();
      const mediaInfo: AgentTaskInfo = {
        taskId: 'media-rec00001',
        kind: 'media',
        description: 'pre-compaction media job',
        status: 'running',
        startedAt: 1,
        endedAt: null,
        detached: true,
        jobId: 'job-1',
      };
      const recoveredEnv = await makeRestoredEnv(
        mediaDocs,
        mediaBytes,
        [compactionSummary('Compacted while media job ran.')],
        [
          new TaskStarted({ info: mediaInfo }),
          new ContextApplyCompaction({ summary: 'Compacted while media job ran.', compactedCount: 1 }),
        ],
      );
      recoveredEnv.taskSvc.registerMediaRecovery!(async (info) => ({
        idPrefix: 'media',
        kind: 'media',
        description: info.description,
        start: () => {},
        toInfo: (base) => ({ ...base, kind: 'media', jobId: info.jobId }),
      }));
      await recoveredEnv.dispatcher.hooks.onDidRestore.run({});
      await runWillBeginStepHooks(recoveredEnv.loop, false);
      const mediaInjections = recoveredEnv.memory.messages.filter(
        (m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status',
      );
      expect(mediaInjections).toHaveLength(1);
      expect(mediaInjections[0]?.content[0]).toEqual(expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('media-rec00001'),
      }));
      await runWillBeginStepHooks(recoveredEnv.loop, false);
      expect(
        recoveredEnv.memory.messages.filter(
          (m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status',
        ),
      ).toHaveLength(1);
      await recoveredEnv.taskSvc.stop('media-rec00001');

      const mentionedEnv = await makeRestoredEnv(
        mapBackedDocs(),
        new InMemoryStorageService(),
        [
          compactionSummary('Compacted while media job ran.'),
          {
            role: 'user',
            content: [{ type: 'text', text: 'Can you check on media-rec00001?' }],
            toolCalls: [],
            origin: { kind: 'user' },
          },
        ],
        [
          new TaskStarted({ info: mediaInfo }),
          new ContextApplyCompaction({ summary: 'Compacted while media job ran.', compactedCount: 1 }),
        ],
      );
      mentionedEnv.taskSvc.registerMediaRecovery!(async (info) => ({
        idPrefix: 'media',
        kind: 'media',
        description: info.description,
        start: () => {},
        toInfo: (base) => ({ ...base, kind: 'media', jobId: info.jobId }),
      }));
      await mentionedEnv.dispatcher.hooks.onDidRestore.run({});
      await runWillBeginStepHooks(mentionedEnv.loop, false);
      const mentionedInjections = mentionedEnv.memory.messages.filter(
        (m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status',
      );
      expect(mentionedInjections).toHaveLength(1);
      expect(mentionedInjections[0]?.content[0]).toEqual(expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('media-rec00001'),
      }));
      await mentionedEnv.taskSvc.stop('media-rec00001');

      const postCompactionMedia: AgentTaskInfo = {
        taskId: 'media-post0002',
        kind: 'media',
        description: 'started after prior compaction',
        status: 'running',
        startedAt: 2,
        endedAt: null,
        detached: true,
        jobId: 'job-2',
      };
      const postCompactionEnv = await makeRestoredEnv(
        mapBackedDocs(),
        new InMemoryStorageService(),
        [compactionSummary('Old compaction from before task started.')],
        [
          new ContextApplyCompaction({ summary: 'Old compaction from before task started.', compactedCount: 1 }),
          new TaskStarted({ info: postCompactionMedia }),
        ],
      );
      postCompactionEnv.taskSvc.registerMediaRecovery!(async (info) => ({
        idPrefix: 'media',
        kind: 'media',
        description: info.description,
        start: () => {},
        toInfo: (base) => ({ ...base, kind: 'media', jobId: info.jobId }),
      }));
      await postCompactionEnv.dispatcher.hooks.onDidRestore.run({});
      await runWillBeginStepHooks(postCompactionEnv.loop, false);
      expect(
        postCompactionEnv.memory.messages.filter(
          (m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status',
        ),
      ).toHaveLength(0);
      await postCompactionEnv.taskSvc.stop('media-post0002');

      const ghostDocs = mapBackedDocs();
      const ghostBytes = new InMemoryStorageService();
      const deadProc: AgentTaskInfo = {
        taskId: 'proc-dead0001',
        kind: 'process',
        command: 'sleep 100',
        description: 'dead ghost process',
        pid: 9999,
        exitCode: null,
        status: 'running',
        startedAt: 1,
        endedAt: null,
        detached: true,
      };
      const ghostEnv = await makeRestoredEnv(
        ghostDocs,
        ghostBytes,
        [compactionSummary('Compacted before crash.')],
        [
          new TaskStarted({ info: deadProc }),
          new ContextApplyCompaction({ summary: 'Compacted before crash.', compactedCount: 1 }),
        ],
      );
      await ghostEnv.dispatcher.hooks.onDidRestore.run({});
      await runWillBeginStepHooks(ghostEnv.loop, false);
      expect(
        ghostEnv.memory.messages.filter(
          (m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status',
        ),
      ).toHaveLength(0);
      expect(ghostEnv.taskSvc.getTask('proc-dead0001')?.status).toBe('lost');
      expect(ghostEnv.loop.queue.hasPendingRequests()).toBe(true);

      const oldSummaryEnv = await makeRestoredEnv(
        mapBackedDocs(),
        new InMemoryStorageService(),
        [compactionSummary('Old compaction from yesterday.')],
        [new ContextApplyCompaction({ summary: 'Old compaction from yesterday.', compactedCount: 1 })],
      );
      await oldSummaryEnv.dispatcher.hooks.onDidRestore.run({});
      const todayTaskId = oldSummaryEnv.taskSvc.registerTask(fakeProcessTask());
      await runWillBeginStepHooks(oldSummaryEnv.loop, false);
      expect(
        oldSummaryEnv.memory.messages.filter(
          (m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status',
        ),
      ).toHaveLength(0);
      await oldSummaryEnv.taskSvc.stop(todayTaskId);

      const deliveredStatusMessage: ContextMessage = {
        role: 'user',
        content: [{ type: 'text', text: 'already delivered' }],
        toolCalls: [],
        origin: { kind: 'injection', variant: 'background_task_status' },
      };
      const alreadyDeliveredEnv = await makeRestoredEnv(
        mapBackedDocs(),
        new InMemoryStorageService(),
        [
          compactionSummary('Compacted while media job ran.'),
          deliveredStatusMessage,
        ],
        [
          new TaskStarted({ info: mediaInfo }),
          new ContextApplyCompaction({ summary: 'Compacted while media job ran.', compactedCount: 1 }),
          new ContextAppendMessage({ message: deliveredStatusMessage }),
        ],
      );
      alreadyDeliveredEnv.taskSvc.registerMediaRecovery!(async (info) => ({
        idPrefix: 'media',
        kind: 'media',
        description: info.description,
        start: () => {},
        toInfo: (base) => ({ ...base, kind: 'media', jobId: info.jobId }),
      }));
      await alreadyDeliveredEnv.dispatcher.hooks.onDidRestore.run({});
      await runWillBeginStepHooks(alreadyDeliveredEnv.loop, false);
      expect(
        alreadyDeliveredEnv.memory.messages.filter(
          (m) => m.origin?.kind === 'injection' && m.origin.variant === 'background_task_status',
        ),
      ).toHaveLength(1);
      await alreadyDeliveredEnv.taskSvc.stop('media-rec00001');
    } finally {
      await localDisposables.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not carry post-compaction task reminder eligibility forward when no task is active', async () => {
    const svc = ix.get(IAgentTaskService);
    publishCompactionSplice();

    expect(await backgroundTaskReminder()).toBeUndefined();

    const taskId = svc.registerTask(fakeProcessTask());
    expect(await backgroundTaskReminder()).toBeUndefined();

    await svc.stop(taskId);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  const MiB = 1024 * 1024;
  const LIMIT_BYTES = 16 * MiB;

  function streamingProcess(chunks: string[]): {
    proc: IHostProcess;
    kill: ReturnType<typeof vi.fn>;
  } {
    const stdout = Readable.from(chunks);
    const stderr = Readable.from([]);
    let resolveWait!: (code: number) => void;
    const waitP = new Promise<number>((resolve) => {
      resolveWait = resolve;
    });
    stdout.on('end', () => {
      resolveWait(0);
    });
    const kill = vi.fn(async (signal: string) => {
      stdout.destroy();
      resolveWait(signal === 'SIGKILL' ? 137 : 143);
    });
    const proc = {
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout,
      stderr,
      pid: 4242,
      exitCode: null,
      wait: () => waitP,
      kill,
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as IHostProcess;
    return { proc, kill };
  }

  function sigtermIgnoringProcess(chunks: string[]): {
    proc: IHostProcess;
    kill: ReturnType<typeof vi.fn>;
  } {
    const stdout = Readable.from(chunks);
    const stderr = Readable.from([]);
    let resolveWait!: (code: number) => void;
    const waitP = new Promise<number>((resolve) => {
      resolveWait = resolve;
    });
    stdout.on('end', () => {
      resolveWait(0);
    });
    const kill = vi.fn(async (signal: string) => {
      if (signal === 'SIGKILL') {
        stdout.destroy();
        resolveWait(137);
      }
    });
    const proc = {
      stdin: { write: vi.fn(), end: vi.fn() } as unknown as Writable,
      stdout,
      stderr,
      pid: 4243,
      exitCode: null,
      wait: () => waitP,
      kill,
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as IHostProcess;
    return { proc, kill };
  }

  function agentLikeTask(result: string, description: string): AgentTask {
    return {
      idPrefix: 'agent',
      kind: 'agent',
      description,
      start: async (sink) => {
        sink.appendOutput(result);
        await sink.settle({ status: 'completed' });
      },
      toInfo: (base) => ({ ...base, kind: 'agent' }),
    };
  }

  async function waitForTerminal(
    svc: IAgentTaskService,
    taskId: string,
    timeoutMs = 30_000,
  ): Promise<AgentTaskInfo | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const info = await svc.wait(taskId, 5);
      if (
        info?.status === 'completed' ||
        info?.status === 'failed' ||
        info?.status === 'timed_out' ||
        info?.status === 'killed' ||
        info?.status === 'lost'
      ) {
        return info;
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return svc.getTask(taskId);
  }

  function serviceWithAppendCounter(): {
    svc: IAgentTaskService;
    persistedChars: () => number;
  } {
    let persistedChars = 0;
    ix.stub(IFileSystemStorageService, {
      read: async () => undefined,
      readStream: async function* () {},
      write: async () => {},
      writeStream: async () => {},
      append: async (_scope: string, _key: string, chunk: Uint8Array) => {
        persistedChars += chunk.byteLength;
      },
      list: async () => [],
      delete: async () => {},
      flush: async () => {},
      close: async () => {},
    });
    return { svc: ix.get(IAgentTaskService), persistedChars: () => persistedChars };
  }

  it('terminates a foreground command that exceeds the output limit and stops forwarding', async () => {
    const svc = ix.get(IAgentTaskService);
    const chunks = Array.from({ length: 20 }, () => 'x'.repeat(MiB));
    const { proc, kill } = streamingProcess(chunks);

    let forwardedChars = 0;
    const onOutput = vi.fn((_kind: 'stdout' | 'stderr', text: string) => {
      forwardedChars += text.length;
    });

    const taskId = svc.registerTask(
      new ProcessTask(proc, 'b3sum --length 18446744073709551615', 'hash', onOutput),
      { detached: false, signal: new AbortController().signal, timeoutMs: 60_000 },
    );

    const info = await waitForTerminal(svc, taskId);

    expect(info?.status).toBe('killed');
    expect(info?.stopReason ?? '').toMatch(/output limit/i);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(forwardedChars).toBeLessThanOrEqual(LIMIT_BYTES);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('also terminates a detached (background) task for the same output', async () => {
    const svc = ix.get(IAgentTaskService);
    const chunks = Array.from({ length: 20 }, () => 'x'.repeat(MiB));
    const { proc, kill } = streamingProcess(chunks);

    const taskId = svc.registerTask(new ProcessTask(proc, 'producer', 'bg'), {
      detached: true,
      timeoutMs: 60_000,
    });

    const info = await waitForTerminal(svc, taskId);

    expect(info?.status).toBe('killed');
    expect(info?.stopReason ?? '').toMatch(/output limit/i);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('stops enqueuing output to disk once the foreground cap trips', async () => {
    const { svc, persistedChars } = serviceWithAppendCounter();

    const chunks = Array.from({ length: 20 }, () => 'x'.repeat(MiB));
    const { proc } = sigtermIgnoringProcess(chunks);

    const taskId = svc.registerTask(new ProcessTask(proc, 'runaway', 'hash', () => {}), {
      detached: false,
      signal: new AbortController().signal,
      timeoutMs: 60_000,
    });

    const info = await waitForTerminal(svc, taskId);

    expect(info?.status).toBe('killed');
    expect(persistedChars()).toBeLessThanOrEqual(17 * MiB);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('stops appending persisted output once the output limit trips for a detached process task', async () => {
    const { svc, persistedChars } = serviceWithAppendCounter();

    const chunks = Array.from({ length: 20 }, () => 'x'.repeat(MiB));
    const { proc } = sigtermIgnoringProcess(chunks);

    const taskId = svc.registerTask(new ProcessTask(proc, 'runaway', 'bg', () => {}), {
      detached: true,
      timeoutMs: 60_000,
    });

    const info = await waitForTerminal(svc, taskId);
    await svc.getOutputSnapshot(taskId, 1);

    expect(info?.status).toBe('killed');
    expect(persistedChars()).toBeLessThanOrEqual(17 * MiB);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not cap or drop a detached subagent result larger than the limit', async () => {
    const { svc, persistedChars } = serviceWithAppendCounter();

    const bigResult = 'y'.repeat(20 * MiB);
    const taskId = svc.registerTask(agentLikeTask(bigResult, 'big subagent result'), {
      detached: true,
      timeoutMs: 60_000,
    });

    const info = await waitForTerminal(svc, taskId);

    expect(info?.status).toBe('completed');
    expect(persistedChars()).toBeGreaterThanOrEqual(bigResult.length);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});

describe('Agent task notification XML', () => {
  it('renders task notifications with escaped attributes and generic children', () => {
    const text = renderNotificationXml({
      id: 'n_"1&2',
      category: 'task',
      type: 'task.done',
      source_kind: 'background_task',
      source_id: 'bg&1',
      title: 'Task finished',
      severity: 'info',
      body: 'The task completed.',
      children: [
        [
          '<output-file path="/tmp/logs/a&amp;b/output.log" bytes="1234">',
          'Read the output file to retrieve the result: /tmp/logs/a&amp;b/output.log',
          '</output-file>',
        ].join('\n'),
      ],
    });

    expect(text).toContain('id="n_&quot;1&amp;2"');
    expect(text).toContain('source_id="bg&amp;1"');
    expect(text).toContain('Title: Task finished');
    expect(text).toContain('Severity: info');
    expect(text).toContain('<output-file path="/tmp/logs/a&amp;b/output.log" bytes="1234">');
    expect(text).toContain(
      'Read the output file to retrieve the result: /tmp/logs/a&amp;b/output.log',
    );
    expect(text).not.toContain('<task-notification>');
    expect(text.trimEnd()).toMatch(/<\/notification>$/);
  });

  it('renders an agent_id attribute when the notification carries one', () => {
    const text = renderNotificationXml({
      id: 'n_lost1',
      category: 'task',
      type: 'task.lost',
      source_kind: 'background_task',
      source_id: 'agent-w7gq3wwj',
      agent_id: 'agent-0',
      title: 'Background agent lost',
      severity: 'warning',
      body: 'Background agent 1 lost.',
    });

    expect(text).toContain('source_id="agent-w7gq3wwj"');
    expect(text).toContain('agent_id="agent-0"');
  });

  it('omits the agent_id attribute when the notification does not carry one', () => {
    const text = renderNotificationXml({
      id: 'n_bash',
      category: 'task',
      type: 'task.completed',
      source_kind: 'background_task',
      source_id: 'bash-abcdef00',
      title: 'Background task completed',
      severity: 'info',
      body: 'echo done completed.',
    });

    expect(text).not.toContain('agent_id=');
  });

  it('ignores unrelated fields while applying attribute fallbacks', () => {
    const text = renderNotificationXml({
      id: '',
      source_kind: 'host',
      tail_output: 'should stay out of the XML',
    });

    expect(text).toContain('id="unknown"');
    expect(text).toContain('category="unknown"');
    expect(text).not.toContain('<task-notification>');
    expect(text).not.toContain('should stay out of the XML');
  });
});

describe('running subagent status', () => {
  it('counts live direct children and running task fallback, not idle, broken, closed, or grandchildren', async () => {
    const disposables = new DisposableStore();
    const child = (id: string, parentAgentId: string, state: 'running' | 'idle' | 'broken' | 'closed') => {
      const accessor = disposables.add(new TestInstantiationService());
      accessor.stub(IAgentScopeContext, makeAgentScopeContext({
        agentId: id, agentScope: `agents/${id}`, parentAgentId,
      }));
      accessor.stub(IAgentExecutionService, { status: () => ({ state }) });
      accessor.stub(IAgentLoopService, { status: () => ({ state: 'running', pendingTurnIds: [], hasPendingRequests: false,
        persistenceFailure: id === 'agent-saving' ? { executionOutcome: 'completed', message: 'saving failed' } : undefined }) });
      return { id, accessor } as unknown as IAgentScopeHandle;
    };
    const lifecycle = { list: () => [
      child('agent-live', 'main', 'running'),
      child('agent-idle', 'main', 'idle'),
      child('agent-broken', 'main', 'broken'),
      child('agent-closed', 'main', 'closed'),
      child('agent-saving', 'main', 'running'),
      child('agent-grandchild', 'agent-live', 'running'),
    ] };
    const tasks = { list: () => [
      {
        taskId: 'agent-task-idle', agentId: 'agent-idle', collaborationTaskName: 'named',
        kind: 'agent' as const, description: 'tracked', status: 'running' as const,
        startedAt: 1, endedAt: null,
      },
      {
        taskId: 'agent-task-broken', agentId: 'agent-broken',
        kind: 'agent' as const, description: 'broken', status: 'running' as const,
        startedAt: 1, endedAt: null,
      },
      {
        taskId: 'agent-task-closed', agentId: 'agent-closed',
        kind: 'agent' as const, description: 'closed', status: 'running' as const,
        startedAt: 1, endedAt: null,
      },
    ] };

    expect(runningSubagentStatus(tasks, lifecycle, 'main', undefined, 'en'))
      .toBe('1 subagent still running: agent-live');
    expect(runningSubagentStatus(tasks, lifecycle, 'main', 'agent-live', 'en'))
      .toBeUndefined();
    await disposables.dispose();
  });

  it('truncates long name lists in both English and Chinese', () => {
    const tasks = { list: () => Array.from({ length: 7 }, (_, index) => ({
      taskId: `agent-task-${index}`, agentId: `agent-${index}`,
      collaborationTaskName: `worker_${index + 1}`,
      kind: 'agent' as const, description: 'tracked', status: 'running' as const,
      startedAt: 1, endedAt: null,
    })) };
    const lifecycle = { list: () => [] };

    expect(runningSubagentStatus(tasks, lifecycle, 'main', undefined, 'en'))
      .toBe('7 subagents still running: worker_1, worker_2, worker_3, worker_4, worker_5, and 2 more');
    expect(runningSubagentStatus(tasks, lifecycle, 'main', undefined, 'zh'))
      .toBe('还有 7 个 subagent 正在运行：worker_1、worker_2、worker_3、worker_4、worker_5 等 2 个');
  });
});

it('restores the exact completed foreground wait before release without listing the cold task roster', async () => {
  const fx = createTestAgent(sessionService(ISessionExecutionControl, { ...stubExecutionControl(), isHeld: () => true }));
  const docs = fx.get(IAtomicDocumentStore);
  const record = { taskId: 'agent-checkpoint-00000001', kind: 'agent', agentId: 'completed-child', description: 'Original foreground work', detached: false, status: 'completed', startedAt: 1, endedAt: 2 } as const;
  const tasks = fx.get(IAgentTaskService);
  const originalList = docs.list.bind(docs);
  const list = vi.spyOn(docs, 'list').mockImplementation(async (scope, options) => {
    if (scope.endsWith('/tasks')) throw new Error('Cold task roster must not gate an exact execution wait');
    return originalList(scope, options);
  });
  try {
    await new AgentTaskPersistence(fx.get(ISessionContext).sessionDir, fx.get(IAgentScopeContext).scope(), docs, fx.get(IFileSystemStorageService)).commitTerminalTask(record, 'original foreground result');
    await fx.restore([createWireMetadataRecord()]);
    expect(tasks.getTask(record.taskId)).toBeUndefined();
    await tasks.restoreExecutionWait(record.taskId);
    expect(tasks.getTask(record.taskId)).toMatchObject({ ...record, receiptVerification: 'verified' });
    expect(await tasks.readOutput(record.taskId)).toBe('original foreground result');
    expect(list.mock.calls.filter(([scope]) => scope.endsWith('/tasks'))).toHaveLength(0);
    expect(fx.llmCalls).toHaveLength(0);
  } finally { list.mockRestore(); await fx.dispose(); }
});

describe('AgentTaskService restoration retry and paused agent settlement', () => {
  it('retains restorePending and retries resumeRestoration after loadFromDisk failure', async () => {
    const fx = createTestAgent(taskServices());
    const docs = fx.get(IAtomicDocumentStore);
    const fs = fx.get(IFileSystemStorageService);
    const session = fx.get(ISessionContext);
    const persistence = new AgentTaskPersistence(
      `${session.sessionDir}/agents/main`,
      fx.get(IAgentScopeContext).scope(),
      docs,
      fs,
    );
    await persistence.writeTask({
      kind: 'agent', taskId: 'agent-retry001', agentId: 'child-retry',
      description: 'interrupted work', executorId: 'native', executorProtocol: 'native',
      status: 'running', detached: true, ownerAgentId: 'main', startedAt: 1, endedAt: null,
    });
    const records = await fx.persistedWireRecords();
    await fx.dispose();
    const restored = createTestAgent(
      sessionService(IAtomicDocumentStore, docs),
      sessionService(IFileSystemStorageService, fs),
      taskServices(),
    );
    restored.mockNextResponse({ type: 'text', text: 'Acknowledged retry.' });
    const tasks = restored.get(IAgentTaskService) as TaskServiceTestManager;
    const settledEvents: unknown[] = [];
    const sub = restored.get(IEventBus).subscribe(TaskRestorationSettled, (event) => { settledEvents.push(event); });
    const originalList = docs.list.bind(docs);
    let failOnce = true;
    vi.spyOn(docs, 'list').mockImplementation(async (scope, opts) => {
      if (failOnce && scope.endsWith('/tasks')) {
        failOnce = false;
        throw new Error('transient task_load failure');
      }
      return originalList(scope, opts);
    });
    try {
      await expect(restored.restore(records)).rejects.toThrow('transient task_load failure');
      expect(tasks.hasUnfinishedWork()).toBe(true);
      expect(settledEvents).toHaveLength(0);
      await tasks.resumeRestoration!();
      expect(settledEvents).toHaveLength(1);
      expect(tasks.getTask('agent-retry001')?.status).toBe('lost');
      await vi.waitFor(() => expect(tasks.hasUnfinishedWork()).toBe(false));
    } finally {
      await sub.dispose();
      await restored.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('settlePausedAgentTask adopts a committed outcome or kills an unconfirmed task with diagnostic', async () => {
    const fx = createTestAgent(taskServices());
    const tasks = fx.get(IAgentTaskService) as TaskServiceTestManager;
    const docs = fx.get(IAtomicDocumentStore);
    const session = fx.get(ISessionContext);
    const persistence = new AgentTaskPersistence(
      `${session.sessionDir}/agents/main`,
      fx.get(IAgentScopeContext).scope(),
      docs,
      fx.get(IFileSystemStorageService),
    );
    await persistence.writeTask({
      kind: 'agent', taskId: 'agent-adopted1', agentId: 'child-adopted',
      description: 'committed before pause', executorId: 'native', executorProtocol: 'native',
      status: 'running', detached: true, ownerAgentId: 'main', startedAt: 1, endedAt: null,
      terminalNotificationSuppressed: true,
    });
    await persistence.writeTask({
      kind: 'agent', taskId: 'agent-unresume', agentId: 'child-unresumed',
      description: 'stopped before pause point', executorId: 'native', executorProtocol: 'native',
      status: 'running', detached: true, ownerAgentId: 'main', startedAt: 2, endedAt: null,
      terminalNotificationSuppressed: true,
    });
    await fx.get(ISessionMetadata).registerAgent('child-adopted', {
      type: 'sub', parentAgentId: 'main', status: 'completed',
      taskId: 'agent-adopted1', resultSummary: 'adopted summary', completedAt: 55,
    });
    try {
      await tasks.loadFromDisk();
      fx.mockNextResponse({ type: 'text', text: 'Notified parent.' });
      const adopted = await tasks.settlePausedAgentTask!('agent-adopted1', 'Execution ended before the pause point and was not resumed.');
      expect(adopted).toMatchObject({ status: 'completed', receiptVerification: 'verified', terminalNotificationSuppressed: undefined });
      expect(await tasks.readOutput('agent-adopted1')).toBe('adopted summary');
      const killed = await tasks.settlePausedAgentTask!('agent-unresume', 'Execution ended before the pause point and was not resumed.');
      expect(killed).toMatchObject({
        status: 'killed',
        receiptVerification: 'verified',
        terminalNotificationSuppressed: undefined,
        stopReason: 'Execution ended before the pause point and was not resumed.',
      });
    } finally {
      await fx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('stopAllOnExit preserves running agent tasks whose child is in paused requiredAgents', async () => {
    const changed = new Emitter<Parameters<Parameters<ISessionExecutionControl['onDidChange']>[0]>[0]>();
    const fx = createTestAgent(
      sessionService(ISessionExecutionControl, {
        ...stubExecutionControl(),
        onDidChange: changed.event,
        isHeld: () => true,
        resumePoint: () => undefined,
        isParked: () => false,
      }),
    );
    await fx.get(IAtomicDocumentStore).set(fx.get(ISessionContext).scope(), 'execution-control.json', { requiredAgents: ['child-paused'] });
    changed.fire({ phase: 'paused', agents: [] } as Parameters<Parameters<ISessionExecutionControl['onDidChange']>[0]>[0]);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const tasks = fx.get(IAgentTaskService) as TaskServiceTestManager;
    const completion = new Promise<{ result: string }>(() => {});
    const taskId = tasks.registerTask(new SubagentTask({
      agentId: 'child-paused', profileName: 'coder', completion,
    }, 'paused child without checkpoint', new AbortController()), { detached: true });
    try {
      await tasks.stopAllOnExit('exit');
      expect(tasks.getTask(taskId)?.status).toBe('running');
      expect(tasks.getTask(taskId)?.terminalNotificationSuppressed).toBeUndefined();
    } finally {
      changed.dispose();
      await fx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('stopAllOnExit still stops unparked running agent tasks while pausing even when requiredAgents is pre-snapshotted', async () => {
    const changed = new Emitter<Parameters<Parameters<ISessionExecutionControl['onDidChange']>[0]>[0]>();
    const fx = createTestAgent(
      sessionService(ISessionExecutionControl, {
        ...stubExecutionControl(),
        onDidChange: changed.event,
        isHeld: () => true,
        isPausing: () => true,
        resumePoint: () => undefined,
        isParked: () => false,
      }),
    );
    await fx.get(IAtomicDocumentStore).set(fx.get(ISessionContext).scope(), 'execution-control.json', { requiredAgents: ['child-pausing'] });
    changed.fire({ phase: 'pausing', agents: [] } as Parameters<Parameters<ISessionExecutionControl['onDidChange']>[0]>[0]);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const tasks = fx.get(IAgentTaskService) as TaskServiceTestManager;
    const completion = new Promise<{ result: string }>(() => {});
    const taskId = tasks.registerTask(new SubagentTask({
      agentId: 'child-pausing', profileName: 'coder', completion,
    }, 'mid-step child during pausing', new AbortController()), { detached: true });
    try {
      expect(tasks.hasWorkPreventingPausedExit?.()).toBe(true);
      await tasks.stopAllOnExit('Session closed');
      expect(tasks.getTask(taskId)?.status).toBe('killed');
      expect(tasks.getTask(taskId)?.stopReason).toBe('Session closed');
      expect(tasks.getTask(taskId)?.terminalNotificationSuppressed).toBe(true);
    } finally {
      changed.dispose();
      await fx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('self-heals resumeRestoration via backoff when no second caller retries and converges busy after permanent failure', async () => {
    const fx = createTestAgent(taskServices());
    const docs = fx.get(IAtomicDocumentStore);
    const fs = fx.get(IFileSystemStorageService);
    const session = fx.get(ISessionContext);
    const persistence = new AgentTaskPersistence(
      `${session.sessionDir}/agents/main`,
      fx.get(IAgentScopeContext).scope(),
      docs,
      fs,
    );
    await persistence.writeTask({
      kind: 'agent', taskId: 'agent-autoheal', agentId: 'child-autoheal',
      description: 'auto-healed interrupted work', executorId: 'native', executorProtocol: 'native',
      status: 'running', detached: true, ownerAgentId: 'main', startedAt: 1, endedAt: null,
    });
    const records = await fx.persistedWireRecords();
    await fx.dispose();

    const restored = createTestAgent(
      sessionService(IAtomicDocumentStore, docs),
      sessionService(IFileSystemStorageService, fs),
      taskServices(),
    );
    restored.mockNextResponse({ type: 'text', text: 'Auto-healed notification.' });
    const tasks = restored.get(IAgentTaskService) as TaskServiceTestManager;
    const settledEvents: unknown[] = [];
    const sub = restored.get(IEventBus).subscribe(TaskRestorationSettled, (event) => { settledEvents.push(event); });
    const originalList = docs.list.bind(docs);
    let failCount = 1;
    const listSpy = vi.spyOn(docs, 'list').mockImplementation(async (scope, opts) => {
      if (failCount > 0 && scope.endsWith('/tasks')) {
        failCount -= 1;
        throw new Error('transient unretried task_load failure');
      }
      return originalList(scope, opts);
    });
    try {
      await expect(restored.restore(records)).rejects.toThrow('transient unretried task_load failure');
      expect(tasks.hasUnfinishedWork()).toBe(true);
      await vi.waitFor(() => expect(settledEvents).toHaveLength(1), { timeout: 2_000 });
      expect(tasks.getTask('agent-autoheal')?.status).toBe('lost');
      await vi.waitFor(() => expect(tasks.hasUnfinishedWork()).toBe(false), { timeout: 2_000 });
    } finally {
      listSpy.mockRestore();
      await sub.dispose();
      await restored.dispose();
    }

    const exhausted = createTestAgent(
      sessionService(IAtomicDocumentStore, docs),
      sessionService(IFileSystemStorageService, fs),
      taskServices(),
    );
    const exhaustedTasks = exhausted.get(IAgentTaskService) as TaskServiceTestManager;
    const alwaysFail = vi.spyOn(docs, 'list').mockImplementation(async (scope, opts) => {
      if (scope.endsWith('/tasks')) throw new Error('permanent task_load failure');
      return originalList(scope, opts);
    });
    try {
      await expect(exhausted.restore(records)).rejects.toThrow('permanent task_load failure');
      expect(exhaustedTasks.hasUnfinishedWork()).toBe(true);
      await vi.waitFor(() => expect(exhaustedTasks.hasUnfinishedWork()).toBe(false), { timeout: 5_000 });
    } finally {
      alwaysFail.mockRestore();
      await exhausted.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('emits TaskTerminated exactly once per ghost across partial reconcile persistence failures', async () => {
    const fx = createTestAgent(taskServices());
    const docs = fx.get(IAtomicDocumentStore);
    const fs = fx.get(IFileSystemStorageService);
    const session = fx.get(ISessionContext);
    const persistence = new AgentTaskPersistence(
      `${session.sessionDir}/agents/main`,
      fx.get(IAgentScopeContext).scope(),
      docs,
      fs,
    );
    await persistence.writeTask({
      kind: 'agent', taskId: 'agent-partial1', agentId: 'child-p1',
      description: 'first ghost', executorId: 'native', executorProtocol: 'native',
      status: 'running', detached: true, ownerAgentId: 'main', startedAt: 1, endedAt: null,
    });
    await persistence.writeTask({
      kind: 'agent', taskId: 'agent-partial2', agentId: 'child-p2',
      description: 'second ghost', executorId: 'native', executorProtocol: 'native',
      status: 'running', detached: true, ownerAgentId: 'main', startedAt: 2, endedAt: null,
    });
    const records = await fx.persistedWireRecords();
    await fx.dispose();

    const restored = createTestAgent(
      sessionService(IAtomicDocumentStore, docs),
      sessionService(IFileSystemStorageService, fs),
      taskServices(),
    );
    restored.mockNextResponse({ type: 'text', text: 'Reconciled both ghosts.' });
    const terminatedIds: string[] = [];
    const sub = restored.get(IEventBus).subscribe(TaskTerminated, (event) => {
      terminatedIds.push(event.info.taskId);
    });
    const originalSet = docs.set.bind(docs);
    let failSecondCalls = 2;
    const setSpy = vi.spyOn(docs, 'set').mockImplementation(async (scope, key, value) => {
      if (failSecondCalls > 0 && key.includes('agent-partial2')) {
        failSecondCalls -= 1;
        throw new Error('transient write failure on second ghost');
      }
      return originalSet(scope, key, value);
    });
    try {
      await expect(restored.restore(records)).rejects.toThrow('transient write failure on second ghost');
      await vi.waitFor(() => {
        expect(terminatedIds).toEqual(['agent-partial1']);
      });
      await restored.get(IAgentTaskService).resumeRestoration!();
      await vi.waitFor(() => {
        expect(terminatedIds).toEqual(['agent-partial1', 'agent-partial2']);
      });
      expect(restored.get(IAgentTaskService).getTask('agent-partial1')?.status).toBe('lost');
      expect(restored.get(IAgentTaskService).getTask('agent-partial2')?.status).toBe('lost');
    } finally {
      setSpy.mockRestore();
      await sub.dispose();
      await restored.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('runningSubagentStatus excludes only the finished taskId and retains a continuation task on the same agentId', () => {
    const activeTasks: AgentTaskInfo[] = [
      {
        taskId: 'agent-finisht1',
        kind: 'agent',
        description: 'finished slice',
        status: 'running',
        startedAt: 1,
        endedAt: null,
        detached: true,
        agentId: 'child-reused',
        collaborationTaskName: 'reused_worker',
      },
      {
        taskId: 'agent-contint2',
        kind: 'agent',
        description: 'continuation slice',
        status: 'running',
        startedAt: 2,
        endedAt: null,
        detached: true,
        agentId: 'child-reused',
        collaborationTaskName: 'reused_worker',
      },
    ];
    const handle: IAgentScopeHandle = {
      kind: 'agent',
      id: 'child-reused',
      accessor: {
        get: (token) => {
          if (token === IAgentScopeContext) return { agentId: 'child-reused', parentAgentId: 'main' } as never;
          if (token === IAgentExecutionService) return { status: () => ({ state: 'running' }) } as never;
          if (token === IAgentLoopService) return { status: () => ({ persistenceFailure: undefined }) } as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    };
    expect(runningSubagentStatus(
      { list: () => activeTasks },
      { list: () => [handle] },
      'main',
      'child-reused',
      'en',
      'agent-finisht1',
    )).toBe('1 subagent still running: reused_worker');

    expect(runningSubagentStatus(
      { list: () => [activeTasks[0]!] },
      { list: () => [handle] },
      'main',
      'child-reused',
      'en',
      'agent-finisht1',
    )).toBeUndefined();
  });
});
