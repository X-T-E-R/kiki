import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../deferred';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore } from '#/_base/di/lifecycle';
import { Emitter, Event } from '#/_base/event';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentStateService } from '#/agent/state/agentState';
import { autonomousReceiptsKey } from '#/session/subagent/autonomousReceiptOps';
import { IAgentTaskService } from '#/agent/task/task';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IFlagService } from '#/app/flag/flag';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { ISessionStateService } from '#/session/state/sessionState';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { SessionStateService } from '#/session/state/sessionStateService';
import type { AgentRunHandle } from '#/session/subagent/subagent';
import { ISessionSubagentService } from '#/session/subagent/subagent';
import {
  SUBAGENT_RELEASE_GRACE_ENV,
  SUBAGENT_RELEASE_GRACE_MS,
  SessionSubagentService,
  isReleasable,
  resolveReleaseGraceMs,
} from '#/session/subagent/subagentService';

import { stubFlag } from '../../app/flag/stubs';

interface FakeAgent {
  readonly handle: IAgentScopeHandle;
  readonly run: ReturnType<typeof vi.fn>;
  readonly runs: Array<{ resolve: (summary: string) => void; reject: (error: unknown) => void }>;
  executionState: 'idle' | 'running' | 'closed';
  loopState: 'idle' | 'running';
  pendingTurnIds: number[];
  hasPendingRequests: boolean;
  activePrompt: unknown;
  pendingPrompts: unknown[];
  activeTasks: unknown[];
}

function fakeAgent(id: string): FakeAgent {
  const runs: FakeAgent['runs'] = [];
  const agent: { -readonly [K in keyof FakeAgent]?: FakeAgent[K] } = {
    runs,
    executionState: 'idle',
    loopState: 'idle',
    pendingTurnIds: [],
    hasPendingRequests: false,
    activePrompt: undefined,
    pendingPrompts: [],
    activeTasks: [],
  };
  const run = vi.fn(async (): Promise<AgentRunHandle> => {
    const completion = new Promise<{ summary: string }>((resolve, reject) => {
      runs.push({ resolve: (summary) => resolve({ summary }), reject });
    });
    return { agentId: id, turn: {} as AgentRunHandle['turn'], completion };
  });
  let promptRuns = 0;
  const services = new Map<unknown, unknown>([
    [IAgentStateService, { get: (key: typeof autonomousReceiptsKey) => key.initial() }],
    [IAgentScopeContext, makeAgentScopeContext({ agentId: id, agentScope: `agents/${id}` })],
    [IAgentExecutionService, {
      run,
      status: () => ({ state: promptRuns > 0 ? 'running' : agent.executionState }),
      trackPromptRun: (completion: Promise<unknown>, signal: AbortSignal) => {
        promptRuns++;
        void completion.then(() => { promptRuns--; }, () => { promptRuns--; });
        return signal;
      },
    }],
    [
      IAgentLoopService,
      {
        status: () => ({
          state: agent.loopState,
          pendingTurnIds: agent.pendingTurnIds,
          hasPendingRequests: agent.hasPendingRequests,
        }),
      },
    ],
    [IAgentPromptService, {
      list: () => ({ active: agent.activePrompt, pending: agent.pendingPrompts }),
      hasQueuedWork: () => false,
      hasActivePendingWork: () => false,
    }],
    [IAgentTaskService, { list: () => agent.activeTasks }],
    [IAgentProfileService, { data: () => ({ profileName: undefined }) }],
  ]);
  const handle = {
    id,
    accessor: {
      get: (token: unknown) => {
        const service = services.get(token);
        if (service === undefined) throw new Error(`unstubbed service for ${String(token)}`);
        return service;
      },
    },
  } as unknown as IAgentScopeHandle;
  agent.handle = handle;
  agent.run = run;
  return agent as FakeAgent;
}

describe('SessionSubagentService idle release', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let agents: Map<string, FakeAgent>;
  let remove: ReturnType<typeof vi.fn>;
  let flagEnabled: boolean;
  let created: Emitter<IAgentScopeHandle>;

  beforeEach(() => {
    vi.useFakeTimers();
    flagEnabled = true;
    disposables = new DisposableStore();
    ix = disposables.add(new TestInstantiationService());
    agents = new Map();
    remove = vi.fn(async (agentId: string) => {
      agents.delete(agentId);
    });
    created = disposables.add(new Emitter<IAgentScopeHandle>());
    ix.stub(IAgentLifecycleService, {
      _serviceBrand: undefined,
      get: (agentId: string) => agents.get(agentId)?.handle,
      onWillCreate: Event.None,
      onDidCreate: created.event,
      remove,
    } as unknown as IAgentLifecycleService);
    ix.stub(ISessionAgentProfileCatalog, {
      _serviceBrand: undefined,
      get: () => undefined,
    } as unknown as ISessionAgentProfileCatalog);
    ix.stub(IFlagService, stubFlag(() => flagEnabled));
    ix.stub(IBootstrapService, { _serviceBrand: undefined, getEnv: () => undefined } as unknown as IBootstrapService);
    ix.stub(ILogService, { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } as unknown as ILogService);
    ix.set(ISessionStateService, new SyncDescriptor(SessionStateService));
    ix.stub(ISessionMetadata, {});
    ix.stub(ISessionContext, {});
    ix.stub(IAppendLogStore, {});
    ix.stub(IAtomicDocumentStore, {});
    ix.set(ISessionSubagentService, new SyncDescriptor(SessionSubagentService));
  });

  afterEach(async () => {
    await disposables.dispose();
    vi.useRealTimers();
  });

  async function startRun(agentId: string): Promise<AgentRunHandle> {
    const svc = ix.get(ISessionSubagentService);
    return svc.run(agentId, { kind: 'prompt', prompt: 'go' }, { signal: new AbortController().signal });
  }

  it('retains an idle generation until its last preparation lease is disposed', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const service = ix.get(ISessionSubagentService);
    created.fire(child.handle);
    const first = service.retain('agent-1');
    const last = service.retain('agent-1');
    expect(isReleasable(child.handle)).toBe(true);
    first.dispose();
    first.dispose();
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS * 3);
    expect(remove).not.toHaveBeenCalled();
    last.dispose();
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS - 1);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(remove).toHaveBeenCalledExactlyOnceWith('agent-1');
  });

  it('does not retain or schedule a replacement generation from an old preparation lease', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const service = ix.get(ISessionSubagentService);
    const old = service.retain('agent-1');
    agents.set('agent-1', fakeAgent('agent-1'));
    old.dispose();
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS * 2);
    expect(remove).not.toHaveBeenCalled();
    created.fire(agents.get('agent-1')!.handle);
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS * 2);
    expect(remove).toHaveBeenCalledExactlyOnceWith('agent-1');
  });

  it('tracks repeated direct prompt runs and releases only after the last queued run settles', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const service = ix.get(ISessionSubagentService);
    const first = deferred<void>();
    const queued = deferred<void>();
    service.trackPromptRun('agent-1', first.promise, new AbortController().signal);
    service.trackPromptRun('agent-1', queued.promise, new AbortController().signal);
    first.resolve();
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS * 2);
    expect(remove).not.toHaveBeenCalled();
    queued.resolve();
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS - 1);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(remove).toHaveBeenCalledOnce();

    const restored = fakeAgent('agent-1');
    agents.set('agent-1', restored);
    const next = deferred<void>();
    service.trackPromptRun('agent-1', next.promise, new AbortController().signal);
    next.resolve();
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it('does not schedule release for a replacement scope from an old prompt completion', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const completion = deferred<void>();
    ix.get(ISessionSubagentService).trackPromptRun('agent-1', completion.promise, new AbortController().signal);
    agents.set('agent-1', fakeAgent('agent-1'));
    completion.resolve();
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS * 2);
    expect(remove).not.toHaveBeenCalled();
  });

  it('releases a completed subagent once it has stayed idle through the grace period', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const run = await startRun('agent-1');
    child.runs[0]!.resolve('done');
    await run.completion;
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS - 1);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(remove).toHaveBeenCalledWith('agent-1');
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('handles cancellation before a run launches without releasing a replacement scope (%s)', async (replaced) => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const admission = deferred<AgentRunHandle>();
    child.run.mockReturnValueOnce(admission.promise);
    const started = startRun('agent-1');
    const reason = new Error('cancel before launch');
    const rejected = expect(started).rejects.toBe(reason);
    if (replaced) agents.set('agent-1', fakeAgent('agent-1'));
    admission.reject(reason);
    await rejected;
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS - 1);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    if (replaced) expect(remove).not.toHaveBeenCalled();
    else expect(remove).toHaveBeenCalledExactlyOnceWith('agent-1');
  });

  it('releases after a failed run as well', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const run = await startRun('agent-1');
    child.runs[0]!.reject(new Error('boom'));
    await run.completion.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).toHaveBeenCalledWith('agent-1');
  });

  it('keeps the scope when a new run starts inside the grace period', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const first = await startRun('agent-1');
    child.runs[0]!.resolve('done');
    await first.completion;
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS / 2);
    const second = await startRun('agent-1');
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).not.toHaveBeenCalled();
    child.runs[1]!.resolve('done again');
    await second.completion;
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh grace period after a previously non-releasable agent becomes idle', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const run = await startRun('agent-1');
    child.runs[0]!.resolve('done');
    await run.completion;
    child.activeTasks = [{ taskId: 'bg' }];
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).not.toHaveBeenCalled();

    child.activeTasks = [];
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS - 1);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(remove).toHaveBeenCalledWith('agent-1');
  });

  it('skips release while the agent is busy, queued, or has live tasks', async () => {
    const child = fakeAgent('agent-1');
    agents.set('agent-1', child);
    const run = await startRun('agent-1');
    child.runs[0]!.resolve('done');
    await run.completion;
    child.activeTasks = [{ taskId: 'bg' }];
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).not.toHaveBeenCalled();

    child.activeTasks = [];
    expect(isReleasable(child.handle)).toBe(true);
    child.executionState = 'running';
    expect(isReleasable(child.handle)).toBe(false);
    child.executionState = 'closed';
    expect(isReleasable(child.handle)).toBe(true);
    child.executionState = 'idle';
    child.pendingPrompts = [{}];
    expect(isReleasable(child.handle)).toBe(false);
    child.pendingPrompts = [];
    child.hasPendingRequests = true;
    expect(isReleasable(child.handle)).toBe(false);
    child.hasPendingRequests = false;
    expect(isReleasable(child.handle)).toBe(true);
  });

  it('reads the grace period from the environment and falls back on invalid values', () => {
    expect(resolveReleaseGraceMs(() => undefined)).toBe(SUBAGENT_RELEASE_GRACE_MS);
    expect(resolveReleaseGraceMs((name) => (name === SUBAGENT_RELEASE_GRACE_ENV ? '250' : undefined))).toBe(250);
    expect(resolveReleaseGraceMs(() => '0')).toBe(0);
    expect(resolveReleaseGraceMs(() => '-5')).toBe(SUBAGENT_RELEASE_GRACE_MS);
    expect(resolveReleaseGraceMs(() => 'soon')).toBe(SUBAGENT_RELEASE_GRACE_MS);
  });

  it('never releases the main agent and honours the flag', async () => {
    const main = fakeAgent('main');
    agents.set('main', main);
    const run = await startRun('main');
    main.runs[0]!.resolve('done');
    await run.completion;
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).not.toHaveBeenCalled();

    flagEnabled = false;
    const child = fakeAgent('agent-2');
    agents.set('agent-2', child);
    const childRun = await startRun('agent-2');
    child.runs[0]!.resolve('done');
    await childRun.completion;
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS);
    expect(remove).not.toHaveBeenCalled();
  });

  it('releases a scope materialized without a run after it stays idle for two grace periods', async () => {
    ix.get(ISessionSubagentService);
    const child = fakeAgent('agent-3');
    agents.set('agent-3', child);
    created.fire(child.handle);
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS * 2 - 1);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(remove).toHaveBeenCalledExactlyOnceWith('agent-3');
  });

  it('never releases a materialized scope while it is running or for the main agent', async () => {
    ix.get(ISessionSubagentService);
    const child = fakeAgent('agent-4');
    child.executionState = 'running';
    agents.set('agent-4', child);
    const main = fakeAgent('main');
    agents.set('main', main);
    created.fire(child.handle);
    created.fire(main.handle);
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS * 10);
    expect(remove).not.toHaveBeenCalled();
    child.executionState = 'idle';
    await vi.advanceTimersByTimeAsync(SUBAGENT_RELEASE_GRACE_MS * 2);
    expect(remove).toHaveBeenCalledExactlyOnceWith('agent-4');
  });
});
