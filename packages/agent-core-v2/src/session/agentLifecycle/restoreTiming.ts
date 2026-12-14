import { AsyncLocalStorage } from 'node:async_hooks';
import type { ILogger, LogContext } from '#/_base/log/log';
import { abortable } from '#/_base/utils/abort';
import { Error2, ErrorCodes } from '#/errors';

export const SESSION_RESTORE_TIMEOUT_MS = 60_000;
export const SESSION_RESTORE_TIMEOUT_ENV = 'KIKI_SESSION_RESTORE_TIMEOUT_MS';

export function resolveSessionRestoreTimeoutMs(configuredMs?: number): number {
  if (configuredMs !== undefined && Number.isInteger(configuredMs) && configuredMs >= 5_000 && configuredMs <= 2_147_483_647) {
    return configuredMs;
  }
  const raw = process.env[SESSION_RESTORE_TIMEOUT_ENV]?.trim();
  if (raw !== undefined && raw.length > 0) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 5_000 && parsed <= 2_147_483_647) return parsed;
  }
  return SESSION_RESTORE_TIMEOUT_MS;
}

export interface RestoreProgress {
  readonly phase: string;
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly queuePosition?: number;
}

export type RestorePriority = 'interactive' | 'background';

export interface RestoreLifetime {
  ownerManaged: boolean;
  readonly signal: AbortSignal;
}

interface RestoreAttempt {
  readonly signal: AbortSignal;
  readonly lifetime: RestoreLifetime;
  readonly startedAt: number;
  readonly phases: Map<symbol, string>;
}

const attempts = new AsyncLocalStorage<RestoreAttempt>();
const observers = new AsyncLocalStorage<(progress: RestoreProgress) => void>();
const priorities = new AsyncLocalStorage<RestorePriority>();

export function observeRestore<T>(observer: (progress: RestoreProgress) => void, action: () => Promise<T>): Promise<T> {
  return observers.run(observer, action);
}

export function withRestorePriority<T>(priority: RestorePriority, action: () => T): T {
  return priorities.run(priority, action);
}

export function restorePriority(): RestorePriority | undefined {
  return priorities.getStore();
}

export function withoutRestoreAttempt<T>(action: () => T): T {
  return attempts.exit(() => observers.exit(() => priorities.exit(action)));
}

export function restoreQueueObserver(): ((position: number) => void) | undefined {
  const observer = observers.getStore();
  if (observer === undefined) return undefined;
  const startedAt = attempts.getStore()?.startedAt ?? Date.now();
  return (queuePosition) => {
    observer({ phase: 'restore_queue', startedAt: new Date(startedAt).toISOString(), elapsedMs: Date.now() - startedAt, queuePosition });
  };
}

export function restoreSignal(): AbortSignal | undefined {
  return attempts.getStore()?.signal;
}

export function throwIfRestoreAborted(): void {
  restoreSignal()?.throwIfAborted();
}

export function withRestoreDeadline<T>(action: () => Promise<T>, timeoutMs?: number): Promise<T> {
  if (attempts.getStore() !== undefined) return action();
  return withRestoreLifetime({ ownerManaged: false, signal: new AbortController().signal }, action, timeoutMs);
}

export function withRestoreLifetime<T>(lifetime: RestoreLifetime, action: () => Promise<T>, timeoutMs?: number): Promise<T> {
  const effectiveTimeoutMs = resolveSessionRestoreTimeoutMs(timeoutMs);
  const deadline = new AbortController();
  const signal = AbortSignal.any([deadline.signal, lifetime.signal]);
  const inherited = attempts.getStore();
  const attempt: RestoreAttempt = { signal, lifetime, startedAt: inherited?.startedAt ?? Date.now(), phases: inherited?.phases ?? new Map() };
  return attempts.run(attempt, async () => {
    const timeout = lifetime.ownerManaged ? undefined : setTimeout(() => {
      if (lifetime.ownerManaged) return;
      const phase = [...attempt.phases.values()].at(-1) ?? 'restore_queue';
      deadline.abort(new Error2(ErrorCodes.SESSION_BUSY,
        `Session restoration timed out after ${effectiveTimeoutMs / 1000}s during ${phase}. Retry the saved message or cancel it.`,
        { details: { phase, elapsedMs: Date.now() - attempt.startedAt } }));
    }, effectiveTimeoutMs);
    timeout?.unref?.();
    try {
      signal.throwIfAborted();
      return await awaitRestoreOperation(action(), attempt);
    } finally {
      clearTimeout(timeout);
    }
  });
}

async function awaitRestoreOperation<T>(promise: Promise<T>, attempt: RestoreAttempt): Promise<T> {
  try {
    return await abortable(promise, attempt.signal);
  } catch (error) {
    if (attempt.lifetime.ownerManaged && attempt.signal.aborted) {
      await Promise.allSettled([promise]);
    } else {
      void promise.catch(() => undefined);
    }
    throw error;
  }
}

function restoreFailureDiagnostics(error: unknown): LogContext | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const candidate = error as {
    readonly code?: unknown;
    readonly message?: unknown;
    readonly details?: unknown;
  };
  const extra: Record<string, unknown> = {};
  if (typeof candidate.code === 'string' && candidate.code.length > 0) {
    extra['errorCode'] = candidate.code;
  }
  if (
    candidate.details !== null &&
    typeof candidate.details === 'object' &&
    !Array.isArray(candidate.details)
  ) {
    const details = candidate.details as Record<string, unknown>;
    if (typeof details['pid'] === 'number' && Number.isSafeInteger(details['pid'])) {
      extra['lockOwnerPid'] = details['pid'];
    }
    if (typeof details['processStartedAt'] === 'number' && Number.isFinite(details['processStartedAt'])) {
      extra['lockOwnerStartedAt'] = new Date(details['processStartedAt']).toISOString();
    }
    if (typeof details['acquiredAt'] === 'number' && Number.isFinite(details['acquiredAt'])) {
      extra['lockAcquiredAt'] = new Date(details['acquiredAt']).toISOString();
    }
    if (
      details['owner'] !== null &&
      typeof details['owner'] === 'object' &&
      !Array.isArray(details['owner'])
    ) {
      const owner = details['owner'] as Record<string, unknown>;
      if (typeof owner['kind'] === 'string' && owner['kind'].length > 0) {
        extra['lockOwnerKind'] = owner['kind'];
      }
      if (typeof owner['sessionId'] === 'string' && owner['sessionId'].length > 0) {
        extra['lockOwnerSessionId'] = owner['sessionId'];
      }
    }
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

export async function timeRestorePhase<T>(
  log: ILogger | undefined,
  context: LogContext,
  phase: string,
  action: () => Promise<T>,
  extra?: (result: T) => LogContext | undefined,
): Promise<T> {
  throwIfRestoreAborted();
  const started = performance.now();
  const attempt = attempts.getStore();
  const token = Symbol(phase);
  attempt?.phases.set(token, phase);
  const reportProgress = () => observers.getStore()?.({ phase: [...(attempt?.phases.values() ?? [phase])].at(-1) ?? phase,
    startedAt: new Date(attempt?.startedAt ?? Date.now()).toISOString(), elapsedMs: attempt === undefined ? Math.round(performance.now() - started) : Date.now() - attempt.startedAt });
  reportProgress();
  const report = (status: string, details?: LogContext) => log?.info('agent restore phase', { ...context, phase, status, elapsedMs: Math.round(performance.now() - started), ...details });
  const pending = setTimeout(() => report('pending'), 1000);
  pending.unref?.();
  try {
    const promise = action();
    const result = attempt === undefined ? await promise : await awaitRestoreOperation(promise, attempt);
    throwIfRestoreAborted();
    report('completed', extra?.(result));
    return result;
  } catch (error) {
    report('failed', restoreFailureDiagnostics(error));
    throw error;
  } finally {
    clearTimeout(pending);
    attempt?.phases.delete(token);
    if (!attempt?.signal.aborted) reportProgress();
  }
}
