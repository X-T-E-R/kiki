import type { CancellationSource } from '#/_base/utils/abort';
import type { AgentMeta, ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';

import { EMPTY_AGENT_RECEIPT_REASON } from '#/agent/tools/agent/subagent-task';

export interface CommittedAgentRunOutcome {
  readonly taskId: string;
  readonly subagentId: string;
  readonly status: 'completed' | 'failed' | 'killed' | 'lost';
  readonly stopReason?: string;
  readonly stopSource?: CancellationSource;
  readonly finalOutput?: string;
  readonly parentSteering?: string;
  readonly endedAt?: number;
}

export type AgentRunOutcomeRead =
  | { readonly ok: true; readonly outcomes: ReadonlyMap<string, CommittedAgentRunOutcome> }
  | { readonly ok: false; readonly error: unknown };

export async function readCommittedAgentRunOutcomes(
  metadata: Pick<ISessionMetadata, 'read' | 'readAgentWithOutcome'> | undefined,
  agentIds?: ReadonlySet<string>,
): Promise<AgentRunOutcomeRead> {
  if (metadata === undefined) return { ok: true, outcomes: new Map() };
  try {
    const data = await metadata.read();
    if (data.agents === undefined) return { ok: true, outcomes: new Map() };
    const hydrated: Record<string, AgentMeta> = {};
    for (const [agentId, meta] of Object.entries(data.agents)) {
      if (agentIds !== undefined && !agentIds.has(agentId)) continue;
      if (typeof meta.taskId !== 'string' || meta.taskId.length === 0) continue;
      if (
        metadata.readAgentWithOutcome !== undefined &&
        (meta.status === 'completed' || (meta.status === 'failed' && meta.error !== 'terminated'))
      ) {
        hydrated[agentId] = (await metadata.readAgentWithOutcome(agentId)) ?? meta;
      } else {
        hydrated[agentId] = meta;
      }
    }
    return { ok: true, outcomes: outcomesFromAgentRegistry(hydrated) };
  } catch (error) {
    return { ok: false, error };
  }
}

export function outcomesFromAgentRegistry(
  agents: Readonly<Record<string, AgentMeta>> | undefined,
): ReadonlyMap<string, CommittedAgentRunOutcome> {
  const outcomes = new Map<string, CommittedAgentRunOutcome>();
  if (agents === undefined) return outcomes;
  for (const [agentId, meta] of Object.entries(agents)) {
    const outcome = outcomeFromAgent(agentId, meta);
    if (outcome !== undefined) outcomes.set(outcome.taskId, outcome);
  }
  return outcomes;
}

function outcomeFromAgent(agentId: string, meta: AgentMeta): CommittedAgentRunOutcome | undefined {
  if (typeof meta.taskId !== 'string' || meta.taskId.length === 0) return undefined;
  const endedAt = finiteTime(meta.completedAt);
  if (meta.status === 'completed') {
    const summary = meta.resultSummary ?? '';
    if (summary.trim().length > 0) {
      const parentSteering = typeof meta.parentSteering === 'string' && meta.parentSteering.trim().length > 0
        ? meta.parentSteering.trim()
        : undefined;
      return {
        taskId: meta.taskId,
        subagentId: agentId,
        status: 'completed',
        finalOutput: summary,
        parentSteering,
        endedAt,
      };
    }
    return {
      taskId: meta.taskId,
      subagentId: agentId,
      status: 'failed',
      stopReason: EMPTY_AGENT_RECEIPT_REASON,
      endedAt,
    };
  }
  if (meta.status === 'cancelled' && meta.cancelSource === 'session_close') {
    return {
      taskId: meta.taskId,
      subagentId: agentId,
      status: 'lost',
      stopReason: [
        'Interrupted when the Kiki session closed or server restarted before the subagent finished (not stopped by user).',
        `Inspect preserved work and resume the same agent (${agentId}) with a new prompt ID. Do not repeat actions whose result was not observed.`,
      ].join(' '),
      endedAt,
    };
  }
  if (meta.status === 'cancelled' || (meta.status === 'failed' && meta.error === 'terminated')) {
    return {
      taskId: meta.taskId,
      subagentId: agentId,
      status: 'killed',
      stopSource: 'user',
      endedAt,
    };
  }
  if (meta.status === 'failed') {
    return {
      taskId: meta.taskId,
      subagentId: agentId,
      status: 'failed',
      stopReason: meta.error,
      endedAt,
    };
  }
  return undefined;
}

function finiteTime(time: number | undefined): number | undefined {
  return typeof time === 'number' && Number.isFinite(time) ? time : undefined;
}
