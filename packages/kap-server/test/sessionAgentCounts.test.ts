import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorageService } from '../../agent-core-v2/src/persistence/backends/node-fs/fileStorageService';
import { IAppendLogStore, IFileSystemStorageService, IAtomicDocumentStore, IModelAliasService, IModelService, ISessionIndex, ISessionManager, IWorkspaceService, type AgentMeta, type Scope } from '@kiki/agent-core-v2';
import { sessionSnapshotResponseSchema, type SnapshotSubagent } from '@kiki/protocol';
import { assembleBrowseSnapshot } from '../src/routes/snapshot';
import { sessionAgentCounts } from '../src/routes/sessionAgentCounts';
import { sessionAgentRoster } from '../src/routes/sessionAgentRoster';
import type { SessionEventBroadcaster } from '../src/transport/ws/v1/sessionEventBroadcaster';

const row = (id: string, status: SnapshotSubagent['status'], live = true): SnapshotSubagent => ({
  id, agent_id: id, session_id: 'fixture-session', kind: 'subagent', description: id,
  created_at: new Date(1).toISOString(), status, live,
});

describe('session agent metadata counts', () => {
  it.each([0, 400 * 1024 * 1024])('retains 300 cold agents and restores the main binding with %s bytes of wire', async (wireBytes) => {
    const execution = { version: 1 as const, selection: { executor: 'native' }, effective: { kiki_context: [], allow_kiki_subagents: true }, sources: {}, generation: 1 };
    const agents: Record<string, AgentMeta> = { main: { type: 'main', model: 'example/model', thinkingEffort: 'max', labels: { profileName: 'example-profile' }, execution } };
    for (let i = 0; i < 300; i += 1) agents[`child-${i}`] = {
      type: 'sub', parentAgentId: 'main', status: i < 280 ? 'completed' : i < 290 ? 'failed' : undefined,
      resultSummary: 'historical result'.repeat(100),
    };
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 2, archived: false, agents };
    const readMetadata = vi.fn(async (_scope: string, key: string) => key === 'state.json' ? meta : undefined);
    const manager = { get: vi.fn(() => undefined), acquire: vi.fn(), isEphemeral: vi.fn(() => false) };
    const bindingReads: string[] = [];
    const home = await mkdtemp(join(tmpdir(), 'roster-counts-'));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const storage = new FileStorageService(home);
    vi.spyOn(storage, 'size').mockResolvedValue(wireBytes);
    vi.spyOn(storage, 'mtime').mockResolvedValue(0);
    const services = new Map<unknown, unknown>([
      [IFileSystemStorageService, storage],
      [IAppendLogStore, { read: async function* (scope: string) { bindingReads.push(scope); yield* []; } }],
      [IModelService, { ready: Promise.resolve(), resolveId: (id: string) => id }],
      [IModelAliasService, { resolvePrimary: () => undefined }],
      [ISessionManager, manager], [ISessionIndex, { get: async () => ({ ...meta, workspaceId: 'wd_fixture_000000000000' }) }],
      [IAtomicDocumentStore, { get: readMetadata }], [IWorkspaceService, { get: async () => ({ root: 'C:/fixture' }) }],
    ]);
    const core = { accessor: { get: (id: unknown) => {
      if (!services.has(id)) throw new Error('Unexpected service/body load');
      return services.get(id);
    } } } as unknown as Scope;
    const broadcaster = { getCursor: async () => ({ seq: 1, epoch: 'fixture-epoch' }) } as unknown as SessionEventBroadcaster;
    const snapshot = await assembleBrowseSnapshot(core, broadcaster, 'fixture-session');
    expect(snapshot.subagents!.length).toBeLessThan(300);
    expect(snapshot.agent_counts).toEqual({ total: 301, subagents: 300, completed: 280, failed: 10, cancelled: 0, active: 0, idle: 0, unknown: 10 });
    const parsed = sessionSnapshotResponseSchema.safeParse(snapshot);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(readMetadata.mock.calls.filter(([, key]) => key === 'state.json')).toHaveLength(1);
    expect(parsed.data?.session.agent_config).toMatchObject({ model: 'example/model', profile: 'example-profile', execution });
    expect(bindingReads).toEqual([]);
    expect(manager.acquire).not.toHaveBeenCalled();
    expect(snapshot.messages.items).toEqual([]);
  });

  it('deduplicates a new live child, completion and disposal while retaining historical registration', () => {
    const agents = { main: {}, old: { status: 'completed' as const }, cold: {} };
    expect(sessionAgentCounts(agents, [row('new', 'running')])).toEqual({ total: 4, subagents: 3, completed: 1, failed: 0, cancelled: 0, active: 1, idle: 0, unknown: 1 });
    expect(sessionAgentCounts({ ...agents, new: { status: 'completed' } }, [row('new', 'completed', false)]))
      .toEqual({ total: 4, subagents: 3, completed: 2, failed: 0, cancelled: 0, active: 0, idle: 0, unknown: 1 });
    expect(sessionAgentCounts(agents, [row('new', 'running', false)]).active).toBe(0);
    expect(sessionAgentCounts(agents, [{ ...row('new', 'running'), refreshing: true }]).active).toBe(0);
    expect(sessionAgentCounts({ main: {}, cold: {} }, []).total).toBe(2);
  });
});


describe('lightweight metadata roster', () => {
  it('prefers the current committed binding over an old spawn snapshot', () => {
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 20, archived: false, agents: { child: {
      model: 'example/current-model', thinkingEffort: 'max', thinkingEffortExplicit: false, executor: 'codex', executorProtocol: 'app-server',
    } } };
    const roster = sessionAgentRoster(meta.id, meta, [{ ...row('child', 'running'), model: 'example/spawn-model', thinking_effort: 'low',
      thinking_effort_explicit: true, executor_id: 'native', executor_protocol: 'native', subagent_phase: 'working' }]);
    expect(roster[0]).toMatchObject({ model: 'example/current-model', thinking_effort: 'max', thinking_effort_explicit: false,
      executor_id: 'codex', executor_protocol: 'app-server' });
    expect(sessionAgentRoster(meta.id, { ...meta, agents: { child: { thinkingEffortExplicit: true } } }, roster)[0]).toMatchObject({
      model: 'example/current-model', thinking_effort: 'max', thinking_effort_explicit: false, executor_id: 'codex', executor_protocol: 'app-server',
    });
    expect(sessionAgentRoster(meta.id, { ...meta, agents: { child: { executor: 'native', thinkingEffort: 'high' } } }, roster)[0]).toMatchObject({
      executor_id: 'native', executor_protocol: undefined, thinking_effort: 'high', thinking_effort_explicit: undefined,
    });
  });
  it('uses a live committed model while its metadata mirror still holds the previous binding', () => {
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 20, archived: false,
      agents: { child: { model: 'example/old' } } };
    const runtime = new Map([['child', { lifecycle: 'ready' as const, background: [], model: 'example/current' }]]);
    expect(sessionAgentRoster(meta.id, meta, [], runtime)[0]).toMatchObject({
      model: 'example/current', activity_status: 'idle', status_source: 'runtime',
    });
  });

  it('uses immutable metadata birth for queued and resumed runs and leaves legacy unknown', () => {
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 2, archived: false,
      agents: { child: { createdAt: 100 }, legacy: {} } };
    for (const runStart of [200, 300]) {
      const roster = sessionAgentRoster(meta.id, meta, [
        { ...row('child', 'running'), created_at: new Date(runStart).toISOString(), started_at: new Date(runStart).toISOString(), subagent_phase: 'queued' },
        row('legacy', 'running'),
      ]);
      expect(roster[0]).toMatchObject({ created_at: new Date(100).toISOString(), started_at: new Date(runStart).toISOString() });
      expect(roster[1]?.created_at).toBeUndefined();
    }
    expect(sessionAgentRoster(meta.id, meta)[0]?.created_at).toBe(new Date(100).toISOString());
  });
  it('unions every registered identity with the smaller replay roster and records real name/state provenance', () => {
    const agents: Record<string, AgentMeta> = { main: {} };
    for (let index = 0; index < 706; index += 1) agents[`child-${index}`] = {
      type: 'sub', status: index < 704 ? 'completed' : undefined, completedAt: index < 704 ? 10 : undefined,
      displayName: 'researcher', userLabel: `Investigation ${index}`, model: 'fixture/model',
    };
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 10, archived: false, agents };
    const roster = sessionAgentRoster(meta.id, meta, Array.from({ length: 523 }, (_, index) => row(`child-${index}`, 'running', false)));
    expect(roster).toHaveLength(706);
    expect(roster[633]).toMatchObject({ label: 'Investigation 633', name_source: 'user_label', activity_status: 'completed', status_source: 'metadata', live: false });
    expect(roster[705]).toMatchObject({ label: 'Investigation 705', activity_status: 'unknown', status_source: 'metadata', live: false });
    expect(sessionAgentCounts(agents, roster)).toEqual({ total: 707, subagents: 706, completed: 704, failed: 0, cancelled: 0, active: 0, idle: 0, unknown: 2 });
  });

  it('distinguishes an idle live scope from an active turn and does not revive a missing phase or a completed old generation', () => {
    const agents = { main: {}, idle: { displayName: 'worker' }, cold: { labels: { collaborationTaskName: 'Recovered task' } }, resumed: { status: 'completed' as const, completedAt: 10 }, finished: {} };
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 10, archived: false, agents };
    const turn = { turnId: 2, origin: { kind: 'user' as const }, phase: 'running' as const, step: 1, ending: false, pendingApprovals: [], activeToolCalls: [], since: 20 };
    const roster = sessionAgentRoster(meta.id, meta, [
      { ...row('resumed', 'running'), started_at: new Date(2).toISOString(), completed_at: new Date(10).toISOString(), subagent_phase: 'working' },
      { ...row('cold', 'running'), live: undefined, subagent_phase: 'working' },
      { ...row('finished', 'running'), started_at: new Date(20).toISOString(), subagent_phase: 'working' },
    ], new Map([
      ['idle', { lifecycle: 'ready', background: [] }], ['resumed', { lifecycle: 'ready', background: [], turn }],
      ['finished', { lifecycle: 'ready', background: [], lastTurn: { turnId: 3, reason: 'completed', at: 30 } }],
    ]));
    expect(roster.find((entry) => entry.id === 'idle')).toMatchObject({ activity_status: 'idle', status_source: 'runtime' });
    expect(roster.find((entry) => entry.id === 'cold')).toMatchObject({ label: 'Recovered task', name_source: 'collaboration_task', activity_status: 'unknown', status_source: 'metadata' });
    expect(roster.find((entry) => entry.id === 'resumed')).toMatchObject({ status: 'running', activity_status: 'running', status_source: 'runtime', started_at: new Date(20).toISOString(), completed_at: undefined });
    expect(roster.find((entry) => entry.id === 'finished')).toMatchObject({ status: 'completed', activity_status: 'completed', completed_at: new Date(30).toISOString(), status_source: 'runtime' });
    expect(sessionAgentCounts(agents, roster)).toEqual({ total: 5, subagents: 4, completed: 1, failed: 0, cancelled: 0, active: 1, idle: 1, unknown: 1 });
  });

  it.each(['queued', 'working'] as const)('keeps a newer live %s generation active after an older terminal turn', (phase) => {
    const agents = { main: {}, child: { status: 'completed' as const, completedAt: 10 } };
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 10, archived: false, agents };
    const roster = sessionAgentRoster(meta.id, meta, [{
      ...row('child', 'running'), started_at: new Date(40).toISOString(), subagent_phase: phase,
    }], new Map([['child', { lifecycle: 'ready', background: [], lastTurn: { turnId: 1, reason: 'completed', at: 30 } }]]));
    expect(roster[0]).toMatchObject({ status: 'running', activity_status: 'running', live: true,
      status_source: 'runtime', started_at: new Date(40).toISOString(), completed_at: undefined });
    expect(sessionAgentCounts(agents, roster).active).toBe(1);
  });

  it.each(['completed', 'cancelled', 'failed', 'blocked'] as const)('projects a restored %s turn outcome instead of idle', (reason) => {
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 30, archived: false, agents: { child: {} } };
    const runtime = new Map([['child', { lifecycle: 'ready' as const, background: [], lastTurn: { turnId: 1, reason, at: 20 } }]]);
    const expected = reason === 'blocked' ? 'failed' : reason;
    expect(sessionAgentRoster(meta.id, meta, [], runtime)[0]).toMatchObject({
      activity_status: expected, status: expected, status_source: 'runtime', completed_at: new Date(20).toISOString(),
    });
  });

  it('does not label a tool wait or an open tracked task as idle', () => {
    const meta = {
      id: 'fixture-session', createdAt: 1, updatedAt: 10, archived: false,
      agents: {
        waiting: { displayName: 'workspace_entry_performance' },
        tasked: { displayName: 'open-task' },
        free: { displayName: 'free' },
        ended: { status: 'completed' as const, completedAt: 10 },
      },
    };
    const toolTurn = {
      turnId: 4, origin: { kind: 'user' as const }, phase: 'tool_call' as const, step: 2, ending: false,
      pendingApprovals: [], activeToolCalls: [{ toolCallId: 'call-1', name: 'read', since: 50 }], since: 40,
    };
    const roster = sessionAgentRoster(meta.id, meta, [
      { ...row('tasked', 'running'), subagent_phase: undefined },
      { ...row('ended', 'running', false) },
    ], new Map([
      ['waiting', { lifecycle: 'ready', background: [], turn: toolTurn }],
      ['free', { lifecycle: 'ready', background: [] }],
      ['tasked', { lifecycle: 'ready', background: [] }],
    ]));
    expect(roster.find((entry) => entry.id === 'waiting')).toMatchObject({
      activity_status: 'running', status: 'running', status_source: 'runtime',
    });
    expect(roster.find((entry) => entry.id === 'tasked')).toMatchObject({
      activity_status: 'running', status: 'running', status_source: 'runtime',
    });
    expect(roster.find((entry) => entry.id === 'free')).toMatchObject({
      activity_status: 'idle', status: 'running', status_source: 'runtime',
    });
    expect(roster.find((entry) => entry.id === 'ended')).toMatchObject({
      activity_status: 'completed', status: 'completed',
    });
  });

  it.each(['completed', 'cancelled'] as const)('exposes failed saving after execution %s ahead of a retained running overlay', (executionOutcome) => {
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 30, archived: false,
      agents: { main: {}, child: { status: 'failed' as const, completedAt: 10, error: 'old outcome' } } };
    const turn = { turnId: 2, origin: { kind: 'user' as const }, phase: 'running' as const, step: 1, ending: false,
      pendingApprovals: [], activeToolCalls: [], since: 20 };
    const roster = sessionAgentRoster(meta.id, meta, [{ ...row('child', 'running'), started_at: new Date(20).toISOString(), subagent_phase: 'working' }],
      new Map([['child', { lifecycle: 'ready', background: [], turn, persistenceFailure: { executionOutcome, message: 'Turn execution ended, but saving failed.' } }]]));
    expect(roster[0]).toMatchObject({ status: 'failed', activity_status: 'failed', status_source: 'runtime', live: true,
      completed_at: undefined, stop_reason: 'Turn execution ended, but saving failed.' });
    expect(sessionAgentCounts(meta.agents, roster)).toMatchObject({ active: 0, failed: 1 });
  });

  it('does not label an agent idle while a finite background task is executing', () => {
    const meta = {
      id: 'fixture-session', createdAt: 1, updatedAt: 10, archived: false,
      agents: { main: {}, 'agent-38': { displayName: 'worker' } },
    };
    const roster = sessionAgentRoster(meta.id, meta, [], new Map([
      ['agent-38', { lifecycle: 'ready', background: [{ kind: 'shell', id: 'task-finite', since: 50 }] }],
    ]));
    expect(roster.find((entry) => entry.id === 'agent-38')).toMatchObject({
      activity_status: 'running', status: 'running', status_source: 'runtime', live: true,
    });
  });

  it('resolves sealed and unsealed session branches cleanly as completed or idle instead of unknown when unloaded', () => {
    const agents: Record<string, AgentMeta> = {
      main: {},
      'branch-open': {
        type: 'sub',
        parentAgentId: 'main',
        userLabel: 'Investigate lockfile',
        labels: { branch: 'true', branchSeed: 'fresh', branchInitiator: 'user', toolsLocked: 'false' },
      },
      'branch-merged': {
        type: 'sub',
        parentAgentId: 'main',
        userLabel: 'Audit cache layer',
        labels: { branch: 'true', branchSeed: 'compact', branchInitiator: 'agent', toolsLocked: 'false', branchSealed: 'true' },
      },
    };
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 10, archived: false, agents };
    const roster = sessionAgentRoster(meta.id, meta);
    expect(roster.find((entry) => entry.id === 'branch-open')).toMatchObject({
      is_branch: true,
      branch_seed: 'fresh',
      branch_sealed: false,
      activity_status: 'idle',
    });
    expect(roster.find((entry) => entry.id === 'branch-merged')).toMatchObject({
      is_branch: true,
      branch_seed: 'compact',
      branch_sealed: true,
      status: 'completed',
      activity_status: 'completed',
    });
    expect(sessionAgentCounts(agents, roster)).toEqual({
      total: 3,
      subagents: 2,
      completed: 1,
      failed: 0,
      cancelled: 0,
      active: 0,
      idle: 1,
      unknown: 0,
    });
  });

  it('clears refreshing lease when live runtime confirms active turn or newer terminal outcome without reporting unknown', () => {
    const agents: Record<string, AgentMeta> = {
      main: {},
      resumed: { type: 'sub', parentAgentId: 'main', status: 'completed', completedAt: 100, resultSummary: 'old run', error: 'old err' },
    };
    const meta = { id: 'fixture-session', createdAt: 1, updatedAt: 100, archived: false, agents };
    const refreshingRow: SnapshotSubagent = {
      ...row('resumed', 'completed'),
      started_at: new Date(50).toISOString(),
      completed_at: new Date(100).toISOString(),
      subagent_phase: 'completed',
      output_preview: 'old run',
      stop_reason: 'old err',
      live: undefined,
      refreshing: true,
      refreshing_until: new Date(Date.now() + 120_000).toISOString(),
    };
    const activeTurn = {
      turnId: 2, origin: { kind: 'user' as const }, phase: 'running' as const, step: 1, ending: false,
      pendingApprovals: [], activeToolCalls: [], since: 200,
    };
    const runningRoster = sessionAgentRoster(meta.id, meta, [refreshingRow], new Map([
      ['resumed', { lifecycle: 'ready', background: [], turn: activeTurn }],
    ]));
    expect(runningRoster[0]).toMatchObject({
      status: 'running',
      activity_status: 'running',
      subagent_phase: 'working',
      status_source: 'runtime',
      live: true,
      refreshing: undefined,
      refreshing_until: undefined,
      started_at: new Date(200).toISOString(),
      completed_at: undefined,
      output_preview: undefined,
      stop_reason: undefined,
    });
    expect(sessionAgentCounts(agents, runningRoster)).toEqual({
      total: 2, subagents: 1, completed: 0, failed: 0, cancelled: 0, active: 1, idle: 0, unknown: 0,
    });

    const settledRoster = sessionAgentRoster(meta.id, meta, [refreshingRow], new Map([
      ['resumed', { lifecycle: 'ready', background: [], lastTurn: { turnId: 2, reason: 'failed', at: 300 } }],
    ]));
    expect(settledRoster[0]).toMatchObject({
      status: 'failed',
      activity_status: 'failed',
      subagent_phase: 'failed',
      status_source: 'runtime',
      refreshing: undefined,
      refreshing_until: undefined,
      completed_at: new Date(300).toISOString(),
    });
    expect(sessionAgentCounts(agents, settledRoster)).toEqual({
      total: 2, subagents: 1, completed: 0, failed: 1, cancelled: 0, active: 0, idle: 0, unknown: 0,
    });
  });
});
