import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { IConfigService } from '#/app/config/config';
import { UNKNOWN_CAPABILITY, type ModelCapability } from '#/kosong/contract/capability';
import { IAgentActivityView, type AgentActivityState, type AgentActivityTelemetry } from '#/agent/activityView/activityView';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService, type AgentLoopStatus } from '#/agent/loop/loop';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import type { AgentExecutionStatus } from '#/app/agentExecutor/agentExecutor';
import { AgentListTool } from '#/agent/tools/agent-list/agentListTool';
import { IAgentListTool, type AgentListInput, type AgentListOutput } from '#/agent/tools/agent-list/agent-list';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentTaskService } from '#/agent/task/task';
import { ISessionMetadata, type AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import {
  COLLABORATION_AGENT_TYPE_LABEL,
  COLLABORATION_TASK_NAME_LABEL,
} from '#/session/agentCollaboration/registry';
import { SUBAGENT_SECTION, type SubagentConfig } from '#/session/subagent/configSection';
import { Event } from '#/_base/event';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { ISubagentTool } from '#/agent/tools/agent/agent';
import type { DispatchCatalogQueryOutput } from '#/agent/tools/agent/dispatchDirectory';
import {
  normalizeAgentProfile,
  type AgentProfileRouteCatalogEntry,
} from '#/app/agentProfileCatalog/agentProfileCatalog';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { createTestAgent, sessionServices, type TestAgentContext } from '../../../harness';
import { executeTool } from '../../../tools/fixtures/execute-tool';

const signal = new AbortController().signal;
const disposables = new DisposableStore();
afterEach(async () => {
  vi.useRealTimers();
  await disposables.clear();
});

function childMeta(options: {
  readonly parent?: string;
  readonly name?: string;
  readonly profile?: string;
}): AgentMeta {
  const labels: Record<string, string> = {
    parentAgentId: options.parent ?? 'main',
  };
  if (options.name !== undefined) labels[COLLABORATION_TASK_NAME_LABEL] = options.name;
  if (options.profile !== undefined) labels[COLLABORATION_AGENT_TYPE_LABEL] = options.profile;
  return { type: 'sub', labels };
}

interface LiveChildStub {
  readonly execution?: AgentExecutionStatus['state'] | AgentExecutionStatus;
  readonly loop?: AgentLoopStatus;
  readonly profile?: Partial<ProfileData>;
  readonly activity?: {
    readonly state?: Partial<AgentActivityState>;
    readonly telemetry?: AgentActivityTelemetry;
  };
  readonly statusTokens?: number;
}

function makeTool(options: {
  readonly callerAgentId?: string;
  readonly agents?: Readonly<Record<string, AgentMeta>>;
  readonly execution?: Readonly<Record<string, AgentExecutionStatus['state']>>;
  readonly loops?: Readonly<Record<string, AgentLoopStatus>>;
  readonly liveChildren?: Readonly<Record<string, LiveChildStub>>;
  readonly subagentConfig?: SubagentConfig;
  readonly tasks?: readonly {
    readonly taskId?: string;
    readonly agentId: string;
    readonly status: 'running' | 'completed' | 'failed' | 'timed_out' | 'killed' | 'lost';
    readonly startedAt?: number;
    readonly endedAt?: number | null;
    readonly model?: string;
    readonly thinkingEffort?: string;
    readonly thinkingEffortExplicit?: boolean;
  }[];
}): IAgentListTool {
  const services = disposables.add(new TestInstantiationService());
  services.stub(IAgentScopeContext, { agentId: options.callerAgentId ?? 'main' });
  if (options.subagentConfig !== undefined) {
    services.stub(IConfigService, {
      get: (section: string) => (section === SUBAGENT_SECTION ? options.subagentConfig : undefined),
    } as unknown as IConfigService);
  }
  services.stub(ISessionMetadata, {
    read: async () => ({ agents: options.agents ?? {} }),
    getAgentExecutor: async (agentId: string) => options.agents?.[agentId]?.executor,
  } as ISessionMetadata);
  services.stub(IAgentTaskService, {
    list: () => (options.tasks ?? []).map((task, index) => ({
      kind: 'agent',
      taskId: task.taskId ?? `task-${String(index + 1)}`,
      description: '',
      agentId: task.agentId,
      status: task.status,
      startedAt: task.startedAt ?? index,
      endedAt: task.endedAt !== undefined ? task.endedAt : task.status === 'running' ? null : index,
      model: task.model,
      thinkingEffort: task.thinkingEffort,
      thinkingEffortExplicit: task.thinkingEffortExplicit,
    })),
  } as unknown as IAgentTaskService);
  services.stub(IAgentLifecycleService, {
    get: (agentId) => {
      const liveSpec = options.liveChildren?.[agentId];
      const stateOrStatus = liveSpec?.execution ?? options.execution?.[agentId];
      if (liveSpec === undefined && stateOrStatus === undefined) return undefined;
      const child = disposables.add(new TestInstantiationService());
      if (stateOrStatus !== undefined) {
        const execStatus: AgentExecutionStatus =
          typeof stateOrStatus === 'string' ? { state: stateOrStatus } : stateOrStatus;
        child.stub(IAgentExecutionService, { status: () => execStatus });
      }
      child.stub(IAgentLoopService, {
        status: () => liveSpec?.loop ?? options.loops?.[agentId] ?? { state: 'idle', pendingTurnIds: [], hasPendingRequests: false },
      });
      if (liveSpec?.profile !== undefined) {
        child.stub(IAgentProfileService, {
          data: () => ({
            modelCapabilities: UNKNOWN_CAPABILITY,
            thinkingLevel: 'off',
            systemPrompt: '',
            ...liveSpec.profile,
          }),
        } as unknown as IAgentProfileService);
      }
      if (liveSpec?.activity !== undefined) {
        child.stub(IAgentActivityView, {
          state: () => ({
            lifecycle: 'ready',
            background: [],
            ...liveSpec.activity?.state,
          }),
          telemetry: () => liveSpec.activity?.telemetry ?? { toolCallCount: 0 },
        } as IAgentActivityView);
      }
      if (liveSpec?.statusTokens !== undefined) {
        child.stub(IAgentTokenCountingService, {
          statusSize: () => liveSpec.statusTokens!,
        } as unknown as IAgentTokenCountingService);
      }
      return {
        id: agentId,
        kind: 'agent',
        accessor: child,
        dispose: () => child.dispose(),
      } satisfies IAgentScopeHandle;
    },
  });
  services.set(IAgentListTool, new SyncDescriptor(AgentListTool));
  return services.get(IAgentListTool);
}

async function listAgents(
  tool: IAgentListTool,
  args: Partial<AgentListInput> = {},
): Promise<AgentListOutput> {
  const result = await executeTool(tool, {
    turnId: 1,
    toolCallId: 'call_1',
    args,
    signal,
  });
  expect(result).toMatchObject({ isError: false });
  expect(typeof result.output).toBe('string');
  if (typeof result.output !== 'string') throw new Error('expected JSON text output');
  return JSON.parse(result.output) as AgentListOutput;
}

describe('AgentListTool', () => {
  it('ranks open branches and projects cold terminal and idle telemetry without tasks', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const branch: AgentMeta = { parentAgentId: 'main', labels: { branch: 'true' }, createdAt: 100 };
      const tool = makeTool({
        agents: {
          working: branch,
          waiting: { ...branch, branchTurn: { startedAt: 200, endedAt: 300, outcome: 'completed' } },
          merged: { ...branch, labels: { ...branch.labels, branchSealed: 'true' }, completedAt: 400 },
          broken: { ...branch, branchTurn: { startedAt: 500, endedAt: 600, outcome: 'failed' } },
        },
        liveChildren: { working: { execution: { state: 'running', startedAt: 800 }, activity: { telemetry: { lastActivityAt: 900, toolCallCount: 0 } } } },
      });
      expect((await listAgents(tool)).agents).toEqual([
        expect.objectContaining({ agent_id: 'working', status: 'running', elapsed_ms: 200, idle_ms: 100 }),
        expect.objectContaining({ agent_id: 'waiting', status: 'idle', elapsed_ms: 100, idle_ms: 700 }),
      ]);
      expect((await listAgents(tool, { include_finished: true })).agents.slice(2)).toEqual([
        expect.objectContaining({ agent_id: 'broken', status: 'errored', elapsed_ms: 100, idle_ms: 400 }),
        expect.objectContaining({ agent_id: 'merged', status: 'completed', elapsed_ms: 300, idle_ms: 600 }),
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });
  it.each(['completed', 'failed', 'cancelled'] as const)('uses a committed %s outcome when its task is no longer retained', async (status) => {
    for (const execution of [undefined, { worker: 'idle' as const }]) {
      const tool = makeTool({ agents: { worker: { ...childMeta({}), status, taskId: 'old-task', completedAt: 10 } }, execution });
      expect((await listAgents(tool)).agents).toEqual([]);
      expect((await listAgents(tool, { include_finished: true })).agents[0]?.status)
        .toBe(status === 'completed' ? 'completed' : status === 'failed' ? 'errored' : 'interrupted');
    }
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('uses a matching committed %s outcome above a stale running task', async (status) => {
    const tool = makeTool({ agents: { worker: { ...childMeta({}), status, taskId: 'task-1', completedAt: 10 } },
      execution: { worker: 'idle' }, tasks: [{ agentId: 'worker', status: 'running' }] });
    expect((await listAgents(tool)).agents).toEqual([]);
    expect((await listAgents(tool, { include_finished: true })).agents[0]?.status)
      .toBe(status === 'completed' ? 'completed' : status === 'failed' ? 'errored' : 'interrupted');
  });

  it('retains an already lost task despite a matching metadata outcome', async () => {
    const tool = makeTool({ agents: { worker: { ...childMeta({}), status: 'completed', taskId: 'task-1', completedAt: 10 } },
      tasks: [{ agentId: 'worker', status: 'lost' }] });
    expect((await listAgents(tool, { include_finished: true })).agents[0]?.status).toBe('interrupted');
  });

  it('keeps a later active execution ahead of the previous committed outcome', async () => {
    const tool = makeTool({ agents: { worker: { ...childMeta({}), status: 'completed', completedAt: 10 } },
      execution: { worker: 'running' } });
    expect((await listAgents(tool)).agents[0]?.status).toBe('running');
  });

  it('does not replace a newer tracking task with an older committed outcome', async () => {
    const tool = makeTool({ agents: { worker: { ...childMeta({}), status: 'completed', taskId: 'old-task', completedAt: 10 } },
      tasks: [{ agentId: 'worker', status: 'running', startedAt: 20 }] });
    expect((await listAgents(tool)).agents[0]?.status).toBe('running');
  });

  it.each([undefined, 'failed', 'completed'] as const)('keeps a persistence-blocked child discoverable with task status %s', async (status) => {
    const tool = makeTool({ agents: { worker: childMeta({ name: 'worker' }) }, execution: { worker: 'running' },
      loops: { worker: { state: 'running', activeTurnId: 3, finalizing: true, pendingTurnIds: [], hasPendingRequests: false,
        persistenceFailure: { executionOutcome: 'completed', message: 'storage append failed: no space left on device' } } },
      tasks: status === undefined ? [] : [{ agentId: 'worker', status }],
    });
    expect((await listAgents(tool)).agents).toEqual([{ agent_id: 'worker', name: 'worker', status: 'persistence_failed',
      persistence_failure: { turn_id: 3, execution_outcome: 'completed', message: 'storage append failed: no space left on device' } }]);
  });

  it.each(['timed_out', 'completed', 'failed', 'killed', 'lost'] as const)(
    'keeps a live child visible after its background task is %s',
    async (status) => {
      const tool = makeTool({
        agents: { worker: childMeta({ name: 'worker' }) },
        execution: { worker: 'running' },
        tasks: [{ agentId: 'worker', status }],
      });
      expect((await listAgents(tool)).agents).toEqual([
        { agent_id: 'worker', name: 'worker', status: 'running' },
      ]);
    },
  );

  it.each(['starting', 'running', 'cancelling'] as const)(
    'reports an untracked %s execution as running',
    async (state) => {
      const tool = makeTool({
        agents: { worker: childMeta({}) },
        execution: { worker: state },
      });
      expect((await listAgents(tool)).agents[0]).toMatchObject({
        agent_id: 'worker', status: 'running',
      });
    },
  );

  it('uses the settled task status after the live execution becomes idle', async () => {
    const execution: Record<string, AgentExecutionStatus['state']> = { worker: 'running' };
    const tool = makeTool({
      agents: { worker: childMeta({}) },
      execution,
      tasks: [{ agentId: 'worker', status: 'timed_out' }],
    });
    expect((await listAgents(tool)).agents[0]?.status).toBe('running');
    execution['worker'] = 'idle';
    expect((await listAgents(tool)).agents).toEqual([]);
    expect((await listAgents(tool, { include_finished: true })).agents[0]?.status).toBe('interrupted');
  });

  it('reports a broken live executor as errored, not running', async () => {
    const tool = makeTool({
      agents: { worker: childMeta({}) },
      execution: { worker: 'broken' },
    });
    expect((await listAgents(tool)).agents).toEqual([]);
    expect((await listAgents(tool, { include_finished: true })).agents[0]?.status).toBe('errored');
  });

  it('reports a closed executor as interrupted, not running', async () => {
    const tool = makeTool({
      agents: { worker: childMeta({}) },
      execution: { worker: 'closed' },
      tasks: [{ agentId: 'worker', status: 'running' }],
    });
    expect((await listAgents(tool)).agents).toEqual([]);
    expect((await listAgents(tool, { include_finished: true })).agents[0]?.status).toBe('interrupted');
  });

  it('lists a child that has no background task', async () => {
    const tool = makeTool({
      agents: {
        'untracked-1': childMeta({ profile: 'coder' }),
      },
    });

    expect(await listAgents(tool)).toEqual({
      agents: [
        {
          agent_id: 'untracked-1',
          profile: 'coder',
          status: 'untracked',
        },
      ],
    });
  });

  it('includes the name of a named Agent child', async () => {
    const tool = makeTool({
      agents: {
        'agent-7': childMeta({ name: 'researcher', profile: 'explore' }),
      },
    });

    expect(await listAgents(tool)).toEqual({
      agents: [
        {
          agent_id: 'agent-7',
          name: 'researcher',
          profile: 'explore',
          status: 'untracked',
        },
      ],
    });
  });

  it('excludes grandchildren of the caller', async () => {
    const tool = makeTool({
      agents: {
        'agent-child': childMeta({ name: 'worker', profile: 'coder' }),
        'agent-grand': childMeta({
          parent: 'agent-child',
          name: 'nested',
          profile: 'explore',
        }),
      },
    });

    expect(await listAgents(tool)).toEqual({
      agents: [
        {
          agent_id: 'agent-child',
          name: 'worker',
          profile: 'coder',
          status: 'untracked',
        },
      ],
    });
  });

  it('reports how many entries were omitted past the default 32-cap', async () => {
    const agents: Record<string, AgentMeta> = {};
    for (let index = 0; index < 51; index += 1) {
      const agentId = `child-${String(index).padStart(2, '0')}`;
      agents[agentId] = childMeta({});
    }
    const tool = makeTool({ agents });

    const listed = await listAgents(tool);
    expect(listed.omitted).toBe(19);
    expect(listed.note).toContain('19 further children omitted');
    expect(listed.agents).toHaveLength(32);
    expect(listed.agents[0]?.agent_id).toBe('child-00');
    expect(listed.agents[31]?.agent_id).toBe('child-31');
  });

  it('supports query filtering, explicit limit override, and [subagent].agentListLimit config', async () => {
    const agents: Record<string, AgentMeta> = {};
    for (let index = 0; index < 40; index += 1) {
      const agentId = `child-${String(index).padStart(2, '0')}`;
      agents[agentId] = childMeta({
        name: index === 37 ? 'target-needle' : `worker-${index}`,
        profile: index === 25 ? 'special-reviewer' : 'worker',
      });
    }
    const tool = makeTool({ agents, subagentConfig: { agentListLimit: 10 } });

    const configured = await listAgents(tool);
    expect(configured.agents).toHaveLength(10);
    expect(configured.omitted).toBe(30);

    const byName = await listAgents(tool, { query: 'NEEDLE' });
    expect(byName.agents.map((entry) => entry.agent_id)).toEqual(['child-37']);
    expect(byName.omitted).toBeUndefined();

    const byProfile = await listAgents(tool, { query: 'special-reviewer' });
    expect(byProfile.agents.map((entry) => entry.agent_id)).toEqual(['child-25']);

    const explicitLimit = await listAgents(tool, { limit: 5 });
    expect(explicitLimit.agents).toHaveLength(5);
    expect(explicitLimit.omitted).toBe(35);
  });

  it('caps 10,000 children cleanly with running and persistence_failed prioritized first', async () => {
    const agents: Record<string, AgentMeta> = {};
    for (let index = 0; index < 10_000; index += 1) {
      const agentId = `subagent-${String(index).padStart(5, '0')}`;
      agents[agentId] = {
        ...childMeta({ name: `worker-${index}`, profile: 'worker' }),
        createdAt: 1_000 + index,
        completedAt: 2_000 + index,
        status: 'completed',
      };
    }
    agents['subagent-00003'] = {
      ...childMeta({ name: 'active-alpha', profile: 'implementer' }),
      createdAt: 1_003,
    };
    agents['subagent-00004'] = {
      ...childMeta({ name: 'failed-persist', profile: 'worker' }),
      createdAt: 1_004,
    };
    const tool = makeTool({
      agents,
      liveChildren: {
        'subagent-00003': {
          execution: { state: 'running', startedAt: 99_000 },
        },
        'subagent-00004': {
          loop: {
            state: 'running',
            activeTurnId: 1,
            finalizing: true,
            pendingTurnIds: [],
            hasPendingRequests: false,
            persistenceFailure: { executionOutcome: 'completed', message: 'disk full' },
          },
        },
      },
    });

    const start = performance.now();
    const listed = await listAgents(tool, { include_finished: true });
    const elapsedMs = performance.now() - start;

    expect(listed.agents).toHaveLength(32);
    expect(listed.omitted).toBe(10_000 - 32);
    expect(listed.note).toBe(`${10_000 - 32} further children omitted; address known children by name or agent_id`);
    const topTwoIds = listed.agents.slice(0, 2).map((entry) => entry.agent_id);
    expect(topTwoIds).toContain('subagent-00003');
    expect(topTwoIds).toContain('subagent-00004');
    expect(listed.agents[2]?.agent_id).toBe('subagent-09999');
    expect(elapsedMs).toBeLessThan(100);
  });

  it('hides finished children until include_finished is true', async () => {
    const tool = makeTool({
      agents: {
        'agent-done': childMeta({ name: 'done', profile: 'coder' }),
        'agent-live': childMeta({ name: 'live', profile: 'coder' }),
      },
      tasks: [
        { agentId: 'agent-done', status: 'completed' },
        { agentId: 'agent-live', status: 'running' },
      ],
    });

    expect(await listAgents(tool)).toEqual({
      agents: [
        {
          agent_id: 'agent-live',
          name: 'live',
          profile: 'coder',
          status: 'running',
          elapsed_ms: expect.any(Number),
        },
      ],
    });
    expect(await listAgents(tool, { include_finished: true })).toEqual({
      agents: [
        {
          agent_id: 'agent-live',
          name: 'live',
          profile: 'coder',
          status: 'running',
          elapsed_ms: expect.any(Number),
        },
        {
          agent_id: 'agent-done',
          name: 'done',
          profile: 'coder',
          status: 'completed',
          elapsed_ms: 0,
        },
      ],
    });
  });

  it('uses the latest domain run record instead of the collaboration task label', async () => {
    const base = childMeta({ name: 'worker', profile: 'coder' });
    const meta: AgentMeta = {
      ...base,
      labels: { ...base.labels, collaborationLatestTaskId: 'stale-task' },
    };
    const tool = makeTool({
      agents: { worker: meta },
      tasks: [
        { agentId: 'worker', status: 'completed', startedAt: 1 },
        { agentId: 'worker', status: 'running', startedAt: 2 },
      ],
    });

    expect(await listAgents(tool)).toEqual({
      agents: [
        {
          agent_id: 'worker',
          name: 'worker',
          profile: 'coder',
          status: 'running',
          elapsed_ms: expect.any(Number),
        },
      ],
    });
  });

  it('returns running children before idle ones', async () => {
    const tool = makeTool({
      agents: {
        aaa: childMeta({ profile: 'coder' }),
        zzz: childMeta({ profile: 'coder' }),
      },
      tasks: [{ agentId: 'zzz', status: 'running' }],
    });

    expect(await listAgents(tool)).toEqual({
      agents: [
        {
          agent_id: 'zzz',
          profile: 'coder',
          status: 'running',
          elapsed_ms: expect.any(Number),
        },
        {
          agent_id: 'aaa',
          profile: 'coder',
          status: 'untracked',
        },
      ],
    });
  });

  it('projects default 4 telemetry fields on compact calls and all 6 available fields on raw=true', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const tool = makeTool({
      agents: {
        worker: childMeta({ name: 'worker', profile: 'implementer' }),
      },
      tasks: [
        {
          agentId: 'worker',
          status: 'running',
          startedAt: 4_000,
        },
      ],
      liveChildren: {
        worker: {
          execution: { state: 'running', startedAt: 4_000 },
          profile: {
            modelAlias: 'kimi-for-coding',
            modelCapabilities: {
              image_in: false,
              video_in: false,
              audio_in: false,
              thinking: true,
              tool_use: true,
              max_context_tokens: 128_000,
            } satisfies ModelCapability,
            thinkingLevel: 'high',
            effectiveThinkingLevel: 'high',
            thinkingEffortExplicit: true,
          },
          activity: {
            telemetry: {
              lastActivityAt: 8_500,
              activeTurnStartedAt: 4_100,
              toolCallCount: 7,
            },
          },
          statusTokens: 42_000,
        },
      },
    });

    expect(await listAgents(tool)).toEqual({
      agents: [
        {
          agent_id: 'worker',
          name: 'worker',
          profile: 'implementer',
          status: 'running',
          model: 'kimi-for-coding',
          elapsed_ms: 6_000,
          idle_ms: 1_500,
          tool_call_count: 7,
        },
      ],
    });

    expect(await listAgents(tool, { raw: true })).toEqual({
      agents: [
        {
          agent_id: 'worker',
          name: 'worker',
          profile: 'implementer',
          status: 'running',
          model: 'kimi-for-coding',
          thinking_effort: 'high',
          elapsed_ms: 6_000,
          idle_ms: 1_500,
          tool_call_count: 7,
          context_tokens: 42_000,
        },
      ],
    });
  });

  it('respects custom [subagent].agent_list_fields including [] while keeping raw=true unfiltered', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const baseOptions = {
      agents: {
        cold: {
          ...childMeta({ name: 'cold', profile: 'researcher' }),
          status: 'completed' as const,
          taskId: 'task-1',
          createdAt: 5_000,
          completedAt: 12_000,
          model: 'gpt-test',
          thinkingEffort: 'medium',
          thinkingEffortExplicit: true,
          contextTokens: 18_500,
          toolCallCount: 4,
        },
      },
      tasks: [
        {
          taskId: 'task-1',
          agentId: 'cold',
          status: 'completed' as const,
          startedAt: 5_000,
          endedAt: 12_000,
        },
      ],
    };

    const customTool = makeTool({
      ...baseOptions,
      subagentConfig: { agentListFields: ['thinking_effort', 'context_tokens'] },
    });
    expect(await listAgents(customTool, { include_finished: true })).toEqual({
      agents: [
        {
          agent_id: 'cold',
          name: 'cold',
          profile: 'researcher',
          status: 'completed',
          thinking_effort: 'medium',
          context_tokens: 18_500,
        },
      ],
    });

    const emptyTool = makeTool({
      ...baseOptions,
      subagentConfig: { agentListFields: [] },
    });
    expect(await listAgents(emptyTool, { include_finished: true })).toEqual({
      agents: [
        {
          agent_id: 'cold',
          name: 'cold',
          profile: 'researcher',
          status: 'completed',
        },
      ],
    });
    expect(await listAgents(emptyTool, { include_finished: true, raw: true })).toEqual({
      agents: [
        {
          agent_id: 'cold',
          name: 'cold',
          profile: 'researcher',
          status: 'completed',
          model: 'gpt-test',
          thinking_effort: 'medium',
          elapsed_ms: 7_000,
          tool_call_count: 4,
          context_tokens: 18_500,
        },
      ],
    });
  });

  it('uses current run start on resumed turns instead of historical createdAt and omits non-applicable thinking_effort', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const tool = makeTool({
      agents: {
        resumed: {
          ...childMeta({ name: 'resumed', profile: 'worker' }),
          createdAt: 1_000,
          completedAt: 10_000,
          status: 'completed',
          taskId: 'old-task',
          model: 'fast-non-thinking',
          thinkingEffort: 'off',
          thinkingEffortExplicit: false,
        },
      },
      liveChildren: {
        resumed: {
          execution: { state: 'running', startedAt: 47_000 },
          profile: {
            modelAlias: 'fast-non-thinking',
            modelCapabilities: {
              image_in: false,
              video_in: false,
              audio_in: false,
              thinking: false,
              tool_use: true,
              max_context_tokens: 128_000,
            } satisfies ModelCapability,
            thinkingLevel: 'off',
            effectiveThinkingLevel: 'off',
            thinkingEffortExplicit: false,
          },
          activity: {
            telemetry: {
              lastActivityAt: 49_200,
              activeTurnStartedAt: 47_000,
              toolCallCount: 2,
            },
          },
          statusTokens: 0,
        },
      },
    });

    const raw = await listAgents(tool, { raw: true });
    expect(raw.agents).toEqual([
      {
        agent_id: 'resumed',
        name: 'resumed',
        profile: 'worker',
        status: 'running',
        model: 'fast-non-thinking',
        elapsed_ms: 3_000,
        idle_ms: 800,
        tool_call_count: 2,
      },
    ]);
    expect(raw.agents[0]).not.toHaveProperty('thinking_effort');
    expect(raw.agents[0]).not.toHaveProperty('context_tokens');
  });
});

describe('AgentListTool view=dispatch', () => {
  let ctx: TestAgentContext | undefined;

  afterEach(async () => {
    await ctx?.dispose();
    ctx = undefined;
  });

  function dispatchText(output: unknown): string {
    if (typeof output !== 'string') throw new TypeError('Expected a JSON dispatch receipt');
    return output;
  }

  async function executeDispatch(
    tool: IAgentListTool,
    input: Partial<AgentListInput> = {},
  ) {
    return executeTool(tool, {
      turnId: 1,
      toolCallId: 'call_dispatch',
      args: { include_finished: false, ...input, view: 'dispatch' },
      signal,
    });
  }

  it('fails closed when AgentRun is inactive or unavailable without scanning session metadata or tasks', async () => {
    const metadataRead = vi.fn(async () => {
      throw new Error('metadata.read must not be called in dispatch view');
    });
    const tasksList = vi.fn(() => {
      throw new Error('tasks.list must not be called in dispatch view');
    });

    for (const active of [false, true]) {
      const services = disposables.add(new TestInstantiationService());
      services.stub(IAgentScopeContext, { agentId: 'main' });
      services.stub(ISessionMetadata, { read: metadataRead });
      services.stub(IAgentTaskService, { list: tasksList });
      services.stub(IAgentLifecycleService, { get: () => undefined });
      services.stub(IAgentToolPolicyService, { isToolActive: () => active });
      services.set(IAgentListTool, new SyncDescriptor(AgentListTool));
      const result = await executeDispatch(services.get(IAgentListTool));
      expect(result.isError).toBe(true);
      expect(result.output).toContain(active ? 'AgentRun is not available' : 'AgentRun is not active');
      expect(metadataRead).not.toHaveBeenCalled();
      expect(tasksList).not.toHaveBeenCalled();
    }
  });

  it('enforces caller isolation, hard menu constraints, pagination, exact filters, and strict allowlist projection without leaking secrets', async () => {
    const parent = normalizeAgentProfile({
      name: 'agent',
      description: 'Main orchestrator',
      main: true,
      allowedSubagents: ['explore', 'coder', 'locked'],
      denySubagents: ['coder'],
      preferredSubagents: ['explore'],
      systemPrompt: () => 'TOP_SECRET_MAIN_PROMPT',
    });
    const explore = normalizeAgentProfile({
      name: 'explore',
      description: 'Fast codebase explorer',
      whenToUse: 'Use for read-only lookups',
      modelAlias: 'model/fast',
      thinkingEffort: 'low',
      sourcePath: '/internal/secret/explore.md',
      endpoint: {
        base_url: 'https://secret-internal.example.test/v1',
        model: 'upstream-secret-model',
        api_key: 'sk-super-secret-token',
        api_key_env: 'SECRET_API_KEY_ENV',
      },
      systemPrompt: () => 'TOP_SECRET_EXPLORE_PROMPT',
    });
    const locked = normalizeAgentProfile({
      name: 'locked',
      description: 'Strict menu worker',
      modelAlias: 'model/fast',
      restrictModelsToMenu: true,
      modelProfiles: [{ alias: 'model/fast', when: 'default' }],
      systemPrompt: () => 'TOP_SECRET_LOCKED_PROMPT',
    });
    const coder = normalizeAgentProfile({
      name: 'coder',
      description: 'Denied coder profile',
      modelAlias: 'model/smart',
      systemPrompt: () => 'TOP_SECRET_CODER_PROMPT',
    });
    const forbidden = normalizeAgentProfile({
      name: 'forbidden',
      description: 'Outside allowed_subagents',
      modelAlias: 'model/smart',
      systemPrompt: () => 'TOP_SECRET_FORBIDDEN_PROMPT',
    });
    const privateOther = normalizeAgentProfile({
      name: 'private-other',
      description: 'Private profile belonging to another caller',
      private: true,
      modelAlias: 'model/smart',
      systemPrompt: () => 'TOP_SECRET_PRIVATE_PROMPT',
    });
    const allProfiles = [parent, explore, locked, coder, forbidden, privateOther];
    const routes: readonly AgentProfileRouteCatalogEntry[] = [
      {
        id: 'explore-fast', overriddenFields: [],
        profile: 'explore',
        description: 'Fast explore route',
        whenToUse: 'Quick read-only scan',
        modelAlias: 'model/fast',
        thinkingEffort: 'low',
      },
      {
        id: 'coder-route', overriddenFields: [],
        profile: 'coder',
        description: 'Route for denied coder',
        modelAlias: 'model/smart',
      },
    ];
    const catalog = {
      _serviceBrand: undefined,
      ready: Promise.resolve(),
      onDidChange: Event.None as ISessionAgentProfileCatalog['onDidChange'],
      get: (name: string) => allProfiles.find((profile) => profile.name === name),
      getDefault: () => parent,
      list: () => allProfiles.filter((profile) => profile.private !== true),
      listRoutes: () => routes,
      resolveSelection: (input: { readonly profile?: string; readonly route?: string }) => {
        if (input.route !== undefined) {
          const route = routes.find((entry) => entry.id === input.route);
          if (route === undefined) throw new Error(`Unknown route ${input.route}`);
          const base = allProfiles.find((profile) => profile.name === route.profile)!;
          return {
            profile: { ...base, modelAlias: route.modelAlias ?? base.modelAlias, thinkingEffort: route.thinkingEffort ?? base.thinkingEffort },
            baseProfile: base,
            route: { ...route, effectiveProfile: base },
          };
        }
        const base = allProfiles.find((profile) => profile.name === input.profile)!;
        return { profile: base, baseProfile: base };
      },
      inspect: () => undefined,
      load: async () => {},
      reload: async () => {},
    };

    ctx = createTestAgent(
      {
        initialConfig: {
          models: {
            'model/fast': { provider: 'test-provider', model: 'fast', maxContextSize: 128_000 },
            'model/smart': { provider: 'test-provider', model: 'smart', maxContextSize: 128_000 },
          },
        },
      },
      sessionServices(reg => reg.definePartialInstance(ISessionAgentProfileCatalog, catalog)),
    );
    const metadataReadSpy = vi.spyOn(ctx.get(ISessionMetadata), 'read');
    const tasksListSpy = vi.spyOn(ctx.get(IAgentTaskService), 'list');
    ctx.get(IAgentProfileService).applyBindingSnapshot({
      profileName: 'agent',
      thinkingLevel: 'off',
      systemPrompt: 'parent',
      allowedSubagents: ['explore', 'coder', 'locked'],
      denySubagents: ['coder'],
      preferredSubagents: ['explore'],
    });
    expect(ctx.get(ISubagentTool)).toBeDefined();
    const listTool = ctx.get(IAgentListTool);

    const fullResult = await executeDispatch(listTool);
    expect(fullResult).toMatchObject({ isError: false });
    expect(metadataReadSpy).not.toHaveBeenCalled();
    expect(tasksListSpy).not.toHaveBeenCalled();

    const rawText = dispatchText(fullResult.output);
    const snapshot = ctx.get(ISubagentTool).dispatchDirectorySnapshot();
    expect(JSON.stringify([...snapshot.profiles, ...snapshot.routes])).not.toContain('secret-internal.example.test');
    expect(rawText).not.toContain('upstream-secret-model');
    expect(rawText).not.toContain('TOP_SECRET_');
    expect(rawText).not.toContain('sk-super-secret-token');
    expect(rawText).not.toContain('SECRET_API_KEY_ENV');
    expect(rawText).not.toContain('secret-internal.example.test');
    expect(rawText).not.toContain('/internal/secret/explore.md');

    const full = JSON.parse(rawText) as DispatchCatalogQueryOutput;
    expect(full.view).toBe('dispatch');
    expect(full.caller.can_spawn_subagents).toBe(true);
    expect(full.profiles.map((entry) => entry.profile)).toEqual(['explore', 'locked']);
    expect(full.routes.map((entry) => entry.route)).toEqual(['explore-fast']);
    const lockedItem = full.profiles.find((entry) => entry.profile === 'locked')!;
    expect(lockedItem.restrict_models_to_menu).toBe(true);
    expect(lockedItem.effective_model_aliases).toEqual(['model/fast']);

    const paged = JSON.parse(dispatchText((await executeDispatch(listTool, { limit: 1, offset: 1 })).output)) as DispatchCatalogQueryOutput;
    expect(paged.profiles.map((entry) => entry.profile)).toEqual(['locked']);
    expect(paged.total_profiles).toBe(2);
    expect(paged.offset).toBe(1);
    expect(paged.limit).toBe(1);

    const queried = JSON.parse(dispatchText((await executeDispatch(listTool, { query: 'strict menu' })).output)) as DispatchCatalogQueryOutput;
    expect(queried.profiles.map((entry) => entry.profile)).toEqual(['locked']);
    expect(queried.routes).toEqual([]);

    const exactProfile = JSON.parse(dispatchText((await executeDispatch(listTool, { profile: 'explore' })).output)) as DispatchCatalogQueryOutput;
    expect(exactProfile.profiles.map((entry) => entry.profile)).toEqual(['explore']);
    expect(exactProfile.routes.map((entry) => entry.route)).toEqual(['explore-fast']);

    const exactRoute = JSON.parse(dispatchText((await executeDispatch(listTool, { route: 'explore-fast' })).output)) as DispatchCatalogQueryOutput;
    expect(exactRoute.routes.map((entry) => entry.route)).toEqual(['explore-fast']);
    expect(exactRoute.profiles).toEqual([]);
  });

  it('returns empty dispatch targets with explicit note when can_spawn_subagents is false', async () => {
    const parent = normalizeAgentProfile({ name: 'agent', main: true, canSpawnSubagents: false, systemPrompt: () => 'parent' });
    ctx = createTestAgent(sessionServices(reg => reg.definePartialInstance(ISessionAgentProfileCatalog, {
      ready: Promise.resolve(), onDidChange: Event.None as Event<string>, get: () => parent, getDefault: () => parent,
      list: () => [parent], listRoutes: () => [],
    })));
    ctx.get(IAgentProfileService).applyBindingSnapshot({
      profileName: 'agent',
      thinkingLevel: 'off',
      systemPrompt: 'parent',
      canSpawnSubagents: false,
    });
    expect(ctx.get(ISubagentTool)).toBeDefined();

    const result = await executeDispatch(ctx.get(IAgentListTool));
    expect(result.isError).not.toBe(true);
    const parsed = JSON.parse(dispatchText(result.output)) as DispatchCatalogQueryOutput;
    expect(parsed.caller.can_spawn_subagents).toBe(false);
    expect(parsed.profiles).toEqual([]);
    expect(parsed.routes).toEqual([]);
    expect(parsed.models).toEqual([]);
    expect(parsed.note).toContain('can_spawn_subagents: false');
  });
});
