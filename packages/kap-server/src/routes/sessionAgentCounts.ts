import type { AgentMeta } from '@kiki/agent-core-v2';
import type { SessionAgentCounts, SnapshotSubagent } from '@kiki/protocol';

/** Single-source count bucket for one non-main session agent or branch. */
export type SessionAgentCountBucket = 'completed' | 'failed' | 'cancelled' | 'active' | 'idle' | 'unknown';

/** Classifies a single subagent/branch into its `SessionAgentCounts` bucket using the canonical roster-over-metadata precedence. */
export function classifySessionAgentCountBucket(
  meta: AgentMeta | undefined,
  row: SnapshotSubagent | undefined,
): SessionAgentCountBucket | undefined {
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

export function sessionAgentCounts(
  agents: Readonly<Record<string, AgentMeta>> | undefined,
  roster: readonly SnapshotSubagent[],
): SessionAgentCounts {
  const rowsById = new Map<string, SnapshotSubagent>();
  for (const row of roster) {
    const id = row.agent_id ?? row.id;
    if (id !== 'main') rowsById.set(id, row);
  }
  const seen = new Set<string>();
  const counts: SessionAgentCounts = {
    total: 1,
    subagents: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    active: 0,
    idle: 0,
    unknown: 0,
  };
  const tally = (id: string): void => {
    if (id === 'main' || seen.has(id)) return;
    seen.add(id);
    const bucket = classifySessionAgentCountBucket(agents?.[id], rowsById.get(id));
    if (bucket === undefined) return;
    counts.subagents += 1;
    counts.total += 1;
    if (bucket === 'idle') counts.idle = (counts.idle ?? 0) + 1;
    else counts[bucket] += 1;
  };
  if (agents !== undefined) {
    for (const id of Object.keys(agents)) tally(id);
  }
  for (const id of rowsById.keys()) tally(id);
  return counts;
}
