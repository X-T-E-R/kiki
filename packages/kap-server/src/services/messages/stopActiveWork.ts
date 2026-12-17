import {
  Error2,
  ErrorCodes,
  IAgentActivityView,
  IAgentExecutionService,
  IAgentFullCompactionService,
  IAgentGoalService,
  IAgentLoopService,
  IAgentPromptService,
  IAgentTaskService,
  ISessionHistoryMutationService,
  ISessionInteractionService,
  IWireService,
  MAIN_AGENT_ID,
  isError2,
  type IAgentScopeHandle,
  type ISessionScopeHandle,
  type SessionHistoryMutationLease,
} from '@kiki/agent-core-v2';
import { abortError, isAbortError } from '@kiki/agent-core-v2/_base/utils/abort';

export const STOP_ACTIVE_WORK_TIMEOUT_MS = 15_000;
const STOP_ACTIVE_WORK_POLL_MS = 25;
let stopActiveWorkTimeoutMs = STOP_ACTIVE_WORK_TIMEOUT_MS;
const targetAgentRewriteGates = new WeakMap<ISessionScopeHandle, Map<string, Promise<void>>>();

/** Overrides the target-agent quiescence timeout in tests and returns the previous value. */
export function setStopActiveWorkTimeoutForTesting(timeoutMs: number | undefined): number {
  const previous = stopActiveWorkTimeoutMs;
  stopActiveWorkTimeoutMs = timeoutMs ?? STOP_ACTIVE_WORK_TIMEOUT_MS;
  return previous;
}

export interface QuiesceTargetAgentOptions {
  readonly validateCursor?: () => Promise<void>;
  readonly reason?: string;
}

export interface QuiesceTargetAgentResult {
  readonly lease: SessionHistoryMutationLease & { dispose(): void };
  readonly release: (options?: {
    readonly evaluateGoalScheduling?: boolean;
    readonly replacementOutcome?: 'blocked' | 'failed' | 'cancelled';
  }) => void;
}

export async function withTargetAgentRewriteGate<T>(
  session: ISessionScopeHandle,
  agentId: string,
  run: () => Promise<T>,
): Promise<T> {
  let perSession = targetAgentRewriteGates.get(session);
  if (perSession === undefined) {
    perSession = new Map();
    targetAgentRewriteGates.set(session, perSession);
  }
  const previous = perSession.get(agentId);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous === undefined ? current : previous.then(() => current, () => current);
  perSession.set(agentId, tail);
  if (previous !== undefined) {
    await previous;
  }
  try {
    return await run();
  } finally {
    release();
    if (perSession.get(agentId) === tail) {
      perSession.delete(agentId);
    }
    if (perSession.size === 0 && targetAgentRewriteGates.get(session) === perSession) {
      targetAgentRewriteGates.delete(session);
    }
  }
}

export function targetAgentBusyReason(
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  options?: { readonly includeLaunching?: boolean },
): string | undefined {
  const includeLaunching = options?.includeLaunching === true;
  const activity = agent.accessor.get(IAgentActivityView).state();
  if (activity.turn !== undefined) return 'active_turn';
  const prompts = agent.accessor.get(IAgentPromptService).list();
  if (prompts.active !== undefined || (includeLaunching && prompts.launching !== undefined)) {
    return 'active_prompt';
  }
  if (agent.accessor.get(IAgentFullCompactionService).compacting !== null) {
    return 'compaction';
  }
  const interactions = session.accessor.get(ISessionInteractionService).listPending();
  if (interactions.some((interaction) => (interaction.origin.agentId ?? MAIN_AGENT_ID) === agent.id)) {
    return 'pending_interaction';
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function awaitWithinDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number,
): Promise<{ readonly settled: true; readonly value: T } | { readonly settled: false }> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    void promise.catch(() => undefined);
    return { settled: false };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ settled: true as const, value }),
        (error: unknown) => {
          if (timedOut) return { settled: false as const };
          throw error;
        },
      ),
      new Promise<{ readonly settled: false }>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ settled: false });
        }, remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function tryAbortPrompt(prompts: IAgentPromptService, promptId: string, reason: Error): void {
  try {
    prompts.abort(promptId, reason);
  } catch (error) {
    if (!isError2(error) || error.code !== ErrorCodes.PROMPT_NOT_FOUND) throw error;
  }
}

function cleanupTimeoutError(session: ISessionScopeHandle, agent: IAgentScopeHandle): Error2 {
  const reason = targetAgentBusyReason(session, agent, { includeLaunching: true }) ?? 'active_turn';
  return new Error2(ErrorCodes.SESSION_BUSY, 'Target agent cleanup did not finish before deadline', {
    details: { reason, cleanup: true },
  });
}

async function flushAgentWireWithinDeadline(
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  deadlineAt: number,
): Promise<void> {
  const flushed = await awaitWithinDeadline(agent.accessor.get(IWireService).flush(), deadlineAt);
  if (!flushed.settled) {
    throw cleanupTimeoutError(session, agent);
  }
}

export async function quiesceTargetAgentForHistoryMutation(
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  options?: QuiesceTargetAgentOptions,
): Promise<QuiesceTargetAgentResult> {
  const deadlineAt = Date.now() + stopActiveWorkTimeoutMs;
  const cancelReason = abortError(options?.reason ?? 'Stopped for message rewrite');
  const prompts = agent.accessor.get(IAgentPromptService);
  const tasks = agent.accessor.get(IAgentTaskService);
  const compaction = agent.accessor.get(IAgentFullCompactionService);
  const loop = agent.accessor.get(IAgentLoopService);
  const execution = agent.accessor.get(IAgentExecutionService);
  const interactions = session.accessor.get(ISessionInteractionService);

  const promptBarrier = prompts.beginHistoryRewrite?.();
  const taskBarrier = tasks.beginHistoryRewrite?.();
  const compactionBarrier = compaction.suspendQueuedManual?.();
  const goalBarrier = agent.id === MAIN_AGENT_ID
    ? agent.accessor.get(IAgentGoalService).beginHistoryRewrite?.()
    : undefined;

  let barriersReleased = false;
  const releaseBarriers = (
    evaluateGoalScheduling: boolean,
    replacementOutcome?: 'blocked' | 'failed' | 'cancelled',
  ): void => {
    if (barriersReleased) return;
    barriersReleased = true;
    try {
      void promptBarrier?.dispose();
    } finally {
      try {
        void taskBarrier?.dispose();
      } finally {
        try {
          void compactionBarrier?.dispose();
        } finally {
          goalBarrier?.complete({ evaluateScheduling: evaluateGoalScheduling, replacementOutcome });
        }
      }
    }
  };

  const validateCursorWithinDeadline = async (): Promise<void> => {
    if (options?.validateCursor === undefined) return;
    const checked = await awaitWithinDeadline(options.validateCursor(), deadlineAt);
    if (!checked.settled) {
      throw cleanupTimeoutError(session, agent);
    }
  };

  const cancelTargetActiveWork = (): void => {
    const loopStatus = loop.status();
    const releasePreempt = loopStatus.activeTurnId !== undefined
      ? loop.preemptForegroundForInput?.(loopStatus.activeTurnId)
      : undefined;
    try {
      for (const task of tasks.list(true)) {
        if (!task.detached) {
          tasks.detach(task.taskId);
        }
      }
      if (loopStatus.activeTurnId !== undefined) {
        goalBarrier?.markCancellingTurn(loopStatus.activeTurnId);
      }
      for (const pendingTurnId of loopStatus.pendingTurnIds) {
        goalBarrier?.markCancellingTurn(pendingTurnId);
      }
      const promptSnap = prompts.list();
      if (promptSnap.launching !== undefined) {
        goalBarrier?.markCancellingPrompt(promptSnap.launching.id);
        tryAbortPrompt(prompts, promptSnap.launching.id, cancelReason);
      }
      if (promptSnap.active !== undefined) {
        goalBarrier?.markCancellingPrompt(promptSnap.active.id);
        tryAbortPrompt(prompts, promptSnap.active.id, cancelReason);
      }
      for (const turnId of loop.status().pendingTurnIds) {
        loop.cancel(turnId, cancelReason);
      }
      loop.cancel(undefined, cancelReason);
      execution.cancel(cancelReason);
    } finally {
      releasePreempt?.();
    }
    if (compaction.cancelPreparing !== undefined) {
      compaction.cancelPreparing();
    } else if (compaction.compacting !== null) {
      compaction.cancel();
    }
    for (const interaction of interactions.listPending()) {
      if ((interaction.origin.agentId ?? MAIN_AGENT_ID) === agent.id) {
        interactions.respond(interaction.id, { cancelled: true, reason: 'turn_ended' });
      }
    }
  };

  try {
    while (true) {
      await validateCursorWithinDeadline();
      if (targetAgentBusyReason(session, agent, { includeLaunching: true }) !== undefined) {
        cancelTargetActiveWork();
      }
      const settleOps: Promise<unknown>[] = [loop.settled(), execution.settled()];
      const activeCompaction = compaction.compacting;
      if (activeCompaction !== null) {
        settleOps.push(
          activeCompaction.promise.catch((error: unknown) => {
            if (!isAbortError(error)) throw error;
          }),
        );
      }
      const waitUntil = Math.min(deadlineAt, Date.now() + STOP_ACTIVE_WORK_POLL_MS);
      const settleResult = await awaitWithinDeadline(Promise.all(settleOps), waitUntil);
      if (
        settleResult.settled &&
        targetAgentBusyReason(session, agent, { includeLaunching: true }) === undefined
      ) {
        await flushAgentWireWithinDeadline(session, agent, deadlineAt);
        await validateCursorWithinDeadline();
        if (targetAgentBusyReason(session, agent, { includeLaunching: true }) === undefined) {
          const acquirePromise = session.accessor.get(ISessionHistoryMutationService).acquire();
          const leaseWait = await awaitWithinDeadline(acquirePromise, deadlineAt);
          if (!leaseWait.settled) {
            void acquirePromise.then((lateLease) => { lateLease.dispose(); }, () => undefined);
            throw cleanupTimeoutError(session, agent);
          }
          const lease = leaseWait.value;
          try {
            await validateCursorWithinDeadline();
            if (targetAgentBusyReason(session, agent, { includeLaunching: true }) === undefined) {
              await flushAgentWireWithinDeadline(session, agent, deadlineAt);
              await validateCursorWithinDeadline();
              if (targetAgentBusyReason(session, agent, { includeLaunching: true }) === undefined) {
                if (Date.now() >= deadlineAt) {
                  throw cleanupTimeoutError(session, agent);
                }
                let leaseDisposed = false;
                const disposeLease = (): void => {
                  if (leaseDisposed) return;
                  leaseDisposed = true;
                  lease.dispose();
                };
                return {
                  lease,
                  release: (releaseOptions) => {
                    try {
                      disposeLease();
                    } finally {
                      releaseBarriers(
                        releaseOptions?.evaluateGoalScheduling ?? true,
                        releaseOptions?.replacementOutcome,
                      );
                    }
                  },
                };
              }
            }
            lease.dispose();
          } catch (error) {
            lease.dispose();
            throw error;
          }
        }
      }
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        throw cleanupTimeoutError(session, agent);
      }
      await sleep(Math.min(STOP_ACTIVE_WORK_POLL_MS, remaining));
    }
  } catch (error) {
    releaseBarriers(true);
    throw error;
  }
}
