import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  IAgentExecutionService,
  IAgentLifecycleService,
  IAgentPromptService,
  IAgentStateService,
  IAgentTaskService,
  IEventService,
  ISessionManager,
  ISessionMetadata,
  MAIN_AGENT_ID,
  type Scope,
} from '@kiki/agent-core-v2';
import { turnKey } from '@kiki/agent-core-v2/agent/loop/turnOps';
import {
  currentRuntimeBootId,
  setRuntimeBootIdForTesting,
} from '@kiki/agent-core-v2/session/sessionActivity/sessionOutcomeMirrorService';

import { registerSessionRecoverRoute, toWireInterruptedWork } from '../src/routes/sessionRecover';

describe('toWireInterruptedWork', () => {
  it('suppresses interrupted_work while session is live busy', () => {
    const result = toWireInterruptedWork(
      {
        updatedAt: 1_700_000_000_000,
        activeRunBootId: 'previous-boot-id',
        interruptedWork: {
          interruptedAt: 1_700_000_000_000,
          mainInterrupted: true,
          lostTasks: 2,
        },
      },
      true,
    );
    expect(result).toBeUndefined();
  });

  it('synthesizes cold interrupted_work in O(1) when activeRunBootId belongs to a previous process boot', () => {
    const prev = setRuntimeBootIdForTesting('boot-new');
    try {
      expect(currentRuntimeBootId()).toBe('boot-new');
      const stale = toWireInterruptedWork(
        { updatedAt: 1_700_000_000_000, activeRunBootId: 'boot-old' },
        false,
      );
      expect(stale).toEqual({
        interrupted_at: new Date(1_700_000_000_000).toISOString(),
        main_interrupted: true,
      });

      const current = toWireInterruptedWork(
        { updatedAt: 1_700_000_000_000, activeRunBootId: 'boot-new' },
        false,
      );
      expect(current).toBeUndefined();
    } finally {
      setRuntimeBootIdForTesting(prev);
    }
  });

  it('projects persisted interruptedWork targets onto wire snake_case schema', () => {
    const wire = toWireInterruptedWork(
      {
        updatedAt: 1_700_000_000_000,
        interruptedWork: {
          interruptedAt: 1_700_000_001_000,
          mainInterrupted: true,
          lostTasks: 3,
          interruptedBranches: 1,
          targets: [
            { agentId: 'main', kind: 'main', reason: 'recovery' },
            { agentId: 'branch-1', label: 'Refactor', kind: 'branch', reason: 'branch_interrupted', lostTasks: 2 },
          ],
        },
      },
      false,
    );
    expect(wire).toEqual({
      interrupted_at: new Date(1_700_000_001_000).toISOString(),
      main_interrupted: true,
      lost_tasks: 3,
      interrupted_branches: 1,
      targets: [
        { agent_id: 'main', label: undefined, kind: 'main', reason: 'recovery', lost_tasks: undefined },
        { agent_id: 'branch-1', label: 'Refactor', kind: 'branch', reason: 'branch_interrupted', lost_tasks: 2 },
      ],
    });
  });
});

describe('POST /sessions/:session_id/recover', () => {
  function setupRoute(options: {
    readonly executionState?: 'idle' | 'running';
    readonly unfinishedTurn?: boolean;
    readonly lostTask?: boolean;
    readonly lastRecoveredAt?: number;
    readonly enqueueDelayMs?: number;
    readonly branchUnfinishedTurn?: boolean;
    readonly recoveryHold?: { readonly reason: 'recovery'; readonly count: number };
    readonly pendingPrompts?: readonly { readonly id: string; readonly deliveryReason?: 'normal' | 'external_retry' | 'interrupted_turn' }[];
    readonly branchRecoveryHold?: { readonly reason: 'recovery'; readonly count: number };
    readonly completionState?: 'completed' | 'failed' | 'cancelled';
    readonly deferCompletion?: boolean;
  }) {
    const enqueued: unknown[] = [];
    const branchEnqueued: unknown[] = [];
    const metadataPatches: unknown[] = [];
    const publishedEvents: unknown[] = [];
    const resumedQueues: number[] = [];
    const branchResumedQueues: number[] = [];
    const releasedCohorts: number[] = [];
    const branchReleasedCohorts: number[] = [];
    const moved: Array<{ id: string; index: number }> = [];
    let resolveCompletion: ((result: { state: 'completed' | 'failed' | 'cancelled' }) => void) | undefined;
    let currentMeta: Record<string, unknown> = {
      id: 'session-1',
      createdAt: 1,
      updatedAt: 2,
      archived: false,
      agents: {
        [MAIN_AGENT_ID]: { type: 'main' },
        'child-1': { type: 'sub', displayName: 'Worker' },
        ...(options.branchUnfinishedTurn
          ? {
              'branch-1': {
                type: 'sub',
                displayName: 'Side Branch',
                labels: { branch: 'true' },
              },
            }
          : {}),
      },
      ...(options.branchUnfinishedTurn ? { activeRunBootId: 'previous-boot', activeRunAgentIds: ['branch-1'] } : {}),
      ...(options.lastRecoveredAt !== undefined ? { lastRecoveredAt: options.lastRecoveredAt } : {}),
    };

    const agentServices = new Map<unknown, unknown>([
      [
        IAgentExecutionService,
        { status: () => ({ state: options.executionState ?? 'idle' }) },
      ],
      [
        IAgentPromptService,
        {
          list: () => ({
            active: undefined,
            launching: undefined,
            pending: (options.pendingPrompts ?? []).map((item) => ({ ...item })),
            hold: options.recoveryHold,
          }),
          resumeRecoveredQueue: () => { resumedQueues.push(1); },
          releaseInterruptedCohort: () => {
            releasedCohorts.push(1);
            return (options.pendingPrompts ?? []).filter((item) => item.deliveryReason === 'interrupted_turn').length;
          },
          move: (id: string, index: number) => {
            moved.push({ id, index });
            return { ok: true };
          },
          enqueue: async (input: unknown) => {
            if (options.enqueueDelayMs !== undefined) {
              await new Promise((resolve) => setTimeout(resolve, options.enqueueDelayMs));
            }
            enqueued.push(input);
            const id = `prompt-recovery-${enqueued.length}`;
            const completion = options.deferCompletion
              ? new Promise<{ state: 'completed' | 'failed' | 'cancelled' }>((resolve) => {
                  resolveCompletion = resolve;
                })
              : Promise.resolve({ state: options.completionState ?? 'completed' });
            return { id, status: 'running', completion };
          },
        },
      ],
      [
        IAgentStateService,
        {
          has: (key: unknown) => key === turnKey,
          get: () => ({
            nextTurnId: 2,
            cancelledTurnIds: [],
            heldCancelledTurns: {},
            anchorTurnIds: [1],
            activeTurnIds: options.unfinishedTurn ? [1] : [],
            lastEnded: options.unfinishedTurn ? undefined : { turnId: 1, reason: 'completed' },
          }),
        },
      ],
      [
        IAgentTaskService,
        {
          resumeRestoration: async () => {},
          list: () =>
            options.lostTask
              ? [
                  {
                    taskId: 'task-lost-1',
                    kind: 'agent',
                    agentId: 'child-1',
                    status: 'lost',
                    description: 'Interrupted worker',
                    startedAt: 100,
                    endedAt: 200,
                  },
                ]
              : [],
        },
      ],
    ]);
    const mainHandle = {
      id: MAIN_AGENT_ID,
      accessor: { get: (id: unknown) => agentServices.get(id) },
    };
    const branchServices = new Map<unknown, unknown>([
      [IAgentExecutionService, { status: () => ({ state: 'idle' }) }],
      [
        IAgentPromptService,
        {
          list: () => ({
            active: undefined,
            launching: undefined,
            pending: [],
            hold: options.branchRecoveryHold,
          }),
          resumeRecoveredQueue: () => { branchResumedQueues.push(1); },
          releaseInterruptedCohort: () => {
            branchReleasedCohorts.push(1);
            return 0;
          },
          move: () => ({ ok: true }),
          enqueue: async (input: unknown) => {
            branchEnqueued.push(input);
            return {
              id: `branch-prompt-recovery-${branchEnqueued.length}`,
              status: 'running',
              completion: Promise.resolve({ state: 'completed' }),
            };
          },
        },
      ],
      [
        IAgentStateService,
        {
          has: (key: unknown) => key === turnKey,
          get: () => ({
            nextTurnId: 2,
            cancelledTurnIds: [],
            heldCancelledTurns: {},
            anchorTurnIds: [1],
            activeTurnIds: options.branchUnfinishedTurn ? [1] : [],
            lastEnded: options.branchUnfinishedTurn ? undefined : { turnId: 1, reason: 'completed' },
          }),
        },
      ],
      [IAgentTaskService, { resumeRestoration: async () => {}, list: () => [] }],
    ]);
    const branchHandle = {
      id: 'branch-1',
      accessor: { get: (id: unknown) => branchServices.get(id) },
    };
    const handles = new Map<string, { id: string; accessor: { get: (id: unknown) => unknown } }>([
      [MAIN_AGENT_ID, mainHandle],
      ...(options.branchUnfinishedTurn ? [['branch-1', branchHandle] as const] : []),
    ]);
    const sessionServices = new Map<unknown, unknown>([
      [
        IAgentLifecycleService,
        {
          get: (id: string) => handles.get(id),
          create: async (opts?: { agentId?: string }) => {
            const targetId = opts?.agentId ?? MAIN_AGENT_ID;
            if (targetId === 'branch-1' && options.branchUnfinishedTurn) {
              handles.set('branch-1', branchHandle);
              return branchHandle;
            }
            return mainHandle;
          },
          list: () => [...handles.values()],
        },
      ],
      [
        ISessionMetadata,
        {
          read: async () => currentMeta,
          update: async (patch: Record<string, unknown>) => {
            metadataPatches.push(patch);
            currentMeta = { ...currentMeta, ...patch };
          },
        },
      ],
    ]);
    const sessionHandle = {
      accessor: { get: (id: unknown) => sessionServices.get(id) },
    };
    const coreServices = new Map<unknown, unknown>([
      [
        ISessionManager,
        {
          get: () => sessionHandle,
          acquire: async () => ({ handle: sessionHandle, dispose: async () => {} }),
        },
      ],
      [
        IEventService,
        { publish: (event: unknown) => publishedEvents.push(event) },
      ],
    ]);
    const core = { accessor: { get: (id: unknown) => coreServices.get(id) } } as unknown as Scope;

    const app = Fastify();
    registerSessionRecoverRoute(app, core);
    return {
      invoke: async (body: Record<string, unknown> = {}) => {
        const res = await app.inject({
          method: 'POST',
          url: '/sessions/session-1/recover',
          payload: body,
        });
        return res.json<{ code: number; data: Record<string, unknown> }>();
      },
      enqueued,
      branchEnqueued,
      metadataPatches,
      publishedEvents,
      resumedQueues,
      branchResumedQueues,
      releasedCohorts,
      branchReleasedCohorts,
      moved,
      settleRecovery: (state: 'completed' | 'failed' | 'cancelled') => {
        resolveCompletion?.({ state });
      },
    };
  }

  it('recovers an unfinished turn and lost child task via system_trigger without duplicating user prompts', async () => {
    const harness = setupRoute({ unfinishedTurn: true, lostTask: true });
    const res = await harness.invoke({});
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({
      session_id: 'session-1',
      agent_id: 'main',
      status: 'recovered',
      prompt_id: 'prompt-recovery-1',
    });
    expect(harness.enqueued).toHaveLength(1);
    const enqueued = harness.enqueued[0] as {
      waitForLaunch: boolean;
      message: { origin: { kind: string; name: string }; content: Array<{ text: string }> };
    };
    expect(enqueued.waitForLaunch).toBe(false);
    expect(enqueued.message.origin).toEqual({ kind: 'system_trigger', name: 'interruption_recovery' });
    expect(enqueued.message.content[0]?.text).toContain('<system-reminder>');
    expect(enqueued.message.content[0]?.text).toContain('task-lost-1');
    expect(harness.metadataPatches).toContainEqual(expect.objectContaining({ interruptedWork: undefined }));
    expect(harness.publishedEvents.length).toBe(1);
  });

  it('returns already_running idempotently when the target agent is active', async () => {
    const harness = setupRoute({ executionState: 'running', unfinishedTurn: true });
    const res = await harness.invoke({});
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({ status: 'already_running', recovered_targets: [] });
    expect(harness.enqueued).toHaveLength(0);
  });

  it('returns nothing_to_recover when there are no unfinished turns, lost tasks, or stale markers', async () => {
    const harness = setupRoute({ unfinishedTurn: false, lostTask: false });
    const res = await harness.invoke({});
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({ status: 'nothing_to_recover', recovered_targets: [] });
    expect(harness.enqueued).toHaveLength(0);
  });

  it('serializes concurrent recover calls for the same target so only one reminder is enqueued', async () => {
    const harness = setupRoute({ unfinishedTurn: true, lostTask: true, enqueueDelayMs: 25 });
    const [first, second] = await Promise.all([harness.invoke({}), harness.invoke({})]);
    expect([first.data['status'], second.data['status']].toSorted()).toEqual(['already_running', 'recovered']);
    expect(harness.enqueued).toHaveLength(1);
  });

  it('does not re-trigger recovery for historical lost tasks already acknowledged by a previous recover', async () => {
    const harness = setupRoute({ unfinishedTurn: false, lostTask: true });
    const first = await harness.invoke({});
    expect(first.data['status']).toBe('recovered');
    expect(harness.enqueued).toHaveLength(1);

    const second = await harness.invoke({});
    expect(second.data).toMatchObject({ status: 'nothing_to_recover', recovered_targets: [] });
    expect(harness.enqueued).toHaveLength(1);
  });

  it('ignores historical lost tasks predating lastRecoveredAt watermark', async () => {
    const harness = setupRoute({ unfinishedTurn: false, lostTask: true, lastRecoveredAt: 500 });
    const res = await harness.invoke({});
    expect(res.data).toMatchObject({ status: 'nothing_to_recover', recovered_targets: [] });
    expect(harness.enqueued).toHaveLength(0);
  });

  it('wakes an interrupted unsealed branch directly when main is idle with no lost tasks', async () => {
    const harness = setupRoute({ unfinishedTurn: false, lostTask: false, branchUnfinishedTurn: true });
    const res = await harness.invoke({});
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({
      session_id: 'session-1',
      agent_id: 'main',
      status: 'recovered',
      prompt_id: 'branch-prompt-recovery-1',
      recovered_targets: [
        expect.objectContaining({
          agent_id: 'branch-1',
          kind: 'branch',
          reason: 'branch_interrupted',
        }),
      ],
    });
    expect(harness.enqueued).toHaveLength(0);
    expect(harness.branchEnqueued).toHaveLength(1);
  });

  it('enqueues interruption recovery ahead of an interrupted_turn cohort and releases the cohort only on completed recovery', async () => {
    const harness = setupRoute({
      unfinishedTurn: true,
      lostTask: true,
      pendingPrompts: [
        { id: 'prompt-cohort-1', deliveryReason: 'interrupted_turn' },
        { id: 'prompt-ext-1', deliveryReason: 'external_retry' },
      ],
      deferCompletion: true,
    });
    const res = await harness.invoke({});
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({
      session_id: 'session-1',
      agent_id: 'main',
      status: 'recovered',
      prompt_id: 'prompt-recovery-1',
    });
    expect(harness.enqueued).toHaveLength(1);
    expect(harness.releasedCohorts).toHaveLength(0);
    expect(harness.resumedQueues).toHaveLength(0);
    expect(harness.metadataPatches).toContainEqual(expect.objectContaining({ interruptedWork: undefined }));

    harness.settleRecovery('completed');
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.releasedCohorts).toHaveLength(1);
  });

  it('retains the interrupted_turn cohort when recovery fails or is cancelled', async () => {
    for (const outcome of ['failed', 'cancelled'] as const) {
      const harness = setupRoute({
        unfinishedTurn: true,
        pendingPrompts: [{ id: 'prompt-cohort-1', deliveryReason: 'interrupted_turn' }],
        completionState: outcome,
      });
      const res = await harness.invoke({});
      expect(res.code).toBe(0);
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.releasedCohorts).toHaveLength(0);
    }
  });

  it('releases an interrupted_turn cohort directly when no unfinished turn or lost task remains', async () => {
    const harness = setupRoute({
      unfinishedTurn: false,
      lostTask: false,
      pendingPrompts: [{ id: 'prompt-cohort-1', deliveryReason: 'interrupted_turn' }],
    });
    const res = await harness.invoke({});
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({ status: 'recovered' });
    expect(harness.releasedCohorts).toHaveLength(1);
    expect(harness.enqueued).toHaveLength(0);
  });

  it('releases a model-switch-only recoveryHold without injecting a spurious interruption_recovery prompt', async () => {
    const harness = setupRoute({
      unfinishedTurn: false,
      lostTask: false,
      recoveryHold: { reason: 'recovery', count: 1 },
      pendingPrompts: [],
    });
    const res = await harness.invoke({});
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({ status: 'recovered' });
    expect(harness.resumedQueues).toHaveLength(1);
    expect(harness.enqueued).toHaveLength(0);
  });
});
