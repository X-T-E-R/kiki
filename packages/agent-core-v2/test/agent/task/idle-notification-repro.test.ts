import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { Readable } from 'node:stream';
import { createControlledPromise } from '@antfu/utils';
import type { IHostProcess } from '#/os/interface/hostProcess';
import { ProcessTask } from '#/agent/tools/os/bash/process-task';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { Emitter, Event } from '#/_base/event';
import { IAgentLifecycleService, type AgentWillSealTranscriptEvent } from '#/session/agentLifecycle/agentLifecycle';
import { AgentCollaborationRegistry, COLLABORATION_LATEST_TASK_LABEL, IAgentCollaborationRegistry } from '#/session/agentCollaboration/registry';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionSubagentService, pendingSubagentReceiptsKey, type AgentRunRequest } from '#/session/subagent/subagent';
import { ISessionStateService } from '#/session/state/sessionState';
import { IAgentStateService } from '#/agent/state/agentState';
import { AutonomousReceiptDelivered, autonomousReceiptsKey } from '#/session/subagent/autonomousReceiptOps';
import { AgentBranchGuardService, IAgentBranchGuardService } from '#/features/btw/agentBranchGuardService';
import { AgentBranchSealed, BranchTurnMerged, branchSealedKey } from '#/features/btw/branchOps';
import { ISessionBranchService } from '#/features/btw/btw';
import { SessionBranchService } from '#/features/btw/btwService';
import { IFileSystemStorageService, StorageError, StorageErrors } from '#/persistence/interface/storage';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { AgentTaskPersistence } from '#/agent/task/persist';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { withRestoreLifetime } from '#/session/agentLifecycle/restoreTiming';
import { mirrorAgentRun } from '#/session/subagent/mirrorAgentRun';
import { IAgentCollaborationMessageStore } from '#/session/agentCollaboration/messageMailbox';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLLMRequesterService, type AgentLLMRequestFinish } from '#/agent/llmRequester/llmRequester';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ISessionDispatchService } from '#/session/dispatch/dispatch';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LifecycleScope } from '#/app/scopes';
import { type IAgentScopeHandle } from '#/_base/di/scope';
import type { generate as kosongGenerate } from '#/kosong/contract/generate';
import { ChatProviderError } from '#/kosong/contract/errors';
import { IConfigService } from '#/app/config/config';
import { LOOP_CONTROL_SECTION } from '#/agent/loop/configSection';
import { IAgentTaskService, type AgentTaskInfo } from '#/agent/task/task';
import { IAgentListTool } from '#/agent/tools/agent-list/agent-list';
import { IAgentConversationUndoService } from '#/agent/undo/undo';
import { SubagentTask } from '#/agent/tools/agent/subagent-task';
import { QuestionBackgroundTask } from '#/agent/tools/ask-user-question/question-background-task';
import { escapeXml } from '#/_base/utils/xml-escape';
import { runAgentTurn } from '#/session/subagent/runAgentTurn';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentPromptService, reservePrompt } from '#/agent/prompt/prompt';
import { IAgentGoalService } from '#/agent/goal/goal';
import { GoalUpdate } from '#/agent/goal/goalOps';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { ISessionActivityView } from '#/session/sessionActivity/sessionActivity';
import {
  agentService,
  sessionService,
  taskServices,
  createTestAgent,
  homeDirServices,
  type TestAgentContext,
} from '../../harness';
import {
  createAgentTaskPersistence,
  TASK_TEST_AGENT_SCOPE,
  type TaskServiceTestManager,
} from './stubs';

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

function agentTask(
  completion: Promise<{ result: string }>,
  description: string,
): SubagentTask {
  return new SubagentTask(
    { agentId: 'agent-child', profileName: 'coder', completion },
    description,
    new AbortController(),
  );
}

function controlledProcessTask(
  description: string,
): {
  readonly task: ProcessTask;
  resolve(exitCode?: number, text?: string): void;
} {
  const exit = createControlledPromise<number>();
  const stdout = new Readable({ read() {} });
  const proc = {
    _serviceBrand: undefined,
    pid: 61099,
    exitCode: null,
    stdout,
    stderr: Readable.from([]),
    stdin: { write: vi.fn(), end: vi.fn() },
    wait: () => exit,
    kill: async () => { exit.resolve(1); },
    dispose: async () => {},
  } as unknown as IHostProcess;
  return {
    task: new ProcessTask(proc, 'example-command', description),
    resolve: (exitCode = 0, text?: string) => {
      if (text !== undefined) stdout.push(text);
      stdout.push(null);
      exit.resolve(exitCode);
    },
  };
}

function notifiedCount(ctx: TestAgentContext): number {
  return ctx.allEvents.filter((e) => e.type === '[rpc]' && e.event === 'task.notified').length;
}

async function receiptPair(maxRunningTasks?: number) {
  const creating = new Emitter<IAgentScopeHandle>();
  const created = new Emitter<IAgentScopeHandle>();
  const sealing = new Emitter<AgentWillSealTranscriptEvent>();
  const handles = new Map<string, IAgentScopeHandle>();
  const pendingMail = new Set<string>();
  const pendingChanged = new Emitter<{ sessionId: string; agentId: string }>();
  const folding = new Set<string>();
  const foldSettled = new Emitter<string>();
  const branches = sessionService(ISessionBranchService, {
    isFolding: (agentId: string) => folding.has(agentId),
    onDidSettleFold: foldSettled.event,
  } as unknown as ISessionBranchService);
  const mailbox = sessionService(IAgentCollaborationMessageStore, {
    _serviceBrand: undefined,
    onDidChangePending: pendingChanged.event,
    listPendingAgents: async () => [...pendingMail], nextQueued: async () => undefined,
    accept: async () => { throw new Error('Mailbox writes are unused in this fixture'); },
    markDelivered: async () => true,
    discardPending: async () => ({ discarded: 0 }),
  });
  const parent = createTestAgent(mailbox, sessionService(IAgentLifecycleService, {
    _serviceBrand: undefined,
    onWillCreate: creating.event,
    onDidCreate: created.event,
    onDidDispose: Event.None as Event<string>,
    onWillSealTranscript: sealing.event,
    get: (id: string) => handles.get(id),
    list: () => [...handles.values()],
    create: async () => { throw new Error('Agent creation is unused in this fixture'); },
    commitCreate: () => {}, discard: async () => {},
    fork: async () => { throw new Error('Agent forks are unused in this fixture'); },
    broadcastPermissionMode: () => {}, countPendingBackgroundTasks: () => 0,
    drainBackgroundTasks: async () => {}, remove: async () => {},
  }));
  if (maxRunningTasks !== undefined) {
    const config = parent.get(IConfigService);
    const get = config.get.bind(config);
    vi.spyOn(config, 'get').mockImplementation(((domain: string) => domain === 'task' ? { maxRunningTasks } : get(domain)) as IConfigService['get']);
  }
  const metadata = parent.get(ISessionMetadata);
  const child = createTestAgent(
    mailbox,
    branches,
    sessionService(ISessionMetadata, metadata),
    sessionService(ISessionSubagentService, parent.get(ISessionSubagentService)),
    sessionService(IAgentLifecycleService, parent.get(IAgentLifecycleService)),
    agentService(IAgentScopeContext, makeAgentScopeContext({
      agentId: 'agent-child', parentAgentId: 'main', agentScope: 'agents/agent-child',
    })),
  );
  const parentHandle: IAgentScopeHandle = { kind: 'agent', id: 'main', accessor: { get: (id) => parent.get(id) }, dispose: () => {} };
  const childHandle: IAgentScopeHandle = { kind: 'agent', id: 'agent-child', accessor: { get: (id) => child.get(id) }, dispose: () => {} };
  handles.set('main', parentHandle);
  handles.set('agent-child', childHandle);
  await metadata.registerAgent('agent-child', { type: 'sub', parentAgentId: 'main', labels: { profileName: 'example-worker' } });
  creating.fire(parentHandle);
  creating.fire(childHandle);
  created.fire(parentHandle);
  created.fire(childHandle);
  return {
    parent, child, metadata, handles, parentHandle, childHandle, sealing, creating, created,
    setChildMailPending(pending: boolean) {
      if (pending) pendingMail.add(childHandle.id);
      else pendingMail.delete(childHandle.id);
      pendingChanged.fire({ sessionId: child.get(ISessionContext).sessionId, agentId: childHandle.id });
    },
    setChildFolding(active: boolean) {
      if (active) folding.add(childHandle.id);
      else folding.delete(childHandle.id);
      if (!active) foldSettled.fire(childHandle.id);
    },
    dispose: async () => {
      foldSettled.dispose();
      pendingChanged.dispose();
      creating.dispose();
      created.dispose();
      sealing.dispose();
      handles.clear();
      await child.dispose();
      await parent.dispose();
    },
  };
}

describe('autonomous child receipt return', () => {
  it('returns the user-reserved continuation, not the suppressed transport task', async () => {
    const { parent, child, metadata, dispose } = await receiptPair();
    try {
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, status: 'failed', taskId: 'agent-previous', error: 'Previous run timed out' }));
      child.mockNextResponse({ type: 'text', text: 'Completed after user follow-up.' });
      parent.mockNextResponse({ type: 'text', text: 'Received the result.' });
      const reserved = reservePrompt(child.get(IAgentPromptService), undefined, false, undefined, { parentReceiptManaged: true });
      try {
        const prompt = await reserved.submit({ role: 'user', content: [{ type: 'text', text: 'Continue from the previous run.' }], toolCalls: [], origin: { kind: 'user' } });
        expect((await prompt.completion).state).toBe('completed');
      } finally {
        await reserved.dispose();
      }
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      const tasks = parent.get(IAgentTaskService);
      const [result] = tasks.list(false);
      expect(result).toMatchObject({ status: 'completed', receiptVerification: 'verified', agentId: 'agent-child' });
      expect(await tasks.readOutput(result!.taskId)).toBe('Completed after user follow-up.');
      expect((await child.persistedWireRecords()).find((record) => record.type === 'turn.prompt')).toMatchObject({ parentReceiptManaged: false });
    } finally {
      await dispose();
    }
  });

  it('returns a user continuation to its cold branch parent, which then reports to main', async () => {
    const fx = await receiptPair();
    const { parent, child: branch, metadata, handles, creating, created } = fx;
    const leaf = createTestAgent(
      sessionService(IAgentCollaborationMessageStore, parent.get(IAgentCollaborationMessageStore)),
      sessionService(ISessionMetadata, metadata),
      sessionService(ISessionSubagentService, parent.get(ISessionSubagentService)),
      sessionService(IAgentLifecycleService, parent.get(IAgentLifecycleService)),
      agentService(IAgentScopeContext, makeAgentScopeContext({ agentId: 'agent-leaf', parentAgentId: 'agent-child', agentScope: 'agents/agent-leaf' })),
    );
    try {
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, labels: { ...meta.labels, branch: 'true', branchInitiator: 'agent', autonomousReceiptPolicy: 'local' } }));
      await metadata.registerAgent('agent-leaf', { type: 'sub', parentAgentId: 'agent-child', status: 'failed', error: 'Previous run timed out' });
      const leafHandle: IAgentScopeHandle = { kind: 'agent', id: 'agent-leaf', accessor: { get: (id) => leaf.get(id) }, dispose: () => {} };
      handles.set(leafHandle.id, leafHandle);
      creating.fire(leafHandle);
      created.fire(leafHandle);
      handles.delete(fx.childHandle.id);
      const restore = vi.spyOn(parent.get(IAgentLifecycleService), 'create').mockImplementation(async () => {
        handles.set(fx.childHandle.id, fx.childHandle);
        return fx.childHandle;
      });
      leaf.mockNextResponse({ type: 'text', text: 'Leaf result after GUI follow-up.' });
      branch.mockNextResponse({ type: 'text', text: 'Branch result after the leaf receipt.' });
      parent.mockNextResponse({ type: 'text', text: 'Received the branch result.' });
      const reserved = reservePrompt(leaf.get(IAgentPromptService), undefined, false, undefined, { parentReceiptManaged: true });
      try {
        const prompt = await reserved.submit({ role: 'user', content: [{ type: 'text', text: 'Continue.' }], toolCalls: [], origin: { kind: 'user' } });
        const outcome = await prompt.completion;
        expect(outcome.state, outcome.result?.type === 'failed' ? String(outcome.result.error) : '').toBe('completed');
      } finally {
        await reserved.dispose();
      }
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      expect(restore).toHaveBeenCalledWith(expect.objectContaining({ agentId: fx.childHandle.id }));
      const [branchReceipt] = branch.get(IAgentTaskService).list(false);
      expect(branchReceipt).toMatchObject({ agentId: 'agent-leaf', status: 'completed', receiptVerification: 'verified' });
      expect(await branch.get(IAgentTaskService).readOutput(branchReceipt!.taskId)).toBe('Leaf result after GUI follow-up.');
      const [mainReceipt] = parent.get(IAgentTaskService).list(false);
      expect(await parent.get(IAgentTaskService).readOutput(mainReceipt!.taskId)).toContain('Branch result after the leaf receipt.');
      expect(notifiedCount(branch)).toBe(1);
    } finally {
      await leaf.dispose();
      await fx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([false, true])('waits for downstream work and respects the branch merge watermark (%s)', async (merged) => {
    const { parent, child, metadata, dispose } = await receiptPair();
    const downstream = createControlledPromise<{ result: string }>();
    try {
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, labels: { ...meta.labels, branch: 'true', branchInitiator: 'agent', autonomousReceiptPolicy: 'local' } }));
      const tasks = child.get(IAgentTaskService);
      const taskId = tasks.registerTask(agentTask(downstream, 'Downstream work'), { detached: true });
      child.mockNextResponse({ type: 'text', text: 'Waiting for downstream work.' });
      const first = await child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Start branch work.' }], toolCalls: [], origin: { kind: 'user' } } });
      expect((await first.completion).state).toBe('completed');
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
      child.mockNextResponse({ type: 'text', text: 'Branch result after downstream work.' });
      parent.mockNextResponse({ type: 'text', text: 'Received the branch result.' });
      const ended = child.untilTurnEnd();
      const mergeHook = merged ? child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.staged-merge', async ({ turnId }, next) => {
        await child.get(IEventDispatcher).dispatchDurably(new BranchTurnMerged({ turnId }));
        await next();
      }) : undefined;
      downstream.resolve({ result: 'Downstream result.' });
      await ended;
      await mergeHook?.dispose();
      await vi.waitFor(() => expect(child.get(IAgentStateService).get(autonomousReceiptsKey).pending).toEqual({}));
      const result = parent.get(IAgentTaskService).list(false);
      expect(result).toHaveLength(merged ? 0 : 1);
      if (!merged) expect(await parent.get(IAgentTaskService).readOutput(result[0]!.taskId)).toContain('Branch result after downstream work.');
      expect(await tasks.getTaskSnapshot(taskId)).toMatchObject({ status: 'completed' });
    } finally {
      downstream.resolve({ result: 'Downstream result.' });
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not wake main for an idle branch while its mailbox has queued input', async () => {
    const { parent, child, metadata, setChildMailPending, dispose } = await receiptPair();
    try {
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, labels: { ...meta.labels, branch: 'true', branchInitiator: 'agent', autonomousReceiptPolicy: 'local' } }));
      const readPending = vi.spyOn(child.get(IAgentCollaborationMessageStore), 'listPendingAgents');
      setChildMailPending(true);
      child.mockNextResponse({ type: 'text', text: 'Waiting at the end of this turn.' });
      parent.mockNextResponse({ type: 'text', text: 'Received the branch handoff.' });
      const prompt = await child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Start the branch.' }], toolCalls: [], origin: { kind: 'user' } } });
      expect((await prompt.completion).state).toBe('completed');
      await vi.waitFor(() => expect(readPending).toHaveBeenCalled());
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
      setChildMailPending(false);
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      expect(parent.get(IAgentTaskService).list(false)).toEqual([expect.objectContaining({ status: 'completed', receiptVerification: 'verified' })]);
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('preserves the failure from an unmerged branch in the parent receipt', async () => {
    const { parent, child, metadata, dispose } = await receiptPair();
    try {
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, labels: { ...meta.labels, branch: 'true', branchInitiator: 'agent', autonomousReceiptPolicy: 'local' } }));
      child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.branch-failure', () => {
        throw new Error('Example branch execution failure');
      });
      parent.mockNextResponse({ type: 'text', text: 'Noted the branch failure.' });
      const prompt = await child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Start the branch.' }], toolCalls: [], origin: { kind: 'user' } } });
      expect((await prompt.completion).state).toBe('failed');
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      const tasks = parent.get(IAgentTaskService);
      const [receipt] = tasks.list(false);
      expect(receipt).toMatchObject({ status: 'failed', stopReason: expect.stringContaining('Example branch execution failure'), receiptVerification: 'verified' });
      expect(await tasks.readOutput(receipt!.taskId)).toContain('HistoryRead');
      expect((await metadata.read()).agents?.['agent-child']?.branchTurn).toMatchObject({ outcome: 'failed' });
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('holds an unmerged idle branch receipt while its Merge is in flight and drops it once the watermark lands', async () => {
    const { parent, child, metadata, setChildFolding, dispose } = await receiptPair();
    try {
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, labels: { ...meta.labels, branch: 'true', branchInitiator: 'agent', autonomousReceiptPolicy: 'local' } }));
      setChildFolding(true);
      child.mockNextResponse({ type: 'text', text: 'Branch work is ready to merge.' });
      const prompt = await child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Start the branch.' }], toolCalls: [], origin: { kind: 'user' } } });
      expect((await prompt.completion).state).toBe('completed');
      await child.get(IAgentLoopService).settled();
      await vi.waitFor(() => expect(Object.keys(child.get(IAgentStateService).get(autonomousReceiptsKey).pending)).toHaveLength(1));
      const [turnId] = Object.values(child.get(IAgentStateService).get(autonomousReceiptsKey).pending).map((receipt) => receipt.turnId);
      expect(turnId).toBeTypeOf('number');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
      await child.get(IEventDispatcher).dispatchDurably(new BranchTurnMerged({ turnId: turnId! }));
      setChildFolding(false);
      await vi.waitFor(() => expect(child.get(IAgentStateService).get(autonomousReceiptsKey).pending).toEqual({}));
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
      expect(notifiedCount(parent)).toBe(0);
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([true, false])(
    'admits same-turn post-Merge input and tool checks, publishes a second Merge without duplicate receipt (%s), or delivers uncovered fallback receipt',
    async (publishSecondMerge) => {
      const creating = new Emitter<IAgentScopeHandle>();
      const created = new Emitter<IAgentScopeHandle>();
      const sealing = new Emitter<AgentWillSealTranscriptEvent>();
      const handles = new Map<string, IAgentScopeHandle>();
      const pendingMail = new Set<string>();
      const pendingChanged = new Emitter<{ sessionId: string; agentId: string }>();
      const mailbox = sessionService(IAgentCollaborationMessageStore, {
        _serviceBrand: undefined,
        onDidChangePending: pendingChanged.event,
        listPendingAgents: async () => [...pendingMail],
        nextQueued: async () => undefined,
        accept: async () => { throw new Error('unused'); },
        markDelivered: async () => true,
        discardPending: async () => ({ discarded: 0 }),
      });
      const lifecycleStub = sessionService(IAgentLifecycleService, {
        _serviceBrand: undefined,
        onWillCreate: creating.event,
        onDidCreate: created.event,
        onDidDispose: Event.None as Event<string>,
        onWillSealTranscript: sealing.event,
        get: (id: string) => handles.get(id),
        list: () => [...handles.values()],
        create: async () => { throw new Error('unused'); },
        commitCreate: () => {},
        discard: async () => {},
        fork: async () => { throw new Error('unused'); },
        broadcastPermissionMode: () => {},
        countPendingBackgroundTasks: () => 0,
        drainBackgroundTasks: async () => {},
        remove: async () => {},
      });
      const parent = createTestAgent(
        mailbox,
        lifecycleStub,
        sessionService(IAgentCollaborationRegistry, new SyncDescriptor(AgentCollaborationRegistry)),
        sessionService(ISessionBranchService, new SyncDescriptor(SessionBranchService)),
      );
      const metadata = parent.get(ISessionMetadata);
      const branchService = parent.get(ISessionBranchService);
      const child = createTestAgent(
        mailbox,
        lifecycleStub,
        sessionService(ISessionBranchService, branchService),
        sessionService(ISessionMetadata, metadata),
        sessionService(ISessionSubagentService, parent.get(ISessionSubagentService)),
        agentService(IAgentScopeContext, makeAgentScopeContext({
          agentId: 'agent-branch',
          parentAgentId: 'main',
          agentScope: 'agents/agent-branch',
          isBranch: true,
        })),
      );
      const parentHandle: IAgentScopeHandle = { kind: 'agent', id: 'main', accessor: { get: (id) => parent.get(id) }, dispose: () => {} };
      const childHandle: IAgentScopeHandle = { kind: 'agent', id: 'agent-branch', accessor: { get: (id) => child.get(id) }, dispose: () => {} };
      handles.set('main', parentHandle);
      handles.set('agent-branch', childHandle);
      await metadata.registerAgent('agent-branch', {
        type: 'sub',
        parentAgentId: 'main',
        userLabel: 'Verify port check',
        labels: { branch: 'true', branchInitiator: 'agent', autonomousReceiptPolicy: 'local' },
      });
      creating.fire(parentHandle);
      creating.fire(childHandle);
      created.fire(parentHandle);
      created.fire(childHandle);

      try {
        await child.ready;
        await parent.ready;
        child.get(IAgentBranchGuardService);
        let steerPromise: Promise<unknown> | undefined;
        child.get(IAgentToolExecutorService).hooks.onDidExecuteTool.register('test.inject-steer-after-merge', async (event, next) => {
          if (event.toolCall.id === 'call-merge-1') {
            expect(event.result.isError).not.toBe(true);
            expect(child.get(IAgentStateService).get(branchSealedKey)).toBe(true);
            const prompts = child.get(IAgentPromptService);
            steerPromise = (async () => {
              const queued = await prompts.enqueue({
                message: {
                  role: 'user',
                  content: [{ type: 'text', text: 'One more check: confirm retry cap in TodoList.' }],
                  toolCalls: [],
                  origin: {
                    kind: 'agent_message',
                    messageId: 'mail-step2',
                    senderAgentId: 'main',
                    senderTaskName: 'main',
                  },
                },
                waitForLaunch: false,
              });
              return prompts.steer([queued.id]);
            })();
          } else if (event.toolCall.id === 'call-check-after-merge') {
            expect(event.result.isError).not.toBe(true);
          } else if (event.toolCall.id === 'call-merge-2') {
            expect(event.result.isError).not.toBe(true);
          }
          await next();
        });
        let stepCount = 0;
        child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.verify-midturn-steer', async (_step, next) => {
          stepCount += 1;
          if (stepCount === 2) {
            expect(await steerPromise).toHaveLength(1);
            await child.get(IAgentBranchGuardService).revived();
            expect(child.get(IAgentStateService).get(branchSealedKey)).toBe(false);
          }
          await next();
        });

        parent.mockNextResponse({ type: 'text', text: 'Parent noted first checkpoint.' });
        parent.mockNextResponse({ type: 'text', text: 'Parent noted second outcome.' });

        child.mockNextResponse({
          type: 'function',
          id: 'call-merge-1',
          name: 'Merge',
          arguments: JSON.stringify({ summary: 'Initial branch checkpoint.', done: true }),
        });
        child.mockNextResponse({
          type: 'function',
          id: 'call-check-after-merge',
          name: 'TodoList',
          arguments: '{}',
        });
        if (publishSecondMerge) {
          child.mockNextResponse({
            type: 'function',
            id: 'call-merge-2',
            name: 'Merge',
            arguments: JSON.stringify({ summary: 'Amended checkpoint after post-Merge check.', done: true }),
          });
          child.mockNextResponse({ type: 'text', text: 'Second checkpoint published.' });
        } else {
          child.mockNextResponse({ type: 'text', text: 'Amended conclusion without calling Merge again.' });
        }

        const prompt = await child.get(IAgentPromptService).enqueue({
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Investigate and fold back.' }],
            toolCalls: [],
            origin: { kind: 'user' },
          },
        });
        expect((await prompt.completion).state).toBe('completed');
        await child.get(IAgentLoopService).settled();
        await parent.get(IAgentLoopService).settled();
        await vi.waitFor(() => expect(child.get(IAgentStateService).get(autonomousReceiptsKey).pending).toEqual({}));

        const parentTasks = parent.get(IAgentTaskService).list(false);
        if (publishSecondMerge) {
          expect(parentTasks).toHaveLength(0);
          expect(child.get(IAgentStateService).get(branchSealedKey)).toBe(true);
        } else {
          expect(parentTasks).toHaveLength(1);
          expect(await parent.get(IAgentTaskService).readOutput(parentTasks[0]!.taskId)).toContain(
            'Amended conclusion without calling Merge again.',
          );
          expect(child.get(IAgentStateService).get(branchSealedKey)).toBe(false);
        }
      } finally {
        await child.dispose();
        await parent.dispose();
      }
    },
    PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
  );

  it('waits for post-merge branch revival before deciding whether to deliver a revived branch receipt', async () => {
    const { parent, child, metadata, dispose } = await receiptPair();
    try {
      await metadata.updateAgent('agent-child', (meta) => ({
        ...meta,
        labels: { ...meta.labels, branch: 'true', branchInitiator: 'agent', branchSealed: 'true', autonomousReceiptPolicy: 'local' },
      }));
      const guard = child.get(IAgentBranchGuardService);
      expect(guard).toBeInstanceOf(AgentBranchGuardService);
      await child.get(IEventDispatcher).dispatchDurably(new AgentBranchSealed({ sealed: true }));
      const origUpdate = metadata.updateAgent.bind(metadata);
      const releaseRevive = createControlledPromise<void>();
      let reviveStarted = false;
      const updateSpy = vi.spyOn(metadata, 'updateAgent').mockImplementation(async (agentId, updater) => {
        if (agentId === 'agent-child' && !reviveStarted) {
          reviveStarted = true;
          await releaseRevive;
        }
        return origUpdate(agentId, updater);
      });
      child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.revived-branch-failure', () => {
        throw new Error('Revived branch failed immediately');
      });
      parent.mockNextResponse({ type: 'text', text: 'Noted the revived branch failure.' });
      const prompt = await child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Continue branch.' }], toolCalls: [], origin: { kind: 'user' } } });
      expect((await prompt.completion).state).toBe('failed');
      await vi.waitFor(() => expect(reviveStarted).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
      releaseRevive.resolve();
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      expect(parent.get(IAgentTaskService).list(false)).toEqual([expect.objectContaining({ status: 'failed', receiptVerification: 'verified' })]);
      updateSpy.mockRestore();
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('holds a failed branch receipt until its mailbox is quiet', async () => {
    const { parent, child, metadata, setChildMailPending, dispose } = await receiptPair();
    try {
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, labels: { ...meta.labels, branch: 'true', branchInitiator: 'agent', autonomousReceiptPolicy: 'local' } }));
      const readPending = vi.spyOn(child.get(IAgentCollaborationMessageStore), 'listPendingAgents');
      setChildMailPending(true);
      child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.branch-failure', () => {
        throw new Error('Example branch execution failure');
      });
      parent.mockNextResponse({ type: 'text', text: 'Noted the branch failure.' });
      const prompt = await child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Start the branch.' }], toolCalls: [], origin: { kind: 'user' } } });
      expect((await prompt.completion).state).toBe('failed');
      await vi.waitFor(() => expect(readPending).toHaveBeenCalled());
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
      setChildMailPending(false);
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      expect(parent.get(IAgentTaskService).list(false)).toEqual([expect.objectContaining({ status: 'failed', receiptVerification: 'verified' })]);
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('records the last turn outcome for a user-created branch without notifying its parent', async () => {
    const { parent, child, metadata, dispose } = await receiptPair();
    try {
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, labels: { ...meta.labels, branch: 'true', branchInitiator: 'user', autonomousReceiptPolicy: 'local' } }));
      child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.branch-failure', () => {
        throw new Error('Example branch execution failure');
      });
      const prompt = await child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Start the branch.' }], toolCalls: [], origin: { kind: 'user' } } });
      expect((await prompt.completion).state).toBe('failed');
      await vi.waitFor(() => expect(child.get(IAgentStateService).get(autonomousReceiptsKey).pending).toEqual({}));
      expect((await metadata.read()).agents?.['agent-child']?.branchTurn).toMatchObject({ outcome: 'failed', endedAt: expect.any(Number) });
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('returns a failed GUI continuation to the parent as a failed receipt', async () => {
    const { parent, child, metadata, dispose } = await receiptPair();
    try {
      child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.child-failure', () => {
        throw new Error('Example continuation failure');
      });
      parent.mockNextResponse({ type: 'text', text: 'Noted the failed continuation.' });
      const reserved = reservePrompt(child.get(IAgentPromptService), undefined, false, undefined, { parentReceiptManaged: true });
      try {
        const prompt = await reserved.submit({ role: 'user', content: [{ type: 'text', text: 'Continue.' }], toolCalls: [], origin: { kind: 'user' } });
        expect((await prompt.completion).state).toBe('failed');
      } finally {
        await reserved.dispose();
      }
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      const tasks = parent.get(IAgentTaskService);
      const [receipt] = tasks.list(false);
      expect(receipt).toMatchObject({ status: 'failed', agentId: 'agent-child', receiptVerification: 'verified' });
      expect(await tasks.readOutput(receipt!.taskId)).toContain('Example continuation failure');
      expect((await metadata.read()).agents?.['agent-child']).toMatchObject({ status: 'failed', error: expect.stringContaining('Example continuation failure') });
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('recovers an original cold receipt automatically after one discovery EBUSY without a control change', async () => {
    const fx = await receiptPair();
    const service = fx.parent.get(ISessionSubagentService);
    const control = fx.parent.get(ISessionExecutionControl);
    const documents = fx.parent.get(IAtomicDocumentStore);
    const scope = fx.parent.get(ISessionContext).scope('agents/agent-child');
    const state = { pending: { '7': { turnId: 7, startedAt: 10, endedAt: 12, summary: 'original cold child output' } } };
    await documents.set(scope, 'autonomous-receipts-v1', { generation: await fx.parent.get(IAppendLogStore).generation(scope, 'wire.jsonl'), through: 0, state });
    fx.child.get(IAgentStateService).set(autonomousReceiptsKey, state);
    fx.handles.delete('agent-child');
    const get = documents.get.bind(documents);
    let failures = 0;
    const read = vi.spyOn(documents, 'get').mockImplementation(async (scope, key) => {
      if (key === 'autonomous-receipts-v1' && failures++ === 0) throw new StorageError(StorageErrors.codes.STORAGE_IO_FAILED, 'isolated EBUSY');
      return get(scope, key);
    });
    const create = vi.spyOn(fx.parent.get(IAgentLifecycleService), 'create').mockImplementation(async () => {
      fx.handles.set('agent-child', fx.childHandle);
      fx.created.fire(fx.childHandle);
      return fx.childHandle;
    });
    try {
      fx.parent.mockNextResponse({ type: 'text', text: 'Received original cold child output.' });
      service.startReceiptDiscovery(control);
      await vi.waitFor(() => expect(notifiedCount(fx.parent)).toBe(1));
      await fx.parent.get(IAgentLoopService).settled();
      expect(create).toHaveBeenCalledTimes(1);
      const task = fx.parent.get(IAgentTaskService).list(false)[0]!;
      expect(task).toMatchObject({ status: 'completed', receiptVerification: 'verified', agentId: 'agent-child' });
      expect(await fx.parent.get(IAgentTaskService).readOutput(task.taskId)).toBe('original cold child output');
      expect(fx.child.llmCalls).toHaveLength(0);
    } finally {
      await service.stopReceiptDiscovery();
      read.mockRestore();
      create.mockRestore();
      await fx.dispose();
    }
  });

  it('defers cold receipt discovery while held and cancels its scan without inheriting a restore deadline', async () => {
    const fx = await receiptPair();
    const control = fx.parent.get(ISessionExecutionControl);
    const service = fx.parent.get(ISessionSubagentService);
    const logs = fx.parent.get(IAppendLogStore);
    const entered = createControlledPromise<AbortSignal>();
    let scans = 0;
    const originalRead = logs.read.bind(logs);
    const read = vi.spyOn(logs, 'read').mockImplementation((scope, key, options) => {
      if (!scope.endsWith('agents/agent-child') || key !== 'wire.jsonl') return originalRead(scope, key, options);
      return (async function* () {
        if (scans < 0) yield '' as never;
        scans++;
        const signal = options!.signal!;
        entered.resolve(signal);
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      })();
    });
    fx.handles.delete('agent-child');
    try {
      await control.pause({ operationId: 'initial-pause' });
      await vi.waitFor(async () => expect((await control.read()).phase).toBe('paused'));
      service.startReceiptDiscovery(control);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(scans).toBe(0);
      const restore = new AbortController();
      await withRestoreLifetime({ ownerManaged: false, signal: restore.signal }, async () => {
        await control.resume({ operationId: 'release-pause', pauseOperationId: 'initial-pause' });
      });
      const discovery = await entered;
      restore.abort();
      expect(discovery.aborted).toBe(false);
      expect(scans).toBe(1);
      await control.pause({ operationId: 'next-pause' });
      expect(discovery.aborted).toBe(true);
      await service.stopReceiptDiscovery();
      expect(fx.parent.get(ISessionStateService).get(pendingSubagentReceiptsKey)).toBe(0);
      expect(fx.child.llmCalls).toHaveLength(0);
      expect(fx.parent.llmCalls).toHaveLength(0);
    } finally {
      await service.stopReceiptDiscovery();
      read.mockRestore();
      await fx.dispose();
    }
  });
  it.each(['metadata', 'task receipt', 'notification admission'] as const)('N052-F1: retains the original receipt through %s ENOSPC and resumes its one delivery', async (fault) => {
    const { parent, child, metadata, dispose } = await receiptPair();
    let recovered = false;
    let failures = 0;
    const taskIds = new Set<string>();
    const update = metadata.updateAgent.bind(metadata);
    const documents = parent.get(IAtomicDocumentStore);
    const set = documents.set.bind(documents);
    const metadataFault = vi.spyOn(metadata, 'updateAgent').mockImplementation(async (id, change) => {
      const next = change(metadata.snapshot().agents![id]!);
      const taskId = next.labels?.[COLLABORATION_LATEST_TASK_LABEL];
      if (id === 'agent-child' && taskId !== undefined) {
        taskIds.add(taskId);
        if (fault === 'metadata' && !recovered) {
          failures++;
          throw new StorageError(StorageErrors.codes.STORAGE_DISK_FULL, 'isolated ENOSPC');
        }
      }
      return update(id, change);
    });
    const receiptFault = vi.spyOn(documents, 'set').mockImplementation(async (scope, key, value, options) => {
      if (scope.endsWith('agents/main/tasks') && key.startsWith('agent-receipt-')) {
        taskIds.add(key.slice(0, -5));
        if (fault === 'task receipt' && !recovered) {
          failures++;
          throw new StorageError(StorageErrors.codes.STORAGE_DISK_FULL, 'isolated ENOSPC');
        }
      }
      return set(scope, key, value, options);
    });
    const read = metadata.read.bind(metadata);
    const admissionFault = vi.spyOn(metadata, 'read').mockImplementation(async () => {
      if (fault === 'notification admission' && !recovered && parent.get(IAgentTaskService).list(false).some((task) => task.taskId.startsWith('agent-receipt-'))) {
        failures++;
        throw new StorageError(StorageErrors.codes.STORAGE_DISK_FULL, 'isolated ENOSPC');
      }
      return read();
    });
    try {
      parent.mockNextResponse({ type: 'text', text: 'Main turn finished while child work continues.' });
      const first = await parent.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Initial parent turn.' }], toolCalls: [] } });
      await first.completion;
      child.mockNextResponse({ type: 'text', text: 'Final receipt survives the storage failure.' });
      parent.mockNextResponse({ type: 'text', text: 'Automatically handled the recovered receipt.' });
      const prompt = await child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Complete the isolated review.' }], toolCalls: [], origin: { kind: 'system_trigger', name: 'example-wakeup' } } });
      expect((await prompt.completion).state).toBe('completed');
      await vi.waitFor(() => expect(failures).toBeGreaterThanOrEqual(2));
      expect(parent.get(ISessionStateService).get(pendingSubagentReceiptsKey)).toBe(1);
      expect(parent.get(ISessionActivityView).state()).toMatchObject({ busy: true, executing: false, lastTurnReason: 'completed' });
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(fault === 'notification admission' ? 1 : 0);
      expect(notifiedCount(parent)).toBe(0);
      expect(child.llmCalls).toHaveLength(1);
      expect(Object.values(child.get(IAgentStateService).get(autonomousReceiptsKey).pending)).toEqual([expect.objectContaining({ summary: 'Final receipt survives the storage failure.' })]);
      recovered = true;
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();
      await vi.waitFor(() => expect(parent.get(ISessionActivityView).state().busy).toBe(false));
      const tasks = parent.get(IAgentTaskService);
      const [task] = tasks.list(false);
      expect(taskIds.size).toBe(1);
      expect(task).toMatchObject({ taskId: [...taskIds][0], status: 'completed', receiptVerification: 'verified' });
      expect(await tasks.readOutput(task!.taskId)).toBe('Final receipt survives the storage failure.');
      await tasks.recordCompletedTask({ ...task!, status: 'completed' }, 'Final receipt survives the storage failure.');
      await parent.get(IAgentLoopService).settled();
      expect(notifiedCount(parent)).toBe(1);
      expect(parent.context.get().filter((message) => message.origin?.kind === 'task' && message.origin.taskId === task!.taskId)).toHaveLength(1);
      expect((await parent.persistedWireRecords()).filter((event) => event.type === 'task.terminated' && (event['info'] as { taskId?: string } | undefined)?.taskId === task!.taskId)).toHaveLength(1);
      expect(child.get(IAgentStateService).get(autonomousReceiptsKey).pending).toEqual({});
      expect(child.llmCalls).toHaveLength(1);
      expect(parent.llmCalls).toHaveLength(2);
    } finally {
      recovered = true;
      metadataFault.mockRestore(); receiptFault.mockRestore(); admissionFault.mockRestore();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('N052-F1: restores a pending autonomous receipt from the original child wire without running the child', async () => {
    const original = await receiptPair();
    const failed = createControlledPromise<void>();
    const recovered = createControlledPromise<void>();
    let attempts = 0;
    const update = original.metadata.updateAgent.bind(original.metadata);
    const blocked = vi.spyOn(original.metadata, 'updateAgent').mockImplementation(async (id, change) => {
      if (id === 'agent-child' && change(original.metadata.snapshot().agents![id]!).labels?.[COLLABORATION_LATEST_TASK_LABEL] !== undefined) {
        if (attempts++ === 0) {
          failed.resolve();
          throw new StorageError(StorageErrors.codes.STORAGE_DISK_FULL, 'isolated ENOSPC');
        }
        await recovered;
      }
      return update(id, change);
    });
    try {
      original.child.mockNextResponse({ type: 'text', text: 'Restored original child receipt.' });
      original.parent.mockNextResponse({ type: 'text', text: 'Handled original fixture cleanup.' });
      const originalTurn = original.parent.untilTurnEnd();
      const prompt = await original.child.get(IAgentPromptService).enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Produce a durable result.' }], toolCalls: [] } });
      await prompt.completion;
      await failed;
      expect(original.parent.get(ISessionStateService).get(pendingSubagentReceiptsKey)).toBe(1);
      const wire = await original.child.persistedWireRecords();
      for (const parentReceiptManaged of [undefined, true]) {
        const excluded = await receiptPair();
        try {
          await excluded.child.restore(wire.map((record) => record.type === 'turn.prompt' ? { ...record, parentReceiptManaged } : record));
          expect(excluded.child.get(IAgentStateService).get(autonomousReceiptsKey).pending).toEqual({});
        } finally { await excluded.dispose(); }
      }
      const restored = await receiptPair();
      try {
        await restored.child.restore(wire);
        expect(Object.values(restored.child.get(IAgentStateService).get(autonomousReceiptsKey).pending)).toEqual([expect.objectContaining({ summary: 'Restored original child receipt.' })]);
        restored.parent.mockNextResponse({ type: 'text', text: 'Handled restored original receipt.' });
        const restoredTurn = restored.parent.untilTurnEnd();
        restored.created.fire(restored.childHandle);
        await restoredTurn;
        await restored.parent.get(IAgentLoopService).settled();
        expect(notifiedCount(restored.parent)).toBe(1);
        expect(restored.child.llmCalls).toHaveLength(0);
        expect(restored.parent.get(IAgentTaskService).list(false)).toHaveLength(1);
        expect(restored.child.get(IAgentStateService).get(autonomousReceiptsKey).pending).toEqual({});
        expect(notifiedCount(original.parent)).toBe(0);
        recovered.resolve();
        await originalTurn;
        await original.parent.get(IAgentLoopService).settled();
        expect(notifiedCount(original.parent)).toBe(1);
        expect(notifiedCount(restored.parent)).toBe(1);
        expect(original.child.llmCalls).toHaveLength(1);
        expect(original.parent.get(IAgentTaskService).list(false)).toHaveLength(1);
        expect(restored.parent.get(IAgentTaskService).list(false)[0]?.taskId).toBe(original.parent.get(IAgentTaskService).list(false)[0]?.taskId);
      } finally { await restored.dispose(); }
    } finally { recovered.resolve(); blocked.mockRestore(); await original.dispose(); }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['main', 'agent-child'])('joins accepted receipt delivery before sealing %s', async (closingAgent) => {
    const { parent, child, metadata, handles, sealing, dispose } = await receiptPair();
    const entered = createControlledPromise<void>();
    const release = createControlledPromise<void>();
    const update = metadata.updateAgent.bind(metadata);
    const blocked = vi.spyOn(metadata, 'updateAgent').mockImplementation(async (agentId, change) => {
      if (agentId === 'agent-child' && change(metadata.snapshot().agents![agentId]!).labels?.[COLLABORATION_LATEST_TASK_LABEL] !== undefined) {
        entered.resolve();
        await release;
      }
      return update(agentId, change);
    });
    const drains: Promise<unknown>[] = [];
    try {
      child.mockNextResponse({ type: 'text', text: 'Accepted final receipt.' });
      parent.mockNextResponse({ type: 'text', text: 'Received before shutdown.' });
      const prompt = await child.get(IAgentPromptService).enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Finish the review.' }], toolCalls: [],
        origin: { kind: 'system_trigger', name: 'example-wakeup' },
      } });
      expect((await prompt.completion).state).toBe('completed');
      await entered;
      await child.get(IAgentLoopService).settled();
      expect(parent.get(ISessionActivityView).state()).toMatchObject({ busy: true, executing: false });
      const handle = handles.get(closingAgent)!;
      handles.delete(closingAgent);
      sealing.fire({ handle, signal: new AbortController().signal, waitUntil: (promise) => { drains.push(promise); }, fail: (error) => { throw error; } });
      expect(drains).toHaveLength(1);
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
      release.resolve();
      await Promise.all(drains);
      expect(parent.get(IAgentTaskService).list(false)).toEqual([expect.objectContaining({ status: 'completed', agentId: 'agent-child' })]);
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();
    } finally {
      release.resolve();
      await Promise.all(drains);
      blocked.mockRestore();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('returns a final receipt after a failed parent task and a child-owned bash wakeup', async () => {
    const { parent, child, metadata, dispose } = await receiptPair();
    const processExit = createControlledPromise<number>();
    const output = new Readable({ read() {} });
    const proc = {
      _serviceBrand: undefined, pid: 61001, exitCode: null,
      stdout: output, stderr: Readable.from([]), stdin: { write: vi.fn(), end: vi.fn() },
      wait: () => processExit, kill: async () => {}, dispose: async () => {},
    } as unknown as IHostProcess;
    try {
      parent.mockNextResponse({ type: 'text', text: 'Waiting for the preserved child.' });
      const failed = createControlledPromise<{ result: string }>();
      const tasks = parent.get(IAgentTaskService) as TaskServiceTestManager;
      const failedId = tasks.registerTask(agentTask(failed, 'Original review'));
      failed.reject(new Error('example provider connection failed'));
      await tasks.wait(failedId);
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();
      await metadata.updateAgent('agent-child', (meta) => ({ ...meta, taskId: failedId, status: 'failed', error: 'example provider connection failed' }));
      const bashId = child.get(IAgentTaskService).registerTask(new ProcessTask(proc, 'example-command', 'background review check'), { detached: true });
      child.mockNextResponse({ type: 'text', text: 'Reject: preserved report contains a P1 finding.' });
      parent.mockNextResponse({ type: 'text', text: 'Received the continued review.' });
      const ended = child.untilTurnEnd();
      output.push('check finished');
      output.push(null);
      processExit.resolve(0);
      await ended;
      await child.get(IAgentLoopService).settled();
      expect(child.context.get().some((message) => message.role === 'assistant' && JSON.stringify(message.content).includes('P1 finding'))).toBe(true);
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(2));
      await parent.get(IAgentLoopService).settled();
      const continued = tasks.list(false).find((info) => info.kind === 'agent' && info.taskId !== failedId);
      expect(continued).toMatchObject({ kind: 'agent', agentId: 'agent-child', status: 'completed' });
      expect(tasks.getTask(failedId)?.status).toBe('failed');
      const notification = parent.context.get().find((message) => message.origin?.kind === 'task' && message.origin.taskId === continued!.taskId);
      expect(JSON.stringify(notification)).toContain('Reject: preserved report contains a P1 finding.');
      expect(JSON.stringify(notification)).toContain('output.log');
      expect(JSON.stringify(notification)).toContain(failedId);
      expect(JSON.stringify(child.contextData())).toContain(bashId);
      expect((await metadata.read()).agents?.['agent-child']).toMatchObject({ status: 'completed', taskId: continued!.taskId });
      await vi.waitFor(() => expect(parent.get(ISessionActivityView).state()).toMatchObject({ busy: false, mainTurnActive: false, lastTurnReason: 'completed' }));
    } finally {
      output.push(null);
      processExit.resolve(0);
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('returns cron receipts without a prior task and keeps separate turns separate', async () => {
    const { parent, child, dispose } = await receiptPair();
    try {
      const tasks = parent.get(IAgentTaskService);
      for (const text of ['first scheduled result', 'second scheduled result']) {
        child.mockNextResponse({ type: 'text', text });
        parent.mockNextResponse({ type: 'text', text: 'Received scheduled result.' });
        const handle = await child.get(IAgentPromptService).enqueueCron({
          origin: { kind: 'cron_job', jobId: 'example-job', cron: '* * * * *', recurring: true, coalescedCount: 1, stale: false },
          prompt: 'Run the scheduled review.',
        });
        expect((await handle.completion).state).toBe('completed');
        await vi.waitFor(() => expect(tasks.list(false).filter((task) => task.status === 'completed')).toHaveLength(text.startsWith('first') ? 1 : 2));
        await parent.get(IAgentLoopService).settled();
      }
      const results = tasks.list(false);
      expect(new Set(results.map((task) => task.taskId)).size).toBe(2);
      expect(notifiedCount(parent)).toBe(2);
      for (const task of results) {
        const output = await tasks.getOutputSnapshot(task.taskId, 4096);
        expect(output.preview).toMatch(/^(first|second) scheduled result$/);
        expect(output.outputPath).toContain('output.log');
      }
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('delivers a completed receipt even when the parent has no free background-task slots', async () => {
    const { parent, child, dispose } = await receiptPair(1);
    const pending = createControlledPromise<{ result: string }>();
    try {
      const tasks = parent.get(IAgentTaskService);
      const runningId = tasks.registerTask(agentTask(pending, 'Unrelated running task'));
      expect(() => tasks.registerTask(agentTask(pending, 'Rejected extra work'))).toThrow('Too many background tasks');
      child.mockNextResponse({ type: 'text', text: 'Completed result uses no execution slot.' });
      parent.mockNextResponse({ type: 'text', text: 'Received completed result.' });
      const handle = await child.get(IAgentPromptService).enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Finish the result.' }], toolCalls: [],
        origin: { kind: 'system_trigger', name: 'example-wakeup' },
      } });
      expect((await handle.completion).state).toBe('completed');
      await vi.waitFor(() => { expect(notifiedCount(parent)).toBe(1); });
      await parent.get(IAgentLoopService).settled();
      const completed = tasks.list(false).find((task) => task.taskId !== runningId)!;
      expect(completed.status).toBe('completed');
      expect(await tasks.readOutput(completed.taskId)).toBe('Completed result uses no execution slot.');
      expect(tasks.getTask(runningId)?.status).toBe('running');
    } finally {
      await parent.get(IAgentTaskService).suppressAllTerminalNotifications();
      pending.resolve({ result: 'cleanup' });
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['missing parent', 'archived session'] as const)('preserves an orphan receipt for a %s', async (orphan) => {
    const { parent, child, metadata, handles, dispose } = await receiptPair();
    try {
      if (orphan === 'missing parent') handles.delete('main');
      else await metadata.setArchived(true);
      child.mockNextResponse({ type: 'text', text: 'Preserved orphan review result.' });
      const handle = await child.get(IAgentPromptService).enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Finish the review.' }], toolCalls: [],
        origin: { kind: 'system_trigger', name: 'example-wakeup' },
      } });
      expect((await handle.completion).state).toBe('completed');
      await vi.waitFor(async () => expect((await metadata.read()).agents?.['agent-child']?.taskId).toBeDefined());
      const taskId = (await metadata.read()).agents!['agent-child']!.taskId!;
      const session = child.get(ISessionContext);
      const persistence = new AgentTaskPersistence(
        join(session.sessionDir, 'agents/main'), session.scope('agents/main'),
        child.get(IAtomicDocumentStore), child.get(IFileSystemStorageService),
      );
      await vi.waitFor(async () => expect(await persistence.readTask(taskId)).toMatchObject({
        taskId, ownerAgentId: 'main', agentId: 'agent-child', status: 'completed',
        receipt: { contentState: 'final', path: `tasks/${taskId}/output.log` },
      }));
      expect((await persistence.readTaskOutputSnapshot(taskId, 4096))?.preview).toBe('Preserved orphan review result.');
      expect(notifiedCount(parent)).toBe(0);
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each(['prompt', 'reserved prompt', 'mailbox', 'retry', 'summary continuation'] as const)('does not duplicate a managed %s receipt', async (kind) => {
    const { parent, child, parentHandle, childHandle, dispose } = await receiptPair();
    try {
      const tasks = parent.get(IAgentTaskService);
      child.mockNextResponse({ type: 'text', text: kind === 'summary continuation' ? 'Short.' : 'Managed final receipt.' });
      if (kind === 'summary continuation') child.mockNextResponse({ type: 'text', text: 'Adequate continued final receipt.' });
      if (kind === 'retry') child.context.append({ role: 'user', content: [{ type: 'text', text: 'Retry the review.' }], toolCalls: [] });
      const message = { role: 'user' as const, content: [{ type: 'text' as const, text: 'Saved follow-up message.' }], toolCalls: [],
        origin: { kind: 'system_trigger' as const, name: 'agent-message' } };
      const request: AgentRunRequest = kind === 'mailbox' ? { kind: 'mailbox', prompt: 'Saved follow-up message.', message }
        : kind === 'retry' ? { kind: 'retry' } : { kind: 'prompt', prompt: 'Finish the review.' };
      const run = kind === 'reserved prompt' ? await (async () => {
        const reservation = reservePrompt(child.get(IAgentPromptService), undefined, false, undefined, { parentReceiptManaged: true });
        const prompt = await reservation.submit(message);
        const turn = await prompt.launched;
        if (turn === undefined) throw new Error('Managed reserved prompt did not launch');
        return { agentId: childHandle.id, turn, completion: prompt.completion.then(() => ({ summary: 'Managed final receipt.' })) };
      })() : await runAgentTurn(childHandle, request, {
        signal: new AbortController().signal,
        summaryPolicy: kind === 'summary continuation' ? { minChars: 20, retries: 1, continuationPrompt: 'Finish the summary.' } : undefined,
      });
      const taskId = tasks.registerTask(new SubagentTask({ agentId: childHandle.id, profileName: 'example-worker',
        completion: mirrorAgentRun(parentHandle, run, { profileName: 'example-worker', signal: new AbortController().signal })
          .then((result) => ({ result: result.summary })),
      }, 'Managed review', new AbortController()));
      parent.mockNextResponse({ type: 'text', text: 'Received managed result.' });
      await tasks.wait(taskId);
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();
      expect(tasks.list(false)).toHaveLength(1);
      expect(await tasks.readOutput(taskId)).toContain(kind === 'summary continuation' ? 'Adequate continued final receipt.' : 'Managed final receipt.');
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([[false, false], [true, false], [true, true]])('keeps the final managed receipt after in-flight steering (parent AgentSend=%s, queued resume=%s)', async (parentSend, queuedResume) => {
    const { parent, child, parentHandle, dispose } = await receiptPair();
    const phaseObservations: string[] = [];
    child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.record-phase', async (step, next) => {
      if (step.continuedParentPhase !== undefined) phaseObservations.push(step.continuedParentPhase.summary);
      await next();
    });
    const entered = createControlledPromise<void>();
    const release = createControlledPromise<void>();
    const hook = child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.receipt-steer', async (_step, next) => {
      await hook.dispose();
      entered.resolve();
      await release;
      await next();
    });
    try {
      child.mockNextResponse({ type: 'text', text: 'Review in progress.' });
      child.mockNextResponse({ type: 'text', text: 'Final receipt incorporates the in-flight message.' });
      const running = parent.get(ISessionSubagentService).run('agent-child', { kind: 'prompt', prompt: 'Review the change.' }, { signal: new AbortController().signal });
      await entered;
      const run = await running;
      const tasks = parent.get(IAgentTaskService);
      const taskId = tasks.registerTask(new SubagentTask({ agentId: 'agent-child', profileName: 'example-worker',
        completion: mirrorAgentRun(parentHandle, queuedResume ? { agentId: run.agentId, turn: Promise.resolve(run.turn), completion: run.completion } : run, { profileName: 'example-worker', signal: new AbortController().signal, deferStarted: true, resolveTaskId: () => taskId })
          .then((result) => ({ result: result.summary })),
      }, 'Steered review', new AbortController()));
      const delivered = child.get(IAgentExecutionService).steer!({ role: 'user', content: [{ type: 'text', text: 'In-flight message.' }], toolCalls: [],
        origin: parentSend ? { kind: 'agent_message', messageId: 'mailbox-followup', senderAgentId: 'main', senderTaskName: 'main' }
          : { kind: 'system_trigger', name: 'agent-message' } });
      if (parentSend) parent.mockNextResponse({ type: 'text', text: 'Received the first phase.' });
      parent.mockNextResponse({ type: 'text', text: 'Received steered result.' });
      release.resolve();
      expect(await delivered).toBe(true);
      const done = await tasks.wait(taskId);
      expect(done?.status, done?.stopReason).toBe('completed');
      expect(phaseObservations).toEqual(parentSend ? ['Review in progress.'] : []);
      expect(tasks.list(false).map(task => ({ taskId: task.taskId, status: task.status, continued: task.kind === 'agent' && task.continued }))).toHaveLength(parentSend ? 2 : 1);
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(parentSend ? 2 : 1));
      await parent.get(IAgentLoopService).settled();
      if (parentSend) {
        const phase = tasks.list(false).find(info => info.taskId !== taskId)!;
        expect(phase.description).toContain('already continued after AgentSend');
        expect(await tasks.readOutput(phase.taskId)).toContain('Review in progress.');
        expect(await tasks.readOutput(phase.taskId)).toContain('continuing automatically');
      }
      expect(await tasks.readOutput(taskId)).toBe('Final receipt incorporates the in-flight message.');
      expect(JSON.stringify(child.contextData())).toContain('In-flight message.');
    } finally {
      release.resolve();
      await hook.dispose();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not reuse an older receipt when this turn ends without text', async () => {
    const { parent, child, dispose } = await receiptPair();
    try {
      child.appendAssistantTurn(0, 'Previous receipt must not be redelivered.');
      child.mockNextResponse({ type: 'text', text: '' });
      const handle = await child.get(IAgentPromptService).enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Inspect without a reply.' }], toolCalls: [],
        origin: { kind: 'system_trigger', name: 'example-wakeup' },
      } });
      expect((await handle.completion).state).toBe('completed');
      await child.get(IAgentLoopService).settled();
      expect(parent.get(IAgentTaskService).list(false)).toHaveLength(0);
      expect(notifiedCount(parent)).toBe(0);
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('appends subagent parent_steering to the parent model context on autonomous receipt return while keeping notification XML clean', async () => {
    const { parent, child, dispose } = await receiptPair();
    vi.spyOn(child.get(IAgentProfileService), 'getParentSteering').mockReturnValue('Calibrate autonomous review findings.');
    try {
      child.mockNextResponse({ type: 'text', text: 'Autonomous review finished.' });
      parent.mockNextResponse({ type: 'text', text: 'Evaluated autonomous review.' });
      const parentTurn = parent.untilTurnEnd();
      const handle = await child.get(IAgentPromptService).enqueue({
        message: { role: 'user', content: [{ type: 'text', text: 'Run autonomous review.' }], toolCalls: [] },
      });
      await handle.completion;
      await parentTurn;
      await parent.get(IAgentLoopService).settled();
      const taskNotification = parent.context.get().find((m) => m.origin?.kind === 'task');
      expect(JSON.stringify(taskNotification)).toContain('Autonomous review finished.');
      expect(JSON.stringify(taskNotification)).not.toContain('Calibrate autonomous review findings.');
      const steerReminder = parent.context.get().find(
        (m) => m.origin?.kind === 'injection' && m.origin.variant === 'subagent_parent_steering',
      );
      expect(JSON.stringify(steerReminder)).toContain('Calibrate autonomous review findings.');
      expect(JSON.stringify(parent.llmCalls[0]!.history)).toContain('Calibrate autonomous review findings.');
    } finally {
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('suppresses misleading AgentRun resume guidance when a real grandchild completion wakes a failed child into autonomous Turn 1, then delivers the autonomous completion receipt once', async () => {
    const fx = await receiptPair();
    const { parent, child, parentHandle, childHandle, metadata, handles, creating, created, dispose } = fx;
    const grandchild = createTestAgent(
      sessionService(IAgentCollaborationMessageStore, parent.get(IAgentCollaborationMessageStore)),
      sessionService(ISessionMetadata, metadata),
      sessionService(ISessionSubagentService, parent.get(ISessionSubagentService)),
      sessionService(IAgentLifecycleService, parent.get(IAgentLifecycleService)),
      agentService(IAgentScopeContext, makeAgentScopeContext({
        agentId: 'agent-grandchild',
        parentAgentId: 'agent-child',
        agentScope: 'agents/agent-grandchild',
      })),
    );
    const grandchildHandle: IAgentScopeHandle = {
      kind: 'agent',
      id: 'agent-grandchild',
      accessor: { get: (id) => grandchild.get(id) },
      dispose: () => {},
    };
    handles.set('agent-grandchild', grandchildHandle);
    await metadata.registerAgent('agent-grandchild', {
      type: 'sub',
      parentAgentId: 'agent-child',
      labels: { profileName: 'example-worker' },
    });
    creating.fire(grandchildHandle);
    created.fire(grandchildHandle);

    const grandchildRelease = createControlledPromise<void>();
    const grandchildEntered = createControlledPromise<void>();
    const taskRegistered = createControlledPromise<void>();
    const turn1Entered = createControlledPromise<void>();
    const releaseTurn1 = createControlledPromise<void>();
    let turn0Id: number | undefined;
    let grandchildTaskId: string | undefined;
    const grandchildStepHook = grandchild.get(IAgentLoopService).hooks.onWillBeginStep.register('test.hold-grandchild', async (_step, next) => {
      grandchildEntered.resolve();
      await grandchildRelease;
      await next();
    });
    const stepHook = child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.autonomous-wake-after-fail', async (step, next) => {
      if (turn0Id === undefined) {
        turn0Id = step.turnId;
      } else if (step.turnId !== turn0Id) {
        turn1Entered.resolve();
        await releaseTurn1;
      }
      await next();
    });
    const requester = child.get(IAgentLLMRequesterService);
    const originalStart = requester.start.bind(requester);
    let llmCallIndex = 0;
    const requesterSpy = vi.spyOn(requester, 'start').mockImplementation((overrides, onPart, signal) => {
      llmCallIndex += 1;
      if (llmCallIndex === 2 && grandchildTaskId !== undefined) {
        const result = (async (): Promise<AgentLLMRequestFinish> => {
          await taskRegistered;
          const enqueue = child.get(IAgentLoopService).enqueue.bind(child.get(IAgentLoopService));
          const queued = createControlledPromise<void>();
          const enqueueSpy = vi.spyOn(child.get(IAgentLoopService), 'enqueue').mockImplementation((request, options) => {
            if (request.kind === 'task_notification') queued.resolve();
            return enqueue(request, options);
          });
          try {
            grandchildRelease.resolve();
            await child.get(IAgentTaskService).wait(grandchildTaskId!);
            await queued;
          } finally {
            enqueueSpy.mockRestore();
          }
          throw new ChatProviderError('upstream unavailable', 'provider.api_error');
        })();
        return { trace: { traceId: undefined }, result };
      }
      return originalStart(overrides, onPart, signal);
    });
    try {
      await child.get(IConfigService).set(LOOP_CONTROL_SECTION, { maxAttemptsPerStep: 1 });
      await metadata.updateAgent('agent-child', (meta) => ({
        ...meta,
        labels: { ...meta.labels, taskName: 'child_worker' },
      }));
      grandchild.mockNextResponse({ type: 'text', text: 'Grandchild verified all artifacts.' });
      child.mockNextResponse({
        type: 'function',
        id: 'call-child-step1',
        name: 'TodoList',
        arguments: '{}',
      });
      child.mockNextResponse({
        type: 'text',
        text: 'Autonomous Turn 1 finished with grandchild findings.',
      });
      parent.mockNextResponse({ type: 'text', text: 'Waiting for child autonomous continuation.' });
      parent.mockNextResponse({ type: 'text', text: 'Received final autonomous receipt.' });

      const grandchildRun = await child.get(ISessionSubagentService).run(
        'agent-grandchild',
        { kind: 'prompt', prompt: 'Verify artifacts.' },
        { signal: new AbortController().signal },
      );
      await grandchildEntered;
      let gcTaskId = '';
      gcTaskId = child.get(IAgentTaskService).registerTask(
        new SubagentTask(
          {
            agentId: 'agent-grandchild',
            profileName: 'example-worker',
            completion: mirrorAgentRun(childHandle, grandchildRun, {
              profileName: 'example-worker',
              signal: new AbortController().signal,
              deferStarted: true,
              resolveTaskId: () => gcTaskId,
            }).then((result) => ({ result: result.summary, usage: result.usage, continued: result.continued })),
          },
          'grandchild verification',
          new AbortController(),
        ),
        { detached: true },
      );
      grandchildTaskId = gcTaskId;

      const running = await parent.get(ISessionSubagentService).run(
        'agent-child',
        { kind: 'prompt', prompt: 'Inspect repo and synthesize grandchild result.' },
        { signal: new AbortController().signal },
      );

      const parentTasks = parent.get(IAgentTaskService);
      let failedTaskId = '';
      failedTaskId = parentTasks.registerTask(
        new SubagentTask(
          {
            agentId: 'agent-child',
            profileName: 'example-worker',
            completion: mirrorAgentRun(parentHandle, running, {
              profileName: 'example-worker',
              signal: new AbortController().signal,
              deferStarted: true,
              resolveTaskId: () => failedTaskId,
            }).then((result) => ({ result: result.summary, usage: result.usage, continued: result.continued })),
          },
          'Child review',
          new AbortController(),
          { taskName: 'child_worker', agentType: 'example-worker' },
        ),
      );
      taskRegistered.resolve();

      await turn1Entered;
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();

      const failedNotification = parent.context.get().find(
        (message) => message.origin?.kind === 'task' && message.origin.taskId === failedTaskId,
      );
      const failedText = failedNotification?.content
        .filter((part): part is Extract<(typeof part), { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('') ?? '';
      expect(failedText).toContain('type="task.failed"');
      expect(failedText).not.toContain('AgentRun({ resume:');
      expect(failedText).not.toContain('AgentRun(');
      expect(failedText).toContain('continuing autonomously');
      expect(failedText).toContain('AgentSend');
      expect(failedText).toContain('AgentList');
      expect(failedText).toContain('autonomous completion receipt');
      expect(failedText).toMatch(/(?:1 subagent still running: child_worker|还有 1 个 subagent 正在运行：child_worker)/);
      expect(parentTasks.list(true)).toEqual([]);
      expect(child.get(IAgentExecutionService).status().state).toBe('running');
      const listExec = await parent.get(IAgentListTool).resolveExecution({ include_finished: false });
      expect('execute' in listExec).toBe(true);
      const listed = 'execute' in listExec
        ? await listExec.execute({
            turnId: 0,
            toolCallId: 'call-agent-list',
            signal: new AbortController().signal,
          })
        : listExec;
      expect(listed.isError).not.toBe(true);
      expect(typeof listed.output).toBe('string');
      expect(JSON.parse(typeof listed.output === 'string' ? listed.output : '')).toMatchObject({
        agents: [expect.objectContaining({ agent_id: 'agent-child', status: 'running' })],
      });

      releaseTurn1.resolve();
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(2));
      await grandchild.get(IAgentLoopService).settled();
      await child.get(IAgentLoopService).settled();
      await parent.get(IAgentLoopService).settled();

      const allTasks = parentTasks.list(false);
      expect(allTasks.filter((task) => task.kind === 'agent')).toHaveLength(2);
      const autonomousTask = allTasks.find((task) => task.taskId !== failedTaskId);
      expect(autonomousTask).toMatchObject({
        kind: 'agent',
        agentId: 'agent-child',
        status: 'completed',
        receiptVerification: 'verified',
      });
      expect(parentTasks.getTask(failedTaskId)?.status).toBe('failed');
      expect(await parentTasks.readOutput(autonomousTask!.taskId)).toBe(
        'Autonomous Turn 1 finished with grandchild findings.',
      );
      expect(
        parent.context.get().filter((message) => message.origin?.kind === 'task' && message.origin.taskId === autonomousTask!.taskId),
      ).toHaveLength(1);
      expect((await metadata.read()).agents?.['agent-child']).toMatchObject({
        status: 'completed',
        taskId: autonomousTask!.taskId,
      });
    } finally {
      requesterSpy.mockRestore();
      taskRegistered.resolve();
      grandchildRelease.resolve();
      await parent.get(IAgentTaskService).suppressAllTerminalNotifications();
      releaseTurn1.resolve();
      await grandchildStepHook.dispose();
      await stepHook.dispose();
      handles.delete('agent-grandchild');
      await grandchild.dispose();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps AgentList and task.failed synchronized during the pre-wake window before autonomous Turn 1 enters running', async () => {
    const { parent, child, parentHandle, metadata, dispose } = await receiptPair();
    const grandchild = createControlledPromise<{ result: string }>();
    const taskRegistered = createControlledPromise<void>();
    const preWakeEntered = createControlledPromise<void>();
    const releasePreWake = createControlledPromise<void>();
    let grandchildTaskId: string | undefined;
    let firstQueueDone = false;

    const childTasks = child.get(IAgentTaskService);
    const originalSnapshot = childTasks.getTaskSnapshot.bind(childTasks);
    const snapshotSpy = vi.spyOn(childTasks, 'getTaskSnapshot').mockImplementation(async (taskId) => {
      if (firstQueueDone && taskId === grandchildTaskId) {
        preWakeEntered.resolve();
        await releasePreWake;
      }
      return originalSnapshot(taskId);
    });

    const requester = child.get(IAgentLLMRequesterService);
    const originalStart = requester.start.bind(requester);
    let llmCallIndex = 0;
    const requesterSpy = vi.spyOn(requester, 'start').mockImplementation((overrides, onPart, signal) => {
      llmCallIndex += 1;
      if (llmCallIndex === 2 && grandchildTaskId !== undefined) {
        const result = (async (): Promise<AgentLLMRequestFinish> => {
          await taskRegistered;
          const enqueue = child.get(IAgentLoopService).enqueue.bind(child.get(IAgentLoopService));
          const queued = createControlledPromise<void>();
          const enqueueSpy = vi.spyOn(child.get(IAgentLoopService), 'enqueue').mockImplementation((request, options) => {
            if (request.kind === 'task_notification') queued.resolve();
            return enqueue(request, options);
          });
          try {
            grandchild.resolve({ result: 'Grandchild finished before Turn 0 failed.' });
            await childTasks.wait(grandchildTaskId!);
            await queued;
            firstQueueDone = true;
          } finally {
            enqueueSpy.mockRestore();
          }
          throw new ChatProviderError('upstream unavailable', 'provider.api_error');
        })();
        return { trace: { traceId: undefined }, result };
      }
      return originalStart(overrides, onPart, signal);
    });
    try {
      await child.get(IConfigService).set(LOOP_CONTROL_SECTION, { maxAttemptsPerStep: 1 });
      await metadata.updateAgent('agent-child', (meta) => ({
        ...meta,
        labels: { ...meta.labels, taskName: 'prewake_worker' },
      }));
      child.mockNextResponse({
        type: 'function',
        id: 'call-child-step1',
        name: 'TodoList',
        arguments: '{}',
      });
      child.mockNextResponse({
        type: 'text',
        text: 'Autonomous Turn 1 completed after pre-wake.',
      });
      parent.mockNextResponse({ type: 'text', text: 'Acknowledged pre-wake failure.' });
      parent.mockNextResponse({ type: 'text', text: 'Acknowledged autonomous completion.' });

      grandchildTaskId = childTasks.registerTask(
        new SubagentTask(
          { agentId: 'agent-grandchild', profileName: 'example-worker', completion: grandchild },
          'grandchild work',
          new AbortController(),
        ),
        { detached: true },
      );

      const running = await parent.get(ISessionSubagentService).run(
        'agent-child',
        { kind: 'prompt', prompt: 'Start work.' },
        { signal: new AbortController().signal },
      );
      const parentTasks = parent.get(IAgentTaskService);
      let failedTaskId = '';
      failedTaskId = parentTasks.registerTask(
        new SubagentTask(
          {
            agentId: 'agent-child',
            profileName: 'example-worker',
            completion: mirrorAgentRun(parentHandle, running, {
              profileName: 'example-worker',
              signal: new AbortController().signal,
              deferStarted: true,
              resolveTaskId: () => failedTaskId,
            }).then((result) => ({ result: result.summary, usage: result.usage, continued: result.continued })),
          },
          'Pre-wake review',
          new AbortController(),
          { taskName: 'prewake_worker', agentType: 'example-worker' },
        ),
      );
      taskRegistered.resolve();

      await preWakeEntered;
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();

      expect(child.get(IAgentExecutionService).status().state).toBe('idle');
      expect(child.get(IAgentLoopService).status().state).toBe('idle');
      const failedNotification = parent.context.get().find(
        (message) => message.origin?.kind === 'task' && message.origin.taskId === failedTaskId,
      );
      const failedText = failedNotification?.content
        .filter((part): part is Extract<(typeof part), { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('') ?? '';
      expect(failedText).toContain('continuing autonomously');
      expect(failedText).not.toContain('AgentRun(');

      const listExec = await parent.get(IAgentListTool).resolveExecution({ include_finished: false });
      expect('execute' in listExec).toBe(true);
      const listed = 'execute' in listExec
        ? await listExec.execute({
            turnId: 0,
            toolCallId: 'call-agent-list-prewake',
            signal: new AbortController().signal,
          })
        : listExec;
      expect(listed.isError).not.toBe(true);
      expect(JSON.parse(typeof listed.output === 'string' ? listed.output : '')).toMatchObject({
        agents: [expect.objectContaining({ agent_id: 'agent-child', status: 'running' })],
      });

      releasePreWake.resolve();
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(2));
      await child.get(IAgentLoopService).settled();
      await parent.get(IAgentLoopService).settled();
      const autonomousTask = parentTasks.list(false).find((task) => task.taskId !== failedTaskId);
      expect(autonomousTask).toMatchObject({ status: 'completed', agentId: 'agent-child' });
      expect(await parentTasks.readOutput(autonomousTask!.taskId)).toBe(
        'Autonomous Turn 1 completed after pre-wake.',
      );
    } finally {
      snapshotSpy.mockRestore();
      requesterSpy.mockRestore();
      taskRegistered.resolve();
      grandchild.resolve({ result: 'cleanup' });
      releasePreWake.resolve();
      await child.get(IAgentTaskService).suppressAllTerminalNotifications();
      await parent.get(IAgentTaskService).suppressAllTerminalNotifications();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not misclassify a failed autonomous receipt as continuing autonomously when AutonomousReceiptDelivered is still pending', async () => {
    const { parent, child, dispose } = await receiptPair();
    const holdDelivered = createControlledPromise<void>();
    const deliveredHeld = createControlledPromise<void>();
    const dispatcher = child.get(IEventDispatcher);
    const originalDispatchDurably = dispatcher.dispatchDurably.bind(dispatcher);
    const dispatchSpy = vi.spyOn(dispatcher, 'dispatchDurably').mockImplementation(async (event) => {
      if (event instanceof AutonomousReceiptDelivered) {
        deliveredHeld.resolve();
        await holdDelivered;
      }
      return originalDispatchDurably(event);
    });
    try {
      child.get(IAgentLoopService).hooks.onWillBeginStep.register('test.fail-user-continuation', () => {
        throw new Error('Isolated autonomous turn failure');
      });
      parent.mockNextResponse({ type: 'text', text: 'Noted failed autonomous turn.' });
      const reserved = reservePrompt(child.get(IAgentPromptService), undefined, false, undefined, { parentReceiptManaged: true });
      try {
        const prompt = await reserved.submit({
          role: 'user',
          content: [{ type: 'text', text: 'Continue.' }],
          toolCalls: [],
          origin: { kind: 'user' },
        });
        expect((await prompt.completion).state).toBe('failed');
      } finally {
        await reserved.dispose();
      }
      await deliveredHeld;
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();
      const [receipt] = parent.get(IAgentTaskService).list(false);
      const notification = parent.context.get().find(
        (message) => message.origin?.kind === 'task' && message.origin.taskId === receipt!.taskId,
      );
      const text = notification?.content
        .filter((part): part is Extract<(typeof part), { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('') ?? '';
      expect(text).toContain('type="task.failed"');
      expect(text).not.toContain('continuing autonomously');
      expect(text).toContain('AgentRun({ resume: "agent-child" })');
      holdDelivered.resolve();
      await vi.waitFor(() => expect(child.get(IAgentStateService).get(autonomousReceiptsKey).pending).toEqual({}));
    } finally {
      dispatchSpy.mockRestore();
      holdDelivered.resolve();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps hasPendingWakeNotification true across the aborted-request requeue window when Turn 0 fails with steps > 0', async () => {
    const { parent, child, dispose } = await receiptPair();
    const grandchild = createControlledPromise<{ result: string }>();
    const childTasks = child.get(IAgentTaskService);
    const childLoop = child.get(IAgentLoopService);
    const requester = child.get(IAgentLLMRequesterService);
    const originalStart = requester.start.bind(requester);
    let grandchildTaskId: string | undefined;
    let llmCallIndex = 0;
    let wakeAtTurnResult: boolean | undefined;
    let dippedToFalseDuringRequeue = false;
    let turn0Done = false;
    let turn1Started = false;

    const workSub = childTasks.onDidChangeWork?.(() => {
      if (turn0Done && !turn1Started && childLoop.status().state === 'idle' && !childTasks.hasPendingWakeNotification?.()) {
        dippedToFalseDuringRequeue = true;
      }
    });
    const requesterSpy = vi.spyOn(requester, 'start').mockImplementation((overrides, onPart, signal) => {
      llmCallIndex += 1;
      if (llmCallIndex === 2 && grandchildTaskId !== undefined) {
        const result = (async (): Promise<AgentLLMRequestFinish> => {
          const origEnqueue = childLoop.enqueue.bind(childLoop);
          const queued = createControlledPromise<void>();
          const enqueueSpy = vi.spyOn(childLoop, 'enqueue').mockImplementation((request, options) => {
            if (request.kind === 'task_notification') queued.resolve();
            return origEnqueue(request, options);
          });
          try {
            grandchild.resolve({ result: 'Grandchild finished while Turn 0 was in step 2.' });
            await childTasks.wait(grandchildTaskId!);
            await queued;
          } finally {
            enqueueSpy.mockRestore();
          }
          throw new ChatProviderError('upstream unavailable', 'provider.api_error');
        })();
        return { trace: { traceId: undefined }, result };
      }
      if (llmCallIndex === 3) {
        turn1Started = true;
      }
      return originalStart(overrides, onPart, signal);
    });
    try {
      await child.get(IConfigService).set(LOOP_CONTROL_SECTION, { maxAttemptsPerStep: 1 });
      child.mockNextResponse({
        type: 'function',
        id: 'call-requeue-step1',
        name: 'TodoList',
        arguments: '{}',
      });
      child.mockNextResponse({
        type: 'text',
        text: 'Autonomous Turn 1 finished after requeue.',
      });
      parent.mockNextResponse({ type: 'text', text: 'Noted autonomous completion.' });

      grandchildTaskId = childTasks.registerTask(
        new SubagentTask(
          { agentId: 'agent-grandchild', profileName: 'example-worker', completion: grandchild },
          'grandchild work',
          new AbortController(),
        ),
        { detached: true },
      );

      const promptHandle = await child.get(IAgentPromptService).enqueue({
        message: { role: 'user', content: [{ type: 'text', text: 'Start work.' }], toolCalls: [] },
        parentReceiptManaged: true,
      });
      const turn = await promptHandle.launched;
      expect(turn).toBeDefined();
      const observedAtSettlement = (turn!.durableResult ?? turn!.result).then(() => {
        turn0Done = true;
        wakeAtTurnResult = childTasks.hasPendingWakeNotification?.();
      });

      await observedAtSettlement;
      expect(wakeAtTurnResult).toBe(true);

      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await childLoop.settled();
      await parent.get(IAgentLoopService).settled();
      expect(dippedToFalseDuringRequeue).toBe(false);
    } finally {
      workSub?.dispose();
      requesterSpy.mockRestore();
      grandchild.resolve({ result: 'cleanup' });
      await childTasks.suppressAllTerminalNotifications();
      await parent.get(IAgentTaskService).suppressAllTerminalNotifications();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps AgentList and task.failed synchronized during the fireTerminalEffects flush window before notifyAgentTask starts', async () => {
    const { parent, child, parentHandle, metadata, dispose } = await receiptPair();
    const grandchild = createControlledPromise<{ result: string }>();
    const taskRegistered = createControlledPromise<void>();
    const flushHeld = createControlledPromise<void>();
    const releaseFlush = createControlledPromise<void>();
    let grandchildTaskId: string | undefined;
    let holdNextFlush = false;

    const childTasks = child.get(IAgentTaskService);
    const childDispatcher = child.get(IEventDispatcher);
    const originalFlush = childDispatcher.flush.bind(childDispatcher);
    const flushSpy = vi.spyOn(childDispatcher, 'flush').mockImplementation(async () => {
      if (holdNextFlush) {
        holdNextFlush = false;
        flushHeld.resolve();
        await releaseFlush;
      }
      return originalFlush();
    });

    const requester = child.get(IAgentLLMRequesterService);
    const originalStart = requester.start.bind(requester);
    let llmCallIndex = 0;
    const requesterSpy = vi.spyOn(requester, 'start').mockImplementation((overrides, onPart, signal) => {
      llmCallIndex += 1;
      if (llmCallIndex === 2 && grandchildTaskId !== undefined) {
        const result = (async (): Promise<AgentLLMRequestFinish> => {
          await taskRegistered;
          holdNextFlush = true;
          grandchild.resolve({ result: 'Grandchild settled during Turn 0 failure flush.' });
          await flushHeld;
          throw new ChatProviderError('upstream unavailable', 'provider.api_error');
        })();
        return { trace: { traceId: undefined }, result };
      }
      return originalStart(overrides, onPart, signal);
    });
    try {
      await child.get(IConfigService).set(LOOP_CONTROL_SECTION, { maxAttemptsPerStep: 1 });
      await metadata.updateAgent('agent-child', (meta) => ({
        ...meta,
        labels: { ...meta.labels, taskName: 'flush_prewake_worker' },
      }));
      child.mockNextResponse({
        type: 'function',
        id: 'call-flush-step1',
        name: 'TodoList',
        arguments: '{}',
      });
      child.mockNextResponse({
        type: 'text',
        text: 'Autonomous Turn 1 completed after flush pre-wake.',
      });
      parent.mockNextResponse({ type: 'text', text: 'Acknowledged flush pre-wake failure.' });
      parent.mockNextResponse({ type: 'text', text: 'Acknowledged flush autonomous completion.' });

      grandchildTaskId = childTasks.registerTask(
        new SubagentTask(
          { agentId: 'agent-grandchild', profileName: 'example-worker', completion: grandchild },
          'grandchild flush work',
          new AbortController(),
        ),
        { detached: true },
      );

      const running = await parent.get(ISessionSubagentService).run(
        'agent-child',
        { kind: 'prompt', prompt: 'Start work.' },
        { signal: new AbortController().signal },
      );
      const parentTasks = parent.get(IAgentTaskService);
      let failedTaskId = '';
      failedTaskId = parentTasks.registerTask(
        new SubagentTask(
          {
            agentId: 'agent-child',
            profileName: 'example-worker',
            completion: mirrorAgentRun(parentHandle, running, {
              profileName: 'example-worker',
              signal: new AbortController().signal,
              deferStarted: true,
              resolveTaskId: () => failedTaskId,
            }).then((result) => ({ result: result.summary, usage: result.usage, continued: result.continued })),
          },
          'Flush pre-wake review',
          new AbortController(),
          { taskName: 'flush_prewake_worker', agentType: 'example-worker' },
        ),
      );
      taskRegistered.resolve();

      await flushHeld;
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();

      const failedNotification = parent.context.get().find(
        (message) => message.origin?.kind === 'task' && message.origin.taskId === failedTaskId,
      );
      const failedText = failedNotification?.content
        .filter((part): part is Extract<(typeof part), { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('') ?? '';
      expect(failedText).toContain('continuing autonomously');
      expect(failedText).not.toContain('AgentRun(');

      const listExec = await parent.get(IAgentListTool).resolveExecution({ include_finished: false });
      expect('execute' in listExec).toBe(true);
      const listed = 'execute' in listExec
        ? await listExec.execute({
            turnId: 0,
            toolCallId: 'call-agent-list-flush-prewake',
            signal: new AbortController().signal,
          })
        : listExec;
      expect(listed.isError).not.toBe(true);
      expect(JSON.parse(typeof listed.output === 'string' ? listed.output : '')).toMatchObject({
        agents: [expect.objectContaining({ agent_id: 'agent-child', status: 'running' })],
      });

      releaseFlush.resolve();
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(2));
      await child.get(IAgentLoopService).settled();
      await parent.get(IAgentLoopService).settled();
      const autonomousTask = parentTasks.list(false).find((task) => task.taskId !== failedTaskId);
      expect(autonomousTask).toMatchObject({ status: 'completed', agentId: 'agent-child' });
      expect(await parentTasks.readOutput(autonomousTask!.taskId)).toBe(
        'Autonomous Turn 1 completed after flush pre-wake.',
      );
    } finally {
      flushSpy.mockRestore();
      requesterSpy.mockRestore();
      taskRegistered.resolve();
      grandchild.resolve({ result: 'cleanup' });
      releaseFlush.resolve();
      await childTasks.suppressAllTerminalNotifications();
      await parent.get(IAgentTaskService).suppressAllTerminalNotifications();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('keeps AgentList and task.failed synchronized during commitTerminal output persistence before fireTerminalEffects starts', async () => {
    const { parent, child, parentHandle, metadata, dispose } = await receiptPair();
    const grandchild = createControlledPromise<{ result: string }>();
    const taskRegistered = createControlledPromise<void>();
    const commitHeld = createControlledPromise<void>();
    const releaseCommit = createControlledPromise<void>();
    let grandchildTaskId: string | undefined;

    const childTasks = child.get(IAgentTaskService);
    const childStorage = child.get(IFileSystemStorageService);
    const originalWrite = childStorage.write.bind(childStorage);
    let heldOnce = false;
    const writeSpy = vi.spyOn(childStorage, 'write').mockImplementation(async (scope, key, data, options) => {
      if (!heldOnce && grandchildTaskId !== undefined && scope.endsWith(`/tasks/${grandchildTaskId}`) && key === 'output.log') {
        heldOnce = true;
        commitHeld.resolve();
        await releaseCommit;
      }
      return originalWrite(scope, key, data, options);
    });

    const requester = child.get(IAgentLLMRequesterService);
    const originalStart = requester.start.bind(requester);
    let llmCallIndex = 0;
    const requesterSpy = vi.spyOn(requester, 'start').mockImplementation((overrides, onPart, signal) => {
      llmCallIndex += 1;
      if (llmCallIndex === 2 && grandchildTaskId !== undefined) {
        const result = (async (): Promise<AgentLLMRequestFinish> => {
          await taskRegistered;
          grandchild.resolve({ result: 'Grandchild settled while commitTerminal output write is pending.' });
          await commitHeld;
          throw new ChatProviderError('upstream unavailable', 'provider.api_error');
        })();
        return { trace: { traceId: undefined }, result };
      }
      return originalStart(overrides, onPart, signal);
    });
    try {
      await child.get(IConfigService).set(LOOP_CONTROL_SECTION, { maxAttemptsPerStep: 1 });
      await metadata.updateAgent('agent-child', (meta) => ({
        ...meta,
        labels: { ...meta.labels, taskName: 'commit_prewake_worker' },
      }));
      child.mockNextResponse({
        type: 'function',
        id: 'call-commit-step1',
        name: 'TodoList',
        arguments: '{}',
      });
      child.mockNextResponse({
        type: 'text',
        text: 'Autonomous Turn 1 completed after commitTerminal pre-wake.',
      });
      parent.mockNextResponse({ type: 'text', text: 'Acknowledged commitTerminal pre-wake failure.' });
      parent.mockNextResponse({ type: 'text', text: 'Acknowledged commitTerminal autonomous completion.' });

      grandchildTaskId = childTasks.registerTask(
        new SubagentTask(
          { agentId: 'agent-grandchild', profileName: 'example-worker', completion: grandchild },
          'grandchild commit work',
          new AbortController(),
        ),
        { detached: true },
      );

      const running = await parent.get(ISessionSubagentService).run(
        'agent-child',
        { kind: 'prompt', prompt: 'Start work.' },
        { signal: new AbortController().signal },
      );
      const parentTasks = parent.get(IAgentTaskService);
      let failedTaskId = '';
      failedTaskId = parentTasks.registerTask(
        new SubagentTask(
          {
            agentId: 'agent-child',
            profileName: 'example-worker',
            completion: mirrorAgentRun(parentHandle, running, {
              profileName: 'example-worker',
              signal: new AbortController().signal,
              deferStarted: true,
              resolveTaskId: () => failedTaskId,
            }).then((result) => ({ result: result.summary, usage: result.usage, continued: result.continued })),
          },
          'Commit pre-wake review',
          new AbortController(),
          { taskName: 'commit_prewake_worker', agentType: 'example-worker' },
        ),
      );
      taskRegistered.resolve();

      await commitHeld;
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(1));
      await parent.get(IAgentLoopService).settled();

      const failedNotification = parent.context.get().find(
        (message) => message.origin?.kind === 'task' && message.origin.taskId === failedTaskId,
      );
      const failedText = failedNotification?.content
        .filter((part): part is Extract<(typeof part), { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('') ?? '';
      expect(failedText).toContain('continuing autonomously');
      expect(failedText).not.toContain('AgentRun(');

      const listExec = await parent.get(IAgentListTool).resolveExecution({ include_finished: false });
      expect('execute' in listExec).toBe(true);
      const listed = 'execute' in listExec
        ? await listExec.execute({
            turnId: 0,
            toolCallId: 'call-agent-list-commit-prewake',
            signal: new AbortController().signal,
          })
        : listExec;
      expect(listed.isError).not.toBe(true);
      expect(JSON.parse(typeof listed.output === 'string' ? listed.output : '')).toMatchObject({
        agents: [expect.objectContaining({ agent_id: 'agent-child', status: 'running' })],
      });

      releaseCommit.resolve();
      await vi.waitFor(() => expect(notifiedCount(parent)).toBe(2));
      await child.get(IAgentLoopService).settled();
      await parent.get(IAgentLoopService).settled();
      const autonomousTask = parentTasks.list(false).find((task) => task.taskId !== failedTaskId);
      expect(autonomousTask).toMatchObject({ status: 'completed', agentId: 'agent-child' });
      expect(await parentTasks.readOutput(autonomousTask!.taskId)).toBe(
        'Autonomous Turn 1 completed after commitTerminal pre-wake.',
      );
    } finally {
      writeSpy.mockRestore();
      requesterSpy.mockRestore();
      taskRegistered.resolve();
      grandchild.resolve({ result: 'cleanup' });
      releaseCommit.resolve();
      await childTasks.suppressAllTerminalNotifications();
      await parent.get(IAgentTaskService).suppressAllTerminalNotifications();
      await dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('tracks pending wake for terminating service-lifetime tasks and never leaks wake tokens on synchronous toInfo failure', async () => {
    const ctx = createTestAgent();
    const tasks = ctx.get(IAgentTaskService) as TaskServiceTestManager;
    const dispatcher = ctx.get(IEventDispatcher);
    const flushHeld = createControlledPromise<void>();
    const releaseFlush = createControlledPromise<void>();
    const originalFlush = dispatcher.flush.bind(dispatcher);
    let holdNextFlush = false;
    const flushSpy = vi.spyOn(dispatcher, 'flush').mockImplementation(async () => {
      if (holdNextFlush) {
        holdNextFlush = false;
        flushHeld.resolve();
        await releaseFlush;
      }
      return originalFlush();
    });

    try {
      ctx.mockNextResponse({ type: 'text', text: 'Handled service task exit.' });
      const serviceDone = createControlledPromise<{ result: string }>();
      const serviceTask = new SubagentTask(
        { agentId: 'agent-service-exit', profileName: 'example-worker', completion: serviceDone },
        'service lifetime daemon',
        new AbortController(),
      );
      tasks.registerTask(serviceTask, { detached: true, lifetime: 'service' });

      holdNextFlush = true;
      serviceDone.resolve({ result: 'service exited cleanly' });
      await flushHeld;
      expect(tasks.hasPendingWakeNotification?.()).toBe(true);

      releaseFlush.resolve();
      await vi.waitFor(() => expect(tasks.hasPendingWakeNotification?.()).toBe(false));
      await ctx.get(IAgentLoopService).settled();

      const throwingDone = createControlledPromise<{ result: string }>();
      const throwingTask = new SubagentTask(
        { agentId: 'agent-toinfo-boom', profileName: 'example-worker', completion: throwingDone },
        'sync-throw toInfo task',
        new AbortController(),
      );
      const originalToInfo = throwingTask.toInfo.bind(throwingTask);
      let threwInFireTerminalEffects = false;
      throwingTask.toInfo = (base) => {
        if (!threwInFireTerminalEffects && base.receiptVerification === 'verified') {
          threwInFireTerminalEffects = true;
          throw new Error('one-shot toInfo boom inside fireTerminalEffects');
        }
        return originalToInfo(base);
      };
      const throwingId = tasks.registerTask(throwingTask, { detached: true });
      throwingDone.resolve({ result: 'boom' });
      await vi.waitFor(() => expect(threwInFireTerminalEffects).toBe(true));
      await vi.waitFor(() => expect(tasks.hasPendingWakeNotification?.()).toBe(false));
      await ctx.get(IAgentLoopService).settled();
      expect(tasks.list(false).find((item) => item.taskId === throwingId)?.status).toBe('completed');
    } finally {
      flushSpy.mockRestore();
      releaseFlush.resolve();
      await tasks.suppressAllTerminalNotifications();
      await ctx.dispose();
    }
  });
});

describe('task notification dispatch capacity', () => {
  it.each([false, true])('shares ordinary previews across a real merged step (overflow=%s), not question answers', async (overflow) => {
    const entered = createControlledPromise<void>();
    const release = createControlledPromise<void>();
    let calls = 0;
    const requester: IAgentLLMRequesterService = {
      _serviceBrand: undefined,
      prepareTurnConfig: () => ({ thinkingEffort: 'off' }),
      invalidatePromptSnapshots: () => 0,
      armAnthropicResponseCapture: () => { throw new Error('response capture is unused in this fixture'); },
      anthropicResponseCaptureStatus: async () => null,
      stopAnthropicResponseCapture: () => { throw new Error('response capture is unused in this fixture'); },
      async request() {
        calls++;
        if (calls === 1) { entered.resolve(); await release; }
        return {
          message: { role: 'assistant', content: [{ type: 'text', text: 'ack' }], toolCalls: [] },
          usage: { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0 },
        };
      },
      start(overrides, onPart, signal) {
        return { trace: { traceId: undefined }, result: this.request(overrides, onPart, signal) };
      },
    };
    const ctx = createTestAgent(agentService(IAgentLLMRequesterService, requester));
    const tasks = ctx.get(IAgentTaskService) as TaskServiceTestManager;
    const loop = ctx.get(IAgentLoopService);
    const enqueue = vi.spyOn(loop, 'enqueue');
    const output = 'x' + '中<&>🙂'.repeat(overflow ? 700 : 2);
    const answer = JSON.stringify({ answers: { choice: '完整回答🙂'.repeat(600) } });
    try {
      const run = await ctx.get(IAgentExecutionService).run(
        { kind: 'prompt', prompt: 'hold this step' },
        { signal: new AbortController().signal },
      );
      await entered;
      const suppressed = tasks.registerTask(agentTask(Promise.resolve({ result: 's'.repeat(16_000) }), 'already consumed via wait'));
      await vi.waitFor(() => expect(enqueue.mock.calls.filter(([r]) => r.kind === 'task_notification')).toHaveLength(1));
      const suppressedRequest = enqueue.mock.calls.find(([r]) => r.kind === 'task_notification')![0];
      tasks.markTasksDeliveredViaWait([{ taskId: suppressed, status: 'completed' }]);
      expect(suppressedRequest.aborted).toBe(true);
      enqueue.mockClear();
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        ids.push(tasks.registerTask(agentTask(Promise.resolve({ result: output }), `batch-${i}`)));
        await vi.waitFor(() => expect(enqueue.mock.calls.filter(([r]) => r.kind === 'task_notification')).toHaveLength(i + 1));
      }
      const questionId = tasks.registerTask(new QuestionBackgroundTask(
        async () => ({ output: answer }), 'choose explicitly', { questionCount: 1 },
      ));
      await vi.waitFor(() => expect(enqueue.mock.calls.filter(([r]) => r.kind === 'task_notification')).toHaveLength(5));
      expect(notifiedCount(ctx)).toBe(0);
      release.resolve();
      await run.completion;
      await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(5));
      await loop.settled();
      expect(calls).toBe(2);
      const notifications = ctx.context.get().filter((m) => m.origin?.kind === 'task');
      expect(notifications).toHaveLength(5);
      const texts = notifications.map((m) => m.content.map((p) => p.type === 'text' ? p.text : '').join(''));
      const ordinary = texts.filter((text) => !text.includes(questionId));
      const previewBytes = ordinary.flatMap((text) => [...text.matchAll(/<output-preview bytes="(\d+)"/g)]).reduce((sum, match) => sum + Number(match[1]), 0);
      expect(previewBytes).toBeLessThanOrEqual(16_000);
      expect(previewBytes).toBeGreaterThan(overflow ? 4 * 3_000 : 0);
      expect(previewBytes).toBeLessThanOrEqual(overflow ? 4 * 4_000 : Buffer.byteLength(output) * 4);
      for (const id of ids) expect(texts.some((text) => text.includes(id))).toBe(true);
      expect(ordinary.join('')).not.toContain('\uFFFD');
      expect(ordinary.join('')).not.toContain('中<&>');
      for (const text of ordinary) {
        expect(text).toContain('<output-preview bytes="');
        expect(text).toContain('<output-file');
        expect(text).toContain(escapeXml('中<&>🙂'));
        expect(text).not.toContain('Output preview omitted');
      }
      if (overflow) {
        expect(ordinary.every((text) => text.includes('truncated="true" complete="false"'))).toBe(true);
      } else {
        for (const text of ordinary) expect(text).toContain(escapeXml(output));
      }
      const question = texts.find((text) => text.includes(questionId))!;
      expect(question).toContain(answer);
      expect(question).toContain('Background question answered');
      expect(question).not.toContain('dismissed');
      const next = tasks.registerTask(agentTask(Promise.resolve({ result: output }), 'fresh batch'));
      await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(6));
      await loop.settled();
      const fresh = JSON.stringify(ctx.context.get().find((m) => m.origin?.kind === 'task' && m.origin.taskId === next)?.content);
      expect(fresh).toContain(escapeXml('中<&>🙂'));
      expect(fresh).toContain('<output-file');
      expect(fresh).toContain(escapeXml(output));
    } finally {
      release.resolve();
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
  it.each(['completed', 'failed', 'cancelled'])('holds an admitted automatic turn until %s settlement', async (outcome) => {
    const entered = createControlledPromise<void>();
    const finish = createControlledPromise<AgentLLMRequestFinish>();
    const requester: IAgentLLMRequesterService = {
      _serviceBrand: undefined, prepareTurnConfig: () => ({ thinkingEffort: 'off' }),
      invalidatePromptSnapshots: () => 0,
      armAnthropicResponseCapture: () => { throw new Error('response capture is unused in this fixture'); },
      anthropicResponseCaptureStatus: async () => null,
      stopAnthropicResponseCapture: () => { throw new Error('response capture is unused in this fixture'); },
      request: async () => { entered.resolve(); return finish; },
      start(overrides, onPart, signal) {
        return { trace: { traceId: undefined }, result: this.request(overrides, onPart, signal) };
      },
    };
    const ctx = createTestAgent(
      { initialConfig: { subagent: { maxDirectChildren: 1, maxTotalSubagents: 1 } } },
      agentService(IAgentScopeContext, makeAgentScopeContext({ agentId: 'A', parentAgentId: 'main', agentScope: 'agents/A' })),
      agentService(IAgentLLMRequesterService, requester),
    );
    try {
      const dispatch = ctx.get(ISessionDispatchService);
      const loop = ctx.get(IAgentLoopService);
      const ended = ctx.untilTurnEnd();
      ctx.get(IAgentTaskService).registerTask(agentTask(Promise.resolve({ result: 'ready' }), 'automatic wakeup'));
      await entered;
      expect(() => dispatch.reserveExecution('B', 'main')).toThrow(expect.objectContaining({ code: 'dispatch.limit_exceeded' }));
      if (outcome === 'cancelled') {
        loop.cancel(undefined, new Error('cancel automatic turn'));
        expect(() => dispatch.reserveExecution('B', 'main')).toThrow(expect.objectContaining({ code: 'dispatch.limit_exceeded' }));
      }
      if (outcome === 'completed') {
        finish.resolve({ message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], toolCalls: [] }, usage: { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0 } });
      } else {
        finish.reject(new Error('request unwound'));
      }
      await ended;
      await loop.settled();
      const release = dispatch.reserveExecution('B', 'main');
      release();
      expect(notifiedCount(ctx)).toBe(1);
    } finally {
      finish.reject(new Error('cleanup'));
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
  it.each([1, 0])('rejects a child wakeup before consumption with direct limit %s and tree limit 1', async (maxDirectChildren) => {
    const childScope = (agentId: string) => agentService(IAgentScopeContext, makeAgentScopeContext({
      agentId, agentScope: `agents/${agentId}`, parentAgentId: 'main',
    }));
    const a = createTestAgent({ initialConfig: { subagent: { maxDirectChildren, maxTotalSubagents: 1 } } }, childScope('A'));
    const dispatch = a.get(ISessionDispatchService);
    const started = createControlledPromise<void>();
    const blocked: typeof kosongGenerate = async (_chat, _prompt, _tools, _history, _callbacks, options) => {
      started.resolve();
      await new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => { reject(options.signal?.reason); }, { once: true });
      });
      throw new Error('unreachable');
    };
    const b = createTestAgent({ generate: blocked }, childScope('B'), sessionService(ISessionDispatchService, dispatch));
    const finishProcess = createControlledPromise<number>();
    const output = new Readable({ read() {} });
    const proc = {
      _serviceBrand: undefined, pid: 61000, exitCode: null,
      stdout: output, stderr: Readable.from([]), stdin: { write: vi.fn(), end: vi.fn() },
      wait: () => finishProcess, kill: async () => {}, dispose: async () => {},
    } as unknown as IHostProcess;
    const controller = new AbortController();
    try {
      a.mockNextResponse({ type: 'text', text: 'A launched its background process' });
      const runA = await a.get(IAgentExecutionService).run({ kind: 'prompt', prompt: 'start work' }, { signal: new AbortController().signal });
      const tasks = a.get(IAgentTaskService) as TaskServiceTestManager;
      const taskId = tasks.registerTask(new ProcessTask(proc, 'example-command', 'retained process result'), { detached: true, timeoutMs: 0 });
      await runA.completion;
      await a.get(IAgentExecutionService).settled();
      const runB = await b.get(IAgentExecutionService).run({ kind: 'prompt', prompt: 'occupy capacity' }, { signal: controller.signal });
      await started;
      a.mockNextResponse({ type: 'text', text: 'unexpected capacity bypass' });
      const ended = a.untilTurnEnd();
      output.push('completed output retained');
      output.push(null);
      finishProcess.resolve(0);
      await tasks.wait(taskId);
      await ended;
      expect(a.llmCalls).toHaveLength(1);
      expect(JSON.stringify(a.allEvents)).toContain('dispatch.limit_exceeded');
      expect(notifiedCount(a)).toBe(0);
      expect(JSON.stringify(a.contextData())).not.toContain('task.completed');
      expect(tasks.getTask(taskId)?.status).toBe('completed');
      controller.abort(new Error('release B'));
      await expect(runB.completion).rejects.toThrow('release B');
      await b.get(IAgentExecutionService).settled();
      await tasks.reconcile();
      expect(notifiedCount(a)).toBe(1);
      expect(JSON.stringify(a.contextData())).toContain('completed output retained');
      await tasks.reconcile();
      expect(notifiedCount(a)).toBe(1);
      const next = dispatch.reserveExecution('C', 'main');
      next();
    } finally {
      controller.abort(new Error('cleanup'));
      output.push(null);
      finishProcess.resolve(0);
      await b.dispose();
      await a.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});

describe('task notification → main agent (real Agent instance)', () => {
  describe('live notification delivery', () => {
    let ctx: TestAgentContext;
    let background: IAgentTaskService;
    let loop: IAgentLoopService;
    let profile: IAgentProfileService;

    beforeEach(() => {
      ctx = createTestAgent();
      background = ctx.get(IAgentTaskService);
      loop = ctx.get(IAgentLoopService);
      profile = ctx.get(IAgentProfileService);
      profile.update({ activeToolNames: [] });
    });

    afterEach(async () => {
      try {
        await ctx.expectResumeMatches();
      } finally {
        await ctx.dispose();
      }
    });

    it('BLOCKED GOAL: live child completion wakes idle main without resuming the goal', async () => {
      const goals = ctx.get(IAgentGoalService);
      const goal = await goals.createGoal({ objective: 'finish delegated work' });
      await goals.markBlocked({ reason: 'waiting for a dependency' });
      const completion = createControlledPromise<{ result: string }>();
      const taskId = background.registerTask(agentTask(completion, 'authorized dependency'));
      expect(background.getTask(taskId)?.goalId).toBe(goal.goalId);
      ctx.mockNextResponse({ type: 'text', text: 'waiting for child' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'continue authorized dependency' }] });
      await ctx.untilTurnEnd();
      await loop.settled();
      const enqueue = vi.spyOn(loop, 'enqueue');
      ctx.mockNextResponse({ type: 'text', text: 'dependency received, goal remains blocked' });
      const ended = ctx.untilTurnEnd();
      completion.resolve({ result: 'dependency ready' });
      await background.wait(taskId);
      await vi.waitFor(() => expect(enqueue.mock.calls.some(([r]) => r.kind === 'task_notification')).toBe(true));
      expect(enqueue.mock.calls.find(([r]) => r.kind === 'task_notification')![0].admission).toBe('activeOrNewTurn');
      await ended;
      await loop.settled();
      expect(notifiedCount(ctx)).toBe(1);
      expect(ctx.llmCalls).toHaveLength(2);
      expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain('dependency ready');
      expect(goals.getGoal().goal?.status).toBe('blocked');
      expect(ctx.context.get().filter((m) => m.origin?.kind === 'system_trigger' && m.origin.name === 'goal_continuation')).toHaveLength(0);
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('ACTIVE GOAL: a finished child is delivered while another child keeps running', async () => {
      const goals = ctx.get(IAgentGoalService);
      const tasks = background as TaskServiceTestManager;
      const finished = createControlledPromise<{ result: string }>();
      const running = createControlledPromise<{ result: string }>();
      const finishedId = background.registerTask(new SubagentTask(
        { agentId: 'agent-finished', profileName: 'coder', completion: finished },
        'finished before the goal',
        new AbortController(),
      ));
      const goal = await goals.createGoal({
        objective: 'finish delegated work',
        followUpTiming: 'subagents_done',
      });
      expect(goal.budget.tokenBudget).toBeNull();
      expect(goal.budget.turnBudget).toBeNull();
      expect(goal.budget.wallClockBudgetMs).toBeNull();
      const runningId = background.registerTask(new SubagentTask(
        { agentId: 'agent-running', profileName: 'coder', completion: running },
        'still running sibling',
        new AbortController(),
      ));
      expect(background.getTask(finishedId)?.goalId).toBeUndefined();
      expect(background.getTask(runningId)?.goalId).toBe(goal.goalId);
      try {
        ctx.mockNextResponse({ type: 'text', text: 'parent turn done' });
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'start delegated work' }] });
        await ctx.untilTurnEnd();
        await loop.settled();
        const turnsAfterParent = goals.getGoal().goal?.turnsUsed;
        expect(goals.getGoal().goal?.status).toBe('active');
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'system_trigger' && m.origin.name === 'goal_continuation')).toHaveLength(0);
        expect(notifiedCount(ctx)).toBe(0);

        ctx.mockNextResponse({ type: 'text', text: 'saw the finished child' });
        const ended = ctx.untilTurnEnd();
        finished.resolve({ result: 'child receipt ready' });
        await ended;
        await loop.settled();
        expect(notifiedCount(ctx)).toBe(1);
        expect(ctx.llmCalls).toHaveLength(2);
        const delivered = JSON.stringify(ctx.llmCalls.at(-1)!.history);
        expect(delivered).toContain('<notification');
        expect(delivered).toContain(finishedId);
        expect(delivered).toContain('child receipt ready');
        expect(delivered).not.toContain('Continue the active goal');
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === finishedId)).toHaveLength(1);
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'system_trigger' && m.origin.name === 'goal_continuation')).toHaveLength(0);
        expect(goals.getGoal().goal).toMatchObject({ status: 'active', turnsUsed: turnsAfterParent });
        expect(background.getTask(runningId)?.status).toBe('running');
        await tasks.reconcile();
        expect(notifiedCount(ctx)).toBe(1);
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === finishedId)).toHaveLength(1);
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === runningId)).toHaveLength(0);
      } finally {
        finished.resolve({ result: 'cleanup' });
        running.resolve({ result: 'cleanup' });
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('ACTIVE GOAL: cancelling the notification turn holds the next non-agent completion', async () => {
      const goals = ctx.get(IAgentGoalService);
      await goals.createGoal({ objective: 'finish delegated work' });
      const first = createControlledPromise<{ result: string }>();
      const second = controlledProcessTask('completion from cancelled turn');
      const sibling = createControlledPromise<{ result: string }>();
      const firstId = background.registerTask(agentTask(first, 'first completion'));
      background.registerTask(new SubagentTask(
        { agentId: 'agent-sibling', profileName: 'coder', completion: sibling },
        'keeps the goal from following up',
        new AbortController(),
      ));
      let secondId = '';
      let armCancel = false;
      const hook = loop.hooks.onDidFinishStep.register('test.goal-notification-cancel', async (step, next) => {
        if (armCancel && step.firstStepOfTurn) {
          armCancel = false;
          secondId = background.registerTask(second.task);
          loop.cancel();
        }
        await next();
      });
      try {
        ctx.mockNextResponse({ type: 'text', text: 'parent turn done' });
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'start delegated work' }] });
        await ctx.untilTurnEnd();
        await loop.settled();
        armCancel = true;
        ctx.mockNextResponse({ type: 'text', text: 'notification response' });
        const ended = ctx.untilTurnEnd();
        first.resolve({ result: 'first receipt' });
        await ended;
        await loop.settled();
        expect(loop.status().lastTurnResult).toBe('cancelled');
        expect(goals.getGoal().goal?.status).toBe('active');
        const enqueue = vi.spyOn(loop, 'enqueue');
        second.resolve(0, 'held receipt');
        await background.wait(secondId);
        await vi.waitFor(() => expect(enqueue.mock.calls.some(([request]) => request.kind === 'task_notification')).toBe(true));
        expect(enqueue.mock.calls.find(([request]) => request.kind === 'task_notification')![0].admission).toBe('activeOrNextTurn');
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === secondId)).toHaveLength(0);
        ctx.mockNextResponse({ type: 'text', text: 'authorized handling' });
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'inspect the held completion' }] });
        await ctx.untilTurnEnd();
        await loop.settled();
        expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain('held receipt');
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === firstId)).toHaveLength(1);
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === secondId)).toHaveLength(1);
      } finally {
        armCancel = false;
        first.resolve({ result: 'cleanup' });
        second.resolve(0);
        sibling.resolve({ result: 'cleanup' });
        await hook.dispose();
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('COMMIT: a completion wakes main only after the terminal event flushes', async () => {
      const saving = createControlledPromise<void>();
      const save = createControlledPromise<void>();
      const dispatcher = ctx.get(IEventDispatcher);
      const originalFlush = dispatcher.flush.bind(dispatcher);
      const flush = vi.spyOn(dispatcher, 'flush').mockImplementationOnce(async () => {
        saving.resolve();
        await save;
        await originalFlush();
      });
      const enqueue = vi.spyOn(loop, 'enqueue');
      ctx.mockNextResponse({ type: 'text', text: 'durable receipt received' });
      const ended = ctx.untilTurnEnd();
      const taskId = background.registerTask(agentTask(Promise.resolve({ result: 'durable receipt' }), 'saved completion'));
      try {
        await saving;
        expect(background.getTask(taskId)?.status).toBe('completed');
        expect(enqueue.mock.calls.filter(([request]) => request.kind === 'task_notification')).toHaveLength(0);
        expect(ctx.llmCalls).toHaveLength(0);
        save.resolve();
        await ended;
        await loop.settled();
        expect(enqueue.mock.calls.filter(([request]) => request.kind === 'task_notification')).toHaveLength(1);
        expect(notifiedCount(ctx)).toBe(1);
        expect(JSON.stringify(ctx.llmCalls[0]!.history)).toContain('durable receipt');
      } finally {
        save.resolve();
        flush.mockRestore();
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it.each(['user', 'already paused', 'runtime then user'] as const)('PAUSE RACE: %s pause keeps the receipt wakeup and stops goal continuation', async (actor) => {
      const goals = ctx.get(IAgentGoalService);
      await goals.createGoal({ objective: 'finish delegated work' });
      const hold = loop.tryAcquireQuiescence();
      expect(hold).toBeDefined();
      const enqueue = vi.spyOn(loop, 'enqueue');
      if (actor === 'already paused') await goals.pauseGoal();
      const taskId = background.registerTask(agentTask(Promise.resolve({ result: 'receipt saved before pause' }), 'held notification'));
      try {
        await background.wait(taskId);
        await vi.waitFor(() => {
          expect(enqueue.mock.calls.some(([request]) => request.kind === 'task_notification')).toBe(true);
        });
        if (actor === 'runtime then user') await goals.pauseGoal({ reason: 'Paused after provider API error' }, 'runtime');
        await goals.pauseGoal();
        ctx.mockNextResponse({ type: 'text', text: 'receipt received; goal remains paused' });
        await hold!.dispose();
        await vi.waitFor(() => { expect(notifiedCount(ctx)).toBe(1); });
        await loop.settled();
        expect(ctx.llmCalls).toHaveLength(1);
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === taskId)).toHaveLength(1);
        expect(goals.getGoal().goal?.status).toBe('paused');
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'system_trigger' && m.origin.name === 'goal_continuation')).toHaveLength(0);
      } finally {
        await hold?.dispose();
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('RUNTIME PAUSE: child receipts wake main after a successful user turn without resuming the goal', async () => {
      const goals = ctx.get(IAgentGoalService);
      await goals.createGoal({ objective: 'finish delegated work' });
      const first = createControlledPromise<{ result: string }>();
      const second = createControlledPromise<{ result: string }>();
      const firstId = background.registerTask(agentTask(first, 'first receipt'));
      const secondId = background.registerTask(new SubagentTask(
        { agentId: 'agent-second', profileName: 'coder', completion: second },
        'second receipt', new AbortController(),
      ));
      try {
        await ctx.get(IConfigService).set(LOOP_CONTROL_SECTION, { maxAttemptsPerStep: 1 });
        ctx.mockNextProviderResponse({ error: new ChatProviderError(
          'Responses websocket connection limit reached', 'provider.api_error',
        ) });
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'start delegated work' }] });
        await ctx.untilTurnEnd();
        await loop.settled();
        expect(goals.getGoal().goal).toMatchObject({
          status: 'paused', terminalReason: 'Paused after provider API error: Retry attempts exhausted (1/1). Responses websocket connection limit reached',
        });
        ctx.mockNextResponse({ type: 'text', text: 'provider recovered' });
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'check current progress' }] });
        await ctx.untilTurnEnd();
        await loop.settled();
        const enqueue = vi.spyOn(loop, 'enqueue');
        for (const [completion, taskId, result] of [
          [first, firstId, 'first durable receipt'],
          [second, secondId, 'second durable receipt'],
        ] as const) {
          ctx.mockNextResponse({ type: 'text', text: 'receipt received' });
          const ended = ctx.untilTurnEnd();
          completion.resolve({ result });
          await background.wait(taskId);
          await vi.waitFor(() => {
            expect(enqueue.mock.calls.at(-1)?.[0].admission).toBe('activeOrNewTurn');
          });
          await ended;
          await loop.settled();
          expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain(result);
          expect(goals.getGoal().goal?.status).toBe('paused');
          expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === taskId)).toHaveLength(1);
        }
        await (background as TaskServiceTestManager).reconcile();
        expect(notifiedCount(ctx)).toBe(2);
        expect(ctx.llmCalls).toHaveLength(4);
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'system_trigger' && m.origin.name === 'goal_continuation')).toHaveLength(0);
      } finally {
        first.resolve({ result: 'cleanup' });
        second.resolve({ result: 'cleanup' });
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it.each(['runtime pause with token budget', 'token budget', 'turn budget', 'time budget'] as const)(
      'GOAL CONTROL: %s retains completion until an authorized prompt', async (control) => {
        const goals = ctx.get(IAgentGoalService);
        await goals.createGoal({ objective: 'finish delegated work' });
        const completion = createControlledPromise<{ result: string }>();
        const taskId = background.registerTask(agentTask(completion, 'controlled dependency'));
        if (control === 'runtime pause with token budget') {
          await goals.pauseGoal({ reason: 'Paused after provider API error' }, 'runtime');
          await goals.setBudgetLimits({ budgetLimits: { tokenBudget: 0 } });
        } else {
          const budgetLimits = control === 'token budget' ? { tokenBudget: 0 }
            : control === 'turn budget' ? { turnBudget: 0 } : { wallClockBudgetMs: 0 };
          await goals.setBudgetLimits({ budgetLimits });
        }
        const enqueue = vi.spyOn(loop, 'enqueue');
        completion.resolve({ result: 'retained dependency result' });
        await background.wait(taskId);
        await vi.waitFor(() => expect(enqueue.mock.calls.some(([r]) => r.kind === 'task_notification')).toBe(true));
        expect(enqueue.mock.calls.find(([r]) => r.kind === 'task_notification')![0].admission).toBe('activeOrNextTurn');
        expect(notifiedCount(ctx)).toBe(0);
        expect(ctx.llmCalls).toHaveLength(0);
        ctx.mockNextResponse({ type: 'text', text: 'authorized handling' });
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'inspect retained completion' }] });
        await ctx.untilTurnEnd();
        await loop.settled();
        expect(notifiedCount(ctx)).toBe(1);
        expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain('retained dependency result');
      }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
    );

    it.each(['retained complete', 'cleared complete', 'cleared cancelled', 'replaced blocked', 'replaced paused', 'replaced runtime pause'] as const)(
      'ENDED GOAL: %s does not prevent idle completion wakeup', async (control) => {
        const goals = ctx.get(IAgentGoalService);
        const goal = await goals.createGoal({ objective: 'finish delegated work' });
        const completion = createControlledPromise<{ result: string }>();
        if (control === 'retained complete') {
          await ctx.get(IEventDispatcher).dispatch(new GoalUpdate({
            status: 'complete', actor: 'model', budgetLimits: { tokenBudget: 0, turnBudget: 0, wallClockBudgetMs: 0 },
          }));
        }
        const taskId = background.registerTask(control === 'cleared complete'
          ? new QuestionBackgroundTask(async () => ({ output: (await completion).result }), 'finished goal dependency', { questionCount: 1 })
          : agentTask(completion, 'finished goal dependency'));
        expect(background.getTask(taskId)?.goalId).toBe(goal.goalId);
        if (control === 'cleared complete') await goals.markComplete();
        else if (control === 'cleared cancelled') await goals.cancelGoal();
        else if (control.startsWith('replaced')) {
          await goals.createGoal({ objective: 'other work', replace: true });
          if (control === 'replaced blocked') await goals.markBlocked();
          else await goals.pauseGoal({}, control === 'replaced paused' ? 'user' : 'runtime');
        }
        const expectedGoal = goals.getGoal().goal;
        if (control.startsWith('cleared')) expect(expectedGoal).toBeNull();
        const enqueue = vi.spyOn(loop, 'enqueue');
        ctx.mockNextResponse({ type: 'text', text: 'completion received' });
        completion.resolve({ result: 'receipt from finished goal work' });
        await background.wait(taskId);
        await vi.waitFor(() => expect(enqueue.mock.calls.some(([r]) => r.kind === 'task_notification')).toBe(true));
        expect(enqueue.mock.calls.find(([r]) => r.kind === 'task_notification')![0].admission).toBe('activeOrNewTurn');
        await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
        await loop.settled();
        expect(ctx.llmCalls).toHaveLength(1);
        expect(JSON.stringify(ctx.llmCalls[0]!.history)).toContain('receipt from finished goal work');
        expect(goals.getGoal().goal).toEqual(expectedGoal);
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'system_trigger' && m.origin.name === 'goal_continuation')).toHaveLength(0);
      }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
    );

    it.each(['unrelated user pause', 'system pause'] as const)(
      'PAUSE SCOPE: %s allows a completion to wake idle main', async (control) => {
        const completion = createControlledPromise<{ result: string }>();
        const goals = ctx.get(IAgentGoalService);
        if (control === 'system pause') await goals.createGoal({ objective: 'finish delegated work' });
        const taskId = background.registerTask(agentTask(completion, 'independent completion'));
        if (control === 'unrelated user pause') await goals.createGoal({ objective: 'other work' });
        await goals.pauseGoal({}, control === 'system pause' ? 'system' : 'user');
        const expectedGoal = goals.getGoal().goal;
        ctx.mockNextResponse({ type: 'text', text: 'receipt received, goal stays paused' });
        completion.resolve({ result: 'independent receipt' });
        await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
        await loop.settled();
        expect(ctx.llmCalls).toHaveLength(1);
        expect(JSON.stringify(ctx.llmCalls[0]!.history)).toContain(taskId);
        expect(goals.getGoal().goal).toEqual(expectedGoal);
      }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
    );

    it.each(['interrupt', 'user', 'runtime'] as const)(
      'PAUSED GOAL: a %s goal pause still lets goal children wake idle main', async (control) => {
        const goals = ctx.get(IAgentGoalService);
        const goal = await goals.createGoal({ objective: 'finish delegated work', followUpTiming: 'subagents_done' });
        const completions = [createControlledPromise<{ result: string }>(), createControlledPromise<{ result: string }>()];
        const taskIds: string[] = [];
        const hook = loop.hooks.onDidFinishStep.register('test.goal-children', async (step, next) => {
          await hook.dispose();
          for (const [index, completion] of completions.entries()) {
            taskIds.push(background.registerTask(new SubagentTask(
              { agentId: `agent-goal-child-${index}`, profileName: 'coder', completion },
              `goal child ${index}`, new AbortController(),
            )));
          }
          if (control === 'interrupt') loop.cancel(step.turnId);
          await next();
        });
        try {
          ctx.mockNextResponse({ type: 'text', text: 'delegated the work' });
          await ctx.rpc.prompt({ input: [{ type: 'text', text: 'start delegated work' }] });
          await ctx.untilTurnEnd();
          await loop.settled();
          if (control !== 'interrupt') await goals.pauseGoal({}, control);
          ctx.mockNextResponse({ type: 'text', text: 'answered an unrelated question' });
          await ctx.rpc.prompt({ input: [{ type: 'text', text: 'unrelated question' }] });
          await ctx.untilTurnEnd();
          await loop.settled();
          expect(goals.getGoal().goal).toMatchObject({ goalId: goal.goalId, status: 'paused' });
          for (const taskId of taskIds) expect(background.getTask(taskId)?.goalId).toBe(goal.goalId);
          const turnsUsed = goals.getGoal().goal?.turnsUsed;
          const calls = ctx.llmCalls.length;
          for (const [index, completion] of completions.entries()) {
            ctx.mockNextResponse({ type: 'text', text: `received child ${index}` });
            const ended = ctx.untilTurnEnd();
            completion.resolve({ result: `goal child receipt ${index}` });
            await background.wait(taskIds[index]!);
            await ended;
            await loop.settled();
            expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain(`goal child receipt ${index}`);
          }
          expect(notifiedCount(ctx)).toBe(2);
          expect(ctx.llmCalls).toHaveLength(calls + 2);
          expect(goals.getGoal().goal).toMatchObject({ status: 'paused', turnsUsed });
          expect(ctx.context.get().filter((m) => m.origin?.kind === 'system_trigger' && m.origin.name === 'goal_continuation')).toHaveLength(0);
        } finally {
          for (const completion of completions) completion.resolve({ result: 'cleanup' });
          await hook.dispose();
        }
      }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
    );

    it('EXECUTION PAUSE: holds an idle completion wakeup until execution resumes', async () => {
      const control = ctx.get(ISessionExecutionControl);
      const goals = ctx.get(IAgentGoalService);
      await goals.createGoal({ objective: 'finish delegated work' });
      await goals.pauseGoal();
      const completion = createControlledPromise<{ result: string }>();
      const taskId = background.registerTask(agentTask(completion, 'held by execution pause'));
      await control.pause({ operationId: 'notification-pause' });
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
      const enqueue = vi.spyOn(loop, 'enqueue');
      completion.resolve({ result: 'receipt held while paused' });
      await background.wait(taskId);
      await vi.waitFor(() => expect(enqueue.mock.calls.some(([r]) => r.kind === 'task_notification')).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ctx.llmCalls).toHaveLength(0);
      expect(notifiedCount(ctx)).toBe(0);
      expect(loop.status().activeTurnId).toBeUndefined();
      ctx.mockNextResponse({ type: 'text', text: 'received after resume' });
      const ended = ctx.untilTurnEnd();
      await control.resume({ operationId: 'notification-resume', pauseOperationId: 'notification-pause' });
      await ended;
      await loop.settled();
      expect(notifiedCount(ctx)).toBe(1);
      expect(ctx.llmCalls).toHaveLength(1);
      expect(JSON.stringify(ctx.llmCalls[0]!.history)).toContain('receipt held while paused');
      expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === taskId)).toHaveLength(1);
      expect(goals.getGoal().goal?.status).toBe('paused');
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it.each(['issuing turn', 'earlier task', 'new task'] as const)(
      'CANCELLED TURN: applies wake protection only to its own shell task (%s)', async (owner) => {
        const proc = controlledProcessTask('shell task');
        let taskId = owner === 'earlier task'
          ? background.registerTask(proc.task) : '';
        const hook = loop.hooks.onDidFinishStep.register('test.task-owner-cancel', async (_step, next) => {
          await hook.dispose();
          if (owner === 'issuing turn') taskId = background.registerTask(proc.task);
          loop.cancel();
          await next();
        });
        try {
          ctx.mockNextResponse({ type: 'text', text: 'cancel this response' });
          await ctx.rpc.prompt({ input: [{ type: 'text', text: 'start work' }] });
          await ctx.untilTurnEnd();
          await loop.settled();
          expect(loop.status().lastTurnResult).toBe('cancelled');
          if (owner === 'new task') taskId = background.registerTask(proc.task);
          expect(background.getTask(taskId)?.ownerTurnId).toBe(owner === 'issuing turn' ? 0 : undefined);
          const enqueue = vi.spyOn(loop, 'enqueue');
          ctx.mockNextResponse({ type: 'text', text: 'completion received' });
          proc.resolve(0, 'receipt after cancellation');
          await background.wait(taskId);
          await vi.waitFor(() => expect(enqueue.mock.calls.some(([r]) => r.kind === 'task_notification')).toBe(true));
          expect(enqueue.mock.calls.find(([r]) => r.kind === 'task_notification')![0].admission)
            .toBe(owner === 'issuing turn' ? 'activeOrNextTurn' : 'activeOrNewTurn');
          if (owner === 'issuing turn') {
            expect(notifiedCount(ctx)).toBe(0);
            expect(ctx.llmCalls).toHaveLength(1);
            await ctx.rpc.prompt({ input: [{ type: 'text', text: 'handle the retained completion' }] });
            await ctx.untilTurnEnd();
          }
          await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
          await loop.settled();
          expect(ctx.llmCalls).toHaveLength(2);
          expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain('receipt after cancellation');
        } finally {
          proc.resolve(0);
          await hook.dispose();
        }
      }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
    );

    it.each([false, true])('CANCELLED TURN: holds a detached subagent receipt after its issuing turn is cancelled (newer cancellation: %s)', async (newerCancellation) => {
      const completion = createControlledPromise<{ result: string }>();
      let taskId = '';
      const hook = loop.hooks.onDidFinishStep.register('test.subagent-owner-cancel', async (_step, next) => {
        await hook.dispose();
        taskId = background.registerTask(agentTask(completion, 'detached subagent from cancelled turn'));
        loop.cancel();
        await next();
      });
      try {
        ctx.mockNextResponse({ type: 'text', text: 'cancel this response' });
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'start subagent' }] });
        await ctx.untilTurnEnd();
        await loop.settled();
        expect(loop.status().lastTurnResult).toBe('cancelled');
        expect(background.getTask(taskId)?.ownerTurnId).toBe(0);
        if (newerCancellation) {
          const cancelNext = loop.hooks.onDidFinishStep.register('test.next-cancelled-turn', async (_step, next) => {
            loop.cancel();
            await next();
          });
          try {
            ctx.mockNextResponse({ type: 'text', text: 'cancel a later response' });
            const ended = ctx.untilTurnEnd();
            await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Start another turn' }] });
            await ended;
            await loop.settled();
            expect(loop.status().lastTurnResult).toBe('cancelled');
          } finally {
            await cancelNext.dispose();
          }
        }
        const callsBeforeCompletion = newerCancellation ? 2 : 1;
        const enqueue = vi.spyOn(loop, 'enqueue');
        completion.resolve({ result: 'detached subagent finished after owner cancel' });
        await background.wait(taskId);
        await vi.waitFor(() => expect(enqueue.mock.calls.some(([r]) => r.kind === 'task_notification')).toBe(true));
        expect(enqueue.mock.calls.find(([r]) => r.kind === 'task_notification')![0].admission).toBe('activeOrNextTurn');
        await loop.settled();
        expect(notifiedCount(ctx)).toBe(0);
        expect(ctx.llmCalls).toHaveLength(callsBeforeCompletion);
        ctx.mockNextResponse({ type: 'text', text: 'subagent completion received' });
        const ended = ctx.untilTurnEnd();
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Inspect the retained completion' }] });
        await ended;
        await loop.settled();
        expect(notifiedCount(ctx)).toBe(1);
        expect(ctx.llmCalls).toHaveLength(callsBeforeCompletion + 1);
        expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain('detached subagent finished after owner cancel');
      } finally {
        completion.resolve({ result: 'cleanup' });
        await hook.dispose();
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('IDLE: completed bg agent notification auto-launches a turn that consumes it', async () => {
      expect(loop.status().activeTurnId).toBeUndefined();
      expect(ctx.llmCalls.length).toBe(0);

      ctx.mockNextResponse({ type: 'text', text: 'ack from main agent' });
      const turnEnd = ctx.untilTurnEnd();
      const taskId = background.registerTask(agentTask(
        Promise.resolve({ result: 'background agent finished its job' }),
        'idle-state repro',
      ));
      await background.wait(taskId);

      await vi.waitFor(
        () => {
          expect(notifiedCount(ctx)).toBe(1);
        },
        { timeout: 2000 },
      );
      await turnEnd;

      expect(ctx.llmCalls.length).toBe(1);
      const lastCall = ctx.llmCalls.at(-1)!;
      const flatHistoryText = JSON.stringify(lastCall.history);
      expect(flatHistoryText).toContain('<notification');
      expect(flatHistoryText).toContain('task.completed');
      expect(flatHistoryText).toContain(taskId);
      expect(flatHistoryText).toContain('idle-state repro completed.');
      expect(flatHistoryText).toContain('<output-file');
      expect(flatHistoryText).toContain('background agent finished its job');
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('BUSY: completed bg agent during an active turn is flushed into an LLM call', async () => {
      ctx.mockNextResponse({ type: 'text', text: 'first turn ack' });
      ctx.mockNextResponse({ type: 'text', text: 'notification ack' });
      ctx.mockNextResponse({ type: 'text', text: 'drain turn ack' });

      const promptPromise = ctx.rpc.prompt({
        input: [{ type: 'text', text: 'kick off a turn' }],
      });

      const taskId = background.registerTask(agentTask(
        Promise.resolve({ result: 'busy-state bg result' }),
        'busy-state repro',
      ));

      await promptPromise;
      await ctx.untilTurnEnd();
      await vi.waitFor(
        () => {
          expect(notifiedCount(ctx)).toBe(1);
        },
        { timeout: 2000 },
      );

      await ctx.rpc.prompt({
        input: [{ type: 'text', text: 'drain the queue' }],
      });
      await ctx.untilTurnEnd();

      const delivered = ctx.llmCalls.some((call) => {
        const flat = JSON.stringify(call.history);
        return flat.includes('<notification') && flat.includes(taskId);
      });
      expect(delivered).toBe(true);

      const data = ctx.contextData();
      const flatContext = JSON.stringify(data);
      expect(flatContext).toContain('<notification');
      expect(flatContext).toContain('task.completed');
      expect(flatContext).toContain(taskId);
      expect(flatContext).toContain('busy-state repro completed.');
      expect(flatContext).toContain('<output-file');
      expect(flatContext).toContain('busy-state bg result');
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it.each(['completed', 'cancelled'] as const)(
      'delivers a child completion in the first queued prompt step after %s turn exit', async (outcome) => {
      const firstFinished = createControlledPromise<void>();
      const finishFirst = createControlledPromise<void>();
      const launching = createControlledPromise<void>();
      const launch = createControlledPromise<void>();
      const childCompletion = createControlledPromise<{ result: string }>();
      const prompts = ctx.get(IAgentPromptService);
      const enqueue = vi.spyOn(loop, 'enqueue');
      const finishHook = loop.hooks.onDidFinishStep.register('test.queue-order', async (_step, next) => {
        await finishHook.dispose();
        firstFinished.resolve();
        await finishFirst;
        if (outcome === 'cancelled') loop.cancel();
        await next();
      });
      const launchHook = prompts.hooks.onBeforeSubmitPrompt.register('test.queue-order', async ({ promptMessage }, next) => {
        if (promptMessage.id === 'queued-user') {
          launching.resolve();
          await launch;
        }
        await next();
      });
      try {
        ctx.mockNextResponse({ type: 'text', text: 'first ack' });
        ctx.mockNextResponse({ type: 'text', text: 'queued prompt ack' });
        ctx.mockNextResponse({ type: 'text', text: 'late notification ack' });
        const taskId = background.registerTask(agentTask(childCompletion, 'queued child report'));
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first prompt' }] });
        await firstFinished;
        const queued = await prompts.enqueue({
          id: 'queued-user',
          message: { role: 'user', content: [{ type: 'text', text: 'use the child result' }], toolCalls: [], origin: { kind: 'user' } },
        });
        expect(queued.state).toBe('pending');
        finishFirst.resolve();
        await launching;
        childCompletion.resolve({ result: 'child completed before queued prompt launch' });
        await vi.waitFor(() => {
          expect(enqueue.mock.calls.some(([request]) => request.kind === 'task_notification')).toBe(true);
        });
        expect(notifiedCount(ctx)).toBe(0);
        launch.resolve();
        await queued.completion;
        await loop.settled();
        const queuedCall = ctx.llmCalls.find((call) => JSON.stringify(call.history).includes('use the child result'));
        expect(queuedCall).toBeDefined();
        expect(JSON.stringify(queuedCall!.history)).toContain(taskId);
        expect(JSON.stringify(queuedCall!.history)).toContain('child completed before queued prompt launch');
        const promptMessage = ctx.context.get().find((message) => message.id === queued.id)!;
        const notifications = ctx.context.get().filter((message) => message.origin?.kind === 'task' && message.origin.taskId === taskId);
        expect(notifications).toHaveLength(1);
        expect(notifications[0]!.source).toEqual(promptMessage.source);
        expect(notifiedCount(ctx)).toBe(1);
        expect(ctx.llmCalls).toHaveLength(2);
      } finally {
        finishFirst.resolve();
        launch.resolve();
        childCompletion.resolve({ result: 'cleanup' });
        await finishHook.dispose();
        await launchHook.dispose();
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it.each(['completed', 'cancelled'] as const)(
      'readmits an unconsumed notification after %s turn exit under the current wake policy', async (outcome) => {
      ctx.mockNextResponse({ type: 'text', text: 'first ack' });
      ctx.mockNextResponse({ type: 'text', text: 'second ack' });
      ctx.mockNextResponse({ type: 'text', text: 'third ack' });
      let taskId = '';
      const proc = controlledProcessTask('exit race');
      const enqueue = vi.spyOn(loop, 'enqueue');
      const hook = loop.hooks.onDidFinishStep.register('test.exit-race', async (step, next) => {
        await hook.dispose();
        taskId = background.registerTask(proc.task);
        proc.resolve(0, 'durable shell report');
        await background.wait(taskId);
        await vi.waitFor(() => expect(enqueue.mock.calls.some(([request]) => request.kind === 'task_notification')).toBe(true));
        if (outcome === 'cancelled') loop.cancel();
        else step.stopTurn = true;
        await next();
      });
      try {
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first prompt' }] });
        await ctx.untilTurnEnd();
        if (outcome === 'cancelled') {
          await loop.settled();
          expect(ctx.context.get().filter((m) => m.origin?.kind === 'task')).toHaveLength(0);
          expect(notifiedCount(ctx)).toBe(0);
          await ctx.rpc.prompt({ input: [{ type: 'text', text: 'next authorized prompt' }] });
          await ctx.untilTurnEnd();
        } else {
          await vi.waitFor(() => {
            expect(notifiedCount(ctx)).toBe(1);
          });
          await loop.settled();
          expect(ctx.llmCalls).toHaveLength(2);
          expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain('durable shell report');
        }
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === taskId)).toHaveLength(1);
        expect(notifiedCount(ctx)).toBe(1);
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'another prompt' }] });
        await ctx.untilTurnEnd();
        expect(notifiedCount(ctx)).toBe(1);
      } finally {
        proc.resolve(0);
        await hook.dispose();
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('readmits an unconsumed subagent notification after cancellation without waking idle main', async () => {
      ctx.mockNextResponse({ type: 'text', text: 'first ack' });
      ctx.mockNextResponse({ type: 'text', text: 'authorized ack' });
      let taskId = '';
      const enqueue = vi.spyOn(loop, 'enqueue');
      const hook = loop.hooks.onDidFinishStep.register('test.subagent-exit-race', async (_step, next) => {
        await hook.dispose();
        taskId = background.registerTask(agentTask(Promise.resolve({ result: 'unconsumed subagent report' }), 'subagent exit race'));
        await background.wait(taskId);
        await vi.waitFor(() => expect(enqueue.mock.calls.some(([request]) => request.kind === 'task_notification')).toBe(true));
        loop.cancel();
        await next();
      });
      try {
        const ended = ctx.untilTurnEnd();
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first prompt' }] });
        await ended;
        await vi.waitFor(() => expect(enqueue.mock.calls.filter(([request]) => request.kind === 'task_notification')).toHaveLength(2));
        await loop.settled();
        expect(notifiedCount(ctx)).toBe(0);
        expect(ctx.llmCalls).toHaveLength(1);
        const authorizedEnd = ctx.untilTurnEnd();
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Inspect the retained notification' }] });
        await authorizedEnd;
        await loop.settled();
        expect(notifiedCount(ctx)).toBe(1);
        expect(ctx.llmCalls).toHaveLength(2);
        expect(JSON.stringify(ctx.llmCalls.at(-1)!.history)).toContain('unconsumed subagent report');
        expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === taskId)).toHaveLength(1);
      } finally {
        await hook.dispose();
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it.each(['recover', 'fail'] as const)(
      'readmits an unconsumed subagent notification after a failed turn without re-firing delivered tasks (%s)',
      async (secondTurnOutcome) => {
        await ctx.get(IConfigService).set(LOOP_CONTROL_SECTION, { maxAttemptsPerStep: 1 });
        const firstCompletion = createControlledPromise<{ result: string }>();
        const secondCompletion = createControlledPromise<{ result: string }>();
        const firstId = background.registerTask(new SubagentTask(
          { agentId: 'agent-first', profileName: 'coder', completion: firstCompletion },
          'first subagent',
          new AbortController(),
        ));
        const secondId = background.registerTask(new SubagentTask(
          { agentId: 'agent-second', profileName: 'coder', completion: secondCompletion },
          'second subagent',
          new AbortController(),
        ));
        const requester = ctx.get(IAgentLLMRequesterService);
        const originalStart = requester.start.bind(requester);
        const enqueue = vi.spyOn(loop, 'enqueue');
        let callIndex = 0;
        const startSpy = vi.spyOn(requester, 'start').mockImplementation((options, onPart, signal) => {
          callIndex += 1;
          const started = originalStart(options, onPart, signal);
          if (callIndex !== 1) return started;
          void started.result.catch(() => {});
          return {
            ...started,
            result: (async () => {
              await ctx.get(IEventDispatcher).flush();
              expect(notifiedCount(ctx)).toBe(1);
              secondCompletion.resolve({ result: 'second subagent report during failed turn' });
              await background.wait(secondId);
              await vi.waitFor(() => {
                expect(enqueue.mock.calls.some(([r]) => r.kind === 'task_notification' && r.state === 'pending')).toBe(true);
              });
              return started.result;
            })(),
          };
        });
        try {
          ctx.mockNextProviderResponse({
            error: new ChatProviderError('Example first turn failure', 'provider.api_error'),
          });
          if (secondTurnOutcome === 'recover') {
            ctx.mockNextResponse({ type: 'text', text: 'handled second subagent after failed turn' });
          } else {
            ctx.mockNextProviderResponse({
              error: new ChatProviderError('Example second turn failure', 'provider.api_error'),
            });
          }
          firstCompletion.resolve({ result: 'first subagent report' });
          await background.wait(firstId);
          await vi.waitFor(() => {
            expect(notifiedCount(ctx)).toBe(2);
          }, { timeout: 3000 });
          await loop.settled();
          await new Promise((resolve) => setTimeout(resolve, 40));
          await loop.settled();

          expect(ctx.llmCalls).toHaveLength(2);
          expect(JSON.stringify(ctx.llmCalls[0]!.history)).toContain('first subagent report');
          expect(JSON.stringify(ctx.llmCalls[0]!.history)).not.toContain('second subagent report during failed turn');
          expect(JSON.stringify(ctx.llmCalls[1]!.history)).toContain('second subagent report during failed turn');
          expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === firstId)).toHaveLength(1);
          expect(ctx.context.get().filter((m) => m.origin?.kind === 'task' && m.origin.taskId === secondId)).toHaveLength(1);
          expect(loop.status().state).toBe('idle');
          expect(loop.status().hasPendingRequests).toBe(false);
          expect(loop.status().lastTurnResult).toBe(secondTurnOutcome === 'recover' ? 'completed' : 'failed');
        } finally {
          startSpy.mockRestore();
          firstCompletion.resolve({ result: 'cleanup' });
          secondCompletion.resolve({ result: 'cleanup' });
        }
      },
      PARALLEL_WORKER_CONTENTION_TIMEOUT_MS,
    );

    it('IDLE × N: a GROUP of bg agents completes — the first notification launches one turn, the rest fold in', async () => {
      ctx.mockNextResponse({ type: 'text', text: 'ack group 1' });
      ctx.mockNextResponse({ type: 'text', text: 'ack group 2' });
      ctx.mockNextResponse({ type: 'text', text: 'ack group 3' });
      const turnEnd = ctx.untilTurnEnd();
      const taskIds = [
        background.registerTask(agentTask(
          Promise.resolve({ result: 'bg #1 result' }),
          'group-1',
        )),
        background.registerTask(agentTask(
          Promise.resolve({ result: 'bg #2 result' }),
          'group-2',
        )),
        background.registerTask(agentTask(
          Promise.resolve({ result: 'bg #3 result' }),
          'group-3',
        )),
      ];

      for (const id of taskIds) {
        await background.wait(id);
      }

      await vi.waitFor(
        () => {
          expect(notifiedCount(ctx)).toBe(3);
        },
        { timeout: 2000 },
      );
      await turnEnd;
      await vi.waitFor(
        () => {
          expect(loop.status().state).toBe('idle');
          expect(loop.status().hasPendingRequests).toBe(false);
        },
        { timeout: 2000 },
      );

      const flatHistoryText = JSON.stringify(ctx.llmCalls.map((call) => call.history));
      for (const id of taskIds) {
        expect(flatHistoryText).toContain(id);
      }
      expect(flatHistoryText).toContain('group-1 completed.');
      expect(flatHistoryText).toContain('group-2 completed.');
      expect(flatHistoryText).toContain('group-3 completed.');
      expect(flatHistoryText).toContain('<output-file');
      expect(flatHistoryText).toContain('bg #1 result');
      expect(flatHistoryText).toContain('bg #2 result');
      expect(flatHistoryText).toContain('bg #3 result');
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('RACE: bg completion right after turn end launches its own turn', async () => {
      ctx.mockNextResponse({ type: 'text', text: 'first user-prompted ack' });
      await ctx.rpc.prompt({
        input: [{ type: 'text', text: 'hello main agent' }],
      });
      await ctx.untilTurnEnd();
      expect(ctx.llmCalls.length).toBe(1);

      ctx.mockNextResponse({ type: 'text', text: 'ack from bg notification' });
      const turnEnd = ctx.untilTurnEnd();
      const taskId = background.registerTask(agentTask(
        Promise.resolve({ result: 'post-turn bg result' }),
        'race-after-turn',
      ));
      await background.wait(taskId);
      await vi.waitFor(
        () => {
          expect(notifiedCount(ctx)).toBe(1);
        },
        { timeout: 2000 },
      );
      await turnEnd;

      expect(ctx.llmCalls.length).toBe(2);
      const lastCall = ctx.llmCalls.at(-1)!;
      const flatHistoryText = JSON.stringify(lastCall.history);
      expect(flatHistoryText).toContain('<notification');
      expect(flatHistoryText).toContain(taskId);
      expect(flatHistoryText).toContain('race-after-turn completed.');
      expect(flatHistoryText).toContain('<output-file');
      expect(flatHistoryText).toContain('post-turn bg result');
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
  });

  describe('kill ordering vs child loop unwind', () => {
    type GenerateFn = typeof kosongGenerate;

    function agentScopeHandle(ctx: TestAgentContext, id: string): IAgentScopeHandle {
      return {
        id,
        kind: LifecycleScope.Agent,
        accessor: { get: ctx.get.bind(ctx) },
        dispose: () => {},
      } as IAgentScopeHandle;
    }

    it('stop settles killed + notifies only after the child loop goes idle', async () => {
      let generateStarted!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        generateStarted = resolve;
      });
      const slowToCancelGenerate: GenerateFn = async (
        _chat,
        _systemPrompt,
        _tools,
        _history,
        _callbacks,
        options,
      ) => {
        const signal = options?.signal;
        signal?.throwIfAborted();
        generateStarted();
        await new Promise<never>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              setTimeout(() => {
                reject(signal.reason);
              }, 200);
            },
            { once: true },
          );
        });
        throw new Error('slowToCancelGenerate returned without being aborted');
      };

      const main = createTestAgent(taskServices());
      const child = createTestAgent({ generate: slowToCancelGenerate });
      try {
        const childHandle = agentScopeHandle(child, 'agent-child');
        const childLoop = child.get(IAgentLoopService);

        const controller = new AbortController();
        const run = await runAgentTurn(
          childHandle,
          { kind: 'prompt', prompt: 'do background work' },
          { signal: controller.signal },
        );
        const completion = run.completion.then((r) => ({ result: r.summary, usage: r.usage }));
        void completion.catch(() => {});

        await inFlight;
        expect(childLoop.status().state).toBe('running');

        const background = main.get(IAgentTaskService);
        const taskId = background.registerTask(
          new SubagentTask(
            { agentId: 'agent-child', profileName: 'coder', completion },
            'kill-order repro',
            controller,
          ),
          { detached: true, timeoutMs: 0 },
        );

        main.mockNextResponse({ type: 'text', text: 'ack from main agent' });
        const notificationTurnEnd = main.untilTurnEnd();

        const info = await background.stop(taskId, 'User initiated stop');
        expect(info?.status).toBe('killed');
        expect(childLoop.status().state).toBe('idle');

        await vi.waitFor(
          () => {
            expect(main.llmCalls.length).toBeGreaterThanOrEqual(1);
          },
          { timeout: 2000 },
        );
        const notified = JSON.stringify(main.llmCalls.at(-1)!.history);
        expect(notified).toContain('task.killed');
        expect(notified).toContain(taskId);
        expect(childLoop.status().state).toBe('idle');

        await notificationTurnEnd;
      } finally {
        await main.dispose();
        await child.dispose();
      }
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
  });

  describe('resumed notifications', () => {
    let sessionDir: string;
    let ctx: TestAgentContext;
    let background: TaskServiceTestManager;
    let loop: IAgentLoopService;

    beforeEach(async () => {
      sessionDir = await mkdtemp(join(tmpdir(), 'kimi-bg-resume-repro-'));
      const backgroundPersistence = createAgentTaskPersistence(sessionDir);
      await backgroundPersistence.writeTask({
        taskId: 'bash-prev0000',
        kind: 'process',
        command: 'echo previous',
        description: 'previous bash task',
        pid: 12345,
        startedAt: 1_700_000_000,
        endedAt: 1_700_000_005,
        exitCode: 0,
        status: 'completed',
      });
      await backgroundPersistence.appendTaskOutput('bash-prev0000', 'previous bash output');
      await backgroundPersistence.commitTerminalTask((await backgroundPersistence.readTask('bash-prev0000'))!);

      await backgroundPersistence.writeTask({
        taskId: 'agent-prev0000',
        kind: 'agent',
        description: 'previous agent task',
        startedAt: 1_700_000_000,
        endedAt: null,
        status: 'running',
      });

      ctx = createTestAgent(homeDirServices(sessionDir), taskServices());
      background = ctx.get(IAgentTaskService) as TaskServiceTestManager;
      loop = ctx.get(IAgentLoopService);
      const profile = ctx.get(IAgentProfileService);
      profile.update({ activeToolNames: [] });
    });

    afterEach(async () => {
      try {
        await ctx.expectResumeMatches();
      } finally {
        await ctx.dispose();
        await rm(sessionDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('RESUME: delivers a damaged receipt status once without injecting the untrusted log', async () => {
      const persistence = createAgentTaskPersistence(sessionDir);
      const taskId = 'agent-damaged1';
      await persistence.commitTerminalTask({
        taskId, kind: 'agent', agentId: 'child-damaged', description: 'damaged task',
        status: 'failed', stopReason: 'child failed', detached: true, startedAt: 20, endedAt: 21,
      }, 'trusted completion');
      await writeFile(join(sessionDir, TASK_TEST_AGENT_SCOPE, 'tasks', taskId, 'output.log'), 'malicious completion');
      await background.loadFromDisk();
      expect(background.getTask(taskId)).toMatchObject({ receipt: undefined, receiptVerification: 'invalid' });
      await background.reconcile();
      const notifications = ctx.context.get().filter((message) => message.origin?.kind === 'task' && message.origin.taskId === taskId);
      expect(notifications).toHaveLength(1);
      const text = notifications[0]!.content.map((part) => part.type === 'text' ? part.text : '').join('');
      expect(text).toContain('task.failed');
      expect(text).toContain('child failed');
      expect(text).toContain('AgentRun({ resume: "child-damaged" })');
      expect(text).toContain('Task receipt verification failed');
      expect(text).not.toContain('malicious completion');
      expect(text).not.toContain('<output-preview');
      expect(text).not.toContain('<output-file');
      await background.reconcile();
      expect(ctx.context.get().filter((message) => message.origin?.kind === 'task' && message.origin.taskId === taskId))
        .toHaveLength(1);
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('RESUME: shares the preview pool, retains failure facts and complete answers, and does not redeliver', async () => {
      const persistence = createAgentTaskPersistence(sessionDir);
      const output = 'x' + '中<&>🙂'.repeat(700);
      const answer = JSON.stringify({ answers: { choice: '保留完整回答🙂'.repeat(500) } });
      for (let i = 0; i < 5; i++) {
        const taskId = `agent-batch00${i}`;
        await persistence.writeTask({
          taskId, kind: 'agent', agentId: `child-${i}`, description: `restored-${i}`,
          startedAt: 10 + i, endedAt: 20 + i, status: i === 4 ? 'failed' : 'completed',
          stopReason: i === 4 ? '错误 <failure> & reason' : undefined,
        });
        await persistence.commitTerminalTask((await persistence.readTask(taskId))!, output);
      }
      await persistence.writeTask({
        taskId: 'question-batch000', kind: 'question', questionCount: 1, description: 'restored answer',
        startedAt: 30, endedAt: 31, status: 'completed',
      });
      await persistence.appendTaskOutput('question-batch000', answer);
      await persistence.commitTerminalTask((await persistence.readTask('question-batch000'))!);
      await persistence.writeTask({
        taskId: 'agent-nofile00', kind: 'agent', description: 'no receipt captured',
        startedAt: 32, endedAt: 33, status: 'failed', stopReason: 'no output exists',
      });
      await persistence.commitTerminalTask((await persistence.readTask('agent-nofile00'))!);
      await background.loadFromDisk();
      await background.reconcile();
      const notifications = ctx.context.get().filter((m) => m.origin?.kind === 'task');
      expect(notifications).toHaveLength(9);
      const texts = notifications.map((m) => m.content.map((p) => p.type === 'text' ? p.text : '').join(''));
      const ordinary = texts.filter((text) => !text.includes('question-batch000'));
      const bytes = ordinary.flatMap((text) => [...text.matchAll(/<output-preview bytes="(\d+)"/g)]).reduce((sum, match) => sum + Number(match[1]), 0);
      expect(bytes).toBeLessThanOrEqual(16_000);
      expect(bytes).toBeGreaterThan(10_000);
      expect(ordinary.join('')).not.toContain('Output preview omitted');
      expect(ordinary.join('')).not.toContain('\uFFFD');
      expect(ordinary.join('')).not.toContain('中<&>');
      for (let i = 0; i < 5; i++) {
        const text = texts.find((text) => text.includes(`agent-batch00${i}`))!;
        expect(text).toContain(`child-${i}`);
        expect(text).toContain('<output-file');
        expect(text).toContain('<output-preview bytes="');
        expect(text).toContain(i === 4 ? 'task.failed' : 'task.completed');
      }
      const failed = texts.find((text) => text.includes('agent-batch004'))!;
      expect(failed).toContain('错误 &lt;failure&gt; & reason');
      expect(failed).toContain('AgentRun({ resume: "child-4" })');
      const question = texts.find((text) => text.includes('question-batch000'))!;
      expect(question).toContain(answer);
      expect(question).toContain('Background question answered');
      const noFile = texts.find((text) => text.includes('agent-nofile00'))!;
      expect(noFile).toContain('no output exists');
      expect(noFile).not.toContain('<output-file');
      expect(ctx.llmCalls).toHaveLength(0);
      const before = notifiedCount(ctx);
      await background.reconcile();
      expect(notifiedCount(ctx)).toBe(before);
      expect(ctx.context.get().filter((m) => m.origin?.kind === 'task')).toHaveLength(9);
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('RESUME: terminal bg tasks discovered on reconcile are SILENTLY injected (no auto-turn)', async () => {

      const launchSpy = vi.spyOn(loop as unknown as { startTurn: () => unknown }, 'startTurn');

      await background.loadFromDisk();
      await background.reconcile();

      expect(background.getTask('agent-prev0000')?.status).toBe('lost');

      await vi.waitFor(() => {
        const flatContext = JSON.stringify(ctx.contextData());
        expect(flatContext).toContain('bash-prev0000');
        expect(flatContext).toContain('agent-prev0000');
      });

      expect(launchSpy).not.toHaveBeenCalled();
      expect(ctx.llmCalls.length).toBe(0);
      expect(loop.status().activeTurnId).toBeUndefined();

      const flatContext = JSON.stringify(ctx.contextData());
      expect(flatContext).toContain('<output-file');
      expect(flatContext).toContain('previous bash output');
      expect(flatContext).toContain('Exit code: 0. Duration: 5 ms.');
      expect(flatContext).toMatch(/task\.completed/);
      expect(flatContext).toMatch(/task\.lost/);
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
  });
});

describe('interrupted background subagent recovery', () => {
  let home: string;
  let ctx: TestAgentContext;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'background-subagent-restart-'));
    ctx = createTestAgent(homeDirServices(home), taskServices());
    ctx.mockNextResponse({ type: 'text', text: 'Waiting for the background child notification.' });
    await (await ctx.get(IAgentPromptService).enqueue({ message: {
      role: 'user', content: [{ type: 'text', text: 'Coordinate the background work.' }], toolCalls: [],
    } })).completion;
  });

  afterEach(async () => {
    await ctx.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  async function restart(options: { held?: boolean; archived?: boolean; ownerId?: string; task?: Partial<Extract<AgentTaskInfo, { kind: 'agent' }>> } = {}) {
    if (options.held) {
      await ctx.get(ISessionExecutionControl).pause({ operationId: 'pause-before-restart' });
      await vi.waitFor(async () => expect((await ctx.get(ISessionExecutionControl).read()).phase).toBe('paused'));
    }
    if (options.archived) await ctx.get(ISessionMetadata).setArchived(true);
    const records = await ctx.persistedWireRecords();
    const ownerId = options.ownerId ?? 'main';
    const session = ctx.get(ISessionContext);
    const agentScope = session.scope(`agents/${ownerId}`);
    const persistence = new AgentTaskPersistence(join(session.sessionDir, 'agents', ownerId), agentScope,
      ctx.get(IAtomicDocumentStore), ctx.get(IFileSystemStorageService));
    const task: Extract<AgentTaskInfo, { kind: 'agent' }> = {
      kind: 'agent', taskId: 'agent-restart0', agentId: 'child-interrupted',
      description: 'inspect existing work', collaborationTaskName: 'recovery_worker',
      executorId: 'native', executorProtocol: 'native', status: 'running',
      detached: true, ownerAgentId: ownerId, startedAt: 1, endedAt: null,
      ...options.task,
    };
    if (task.status === 'completed') await persistence.commitTerminalTask(task, 'Persisted child receipt.');
    else await persistence.writeTask(task);
    await ctx.dispose();
    ctx = createTestAgent(homeDirServices(home), taskServices(), agentService(IAgentScopeContext, makeAgentScopeContext({
      agentId: ownerId, agentScope, parentAgentId: options.ownerId === undefined ? undefined : 'main',
    })));
    ctx.mockNextResponse({ type: 'text', text: 'Inspect the interrupted child before resuming it.' });
    await ctx.restore(records);
    return ctx.get(IAgentTaskService) as TaskServiceTestManager;
  }

  it('wakes an idle restored parent once, persists delivery, and never runs the interrupted child', async () => {
    const tasks = await restart();
    await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
    await ctx.get(IAgentLoopService).settled();
    expect(ctx.llmCalls).toHaveLength(1);
    expect(tasks.getTask('agent-restart0')).toMatchObject({ status: 'lost', receiptVerification: 'verified' });
    const messages = ctx.context.get().filter(message => message.origin?.kind === 'task' && message.origin.taskId === 'agent-restart0');
    expect(messages).toHaveLength(1);
    const text = messages.flatMap(message => message.content).map(part => part.type === 'text' ? part.text : '').join('\n');
    expect(text).toContain('child-interrupted');
    expect(text).toContain('recovery_worker');
    expect(text).toContain('Interrupted when the host process restarted');
    expect(text).toContain('AgentRun({ resume: "child-interrupted" })');
    expect(text).not.toContain('external execution outcome is unconfirmed');
    expect(ctx.get(IAgentLifecycleService).list().map(handle => handle.id)).not.toContain('child-interrupted');
    await tasks.reconcile();
    expect(notifiedCount(ctx)).toBe(1);
    const records = await ctx.persistedWireRecords();
    await ctx.dispose();
    ctx = createTestAgent(homeDirServices(home), taskServices());
    await ctx.restore(records);
    await ctx.get(IAgentLoopService).settled();
    expect(ctx.llmCalls).toHaveLength(0);
    expect(notifiedCount(ctx)).toBe(0);
    expect(ctx.context.get().filter(message => message.origin?.kind === 'task' && message.origin.taskId === 'agent-restart0')).toHaveLength(1);
    expect(ctx.get(IAgentTaskService).getTask('agent-restart0')?.status).toBe('lost');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('holds recovery until execution is released, then delivers once', async () => {
    await restart({ held: true });
    expect(ctx.llmCalls).toHaveLength(0);
    expect(notifiedCount(ctx)).toBe(0);
    const control = ctx.get(ISessionExecutionControl);
    expect(control.isHeld()).toBe(true);
    await control.resume({ operationId: 'resume-after-restart', pauseOperationId: 'pause-before-restart' });
    await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
    await ctx.get(IAgentLoopService).settled();
    expect(ctx.llmCalls).toHaveLength(1);
    expect(ctx.get(IAgentTaskService).getTask('agent-restart0')?.status).toBe('lost');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('queues a lost grandchild for the parent-authorized child resume without starting an autonomous turn', async () => {
    const tasks = await restart({ ownerId: 'sub-parent', task: { agentId: 'grandchild-interrupted' } });
    const loop = ctx.get(IAgentLoopService);
    expect(tasks.getTask('agent-restart0')?.status).toBe('lost');
    expect(loop.status()).toMatchObject({ state: 'idle', hasPendingRequests: true });
    expect(ctx.llmCalls).toHaveLength(0);
    expect(notifiedCount(ctx)).toBe(0);
    const handle = await ctx.get(IAgentPromptService).enqueue({ message: {
      role: 'user', content: [{ type: 'text', text: 'Inspect the saved grandchild work and continue.' }], toolCalls: [],
    } });
    expect(await handle.completion).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 1 } });
    await loop.settled();
    expect(ctx.llmCalls).toHaveLength(1);
    expect(JSON.stringify(ctx.llmCalls[0]!.history)).toContain('grandchild-interrupted');
    expect(notifiedCount(ctx)).toBe(1);
    expect(loop.status().hasPendingRequests).toBe(false);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('passively restores a lost-subagent notification across undo without launching another turn', async () => {
    const tasks = await restart();
    const loop = ctx.get(IAgentLoopService);
    await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
    await loop.settled();
    const calls = ctx.llmCalls.length;
    ctx.mockNextResponse({ type: 'text', text: 'An undo must not start this response.' });
    await ctx.get(IAgentConversationUndoService).undo(1);
    await loop.settled();
    expect(ctx.llmCalls).toHaveLength(calls);
    expect(tasks.getTask('agent-restart0')?.status).toBe('lost');
    expect(loop.status()).toMatchObject({ state: 'idle', hasPendingRequests: false });
    expect(notifiedCount(ctx)).toBe(2);
    expect(ctx.context.get().filter(message => message.origin?.kind === 'task' && message.origin.taskId === 'agent-restart0')).toHaveLength(1);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('injects an undelivered lost-subagent notification into the first requested step without adding a second step', async () => {
    const tasks = ctx.get(IAgentTaskService) as TaskServiceTestManager;
    await createAgentTaskPersistence(home).commitTerminalTask({
      kind: 'agent', taskId: 'agent-step0001', agentId: 'child-interrupted',
      description: 'inspect saved work', executorId: 'native', status: 'lost',
      detached: true, ownerAgentId: 'main', startedAt: 1, endedAt: 2,
    });
    await tasks.loadFromDisk();
    const calls = ctx.llmCalls.length;
    ctx.mockNextResponse({ type: 'text', text: 'The saved interruption was included in this step.' });
    ctx.mockNextResponse({ type: 'text', text: 'There must not be a second step.' });
    const handle = await ctx.get(IAgentPromptService).enqueue({ message: {
      role: 'user', content: [{ type: 'text', text: 'Check the background task status.' }], toolCalls: [],
    } });
    expect(await handle.completion).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 1 } });
    await ctx.get(IAgentLoopService).settled();
    expect(ctx.llmCalls).toHaveLength(calls + 1);
    expect(JSON.stringify(ctx.llmCalls[calls]!.history)).toContain('agent-step0001');
    expect(notifiedCount(ctx)).toBe(1);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([
    { status: 'running', held: false },
    { status: 'completed', held: false },
    { status: 'running', held: true },
    { status: 'completed', held: true },
  ] as const)('does not pin archived $status results and delivers once after unarchive with held=$held', async ({ status, held }) => {
    const tasks = await restart({ archived: true, task: { status, endedAt: status === 'completed' ? 2 : null } });
    const loop = ctx.get(IAgentLoopService);
    const control = ctx.get(ISessionExecutionControl);
    const metadata = ctx.get(ISessionMetadata);
    expect(tasks.getTask('agent-restart0')).toMatchObject({ status: status === 'completed' ? 'completed' : 'lost', receiptVerification: 'verified' });
    expect(tasks.hasUnfinishedWork()).toBe(false);
    expect(ctx.get(ISessionActivityView).state().busy).toBe(false);
    expect(ctx.llmCalls).toHaveLength(0);
    expect(notifiedCount(ctx)).toBe(0);
    if (held) {
      await control.pause({ operationId: 'hold-unarchive' });
      await vi.waitFor(async () => expect((await control.read()).phase).toBe('paused'));
    }
    await metadata.setArchived(false);
    if (held) {
      expect(ctx.llmCalls).toHaveLength(0);
      expect(notifiedCount(ctx)).toBe(0);
      await control.resume({ operationId: 'release-unarchive', pauseOperationId: 'hold-unarchive' });
    }
    await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
    await loop.settled();
    expect(ctx.llmCalls).toHaveLength(1);
    expect(tasks.hasUnfinishedWork()).toBe(false);
    await metadata.setArchived(false);
    await tasks.reconcile();
    await loop.settled();
    expect(notifiedCount(ctx)).toBe(1);
    expect(ctx.llmCalls).toHaveLength(1);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it.each([
    { archived: true },
    { task: { ownerAgentId: 'another-parent' } },
    { task: { detached: false } },
    { archived: true, task: { status: 'completed' as const, endedAt: 2 } },
    { task: { terminalNotificationSuppressed: true } },
  ])('does not wake an archived parent or an unrelated, foreground, completed or suppressed task: %j', async (options) => {
    await restart(options);
    await ctx.get(IAgentLoopService).settled();
    expect(ctx.llmCalls).toHaveLength(0);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('clears stale terminalNotificationSuppressed when a ghost task is re-attached via registerTask', async () => {
    const records = await ctx.persistedWireRecords();
    const session = ctx.get(ISessionContext);
    const agentScope = session.scope('agents/main');
    const persistence = new AgentTaskPersistence(join(session.sessionDir, 'agents', 'main'), agentScope,
      ctx.get(IAtomicDocumentStore), ctx.get(IFileSystemStorageService));
    const taskId = 'agent-resumed1';
    await persistence.writeTask({
      kind: 'agent', taskId, agentId: 'child-resumed',
      description: 'resumed paused child', executorId: 'native', executorProtocol: 'native',
      status: 'running', detached: true, ownerAgentId: 'main', startedAt: 1, endedAt: null,
      terminalNotificationSuppressed: true,
    });
    await ctx.dispose();
    ctx = createTestAgent(homeDirServices(home), taskServices());
    await ctx.restore(records);
    const tasks = ctx.get(IAgentTaskService) as TaskServiceTestManager;
    await tasks.loadFromDisk();
    expect(tasks.getTask(taskId)?.terminalNotificationSuppressed).toBe(true);
    ctx.mockNextResponse({ type: 'text', text: 'Acknowledged resumed child.' });
    const completion = createControlledPromise<{ result: string }>();
    tasks.registerTask(new SubagentTask({
      agentId: 'child-resumed', profileName: 'coder', completion,
    }, 'resumed paused child', new AbortController()), { taskId, detached: true });
    expect(tasks.getTask(taskId)?.terminalNotificationSuppressed).toBeUndefined();
    expect(await tasks.findPausedAgentTask('child-resumed', 'agent-resumed2')).toBeUndefined();
    expect((await tasks.findPausedAgentTask('child-resumed', taskId))?.taskId).toBe(taskId);
    completion.resolve({ result: 'fresh resumed receipt' });
    await tasks.wait(taskId);
    await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
    await ctx.get(IAgentLoopService).settled();
    expect(JSON.stringify(ctx.contextData())).toContain('fresh resumed receipt');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not emit a duplicate task.terminated record when recordCompletedTask runs for an already-lost task', async () => {
    const tasks = await restart();
    await vi.waitFor(() => expect(notifiedCount(ctx)).toBe(1));
    await ctx.get(IAgentLoopService).settled();
    const before = (await ctx.persistedWireRecords()).filter(
      (record) => record.type === 'task.terminated' && (record['info'] as { taskId?: string })?.taskId === 'agent-restart0',
    );
    expect(before).toHaveLength(1);
    const existing = tasks.getTask('agent-restart0')!;
    await tasks.recordCompletedTask({ ...existing, status: 'completed', endedAt: 99 }, 'late output');
    const after = (await ctx.persistedWireRecords()).filter(
      (record) => record.type === 'task.terminated' && (record['info'] as { taskId?: string })?.taskId === 'agent-restart0',
    );
    expect(after).toHaveLength(1);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});
