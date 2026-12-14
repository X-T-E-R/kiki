import { resolveSubagentDisplayName } from '@kiki/transcript-live';
import type { AgentTaskInfo } from '@kiki/agent-core-v2';

import type { Event } from './events';
import type { SnapshotSubagent } from '@kiki/protocol';

type SnapshotSubagentPhase = NonNullable<SnapshotSubagent['subagent_phase']>;
type TrackedSubagentStatus = SnapshotSubagent['status'] | 'unknown';
type TrackedSubagentPhase = SnapshotSubagentPhase | 'unknown';
type TrackedSubagent = Omit<SnapshotSubagent, 'status' | 'subagent_phase'> & {
  status: TrackedSubagentStatus;
  subagent_phase?: TrackedSubagentPhase;
};

function projectTaskStatus(status: AgentTaskInfo['status']): {
  readonly status: SnapshotSubagent['status'];
  readonly phase: SnapshotSubagent['subagent_phase'];
  readonly terminal: boolean;
} {
  switch (status) {
    case 'running':
      return { status: 'running', phase: 'working', terminal: false };
    case 'completed':
      return { status: 'completed', phase: 'completed', terminal: true };
    case 'killed':
      return { status: 'cancelled', phase: undefined, terminal: true };
    case 'failed':
    case 'timed_out':
    case 'lost':
      return { status: 'failed', phase: 'failed', terminal: true };
  }
}

function isTerminalStatus(status: TrackedSubagentStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function finiteTime(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

function parsedTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function crossesBoundary(value: number | undefined, boundary: number | undefined): boolean {
  if (boundary === undefined) return true;
  if (value === undefined) return false;
  return value > boundary;
}

function isoTime(value: number | undefined): string | undefined {
  return value === undefined ? undefined : new Date(value).toISOString();
}

const REFRESHING_LEASE_MS = 120_000;

function refreshingUntil(): string {
  return new Date(Date.now() + REFRESHING_LEASE_MS).toISOString();
}

function clearRefreshing(entry: TrackedSubagent): void {
  entry.refreshing = undefined;
  entry.refreshing_until = undefined;
}

export class SubagentRosterTracker {
  private readonly bySession = new Map<string, Map<string, TrackedSubagent>>();
  private readonly toolCallsBySession = new Map<string, Map<string, Set<string>>>();
  private readonly taskIdsBySession = new Map<string, Map<string, string>>();
  private readonly retiredTaskIdsBySession = new Map<string, Map<string, Set<string>>>();
  private readonly generationStartedAtBySession = new Map<string, Map<string, number>>();
  private readonly disposedAtBySession = new Map<string, Map<string, number>>();

  apply(sessionId: string, event: Event): void {
    if (event.type === 'subagent.started' || event.type === 'subagent.completed' || event.type === 'subagent.failed') {
      if (event.taskId !== undefined && this.retiredTaskIdsBySession.get(sessionId)?.get(event.subagentId)?.has(event.taskId) === true) {
        return;
      }
      const currentTaskId = this.taskIdsBySession.get(sessionId)?.get(event.subagentId);
      if (event.taskId !== undefined && currentTaskId !== undefined && event.taskId !== currentTaskId) {
        const entry = this.bySession.get(sessionId)?.get(event.subagentId);
        if (!entry || !isTerminalStatus(entry.status)) return;
      }
    }
    switch (event.type) {
      case 'agent.created': {
        this.markRefreshing(sessionId, event.agentId, event.time);
        return;
      }
      case 'subagent.spawned': {
        const roster = this.roster(sessionId);
        const existing = roster.get(event.subagentId);
        const taskIds = this.taskIds(sessionId);
        const existingTaskId = taskIds.get(event.subagentId);
        const distinctTaskId =
          event.taskId !== undefined &&
          existingTaskId !== undefined &&
          event.taskId !== existingTaskId;
        const eventAt = finiteTime(event.time);
        const existingStartedAt = parsedTime(existing?.started_at);
        const existingEndedAt = parsedTime(existing?.completed_at);
        const disposedAt = this.disposals(sessionId).get(event.subagentId);
        const afterDisposal = crossesBoundary(eventAt, disposedAt);
        if (existing === undefined && disposedAt !== undefined && !afterDisposal) return;
        const mayStartGeneration = existingTaskId === undefined || distinctTaskId;
        const restartsTerminal =
          existing !== undefined &&
          isTerminalStatus(existing.status) &&
          mayStartGeneration &&
          eventAt !== undefined &&
          crossesBoundary(eventAt, existingEndedAt) &&
          afterDisposal;
        const restartsActive =
          existing !== undefined &&
          !isTerminalStatus(existing.status) &&
          existing.status !== 'unknown' &&
          existing.live !== false &&
          distinctTaskId &&
          eventAt !== undefined &&
          existingStartedAt !== undefined &&
          eventAt > existingStartedAt &&
          afterDisposal;
        const restartsUnknown =
          existing?.status === 'unknown' &&
          mayStartGeneration &&
          eventAt !== undefined &&
          afterDisposal;
        const restartsDisposed =
          existing?.live === false &&
          mayStartGeneration &&
          eventAt !== undefined &&
          afterDisposal;
        const restarted = restartsTerminal || restartsActive || restartsUnknown || restartsDisposed;
        const matchingGeneration =
          existingTaskId === undefined ||
          (event.taskId !== undefined && event.taskId === existingTaskId);
        const acceptedRun =
          existing === undefined ||
          restarted ||
          (existing.status !== 'unknown' && existing.live !== false && matchingGeneration);
        const generationReset =
          restarted && eventAt !== undefined
            ? this.resetGeneration(sessionId, event.subagentId, eventAt)
            : undefined;
        roster.set(event.subagentId, {
          ...existing,
          ...generationReset,
          id: event.subagentId,
          session_id: sessionId,
          kind: 'subagent',
          description:
            event.userLabel !== undefined && event.userLabel !== ''
              ? event.userLabel
              : existing?.description ?? resolveSubagentDisplayName(
                event.userLabel,
                event.subagentName,
                event.subagentId,
              ),
          live: acceptedRun ? true : existing?.live,
          status: acceptedRun
            ? restarted
              ? 'running'
              : (existing?.status ?? 'running')
            : existing!.status,
          subagent_phase: acceptedRun
            ? restarted
              ? 'queued'
              : (existing?.subagent_phase ?? 'queued')
            : existing!.subagent_phase,
          profile:
            event.subagentName === '' ? existing?.profile : event.subagentName,
          label: event.userLabel ?? existing?.label,
          parent_agent_id: event.parentAgentId ?? existing?.parent_agent_id,
          parent_tool_call_id:
            event.parentToolCallId === ''
              ? existing?.parent_tool_call_id
              : event.parentToolCallId,
          tool_call_count: acceptedRun
            ? restarted
              ? 0
              : (existing?.tool_call_count ?? 0)
            : existing!.tool_call_count,
          run_in_background: acceptedRun
            ? restarted
              ? event.runInBackground
              : event.runInBackground || existing?.run_in_background === true
            : existing!.run_in_background,
          model: acceptedRun
            ? restarted
              ? event.model
              : (event.model ?? existing?.model)
            : existing!.model,
          thinking_effort: acceptedRun
            ? restarted
              ? event.thinkingEffort
              : (event.thinkingEffort ?? existing?.thinking_effort)
            : existing!.thinking_effort,
          thinking_effort_explicit: acceptedRun
            ? restarted ? event.thinkingEffortExplicit : (event.thinkingEffortExplicit ?? existing?.thinking_effort_explicit)
            : existing!.thinking_effort_explicit,
          executor_id: acceptedRun
            ? restarted ? event.executorId : (event.executorId ?? existing?.executor_id)
            : existing!.executor_id,
          executor_protocol: acceptedRun
            ? restarted ? event.executorProtocol : (event.executorProtocol ?? existing?.executor_protocol)
            : existing!.executor_protocol,
          created_at: existing?.created_at,
          started_at: acceptedRun
            ? restarted
              ? isoTime(eventAt)
              : (existing?.started_at ?? isoTime(eventAt))
            : existing!.started_at,
          completed_at: acceptedRun
            ? restarted
              ? undefined
              : existing?.completed_at
            : existing!.completed_at,
          output_preview: acceptedRun
            ? restarted
              ? undefined
              : existing?.output_preview
            : existing!.output_preview,
          suspended_reason: acceptedRun
            ? restarted
              ? undefined
              : existing?.suspended_reason
            : existing!.suspended_reason,
        });
        if (acceptedRun && event.taskId !== undefined) {
          this.setActiveTaskId(sessionId, event.subagentId, event.taskId);
        }
        return;
      }
      case 'subagent.started': {
        const entry = this.bySession.get(sessionId)?.get(event.subagentId);
        if (!entry) return;
        const eventAt = finiteTime(event.time);
        const existingStartedAt = parsedTime(entry.started_at);
        if (isTerminalStatus(entry.status)) {
          const endedAt = parsedTime(entry.completed_at);
          const disposedAt = this.disposals(sessionId).get(event.subagentId);
          if (
            eventAt === undefined ||
            !crossesBoundary(eventAt, endedAt) ||
            !crossesBoundary(eventAt, disposedAt)
          ) return;
          Object.assign(
            entry,
            this.resetGeneration(sessionId, event.subagentId, eventAt),
            {
              live: true,
              refreshing: undefined,
              refreshing_until: undefined,
              status: 'running',
              subagent_phase: 'working',
            },
          );
          if (event.taskId !== undefined) {
            this.setActiveTaskId(sessionId, event.subagentId, event.taskId);
          }
          return;
        }
        if (entry.status === 'unknown' || entry.live === false) {
          const disposedAt = this.disposals(sessionId).get(event.subagentId);
          if (eventAt === undefined || !crossesBoundary(eventAt, disposedAt)) return;
          Object.assign(
            entry,
            this.resetGeneration(sessionId, event.subagentId, eventAt),
            {
              live: true,
              refreshing: undefined,
              refreshing_until: undefined,
              status: 'running',
              subagent_phase: 'working',
            },
          );
          if (event.taskId !== undefined) {
            this.setActiveTaskId(sessionId, event.subagentId, event.taskId);
          }
          return;
        }
        if (
          eventAt !== undefined &&
          existingStartedAt !== undefined &&
          eventAt < existingStartedAt
        ) {
          return;
        }
        entry.live = true;
        clearRefreshing(entry);
        entry.status = 'running';
        entry.subagent_phase = 'working';
        entry.suspended_reason = undefined;
        entry.completed_at = undefined;
        entry.started_at ??= isoTime(eventAt) ?? new Date().toISOString();
        if (event.taskId !== undefined && !this.taskIds(sessionId).has(event.subagentId)) {
          this.setActiveTaskId(sessionId, event.subagentId, event.taskId);
        }
        return;
      }
      case 'subagent.suspended': {
        const entry = this.bySession.get(sessionId)?.get(event.subagentId);
        if (!entry || isTerminalStatus(entry.status)) return;
        const eventAt = finiteTime(event.time);
        const existingStartedAt = parsedTime(entry.started_at);
        if (entry.status === 'unknown' || entry.live === false) {
          const disposedAt = this.disposals(sessionId).get(event.subagentId);
          if (eventAt === undefined || !crossesBoundary(eventAt, disposedAt)) return;
          Object.assign(
            entry,
            this.resetGeneration(sessionId, event.subagentId, eventAt),
            {
              live: true,
              refreshing: undefined,
              refreshing_until: undefined,
              status: 'running',
              subagent_phase: 'suspended',
              suspended_reason: event.reason,
            },
          );
          return;
        }
        if (
          eventAt !== undefined &&
          existingStartedAt !== undefined &&
          eventAt < existingStartedAt
        ) {
          return;
        }
        entry.live = true;
        clearRefreshing(entry);
        entry.status = 'running';
        entry.subagent_phase = 'suspended';
        entry.suspended_reason = event.reason;
        entry.started_at ??= isoTime(eventAt) ?? new Date().toISOString();
        return;
      }
      case 'subagent.completed': {
        this.finishLifecycle(
          sessionId,
          event.subagentId,
          'completed',
          'completed',
          event.resultSummary,
          event.time,
          event.taskId,
        );
        return;
      }
      case 'subagent.failed': {
        this.finishLifecycle(
          sessionId,
          event.subagentId,
          event.error === 'terminated' ? 'cancelled' : 'failed',
          event.error === 'terminated' ? undefined : 'failed',
          event.error,
          event.time,
          event.taskId,
        );
        return;
      }
      case 'turn.started': {
        if (event.agentId === 'main') return;
        const entry = this.bySession.get(sessionId)?.get(event.agentId);
        if (!entry) return;
        const eventAt = finiteTime(event.time);
        const existingStartedAt = parsedTime(entry.started_at);
        if (isTerminalStatus(entry.status) || entry.status === 'unknown' || entry.live === false) {
          const endedAt = isTerminalStatus(entry.status) ? parsedTime(entry.completed_at) : undefined;
          const disposedAt = this.disposals(sessionId).get(event.agentId);
          if (
            eventAt === undefined ||
            !crossesBoundary(eventAt, endedAt) ||
            !crossesBoundary(eventAt, disposedAt)
          ) return;
          Object.assign(
            entry,
            this.resetGeneration(sessionId, event.agentId, eventAt),
            {
              live: true,
              refreshing: undefined,
              refreshing_until: undefined,
              status: 'running',
              subagent_phase: 'working',
            },
          );
          return;
        }
        if (
          eventAt !== undefined &&
          existingStartedAt !== undefined &&
          eventAt < existingStartedAt
        ) {
          return;
        }
        entry.live = true;
        clearRefreshing(entry);
        entry.status = 'running';
        entry.subagent_phase = 'working';
        entry.suspended_reason = undefined;
        entry.completed_at = undefined;
        entry.started_at ??= isoTime(eventAt) ?? new Date().toISOString();
        return;
      }
      case 'agent.disposed': {
        const observedAt = finiteTime(event.time) ?? Date.now();
        const disposals = this.disposals(sessionId);
        const disposedAt = Math.max(disposals.get(event.agentId) ?? Number.NEGATIVE_INFINITY, observedAt);
        disposals.set(event.agentId, disposedAt);
        const entry = this.bySession.get(sessionId)?.get(event.agentId);
        if (!entry) return;
        const activeSince = parsedTime(entry.started_at) ?? parsedTime(entry.created_at);
        if (activeSince !== undefined && activeSince > disposedAt) return;
        entry.live = false;
        clearRefreshing(entry);
        return;
      }
      case 'tool.call.started': {
        const entry = this.bySession.get(sessionId)?.get(event.agentId);
        if (!entry || entry.status === 'unknown') return;
        const eventAt = finiteTime(event.time);
        const existingStartedAt = parsedTime(entry.started_at);
        if (isTerminalStatus(entry.status) || entry.live === false) {
          const endedAt = isTerminalStatus(entry.status) ? parsedTime(entry.completed_at) : undefined;
          const disposedAt = this.disposals(sessionId).get(event.agentId);
          if (
            eventAt === undefined ||
            !crossesBoundary(eventAt, endedAt) ||
            !crossesBoundary(eventAt, disposedAt)
          ) return;
          Object.assign(
            entry,
            this.resetGeneration(sessionId, event.agentId, eventAt),
            {
              live: true,
              refreshing: undefined,
              refreshing_until: undefined,
              status: 'running',
              subagent_phase: 'working',
            },
          );
        } else if (
          eventAt !== undefined &&
          existingStartedAt !== undefined &&
          eventAt < existingStartedAt
        ) {
          return;
        }
        const toolCalls = this.toolCalls(sessionId, event.agentId);
        toolCalls.add(event.toolCallId);
        entry.tool_call_count = toolCalls.size;
        clearRefreshing(entry);
        return;
      }
      case 'task.started':
      case 'task.terminated': {
        this.seedTask(sessionId, event.agentId, event.info as AgentTaskInfo, event.time);
        return;
      }
      default:
        return;
    }
  }

  seedTask(
    sessionId: string,
    parentAgentId: string,
    info: AgentTaskInfo,
    eventTime?: number,
  ): void {
    if (info.kind !== 'agent' || info.agentId === undefined || info.agentId === '') return;
    const startedAtValue = finiteTime(info.startedAt);
    if (startedAtValue === undefined) return;
    const projection = projectTaskStatus(info.status);
    const roster = this.roster(sessionId);
    const existing = roster.get(info.agentId);
    const taskIds = this.taskIds(sessionId);
    const existingTaskId = taskIds.get(info.agentId);
    const matchingTaskId = existingTaskId === info.taskId;
    const distinctTaskId = existingTaskId !== undefined && !matchingTaskId;
    const generationStartedAt = this.generationStartedAtBySession
      .get(sessionId)
      ?.get(info.agentId);
    if (
      !matchingTaskId &&
      generationStartedAt !== undefined &&
      startedAtValue < generationStartedAt
    ) {
      return;
    }
    const existingStartedAt = parsedTime(existing?.started_at);
    const existingEndedAt = parsedTime(existing?.completed_at);
    const disposedAt = this.disposals(sessionId).get(info.agentId);
    const endedAtValue = info.endedAt === null ? undefined : finiteTime(info.endedAt);
    const terminalAt = endedAtValue ?? finiteTime(eventTime);
    const startedAt = new Date(startedAtValue).toISOString();
    const endedAt = isoTime(endedAtValue ?? (projection.terminal ? terminalAt : undefined));

    if (projection.terminal) {
      if (
        !matchingTaskId &&
        existing?.status === 'unknown' &&
        !crossesBoundary(startedAtValue, disposedAt)
      ) {
        return;
      }
      if (
        !matchingTaskId &&
        existingStartedAt !== undefined &&
        ((terminalAt !== undefined && terminalAt <= existingStartedAt) ||
          (distinctTaskId && startedAtValue <= existingStartedAt))
      ) {
        return;
      }
      const terminalBoundary = existingEndedAt ?? existingStartedAt;
      const restartsTerminal =
        existing !== undefined &&
        isTerminalStatus(existing.status) &&
        crossesBoundary(startedAtValue, terminalBoundary);
      const restartsActive =
        existing !== undefined &&
        !isTerminalStatus(existing.status) &&
        existing.status !== 'unknown' &&
        existingStartedAt !== undefined &&
        startedAtValue > existingStartedAt;
      const restartsUnknown =
        existing?.status === 'unknown' && crossesBoundary(startedAtValue, disposedAt);
      const restarted = restartsTerminal || restartsActive || restartsUnknown;
      if (
        existing !== undefined &&
        isTerminalStatus(existing.status) &&
        !restarted &&
        existing.status !== projection.status
      ) {
        return;
      }
      const generationReset = restarted
        ? this.resetGeneration(sessionId, info.agentId, startedAtValue)
        : undefined;
      roster.set(info.agentId, {
        ...existing,
        ...generationReset,
        id: info.agentId,
        session_id: sessionId,
        kind: 'subagent',
        description: existing?.description ?? info.description,
        live: restarted ? undefined : existing?.live,
        refreshing: undefined,
        refreshing_until: undefined,
        status: projection.status,
        subagent_phase: projection.phase,
        profile: info.profile ?? existing?.profile,
        parent_agent_id: parentAgentId,
        parent_tool_call_id: info.parentToolCallId ?? existing?.parent_tool_call_id,
        tool_call_count: restarted ? 0 : (existing?.tool_call_count ?? 0),
        run_in_background: restarted
          ? info.detached
          : (info.detached ?? existing?.run_in_background),
        model: restarted ? info.model : (info.model ?? existing?.model),
        thinking_effort: restarted
          ? info.thinkingEffort
          : (info.thinkingEffort ?? existing?.thinking_effort),
        thinking_effort_explicit: restarted
          ? info.thinkingEffortExplicit
          : (info.thinkingEffortExplicit ?? existing?.thinking_effort_explicit),
        executor_id: restarted
          ? info.executorId
          : (info.executorId ?? existing?.executor_id),
        executor_protocol: restarted
          ? info.executorProtocol
          : (info.executorProtocol ?? existing?.executor_protocol),
        created_at: existing?.created_at,
        started_at: restarted ? startedAt : (existing?.started_at ?? startedAt),
        completed_at: restarted ? endedAt : (existing?.completed_at ?? endedAt),
        output_preview:
          projection.status === 'completed'
            ? restarted
              ? undefined
              : existing?.output_preview
            : (info.stopReason ?? (restarted ? undefined : existing?.output_preview)),
        suspended_reason: restarted ? undefined : existing?.suspended_reason,
      });
      this.setActiveTaskId(sessionId, info.agentId, info.taskId);
      return;
    }

    if (disposedAt !== undefined && !crossesBoundary(startedAtValue, disposedAt)) return;
    const terminalBoundary = existingEndedAt ?? existingStartedAt;
    if (
      existing !== undefined &&
      isTerminalStatus(existing.status) &&
      !crossesBoundary(startedAtValue, terminalBoundary)
    ) {
      return;
    }
    if (
      existing !== undefined &&
      !isTerminalStatus(existing.status) &&
      existing.status !== 'unknown' &&
      distinctTaskId &&
      existingStartedAt !== undefined &&
      startedAtValue <= existingStartedAt
    ) {
      return;
    }
    const restarted =
      existing?.status === 'unknown' ||
      (existing !== undefined && isTerminalStatus(existing.status)) ||
      (existing !== undefined &&
        !isTerminalStatus(existing.status) &&
        distinctTaskId &&
        existingStartedAt !== undefined &&
        startedAtValue > existingStartedAt) ||
      (existing === undefined && disposedAt !== undefined);
    const generationReset = restarted
      ? this.resetGeneration(sessionId, info.agentId, startedAtValue)
      : undefined;
    const keepsSuspended = !restarted && existing?.subagent_phase === 'suspended';
    roster.set(info.agentId, {
      ...existing,
      ...generationReset,
      id: info.agentId,
      session_id: sessionId,
      kind: 'subagent',
      description: existing?.description ?? info.description,
      live: true,
      status: 'running',
      subagent_phase: keepsSuspended ? 'suspended' : 'working',
      profile: info.profile ?? existing?.profile,
      parent_agent_id: parentAgentId,
      parent_tool_call_id: info.parentToolCallId ?? existing?.parent_tool_call_id,
      tool_call_count: restarted ? 0 : (existing?.tool_call_count ?? 0),
      run_in_background: restarted
        ? info.detached
        : (info.detached ?? existing?.run_in_background),
      model: restarted ? info.model : (info.model ?? existing?.model),
      thinking_effort: restarted
        ? info.thinkingEffort
        : (info.thinkingEffort ?? existing?.thinking_effort),
      thinking_effort_explicit: restarted
        ? info.thinkingEffortExplicit
        : (info.thinkingEffortExplicit ?? existing?.thinking_effort_explicit),
      executor_id: restarted
        ? info.executorId
        : (info.executorId ?? existing?.executor_id),
      executor_protocol: restarted
        ? info.executorProtocol
        : (info.executorProtocol ?? existing?.executor_protocol),
      created_at: existing?.created_at,
      started_at: restarted ? startedAt : (existing?.started_at ?? startedAt),
      completed_at: undefined,
      output_preview: undefined,
      suspended_reason: keepsSuspended ? existing?.suspended_reason : undefined,
    });
    this.setActiveTaskId(sessionId, info.agentId, info.taskId);
  }

  markRefreshing(sessionId: string, agentId: string, time?: number): void {
    const entry = this.bySession.get(sessionId)?.get(agentId);
    if (!entry || (!isTerminalStatus(entry.status) && entry.live !== false)) return;
    const eventAt = finiteTime(time);
    const endedAt = parsedTime(entry.completed_at);
    const disposedAt = this.disposals(sessionId).get(agentId);
    if (
      eventAt === undefined ||
      (endedAt !== undefined && eventAt < endedAt) ||
      (disposedAt !== undefined && eventAt < disposedAt)
    ) return;
    entry.live = undefined;
    entry.refreshing = true;
    entry.refreshing_until = refreshingUntil();
  }

  get(sessionId: string): SnapshotSubagent[] {
    const roster = this.bySession.get(sessionId);
    if (!roster) return [];
    const result: SnapshotSubagent[] = [];
    for (const entry of roster.values()) {
      if (entry.refreshing === true && (parsedTime(entry.refreshing_until) ?? 0) <= Date.now()) {
        clearRefreshing(entry);
        if (entry.live !== true || isTerminalStatus(entry.status)) entry.live = false;
      }
      const { status, subagent_phase: phase, ...rest } = entry;
      if (status === 'unknown' || phase === 'unknown') continue;
      result.push({ ...rest, status, subagent_phase: phase });
    }
    return result;
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.toolCallsBySession.delete(sessionId);
    this.taskIdsBySession.delete(sessionId);
    this.retiredTaskIdsBySession.delete(sessionId);
    this.generationStartedAtBySession.delete(sessionId);
    this.disposedAtBySession.delete(sessionId);
  }

  private resetGeneration(
    sessionId: string,
    agentId: string,
    startedAt: number,
  ): Partial<TrackedSubagent> {
    this.toolCalls(sessionId, agentId).clear();
    const taskIds = this.taskIds(sessionId);
    const previousTaskId = taskIds.get(agentId);
    if (previousTaskId !== undefined) {
      this.retiredTaskIds(sessionId, agentId).add(previousTaskId);
      taskIds.delete(agentId);
    }
    this.generationStarts(sessionId).set(agentId, startedAt);
    const timestamp = new Date(startedAt).toISOString();
    return {
      refreshing: true,
      refreshing_until: refreshingUntil(),
      tool_call_count: 0,
      run_in_background: undefined,
      model: undefined,
      thinking_effort: undefined,
      started_at: timestamp,
      completed_at: undefined,
      output_preview: undefined,
      suspended_reason: undefined,
    };
  }

  private finishLifecycle(
    sessionId: string,
    agentId: string,
    status: 'completed' | 'failed' | 'cancelled',
    phase: 'completed' | 'failed' | undefined,
    output: string,
    time: number | undefined,
    taskId?: string,
  ): void {
    const entry = this.bySession.get(sessionId)?.get(agentId);
    if (!entry || isTerminalStatus(entry.status)) return;
    const currentTaskId = this.taskIdsBySession.get(sessionId)?.get(agentId);
    if (
      entry.run_in_background === true &&
      currentTaskId !== undefined &&
      taskId !== currentTaskId
    ) {
      return;
    }
    const eventAt = finiteTime(time);
    const existingStartedAt = parsedTime(entry.started_at);
    if (
      eventAt !== undefined &&
      existingStartedAt !== undefined &&
      eventAt < existingStartedAt
    ) {
      return;
    }
    clearRefreshing(entry);
    entry.subagent_phase = phase;
    entry.status = status;
    entry.completed_at ??= isoTime(eventAt) ?? new Date().toISOString();
    entry.output_preview = output;
  }

  private setActiveTaskId(sessionId: string, agentId: string, taskId: string): void {
    const taskIds = this.taskIds(sessionId);
    const previousTaskId = taskIds.get(agentId);
    if (previousTaskId !== undefined && previousTaskId !== taskId) {
      this.retiredTaskIds(sessionId, agentId).add(previousTaskId);
    }
    taskIds.set(agentId, taskId);
  }

  private retiredTaskIds(sessionId: string, agentId: string): Set<string> {
    let byAgent = this.retiredTaskIdsBySession.get(sessionId);
    if (byAgent === undefined) {
      byAgent = new Map();
      this.retiredTaskIdsBySession.set(sessionId, byAgent);
    }
    let retired = byAgent.get(agentId);
    if (retired === undefined) {
      retired = new Set();
      byAgent.set(agentId, retired);
    }
    return retired;
  }

  private roster(sessionId: string): Map<string, TrackedSubagent> {
    let roster = this.bySession.get(sessionId);
    if (roster === undefined) {
      roster = new Map();
      this.bySession.set(sessionId, roster);
    }
    return roster;
  }

  private taskIds(sessionId: string): Map<string, string> {
    let taskIds = this.taskIdsBySession.get(sessionId);
    if (taskIds === undefined) {
      taskIds = new Map();
      this.taskIdsBySession.set(sessionId, taskIds);
    }
    return taskIds;
  }

  private generationStarts(sessionId: string): Map<string, number> {
    let generationStarts = this.generationStartedAtBySession.get(sessionId);
    if (generationStarts === undefined) {
      generationStarts = new Map();
      this.generationStartedAtBySession.set(sessionId, generationStarts);
    }
    return generationStarts;
  }

  private disposals(sessionId: string): Map<string, number> {
    let disposals = this.disposedAtBySession.get(sessionId);
    if (disposals === undefined) {
      disposals = new Map();
      this.disposedAtBySession.set(sessionId, disposals);
    }
    return disposals;
  }

  private toolCalls(sessionId: string, agentId: string): Set<string> {
    let byAgent = this.toolCallsBySession.get(sessionId);
    if (byAgent === undefined) {
      byAgent = new Map();
      this.toolCallsBySession.set(sessionId, byAgent);
    }
    let toolCalls = byAgent.get(agentId);
    if (toolCalls === undefined) {
      toolCalls = new Set();
      byAgent.set(agentId, toolCalls);
    }
    return toolCalls;
  }
}
