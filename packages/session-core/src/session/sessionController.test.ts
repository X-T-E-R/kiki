import { createServer } from 'node:http';

import { describe, expect, it, vi } from 'vitest';

import type { MessageContent, PromptSubmitResult, SessionSnapshotResponse } from '@kiki/protocol';
import { sessionViewSignalSchema } from '@kiki/klient/contract/session/view';

import type {
  AgentTranscriptResponse,
  SessionTransport as KikiClient,
} from '../transport';
import { ApiError, API_CODES, isDefiniteSessionAbsenceMessage, isSessionLockedError } from '../transport';
import { readDraft, readComposerState, resetDraftMemoryForTests, resetComposerMemoryForTests, writeDraft, subscribeDraftAppends, restorePromptToDraft } from '../composer/drafts';
import { buildPromptContent } from '../composer/attachments';
import { resolveSelectedEffort } from '../settings/agentSettings';
import { resolveEffectiveModel } from '../settings/settings';
import type { SessionEventFrame } from '../wire';
import type { AgentTranscriptSnapshot, TranscriptEvent, TranscriptTurn } from '@kiki/transcript';

import { assertSessionWritable, markInteractiveInputActive, resetInteractiveInputActive, RESYNC_PAUSED_ERROR, SessionController } from './sessionController';
import { effectiveSubagentStatus } from './grouping';
import { mergeSessionQueueRows, resolveModelSwitchQueueIndex } from './modelSwitchQueue';
import { turnContentOps } from './transcript/content';
import { buildFloorEntries, queuedPromptPreviews, type Block, type SubagentBlock, type ToolBlock, type UserBlock } from './transcript';
import { appendOps, ASSISTANT_FRAME_ID, CHILD_AGENT_ID, emptySnapshot, FIXED_AT, opsEvent, resetEvent, spawnChildOps, userTurnSnapshot } from './__fixtures__/canonicalTranscript';
import {
  TEST_SESSION as session,
  asTranscriptEvent,
  deferred,
  deliverFrame,
  deliverResync,
  eventFrame as frame,
  fakeView,
  makeStep,
  makeTurn,
  manualScheduler,
  snapshotResponse as snapshot,
  subagentTask,
  textFrame,
  toolFrame,
  transcriptPage,
  waitFor,
} from './__fixtures__/sessionTestBuilders';

import type { SessionViewFacade, SessionViewSignal } from '@kiki/klient/session-view';
import { createSessionViewFacade } from '@kiki/klient/core/facade/session-view';
import type { SessionViewChannel } from '@kiki/klient/core/channel';

function fakeAnimationFrames() {
  const pending = new Map<number, FrameRequestCallback>();
  let nextHandle = 1;
  const request = vi.fn((callback: FrameRequestCallback) => {
    const handle = nextHandle;
    nextHandle += 1;
    pending.set(handle, callback);
    return handle;
  });
  const cancel = vi.fn((handle: number) => {
    pending.delete(handle);
  });
  return {
    request,
    cancel,
    pending: () => pending.size,
    flushOne() {
      const entry = pending.entries().next().value;
      if (entry === undefined) return;
      pending.delete(entry[0]);
      entry[1](performance.now());
    },
  };
}

it('publishes resumed model and effort facts to the child state and subscribed forest without a new phase', async () => {
  const client = { snapshot: vi.fn(async () => snapshot({ subagents: [{
    id: CHILD_AGENT_ID, agent_id: CHILD_AGENT_ID, session_id: 'session_test', kind: 'subagent',
    description: 'worker', status: 'running', activity_status: 'running', status_source: 'runtime',
    model: 'example/old', thinking_effort: 'high', live: true, parent_agent_id: 'main',
  }] })) };
  const { scheduler, flushAll } = manualScheduler();
  const controller = new SessionController(client as unknown as KikiClient, fakeView(client, {}), 'session_test', { scheduler });
  try {
    await controller.open();
    controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
    controller.handleTranscript(opsEvent('main', spawnChildOps(), 2));
    controller.handleTranscript(resetEvent(CHILD_AGENT_ID, emptySnapshot({
      meta: { agent: { model: 'example/old', thinkingEffort: 'high', phase: { kind: 'idle' } } },
    }), 1));
    controller.flushFrames();
    flushAll();
    const observed: string[] = [];
    const unsubscribe = controller.subscribe(() => {
      const node = controller.getForest()?.byId[CHILD_AGENT_ID];
      observed.push(`${node?.model}:${node?.thinkingEffort}`);
    });
    const before = controller.getState();
    controller.handleTranscript(opsEvent(CHILD_AGENT_ID, [{
      op: 'meta.merge', meta: { agent: { model: 'example/new', thinkingEffort: 'xhigh' } },
    }], 2));
    controller.flushFrames();
    flushAll();
    expect(controller.getAgentState(CHILD_AGENT_ID)).toMatchObject({ model: 'example/new', thinkingEffort: 'xhigh' });
    expect(observed).toContain('example/new:xhigh');
    // A store snapshot keyed on the session view must see the change too.
    expect(controller.getState()).not.toBe(before);
    expect(controller.getState().version).toBeGreaterThan(before.version);
    const retained = controller.getForest();
    controller.handleTranscript(opsEvent(CHILD_AGENT_ID, [{
      op: 'meta.merge', meta: { agent: { thinkingEffort: 'low' } },
    }], 3));
    controller.flushFrames();
    flushAll();
    expect(controller.getForest()).not.toBe(retained);
    expect(observed).toContain('example/new:low');
    unsubscribe();
  } finally { controller.close(); }
});

it('keeps main live model switch (carbon->neon xhigh) across stale handleSessionRecord polls and refreshes session while idle', async () => {
  const staleCarbonSession = {
    ...session,
    updated_at: '2026-12-02T13:00:00.000Z',
    agent_config: { model: 'axon-message/gemini-4-carbon' },
  };
  const refreshedNeonSession = {
    ...staleCarbonSession,
    agent_config: { model: 'axon-message/gemini-4-neon' },
  };
  const getSession = vi.fn(async () => refreshedNeonSession);
  const client = {
    snapshot: vi.fn(async () => snapshot({ session: staleCarbonSession })),
    getSession,
  };
  const { scheduler, flushAll } = manualScheduler();
  const controller = new SessionController(client as unknown as KikiClient, fakeView(client, {}), 'session_test', { scheduler });
  try {
    await controller.open();
    controller.handleTranscript(resetEvent('main', emptySnapshot({
      meta: { agent: { model: 'axon-message/gemini-4-carbon', thinkingEffort: 'high', phase: { kind: 'idle' } } },
    }), 1));
    controller.flushFrames();
    flushAll();
    expect(controller.getState()).toMatchObject({ model: 'axon-message/gemini-4-carbon', thinkingEffort: 'high' });
    getSession.mockClear();

    // Idle fresh model switch commits neon + xhigh via transcript meta.merge.
    controller.handleTranscript(opsEvent('main', [{
      op: 'meta.merge', meta: { agent: { model: 'axon-message/gemini-4-neon', thinkingEffort: 'xhigh' } },
    }], 2));
    controller.flushFrames();
    flushAll();
    expect(controller.getState()).toMatchObject({ model: 'axon-message/gemini-4-neon', thinkingEffort: 'xhigh' });
    expect(controller.getState().session?.agent_config.model).toBe('axon-message/gemini-4-neon');
    expect(getSession).toHaveBeenCalledWith('session_test');

    // A stale sidebar/list poll carrying pre-switch carbon with the same updated_at MUST NOT roll back model to carbon.
    controller.handleSessionRecord({ ...staleCarbonSession, title: 'Updated sidebar title' });
    expect(controller.getState()).toMatchObject({ model: 'axon-message/gemini-4-neon', thinkingEffort: 'xhigh' });
    expect(controller.getState().session?.agent_config.model).toBe('axon-message/gemini-4-neon');
    expect(controller.getState().session?.title).toBe('Updated sidebar title');
  } finally { controller.close(); }
});

function visibilityDocument(initial: 'hidden' | 'visible') {
  const target = new EventTarget() as EventTarget & { readonly visibilityState: string };
  let visibilityState = initial;
  Object.defineProperty(target, 'visibilityState', {
    get: () => visibilityState,
  });
  return {
    target,
    set(next: 'hidden' | 'visible') {
      visibilityState = next;
      target.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

interface Harness {
  controller: SessionController;
  client: {
    snapshot: ReturnType<typeof vi.fn>;
    listPrompts: ReturnType<typeof vi.fn>;
    listMessages: ReturnType<typeof vi.fn>;
    submitPrompt: ReturnType<typeof vi.fn>;
    listDurableIngress?: ReturnType<typeof vi.fn>;
    getDurableIngress?: ReturnType<typeof vi.fn>;
    replacePrompt: ReturnType<typeof vi.fn>;
    abortPrompt: ReturnType<typeof vi.fn>;
    movePrompt: ReturnType<typeof vi.fn>;
    steerPrompt: ReturnType<typeof vi.fn>;
    editMessage: ReturnType<typeof vi.fn>;
    regenerateMessage: ReturnType<typeof vi.fn>;
    forkSession: ReturnType<typeof vi.fn>;
    getTranscriptOps: ReturnType<typeof vi.fn>;
    getAgentTranscript: ReturnType<typeof vi.fn>;
  };
  socket: { subscribe: ReturnType<typeof vi.fn>; updateCursor: ReturnType<typeof vi.fn> };
  flushAll: () => void;
  /** Count of main-store publications after subscription. */
  mainPublishes: () => number;
}

async function openController(options: { defaultScheduler?: boolean; persistenceHint?: 'temporary' | 'saved' | 'unknown' } = {}): Promise<Harness> {
  const client = {
    snapshot: vi.fn(async () => snapshot()),
    listPrompts: vi.fn(async () => ({ active: null, queued: [] })),
    listTasks: vi.fn(async () => ({ items: [] })),
    getSessionGoal: vi.fn(async () => null),
    listMessages: vi.fn(async () => ({ items: [], has_more: false })),
    submitPrompt: vi.fn(),
    replacePrompt: vi.fn(),
    abortPrompt: vi.fn(async () => ({ aborted: true, at_seq: 1 })),
    movePrompt: vi.fn(async (_sessionId: string, promptId: string, body: { target_index: number }) => ({
      moved: true as const,
      prompt_id: promptId,
      target_index: body.target_index,
      queued_prompt_ids: [],
    })),
    steerPrompt: vi.fn(async () => ({ steered: true as const, prompt_ids: [] as string[] })),
    editMessage: vi.fn(async () => ({
      prompt_id: 'p-edit',
      user_message_id: 'm-edit',
      status: 'running',
      content: [],
      created_at: '2026-01-01T00:00:02.000Z',
    })),
    regenerateMessage: vi.fn(async () => ({
      prompt_id: 'p-regen',
      user_message_id: 'm-user',
      status: 'running',
      content: [],
      created_at: '2026-01-01T00:00:02.000Z',
    })),
    forkSession: vi.fn(async () => ({ ...session, id: 'session_fork' })),
    getTranscriptOps: vi.fn(async () => ({
      session_id: 'session_test',
      agent_id: 'main',
      epoch: 'epoch-1',
      batches: [],
      through_seq: 0,
      complete: true,
    })),
    getAgentTranscript: vi.fn(async () => ({
      agent_id: 'main',
      items: [],
      has_more: false,
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
    })),
  };
  const socket = {
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    updateCursor: vi.fn(),
    abort: vi.fn(),
    setTranscriptGrades: vi.fn(),
    restartGeneration: vi.fn(),
    updateTranscriptSince: vi.fn(),
    clearTranscriptSince: vi.fn(),
  };
  const { scheduler, flushAll } = manualScheduler();
  const controller = new SessionController(
    client as unknown as KikiClient,
    fakeView(client, socket),
    'session_test',
    options.defaultScheduler === true
      ? { persistenceHint: options.persistenceHint ?? 'saved' }
      : { scheduler, persistenceHint: options.persistenceHint ?? 'saved' },
  );
  let publishes = 0;
  controller.subscribe(() => {
    publishes += 1;
  });
  await controller.open();
  const opened = publishes;
  return {
    controller,
    client,
    socket,
    flushAll,
    mainPublishes: () => publishes - opened,
  };
}

describe('assertSessionWritable', () => {
  it('throws the shared paused error while resyncing or after a failed resync', () => {
    expect(() => assertSessionWritable({ resyncing: true, resyncFailed: false })).toThrow(
      RESYNC_PAUSED_ERROR,
    );
    expect(() => assertSessionWritable({ resyncing: false, resyncFailed: true })).toThrow(
      RESYNC_PAUSED_ERROR,
    );
    expect(() => assertSessionWritable({ resyncing: false, resyncFailed: false })).not.toThrow();
  });
});


describe('SessionController prompt runtime projection', () => {
  const receipt = (promptId: string, text: string, overrides: Record<string, unknown> = {}) => ({
    prompt_id: promptId, user_message_id: `${promptId}-message`, status: 'queued' as const,
    content: [{ type: 'text' as const, text }], created_at: '2026-01-01T00:00:02.000Z', ...overrides,
  });

  it.each([true, false, undefined])('preserves GUI plan selections: %s', async (enabled) => {
    const { controller, client } = await openController();
    client.submitPrompt.mockResolvedValue(receipt('runtime-projection', 'follow-up', { user_message_id: 'runtime-message' }));
    await controller.sendPrompt({ text: 'follow-up', permissionMode: 'manual',
      planMode: enabled, goalObjective: 'same objective' });
    expect(client.submitPrompt).toHaveBeenCalledWith('session_test', expect.objectContaining({
      admission: 'durable', plan_mode: enabled, goal_objective: 'same objective',
    }));
    controller.close();
  });

  it('defaults an unclassified controller to non-persistent legacy send', async () => {
    const client = { submitPrompt: vi.fn(async () => receipt('unknown-default', 'unknown default', { status: 'running' })) };
    const controller = new SessionController(client as unknown as KikiClient, fakeView(client, {}), 'session_default_unknown');
    await controller.sendPrompt({ text: 'unknown default' });
    expect(client.submitPrompt).toHaveBeenLastCalledWith('session_default_unknown', expect.objectContaining({ admission: undefined }));
    controller.close();
  });

  it('keeps unknown identity ordinary sends off durable admission and disk backup', async () => {
    const { controller, client } = await openController({ persistenceHint: 'unknown' });
    client.listDurableIngress = vi.fn();
    await controller.refreshDurableIngress();
    expect(client.listDurableIngress).not.toHaveBeenCalled();
    client.submitPrompt.mockResolvedValue(receipt('unknown-prompt', 'unknown'));
    await controller.sendPrompt({ text: 'unknown' });
    expect(client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ admission: undefined }));
    controller.close();
  });

  it('does not let an unknown hint downgrade confirmed saved or temporary modes', async () => {
    const saved = await openController({ persistenceHint: 'saved' });
    saved.controller.setPersistenceHint('unknown');
    saved.client.submitPrompt.mockResolvedValue(receipt('saved-mode', 'saved mode', { status: 'running' }));
    await saved.controller.sendPrompt({ text: 'saved mode' });
    expect(saved.client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ admission: 'durable' }));
    saved.controller.close();
    const temporary = await openController({ persistenceHint: 'temporary' });
    temporary.controller.setPersistenceHint('unknown');
    temporary.client.submitPrompt.mockResolvedValue(receipt('temp-mode', 'temp mode', { status: 'running' }));
    await temporary.controller.sendPrompt({ text: 'temp mode' });
    expect(temporary.client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ admission: undefined }));
    temporary.controller.close();
  });

  it('keeps temporary ordinary and send-now submissions off durable admission and disk backup', async () => {
    const { controller, client } = await openController({ persistenceHint: 'temporary' });
    client.listDurableIngress = vi.fn();
    await controller.refreshDurableIngress();
    expect(client.listDurableIngress).not.toHaveBeenCalled();
    client.submitPrompt.mockResolvedValue(receipt('temporary-prompt', 'temporary'));
    await controller.sendPrompt({ text: 'temporary' });
    expect(client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ admission: undefined }));
    client.submitPrompt.mockResolvedValue(receipt('temporary-now', 'temporary now', { status: 'running', created_at: '2026-01-01T00:00:03.000Z' }));
    await expect(controller.sendPromptNow({ text: 'temporary now' })).resolves.toMatchObject({ promptId: 'temporary-now', outcome: 'started' });
    expect(client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ admission: undefined }));
    controller.close();
  });

  it('switches a temporary session to durable submission after asynchronous save promotes it', async () => {
    const { controller, client } = await openController({ persistenceHint: 'temporary' });
    client.submitPrompt.mockResolvedValue(receipt('before-save', 'before save'));
    await controller.sendPrompt({ text: 'before save' });
    expect(client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ admission: undefined }));

    controller.handleSignal({
      type: 'sessionCursorAdvanced',
      cursor: { seq: 12, epoch: 'epoch-1' },
      generation: 0,
      ephemeral: false,
      ephemeralSavePending: false,
      ephemeralSaveError: null,
    });
    client.submitPrompt.mockResolvedValue(receipt('after-save', 'after save'));
    await controller.sendPrompt({ text: 'after save' });
    expect(client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ admission: 'durable' }));
    controller.close();
  });

  it.each(['restoring', 'held'] as const)('does not steer a durable send-now receipt retained in %s ingress', async (admission) => {
    const { controller, client } = await openController({ persistenceHint: 'saved' });
    client.submitPrompt.mockResolvedValue(receipt(`retained-${admission}`, admission, { admission }));
    const result = await controller.sendPromptNow({ text: admission });
    expect(result).toMatchObject({ promptId: `retained-${admission}`, outcome: admission });
    expect(client.steerPrompt).not.toHaveBeenCalled();
    controller.close();
  });

  it.each(['failed', 'cancelled'] as const)('does not ack or steer a durable send-now %s receipt', async (admission) => {
    const { controller, client } = await openController({ persistenceHint: 'saved' });
    client.submitPrompt.mockResolvedValue(receipt(`rejected-${admission}`, admission, { admission }));
    const acknowledged = vi.fn();
    const result = await controller.sendPromptNow({ text: admission, onAcknowledged: acknowledged });
    expect(result).toMatchObject({ promptId: `rejected-${admission}`, outcome: admission });
    expect(acknowledged).not.toHaveBeenCalled();
    expect(client.steerPrompt).not.toHaveBeenCalled();
    controller.close();
  });

  it('reconciles every durable ingress page without treating restoring as execution', async () => {
    const { controller, client } = await openController();
    controller.setEphemeralHint(false);
    const item = (promptId: string, admission: 'restoring' | 'admitted') => ({
      prompt_id: promptId,
      user_message_id: `${promptId}-message`,
      status: 'queued' as const,
      content: [{ type: 'text' as const, text: promptId }],
      created_at: '2026-01-01T00:00:02.000Z',
      admission,
    });
    client.listDurableIngress = vi.fn()
      .mockResolvedValueOnce({ active: null, queued: [], ingress: [item('p-one', 'restoring')], ingress_next_cursor: 'page-2' })
      .mockResolvedValueOnce({ active: null, queued: [], ingress: [item('p-two', 'admitted')] });
    await controller.refreshDurableIngress();
    expect(client.listDurableIngress).toHaveBeenNthCalledWith(1, 'session_test', { cursor: undefined });
    expect(client.listDurableIngress).toHaveBeenNthCalledWith(2, 'session_test', { cursor: 'page-2' });
    expect(controller.getDurableIngress().map((entry) => [entry.prompt_id, entry.admission])).toEqual([
      ['p-one', 'restoring'], ['p-two', 'admitted'],
    ]);
    controller.close();
  });

  it('publishes point-read restore phase, elapsed and queue-position changes without a transcript refresh', async () => {
    const { controller, client } = await openController();
    const receipt = { prompt_id: 'restoring-prompt', user_message_id: 'restoring-prompt', status: 'queued' as const,
      content: [{ type: 'text' as const, text: 'saved message' }], created_at: '2026-01-01T00:00:02.000Z', admission: 'restoring' as const,
      restore_progress: { phase: 'restore_queue', started_at: '2026-01-01T00:00:02.000Z', elapsed_ms: 1000, queue_position: 2 } };
    client.getDurableIngress = vi.fn().mockResolvedValueOnce(receipt).mockResolvedValueOnce({ ...receipt,
      restore_progress: { ...receipt.restore_progress, elapsed_ms: 2000, queue_position: 1 } });
    await controller.refreshDurablePrompt(receipt.prompt_id);
    expect(controller.getDurableIngress()[0]?.restore_progress).toMatchObject({ queue_position: 2 });
    await controller.refreshDurablePrompt(receipt.prompt_id);
    expect(controller.getState().durableIngress?.[0]?.restore_progress).toMatchObject({ queue_position: 1, elapsed_ms: 2000 });
    expect(client.getDurableIngress).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('stops durable ingress pagination after suspension and ignores the late first page', async () => {
    const { controller, client, mainPublishes } = await openController({ persistenceHint: 'saved' });
    const firstPage = deferred<Awaited<ReturnType<NonNullable<KikiClient['listDurableIngress']>>>>();
    client.listDurableIngress = vi.fn().mockReturnValueOnce(firstPage.promise).mockResolvedValue({ active: null, queued: [], ingress: [] });
    const refresh = controller.refreshDurableIngress();
    expect(client.listDurableIngress).toHaveBeenCalledTimes(1);
    const publishesBeforeSuspend = mainPublishes();
    controller.suspend();
    firstPage.resolve({ active: null, queued: [], ingress: [], ingress_next_cursor: 'page-2' });
    await refresh;
    expect(client.listDurableIngress).toHaveBeenCalledTimes(1);
    expect(controller.getDurableIngress()).toEqual([]);
    expect(mainPublishes()).toBe(publishesBeforeSuspend);
    controller.close();
  });

  it('keeps a restoring durable receipt in ingress instead of projecting it as an execution queue row', async () => {
    const { controller, client } = await openController();
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'restoring-prompt', user_message_id: 'restoring-message', status: 'queued',
      content: [{ type: 'text', text: 'restore me' }], created_at: '2026-01-01T00:00:02.000Z', admission: 'restoring',
    });
    const result = await controller.sendPrompt({ text: 'restore me' });
    expect(client.submitPrompt).toHaveBeenCalledWith('session_test', expect.objectContaining({ admission: 'durable', content: [{ type: 'text', text: 'restore me' }] }));
    expect(controller.getDurableIngress()).toEqual([expect.objectContaining({ prompt_id: 'restoring-prompt', admission: 'restoring' })]);
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.promptId === 'restoring-prompt')).toBe(false);
    controller.close();
  });

  it('stamps non-main agent_id onto durableIngress items and preserves them across main ingress refreshes', async () => {
    const { controller, client } = await openController({ persistenceHint: 'saved' });
    client.submitPrompt.mockResolvedValueOnce({
      prompt_id: 'child-restore-1', user_message_id: 'child-restore-1', status: 'queued',
      content: [{ type: 'text', text: 'wake cold branch' }], created_at: '2026-01-01T00:00:00.000Z', admission: 'restoring',
    });
    client.listDurableIngress = vi.fn().mockResolvedValueOnce({
      active: null,
      queued: [],
      ingress: [{
        prompt_id: 'main-restore-1', user_message_id: 'main-restore-1', status: 'queued',
        content: [{ type: 'text', text: 'wake main' }], created_at: '2026-01-01T00:00:01.000Z', admission: 'restoring',
      }],
    });
    await controller.sendPromptNow({
      agentId: 'agent-7',
      promptId: 'child-restore-1',
      text: 'wake cold branch',
    });
    expect(controller.getDurableIngress()).toEqual([
      expect.objectContaining({ prompt_id: 'child-restore-1', agent_id: 'agent-7', admission: 'restoring' }),
    ]);
    await controller.refreshDurableIngress();
    expect(controller.getDurableIngress().map((entry) => [entry.prompt_id, entry.agent_id])).toEqual([
      ['child-restore-1', 'agent-7'],
      ['main-restore-1', undefined],
    ]);
    // Updating a second child prompt must not misattribute main's existing
    // `agent_id: undefined` durable ingress record to the child agent.
    client.submitPrompt.mockResolvedValueOnce({
      prompt_id: 'child-restore-2', user_message_id: 'child-restore-2', status: 'queued',
      content: [{ type: 'text', text: 'second child wake' }], created_at: '2026-01-01T00:00:02.000Z', admission: 'restoring',
    });
    await controller.sendPromptNow({
      agentId: 'agent-7',
      promptId: 'child-restore-2',
      text: 'second child wake',
    });
    expect(controller.getDurableIngress().map((entry) => [entry.prompt_id, entry.agent_id])).toEqual([
      ['child-restore-1', 'agent-7'],
      ['main-restore-1', undefined],
      ['child-restore-2', 'agent-7'],
    ]);
    controller.close();
  });

  it('polls child durable ingress to admission after resumeDurableIngress returns restoring', async () => {
    vi.useFakeTimers();
    try {
      const { controller, client } = await openController({ persistenceHint: 'saved' });
      const restoring = {
        prompt_id: 'child-retry-1',
        user_message_id: 'child-retry-1',
        status: 'queued' as const,
        content: [{ type: 'text' as const, text: 'retry cold branch' }],
        created_at: '2026-01-01T00:00:00.000Z',
        admission: 'restoring' as const,
      };
      const admitted = {
        ...restoring,
        admission: 'admitted' as const,
        status: 'running' as const,
      };
      const clientWithResume = client as typeof client & { resumeDurableIngress?: ReturnType<typeof vi.fn> };
      clientWithResume.resumeDurableIngress = vi.fn().mockResolvedValueOnce(restoring);
      client.getDurableIngress = vi.fn().mockResolvedValueOnce(admitted);

      await controller.resumeDurableIngress(
        'child-retry-1',
        { content: [{ type: 'text', text: 'retry cold branch' }], agent_id: 'branch-1' },
        'branch-1',
      );
      expect(controller.getDurableIngress()).toEqual([
        expect.objectContaining({ prompt_id: 'child-retry-1', agent_id: 'branch-1', admission: 'restoring' }),
      ]);

      await vi.advanceTimersByTimeAsync(550);
      expect(client.getDurableIngress).toHaveBeenCalledWith('session_test', 'child-retry-1', 'branch-1');
      expect(controller.getDurableIngress()).toEqual([
        expect.objectContaining({ prompt_id: 'child-retry-1', agent_id: 'branch-1', admission: 'admitted' }),
      ]);
      controller.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes durable ingress on idle websocket reconnect without active dropped agents', async () => {
    const { controller, client } = await openController({ persistenceHint: 'saved' });
    client.listDurableIngress = vi.fn().mockResolvedValue({
      active: null,
      queued: [],
      ingress: [{
        prompt_id: 'post-drop-1',
        user_message_id: 'post-drop-1',
        status: 'queued',
        content: [{ type: 'text', text: 'held during disconnect' }],
        created_at: '2026-01-01T00:00:05.000Z',
        admission: 'held',
      }],
    });
    const cursor = controller.getState().cursor;
    controller.handleSignal({ type: 'status', status: 'connecting', generation: 1 });
    controller.handleSignal({ type: 'ready', currentSessionCursor: cursor, reconnected: true, generation: 1 });
    await vi.waitFor(() => expect(client.listDurableIngress).toHaveBeenCalledTimes(1));
    expect(controller.getDurableIngress()).toEqual([
      expect.objectContaining({ prompt_id: 'post-drop-1', admission: 'held' }),
    ]);
    controller.close();
  });
});

describe('SessionController pipeline', () => {
  it('keeps the shell snapshot separate from transcript readiness before sending', async () => {
    const client = {
      snapshot: vi.fn(async () => snapshot()),
      submitPrompt: vi.fn(async () => ({
        prompt_id: 'p-ready', user_message_id: 'm-ready', status: 'running' as const,
        content: [{ type: 'text' as const, text: 'ready' }], created_at: '2026-01-01T00:00:02.000Z',
      })),
    };
    const controller = new SessionController(
      client as unknown as KikiClient,
      fakeView(client, {}),
      'session_test',
    );

    await controller.open();
    expect(controller.getState()).toMatchObject({ loaded: true, transcriptReady: false });

    controller.handleTranscript(resetEvent('main', emptySnapshot(), 11));
    controller.flushFrames();
    expect(controller.getState().transcriptReady).toBe(true);

    await controller.sendPrompt({ text: 'ready' });
    expect(client.submitPrompt).toHaveBeenCalledExactlyOnceWith('session_test', expect.objectContaining({
      content: [{ type: 'text', text: 'ready' }],
    }));

    await controller.resync();
    expect(controller.getState().transcriptReady).toBe(false);
    controller.handleTranscript(resetEvent('main', emptySnapshot(), 12));
    controller.flushFrames();
    expect(controller.getState().transcriptReady).toBe(true);
    controller.close();
  });

  it('records serialized HTTP operation phases before and after the lease gate', async () => {
    type Stage = { readonly name: string; readonly at: number };
    type Result = { readonly stages: readonly Stage[]; readonly requests: Readonly<Record<string, number>> };
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    const run = async (preflightBeforeOpen: boolean): Promise<Result> => {
      const stages: Stage[] = [];
      const requests: Record<string, number> = {};
      let operationTail = Promise.resolve();
      const mark = (name: string) => { stages.push({ name, at: performance.now() }); };
      const count = (path: string) => { requests[path] = (requests[path] ?? 0) + 1; };
      const respond = (response: import('node:http').ServerResponse, body: unknown) => {
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(body));
      };
      const operate = async (name: string, work: () => Promise<void>): Promise<void> => {
        const previous = operationTail;
        let release!: () => void;
        operationTail = new Promise<void>((resolve) => { release = resolve; });
        await previous;
        mark(`${name}:start`);
        try { await work(); }
        finally { mark(`${name}:end`); release(); }
      };
      const server = createServer((request, response) => {
        const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
        count(path);
        request.resume();
        if (path === '/snapshot') {
          void operate('snapshot', async () => { await delay(2); respond(response, snapshot()); });
          return;
        }
        if (path === '/auto-compact') {
          void operate('preflight', async () => { await delay(40); respond(response, { tokens: 80 }); });
          return;
        }
        if (path === '/prompt') {
          void operate('prompt', async () => {
            await delay(2);
            respond(response, {
              prompt_id: 'http-prompt', user_message_id: 'http-message', status: 'running',
              content: [{ type: 'text', text: 'http send' }], created_at: '2026-01-01T00:00:02.000Z',
            });
          });
          return;
        }
        response.statusCode = 404;
        response.end();
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('HTTP harness did not bind a port');
      const endpoint = `http://127.0.0.1:${address.port}`;
      const requestJson = async (path: string, init: RequestInit = {}): Promise<unknown> => {
        const response = await fetch(`${endpoint}${path}`, init);
        if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
        return response.json();
      };
      const scheduled: (() => void)[] = [];
      const view = {
        snapshot: async ({ signal }: { signal?: AbortSignal } = {}) =>
          await requestJson('/snapshot', { signal }) as SessionSnapshotResponse,
        transcript: {
          page: async () => { throw new Error('history page is not part of this fixture'); },
          catchUp: async () => { throw new Error('catch-up is not part of this fixture'); },
        },
        subscribe: (_input: unknown, onSignal: Parameters<SessionViewFacade['subscribe']>[1]) => {
          let closed = false;
          queueMicrotask(() => {
            if (closed) return;
            onSignal({ type: 'transcript', event: resetEvent('main', emptySnapshot(), 11), generation: 0 });
            onSignal({ type: 'ready', currentSessionCursor: { seq: 10, epoch: 'epoch-1' }, reconnected: false, generation: 0 });
          });
          return {
            updateSessionCursor: () => {}, setTranscriptGrades: () => {}, updateTranscriptCursor: () => {},
            restart: () => {}, nudge: () => {}, close: () => { closed = true; },
          };
        },
      } as unknown as SessionViewFacade;
      const transport = {
        submitPrompt: (_sessionId: string, body: unknown) => requestJson('/prompt', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }),
      } as unknown as KikiClient;
      const controller = new SessionController(transport, view, 'session_test', {
        scheduler: {
          schedule: (callback) => { scheduled.push(callback); return callback; },
          cancel: (handle) => {
            const index = scheduled.indexOf(handle as () => void);
            if (index >= 0) scheduled.splice(index, 1);
          },
        },
      });
      const drain = () => { while (scheduled.length > 0) scheduled.shift()!(); controller.flushFrames(); };
      try {
        const started = performance.now();
        mark('scenario:start');
        let preflight: Promise<unknown> | undefined;
        if (preflightBeforeOpen) {
          preflight = requestJson('/auto-compact');
          await waitFor(() => stages.some((stage) => stage.name === 'preflight:start'));
        }
        await controller.open();
        mark('shell');
        mark('send');
        await controller.sendPrompt({ text: 'http send' });
        await waitFor(() => { drain(); return controller.getState().transcriptReady; });
        mark('seed:after-send');
        if (!preflightBeforeOpen) await requestJson('/auto-compact');
        await preflight;
        mark('scenario:end');
        return { stages: stages.map((stage) => ({ ...stage, at: stage.at - started })), requests };
      } finally {
        controller.close();
        await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
      }
    };

    const before = await run(true);
    const after = await run(false);
    const beforeNames = before.stages.map((stage) => stage.name);
    const afterNames = after.stages.map((stage) => stage.name);
    expect(before.requests).toEqual({ '/auto-compact': 1, '/snapshot': 1, '/prompt': 1 });
    expect(after.requests).toEqual(before.requests);
    expect(beforeNames).toEqual([
      'scenario:start', 'preflight:start', 'preflight:end', 'snapshot:start', 'snapshot:end',
      'shell', 'send', 'prompt:start', 'prompt:end', 'seed:after-send', 'scenario:end',
    ]);
    expect(afterNames).toEqual([
      'scenario:start', 'snapshot:start', 'snapshot:end', 'shell', 'send',
      'prompt:start', 'prompt:end', 'seed:after-send', 'preflight:start', 'preflight:end', 'scenario:end',
    ]);
    const beforeShell = before.stages.find((stage) => stage.name === 'shell')!;
    const afterShell = after.stages.find((stage) => stage.name === 'shell')!;
    const beforePreflightEnd = before.stages.find((stage) => stage.name === 'preflight:end')!;
    const afterPreflightStart = after.stages.find((stage) => stage.name === 'preflight:start')!;
    expect(beforeShell.at).toBeGreaterThan(beforePreflightEnd.at);
    expect(afterShell.at).toBeLessThan(afterPreflightStart.at);
  });

  it('aborts the in-flight snapshot when the session closes', async () => {
    let signal: AbortSignal | undefined;
    const view: SessionViewFacade = {
      ...fakeView({ snapshot: vi.fn() }, {}),
      snapshot: vi.fn(({ signal: requestedSignal } = {}) => {
        signal = requestedSignal;
        return new Promise<SessionSnapshotResponse>((_resolve, reject) => {
          requestedSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }),
    };
    const controller = new SessionController({} as KikiClient, view, 'session_test');
    const opening = controller.open();
    expect(signal?.aborted).toBe(false);
    controller.close();
    expect(signal?.aborted).toBe(true);
    await opening;
    expect(controller.getState().loaded).toBe(false);
    expect(controller.getState().loadError).toBeUndefined();
  });

  it('does not record an aborted snapshot as a load failure', async () => {
    const abort = new Error('The operation was aborted');
    abort.name = 'AbortError';
    const controller = new SessionController(
      {} as KikiClient,
      fakeView({ snapshot: vi.fn().mockRejectedValue(abort) }, {}),
      'session_test',
    );
    await controller.open();
    expect(controller.getState().loaded).toBe(false);
    expect(controller.getState().loadError).toBeUndefined();
  });

  it('resyncs again after a suspended snapshot aborts', async () => {
    let signal: AbortSignal | undefined;
    let readCount = 0;
    const reads = vi.fn(({ signal: requestedSignal }: { signal?: AbortSignal } = {}) => {
      readCount += 1;
      if (readCount === 1 || readCount > 2) return Promise.resolve(snapshot());
      signal = requestedSignal;
      return new Promise<SessionSnapshotResponse>((_resolve, reject) => {
        requestedSignal?.addEventListener('abort', () => {
          const abort = new Error('The operation was aborted');
          abort.name = 'AbortError';
          reject(abort);
        }, { once: true });
      });
    });
    const view: SessionViewFacade = {
      ...fakeView({ snapshot: vi.fn() }, {}),
      snapshot: (options = {}) => reads(options),
    };
    const controller = new SessionController({} as KikiClient, view, 'session_test');
    try {
      await controller.open();
      const resync = controller.resync();
      await waitFor(() => controller.getState().resyncing);
      controller.suspend();
      expect(signal?.aborted).toBe(true);
      await resync;
      expect(controller.getState().resyncing).toBe(false);
      await controller.resume();
      expect(reads).toHaveBeenCalledTimes(3);
      expect(controller.getState()).toMatchObject({ resyncing: false, resyncFailed: false });
    } finally {
      controller.close();
    }
  });

  it('ignores a late snapshot after suspension bumps the view attachment', async () => {
    const { controller, client } = await openController();
    const late = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(late.promise);
    const resync = controller.resync();
    await waitFor(() => controller.getState().resyncing);
    controller.suspend();
    expect(controller.getState().resyncing).toBe(false);
    late.resolve(snapshot({ as_of_seq: 99 }));
    await resync;
    expect(controller.getState()).toMatchObject({ resyncing: false, resyncFailed: false });
    await controller.resume();
    expect(client.snapshot).toHaveBeenCalledTimes(3);
    expect(controller.getState().cursor).toEqual({ seq: 10, epoch: 'epoch-1' });
    controller.close();
  });

  it('does not mark resyncFailed when resume precedes async AbortError settlement from suspend', async () => {
    let rejectAborted!: (reason: Error) => void;
    let readCount = 0;
    const reads = vi.fn(({ signal: requestedSignal }: { signal?: AbortSignal } = {}) => {
      readCount += 1;
      if (readCount === 1 || readCount > 2) return Promise.resolve(snapshot({ as_of_seq: readCount === 3 ? 21 : 10 }));
      return new Promise<SessionSnapshotResponse>((_resolve, reject) => {
        requestedSignal?.addEventListener('abort', () => {
          rejectAborted = reject;
        }, { once: true });
      });
    });
    const view: SessionViewFacade = {
      ...fakeView({ snapshot: vi.fn() }, {}),
      snapshot: (options = {}) => reads(options),
    };
    const controller = new SessionController({} as KikiClient, view, 'session_test');
    try {
      await controller.open();
      const resync = controller.resync();
      await waitFor(() => controller.getState().resyncing);
      controller.suspend();
      const resumed = controller.resume();
      const abort = new Error('The operation was aborted');
      abort.name = 'AbortError';
      rejectAborted(abort);
      await Promise.all([resync, resumed]);
      expect(reads).toHaveBeenCalledTimes(3);
      expect(controller.getState()).toMatchObject({
        resyncing: false,
        resyncFailed: false,
        resyncAttempt: 0,
        cursor: { seq: 21, epoch: 'epoch-1' },
      });
    } finally {
      controller.close();
    }
  });

  it('records a definite absence and keeps an internal history miss visible', async () => {
    const gone = new SessionController(
      {} as KikiClient,
      fakeView({
        snapshot: vi.fn().mockRejectedValue(new ApiError({
          code: API_CODES.SESSION_NOT_FOUND,
          msg: 'session session_test does not exist',
          data: null,
        })),
      }, {}),
      'session_test',
    );
    await gone.open();
    expect(gone.getState().loadError).toContain('does not exist');
    expect(isDefiniteSessionAbsenceMessage(gone.getState().loadError ?? '')).toBe(true);
    gone.close();

    const history = new SessionController(
      {} as KikiClient,
      fakeView({
        snapshot: vi.fn().mockRejectedValue(new ApiError({
          code: API_CODES.SESSION_NOT_FOUND,
          msg: 'session not found: session_test',
          data: null,
        })),
      }, {}),
      'session_test',
    );
    await history.open();
    expect(history.getState().loaded).toBe(false);
    expect(history.getState().loadError).toContain('session not found: session_test');
    expect(isDefiniteSessionAbsenceMessage(history.getState().loadError ?? '')).toBe(false);
    history.close();
  });

  it('ignores a superseded snapshot failure after a later open succeeds', async () => {
    const first = deferred<SessionSnapshotResponse>();
    const second = deferred<SessionSnapshotResponse>();
    let calls = 0;
    const view: SessionViewFacade = {
      ...fakeView({ snapshot: vi.fn() }, {}),
      snapshot: vi.fn(() => {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      }),
    };
    const controller = new SessionController({} as KikiClient, view, 'session_test');
    const opening = controller.open();
    const retry = controller.open();
    second.resolve(snapshot());
    await retry;
    expect(controller.getState().loaded).toBe(true);
    first.reject(new ApiError({
      code: API_CODES.SESSION_NOT_FOUND,
      msg: 'session session_test does not exist',
      data: null,
    }));
    await opening;
    expect(controller.getState().loaded).toBe(true);
    expect(controller.getState().loadError).toBeUndefined();
    controller.close();
  });

  it('leaves a parked view in place when a later shell refresh is only a history miss', async () => {
    const reads = vi.fn()
      .mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(new ApiError({
        code: API_CODES.SESSION_NOT_FOUND,
        msg: 'session session_test not found',
        data: null,
      }))
      .mockRejectedValueOnce(new ApiError({
        code: API_CODES.SESSION_NOT_FOUND,
        msg: 'session not found: session_test',
        data: null,
      }))
      .mockRejectedValueOnce(new ApiError({
        code: API_CODES.SESSION_NOT_FOUND,
        msg: 'session session_test does not exist',
        data: null,
      }));
    const controller = new SessionController(
      {} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test',
    );
    await controller.open();
    expect(controller.getState().loaded).toBe(true);
    controller.suspend();
    await controller.resume();
    expect(controller.getState().loaded).toBe(true);
    expect(controller.getState().loadError).toContain('session session_test not found');
    expect(isDefiniteSessionAbsenceMessage('session session_test not found (code 40401)')).toBe(false);
    controller.suspend();
    await controller.resume();
    expect(controller.getState().loaded).toBe(true);
    expect(controller.getState().loadError).toContain('session not found: session_test');
    controller.suspend();
    await controller.resume();
    expect(controller.getState().loadError).toContain('does not exist');
    expect(isDefiniteSessionAbsenceMessage(controller.getState().loadError ?? '')).toBe(true);
    controller.close();
  });

  it('retains the loaded session across three failed returns and recovers with retry', async () => {
    const reads = vi.fn().mockResolvedValue(snapshot());
    const controller = new SessionController({} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test');
    try {
      await controller.open();
      for (let visit = 0; visit < 3; visit++) {
        const before = controller.getState();
        reads.mockRejectedValueOnce(new Error('temporary snapshot reader failure'));
        controller.suspend();
        await controller.resume();
        expect(controller.getState().sessionId).toBe('session_test');
        expect(controller.getState().loaded).toBe(true);
        expect(controller.getState().blocks).toBe(before.blocks);
        expect(controller.getState().session).toBe(before.session);
        expect(controller.getState().loadError).toContain('temporary snapshot reader failure');
        await controller.retryOpen();
        expect(controller.getState().loaded).toBe(true);
        expect(controller.getState().loadError).toBeUndefined();
      }
    } finally {
      controller.close();
    }
  });

  it('refreshes a waking child on creation, drops it on disposal, and reads a new agent row', async () => {
    const previous = {
      id: 'child', session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: 'Child', status: 'completed' as const,
      subagent_phase: 'completed' as const, live: false, model: 'provider/old',
      created_at: '2026-01-01T00:00:01.000Z',
      started_at: '2026-01-01T00:00:01.000Z',
      completed_at: '2026-01-01T00:00:02.000Z',
    };
    const newChild = {
      id: 'new-child', agent_id: 'new-child', session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: 'readme_kiki_worker', status: 'running' as const,
      subagent_phase: 'working' as const, live: true, profile: 'worker', model: 'axon/gpt-5.6-luna',
      created_at: '2026-01-01T00:00:03.000Z',
      started_at: '2026-01-01T00:00:03.000Z',
    };
    const refreshingUntil = new Date(Date.now() + 120_000).toISOString();
    const reads = vi.fn()
      .mockResolvedValueOnce(snapshot({ subagents: [previous] }))
      .mockResolvedValueOnce(snapshot({ as_of_seq: 11, subagents: [{
        ...previous, live: undefined, refreshing: true, refreshing_until: refreshingUntil,
      }] }))
      .mockResolvedValueOnce(snapshot({ as_of_seq: 12, subagents: [previous] }))
      .mockResolvedValueOnce(snapshot({ as_of_seq: 13, subagents: [previous, newChild] }));
    const controller = new SessionController(
      {} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test',
    );
    await controller.open();
    controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
    controller.flushFrames();
    expect(controller.getForest()?.byId['child']).toBeUndefined();

    controller.handleSignal({
      type: 'sessionCursorAdvanced', rosterAgentId: 'child', generation: 0,
      cursor: { seq: 11, epoch: 'epoch-1' },
    });
    await waitFor(() => controller.getForest()?.byId['child']?.refreshing === true);
    expect(controller.getForest()?.byId['child']).toMatchObject({
      status: 'completed', refreshingUntil, model: 'provider/old',
      endedAt: '2026-01-01T00:00:02.000Z',
    });
    expect(reads).toHaveBeenCalledTimes(2);
    controller.handleSignal({
      type: 'sessionCursorAdvanced', rosterAgentId: 'child', generation: 0,
      cursor: { seq: 12, epoch: 'epoch-1' },
    });
    await waitFor(() => controller.getForest()?.byId['child'] === undefined);
    expect(reads).toHaveBeenCalledTimes(3);
    // An agent the roster has no row for is one this event just created: its
    // role profile and model live only in the session snapshot, so the viewer
    // reads the row instead of waiting for a later snapshot or a resync.
    controller.handleSignal({
      type: 'sessionCursorAdvanced', rosterAgentId: 'new-child', generation: 0,
      cursor: { seq: 13, epoch: 'epoch-1' },
    });
    await waitFor(() => controller.getState().snapshotSubagents.length === 2);
    expect(reads).toHaveBeenCalledTimes(4);
    expect(controller.getState().snapshotSubagents[1]).toMatchObject({
      id: 'new-child', agent_id: 'new-child', profile: 'worker', model: 'axon/gpt-5.6-luna',
    });
    expect(controller.getForest()?.byId['new-child']?.model).toBe('axon/gpt-5.6-luna');
    controller.close();
  });

  it('publishes an unopened child through roster transitions while unrelated session events advance', async () => {
    const idle = {
      id: 'child', session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: 'Child', status: 'running' as const,
      activity_status: 'idle' as const, status_source: 'runtime' as const, live: true, model: 'example/old',
    };
    const running = { ...idle, activity_status: 'running' as const, model: 'example/new', started_at: '2026-01-01T00:00:03.000Z' };
    const suspended = { ...running, activity_status: 'suspended' as const };
    const ended = { ...running, status: 'completed' as const, activity_status: 'completed' as const, completed_at: '2026-01-01T00:00:05.000Z' };
    const firstRefresh = deferred<SessionSnapshotResponse>();
    const reads = vi.fn().mockResolvedValueOnce(snapshot({ subagents: [idle] }))
      .mockReturnValueOnce(firstRefresh.promise)
      .mockResolvedValueOnce(snapshot({ as_of_seq: 20, subagents: [suspended] }))
      .mockResolvedValueOnce(snapshot({ as_of_seq: 21, subagents: [ended] }));
    const page = vi.fn();
    const subscribe = vi.fn();
    const controller = new SessionController({} as KikiClient, fakeView({ snapshot: reads, getAgentTranscript: page }, { subscribe }), 'session_test');
    const signal = (seq: number, rosterAgentId?: string) => controller.handleSignal({
      type: 'sessionCursorAdvanced', cursor: { seq, epoch: 'epoch-1' }, rosterAgentId, generation: 0,
    });
    const child = () => controller.getForest()?.byId['child'];
    try {
      await controller.open();
      controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
      controller.flushFrames();
      expect(child()).toMatchObject({ status: 'idle', model: 'example/old' });
      signal(11, 'child');
      signal(20);
      firstRefresh.resolve(snapshot({ as_of_seq: 11, subagents: [running] }));
      await waitFor(() => child()?.status === 'running');
      expect(child()).toMatchObject({ model: 'example/new', busy: true });
      expect(controller.getState().cursor.seq).toBe(20);
      signal(20, 'child');
      await waitFor(() => child()?.status === 'suspended');
      signal(21, 'child');
      await waitFor(() => child()?.status === 'completed');
      expect(child()).toMatchObject({ model: 'example/new', busy: false });
      expect(subscribe.mock.calls.map((args) => args[2])).toEqual([{ '*': 'off', main: 'delta' }]);
      expect(page).not.toHaveBeenCalled();
    } finally {
      controller.close();
    }
  });

  it('syncs background subagent running -> completed on both timeline and right rail while main is idle, even when hints arrive mid-flight', async () => {
    const runningRow = {
      id: 'child-bg', agent_id: 'child-bg', session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: 'Background worker', status: 'running' as const,
      activity_status: 'running' as const, subagent_phase: 'working' as const, status_source: 'runtime' as const,
      live: true, started_at: '2026-01-01T00:00:02.000Z', model: 'example/worker',
    };
    const completedRow = {
      ...runningRow,
      status: 'completed' as const,
      activity_status: 'completed' as const,
      subagent_phase: 'completed' as const,
      completed_at: '2026-01-01T00:00:05.000Z',
      output_preview: 'finished while main idle',
    };
    const firstRead = deferred<SessionSnapshotResponse>();
    const reads = vi.fn()
      .mockResolvedValueOnce(snapshot({ as_of_seq: 10, subagents: [], agent_counts: { total: 1, subagents: 0, active: 0, idle: 0, unknown: 0, completed: 0, failed: 0, cancelled: 0 } }))
      .mockReturnValueOnce(firstRead.promise)
      .mockResolvedValueOnce(snapshot({ as_of_seq: 13, subagents: [completedRow], agent_counts: { total: 2, subagents: 1, active: 0, idle: 0, unknown: 0, completed: 1, failed: 0, cancelled: 0 } }));
    const controller = new SessionController({} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test');
    try {
      await controller.open();
      controller.handleTranscript(resetEvent('main', {
        ...emptySnapshot(),
        items: [{ kind: 'taskref', refId: 'ref-bg', taskId: 'task-bg', at: '2026-01-01T00:00:02.000Z' }],
        tasks: [subagentTask('task-bg', 'child-bg', { state: 'running', startedAt: '2026-01-01T00:00:02.000Z' })],
      }, 1));
      controller.flushFrames();
      const card = () => controller.getState().blocks.find((block): block is SubagentBlock => block.kind === 'subagent' && block.subagentId === 'child-bg')!;
      expect(card()).toBeDefined();
      expect(effectiveSubagentStatus(card(), controller.getForest())).toBe('running');

      controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 11, epoch: 'epoch-1' }, rosterAgentId: 'child-bg', generation: 0 });
      controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 12, epoch: 'epoch-1' }, rosterAgentId: 'child-bg', generation: 0 });
      controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 13, epoch: 'epoch-1' }, rosterAgentId: 'child-bg', generation: 0 });
      firstRead.resolve(snapshot({ as_of_seq: 11, subagents: [runningRow], agent_counts: { total: 2, subagents: 1, active: 1, idle: 0, unknown: 0, completed: 0, failed: 0, cancelled: 0 } }));

      await waitFor(() => controller.getForest()?.byId['child-bg']?.status === 'completed');
      expect(effectiveSubagentStatus(card(), controller.getForest())).toBe('completed');
      expect(controller.getState().agentCounts).toMatchObject({ active: 0, completed: 1, unknown: 0 });
      expect(reads).toHaveBeenCalledTimes(3);
    } finally {
      controller.close();
    }
  });

  it('re-activates a completed subagent on resume/direct message and refreshes rows dropped from a truncated roster window', async () => {
    const completedOld = {
      id: 'child-resume', agent_id: 'child-resume', session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: 'Resumed worker', status: 'completed' as const,
      activity_status: 'completed' as const, subagent_phase: 'completed' as const, status_source: 'runtime' as const,
      live: true, started_at: '2026-01-01T00:00:01.000Z', completed_at: '2026-01-01T00:00:04.000Z',
      output_preview: 'old summary',
    };
    const runningSameMs = {
      ...completedOld,
      status: 'running' as const,
      activity_status: 'running' as const,
      subagent_phase: 'working' as const,
      started_at: '2026-01-01T00:00:04.000Z',
      completed_at: undefined,
      output_preview: undefined,
    };
    const completedNew = {
      ...runningSameMs,
      status: 'completed' as const,
      activity_status: 'completed' as const,
      subagent_phase: 'completed' as const,
      completed_at: '2026-01-01T00:00:09.000Z',
      output_preview: 'new summary',
    };
    const truncatedRef = (revision: string) => [{ source: { kind: 'snapshot' as const, id: '' }, path: ['subagents'], kind: 'array' as const, offset: 0, total: 100, revision }];
    const reads = vi.fn()
      .mockResolvedValueOnce(snapshot({ as_of_seq: 10, subagents: [completedOld], contentRefs: truncatedRef('rev-1'), agent_counts: { total: 101, subagents: 100, active: 0, idle: 0, unknown: 0, completed: 100, failed: 0, cancelled: 0 } }))
      .mockResolvedValueOnce(snapshot({ as_of_seq: 11, subagents: [runningSameMs], contentRefs: truncatedRef('rev-2'), agent_counts: { total: 101, subagents: 100, active: 1, idle: 0, unknown: 0, completed: 99, failed: 0, cancelled: 0 } }))
      .mockResolvedValueOnce(snapshot({ as_of_seq: 12, subagents: [], contentRefs: truncatedRef('rev-3'), agent_counts: { total: 101, subagents: 100, active: 0, idle: 0, unknown: 0, completed: 100, failed: 0, cancelled: 0 } }));
    const subagentsLookup = vi.fn().mockResolvedValue({ items: [completedNew] });
    const controller = new SessionController({} as KikiClient, { ...fakeView({ snapshot: reads }, {}), subagents: subagentsLookup }, 'session_test');
    try {
      await controller.open();
      controller.handleTranscript(resetEvent('main', {
        ...emptySnapshot(),
        items: [{ kind: 'taskref', refId: 'ref-old', taskId: 'task-old', at: '2026-01-01T00:00:01.000Z' }],
        tasks: [subagentTask('task-old', 'child-resume', {
          state: 'completed',
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: '2026-01-01T00:00:04.000Z',
          resultSummary: 'old summary',
        })],
      }, 1));
      controller.flushFrames();
      const card = () => controller.getState().blocks.find((block): block is SubagentBlock => block.kind === 'subagent' && block.subagentId === 'child-resume')!;
      expect(controller.getForest()?.byId['child-resume']?.status).toBe('completed');
      expect(effectiveSubagentStatus(card(), controller.getForest())).toBe('completed');

      controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 11, epoch: 'epoch-1' }, rosterAgentId: 'child-resume', generation: 0 });
      await waitFor(() => controller.getForest()?.byId['child-resume']?.status === 'running');
      expect(effectiveSubagentStatus(card(), controller.getForest())).toBe('running');
      expect(controller.getForest()?.byId['child-resume']).toMatchObject({
        status: 'running',
        busy: true,
        endedAt: undefined,
        summary: undefined,
      });

      controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 12, epoch: 'epoch-1' }, rosterAgentId: 'child-resume', generation: 0 });
      await waitFor(() => controller.getForest()?.byId['child-resume']?.status === 'completed');
      expect(subagentsLookup).toHaveBeenCalledWith({ agentId: 'child-resume', limit: 1 });
      expect(effectiveSubagentStatus(card(), controller.getForest())).toBe('completed');
      expect(controller.getForest()?.byId['child-resume']).toMatchObject({
        status: 'completed',
        busy: false,
        endedAt: '2026-01-01T00:00:09.000Z',
      });
    } finally {
      controller.close();
    }
  });

  it('converges multiple concurrent subagents completing while main is busy across interleaved volatile same-seq hints', async () => {
    const makeRow = (id: string, status: 'running' | 'completed' | 'failed', endedAt?: string) => ({
      id, agent_id: id, session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: id, status,
      activity_status: status, subagent_phase: status === 'running' ? 'working' as const : status,
      status_source: 'runtime' as const, live: true, started_at: '2026-01-01T00:00:01.000Z',
      ...(endedAt !== undefined ? { completed_at: endedAt } : {}),
    });
    const inFlightRead = deferred<SessionSnapshotResponse>();
    const reads = vi.fn()
      .mockResolvedValueOnce(snapshot({
        as_of_seq: 10,
        subagents: [makeRow('child-a', 'running'), makeRow('child-b', 'running'), makeRow('child-c', 'running')],
        agent_counts: { total: 4, subagents: 3, active: 3, idle: 0, unknown: 0, completed: 0, failed: 0, cancelled: 0 },
      }))
      .mockReturnValueOnce(inFlightRead.promise)
      .mockResolvedValueOnce(snapshot({
        as_of_seq: 11,
        subagents: [
          makeRow('child-a', 'completed', '2026-01-01T00:00:03.000Z'),
          makeRow('child-b', 'failed', '2026-01-01T00:00:04.000Z'),
          makeRow('child-c', 'completed', '2026-01-01T00:00:05.000Z'),
        ],
        agent_counts: { total: 4, subagents: 3, active: 0, idle: 0, unknown: 0, completed: 2, failed: 1, cancelled: 0 },
      }));
    const controller = new SessionController({} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test');
    try {
      await controller.open();
      const mainBusy = userTurnSnapshot({ prompt: 'working', assistantText: 'busy', streaming: true });
      controller.handleTranscript(resetEvent('main', {
        ...mainBusy,
        items: [
          ...mainBusy.items,
          { kind: 'taskref', refId: 'ref-a', taskId: 't-a', at: '2026-01-01T00:00:01.000Z' },
          { kind: 'taskref', refId: 'ref-b', taskId: 't-b', at: '2026-01-01T00:00:01.000Z' },
          { kind: 'taskref', refId: 'ref-c', taskId: 't-c', at: '2026-01-01T00:00:01.000Z' },
        ],
        tasks: [
          subagentTask('t-a', 'child-a', { state: 'running', startedAt: '2026-01-01T00:00:01.000Z' }),
          subagentTask('t-b', 'child-b', { state: 'running', startedAt: '2026-01-01T00:00:01.000Z' }),
          subagentTask('t-c', 'child-c', { state: 'running', startedAt: '2026-01-01T00:00:01.000Z' }),
        ],
      }, 1));
      controller.flushFrames();
      expect(controller.getState().busy).toBe(true);

      controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 11, epoch: 'epoch-1' }, rosterAgentId: 'child-a', generation: 0 });
      controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 11, epoch: 'epoch-1' }, rosterAgentId: 'child-b', generation: 0 });
      controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 11, epoch: 'epoch-1' }, rosterAgentId: 'child-c', generation: 0 });
      inFlightRead.resolve(snapshot({
        as_of_seq: 11,
        subagents: [
          makeRow('child-a', 'completed', '2026-01-01T00:00:03.000Z'),
          makeRow('child-b', 'running'),
          makeRow('child-c', 'running'),
        ],
        agent_counts: { total: 4, subagents: 3, active: 2, idle: 0, unknown: 0, completed: 1, failed: 0, cancelled: 0 },
      }));

      await waitFor(() =>
        controller.getForest()?.byId['child-a']?.status === 'completed' &&
        controller.getForest()?.byId['child-b']?.status === 'failed' &&
        controller.getForest()?.byId['child-c']?.status === 'completed',
      );
      const blocks = controller.getState().blocks.filter((block): block is SubagentBlock => block.kind === 'subagent');
      const byAgent = new Map(blocks.map((block) => [block.subagentId, block]));
      expect(effectiveSubagentStatus(byAgent.get('child-a')!, controller.getForest())).toBe('completed');
      expect(effectiveSubagentStatus(byAgent.get('child-b')!, controller.getForest())).toBe('failed');
      expect(effectiveSubagentStatus(byAgent.get('child-c')!, controller.getForest())).toBe('completed');
      expect(controller.getState().agentCounts).toMatchObject({ active: 0, completed: 2, failed: 1, unknown: 0 });
      expect(controller.getState().busy).toBe(true);
    } finally {
      controller.close();
    }
  });

  it.each(['runtime', 'metadata'] as const)('lets the current %s roster replace the model of a retained off-grade child transcript', async (statusSource) => {
    const row = { id: 'child', session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: 'Child', status: 'running' as const, activity_status: 'idle' as const,
      status_source: statusSource, live: true, model: 'example/old' };
    const reads = vi.fn().mockResolvedValueOnce(snapshot({ subagents: [row] }))
      .mockResolvedValueOnce(snapshot({ as_of_seq: 11, subagents: [{ ...row, model: 'example/current' }] }));
    const controller = new SessionController({} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test');
    try {
      await controller.open();
      controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
      controller.handleTranscript(resetEvent('child', { ...emptySnapshot(), meta: { agent: { model: 'example/old', phase: { kind: 'idle' } } } }, 1));
      controller.flushFrames();
      controller.handleSignal({ type: 'sessionCursorAdvanced', rosterAgentId: 'child', generation: 0,
        cursor: { seq: 11, epoch: 'epoch-1' } });
      await waitFor(() => controller.getState().snapshotSubagents[0]?.model === 'example/current');
      expect(controller.getForest()?.byId['child']).toMatchObject({ model: 'example/current', status: 'idle' });
    } finally {
      controller.close();
    }
  });

  it('reads a spawned agent row from the op stream and resolves its injected sender', async () => {
    const spawned = {
      id: 'agent-244', agent_id: 'agent-244', session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: 'readme_kiki_worker', status: 'running' as const,
      subagent_phase: 'working' as const, live: true, profile: 'worker', model: 'axon/gpt-5.6-luna',
      created_at: '2026-01-01T00:00:01.000Z',
      started_at: '2026-01-01T00:00:01.000Z',
    };
    const reads = vi.fn()
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(snapshot({ as_of_seq: 12, subagents: [spawned] }));
    const controller = new SessionController(
      {} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test',
    );
    await controller.open();
    controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
    controller.flushFrames();
    expect(controller.getState().snapshotSubagents).toEqual([]);

    controller.handleTranscript(opsEvent('main', [
      {
        op: 'marker.upsert',
        item: {
          kind: 'marker',
          markerId: 'message-delivery:m1',
          marker: 'message.delivery',
          at: '2026-01-01T00:00:02.000Z',
          payload: {
            messageId: 'm1',
            text: 'start the slice',
            origin: { kind: 'agent_message', senderAgentId: 'agent-244', senderTaskName: 'readme_kiki_worker' },
          },
        },
      },
    ], 2));
    controller.flushFrames();
    // An injected message on its own asks for nothing: the roster is only read
    // when an op stream actually names an agent it has no row for.
    expect(reads).toHaveBeenCalledTimes(1);

    controller.handleTranscript(opsEvent('main', [
      {
        op: 'task.upsert',
        task: {
          taskId: 'agent-244', kind: 'subagent', state: 'running', detached: false,
          name: 'readme_kiki_worker', subagentName: 'worker', agentId: 'agent-244',
          outputTail: '', startedAt: '2026-01-01T00:00:01.000Z',
        },
      },
    ], 3));
    controller.flushFrames();
    // The viewer's own op stream carried the spawn, so the row is read without
    // any fresh snapshot load or resync.
    await waitFor(() => controller.getState().snapshotSubagents.length === 1);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(controller.getState().snapshotSubagents[0]).toMatchObject({
      id: 'agent-244', profile: 'worker', model: 'axon/gpt-5.6-luna',
    });
    // The injected message names the same id the roster row is keyed by, which
    // is what the timeline label resolves the sender's role and model through.
    const injected = controller.getState().blocks.find(
      (block): block is UserBlock => block.kind === 'user' && block.agentMessage !== undefined,
    );
    expect(injected?.agentMessage).toEqual({
      senderAgentId: 'agent-244', senderTaskName: 'readme_kiki_worker',
    });
    controller.close();
  });

  it('stops reading the roster for an agent the session never gives a row', async () => {
    const reads = vi.fn(async () => snapshot({ as_of_seq: 20 }));
    const controller = new SessionController(
      {} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test',
    );
    await controller.open();
    controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
    controller.flushFrames();
    expect(reads).toHaveBeenCalledTimes(1);

    const spawn = (seq: number) => opsEvent('main', [{
      op: 'task.upsert',
      task: {
        taskId: 'agent-x', kind: 'subagent', state: 'running', detached: false,
        agentId: 'agent-x', outputTail: `tick ${seq}`,
      },
    }], seq);
    for (const seq of [2, 3, 4, 5, 6]) {
      controller.handleTranscript(spawn(seq));
      controller.flushFrames();
      // Each read has to settle before the next batch, or the in-flight read
      // coalesces them and the budget never gets spent.
      await waitFor(() => reads.mock.calls.length >= Math.min(seq, 4));
    }
    // An agent whose row never arrives costs a bounded number of reads, not one
    // per op batch: a delegation the roster does not model cannot keep the
    // viewer snapshotting the whole session.
    expect(reads).toHaveBeenCalledTimes(4);
    expect(controller.getState().snapshotSubagents).toEqual([]);
    controller.close();
  });

  it('removes a terminal waking child when its lease expires without any event', async () => {
    const reads = vi.fn(async () => snapshot({ subagents: [{
      id: 'child', session_id: 'session_test', kind: 'subagent',
      parent_agent_id: 'main', description: 'Child', status: 'completed',
      subagent_phase: 'completed', live: undefined, refreshing: true,
      refreshing_until: new Date(Date.now() + 150).toISOString(),
      created_at: '2026-01-01T00:00:01.000Z',
      completed_at: '2026-01-01T00:00:02.000Z',
    }] }));
    const controller = new SessionController(
      {} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test',
    );
    await controller.open();
    controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
    controller.flushFrames();
    expect(controller.getForest()?.byId['child']).toMatchObject({ refreshing: true });
    await waitFor(() => controller.getForest()?.byId['child'] === undefined);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(controller.getState().snapshotSubagents[0]).toMatchObject({ live: false });
    controller.close();
  });

  it('retries a delayed roster read for the latest of two waking children', async () => {
    const child = (id: string) => ({
      id, session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: id, status: 'completed' as const,
      subagent_phase: 'completed' as const, live: false,
      created_at: '2026-01-01T00:00:01.000Z',
      completed_at: '2026-01-01T00:00:02.000Z',
    });
    const previous = [child('child-a'), child('child-b')];
    const firstRefresh = deferred<SessionSnapshotResponse>();
    const refreshingUntil = new Date(Date.now() + 120_000).toISOString();
    const reads = vi.fn()
      .mockResolvedValueOnce(snapshot({ subagents: previous }))
      .mockReturnValueOnce(firstRefresh.promise)
      .mockResolvedValueOnce(snapshot({ as_of_seq: 12, subagents: previous.map((row) => ({
        ...row, live: undefined, refreshing: true, refreshing_until: refreshingUntil,
      })) }));
    const controller = new SessionController(
      {} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test',
    );
    await controller.open();
    controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
    controller.flushFrames();
    for (const agentId of ['child-a', 'child-b']) {
      expect(controller.getForest()?.byId[agentId]).toBeUndefined();
    }
    controller.handleSignal({ type: 'sessionCursorAdvanced', rosterAgentId: 'child-a',
      generation: 0, cursor: { seq: 11, epoch: 'epoch-1' } });
    expect(reads).toHaveBeenCalledTimes(2);
    controller.handleSignal({ type: 'sessionCursorAdvanced', rosterAgentId: 'child-b',
      generation: 0, cursor: { seq: 12, epoch: 'epoch-1' } });
    expect(reads).toHaveBeenCalledTimes(2);
    firstRefresh.resolve(snapshot({ as_of_seq: 11, subagents: [{
      ...previous[0]!, live: undefined, refreshing: true, refreshing_until: refreshingUntil,
    }, previous[1]!] }));
    await waitFor(() => reads.mock.calls.length === 3);
    await waitFor(() => ['child-a', 'child-b'].every((id) => controller.getForest()?.byId[id]?.refreshing === true));
    expect(controller.getState().snapshotSubagents).toHaveLength(2);
    controller.close();
  });

  it('recovers one malformed view baseline and stops on a terminal protocol error', async () => {
    const read = vi.fn(async () => snapshot());
    const callbacks: Parameters<SessionViewFacade['subscribe']>[1][] = [];
    const closes = vi.fn();
    const view: SessionViewFacade = {
      ...fakeView({ snapshot: read }, {}),
      subscribe: (_input, callback) => {
        callbacks.push(callback);
        return {
          close: closes, restart: vi.fn(), nudge: vi.fn(),
          updateSessionCursor: vi.fn(), updateTranscriptCursor: vi.fn(), setTranscriptGrades: vi.fn(),
        };
      },
    };
    const controller = new SessionController({} as KikiClient, view, 'session_test');
    await controller.open();
    callbacks[0]!({ type: 'protocolError', generation: 1, recoverable: true, detail: 'Invalid session view signal.' });
    await waitFor(() => callbacks.length === 2);
    expect(read).toHaveBeenCalledTimes(2);
    callbacks[0]!({ type: 'sessionCursorAdvanced', generation: 1, cursor: { seq: 999, epoch: 'stale' } });
    expect(controller.getState().cursor).toEqual({ seq: 10, epoch: 'epoch-1' });
    const pending = deferred<SessionSnapshotResponse>();
    read.mockImplementationOnce(() => pending.promise);
    const restoring = controller.resync();
    callbacks[1]!({ type: 'protocolError', generation: 1, recoverable: false, detail: 'Invalid session view signal.' });
    expect(controller.getState()).toMatchObject({
      resyncing: false, resyncFailed: true,
      resyncError: { message: 'Invalid session view signal.', retryable: false },
    });
    pending.resolve(snapshot({ as_of_seq: 999 }));
    await restoring;
    callbacks[1]!({ type: 'ready', generation: 1, currentSessionCursor: { seq: 999 }, reconnected: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(read).toHaveBeenCalledTimes(3);
    expect(callbacks).toHaveLength(2);
    expect(controller.getState().cursor.seq).toBe(10);
    expect(controller.getState().resyncError?.retryable).toBe(false);
    expect(closes).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('requests grades for leases only: a listener asks for nothing and focus on a child leaves main at turn', async () => {
    const client = { snapshot: vi.fn(async () => snapshot()) };
    const socket = { subscribe: vi.fn(), unsubscribe: vi.fn(), setTranscriptGrades: vi.fn() };
    const controller = new SessionController(client as unknown as KikiClient, fakeView(client, socket), 'session_test');
    const releaseFirst = controller.subscribeAgent('cold-child', vi.fn());
    await controller.open();
    // A new controller is focused on main; the listener on the child adds nothing.
    expect(socket.subscribe).toHaveBeenCalledWith('session_test', expect.any(Object), { '*': 'off', main: 'delta' });
    const releaseSecond = controller.subscribeAgent('cold-child', vi.fn());
    await Promise.resolve();
    expect(socket.setTranscriptGrades).not.toHaveBeenCalled();
    controller.setFocusedAgent('focused-child');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenCalledExactlyOnceWith('session_test', {
      '*': 'off', main: 'turn', 'focused-child': 'delta',
    });
    releaseFirst();
    releaseSecond();
    controller.retainAgentView('status-row', 'cold-child', 'turn');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', {
      '*': 'off', main: 'turn', 'focused-child': 'delta', 'cold-child': 'turn',
    });
    // Another agent's lease and a listener on it move nothing for this one.
    const releaseLate = controller.subscribeAgent('late-child', vi.fn());
    controller.setFocusedAgent('late-child');
    releaseLate();
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenCalledTimes(3);
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', {
      '*': 'off', main: 'turn', 'late-child': 'delta', 'cold-child': 'turn',
    });
    controller.setFocusedAgent(undefined);
    controller.releaseAgentView('status-row');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'turn' });
    expect(socket.unsubscribe).not.toHaveBeenCalled();
    controller.close();
  });

  it('collects view leases during initial sync without additional transcript initialization', async () => {
    const held = deferred<SessionSnapshotResponse>();
    const client = { snapshot: vi.fn(async () => held.promise) };
    const socket = { subscribe: vi.fn(), setTranscriptGrades: vi.fn() };
    const controller = new SessionController(client as unknown as KikiClient, fakeView(client, socket), 'session_test');
    const opening = controller.open();
    controller.retainAgentView('route', 'child-1', 'delta');
    controller.retainAgentView('tab', 'child-1', 'delta');
    controller.retainAgentView('discarded', 'child-2', 'delta');
    controller.releaseAgentView('discarded');
    held.resolve(snapshot());
    await opening;
    expect(client.snapshot).toHaveBeenCalledTimes(1);
    expect(socket.subscribe).toHaveBeenCalledExactlyOnceWith('session_test', expect.any(Object), {
      '*': 'off', main: 'delta', 'child-1': 'delta',
    });
    expect(socket.setTranscriptGrades).not.toHaveBeenCalled();
    controller.close();
  });

  it('preserves an agent focus set before the initial snapshot finishes', async () => {
    const client = {
      snapshot: vi.fn(async () => snapshot()),
    };
    const socket = {
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      setTranscriptGrades: vi.fn(),
    };
    const controller = new SessionController(
      client as unknown as KikiClient,
      fakeView(client, socket),
      'session_test',
    );

    controller.setFocusedAgent('child-1');
    await controller.open();

    expect(socket.subscribe).toHaveBeenCalledWith(
      'session_test',
      expect.any(Object),
      { '*': 'off', main: 'turn', 'child-1': 'delta' },
    );
    controller.close();
  });

  it('keeps an immediately sent prompt at the tail of a freshly opened session', async () => {
    const { controller, client } = await openController();
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'p-new',
      user_message_id: 'm-new',
      status: 'running',
      content: [{ type: 'text', text: 'new question' }],
      created_at: '2026-01-01T00:00:02.000Z',
    });
    await controller.sendPrompt({ text: 'new question', permissionMode: 'manual' });
    expect(controller.getState().blocks.at(-1)).toMatchObject({
      kind: 'user',
      promptId: 'p-new',
      text: 'new question',
    });
    controller.close();
  });

  it('uses server-normalized session media in the optimistic local prompt', async () => {
    const { controller, client } = await openController();
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'p-media',
      user_message_id: 'm-media',
      status: 'running',
      content: [
        { type: 'text', text: 'inspect these' },
        { type: 'image', source: { kind: 'session_media', file_id: 'f-image' } },
        {
          type: 'file',
          file_id: 'f-report',
          name: 'report.pdf',
          media_type: 'application/pdf',
          size: 4096,
        },
      ],
      created_at: '2026-01-01T00:00:02.000Z',
    });

    await controller.sendPrompt({ text: 'inspect these', permissionMode: 'manual' });

    expect(controller.getState().blocks.at(-1)).toMatchObject({
      kind: 'user',
      promptId: 'p-media',
      text: 'inspect these',
      media: [
        { kind: 'image', fileId: 'f-image' },
        {
          kind: 'file',
          fileId: 'f-report',
          name: 'report.pdf',
          mime: 'application/pdf',
          size: 4096,
        },
      ],
    });
    controller.close();
  });

  it('forwards a captured prompt identity on retries without assigning one to other callers', async () => {
    const { controller, client } = await openController();
    const receipt = { prompt_id: 'captured-x', user_message_id: 'captured-x', status: 'running',
      content: [{ type: 'text', text: 'X' }], created_at: '2026-01-01T00:00:02.000Z' };
    client.submitPrompt.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(receipt);
    try {
      await expect(controller.sendPrompt({ promptId: 'captured-x', text: 'X' })).rejects.toThrow('offline');
      await controller.sendPrompt({ promptId: 'captured-x', text: 'X' });
      expect(client.submitPrompt.mock.calls.slice(0, 2).map((call) => call[1].prompt_id)).toEqual(['captured-x', 'captured-x']);
      await controller.sendPrompt({ text: 'Y' });
      expect(client.submitPrompt.mock.calls[2]![1].prompt_id).toEqual(expect.any(String));
      expect(client.submitPrompt.mock.calls[2]![1].prompt_id).not.toBe('captured-x');
    } finally { controller.close(); }
  });

  it('preserves captured bundled skills and controls across an unknown response retry', async () => {
    const { controller, client } = await openController();
    const held = deferred<PromptSubmitResult>();
    const content: MessageContent[] = [{ type: 'text', text: 'review this',
      presentation: { spans: [{ start: 0, end: 6, kind: 'selection', quote: 'review' }] } },
      { type: 'image', source: { kind: 'url', url: 'https://example.test/review.png' } }];
    const input = { promptId: 'captured-skill', text: 'review this', content, skills: [{ name: 'review', args: '--fix' }],
      profile: 'review-profile', execution: { executor: 'native' }, model: 'selected-model', thinking: 'high',
      permissionMode: 'manual' as const, planGate: 'gated' as const, planMode: true };
    client.submitPrompt.mockReturnValueOnce(held.promise).mockResolvedValue({ prompt_id: input.promptId,
      user_message_id: input.promptId, status: 'running', content, created_at: '2026-01-01T00:00:02Z' });
    try {
      const first = controller.sendPrompt(input);
      expect(client.submitPrompt.mock.calls[0]![1]).toMatchObject({ prompt_id: 'captured-skill', skills: input.skills,
        content, profile: 'review-profile', execution: { executor: 'native' }, model: 'selected-model', thinking: 'high' });
      const failed = expect(first).rejects.toThrow('response unavailable');
      held.reject(new TypeError('response unavailable'));
      await failed;
      await controller.sendPrompt(input);
      expect(client.submitPrompt.mock.calls[1]![1]).toEqual(client.submitPrompt.mock.calls[0]![1]);
      await controller.sendPrompt({ text: 'new explicit action' });
      expect(client.submitPrompt.mock.calls[2]![1].prompt_id).not.toBe(input.promptId);
    } finally { controller.close(); }
  });

  it('assigns a new identity only to a new action after retrying captured bundled controls', async () => {
    const { controller, client } = await openController();
    const held = deferred<PromptSubmitResult>();
    const content: MessageContent[] = [{ type: 'text', text: 'review this',
      presentation: { spans: [{ start: 0, end: 6, kind: 'selection', quote: 'review' }] } },
      { type: 'image', source: { kind: 'url', url: 'https://example.test/review.png' } }];
    const input = { promptId: 'captured-skill', text: 'review this', content, skills: [{ name: 'review', args: '--fix' }],
      profile: 'review-profile', execution: { executor: 'native' }, model: 'selected-model', thinking: 'high',
      permissionMode: 'manual' as const, planGate: 'gated' as const, planMode: true };
    client.submitPrompt.mockReturnValueOnce(held.promise).mockResolvedValue({ prompt_id: input.promptId,
      user_message_id: input.promptId, status: 'running', content, created_at: '2026-01-01T00:00:02Z' });
    try {
      const first = controller.sendPrompt(input);
      expect(client.submitPrompt.mock.calls[0]![1]).toMatchObject({ prompt_id: 'captured-skill', skills: input.skills,
        content, profile: 'review-profile', execution: { executor: 'native' }, model: 'selected-model', thinking: 'high' });
      const failed = expect(first).rejects.toThrow('response unavailable');
      held.reject(new TypeError('response unavailable'));
      await failed;
      await controller.sendPrompt(input);
      expect(client.submitPrompt.mock.calls[1]![1]).toEqual(client.submitPrompt.mock.calls[0]![1]);
      await controller.sendPrompt({ text: 'new explicit action' });
      expect(client.submitPrompt.mock.calls[2]![1].prompt_id).not.toBe(input.promptId);
    } finally { controller.close(); }
  });

  it('forwards an explicit persona greeting reply without opting ordinary prompts in', async () => {
    const { controller, client } = await openController();
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'p-greeting', user_message_id: 'm-greeting', status: 'running',
      content: [{ type: 'text', text: 'Hello' }], created_at: '2026-01-01T00:00:02.000Z',
    });
    await controller.sendPrompt({ text: 'Hello', permissionMode: 'manual', personaGreetingReply: true });
    expect(client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ persona_greeting_reply: true }));
    await controller.sendPrompt({ text: 'Ordinary', permissionMode: 'manual' });
    expect(client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({ persona_greeting_reply: undefined }));
    controller.close();
  });

  it('forwards the effort selected in Composer with the next prompt request', async () => {
    const { controller, client } = await openController();
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'p-effort',
      user_message_id: 'm-effort',
      status: 'running',
      content: [{ type: 'text', text: 'use more reasoning' }],
      created_at: '2026-01-01T00:00:02.000Z',
    });
    const selectedEffort = resolveSelectedEffort(['low', 'high'], 'high', 'low');
    await controller.sendPrompt({
      text: 'use more reasoning',
      thinking: selectedEffort,
      permissionMode: 'manual',
    });
    expect(client.submitPrompt).toHaveBeenCalledWith(
      'session_test',
      expect.objectContaining({ thinking: 'high' }),
    );
    controller.close();
  });

  it('forwards the plan gate picked in Composer with the next prompt request', async () => {
    const { controller, client } = await openController();
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'p-gate',
      user_message_id: 'm-gate',
      status: 'running',
      content: [{ type: 'text', text: 'gate this' }],
      created_at: '2026-01-01T00:00:02.000Z',
    });
    await controller.sendPrompt({
      text: 'gate this',
      permissionMode: 'manual',
      planGate: 'gated',
    });
    expect(client.submitPrompt).toHaveBeenCalledWith(
      'session_test',
      expect.objectContaining({ plan_gate: 'gated' }),
    );
    controller.close();
  });

  it('submits through the durable enqueue boundary during resync without waiting for history', async () => {
    const { controller, client } = await openController();
    const held = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValue(held.promise);
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'p-resync', user_message_id: 'm-resync', status: 'queued',
      content: [{ type: 'text', text: 'during resync' }], created_at: '2026-01-01T00:00:03Z',
    });
    void controller.resync();
    await waitFor(() => controller.getState().resyncing);
    await expect(controller.sendPrompt({ text: 'during resync', permissionMode: 'manual' })).resolves.toMatchObject({ prompt_id: 'p-resync', status: 'queued' });
    expect(client.submitPrompt).toHaveBeenCalledOnce();
    held.reject(new Error('snapshot down'));
    await waitFor(() => controller.getState().resyncFailed);
    await expect(controller.sendPrompt({ text: 'after failure', permissionMode: 'manual' })).resolves.toMatchObject({ prompt_id: 'p-resync', status: 'queued' });
    expect(client.submitPrompt).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('publishes pending transcript ops after a hidden-visible transition', async () => {
    const animationFrames = fakeAnimationFrames();
    const visibility = visibilityDocument('visible');
    vi.stubGlobal('requestAnimationFrame', animationFrames.request);
    vi.stubGlobal('cancelAnimationFrame', animationFrames.cancel);
    vi.stubGlobal('document', visibility.target);

    let controller: SessionController | undefined;
    try {
      ({ controller } = await openController({ defaultScheduler: true }));
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.reset',
        agent_id: 'main',
        seq: 1,
        snapshot: {
          items: [
            {
              kind: 'turn',
              turnId: 't1',
              ordinal: 1,
              state: 'running',
              origin: { kind: 'user' },
              prompt: 'hi',
              steps: [
                {
                  kind: 'step',
                  stepId: 't1.1',
                  turnId: 't1',
                  ordinal: 1,
                  state: 'running',
                  frames: [
                    { kind: 'text', frameId: 'f-visible', role: 'assistant', text: 'A' },
                  ],
                },
              ],
            },
          ],
          tasks: [],
          interactions: [],
          attachments: [],
          todos: [],
          prompts: [],
          meta: { activity: 'turn' },
        },
      }));
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops',
        agent_id: 'main',
        seq: 2,
        ops: [
          {
            op: 'frame.upsert',
            turnId: 't1',
            stepId: 't1.1',
            frame: { kind: 'text', frameId: 'f-visible', role: 'assistant', text: 'AB' },
          },
        ],
      }));
      expect(animationFrames.pending()).toBe(1);

      visibility.set('hidden');
      expect(animationFrames.pending()).toBe(0);
      visibility.set('visible');
      expect(animationFrames.pending()).toBe(1);
      animationFrames.flushOne();

      expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({
        text: 'AB',
      });
    } finally {
      controller?.close();
      vi.unstubAllGlobals();
    }
  });

  it('smoothly throttles streaming flushes at ~250ms cadence during continuous typing instead of stalling 1.2s', async () => {
    vi.useFakeTimers();
    const animationFrames = fakeAnimationFrames();
    const visibility = visibilityDocument('visible');
    vi.stubGlobal('requestAnimationFrame', animationFrames.request);
    vi.stubGlobal('cancelAnimationFrame', animationFrames.cancel);
    vi.stubGlobal('document', visibility.target);

    let controller: SessionController | undefined;
    try {
      ({ controller } = await openController({ defaultScheduler: true }));
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.reset',
        agent_id: 'main',
        seq: 1,
        snapshot: {
          items: [
            {
              kind: 'turn',
              turnId: 't1',
              ordinal: 1,
              state: 'running',
              origin: { kind: 'user' },
              prompt: 'stream',
              steps: [
                {
                  kind: 'step',
                  stepId: 't1.1',
                  turnId: 't1',
                  ordinal: 1,
                  state: 'running',
                  frames: [
                    { kind: 'text', frameId: 'f-stream', role: 'assistant', text: '' },
                  ],
                },
              ],
            },
          ],
          tasks: [],
          interactions: [],
          attachments: [],
          todos: [],
          prompts: [],
          meta: { activity: 'turn' },
        },
      }));
      const drainFrames = () => {
        while (animationFrames.pending() > 0) animationFrames.flushOne();
      };
      drainFrames();

      const flushTimes: number[] = [];
      const startTime = Date.now();
      controller.subscribe(() => {
        flushTimes.push(Date.now() - startTime);
      });

      // Simulate 1,500ms of continuous typing (keystroke every 100ms keeping the
      // 160ms interactive window warm) while streaming chunks arrive every 50ms.
      let seq = 2;
      let text = '';
      for (let elapsed = 0; elapsed < 1500; elapsed += 50) {
        if (elapsed % 100 === 0) {
          markInteractiveInputActive(160);
        }
        text += 'x';
        controller.handleTranscript(asTranscriptEvent({
          type: 'transcript.ops',
          agent_id: 'main',
          seq: seq++,
          ops: [
            {
              op: 'frame.upsert',
              turnId: 't1',
              stepId: 't1.1',
              frame: { kind: 'text', frameId: 'f-stream', role: 'assistant', text },
            },
          ],
        }));
        vi.advanceTimersByTime(50);
        drainFrames();
      }
      // Let the final typing window expire and flush the remaining tail.
      vi.advanceTimersByTime(300);
      drainFrames();

      // Must flush smoothly across the 1,500ms typing window (multiple bounded ~250ms slices,
      // never a single 1,200ms burst-wall stall and never a 32ms continuous flush storm).
      const duringTypingFlushes = flushTimes.filter((t) => t <= 1500);
      expect(duringTypingFlushes.length).toBeGreaterThanOrEqual(4);
      expect(duringTypingFlushes.length).toBeLessThanOrEqual(8);
      // First flush yields for the initial typing cadence (>= 200ms) rather than flushing immediately at 0-50ms.
      expect(duringTypingFlushes[0]).toBeGreaterThanOrEqual(200);
      // No gap anywhere near the old 1,200ms stall wall.
      for (let i = 1; i < duringTypingFlushes.length; i += 1) {
        expect(duringTypingFlushes[i]! - duringTypingFlushes[i - 1]!).toBeLessThanOrEqual(400);
      }
      expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({
        text,
      });
    } finally {
      resetInteractiveInputActive();
      controller?.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('defers transcript.reset during active typing on browser scheduler and preserves causal reset->ops ordering', async () => {
    vi.useFakeTimers();
    const animationFrames = fakeAnimationFrames();
    vi.stubGlobal('requestAnimationFrame', animationFrames.request);
    vi.stubGlobal('cancelAnimationFrame', animationFrames.cancel);
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    let controller: SessionController | undefined;
    try {
      resetInteractiveInputActive();
      const client = { snapshot: vi.fn(async () => snapshot()) };
      controller = new SessionController({} as KikiClient, fakeView(client, {}), 'session_test');
      await controller.open();
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'initial', streaming: true }), 1));
      expect(controller.getState().blocks.find((b) => b.kind === 'assistant')).toMatchObject({ text: 'initial' });

      const activeController = controller;
      const notifications: string[] = [];
      activeController.subscribe(() => {
        const text = activeController.getState().blocks.find((b) => b.kind === 'assistant');
        if (text?.kind === 'assistant') notifications.push(text.text);
      });

      // User starts typing/IME composition; a transcript.reset followed by offset-dependent append ops arrives.
      markInteractiveInputActive(180);
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'reset-body', streaming: true }), 2));
      controller.handleTranscript(opsEvent('main', appendOps(10, ' + delta'), 3));

      // Must NOT synchronously commit inside handleTranscript while typing is active.
      expect(notifications).toHaveLength(0);
      expect(controller.getState().blocks.find((b) => b.kind === 'assistant')).toMatchObject({ text: 'initial' });

      // Once typing pause expires, reset applies first and ops apply cleanly on top in strict order.
      vi.advanceTimersByTime(220);
      while (animationFrames.pending() > 0) animationFrames.flushOne();
      expect(controller.getState().blocks.find((b) => b.kind === 'assistant')).toMatchObject({
        text: 'reset-body + delta',
      });
    } finally {
      resetInteractiveInputActive();
      controller?.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('avoids redundant state/forest publishes when a warm roster hint returns unchanged rows', async () => {
    const row = {
      id: 'child-unchanged', agent_id: 'child-unchanged', session_id: 'session_test', kind: 'subagent' as const,
      parent_agent_id: 'main', description: 'Worker', status: 'running' as const,
      activity_status: 'running' as const, status_source: 'runtime' as const, live: true, model: 'example/worker',
    };
    const counts = { total: 2, subagents: 1, active: 1, idle: 0, unknown: 0, completed: 0, failed: 0, cancelled: 0 };
    const reads = vi.fn()
      .mockResolvedValueOnce(snapshot({ as_of_seq: 10, subagents: [row], agent_counts: counts }))
      .mockResolvedValueOnce(snapshot({ as_of_seq: 11, subagents: [{ ...row }], agent_counts: { ...counts } }))
      .mockResolvedValueOnce(snapshot({
        as_of_seq: 12,
        subagents: [{ ...row, status: 'completed' as const, activity_status: 'completed' as const }],
        agent_counts: { ...counts, active: 0, completed: 1 },
      }));
    const { scheduler, flushAll } = manualScheduler();
    const controller = new SessionController({} as KikiClient, fakeView({ snapshot: reads }, {}), 'session_test', { scheduler });
    try {
      await controller.open();
      controller.handleTranscript(resetEvent('main', emptySnapshot(), 1));
      controller.flushFrames();
      flushAll();

      const beforeState = controller.getState();
      const beforeRoster = beforeState.snapshotSubagents;
      const onPublish = vi.fn();
      controller.subscribe(onPublish);

      // Warm hint returns structurally identical row & counts -> refreshRoster itself
      // must NOT trigger a redundant state/forest publish or allocate a new roster array.
      controller.handleSignal({
        type: 'sessionCursorAdvanced',
        cursor: { seq: 11, epoch: 'epoch-1' },
        rosterAgentId: 'child-unchanged',
        generation: 0,
      });
      const publishesAfterCursorAdvance = onPublish.mock.calls.length;
      await waitFor(() => reads.mock.calls.length === 2);
      await Promise.resolve();
      await Promise.resolve();
      expect(controller.getState().snapshotSubagents).toBe(beforeRoster);
      expect(onPublish.mock.calls.length).toBe(publishesAfterCursorAdvance);

      // Subsequent hint with an actual status transition DOES publish cleanly.
      controller.handleSignal({
        type: 'sessionCursorAdvanced',
        cursor: { seq: 12, epoch: 'epoch-1' },
        rosterAgentId: 'child-unchanged',
        generation: 0,
      });
      await waitFor(() => controller.getForest()?.byId['child-unchanged']?.status === 'completed');
      expect(onPublish.mock.calls.length).toBeGreaterThan(publishesAfterCursorAdvance);
    } finally {
      controller.close();
    }
  });

  it('resyncs after a reconnect ack only when the drop hit live work', async () => {
    const { controller, client } = await openController();
    const snapshotCalls = () => client.snapshot.mock.calls.length;
    controller.handleWsDrop();
    controller.handleReconnectAck();
    expect(snapshotCalls()).toBe(1);
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'p1',
      user_message_id: 'm1',
      status: 'running',
      content: [{ type: 'text', text: 'A' }],
      created_at: '2026-01-01T00:00:02.000Z',
    });
    await controller.sendPrompt({ text: 'A', permissionMode: 'manual' });
    expect(controller.getState().busy).toBe(true);
    controller.handleWsDrop();
    controller.handleReconnectAck();
    await waitFor(() => client.getTranscriptOps.mock.calls.length > 0 || snapshotCalls() >= 2);
    await waitFor(() => !controller.getState().resyncing);
    controller.close();
  });

  it('exposes terminal restore errors without retrying and allows manual recovery', async () => {
    vi.useFakeTimers();
    const { ApiError } = await import('../transport');
    const { controller, client } = await openController();
    try {
      client.snapshot.mockRejectedValueOnce(new ApiError({
        code: 40401, msg: 'Session was not found', data: null, request_id: 'request-example',
      }));
      await controller.resync();
      expect(controller.getState()).toMatchObject({
        resyncFailed: true, resyncing: false, resyncAttempt: 1,
        resyncError: { code: 40401, requestId: 'request-example', retryable: false, message: 'Session was not found (code 40401)' },
      });
      controller.handleSubscribeRejected();
      deliverResync(controller, { session_id: 'session_test', reason: 'history_rewritten', current_seq: 10 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.snapshot).toHaveBeenCalledTimes(2);
      await controller.resync();
      expect(client.snapshot).toHaveBeenCalledTimes(3);
      expect(controller.getState().resyncFailed).toBe(false);
      expect(controller.getState().resyncError).toBeUndefined();
    } finally {
      controller.close();
      vi.useRealTimers();
    }
  });

  it('marks a failed resync and retries with backoff until a snapshot lands', async () => {
    const { controller, client } = await openController();
    client.snapshot
      .mockRejectedValueOnce(new Error('held forever'))
      .mockResolvedValueOnce(snapshot());
    void controller.resync();
    await waitFor(() => controller.getState().resyncFailed);
    expect(controller.getState().resyncAttempt).toBe(1);
    await waitFor(() => !controller.getState().resyncFailed && !controller.getState().resyncing);
    expect(client.snapshot.mock.calls.length).toBeGreaterThanOrEqual(3);
    controller.close();
  });
});

describe('SessionController message closure', () => {
  it('rebuilds from a snapshot on event.session.history_rewritten', async () => {
    const { controller, client, socket } = await openController();
    client.snapshot.mockResolvedValue(
      snapshot({
        as_of_seq: 12,
        messages: {
          items: [
            {
              id: 'm-kept',
              session_id: 'session_test',
              role: 'user',
              content: [{ type: 'text', text: 'kept after the rewrite' }],
              created_at: '2026-01-01T00:00:00.000Z',
            },
          ],
          has_more: false,
        },
      }),
    );
    const calls = () => client.snapshot.mock.calls.length;
    const before = calls();
    deliverFrame(controller,
      frame(
        {
          type: 'event.session.history_rewritten',
          reason: 'edit_resend',
          target_message_id: 'm-gone',
        } as never,
        { seq: 12 },
      ),
    );
    await waitFor(() => calls() > before);
    await waitFor(() => !controller.getState().resyncing && !controller.getState().resyncFailed);
    // Resubscribed at the snapshot watermark; the truncated block list is the
    // snapshot's, not the pre-rewrite one.
    expect(socket.subscribe).toHaveBeenLastCalledWith(
      'session_test',
      { seq: 12, epoch: 'epoch-1' },
      expect.objectContaining({ '*': 'off', main: 'delta' }),
    );
    controller.close();
  });

  it('resyncs with rewrite marking on resync_required(history_rewritten)', async () => {
    const { controller, client } = await openController();
    const calls = () => client.snapshot.mock.calls.length;
    const before = calls();
    deliverResync(controller, {
      session_id: 'session_test',
      reason: 'history_rewritten',
      current_seq: 12,
      epoch: 'epoch-1',
    });
    await waitFor(() => calls() > before);
    await waitFor(() => !controller.getState().resyncing && !controller.getState().resyncFailed);
    expect(controller.getState().resyncFailed).toBe(false);
    controller.close();
  });

  it('editMessage posts full-replacement content with the cursor and resyncs', async () => {
    const { controller, client } = await openController();
    const calls = () => client.snapshot.mock.calls.length;
    const before = calls();
    await controller.editMessage('m-user', { text: 'rewritten' });
    expect(client.editMessage).toHaveBeenCalledWith('session_test', 'm-user', {
      operation_id: expect.any(String),
      content: [{ type: 'text', text: 'rewritten' }],
      expected_cursor: { seq: 10, epoch: 'epoch-1' },
      model: undefined,
      thinking: undefined,
      permission_mode: undefined,
      plan_gate: undefined,
      plan_mode: undefined,
    });
    // Proactive local resync — the repaint does not wait on the WS frame.
    await waitFor(() => calls() > before);
    controller.close();
  });

  it('regenerateMessage posts the cursor and resyncs', async () => {
    const { controller, client } = await openController();
    const calls = () => client.snapshot.mock.calls.length;
    const before = calls();
    await controller.regenerateMessage('m-assistant');
    expect(client.regenerateMessage).toHaveBeenCalledWith('session_test', 'm-assistant', {
      operation_id: expect.any(String),
      expected_cursor: { seq: 10, epoch: 'epoch-1' },
      model: undefined,
      thinking: undefined,
      permission_mode: undefined,
      plan_gate: undefined,
      plan_mode: undefined,
    });
    await waitFor(() => calls() > before);
    controller.close();
  });

  it('separates rewrite flights and uncertain retries for the same inherited message id', async () => {
    const { controller, client } = await openController();
    const failure = new Error('response body unavailable');
    try {
      client.editMessage.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
      const input = { text: 'same replacement', agentId: 'branch-a' };
      await expect(controller.editMessage('same', input)).rejects.toBe(failure);
      await expect(controller.editMessage('same', { ...input, agentId: 'main' })).rejects.toBe(failure);
      await expect(controller.editMessage('same', input)).rejects.toBe(failure);
      const [branch, main, retry] = client.editMessage.mock.calls;
      expect(branch).toEqual(['session_test', 'same', expect.objectContaining({ expected_cursor: { seq: 10, epoch: 'epoch-1' } }), 'branch-a']);
      expect(retry).toEqual(branch);
      expect(main![2].operation_id).not.toBe(branch![2].operation_id);
      await controller.regenerateMessage('same', { agentId: 'branch-b' });
      expect(client.regenerateMessage).toHaveBeenCalledWith('session_test', 'same', expect.objectContaining({ operation_id: expect.any(String) }), 'branch-b');
    } finally { controller.close(); }
  });

  it('shares one edit flight for concurrent identical clicks', async () => {
    const { controller, client } = await openController();
    const held = deferred<PromptSubmitResult>();
    const receipt: PromptSubmitResult = {
      prompt_id: 'p-flight', user_message_id: 'm-flight', status: 'running',
      content: [{ type: 'text', text: 'flight body' }], created_at: '2026-01-01T00:00:02.000Z',
    };
    client.editMessage.mockReturnValueOnce(held.promise);
    const input = { text: 'flight body' };
    const first = controller.editMessage('m-user', input);
    const second = controller.editMessage('m-user', input);
    await waitFor(() => client.editMessage.mock.calls.length === 1);
    held.resolve(receipt);
    await Promise.all([first, second]);
    expect(client.editMessage).toHaveBeenCalledExactlyOnceWith('session_test', 'm-user', expect.objectContaining({
      operation_id: expect.any(String),
      expected_cursor: { seq: 10, epoch: 'epoch-1' },
    }));
    controller.close();
  });

  it('shares an edit flight and preserves the full operation body after an unknown transport error', async () => {
    const { controller, client } = await openController();
    const attachment = { type: 'file' as const, file_id: 'f-retry', name: 'retry.txt', media_type: 'text/plain', size: 4 };
    const receipt = {
      prompt_id: 'p-retry', user_message_id: 'm-retry', status: 'running' as const,
      content: [{ type: 'text' as const, text: 'retry body' }, attachment], created_at: '2026-01-01T00:00:02.000Z',
    };
    client.editMessage.mockRejectedValueOnce(new TypeError('response body unavailable')).mockResolvedValueOnce(receipt);
    const input = { text: 'retry body', content: receipt.content };

    await expect(controller.editMessage('m-user', input)).rejects.toThrow('response body unavailable');
    await controller.editMessage('m-user', input);

    expect(client.editMessage).toHaveBeenCalledTimes(2);
    const firstBody = client.editMessage.mock.calls[0]![2];
    const secondBody = client.editMessage.mock.calls[1]![2];
    expect(firstBody).toEqual({
      operation_id: expect.any(String),
      content: receipt.content,
      expected_cursor: { seq: 10, epoch: 'epoch-1' },
      model: undefined,
      thinking: undefined,
      permission_mode: undefined,
      plan_gate: undefined,
      plan_mode: undefined,
    });
    expect(secondBody).toEqual(firstBody);
    controller.close();
  });

  it('retains a newer edit retry identity when an older overlapping edit is rejected', async () => {
    const { controller, client } = await openController();
    const older = deferred<PromptSubmitResult>();
    const newer = deferred<PromptSubmitResult>();
    const presentation = { spans: [{ start: 0, end: 7, kind: 'selection' as const, quote: 'context', comment: 'keep' }] };
    const content = [
      { type: 'text' as const, text: 'context\nnew body', presentation },
      { type: 'file' as const, file_id: 'f-overlap', name: 'draft.txt', media_type: 'text/plain', size: 4 },
      { type: 'image' as const, source: { kind: 'url' as const, url: 'https://example.test/draft.png' }, name: 'draft.png' },
    ];
    const receipt: PromptSubmitResult = {
      prompt_id: 'p-overlap', user_message_id: 'm-user', status: 'running',
      content, created_at: '2026-01-01T00:00:02.000Z',
    };
    client.editMessage.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise).mockResolvedValueOnce(receipt);
    const first = controller.editMessage('m-user', { text: 'old body' });
    const input = { text: 'context\nnew body', content, model: 'selected-model', thinking: 'high',
      permissionMode: 'manual' as const, planMode: true, planGate: 'gated' as const };
    const second = controller.editMessage('m-user', input);
    expect(client.editMessage).toHaveBeenCalledTimes(2);
    const firstBody = client.editMessage.mock.calls[0]![2];
    const secondBody = client.editMessage.mock.calls[1]![2];
    expect(firstBody.operation_id).toEqual(expect.any(String));
    expect(secondBody.operation_id).toEqual(expect.any(String));
    expect(secondBody.operation_id).not.toBe(firstBody.operation_id);
    expect(secondBody).toEqual({ operation_id: expect.any(String), content,
      expected_cursor: { seq: 10, epoch: 'epoch-1' }, model: 'selected-model', thinking: 'high',
      permission_mode: 'manual', plan_mode: true, plan_gate: 'gated' });

    const validation = new ApiError({ code: API_CODES.REQUEST_INVALID, msg: 'invalid old content', data: null });
    const rejectedFirst = expect(first).rejects.toBe(validation);
    older.reject(validation);
    await rejectedFirst;
    const unknown = new TypeError('new response body unavailable');
    const rejectedSecond = expect(second).rejects.toBe(unknown);
    newer.reject(unknown);
    await rejectedSecond;

    await controller.editMessage('m-user', input);
    expect(client.editMessage).toHaveBeenCalledTimes(3);
    expect(client.editMessage.mock.calls[2]![2]).toEqual(secondBody);
    controller.close();
  });

  it('drops a rejected validation operation so a corrected retry receives a new operation id', async () => {
    const { controller, client } = await openController();
    const validation = new ApiError({ code: API_CODES.REQUEST_INVALID, msg: 'invalid content', data: null });
    const receipt = {
      prompt_id: 'p-valid', user_message_id: 'm-valid', status: 'running' as const,
      content: [{ type: 'text' as const, text: 'valid retry' }], created_at: '2026-01-01T00:00:02.000Z',
    };
    client.editMessage.mockRejectedValueOnce(validation).mockResolvedValueOnce(receipt);
    const input = { text: 'valid retry' };

    await expect(controller.editMessage('m-user', input)).rejects.toBe(validation);
    await controller.editMessage('m-user', input);

    expect(client.editMessage).toHaveBeenCalledTimes(2);
    const firstBody = client.editMessage.mock.calls[0]![2];
    const secondBody = client.editMessage.mock.calls[1]![2];
    expect(firstBody.operation_id).toEqual(expect.any(String));
    expect(secondBody.operation_id).toEqual(expect.any(String));
    expect(secondBody.operation_id).not.toBe(firstBody.operation_id);
    expect(secondBody.expected_cursor).toEqual({ seq: 10, epoch: 'epoch-1' });
    controller.close();
  });

  it('assigns a new operation id after the cursor advances for the next rewrite', async () => {
    const { controller, client } = await openController();
    const calls = () => client.snapshot.mock.calls.length;
    const receipt = {
      prompt_id: 'p-cursor', user_message_id: 'm-cursor', status: 'running' as const,
      content: [{ type: 'text' as const, text: 'cursor retry' }], created_at: '2026-01-01T00:00:02.000Z',
    };
    client.editMessage.mockResolvedValue(receipt);
    const input = { text: 'cursor retry' };
    await controller.editMessage('m-user', input);
    await waitFor(() => calls() > 1);
    const firstBody = client.editMessage.mock.calls[0]![2];

    deliverFrame(controller, frame({ type: 'turn.ended', turnId: 1, reason: 'completed' } as never, { seq: 14 }));
    await controller.editMessage('m-user', input);

    const secondBody = client.editMessage.mock.calls[1]![2];
    expect(firstBody.operation_id).toEqual(expect.any(String));
    expect(secondBody.operation_id).toEqual(expect.any(String));
    expect(secondBody.operation_id).not.toBe(firstBody.operation_id);
    expect(secondBody.expected_cursor).toEqual({ seq: 14, epoch: 'epoch-1' });
    controller.close();
  });

  it('forwards explicit expectedCursor on editMessage and regenerateMessage and prunes completed rewrite entries on cursor advance', async () => {
    const { controller, client } = await openController();
    const receipt: PromptSubmitResult = {
      prompt_id: 'p-explicit', user_message_id: 'm-user', status: 'running',
      content: [{ type: 'text', text: 'huge edit' }], created_at: '2026-01-01T00:00:02.000Z',
    };
    client.editMessage.mockResolvedValue(receipt);
    client.regenerateMessage.mockResolvedValue(receipt);

    const pinnedCursor = { seq: 7, epoch: 'epoch-1' };
    await controller.editMessage('m-user', { text: 'huge edit', expectedCursor: pinnedCursor });
    expect(client.editMessage).toHaveBeenCalledWith('session_test', 'm-user', expect.objectContaining({
      expected_cursor: pinnedCursor,
    }));

    const rewrites = (controller as unknown as {
      messageRewrites: Map<string, { body?: unknown; flight?: Promise<unknown>; result?: unknown }>;
    }).messageRewrites;
    await controller.editMessage('m-user', { text: 'same cursor edit', expectedCursor: { seq: 10, epoch: 'epoch-1' } });
    expect(rewrites.size).toBe(1);
    const completedEntry = [...rewrites.values()][0]!;
    expect(completedEntry.result).toEqual(receipt);
    expect(completedEntry.body).toBeUndefined();

    deliverFrame(controller, frame({ type: 'turn.ended', turnId: 1, reason: 'completed' } as never, { seq: 14 }));
    expect(rewrites.size).toBe(0);

    await controller.regenerateMessage('m-assistant', { expectedCursor: { seq: 14, epoch: 'epoch-1' } });
    expect(client.regenerateMessage).toHaveBeenCalledWith('session_test', 'm-assistant', expect.objectContaining({
      expected_cursor: { seq: 14, epoch: 'epoch-1' },
    }));
    expect(rewrites.size).toBe(1);
    deliverFrame(controller, frame({ type: 'turn.ended', turnId: 2, reason: 'completed' } as never, { seq: 15 }));
    expect(rewrites.size).toBe(0);

    const indeterminate = new TypeError('connection dropped');
    client.editMessage.mockRejectedValueOnce(indeterminate);
    await expect(controller.editMessage('m-user', { text: 'retry me', expectedCursor: { seq: 15, epoch: 'epoch-1' } })).rejects.toBe(indeterminate);
    expect(rewrites.size).toBe(1);
    deliverFrame(controller, frame({ type: 'turn.ended', turnId: 3, reason: 'completed' } as never, { seq: 16 }));
    expect(rewrites.size).toBe(1);

    // Retrying with a newly confirmed expectedCursor supersedes the stale failed attempt's cursor.
    client.editMessage.mockResolvedValueOnce(receipt);
    await controller.editMessage('m-user', { text: 'retry me', expectedCursor: { seq: 16, epoch: 'epoch-1' } });
    expect(client.editMessage).toHaveBeenLastCalledWith('session_test', 'm-user', expect.objectContaining({
      expected_cursor: { seq: 16, epoch: 'epoch-1' },
    }));
    controller.close();
  });

  it('advances the message-closure cursor on durable session events, not volatile deltas', async () => {
    const { controller, client, socket } = await openController();
    expect(controller.getState().cursor).toEqual({ seq: 10, epoch: 'epoch-1' });
    deliverFrame(controller, {
      type: 'assistant.delta',
      seq: 10,
      epoch: 'epoch-1',
      volatile: true,
      session_id: 'session_test',
      timestamp: '2026-01-01T00:00:03.000Z',
      payload: { type: 'assistant.delta', turnId: 1, delta: 'x' },
    } as SessionEventFrame);
    expect(controller.getState().cursor).toEqual({ seq: 10, epoch: 'epoch-1' });
    deliverFrame(controller, {
      type: 'turn.ended',
      seq: 14,
      epoch: 'epoch-1',
      session_id: 'session_test',
      timestamp: '2026-01-01T00:00:04.000Z',
      payload: { type: 'turn.ended', turnId: 1, reason: 'completed' },
    } as SessionEventFrame);
    expect(controller.getState().cursor).toEqual({ seq: 14, epoch: 'epoch-1' });
    expect(socket.updateCursor).toHaveBeenCalledWith('session_test', { seq: 14, epoch: 'epoch-1' });
    await controller.regenerateMessage('m-assistant');
    expect(client.regenerateMessage).toHaveBeenCalledWith('session_test', 'm-assistant', {
      operation_id: expect.any(String),
      expected_cursor: { seq: 14, epoch: 'epoch-1' },
      model: undefined,
      thinking: undefined,
      permission_mode: undefined,
      plan_gate: undefined,
      plan_mode: undefined,
    });
    controller.close();
  });

  it('forkFromMessage sends the truncation pair and optional seed mode without expected_cursor, returning the new session', async () => {
    const { controller, client } = await openController();
    const fork = await controller.forkFromMessage('m-user');
    expect(client.forkSession).toHaveBeenCalledWith('session_test', {
      through_message_id: 'm-user',
      seed: undefined,
      creation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(fork.id).toBe('session_fork');

    await controller.forkFromMessage('m-user', 'fresh');
    expect(client.forkSession).toHaveBeenLastCalledWith('session_test', {
      through_message_id: 'm-user',
      seed: 'fresh',
      creation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });

    client.forkSession.mockRejectedValueOnce(new ApiError({ code: 50001, msg: 'timeout', data: null, source: 'transport' }));
    await expect(controller.forkFromMessage('m-user', 'compact')).rejects.toThrow('timeout');
    const retryBody = client.forkSession.mock.calls.at(-1)![1] as { creation_id: string; expected_cursor?: unknown };
    expect(retryBody.expected_cursor).toBeUndefined();
    (controller as unknown as { lastSeq: number }).lastSeq = 25;
    await controller.forkFromMessage('m-user', 'compact');
    expect(client.forkSession).toHaveBeenLastCalledWith('session_test', {
      through_message_id: 'm-user',
      seed: 'compact',
      creation_id: retryBody.creation_id,
    });
    controller.close();
  });

  it('refuses edit/regenerate while a resync is in flight', async () => {
    const { controller, client } = await openController();
    const held = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(held.promise);
    void controller.resync();
    await waitFor(() => controller.getState().resyncing);
    await expect(controller.editMessage('m1', { text: 'x' })).rejects.toThrow(/resync/i);
    await expect(controller.regenerateMessage('m1')).rejects.toThrow(/resync/i);
    expect(client.editMessage).not.toHaveBeenCalled();
    held.resolve(snapshot());
    await waitFor(() => !controller.getState().resyncing && !controller.getState().resyncFailed);
    controller.close();
  });
});

describe('SessionController transcript authority', () => {
  async function openTranscriptController(options: { rewriteResetTimeoutMs?: number } = {}) {
    const client = {
      getSession: vi.fn(async () => session),
      snapshot: vi.fn(async () => snapshot()),
      listPrompts: vi.fn(async () => ({ active: null, queued: [] })),
      listTasks: vi.fn(async () => ({ items: [] })),
      getSessionGoal: vi.fn(async () => null),
      listMessages: vi.fn(async () => ({ items: [], has_more: false })),
      getAgentTranscript: vi.fn(async (_sessionId: string, _agentId: string, _options: object): Promise<AgentTranscriptResponse> => ({
        agent_id: 'main',
        items: [],
        has_more: false,
        tasks: [],
        interactions: [],
        attachments: [],
        todos: [],
        prompts: [],
        meta: {},
      })),
      submitPrompt: vi.fn(),
      replacePrompt: vi.fn(),
      abortPrompt: vi.fn(async () => ({ aborted: true, at_seq: 1 })),
      abortTurn: vi.fn(async () => ({ aborted: true })),
      movePrompt: vi.fn(),
      steerPrompt: vi.fn(),
      steerPrompts: vi.fn(),
      timingPrompt: vi.fn(),
      holdPrompt: vi.fn(async (_id: string, target: string, body: { held: boolean }) => ({ prompt_id: target, held: body.held })),
      getTranscriptOps: vi.fn(async (): ReturnType<SessionViewFacade['transcript']['catchUp']> => ({
        session_id: 'session_test',
        agent_id: 'main',
        epoch: 'epoch-1',
        batches: [],
        through_seq: 0,
        complete: true,
      })),
    };
    const socket = {
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      updateCursor: vi.fn(),
      abort: vi.fn(),
      setTranscriptGrades: vi.fn(),
      restartGeneration: vi.fn(),
      updateTranscriptSince: vi.fn(),
      clearTranscriptSince: vi.fn(),
    };
    const { scheduler, flushAll } = manualScheduler();
    const view = fakeView(client, socket);
    const controller = new SessionController(
      client as unknown as KikiClient,
      view,
      'session_test',
      { scheduler, rewriteResetTimeoutMs: options.rewriteResetTimeoutMs },
    );
    await controller.open();
    return { controller, client, socket, view, flushAll };
  }

  it.each(['main', 'branch-a'])('recovers the %s rewrite and its session resync control without invalidating other timelines', async (target) => {
    const { controller, client, view, flushAll } = await openTranscriptController();
    const agents = ['main', 'branch-a', 'branch-b'];
    const subscribe = vi.spyOn(view, 'subscribe');
    try {
      for (const id of agents) {
        controller.retainAgentView(`view-${id}`, id, 'delta');
        controller.handleTranscript(resetEvent(id, emptySnapshot({ items: [makeTurn('t1', 1, { prompt: `original ${id}` })] }), 4));
      }
      flushAll();
      for (const agentId of agents) {
        client.submitPrompt.mockResolvedValueOnce({ prompt_id: 'stale', user_message_id: 'stale', status: 'queued', created_at: FIXED_AT,
          content: [{ type: 'text', text: `local ${agentId}` }] });
        await controller.sendPrompt({ text: `local ${agentId}`, promptId: 'stale', agentId });
      }
      const others = agents.filter(id => id !== target);
      const before = others.map(id => controller.getAgentState(id));
      const cursor = { seq: 16, epoch: 'epoch-1' };
      const reset = { ...resetEvent(target, emptySnapshot({ items: [makeTurn('t1', 1, { prompt: 'replacement' })] }), 1), cursor: { seq: 1, epoch: 'new' } };
      if (target !== 'main') controller.handleTranscript(reset);
      client.snapshot.mockResolvedValue(snapshot({ as_of_seq: 16 }));
      controller.handleSignal({ type: 'historyRewritten', agentId: target, reason: 'edit_resend', targetMessageId: 't1', cursor, generation: 1 });
      controller.handleSignal({ type: 'resyncRequired', reason: 'history_rewritten', currentSessionCursor: cursor, generation: 1 });
      if (target === 'main') controller.handleTranscript(reset, 1);
      await waitFor(() => !controller.getState().resyncing);
      flushAll();
      expect(controller.getState().cursor).toEqual(cursor);
      expect(controller.getAgentState(target).blocks).toContainEqual(expect.objectContaining({ text: 'replacement' }));
      expect(controller.getAgentState(target).transcriptReady).toBe(true);
      expect(controller.getAgentState(target).queuedPromptIds).toEqual(['stale']);
      expect(subscribe).toHaveBeenCalledOnce();
      for (const [index, id] of others.entries()) {
        expect(controller.getAgentState(id).transcriptReady).toBe(true);
        expect(controller.getAgentState(id).blocks).toBe(before[index]!.blocks);
        expect(controller.getAgentState(id).queuedPromptIds).toEqual(['stale']);
        expect(controller.getAgentState(id).transcriptResetVersion).toBe(before[index]!.transcriptResetVersion);
        expect(subscribe.mock.calls[0]![0].transcriptSince?.[id]).toEqual({ seq: 4, epoch: 'epoch-canonical' });
      }
    } finally { controller.close(); }
  });

  it('refreshes session metadata when an externally submitted turn finishes', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    try {
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ streaming: true }), 1));
      flushAll();
      expect(controller.getState().busy).toBe(true);
      const updated = { ...session, title: 'Updated externally', agent_config: { model: 'large' }, updated_at: '2026-02-01T00:00:00Z' };
      client.getSession.mockResolvedValueOnce(updated);
      controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: {
        kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, endedAt: '2026-01-01T00:00:02Z',
      } }, { op: 'meta.merge', meta: { activity: 'idle', agent: { phase: { kind: 'ended', turnId: 1, reason: 'completed', at: 2000 } } } }], 2));
      flushAll();
      await waitFor(() => controller.getState().session?.title === 'Updated externally');
      expect(client.getSession).toHaveBeenCalledWith('session_test');
      expect(controller.getState()).toMatchObject({ busy: false, model: 'large', session: { title: 'Updated externally' } });
    } finally {
      controller.close();
    }
  });

  it('waits for a pending resync before starting an older read', async () => {
    const { controller, client } = await openTranscriptController();
    try {
      controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: 'cursor-2' }), 1, true));
      const heldSnapshot = deferred<SessionSnapshotResponse>();
      const heldPage = deferred<AgentTranscriptResponse>();
      client.snapshot.mockReturnValueOnce(heldSnapshot.promise);
      client.getAgentTranscript.mockReturnValueOnce(heldPage.promise);
      const resync = controller.resync();
      await waitFor(() => controller.getState().resyncing);
      const older = controller.loadOlderHistory();
      await Promise.resolve();
      expect(client.getAgentTranscript).not.toHaveBeenCalled();
      heldSnapshot.resolve(snapshot());
      await resync;
      heldPage.resolve({ agent_id: 'main', items: [historyTurn(1)], has_more: false, coverage: { kind: 'full', hasMoreOlder: false } });
      await expect(older).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(1);
    } finally { controller.close(); }
  });

  it('reports an older read that waited for a resync that failed', async () => {
    const { controller, client } = await openTranscriptController();
    try {
      controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: 'cursor-2' }), 1, true));
      const heldSnapshot = deferred<SessionSnapshotResponse>();
      client.snapshot.mockReturnValueOnce(heldSnapshot.promise);
      const resync = controller.resync();
      await waitFor(() => controller.getState().resyncing);
      const older = controller.loadOlderHistory();
      heldSnapshot.reject(new ApiError({ code: 40300, msg: 'Session restore refused', data: null }));
      await resync;
      await expect(older).resolves.toEqual({ kind: 'failed', changed: false });
      expect(client.getAgentTranscript).not.toHaveBeenCalled();
      expect(controller.getState().resyncFailed).toBe(true);
      expect(controller.getState()).toMatchObject({ loadingOlder: false, olderError: controller.getState().resyncError?.message });
      expect(controller.getState().olderError).toEqual(expect.any(String));
    } finally { controller.close(); }
  });

  it('keeps an older read across the resyncs its stale pages ask for, one at a time and backing off between them', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: 'cursor-2' }), 1, true));
    const resyncingAtRead: boolean[] = [];
    client.getAgentTranscript.mockImplementation(async () => {
      resyncingAtRead.push(controller.getState().resyncing);
      return resyncingAtRead.length <= 4
        ? { agent_id: 'main', items: [], has_more: true, read: { source: 'cold' as const, readiness: 'partial' as const, stale: { reason: 'source_changed' as const, retry: 'resync' as const } } }
        : { agent_id: 'main', items: [historyTurn(1)], has_more: false, coverage: { kind: 'full' as const, hasMoreOlder: false as const } };
    });
    const snapshotsBefore = client.snapshot.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const older = controller.loadOlderHistory();
      await vi.advanceTimersByTimeAsync(0);
      expect(resyncingAtRead).toHaveLength(1);
      for (const ms of [80, 160, 320, 640]) {
        const before = resyncingAtRead.length;
        await vi.advanceTimersByTimeAsync(ms - 1);
        expect(resyncingAtRead).toHaveLength(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(resyncingAtRead).toHaveLength(before + 1);
      }
      await expect(older).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(resyncingAtRead).toEqual([false, false, false, false, false]);
      expect(client.snapshot.mock.calls.length - snapshotsBefore).toBe(4);
      expect(historyTexts(controller)).toEqual(['History 1', 'History 2']);
    } finally {
      vi.useRealTimers();
      controller.close();
    }
  });

  it('retries an older read cancelled by a later resync', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: 'cursor-2' }), 1, true));
    const firstPage = deferred<AgentTranscriptResponse>();
    const secondPage = deferred<AgentTranscriptResponse>();
    client.getAgentTranscript.mockReturnValueOnce(firstPage.promise).mockReturnValueOnce(secondPage.promise);
    const older = controller.loadOlderHistory();
    await waitFor(() => client.getAgentTranscript.mock.calls.length === 1);
    const heldSnapshot = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(heldSnapshot.promise);
    const resync = controller.resync();
    await waitFor(() => controller.getState().resyncing);
    firstPage.resolve({ agent_id: 'main', items: [historyTurn(1)], has_more: false, coverage: { kind: 'full', hasMoreOlder: false } });
    heldSnapshot.resolve(snapshot());
    await resync;
    await waitFor(() => client.getAgentTranscript.mock.calls.length === 2);
    secondPage.resolve({ agent_id: 'main', items: [historyTurn(1)], has_more: false, coverage: { kind: 'full', hasMoreOlder: false } });
    try {
      await expect(older).resolves.toEqual({ kind: 'exhausted', changed: true });
    } finally { controller.close(); }
  });

  it('cancels an already-aborted older read while resync is in flight', async () => {
    const { controller, client } = await openTranscriptController();
    const heldSnapshot = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(heldSnapshot.promise);
    const resync = controller.resync();
    await waitFor(() => controller.getState().resyncing);
    const abort = new AbortController();
    abort.abort();
    try {
      await expect(controller.loadOlderHistory('main', abort.signal)).resolves.toEqual({ kind: 'cancelled', changed: false });
      expect(client.getAgentTranscript).not.toHaveBeenCalled();
    } finally {
      heldSnapshot.resolve(snapshot());
      await resync;
      controller.close();
    }
  });

  it.each(['close', 'suspend'] as const)('cancels an older waiter immediately when %s interrupts a queued rewrite resync', async (action) => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: 'cursor-2' }), 1, true));
    const heldSnapshot = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(heldSnapshot.promise);
    const resync = controller.resync();
    await waitFor(() => controller.getState().resyncing);
    void controller.resync({ rewrite: true });
    const older = controller.loadOlderHistory();
    await Promise.resolve();
    expect(client.getAgentTranscript).not.toHaveBeenCalled();
    if (action === 'close') controller.close();
    else controller.suspend();
    await expect(older).resolves.toEqual({ kind: 'cancelled', changed: false });
    expect(client.getAgentTranscript).not.toHaveBeenCalled();
    heldSnapshot.resolve(snapshot());
    await resync;
  });

  it('accepts a repaired orphan at the same cursor after an empty preparing page and then reaches earlier turns', async () => {
    const { controller, client } = await openTranscriptController();
    const orphan: import('@kiki/transcript').TranscriptTurn = { kind: 'turn', turnId: 't7', ordinal: 7, state: 'completed', origin: { kind: 'other' },
      steps: [{ kind: 'step', stepId: 's7', turnId: 't7', ordinal: 1, state: 'completed', frames: [{ kind: 'text', frameId: 'a7', role: 'assistant', text: 'Retained response' }] }] };
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [orphan], olderCursor: 'bound-t7' }), 1, true));
    const recovered = { ...orphan, origin: { kind: 'user' as const }, prompt: 'Recovered opening', promptId: 'p7', startedAt: '2026-01-01T00:00:00Z', steps: [] };
    client.getAgentTranscript
      .mockResolvedValueOnce({ agent_id: 'main', items: [], has_more: true, next_cursor: 'bound-t7', read: { source: 'cold', readiness: 'preparing' } })
      .mockResolvedValueOnce({ agent_id: 'main', items: [recovered], has_more: true, next_cursor: 'bound-t7', read: { source: 'cold', readiness: 'partial' } })
      .mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(6)], has_more: false, coverage: { kind: 'unknown', hasMoreOlder: true } });
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
      expect(controller.getState().hasMoreHistory).toBe(true);
      expect(historyTexts(controller)).toEqual(['Recovered opening']);
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
      expect(historyTexts(controller)).toEqual(['History 6', 'Recovered opening']);
      expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'Retained response' }));
      expect(controller.getState()).toMatchObject({ hasMoreHistory: false, historyCoverageKind: 'unknown' });
      expect(await controller.loadOlderMessages()).toBe(false);
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(3);
    } finally { controller.close(); }
  });

  it.each(['main', 'child-1'])('backs off an unchanged preparing %s continuation, resets on progress and stops waiting when cancelled', async (agentId) => {
    const { controller, client } = await openTranscriptController();
    if (agentId !== 'main') controller.retainAgentView('timeline', agentId, 'delta');
    const state = () => controller.getAgentState(agentId);
    controller.handleTranscript(resetEvent(agentId, emptySnapshot({ items: [historyTurn(9)], olderCursor: 'bound' }), 1, true));
    let continuation = 'slice-1';
    client.getAgentTranscript.mockImplementation(async () => ({ agent_id: agentId, items: [], has_more: true, next_cursor: continuation,
      read: { source: 'cold' as const, readiness: 'preparing' as const } }));
    const calls = () => client.getAgentTranscript.mock.calls.length;
    const expectNextReadAfter = async (ms: number) => {
      const before = calls();
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(calls()).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls()).toBe(before + 1);
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reader = new AbortController();
    try {
      const older = controller.loadOlderHistory(agentId, reader.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls()).toBe(1);
      // bound -> slice-1 moved the continuation; slice-1 handed back again
      // does not, so each repeat waits twice as long, up to one second.
      for (const ms of [80, 160, 320, 640, 1000]) await expectNextReadAfter(ms);
      continuation = 'slice-2';
      await expectNextReadAfter(1000);
      await expectNextReadAfter(80);
      expect(client.getAgentTranscript.mock.calls.at(-1)?.[2]).toMatchObject({ beforeItem: 'slice-2' });
      expect(state().loadingOlder).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      const sent = calls();
      reader.abort();
      await expect(older).resolves.toEqual({ kind: 'cancelled', changed: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls()).toBe(sent);
      expect(state()).toMatchObject({ loadingOlder: false, olderError: undefined });
    } finally {
      vi.useRealTimers();
      controller.close();
    }
  });

  it('repairs an orphan opening from a continuation without replacing its live steps or a newer message', async () => {
    const { controller, client } = await openTranscriptController();
    const orphan: import('@kiki/transcript').TranscriptTurn = { kind: 'turn', turnId: 't7', ordinal: 7, state: 'completed', origin: { kind: 'other' },
      steps: [{ kind: 'step', stepId: 's7', turnId: 't7', ordinal: 1, state: 'completed', frames: [{ kind: 'text', frameId: 'a7', role: 'assistant', text: 'Retained assistant response' }] }] };
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [orphan, historyTurn(8)] }), 1, true));
    const recovered = { ...orphan, origin: { kind: 'user' as const }, prompt: 'Recovered opening', promptId: 'p7', startedAt: '2026-01-01T00:00:00Z', steps: [] };
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [recovered], has_more: false,
      coverage: { kind: 'full', hasMoreOlder: false } });
    expect(await controller.loadOlderMessages()).toBe(true);
    expect(controller.getState().blocks.filter(block => block.kind === 'user').map(block => block.text)).toEqual(['Recovered opening', 'History 8']);
    expect(controller.getState().blocks).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'assistant', text: 'Retained assistant response' })]));
    controller.close();
  });

  it('keeps an older page whole with its ContentRefs instead of trimming it to a preview to read again', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const ref = { source: { kind: 'turn' as const, id: 'older' }, path: ['prompt'], revision: 'preview-revision', kind: 'text' as const, offset: 4000, total: 8000 };
    const older = { kind: 'turn' as const, turnId: 'older', ordinal: 0, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'x'.repeat(4000), steps: [], contentRefs: [ref] };
    const newest = { kind: 'turn' as const, turnId: 'newest', ordinal: 1, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'Newest', steps: [] };
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [newest], olderCursor: 'page-newest' }), 1, true));
    client.getAgentTranscript.mockResolvedValue({ agent_id: 'main', items: [older], has_more: false });
    await controller.loadOlderMessages();
    flushAll();
    const release = controller.retainHistoryPreview('main', 'older');
    try {
      expect(controller.contentRefsFor('main', ref.source)).toEqual([ref]);
      expect(controller.getState().blocks.find((block) => block.kind === 'user' && block.turnId === 'older')).toMatchObject({ text: older.prompt });
      expect(client.getAgentTranscript).toHaveBeenCalledExactlyOnceWith('session_test', 'main',
        { beforeItem: 'page-newest', beforeTurn: undefined, pageSize: 40 });
      expect(controller.getState()).toMatchObject({ hasMoreHistory: false, incompleteTurnIds: [] });
    } finally { release(); }
    controller.close();
  });

  async function openEntityController(entities: NonNullable<SessionViewFacade['transcript']['entities']>) {
    let signal: Parameters<SessionViewFacade['subscribe']>[1] | undefined;
    const view = {
      snapshot: vi.fn(async () => snapshot()),
      transcript: { page: vi.fn(), catchUp: vi.fn(), entities },
      subscribe: (_input: unknown, onSignal: Parameters<SessionViewFacade['subscribe']>[1]) => {
        signal = onSignal;
        return { updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} };
      },
    } as unknown as SessionViewFacade;
    const { scheduler, flushAll } = manualScheduler();
    const controller = new SessionController({} as KikiClient, view, 'session_test', { scheduler });
    await controller.open();
    const deliver = (event: TranscriptEvent) => { signal!({ type: 'transcript', event, generation: 1 }); };
    return { controller, entities, deliver, flushAll };
  }

  it.each([
    { origin: { kind: 'cron' as const }, promptId: 'p-cron' },
    { origin: { kind: 'other' as const, payload: { kind: 'agent_message', senderAgentId: 'peer' } }, promptId: 'p-mailbox' },
  ])('aborts an in-flight $origin.kind turn with no visible prompt', async ({ origin, promptId }) => {
    const { controller, client } = await openTranscriptController();
    await controller.abortActive();
    expect(client.abortPrompt).not.toHaveBeenCalled();

    controller.handleTranscript(resetEvent('main', emptySnapshot({
      items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin, promptId, steps: [] }],
      prompts: [],
    }), 1));
    expect(controller.getState()).toMatchObject({
      busy: true,
      activePromptId: undefined,
      abortablePromptId: promptId,
    });
    await controller.abortActive();
    expect(client.abortPrompt).toHaveBeenCalledExactlyOnceWith('session_test', promptId);
    expect(client.listPrompts).not.toHaveBeenCalled();

    controller.handleTranscript(resetEvent('main', emptySnapshot(), 2));
    expect(controller.getState().abortablePromptId).toBeUndefined();
    await controller.abortActive();
    expect(client.abortPrompt).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('aborts a task-notification turn without a prompt through its exact turn id', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({
      items: [{ kind: 'turn', turnId: 't7', ordinal: 7, state: 'running', origin: { kind: 'other', payload: { kind: 'task_notification' } }, steps: [] }],
      prompts: [],
    }), 1));
    expect(controller.getState()).toMatchObject({ busy: true, activePromptId: undefined, abortablePromptId: undefined, abortableTurnId: 7 });
    await controller.abortActive();
    expect(client.abortTurn).toHaveBeenCalledExactlyOnceWith('session_test', 7);
    expect(client.abortPrompt).not.toHaveBeenCalled();
    controller.handleTranscript(resetEvent('main', emptySnapshot(), 2));
    expect(controller.getState().abortableTurnId).toBeUndefined();
    await controller.abortActive();
    expect(client.abortTurn).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('still aborts a visible user prompt through the same endpoint', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', userTurnSnapshot({ streaming: true }), 1));
    await controller.abortActive();
    expect(client.abortPrompt).toHaveBeenCalledExactlyOnceWith('session_test', 'p-canonical-1');
    controller.close();
  });

  it('restores an unanswered prompt and its attachments once without replacing an existing draft', async () => {
    resetDraftMemoryForTests();
    resetComposerMemoryForTests();
    const { controller, client } = await openTranscriptController();
    const content: MessageContent[] = [
      { type: 'text', text: 'original prompt' },
      { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      { type: 'file', file_id: 'example-file', name: 'report.txt', media_type: 'text/plain', size: 5 },
    ];
    const canonical = userTurnSnapshot({ streaming: true, assistantText: '', prompt: 'original prompt' });
    controller.handleTranscript(resetEvent('main', { ...canonical, prompts: canonical.prompts.map((prompt) => ({ ...prompt, content })) }, 1));
    writeDraft('session_test', 'unsent follow-up');
    const listener = vi.fn();
    const unsubscribe = subscribeDraftAppends(listener);
    const stopRestoring = controller.subscribeInterruptedPrompt((parts) => restorePromptToDraft('session_test', parts));
    try {
      await Promise.all([controller.abortActive(), controller.abortActive()]);
      await controller.abortActive();
      expect(readDraft('session_test')).toBe('unsent follow-up\n\noriginal prompt');
      expect(buildPromptContent('', readComposerState('session_test').attachments ?? [])).toEqual(content.slice(1));
      expect(listener).toHaveBeenCalledOnce();
      expect(client.abortPrompt).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      stopRestoring();
      controller.close();
      resetDraftMemoryForTests();
      resetComposerMemoryForTests();
    }
  });

  it.each(['answered', 'steered', 'tool-started', 'missing-content', 'abort-failed', 'completed-race', 'reply-race'] as const)('does not refill a %s prompt', async (condition) => {
    resetDraftMemoryForTests();
    const { controller, client } = await openTranscriptController();
    const canonical = userTurnSnapshot({ streaming: true, assistantText: condition === 'answered' ? 'reply' : '' });
    const turn = canonical.items[0];
    if (condition === 'tool-started' && turn?.kind === 'turn') turn.steps[0]!.frames.push({
      kind: 'tool', frameId: 'example-tool', toolCallId: 'example-call', name: 'Read', state: 'running',
    });
    const prepared = condition === 'steered'
      ? { ...canonical, prompts: canonical.prompts.map((prompt) => ({ ...prompt, steeredAt: '2026-01-01T00:00:01.000Z' })) }
      : condition === 'missing-content'
        ? { ...canonical, prompts: canonical.prompts.map((prompt) => ({ ...prompt, content: undefined })) }
        : canonical;
    controller.handleTranscript(resetEvent('main', prepared, 1));
    writeDraft('session_test', 'keep my edits');
    const restored = vi.fn();
    const unsubscribe = controller.subscribeInterruptedPrompt(restored);
    if (condition === 'abort-failed') client.abortPrompt.mockRejectedValueOnce(new Error('abort unavailable'));
    if (condition === 'completed-race') client.abortPrompt.mockResolvedValueOnce({ aborted: false, at_seq: 2 });
    if (condition === 'reply-race') client.abortPrompt.mockImplementationOnce(async () => {
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ streaming: true, assistantText: 'late reply' }), 2));
      return { aborted: true, at_seq: 2 };
    });
    try {
      if (condition === 'abort-failed') await expect(controller.abortActive()).rejects.toThrow('abort unavailable');
      else await controller.abortActive();
      expect(readDraft('session_test')).toBe('keep my edits');
      expect(restored).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      controller.close();
      resetDraftMemoryForTests();
    }
  });

  it('keeps independent delta views beside the focus lease and lowers a child when its last delta lease goes', async () => {
    const { controller, socket } = await openTranscriptController();
    controller.setFocusedAgent('focused-child');
    controller.retainAgentView('left', 'child-1', 'delta');
    controller.retainAgentView('right', 'child-2', 'delta');
    controller.retainAgentView('row', 'child-2', 'turn');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenCalledExactlyOnceWith('session_test', {
      '*': 'off', main: 'turn', 'focused-child': 'delta', 'child-1': 'delta', 'child-2': 'delta',
    });
    controller.releaseAgentView('left');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', {
      '*': 'off', main: 'turn', 'focused-child': 'delta', 'child-2': 'delta',
    });
    controller.setFocusedAgent('main');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', {
      '*': 'off', main: 'delta', 'child-2': 'delta',
    });
    // The last delta lease on child-2 goes; its turn lease still holds it at turn.
    controller.updateAgentView('right', 'off');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', {
      '*': 'off', main: 'delta', 'child-2': 'turn',
    });
    controller.releaseAgentView('row');
    controller.setFocusedAgent(undefined);
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'turn' });
    controller.close();
  });

  it('uses the highest same-agent demand without reinitializing a second view', async () => {
    const { controller, client, socket } = await openTranscriptController();
    controller.retainAgentView('route', 'child-1', 'delta');
    controller.handleTranscript(resetEvent('child-1', userTurnSnapshot({ assistantText: 'shared' }), 1));
    const initialized = controller.getAgentState('child-1');
    const calls = socket.setTranscriptGrades.mock.calls.length;
    controller.retainAgentView('tab', 'child-1', 'delta');
    controller.retainAgentView('tab', 'child-1', 'delta');
    controller.updateAgentView('route', 'block');
    controller.releaseAgentView('route');
    expect(socket.setTranscriptGrades).toHaveBeenCalledTimes(calls);
    expect(controller.getAgentState('child-1')).toBe(initialized);
    expect(client.snapshot).toHaveBeenCalledTimes(1);
    expect(socket.subscribe).toHaveBeenCalledTimes(1);
    expect(client.getAgentTranscript).not.toHaveBeenCalled();
    controller.retainAgentView('inspector', 'child-1', 'block');
    controller.releaseAgentView('tab');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'delta', 'child-1': 'block' });
    controller.updateAgentView('inspector', 'turn');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'delta', 'child-1': 'turn' });
    controller.releaseAgentView('inspector');
    await Promise.resolve();
    const releasedCalls = socket.setTranscriptGrades.mock.calls.length;
    controller.releaseAgentView('inspector');
    controller.updateAgentView('inspector', 'delta');
    expect(socket.setTranscriptGrades).toHaveBeenCalledTimes(releasedCalls);
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'delta' });
    controller.close();
  });

  it.each([undefined, 'child-1'])('serves main through getAgentState and subscribeAgent like any other agent without new demand (focus %s)', async (focus) => {
    const { controller, socket } = await openTranscriptController();
    controller.setFocusedAgent(focus);
    await Promise.resolve();
    const gradeWrites = socket.setTranscriptGrades.mock.calls.length;
    const viaAgent = vi.fn();
    const viaMain = vi.fn();
    const offAgent = controller.subscribeAgent('main', viaAgent);
    const offMain = controller.subscribe(viaMain);
    try {
      await Promise.resolve();
      // Listening adds no demand, so observing main changes no grade and
      // starts no re-attach.
      expect(socket.setTranscriptGrades).toHaveBeenCalledTimes(gradeWrites);
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'hello' }), 2));
      expect(controller.getAgentState('main')).toBe(controller.getState());
      expect(controller.getAgentState('main').blocks.some((block) => block.kind === 'assistant' && block.text === 'hello')).toBe(true);
      expect(viaMain).toHaveBeenCalled();
      expect(viaAgent).toHaveBeenCalledTimes(viaMain.mock.calls.length);
      offAgent();
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'again' }), 3));
      expect(viaAgent.mock.calls.length).toBeLessThan(viaMain.mock.calls.length);
      await Promise.resolve();
      expect(socket.setTranscriptGrades).toHaveBeenCalledTimes(gradeWrites);
    } finally {
      offMain();
      controller.close();
    }
  });

  it('requests nothing for 511 hidden tabs whose leases dropped to off while they were listened to', async () => {
    const { controller, socket } = await openTranscriptController();
    const releases = Array.from({ length: 511 }, (_, index) => {
      const agentId = `child-${index}`;
      controller.retainAgentView(`tab-${index}`, agentId, 'delta');
      return controller.subscribeAgent(agentId, vi.fn());
    });
    await Promise.resolve();
    for (let index = 0; index < 511; index++) controller.updateAgentView(`tab-${index}`, 'off');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'delta' });
    for (const release of releases) release();
    controller.close();
  });

  it('retargets a view, and neither a listener nor an off lease adds demand', async () => {
    const { controller, socket } = await openTranscriptController();
    const off = controller.subscribeAgent('child-1', vi.fn());
    controller.retainAgentView('tab', 'child-1', 'delta');
    controller.retainAgentView('tab', 'child-2', 'block');
    controller.retainAgentView('main-view', 'main', 'off');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenCalledExactlyOnceWith('session_test', {
      '*': 'off', main: 'delta', 'child-2': 'block',
    });
    expect(() => controller.retainAgentView('wildcard', '*', 'off')).toThrow('concrete agent ID');
    expect(() => controller.retainAgentView('', 'child-1', 'delta')).toThrow('view ID');
    off();
    controller.close();
    await Promise.resolve();
    const calls = socket.setTranscriptGrades.mock.calls.length;
    controller.retainAgentView('late', 'child-1', 'delta');
    controller.updateAgentView('tab', 'delta');
    controller.releaseAgentView('tab');
    await Promise.resolve();
    expect(socket.setTranscriptGrades).toHaveBeenCalledTimes(calls);
  });

  it('keeps main at turn while a child page is open and raises it once, to delta, on return', async () => {
    const { controller, socket } = await openTranscriptController();
    try {
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'before' }), 2));
      expect(controller.getState().transcriptReady).toBe(true);
      const mainGrades = () => socket.setTranscriptGrades.mock.calls.map(([, grades]) => (grades as Record<string, string>)['main']);
      // Opening a child page: its workspace lease and the page's focus, in one commit.
      controller.retainAgentView('workspace:child-1', 'child-1', 'delta');
      controller.setFocusedAgent('child-1');
      await Promise.resolve();
      expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'turn', 'child-1': 'delta' });
      // Main keeps receiving turn-level ops meanwhile; they advance its cursor.
      controller.handleTranscript(opsEvent('main', [{ op: 'meta.merge', meta: { activity: 'idle' } }], 3));
      controller.flushFrames();
      expect(controller.getAgentTranscriptCursor('main')?.seq).toBe(3);
      expect(controller.getState().transcriptReady).toBe(true);
      // Returning to main.
      controller.releaseAgentView('workspace:child-1');
      controller.setFocusedAgent('main');
      await Promise.resolve();
      expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'delta' });
      expect(mainGrades()).toEqual(['turn', 'delta']);
      // The baseline main holds is only as good as turn now, but main was
      // built at delta before: it shows what it holds while the raised
      // baseline is on its way, and that baseline is applied even at the
      // cursor main already reached at turn grade.
      expect(controller.getState()).toMatchObject({ transcriptReady: true, refreshing: true });
      expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'before' }));
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'after' }), 3));
      expect(controller.getState()).toMatchObject({ transcriptReady: true, refreshing: false });
      expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'after' }));
    } finally { controller.close(); }
  });

  it('settles a raised timeline refresh and surfaces an unrecoverable attachment failure', async () => {
    const { controller } = await openTranscriptController();
    try {
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'last known answer' }), 2));
      controller.retainAgentView('workspace:child-1', 'child-1', 'delta');
      controller.setFocusedAgent('child-1');
      await Promise.resolve();
      controller.releaseAgentView('workspace:child-1');
      controller.setFocusedAgent('main');
      await Promise.resolve();
      expect(controller.getState().refreshing).toBe(true);
      controller.handleSignal({ type: 'protocolError', generation: 1, recoverable: false, detail: 'Session view attachment failed' });
      expect(controller.getState()).toMatchObject({
        refreshing: false, resyncing: false, resyncFailed: true,
        resyncError: { message: 'Session view attachment failed', retryable: false },
      });
      expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'last known answer' }));
      controller.setFocusedAgent('child-1');
      await Promise.resolve();
      controller.setFocusedAgent('main');
      await Promise.resolve();
      expect(controller.getState().refreshing).toBe(false);
    } finally { controller.close(); }
  });

  it('returning to main shows what it holds at once, marks only the turns updated while lowered, and refreshes them', async () => {
    const { controller, client, socket } = await openTranscriptController();
    const turn = (ordinal: number, text: string, state: 'running' | 'completed' = 'completed') => ({ ...answeredTurn(ordinal, text), state,
      endedAt: state === 'running' ? undefined : '2026-01-01T00:00:01.000Z' });
    const raisedReset = (items: readonly import('@kiki/transcript').TranscriptTurn[], seq: number): TranscriptEvent => ({
      type: 'transcript.reset', session_id: 'session_test', agent_id: 'main', grade: 'delta',
      snapshot: emptySnapshot({ items: [...items], hasMoreOlder: true }),
      coverage: { kind: 'tail', fromTurnId: items[0]!.turnId, throughTurnId: items.at(-1)!.turnId, hasMoreOlder: true },
      cursor: { seq, epoch: 'epoch-canonical' },
    });
    try {
      controller.handleTranscript(raisedReset([turn(0, 'zero'), turn(1, 'one'), turn(2, 'half an ans', 'running')], 2));
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [turn(-1, 'older')].map((item) => ({ ...item, turnId: 't-older', ordinal: -1 })), has_more: false });
      // History read before leaving.
      expect(await controller.loadOlderMessages()).toBe(true);
      controller.retainAgentView('workspace:child-1', 'child-1', 'delta');
      controller.setFocusedAgent('child-1');
      await Promise.resolve();
      // At turn grade only headers arrive: the running turn ends, a new one starts.
      const { steps: _ended, ...ended } = turn(2, 'unused');
      const { steps: _started, ...started } = turn(3, 'unused', 'running');
      controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: ended }, { op: 'turn.upsert', turn: started }], 3));
      controller.flushFrames();
      expect(controller.getState()).toMatchObject({ transcriptReady: true, incompleteTurnIds: ['t2', 't3'] });
      controller.releaseAgentView('workspace:child-1');
      controller.setFocusedAgent('main');
      await Promise.resolve();
      expect(socket.setTranscriptGrades).toHaveBeenLastCalledWith('session_test', { '*': 'off', main: 'delta' });
      // Shown at once from what is held; the untouched turns are complete.
      expect(controller.getState()).toMatchObject({ transcriptReady: true, refreshing: true, incompleteTurnIds: ['t2', 't3'],
        turnGaps: { t2: { at: 'turn', reason: 'stale' }, t3: { at: 'turn', reason: 'stale' } } });
      expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'one' }));
      // A turn marked stale is not read while the raised baseline is on its way.
      const lease = controller.beginContentRead('main', { kind: 'turn', id: 't2' }, ['steps']);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(1);
      // The raised baseline at the cursor main reached at turn grade is applied.
      controller.handleTranscript(raisedReset([turn(3, 'three')], 3));
      expect(controller.getState()).toMatchObject({ transcriptReady: true, refreshing: false, incompleteTurnIds: ['t2'] });
      expect(historyTexts(controller)).toEqual(['prompt -1', 'prompt 0', 'prompt 1', 'prompt 2', 'prompt 3']);
      // Then the stale turn is read and complete again.
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [turn(2, 'the whole answer')], has_more: true });
      await waitFor(() => controller.getState().incompleteTurnIds.length === 0);
      expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'assistant', turnId: 't2', text: 'the whole answer' }));
      expect(controller.getState().turnGaps).toEqual({});
      lease.release();
    } finally { controller.close(); }
  });

  it('does not let a stale ready clear refreshing while a queued grade raise microtask is still pending', async () => {
    const { controller } = await openTranscriptController();
    try {
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'initial' }), 2));
      controller.retainAgentView('workspace:child-1', 'child-1', 'delta');
      controller.setFocusedAgent('child-1');
      await Promise.resolve();
      controller.releaseAgentView('workspace:child-1');
      controller.setFocusedAgent('main');
      expect(controller.getState().refreshing).toBe(true);
      controller.handleSignal({
        type: 'ready',
        generation: 1,
        reconnected: false,
        currentSessionCursor: { epoch: 'epoch-canonical', seq: 2 },
      });
      expect(controller.getState().refreshing).toBe(true);
      await Promise.resolve();
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'raised' }), 3));
      expect(controller.getState().refreshing).toBe(false);
    } finally {
      controller.close();
    }
  });

  it('does not stick refreshing=true on a same-microtask delta -> turn -> delta grade bounce', async () => {
    const { controller, socket } = await openTranscriptController();
    try {
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'steady' }), 2));
      controller.handleSignal({ type: 'ready', generation: 1, reconnected: false, currentSessionCursor: { seq: 2, epoch: 'epoch-1' } });
      expect(controller.getState()).toMatchObject({ transcriptReady: true, refreshing: false });
      const callsBefore = socket.setTranscriptGrades.mock.calls.length;
      // Same-microtask bounce: focus leaves main and returns before the queued microtask fires.
      controller.setFocusedAgent('child-1');
      controller.setFocusedAgent('main');
      expect(controller.getState().refreshing).toBe(false);
      await Promise.resolve();
      expect(socket.setTranscriptGrades.mock.calls.length).toBe(callsBefore);
      expect(controller.getState().refreshing).toBe(false);
    } finally { controller.close(); }
  });

  it('does not leave refreshing=true when seedAgentFirstScreen resolves after WS ready already landed', async () => {
    let resolvePage: ((value: unknown) => void) | undefined;
    const fixture = bootstrapViewFixture();
    vi.mocked(fixture.channel.transcriptPage).mockImplementationOnce(() => new Promise((resolve) => {
      resolvePage = resolve;
    }));
    const { scheduler, flushAll } = manualScheduler();
    const controller = new SessionController({} as KikiClient, fixture.view, 'session_test', { scheduler });
    try {
      const opening = controller.open();
      fixture.send({
        type: 'snapshot',
        generation: 1,
        snapshot: {
          session: { id: 'session_test', workspace_id: 'ws-1', title: 'Test', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', busy: false, main_turn_active: false, pending_interaction: 'none', archived: false, agent_config: { model: 'test' }, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, turn_count: 0 }, permission_rules: [], message_count: 0, last_seq: 1 },
          epoch: 'epoch-1',
          as_of_seq: 1,
          subagents: [],
          events: [],
        },
      } as unknown as SessionViewSignal);
      await opening;
      controller.retainAgentView('workspace:child-late', 'child-late', 'delta');
      await waitFor(() => resolvePage !== undefined);
      // WS ready lands before the fast HTTP first-screen page returns.
      fixture.send({ type: 'ready', generation: 1, reconnected: false, currentSessionCursor: { seq: 2, epoch: 'epoch-1' } });
      resolvePage!(transcriptPage('child-late', [answeredTurn(0, 'late page')], { has_more: false }));
      await waitFor(() => {
        controller.flushFrames();
        flushAll();
        return controller.getAgentState('child-late').blocks.some((b) => b.kind === 'assistant' && b.text === 'late page');
      });
      expect(controller.getAgentState('child-late').refreshing).toBe(false);
    } finally { controller.close(); }
  });

  it('catches up after a reconnect when the drop hit a streaming subagent while main was idle', async () => {
    const { controller, client } = await openTranscriptController();
    try {
      controller.retainAgentView('timeline', 'child-1', 'delta');
      controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'idle main' }), 2));
      controller.handleTranscript(resetEvent('child-1', userTurnSnapshot({ assistantText: 'partial', streaming: true }), 4));
      expect(controller.getState().busy).toBe(false);
      expect(controller.getAgentState('child-1').busy).toBe(true);
      controller.handleWsDrop();
      controller.handleReconnectAck();
      await waitFor(() => client.getTranscriptOps.mock.calls.length > 0);
      expect((client.getTranscriptOps.mock.calls as unknown[][]).map((call) => call[1])).toContain('child-1');
    } finally { controller.close(); }
  });

  it.each(['main', 'child-1'])('marks an approval resolved at once in the view of the agent that owns it (%s)', async (agentId) => {
    const { controller, client } = await openTranscriptController();
    const other = agentId === 'main' ? 'child-1' : 'main';
    try {
      Object.assign(client, { resolveApproval: vi.fn(async () => ({})) });
      controller.retainAgentView('timeline', 'child-1', 'delta');
      controller.handleTranscript(resetEvent(agentId, {
        ...userTurnSnapshot({ streaming: true }),
        interactions: [{ interactionId: 'apr-1', interactionKind: 'approval', state: 'pending' }],
      }, 2));
      controller.handleTranscript(resetEvent(other, userTurnSnapshot(), 2));
      expect(controller.getAgentState(agentId).pendingInteraction).toBe('approval');
      const otherBefore = controller.getAgentState(other);
      const otherHeard = vi.fn();
      const offOther = controller.subscribeAgent(other, otherHeard);
      await controller.resolveApproval('apr-1', 'approved');
      expect(controller.getAgentState(agentId).blocks.find((block) => block.id === 'approval-apr-1'))
        .toMatchObject({ resolution: { decision: 'approved' } });
      expect(controller.getAgentState(agentId).pendingInteraction).toBe('none');
      // A view that does not show the approval is not published again.
      expect(controller.getAgentState(other)).toBe(otherBefore);
      expect(otherHeard).not.toHaveBeenCalled();
      offOther();
    } finally { controller.close(); }
  });

  it.each([
    [API_CODES.APPROVAL_NOT_FOUND, 'cancelled'],
    [API_CODES.APPROVAL_EXPIRED, 'expired'],
  ] as const)('clears a stale approval card when the server answers %s', async (code, decision) => {
    const { controller, client } = await openTranscriptController();
    try {
      Object.assign(client, { resolveApproval: vi.fn(async () => { throw new ApiError({ code, msg: 'Approval ended', data: null }); }) });
      controller.handleTranscript(resetEvent('main', {
        ...userTurnSnapshot({ streaming: true }),
        interactions: [{ interactionId: 'apr-stale', interactionKind: 'approval', state: 'pending' }],
      }, 2));
      expect(controller.getState().pendingInteraction).toBe('approval');
      // A decision the engine no longer knows about is a stale card, not a failure to retry.
      await controller.resolveApproval('apr-stale', 'approved');
      expect(controller.getState().blocks.find((block) => block.id === 'approval-apr-stale'))
        .toMatchObject({ resolution: { decision } });
      expect(controller.getState().pendingInteraction).toBe('none');
    } finally { controller.close(); }
  });

  it('still surfaces an approval failure that is not a stale card', async () => {
    const { controller, client } = await openTranscriptController();
    try {
      Object.assign(client, { resolveApproval: vi.fn(async () => { throw new ApiError({ code: API_CODES.SESSION_BUSY, msg: 'boom', data: null }); }) });
      controller.handleTranscript(resetEvent('main', {
        ...userTurnSnapshot({ streaming: true }),
        interactions: [{ interactionId: 'apr-live', interactionKind: 'approval', state: 'pending' }],
      }, 2));
      await expect(controller.resolveApproval('apr-live', 'approved')).rejects.toThrow('boom');
      expect(controller.getState().pendingInteraction).toBe('approval');
    } finally { controller.close(); }
  });

  it.each(['main', 'child-1'])('clears %s\'s own older-history error on resync', async (agentId) => {
    const { controller, client } = await openTranscriptController();
    try {
      if (agentId !== 'main') controller.retainAgentView('timeline', agentId, 'delta');
      controller.handleTranscript(resetEvent(agentId, userTurnSnapshot(), 2, true));
      client.getAgentTranscript.mockRejectedValueOnce(new Error('older page failed'));
      await controller.loadOlderMessages(agentId);
      expect(controller.getAgentState(agentId).olderError).toBe('older page failed');
      await controller.resync();
      expect(controller.getAgentState(agentId).olderError).toBeUndefined();
    } finally { controller.close(); }
  });

  it('publishes per-agent transcript cursors with their blocks rather than the session cursor', async () => {
    const { controller, flushAll } = await openTranscriptController();
    expect(controller.getState().cursor.seq).toBe(10);
    expect(controller.getAgentTranscriptCursor('main')).toBeUndefined();
    controller.handleTranscript(resetEvent('main', userTurnSnapshot({ assistantText: 'MAIN' }), 3));
    controller.handleTranscript(resetEvent('child-1', userTurnSnapshot({ assistantText: 'CHILD', streaming: true }), 1));
    controller.handleTranscript(opsEvent('child-1', [
      { op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: ASSISTANT_FRAME_ID }, offset: 5, text: '!' },
    ], 2));
    expect(controller.getAgentTranscriptCursor('child-1')).toEqual({ seq: 1, epoch: 'epoch-canonical' });
    flushAll();
    expect(controller.getAgentTranscriptCursor('child-1')).toEqual({ seq: 2, epoch: 'epoch-canonical' });
    expect(controller.getAgentState('child-1').blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: 'CHILD!' });
    expect(controller.getAgentTranscriptCursor('main')).toEqual({ seq: 3, epoch: 'epoch-canonical' });
    expect(controller.getState().cursor.seq).toBe(10);
    controller.close();
  });

  it('does not roll visible progress back on a stale or equal-cursor grade reset', async () => {
    const { controller, flushAll } = await openTranscriptController();
    controller.handleTranscript(resetEvent('child-1', userTurnSnapshot({ assistantText: 'earlier' }), 1));
    controller.handleTranscript(opsEvent('child-1', [
      { op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: ASSISTANT_FRAME_ID }, offset: 7, text: ' latest' },
    ], 2));
    flushAll();
    const blocks = controller.getAgentState('child-1').blocks;
    const cursor = controller.getAgentTranscriptCursor('child-1');
    const earlierReset = resetEvent('child-1', userTurnSnapshot({ assistantText: 'earlier' }), 1);
    if (earlierReset.type !== 'transcript.reset') throw new Error('Expected reset');
    controller.handleTranscript({ ...earlierReset, grade: 'turn' });
    controller.handleTranscript(resetEvent('child-1', userTurnSnapshot({ assistantText: 'earlier' }), 2));
    expect(controller.getAgentState('child-1').blocks).toBe(blocks);
    expect(controller.getAgentTranscriptCursor('child-1')).toEqual(cursor);
    controller.close();
  });

  it('accepts an equal-cursor turn-to-delta reset with the missing frame details', async () => {
    const { controller } = await openTranscriptController();
    const full = userTurnSnapshot({ assistantText: 'full details' });
    const turnOnly = { ...full, items: full.items.map((item) => item.kind === 'turn' ? { ...item, steps: [] } : item) };
    const turnReset = resetEvent('child-1', turnOnly, 1);
    if (turnReset.type !== 'transcript.reset') throw new Error('Expected reset');
    controller.handleTranscript({ ...turnReset, grade: 'turn' });
    expect(controller.getAgentState('child-1').blocks.some((block) => block.kind === 'assistant')).toBe(false);
    controller.handleTranscript(resetEvent('child-1', full, 1));
    expect(controller.getAgentState('child-1').blocks.some((block) => block.kind === 'assistant' && block.text === 'full details')).toBe(true);
    controller.close();
  });

  const historyTurn = (ordinal: number) => ({ kind: 'turn' as const, turnId: `history-${ordinal}`, ordinal,
    state: 'completed' as const, origin: { kind: 'user' as const }, prompt: `History ${ordinal}`, steps: [] });
  const historyTexts = (controller: SessionController) => controller.getState().blocks
    .filter((block): block is UserBlock => block.kind === 'user').map((block) => block.text);
  const readHistoryToBoundary = async (controller: SessionController): Promise<void> => {
    while (controller.getState().hasMoreHistory) {
      if (!await controller.loadOlderMessages()) break;
    }
  };

  it('trims a long read history to the newest turns once its reader is back at the tail, and pages it in again', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const turns = Array.from({ length: 80 }, (_, ordinal) => historyTurn(ordinal));
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: turns.slice(-20), olderCursor: '60' }), 1, true));
    client.getAgentTranscript.mockImplementation(async (_session, _agent, options) => {
      const input = options as { beforeItem?: string; beforeTurn?: string; pageSize: number };
      const end = input.beforeItem !== undefined ? Number(input.beforeItem) : Number(input.beforeTurn!.slice('history-'.length));
      const start = Math.max(0, end - input.pageSize);
      return { agent_id: 'main', items: turns.slice(start, end), has_more: start > 0, next_cursor: start > 0 ? String(start) : undefined,
        coverage: start > 0 ? { kind: 'tail', hasMoreOlder: true } : { kind: 'full', hasMoreOlder: false } };
    });
    try {
      // The reader scrolls up through the whole history: the rows it reaches
      // are mounted, so nothing it is reading is released.
      const tail = controller.retainHistoryPreview('main', 'history-79');
      await readHistoryToBoundary(controller);
      tail();
      const reading = controller.retainHistoryPreview('main', 'history-0');
      expect(historyTexts(controller)).toHaveLength(80);
      controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: historyTurn(80) }], 2));
      flushAll();
      expect(historyTexts(controller)).toHaveLength(81);
      // Back at the tail: the next publication keeps the newest 40 turns.
      reading();
      const back = controller.retainHistoryPreview('main', 'history-80');
      controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: historyTurn(81) }], 3));
      flushAll();
      expect(historyTexts(controller)).toEqual(Array.from({ length: 40 }, (_, index) => `History ${index + 42}`));
      expect(controller.getState()).toMatchObject({ hasMoreHistory: true, historyCoverageKind: 'tail', oldestMessageId: 'history-42' });
      // What was released reads in again from the new oldest turn.
      const calls = client.getAgentTranscript.mock.calls.length;
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(client.getAgentTranscript.mock.calls[calls]?.[2]).toMatchObject({ beforeItem: undefined, beforeTurn: 'history-42' });
      expect(historyTexts(controller)[0]).toBe('History 2');
      back();
    } finally { controller.close(); }
  });

  it('retains branch provenance when trimming at the tail and paging back through the base', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const agentId = 'child-1';
    controller.retainAgentView('route', agentId, 'delta');
    const turns = Array.from({ length: 82 }, (_, index) => historyTurn(index));
    const base = { kind: 'marker', marker: 'branch.base', markerId: 'branch.base' } as const;
    const users = () => controller.getAgentState(agentId).blocks.filter(block => block.kind === 'user');
    try {
      controller.handleTranscript(resetEvent(agentId, emptySnapshot({ items: [historyTurn(0), base, ...turns.slice(1, 81)] }), 1));
      const release = controller.retainHistoryPreview(agentId, 'history-80');
      controller.handleTranscript(opsEvent(agentId, [{ op: 'turn.upsert', turn: historyTurn(81) }, { op: 'meta.merge', meta: { activity: 'idle' } }], 2));
      flushAll();
      expect(users()).toHaveLength(40);
      expect(users().filter(user => user.afterBranchBase)).toHaveLength(40);
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: agentId, items: turns.slice(2, 42), has_more: true, next_cursor: '2' });
      expect(await controller.loadOlderMessages(agentId)).toBe(true);
      expect(users().filter(user => user.afterBranchBase)).toHaveLength(80);
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: agentId, items: [historyTurn(0), base, historyTurn(1)], has_more: false });
      expect(await controller.loadOlderMessages(agentId)).toBe(true);
      expect(users()).toHaveLength(82);
      expect(users()[0]?.afterBranchBase).not.toBe(true);
      expect(controller.getAgentState(agentId).blocks.filter(block => block.kind === 'notice' && block.branchBase)).toHaveLength(1);
      release();
    } finally { controller.close(); }
  });

  it('bounds the window while the reader follows the tail, so per-publish work stays flat over hundreds of turns', async () => {
    const { controller, flushAll } = await openTranscriptController();
    const answered = (ordinal: number) => ({ ...historyTurn(ordinal), steps: [{ kind: 'step' as const, stepId: `history-${ordinal}.1`, turnId: `history-${ordinal}`,
      ordinal: 1, state: 'completed' as const, frames: [{ kind: 'text' as const, frameId: `reply-${ordinal}`, role: 'assistant' as const, text: `Reply ${ordinal}` }] }] });
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [answered(0)] }), 1));
    const resident: number[] = [];
    try {
      for (let ordinal = 1; ordinal <= 400; ordinal += 1) {
        // The reader's rows sit on the newest turn, as a timeline pinned to the bottom mounts them.
        const lease = controller.retainHistoryPreview('main', `history-${ordinal - 1}`);
        controller.handleTranscript(opsEvent('main', turnContentOps(answered(ordinal)), ordinal + 1));
        flushAll();
        lease();
        resident.push(controller['windowSnapshot']('main').items.length);
      }
      expect(Math.max(...resident)).toBeLessThanOrEqual(61);
      expect(Math.max(...resident.slice(-100))).toBe(Math.max(...resident.slice(100, 200)));
      expect(controller.getState().blocks.filter((block) => block.kind === 'user')).toHaveLength(resident.at(-1)!);
      expect(controller.getState()).toMatchObject({ hasMoreHistory: true, oldestMessageId: `history-${401 - resident.at(-1)!}` });
    } finally { controller.close(); }
  });

  it('keeps everything while no timeline row is mounted, as a view that never reports rows expects', async () => {
    const { controller, flushAll } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(0)] }), 1));
    try {
      for (let ordinal = 1; ordinal <= 80; ordinal += 1) {
        controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: historyTurn(ordinal) }], ordinal + 1));
        flushAll();
      }
      expect(historyTexts(controller)).toHaveLength(81);
      expect(controller.getState().hasMoreHistory).toBe(false);
    } finally { controller.close(); }
  });

  it('releases row and body leases without serializing the window', async () => {
    const { controller, client } = await openTranscriptController();
    const turns = Array.from({ length: 40 }, (_, ordinal) => ({ ...historyTurn(ordinal), prompt: `History ${ordinal} ${'x'.repeat(4000)}` }));
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(40)], olderCursor: '40' }), 1, true));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: turns, has_more: false });
    expect(await controller.loadOlderMessages()).toBe(true);
    expect(controller.residentBytes()).toBeGreaterThan(160_000);
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      // A row leaving the viewport releases its row lease and its body
      // reader; that may measure the one turn read (about 4 KB here), never
      // the whole window (over 160 KB).
      controller.retainHistoryPreview('main', 'history-40')();
      controller.retainHistoryPreview('main', 'history-3')();
      controller.beginContentRead('main', { kind: 'turn', id: 'history-3' }, ['prompt']).release();
      const serialized = stringify.mock.results.reduce((sum, result) => sum + (typeof result.value === 'string' ? result.value.length : 0), 0);
      expect(serialized).toBeLessThan(16_384);
    } finally {
      stringify.mockRestore();
      controller.close();
    }
  });

  it('reads 1100 turns only on explicit continuation demand while preserving live newest messages', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const turns = Array.from({ length: 1100 }, (_, ordinal) => historyTurn(ordinal));
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: turns.slice(-20), olderCursor: '1080' }), 1, true));
    // The old consumer path leaves only the reset window until scrolling requests a page.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(historyTexts(controller)).toEqual(turns.slice(-20).map((turn) => turn.prompt));
    expect(client.getAgentTranscript).not.toHaveBeenCalled();
    client.getAgentTranscript.mockImplementation(async (_session, _agent, options) => {
      const input = options as { beforeItem: string; pageSize: number };
      const end = Number(input.beforeItem);
      const start = Math.max(0, end - input.pageSize);
      if (end === 1080) {
        controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: historyTurn(1100) }], 2));
        flushAll();
      }
      return { agent_id: 'main', items: turns.slice(start, end), has_more: start > 0,
        next_cursor: start > 0 ? String(start) : undefined,
        coverage: start > 0 ? { kind: 'tail', hasMoreOlder: true } : { kind: 'full', hasMoreOlder: false } };
    });
    await readHistoryToBoundary(controller);
    try {
      await waitFor(() => !controller.getState().hasMoreHistory);
      expect(historyTexts(controller)).toEqual([...turns, historyTurn(1100)].map((turn) => turn.prompt));
      expect(controller.getState()).toMatchObject({ historyCoverageKind: 'full', loadingOlder: false, olderError: undefined });
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(27);
      expect(client.getAgentTranscript.mock.calls[0]?.[2]).toMatchObject({ beforeItem: '1080', pageSize: 40 });
    } finally { controller.close(); }
  });

  it('consumes oversized HTTP pages through the real klient decoder and completes ordered history', async () => {
    const { createKlient } = await import('@kiki/klient/http');
    const { controller, client } = await openTranscriptController();
    const turns = Array.from({ length: 240 }, (_, ordinal) => ({ ...historyTurn(ordinal), prompt: `History ${ordinal} ${'界'.repeat(700)}` }));
    const decodedBytes: number[] = [];
    const fetchMock = vi.fn(async (url: string | URL) => {
      const input = new URL(String(url));
      const end = Number(input.searchParams.get('before_item'));
      const start = Math.max(0, end - 100);
      const body = JSON.stringify({ code: 0, msg: 'success', request_id: 'history-page', data: {
        session_id: 'session_test', agent_id: 'main', items: turns.slice(start, end), has_more: start > 0,
        next_cursor: start > 0 ? String(start) : undefined, transcript_coverage_version: 2,
        tasks: [], meta: {}, agents: [], pending_interactions: [],
        coverage: start > 0 ? { kind: 'tail', hasMoreOlder: true } : { kind: 'full', hasMoreOlder: false },
      } });
      decodedBytes.push(new TextEncoder().encode(body).byteLength);
      return new Response(body);
    });
    const klient = createKlient({ endpoint: 'http://example.test', fetch: fetchMock as typeof fetch });
    const view = fakeView(client, {});
    const scoped = new SessionController(client as unknown as KikiClient, { ...view, transcript: klient.session('session_test').view.transcript }, 'session_test');
    await scoped.open();
    scoped.handleTranscript(resetEvent('main', emptySnapshot({ items: turns.slice(-20), olderCursor: '220' }), 1, true));
    await readHistoryToBoundary(scoped);
    try {
      await waitFor(() => !scoped.getState().hasMoreHistory);
      expect(decodedBytes[0]).toBeGreaterThan(96 * 1024);
      expect(historyTexts(scoped)).toEqual(turns.map((turn) => turn.prompt));
      expect(scoped.getState()).toMatchObject({ olderError: undefined, historyCoverageKind: 'full' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally { scoped.close(); controller.close(); await klient.close(); }
  });

  it('continues a preparing history page without reporting it as a terminal read failure', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(1)] }), 1, true));
    client.getAgentTranscript.mockRejectedValueOnce(new ApiError({ code: 40923, msg: 'Preparing navigation', data: null }));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(0)], has_more: false, coverage: { kind: 'full', hasMoreOlder: false } });
    const errors: string[] = [];
    const unsubscribe = controller.subscribe(() => { if (controller.getState().olderError !== undefined) errors.push(controller.getState().olderError!); });
    await readHistoryToBoundary(controller);
    try {
      await waitFor(() => !controller.getState().hasMoreHistory);
      expect(historyTexts(controller)).toEqual(['History 0', 'History 1']);
      expect(errors).toEqual([]);
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(2);
    } finally { unsubscribe(); controller.close(); }
  });

  it('continues across preparing batches until one user load reaches an earlier page', async () => {
    vi.useFakeTimers();
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(1)] }), 1, true));
    for (let index = 0; index < 10; index += 1) {
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [], has_more: true, next_cursor: index === 0 ? 'prep-cursor' : undefined,
        read: { source: 'cold', readiness: 'preparing' } });
    }
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(0)], has_more: false, coverage: { kind: 'full', hasMoreOlder: false } });
    try {
      const loading = controller.loadOlderHistory();
      // Nine unchanged continuations back off 80 ms doubling to 1 s: 7.2 s in all.
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(loading).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(11);
      expect(historyTexts(controller)).toEqual(['History 0', 'History 1']);
      expect(controller.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: false, olderError: undefined });
      expect(client.getAgentTranscript.mock.calls[1]?.[2]).toMatchObject({ beforeItem: 'prep-cursor', beforeTurn: undefined });
    } finally {
      controller.close();
      vi.useRealTimers();
    }
  });

  it('advances empty budget pages to the next real page within one older load', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: 'initial-cursor' }), 1, true));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [], has_more: true, next_cursor: 'partial-cursor',
      read: { source: 'cold', readiness: 'partial', reason: 'budget' } });
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [], has_more: true, next_cursor: 'partial-cursor',
      read: { source: 'cold', readiness: 'partial', reason: 'budget' } });
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(1)], has_more: false,
      coverage: { kind: 'full', hasMoreOlder: false } });
    try {
      await expect(controller.loadOlderHistory()).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(3);
      expect(client.getAgentTranscript.mock.calls[1]?.[2]).toMatchObject({ beforeItem: 'partial-cursor', beforeTurn: undefined });
      expect(client.getAgentTranscript.mock.calls[2]?.[2]).toMatchObject({ beforeItem: 'partial-cursor', beforeTurn: undefined });
      expect(historyTexts(controller)).toEqual(['History 1', 'History 2']);
      expect(controller.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: false, olderError: undefined });
    } finally { controller.close(); }
  });

  it('waits across a single 15s and 30s pending transcript page without timing out, and shares the flight between top-edge and locate', async () => {
    vi.useFakeTimers();
    const { controller, view } = await openTranscriptController();
    const firstPage = deferred<AgentTranscriptResponse>();
    const secondPage = deferred<AgentTranscriptResponse>();
    const pageInputs: Array<{ readonly beforeItem?: string; readonly beforeTurn?: string }> = [];
    view.transcript.page = async (input) => {
      pageInputs.push(input);
      if (pageInputs.length === 1) return firstPage.promise as ReturnType<SessionViewFacade['transcript']['page']>;
      return secondPage.promise as ReturnType<SessionViewFacade['transcript']['page']>;
    };
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: 'cursor-2' }), 1, true));
    const topEdgeLoad = controller.loadOlderHistory('main');
    const sharedLocate = controller.locateTurn('main', 'history-0');
    try {
      await Promise.resolve();
      expect(pageInputs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(controller.getState()).toMatchObject({ loadingOlder: true, hasMoreHistory: true, olderError: undefined });

      firstPage.resolve({
        agent_id: 'main',
        items: [historyTurn(1)],
        has_more: true,
        next_cursor: 'cursor-1',
        coverage: { kind: 'tail', hasMoreOlder: true },
      });
      await expect(topEdgeLoad).resolves.toEqual({ kind: 'advanced', changed: true });
      await expect(sharedLocate).resolves.toEqual({ kind: 'advanced', changed: true });
      expect(historyTexts(controller)).toEqual(['History 1', 'History 2']);

      const locateSecond = controller.locateTurn('main', 'history-0');
      await Promise.resolve();
      expect(pageInputs).toHaveLength(2);
      expect(pageInputs[1]).toMatchObject({ beforeItem: 'cursor-1', beforeTurn: undefined });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(controller.getState()).toMatchObject({ loadingOlder: true, hasMoreHistory: true, olderError: undefined });

      secondPage.resolve({
        agent_id: 'main',
        items: [historyTurn(0)],
        has_more: false,
        coverage: { kind: 'full', hasMoreOlder: false },
      });
      await expect(locateSecond).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(historyTexts(controller)).toEqual(['History 0', 'History 1', 'History 2']);
      expect(controller.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: false, olderError: undefined });
    } finally {
      firstPage.resolve({ agent_id: 'main', items: [], has_more: false });
      secondPage.resolve({ agent_id: 'main', items: [], has_more: false });
      controller.close();
      vi.useRealTimers();
    }
  });

  it('propagates an explicit reading deadline failure immediately and retries from the original cursor without accepting a late body', async () => {
    vi.useFakeTimers();
    const { createKlient } = await import('@kiki/klient/http');
    const { controller, client } = await openTranscriptController();
    let readingTimeoutMs = 2000;
    const held = deferred<Response>();
    const requestedCursors: Array<string | null> = [];
    const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
      const parsed = new URL(String(url));
      requestedCursors.push(parsed.searchParams.get('before_item'));
      if (requestedCursors.length === 1) {
        return new Promise<Response>((resolve, reject) => {
          void held.promise.then(resolve);
          init?.signal?.addEventListener('abort', () => { reject(new DOMException('Cancelled', 'AbortError')); }, { once: true });
        });
      }
      return Promise.resolve(Response.json({
        code: 0,
        msg: 'success',
        request_id: 'req-2',
        data: {
          session_id: 'session_test',
          agent_id: 'main',
          items: [historyTurn(0)],
          has_more: false,
          transcript_coverage_version: 2,
          tasks: [],
          meta: {},
          agents: [],
          pending_interactions: [],
          coverage: { kind: 'full', hasMoreOlder: false },
        },
      }));
    });
    const klient = createKlient({
      endpoint: 'http://example.test',
      timeoutMs: 30_000,
      readingTimeoutMs: () => readingTimeoutMs,
      fetch: fetchMock as typeof fetch,
    });
    const view = fakeView(client, {});
    const scoped = new SessionController(
      client as unknown as KikiClient,
      { ...view, transcript: klient.session('session_test').view.transcript },
      'session_test',
    );
    await scoped.open();
    scoped.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(1)], olderCursor: 'original-cursor' }), 1, true));
    const loading = scoped.loadOlderHistory();
    try {
      await Promise.resolve();
      expect(requestedCursors).toEqual(['original-cursor']);
      await vi.advanceTimersByTimeAsync(2000);
      await expect(loading).resolves.toEqual({ kind: 'failed', changed: false });
      expect(scoped.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: true });
      expect(scoped.getState().olderError).toContain('timed out after 2000ms');
      expect(requestedCursors).toHaveLength(1);

      readingTimeoutMs = 0;
      await expect(scoped.loadOlderHistory()).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(requestedCursors).toEqual(['original-cursor', 'original-cursor']);
      expect(historyTexts(scoped)).toEqual(['History 0', 'History 1']);
      expect(scoped.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: false, olderError: undefined });

      held.resolve(Response.json({
        code: 0,
        msg: 'success',
        request_id: 'req-1',
        data: {
          session_id: 'session_test',
          agent_id: 'main',
          items: [historyTurn(99)],
          has_more: false,
          transcript_coverage_version: 2,
          tasks: [],
          meta: {},
          agents: [],
          pending_interactions: [],
          coverage: { kind: 'full', hasMoreOlder: false },
        },
      }));
      await Promise.resolve();
      await Promise.resolve();
      expect(historyTexts(scoped)).toEqual(['History 0', 'History 1']);
      expect(scoped.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: false, olderError: undefined });
    } finally {
      held.resolve(Response.json({ code: 0, msg: 'success', data: { session_id: 'session_test', agent_id: 'main', items: [], has_more: false } }));
      scoped.close();
      controller.close();
      await klient.close();
      vi.useRealTimers();
    }
  });

  it('continues past sixteen empty preparing batches and across a >10s wait without manual retry, and cancels on suspend', async () => {
    vi.useFakeTimers();
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(1)], olderCursor: 'initial-cursor' }), 1, true));
    let calls = 0;
    client.getAgentTranscript.mockImplementation(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 600));
      if (calls <= 20) {
        return {
          agent_id: 'main',
          items: [],
          has_more: true,
          next_cursor: calls === 1 ? 'advanced-cursor' : undefined,
          read: { source: 'cold', readiness: 'preparing' },
        };
      }
      return {
        agent_id: 'main',
        items: [historyTurn(0)],
        has_more: false,
        coverage: { kind: 'full', hasMoreOlder: false },
      };
    });
    const loading = controller.loadOlderHistory();
    try {
      // 21 reads of 600 ms each, plus nineteen unchanged continuations backing
      // off 80 ms doubling to 1 s: just under 30 s.
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(loading).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(calls).toBe(21);
      expect(client.getAgentTranscript.mock.calls[0]?.[2]).toMatchObject({ beforeItem: 'initial-cursor', beforeTurn: undefined });
      expect(client.getAgentTranscript.mock.calls[1]?.[2]).toMatchObject({ beforeItem: 'advanced-cursor', beforeTurn: undefined });
      expect(historyTexts(controller)).toEqual(['History 0', 'History 1']);
      expect(controller.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: false, olderError: undefined });
    } finally {
      controller.close();
      vi.useRealTimers();
    }
  });

  it('continues across >10s of 40923 preparing responses and completes when the page becomes ready', async () => {
    vi.useFakeTimers();
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(1)], olderCursor: 'original-cursor' }), 1, true));
    let attempts = 0;
    client.getAgentTranscript.mockImplementation(async () => {
      attempts += 1;
      if (attempts <= 140) throw new ApiError({ code: 40923, msg: 'Preparing navigation', data: null });
      return {
        agent_id: 'main',
        items: [historyTurn(0)],
        has_more: false,
        coverage: { kind: 'full', hasMoreOlder: false },
      };
    });
    const loading = controller.loadOlderHistory();
    try {
      // 140 answers of 40923 back off 80 ms doubling to 1 s: 137.2 s in all.
      await vi.advanceTimersByTimeAsync(140_000);
      await expect(loading).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(attempts).toBe(141);
      expect(historyTexts(controller)).toEqual(['History 0', 'History 1']);
      expect(controller.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: false, olderError: undefined });
    } finally {
      controller.close();
      vi.useRealTimers();
    }
  });

  it('cancels a preparing batch before issuing its next page after suspend', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(1)] }), 1, true));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [], has_more: true, next_cursor: undefined,
      read: { source: 'cold', readiness: 'preparing' } });
    const loading = controller.loadOlderHistory();
    await vi.waitFor(() => expect(client.getAgentTranscript).toHaveBeenCalledTimes(1));
    controller.suspend();
    await expect(loading).resolves.toEqual({ kind: 'cancelled', changed: false });
    expect(client.getAgentTranscript).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('keeps a failed page idle until retry demand, then clears its error before continuing', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)] }), 1, true));
    client.getAgentTranscript.mockRejectedValueOnce(new Error('temporary network failure'));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(1)], has_more: true });
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(0)], has_more: false,
      coverage: { kind: 'full', hasMoreOlder: false } });
    await readHistoryToBoundary(controller);
    try {
      await waitFor(() => controller.getState().olderError !== undefined);
      expect(controller.getState().hasMoreHistory).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(1);
      await readHistoryToBoundary(controller);
      expect(historyTexts(controller)).toEqual(['History 0', 'History 1', 'History 2']);
      expect(controller.getState().olderError).toBeUndefined();
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(3);
      expect(client.getAgentTranscript.mock.calls.map((call) => call[2])).toEqual([
        expect.objectContaining({ beforeTurn: 'history-2' }),
        expect.objectContaining({ beforeTurn: 'history-2' }),
        expect.objectContaining({ beforeTurn: 'history-1' }),
      ]);
    } finally { controller.close(); }
  });

  it.each(['source_changed', 'stale_cursor'] as const)('recovers a structured %s page once without discarding readable history', async (reason) => {
    const { controller, client } = await openTranscriptController();
    const legacyCursor = 'eyJ2IjoyLCJhZ2VudElkIjoibWFpbiIsInNvdXJjZSI6ImNvbGQiLCJhbmNob3IiOiJtYXJrZXI6bGVnYWN5Iiwic2Vla1R1cm4iOiJ0MiJ9';
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: legacyCursor }), 1, true));
    const held = deferred<AgentTranscriptResponse>();
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(99)], has_more: true,
      read: { source: 'cold', readiness: 'partial', reason, stale: { reason, retry: 'authoritative' } } });
    client.getAgentTranscript.mockImplementationOnce(() => held.promise);
    const loading = controller.loadOlderMessages();
    try {
      await waitFor(() => client.getAgentTranscript.mock.calls.length === 2);
      expect(historyTexts(controller)).toEqual(['History 2']);
      expect(client.getAgentTranscript.mock.calls[0]?.[2]).toMatchObject({ beforeItem: legacyCursor });
      expect(client.getAgentTranscript.mock.calls[1]?.[2]).toMatchObject({ beforeTurn: 'history-2', beforeItem: undefined });
      held.resolve({ agent_id: 'main', items: [historyTurn(1)], has_more: false, coverage: { kind: 'unknown', hasMoreOlder: true }, read: { source: 'cold', readiness: 'partial' } });
      await expect(loading).resolves.toBe(true);
      expect(historyTexts(controller)).toEqual(['History 1', 'History 2']);
      expect(controller.getState().historyCoverageKind).toBe('unknown');
      expect(controller.getState().olderError).toBeUndefined();
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(2);
    } finally { held.resolve({ agent_id: 'main', items: [], has_more: true }); controller.close(); }
  });

  it('recovers a structured stale entity cursor without losing prior entities and stops on the server\'s own end', async () => {
    const prompt = (promptId: string) => ({ promptId, status: 'queued' as const, content: [{ type: 'text' as const, text: promptId }], createdAt: '2026-01-01T00:00:00.000Z' });
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>()
      .mockResolvedValueOnce({ session_id: 'session_test', agent_id: 'main', kind: 'prompt', items: [prompt('retained')], has_more: true, next_cursor: 'live-bound' })
      .mockResolvedValueOnce({ session_id: 'session_test', agent_id: 'main', kind: 'prompt', items: [prompt('discard-stale')], has_more: true,
        read: { source: 'cold', readiness: 'partial', stale: { reason: 'source_changed', retry: 'authoritative' } } })
      .mockResolvedValueOnce({ session_id: 'session_test', agent_id: 'main', kind: 'prompt', items: [prompt('recovered')], has_more: false, read: { source: 'cold', readiness: 'partial' } });
    const { controller, deliver } = await openEntityController(entities);
    try {
      deliver(resetEvent('main', emptySnapshot(), 1, true));
      expect(await controller.loadTranscriptEntities('main', 'prompt')).toBe(true);
      expect(await controller.loadTranscriptEntities('main', 'prompt')).toBe(true);
      expect(entities.mock.calls[2]?.[0]).toMatchObject({ cursor: undefined });
      expect(controller.getState().blocks.filter((block) => block.kind === 'user').map((block) => block.text)).toEqual(['retained', 'recovered']);
      // The page says there is no more. A read that was not authoritative is
      // not a reason to keep a continuation the reader could press forever:
      // `has_more` is the server's own statement about what is left.
      expect(controller.getState().globalCoverage?.prompts.hasMore).toBe(false);
      expect(controller.getState().detailLoads['entities:prompt']).toBeUndefined();
      expect(entities).toHaveBeenCalledTimes(3);
      // An exhausted collection parks itself: the next press asks for nothing.
      expect(await controller.loadTranscriptEntities('main', 'prompt')).toBe(false);
      expect(entities).toHaveBeenCalledTimes(3);
    } finally { controller.close(); }
  });

  it('stops repeated cursors as a retryable error without falsely completing history', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: 'cursor-2' }), 1, true));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(2)], has_more: true, next_cursor: 'cursor-2' });
    await readHistoryToBoundary(controller);
    try {
      await waitFor(() => controller.getState().olderError !== undefined);
      await new Promise((resolve) => setTimeout(resolve, 70));
      expect(controller.getState()).toMatchObject({ hasMoreHistory: true, loadingOlder: false, olderError: 'History page did not advance its cursor' });
      expect(client.getAgentTranscript).toHaveBeenCalledTimes(1);
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(0), historyTurn(1)], has_more: false });
      await controller.loadOlderMessages();
      expect(historyTexts(controller)).toEqual(['History 0', 'History 1', 'History 2']);
      expect(controller.getState().olderError).toBeUndefined();
    } finally { controller.close(); }
  });

  it('keeps a contiguous window across a same-epoch tail reset and drops a disjoint one, filling it from the new tail cursor', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)], olderCursor: '2' }), 1, true));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(0), historyTurn(1)], has_more: false });
    await controller.loadOlderMessages();
    // The reset's window starts right after what is held: the window stays
    // whole, down to the beginning of history it already reached.
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(3)], olderCursor: '3' }), 2, true));
    expect(historyTexts(controller)).toEqual(['History 0', 'History 1', 'History 2', 'History 3']);
    expect(controller.getState().hasMoreHistory).toBe(false);
    // A window with turns missing between it and the reset would have a hole:
    // it is dropped and counts as older history not loaded.
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(5)], olderCursor: '5' }), 3, true));
    expect(historyTexts(controller)).toEqual(['History 5']);
    expect(controller.getState().hasMoreHistory).toBe(true);
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(2), historyTurn(3), historyTurn(4)], has_more: true, next_cursor: '2' });
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(0), historyTurn(1)], has_more: false });
    await readHistoryToBoundary(controller);
    try {
      await waitFor(() => !controller.getState().hasMoreHistory);
      expect(historyTexts(controller)).toEqual(Array.from({ length: 6 }, (_, ordinal) => `History ${ordinal}`));
      expect(client.getAgentTranscript.mock.calls[1]?.[2]).toMatchObject({ beforeItem: '5' });
    } finally { controller.close(); }
  });

  const answeredTurn = (ordinal: number, text = `answer ${ordinal}`): import('@kiki/transcript').TranscriptTurn => ({
    kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, prompt: `prompt ${ordinal}`,
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z',
    steps: [{ kind: 'step', stepId: `t${ordinal}.0`, turnId: `t${ordinal}`, ordinal: 0, state: 'completed',
      frames: [{ kind: 'text', frameId: `f${ordinal}`, role: 'assistant', text }] }],
  });
  const gradedReset = (agentId: string, items: readonly import('@kiki/transcript').TranscriptTurn[], seq: number,
    grade: 'turn' | 'delta', hasMoreOlder: boolean): TranscriptEvent => ({
    type: 'transcript.reset', session_id: 'session_test', agent_id: agentId, grade,
    snapshot: emptySnapshot({ items: [...items], hasMoreOlder }),
    coverage: hasMoreOlder ? { kind: 'tail', hasMoreOlder: true } : { kind: 'full', hasMoreOlder: false },
    cursor: { seq, epoch: 'epoch-canonical' },
  });
  const composedTurns = (controller: SessionController, agentId: string) =>
    (controller['windowSnapshot'](agentId).items as import('@kiki/transcript').TranscriptItem[])
      .flatMap((item) => item.kind === 'turn' ? [item] : []);

  it('projects the same transcript events identically for main and for another agent, the session shell aside', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.retainAgentView('timeline', 'child-1', 'delta');
    // What `getState()` lays over main's view from the session shell; another
    // agent's view of the same type does not carry the session.
    const shellFields = ['version', 'session', 'cursor', 'snapshotSubagents', 'agentCounts', 'resyncing', 'resyncFailed',
      'resyncAttempt', 'resyncError', 'loaded', 'loadError', 'durableIngress'];
    const timeline = (agentId: string) => {
      const state: Record<string, unknown> = { ...controller.getAgentState(agentId) };
      for (const field of shellFields) delete state[field];
      return state;
    };
    const running: import('@kiki/transcript').TranscriptTurn = { ...answeredTurn(4, 'half'), state: 'running', endedAt: undefined,
      steps: [{ ...answeredTurn(4).steps[0]!, state: 'running', frames: [{ kind: 'text', frameId: 'f4', role: 'assistant', text: 'half' }] }] };
    const incomplete: import('@kiki/transcript').TranscriptTurn = { ...answeredTurn(2), stepsPartial: true };
    client.getAgentTranscript.mockImplementation(async (_sessionId: string, agentId: string) => ({ agent_id: agentId,
      items: [answeredTurn(0), answeredTurn(1)], has_more: false, coverage: { kind: 'full', hasMoreOlder: false } }));
    const steps: ((agentId: string) => Promise<unknown> | void)[] = [
      (agentId) => { controller.handleTranscript(resetEvent(agentId, emptySnapshot({ items: [incomplete, answeredTurn(3), running] }), 2, true)); },
      (agentId) => {
        controller.handleTranscript(opsEvent(agentId, [
          { op: 'append', target: { type: 'frame', turnId: 't4', stepId: 't4.0', frameId: 'f4' }, offset: 4, text: ' an answer' },
        ], 3));
        flushAll();
      },
      (agentId) => controller.loadOlderHistory(agentId),
      (agentId) => controller.locateTurn(agentId, 't0'),
      (agentId) => {
        const { steps: _steps, ...completed } = answeredTurn(4, 'half an answer');
        controller.handleTranscript(opsEvent(agentId, [{ op: 'turn.upsert', turn: completed }], 4));
        flushAll();
      },
      (agentId) => { controller.handleTranscript(resetEvent(agentId, emptySnapshot({ items: [answeredTurn(4, 'half an answer'), answeredTurn(5)] }), 6, true)); },
    ];
    try {
      for (const step of steps) {
        await step('main');
        await step('child-1');
        expect(timeline('child-1')).toEqual(timeline('main'));
      }
      expect(controller.getAgentState('main').blocks.filter((block) => block.kind === 'assistant').map((block) => block.text))
        .toEqual(['answer 0', 'answer 1', 'answer 2', 'answer 3', 'half an answer', 'answer 5']);
      expect(timeline('main')).toMatchObject({ incompleteTurnIds: ['t2'], fetchedOlder: true, loadingOlder: false });
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('drops a lower-grade window on a raised-grade tail reset for %s so older pages fill those turns in', async (agentId) => {
    const { controller, client } = await openTranscriptController();
    const turns = Array.from({ length: 6 }, (_, ordinal) => answeredTurn(ordinal));
    // Observed at turn grade: six turn headers, no steps.
    const unsubscribe = controller.subscribeAgent(agentId, () => {});
    try {
      if (agentId === 'main') controller.setFocusedAgent('other-child');
      controller.handleTranscript(gradedReset(agentId, turns.map((turn) => ({ ...turn, steps: [] })), 2, 'turn', false));
      // Raised to delta; the byte-bounded tail carries two turns.
      if (agentId === 'main') controller.setFocusedAgent('main');
      else controller.retainAgentView('workspace:child', agentId, 'delta');
      controller.handleTranscript(gradedReset(agentId, turns.slice(-2), 3, 'delta', true));
      expect(composedTurns(controller, agentId).map((turn) => `${turn.turnId}:${turn.steps.length}`)).toEqual(['t4:1', 't5:1']);
      expect(controller.getAgentState(agentId).hasMoreHistory).toBe(true);
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: agentId, items: turns.slice(0, 4), has_more: false, coverage: { kind: 'full', hasMoreOlder: false } });
      await expect(controller.loadOlderHistory(agentId)).resolves.toEqual({ kind: 'exhausted', changed: true });
      expect(composedTurns(controller, agentId).map((turn) => `${turn.turnId}:${turn.steps.length}`))
        .toEqual(['t0:1', 't1:1', 't2:1', 't3:1', 't4:1', 't5:1']);
      expect(controller.getAgentState(agentId).blocks.filter((block) => block.kind === 'assistant').map((block) => block.text))
        .toEqual(turns.map((turn) => `answer ${turn.ordinal}`));
    } finally {
      unsubscribe();
      controller.close();
    }
  });

  it.each(['main', 'child'] as const)('lets a re-read page replace a retained %s turn that was still running when the window was left', async (agentId) => {
    const { controller, client } = await openTranscriptController();
    if (agentId !== 'main') controller.retainAgentView('workspace:child', agentId, 'delta');
    const leftRunning: import('@kiki/transcript').TranscriptTurn = { ...answeredTurn(2, 'half an ans'), state: 'running', endedAt: undefined,
      steps: [{ ...answeredTurn(2, 'half an ans').steps[0]!, state: 'running' }] };
    controller.handleTranscript(resetEvent(agentId, emptySnapshot({ items: [answeredTurn(0), answeredTurn(1), leftRunning] }), 2));
    try {
      // Another view takes focus and this agent drops below delta: t2 finishes and
      // t3..t12 happen unseen. Raised again, the bounded tail no longer reaches t2.
      if (agentId === 'main') {
        controller.setFocusedAgent('child');
        controller.setFocusedAgent('main');
      } else {
        controller.retainAgentView('workspace:child', agentId, 'off');
        controller.retainAgentView('workspace:child', agentId, 'delta');
      }
      controller.handleTranscript(resetEvent(agentId, emptySnapshot({ items: [10, 11, 12].map((ordinal) => answeredTurn(ordinal)) }), 40, true));
      client.getAgentTranscript
        .mockResolvedValueOnce({ agent_id: agentId, items: [3, 4, 5, 6, 7, 8, 9].map((ordinal) => answeredTurn(ordinal)), has_more: true, next_cursor: 'before-t3' })
        .mockResolvedValueOnce({ agent_id: agentId, items: [answeredTurn(0), answeredTurn(1), answeredTurn(2, 'the complete answer')], has_more: false,
          coverage: { kind: 'full', hasMoreOlder: false } });
      await controller.loadOlderHistory(agentId);
      await controller.loadOlderHistory(agentId);
      const turns = composedTurns(controller, agentId);
      expect(turns.map((turn) => `${turn.turnId}:${turn.state}`)).toEqual(Array.from({ length: 13 }, (_, ordinal) => `t${ordinal}:completed`));
      expect(controller.getAgentState(agentId).blocks.find((block) => block.kind === 'assistant' && block.turnId === 't2')).toMatchObject({ text: 'the complete answer' });
      expect(controller.getAgentState(agentId).blocks.some((block) => 'streaming' in block && block.streaming === true)).toBe(false);
    } finally { controller.close(); }
  });

  it('keeps a body already read for a retained turn when a newer page of that turn only carries its preview', async () => {
    const { controller, client, view } = await openTranscriptController();
    const ref = { source: { kind: 'frame' as const, id: 'f0', turnId: 't0', stepId: 't0.0' }, path: ['text'], revision: 'body-1', kind: 'text' as const, offset: 7, total: 19 };
    const preview = answeredTurn(0, 'preview');
    const previewFrame = { ...preview.steps[0]!.frames[0]!, contentRefs: [ref] };
    const withPreview = (turn: import('@kiki/transcript').TranscriptTurn): import('@kiki/transcript').TranscriptTurn =>
      ({ ...turn, steps: [{ ...turn.steps[0]!, frames: [previewFrame] }] });
    view.transcript.content = vi.fn(async (input: { readonly ref: import('@kiki/transcript').ContentRef }) => ({ ref: input.ref, value: ' and the full body', contentRefs: [] })) as never;
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [{ ...withPreview(preview), state: 'running', endedAt: undefined }, answeredTurn(1)] }), 2, true));
    try {
      await controller.completeContentRead('main', ref.source, ['text']);
      controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [answeredTurn(2)] }), 9, true));
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [withPreview(preview), answeredTurn(1)], has_more: false,
        coverage: { kind: 'full', hasMoreOlder: false } });
      await controller.loadOlderHistory('main');
      const t0 = composedTurns(controller, 'main')[0]!;
      expect(t0.state).toBe('completed');
      expect(t0.steps[0]!.frames[0]).toMatchObject({ text: 'preview and the full body', contentRefs: [] });
    } finally { controller.close(); }
  });

  it('waits on event-driven contentRead signals without scheduling 10ms busy-poll timers, and aborts cleanly', async () => {
    const { controller, client } = await openTranscriptController();
    const step = (ordinal: number, text: string) => ({
      kind: 'step' as const,
      stepId: `t0.s${ordinal}`,
      turnId: 't0',
      ordinal,
      state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: `t0.s${ordinal}.f`, role: 'assistant' as const, text }],
    });
    const partialTurn: import('@kiki/transcript').TranscriptTurn = {
      kind: 'turn',
      turnId: 't0',
      ordinal: 0,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'opening',
      stepsPartial: true,
      steps: [step(2, 'tail')],
    };
    let resolvePage: ((value: AgentTranscriptResponse) => void) | undefined;
    client.getAgentTranscript.mockImplementation(
      () => new Promise<AgentTranscriptResponse>((resolve) => { resolvePage = resolve; }),
    );
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [partialTurn] }), 2, true));

    const shortPolls: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const pollSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof delay === 'number' && delay > 0 && delay <= 50) shortPolls.push(delay);
      return realSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);

    try {
      const abort = new AbortController();
      const abortedRead = controller.completeContentRead('main', { kind: 'turn', id: 't0' }, ['steps'], abort.signal);
      await Promise.resolve();
      abort.abort();
      await expect(abortedRead).rejects.toThrow(/aborted/i);

      const pending = controller.completeContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
      await new Promise<void>((resolve) => realSetTimeout(resolve, 25));
      expect(resolvePage).toBeDefined();
      expect(shortPolls).toEqual([]);
      resolvePage!({
        agent_id: 'main',
        items: [{ ...partialTurn, stepsPartial: false, steps: [step(0, 'head'), step(1, 'mid'), step(2, 'tail')] }],
        has_more: false,
        coverage: { kind: 'full', hasMoreOlder: false },
      });
      await pending;
      expect(shortPolls).toEqual([]);
      expect(composedTurns(controller, 'main')[0]?.steps.map((entry) => entry.ordinal)).toEqual([0, 1, 2]);
    } finally {
      pollSpy.mockRestore();
      controller.close();
    }
  });

  it('shows, for a turn read twice, the copy read later: by cursor within a live epoch, by arrival otherwise', async () => {
    const assistantText = (controller: SessionController) =>
      controller.getState().blocks.flatMap((block) => block.kind === 'assistant' && block.turnId === 't1' ? [block.text] : [])[0];
    // Each page also brings one turn the window does not hold yet, as an older page does.
    const page = (text: string, cursor: { seq: number; epoch: string } | undefined, next: string, older: number): AgentTranscriptResponse =>
      ({ agent_id: 'main', items: [answeredTurn(older), answeredTurn(1, text)], has_more: true, next_cursor: next, cursor });
    const { controller, client, flushAll } = await openTranscriptController();
    try {
      controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [answeredTurn(1, 'reset'), answeredTurn(2)] }), 2, true));
      controller.handleTranscript(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 't1.0',
        frame: { kind: 'text', frameId: 'f1', role: 'assistant', text: 'live at 5' } }], 5));
      flushAll();
      // Read at 4, before the live update: the live copy stays.
      client.getAgentTranscript.mockResolvedValueOnce(page('page at 4', { seq: 4, epoch: 'epoch-canonical' }, 'a', -1));
      await controller.loadOlderMessages();
      expect(assistantText(controller)).toBe('live at 5');
      // Read at 6: the page's copy is the newer one.
      client.getAgentTranscript.mockResolvedValueOnce(page('page at 6', { seq: 6, epoch: 'epoch-canonical' }, 'b', -2));
      await controller.loadOlderMessages();
      expect(assistantText(controller)).toBe('page at 6');
      // No watermark: the page reflects at least the cursor the window had
      // when it was asked for (5), which does not beat the copy read at 6 ...
      client.getAgentTranscript.mockResolvedValueOnce(page('page unmarked', undefined, 'c', -3));
      await controller.loadOlderMessages();
      expect(assistantText(controller)).toBe('page at 6');
      // ... but asked for once the window is at 7, it does.
      controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: { ...answeredTurn(2), steps: undefined } as never }], 7));
      flushAll();
      client.getAgentTranscript.mockResolvedValueOnce(page('page unmarked', undefined, 'd', -4));
      await controller.loadOlderMessages();
      expect(assistantText(controller)).toBe('page unmarked');
    } finally { controller.close(); }
    const cold = await openTranscriptController();
    try {
      const reset = resetEvent('main', emptySnapshot({ items: [answeredTurn(1, 'cold reset'), answeredTurn(2)] }), 0, true);
      if (reset.type !== 'transcript.reset') throw new Error('Expected transcript reset');
      cold.controller.handleTranscript({ ...reset, cursor: { seq: 0, epoch: 'cold:session_test:main' } });
      // Every cold read carries the same cursor: the copy received later wins.
      cold.client.getAgentTranscript.mockResolvedValueOnce(page('cold page', { seq: 0, epoch: 'cold:session_test:main' }, 'a', -1));
      await cold.controller.loadOlderMessages();
      expect(assistantText(cold.controller)).toBe('cold page');
    } finally { cold.controller.close(); }
  });

  it.each(['main', 'child'] as const)('describes where a partial %s turn is missing content, and joins a head and a tail it read separately', async (agentId) => {
    const step = (turnId: string, stepId: string, ordinal: number, text: string) => ({ kind: 'step' as const, stepId, turnId, ordinal, state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: `${stepId}.f`, role: 'assistant' as const, text }] });
    const tail: import('@kiki/transcript').TranscriptTurn = { kind: 'turn', turnId: 't5', ordinal: 5, state: 'completed', origin: { kind: 'other' },
      stepsPartial: true, steps: [37, 38, 39].map((ordinal) => step('t5', `t5.s${ordinal}`, ordinal, `tail ${ordinal}`)) };
    const head: import('@kiki/transcript').TranscriptTurn = { kind: 'turn', turnId: 't5', ordinal: 5, state: 'completed', origin: { kind: 'user' },
      prompt: 'opening', startedAt: '2026-01-01T00:00:00.000Z', stepsPartial: true, steps: [0, 1].map((ordinal) => step('t5', `t5.s${ordinal}`, ordinal, `head ${ordinal}`)) };
    const { controller, client } = await openTranscriptController();
    if (agentId !== 'main') controller.retainAgentView('workspace:child', agentId, 'delta');
    try {
      controller.handleTranscript(resetEvent(agentId, emptySnapshot({ items: [tail] }), 1, true));
      expect(controller.getAgentState(agentId)).toMatchObject({
        hasMoreHistory: true,
        incompleteTurnIds: ['t5'],
        turnGaps: { t5: { at: 'start', reason: 'partial' } },
      });
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: agentId, items: [head], has_more: false });
      await controller.loadOlderMessages(agentId);
      const state = controller.getAgentState(agentId);
      expect(state.incompleteTurnIds).toEqual(['t5']);
      expect(state.turnGaps).toEqual({ t5: { at: 'between', afterStepId: 't5.s1', reason: 'partial' } });
      expect(state.hasMoreHistory).toBe(true);
      expect(state.blocks.filter((block): block is UserBlock => block.kind === 'user').map((block) => block.text)).toEqual(['opening']);
      expect(state.blocks.flatMap((block) => block.kind === 'assistant' && block.turnId === 't5' ? [block.text] : []))
        .toEqual(['head 0', 'head 1', 'tail 37', 'tail 38', 'tail 39']);
    } finally { controller.close(); }
  });

  it('handles find, copy, floor navigation and locate cleanly when old turns are released from the window', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const turns = Array.from({ length: 65 }, (_, ordinal) => answeredTurn(ordinal));
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [turns[0]!] }), 1));
    client.getAgentTranscript.mockImplementation(async (_session, _agent, options) => {
      const input = options as { beforeItem?: string; beforeTurn?: string; pageSize: number };
      const end = input.beforeItem !== undefined ? Number(input.beforeItem) : Number(input.beforeTurn!.slice(1));
      const start = Math.max(0, end - input.pageSize);
      return { agent_id: 'main', items: turns.slice(start, end), has_more: start > 0, next_cursor: start > 0 ? String(start) : undefined,
        coverage: start > 0 ? { kind: 'tail', hasMoreOlder: true } : { kind: 'full', hasMoreOlder: false } };
    });
    try {
      for (let ordinal = 1; ordinal < turns.length; ordinal += 1) {
        const lease = controller.retainHistoryPreview('main', `t${ordinal - 1}`);
        controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: turns[ordinal]! }], ordinal + 1));
        flushAll();
        lease();
      }
      // Turns t0..t20 were released when the window crossed 60 turns.
      expect(controller.getState().oldestMessageId).toBe('t21');
      expect(controller.getState().hasMoreHistory).toBe(true);
      expect(buildFloorEntries(controller.getState().blocks).map((entry) => entry.preview)).not.toContain('prompt 0');
      expect(controller.incompleteTurnOrdinals('main').has(0)).toBe(false);
      await expect(controller.completeTurnContent('main', 0)).rejects.toThrow('Search target is not loaded');
      await expect(controller.copyContentField('main', { kind: 'turn', id: 't0' }, ['prompt'])).rejects.toThrow('Copy target unavailable');
      // Locating a released turn pages older history in until it returns to the window.
      await expect(controller.locateTurn('main', 't0')).resolves.toMatchObject({ changed: true });
      expect(controller.getState().oldestMessageId).toBe('t0');
      expect(buildFloorEntries(controller.getState().blocks)[0]?.preview).toBe('prompt 0');
      await expect(controller.copyContentField('main', { kind: 'turn', id: 't0' }, ['prompt'])).resolves.toBe('prompt 0');
    } finally { controller.close(); }
  });

  it('never trims history an older read placed until the reader has been to it and back', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const turns = Array.from({ length: 140 }, (_, ordinal) => historyTurn(ordinal));
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: turns.slice(-40), olderCursor: '100' }), 1, true));
    client.getAgentTranscript.mockImplementation(async (_session, _agent, options) => {
      const end = Number((options as { beforeItem: string }).beforeItem);
      return { agent_id: 'main', items: turns.slice(end - 40, end), has_more: true, next_cursor: String(end - 40) };
    });
    const tail = controller.retainHistoryPreview('main', 'history-139');
    try {
      // A look-back that pages twice while the reader stays at the tail,
      // with live turns published in between.
      await controller.loadOlderMessages();
      controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: historyTurn(140) }], 2));
      flushAll();
      await controller.loadOlderMessages();
      controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: historyTurn(141) }], 3));
      flushAll();
      expect(historyTexts(controller)).toHaveLength(122);
      // The reader goes up to what was paged in, and comes back.
      controller.retainHistoryPreview('main', 'history-30')();
      const back = controller.retainHistoryPreview('main', 'history-141');
      controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: historyTurn(142) }], 4));
      flushAll();
      expect(historyTexts(controller)).toHaveLength(40);
      back();
    } finally {
      tail();
      controller.close();
    }
  });

  it('keeps the agent tree’s parent link for a child spawned in a trimmed turn', async () => {
    const { controller, flushAll } = await openTranscriptController();
    const spawning = { ...answeredTurn(0), steps: [{ kind: 'step' as const, stepId: 't0.0', turnId: 't0', ordinal: 0, state: 'completed' as const,
      startedAt: '2026-01-01T00:00:00.000Z', frames: [{ kind: 'tool' as const, frameId: 'spawn', toolCallId: 'call-spawn', name: 'Agent', state: 'done' as const,
        agentRefs: [{ agentId: 'child-old', role: 'child' as const }] }] }] };
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [spawning] }), 1));
    expect(controller.getForest()?.byId['child-old']).toMatchObject({ parentAgentId: 'main', parentToolCallId: 'call-spawn' });
    try {
      for (let ordinal = 1; ordinal <= 62; ordinal += 1) {
        const lease = controller.retainHistoryPreview('main', `t${ordinal - 1}`);
        controller.handleTranscript(opsEvent('main', [{ op: 'turn.upsert', turn: { ...answeredTurn(ordinal), steps: undefined } as never }], ordinal + 1));
        flushAll();
        lease();
      }
      expect(controller.getState().oldestMessageId).not.toBe('t0');
      expect(controller.getForest()?.byId['child-old']).toMatchObject({ parentAgentId: 'main', parentToolCallId: 'call-spawn' });
    } finally { controller.close(); }
  });

  it('keeps a delivered row visible across a bounded same-epoch reset and loads it once from cold tail history', async () => {
    const deliveredPrompt = {
      promptId: 'prompt-111', userMessageId: 'user-111', status: 'completed' as const,
      content: [{ type: 'text' as const, text: 'row 111 full text' }], createdAt: '2026-01-01T00:01:51.000Z',
      finishedAt: '2026-01-01T00:01:52.000Z',
    };
    const deliveredTurn = {
      kind: 'turn' as const, turnId: 'turn-111', ordinal: 111, state: 'completed' as const,
      origin: { kind: 'user' as const, payload: { promptId: deliveredPrompt.promptId, userMessageId: deliveredPrompt.userMessageId } },
      prompt: 'row 111 full text', startedAt: deliveredPrompt.createdAt, endedAt: deliveredPrompt.finishedAt, steps: [],
    };
    const tailTurn = (ordinal: 113 | 114) => ({
      kind: 'turn' as const, turnId: `turn-${ordinal}`, ordinal, state: 'completed' as const,
      origin: { kind: 'other' as const }, prompt: `tail ${ordinal}`, startedAt: `2026-01-01T00:01:${ordinal}.000Z`, steps: [],
    });
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [deliveredTurn], prompts: [deliveredPrompt] }), 1, true));
    expect(historyTexts(controller)).toEqual(['row 111 full text']);
    // Nothing held reaches the new tail (turn 112 may exist): the held row
    // cannot stay without a hole in the window, so it becomes older history
    // not loaded, and one older read brings it back.
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [tailTurn(113), tailTurn(114)] }), 2, true));
    expect(historyTexts(controller)).toEqual([]);
    expect(controller.getState().hasMoreHistory).toBe(true);
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [deliveredTurn], has_more: false });
    await expect(controller.loadOlderMessages()).resolves.toBe(true);
    expect(historyTexts(controller)).toEqual(['row 111 full text']);
    controller.close();
    const cold = await openTranscriptController();
    cold.controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [tailTurn(113), tailTurn(114)] }), 1, true));
    cold.client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [deliveredTurn], has_more: false });
    await expect(cold.controller.loadOlderMessages()).resolves.toBe(true);
    const users = cold.controller.getState().blocks.filter((block): block is UserBlock => block.kind === 'user' && block.userMessageId === deliveredPrompt.userMessageId);
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe('row 111 full text');
    expect(cold.client.getAgentTranscript).toHaveBeenCalledExactlyOnceWith('session_test', 'main', expect.objectContaining({ beforeTurn: 'turn-113' }));
    cold.controller.close();
  });

  it('loads a partial global prompt collection through one entity page without overwriting a live upsert', async () => {
    const prompt = (promptId: string, text: string) => ({
      promptId, userMessageId: `user-${promptId}`, status: 'queued' as const,
      content: [{ type: 'text' as const, text }], createdAt: '2026-01-01T00:00:00.000Z',
    });
    const initial = Array.from({ length: 8 }, (_, index) => prompt(`p-${index}`, `initial ${index}`));
    const stale = prompt('p-0', 'stale page text');
    const page = [stale, ...Array.from({ length: 4 }, (_, index) => prompt(`p-${index + 8}`, `page ${index + 8}`))];
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>();
    const held = deferred<Awaited<ReturnType<NonNullable<SessionViewFacade['transcript']['entities']>>>>();
    entities.mockImplementationOnce(() => held.promise);
    const { controller, deliver, flushAll } = await openEntityController(entities);
    deliver(resetEvent('main', emptySnapshot({
      prompts: initial,
      globalCoverage: {
        version: 1,
        tasks: { returned: 0, total: 0, hasMore: false },
        attachments: { returned: 0, total: 0, hasMore: false },
        prompts: { returned: 8, total: 12, hasMore: true },
      },
    }), 1, true));
    const loading = controller.loadTranscriptEntities('main', 'prompt');
    expect(entities).toHaveBeenCalledExactlyOnceWith({ agentId: 'main', kind: 'prompt', cursor: undefined, limit: 20 }, { signal: expect.any(AbortSignal) });
    deliver(opsEvent('main', [{ op: 'prompt.upsert', prompt: prompt('p-0', 'live full text') }], 2));
    flushAll();
    held.resolve({ session_id: 'session_test', agent_id: 'main', kind: 'prompt', items: page, has_more: false, total: 12 });
    await expect(loading).resolves.toBe(true);
    expect(controller.getState().globalCoverage?.prompts).toEqual({ returned: 12, total: 12, hasMore: false });
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'live full text')).toBe(true);
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'stale page text')).toBe(false);
    controller.close();
  });

  it.each([undefined, '', 'same'] as const)('keeps entity pagination retryable after a network failure and rejects %s cursor progress', async (invalidCursor) => {
    const prompt = (promptId: string) => ({ promptId, status: 'queued' as const, content: [{ type: 'text' as const, text: promptId }], createdAt: '2026-01-01T00:00:00.000Z' });
    const page = (promptId: string, hasMore: boolean, nextCursor?: string) => ({
      session_id: 'session_test', agent_id: 'main', kind: 'prompt' as const, items: [prompt(promptId)], has_more: hasMore, total: 2,
      next_cursor: nextCursor,
    }) as Awaited<ReturnType<NonNullable<SessionViewFacade['transcript']['entities']>>>;
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>()
      .mockRejectedValueOnce(new Error('entity network down'));
    if (invalidCursor === 'same') {
      entities
        .mockResolvedValueOnce(page('p-0', true, 'cursor-1'))
        .mockResolvedValueOnce(page('p-invalid', true, 'cursor-1'))
        .mockResolvedValueOnce(page('p-recovered', false));
    } else {
      entities
        .mockResolvedValueOnce(page('p-invalid', true, invalidCursor === undefined ? undefined : invalidCursor))
        .mockResolvedValueOnce(page('p-recovered', false));
    }
    const { controller, deliver } = await openEntityController(entities);
    deliver(resetEvent('main', emptySnapshot({ prompts: [], globalCoverage: {
      version: 1,
      tasks: { returned: 0, total: 0, hasMore: false },
      attachments: { returned: 0, total: 0, hasMore: false },
      prompts: { returned: 0, total: 2, hasMore: true },
    } }), 1, true));
    await expect(controller.loadTranscriptEntities('main', 'prompt')).resolves.toBe(false);
    expect(controller.getState().detailLoads['entities:prompt']).toEqual({ status: 'error', message: 'entity network down' });
    const firstPage = await controller.loadTranscriptEntities('main', 'prompt');
    let invalidPage = firstPage;
    if (invalidCursor === 'same') {
      expect(firstPage).toBe(true);
      expect(controller.getState().detailLoads['entities:prompt']).toBeUndefined();
      expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'p-0')).toBe(true);
      invalidPage = await controller.loadTranscriptEntities('main', 'prompt');
    }
    expect(invalidPage).toBe(false);
    expect(controller.getState().detailLoads['entities:prompt']).toEqual({ status: 'error', message: 'Transcript entity page did not advance its cursor' });
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'p-invalid')).toBe(false);
    const expectedRetryCursor = invalidCursor === 'same' ? 'cursor-1' : undefined;
    expect(entities.mock.calls.at(-1)?.[0]).toMatchObject({ cursor: expectedRetryCursor });
    await expect(controller.loadTranscriptEntities('main', 'prompt')).resolves.toBe(true);
    expect(controller.getState().detailLoads['entities:prompt']).toBeUndefined();
    expect(entities.mock.calls.at(-1)?.[0]).toMatchObject({ cursor: expectedRetryCursor });
    controller.close();
  });

  it('ignores an old entity page and error after a reset while allowing the new generation to load', async () => {
    const prompt = (promptId: string, text: string) => ({ promptId, status: 'queued' as const, content: [{ type: 'text' as const, text }], createdAt: '2026-01-01T00:00:00.000Z' });
    const oldPage = deferred<Awaited<ReturnType<NonNullable<SessionViewFacade['transcript']['entities']>>>>();
    const freshPage = deferred<Awaited<ReturnType<NonNullable<SessionViewFacade['transcript']['entities']>>>>();
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>()
      .mockImplementationOnce(() => oldPage.promise)
      .mockImplementationOnce(() => freshPage.promise);
    const { controller, deliver } = await openEntityController(entities);
    deliver(resetEvent('main', emptySnapshot({ prompts: [prompt('old', 'old text')] }), 1, true));
    const oldLoad = controller.loadTranscriptEntities('main', 'prompt');
    deliver(resetEvent('main', emptySnapshot({ prompts: [prompt('new', 'new text')] }), 2, true));
    const freshLoad = controller.loadTranscriptEntities('main', 'prompt');
    expect(entities).toHaveBeenCalledTimes(2);
    freshPage.resolve({ session_id: 'session_test', agent_id: 'main', kind: 'prompt', items: [prompt('fresh', 'fresh text')], has_more: false, total: 2 });
    expect(await freshLoad).toBe(true);
    oldPage.reject(new Error('old entity network down'));
    expect(await oldLoad).toBe(false);
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'new text')).toBe(true);
    expect(controller.getState().detailLoads['entities:prompt']).toBeUndefined();
    controller.close();
  });

  it('keeps unknown coverage partial after requested pagination reaches its source boundary', async () => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(1)] }), 1, true));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [historyTurn(0)], has_more: false,
      coverage: { kind: 'unknown', hasMoreOlder: true } });
    await readHistoryToBoundary(controller);
    try {
      await waitFor(() => !controller.getState().hasMoreHistory);
      expect(controller.getState().historyCoverageKind).toBe('unknown');
      expect(historyTexts(controller)).toEqual(['History 0', 'History 1']);
    } finally { controller.close(); }
  });

  it.each(['suspend', 'close', 'reset'] as const)('aborts obsolete page HTTP metadata on %s and ignores its late body', async (action) => {
    const { controller, client } = await openTranscriptController();
    const held = deferred<AgentTranscriptResponse>();
    let signal: AbortSignal | undefined;
    const view = fakeView(client, {});
    view.transcript.page = async (_input, options) => { signal = options?.signal; return held.promise as ReturnType<SessionViewFacade['transcript']['page']>; };
    const scoped = new SessionController(client as unknown as KikiClient, view, 'session_test');
    await scoped.open();
    scoped.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)] }), 1, true));
    const first = scoped.loadOlderMessages();
    const second = scoped.loadOlderMessages();
    try {
      await waitFor(() => signal !== undefined);
      expect(signal?.aborted).toBe(false);
      if (action === 'suspend') scoped.suspend();
      else if (action === 'close') scoped.close();
      else scoped.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(9)] }), 2));
      expect(signal?.aborted).toBe(true);
      held.resolve({ agent_id: 'main', items: [historyTurn(0)], has_more: false });
      expect(await first).toBe(false);
      expect(await second).toBe(false);
      expect(historyTexts(scoped)).not.toContain('History 0');
      expect(scoped.getState().loadingOlder).toBe(false);
    } finally { scoped.close(); controller.close(); }
  });

  it.each([false, true])('cancels only abandoned older-page consumers and rejects a late abandoned body (last=%s)', async (cancelLast) => {
    const { controller, client } = await openTranscriptController();
    const held = deferred<AgentTranscriptResponse>();
    let wireSignal: AbortSignal | undefined;
    const view = fakeView(client, {});
    view.transcript.page = async (_input, options) => { wireSignal = options?.signal; return held.promise as ReturnType<SessionViewFacade['transcript']['page']>; };
    const scoped = new SessionController(client as unknown as KikiClient, view, 'session_test');
    await scoped.open();
    scoped.handleTranscript(resetEvent('main', emptySnapshot({ items: [historyTurn(2)] }), 1, true));
    const firstDemand = new AbortController();
    const secondDemand = new AbortController();
    const first = scoped.loadOlderMessages('main', firstDemand.signal);
    const second = scoped.loadOlderMessages('main', secondDemand.signal);
    firstDemand.abort();
    expect(await first).toBe(false);
    expect(wireSignal?.aborted).toBe(false);
    if (cancelLast) secondDemand.abort();
    expect(wireSignal?.aborted).toBe(cancelLast);
    held.resolve({ agent_id: 'main', items: [historyTurn(0)], has_more: false });
    expect(await second).toBe(!cancelLast);
    await held.promise;
    expect(historyTexts(scoped).includes('History 0')).toBe(!cancelLast);
    expect(scoped.getState().loadingOlder).toBe(false);
    scoped.close();
    controller.close();
  });

  it('shares a pending older-page request between two views of one agent', async () => {
    const { controller, client } = await openTranscriptController();
    controller.retainAgentView('route', 'child-1', 'delta');
    controller.retainAgentView('tab', 'child-1', 'delta');
    controller.handleTranscript(resetEvent('child-1', userTurnSnapshot({ assistantText: 'shared' }), 1, true));
    const held = deferred<AgentTranscriptResponse>();
    client.getAgentTranscript.mockImplementationOnce(async () => held.promise);
    const first = controller.loadOlderMessages('child-1');
    const second = controller.loadOlderMessages('child-1');
    controller.releaseAgentView('route');
    expect(client.getAgentTranscript).toHaveBeenCalledTimes(1);
    held.resolve({ agent_id: 'child-1', items: [{ kind: 'turn', turnId: 't0', prompt: 'older', steps: [] }], has_more: false });
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(controller.getAgentState('child-1').blocks.some((block) => block.kind === 'user' && block.text === 'older')).toBe(true);
    controller.close();
  });

  it('retains the reopened bound model through sparse resets but accepts explicit transcript model changes', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    client.snapshot.mockResolvedValue(snapshot({ session: { ...session, agent_config: { model: 'bound-first', profile: 'pinned-profile' } } }));
    await controller.open();
    flushAll();
    expect(controller.getState().model).toBe('bound-first');
    const reset = (seq: number, meta: object) => {
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.reset', agent_id: 'main', seq,
        snapshot: { items: [], agents: [], tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta },
      }));
      flushAll();
    };
    reset(1, {});
    expect(controller.getState().model).toBe('bound-first');
    expect(resolveEffectiveModel(undefined, controller.getState().model, 'unavailable-default')).toBe('bound-first');
    expect(resolveEffectiveModel('user-override', controller.getState().model, 'unavailable-default')).toBe('user-override');
    expect(controller.getState().profile).toBe('pinned-profile');
    reset(2, { agent: { model: 'explicit-second' } });
    expect(controller.getState().model).toBe('explicit-second');
    reset(3, { agent: { usage: { total: { inputOther: 1, output: 2, inputCacheRead: 0, inputCacheCreation: 0 } } } });
    expect(controller.getState().model).toBe('explicit-second');
    controller.close();
  });

  it('keeps REST and WS unknown coverage visible without discarding earlier turns', async () => {
    const { controller, client } = await openTranscriptController();
    const newer = { kind: 'turn' as const, turnId: 't2', ordinal: 2, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'newer', steps: [] };
    const older = { kind: 'turn' as const, turnId: 't1', ordinal: 1, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'older', steps: [] };
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [newer] }), 1, true));
    client.getAgentTranscript
      .mockResolvedValueOnce({
        agent_id: 'main', items: [older], has_more: false,
        coverage: { kind: 'unknown', hasMoreOlder: true },
      })
      .mockResolvedValueOnce({
        agent_id: 'main', items: [], has_more: false,
        coverage: { kind: 'full', hasMoreOlder: false },
      });
    await expect(controller.loadOlderMessages()).resolves.toBe(true);
    expect(controller.getState()).toMatchObject({ historyCoverageKind: 'unknown', hasMoreHistory: false });
    await expect(controller.loadOlderMessages()).resolves.toBe(false);
    expect(client.getAgentTranscript).toHaveBeenCalledTimes(1);
    const unknownReset = resetEvent('main', emptySnapshot({ items: [] }), 2, true);
    if (unknownReset.type !== 'transcript.reset') throw new Error('Expected transcript reset');
    const beforeResetVersion = controller.getState().transcriptResetVersion;
    controller.handleTranscript({ ...unknownReset, coverage: { kind: 'unknown', hasMoreOlder: true } });
    expect(controller.getState()).toMatchObject({
      historyCoverageKind: 'unknown', hasMoreHistory: true, transcriptResetVersion: beforeResetVersion,
    });
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'older')).toBe(true);
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [newer] }), 3, true));
    expect(controller.getState().historyCoverageKind).toBe('unknown');
    controller.handleTranscript(resetEvent('main', emptySnapshot({ items: [newer] }), 4));
    expect(controller.getState().historyCoverageKind).toBe('full');
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'older')).toBe(false);
    controller.close();
  });

  it.each(['main', 'child-1'])('advances a live watermarked unknown reset and rejects stale state for %s', async (agentId) => {
    const { controller, flushAll } = await openTranscriptController();
    const off = agentId === 'main' ? () => {} : controller.subscribeAgent(agentId, vi.fn());
    const state = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    try {
      const running = userTurnSnapshot({ streaming: true, assistantText: 'partial answer' });
      controller.handleTranscript(resetEvent(agentId, running, 1));
      flushAll();
      const ended = resetEvent(agentId, userTurnSnapshot({ assistantText: 'complete answer' }), 2, true);
      if (ended.type !== 'transcript.reset') throw new Error('Expected transcript reset');
      controller.handleTranscript({ ...ended, coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'live', readiness: 'partial', reason: 'source_unverified', watermark: { transcript: ended.cursor } } });
      flushAll();
      expect(state()).toMatchObject({ historyCoverageKind: 'unknown', hasMoreHistory: true });
      expect(state().blocks.some(block => block.kind === 'assistant' && block.text === 'complete answer')).toBe(true);
      controller.handleTranscript({ ...ended, cursor: { ...ended.cursor, seq: 1 }, snapshot: running,
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'live', readiness: 'partial', reason: 'source_unverified', watermark: { transcript: { ...ended.cursor, seq: 1 } } } });
      flushAll();
      expect(state().blocks.some(block => block.kind === 'assistant' && block.text === 'complete answer')).toBe(true);
      expect(controller.getAgentTranscriptCursor(agentId)).toEqual(ended.cursor);
    } finally { off(); controller.close(); }
  });

  it('converges hasMoreHistory to false on unknown-coverage live t0 pages and resets with explicit hasMoreOlder=false', async () => {
    const t0: import('@kiki/transcript').TranscriptTurn = {
      kind: 'turn',
      turnId: 't0',
      ordinal: 0,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'hello top',
      steps: [{
        kind: 'step',
        stepId: 't0.0',
        turnId: 't0',
        ordinal: 0,
        state: 'completed',
        frames: [{ kind: 'text', frameId: 'a0', role: 'assistant', text: 'first reply' }],
      }],
    };
    const { controller, client, flushAll } = await openTranscriptController();
    try {
      const reset = resetEvent('main', emptySnapshot({ items: [t0], hasMoreOlder: false }), 1);
      if (reset.type !== 'transcript.reset') throw new Error('Expected transcript reset');
      controller.handleTranscript({
        ...reset,
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'live', readiness: 'partial', reason: 'source_unverified', watermark: { transcript: reset.cursor } },
      });
      flushAll();
      expect(controller.getState()).toMatchObject({
        hasMoreHistory: false,
        historyCoverageKind: 'unknown',
        olderError: undefined,
      });
      expect(await controller.loadOlderHistory()).toEqual({ kind: 'exhausted', changed: false });
      expect(client.getAgentTranscript).not.toHaveBeenCalled();

      // A subsequent unknown reset with kept items and explicit hasMoreOlder=false must not re-enable hasMoreHistory.
      const newerReset = resetEvent('main', emptySnapshot({ items: [historyTurn(1)], hasMoreOlder: false }), 2);
      if (newerReset.type !== 'transcript.reset') throw new Error('Expected transcript reset');
      controller.handleTranscript({
        ...newerReset,
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'live', readiness: 'partial', reason: 'source_unverified', watermark: { transcript: newerReset.cursor } },
      });
      flushAll();
      expect(controller.getState().hasMoreHistory).toBe(false);
      expect(controller.getState().olderError).toBeUndefined();
    } finally { controller.close(); }
  });

  it('keeps hasMoreHistory false when first-screen HTTP seed returns has_more=false with unknown coverage', async () => {
    const fixture = bootstrapViewFixture();
    const t0 = historyTurn(0);
    fixture.channel.transcriptPage = vi.fn(async () => ({
      session_id: 'session_test',
      agent_id: 'child-1',
      items: [t0],
      has_more: false,
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
      agents: [],
      pending_interactions: [],
      coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source: 'live', readiness: 'partial', reason: 'source_unverified' },
    }) as unknown as Awaited<ReturnType<SessionViewChannel['transcriptPage']>>);
    const controller = new SessionController({} as KikiClient, fixture.view, 'session_test');
    try {
      const opening = controller.open();
      fixture.send({ type: 'snapshot', generation: 1, snapshot: snapshot() });
      fixture.send({ type: 'ready', generation: 1, currentSessionCursor: { seq: 10, epoch: 'epoch-1' }, reconnected: false });
      await opening;
      controller.retainAgentView('tab', 'child-1', 'delta');
      await waitFor(() => controller.getAgentState('child-1').blocks.length > 0);
      expect(controller.getAgentState('child-1')).toMatchObject({
        hasMoreHistory: false,
        historyCoverageKind: 'unknown',
        olderError: undefined,
      });
      expect(await controller.loadOlderHistory('child-1')).toEqual({ kind: 'exhausted', changed: false });
    } finally { controller.close(); }
  });

  it.each(['empty', 'marker-only'] as const)('loads older history for an unverified %s branch without a reset cursor', async (shape) => {
    const { controller, client, flushAll } = await openTranscriptController();
    const marker = { kind: 'marker' as const, markerId: 'branch.base', marker: 'branch.base' };
    const agentId = 'branch-1';
    try {
      const reset = resetEvent(agentId, emptySnapshot({ items: shape === 'marker-only' ? [marker] : [] }), 1, true);
      controller.handleTranscript({ ...reset, coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'live', readiness: 'partial', reason: 'source_unverified' } });
      flushAll();
      expect(controller.getAgentState(agentId).hasMoreHistory).toBe(true);
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: agentId, items: [], has_more: false,
        coverage: { kind: 'unknown', hasMoreOlder: true } });
      expect((await controller.loadOlderHistory(agentId)).kind).toBe('exhausted');
      expect(controller.getAgentState(agentId)).toMatchObject({ hasMoreHistory: false, olderError: undefined, loadingOlder: false });
      expect(await controller.loadOlderHistory(agentId)).toEqual({ kind: 'exhausted', changed: false });
      expect(client.getAgentTranscript).toHaveBeenCalledExactlyOnceWith('session_test', agentId,
        expect.objectContaining({ beforeItem: shape === 'marker-only' ? 'marker:branch.base' : undefined, beforeTurn: undefined }));
    } finally { controller.close(); }
  });

  it('uses the explicit pagination boundary when a later unverified branch reset is still empty', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const agentId = 'branch-1';
    const coverage = { kind: 'unknown', hasMoreOlder: true } as const;
    try {
      controller.handleTranscript({ ...resetEvent(agentId, emptySnapshot(), 1, true), coverage });
      flushAll();
      expect(controller.getAgentState(agentId).hasMoreHistory).toBe(true);
      controller.handleTranscript({ ...resetEvent(agentId, emptySnapshot(), 2), coverage });
      flushAll();
      expect(controller.getAgentState(agentId)).toMatchObject({ hasMoreHistory: false, historyCoverageKind: 'unknown', olderError: undefined });
      expect(await controller.loadOlderHistory(agentId)).toEqual({ kind: 'exhausted', changed: false });
      expect(client.getAgentTranscript).not.toHaveBeenCalled();
    } finally { controller.close(); }
  });

  it('does not adopt snapshot messages or in-flight text on open', async () => {
    const { controller, client, socket } = await openTranscriptController();
    expect(client.snapshot).toHaveBeenCalledWith('session_test', { transcript: true });
    expect(client.listMessages).not.toHaveBeenCalled();
    expect(socket.subscribe).toHaveBeenCalledWith(
      'session_test',
      { seq: 10, epoch: 'epoch-1' },
      expect.objectContaining({ '*': 'off', main: 'delta' }),
    );
    expect(controller.getState().blocks).toEqual([]);
    controller.close();
  });

  it.each(['baseline', 'meta-before-reset', 'resync', 'resync-pending'] as const)('keeps a cold child idle until its delayed live baseline and retains running metadata (%s)', async (order) => {
    const { controller, client, flushAll } = await openTranscriptController();
    const childId = 'child-1';
    const offChild = controller.subscribeAgent(childId, vi.fn());
    const coldEpoch = 'cold:session_test:child-1';
    const liveEpoch = 'live-child';
    const cold = { ...resetEvent(childId, userTurnSnapshot({ streaming: true }), 0), cursor: { seq: 0, epoch: coldEpoch } };
    const baseline = { ...resetEvent(childId, userTurnSnapshot(), 1), cursor: { seq: 1, epoch: liveEpoch } };
    const running = { ...opsEvent(childId, [{ op: 'meta.merge', meta: {
      activity: 'turn', agent: { phase: { kind: 'running', turnId: 2, step: 1, stepId: 't2.1', since: 0 } },
    } }], 2), cursor: { seq: 2, epoch: liveEpoch } };
    const shell = deferred<SessionSnapshotResponse>();
    const liveBaseline = deferred<void>();
    let resync: Promise<void> | undefined;
    try {
      controller.handleTranscript(cold);
      flushAll();
      expect(controller.getAgentState(childId).busy).toBe(false);
      expect(controller.getAgentTranscriptCursor(childId)?.epoch).toBe(coldEpoch);
      client.snapshot.mockImplementationOnce(() => shell.promise);
      resync = controller.resync();
      expect(controller.getState().resyncing).toBe(true);
      const activation = liveBaseline.promise.then(() => controller.handleTranscript(baseline));
      flushAll();
      expect(controller.getAgentState(childId).busy).toBe(false);
      if (!order.startsWith('resync')) {
        shell.resolve(snapshot({ epoch: 'live-session' }));
        await resync;
      }
      liveBaseline.resolve();
      await activation;
      controller.handleTranscript(running);
      if (order === 'meta-before-reset') controller.handleTranscript(baseline);
      if (order !== 'resync-pending') {
        flushAll();
        expect(controller.getAgentState(childId).busy).toBe(true);
      }
      if (order.startsWith('resync')) {
        shell.resolve(snapshot({ epoch: 'live-session' }));
        await resync;
      }
      flushAll();
      expect(controller.getAgentState(childId).transcriptReady).toBe(true);
      expect(controller.getAgentTranscriptCursor(childId)).toEqual({ seq: 2, epoch: liveEpoch });
      controller.handleTranscript(baseline);
      flushAll();
      expect(controller.getAgentState(childId).busy).toBe(true);
      controller.handleTranscript({ ...opsEvent(childId, [{ op: 'meta.merge', meta: {
        activity: 'idle', agent: { phase: { kind: 'ended', turnId: 2, reason: 'completed', durationMs: 1, at: 1 } },
      } }], 3), cursor: { seq: 3, epoch: liveEpoch } });
      flushAll();
      expect(controller.getAgentState(childId).busy).toBe(false);
    } finally {
      liveBaseline.resolve();
      shell.resolve(snapshot({ epoch: 'live-session' }));
      await resync;
      offChild();
      controller.close();
    }
  });

  it.each([false, true])('clears child baseline readiness and resume cursors across an unrefreshed boundary (rewrite=%s)', async (rewrite) => {
    const { controller, client, view, flushAll } = await openTranscriptController();
    const childId = 'child-1';
    const offChild = controller.subscribeAgent(childId, vi.fn());
    const subscribe = vi.spyOn(view, 'subscribe');
    const shell = deferred<SessionSnapshotResponse>();
    let restoring: Promise<void> | undefined;
    try {
      controller.handleTranscript(resetEvent(childId, userTurnSnapshot(), 1));
      client.snapshot.mockImplementationOnce(() => shell.promise);
      restoring = controller.resync({ rewrite });
      if (rewrite) controller.handleTranscript(resetEvent(childId, userTurnSnapshot({ streaming: true }), 2));
      shell.resolve(snapshot({ epoch: 'new-session-epoch' }));
      await restoring;
      flushAll();
      expect(controller.getAgentState(childId).transcriptReady).toBe(false);
      expect(subscribe.mock.calls.at(-1)?.[0].transcriptSince?.[childId]).toBeUndefined();
      controller.handleTranscript({ ...resetEvent(childId, userTurnSnapshot(), 0), cursor: { seq: 0, epoch: 'new-child-epoch' } });
      flushAll();
      expect(controller.getAgentState(childId)).toMatchObject({ busy: false, transcriptReady: true });
      expect(controller.getAgentTranscriptCursor(childId)).toEqual({ seq: 0, epoch: 'new-child-epoch' });
    } finally {
      shell.resolve(snapshot());
      await restoring;
      offChild();
      controller.close();
    }
  });

  it('converges reset then ops once and does not mix legacy timeline frames', async () => {
    const { controller, socket, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, {
          state: 'running',
          prompt: 'hi',
          steps: [makeStep('t1.1', 't1', 1, [textFrame('f1', 'Hello')], { state: 'running' })],
        })],
      }),
    }));
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 2,
      ops: [{ op: 'frame.upsert', turnId: 't1', stepId: 't1.1', frame: textFrame('f1', 'Hello world') }],
    }));
    flushAll();
    const assistants = controller.getState().blocks.filter((block) => block.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({ id: 'agent-frame-f1', text: 'Hello world' });

    deliverFrame(controller, frame({ type: 'assistant.delta', turnId: 1, delta: ' extra' } as never, { volatile: true, offset: 11 }));
    flushAll();
    expect(controller.getState().blocks.filter((block) => block.kind === 'assistant')).toHaveLength(1);
    expect(socket.restartGeneration).not.toHaveBeenCalled();
    controller.close();
  });

  it('keeps a running child running until a terminal task op arrives', async () => {
    const { controller, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, {
          state: 'running',
          steps: [makeStep('t1.1', 't1', 1, [
            toolFrame('spawn', 'tc-agent', 'Agent', { state: 'running', agentRefs: [{ agentId: 'child-1', role: 'child' }] }),
          ], { state: 'running' })],
        })],
        tasks: [subagentTask('task-1', 'child-1', { description: 'child-1', startedAt: undefined })],
      }),
    }));
    expect(controller.getForest()?.byId['child-1']?.status).toBe('running');
    expect(controller.getState().blocks.find((block) => block.kind === 'tool' && block.toolCallId === 'tc-agent'))
      .toMatchObject({ agentRefs: [{ agentId: 'child-1', role: 'child' }] });

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 2,
      ops: [{ op: 'task.upsert', task: subagentTask('task-1', 'child-1', { state: 'completed', description: 'child-1', startedAt: undefined }) }],
    }));
    flushAll();
    expect(controller.getForest()?.byId['child-1']?.status).toBe('completed');
    controller.close();
  });

  it('does not paint queued replace/steer as aborted or stopped', async () => {
    const { controller } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({
        prompts: [{
          promptId: 'p-queued',
          status: 'queued',
          createdAt: FIXED_AT,
          content: [{ type: 'text', text: 'later' }],
        }],
      }),
    }));
    expect(controller.getState().queuedPromptIds).toEqual(['p-queued']);
    expect(controller.getState().blocks.some((block) => 'stopped' in block && block.stopped === true)).toBe(false);
    expect(controller.getState().blocks.some((block) => block.kind === 'notice' && block.text.includes('aborted'))).toBe(false);
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'later',
      promptId: 'p-queued',
      promptStatus: 'queued',
    });
    controller.close();
  });

  it.each(['main', 'child-1'])('prepends older %s pages by entity id and clears them on reset', async (agentId) => {
    const { controller, client } = await openTranscriptController();
    if (agentId !== 'main') controller.retainAgentView('timeline', agentId, 'delta');
    const state = () => controller.getAgentState(agentId);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: agentId,
      has_more_older: true,
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t2', 2, { prompt: 'new' })],
        hasMoreOlder: true,
      }),
    }));
    const olderPage = {
      agent_id: agentId,
      has_more: true,
      items: [makeTurn('t1', 1, { prompt: 'old' }), makeTurn('t2', 2, { prompt: 'new' })],
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
    };
    client.getAgentTranscript.mockResolvedValueOnce(olderPage).mockResolvedValueOnce(olderPage);
    await expect(controller.loadOlderMessages(agentId)).resolves.toBe(true);
    const firstIds = state().blocks.map((block) => block.id);
    await expect(controller.loadOlderMessages(agentId)).resolves.toBe(false);
    expect(state().olderError).toBe('History page did not advance its cursor');
    expect(state().blocks.map((block) => block.id)).toEqual(firstIds);

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: agentId,
      has_more_older: false,
      seq: 3,
      snapshot: emptySnapshot({ items: [makeTurn('t9', 9, { prompt: 'fresh' })] }),
    }));
    expect(state().blocks.some((block) => block.id.includes('t1'))).toBe(false);
    expect(state().blocks.some((block) => block.id.includes('t9'))).toBe(true);
    controller.close();
  });

  it.each(['main', 'child-1'])('removes rewritten turns from retained history for %s before publishing a replacement', async (agentId) => {
    const { controller, client, flushAll } = await openTranscriptController();
    const turn = (ordinal: number, messageId: string, prompt: string) => ({
      kind: 'turn' as const, turnId: `t${ordinal}`, ordinal, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt, steps: [],
      message: { messageId, role: 'user' as const, revision: 0, provenance: { source: 'engine' as const } },
    });
    const kept = turn(0, 'kept-message', 'keep this earlier message');
    const original = turn(1, 'edited-message', 'original');
    const followup = turn(2, 'followup-message', 'discard this followup');
    const read = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    try {
      controller.handleTranscript(resetEvent(agentId, emptySnapshot({ items: [followup] }), 1, true));
      client.getAgentTranscript.mockResolvedValueOnce({ agent_id: agentId, items: [kept, original], has_more: true });
      await controller.loadOlderMessages(agentId);
      expect(read().blocks.filter((block) => block.kind === 'user')).toHaveLength(3);
      const held = deferred<AgentTranscriptResponse>();
      client.getAgentTranscript.mockReturnValueOnce(held.promise);
      const pending = controller.loadOlderHistory(agentId);
      await waitFor(() => client.getAgentTranscript.mock.calls.length === 2);
      const replacement = turn(3, 'edited-message', 'edited');
      const ops = [{ op: 'items.remove' as const, ids: ['t1', 't2'] }, { op: 'turn.upsert' as const, turn: replacement }];
      controller.handleTranscript(opsEvent(agentId, ops, 2));
      flushAll();
      expect(read().blocks.filter((block) => block.kind === 'user').map((block) => ({ id: block.userMessageId, text: block.text }))).toEqual([
        { id: 'kept-message', text: 'keep this earlier message' }, { id: 'edited-message', text: 'edited' },
      ]);
      held.resolve({ agent_id: agentId, items: [original], has_more: false });
      await expect(pending).resolves.toMatchObject({ kind: 'cancelled', changed: false });
      controller.handleTranscript(opsEvent(agentId, ops, 3));
      flushAll();
      expect(read().blocks.filter((block) => block.kind === 'user').map((block) => block.text)).toEqual(['keep this earlier message', 'edited']);
      expect(new Set(read().blocks.map((block) => block.id)).size).toBe(read().blocks.length);
      controller.handleTranscript(opsEvent(agentId, [{ op: 'items.remove', ids: ['t0'] }], 4));
      flushAll();
      expect(read().blocks.filter((block) => block.kind === 'user').map((block) => block.text)).toEqual(['edited']);
      const settled = read();
      controller.handleTranscript(opsEvent(agentId, [{ op: 'items.remove', ids: ['t0'] }], 5));
      flushAll();
      expect(read()).toBe(settled);
    } finally { controller.close(); }
  });

  it.each([
    { agentId: 'main', initialCount: undefined },
    { agentId: 'child-1', initialCount: undefined },
    { agentId: 'main', initialCount: 10 },
    { agentId: 'child-1', initialCount: 10 },
  ])('publishes older REST aggregate for $agentId without rewinding $initialCount', async ({ agentId, initialCount }) => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: agentId, has_more_older: true, seq: 1,
      snapshot: {
        items: [{ kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, prompt: 'new', steps: [] }],
        tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {},
        toolCallCount: initialCount, hasMoreOlder: true,
      },
    }));
    expect(controller.getForest()?.byId[agentId]).toMatchObject({
      toolCallCount: initialCount ?? 0,
      toolCallCountKnown: initialCount !== undefined,
    });
    let resolvePage!: (page: AgentTranscriptResponse) => void;
    client.getAgentTranscript.mockImplementationOnce(() => new Promise<AgentTranscriptResponse>((resolve) => { resolvePage = resolve; }));
    const pending = controller.loadOlderMessages(agentId);
    if (initialCount !== undefined) {
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops', agent_id: agentId, seq: 2,
        ops: [{ op: 'frame.upsert', turnId: 't2', stepId: 't2.1', frame: { kind: 'tool', frameId: 'late-tool', toolCallId: 'late-call', name: 'Read', state: 'done' } }],
      }));
      flushAll();
      expect(controller.getForest()?.byId[agentId]?.toolCallCount).toBe(11);
    }
    const olderTurn = { kind: 'turn' as const, turnId: 't1', ordinal: 1, state: 'completed' as const, origin: { kind: 'user' as const }, prompt: 'older', steps: [] };
    resolvePage({
      agent_id: agentId, has_more: false, tool_call_count: 7,
      cursor: { seq: 1, epoch: 'epoch-1' },
      items: [olderTurn],
    });
    await expect(pending).resolves.toBe(true);
    expect(controller.getForest()?.byId[agentId]).toMatchObject({
      toolCallCount: initialCount === undefined ? 7 : 11,
      toolCallCountKnown: true,
    });
    await expect(controller.loadOlderMessages(agentId)).resolves.toBe(false);
    expect(client.getAgentTranscript).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('coalesces high-frequency appends into one publication and skips forest rebuilds', async () => {
    const { controller, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: 'main', has_more_older: false, seq: 1,
      snapshot: emptySnapshot({ items: [makeTurn('t1', 1, { state: 'running', steps: [makeStep('t1.1', 't1', 1, [textFrame('f1', '')], { state: 'running' })] })] }),
    }));
    const forests = controller.forestPublishCount;
    let publishes = 0;
    controller.subscribe(() => { publishes += 1; });
    for (let i = 0; i < 8; i += 1) {
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops', agent_id: 'main', seq: 2 + i,
        ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: i, text: 'x' }],
      }));
    }
    expect(publishes).toBe(0);
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toBeUndefined();
    flushAll();
    expect(publishes).toBe(1);
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: 'xxxxxxxx' });
    expect(controller.forestPublishCount).toBe(forests);
    controller.close();
  });

  it('clears plan mode, queue, active, and pending state while preserving permission through sparse AgentState updates', async () => {
    const { controller, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: 'main', has_more_older: false, seq: 1,
      snapshot: emptySnapshot({
        interactions: [{ interactionId: 'apr-1', interactionKind: 'approval', state: 'pending' }],
        prompts: [
          { promptId: 'p-run', status: 'running', createdAt: FIXED_AT },
          { promptId: 'p-q', status: 'queued', createdAt: '2026-01-01T00:00:01.000Z' },
        ],
        meta: { modes: { plan: {} }, agent: { permission: 'yolo' } },
      }),
    }));
    expect(controller.getState()).toMatchObject({
      planMode: true,
      queuedPromptIds: ['p-q'],
      activePromptId: 'p-run',
      pendingInteraction: 'approval',
      permissionMode: 'yolo',
    });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 2,
      snapshot: emptySnapshot({
        interactions: [{ interactionId: 'apr-1', interactionKind: 'approval', state: 'approved' }],
        meta: { modes: {}, agent: {} },
      }),
    }));
    expect(controller.getState()).toMatchObject({
      planMode: false,
      queuedPromptIds: [],
      activePromptId: undefined,
      pendingInteraction: 'none',
      permissionMode: 'yolo',
    });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 3,
      ops: [{ op: 'meta.merge', meta: { agent: { permission: 'manual' } } }],
    }));
    flushAll();
    expect(controller.getState().permissionMode).toBe('manual');
    controller.close();
  });

  it.each(['main', 'child-1'])('ignores an older %s page that lands after a reset', async (agentId) => {
    const { controller, client } = await openTranscriptController();
    if (agentId !== 'main') controller.retainAgentView('timeline', agentId, 'delta');
    const state = () => controller.getAgentState(agentId);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: agentId, has_more_older: true, seq: 1,
      snapshot: emptySnapshot({ items: [makeTurn('t2', 2, { prompt: 'new' })], hasMoreOlder: true }),
    }));
    let release!: (value: AgentTranscriptResponse) => void;
    client.getAgentTranscript.mockReturnValueOnce(new Promise<AgentTranscriptResponse>((resolve) => { release = resolve; }));
    const pending = controller.loadOlderMessages(agentId);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: agentId, has_more_older: false, seq: 2,
      snapshot: emptySnapshot({ items: [makeTurn('t9', 9, { prompt: 'fresh' })] }),
    }));
    release({ agent_id: agentId, has_more: false, items: [{ kind: 'turn', turnId: 't1', prompt: 'stale', steps: [] }], attachments: [] });
    await expect(pending).resolves.toBe(false);
    expect(state().blocks.some((block) => block.id.includes('t1'))).toBe(false);
    expect(state().blocks.some((block) => block.id.includes('t9'))).toBe(true);
    controller.close();
  });

  it('publishes tool completion, interaction resolve, and equal-length text replacement', async () => {
    const { controller, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: 'main', has_more_older: false, seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, { state: 'running', steps: [makeStep('t1.1', 't1', 1, [
          textFrame('f1', 'abcd'),
          toolFrame('tool-1', 'tc-1', 'Read', { state: 'running', input: { path: 'a.ts' } }),
        ], { state: 'running' })] })],
        interactions: [{ interactionId: 'apr-1', interactionKind: 'approval', state: 'pending' }],
      }),
    }));
    expect(controller.getState().blocks.find((block) => block.kind === 'tool')).toMatchObject({ status: 'running' });
    expect(controller.getState().pendingInteraction).toBe('approval');

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', seq: 2,
      ops: [
        { op: 'frame.upsert', turnId: 't1', stepId: 't1.1', frame: toolFrame('tool-1', 'tc-1', 'Read', { state: 'done', output: 'file contents' }) },
        { op: 'interaction.upsert', interaction: { interactionId: 'apr-1', interactionKind: 'approval', state: 'approved' } },
        { op: 'frame.upsert', turnId: 't1', stepId: 't1.1', frame: textFrame('f1', 'wxyz') },
      ],
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'tool')).toMatchObject({ status: 'done', output: 'file contents' });
    expect(controller.getState().pendingInteraction).toBe('none');
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: 'wxyz' });
    controller.close();
  });

  it.each(['main', 'child-1'])('closes %s pagination loading after a successful older page and a mid-flight reset', async (agentId) => {
    const { controller, client } = await openTranscriptController();
    if (agentId !== 'main') controller.retainAgentView('timeline', agentId, 'delta');
    const state = () => controller.getAgentState(agentId);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: agentId, has_more_older: true, seq: 1,
      snapshot: emptySnapshot({ items: [makeTurn('t2', 2, { prompt: 'new' })], hasMoreOlder: true }),
    }));
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: agentId, has_more: true, items: [{ kind: 'turn', turnId: 't1', prompt: 'old', steps: [] }], attachments: [] });
    await expect(controller.loadOlderMessages(agentId)).resolves.toBe(true);
    expect(state()).toMatchObject({ loadingOlder: false, fetchedOlder: true, olderError: undefined, hasMoreHistory: true });
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: agentId, has_more: true, items: [{ kind: 'turn', turnId: 't0', prompt: 'oldest', steps: [] }], attachments: [] });
    await expect(controller.loadOlderMessages(agentId)).resolves.toBe(true);
    expect(state().loadingOlder).toBe(false);
    expect(state().blocks.some((block) => block.id.includes('t0'))).toBe(true);

    let release!: (value: AgentTranscriptResponse) => void;
    client.getAgentTranscript.mockReturnValueOnce(new Promise<AgentTranscriptResponse>((resolve) => { release = resolve; }));
    const pending = controller.loadOlderMessages(agentId);
    expect(state().loadingOlder).toBe(true);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: agentId, has_more_older: false, seq: 3,
      snapshot: emptySnapshot({ items: [makeTurn('t9', 9, { prompt: 'fresh' })] }),
    }));
    expect(state().loadingOlder).toBe(false);
    release({ agent_id: agentId, has_more: false, items: [{ kind: 'turn', turnId: 't1', prompt: 'stale', steps: [] }], attachments: [] });
    await expect(pending).resolves.toBe(false);
    expect(state().blocks.some((block) => block.id.includes('t1'))).toBe(false);
    controller.close();
  });

  it('does not resurrect a queued strip after a transcript delivery outruns the submit response', async () => {
    const { controller, client } = await openTranscriptController();
    let resolveSubmit!: (value: {
      prompt_id: string; user_message_id: string; status: 'queued';
      content: { type: 'text'; text: string }[]; created_at: string;
    }) => void;
    client.submitPrompt = vi.fn(() => new Promise((resolve) => { resolveSubmit = resolve; }));
    const submitted = controller.sendPrompt({ text: 'canonical user prompt', permissionMode: 'manual' });
    controller.handleTranscript(resetEvent('main', userTurnSnapshot(), 1));
    expect(controller.getState().queuedPromptIds).toEqual([]);
    resolveSubmit({
      prompt_id: 'p-canonical-1', user_message_id: 'um-canonical-1', status: 'queued',
      content: [{ type: 'text', text: 'canonical user prompt' }], created_at: '2026-01-01T00:00:00.000Z',
    });
    await submitted;
    expect(controller.getState().queuedPromptIds).toEqual([]);
    expect(controller.getState().blocks.filter((block) => block.kind === 'user')).toEqual([
      expect.objectContaining({ turnId: 't1', promptStatus: undefined }),
    ]);
    controller.close();
  });

  it('keeps local prompt echo until the matching prompt op lands and updates replaced content', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    client.submitPrompt = vi.fn(async () => ({
      prompt_id: 'p-local',
      user_message_id: 'um-local',
      status: 'queued',
      content: [{ type: 'text', text: 'echo' }],
      created_at: FIXED_AT,
    }));
    const presentation = { spans: [{ start: 0, end: 8, kind: 'selection' as const, quote: 'replaced' }] };
    client.replacePrompt = vi.fn(async () => ({
      prompt_id: 'p-local',
      user_message_id: 'um-local',
      status: 'queued',
      content: [{ type: 'text', text: 'replaced', presentation }],
      created_at: FIXED_AT,
    }));
    await controller.sendPrompt({ text: 'echo', permissionMode: 'manual' });
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'echo',
      promptId: 'p-local',
    });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 1,
      ops: [{
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-local',
          status: 'queued',
          createdAt: FIXED_AT,
          userMessageId: 'um-local',
          content: [{ type: 'text', text: 'echo' }],
        },
      }],
    }));
    flushAll();
    expect(controller.getState().blocks.filter((block) => block.kind === 'user')).toHaveLength(1);
    await controller.replaceQueued('p-local', 'replaced', undefined, presentation);
    expect(client.replacePrompt).toHaveBeenCalledWith('session_test', 'p-local', {
      content: [{ type: 'text', text: 'replaced', presentation }],
      replace_attachments: undefined,
    });
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'replaced',
      presentation,
    });
    controller.close();
  });

  it('keeps an attachment-only queued echo visible and explicitly removes its media in place', async () => {
    const { controller, client } = await openTranscriptController();
    const image = { type: 'image' as const, source: { kind: 'url' as const, url: 'https://example.test/a.png' } };
    client.submitPrompt = vi.fn(async () => ({
      prompt_id: 'p-media', user_message_id: 'um-media', status: 'queued' as const,
      content: [image], created_at: '2026-01-01T00:00:00.000Z',
    }));
    client.replacePrompt = vi.fn(async () => ({
      prompt_id: 'p-media', user_message_id: 'um-media', status: 'queued' as const,
      content: [{ type: 'text' as const, text: 'keep text' }], created_at: '2026-01-01T00:00:00.000Z',
    }));
    await controller.sendPrompt({ text: '', content: [image], permissionMode: 'manual' });
    expect(controller.getState().blocks.find((block): block is UserBlock => block.kind === 'user'))
      .toMatchObject({ queuedContent: [image], media: [{ url: 'https://example.test/a.png' }] });
    await controller.replaceQueued('p-media', 'keep text', []);
    expect(client.replacePrompt).toHaveBeenCalledWith('session_test', 'p-media', {
      content: [{ type: 'text', text: 'keep text' }], replace_attachments: true,
    });
    expect(controller.getState().blocks.find((block): block is UserBlock => block.kind === 'user'))
      .toMatchObject({ text: 'keep text', queuedContent: [{ type: 'text', text: 'keep text' }] });
    controller.close();
  });

  it('replaces a queued prompt with image-only content without an empty text part or a new identity', async () => {
    const { controller, client } = await openTranscriptController();
    const image = { type: 'image' as const, source: { kind: 'base64' as const, media_type: 'image/png', data: 'cG5n' } };
    client.replacePrompt = vi.fn(async () => ({ prompt_id: 'p-edit', user_message_id: 'um-edit', status: 'queued' as const, content: [image], created_at: '2026-01-01T00:00:00.000Z' }));
    await controller.replaceQueued('p-edit', '', [image]);
    expect(client.replacePrompt).toHaveBeenCalledExactlyOnceWith('session_test', 'p-edit', { content: [image], replace_attachments: true });
    expect(controller.getState().blocks.filter((block) => block.kind === 'user')).toEqual([
      expect.objectContaining({ promptId: 'p-edit', userMessageId: 'um-edit', queuedContent: [image] }),
    ]);
    controller.close();
  });

  it('keeps same-id receipts, queue edits, timing races and control slots on the addressed timeline', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const branch = 'branch-a';
    const receipt = (text: string, prompt_id = 'shared') => ({
      prompt_id, user_message_id: `u-${prompt_id}`, content: [{ type: 'text' as const, text }], status: 'queued' as const, created_at: FIXED_AT,
    });
    try {
      for (const agentId of ['main', branch]) {
        controller.handleTranscript(resetEvent(agentId, emptySnapshot(), 1));
        client.submitPrompt.mockResolvedValueOnce(receipt(agentId));
        await controller.sendPrompt({ text: agentId, promptId: 'shared', agentId, appendTiming: 'tasks_done',
          skills: [{ name: 'example' }], afterModelSwitch: 's' });
      }
      expect(client.submitPrompt).toHaveBeenLastCalledWith('session_test', expect.objectContaining({
        agent_id: branch, delivery_mode: 'queue', prompt_id: 'shared', append_timing: 'tasks_done',
        skills: [{ name: 'example' }], after_model_switch: 's',
      }));
      const branchState = () => controller.getAgentState(branch);
      client.submitPrompt.mockResolvedValueOnce(receipt('tail', 'tail'));
      await controller.sendPrompt({ text: 'tail', promptId: 'tail', agentId: branch });
      await controller.holdQueued('shared', true, branch);
      expect(client.holdPrompt).toHaveBeenCalledWith('session_test', 'shared', { held: true }, branch);
      const order = ['\u0000model-switch:s', 'tail', '\u0000model-switch:s2', 'shared'];
      client.movePrompt.mockResolvedValueOnce({ queued_prompt_ids: order });
      await controller.moveQueued('tail', 1, branch);
      expect(client.movePrompt).toHaveBeenCalledWith('session_test', 'tail', { target_index: 1 }, branch);
      const edit = { ...receipt('edited'), revision: 3 };
      client.replacePrompt.mockResolvedValueOnce(edit);
      await controller.replaceQueued('shared', 'edited', [], undefined, branch);
      expect(client.replacePrompt).toHaveBeenCalledWith('session_test', 'shared', { content: edit.content, replace_attachments: true }, branch);
      const delayed = deferred<PromptSubmitResult>();
      client.timingPrompt.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce({ ...edit, revision: 4, append_timing: 'agent_idle' });
      const mainWrite = controller.setQueuedTiming('shared', 'subagents_done');
      await controller.setQueuedTiming('shared', 'agent_idle', branch);
      expect(client.timingPrompt).toHaveBeenLastCalledWith('session_test', 'shared', { append_timing: 'agent_idle', expected_revision: 3 }, branch);
      delayed.resolve({ ...receipt('main'), append_timing: 'subagents_done' });
      await mainWrite;
      controller.handleTranscript(opsEvent(branch, [{ op: 'meta.merge', meta: { activity: 'idle' } }], 2));
      flushAll();
      expect(controller.getState().queuedPromptMeta['shared']?.appendTiming).toBe('subagents_done');
      expect(branchState().queuedPromptIds).toEqual(['tail', 'shared']);
      expect(order.map(id => branchState().queuedPromptMeta[id]?.queuePosition)).toEqual([0, 1, 2, 3]);
      expect(branchState().queuedPromptMeta['shared']).toMatchObject({ appendTiming: 'agent_idle', revision: 4 });
      expect(await controller.readQueuedPromptContent('shared', undefined, branch)).toEqual(edit.content);
      await controller.abortPrompt('shared', branch);
      expect(client.abortPrompt).toHaveBeenCalledWith('session_test', 'shared', branch, true);
      expect(branchState().queuedPromptIds).toEqual(['tail']);
      expect(await controller.readQueuedPromptContent('shared', undefined, branch)).toBeUndefined();
      expect(await controller.readQueuedPromptContent('shared')).toEqual(receipt('main').content);
      expect(controller.getState().queuedPromptIds).toEqual(['shared']);
    } finally { controller.close(); }
  });

  it('does not remove the main echo when a same-id branch steer is accepted or accelerated', async () => {
    const { controller, client } = await openTranscriptController();
    try {
      for (const agentId of ['main', 'branch']) {
        client.submitPrompt.mockResolvedValueOnce({ prompt_id: 'same', user_message_id: 'u', content: [{ type: 'text', text: agentId }], status: 'queued', created_at: FIXED_AT });
        await controller.sendPrompt({ text: agentId, agentId, promptId: 'same' });
      }
      client.steerPrompt.mockResolvedValueOnce({ steered: false, delivery_state: 'accepted', prompt_ids: ['same'] });
      await controller.steerQueued('same', 'branch');
      expect(client.steerPrompt).toHaveBeenCalledWith('session_test', 'same', 'branch');
      client.steerPrompts.mockResolvedValueOnce({ steered: false, delivery_state: 'accepted', prompt_ids: ['same'] });
      await controller.accelerateSteer({ agentId: 'branch', promptIds: ['same'], expectedTurnId: 7 });
      expect(controller.getPendingSteers('branch')).toMatchObject([{ promptId: 'same', phase: 'waiting', text: 'branch' }]);
      expect(controller.getPendingSteers()).toEqual([]);
      expect(await controller.readQueuedPromptContent('same')).toEqual([{ type: 'text', text: 'main' }]);
      expect(await controller.readQueuedPromptContent('same', undefined, 'branch')).toEqual([{ type: 'text', text: 'branch' }]);
    } finally { controller.close(); }
  });

  it('keeps the second client’s authoritative branch order across a delayed move receipt and later publications', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const branch = 'branch-a';
    const queued = (promptId: string, queuePosition: number) => ({
      promptId, queuePosition, userMessageId: `m-${promptId}`, status: 'queued' as const, createdAt: FIXED_AT,
      content: [{ type: 'text', text: promptId }],
    });
    const readOrder = () => {
      const state = controller.getAgentState(branch);
      const queueIndex = resolveModelSwitchQueueIndex('s', 1, state.queuedPromptMeta);
      return { queueIndex, rows: mergeSessionQueueRows(queuedPromptPreviews(state), [{ operationId: 's', queueIndex }]) };
    };
    try {
      controller.handleTranscript(resetEvent(branch, emptySnapshot({
        prompts: [queued('p', 0), queued('q', 2)], meta: { modelSwitchQueuePositions: { s: 1 } },
      }), 1));
      flushAll();
      const original = readOrder();
      expect(original).toEqual({ queueIndex: 1, rows: [
        { kind: 'message', promptId: 'p' }, { kind: 'modelSwitch', operationId: 's' }, { kind: 'message', promptId: 'q' },
      ] });
      const delayed = deferred<{ queued_prompt_ids: string[] }>();
      client.movePrompt.mockReturnValueOnce(delayed.promise);
      const move = controller.moveQueued('q', 0, branch);
      controller.handleTranscript(opsEvent(branch, [
        { op: 'prompt.upsert', prompt: queued('q', 0) }, { op: 'prompt.upsert', prompt: queued('p', 1) },
        { op: 'meta.merge', meta: { modelSwitchQueuePositions: { s: 2 } } },
      ], 2));
      flushAll();
      expect(readOrder().queueIndex).toBe(2);
      controller.handleTranscript(opsEvent(branch, [
        { op: 'prompt.upsert', prompt: queued('p', 0) }, { op: 'prompt.upsert', prompt: queued('q', 2) },
        { op: 'meta.merge', meta: { modelSwitchQueuePositions: { s: 1 } } },
      ], 3));
      flushAll();
      expect(readOrder()).toEqual(original);
      delayed.resolve({ queued_prompt_ids: ['q', 'p', '\u0000model-switch:s'] });
      await move;
      const afterReceipt = readOrder();
      controller.handleTranscript(opsEvent(branch, [{ op: 'meta.merge', meta: { activity: 'idle' } }], 4));
      flushAll();
      expect([afterReceipt, readOrder()]).toEqual([original, original]);
    } finally { controller.close(); }
  });

  it('keeps an acknowledged canonical branch cancellation out of reads and subsequent projections before the WS abort', async () => {
    const { controller, flushAll } = await openTranscriptController();
    const branch = 'branch-a';
    try {
      for (const agentId of ['main', branch]) {
        controller.handleTranscript(resetEvent(agentId, emptySnapshot({
          prompts: [{ promptId: 'p', userMessageId: 'm', status: 'queued', queuePosition: 0, createdAt: FIXED_AT,
            content: [{ type: 'text', text: agentId }] }], meta: { modelSwitchQueuePositions: { s: 1 } },
        }), 1));
      }
      flushAll();
      const read = () => controller.readQueuedPromptContent('p', undefined, branch);
      expect(await read()).toEqual([{ type: 'text', text: branch }]);
      expect(await controller.abortPrompt('p', branch)).toBe(true);
      const afterAbort = await read();
      controller.handleTranscript(opsEvent(branch, [{ op: 'meta.merge', meta: { activity: 'idle' } }], 2));
      flushAll();
      const state = controller.getAgentState(branch);
      expect({ afterAbort, afterPublication: await read(), ids: state.queuedPromptIds, previews: queuedPromptPreviews(state),
        switchIndex: resolveModelSwitchQueueIndex('s', 1, state.queuedPromptMeta) }).toEqual({
        afterAbort: undefined, afterPublication: undefined, ids: [], previews: [], switchIndex: 0,
      });
      expect(state.blocks).not.toContainEqual(expect.objectContaining({ promptId: 'p' }));
      expect(await controller.readQueuedPromptContent('p')).toEqual([{ type: 'text', text: 'main' }]);
      expect(resolveModelSwitchQueueIndex('s', 1, controller.getState().queuedPromptMeta)).toBe(1);
    } finally { controller.close(); }
  });

  it('moves a queued prompt through the transport and applies the returned order immediately', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', seq: 1,
      ops: ['p1', 'p2', 'p3'].map((promptId, index) => ({
        op: 'prompt.upsert' as const,
        prompt: { promptId, status: 'queued' as const, userMessageId: `m${index + 1}`, content: [{ type: 'text', text: promptId }],
          createdAt: `2026-01-01T00:00:0${index}.000Z`, queuePosition: index },
      })),
    }));
    flushAll();
    client.movePrompt.mockResolvedValueOnce({ moved: true, prompt_id: 'p3', target_index: 0, queued_prompt_ids: ['p3', 'p1', 'p2'] });
    await controller.moveQueued('p3', 0);
    expect(client.movePrompt).toHaveBeenCalledWith('session_test', 'p3', { target_index: 0 });
    expect(controller.getState().queuedPromptIds).toEqual(['p3', 'p1', 'p2']);
    controller.close();
  });

  it('changes only user queue positions and preserves explicit controls in the canonical prompt store', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(resetEvent('main', emptySnapshot({ prompts: [
      { promptId: 'plain', userMessageId: 'plain', status: 'queued', createdAt: '2026-01-01T00:00:00.000Z', queuePosition: 0,
        content: [{ type: 'text', text: 'Plain message' }] },
      { promptId: 'bound', userMessageId: 'bound', status: 'queued', createdAt: '2026-01-01T00:00:01.000Z', queuePosition: 1,
        content: [{ type: 'text', text: 'Selected model' }], runtimeControls: { model: 'example/model', thinking: 'high', modelSwitchMode: 'fresh' } },
      { promptId: 'last', userMessageId: 'last', status: 'queued', createdAt: '2026-01-01T00:00:02.000Z', queuePosition: 2,
        revision: 3, content: [{ type: 'text', text: 'Another user message' }] },
    ] }), 1));
    flushAll();
    const store = controller['timelines'].get('main')!.store!;
    const promptFields = () => store.snapshot().prompts.map(({ promptId, runtimeControls, content, revision }) => ({ promptId, runtimeControls, content, revision }));
    const beforeFields = promptFields();
    expect(beforeFields.find((prompt) => prompt.promptId === 'plain')?.runtimeControls).toBeUndefined();
    expect(beforeFields.find((prompt) => prompt.promptId === 'bound')?.runtimeControls).toEqual({ model: 'example/model', thinking: 'high', modelSwitchMode: 'fresh' });
    const before = new Map(queuedPromptPreviews(controller.getState()).map((row) => [row.promptId, row]));
    client.movePrompt.mockResolvedValueOnce({ moved: true, prompt_id: 'last', target_index: 0, queued_prompt_ids: ['last', 'plain', 'bound'] });
    await controller.moveQueued('last', 0);
    const rows = queuedPromptPreviews(controller.getState());
    expect(rows.map((row) => row.promptId)).toEqual(['last', 'plain', 'bound']);
    for (const [index, row] of rows.entries()) expect(row).toEqual({ ...before.get(row.promptId), queuePosition: index });
    expect(promptFields()).toEqual(beforeFields);
    expect(client.movePrompt).toHaveBeenCalledExactlyOnceWith('session_test', 'last', { target_index: 0 });
    expect(client.submitPrompt).not.toHaveBeenCalled();
    expect(client.replacePrompt).not.toHaveBeenCalled();
    controller.close();
  });

  it('recovers a nonempty queue after disconnect, remount and a fresh controller without sending again', async () => {
    const baseline = emptySnapshot({ prompts: [
      { promptId: 'pending-one', userMessageId: 'message-one', status: 'queued', queuePosition: 1,
        content: [{ type: 'text', text: 'First saved message' }], createdAt: '2026-01-01T00:00:00.000Z' },
      { promptId: 'pending-two', userMessageId: 'message-two', status: 'queued', queuePosition: 0,
        content: [{ type: 'text', text: 'Second saved message' }], createdAt: '2026-01-01T00:00:01.000Z',
        runtimeControls: { model: 'example/model', thinking: 'high', modelSwitchMode: 'direct' } },
    ] });
    const first = await openTranscriptController();
    const deliver = (controller: SessionController, generation: number) => controller.handleSignal({ type: 'transcript', generation, event: resetEvent('main', baseline, 1) });
    deliver(first.controller, 1);
    first.flushAll();
    const expected = queuedPromptPreviews(first.controller.getState());
    expect(expected.map((row) => row.promptId)).toEqual(['pending-two', 'pending-one']);
    first.controller.handleSignal({ type: 'status', status: 'closed', generation: 1 });
    first.controller.suspend();
    await first.controller.resume();
    deliver(first.controller, 2);
    first.controller.handleSignal({ type: 'ready', generation: 2, currentSessionCursor: { seq: 10, epoch: 'epoch-1' }, reconnected: true });
    first.flushAll();
    expect(queuedPromptPreviews(first.controller.getState())).toEqual(expected);
    first.controller.close();
    const fresh = await openTranscriptController();
    expect(fresh.controller.getState().transcriptReady).toBe(false);
    deliver(fresh.controller, 1);
    fresh.flushAll();
    expect(queuedPromptPreviews(fresh.controller.getState())).toEqual(expected);
    expect(fresh.controller.getState().transcriptReady).toBe(true);
    for (const client of [first.client, fresh.client]) {
      expect(client.submitPrompt).not.toHaveBeenCalled();
      expect(client.movePrompt).not.toHaveBeenCalled();
      expect(client.abortPrompt).not.toHaveBeenCalled();
    }
    fresh.controller.close();
  });

  it('holds and releases a queued prompt for editing over the wire, allowing release during resync', async () => {
    const { controller, client } = await openTranscriptController();
    await expect(controller.holdQueued('p1', true)).resolves.toBe(true);
    const pendingResync = Promise.withResolvers<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(pendingResync.promise);
    const resync = controller.resync();
    await expect(controller.holdQueued('p1', true)).rejects.toThrow(RESYNC_PAUSED_ERROR);
    await expect(controller.holdQueued('p1', false)).resolves.toBe(true);
    expect(client.holdPrompt).toHaveBeenNthCalledWith(1, 'session_test', 'p1', { held: true });
    expect(client.holdPrompt).toHaveBeenNthCalledWith(2, 'session_test', 'p1', { held: false });
    pendingResync.resolve(snapshot());
    await resync;
    controller.close();
  });

  it('forwards optional expectedRevision on replaceQueued and ownerId on holdQueued only when supplied', async () => {
    const { controller, client } = await openTranscriptController();
    client.replacePrompt = vi.fn(async () => ({
      prompt_id: 'p-rev', user_message_id: 'um-rev', status: 'queued' as const,
      content: [{ type: 'text' as const, text: 'updated' }], created_at: '2026-01-01T00:00:00.000Z',
      revision: 3,
    }));

    await controller.replaceQueued('p-rev', 'updated', undefined, undefined, undefined, 2);
    expect(client.replacePrompt).toHaveBeenCalledWith('session_test', 'p-rev', {
      content: [{ type: 'text', text: 'updated' }],
      replace_attachments: undefined,
      expected_revision: 2,
    });

    await expect(controller.holdQueued('p-rev', true, undefined, 'tab-owner-1')).resolves.toBe(true);
    await expect(controller.holdQueued('p-rev', false, undefined, 'tab-owner-1')).resolves.toBe(true);
    expect(client.holdPrompt).toHaveBeenNthCalledWith(1, 'session_test', 'p-rev', { held: true, owner_id: 'tab-owner-1' });
    expect(client.holdPrompt).toHaveBeenNthCalledWith(2, 'session_test', 'p-rev', { held: false, owner_id: 'tab-owner-1' });
    controller.close();
  });

  it('adopts explicit snapshot ephemeral flag and notifies on live connection close without firing on resync replace', async () => {
    const closed: Array<string | undefined> = [];
    const reconnected = vi.fn();
    let emit: ((signal: SessionViewSignal) => void) | undefined;
    const view: SessionViewFacade = {
      ...fakeView({}, {}),
      snapshot: vi.fn(async () => ({ ...snapshot(), session: { ...session, ephemeral: true } })),
      subscribe: vi.fn((_input, onSignal) => {
        emit = onSignal;
        return {
          close: () => { onSignal({ type: 'status', status: 'closed', generation: 0, detail: 'replaced' }); },
          setTranscriptGrades: vi.fn(),
          updateSessionCursor: vi.fn(),
          updateTranscriptCursor: vi.fn(),
          restart: vi.fn(),
          nudge: vi.fn(),
        };
      }),
    };
    const client = {
      listDurableIngress: vi.fn(),
      submitPrompt: vi.fn(async () => ({
        prompt_id: 'temp', user_message_id: 'm-temp', status: 'running',
        content: [{ type: 'text', text: 'temp' }], created_at: FIXED_AT,
      })),
    };
    const controller = new SessionController(client as unknown as KikiClient, view, 'session_test', {
      onConnectionClosed: (detail) => { closed.push(detail); },
      onReconnected: reconnected,
    });
    await controller.open();
    await controller.resync();
    expect(closed).toEqual([]);
    emit?.({ type: 'ready', currentSessionCursor: { seq: 1, epoch: 'epoch-1' }, reconnected: true, generation: 1 });
    expect(reconnected).toHaveBeenCalledOnce();
    emit?.({ type: 'status', status: 'closed', generation: 1, detail: 'Socket closed' });
    expect(closed).toEqual(['Socket closed']);
    await controller.sendPrompt({ text: 'temp' });
    expect(client.listDurableIngress).not.toHaveBeenCalled();
    expect(client.submitPrompt).toHaveBeenCalledWith('session_test', expect.objectContaining({ admission: undefined }));
    controller.close();
  });

  it('re-times a queued prompt with the known revision and applies the reply', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', seq: 1,
      ops: [{ op: 'prompt.upsert' as const, prompt: { promptId: 'p1', status: 'queued' as const, userMessageId: 'm1',
        content: [{ type: 'text', text: 'parked' }], createdAt: FIXED_AT, queuePosition: 2, appendTiming: 'agent_idle' as const, revision: 3 } }],
    }));
    flushAll();
    client.timingPrompt.mockResolvedValueOnce({
      prompt_id: 'p1', user_message_id: 'm1', status: 'queued', content: [{ type: 'text', text: 'parked' }],
      created_at: FIXED_AT, append_timing: 'tasks_done', revision: 4,
    });
    await controller.setQueuedTiming('p1', 'tasks_done');
    expect(client.timingPrompt).toHaveBeenCalledWith('session_test', 'p1', { append_timing: 'tasks_done', expected_revision: 3 });
    const updatedMeta = controller.getState().queuedPromptMeta['p1'];
    expect(updatedMeta).toMatchObject({ appendTiming: 'tasks_done', revision: 4, queuePosition: 2, userMessageId: 'm1', content: [{ type: 'text', text: 'parked' }] });
    expect(mergeSessionQueueRows([{ promptId: 'p1', queuePosition: updatedMeta?.queuePosition }], [{ operationId: 'switch-0', queueIndex: 0 }, { operationId: 'switch-1', queueIndex: 1 }]))
      .toEqual([{ kind: 'modelSwitch', operationId: 'switch-0' }, { kind: 'modelSwitch', operationId: 'switch-1' }, { kind: 'message', promptId: 'p1' }]);
    controller.close();
  });

  it('compacts and reorders model-switch queue slots synchronously on abortPrompt and moveQueued without a switch event', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: 'main', has_more_older: false, seq: 1,
      snapshot: emptySnapshot({
        prompts: [
          { promptId: 'A', userMessageId: 'mA', status: 'queued', content: [{ type: 'text', text: 'Prompt A' }], createdAt: FIXED_AT, queuePosition: 0, appendTiming: 'agent_idle', revision: 1 },
          { promptId: 'B', userMessageId: 'mB', status: 'queued', content: [{ type: 'text', text: 'Prompt B' }], createdAt: '2026-01-01T00:00:01.000Z', queuePosition: 2, appendTiming: 'agent_idle', revision: 1 },
        ],
        meta: { modelSwitchQueuePositions: { M: 1 } },
      }),
    }));
    flushAll();

    const rowsOf = () => {
      const current = controller.getState();
      return mergeSessionQueueRows(queuedPromptPreviews(current), [{ operationId: 'M', queueIndex: resolveModelSwitchQueueIndex('M', 1, current.queuedPromptMeta) }]);
    };

    expect(rowsOf()).toEqual([{ kind: 'message', promptId: 'A' }, { kind: 'modelSwitch', operationId: 'M' }, { kind: 'message', promptId: 'B' }]);
    client.abortPrompt.mockResolvedValueOnce({ aborted: true, at_seq: 2 });
    await controller.abortPrompt('A');
    expect(rowsOf()).toEqual([{ kind: 'modelSwitch', operationId: 'M' }, { kind: 'message', promptId: 'B' }]);
    client.movePrompt.mockResolvedValueOnce({ queued_prompt_ids: ['B', '\u0000model-switch:M'] });
    await controller.moveQueued('B', 0);
    expect(rowsOf()).toEqual([{ kind: 'message', promptId: 'B' }, { kind: 'modelSwitch', operationId: 'M' }]);
    controller.close();
  });

  it('marks live assistant streaming during appends and clears it on a terminal step upsert', async () => {
    const { controller, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset', agent_id: 'main', has_more_older: false, seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, { state: 'running', steps: [makeStep('t1.1', 't1', 1, [textFrame('f1', 'He')], { state: 'running' })] })],
        meta: { agent: { phase: { kind: 'streaming', turnId: 1, step: 1, stepId: 't1.1', stream: 'assistant', since: 0 } } },
      }),
    }));
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ streaming: true });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', seq: 2,
      ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 2, text: 'llo' }],
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ streaming: true, text: 'Hello' });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', seq: 3,
      ops: [
        { op: 'step.upsert', turnId: 't1', step: { kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'completed' } },
        { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' } } },
        { op: 'meta.merge', meta: { agent: { phase: { kind: 'idle' } } } },
      ],
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ streaming: false, text: 'Hello' });
    controller.close();
  });

  describe('canonical product gates via SessionController.handleTranscript', () => {
  it('keeps optimistic echo → prompt fact → turn completion as one stable user key', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    client.submitPrompt = vi.fn(async () => ({
      prompt_id: 'p-canonical-1',
      user_message_id: 'um-canonical-1',
      status: 'running',
      content: [{ type: 'text', text: 'canonical user prompt' }],
      created_at: FIXED_AT,
    }));
    await controller.sendPrompt({ text: 'canonical user prompt', permissionMode: 'manual' });
    const echo = controller.getState().blocks.find((block) => block.kind === 'user');
    expect(echo).toMatchObject({
      id: 'user-um-canonical-1',
      userMessageId: 'um-canonical-1',
      promptId: 'p-canonical-1',
    });

    const origin = { kind: 'user' as const, payload: { promptId: 'p-canonical-1', userMessageId: 'um-canonical-1' } };
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, { state: 'running', origin, prompt: 'canonical user prompt' })],
        prompts: [{
          promptId: 'p-canonical-1',
          status: 'running',
          userMessageId: 'um-canonical-1',
          content: [{ type: 'text', text: 'canonical user prompt' }],
          createdAt: FIXED_AT,
        }],
      }),
    }));
    expect(controller.getState().blocks.filter((block) => block.kind === 'user')).toHaveLength(1);
    expect(controller.getState().blocks.find((block) => block.kind === 'user')?.id).toBe(echo?.id);

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 2,
      ops: [
        { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin } },
        {
          op: 'prompt.upsert',
          prompt: {
            promptId: 'p-canonical-1',
            status: 'completed',
            userMessageId: 'um-canonical-1',
            createdAt: FIXED_AT,
            finishedAt: '2026-01-01T00:00:02.000Z',
          },
        },
      ],
    }));
    flushAll();
    const users = controller.getState().blocks.filter((block) => block.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.id).toBe(echo?.id);
    expect(users[0]).toMatchObject({ userMessageId: 'um-canonical-1', promptId: 'p-canonical-1' });
    controller.close();
  });

  it('keeps edit/fork identity after a regenerate reset that only carries a running prompt', async () => {
    const { controller, flushAll } = await openTranscriptController();
    const prompt = 'First fixture question — edited resend.';
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, {
          origin: { kind: 'user', payload: { promptId: 'p-edit', userMessageId: 'um-anchor' } },
          prompt,
          steps: [makeStep('t1.1', 't1', 1, [
            textFrame('asst-t1', 'EDITED-REPLY landed after the rewrite.', 'assistant', {
              part: { partId: 'part-asst', messageId: 'am-edit', revision: 1, provenance: { source: 'engine' } },
            }),
          ])],
        })],
        prompts: [{
          promptId: 'p-edit',
          status: 'completed',
          userMessageId: 'um-anchor',
          content: [{ type: 'text', text: prompt }],
          createdAt: FIXED_AT,
          finishedAt: '2026-01-01T00:00:02.000Z',
        }],
      }),
    }));
    const settled = controller.getState().blocks.find((block) => block.kind === 'user') as UserBlock | undefined;
    expect(settled).toMatchObject({ userMessageId: 'um-anchor', promptStatus: undefined });

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 2,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, {
          state: 'running',
          origin: { kind: 'user', payload: { promptId: 'p-regen', userMessageId: 'um-anchor' } },
          prompt,
        })],
        prompts: [{
          promptId: 'p-regen',
          status: 'running',
          userMessageId: 'um-anchor',
          content: [{ type: 'text', text: prompt }],
          createdAt: '2026-01-01T00:00:03.000Z',
        }],
      }),
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      id: settled?.id,
      userMessageId: 'um-anchor',
      promptStatus: undefined,
    });
    controller.close();
  });

  it('holds items.remove during a rewrite resync so the regenerate reset can keep the user bubble', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const prompt = 'First fixture question — edited resend.';
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, {
          origin: { kind: 'user', payload: { promptId: 'p-edit', userMessageId: 'um-anchor' } },
          prompt,
        })],
        prompts: [{
          promptId: 'p-edit',
          status: 'completed',
          userMessageId: 'um-anchor',
          content: [{ type: 'text', text: prompt }],
          createdAt: FIXED_AT,
          finishedAt: '2026-01-01T00:00:02.000Z',
        }],
      }),
    }));
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      userMessageId: 'um-anchor',
      promptStatus: undefined,
    });

    const held = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(held.promise);
    void controller.resync({ rewrite: true });
    await waitFor(() => controller.getState().resyncing);

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 2,
      ops: [{ op: 'items.remove', ids: ['t1'] }],
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      userMessageId: 'um-anchor',
      promptStatus: undefined,
    });

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      cursor: { seq: 3, epoch: 'epoch-2' },
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, {
          state: 'running',
          origin: { kind: 'user', payload: { promptId: 'p-regen', userMessageId: 'um-anchor' } },
          prompt,
        })],
        prompts: [{
          promptId: 'p-regen',
          status: 'running',
          userMessageId: 'um-anchor',
          content: [{ type: 'text', text: prompt }],
          createdAt: '2026-01-01T00:00:03.000Z',
        }],
      }),
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      id: 'user-um-anchor',
      userMessageId: 'um-anchor',
      promptStatus: undefined,
    });
    held.resolve(snapshot({ as_of_seq: 12 }));
    await waitFor(() => !controller.getState().resyncing && !controller.getState().resyncFailed);
    expect(controller.getState().transcriptReady).toBe(true);
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      id: 'user-um-anchor',
      userMessageId: 'um-anchor',
      text: prompt,
    });
    controller.close();
  });

  it('enters rewrite hold while a normal resync is in flight and reruns the queued rewrite', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t-overlap', 1, { prompt: 'Keep me until the queued rewrite baseline arrives.' })],
      }),
    }));

    const ordinary = deferred<SessionSnapshotResponse>();
    const rewrite = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(ordinary.promise).mockReturnValueOnce(rewrite.promise);
    void controller.resync();
    await waitFor(() => controller.getState().resyncing);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 2,
      ops: [{ op: 'items.remove', ids: ['t-overlap'] }],
    }));
    void controller.resync({ rewrite: true });
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'Keep me until the queued rewrite baseline arrives.',
    });

    ordinary.resolve(snapshot({ as_of_seq: 11 }));
    await waitFor(() => client.snapshot.mock.calls.length === 3);
    expect(controller.getState().resyncing).toBe(true);
    rewrite.resolve(snapshot({ as_of_seq: 12 }));
    await waitFor(() => !controller.getState().resyncing && !controller.getState().resyncFailed);
    expect(client.snapshot).toHaveBeenCalledTimes(3);

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      cursor: { seq: 3, epoch: 'epoch-2' },
      snapshot: emptySnapshot(),
    }));
    expect(controller.getState().blocks).toEqual([]);
    controller.close();
  });

  it('defers a queued rewrite resync across suspension', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      cursor: { seq: 1, epoch: 'epoch-before-rewrite' },
      snapshot: emptySnapshot({
        items: [makeTurn('t-suspend-rewrite', 1, { prompt: 'Keep this until the rewrite baseline arrives.' })],
      }),
    }));
    const ordinary = deferred<SessionSnapshotResponse>();
    const rewrite = deferred<SessionSnapshotResponse>();
    client.snapshot.mockReturnValueOnce(ordinary.promise).mockReturnValueOnce(rewrite.promise);
    void controller.resync();
    await waitFor(() => controller.getState().resyncing);
    void controller.resync({ rewrite: true });
    controller.suspend();
    expect(controller.getState().resyncing).toBe(false);
    ordinary.resolve(snapshot({ as_of_seq: 11 }));
    await Promise.resolve();
    const resumed = controller.resume();
    await waitFor(() => client.snapshot.mock.calls.length === 3);
    expect(controller.getState().resyncing).toBe(true);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 2,
      cursor: { seq: 2, epoch: 'epoch-before-rewrite' },
      through_seq: 2,
      ops: [{ op: 'items.remove', ids: ['t-suspend-rewrite'] }],
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'Keep this until the rewrite baseline arrives.',
    });
    rewrite.resolve(snapshot({ as_of_seq: 12 }));
    await resumed;
    await waitFor(() => !controller.getState().resyncing && !controller.getState().resyncFailed);
    expect(client.snapshot).toHaveBeenCalledTimes(3);
    controller.close();
  });

  it('keeps hold through an unrelated same-generation reset until the rewrite epoch changes', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      cursor: { seq: 1, epoch: 'epoch-before-rewrite' },
      snapshot: emptySnapshot({
        items: [makeTurn('t-generation', 1, { prompt: 'Generation-bound user body.' })],
      }),
    }));
    controller.handleSignal({ type: 'status', status: 'open', generation: 7 });
    void controller.resync({ rewrite: true });
    await waitFor(() => client.snapshot.mock.calls.length === 2);
    await waitFor(() => !controller.getState().resyncing);

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      cursor: { seq: 2, epoch: 'epoch-before-rewrite' },
      snapshot: emptySnapshot({
        items: [makeTurn('t-generation', 1, { prompt: 'Unrelated baseline still has the user body.' })],
      }),
    }), 7);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      cursor: { seq: 3, epoch: 'epoch-before-rewrite' },
      ops: [{ op: 'items.remove', ids: ['t-generation'] }],
    }), 7);
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'Generation-bound user body.',
    });

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      cursor: { seq: 1, epoch: 'epoch-after-rewrite' },
      snapshot: emptySnapshot(),
    }), 7);
    expect(controller.getState().blocks).toEqual([]);
    controller.close();
  });

  it('uses the armed rewrite subscription token when transcript epochs are unavailable', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      cursor: { seq: 1 },
      snapshot: emptySnapshot({
        items: [makeTurn('t-token', 1, { prompt: 'Token-bound user body.' })],
      }),
    }));
    controller.handleSignal({ type: 'status', status: 'open', generation: 4 });
    void controller.resync({ rewrite: true });
    await waitFor(() => client.snapshot.mock.calls.length === 2);
    await waitFor(() => !controller.getState().resyncing);
    expect(socket.restartGeneration).toHaveBeenCalledTimes(1);

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      cursor: { seq: 2 },
      snapshot: emptySnapshot(),
    }), 4);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      cursor: { seq: 3 },
      ops: [{ op: 'items.remove', ids: ['t-token'] }],
    }), 5);
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'Token-bound user body.',
    });

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      cursor: { seq: 1 },
      snapshot: emptySnapshot(),
    }), 5);
    expect(controller.getState().blocks).toEqual([]);
    controller.close();
  });

  it('falls back to a hard resync when the rewrite snapshot succeeds without a main reset', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController({
      rewriteResetTimeoutMs: 20,
    });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t-timeout', 1, { prompt: 'Release me through hard recovery.' })],
      }),
    }));
    void controller.resync({ rewrite: true });
    await waitFor(() => client.snapshot.mock.calls.length >= 3);
    await waitFor(() => socket.restartGeneration.mock.calls.length === 1);
    await waitFor(() => !controller.getState().resyncing && !controller.getState().resyncFailed);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 2,
      ops: [{ op: 'items.remove', ids: ['t-timeout'] }],
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toBeUndefined();
    controller.close();
  });

  it('hard resyncs when the rewrite subscription is rejected', async () => {
    const { controller, client, socket } = await openTranscriptController();
    controller.handleSignal({ type: 'status', status: 'open', generation: 9 });
    void controller.resync({ rewrite: true });
    await waitFor(() => client.snapshot.mock.calls.length === 2);
    await waitFor(() => !controller.getState().resyncing);
    await waitFor(() => socket.restartGeneration.mock.calls.length === 1);
    controller.handleSubscribeRejected(10);
    await waitFor(() => socket.restartGeneration.mock.calls.length === 2);
    await waitFor(() => client.snapshot.mock.calls.length === 3);
    await waitFor(() => !controller.getState().resyncing && !controller.getState().resyncFailed);
    expect(controller.getState().resyncFailed).toBe(false);
    controller.close();
  });

  it('releases deferred removals when the rewrite snapshot seed fails', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t-seed-failure', 1, { prompt: 'Seed failure body.' })],
      }),
    }));
    client.snapshot.mockRejectedValueOnce(new Error('snapshot seed failed'));
    void controller.resync({ rewrite: true });
    await waitFor(() => controller.getState().resyncFailed);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 2,
      ops: [{ op: 'items.remove', ids: ['t-seed-failure'] }],
    }));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'user')).toBeUndefined();
    controller.close();
  });

  function textTurnSnapshot(frameId: string, text: string) {
    return emptySnapshot({
      items: [makeTurn('t1', 1, {
        state: 'running',
        steps: [makeStep('t1.1', 't1', 1, [textFrame(frameId, text)], { state: 'running' })],
      })],
    });
  }

  function seedTextAgent(
    controller: SessionController,
    agentId: string,
    frameId: string,
    text: string,
    seq = 1,
  ): void {
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: agentId,
      has_more_older: false,
      seq,
      snapshot: textTurnSnapshot(frameId, text),
    }));
  }

  it.each([
    { agentId: 'main', initialCount: undefined },
    { agentId: 'child-1', initialCount: undefined },
    { agentId: 'main', initialCount: 10 },
    { agentId: 'child-1', initialCount: 10 },
  ])('STAT-R2 owns a mutable canonical baseline for $agentId / $initialCount', async ({ agentId, initialCount }) => {
    const { controller, client, flushAll } = await openTranscriptController();
    const tool = { kind: 'tool', frameId: 'count-tool', toolCallId: 'count-call', name: 'Read', state: 'done' };
    const source = textTurnSnapshot('body', 'body');
    const sourceTurns = source.items as TranscriptTurn[];
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: agentId,
      has_more_older: true,
      seq: 1,
      snapshot: {
        ...source,
        toolCallCount: initialCount,
        hasMoreOlder: true,
        items: initialCount === undefined
          ? sourceTurns
          : sourceTurns.map((turn) => ({
            ...turn,
            steps: turn.steps.map((step) => ({ ...step, frames: [...step.frames, tool] })),
          })),
      },
    }));
    const page = {
      agent_id: agentId,
      items: [{ kind: 'turn' as const, turnId: 't0', prompt: 'older', steps: [] }],
      has_more: false,
      tool_call_count: initialCount ?? 7,
      cursor: { epoch: 'epoch-1', seq: 1 },
    };
    client.getAgentTranscript.mockResolvedValueOnce(page);
    await controller.loadOlderMessages(agentId);
    expect(controller.getForest()?.byId[agentId]).toMatchObject({
      toolCallCount: initialCount ?? 7,
      toolCallCountKnown: true,
    });
    for (const seq of [2, 3]) {
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops',
        agent_id: agentId,
        seq,
        ops: [{ op: 'frame.upsert', turnId: 't1', stepId: 't1.1', frame: tool }],
      }));
      flushAll();
      expect(controller.getForest()?.byId[agentId]).toMatchObject({
        toolCallCount: initialCount === undefined ? 8 : 10,
        toolCallCountKnown: true,
      });
    }
    for (const seq of [4, 5]) {
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops',
        agent_id: agentId,
        seq,
        ops: [{ op: 'items.remove', ids: ['t1'] }],
      }));
      flushAll();
      expect(controller.getForest()?.byId[agentId]).toMatchObject({
        toolCallCount: initialCount === undefined ? 7 : 9,
        toolCallCountKnown: true,
      });
    }
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: agentId,
      seq: 6,
      snapshot: { ...textTurnSnapshot('fresh', 'fresh'), toolCallCount: 0 },
    }));
    expect(controller.getForest()?.byId[agentId]).toMatchObject({ toolCallCount: 0, toolCallCountKnown: true });
    const state = agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    expect(state.blocks.some((block) => block.id.includes('t0'))).toBe(false);
    controller.close();
  });

  it.each(['main', 'child-1'])('STAT-R2 aligns late and future REST watermarks for %s', async (agentId) => {
    for (const order of ['late', 'future'] as const) {
      const { controller, client, flushAll } = await openTranscriptController();
      controller.setFocusedAgent(agentId);
      controller.handleTranscript(asTranscriptEvent({ type: 'transcript.reset', agent_id: agentId, seq: 1, has_more_older: true,
        snapshot: { ...textTurnSnapshot('body', 'body'), hasMoreOlder: true } }));
      const held = deferred<AgentTranscriptResponse>();
      client.getAgentTranscript.mockImplementationOnce(() => held.promise);
      const pending = controller.loadOlderMessages(agentId);
      const live = () => {
        controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: agentId, seq: 2,
          ops: [{ op: 'frame.upsert', turnId: 't1', stepId: 't1.1', frame: { kind: 'tool', frameId: 'new', toolCallId: 'new', name: 'Read', state: 'done' } }] }));
        flushAll();
      };
      if (order === 'late') live();
      const page = { agent_id: agentId, items: [{ kind: 'turn' as const, turnId: 't0', prompt: 'older', steps: [] }], has_more: false,
        tool_call_count: order === 'late' ? 7 : 8, cursor: { epoch: 'epoch-1', seq: order === 'late' ? 1 : 2 } };
      held.resolve(page);
      await pending;
      if (order === 'future') {
        expect(controller.getForest()?.byId[agentId]?.toolCallCountKnown).toBe(false);
        live();
      }
      expect(controller.getForest()?.byId[agentId]).toMatchObject({ toolCallCount: 8, toolCallCountKnown: true });
      controller.close();
    }
  });

  it.each([
    { label: 'missing', count: undefined, known: false },
    { label: 'failed partial backfill', count: undefined, known: false },
    { label: 'readable empty wire', count: 0, known: true },
  ])('STAT-R3 keeps $label knowledge through full WS reset and forest', async ({ label, count, known }) => {
    const { controller } = await openTranscriptController();
    const source = textTurnSnapshot('body', 'body');
    const sourceTurns = source.items as TranscriptTurn[];
    const items = label === 'failed partial backfill' ? sourceTurns.map((turn) => ({
      ...turn, steps: turn.steps.map((step) => ({ ...step, frames: [...step.frames,
        { kind: 'tool', frameId: 'partial-tool', toolCallId: 'partial-call', name: 'Read', state: 'done' },
      ] })),
    })) : sourceTurns;
    for (const agentId of ['main', 'child-1']) {
      controller.handleTranscript(asTranscriptEvent({ type: 'transcript.reset', agent_id: agentId, seq: 1,
        snapshot: { ...source, items, toolCallCount: count, toolCallCountKnown: known } }));
      expect(controller.getForest()?.byId[agentId]).toMatchObject({ toolCallCount: 0, toolCallCountKnown: known });
    }
    controller.close();
  });

  it.each(['main', 'child-1'])('STAT-R3 publishes count-only authority and rejects replay for %s', async (agentId) => {
    const { controller, flushAll } = await openTranscriptController();
    seedTextAgent(controller, agentId, 'body', 'body');
    const mainBefore = controller.getState();
    const notifiedCounts: (number | undefined)[] = [];
    controller.subscribe(() => { notifiedCounts.push(controller.getForest()?.byId[agentId]?.toolCallCount); });
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: agentId, seq: 2,
      ops: [{ op: 'tool.count.set', count: 4 }] }));
    flushAll();
    expect(controller.getForest()?.byId[agentId]).toMatchObject({ toolCallCount: 4, toolCallCountKnown: true });
    expect(notifiedCounts.at(-1)).toBe(4);
    expect(controller.getState()).not.toBe(mainBefore);
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: agentId, seq: 3,
      ops: [{ op: 'tool.count.set' }] }));
    flushAll();
    expect(controller.getForest()?.byId[agentId]).toMatchObject({ toolCallCount: 0, toolCallCountKnown: false });
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: agentId, seq: 2,
      ops: [{ op: 'tool.count.set', count: 4 }] }));
    flushAll();
    expect(controller.getForest()?.byId[agentId]?.toolCallCountKnown).toBe(false);
    controller.close();
  });

  it.each([undefined, { epoch: 'wrong-epoch', seq: 1 }])('STAT-R2 does not guess an unaligned REST cursor %s', async (cursor) => {
    const { controller, client } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.reset', agent_id: 'main', seq: 1, has_more_older: true,
      snapshot: { ...textTurnSnapshot('body', 'body'), hasMoreOlder: true } }));
    const page = { agent_id: 'main', items: [], has_more: false, tool_call_count: 7, cursor };
    client.getAgentTranscript.mockResolvedValueOnce(page);
    await controller.loadOlderMessages('main');
    expect(controller.getForest()?.byId['main']?.toolCallCountKnown).toBe(false);
    controller.close();
  });

  it('STAT-R2 does not restore an older REST count across a fresh unavailable statement', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.reset', agent_id: 'main', seq: 1, has_more_older: true,
      snapshot: { ...textTurnSnapshot('body', 'body'), hasMoreOlder: true } }));
    const held = deferred<AgentTranscriptResponse>();
    client.getAgentTranscript.mockImplementationOnce(() => held.promise);
    const pending = controller.loadOlderMessages('main');
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: 'main', seq: 2,
      ops: [{ op: 'tool.count.set' }] }));
    flushAll();
    held.resolve({ agent_id: 'main', items: [], has_more: false, tool_call_count: 7, cursor: { seq: 1, epoch: 'epoch-1' } });
    await pending;
    expect(controller.getForest()?.byId['main']?.toolCallCountKnown).toBe(false);
    controller.close();
  });

  it('STAT-R2 does not treat filtered turn-grade history as a zero tool delta', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.reset', agent_id: 'child-1', seq: 1, has_more_older: true,
      snapshot: { ...textTurnSnapshot('body', 'body'), hasMoreOlder: true } }));
    const held = deferred<AgentTranscriptResponse>();
    client.getAgentTranscript.mockImplementationOnce(() => held.promise);
    const pending = controller.loadOlderMessages('child-1');
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: 'child-1', seq: 2, ops: [] }));
    flushAll();
    held.resolve({ agent_id: 'child-1', items: [], has_more: false, tool_call_count: 7, cursor: { seq: 1, epoch: 'epoch-1' } });
    await pending;
    expect(controller.getForest()?.byId['child-1']?.toolCallCountKnown).toBe(false);
    controller.close();
  });

  it('cancels a rewrite watchdog queued behind a terminally failed ordinary resync', async () => {
    vi.useFakeTimers();
    const { ApiError } = await import('../transport');
    const { controller, client, socket } = await openTranscriptController();
    try {
      seedTextAgent(controller, 'main', 'f1', 'Retained');
      const held = deferred<SessionSnapshotResponse>();
      client.snapshot.mockImplementationOnce(() => held.promise);
      const ordinary = controller.resync();
      await controller.resync({ rewrite: true });
      held.reject(new ApiError({ code: 40401, msg: 'Not found', data: null }));
      await ordinary;
      expect(controller.getState()).toMatchObject({ resyncing: false, resyncFailed: true, resyncError: { retryable: false } });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.snapshot).toHaveBeenCalledTimes(2);
      expect(socket.restartGeneration).not.toHaveBeenCalled();
      expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: 'Retained' });
      await controller.resync();
      expect(client.snapshot).toHaveBeenCalledTimes(3);
      expect(controller.getState()).toMatchObject({ resyncing: false, resyncFailed: false, resyncError: undefined });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(socket.restartGeneration).not.toHaveBeenCalled();
    } finally {
      controller.close();
      vi.useRealTimers();
    }
  });

  it('stops every automatic recovery entry after a terminal restore error', async () => {
    const { ApiError } = await import('../transport');
    const { controller, client, flushAll } = await openTranscriptController();
    seedTextAgent(controller, 'main', 'f1', 'Retained');
    client.snapshot.mockRejectedValueOnce(new ApiError({ code: 40401, msg: 'Not found', data: null }));
    await controller.resync();
    deliverFrame(controller, frame({ type: 'event.session.history_rewritten' } as SessionEventFrame['payload']));
    controller.handleWsDrop();
    controller.handleReconnectAck();
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: 'main', cursor: { epoch: 'new-epoch', seq: 3 }, ops: [] }));
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: 'main', seq: 3,
      ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 100, text: 'gap' }],
    }));
    flushAll();
    await Promise.resolve();
    expect(client.snapshot).toHaveBeenCalledTimes(2);
    expect(client.getTranscriptOps).not.toHaveBeenCalled();
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: 'Retained' });
    await controller.resync();
    expect(controller.getState().resyncError).toBeUndefined();
    controller.close();
  });

  it('applies grade-filtered seq skips for main and child without REST catchup or resync', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController();
    seedTextAgent(controller, 'main', 'f1', 'Hello');
    seedTextAgent(controller, 'child-1', 'c1', 'Child');
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', seq: 4,
      ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 5, text: ' world' }],
    }));
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'child-1', seq: 7,
      ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'c1' }, offset: 5, text: ' more' }],
    }));
    flushAll();
    expect(client.getTranscriptOps).not.toHaveBeenCalled();
    expect(socket.restartGeneration).not.toHaveBeenCalled();
    expect(controller.getState().resyncing).toBe(false);
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: 'Hello world' });
    expect(controller.getAgentState('child-1').blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: 'Child more' });
    expect(socket.updateTranscriptSince).toHaveBeenCalledWith('session_test', 'main', { seq: 4, epoch: 'epoch-1' });
    expect(socket.updateTranscriptSince).toHaveBeenCalledWith('session_test', 'child-1', { seq: 7, epoch: 'epoch-1' });
    controller.close();
  });

  it('resumes from through_seq when filtered-empty tail batches follow the last visible batch', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController();
    seedTextAgent(controller, 'main', 'f1', 'Hello');
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', seq: 2,
      ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 5, text: ' world' }],
    }));
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', cursor: { seq: 2, epoch: 'epoch-1' }, through_seq: 5, ops: [],
    }));
    flushAll();
    expect(client.getTranscriptOps).not.toHaveBeenCalled();
    expect(socket.updateTranscriptSince).toHaveBeenLastCalledWith('session_test', 'main', { seq: 5, epoch: 'epoch-1' });
    client.submitPrompt.mockResolvedValue({
      prompt_id: 'p1', user_message_id: 'm1', status: 'running', content: [{ type: 'text', text: 'A' }], created_at: '2026-01-01T00:00:02.000Z',
    });
    await controller.sendPrompt({ text: 'A', permissionMode: 'manual' });
    expect(controller.getState().busy).toBe(true);
    controller.handleWsDrop();
    controller.handleReconnectAck();
    await waitFor(() => client.getTranscriptOps.mock.calls.length > 0);
    expect(client.getTranscriptOps).toHaveBeenCalledWith('session_test', 'main', { seq: 5, epoch: 'epoch-1' }, 'delta');
    expect(client.snapshot).toHaveBeenCalledTimes(1);
    expect(controller.getState().resyncing).toBe(false);
    controller.close();
  });

  it('applies overlapping coalesced WS frame.upsert [8, 9] after completed or in-flight REST catch-up to seq 8 without losing content or revision', async () => {
    const mkPreviewOp = (total: number, revision: string) => ({
      op: 'frame.upsert' as const,
      turnId: 't1',
      stepId: 't1.1',
      frame: {
        kind: 'text' as const,
        frameId: 'f1',
        role: 'assistant' as const,
        text: 'a'.repeat(16_382),
        contentRefs: [{
          source: { kind: 'frame' as const, id: 'f1', turnId: 't1', stepId: 't1.1' },
          path: ['text'],
          kind: 'text' as const,
          offset: 16_382,
          total,
          revision,
        }],
      },
    });

    // Order 1: REST catch-up already completed through seq 8, then overlapping coalesced WS [8, 9] arrives.
    {
      const { controller, socket, flushAll } = await openTranscriptController();
      seedTextAgent(controller, 'main', 'f1', 'a'.repeat(16_382));
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops',
        agent_id: 'main',
        cursor: { seq: 8, epoch: 'epoch-1' },
        through_seq: 8,
        ops: [mkPreviewOp(16_385, 'rev-8')],
      }));
      flushAll();
      expect(controller.getState().contentRefs?.find((ref) => ref.source.id === 'f1')).toMatchObject({
        total: 16_385,
        revision: 'rev-8',
      });

      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops',
        agent_id: 'main',
        cursor: { seq: 8, epoch: 'epoch-1' },
        through_seq: 9,
        ops: [mkPreviewOp(16_386, 'rev-9')],
      }));
      flushAll();
      expect(socket.updateTranscriptSince).toHaveBeenLastCalledWith('session_test', 'main', { seq: 9, epoch: 'epoch-1' });
      expect(controller.getState().contentRefs?.find((ref) => ref.source.id === 'f1')).toMatchObject({
        total: 16_386,
        revision: 'rev-9',
      });
      controller.close();
    }

    // Order 2: REST catch-up is still in-flight (resolves to seq 8) while overlapping coalesced WS [8, 9] arrives.
    {
      const { controller, client, socket, flushAll } = await openTranscriptController();
      const held = deferred<CatchupPage>();
      client.getTranscriptOps.mockImplementation((async () => held.promise) as never);
      seedTextAgent(controller, 'main', 'f1', 'Hello');
      // Trigger catch-up via an append gap at seq 7.
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops',
        agent_id: 'main',
        cursor: { seq: 7, epoch: 'epoch-1' },
        through_seq: 7,
        ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 99, text: 'X' }],
      }));
      flushAll();
      await waitFor(() => client.getTranscriptOps.mock.calls.length === 1);

      // While catch-up is in-flight, an overlapping coalesced WS frame [8, 9] arrives.
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops',
        agent_id: 'main',
        cursor: { seq: 8, epoch: 'epoch-1' },
        through_seq: 9,
        ops: [mkPreviewOp(16_386, 'rev-9')],
      }));
      flushAll();

      // REST catch-up resolves through seq 8 (total 16_385, rev-8).
      held.resolve({
        session_id: 'session_test',
        agent_id: 'main',
        epoch: 'epoch-1',
        through_seq: 8,
        complete: true,
        batches: [{ seq: 8, ops: [mkPreviewOp(16_385, 'rev-8')] }],
      });
      await waitFor(() => {
        flushAll();
        const ref = controller.getState().contentRefs?.find((entry) => entry.source.id === 'f1');
        return ref?.total === 16_386 && ref?.revision === 'rev-9';
      });
      expect(socket.updateTranscriptSince).toHaveBeenLastCalledWith('session_test', 'main', { seq: 9, epoch: 'epoch-1' });
      expect(controller.getState().contentRefs?.find((ref) => ref.source.id === 'f1')).toMatchObject({
        total: 16_386,
        revision: 'rev-9',
      });
      controller.close();
    }
  });

  type CatchupPage = {
    session_id: string; agent_id: string; epoch: string;
    batches: readonly { readonly seq: number; readonly ops: readonly unknown[] }[];
    through_seq: number; complete: boolean;
  };
  const appendCatchup = (agentId: string, frameId: string): CatchupPage => ({
    session_id: 'session_test', agent_id: agentId, epoch: 'epoch-1', through_seq: 3, complete: true,
    batches: [
      { seq: 2, ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId }, offset: 5, text: ' world' }] },
      { seq: 3, ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId }, offset: 11, text: '!' }] },
    ],
  });

  it('catchup is per-agent, uses subscription grades, and still applies when the child has no later frame', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController();
    const mainHeld = deferred<CatchupPage>();
    const childHeld = deferred<CatchupPage>();
    client.getTranscriptOps.mockImplementation((async (_sessionId: string, agentId: string) =>
      agentId === 'child-1' ? childHeld.promise : mainHeld.promise) as never);
    seedTextAgent(controller, 'main', 'f1', 'Hello');
    seedTextAgent(controller, 'child-1', 'c1', 'Hello');
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'main', seq: 3,
      ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 11, text: '!' }],
    }));
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'child-1', seq: 3,
      ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'c1' }, offset: 11, text: '!' }],
    }));
    flushAll();
    await waitFor(() => client.getTranscriptOps.mock.calls.length === 2);
    expect(client.getTranscriptOps).toHaveBeenCalledWith('session_test', 'main', { seq: 1, epoch: 'epoch-1' }, 'delta');
    expect(client.getTranscriptOps).toHaveBeenCalledWith('session_test', 'child-1', { seq: 1, epoch: 'epoch-1' }, 'turn');
    expect(socket.restartGeneration).not.toHaveBeenCalled();
    mainHeld.resolve(appendCatchup('main', 'f1'));
    childHeld.resolve(appendCatchup('child-1', 'c1'));
    await waitFor(() => {
      flushAll();
      const main = controller.getState().blocks.find((block) => block.kind === 'assistant');
      const child = controller.getAgentState('child-1').blocks.find((block) => block.kind === 'assistant');
      return main?.kind === 'assistant' && main.text === 'Hello world!' && child?.kind === 'assistant' && child.text === 'Hello world!';
    });
    expect(controller.getState().resyncing).toBe(false);
    expect(socket.restartGeneration).not.toHaveBeenCalled();
    controller.close();
  });

  it('requests the focused child subscription grade on catchup', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const held = deferred<CatchupPage>();
    client.getTranscriptOps.mockImplementation((async () => held.promise) as never);
    controller.setFocusedAgent('child-1');
    seedTextAgent(controller, 'child-1', 'c1', 'Child');
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops', agent_id: 'child-1', seq: 3,
      ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'c1' }, offset: 11, text: '!' }],
    }));
    flushAll();
    await waitFor(() => client.getTranscriptOps.mock.calls.length === 1);
    expect(client.getTranscriptOps).toHaveBeenCalledWith('session_test', 'child-1', { seq: 1, epoch: 'epoch-1' }, 'delta');
    held.resolve({ session_id: 'session_test', agent_id: 'child-1', epoch: 'epoch-1', batches: [], through_seq: 1, complete: true });
    controller.close();
  });

  it.each(['same-epoch', 'new-epoch', 'resync', 'rewrite', 'focus', 'view-grade', 'close'])(
    'discards catchup responses after %s invalidates their history',
    async (boundary) => {
      const { controller, client, socket, view: facade, flushAll } = await openTranscriptController();
      const signals: AbortSignal[] = [];
      const catchUp = facade.transcript.catchUp;
      vi.spyOn(facade.transcript, 'catchUp').mockImplementation((input, options) => {
        if (options?.signal !== undefined) signals.push(options.signal);
        return catchUp(input, options);
      });
      const agentId = boundary === 'focus' || boundary === 'view-grade' ? 'child-1' : 'main';
      const held = deferred<Awaited<ReturnType<SessionViewFacade['transcript']['catchUp']>>>();
      client.getTranscriptOps.mockImplementationOnce((async () => held.promise) as never);
      seedTextAgent(controller, agentId, 'f1', 'OLD');
      const gap = () => {
        controller.handleTranscript(asTranscriptEvent({
          type: 'transcript.ops', agent_id: agentId, seq: 3,
          ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 20, text: '!' }],
        }));
        flushAll();
      };
      gap();
      expect(client.getTranscriptOps).toHaveBeenCalledTimes(1);
      const heldSnapshot = deferred<SessionSnapshotResponse>();
      let resync: Promise<void> | undefined;
      if (boundary === 'resync' || boundary === 'rewrite') {
        client.snapshot.mockImplementationOnce(async () => heldSnapshot.promise);
        resync = controller.resync({ rewrite: boundary === 'rewrite' });
      }
      if (boundary === 'focus') controller.setFocusedAgent(agentId);
      if (boundary === 'view-grade') controller.retainAgentView('timeline', agentId, 'delta');
      const reset = boundary === 'same-epoch' || boundary === 'new-epoch';
      if (reset) controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.reset', agent_id: agentId,
        cursor: { seq: 1, epoch: boundary === 'new-epoch' ? 'epoch-2' : 'epoch-1' },
        snapshot: textTurnSnapshot('f1', 'NEW'),
      }));
      if (boundary === 'close') controller.close();
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      const calls = socket.updateTranscriptSince.mock.calls.length;
      held.resolve({
        session_id: 'session_test', agent_id: agentId, epoch: 'epoch-1', through_seq: 99, complete: true,
        batches: [{ seq: 2, ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 3, text: ' RECOVERED' }] }],
      });
      await held.promise;
      await Promise.resolve();
      flushAll();
      const view = agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
      expect(view.blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: reset ? 'NEW' : 'OLD' });
      expect(socket.updateTranscriptSince).toHaveBeenCalledTimes(calls);
      heldSnapshot.resolve(snapshot());
      await resync;
      controller.close();
    },
  );

  it('allows a new generation catchup while an obsolete request is unresolved', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController();
    const old = deferred<Awaited<ReturnType<SessionViewFacade['transcript']['catchUp']>>>();
    const fresh = deferred<Awaited<ReturnType<SessionViewFacade['transcript']['catchUp']>>>();
    client.getTranscriptOps.mockImplementationOnce((async () => old.promise) as never)
      .mockImplementationOnce((async () => fresh.promise) as never);
    const gap = () => {
      controller.handleTranscript(asTranscriptEvent({
        type: 'transcript.ops', agent_id: 'main', seq: 3,
        ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 4, text: '!' }],
      }));
      flushAll();
    };
    seedTextAgent(controller, 'main', 'f1', 'OLD');
    gap();
    seedTextAgent(controller, 'main', 'f1', 'NEW');
    gap();
    expect(client.getTranscriptOps).toHaveBeenCalledTimes(2);
    old.reject(new Error('obsolete transport failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(client.snapshot).toHaveBeenCalledTimes(1);
    fresh.resolve({
      session_id: 'session_test', agent_id: 'main', epoch: 'epoch-1', through_seq: 2, complete: true,
      batches: [{ seq: 2, ops: [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' }, offset: 3, text: '+' }] }],
    });
    await fresh.promise;
    await Promise.resolve();
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({ text: 'NEW+!' });
    expect(socket.updateTranscriptSince).toHaveBeenLastCalledWith('session_test', 'main', { seq: 3, epoch: 'epoch-1' });
    controller.close();
  });

  it('reads at most two bounded catchup pages and restores the live gap from their canonical batches', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController();
    seedTextAgent(controller, 'main', 'f1', 'Hello');
    const target = { type: 'frame' as const, turnId: 't1', stepId: 't1.1', frameId: 'f1' };
    client.getTranscriptOps.mockResolvedValueOnce({
      session_id: 'session_test',
      agent_id: 'main',
      epoch: 'epoch-1',
      through_seq: 2,
      complete: true,
      has_more: true,
      batches: [{ seq: 2, ops: [{ op: 'append', target, offset: 5, text: ' world' }] }],
    });
    client.getTranscriptOps.mockResolvedValueOnce({
      session_id: 'session_test',
      agent_id: 'main',
      epoch: 'epoch-1',
      through_seq: 3,
      complete: true,
      has_more: false,
      batches: [{ seq: 3, ops: [{ op: 'append', target, offset: 11, text: '!' }] }],
    });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 3,
      ops: [{ op: 'append', target, offset: 11, text: '!' }],
    }));
    flushAll();
    await waitFor(() => {
      flushAll();
      return controller.getState().blocks.some((block) => block.kind === 'assistant' && block.text === 'Hello world!');
    });
    expect(client.getTranscriptOps).toHaveBeenCalledTimes(2);
    expect(client.getTranscriptOps).toHaveBeenLastCalledWith('session_test', 'main', { seq: 2, epoch: 'epoch-1' }, 'delta');
    expect(socket.restartGeneration).not.toHaveBeenCalled();
    controller.close();
  });

  it('continues beyond two bounded catchup pages and publishes the recovered newest region', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    seedTextAgent(controller, 'main', 'f1', 'Hello');
    const target = { type: 'frame' as const, turnId: 't1', stepId: 't1.1', frameId: 'f1' };
    for (let seq = 2; seq <= 6; seq += 1) client.getTranscriptOps.mockResolvedValueOnce({
      session_id: 'session_test', agent_id: 'main', epoch: 'epoch-1', through_seq: seq,
      complete: true, has_more: seq < 6,
      batches: [{ seq, ops: [{ op: 'append', target, offset: seq + 3, text: String(seq) }] }],
    });
    controller.handleTranscript(asTranscriptEvent({ type: 'transcript.ops', agent_id: 'main', seq: 6,
      ops: [{ op: 'append', target, offset: 9, text: '6' }] }));
    flushAll();
    await waitFor(() => { flushAll(); return controller.getState().blocks.some((block) => block.kind === 'assistant' && block.text === 'Hello23456'); });
    expect(client.getTranscriptOps).toHaveBeenCalledTimes(5);
    expect(client.snapshot).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('resynchronizes a catchup cursor that stops advancing rather than looping forever', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    seedTextAgent(controller, 'main', 'f1', 'Hello');
    client.getTranscriptOps.mockResolvedValueOnce({
      session_id: 'session_test',
      agent_id: 'main',
      epoch: 'epoch-1',
      through_seq: 1,
      complete: true,
      has_more: true,
      batches: [],
    });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 9,
      ops: [{
        op: 'append',
        target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' },
        offset: 99,
        text: 'gap',
      }],
    }));
    flushAll();
    await waitFor(() => client.snapshot.mock.calls.length > 1);
    expect(client.getTranscriptOps).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('coalesces concurrent gaps on the same agent into one catchup', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    const held = deferred<CatchupPage>();
    client.getTranscriptOps.mockImplementation((async () => held.promise) as never);
    seedTextAgent(controller, 'main', 'f1', 'Hello');
    const gap = asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 3,
      ops: [{
        op: 'append',
        target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'f1' },
        offset: 11,
        text: '!',
      }],
    });
    controller.handleTranscript(gap);
    controller.handleTranscript(gap);
    flushAll();
    await waitFor(() => client.getTranscriptOps.mock.calls.length === 1);
    expect(client.getTranscriptOps).toHaveBeenCalledTimes(1);
    held.resolve(appendCatchup('main', 'f1'));
    await waitFor(() => {
      flushAll();
      return controller.getState().blocks.some((block) => block.kind === 'assistant' && block.text === 'Hello world!');
    });
    expect(client.getTranscriptOps).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('holds non-gapping live batches during an in-flight gap catchup so older recovered ops never regress terminal status', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController();
    const held = deferred<CatchupPage>();
    client.getTranscriptOps.mockImplementationOnce((async () => held.promise) as never);
    seedTextAgent(controller, 'main', 'f1', 'OLD');
    const target = { type: 'frame' as const, turnId: 't1', stepId: 't1.1', frameId: 'f1' };

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 3,
      ops: [{ op: 'append', target, offset: 5, text: '!' }],
    }));
    flushAll();
    await waitFor(() => client.getTranscriptOps.mock.calls.length === 1);

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 4,
      ops: [
        { op: 'step.upsert', turnId: 't1', step: { stepId: 't1.1', ordinal: 1, status: 'completed' } },
        { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, status: 'completed', startedAt: FIXED_AT, finishedAt: FIXED_AT } },
      ],
    }));
    flushAll();

    held.resolve({
      session_id: 'session_test',
      agent_id: 'main',
      epoch: 'epoch-1',
      through_seq: 3,
      complete: true,
      batches: [
        { seq: 2, ops: [{ op: 'append', target, offset: 3, text: ' A' }] },
        {
          seq: 3,
          ops: [
            { op: 'step.upsert', turnId: 't1', step: { stepId: 't1.1', ordinal: 1, status: 'running' } },
            { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, status: 'running', startedAt: FIXED_AT } },
            { op: 'append', target, offset: 5, text: '!' },
          ],
        },
      ],
    });
    await waitFor(() => {
      flushAll();
      const assistant = controller.getState().blocks.find((block) => block.kind === 'assistant');
      return assistant !== undefined && assistant.text === 'OLD A!' && !assistant.streaming;
    });
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({
      text: 'OLD A!',
      streaming: false,
    });
    expect(controller.getState().busy).toBe(false);
    expect(socket.updateTranscriptSince).toHaveBeenLastCalledWith('session_test', 'main', { seq: 4, epoch: 'epoch-1' });
    expect(client.getTranscriptOps).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('holds live completion arriving during a reconnect catchup without a prior gap', async () => {
    const { controller, client, socket, flushAll } = await openTranscriptController();
    const held = deferred<CatchupPage>();
    client.getTranscriptOps.mockImplementationOnce((async () => held.promise) as never);
    seedTextAgent(controller, 'main', 'f1', 'OLD');
    const target = { type: 'frame' as const, turnId: 't1', stepId: 't1.1', frameId: 'f1' };

    controller.handleWsDrop();
    controller.handleReconnectAck();
    await waitFor(() => client.getTranscriptOps.mock.calls.length === 1);

    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'main',
      seq: 4,
      ops: [
        { op: 'step.upsert', turnId: 't1', step: { stepId: 't1.1', ordinal: 1, status: 'completed' } },
        { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, status: 'completed', startedAt: FIXED_AT, finishedAt: FIXED_AT } },
      ],
    }));
    flushAll();

    held.resolve({
      session_id: 'session_test',
      agent_id: 'main',
      epoch: 'epoch-1',
      through_seq: 3,
      complete: true,
      batches: [
        { seq: 2, ops: [{ op: 'append', target, offset: 3, text: ' A' }] },
        {
          seq: 3,
          ops: [
            { op: 'step.upsert', turnId: 't1', step: { stepId: 't1.1', ordinal: 1, status: 'running' } },
            { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, status: 'running', startedAt: FIXED_AT } },
            { op: 'append', target, offset: 5, text: '!' },
          ],
        },
      ],
    });
    await waitFor(() => {
      flushAll();
      const assistant = controller.getState().blocks.find((block) => block.kind === 'assistant');
      return assistant !== undefined && assistant.text === 'OLD A!' && !assistant.streaming;
    });
    expect(controller.getState().blocks.find((block) => block.kind === 'assistant')).toMatchObject({
      text: 'OLD A!',
      streaming: false,
    });
    expect(controller.getState().busy).toBe(false);
    expect(socket.updateTranscriptSince).toHaveBeenLastCalledWith('session_test', 'main', { seq: 4, epoch: 'epoch-1' });
    controller.close();
  });

  it('keeps pending prompts and unchanged keys across a transcript reset', async () => {
    const { controller, client, flushAll } = await openTranscriptController();
    client.submitPrompt = vi.fn(async () => ({
      prompt_id: 'p-pending',
      user_message_id: 'um-pending',
      status: 'queued',
      content: [{ type: 'text', text: 'queued later' }],
      created_at: FIXED_AT,
    }));
    await controller.sendPrompt({ text: 'queued later', permissionMode: 'manual' });
    const liveSnap = emptySnapshot({
      items: [makeTurn('t1', 1, {
        origin: { kind: 'user', payload: { promptId: 'p-live', userMessageId: 'um-live' } },
        prompt: 'live prompt',
      })],
      prompts: [{ promptId: 'p-live', status: 'completed', userMessageId: 'um-live', createdAt: FIXED_AT }],
    });
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: liveSnap,
    }));
    const ids = controller.getState().blocks.map((block) => block.id);
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 2,
      snapshot: liveSnap,
    }));
    flushAll();
    expect(controller.getState().blocks.map((block) => block.id)).toEqual(ids);
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.promptId === 'p-pending')).toBe(true);
    controller.close();
  });

  it('does not mix transcript frames across two session controllers', async () => {
    const { controller, flushAll } = await openTranscriptController();
    const other = new SessionController(
      {
        snapshot: vi.fn(async () => snapshot({ session: { ...session, id: 'session_other' } })),
        listPrompts: vi.fn(async () => ({ active: null, queued: [] })),
        listTasks: vi.fn(async () => ({ items: [] })),
        getSessionGoal: vi.fn(async () => null),
        getAgentTranscript: vi.fn(async () => transcriptPage('main', [], { session_id: 'session_other' })),
      } as unknown as KikiClient,
      fakeView({ snapshot: vi.fn(async () => snapshot({ session: { ...session, id: 'session_other' } })) }, {}, 'session_other'),
      'session_other',
      { scheduler: { schedule: (cb: () => void) => { cb(); return 0; }, cancel: () => {} } },
    );
    await other.open();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({ items: [makeTurn('t1', 1, { prompt: 'session A only' })] }),
    }));
    flushAll();
    expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'session A only')).toBe(true);
    expect(other.getState().blocks).toEqual([]);
    controller.close();
    other.close();
  });

  it('publishes forest only when child ops actually change the tree', async () => {
    const { controller, flushAll } = await openTranscriptController();
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'main',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, {
          state: 'running',
          steps: [makeStep('t1.1', 't1', 1, [
            toolFrame('spawn', 'tc-agent', 'Agent', { state: 'running', agentRefs: [{ agentId: 'child-1', role: 'child' }] }),
          ], { state: 'running' })],
        })],
        tasks: [subagentTask('task-1', 'child-1', { startedAt: undefined })],
      }),
    }));
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.reset',
      agent_id: 'child-1',
      has_more_older: false,
      seq: 1,
      snapshot: emptySnapshot({
        items: [makeTurn('t1', 1, {
          state: 'running',
          steps: [makeStep('t1.1', 't1', 1, [textFrame('c1', 'child')], { state: 'running' })],
        })],
      }),
    }));
    const forests = controller.forestPublishCount;
    controller.handleTranscript(asTranscriptEvent({
      type: 'transcript.ops',
      agent_id: 'child-1',
      seq: 2,
      ops: [{
        op: 'append',
        target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 'c1' },
        offset: 5,
        text: ' more',
      }],
    }));
    flushAll();
    expect(controller.forestPublishCount).toBe(forests);
    controller.close();
  });
  });
});


it('keeps selected answers visible immediately after a successful question response', async () => {
  const { controller, client, flushAll } = await openController();
  const resolveQuestion = vi.fn(async () => undefined);
  Object.assign(client, { resolveQuestion });
  const interaction = {
    interactionId: 'q-history', interactionKind: 'question' as const, state: 'pending' as const,
    request: { createdAt: '2026-01-01T00:00:00.000Z', questions: [
      { id: 'q1', question: 'Which checks?', options: [{ id: 'a', label: 'Typecheck' }, { id: 'b', label: 'Visual proof' }] },
    ] },
  };
  try {
    controller.handleTranscript(resetEvent('main', emptySnapshot({ interactions: [interaction] }), 1));
    flushAll();
    await controller.answerQuestion('q-history', { q1: { kind: 'multi_with_other', option_ids: ['a', 'b'], other_text: 'Include mobile.' } });
    expect(resolveQuestion).toHaveBeenCalledOnce();
    expect(controller.getState().blocks.find((block) => block.kind === 'question')).toMatchObject({
      outcome: { kind: 'answered', answers: { q1: 'Typecheck, Visual proof, Include mobile.' } },
    });
    controller.handleTranscript(opsEvent('main', [{ op: 'interaction.upsert', interaction: {
      ...interaction, state: 'answered', response: { answers: { 'Which checks?': 'Typecheck, Visual proof, Include mobile.' } },
    } }], 2));
    flushAll();
    expect(controller.getState().blocks.find((block) => block.kind === 'question')).toMatchObject({
      outcome: { kind: 'answered', answers: { q1: 'Typecheck, Visual proof, Include mobile.' } },
    });
  } finally {
    controller.close();
  }
});


it.each(['main', 'child'])('keeps a locally answered %s question before continued work while its canonical resolution is in flight', async (agentId) => {
  const { controller, client, flushAll } = await openController();
  Object.assign(client, { resolveQuestion: vi.fn(async () => undefined) });
  const interaction = {
    interactionId: 'q-continuation', interactionKind: 'question' as const, state: 'pending' as const,
    toolCallId: 'off-page-ask', origin: { agentId },
    anchor: { kind: 'tool_call' as const, toolCallId: 'off-page-ask' },
    request: { turnId: 1, toolCallId: 'off-page-ask', created_at: '2026-01-01T00:00:01.000Z', questions: [
      { id: 'q_0', question: 'Choose the implementation route?', options: [{ id: 'opt_0_0', label: 'Continue with the agreed plan' }] },
    ] },
  };
  const read = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
  const canonicalPending = emptySnapshot({
    interactions: [interaction],
    items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin: { kind: 'user' }, startedAt: '2026-01-01T00:00:00.000Z', steps: [{
      kind: 'step', stepId: 'later-step', turnId: 't1', ordinal: 20, state: 'running', startedAt: '2026-01-01T00:00:02.000Z', frames: [{
        kind: 'tool', frameId: 'later-tool', toolCallId: 'later-call', name: 'Read', state: 'done',
        startedAt: '2026-01-01T00:00:02.000Z', input: { path: 'example.ts' }, output: 'continued work',
      }],
    }] }],
  });
  try {
    controller.handleTranscript(resetEvent(agentId, canonicalPending, 1));
    flushAll();
    const originalAt = read().blocks.findIndex((block) => block.kind === 'question');
    expect(originalAt).toBeGreaterThanOrEqual(0);
    await controller.answerQuestion('q-continuation', { q_0: { kind: 'single', option_id: 'opt_0_0' } });
    controller.handleTranscript(resetEvent(agentId, canonicalPending, 2));
    flushAll();
    expect(read().blocks.findIndex((block) => block.kind === 'question')).toBe(originalAt);
    expect(read().blocks[originalAt]).toMatchObject({
      kind: 'question', outcome: { kind: 'answered', answers: { q_0: 'Continue with the agreed plan' } },
    });
    controller.handleTranscript(opsEvent(agentId, [{ op: 'frame.upsert', turnId: 't1', stepId: 'later-step', frame: {
      kind: 'tool', frameId: 'newer-tool', toolCallId: 'newer-call', name: 'Read', state: 'done',
      startedAt: '2026-01-01T00:00:03.000Z', input: { path: 'newer.ts' }, output: 'more work',
    } }], 3));
    flushAll();
    const blocks = read().blocks;
    const questionAt = blocks.findIndex((block) => block.kind === 'question');
    const laterAt = blocks.findIndex((block) => block.kind === 'tool' && block.toolCallId === 'later-call');
    expect(questionAt).toBeGreaterThanOrEqual(0);
    expect(questionAt).toBeLessThan(laterAt);
    expect(blocks[questionAt]).toMatchObject({ outcome: { kind: 'answered', answers: { q_0: 'Continue with the agreed plan' } } });
  } finally { controller.close(); }
});

describe('question terminal REST reconciliation', () => {
  const pending = {
    interactionId: 'q-reply', interactionKind: 'question' as const, state: 'pending' as const,
    request: { questions: [{ question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }] },
  };
  const answers = { q_0: { kind: 'single' as const, option_id: 'opt_0_0' } };

  it.each([
    [API_CODES.QUESTION_NOT_FOUND, 'unavailable'],
    [API_CODES.APPROVAL_ALREADY_RESOLVED, 'resolvedElsewhere'],
    [API_CODES.QUESTION_EXPIRED, 'expired'],
  ] as const)('closes a stale card for code %s without claiming delivery', async (code, kind) => {
    const { controller, client, flushAll } = await openController();
    const resolveQuestion = vi.fn(async () => { throw new ApiError({ code, msg: 'Question ended', data: null }); });
    Object.assign(client, { resolveQuestion });
    try {
      controller.handleTranscript(resetEvent('main', emptySnapshot({ interactions: [pending] }), 1));
      flushAll();
      await controller.answerQuestion('q-reply', answers);
      expect(controller.getState().blocks.find((block) => block.kind === 'question')).toMatchObject({ outcome: { kind } });
      expect(controller.getState().pendingInteraction).toBe('none');
      controller.handleTranscript(opsEvent('main', [{ op: 'meta.merge', meta: { agent: { phase: { kind: 'idle' } } } }], 2));
      flushAll();
      expect(controller.getState().blocks.find((block) => block.kind === 'question')).toMatchObject({ outcome: { kind } });
      await controller.answerQuestion('q-reply', answers);
      expect(resolveQuestion).toHaveBeenCalledOnce();
    } finally { controller.close(); }
  });

  it.each([
    ['dismissed', null, 'dismissed'],
    ['dismissed', { cancelled: true, reason: 'no_consumer' }, 'cancelled'],
    ['answered', { answers: { 'Pick one': 'No' } }, 'answered'],
  ] as const)('reads the actual %s outcome after a stale answer fails', async (state, response, kind) => {
    const { controller, client, flushAll } = await openController();
    Object.assign(client, { resolveQuestion: vi.fn(async () => { throw new ApiError({ code: API_CODES.QUESTION_NOT_FOUND, msg: 'Not found', data: null }); }) });
    client.getAgentTranscript.mockResolvedValueOnce({ agent_id: 'main', items: [], has_more: false, interactions: [{ ...pending, state, response }] });
    try {
      controller.handleTranscript(resetEvent('main', emptySnapshot({ interactions: [pending] }), 1));
      flushAll();
      await controller.answerQuestion('q-reply', answers);
      const block = controller.getState().blocks.find((entry) => entry.kind === 'question');
      expect(block).toMatchObject({ outcome: { kind } });
      if (kind === 'cancelled') expect(block).toMatchObject({ outcome: { reason: 'no_consumer' } });
      if (kind === 'answered') expect(block).toMatchObject({ outcome: { answers: { q_0: 'No' } } });
    } finally { controller.close(); }
  });

  it.each([
    new ApiError({ code: API_CODES.QUESTION_NOT_FOUND, msg: 'Transport failure', data: null, source: 'transport' }),
    new ApiError({ code: API_CODES.SESSION_BUSY, msg: 'Business failure', data: null }),
  ])('retains a recoverable failure and retries in the source session: %s', async (error) => {
    const { controller, client, flushAll } = await openController();
    const resolveQuestion = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);
    Object.assign(client, { resolveQuestion });
    try {
      controller.handleTranscript(resetEvent('main', emptySnapshot({ interactions: [pending] }), 1));
      flushAll();
      await expect(controller.answerQuestion('q-reply', answers)).rejects.toBe(error);
      expect(controller.getState().blocks.find((block) => block.kind === 'question')).toMatchObject({ outcome: undefined });
      await controller.answerQuestion('q-reply', answers);
      expect(resolveQuestion).toHaveBeenLastCalledWith('session_test', 'q-reply', { answers, method: 'click' });
      expect(controller.getState().blocks.find((block) => block.kind === 'question')).toMatchObject({ outcome: { kind: 'answered', answers: { q_0: 'Yes' } } });
    } finally { controller.close(); }
  });

  it('ignores a late question-not-found response after switching sessions', async () => {
    const old = await openController();
    const next = await openController();
    const reply = deferred<never>();
    Object.assign(old.client, { resolveQuestion: vi.fn(() => reply.promise) });
    try {
      old.controller.handleTranscript(resetEvent('main', emptySnapshot({ interactions: [pending] }), 1));
      old.flushAll();
      const answer = old.controller.answerQuestion('q-reply', answers);
      old.controller.suspend();
      next.controller.handleTranscript(resetEvent('main', emptySnapshot({ interactions: [pending] }), 1));
      next.flushAll();
      old.client.getAgentTranscript.mockClear();
      reply.reject(new ApiError({ code: API_CODES.QUESTION_NOT_FOUND, msg: 'Not found', data: null }));
      await answer;
      expect(old.client.getAgentTranscript).not.toHaveBeenCalled();
      expect(old.controller.getState().pendingInteraction).toBe('question');
      expect(next.controller.getState().pendingInteraction).toBe('question');
    } finally {
      old.controller.close();
      next.controller.close();
    }
  });

  it('settles a question visible only in the focused child view', async () => {
    const { controller, client, flushAll } = await openController();
    Object.assign(client, { resolveQuestion: vi.fn(async () => { throw new ApiError({ code: API_CODES.QUESTION_NOT_FOUND, msg: 'Not found', data: null }); }) });
    try {
      controller.handleTranscript(resetEvent('child', emptySnapshot({ interactions: [{ ...pending, origin: { agentId: 'child' } }] }), 1));
      flushAll();
      await controller.answerQuestion('q-reply', answers);
      expect(controller.getAgentState('child').blocks.find(block => block.kind === 'question')).toMatchObject({ outcome: { kind: 'unavailable' } });
      expect(client.getAgentTranscript).toHaveBeenCalledWith('session_test', 'child', { pageSize: 1 });
    } finally { controller.close(); }
  });

  it('does not submit a question projected from a different source session', async () => {
    const { controller, client, flushAll } = await openController();
    const resolveQuestion = vi.fn();
    Object.assign(client, { resolveQuestion });
    try {
      controller.handleTranscript(resetEvent('main', emptySnapshot({ interactions: [{ ...pending, request: { ...pending.request, session_id: 'session_other' } }] }), 1));
      flushAll();
      await expect(controller.answerQuestion('q-reply', answers)).rejects.toThrow('different session');
      expect(resolveQuestion).not.toHaveBeenCalled();
    } finally { controller.close(); }
  });
});

it('retains the current view and refuses a gap ready cursor while restoring the session baseline', async () => {
  const pending = deferred<SessionSnapshotResponse>();
  const read = vi.fn(async () => snapshot()).mockImplementationOnce(async () => snapshot()).mockImplementationOnce(() => pending.promise);
  const client = { snapshot: read };
  const socket = { subscribe: vi.fn(), unsubscribe: vi.fn() };
  const controller = new SessionController(client as unknown as KikiClient, fakeView(client, socket), 'session_test');
  try {
    await controller.open();
    const prior = controller.getState();
    controller.handleSignal(sessionViewSignalSchema.parse({ type: 'resyncRequired', reason: 'journal_gap', currentSessionCursor: { seq: 99, epoch: 'epoch-1' }, generation: 1 }));
    expect(controller.getState().resyncing).toBe(true);
    expect(controller.getState().blocks).toEqual(prior.blocks);
    controller.handleSignal({ type: 'ready', generation: 1, currentSessionCursor: { seq: 99, epoch: 'epoch-1' }, reconnected: true });
    expect(controller.getState().cursor.seq).toBe(10);
    pending.resolve(snapshot({ as_of_seq: 99 }));
    await waitFor(() => !controller.getState().resyncing);
    expect(controller.getState().cursor).toEqual({ seq: 99, epoch: 'epoch-1' });
    expect(socket.subscribe).toHaveBeenLastCalledWith('session_test', { seq: 99, epoch: 'epoch-1' }, expect.anything());
  } finally { pending.resolve(snapshot()); controller.close(); }
});

it('coalesces one GUI child switch demand into one final ordered-view grade update', async () => {
  const client = { snapshot: vi.fn(async () => snapshot()) };
  const socket = { subscribe: vi.fn(), setTranscriptGrades: vi.fn(), unsubscribe: vi.fn() };
  const controller = new SessionController(client as unknown as KikiClient, fakeView(client, socket), 'session_test');
  await controller.open();
  const stop = controller.subscribeAgent('child-1', vi.fn());
  controller.retainAgentView('workspace:session_test:child-1', 'child-1', 'delta');
  controller.setFocusedAgent('child-1');
  expect(socket.setTranscriptGrades).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(socket.setTranscriptGrades).toHaveBeenCalledExactlyOnceWith('session_test', { '*': 'off', main: 'turn', 'child-1': 'delta' });
  socket.setTranscriptGrades.mockClear();
  controller.releaseAgentView('workspace:session_test:child-1');
  stop();
  controller.setFocusedAgent('main');
  controller.close();
  await Promise.resolve();
  expect(socket.setTranscriptGrades).not.toHaveBeenCalled();
});

it('drops same-tick transient demand and keeps independent controller grade updates isolated', async () => {
  const client = { snapshot: vi.fn(async () => snapshot()) };
  const left = { subscribe: vi.fn(), setTranscriptGrades: vi.fn(), unsubscribe: vi.fn() };
  const right = { subscribe: vi.fn(), setTranscriptGrades: vi.fn(), unsubscribe: vi.fn() };
  const first = new SessionController(client as unknown as KikiClient, fakeView(client, left), 'session_test');
  const second = new SessionController(client as unknown as KikiClient, fakeView(client, right, 'session_other'), 'session_other');
  try {
    await Promise.all([first.open(), second.open()]);
    first.retainAgentView('temporary', 'child-1', 'delta');
    first.releaseAgentView('temporary');
    second.retainAgentView('visible', 'child-2', 'delta');
    second.setFocusedAgent('child-2');
    await Promise.resolve();
    expect(left.setTranscriptGrades).not.toHaveBeenCalled();
    expect(right.setTranscriptGrades).toHaveBeenCalledExactlyOnceWith('session_other', { '*': 'off', main: 'turn', 'child-2': 'delta' });
    second.releaseAgentView('visible');
    second.setFocusedAgent('main');
    second.suspend();
    await Promise.resolve();
    expect(right.setTranscriptGrades).toHaveBeenCalledTimes(1);
  } finally {
    first.close();
    second.close();
  }
});

function bootstrapViewFixture() {
  let signal!: (value: SessionViewSignal) => void;
  const controls = {
    updateSessionCursor: vi.fn(), setTranscriptGrades: vi.fn(), updateTranscriptCursor: vi.fn(),
    restart: vi.fn(), nudge: vi.fn(), close: vi.fn(),
  };
  const channel: SessionViewChannel = {
    snapshot: vi.fn(async () => snapshot()),
    transcriptPage: vi.fn(async () => { throw new Error('Unexpected transcript page'); }),
    transcriptCatchUp: vi.fn(async () => { throw new Error('Unexpected catch-up'); }),
    subscribe: vi.fn((_sessionId, _input, onSignal) => { signal = onSignal; return controls; }),
  };
  return { channel, controls, view: createSessionViewFacade(channel, 'session_test', true),
    send: (value: SessionViewSignal) => signal(value) };
}

it('publishes main and focused child tails before the bootstrap shell and preserves live state when the shell arrives', async () => {
  const fixture = bootstrapViewFixture();
  const { scheduler, flushAll } = manualScheduler();
  const controller = new SessionController({} as KikiClient, fixture.view, 'session_test', { scheduler });
  controller.retainAgentView('visible-child', CHILD_AGENT_ID, 'delta');
  controller.setFocusedAgent(CHILD_AGENT_ID);
  let opened = false;
  const opening = controller.open().then(() => { opened = true; });
  try {
    expect(fixture.channel.subscribe).toHaveBeenCalledExactlyOnceWith('session_test', expect.objectContaining({
      bootstrap: true, sessionCursor: { seq: 0 },
      transcriptGrades: { '*': 'off', main: 'turn', [CHILD_AGENT_ID]: 'delta' },
    }), expect.any(Function));
    fixture.send({ type: 'transcript', generation: 1, event: resetEvent('main', userTurnSnapshot({
      prompt: 'main tail', assistantText: 'main visible before shell', streaming: true,
    }), 3, true) });
    fixture.send({ type: 'transcript', generation: 1, event: resetEvent(CHILD_AGENT_ID, userTurnSnapshot({
      prompt: 'child tail', assistantText: 'child visible before shell',
    }), 8, true) });
    controller.flushFrames(); flushAll();
    expect(controller.getState().blocks).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'assistant', text: 'main visible before shell' })]));
    expect(controller.getAgentState(CHILD_AGENT_ID).blocks).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'assistant', text: 'child visible before shell' })]));
    expect(opened).toBe(false);
    expect(controller.getState().session).toBeUndefined();
    expect(fixture.channel.snapshot).not.toHaveBeenCalled();
    fixture.send({ type: 'transcript', generation: 1, event: opsEvent('main', spawnChildOps(), 4) });
    controller.flushFrames(); flushAll();
    expect(fixture.channel.snapshot).not.toHaveBeenCalled();
    const shell = snapshot({ subagents: [{ id: CHILD_AGENT_ID, agent_id: CHILD_AGENT_ID, session_id: 'session_test',
      kind: 'subagent', description: 'worker', status: 'completed', model: 'example/model', live: false,
      parent_agent_id: 'main' }] });
    fixture.send({ type: 'snapshot', generation: 1, snapshot: shell });
    await opening;
    controller.flushFrames(); flushAll();
    expect(controller.getState()).toMatchObject({ session: { ...shell.session, last_seq: 10 }, cursor: { seq: 10, epoch: 'epoch-1' }, busy: true });
    expect(controller.getState().blocks.filter((block) => block.kind === 'assistant')).toHaveLength(1);
    expect(controller.getAgentState(CHILD_AGENT_ID).blocks.filter((block) => block.kind === 'assistant')).toHaveLength(1);
    expect(fixture.controls.updateSessionCursor).toHaveBeenLastCalledWith({ seq: 10, epoch: 'epoch-1' });
    expect(controller.getState().snapshotSubagents).toEqual(shell.subagents);
    expect(fixture.channel.snapshot).not.toHaveBeenCalled();
    fixture.send({ type: 'sessionCursorAdvanced', generation: 1, cursor: { seq: 11, epoch: 'epoch-1' }, title: 'later title' });
    fixture.send({ type: 'ready', generation: 1, currentSessionCursor: { seq: 11, epoch: 'epoch-1' }, reconnected: false });
    expect(controller.getState()).toMatchObject({ session: { title: 'later title' }, cursor: { seq: 11, epoch: 'epoch-1' } });
  } finally { controller.close(); await opening; }
});

it.each(['close', 'suspend'] as const)('settles a pending bootstrap on %s and discards its late shell and tail', async (action) => {
  const fixture = bootstrapViewFixture();
  const controller = new SessionController({} as KikiClient, fixture.view, 'session_test');
  const opening = controller.open();
  controller[action]();
  await opening;
  fixture.send({ type: 'snapshot', generation: 1, snapshot: snapshot() });
  fixture.send({ type: 'transcript', generation: 1, event: resetEvent('main', userTurnSnapshot(), 1) });
  expect(controller.getState().session).toBeUndefined();
  expect(controller.getState().blocks).toEqual([]);
  expect(fixture.controls.close).toHaveBeenCalledOnce();
  expect(fixture.channel.snapshot).not.toHaveBeenCalled();
  controller.close();
});

it('fast-seeds a focused subagent or branch via high-priority HTTP page before delayed WS reset and hands over cleanly', async () => {
  const fixture = bootstrapViewFixture();
  const branchTurn = userTurnSnapshot({ prompt: 'branch prompt', assistantText: 'instant branch body' }).items[0]!;
  let backgroundPageStarted = false;
  const pageCalls: string[] = [];
  vi.mocked(fixture.channel.transcriptPage).mockImplementation(async (_sessionId, input) => {
    pageCalls.push(`${input.agentId}:${input.pageSize}`);
    if (input.agentId === 'main') {
      backgroundPageStarted = true;
      await new Promise<void>(() => {});
    }
    return {
      session_id: 'session_test',
      agent_id: input.agentId,
      items: [branchTurn],
      has_more: false,
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
      agents: [],
      pending_interactions: [],
      cursor: { seq: 5, epoch: 'epoch-canonical' },
      coverage: { kind: 'full', hasMoreOlder: false },
    };
  });

  const controller = new SessionController({} as KikiClient, fixture.view, 'session_test');
  const opening = controller.open();
  fixture.send({
    type: 'transcript',
    generation: 1,
    event: resetEvent('main', {
      ...userTurnSnapshot({ prompt: 'main', assistantText: 'main reply' }),
      hasMoreOlder: true,
      olderCursor: 'older-main',
    }, 2, true),
  });
  fixture.send({ type: 'snapshot', generation: 1, snapshot: snapshot() });
  await opening;

  try {
    void controller.loadOlderMessages('main');
    await vi.waitFor(() => expect(backgroundPageStarted).toBe(true));

    controller.retainAgentView('branch-view', 'branch-1', 'delta');
    controller.setFocusedAgent('branch-1');

    await vi.waitFor(() => {
      const branchState = controller.getAgentState('branch-1');
      expect(branchState.transcriptReady).toBe(true);
      expect(branchState.blocks).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'assistant', text: 'instant branch body' })]),
      );
    });
    expect(pageCalls).toContain('branch-1:20');
    expect(fixture.controls.setTranscriptGrades).toHaveBeenCalledWith({
      '*': 'off',
      main: 'turn',
      'branch-1': 'delta',
    });

    fixture.send({
      type: 'transcript',
      generation: 1,
      event: resetEvent('branch-1', userTurnSnapshot({ prompt: 'branch prompt', assistantText: 'authoritative ws body' }), 6, true),
    });
    controller.flushFrames();
    await vi.waitFor(() => {
      const branchState = controller.getAgentState('branch-1');
      expect(branchState.refreshing).toBe(false);
      expect(branchState.blocks).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'assistant', text: 'authoritative ws body' })]),
      );
    });
    expect(fixture.controls.updateTranscriptCursor).toHaveBeenCalledWith('branch-1', { seq: 6, epoch: 'epoch-canonical' });
  } finally {
    controller.close();
  }
});

it('cancels and ignores stale in-flight HTTP first-screen pages once a deferred WS reset arrives (16-item slice and active typing)', async () => {
  for (const scenario of ['large-reset-16-items', 'active-typing-after-ready'] as const) {
    const fixture = bootstrapViewFixture();
    const olderTurn = userTurnSnapshot({ prompt: 'branch prompt', assistantText: 'older-http' }).items[0]!;
    let resolvePage!: (value: Awaited<ReturnType<SessionViewChannel['transcriptPage']>>) => void;
    let capturedSignal: AbortSignal | undefined;
    let pageRequested = false;

    vi.mocked(fixture.channel.transcriptPage).mockImplementation((_sessionId, _input, options) => {
      pageRequested = true;
      capturedSignal = options?.signal;
      return new Promise((resolve) => {
        resolvePage = resolve;
      });
    });

    resetInteractiveInputActive();
    const controller = new SessionController({} as KikiClient, fixture.view, 'session_test');
    const opening = controller.open();
    fixture.send({
      type: 'transcript',
      generation: 1,
      event: resetEvent('main', userTurnSnapshot({ prompt: 'main', assistantText: 'main reply' }), 2, true),
    });
    fixture.send({ type: 'snapshot', generation: 1, snapshot: snapshot() });
    await opening;

    try {
      controller.retainAgentView('branch-view', 'branch-1', 'delta');
      controller.setFocusedAgent('branch-1');
      await vi.waitFor(() => expect(pageRequested).toBe(true));

      const baseSnap = userTurnSnapshot({ prompt: 'branch prompt', assistantText: 'ws-6', streaming: true });
      const olderBaseTurn = userTurnSnapshot({ prompt: 'older prompt', assistantText: 'older body' }).items[0]!;
      const wsSnapshot: AgentTranscriptSnapshot = scenario === 'large-reset-16-items'
        ? {
            ...baseSnap,
            items: [
              ...Array.from({ length: 15 }, (_, index) => ({
                ...olderBaseTurn,
                turnId: `t-older-${index}`,
              })),
              ...baseSnap.items,
            ],
          }
        : baseSnap;

      if (scenario === 'active-typing-after-ready') {
        markInteractiveInputActive(160);
      }

      fixture.send({
        type: 'transcript',
        generation: 1,
        event: resetEvent('branch-1', wsSnapshot, 6, true),
      });
      fixture.send({
        type: 'transcript',
        generation: 1,
        event: opsEvent('branch-1', appendOps(4, '+delta-7'), 7),
      });

      // Authoritative WS reset must abort the in-flight HTTP first-screen seed immediately.
      expect(capturedSignal?.aborted).toBe(true);

      if (scenario === 'active-typing-after-ready') {
        fixture.send({
          type: 'ready',
          generation: 1,
          currentSessionCursor: { seq: 10, epoch: 'epoch-1' },
          reconnected: false,
        });
        await new Promise((resolve) => setTimeout(resolve, 35));
      }

      // Stale HTTP page resolves late anyway (simulating transport ignoring abort).
      resolvePage({
        session_id: 'session_test',
        agent_id: 'branch-1',
        items: [olderTurn],
        has_more: false,
        tasks: [],
        interactions: [],
        attachments: [],
        todos: [],
        prompts: [],
        meta: {},
        agents: [],
        pending_interactions: [],
        cursor: { seq: 5, epoch: 'epoch-canonical' },
        coverage: { kind: 'full', hasMoreOlder: false },
      });
      await Promise.resolve();
      await Promise.resolve();

      resetInteractiveInputActive();
      controller.flushFrames();

      const branchState = controller.getAgentState('branch-1');
      const assistantTexts = branchState.blocks
        .filter((block): block is Extract<Block, { kind: 'assistant' }> => block.kind === 'assistant')
        .map((block) => block.text);
      expect(assistantTexts.at(-1)).toBe('ws-6+delta-7');
      expect(assistantTexts).not.toContain('older-http');
      const branchCursors = vi.mocked(fixture.controls.updateTranscriptCursor).mock.calls
        .filter(([agentId]) => agentId === 'branch-1')
        .map(([, cursor]) => cursor?.seq);
      expect(branchCursors).toEqual([6, 7]);
    } finally {
      resetInteractiveInputActive();
      controller.close();
    }
  }
});

it('polls durable restoring admission on a cold-opened session, adopts the user message, and resyncs into live streaming', async () => {
  vi.useFakeTimers();
  const fixture = bootstrapViewFixture();
  const coldShell = {
    ...snapshot(),
    epoch: 'cold:session_test',
    as_of_seq: 0,
  };
  let snapshotReads = 0;
  vi.mocked(fixture.channel.snapshot).mockImplementation(async () => {
    snapshotReads += 1;
    return snapshot();
  });
  const submitPrompt = vi.fn(async () => ({
    prompt_id: 'cold-p1',
    user_message_id: 'cold-p1',
    status: 'queued' as const,
    admission: 'restoring' as const,
    content: [{ type: 'text' as const, text: 'wake up cold session' }],
    created_at: '2026-01-01T00:00:00.000Z',
  }));
  const getDurableIngress = vi.fn(async () => ({
    prompt_id: 'cold-p1',
    user_message_id: 'cold-p1',
    status: 'running' as const,
    admission: 'admitted' as const,
    content: [{ type: 'text' as const, text: 'wake up cold session' }],
    created_at: '2026-01-01T00:00:00.000Z',
  }));
  const transport = {
    submitPrompt,
    getDurableIngress,
  } as unknown as KikiClient;

  const controller = new SessionController(transport, fixture.view, 'session_test', { persistenceHint: 'saved' });
  const opening = controller.open();
  fixture.send({
    type: 'transcript',
    generation: 1,
    event: {
      ...resetEvent('main', userTurnSnapshot(), 0),
      cursor: { seq: 0, epoch: 'cold:session_test:main' },
    },
  });
  fixture.send({ type: 'snapshot', generation: 1, snapshot: coldShell });
  await opening;

  try {
    expect(controller.getState().cursor.epoch).toBe('cold:session_test');
    const result = await controller.sendPrompt({ promptId: 'cold-p1', text: 'wake up cold session' });
    expect(result.admission).toBe('restoring');

    await vi.advanceTimersByTimeAsync(500);
    expect(getDurableIngress).toHaveBeenCalledWith('session_test', 'cold-p1', 'main');
    expect(controller.getState().blocks).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'user', promptId: 'cold-p1', text: 'wake up cold session' })]),
    );
    expect(snapshotReads).toBeGreaterThanOrEqual(1);
  } finally {
    controller.close();
    vi.useRealTimers();
  }
});

it('reuses the already-fetched snapshot when refreshShell detects an epoch mismatch on resume', async () => {
  const { controller, client } = await openController();
  try {
    expect(client.snapshot).toHaveBeenCalledTimes(1);
    controller.suspend();
    client.snapshot.mockClear();
    client.snapshot.mockResolvedValueOnce(snapshot({ epoch: 'epoch-2', as_of_seq: 25 }));
    await controller.resume();
    expect(client.snapshot).toHaveBeenCalledTimes(1);
    expect(controller.getState().cursor).toEqual({ seq: 25, epoch: 'epoch-2' });
  } finally {
    controller.close();
  }
});

describe('40933 SESSION_LOCKED / storage.locked stop-polling regression', () => {
  it('stops automatic resync retries and nudges for 60s on 40933 and recovers on explicit manual retry', async () => {
    vi.useFakeTimers();
    const lockedError = new ApiError({
      code: API_CODES.SESSION_LOCKED,
      msg: 'Storage is locked by another process (pid 4242)',
      data: null,
      reason: 'storage.locked',
    });
    expect(isSessionLockedError(lockedError)).toBe(true);
    expect(isSessionLockedError(new Error('Storage is locked by another process (code 40933)'))).toBe(true);

    let locked = true;
    const client = {
      snapshot: vi.fn(async () => {
        if (locked) throw lockedError;
        return snapshot({ epoch: 'epoch-recovered', as_of_seq: 12 });
      }),
    };
    const controller = new SessionController(
      client as unknown as KikiClient,
      fakeView(client, {}),
      'session_locked_test',
    );
    try {
      await controller.open();
      expect(client.snapshot).toHaveBeenCalledTimes(1);
      expect(controller.getState().loaded).toBe(false);
      expect(controller.getState().loadError).toContain('40933');
      expect(controller.getState().resyncFailed).toBe(true);
      expect(controller.getState().resyncError).toMatchObject({
        code: API_CODES.SESSION_LOCKED,
        retryable: false,
      });

      // Repeated focus/online nudges and 60s of wall clock must not poll the server.
      for (let sec = 0; sec < 60; sec += 1) {
        controller.nudge();
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(client.snapshot).toHaveBeenCalledTimes(1);

      // Even a wrapped Error without ApiError prototype during resync must not trigger backoff retries.
      client.snapshot.mockRejectedValueOnce(new Error('storage.locked: held by another process'));
      await controller.resync();
      expect(client.snapshot).toHaveBeenCalledTimes(2);
      expect(controller.getState().resyncError).toMatchObject({
        code: API_CODES.SESSION_LOCKED,
        retryable: false,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.snapshot).toHaveBeenCalledTimes(2);

      // Once the other process releases the lock, explicit manual retry recovers cleanly.
      locked = false;
      await controller.retryOpen();
      expect(client.snapshot).toHaveBeenCalledTimes(3);
      expect(controller.getState().loaded).toBe(true);
      expect(controller.getState().loadError).toBeUndefined();
      expect(controller.getState().resyncFailed).toBe(false);
      expect(controller.getState().resyncError).toBeUndefined();
      expect(controller.getState().cursor).toEqual({ seq: 12, epoch: 'epoch-recovered' });
    } finally {
      controller.close();
      vi.useRealTimers();
    }
  });

  it('halts 500ms durable-steer polling and WS protocolError lock loops on storage.locked', async () => {
    vi.useFakeTimers();
    const fixture = bootstrapViewFixture();
    const lockedError = new ApiError({
      code: API_CODES.SESSION_LOCKED,
      msg: 'Storage is locked by another process',
      data: null,
      reason: 'storage.locked',
    });
    const submitPrompt = vi.fn(async () => ({
      prompt_id: 'locked-p1',
      user_message_id: 'locked-p1',
      status: 'queued' as const,
      admission: 'restoring' as const,
      content: [{ type: 'text' as const, text: 'hello' }],
      created_at: '2026-01-01T00:00:00.000Z',
    }));
    const getDurableIngress = vi.fn(async () => {
      throw lockedError;
    });
    const transport = { submitPrompt, getDurableIngress } as unknown as KikiClient;
    const controller = new SessionController(transport, fixture.view, 'session_test', { persistenceHint: 'saved' });
    const opening = controller.open();
    fixture.send({ type: 'snapshot', generation: 1, snapshot: snapshot() });
    await opening;
    try {
      await controller.sendPrompt({ promptId: 'locked-p1', text: 'hello' });
      await vi.advanceTimersByTimeAsync(500);
      expect(getDurableIngress).toHaveBeenCalledTimes(1);
      expect(controller.getState().resyncError).toMatchObject({
        code: API_CODES.SESSION_LOCKED,
        retryable: false,
      });

      // Advance 60s: durable steer poll must stay completely stopped.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getDurableIngress).toHaveBeenCalledTimes(1);

      // Explicit manual resync recovers once snapshot succeeds.
      vi.mocked(fixture.channel.snapshot).mockResolvedValueOnce(snapshot({ epoch: 'epoch-after-lock', as_of_seq: 9 }));
      await controller.resync();
      expect(controller.getState().resyncFailed).toBe(false);
      expect(controller.getState().resyncError).toBeUndefined();

      // WS view_error carrying the production session owner-lock message (without wire code) also maps to SESSION_LOCKED without auto-retry.
      fixture.send({
        type: 'protocolError',
        generation: 2,
        recoverable: false,
        detail: 'Session "session_test" is active in another process (pid 999, started 2026-12-05T00:00:00.000Z, lock /tmp/session.lock); retry with --wait-for-session <seconds>',
      });
      expect(controller.getState().resyncError).toMatchObject({
        code: API_CODES.SESSION_LOCKED,
        retryable: false,
      });
      const snapshotCallsAfterProtocolError = vi.mocked(fixture.channel.snapshot).mock.calls.length;
      controller.nudge();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.mocked(fixture.channel.snapshot).mock.calls.length).toBe(snapshotCallsAfterProtocolError);
    } finally {
      controller.close();
      vi.useRealTimers();
    }
  });
});

