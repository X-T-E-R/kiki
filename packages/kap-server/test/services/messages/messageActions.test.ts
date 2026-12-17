import {
  Error2,
  ErrorCodes,
  IAgentActivityView,
  IAgentExecutionService,
  IAgentFullCompactionService,
  IAgentGoalService,
  IAgentLoopService,
  IAgentProfileService,
  IAgentPromptService,
  IAgentTaskService,
  ISessionHistoryMutationService,
  ISessionInteractionService,
  IWireService,
  MAIN_AGENT_ID,
  type IAgentScopeHandle,
  type ISessionScopeHandle,
} from '@kiki/agent-core-v2';
import { describe, expect, it, vi } from 'vitest';

import { promptExecutionOverridesSchema } from '@kiki/protocol';
import { assertCursor, assertTargetAgentIdle, prepareExecutionOverrides } from '../../../src/services/messages/messageActions';
import {
  quiesceTargetAgentForHistoryMutation,
  setStopActiveWorkTimeoutForTesting,
  targetAgentBusyReason,
} from '../../../src/services/messages/stopActiveWork';
import type { SessionEventBroadcaster } from '../../../src/transport/ws/v1/sessionEventBroadcaster';

interface BusyFixture {
  readonly turn?: boolean;
  readonly activePrompt?: boolean;
  readonly queued?: boolean;
  readonly launching?: boolean;
  readonly background?: boolean;
  readonly compaction?: boolean;
  readonly pending?: boolean;
  readonly pendingAgentId?: string;
}

function fixture(options: BusyFixture): { readonly session: ISessionScopeHandle; readonly agent: IAgentScopeHandle } {
  const agent = {
    id: MAIN_AGENT_ID,
    accessor: {
      get(id: unknown): unknown {
        if (id === IAgentActivityView) {
          return {
            state: () => ({
              lifecycle: 'ready',
              turn: options.turn ? { turnId: 1 } : undefined,
              background: options.background ? [{ kind: 'task', id: 'task_1', since: 1 }] : [],
            }),
          };
        }
        if (id === IAgentPromptService) {
          return {
            list: () => ({
              active: options.activePrompt ? { id: 'prompt_active' } : undefined,
              pending: options.queued ? [{ id: 'prompt_1' }] : [],
              launching: options.launching ? { id: 'prompt_launching' } : undefined,
            }),
          };
        }
        if (id === IAgentFullCompactionService) {
          return { compacting: options.compaction ? {} : null };
        }
        throw new Error('unexpected agent service');
      },
    },
  } as unknown as IAgentScopeHandle;
  const session = {
    id: 'session_test',
    accessor: {
      get(id: unknown): unknown {
        if (id === ISessionInteractionService) {
          return {
            listPending: () => options.pending
              ? [{ id: 'question_1', origin: { agentId: options.pendingAgentId ?? MAIN_AGENT_ID } }]
              : [],
          };
        }
        throw new Error('unexpected session service');
      },
    },
  } as unknown as ISessionScopeHandle;
  return { session, agent };
}

function reasonOf(options: BusyFixture): string | undefined {
  const { session, agent } = fixture(options);
  try {
    assertTargetAgentIdle(session, agent);
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(Error2);
    return (error as Error2).details?.['reason'] as string | undefined;
  }
}

describe('assertTargetAgentIdle', () => {
  it.each([
    [{ turn: true }, 'active_turn'],
    [{ activePrompt: true }, 'active_prompt'],
    [{ pending: true }, 'pending_interaction'],
    [{ compaction: true }, 'compaction'],
  ] as const)('classifies %o as %s', (options, expected) => {
    expect(reasonOf(options)).toBe(expected);
  });

  it('ignores queued prompts, background tasks, and other agents pending interactions', () => {
    expect(reasonOf({})).toBeUndefined();
    expect(reasonOf({ queued: true })).toBeUndefined();
    expect(reasonOf({ background: true })).toBeUndefined();
    expect(reasonOf({ pending: true, pendingAgentId: 'child-1' })).toBeUndefined();
  });

  it('distinguishes launching-only prompts only when includeLaunching is true', () => {
    const { session: pendingSession, agent: pendingAgent } = fixture({ launching: true, pending: true });
    expect(reasonOf({ launching: true, pending: true })).toBe('pending_interaction');
    expect(targetAgentBusyReason(pendingSession, pendingAgent, { includeLaunching: true })).toBe('active_prompt');

    const { session: launchingSession, agent: launchingAgent } = fixture({ launching: true });
    expect(reasonOf({ launching: true })).toBeUndefined();
    expect(targetAgentBusyReason(launchingSession, launchingAgent, { includeLaunching: true })).toBe('active_prompt');
  });
});

describe('assertCursor target-scoped advance', () => {
  function mockBroadcaster(
    currentSeq: number,
    events: ReadonlyArray<{ readonly type: string; readonly payload?: Record<string, unknown> }>,
    resyncRequired: false | 'buffer_overflow' = false,
  ): SessionEventBroadcaster {
    return {
      getCursor: async () => ({ seq: currentSeq, epoch: 'epoch-1' }),
      getBufferedSince: async () => ({
        currentSeq,
        epoch: 'epoch-1',
        resyncRequired,
        events: events.map((event, index) => ({
          seq: index + 2,
          envelope: { type: event.type, payload: event.payload ?? {} },
        })),
      }),
    } as unknown as SessionEventBroadcaster;
  }

  it('allows ordinary busy progress events and other-agent structural events when replay is contiguous', async () => {
    const broadcaster = mockBroadcaster(4, [
      { type: 'turn.started', payload: { agentId: 'main' } },
      { type: 'assistant.delta', payload: { agentId: 'main' } },
      { type: 'event.session.history_rewritten', payload: { agentId: 'branch-1' } },
    ]);
    await expect(assertCursor(broadcaster, 's1', { seq: 1, epoch: 'epoch-1' }, 'main')).resolves.toBeUndefined();
  });

  it.each([
    'event.session.history_rewritten',
    'context.undo',
    'context.undone',
    'context.clear',
    'context.spliced',
    'context.apply_compaction',
    'full_compaction.complete',
    'agent.branch_sealed',
  ])('rejects intervening %s for target agent with session.cursor_mismatch', async (eventType) => {
    const broadcaster = mockBroadcaster(2, [{ type: eventType, payload: { agentId: 'main' } }]);
    await expect(assertCursor(broadcaster, 's1', { seq: 1, epoch: 'epoch-1' }, 'main')).rejects.toMatchObject({
      code: 'session.cursor_mismatch',
    });
  });

  it('rejects evicted or incomplete replay ranges with session.cursor_mismatch when unverified', async () => {
    const evicted = mockBroadcaster(3, [{ type: 'turn.started' }, { type: 'assistant.delta' }], 'buffer_overflow');
    await expect(assertCursor(evicted, 's1', { seq: 1, epoch: 'epoch-1' }, 'main')).rejects.toMatchObject({
      code: 'session.cursor_mismatch',
    });

    const gapped = mockBroadcaster(4, [{ type: 'turn.started' }]);
    await expect(assertCursor(gapped, 's1', { seq: 1, epoch: 'epoch-1' }, 'main')).rejects.toMatchObject({
      code: 'session.cursor_mismatch',
    });
  });
});

describe('quiesceTargetAgentForHistoryMutation deadline enforcement', () => {
  it('releases barriers and acquired lease and throws 40901 cleanup timeout when under-lease validateCursor exceeds the shared deadline', async () => {
    const dispose = vi.fn();
    const acquire = vi.fn(async () => ({ dispose }));
    const promptDispose = vi.fn();
    const taskDispose = vi.fn();
    const compactionDispose = vi.fn();
    const goalComplete = vi.fn();
    const agent = {
      id: MAIN_AGENT_ID,
      accessor: {
        get(id: unknown): unknown {
          if (id === IAgentActivityView) {
            return { state: () => ({ lifecycle: 'ready', turn: undefined, background: [] }) };
          }
          if (id === IAgentPromptService) {
            return {
              list: () => ({ active: undefined, pending: [], launching: undefined, modelSwitches: [] }),
              beginHistoryRewrite: () => ({ dispose: promptDispose }),
            };
          }
          if (id === IAgentFullCompactionService) {
            return {
              compacting: null,
              queuedManualCompaction: false,
              cancel: () => undefined,
              cancelPreparing: () => false,
              suspendQueuedManual: () => ({ dispose: compactionDispose }),
            };
          }
          if (id === IAgentGoalService) {
            return {
              getGoal: () => ({ goal: null }),
              beginHistoryRewrite: () => ({
                markCancellingTurn: () => undefined,
                markCancellingPrompt: () => undefined,
                complete: goalComplete,
              }),
            };
          }
          if (id === IAgentLoopService) {
            return {
              status: () => ({ pendingTurnIds: [] }),
              cancel: () => undefined,
              settled: async () => undefined,
            };
          }
          if (id === IAgentExecutionService) {
            return { cancel: () => undefined, settled: async () => undefined };
          }
          if (id === IAgentTaskService) {
            return {
              list: () => [],
              beginHistoryRewrite: () => ({ dispose: taskDispose }),
            };
          }
          if (id === IWireService) {
            return { flush: async () => undefined };
          }
          throw new Error('unexpected agent service');
        },
      },
    } as unknown as IAgentScopeHandle;
    const session = {
      id: 'session_slow_cursor',
      accessor: {
        get(id: unknown): unknown {
          if (id === ISessionInteractionService) {
            return { listPending: () => [], respond: () => undefined };
          }
          if (id === ISessionHistoryMutationService) {
            return { acquire };
          }
          throw new Error('unexpected session service');
        },
      },
    } as unknown as ISessionScopeHandle;

    let releaseSlowCursor!: () => void;
    const slowCursor = new Promise<void>((resolve) => { releaseSlowCursor = resolve; });
    let validateCalls = 0;
    const validateCursor = vi.fn(() => {
      validateCalls += 1;
      if (validateCalls === 3) return slowCursor;
      return Promise.resolve();
    });

    const previousTimeout = setStopActiveWorkTimeoutForTesting(70);
    try {
      await expect(
        quiesceTargetAgentForHistoryMutation(session, agent, { validateCursor }),
      ).rejects.toMatchObject({
        code: ErrorCodes.SESSION_BUSY,
        details: { reason: 'active_turn', cleanup: true },
      });
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(promptDispose).toHaveBeenCalledTimes(1);
      expect(taskDispose).toHaveBeenCalledTimes(1);
      expect(compactionDispose).toHaveBeenCalledTimes(1);
      expect(goalComplete).toHaveBeenCalledWith({ evaluateScheduling: true });
      expect(validateCalls).toBe(3);
    } finally {
      setStopActiveWorkTimeoutForTesting(previousTimeout);
      releaseSlowCursor();
    }
  });
});

function overrideAgent(executorId = 'native') {
  const calls = {
    prepare: [] as Array<{ model: string; thinking: string | undefined }>,
    validate: [] as Array<{ modelAlias?: string; thinkingEffort?: string }>,
  };
  const agent = {
    accessor: {
      get(id: unknown): unknown {
        if (id !== IAgentProfileService) throw new Error('unexpected agent service');
        return {
          data: () => ({ executorId, modelAlias: 'raw', profileName: 'agent', thinkingLevel: 'high' }),
          prepareModelSwitchBinding: async (model: string, thinking?: string) => {
            calls.prepare.push({ model, thinking });
            return { assertCurrent: () => undefined };
          },
          validateBinding: (binding: { modelAlias?: string; thinkingEffort?: string }) => {
            calls.validate.push(binding);
            return { ok: true as const, binding };
          },
        };
      },
    },
  } as unknown as IAgentScopeHandle;
  return { agent, calls };
}

describe('prepareExecutionOverrides thinking null', () => {
  it('rejects an empty queued effort and keeps an explicit null', () => {
    expect(promptExecutionOverridesSchema.safeParse({ thinking: '' }).success).toBe(false);
    expect(promptExecutionOverridesSchema.parse({ thinking: null }).thinking).toBeNull();
    expect(promptExecutionOverridesSchema.parse({}).thinking).toBeUndefined();
  });

  it('carries null without preparing a model switch or keeping the old effort', async () => {
    const { agent, calls } = overrideAgent();
    const execution = await prepareExecutionOverrides(agent, { thinking: null });
    expect(execution?.thinking).toBeNull();
    expect(calls.prepare).toEqual([]);
    expect(calls.validate).toEqual([]);
  });

  it('omits a preserved effort instead of sending null or an empty string', async () => {
    const { agent, calls } = overrideAgent();
    expect(await prepareExecutionOverrides(agent, {})).toBeUndefined();
    expect(calls.prepare).toEqual([]);
  });

  it('prepares a real model change with only a concrete effort', async () => {
    const { agent, calls } = overrideAgent();
    const execution = await prepareExecutionOverrides(agent, { model: 'axon/gpt-6.1-sol', thinking: 'xhigh' });
    expect(calls.prepare).toEqual([{ model: 'axon/gpt-6.1-sol', thinking: 'xhigh' }]);
    expect(execution?.thinking).toBe('xhigh');
  });

  it('validates a model change beside a null clear without passing null as the effort', async () => {
    const { agent, calls } = overrideAgent();
    const execution = await prepareExecutionOverrides(agent, { model: 'axon/gpt-6.1-sol', thinking: null });
    expect(calls.prepare).toEqual([{ model: 'axon/gpt-6.1-sol', thinking: undefined }]);
    expect(calls.prepare[0]?.thinking).not.toBeNull();
    expect(execution?.model).toBe('axon/gpt-6.1-sol');
    expect(execution?.thinking).toBeNull();
  });

  it('does not ask an external engine to validate a null effort', async () => {
    const { agent, calls } = overrideAgent('claude-acp');
    const execution = await prepareExecutionOverrides(agent, { thinking: null });
    expect(execution?.thinking).toBeNull();
    expect(calls.validate).toEqual([]);
    const withModel = await prepareExecutionOverrides(agent, { model: 'vendor/sonnet', thinking: null });
    expect(calls.validate).toEqual([{ modelAlias: 'vendor/sonnet', thinkingEffort: undefined }]);
    expect(calls.validate[0]?.thinkingEffort).not.toBeNull();
    expect(withModel?.thinking).toBeNull();
    expect(calls.prepare).toEqual([]);
  });
});
