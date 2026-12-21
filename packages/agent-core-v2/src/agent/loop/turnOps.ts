/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { isDraft, original } from 'immer';
import { z } from 'zod';

import type { KimiErrorPayload } from '#/_base/errors/serialize';
import {
  ContextAppendLoopEvent,
  ContextApplyCompaction,
  ContextClear,
  ContextUndo,
} from '#/agent/contextMemory/contextEvents';
import { isUndoAnchorOrigin } from '#/agent/contextMemory/conversationTime';
import type { PromptOrigin } from '#/agent/contextMemory/types';
import { event2FromRecord, Event2, type Event2Class, type SerializedEvent2 } from '#/app/event/event2';
import type { ContentPart } from '#/kosong/contract/message';
import { defineState, type ReplayCheckpointUpgradeContext } from '#/state/state';

import { ExternalActivity, ExternalText } from '#/agent/execution/externalClientEvents';
import type { TurnInterruptReason } from './turnEvents';

export interface TurnModelState {
  readonly nextTurnId: number;
  readonly cancelledTurnIds: readonly number[];
  readonly heldCancelledTurns: Readonly<Record<number, true>>;
  readonly authorizedInputTurnId?: number;
  readonly anchorTurnIds: readonly number[];
  readonly activeTurnIds?: readonly number[];
  readonly openTurnIds?: readonly number[];
  readonly recoveryTurnId?: number;
  readonly lastEnded?: {
    readonly turnId: number;
    readonly reason: 'completed' | 'cancelled' | 'failed' | 'blocked';
    readonly error?: KimiErrorPayload;
    readonly durationMs?: number;
  };
}

/** True when the latest observed turn opened without a matching `TurnEnded` fact (crash/restart interruption). */
export function hasUnfinishedTurn(state: TurnModelState | undefined): boolean {
  if (state === undefined) return false;
  if (state.openTurnIds !== undefined) return state.openTurnIds.length > 0;
  if (state.activeTurnIds === undefined || state.activeTurnIds.length === 0) return false;
  const maxActive = Math.max(...state.activeTurnIds);
  return state.lastEnded === undefined || maxActive > state.lastEnded.turnId;
}

const turnLineageSchema = z.object({
  replacesMessageId: z.string().optional(),
  parentMessageId: z.string().optional(),
  rewriteId: z.string().optional(),
});

const turnInputShape = {
  turnId: z.number().int().nonnegative().optional(),
  promptId: z.string().min(1).optional(),
  revision: z.number().int().nonnegative().optional(),
  lineage: turnLineageSchema.optional(),
  input: z.custom<readonly ContentPart[]>(),
  origin: z.custom<PromptOrigin>(),
  managed: z.boolean().optional(),
  parentReceiptManaged: z.boolean().optional(),
};

const turnPromptSchema = z.object(turnInputShape);

export class TurnPrompt extends Event2<z.infer<typeof turnPromptSchema>> {
  static override readonly type = 'turn.prompt';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = turnPromptSchema;
}
export interface TurnPrompt extends z.infer<typeof turnPromptSchema> {}

const turnSteerSchema = z.object(turnInputShape);

export class TurnSteer extends Event2<z.infer<typeof turnSteerSchema>> {
  static override readonly type = 'turn.steer';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = turnSteerSchema;
}
export interface TurnSteer extends z.infer<typeof turnSteerSchema> {}

const turnCancelSchema = z.object({
  turnId: z.number().optional(),
  target: z.enum(['active', 'queued']).optional(),
  reason: z.enum(['user_cancelled', 'aborted']).optional(),
});

export class TurnCancel extends Event2<z.infer<typeof turnCancelSchema>> {
  static override readonly type = 'turn.cancel';
  static override readonly durable = true;
  static override readonly schema = turnCancelSchema;
}
export interface TurnCancel extends z.infer<typeof turnCancelSchema> {}

const turnEndedSchema = z.object({
  turnId: z.number(),
  reason: z.enum(['completed', 'cancelled', 'failed', 'blocked']),
  error: z.custom<KimiErrorPayload>().optional(),
  durationMs: z.number().optional(),
});

export interface TurnEndedPayload {
  readonly turnId: number;
  readonly reason: 'completed' | 'cancelled' | 'failed' | 'blocked';
  readonly error?: KimiErrorPayload;
  readonly durationMs?: number;
  readonly interruptReason?: TurnInterruptReason;
}

export class TurnEnded extends Event2<TurnEndedPayload> {
  static override readonly type = 'turn.ended';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = turnEndedSchema;

  override serialize(): SerializedEvent2 {
    const record: Record<string, unknown> = {
      type: this.type,
      turnId: this.turnId,
      reason: this.reason,
    };
    if (this.error !== undefined) record['error'] = this.error;
    if (this.durationMs !== undefined) record['durationMs'] = this.durationMs;
    record['time'] = this.time;
    return record as SerializedEvent2;
  }
}
export interface TurnEnded extends TurnEndedPayload {}

interface MutableTurnModelState {
  nextTurnId: number;
  cancelledTurnIds: number[];
  heldCancelledTurns: Record<number, true>;
  authorizedInputTurnId?: number;
  anchorTurnIds: number[];
  activeTurnIds?: number[];
  openTurnIds?: number[];
  recoveryTurnId?: number;
  lastEnded?: TurnModelState['lastEnded'];
}

interface TurnIdIndexMeta {
  max: number;
  set?: Set<number>;
}

const silentTurnIdIndex = new WeakMap<readonly number[], TurnIdIndexMeta>();

function ensureMutableTurnState(state: TurnModelState, silent: boolean): MutableTurnModelState {
  if (!silent) return state as MutableTurnModelState;
  if (
    !Object.isFrozen(state) &&
    !Object.isFrozen(state.cancelledTurnIds) &&
    !Object.isFrozen(state.heldCancelledTurns) &&
    !Object.isFrozen(state.anchorTurnIds) &&
    (state.activeTurnIds === undefined || !Object.isFrozen(state.activeTurnIds)) &&
    (state.openTurnIds === undefined || !Object.isFrozen(state.openTurnIds))
  ) {
    return state as MutableTurnModelState;
  }
  return {
    nextTurnId: state.nextTurnId,
    cancelledTurnIds: [...state.cancelledTurnIds],
    heldCancelledTurns: { ...state.heldCancelledTurns },
    authorizedInputTurnId: state.authorizedInputTurnId,
    anchorTurnIds: [...state.anchorTurnIds],
    activeTurnIds: state.activeTurnIds === undefined ? undefined : [...state.activeTurnIds],
    openTurnIds: state.openTurnIds === undefined ? undefined : [...state.openTurnIds],
    recoveryTurnId: state.recoveryTurnId,
    lastEnded: state.lastEnded,
  };
}

function pushUniqueTurnId(list: number[], turnId: number, silent: boolean): void {
  const len = list.length;
  if (len === 0) {
    list.push(turnId);
    if (silent) silentTurnIdIndex.set(list, { max: turnId });
    return;
  }
  const last = list[len - 1]!;
  if (last === turnId) return;
  if (silent) {
    let meta = silentTurnIdIndex.get(list);
    if (meta === undefined) {
      const set = new Set<number>();
      let max = list[0]!;
      for (let i = 0; i < len; i += 1) {
        const value = list[i]!;
        set.add(value);
        if (value > max) max = value;
      }
      meta = { max, set };
      silentTurnIdIndex.set(list, meta);
    }
    if (meta.set !== undefined) {
      if (meta.set.has(turnId)) return;
      meta.set.add(turnId);
      list.push(turnId);
      if (turnId > meta.max) meta.max = turnId;
      return;
    }
    if (turnId > meta.max) {
      list.push(turnId);
      meta.max = turnId;
      return;
    }
    const set = new Set<number>(list);
    meta.set = set;
    if (set.has(turnId)) return;
    set.add(turnId);
    list.push(turnId);
    return;
  }
  const raw = isDraft(list) ? (original(list) ?? list) : list;
  if (raw.includes(turnId)) return;
  list.push(turnId);
}

function appendTurnIdField(
  draft: MutableTurnModelState,
  field: 'activeTurnIds' | 'openTurnIds',
  turnId: number,
  silent: boolean,
): void {
  const existing = draft[field];
  if (existing === undefined) {
    const next = [turnId];
    if (silent) silentTurnIdIndex.set(next, { max: turnId });
    draft[field] = next;
    return;
  }
  pushUniqueTurnId(existing, turnId, silent);
}

const LEGACY_TURN_RECOVERY_CHUNK_BYTES = 4 * 1024 * 1024;
const LEGACY_TURN_RECOVERY_MAX_BYTES = 64 * 1024 * 1024;

function hasValidHeldCancelledTurns(state: Partial<TurnModelState>): state is Partial<TurnModelState> & { readonly heldCancelledTurns: Readonly<Record<number, true>> } {
  return (
    Object.hasOwn(state, 'heldCancelledTurns') &&
    typeof state.heldCancelledTurns === 'object' &&
    state.heldCancelledTurns !== null
  );
}

function hasValidOpenTurnIds(state: Partial<TurnModelState>): state is Partial<TurnModelState> & { readonly openTurnIds: readonly number[] } {
  return Object.hasOwn(state, 'openTurnIds') && Array.isArray(state.openTurnIds);
}

const turnCheckpointSchema: z.ZodType<TurnModelState> = z.custom<TurnModelState>((value) => {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<TurnModelState>;
  if (candidate.lastEnded?.reason === 'failed' && !Object.hasOwn(candidate.lastEnded, 'error')) {
    return false;
  }
  return hasValidHeldCancelledTurns(candidate) && hasValidOpenTurnIds(candidate);
});

const turnRecoveryClasses: readonly Event2Class<any, any>[] = [
  ContextAppendLoopEvent,
  TurnPrompt,
  ExternalActivity,
  TurnSteer,
  ContextUndo,
  ContextApplyCompaction,
  ContextClear,
  TurnCancel,
  TurnEnded,
];

const turnRecoveryClassByType = new Map<string, Event2Class<any, any>>(
  turnRecoveryClasses.map((cls) => [cls.type, cls]),
);

const turnRecoveryTypeNeedles = turnRecoveryClasses.map((cls) => `"${cls.type}"`);

function foldTurnEvents(initial: TurnModelState, events: readonly Event2<any>[]): TurnModelState {
  let state: MutableTurnModelState = {
    nextTurnId: initial.nextTurnId,
    cancelledTurnIds: [...initial.cancelledTurnIds],
    heldCancelledTurns: { ...initial.heldCancelledTurns },
    authorizedInputTurnId: initial.authorizedInputTurnId,
    anchorTurnIds: [...initial.anchorTurnIds],
    activeTurnIds: initial.activeTurnIds === undefined ? undefined : [...initial.activeTurnIds],
    openTurnIds: initial.openTurnIds === undefined ? undefined : [...initial.openTurnIds],
    recoveryTurnId: initial.recoveryTurnId,
    lastEnded: initial.lastEnded,
  };
  const noop = (): void => {};
  const silentCtx = {
    silent: true,
    checkpoint: noop,
    clearCheckpoints: noop,
    undoToCheckpoint: noop,
    emit: noop,
  };
  for (const event of events) {
    const cls = event.constructor as Event2Class<any, any>;
    const fold = turnKey.replayable.folds.get(cls);
    if (fold === undefined) continue;
    const next = fold(state, event, silentCtx);
    if (next !== undefined) state = ensureMutableTurnState(next, true);
  }
  return state;
}

function parseRelevantTurnLines(buf: Buffer): Event2<any>[] | undefined {
  if (buf.byteLength === 0) return [];
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  const events: Event2<any>[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    let maybeRelevant = false;
    for (let j = 0; j < turnRecoveryTypeNeedles.length; j += 1) {
      if (line.includes(turnRecoveryTypeNeedles[j]!)) {
        maybeRelevant = true;
        break;
      }
    }
    if (!maybeRelevant) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as { readonly type?: unknown; readonly time?: number } & Record<string, unknown>;
    if (typeof record.type !== 'string') continue;
    const cls = turnRecoveryClassByType.get(record.type);
    if (cls === undefined) continue;
    const event = event2FromRecord(cls, record as { readonly type: string; readonly time?: number } & Record<string, unknown>);
    if (event === undefined) return undefined;
    events.push(event);
  }
  return events;
}

function isProvenAuthorizedCompletion(events: readonly Event2<any>[], endedIndex: number): boolean {
  const ended = events[endedIndex];
  if (!(ended instanceof TurnEnded) || ended.reason !== 'completed') return false;
  const targetTurnId = ended.turnId;
  for (let i = endedIndex - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev instanceof TurnEnded && ev.turnId === targetTurnId) return false;
    if ((ev instanceof TurnPrompt || ev instanceof TurnSteer) && isUndoAnchorOrigin(ev.origin)) {
      return ev.turnId === targetTurnId;
    }
  }
  return false;
}

function postBarrierLoopEventsIndependent(events: readonly Event2<any>[], barrierIndex: number): boolean {
  const openedAfterBarrier = new Set<number>();
  for (let i = barrierIndex + 1; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev instanceof TurnPrompt && ev.turnId !== undefined) {
      openedAfterBarrier.add(ev.turnId);
    } else if (ev instanceof ExternalActivity) {
      openedAfterBarrier.add(ev.turnId);
    } else if (ev instanceof TurnEnded) {
      return true;
    } else if (ev instanceof ContextAppendLoopEvent) {
      if (ev.event.type === 'tool.result' || ev.event.turnId === undefined) continue;
      const turnId = Number.parseInt(ev.event.turnId, 10);
      if (Number.isInteger(turnId) && !openedAfterBarrier.has(turnId)) {
        return false;
      }
    }
  }
  return true;
}

function tryProveLegacyTurnState(
  candidate: TurnModelState,
  suffixEvents: readonly Event2<any>[],
  fromZero: boolean,
  hasHeld: boolean,
  hasOpen: boolean,
): TurnModelState | undefined {
  if (fromZero) {
    const replayed = foldTurnEvents(turnKey.initial(), suffixEvents);
    if (replayed.nextTurnId !== candidate.nextTurnId) return undefined;
    return {
      ...candidate,
      heldCancelledTurns: hasHeld ? candidate.heldCancelledTurns : replayed.heldCancelledTurns,
      authorizedInputTurnId: hasHeld ? candidate.authorizedInputTurnId : replayed.authorizedInputTurnId,
      openTurnIds: hasOpen ? candidate.openTurnIds : (replayed.openTurnIds ?? []),
      recoveryTurnId: hasOpen ? candidate.recoveryTurnId : replayed.recoveryTurnId,
    };
  }

  for (const ev of suffixEvents) {
    if (ev instanceof TurnPrompt && (ev.turnId === undefined || !Number.isInteger(ev.turnId))) {
      return undefined;
    }
  }

  let heldCancelledTurns = candidate.heldCancelledTurns;
  let authorizedInputTurnId = candidate.authorizedInputTurnId;
  if (!hasHeld) {
    let barrierIndex = -1;
    for (let i = suffixEvents.length - 1; i >= 0; i -= 1) {
      if (isProvenAuthorizedCompletion(suffixEvents, i)) {
        barrierIndex = i;
        break;
      }
    }
    if (barrierIndex === -1) return undefined;
    const heldSeed: TurnModelState = {
      ...turnKey.initial(),
      nextTurnId: candidate.nextTurnId,
    };
    const tailTurnEvents = suffixEvents
      .slice(barrierIndex + 1)
      .filter((ev) => ev instanceof TurnPrompt || ev instanceof TurnSteer || ev instanceof TurnEnded);
    const replayedHeld = foldTurnEvents(heldSeed, tailTurnEvents);
    heldCancelledTurns = replayedHeld.heldCancelledTurns;
    authorizedInputTurnId = replayedHeld.authorizedInputTurnId;
  }

  let openTurnIds = candidate.openTurnIds;
  let recoveryTurnId = candidate.recoveryTurnId;
  if (!hasOpen) {
    let resetIndex = -1;
    for (let i = suffixEvents.length - 1; i >= 0; i -= 1) {
      const ev = suffixEvents[i]!;
      if (ev instanceof ContextApplyCompaction || ev instanceof ContextClear) {
        resetIndex = i;
        break;
      }
    }
    if (resetIndex === -1) return undefined;
    let startIndex = -1;
    for (let i = resetIndex - 1; i >= 0; i -= 1) {
      const ev = suffixEvents[i]!;
      if (ev instanceof ContextUndo) break;
      if (ev instanceof TurnEnded) {
        startIndex = i;
        break;
      }
    }
    if (startIndex === -1 && postBarrierLoopEventsIndependent(suffixEvents, resetIndex)) {
      startIndex = resetIndex;
    }
    if (startIndex === -1) return undefined;
    const openSeed: TurnModelState = {
      ...turnKey.initial(),
      nextTurnId: candidate.nextTurnId,
    };
    const replayedOpen = foldTurnEvents(openSeed, suffixEvents.slice(startIndex));
    openTurnIds = replayedOpen.openTurnIds ?? [];
    recoveryTurnId = replayedOpen.recoveryTurnId;
  }

  return {
    ...candidate,
    heldCancelledTurns,
    authorizedInputTurnId,
    openTurnIds,
    recoveryTurnId,
  };
}

/**
 * Reconstructs missing `heldCancelledTurns` / `openTurnIds` for a pre-upgrade `turn`
 * checkpoint by scanning backwards from the verified checkpoint byte offset until
 * exact canonical reset barriers (or byte 0) prove equivalence. Fails closed (`undefined`)
 * whenever equivalence cannot be proven within the bounded backward scan.
 */
export async function upgradeLegacyTurnCheckpoint(
  raw: unknown,
  context: ReplayCheckpointUpgradeContext,
): Promise<TurnModelState | undefined> {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const candidate = raw as Partial<TurnModelState>;
  if (
    !Number.isInteger(candidate.nextTurnId) ||
    (candidate.nextTurnId ?? -1) < 0 ||
    !Array.isArray(candidate.cancelledTurnIds) ||
    !Array.isArray(candidate.anchorTurnIds)
  ) {
    return undefined;
  }
  if (candidate.lastEnded?.reason === 'failed' && !Object.hasOwn(candidate.lastEnded, 'error')) {
    return undefined;
  }
  const hasHeld = hasValidHeldCancelledTurns(candidate);
  const hasOpen = hasValidOpenTurnIds(candidate);
  if (hasHeld && hasOpen) return candidate as TurnModelState;
  if (!Number.isSafeInteger(context.offset) || context.offset < 0) return undefined;

  let end = context.offset;
  let scanned = 0;
  let carryPrefix: Buffer = Buffer.alloc(0);
  let suffixEvents: Event2<any>[] = [];

  if (end === 0) {
    return tryProveLegacyTurnState(candidate as TurnModelState, [], true, hasHeld, hasOpen);
  }

  while (end > 0 && scanned < LEGACY_TURN_RECOVERY_MAX_BYTES) {
    const budgetRemaining = LEGACY_TURN_RECOVERY_MAX_BYTES - scanned;
    const step = Math.min(LEGACY_TURN_RECOVERY_CHUNK_BYTES, budgetRemaining, end);
    const start = end - step;
    const chunk = await context.readJournalRange(start, end);
    if (chunk === undefined || chunk.byteLength !== step) return undefined;

    const combined = carryPrefix.byteLength > 0 ? Buffer.concat([chunk, carryPrefix]) : chunk;
    let completeBuf: Buffer;
    if (start > 0) {
      const firstNewline = combined.indexOf(0x0a);
      if (firstNewline === -1) {
        carryPrefix = combined;
        scanned += step;
        end = start;
        await yieldToEventLoop();
        continue;
      }
      carryPrefix = Buffer.from(combined.subarray(0, firstNewline));
      completeBuf = combined.subarray(firstNewline + 1);
    } else {
      carryPrefix = Buffer.alloc(0);
      completeBuf = combined;
    }

    const parsedChunk = parseRelevantTurnLines(completeBuf);
    if (parsedChunk === undefined) return undefined;
    if (parsedChunk.length > 0) {
      suffixEvents = suffixEvents.length === 0 ? parsedChunk : [...parsedChunk, ...suffixEvents];
    }

    scanned += step;
    end = start;

    const proven = tryProveLegacyTurnState(
      candidate as TurnModelState,
      suffixEvents,
      end === 0,
      hasHeld,
      hasOpen,
    );
    if (proven !== undefined) return proven;

    if (end > 0 && scanned < LEGACY_TURN_RECOVERY_MAX_BYTES) {
      await yieldToEventLoop();
    }
  }

  return undefined;
}

export const turnKey = defineState(
  'turn',
  (): TurnModelState => ({
    nextTurnId: 0,
    cancelledTurnIds: [],
    heldCancelledTurns: {},
    anchorTurnIds: [],
    activeTurnIds: [],
    openTurnIds: [],
  }),
).replayable({
  directSilentFold: true,
  schema: turnCheckpointSchema,
  upgradeLegacyCheckpoint: upgradeLegacyTurnCheckpoint,
})
  .on(ContextAppendLoopEvent, (s, e, ctx) => {
    const { event } = e;
    if (event.type === 'tool.result' || event.turnId === undefined) return;
    const turnId = Number.parseInt(event.turnId, 10);
    if (!Number.isInteger(turnId)) return;
    const needsClock = turnId >= s.nextTurnId;
    const active = s.activeTurnIds;
    const activeTailHit = active !== undefined && active.length > 0 && active.at(-1) === turnId;
    const shouldTrackOpen = s.lastEnded === undefined || turnId > s.lastEnded.turnId;
    const open = s.openTurnIds;
    const openTailHit = !shouldTrackOpen || (open !== undefined && open.length > 0 && open.at(-1) === turnId);
    const shouldClearLastEnded = s.lastEnded !== undefined && turnId > s.lastEnded.turnId;
    if (!needsClock && activeTailHit && openTailHit && !shouldClearLastEnded) return;
    const draft = ensureMutableTurnState(s, ctx.silent);
    if (turnId >= draft.nextTurnId) advanceTurnClockMutable(draft, turnId + 1);
    appendTurnIdField(draft, 'activeTurnIds', turnId, ctx.silent);
    if (draft.lastEnded === undefined || turnId > draft.lastEnded.turnId) {
      appendTurnIdField(draft, 'openTurnIds', turnId, ctx.silent);
    }
    if (draft.lastEnded !== undefined && turnId > draft.lastEnded.turnId) {
      draft.lastEnded = undefined;
    }
    return ctx.silent ? draft : undefined;
  })
  .on(TurnPrompt, (s, e, ctx) => {
    const turnId = e.turnId ?? s.nextTurnId;
    const draft = ensureMutableTurnState(s, ctx.silent);
    advanceTurnClockMutable(draft, Math.max(draft.nextTurnId, turnId + 1));
    appendTurnIdField(draft, 'activeTurnIds', turnId, ctx.silent);
    appendTurnIdField(draft, 'openTurnIds', turnId, ctx.silent);
    if (e.origin.kind === 'system_trigger' && e.origin.name === 'interruption_recovery') {
      draft.recoveryTurnId = turnId;
    }
    if (isUndoAnchorOrigin(e.origin)) {
      draft.authorizedInputTurnId = turnId;
      draft.anchorTurnIds.push(turnId);
    }
    return ctx.silent ? draft : undefined;
  })
  .on(ExternalActivity, (s, e, ctx) => {
    const draft = ensureMutableTurnState(s, ctx.silent);
    advanceTurnClockMutable(draft, Math.max(draft.nextTurnId, e.turnId + 1));
    appendTurnIdField(draft, 'activeTurnIds', e.turnId, ctx.silent);
    appendTurnIdField(draft, 'openTurnIds', e.turnId, ctx.silent);
    return ctx.silent ? draft : undefined;
  })
  .on(ExternalText, () => {})
  .on(TurnSteer, (s, e, ctx) => {
    if (e.turnId !== undefined && isUndoAnchorOrigin(e.origin)) {
      const draft = ensureMutableTurnState(s, ctx.silent);
      draft.authorizedInputTurnId = e.turnId;
      return ctx.silent ? draft : undefined;
    }
  })
  .on(ContextUndo, (s, e, ctx) => {
    const draft = ensureMutableTurnState(s, ctx.silent);
    const firstRemoved = draft.anchorTurnIds[draft.anchorTurnIds.length - e.count];
    const lastEnded = draft.lastEnded;
    draft.anchorTurnIds = draft.anchorTurnIds.slice(0, Math.max(0, draft.anchorTurnIds.length - e.count));
    draft.activeTurnIds = firstRemoved === undefined
      ? []
      : (draft.activeTurnIds ?? []).filter((id) => id < firstRemoved);
    draft.openTurnIds = firstRemoved === undefined
      ? []
      : (draft.openTurnIds ?? []).filter((id) => id < firstRemoved);
    if (draft.recoveryTurnId !== undefined && (firstRemoved === undefined || draft.recoveryTurnId >= firstRemoved)) {
      draft.recoveryTurnId = undefined;
    }
    if (lastEnded !== undefined && (firstRemoved === undefined || lastEnded.turnId >= firstRemoved)) {
      draft.lastEnded = undefined;
    }
    return ctx.silent ? draft : undefined;
  })
  .on(ContextApplyCompaction, (s, _e, ctx) => {
    const draft = ensureMutableTurnState(s, ctx.silent);
    draft.anchorTurnIds = [];
    draft.activeTurnIds = [];
    draft.openTurnIds = [];
    draft.recoveryTurnId = undefined;
    return ctx.silent ? draft : undefined;
  })
  .on(ContextClear, (s, _e, ctx) => {
    const draft = ensureMutableTurnState(s, ctx.silent);
    draft.anchorTurnIds = [];
    draft.activeTurnIds = [];
    draft.openTurnIds = [];
    draft.recoveryTurnId = undefined;
    return ctx.silent ? draft : undefined;
  })
  .on(TurnCancel, (s, e, ctx) => {
    if (e.target === undefined || e.turnId === undefined) return;
    if (e.turnId < s.nextTurnId) return;
    const draft = ensureMutableTurnState(s, ctx.silent);
    draft.cancelledTurnIds.push(e.turnId);
    advanceTurnClockMutable(draft, draft.nextTurnId);
    return ctx.silent ? draft : undefined;
  })
  .on(TurnEnded, (s, e, ctx) => {
    const draft = ensureMutableTurnState(s, ctx.silent);
    if (e.turnId >= draft.nextTurnId) advanceTurnClockMutable(draft, e.turnId + 1);
    const authorized = e.turnId === draft.authorizedInputTurnId;
    const recoveredInterrupted = e.reason === 'completed' && draft.recoveryTurnId !== undefined && e.turnId === draft.recoveryTurnId;
    if (draft.recoveryTurnId === e.turnId) draft.recoveryTurnId = undefined;
    const open = draft.openTurnIds;
    if (open === undefined) {
      draft.openTurnIds = [];
    } else if (open.length > 0) {
      let removed = false;
      for (let i = open.length - 1; i >= 0; i -= 1) {
        if (open[i] === e.turnId || (recoveredInterrupted && open[i]! <= e.turnId)) {
          open.splice(i, 1);
          removed = true;
        }
      }
      if (removed && ctx.silent) silentTurnIdIndex.delete(open);
    }
    if (authorized) draft.authorizedInputTurnId = undefined;
    if (e.reason === 'cancelled') {
      draft.heldCancelledTurns[e.turnId] = true;
    } else if (e.reason === 'completed' && authorized) {
      draft.heldCancelledTurns = {};
    }
    draft.lastEnded = { turnId: e.turnId, reason: e.reason, error: e.error, durationMs: e.durationMs };
    return ctx.silent ? draft : undefined;
  });

function advanceTurnClockMutable(state: MutableTurnModelState, nextTurnId: number): void {
  if (state.cancelledTurnIds.length === 0) {
    state.nextTurnId = nextTurnId;
    return;
  }
  const pendingCancellations = new Set<number>();
  for (let i = 0; i < state.cancelledTurnIds.length; i += 1) {
    const turnId = state.cancelledTurnIds[i]!;
    if (turnId >= nextTurnId) pendingCancellations.add(turnId);
  }
  while (pendingCancellations.delete(nextTurnId)) nextTurnId += 1;
  state.nextTurnId = nextTurnId;
  state.cancelledTurnIds = [...pendingCancellations].toSorted((a, b) => a - b);
}
