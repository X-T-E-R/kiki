import {
  Error2,
  ErrorCodes,
  IAgentActivityView,
  IAgentExecutionService,
  IAgentFullCompactionService,
  IAgentGoalService,
  IAgentLifecycleService,
  IAgentLoopService,
  IAgentPromptService,
  IAgentTaskService,
  ISessionActivityView,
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
import { onUnexpectedError } from '@kiki/agent-core-v2/_base/errors/unexpectedError';
import { IAgentStateService } from '@kiki/agent-core-v2/agent/state/agentState';
import { goalKey } from '@kiki/agent-core-v2/agent/goal/goalOps';
import type { GoalBudgetReport, GoalSnapshot } from '@kiki/agent-core-v2/agent/goal/types';

export const STOP_ACTIVE_WORK_TIMEOUT_MS = 15_000;
const STOP_ACTIVE_WORK_POLL_MS = 25;
let stopActiveWorkTimeoutMs = STOP_ACTIVE_WORK_TIMEOUT_MS;
const sessionStopGates = new WeakMap<ISessionScopeHandle, Promise<void>>();

/** Overrides the stop-active-work cleanup timeout in tests and returns the previous value. */
export function setStopActiveWorkTimeoutForTesting(timeoutMs: number | undefined): number {
  const previous = stopActiveWorkTimeoutMs;
  stopActiveWorkTimeoutMs = timeoutMs ?? STOP_ACTIVE_WORK_TIMEOUT_MS;
  return previous;
}

export interface PausedGoalSnapshot {
  readonly goalId: string;
  readonly controlRevision: number;
  readonly budget: GoalBudgetReport;
}

export interface StopActiveWorkOptions {
  readonly validateCursor?: () => Promise<void>;
}

export interface StopActiveWorkResult {
  readonly lease: SessionHistoryMutationLease & { dispose(): void };
  readonly pausedGoal?: PausedGoalSnapshot;
}

export async function withStopActiveWorkGate<T>(
  session: ISessionScopeHandle,
  run: () => Promise<T>,
): Promise<T> {
  const previous = sessionStopGates.get(session);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous === undefined ? current : previous.then(() => current, () => current);
  sessionStopGates.set(session, tail);
  if (previous !== undefined) {
    await previous;
  }
  try {
    return await run();
  } finally {
    release();
    if (sessionStopGates.get(session) === tail) {
      sessionStopGates.delete(session);
    }
  }
}

export function sessionBusyReason(
  session: ISessionScopeHandle,
  options?: { readonly includeLaunching?: boolean },
): string | undefined {
  const includeLaunching = options?.includeLaunching === true;
  const lifecycle = session.accessor.get(IAgentLifecycleService);
  for (const agent of lifecycle.list()) {
    const activity = agent.accessor.get(IAgentActivityView).state();
    if (activity.turn !== undefined) return 'active_turn';
    const prompts = agent.accessor.get(IAgentPromptService).list();
    if (
      prompts.active !== undefined ||
      prompts.pending.length > 0 ||
      (includeLaunching && prompts.launching !== undefined)
    ) {
      return 'queued_prompt';
    }
    if (agent.accessor.get(IAgentFullCompactionService).compacting !== null) return 'compaction';
    if (activity.background.length > 0) return 'background_work';
  }
  const activity = session.accessor.get(ISessionActivityView).state();
  if (
    activity.pendingInteraction !== 'none' ||
    session.accessor.get(ISessionInteractionService).listPending().length > 0
  ) {
    return 'pending_interaction';
  }
  if (activity.busy) return 'background_work';
  return undefined;
}

function sameGoalBudget(left: GoalBudgetReport, right: GoalBudgetReport): boolean {
  return (
    left.tokenBudget === right.tokenBudget &&
    left.turnBudget === right.turnBudget &&
    left.wallClockBudgetMs === right.wallClockBudgetMs &&
    left.remainingTokens === right.remainingTokens &&
    left.remainingTurns === right.remainingTurns &&
    left.remainingWallClockMs === right.remainingWallClockMs &&
    left.tokenBudgetReached === right.tokenBudgetReached &&
    left.turnBudgetReached === right.turnBudgetReached &&
    left.wallClockBudgetReached === right.wallClockBudgetReached &&
    left.overBudget === right.overBudget
  );
}

function capturePausedGoal(paused: GoalSnapshot): PausedGoalSnapshot {
  return {
    goalId: paused.goalId,
    controlRevision: paused.controlRevision ?? 1,
    budget: { ...paused.budget },
  };
}

function isPausedGoalUnchanged(session: ISessionScopeHandle, captured: PausedGoalSnapshot): boolean {
  const mainAgent = session.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
  if (mainAgent === undefined) return false;
  const state = mainAgent.accessor.get(IAgentStateService).get(goalKey);
  if (state === null || state === undefined) return false;
  if (state.goalId !== captured.goalId) return false;
  if (state.status !== 'paused' || state.statusActor !== 'system') return false;
  if ((state.controlRevision ?? 1) !== captured.controlRevision) return false;
  const snapshot = mainAgent.accessor.get(IAgentGoalService).getGoal().goal;
  if (snapshot === null || snapshot.goalId !== captured.goalId) return false;
  if ((snapshot.controlRevision ?? 1) !== captured.controlRevision) return false;
  return sameGoalBudget(snapshot.budget, captured.budget);
}

export async function resumePausedGoalIfUnchanged(
  session: ISessionScopeHandle,
  captured: PausedGoalSnapshot | undefined,
): Promise<boolean> {
  if (captured === undefined) return false;
  if (!isPausedGoalUnchanged(session, captured)) return false;
  const mainAgent = session.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
  if (mainAgent === undefined) return false;
  try {
    const resumed = await mainAgent.accessor.get(IAgentGoalService).resumeGoal(
      { reason: 'Resumed after message rewrite' },
      'system',
    );
    return resumed.status !== 'active';
  } catch (error) {
    onUnexpectedError(error);
    return true;
  }
}

export function attachGoalPausedDetail(error: unknown): unknown {
  if (!isError2(error)) return error;
  const details = error.details !== undefined
    ? { ...error.details, goal_paused: true }
    : { goal_paused: true };
  return new Error2(error.code, error.message, { cause: error.cause ?? error, details });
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

function abortQueuedAndWaiting(
  agent: IAgentScopeHandle,
  cancelReason: Error,
  seenModelSwitches: Set<string>,
  inFlightModelSwitches: Set<Promise<void>>,
  recordFailure: (error: unknown) => void,
): void {
  const prompts = agent.accessor.get(IAgentPromptService);
  const snap = prompts.list();
  for (let i = snap.pending.length - 1; i >= 0; i -= 1) {
    tryAbortPrompt(prompts, snap.pending[i]!.id, cancelReason);
  }
  if (snap.launching !== undefined) {
    tryAbortPrompt(prompts, snap.launching.id, cancelReason);
  }
  for (const sw of snap.modelSwitches ?? []) {
    if (sw.receipt.state === 'pending' || sw.receipt.state === 'preparing') {
      const switchKey = `${agent.id}\0${sw.input.operationId}`;
      if (seenModelSwitches.has(switchKey)) continue;
      seenModelSwitches.add(switchKey);
      const cancelPromise: Promise<void> = prompts
        .cancelModelSwitch(sw.input.operationId)
        .then(
          () => undefined,
          (error: unknown) => {
            if (!isAbortError(error)) recordFailure(error);
          },
        )
        .finally(() => {
          inFlightModelSwitches.delete(cancelPromise);
        });
      inFlightModelSwitches.add(cancelPromise);
    }
  }
  const loop = agent.accessor.get(IAgentLoopService);
  for (const turnId of loop.status().pendingTurnIds) {
    loop.cancel(turnId, cancelReason);
  }
}

function cancelActiveExecution(agent: IAgentScopeHandle, cancelReason: Error): void {
  const prompts = agent.accessor.get(IAgentPromptService);
  const active = prompts.list().active;
  if (active !== undefined) {
    tryAbortPrompt(prompts, active.id, cancelReason);
  }
  const loop = agent.accessor.get(IAgentLoopService);
  for (const turnId of loop.status().pendingTurnIds) {
    loop.cancel(turnId, cancelReason);
  }
  loop.cancel(undefined, cancelReason);
  agent.accessor.get(IAgentExecutionService).cancel(cancelReason);
  const compaction = agent.accessor.get(IAgentFullCompactionService);
  if (compaction.compacting !== null || compaction.queuedManualCompaction) {
    compaction.cancel();
  }
}

function cancelPendingInteractions(session: ISessionScopeHandle): void {
  const interactions = session.accessor.get(ISessionInteractionService);
  for (const interaction of interactions.listPending()) {
    interactions.respond(interaction.id, { cancelled: true, reason: 'turn_ended' });
  }
}

async function suppressAndStopTasks(
  agents: readonly IAgentScopeHandle[],
  stoppedTaskKeys: Set<string>,
  inFlightStops: Set<Promise<void>>,
  deadlineAt: number,
  pausedGoal: PausedGoalSnapshot | undefined,
  session: ISessionScopeHandle,
  recordFailure: (error: unknown) => void,
): Promise<void> {
  const toStart: Array<{ readonly tasks: IAgentTaskService; readonly taskId: string }> = [];
  const suppressOps: Promise<unknown>[] = [];
  for (const agent of agents) {
    const tasks = agent.accessor.get(IAgentTaskService);
    for (const task of tasks.list(true)) {
      const key = `${agent.id}\0${task.taskId}`;
      if (stoppedTaskKeys.has(key)) continue;
      stoppedTaskKeys.add(key);
      suppressOps.push(tasks.suppressTerminalNotification(task.taskId));
      toStart.push({ tasks, taskId: task.taskId });
    }
  }
  if (suppressOps.length > 0) {
    const suppressed = await awaitWithinDeadline(Promise.all(suppressOps), deadlineAt);
    if (!suppressed.settled) {
      throw cleanupTimeoutError(session, pausedGoal);
    }
  }
  for (const { tasks, taskId } of toStart) {
    const stopPromise: Promise<void> = tasks
      .stop(taskId, 'Stopped for message rewrite')
      .then(
        () => undefined,
        (error: unknown) => {
          recordFailure(error);
        },
      )
      .finally(() => {
        inFlightStops.delete(stopPromise);
      });
    inFlightStops.add(stopPromise);
  }
}

async function flushSessionWiresWithinDeadline(
  session: ISessionScopeHandle,
  deadlineAt: number,
  pausedGoal: PausedGoalSnapshot | undefined,
): Promise<void> {
  const agents = session.accessor.get(IAgentLifecycleService).list();
  const flushOps = agents.map((agent) => agent.accessor.get(IWireService).flush());
  if (flushOps.length === 0) return;
  const flushed = await awaitWithinDeadline(Promise.all(flushOps), deadlineAt);
  if (!flushed.settled) {
    throw cleanupTimeoutError(session, pausedGoal);
  }
}

function cleanupTimeoutError(session: ISessionScopeHandle, pausedGoal: PausedGoalSnapshot | undefined): Error2 {
  const reason = sessionBusyReason(session, { includeLaunching: true }) ?? 'background_work';
  const goalPaused = pausedGoal !== undefined && isPausedGoalUnchanged(session, pausedGoal);
  return new Error2(ErrorCodes.SESSION_BUSY, 'Session cleanup did not finish before deadline', {
    details: goalPaused ? { reason, cleanup: true, goal_paused: true } : { reason, cleanup: true },
  });
}

export async function stopActiveWorkAndAcquireIdleLease(
  session: ISessionScopeHandle,
  options?: StopActiveWorkOptions,
): Promise<StopActiveWorkResult> {
  const deadlineAt = Date.now() + stopActiveWorkTimeoutMs;
  const cancelReason = abortError('Stopped for message rewrite');
  let pausedGoal: PausedGoalSnapshot | undefined;
  const stoppedTaskKeys = new Set<string>();
  const inFlightStops = new Set<Promise<void>>();
  const seenModelSwitches = new Set<string>();
  const inFlightModelSwitches = new Set<Promise<void>>();
  let cleanupFailure: Error | undefined = undefined;
  const recordFailure = (error: unknown): void => {
    if (cleanupFailure === undefined) {
      cleanupFailure = error instanceof Error ? error : new Error(String(error));
    }
  };
  const throwIfCleanupFailed = (): void => {
    if (cleanupFailure !== undefined) throw cleanupFailure;
  };
  const validateCursorWithinDeadline = async (): Promise<void> => {
    if (options?.validateCursor === undefined) return;
    const checked = await awaitWithinDeadline(options.validateCursor(), deadlineAt);
    if (!checked.settled) {
      throw cleanupTimeoutError(session, pausedGoal);
    }
  };

  try {
    while (true) {
      throwIfCleanupFailed();
      await validateCursorWithinDeadline();
      const agents = session.accessor.get(IAgentLifecycleService).list();
      for (const agent of agents) {
        abortQueuedAndWaiting(agent, cancelReason, seenModelSwitches, inFlightModelSwitches, recordFailure);
      }
      if (pausedGoal === undefined) {
        const mainAgent = session.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
        if (mainAgent !== undefined) {
          const goalService = mainAgent.accessor.get(IAgentGoalService);
          const current = goalService.getGoal().goal;
          if (current !== null && current.status === 'active') {
            const paused = await awaitWithinDeadline(
              goalService.pauseGoal({ reason: 'Paused while stopping active work for message rewrite' }, 'system'),
              deadlineAt,
            );
            if (!paused.settled) {
              throw cleanupTimeoutError(session, pausedGoal);
            }
            pausedGoal = capturePausedGoal(paused.value);
          }
        }
      }
      for (const agent of agents) {
        cancelActiveExecution(agent, cancelReason);
      }
      cancelPendingInteractions(session);
      await suppressAndStopTasks(
        agents,
        stoppedTaskKeys,
        inFlightStops,
        deadlineAt,
        pausedGoal,
        session,
        recordFailure,
      );
      const settleOps: Promise<unknown>[] = [];
      for (const agent of agents) {
        const loop = agent.accessor.get(IAgentLoopService);
        const execution = agent.accessor.get(IAgentExecutionService);
        const compaction = agent.accessor.get(IAgentFullCompactionService).compacting;
        settleOps.push(loop.settled());
        settleOps.push(execution.settled());
        if (compaction !== null) {
          settleOps.push(
            compaction.promise.catch((error: unknown) => {
              if (!isAbortError(error)) throw error;
            }),
          );
        }
      }
      const waitUntil = Math.min(deadlineAt, Date.now() + STOP_ACTIVE_WORK_POLL_MS);
      const waitAll = [...settleOps, ...inFlightStops, ...inFlightModelSwitches];
      const settleResult = waitAll.length > 0
        ? await awaitWithinDeadline(Promise.all(waitAll), waitUntil)
        : { settled: true as const, value: [] };
      throwIfCleanupFailed();
      if (
        settleResult.settled &&
        inFlightStops.size === 0 &&
        inFlightModelSwitches.size === 0 &&
        sessionBusyReason(session, { includeLaunching: true }) === undefined
      ) {
        await flushSessionWiresWithinDeadline(session, deadlineAt, pausedGoal);
        throwIfCleanupFailed();
        await validateCursorWithinDeadline();
        if (
          inFlightStops.size === 0 &&
          inFlightModelSwitches.size === 0 &&
          sessionBusyReason(session, { includeLaunching: true }) === undefined
        ) {
          const acquirePromise = session.accessor.get(ISessionHistoryMutationService).acquire();
          const leaseWait = await awaitWithinDeadline(acquirePromise, deadlineAt);
          if (!leaseWait.settled) {
            void acquirePromise.then((lateLease) => { lateLease.dispose(); }, () => undefined);
            throw cleanupTimeoutError(session, pausedGoal);
          }
          const lease = leaseWait.value;
          try {
            throwIfCleanupFailed();
            await validateCursorWithinDeadline();
            if (
              inFlightStops.size === 0 &&
              inFlightModelSwitches.size === 0 &&
              sessionBusyReason(session, { includeLaunching: true }) === undefined
            ) {
              await flushSessionWiresWithinDeadline(session, deadlineAt, pausedGoal);
              throwIfCleanupFailed();
              await validateCursorWithinDeadline();
              if (
                inFlightStops.size === 0 &&
                inFlightModelSwitches.size === 0 &&
                sessionBusyReason(session, { includeLaunching: true }) === undefined
              ) {
                if (Date.now() >= deadlineAt) {
                  throw cleanupTimeoutError(session, pausedGoal);
                }
                return { lease, pausedGoal };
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
        throw cleanupTimeoutError(session, pausedGoal);
      }
      await sleep(Math.min(STOP_ACTIVE_WORK_POLL_MS, remaining));
    }
  } catch (error) {
    if (
      pausedGoal !== undefined &&
      !(
        isError2(error) &&
        error.code === ErrorCodes.SESSION_BUSY &&
        error.details?.['cleanup'] === true
      )
    ) {
      const stillPaused = await resumePausedGoalIfUnchanged(session, pausedGoal);
      if (stillPaused) throw attachGoalPausedDetail(error);
    }
    throw error;
  }
}
