import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import { Event } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { IAgentBlobService } from '#/agent/blob/agentBlobService';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentConversationUndoParticipantRegistry } from '#/agent/contextMemory/conversationUndoParticipants';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { IAgentTaskService, type AgentTask } from '#/agent/task/task';
import { TaskSettlementReady } from '#/agent/task/taskOps';
import { AgentTaskService } from '#/agent/task/taskService';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IConfigRegistry, IConfigService } from '#/app/config/config';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import { ITaskService } from '#/app/task/task';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { EventDispatcherService } from '#/state/eventDispatcherService';
import { IWireService } from '#/wire/wire';
import { stubLog } from '../../_base/log/stubs';
import { stubContextMemory } from '../contextMemory/stubs';
import { stubLoopWithHooks } from '../loop/stubs';

function fakeProcessTask(): AgentTask {
  return {
    idPrefix: 'test',
    kind: 'process',
    description: 'fake process task',
    start: () => {},
    toInfo: (base) => ({ ...base, kind: 'process', command: 'echo', pid: 0, exitCode: null }),
  };
}

describe('AgentTaskService.hasTimingBlocker', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let eventBus: EventBusService;

  beforeEach(() => {
    disposables = new DisposableStore();
    ix = disposables.add(new TestInstantiationService());
    eventBus = disposables.add(new EventBusService());
    ix.stub(IAgentLifecycleService, { get: () => undefined, list: () => [] });
    ix.stub(ILogService, stubLog());
    ix.stub(IAgentConversationUndoParticipantRegistry, { register: () => toDisposable(() => {}), list: () => [] });
    ix.stub(IWireService, {
      _serviceBrand: undefined,
      seal: async () => {},
      appendRecord: () => {},
      readJournal: async function* () {},
      flush: async () => {},
    });
    ix.stub(IEventBus, eventBus);
    ix.stub(IAgentContextInjectorService, { register: () => toDisposable(() => {}) });
    ix.stub(ITaskService, {
      run: () => { throw new Error('unused'); },
      defer: () => { throw new Error('unused'); },
    });
    ix.stub(IAgentContextMemoryService, stubContextMemory());
    ix.stub(ITelemetryService, { track: () => {}, track2: () => {} });
    ix.stub(IAgentToolRegistryService, { register: () => toDisposable(() => {}) });
    const loop = stubLoopWithHooks();
    loop.hooks.onWillBeginStep.register('context-injector', async (_ctx, next) => next());
    ix.stub(IAgentLoopService, loop);
    ix.stub(IConfigRegistry, { registerSection: () => {} });
    ix.stub(IConfigService, { get: (() => undefined) as IConfigService['get'] });
    ix.stub(ISessionContext, makeSessionContext({
      sessionId: 'test-session',
      workspaceId: 'test-ws',
      sessionDir: '/tmp/test-session',
      sessionScope: 'sessions/test-ws/test-session',
      cwd: '/tmp/test-session',
    }));
    ix.stub(IAgentScopeContext, makeAgentScopeContext({
      agentId: 'main',
      agentScope: 'sessions/test-ws/test-session/agents/main',
    }));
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
    ix.stub(IAgentBlobService, {
      _serviceBrand: undefined,
      offloadParts: async (parts) => parts,
      loadParts: async (parts) => parts,
      isBlobRef: () => false,
    });
    ix.set(IAgentStateService, new AgentStateService());
    ix.stub(ISessionExecutionControl, {
      _serviceBrand: undefined,
      onDidChange: Event.None as ISessionExecutionControl['onDidChange'],
      ready: async () => {},
      isHeld: () => false,
      resumePoint: () => undefined,
      isParked: () => false,
    });
    ix.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    ix.set(IAgentTaskService, new SyncDescriptor(AgentTaskService));
  });

  afterEach(() => disposables.dispose());

  it('holds through terminal notification handoff until TaskSettlementReady and ignores resident services and questions', async () => {
    const svc = ix.get(IAgentTaskService);
    const wire = ix.get(IWireService);
    const releaseFlush = { resolve: () => {} };
    const flushStarted = new Promise<void>((resolve) => {
      let held = false;
      vi.spyOn(wire, 'flush').mockImplementation(async () => {
        if (!held) {
          held = true;
          resolve();
          await new Promise<void>((done) => { releaseFlush.resolve = done; });
        }
      });
    });

    const serviceId = svc.registerTask(fakeProcessTask(), { detached: true, lifetime: 'service' });
    const questionId = svc.registerTask({
      idPrefix: 'q',
      kind: 'question',
      description: 'ask user',
      start: () => {},
      toInfo: (base) => ({ ...base, kind: 'question', questionCount: 1 }),
    }, { detached: true });
    expect(svc.hasTimingBlocker?.('subagents_done')).toBe(false);
    expect(svc.hasTimingBlocker?.('tasks_done')).toBe(false);

    let settleMedia!: Parameters<AgentTask['start']>[0]['settle'];
    svc.registerTask({
      idPrefix: 'med',
      kind: 'media',
      description: 'render clip',
      start: ({ settle }) => { settleMedia = settle; },
      toInfo: (base) => ({ ...base, kind: 'media', lifetime: 'finite' }),
    }, { detached: true });
    expect(svc.hasTimingBlocker?.('subagents_done')).toBe(false);
    expect(svc.hasTimingBlocker?.('tasks_done')).toBe(true);

    let settleAgent!: Parameters<AgentTask['start']>[0]['settle'];
    svc.registerTask({
      idPrefix: 'ag',
      kind: 'agent',
      description: 'child worker',
      start: ({ settle }) => { settleAgent = settle; },
      toInfo: (base) => ({ ...base, kind: 'agent', agentId: 'child-timing' }),
    }, { detached: true });
    await Promise.resolve();
    expect(svc.hasTimingBlocker?.('subagents_done')).toBe(true);
    expect(svc.hasTimingBlocker?.('tasks_done')).toBe(true);

    let blockerAtSettlementReady: boolean | undefined;
    const settlementReady = new Promise<void>((resolve) => {
      eventBus.subscribe(TaskSettlementReady, (event) => {
        if (event.info.kind === 'agent') {
          blockerAtSettlementReady = svc.hasTimingBlocker?.('subagents_done');
          resolve();
        }
      });
    });

    const settleAgentDone = settleAgent({ status: 'completed', finalOutput: 'done' });
    await flushStarted;
    expect(svc.list(true).some((task) => task.kind === 'agent')).toBe(false);
    expect(svc.hasTimingBlocker?.('subagents_done')).toBe(true);
    expect(svc.hasTimingBlocker?.('tasks_done')).toBe(true);

    releaseFlush.resolve();
    await Promise.all([settleAgentDone, settlementReady]);
    expect(blockerAtSettlementReady).toBe(false);
    expect(svc.hasTimingBlocker?.('subagents_done')).toBe(false);
    expect(svc.hasTimingBlocker?.('tasks_done')).toBe(true);

    await settleMedia({ status: 'completed', finalOutput: 'rendered' });
    await vi.waitFor(() => expect(svc.hasTimingBlocker?.('tasks_done')).toBe(false));
    await svc.suppressTerminalNotification(serviceId);
    await svc.stop(serviceId);
    await svc.stop(questionId);
  });
});
