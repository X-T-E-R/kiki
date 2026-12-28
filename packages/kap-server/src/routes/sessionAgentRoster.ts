import type { AgentActivityState, AgentMeta, SessionMeta } from '@kiki/agent-core-v2';
import type { SessionAgentCounts, SnapshotSubagent } from '@kiki/protocol';
import { resolveSubagentDisplayName, subagentParentAgentId, subagentUserLabel } from '@kiki/transcript-live';
import { detachSlicedString } from '../lib/detachString';
import { primeRosterFieldRevision } from '../transport/klient/boundedContent';
import { contentRevisionOfArray } from '../transport/klient/contentRevision';

export type RuntimeAgentActivity = AgentActivityState & { readonly model?: string };

type RosterCountBucket = 'completed' | 'failed' | 'cancelled' | 'active' | 'idle' | 'unknown';

interface RosterSortKey {
  readonly active: boolean;
  readonly openBranch: boolean;
  readonly recency: number | undefined;
  readonly ordinal: number | undefined;
  readonly insertionSeq: number;
}

interface IndexedRosterEntry {
  readonly id: string;
  readonly row: SnapshotSubagent;
  readonly sortKey: RosterSortKey;
}

/** Input snapshot consumed by `SessionAgentRosterIndex.sync`. */
export interface RosterSyncInput {
  readonly meta: SessionMeta;
  readonly metadataAgentsRev?: number;
  readonly changedMetadataAgentIds?: readonly string[];
  readonly tracked: readonly SnapshotSubagent[];
  readonly runtime: ReadonlyMap<string, RuntimeAgentActivity>;
  readonly toolCallCounts: ReadonlyMap<string, number>;
}

/** Result produced by `SessionAgentRosterIndex.sync`, including incremental telemetry. */
export interface RosterSyncResult {
  readonly subagents: SnapshotSubagent[];
  readonly counts: SessionAgentCounts;
  readonly byId: ReadonlyMap<string, SnapshotSubagent>;
  readonly orderRevision: number;
  readonly projectedCount: number;
  readonly orderChanged: boolean;
  readonly fullRebuild: boolean;
}

function terminalStatus(status: string | undefined): SnapshotSubagent['status'] | undefined {
  if (status === 'completed' || status === 'failed' || status === 'cancelled') return status;
  return undefined;
}

function lastTurnOutcome(activity: AgentActivityState | undefined, trackedStart: number | undefined): SnapshotSubagent['status'] | undefined {
  const lastTurn = activity?.lastTurn;
  if (lastTurn === undefined || (trackedStart !== undefined && lastTurn.at < trackedStart)) return undefined;
  switch (lastTurn.reason) {
    case 'completed': return 'completed';
    case 'cancelled': return 'cancelled';
    case 'failed':
    case 'blocked': return 'failed';
    default: return undefined;
  }
}

function firstNonEmpty(primary: string | undefined, secondary: string | undefined): string | undefined {
  if (primary !== undefined && primary.length > 0) return primary;
  if (secondary !== undefined && secondary.length > 0) return secondary;
  return undefined;
}

/** True when a projected subagent row is actively running or suspended. */
export function isSnapshotSubagentActive(subagent: SnapshotSubagent): boolean {
  return subagent.activity_status === 'running' ||
    subagent.activity_status === 'suspended' ||
    (subagent.live === true && subagent.status === 'running');
}

function snapshotSubagentRecency(subagent: SnapshotSubagent): number | undefined {
  let latest: number | undefined;
  const started = subagent.started_at;
  if (started !== undefined) {
    const parsed = Date.parse(started);
    if (Number.isFinite(parsed)) latest = parsed;
  }
  const completed = subagent.completed_at;
  if (completed !== undefined) {
    const parsed = Date.parse(completed);
    if (Number.isFinite(parsed) && (latest === undefined || parsed > latest)) latest = parsed;
  }
  const created = subagent.created_at;
  if (created !== undefined) {
    const parsed = Date.parse(created);
    if (Number.isFinite(parsed) && (latest === undefined || parsed > latest)) latest = parsed;
  }
  return latest;
}

function snapshotSubagentOrdinal(subagent: SnapshotSubagent): number | undefined {
  const id = subagent.agent_id ?? subagent.id;
  if (!id.startsWith('agent-') || id.length <= 6) return undefined;
  let value = 0;
  for (let index = 6; index < id.length; index += 1) {
    const point = id.codePointAt(index);
    if (point === undefined || point < 48 || point > 57) return undefined;
    value = value * 10 + (point - 48);
  }
  return Number.isSafeInteger(value) ? value : undefined;
}

function buildSortKey(subagent: SnapshotSubagent, insertionSeq: number): RosterSortKey {
  return {
    active: isSnapshotSubagentActive(subagent),
    openBranch: subagent.is_branch === true && subagent.branch_sealed !== true,
    recency: snapshotSubagentRecency(subagent),
    ordinal: snapshotSubagentOrdinal(subagent),
    insertionSeq,
  };
}

function compareSortKeys(left: RosterSortKey, right: RosterSortKey): number {
  if (left.active !== right.active) return left.active ? -1 : 1;
  if (left.openBranch !== right.openBranch) return left.openBranch ? -1 : 1;
  if (left.recency !== right.recency) {
    if (left.recency === undefined) return 1;
    if (right.recency === undefined) return -1;
    return right.recency - left.recency;
  }
  if (left.ordinal !== undefined && right.ordinal !== undefined && left.ordinal !== right.ordinal) {
    return right.ordinal - left.ordinal;
  }
  return left.insertionSeq - right.insertionSeq;
}

function sortKeysEqual(left: RosterSortKey, right: RosterSortKey): boolean {
  return (
    left.active === right.active &&
    left.openBranch === right.openBranch &&
    left.recency === right.recency &&
    left.ordinal === right.ordinal
  );
}

/** Orders subagent rows by active state, open branch state, recency, ordinal, and insertion order. */
export function orderSnapshotSubagents(subagents: readonly SnapshotSubagent[]): SnapshotSubagent[] {
  const length = subagents.length;
  if (length <= 1) return [...subagents];
  const entries = Array.from<{ readonly subagent: SnapshotSubagent; readonly sortKey: RosterSortKey }>({ length });
  for (let index = 0; index < length; index += 1) {
    const subagent = subagents[index]!;
    entries[index] = { subagent, sortKey: buildSortKey(subagent, index) };
  }
  entries.sort((left, right) => compareSortKeys(left.sortKey, right.sortKey));
  const ordered = Array.from<SnapshotSubagent>({ length });
  for (let index = 0; index < length; index += 1) ordered[index] = entries[index]!.subagent;
  return ordered;
}

/** Projects one subagent row from metadata, tracked state, and live runtime activity. */
export function projectSessionSubagent(
  sessionId: string,
  id: string,
  registration: AgentMeta | undefined,
  row: SnapshotSubagent | undefined,
  activity: RuntimeAgentActivity | undefined,
): SnapshotSubagent | undefined {
  if (id === 'main' || id === undefined) return undefined;
  if (registration === undefined && row === undefined && activity === undefined) return undefined;
  if (row !== undefined) {
    const registrationOutcome = registration?.status !== undefined && registration.completedAt !== undefined;
    const staleTracked = row.live === false && row.status === 'running' && row.subagent_phase === undefined &&
      row.started_at === undefined && row.completed_at === undefined && !registrationOutcome;
    if (staleTracked) return undefined;
  }
  const label = subagentUserLabel(registration) ?? row?.label;
  const profile = registration?.displayName ?? row?.profile;
  const labels = registration?.labels;
  const nameSource: SnapshotSubagent['name_source'] = registration?.userLabel ? 'user_label'
    : labels?.['collaborationTaskName'] ? 'collaboration_task'
    : profile ? 'profile' : row?.description && row.description !== id ? 'task' : 'unreported';
  const isBranchLabel = labels?.['branch'] === 'true';
  const isBranch = isBranchLabel ? true : row?.is_branch;
  const rawBranchSealed = isBranchLabel
    ? labels['branchSealed'] === 'true'
    : row?.branch_sealed;
  const outcomeAt = registration?.completedAt;
  const trackedStart = row?.started_at !== undefined ? Date.parse(row.started_at) : Number.NaN;
  const hasTrackedStart = Number.isFinite(trackedStart);
  const trackedEnd = row?.completed_at !== undefined ? Date.parse(row.completed_at) : Number.NaN;
  const hasTrackedEnd = Number.isFinite(trackedEnd);
  const lastOutcomeAt = outcomeAt !== undefined && hasTrackedEnd
    ? Math.max(outcomeAt, trackedEnd)
    : outcomeAt ?? (hasTrackedEnd ? trackedEnd : undefined);
  const newerRun = hasTrackedStart && outcomeAt !== undefined && trackedStart > outcomeAt;
  const outcome = !newerRun ? terminalStatus(registration?.status) : undefined;
  const trackedOutcome = row === undefined ? undefined : terminalStatus(row.status);
  const activityOutcome = activity === undefined ? undefined : lastTurnOutcome(activity, hasTrackedStart ? trackedStart : undefined);
  const activityTerminalAt = activityOutcome === undefined ? undefined : activity?.lastTurn?.at;
  const activityNewerThanOutcome = activityOutcome !== undefined &&
    (outcomeAt === undefined || (activityTerminalAt !== undefined && activityTerminalAt > outcomeAt));
  const current = activity?.lifecycle === 'ready';
  const phaseOpen = row !== undefined && (row.subagent_phase === 'working' || row.subagent_phase === 'queued' || row.subagent_phase === 'suspended');
  const taskOpen = row?.status === 'running';
  const loopOpen = activity !== undefined && (activity.turn !== undefined || activity.background.length > 0);
  const persistenceFailure = current ? activity.persistenceFailure : undefined;
  const explicitOutcome = activityNewerThanOutcome
    ? activityOutcome
    : outcome ?? trackedOutcome ?? activityOutcome;
  const trackedActive = row !== undefined && row.live === true && explicitOutcome === undefined && (phaseOpen || taskOpen);
  const branchOpenOrFailed =
    persistenceFailure !== undefined ||
    (current && (activity.turn !== undefined || loopOpen)) ||
    trackedActive ||
    explicitOutcome === 'failed' ||
    explicitOutcome === 'cancelled';
  const branchSealed = isBranch === true
    ? rawBranchSealed === true && !branchOpenOrFailed
    : rawBranchSealed;
  const terminalOutcome = explicitOutcome ?? (branchSealed === true ? 'completed' : undefined);
  const status = terminalOutcome ?? row?.status ?? 'running';
  const activityStatus: SnapshotSubagent['activity_status'] = persistenceFailure !== undefined ? 'failed'
    : current && activity?.turn !== undefined
    ? activity.turn.pendingApprovals.length > 0 ? 'suspended' : 'running'
    : current && loopOpen ? 'running'
    : trackedActive ? row?.subagent_phase === 'suspended' ? 'suspended' : 'running'
    : current ? (branchSealed === true && (terminalOutcome === undefined || terminalOutcome === 'completed') ? 'completed' : terminalOutcome ?? 'idle')
    : terminalOutcome ?? (phaseOpen && row?.live === true ? row?.subagent_phase === 'suspended' ? 'suspended' : 'running' : isBranch === true ? 'idle' : 'unknown');
  const terminal = activityStatus === 'completed' || activityStatus === 'failed' || activityStatus === 'cancelled';
  const runtimeActive = persistenceFailure === undefined && (activityStatus === 'running' || activityStatus === 'suspended') && current && (activity.turn !== undefined || loopOpen);
  const settledRefresh = persistenceFailure !== undefined || trackedActive || (current && (activity.turn !== undefined || loopOpen || activityOutcome !== undefined));
  const runtimeTurnStart = current && activity.turn !== undefined &&
    (row?.started_at === undefined || !hasTrackedStart || (lastOutcomeAt !== undefined && trackedStart <= lastOutcomeAt));
  const runtimeLoopBootstrapStartAt = current && activity.turn === undefined && loopOpen && outcomeAt === undefined && row?.started_at === undefined ? registration?.createdAt : undefined;
  const branchBaseTurnIdRaw = labels?.['branchBaseTurnId'];
  const branchBaseMessageIdRaw = labels?.['branchBaseMessageId'];
  return {
    ...row,
    ...(settledRefresh ? { refreshing: undefined, refreshing_until: undefined } : {}),
    id, agent_id: id, session_id: sessionId, kind: 'subagent',
    description: resolveSubagentDisplayName(label, profile, row?.description ?? id),
    label, profile, name_source: nameSource,
    status: persistenceFailure !== undefined ? 'failed' : activityStatus === 'running' || activityStatus === 'suspended' ? 'running' : status,
    subagent_phase: runtimeActive
      ? (activityStatus === 'suspended' ? 'suspended' : 'working')
      : activityNewerThanOutcome
        ? (activityOutcome === 'completed' || activityOutcome === 'failed' ? activityOutcome : undefined)
        : row?.subagent_phase,
    activity_status: activityStatus,
    status_source: current && (activity.turn !== undefined || loopOpen || activityNewerThanOutcome) || outcome === undefined && (current || trackedActive) ? 'runtime' : 'metadata',
    live: current || trackedActive && outcome === undefined,
    created_at: registration?.createdAt === undefined ? undefined : new Date(registration.createdAt).toISOString(),
    started_at: runtimeTurnStart
      ? new Date(activity.turn!.since).toISOString()
      : runtimeLoopBootstrapStartAt !== undefined
        ? new Date(runtimeLoopBootstrapStartAt).toISOString()
        : row?.started_at,
    completed_at: persistenceFailure !== undefined || activityStatus === 'running' || activityStatus === 'suspended' ? undefined
      : terminal && (activityNewerThanOutcome ? activityTerminalAt !== undefined : (outcomeAt !== undefined || activityTerminalAt !== undefined))
        ? new Date(activityNewerThanOutcome ? activityTerminalAt! : (outcomeAt ?? activityTerminalAt!)).toISOString()
        : row?.completed_at,
    parent_agent_id: subagentParentAgentId(registration) ?? row?.parent_agent_id,
    is_branch: isBranch,
    branch_seed: (labels?.['branchSeed'] as SnapshotSubagent['branch_seed']) ?? row?.branch_seed,
    branch_initiator: (labels?.['branchInitiator'] as SnapshotSubagent['branch_initiator']) ?? row?.branch_initiator,
    tools_locked: isBranchLabel
      ? labels['toolsLocked'] === 'true'
      : row?.tools_locked,
    branch_sealed: branchSealed,
    branch_base_turn_id:
      branchBaseTurnIdRaw !== undefined && /^\d+$/.test(branchBaseTurnIdRaw)
        ? Number(branchBaseTurnIdRaw)
        : row?.branch_base_turn_id,
    branch_base_message_id:
      branchBaseMessageIdRaw !== undefined && branchBaseMessageIdRaw.length > 0
        ? branchBaseMessageIdRaw
        : row?.branch_base_message_id,
    model: (current ? activity.model : undefined) ?? registration?.model ?? row?.model,
    thinking_effort: registration?.thinkingEffort ?? row?.thinking_effort,
    thinking_effort_explicit: registration?.thinkingEffort !== undefined ? registration.thinkingEffortExplicit : row?.thinking_effort_explicit,
    executor_id: registration?.executor ?? row?.executor_id,
    executor_protocol: registration?.executor !== undefined ? registration.executorProtocol : row?.executor_protocol,
    output_preview: runtimeActive && runtimeTurnStart
      ? undefined
      : row?.output_preview ?? (registration?.resultSummary !== undefined ? detachSlicedString(registration.resultSummary.slice(0, 2048)) : undefined),
    stop_reason: persistenceFailure?.message ?? (runtimeActive ? undefined : row?.stop_reason ?? (registration?.error !== undefined ? detachSlicedString(registration.error.slice(0, 2048)) : undefined)),
    tool_call_count: row?.tool_call_count ?? registration?.toolCallCount,
  };
}

/** Enriches one projected subagent row with metadata outcomes and materialized transcript tool-call count. */
export function enrichSnapshotSubagent(
  subagent: SnapshotSubagent,
  meta: AgentMeta | undefined,
  materializedToolCallCount: number | undefined,
): SnapshotSubagent {
  const userLabel = firstNonEmpty(subagentUserLabel(meta), subagent.label);
  const spawnedName = firstNonEmpty(subagent.profile, meta?.displayName);
  const terminalAt = meta?.completedAt;
  const runtimeActive = subagent.status_source === 'runtime' &&
    (subagent.activity_status === 'running' || subagent.activity_status === 'suspended');
  const currentOutcome = !runtimeActive && meta?.status !== undefined && terminalAt !== undefined &&
    Number.isFinite(terminalAt) &&
    subagent.started_at !== undefined &&
    Date.parse(subagent.started_at) <= terminalAt &&
    (subagent.completed_at === undefined || Date.parse(subagent.completed_at) <= terminalAt);
  const status = currentOutcome ? meta.status : subagent.status;
  return {
    ...subagent,
    description: resolveSubagentDisplayName(userLabel, spawnedName, subagent.id),
    profile: spawnedName,
    model: firstNonEmpty(subagent.model, meta?.model),
    thinking_effort: firstNonEmpty(meta?.thinkingEffort, subagent.thinking_effort),
    thinking_effort_explicit: meta?.thinkingEffort !== undefined ? meta.thinkingEffortExplicit : subagent.thinking_effort_explicit,
    executor_id: firstNonEmpty(meta?.executor, subagent.executor_id),
    executor_protocol: meta?.executor !== undefined ? meta.executorProtocol : subagent.executor_protocol,
    parent_agent_id: firstNonEmpty(subagent.parent_agent_id, subagentParentAgentId(meta)),
    label: userLabel,
    is_branch: meta?.labels?.['branch'] === 'true' ? true : subagent.is_branch,
    branch_seed: (meta?.labels?.['branchSeed'] as SnapshotSubagent['branch_seed']) ?? subagent.branch_seed,
    branch_initiator: (meta?.labels?.['branchInitiator'] as SnapshotSubagent['branch_initiator']) ?? subagent.branch_initiator,
    tools_locked: meta?.labels?.['branch'] === 'true'
      ? meta.labels['toolsLocked'] === 'true'
      : subagent.tools_locked,
    branch_sealed: meta?.labels?.['branch'] === 'true'
      ? !runtimeActive && meta.status !== 'failed' && meta.status !== 'cancelled' && meta.branchTurn?.outcome !== 'failed' && meta.branchTurn?.outcome !== 'cancelled' && meta.labels['branchSealed'] === 'true'
      : subagent.branch_sealed,
    branch_base_turn_id:
      meta?.labels?.['branchBaseTurnId'] !== undefined && /^\d+$/.test(meta.labels['branchBaseTurnId'])
        ? Number(meta.labels['branchBaseTurnId'])
        : subagent.branch_base_turn_id,
    branch_base_message_id:
      meta?.labels?.['branchBaseMessageId'] !== undefined && meta.labels['branchBaseMessageId'].length > 0
        ? meta.labels['branchBaseMessageId']
        : subagent.branch_base_message_id,
    status,
    subagent_phase: currentOutcome
      ? status === 'completed' || status === 'failed' ? status : undefined
      : subagent.subagent_phase,
    completed_at: currentOutcome ? new Date(terminalAt).toISOString() : subagent.completed_at,
    output_preview: firstNonEmpty(subagent.output_preview, currentOutcome ? meta?.resultSummary : undefined),
    stop_reason: firstNonEmpty(subagent.stop_reason, currentOutcome ? meta?.error : undefined),
    tool_call_count: materializedToolCallCount ?? (currentOutcome ? meta?.toolCallCount : undefined),
  };
}

/** Enriches a batch of projected subagent rows. */
export function enrichSnapshotSubagents(
  subagents: readonly SnapshotSubagent[],
  agents: Readonly<Record<string, AgentMeta>> | undefined,
  toolCallCounts: ReadonlyMap<string, number>,
): SnapshotSubagent[] {
  return subagents.map((subagent) => enrichSnapshotSubagent(subagent, agents?.[subagent.id], toolCallCounts.get(subagent.id)));
}

export function sessionAgentRoster(
  sessionId: string,
  meta: SessionMeta,
  tracked: readonly SnapshotSubagent[] = [],
  runtime: ReadonlyMap<string, RuntimeAgentActivity> = new Map(),
): SnapshotSubagent[] {
  const agents = meta.agents;
  const rows = tracked.length === 0 ? undefined : new Map(tracked.map((row) => [row.agent_id ?? row.id, row]));
  const hasRuntime = runtime.size > 0;
  let candidateIds: Iterable<string>;
  if (rows === undefined && !hasRuntime) {
    candidateIds = agents === undefined ? [] : Object.keys(agents);
  } else {
    const ids = new Set<string>();
    if (agents !== undefined) {
      for (const id of Object.keys(agents)) ids.add(id);
    }
    if (rows !== undefined) {
      for (const id of rows.keys()) ids.add(id);
    }
    if (hasRuntime) {
      for (const id of runtime.keys()) ids.add(id);
    }
    candidateIds = ids;
  }
  const result: SnapshotSubagent[] = [];
  for (const id of candidateIds) {
    if (id === 'main' || id === undefined) continue;
    const projected = projectSessionSubagent(
      sessionId,
      id,
      agents?.[id],
      rows?.get(id),
      hasRuntime ? runtime.get(id) : undefined,
    );
    if (projected !== undefined) result.push(projected);
  }
  return result;
}

function countBucketFor(meta: AgentMeta | undefined, row: SnapshotSubagent | undefined): RosterCountBucket | undefined {
  if (row !== undefined) {
    const status = row.activity_status ?? row.status;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') return status;
    if (status === 'lost') return 'failed';
    if (status === 'idle') return 'idle';
    return status !== 'unknown' && row.live !== false && row.refreshing !== true ? 'active' : 'unknown';
  }
  if (meta === undefined) return undefined;
  if (meta.status !== undefined) return meta.status;
  if (meta.branchTurn?.outcome === 'failed' || meta.branchTurn?.outcome === 'cancelled') return meta.branchTurn.outcome;
  if (meta.labels?.['branchSealed'] === 'true') return 'completed';
  if (meta.labels?.['branch'] === 'true') return 'idle';
  return 'unknown';
}

function shallowSubagentEqual(left: SnapshotSubagent | undefined, right: SnapshotSubagent | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const leftKeys = Object.keys(left) as (keyof SnapshotSubagent)[];
  const rightKeys = Object.keys(right) as (keyof SnapshotSubagent)[];
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function runtimeActivityEqual(left: RuntimeAgentActivity | undefined, right: RuntimeAgentActivity | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (
    left.lifecycle !== right.lifecycle ||
    left.model !== right.model ||
    left.background.length !== right.background.length ||
    left.persistenceFailure?.message !== right.persistenceFailure?.message ||
    left.lastTurn?.at !== right.lastTurn?.at ||
    left.lastTurn?.reason !== right.lastTurn?.reason ||
    left.turn?.since !== right.turn?.since ||
    left.turn?.pendingApprovals.length !== right.turn?.pendingApprovals.length
  ) {
    return false;
  }
  return true;
}

function computeRosterRevision(rows: readonly SnapshotSubagent[]): string {
  return contentRevisionOfArray(rows.length, (index) => {
    const row = rows[index]!;
    return row.agent_id ?? row.id;
  });
}

function binarySearchInsertIndex(entries: readonly IndexedRosterEntry[], target: RosterSortKey): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareSortKeys(entries[mid]!.sortKey, target) <= 0) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/** Incremental per-session ordered roster index avoiding O(N) projection, sorting, and ID hashing on single-agent updates. */
export class SessionAgentRosterIndex {
  private initialized = false;
  private lastAgentsRef: Readonly<Record<string, AgentMeta>> | undefined;
  private lastAgentsRev: number | undefined;
  private lastTrackedMap = new Map<string, SnapshotSubagent>();
  private lastRuntimeMap = new Map<string, RuntimeAgentActivity>();
  private lastToolCallCounts = new Map<string, number>();
  private readonly entries = new Map<string, IndexedRosterEntry>();
  private readonly buckets = new Map<string, RosterCountBucket>();
  private orderedEntries: IndexedRosterEntry[] = [];
  private orderedRows: SnapshotSubagent[] = [];
  private readonly byId = new Map<string, SnapshotSubagent>();
  private counts = {
    total: 1,
    subagents: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    active: 0,
    idle: 0,
    unknown: 0,
  };
  private nextInsertionSeq = 0;
  private orderRevision = 0;
  private cachedRosterRevision = computeRosterRevision([]);

  constructor(readonly sessionId: string) {
    primeRosterFieldRevision(this.orderedRows, this.cachedRosterRevision);
  }

  get currentAgentsRevision(): number | undefined {
    return this.lastAgentsRev;
  }

  sync(input: RosterSyncInput): RosterSyncResult {
    const agents = input.meta.agents;
    const nextTrackedMap = new Map<string, SnapshotSubagent>();
    for (const row of input.tracked) {
      const id = row.agent_id ?? row.id;
      if (id !== undefined && id !== 'main') nextTrackedMap.set(id, row);
    }
    const needFullRebuild =
      !this.initialized ||
      (agents !== this.lastAgentsRef && input.changedMetadataAgentIds === undefined);

    if (needFullRebuild) {
      return this.rebuildAll(agents, input.metadataAgentsRev, nextTrackedMap, input.runtime, input.toolCallCounts);
    }

    const dirtyIds = new Set<string>();
    if (agents !== this.lastAgentsRef && input.changedMetadataAgentIds !== undefined) {
      for (const id of input.changedMetadataAgentIds) {
        if (id !== 'main') dirtyIds.add(id);
      }
    }
    for (const [id, row] of nextTrackedMap) {
      if (!shallowSubagentEqual(this.lastTrackedMap.get(id), row)) dirtyIds.add(id);
    }
    for (const id of this.lastTrackedMap.keys()) {
      if (!nextTrackedMap.has(id)) dirtyIds.add(id);
    }
    for (const [id, activity] of input.runtime) {
      if (id !== 'main' && !runtimeActivityEqual(this.lastRuntimeMap.get(id), activity)) dirtyIds.add(id);
    }
    for (const id of this.lastRuntimeMap.keys()) {
      if (id !== 'main' && !input.runtime.has(id)) dirtyIds.add(id);
    }
    for (const [id, count] of input.toolCallCounts) {
      if (id !== 'main' && this.lastToolCallCounts.get(id) !== count) dirtyIds.add(id);
    }
    for (const id of this.lastToolCallCounts.keys()) {
      if (id !== 'main' && !input.toolCallCounts.has(id)) dirtyIds.add(id);
    }

    this.lastAgentsRef = agents;
    this.lastAgentsRev = input.metadataAgentsRev;
    this.lastTrackedMap = nextTrackedMap;
    this.lastRuntimeMap = new Map(input.runtime);
    this.lastToolCallCounts = new Map(input.toolCallCounts);

    if (dirtyIds.size === 0) {
      return {
        subagents: this.orderedRows,
        counts: { ...this.counts },
        byId: this.byId,
        orderRevision: this.orderRevision,
        projectedCount: 0,
        orderChanged: false,
        fullRebuild: false,
      };
    }

    let orderChanged = false;
    let projectedCount = 0;
    for (const id of dirtyIds) {
      const registration = agents?.[id];
      const trackedRow = nextTrackedMap.get(id);
      const activity = input.runtime.get(id);
      const projected = projectSessionSubagent(this.sessionId, id, registration, trackedRow, activity);
      const nextRow = projected === undefined
        ? undefined
        : enrichSnapshotSubagent(projected, registration, input.toolCallCounts.get(id));
      projectedCount += 1;

      this.updateBucket(id, countBucketFor(registration, nextRow));

      const prevEntry = this.entries.get(id);
      if (nextRow === undefined) {
        if (prevEntry !== undefined) {
          this.entries.delete(id);
          this.byId.delete(id);
          const idx = this.orderedEntries.indexOf(prevEntry);
          if (idx >= 0) this.orderedEntries.splice(idx, 1);
          orderChanged = true;
        }
        continue;
      }

      if (prevEntry === undefined) {
        const insertionSeq = this.nextInsertionSeq++;
        const nextEntry: IndexedRosterEntry = { id, row: nextRow, sortKey: buildSortKey(nextRow, insertionSeq) };
        const insertAt = binarySearchInsertIndex(this.orderedEntries, nextEntry.sortKey);
        this.orderedEntries.splice(insertAt, 0, nextEntry);
        this.entries.set(id, nextEntry);
        this.byId.set(id, nextRow);
        orderChanged = true;
        continue;
      }

      const nextSortKey = buildSortKey(nextRow, prevEntry.sortKey.insertionSeq);
      const nextEntry: IndexedRosterEntry = { id, row: nextRow, sortKey: nextSortKey };
      const currentIndex = this.orderedEntries.indexOf(prevEntry);
      const sameNeighbors =
        currentIndex >= 0 &&
        (sortKeysEqual(prevEntry.sortKey, nextSortKey) ||
          ((currentIndex === 0 || compareSortKeys(this.orderedEntries[currentIndex - 1]!.sortKey, nextSortKey) <= 0) &&
            (currentIndex === this.orderedEntries.length - 1 ||
              compareSortKeys(nextSortKey, this.orderedEntries[currentIndex + 1]!.sortKey) <= 0)));
      if (sameNeighbors) {
        this.orderedEntries[currentIndex] = nextEntry;
      } else {
        if (currentIndex >= 0) this.orderedEntries.splice(currentIndex, 1);
        const insertAt = binarySearchInsertIndex(this.orderedEntries, nextSortKey);
        this.orderedEntries.splice(insertAt, 0, nextEntry);
        orderChanged = true;
      }
      this.entries.set(id, nextEntry);
      this.byId.set(id, nextRow);
    }

    const nextRows = Array.from<SnapshotSubagent>({ length: this.orderedEntries.length });
    for (let index = 0; index < this.orderedEntries.length; index += 1) {
      nextRows[index] = this.orderedEntries[index]!.row;
    }
    this.orderedRows = nextRows;
    if (orderChanged) {
      this.orderRevision += 1;
      this.cachedRosterRevision = computeRosterRevision(this.orderedRows);
    }
    primeRosterFieldRevision(this.orderedRows, this.cachedRosterRevision);

    return {
      subagents: this.orderedRows,
      counts: { ...this.counts },
      byId: this.byId,
      orderRevision: this.orderRevision,
      projectedCount,
      orderChanged,
      fullRebuild: false,
    };
  }

  private rebuildAll(
    agents: Readonly<Record<string, AgentMeta>> | undefined,
    metadataAgentsRev: number | undefined,
    trackedMap: Map<string, SnapshotSubagent>,
    runtime: ReadonlyMap<string, RuntimeAgentActivity>,
    toolCallCounts: ReadonlyMap<string, number>,
  ): RosterSyncResult {
    const candidateIds = new Set<string>();
    if (agents !== undefined) {
      for (const id of Object.keys(agents)) {
        if (id !== 'main') candidateIds.add(id);
      }
    }
    for (const id of trackedMap.keys()) candidateIds.add(id);
    for (const id of runtime.keys()) {
      if (id !== 'main') candidateIds.add(id);
    }

    this.entries.clear();
    this.buckets.clear();
    this.byId.clear();
    this.counts = {
      total: 1,
      subagents: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      active: 0,
      idle: 0,
      unknown: 0,
    };
    this.nextInsertionSeq = 0;

    const nextEntries: IndexedRosterEntry[] = [];
    let projectedCount = 0;
    for (const id of candidateIds) {
      const registration = agents?.[id];
      const trackedRow = trackedMap.get(id);
      const activity = runtime.get(id);
      const projected = projectSessionSubagent(this.sessionId, id, registration, trackedRow, activity);
      const row = projected === undefined
        ? undefined
        : enrichSnapshotSubagent(projected, registration, toolCallCounts.get(id));
      projectedCount += 1;
      this.updateBucket(id, countBucketFor(registration, row));
      if (row !== undefined) {
        const entry: IndexedRosterEntry = { id, row, sortKey: buildSortKey(row, this.nextInsertionSeq++) };
        nextEntries.push(entry);
        this.entries.set(id, entry);
        this.byId.set(id, row);
      }
    }

    nextEntries.sort((left, right) => compareSortKeys(left.sortKey, right.sortKey));
    this.orderedEntries = nextEntries;
    const nextRows = Array.from<SnapshotSubagent>({ length: nextEntries.length });
    for (let index = 0; index < nextEntries.length; index += 1) {
      nextRows[index] = nextEntries[index]!.row;
    }
    this.orderedRows = nextRows;
    this.orderRevision += 1;
    this.cachedRosterRevision = computeRosterRevision(this.orderedRows);
    primeRosterFieldRevision(this.orderedRows, this.cachedRosterRevision);

    this.initialized = true;
    this.lastAgentsRef = agents;
    this.lastAgentsRev = metadataAgentsRev;
    this.lastTrackedMap = trackedMap;
    this.lastRuntimeMap = new Map(runtime);
    this.lastToolCallCounts = new Map(toolCallCounts);

    return {
      subagents: this.orderedRows,
      counts: { ...this.counts },
      byId: this.byId,
      orderRevision: this.orderRevision,
      projectedCount,
      orderChanged: true,
      fullRebuild: true,
    };
  }

  private updateBucket(id: string, nextBucket: RosterCountBucket | undefined): void {
    const prevBucket = this.buckets.get(id);
    if (prevBucket === nextBucket) return;
    if (prevBucket !== undefined) {
      this.counts[prevBucket] -= 1;
      this.counts.subagents -= 1;
      this.counts.total -= 1;
    }
    if (nextBucket !== undefined) {
      this.buckets.set(id, nextBucket);
      this.counts[nextBucket] += 1;
      this.counts.subagents += 1;
      this.counts.total += 1;
    } else {
      this.buckets.delete(id);
    }
  }
}
