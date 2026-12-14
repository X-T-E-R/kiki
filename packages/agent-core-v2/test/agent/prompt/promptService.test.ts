import { Jimp } from 'jimp';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { deferred } from '../../deferred';
import { runAgentTurn } from '#/session/subagent/runAgentTurn';
import { abortable, userCancellationReason } from '#/_base/utils/abort';
import { resetUnexpectedErrorHandler, setUnexpectedErrorHandler } from '#/_base/errors/unexpectedError';

import { Readable } from 'node:stream';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { Emitter, Event } from '#/_base/event';
import { IAgentBlobService } from '#/agent/blob/agentBlobService';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage } from '#/agent/contextMemory/types';
import type { ContentPart } from '#/kosong/contract/message';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';
import { turnPromptText } from '#/agent/loop/turnEvents';
import { TurnEnded, TurnPrompt, TurnSteer, hasUnfinishedTurn, turnKey } from '#/agent/loop/turnOps';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { stubExecutionControl } from '../../session/executionControl/stubs';
import { ExecutorHintDelivery } from '#/agent/execution/externalExecutorOps';
import { IAgentPromptService, PROMPT_EDIT_HOLD_TTL_MS, promptRetryFor, reservePrompt } from '#/agent/prompt/prompt';
import { resolveAgentRunSource } from '#/agent/prompt/agentReferences';
import { IAgentGoalService } from '#/agent/goal/goal';
import { IAgentPlanService } from '#/features/plan/plan';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import {
  AgentPromptService,
  PromptAborted,
  PromptCompleted,
  PromptDeliveryReasonChanged,
  PromptEnqueued,
  PromptExternalSteerStarted,
  PromptLaunchCommitted,
  PromptMoved,
  PromptQueued,
  PromptQueueHoldChanged,
  PromptReplaced,
  PromptStarted,
  PromptSteered,
  PromptSteerAccepted,
  PromptSubmitted,
  promptQueueKey,
  promptIdentityKey,
  promptResolutionKey,
  type PromptEnqueuedPayload,
} from '#/agent/prompt/promptService';
import { PromptOutcomeCommitted } from '#/agent/prompt/promptReplay';
import { PROMPT_RETRY_TERMINAL_RETENTION, PromptRetryCommitted, promptRetryReceiptKey } from '#/agent/prompt/promptOps';
import {
  IAgentProfileService,
  type BindAgentInput,
  type ProfileData,
} from '#/agent/profile/profile';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { IAgentTaskService, type AgentTaskInfo } from '#/agent/task/task';
import { TaskRestorationSettled } from '#/agent/task/taskOps';
import { AgentSystemReminderService } from '#/agent/systemReminder/systemReminderService';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { normalizeAgentProfile } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { IModelService } from '#/kosong/model/model';
import { IEventBus } from '#/app/event/eventBus';
import { IEventService } from '#/app/event/event';
import { EventBusService } from '#/app/event/eventBusService';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { ErrorCodes, Error2 } from '#/errors';
import { createHooks } from '#/hooks';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionHistoryMutationService } from '#/session/historyMutation/historyMutation';
import { SessionHistoryMutationService } from '#/session/historyMutation/historyMutationService';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentStateService } from '#/agent/state/agentState';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { EventDispatcherService } from '#/state/eventDispatcherService';
import { IWireService } from '#/wire/wire';
import { IFileService } from '#/app/file/fileService';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { IBlobStore } from '#/persistence/interface/blobStore';
import { IWorkAdmissionService } from '#/app/workAdmission/workAdmission';
import { WorkAdmissionService } from '#/app/workAdmission/workAdmissionService';

import { stubContextMemory } from '../contextMemory/stubs';
import { stubLoopWithHooks, stubToolExecutor, stubWire, type StubLoopOptions } from '../loop/stubs';
import { registerStateServices } from '../../state/stubs';
import { registerLogServices } from '../../_base/log/stubs';
import { createTestAgent, permissionModeServices } from '../../harness';
import { ContinuationStepRequest } from '#/agent/loop/stepRequest';
import { PromptStepRequest, SteerStepRequest } from '#/agent/prompt/promptStepRequests';

function message(text: string): ContextMessage {
  return { role: 'user', content: [{ type: 'text', text }], toolCalls: [], origin: { kind: 'user' } };
}

function peerMessage(messageId: string, text: string): ContextMessage {
  return {
    id: messageId,
    role: 'user',
    content: [{ type: 'text', text }],
    toolCalls: [],
    origin: {
      kind: 'peer_thread',
      source: { hostId: 'host', workspaceId: 'source-workspace', sessionId: 'source-session' },
      messageId,
      acceptedAt: 1,
    },
  };
}

function bundledMessage(
  skillName: string,
  user: string,
  extra: readonly ContentPart[] = [],
): ContextMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text: `<skill>${skillName}</skill>` }, { type: 'text', text: user }, ...extra],
    toolCalls: [],
    origin: { kind: 'user', skillActivations: [{ activationId: `act-${skillName}`, skillName }] },
  };
}

function goalSnapshot(objective: string) {
  return {
    goalId: 'created-goal',
    objective,
    status: 'active' as const,
    turnsUsed: 0,
    tokensUsed: 0,
    wallClockMs: 0,
    budget: {
      tokenBudget: null,
      turnBudget: null,
      wallClockBudgetMs: null,
      remainingTokens: null,
      remainingTurns: null,
      remainingWallClockMs: null,
      tokenBudgetReached: false,
      turnBudgetReached: false,
      wallClockBudgetReached: false,
      overBudget: false,
    },
  };
}

const noopBlob: IAgentBlobService = {
  _serviceBrand: undefined,
  offloadParts: async (parts) => parts,
  loadParts: async (parts) => parts,
  isBlobRef: () => false,
};

function boundProfileData(profileName: string): ProfileData {
  return {
    profileName,
    modelAlias: `${profileName}-model`,
    modelCapabilities: {
      image_in: false,
      video_in: false,
      audio_in: false,
      thinking: true,
      tool_use: true,
      max_context_tokens: 1_000_000,
    },
    thinkingLevel: `${profileName}-thinking`,
    systemPrompt: `${profileName} system prompt`,
    activeToolNames: [`${profileName}-tool`],
    subagents: [`${profileName}-subagent`],
    spawnPolicy: { allowedModels: [`${profileName}-spawn-model`] },
  };
}

function harness(loopOptions: StubLoopOptions = { pendingTurnResult: true }) {
  const disposables = new DisposableStore();
  onTestFinished(() => disposables.dispose());
  const context = stubContextMemory();
  const loop = stubLoopWithHooks(loopOptions);
  const fullCompaction = {
    _serviceBrand: undefined,
    compacting: null,
    begin: () => false,
    hooks: createHooks(['onWillCompact']),
    onDidFinishCompaction: Event.None,
  } as unknown as IAgentFullCompactionService;
  const intake = {
    get: vi.fn(async () => ({
      meta: {
        id: 'file_1',
        size: 3,
        name: 'pic.png',
        media_type: 'image/png',
        created_at: '2026-01-01T00:00:00.000Z',
      },
      stream: () => Readable.from([new Uint8Array([1, 2, 3])]),
    })),
    materialize: vi.fn(async (): Promise<string | undefined> => undefined),
  };
  let profileState = boundProfileData('initial');
  let providerTypeOverride: string | undefined;
  let blobBytes: Uint8Array | undefined;
  const profile = {
    data: vi.fn(() => profileState),
    bind: vi.fn(async (input: BindAgentInput) => {
      profileState = boundProfileData(input.profile ?? profileState.profileName ?? 'initial');
      if (input.profile === 'external-profile') profileState = { ...profileState, executorId: 'grok-acp' };
      if (input.model !== undefined) profileState = { ...profileState, modelAlias: input.model };
      if (typeof input.thinking === 'string') {
        profileState = { ...profileState, thinkingLevel: input.thinking };
      }
    }),
    setModel: vi.fn(async (model: string) => {
      profileState = { ...profileState, modelAlias: model };
      return { model };
    }),
    setThinking: vi.fn((thinking: string) => {
      profileState = { ...profileState, thinkingLevel: thinking };
    }),
    restoreDefaultThinking: vi.fn(() => {
      profileState = { ...profileState, thinkingLevel: 'restored-default', thinkingEffortExplicit: false };
    }),
    isRunnable: vi.fn(() =>
      profileState.profileName !== undefined && profileState.modelAlias !== undefined,
    ),
    getModelProviderType: vi.fn((): string | undefined => providerTypeOverride),
  };
  const toolPolicy = {
    setSessionDisabledTools: vi.fn(async (_disabledTools: readonly string[]) => {}),
  };
  const plan = {
    planGate: 'free' as 'free' | 'gated',
    setGate: vi.fn((gate: 'free' | 'gated') => { plan.planGate = gate; }),
    status: vi.fn<IAgentPlanService['status']>().mockResolvedValue(null),
    enter: vi.fn<IAgentPlanService['enter']>().mockResolvedValue(undefined),
    exit: vi.fn(),
  };
  const permissionMode = {
    mode: 'manual' as 'manual' | 'auto' | 'yolo',
    setMode: vi.fn((mode: 'manual' | 'auto' | 'yolo') => { permissionMode.mode = mode; }),
  };
  const goal = {
    getGoal: vi.fn<IAgentGoalService['getGoal']>().mockReturnValue({ goal: null }),
    createGoal: vi.fn<IAgentGoalService['createGoal']>(),
    pauseGoal: vi.fn<IAgentGoalService['pauseGoal']>(),
    resumeGoal: vi.fn<IAgentGoalService['resumeGoal']>(),
    cancelGoal: vi.fn<IAgentGoalService['cancelGoal']>(),
  };
  let agentMeta: Record<string, unknown> = {};
  const metadata = {
    read: async () => ({
      id: 'test-session',
      createdAt: 0,
      updatedAt: 0,
      archived: false,
      agents: { main: agentMeta },
    }),
    update: async () => {},
    registerAgent: async (_agentId: string, next: Record<string, unknown>) => {
      agentMeta = next;
    },
    updateAgent: async (_agentId: string, updater: Parameters<ISessionMetadata['updateAgent']>[1]) => {
      agentMeta = { ...updater(structuredClone(agentMeta)) };
    },
  };
  let activeTasks: readonly AgentTaskInfo[] = [];
  const taskService = { list: vi.fn(() => activeTasks) };
  const externalTurns: Array<{ finish(): void }> = [];
  const externalSteer = vi.fn(async (
    _message?: ContextMessage,
    _trailingMessages?: readonly ContextMessage[],
    _attempt?: import('#/agent/execution/execution').ExternalSteerAttempt,
  ): Promise<boolean | 'unknown'> => true);
  const waitForSteerBoundary = vi.fn(async (_turnId: number): Promise<boolean> => true);
  const externalRun = vi.fn(async () => {
    const finished = deferred<{ type: 'completed'; steps: number; truncated: boolean }>();
    const turn = { id: 200 + externalTurns.length, state: 'running' as const,
      signal: new AbortController().signal, ready: Promise.resolve(), result: finished.promise,
      cancel: () => false };
    externalTurns.push({ finish: () => finished.resolve({ type: 'completed', steps: 1, truncated: false }) });
    return { agentId: 'main', turn, completion: finished.promise.then(() => ({ summary: '' })) };
  });
  let execPhase: 'running' | 'paused' = 'running';
  let execReadyGate = deferred<void>();
  execReadyGate.resolve();
  const execChange = disposables.add(new Emitter<{ readonly phase: 'running' | 'paused'; readonly agents: readonly never[] }>());
  const baseExecControl = stubExecutionControl();
  const executionControl = {
    ...baseExecControl,
    onDidChange: execChange.event as ISessionExecutionControl['onDidChange'],
    isHeld: () => execPhase !== 'running',
    isDurablyPaused: () => execPhase === 'paused',
    ready: () => execReadyGate.promise,
    setPhase: (next: 'running' | 'paused') => {
      if (execPhase === next) return;
      execPhase = next;
      if (next === 'paused') {
        execReadyGate = deferred<void>();
      } else {
        execReadyGate.resolve();
      }
      execChange.fire({ phase: next, agents: [] });
    },
  };
  const ix = createServices(disposables, {
    strict: true, additionalServices: (reg) => {
      registerStateServices(reg);
      registerLogServices(reg);
      reg.defineInstance(IAgentContextMemoryService, context);
      reg.defineInstance(IAgentLoopService, loop);
      reg.definePartialInstance(IAgentLLMRequesterService, { invalidatePromptSnapshots: vi.fn() });
      reg.definePartialInstance(IAgentTaskService, taskService);
      reg.definePartialInstance(IAgentProfileService, profile);
      reg.definePartialInstance(IAgentPermissionModeService, permissionMode);
      reg.definePartialInstance(IAgentPlanService, plan);
      reg.definePartialInstance(IAgentGoalService, goal);
      reg.defineInstance(IWireService, stubWire());
      reg.defineInstance(IAgentBlobService, noopBlob);
      reg.define(IEventDispatcher, EventDispatcherService);
      reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
      reg.definePartialInstance(IAgentToolPolicyService, toolPolicy);
      reg.defineInstance(IAgentFullCompactionService, fullCompaction);
      reg.define(IEventBus, EventBusService);
      reg.define(IAgentSystemReminderService, AgentSystemReminderService);
      reg.define(ISessionHistoryMutationService, SessionHistoryMutationService);
      reg.defineInstance(ISessionExecutionControl, executionControl);
      reg.define(IWorkAdmissionService, WorkAdmissionService);
      reg.define(IAgentPromptService, AgentPromptService);
      reg.definePartialInstance(IAgentExecutionService, { run: externalRun, steer: externalSteer, waitForPromptRun: async () => {}, waitForSteerBoundary });
      reg.definePartialInstance(ITelemetryService, { track: () => {}, track2: () => {} });
      reg.definePartialInstance(ISessionMetadata, metadata);
      reg.definePartialInstance(IEventService, { publish: () => {} });
      reg.definePartialInstance(ISessionContext, { sessionId: 'test-session' });
      reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: '' }));
      reg.definePartialInstance(IFileService, { get: intake.get });
      reg.definePartialInstance(ISessionMediaStore, { materialize: intake.materialize });
      reg.definePartialInstance(IBlobStore, {
        get: async () => blobBytes,
        put: async () => {},
        putStream: async () => {},
        getStream: async function* () {},
        has: async () => false,
        delete: async () => {},
        list: async () => [],
      });
    }
  });
  return {
    target: { id: 'main', accessor: ix },
    prompt: ix.get(IAgentPromptService),
    plan,
    permissionMode,
    goal,
    profile,
    toolPolicy,
    loop,
    context,
    externalRun,
    externalSteer,
    waitForSteerBoundary,
    externalTurns,
    fullCompaction,
    executionControl,
    eventBus: ix.get(IEventBus),
    dispatcher: ix.get(IEventDispatcher),
    states: ix.get(IAgentStateService),
    intake,
    setActiveTasks: (value: readonly AgentTaskInfo[]) => {
      activeTasks = value;
    },
    setProviderType: (value: string | undefined) => {
      providerTypeOverride = value;
    },
    setBlob: (value: Uint8Array | undefined) => {
      blobBytes = value;
    },
    setExecutor: (executorId: string | undefined) => {
      profileState = { ...profileState, executorId };
    },
    setExecution: (execution: ProfileData['execution']) => {
      profileState = { ...profileState, execution };
    },
  };
}

function externalReferenceHarness() {
  const local = harness();
  local.setExecutor('codex-app-server');
  local.profile.data.mockReturnValue({ ...local.profile.data(), subagents: ['reviewer'], spawnPolicy: undefined });
  const reviewer = normalizeAgentProfile({ name: 'reviewer', systemPrompt: () => 'Review' });
  local.target.accessor.stub(ISessionAgentProfileCatalog, { ready: Promise.resolve(), get: () => reviewer,
    list: () => [reviewer], getDefault: () => reviewer });
  local.target.accessor.stub(IModelService, { resolveId: value => value });
  local.target.accessor.stub(IAgentToolPolicyService, { ...local.toolPolicy, isToolActive: () => true });
  return local;
}

describe('AgentPromptService', () => {
  it('passes an external prompt source with its logical message id without adding the current input to handoff history', async () => {
    const { prompt, context, externalRun, externalTurns } = externalReferenceHarness();
    const active = await prompt.enqueue({ id: 'request-prompt', userMessageId: 'logical-prompt', message: message('Review kiki://agents/reviewer') });
    await active.launched;
    expect(active.state).toBe('running');
    expect(externalRun).toHaveBeenCalledWith(expect.objectContaining({
      promptId: 'request-prompt', contextMessages: [expect.objectContaining({ id: 'logical-prompt', origin: expect.objectContaining({
        agentRefs: [expect.objectContaining({ refId: 'ar:logical-prompt:reviewer' })],
      }) })],
    }), expect.anything());
    expect(context.get()).toEqual([]);
    externalTurns[0]!.finish();
    await active.completion;
  });

  it.each([1, 2])('keeps each accepted external steer source separate in a batch of %i', async count => {
    const { prompt, context, externalSteer, externalTurns } = externalReferenceHarness();
    const active = await prompt.enqueue({ id: 'active', message: message('Work') });
    await active.launched;
    const queued = [];
    for (let index = 0; index < count; index++) queued.push(await prompt.enqueue({
      id: `request-steer-${index}`, userMessageId: `logical-steer-${index}`, message: message('Review kiki://agents/reviewer'),
    }));
    expect(context.get().filter(item => item.origin?.kind === 'user' && item.origin.agentRefs?.length)).toHaveLength(0);
    await prompt.steer(queued.map(item => item.id));
    expect(externalSteer).toHaveBeenCalledTimes(1);
    for (let index = 0; index < count; index++) {
      expect(resolveAgentRunSource(context.get(), 'reviewer', 'native', 'profile', `ar:logical-steer-${index}:reviewer`))
        .toMatchObject({ messageId: `logical-steer-${index}` });
      expect(context.get().filter(item => item.id === `logical-steer-${index}`)).toHaveLength(1);
    }
    expect(resolveAgentRunSource(context.get(), 'reviewer', 'native', 'profile')).toMatchObject({ messageId: `logical-steer-${count - 1}` });
    externalTurns[0]!.finish();
    await active.completion;
    await Promise.all(queued.map(item => item.completion));
  });

  it.each([false, 'unknown'] as const)('does not materialize an unaccepted external steer source (%s)', async outcome => {
    const { prompt, context, externalSteer, externalTurns } = externalReferenceHarness();
    externalSteer.mockResolvedValue(outcome as never);
    const active = await prompt.enqueue({ id: 'active', message: message('Work') });
    await active.launched;
    const queued = await prompt.enqueue({ id: 'request-steer', userMessageId: 'logical-steer', message: message('Review kiki://agents/reviewer') });
    await prompt.steer([queued.id]);
    expect(() => resolveAgentRunSource(context.get(), 'reviewer', 'native', 'profile', 'ar:logical-steer:reviewer')).toThrow('source_ref');
    expect(queued.state).toBe('pending');
    prompt.abort(queued.id);
    externalTurns[0]!.finish();
    await active.completion;
    await queued.completion;
  });

  it('revalidates queued agent references at launch and keeps their logical identity on edit', async () => {
    const { prompt, target, profile, toolPolicy, setExecutor, externalTurns, externalRun } = harness();
    setExecutor('codex-app-server');
    const caller = profile.data();
    profile.data.mockReturnValue({ ...caller, subagents: ['reviewer'], spawnPolicy: undefined });
    const reviewer = normalizeAgentProfile({ name: 'reviewer', systemPrompt: () => 'Review' });
    let available = true;
    target.accessor.stub(ISessionAgentProfileCatalog, { ready: Promise.resolve(), get: () => available ? reviewer : undefined,
      list: () => available ? [reviewer] : [], getDefault: () => reviewer });
    target.accessor.stub(IModelService, { resolveId: value => value });
    target.accessor.stub(IAgentToolPolicyService, { ...toolPolicy, isToolActive: () => true });
    const active = await prompt.enqueue({ id: 'active', message: message('Work') });
    await active.launched;
    const userInput: ContentPart[] = [{ type: 'text', text: 'Review kiki://agents/reviewer' }];
    const queued = await prompt.enqueue({ id: 'request-1', userMessageId: 'logical-1', message: {
      ...bundledMessage('example', 'Review kiki://agents/reviewer'),
      origin: { kind: 'user', skillActivations: [{ activationId: 'act-example', skillName: 'example' }], originalInput: userInput },
    } });
    const ref = queued.message.origin?.kind === 'user' ? queued.message.origin.agentRefs?.[0] : undefined;
    expect(ref?.refId).toBe('ar:logical-1:reviewer');
    prompt.replace(queued.id, [{ type: 'text', text: 'No target now' }]);
    expect(queued.message.origin?.kind === 'user' ? queued.message.origin.agentRefs : undefined).toBeUndefined();
    prompt.replace(queued.id, [{ type: 'text', text: 'Updated kiki://agents/reviewer' }]);
    expect(queued.message.id).toBe('logical-1');
    expect(queued.message.origin?.kind === 'user' ? queued.message.origin.agentRefs?.[0]?.refId : undefined).toBe(ref?.refId);
    expect(queued.message.content.flatMap(part => part.type === 'text' ? part.text.match(/<agent_refs>/g) ?? [] : [])).toHaveLength(1);
    available = false;
    await expect(prompt.steer([queued.id])).rejects.toThrow('Unknown agent profile');
    expect(queued.state).toBe('pending');
    externalTurns[0]!.finish();
    await active.completion;
    expect((await queued.completion).state).toBe('failed');
    expect(externalRun).toHaveBeenCalledTimes(1);
  });

  it('prepares agent references against a newly selected caller profile instead of its previous allowlist', async () => {
    const { prompt, target, toolPolicy, loop } = harness({ pendingTurnResult: false });
    const child = normalizeAgentProfile({ name: 'next-subagent', systemPrompt: () => 'Work' });
    target.accessor.stub(ISessionAgentProfileCatalog, { ready: Promise.resolve(), get: () => child,
      list: () => [child], getDefault: () => child });
    target.accessor.stub(IModelService, { resolveId: value => value });
    target.accessor.stub(IAgentToolPolicyService, { ...toolPolicy, isToolActive: () => true });
    const handle = await prompt.enqueue({ id: 'switch-with-reference', message: message('kiki://agents/next-subagent'), execution: { profile: 'next' } });
    await handle.completion;
    expect(handle.state).toBe('completed');
    expect(loop.launches).toHaveLength(1);
    expect(handle.message.origin?.kind === 'user' ? handle.message.origin.agentRefs?.[0]?.profile : undefined).toBe('next-subagent');
  });

  it('runs three queued messages in separate turns only after the preceding reply ends', async () => {
    const local = createTestAgent(permissionModeServices('manual'));
    const gates = Array.from({ length: 4 }, () => deferred<void>());
    local.get(IAgentProfileService).update({ activeToolNames: [] });
    local.get(IAgentLoopService).hooks.onWillBeginStep.register('hold-each-reply', async (ctx, next) => {
      await gates[ctx.turnId]?.promise;
      await next();
    });
    for (let index = 0; index < 4; index++) local.mockNextResponse({ type: 'text', text: `reply ${index}` });
    try {
      const prompts = local.get(IAgentPromptService);
      const admission = local.get(IWorkAdmissionService);
      const active = await prompts.enqueue({ id: 'active', message: message('active') });
      const queued = [];
      for (const id of ['first', 'second', 'third']) queued.push(await prompts.enqueue({ id, message: message(id) }));
      admission.fence('prompt-queue-switch');
      let drained = false;
      void admission.joined().then(() => {
        drained = true;
      });
      await expect(prompts.enqueue({ id: 'blocked', message: message('blocked') })).rejects.toMatchObject({
        code: ErrorCodes.WORK_ADMISSION_FENCED,
      });
      gates[0]!.resolve();
      await active.completion;
      for (let index = 0; index < queued.length; index++) {
        const current = queued[index]!;
        const turn = await current.launched;
        expect(turn?.id).toBe(index + 1);
        expect(queued.slice(index + 1).map((handle) => handle.state)).toEqual(Array(queued.length - index - 1).fill('pending'));
        expect(drained).toBe(false);
        gates[index + 1]!.resolve();
        await current.completion;
      }
      await admission.joined();
      expect(drained).toBe(true);
      const records = await local.persistedWireRecords();
      const turns = records.filter((record) => record.type === 'turn.prompt');
      expect(turns.map((record) => record['promptId'])).toEqual(['active', 'first', 'second', 'third']);
      for (let turnId = 1; turnId < 4; turnId++) {
        const previousEnd = records.findIndex((record) => record.type === 'turn.ended' && record['turnId'] === turnId - 1);
        const nextStart = records.findIndex((record) => record.type === 'turn.prompt' && record['turnId'] === turnId);
        expect(previousEnd).toBeGreaterThanOrEqual(0);
        expect(nextStart).toBeGreaterThan(previousEnd);
      }
      expect(local.llmCalls).toHaveLength(4);
    } finally {
      for (const gate of gates) gate.resolve();
      await local.dispose();
    }
  });

  it('releases workAdmission join leases when a session durably pauses and restores them if resumed locally', async () => {
    const local = createTestAgent(permissionModeServices('manual'));
    const stepEntered = deferred<void>();
    const stepHeld = deferred<void>();
    let pausedOnce = false;
    local.get(IAgentProfileService).update({ activeToolNames: [] });
    local.get(IAgentLoopService).hooks.onDidFinishStep.register('pause-join-lease-test', async (step, next) => {
      await next();
      if (step.step === 1 && !pausedOnce) {
        pausedOnce = true;
        local.get(IAgentLoopService).enqueue(new ContinuationStepRequest());
        stepEntered.resolve();
        await stepHeld.promise;
      }
    });
    local.mockNextResponse({ type: 'text', text: 'first step' });
    local.mockNextResponse({ type: 'text', text: 'resumed step' });
    local.mockNextResponse({ type: 'text', text: 'queued prompt' });
    try {
      const prompts = local.get(IAgentPromptService);
      const control = local.get(ISessionExecutionControl);
      const admission = local.get(IWorkAdmissionService);

      const active = await prompts.enqueue({ id: 'active-paused', message: message('active') });
      const pending = await prompts.enqueue({ id: 'pending-paused', message: message('pending') });
      await stepEntered.promise;

      await control.pause({ operationId: 'pause-hot-switch' });
      stepHeld.resolve();
      await vi.waitFor(async () => {
        expect(await control.read()).toMatchObject({ phase: 'paused' });
      });

      admission.fence('pause-hot-switch-fence');
      await expect(admission.joined()).resolves.toBeUndefined();
      expect(pending.state).toBe('pending');

      admission.reopen('pause-hot-switch-fence');
      await control.resume({ operationId: 'resume-hot-switch', pauseOperationId: 'pause-hot-switch' });
      admission.fence('post-resume-fence');
      let postResumeDrained = false;
      void admission.joined().then(() => { postResumeDrained = true; });
      await Promise.resolve();
      expect(postResumeDrained).toBe(false);
      const activeDone = await active.completion;
      const pendingDone = await pending.completion;
      await admission.joined();
      expect(postResumeDrained).toBe(true);
      expect(activeDone).toMatchObject({ state: 'completed' });
      expect(pendingDone).toMatchObject({ state: 'completed' });
    } finally {
      stepHeld.resolve();
      await local.dispose();
    }
  });

  it('runs an external direct prompt and steers a queued prompt through the active executor', async () => {
    const { prompt, loop, setExecutor, externalRun, externalSteer, externalTurns, eventBus } = harness();
    const deliveries: ExecutorHintDelivery[] = [];
    eventBus.subscribe(ExecutorHintDelivery, (event) => deliveries.push(event));
    setExecutor('codex-app-server');
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    expect((await active.launched)?.id).toBe(200);
    const queued = await prompt.enqueue({ id: 'queued', message: message('change direction') });
    expect(queued.state).toBe('pending');
    await expect(prompt.steer([queued.id])).resolves.toEqual([queued]);
    expect(externalSteer).toHaveBeenCalledWith(
      expect.objectContaining({ content: [{ type: 'text', text: 'change direction' }] }),
      undefined,
      expect.objectContaining({ attemptId: expect.any(String), turnId: 200, onReceipt: expect.any(Function) }),
    );
    expect(deliveries).toEqual([expect.objectContaining({ method: 'native_steer', status: 'delivered' })]);
    expect(externalRun).toHaveBeenCalledTimes(1);
    expect(loop.launches).toEqual([]);
    externalTurns[0]!.finish();
    await active.completion;
    await queued.completion;
  });

  it('keeps an unsupported external steer queued and records delivery on the next turn', async () => {
    const { prompt, setExecutor, externalSteer, externalTurns, eventBus } = harness();
    const deliveries: ExecutorHintDelivery[] = [];
    eventBus.subscribe(ExecutorHintDelivery, (event) => deliveries.push(event));
    setExecutor('grok-acp');
    externalSteer.mockResolvedValue(false);
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    const queued = await prompt.enqueue({ id: 'queued', message: message('follow up') });
    await prompt.steer([queued.id]);
    expect(queued.state).toBe('pending');
    expect(queued.deliveryReason).toBe('executor_deferred');
    expect(deliveries).toEqual([expect.objectContaining({ method: 'next_turn_preamble', status: 'queued' })]);
    externalTurns[0]!.finish();
    await active.completion;
    expect((await queued.launched)?.id).toBe(201);
    expect(deliveries).toEqual([
      expect.objectContaining({ status: 'queued' }),
      expect.objectContaining({ turnId: 201, method: 'next_turn_preamble', status: 'delivered' }),
    ]);
    externalTurns[1]!.finish();
    await queued.completion;
  });

  it('launches deferred external Send now clicks in click order rather than enqueue order', async () => {
    const { prompt, setExecutor, externalSteer, externalTurns } = harness();
    setExecutor('grok-acp');
    externalSteer.mockResolvedValue(false);
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    const first = await prompt.enqueue({ id: 'first', message: message('first follow up') });
    const second = await prompt.enqueue({ id: 'second', message: message('second follow up') });
    await prompt.steer([second.id]);
    await prompt.steer([first.id]);
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['second', 'first']);
    expect(prompt.list().pending.map((item) => item.queueIndex)).toEqual([0, 1]);
    externalTurns[0]!.finish();
    await active.completion;
    expect((await second.launched)?.id).toBe(201);
    externalTurns[1]!.finish();
    await second.completion;
    expect((await first.launched)?.id).toBe(202);
    externalTurns[2]!.finish();
    await first.completion;
  });

  it('fails a deferred external steer whose launch fails even when the undelivered hint cannot be recorded', async () => {
    const { prompt, setExecutor, externalSteer, externalRun, externalTurns, dispatcher } = harness();
    const reported = vi.fn();
    setUnexpectedErrorHandler(reported);
    onTestFinished(resetUnexpectedErrorHandler);
    setExecutor('grok-acp');
    externalSteer.mockResolvedValue(false);
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    const queued = await prompt.enqueue({ id: 'queued', message: message('follow up') });
    await prompt.steer([queued.id]);
    expect(queued.deliveryReason).toBe('executor_deferred');
    const hintFailure = new Error('hint journal unavailable');
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    vi.spyOn(dispatcher, 'dispatch').mockImplementation(event =>
      event instanceof ExecutorHintDelivery && event.status === 'undelivered' ? Promise.reject(hintFailure) : dispatch(event));
    externalRun.mockRejectedValueOnce(new Error('external launch failed'));
    externalTurns[0]!.finish();
    await active.completion;
    await expect(queued.completion).resolves.toMatchObject({ promptId: queued.id, state: 'failed' });
    await expect(queued.launched).resolves.toBeUndefined();
    expect(reported).toHaveBeenCalledWith(hintFailure);
  });

  it('delivers three separate external Send now clicks FIFO in one boundary attempt with separate prompt receipts', async () => {
    const { prompt, context, setExecutor, externalSteer, externalRun, externalTurns, eventBus, states, waitForSteerBoundary } = harness();
    const deliveries: ExecutorHintDelivery[] = [];
    eventBus.subscribe(ExecutorHintDelivery, (event) => deliveries.push(event));
    setExecutor('grok-acp');
    const boundary = deferred<boolean>();
    const entered = deferred<void>();
    waitForSteerBoundary.mockImplementationOnce(() => { entered.resolve(); return boundary.promise; });
    externalSteer.mockImplementationOnce(async () => {
      for (const id of ['one', 'two', 'three']) expect(states.get(promptQueueKey).entries.get(id)).toMatchObject({ externalDeliveryReason: 'external_retry' });
      return true;
    });
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    await active.launched;
    const one = await prompt.enqueue({ id: 'one', userMessageId: 'first-message', message: message('first') });
    const two = await prompt.enqueue({ id: 'two', userMessageId: 'second-message', message: message('second') });
    const three = await prompt.enqueue({ id: 'three', userMessageId: 'third-message', message: message('third') });
    const first = prompt.acceptSteer([three.id]);
    await entered.promise;
    const second = prompt.acceptSteer([one.id]);
    const third = prompt.acceptSteer([two.id]);
    expect(externalSteer).not.toHaveBeenCalled();
    boundary.resolve(true);
    await expect(Promise.all([first, second, third])).resolves.toEqual([[three], [one], [two]]);
    expect(externalSteer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: [...three.message.content, ...one.message.content, ...two.message.content] }),
      undefined,
      expect.objectContaining({ attemptId: expect.any(String), turnId: 200, onReceipt: expect.any(Function) }),
    );
    expect(context.get().slice(-3).map(entry => entry.id)).toEqual(['third-message', 'first-message', 'second-message']);
    expect(deliveries.map(event => [event.promptId, event.status])).toEqual([['three', 'delivered'], ['one', 'delivered'], ['two', 'delivered']]);
    expect(externalRun).toHaveBeenCalledTimes(1);
    externalTurns[0]!.finish();
    await Promise.all([active.completion, one.completion, two.completion, three.completion]);
  });

  it('shares an in-flight external attempt and retries a definite refusal on the same prompt', async () => {
    const { prompt, setExecutor, externalSteer, externalRun, externalTurns, eventBus, states } = harness();
    const deliveries: ExecutorHintDelivery[] = [];
    eventBus.subscribe(ExecutorHintDelivery, (event) => deliveries.push(event));
    setExecutor('grok-acp');
    const refused = deferred<boolean>();
    externalSteer.mockImplementationOnce(() => {
      expect(states.get(promptQueueKey).entries.get('queued')).toMatchObject({ externalDeliveryReason: 'external_retry' });
      return refused.promise;
    });
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    await active.launched;
    const queued = await prompt.enqueue({ id: 'queued', userMessageId: 'logical-queued', message: message('follow up') });
    const first = prompt.acceptSteer([queued.id]);
    const duplicate = prompt.acceptSteer([queued.id]);
    await vi.waitFor(() => expect(externalSteer).toHaveBeenCalledTimes(1));
    refused.resolve(false);
    await expect(Promise.all([first, duplicate])).resolves.toEqual([[queued], [queued]]);
    expect(queued.deliveryReason).toBe('executor_deferred');
    expect(states.get(promptQueueKey).entries.get(queued.id)).toMatchObject({ externalDeliveryReason: 'executor_deferred' });
    await expect(prompt.acceptSteer([queued.id])).resolves.toEqual([queued]);
    expect(queued.state).toBe('steered');
    expect(queued.userMessageId).toBe('logical-queued');
    expect(externalSteer).toHaveBeenCalledTimes(2);
    expect(deliveries).toEqual([
      expect.objectContaining({ promptId: queued.id, method: 'next_turn_preamble', status: 'queued' }),
      expect.objectContaining({ promptId: queued.id, method: 'native_steer', status: 'delivered' }),
    ]);
    expect(externalRun).toHaveBeenCalledTimes(1);
    externalTurns[0]!.finish();
    await Promise.all([active.completion, queued.completion]);
  });

  it('holds the surviving unknown external prompt when a neighbour in the attempt is cancelled', async () => {
    const { prompt, setExecutor, externalSteer, externalRun, externalTurns } = harness();
    setExecutor('grok-acp');
    const response = deferred<'unknown'>();
    externalSteer.mockImplementationOnce(() => response.promise);
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    await active.launched;
    const first = await prompt.enqueue({ id: 'first', message: message('keep') });
    const second = await prompt.enqueue({ id: 'second', message: message('cancel') });
    const attempt = prompt.acceptSteer([first.id, second.id]);
    await vi.waitFor(() => expect(externalSteer).toHaveBeenCalledTimes(1));
    expect(prompt.abort(second.id)).toBe(true);
    response.resolve('unknown');
    await attempt;
    expect(first.deliveryReason).toBe('external_retry');
    await prompt.acceptSteer([first.id]);
    expect(externalSteer).toHaveBeenCalledTimes(1);
    externalTurns[0]!.finish();
    await active.completion;
    expect(externalRun).toHaveBeenCalledTimes(1);
    expect(prompt.list().hold).toBeUndefined();
    expect(prompt.list().pending).toEqual([expect.objectContaining({ id: first.id, deliveryReason: 'external_retry' })]);
    expect(prompt.abort(first.id)).toBe(true);
    await Promise.all([first.completion, second.completion]);
  });

  it('auto-reconciles an unknown external steer on correlated late delivered receipt while turn is active or after it ended', async () => {
    const { prompt, context, setExecutor, externalSteer, externalTurns, eventBus } = harness();
    const steeredEvents: PromptSteered[] = [];
    const deliveries: ExecutorHintDelivery[] = [];
    eventBus.subscribe(PromptSteered, (event) => steeredEvents.push(event));
    eventBus.subscribe(ExecutorHintDelivery, (event) => deliveries.push(event));
    setExecutor('codex-app-server');

    const active = await prompt.enqueue({ id: 'active-1', message: message('work 1') });
    await active.launched;
    let attempt1: import('#/agent/execution/execution').ExternalSteerAttempt | undefined;
    externalSteer.mockImplementationOnce(async (_msg, _trailing, attempt) => {
      attempt1 = attempt;
      return 'unknown';
    });
    const queued1 = await prompt.enqueue({ id: 'late-active', userMessageId: 'logical-late-active', message: message('adjust now') });
    await prompt.acceptSteer([queued1.id]);
    expect(queued1.deliveryReason).toBe('external_retry');
    expect(prompt.list().pending.map(item => item.id)).toEqual([queued1.id]);

    attempt1!.onReceipt('delivered');
    await vi.waitFor(() => expect(queued1.state).toBe('steered'));
    expect(queued1.deliveryReason).toBeUndefined();
    expect(prompt.list().pending).toEqual([]);
    expect(steeredEvents).toHaveLength(1);
    expect(steeredEvents[0]).toMatchObject({ activePromptId: 'active-1', promptIds: ['late-active'] });
    expect(context.get().filter(entry => entry.id === 'logical-late-active')).toHaveLength(1);
    expect(deliveries.at(-1)).toMatchObject({ promptId: 'late-active', method: 'native_steer', status: 'delivered', turnId: 200 });
    externalTurns[0]!.finish();
    await Promise.all([active.completion, queued1.completion]);

    const active2 = await prompt.enqueue({ id: 'active-2', message: message('work 2') });
    await active2.launched;
    let attempt2: import('#/agent/execution/execution').ExternalSteerAttempt | undefined;
    externalSteer.mockImplementationOnce(async (_msg, _trailing, attempt) => {
      attempt2 = attempt;
      return 'unknown';
    });
    const queued2 = await prompt.enqueue({ id: 'late-post-turn', userMessageId: 'logical-post-turn', message: message('late after end') });
    await prompt.acceptSteer([queued2.id]);
    expect(queued2.deliveryReason).toBe('external_retry');
    externalTurns[1]!.finish();
    await active2.completion;
    expect(prompt.list().active).toBeUndefined();

    attempt2!.onReceipt('delivered');
    await expect(queued2.completion).resolves.toMatchObject({ promptId: 'late-post-turn', state: 'completed' });
    expect(queued2.deliveryReason).toBeUndefined();
    expect(prompt.list().pending).toEqual([]);
    expect(context.get().filter(entry => entry.id === 'logical-post-turn')).toHaveLength(1);
    expect(prompt.lookup('late-post-turn')).toMatchObject({
      phase: 'terminal',
      steered: true,
      turnId: 201,
      terminal: { promptId: 'late-post-turn', turnId: 201, state: 'completed' },
    });
  });

  it('attributes late delivered steers to their original turn when a later turn is active and commits durable terminal outcome before flush', async () => {
    const { prompt, context, setExecutor, externalSteer, externalTurns, dispatcher, eventBus } = harness();
    setExecutor('codex-app-server');
    const appendSpy = vi.spyOn(context, 'appendManaged');
    const orderedEvents: string[] = [];
    eventBus.subscribe(PromptSteered, () => orderedEvents.push('steered'));
    eventBus.subscribe(ExecutorHintDelivery, (event) => {
      if (event.status === 'delivered') orderedEvents.push(`hint:${event.turnId}`);
    });
    eventBus.subscribe(PromptOutcomeCommitted, (event) => {
      if (event.terminal.promptId === 'late-turn-1') {
        orderedEvents.push(`outcome:${event.terminal.turnId}:${event.terminal.state}`);
      }
    });

    const first = await prompt.enqueue({ id: 'turn-1', message: message('first turn') });
    await first.launched;
    let firstAttempt: import('#/agent/execution/execution').ExternalSteerAttempt | undefined;
    externalSteer.mockImplementationOnce(async (_msg, _trailing, attempt) => {
      firstAttempt = attempt;
      return 'unknown';
    });
    const steered = await prompt.enqueue({ id: 'late-turn-1', userMessageId: 'logical-late-turn-1', message: message('belongs to turn 1') });
    await prompt.acceptSteer([steered.id]);
    expect(steered.deliveryReason).toBe('external_retry');

    externalTurns[0]!.finish();
    await first.completion;

    const second = await prompt.enqueue({ id: 'turn-2', message: message('second turn') });
    expect((await second.launched)?.id).toBe(201);
    expect(prompt.list().active?.id).toBe('turn-2');

    firstAttempt!.onReceipt('delivered');
    await expect(steered.completion).resolves.toMatchObject({ promptId: 'late-turn-1', state: 'completed' });
    expect(appendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'logical-late-turn-1' }),
      expect.objectContaining({ messageId: 'logical-late-turn-1', turnId: 200 }),
    );
    expect(orderedEvents).toEqual(['steered', 'hint:200', 'outcome:200:completed']);
    expect(prompt.lookup('late-turn-1')).toMatchObject({
      phase: 'terminal',
      steered: true,
      turnId: 200,
      terminal: { promptId: 'late-turn-1', turnId: 200, state: 'completed' },
    });
    await dispatcher.flush();
    externalTurns[1]!.finish();
    await second.completion;
  });

  it('persists durable unquarantine on late not_delivered even when work admission is fenced', async () => {
    const { target, prompt, setExecutor, externalSteer, externalTurns, eventBus } = harness();
    const workAdmission = target.accessor.get(IWorkAdmissionService);
    setExecutor('codex-app-server');
    const queuedHints: ExecutorHintDelivery[] = [];
    eventBus.subscribe(ExecutorHintDelivery, (event) => {
      if (event.promptId === 'fenced-late' && event.status === 'queued') queuedHints.push(event);
    });
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    await active.launched;
    let capturedAttempt: import('#/agent/execution/execution').ExternalSteerAttempt | undefined;
    externalSteer.mockImplementationOnce(async (_msg, _trailing, attempt) => {
      capturedAttempt = attempt;
      return 'unknown';
    });
    const queued = await prompt.enqueue({ id: 'fenced-late', message: message('unquarantine while fenced') });
    await prompt.acceptSteer([queued.id]);
    expect(queued.deliveryReason).toBe('external_retry');

    const acquireSpy = vi.spyOn(workAdmission, 'acquire').mockImplementation(() => {
      throw new Error2(ErrorCodes.WORK_ADMISSION_FENCED, 'server switching');
    });
    try {
      capturedAttempt!.onReceipt('not_delivered');
      await vi.waitFor(() => expect(queued.deliveryReason).toBe('executor_deferred'));
      expect(queuedHints).toHaveLength(1);
    } finally {
      acquireSpy.mockRestore();
    }
    expect(prompt.abort(queued.id)).toBe(true);
    externalTurns[0]!.finish();
    await Promise.all([active.completion, queued.completion]);
  });

  it('downgrades external_retry on correlated late not_delivered and launches the prompt on the next turn', async () => {
    const { prompt, setExecutor, externalSteer, externalTurns } = harness();
    setExecutor('codex-app-server');
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    await active.launched;
    let capturedAttempt: import('#/agent/execution/execution').ExternalSteerAttempt | undefined;
    externalSteer.mockImplementationOnce(async (_msg, _trailing, attempt) => {
      capturedAttempt = attempt;
      return 'unknown';
    });
    const queued = await prompt.enqueue({ id: 'queued', message: message('follow up') });
    await prompt.acceptSteer([queued.id]);
    expect(queued.deliveryReason).toBe('external_retry');

    capturedAttempt!.onReceipt('not_delivered');
    await vi.waitFor(() => expect(queued.deliveryReason).toBe('executor_deferred'));
    externalTurns[0]!.finish();
    await active.completion;
    expect((await queued.launched)?.id).toBe(201);
    externalTurns[1]!.finish();
    await queued.completion;
  });

  it('ignores stale late receipts after cancel, edit, explicit retry, or identical text on another prompt', async () => {
    const { prompt, setExecutor, externalSteer, externalTurns } = harness();
    setExecutor('codex-app-server');
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    await active.launched;

    const attempts = new Map<string, import('#/agent/execution/execution').ExternalSteerAttempt>();
    externalSteer.mockImplementation(async (msg, _trailing, attempt) => {
      const text = msg?.content[0]?.type === 'text' ? msg.content[0].text : '';
      attempts.set(`${text}:${attempts.size}`, attempt!);
      return 'unknown';
    });

    const cancelled = await prompt.enqueue({ id: 'p-cancel', message: message('cancel-me') });
    await prompt.acceptSteer([cancelled.id]);
    expect(prompt.abort(cancelled.id)).toBe(true);
    attempts.get('cancel-me:0')!.onReceipt('delivered');
    await Promise.resolve();
    expect(cancelled.state).toBe('cancelled');

    const edited = await prompt.enqueue({ id: 'p-edit', message: message('edit-me') });
    await prompt.acceptSteer([edited.id]);
    prompt.replace(edited.id, [{ type: 'text', text: 'edited text' }]);
    attempts.get('edit-me:1')!.onReceipt('delivered');
    await Promise.resolve();
    expect(edited.state).toBe('pending');
    expect(edited.deliveryReason).toBe('external_retry');
    expect(prompt.abort(edited.id)).toBe(true);

    const sameA = await prompt.enqueue({ id: 'same-a', message: message('继续') });
    const sameB = await prompt.enqueue({ id: 'same-b', message: message('继续') });
    await prompt.acceptSteer([sameA.id]);
    await prompt.acceptSteer([sameB.id]);
    const attemptA = [...attempts.values()][2]!;
    const attemptB = [...attempts.values()][3]!;
    expect(attemptA.attemptId).not.toBe(attemptB.attemptId);
    attemptA.onReceipt('delivered');
    await vi.waitFor(() => expect(sameA.state).toBe('steered'));
    expect(sameB.state).toBe('pending');
    expect(sameB.deliveryReason).toBe('external_retry');

    externalSteer.mockImplementationOnce(async () => 'unknown');
    await prompt.acceptSteer([sameB.id], undefined, { retryQuarantined: true });
    attemptB.onReceipt('delivered');
    await Promise.resolve();
    expect(sameB.state).toBe('pending');
    expect(sameB.deliveryReason).toBe('external_retry');

    expect(prompt.abort(sameB.id)).toBe(true);
    externalTurns[0]!.finish();
    await Promise.all([active.completion, cancelled.completion, edited.completion, sameA.completion, sameB.completion]);
  });

  it('honors expectedTurnId on external acceptSteer and treats pre-submission failure as deferred rather than external_retry', async () => {
    const { prompt, setExecutor, externalSteer, externalTurns } = harness();
    setExecutor('grok-acp');
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    await active.launched;

    const mismatched = await prompt.enqueue({ id: 'mismatched', message: message('wrong turn') });
    await prompt.acceptSteer([mismatched.id], 999);
    expect(externalSteer).not.toHaveBeenCalled();
    expect(mismatched.deliveryReason).toBe('executor_deferred');
    expect(prompt.abort(mismatched.id)).toBe(true);

    externalSteer.mockImplementationOnce(async (_msg, _trailing, attempt) => {
      attempt?.markPreSubmissionFailure?.();
      throw new Error('local attachment staging failed before RPC');
    });
    const preFail = await prompt.enqueue({ id: 'pre-fail', message: message('pre failure') });
    await prompt.acceptSteer([preFail.id]);
    expect(preFail.deliveryReason).toBe('executor_deferred');
    expect(prompt.abort(preFail.id)).toBe(true);

    externalTurns[0]!.finish();
    await Promise.all([active.completion, mismatched.completion, preFail.completion]);
  });

  it.each(['ordinary', 'deferred', 'unknown', 'in-flight'] as const)('restores external delivery evidence separately from a queue recovery hold: %s', async previous => {
    const unknown = previous === 'unknown' || previous === 'in-flight';
    const { prompt, setExecutor, dispatcher, externalSteer, externalRun, externalTurns } = harness();
    setExecutor('grok-acp');
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    await active.launched;
    await dispatcher.dispatch(new PromptEnqueued({ schemaVersion: 1, promptId: 'restored', userMessageId: 'logical-restored',
      message: message('restored'), createdAt: new Date(0).toISOString(), appendTiming: 'tasks_done',
      revision: 0, queueIndex: 0, alreadyMaterialized: false }));
    if (previous === 'in-flight') await dispatcher.dispatch(new PromptExternalSteerStarted({ promptIds: ['restored'] }));
    else if (previous !== 'ordinary') await dispatcher.dispatch(new ExecutorHintDelivery({ promptId: 'restored', origin: 'user',
      method: unknown ? 'undelivered' : 'next_turn_preamble', status: unknown ? 'undelivered' : 'queued' }));
    await dispatcher.hooks.onDidRestore.run({});
    expect(prompt.list().hold).toBeUndefined();
    expect(prompt.list().pending).toEqual([
      expect.objectContaining({ id: 'restored', deliveryReason: unknown ? 'external_retry' : previous === 'deferred' ? 'executor_deferred' : undefined }),
    ]);
    const [selected] = await prompt.acceptSteer(['restored']);
    expect(selected).toMatchObject({ id: 'restored', userMessageId: 'logical-restored', state: unknown ? 'pending' : 'steered' });
    expect(externalSteer).toHaveBeenCalledTimes(unknown ? 0 : 1);
    expect(prompt.list().hold).toBeUndefined();
    externalTurns[0]!.finish();
    await active.completion;
    expect(externalRun).toHaveBeenCalledTimes(1);
    if (unknown) {
      await prompt.acceptSteer(['restored']);
      expect(externalSteer).not.toHaveBeenCalled();
      expect(prompt.list().pending).toEqual([expect.objectContaining({ id: 'restored', deliveryReason: 'external_retry' })]);
      expect(prompt.abort('restored')).toBe(true);
    }
    await selected!.completion;
  });

  it('invalidates older queue checkpoints only if pending entries lack external delivery evidence', () => {
    const empty = { entries: new Map(), order: [] };
    const pending = { entries: new Map([['queued', {}]]), order: ['queued'] };
    expect(promptQueueKey.replayable.schema.parse(empty)).toEqual({ ...empty, deliveryVersion: 1 });
    expect(promptQueueKey.replayable.schema.safeParse(pending).success).toBe(false);
    expect(promptQueueKey.replayable.schema.safeParse({ ...pending, deliveryVersion: 1 }).success).toBe(true);
  });

  it.each(['steer', 'acceptSteer'] as const)('holds an unknown external %s until the queue is explicitly released', async method => {
    const { prompt, setExecutor, externalSteer, externalRun, externalTurns, eventBus } = harness();
    const deliveries: ExecutorHintDelivery[] = [];
    eventBus.subscribe(ExecutorHintDelivery, (event) => deliveries.push(event));
    setExecutor('claude-acp');
    externalSteer.mockResolvedValue('unknown' as never);
    const active = await prompt.enqueue({ id: 'active', message: message('work') });
    const queued = await prompt.enqueue({ id: 'queued', message: message('maybe sent') });
    await prompt[method]([queued.id]);
    await prompt.acceptSteer([queued.id]);
    expect(externalSteer).toHaveBeenCalledTimes(1);
    expect(queued.state).toBe('pending');
    expect(queued.deliveryReason).toBe('external_retry');
    expect(prompt.list().hold).toBeUndefined();
    expect(deliveries).toEqual([expect.objectContaining({ method: 'undelivered', status: 'undelivered' })]);
    externalTurns[0]!.finish();
    await active.completion;
    expect(externalRun).toHaveBeenCalledTimes(1);
    expect(queued.state).toBe('pending');
    prompt.resumeRecoveredQueue();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(externalRun).toHaveBeenCalledTimes(1);
    expect(queued.state).toBe('pending');
    expect(queued.deliveryReason).toBe('external_retry');
    await prompt.acceptSteer([queued.id], undefined, { retryQuarantined: true });
    expect((await queued.launched)?.id).toBe(201);
    expect(deliveries).toEqual([
      expect.objectContaining({ status: 'undelivered' }),
      expect.objectContaining({ method: 'next_turn_preamble', status: 'queued' }),
      expect.objectContaining({ turnId: 201, method: 'next_turn_preamble', status: 'delivered' }),
    ]);
    externalTurns[1]!.finish();
    await queued.completion;
  });

  it('routes a queued profile switch to the external executor without entering the native loop', async () => {
    const { prompt, loop, externalRun, externalTurns } = harness();
    const queued = await prompt.enqueue({
      message: message('work'), execution: { profile: 'external-profile' },
    });
    expect((await queued.launched)?.id).toBe(200);
    expect(externalRun).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'work' }), expect.anything());
    expect(loop.launches).toEqual([]);
    externalTurns[0]!.finish();
    await queued.completion;
  });

  it.each(['prompt', 'mailbox'] as const)('cancels a queued native %s run without cancelling another active turn', async (kind) => {
    const { prompt, loop, target } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('other work') });
    const controller = new AbortController();
    const reason = userCancellationReason();
    const pending = runAgentTurn(target, kind === 'prompt'
      ? { kind, prompt: 'cancel this run' }
      : { kind, prompt: 'cancel this run', message: message('cancel this run') }, { signal: controller.signal });
    const outcome = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(prompt.list().pending).toHaveLength(1));
    controller.abort(reason);
    expect(prompt.list().pending).toEqual([]);
    expect(await outcome).toBe(reason);
    expect(loop.cancels).toEqual([]);
    expect((await active.launched)?.signal.aborted).toBe(false);
    loop.settleActive();
    await active.completion;
    expect(loop.launches).toHaveLength(1);
  });

  it('cancels a queued native summary continuation without launching it or stopping unrelated work', async () => {
    const { prompt, loop, target } = harness({ manualTurnResult: true });
    const controller = new AbortController();
    const reason = userCancellationReason();
    const run = await runAgentTurn(target, { kind: 'prompt', prompt: 'initial work' }, {
      signal: controller.signal,
      summaryPolicy: { minChars: 100, retries: 1, continuationPrompt: 'write summary' },
    });
    const outcome = run.completion.catch((error: unknown) => error);
    const other = await prompt.enqueue({ id: 'other', message: message('other work') });
    loop.settleActive();
    await other.launched;
    await vi.waitFor(() => expect(prompt.list().pending).toHaveLength(1));
    controller.abort(reason);
    expect(prompt.list().pending).toEqual([]);
    expect(await outcome).toBe(reason);
    expect((await other.launched)?.signal.aborted).toBe(false);
    expect(loop.cancels.every((cancel) => cancel.turnId === run.turn.id)).toBe(true);
    loop.settleActive();
    await other.completion;
    expect(loop.launches).toHaveLength(2);
  });

  it('keeps prompt-bound execution controls in the active queue snapshot', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const execution = { planMode: false };
    const handle = await prompt.enqueue({ id: 'bound-active', message: message('work'), execution });
    expect(await handle.launched).toBeDefined();
    await vi.waitFor(() => expect(prompt.list().active).toMatchObject({ id: handle.id, execution }));
    loop.settleActive();
    await handle.completion;
  });

  it('cancels a queued prompt while it is launching without cancelling the next prompt', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const first = await prompt.enqueue({ id: 'first', message: message('first') });
    const gate = deferred<void>();
    const entered = deferred<void>();
    prompt.hooks.onBeforeSubmitPrompt.register('hold-launch', async (context, next) => {
      if (context.promptMessage.id === 'launching') {
        entered.resolve();
        await gate.promise;
      }
      await next();
    });
    const controller = new AbortController();
    const launching = await reservePrompt(prompt, 'launching').submit(message('second'), undefined, undefined, undefined, controller.signal);
    const next = await prompt.enqueue({ id: 'next', message: message('third') });
    loop.settleActive();
    await first.completion;
    await entered.promise;
    expect(prompt.list().launching?.id).toBe('launching');
    controller.abort(new Error('stop second'));
    expect((await launching.completion).state).toBe('cancelled');
    expect(loop.cancels).toEqual([]);
    gate.resolve();
    await next.launched;
    expect(prompt.list().active?.id).toBe('next');
    expect(prompt.abort('launching')).toBe(false);
    expect(loop.cancels).toEqual([]);
    loop.settleActive();
    await next.completion;
  });

  it('holds an assigned launching cancellation until its own turn settles', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const enqueue = loop.enqueue.bind(loop);
    const gate = deferred<void>();
    const entered = deferred<void>();
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      const receipt = enqueue(request, options);
      entered.resolve();
      return { assigned: gate.promise.then(() => receipt.assigned), abort: receipt.abort };
    });
    const submitted = prompt.enqueue({ id: 'assigning', message: message('work') });
    await entered.promise;
    expect(prompt.abort('assigning')).toBe(true);
    let returned = false;
    void submitted.then(() => { returned = true; });
    await Promise.resolve();
    expect(returned).toBe(false);
    gate.resolve();
    const handle = await submitted;
    const turn = await handle.launched;
    expect(turn?.signal.aborted).toBe(true);
    let completed = false;
    void handle.completion.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    loop.settleActive({ type: 'cancelled', steps: 0, reason: new Error('stopped') });
    expect((await handle.completion).state).toBe('cancelled');
  });

  it('cancels an in-flight steer assignment without settling before its assigned turn', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('first') });
    const activeTurn = await active.launched;
    const controller = new AbortController();
    const selected = await reservePrompt(prompt, 'selected').submit(message('steer'), undefined, undefined, undefined, controller.signal);
    const next = await prompt.enqueue({ id: 'next', message: message('next') });
    const gate = deferred<void>();
    const entered = deferred<void>();
    const enqueue = loop.enqueue.bind(loop);
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      const receipt = enqueue(request, options);
      if (!(request instanceof SteerStepRequest)) return receipt;
      entered.resolve();
      return { assigned: gate.promise.then(() => receipt.assigned), abort: receipt.abort };
    });
    const steering = prompt.steer([selected.id]);
    await entered.promise;
    controller.abort(new Error('cancel during assignment'));
    expect(loop.cancels).toEqual([{ turnId: activeTurn!.id, reason: controller.signal.reason }]);
    let settled = false;
    void selected.completion.then(() => { settled = true; });
    gate.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    loop.settleActive({ type: 'cancelled', steps: 0, reason: controller.signal.reason });
    await steering;
    expect((await selected.completion).state).toBe('cancelled');
    expect((await next.launched)?.signal.aborted).toBe(false);
    expect(loop.cancels).toHaveLength(1);
    loop.settleActive();
    await next.completion;
  });

  it('cancels a steered prompt by its original turn and never a later active prompt', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const controller = new AbortController();
    const active = await prompt.enqueue({ id: 'active', message: message('first') });
    const steered = await reservePrompt(prompt, 'steered').submit(message('steer'), undefined, undefined, undefined, controller.signal);
    const turn = await active.launched;
    await prompt.steer(['steered']);
    controller.abort(new Error('stop steer'));
    expect(loop.cancels).toEqual([{ turnId: turn!.id, reason: controller.signal.reason }]);
    loop.settleActive({ type: 'cancelled', steps: 0, reason: controller.signal.reason });
    expect((await steered.completion).state).toBe('cancelled');
    const later = await prompt.enqueue({ id: 'later', message: message('later') });
    expect(prompt.abort('steered')).toBe(false);
    expect(loop.cancels).toHaveLength(1);
    expect((await later.launched)?.signal.aborted).toBe(false);
    loop.settleActive();
    await later.completion;
  });

  it.each(['prompt.accepted', 'prompt.enqueued'])('cancels during %s persistence without starting or recovering a prompt', async (type) => {
    const { prompt, dispatcher, states, loop } = harness();
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    const entered = deferred<void>();
    const gate = deferred<void>();
    vi.spyOn(dispatcher, 'dispatch').mockImplementation(async (event) => {
      await dispatch(event);
      if (event.type === type) {
        entered.resolve();
        await gate.promise;
      }
    });
    const controller = new AbortController();
    const submitted = reservePrompt(prompt, 'admission').submit(message('work'), undefined, undefined, undefined, controller.signal);
    const rejected = expect(submitted).rejects.toMatchObject({ code: ErrorCodes.PROMPT_ALREADY_COMPLETED });
    await entered.promise;
    controller.abort(new Error('cancel admission'));
    gate.resolve();
    await rejected;
    expect(prompt.list().pending).toEqual([]);
    expect(prompt.list().active).toBeUndefined();
    expect(loop.launches).toEqual([]);
    expect(states.get(promptQueueKey).entries.size).toBe(0);
  });

  it('removes a completed prompt signal listener before the next prompt starts', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const controller = new AbortController();
    const first = await reservePrompt(prompt, 'complete').submit(message('first'), undefined, undefined, undefined, controller.signal);
    loop.settleActive();
    await first.completion;
    const next = await prompt.enqueue({ id: 'next', message: message('next') });
    controller.abort(new Error('late stop'));
    expect(loop.cancels).toEqual([]);
    expect((await next.launched)?.signal.aborted).toBe(false);
    loop.settleActive();
    await next.completion;
  });

  it('applies runtime controls only after a prompt passes its submit hook', async () => {
    const { prompt, plan, goal } = harness();
    goal.createGoal.mockImplementation(async ({ objective }) => {
      const snapshot = {
        goalId: 'created-goal', objective, status: 'active' as const, turnsUsed: 0, tokensUsed: 0, wallClockMs: 0,
        budget: { tokenBudget: null, turnBudget: null, wallClockBudgetMs: null,
          remainingTokens: null, remainingTurns: null, remainingWallClockMs: null,
          tokenBudgetReached: false, turnBudgetReached: false, wallClockBudgetReached: false, overBudget: false },
      };
      goal.getGoal.mockReturnValue({ goal: snapshot });
      return snapshot;
    });
    prompt.hooks.onBeforeSubmitPrompt.register('observe-controls', async (_ctx, next) => {
      expect(plan.enter).not.toHaveBeenCalled();
      expect(goal.createGoal).not.toHaveBeenCalled();
      await next();
    });
    const handle = await prompt.enqueue({ message: message('start'), execution: {
      planMode: true, goalObjective: 'finish the task', goalControl: 'resume',
    } });
    expect(handle.state).toBe('running');
    expect(plan.enter).toHaveBeenCalledOnce();
    expect(goal.createGoal).toHaveBeenCalledWith({ objective: 'finish the task' });
    expect(goal.resumeGoal).toHaveBeenCalledWith({});
  });

  it('does not apply queued controls when aborted or rejected for steering', async () => {
    const { prompt, plan, goal } = harness();
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ message: message('later'), execution: {
      planMode: true, goalObjective: 'later goal',
    } });
    await expect(prompt.steer([queued.id])).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
    expect(queued.state).toBe('pending');
    prompt.abort(queued.id);
    expect((await queued.completion).state).toBe('cancelled');
    expect(plan.enter).not.toHaveBeenCalled();
    expect(goal.createGoal).not.toHaveBeenCalled();
  });

  it.each(['hook', 'profile'] as const)('leaves runtime controls untouched after %s failure', async (failure) => {
    const { prompt, plan, goal, profile } = harness();
    if (failure === 'hook') {
      prompt.hooks.onBeforeSubmitPrompt.register('block', async (ctx, next) => { ctx.block = true; await next(); });
    }
    if (failure === 'profile') profile.bind.mockRejectedValueOnce(new Error('profile unavailable'));
    const input = message('start');
    const handle = await prompt.enqueue({ message: input, execution: {
      profile: 'next', planMode: true, goalObjective: 'finish',
    } });
    expect(handle.state).toBe(failure === 'hook' ? 'blocked' : 'failed');
    expect(plan.enter).not.toHaveBeenCalled();
    expect(goal.createGoal).not.toHaveBeenCalled();
  });

  it('rejects invalid goals before prompt admission and disabled-tool mutation', async () => {
    const { prompt, toolPolicy, plan } = harness();
    await expect(prompt.submit({ input: message('invalid').content, promptId: 'retryable', disabledTools: [],
      execution: { planMode: true, goalObjective: '   ' },
    })).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
    expect(toolPolicy.setSessionDisabledTools).not.toHaveBeenCalled();
    expect(plan.enter).not.toHaveBeenCalled();
    const reservation = reservePrompt(prompt, 'retryable');
    await reservation.dispose();
  });

  it('shares direct submitAndWait flights, reuses terminal receipts, and rejects a different payload', async () => {
    const { prompt, loop, context } = harness({ manualTurnResult: true });
    const payload = {
      promptId: 'opaque-submit-and-wait',
      input: [{ type: 'text' as const, text: 'same opaque payload' }],
    };
    const first = prompt.submitAndWait(payload);
    const second = prompt.submitAndWait(payload);
    await vi.waitFor(() => expect(loop.launches).toHaveLength(1));
    expect(loop.drainNextBatch(context)).toBeDefined();
    loop.settleActive();
    const [left, right] = await Promise.all([first, second]);
    expect(left).toMatchObject({ promptId: payload.promptId, state: 'completed', turnId: 0 });
    expect(right).toEqual(left);
    expect(context.get().filter((entry) => entry.role === 'user')).toHaveLength(1);
    expect(loop.launches).toEqual([0]);

    const retry = await prompt.submitAndWait(payload);
    expect(retry).toEqual(left);
    expect(loop.launches).toEqual([0]);
    expect(context.get().filter((entry) => entry.role === 'user')).toHaveLength(1);

    await expect(prompt.submitAndWait({
      ...payload,
      input: [{ type: 'text', text: 'different opaque payload' }],
    })).rejects.toMatchObject({ code: ErrorCodes.PROMPT_ID_CONFLICT });
    expect(loop.launches).toEqual([0]);
  });

  it('keeps the request fingerprint separate from an independent logical user message id', async () => {
    const { prompt, loop, context } = harness({ manualTurnResult: true });
    const input = { role: 'user' as const, content: [{ type: 'text' as const, text: 'fingerprint fixture' }], toolCalls: [] };
    const first = await prompt.enqueue({ id: 'request-fingerprint', userMessageId: 'logical-fingerprint', message: input });
    expect(first.userMessageId).toBe('logical-fingerprint');
    expect(loop.drainNextBatch(context)).toBeDefined();
    loop.settleActive();
    await first.completion;

    const replay = await prompt.enqueue({ id: 'request-fingerprint', userMessageId: 'logical-fingerprint', message: input });
    expect(replay.id).toBe('request-fingerprint');
    expect(replay.userMessageId).toBe('logical-fingerprint');
    await expect(prompt.enqueue({ id: 'request-fingerprint', userMessageId: 'different-logical-id', message: input }))
      .rejects.toMatchObject({ code: ErrorCodes.PROMPT_ID_CONFLICT });
  });

  it.each([false, true])('steers GUI plan echoes without rebinding the active turn: %s', async (enabled) => {
    const { prompt, plan } = harness();
    plan.status.mockResolvedValue(enabled ? { id: 'plan', path: '/plan', content: '' } : null);
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ message: message('follow-up'), execution: { planMode: enabled } });
    await expect(prompt.steer([queued.id])).resolves.toHaveLength(1);
    expect(queued.state).toBe('steered');
    expect(plan.enter).not.toHaveBeenCalled();
    expect(plan.exit).not.toHaveBeenCalled();
  });

  it('keeps queued permission and plan gate off the active turn, then applies them on launch', async () => {
    const { prompt, permissionMode, plan, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({ message: message('later'), execution: {
      permissionMode: 'yolo', planGate: 'gated',
    } });
    expect(queued.state).toBe('pending');
    expect(permissionMode.mode).toBe('manual');
    expect(plan.planGate).toBe('free');
    expect(permissionMode.setMode).not.toHaveBeenCalled();
    expect(plan.setGate).not.toHaveBeenCalled();
    loop.settleActive();
    await queued.launched;
    expect(permissionMode.mode).toBe('yolo');
    expect(plan.planGate).toBe('gated');
  });

  it.each([
    { field: 'profile', execution: { profile: 'next-profile' } },
    { field: 'profile-file', execution: { execution: { executor: 'native', profile_file: '/profiles/next.md' } } },
    { field: 'permission', execution: { permissionMode: 'yolo' as const } },
    { field: 'plan', execution: { planGate: 'gated' as const } },
  ])('keeps a queued prompt and the active settings when Send now requires its own turn for $field', async ({ execution }) => {
    const { prompt, profile, permissionMode, plan } = harness({ manualTurnResult: true });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ message: message('later'), execution });
    await expect(prompt.steer([queued.id])).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
    expect(queued.state).toBe('pending');
    expect(prompt.list().pending.map((item) => item.id)).toContain(queued.id);
    expect(profile.bind).not.toHaveBeenCalled();
    expect(profile.setModel).not.toHaveBeenCalled();
    expect(profile.setThinking).not.toHaveBeenCalled();
    expect(permissionMode.mode).toBe('manual');
    expect(plan.planGate).toBe('free');
  });

  it.each([false, true])('consumes prompt-bound model and effort only at its safe boundary; cancel=%s', async (cancel) => {
    const { prompt, profile, loop, target } = harness({ manualTurnResult: true });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ id: 'bound-message', message: message('continue'), execution: { model: 'example/new', thinking: 'max' } });
    const boundary = deferred<void>();
    const original = loop.atStepBoundary.bind(loop);
    vi.spyOn(loop, 'atStepBoundary').mockImplementation(async run => { await boundary.promise; return original(run); });
    await expect(prompt.steer([queued.id])).resolves.toEqual([queued]);
    expect(profile.setModel).not.toHaveBeenCalled();
    expect(profile.setThinking).not.toHaveBeenCalled();
    expect(prompt.listModelSwitches()).toEqual([]);
    expect(loop.launches).toHaveLength(1);
    if (cancel) prompt.abort(queued.id);
    boundary.resolve();
    await vi.waitFor(() => expect(queued.state).toBe(cancel ? 'cancelled' : 'steered'));
    if (cancel) {
      expect(profile.setModel).not.toHaveBeenCalled();
      expect(profile.setThinking).not.toHaveBeenCalled();
    } else {
      expect(profile.data()).toMatchObject({ modelAlias: 'example/new', thinkingLevel: 'max' });
      expect(profile.setModel).toHaveBeenCalledTimes(1);
      expect(target.accessor.get(IAgentLLMRequesterService).invalidatePromptSnapshots).toHaveBeenCalledTimes(1);
      const consumed: ContextMessage[] = [];
      while (loop.drainNextBatch({ append: (...messages) => consumed.push(...messages) }) !== undefined) {}
      expect(consumed.filter(message => message.id === queued.id)).toHaveLength(1);
    }
    expect(loop.launches).toHaveLength(1);
  });

  it('keeps the same prompt retryable when its boundary model preparation fails', async () => {
    const { prompt, profile, loop } = harness({ manualTurnResult: true });
    const reported = vi.fn();
    setUnexpectedErrorHandler(reported);
    onTestFinished(resetUnexpectedErrorHandler);
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ id: 'bound-retry', message: message('continue'), execution: { model: 'example/new', thinking: 'max' } });
    profile.setModel.mockRejectedValueOnce(new Error('model unavailable'));
    await prompt.steer([queued.id]);
    await vi.waitFor(() => expect(reported).toHaveBeenCalledOnce());
    expect(queued.state).toBe('pending');
    expect(prompt.list().pending.map(item => item.id)).toContain(queued.id);
    expect(profile.data()).toMatchObject({ modelAlias: 'initial-model', thinkingLevel: 'initial-thinking' });
    expect(profile.setThinking).not.toHaveBeenCalled();
    expect(prompt.listModelSwitches()).toEqual([]);
    await prompt.steer([queued.id]);
    await vi.waitFor(() => expect(queued.state).toBe('steered'));
    expect(profile.data()).toMatchObject({ modelAlias: 'example/new', thinkingLevel: 'max' });
    expect(loop.launches).toHaveLength(1);
  });

  it('restores default thinking on the safe step without an execution selection', async () => {
    const { prompt, profile, loop } = harness({ manualTurnResult: true });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ id: 'clear-thinking', message: message('continue'), execution: { thinking: null } });
    const boundary = deferred<void>();
    const original = loop.atStepBoundary.bind(loop);
    vi.spyOn(loop, 'atStepBoundary').mockImplementation(async run => { await boundary.promise; return original(run); });
    await expect(prompt.steer([queued.id])).resolves.toEqual([queued]);
    expect(profile.restoreDefaultThinking).not.toHaveBeenCalled();
    expect(profile.bind).not.toHaveBeenCalled();
    expect(profile.setThinking).not.toHaveBeenCalled();
    expect(loop.launches).toHaveLength(1);
    boundary.resolve();
    await vi.waitFor(() => expect(queued.state).toBe('steered'));
    expect(profile.restoreDefaultThinking).toHaveBeenCalledTimes(1);
    expect(profile.setThinking).not.toHaveBeenCalled();
    expect(profile.bind).not.toHaveBeenCalled();
    expect(loop.launches).toHaveLength(1);
  });

  it('applies a new model before restoring default thinking without an execution selection', async () => {
    const { prompt, profile, loop } = harness({ manualTurnResult: true });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ id: 'model-and-clear-thinking', message: message('continue'),
      execution: { model: 'example/new', thinking: null } });
    await expect(prompt.steer([queued.id])).resolves.toEqual([queued]);
    await vi.waitFor(() => expect(queued.state).toBe('steered'));
    expect(profile.data()).toMatchObject({ modelAlias: 'example/new', thinkingLevel: 'restored-default', thinkingEffortExplicit: false });
    expect(profile.setModel).toHaveBeenCalledWith('example/new', expect.any(Function));
    expect(profile.restoreDefaultThinking).toHaveBeenCalledTimes(1);
    expect(profile.setModel.mock.invocationCallOrder[0]).toBeLessThan(profile.restoreDefaultThinking.mock.invocationCallOrder[0]!);
    expect(loop.launches).toHaveLength(1);
  });

  it('clears a bound thinking override through the current selection on the safe step', async () => {
    const { prompt, profile, loop, setExecution } = harness({ manualTurnResult: true });
    const selection = { executor: 'native', overrides: { model: 'initial-model', thinking: 'max' } };
    setExecution({
      version: 1,
      selection,
      effective: { model: 'initial-model', thinking: 'max', kiki_context: [], allow_kiki_subagents: false },
      sources: { thinking: 'session' },
      generation: 1,
    });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ id: 'clear-bound-thinking', message: message('continue'), execution: { thinking: null } });
    const boundary = deferred<void>();
    const original = loop.atStepBoundary.bind(loop);
    vi.spyOn(loop, 'atStepBoundary').mockImplementation(async run => { await boundary.promise; return original(run); });
    await expect(prompt.steer([queued.id])).resolves.toEqual([queued]);
    expect(profile.bind).not.toHaveBeenCalled();
    boundary.resolve();
    await vi.waitFor(() => expect(queued.state).toBe('steered'));
    expect(profile.bind).toHaveBeenCalledWith({
      execution: { ...selection, overrides: { model: 'initial-model', thinking: null } },
      model: undefined,
      thinking: null,
    }, expect.any(Function));
    expect(profile.setThinking).not.toHaveBeenCalled();
    expect(profile.restoreDefaultThinking).not.toHaveBeenCalled();
    expect(loop.launches).toHaveLength(1);
  });

  it('keeps the current thinking when the prompt omits it', async () => {
    const { prompt, profile } = harness({ manualTurnResult: true });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ message: message('keep'), execution: { model: 'initial-model' } });
    await expect(prompt.steer([queued.id])).resolves.toHaveLength(1);
    expect(queued.state).toBe('steered');
    expect(profile.bind).not.toHaveBeenCalled();
    expect(profile.setThinking).not.toHaveBeenCalled();
    expect(profile.restoreDefaultThinking).not.toHaveBeenCalled();
  });

  it('steers a queued prompt whose model, profile, thinking and policy already match the active turn', async () => {
    const { prompt, profile, permissionMode, plan } = harness({ manualTurnResult: true });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ message: message('same settings'), execution: {
      model: 'initial-model', profile: 'initial', thinking: 'initial-thinking',
      permissionMode: 'manual', planGate: 'free',
    } });
    await expect(prompt.steer([queued.id])).resolves.toHaveLength(1);
    expect(queued.state).toBe('steered');
    expect(profile.bind).not.toHaveBeenCalled();
    expect(profile.setModel).not.toHaveBeenCalled();
    expect(permissionMode.setMode).not.toHaveBeenCalled();
    expect(plan.setGate).not.toHaveBeenCalled();
  });

  it('fails a queued prompt whose goal becomes invalid without applying other controls', async () => {
    const { prompt, loop, plan, goal } = harness({ manualTurnResult: true });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ message: message('later'), execution: {
      planMode: true, goalObjective: 'finish',
    } });
    goal.getGoal.mockImplementation(() => { throw new Error2(ErrorCodes.REQUEST_INVALID, 'goal unavailable'); });
    loop.settleActive();
    expect((await queued.completion).state).toBe('failed');
    expect(plan.enter).not.toHaveBeenCalled();
  });

  it('reports launch failure after controls without automatic replay or fake rollback', async () => {
    const { prompt, loop, plan } = harness();
    vi.spyOn(loop, 'enqueue').mockImplementation(() => { throw new Error('launch unavailable'); });
    await expect(prompt.submit({ input: message('launch').content, execution: { planMode: true } }))
      .rejects.toMatchObject({ code: ErrorCodes.INTERNAL });
    expect(plan.enter).toHaveBeenCalledOnce();
    expect(plan.exit).not.toHaveBeenCalled();
    expect(prompt.list()).toEqual({ active: undefined, pending: [] });
  });

  it.each([ErrorCodes.CONFIG_INVALID, ErrorCodes.REQUEST_INVALID] as const)('preserves %s launch failures and their binding details', async (code) => {
    const { prompt, loop } = harness();
    const hint = 'Select a configured model and effort.';
    const details = { requiredParameter: 'effort', hint, model: 'selected-model' };
    vi.spyOn(loop, 'enqueue').mockImplementation(() => {
      throw new Error2(code, 'selected binding is invalid', { details });
    });
    await expect(prompt.submit({ input: message('launch').content, promptId: `prompt-${code}` }))
      .rejects.toMatchObject({
        code,
        details: { ...details, prompt_id: `prompt-${code}`, reason_code: code, error: expect.objectContaining({ code }) },
      });
  });

  it('does not finish draining an active prompt before its terminal event is published', async () => {
    const { prompt, loop, eventBus } = harness({ manualTurnResult: true });
    const aborted: string[] = [];
    eventBus.subscribe(PromptAborted, (event) => aborted.push(event.promptId));
    const handle = await prompt.enqueue({ id: 'active', message: message('active') });
    await handle.launched;
    let drained = false;
    const drain = prompt.drain(new Error('closing')).then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(aborted).toEqual([]);
    loop.settleActive({ type: 'cancelled', steps: 0, reason: new Error('closing') });
    await drain;
    expect(aborted).toEqual(['active']);
    expect(prompt.list().active).toBeUndefined();
  });

  it('preserves queued durable requests during shutdown while settling only local waiters', async () => {
    const { prompt, loop, states, eventBus } = harness({ manualTurnResult: true });
    const aborted: string[] = [];
    const completed: string[] = [];
    eventBus.subscribe(PromptAborted, (event) => aborted.push(event.promptId));
    eventBus.subscribe(PromptCompleted, (event) => completed.push(event.promptId));
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const presentation = { spans: [{ start: 0, end: 11, kind: 'quote' as const, quote: 'queued one' }] };
    const origin = {
      kind: 'merged' as const,
      origins: [
        { kind: 'user' as const, skillActivations: [{ activationId: 'skill-1', skillName: 'review' }] },
        { kind: 'external_client' as const, connectionId: 'connection-1', clientName: 'fixture', sessionRef: 'session-1', driver: 'external' as const },
      ],
    };
    const content: ContentPart[] = [
      { type: 'text', text: 'queued one', presentation },
      { type: 'image_url', imageUrl: { url: 'https://example.test/queued.png', id: 'file-1', name: 'queued.png' } },
    ];
    const runtime = new AbortController();
    const first = await prompt.enqueue({
      id: 'request-one', userMessageId: 'logical-one', message: { role: 'user', content, toolCalls: [], origin }, appendTiming: 'tasks_done', signal: runtime.signal,
    });
    const second = await prompt.enqueue({
      id: 'request-two', userMessageId: 'logical-two', message: { role: 'user', content: [{ type: 'text', text: 'queued two', presentation }], toolCalls: [], origin }, appendTiming: 'tasks_done',
    });
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['request-one', 'request-two']);

    const reason = new Error('session closing');
    prompt.preservePendingForClose();
    runtime.abort(reason);
    expect(prompt.list().pending.map(item => item.id)).toEqual(['request-one', 'request-two']);
    expect(prompt.lookup('request-one')?.phase).toBe('pending');
    const draining = prompt.drain(reason, 'preserve-pending');
    await vi.waitFor(() => expect(loop.cancels).toHaveLength(1));
    loop.settleActive({ type: 'cancelled', steps: 0, reason });
    await draining;

    await expect(first.completion).resolves.toMatchObject({ promptId: 'request-one', state: 'cancelled', result: undefined });
    await expect(second.completion).resolves.toMatchObject({ promptId: 'request-two', state: 'cancelled', result: undefined });
    await vi.waitFor(() => expect(aborted).toEqual(['active']));
    expect(completed).toEqual([]);
    expect(prompt.list()).toMatchObject({ active: undefined, pending: [] });
    const persisted = states.get(promptQueueKey);
    expect(persisted.order).toEqual(['request-one', 'request-two']);
    expect(persisted.entries.get('request-one')).toMatchObject({
      promptId: 'request-one',
      userMessageId: 'logical-one',
      message: { id: 'logical-one', content, origin },
    });
    expect(persisted.entries.get('request-two')).toMatchObject({ promptId: 'request-two', userMessageId: 'logical-two' });
    expect(states.get(promptResolutionKey).has('request-one')).toBe(false);
    expect(states.get(promptResolutionKey).has('request-two')).toBe(false);
  });

  it('detaches a request admitted across a preserve-close dispatch race without an outcome', async () => {
    const { prompt, dispatcher, states, eventBus } = harness({ manualTurnResult: true });
    const dispatched: string[] = [];
    eventBus.subscribe(PromptAborted, (event) => dispatched.push(event.promptId));
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    const entered = deferred<void>();
    const gate = deferred<void>();
    vi.spyOn(dispatcher, 'dispatch').mockImplementation(async (event) => {
      const result = await dispatch(event);
      if (event instanceof PromptEnqueued && event.promptId === 'closing-race') {
        entered.resolve();
        await gate.promise;
      }
      return result;
    });

    const submitted = prompt.enqueue({ id: 'closing-race', message: message('close during admission') });
    await entered.promise;
    const draining = prompt.drain(new Error('race close'), 'preserve-pending');
    gate.resolve();
    const handle = await submitted;
    await draining;
    await expect(handle.completion).resolves.toMatchObject({ promptId: 'closing-race', state: 'cancelled', result: undefined });
    expect(dispatched).toEqual([]);
    expect(states.get(promptQueueKey).order).toEqual(['closing-race']);
    expect(states.get(promptResolutionKey).has('closing-race')).toBe(false);
    expect(prompt.list()).toMatchObject({ active: undefined, pending: [] });
  });

  it('cancels queued requests by default and records terminal outcomes that cannot recover', async () => {
    const { prompt, loop, states } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({ id: 'cancelled-queue', userMessageId: 'cancelled-logical', message: message('queued') });
    const reason = new Error('explicit shutdown');
    const draining = prompt.drain(reason);
    await vi.waitFor(() => expect(loop.cancels).toHaveLength(1));
    loop.settleActive({ type: 'cancelled', steps: 0, reason });
    await draining;

    await expect(queued.completion).resolves.toMatchObject({ promptId: 'cancelled-queue', state: 'cancelled' });
    await vi.waitFor(() => expect(prompt.lookup('cancelled-queue')).toMatchObject({
      phase: 'terminal', terminal: { state: 'cancelled' },
    }));
    expect(states.get(promptQueueKey).order).toEqual([]);
    expect(states.get(promptQueueKey).entries.has('cancelled-queue')).toBe(false);
    expect(prompt.list()).toMatchObject({ active: undefined, pending: [] });
    expect(prompt.list().hold).toBeUndefined();
  });

  it('cold-restores preserved queued requests with request and logical identities under recovery hold', async () => {
    const source = harness({ manualTurnResult: true });
    const active = await source.prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const presentation = { spans: [{ start: 0, end: 12, kind: 'quote' as const, quote: 'restore me' }] };
    const origin = {
      kind: 'merged' as const,
      origins: [
        { kind: 'user' as const },
        { kind: 'external_client' as const, connectionId: 'connection-restore', clientName: 'fixture', sessionRef: 'session-restore', driver: 'external' as const },
      ],
    };
    const content: ContentPart[] = [
      { type: 'text', text: 'restore me', presentation },
      { type: 'image_url', imageUrl: { url: 'https://example.test/restore.png', id: 'restore-file' } },
    ];
    await source.prompt.enqueue({
      id: 'request-restore-one', userMessageId: 'logical-restore-one', message: { role: 'user', content, toolCalls: [], origin },
    });
    await source.prompt.enqueue({
      id: 'request-restore-two', userMessageId: 'logical-restore-two', message: { role: 'user', content: [{ type: 'text', text: 'second', presentation }], toolCalls: [], origin },
    });
    const entries = source.states.get(promptQueueKey).order.map((id) => {
      const entry = source.states.get(promptQueueKey).entries.get(id);
      expect(entry).toBeDefined();
      return entry as PromptEnqueuedPayload;
    });
    const sourceDrain = source.prompt.drain(new Error('source closing'), 'preserve-pending');
    source.loop.settleActive({ type: 'cancelled', steps: 0, reason: new Error('source closing') });
    await sourceDrain;

    const cold = harness({ manualTurnResult: true });
    for (const entry of entries) await cold.dispatcher.dispatch(new PromptEnqueued(entry));
    await cold.dispatcher.hooks.onDidRestore.run({});
    expect(cold.prompt.list().hold).toBeUndefined();
    expect(cold.prompt.hasActivePendingWork()).toBe(false);
    expect(cold.prompt.list().pending.map((item) => [item.id, item.userMessageId])).toEqual([
      ['request-restore-one', 'logical-restore-one'],
      ['request-restore-two', 'logical-restore-two'],
    ]);
    expect(cold.prompt.list().pending[0]?.message).toEqual({ role: 'user', content, toolCalls: [], origin, id: 'logical-restore-one' });

    const same = await cold.prompt.enqueue({ id: 'request-restore-one', userMessageId: 'logical-restore-one', message: { role: 'user', content, toolCalls: [], origin } });
    expect(same.id).toBe('request-restore-one');
    expect(same.userMessageId).toBe('logical-restore-one');
    expect(cold.prompt.list().pending).toHaveLength(2);
    await cold.prompt.drain(new Error('cold cleanup'));
  });

  it('restores accepted steer intent with the original queue and delivers it first only after explicit recovery', async () => {
    const { prompt, dispatcher, loop, context } = harness({ manualTurnResult: true });
    for (const [queueIndex, promptId] of ['ordinary-first', 'existing-now', 'new-now', 'ordinary-last'].entries()) {
      await dispatcher.dispatch(new PromptEnqueued({ schemaVersion: 1, promptId, userMessageId: `logical-${promptId}`,
        message: message(promptId), createdAt: new Date(0).toISOString(), appendTiming: 'tasks_done',
        revision: 0, queueIndex, alreadyMaterialized: false, steerAccepted: promptId === 'new-now' ? true : undefined }));
    }
    await dispatcher.dispatch(new PromptSteerAccepted({ promptIds: ['existing-now'] }));
    await dispatcher.hooks.onDidRestore.run({});
    expect(loop.launches).toEqual([]);
    expect(prompt.list().hold).toBeUndefined();
    expect(prompt.hasActivePendingWork()).toBe(false);
    expect(prompt.list().pending.map(item => [item.id, item.deliveryState])).toEqual([
      ['ordinary-first', undefined], ['existing-now', 'accepted'], ['new-now', 'accepted'], ['ordinary-last', undefined],
    ]);
    prompt.resumeRecoveredQueue();
    await vi.waitFor(() => expect(prompt.list().active?.id).toBe('existing-now'));
    expect(prompt.list().pending.map(item => item.id)).toEqual(['ordinary-first', 'ordinary-last']);
    loop.drainNextBatch(context);
    expect(prompt.lookup('new-now')).toMatchObject({ phase: 'launched', steered: true, turnId: 0 });
    loop.settleActive();
    for (const id of ['ordinary-first', 'ordinary-last']) {
      await vi.waitFor(() => expect(prompt.list().active?.id).toBe(id));
      loop.drainNextBatch(context);
      loop.settleActive();
    }
    await vi.waitFor(() => expect(prompt.list().active).toBeUndefined());
    expect(context.get().map(item => item.id)).toEqual(['logical-existing-now', 'logical-new-now', 'logical-ordinary-first', 'logical-ordinary-last']);
  });

  it('reconciles a canonical queued cron prompt when a live active runtime prompt already exists', async () => {
    const { prompt, dispatcher, loop, states } = harness({ manualTurnResult: true });
    const entry: PromptEnqueuedPayload = {
      schemaVersion: 1,
      promptId: 'canonical-cron',
      userMessageId: 'canonical-cron',
      createdAt: '2026-10-07T16:02:13.941Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'scheduled recovery' }],
        toolCalls: [],
        origin: {
          kind: 'cron_job',
          jobId: 'cron-034',
          cron: '0 * * * *',
          recurring: true,
          coalescedCount: 1,
          stale: false,
          deliveryMode: 'idle',
        },
      },
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    };
    await dispatcher.dispatch(new PromptEnqueued(entry));
    const active = await prompt.enqueue({ id: 'runtime-active', message: message('runtime active') });
    await active.launched;
    expect(prompt.list()).toMatchObject({ active: { id: 'runtime-active' }, pending: [] });

    await dispatcher.hooks.onDidRestore.run({});
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['canonical-cron']);
    expect(prompt.list().hold).toBeUndefined();
    expect(prompt.hasActivePendingWork()).toBe(false);
    expect(loop.launches).toEqual([0]);

    expect(prompt.abort('canonical-cron')).toBe(true);
    expect(states.get(promptQueueKey).entries.has('canonical-cron')).toBe(false);
    expect(prompt.lookup('canonical-cron')).toMatchObject({ phase: 'terminal', terminal: { state: 'cancelled' } });
    loop.settleActive();
    await active.completion;
  });

  it('publishes durable cron cancellation outcomes once without aborting adjacent recovered work', async () => {
    const { prompt, dispatcher, loop, states, eventBus, target } = harness({ manualTurnResult: true });
    const wire = vi.spyOn(target.accessor.get(IWireService), 'appendRecord');
    const outcomes: PromptOutcomeCommitted[] = [];
    const wireBeforePublication: boolean[] = [];
    const aborted: string[] = [];
    eventBus.subscribe(PromptOutcomeCommitted, (event) => {
      outcomes.push(event);
      wireBeforePublication.push(wire.mock.calls.some(([record]) => record.type === event.type));
    });
    eventBus.subscribe(PromptAborted, (event) => aborted.push(event.promptId));
    const active = await prompt.enqueue({ id: 'active', message: message('foreground') });
    await active.launched;
    const ids = ['ordinary-a', 'cron-a', 'ordinary-b', 'cron-b'];
    for (const [queueIndex, id] of ids.entries()) {
      await dispatcher.dispatch(new PromptEnqueued({
        schemaVersion: 1, promptId: id, userMessageId: `${id}-message`,
        createdAt: '2026-01-01T00:00:00.000Z',
        message: { ...message(id), origin: id.startsWith('cron')
          ? { kind: 'cron_job', jobId: `${id}-job`, cron: '0 * * * *', recurring: true,
            coalescedCount: 1, stale: false, deliveryMode: 'idle' }
          : { kind: 'user' } },
        alreadyMaterialized: false, appendTiming: 'agent_idle', revision: 1, queueIndex,
      }));
    }
    await dispatcher.hooks.onDidRestore.run({});
    try {
      expect(prompt.abort('cron-a')).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const terminal = { promptId: 'cron-a', state: 'cancelled' };
      expect(wire.mock.calls.filter(([record]) => record.type === 'prompt.outcome_committed').map(([record]) => record)).toEqual([
        expect.objectContaining({ terminal }),
      ]);
      expect(outcomes.map((event) => event.terminal)).toEqual([terminal]);
      expect(wireBeforePublication).toEqual([true]);
      expect(aborted).toEqual([]);
      expect(prompt.lookup('cron-a')).toMatchObject({ phase: 'terminal', terminal });
      expect(prompt.list().active?.id).toBe('active');
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['ordinary-a', 'ordinary-b', 'cron-b']);
      expect(states.get(promptQueueKey).order).toEqual(['ordinary-a', 'ordinary-b', 'cron-b']);
      expect(states.get(promptQueueKey).entries.get('cron-b')).toMatchObject({ message: { origin: { jobId: 'cron-b-job', recurring: true } } });
      expect(prompt.list().hold).toBeUndefined();
      expect(prompt.hasActivePendingWork()).toBe(true);
      expect(loop.launches).toEqual([0]);
    } finally {
      loop.settleActive();
      await active.completion;
      await prompt.drain(new Error('fixture cleanup'));
    }
  });

  it('holds recovered entries while a later blob hydration is pending', async () => {
    const { prompt, dispatcher, loop, target } = harness({ manualTurnResult: true });
    const bytes = await new Jimp({ width: 2, height: 2, color: 0xff0000ff }).getBuffer('image/png');
    const entered = deferred<void>();
    const release = deferred<void>();
    vi.spyOn(target.accessor.get(IBlobStore), 'get').mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return bytes;
    });
    const entryFor = (id: string, content: ContentPart[], queueIndex: number): PromptEnqueuedPayload => ({
      schemaVersion: 1, promptId: id, userMessageId: `${id}-message`,
      createdAt: '2026-01-01T00:00:00.000Z',
      message: { ...message(id), content },
      alreadyMaterialized: false, appendTiming: 'agent_idle', revision: 0, queueIndex,
    });
    await dispatcher.dispatch(new PromptEnqueued(entryFor('recovered-a', [{ type: 'text', text: 'first' }], 0)));
    await dispatcher.dispatch(new PromptEnqueued(entryFor('recovered-b', [{ type: 'image_url', imageUrl: { url: `blobref:main/${'a'.repeat(64)}` } }], 1)));
    const active = await prompt.enqueue({ id: 'runtime-active', message: message('active') });
    await active.launched;
    const restore = dispatcher.hooks.onDidRestore.run({});
    try {
      await entered.promise;
      loop.settleActive();
      await active.completion;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(loop.launches).toEqual([0]);
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['recovered-a']);
      expect(prompt.list().hold).toBeUndefined();
    } finally {
      release.resolve();
      await restore;
    }
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['recovered-a', 'recovered-b']);
    expect(prompt.list().hold).toBeUndefined();
    expect(prompt.hasActivePendingWork()).toBe(false);
    expect(loop.launches).toEqual([0]);
    prompt.resumeRecoveredQueue();
    await vi.waitFor(() => expect(loop.launches).toEqual([0, 1]));
    expect(prompt.list().active?.id).toBe('recovered-a');
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['recovered-b']);
    expect(prompt.lookup('recovered-b')?.phase).toBe('pending');
    expect(prompt.abort('recovered-b')).toBe(true);
    loop.settleActive();
  });

  it.each(['cancel', 'preserve-pending'] as const)('settles recovery hydration before close completes in %s mode', async (mode) => {
    const { prompt, dispatcher, loop, target } = harness({ manualTurnResult: true });
    const bytes = await new Jimp({ width: 2, height: 2, color: 0xff0000ff }).getBuffer('image/png');
    const entered = deferred<void>();
    const release = deferred<void>();
    vi.spyOn(target.accessor.get(IBlobStore), 'get').mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return bytes;
    });
    const entryFor = (id: string, content: ContentPart[], queueIndex: number): PromptEnqueuedPayload => ({
      schemaVersion: 1, promptId: id, userMessageId: `${id}-message`,
      createdAt: '2026-01-01T00:00:00.000Z', message: { ...message(id), content },
      alreadyMaterialized: false, appendTiming: 'agent_idle', revision: 0, queueIndex,
    });
    await dispatcher.dispatch(new PromptEnqueued(entryFor('closing-a', [{ type: 'text', text: 'first' }], 0)));
    await dispatcher.dispatch(new PromptEnqueued(entryFor('closing-b', [{ type: 'image_url', imageUrl: { url: `blobref:main/${'a'.repeat(64)}` } }], 1)));
    const active = await prompt.enqueue({ id: 'runtime-active', message: message('active') });
    await active.launched;
    const restore = dispatcher.hooks.onDidRestore.run({});
    await entered.promise;
    let closed = false;
    const closing = prompt.drain(new Error('test close'), mode).then(() => { closed = true; });
    loop.settleActive();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(loop.launches).toEqual([0]);
    } finally {
      release.resolve();
      await Promise.all([restore, closing]);
    }
    expect(prompt.list().pending).toEqual([]);
    for (const id of ['closing-a', 'closing-b']) {
      expect(prompt.lookup(id)).toMatchObject(mode === 'preserve-pending'
        ? { phase: 'pending' }
        : { phase: 'terminal', terminal: { state: 'cancelled' } });
    }
    expect(loop.launches).toEqual([0]);
  });

  it('does not revive launched, terminal, or unknown canonical queue entries', async () => {
    const { prompt, dispatcher, states } = harness({ manualTurnResult: true });
    const entryFor = (promptId: string): PromptEnqueuedPayload => ({
      schemaVersion: 1,
      promptId,
      userMessageId: `${promptId}-message`,
      createdAt: '2026-10-07T16:02:13.941Z',
      message: { ...message(promptId), id: `${promptId}-message` },
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    });
    const launched = entryFor('launched');
    await dispatcher.dispatch(new PromptEnqueued(launched));
    await dispatcher.dispatch(new PromptLaunchCommitted({
      launchId: 'launch-1', promptId: launched.promptId, revision: 0, committedAt: '2026-10-07T16:02:14.000Z',
    }));
    const terminal = entryFor('terminal');
    await dispatcher.dispatch(new PromptEnqueued(terminal));
    await dispatcher.dispatch(new PromptOutcomeCommitted({ terminal: { promptId: terminal.promptId, state: 'cancelled' } }));
    const unknown = entryFor('unknown');
    const persisted = states.get(promptQueueKey);
    const entries = new Map(persisted.entries);
    const order = [...persisted.order];
    for (const entry of [launched, terminal, unknown]) {
      entries.set(entry.promptId, entry);
      order.push(entry.promptId);
    }
    states.set(promptQueueKey, { ...persisted, entries, order });

    await dispatcher.hooks.onDidRestore.run({});
    expect(prompt.list().pending).toEqual([]);
    expect([...states.get(promptQueueKey).entries.keys()]).toEqual(['launched', 'terminal', 'unknown']);
  });

  it('settles queued prompts when Loop admission closes during teardown', async () => {
    const { prompt, loop, plan } = harness({ manualTurnResult: true });
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ message: message('queued'), execution: { planMode: true } });
    vi.spyOn(loop, 'tryAcquireQuiescence').mockImplementation(() => { throw new Error('Agent loop disposed'); });
    loop.settleActive();
    expect((await queued.completion).state).toBe('cancelled');
    expect(plan.enter).not.toHaveBeenCalled();
  });

  it('assigns stable identity and launches an idle prompt', async () => {
    const { prompt } = harness();
    const handle = await prompt.enqueue({ id: 'prompt-1', message: message('hello') });
    expect(handle.id).toBe('prompt-1');
    expect(handle.userMessageId).toBe('prompt-1');
    expect((await handle.launched)?.id).toBe(0);
  });

  it('orders prompt identities by actual steering rather than earlier queue insertion', async () => {
    const { dispatcher, states } = harness();
    for (const [queueIndex, promptId] of ['older-queued', 'newer-queued'].entries()) {
      await dispatcher.dispatch(new PromptEnqueued({ schemaVersion: 1, promptId, userMessageId: promptId,
        message: message(promptId), createdAt: new Date(0).toISOString(), appendTiming: 'tasks_done',
        revision: 0, queueIndex, alreadyMaterialized: false }));
    }
    for (const promptId of ['newer-queued', 'older-queued']) {
      await dispatcher.dispatch(new TurnSteer({ promptId, turnId: 14, input: [], origin: { kind: 'user' } }));
    }
    expect([...states.get(promptIdentityKey).values()].filter(identity => identity.turnId === 14).map(identity => identity.promptId))
      .toEqual(['newer-queued', 'older-queued']);
    await dispatcher.dispatch(new PromptSteered({ activePromptId: 'older-queued', promptIds: ['newer-queued'], content: [], steeredAt: '2026-01-01T00:00:02.000Z' }));
    expect([...states.get(promptIdentityKey).values()].filter(identity => identity.turnId === 14).map(identity => identity.promptId))
      .toEqual(['older-queued', 'newer-queued']);
  });

  it('persists prompt resolution identities in replayable state', async () => {
    const { dispatcher, states } = harness();
    await dispatcher.dispatch(
      new PromptCompleted({
        promptId: 'completed',
        finishedAt: '2026-01-01T00:00:00.000Z',
        reason: 'completed',
      }),
    );
    await dispatcher.dispatch(
      new PromptAborted({ promptId: 'aborted', abortedAt: '2026-01-01T00:00:01.000Z' }),
    );
    await dispatcher.dispatch(
      new PromptSteered({
        activePromptId: 'active',
        promptIds: ['steered-1', 'steered-2'],
        content: [],
        steeredAt: '2026-01-01T00:00:02.000Z',
      }),
    );

    expect([...states.get(promptResolutionKey).keys()]).toEqual([
      'completed',
      'aborted',
      'steered-1',
      'steered-2',
    ]);
  });

  it('projects queued content, replacements, timing and order into durable prompt state', async () => {
    const { prompt, states } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    await prompt.enqueue({ id: 'first', message: message('first'), appendTiming: 'tasks_done' });
    await prompt.enqueue({ id: 'second', message: message('second') });
    prompt.replace('first', [{ type: 'text', text: 'edited' }]);
    prompt.changeTiming('first', 'subagents_done', 1);
    prompt.move('second', 0);

    const persisted = states.get(promptQueueKey);
    expect(persisted.order).toEqual(['second', 'first']);
    expect(persisted.entries.get('first')).toMatchObject({
      appendTiming: 'subagents_done',
      revision: 2,
      message: { content: [{ type: 'text', text: 'edited' }] },
    });

    prompt.abort('second');
    expect(states.get(promptQueueKey).order).toEqual(['first']);
  });

  it('keeps later prompts in FIFO order while active', async () => {
    const { prompt } = harness();
    await prompt.enqueue({ message: message('active') });
    const first = await prompt.enqueue({ message: message('one') });
    const second = await prompt.enqueue({ message: message('two') });
    expect(prompt.list().pending.map((item) => item.id)).toEqual([first.id, second.id]);
  });

  it('launches the first ready prompt in manual order across all timing levels', async () => {
    const { prompt, loop, setActiveTasks } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    setActiveTasks([
      { taskId: 'agent-1', description: 'agent', status: 'running', startedAt: 1, endedAt: null, kind: 'agent' },
      { taskId: 'process-1', description: 'build', status: 'running', startedAt: 1, endedAt: null, kind: 'process', command: 'build', pid: 1, exitCode: null, lifetime: 'finite' },
      { taskId: 'service-1', description: 'server', status: 'running', startedAt: 1, endedAt: null, kind: 'process', command: 'server', pid: 2, exitCode: null, lifetime: 'service' },
    ]);
    const tasksDone = await prompt.enqueue({ id: 'tasks', message: message('tasks'), appendTiming: 'tasks_done' });
    const idle = await prompt.enqueue({ id: 'idle', message: message('idle'), appendTiming: 'agent_idle' });
    const subagentsDone = await prompt.enqueue({ id: 'subagents', message: message('subagents'), appendTiming: 'subagents_done' });

    loop.settleActive();
    await idle.launched;
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['tasks', 'subagents']);

    setActiveTasks([{ taskId: 'process-1', description: 'build', status: 'running', startedAt: 1, endedAt: null, kind: 'process', command: 'build', pid: 1, exitCode: null, lifetime: 'finite' }]);
    loop.settleActive();
    await subagentsDone.launched;
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['tasks']);

    setActiveTasks([{ taskId: 'service-1', description: 'server', status: 'running', startedAt: 1, endedAt: null, kind: 'process', command: 'server', pid: 2, exitCode: null, lifetime: 'service' }]);
    loop.settleActive();
    await tasksDone.launched;
    expect(prompt.list().pending).toEqual([]);
  });

  it('changes queued timing in place with revision checks', async () => {
    const { prompt, setActiveTasks } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    setActiveTasks([{ taskId: 'agent-1', description: 'agent', status: 'running', startedAt: 1, endedAt: null, kind: 'agent' }]);
    const queued = await prompt.enqueue({ id: 'queued', message: message('queued'), appendTiming: 'subagents_done' });

    const changed = prompt.changeTiming('queued', 'agent_idle', 0);
    expect(changed).toBe(queued);
    expect(changed.appendTiming).toBe('agent_idle');
    expect(changed.revision).toBe(1);
    expect(() => prompt.changeTiming('queued', 'tasks_done', 0)).toThrowError(
      expect.objectContaining({ code: ErrorCodes.REQUEST_INVALID }),
    );
  });

  it('keeps an edit-held prompt and everything behind it parked while earlier prompts launch', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    const before = await prompt.enqueue({ id: 'before', message: message('before') });
    const edited = await prompt.enqueue({ id: 'edited', message: message('edited') });
    await prompt.enqueue({ id: 'after', message: message('after') });
    prompt.setEditHold('edited', true);

    loop.settleActive();
    await before.launched;
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['edited', 'after']);

    loop.settleActive();
    await Promise.resolve();
    await Promise.resolve();
    expect(prompt.list().active).toBeUndefined();
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['edited', 'after']);
    expect(prompt.hasReadyPending()).toBe(false);

    await prompt.enqueue({ id: 'late', message: message('late') });
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['edited', 'after', 'late']);

    prompt.replace('edited', [{ type: 'text', text: 'edited, better' }]);
    prompt.setEditHold('edited', false);
    await edited.launched;
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['after', 'late']);
    expect(prompt.lookup('after')?.phase).toBe('pending');
    expect(prompt.lookup('late')?.phase).toBe('pending');
  });

  it('releases an edit hold when the held prompt leaves the queue, and on its own after the lapse', async () => {
    vi.useFakeTimers();
    try {
      const { prompt, loop } = harness({ manualTurnResult: true });
      await prompt.enqueue({ id: 'active', message: message('active') });
      await prompt.enqueue({ id: 'edited', message: message('edited') });
      const after = await prompt.enqueue({ id: 'after', message: message('after') });
      prompt.setEditHold('edited', true);
      prompt.abort('edited');
      loop.settleActive();
      await vi.advanceTimersByTimeAsync(0);
      await after.launched;

      const next = await prompt.enqueue({ id: 'next', message: message('next') });
      prompt.setEditHold('next', true);
      loop.settleActive();
      await vi.advanceTimersByTimeAsync(0);
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['next']);
      await vi.advanceTimersByTimeAsync(PROMPT_EDIT_HOLD_TTL_MS);
      await next.launched;
      expect(prompt.list().pending).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects an edit hold on a prompt that is not queued, and steer still bypasses a hold', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    expect(() => prompt.setEditHold('active', true)).toThrowError(
      expect.objectContaining({ code: ErrorCodes.PROMPT_NOT_FOUND }),
    );
    const held = await prompt.enqueue({ id: 'held', message: message('held') });
    prompt.setEditHold('held', true);
    loop.settleActive();
    await Promise.resolve();
    await prompt.steer(['held']);
    await held.launched;
    expect(prompt.list().pending).toEqual([]);
  });

  it('tracks concurrent owner-scoped edit holds independently without cross-owner clobbering', async () => {
    vi.useFakeTimers();
    try {
      const { prompt, loop } = harness({ manualTurnResult: true });
      await prompt.enqueue({ id: 'active', message: message('active') });
      const first = await prompt.enqueue({ id: 'first', message: message('first') });
      const second = await prompt.enqueue({ id: 'second', message: message('second') });
      prompt.setEditHold('first', true, 'owner-a');
      prompt.setEditHold('second', true, 'owner-b');

      loop.settleActive();
      await vi.advanceTimersByTimeAsync(0);
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['first', 'second']);

      prompt.setEditHold('first', false);
      await vi.advanceTimersByTimeAsync(0);
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['first', 'second']);

      prompt.setEditHold('first', false, 'owner-b');
      await vi.advanceTimersByTimeAsync(0);
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['first', 'second']);

      prompt.setEditHold('first', false, 'owner-a');
      await first.launched;
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['second']);

      loop.settleActive();
      await vi.advanceTimersByTimeAsync(0);
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['second']);

      prompt.setEditHold('second', false, 'owner-b');
      await second.launched;
      expect(prompt.list().pending).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a shared prompt held until every owner releases or its hold expires', async () => {
    vi.useFakeTimers();
    try {
      const { prompt, loop } = harness({ manualTurnResult: true });
      await prompt.enqueue({ id: 'active', message: message('active') });
      const shared = await prompt.enqueue({ id: 'shared', message: message('shared') });
      prompt.setEditHold('shared', true, 'owner-a');
      prompt.setEditHold('shared', true, 'owner-b');
      loop.settleActive();
      await vi.advanceTimersByTimeAsync(0);
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['shared']);

      prompt.setEditHold('shared', false, 'owner-a');
      await vi.advanceTimersByTimeAsync(0);
      expect(prompt.list().pending.map((item) => item.id)).toEqual(['shared']);

      await vi.advanceTimersByTimeAsync(PROMPT_EDIT_HOLD_TTL_MS);
      await shared.launched;
      expect(prompt.list().pending).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves queued prompts to an exact final index and publishes the resulting order', async () => {
    const { prompt, eventBus } = harness();
    const moved: Array<{ promptId: string; targetIndex: number; queuedPromptIds: string[] }> = [];
    eventBus.subscribe(PromptMoved, (event) => {
      moved.push({
        promptId: event.promptId,
        targetIndex: event.targetIndex,
        queuedPromptIds: event.queuedPromptIds,
      });
    });
    await prompt.enqueue({ id: 'active', message: message('active') });
    await prompt.enqueue({ id: 'a', message: message('a') });
    await prompt.enqueue({ id: 'b', message: message('b') });
    await prompt.enqueue({ id: 'c', message: message('c') });

    prompt.move('a', 2);
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['b', 'c', 'a']);
    expect(moved).toEqual([
      { promptId: 'a', targetIndex: 2, queuedPromptIds: ['b', 'c', 'a'] },
    ]);

    prompt.move('a', 0);
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(moved[1]).toEqual({
      promptId: 'a',
      targetIndex: 0,
      queuedPromptIds: ['a', 'b', 'c'],
    });
  });

  it('reorders scheduled prompts without changing durable origin, revision, content or delivery timing', async () => {
    const { prompt, states, eventBus } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    await prompt.enqueue({ id: 'ordinary', message: message('ordinary') });
    const origin = { kind: 'cron_job' as const, jobId: 'job-example', cron: '* * * * *', recurring: true, coalescedCount: 0, stale: false };
    await prompt.enqueue({ id: 'scheduled', message: { ...message('Scheduled message'), origin }, appendTiming: 'tasks_done' });
    prompt.replace('scheduled', [{ type: 'text', text: 'Scheduled message edited' }]);
    prompt.changeTiming('scheduled', 'subagents_done', 1);
    prompt.replace('scheduled', [{ type: 'text', text: 'Scheduled message final' }]);
    const before = structuredClone(states.get(promptQueueKey).entries.get('scheduled'));
    expect(before).toMatchObject({ revision: 3, appendTiming: 'subagents_done', message: { origin, content: [{ type: 'text', text: 'Scheduled message final' }] } });
    const submitted = vi.fn();
    const replaced = vi.fn();
    const moved = vi.fn();
    eventBus.subscribe(PromptSubmitted, submitted);
    eventBus.subscribe(PromptReplaced, replaced);
    eventBus.subscribe(PromptMoved, moved);

    prompt.move('scheduled', 0);

    expect(prompt.list().pending.map((item) => item.id)).toEqual(['scheduled', 'ordinary']);
    expect(states.get(promptQueueKey).order).toEqual(['scheduled', 'ordinary']);
    expect(states.get(promptQueueKey).entries.get('scheduled')).toEqual(before);
    expect(moved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ promptId: 'scheduled', targetIndex: 0, queuedPromptIds: ['scheduled', 'ordinary'] }));
    expect(submitted).not.toHaveBeenCalled();
    expect(replaced).not.toHaveBeenCalled();
  });

  it('rejects moving a running, missing, or out-of-range prompt without mutating the queue', async () => {
    const { prompt } = harness();
    await prompt.enqueue({ id: 'active', message: message('active') });
    await prompt.enqueue({ id: 'queued', message: message('queued') });
    const before = prompt.list();

    expect(() => prompt.move('active', 0)).toThrowError(
      expect.objectContaining({ code: ErrorCodes.PROMPT_NOT_FOUND }),
    );
    expect(() => prompt.move('missing', 0)).toThrowError(
      expect.objectContaining({ code: ErrorCodes.PROMPT_NOT_FOUND }),
    );
    expect(() => prompt.move('queued', 1)).toThrowError(
      expect.objectContaining({ code: ErrorCodes.REQUEST_INVALID }),
    );
    expect(prompt.list()).toEqual(before);
  });

  it('atomically replaces a queued prompt without changing identity, order, or terminal state', async () => {
    const { prompt, context, eventBus, loop } = harness({ manualTurnResult: true });
    const replaced: Array<{ promptId: string; content: ContentPart[] }> = [];
    const aborted: string[] = [];
    eventBus.subscribe(PromptReplaced, (event) => {
      replaced.push({ promptId: event.promptId, content: event.content });
    });
    eventBus.subscribe(PromptAborted, (event) => aborted.push(event.promptId));
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const attachment = {
      type: 'image_url',
      imageUrl: { url: 'https://example.test/queued.png' },
    } as const;
    const queued = await prompt.enqueue({
      id: 'queued',
      message: bundledMessage('review', 'old text', [attachment]),
    });
    await prompt.enqueue({ id: 'later', message: message('later') });
    const before = prompt.list().pending[0]!;

    const returned = prompt.replace('queued', [{ type: 'text', text: 'new text' }]);

    expect(returned).toBe(queued);
    expect(returned.state).toBe('pending');
    expect(returned.createdAt).toBe(before.createdAt);
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['queued', 'later']);
    expect(prompt.list().pending[0]?.message.content).toEqual([
      { type: 'text', text: '<skill>review</skill>' },
      { type: 'text', text: 'new text' },
      attachment,
    ]);
    expect(replaced).toEqual([
      { promptId: 'queued', content: [{ type: 'text', text: 'new text' }, attachment] },
    ]);
    expect(aborted).toEqual([]);

    loop.settleActive();
    await queued.launched;
    loop.drainNextBatch(context);
    loop.drainNextBatch(context);
    expect(context.get().find((entry) => entry.id === 'queued')?.content).toEqual([
      { type: 'text', text: '<skill>review</skill>' },
      { type: 'text', text: 'new text' },
      attachment,
    ]);
  });

  it('repairs a known bounded projection from the same prompt blob before launch', async () => {
    const { prompt, loop, setBlob } = harness({ manualTurnResult: true });
    const image = new Jimp({ width: 256, height: 256, color: 0x000000ff });
    let random = 0x9e3779b9;
    for (let i = 0; i < image.bitmap.data.length; i += 4) {
      random ^= (random << 13) >>> 0;
      random ^= random >>> 17;
      random ^= (random << 5) >>> 0;
      image.bitmap.data[i] = random & 0xff;
      image.bitmap.data[i + 1] = (random >>> 8) & 0xff;
      image.bitmap.data[i + 2] = (random >>> 16) & 0xff;
    }
    const bytes = Buffer.from(await image.getBuffer('image/png'));
    expect(bytes.length).toBeGreaterThan(1022);
    setBlob(bytes);
    const full = `data:image/png;base64,${bytes.toString('base64')}`;
    const hash = 'a'.repeat(64);
    const active = await prompt.enqueue({ id: 'active-image', message: message('active') });
    const queued = await prompt.enqueue({
      id: 'queued-bad-image',
      message: {
        role: 'user',
        content: [{ type: 'image_url', imageUrl: { url: `blobref:main/${hash}` } }],
        toolCalls: [],
      },
    });
    const bad = `data:image/png;base64,${bytes.toString('base64').slice(0, 1022)}`;
    prompt.replace('queued-bad-image', [{ type: 'image_url', imageUrl: { url: bad } }], true);

    expect(prompt.list().pending[0]?.message.content).toEqual([
      { type: 'image_url', imageUrl: { url: full } },
    ]);
    loop.settleActive();
    await queued.launched;
  });

  it('restores an old prompt.enqueued blob before retrying a replaced bad projection', async () => {
    const { prompt, dispatcher, loop, setBlob, states } = harness({ manualTurnResult: true });
    const image = new Jimp({ width: 256, height: 256, color: 0x000000ff });
    let random = 0xabcdef01;
    for (let i = 0; i < image.bitmap.data.length; i += 4) {
      random ^= (random << 13) >>> 0;
      random ^= random >>> 17;
      random ^= (random << 5) >>> 0;
      image.bitmap.data[i] = random & 0xff;
      image.bitmap.data[i + 1] = (random >>> 8) & 0xff;
      image.bitmap.data[i + 2] = (random >>> 16) & 0xff;
    }
    const bytes = Buffer.from(await image.getBuffer('image/png'));
    setBlob(bytes);
    const hash = 'd'.repeat(64);
    const full = `data:image/png;base64,${bytes.toString('base64')}`;
    const bad = `data:image/png;base64,${bytes.toString('base64').slice(0, 1022)}`;
    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'restored-bad',
      userMessageId: 'restored-bad',
      createdAt: new Date(0).toISOString(),
      message: { role: 'user', content: [{ type: 'image_url', imageUrl: { url: `blobref:main/${hash}` } }], toolCalls: [] },
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await dispatcher.dispatch(new PromptReplaced({
      promptId: 'restored-bad',
      content: [{ type: 'image_url', imageUrl: { url: bad } }],
      message: { role: 'user', content: [{ type: 'image_url', imageUrl: { url: bad } }], toolCalls: [] },
      revision: 1,
      replacedAt: new Date(0).toISOString(),
    }));
    expect((states.get(promptQueueKey).entries.get('restored-bad') as { originalMessage: ContextMessage }).originalMessage.content[0]).toMatchObject({ type: 'image_url', imageUrl: { url: `blobref:main/${hash}` } });
    await (prompt as unknown as { restorePendingQueue(): Promise<void> }).restorePendingQueue();
    const restored = (prompt as unknown as { pending: Array<{ message: ContextMessage; handle: { launched: Promise<unknown> } }> }).pending[0]!;
    prompt.resumeRecoveredQueue();
    await restored.handle.launched;
    expect(restored.message.content).toEqual([{ type: 'image_url', imageUrl: { url: full } }]);
    loop.settleActive();
  });

  it('rejects an ambiguous original attachment match without changing the queue', async () => {
    const { prompt, setBlob } = harness({ manualTurnResult: true });
    const image = new Jimp({ width: 256, height: 256, color: 0x000000ff });
    let random = 0x12345678;
    for (let i = 0; i < image.bitmap.data.length; i += 4) {
      random ^= (random << 13) >>> 0;
      random ^= random >>> 17;
      random ^= (random << 5) >>> 0;
      image.bitmap.data[i] = random & 0xff;
      image.bitmap.data[i + 1] = (random >>> 8) & 0xff;
      image.bitmap.data[i + 2] = (random >>> 16) & 0xff;
    }
    const bytes = Buffer.from(await image.getBuffer('image/png'));
    expect(bytes.length).toBeGreaterThan(1022);
    setBlob(bytes);
    const hash = 'c'.repeat(64);
    const active = await prompt.enqueue({ id: 'active-ambiguous', message: message('active') });
    const queued = await prompt.enqueue({
      id: 'ambiguous-image',
      message: {
        role: 'user',
        content: [
          { type: 'image_url', imageUrl: { url: `blobref:main/${hash}` } },
          { type: 'image_url', imageUrl: { url: `blobref:main/${hash}` } },
        ],
        toolCalls: [],
      },
    });
    const before = prompt.list().pending[0]!.message;
    const bad = `data:image/png;base64,${bytes.toString('base64').slice(0, 1022)}`;
    await expect(Promise.resolve().then(() => prompt.replace('ambiguous-image', [{ type: 'image_url', imageUrl: { url: bad } }], true))).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
    expect(prompt.list().pending[0]!.message).toBe(before);
    expect(active.id).toBe('active-ambiguous');
    expect(queued.id).toBe('ambiguous-image');
  });

  it('rejects a stable blob reference when the original bytes are unavailable', async () => {
    const { prompt, setBlob } = harness({ manualTurnResult: true });
    setBlob(undefined);
    await expect(prompt.enqueue({
      id: 'missing-image',
      message: { role: 'user', content: [{ type: 'image_url', imageUrl: { url: `blobref:main:${'b'.repeat(64)}` } }], toolCalls: [] },
    })).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
  });

  it('can explicitly remove every queued attachment while retaining bundled skill blocks', async () => {
    const { prompt, loop, context } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({
      id: 'queued', message: bundledMessage('review', 'old text', [
        { type: 'image_url', imageUrl: { url: 'https://example.test/queued.png' } },
      ]),
    });
    prompt.replace('queued', [{ type: 'text', text: 'updated without image' }], true);
    expect(prompt.list().pending[0]?.message.content).toEqual([
      { type: 'text', text: '<skill>review</skill>' },
      { type: 'text', text: 'updated without image' },
    ]);
    loop.settleActive();
    await queued.launched;
    loop.drainNextBatch(context);
    loop.drainNextBatch(context);
    expect(context.get().find((entry) => entry.id === 'queued')?.content).toEqual([
      { type: 'text', text: '<skill>review</skill>' },
      { type: 'text', text: 'updated without image' },
    ]);
  });

  it('rejects replacing running, missing, and completed prompts without mutating the queue', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    await prompt.enqueue({ id: 'queued', message: message('queued') });
    const before = prompt.list();

    expect(() => prompt.replace('active', [{ type: 'text', text: 'replacement' }])).toThrowError(
      expect.objectContaining({ code: ErrorCodes.PROMPT_NOT_FOUND }),
    );
    expect(() => prompt.replace('missing', [{ type: 'text', text: 'replacement' }])).toThrowError(
      expect.objectContaining({ code: ErrorCodes.PROMPT_NOT_FOUND }),
    );
    expect(prompt.list()).toEqual(before);

    prompt.abort('queued');
    loop.settleActive();
    await active.completion;
    expect(() => prompt.replace('active', [{ type: 'text', text: 'replacement' }])).toThrowError(
      expect.objectContaining({ code: ErrorCodes.PROMPT_NOT_FOUND }),
    );
    expect(prompt.list()).toEqual({ active: undefined, pending: [] });
  });

  it('enforces expectedRevision on replace at write time without mutating on mismatch', async () => {
    const { prompt } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    await prompt.enqueue({ id: 'queued', message: message('v0') });
    const rev0 = prompt.list().pending[0]!.revision ?? 0;

    const updated = prompt.replace('queued', [{ type: 'text', text: 'v1' }], false, rev0);
    expect(updated.revision).toBe(rev0 + 1);
    expect(() => prompt.replace('queued', [{ type: 'text', text: 'stale' }], false, rev0)).toThrowError(
      expect.objectContaining({
        code: ErrorCodes.REQUEST_INVALID,
        details: { expected_revision: rev0, current_revision: rev0 + 1 },
      }),
    );
    expect(prompt.list().pending[0]?.message.content).toEqual([{ type: 'text', text: 'v1' }]);
  });

  it.each([false, true])('keeps the original FIFO queue when immediate send overlaps turn-end drain: %s', async (concurrentDrain) => {
    const { prompt, loop, context, states, eventBus } = harness({ manualTurnResult: true });
    const started: string[] = [];
    const steered: string[] = [];
    eventBus.subscribe(PromptStarted, event => started.push(event.promptId));
    eventBus.subscribe(PromptSteered, event => steered.push(...event.promptIds));
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    loop.drainNextBatch(context);
    const content: ContentPart[] = [{ type: 'text', text: 'original with attachment' },
      { type: 'image_url', imageUrl: { url: 'https://example.test/original.png' } }];
    const original = await prompt.enqueue({ id: 'original-request', userMessageId: 'original-message', message: { ...message(''), content } });
    const second = await prompt.enqueue({ id: 'second-request', message: message('second') });
    const immediate = await prompt.enqueue({ id: 'immediate-request', userMessageId: 'immediate-message', message: message('now') });
    const gate = deferred<void>();
    const entered = deferred<void>();
    prompt.hooks.onBeforeSubmitPrompt.register('steer-boundary', async (ctx, next) => {
      if (ctx.isSteer) { entered.resolve(); await gate.promise; }
      await next();
    });
    const sending = prompt.steer([immediate.id]);
    const settledSend = sending.then(() => undefined, error => error);
    await entered.promise;
    if (concurrentDrain) {
      loop.settleActive();
      await original.launched;
      loop.drainNextBatch(context);
    }
    gate.resolve();
    const error = await settledSend;
    if (concurrentDrain) {
      expect(error).toMatchObject({ code: ErrorCodes.PROMPT_NOT_FOUND });
      expect(prompt.list().pending.map(item => item.id)).toEqual([second.id, immediate.id]);
      expect(second.state).toBe('pending');
      expect(steered).toEqual([]);
    } else {
      expect(error).toBeUndefined();
      expect(prompt.list().pending.map(item => item.id)).toEqual([original.id, second.id]);
      expect(states.get(promptQueueKey).order).toEqual([original.id, second.id]);
      expect(steered).toEqual([immediate.id]);
      loop.drainNextBatch(context);
      loop.settleActive();
      await original.launched;
      loop.drainNextBatch(context);
    }
    expect(original.message).toMatchObject({ id: 'original-message', content });
    loop.settleActive();
    await second.launched;
    loop.drainNextBatch(context);
    loop.settleActive();
    if (concurrentDrain) {
      await immediate.launched;
      loop.drainNextBatch(context);
      loop.settleActive();
    }
    await immediate.completion;
    await second.completion;
    expect(context.get().map(item => item.id)).toEqual(concurrentDrain
      ? ['active', 'original-message', 'second-request', 'immediate-message']
      : ['active', 'immediate-message', 'original-message', 'second-request']);
    expect(started).toEqual(concurrentDrain
      ? ['active', 'original-request', 'second-request', 'immediate-request']
      : ['active', 'original-request', 'second-request']);
    expect(prompt.list().pending).toEqual([]);
    expect(states.get(promptQueueKey).order).toEqual([]);
    await expect(prompt.steer([immediate.id])).rejects.toMatchObject({ code: ErrorCodes.PROMPT_NOT_FOUND });
    expect(context.get()).toHaveLength(4);
  });

  it.each(['deliver', 'cancel', 'ended', 'failed'] as const)('accepts native delivery before a held boundary and preserves original queue identities: %s', async outcome => {
    const { prompt, loop, context, eventBus } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    const turn = await active.launched;
    loop.drainNextBatch(context);
    const older = await prompt.enqueue({ id: 'older', message: message('older') });
    const content: ContentPart[] = [{ type: 'text', text: 'quoted note', presentation: { spans: [{ start: 0, end: 6, kind: 'quote' }] } },
      { type: 'image_url', imageUrl: { url: 'https://example.test/note.png' } }];
    const selected = await prompt.enqueue({ id: 'selected', userMessageId: 'logical-note', message: { ...message(''), content } });
    const boundary = deferred<void>();
    const hooks = vi.fn();
    const completions: unknown[] = [];
    eventBus.subscribe(PromptCompleted, event => completions.push(event));
    prompt.hooks.onBeforeSubmitPrompt.register('acceptance-fixture', async (ctx, next) => {
      hooks(ctx);
      if (ctx.isSteer && outcome === 'failed') throw new Error('example submit failure');
      await next();
    });
    const atBoundary = vi.spyOn(loop, 'atStepBoundary').mockImplementation(async run => {
      await boundary.promise;
      if (outcome === 'ended') throw new Error('Turn ended');
      await run(undefined);
    });
    expect(await prompt.acceptSteer([selected.id], turn!.id)).toEqual([selected]);
    expect(await prompt.acceptSteer([selected.id], turn!.id)).toEqual([selected]);
    await vi.waitFor(() => expect(atBoundary).toHaveBeenCalledTimes(1));
    expect(prompt.lookup(selected.id)).toMatchObject({ phase: 'pending', steerAccepted: true });
    expect(selected.state).toBe('pending');
    expect(hooks).not.toHaveBeenCalled();
    expect(prompt.list().pending.map(item => item.id)).toEqual(['older', 'selected']);
    if (outcome === 'cancel') expect(await prompt.abortQueued(selected.id)).toBe(true);
    if (outcome === 'ended') {
      loop.settleActive();
      await active.completion;
      expect(older.state).toBe('pending');
    }
    boundary.resolve();
    if (outcome === 'ended') {
      await selected.launched;
      expect(older.state).toBe('pending');
      loop.drainNextBatch(context);
      expect(context.get().filter(item => item.id === 'logical-note')).toHaveLength(1);
      loop.settleActive();
      await selected.completion;
      await older.launched;
      loop.settleActive();
    } else if (outcome === 'deliver') {
      await vi.waitFor(() => expect(selected.state).toBe('steered'));
      loop.drainNextBatch(context);
      expect(context.get().find(item => item.id === 'logical-note')?.content).toEqual(content);
      expect(hooks).toHaveBeenCalledTimes(1);
    } else if (outcome === 'failed') {
      expect((await selected.completion).state).toBe('failed');
      expect(completions).toContainEqual(expect.objectContaining({ promptId: selected.id, reason: 'failed', error: expect.objectContaining({ message: 'example submit failure' }) }));
    } else {
      await vi.waitFor(() => expect(selected.state).toBe('cancelled'));
      expect(hooks).not.toHaveBeenCalled();
      expect(context.get().some(item => item.id === 'logical-note')).toBe(false);
    }
    if (outcome !== 'ended') {
      expect(older.state).toBe('pending');
      prompt.abort(older.id);
      loop.settleActive();
    }
    await active.completion;
    await selected.completion;
  });

  it('delivers a steered prompt as a context message that keeps the prompt id', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const steers: SteerStepRequest[] = [];
    const enqueue = loop.enqueue.bind(loop);
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      if (request instanceof SteerStepRequest) steers.push(request);
      return enqueue(request, options);
    });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    await prompt.enqueue({ id: 'send-now', message: message('change direction') });
    await prompt.steer(['send-now']);
    expect(steers).toHaveLength(1);
    expect(steers[0]!.resolveContextMessages()).toEqual([
      expect.objectContaining({ id: 'send-now', content: [{ type: 'text', text: 'change direction' }] }),
    ]);
    loop.settleActive();
    await active.completion;
  });

  it('preserves a queued prompt execution binding across replacement', async () => {
    const { prompt, profile, loop } = harness({ manualTurnResult: true });
    const inputs: ContentPart[][] = [];
    const enqueue = loop.enqueue.bind(loop);
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      if (request instanceof PromptStepRequest) inputs.push([...request.turnSeed.input]);
      return enqueue(request, options);
    });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({
      id: 'queued',
      message: message('old text'),
      execution: { profile: 'A', model: 'replacement-model' },
    });

    prompt.replace('queued', [{ type: 'text', text: 'new text' }]);
    expect(profile.bind).not.toHaveBeenCalled();

    loop.settleActive();
    await queued.launched;
    expect(profile.bind).toHaveBeenCalledWith({
      profile: 'A',
      model: 'replacement-model',
      thinking: undefined,
      strictThinking: false,
    }, expect.any(Function));
    expect(profile.setModel).toHaveBeenCalledWith('replacement-model', expect.any(Function));
    expect(inputs[1]).toEqual([{ type: 'text', text: 'new text' }]);
  });

  it('syncs the goal objective of a queued goal-creation prompt when its message is replaced', async () => {
    const { prompt, goal, loop, states, eventBus } = harness({ manualTurnResult: true });
    goal.createGoal.mockImplementation(async ({ objective }) => {
      const snapshot = goalSnapshot(objective);
      goal.getGoal.mockReturnValue({ goal: snapshot });
      return snapshot;
    });
    const replaced: Array<{ promptId: string; execution?: unknown }> = [];
    eventBus.subscribe(PromptReplaced, (event) => {
      replaced.push({ promptId: event.promptId, execution: event.execution });
    });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({
      id: 'queued',
      message: message('start the goal'),
      execution: { goalObjective: 'old objective' },
    });

    prompt.replace('queued', [{ type: 'text', text: '  new objective  ' }]);

    expect(replaced).toEqual([
      { promptId: 'queued', execution: { goalObjective: 'new objective' } },
    ]);
    expect(
      (states.get(promptQueueKey).entries.get('queued') as { execution?: { goalObjective?: string } })
        .execution?.goalObjective,
    ).toBe('new objective');

    loop.settleActive();
    await queued.launched;
    expect(goal.createGoal).toHaveBeenCalledWith({ objective: 'new objective' });
  });

  it('leaves ordinary and already-bound queued executions unchanged when their message is replaced', async () => {
    const { prompt, goal, loop, states, eventBus } = harness({ manualTurnResult: true });
    const replaced: Array<{ promptId: string; execution?: unknown }> = [];
    eventBus.subscribe(PromptReplaced, (event) => {
      replaced.push({ promptId: event.promptId, execution: event.execution });
    });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    await prompt.enqueue({ id: 'ordinary', message: message('ordinary') });
    goal.getGoal.mockReturnValue({ goal: goalSnapshot('existing objective') });
    await prompt.enqueue({
      id: 'bound',
      message: message('bound'),
      execution: { goalObjective: 'existing objective', goalControl: 'pause' },
    });

    prompt.replace('ordinary', [{ type: 'text', text: 'edited ordinary' }]);
    prompt.replace('bound', [{ type: 'text', text: 'edited bound' }]);

    expect(replaced).toEqual([
      { promptId: 'ordinary', execution: undefined },
      { promptId: 'bound', execution: undefined },
    ]);
    const entries = states.get(promptQueueKey).entries;
    expect((entries.get('ordinary') as { execution?: unknown }).execution).toBeUndefined();
    expect(
      (entries.get('bound') as { execution?: { goalObjective?: string } }).execution?.goalObjective,
    ).toBe('existing objective');
    expect(goal.createGoal).not.toHaveBeenCalled();
    expect(loop.launches).toEqual([0]);
  });

  it.each([1, 3])('sends only the selected recovered prompt as a new turn from a %s-item held queue', async (count) => {
    const { prompt, loop, dispatcher, states, profile, setActiveTasks } = harness({ manualTurnResult: true });
    for (let index = 0; index < count; index++) {
      const id = `recovered-${index}`;
      await dispatcher.dispatch(new PromptEnqueued({
        schemaVersion: 1,
        promptId: id,
        userMessageId: id,
        createdAt: '2026-01-01T00:00:00.000Z',
        message: message(id),
        execution: { profile: `profile-${index}` },
        goalId: null,
        alreadyMaterialized: false,
        appendTiming: 'tasks_done',
        revision: 0,
        queueIndex: index,
      }));
    }
    await dispatcher.hooks.onDidRestore.run({});
    setActiveTasks([{ taskId: 'busy-child', description: 'agent', status: 'running', startedAt: 1, endedAt: null, kind: 'agent' }]);
    expect(prompt.list().hold).toBeUndefined();
    expect(prompt.hasActivePendingWork()).toBe(false);
    expect(loop.status().activeTurnId).toBeUndefined();
    const selectedId = `recovered-${count - 1}`;
    await expect(prompt.steer([selectedId, 'missing'])).rejects.toMatchObject({ code: ErrorCodes.PROMPT_NOT_FOUND });
    expect(loop.launches).toEqual([]);
    expect(prompt.hasActivePendingWork()).toBe(false);

    const [selected] = await prompt.steer([selectedId]);
    expect((await selected!.launched)?.id).toBe(0);
    expect(loop.launches).toEqual([0]);
    expect(profile.bind).toHaveBeenCalledWith(expect.objectContaining({ profile: `profile-${count - 1}` }), expect.any(Function));
    expect(prompt.list().active?.id).toBe(selectedId);
    expect(states.get(promptQueueKey).order).not.toContain(selectedId);
    expect(prompt.list().pending).toHaveLength(count - 1);
    expect(prompt.list().hold).toBeUndefined();

    loop.settleActive();
    await selected!.completion;
    expect(loop.launches).toEqual([0]);
    if (count > 1) {
      const fresh = await prompt.enqueue({ id: 'fresh', message: message('new message'), appendTiming: 'tasks_done' });
      expect(fresh.state).toBe('pending');
      setActiveTasks([]);
      prompt.resumeRecoveredQueue();
      await vi.waitFor(() => expect(loop.launches).toEqual([0, 1]));
      expect(prompt.list().active?.id).toBe('recovered-0');
    }
  });

  it('does not hold an empty restored queue with orphan prompt or control slots', async () => {
    const { prompt, loop, dispatcher, states, eventBus } = harness();
    const holds: unknown[] = [];
    eventBus.subscribe(PromptQueueHoldChanged, (event) => holds.push(event.hold));
    const queue = states.get(promptQueueKey);
    states.set(promptQueueKey, { ...queue, order: ['missing-prompt', '\u0000model-switch:missing-control'] });
    await dispatcher.hooks.onDidRestore.run({});
    expect(prompt.list().hold).toBeUndefined();
    expect(prompt.list().pending).toEqual([]);
    expect(holds).toEqual([]);
    const fresh = await prompt.enqueue({ id: 'fresh', message: message('Continue independently.') });
    await fresh.launched;
    expect(loop.launches).toEqual([0]);
  });

  it('rebuilds and releases the observable recovery hold from durable prompt state', async () => {
    const { prompt, goal, dispatcher, eventBus } = harness();
    const holds: Array<{ readonly reason: 'recovery'; readonly count: number } | null> = [];
    eventBus.subscribe(PromptQueueHoldChanged, (event) => holds.push(event.hold));
    goal.createGoal.mockImplementation(async ({ objective }) => {
      const snapshot = goalSnapshot(objective);
      goal.getGoal.mockReturnValue({ goal: snapshot });
      return snapshot;
    });
    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'recovered',
      userMessageId: 'recovered',
      createdAt: '2026-01-01T00:00:00.000Z',
      message: message('start the goal'),
      execution: { goalObjective: 'old objective' },
      goalId: null,
      alreadyMaterialized: true,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await dispatcher.dispatch(new PromptReplaced({
      promptId: 'recovered',
      content: [{ type: 'text', text: 'restored objective' }],
      message: message('restored objective'),
      execution: { goalObjective: 'restored objective' },
      revision: 1,
      replacedAt: '2026-01-01T00:00:01.000Z',
    }));

    await dispatcher.hooks.onDidRestore.run({});
    expect(prompt.list()).toMatchObject({
      active: undefined,
      pending: [{ id: 'recovered', revision: 1 }],
      hold: undefined,
    });
    expect(prompt.hasActivePendingWork()).toBe(false);
    expect(holds).toEqual([]);

    prompt.resumeRecoveredQueue();
    expect(prompt.list().hold).toBeUndefined();

    await vi.waitFor(() => {
      expect(goal.createGoal).toHaveBeenCalledWith({ objective: 'restored objective' });
    });
  });

  it('applies an explicit file execution only at the next user message launch', async () => {
    const { prompt, profile, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active-file', message: message('active') });
    await active.launched;
    const selection = { executor: 'native', profile_file: '/profiles/next.md' };
    const queued = await prompt.enqueue({ id: 'next-file', message: message('next'), execution: { execution: selection } });
    expect(profile.bind).not.toHaveBeenCalled();
    expect(queued.state).toBe('pending');
    loop.settleActive();
    await queued.launched;
    expect(profile.bind).toHaveBeenCalledWith({ execution: { ...selection, overrides: { permission_mode: undefined } }, model: undefined, thinking: undefined }, expect.any(Function));
    loop.settleActive();
    await queued.completion;
  });

  it('applies each queued execution binding only when its turn starts', async () => {
    const { prompt, profile, loop } = harness({ manualTurnResult: true });
    const turnBindings: ProfileData[] = [];
    const enqueue = loop.enqueue.bind(loop);
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      if (request instanceof PromptStepRequest) {
        turnBindings.push(structuredClone(profile.data()));
      }
      return enqueue(request, options);
    });

    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const first = await prompt.enqueue({
      id: 'q1',
      message: message('one'),
      execution: { profile: 'A' },
    });
    const second = await prompt.enqueue({
      id: 'q2',
      message: message('two'),
      execution: { profile: 'B' },
    });

    expect(profile.data()).toMatchObject(boundProfileData('initial'));
    expect(profile.bind).not.toHaveBeenCalled();
    expect(turnBindings).toEqual([expect.objectContaining(boundProfileData('initial'))]);

    loop.settleActive();
    await first.launched;
    expect(turnBindings[1]).toMatchObject({
      profileName: 'A',
      modelAlias: 'A-model',
      thinkingLevel: 'A-thinking',
      systemPrompt: 'A system prompt',
      activeToolNames: ['A-tool'],
      subagents: ['A-subagent'],
      spawnPolicy: { allowedModels: ['A-spawn-model'] },
    });
    expect(profile.data()).toMatchObject(turnBindings[1] as ProfileData);

    loop.settleActive();
    await second.launched;
    expect(turnBindings[2]).toMatchObject({
      profileName: 'B',
      modelAlias: 'B-model',
      thinkingLevel: 'B-thinking',
      systemPrompt: 'B system prompt',
      activeToolNames: ['B-tool'],
      subagents: ['B-subagent'],
      spawnPolicy: { allowedModels: ['B-spawn-model'] },
    });
    expect(profile.bind).toHaveBeenNthCalledWith(1, {
      profile: 'A',
      model: undefined,
      thinking: undefined,
      strictThinking: false,
    }, expect.any(Function));
    expect(profile.bind).toHaveBeenNthCalledWith(2, {
      profile: 'B',
      model: undefined,
      thinking: undefined,
      strictThinking: false,
    }, expect.any(Function));

    loop.settleActive();
    await second.completion;
  });

  it('applies deferred disabled tools after binding and before turn launch', async () => {
    const { prompt, profile, toolPolicy, loop } = harness();
    const enqueue = vi.spyOn(loop, 'enqueue');

    const handle = await prompt.enqueue({
      id: 'bootstrap',
      message: message('bootstrap'),
      execution: { profile: 'A' },
      deferredDisabledTools: ['Bash'],
    });
    await handle.launched;

    expect(toolPolicy.setSessionDisabledTools).toHaveBeenCalledWith(['Bash']);
    expect(profile.bind.mock.invocationCallOrder[0]).toBeLessThan(
      toolPolicy.setSessionDisabledTools.mock.invocationCallOrder[0] as number,
    );
    expect(toolPolicy.setSessionDisabledTools.mock.invocationCallOrder[0]).toBeLessThan(
      enqueue.mock.invocationCallOrder[0] as number,
    );
  });

  it('rejects a queued profile switch when the current profile is route-locked', async () => {
    const { prompt, profile, loop } = harness({ manualTurnResult: true });
    profile.data.mockReturnValue({
      ...boundProfileData('locked'),
      routeId: 'locked.route',
    });
    profile.bind.mockRejectedValue(
      new Error2(ErrorCodes.ROUTE_SWITCH_FORBIDDEN, 'route switch forbidden'),
    );
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({
      id: 'queued',
      message: message('queued'),
      execution: { profile: 'other' },
    });

    loop.settleActive();

    await expect(queued.completion).resolves.toMatchObject({ state: 'failed' });
    expect(profile.bind).toHaveBeenCalledWith({
      profile: 'other',
      model: undefined,
      thinking: undefined,
      strictThinking: false,
    }, expect.any(Function));
    expect(loop.launches).toEqual([0]);
  });

  it('keeps same-name profile selection idempotent when a queued prompt starts', async () => {
    const { prompt, profile, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({
      id: 'queued',
      message: message('queued'),
      execution: {
        profile: 'initial',
        model: 'override-model',
        thinking: 'override-thinking',
      },
    });

    loop.settleActive();
    await queued.launched;

    expect(profile.bind).not.toHaveBeenCalled();
    expect(profile.setModel).toHaveBeenCalledWith('override-model', expect.any(Function));
    expect(profile.setThinking).toHaveBeenCalledWith('override-thinking');
    expect(profile.data()).toMatchObject({
      profileName: 'initial',
      modelAlias: 'override-model',
      thinkingLevel: 'override-thinking',
    });
    loop.settleActive();
    await queued.completion;
  });

  it('deduplicates a peer origin already present in durable context', async () => {
    const { prompt, context, loop } = harness();
    context.append(peerMessage('peer-message-1', 'already delivered'));
    const enqueue = vi.spyOn(loop, 'enqueue');

    const handle = await prompt.enqueue({
      id: 'peer-message-1',
      message: peerMessage('peer-message-1', 'already delivered'),
    });

    expect(handle.state).toBe('completed');
    expect(enqueue).not.toHaveBeenCalled();
    await expect(handle.completion).resolves.toMatchObject({
      promptId: 'peer-message-1',
      state: 'completed',
    });
  });

  it('publishes prompt.queued only for prompts that cannot launch immediately', async () => {
    const { prompt, eventBus } = harness();
    const queued: Array<{ promptId: string; queueLength: number }> = [];
    eventBus.subscribe(PromptQueued, (e) => {
      queued.push({ promptId: e.promptId, queueLength: e.queueLength });
    });

    await prompt.enqueue({ id: 'active', message: message('active') });
    expect(queued).toEqual([]);

    await prompt.enqueue({ id: 'waiting', message: message('waiting') });
    expect(queued).toEqual([{ promptId: 'waiting', queueLength: 1 }]);
  });

  it('publishes prompt.submitted for every user prompt and prompt.started on launch', async () => {
    const { prompt, eventBus } = harness();
    const submitted: Array<{ promptId: string; userMessageId: string; status: string; content: ContentPart[] }> = [];
    const started: string[] = [];
    eventBus.subscribe(PromptSubmitted, (e) => {
      submitted.push({ promptId: e.promptId, userMessageId: e.userMessageId, status: e.status, content: e.content });
    });
    eventBus.subscribe(PromptStarted, (e) => {
      started.push(e.promptId);
    });

    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    expect(submitted).toEqual([
      { promptId: 'active', userMessageId: 'active', status: 'running', content: [{ type: 'text', text: 'active' }] },
    ]);
    await active.launched;
    expect(started).toEqual(['active']);

    await prompt.enqueue({ id: 'waiting', message: message('waiting') });
    expect(submitted).toEqual([
      { promptId: 'active', userMessageId: 'active', status: 'running', content: [{ type: 'text', text: 'active' }] },
      { promptId: 'waiting', userMessageId: 'waiting', status: 'queued', content: [{ type: 'text', text: 'waiting' }] },
    ]);
    expect(started).toEqual(['active']);
  });

  it('suppresses lifecycle events for non-user-origin prompts', async () => {
    const { prompt, eventBus, loop, states } = harness({ manualTurnResult: true });
    const submitted: string[] = [];
    const started: string[] = [];
    const completed: string[] = [];
    const aborted: string[] = [];
    eventBus.subscribe(PromptSubmitted, (e) => submitted.push(e.promptId));
    eventBus.subscribe(PromptStarted, (e) => started.push(e.promptId));
    eventBus.subscribe(PromptCompleted, (e) => completed.push(e.promptId));
    eventBus.subscribe(PromptAborted, (e) => aborted.push(e.promptId));

    const cronMessage = (text: string) => ({
      role: 'user' as const,
      content: [{ type: 'text' as const, text }],
      toolCalls: [],
      origin: {
        kind: 'cron_job' as const,
        jobId: 'j1',
        cron: '* * * * *',
        recurring: true,
        coalescedCount: 0,
        stale: false,
      },
    });

    const active = await prompt.enqueue({ id: 'cron-active', message: cronMessage('run') });
    await active.launched;
    const queued = await prompt.enqueue({ id: 'cron-queued', message: cronMessage('later') });
    expect(prompt.abort(queued.id)).toBe(true);
    expect(states.get(promptQueueKey).entries.has('cron-queued')).toBe(false);
    loop.settleActive();
    await active.completion;

    expect(submitted).toEqual([]);
    expect(started).toEqual([]);
    expect(completed).toEqual([]);
    expect(aborted).toEqual([]);

    const user = await prompt.enqueue({ id: 'user-1', message: message('hi') });
    await user.launched;
    loop.settleActive();
    await user.completion;
    expect(submitted).toEqual(['user-1']);
    expect(started).toEqual(['user-1']);
    expect(completed).toEqual(['user-1']);
    expect(aborted).toEqual([]);
  });

  it('atomically rejects steer when any id is not pending', async () => {
    const { prompt } = harness();
    await prompt.enqueue({ message: message('active') });
    const queued = await prompt.enqueue({ message: message('one') });
    await expect(prompt.steer([queued.id, 'missing'])).rejects.toMatchObject({ code: 'prompt.not_found' });
    expect(prompt.list().pending.map((item) => item.id)).toEqual([queued.id]);
  });

  it('keeps a bound prompt queued while steering an ordinary prompt without rebinding the active turn', async () => {
    const { prompt, profile, toolPolicy, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    await active.launched;
    const bound = await prompt.enqueue({
      id: 'bound',
      message: message('bound'),
      execution: {
        profile: 'A',
        model: 'bound-model',
        thinking: 'bound-thinking',
      },
      deferredDisabledTools: ['Bash'],
    });
    const ordinary = await prompt.enqueue({ id: 'ordinary', message: message('ordinary') });
    const later = await prompt.enqueue({
      id: 'later',
      message: message('later'),
      execution: {
        profile: 'B',
        model: 'later-model',
        thinking: 'later-thinking',
      },
      deferredDisabledTools: ['Write'],
    });
    const activeBinding = structuredClone(profile.data());

    await expect(prompt.steer([ordinary.id, bound.id])).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['bound', 'ordinary', 'later']);
    const handles = await prompt.steer([ordinary.id]);

    expect(handles).toEqual([ordinary]);
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['bound', 'later']);
    expect(profile.bind).not.toHaveBeenCalled();
    expect(profile.setModel).not.toHaveBeenCalled();
    expect(profile.setThinking).not.toHaveBeenCalled();
    expect(profile.data()).toEqual(activeBinding);
    expect(toolPolicy.setSessionDisabledTools).not.toHaveBeenCalled();

    prompt.abort(bound.id);
    loop.settleActive();
    await later.launched;
    expect(profile.bind).toHaveBeenCalledWith({
      profile: 'B',
      model: 'later-model',
      thinking: 'later-thinking',
      strictThinking: true,
    }, expect.any(Function));
    expect(profile.setModel).toHaveBeenCalledWith('later-model', expect.any(Function));
    expect(toolPolicy.setSessionDisabledTools).toHaveBeenCalledExactlyOnceWith(['Write']);
  });

  it('serializes concurrent idle admissions without holding admission behind model launch', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const hooks: ContextMessage[] = [];
    prompt.hooks.onBeforeSubmitPrompt.register('queue-count', async (ctx, next) => { hooks.push(ctx.promptMessage); await next(); });
    const [one, two] = await Promise.all([
      prompt.enqueue({ id: 'idle-one', message: message('one') }),
      prompt.enqueue({ id: 'idle-two', message: message('two') }),
    ]);
    await one.launched;
    expect(two.state).toBe('pending');
    expect(loop.launches).toEqual([0]);
    expect(hooks).toHaveLength(1);
    loop.drainNextBatch(context);
    expect(context.get()).toEqual([one.message]);
    loop.settleActive();
    await two.launched;
    expect(loop.launches).toEqual([0, 1]);
    expect(hooks).toHaveLength(2);
    loop.drainNextBatch(context);
    expect(context.get()).toEqual([one.message, two.message]);
    loop.settleActive();
    await Promise.all([one.completion, two.completion]);
  });

  it('submits one hook for a steer batch while retaining every original message and receipt', async () => {
    const { prompt, context, loop, eventBus } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    loop.drainNextBatch(context);
    const one = await prompt.enqueue({ id: 'request-one', userMessageId: 'message-one', message: message('one') });
    const attachment: ContentPart = { type: 'image_url', imageUrl: { url: 'https://example.test/two.png' } };
    const two = await prompt.enqueue({ id: 'request-two', userMessageId: 'message-two', message: { ...message('two'), content: [...message('two').content, attachment] } });
    const hooks: ContextMessage[] = [];
    prompt.hooks.onBeforeSubmitPrompt.register('batch-count', async (ctx, next) => { hooks.push(ctx.promptMessage); await next(); });
    const outcomes: string[] = [];
    eventBus.subscribe(PromptOutcomeCommitted, event => outcomes.push(event.terminal.promptId));
    await prompt.steer([two.id, one.id]);
    loop.drainNextBatch(context);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.content).toEqual([...one.message.content, ...two.message.content]);
    expect(context.get().slice(-2)).toEqual([one.message, two.message]);
    expect(prompt.lookup(one.id)).toMatchObject({ phase: 'launched', turnId: 0 });
    expect(prompt.lookup(two.id)).toMatchObject({ phase: 'launched', turnId: 0 });
    loop.settleActive();
    await Promise.all([one.completion, two.completion]);
    await vi.waitFor(() => { expect(outcomes).toEqual(expect.arrayContaining([one.id, two.id])); });
  });

  it('coalesces separate steer calls at one boundary and closes the batch before the next boundary', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    loop.drainNextBatch(context);
    const one = await prompt.enqueue({ id: 'one', message: message('one') });
    const two = await prompt.enqueue({ id: 'two', message: message('two') });
    const boundary = deferred<void>();
    const entered = deferred<void>();
    vi.spyOn(loop, 'atStepBoundary').mockImplementation(async run => { entered.resolve(); await boundary.promise; await run(undefined); });
    const hooks: string[] = [];
    prompt.hooks.onBeforeSubmitPrompt.register('batch-count', async (ctx, next) => { hooks.push(turnPromptText(ctx.promptMessage.content, ctx.promptMessage.origin) ?? ''); await next(); });
    const first = prompt.steer([one.id]);
    const second = prompt.steer([two.id]);
    await entered.promise;
    boundary.resolve();
    await Promise.all([first, second]);
    expect(hooks).toEqual(['onetwo']);
    expect(loop.atStepBoundary).toHaveBeenCalledTimes(1);
    loop.drainNextBatch(context);
    const three = await prompt.enqueue({ id: 'three', message: message('three') });
    await prompt.steer([three.id]);
    expect(hooks).toEqual(['onetwo', 'three']);
  });

  it('accepts three separate native Send now clicks FIFO at the next step boundary', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    loop.drainNextBatch(context);
    const turnId = (await active.launched)!.id;
    const one = await prompt.enqueue({ id: 'one', message: message('one') });
    const two = await prompt.enqueue({ id: 'two', message: message('two') });
    const three = await prompt.enqueue({ id: 'three', message: message('three') });
    const boundary = deferred<void>();
    const entered = deferred<void>();
    vi.spyOn(loop, 'atStepBoundary').mockImplementation(async run => { entered.resolve(); await boundary.promise; await run(undefined); });
    const hooks: string[] = [];
    prompt.hooks.onBeforeSubmitPrompt.register('batch-count', async (ctx, next) => { hooks.push(turnPromptText(ctx.promptMessage.content, ctx.promptMessage.origin) ?? ''); await next(); });
    await prompt.acceptSteer([three.id], turnId);
    await entered.promise;
    await prompt.acceptSteer([one.id], turnId);
    await prompt.acceptSteer([two.id], turnId);
    boundary.resolve();
    await Promise.all([one.launched, two.launched, three.launched]);
    expect(loop.atStepBoundary).toHaveBeenCalledTimes(1);
    expect(hooks).toEqual(['threeonetwo']);
    loop.drainNextBatch(context);
    expect(context.get().slice(-3)).toEqual([three.message, one.message, two.message]);
  });

  it('cancels one scheduled steer call without stranding another call at the shared boundary', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    loop.drainNextBatch(context);
    const one = await prompt.enqueue({ id: 'cancelled-steer', message: message('cancelled correction') });
    const two = await prompt.enqueue({ id: 'surviving-steer', message: message('surviving correction') });
    const boundary = deferred<void>();
    const entered = deferred<void>();
    vi.spyOn(loop, 'atStepBoundary').mockImplementation(async run => { entered.resolve(); await boundary.promise; await run(undefined); });
    const hooks: ContextMessage[] = [];
    prompt.hooks.onBeforeSubmitPrompt.register('batch-count', async (ctx, next) => { hooks.push(ctx.promptMessage); await next(); });
    const first = prompt.steer([one.id]);
    const cancelled = expect(first).rejects.toMatchObject({ code: ErrorCodes.PROMPT_NOT_FOUND });
    const second = prompt.steer([two.id]);
    await entered.promise;
    expect(prompt.abort(one.id)).toBe(true);
    boundary.resolve();
    await cancelled;
    expect(await second).toEqual([two]);
    loop.drainNextBatch(context);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.content).toEqual(two.message.content);
    expect(context.get().at(-1)).toEqual(two.message);
    expect((await one.completion).state).toBe('cancelled');
  });

  it('launches ready queued user prompts separately without swallowing cancelled or differently bound prompts', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active', message: message('active') });
    loop.drainNextBatch(context);
    const one = await prompt.enqueue({ id: 'one', message: message('one') });
    const cancelled = await prompt.enqueue({ id: 'cancelled', message: message('cancelled') });
    const two = await prompt.enqueue({ id: 'two', message: message('two') });
    const bound = await prompt.enqueue({ id: 'bound', message: message('bound'), execution: { model: 'other-model' } });
    prompt.abort(cancelled.id);
    const hooks: ContextMessage[] = [];
    prompt.hooks.onBeforeSubmitPrompt.register('queue-count', async (ctx, next) => { hooks.push(ctx.promptMessage); await next(); });
    loop.settleActive();
    const firstTurn = await one.launched;
    expect(two.state).toBe('pending');
    expect(bound.state).toBe('pending');
    expect(hooks).toHaveLength(1);
    loop.drainNextBatch(context);
    expect(context.get().at(-1)).toEqual(one.message);
    expect(context.get()).not.toContainEqual(two.message);
    loop.settleActive();
    expect(await two.launched).not.toBe(firstTurn);
    loop.drainNextBatch(context);
    expect(context.get().at(-1)).toEqual(two.message);
    expect(bound.state).toBe('pending');
    loop.settleActive();
    await bound.launched;
    expect(hooks).toHaveLength(3);
    expect((await cancelled.completion).state).toBe('cancelled');
  });

  it('removes an uncommitted queue head while preserving subsequent separate turns', async () => {
    const { prompt, context, loop, dispatcher } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'before-batch', message: message('active') });
    loop.drainNextBatch(context);
    const first = await prompt.enqueue({ id: 'batch-first', message: message('first') });
    const second = await prompt.enqueue({ id: 'batch-second', message: message('second') });
    const third = await prompt.enqueue({ id: 'batch-third', message: message('third') });
    const preparing = deferred<void>();
    const proceed = deferred<void>();
    prompt.hooks.onBeforeSubmitPrompt.register('pause-batch', async (ctx, next) => {
      if (turnPromptText(ctx.promptMessage.content, ctx.promptMessage.origin)?.includes('first')) {
        preparing.resolve();
        await proceed.promise;
      }
      await next();
    });
    loop.settleActive();
    await preparing.promise;
    expect(prompt.lookup(first.id)?.phase).toBe('pending');
    expect(prompt.list().launching?.id).toBe(first.id);
    expect(prompt.list().pending.map((item) => item.id)).toEqual([second.id, third.id]);
    const removed = await prompt.abortQueued(first.id);
    proceed.resolve();
    expect(removed).toBe(true);
    expect((await first.completion).state).toBe('cancelled');
    const secondTurn = await second.launched;
    expect(third.state).toBe('pending');
    await dispatcher.flush();
    expect(prompt.lookup(first.id)?.terminal?.state).toBe('cancelled');
    expect(prompt.list().active?.id).toBe(second.id);
    expect(prompt.list().pending.map((item) => item.id)).toEqual([third.id]);
    loop.drainNextBatch(context);
    expect(context.get().at(-1)).toEqual(second.message);
    expect(context.get()).not.toContainEqual(first.message);
    expect(context.get()).not.toContainEqual(third.message);
    loop.settleActive();
    await second.completion;
    expect(await third.launched).not.toBe(secondTurn);
    loop.drainNextBatch(context);
    expect(context.get().at(-1)).toEqual(third.message);
    loop.settleActive();
    await third.completion;
  });

  it('removing the next queued message after the first launch commit cannot abort the first request', async () => {
    const { prompt, context, loop, dispatcher } = harness({ manualTurnResult: true });
    await prompt.enqueue({ id: 'active-before-batch', message: message('active') });
    loop.drainNextBatch(context);
    const first = await prompt.enqueue({ id: 'batch-first', message: message('first') });
    const second = await prompt.enqueue({ id: 'batch-second', message: message('second') });
    const firstCommitted = deferred<void>();
    const continueBatch = deferred<void>();
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    vi.spyOn(dispatcher, 'dispatch').mockImplementation(async (event) => {
      await dispatch(event);
      if (event instanceof PromptLaunchCommitted && event.promptId === first.id) {
        firstCommitted.resolve();
        await continueBatch.promise;
      }
    });
    loop.settleActive();
    await firstCommitted.promise;
    expect(prompt.lookup(first.id)?.phase).toBe('launched');
    expect(prompt.lookup(second.id)?.phase).toBe('pending');
    expect(prompt.list().pending.some((item) => item.id === second.id)).toBe(true);
    expect(await prompt.abortQueued(first.id)).toBe(false);
    expect(await prompt.abortQueued(second.id)).toBe(true);
    continueBatch.resolve();
    await first.launched;
    expect((await second.completion).state).toBe('cancelled');
    await dispatcher.flush();
    expect(prompt.lookup(second.id)?.terminal?.state).toBe('cancelled');
    expect(prompt.list().pending.some((item) => item.id === second.id)).toBe(false);
    expect(prompt.list().active?.id).toBe(first.id);
    loop.drainNextBatch(context);
    expect(context.get().at(-1)).toEqual(first.message);
    expect(context.get()).not.toContainEqual(second.message);
    loop.settleActive();
    await first.completion;
  });

  it('steers selected prompts in FIFO order', async () => {
    const { prompt, context, loop } = harness();
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const one = await prompt.enqueue({ message: message('one') });
    const two = await prompt.enqueue({ message: message('two') });
    const handles = await prompt.steer([two.id, one.id]);
    expect(handles.map((item) => item.id)).toEqual([one.id, two.id]);
    loop.drainNextBatch(context);
  });

  it('aborts pending prompts and marks the durable event as before-start', async () => {
    const { prompt, eventBus } = harness();
    const aborted: Array<{ promptId: string; beforeStart?: boolean }> = [];
    eventBus.subscribe(PromptAborted, (event) => {
      aborted.push({ promptId: event.promptId, beforeStart: event.beforeStart });
    });
    await prompt.enqueue({ message: message('active') });
    const handle = await prompt.enqueue({ message: message('queued') });
    expect(prompt.abort(handle.id)).toBe(true);
    await expect(handle.completion).resolves.toMatchObject({ state: 'cancelled' });
    expect(prompt.list().pending).toEqual([]);
    expect(aborted).toEqual([{ promptId: handle.id, beforeStart: true }]);
  });

  it('never cancels the executing turn when a queued-only removal races with a steer', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({ message: message('queued') });
    expect(await prompt.abortQueued(queued.id)).toBe(true);
    expect(await prompt.abortQueued(queued.id)).toBe(false);
    expect(prompt.list().active?.id).toBe(active.id);
    const later = await prompt.enqueue({ message: message('later') });
    expect((await prompt.steer([later.id]))[0]?.state).toBe('steered');
    expect(await prompt.abortQueued(later.id)).toBe(false);
    expect(prompt.list().active?.id).toBe(active.id);
    loop.settleActive();
  });

  it('keeps injections outside the prompt queue', async () => {
    const { prompt } = harness();
    await prompt.inject({ ...message('system'), origin: { kind: 'injection', variant: 'test' } });
    expect(prompt.list()).toEqual({ active: undefined, pending: [] });
  });

  it('settles blocked prompts', async () => {
    const { prompt } = harness();
    prompt.hooks.onBeforeSubmitPrompt.register('block', async (ctx, next) => {
      ctx.block = true;
      ctx.appendMessage!({
        role: 'assistant',
        content: [{ type: 'text', text: '<hook_result hook_event="UserPromptSubmit">\nBlocked by UserPromptSubmit hook (timed out)\n</hook_result>' }],
        toolCalls: [],
        origin: { kind: 'hook_result', event: 'UserPromptSubmit', blocked: true },
      });
      await next();
    });
    const handle = await prompt.enqueue({ message: message('blocked') });
    await expect(handle.completion).resolves.toMatchObject({ state: 'blocked' });
    expect(handle.error).toMatchObject({
      code: ErrorCodes.REQUEST_INVALID,
      message: 'Blocked by UserPromptSubmit hook (timed out)',
    });
  });

  it('keeps blocked Send now feedback out of the in-flight context until the owned boundary and never appends the blocked steer message to context', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    loop.drainNextBatch(context);
    const queued = await prompt.enqueue({ message: message('blocked correction') });
    const later = await prompt.enqueue({ message: message('later queued') });
    const feedback = { ...message('Blocked feedback'), role: 'assistant' as const, origin: { kind: 'hook_result' as const, event: 'UserPromptSubmit' as const, blocked: true } };
    prompt.hooks.onBeforeSubmitPrompt.register('block-steer', async (ctx, next) => { if (ctx.isSteer) { ctx.block = true; ctx.appendMessage!(feedback); } await next(); });
    let boundary: (() => Promise<void>) | undefined;
    vi.spyOn(loop, 'atStepBoundary').mockImplementation((run) => { boundary = () => run(undefined); return Promise.resolve(); });
    const steering = prompt.steer([queued.id]);
    await vi.waitFor(() => { expect(boundary).toBeDefined(); });
    expect(queued.state).toBe('pending');
    expect(context.get()).not.toContainEqual(feedback);
    expect(loop.queue.pendingKinds()).not.toContain('steer');
    await boundary!();
    await steering;
    expect((await queued.completion).state).toBe('blocked');
    expect(queued.error).toMatchObject({
      code: ErrorCodes.REQUEST_INVALID,
      message: 'Blocked feedback',
    });
    expect(prompt.list().pending.map((item) => item.id)).toEqual([later.id]);
    expect(context.get()).toContainEqual(feedback);
    expect(context.get().some((entry) => entry.content.some((part) => part.type === 'text' && part.text === 'blocked correction'))).toBe(false);
  });

  it('drops collected Send now output when cancelled before materialization', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    loop.drainNextBatch(context);
    const queued = await prompt.enqueue({ message: message('correction') });
    const feedback = { ...message('Steer guidance'), origin: { kind: 'injection' as const, variant: 'test-steer', ownerPromptId: queued.id } };
    prompt.hooks.onBeforeSubmitPrompt.register('collect-steer', async (ctx, next) => { if (ctx.isSteer) ctx.appendMessage!(feedback); await next(); });
    await prompt.steer([queued.id]);
    const request = loop.queue.takeNextBatch()!;
    request.driver.abort();
    for (const merged of request.merged) merged.abort();
    expect(context.get()).not.toContainEqual(feedback);
    expect(context.get().some((item) => item.content.some((part) => part.type === 'text' && part.text === 'correction'))).toBe(false);
  });

  it('does not write a hook-blocked user prompt or its compression captions into model context', async () => {
    const { prompt, context } = harness();
    prompt.hooks.onBeforeSubmitPrompt.register('block', async (ctx, next) => { ctx.block = true; await next(); });
    const caption = '<system>Image compressed to fit model limits: 800x600</system>';
    const text = `${caption}look at this`;
    const messageWithCaption: ContextMessage = {
      ...message(text),
      content: [{ type: 'text', text, presentation: {
        spans: [{ start: 0, end: caption.length, kind: 'image_compression' }],
      } }],
    };
    const handle = await prompt.enqueue({ id: 'prompt-caption', message: messageWithCaption });
    await expect(handle.completion).resolves.toMatchObject({ state: 'blocked' });

    expect(handle.message.content).toEqual(messageWithCaption.content);
    expect(context.get()).toEqual([]);
  });

  it('delivers Marked compression captions right after their host message when allowed by hooks', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const caption = '<system>Image compressed to fit model limits: 800x600</system>';
    const text = `${caption}look at this`;
    const messageWithCaption: ContextMessage = {
      ...message(text),
      content: [{ type: 'text', text, presentation: {
        spans: [{ start: 0, end: caption.length, kind: 'image_compression' }],
      } }],
    };
    const handle = await prompt.enqueue({ id: 'prompt-caption-allowed', message: messageWithCaption });
    await handle.launched;
    loop.drainNextBatch(context);

    expect(handle.message.content).toEqual(messageWithCaption.content);
    const history = context.get();
    expect(history).toHaveLength(2);
    expect(history[0]?.origin).toEqual({
      kind: 'injection',
      variant: 'image_compression',
      ownerPromptId: 'prompt-caption-allowed',
    });
    expect(history[1]?.origin).toEqual({ kind: 'user' });
    expect(history[1]?.content).toEqual([{ type: 'text', text: 'look at this', presentation: undefined }]);
    const captionPart = history[0]?.content[0];
    expect(captionPart?.type).toBe('text');
    expect((captionPart as { text: string }).text).toContain(
      'Image compressed to fit model limits: 800x600',
    );
  });

  it('leaves an unmarked caption-shaped user prompt untouched when allowed by hooks', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const text = '<system>Image compressed to fit model limits: 800x600</system>keep this literal';
    const handle = await prompt.enqueue({ id: 'prompt-literal-caption', message: message(text) });
    await handle.launched;
    loop.drainNextBatch(context);

    expect(context.get()).toEqual([expect.objectContaining({
      origin: { kind: 'user' },
      content: [{ type: 'text', text }],
    })]);
  });

  it('settles the prompt as failed when the loop throws on launch', async () => {
    const { prompt, loop } = harness();
    vi.spyOn(loop, 'enqueue').mockImplementation(() => {
      throw new Error2(ErrorCodes.TURN_AGENT_BUSY, 'Cannot launch a new turn while another turn is active');
    });
    const handle = await prompt.enqueue({ id: 'prompt-x', message: message('hello') });
    expect(handle.state).toBe('failed');
    await expect(handle.launched).resolves.toBeUndefined();
    await expect(handle.completion).resolves.toMatchObject({
      state: 'failed',
      result: { type: 'failed', steps: 0, error: { code: ErrorCodes.TURN_AGENT_BUSY } },
    });
    expect(prompt.list()).toEqual({ active: undefined, pending: [] });
  });

  it('lets a Kimi-bound prompt keep a HEIC image the baseline gate would drop', async () => {
    const { prompt, context, loop, setProviderType } = harness();
    setProviderType('kimi');
    const heicUrl = `data:image/heic;base64,${Buffer.from([1, 2, 3]).toString('base64')}`;
    const handle = await prompt.enqueue({
      id: 'prompt-heic',
      message: {
        role: 'user',
        content: [{ type: 'image_url', imageUrl: { url: heicUrl } }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    });
    await handle.launched;
    loop.drainNextBatch(context);

    const parts = context.get()[0]!.content;
    expect(parts).toEqual([{ type: 'image_url', imageUrl: { url: heicUrl } }]);
  });

  it('preserves an unsupported prompt image for request-time preparation', async () => {
    const { prompt, context, loop } = harness();
    const avifUrl = `data:image/avif;base64,${Buffer.from([1, 2, 3]).toString('base64')}`;
    const handle = await prompt.enqueue({
      id: 'prompt-img',
      message: {
        role: 'user',
        content: [{ type: 'image_url', imageUrl: { url: avifUrl } }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    });
    await handle.launched;
    loop.drainNextBatch(context);

    const appended = context.get();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.content).toEqual([
      { type: 'image_url', imageUrl: { url: avifUrl } },
    ]);
  });

  it('preserves steered prompt images for request-time preparation', async () => {
    const { prompt, context, loop } = harness();
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const avifUrl = `data:image/avif;base64,${Buffer.from([4, 5, 6]).toString('base64')}`;
    const queued = await prompt.enqueue({
      id: 'prompt-steer-img',
      message: {
        role: 'user',
        content: [{ type: 'image_url', imageUrl: { url: avifUrl } }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    });
    await prompt.steer([queued.id]);
    loop.drainNextBatch(context);

    const appended = context.get();
    const parts = appended.flatMap((entry) => entry.content);
    expect(parts).toContainEqual({ type: 'image_url', imageUrl: { url: avifUrl } });
  });

  it('materializes daemon-ref media at steer intake', async () => {
    const { prompt, intake } = harness();
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({
      id: 'prompt-steer-daemon',
      message: {
        role: 'user',
        content: [{ type: 'image_url', imageUrl: { url: 'kimi-file://file_1' } }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    });

    await prompt.steer([queued.id]);

    expect(intake.get).toHaveBeenCalledWith('file_1');
    expect(intake.materialize).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: 'file_1', name: 'pic.png' }),
    );
  });

  it('publishes each record’s user parts when steering bundled prompts', async () => {
    const { prompt, eventBus } = harness();
    const steered: ContentPart[][] = [];
    eventBus.subscribe(PromptSteered, (event) => steered.push(event.content));
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const one = await prompt.enqueue({ message: bundledMessage('review', 'first user text') });
    const two = await prompt.enqueue({ message: bundledMessage('security', 'second user text') });

    await prompt.steer([one.id, two.id]);

    expect(steered).toHaveLength(1);
    expect(steered[0]).toEqual([
      { type: 'text', text: 'first user text' },
      { type: 'text', text: 'second user text' },
    ]);
  });

  it('restores failed steers to their original queue positions', async () => {
    const { prompt, loop } = harness();
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    await prompt.enqueue({ id: 'a', message: message('a') });
    await prompt.enqueue({ id: 'b', message: message('b') });
    await prompt.enqueue({ id: 'c', message: message('c') });
    vi.spyOn(loop, 'enqueue').mockImplementation(() => {
      throw new Error('boom');
    });

    await expect(prompt.steer(['b'])).rejects.toMatchObject({ code: 'prompt.not_found' });

    expect(prompt.list().pending.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('publishes only caller parts when a bundled prompt queues', async () => {
    const { prompt, eventBus } = harness();
    const queued: Array<{ promptId: string; content: ContentPart[] }> = [];
    eventBus.subscribe(PromptQueued, (event) => {
      queued.push({ promptId: event.promptId, content: event.content });
    });
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;

    await prompt.enqueue({ id: 'bundled', message: bundledMessage('review', 'user text') });

    expect(queued).toEqual([
      { promptId: 'bundled', content: [{ type: 'text', text: 'user text' }] },
    ]);
  });

  it('rejects the whole steer when a selected prompt is aborted during intake', async () => {
    const { prompt, intake } = harness();
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    let releaseIntake!: () => void;
    const enteredIntake = deferred<void>();
    intake.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          enteredIntake.resolve();
          releaseIntake = () =>
            resolve({
              meta: {
                id: 'file_1',
                size: 3,
                name: 'pic.png',
                media_type: 'image/png',
                created_at: '2026-01-01T00:00:00.000Z',
              },
              stream: () => Readable.from([new Uint8Array([1, 2, 3])]),
            });
        }),
    );
    await prompt.enqueue({
      id: 'a',
      message: bundledMessage('review', 'a text', [
        { type: 'image_url', imageUrl: { url: 'kimi-file://file_1' } },
      ]),
    });
    await prompt.enqueue({ id: 'b', message: message('b') });

    const steerPromise = prompt.steer(['a', 'b']);
    const rejected = expect(steerPromise).rejects.toMatchObject({ code: 'prompt.not_found' });
    await enteredIntake.promise;
    expect(() => prompt.replace('a', [{ type: 'text', text: 'replacement' }])).toThrowError(
      expect.objectContaining({ code: ErrorCodes.PROMPT_NOT_FOUND }),
    );
    prompt.abort('a');
    releaseIntake();

    await rejected;
    expect(prompt.list().pending.map((item) => item.id)).toEqual(['b']);
  });

  it('keeps bundled skill blocks at the merged message prefix when steering', async () => {
    const { prompt, context, loop } = harness();
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const one = await prompt.enqueue({ message: bundledMessage('review', 'user A') });
    const two = await prompt.enqueue({ message: bundledMessage('security', 'user B') });

    await prompt.steer([one.id, two.id]);
    loop.drainNextBatch(context);

    const materialized = context.get().filter(entry => entry.origin?.kind === 'user' && entry.origin.skillActivations !== undefined);
    expect(materialized).toEqual([one.message, two.message]);
    expect(materialized.map(entry => entry.content[0])).toEqual([
      { type: 'text', text: '<skill>review</skill>' },
      { type: 'text', text: '<skill>security</skill>' },
    ]);
  });

  it('keeps the peer_thread origin at the merged steer message', async () => {
    const { prompt, context, loop } = harness();
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const one = await prompt.enqueue({ message: peerMessage('peer-1', 'one') });

    await prompt.steer([one.id]);
    loop.drainNextBatch(context);

    const merged = context
      .get()
      .filter((entry) => entry.origin?.kind === 'peer_thread')
      .at(-1);
    expect(merged?.origin).toEqual(peerMessage('peer-1', 'one').origin);
  });

  it('retains complete mixed origins and bundled skill prefixes when steering', async () => {
    const { prompt, context, loop, eventBus } = harness();
    const steered: ContentPart[][] = [];
    eventBus.subscribe(PromptSteered, (event) => steered.push(event.content));
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const peer = peerMessage('peer-1', 'one');
    const human = bundledMessage('review', 'user two');
    const one = await prompt.enqueue({ message: peer });
    const two = await prompt.enqueue({ message: human });

    let merged: ContextMessage | undefined;
    prompt.hooks.onBeforeSubmitPrompt.register('mixed-batch', async (ctx, next) => { merged = ctx.promptMessage; await next(); });
    await prompt.steer([one.id, two.id]);
    loop.drainNextBatch(context);

    expect(context.get().slice(-2)).toEqual([one.message, two.message]);
    expect(merged?.origin).toEqual({ kind: 'merged', origins: [peer.origin, human.origin] });
    expect(merged?.content).toEqual([
      { type: 'text', text: '<skill>review</skill>' },
      { type: 'text', text: 'one' },
      { type: 'text', text: 'user two' },
    ]);
    expect(turnPromptText(merged!.content, merged!.origin)).toBe('oneuser two');
    const replay = await prompt.enqueue({ message: { ...merged!, id: undefined } });
    await prompt.steer([replay.id]);
    expect(steered.at(-1)).toEqual([{ type: 'text', text: 'one' }, { type: 'text', text: 'user two' }]);
  });

  it('restarts the queue after restoring a steer raced by the active turn settling', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const queued = await prompt.enqueue({ id: 'queued', message: message('queued') });
    let steerEnqueued!: () => void;
    const enqueued = new Promise<void>((resolve) => {
      steerEnqueued = resolve;
    });
    let rejectSteer!: (reason?: unknown) => void;
    const original = loop.enqueue.bind(loop);
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      if (request instanceof SteerStepRequest) {
        return {
          assigned: new Promise<never>((_, reject) => {
            rejectSteer = reject;
            steerEnqueued();
          }),
          abort: () => true,
        };
      }
      return original(request, options);
    });

    const steerPromise = prompt.steer([queued.id]);
    await enqueued;
    loop.settleActive();
    rejectSteer(new Error('held'));

    await expect(steerPromise).rejects.toMatchObject({ code: 'prompt.not_found' });
    await expect(queued.launched).resolves.toBeDefined();
    expect(prompt.list().active?.id).toBe('queued');
  });

  it('does not advance the queue while a steer assignment is in flight', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ message: message('active') });
    await active.launched;
    const a = await prompt.enqueue({ id: 'a', message: message('a') });
    const b = await prompt.enqueue({ id: 'b', message: message('b') });
    let steerEnqueued!: () => void;
    const enqueued = new Promise<void>((resolve) => {
      steerEnqueued = resolve;
    });
    let rejectSteer!: (reason?: unknown) => void;
    const original = loop.enqueue.bind(loop);
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      if (request instanceof SteerStepRequest) {
        return {
          assigned: new Promise<never>((_, reject) => {
            rejectSteer = reject;
            steerEnqueued();
          }),
          abort: () => true,
        };
      }
      return original(request, options);
    });

    const steerPromise = prompt.steer([a.id]);
    await enqueued;
    loop.settleActive();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(loop.launches).toHaveLength(1);
    rejectSteer(new Error('held'));

    await expect(steerPromise).rejects.toMatchObject({ code: 'prompt.not_found' });
    await expect(a.launched).resolves.toBeDefined();
    expect(prompt.list().active?.id).toBe('a');
    expect(prompt.list().pending.map((item) => item.id)).toEqual([b.id]);
    loop.settleActive();
    expect(await b.launched).not.toBe(await a.launched);
  });

  it('cancels a restored pending prompt by its durable id and releases the recovery hold', async () => {
    const { prompt, dispatcher, states, eventBus, loop } = harness();
    const aborted: Array<{ promptId: string; beforeStart?: boolean }> = [];
    eventBus.subscribe(PromptAborted, (event) => {
      aborted.push({ promptId: event.promptId, beforeStart: event.beforeStart });
    });
    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'recovered',
      userMessageId: 'recovered',
      createdAt: '2026-01-01T00:00:00.000Z',
      message: message('recovered'),
      goalId: null,
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await dispatcher.hooks.onDidRestore.run({});
    expect(prompt.list()).toMatchObject({
      pending: [{ id: 'recovered' }],
      hold: undefined,
    });
    expect(prompt.hasActivePendingWork()).toBe(false);
    expect(states.get(promptQueueKey).entries.has('recovered')).toBe(true);

    expect(prompt.abort('recovered')).toBe(true);

    expect(prompt.list().pending).toEqual([]);
    expect(prompt.list().hold).toBeUndefined();
    expect(states.get(promptQueueKey).entries.has('recovered')).toBe(false);
    expect(states.get(promptQueueKey).order).not.toContain('recovered');
    await vi.waitFor(() => {
      expect(aborted).toEqual([{ promptId: 'recovered', beforeStart: true }]);
    });

    const fresh = await prompt.enqueue({ id: 'fresh', message: message('fresh') });
    expect(fresh.state).toBe('running');
    expect(loop.launches).toEqual([0]);
    expect(prompt.list()).toMatchObject({ active: { id: 'fresh' }, pending: [], hold: undefined });
  });

  it('keeps opaque origin and text presentation while launching a separate request identity', async () => {
    const { prompt, loop, context } = harness({ manualTurnResult: true });
    const presentation = { spans: [{ start: 0, end: 6, kind: 'quote' as const, quote: 'quoted' }] };
    const origin = { kind: 'merged' as const, origins: [
      { kind: 'unknown' as const },
      { kind: 'external_thread' as const, messageId: 'external-source', acceptedAt: 1 },
    ] };
    const input = { role: 'user' as const, content: [{ type: 'text' as const, text: 'quoted reply', presentation }], toolCalls: [], origin };
    const seeds: Array<import('#/agent/loop/stepRequest').TurnSeed> = [];
    const original = loop.enqueue.bind(loop);
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      if (request instanceof PromptStepRequest) seeds.push(request.turnSeed);
      return original(request, options);
    });
    const handle = await prompt.enqueue({ id: 'new-request', userMessageId: 'logical-message', message: input });
    expect(seeds).toEqual([{ input: input.content, origin, promptId: 'new-request' }]);
    expect(loop.drainNextBatch(context)).toBeDefined();
    expect(context.get().find((entry) => entry.id === 'logical-message')).toEqual({ ...input, id: 'logical-message' });
    loop.settleActive();
    await handle.completion;
    const retry = await prompt.enqueue({ id: 'new-request', userMessageId: 'logical-message', message: input });
    expect(retry.userMessageId).toBe('logical-message');
    expect(loop.launches).toEqual([0]);
  });

  it.each([
    ['no id', message('recovered')],
    ['a stale message id', { ...message('recovered'), id: 'stale-message' }],
  ])('resumes a restored pending prompt under its durable id when its message carries %s', async (_label, queuedMessage) => {
    const { prompt, dispatcher, loop } = harness({ manualTurnResult: true });
    const seeds: Array<string | undefined> = [];
    const original = loop.enqueue.bind(loop);
    vi.spyOn(loop, 'enqueue').mockImplementation((request, options) => {
      if (request instanceof PromptStepRequest) seeds.push(request.turnSeed?.promptId);
      return original(request, options);
    });
    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'recovered',
      userMessageId: 'recovered',
      createdAt: '2026-01-01T00:00:00.000Z',
      message: queuedMessage,
      goalId: null,
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await dispatcher.hooks.onDidRestore.run({});

    prompt.resumeRecoveredQueue();

    await vi.waitFor(() => expect(loop.launches).toEqual([0]));
    expect(seeds).toEqual(['recovered']);
    expect(prompt.list().active?.id).toBe('recovered');
  });

  it('tracks managed inject promptIds in unflushedPromptIds so retry recovers cleanly without dropping or duplicating steer', async () => {
    const { prompt, target } = harness();
    const wire = target.accessor.get(IWireService);
    let failFlush = true;
    const originalFlush = wire.flush.bind(wire);
    const flushSpy = vi.spyOn(wire, 'flush').mockImplementation(async () => {
      if (failFlush) {
        failFlush = false;
        throw new Error('simulated transient wire flush failure');
      }
      await originalFlush();
    });
    const injected = message('steer-managed');
    await expect(
      prompt.inject(injected, { promptId: 'managed-inject-1', retryFingerprint: 'fp-1' }),
    ).rejects.toThrow('simulated transient wire flush failure');
    expect(flushSpy).toHaveBeenCalledTimes(1);

    await expect(promptRetryFor(prompt).lookup('managed-inject-1', 'fp-1')).resolves.toBeUndefined();
    await expect(
      prompt.inject(injected, { promptId: 'managed-inject-1', retryFingerprint: 'fp-1' }),
    ).resolves.toBeDefined();
    await expect(promptRetryFor(prompt).lookup('managed-inject-1', 'fp-1')).resolves.toMatchObject({
      status: 'running',
      userMessageId: 'managed-inject-1',
    });
  });

  it('coalesces concurrent managed inject calls per promptId through loop assignment and rejects conflicting fingerprints', async () => {
    const { prompt, loop, target } = harness();
    const wire = target.accessor.get(IWireService);
    const flushGate = deferred<void>();
    let gateArmed = true;
    const originalFlush = wire.flush.bind(wire);
    vi.spyOn(wire, 'flush').mockImplementation(async () => {
      if (gateArmed) {
        gateArmed = false;
        await flushGate.promise;
      }
      await originalFlush();
    });
    const enqueueSpy = vi.spyOn(loop, 'enqueue');
    const injected = message('coalesced-steer');

    const first = prompt.inject(injected, { promptId: 'coalesced-inject-1', retryFingerprint: 'fp-same' });
    const second = prompt.inject(injected, { promptId: 'coalesced-inject-1', retryFingerprint: 'fp-same' });
    const conflict = prompt.inject(message('conflicting-steer'), {
      promptId: 'coalesced-inject-1',
      retryFingerprint: 'fp-different',
    });

    await expect(conflict).rejects.toMatchObject({ code: 'prompt.id_conflict' });
    flushGate.resolve();

    const [turn1, turn2] = await Promise.all([first, second]);
    expect(turn1).toBeDefined();
    expect(turn2).toBe(turn1);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
  });

  it('delivers acceptSteer when targetTurnId is omitted while a turn is active or mid-launch, while preserving mismatched targetTurnId guards', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const first = await prompt.enqueue({ id: 'active-1', message: message('first') });
    const turn = await first.launched;
    expect(turn).toBeDefined();
    const boundarySpy = vi.spyOn(loop, 'atStepBoundary');
    const steered = await prompt.enqueue({ id: 'steer-unresolved', message: message('steer now') });

    await prompt.acceptSteer([steered.id], undefined);
    await vi.waitFor(() => expect(boundarySpy).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(steered.state).toBe('steered'));

    const mismatched = await prompt.enqueue({ id: 'steer-wrong-turn', message: message('wrong turn') });
    const callsBeforeMismatch = boundarySpy.mock.calls.length;
    await prompt.acceptSteer([mismatched.id], turn!.id + 99);
    await Promise.resolve();
    await Promise.resolve();
    expect(boundarySpy.mock.calls.length).toBe(callsBeforeMismatch);
    expect(mismatched.state).toBe('pending');

    loop.settleActive();
    await first.completion;
    const second = await mismatched.launched;
    expect(second).toBeDefined();
    loop.settleActive();
    await mismatched.completion;

    const launchGate = deferred<void>();
    let holdFirstHook = true;
    prompt.hooks.onBeforeSubmitPrompt.register('hold-launch', async (_ctx, next) => {
      if (holdFirstHook) {
        holdFirstHook = false;
        await launchGate.promise;
      }
      await next();
    });
    const launching = await prompt.enqueue({ id: 'launching-turn', message: message('launch') });
    await vi.waitFor(() => expect(prompt.list().launching?.id).toBe('launching-turn'));
    const duringLaunch = await prompt.enqueue({ id: 'steer-during-launch', message: message('steer while launching') });
    await prompt.acceptSteer([duringLaunch.id], undefined);
    expect(duringLaunch.state).toBe('pending');

    launchGate.resolve();
    const launchedTurn = await launching.launched;
    expect(launchedTurn).toBeDefined();
    await vi.waitFor(() => expect(duringLaunch.state).toBe('steered'));
    loop.settleActive();
    await launching.completion;
  });

  it('launches an acceptSteer prompt as the next turn instead of failing with Turn ended when atStepBoundary rejects on turn termination', async () => {
    const { prompt, loop } = harness({ manualTurnResult: true });
    const first = await prompt.enqueue({ id: 'turn-ending', message: message('first') });
    const turn = await first.launched;
    expect(turn).toBeDefined();

    const boundaryGate = deferred<never>();
    const boundarySpy = vi.spyOn(loop, 'atStepBoundary').mockImplementationOnce(() => boundaryGate.promise);
    const sendNow = await prompt.enqueue({ id: 'msg-now-turn-ended', message: message('算子天梯总分其实也有用？') });
    await prompt.acceptSteer([sendNow.id], undefined);
    await vi.waitFor(() => expect(boundarySpy).toHaveBeenCalledTimes(1));

    loop.settleActive({ type: 'failed', steps: 1, error: new Error('thinking truncated') });
    const abortErr = new Error('Turn ended');
    abortErr.name = 'AbortError';
    boundaryGate.reject(abortErr);

    await first.completion;
    const nextTurn = await sendNow.launched;
    expect(nextTurn?.id).toBeGreaterThan(turn!.id);
    expect(sendNow.state).toBe('running');
    loop.settleActive();
    await expect(sendNow.completion).resolves.toMatchObject({ state: 'completed' });
  });

  it('awaits durable persistence in abortDurably and abortQueued before returning true for a restored pending prompt', async () => {
    const { prompt, dispatcher } = harness({ manualTurnResult: true });
    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'restored-durably-1',
      userMessageId: 'msg-restored-1',
      createdAt: new Date().toISOString(),
      message: message('restored 1'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'restored-durably-2',
      userMessageId: 'msg-restored-2',
      createdAt: new Date().toISOString(),
      message: message('restored 2'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 1,
    }));
    const flushGate = deferred<void>();
    const flushSpy = vi.spyOn(dispatcher, 'flush').mockImplementationOnce(async () => { await flushGate.promise; });

    let durablyDone = false;
    const abortPromise = prompt.abortDurably('restored-durably-1').then((res) => {
      durablyDone = true;
      return res;
    });
    await vi.waitFor(() => expect(flushSpy).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(durablyDone).toBe(false);

    flushGate.resolve();
    expect(await abortPromise).toBe(true);
    expect(prompt.lookup('restored-durably-1')?.phase).toBe('terminal');
    expect(prompt.lookup('restored-durably-1')?.terminal?.state).toBe('cancelled');

    expect(await prompt.abortQueued('restored-durably-2')).toBe(true);
    expect(prompt.lookup('restored-durably-2')?.terminal?.state).toBe('cancelled');

    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'restored-durably-3',
      userMessageId: 'msg-restored-3',
      createdAt: new Date().toISOString(),
      message: message('restored 3'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 2,
    }));
    const flushErr = new Error('disk flush failed');
    vi.spyOn(dispatcher, 'flush').mockRejectedValueOnce(flushErr);
    await expect(prompt.abortDurably('restored-durably-3')).rejects.toThrow('disk flush failed');
    expect(prompt.lookup('restored-durably-3')?.phase).toBe('terminal');
    expect(prompt.lookup('restored-durably-3')?.terminal?.state).toBe('cancelled');
  });

  it('admits all pending Send now prompts together in FIFO order when Stop cancels the active turn while keeping ordinary queued prompts separate', async () => {
    const local = createTestAgent(permissionModeServices('manual'));
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    const secondEntered = deferred<void>();
    const releaseSecond = deferred<void>();
    const thirdEntered = deferred<void>();
    const releaseThird = deferred<void>();
    local.get(IAgentProfileService).update({ activeToolNames: [] });
    local.get(IAgentLoopService).hooks.onWillBeginStep.register('hold-turns', async (ctx, next) => {
      if (ctx.turnId === 0) {
        firstEntered.resolve();
        await abortable(releaseFirst.promise, ctx.signal);
      } else if (ctx.turnId === 1) {
        secondEntered.resolve();
        await abortable(releaseSecond.promise, ctx.signal);
      } else if (ctx.turnId === 2) {
        thirdEntered.resolve();
        await abortable(releaseThird.promise, ctx.signal);
      }
      await next();
    });
    local.mockNextResponse({ type: 'text', text: 'first reply' });
    local.mockNextResponse({ type: 'text', text: 'merged send-now reply' });
    local.mockNextResponse({ type: 'text', text: 'ordinary reply' });
    const startedPromptIds: string[] = [];
    const steeredEvents: PromptSteered[] = [];
    local.get(IEventBus).subscribe(PromptStarted, event => startedPromptIds.push(event.promptId));
    local.get(IEventBus).subscribe(PromptSteered, event => steeredEvents.push(event));
    try {
      const prompts = local.get(IAgentPromptService);
      const active = await prompts.enqueue({ id: 'active-turn', message: message('initial work') });
      await firstEntered.promise;
      const activeTurn = await active.launched;
      expect(activeTurn?.id).toBe(0);

      const ordinary = await prompts.enqueue({ id: 'ordinary-queued', userMessageId: 'msg-ordinary', message: message('after turn') });
      const attachment: ContentPart = { type: 'image_url', imageUrl: { url: 'https://example.test/second.png' } };
      const now1 = await prompts.enqueue({
        id: 'now-1',
        userMessageId: 'msg-now-1',
        message: message('first send now'),
        nativeSteer: { turnId: activeTurn!.id },
        waitForLaunch: false,
      });
      const now2 = await prompts.enqueue({
        id: 'now-2',
        userMessageId: 'msg-now-2',
        message: { ...message('second send now'), content: [...message('second send now').content, attachment] },
        nativeSteer: { turnId: activeTurn!.id },
        waitForLaunch: false,
      });
      expect(now1.state).toBe('pending');
      expect(now2.state).toBe('pending');

      expect(prompts.abort(active.id)).toBe(true);
      expect((await active.completion).state).toBe('cancelled');

      await secondEntered.promise;
      const continuationTurn1 = await now1.launched;
      const continuationTurn2 = await now2.launched;
      expect(continuationTurn1?.id).toBe(1);
      expect(continuationTurn2?.id).toBe(1);
      expect(now1.state).toBe('running');
      expect(now2.state).toBe('steered');
      expect(ordinary.state).toBe('pending');
      expect(prompts.list().active?.id).toBe('now-1');
      expect(prompts.list().pending.map(item => item.id)).toEqual(['ordinary-queued']);

      releaseSecond.resolve();
      await expect(now1.completion).resolves.toMatchObject({ state: 'completed' });
      await expect(now2.completion).resolves.toMatchObject({ state: 'completed' });

      await thirdEntered.promise;
      expect((await ordinary.launched)?.id).toBe(2);
      releaseThird.resolve();
      await expect(ordinary.completion).resolves.toMatchObject({ state: 'completed' });

      expect(local.llmCalls).toHaveLength(2);
      const mergedUserMessages = local.llmCalls[0]!.history.filter(entry => entry.role === 'user');
      const mergedText = JSON.stringify(mergedUserMessages.map(entry => entry.content));
      expect(mergedText).toContain('first send now');
      expect(mergedText).toContain('second send now');
      expect(mergedText).not.toContain('after turn');
      expect(mergedText.indexOf('first send now')).toBeLessThan(mergedText.indexOf('second send now'));

      const contextUserMessages = local.get(IAgentContextMemoryService).get().filter(entry => entry.role === 'user' && entry.origin?.kind === 'user');
      expect(contextUserMessages.map(entry => entry.id)).toEqual(['active-turn', 'msg-now-1', 'msg-now-2', 'msg-ordinary']);
      expect(contextUserMessages.find(entry => entry.id === 'msg-now-2')?.content).toContainEqual(attachment);
      expect(startedPromptIds).toEqual(['active-turn', 'now-1', 'ordinary-queued']);
      expect(steeredEvents).toEqual([expect.objectContaining({ activePromptId: 'now-1', promptIds: ['now-2'] })]);
      expect(prompts.lookup('now-1')).toMatchObject({ phase: 'terminal', turnId: 1, terminal: { state: 'completed' } });
      expect(prompts.lookup('now-2')).toMatchObject({ phase: 'terminal', turnId: 1, steered: true, terminal: { state: 'completed' } });
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
      releaseThird.resolve();
      await local.dispose();
    }
  });

  it('preserves Send now click order after Stop and stops batching at an incompatible execution binding', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    loop.drainNextBatch(context);
    const turnId = (await active.launched)!.id;
    const q1 = await prompt.enqueue({ id: 'q1', userMessageId: 'u1', message: message('q1') });
    const q2 = await prompt.enqueue({ id: 'q2', userMessageId: 'u2', message: message('q2'), execution: { model: 'other-model' } });
    const q3 = await prompt.enqueue({ id: 'q3', userMessageId: 'u3', message: message('q3') });

    const boundaryGate = deferred<never>();
    const boundarySpy = vi.spyOn(loop, 'atStepBoundary').mockImplementation(() => boundaryGate.promise);
    await prompt.acceptSteer([q3.id], turnId);
    await vi.waitFor(() => expect(boundarySpy).toHaveBeenCalledTimes(1));
    await prompt.acceptSteer([q1.id], turnId);
    await prompt.acceptSteer([q2.id], turnId);

    boundarySpy.mockRestore();
    loop.settleActive({ type: 'cancelled', steps: 1, reason: new Error('User stopped') });
    const abortErr = new Error('User stopped');
    abortErr.name = 'AbortError';
    boundaryGate.reject(abortErr);
    await active.completion;

    const t1 = await q3.launched;
    expect(await q1.launched).toBe(t1);
    expect(q3.state).toBe('running');
    expect(q1.state).toBe('steered');
    expect(q2.state).toBe('pending');
    expect(prompt.list().pending.map(item => item.id)).toEqual(['q2']);
    loop.drainNextBatch(context);
    expect(context.get().slice(-2).map(entry => entry.id)).toEqual(['u3', 'u1']);

    loop.settleActive();
    await Promise.all([q3.completion, q1.completion]);
    const t2 = await q2.launched;
    expect(t2).not.toBe(t1);
    loop.drainNextBatch(context);
    expect(context.get().at(-1)?.id).toBe('u2');
    loop.settleActive();
    await q2.completion;
  });

  it('admits a late Send now targeting the stopped turn while the continuation batch is launching and survives secondary cancellation before commit', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active', message: message('active') });
    loop.drainNextBatch(context);
    const turn0 = (await active.launched)!.id;

    const boundaryGate = deferred<never>();
    const boundarySpy = vi.spyOn(loop, 'atStepBoundary').mockImplementationOnce(() => boundaryGate.promise);
    const now1 = await prompt.enqueue({ id: 'now-1', userMessageId: 'msg-1', message: message('first now') });
    await prompt.acceptSteer([now1.id], turn0);
    await vi.waitFor(() => expect(boundarySpy).toHaveBeenCalledTimes(1));

    const hookEntered = deferred<void>();
    const releaseHook = deferred<void>();
    let holdOnce = true;
    prompt.hooks.onBeforeSubmitPrompt.register('hold-continuation-launch', async (_ctx, next) => {
      if (holdOnce) {
        holdOnce = false;
        hookEntered.resolve();
        await releaseHook.promise;
      }
      await next();
    });

    loop.settleActive({ type: 'cancelled', steps: 1, reason: new Error('User stopped') });
    const abortErr = new Error('User stopped');
    abortErr.name = 'AbortError';
    boundaryGate.reject(abortErr);
    await active.completion;

    await hookEntered.promise;
    expect(prompt.list().launching?.id).toBe('now-1');
    const now2 = await prompt.enqueue({
      id: 'now-2',
      userMessageId: 'msg-2',
      message: message('late second now'),
      nativeSteer: { turnId: turn0 },
      waitForLaunch: false,
    });
    expect(now2.state).toBe('pending');

    releaseHook.resolve();
    const turn1 = await now1.launched;
    expect(turn1).toBeDefined();
    await vi.waitFor(() => expect(now2.state).toBe('steered'));
    expect(await now2.launched).toBe(turn1);
    loop.drainNextBatch(context);
    expect(context.get().slice(-2).map(entry => entry.id)).toEqual(['msg-1', 'msg-2']);

    const cancelGate = deferred<void>();
    let holdCancelHook = true;
    prompt.hooks.onBeforeSubmitPrompt.register('hold-cancel-batch', async (_ctx, next) => {
      if (holdCancelHook) {
        holdCancelHook = false;
        cancelGate.resolve();
        await Promise.resolve();
      }
      await next();
    });
    const boundaryGate2 = deferred<never>();
    vi.spyOn(loop, 'atStepBoundary').mockImplementationOnce(() => boundaryGate2.promise);
    const keep = await prompt.enqueue({ id: 'keep-now', userMessageId: 'msg-keep', message: message('keep') });
    const drop = await prompt.enqueue({ id: 'drop-now', userMessageId: 'msg-drop', message: message('drop') });
    await prompt.acceptSteer([keep.id], turn1!.id);
    await prompt.acceptSteer([drop.id], turn1!.id);
    loop.settleActive({ type: 'cancelled', steps: 1, reason: new Error('User stopped') });
    boundaryGate2.reject(abortErr);
    await Promise.all([now1.completion, now2.completion]);

    await cancelGate.promise;
    expect(prompt.abort(drop.id)).toBe(true);
    expect((await drop.completion).state).toBe('cancelled');
    const turn2 = await keep.launched;
    expect(turn2).toBeDefined();
    loop.drainNextBatch(context);
    expect(context.get().at(-1)?.id).toBe('msg-keep');
    loop.settleActive();
    await expect(keep.completion).resolves.toMatchObject({ state: 'completed' });
  });

  it('preempts the active native turn immediately on acceptSteer before durable commit finishes, while skipping preemption on binding changes', async () => {
    const { prompt, context, loop, dispatcher } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active-fg', message: message('active') });
    loop.drainNextBatch(context);
    const turnId = (await active.launched)!.id;

    const releaseSpy = vi.fn();
    const preemptSpy = vi.fn(() => releaseSpy);
    (loop as { preemptForegroundForInput?: (id: number) => () => void }).preemptForegroundForInput = preemptSpy;

    const commitEntered = deferred<void>();
    const releaseCommit = deferred<void>();
    const originalDispatchDurably = dispatcher.dispatchDurably.bind(dispatcher);
    vi.spyOn(dispatcher, 'dispatchDurably').mockImplementationOnce(async (event) => {
      commitEntered.resolve();
      await releaseCommit.promise;
      return originalDispatchDurably(event);
    });
    const boundarySpy = vi.spyOn(loop, 'atStepBoundary');

    const queued = await prompt.enqueue({ id: 'queued-steer-now', userMessageId: 'msg-steer-now', message: message('steer now') });
    const accepted = prompt.acceptSteer([queued.id], turnId);
    await commitEntered.promise;
    expect(preemptSpy).toHaveBeenCalledTimes(1);
    expect(preemptSpy).toHaveBeenCalledWith(turnId);
    expect(releaseSpy).not.toHaveBeenCalled();

    releaseCommit.resolve();
    await accepted;
    await vi.waitFor(() => {
      expect(boundarySpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(queued.state).toBe('steered');
    });

    const changed = await prompt.enqueue({
      id: 'queued-binding-change',
      message: message('changed binding'),
      execution: { permissionMode: 'yolo' },
    });
    await prompt.acceptSteer([changed.id], turnId);
    await Promise.resolve();
    expect(preemptSpy).toHaveBeenCalledTimes(1);
    expect(changed.state).toBe('pending');
  });

  it('withdraws one accepted waiting steer via abort while keeping another pending steer deliverable', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active-w', message: message('active') });
    loop.drainNextBatch(context);
    const turnId = (await active.launched)!.id;

    const boundaryGate = deferred<void>();
    vi.spyOn(loop, 'atStepBoundary').mockImplementationOnce(async (fn) => {
      await boundaryGate.promise;
      return fn(undefined);
    });

    const first = await prompt.enqueue({ id: 'wait-1', userMessageId: 'msg-w1', message: message('keep me') });
    const second = await prompt.enqueue({ id: 'wait-2', userMessageId: 'msg-w2', message: message('withdraw me') });
    await prompt.acceptSteer([first.id], turnId, { preemptForeground: false });
    await prompt.acceptSteer([second.id], turnId, { preemptForeground: false });

    expect(prompt.abort(second.id)).toBe(true);
    await expect(second.completion).resolves.toMatchObject({ state: 'cancelled' });

    boundaryGate.resolve();
    await vi.waitFor(() => {
      expect(first.state).toBe('steered');
    });
    loop.drainNextBatch(context);
    expect(context.get().map((m) => m.id)).toContain('msg-w1');
    expect(context.get().map((m) => m.id)).not.toContain('msg-w2');
    loop.settleActive();
    await expect(active.completion).resolves.toMatchObject({ state: 'completed' });
    await expect(first.completion).resolves.toMatchObject({ state: 'completed' });
  });

  it('does not commit a SteerStepRequest into an aborted turn during boundary hook preparation and launches pending steer next', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active-esc', message: message('active') });
    loop.drainNextBatch(context);
    const turn1 = (await active.launched)!;

    const hookEntered = deferred<void>();
    const releaseHook = deferred<void>();
    let holdOnce = true;
    prompt.hooks.onBeforeSubmitPrompt.register('hold-steer-hook', async (_ctx, next) => {
      if (holdOnce) {
        holdOnce = false;
        hookEntered.resolve();
        await releaseHook.promise;
      }
      await next();
    });

    const pending = await prompt.enqueue({ id: 'survive-esc', userMessageId: 'msg-survive', message: message('survive esc') });
    await prompt.acceptSteer([pending.id], turn1.id, { preemptForeground: false });
    await hookEntered.promise;

    const enqueueSpy = vi.spyOn(loop, 'enqueue');
    loop.cancel(turn1.id);
    releaseHook.resolve();
    loop.settleActive({ type: 'cancelled', steps: 1, reason: new Error('User stopped') });

    const turn2 = await pending.launched;
    expect(turn2).toBeDefined();
    expect(turn2!.id).not.toBe(turn1.id);
    expect(enqueueSpy.mock.calls.some(([req]) => req instanceof SteerStepRequest)).toBe(false);
    loop.drainNextBatch(context);
    expect(context.get().at(-1)?.id).toBe('msg-survive');
    loop.settleActive();
    await expect(pending.completion).resolves.toMatchObject({ state: 'completed' });
  });

  it('supports passive acceptSteer without foreground preemption and guarded accelerate for preemptible vs non-preemptible turns', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const active = await prompt.enqueue({ id: 'active-acc', message: message('active') });
    loop.drainNextBatch(context);
    const turnId = (await active.launched)!.id;

    let preemptible = true;
    const preemptSpy = vi.fn(() => () => {});
    const cancelSpy = vi.spyOn(loop, 'cancel');
    (loop as { preemptForegroundForInput?: (id: number) => () => void }).preemptForegroundForInput = preemptSpy;
    (loop as { hasPreemptibleForegroundWork?: (id: number) => boolean }).hasPreemptibleForegroundWork = () => preemptible;

    const boundaryGate = deferred<void>();
    vi.spyOn(loop, 'atStepBoundary').mockImplementation(async (fn) => {
      await boundaryGate.promise;
      return fn(undefined);
    });

    const p1 = await prompt.enqueue({ id: 'acc-1', userMessageId: 'msg-acc-1', message: message('passive first') });
    await prompt.acceptSteer([p1.id], turnId, { preemptForeground: false });
    expect(preemptSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();

    await prompt.acceptSteer([p1.id], turnId, { accelerate: true, expectedTurnId: turnId + 99 });
    expect(preemptSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();

    await prompt.acceptSteer([p1.id], turnId, { accelerate: true, expectedTurnId: turnId });
    expect(preemptSpy).toHaveBeenCalledWith(turnId);
    expect(cancelSpy).not.toHaveBeenCalled();

    preemptible = false;
    await prompt.acceptSteer([p1.id], turnId, { accelerate: true, expectedTurnId: turnId });
    expect(cancelSpy).toHaveBeenCalledWith(turnId);

    boundaryGate.resolve();
    loop.settleActive({ type: 'cancelled', steps: 1, reason: new Error('Accelerated') });
    const turn2 = await p1.launched;
    expect(turn2).toBeDefined();
    loop.drainNextBatch(context);
    loop.settleActive();
    await expect(p1.completion).resolves.toMatchObject({ state: 'completed' });
  });

  it('ignores stale accelerate expectedTurnId for a fresh queued item without steering, detaching, or cancelling the replacement turn', async () => {
    const { prompt, context, loop } = harness({ manualTurnResult: true });
    const first = await prompt.enqueue({ id: 'stale-first', message: message('turn A') });
    loop.drainNextBatch(context);
    const turnA = (await first.launched)!.id;

    const second = await prompt.enqueue({ id: 'stale-second', message: message('turn B') });
    const queued = await prompt.enqueue({ id: 'stale-fresh-queue', userMessageId: 'msg-stale-fresh', message: message('fresh queue') });

    loop.settleActive();
    await expect(first.completion).resolves.toMatchObject({ state: 'completed' });

    const turnB = (await second.launched)!.id;
    expect(turnB).not.toBe(turnA);
    loop.drainNextBatch(context);

    const preemptSpy = vi.fn(() => () => {});
    const cancelSpy = vi.spyOn(loop, 'cancel');
    const boundarySpy = vi.spyOn(loop, 'atStepBoundary');
    const steerSpy = vi.spyOn(prompt, 'steer');
    (loop as { preemptForegroundForInput?: (id: number) => () => void }).preemptForegroundForInput = preemptSpy;
    (loop as { hasPreemptibleForegroundWork?: (id: number) => boolean }).hasPreemptibleForegroundWork = (id) => id === turnB;

    const handles = await prompt.acceptSteer([queued.id], turnB, {
      accelerate: true,
      expectedTurnId: turnA,
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(handles.map(h => h.state)).toEqual(['pending']);
    expect(steerSpy).not.toHaveBeenCalled();
    expect(preemptSpy).not.toHaveBeenCalled();
    expect(boundarySpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(prompt.list().pending.map(item => item.id)).toEqual([queued.id]);
    expect(prompt.lookup(queued.id)?.steerAccepted).toBeFalsy();

    loop.settleActive();
    await expect(second.completion).resolves.toMatchObject({ state: 'completed' });

    const turnC = await queued.launched;
    expect(turnC).toBeDefined();
    loop.drainNextBatch(context);
    loop.settleActive();
    await expect(queued.completion).resolves.toMatchObject({ state: 'completed' });
  });

  it('does not steer, preempt, or cancel a replacement turn when the expected turn rolls over while PromptSteerAccepted is committing', async () => {
    const { prompt, context, loop, dispatcher } = harness({ manualTurnResult: true });
    const first = await prompt.enqueue({ id: 'rollover-first', message: message('turn A') });
    loop.drainNextBatch(context);
    const turnA = (await first.launched)!.id;

    const queued = await prompt.enqueue({ id: 'rollover-queued', userMessageId: 'msg-rollover-queued', message: message('fresh queue') });

    const commitEntered = deferred<void>();
    const releaseCommit = deferred<void>();
    const originalDispatchDurably = dispatcher.dispatchDurably.bind(dispatcher);
    const dispatchSpy = vi.spyOn(dispatcher, 'dispatchDurably').mockImplementation(async (event) => {
      if (event instanceof PromptSteerAccepted) {
        commitEntered.resolve();
        await releaseCommit.promise;
      }
      return originalDispatchDurably(event);
    });

    const preemptSpy = vi.fn(() => () => {});
    const cancelSpy = vi.spyOn(loop, 'cancel');
    const boundarySpy = vi.spyOn(loop, 'atStepBoundary');
    const steerSpy = vi.spyOn(prompt, 'steer');
    (loop as { preemptForegroundForInput?: (id: number) => () => void }).preemptForegroundForInput = preemptSpy;
    (loop as { hasPreemptibleForegroundWork?: (id: number) => boolean }).hasPreemptibleForegroundWork = () => true;

    const accelPromise = prompt.acceptSteer([queued.id], turnA, {
      accelerate: true,
      expectedTurnId: turnA,
    });
    await commitEntered.promise;

    let replacementActive = false;
    const replacementSettled = deferred<void>();
    const originalTryAcquire = loop.tryAcquireQuiescence.bind(loop);
    vi.spyOn(loop, 'tryAcquireQuiescence').mockImplementation((options) =>
      replacementActive ? undefined : originalTryAcquire(options));
    vi.spyOn(loop, 'settled').mockImplementation(() => replacementSettled.promise);

    loop.settleActive();
    await expect(first.completion).resolves.toMatchObject({ state: 'completed' });
    const turnB = loop.startTurn().id;
    replacementActive = true;
    expect(turnB).not.toBe(turnA);

    releaseCommit.resolve();
    const handles = await accelPromise;
    await new Promise(resolve => setTimeout(resolve, 20));
    dispatchSpy.mockRestore();

    expect(handles.map(h => h.state)).toEqual(['pending']);
    expect(steerSpy).not.toHaveBeenCalled();
    expect(preemptSpy).not.toHaveBeenCalled();
    expect(boundarySpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(prompt.list().pending.map(item => item.id)).toEqual([queued.id]);

    replacementActive = false;
    loop.settleActive();
    replacementSettled.resolve();

    const turnC = await queued.launched;
    expect(turnC).toBeDefined();
    loop.drainNextBatch(context);
    loop.settleActive();
    await expect(queued.completion).resolves.toMatchObject({ state: 'completed' });
  });

  it('quarantines only the unknown external_retry prompt while allowing unrelated fresh prompts to run and rejecting non-explicit retries', async () => {
    const { prompt, setExecutor, externalSteer, externalRun, externalTurns, executionControl, eventBus } = harness();
    const reasonChanges: Array<Pick<PromptDeliveryReasonChanged, 'promptId' | 'deliveryReason'>> = [];
    eventBus.subscribe(PromptDeliveryReasonChanged, (event) => {
      reasonChanges.push({ promptId: event.promptId, deliveryReason: event.deliveryReason });
    });
    setExecutor('grok-acp');
    externalSteer.mockResolvedValueOnce('unknown' as never);

    const active = await prompt.enqueue({ id: 'ext-active', message: message('active') });
    await active.launched;
    const unknownPrompt = await prompt.enqueue({ id: 'ext-unknown', message: message('maybe delivered') });
    await prompt.acceptSteer([unknownPrompt.id]);
    expect(unknownPrompt.deliveryReason).toBe('external_retry');
    expect(prompt.list().hold).toBeUndefined();
    expect(reasonChanges).toContainEqual({ promptId: 'ext-unknown', deliveryReason: 'external_retry' });

    externalTurns[0]!.finish();
    await active.completion;
    expect(externalRun).toHaveBeenCalledTimes(1);
    expect(prompt.hasActivePendingWork()).toBe(false);

    const fresh = await prompt.enqueue({ id: 'ext-fresh', message: message('unrelated work') });
    expect((await fresh.launched)?.id).toBe(201);
    expect(externalRun).toHaveBeenCalledTimes(2);
    expect(prompt.list().pending).toEqual([expect.objectContaining({ id: 'ext-unknown', deliveryReason: 'external_retry' })]);

    await prompt.acceptSteer([unknownPrompt.id], 201, { accelerate: true });
    expect(externalSteer).toHaveBeenCalledTimes(1);
    executionControl.setPhase('paused');
    executionControl.setPhase('running');
    prompt.resumeRecoveredQueue();
    prompt.releaseInterruptedCohort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(externalSteer).toHaveBeenCalledTimes(1);
    expect(unknownPrompt.deliveryReason).toBe('external_retry');

    externalTurns[1]!.finish();
    await fresh.completion;
    expect(externalRun).toHaveBeenCalledTimes(2);

    await prompt.acceptSteer([unknownPrompt.id], undefined, { retryQuarantined: true });
    expect((await unknownPrompt.launched)?.id).toBe(202);
    expect(unknownPrompt.deliveryReason).toBe('no_active_turn');
    externalTurns[2]!.finish();
    await unknownPrompt.completion;
  });

  it('quarantines interrupted_turn cohorts and switches on unfinished-turn restore, isolates external_retry, and tracks recoveryTurnId on turnKey', async () => {
    const { prompt, dispatcher, loop, states, eventBus } = harness({ manualTurnResult: true });
    states.contributeState(turnKey);
    await dispatcher.dispatch(new TurnPrompt({
      turnId: 0,
      origin: { kind: 'user' },
      input: [{ type: 'text', text: 'crashed turn' }],
    }));
    expect(hasUnfinishedTurn(states.get(turnKey))).toBe(true);

    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'cohort-p',
      userMessageId: 'cohort-p',
      createdAt: '2026-01-01T00:00:00.000Z',
      message: message('after crash'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'ext-p',
      userMessageId: 'ext-p',
      createdAt: '2026-01-01T00:00:01.000Z',
      message: message('unknown external'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 1,
    }));
    await dispatcher.dispatch(new PromptExternalSteerStarted({ promptIds: ['ext-p'] }));

    await dispatcher.hooks.onDidRestore.run({});
    expect(prompt.list().hold).toBeUndefined();
    expect(prompt.hasActivePendingWork()).toBe(false);
    expect(prompt.list().pending).toEqual([
      expect.objectContaining({ id: 'cohort-p', deliveryReason: 'interrupted_turn' }),
      expect.objectContaining({ id: 'ext-p', deliveryReason: 'external_retry' }),
    ]);

    eventBus.publish(new TaskRestorationSettled({}));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(loop.launches).toEqual([]);

    await dispatcher.dispatch(new TurnPrompt({
      turnId: 1,
      origin: { kind: 'user' },
      input: [{ type: 'text', text: 'unrelated turn' }],
    }));
    await dispatcher.dispatch(new TurnEnded({ turnId: 1, reason: 'completed' }));
    expect(hasUnfinishedTurn(states.get(turnKey))).toBe(true);

    await dispatcher.dispatch(new TurnPrompt({
      turnId: 2,
      origin: { kind: 'system_trigger', name: 'interruption_recovery' },
      input: [{ type: 'text', text: 'recover attempt 1' }],
    }));
    await dispatcher.dispatch(new TurnEnded({ turnId: 2, reason: 'failed' }));
    expect(hasUnfinishedTurn(states.get(turnKey))).toBe(true);

    await dispatcher.dispatch(new TurnPrompt({
      turnId: 3,
      origin: { kind: 'system_trigger', name: 'interruption_recovery' },
      input: [{ type: 'text', text: 'recover attempt 2' }],
    }));
    await dispatcher.dispatch(new TurnEnded({ turnId: 3, reason: 'completed' }));
    expect(hasUnfinishedTurn(states.get(turnKey))).toBe(false);

    prompt.releaseInterruptedCohort();
    await vi.waitFor(() => expect(prompt.list().active?.id).toBe('cohort-p'));
    expect(prompt.list().pending).toEqual([expect.objectContaining({ id: 'ext-p', deliveryReason: 'external_retry' })]);
    loop.settleActive();
    await prompt.drain(new Error('cleanup'));
  });

  it('enforces enqueueNow admission parity (Bug A): pauses/edit-hold/ready-ahead return queued while parked subagents_done lets agent_idle launch immediately', async () => {
    const { prompt, loop, setActiveTasks, executionControl } = harness({ manualTurnResult: true });
    setActiveTasks([{ taskId: 'sub-1', description: 'child', status: 'running', startedAt: 1, endedAt: null, kind: 'agent' }]);

    const parked = await prompt.enqueue({ id: 'parked-sub', message: message('after subagents'), appendTiming: 'subagents_done' });
    expect(parked.state).toBe('pending');
    expect(loop.launches).toEqual([]);

    const immediate = await prompt.enqueue({ id: 'fresh-idle', message: message('runs now'), appendTiming: 'agent_idle' });
    expect(immediate.state).toBe('running');
    expect((await immediate.launched)?.id).toBe(0);
    loop.settleActive();
    await immediate.completion;

    executionControl.setPhase('paused');
    const whilePaused = await prompt.enqueue({ id: 'while-paused', message: message('wait for resume') });
    expect(whilePaused.state).toBe('pending');
    expect(loop.launches).toEqual([0]);

    executionControl.setPhase('running');
    await vi.waitFor(() => expect(prompt.list().active?.id).toBe('while-paused'));
    loop.settleActive();
    await whilePaused.completion;
    expect(prompt.abort('parked-sub')).toBe(true);
  });

  it('narrows editHold to eligible rows and wakes immediately on move ahead or abort (Bug B)', async () => {
    const { prompt, loop, setActiveTasks } = harness({ manualTurnResult: true });
    setActiveTasks([{ taskId: 'sub-1', description: 'child', status: 'running', startedAt: 1, endedAt: null, kind: 'agent' }]);

    const parked = await prompt.enqueue({ id: 'parked-sub', message: message('waiting on subagent'), appendTiming: 'subagents_done' });
    expect(parked.state).toBe('pending');
    prompt.setEditHold(parked.id, true);

    const readyBehind = await prompt.enqueue({ id: 'ready-behind', message: message('must not be blocked by parked edit') });
    expect(readyBehind.state).toBe('running');
    expect((await readyBehind.launched)?.id).toBe(0);

    const eligibleFirst = await prompt.enqueue({ id: 'eligible-1', message: message('first ready') });
    const eligibleSecond = await prompt.enqueue({ id: 'eligible-2', message: message('second ready') });
    prompt.setEditHold(eligibleFirst.id, true);
    loop.settleActive();
    await readyBehind.completion;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(prompt.list().active).toBeUndefined();

    prompt.move(eligibleSecond.id, 0);
    await vi.waitFor(() => expect(prompt.list().active?.id).toBe('eligible-2'));
    const eligibleThird = await prompt.enqueue({ id: 'eligible-3', message: message('third ready') });
    loop.settleActive();
    await eligibleSecond.completion;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(prompt.list().active).toBeUndefined();

    expect(prompt.abort(eligibleFirst.id)).toBe(true);
    await vi.waitFor(() => expect(prompt.list().active?.id).toBe('eligible-3'));
    loop.settleActive();
    await eligibleThird.completion;
    expect(prompt.abort(parked.id)).toBe(true);
  });

  it('respects hasTimingBlocker, media finite tasks, service/question exemptions, and TaskRestorationSettled wake (Bug C)', async () => {
    const { prompt, loop, setActiveTasks, eventBus } = harness({ manualTurnResult: true });
    setActiveTasks([
      { taskId: 'svc-1', description: 'dev server', status: 'running', startedAt: 1, endedAt: null, kind: 'process', lifetime: 'service', command: 'npm run dev', pid: 42, exitCode: null },
      { taskId: 'q-1', description: 'question', status: 'running', startedAt: 1, endedAt: null, kind: 'question', questionCount: 1 },
    ]);
    const unaffected = await prompt.enqueue({ id: 'tasks-done-clear', message: message('service and question do not block'), appendTiming: 'tasks_done' });
    expect(unaffected.state).toBe('running');
    loop.settleActive();
    await unaffected.completion;

    setActiveTasks([
      { taskId: 'media-1', description: 'render clip', status: 'running', startedAt: 1, endedAt: null, kind: 'media', jobId: 'media-job-1', lifetime: 'finite' },
    ]);
    const blockedByMedia = await prompt.enqueue({ id: 'wait-media', message: message('wait for finite media'), appendTiming: 'tasks_done' });
    expect(blockedByMedia.state).toBe('pending');

    setActiveTasks([]);
    eventBus.publish(new TaskRestorationSettled({}));
    await vi.waitFor(() => expect(prompt.list().active?.id).toBe('wait-media'));
    loop.settleActive();
    await blockedByMedia.completion;
  });

  it('lets external Send now fallback bypass deferred appendTiming while preserving pause and external_retry boundaries (Bug D)', async () => {
    const { prompt, setExecutor, externalSteer, externalRun, externalTurns, setActiveTasks } = harness();
    setExecutor('grok-acp');
    externalSteer.mockResolvedValueOnce(false);
    setActiveTasks([{ taskId: 'sub-1', description: 'child', status: 'running', startedAt: 1, endedAt: null, kind: 'agent' }]);

    const active = await prompt.enqueue({ id: 'ext-a', message: message('running') });
    await active.launched;
    const deferredPrompt = await prompt.enqueue({ id: 'ext-deferred', message: message('rush me'), appendTiming: 'subagents_done' });
    await prompt.acceptSteer([deferredPrompt.id]);
    expect(deferredPrompt.deliveryReason).toBe('executor_deferred');

    externalTurns[0]!.finish();
    await active.completion;
    expect((await deferredPrompt.launched)?.id).toBe(201);
    expect(externalRun).toHaveBeenCalledTimes(2);
    externalTurns[1]!.finish();
    await deferredPrompt.completion;
  });

  it('auto-resumes safe restored prompts on TaskRestorationSettled without launching on cold restore or immediate abort (F1)', async () => {
    const first = harness({ manualTurnResult: true });
    await first.dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'safe-restored',
      userMessageId: 'safe-restored',
      createdAt: '2026-01-01T00:00:00.000Z',
      message: message('resume after restore settles'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await first.dispatcher.hooks.onDidRestore.run({});
    expect(first.prompt.list().active).toBeUndefined();
    expect(first.prompt.list().pending.map((item) => item.id)).toEqual(['safe-restored']);
    expect(first.prompt.list().hold).toBeUndefined();

    first.eventBus.publish(new TaskRestorationSettled({}));
    await vi.waitFor(() => expect(first.prompt.list().active?.id).toBe('safe-restored'));
    first.loop.settleActive();
    await vi.waitFor(() => expect(first.prompt.list().active).toBeUndefined());

    const second = harness({ manualTurnResult: true });
    await second.dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'abort-before-settle',
      userMessageId: 'abort-before-settle',
      createdAt: '2026-01-01T00:00:00.000Z',
      message: message('cancel immediately'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await second.dispatcher.hooks.onDidRestore.run({});
    expect(second.prompt.abort('abort-before-settle')).toBe(true);
    second.eventBus.publish(new TaskRestorationSettled({}));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(second.prompt.list().active).toBeUndefined();
    expect(second.prompt.list().pending).toEqual([]);
    expect(second.loop.launches).toEqual([]);

    const third = harness({ manualTurnResult: true });
    await third.dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'restored-a',
      userMessageId: 'restored-a',
      createdAt: '2026-01-01T00:00:00.000Z',
      message: message('first restored'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 0,
      queueIndex: 0,
    }));
    await third.dispatcher.hooks.onDidRestore.run({});
    const appendedB = await third.prompt.enqueue({ id: 'appended-b', message: message('second appended') });
    expect(third.prompt.abort('restored-a')).toBe(true);
    await vi.waitFor(() => expect(third.prompt.list().active?.id).toBe('appended-b'));
    third.loop.settleActive();
    await appendedB.completion;
  });

  it('strips non-rewrite terminal retry receipts and bounds settled retry receipt retention', async () => {
    const { dispatcher, states } = harness();
    const commit = async (promptId: string, receiptMessage: ContextMessage, userMessageId = promptId) => {
      await dispatcher.dispatch(new PromptRetryCommitted({
        promptId,
        fingerprint: `fp-${promptId}`,
        receipt: {
          status: 'queued',
          createdAt: '2026-01-01T00:00:00.000Z',
          appendTiming: 'agent_idle',
          revision: 0,
          userMessageId,
          message: receiptMessage,
          execution: { model: 'example/m' },
          deferredDisabledTools: ['Bash'],
        },
      }));
    };
    const settle = async (promptId: string) => {
      await dispatcher.dispatch(new PromptOutcomeCommitted({
        terminal: { promptId, state: 'completed' },
      }));
    };

    await commit('pending-keep', message('still pending'));
    await commit('peer-1', peerMessage('peer-1', 'from peer'));
    await settle('peer-1');
    const peerEntry = states.get(promptRetryReceiptKey).get('peer-1');
    expect(peerEntry?.settled).toBe(true);
    expect(peerEntry?.receipt.message).toBeUndefined();
    expect(peerEntry?.receipt.execution).toBeUndefined();
    expect(peerEntry?.receipt.deferredDisabledTools).toBeUndefined();
    expect(peerEntry?.receipt.origin).toEqual(peerMessage('peer-1', 'from peer').origin);

    for (let i = 0; i < 6; i++) {
      await commit(`rewrite-${i}`, message(`rewrite ${i}`), `logical-${i}`);
      await settle(`rewrite-${i}`);
    }
    const afterRewrites = states.get(promptRetryReceiptKey);
    expect(afterRewrites.has('rewrite-0')).toBe(false);
    expect(afterRewrites.has('rewrite-1')).toBe(false);
    expect(afterRewrites.get('rewrite-5')?.receipt.message?.content).toEqual([{ type: 'text', text: 'rewrite 5' }]);

    for (let i = 0; i < PROMPT_RETRY_TERMINAL_RETENTION + 4; i++) {
      await commit(`user-${i}`, message(`user ${i}`));
      await settle(`user-${i}`);
    }
    const finalState = states.get(promptRetryReceiptKey);
    expect(finalState.has('pending-keep')).toBe(true);
    expect(finalState.get('pending-keep')?.receipt.message).toBeDefined();
    expect(finalState.has('peer-1')).toBe(false);
    expect(finalState.has('user-0')).toBe(false);
    expect(finalState.has(`user-${PROMPT_RETRY_TERMINAL_RETENTION + 3}`)).toBe(true);
    const settledCount = [...finalState.values()].filter((entry) => entry.settled === true).length;
    expect(settledCount).toBe(PROMPT_RETRY_TERMINAL_RETENTION);
  });

  it('routes inject through the external executor and rejects native retry on external executors without calling loop.enqueue', async () => {
    const { prompt, loop, setExecutor, externalRun, externalTurns } = harness();
    setExecutor('codex-app-server');
    const loopEnqueueSpy = vi.spyOn(loop, 'enqueue');

    const turn = await prompt.inject(message('backgrounded bash notice'), {
      promptId: 'ext-inject-1',
    });
    expect(turn?.id).toBe(200);
    expect(externalRun).toHaveBeenCalledTimes(1);
    expect(loopEnqueueSpy).not.toHaveBeenCalled();

    externalTurns[0]!.finish();
    await new Promise<void>((resolve) => setImmediate(resolve));

    await expect(prompt.retry()).rejects.toMatchObject({
      code: ErrorCodes.REQUEST_INVALID,
    });
    expect(loopEnqueueSpy).not.toHaveBeenCalled();
  });
});
