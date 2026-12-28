import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';

const timing = channel('kiki.session-view.timing');
const SLOW_PHASE_MS = 1_000;

export type TranscriptTailStopReason =
  | 'tail_turns'
  | 'context_clear'
  | 'branch_base'
  | 'eof'
  | 'window_floor'
  | 'max_records'
  | 'incomplete_oversized'
  | 'open_unavailable'
  | 'tail_extend'
  | 'cache_hit'
  | 'small_wire';

export type TranscriptFallbackReason =
  | 'no_location'
  | 'no_wire'
  | 'implicit_history'
  | 'window_unavailable';

export interface SessionViewTimingDiagnostics {
  readonly waitExistingMs?: number;
  readonly laneWaitMs?: number;
  readonly tailBytes?: number;
  readonly scannedRecords?: number;
  readonly stopReason?: TranscriptTailStopReason;
  readonly fallbackReason?: TranscriptFallbackReason;
  readonly replayStartOffset?: number;
  readonly replayBytes?: number;
  readonly tailScanMs?: number;
  readonly tailScanWallMs?: number;
  readonly tailOpenMs?: number;
  readonly tailLockMs?: number;
  readonly tailProofMs?: number;
  readonly tailReadAtMs?: number;
  readonly tailYieldMs?: number;
  readonly tailYieldCount?: number;
  readonly projectionMs?: number;
  readonly projectionWallMs?: number;
  readonly mergeMs?: number;
  readonly flightRole?: 'leader' | 'waiter';
}

export interface SessionViewTimingFields extends SessionViewTimingDiagnostics {
  readonly sessionId: string;
  readonly agentId?: string;
  readonly generation?: number;
  readonly transcriptGeneration?: number;
  readonly viewId?: string;
  readonly requestId?: string;
  readonly admittedAgents?: number;
  readonly priorityAgents?: number;
}

export interface SessionViewTimingContext {
  readonly logger?: { warn(fields: unknown, message: string): void };
  readonly signal?: AbortSignal;
  readonly generation?: number;
  readonly viewId?: string;
  readonly requestId?: string;
  readonly detached?: boolean;
}

interface SessionViewTimingStore {
  readonly fields: SessionViewTimingFields;
  readonly diagnostics: SessionViewTimingDiagnostics;
  readonly logger?: SessionViewTimingContext['logger'];
}

const timingStorage = new AsyncLocalStorage<SessionViewTimingStore>();
const SET_DIAGNOSTIC_KEYS = new Set(['stopReason', 'fallbackReason', 'replayStartOffset', 'flightRole']);

function mergeTimingDiagnostics(target: SessionViewTimingDiagnostics, patch: SessionViewTimingDiagnostics): void {
  const record = target as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (SET_DIAGNOSTIC_KEYS.has(key)) {
      record[key] = value;
      continue;
    }
    const previous = record[key];
    record[key] = typeof previous === 'number' && typeof value === 'number' ? previous + value : value;
  }
}

export function recordSessionViewTimingDiagnostics(patch: SessionViewTimingDiagnostics): void {
  const store = timingStorage.getStore();
  if (store !== undefined) mergeTimingDiagnostics(store.diagnostics, patch);
}

export function snapshotSessionViewTimingDiagnostics(): SessionViewTimingDiagnostics {
  const store = timingStorage.getStore();
  return store === undefined ? {} : { ...store.diagnostics };
}

export async function captureSessionViewTimingDiagnostics<T>(
  call: () => Promise<T>,
  onSettled?: (diagnostics: SessionViewTimingDiagnostics) => void,
): Promise<{ readonly result: T; readonly diagnostics: SessionViewTimingDiagnostics }> {
  const parent = timingStorage.getStore();
  const child: SessionViewTimingStore = {
    fields: parent?.fields ?? { sessionId: '' },
    diagnostics: {},
    logger: parent?.logger,
  };
  try {
    const result = await timingStorage.run(child, call);
    const diagnostics = { ...child.diagnostics };
    return { result, diagnostics };
  } finally {
    const diagnostics = { ...child.diagnostics };
    onSettled?.(diagnostics);
    if (parent !== undefined) mergeTimingDiagnostics(parent.diagnostics, diagnostics);
  }
}

export function recordSessionViewTiming(
  stage: string,
  startedAt: number,
  fields: SessionViewTimingFields,
  context: SessionViewTimingContext = {},
): void {
  const store = timingStorage.getStore();
  const diagnostics = store?.diagnostics;
  const effectiveLogger = context.logger ?? (store !== undefined && store.fields.sessionId === fields.sessionId ? store.logger : undefined);
  const record = { stage, durationMs: performance.now() - startedAt, ...fields, ...diagnostics };
  if (timing.hasSubscribers) timing.publish(record);
  if (record.durationMs >= SLOW_PHASE_MS) effectiveLogger?.warn(record, 'session view phase');
}

function inheritTimingFields(
  fields: SessionViewTimingFields,
  parent: SessionViewTimingFields | undefined,
): SessionViewTimingFields {
  if (parent === undefined || parent.sessionId !== fields.sessionId) return fields;
  const viewId = fields.viewId ?? parent.viewId;
  const generation = fields.generation ?? parent.generation;
  const requestId = fields.requestId ?? parent.requestId;
  if (viewId === fields.viewId && generation === fields.generation && requestId === fields.requestId) return fields;
  return { ...fields, viewId, generation, requestId };
}

/**
 * Publishes await outcomes on `kiki.session-view.timing`. One pending record at 1s,
 * slow completion, failure and abort requests also use the existing warning logger.
 * Abort requests retain observation until the original work actually settles.
 * `generation` identifies the client view; `transcriptGeneration` identifies its server subscription.
 */
export async function timeSessionViewPhase<T>(
  stage: string,
  fields: SessionViewTimingFields,
  call: () => Promise<T>,
  context: SessionViewTimingContext = {},
): Promise<T> {
  const startedAt = performance.now();
  const parentStore = timingStorage.getStore();
  const effectiveFields = inheritTimingFields(fields, parentStore?.fields);
  const effectiveLogger = context.logger ?? (parentStore !== undefined && parentStore.fields.sessionId === fields.sessionId ? parentStore.logger : undefined);
  const store: SessionViewTimingStore = { fields: effectiveFields, diagnostics: {}, logger: effectiveLogger };
  let finished = false;
  const publish = (outcome: 'pending' | 'abort_requested' | 'succeeded' | 'failed' | 'cancelled'): void => {
    const record = { stage, outcome, durationMs: performance.now() - startedAt,
      signalAborted: context.signal?.aborted === true, ...effectiveFields, ...store.diagnostics };
    if (timing.hasSubscribers) timing.publish(record);
    if (outcome !== 'succeeded' || record.signalAborted || record.durationMs >= SLOW_PHASE_MS) {
      effectiveLogger?.warn(record, 'session view phase');
    }
  };
  const slow = effectiveLogger !== undefined || timing.hasSubscribers
    ? setTimeout(() => { if (!finished) publish('pending'); }, SLOW_PHASE_MS).unref()
    : undefined;
  const finish = (outcome: 'succeeded' | 'failed' | 'cancelled'): void => {
    if (finished) return;
    finished = true;
    clearTimeout(slow);
    context.signal?.removeEventListener('abort', onAbort);
    if (context.detached !== true && parentStore !== undefined) {
      mergeTimingDiagnostics(parentStore.diagnostics, store.diagnostics);
    }
    publish(outcome);
  };
  const onAbort = (): void => { if (!finished) publish('abort_requested'); };
  context.signal?.addEventListener('abort', onAbort, { once: true });
  if (context.signal?.aborted === true) onAbort();
  try {
    const result = await timingStorage.run(store, call);
    finish('succeeded');
    return result;
  } catch (error) {
    finish((error instanceof Error && error.name === 'AbortError') ||
      (context.signal?.aborted === true && error === context.signal.reason) ? 'cancelled' : 'failed');
    throw error;
  }
}
