import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnStepStarted } from '#/agent/loop/turnEvents';
import { TaskRestorationSettled } from '#/agent/task/taskOps';

import { DisposableStore, type IDisposable } from '#/_base/di/lifecycle';
import { LifecycleScope } from '#/app/scopes';
import {
  _clearScopedRegistryForTests,
  ScopeActivation,
  registerScopedService,
  type IAgentScopeHandle,
  type Scope,
} from '#/_base/di/scope';
import { createScopedTestHost, stubPair, type ScopedTestHost } from '#/_base/di/test';
import { Emitter, Event } from '#/_base/event';
import { IEventBus } from '#/app/event/eventBus';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentTaskService } from '#/agent/task/task';
import { IAgentExecutionService } from '#/agent/execution/execution';
import type { AgentExecutionStatus } from '#/app/agentExecutor/agentExecutor';
import { goalKey, GoalUpdated } from '#/agent/goal/goalOps';
import type { Event2, Event2Class } from '#/app/event/event2';
import {
  AgentActivityUpdated,
  IAgentActivityView,
  type AgentActivityState,
} from '#/agent/activityView/activityView';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { ISessionInteractionService } from '#/session/interaction/interaction';
import { SessionInteractionService } from '#/session/interaction/interactionService';
import {
  ISessionActivityView,
  type SessionActivityChangedEvent,
} from '#/session/sessionActivity/sessionActivity';
import { SessionActivityView } from '#/session/sessionActivity/sessionActivityService';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { IWorkspaceStateService } from '#/workspace/state/workspaceState';
import { WorkspaceStateService } from '#/workspace/state/workspaceStateService';

class FakeBus implements IEventBus {
  declare readonly _serviceBrand: undefined;
  private readonly handlers = new Set<{ type?: string; fn: (event: Event2) => void }>();

  publish(event: Event2): void {
    for (const h of [...this.handlers]) {
      if (h.type === undefined || h.type === event.type) h.fn(event);
    }
  }

  subscribe(arg1: unknown, arg2?: unknown): IDisposable {
    const entry =
      typeof arg1 === 'string'
        ? { type: arg1, fn: arg2 as (event: Event2) => void }
        : typeof arg1 === 'function' && 'type' in arg1
          ? { type: (arg1 as Event2Class).type, fn: arg2 as (event: Event2) => void }
          : { fn: arg1 as (event: Event2) => void };
    this.handlers.add(entry);
    return { dispose: () => { this.handlers.delete(entry); } };
  }
}

class FakeAgentHandle {
  readonly kind = LifecycleScope.Agent;
  readonly bus = new FakeBus();
  readonly state = new AgentStateService();
  activity: AgentActivityState = { lifecycle: 'ready', background: [] };
  private readonly view = { state: () => this.activity };
  readonly services = new Map<unknown, unknown>();
  readonly accessor;

  constructor(readonly id: string) {
    this.accessor = {
      get: (token: unknown) => {
        if (token === IEventBus) return this.bus;
        if (token === IAgentActivityView) return this.view;
        if (token === IAgentStateService) return this.state;
        return this.services.get(token);
      },
    };
  }

  emitActivity(): void {
    this.bus.publish(new AgentActivityUpdated(this.activity));
  }

  dispose(): void {}
}

class FakeAgentLifecycle implements IAgentLifecycleService {
  declare readonly _serviceBrand: undefined;
  private readonly createEmitter = new Emitter<IAgentScopeHandle>();
  private readonly disposeEmitter = new Emitter<string>();
  readonly onWillCreate = Event.None as Event<IAgentScopeHandle>;
  readonly onDidCreate = this.createEmitter.event;
  readonly onDidDispose = this.disposeEmitter.event;
  readonly handles: FakeAgentHandle[] = [];

  list(): readonly IAgentScopeHandle[] {
    return this.handles as unknown as IAgentScopeHandle[];
  }

  get(agentId: string): IAgentScopeHandle | undefined {
    return this.handles.find((h) => h.id === agentId) as unknown as IAgentScopeHandle | undefined;
  }

  addAgent(id: string, services: ReadonlyMap<unknown, unknown> = new Map()): FakeAgentHandle {
    const handle = new FakeAgentHandle(id);
    for (const [token, value] of services) handle.services.set(token, value);
    this.handles.push(handle);
    this.createEmitter.fire(handle as unknown as IAgentScopeHandle);
    return handle;
  }

  removeAgent(id: string): void {
    const index = this.handles.findIndex((h) => h.id === id);
    if (index >= 0) this.handles.splice(index, 1);
    this.disposeEmitter.fire(id);
  }

  create(): Promise<IAgentScopeHandle> {
    throw new Error('not implemented');
  }
  commitCreate(): void {
    throw new Error('not implemented');
  }
  discard(): Promise<void> {
    throw new Error('not implemented');
  }
  fork(): Promise<IAgentScopeHandle> {
    throw new Error('not implemented');
  }
  remove(): Promise<void> {
    throw new Error('not implemented');
  }
  broadcastPermissionMode(): void {
    throw new Error('not implemented');
  }
  countPendingBackgroundTasks(): number {
    throw new Error('not implemented');
  }
  drainBackgroundTasks(): Promise<void> {
    throw new Error('not implemented');
  }
}

function turnActive(turnId: number, phase: 'running' | 'streaming' = 'running'): AgentActivityState {
  return {
    lifecycle: 'ready',
    turn: {
      turnId,
      origin: { kind: 'user' },
      phase,
      step: 0,
      ending: false,
      pendingApprovals: [],
      activeToolCalls: [],
      since: 0,
    },
    background: [],
  };
}

function turnEnded(turnId: number, reason: string): AgentActivityState {
  return {
    lifecycle: 'ready',
    lastTurn: { turnId, reason, at: 0 },
    background: [],
  } as AgentActivityState;
}

describe('ISessionActivityView (Session scope aggregate of agent activity + interactions)', () => {
  let disposables: DisposableStore;
  let host: ScopedTestHost;
  let session: Scope;
  let lifecycle: FakeAgentLifecycle;

  beforeEach(() => {
    _clearScopedRegistryForTests();
    registerScopedService(LifecycleScope.Session, ISessionStateService, SessionStateService, ScopeActivation.OnScopeCreated, 'state');
    registerScopedService(LifecycleScope.Session, ISessionInteractionService, SessionInteractionService, ScopeActivation.OnDemand, 'interaction');
    registerScopedService(LifecycleScope.Session, IAgentLifecycleService, FakeAgentLifecycle, ScopeActivation.OnDemand, 'agentLifecycle');
    registerScopedService(LifecycleScope.Session, ISessionActivityView, SessionActivityView, ScopeActivation.OnScopeCreated, 'sessionActivity');

    disposables = new DisposableStore();
    host = createScopedTestHost();
    session = host.child(LifecycleScope.Session, 'session-a', [
      stubPair(IWorkspaceStateService, new WorkspaceStateService()),
    ]);
    lifecycle = session.accessor.get(IAgentLifecycleService) as unknown as FakeAgentLifecycle;
  });

  afterEach(async () => {
    await disposables.dispose();
    await host.dispose();
  });

  function viewWithChanges(): {
    view: ISessionActivityView;
    changes: SessionActivityChangedEvent[];
  } {
    const changes: SessionActivityChangedEvent[] = [];
    const view = session.accessor.get(ISessionActivityView);
    disposables.add(view.onDidChange((change) => changes.push(change)));
    return { view, changes };
  }

  it('starts idle when no agent has work', () => {
    lifecycle.addAgent(MAIN_AGENT_ID);
    const { view } = viewWithChanges();
    expect(view.state()).toEqual({
      busy: false,
      executing: false,
      mainTurnActive: false,
      pendingInteraction: 'none',
      lastTurnReason: undefined,
    });
  });

  it('seeds the aggregate from agents already active at construction', () => {
    const seededLifecycle = new FakeAgentLifecycle();
    const main = seededLifecycle.addAgent(MAIN_AGENT_ID);
    main.activity = turnActive(1);
    const seededSession = host.child(LifecycleScope.Session, 'session-seeded', [
      stubPair(IAgentLifecycleService, seededLifecycle),
      stubPair(IWorkspaceStateService, new WorkspaceStateService()),
    ]);
    const view = seededSession.accessor.get(ISessionActivityView);
    expect(view.state().busy).toBe(true);
    expect(view.state().mainTurnActive).toBe(true);
  });

  it('fires turn_started when the main agent begins a turn', () => {
    const main = lifecycle.addAgent(MAIN_AGENT_ID);
    const { changes } = viewWithChanges();

    main.activity = turnActive(1);
    main.emitActivity();

    expect(changes).toEqual([
      {
        state: { busy: true, executing: true, mainTurnActive: true, pendingInteraction: 'none', lastTurnReason: undefined },
        cause: 'turn_started',
      },
    ]);
  });

  it('fires turn_ended with the mapped outcome when the main agent ends a turn', () => {
    const main = lifecycle.addAgent(MAIN_AGENT_ID);
    const { changes } = viewWithChanges();

    main.activity = turnActive(1);
    main.emitActivity();
    main.activity = turnEnded(1, 'completed');
    main.emitActivity();

    expect(changes.at(-1)).toEqual({
      state: { busy: false, executing: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' },
      cause: 'turn_ended',
    });
  });

  it('maps non-completed non-cancelled outcomes to failed', () => {
    const main = lifecycle.addAgent(MAIN_AGENT_ID);
    const { changes } = viewWithChanges();

    main.activity = turnActive(1);
    main.emitActivity();
    main.activity = turnEnded(1, 'blocked');
    main.emitActivity();

    expect(changes.at(-1)?.state.lastTurnReason).toBe('failed');
  });

  it('tracks subagent turns in busy without touching the main-agent slices', () => {
    const sub = lifecycle.addAgent('agent-0');
    const { view, changes } = viewWithChanges();

    sub.activity = turnActive(1);
    sub.emitActivity();

    expect(view.state().busy).toBe(true);
    expect(view.state().mainTurnActive).toBe(false);
    expect(view.state().lastTurnReason).toBeUndefined();

    sub.activity = turnEnded(1, 'completed');
    sub.emitActivity();

    expect(changes).toHaveLength(2);
    expect(view.state().busy).toBe(false);
    expect(view.state().lastTurnReason).toBeUndefined();
  });

  it('fires background when live background work changes without a turn', async () => {
    const main = lifecycle.addAgent(MAIN_AGENT_ID);
    const { changes } = viewWithChanges();

    main.activity = {
      lifecycle: 'ready',
      background: [{ kind: 'task', id: 't1', since: 0 }],
    };
    main.emitActivity();
    await Promise.resolve();

    expect(changes).toEqual([
      {
        state: { busy: true, executing: true, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: undefined },
        cause: 'background',
      },
    ]);
  });

  it('does not fire when the aggregate is unchanged (phase churn inside a turn)', () => {
    const main = lifecycle.addAgent(MAIN_AGENT_ID);
    const { changes } = viewWithChanges();

    main.activity = turnActive(1);
    main.emitActivity();
    main.activity = turnActive(1, 'streaming');
    main.emitActivity();

    expect(changes).toHaveLength(1);
  });

  it('fires interaction when the pending set flips the session slice', () => {
    lifecycle.addAgent(MAIN_AGENT_ID);
    const interactions = session.accessor.get(ISessionInteractionService);
    const { changes } = viewWithChanges();

    interactions.enqueue({ id: 'a1', kind: 'approval', payload: {}, origin: { agentId: MAIN_AGENT_ID } });
    expect(changes.at(-1)).toEqual({
      state: { busy: false, executing: false, mainTurnActive: false, pendingInteraction: 'approval', lastTurnReason: undefined },
      cause: 'interaction',
    });

    interactions.enqueue({ id: 'q1', kind: 'question', payload: {}, origin: { agentId: MAIN_AGENT_ID } });
    expect(changes).toHaveLength(1);

    interactions.respond('a1', { approved: true });
    expect(changes.at(-1)?.state.pendingInteraction).toBe('question');
  });

  it('treats user_tool pending as none', () => {
    lifecycle.addAgent(MAIN_AGENT_ID);
    const interactions = session.accessor.get(ISessionInteractionService);
    const { changes } = viewWithChanges();

    interactions.enqueue({ id: 'u1', kind: 'user_tool', payload: {}, origin: { agentId: MAIN_AGENT_ID } });
    expect(changes).toHaveLength(0);
  });

  it('drops a disposed agent from the aggregate with agent_lifecycle cause', () => {
    const sub = lifecycle.addAgent('agent-0');
    const { view, changes } = viewWithChanges();

    sub.activity = turnActive(1);
    sub.emitActivity();
    expect(view.state().busy).toBe(true);

    lifecycle.removeAgent('agent-0');
    expect(changes.at(-1)).toEqual({
      state: { busy: false, executing: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: undefined },
      cause: 'agent_lifecycle',
    });
  });

  it('seeds agents created after construction through onDidCreate', () => {
    const { view, changes } = viewWithChanges();

    const sub = lifecycle.addAgent('agent-0');
    sub.activity = turnActive(1);
    sub.emitActivity();

    expect(view.state().busy).toBe(true);
    expect(changes.at(-1)?.cause).toBe('turn_started');
  });

  it('separates terminal receipt delivery and stale agent task rows from live execution changes', () => {
    const statusChanged = disposables.add(new Emitter<AgentExecutionStatus>());
    let status: AgentExecutionStatus = { state: 'idle' };
    lifecycle.addAgent(MAIN_AGENT_ID, new Map<unknown, unknown>([
      [IAgentTaskService, { hasUnfinishedWork: () => true, list: () => [
        { kind: 'agent', status: 'running', agentId: 'child-example' },
        { kind: 'process', status: 'completed', lifetime: 'finite' },
      ] }],
    ]));
    lifecycle.addAgent('child-example', new Map<unknown, unknown>([
      [IAgentExecutionService, { status: () => status, onDidChangeStatus: statusChanged.event }],
    ]));
    const { view, changes } = viewWithChanges();
    expect(view.state()).toMatchObject({ busy: true, executing: false });
    for (const state of ['starting', 'running', 'cancelling', 'idle', 'broken', 'closed'] as const) {
      status = { state };
      statusChanged.fire(status);
      expect(view.state()).toMatchObject({ busy: true, executing: ['starting', 'running', 'cancelling'].includes(state) });
    }
    expect(changes.map((change) => change.state.executing)).toEqual([true, false]);
    lifecycle.removeAgent('child-example');
    status = { state: 'running' };
    statusChanged.fire(status);
    expect(view.state().executing).toBe(false);
  });

  it('keeps failed saving pending without reporting execution and observes recovery directly', () => {
    const changed = disposables.add(new Emitter<void>());
    let failure: { executionOutcome: 'completed'; message: string } | undefined;
    lifecycle.addAgent('saved-child', new Map<unknown, unknown>([
      [IAgentExecutionService, { status: () => ({ state: 'running' }) }],
      [IAgentLoopService, { status: () => ({ state: 'running', finalizing: true, persistenceFailure: failure }), onDidChangePersistence: changed.event }],
    ]));
    const { view } = viewWithChanges();
    expect(view.state()).toMatchObject({ busy: true, executing: true });
    failure = { executionOutcome: 'completed', message: 'save failed' };
    changed.fire();
    expect(view.state()).toMatchObject({ busy: true, executing: false });
    failure = undefined;
    changed.fire();
    expect(view.state()).toMatchObject({ busy: true, executing: true });
  });

  it('keeps a paused turn busy without reporting execution', () => {
    const main = lifecycle.addAgent(MAIN_AGENT_ID, new Map<unknown, unknown>([
      [IAgentExecutionService, { status: () => ({ state: 'running' }) }],
      [IAgentLoopService, { status: () => ({ state: 'running', executionPaused: true }) }],
    ]));
    const { view } = viewWithChanges();
    main.activity = turnActive(1);
    main.emitActivity();
    expect(view.state()).toMatchObject({ busy: true, mainTurnActive: true, executing: false });
  });

  it('counts finite process and media work but not resident services or questions as execution', async () => {
    let kind = 'process';
    let lifetime = 'finite';
    const main = lifecycle.addAgent(MAIN_AGENT_ID, new Map<unknown, unknown>([
      [IAgentTaskService, { hasUnfinishedWork: () => true, list: () => [{ kind, lifetime, status: 'running' }] }],
    ]));
    const { view } = viewWithChanges();
    expect(view.state()).toMatchObject({ busy: true, executing: true });
    for (const [nextKind, nextLifetime, executing] of [['media', 'finite', true], ['process', 'service', false], ['question', 'finite', false]] as const) {
      kind = nextKind;
      lifetime = nextLifetime;
      main.bus.publish(new GoalUpdated({ snapshot: null }));
      await Promise.resolve();
      expect(view.state()).toMatchObject({ busy: true, executing });
    }
  });

  it('keeps cleanup pending busy, excludes it from execution, and clears it after confirmed cleanup', () => {
    const changed = disposables.add(new Emitter<void>());
    let cleanupPending = false;
    let running = true;
    lifecycle.addAgent('completed-child', new Map<unknown, unknown>([
      [IAgentTaskService, {
        list: () => running ? [{ kind: 'process', status: 'running', lifetime: 'finite', exitCode: 0, cleanupPending }] : [],
        hasUnfinishedWork: () => running,
        onDidChangeWork: changed.event,
      }],
      [IAgentLoopService, { status: () => ({ state: 'idle', finalizing: false }) }],
    ]));
    const { view, changes } = viewWithChanges();
    expect(view.state()).toMatchObject({ busy: true, executing: true, cleanupPending: undefined });
    cleanupPending = true;
    changed.fire();
    expect(view.state()).toMatchObject({ busy: true, executing: false, cleanupPending: true, mainTurnActive: false });
    const other = lifecycle.addAgent('working-child');
    other.activity = turnActive(1);
    other.emitActivity();
    expect(view.state()).toMatchObject({ busy: true, executing: true, cleanupPending: true });
    lifecycle.removeAgent('working-child');
    running = false;
    changed.fire();
    expect(view.state()).toMatchObject({ busy: false, executing: false, cleanupPending: undefined });
    expect(changes.at(-1)?.state.cleanupPending).toBeUndefined();
  });

  it('keeps the inbox busy through finite result delivery, goal turn gaps and loop finalization, not resident services', async () => {
    let unfinished = true;
    const loop = { state: 'idle', finalizing: false, hasPendingRequests: false, pendingTurnIds: [] };
    const main = lifecycle.addAgent(MAIN_AGENT_ID, new Map<unknown, unknown>([
      [IAgentTaskService, { hasUnfinishedWork: () => unfinished, list: () => [] }],
      [IAgentLoopService, { status: () => loop, settled: async () => {} }],
    ]));
    main.state.contributeState(goalKey);
    const { view, changes } = viewWithChanges();
    main.activity = turnEnded(1, 'completed');
    main.emitActivity();
    expect(view.state()).toMatchObject({ busy: true, mainTurnActive: false });
    unfinished = false;
    main.state.set(goalKey, { goalId: 'goal-example', objective: 'Finish the work', status: 'active',
      followUpTiming: 'subagents_done', controlRevision: 1, turnsUsed: 1, tokensUsed: 0, wallClockMs: 0, budgetLimits: {} });
    main.bus.publish(new GoalUpdated({ snapshot: null }));
    await Promise.resolve();
    expect(view.state().busy).toBe(true);
    main.state.set(goalKey, null);
    loop.finalizing = true;
    main.bus.publish(new GoalUpdated({ snapshot: null }));
    await Promise.resolve();
    expect(view.state().busy).toBe(true);
    loop.finalizing = false;
    main.activity = { ...main.activity, background: [{ kind: 'process', id: 'resident-service', since: 0 }] };
    main.emitActivity();
    expect(view.state().busy).toBe(false);
    expect(changes.filter((change) => !change.state.busy)).toHaveLength(1);
  });

  it('coalesces a task and step burst across 900 live agents without rescanning the roster', async () => {
    const taskReads = vi.fn(() => false);
    const taskList = vi.fn(() => []);
    const handles = Array.from({ length: 900 }, (_, index) => lifecycle.addAgent(`burst-${index}`, new Map([
      [IAgentTaskService, { hasUnfinishedWork: taskReads, list: taskList }],
    ])));
    const { view } = viewWithChanges();
    await Promise.resolve();
    const roster = vi.spyOn(lifecycle, 'list');
    const aggregates = vi.spyOn(SessionActivityView.prototype as unknown as { aggregate(): unknown }, 'aggregate');
    taskReads.mockClear();
    taskList.mockClear();
    const started = performance.now();
    for (const handle of handles) {
      handle.bus.publish(new TurnStepStarted({ turnId: 1, step: 1 }));
      handle.bus.publish(new TaskRestorationSettled({}));
    }
    await Promise.resolve();
    const elapsed = performance.now() - started;
    console.log(JSON.stringify({ agents: 900, events: 1800, rosterScans: roster.mock.calls.length,
      aggregates: aggregates.mock.calls.length, taskReads: taskReads.mock.calls.length, taskLists: taskList.mock.calls.length, elapsedMs: elapsed }));
    expect(view.state().busy).toBe(false);
    expect(roster).not.toHaveBeenCalled();
    expect(aggregates).toHaveBeenCalledTimes(1);
    expect(taskReads).toHaveBeenCalledTimes(900);
    expect(taskList).toHaveBeenCalledTimes(900);
    aggregates.mockRestore();
  });

  it('refreshes only the dirty agent before a read and ignores its queued invalidation after removal', async () => {
    const changed = disposables.add(new Emitter<void>());
    let unfinished = false;
    const tasks = { hasUnfinishedWork: vi.fn(() => unfinished), list: vi.fn(() => []), onDidChangeWork: changed.event };
    lifecycle.addAgent('delivery', new Map([[IAgentTaskService, tasks]]));
    const { view } = viewWithChanges();
    const roster = vi.spyOn(lifecycle, 'list');
    tasks.hasUnfinishedWork.mockClear();
    unfinished = true;
    for (let event = 0; event < 100; event++) changed.fire();
    expect(view.state().busy).toBe(true);
    expect(tasks.hasUnfinishedWork).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(tasks.hasUnfinishedWork).toHaveBeenCalledTimes(1);
    unfinished = false;
    changed.fire();
    expect(view.state().busy).toBe(false);
    unfinished = true;
    changed.fire();
    lifecycle.removeAgent('delivery');
    await Promise.resolve();
    expect(view.state().busy).toBe(false);
    expect(roster).not.toHaveBeenCalled();
  });
});
