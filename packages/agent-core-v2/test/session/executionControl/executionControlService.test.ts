import { expect, it, vi } from 'vitest';
import { DisposableStore } from '#/_base/di/lifecycle';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { createServices } from '#/_base/di/test';
import { IAgentActivityView } from '#/agent/activityView/activityView';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService, type Turn, type TurnResult } from '#/agent/loop/loop';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentTaskService, type AgentTaskInfo } from '#/agent/task/task';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import type { SubagentTask } from '#/agent/tools/agent/subagent-task';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import {
  COLLABORATION_AGENT_TYPE_LABEL,
  COLLABORATION_LATEST_TASK_LABEL,
  COLLABORATION_TASK_NAME_LABEL,
} from '#/session/agentCollaboration/registry';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { SessionExecutionControl } from '#/session/executionControl/executionControlService';
import { HOT_SWITCH_CONTINUATION_PROMPT, resumeAgentTask } from '#/session/executionControl/resumeAgentTask';
import { SubagentCompleted } from '#/session/subagent/mirrorAgentRun';
import { ISessionSubagentService } from '#/session/subagent/subagent';
import { IEventDispatcher } from '#/state/eventDispatcher';

it.each(['resume', 'cancelPause', 'legacy'] as const)('cold %s preserves necessary owners and skips idle history when indexed', async mode => {
  const documents = new Map<string, unknown>();
  const agents = { owner: { parentAgentId: null }, queued: { parentAgentId: 'owner' }, finite: { parentAgentId: null }, late: { parentAgentId: null } };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
    if (agentId === undefined) throw new Error('Explicit identity required');
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined });
    return handles.get(agentId)!;
  });
  const prompt = (queued: boolean): IAgentPromptService => ({ hasQueuedWork: () => queued } as IAgentPromptService);
  for (const id of ['owner', 'queued', 'finite', 'late', ...Array.from({ length: 100 }, (_, index) => `idle-${index}`)]) {
    const service = prompt(id === 'queued');
    handles.set(id, { kind: 'agent', id, accessor: { get: token => {
      if (token === IAgentPromptService) return service as never;
      if (token === IAgentTaskService) return { hasUnfinishedWork: (restoring?: boolean) => restoring || id === 'finite' } as never;
      throw new Error('Only work ownership is inspected');
    } }, dispose: () => {} });
  }
  const services = () => createServices(disposables, { additionalServices: reg => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: id => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });
  try {
    control = services().get(ISessionExecutionControl);
    const registrations = [...handles.keys()].map(id => control.register(id, { pause: async () => undefined, resume: async () => undefined }));
    await control.pause({ operationId: 'pause-owners' });
    await vi.waitFor(async () => expect((await control.read()).phase).toBe('paused'));
    await control.retainAgent('late');
    expect(documents.get('execution-control.json')).toMatchObject({ requiredAgents: ['queued', 'finite', 'late'] });
    if (mode === 'legacy') {
      const document = documents.get('execution-control.json') as Record<string, unknown>;
      delete document['requiredAgents'];
    }
    for (const registration of registrations) await registration.dispose();
    handles.clear();
    control = services().get(ISessionExecutionControl);
    await control.ready();
    const action = mode === 'legacy' ? 'resume' : mode;
    await expect(control[action]({ operationId: 'release-owners', pauseOperationId: 'pause-owners' })).resolves.toMatchObject({ phase: 'running' });
    const owners = ['owner', 'queued', 'finite', 'late'];
    const expected = mode === 'legacy' ? [...owners, ...Array.from({ length: 100 }, (_, index) => `idle-${index}`)] : owners;
    expect(create.mock.calls.map(([input]) => input.agentId)).toEqual(expected);
    expect(create).toHaveBeenCalledTimes(mode === 'legacy' ? 104 : 4);
  } finally { await disposables.dispose(); }
});

it('cold resume retains child with running parent agent task and settles unresumed task on release', async () => {
  const documents = new Map<string, unknown>();
  const agents = { parent: { parentAgentId: null }, child: { parentAgentId: 'parent' } };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  const pausedTask: AgentTaskInfo = {
    taskId: 'agent-paused1', kind: 'agent', agentId: 'child',
    description: 'finishing child', executorId: 'native', executorProtocol: 'native',
    status: 'running', detached: true, startedAt: 1, endedAt: null,
  };
  const findPausedAgentTask = vi.fn(async (agentId: string) => (agentId === 'child' ? pausedTask : undefined));
  const settlePausedAgentTask = vi.fn(async () => ({ ...pausedTask, status: 'killed' as const, endedAt: 2 }));
  const registerHandle = (id: string, runningChildTask: boolean) => {
    const prompt = { hasQueuedWork: () => false } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: () => (id === 'parent' && runningChildTask ? [pausedTask] : []),
      findPausedAgentTask,
      settlePausedAgentTask,
    } as unknown as IAgentTaskService;
    const scope = { parentAgentId: id === 'child' ? 'parent' : undefined } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = { snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          throw new Error('Unexpected service lookup');
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
    if (agentId === undefined) throw new Error('Explicit identity required');
    registerHandle(agentId, false);
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    return handles.get(agentId)!;
  });
  const services = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });
  try {
    control = services().get(ISessionExecutionControl);
    registerHandle('parent', true);
    registerHandle('child', false);
    const parentReg = control.register('parent', { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    const childReg = control.register('child', { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    await control.pause({ operationId: 'pause-unresumed' });
    await vi.waitFor(async () => expect((await control.read()).phase).toBe('paused'));
    expect(documents.get('execution-control.json')).toMatchObject({ requiredAgents: ['child'] });
    await Promise.all([parentReg.dispose(), childReg.dispose()]);
    handles.clear();
    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(control.resume({ operationId: 'resume-unresumed', pauseOperationId: 'pause-unresumed' })).resolves.toMatchObject({ phase: 'running' });
    expect(findPausedAgentTask).toHaveBeenCalledWith('child', undefined);
    expect(settlePausedAgentTask).toHaveBeenCalledWith('agent-paused1', 'Execution ended before the pause point and was not resumed.');
  } finally {
    await disposables.dispose();
  }
});

it('resumeAgentTask wires TaskStop cancellation to turn.cancel and restores collaboration and parentSteering', async () => {
  let resolveDurable!: (result: TurnResult) => void;
  const durableResult = new Promise<TurnResult>((resolve) => { resolveDurable = resolve; });
  const turnController = new AbortController();
  const cancel = vi.fn((reason?: unknown) => {
    turnController.abort(reason);
    resolveDurable({ type: 'cancelled', reason: reason ?? new Error('stopped'), steps: 1 });
    return true;
  });
  const turn: Turn = {
    id: 3,
    state: 'running',
    signal: turnController.signal,
    ready: Promise.resolve(),
    result: durableResult,
    durableResult,
    cancel,
  };
  let registeredTask: SubagentTask | undefined;
  const registerTask = vi.fn((task: unknown) => {
    registeredTask = task as SubagentTask;
    return 'agent-resumed1';
  });
  const pausedInfo: AgentTaskInfo = {
    taskId: 'agent-resumed1',
    kind: 'agent',
    description: 'Resumed worker slice',
    status: 'running',
    startedAt: 100,
    endedAt: null,
    detached: true,
    agentId: 'child-1',
    profile: 'worker',
    collaborationTaskName: 'slice_owner',
    collaborationAgentType: 'worker',
    parentSteering: 'saved steering fallback',
  };
  const tasks: Partial<IAgentTaskService> = {
    findPausedAgentTask: vi.fn(async () => pausedInfo),
    registerTask: registerTask as IAgentTaskService['registerTask'],
  };
  let liveSteering: string | undefined = 'live parent steering';
  const handles = new Map<string, IAgentScopeHandle>();
  const lifecycle: Partial<IAgentLifecycleService> = {
    get: (id: string) => handles.get(id),
    list: () => [...handles.values()],
  };
  const metadata: Partial<ISessionMetadata> = {
    snapshot: () => ({
      id: 'fixture-session',
      createdAt: 0,
      updatedAt: 0,
      archived: false,
      agents: {
        'child-1': {
          parentAgentId: 'parent-1',
          labels: {
            [COLLABORATION_LATEST_TASK_LABEL]: 'agent-resumed1',
            [COLLABORATION_TASK_NAME_LABEL]: 'label_fallback',
            [COLLABORATION_AGENT_TYPE_LABEL]: 'worker',
          },
        },
      },
    }),
    updateAgent: vi.fn(async () => {}),
  };
  const parent: IAgentScopeHandle = {
    kind: 'agent',
    id: 'parent-1',
    accessor: {
      get: (token) => {
        if (token === IAgentTaskService) return tasks as never;
        if (token === IEventDispatcher) return { dispatch: vi.fn(async () => {}) } as never;
        if (token === ISessionSubagentService) return { notifyAgentTaskStopped: vi.fn() } as never;
        if (token === IAgentLifecycleService) return lifecycle as never;
        if (token === ISessionExecutionControl) return { isParked: () => false } as never;
        if (token === ISessionMetadata) return metadata as never;
        return undefined as never;
      },
    },
    dispose: () => {},
  };
  const child: IAgentScopeHandle = {
    kind: 'agent',
    id: 'child-1',
    accessor: {
      get: (token) => {
        if (token === IAgentScopeContext) return { agentId: 'child-1', parentAgentId: 'parent-1' } as never;
        if (token === IAgentLifecycleService) return lifecycle as never;
        if (token === ISessionMetadata) return metadata as never;
        if (token === IAgentProfileService) return { getParentSteering: () => liveSteering } as never;
        if (token === IAgentContextMemoryService) return { get: () => [] } as never;
        if (token === IAgentTokenCountingService) return undefined as never;
        if (token === IAgentActivityView) return undefined as never;
        return undefined as never;
      },
    },
    dispose: () => {},
  };
  handles.set('parent-1', parent);
  handles.set('child-1', child);

  await resumeAgentTask(child, turn);
  expect(registeredTask).toBeDefined();
  const baseInfo = {
    taskId: 'agent-resumed1',
    description: 'Resumed worker slice',
    status: 'running' as const,
    startedAt: 100,
    endedAt: null,
    detached: true,
  };
  expect(registeredTask!.collaborationTaskName).toBe('slice_owner');
  expect(registeredTask!.collaborationAgentType).toBe('worker');
  expect(registeredTask!.toInfo(baseInfo).parentSteering).toBe('live parent steering');

  liveSteering = 'updated parent steering';
  expect(registeredTask!.toInfo(baseInfo).parentSteering).toBe('updated parent steering');

  const sinkController = new AbortController();
  let settledStatus: string | undefined;
  const runPromise = registeredTask!.start({
    signal: sinkController.signal,
    appendOutput: () => {},
    setFinalOutput: () => {},
    settle: async (outcome) => {
      settledStatus = outcome.status;
      return true;
    },
  });
  sinkController.abort(new Error('TaskStop requested'));
  await runPromise;
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(settledStatus).toBe('killed');
});

it('cold cancelPause after interrupted pausing materializes settling participants even when requiredAgents is empty', async () => {
  const documents = new Map<string, unknown>();
  const agents = { parent: { parentAgentId: null }, child: { parentAgentId: 'parent' } };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  const neverSettle = new Promise<undefined>(() => {});
  const registerHandle = (id: string) => {
    const prompt = { hasQueuedWork: () => id === 'parent' } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: () => [],
      findPausedAgentTask: vi.fn(async () => undefined),
      settlePausedAgentTask: vi.fn(async () => undefined),
    } as unknown as IAgentTaskService;
    const scope = { parentAgentId: id === 'child' ? 'parent' : undefined } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = { snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          throw new Error('Unexpected service lookup');
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
    if (agentId === undefined) throw new Error('Explicit identity required');
    registerHandle(agentId);
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    return handles.get(agentId)!;
  });
  const services = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });
  try {
    control = services().get(ISessionExecutionControl);
    registerHandle('parent');
    registerHandle('child');
    const parentReg = control.register('parent', { pause: () => neverSettle, resume: async () => undefined });
    const childReg = control.register('child', { pause: () => neverSettle, resume: async () => undefined });
    await expect(control.pause({ operationId: 'hot-switch:interrupted' })).resolves.toMatchObject({ phase: 'pausing' });
    expect(documents.get('execution-control.json')).toMatchObject({
      checkpointComplete: false,
      requiredAgents: ['parent'],
      inFlightAgentTasks: [],
      state: { phase: 'pausing' },
    });

    await Promise.all([parentReg.dispose(), childReg.dispose()]);
    handles.clear();
    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(control.read()).resolves.toMatchObject({ phase: 'failed', pauseOperationId: 'hot-switch:interrupted' });

    await expect(
      control.cancelPause({ operationId: 'hot-switch:interrupted:cancelPause', pauseOperationId: 'hot-switch:interrupted' }),
    ).resolves.toMatchObject({ phase: 'running', agents: [] });
    expect(create.mock.calls.map(([input]) => input.agentId)).toEqual(['parent', 'child']);
  } finally {
    await disposables.dispose();
  }
});

it('interrupted pause snapshots inFlightAgentTasks, auto-resumes Session closed detached subagent on cold cancelPause, and wakes parent on completion', async () => {
  const documents = new Map<string, unknown>();
  const agents = {
    main: { parentAgentId: null },
    'child-midstep': { parentAgentId: 'main' },
  };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  const neverSettle = new Promise<undefined>(() => {});
  const dispatchedEvents: unknown[] = [];
  let runningTaskOnParent: AgentTaskInfo | undefined = {
    taskId: 'agent-midstep1',
    kind: 'agent',
    agentId: 'child-midstep',
    profile: 'researcher',
    model: 'axon-message/gemini-4-neon',
    thinkingEffort: 'xhigh',
    thinkingEffortExplicit: true,
    executorId: 'native',
    executorProtocol: 'native',
    description: 'mid-step research task',
    status: 'running',
    detached: true,
    startedAt: 1000,
    endedAt: null,
  };
  let storedTaskOnParent: AgentTaskInfo | undefined = runningTaskOnParent;
  const registeredTasks: Array<{ task: SubagentTask; options: Record<string, unknown> | undefined }> = [];
  let resolveResumedCompletion!: (value: { summary: string }) => void;
  const resumedCompletion = new Promise<{ summary: string }>((resolve) => {
    resolveResumedCompletion = resolve;
  });
  const executionRun = vi.fn(async () => ({
    agentId: 'child-midstep',
    turn: {
      id: 7,
      state: 'running' as const,
      signal: new AbortController().signal,
      ready: Promise.resolve(),
      result: new Promise<TurnResult>(() => {}),
      cancel: () => true,
    },
    completion: resumedCompletion,
  }));
  const registerHandle = (id: string, isColdRestore: boolean) => {
    const prompt = { hasQueuedWork: () => false } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: (activeOnly?: boolean) => {
        if (id !== 'main') return [];
        if (activeOnly !== false) return !isColdRestore && runningTaskOnParent !== undefined ? [runningTaskOnParent] : [];
        return storedTaskOnParent !== undefined ? [storedTaskOnParent] : [];
      },
      getTask: (taskId: string) => (id === 'main' && storedTaskOnParent?.taskId === taskId ? storedTaskOnParent : undefined),
      findPausedAgentTask: vi.fn(async () => undefined),
      settlePausedAgentTask: vi.fn(async () => undefined),
      registerTask: vi.fn((task: SubagentTask, options?: Record<string, unknown>) => {
        registeredTasks.push({ task, options });
        return 'agent-resumed9';
      }),
      recordCompletedTask: vi.fn(async () => {}),
    } as unknown as IAgentTaskService;
    const execution = {
      status: () => ({ state: 'idle' as const }),
      run: executionRun,
    } as unknown as IAgentExecutionService;
    const scope = { agentId: id, parentAgentId: id === 'child-midstep' ? 'main' : undefined } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = {
      snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }),
      updateAgent: vi.fn(async () => {}),
    } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentExecutionService) return execution as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          if (token === ISessionExecutionControl) return control as never;
          if (token === IEventDispatcher) return { dispatch: vi.fn(async (event: unknown) => { dispatchedEvents.push(event); }) } as never;
          if (token === ISessionSubagentService) return { notifyAgentTaskStopped: vi.fn() } as never;
          if (token === IAgentProfileService) return { getParentSteering: () => undefined } as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
    if (agentId === undefined) throw new Error('Explicit identity required');
    registerHandle(agentId, true);
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    return handles.get(agentId)!;
  });
  const services = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, {
      update: async () => {},
      updateAgent: vi.fn(async () => {}),
      snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }),
    });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    control = services().get(ISessionExecutionControl);
    registerHandle('main', false);
    registerHandle('child-midstep', false);
    const mainReg = control.register('main', { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    const childReg = control.register('child-midstep', { pause: () => neverSettle, resume: async () => undefined, turnId: () => 5 });

    await expect(control.pause({ operationId: 'hot-switch:midstep' })).resolves.toMatchObject({ phase: 'pausing' });
    expect(documents.get('execution-control.json')).toMatchObject({
      checkpointComplete: false,
      requiredAgents: ['child-midstep'],
      inFlightAgentTasks: [
        expect.objectContaining({
          parentAgentId: 'main',
          agentId: 'child-midstep',
          taskId: 'agent-midstep1',
          profile: 'researcher',
          description: 'mid-step research task',
        }),
      ],
    });

    storedTaskOnParent = {
      ...runningTaskOnParent,
      status: 'killed',
      stopReason: 'Session closed',
      stopSource: 'session_close',
      terminalNotificationSuppressed: true,
      endedAt: 2000,
    };
    runningTaskOnParent = undefined;

    await Promise.all([mainReg.dispose(), childReg.dispose()]);
    handles.clear();

    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(control.read()).resolves.toMatchObject({ phase: 'failed', pauseOperationId: 'hot-switch:midstep' });

    await expect(
      control.cancelPause({ operationId: 'hot-switch:midstep:cancelPause', pauseOperationId: 'hot-switch:midstep' }),
    ).resolves.toMatchObject({ phase: 'running', agents: [] });

    expect(create.mock.calls.map(([input]) => input.agentId)).toEqual(['main', 'child-midstep']);
    expect(executionRun).toHaveBeenCalledTimes(1);
    expect(executionRun).toHaveBeenCalledWith(
      {
        kind: 'prompt',
        prompt: HOT_SWITCH_CONTINUATION_PROMPT,
        promptId: 'hot-switch-resume:hot-switch:midstep:agent-midstep1',
      },
      expect.objectContaining({ parentReceiptManaged: true }),
    );
    expect(registeredTasks).toHaveLength(1);
    expect(registeredTasks[0]!.task.agentId).toBe('child-midstep');
    expect(registeredTasks[0]!.options).toMatchObject({ taskId: undefined, detached: true });

    let settledStatus: string | undefined;
    let finalOutput = '';
    const runPromise = registeredTasks[0]!.task.start({
      signal: new AbortController().signal,
      appendOutput: (chunk) => { finalOutput += chunk; },
      setFinalOutput: (text) => { finalOutput = text; },
      settle: async (outcome) => {
        settledStatus = outcome.status;
        return true;
      },
    });
    resolveResumedCompletion({ summary: 'Recovered final summary' });
    await runPromise;

    expect(settledStatus).toBe('completed');
    expect(finalOutput).toBe('Recovered final summary');
    expect(dispatchedEvents.some(event => event instanceof SubagentCompleted && event.resultSummary === 'Recovered final summary')).toBe(true);
  } finally {
    await disposables.dispose();
  }
});

it('cold cancelPause after interrupted pause does not revive user-cancelled or already-completed subagents', async () => {
  const documents = new Map<string, unknown>();
  const agents = {
    main: { parentAgentId: null },
    'child-user-stop': { parentAgentId: 'main' },
    'child-completed': { parentAgentId: 'main' },
  };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  const neverSettle = new Promise<undefined>(() => {});
  const initialTasks: AgentTaskInfo[] = [
    {
      taskId: 'agent-usercan1',
      kind: 'agent',
      agentId: 'child-user-stop',
      profile: 'worker',
      description: 'cancelled by user',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
    {
      taskId: 'agent-done1111',
      kind: 'agent',
      agentId: 'child-completed',
      profile: 'worker',
      description: 'already completed',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
  ];
  const storedByTaskId = new Map<string, AgentTaskInfo>(initialTasks.map(task => [task.taskId, task]));
  const executionRun = vi.fn(async () => {
    throw new Error('must not restart cancelled or completed children');
  });
  const registerTask = vi.fn(() => 'agent-unexpected1');
  const registerHandle = (id: string, isColdRestore: boolean) => {
    const prompt = { hasQueuedWork: () => false } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: () => (id === 'main' && !isColdRestore ? initialTasks : []),
      getTask: (taskId: string) => (id === 'main' ? storedByTaskId.get(taskId) : undefined),
      findPausedAgentTask: vi.fn(async () => undefined),
      settlePausedAgentTask: vi.fn(async () => undefined),
      registerTask,
      recordCompletedTask: vi.fn(async () => {}),
    } as unknown as IAgentTaskService;
    const execution = { status: () => ({ state: 'idle' as const }), run: executionRun } as unknown as IAgentExecutionService;
    const scope = { agentId: id, parentAgentId: id === 'main' ? undefined : 'main' } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = { snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentExecutionService) return execution as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          if (token === ISessionExecutionControl) return control as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
    if (agentId === undefined) throw new Error('Explicit identity required');
    registerHandle(agentId, true);
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    return handles.get(agentId)!;
  });
  const services = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    control = services().get(ISessionExecutionControl);
    registerHandle('main', false);
    registerHandle('child-user-stop', false);
    registerHandle('child-completed', false);
    const regs = ['main', 'child-user-stop', 'child-completed'].map(id =>
      control.register(id, { pause: () => neverSettle, resume: async () => undefined }),
    );
    await control.pause({ operationId: 'hot-switch:skip-terminal' });

    storedByTaskId.set('agent-usercan1', {
      ...initialTasks[0]!,
      status: 'killed',
      stopReason: 'Cancelled by user',
      endedAt: 200,
    });
    storedByTaskId.set('agent-done1111', {
      ...initialTasks[1]!,
      status: 'completed',
      endedAt: 210,
    });

    for (const r of regs) await r.dispose();
    handles.clear();

    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(
      control.cancelPause({ operationId: 'hot-switch:skip-terminal:cancelPause', pauseOperationId: 'hot-switch:skip-terminal' }),
    ).resolves.toMatchObject({ phase: 'running' });

    expect(executionRun).not.toHaveBeenCalled();
    expect(registerTask).not.toHaveBeenCalled();
  } finally {
    await disposables.dispose();
  }
});

it('cold cancelPause notifies parent when auto-resuming an interrupted subagent fails while still resuming healthy siblings', async () => {
  const documents = new Map<string, unknown>();
  const agents = {
    main: { parentAgentId: null },
    'child-broken': { parentAgentId: 'main' },
    'child-corrupt': { parentAgentId: 'main' },
    'child-healthy': { parentAgentId: 'main' },
  };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  const neverSettle = new Promise<undefined>(() => {});
  const initialTasks: AgentTaskInfo[] = [
    {
      taskId: 'agent-broken11',
      kind: 'agent',
      agentId: 'child-broken',
      profile: 'worker',
      description: 'broken restart task',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
    {
      taskId: 'agent-corrupt1',
      kind: 'agent',
      agentId: 'child-corrupt',
      profile: 'worker',
      description: 'corrupt restore task',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
    {
      taskId: 'agent-healthy1',
      kind: 'agent',
      agentId: 'child-healthy',
      profile: 'worker',
      description: 'healthy sibling task',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
  ];
  const storedByTaskId = new Map<string, AgentTaskInfo>(initialTasks.map(task => [task.taskId, task]));
  const recordCompletedTask = vi.fn(async () => {});
  const registerTask = vi.fn(() => 'agent-healthy2');
  const healthyRun = vi.fn(async () => ({
    agentId: 'child-healthy',
    turn: {
      id: 9,
      state: 'running' as const,
      signal: new AbortController().signal,
      ready: Promise.resolve(),
      result: new Promise<TurnResult>(() => {}),
      cancel: () => true,
    },
    completion: new Promise<{ summary: string }>(() => {}),
  }));
  const brokenRun = vi.fn(async () => {
    throw new Error('Provider quota exhausted');
  });
  const registerHandle = (id: string, isColdRestore: boolean) => {
    const prompt = { hasQueuedWork: () => false } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: () => (id === 'main' && !isColdRestore ? initialTasks : []),
      getTask: (taskId: string) => (id === 'main' ? storedByTaskId.get(taskId) : undefined),
      findPausedAgentTask: vi.fn(async () => undefined),
      settlePausedAgentTask: vi.fn(async () => undefined),
      registerTask,
      recordCompletedTask,
    } as unknown as IAgentTaskService;
    const execution = {
      status: () => ({ state: 'idle' as const }),
      run: id === 'child-broken' ? brokenRun : healthyRun,
    } as unknown as IAgentExecutionService;
    const scope = { agentId: id, parentAgentId: id === 'main' ? undefined : 'main' } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = {
      snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }),
      updateAgent: vi.fn(async () => {}),
    } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentExecutionService) return execution as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          if (token === ISessionExecutionControl) return control as never;
          if (token === IEventDispatcher) return { dispatch: vi.fn(async () => {}) } as never;
          if (token === ISessionSubagentService) return { notifyAgentTaskStopped: vi.fn() } as never;
          if (token === IAgentProfileService) return { getParentSteering: () => undefined } as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
    if (agentId === undefined) throw new Error('Explicit identity required');
    if (agentId === 'child-corrupt') throw new Error('Corrupt child wire journal');
    registerHandle(agentId, true);
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    return handles.get(agentId)!;
  });
  const services = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    control = services().get(ISessionExecutionControl);
    for (const id of ['main', 'child-broken', 'child-corrupt', 'child-healthy']) registerHandle(id, false);
    const regs = ['main', 'child-broken', 'child-corrupt', 'child-healthy'].map(id =>
      control.register(id, { pause: () => neverSettle, resume: async () => undefined }),
    );
    await control.pause({ operationId: 'hot-switch:partial-failure' });

    for (const task of initialTasks) {
      storedByTaskId.set(task.taskId, {
        ...task,
        status: 'killed',
        stopReason: 'Session closed',
        stopSource: 'session_close',
        terminalNotificationSuppressed: true,
        endedAt: 200,
      });
    }

    for (const r of regs) await r.dispose();
    handles.clear();

    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(
      control.cancelPause({ operationId: 'hot-switch:partial-failure:cancelPause', pauseOperationId: 'hot-switch:partial-failure' }),
    ).resolves.toMatchObject({ phase: 'running' });

    expect(healthyRun).toHaveBeenCalledTimes(1);
    expect(registerTask).toHaveBeenCalledTimes(1);
    expect(recordCompletedTask).toHaveBeenCalledTimes(2);
    expect(recordCompletedTask).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'child-broken',
        status: 'failed',
        detached: true,
      }),
      expect.stringContaining('Provider quota exhausted'),
    );
    expect(recordCompletedTask).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'child-corrupt',
        status: 'failed',
        detached: true,
      }),
      expect.stringContaining('Corrupt child wire journal'),
    );
    for (const [recordedInfo] of recordCompletedTask.mock.calls as unknown as Array<[AgentTaskInfo]>) {
      expect(recordedInfo.terminalNotificationSuppressed).toBeUndefined();
    }
  } finally {
    await disposables.dispose();
  }
});

it('crash mid-recovery preserves remaining inFlightAgentTasks and retries cleanly on next cancelPause', async () => {
  const documents = new Map<string, unknown>();
  const agents = {
    main: { parentAgentId: null },
    'child-a': { parentAgentId: 'main' },
    'child-b': { parentAgentId: 'main' },
  };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  const neverSettle = new Promise<undefined>(() => {});
  const initialTasks: AgentTaskInfo[] = [
    {
      taskId: 'agent-crashaa1',
      kind: 'agent',
      agentId: 'child-a',
      profile: 'worker',
      description: 'first child',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
    {
      taskId: 'agent-crashbb2',
      kind: 'agent',
      agentId: 'child-b',
      profile: 'worker',
      description: 'second child',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
  ];
  const storedByTaskId = new Map<string, AgentTaskInfo>(initialTasks.map(task => [task.taskId, task]));
  const runsByChild: string[] = [];
  let crashOnSecondChildPersist = true;
  const makeRun = (agentId: string) => vi.fn(async () => {
    runsByChild.push(agentId);
    return {
      agentId,
      turn: {
        id: 11,
        state: 'running' as const,
        signal: new AbortController().signal,
        ready: Promise.resolve(),
        result: new Promise<TurnResult>(() => {}),
        cancel: () => true,
      },
      completion: new Promise<{ summary: string }>(() => {}),
    };
  });
  const registerHandle = (id: string, isColdRestore: boolean) => {
    const prompt = { hasQueuedWork: () => false } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: () => (id === 'main' && !isColdRestore ? initialTasks : []),
      getTask: (taskId: string) => (id === 'main' ? storedByTaskId.get(taskId) : undefined),
      findPausedAgentTask: vi.fn(async () => undefined),
      settlePausedAgentTask: vi.fn(async () => undefined),
      registerTask: vi.fn(() => `agent-rec-${id}`),
      recordCompletedTask: vi.fn(async () => {}),
    } as unknown as IAgentTaskService;
    const execution = { status: () => ({ state: 'idle' as const }), run: makeRun(id) } as unknown as IAgentExecutionService;
    const scope = { agentId: id, parentAgentId: id === 'main' ? undefined : 'main' } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = {
      snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }),
      updateAgent: vi.fn(async () => {}),
    } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentExecutionService) return execution as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          if (token === ISessionExecutionControl) return control as never;
          if (token === IEventDispatcher) return { dispatch: vi.fn(async () => {}) } as never;
          if (token === ISessionSubagentService) return { notifyAgentTaskStopped: vi.fn() } as never;
          if (token === IAgentProfileService) return { getParentSteering: () => undefined } as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
    if (agentId === undefined) throw new Error('Explicit identity required');
    registerHandle(agentId, true);
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    return handles.get(agentId)!;
  });
  const services = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => {
        const doc = value as { readonly inFlightAgentTasks?: readonly { readonly taskId: string }[] };
        if (
          crashOnSecondChildPersist &&
          key === 'execution-control.json' &&
          doc.inFlightAgentTasks?.length === 1 &&
          doc.inFlightAgentTasks[0]?.taskId === 'agent-crashbb2'
        ) {
          documents.set(key, structuredClone(value));
          crashOnSecondChildPersist = false;
          throw new Error('Simulated process crash after first child recovery');
        }
        documents.set(key, structuredClone(value));
      },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    control = services().get(ISessionExecutionControl);
    for (const id of ['main', 'child-a', 'child-b']) registerHandle(id, false);
    const regs = ['main', 'child-a', 'child-b'].map(id =>
      control.register(id, { pause: () => neverSettle, resume: async () => undefined }),
    );
    await control.pause({ operationId: 'hot-switch:crash-mid' });
    for (const task of initialTasks) {
      storedByTaskId.set(task.taskId, {
        ...task,
        status: 'killed',
        stopReason: 'Session closed',
        stopSource: 'session_close',
        terminalNotificationSuppressed: true,
        endedAt: 200,
      });
    }
    for (const r of regs) await r.dispose();
    handles.clear();

    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(
      control.cancelPause({ operationId: 'hot-switch:crash-mid:cancelPause', pauseOperationId: 'hot-switch:crash-mid' }),
    ).rejects.toThrow('Simulated process crash after first child recovery');
    expect(runsByChild).toEqual(['child-a']);

    handles.clear();
    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(control.read()).resolves.toMatchObject({ phase: 'failed', pauseOperationId: 'hot-switch:crash-mid' });
    await expect(
      control.cancelPause({ operationId: 'hot-switch:crash-mid:cancelPause', pauseOperationId: 'hot-switch:crash-mid' }),
    ).resolves.toMatchObject({ phase: 'running' });
    expect(runsByChild).toEqual(['child-a', 'child-b']);
    expect(documents.get('execution-control.json')).toMatchObject({ inFlightAgentTasks: [] });
  } finally {
    await disposables.dispose();
  }
});

it('notifies parent explicitly when two interrupted snapshots share the same agentId instead of silently dropping the second', async () => {
  const documents = new Map<string, unknown>();
  const agents = {
    main: { parentAgentId: null },
    'child-shared': { parentAgentId: 'main' },
  };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  const neverSettle = new Promise<undefined>(() => {});
  const initialTasks: AgentTaskInfo[] = [
    {
      taskId: 'agent-seq11111',
      kind: 'agent',
      agentId: 'child-shared',
      profile: 'worker',
      description: 'first shared run',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
    {
      taskId: 'agent-seq22222',
      kind: 'agent',
      agentId: 'child-shared',
      profile: 'worker',
      description: 'second shared run',
      status: 'running',
      detached: true,
      startedAt: 105,
      endedAt: null,
    },
  ];
  const storedByTaskId = new Map<string, AgentTaskInfo>(initialTasks.map(task => [task.taskId, task]));
  const activeParentTasks: AgentTaskInfo[] = [];
  const recordCompletedTask = vi.fn(async () => {});
  const executionRun = vi.fn(async () => ({
    agentId: 'child-shared',
    turn: {
      id: 14,
      state: 'running' as const,
      signal: new AbortController().signal,
      ready: Promise.resolve(),
      result: new Promise<TurnResult>(() => {}),
      cancel: () => true,
    },
    completion: new Promise<{ summary: string }>(() => {}),
  }));
  const registerHandle = (id: string, isColdRestore: boolean) => {
    const prompt = { hasQueuedWork: () => false } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: () => (id === 'main' ? (isColdRestore ? activeParentTasks : initialTasks) : []),
      getTask: (taskId: string) => (id === 'main' ? storedByTaskId.get(taskId) : undefined),
      findPausedAgentTask: vi.fn(async () => undefined),
      settlePausedAgentTask: vi.fn(async () => undefined),
      registerTask: vi.fn((task: SubagentTask) => {
        const nextId = 'agent-resumed1';
        activeParentTasks.push(task.toInfo({
          taskId: nextId,
          description: task.description,
          status: 'running',
          startedAt: 300,
          endedAt: null,
          detached: true,
        }));
        return nextId;
      }),
      recordCompletedTask,
    } as unknown as IAgentTaskService;
    const execution = { status: () => ({ state: 'idle' as const }), run: executionRun } as unknown as IAgentExecutionService;
    const scope = { agentId: id, parentAgentId: id === 'main' ? undefined : 'main' } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = {
      snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }),
      updateAgent: vi.fn(async () => {}),
    } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentExecutionService) return execution as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          if (token === ISessionExecutionControl) return control as never;
          if (token === IEventDispatcher) return { dispatch: vi.fn(async () => {}) } as never;
          if (token === ISessionSubagentService) return { notifyAgentTaskStopped: vi.fn() } as never;
          if (token === IAgentProfileService) return { getParentSteering: () => undefined } as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { agentId?: string }) => {
    if (agentId === undefined) throw new Error('Explicit identity required');
    registerHandle(agentId, true);
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    return handles.get(agentId)!;
  });
  const services = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    control = services().get(ISessionExecutionControl);
    registerHandle('main', false);
    registerHandle('child-shared', false);
    const regs = ['main', 'child-shared'].map(id =>
      control.register(id, { pause: () => neverSettle, resume: async () => undefined }),
    );
    await control.pause({ operationId: 'hot-switch:shared-agent' });
    for (const task of initialTasks) {
      storedByTaskId.set(task.taskId, {
        ...task,
        status: 'killed',
        stopReason: 'Session closed',
        stopSource: 'session_close',
        terminalNotificationSuppressed: true,
        endedAt: 200,
      });
    }
    for (const r of regs) await r.dispose();
    handles.clear();

    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(
      control.cancelPause({ operationId: 'hot-switch:shared-agent:cancelPause', pauseOperationId: 'hot-switch:shared-agent' }),
    ).resolves.toMatchObject({ phase: 'running' });

    expect(executionRun).toHaveBeenCalledTimes(1);
    expect(recordCompletedTask).toHaveBeenCalledTimes(1);
    expect(recordCompletedTask).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'child-shared',
        status: 'failed',
        detached: true,
      }),
      expect.stringContaining('agent-seq22222'),
    );
  } finally {
    await disposables.dispose();
  }
});

it('retains post-snapshot tasks while pausing, merges them on settle failure, restores captured binding, and respects running double-resume guards', async () => {
  const documents = new Map<string, unknown>();
  const agents = {
    main: { parentAgentId: null },
    'child-bound': { parentAgentId: 'main' },
    'child-late': { parentAgentId: 'main' },
    'child-already-active': { parentAgentId: 'main' },
  };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  let rejectChildPause!: (error: Error) => void;
  const childPausePromise = new Promise<undefined>((_resolve, reject) => {
    rejectChildPause = reject;
  });
  const boundSnapshot = {
    profileName: 'researcher',
    modelAlias: 'axon-message/gemini-4-neon',
    thinkingLevel: 'xhigh',
    thinkingEffortExplicit: true,
    executorId: 'native',
    executorProtocol: 'native',
  };
  const initialTasks: AgentTaskInfo[] = [
    {
      taskId: 'agent-bound111',
      kind: 'agent',
      agentId: 'child-bound',
      profile: 'researcher',
      description: 'bound research child',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
    {
      taskId: 'agent-active11',
      kind: 'agent',
      agentId: 'child-already-active',
      profile: 'worker',
      description: 'already active child',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
  ];
  const storedByTaskId = new Map<string, AgentTaskInfo>(initialTasks.map(task => [task.taskId, task]));
  const runsByChild: string[] = [];
  const registerHandle = (id: string, isColdRestore: boolean) => {
    const prompt = { hasQueuedWork: () => false } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: () => (id === 'main' && !isColdRestore ? initialTasks : []),
      getTask: (taskId: string) => (id === 'main' ? storedByTaskId.get(taskId) : undefined),
      findPausedAgentTask: vi.fn(async () => undefined),
      settlePausedAgentTask: vi.fn(async () => undefined),
      registerTask: vi.fn(() => `agent-restored-${id}`),
      recordCompletedTask: vi.fn(async () => {}),
    } as unknown as IAgentTaskService;
    const execution = {
      status: () => ({ state: isColdRestore && id === 'child-already-active' ? ('running' as const) : ('idle' as const) }),
      run: vi.fn(async () => {
        runsByChild.push(id);
        return {
          agentId: id,
          turn: {
            id: 21,
            state: 'running' as const,
            signal: new AbortController().signal,
            ready: Promise.resolve(),
            result: new Promise<TurnResult>(() => {}),
            cancel: () => true,
          },
          completion: new Promise<{ summary: string }>(() => {}),
        };
      }),
    } as unknown as IAgentExecutionService;
    const loop = {
      status: () => ({ state: 'idle' as const, activeTurnId: undefined, pendingTurnIds: [], finalizing: false }),
    } as unknown as IAgentLoopService;
    const scope = { agentId: id, parentAgentId: id === 'main' ? undefined : 'main' } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = {
      snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }),
      updateAgent: vi.fn(async () => {}),
    } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentExecutionService) return execution as never;
          if (token === IAgentLoopService) return loop as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          if (token === ISessionExecutionControl) return control as never;
          if (token === IEventDispatcher) return { dispatch: vi.fn(async () => {}) } as never;
          if (token === ISessionSubagentService) return { notifyAgentTaskStopped: vi.fn() } as never;
          if (token === IAgentProfileService) {
            return {
              data: () => (id === 'child-bound' ? boundSnapshot : {}),
              getParentSteering: () => undefined,
            } as never;
          }
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async (opts?: { agentId?: string; restoreBinding?: unknown }) => {
    const agentId = opts?.agentId;
    if (agentId === undefined) throw new Error('Explicit identity required');
    registerHandle(agentId, true);
    control.register(agentId, { pause: async () => undefined, resume: async () => undefined, turnId: () => undefined });
    return handles.get(agentId)!;
  });
  const services = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => documents.get(key) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    control = services().get(ISessionExecutionControl);
    for (const id of ['main', 'child-bound', 'child-late', 'child-already-active']) registerHandle(id, false);
    const regs = [
      control.register('main', { pause: async () => undefined, resume: async () => undefined }),
      control.register('child-bound', { pause: () => childPausePromise, resume: async () => undefined }),
      control.register('child-already-active', { pause: async () => undefined, resume: async () => undefined }),
    ];
    await control.pause({ operationId: 'hot-switch:settle-merge' });
    await control.retainInFlightAgentTask?.({
      parentAgentId: 'main',
      agentId: 'child-late',
      taskId: 'agent-late2222',
      description: 'spawned during pausing',
      profile: 'worker',
      detached: true,
    });
    rejectChildPause(new Error('Settle failed mid-step'));
    await vi.waitFor(async () => expect((await control.read()).phase).toBe('failed'));

    const saved = documents.get('execution-control.json') as { readonly inFlightAgentTasks?: readonly { readonly taskId: string }[] };
    expect(saved.inFlightAgentTasks?.map(t => t.taskId)).toEqual(['agent-bound111', 'agent-active11', 'agent-late2222']);

    for (const task of [
      ...initialTasks,
      {
        taskId: 'agent-late2222',
        kind: 'agent' as const,
        agentId: 'child-late',
        profile: 'worker',
        description: 'spawned during pausing',
        status: 'running' as const,
        detached: true,
        startedAt: 150,
        endedAt: null,
      },
    ]) {
      storedByTaskId.set(task.taskId, {
        ...task,
        status: 'killed',
        stopReason: 'Session closed',
        stopSource: 'session_close',
        terminalNotificationSuppressed: true,
        endedAt: 200,
      });
    }
    for (const r of regs) await r.dispose();
    handles.clear();

    control = services().get(ISessionExecutionControl);
    await control.ready();
    await expect(
      control.cancelPause({ operationId: 'hot-switch:settle-merge:cancelPause', pauseOperationId: 'hot-switch:settle-merge' }),
    ).resolves.toMatchObject({ phase: 'running' });

    const boundCreateCall = create.mock.calls.find(([input]) => input?.agentId === 'child-bound')?.[0];
    expect(boundCreateCall?.restoreBinding).toEqual({
      profileName: 'researcher',
      routeId: undefined,
      modelAlias: 'axon-message/gemini-4-neon',
      thinkingEffort: 'xhigh',
      thinkingEffortExplicit: true,
      executorId: 'native',
      executorProtocol: 'native',
    });
    expect(runsByChild).toEqual(['child-bound', 'child-late']);
  } finally {
    await disposables.dispose();
  }
});

it('abortPendingPauseForClose preserves pausing and inFlightAgentTasks when a cancelled participant resolves during shutdown', async () => {
  const documents = new Map<string, unknown>();
  const agents = {
    main: { parentAgentId: null },
    'child-hotswitch': { parentAgentId: 'main' },
  };
  const disposables = new DisposableStore();
  const handles = new Map<string, IAgentScopeHandle>();
  let control!: ISessionExecutionControl;
  let resolveChildPause!: (value: undefined) => void;
  const childPausePromise = new Promise<undefined>((resolve) => {
    resolveChildPause = resolve;
  });
  let runningTask: AgentTaskInfo | undefined = {
    taskId: 'agent-hotsw1',
    kind: 'agent',
    agentId: 'child-hotswitch',
    profile: 'implementer',
    model: 'axon-message/gemini-4-neon',
    thinkingEffort: 'xhigh',
    thinkingEffortExplicit: true,
    executorId: 'native',
    executorProtocol: 'native',
    description: 'hot-switch interrupted child',
    status: 'running',
    detached: true,
    startedAt: 1000,
    endedAt: null,
  };
  let storedTask: AgentTaskInfo | undefined = runningTask;
  const executionRun = vi.fn(async () => ({
    agentId: 'child-hotswitch',
    turn: {
      id: 3,
      state: 'running' as const,
      signal: new AbortController().signal,
      ready: Promise.resolve(),
      result: new Promise<TurnResult>(() => {}),
      cancel: () => true,
    },
    completion: new Promise<{ summary: string }>(() => {}),
  }));

  const registerHandle = (id: string, isColdRestore: boolean) => {
    const prompt = { hasQueuedWork: () => false } as IAgentPromptService;
    const tasks = {
      hasUnfinishedWork: () => false,
      list: (activeOnly?: boolean) => {
        if (id !== 'main') return [];
        if (activeOnly !== false) return !isColdRestore && runningTask !== undefined ? [runningTask] : [];
        return storedTask !== undefined ? [storedTask] : [];
      },
      getTask: (taskId: string) => (id === 'main' && storedTask?.taskId === taskId ? storedTask : undefined),
      findPausedAgentTask: vi.fn(async () => undefined),
      settlePausedAgentTask: vi.fn(async () => undefined),
      registerTask: vi.fn(() => 'agent-resumed1'),
      recordCompletedTask: vi.fn(async () => {}),
    } as unknown as IAgentTaskService;
    const execution = {
      status: () => ({ state: 'idle' as const }),
      run: executionRun,
    } as unknown as IAgentExecutionService;
    const scope = { agentId: id, parentAgentId: id === 'child-hotswitch' ? 'main' : undefined } as IAgentScopeContext;
    const lifecycle = { list: () => [...handles.values()], get: (target: string) => handles.get(target) } as unknown as IAgentLifecycleService;
    const metadata = {
      snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }),
      updateAgent: vi.fn(async () => {}),
    } as unknown as ISessionMetadata;
    handles.set(id, {
      kind: 'agent',
      id,
      accessor: {
        get: (token) => {
          if (token === IAgentPromptService) return prompt as never;
          if (token === IAgentTaskService) return tasks as never;
          if (token === IAgentExecutionService) return execution as never;
          if (token === IAgentScopeContext) return scope as never;
          if (token === IAgentLifecycleService) return lifecycle as never;
          if (token === ISessionMetadata) return metadata as never;
          if (token === ISessionExecutionControl) return control as never;
          if (token === IEventDispatcher) return { dispatch: vi.fn(async () => {}) } as never;
          if (token === ISessionSubagentService) return { notifyAgentTaskStopped: vi.fn() } as never;
          if (token === IAgentProfileService) return { getParentSteering: () => undefined, data: () => ({ profileName: 'implementer', modelAlias: 'axon-message/gemini-4-neon', thinkingLevel: 'xhigh', thinkingEffortExplicit: true, executorId: 'native', executorProtocol: 'native' }) } as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };

  const create = vi.fn(async ({ agentId }: { readonly agentId: string }) => {
    if (!handles.has(agentId)) registerHandle(agentId, true);
    return handles.get(agentId)!;
  });

  const makeServices = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => structuredClone(documents.get(key)) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }) });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    control = makeServices().get(ISessionExecutionControl);
    registerHandle('main', false);
    registerHandle('child-hotswitch', false);
    let pauseAborted = false;
    const regs = [
      control.register('main', { pause: async () => undefined, resume: async () => undefined }),
      control.register('child-hotswitch', {
        pause: (signal) => {
          signal.addEventListener('abort', () => { pauseAborted = true; }, { once: true });
          return childPausePromise;
        },
        resume: async () => undefined,
      }),
    ];

    await control.pause({ operationId: 'hot-switch:close-pausing' });
    control.abortPendingPauseForClose?.();
    expect(pauseAborted).toBe(true);

    resolveChildPause(undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));

    const persisted = documents.get('execution-control.json') as {
      readonly checkpointComplete?: boolean;
      readonly inFlightAgentTasks?: readonly { readonly taskId: string }[];
      readonly state: { readonly phase: string; readonly pausedAt?: string };
    };
    expect(persisted.state.phase).toBe('pausing');
    expect(persisted.state.pausedAt).toBeUndefined();
    expect(persisted.checkpointComplete).toBe(false);
    expect(persisted.inFlightAgentTasks?.map((task) => task.taskId)).toEqual(['agent-hotsw1']);

    for (const r of regs) await r.dispose();
    handles.clear();
    runningTask = undefined;
    storedTask = {
      ...storedTask!,
      status: 'lost',
      stopReason: 'Interrupted when the Kiki session closed or server restarted before the subagent finished (not stopped by user).',
      endedAt: 2000,
    };

    control = makeServices().get(ISessionExecutionControl);
    await control.ready();
    expect(await control.read()).toMatchObject({ phase: 'failed', pauseOperationId: 'hot-switch:close-pausing' });
    await expect(
      control.cancelPause({ operationId: 'hot-switch:close-pausing:cancelPause', pauseOperationId: 'hot-switch:close-pausing' }),
    ).resolves.toMatchObject({ phase: 'running' });
    expect(executionRun).toHaveBeenCalledTimes(1);
  } finally {
    await disposables.dispose();
  }
});

it('cold cancelPause never auto-resumes a TaskStop-killed subagent whose stopReason is "Session closed" and stopSource is user', async () => {
  const disposables = new DisposableStore();
  const documents = new Map<string, unknown>();
  const handles = new Map<string, IAgentScopeHandle>();
  const executionRun = vi.fn(async () => ({
    agentId: 'child-stopped',
    turn: { id: 1, state: 'completed' as const, signal: new AbortController().signal, ready: Promise.resolve(), result: Promise.resolve({ type: 'completed' as const, steps: 1 }), cancel: () => false },
    completion: Promise.resolve({ summary: 'should never run' }),
  }));
  const runningTask: AgentTaskInfo = {
    taskId: 'agent-spoof01',
    kind: 'agent',
    agentId: 'child-stopped',
    profile: 'worker',
    description: 'explicitly stopped subagent',
    status: 'running',
    detached: true,
    startedAt: 100,
    endedAt: null,
  };
  let liveTask: AgentTaskInfo | undefined = runningTask;
  let persistedTask: AgentTaskInfo | undefined = runningTask;
  const agents: Record<string, {
    readonly type: 'sub';
    readonly parentAgentId: string;
    readonly delegator: { readonly kind: 'agent'; readonly agentId: string };
    readonly taskId: string;
    readonly status: 'cancelled';
    readonly error: string;
    readonly cancelSource: 'user';
  }> = {
    'child-stopped': {
      type: 'sub',
      parentAgentId: 'main',
      delegator: { kind: 'agent', agentId: 'main' },
      taskId: 'agent-spoof01',
      status: 'cancelled',
      error: 'terminated',
      cancelSource: 'user',
    },
  };
  const registerHandle = (id: string) => {
    handles.set(id, {
      id,
      kind: 'agent',
      accessor: {
        get: (token: unknown) => {
          if (token === IAgentTaskService) return {
            list: () => (id === 'main' && liveTask !== undefined ? [liveTask] : []),
            hasUnfinishedWork: () => false,
            getTask: (taskId: string) => (id === 'main' && persistedTask?.taskId === taskId ? persistedTask : undefined),
            findPausedAgentTask: async (_agentId: string, taskId?: string) => (id === 'main' && persistedTask?.taskId === taskId ? persistedTask : undefined),
            registerTask: vi.fn(),
            recordCompletedTask: vi.fn(),
          } as never;
          if (token === IAgentExecutionService) return { status: () => ({ state: 'idle' }), run: executionRun } as never;
          if (token === IAgentPromptService) return { hasQueuedWork: () => false } as never;
          if (token === IAgentLoopService) return { status: () => ({ state: 'idle', activeTurnId: null, pendingTurnIds: [] }) } as never;
          if (token === IAgentContextMemoryService) return { get: () => [] } as never;
          if (token === IAgentScopeContext) return { agentId: id, parentAgentId: id === 'main' ? undefined : 'main' } as never;
          if (token === ISessionMetadata) return { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }), peekAgent: (agentId: string) => agents[agentId] } as never;
          if (token === IAgentProfileService) return { getParentSteering: () => undefined, data: () => ({ profileName: 'worker', modelAlias: 'stub', thinkingLevel: 'high', thinkingEffortExplicit: true, executorId: 'native', executorProtocol: 'native' }) } as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { readonly agentId: string }) => {
    if (!handles.has(agentId)) registerHandle(agentId);
    return handles.get(agentId)!;
  });
  const makeServices = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => structuredClone(documents.get(key)) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }), peekAgent: (agentId: string) => agents[agentId] });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    let control = makeServices().get(ISessionExecutionControl);
    registerHandle('main');
    registerHandle('child-stopped');
    const neverSettle = new Promise<undefined>(() => {});
    const regs = [
      control.register('main', { pause: async () => undefined, resume: async () => undefined }),
      control.register('child-stopped', { pause: () => neverSettle, resume: async () => undefined }),
    ];

    await control.pause({ operationId: 'hot-switch:spoof-stop' });
    control.abortPendingPauseForClose?.();
    for (const r of regs) await r.dispose();
    handles.clear();

    liveTask = undefined;
    persistedTask = {
      ...runningTask,
      status: 'killed',
      stopReason: 'Session closed',
      stopSource: 'user',
      terminalNotificationSuppressed: true,
      endedAt: 2000,
    };

    control = makeServices().get(ISessionExecutionControl);
    await control.ready();
    await expect(
      control.cancelPause({ operationId: 'hot-switch:spoof-stop:cancelPause', pauseOperationId: 'hot-switch:spoof-stop' }),
    ).resolves.toMatchObject({ phase: 'running' });

    expect(executionRun).not.toHaveBeenCalled();
  } finally {
    await disposables.dispose();
  }
});

it('cold cancelPause never auto-resumes a legacy killed subagent lacking stopSource even when stopReason is "Session closed" and terminalNotificationSuppressed is true', async () => {
  const disposables = new DisposableStore();
  const documents = new Map<string, unknown>();
  const handles = new Map<string, IAgentScopeHandle>();
  const registerTask = vi.fn();
  const executionRun = vi.fn(async () => ({
    agentId: 'child-legacy',
    turn: { id: 1, state: 'completed' as const, signal: new AbortController().signal, ready: Promise.resolve(), result: Promise.resolve({ type: 'completed' as const, steps: 1 }), cancel: () => false },
    completion: Promise.resolve({ summary: 'should never run' }),
  }));
  const runningTask: AgentTaskInfo = {
    taskId: 'agent-legacy01',
    kind: 'agent',
    agentId: 'child-legacy',
    profile: 'worker',
    description: 'legacy task-stop subagent',
    status: 'running',
    detached: true,
    startedAt: 100,
    endedAt: null,
  };
  let liveTask: AgentTaskInfo | undefined = runningTask;
  let persistedTask: AgentTaskInfo | undefined = runningTask;
  const agents: Record<string, {
    readonly type: 'sub';
    readonly parentAgentId: string;
    readonly delegator: { readonly kind: 'agent'; readonly agentId: string };
    readonly taskId: string;
    readonly status: 'cancelled';
    readonly error: string;
  }> = {
    'child-legacy': {
      type: 'sub',
      parentAgentId: 'main',
      delegator: { kind: 'agent', agentId: 'main' },
      taskId: 'agent-legacy01',
      status: 'cancelled',
      error: 'terminated',
    },
  };
  const registerHandle = (id: string) => {
    handles.set(id, {
      id,
      kind: 'agent',
      accessor: {
        get: (token: unknown) => {
          if (token === IAgentTaskService) return {
            list: () => (id === 'main' && liveTask !== undefined ? [liveTask] : []),
            hasUnfinishedWork: () => false,
            getTask: (taskId: string) => (id === 'main' && persistedTask?.taskId === taskId ? persistedTask : undefined),
            findPausedAgentTask: async (_agentId: string, taskId?: string) => (id === 'main' && persistedTask?.taskId === taskId ? persistedTask : undefined),
            registerTask,
            recordCompletedTask: vi.fn(),
          } as never;
          if (token === IAgentExecutionService) return { status: () => ({ state: 'idle' }), run: executionRun } as never;
          if (token === IAgentPromptService) return { hasQueuedWork: () => false } as never;
          if (token === IAgentLoopService) return { status: () => ({ state: 'idle', activeTurnId: null, pendingTurnIds: [] }) } as never;
          if (token === IAgentContextMemoryService) return { get: () => [] } as never;
          if (token === IAgentScopeContext) return { agentId: id, parentAgentId: id === 'main' ? undefined : 'main' } as never;
          if (token === ISessionMetadata) return { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }), peekAgent: (agentId: string) => agents[agentId] } as never;
          if (token === IAgentProfileService) return { getParentSteering: () => undefined, data: () => ({ profileName: 'worker', modelAlias: 'stub', thinkingLevel: 'high', thinkingEffortExplicit: true, executorId: 'native', executorProtocol: 'native' }) } as never;
          return undefined as never;
        },
      },
      dispose: () => {},
    });
  };
  const create = vi.fn(async ({ agentId }: { readonly agentId: string }) => {
    if (!handles.has(agentId)) registerHandle(agentId);
    return handles.get(agentId)!;
  });
  const makeServices = () => createServices(disposables, { additionalServices: (reg) => {
    reg.definePartialInstance(IAtomicDocumentStore, {
      get: async <T>(_scope: string, key: string) => structuredClone(documents.get(key)) as T | undefined,
      set: async (_scope, key, value) => { documents.set(key, structuredClone(value)); },
    });
    reg.definePartialInstance(ISessionContext, makeSessionContext({ sessionId: 'fixture-session', workspaceId: 'fixture-workspace', sessionScope: 'sessions/fixture', sessionDir: '/fixture', cwd: '/fixture' }));
    reg.definePartialInstance(ISessionMetadata, { update: async () => {}, snapshot: () => ({ id: 'fixture-session', createdAt: 0, updatedAt: 0, archived: false, agents }), peekAgent: (agentId: string) => agents[agentId] });
    reg.definePartialInstance(IAgentLifecycleService, { list: () => [...handles.values()], get: (id) => handles.get(id), create });
    reg.define(ISessionExecutionControl, SessionExecutionControl);
  } });

  try {
    let control = makeServices().get(ISessionExecutionControl);
    registerHandle('main');
    registerHandle('child-legacy');
    const neverSettle = new Promise<undefined>(() => {});
    const regs = [
      control.register('main', { pause: async () => undefined, resume: async () => undefined }),
      control.register('child-legacy', { pause: () => neverSettle, resume: async () => undefined }),
    ];

    await control.pause({ operationId: 'hot-switch:legacy-no-source' });
    control.abortPendingPauseForClose?.();
    for (const r of regs) await r.dispose();
    handles.clear();

    liveTask = undefined;
    persistedTask = {
      ...runningTask,
      status: 'killed',
      stopReason: 'Session closed',
      terminalNotificationSuppressed: true,
      endedAt: 2000,
    };

    control = makeServices().get(ISessionExecutionControl);
    await control.ready();
    await expect(
      control.cancelPause({ operationId: 'hot-switch:legacy-no-source:cancelPause', pauseOperationId: 'hot-switch:legacy-no-source' }),
    ).resolves.toMatchObject({ phase: 'running' });

    expect(executionRun).not.toHaveBeenCalled();
    expect(registerTask).not.toHaveBeenCalled();
  } finally {
    await disposables.dispose();
  }
});
