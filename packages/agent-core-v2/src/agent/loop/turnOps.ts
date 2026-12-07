/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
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
import { Event2, type SerializedEvent2 } from '#/app/event/event2';
import type { ContentPart } from '#/kosong/contract/message';
import { defineState } from '#/state/state';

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
  schema: z.custom<TurnModelState>().refine(
    (state) => Object.hasOwn(state, 'heldCancelledTurns') &&
      Object.hasOwn(state, 'openTurnIds') &&
      Array.isArray(state.openTurnIds) &&
      (state.lastEnded?.reason !== 'failed' || Object.hasOwn(state.lastEnded, 'error')),
  ),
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
