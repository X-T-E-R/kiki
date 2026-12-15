/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { z } from 'zod';

import {
  BranchBase,
  ContextAppendLoopEvent,
  ContextAppendMessage,
  ContextApplyCompaction,
  ContextClear,
  ContextUndo,
} from '#/agent/contextMemory/contextEvents';
import { contextMemoryKey, contextRevisionKey } from '#/agent/contextMemory/contextOps';
import { trimToSettledContextMessages } from '#/agent/contextMemory/settledTrim';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { TurnStarted } from '#/agent/loop/turnEvents';
import { TurnPrompt, turnKey } from '#/agent/loop/turnOps';
import type { IAgentStateService } from '#/agent/state/agentState';
import { Event2, registerEvent2Class } from '#/app/event/event2';
import { defineState } from '#/state/state';

export const PLUGIN_TOOL_CONTEXT_VERSION = 1 as const;

export const pluginToolContextTouchReasonSchema = z.enum([
  'tool_select_load',
  'tool_select_search',
  'tool_select_already_available',
  'tool_correction',
  'tool_schema_landed',
  'tool_call',
  'explicit_lease',
  'branch_inherit',
]);

export type PluginToolContextTouchReason = z.infer<typeof pluginToolContextTouchReasonSchema>;

const pluginToolContextTouchedSchema = z.object({
  version: z.literal(PLUGIN_TOOL_CONTEXT_VERSION),
  owner: z.string().min(1),
  reason: pluginToolContextTouchReasonSchema,
  toolNames: z.array(z.string().min(1)).optional(),
}).strict();

/** Durable world-time fact recording the first attributable plugin tool-context touch for an agent. */
export class PluginToolContextTouched extends Event2<z.infer<typeof pluginToolContextTouchedSchema>> {
  static override readonly type = 'plugin.tool_context_touched';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = pluginToolContextTouchedSchema;
}
export interface PluginToolContextTouched extends z.infer<typeof pluginToolContextTouchedSchema> {}
registerEvent2Class(PluginToolContextTouched);

const pluginToolContextSeededSchema = z.object({
  version: z.literal(PLUGIN_TOOL_CONTEXT_VERSION),
  seed: z.enum(['fresh', 'compact', 'verbatim']),
  lineageComplete: z.boolean(),
  touchedOwners: z.array(z.string().min(1)),
}).strict();

/** Durable branch-creation fact certifying inherited plugin tool-context lineage and touched owners up to the branch anchor. */
export class PluginToolContextSeeded extends Event2<z.infer<typeof pluginToolContextSeededSchema>> {
  static override readonly type = 'plugin.tool_context_seeded';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = pluginToolContextSeededSchema;
}
export interface PluginToolContextSeeded extends z.infer<typeof pluginToolContextSeededSchema> {}
registerEvent2Class(PluginToolContextSeeded);

const pluginToolContextCallRejectedSchema = z.object({
  version: z.literal(PLUGIN_TOOL_CONTEXT_VERSION),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
}).strict();

/** Durable world-time fact recording a plugin-shaped tool call that was rejected, vetoed, or skipped before execution. */
export class PluginToolContextCallRejected extends Event2<z.infer<typeof pluginToolContextCallRejectedSchema>> {
  static override readonly type = 'plugin.tool_context_call_rejected';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = pluginToolContextCallRejectedSchema;
}
export interface PluginToolContextCallRejected extends z.infer<typeof pluginToolContextCallRejectedSchema> {}
registerEvent2Class(PluginToolContextCallRejected);

const unrecordedPluginToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
}).strict();

const pluginToolContextTouchAnchorSchema = z.object({
  turnId: z.number().int().nonnegative().optional(),
  messageId: z.string().min(1).optional(),
}).strict();

export type PluginToolContextTouchAnchor = z.infer<typeof pluginToolContextTouchAnchorSchema>;

const pluginToolContextStateSchema = z.object({
  version: z.literal(PLUGIN_TOOL_CONTEXT_VERSION),
  lineage: z.enum(['complete', 'incomplete']),
  touchedOwners: z.array(z.string().min(1)),
  firstTouchAnchors: z.record(z.string(), pluginToolContextTouchAnchorSchema),
  currentTurnId: z.number().int().nonnegative().optional(),
  lastMessageId: z.string().min(1).optional(),
  sawUnrecordedPluginTool: z.boolean().optional(),
  resolvedPluginTools: z.array(z.string().min(1)).optional(),
  unrecordedPluginTools: z.array(z.string().min(1)).optional(),
  unrecordedPluginToolCalls: z.array(unrecordedPluginToolCallSchema).optional(),
  rejectedPluginToolCallIds: z.array(z.string().min(1)).optional(),
}).strict();

export type PluginToolContextState = z.infer<typeof pluginToolContextStateSchema>;

export interface PluginToolContextReadState {
  readonly version: typeof PLUGIN_TOOL_CONTEXT_VERSION;
  readonly lineage: 'complete' | 'incomplete';
  readonly touchedOwners: readonly string[];
  readonly firstTouchAnchors: Readonly<Record<string, {
    readonly turnId?: number;
    readonly messageId?: string;
  }>>;
  readonly currentTurnId?: number;
  readonly lastMessageId?: string;
  readonly sawUnrecordedPluginTool?: boolean;
  readonly resolvedPluginTools?: readonly string[];
  readonly unrecordedPluginTools?: readonly string[];
  readonly unrecordedPluginToolCalls?: readonly { readonly id: string; readonly name: string }[];
  readonly rejectedPluginToolCallIds?: readonly string[];
}

export interface BranchPluginToolContextSeedInput {
  readonly mode: 'fresh' | 'compact' | 'verbatim';
  readonly parentState: PluginToolContextReadState | undefined;
  readonly parentHistory: readonly ContextMessage[];
  readonly baseAnchor?: {
    readonly turnId?: number;
    readonly messageId?: string;
  };
}

export interface BranchPluginToolContextSeed {
  readonly lineageComplete: boolean;
  readonly touchedOwners: string[];
}

function compareStableStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function uniqueSortedStrings(values: readonly string[]): string[] {
  return [...new Set(values)].toSorted(compareStableStrings);
}

function parseNonNegativeTurnId(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function isLegacyPluginToolName(name: string): boolean {
  return name.startsWith('plugin__') || name.startsWith('mcp__plugin-');
}

function isForeignOriginKind(kind: string | undefined): boolean {
  return kind === 'external_client' || kind === 'external_record' || kind === 'external_thread';
}

function initialPluginToolContextState(): PluginToolContextState {
  return {
    version: PLUGIN_TOOL_CONTEXT_VERSION,
    lineage: 'complete',
    touchedOwners: [],
    firstTouchAnchors: {},
  };
}

function recordUnrecordedLegacyTool(state: PluginToolContextState, name: string): void {
  if (!isLegacyPluginToolName(name)) return;
  if (state.resolvedPluginTools?.includes(name) === true) return;
  const list = state.unrecordedPluginTools ?? [];
  if (!list.includes(name)) {
    list.push(name);
    list.sort(compareStableStrings);
  }
  state.unrecordedPluginTools = list;
  state.sawUnrecordedPluginTool = true;
}

function recordUnrecordedLegacyToolCall(
  state: PluginToolContextState,
  toolCallId: string | undefined,
  name: string,
): void {
  if (!isLegacyPluginToolName(name)) return;
  if (state.resolvedPluginTools?.includes(name) === true) return;
  if (toolCallId === undefined || toolCallId.length === 0) {
    recordUnrecordedLegacyTool(state, name);
    return;
  }
  if (state.rejectedPluginToolCallIds?.includes(toolCallId) === true) return;
  const calls = state.unrecordedPluginToolCalls ?? [];
  if (!calls.some((entry) => entry.id === toolCallId)) {
    calls.push({ id: toolCallId, name });
    calls.sort((a, b) => compareStableStrings(a.id, b.id));
  }
  state.unrecordedPluginToolCalls = calls;
  state.sawUnrecordedPluginTool = true;
}

function syncTrackedUnrecordedFlag(state: PluginToolContextState): void {
  const hasTools = (state.unrecordedPluginTools?.length ?? 0) > 0;
  const hasCalls = (state.unrecordedPluginToolCalls?.length ?? 0) > 0;
  if (!hasTools) state.unrecordedPluginTools = undefined;
  if (!hasCalls) state.unrecordedPluginToolCalls = undefined;
  state.sawUnrecordedPluginTool = hasTools || hasCalls ? true : undefined;
}

function clearPendingUnrecordedEvidence(state: PluginToolContextState): void {
  state.sawUnrecordedPluginTool = undefined;
  state.unrecordedPluginTools = undefined;
  state.unrecordedPluginToolCalls = undefined;
  state.rejectedPluginToolCallIds = undefined;
}

function hasUnresolvedLegacyPluginTools(state: PluginToolContextReadState): boolean {
  return (
    state.sawUnrecordedPluginTool === true ||
    (state.unrecordedPluginTools?.length ?? 0) > 0 ||
    (state.unrecordedPluginToolCalls?.length ?? 0) > 0
  );
}

function ensureMutablePluginToolContext(
  state: PluginToolContextState,
  silent: boolean,
): PluginToolContextState {
  if (!silent || !Object.isFrozen(state)) return state;
  const copy: PluginToolContextState = {
    ...state,
    touchedOwners: [...state.touchedOwners],
    firstTouchAnchors: { ...state.firstTouchAnchors },
  };
  if (state.resolvedPluginTools !== undefined) copy.resolvedPluginTools = [...state.resolvedPluginTools];
  if (state.unrecordedPluginTools !== undefined) copy.unrecordedPluginTools = [...state.unrecordedPluginTools];
  if (state.unrecordedPluginToolCalls !== undefined) copy.unrecordedPluginToolCalls = [...state.unrecordedPluginToolCalls];
  if (state.rejectedPluginToolCallIds !== undefined) copy.rejectedPluginToolCallIds = [...state.rejectedPluginToolCallIds];
  return copy;
}

/** Agent-scope replayable projection of plugin tool-context lineage and touched owner namespaces. */
export const pluginToolContextKey = defineState(
  'plugin.toolContext',
  initialPluginToolContextState,
)
  .replayable({
    schema: pluginToolContextStateSchema,
    directSilentFold: true,
    migrateMissingFromCheckpoint: (readState) => {
      const history = readState(contextMemoryKey);
      const revision = readState(contextRevisionKey);
      const turn = readState(turnKey);
      const noPriorTurns =
        turn !== undefined
        && turn.nextTurnId === 0
        && turn.lastEnded === undefined
        && (turn.activeTurnIds === undefined || turn.activeTurnIds.length === 0)
        && (turn.openTurnIds === undefined || turn.openTurnIds.length === 0);
      if (history !== undefined && history.length === 0 && revision === 0 && noPriorTurns) {
        return initialPluginToolContextState();
      }
      const migrated: PluginToolContextState = {
        version: PLUGIN_TOOL_CONTEXT_VERSION,
        lineage: 'incomplete',
        touchedOwners: [],
        firstTouchAnchors: {},
      };
      if (history !== undefined) {
        for (const message of history) {
          if (message.source?.turnId !== undefined) migrated.currentTurnId = message.source.turnId;
          if (message.id !== undefined && message.id.length > 0) migrated.lastMessageId = message.id;
        }
      }
      if (migrated.currentTurnId === undefined && turn !== undefined && turn.nextTurnId > 0) {
        migrated.currentTurnId = turn.nextTurnId - 1;
      }
      return migrated;
    },
  })
  .on(PluginToolContextTouched, (state, event, ctx) => {
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    if (!draft.touchedOwners.includes(event.owner)) {
      draft.touchedOwners.push(event.owner);
      draft.touchedOwners.sort(compareStableStrings);
      const anchor: { turnId?: number; messageId?: string } = {};
      if (draft.currentTurnId !== undefined) anchor.turnId = draft.currentTurnId;
      if (draft.lastMessageId !== undefined) anchor.messageId = draft.lastMessageId;
      draft.firstTouchAnchors[event.owner] = anchor;
    }
    if (event.toolNames !== undefined && event.toolNames.length > 0) {
      const resolved = new Set(draft.resolvedPluginTools ?? []);
      for (const name of event.toolNames) resolved.add(name);
      draft.resolvedPluginTools = [...resolved].toSorted(compareStableStrings);
      const hadTracked =
        (draft.unrecordedPluginTools?.length ?? 0) > 0 || (draft.unrecordedPluginToolCalls?.length ?? 0) > 0;
      if (draft.unrecordedPluginTools !== undefined) {
        const remaining = draft.unrecordedPluginTools.filter((name) => !resolved.has(name));
        draft.unrecordedPluginTools = remaining.length > 0 ? remaining : undefined;
      }
      if (draft.unrecordedPluginToolCalls !== undefined) {
        const remainingCalls = draft.unrecordedPluginToolCalls.filter((entry) => !resolved.has(entry.name));
        draft.unrecordedPluginToolCalls = remainingCalls.length > 0 ? remainingCalls : undefined;
      }
      if (hadTracked) syncTrackedUnrecordedFlag(draft);
    }
    return ctx.silent ? draft : undefined;
  })
  .on(PluginToolContextCallRejected, (state, event, ctx) => {
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    const rejected = draft.rejectedPluginToolCallIds ?? [];
    if (!rejected.includes(event.toolCallId)) {
      rejected.push(event.toolCallId);
      rejected.sort(compareStableStrings);
    }
    draft.rejectedPluginToolCallIds = rejected;
    if (draft.unrecordedPluginToolCalls !== undefined) {
      const before = draft.unrecordedPluginToolCalls.length;
      const remaining = draft.unrecordedPluginToolCalls.filter((entry) => entry.id !== event.toolCallId);
      if (remaining.length !== before) {
        draft.unrecordedPluginToolCalls = remaining.length > 0 ? remaining : undefined;
        syncTrackedUnrecordedFlag(draft);
      }
    }
    return ctx.silent ? draft : undefined;
  })
  .on(PluginToolContextSeeded, (_state, event) => {
    if (event.seed === 'fresh') return initialPluginToolContextState();
    return {
      version: PLUGIN_TOOL_CONTEXT_VERSION,
      lineage: event.lineageComplete ? 'complete' : 'incomplete',
      touchedOwners: uniqueSortedStrings(event.touchedOwners),
      firstTouchAnchors: {},
    };
  })
  .on(BranchBase, (state, event, ctx) => {
    if (event.seed === 'fresh') return initialPluginToolContextState();
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    draft.lineage = 'incomplete';
    clearPendingUnrecordedEvidence(draft);
    return ctx.silent ? draft : undefined;
  })
  .on(TurnPrompt, (state, event, ctx) => {
    if (event.turnId === undefined || event.turnId === state.currentTurnId) return;
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    draft.currentTurnId = event.turnId;
    return ctx.silent ? draft : undefined;
  })
  .on(TurnStarted, (state, event, ctx) => {
    if (event.turnId === state.currentTurnId) return;
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    draft.currentTurnId = event.turnId;
    return ctx.silent ? draft : undefined;
  })
  .on(ContextAppendMessage, (state, { message }, ctx) => {
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    if (message.source?.turnId !== undefined) draft.currentTurnId = message.source.turnId;
    if (message.id !== undefined && message.id.length > 0) draft.lastMessageId = message.id;
    const originKind = message.origin?.kind;
    if (
      isForeignOriginKind(originKind) ||
      message.inheritedSeed === true ||
      originKind === 'compaction_summary'
    ) {
      draft.lineage = 'incomplete';
    }
    if (message.inheritedSeed !== true) {
      for (const tool of message.tools ?? []) recordUnrecordedLegacyTool(draft, tool.name);
      for (const call of message.toolCalls ?? []) recordUnrecordedLegacyToolCall(draft, call.id, call.name);
    }
    return ctx.silent ? draft : undefined;
  })
  .on(ContextAppendLoopEvent, (state, { event }, ctx) => {
    if (event.type === 'content.part' || event.type === 'tool.result') return;
    const turnId = parseNonNegativeTurnId(event.turnId);
    const turnChanged = turnId !== undefined && turnId !== state.currentTurnId;
    const isLegacyCall = event.type === 'tool.call' && isLegacyPluginToolName(event.name);
    if (!turnChanged && !isLegacyCall) return;
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    if (turnChanged) draft.currentTurnId = turnId;
    if (isLegacyCall) {
      recordUnrecordedLegacyToolCall(draft, event.toolCallId, event.name);
    }
    return ctx.silent ? draft : undefined;
  })
  .on(ContextApplyCompaction, (state, _event, ctx) => {
    if (!hasUnresolvedLegacyPluginTools(state)) return;
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    draft.lineage = 'incomplete';
    clearPendingUnrecordedEvidence(draft);
    return ctx.silent ? draft : undefined;
  })
  .on(ContextClear, (state, _event, ctx) => {
    if (!hasUnresolvedLegacyPluginTools(state)) return;
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    draft.lineage = 'incomplete';
    clearPendingUnrecordedEvidence(draft);
    return ctx.silent ? draft : undefined;
  })
  .on(ContextUndo, (state, _event, ctx) => {
    if (!hasUnresolvedLegacyPluginTools(state)) return;
    const draft = ensureMutablePluginToolContext(state, ctx.silent);
    draft.lineage = 'incomplete';
    clearPendingUnrecordedEvidence(draft);
    return ctx.silent ? draft : undefined;
  });

/** Reads the replayable plugin tool-context projection when contributed to an agent state registry. */
export function readPluginToolContextState(
  states: (Pick<IAgentStateService, 'get'> & { readonly has?: IAgentStateService['has'] }) | undefined,
): PluginToolContextReadState | undefined {
  if (states === undefined) return undefined;
  if (typeof states.has === 'function' && !states.has(pluginToolContextKey)) return undefined;
  return states.get(pluginToolContextKey);
}

function indexMessageIds(messages: readonly ContextMessage[]): ReadonlyMap<string, number> {
  const indexes = new Map<string, number>();
  for (let i = 0; i < messages.length; i += 1) {
    const id = messages[i]?.id;
    if (id !== undefined && id.length > 0) indexes.set(id, i);
  }
  return indexes;
}

function maxTurnIdOf(messages: readonly ContextMessage[]): number | undefined {
  let max: number | undefined;
  for (const message of messages) {
    const turnId = message.source?.turnId;
    if (turnId !== undefined && (max === undefined || turnId > max)) max = turnId;
  }
  return max;
}

/** Resolves the inherited plugin tool-context lineage and touched owners for a new branch up to `baseAnchor`. */
export function resolveBranchPluginToolContextSeed(
  input: BranchPluginToolContextSeedInput,
): BranchPluginToolContextSeed {
  if (input.mode === 'fresh') {
    return { lineageComplete: true, touchedOwners: [] };
  }
  const parentState = input.parentState;
  if (parentState === undefined) {
    return { lineageComplete: false, touchedOwners: [] };
  }
  const settled = trimToSettledContextMessages(input.parentHistory);
  let lineageComplete = parentState.lineage === 'complete' && !hasUnresolvedLegacyPluginTools(parentState);
  if (settled.length === 0 && input.parentHistory.length === 0) {
    return {
      lineageComplete,
      touchedOwners: uniqueSortedStrings(parentState.touchedOwners),
    };
  }
  const baseAnchor = input.baseAnchor;
  if (baseAnchor === undefined) {
    if (settled.length > 0) {
      return {
        lineageComplete: false,
        touchedOwners: uniqueSortedStrings(parentState.touchedOwners),
      };
    }
    if (parentState.touchedOwners.length === 0) {
      return { lineageComplete, touchedOwners: [] };
    }
    const inheritedPreTurn: string[] = [];
    for (const owner of parentState.touchedOwners) {
      const anchor = parentState.firstTouchAnchors[owner];
      if (anchor === undefined || (anchor.turnId === undefined && anchor.messageId === undefined)) {
        lineageComplete = false;
        inheritedPreTurn.push(owner);
      }
    }
    return {
      lineageComplete,
      touchedOwners: uniqueSortedStrings(inheritedPreTurn),
    };
  }

  const historyIndexes = indexMessageIds(input.parentHistory);
  const baseMessageIndex = baseAnchor.messageId === undefined
    ? undefined
    : historyIndexes.get(baseAnchor.messageId);
  const maxSettledTurnId = maxTurnIdOf(settled);
  const inherited: string[] = [];

  for (const owner of parentState.touchedOwners) {
    const anchor = parentState.firstTouchAnchors[owner];
    if (anchor === undefined) {
      inherited.push(owner);
      continue;
    }
    if (baseAnchor.turnId !== undefined && anchor.turnId !== undefined) {
      if (anchor.turnId < baseAnchor.turnId) {
        inherited.push(owner);
        continue;
      }
      if (anchor.turnId > baseAnchor.turnId) continue;
      if (anchor.messageId !== undefined && baseMessageIndex !== undefined) {
        const anchorIndex = historyIndexes.get(anchor.messageId);
        if (anchorIndex === undefined || anchorIndex <= baseMessageIndex) inherited.push(owner);
        continue;
      }
      inherited.push(owner);
      continue;
    }
    if (anchor.messageId !== undefined && baseAnchor.messageId !== undefined) {
      if (baseMessageIndex === undefined) {
        lineageComplete = false;
        continue;
      }
      const anchorIndex = historyIndexes.get(anchor.messageId);
      if (anchorIndex === undefined || anchorIndex <= baseMessageIndex) inherited.push(owner);
      continue;
    }
    if (anchor.turnId !== undefined && baseAnchor.turnId === undefined) {
      if (maxSettledTurnId !== undefined) {
        if (anchor.turnId <= maxSettledTurnId) inherited.push(owner);
      } else if (settled.length === input.parentHistory.length) {
        inherited.push(owner);
      } else {
        lineageComplete = false;
      }
      continue;
    }
    inherited.push(owner);
  }

  return {
    lineageComplete,
    touchedOwners: uniqueSortedStrings(inherited),
  };
}
