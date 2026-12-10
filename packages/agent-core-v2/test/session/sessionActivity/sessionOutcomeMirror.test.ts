import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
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
import type { Event2, Event2Class } from '#/app/event/event2';
import { AgentActivityUpdated } from '#/agent/activityView/activityView';
import { TurnStarted } from '#/agent/loop/turnEvents';
import { TurnEnded, turnKey, type TurnModelState } from '#/agent/loop/turnOps';
import { ContextUndone } from '#/agent/undo/undoService';
import { IAgentStateService } from '#/agent/state/agentState';
import { IEventDispatcher } from '#/state/eventDispatcher';
import type { SessionMeta } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import {
  IAgentLifecycleService,
  MAIN_AGENT_ID,
} from '#/session/agentLifecycle/agentLifecycle';
import { ISessionActivityView, type SessionActivityChangedEvent } from '#/session/sessionActivity/sessionActivity';
import { ISessionOutcomeMirror } from '#/session/sessionActivity/sessionOutcomeMirror';
import { SessionOutcomeMirror } from '#/session/sessionActivity/sessionOutcomeMirrorService';

class FakeBus {
  private readonly handlers = new Map<string, Array<(e: Event2) => void>>();

  publish(event: Event2): void {
    for (const h of this.handlers.get(event.type) ?? []) h(event);
  }

  subscribe(typeOrClass: unknown, handler?: unknown) {
    const type =
      typeof typeOrClass === 'string' ? typeOrClass : (typeOrClass as Event2Class).type;
    const list = this.handlers.get(type) ?? [];
    const fn = handler as (e: Event2) => void;
    list.push(fn);
    this.handlers.set(type, list);
    return { dispose: () => this.handlers.set(type, list.filter((h) => h !== fn)) };
  }
}

class FakeAgentLifecycle implements IAgentLifecycleService {
  declare readonly _serviceBrand: undefined;
  readonly bus = new FakeBus();
  readonly restoreHooks: Array<(ctx: undefined, next: () => Promise<void>) => Promise<void>> = [];
  lastEnded: TurnModelState['lastEnded'];
  private readonly createEmitter = new Emitter<IAgentScopeHandle>();
  private readonly disposeEmitter = new Emitter<string>();
  readonly onWillCreate = Event.None as Event<IAgentScopeHandle>;
  readonly onDidCreate = this.createEmitter.event;
  readonly onDidDispose = this.disposeEmitter.event;
  private mainPresent = false;
  private readonly dispatcher = {
    hooks: {
      onDidRestore: {
        register: (_id: string, fn: (ctx: undefined, next: () => Promise<void>) => Promise<void>) => {
          this.restoreHooks.push(fn);
          return { dispose: () => {} };
        },
      },
    },
  };
  private readonly agentStates = {
    has: (key: unknown) => key === turnKey,
    get: (key: unknown) =>
      key === turnKey
        ? { nextTurnId: 1, cancelledTurnIds: [], anchorTurnIds: [], lastEnded: this.lastEnded }
        : undefined,
  };

  private readonly mainHandle = {
    id: MAIN_AGENT_ID,
    accessor: {
      get: (token: unknown) =>
        token === IEventBus
          ? this.bus
          : token === IEventDispatcher
            ? this.dispatcher
            : token === IAgentStateService
              ? this.agentStates
              : undefined,
    },
  } as unknown as IAgentScopeHandle;

  get(agentId: string): IAgentScopeHandle | undefined {
    return agentId === MAIN_AGENT_ID && this.mainPresent ? this.mainHandle : undefined;
  }

  list(): readonly IAgentScopeHandle[] {
    return this.mainPresent ? [this.mainHandle] : [];
  }

  addMain(): void {
    this.mainPresent = true;
    this.createEmitter.fire(this.mainHandle);
  }

  removeMain(): void {
    this.mainPresent = false;
    this.disposeEmitter.fire(MAIN_AGENT_ID);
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

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('SessionOutcomeMirror (Session scope)', () => {
  let disposables: DisposableStore;
  let host: ScopedTestHost;
  let session: Scope;
  let lifecycle: FakeAgentLifecycle;
  let writes: (SessionMeta['lastTurnReason'])[];
  let touches: boolean[];
  let failNextWrite: boolean;

  beforeEach(() => {
    _clearScopedRegistryForTests();
    registerScopedService(LifecycleScope.Session, IAgentLifecycleService, FakeAgentLifecycle, ScopeActivation.OnDemand, 'agentLifecycle');
    registerScopedService(LifecycleScope.Session, ISessionOutcomeMirror, SessionOutcomeMirror, ScopeActivation.OnScopeCreated, 'sessionActivity');

    writes = [];
    touches = [];
    failNextWrite = false;
    const metadata = {
      read: async () => ({ lastTurnReason: writes.at(-1) }) as SessionMeta,
      getAgentExecutor: async () => undefined,
      update: async (
        patch: { lastTurnReason?: SessionMeta['lastTurnReason'] },
        uopts?: { touchUpdatedAt?: boolean },
      ) => {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error('write failed');
        }
        writes.push(patch.lastTurnReason);
        touches.push(uopts?.touchUpdatedAt !== false);
      },
    };

    disposables = new DisposableStore();
    host = createScopedTestHost();
    session = host.child(LifecycleScope.Session, 'session-a', [
      stubPair(ISessionMetadata, metadata as unknown as ISessionMetadata),
    ]);
    lifecycle = session.accessor.get(IAgentLifecycleService) as unknown as FakeAgentLifecycle;
    session.accessor.get(ISessionOutcomeMirror);
  });

  afterEach(async () => {
    await disposables.dispose();
    await host.dispose();
  });

  const started = (turnId = 1) =>
    lifecycle.bus.publish(new TurnStarted({ turnId, origin: { kind: 'user' } }));
  const ended = (reason: TurnEnded['reason'], interruptReason?: TurnEnded['interruptReason'], turnId = 1) =>
    lifecycle.bus.publish(new TurnEnded({ turnId, reason, interruptReason }));
  const activityBackfill = (turnId: number, reason: TurnEnded['reason']) =>
    lifecycle.bus.publish(
      new AgentActivityUpdated({
        lifecycle: 'ready',
        background: [],
        lastTurn: { turnId, reason, at: 0 },
      }),
    );

  it('persists completed/failed/user-cancelled, never programmatic aborts', async () => {
    lifecycle.addMain();
    await tick();
    ended('completed');
    ended('failed');
    ended('blocked');
    ended('cancelled', 'user_cancelled');
    ended('cancelled', 'aborted');
    expect(writes).toEqual(['completed', 'failed', 'cancelled']);
  });

  it('clears the stored outcome when a new turn starts', async () => {
    lifecycle.addMain();
    await tick();
    ended('failed');
    expect(writes).toEqual(['failed']);
    started();
    expect(writes).toEqual(['failed', undefined]);
    started();
    expect(writes).toEqual(['failed', undefined]);
  });

  it('retries the write when a persist fails', async () => {
    lifecycle.addMain();
    await tick();
    failNextWrite = true;
    ended('failed');
    await tick();
    ended('failed');
    expect(writes).toEqual(['failed']);
  });

  it('dedupes against the durable value adopted at startup', async () => {
    lifecycle.addMain();
    await tick();
    ended('failed');
    expect(writes).toEqual(['failed']);
    const second = host.child(LifecycleScope.Session, 'session-b', [
      stubPair(ISessionMetadata, {
        read: async () => ({ lastTurnReason: 'failed' }) as SessionMeta,
        getAgentExecutor: async () => undefined,
        update: async (patch: { lastTurnReason?: SessionMeta['lastTurnReason'] }) => {
          writes.push(patch.lastTurnReason);
        },
      } as unknown as ISessionMetadata),
    ]);
    const secondLifecycle = second.accessor.get(IAgentLifecycleService) as unknown as FakeAgentLifecycle;
    second.accessor.get(ISessionOutcomeMirror);
    secondLifecycle.addMain();
    await tick();
    secondLifecycle.bus.publish(new TurnEnded({ turnId: 1, reason: 'failed' }));
    expect(writes).toEqual(['failed']);
    secondLifecycle.bus.publish(new TurnEnded({ turnId: 2, reason: 'completed' }));
    expect(writes).toEqual(['failed', 'completed']);
  });

  it('a live turn ending writes with the recency bump, never the backfill channel', async () => {
    lifecycle.addMain();
    await tick();
    started();
    ended('completed');
    activityBackfill(1, 'completed');
    expect(writes).toEqual(['completed']);
    expect(touches).toEqual([true]);
  });

  it('backfills a restored outcome that never got a turn.ended fact', async () => {
    lifecycle.addMain();
    await tick();
    activityBackfill(3, 'failed');
    expect(writes).toEqual(['failed']);
    ended('failed');
    expect(writes).toEqual(['failed']);
  });

  it('backfills a restored cancellation without touching recency', async () => {
    lifecycle.addMain();
    await tick();
    activityBackfill(4, 'cancelled');
    expect(writes).toEqual(['cancelled']);
    expect(touches).toEqual([false]);
  });

  it('does not backfill over a newer persisted outcome', async () => {
    lifecycle.addMain();
    await tick();
    ended('completed');
    activityBackfill(9, 'failed');
    expect(writes).toEqual(['completed']);
  });

  it('clears the persisted outcome when an undo rewinds the turn', async () => {
    lifecycle.addMain();
    await tick();
    ended('cancelled', 'user_cancelled');
    expect(writes).toEqual(['cancelled']);
    lifecycle.bus.publish(new ContextUndone({ turns: 1, fromTurnId: 1 }));
    expect(writes).toEqual(['cancelled', undefined]);
  });

  it('an undo with no stored outcome writes nothing', async () => {
    lifecycle.addMain();
    await tick();
    lifecycle.bus.publish(new ContextUndone({ turns: 1 }));
    expect(writes).toEqual([]);
  });

  it('keeps the persisted outcome when an undo rewinds only a later turn', async () => {
    lifecycle.addMain();
    await tick();
    ended('cancelled', 'user_cancelled', 1);
    expect(writes).toEqual(['cancelled']);
    lifecycle.bus.publish(new ContextUndone({ turns: 1, fromTurnId: 2 }));
    expect(writes).toEqual(['cancelled']);
  });

  it('tracks the narrated turn across equal outcomes for the undo range check', async () => {
    lifecycle.addMain();
    await tick();
    ended('completed', undefined, 1);
    ended('completed', undefined, 2);
    expect(writes).toEqual(['completed']);
    lifecycle.bus.publish(new ContextUndone({ turns: 1, fromTurnId: 2 }));
    expect(writes).toEqual(['completed', undefined]);
  });

  it('clears a stale persisted outcome when the replayed wire has no ended turn', async () => {
    const stale = host.child(LifecycleScope.Session, 'session-stale', [
      stubPair(ISessionMetadata, {
        read: async () => ({ lastTurnReason: 'cancelled' }) as SessionMeta,
        getAgentExecutor: async () => undefined,
        update: async (
          patch: { lastTurnReason?: SessionMeta['lastTurnReason'] },
          uopts?: { touchUpdatedAt?: boolean },
        ) => {
          writes.push(patch.lastTurnReason);
          touches.push(uopts?.touchUpdatedAt !== false);
        },
      } as unknown as ISessionMetadata),
    ]);
    const staleLifecycle = stale.accessor.get(IAgentLifecycleService) as unknown as FakeAgentLifecycle;
    stale.accessor.get(ISessionOutcomeMirror);
    staleLifecycle.addMain();
    await tick();
    expect(writes).toEqual([]);
    for (const hook of staleLifecycle.restoreHooks) await hook(undefined, async () => {});
    expect(writes).toEqual([undefined]);
    expect(touches).toEqual([false]);
  });

  it('keeps the adopted outcome when the replayed wire still has its ended turn', async () => {
    const fresh = host.child(LifecycleScope.Session, 'session-fresh', [
      stubPair(ISessionMetadata, {
        read: async () => ({ lastTurnReason: 'cancelled' }) as SessionMeta,
        getAgentExecutor: async () => undefined,
        update: async (patch: { lastTurnReason?: SessionMeta['lastTurnReason'] }) => {
          writes.push(patch.lastTurnReason);
        },
      } as unknown as ISessionMetadata),
    ]);
    const freshLifecycle = fresh.accessor.get(IAgentLifecycleService) as unknown as FakeAgentLifecycle;
    fresh.accessor.get(ISessionOutcomeMirror);
    freshLifecycle.addMain();
    freshLifecycle.lastEnded = { turnId: 3, reason: 'cancelled', durationMs: 5 };
    await tick();
    for (const hook of freshLifecycle.restoreHooks) await hook(undefined, async () => {});
    expect(writes).toEqual([]);
  });

  it('reattaches when the main agent is disposed and recreated', async () => {
    lifecycle.addMain();
    await tick();
    ended('failed');
    expect(writes).toEqual(['failed']);
    lifecycle.removeMain();
    lifecycle.addMain();
    ended('completed');
    expect(writes).toEqual(['failed', 'completed']);
  });

  it('records pending work without acknowledging interrupted targets', async () => {
    const changes = disposables.add(new Emitter<SessionActivityChangedEvent>());
    const state = { busy: true, executing: false, mainTurnActive: false, pendingInteraction: 'none' } as const;
    const interruptedWork = { interruptedAt: 1, targets: [
      { agentId: 'branch-1', kind: 'branch', reason: 'branch_interrupted' },
      { agentId: 'child-2', kind: 'subagent', reason: 'lost_task' },
    ] } as const;
    const meta: SessionMeta = { id: 'pending-mail', createdAt: 1, updatedAt: 1, archived: false,
      interruptedWork, lastRecoveredAt: 0, recoveredLostTaskIds: ['prior'] };
    const scope = host.child(LifecycleScope.Session, 'pending-mail', [
      stubPair(ISessionActivityView, { _serviceBrand: undefined, state: () => state, onDidChange: changes.event }),
      stubPair(ISessionMetadata, {
        read: async () => meta, snapshot: () => meta,
        update: async (patch: Partial<SessionMeta>) => { Object.assign(meta, patch); },
      } as ISessionMetadata),
    ]);
    scope.accessor.get(ISessionOutcomeMirror);
    await tick();
    changes.fire({ state, cause: 'background' });
    expect(meta).toMatchObject({ activeRunBootId: expect.any(String), interruptedWork, lastRecoveredAt: 0, recoveredLostTaskIds: ['prior'] });
  });

  it('preserves branch-only interruption across restore when main is idle and activeRunBootId is stale', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const branchOnly = host.child(LifecycleScope.Session, 'session-branch-only', [
      stubPair(ISessionMetadata, {
        read: async () => ({
          id: 'session-branch-only',
          createdAt: 1,
          updatedAt: 2,
          archived: false,
          activeRunBootId: 'previous-boot-id',
          activeRunAgentIds: ['branch-1'],
          agents: {
            main: { type: 'main' },
            'branch-1': { type: 'sub', displayName: 'Side Branch', labels: { branch: 'true' } },
          },
        }) as unknown as SessionMeta,
        getAgentExecutor: async () => undefined,
        update: async (patch: Record<string, unknown>) => {
          patches.push(patch);
        },
      } as unknown as ISessionMetadata),
    ]);
    const branchLifecycle = branchOnly.accessor.get(IAgentLifecycleService) as unknown as FakeAgentLifecycle;
    branchOnly.accessor.get(ISessionOutcomeMirror);
    branchLifecycle.addMain();
    await tick();
    for (const hook of branchLifecycle.restoreHooks) await hook(undefined, async () => {});
    expect(patches).toContainEqual(
      expect.objectContaining({
        activeRunBootId: undefined,
        activeRunAgentIds: undefined,
        interruptedWork: expect.objectContaining({
          interruptedBranches: 1,
          targets: [
            expect.objectContaining({
              agentId: 'branch-1',
              kind: 'branch',
              reason: 'branch_interrupted',
            }),
          ],
        }),
      }),
    );
  });
});
