/**
 * Pure agent-tree / transcript-merge / history-cursor helpers for the GUI.
 * Callers (UI, controller) stay outside this module; nothing here mutates
 * inputs or depends on a not-yet-landed wire candidate.
 */

import type { SnapshotSubagent } from '@kiki/protocol';

type SnapshotNameSource = SnapshotSubagent['name_source'];

export const MAIN_AGENT_ID = 'main';

/**
 * Snapshot/live states plus the detached-task `background` presentation state.
 */
export type AgentStatus =
  | 'unknown'
  | 'idle'
  | 'lost'
  | 'running'
  | 'suspended'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'background';

const STATUS_AUTHORITY = {
  roster: 1,
  live: 2,
  task: 3,
} as const;

export interface AgentTokenUsage {
  readonly inputOther: number;
  readonly output: number;
  readonly inputCacheRead: number;
  readonly inputCacheCreation: number;
}

export interface AgentUsageSummary {
  readonly byModel?: Readonly<Record<string, AgentTokenUsage>>;
  readonly currentTurn?: AgentTokenUsage;
  readonly total?: AgentTokenUsage;
}

/**
 * Live session-view card. Structurally compatible with `SubagentBlock`
 * (same status union plus optional adapter fields). `parentAgentId` lets a
 * live-only source seed the parent link without a roster.
 */
export interface AgentLiveSource {
  readonly subagentId: string;
  readonly createdAt?: string;
  readonly parentAgentId?: string;
  readonly parentToolCallId?: string;
  readonly name: string;
  readonly label?: string;
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly contextTokens?: number;
  readonly maxContextTokens?: number;
  readonly usage?: AgentUsageSummary;
  readonly status: string;
  readonly description?: string;
  readonly summary?: string;
  readonly error?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  /**
   * Disposal boundary of the run this source describes: an ISO time at or
   * before which the run is stale, so it never counts as currently active.
   * A snapshot row kept after its agent was disposed (`live: false`) supplies
   * its own run start, letting a strictly later run revive the card.
   */
  readonly disposedAt?: string;
  readonly toolCallCount?: number;
  readonly toolCallCountKnown?: boolean;
  readonly toolCallCountAuthoritative?: boolean;
}

/**
 * REST roster descriptor. Minimal camelCase shape that a future wire adapter
 * can populate; `parentAgentId` is the authority for parent links.
 */
export interface AgentRosterDescriptor {
  readonly agentId: string;
  readonly createdAt?: string;
  readonly parentAgentId?: string;
  readonly parentToolCallId?: string;
  readonly name?: string;
  readonly label?: string;
  readonly isBranch?: boolean;
  readonly branchSeed?: 'fresh' | 'compact' | 'verbatim';
  readonly branchInitiator?: 'user' | 'agent';
  readonly toolsLocked?: boolean;
  readonly branchSealed?: boolean;
  readonly branchBaseTurnId?: number;
  readonly branchBaseMessageId?: string;
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly contextTokens?: number;
  readonly maxContextTokens?: number;
  readonly usage?: AgentUsageSummary;
  readonly status?: string;
  readonly statusSource?: 'metadata' | 'runtime';
  readonly nameSource?: SnapshotNameSource;
  readonly refreshing?: boolean;
  readonly refreshingUntil?: string;
  readonly detached?: boolean;
  readonly busy?: boolean;
  readonly toolCallCount?: number;
  readonly toolCallCountKnown?: boolean;
  readonly toolCallCountAuthoritative?: boolean;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly disposedAt?: string;
  readonly description?: string;
  readonly summary?: string;
  readonly error?: string;
}

/**
 * Task-list fallback (protocol `Task`, `AgentTaskInfo`, or a thin adapter).
 * Accepts both camelCase and the REST snake_case fields already on `Task`.
 */
export interface AgentTaskItem {
  readonly id?: string;
  readonly agentId?: string;
  readonly kind?: string;
  readonly description?: string;
  readonly name?: string;
  readonly explicitName?: string;
  readonly status?: string;
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly thinking_effort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly thinking_effort_explicit?: boolean;
  readonly executorId?: string;
  readonly executor_id?: string;
  readonly executorProtocol?: string;
  readonly executor_protocol?: string;
  readonly startedAt?: string;
  readonly started_at?: string;
  readonly endedAt?: string;
  readonly completed_at?: string;
  readonly summary?: string;
  readonly output_preview?: string;
  readonly error?: string;
  readonly stateReason?: string;
  readonly state_reason?: string;
  readonly parentAgentId?: string;
  readonly parent_agent_id?: string;
  readonly parentToolCallId?: string;
  readonly parent_tool_call_id?: string;
  readonly detached?: boolean;
}

export interface AgentTurnOutcome {
  readonly turnId: string;
  readonly state: 'failed' | 'cancelled';
  readonly endedAt?: string;
  readonly error?: string;
  readonly errorDetails?: string;
  readonly lastRetry?: {
    readonly failedAttempt: number;
    readonly maxAttempts: number;
    readonly errorName: string;
    readonly errorMessage: string;
  };
}

export interface AgentTreeNode {
  readonly agentId: string;
  /** Immutable entity birth; unknown for legacy agents, independent of the current run. */
  readonly createdAt?: string;
  readonly parentAgentId?: string;
  readonly parentToolCallId?: string;
  readonly name: string;
  readonly label: string;
  readonly isBranch?: boolean;
  readonly branchSeed?: 'fresh' | 'compact' | 'verbatim';
  readonly branchInitiator?: 'user' | 'agent';
  readonly toolsLocked?: boolean;
  readonly branchSealed?: boolean;
  readonly branchBaseTurnId?: number;
  readonly branchBaseMessageId?: string;
  readonly nameSource?: SnapshotNameSource;
  readonly statusSource?: SnapshotSubagent['status_source'];
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly contextTokens?: number;
  readonly maxContextTokens?: number;
  readonly usage?: AgentUsageSummary;
  readonly status: AgentStatus;
  readonly refreshing?: boolean;
  readonly refreshingUntil?: string;
  readonly busy: boolean;
  readonly toolCallCount: number;
  readonly toolCallCountKnown?: boolean;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly description?: string;
  readonly summary?: string;
  readonly error?: string;
  readonly turnOutcome?: AgentTurnOutcome;
  readonly childIds: readonly string[];
}

interface AgentTranscriptMetaFields {
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly contextTokens?: number;
  readonly maxContextTokens?: number;
  readonly usage?: AgentUsageSummary;
}

export interface AgentForest {
  readonly roots: readonly AgentTreeNode[];
  readonly byId: Readonly<Record<string, AgentTreeNode>>;
}

export interface AgentTimelineBlock {
  readonly id: string;
  readonly kind: string;
  readonly turnId?: string;
  readonly streaming?: boolean;
  readonly status?: string;
  readonly text?: string;
  readonly agentRefs?: unknown;
}

export interface AgentTranscriptPage extends AgentTranscriptMetaFields {
  readonly blocks: readonly AgentTimelineBlock[];
  readonly hasMore: boolean;
  readonly oldestTurnId?: string;
  readonly seq?: number;
  readonly busy?: boolean;
  readonly toolCallCount?: number;
}

export interface AgentLiveTranscript extends AgentTranscriptMetaFields {
  readonly blocks: readonly AgentTimelineBlock[];
  readonly busy?: boolean;
  readonly toolCallCount?: number;
}

export interface AgentTranscriptFallback {
  readonly blocks?: readonly AgentTimelineBlock[];
  readonly busy?: boolean;
  readonly toolCallCount?: number;
}

export type AgentLiveTranscriptInput = readonly AgentTimelineBlock[] | AgentLiveTranscript;

export interface MergedAgentTranscript extends AgentTranscriptMetaFields {
  readonly blocks: readonly AgentTimelineBlock[];
  readonly hasMore: boolean;
  readonly oldestTurnId?: string;
  readonly seq?: number;
  readonly busy: boolean;
  readonly toolCallCount: number;
}

export interface AgentHistoryCursor {
  readonly hasMore: boolean;
  readonly oldestTurnId?: string;
  readonly seq?: number;
}

interface DraftNode {
  agentId: string;
  numericId: number;
  createdAt: string | undefined;
  parentAgentId: string | undefined;
  rosterParentAgentId: string | undefined;
  parentToolCallId: string | undefined;
  name: string | undefined;
  label: string | undefined;
  isBranch: boolean | undefined;
  branchSeed: ('fresh' | 'compact' | 'verbatim') | undefined;
  branchInitiator: ('user' | 'agent') | undefined;
  toolsLocked: boolean | undefined;
  branchSealed: boolean | undefined;
  branchBaseTurnId: number | undefined;
  branchBaseMessageId: string | undefined;
  model: string | undefined;
  thinkingEffort: string | undefined;
  thinkingEffortExplicit: boolean | undefined;
  executorId: string | undefined;
  executorProtocol: string | undefined;
  contextTokens: number | undefined;
  maxContextTokens: number | undefined;
  usage: AgentUsageSummary | undefined;
  status: AgentStatus | undefined;
  refreshing: boolean | undefined;
  refreshingUntil: string | undefined;
  statusAuthority: number;
  statusStartedAt: number | undefined;
  statusEndedAt: number | undefined;
  taskId: string | undefined;
  taskKind: string | undefined;
  disposedAt: number | undefined;
  busy: boolean | undefined;
  toolCallCount: number;
  toolCallCountKnown: boolean;
  toolCallCountAuthoritative: boolean;
  startedAt: string | undefined;
  startedAtMs: number;
  endedAt: string | undefined;
  description: string | undefined;
  summary: string | undefined;
  error: string | undefined;
}

function agentNumericId(id: string): number {
  if (!id.startsWith('agent-') || id.length <= 6) return -1;
  let value = 0;
  for (let index = 6; index < id.length; index += 1) {
    const digit = id.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) return -1;
    value = value * 10 + digit;
  }
  return Number.isSafeInteger(value) ? value : -1;
}

export function compareAgentIds(a: string, b: string): number {
  if (a === b) return 0;
  if (a === MAIN_AGENT_ID) return -1;
  if (b === MAIN_AGENT_ID) return 1;
  const na = agentNumericId(a);
  const nb = agentNumericId(b);
  if (na >= 0 && nb >= 0) return na - nb;
  if (na >= 0) return -1;
  if (nb >= 0) return 1;
  return a < b ? -1 : 1;
}

/**
 * Sibling/root ordering for the rail: newest-started first so freshly spawned
 * agents surface at the top. Nodes without a usable startedAt sink below
 * timestamped ones, and ties (or fully untimestamped sets) keep the stable
 * agent-id order — `main` always leads a root list.
 */
function compareDraftsByRecency(a: DraftNode, b: DraftNode): number {
  if (a.agentId === MAIN_AGENT_ID) return b.agentId === MAIN_AGENT_ID ? 0 : -1;
  if (b.agentId === MAIN_AGENT_ID) return 1;
  const aTime = a.startedAtMs;
  const bTime = b.startedAtMs;
  const aHas = Number.isFinite(aTime);
  const bHas = Number.isFinite(bTime);
  if (aHas && bHas && aTime !== bTime) return bTime - aTime;
  if (aHas !== bHas) return aHas ? -1 : 1;
  if (a.numericId >= 0 && b.numericId >= 0) return a.numericId - b.numericId;
  if (a.numericId >= 0) return -1;
  if (b.numericId >= 0) return 1;
  return a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0;
}

function createById(): Record<string, AgentTreeNode> {
  return Object.create(null) as Record<string, AgentTreeNode>;
}

function emptyForest(): AgentForest {
  return {
    roots: Object.freeze([]),
    byId: Object.freeze(createById()),
  };
}

/**
 * Content-level forest equality for identity stabilization: consumers that
 * rebuild the forest on every publish (SessionView's useMemo over the whole
 * session state) can keep returning the PREVIOUS forest object while nothing
 * material changed, so memoized transcript rows keyed on `forest` identity
 * are not broken by unrelated streaming deltas.
 */
function tokenUsageEqual(a: AgentTokenUsage | undefined, b: AgentTokenUsage | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.inputOther === b.inputOther &&
      a.output === b.output &&
      a.inputCacheRead === b.inputCacheRead &&
      a.inputCacheCreation === b.inputCacheCreation)
  );
}

function usageSummaryEqual(a: AgentUsageSummary | undefined, b: AgentUsageSummary | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (!tokenUsageEqual(a.currentTurn, b.currentTurn) || !tokenUsageEqual(a.total, b.total)) return false;
  const aModels = Object.keys(a.byModel ?? {});
  const bModels = Object.keys(b.byModel ?? {});
  return (
    aModels.length === bModels.length &&
    aModels.every((model) => tokenUsageEqual(a.byModel?.[model], b.byModel?.[model]))
  );
}

export function agentTreeNodesEqual(a: AgentTreeNode, b: AgentTreeNode): boolean {
  if (a === b) return true;
  return (
    a.agentId === b.agentId &&
    a.createdAt === b.createdAt &&
    a.parentAgentId === b.parentAgentId &&
    a.parentToolCallId === b.parentToolCallId &&
    a.name === b.name &&
    a.label === b.label &&
    a.isBranch === b.isBranch &&
    a.branchSeed === b.branchSeed &&
    a.branchInitiator === b.branchInitiator &&
    a.toolsLocked === b.toolsLocked &&
    a.branchSealed === b.branchSealed &&
    a.branchBaseTurnId === b.branchBaseTurnId &&
    a.branchBaseMessageId === b.branchBaseMessageId &&
    a.nameSource === b.nameSource &&
    a.statusSource === b.statusSource &&
    a.model === b.model &&
    a.thinkingEffort === b.thinkingEffort &&
    a.thinkingEffortExplicit === b.thinkingEffortExplicit &&
    a.executorId === b.executorId &&
    a.executorProtocol === b.executorProtocol &&
    a.contextTokens === b.contextTokens &&
    a.maxContextTokens === b.maxContextTokens &&
    usageSummaryEqual(a.usage, b.usage) &&
    a.status === b.status &&
    a.refreshing === b.refreshing &&
    a.refreshingUntil === b.refreshingUntil &&
    a.busy === b.busy &&
    a.toolCallCount === b.toolCallCount &&
    a.toolCallCountKnown === b.toolCallCountKnown &&
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt &&
    a.description === b.description &&
    a.summary === b.summary &&
    a.error === b.error &&
    a.turnOutcome?.turnId === b.turnOutcome?.turnId &&
    a.turnOutcome?.state === b.turnOutcome?.state &&
    a.turnOutcome?.error === b.turnOutcome?.error &&
    a.turnOutcome?.errorDetails === b.turnOutcome?.errorDetails &&
    a.turnOutcome?.endedAt === b.turnOutcome?.endedAt &&
    a.turnOutcome?.lastRetry?.failedAttempt === b.turnOutcome?.lastRetry?.failedAttempt &&
    a.turnOutcome?.lastRetry?.maxAttempts === b.turnOutcome?.lastRetry?.maxAttempts &&
    a.turnOutcome?.lastRetry?.errorName === b.turnOutcome?.lastRetry?.errorName &&
    a.turnOutcome?.lastRetry?.errorMessage === b.turnOutcome?.lastRetry?.errorMessage &&
    a.childIds.length === b.childIds.length &&
    a.childIds.every((id, index) => id === b.childIds[index])
  );
}

export function agentForestsEqual(a: AgentForest, b: AgentForest): boolean {
  if (a === b) return true;
  if (a.roots.length !== b.roots.length) return false;
  const aIds = Object.keys(a.byId);
  const bIds = Object.keys(b.byId);
  if (aIds.length !== bIds.length) return false;
  for (const id of aIds) {
    const aNode = a.byId[id];
    const bNode = b.byId[id];
    if (aNode === undefined || bNode === undefined || !agentTreeNodesEqual(aNode, bNode)) {
      return false;
    }
  }
  return a.roots.every((root, index) => root.agentId === b.roots[index]?.agentId);
}

/**
 * Structurally share an agent forest across roster/live rebuilds. Unchanged
 * historical branches keep their node references; a changed descendant also
 * refreshes each ancestor reference so a memoized row can compare only its
 * node and still know whether any nested row needs new props.
 */
export function stabilizeAgentForest(
  previous: AgentForest | undefined,
  next: AgentForest,
): AgentForest {
  if (previous === undefined || previous === next) return next;

  const byId = createById();
  const visiting = new Set<string>();
  const stabilizeNode = (agentId: string): AgentTreeNode | undefined => {
    const cached = byId[agentId];
    if (cached !== undefined) return cached;
    const nextNode = next.byId[agentId];
    if (nextNode === undefined) return undefined;
    if (visiting.has(agentId)) {
      byId[agentId] = nextNode;
      return nextNode;
    }
    visiting.add(agentId);
    const previousNode = previous.byId[agentId];
    let descendantsStable = previousNode !== undefined;
    for (const childId of nextNode.childIds) {
      const child = stabilizeNode(childId);
      if (child === undefined || child !== previous.byId[childId]) descendantsStable = false;
    }
    visiting.delete(agentId);
    const stable =
      previousNode !== undefined &&
      descendantsStable &&
      agentTreeNodesEqual(previousNode, nextNode)
        ? previousNode
        : nextNode;
    byId[agentId] = stable;
    return stable;
  };

  const nextIds = Object.keys(next.byId);
  for (const root of next.roots) stabilizeNode(root.agentId);
  for (const agentId of nextIds) stabilizeNode(agentId);

  const roots = next.roots.map((root) => byId[root.agentId]!);
  const previousIds = Object.keys(previous.byId);
  const allNodesStable =
    previousIds.length === nextIds.length &&
    nextIds.every((agentId) => byId[agentId] === previous.byId[agentId]);
  const rootsStable =
    roots.length === previous.roots.length &&
    roots.every((root, index) => root === previous.roots[index]);
  if (allNodesStable && rootsStable) return previous;
  return { roots: rootsStable ? previous.roots : roots, byId };
}

export function buildAgentForest(
  subagentBlocks: readonly AgentLiveSource[],
  roster?: readonly AgentRosterDescriptor[],
  taskItems?: readonly AgentTaskItem[],
): AgentForest {
  const drafts = new Map<string, DraftNode>();
  const now = Date.now();

  for (const task of latestTasksByAgent(taskItems ?? [])) {
    const agentId = taskAgentId(task)!;
    const draft = ensureDraft(drafts, agentId);
    applyTaskFallback(draft, task);
  }

  for (const entry of roster ?? []) {
    if (!present(entry.agentId)) continue;
    const draft = ensureDraft(drafts, entry.agentId);
    applyRoster(draft, entry, now);
  }

  for (const block of subagentBlocks) {
    if (!present(block.subagentId)) continue;
    const draft = ensureDraft(drafts, block.subagentId);
    applyLiveBlock(draft, block);
  }

  if (drafts.size === 0) return emptyForest();

  for (const draft of drafts.values()) {
    const hintedParent = draft.rosterParentAgentId ?? draft.parentAgentId;
    if (hintedParent === MAIN_AGENT_ID && !drafts.has(MAIN_AGENT_ID)) {
      ensureDraft(drafts, MAIN_AGENT_ID);
    }
  }

  const parentOf = new Map<string, string | undefined>();
  for (const draft of drafts.values()) {
    parentOf.set(draft.agentId, resolveParent(draft, drafts));
  }
  breakCycles(parentOf);

  const childIds = new Map<string, string[]>();
  for (const agentId of drafts.keys()) childIds.set(agentId, []);
  const rootIds: string[] = [];
  for (const [agentId, parentId] of parentOf) {
    if (parentId === undefined) {
      rootIds.push(agentId);
      continue;
    }
    childIds.get(parentId)!.push(agentId);
  }

  const byRecency = (a: string, b: string): number =>
    compareDraftsByRecency(drafts.get(a)!, drafts.get(b)!);
  for (const children of childIds.values()) children.sort(byRecency);
  rootIds.sort(byRecency);

  if (drafts.has(MAIN_AGENT_ID) && !parentOf.get(MAIN_AGENT_ID)) {
    const synthetic = drafts.get(MAIN_AGENT_ID)!;
    if (synthetic.status === undefined) {
      const kids = childIds.get(MAIN_AGENT_ID) ?? [];
      synthetic.status = kids.some((id) => {
        const child = drafts.get(id);
        return child !== undefined && isActiveStatus(child.status ?? 'completed');
      })
        ? 'running'
        : 'completed';
    }
  }

  const byId = createById();
  for (const draft of drafts.values()) {
    const parentAgentId = parentOf.get(draft.agentId);
    const name = present(draft.name) ? draft.name : draft.agentId;
    const status = draft.status ?? 'unknown';
    const node: AgentTreeNode = {
      agentId: draft.agentId,
      createdAt: draft.createdAt,
      parentAgentId,
      parentToolCallId: draft.parentToolCallId,
      name,
      label: present(draft.label) ? draft.label : name,
      isBranch: draft.isBranch,
      branchSeed: draft.branchSeed,
      branchInitiator: draft.branchInitiator,
      toolsLocked: draft.toolsLocked,
      branchSealed: draft.branchSealed,
      branchBaseTurnId: draft.branchBaseTurnId,
      branchBaseMessageId: draft.branchBaseMessageId,
      model: draft.model,
      thinkingEffort: draft.thinkingEffort,
      thinkingEffortExplicit: draft.thinkingEffortExplicit,
      executorId: draft.executorId,
      executorProtocol: draft.executorProtocol,
      contextTokens: draft.contextTokens,
      maxContextTokens: draft.maxContextTokens,
      usage: draft.usage,
      status,
      refreshing: draft.refreshing,
      refreshingUntil: draft.refreshingUntil,
      busy: busyFromStatus(status, draft.busy),
      toolCallCount: draft.toolCallCount,
      toolCallCountKnown: draft.toolCallCountKnown,
      startedAt: draft.startedAt,
      endedAt: draft.endedAt,
      description: draft.description,
      summary: draft.summary,
      error: draft.error,
      childIds: childIds.get(draft.agentId) ?? [],
    };
    byId[draft.agentId] = node;
  }

  return {
    roots: rootIds.map((id) => byId[id]!),
    byId,
  };
}

export function agentPath(forest: AgentForest, agentId: string): readonly AgentTreeNode[] {
  const start = forest.byId[agentId];
  if (start === undefined) return [];
  const upward: AgentTreeNode[] = [];
  const seen = new Set<string>();
  let current: AgentTreeNode | undefined = start;
  while (current !== undefined) {
    if (seen.has(current.agentId)) break;
    seen.add(current.agentId);
    upward.push(current);
    const parentId: string | undefined = current.parentAgentId;
    current = parentId === undefined ? undefined : forest.byId[parentId];
  }
  return upward.reverse();
}

export function agentChildren(forest: AgentForest, agentId: string): readonly AgentTreeNode[] {
  const node = forest.byId[agentId];
  if (node === undefined) return [];
  return node.childIds.flatMap((id) => {
    const child = forest.byId[id];
    return child === undefined ? [] : [child];
  });
}

export function agentSiblings(forest: AgentForest, agentId: string): readonly AgentTreeNode[] {
  const node = forest.byId[agentId];
  if (node === undefined) return [];
  if (node.parentAgentId === undefined) {
    return forest.roots.filter((root) => root.agentId !== agentId);
  }
  return agentChildren(forest, node.parentAgentId).filter((sibling) => sibling.agentId !== agentId);
}

export function mergeAgentTranscript(
  serverPage: AgentTranscriptPage,
  liveBlocks: AgentLiveTranscriptInput = [],
  fallbackCaptured?: AgentTranscriptFallback,
): MergedAgentTranscript {
  const live = normalizeLiveInput(liveBlocks);
  const fallbackBlocks = fallbackCaptured?.blocks ?? [];

  const merged = mergeBlocksById(serverPage.blocks, live.blocks);
  const withFallback = appendMissing(merged, fallbackBlocks);

  const derivedCount = countToolBlocks(withFallback);
  const toolCallCount = Math.max(
    derivedCount,
    serverPage.toolCallCount ?? 0,
    live.toolCallCount ?? 0,
    fallbackCaptured?.toolCallCount ?? 0,
  );

  return {
    blocks: withFallback,
    hasMore: serverPage.hasMore,
    oldestTurnId: serverPage.oldestTurnId,
    seq: serverPage.seq,
    model: live.model ?? serverPage.model,
    thinkingEffort: live.thinkingEffort ?? serverPage.thinkingEffort,
    contextTokens: live.contextTokens ?? serverPage.contextTokens,
    maxContextTokens: live.maxContextTokens ?? serverPage.maxContextTokens,
    usage: live.usage ?? serverPage.usage,
    busy: resolveBusy(serverPage, live, fallbackCaptured, live.blocks),
    toolCallCount,
  };
}

export function prependOlderAgentPage(
  current: AgentTranscriptPage,
  older: AgentTranscriptPage,
): AgentTranscriptPage {
  if (older.blocks.length === 0) {
    return {
      ...current,
      blocks: current.blocks.slice(),
      hasMore: false,
    };
  }

  const currentIds = new Set(current.blocks.map((block) => block.id));
  const prepended: AgentTimelineBlock[] = [];
  for (const block of older.blocks) {
    if (currentIds.has(block.id)) continue;
    prepended.push(block);
  }

  const cursor = advanceAgentHistoryCursor(current, older);
  return {
    ...current,
    blocks: [...prepended, ...current.blocks],
    hasMore: cursor.hasMore,
    oldestTurnId: cursor.oldestTurnId,
    seq: cursor.seq,
  };
}

export interface AgentHistoryCache {
  readonly agentId: string;
  readonly page: AgentTranscriptPage;
}

export function applyNewestAgentPage(
  current: AgentHistoryCache | null,
  agentId: string,
  newest: AgentTranscriptPage,
): AgentHistoryCache {
  if (current === null || current.agentId !== agentId) {
    return { agentId, page: newest };
  }
  const nextBlocks = pairTranscriptBlocks(current.page.blocks, newest.blocks);
  return {
    agentId,
    page: {
      ...current.page,
      blocks: nextBlocks,
      hasMore: current.page.hasMore,
      oldestTurnId: current.page.oldestTurnId ?? newest.oldestTurnId,
      seq: newest.seq ?? current.page.seq,
      model: newest.model ?? current.page.model,
      thinkingEffort: newest.thinkingEffort ?? current.page.thinkingEffort,
      contextTokens: newest.contextTokens ?? current.page.contextTokens,
      maxContextTokens: newest.maxContextTokens ?? current.page.maxContextTokens,
      usage: newest.usage ?? current.page.usage,
      busy: newest.busy,
      toolCallCount: Math.max(
        current.page.toolCallCount ?? 0,
        newest.toolCallCount ?? 0,
        countToolBlocks(nextBlocks),
      ),
    },
  };
}

export function resetAgentHistoryCache(
  current: AgentHistoryCache | null,
  agentId: string,
): AgentHistoryCache | null {
  if (current === null || current.agentId === agentId) return current;
  return null;
}

export function advanceAgentHistoryCursor(
  current: AgentHistoryCursor,
  older: Pick<AgentTranscriptPage, 'hasMore' | 'oldestTurnId' | 'seq' | 'blocks'>,
): AgentHistoryCursor {
  if (older.blocks.length === 0) {
    return {
      hasMore: false,
      oldestTurnId: current.oldestTurnId,
      seq: current.seq,
    };
  }
  return {
    hasMore: older.hasMore,
    oldestTurnId: older.oldestTurnId ?? firstTurnId(older.blocks) ?? current.oldestTurnId,
    seq: current.seq ?? older.seq,
  };
}

function ensureDraft(drafts: Map<string, DraftNode>, agentId: string): DraftNode {
  const existing = drafts.get(agentId);
  if (existing !== undefined) return existing;
  const created: DraftNode = {
    agentId,
    numericId: agentNumericId(agentId),
    createdAt: undefined,
    parentAgentId: undefined,
    rosterParentAgentId: undefined,
    parentToolCallId: undefined,
    name: undefined,
    label: undefined,
    isBranch: undefined,
    branchSeed: undefined,
    branchInitiator: undefined,
    toolsLocked: undefined,
    branchSealed: undefined,
    branchBaseTurnId: undefined,
    branchBaseMessageId: undefined,
    model: undefined,
    thinkingEffort: undefined,
    thinkingEffortExplicit: undefined,
    executorId: undefined,
    executorProtocol: undefined,
    contextTokens: undefined,
    maxContextTokens: undefined,
    usage: undefined,
    status: undefined,
    refreshing: undefined,
    refreshingUntil: undefined,
    statusAuthority: 0,
    statusStartedAt: undefined,
    statusEndedAt: undefined,
    taskId: undefined,
    taskKind: undefined,
    disposedAt: undefined,
    busy: undefined,
    toolCallCount: 0,
    toolCallCountKnown: false,
    toolCallCountAuthoritative: false,
    startedAt: undefined,
    startedAtMs: Number.NaN,
    endedAt: undefined,
    description: undefined,
    summary: undefined,
    error: undefined,
  };
  drafts.set(agentId, created);
  return created;
}

function setDraftStartedAtIfMissing(draft: DraftNode, value: string | undefined): void {
  if (draft.startedAt !== undefined || value === undefined) return;
  draft.startedAt = value;
  draft.startedAtMs = Date.parse(value);
}

function applyToolCallCount(
  draft: DraftNode,
  count: number | undefined,
  known: boolean | undefined,
  authoritative: boolean | undefined,
): void {
  if (authoritative === true) {
    draft.toolCallCount = count ?? 0;
    draft.toolCallCountKnown = count !== undefined && known !== false;
    draft.toolCallCountAuthoritative = true;
    return;
  }
  if (draft.toolCallCountAuthoritative || count === undefined) return;
  draft.toolCallCount = Math.max(draft.toolCallCount, count);
  if (known !== false) draft.toolCallCountKnown = true;
}

function applyTaskFallback(draft: DraftNode, task: AgentTaskItem): void {
  const status = normalizeStatus(task.status, task.detached === true);
  const startedAt = firstPresent(task.startedAt, task.started_at);
  const endedAt = firstPresent(task.endedAt, task.completed_at);
  draft.parentAgentId = draft.parentAgentId ?? cleanId(task.parentAgentId ?? task.parent_agent_id);
  draft.parentToolCallId =
    draft.parentToolCallId ?? cleanId(task.parentToolCallId ?? task.parent_tool_call_id);
  draft.name = draft.name ?? firstPresent(task.explicitName, task.name, task.description);
  draft.description = firstPresent(task.description) ?? draft.description;
  draft.taskKind = task.kind ?? draft.taskKind;
  const accepted =
    status === undefined
      ? draft.status === undefined && draft.disposedAt === undefined
      : applyStatus(draft, status, STATUS_AUTHORITY.task, startedAt, endedAt).accepted;
  if (!accepted) {
    if (status !== undefined && isActiveStatus(status) && isActiveStatus(draft.status ?? 'unknown')) {
      setDraftStartedAtIfMissing(draft, startedAt);
    }
    return;
  }
  draft.model = firstPresent(task.model) ?? draft.model;
  draft.thinkingEffort = firstPresent(task.thinkingEffort, task.thinking_effort) ?? draft.thinkingEffort;
  draft.thinkingEffortExplicit = task.thinkingEffortExplicit ?? task.thinking_effort_explicit ?? draft.thinkingEffortExplicit;
  draft.executorId = firstPresent(task.executorId, task.executor_id) ?? draft.executorId;
  draft.executorProtocol = firstPresent(task.executorProtocol, task.executor_protocol) ?? draft.executorProtocol;
  setDraftStartedAtIfMissing(draft, startedAt);
  draft.endedAt ??= endedAt;
  draft.summary = draft.summary ?? firstPresent(task.summary, task.output_preview);
  draft.error = draft.error ?? firstPresent(task.error, task.stateReason, task.state_reason);
  if (status !== undefined && status !== 'unknown') {
    draft.taskId = cleanId(task.id) ?? draft.taskId;
  }
  if (task.detached === true && draft.busy === undefined && status === 'background') {
    draft.busy = true;
  }
}

function applyRoster(draft: DraftNode, entry: AgentRosterDescriptor, now: number): void {
  draft.createdAt ??= firstPresent(entry.createdAt);
  const rosterParent = cleanId(entry.parentAgentId);
  if (rosterParent !== undefined) draft.rosterParentAgentId = rosterParent;
  draft.parentAgentId = rosterParent ?? draft.parentAgentId;
  draft.parentToolCallId = firstPresent(entry.parentToolCallId) ?? draft.parentToolCallId;
  draft.name = firstPresent(entry.name, entry.label) ?? draft.name;
  draft.label = firstPresent(entry.label) ?? draft.label;
  if (entry.isBranch !== undefined) draft.isBranch = entry.isBranch;
  if (entry.branchSeed !== undefined) draft.branchSeed = entry.branchSeed;
  if (entry.branchInitiator !== undefined) draft.branchInitiator = entry.branchInitiator;
  if (entry.toolsLocked !== undefined) draft.toolsLocked = entry.toolsLocked;
  if (entry.branchSealed !== undefined) draft.branchSealed = entry.branchSealed;
  if (entry.branchBaseTurnId !== undefined) draft.branchBaseTurnId = entry.branchBaseTurnId;
  if (entry.branchBaseMessageId !== undefined) draft.branchBaseMessageId = entry.branchBaseMessageId;
  draft.description = firstPresent(entry.description) ?? draft.description;
  applyToolCallCount(
    draft,
    entry.toolCallCount,
    entry.toolCallCountKnown,
    entry.toolCallCountAuthoritative,
  );
  const disposedAt = entry.disposedAt === undefined ? undefined : parseStatusTimestamp(entry.disposedAt);
  if (disposedAt !== undefined && (draft.disposedAt === undefined || disposedAt > draft.disposedAt)) {
    draft.disposedAt = disposedAt;
    invalidateDisposedRun(draft, disposedAt, STATUS_AUTHORITY.roster);
  }
  let refreshing = false;
  if (entry.refreshing === true && entry.disposedAt === undefined && (parseStatusTimestamp(entry.refreshingUntil) ?? 0) > now) {
    const refreshingAt = parseStatusTimestamp(entry.endedAt ?? entry.startedAt);
    refreshing =
      refreshingAt === undefined ||
      ((draft.statusStartedAt === undefined || draft.statusStartedAt <= refreshingAt) &&
        (draft.statusEndedAt === undefined || draft.statusEndedAt <= refreshingAt));
  }
  const status = normalizeStatus(entry.status, entry.detached === true);
  const authority = entry.statusSource === undefined ? STATUS_AUTHORITY.roster : 4;
  const metadataIdentityOnly = entry.statusSource === 'metadata' && status === 'unknown';
  const inactiveAt = parseStatusTimestamp(entry.endedAt ?? entry.startedAt);
  let inactive = false;
  if (entry.statusSource !== undefined && !metadataIdentityOnly && (status === 'idle' || status === 'unknown')) {
    const inactiveIsOlder = inactiveAt !== undefined && draft.statusStartedAt !== undefined && inactiveAt < draft.statusStartedAt;
    inactive = !inactiveIsOlder;
  }
  const taskOpen = draft.taskId !== undefined && isActiveStatus(draft.status ?? 'unknown');
  const taskEnded = draft.status === 'completed' || draft.status === 'failed' || draft.status === 'cancelled';
  const runtimeSubagentInactive =
    inactive &&
    status === 'idle' &&
    entry.statusSource === 'runtime' &&
    entry.disposedAt === undefined &&
    draft.taskKind === 'subagent' &&
    (taskEnded || inactiveAt !== undefined || draft.statusStartedAt === undefined);
  const idleSuppressed = inactive && (taskOpen || taskEnded) && !runtimeSubagentInactive;
  if (inactive && !idleSuppressed) {
    draft.status = status;
    draft.statusAuthority = authority;
    draft.busy = false;
  }
  const accepted = !idleSuppressed && (inactive ||
    (status === undefined
      ? draft.status === undefined && draft.disposedAt === undefined
      : applyStatus(draft, status, authority, entry.startedAt, entry.endedAt).accepted));
  if (refreshing) {
    draft.refreshing = true;
    draft.refreshingUntil = entry.refreshingUntil;
  }
  if (!accepted) {
    if (status !== undefined && isActiveStatus(status) && isActiveStatus(draft.status ?? 'unknown')) {
      setDraftStartedAtIfMissing(draft, firstPresent(entry.startedAt));
    }
    if (idleSuppressed && draft.isBranch === true && entry.disposedAt === undefined) {
      draft.model ??= firstPresent(entry.model);
      draft.thinkingEffort ??= firstPresent(entry.thinkingEffort);
      draft.thinkingEffortExplicit ??= entry.thinkingEffortExplicit;
      draft.executorId ??= firstPresent(entry.executorId);
      draft.executorProtocol ??= firstPresent(entry.executorProtocol);
    }
    return;
  }
  draft.model = firstPresent(entry.model) ?? draft.model;
  draft.thinkingEffort = firstPresent(entry.thinkingEffort) ?? draft.thinkingEffort;
  draft.thinkingEffortExplicit = entry.thinkingEffortExplicit ?? draft.thinkingEffortExplicit;
  draft.executorId = firstPresent(entry.executorId) ?? draft.executorId;
  draft.executorProtocol = firstPresent(entry.executorProtocol) ?? draft.executorProtocol;
  draft.contextTokens = entry.contextTokens ?? draft.contextTokens;
  draft.maxContextTokens = entry.maxContextTokens ?? draft.maxContextTokens;
  draft.usage = entry.usage ?? draft.usage;
  if (entry.busy !== undefined) draft.busy = entry.busy;
  setDraftStartedAtIfMissing(draft, firstPresent(entry.startedAt));
  draft.endedAt = authority === 4 ? (firstPresent(entry.endedAt) ?? draft.endedAt) : (draft.endedAt ?? firstPresent(entry.endedAt));
  draft.summary = firstPresent(entry.summary) ?? draft.summary;
  draft.error = firstPresent(entry.error) ?? draft.error;
}

/**
 * A disposal boundary invalidates the run it covers: that run is no longer
 * live, so its active status drops to unknown and its run fields go away,
 * while identity and counts survive. A run starting strictly after the
 * boundary is a new generation and re-activates the node.
 */
function invalidateDisposedRun(draft: DraftNode, disposedAt: number, authority: number): void {
  if (draft.status === undefined || !isActiveStatus(draft.status)) return;
  if (draft.statusStartedAt !== undefined && draft.statusStartedAt > disposedAt) return;
  draft.status = draft.isBranch === true || draft.branchSealed === true ? 'idle' : 'unknown';
  draft.statusAuthority = authority;
  clearRunFields(draft);
  draft.busy = false;
}

function applyLiveBlock(draft: DraftNode, block: AgentLiveSource): void {
  draft.createdAt ??= firstPresent(block.createdAt);
  draft.parentAgentId = draft.parentAgentId ?? cleanId(block.parentAgentId);
  draft.parentToolCallId = firstPresent(block.parentToolCallId) ?? draft.parentToolCallId;
  if (block.name !== block.subagentId || draft.name === undefined) draft.name = firstPresent(block.name) ?? draft.name;
  draft.label = firstPresent(block.label) ?? draft.label;
  draft.description = firstPresent(block.description) ?? draft.description;
  applyToolCallCount(
    draft,
    block.toolCallCount,
    block.toolCallCountKnown,
    block.toolCallCountAuthoritative,
  );
  if (draft.statusAuthority === 4 && (draft.status === 'unknown' || draft.status === 'idle') &&
    isActiveStatus(normalizeStatus(block.status) ?? 'unknown')) return;
  const disposedAt = parseStatusTimestamp(block.disposedAt);
  if (disposedAt !== undefined && (draft.disposedAt === undefined || disposedAt > draft.disposedAt)) {
    draft.disposedAt = disposedAt;
    invalidateDisposedRun(draft, disposedAt, STATUS_AUTHORITY.live);
  }
  const status = normalizeStatus(block.status);
  const accepted =
    status === undefined
      ? draft.status === undefined && draft.disposedAt === undefined
      : applyStatus(draft, status, STATUS_AUTHORITY.live, block.startedAt, block.endedAt)
          .accepted;
  if (!accepted) {
    if (status !== undefined && isActiveStatus(status) && isActiveStatus(draft.status ?? 'unknown')) {
      setDraftStartedAtIfMissing(draft, firstPresent(block.startedAt));
    }
    return;
  }
  draft.model = firstPresent(block.model) ?? draft.model;
  draft.thinkingEffort = firstPresent(block.thinkingEffort) ?? draft.thinkingEffort;
  draft.thinkingEffortExplicit = block.thinkingEffortExplicit ?? draft.thinkingEffortExplicit;
  draft.executorId = firstPresent(block.executorId) ?? draft.executorId;
  draft.executorProtocol = firstPresent(block.executorProtocol) ?? draft.executorProtocol;
  draft.contextTokens = block.contextTokens ?? draft.contextTokens;
  draft.maxContextTokens = block.maxContextTokens ?? draft.maxContextTokens;
  draft.usage = block.usage ?? draft.usage;
  if (status !== undefined) draft.busy = isActiveStatus(status);
  setDraftStartedAtIfMissing(draft, firstPresent(block.startedAt));
  draft.endedAt ??= firstPresent(block.endedAt);
  draft.summary = firstPresent(block.summary) ?? draft.summary;
  draft.error = firstPresent(block.error) ?? draft.error;
}

function resolveParent(draft: DraftNode, drafts: Map<string, DraftNode>): string | undefined {
  const preferred = draft.rosterParentAgentId ?? draft.parentAgentId;
  if (preferred === undefined || preferred === draft.agentId) return undefined;
  if (!drafts.has(preferred)) return undefined;
  return preferred;
}

function breakCycles(parentOf: Map<string, string | undefined>): void {
  const remaining = new Set(parentOf.keys());
  while (remaining.size > 0) {
    const start = remaining.values().next().value;
    if (start === undefined) break;
    const stack: string[] = [];
    const indexOf = new Map<string, number>();
    let current: string | undefined = start;
    while (current !== undefined && remaining.has(current)) {
      const seenAt = indexOf.get(current);
      if (seenAt !== undefined) {
        const cycle = stack.slice(seenAt);
        const cut = cycle.reduce((max, id) => (compareAgentIds(id, max) > 0 ? id : max));
        parentOf.set(cut, undefined);
        break;
      }
      indexOf.set(current, stack.length);
      stack.push(current);
      current = parentOf.get(current);
    }
    for (const id of stack) remaining.delete(id);
  }
}

function taskAgentId(task: AgentTaskItem): string | undefined {
  return cleanId(task.agentId);
}

function isSyntheticPhaseTask(task: AgentTaskItem): boolean {
  const id = cleanId(task.id);
  return id !== undefined && id.startsWith('agent-phase-');
}

function isAutonomousReceiptTask(task: AgentTaskItem): boolean {
  const id = cleanId(task.id);
  return id !== undefined && id.startsWith('agent-receipt-');
}

function latestTasksByAgent(tasks: readonly AgentTaskItem[]): readonly AgentTaskItem[] {
  const grouped = new Map<string, AgentTaskItem[]>();
  for (const task of tasks) {
    const agentId = taskAgentId(task);
    if (agentId === undefined) continue;
    const list = grouped.get(agentId);
    if (list === undefined) grouped.set(agentId, [task]);
    else list.push(task);
  }
  const resolved: AgentTaskItem[] = [];
  for (const list of grouped.values()) {
    const nonPhase = list.filter((task) => !isSyntheticPhaseTask(task));
    const rawCandidates = nonPhase.length > 0 ? nonPhase : list;
    const dedupedById = new Map<string, AgentTaskItem>();
    const unkeyed: AgentTaskItem[] = [];
    for (const candidate of rawCandidates) {
      const id = cleanId(candidate.id);
      if (id === undefined) {
        unkeyed.push(candidate);
        continue;
      }
      const prev = dedupedById.get(id);
      if (prev === undefined || taskRunIsNewer(candidate, prev)) {
        dedupedById.set(id, candidate);
      }
    }
    const candidates = [...dedupedById.values(), ...unkeyed];
    const activeCandidates = candidates.filter((task) => {
      const status = normalizeStatus(task.status, task.detached === true);
      return status !== undefined && isActiveStatus(status);
    });
    const latestPool = activeCandidates.length > 0 ? activeCandidates : candidates;
    let latest = latestPool[0]!;
    let earliest = candidates[0]!;
    let anchored: AgentTaskItem | undefined;
    let explicitNamed: AgentTaskItem | undefined;
    for (const candidate of latestPool) {
      if (candidate !== latest && taskRunIsNewer(candidate, latest)) latest = candidate;
    }
    for (const candidate of candidates) {
      if (candidate !== earliest && taskRunIsNewer(earliest, candidate)) earliest = candidate;
      if (anchored === undefined && cleanId(candidate.parentToolCallId ?? candidate.parent_tool_call_id) !== undefined) {
        anchored = candidate;
      }
      if (explicitNamed === undefined && present(candidate.explicitName)) {
        explicitNamed = candidate;
      }
    }
    const base = anchored ?? earliest;
    const latestParentToolCallId = cleanId(latest.parentToolCallId ?? latest.parent_tool_call_id);
    const preserveBaseDescription =
      base !== latest &&
      present(base.description) &&
      (isAutonomousReceiptTask(latest) || (latestParentToolCallId === undefined && anchored !== undefined));
    const mergedExplicitName = firstPresent(latest.explicitName, explicitNamed?.explicitName);
    const mergedName = mergedExplicitName ?? firstPresent(latest.name, base.name);
    const mergedParentToolCallId = latestParentToolCallId ?? cleanId(base.parentToolCallId ?? base.parent_tool_call_id);
    const mergedParentAgentId = cleanId(latest.parentAgentId ?? latest.parent_agent_id) ?? cleanId(base.parentAgentId ?? base.parent_agent_id);
    const mergedDescription = preserveBaseDescription ? base.description : firstPresent(latest.description, base.description);
    if (
      mergedExplicitName === latest.explicitName &&
      mergedName === latest.name &&
      mergedParentToolCallId === latestParentToolCallId &&
      mergedParentAgentId === cleanId(latest.parentAgentId ?? latest.parent_agent_id) &&
      mergedDescription === latest.description
    ) {
      resolved.push(latest);
    } else {
      resolved.push({
        ...latest,
        explicitName: mergedExplicitName,
        name: mergedName,
        parentToolCallId: mergedParentToolCallId,
        parentAgentId: mergedParentAgentId,
        description: mergedDescription,
      });
    }
  }
  return resolved;
}

function taskRunIsNewer(candidate: AgentTaskItem, current: AgentTaskItem): boolean {
  const candidateStartedAt = parseStatusTimestamp(firstPresent(candidate.startedAt, candidate.started_at));
  const currentStartedAt = parseStatusTimestamp(firstPresent(current.startedAt, current.started_at));
  const candidateEndedAt = parseStatusTimestamp(firstPresent(candidate.endedAt, candidate.completed_at));
  const currentEndedAt = parseStatusTimestamp(firstPresent(current.endedAt, current.completed_at));
  const candidateId = cleanId(candidate.id);
  const currentId = cleanId(current.id);
  const distinctTasks =
    candidateId !== undefined && currentId !== undefined && candidateId !== currentId;
  if (distinctTasks) {
    if (candidateStartedAt !== undefined && currentEndedAt !== undefined && candidateStartedAt > currentEndedAt) {
      return true;
    }
    if (currentStartedAt !== undefined && candidateEndedAt !== undefined && currentStartedAt > candidateEndedAt) {
      return false;
    }
    if (candidateEndedAt !== undefined && currentEndedAt !== undefined && candidateEndedAt !== currentEndedAt) {
      return candidateEndedAt > currentEndedAt;
    }
  }
  if (candidateStartedAt !== currentStartedAt) {
    if (candidateStartedAt === undefined) return false;
    if (currentStartedAt === undefined) return true;
    return candidateStartedAt > currentStartedAt;
  }
  const candidateStatus = normalizeStatus(candidate.status, candidate.detached === true);
  const currentStatus = normalizeStatus(current.status, current.detached === true);
  const candidateRank = candidateStatus === undefined ? -1 : statusRank(candidateStatus);
  const currentRank = currentStatus === undefined ? -1 : statusRank(currentStatus);
  if (candidateRank !== currentRank) return candidateRank > currentRank;
  if (candidateEndedAt !== currentEndedAt) {
    if (candidateEndedAt === undefined) return false;
    if (currentEndedAt === undefined) return true;
    return candidateEndedAt > currentEndedAt;
  }
  if (candidateId !== currentId) {
    if (candidateId === undefined) return false;
    if (currentId === undefined) return true;
    return candidateId > currentId;
  }
  return taskTieKey(candidate) > taskTieKey(current);
}

function taskTieKey(task: AgentTaskItem): string {
  return JSON.stringify([
    cleanId(task.id) ?? '',
    task.kind ?? '',
    task.description ?? '',
    task.name ?? '',
    task.status ?? '',
    task.model ?? '',
    firstPresent(task.thinkingEffort, task.thinking_effort) ?? '',
    firstPresent(task.startedAt, task.started_at) ?? '',
    firstPresent(task.endedAt, task.completed_at) ?? '',
    firstPresent(task.summary, task.output_preview) ?? '',
    cleanId(task.parentAgentId ?? task.parent_agent_id) ?? '',
    cleanId(task.parentToolCallId ?? task.parent_tool_call_id) ?? '',
    task.detached === true,
  ]);
}

function parseStatusTimestamp(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeStatus(raw: string | undefined, detached = false): AgentStatus | undefined {
  if (!present(raw)) {
    return detached ? 'background' : undefined;
  }
  switch (raw) {
    case 'unknown':
    case 'idle':
    case 'lost':
      return raw;
    case 'running':
    case 'queued':
    case 'working':
    case 'in_progress':
      return detached ? 'background' : 'running';
    case 'suspended':
      return 'suspended';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'timed_out':
      return 'failed';
    case 'cancelled':
    case 'killed':
      return 'cancelled';
    case 'background':
      return 'background';
    default:
      return detached ? 'background' : undefined;
  }
}

function statusRank(status: AgentStatus): number {
  if (status === 'unknown') return 0;
  if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'lost') return 2;
  return 1;
}

function activeStatusSpecificity(status: AgentStatus): number {
  return status === 'suspended' ? 2 : isActiveStatus(status) ? 1 : 0;
}

function sourceGenerationIsDisposed(
  draft: DraftNode,
  status: AgentStatus,
  startedAt: string | undefined,
): boolean {
  if (statusRank(status) === 2 || draft.disposedAt === undefined) return false;
  const sourceStartedAt = parseStatusTimestamp(startedAt);
  return sourceStartedAt === undefined || sourceStartedAt <= draft.disposedAt;
}

function clearRunFields(draft: DraftNode): void {
  draft.model = undefined;
  draft.thinkingEffort = undefined;
  draft.contextTokens = undefined;
  draft.maxContextTokens = undefined;
  draft.usage = undefined;
  draft.busy = undefined;
  draft.refreshing = undefined;
  draft.refreshingUntil = undefined;
  draft.startedAt = undefined;
  draft.startedAtMs = Number.NaN;
  draft.endedAt = undefined;
  draft.summary = undefined;
  draft.error = undefined;
}

function applyStatus(
  draft: DraftNode,
  status: AgentStatus,
  authority: number,
  startedAt?: string,
  endedAt?: string,
): { readonly accepted: boolean; readonly newGeneration: boolean } {
  const currentRank = draft.status === undefined ? -1 : statusRank(draft.status);
  const nextRank = statusRank(status);
  const nextStartedAt = parseStatusTimestamp(startedAt);
  const nextEndedAt = parseStatusTimestamp(endedAt);
  if (sourceGenerationIsDisposed(draft, status, startedAt)) {
    return { accepted: false, newGeneration: false };
  }
  const comparableRuns = currentRank > 0 && nextRank > 0;
  const currentStartedAt = Number.isFinite(draft.startedAtMs) ? draft.startedAtMs : undefined;
  const startsAfterDisposal =
    isActiveStatus(status) &&
    nextStartedAt !== undefined &&
    draft.disposedAt !== undefined &&
    nextStartedAt > draft.disposedAt &&
    (draft.statusStartedAt === undefined || draft.statusStartedAt <= draft.disposedAt);
  const isContinuableBranch = draft.isBranch === true || draft.branchSealed === true;
  const runtimeRestartsTerminal =
    authority >= STATUS_AUTHORITY.roster &&
    (authority === 4 || isContinuableBranch) &&
    (authority > draft.statusAuthority || (isContinuableBranch && authority === draft.statusAuthority)) &&
    currentRank === 2 &&
    nextRank === 1 &&
    (isContinuableBranch || nextStartedAt === undefined || draft.statusEndedAt === undefined || nextStartedAt >= draft.statusEndedAt);
  const nextRunIsNewer =
    startsAfterDisposal ||
    runtimeRestartsTerminal ||
    (currentRank <= 0 && nextRank === 1 && nextStartedAt !== undefined &&
      currentStartedAt !== undefined && nextStartedAt > currentStartedAt) ||
    (comparableRuns &&
      nextStartedAt !== undefined &&
      draft.statusEndedAt !== undefined &&
      nextStartedAt > draft.statusEndedAt);
  const identityFreeTerminalForTask =
    authority < STATUS_AUTHORITY.task && nextRank === 2 && draft.taskId !== undefined;
  if (identityFreeTerminalForTask) return { accepted: false, newGeneration: false };
  const currentRunIsNewer =
    comparableRuns &&
    draft.statusStartedAt !== undefined &&
    nextEndedAt !== undefined &&
    draft.statusStartedAt >= nextEndedAt;
  if (!nextRunIsNewer && currentRunIsNewer) {
    return { accepted: false, newGeneration: false };
  }
  const currentSpecificity =
    draft.status === undefined ? -1 : activeStatusSpecificity(draft.status);
  const nextSpecificity = activeStatusSpecificity(status);
  const equalRankIsLowerPriority =
    nextRank === currentRank &&
    (nextRank === 1
      ? nextSpecificity < currentSpecificity ||
        (nextSpecificity === currentSpecificity && authority < draft.statusAuthority)
      : authority < draft.statusAuthority);
  const lowerPriority = nextRank < currentRank || equalRankIsLowerPriority;
  if (!nextRunIsNewer && lowerPriority) {
    return { accepted: false, newGeneration: false };
  }
  if (nextRunIsNewer) {
    clearRunFields(draft);
    draft.taskId = undefined;
    draft.statusStartedAt = nextStartedAt;
    draft.statusEndedAt = nextEndedAt;
  } else if (nextRank > 0) {
    draft.statusStartedAt ??= nextStartedAt;
    draft.statusEndedAt = nextEndedAt ?? draft.statusEndedAt;
  }
  draft.status = status;
  draft.statusAuthority = authority;
  return { accepted: true, newGeneration: nextRunIsNewer };
}

function isActiveStatus(status: AgentStatus): boolean {
  return status === 'running' || status === 'suspended' || status === 'background';
}

/** Terminal statuses are never busy; running/suspended/background stay active. */
function busyFromStatus(status: AgentStatus, hinted?: boolean): boolean {
  if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'lost' || status === 'idle') return false;
  return isActiveStatus(status) || hinted === true;
}

function normalizeLiveInput(input: AgentLiveTranscriptInput): AgentLiveTranscript {
  if (!Array.isArray(input) && 'blocks' in input) return input;
  return { blocks: input };
}

const SEMANTIC_KINDS = new Set(['user', 'assistant', 'thinking', 'system']);

function overlayDefined(base: AgentTimelineBlock, overlay: AgentTimelineBlock): AgentTimelineBlock {
  const next: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (value !== undefined) next[key] = value;
  }
  return next as unknown as AgentTimelineBlock;
}

function mergeServerAndLive(
  server: AgentTimelineBlock,
  live: AgentTimelineBlock,
): AgentTimelineBlock {
  const next = overlayDefined(server, live);
  if (SEMANTIC_KINDS.has(server.kind) && server.streaming !== true) {
    return {
      ...next,
      id: server.id,
      text: server.text ?? live.text,
      streaming: false,
      turnId: server.turnId ?? live.turnId,
    };
  }
  return { ...next, id: server.id };
}

export function isLiveLikeBlock(block: AgentTimelineBlock): boolean {
  return (
    /^(?:assistant|thinking)-live-/.test(block.id) ||
    block.id.startsWith('user-turn-') ||
    block.id.startsWith('system-turn-')
  );
}

function canonicalTurnId(turnId: string): string {
  return /^t\d+$/.test(turnId) ? turnId.slice(1) : turnId;
}

export function blockTurnId(block: AgentTimelineBlock): string | undefined {
  if (present(block.turnId)) return canonicalTurnId(block.turnId);
  const live = /^(?:assistant|thinking)-live-(.+?)(?:-final-.+)?$/.exec(block.id);
  if (live?.[1] !== undefined) return canonicalTurnId(live[1]);
  const turnPrompt = /^(?:user|system)-turn-(.+)-prompt(?:-reminder-\d+)?$/.exec(block.id);
  if (turnPrompt?.[1] !== undefined) return canonicalTurnId(turnPrompt[1]);
  const agentTurn = /^user-agent-turn-(.+)-prompt(?:-reminder-\d+)?$/.exec(block.id);
  if (agentTurn?.[1] !== undefined) return canonicalTurnId(agentTurn[1]);
  return undefined;
}

function pairGroupKey(block: AgentTimelineBlock): string | undefined {
  if (!SEMANTIC_KINDS.has(block.kind)) return undefined;
  const turnId = blockTurnId(block);
  if (turnId === undefined) return undefined;
  return `${turnId}:${block.kind}`;
}

/**
 * Pair two transcript windows without collapsing REST↔REST or live↔live.
 * Exact ids merge first; leftover semantic blocks pair 1:1 by (turnId, kind)
 * in encounter order.
 */
function combinePaired(left: AgentTimelineBlock, right: AgentTimelineBlock): AgentTimelineBlock {
  const leftLive = isLiveLikeBlock(left);
  const rightLive = isLiveLikeBlock(right);
  if (leftLive !== rightLive) {
    const live = leftLive ? left : right;
    const server = leftLive ? right : left;
    const merged = mergeServerAndLive(server, live);
    const sameTurnContent =
      SEMANTIC_KINDS.has(server.kind) &&
      server.kind === live.kind &&
      blockTurnId(server) === blockTurnId(live) &&
      server.text === live.text;
    return sameTurnContent
      ? { ...merged, id: live.id, turnId: live.turnId ?? merged.turnId }
      : merged;
  }
  return { ...overlayDefined(left, right), id: left.id };
}

export function pairTranscriptBlocks(
  primary: readonly AgentTimelineBlock[],
  incoming: readonly AgentTimelineBlock[],
): AgentTimelineBlock[] {
  const incomingById = new Map<string, AgentTimelineBlock>();
  for (const block of incoming) incomingById.set(block.id, block);

  const usedIncoming = new Set<string>();
  const next: AgentTimelineBlock[] = [];

  for (const left of primary) {
    const exact = incomingById.get(left.id);
    if (exact !== undefined) {
      next.push(combinePaired(left, exact));
      usedIncoming.add(exact.id);
    } else {
      next.push(left);
    }
  }

  const unpairedIncoming = incoming.filter((block) => !usedIncoming.has(block.id));
  const unpairedPrimary = next
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => !incomingById.has(block.id));

  const incomingBuckets = new Map<string, AgentTimelineBlock[]>();
  for (const block of unpairedIncoming) {
    const key = pairGroupKey(block);
    if (key === undefined) continue;
    const bucket = incomingBuckets.get(key) ?? [];
    bucket.push(block);
    incomingBuckets.set(key, bucket);
  }

  const pairedIncoming = new Set<string>();
  const primaryBuckets = new Map<string, number>();
  for (const { block, index } of unpairedPrimary) {
    const key = pairGroupKey(block);
    if (key === undefined) continue;
    const matchBucket = incomingBuckets.get(key);
    if (matchBucket === undefined) continue;
    const leftLive = isLiveLikeBlock(block);
    const restLikeIncoming = matchBucket.filter((candidate) => isLiveLikeBlock(candidate) !== leftLive);
    const ordinal = primaryBuckets.get(key) ?? 0;
    primaryBuckets.set(key, ordinal + 1);
    const match = restLikeIncoming[ordinal];
    if (match === undefined) continue;
    next[index] = combinePaired(block, match);
    pairedIncoming.add(match.id);
  }

  for (const block of unpairedIncoming) {
    if (pairedIncoming.has(block.id) || usedIncoming.has(block.id)) continue;
    next.push(block);
  }
  return next;
}

function mergeBlocksById(
  server: readonly AgentTimelineBlock[],
  live: readonly AgentTimelineBlock[],
): AgentTimelineBlock[] {
  return pairTranscriptBlocks(server, live);
}

function appendMissing(
  base: readonly AgentTimelineBlock[],
  extra: readonly AgentTimelineBlock[],
): AgentTimelineBlock[] {
  if (extra.length === 0) return base.slice();
  return pairTranscriptBlocks(base, extra);
}

function resolveBusy(
  server: AgentTranscriptPage,
  live: AgentLiveTranscript,
  fallback: AgentTranscriptFallback | undefined,
  liveBlocks: readonly AgentTimelineBlock[],
): boolean {
  if (live.busy !== undefined) return live.busy;
  if (liveBlocks.length > 0) return deriveBusy(liveBlocks);
  // Captured live fallback outranks a stale REST page when no live signal exists.
  if (fallback?.busy !== undefined) return fallback.busy;
  if (server.busy !== undefined) return server.busy;
  return deriveBusy(server.blocks) || deriveBusy(fallback?.blocks ?? []);
}

function deriveBusy(blocks: readonly AgentTimelineBlock[]): boolean {
  return blocks.some(
    (block) => block.streaming === true || (block.kind === 'tool' && block.status === 'running'),
  );
}

export function countToolBlocks(blocks: readonly { readonly kind: string }[]): number {
  let count = 0;
  for (const block of blocks) {
    if (block.kind === 'tool') count += 1;
  }
  return count;
}

function firstTurnId(blocks: readonly AgentTimelineBlock[]): string | undefined {
  for (const block of blocks) {
    if (present(block.turnId)) return block.turnId;
  }
  return undefined;
}

function present(value: string | undefined): value is string {
  return value !== undefined && value !== '';
}

function cleanId(value: string | undefined): string | undefined {
  return present(value) ? value : undefined;
}

function firstPresent(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (present(value)) return value;
  }
  return undefined;
}
