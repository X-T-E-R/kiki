import { getMaxListeners } from 'node:events';
import { PassThrough, Readable } from 'node:stream';

import { type ToolCall } from '#/kosong/contract/message';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import type { ChatProvider } from '#/kosong/contract/provider';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { emptyUsage } from '#/kosong/contract/usage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IAgentPluginService } from '#/agent/plugin/agentPlugin';

import type { IDisposable } from '#/_base/di/lifecycle';
import { IAgentProfileService } from '#/index';
import { ISessionExecutionControl, type ExecutionResumePoint } from '#/session/executionControl/executionControl';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';
import type { ModelRequestTiming } from '#/kosong/model/modelRequester';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentGoalService } from '#/agent/goal/goal';
import { IAgentLoopService, type Turn } from '#/agent/loop/loop';
import { ContinuationStepRequest, MessageStepRequest } from '#/agent/loop/stepRequest';
import {
  AssistantDelta,
  ThinkingDelta,
  TurnStarted,
  TurnStepInterrupted,
  TurnStepStarted,
} from '#/agent/loop/turnEvents';
import { TurnEnded } from '#/agent/loop/turnOps';
import { RetryStepRequest } from '#/agent/prompt/promptStepRequests';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { TaskNotificationStepRequest } from '#/agent/task/taskService';
import type { ExecutableTool } from '#/tool/toolContract';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { IBashTool } from '#/agent/tools/os/bash/bash';
import { WebSearchTool } from '#/agent/tools/web-search/webSearchTool';
import type { INbSearchService } from '#/app/nbSearch/nbSearch';
import { IAgentUsageService } from '#/agent/usage/usage';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IEventBus } from '#/app/event/eventBus';
import { IThreadMailboxStore } from '#/app/threadCommunication/threadMailboxStore';
import { abortError, userCancellationReason } from '#/_base/utils/abort';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { IFileSystemStorageService, StorageError, StorageErrors } from '#/persistence/interface/storage';
import { WIRE_PROTOCOL_VERSION } from '#/wire/migration/migration';
import { ErrorCodes } from '#/errors';

import {
  agentService,
  appService,
  createTestAgent,
  InMemoryWireRecordPersistence,
  permissionModeServices,
  type TestAgentContext,
  type TestAgentOptions,
  wireRecordPersistenceServices,
} from '../../harness';
import { recordingTelemetry, type TelemetryRecord } from '../../app/telemetry/stubs';

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

type GenerateFn = NonNullable<TestAgentOptions['generate']>;

describe('Agent loop', () => {
  let ctx: TestAgentContext;
  let loop: IAgentLoopService;
  let profile: IAgentProfileService;

  beforeEach(() => {
    ctx = createTestAgent(permissionModeServices('manual'));
    loop = ctx.get(IAgentLoopService);
    profile = ctx.get(IAgentProfileService);
  });

  afterEach(async () => {
    try {
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  });

  it('mirrors native main context tokens after a normal turn completes', async () => {
    const metadata = ctx.get(ISessionMetadata);
    await metadata.registerAgent('main', { type: 'main', model: 'mock' });
    ctx.mockNextResponse({ type: 'text', text: 'Completed response' });
    const receipt = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'Measure this context' }], toolCalls: [] }, { admission: 'newTurn' }));
    const { turn } = await receipt.assigned;
    await turn.result;
    await metadata.drain();
    const tokens = ctx.get(IAgentTokenCountingService).statusSize();
    expect(tokens).toBeGreaterThan(0);
    expect((await metadata.read()).agents?.['main']?.contextTokens).toBe(tokens);
  });

  it('resolves the loop service from the agent scope by interface', () => {
    expect(loop).toBeDefined();
  });

  it('durably pauses at a settled step and resumes the same turn exactly once', async () => {
    const control = ctx.get(ISessionExecutionControl);
    let release!: () => void;
    let reached!: () => void;
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let steps = 0;
    loop.hooks.onDidFinishStep.register('pause-boundary-test', async (step, next) => {
      await next();
      steps++;
      if (step.step === 1) {
        loop.enqueue(new ContinuationStepRequest());
        reached();
        await held;
      }
    });
    ctx.mockNextResponse({ type: 'text', text: 'first result' });
    ctx.mockNextResponse({ type: 'text', text: 'second result' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'work' }] });
    await entered;
    const turnId = loop.status().activeTurnId;
    expect(await control.pause({ operationId: 'pause-once' })).toMatchObject({ phase: 'pausing' });
    expect(steps).toBe(1);
    release();
    await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
    expect(loop.status()).toMatchObject({ activeTurnId: turnId, executionPaused: true });
    expect(loop.hasQueuedWorkPreventingPausedExit?.()).toBe(false);
    const unsaved = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'input after checkpoint' }],
      toolCalls: [], origin: { kind: 'user' } }, { admission: 'activeTurnOnly' }));
    expect(loop.hasQueuedWorkPreventingPausedExit?.()).toBe(true);
    expect(unsaved.abort()).toBe(true);
    expect(loop.hasQueuedWorkPreventingPausedExit?.()).toBe(false);
    expect((await control.pause({ operationId: 'pause-once' })).phase).toBe('paused');
    expect(steps).toBe(1);
    await expect(control.resume({ operationId: 'bad-resume', pauseOperationId: 'stale' })).rejects.toThrow();
    await control.resume({ operationId: 'resume-once', pauseOperationId: 'pause-once' });
    await loop.settled();
    expect(steps).toBe(2);
    expect((await control.resume({ operationId: 'resume-once', pauseOperationId: 'pause-once' })).phase).toBe('running');
    expect(steps).toBe(2);
  });

  it('cancels a pause while the model step is running and ignores its late settlement', async () => {
    const control = ctx.get(ISessionExecutionControl);
    const requester = ctx.get(IAgentLLMRequesterService);
    let releaseModel!: () => void;
    const modelHeld = new Promise<void>(resolve => { releaseModel = resolve; });
    const originalStart = requester.start.bind(requester);
    let firstRequest = true;
    vi.spyOn(requester, 'start').mockImplementation((...args) => {
      const task = originalStart(...args);
      if (!firstRequest) return task;
      firstRequest = false;
      return { ...task, result: (async () => { await modelHeld; return task.result; })() };
    });

    ctx.mockNextResponse({ type: 'text', text: 'first result' });
    ctx.mockNextResponse({ type: 'text', text: 'second result' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'work' }] });
    await vi.waitFor(() => expect(ctx.llmCalls).toHaveLength(1));
    const next = loop.enqueue(new ContinuationStepRequest());

    expect(await control.pause({ operationId: 'pause-during-model' })).toMatchObject({ phase: 'pausing', pauseOperationId: 'pause-during-model' });
    expect(await control.read()).toMatchObject({ phase: 'pausing', pauseOperationId: 'pause-during-model' });
    const cancelled = await control.cancelPause({ operationId: 'cancel-model-pause', pauseOperationId: 'pause-during-model' });
    expect(cancelled).toMatchObject({ phase: 'running', pauseOperationId: 'pause-during-model', cancelPauseOperationId: 'cancel-model-pause' });
    expect(await control.cancelPause({ operationId: 'cancel-model-pause', pauseOperationId: 'pause-during-model' })).toEqual(cancelled);

    releaseModel();
    const turn = (await next.assigned).turn;
    await expect(turn.result).resolves.toMatchObject({ type: 'completed', steps: 2 });
    await loop.settled();

    expect(ctx.llmCalls).toHaveLength(2);
    expect(await control.read()).toMatchObject({ phase: 'running', pauseOperationId: 'pause-during-model', cancelPauseOperationId: 'cancel-model-pause' });
    expect(loop.status().executionPaused).toBe(false);
  });

  it('settles immediately after a cancelled turn commits while execution control is held', async () => {
    const control = ctx.get(ISessionExecutionControl);
    const requester = ctx.get(IAgentLLMRequesterService);
    const modelStarted = deferred();
    const originalStart = requester.start.bind(requester);
    vi.spyOn(requester, 'start').mockImplementation((overrides, onPart, signal) => {
      const task = originalStart(overrides, onPart, signal);
      void task.result.catch(() => undefined);
      modelStarted.resolve();
      return {
        trace: task.trace,
        result: new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      };
    });
    ctx.mockNextResponse({ type: 'text', text: 'never completes' });

    const receipt = loop.enqueue(
      new MessageStepRequest(
        { role: 'user', content: [{ type: 'text', text: 'long step during hot-switch' }], toolCalls: [] },
        { admission: 'newTurn' },
      ),
    );
    const { turn } = await receipt.assigned;
    await modelStarted.promise;

    expect(await control.pause({ operationId: 'pause-held-settle' })).toMatchObject({ phase: 'pausing' });
    expect(control.isHeld()).toBe(true);

    const closeReason = abortError('Session closed');
    loop.cancel(undefined, closeReason);
    await expect(turn.durableResult).resolves.toMatchObject({ type: 'cancelled' });

    const settledWithinBudget = await Promise.race([
      loop.settled().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    expect(settledWithinBudget).toBe(true);
    expect(loop.status()).toMatchObject({ state: 'idle', finalizing: false });
  });

  it('ignores a late canceled pause before a newer pause settles', async () => {
    const control = ctx.get(ISessionExecutionControl);
    const pauseA = deferred();
    const pauseB = deferred();
    const gates = [pauseA, pauseB];
    const pause = vi.fn(async (_signal: AbortSignal): Promise<undefined> => {
      const gate = gates.shift();
      if (gate === undefined) throw new Error('unexpected pause participant call');
      await gate.promise;
      return undefined;
    });
    const participant = control.register('delayed-pause-fixture', { pause, resume: async () => undefined });
    try {
      await expect(control.pause({ operationId: 'pause-A' })).resolves.toMatchObject({ phase: 'pausing', pauseOperationId: 'pause-A' });
      await vi.waitFor(() => expect(pause).toHaveBeenCalledTimes(1));
      await expect(control.cancelPause({ operationId: 'cancel-A', pauseOperationId: 'pause-A' })).resolves.toMatchObject({
        phase: 'running', pauseOperationId: 'pause-A', cancelPauseOperationId: 'cancel-A',
      });

      await expect(control.pause({ operationId: 'pause-B' })).resolves.toMatchObject({ phase: 'pausing', pauseOperationId: 'pause-B' });
      await vi.waitFor(() => expect(pause).toHaveBeenCalledTimes(2));
      pauseA.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await control.read()).toMatchObject({ phase: 'pausing', pauseOperationId: 'pause-B' });

      pauseB.resolve();
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused', pauseOperationId: 'pause-B' }));
      expect(pause).toHaveBeenCalledTimes(2);
    } finally {
      await participant.dispose();
    }
  });

  it('accepts cancel when pause lands concurrently without rerunning the tool or changing the turn', async () => {
    const local = createTestAgent(permissionModeServices('yolo'));
    const localLoop = local.get(IAgentLoopService);
    const localControl = local.get(ISessionExecutionControl);
    const toolStarted = deferred();
    const releaseTool = deferred();
    const secondModelStarted = deferred();
    const releaseSecondModel = deferred();
    let toolRuns = 0;
    let modelRequests = 0;
    const tool: ExecutableTool = {
      name: 'Work',
      foregroundPolicy: 'instant',
      description: 'Perform one test operation.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      resolveExecution: () => ({
        approvalRule: 'Work',
        execute: async () => {
          toolRuns++;
          toolStarted.resolve();
          await releaseTool.promise;
          return { output: 'work complete' };
        },
      }),
    };
    local.get(IAgentProfileService).update({ activeToolNames: ['Work'] });
    local.get(IAgentToolRegistryService).register(tool);
    const requester = local.get(IAgentLLMRequesterService);
    const originalStart = requester.start.bind(requester);
    vi.spyOn(requester, 'start').mockImplementation((...args) => {
      const task = originalStart(...args);
      modelRequests++;
      if (modelRequests !== 2) return task;
      secondModelStarted.resolve();
      return { ...task, result: (async () => { await releaseSecondModel.promise; return task.result; })() };
    });
    local.mockNextResponse({ type: 'function', id: 'call-work', name: 'Work', arguments: '{}' });
    local.mockNextResponse({ type: 'text', text: 'finished after cancel' });
    const ended: TurnEnded[] = [];
    const started: TurnStarted[] = [];
    const bus = local.get(IEventBus);
    const subscriptions = [
      bus.subscribe(TurnStarted, event => started.push(event)),
      bus.subscribe(TurnEnded, event => ended.push(event)),
    ];
    const documents = local.get(IAtomicDocumentStore);
    const originalSet = documents.set.bind(documents);
    const pausedWriteStarted = deferred();
    const releasePausedWrite = deferred();
    const save = vi.spyOn(documents, 'set').mockImplementation(async (scope, key, data) => {
      if (key === 'execution-control.json' && (data as { state?: { phase?: string } }).state?.phase === 'paused') {
        pausedWriteStarted.resolve();
        await releasePausedWrite.promise;
      }
      await originalSet(scope, key, data);
    });

    try {
      const prompt = await local.get(IAgentPromptService).enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'run work' }], toolCalls: [], origin: { kind: 'user' },
      } });
      const turn = await prompt.launched;
      await toolStarted.promise;
      const turnId = turn!.id;
      expect(localLoop.status().activeTurnId).toBe(turnId);

      await expect(localControl.pause({ operationId: 'pause-race' })).resolves.toMatchObject({ phase: 'pausing', pauseOperationId: 'pause-race' });
      releaseTool.resolve();
      await pausedWriteStarted.promise;
      const cancellation = localControl.cancelPause({ operationId: 'cancel-race', pauseOperationId: 'pause-race' });
      let canceled = false;
      void cancellation.then(() => { canceled = true; });
      await Promise.resolve();
      expect(canceled).toBe(false);
      releasePausedWrite.resolve();
      await expect(cancellation).resolves.toMatchObject({ phase: 'running', pauseOperationId: 'pause-race', cancelPauseOperationId: 'cancel-race' });
      await secondModelStarted.promise;
      expect(localLoop.status().activeTurnId).toBe(turnId);
      releaseSecondModel.resolve();
      await expect(turn!.result).resolves.toMatchObject({ type: 'completed', steps: 2 });
      await localLoop.settled();
      await vi.waitFor(() => expect(ended).toHaveLength(1));

      expect(started.map(event => event.turnId)).toEqual([turnId]);
      expect(ended.map(event => event.turnId)).toEqual([turnId]);
      expect(toolRuns).toBe(1);
      expect(local.llmCalls).toHaveLength(2);
      expect(wireLoopEvents(local, 'tool.call')).toHaveLength(1);
    } finally {
      releaseTool.resolve();
      releasePausedWrite.resolve();
      releaseSecondModel.resolve();
      save.mockRestore();
      for (const subscription of subscriptions) await subscription.dispose();
      await local.dispose();
    }
  });

  it('rejects stale pause operations and operation IDs reused for another action', async () => {
    const control = ctx.get(ISessionExecutionControl);
    await control.pause({ operationId: 'pause-current' });
    await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused', pauseOperationId: 'pause-current' }));
    await expect(control.cancelPause({ operationId: 'stale-cancel', pauseOperationId: 'pause-stale' })).rejects.toThrow();
    await expect(control.resume({ operationId: 'pause-current', pauseOperationId: 'pause-current' })).rejects.toThrow();
    await expect(control.cancelPause({ operationId: 'cancel-current', pauseOperationId: 'pause-current' })).resolves.toMatchObject({
      phase: 'running', pauseOperationId: 'pause-current', cancelPauseOperationId: 'cancel-current',
    });
    await expect(control.pause({ operationId: 'cancel-current' })).rejects.toThrow();
  });

  it('drops a resume point when the current turn is canceled during capture flush', async () => {
    const control = ctx.get(ISessionExecutionControl);
    let releaseBoundary!: () => void;
    let boundaryReached!: () => void;
    const boundaryHeld = new Promise<void>(resolve => { releaseBoundary = resolve; });
    const boundaryEntered = new Promise<void>(resolve => { boundaryReached = resolve; });
    const hook = loop.hooks.onDidFinishStep.register('cancel-during-capture', async (step, next) => {
      await next();
      if (step.step !== 1) return;
      loop.enqueue(new ContinuationStepRequest());
      boundaryReached();
      await boundaryHeld;
    });
    const controlDispatcher = ctx.dispatcher;
    const originalFlush = controlDispatcher.flush.bind(controlDispatcher);
    const captureStarted = deferred();
    const releaseCapture = deferred();
    let flushGated = false;
    const flush = vi.spyOn(controlDispatcher, 'flush').mockImplementation(async () => {
      if (control.isPausing() && !flushGated) {
        flushGated = true;
        captureStarted.resolve();
        await releaseCapture.promise;
      }
      await originalFlush();
    });

    try {
      ctx.mockNextResponse({ type: 'text', text: 'cancel during capture' });
      const turn = (await loop.enqueue(nextTurnMessage('cancel during capture')).assigned).turn;
      await boundaryEntered;
      await expect(control.pause({ operationId: 'pause-capture-cancel' })).resolves.toMatchObject({ phase: 'pausing' });
      releaseBoundary();
      await captureStarted.promise;
      expect(await control.read()).toMatchObject({ phase: 'pausing', pauseOperationId: 'pause-capture-cancel' });
      expect(turn.cancel()).toBe(true);
      await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
      releaseCapture.resolve();
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused', pauseOperationId: 'pause-capture-cancel' }));

      const paused = await control.read();
      expect(paused.agents).toEqual([expect.objectContaining({ agentId: 'main', state: 'idle', resumable: false })]);
      expect(control.resumePoint('main')).toBeUndefined();
      await control.resume({ operationId: 'resume-canceled-capture', pauseOperationId: 'pause-capture-cancel' });
      await loop.settled();
      expect(turn.state).toBe('cancelled');
      expect(ctx.llmCalls).toHaveLength(1);
      expect(await control.read()).toMatchObject({ phase: 'running' });
    } finally {
      releaseBoundary();
      releaseCapture.resolve();
      flush.mockRestore();
      await hook.dispose();
    }
  });

  it('invalidates a main capture while another participant keeps the session pausing', async () => {
    const control = ctx.get(ISessionExecutionControl);
    let releaseBoundary!: () => void;
    let boundaryReached!: () => void;
    const boundaryHeld = new Promise<void>(resolve => { releaseBoundary = resolve; });
    const boundaryEntered = new Promise<void>(resolve => { boundaryReached = resolve; });
    const hook = loop.hooks.onDidFinishStep.register('cancel-with-delayed-participant', async (step, next) => {
      await next();
      if (step.step !== 1) return;
      loop.enqueue(new ContinuationStepRequest());
      boundaryReached();
      await boundaryHeld;
    });
    const otherPause = deferred();
    const otherStarted = deferred();
    const other = control.register('other-participant', {
      pause: async () => {
        otherStarted.resolve();
        await otherPause.promise;
        return undefined;
      },
      resume: async () => undefined,
    });
    const controlDispatcher = ctx.dispatcher;
    const originalFlush = controlDispatcher.flush.bind(controlDispatcher);
    const mainCaptured = deferred();
    let captureObserved = false;
    const flush = vi.spyOn(controlDispatcher, 'flush').mockImplementation(async () => {
      const result = await originalFlush();
      if (control.isPausing() && !captureObserved) {
        captureObserved = true;
        mainCaptured.resolve();
      }
      return result;
    });

    try {
      ctx.mockNextResponse({ type: 'text', text: 'main capture' });
      const turn = (await loop.enqueue(nextTurnMessage('main capture')).assigned).turn;
      await boundaryEntered;
      await expect(control.pause({ operationId: 'pause-delayed-participant' })).resolves.toMatchObject({ phase: 'pausing' });
      await otherStarted.promise;
      releaseBoundary();
      await mainCaptured.promise;
      await Promise.resolve();
      expect(turn.cancel()).toBe(true);
      await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
      expect(await control.read()).toMatchObject({ phase: 'pausing', pauseOperationId: 'pause-delayed-participant' });

      otherPause.resolve();
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused', pauseOperationId: 'pause-delayed-participant' }));
      const paused = await control.read();
      expect(paused.agents).toEqual(expect.arrayContaining([
        expect.objectContaining({ agentId: 'main', state: 'idle', resumable: false }),
        expect.objectContaining({ agentId: 'other-participant', state: 'idle', resumable: false }),
      ]));
      expect(control.resumePoint('main')).toBeUndefined();
      await control.resume({ operationId: 'resume-delayed-participant', pauseOperationId: 'pause-delayed-participant' });
      await loop.settled();
      expect(turn.state).toBe('cancelled');
      expect(ctx.llmCalls).toHaveLength(1);
    } finally {
      releaseBoundary();
      otherPause.resolve();
      flush.mockRestore();
      await other.dispose();
      await hook.dispose();
    }
  });

  it('does not resume a canceled turn from a stale execution point after restore', async () => {
    const documents = ctx.get(IAtomicDocumentStore);
    const session = ctx.get(ISessionContext);
    let stepStarted!: () => void;
    const started = new Promise<void>(resolve => { stepStarted = resolve; });
    const hook = loop.hooks.onWillBeginStep.register('cancelled-turn-document', async (hookContext, next) => {
      if (hookContext.step === 1) {
        stepStarted();
        await new Promise<void>(resolve => hookContext.signal.addEventListener('abort', () => resolve(), { once: true }));
      }
      await next();
    });

    try {
      ctx.mockNextResponse({ type: 'text', text: 'must not execute' });
      const turn = (await loop.enqueue(nextTurnMessage('cancelled turn')).assigned).turn;
      await started;
      expect(turn.cancel()).toBe(true);
      await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
      await loop.settled();
      await hook.dispose();

      const point: ExecutionResumePoint = {
        turnId: turn.id,
        completedSteps: 0,
        seed: { input: [{ type: 'text', text: 'cancelled turn' }], origin: { kind: 'user' } },
        binding: structuredClone(profile.data()),
      };
      const state = {
        phase: 'paused' as const,
        pauseOperationId: 'legacy-pause',
        pausedAt: new Date().toISOString(),
        agents: [{ agentId: 'main', state: 'paused' as const, resumable: true, turnId: turn.id }],
      };
      await documents.set(session.scope(), 'execution-control.json', {
        version: 1,
        checkpointComplete: true,
        state,
        points: { main: point },
        receipts: { 'legacy-pause': { action: 'pause', state } },
      });
      const persisted = await ctx.persistedWireRecords();
      const records = persisted[0]?.type === 'metadata' ? persisted : [
        { type: 'metadata' as const, protocol_version: WIRE_PROTOCOL_VERSION, created_at: Date.now() },
        ...persisted,
      ];
      const mailbox = {
        _serviceBrand: undefined,
        readMessages: async () => ({ items: [] }),
        acceptMessage: async () => { throw new Error('unused mailbox operation'); },
        claimNext: async () => undefined,
        acknowledgeDelivery: async () => false,
        markUndeliverable: async () => false,
        cancelProducer: async () => 0,
        listPendingTargets: async () => [],
        appendActivity: async input => ({ seq: 0, epoch: 'test', kind: input.kind, at: 0, reason: input.reason }),
        readActivity: async () => ({ epoch: 'test', latestSeq: 0, activities: [] }),
        getWorkspaceOverride: async () => undefined,
        setWorkspaceOverride: async () => {},
        clearWorkspaceOverride: async () => {},
        close: async () => {},
      } satisfies IThreadMailboxStore;
      const resumed = createTestAgent(
        { autoConfigure: false },
        permissionModeServices('manual'),
        appService(IAtomicDocumentStore, documents),
        appService(IThreadMailboxStore, mailbox),
        wireRecordPersistenceServices(new InMemoryWireRecordPersistence(records)),
      );
      try {
        resumed.configure();
        await resumed.restorePersisted();
        const resumedControl = resumed.get(ISessionExecutionControl);
        await resumedControl.ready();
        expect(await resumedControl.read()).toMatchObject({ phase: 'paused', pauseOperationId: 'legacy-pause' });
        await resumedControl.resume({ operationId: 'legacy-resume', pauseOperationId: 'legacy-pause' });
        await resumed.get(IAgentLoopService).settled();
        expect(resumed.llmCalls).toHaveLength(0);
        expect(await resumedControl.read()).toMatchObject({ phase: 'running' });
      } finally {
        await resumed.dispose();
      }
    } finally {
      await hook.dispose();
    }
  });

  it('holds queued prompts and the user-paused Goal until explicit execution resume', async () => {
    const control = ctx.get(ISessionExecutionControl);
    const goals = ctx.get(IAgentGoalService);
    await goals.createGoal({ objective: 'preserve user intent', initialStatus: 'paused' });
    await control.pause({ operationId: 'queue-pause' });
    await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
    ctx.mockNextResponse({ type: 'text', text: 'queued work completed' });
    const prompt = await ctx.get(IAgentPromptService).enqueue({ id: 'held-prompt', waitForLaunch: false,
      message: { role: 'user', content: [{ type: 'text', text: 'accepted while paused' }], toolCalls: [], origin: { kind: 'user' } } });
    expect(prompt.state).toBe('pending');
    expect(ctx.llmCalls).toHaveLength(0);
    expect(await ctx.get(IAtomicDocumentStore).get(ctx.get(ISessionContext).scope(), 'execution-control.json')).toMatchObject({ requiredAgents: ['main'] });
    await control.resume({ operationId: 'queue-resume', pauseOperationId: 'queue-pause' });
    await prompt.completion;
    await loop.settled();
    expect(ctx.llmCalls).toHaveLength(1);
    expect(goals.getGoal().goal?.status).toBe('paused');
  });

  it('keeps a failed pause held and retries only its original operation', async () => {
    const control = ctx.get(ISessionExecutionControl);
    const pause = vi.fn().mockRejectedValueOnce(new Error('fixture checkpoint failed')).mockResolvedValue(undefined);
    const participant = control.register('checkpoint-fixture', { pause, resume: async () => undefined });
    try {
      await control.pause({ operationId: 'failed-pause' });
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'failed', error: 'fixture checkpoint failed' }));
      expect(control.isHeld()).toBe(true);
      await expect(control.resume({ operationId: 'unsafe-resume', pauseOperationId: 'failed-pause' })).rejects.toThrow();
      await expect(control.pause({ operationId: 'replacement-pause' })).rejects.toThrow();
      await control.pause({ operationId: 'failed-pause' });
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
      expect(pause).toHaveBeenCalledTimes(2);
      await control.resume({ operationId: 'safe-resume', pauseOperationId: 'failed-pause' });
      expect(control.isHeld()).toBe(false);
    } finally { await participant.dispose(); }
  });

  it('retains the hold after a checkpoint write fails and retries without model work', async () => {
    const control = ctx.get(ISessionExecutionControl);
    await control.ready();
    const documents = ctx.get(IAtomicDocumentStore);
    const original = documents.set.bind(documents);
    const save = vi.spyOn(documents, 'set').mockImplementation(async (scope, key, data) => {
      if (key === 'execution-control.json' && (data as { state?: { phase?: string } }).state?.phase === 'paused') {
        throw new Error('fixture checkpoint write failed');
      }
      await original(scope, key, data);
    });
    try {
      await control.pause({ operationId: 'write-failed-pause' });
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'failed', error: 'fixture checkpoint write failed' }));
      expect(control.isHeld()).toBe(true);
      expect(ctx.llmCalls).toHaveLength(0);
      await expect(control.resume({ operationId: 'no-unknown-replay', pauseOperationId: 'write-failed-pause' })).rejects.toThrow();
      save.mockRestore();
      await control.pause({ operationId: 'write-failed-pause' });
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
      await control.resume({ operationId: 'saved-resume', pauseOperationId: 'write-failed-pause' });
      expect(ctx.llmCalls).toHaveLength(0);
    } finally { save.mockRestore(); }
  });

  it.each(['pausing', 'resuming', 'running'] as const)('keeps a failed %s metadata publication held and retryable', async (phase) => {
    const control = ctx.get(ISessionExecutionControl);
    await control.ready();
    if (phase !== 'pausing') {
      await control.pause({ operationId: 'projection-pause' });
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
    }
    const metadata = ctx.get(ISessionMetadata);
    const update = metadata.update.bind(metadata);
    const publication = vi.spyOn(metadata, 'update').mockImplementation(async patch => {
      if (patch.executionPhase === phase) throw new Error('fixture execution projection failed');
      return update(patch);
    });
    try {
      await expect(phase === 'pausing' ? control.pause({ operationId: 'projection-pause' })
        : control.resume({ operationId: 'projection-resume', pauseOperationId: 'projection-pause' })).rejects.toThrow('fixture execution projection failed');
      expect(await control.read()).toMatchObject({ phase: 'failed', error: 'fixture execution projection failed' });
      expect(control.isHeld()).toBe(true);
      expect(ctx.llmCalls).toHaveLength(0);
      publication.mockRestore();
      if (phase === 'pausing') {
        await control.pause({ operationId: 'projection-pause' });
        await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
      }
      await control.resume({ operationId: 'projection-resume', pauseOperationId: 'projection-pause' });
      expect(await control.read()).toMatchObject({ phase: 'running' });
      expect(await metadata.read()).toMatchObject({ executionPhase: 'running' });
      expect(ctx.llmCalls).toHaveLength(0);
    } finally { publication.mockRestore(); }
  });

  it('keeps settled pending while an admission is held', async () => {
    const admission = loop.tryAcquireQuiescence();
    expect(admission).toBeDefined();
    let settled = false;
    const waiting = loop.settled().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await admission!.dispose();
    await waiting;
    expect(settled).toBe(true);
  });

  it('invalidates work after standalone admission and cancellation without a turn event', () => {
    const snapshots: boolean[] = [];
    const subscription = loop.onDidChangeWork!(() => snapshots.push(loop.status().hasPendingRequests));
    try {
      const receipt = loop.enqueue(new MessageStepRequest({ role: 'user', content: [], toolCalls: [] }));
      expect(snapshots).toEqual([true]);
      receipt.abort();
      expect(snapshots).toEqual([true, false]);
    } finally {
      subscription.dispose();
    }
  });

  it('preserves standalone steps for a prepared turn without relaxing history quiescence', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'prepared turn' });
    ctx.mockNextResponse({ type: 'text', text: 'standalone step' });
    const standalone = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'standalone' }], toolCalls: [] }));
    expect(loop.tryAcquireQuiescence()).toBeUndefined();
    const admission = loop.tryAcquireQuiescence({ pendingSteps: 'preserve' });
    expect(admission).toBeDefined();
    const prepared = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'prepared' }], toolCalls: [] }, { admission: 'newTurn' }), { at: 'head' });
    expect(loop.status().state).toBe('idle');
    await admission!.dispose();
    const turn = (await prepared.assigned).turn;
    expect((await standalone.assigned).turn.id).toBe(turn.id);
    expect((await turn.result).type).toBe('completed');
  });

  it('runs a text-only agent turn from prompt to completion', async () => {
    profile.update({ activeToolNames: [] });
    await ctx.get(IAgentPluginService).refreshSessionStartAtSafeBoundary();

    ctx.mockNextResponse({ type: 'think', think: '<think-1>' }, { type: 'text', text: '<text-1>' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });

    expect(await ctx.untilTurnEnd()).toMatchInlineSnapshot(`
      [wire] tools.set_active_tools      { "names": [], "time": "<time>" }
      [wire] plugin.session_start        { "content": null, "time": "<time>" }
      [wire] prompt.accepted             { "promptId": "<msg-1>", "time": "<time>" }
      [emit] prompt.enqueued             { "time": "<time>", "schemaVersion": 1, "promptId": "<msg-1>", "userMessageId": "<msg-1>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running" }
      [emit] prompt.submitted            { "time": "<time>", "agentId": "main", "promptId": "<msg-1>", "userMessageId": "<msg-1>", "status": "running", "content": [ { "type": "text", "text": "Hello" } ], "createdAt": "<time>", "appendTiming": "agent_idle", "revision": 0 }
      [wire] prompt.enqueued             { "schemaVersion": 1, "promptId": "<msg-1>", "userMessageId": "<msg-1>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running", "time": "<time>" }
      [wire] prompt.launch_committed     { "launchId": "<uuid-1>", "promptId": "<msg-1>", "revision": 0, "committedAt": "<time>", "time": "<time>" }
      [wire] turn.prompt                 { "turnId": 0, "promptId": "<msg-1>", "input": [ { "type": "text", "text": "Hello" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false, "time": "<time>" }
      [emit] turn.prompt                 { "time": "<time>", "turnId": 0, "promptId": "<msg-1>", "input": [ { "type": "text", "text": "Hello" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false }
      [emit] turn.started                { "time": "<time>", "parentReceiptManaged": false, "turnId": 0, "origin": { "kind": "user" }, "prompt": "Hello", "promptId": "<msg-1>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 0, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] prompt.started              { "time": "<time>", "agentId": "main", "promptId": "<msg-1>" }
      [emit] context.append_message      { "time": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-1>", "messageId": "<msg-1>", "turnId": 0, "stepId": "<uuid-2>", "step": 1, "deliveredAt": "<time>", "origin": "user" } }
      [emit] context.spliced             { "time": "<time>", "start": 0, "deleteCount": 0, "messages": [ { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } } ] }
      [wire] context.append_message      { "message": { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-1>", "messageId": "<msg-1>", "turnId": 0, "stepId": "<uuid-2>", "step": 1, "deliveredAt": "<time>", "origin": "user" }, "time": "<time>" }
      [emit] turn.step.started           { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.begin", "uuid": "<uuid-2>", "turnId": "0", "step": 1 } }
      [wire] context.append_loop_event   { "event": { "type": "step.begin", "uuid": "<uuid-2>", "turnId": "0", "step": 1 }, "time": "<time>" }
      [wire] llm.tools_snapshot          { "hash": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", "tools": [], "time": "<time>" }
      [wire] llm.request                 { "kind": "loop", "provider": "openai", "protocol": "openai", "protocol_source": "vendor", "model": "mock-model", "modelAlias": "mock-model", "thinkingEffort": "off", "maxTokens": 1000000, "toolSelect": false, "systemPromptHash": "ec9c34379c88babbc468ef2f3e0e08cd2f422c8c4a910664fb8bb394d703a575", "toolsHash": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", "messageCount": 1, "turnStep": "0.1", "anchorApplied": false, "cognitionRevision": 1, "time": "<time>" }
      [emit] thinking.delta              { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "partId": "<uuid-3>", "delta": "<think-1>", "responseInstanceId": "<uuid-4>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "thinking", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] assistant.delta             { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "partId": "<uuid-5>", "delta": "<text-1>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "assistant", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] usage.record                { "model": "mock-model", "usage": { "inputOther": 3, "output": 8, "inputCacheRead": 0, "inputCacheCreation": 0 }, "usageScope": "turn", "turnId": 0, "agentId": "main", "provider": "test-provider", "modelAlias": "mock-model", "executorId": "native", "usageKnown": true, "time": "<time>" }
      [emit] agent.status.updated        { "time": "<time>", "usage": { "byModel": { "mock-model": { "inputOther": 3, "output": 8, "inputCacheRead": 0, "inputCacheCreation": 0 } }, "total": { "inputOther": 3, "output": 8, "inputCacheRead": 0, "inputCacheCreation": 0 }, "currentTurn": { "inputOther": 3, "output": 8, "inputCacheRead": 0, "inputCacheCreation": 0 } } }
      [wire] token_counting.measured     { "length": 2, "tokens": 11, "time": "<time>" }
      [emit] agent.status.updated        { "time": "<time>", "contextTokens": 11 }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "content.part", "uuid": "<uuid-3>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "think", "think": "<think-1>" }, "responseInstanceId": "<uuid-4>" } }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "content.part", "uuid": "<uuid-5>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "text", "text": "<text-1>" }, "responseInstanceId": "<uuid-4>" } }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.end", "uuid": "<uuid-2>", "turnId": "0", "step": 1, "finishReason": "end_turn", "usage": { "inputOther": 3, "output": 8, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-1", "providerFinishReason": "completed", "rawFinishReason": "stop" } }
      [emit] turn.step.completed         { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "usage": { "inputOther": 3, "output": 8, "inputCacheRead": 0, "inputCacheCreation": 0 }, "finishReason": "end_turn", "providerFinishReason": "completed", "rawFinishReason": "stop" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] context.append_loop_event   { "event": { "type": "content.part", "uuid": "<uuid-3>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "think", "think": "<think-1>" }, "responseInstanceId": "<uuid-4>" }, "time": "<time>" }
      [wire] context.append_loop_event   { "event": { "type": "content.part", "uuid": "<uuid-5>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "text", "text": "<text-1>" }, "responseInstanceId": "<uuid-4>" }, "time": "<time>" }
      [wire] context.append_loop_event   { "event": { "type": "step.end", "uuid": "<uuid-2>", "turnId": "0", "step": 1, "finishReason": "end_turn", "usage": { "inputOther": 3, "output": 8, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-1", "providerFinishReason": "completed", "rawFinishReason": "stop" }, "time": "<time>" }
      [wire] turn.ended                  { "turnId": 0, "reason": "completed", "time": "<time>" }
      [emit] turn.ended                  { "time": "<time>", "turnId": 0, "reason": "completed" }
    `);
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
    system: <system-prompt>
    tools: []
    messages:
      user: text "Hello"
  `);
  });

  it('streams native model images with the same part identity as durable content, without putting bytes in text', async () => {
    const events: AssistantDelta[] = [];
    const subscription = ctx.get(IEventBus).subscribe(AssistantDelta, (event) => events.push(event));
    const image = { type: 'image_url' as const, imageUrl: { url: 'data:image/png;base64,iVBORw0KGgo=', name: 'answer.png' } };
    try {
      ctx.mockNextResponse({ type: 'text', text: 'Here is the image.' }, image, { type: 'text', text: 'Done.' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Draw an image' }] });
      await ctx.untilTurnEnd();
      expect(events.map((event) => event.delta)).toEqual(['Here is the image.', '', 'Done.']);
      const media = events.filter((event) => event.part?.type === 'image_url');
      expect(media).toHaveLength(1);
      expect(media[0]?.part).toEqual(image);
      const persisted = await ctx.persistedWireRecords();
      const content = persisted.filter((record) => record.type === 'context.append_loop_event')
        .map((record) => record['event'] as { type: string; uuid?: string; part?: { type: string } });
      expect(content.find((event) => event.type === 'content.part' && event.part?.type === 'image_url')?.uuid).toBe(media[0]?.partId);
      expect(new Set(events.map((event) => event.partId)).size).toBe(3);
    } finally {
      await subscription.dispose();
    }
  });

  it('merges text deltas across a vacuous reasoning part instead of splitting the text', async () => {
    const assistantDeltas: AssistantDelta[] = [];
    const thinkingDeltas: ThinkingDelta[] = [];
    const bus = ctx.get(IEventBus);
    const subscriptions = [
      bus.subscribe(AssistantDelta, (event) => assistantDeltas.push(event)),
      bus.subscribe(ThinkingDelta, (event) => thinkingDeltas.push(event)),
    ];
    try {
      ctx.mockNextResponse(
        { type: 'text', text: 'Hello, ' },
        { type: 'think', think: '' },
        { type: 'text', text: 'world' },
      );
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
      await ctx.untilTurnEnd();
    } finally {
      for (const subscription of subscriptions) await subscription.dispose();
    }

    expect(assistantDeltas.map((event) => event.delta)).toEqual(['Hello, ', 'world']);
    expect(new Set(assistantDeltas.map((event) => event.partId)).size).toBe(1);
    expect(thinkingDeltas).toHaveLength(0);
  });

  it('stores empty signed thinking without emitting an empty thinking delta', async () => {
    const thinkingDeltas: ThinkingDelta[] = [];
    const subscription = ctx.get(IEventBus).subscribe(ThinkingDelta, (event) => thinkingDeltas.push(event));
    try {
      ctx.mockNextResponse(
        { type: 'text', text: 'Answer' },
        { type: 'think', think: '' },
        { type: 'think', think: '', encrypted: 'sig-example' },
      );
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
      await ctx.untilTurnEnd();
      expect(thinkingDeltas).toEqual([]);
      expect(ctx.contextData().history.flatMap((message) => message.content)).toContainEqual(expect.objectContaining({ type: 'think', think: '', encrypted: 'sig-example' }));
    } finally {
      await subscription.dispose();
    }
  });

  it('persists a turn.ended wire record with the end reason and duration', async () => {
    profile.update({ activeToolNames: [] });

    ctx.mockNextResponse({ type: 'text', text: 'done' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    await ctx.untilTurnEnd();

    const record = (await ctx.persistedWireRecords()).find((entry) => entry.type === 'turn.ended');
    expect(record).toMatchObject({ turnId: 0, reason: 'completed' });
    expect(record?.['durationMs']).toEqual(expect.any(Number));
    expect(record?.['time']).toEqual(expect.any(Number));
  });

  it('awaits the wire flush before the turn exits so the streamed step is durable', async () => {
    profile.update({ activeToolNames: [] });

    const wire = ctx.wire;
    const originalFlush = wire.flush.bind(wire);
    let releaseFlush!: () => void;
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    let flushObserved = false;
    wire.flush = async () => {
      if (loop.status().finalizing) {
        await flushGate;
        flushObserved = true;
      }
      return originalFlush();
    };

    ctx.mockNextResponse({ type: 'think', think: '<think-1>' }, { type: 'text', text: '<text-1>' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    let ended = false;
    const untilEnd = ctx.untilTurnEnd().then(() => { ended = true; });
    await vi.waitFor(() => expect(loop.status().finalizing).toBe(true));
    expect(ended).toBe(false);
    expect(flushObserved).toBe(false);
    expect(loop.tryAcquireQuiescence()).toBeUndefined();
    let settled = false;
    const settling = loop.settled().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseFlush();
    await untilEnd;
    await settling;
    expect(flushObserved).toBe(true);

    const persisted = await ctx.persistedWireRecords();
    const contentParts = persisted.filter(
      (entry) =>
        entry.type === 'context.append_loop_event' &&
        (entry as { event?: { type?: string } }).event?.type === 'content.part',
    );
    expect(contentParts).toHaveLength(2);
    expect(
      contentParts.some((entry) => JSON.stringify(entry).includes('"type":"think"')),
    ).toBe(true);
    expect(
      contentParts.some((entry) => JSON.stringify(entry).includes('"type":"text"')),
    ).toBe(true);
  });

  it('holds notification admissions and reports persistence failure separately from completed execution', async () => {
    profile.update({ activeToolNames: [] });
    const originalFlush = ctx.wire.flush.bind(ctx.wire);
    ctx.wire.flush = async () => { throw new Error('disk unavailable'); };
    ctx.mockNextResponse({ type: 'text', text: 'computed result' });
    const events: TurnEnded[] = [];
    const subscription = ctx.get(IEventBus).subscribe(TurnEnded, (event) => events.push(event));
    const first = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'compute' }], toolCalls: [] }, { admission: 'newTurn' }));
    const { turn } = await first.assigned;
    let idle = false;
    const idleWait = loop.settled().then(() => { idle = true; });
    const failedWait = expect(loop.settled({ rejectOnPersistenceFailure: true })).rejects.toMatchObject({
      details: { turnId: turn.id, executionOutcome: 'completed', persistenceOutcome: 'failed' },
    });
    await expect(turn.result).rejects.toMatchObject({ details: { executionOutcome: 'completed', persistenceOutcome: 'failed' } });
    await failedWait;
    await expect(loop.settled({ rejectOnPersistenceFailure: true })).rejects.toMatchObject({ details: { persistenceOutcome: 'failed' } });
    await expect(loop.recoverPersistence({ throwOnFailure: true })).rejects.toMatchObject({ details: { persistenceOutcome: 'failed' } });
    expect(idle).toBe(false);
    expect(loop.status()).toMatchObject({ state: 'running', finalizing: true, persistenceFailure: { executionOutcome: 'completed' } });
    expect(loop.tryAcquireQuiescence()).toBeUndefined();
    expect(events).toEqual([]);
    ctx.mockNextResponse({ type: 'text', text: 'notification handled' });
    const notification = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'notification' }], toolCalls: [] }, { admission: 'activeOrNewTurn' }));
    let assigned = false;
    void notification.assigned.then(() => { assigned = true; });
    await Promise.resolve();
    expect(assigned).toBe(false);
    ctx.wire.flush = originalFlush;
    expect(await loop.recoverPersistence()).toBe(true);
    const next = (await notification.assigned).turn;
    expect(next.id).not.toBe(turn.id);
    expect((await next.result).type).toBe('completed');
    await idleWait;
    expect(idle).toBe(true);
    expect(events.map((event) => event.turnId)).toEqual([turn.id, next.id]);
    await subscription.dispose();
  });

  it('automatically recovers a transient final flush without replaying execution', async () => {
    profile.update({ activeToolNames: [] });
    const originalFlush = ctx.wire.flush.bind(ctx.wire);
    let failures = 0;
    ctx.wire.flush = async () => {
      if (failures++ === 0) throw new Error('transient flush');
      await originalFlush();
    };
    ctx.mockNextResponse({ type: 'text', text: 'done once' });
    const receipt = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'compute' }], toolCalls: [] }, { admission: 'newTurn' }));
    expect((await (await receipt.assigned).turn.result).type).toBe('completed');
    expect(failures).toBeGreaterThanOrEqual(2);
    expect(loop.status().state).toBe('idle');
    ctx.wire.flush = originalFlush;
  });

  it('keeps a real prompt active until concurrent persistence recovery commits its original result once', async () => {
    profile.update({ activeToolNames: [] });
    const prompts = ctx.get(IAgentPromptService);
    const originalFlush = ctx.wire.flush.bind(ctx.wire);
    let failFinalFlush = true;
    ctx.wire.flush = async () => {
      if (failFinalFlush && loop.status().finalizing) throw new Error('final cut unavailable');
      await originalFlush();
    };
    const ended: TurnEnded[] = [];
    const subscription = ctx.get(IEventBus).subscribe(TurnEnded, (event) => ended.push(event));
    ctx.mockNextResponse({ type: 'text', text: 'computed once' });
    const handle = await prompts.enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'compute' }], toolCalls: [], origin: { kind: 'user' } } });
    const turn = await handle.launched;
    await expect(turn!.result).rejects.toMatchObject({ details: { executionOutcome: 'completed', persistenceOutcome: 'failed' } });
    let completed = false;
    void handle.completion.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(prompts.list().active?.id).toBe(handle.id);
    expect(ctx.allEvents.filter((event) => event.event === 'prompt.completed' || event.event === 'prompt.aborted')).toEqual([]);
    expect(ended).toEqual([]);
    failFinalFlush = false;
    expect(await Promise.all([loop.recoverPersistence(), loop.recoverPersistence()])).toEqual([true, true]);
    expect(await handle.completion).toMatchObject({ promptId: handle.id, state: 'completed', result: { type: 'completed', steps: 1 } });
    expect(prompts.list().active).toBeUndefined();
    expect(ended).toHaveLength(1);
    expect((await ctx.persistedWireRecords()).filter((entry) => entry.type === 'llm.request')).toHaveLength(1);
    await subscription.dispose();
    ctx.wire.flush = originalFlush;
  });

  it('automatically finalizes a real prompt after two flush failures without repeating execution', async () => {
    profile.update({ activeToolNames: [] });
    const prompts = ctx.get(IAgentPromptService);
    const originalFlush = ctx.wire.flush.bind(ctx.wire);
    let finalFlushes = 0;
    ctx.wire.flush = async () => {
      if (loop.status().finalizing && finalFlushes++ < 2) throw new Error('temporary final flush unavailable');
      await originalFlush();
    };
    const ended: TurnEnded[] = [];
    const subscription = ctx.get(IEventBus).subscribe(TurnEnded, (event) => ended.push(event));
    ctx.mockNextResponse({ type: 'text', text: 'computed once' });
    const handle = await prompts.enqueue({ id: 'automatic-finalization', message: { role: 'user', content: [{ type: 'text', text: 'compute once' }], toolCalls: [] } });
    const turn = await handle.launched;
    await expect(turn!.result).rejects.toMatchObject({ details: { executionOutcome: 'completed', persistenceOutcome: 'failed' } });
    expect(ended).toEqual([]);
    expect(loop.status().finalizing).toBe(true);
    expect((await handle.completion).state).toBe('completed');
    expect(loop.status()).toMatchObject({ state: 'idle', finalizing: false });
    expect(prompts.list().active).toBeUndefined();
    expect(ended).toHaveLength(1);
    expect(ctx.llmCalls).toHaveLength(1);
    expect((await ctx.persistedWireRecords()).filter((entry) => entry.type === 'turn.ended')).toHaveLength(1);
    await subscription.dispose();
    ctx.wire.flush = originalFlush;
  });

  function ebusyAppendError(): StorageError {
    return new StorageError(StorageErrors.codes.STORAGE_IO_FAILED, 'storage append failed: unrecognized I/O error', {
      details: { path: 'agents/main/wire.jsonl', op: 'append', errno: 'EBUSY', committed: false },
      cause: Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY', syscall: 'open' }),
    });
  }

  it('does not leave a detached EBUSY turn-end rejection unhandled', async () => {
    profile.update({ activeToolNames: [] });
    const originalFlush = ctx.wire.flush.bind(ctx.wire);
    let failing = true;
    ctx.wire.flush = async () => {
      if (failing && loop.status().finalizing) throw ebusyAppendError();
      await originalFlush();
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => { unhandled.push(error); };
    process.on('unhandledRejection', onUnhandled);
    try {
      ctx.mockNextResponse({ type: 'text', text: 'computed once' });
      const receipt = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'compute' }], toolCalls: [] }, { admission: 'newTurn' }));
      const turn = (await receipt.assigned).turn;
      await vi.waitFor(() => {
        expect(loop.status().persistenceFailure?.executionOutcome).toBe('completed');
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(ctx.llmCalls).toHaveLength(1);
      expect(loop.status()).toMatchObject({ state: 'running', finalizing: true });
      await expect(turn.result).rejects.toMatchObject({ details: { executionOutcome: 'completed', persistenceOutcome: 'failed' } });
      failing = false;
      expect(await loop.recoverPersistence()).toBe(true);
      expect(loop.status().persistenceFailure).toBeUndefined();
      expect(ctx.llmCalls).toHaveLength(1);
      expect((await ctx.persistedWireRecords()).filter((entry) => entry.type === 'turn.ended')).toHaveLength(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      ctx.wire.flush = originalFlush;
    }
  });

  it('does not leave a prompted EBUSY turn-end rejection unhandled before the prompt observes it', async () => {
    profile.update({ activeToolNames: [] });
    const prompts = ctx.get(IAgentPromptService);
    const originalFlush = ctx.wire.flush.bind(ctx.wire);
    let failing = true;
    ctx.wire.flush = async () => {
      if (failing && loop.status().finalizing) throw ebusyAppendError();
      await originalFlush();
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => { unhandled.push(error); };
    process.on('unhandledRejection', onUnhandled);
    try {
      ctx.mockNextResponse({ type: 'text', text: 'computed once' });
      const handle = await prompts.enqueue({ id: 'ebusy-prompt', message: { role: 'user', content: [{ type: 'text', text: 'compute' }], toolCalls: [] } });
      await vi.waitFor(() => {
        expect(loop.status().persistenceFailure?.executionOutcome).toBe('completed');
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(ctx.llmCalls).toHaveLength(1);
      expect(prompts.list().active?.id).toBe(handle.id);
      failing = false;
      expect(await loop.recoverPersistence()).toBe(true);
      expect((await handle.completion).state).toBe('completed');
      expect(ctx.llmCalls).toHaveLength(1);
      expect((await ctx.persistedWireRecords()).filter((entry) => entry.type === 'turn.ended')).toHaveLength(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      ctx.wire.flush = originalFlush;
    }
  });

  it('does not leave an idle prompt injection turn-end rejection unhandled when the caller drops the turn result', async () => {
    profile.update({ activeToolNames: [] });
    const prompts = ctx.get(IAgentPromptService);
    const originalFlush = ctx.wire.flush.bind(ctx.wire);
    let failing = true;
    ctx.wire.flush = async () => {
      if (failing && loop.status().finalizing) throw ebusyAppendError();
      await originalFlush();
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => { unhandled.push(error); };
    process.on('unhandledRejection', onUnhandled);
    try {
      ctx.mockNextResponse({ type: 'text', text: 'computed once' });
      const turn = await prompts.inject({
        role: 'user',
        content: [{ type: 'text', text: 'background note' }],
        toolCalls: [],
        origin: { kind: 'injection', variant: 'shell_command_backgrounded' },
      });
      await vi.waitFor(() => {
        expect(loop.status().persistenceFailure?.executionOutcome).toBe('completed');
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(turn?.id).toBe(loop.status().activeTurnId);
      expect(prompts.list().active).toBeUndefined();
      expect(prompts.list().pending).toEqual([]);
      expect(ctx.llmCalls).toHaveLength(1);
      expect(loop.status()).toMatchObject({ state: 'running', finalizing: true });
      failing = false;
      expect(await loop.recoverPersistence()).toBe(true);
      expect(loop.status().persistenceFailure).toBeUndefined();
      expect(ctx.llmCalls).toHaveLength(1);
      expect((await ctx.persistedWireRecords()).filter((entry) => entry.type === 'turn.ended')).toHaveLength(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      ctx.wire.flush = originalFlush;
    }
  });

  it('recovers an uncommitted wire append after more than eight EBUSY failures without replaying the model', async () => {
    const storage = new InMemoryStorageService();
    const local = createTestAgent(
      permissionModeServices('manual'),
      appService(IFileSystemStorageService, storage),
      appService(IAppendLogStore, new AppendLogStore(storage)),
    );
    const localLoop = local.get(IAgentLoopService);
    local.get(IAgentProfileService).update({ activeToolNames: [] });
    const prompts = local.get(IAgentPromptService);
    const scope = local.get(IAgentScopeContext).scope();
    const originalAppend = storage.append.bind(storage);
    let attempts = 0;
    let blocked = true;
    storage.append = async (storageScope, key, data, options) => {
      if (blocked && key === 'wire.jsonl' && localLoop.status().finalizing) {
        attempts += 1;
        throw ebusyAppendError();
      }
      await originalAppend(storageScope, key, data, options);
    };
    try {
      local.mockNextResponse({ type: 'text', text: 'computed once' });
      const handle = await prompts.enqueue({ id: 'ebusy-store', message: { role: 'user', content: [{ type: 'text', text: 'compute' }], toolCalls: [] } });
      await vi.waitFor(() => {
        expect(localLoop.status().persistenceFailure?.executionOutcome).toBe('completed');
      }, { timeout: 5_000 });
      for (let i = 0; i < 12; i += 1) {
        expect(await localLoop.recoverPersistence()).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(attempts).toBeGreaterThan(8);
      expect(local.llmCalls).toHaveLength(1);
      const stalled = attempts;
      expect(await localLoop.recoverPersistence()).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(attempts).toBeGreaterThan(stalled);
      blocked = false;
      expect(await localLoop.recoverPersistence()).toBe(true);
      expect((await handle.completion).state).toBe('completed');
      expect(local.llmCalls).toHaveLength(1);
      const persisted = await local.persistedWireRecords();
      expect(persisted.filter((entry) => entry.type === 'turn.ended')).toHaveLength(1);
      const wire = await storage.read(scope, 'wire.jsonl');
      const lines = new TextDecoder().decode(wire).trim().split('\n');
      expect(new Set(lines).size).toBe(lines.length);
    } finally {
      blocked = false;
      storage.append = originalAppend;
      await local.dispose();
    }
  });

  it('bounds finalization retry timers and recovers on the next prompt after a longer storage outage', async () => {
    profile.update({ activeToolNames: [] });
    const prompts = ctx.get(IAgentPromptService);
    const originalFlush = ctx.wire.flush.bind(ctx.wire);
    let failing = true;
    let failures = 0;
    ctx.wire.flush = async () => {
      if (failing && loop.status().finalizing) {
        if (failures === 0) vi.useFakeTimers();
        failures++;
        throw new Error('storage still unavailable');
      }
      await originalFlush();
    };
    ctx.mockNextResponse({ type: 'text', text: 'first computed once' });
    const first = await prompts.enqueue({ id: 'long-outage', message: { role: 'user', content: [{ type: 'text', text: 'compute' }], toolCalls: [] } });
    await expect((await first.launched)!.result).rejects.toMatchObject({ details: { persistenceOutcome: 'failed' } });
    try {
      await vi.advanceTimersByTimeAsync(1_000_000);
      const boundedFailures = failures;
      expect(boundedFailures).toBe(16);
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(failures).toBe(boundedFailures);
      expect(loop.status()).toMatchObject({ state: 'running', finalizing: true });
      failing = false;
      ctx.mockNextResponse({ type: 'text', text: 'next prompt completed' });
      const next = await prompts.enqueue({ id: 'after-long-outage', message: { role: 'user', content: [{ type: 'text', text: 'next task' }], toolCalls: [] } });
      expect((await first.completion).state).toBe('completed');
      expect((await next.completion).state).toBe('completed');
      expect(ctx.llmCalls).toHaveLength(2);
      expect(loop.status().finalizing).toBe(false);
    } finally {
      vi.useRealTimers();
      ctx.wire.flush = originalFlush;
    }
  });

  it('fails the turn after a filtered step completes', async () => {
    profile.update({ activeToolNames: [] });
    ctx.mockNextProviderResponse({
      parts: [{ type: 'text', text: 'blocked' }],
      finishReason: 'filtered',
    });
    await ctx.get(IAgentPluginService).refreshSessionStartAtSafeBoundary();
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });

    expect(await ctx.untilTurnEnd()).toMatchInlineSnapshot(`
      [wire] tools.set_active_tools      { "names": [], "time": "<time>" }
      [wire] plugin.session_start        { "content": null, "time": "<time>" }
      [wire] prompt.accepted             { "promptId": "<msg-1>", "time": "<time>" }
      [emit] prompt.enqueued             { "time": "<time>", "schemaVersion": 1, "promptId": "<msg-1>", "userMessageId": "<msg-1>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running" }
      [emit] prompt.submitted            { "time": "<time>", "agentId": "main", "promptId": "<msg-1>", "userMessageId": "<msg-1>", "status": "running", "content": [ { "type": "text", "text": "Hello" } ], "createdAt": "<time>", "appendTiming": "agent_idle", "revision": 0 }
      [wire] prompt.enqueued             { "schemaVersion": 1, "promptId": "<msg-1>", "userMessageId": "<msg-1>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running", "time": "<time>" }
      [wire] prompt.launch_committed     { "launchId": "<uuid-1>", "promptId": "<msg-1>", "revision": 0, "committedAt": "<time>", "time": "<time>" }
      [wire] turn.prompt                 { "turnId": 0, "promptId": "<msg-1>", "input": [ { "type": "text", "text": "Hello" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false, "time": "<time>" }
      [emit] turn.prompt                 { "time": "<time>", "turnId": 0, "promptId": "<msg-1>", "input": [ { "type": "text", "text": "Hello" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false }
      [emit] turn.started                { "time": "<time>", "parentReceiptManaged": false, "turnId": 0, "origin": { "kind": "user" }, "prompt": "Hello", "promptId": "<msg-1>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 0, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] prompt.started              { "time": "<time>", "agentId": "main", "promptId": "<msg-1>" }
      [emit] context.append_message      { "time": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-1>", "messageId": "<msg-1>", "turnId": 0, "stepId": "<uuid-2>", "step": 1, "deliveredAt": "<time>", "origin": "user" } }
      [emit] context.spliced             { "time": "<time>", "start": 0, "deleteCount": 0, "messages": [ { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } } ] }
      [wire] context.append_message      { "message": { "role": "user", "content": [ { "type": "text", "text": "Hello" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-1>", "messageId": "<msg-1>", "turnId": 0, "stepId": "<uuid-2>", "step": 1, "deliveredAt": "<time>", "origin": "user" }, "time": "<time>" }
      [emit] turn.step.started           { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.begin", "uuid": "<uuid-2>", "turnId": "0", "step": 1 } }
      [wire] context.append_loop_event   { "event": { "type": "step.begin", "uuid": "<uuid-2>", "turnId": "0", "step": 1 }, "time": "<time>" }
      [wire] llm.tools_snapshot          { "hash": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", "tools": [], "time": "<time>" }
      [wire] llm.request                 { "kind": "loop", "provider": "openai", "protocol": "openai", "protocol_source": "vendor", "model": "mock-model", "modelAlias": "mock-model", "thinkingEffort": "off", "maxTokens": 1000000, "toolSelect": false, "systemPromptHash": "ec9c34379c88babbc468ef2f3e0e08cd2f422c8c4a910664fb8bb394d703a575", "toolsHash": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", "messageCount": 1, "turnStep": "0.1", "anchorApplied": false, "cognitionRevision": 1, "time": "<time>" }
      [emit] assistant.delta             { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "partId": "<uuid-3>", "delta": "blocked" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "assistant", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] usage.record                { "model": "mock-model", "usage": { "inputOther": 3, "output": 5, "inputCacheRead": 0, "inputCacheCreation": 0 }, "usageScope": "turn", "turnId": 0, "agentId": "main", "provider": "test-provider", "modelAlias": "mock-model", "executorId": "native", "usageKnown": true, "time": "<time>" }
      [emit] agent.status.updated        { "time": "<time>", "usage": { "byModel": { "mock-model": { "inputOther": 3, "output": 5, "inputCacheRead": 0, "inputCacheCreation": 0 } }, "total": { "inputOther": 3, "output": 5, "inputCacheRead": 0, "inputCacheCreation": 0 }, "currentTurn": { "inputOther": 3, "output": 5, "inputCacheRead": 0, "inputCacheCreation": 0 } } }
      [wire] token_counting.measured     { "length": 2, "tokens": 8, "time": "<time>" }
      [emit] agent.status.updated        { "time": "<time>", "contextTokens": 8 }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "content.part", "uuid": "<uuid-3>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "text", "text": "blocked" }, "responseInstanceId": "<uuid-4>" } }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.end", "uuid": "<uuid-2>", "turnId": "0", "step": 1, "finishReason": "filtered", "usage": { "inputOther": 3, "output": 5, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-1", "providerFinishReason": "filtered", "rawFinishReason": "filtered" } }
      [emit] turn.step.completed         { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "usage": { "inputOther": 3, "output": 5, "inputCacheRead": 0, "inputCacheCreation": 0 }, "finishReason": "filtered", "providerFinishReason": "filtered", "rawFinishReason": "filtered" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] context.append_loop_event   { "event": { "type": "content.part", "uuid": "<uuid-3>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "text", "text": "blocked" }, "responseInstanceId": "<uuid-4>" }, "time": "<time>" }
      [wire] context.append_loop_event   { "event": { "type": "step.end", "uuid": "<uuid-2>", "turnId": "0", "step": 1, "finishReason": "filtered", "usage": { "inputOther": 3, "output": 5, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-1", "providerFinishReason": "filtered", "rawFinishReason": "filtered" }, "time": "<time>" }
      [emit] error                       { "time": "<time>", "code": "provider.filtered", "message": "Provider safety policy blocked the response.", "name": "ProviderFilteredError", "details": { "finishReason": "filtered" }, "retryable": false }
      [wire] turn.ended                  { "turnId": 0, "reason": "failed", "error": { "code": "provider.filtered", "message": "Provider safety policy blocked the response.", "name": "ProviderFilteredError", "details": { "finishReason": "filtered" }, "retryable": false }, "time": "<time>" }
      [emit] turn.ended                  { "time": "<time>", "turnId": 0, "reason": "failed", "error": { "code": "provider.filtered", "message": "Provider safety policy blocked the response.", "name": "ProviderFilteredError", "details": { "finishReason": "filtered" }, "retryable": false }, "interruptReason": "filtered" }
    `);

    const stepCompleted = ctx.allEvents.find(
      (event) => event.type === '[rpc]' && event.event === 'turn.step.completed',
    );

    expect(stepCompleted?.args).toMatchObject({
      finishReason: 'filtered',
    });
  });

  it('marks a completed turn as truncated when the provider stops at max tokens', async () => {
    profile.update({ activeToolNames: [] });
    ctx.mockNextProviderResponse({
      parts: [{ type: 'text', text: 'partial answer' }],
      finishReason: 'truncated',
      rawFinishReason: 'length',
    });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    const turn = (loop as unknown as { activeTurnJob?: { turn: Turn } }).activeTurnJob?.turn;
    expect(turn).toBeDefined();

    await ctx.untilTurnEnd();
    await expect(turn!.result).resolves.toEqual({
      type: 'completed',
      steps: 1,
      truncated: true,
    });

    const stepCompleted = ctx.allEvents.find(
      (event) => event.type === '[rpc]' && event.event === 'turn.step.completed',
    );
    expect(stepCompleted?.args).toMatchObject({
      finishReason: 'max_tokens',
      providerFinishReason: 'truncated',
      rawFinishReason: 'length',
    });
    const turnEnded = ctx.allEvents.find(
      (event) => event.type === '[rpc]' && event.event === 'turn.ended',
    );
    expect(turnEnded?.args).toMatchObject({ reason: 'completed' });
  });

  it('stops the turn when provider reports tool_calls without any tool call structure', async () => {
    profile.update({ activeToolNames: [] });
    ctx.mockNextProviderResponse({
      parts: [{ type: 'text', text: 'done' }],
      finishReason: 'tool_calls',
    });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    const turn = (loop as unknown as { activeTurnJob?: { turn: Turn } }).activeTurnJob?.turn;
    expect(turn).toBeDefined();

    await ctx.untilTurnEnd();
    await expect(turn!.result).resolves.toEqual({
      type: 'completed',
      steps: 1,
      truncated: false,
    });

    const stepCompleted = ctx.allEvents.find(
      (event) => event.type === '[rpc]' && event.event === 'turn.step.completed',
    );
    expect(stepCompleted?.args).toMatchObject({
      finishReason: 'other',
      providerFinishReason: 'tool_calls',
      rawFinishReason: 'tool_calls',
    });
  });

  it('lets a loop error handler recover a non-context loop error by retrying', async () => {
    profile.update({ activeToolNames: [] });
    const seenErrors: Array<{ readonly step: number | undefined; readonly message: string }> = [];

    loop.registerLoopErrorHandler({
      id: 'test-recover-generate-error',
      match: () => true,
      handle: async (hookCtx) => {
        seenErrors.push({
          step: hookCtx.step,
          message: hookCtx.error instanceof Error ? hookCtx.error.message : String(hookCtx.error),
        });
        if (seenErrors.length === 1) {
          ctx.mockNextResponse({ type: 'text', text: 'Recovered.' });
          if (hookCtx.failedDriver !== undefined) {
            loop.enqueue(hookCtx.failedDriver, { at: 'head' });
            return true;
          }
        }
        return undefined;
      },
    });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    await ctx.untilTurnEnd();

    expect(seenErrors).toEqual([
      { step: 1, message: 'Unexpected generate call #1' },
    ]);
    expect(ctx.allEvents).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ reason: 'completed' }),
      }),
    );
  });

  it('invokes fallback loop error handlers via handler.match(context) when no primary handler matches', async () => {
    profile.update({ activeToolNames: [] });
    const seenFallbackErrors: string[] = [];

    loop.registerLoopErrorHandler(
      {
        id: 'test-fallback-recover-error',
        match: (hookCtx) => hookCtx.error instanceof Error && hookCtx.error.message.includes('Unexpected generate call'),
        handle: async (hookCtx) => {
          seenFallbackErrors.push(hookCtx.error instanceof Error ? hookCtx.error.message : String(hookCtx.error));
          if (seenFallbackErrors.length === 1 && hookCtx.failedDriver !== undefined) {
            ctx.mockNextResponse({ type: 'text', text: 'Recovered by fallback.' });
            loop.enqueue(hookCtx.failedDriver, { at: 'head' });
            return true;
          }
          return undefined;
        },
      },
      { phase: 'fallback' },
    );

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello fallback' }] });
    await ctx.untilTurnEnd();

    expect(seenFallbackErrors).toEqual(['Unexpected generate call #1']);
    expect(ctx.allEvents).toContainEqual(
      expect.objectContaining({
        event: 'turn.ended',
        args: expect.objectContaining({ reason: 'completed' }),
      }),
    );
  });

  it('reports an untyped LLM error message without an internal-code prefix', async () => {
    profile.update({ activeToolNames: [] });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    await ctx.untilTurnEnd();

    expect(ctx.allEvents).toContainEqual(
      expect.objectContaining({
        event: 'turn.step.interrupted',
        args: expect.objectContaining({
          reason: 'error',
          message: 'Unexpected generate call #1',
        }),
      }),
    );
  });

  it('records step.end with finishReason error when a step fails', async () => {
    profile.update({ activeToolNames: [] });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    await ctx.untilTurnEnd();

    const begins = wireLoopEvents(ctx, 'step.begin');
    const ends = wireLoopEvents(ctx, 'step.end');
    expect(begins).toHaveLength(1);
    expect(ends).toEqual([
      expect.objectContaining({ uuid: begins[0]!['uuid'], finishReason: 'error' }),
    ]);
  });

  it('records step.end with finishReason interrupted when the turn is cancelled mid-step', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'partial answer' }, { type: 'text', text: ' more' });
    const subscription = ctx.get(IEventBus).subscribe(AssistantDelta, () => {
      loop.cancel();
    });
    const turn = (await loop.enqueue(nextTurnMessage('Hello')).assigned).turn;
    await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
    expect(loop.status().lastTurnResult).toBe('cancelled');
    await subscription.dispose();

    const begins = wireLoopEvents(ctx, 'step.begin');
    const ends = wireLoopEvents(ctx, 'step.end');
    expect(begins).toHaveLength(1);
    expect(ends).toEqual([
      expect.objectContaining({ uuid: begins[0]!['uuid'], finishReason: 'interrupted' }),
    ]);
  });

  it('fences output when cancellation occurs in the first response callback', async () => {
    ctx.mockNextResponse({ type: 'think', think: 'must not escape' });
    const events: ThinkingDelta[] = [];
    const subscription = ctx.get(IEventBus).subscribe(ThinkingDelta, (event) => events.push(event));
    const controller = new AbortController();
    loop.enqueue(new ContinuationStepRequest());
    const result = await loop.run({ turnId: 1, signal: controller.signal, onStarted: () => controller.abort() });
    expect(result.type).toBe('cancelled');
    expect(events).toEqual([]);
    expect(wireLoopEvents(ctx, 'content.part')).toEqual([]);
    await subscription.dispose();
  });

  it('does not append a completed response returned after the request was cancelled', async () => {
    const requester = ctx.get(IAgentLLMRequesterService);
    const start = requester.start.bind(requester);
    const controller = new AbortController();
    vi.spyOn(requester, 'start').mockImplementation((...args) => {
      const request = start(...args);
      return { trace: request.trace, result: request.result.then((response) => { controller.abort(); return response; }) };
    });
    ctx.mockNextResponse({ type: 'think', think: 'observed before cancellation' });
    loop.enqueue(new ContinuationStepRequest());
    const result = await loop.run({ turnId: 1, signal: controller.signal });
    await ctx.dispatcher.flush();
    expect(result.type).toBe('cancelled');
    expect(wireLoopEvents(ctx, 'content.part')).toEqual([expect.objectContaining({ part: { type: 'think', think: 'observed before cancellation' } })]);
    expect(wireLoopEvents(ctx, 'step.end')).toEqual([expect.objectContaining({ finishReason: 'interrupted' })]);
  });

  it('does not run loop error handlers for aborted turns', async () => {
    let called = false;
    loop.registerLoopErrorHandler({
      id: 'test-abort-not-recoverable',
      match: () => {
        called = true;
        return true;
      },
      handle: async () => undefined,
    });
    const controller = new AbortController();
    controller.abort(new Error('stop'));

    const result = await loop.run({ turnId: 0, signal: controller.signal });

    expect(result.type).toBe('cancelled');
    expect(called).toBe(false);
  });

  it('fails with the error handler error when recovery throws', async () => {
    const recoveryError = new Error('recovery failed');
    loop.registerLoopErrorHandler({
      id: 'test-throw-recovery-error',
      match: () => true,
      handle: async () => {
        throw recoveryError;
      },
    });

    loop.enqueue(new ContinuationStepRequest());
    const result = await loop.run({ turnId: 0 });

    expect(result.type).toBe('failed');
    if (result.type === 'failed') {
      expect(result.error).toBe(recoveryError);
    }
  });

  it('runs an agent turn through registered tool approval and execution', async () => {
    const lookupCall: ToolCall = {
      type: 'function',
      id: 'call_lookup',
      name: 'Lookup',
      arguments: '{"query":"moon"}',
    };
    const lookupTool: ExecutableTool<{ query: string }> = {
      name: 'Lookup',
      foregroundPolicy: 'instant',
      description: 'Look up a short test value.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      resolveExecution: () => ({
        approvalRule: 'Lookup',
        execute: async () => ({ output: 'lookup-result' }),
      }),
    };

    profile.update({ activeToolNames: ['Lookup'] });
    ctx.get(IAgentToolRegistryService).register(lookupTool);

    ctx.mockNextResponse({ type: 'text', text: 'I will look it up.' }, lookupCall);
    await ctx.get(IAgentPluginService).refreshSessionStartAtSafeBoundary();
    await ctx.rpc.prompt({
      input: [{ type: 'text', text: 'Look up moon' }],
    });
    ctx.mockNextResponse({ type: 'text', text: 'The lookup result is lookup-result.' });
    expect(await ctx.untilApproval(true)).toMatchInlineSnapshot(`
      [wire] tools.set_active_tools          { "names": [ "Lookup" ], "time": "<time>" }
      [wire] plugin.session_start            { "content": null, "time": "<time>" }
      [wire] prompt.accepted                 { "promptId": "<msg-1>", "time": "<time>" }
      [emit] prompt.enqueued                 { "time": "<time>", "schemaVersion": 1, "promptId": "<msg-1>", "userMessageId": "<msg-1>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Look up moon" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running" }
      [emit] prompt.submitted                { "time": "<time>", "agentId": "main", "promptId": "<msg-1>", "userMessageId": "<msg-1>", "status": "running", "content": [ { "type": "text", "text": "Look up moon" } ], "createdAt": "<time>", "appendTiming": "agent_idle", "revision": 0 }
      [wire] prompt.enqueued                 { "schemaVersion": 1, "promptId": "<msg-1>", "userMessageId": "<msg-1>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Look up moon" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running", "time": "<time>" }
      [wire] prompt.launch_committed         { "launchId": "<uuid-1>", "promptId": "<msg-1>", "revision": 0, "committedAt": "<time>", "time": "<time>" }
      [wire] turn.prompt                     { "turnId": 0, "promptId": "<msg-1>", "input": [ { "type": "text", "text": "Look up moon" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false, "time": "<time>" }
      [emit] turn.prompt                     { "time": "<time>", "turnId": 0, "promptId": "<msg-1>", "input": [ { "type": "text", "text": "Look up moon" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false }
      [emit] turn.started                    { "time": "<time>", "parentReceiptManaged": false, "turnId": 0, "origin": { "kind": "user" }, "prompt": "Look up moon", "promptId": "<msg-1>" }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 0, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] prompt.started                  { "time": "<time>", "agentId": "main", "promptId": "<msg-1>" }
      [emit] context.append_message          { "time": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Look up moon" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-1>", "messageId": "<msg-1>", "turnId": 0, "stepId": "<uuid-2>", "step": 1, "deliveredAt": "<time>", "origin": "user" } }
      [emit] context.spliced                 { "time": "<time>", "start": 0, "deleteCount": 0, "messages": [ { "role": "user", "content": [ { "type": "text", "text": "Look up moon" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } } ] }
      [wire] context.append_message          { "message": { "role": "user", "content": [ { "type": "text", "text": "Look up moon" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-1>", "messageId": "<msg-1>", "turnId": 0, "stepId": "<uuid-2>", "step": 1, "deliveredAt": "<time>", "origin": "user" }, "time": "<time>" }
      [emit] turn.step.started               { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>" }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event       { "time": "<time>", "event": { "type": "step.begin", "uuid": "<uuid-2>", "turnId": "0", "step": 1 } }
      [wire] context.append_loop_event       { "event": { "type": "step.begin", "uuid": "<uuid-2>", "turnId": "0", "step": 1 }, "time": "<time>" }
      [wire] llm.tools_snapshot              { "hash": "3bfeb22e61431247933e79f6ab94e7ca14a127f899bc87e7bbd22594ba9cdb66", "tools": [ { "name": "Lookup", "description": "Look up a short test value.", "parameters": { "type": "object", "properties": { "query": { "type": "string" } }, "required": [ "query" ], "additionalProperties": false } } ], "time": "<time>" }
      [wire] llm.request                     { "kind": "loop", "provider": "openai", "protocol": "openai", "protocol_source": "vendor", "model": "mock-model", "modelAlias": "mock-model", "thinkingEffort": "off", "maxTokens": 1000000, "toolSelect": false, "systemPromptHash": "ec9c34379c88babbc468ef2f3e0e08cd2f422c8c4a910664fb8bb394d703a575", "toolsHash": "3bfeb22e61431247933e79f6ab94e7ca14a127f899bc87e7bbd22594ba9cdb66", "messageCount": 1, "turnStep": "0.1", "anchorApplied": false, "cognitionRevision": 1, "time": "<time>" }
      [emit] assistant.delta                 { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "partId": "<uuid-3>", "delta": "I will look it up." }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "assistant", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] tool.call.delta                 { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "toolCallId": "call_lookup", "name": "Lookup", "argumentsPart": "{\\"query\\":\\"moon\\"}" }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "tool_call", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] usage.record                    { "model": "mock-model", "usage": { "inputOther": 4, "output": 16, "inputCacheRead": 0, "inputCacheCreation": 0 }, "usageScope": "turn", "turnId": 0, "agentId": "main", "provider": "test-provider", "modelAlias": "mock-model", "executorId": "native", "usageKnown": true, "time": "<time>" }
      [emit] agent.status.updated            { "time": "<time>", "usage": { "byModel": { "mock-model": { "inputOther": 4, "output": 16, "inputCacheRead": 0, "inputCacheCreation": 0 } }, "total": { "inputOther": 4, "output": 16, "inputCacheRead": 0, "inputCacheCreation": 0 }, "currentTurn": { "inputOther": 4, "output": 16, "inputCacheRead": 0, "inputCacheCreation": 0 } } }
      [wire] token_counting.measured         { "length": 2, "tokens": 20, "time": "<time>" }
      [emit] agent.status.updated            { "time": "<time>", "contextTokens": 20 }
      [emit] context.append_loop_event       { "time": "<time>", "event": { "type": "content.part", "uuid": "<uuid-3>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "text", "text": "I will look it up." }, "responseInstanceId": "<uuid-4>" } }
      [wire] context.append_loop_event       { "event": { "type": "content.part", "uuid": "<uuid-3>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "text", "text": "I will look it up." }, "responseInstanceId": "<uuid-4>" }, "time": "<time>" }
      [emit] permission.approval.requested   { "time": "<time>", "id": "<approval-1>", "sessionId": "test-session", "agentId": "main", "turnId": 0, "toolCallId": "call_lookup", "toolName": "Lookup", "action": "Approve Lookup", "display": { "kind": "generic", "summary": "Approve Lookup", "detail": { "query": "moon" } }, "toolInput": { "query": "moon" } }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "tool_call", "step": 1, "ending": false, "pendingApprovals": [ { "approvalId": "<approval-1>", "toolCallId": "call_lookup", "since": "<time>" } ], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] requestApproval                 { "id": "<approval-1>", "turnId": 0, "toolCallId": "call_lookup", "toolName": "Lookup", "action": "Approve Lookup", "display": { "kind": "generic", "summary": "Approve Lookup", "detail": { "query": "moon" } }, "approvalRule": "Lookup" }
    `);
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
    system: <system-prompt>
    tools: Lookup
    messages:
      user: text "Look up moon"
  `);

    expect(await ctx.untilTurnEnd()).toMatchInlineSnapshot(`
      [emit] permission.approval.resolved        { "time": "<time>", "id": "<approval-1>", "sessionId": "test-session", "agentId": "main", "turnId": 0, "toolCallId": "call_lookup", "toolName": "Lookup", "action": "Approve Lookup", "display": { "kind": "generic", "summary": "Approve Lookup", "detail": { "query": "moon" } }, "toolInput": { "query": "moon" }, "decision": "approved", "selectedLabel": "approve" }
      [emit] agent.activity.updated              { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "tool_call", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] permission.record_approval_result   { "turnId": 0, "toolCallId": "call_lookup", "toolName": "Lookup", "action": "Approve Lookup", "result": { "decision": "approved", "selectedLabel": "approve" }, "time": "<time>" }
      [emit] tool.call.started                   { "time": "<time>", "turnId": 0, "toolCallId": "call_lookup", "name": "Lookup", "args": { "query": "moon" } }
      [emit] agent.activity.updated              { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "tool_call", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [ { "toolCallId": "call_lookup", "name": "Lookup", "since": "<time>" } ], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event           { "time": "<time>", "event": { "type": "tool.call", "uuid": "<uuid-5>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "toolCallId": "call_lookup", "name": "Lookup", "args": { "query": "moon" } } }
      [wire] context.append_loop_event           { "event": { "type": "tool.call", "uuid": "<uuid-5>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "toolCallId": "call_lookup", "name": "Lookup", "args": { "query": "moon" } }, "time": "<time>" }
      [emit] tool.result                         { "time": "<time>", "turnId": 0, "toolCallId": "call_lookup", "output": "lookup-result" }
      [emit] agent.activity.updated              { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event           { "time": "<time>", "event": { "type": "tool.result", "parentUuid": "<uuid-5>", "toolCallId": "call_lookup", "result": { "output": "lookup-result" } } }
      [wire] context.append_loop_event           { "event": { "type": "tool.result", "parentUuid": "<uuid-5>", "toolCallId": "call_lookup", "result": { "output": "lookup-result" } }, "time": "<time>" }
      [emit] context.append_loop_event           { "time": "<time>", "event": { "type": "step.end", "uuid": "<uuid-2>", "turnId": "0", "step": 1, "finishReason": "tool_use", "usage": { "inputOther": 4, "output": 16, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-1", "providerFinishReason": "tool_calls", "rawFinishReason": "tool_calls" } }
      [emit] turn.step.completed                 { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "usage": { "inputOther": 4, "output": 16, "inputCacheRead": 0, "inputCacheCreation": 0 }, "finishReason": "tool_use", "providerFinishReason": "tool_calls", "rawFinishReason": "tool_calls" }
      [wire] context.append_loop_event           { "event": { "type": "step.end", "uuid": "<uuid-2>", "turnId": "0", "step": 1, "finishReason": "tool_use", "usage": { "inputOther": 4, "output": 16, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-1", "providerFinishReason": "tool_calls", "rawFinishReason": "tool_calls" }, "time": "<time>" }
      [emit] turn.step.started                   { "time": "<time>", "turnId": 0, "step": 2, "stepId": "<uuid-6>" }
      [emit] agent.activity.updated              { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 2, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event           { "time": "<time>", "event": { "type": "step.begin", "uuid": "<uuid-6>", "turnId": "0", "step": 2 } }
      [wire] context.append_loop_event           { "event": { "type": "step.begin", "uuid": "<uuid-6>", "turnId": "0", "step": 2 }, "time": "<time>" }
      [wire] llm.request                         { "kind": "loop", "provider": "openai", "protocol": "openai", "protocol_source": "vendor", "model": "mock-model", "modelAlias": "mock-model", "thinkingEffort": "off", "maxTokens": 1000000, "toolSelect": false, "systemPromptHash": "ec9c34379c88babbc468ef2f3e0e08cd2f422c8c4a910664fb8bb394d703a575", "toolsHash": "3bfeb22e61431247933e79f6ab94e7ca14a127f899bc87e7bbd22594ba9cdb66", "messageCount": 3, "turnStep": "0.2", "anchorApplied": false, "cognitionRevision": 1, "time": "<time>" }
      [emit] assistant.delta                     { "time": "<time>", "turnId": 0, "step": 2, "stepId": "<uuid-6>", "partId": "<uuid-7>", "delta": "The lookup result is lookup-result." }
      [emit] agent.activity.updated              { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "assistant", "step": 2, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] usage.record                        { "model": "mock-model", "usage": { "inputOther": 25, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 }, "usageScope": "turn", "turnId": 0, "agentId": "main", "provider": "test-provider", "modelAlias": "mock-model", "executorId": "native", "usageKnown": true, "time": "<time>" }
      [emit] agent.status.updated                { "time": "<time>", "usage": { "byModel": { "mock-model": { "inputOther": 29, "output": 28, "inputCacheRead": 0, "inputCacheCreation": 0 } }, "total": { "inputOther": 29, "output": 28, "inputCacheRead": 0, "inputCacheCreation": 0 }, "currentTurn": { "inputOther": 29, "output": 28, "inputCacheRead": 0, "inputCacheCreation": 0 } } }
      [wire] token_counting.measured             { "length": 4, "tokens": 37, "time": "<time>" }
      [emit] agent.status.updated                { "time": "<time>", "contextTokens": 37 }
      [emit] context.append_loop_event           { "time": "<time>", "event": { "type": "content.part", "uuid": "<uuid-7>", "turnId": "0", "step": 2, "stepUuid": "<uuid-6>", "part": { "type": "text", "text": "The lookup result is lookup-result." }, "responseInstanceId": "<uuid-8>" } }
      [emit] context.append_loop_event           { "time": "<time>", "event": { "type": "step.end", "uuid": "<uuid-6>", "turnId": "0", "step": 2, "finishReason": "end_turn", "usage": { "inputOther": 25, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-2", "providerFinishReason": "completed", "rawFinishReason": "stop" } }
      [emit] turn.step.completed                 { "time": "<time>", "turnId": 0, "step": 2, "stepId": "<uuid-6>", "usage": { "inputOther": 25, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 }, "finishReason": "end_turn", "providerFinishReason": "completed", "rawFinishReason": "stop" }
      [emit] agent.activity.updated              { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 2, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] context.append_loop_event           { "event": { "type": "content.part", "uuid": "<uuid-7>", "turnId": "0", "step": 2, "stepUuid": "<uuid-6>", "part": { "type": "text", "text": "The lookup result is lookup-result." }, "responseInstanceId": "<uuid-8>" }, "time": "<time>" }
      [wire] context.append_loop_event           { "event": { "type": "step.end", "uuid": "<uuid-6>", "turnId": "0", "step": 2, "finishReason": "end_turn", "usage": { "inputOther": 25, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-2", "providerFinishReason": "completed", "rawFinishReason": "stop" }, "time": "<time>" }
      [wire] turn.ended                          { "turnId": 0, "reason": "completed", "time": "<time>" }
      [emit] turn.ended                          { "time": "<time>", "turnId": 0, "reason": "completed" }
    `);
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
    messages:
      <last>
      assistant: text "I will look it up."  calls call_lookup:Lookup { "query": "moon" }
      tool[call_lookup]: text "lookup-result"
  `);
  });

  it('withholds truncated tool calls when the provider finish reason is truncated', async () => {
    const lookupTool: ExecutableTool<{ query: string }> = {
      name: 'Lookup',
      foregroundPolicy: 'instant',
      description: 'Look up a short test value.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      resolveExecution: () => ({
        approvalRule: 'Lookup',
        execute: async () => ({ output: 'lookup-result' }),
      }),
    };

    const local = createTestAgent(permissionModeServices('yolo'));
    try {
      local.get(IAgentProfileService).update({ activeToolNames: ['Lookup'] });
      local.get(IAgentToolRegistryService).register(lookupTool);
      local.mockNextProviderResponse({
        parts: [
          {
            type: 'function',
            id: 'call_cut',
            name: 'Lookup',
            arguments: '{"query":"mo',
          },
        ],
        finishReason: 'truncated',
        rawFinishReason: 'length',
      });
      local.mockNextResponse({ type: 'text', text: 'retrying with a shorter query.' });
      await local.rpc.prompt({ input: [{ type: 'text', text: 'Look up moon' }] });
      await local.untilTurnEnd();

      const toolMessage = local.contextData().history.find((message) => message.role === 'tool');
      const output = toolMessage?.content.find((part) => part.type === 'text')?.text ?? '';
      expect(output).toContain('not executed');
      expect(output).toContain('truncated');
      expect(output).toContain('query');
      expect(output).toContain('byte 12');
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('preserves tool call extras (Gemini thought_signature) through to context', async () => {
    const sigCall: ToolCall = {
      type: 'function',
      id: 'call_sig',
      name: 'Lookup',
      arguments: '{"query":"moon"}',
      extras: { thought_signature_b64: 'c2lnbmF0dXJl' },
    };
    const lookupTool: ExecutableTool<{ query: string }> = {
      name: 'Lookup',
      foregroundPolicy: 'instant',
      description: 'Look up a short test value.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      resolveExecution: () => ({
        approvalRule: 'Lookup',
        execute: async () => ({ output: 'lookup-result' }),
      }),
    };

    profile.update({ activeToolNames: ['Lookup'] });
    ctx.get(IAgentToolRegistryService).register(lookupTool);

    ctx.mockNextResponse({ type: 'text', text: 'I will look it up.' }, sigCall);
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Look up moon' }] });
    ctx.mockNextResponse({ type: 'text', text: 'The lookup result is lookup-result.' });
    await ctx.untilApproval(true);
    await ctx.untilTurnEnd();

    const assistant = ctx.contextData().history.find((m) => m.role === 'assistant');
    expect(assistant?.toolCalls[0]?.extras).toEqual({ thought_signature_b64: 'c2lnbmF0dXJl' });
  });

  it('lets non-external stop hooks continue a turn more than once', async () => {
    profile.update({ activeToolNames: [] });
    let continuations = 0;
    loop.hooks.onDidFinishStep.register('test-repeat-stop-continuation', async (hookCtx, next) => {
      if (continuations < 2) {
        continuations += 1;
        loop.enqueue(
          new MessageStepRequest(
            {
              role: 'user',
              content: [{ type: 'text', text: `continue ${continuations}` }],
              toolCalls: [],
              origin: { kind: 'system_trigger', name: 'stop_hook' },
            },
            { kind: 'stop_hook', mergeable: true },
          ),
        );
        return;
      }
      await next();
    });

    ctx.mockNextResponse({ type: 'text', text: 'First answer.' });
    ctx.mockNextResponse({ type: 'text', text: 'Second answer.' });
    ctx.mockNextResponse({ type: 'text', text: 'Third answer.' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'hello' }] });
    await ctx.untilTurnEnd();

    expect(continuations).toBe(2);
    expect(ctx.llmCalls).toHaveLength(3);
    expect(ctx.contextData().history).toContainEqual(
      expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: 'continue 1' }],
        origin: { kind: 'system_trigger', name: 'stop_hook' },
      }),
    );
    expect(ctx.contextData().history).toContainEqual(
      expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: 'continue 2' }],
        origin: { kind: 'system_trigger', name: 'stop_hook' },
      }),
    );
  });

  it('raises the abort-listener ceiling on the step signal for parallel tool bursts', async () => {
    profile.update({ activeToolNames: [] });
    let observed = 0;
    loop.hooks.onDidFinishStep.register('test-step-signal-listener-ceiling', async (hookCtx, next) => {
      observed = getMaxListeners(hookCtx.signal);
      await next();
    });

    ctx.mockNextResponse({ type: 'text', text: 'answer' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'hello' }] });
    await ctx.untilTurnEnd();

    expect(observed).toBe(64);
  });

  it('ends the turn when an afterStep hook sets stopTurn even though the model requested tool calls', async () => {
    const lookupCall: ToolCall = {
      type: 'function',
      id: 'call_lookup',
      name: 'Lookup',
      arguments: '{"query":"moon"}',
    };
    const lookupTool: ExecutableTool<{ query: string }> = {
      name: 'Lookup',
      foregroundPolicy: 'instant',
      description: 'Look up a short test value.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      resolveExecution: () => ({
        approvalRule: 'Lookup',
        execute: async () => ({ output: 'lookup-result' }),
      }),
    };
    profile.update({ activeToolNames: ['Lookup'] });
    ctx.get(IAgentToolRegistryService).register(lookupTool);

    loop.hooks.onDidFinishStep.register('test-stop-turn', async (hookCtx, next) => {
      hookCtx.stopTurn = true;
      await next();
    });

    ctx.mockNextResponse({ type: 'text', text: 'I will look it up.' }, lookupCall);
    ctx.mockNextResponse({ type: 'text', text: 'This step should not run.' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Look up moon' }] });
    const turn = (loop as unknown as { activeTurnJob?: { turn: Turn } }).activeTurnJob?.turn;
    await ctx.untilApproval(true);
    await ctx.untilTurnEnd();

    expect(ctx.llmCalls).toHaveLength(1);
    await expect(turn!.result).resolves.toEqual({
      type: 'completed',
      steps: 1,
      truncated: false,
    });
  });

  it('lets stopTurn take precedence over a queued continuation request', async () => {
    profile.update({ activeToolNames: [] });

    loop.hooks.onDidFinishStep.register('test-continue-like-stop-hook', async (hookCtx, next) => {
      loop.enqueue(new ContinuationStepRequest());
      await next();
    });
    loop.hooks.onDidFinishStep.register('test-hard-stop', async (hookCtx, next) => {
      hookCtx.stopTurn = true;
      await next();
    });

    ctx.mockNextResponse({ type: 'text', text: 'First answer.' });
    ctx.mockNextResponse({ type: 'text', text: 'This continuation should not run.' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'hello' }] });
    const turn = (loop as unknown as { activeTurnJob?: { turn: Turn } }).activeTurnJob?.turn;
    await ctx.untilTurnEnd();

    expect(ctx.llmCalls).toHaveLength(1);
    await expect(turn!.result).resolves.toEqual({
      type: 'completed',
      steps: 1,
      truncated: false,
    });
  });

  it('queues consecutive nextTurn requests in FIFO order without overlapping turns', async () => {
    const events: string[] = [];
    const subscription = ctx.get(IEventBus).subscribe((event) => {
      if (event instanceof TurnStarted || event instanceof TurnEnded) {
        events.push(`${event.type}:${event.turnId}`);
      }
    });
    ctx.mockNextResponse({ type: 'text', text: 'one' });
    ctx.mockNextResponse({ type: 'text', text: 'two' });
    ctx.mockNextResponse({ type: 'text', text: 'three' });

    const first = (await loop.enqueue(nextTurnMessage('first')).assigned).turn;
    const second = (await loop.enqueue(nextTurnMessage('second')).assigned).turn;
    const third = (await loop.enqueue(nextTurnMessage('third')).assigned).turn;

    expect([first.state, second.state, third.state]).toEqual(['running', 'queued', 'queued']);
    await Promise.all([first.result, second.result, third.result]);
    await subscription.dispose();

    expect(events).toEqual([
      'turn.started:0',
      'turn.ended:0',
      'turn.started:1',
      'turn.ended:1',
      'turn.started:2',
      'turn.ended:2',
    ]);
    expect(ctx.llmCalls).toHaveLength(3);
  });

  it('refuses a quiescence lease while a turn is active without cancelling it', async () => {
    let started!: () => void;
    const activeStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const canFinish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hook = loop.hooks.onWillBeginStep.register('test-quiescence', async (_hookCtx, next) => {
      started();
      await canFinish;
      await next();
    });

    const active = (await loop.enqueue(nextTurnMessage('active')).assigned).turn;
    await activeStarted;

    expect(loop.tryAcquireQuiescence()).toBeUndefined();
    expect(active.signal.aborted).toBe(false);

    await hook.dispose();
    ctx.mockNextResponse({ type: 'text', text: 'completed normally' });
    release();
    await expect(active.result).resolves.toMatchObject({ type: 'completed' });
  });

  it('holds new admissions until an idle quiescence lease is released', async () => {
    const lease = loop.tryAcquireQuiescence();
    expect(lease).toBeDefined();
    expect(loop.tryAcquireQuiescence()).toBeUndefined();
    const held = loop.enqueue(nextTurnMessage('held'));
    let assigned = false;
    void held.assigned.then(() => {
      assigned = true;
    });

    await Promise.resolve();
    expect(assigned).toBe(false);
    expect(loop.status()).toMatchObject({ state: 'idle', hasPendingRequests: true });

    ctx.mockNextResponse({ type: 'text', text: 'after undo' });
    await lease?.dispose();
    const resumed = (await held.assigned).turn;
    await expect(resumed.result).resolves.toMatchObject({ type: 'completed' });
  });

  it('can abort an admission while quiescence holds it', async () => {
    const lease = loop.tryAcquireQuiescence();
    expect(lease).toBeDefined();
    const held = loop.enqueue(nextTurnMessage('held'));

    expect(held.abort()).toBe(true);
    await expect(held.assigned).rejects.toBeDefined();
    expect(loop.hasPendingRequests()).toBe(false);

    await lease?.dispose();
    expect(loop.status().state).toBe('idle');
  });

  it('cancels a running step without cancelling its turn and continues the next step', async () => {
    let releaseRunning!: () => void;
    const running = new Promise<void>((resolve) => {
      releaseRunning = resolve;
    });
    let stepStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      stepStarted = resolve;
    });
    loop.hooks.onWillBeginStep.register('test-running-step-cancel', async (hookCtx, next) => {
      if (hookCtx.step === 2) {
        stepStarted();
        await Promise.race([
          running,
          new Promise<void>((_, reject) => {
            hookCtx.signal.addEventListener('abort', () => reject(hookCtx.signal.reason), { once: true });
          }),
        ]);
      }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'initial' });
    ctx.mockNextResponse({ type: 'text', text: 'after cancellation' });

    const turn = (await loop.enqueue(nextTurnMessage('start')).assigned).turn;
    const cancelledStep = (await loop.enqueue(new ContinuationStepRequest()).assigned).step;
    loop.enqueue(new ContinuationStepRequest());
    await started;

    expect(cancelledStep.state).toBe('running');
    expect(cancelledStep.cancel(new Error('skip this step'))).toBe(true);
    await expect(cancelledStep.result).resolves.toMatchObject({ type: 'cancelled' });
    await expect(turn.result).resolves.toMatchObject({ type: 'completed', steps: 3 });
    releaseRunning();

    expect(turn.state).toBe('completed');
    expect(ctx.llmCalls).toHaveLength(2);
  });

  it('disposes active and queued turns with all steps settled and never pumps again', async () => {
    let stepStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      stepStarted = resolve;
    });
    loop.hooks.onWillBeginStep.register('test-dispose-loop', async (hookCtx, next) => {
      stepStarted();
      await new Promise<void>((_, reject) => {
        hookCtx.signal.addEventListener('abort', () => reject(hookCtx.signal.reason), { once: true });
      });
      await next();
    });

    const active = (await loop.enqueue(nextTurnMessage('active')).assigned).turn;
    const activeQueuedStep = (await loop.enqueue(new ContinuationStepRequest()).assigned).step;
    const queued = (await loop.enqueue(nextTurnMessage('queued')).assigned).turn;
    const queuedExtraStep = (await loop.enqueue(nextTurnMessage('queued-extra')).assigned).step;
    await started;

    (loop as IAgentLoopService & { dispose(): void }).dispose();

    await expect(active.result).resolves.toMatchObject({ type: 'cancelled' });
    await expect(queued.result).resolves.toMatchObject({ type: 'cancelled', steps: 0 });
    await expect(activeQueuedStep.result).resolves.toMatchObject({ type: 'cancelled' });
    await expect(queuedExtraStep.result).resolves.toMatchObject({ type: 'cancelled' });
    expect(active.state).toBe('cancelled');
    expect(queued.state).toBe('cancelled');
    expect(ctx.llmCalls).toHaveLength(0);
    expect(() => loop.enqueue(nextTurnMessage('rejected'))).toThrow();
  });

  it('cancels a queued turn without starting or materializing its initial request', async () => {
    const started: number[] = [];
    const subscription = ctx.get(IEventBus).subscribe(TurnStarted, (event) => {
      started.push(event.turnId);
    });
    ctx.mockNextResponse({ type: 'text', text: 'one' });
    ctx.mockNextResponse({ type: 'text', text: 'three' });

    const first = (await loop.enqueue(nextTurnMessage('first')).assigned).turn;
    const cancelledReceipt = loop.enqueue(nextTurnMessage('cancelled'));
    const cancelledTurn = (await cancelledReceipt.assigned).turn;
    const third = (await loop.enqueue(nextTurnMessage('third')).assigned).turn;

    expect(cancelledReceipt.abort()).toBe(true);
    await expect(cancelledTurn.result).resolves.toMatchObject({ type: 'cancelled', steps: 0 });
    await Promise.all([first.result, third.result]);
    await subscription.dispose();

    expect(started).toEqual([0, 2]);
    expect(ctx.contextData().history).not.toContainEqual(
      expect.objectContaining({ content: [{ type: 'text', text: 'cancelled' }] }),
    );
  });

  it('exposes subagent messages on turn.started while hiding other system triggers', async () => {
    const prompts: Array<string | undefined> = [];
    const subscription = ctx.get(IEventBus).subscribe(TurnStarted, (event) => {
      prompts.push(event.prompt);
    });
    ctx.mockNextResponse({ type: 'text', text: 'continued' });
    ctx.mockNextResponse({ type: 'text', text: 'scanning' });
    ctx.mockNextResponse({ type: 'text', text: 'hi there' });

    const system = (
      await loop.enqueue(
        new MessageStepRequest(
          {
            role: 'user',
            content: [{ type: 'text', text: 'continue the goal' }],
            toolCalls: [],
            origin: { kind: 'system_trigger', name: 'goal_continuation' },
          },
          { admission: 'newTurn' },
        ),
      ).assigned
    ).turn;
    await system.result;
    const subagent = (
      await loop.enqueue(
        new MessageStepRequest(
          {
            role: 'user',
            content: [{ type: 'text', text: 'scan the repo' }],
            toolCalls: [],
            origin: { kind: 'system_trigger', name: 'subagent' },
          },
          { admission: 'newTurn' },
        ),
      ).assigned
    ).turn;
    await subagent.result;
    const user = (await loop.enqueue(nextTurnMessage('hi')).assigned).turn;
    await user.result;
    await subscription.dispose();

    expect(prompts).toEqual([undefined, 'scan the repo', 'hi']);
  });

  it('carries session-media prompt attachments on turn.started', async () => {
    const payloads: Array<readonly { kind: string; fileId: string }[] | undefined> = [];
    const subscription = ctx.get(IEventBus).subscribe(TurnStarted, (event) => {
      payloads.push(event.promptAttachments);
    });
    ctx.mockNextResponse({ type: 'text', text: 'seen' });

    const turn = (
      await loop.enqueue(
        new MessageStepRequest(
          {
            role: 'user',
            content: [
              { type: 'image_url', imageUrl: { url: 'kimi-file://file_1', id: 'file_1', name: 'photo.png' } },
              { type: 'video_url', videoUrl: { url: 'kimi-file://file_2', id: 'file_2', name: 'clip.mp4' } },
              { type: 'image_url', imageUrl: { url: 'https://example.com/no-id.png' } },
              { type: 'image_url', imageUrl: { url: 'ms://provider-blob', id: 'prov_1' } },
              { type: 'text', text: 'look' },
            ],
            toolCalls: [],
            origin: { kind: 'user' },
          },
          { admission: 'newTurn' },
        ),
      ).assigned
    ).turn;
    await turn.result;
    await subscription.dispose();

    expect(payloads).toEqual([
      [
        { kind: 'image', fileId: 'file_1', name: 'photo.png' },
        { kind: 'video', fileId: 'file_2', name: 'clip.mp4' },
      ],
    ]);
  });

  it('carries kimi-file prompt attachments on turn.started, falling back to the URL file id', async () => {
    const payloads: Array<readonly { kind: string; fileId: string }[] | undefined> = [];
    const subscription = ctx.get(IEventBus).subscribe(TurnStarted, (event) => {
      payloads.push(event.promptAttachments);
    });
    ctx.mockNextResponse({ type: 'text', text: 'seen' });

    const turn = (
      await loop.enqueue(
        new MessageStepRequest(
          {
            role: 'user',
            content: [
              { type: 'image_url', imageUrl: { url: 'kimi-file://file_1', id: 'file_1' } },
              { type: 'video_url', videoUrl: { url: 'kimi-file://file_2', id: 'file_2' } },
              { type: 'image_url', imageUrl: { url: 'kimi-file://file_3' } },
              { type: 'image_url', imageUrl: { url: 'kimi-file://file_4', id: 'other' } },
              { type: 'image_url', imageUrl: { url: 'https://example.com/no-id.png' } },
              { type: 'image_url', imageUrl: { url: 'ms://provider-blob', id: 'prov_1' } },
              { type: 'text', text: 'look' },
            ],
            toolCalls: [],
            origin: { kind: 'user' },
          },
          { admission: 'newTurn' },
        ),
      ).assigned
    ).turn;
    await turn.result;
    await subscription.dispose();

    expect(payloads).toEqual([
      [
        { kind: 'image', fileId: 'file_1' },
        { kind: 'video', fileId: 'file_2' },
        { kind: 'image', fileId: 'file_3' },
      ],
    ]);
  });
});

describe('turn telemetry', () => {
  it('emits turn_started and turn_ended with mode and protocol on completion', async () => {
    const records: TelemetryRecord[] = [];
    const local = createTestAgent({ telemetry: recordingTelemetry(records) });
    try {
      local.get(IAgentProfileService).update({ activeToolNames: [] });
      local.mockNextResponse({ type: 'text', text: 'hi' });
      await local.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
      await local.untilTurnEnd();

      expect(records).toContainEqual({
        event: 'turn_started',
        properties: {
          turn_id: 0,
          agent_id: 'main',
          mode: 'agent',
          provider_type: 'kimi',
          protocol: 'openai',
          thinking_effort: 'off',
        },
      });
      expect(records).toContainEqual({
        event: 'turn_ended',
        properties: expect.objectContaining({
          turn_id: 0,
          reason: 'completed',
          duration_ms: expect.any(Number),
          mode: 'agent',
          provider_type: 'kimi',
          protocol: 'openai',
          thinking_effort: 'off',
        }),
      });
      expect(records.some((record) => record.event === 'turn_interrupted')).toBe(false);
    } finally {
      await local.dispose();
    }
  });

  it('keeps turn telemetry aligned with the request config across pre-step changes', async () => {
    const records: TelemetryRecord[] = [];
    const local = createTestAgent({ telemetry: recordingTelemetry(records) });
    try {
      const localLoop = local.get(IAgentLoopService);
      const localProfile = local.get(IAgentProfileService);
      local.configure({
        modelCapabilities: {
          image_in: false,
          video_in: false,
          audio_in: false,
          thinking: true,
          tool_use: true,
          max_context_tokens: 1_000_000,
        },
      });
      localProfile.update({ activeToolNames: [] });
      localProfile.setThinking('on');
      localLoop.hooks.onWillBeginStep.register('test-change-thinking', async (_ctx, next) => {
        localProfile.setThinking('off');
        await next();
      });
      local.mockNextResponse({ type: 'text', text: 'hi' });

      await local.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
      await local.untilTurnEnd();

      const request = local.allEvents.find(
        (event) => event.type === '[wire]' && event.event === 'llm.request',
      );
      expect(request?.args).toMatchObject({ thinkingEffort: 'on' });
      expect(records).toContainEqual({
        event: 'turn_started',
        properties: expect.objectContaining({ turn_id: 0, thinking_effort: 'on' }),
      });
      expect(records).toContainEqual({
        event: 'turn_ended',
        properties: expect.objectContaining({ turn_id: 0, thinking_effort: 'on' }),
      });
    } finally {
      await local.dispose();
    }
  });

  it('attaches the latest request trace id to turn_ended', async () => {
    const records: TelemetryRecord[] = [];
    const local = createTestAgent({ telemetry: recordingTelemetry(records) });
    try {
      local.get(IAgentProfileService).update({ activeToolNames: [] });
      local.mockNextProviderResponse({
        parts: [{ type: 'text', text: 'hi' }],
        traceId: 'trace-turn-1',
      });
      await local.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
      await local.untilTurnEnd();

      expect(records).toContainEqual({
        event: 'turn_ended',
        properties: expect.objectContaining({
          turn_id: 0,
          reason: 'completed',
          trace_id: 'trace-turn-1',
        }),
      });
    } finally {
      await local.dispose();
    }
  });

  it('does not reuse the previous step trace when a step hook fails before a request', async () => {
    const records: TelemetryRecord[] = [];
    const local = createTestAgent({ telemetry: recordingTelemetry(records) });
    try {
      const localLoop = local.get(IAgentLoopService);
      local.get(IAgentProfileService).update({ activeToolNames: [] });
      localLoop.hooks.onDidFinishStep.register('test-continue-after-first-step', async (hookCtx, next) => {
        if (hookCtx.step === 1) {
          localLoop.enqueue(new ContinuationStepRequest());
          return;
        }
        await next();
      });
      localLoop.hooks.onWillBeginStep.register('test-fail-before-second-request', async (hookCtx, next) => {
        if (hookCtx.step === 2) throw new Error('before step failed');
        await next();
      });
      local.mockNextProviderResponse({
        parts: [{ type: 'text', text: 'first' }],
        traceId: 'trace-step-1',
      });

      await local.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
      await local.untilTurnEnd();

      expect(local.llmCalls).toHaveLength(1);
      expect(records.find((record) => record.event === 'turn_interrupted')?.properties?.['trace_id']).toBeUndefined();
      expect(records.find((record) => record.event === 'turn_ended')?.properties?.['trace_id']).toBeUndefined();
    } finally {
      await local.dispose();
    }
  });

  it('emits turn_interrupted with interrupt_reason filtered and turn_ended failed', async () => {
    const records: TelemetryRecord[] = [];
    const local = createTestAgent({ telemetry: recordingTelemetry(records) });
    try {
      local.mockNextProviderResponse({
        parts: [{ type: 'text', text: 'blocked' }],
        finishReason: 'filtered',
        traceId: 'trace-turn-2',
      });
      await local.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
      await local.untilTurnEnd();

      expect(records).toContainEqual({
        event: 'turn_interrupted',
        properties: expect.objectContaining({
          turn_id: 0,
          at_step: 1,
          mode: 'agent',
          interrupt_reason: 'filtered',
          provider_type: 'kimi',
          protocol: 'openai',
          trace_id: 'trace-turn-2',
        }),
      });
      expect(records).toContainEqual({
        event: 'turn_ended',
        properties: expect.objectContaining({
          turn_id: 0,
          reason: 'failed',
          mode: 'agent',
          trace_id: 'trace-turn-2',
        }),
      });
    } finally {
      await local.dispose();
    }
  });

  it.each([
    ['user_cancelled', () => userCancellationReason()],
    ['aborted', () => new Error('stop')],
  ] as const)(
    'emits turn_interrupted with interrupt_reason %s on cancellation',
    async (expected, makeReason) => {
      const records: TelemetryRecord[] = [];
      const local = createTestAgent({ telemetry: recordingTelemetry(records) });
      try {
        const localLoop = local.get(IAgentLoopService);
        let stepStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          stepStarted = resolve;
        });
        localLoop.hooks.onWillBeginStep.register('test-hang', async (hookCtx, next) => {
          stepStarted();
          await new Promise<void>((_, reject) => {
            hookCtx.signal.addEventListener('abort', () => reject(hookCtx.signal.reason), {
              once: true,
            });
          });
          await next();
        });

        const turn = (await localLoop.enqueue(nextTurnMessage('hang')).assigned).turn;
        await started;
        localLoop.cancel(turn.id, makeReason());
        await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });

        expect(records).toContainEqual({
          event: 'turn_interrupted',
          properties: expect.objectContaining({ turn_id: 0, interrupt_reason: expected, mode: 'agent' }),
        });
        expect(records).toContainEqual({
          event: 'turn_ended',
          properties: expect.objectContaining({ reason: 'cancelled' }),
        });
      } finally {
        await local.dispose();
      }
    },
  );
});

describe('interruption reminder', () => {
  let ctx: TestAgentContext;
  let loop: IAgentLoopService;
  const partialSource = {
    turnId: 0, stepId: expect.any(String), step: 1, frameId: undefined, toolCallId: undefined,
  };

  beforeEach(() => {
    ctx = createTestAgent(permissionModeServices('manual'));
    loop = ctx.get(IAgentLoopService);
  });

  afterEach(async () => {
    try {
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  });

  function cancelOnFirstDelta(): IDisposable {
    return ctx.get(IEventBus).subscribe(AssistantDelta, () => {
      loop.cancel();
    });
  }

  function remindersIn(target: TestAgentContext): ContextMessage[] {
    return target.contextData().history.filter(
      (message) =>
        message.origin?.kind === 'injection' && message.origin.variant === 'interruption',
    );
  }

  function interruptionReminders(): ContextMessage[] {
    return remindersIn(ctx);
  }

  function contentPartRecordsIn(target: TestAgentContext): number {
    return target.allEvents.filter(
      (entry) =>
        entry.type === '[wire]' &&
        entry.event === 'context.append_loop_event' &&
        (entry.args as { event?: { type?: string } }).event?.type === 'content.part',
    ).length;
  }

  it('preserves the partial stream and appends one reminder at the cancellation event point', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'partial answer' }, { type: 'text', text: ' more' });
    const subscription = cancelOnFirstDelta();
    const turn = (await loop.enqueue(nextTurnMessage('Hello')).assigned).turn;
    await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
    await subscription.dispose();

    expect(ctx.contextData().history.slice(0, 2)).toEqual([
      expect.objectContaining({ role: 'user', content: [{ type: 'text', text: 'Hello' }] }),
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial answer' }],
        toolCalls: [],
        partial: true,
        source: partialSource,
      },
    ]);
    expect(interruptionReminders()).toHaveLength(1);

    const cancelRecord = ctx.allEvents.find(
      (entry) => entry.type === '[wire]' && entry.event === 'turn.cancel',
    );
    expect(cancelRecord?.args).toMatchObject({
      turnId: 0,
      target: 'active',
      reason: 'user_cancelled',
    });
    const turnEnded = ctx.allEvents.find(
      (entry) => entry.type === '[rpc]' && entry.event === 'turn.ended',
    );
    expect(turnEnded?.args).toMatchObject({
      reason: 'cancelled',
      interruptReason: 'user_cancelled',
    });
    expect(contentPartRecordsIn(ctx)).toBe(1);

    ctx.mockNextResponse({ type: 'text', text: 'second answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Next' }] });
    await ctx.untilTurnEnd();

    expect(interruptionReminders()).toHaveLength(1);
    expect(interruptionReminders()[0]!.content).toEqual([
      {
        type: 'text',
        text: '<system-reminder>\nThe previous turn was interrupted by the user before completion; any partial output shown above is incomplete. The user\'s next message continues the conversation.\n</system-reminder>',
      },
    ]);
    expect(ctx.contextData().history.indexOf(interruptionReminders()[0]!)).toBe(2);
  });

  it('writes one active cancellation when cancel repeats before the turn settles', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'partial answer' }, { type: 'text', text: ' more' });
    const results: boolean[] = [];
    let cancelled = false;
    const subscription = ctx.get(IEventBus).subscribe(AssistantDelta, () => {
      if (cancelled) return;
      cancelled = true;
      results.push(loop.cancel(), loop.cancel());
    });
    const turn = (await loop.enqueue(nextTurnMessage('Hello')).assigned).turn;
    await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
    await subscription.dispose();
    expect(results).toEqual([true, true]);
    expect(
      ctx.allEvents.filter(
        (entry) => entry.type === '[wire]' && entry.event === 'turn.cancel',
      ),
    ).toHaveLength(1);
    ctx.mockNextResponse({ type: 'text', text: 'second answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Next' }] });
    await ctx.untilTurnEnd();
    expect(interruptionReminders()).toHaveLength(1);
  });

  it('preserves the partial stream but appends no reminder on programmatic abort', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'partial answer' }, { type: 'text', text: ' more' });
    const subscription = ctx.get(IEventBus).subscribe(AssistantDelta, () => {
      loop.cancel(undefined, new Error('stop'));
    });
    const turn = (await loop.enqueue(nextTurnMessage('Hello')).assigned).turn;
    await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
    await subscription.dispose();

    expect(ctx.contextData().history).toContainEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'partial answer' }],
      toolCalls: [],
      partial: true,
      source: partialSource,
    });
    expect(interruptionReminders()).toHaveLength(0);

    const cancelRecord = ctx.allEvents.find(
      (entry) => entry.type === '[wire]' && entry.event === 'turn.cancel',
    );
    expect(cancelRecord?.args).toMatchObject({ target: 'active', reason: 'aborted' });
    const turnEnded = ctx.allEvents.find(
      (entry) => entry.type === '[rpc]' && entry.event === 'turn.ended',
    );
    expect(turnEnded?.args).toMatchObject({ reason: 'cancelled', interruptReason: 'aborted' });
  });

  it('does not stack a second reminder without an intervening message', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'partial answer' });
    const subscription = cancelOnFirstDelta();
    const turn = (await loop.enqueue(nextTurnMessage('Hello')).assigned).turn;
    await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
    await subscription.dispose();
    expect(interruptionReminders()).toHaveLength(1);

    ctx.get(IEventBus).publish(
      new TurnEnded({
        turnId: 99,
        reason: 'cancelled',
        interruptReason: 'user_cancelled',
      }),
    );

    ctx.mockNextResponse({ type: 'text', text: 'second answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Next' }] });
    await ctx.untilTurnEnd();
    expect(interruptionReminders()).toHaveLength(1);
  });

  it('appends no reminder when a queued turn is user-cancelled before starting', async () => {
    let release!: () => void;
    let armed = true;
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    loop.hooks.onWillBeginStep.register('test-hang-queued-cancel', async (hookCtx, next) => {
      if (armed) {
        armed = false;
        signalEntered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'unreached' });

    const active = (await loop.enqueue(nextTurnMessage('active')).assigned).turn;
    const queued = (await loop.enqueue(nextTurnMessage('queued')).assigned).turn;
    expect(loop.cancel(queued.id)).toBe(true);
    await expect(queued.result).resolves.toMatchObject({ type: 'cancelled', steps: 0 });
    await entered;
    release();
    loop.cancel(active.id);
    await expect(active.result).resolves.toMatchObject({ type: 'cancelled' });

    expect(interruptionReminders()).toHaveLength(1);
    const queuedCancel = ctx.allEvents.find(
      (entry) =>
        entry.type === '[wire]' &&
        entry.event === 'turn.cancel' &&
        (entry.args as { target?: string }).target === 'queued',
    );
    expect(queuedCancel?.args).toMatchObject({ target: 'queued', reason: 'user_cancelled' });

    ctx.mockNextResponse({ type: 'text', text: 'second answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Next' }] });
    await ctx.untilTurnEnd();
    expect(interruptionReminders()).toHaveLength(1);
  });

  it('sends the partial output and reminder in the next atomic step', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'partial answer' }, { type: 'text', text: ' more' });
    const subscription = cancelOnFirstDelta();
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    await ctx.untilTurnEnd();
    await subscription.dispose();
    ctx.llmInputs();

    ctx.mockNextResponse({ type: 'text', text: 'second answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Next' }] });
    await ctx.untilTurnEnd();

    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
      messages:
        <last>
        assistant: text "partial answer"
        user: text "<system-reminder>\\nThe previous turn was interrupted by the user before completion; any partial output shown above is incomplete. The user's next message continues the conversation.\\n</system-reminder>"
        user: text "Next"
    `);
  });

  it('undo removes the event-point interruption with its cancelled turn', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'partial answer' });
    const subscription = cancelOnFirstDelta();
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Hello' }] });
    await ctx.untilTurnEnd();
    await subscription.dispose();
    expect(interruptionReminders()).toHaveLength(1);
    await loop.settled();

    await ctx.undoHistory(1);

    expect(ctx.contextData().history).toEqual([]);

    ctx.mockNextResponse({ type: 'text', text: 'second answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Next' }] });
    await ctx.untilTurnEnd();
    expect(interruptionReminders()).toHaveLength(0);
  });

  it('preserves partial thinking on user cancel', async () => {
    ctx.mockNextResponse({ type: 'think', think: 'pondering' }, { type: 'text', text: 'answer' });
    const subscription = ctx.get(IEventBus).subscribe(ThinkingDelta, () => {
      loop.cancel();
    });
    const turn = (await loop.enqueue(nextTurnMessage('Hello')).assigned).turn;
    await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
    await subscription.dispose();

    expect(ctx.contextData().history).toContainEqual({
      role: 'assistant',
      content: [{ type: 'think', think: 'pondering' }],
      toolCalls: [],
      partial: true,
      source: partialSource,
    });
    expect(interruptionReminders()).toHaveLength(1);
  });

  it('records no partial content when the stream only produced whitespace', async () => {
    ctx.mockNextResponse({ type: 'text', text: '  ' }, { type: 'text', text: 'answer' });
    const subscription = cancelOnFirstDelta();
    const turn = (await loop.enqueue(nextTurnMessage('Hello')).assigned).turn;
    await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
    await subscription.dispose();

    expect(contentPartRecordsIn(ctx)).toBe(0);
    expect(ctx.contextData().history.slice(0, 2)).toEqual([
      expect.objectContaining({ role: 'user' }),
      { role: 'assistant', content: [], toolCalls: [], partial: true, source: partialSource },
    ]);
    expect(interruptionReminders()).toHaveLength(1);
  });

  it('does not stack a second reminder around a vacuous retry turn', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'partial answer' });
    const first = cancelOnFirstDelta();
    const firstTurn = (await loop.enqueue(nextTurnMessage('Hello')).assigned).turn;
    await expect(firstTurn.result).resolves.toMatchObject({ type: 'cancelled' });
    await first.dispose();
    expect(interruptionReminders()).toHaveLength(1);

    ctx.mockNextResponse({ type: 'text', text: 'retried answer' });
    const onStepStarted = ctx.get(IEventBus).subscribe(TurnStepStarted, () => {
      loop.cancel();
    });
    const retryTurn = (await loop.enqueue(new RetryStepRequest()).assigned).turn;
    await expect(retryTurn.result).resolves.toMatchObject({ type: 'cancelled' });
    await onStepStarted.dispose();
    expect(interruptionReminders()).toHaveLength(1);

    ctx.mockNextResponse({ type: 'text', text: 'third answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Next' }] });
    await ctx.untilTurnEnd();
    expect(interruptionReminders()).toHaveLength(1);
  });

  it('renders a new interruption reminder after an intervening completed turn', async () => {
    ctx.mockNextResponse({ type: 'text', text: 'first partial answer' });
    const first = cancelOnFirstDelta();
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first prompt' }] });
    await ctx.untilTurnEnd();
    await first.dispose();

    ctx.mockNextResponse({ type: 'text', text: 'completed answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'completed prompt' }] });
    await ctx.untilTurnEnd();
    expect(interruptionReminders()).toHaveLength(1);

    ctx.mockNextResponse({ type: 'text', text: 'second partial answer' });
    const second = cancelOnFirstDelta();
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'second prompt' }] });
    await ctx.untilTurnEnd();
    await second.dispose();

    ctx.mockNextResponse({ type: 'text', text: 'final answer' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'final prompt' }] });
    await ctx.untilTurnEnd();
    expect(interruptionReminders()).toHaveLength(2);
  });

  it('does not duplicate recorded content when cancelled during tool execution', async () => {
    const local = createTestAgent(permissionModeServices('yolo'));
    try {
      const slowToolStarted = registerAbortableWorkTool(local);
      const localLoop = local.get(IAgentLoopService);
      local.mockNextResponse(
        { type: 'text', text: 'working' },
        { type: 'function', id: 'call-work-1', name: 'Work', arguments: '{}' },
      );
      local.mockNextResponse(
        { type: 'text', text: 'still working' },
        { type: 'function', id: 'call-work-2', name: 'Work', arguments: '{}' },
      );
      const turn = (await localLoop.enqueue(nextTurnMessage('do work')).assigned).turn;
      await slowToolStarted.promise;
      localLoop.cancel(turn.id);
      await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });

      expect(contentPartRecordsIn(local)).toBe(2);
      expect(remindersIn(local)).toHaveLength(1);

      local.mockNextResponse({ type: 'text', text: 'follow-up answer' });
      await local.rpc.prompt({ input: [{ type: 'text', text: 'again' }] });
      await local.untilTurnEnd();

      const history = local.contextData().history;
      expect(remindersIn(local)).toHaveLength(1);
      const reminderIndex = history.indexOf(remindersIn(local)[0]!);
      expect(history.slice(0, reminderIndex).some((message) => message.role === 'tool')).toBe(true);
      expect(history[reminderIndex + 1]).toMatchObject({
        role: 'user',
        content: [{ type: 'text', text: 'again' }],
      });

      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});

describe('llm requester attempt retry', () => {
  it('discards the interrupted attempt fragments instead of merging them into the retried attempt', async () => {
    const ctx = createTestAgent(agentService(IAgentLLMRequesterService, createRetryingRequester()));
    try {
      const assistantDeltas: AssistantDelta[] = [];
      const subscription = ctx
        .get(IEventBus)
        .subscribe(AssistantDelta, (event) => assistantDeltas.push(event));
      try {
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'hello' }] });
        await ctx.untilTurnEnd();
      } finally {
        await subscription.dispose();
      }

      expect(assistantDeltas.map((event) => event.delta)).toEqual(['Hello', 'World']);
      expect(new Set(assistantDeltas.map((event) => event.partId)).size).toBe(2);
      const contentParts = wireLoopEvents(ctx, 'content.part');
      expect(contentParts).toHaveLength(1);
      expect(contentParts[0]?.['uuid']).toBe(assistantDeltas[1]?.partId);
    } finally {
      await ctx.dispose();
    }
  });
});

describe('post-delivery thinking-only completion', () => {
  it.each(['none', 'bookkeeping', 'synchronous'] as const)('silently completes a normal thinking-only response unless invalidated by subsequent %s tools', async (followup) => {
    const local = createTestAgent(permissionModeServices('yolo'));
    const requester = local.get(IAgentLLMRequesterService);
    const start = requester.start.bind(requester);
    vi.spyOn(requester, 'start').mockImplementation((...args) => {
      const request = start(...args);
      return { ...request, result: request.result.then(response => ({ ...response, completionAuthority: 'normal' as const })) };
    });
    vi.spyOn(requester, 'supportsAssistantPrefill').mockReturnValue(true);
    const delivery = local.get(ISessionDeliveryService);
    await delivery.ready;
    await delivery.set('message');
    const run = vi.fn(async () => ({ output: 'Follow-up completed.', allowsTurnEndWithSendMessage: followup === 'bookkeeping' }));
    local.get(IAgentToolRegistryService).register({
      name: 'FollowupWork', foregroundPolicy: 'instant', description: 'Complete follow-up work.', parameters: { type: 'object' },
      resolveExecution: () => ({ approvalRule: 'FollowupWork', execute: run }),
    });
    local.get(IAgentProfileService).update({ activeToolNames: ['SendMessage', 'FollowupWork'] });
    local.mockNextResponse({ type: 'function', id: 'send-result', name: 'SendMessage', arguments: JSON.stringify({ text: 'The result has been delivered.' }) });
    if (followup !== 'none') local.mockNextResponse({ type: 'function', id: 'followup-work', name: 'FollowupWork', arguments: '{}' });
    local.mockNextResponse({ type: 'think', think: 'The delivered result needs no visible repetition.' });
    if (followup === 'synchronous') local.mockNextResponse({ type: 'text', text: 'Report the follow-up result.' });
    try {
      const handle = await local.get(IAgentPromptService).enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Deliver the result once.' }], toolCalls: [],
      } });
      expect(await handle.completion).toMatchObject({ state: 'completed', result: { type: 'completed' } });
      expect(local.llmCalls).toHaveLength(followup === 'none' ? 2 : followup === 'bookkeeping' ? 3 : 4);
      expect(run).toHaveBeenCalledTimes(followup === 'none' ? 0 : 1);
      const history = local.contextData().history;
      expect(history.some(message => message.role === 'user' && message.content.some(part => part.type === 'text' && part.text === 'Continue.'))).toBe(followup === 'synchronous');
      expect(history.some(message => message.role === 'assistant' && message.content.some(part => part.type === 'text' && part.text === 'Report the follow-up result.'))).toBe(followup === 'synchronous');
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('silently ends a Google no-prefill Turn 1 background task wakeup on completed thinking-only without swallowing truncated MAX_TOKENS', async () => {
    const local = createTestAgent(permissionModeServices('manual'));
    const requester = local.get(IAgentLLMRequesterService);
    const start = requester.start.bind(requester);
    vi.spyOn(requester, 'start').mockImplementation((...args) => {
      const request = start(...args);
      return { ...request, result: request.result.then(response => ({ ...response, completionAuthority: 'normal' as const })) };
    });
    vi.spyOn(requester, 'supportsAssistantPrefill').mockReturnValue(false);
    try {
      local.mockNextProviderResponse({
        parts: [{ type: 'think', think: 'Background task finished; previous user answer already stands.', encrypted: 'sig-google-wakeup' }],
        finishReason: 'completed',
      });
      const loop = local.get(IAgentLoopService);
      const { turn: cleanTurn } = await loop.enqueue(new TaskNotificationStepRequest({
        role: 'user',
        content: [{ type: 'text', text: 'Background verification succeeded.' }],
        toolCalls: [],
        origin: { kind: 'task', taskId: 'task-google-bg1', status: 'completed', notificationId: 'notif-google-bg1' },
      })).assigned;
      expect(await cleanTurn.result).toMatchObject({ type: 'completed', steps: 1, truncated: false });
      expect(local.llmCalls).toHaveLength(1);

      local.mockNextProviderResponse({
        parts: [{ type: 'think', think: 'Truncated mid-thought', encrypted: 'sig-google-truncated' }],
        finishReason: 'truncated',
      });
      const { turn: truncatedTurn } = await loop.enqueue(new TaskNotificationStepRequest({
        role: 'user',
        content: [{ type: 'text', text: 'Second notification.' }],
        toolCalls: [],
        origin: { kind: 'task', taskId: 'task-google-bg2', status: 'completed', notificationId: 'notif-google-bg2' },
      })).assigned;
      expect(await truncatedTurn.result).toMatchObject({ type: 'failed' });
    } finally {
      await local.dispose();
    }
  });

  it('allows peer_thread and cron_job wakeups to inspect with synchronous tools and then end silently on thinking-only', async () => {
    const local = createTestAgent(permissionModeServices('yolo'));
    const requester = local.get(IAgentLLMRequesterService);
    const start = requester.start.bind(requester);
    vi.spyOn(requester, 'start').mockImplementation((...args) => {
      const request = start(...args);
      return { ...request, result: request.result.then((response) => ({ ...response, completionAuthority: 'normal' as const })) };
    });
    vi.spyOn(requester, 'supportsAssistantPrefill').mockReturnValue(true);
    const inspectTool = vi.fn(async () => ({ output: '2026-11-28T01:01:54' }));
    local.get(IAgentToolRegistryService).register({
      name: 'CheckClock',
      foregroundPolicy: 'instant',
      description: 'Read local clock.',
      parameters: { type: 'object' },
      resolveExecution: () => ({ approvalRule: 'CheckClock', execute: inspectTool }),
    });
    local.get(IAgentProfileService).update({ activeToolNames: ['SendMessage', 'CheckClock'] });
    try {
      local.mockNextResponse({ type: 'function', id: 'peer-clock', name: 'CheckClock', arguments: '{}' });
      local.mockNextResponse({ type: 'think', think: 'Night patrol noted; staying in standby without waking user.' });
      const peerHandle = await local.get(IAgentPromptService).enqueue({
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Message from patrol thread: night digest.' }],
          toolCalls: [],
          origin: {
            kind: 'peer_thread',
            source: { hostId: 'local', workspaceId: 'wd_patrol', sessionId: 'session_patrol' },
            messageId: 'msg-patrol-1',
            acceptedAt: Date.now(),
          },
        },
      });
      expect(await peerHandle.completion).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(inspectTool).toHaveBeenCalledTimes(1);
      expect(local.llmCalls).toHaveLength(2);
      expect(local.contextData().history.some((m) =>
        m.role === 'user' && m.content.some((p) => p.type === 'text' && p.text === 'Continue.'))).toBe(false);

      local.mockNextResponse({ type: 'function', id: 'cron-clock', name: 'CheckClock', arguments: '{}' });
      local.mockNextResponse({ type: 'think', think: 'Scheduled check clean; nothing to post.' });
      const cronHandle = await local.get(IAgentPromptService).enqueue({
        message: {
          role: 'user',
          content: [{ type: 'text', text: '<cron-fire jobId="job-1"/>' }],
          toolCalls: [],
          origin: {
            kind: 'cron_job',
            jobId: 'job-1',
            cron: '0 * * * *',
            recurring: true,
            coalescedCount: 1,
            stale: false,
            deliveryMode: 'idle',
          },
        },
      });
      expect(await cronHandle.completion).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(local.llmCalls).toHaveLength(4);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });
});

describe('native empty provider completion', () => {
  it.each([
    { subagent: true, privateSession: false },
    { subagent: true, privateSession: true },
    { subagent: false, privateSession: false },
    { subagent: false, privateSession: true },
  ])('classifies raw Messages output=0 with subagent=$subagent and private=$privateSession without retrying', async ({ subagent, privateSession }) => {
    const create = vi.fn().mockImplementation(async () => (async function* () {
      yield { type: 'message_start', message: { id: 'example-empty', usage: { input_tokens: 30189, output_tokens: 0, cache_read_input_tokens: 20677 } } };
      yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } };
      yield { type: 'message_stop' };
    })());
    const provider = new AnthropicChatProvider({
      model: 'example-model',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.example.test',
      clientFactory: () => ({ messages: { create } }) as unknown as import('@anthropic-ai/sdk').default,
    });
    class FixtureRegistry extends ProtocolAdapterRegistry {
      override createChatProvider(): ChatProvider { return provider; }
    }
    const local = createTestAgent(permissionModeServices('manual'), appService(IProtocolAdapterRegistry, new FixtureRegistry()));
    if (subagent) Reflect.set(local.get(IAgentScopeContext), 'parentAgentId', 'example-parent');
    Reflect.set(local.get(ISessionContext), 'isPrivate', () => privateSession);
    try {
      const handle = await local.get(IAgentPromptService).enqueue({
        id: 'example-empty-prompt',
        message: { role: 'user', content: [{ type: 'text', text: 'Complete the task and report the result.' }], toolCalls: [] },
      });
      const terminal = await handle.completion;
      expect(terminal).toMatchObject({ state: subagent ? 'failed' : 'completed', result: { type: subagent ? 'failed' : 'completed' } });
      if (subagent) {
        const terminalError = (terminal.result as { type?: string; error?: { details?: Record<string, unknown> } } | undefined)?.error;
        expect(terminalError).toMatchObject({ code: 'loop.empty_completion',
          details: privateSession
            ? { providerFinishReason: 'completed', rawFinishReason: 'end_turn', messageId: 'example-empty' }
            : { providerFinishReason: 'completed', rawFinishReason: 'end_turn', messageId: 'example-empty', usage: { output: 0, inputOther: 30189, inputCacheRead: 20677 } },
        });
        expect(Object.hasOwn(terminalError?.details ?? {}, 'usage')).toBe(!privateSession);
      }
      const records = await local.persistedWireRecords();
      const stepEnd = records.find((record) => record.type === 'context.append_loop_event' &&
        (record['event'] as { type?: string } | undefined)?.type === 'step.end')?.['event'] as Record<string, unknown> | undefined;
      expect(stepEnd).toMatchObject({ finishReason: subagent ? 'error' : 'end_turn' });
      expect(Object.hasOwn(stepEnd ?? {}, 'usage')).toBe(!privateSession);
      expect(records.find((record) => record.type === 'turn.ended')).toMatchObject({ reason: subagent ? 'failed' : 'completed' });
      expect(records.find((record) => record.type === 'prompt.outcome_committed')).toMatchObject({ terminal: { state: subagent ? 'failed' : 'completed' } });
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      await local.dispose();
    }
  });

  it.each([true, false])('preserves text-free tool execution with stopTurn=%s', async (stopTurn) => {
    const local = createTestAgent(permissionModeServices('yolo'));
    Reflect.set(local.get(IAgentScopeContext), 'parentAgentId', 'example-parent');
    try {
      local.get(IAgentToolRegistryService).register({
        name: 'FinishWork', foregroundPolicy: 'instant', description: 'Complete work.', parameters: { type: 'object' },
        resolveExecution: () => ({ approvalRule: 'FinishWork', execute: async () => ({ output: 'work saved', stopTurn }) }),
      });
      local.get(IAgentProfileService).update({ activeToolNames: ['FinishWork'] });
      local.mockNextResponse({ type: 'function', id: 'example-work', name: 'FinishWork', arguments: '{}' });
      if (!stopTurn) local.mockNextResponse({ type: 'text', text: 'Work saved.' });
      const handle = await local.get(IAgentPromptService).enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Complete work.' }], toolCalls: [],
      } });
      expect(await handle.completion).toMatchObject({ state: 'completed' });
      expect(local.llmCalls).toHaveLength(stopTurn ? 1 : 2);
    } finally {
      await local.dispose();
    }
  });

  it('does not infer completion authority from a synthetic finish reason and thinking', async () => {
    const local = createTestAgent(permissionModeServices('manual'));
    Reflect.set(local.get(IAgentScopeContext), 'parentAgentId', 'example-parent');
    try {
      local.mockNextResponse({ type: 'think', think: 'deliberate silent completion' });
      local.mockNextResponse({ type: 'text', text: 'Child result' });
      const handle = await local.get(IAgentPromptService).enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Do not add a public reply.' }], toolCalls: [],
      } });
      expect(await handle.completion).toMatchObject({ state: 'completed', result: { type: 'completed' } });
      expect(local.llmCalls).toHaveLength(1);
      expect(local.contextData().history.at(-1)).toMatchObject({
        role: 'assistant',
        content: [{ type: 'think', think: 'deliberate silent completion' }],
        toolCalls: [],
      });
      expect(local.contextData().history.some((message) => message.role === 'user' &&
        message.content.some((part) => part.type === 'text' && part.text === 'Continue.'))).toBe(false);
    } finally {
      await local.dispose();
    }
  });
});

describe('step timing split propagation', () => {
  it.each([false, true])('keeps live timing while suppressing private durable metrics (private=%s)', async (privateSession) => {
    const ctx = createTestAgent(agentService(IAgentLLMRequesterService, createTimingRequester()));
    Reflect.set(ctx.get(ISessionContext), 'isPrivate', () => privateSession);
    try {
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'hello' }] });
      await ctx.untilTurnEnd();

      const timing = {
        llmFirstTokenLatencyMs: 100,
        llmStreamDurationMs: 200,
        llmRequestBuildMs: 30,
        llmServerFirstTokenMs: 70,
        llmServerDecodeMs: 150,
        llmClientConsumeMs: 50,
      };
      const stepCompleted = ctx.allEvents.find(
        (event) => event.type === '[rpc]' && event.event === 'turn.step.completed',
      );
      expect(stepCompleted?.args).toMatchObject(timing);
      const stepEnd = wireLoopEvents(ctx, 'step.end')[0];
      expect(stepEnd).toMatchObject({ finishReason: 'end_turn' });
      if (privateSession) {
        expect(stepEnd).not.toHaveProperty('usage');
        for (const metric of Object.keys(timing)) expect(stepEnd).not.toHaveProperty(metric);
      } else {
        expect(stepEnd).toMatchObject({ ...timing, usage: emptyUsage() });
      }
    } finally {
      await ctx.dispose();
    }
  });
});

describe('aborted step tool execution', () => {
  it('accounts model usage when the step is aborted during tool execution', async () => {
    const ctx = createTestAgent(
      { generate: createAbortedStepGenerate() },
      permissionModeServices('yolo'),
    );
    try {
      const slowToolStarted = registerAbortableWorkTool(ctx);
      const goals = ctx.get(IAgentGoalService);
      await goals.createGoal({ objective: 'finish the task' });
      await goals.setBudgetLimits({ budgetLimits: { tokenBudget: 60 } });
      ctx.get(IEventBus).publish(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));

      const loopService = ctx.get(IAgentLoopService);
      loopService.enqueue(new ContinuationStepRequest());
      const controller = new AbortController();
      const resultPromise = loopService.run({
        turnId: 1,
        signal: controller.signal,
      });
      await slowToolStarted.promise;
      controller.abort(new Error('cancelled by test'));

      await expect(resultPromise).resolves.toMatchObject({ type: 'cancelled', steps: 2 });
      expect(ctx.get(IAgentUsageService).status()).toMatchObject({
        total: {
          inputOther: 107,
          output: 61,
          inputCacheRead: 0,
          inputCacheCreation: 0,
        },
        currentTurn: {
          inputOther: 107,
          output: 61,
          inputCacheRead: 0,
          inputCacheCreation: 0,
        },
      });
      expect(goals.getGoal().goal).toMatchObject({
        status: 'blocked',
        tokensUsed: 61,
        budget: { tokenBudgetReached: true },
      });
    } finally {
      await ctx.dispose();
    }
  });

  it('includes the programmatic abort reason when a tool execution is interrupted', async () => {
    const ctx = createTestAgent(
      { generate: createAbortedStepGenerate() },
      permissionModeServices('yolo'),
    );
    let interrupted:
      | { readonly stepId?: string; readonly reason: string; readonly message?: string }
      | undefined;
    const subscription = ctx
      .get(IEventBus)
      .subscribe(TurnStepInterrupted, (event) => {
        interrupted = event;
      });

    try {
      const slowToolStarted = registerAbortableWorkTool(ctx);
      const loopService = ctx.get(IAgentLoopService);
      loopService.enqueue(new ContinuationStepRequest());
      const controller = new AbortController();
      const result = loopService.run({
        turnId: 1,
        signal: controller.signal,
      });
      await slowToolStarted.promise;
      controller.abort(new Error('Tool execution timed out'));

      await expect(result).resolves.toMatchObject({ type: 'cancelled', steps: 2 });
      expect(interrupted).toMatchObject({
        stepId: expect.any(String),
        reason: 'aborted',
        message: 'Tool execution timed out',
      });
    } finally {
      await subscription.dispose();
      await ctx.dispose();
    }
  });

  it.each([false, true])('keeps steerSignal aborted on the next step when a second boundary request remains queued (skipUnstartedToolsOnInput=%s)', async (skipUnstartedToolsOnInput) => {
    const step1Started = deferred();
    const step1Release = deferred();
    const seenSteerAborted: boolean[] = [];
    const ctx = createTestAgent(
      { initialConfig: { loopControl: { skipUnstartedToolsOnInput } } },
      permissionModeServices('yolo'),
    );
    try {
      const probe: ExecutableTool = {
        name: 'ProbeSteer',
        foregroundPolicy: 'instant',
        description: 'Records steerSignal state.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        resolveExecution: () => ({
          approvalRule: 'ProbeSteer',
          accesses: [],
          execute: async ({ steerSignal }) => {
            step1Started.resolve();
            await step1Release.promise;
            seenSteerAborted.push(steerSignal?.aborted === true);
            return { output: 'ok' };
          },
        }),
      };
      ctx.get(IAgentProfileService).update({ activeToolNames: ['ProbeSteer'] });
      ctx.get(IAgentToolRegistryService).register(probe);
      ctx.mockNextResponse({ type: 'function', id: 'call-1', name: 'ProbeSteer', arguments: '{}' });
      ctx.mockNextResponse({ type: 'function', id: 'call-2', name: 'ProbeSteer', arguments: '{}' });
      ctx.mockNextResponse({ type: 'text', text: 'done' });
      const loopService = ctx.get(IAgentLoopService);
      const receipt = loopService.enqueue(nextTurnMessage('start'));
      const { turn } = await receipt.assigned;

      await step1Started.promise;
      const order: string[] = [];
      const b1 = loopService.atStepBoundary(async () => { order.push('first'); });
      const b2 = loopService.atStepBoundary(async () => { order.push('second'); });
      step1Release.resolve();

      await Promise.all([b1, b2]);
      await expect(turn.result).resolves.toMatchObject({ type: 'completed' });
      expect(order).toEqual(['first', 'second']);
      const call2Result = ctx.project().find((msg) => msg.role === 'tool' && msg.toolCallId === 'call-2');
      if (skipUnstartedToolsOnInput) {
        expect(seenSteerAborted).toEqual([true]);
        expect(JSON.stringify(call2Result?.content ?? '')).toContain('Tool skipped because new input arrived before it started');
      } else {
        expect(seenSteerAborted).toEqual([true, true]);
        expect(JSON.stringify(call2Result?.content ?? '')).toContain('ok');
        expect(JSON.stringify(call2Result?.content ?? '')).not.toContain('Tool skipped because new input arrived before it started');
      }
    } finally {
      await ctx.dispose();
    }
  });

  it.each([undefined, false, true] as const)('finishes mid-step multi-tool batches before delivering steer unless skipUnstartedToolsOnInput is true (%s)', async (skipUnstartedToolsOnInput) => {
    const call1Started = deferred();
    const call1Release = deferred();
    const executed: string[] = [];
    const ctx = createTestAgent(
      skipUnstartedToolsOnInput === undefined
        ? permissionModeServices('yolo')
        : { initialConfig: { loopControl: { skipUnstartedToolsOnInput } } },
      ...(skipUnstartedToolsOnInput === undefined ? [] : [permissionModeServices('yolo')]),
    );
    try {
      const serialTool: ExecutableTool = {
        name: 'SerialStepTool',
        foregroundPolicy: 'instant',
        description: 'Runs serially within a batch.',
        parameters: { type: 'object', properties: { label: { type: 'string' } }, additionalProperties: false },
        resolveExecution: (args) => ({
          approvalRule: 'SerialStepTool',
          execute: async () => {
            const label = String((args as { label?: string }).label ?? '');
            executed.push(label);
            if (label === 'first') {
              call1Started.resolve();
              await call1Release.promise;
            }
            return { output: `ran:${label}` };
          },
        }),
      };
      ctx.get(IAgentProfileService).update({ activeToolNames: ['SerialStepTool'] });
      ctx.get(IAgentToolRegistryService).register(serialTool);
      ctx.mockNextResponse(
        { type: 'function', id: 'batch-1', name: 'SerialStepTool', arguments: '{"label":"first"}' },
        { type: 'function', id: 'batch-2', name: 'SerialStepTool', arguments: '{"label":"second"}' },
      );
      ctx.mockNextResponse({ type: 'text', text: 'handled steer' });
      const loopService = ctx.get(IAgentLoopService);
      const { turn } = await loopService.enqueue(nextTurnMessage('start batch')).assigned;

      await call1Started.promise;
      loopService.enqueue(
        new MessageStepRequest(
          {
            role: 'user',
            content: [{ type: 'text', text: 'mid-step steer' }],
            toolCalls: [],
            origin: { kind: 'user' },
          },
          { kind: 'steer', admission: 'activeTurnOnly', mergeable: true },
        ),
      );
      call1Release.resolve();

      await expect(turn.result).resolves.toMatchObject({ type: 'completed' });
      const messages = ctx.project();
      const batch2Result = messages.find((msg) => msg.role === 'tool' && msg.toolCallId === 'batch-2');
      const steerIndex = messages.findIndex(
        (msg) => msg.role === 'user' && msg.content.some((part) => part.type === 'text' && part.text === 'mid-step steer'),
      );
      const batch2Index = messages.findIndex((msg) => msg.role === 'tool' && msg.toolCallId === 'batch-2');
      expect(steerIndex).toBeGreaterThan(batch2Index);
      if (skipUnstartedToolsOnInput === true) {
        expect(executed).toEqual(['first']);
        expect(JSON.stringify(batch2Result?.content ?? '')).toContain('Tool skipped because new input arrived before it started');
      } else {
        expect(executed).toEqual(['first', 'second']);
        expect(JSON.stringify(batch2Result?.content ?? '')).toContain('ran:second');
        expect(JSON.stringify(batch2Result?.content ?? '')).not.toContain('Tool skipped because new input arrived before it started');
      }
    } finally {
      await ctx.dispose();
    }
  });

  it.each([false, true])('handles [T1, WebSearch] mid-search steer according to skipUnstartedToolsOnInput (%s)', async (skipUnstartedToolsOnInput) => {
    const searchStarted = deferred();
    const searchRelease = deferred();
    let searchAbortedBeforeFinish = false;
    let searchFinished = false;
    const nbSearch = {
      toolDescription: () => '',
      search: vi.fn((_input, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
        searchStarted.resolve();
        const onAbort = () => {
          if (searchFinished) return;
          searchAbortedBeforeFinish = true;
          const err = new Error('steered');
          err.name = 'AbortError';
          reject(err);
        };
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        void searchRelease.promise.then(() => {
          searchFinished = true;
          options?.signal?.removeEventListener('abort', onAbort);
          resolve({
            schema: 'nb-search.search-envelope@1',
            action: 'run',
            execution: 'sync',
            status: 'succeeded',
            output: {
              schema: 'nb-search.results@1',
              channel: 'results',
              results: [{ title: 'Steer Safe Result', url: 'https://example.test/ok', snippet: 'complete' }],
              lane_outcomes: [],
            },
          });
        });
      })),
    } as unknown as INbSearchService;
    const ctx = createTestAgent(
      { initialConfig: { loopControl: { skipUnstartedToolsOnInput } } },
      permissionModeServices('yolo'),
    );
    try {
      const t1: ExecutableTool = {
        name: 'QuickFirst',
        foregroundPolicy: 'instant',
        description: 'Quick first tool.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        resolveExecution: () => ({
          approvalRule: 'QuickFirst',
          accesses: [],
          execute: async () => ({ output: 'first ok' }),
        }),
      };
      ctx.get(IAgentToolRegistryService).register(t1);
      ctx.get(IAgentToolRegistryService).register(new WebSearchTool(nbSearch));
      ctx.get(IAgentProfileService).update({ activeToolNames: ['QuickFirst', 'WebSearch'] });
      ctx.mockNextResponse(
        { type: 'function', id: 'ws-1', name: 'QuickFirst', arguments: '{}' },
        { type: 'function', id: 'ws-2', name: 'WebSearch', arguments: '{"query":"mid-search steer"}' },
      );
      ctx.mockNextResponse({ type: 'text', text: 'done after search' });
      const loopService = ctx.get(IAgentLoopService);
      const { turn } = await loopService.enqueue(nextTurnMessage('search batch')).assigned;

      await searchStarted.promise;
      loopService.enqueue(
        new MessageStepRequest(
          { role: 'user', content: [{ type: 'text', text: 'steer during search' }], toolCalls: [], origin: { kind: 'user' } },
          { kind: 'steer', admission: 'activeTurnOnly', mergeable: true },
        ),
      );
      await Promise.resolve();
      if (!skipUnstartedToolsOnInput) expect(searchAbortedBeforeFinish).toBe(false);
      searchRelease.resolve();

      await expect(turn.result).resolves.toMatchObject({ type: 'completed' });
      const searchResult = ctx.project().find((msg) => msg.role === 'tool' && msg.toolCallId === 'ws-2');
      if (skipUnstartedToolsOnInput) {
        expect(searchAbortedBeforeFinish).toBe(true);
        expect(JSON.stringify(searchResult?.content ?? '')).toContain('New input ended this search early');
      } else {
        expect(searchAbortedBeforeFinish).toBe(false);
        expect(JSON.stringify(searchResult?.content ?? '')).toContain('Steer Safe Result');
      }
    } finally {
      await ctx.dispose();
    }
  });

  it.each([false, true])('handles [T1, Bash] steer before Bash starts according to skipUnstartedToolsOnInput (%s)', async (skipUnstartedToolsOnInput) => {
    const t1Started = deferred();
    const t1Release = deferred();
    const ctx = createTestAgent(
      { initialConfig: { loopControl: { skipUnstartedToolsOnInput } } },
      permissionModeServices('yolo'),
    );
    try {
      const t1: ExecutableTool = {
        name: 'BlockingFirst',
        foregroundPolicy: 'instant',
        description: 'Blocks before Bash starts.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        resolveExecution: () => ({
          approvalRule: 'BlockingFirst',
          execute: async () => {
            t1Started.resolve();
            await t1Release.promise;
            return { output: 'first finished' };
          },
        }),
      };
      ctx.get(IAgentToolRegistryService).register(t1);
      ctx.get(IAgentToolRegistryService).register(ctx.get(IBashTool));
      ctx.get(IAgentProfileService).update({ activeToolNames: ['BlockingFirst', 'Bash'] });
      const spawnSpy = vi.spyOn(ctx.get(IAgentRuntimeService).inspect().process!, 'spawn').mockImplementation(async () => ({
        _serviceBrand: undefined,
        pid: 4242,
        exitCode: 0,
        stdin: new PassThrough(),
        stdout: Readable.from(['bash_ran_ok\n']),
        stderr: Readable.from([]),
        wait: async () => 0,
        kill: async () => {},
        dispose: () => {},
      }));
      ctx.mockNextResponse(
        { type: 'function', id: 'bash-batch-1', name: 'BlockingFirst', arguments: '{}' },
        { type: 'function', id: 'bash-batch-2', name: 'Bash', arguments: '{"command":"echo bash_ran_ok"}' },
      );
      ctx.mockNextResponse({ type: 'text', text: 'done after bash' });
      const loopService = ctx.get(IAgentLoopService);
      const { turn } = await loopService.enqueue(nextTurnMessage('bash batch')).assigned;

      await t1Started.promise;
      loopService.enqueue(
        new MessageStepRequest(
          { role: 'user', content: [{ type: 'text', text: 'steer before bash' }], toolCalls: [], origin: { kind: 'user' } },
          { kind: 'steer', admission: 'activeTurnOnly', mergeable: true },
        ),
      );
      t1Release.resolve();

      await expect(turn.result).resolves.toMatchObject({ type: 'completed' });
      const bashResult = ctx.project().find((msg) => msg.role === 'tool' && msg.toolCallId === 'bash-batch-2');
      const bashContent = JSON.stringify(bashResult?.content ?? '');
      if (skipUnstartedToolsOnInput) {
        expect(spawnSpy).not.toHaveBeenCalled();
        expect(bashContent).toContain('Tool skipped because new input arrived before it started');
      } else {
        expect(spawnSpy).toHaveBeenCalledTimes(1);
        expect(bashContent).not.toContain('Tool skipped because new input arrived before it started');
        expect(bashContent).not.toContain('New input arrived before this command started');
        expect(bashContent).not.toContain('Tool execution failed');
        expect(bashContent).toMatch(/bash_ran_ok|task_id|background/i);
      }
    } finally {
      await ctx.dispose();
    }
  });

  it('does not abort steerSignal or detach foreground work for non-preempting model-switch boundaries, preserving Stop cancellation', async () => {
    const toolStarted = deferred();
    let observedSteerAborted = false;
    let observedHardAbort = false;
    const ctx = createTestAgent(permissionModeServices('yolo'));
    try {
      const probe: ExecutableTool = {
        name: 'ForegroundSwitchProbe',
        foregroundPolicy: 'detachable_task',
        description: 'Waits in foreground until aborted.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        resolveExecution: () => ({
          approvalRule: 'ForegroundSwitchProbe',
          accesses: [],
          execute: async ({ signal, steerSignal }) => {
            toolStarted.resolve();
            steerSignal?.addEventListener('abort', () => { observedSteerAborted = true; }, { once: true });
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => {
                observedHardAbort = true;
                resolve();
              }, { once: true });
            });
            return { isError: true, output: 'aborted' };
          },
        }),
      };
      ctx.get(IAgentProfileService).update({ activeToolNames: ['ForegroundSwitchProbe'] });
      ctx.get(IAgentToolRegistryService).register(probe);
      ctx.mockNextResponse({ type: 'function', id: 'call-fg', name: 'ForegroundSwitchProbe', arguments: '{}' });
      const loopService = ctx.get(IAgentLoopService);
      const { turn } = await loopService.enqueue(nextTurnMessage('run foreground')).assigned;

      await toolStarted.promise;
      const switchBoundary = loopService.atStepBoundary(async () => {}, { preemptForeground: false });
      await Promise.resolve();
      await Promise.resolve();
      expect(observedSteerAborted).toBe(false);

      loopService.cancelFromUser(turn.id);
      await expect(switchBoundary).rejects.toThrow();
      await expect(turn.result).resolves.toMatchObject({ type: 'cancelled' });
      expect(observedSteerAborted).toBe(false);
      expect(observedHardAbort).toBe(true);
    } finally {
      await ctx.dispose();
    }
  });

  it('preempts foreground waits immediately via preemptForegroundForInput and holds the step boundary until the steer callback is registered and released', async () => {
    const ctx = createTestAgent(permissionModeServices('yolo'));
    try {
      const toolStarted = deferred();
      const observedEvents: string[] = [];
      const probe: ExecutableTool = {
        name: 'ForegroundPreemptHoldProbe',
        foregroundPolicy: 'steerable_wait',
        description: 'Releases immediately when steered.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        resolveExecution: () => ({
          approvalRule: 'ForegroundPreemptHoldProbe',
          accesses: [],
          execute: async ({ steerSignal }) => {
            toolStarted.resolve();
            if (!steerSignal?.aborted) {
              await new Promise<void>((resolve) => {
                steerSignal?.addEventListener('abort', () => resolve(), { once: true });
              });
            }
            observedEvents.push('tool_released');
            return { output: 'released on steer' };
          },
        }),
      };
      ctx.get(IAgentProfileService).update({ activeToolNames: ['ForegroundPreemptHoldProbe'] });
      ctx.get(IAgentToolRegistryService).register(probe);
      ctx.mockNextResponse({ type: 'function', id: 'call-hold', name: 'ForegroundPreemptHoldProbe', arguments: '{}' });
      ctx.mockNextResponse({ type: 'text', text: 'step two after preempt handoff' });

      const loopService = ctx.get(IAgentLoopService);
      const { turn } = await loopService.enqueue(nextTurnMessage('start preempt hold probe')).assigned;
      await toolStarted.promise;

      const releaseHold = loopService.preemptForegroundForInput!(turn.id);
      await vi.waitFor(() => expect(observedEvents).toEqual(['tool_released']));

      const boundaryDone = loopService.atStepBoundary(async () => {
        observedEvents.push('steer_boundary');
      });
      releaseHold();

      await boundaryDone;
      await expect(turn.result).resolves.toMatchObject({ type: 'completed', steps: 2 });
      expect(observedEvents).toEqual(['tool_released', 'steer_boundary']);
    } finally {
      await ctx.dispose();
    }
  });

  it('rejects native turn creation for external executor profiles without emitting turn_interrupted', async () => {
    const ctx = createTestAgent(permissionModeServices('yolo'));
    try {
      const profile = ctx.get(IAgentProfileService);
      profile.applyBindingSnapshot({ ...profile.data(), executorId: 'codex-app-server' });
      const loopService = ctx.get(IAgentLoopService);

      let thrown: unknown;
      try {
        loopService.enqueue(nextTurnMessage('must not start native turn'));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({
        code: ErrorCodes.REQUEST_INVALID,
      });

      const interrupted = ctx.allEvents.filter(
        (event) =>
          (event.type === '[wire]' && event.event === 'turn.interrupted') ||
          (event.type === '[rpc]' && event.event === 'turn.interrupted'),
      );
      expect(interrupted).toEqual([]);
      expect(ctx.llmCalls).toHaveLength(0);
    } finally {
      await ctx.dispose();
    }
  });
});

function nextTurnMessage(text: string): MessageStepRequest {
  return new MessageStepRequest(
    {
      role: 'user',
      content: [{ type: 'text', text }],
      toolCalls: [],
      origin: { kind: 'user' },
    },
    { admission: 'newTurn' },
  );
}

function wireLoopEvents(
  target: TestAgentContext,
  eventType: string,
): Array<Record<string, unknown>> {
  return target.allEvents
    .filter(
      (entry) =>
        entry.type === '[wire]' &&
        entry.event === 'context.append_loop_event' &&
        (entry.args as { event?: { type?: string } }).event?.type === eventType,
    )
    .map((entry) => (entry.args as { event: Record<string, unknown> }).event);
}

function createTimingRequester(): IAgentLLMRequesterService {
  const timing: ModelRequestTiming = {
    firstTokenLatencyMs: 100,
    streamDurationMs: 200,
    requestBuildMs: 30,
    serverFirstTokenMs: 70,
    serverDecodeMs: 150,
    clientConsumeMs: 50,
  };

  const requester: IAgentLLMRequesterService = {
    _serviceBrand: undefined,
    prepareTurnConfig: () => ({ thinkingEffort: 'off' }),
    invalidatePromptSnapshots: () => 0,
    armAnthropicResponseCapture: () => { throw new Error('response capture is unused in this fixture'); },
    anthropicResponseCaptureStatus: async () => null,
    stopAnthropicResponseCapture: () => { throw new Error('response capture is unused in this fixture'); },
    async request(_overrides, onPart = () => {}) {
      await onPart({ type: 'text', text: 'answer' });
      return {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'answer' }],
          toolCalls: [],
        },
        usage: emptyUsage(),
        model: 'mock-model',
        timing,
      };
    },
    start(overrides, onPart, signal) {
      return { trace: { traceId: undefined }, result: this.request(overrides, onPart, signal) };
    },
  };
  return requester;
}

function createRetryingRequester(): IAgentLLMRequesterService {
  const requester: IAgentLLMRequesterService = {
    _serviceBrand: undefined,
    prepareTurnConfig: () => ({ thinkingEffort: 'off' }),
    invalidatePromptSnapshots: () => 0,
    armAnthropicResponseCapture: () => { throw new Error('response capture is unused in this fixture'); },
    anthropicResponseCaptureStatus: async () => null,
    stopAnthropicResponseCapture: () => { throw new Error('response capture is unused in this fixture'); },
    async request(overrides = {}, onPart = () => {}) {
      await onPart({ type: 'text', text: 'Hello' });
      overrides.onAttemptRetry?.('discard');
      await onPart({ type: 'text', text: 'World' });
      return {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'World' }],
          toolCalls: [],
        },
        usage: emptyUsage(),
        model: 'mock-model',
      };
    },
    start(overrides, onPart, signal) {
      return { trace: { traceId: undefined }, result: this.request(overrides, onPart, signal) };
    },
  };
  return requester;
}

function createAbortedStepGenerate(): GenerateFn {
  const usages = [
    { inputOther: 100, output: 50, inputCacheRead: 0, inputCacheCreation: 0 },
    { inputOther: 7, output: 11, inputCacheRead: 0, inputCacheCreation: 0 },
  ];
  let requestIndex = 0;

  return async () => {
    const usage = usages[requestIndex];
    if (usage === undefined) throw new Error('Unexpected model request');
    requestIndex += 1;
    return {
      id: `response-${String(requestIndex)}`,
      message: {
        role: 'assistant',
        content: [],
        toolCalls: [
          {
            type: 'function',
            id: `call-work-${String(requestIndex)}`,
            name: 'Work',
            arguments: '{}',
          },
        ],
      },
      usage,
      finishReason: 'tool_calls',
      rawFinishReason: 'tool_calls',
    };
  };
}

function registerAbortableWorkTool(ctx: TestAgentContext): ReturnType<typeof deferred> {
  const slowToolStarted = deferred();
  let executions = 0;
  const tool: ExecutableTool = {
    name: 'Work',
    foregroundPolicy: 'bounded_io',
    description: 'Run one fast operation and one cancellable operation.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    resolveExecution: () => ({
      approvalRule: 'Work',
      accesses: [],
      execute: async ({ signal }) => {
        executions += 1;
        if (executions === 1) return { output: 'first step complete' };
        slowToolStarted.resolve();
        if (!signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          });
        }
        return { output: 'second step cancelled' };
      },
    }),
  };
  ctx.get(IAgentProfileService).update({ activeToolNames: ['Work'] });
  ctx.get(IAgentToolRegistryService).register(tool);
  return slowToolStarted;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
