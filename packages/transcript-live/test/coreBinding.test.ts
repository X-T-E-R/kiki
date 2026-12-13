import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  IAgentActivityView,
  IAgentLifecycleService,
  IAgentLoopService,
  IAgentPermissionModeService,
  IAgentPromptService,
  IAgentProfileService,
  IAgentTaskService,
  IAgentToolRegistryService,
  IEventBus,
  ISessionDispatchService,
  ISessionIndex,
  ISessionInteractionService,
  ISessionMetadata,
  ISessionLifecycleService,
  ISessionManager,
  IWorkspaceInstanceManager,
  LifecycleScope,
  SessionInteractionService,
  StateRegistry,
  type AgentMeta,
  type Event2,
  type ISessionScopeHandle,
  type ISessionStateService,
  type Scope,
} from '@kiki/agent-core-v2';
import { projectAgentTranscriptView } from '@kiki/session-core/session/transcript/project';
import { createViewState } from '@kiki/session-core/session/transcript/types';
import { retainedAttachmentsFromContent, buildPromptContent } from '@kiki/session-core/composer/attachments';
import { projectPromptContentParts } from '../src/promptProjection';
import { MessageStepRequest } from '@kiki/agent-core-v2/agent/loop/stepRequest';
import { ExternalTurnRecorder } from '@kiki/agent-core-v2/agent/execution/externalTurnRecorder';
import { IAgentContextMemoryService, IAgentStateService, IAgentUsageService, IEventDispatcher, IWireService } from '@kiki/agent-core-v2';
import { ToolsUpdateStore, todoKey } from '@kiki/agent-core-v2/session/todo/todoOps';
import type { AgentExecutorAgentContext } from '@kiki/agent-core-v2/app/agentExecutor/agentExecutor';
import { mapAcpSessionNotification } from '../../acp-client/src/events';
import { mapCodexNotification } from '../../codex-client/src/events';
import { DisposableStore } from '@kiki/agent-core-v2/_base/di/lifecycle';
import { createServices } from '@kiki/agent-core-v2/_base/di/test';
import { IAgentBlobService } from '@kiki/agent-core-v2/agent/blob/agentBlobService';
import { PromptOutcomeCommitted } from '@kiki/agent-core-v2/agent/prompt/promptReplay';
import { FullCompactionBegin, FullCompactionCancel, FullCompactionComplete } from '@kiki/agent-core-v2/agent/fullCompaction/compactionOps';
import { ContextApplyCompaction } from '@kiki/agent-core-v2/agent/contextMemory/contextEvents';
import { TurnStepCompleted } from '@kiki/agent-core-v2/agent/loop/turnEvents';
import { TurnStepRetrying } from '@kiki/agent-core-v2/agent/stepRetry/stepRetryService';
import { TurnEnded, TurnPrompt } from '@kiki/agent-core-v2/agent/loop/turnOps';
import { EventBusService } from '@kiki/agent-core-v2/app/event/eventBusService';
import { EventDispatcherService } from '@kiki/agent-core-v2/state/eventDispatcherService';
import { eventSchema } from '@kiki/protocol';
import { registerStateServices } from '../../agent-core-v2/test/state/stubs';
import { stubWire } from '../../agent-core-v2/test/agent/loop/stubs';
import {
  AgentTranscript,
  TranscriptFactReducer,
  TranscriptStore,
  TranscriptWireAdapter,
  type AgentTranscriptSnapshot,
  type AppendOp,
  type FrameUpsertOp,
  type InteractionUpsertOp,
  type TranscriptFrame,
  type TranscriptOperation,
  type TranscriptTask,
  type TranscriptTurn,
  type TranscriptWireRecord,
  type TranscriptChangeEvent,
} from '@kiki/transcript';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  AgentTranscriptLiveAdapter,
  bindSessionTranscript,
  descriptorFromMeta,
  type LiveAdapterBusEvent,
} from '../src';

function ev(payload: Record<string, unknown>): LiveAdapterBusEvent {
  return payload as unknown as LiveAdapterBusEvent;
}

class TestSessionStateService extends StateRegistry implements ISessionStateService {
  declare readonly _serviceBrand: undefined;
}

function turnOps(turnId: string, items: ReturnType<AgentTranscript['getItems']>): TranscriptTurn {
  const turn = items.find(
    (item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === turnId,
  );
  if (turn === undefined) throw new Error(`turn ${turnId} not found`);
  return turn;
}

function normalizedBlocks(
  snapshot: AgentTranscriptSnapshot,
): ReadonlyArray<Record<string, unknown>> {
  const blocks = projectAgentTranscriptView(
    createViewState('session_test'),
    'main',
    snapshot,
  ).blocks;
  return JSON.parse(
    JSON.stringify(blocks, (key, value) =>
      key === 'createdAt' || key === 'startedAt' || key === 'endedAt' ? undefined : value,
    ),
  ) as ReadonlyArray<Record<string, unknown>>;
}

describe('descriptor birth', () => {
  it('projects immutable metadata birth and leaves legacy and absent metadata unknown', () => {
    expect(descriptorFromMeta('child', { createdAt: 1000 }).createdAt).toBe(new Date(1000).toISOString());
    expect(descriptorFromMeta('legacy', { completedAt: 2000 }).createdAt).toBeUndefined();
    expect(descriptorFromMeta('agent-999', undefined).createdAt).toBeUndefined();
  });
});

describe('bindSessionTranscript', () => {
  it('shows the retry on the running step and clears it on completion', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('step-retry');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    const transcript = store.ensureAgent('main');
    const retry = {
      failedAttempt: 1, nextAttempt: 2, maxAttempts: 3, delayMs: 2000,
      errorName: 'ProviderRateLimitError', errorMessage: '429 too many requests', statusCode: 429,
    };
    main.bus.emit(new TurnPrompt({ turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'start' }], origin: { kind: 'user' } }));
    main.bus.emit(new TurnStepRetrying({ turnId: 1, step: 1, ...retry }));
    expect(transcript.getTurn('t1')?.steps[0]).toMatchObject({ state: 'running', retry });
    main.bus.emit(new TurnStepCompleted({ turnId: 1, step: 1 }));
    const step = transcript.getTurn('t1')?.steps[0];
    expect(step?.state).toBe('completed');
    expect(step?.retry).toBeUndefined();
    await binding.dispose();
  });

  it('hydrates running compaction from the durable checkpoint and completes the same row without live duplicates', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('compaction-session');
    const transcript = store.ensureAgent('main');
    const adapter = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(transcript);
    const begin = { type: 'full_compaction.begin', source: 'auto', time: 1000 };
    reducer.apply(adapter.add(begin));
    const state = JSON.parse(JSON.stringify({ adapter: adapter.checkpoint(), acceptedDurableFacts: reducer.checkpoint() }));
    reducer.apply(adapter.finish());
    expect(transcript.getItems()[0]).toMatchObject({ payload: { phase: 'interrupted' } });
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents), undefined, undefined, true);
    binding.finishReplay('main', state);
    expect(transcript.getItems()[0]).toMatchObject({ payload: { phase: 'running' } });
    main.bus.emit({ type: 'compaction.started', trigger: 'auto', phase: 'running', time: 1000 } as unknown as Event2<any>);
    main.bus.emit({ type: 'compaction.blocked', time: 1500 } as unknown as Event2<any>);
    main.bus.emit({ type: 'context.apply_compaction', strategy: 'summarize', summary: 'committed summary', time: 2000 } as unknown as Event2<any>);
    main.bus.emit({ type: 'full_compaction.complete', time: 2001 } as unknown as Event2<any>);
    main.bus.emit({ type: 'compaction.completed', result: { summary: 'committed summary' }, time: 2002 } as unknown as Event2<any>);
    expect(transcript.getItems()).toHaveLength(1);
    expect(transcript.getItems()[0]).toMatchObject({ markerId: 'wire:v2:compaction:t1000', payload: { phase: 'completed', summary: 'committed summary' } });
    expect(projectAgentTranscriptView(createViewState('compaction-session'), 'main', transcript.snapshot()).blocks).toEqual([
      expect.objectContaining({ compactionPhase: 'completed', i18n: { key: 'transcript.marker.compactionSummarize' } }),
    ]);
    await binding.dispose();
  });

  it('projects live Event2 compaction instances with wire-identical markerId and deduplicates buffered replay records', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('live-compaction-parity');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    const beginEvent = new FullCompactionBegin({ source: 'auto' }, 10_000);
    const applyEvent = new ContextApplyCompaction(
      { strategy: 'summarize', summary: 'live summary', compactedCount: 3, tokensBefore: 1000, tokensAfter: 200 },
      11_000,
    );
    const completeEvent = new FullCompactionComplete({}, 11_001);

    main.bus.emit(beginEvent);
    const transcript = store.getAgent('main')!;
    expect(transcript.getItems()).toEqual([
      expect.objectContaining({
        kind: 'marker',
        marker: 'compaction',
        markerId: 'wire:v2:compaction:t10000',
        payload: expect.objectContaining({ phase: 'running', source: 'auto' }),
      }),
    ]);

    const wireAdapter = new TranscriptWireAdapter('main');
    const wireDraft = new AgentTranscript('main');
    const wireReducer = new TranscriptFactReducer(wireDraft);
    wireReducer.apply(wireAdapter.add(beginEvent.serialize()));
    expect(wireDraft.getItems()[0]).toEqual(transcript.getItems()[0]);

    main.bus.emit(applyEvent);
    main.bus.emit(completeEvent);
    expect(transcript.getItems()).toHaveLength(1);
    expect(transcript.getItems()[0]).toMatchObject({
      markerId: 'wire:v2:compaction:t10000',
      payload: { phase: 'completed', summary: 'live summary', source: 'auto' },
    });

    const replayStore = new TranscriptStore('buffered-compaction-dedup');
    const replayTranscript = replayStore.ensureAgent('main');
    const replayAdapter = new TranscriptWireAdapter('main');
    const replayReducer = new TranscriptFactReducer(replayTranscript);
    replayReducer.apply(replayAdapter.add(beginEvent.serialize()));
    replayReducer.apply(replayAdapter.add(applyEvent.serialize()));
    const replayState = JSON.parse(JSON.stringify({
      adapter: replayAdapter.checkpoint(),
      acceptedDurableFacts: replayReducer.checkpoint(),
    }));
    const agents2 = new FakeAgents();
    const main2 = agents2.add('main');
    const binding2 = bindSessionTranscript(
      replayStore,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents2),
      undefined,
      undefined,
      true,
    );
    main2.bus.emit(beginEvent);
    main2.bus.emit(applyEvent);
    main2.bus.emit(completeEvent);
    binding2.finishReplay('main', replayState);
    expect(replayTranscript.getItems()).toHaveLength(1);
    expect(replayTranscript.getItems()[0]).toMatchObject({
      markerId: 'wire:v2:compaction:t10000',
      payload: { phase: 'completed', summary: 'live summary', source: 'auto' },
    });

    const cancelBegin = new FullCompactionBegin({ source: 'manual' }, 20_000);
    const cancelEvent = new FullCompactionCancel({ reason: 'user aborted' }, 21_000);
    main.bus.emit(cancelBegin);
    main.bus.emit(cancelEvent);
    expect(transcript.getItems()).toHaveLength(2);
    expect(transcript.getItems()[1]).toMatchObject({
      markerId: 'wire:v2:compaction:t20000',
      payload: { phase: 'failed', reason: 'user aborted' },
    });

    await binding2.dispose();
    await binding.dispose();
  });

  it('preserves TurnEnded interruptReason cancellation classification on live Event2 instances', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('turn-ended-interrupt-reason');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    main.bus.emit(new TurnPrompt({ turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'first' }], origin: { kind: 'user' } }, 1000));
    main.bus.emit(new TurnEnded({ turnId: 0, reason: 'cancelled', interruptReason: 'user_cancelled' }, 1100));
    main.bus.emit(new TurnPrompt({ turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'second' }], origin: { kind: 'user' } }, 2000));
    main.bus.emit(new TurnEnded({ turnId: 1, reason: 'cancelled', interruptReason: 'aborted' }, 2100));

    const transcript = store.getAgent('main')!;
    expect(transcript.getTurn('t0')).toMatchObject({ state: 'cancelled', cancellation: 'user' });
    expect(transcript.getTurn('t1')).toMatchObject({ state: 'cancelled', cancellation: 'aborted' });
    await binding.dispose();
  });

  class FakeBus {
    private readonly handlers = new Set<(event: Event2<any>) => void>();
    subscribe(cb: (event: Event2<any>) => void): { dispose: () => void } {
      this.handlers.add(cb);
      return { dispose: () => this.handlers.delete(cb) };
    }
    emit(event: Event2<any>): void {
      for (const cb of this.handlers) cb(event);
    }
  }

  interface FakeAgentHandle {
    readonly id: string;
    readonly bus: FakeBus;
    readonly accessor: { get: (token: unknown) => unknown };
  }

  class FakeAgents {
    private readonly handles = new Map<string, FakeAgentHandle>();
    private readonly createHandlers = new Set<(handle: FakeAgentHandle) => void>();
    private readonly disposeHandlers = new Set<(agentId: string) => void>();
    list(): FakeAgentHandle[] {
      return [...this.handles.values()];
    }
    get(id: string): FakeAgentHandle | undefined {
      return this.handles.get(id);
    }
    onDidCreate(cb: (handle: FakeAgentHandle) => void): { dispose: () => void } {
      this.createHandlers.add(cb);
      return { dispose: () => this.createHandlers.delete(cb) };
    }
    onDidDispose(cb: (agentId: string) => void): { dispose: () => void } {
      this.disposeHandlers.add(cb);
      return { dispose: () => this.disposeHandlers.delete(cb) };
    }
    add(id: string, opts?: { profileStatus?: () => Record<string, unknown>; loopStatus?: unknown; tasks?: readonly unknown[]; prompts?: { active?: unknown; pending?: readonly unknown[]; hold?: unknown } }): FakeAgentHandle {
      const bus = new FakeBus();
      const handle: FakeAgentHandle = {
        id,
        bus,
        accessor: {
          get: (token: unknown) => {
            if (token === IEventBus) return bus;
            if (token === IAgentProfileService && opts?.profileStatus !== undefined) return {
              republishStatus: () => bus.emit({ type: 'agent.status.updated', ...opts.profileStatus!() } as unknown as Event2<any>),
            };
            if (token === IAgentLoopService) {
              return { status: () => opts?.loopStatus ?? { state: 'idle' } };
            }
            if (token === IAgentActivityView) {
              const status = opts?.loopStatus as
                | { state?: unknown; activeTurnId?: unknown }
                | undefined;
              const turnId =
                status?.state === 'running' && typeof status.activeTurnId === 'number'
                  ? status.activeTurnId
                  : undefined;
              return { state: () => ({ turn: turnId === undefined ? undefined : { turnId, step: 1 } }) };
            }
            if (token === IAgentTaskService) {
              return { list: () => opts?.tasks ?? [] };
            }
            if (token === IAgentPromptService) {
              return {
                list: () => ({
                  active: opts?.prompts?.active,
                  pending: opts?.prompts?.pending ?? [],
                  hold: opts?.prompts?.hold,
                }),
              };
            }
            return undefined;
          },
        },
      };
      this.handles.set(id, handle);
      for (const cb of this.createHandlers) cb(handle);
      return handle;
    }
    remove(id: string): void {
      this.handles.delete(id);
      for (const cb of this.disposeHandlers) cb(id);
    }
  }

  function fakeSession(
    interactions: SessionInteractionService,
    agents?: FakeAgents,
    metaAgents: Readonly<Record<string, AgentMeta>> = {},
  ): ISessionScopeHandle {
    return {
      accessor: {
        get: (token: unknown) => {
          if (token === IAgentLifecycleService) {
            return (
              agents ?? {
                list: () => [],
                onDidCreate: () => ({ dispose: () => undefined }),
                onDidDispose: () => ({ dispose: () => undefined }),
              }
            );
          }
          if (token === ISessionInteractionService) return interactions;
          if (token === ISessionMetadata) return { read: async () => ({ agents: metaAgents }), peekAgent: (id: string) => metaAgents[id] };
          return undefined;
        },
      },
    } as unknown as ISessionScopeHandle;
  }

  it.each([false, true])('seeds current model metadata after attach/replay=%s and clears unknown limits per agent', async (replay) => {
    const agents = new FakeAgents();
    let window = 131_072;
    const main = agents.add('main', { profileStatus: () => ({ model: 'fixture', maxContextTokens: window }) });
    const child = agents.add('child', { profileStatus: () => ({ model: 'child-model', maxContextTokens: 64_000 }) });
    const store = new TranscriptStore('session_limits');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents), undefined, undefined, replay);
    onTestFinished(() => binding.dispose());
    if (replay) {
      store.ensureAgent('main').apply([{ op: 'meta.merge', meta: { agent: { model: 'old', maxContextTokens: 32_000 } } }]);
      window = 262_144;
      binding.finishReplay('main');
      binding.finishReplay('child');
    }
    expect(store.getAgent('main')?.getMeta().agent).toMatchObject({ model: 'fixture', maxContextTokens: window });
    expect(store.getAgent('child')?.getMeta().agent).toMatchObject({ model: 'child-model', maxContextTokens: 64_000 });
    main.bus.emit({ type: 'agent.status.updated', model: 'fixture', maxContextTokens: 300_000 } as unknown as Event2<any>);
    expect(store.getAgent('main')?.getMeta().agent?.maxContextTokens).toBe(300_000);
    child.bus.emit({ type: 'agent.status.updated', model: 'unknown', maxContextTokens: 0 } as unknown as Event2<any>);
    expect(store.getAgent('child')?.getMeta().agent).toMatchObject({ model: 'unknown', maxContextTokens: 0 });
    main.bus.emit({ type: 'agent.status.updated', usage: {} } as unknown as Event2<any>);
    expect(store.getAgent('main')?.getMeta().agent?.maxContextTokens).toBe(300_000);
  });

  it.each(['main', 'child'])('preserves %s cold-seeded notes on the first live items-only update (NP-LIVE-FOLD)', (agentId) => {
    const agents = new FakeAgents();
    const selected = agents.add(agentId);
    const otherId = agentId === 'main' ? 'child' : 'main';
    agents.add(otherId);
    const store = new TranscriptStore('session_notes');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents), undefined, undefined, true);
    onTestFinished(() => binding.dispose());
    const cold = new AgentTranscript(agentId);
    const reducer = new TranscriptFactReducer(cold);
    const adapter = new TranscriptWireAdapter(agentId);
    const notes = { goal: 'Cold saved goal', next: 'Continue after attach' };
    const notesMeta = { rev: 4, hash: 'notes-four', writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 };
    for (const record of [
      { type: 'tools.update_store', key: 'todo_notes', value: { notes, notesMeta }, time: 1000 },
      { type: 'tools.update_store', key: 'todo', value: [{ title: 'Cold task', status: 'pending' }], time: 1001 },
    ]) reducer.apply(adapter.add(record));
    const items = [{ title: 'Live task', status: 'in_progress' }];
    selected.bus.emit({ type: 'tools.update_store', key: 'todo', value: items, time: 1002 } as unknown as Event2);
    const transcript = store.ensureAgent(agentId);
    transcript.apply(cold.snapshot().todos.map((todo) => ({ op: 'todo.upsert' as const, todo })));
    binding.finishReplay(agentId);
    expect(transcript.getTodo('todo')).toMatchObject({ items, notes, notesMeta });
    const projected = projectAgentTranscriptView(createViewState('session_notes'), agentId, transcript.snapshot());
    expect(projected).toMatchObject({ todos: items, todoNotes: notes, todoNotesMeta: notesMeta });
    expect(store.getAgent(otherId)?.getTodo('todo')).toBeUndefined();
    selected.bus.emit({ type: 'tools.update_store', key: 'todo_notes', value: { notes: 42 }, time: 1003 } as unknown as Event2);
    expect(transcript.getTodo('todo')).toMatchObject({ items, notes, notesMeta, notesStatus: { state: 'incompatible' } });
    const clearedMeta = { ...notesMeta, rev: 5, hash: 'cleared-five' };
    selected.bus.emit({ type: 'tools.update_store', key: 'todo_notes', value: { notesMeta: clearedMeta }, time: 1004 } as unknown as Event2);
    expect(transcript.getTodo('todo')).toMatchObject({ items, notesMeta: clearedMeta });
    expect(transcript.getTodo('todo')?.notes).toBeUndefined();
    expect(transcript.getTodo('todo')?.notesStatus).toBeUndefined();
    selected.bus.emit({ type: 'tools.update_store', key: 'todo', value: [], time: 1005 } as unknown as Event2);
    expect(transcript.getTodo('todo')).toMatchObject({ items: [], notesMeta: clearedMeta });
    expect(transcript.getTodo('todo')?.notes).toBeUndefined();
  });

  it.each(['main', 'child'])('keeps %s working notes authoritative through TodoList results and cold replay', (agentId) => {
    const agents = new FakeAgents();
    const selected = agents.add(agentId);
    const otherId = agentId === 'main' ? 'child' : 'main';
    agents.add(otherId);
    const store = new TranscriptStore('session_notes');
    const publications: TranscriptChangeEvent[] = [];
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents), undefined, (event) => publications.push(event));
    onTestFinished(() => binding.dispose());
    const records: TranscriptWireRecord[] = [];
    const emit = (record: TranscriptWireRecord) => {
      records.push(record);
      selected.bus.emit(record as unknown as Event2);
    };
    const notes = { goal: 'Keep the saved goal', evidence: 'Keep all evidence', next: 'Read the result' };
    const notesMeta = { rev: 4, hash: 'notes-four', writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 };
    const items = [{ title: 'Read the result', status: 'in_progress' }];
    emit({ type: 'turn.started', turnId: 1, origin: { kind: 'user' }, time: 1000 });
    emit({ type: 'turn.step.started', turnId: 1, step: 1, time: 1001 });
    emit({ type: 'tools.update_store', key: 'todo_notes', value: { notes, notesMeta }, time: 1002 });
    emit({ type: 'tools.update_store', key: 'todo', value: items, time: 1003 });
    const transcript = store.ensureAgent(agentId);
    const expected = transcript.getTodo('todo');
    emit({ type: 'tool.call.started', turnId: 1, toolCallId: 'todo-write', name: 'TodoList', args: { todos: items }, time: 1004 });
    const beforeResult = publications.length;
    emit({ type: 'tool.result', toolCallId: 'todo-write', output: 'updated', time: 1005 });
    expect(transcript.getTodo('todo')).toEqual(expected);
    expect(publications.slice(beforeResult).flatMap((event) => event.ops).some((op) => op.op === 'todo.upsert')).toBe(false);
    const projected = projectAgentTranscriptView(createViewState('session_notes'), agentId, transcript.snapshot());
    expect(projected.todoNotes).toEqual(notes);
    expect(projected.todoNotesMeta).toEqual(notesMeta);
    expect(projected.todos).toEqual(items);
    expect(store.getAgent(otherId)?.getTodo('todo')).toBeUndefined();

    const nextNotes = { ...notes, next: 'The revised next action' };
    const nextMeta = { ...notesMeta, rev: 5, hash: 'notes-five' };
    emit({ type: 'tool.call.started', turnId: 1, toolCallId: 'notes-and-todos', name: 'TodoList', args: { todos: [], notes: { next: nextNotes.next } }, time: 1006 });
    emit({ type: 'tools.update_store', key: 'todo_notes', value: { notes: nextNotes, notesMeta: nextMeta }, time: 1007 });
    emit({ type: 'tools.update_store', key: 'todo', value: [], time: 1008 });
    emit({ type: 'tool.result', toolCallId: 'notes-and-todos', output: 'updated', time: 1009 });
    expect(transcript.getTodo('todo')).toMatchObject({ items: [], notes: nextNotes, notesMeta: nextMeta });

    const partialNotes = { goal: nextNotes.goal, next: nextNotes.next };
    const partialMeta = { ...nextMeta, rev: 6, hash: 'notes-six' };
    emit({ type: 'tool.call.started', turnId: 1, toolCallId: 'notes-only', name: 'TodoList', args: { notes: { evidence: '' } }, time: 1010 });
    emit({ type: 'tools.update_store', key: 'todo_notes', value: { notes: partialNotes, notesMeta: partialMeta }, time: 1011 });
    emit({ type: 'tool.result', toolCallId: 'notes-only', output: 'updated', time: 1012 });
    expect(transcript.getTodo('todo')).toMatchObject({ items: [], notes: partialNotes, notesMeta: partialMeta });
    emit({ type: 'tool.call.started', turnId: 1, toolCallId: 'failed-write', name: 'TodoList', args: { todos: items, notes: null }, time: 1013 });
    emit({ type: 'tool.result', toolCallId: 'failed-write', output: 'invalid input', isError: true, time: 1014 });
    expect(transcript.getTodo('todo')).toMatchObject({ items: [], notes: partialNotes, notesMeta: partialMeta });

    const cold = new AgentTranscript(agentId);
    const reducer = new TranscriptFactReducer(cold);
    const adapter = new TranscriptWireAdapter(agentId);
    for (const record of records) reducer.apply(adapter.add(record));
    expect(transcript.getTodo('todo')).toEqual(cold.getTodo('todo'));

    const clearedMeta = { ...partialMeta, rev: 7, hash: 'notes-cleared' };
    emit({ type: 'tools.update_store', key: 'todo_notes', value: { notesMeta: clearedMeta }, time: 1015 });
    emit({ type: 'tool.call.started', turnId: 1, toolCallId: 'clear-result', name: 'TodoList', args: { todos: [], notes: null }, time: 1016 });
    emit({ type: 'tool.result', toolCallId: 'clear-result', output: 'cleared', time: 1017 });
    expect(transcript.getTodo('todo')).toMatchObject({ items: [], notesMeta: clearedMeta });
    expect(transcript.getTodo('todo')?.notes).toBeUndefined();
    for (const record of records.slice(-3)) reducer.apply(adapter.add(record));
    expect(transcript.getTodo('todo')).toEqual(cold.getTodo('todo'));
  });

  it('replays Grok source-shaped extensions through decoder, recorder, live binding, cold replay and view', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    onTestFinished(() => clock.mockRestore());
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('grok-session');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    onTestFinished(() => binding.dispose());
    const records: TranscriptWireRecord[] = [];
    const title = vi.fn(async () => undefined);
    const services = new Map<unknown, unknown>([
      [IEventDispatcher, { dispatch: async (event: Event2) => {
        if ((event.constructor as { durable?: boolean }).durable) records.push(event.serialize());
        main.bus.emit(event);
      } }],
      [IWireService, { flush: async () => undefined }],
      [IAgentUsageService, { record: () => undefined }],
      [ISessionMetadata, { setGeneratedTitleIfUncustomized: title }],
      [IAgentContextMemoryService, { appendLoopEvent: (event: unknown) => {
        const record = { type: 'context.append_loop_event', time: Date.now(), event };
        records.push(record);
        main.bus.emit(record as unknown as Event2);
      } }],
    ]);
    const recorder = new ExternalTurnRecorder({ id: 'main', accessor: { get: (token: unknown) => services.get(token) } } as AgentExecutorAgentContext,
      0, 'remote-1', { executorId: 'grok-acp', protocol: 'acp-v1', model: 'harness-default', resumeMode: 'new', profileDelivery: 'native' });
    await recorder.begin('Inspect project', { kind: 'user' });
    const send = async (update: unknown, method = '_x.ai/session_notification') => {
      await recorder.record(mapAcpSessionNotification({ sessionId: 'remote-1', update }, method).event);
    };
    await send({ sessionUpdate: 'session_summary_generated', session_summary: 'Inspect project' });
    await send({ sessionUpdate: 'tool_call_delta_chunk', tool_index: 0, tool_call_id: 'call-1', name: 'Shell' });
    await send({ sessionUpdate: 'tool_call_delta_chunk', tool_index: 0, arguments_delta: '{"command":"echo ' });
    expect(store.getAgent('main')?.getTurn('t0')?.steps[0]?.frames).toContainEqual(expect.objectContaining({ kind: 'tool', name: 'Shell', inputText: '{"command":"echo ' }));
    await send({ sessionUpdate: 'tool_call_delta_chunk', tool_index: 0, arguments_delta: 'ok"}' });
    await send({ sessionUpdate: 'response_completed', stop_reason: 'tool_use', usage: { output_tokens: 7 } });
    await send({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Shell', kind: 'execute', rawInput: { command: 'echo ok' } }, 'session/update');
    await send({ sessionUpdate: 'pending_interaction', tool_call_id: 'call-1', kind: 'permission' });
    expect(store.getAgent('main')?.getTurn('t0')?.steps[0]?.frames).toContainEqual(expect.objectContaining({ kind: 'tool', progress: { kind: 'status', text: 'Waiting for permission', customData: { interaction: 'pending', kind: 'permission' } } }));
    await send({ sessionUpdate: 'interaction_resolved', tool_call_id: 'call-1' });
    await send({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', rawOutput: 'ok' }, 'session/update');
    await send({ sessionUpdate: 'agent_message_chunk', messageId: 'message-1', content: { type: 'text', text: 'Actual answer' } }, 'session/update');
    await send({ sessionUpdate: 'turn_completed', prompt_id: 'prompt-1', stop_reason: 'end_turn', usage: { inputTokens: 6385531, outputTokens: 41393 }, elapsed_ms: 736488 });
    expect(store.getAgent('main')?.getTurn('t0')?.state).toBe('running');
    await send({ sessionUpdate: 'future_update', facts: { count: 1 }, token: 'YOUR_API_KEY' });
    await recorder.complete('end_turn');
    expect(title).toHaveBeenCalledWith('Inspect project');
    const cold = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(cold);
    const adapter = new TranscriptWireAdapter('main');
    for (const record of records) reducer.apply(adapter.add(record));
    reducer.apply(adapter.finish());
    const live = store.getAgent('main')!;
    expect(normalizedBlocks(live.snapshot())).toEqual(normalizedBlocks(cold.snapshot()));
    expect(live.getTurn('t0')?.steps.flatMap((step) => step.frames)).toContainEqual(expect.objectContaining({ kind: 'tool',
      state: 'done', inputText: '{"command":"echo ok"}', input: { command: 'echo ok' },
      output: expect.objectContaining({
        kind: 'external_tool_output', protocol: 'acp-v1', remoteSessionId: 'remote-1', remoteToolCallId: 'call-1',
        rawOutput: 'ok', text: 'ok', status: 'completed',
      }) }));
    const blocks = normalizedBlocks(live.snapshot());
    const notes = blocks.filter((block) => block['executor'] !== undefined);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ executor: { kind: 'unknown', updateType: 'future_update', method: '_x.ai/session_notification',
      payload: { update: { facts: { count: 1 }, token: '[REDACTED]' } } } });
    expect(JSON.stringify(blocks)).not.toContain('YOUR_API_KEY');
    expect(live.getTurn('t0')?.execution?.losses).not.toContain('tool_input_partial');
  });

  it('projects AGY and cross-engine external tool frames to the same unified cards across live updates and cold replay without duplicates', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    onTestFinished(() => clock.mockRestore());
    const agents = new FakeAgents();
    const main = agents.add('main');
    const sub = agents.add('sub');
    const store = new TranscriptStore('external-unified-session');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    onTestFinished(() => binding.dispose());
    const mainRecords: TranscriptWireRecord[] = [];
    const subRecords: TranscriptWireRecord[] = [];
    const makeServices = (bus: typeof main.bus, targetRecords: TranscriptWireRecord[]) => new Map<unknown, unknown>([
      [IEventDispatcher, { dispatch: async (event: Event2) => {
        if ((event.constructor as { durable?: boolean }).durable) targetRecords.push(event.serialize());
        bus.emit(event);
      } }],
      [IWireService, { flush: async () => undefined }],
      [IAgentUsageService, { record: () => undefined }],
      [ISessionMetadata, { setGeneratedTitleIfUncustomized: async () => undefined }],
      [IAgentContextMemoryService, { appendLoopEvent: (event: unknown) => {
        const record = { type: 'context.append_loop_event', time: Date.now(), event };
        targetRecords.push(record);
        bus.emit(record as unknown as Event2);
      } }],
    ]);
    const mainServices = makeServices(main.bus, mainRecords);
    const subServices = makeServices(sub.bus, subRecords);
    const agyRecorder = new ExternalTurnRecorder({ id: 'main', accessor: { get: (token: unknown) => mainServices.get(token) } } as AgentExecutorAgentContext,
      0, 'agy-conv-1', { executorId: 'agy-cli', protocol: 'acp-v1', model: 'harness-default', resumeMode: 'new', profileDelivery: 'native' });
    await agyRecorder.begin('Update project files with AGY', { kind: 'user' });
    const sendAcp = async (recorder: ExternalTurnRecorder, sessionId: string, update: unknown) => {
      await recorder.record(mapAcpSessionNotification({ sessionId, update }, 'session/update').event);
    };
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call', toolCallId: 'agy-1', title: 'read_file', name: 'read_file', kind: 'other', status: 'in_progress' });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call_update', toolCallId: 'agy-1', title: 'read_file', name: 'read_file', status: 'in_progress', rawInput: { Path: '/workspace/example/file.ts' } });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call_update', toolCallId: 'agy-1', title: 'read_file', name: 'read_file', status: 'completed', rawInput: { Path: '/workspace/example/file.ts' }, rawOutput: 'export const x = 1;\n', content: [{ type: 'content', content: { type: 'text', text: 'export const x = 1;\n' } }] });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call', toolCallId: 'agy-2', title: 'find_by_name', name: 'find_by_name', kind: 'other', status: 'in_progress', rawInput: { Pattern: '*.ts', SearchDirectory: '/workspace/example' } });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call_update', toolCallId: 'agy-2', title: 'find_by_name', name: 'find_by_name', status: 'completed', rawInput: { Pattern: '*.ts', SearchDirectory: '/workspace/example' }, rawOutput: '/workspace/example/file.ts\n', content: [{ type: 'content', content: { type: 'text', text: '/workspace/example/file.ts\n' } }] });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call', toolCallId: 'agy-3', title: 'replace_file_content', name: 'replace_file_content', kind: 'other', status: 'in_progress', rawInput: { TargetFile: '/workspace/example/file.ts', TargetContent: 'export const x = 1;', ReplacementContent: 'export const x = 2;' } });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call_update', toolCallId: 'agy-3', title: 'replace_file_content', name: 'replace_file_content', status: 'completed', rawOutput: 'modified', content: [{ type: 'content', content: { type: 'text', text: 'modified' } }] });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call', toolCallId: 'agy-4', title: 'run_command', name: 'run_command', kind: 'other', status: 'in_progress', rawInput: { CommandLine: 'pnpm test', Cwd: '/workspace/example' } });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call_update', toolCallId: 'agy-4', title: 'run_command', name: 'run_command', status: 'failed', rawOutput: 'exit 1', content: [{ type: 'content', content: { type: 'text', text: 'exit 1' } }] });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call', toolCallId: 'agy-5', title: 'vendor_widget', name: 'vendor_widget', kind: 'other', status: 'in_progress', rawInput: { widgetId: 42 } });
    await sendAcp(agyRecorder, 'agy-conv-1', { sessionUpdate: 'tool_call_update', toolCallId: 'agy-5', title: 'vendor_widget', name: 'vendor_widget', status: 'completed', rawInput: { widgetId: 42 }, rawOutput: { ok: true } });
    await agyRecorder.complete('end_turn');

    const codexRecorder = new ExternalTurnRecorder({ id: 'sub', accessor: { get: (token: unknown) => subServices.get(token) } } as AgentExecutorAgentContext,
      0, 'codex-thread-1', { executorId: 'codex-app-server', protocol: 'codex-app-server', model: 'harness-default', resumeMode: 'new', profileDelivery: 'native' });
    await codexRecorder.begin('Update project files with Codex and Claude ACP', { kind: 'user' });
    const sendCodex = async (method: string, payload: unknown) => {
      for (const event of mapCodexNotification(method, payload).events) {
        await codexRecorder.record(event);
      }
    };
    await sendAcp(codexRecorder, 'codex-thread-1', { sessionUpdate: 'tool_call', toolCallId: 'claude-read-1', title: 'Read', name: 'Read', kind: 'other', status: 'in_progress', rawInput: { file_path: '/workspace/example/file.ts' } });
    await sendAcp(codexRecorder, 'codex-thread-1', { sessionUpdate: 'tool_call_update', toolCallId: 'claude-read-1', title: 'Read', name: 'Read', status: 'completed', rawInput: { file_path: '/workspace/example/file.ts' }, rawOutput: 'export const x = 1;\n' });
    await sendCodex('item/started', { item: { id: 'codex-search-1', type: 'webSearch', status: 'in_progress', query: '*.ts' } });
    await sendCodex('item/completed', { item: { id: 'codex-search-1', type: 'webSearch', status: 'completed', query: '*.ts', result: '/workspace/example/file.ts' } });
    await sendCodex('item/started', { item: { id: 'codex-edit-1', type: 'fileChange', status: 'in_progress', changes: [{ path: '/workspace/example/file.ts', before: 'export const x = 1;', after: 'export const x = 2;' }] } });
    await sendCodex('item/completed', { item: { id: 'codex-edit-1', type: 'fileChange', status: 'completed', changes: [{ path: '/workspace/example/file.ts', before: 'export const x = 1;', after: 'export const x = 2;' }] } });
    await sendCodex('item/started', { item: { id: 'codex-cmd-1', type: 'commandExecution', status: 'in_progress', command: 'pnpm test', cwd: '/workspace/example' } });
    await sendCodex('item/completed', { item: { id: 'codex-cmd-1', type: 'commandExecution', status: 'failed', command: 'pnpm test', cwd: '/workspace/example', aggregatedOutput: 'exit 1' } });
    await codexRecorder.complete('end_turn');

    const replayCold = (agentId: string, wire: readonly TranscriptWireRecord[]) => {
      const cold = new AgentTranscript(agentId);
      const reducer = new TranscriptFactReducer(cold);
      const adapter = new TranscriptWireAdapter(agentId);
      for (const record of wire) reducer.apply(adapter.add(record));
      reducer.apply(adapter.finish());
      return cold;
    };
    const coldMain = replayCold('main', mainRecords);
    const coldSub = replayCold('sub', subRecords);
    const liveMain = store.getAgent('main')!;
    const liveSub = store.getAgent('sub')!;
    expect(normalizedBlocks(liveMain.snapshot())).toEqual(normalizedBlocks(coldMain.snapshot()));
    expect(normalizedBlocks(liveSub.snapshot())).toEqual(normalizedBlocks(coldSub.snapshot()));
    const agyTools = liveMain.getTurn('t0')?.steps.flatMap((step) => step.frames).filter((frame) => frame.kind === 'tool') ?? [];
    expect(agyTools.map((frame) => frame.toolCallId)).toEqual([
      'external:agy-conv-1:agy-1',
      'external:agy-conv-1:agy-2',
      'external:agy-conv-1:agy-3',
      'external:agy-conv-1:agy-4',
      'external:agy-conv-1:agy-5',
    ]);
    const otherTools = liveSub.getTurn('t0')?.steps.flatMap((step) => step.frames).filter((frame) => frame.kind === 'tool') ?? [];
    expect(otherTools.map((frame) => frame.toolCallId)).toEqual([
      'external:codex-thread-1:claude-read-1',
      'external:codex-thread-1:codex-search-1',
      'external:codex-thread-1:codex-edit-1',
      'external:codex-thread-1:codex-cmd-1',
    ]);
    expect(agyTools[0]?.display).toEqual({ kind: 'file_io', operation: 'read', path: '/workspace/example/file.ts' });
    expect(otherTools[0]?.display).toEqual(agyTools[0]?.display);
    expect(agyTools[1]?.display).toEqual({ kind: 'search', query: '*.ts', scope: '/workspace/example' });
    expect(otherTools[1]?.display).toEqual({ kind: 'search', query: '*.ts' });
    expect(agyTools[2]?.display).toEqual({ kind: 'file_io', operation: 'edit', path: '/workspace/example/file.ts', before: 'export const x = 1;', after: 'export const x = 2;' });
    expect(otherTools[2]?.display).toEqual(agyTools[2]?.display);
    expect(agyTools[3]?.display).toEqual({ kind: 'command', command: 'pnpm test', cwd: '/workspace/example' });
    expect(otherTools[3]?.display).toEqual(agyTools[3]?.display);
    expect(agyTools[4]).toMatchObject({
      state: 'done',
      display: { kind: 'generic', summary: 'vendor_widget' },
      input: { widgetId: 42 },
    });
  });

  it('refreshes the complete branch descriptor on lock and seal changes, including during replay', async () => {
    const agents = new FakeAgents();
    const branch = agents.add('side');
    const labels = { branch: 'true', branchInitiator: 'user', branchSeed: 'fresh', toolsLocked: 'false', branchSealed: 'false',
      branchBaseTurnId: '7', branchBaseMessageId: 'message-7', collaborationTaskName: 'alias' };
    const meta: AgentMeta = { type: 'main', labels, userLabel: 'Review', delegator: { kind: 'agent', agentId: 'parent' } };
    const store = new TranscriptStore('branch-session');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents, { side: meta }));
    onTestFinished(() => binding.dispose());
    const descriptor = () => store.agents().find(item => item.agentId === 'side');
    const expected = { name: 'alias', branchTitle: 'Review', isBranch: true, branchInitiator: 'user', branchSeed: 'fresh',
      branchBaseTurnId: 7, branchBaseMessageId: 'message-7', parentAgentId: 'parent', delegator: meta.delegator };
    await vi.waitFor(() => expect(descriptor()).toMatchObject(expected));
    binding.beginReplay('side');
    for (const locked of [true, false]) {
      labels.toolsLocked = String(locked);
      branch.bus.emit(ev({ type: 'agent.tool_lock_changed', locked }));
      expect(descriptor()).toMatchObject({ ...expected, toolsLocked: locked });
    }
    binding.finishReplay('side');
    for (const sealed of [true, false]) {
      labels.branchSealed = String(sealed);
      branch.bus.emit(ev({ type: 'agent.branch_sealed', sealed }));
      expect(descriptor()).toMatchObject({ ...expected, branchSealed: sealed || undefined });
    }
  });

  it('publishes birth for a newborn queued live child and preserves it when the same handle identity returns', async () => {
    const agents = new FakeAgents();
    const metadata = { child: { createdAt: 1000, type: 'sub' as const }, legacy: { type: 'sub' as const } };
    const store = new TranscriptStore('birth-session');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents, metadata));
    onTestFinished(() => binding.dispose());
    agents.add('child', { prompts: { pending: [{ id: 'queued', createdAt: new Date(2000).toISOString(), message: { content: [{ type: 'text', text: 'queued request' }] } }] } });
    agents.add('legacy');
    await vi.waitFor(() => expect(store.agents().find((agent) => agent.agentId === 'child')?.createdAt).toBe(new Date(1000).toISOString()));
    expect(store.agents().find((agent) => agent.agentId === 'legacy')?.createdAt).toBeUndefined();
    agents.remove('child');
    await vi.waitFor(() => expect(store.agents().find((agent) => agent.agentId === 'child')?.disposedAt).toBeDefined());
    agents.add('child');
    await vi.waitFor(() => expect(store.agents().find((agent) => agent.agentId === 'child')?.createdAt).toBe(new Date(1000).toISOString()));
  });

  it('hydrates a legacy compaction checkpoint without a recorded strategy and completes the same row', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('compaction-session');
    const transcript = store.ensureAgent('main');
    const adapter = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(transcript);
    const begin = { type: 'full_compaction.begin', source: 'auto', time: 1000 };
    reducer.apply(adapter.add(begin));
    const state = JSON.parse(JSON.stringify({ adapter: adapter.checkpoint(), acceptedDurableFacts: reducer.checkpoint() }));
    reducer.apply(adapter.finish());
    expect(transcript.getItems()[0]).toMatchObject({ payload: { phase: 'interrupted' } });
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents), undefined, undefined, true);
    binding.finishReplay('main', state);
    expect(transcript.getItems()[0]).toMatchObject({ payload: { phase: 'running' } });
    main.bus.emit({ type: 'compaction.started', trigger: 'auto', phase: 'running', time: 1000 } as unknown as Event2<any>);
    main.bus.emit({ type: 'compaction.blocked', time: 1500 } as unknown as Event2<any>);
    main.bus.emit({ type: 'context.apply_compaction', summary: 'committed summary', time: 2000 } as unknown as Event2<any>);
    main.bus.emit({ type: 'full_compaction.complete', time: 2001 } as unknown as Event2<any>);
    main.bus.emit({ type: 'compaction.completed', result: { summary: 'committed summary' }, time: 2002 } as unknown as Event2<any>);
    expect(transcript.getItems()).toHaveLength(1);
    expect(transcript.getItems()[0]).toMatchObject({ markerId: 'wire:v2:compaction:t1000', payload: { phase: 'completed', summary: 'committed summary' } });
    expect(projectAgentTranscriptView(createViewState('compaction-session'), 'main', transcript.snapshot()).blocks).toEqual([
      expect.objectContaining({ compactionPhase: 'completed', i18n: { key: 'transcript.marker.compaction' } }),
    ]);
    await binding.dispose();
  });

  it('clears backfilled conversation entities before live paging can resurrect them', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const transcript = store.ensureAgent('main');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    onTestFinished(() => binding.dispose());
    transcript.apply([
      { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'old', startedAt: new Date(1_000).toISOString() } },
      { op: 'marker.upsert', item: { kind: 'marker', markerId: 'message-delivery:old', marker: 'message.delivery', at: new Date(1_100).toISOString(), payload: { messageId: 'old', text: 'old delivery' } } },
      { op: 'marker.upsert', item: { kind: 'marker', markerId: 'keep-compaction', marker: 'compaction', at: new Date(1_200).toISOString() } },
    ]);
    main.bus.emit(ev({ type: 'context.clear', time: 2_000 }) as unknown as Event2<any>);
    expect(transcript.getItems().map((item) => item.kind === 'turn' ? item.turnId : item.kind === 'marker' ? item.markerId : item.refId)).toEqual(['keep-compaction', 'context.clear']);
    const paged = new AgentTranscript('main');
    paged.apply([{ op: 'reset', agentId: 'main', snapshot: { ...transcript.snapshot(), items: [] } }]);
    for (const item of transcript.getItems()) {
      if (item.kind === 'turn') paged.apply([{ op: 'turn.upsert', turn: item }]);
      else if (item.kind === 'marker') paged.apply([{ op: 'marker.upsert', item }]);
    }
    expect(paged.getItems().some((item) => item.kind === 'turn' || (item.kind === 'marker' && item.marker === 'message.delivery'))).toBe(false);
  });

  it('does not replay a backfill-consumed clear over later same-millisecond conversation facts', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents), undefined, undefined, true);
    onTestFinished(() => binding.dispose());
    const records: TranscriptWireRecord[] = [
      { type: 'turn.prompt', turnId: 0, promptId: 'old', input: [{ type: 'text', text: 'old' }], origin: { kind: 'user' }, time: 1_000 },
      { type: 'context.clear', time: 2_000 },
      { type: 'turn.prompt', turnId: 1, promptId: 'new', input: [{ type: 'text', text: 'new' }], origin: { kind: 'user' }, time: 2_000 },
    ];
    main.bus.emit(records[1] as unknown as Event2<any>);
    const cold = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(cold);
    const adapter = new TranscriptWireAdapter('main');
    for (const record of records) reducer.apply(adapter.add(record));
    const transcript = store.ensureAgent('main');
    transcript.apply([{ op: 'reset', agentId: 'main', snapshot: cold.snapshot() }]);
    binding.finishReplay('main', { adapter: adapter.checkpoint(), acceptedDurableFacts: reducer.checkpoint() });
    expect(transcript.getItems().filter((item) => item.kind === 'turn').map((turn) => turn.turnId)).toEqual(['t1']);
    const delivery = { type: 'context.append_message', message: { id: 'followup', role: 'user', content: [{ type: 'text', text: 'followup' }], origin: { kind: 'user' } }, delivery: { deliveryId: 'delivery-followup', messageId: 'followup', origin: 'user' }, time: 2_001 };
    main.bus.emit(delivery as unknown as Event2<any>);
    const delivered = turnOps('t1', transcript.getItems());
    expect(delivered.steps.flatMap((step) => step.frames).map((frame) => frame.frameId)).toContain('followup');
    main.bus.emit(ev({ type: 'context.undo', count: 1, time: 2_002 }) as unknown as Event2<any>);
    const undone = turnOps('t1', transcript.getItems());
    expect(undone.prompt).toBe('new');
    expect(undone.steps.flatMap((step) => step.frames).map((frame) => frame.frameId)).not.toContain('followup');
    main.bus.emit(ev({ type: 'context.clear', time: 3_000 }) as unknown as Event2<any>);
    expect(transcript.getItems().some((item) => item.kind === 'turn')).toBe(false);
  });

  it('preserves the original queued blob identity through live projection, reopening and attachment editing', () => {
    const content = [{ type: 'text' as const, text: 'original' }, { type: 'image_url' as const, imageUrl: { url: `blobref:main/${'a'.repeat(64)}` } }];
    const expected = [{ type: 'text', text: 'edited' }, { type: 'image', source: { kind: 'session_media', file_id: `blobref:main:${'a'.repeat(64)}` } }];
    const live = projectPromptContentParts(content);
    expect(buildPromptContent('edited', retainedAttachmentsFromContent(live))).toEqual(expected);
    const reopened = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(reopened);
    const adapter = new TranscriptWireAdapter('main');
    reducer.apply(adapter.add({ type: 'prompt.enqueued', promptId: 'same-prompt', userMessageId: 'same-prompt', revision: 0, message: { id: 'same-prompt', role: 'user', content, origin: { kind: 'user' } }, time: 1_000 }));
    const prompt = reopened.snapshot().prompts.find((entry) => entry.promptId === 'same-prompt');
    expect(prompt?.content).toEqual(live);
    expect(buildPromptContent('edited', retainedAttachmentsFromContent(prompt!.content as typeof live))).toEqual(expected);
    const malformed = projectPromptContentParts([{ type: 'image_url', imageUrl: { url: 'blobref:main/not-a-hash' } }]);
    expect(malformed.some((part) => part.type === 'image' && part.source.kind === 'session_media')).toBe(false);
  });

  it('keeps durable prompt ownership structurally identical across cold and live projection', async () => {
    const promptRecord = {
      type: 'turn.prompt',
      turnId: 0,
      promptId: 'prompt-1',
      revision: 3,
      lineage: { replacesMessageId: 'old-1' },
      input: [
        { type: 'text', text: '<skill>review</skill>' },
        { type: 'text', text: 'caller prompt' },
        { type: 'image_url', imageUrl: { id: 'file-1' } },
      ],
      origin: {
        kind: 'user',
        skillActivations: [{ activationId: 'act-review', skillName: 'review' }],
      },
      time: 1_000,
    } as const;
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    coldReducer.apply(coldAdapter.add(promptRecord));

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const accepted: TranscriptOperation[] = [];
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
      undefined,
      (event) => accepted.push(...event.ops),
    );
    main.bus.emit(promptRecord as unknown as Event2<any>);
    const acceptedBeforeStarted = accepted.length;
    main.bus.emit(
      ev({
        type: 'turn.started',
        turnId: 0,
        origin: { kind: 'user' },
        prompt: 'wrong transient prompt',
        promptAttachments: [{ kind: 'image', fileId: 'wrong-file' }],
      }),
    );

    const live = store.getAgent('main')!;
    expect(live.snapshot()).toEqual(cold.snapshot());
    expect(accepted).toHaveLength(acceptedBeforeStarted);
    expect(live.getTurn('t0')).toMatchObject({
      prompt: 'caller prompt',
      attachmentIds: ['t0.att1'],
      message: {
        messageId: 'prompt-1',
        revision: 3,
        lineage: { replacesMessageId: 'old-1' },
      },
    });

    const marker = cold.getItems()[0];
    const overlapReducer = new TranscriptFactReducer(cold);
    const overlapAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    expect(overlapReducer.apply(overlapAdapter.add(promptRecord)).acceptedOperations).toEqual([]);
    expect(cold.getItems()[0]).toBe(marker);
    await binding.dispose();
  });

  it('projects observable agent mailbox delivery exactly like its durable context message', async () => {
    const message = {
      id: 'agent-message-1',
      role: 'user',
      content: [{ type: 'text', text: 'Message from agent "root" (main):\n\ncheck the tests' }],
      toolCalls: [],
      origin: {
        kind: 'agent_message',
        messageId: 'agent-message-1',
        senderAgentId: 'main',
        senderTaskName: 'root',
      },
    } as const;
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    coldReducer.apply(coldAdapter.add({
      type: 'context.append_message',
      message,
      time: 1_000,
    }));

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    main.bus.emit(ev({
      type: 'context.append_message',
      message,
      time: 1_000,
    }) as unknown as Event2<any>);

    const live = store.getAgent('main')!;
    expect(live.snapshot()).toEqual(cold.snapshot());
    expect(normalizedBlocks(live.snapshot())).toEqual([
      expect.objectContaining({
        kind: 'user',
        text: 'Message from agent "root" (main):\n\ncheck the tests',
        agentMessage: { senderAgentId: 'main', senderTaskName: 'root' },
      }),
    ]);
    await binding.dispose();
  });

  it('projects a user-origin steer as a live user frame on the next step', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    const emit = (record: Record<string, unknown>): void => {
      main.bus.emit(record as unknown as Event2<any>);
    };

    emit({
      type: 'turn.prompt',
      turnId: 0,
      promptId: 'prompt-1',
      input: [{ type: 'text', text: 'start' }],
      origin: { kind: 'user' },
      time: 1_000,
    });
    emit({
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
      time: 2_000,
    });
    emit({
      type: 'context.append_loop_event',
      event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
      time: 3_000,
    });
    emit({
      type: 'turn.steer',
      turnId: 0,
      promptId: 'steer-1',
      input: [{ type: 'text', text: 'steer this' }],
      origin: { kind: 'user' },
      time: 4_000,
    });
    emit({
      type: 'context.append_message',
      message: {
        id: 'steer-1',
        role: 'user',
        content: [{ type: 'text', text: 'steer this' }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
      time: 5_000,
    });
    emit({
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
      time: 6_000,
    });

    expect(store.getAgent('main')?.getTurn('t0')?.steps[1]?.frames).toContainEqual(
      expect.objectContaining({
        kind: 'text',
        frameId: 'steer-1',
        role: 'user',
        text: 'steer this',
        origin: { kind: 'user' },
      }),
    );
    await binding.dispose();
  });

  it('keeps live and cold block projection equivalent after undo', async () => {
    const records = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'first' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 1_100,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'content.part',
          turnId: 0,
          stepUuid: 'step-1',
          uuid: 'part-1',
          part: { type: 'text', text: 'first answer' },
        },
        time: 1_200,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
        time: 1_300,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 },
      {
        type: 'turn.prompt',
        turnId: 1,
        promptId: 'prompt-2',
        input: [{ type: 'text', text: 'second' }],
        origin: { kind: 'user' },
        time: 3_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'step-2' },
        time: 3_100,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'content.part',
          turnId: 1,
          stepUuid: 'step-2',
          uuid: 'part-2',
          part: { type: 'text', text: 'second answer' },
        },
        time: 3_200,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 1, step: 1, uuid: 'step-2' },
        time: 3_300,
      },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 4_000 },
      { type: 'context.undo', count: 1, time: 5_000 },
    ];
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    for (const record of records) coldReducer.apply(coldAdapter.add(record));

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    for (const record of records) main.bus.emit(record as unknown as Event2<any>);

    const live = store.getAgent('main')!;
    const liveBlocks = normalizedBlocks(live.snapshot());
    const coldBlocks = normalizedBlocks(cold.snapshot());
    expect(liveBlocks).toEqual(coldBlocks);
    expect(liveBlocks).toEqual(
      expect.not.arrayContaining([
        expect.objectContaining({ kind: 'user', turnId: 't1' }),
        expect.objectContaining({ kind: 'assistant', turnId: 't1' }),
      ]),
    );
    expect(liveBlocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'user', turnId: 't0', text: 'first' }),
        expect.objectContaining({ kind: 'assistant', turnId: 't0', text: 'first answer' }),
      ]),
    );
    await binding.dispose();
  });

  it('keeps legacy mailbox deliveries equivalent across a multi-step turn and the next turn', async () => {
    const mailbox = (id: string, time: number): TranscriptWireRecord => ({
      type: 'context.append_message',
      time,
      message: {
        id,
        role: 'user',
        content: [{ type: 'text', text: `mailbox ${id}` }],
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: id, senderAgentId: 'agent-1', senderTaskName: 'worker' },
      },
    });
    const records = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'content.part',
          turnId: 0,
          stepUuid: 'step-1',
          uuid: 'part-1',
          part: { type: 'text', text: 'before' },
        },
        time: 2_500,
      },
      mailbox('mail-1', 3_000),
      mailbox('mail-2', 3_100),
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1', finishReason: 'stop' },
        time: 3_500,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 4_000,
      },
      mailbox('mail-3', 4_100),
      {
        type: 'context.append_loop_event',
        event: {
          type: 'content.part',
          turnId: 0,
          stepUuid: 'step-2',
          uuid: 'part-2',
          part: { type: 'text', text: 'after' },
        },
        time: 4_500,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 2, uuid: 'step-2' },
        time: 5_000,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 6_000 },
      {
        type: 'turn.prompt',
        turnId: 1,
        promptId: 'prompt-2',
        input: [{ type: 'text', text: 'next' }],
        origin: { kind: 'user' },
        time: 7_000,
      },
      mailbox('mail-1', 3_000),
    ];
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    for (const record of records) coldReducer.apply(coldAdapter.add(record));

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    for (const record of records) main.bus.emit(record as unknown as Event2<any>);

    const live = store.getAgent('main')!;
    expect(live.snapshot()).toEqual(cold.snapshot());
    expect(
      live.getItems().filter((item) => item.kind === 'turn').map((item) => (item as TranscriptTurn).turnId),
    ).toEqual(['t0', 't1']);
    const frames = live.getTurn('t0')?.steps.flatMap((step) => step.frames) ?? [];
    expect(
      frames
        .filter((frame) => frame.kind === 'text' && frame.role === 'user')
        .map((frame) => (frame as { frameId: string }).frameId),
    ).toEqual(['mail-1', 'mail-2', 'mail-3']);
    expect(frames[1]).toMatchObject({
      kind: 'text',
      frameId: 'mail-1',
      delivery: { messageId: 'mail-1', turnId: 't0', stepId: 'step-1', origin: 'mailbox' },
    });
    expect(live.getTurn('t1')?.steps).toEqual([]);
    await binding.dispose();
  });

  it('projects sender delivery receipts with the child unsubscribed and restores them through cold replay and reconnect', async () => {
    const record = {
      type: 'agent_message.delivered', messageId: 'message-one', targetAgentId: 'agent-child',
      status: 'delivered', deliveredAt: '2026-01-01T00:00:02.000Z', time: 2_000,
    } as const;
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    main.bus.emit(record as unknown as Event2<any>);
    const live = store.getAgent('main')!;
    expect(live.getItems()).toEqual([expect.objectContaining({
      kind: 'marker', marker: 'agent_message.delivered', payload: record,
    })]);
    expect(store.getAgent('agent-child')?.getItems() ?? []).toEqual([]);
    const cold = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(cold);
    const adapter = new TranscriptWireAdapter('main');
    reducer.apply(adapter.add(JSON.parse(JSON.stringify(record)) as TranscriptWireRecord));
    expect(cold.snapshot()).toEqual(live.snapshot());
    const restored = new AgentTranscript('main');
    restored.apply([{ op: 'reset', agentId: 'main', snapshot: JSON.parse(JSON.stringify(cold.snapshot())) as AgentTranscriptSnapshot }]);
    expect(restored.snapshot()).toEqual(live.snapshot());
    await binding.dispose();
    const reconnected = bindSessionTranscript(store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    main.bus.emit(record as unknown as Event2<any>);
    expect(live.getItems()).toHaveLength(1);
    expect(live.getItems()[0]).toMatchObject({ payload: { status: 'delivered', messageId: 'message-one' } });
    await reconnected.dispose();
  });

  it('keeps cold and live mailbox facts identical with time fields preserved', async () => {
    const message = {
      id: 'agent-message-2',
      role: 'user',
      content: [{ type: 'text', text: 'mid-run mailbox' }],
      toolCalls: [],
      origin: { kind: 'agent_message', messageId: 'agent-message-2', senderAgentId: 'agent-2' },
    } as const;
    const promptRecord = {
      type: 'turn.prompt', turnId: 0, promptId: 'p', input: [{ type: 'text', text: 'go' }], origin: { kind: 'user' }, time: 1_000,
    } as const;
    const stepBegin = {
      type: 'context.append_loop_event', time: 1_500, event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
    } as const;
    const mailboxRecord = { type: 'context.append_message', message, time: 2_000 } as const;
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    for (const record of [promptRecord, stepBegin, mailboxRecord]) {
      coldReducer.apply(coldAdapter.add(record));
    }

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    for (const record of [promptRecord, stepBegin, mailboxRecord]) {
      main.bus.emit(record as unknown as Event2<any>);
    }
    expect(store.getAgent('main')!.snapshot()).toEqual(cold.snapshot());
    await binding.dispose();
  });

  it(
    'keeps the cold facts rebuild identical to the live transcript across a dual-path mailbox delivery',
    { timeout: 30_000 },
    async () => {
      const { createAgentToolContext, createAgentLifecycleStub } = await import('./helpers/agentToolFixture');
      const lifecycle = createAgentLifecycleStub({
        createAgentIds: ['agent-child'],
        runCompletion: async () => ({ summary: 'finished immediately' }),
      });
      const ctx = createAgentToolContext(lifecycle);
      onTestFinished(async () => {
        await ctx.dispose();
      });

      const store = new TranscriptStore('s1');
      const interactions = new SessionInteractionService(new TestSessionStateService());
      const bus = ctx.get(IEventBus);
      const agents = new FakeAgents();
      const main = agents.add('main', { loopStatus: { state: 'idle' } });
      const session = {
        accessor: {
          get: (token: unknown) => {
            if (token === IAgentLifecycleService) return agents;
            if (token === ISessionInteractionService) return interactions;
            if (token === ISessionMetadata) return { read: async () => ({ agents: {} }) };
            return undefined;
          },
        },
      } as unknown as ISessionScopeHandle;
      const binding = bindSessionTranscript(store, session);
      const forwarder = bus.subscribe((event) => {
        main.bus.emit(event);
      });
      onTestFinished(() => forwarder.dispose());
      for (const record of await ctx.persistedWireRecords()) {
        main.bus.emit(record as unknown as Event2<unknown>);
      }

      const memory = ctx.context;
      memory.appendObservable({
        id: 'mailbox-dual-path',
        role: 'user',
        content: [{ type: 'text', text: 'Message from agent "worker" (main):\n\ndual path check' }],
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'mailbox-dual-path', senderAgentId: 'agent-child', senderTaskName: 'worker' },
      });

      const live = store.getAgent('main')!;

      const captured = await ctx.persistedWireRecords();
      const deliveryRecords = captured.filter(
        (record) => record.type === 'context.append_message' && record['delivery'] !== undefined,
      );
      expect(deliveryRecords.length).toBe(1);
      expect(deliveryRecords[0]).toMatchObject({
        delivery: { messageId: 'mailbox-dual-path', origin: 'mailbox' },
      });
      const cold = new AgentTranscript('main');
      const coldReducer = new TranscriptFactReducer(cold);
      const coldAdapter = new TranscriptWireAdapter('main', {
        turn: (turnId) => cold.getTurn(turnId),
      });
      for (const record of captured) coldReducer.apply(coldAdapter.add(record));
      coldReducer.apply(coldAdapter.finish());

      expect(live.snapshot()).toEqual(cold.snapshot());
      const frames = live.getItems().flatMap((item) => (item.kind === 'turn' ? item.steps.flatMap((step) => step.frames) : []));
      const markers = live.getItems().filter((item) => item.kind === 'marker' && (item as { marker: string }).marker === 'message.delivery');
      const mailboxFrames = frames.filter(
        (frame) => frame.kind === 'text' && (frame as { frameId: string }).frameId === 'mailbox-dual-path',
      );
      expect(mailboxFrames.length + markers.length).toBe(1);
      if (mailboxFrames.length > 0) {
        expect(mailboxFrames[0]).toMatchObject({ kind: 'text', role: 'user', text: 'Message from agent "worker" (main):\n\ndual path check' });
      } else {
        expect(markers[0]).toMatchObject({ kind: 'marker', marker: 'message.delivery' });
      }
      await binding.dispose();
    },
  );

  it.each([false, true])('preserves durable step timestamps when live lifecycle events follow their recorded projection (replay=%s)', (replay) => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    onTestFinished(() => binding.dispose());
    const records = [
      { type: 'turn.prompt', turnId: 0, promptId: 'timed', input: [{ type: 'text', text: 'start' }], origin: { kind: 'user' }, time: 1_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'timed-step' }, time: 2_000 },
      { type: 'context.append_loop_event', event: { type: 'step.end', turnId: 0, step: 1, uuid: 'timed-step' }, time: 4_000 },
      { type: 'turn.step.started', turnId: 0, step: 1, stepId: 'timed-step', time: 4_500 },
      { type: 'turn.step.completed', turnId: 0, step: 1, stepId: 'timed-step', time: 5_000 },
    ];
    if (replay) binding.beginReplay('main');
    for (const record of records) main.bus.emit(ev(record));
    if (replay) {
      const cold = new AgentTranscript('main');
      const adapter = new TranscriptWireAdapter('main');
      const reducer = new TranscriptFactReducer(cold);
      for (const record of records) reducer.apply(adapter.add(record));
      store.ensureAgent('main').apply([{ op: 'reset', agentId: 'main', snapshot: cold.snapshot() }]);
      binding.finishReplay('main', { adapter: adapter.checkpoint(), acceptedDurableFacts: reducer.checkpoint() });
    }
    expect(store.getAgent('main')?.getTurn('t0')?.steps[0]).toMatchObject({
      startedAt: new Date(2_000).toISOString(), endedAt: new Date(4_000).toISOString(),
    });
  });

  it(
    'projects a real managed opening delivery through the actual loop pipeline with exactly one delivery',
    { timeout: 30_000 },
    async () => {
      const { createAgentToolContext, createAgentLifecycleStub } = await import('./helpers/agentToolFixture');
      const lifecycle = createAgentLifecycleStub({
        createAgentIds: ['agent-child'],
        runCompletion: async () => ({ summary: 'finished immediately' }),
      });
      const ctx = createAgentToolContext(lifecycle);
      ctx.get(IAgentPermissionModeService).setMode('manual');
      onTestFinished(async () => {
        await ctx.dispose();
      });

      const store = new TranscriptStore('s1');
      const interactions = new SessionInteractionService(new TestSessionStateService());
      const bus = ctx.get(IEventBus);
      const agents = new FakeAgents();
      const main = agents.add('main', { loopStatus: { state: 'idle' } });
      const session = {
        accessor: {
          get: (token: unknown) => {
            if (token === IAgentLifecycleService) return agents;
            if (token === ISessionInteractionService) return interactions;
            if (token === ISessionMetadata) return { read: async () => ({ agents: {} }) };
            return undefined;
          },
        },
      } as unknown as ISessionScopeHandle;
      const binding = bindSessionTranscript(store, session);
      const forwarder = bus.subscribe((event) => {
        main.bus.emit(event);
      });
      onTestFinished(() => forwarder.dispose());

      ctx.mockNextResponse({ type: 'text', text: 'Opening answer.' });
      const launch = await ctx.rpc.prompt({ input: [{ type: 'text', text: 'managed opening' }], promptId: 'prompt-real' });
      expect(launch).toMatchObject({ turn_id: 0 });
      await ctx.untilTurnEnd();

      const live = store.getAgent('main')!;
      const turn = live.getTurn('t0')!;
      expect(turn.prompt).toBe('managed opening');
      expect(turn.message).toMatchObject({ messageId: 'prompt-real' });
      const openingDeliveries = turn.steps
        .flatMap((step) => step.frames)
        .filter((frame) => frame.kind === 'text' && (frame as { frameId: string }).frameId === 'prompt-real');
      expect(openingDeliveries).toHaveLength(0);

      const captured = await ctx.persistedWireRecords();
      const openingDeliveryRecords = captured.filter(
        (record) =>
          record.type === 'context.append_message' &&
          (record['delivery'] as { messageId?: string } | undefined)?.messageId === 'prompt-real',
      );
      expect(openingDeliveryRecords.length).toBe(1);
      const openingDelivery = openingDeliveryRecords[0]!['delivery'] as {
        deliveryId: string;
        messageId: string;
        turnId?: number;
        stepId?: string;
        step?: number;
        deliveredAt: string;
        origin: string;
      };
      expect(openingDelivery.deliveryId).toBeDefined();
      expect(openingDelivery.messageId).toBe('prompt-real');
      expect(openingDelivery.turnId).toBe(0);
      expect(openingDelivery.stepId).toBeDefined();
      expect(openingDelivery.step).toBe(1);
      expect(openingDelivery.deliveredAt).toBeDefined();
      expect(openingDelivery.origin).toBe('user');

      const cold = new AgentTranscript('main');
      const coldReducer = new TranscriptFactReducer(cold);
      const coldAdapter = new TranscriptWireAdapter('main', {
        turn: (turnId) => cold.getTurn(turnId),
      });
      for (const record of captured) coldReducer.apply(coldAdapter.add(record));
      coldReducer.apply(coldAdapter.finish());
      const coldTurn = cold.getTurn('t0')!;
      expect(coldTurn.prompt).toBe('managed opening');
      expect(coldTurn.delivery).toMatchObject({
        messageId: 'prompt-real',
        origin: 'user',
        deliveredAt: openingDelivery.deliveredAt,
        turnId: 't0',
        stepId: openingDelivery.stepId,
        step: 1,
      });
      expect(coldTurn.delivery?.deliveryId).toBe(openingDelivery.deliveryId);
      const liveFrames = turn.steps.flatMap((step) => step.frames);
      const coldFrames = coldTurn.steps.flatMap((step) => step.frames);
      const liveUserFrames = liveFrames.filter((frame) => frame.kind === 'text' && frame.role === 'user');
      const coldUserFrames = coldFrames.filter((frame) => frame.kind === 'text' && frame.role === 'user');
      expect(liveUserFrames).toEqual(coldUserFrames);
      expect(liveUserFrames).toEqual([expect.objectContaining({ delivery: expect.objectContaining({ origin: 'injection' }), text: expect.stringContaining('<system-reminder>') })]);
      await binding.dispose();
    },
  );

  it(
    'projects a real mid-turn managed delivery from an enqueued step request through the actual loop pipeline',
    { timeout: 30_000 },
    async () => {
      const { createAgentToolContext, createAgentLifecycleStub } = await import('./helpers/agentToolFixture');
      const lifecycle = createAgentLifecycleStub({
        createAgentIds: ['agent-child'],
        runCompletion: async () => ({ summary: 'finished immediately' }),
      });
      const ctx = createAgentToolContext(lifecycle);
      ctx.get(IAgentPermissionModeService).setMode('manual');
      onTestFinished(async () => {
        await ctx.dispose();
      });

      const store = new TranscriptStore('s1');
      const interactions = new SessionInteractionService(new TestSessionStateService());
      const bus = ctx.get(IEventBus);
      const agents = new FakeAgents();
      const main = agents.add('main', { loopStatus: { state: 'idle' } });
      const session = {
        accessor: {
          get: (token: unknown) => {
            if (token === IAgentLifecycleService) return agents;
            if (token === ISessionInteractionService) return interactions;
            if (token === ISessionMetadata) return { read: async () => ({ agents: {} }) };
            return undefined;
          },
        },
      } as unknown as ISessionScopeHandle;
      const binding = bindSessionTranscript(store, session);
      const forwarder = bus.subscribe((event) => {
        main.bus.emit(event);
      });
      onTestFinished(() => forwarder.dispose());

      const loop = ctx.get(IAgentLoopService);
      let enqueued = false;
      loop.hooks.onDidFinishStep.register('test-mid-turn-delivery', async (_hookCtx, next) => {
        if (!enqueued) {
          enqueued = true;
          loop.enqueue(
            new MessageStepRequest({
              id: 'mail-mid-turn',
              role: 'user',
              content: [{ type: 'text', text: 'Message from agent "worker" (mid-turn):\n\nreal pipeline delivery' }],
              toolCalls: [],
              origin: { kind: 'agent_message', messageId: 'mail-mid-turn', senderAgentId: 'agent-child', senderTaskName: 'worker' },
            }),
          );
        }
        await next();
      });

      ctx.mockNextResponse({ type: 'text', text: 'First answer.' });
      ctx.mockNextResponse({ type: 'text', text: 'Second answer.' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'start' }] });
      await ctx.untilTurnEnd();

      const live = store.getAgent('main')!;
      const turn = live.getTurn('t0')!;
      expect(turn.state).toBe('completed');
      const allUserFrames = turn.steps.flatMap((step) => step.frames)
        .filter((frame) => frame.kind === 'text' && frame.role === 'user');
      expect(allUserFrames).toHaveLength(2);
      expect(allUserFrames[0]).toMatchObject({ delivery: { origin: 'injection' }, text: expect.stringContaining('<system-reminder>') });
      const textFrame = allUserFrames[1] as Extract<TranscriptFrame, { kind: 'text' }>;
      expect(textFrame).toMatchObject({
        frameId: 'mail-mid-turn',
        text: 'Message from agent "worker" (mid-turn):\n\nreal pipeline delivery',
        delivery: { messageId: 'mail-mid-turn', turnId: 't0', step: 2, origin: 'mailbox' },
      });
      const anchoredStep = turn.steps.find((step) => step.ordinal === 2)!;
      expect(textFrame.delivery?.stepId).toBe(anchoredStep.stepId);
      expect(anchoredStep.frames).toContainEqual(textFrame);

      const captured = await ctx.persistedWireRecords();
      const midDeliveryRecords = captured.filter(
        (record) => record.type === 'context.append_message' &&
          (record['delivery'] as { origin?: string } | undefined)?.origin === 'mailbox',
      );
      expect(midDeliveryRecords).toHaveLength(1);
      expect(midDeliveryRecords[0]).toMatchObject({
        message: { id: 'mail-mid-turn' },
        delivery: { ...textFrame.delivery, turnId: 0 },
      });
      expect(textFrame.delivery?.deliveryId).toEqual(expect.any(String));
      expect(textFrame.delivery?.deliveredAt).toEqual(expect.any(String));

      const cold = new AgentTranscript('main');
      const coldReducer = new TranscriptFactReducer(cold);
      const coldAdapter = new TranscriptWireAdapter('main', {
        turn: (turnId) => cold.getTurn(turnId),
      });
      for (const record of captured) coldReducer.apply(coldAdapter.add(record));
      coldReducer.apply(coldAdapter.finish());
      const coldMailboxFrames = cold.getTurn('t0')!.steps
        .flatMap((step) => step.frames)
        .filter((frame) => frame.kind === 'text' && frame.role === 'user' && (frame as { delivery?: { origin?: string } }).delivery?.origin === 'mailbox');
      expect(coldMailboxFrames).toEqual([textFrame]);
      expect(cold.getTurn('t0')!.steps.flatMap(step => step.frames).filter(frame => frame.kind === 'text' && frame.role === 'user')).toEqual(allUserFrames);
      expect(coldMailboxFrames).toHaveLength(1);

      const liveBlocks = projectAgentTranscriptView(
        createViewState('session_test'), 'main', live.snapshot(),
      ).blocks;
      const coldBlocks = projectAgentTranscriptView(
        createViewState('session_test'), 'main', cold.snapshot(),
      ).blocks;
      expect(liveBlocks).toEqual(coldBlocks);
      expect(liveBlocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'user',
            text: 'Message from agent "worker" (mid-turn):\n\nreal pipeline delivery',
          }),
        ]),
      );
      await binding.dispose();
    },
  );

  it.each([
    { kind: 'agent', order: 'delivery-first' },
    { kind: 'agent', order: 'summary-first' },
    { kind: 'question', order: 'delivery-first' },
    { kind: 'question', order: 'summary-first' },
  ] as const)('keeps one complete receipt per task through live, replay and reconnect ($kind, $order)', async ({ kind, order }) => {
    const question = kind === 'question';
    const taskId = question ? 'question-1' : 'run-1';
    const title = question ? 'Background question answered' : 'Background agent completed';
    const body = question ? 'The user answered "Which database?".' : 'run-1 completed.';
    const result = question ? '<answer>\n{"answers":{"Which database?":"Postgres"}}\n</answer>' : 'Final agent receipt.\nFirst execution result.';
    const delivery = {
      type: 'context.append_message', time: 3_000,
      message: {
        id: 'receipt-message', role: 'user', toolCalls: [],
        content: [{ type: 'text', text: `<notification id="task:${taskId}:completed" category="task" type="task.completed" source_kind="background_task" source_id="${taskId}">\nTitle: ${title}\nSeverity: info\n${body}\n${result}\n</notification>` }],
        origin: { kind: 'task', taskId, status: 'completed', notificationId: `task:${taskId}:completed` },
      },
      delivery: { deliveryId: 'delivery-1', messageId: 'receipt-message', turnId: 0, stepId: 'step-1', step: 1, deliveredAt: '1970-01-01T00:00:03.000Z', origin: 'queue' },
    };
    const summary = {
      type: 'task.notified', time: 3_100, sourceId: taskId, sourceKind: 'background_task',
      notificationType: 'task.completed', title, body, severity: 'info',
    };
    const secondDelivery = {
      ...delivery,
      message: {
        ...delivery.message, id: 'receipt-message-2',
        content: [{ type: 'text', text: delivery.message.content[0]!.text.replaceAll('question-1', 'question-2').replace('Postgres', 'SQLite') }],
        origin: { ...delivery.message.origin, taskId: 'question-2', notificationId: 'task:question-2:completed' },
      },
      delivery: { ...delivery.delivery, deliveryId: 'delivery-2', messageId: 'receipt-message-2' },
    };
    const secondSummary = { ...summary, sourceId: 'question-2' };
    const records = [
      { type: 'turn.prompt', turnId: 0, promptId: 'prompt-1', input: [{ type: 'text', text: 'Continue work.' }], origin: { kind: 'user' }, time: 1_000 },
      { type: 'turn.started', turnId: 0, promptId: 'prompt-1', prompt: 'Continue work.', origin: { kind: 'user' }, time: 1_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' }, time: 2_000 },
      { type: 'turn.step.started', turnId: 0, step: 1, stepId: 'step-1', time: 2_000 },
      ...(order === 'delivery-first' ? [delivery, summary] : [summary, delivery]),
      ...(question ? (order === 'delivery-first' ? [secondDelivery, secondSummary] : [secondSummary, secondDelivery]) : []),
    ];
    const cold = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(cold);
    const adapter = new TranscriptWireAdapter('main', { turn: (id) => cold.getTurn(id) });
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    const replayOps: TranscriptOperation[] = [];
    const receipts = (snapshot: AgentTranscriptSnapshot) => normalizedBlocks(snapshot).filter((block) =>
      question ? block['kind'] === 'question' : block['kind'] === 'system' && block['variant'] === 'task',
    );
    const rawTaskNotices = (snapshot: AgentTranscriptSnapshot) =>
      normalizedBlocks(snapshot).filter((block) => block['kind'] === 'system' && block['variant'] === 'task');
    for (const [index, record] of records.entries()) {
      const facts = adapter.add(record);
      replayOps.push(...facts.flatMap((fact) => fact.operations));
      reducer.apply(facts);
      main.bus.emit(record as unknown as Event2<any>);
      if (index === 5) {
        expect(receipts(store.getAgent('main')!.snapshot())).toHaveLength(1);
        expect(receipts(cold.snapshot())).toHaveLength(1);
      }
    }
    const live = store.getAgent('main')!;
    expect(receipts(live.snapshot())).toHaveLength(question ? 2 : 1);
    if (question) {
      expect(rawTaskNotices(live.snapshot())).toHaveLength(0);
      expect(receipts(live.snapshot()).map((block) => (block['request'] as Record<string, unknown>)?.['question_id'])).toEqual(['question-1', 'question-2']);
      expect(receipts(live.snapshot())[0]?.['outcome']).toMatchObject({ kind: 'answered', answers: { q_0: 'Postgres' } });
      expect(receipts(live.snapshot())[1]?.['outcome']).toMatchObject({ kind: 'answered', answers: { q_0: 'SQLite' } });
    } else {
      expect(receipts(live.snapshot())[0]?.['text']).toContain(result);
    }
    expect(receipts(live.snapshot())).toEqual(receipts(cold.snapshot()));
    const reconnect = new AgentTranscript('main');
    reconnect.apply([{ op: 'reset', agentId: 'main', snapshot: live.snapshot() }]);
    reconnect.apply(replayOps);
    const restoredAdapter = new TranscriptWireAdapter('main', { turn: (id) => reconnect.getTurn(id) });
    restoredAdapter.restore(adapter.checkpoint());
    const restoredReducer = new TranscriptFactReducer(reconnect);
    for (const record of records.slice(4)) restoredReducer.apply(restoredAdapter.add(record));
    expect(receipts(cold.snapshot())).toEqual(receipts(reconnect.snapshot()));
    await binding.dispose();
  });

  it('keeps live and cold task notification blocks equivalent without a user bubble', async () => {
    const records = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'Run the fixture suite in the background.' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'content.part',
          turnId: 0,
          stepUuid: 'step-1',
          uuid: 'part-1',
          part: { type: 'text', text: 'Started the suite as a background task.' },
        },
        time: 2_500,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
        time: 3_000,
      },
      {
        type: 'task.notified',
        notificationType: 'task.completed',
        title: 'Background process completed',
        body: 'pnpm test — 42 passed',
        severity: 'info',
        sourceKind: 'background_task',
        sourceId: 'task-1',
        time: 4_000,
      },
      {
        type: 'context.append_message',
        message: {
          id: 'notification-message',
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<notification id="task:task-1:completed" category="task" type="task.completed" source_kind="background_task" source_id="task-1">\nTitle: Background process completed\npnpm test — 42 passed\n</notification>',
            },
          ],
          toolCalls: [],
          origin: {
            kind: 'task',
            taskId: 'task-1',
            status: 'completed',
            notificationId: 'task:task-1:completed',
          },
        },
        time: 4_100,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 5_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'content.part',
          turnId: 0,
          stepUuid: 'step-2',
          uuid: 'part-2',
          part: { type: 'text', text: 'Suite is green — 42 passed.' },
        },
        time: 5_500,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 2, uuid: 'step-2' },
        time: 6_000,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 7_000 },
    ];
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    for (const record of records) coldReducer.apply(coldAdapter.add(record));

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    for (const record of records) main.bus.emit(record as unknown as Event2<any>);

    const live = store.getAgent('main')!;
    const liveBlocks = normalizedBlocks(live.snapshot());
    const coldBlocks = normalizedBlocks(cold.snapshot());
    expect(liveBlocks).toEqual(coldBlocks);
    expect(liveBlocks.filter((block) => block['kind'] === 'user')).toEqual([
      expect.objectContaining({
        turnId: 't0',
        text: 'Run the fixture suite in the background.',
      }),
    ]);
    expect(liveBlocks.filter((block) => block['kind'] === 'system')).toEqual([
      expect.objectContaining({
        turnId: 't0',
        variant: 'task',
        text: 'Title: Background process completed\npnpm test — 42 passed',
      }),
    ]);
    expect(live.getTurn('t1')).toBeUndefined();
    await binding.dispose();
  });

  it('keeps foreground subagent terminals, interactions, and ended phase block-equivalent', async () => {
    const records = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-foreground',
        input: [{ type: 'text', text: 'Inspect the session.' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'tool.call',
          turnId: 0,
          stepUuid: 'step-1',
          uuid: 'part-agent-run',
          toolCallId: 'call-agent-run',
          name: 'AgentRun',
          args: { profile: 'explore', prompt: 'Inspect the session.' },
        },
        time: 2_100,
      },
      {
        type: 'subagent.spawned',
        subagentId: 'agent-1',
        subagentName: 'explore',
        name: 'session_inspector',
        parentToolCallId: 'call-agent-run',
        description: 'Inspect the session.',
        runInBackground: false,
        taskId: 'task-foreground',
        time: 2_200,
      },
      { type: 'subagent.started', subagentId: 'agent-1', time: 2_300 },
      {
        type: 'interaction.request',
        id: 'approval-1',
        kind: 'approval',
        toolCallId: 'call-agent-run',
        request: { toolCallId: 'call-agent-run', action: 'Inspect' },
        origin: { agentId: 'main', turnId: 0 },
        time: 2_400,
      },
      {
        type: 'interaction.resolved',
        id: 'approval-1',
        response: { decision: 'approved', scope: 'session' },
        time: 2_500,
      },
      {
        type: 'subagent.failed',
        subagentId: 'agent-1',
        error: 'terminated',
        time: 3_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'tool.result',
          turnId: 0,
          stepUuid: 'step-1',
          toolCallId: 'call-agent-run',
          result: { output: 'terminated', isError: false },
        },
        time: 3_100,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
        time: 3_200,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', durationMs: 2_300, time: 3_300 },
    ];
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
      tool: (toolCallId) => {
        for (const item of cold.getItems()) {
          if (item.kind !== 'turn') continue;
          for (const step of item.steps) {
            const frame = step.frames.find(
              (candidate) => candidate.kind === 'tool' && candidate.toolCallId === toolCallId,
            );
            if (frame?.kind === 'tool') return { turnId: item.turnId, stepId: step.stepId, frame };
          }
        }
        return undefined;
      },
      task: (taskId) => cold.getTask(taskId),
    });
    for (const record of records) coldReducer.apply(coldAdapter.add(record));

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    for (const record of records) main.bus.emit(record as unknown as Event2<any>);

    const live = store.getAgent('main')!;
    const liveBlocks = normalizedBlocks(live.snapshot());
    expect(liveBlocks).toEqual(normalizedBlocks(cold.snapshot()));
    expect(liveBlocks.filter((block) => block['kind'] === 'subagent')).toEqual([
      expect.objectContaining({
        subagentId: 'agent-1',
        status: 'cancelled',
        name: 'session_inspector',
      }),
    ]);
    expect(liveBlocks.filter((block) => block['kind'] === 'approval')).toHaveLength(1);
    expect(live.getTask('task-foreground')).toMatchObject({
      state: 'killed',
      error: undefined,
      stateReason: 'terminated',
    });
    expect(live.getMeta()).toMatchObject({
      activity: 'idle',
      agent: {
        phase: {
          kind: 'ended',
          turnId: 0,
          reason: 'completed',
          durationMs: 2_300,
          at: 3_300,
        },
      },
    });
    expect(cold.getMeta()).toEqual(live.getMeta());
    await binding.dispose();
  });

  it('projects an interrupted live turn as a stopped assistant block', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );

    main.bus.emit(
      ev({
        type: 'turn.started',
        time: 1_000,
        turnId: 1,
        prompt: 'Abort me mid-stream.',
        origin: { kind: 'user' },
      }) as unknown as Event2<any>,
    );
    main.bus.emit(
      ev({ type: 'turn.step.started', time: 1_100, turnId: 1, step: 1, stepId: 'step-1' }) as unknown as Event2<any>,
    );
    main.bus.emit(
      ev({
        type: 'assistant.delta',
        time: 1_200,
        turnId: 1,
        step: 1,
        stepId: 'step-1',
        delta: 'This half-finished sentence keeps streaming',
      }) as unknown as Event2<any>,
    );
    main.bus.emit(
      ev({
        type: 'turn.step.interrupted',
        time: 1_300,
        turnId: 1,
        step: 1,
        stepId: 'step-1',
        reason: 'user_cancelled',
      }) as unknown as Event2<any>,
    );
    main.bus.emit(
      ev({
        type: 'turn.ended',
        time: 1_400,
        turnId: 1,
        reason: 'cancelled',
        interruptReason: 'user_cancelled',
      }) as unknown as Event2<any>,
    );

    const blocks = normalizedBlocks(store.getAgent('main')!.snapshot());
    expect(blocks.filter((block) => block['kind'] === 'assistant')).toEqual([
      expect.objectContaining({
        turnId: 't1',
        text: 'This half-finished sentence keeps streaming',
        stopped: true,
        streaming: false,
      }),
    ]);
    await binding.dispose();
  });

  it('retains the prompt id when only live events close a turn', () => {
    const adapter = new AgentTranscriptLiveAdapter('main');
    adapter.map(ev({ type: 'turn.started', turnId: 0, promptId: 'prompt-live', origin: { kind: 'user' } }));
    expect(adapter.map(ev({ type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 }))).toContainEqual(
      expect.objectContaining({
        op: 'turn.upsert',
        turn: expect.objectContaining({ turnId: 't0', promptId: 'prompt-live', state: 'completed' }),
      }),
    );
  });

  it('assigns stable question and option ids in live transcript entities', () => {
    const adapter = new AgentTranscriptLiveAdapter('main');
    const operations = adapter.mapInteractionRequested({
      id: 'question-1',
      kind: 'question',
      payload: {
        questions: [
          {
            question: 'Choose?',
            options: [{ label: 'Alpha' }, { label: 'Beta' }],
          },
        ],
      },
      origin: { agentId: 'main', turnId: 0 },
      createdAt: 1_000,
    });

    expect(operations[0]).toMatchObject({
      op: 'interaction.upsert',
      interaction: {
        interactionId: 'question-1',
        request: {
          question_id: 'question-1',
          questions: [
            {
              id: 'q_0',
              options: [{ id: 'opt_0_0' }, { id: 'opt_0_1' }],
            },
          ],
        },
      },
    });
  });

  it('registers pre-bind pendings without frames and replays an early resolve at seed time', async () => {
    const interactions = new SessionInteractionService(new TestSessionStateService());
    interactions.enqueue({
      id: 'apr-1',
      kind: 'approval',
      payload: { toolCallId: 'call_1' },
      origin: { agentId: 'main', turnId: 0 },
    });

    const store = new TranscriptStore('s1');
    const ops: TranscriptOperation[] = [];
    const binding = bindSessionTranscript(store, fakeSession(interactions), undefined, (event) =>
      ops.push(...event.ops),
    );

    expect(ops).toHaveLength(0);

    interactions.respond('apr-1', { decision: 'approved' });
    expect(ops).toHaveLength(0);

    binding.seedPendingInteractions();
    const states = ops
      .filter((op): op is InteractionUpsertOp => op.op === 'interaction.upsert')
      .map((op) => op.interaction.state);
    expect(states).toEqual(['pending', 'approved']);
    await binding.dispose();
  });

  it('keeps the materialized transcript and roster entry when an agent is disposed', async () => {
    const agents = new FakeAgents();
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );

    const sub = agents.add('sub-1');
    agents.add('main');
    sub.bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' }, prompt: 'scan' }));
    sub.bus.emit(ev({ type: 'turn.ended', turnId: 0, reason: 'completed' }));
    expect(store.getAgent('sub-1')?.getItems()).toHaveLength(1);

    agents.remove('sub-1');
    expect(store.getAgent('sub-1')?.getItems()).toHaveLength(1);
    const descriptor = store.agents().find((a) => a.agentId === 'sub-1');
    expect(descriptor).toBeDefined();
    await vi.waitFor(() => expect(typeof store.agents().find((a) => a.agentId === 'sub-1')?.disposedAt).toBe('string'));
    expect(store.agents().find((a) => a.agentId === 'main')?.disposedAt).toBeUndefined();
    await binding.dispose();
  });

  it('seeds pre-attach Agent task mappings so a late-bound liveAdapter folds the lifecycle', async () => {
    const agents = new FakeAgents();
    const tasks = [
      {
        taskId: 'task-9',
        kind: 'agent',
        agentId: 'agent-1',
        status: 'running',
        description: 'Inspect',
        detached: false,
        startedAt: 1_700_000_000_000,
        collaborationTaskName: 'coder',
        profile: 'coder',
      },
      {
        taskId: 'task-10',
        kind: 'agent',
        agentId: 'agent-2',
        status: 'running',
        description: 'Inspect anonymously',
        detached: false,
        startedAt: 1_700_000_001_000,
        profile: 'coder',
      },
    ];
    agents.add('main', { tasks });
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );

    expect(store.getAgent('main')?.getTask('task-9')).toMatchObject({
      kind: 'subagent',
      state: 'running',
      detached: false,
      name: 'coder',
      subagentName: 'coder',
      description: 'Inspect',
      agentId: 'agent-1',
    });
    expect(store.getAgent('main')?.getTask('task-10')).toMatchObject({
      name: undefined,
      subagentName: 'coder',
      agentId: 'agent-2',
    });

    binding.seedRunningTasks('main');
    expect(store.getAgent('main')?.getTask('task-9')?.state).toBe('running');
    tasks.length = 0;

    agents.get('main')!.bus.emit(ev({ type: 'subagent.completed', subagentId: 'agent-1', resultSummary: 'done' }));

    expect(store.getAgent('main')?.getTask('task-9')).toMatchObject({
      state: 'completed',
      resultSummary: 'done',
      detached: false,
    });
    expect(store.getAgent('main')?.getTask('agent-1')).toBeUndefined();
    await binding.dispose();
  });

  it('routes task notifications and subagent lifecycle through one live owner', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );

    main.bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' } }));
    main.bus.emit(ev({ type: 'turn.step.started', turnId: 0, step: 1, stepId: 'step-1' }));
    main.bus.emit(
      ev({
        type: 'tool.call.started',
        turnId: 0,
        toolCallId: 'call-agent',
        name: 'Agent',
        args: {},
      }),
    );
    main.bus.emit(
      ev({
        type: 'task.started',
        time: 1_900,
        info: {
          taskId: 'task-9',
          kind: 'agent',
          status: 'running',
          agentId: 'agent-1',
          profile: 'explore',
          collaborationTaskName: 'inspect_task',
          description: 'Inspect',
          detached: true,
          startedAt: 1_900,
          endedAt: null,
        },
      }),
    );
    main.bus.emit(
      ev({
        type: 'subagent.spawned',
        time: 2_000,
        subagentId: 'agent-1',
        subagentName: 'explore',
        name: 'inspect_task',
        parentToolCallId: 'call-agent',
        description: 'Inspect',
        runInBackground: true,
        taskId: 'task-9',
      }),
    );
    main.bus.emit(ev({ type: 'subagent.started', time: 3_000, subagentId: 'agent-1' }));
    main.bus.emit(
      ev({
        type: 'task.notified',
        time: 4_000,
        notificationType: 'completed',
        title: 'Agent completed',
        body: 'done',
        severity: 'info',
        sourceKind: 'agent',
        sourceId: 'task-9',
      }),
    );
    main.bus.emit(
      ev({
        type: 'subagent.completed',
        time: 5_000,
        subagentId: 'agent-1',
        resultSummary: 'done',
      }),
    );
    main.bus.emit(
      ev({
        type: 'task.terminated',
        time: 5_100,
        info: {
          taskId: 'task-9',
          kind: 'agent',
          status: 'completed',
          agentId: 'agent-1',
          profile: 'explore',
          collaborationTaskName: 'inspect_task',
          description: 'Inspect',
          detached: true,
          startedAt: 1_900,
          endedAt: 5_100,
        },
        outputTail: 'done',
      }),
    );

    const turn = store.getAgent('main')?.getTurn('t0');
    const notificationFrames = turn?.steps
      .flatMap((step) => step.frames)
      .filter((frame) => frame.kind === 'text' && frame.taskId === 'task-9');
    const tool = turn?.steps
      .flatMap((step) => step.frames)
      .find((frame) => frame.kind === 'tool' && frame.toolCallId === 'call-agent');
    expect(notificationFrames).toHaveLength(1);
    expect(tool).toMatchObject({ agentRefs: [{ agentId: 'agent-1', role: 'child' }] });
    expect(store.getAgent('main')?.getTask('task-9')).toMatchObject({
      state: 'completed',
      name: 'inspect_task',
      subagentName: 'explore',
      description: 'Inspect',
      outputTail: 'done',
      resultSummary: 'done',
      startedAt: new Date(2_000).toISOString(),
      endedAt: new Date(5_100).toISOString(),
    });
    expect(store.getAgent('main')?.getTask('agent-1')).toBeUndefined();
    await binding.dispose();
  });

  it('seeds active, queued, and recovery-held prompt state on attach', async () => {
    const agents = new FakeAgents();
    agents.add('main', {
      prompts: {
        active: {
          id: 'p-run',
          userMessageId: 'm-run',
          createdAt: '2026-01-01T00:00:00.000Z',
          state: 'running',
          message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
          appendTiming: 'subagents_done',
          revision: 4,
        },
        pending: [
          {
            id: 'p-queue',
            execution: { model: 'example/model', thinking: 'max', profile: 'example-profile', execution: { executor: 'native', profile_file: 'C:/profiles/example.md' } },
            userMessageId: 'm-queue',
            createdAt: '2026-01-01T00:00:01.000Z',
            state: 'pending',
            message: { role: 'user', content: [{ type: 'text', text: 'later' }] },
            appendTiming: 'tasks_done',
            revision: 2,
          },
        ],
        hold: { reason: 'recovery', count: 1 },
      },
    });
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    binding.seedPrompts('main');
    expect(store.getAgent('main')?.getPrompt('p-run')).toMatchObject({
      promptId: 'p-run',
      status: 'running',
      appendTiming: 'subagents_done',
      revision: 4,
    });
    expect(store.getAgent('main')?.getPrompt('p-queue')).toMatchObject({
      promptId: 'p-queue',
      status: 'queued',
      runtimeControls: { model: 'example/model', thinking: 'max', profile: 'example-profile', execution: { executor: 'native', profile_file: 'C:/profiles/example.md' } },
      appendTiming: 'tasks_done',
      revision: 2,
    });
    expect(store.getAgent('main')?.getMeta().promptQueueHold).toEqual({
      reason: 'recovery',
      count: 1,
    });
    await binding.dispose();
  });

  it.each(['steer', 'turn-end'] as const)('removes a consumed queue item from the canonical live and cold projections on %s', async (delivery) => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('queue-consumption');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    onTestFinished(() => binding.dispose());
    const content = [{ type: 'text', text: 'queued original' },
      { type: 'image', source: { kind: 'url', url: 'https://example.test/queued.png' } }];
    const records: TranscriptWireRecord[] = ['original', 'later'].map((id, index) => ({
      type: 'prompt.enqueued', promptId: id, userMessageId: `logical-${id}`,
      message: { id: `logical-${id}`, role: 'user', origin: { kind: 'user' }, content },
      queueIndex: index, appendTiming: 'agent_idle', revision: 0, time: 1000 + index,
    }));
    for (const record of records) main.bus.emit(ev(record));
    const project = (snapshot: AgentTranscriptSnapshot) => projectAgentTranscriptView(createViewState('queue-consumption'), 'main', snapshot);
    expect(project(store.getAgent('main')!.snapshot()).queuedPromptIds).toEqual(['original', 'later']);
    if (delivery === 'steer') {
      const consumed = { type: 'prompt.steered', activePromptId: 'active', promptIds: ['original'], content, steeredAt: '2026-01-01T00:00:02.000Z', time: 2000 };
      records.push(consumed);
      main.bus.emit(ev(consumed));
    } else {
      records.push({ type: 'prompt.launch_committed', promptId: 'original', revision: 0, time: 2000 });
      main.bus.emit(ev({ type: 'prompt.started', promptId: 'original', time: 2001 }));
    }
    const live = store.getAgent('main')!;
    expect(project(live.snapshot()).queuedPromptIds).toEqual(['later']);
    expect(live.getPrompt('later')).toMatchObject({ content, userMessageId: 'logical-later', queuePosition: 0 });
    const cold = new AgentTranscript('main');
    const adapter = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(cold);
    for (const record of records) reducer.apply(adapter.add(record));
    reducer.apply(adapter.finish());
    expect(project(cold.snapshot()).queuedPromptIds).toEqual(['later']);
    expect(cold.getPrompt('later')).toMatchObject({ content, userMessageId: 'logical-later', queuePosition: 0 });
  });

  it('compacts live and cold queuePositions across completed prompts and queued model switches', async () => {
    const disposables = new DisposableStore();
    onTestFinished(() => disposables.dispose());
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('session-compact-order');
    disposables.add(bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents)));
    const records: TranscriptWireRecord[] = [
      { type: 'prompt.enqueued', promptId: 'A', userMessageId: 'A', message: { role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'A' }] }, queueIndex: 0, appendTiming: 'agent_idle', revision: 0, time: 1_000 },
      { type: 'prompt.enqueued', promptId: 'B', userMessageId: 'B', message: { role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'B' }] }, queueIndex: 1, appendTiming: 'agent_idle', revision: 0, time: 1_001 },
      { type: 'prompt.enqueued', promptId: 'C', userMessageId: 'C', message: { role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'C' }] }, queueIndex: 2, appendTiming: 'agent_idle', revision: 0, time: 1_002 },
    ];
    for (const record of records) main.bus.emit(ev(record));
    for (const [offset, id] of ['A', 'B'].entries()) {
      const launched = { type: 'prompt.launch_committed', promptId: id, revision: 1, time: 1_010 + offset * 2 };
      const completed = { type: 'prompt.completed', promptId: id, reason: 'completed', finishedAt: '2026-01-01T00:00:05.000Z', time: 1_011 + offset * 2 };
      records.push(launched, completed);
      main.bus.emit(ev({ type: 'prompt.started', promptId: id, time: 1_010 + offset * 2 }));
      main.bus.emit(ev(completed));
    }
    const enqueueD = { type: 'prompt.enqueued', promptId: 'D', userMessageId: 'D', message: { role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'D' }] }, queueIndex: 1, appendTiming: 'agent_idle', revision: 0, time: 1_020 };
    const switchQueued = {
      type: 'prompt.model_switch_queued',
      operationId: 'sw-after-d',
      queueIndex: 2,
      entry: { placement: 'queued' },
      receipt: { operationId: 'sw-after-d', state: 'pending', fromModel: 'm1', toModel: 'm2', mode: 'direct' },
      time: 1_021,
    };
    records.push(enqueueD, switchQueued);
    main.bus.emit(ev(enqueueD));
    main.bus.emit(ev(switchQueued));

    const live = store.getAgent('main')!;
    expect(live.getPrompt('C')?.queuePosition).toBe(0);
    expect(live.getPrompt('D')?.queuePosition).toBe(1);

    const cold = new AgentTranscript('main');
    const adapter = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(cold);
    for (const record of records) reducer.apply(adapter.add(record));
    reducer.apply(adapter.finish());
    expect(cold.getPrompt('C')?.queuePosition).toBe(0);
    expect(cold.getPrompt('D')?.queuePosition).toBe(1);
    expect(live.getMeta().modelSwitchQueuePositions).toEqual({ 'sw-after-d': 2 });
    expect(cold.getMeta().modelSwitchQueuePositions).toEqual({ 'sw-after-d': 2 });
  });

  it('synchronizes modelSwitchQueuePositions with prompt removal and prompt.moved across live and cold', async () => {
    const disposables = new DisposableStore();
    onTestFinished(() => disposables.dispose());
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('session-switch-sync');
    disposables.add(bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents)));
    const records: TranscriptWireRecord[] = [
      { type: 'prompt.enqueued', promptId: 'A', userMessageId: 'A', message: { role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'A' }] }, queueIndex: 0, appendTiming: 'agent_idle', revision: 0, time: 1_000 },
      {
        type: 'prompt.model_switch_queued',
        operationId: 'M',
        queueIndex: 1,
        entry: { placement: 'queued' },
        receipt: { operationId: 'M', state: 'pending', fromModel: 'm1', toModel: 'm2', mode: 'direct' },
        time: 1_001,
      },
      { type: 'prompt.enqueued', promptId: 'B', userMessageId: 'B', message: { role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'B' }] }, queueIndex: 2, appendTiming: 'agent_idle', revision: 0, time: 1_002 },
    ];
    for (const record of records) main.bus.emit(ev(record));
    const live = store.getAgent('main')!;
    expect(live.getMeta().modelSwitchQueuePositions).toEqual({ M: 1 });
    expect(live.getPrompt('B')?.queuePosition).toBe(2);

    const abortedA = { type: 'prompt.aborted', promptId: 'A', abortedAt: '2026-01-01T00:00:03.000Z', beforeStart: true, time: 1_003 };
    records.push(abortedA);
    main.bus.emit(ev(abortedA));
    expect(live.getMeta().modelSwitchQueuePositions).toEqual({ M: 0 });
    expect(live.getPrompt('B')?.queuePosition).toBe(1);

    const movedB = {
      type: 'prompt.moved',
      promptId: 'B',
      targetIndex: 0,
      queuedPromptIds: ['B', '\u0000model-switch:M'],
      movedAt: '2026-01-01T00:00:04.000Z',
      time: 1_004,
    };
    records.push(movedB);
    main.bus.emit(ev(movedB));
    expect(live.getMeta().modelSwitchQueuePositions).toEqual({ M: 1 });
    expect(live.getPrompt('B')?.queuePosition).toBe(0);

    const cold = new AgentTranscript('main');
    const adapter = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(cold);
    for (const record of records) reducer.apply(adapter.add(record));
    reducer.apply(adapter.finish());
    expect(cold.getMeta().modelSwitchQueuePositions).toEqual({ M: 1 });
    expect(cold.getPrompt('B')?.queuePosition).toBe(0);
  });

  it('keeps live prompt-bound controls through submitted and queued events on one message', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    const content = [{ type: 'text', text: 'continue' }];
    const runtimeControls = { model: 'example/model', thinking: 'max' };
    main.bus.emit(ev({ type: 'prompt.enqueued', promptId: 'bound-message', userMessageId: 'bound-message', execution: runtimeControls, message: { role: 'user', origin: { kind: 'user' }, content }, queueIndex: 0, time: 1 }));
    main.bus.emit(ev({ type: 'prompt.submitted', promptId: 'bound-message', userMessageId: 'bound-message', content, status: 'queued', createdAt: '2026-01-01T00:00:00.000Z' }));
    main.bus.emit(ev({ type: 'prompt.queued', promptId: 'bound-message', content }));
    expect(store.getAgent('main')?.getPrompt('bound-message')).toMatchObject({ runtimeControls, status: 'queued' });
    expect(store.getAgent('main')?.getPrompts()).toHaveLength(1);
    expect(store.getAgent('main')?.getItems()).toEqual([]);
    await binding.dispose();
  });

  it('retains scheduled prompts with their content and source when seeding on attach', async () => {
    const agents = new FakeAgents();
    agents.add('main', {
      prompts: {
        active: {
          id: 'p-cron',
          userMessageId: 'm-cron',
          createdAt: '2026-01-01T00:00:00.000Z',
          state: 'running',
          message: {
            role: 'user',
            origin: { kind: 'cron_job', jobId: 'j1', cron: '* * * * *', recurring: true, coalescedCount: 0, stale: false },
            content: [{ type: 'text', text: '<cron-fire jobId="j1"><prompt>nightly</prompt></cron-fire>' }],
          },
          revision: 1,
        },
        pending: [
          {
            id: 'p-cron-queued',
            userMessageId: 'm-cron-queued',
            createdAt: '2026-01-01T00:00:01.000Z',
            state: 'pending',
            message: {
              role: 'user',
              origin: { kind: 'cron_job', jobId: 'j2', cron: '0 * * * *', recurring: true, coalescedCount: 0, stale: false },
              content: [{ type: 'text', text: '<cron-fire jobId="j2"><prompt>hourly</prompt></cron-fire>' }],
            },
            revision: 1,
          },
          {
            id: 'p-user',
            userMessageId: 'm-user',
            createdAt: '2026-01-01T00:00:02.000Z',
            state: 'pending',
            message: { role: 'user', content: [{ type: 'text', text: 'later' }] },
            revision: 1,
          },
        ],
      },
    });
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    binding.seedPrompts('main');
    expect(store.getAgent('main')?.getPrompt('p-cron')).toMatchObject({ originKind: 'cron_job', status: 'running', content: [{ type: 'text', text: '<cron-fire jobId="j1"><prompt>nightly</prompt></cron-fire>' }] });
    expect(store.getAgent('main')?.getPrompt('p-cron-queued')).toMatchObject({ originKind: 'cron_job', status: 'queued', content: [{ type: 'text', text: '<cron-fire jobId="j2"><prompt>hourly</prompt></cron-fire>' }] });
    expect(store.getAgent('main')?.getPrompt('p-user')).toMatchObject({
      promptId: 'p-user',
      status: 'queued',
    });
    await binding.dispose();
  });

  it('preserves queue order and prompt-bound intent through move and fresh attachment seeds', async () => {
    const agents = new FakeAgents();
    const prompts = { pending: [
      { id: 'plain', userMessageId: 'plain', state: 'pending', queueIndex: 0,
        createdAt: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Plain message' }] } },
      { id: 'bound', userMessageId: 'bound', state: 'pending', queueIndex: 1,
        execution: { model: 'example/model', thinking: 'high', modelSwitchMode: 'fresh' },
        createdAt: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Selected model' }] } },
    ] };
    const main = agents.add('main', { prompts });
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    binding.seedPrompts('main');
    const before = new Map(store.getAgent('main')!.snapshot().prompts.map((prompt) => [prompt.promptId, prompt]));
    prompts.pending = [{ ...prompts.pending[1]!, queueIndex: 0 }, { ...prompts.pending[0]!, queueIndex: 1 }];
    main.bus.emit(ev({ type: 'prompt.moved', promptId: 'bound', queuedPromptIds: ['bound', 'plain'], movedAt: '2026-01-01T00:00:02.000Z' }));
    expect(store.getAgent('main')!.getPrompt('plain')?.runtimeControls).toBeUndefined();
    expect(store.getAgent('main')!.getPrompt('bound')?.runtimeControls).toEqual(before.get('bound')?.runtimeControls);
    binding.seedPrompts('main');
    const state = projectAgentTranscriptView(createViewState('s1'), 'main', store.getAgent('main')!.snapshot());
    expect(state.queuedPromptIds).toEqual(['bound', 'plain']);
    expect(store.getAgent('main')!.snapshot().prompts).toHaveLength(2);
    expect(store.getAgent('main')!.getItems()).toEqual([]);
    await binding.dispose();
  });

  it.each([true, false])('keeps cancellation beforeStart=%s through the live aborted/outcome pair and cold replay', async (beforeStart) => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    const records: TranscriptWireRecord[] = [{ type: 'prompt.enqueued', promptId: 'cancel-request', userMessageId: 'cancel-message',
      message: { id: 'cancel-message', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'Cancel fixture' }] },
      execution: { model: 'example/model' }, createdAt: '2026-01-01T00:00:00.000Z', time: 1000 }];
    if (!beforeStart) records.push({ type: 'prompt.launch_committed', promptId: 'cancel-request', time: 1100 },
      { type: 'turn.prompt', turnId: 0, promptId: 'cancel-request', origin: { kind: 'user' }, input: [{ type: 'text', text: 'Cancel fixture' }], managed: true, time: 1200 },
      { type: 'context.append_message', message: { id: 'cancel-message', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'Cancel fixture' }] }, time: 1250 });
    records.push({ type: 'prompt.aborted', promptId: 'cancel-request', beforeStart, abortedAt: '2026-01-01T00:00:01.000Z', time: 2000 },
      { type: 'prompt.outcome_committed', terminal: { promptId: 'cancel-request', turnId: beforeStart ? undefined : 0, state: 'cancelled' }, time: 2100 });
    try {
      for (const record of records) main.bus.emit(ev(record));
      const live = store.getAgent('main')!.snapshot();
      const cold = new AgentTranscript('main');
      const adapter = new TranscriptWireAdapter('main');
      const reducer = new TranscriptFactReducer(cold);
      for (const record of records) reducer.apply(adapter.add(record));
      expect(live.prompts[0]).toMatchObject({ status: 'aborted', abortedBeforeStart: beforeStart ? true : undefined,
        userMessageId: 'cancel-message', runtimeControls: { model: 'example/model' } });
      expect(cold.getPrompt('cancel-request')).toMatchObject({ status: 'aborted', abortedBeforeStart: beforeStart ? true : undefined });
      const project = (snapshot: AgentTranscriptSnapshot) => projectAgentTranscriptView(createViewState('s1'), 'main', snapshot);
      const liveView = project(live);
      const coldView = project(cold.snapshot());
      expect(liveView.queuedPromptIds).toEqual([]);
      if (beforeStart) {
        expect(liveView.blocks).toEqual([]);
        expect(coldView.blocks).toEqual([]);
      } else {
        expect(liveView.blocks.find(block => block.kind === 'user')).toMatchObject({ text: 'Cancel fixture', promptOutcome: { status: 'aborted', delivered: true } });
        expect(coldView.blocks.find(block => block.kind === 'user')).toMatchObject({ text: 'Cancel fixture', promptOutcome: { status: 'aborted', delivered: true } });
      }
    } finally { await binding.dispose(); }
  });

  it('settles an unlaunched queued prompt once from its durable outcome', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const changes: TranscriptChangeEvent[] = [];
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
      undefined,
      (event) => changes.push(event),
    );
    main.bus.emit(ev({
      type: 'prompt.enqueued', promptId: 'queued-outcome', userMessageId: 'queued-message',
      message: { origin: { kind: 'cron_job' }, content: [{ type: 'text', text: 'queued' }] },
      queueIndex: 2, createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const beforeOutcome = changes.length;
    main.bus.emit(ev({
      type: 'prompt.outcome_committed', time: Date.parse('2026-01-01T00:00:01.000Z'),
      terminal: { promptId: 'queued-outcome', state: 'cancelled' },
    }));
    const outcomeOps = changes.slice(beforeOutcome).flatMap((event) => event.ops);
    expect(outcomeOps).toHaveLength(1);
    expect(outcomeOps[0]).toMatchObject({ op: 'prompt.upsert', prompt: { promptId: 'queued-outcome', status: 'aborted', queuePosition: undefined } });
    expect(store.getAgent('main')?.getPrompt('queued-outcome')).toMatchObject({ status: 'aborted', queuePosition: undefined });
    await binding.dispose();
  });

  it.each(['completed', 'failed', 'cancelled', 'blocked'] as const)('publishes a durable %s outcome through the dispatcher into one canonical update', async (state) => {
    const disposables = new DisposableStore();
    onTestFinished(() => disposables.dispose());
    const wire = stubWire();
    const append = vi.spyOn(wire, 'appendRecord');
    const flush = vi.spyOn(wire, 'flush');
    const ix = createServices(disposables, {
      strict: true,
      base: [registerStateServices],
      additionalServices: (reg) => {
        reg.defineInstance(IWireService, wire);
        reg.definePartialInstance(IAgentBlobService, { offloadParts: async (parts) => parts });
        reg.define(IEventBus, EventBusService);
        reg.define(IEventDispatcher, EventDispatcherService);
      },
    });
    const agents = new FakeAgents();
    const main = agents.add('main');
    disposables.add(ix.get(IEventBus).subscribe((event) => main.bus.emit(event)));
    const store = new TranscriptStore('publication-session');
    const changes: TranscriptChangeEvent[] = [];
    const binding = bindSessionTranscript(store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
      undefined, (event) => changes.push(event));
    onTestFinished(() => binding.dispose());
    for (const [queueIndex, promptId] of ['target', 'adjacent'].entries()) {
      main.bus.emit(ev({
        type: 'prompt.enqueued', promptId, userMessageId: `${promptId}-message`, queueIndex,
        message: { origin: { kind: 'cron_job' }, content: [{ type: 'text', text: promptId }] },
        createdAt: '2026-01-01T00:00:00.000Z',
      }));
    }
    const beforeOutcome = changes.length;
    const outcome = new PromptOutcomeCommitted({ terminal: { promptId: 'target', state } });
    expect(eventSchema.parse({ ...outcome.serialize(), agentId: 'main', sessionId: 'publication-session' })).toMatchObject({ terminal: { promptId: 'target', state } });
    await ix.get(IEventDispatcher).dispatchDurably(outcome);
    expect(append).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalledOnce();
    const ops = changes.slice(beforeOutcome).flatMap((event) => event.ops);
    const status = state === 'cancelled' ? 'aborted' : state;
    expect(ops).toEqual([
      expect.objectContaining({
        op: 'prompt.upsert', prompt: expect.objectContaining({ promptId: 'target', status, queuePosition: undefined }),
      }),
      expect.objectContaining({
        op: 'prompt.upsert', prompt: expect.objectContaining({ promptId: 'adjacent', status: 'queued', queuePosition: 0 }),
      }),
    ]);
    expect(store.getAgent('main')?.getPrompt('target')).toMatchObject({ status, queuePosition: undefined });
    expect(store.getAgent('main')?.getPrompt('adjacent')).toMatchObject({ status: 'queued', queuePosition: 0 });
  });

  it('projects a durable tool-store update through the live bus, the resident snapshot, and a cold replay of that wire', async () => {
    const disposables = new DisposableStore();
    onTestFinished(() => disposables.dispose());
    const journal: TranscriptWireRecord[] = [];
    const wire = stubWire();
    vi.spyOn(wire, 'appendRecord').mockImplementation((record) => {
      journal.push(record as TranscriptWireRecord);
    });
    const ix = createServices(disposables, {
      strict: true,
      base: [registerStateServices],
      additionalServices: (reg) => {
        reg.defineInstance(IWireService, wire);
        reg.definePartialInstance(IAgentBlobService, { offloadParts: async (parts) => parts });
        reg.define(IEventBus, EventBusService);
        reg.define(IEventDispatcher, EventDispatcherService);
      },
    });
    ix.get(IAgentStateService).contributeState(todoKey);
    const agents = new FakeAgents();
    const main = agents.add('main');
    disposables.add(ix.get(IEventBus).subscribe((event) => main.bus.emit(event)));
    const store = new TranscriptStore('session_ecfe4970');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    onTestFinished(() => binding.dispose());
    const items = [{ title: 'RUNTIME-TODO-IDENTITY', status: 'in_progress' as const }];
    await ix.get(IEventDispatcher).dispatch(new ToolsUpdateStore({ key: 'todo', value: items }));

    expect(store.getAgent('main')?.getTodo('todo')?.items).toEqual(items);
    const project = (snapshot: AgentTranscriptSnapshot) =>
      projectAgentTranscriptView(createViewState('session_ecfe4970'), 'main', snapshot);
    expect(project(store.getAgent('main')!.snapshot()).todos).toEqual(items);

    const coldTranscript = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(coldTranscript);
    const coldAdapter = new TranscriptWireAdapter('main');
    for (const record of journal) coldReducer.apply(coldAdapter.add(record));
    expect(project(coldTranscript.snapshot()).todos).toEqual(items);
    expect(journal).toEqual([expect.objectContaining({ type: 'tools.update_store', key: 'todo', value: items })]);
  });

  it('projects a scheduled enqueue before the runtime list owns it, then moves and settles it', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    const content = [{ type: 'text', text: '<cron-fire jobId="job-1"><prompt>Controller self-check</prompt></cron-fire>' }];
    main.bus.emit(ev({ type: 'prompt.enqueued', promptId: 'scheduled-1', userMessageId: 'scheduled-1', message: { origin: { kind: 'cron_job' }, content }, queueIndex: 1, createdAt: '2026-01-01T00:00:00.000Z' }));
    main.bus.emit(ev({ type: 'prompt.moved', promptId: 'user-1', queuedPromptIds: ['user-1', 'scheduled-1'], movedAt: '2026-01-01T00:00:01.000Z' }));
    expect(store.getAgent('main')?.getPrompt('scheduled-1')).toMatchObject({ originKind: 'cron_job', content, status: 'queued', queuePosition: 1 });
    main.bus.emit(ev({ type: 'prompt.launch_committed', promptId: 'scheduled-1' }));
    expect(store.getAgent('main')?.getPrompt('scheduled-1')).toMatchObject({ originKind: 'cron_job', content, status: 'running' });
    main.bus.emit(ev({ type: 'prompt.outcome_committed', time: Date.parse('2026-01-01T00:00:02.000Z'), terminal: { promptId: 'scheduled-1', state: 'completed' } }));
    expect(store.getAgent('main')?.getPrompt('scheduled-1')).toMatchObject({ originKind: 'cron_job', content, status: 'completed', finishedAt: '2026-01-01T00:00:02.000Z' });
    await binding.dispose();
  });

  it.each(['queue', 'steer', 'idle'] as const)('carries a scheduled %s mode through enqueue, move and completion', async (deliveryMode) => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(store, fakeSession(new SessionInteractionService(new TestSessionStateService()), agents));
    const content = [{ type: 'text', text: '<cron-fire jobId="job-1"><prompt>Controller self-check</prompt></cron-fire>' }];
    main.bus.emit(ev({
      type: 'prompt.enqueued',
      promptId: 'scheduled-1',
      userMessageId: 'scheduled-1',
      message: { origin: { kind: 'cron_job', deliveryMode }, content },
      queueIndex: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    expect(store.getAgent('main')?.getPrompt('scheduled-1')).toMatchObject({ originKind: 'cron_job', originDeliveryMode: deliveryMode });
    // Neither of these records carries an origin, so the mode has to ride on
    // the stored prompt rather than be re-read from them.
    main.bus.emit(ev({ type: 'prompt.moved', promptId: 'scheduled-1', queuedPromptIds: ['scheduled-1'], movedAt: '2026-01-01T00:00:01.000Z' }));
    expect(store.getAgent('main')?.getPrompt('scheduled-1')).toMatchObject({ originDeliveryMode: deliveryMode });
    main.bus.emit(ev({ type: 'prompt.launch_committed', promptId: 'scheduled-1' }));
    main.bus.emit(ev({ type: 'prompt.completed', promptId: 'scheduled-1', reason: 'completed', finishedAt: '2026-01-01T00:00:02.000Z' }));
    expect(store.getAgent('main')?.getPrompt('scheduled-1')).toMatchObject({ originDeliveryMode: deliveryMode, status: 'completed' });
    await binding.dispose();
  });

  it('projects live prompt queue timing through the live adapter', async () => {
    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );

    main.bus.emit(
      ev({
        type: 'prompt.queued',
        promptId: 'p1',
        content: [{ type: 'text', text: 'later' }],
        queueLength: 1,
        appendTiming: 'tasks_done',
        revision: 1,
      }) as unknown as Event2<any>,
    );
    main.bus.emit(
      ev({
        type: 'prompt.timing_changed',
        promptId: 'p1',
        appendTiming: 'subagents_done',
        revision: 2,
        changedAt: '2026-01-01T00:00:01.000Z',
      }) as unknown as Event2<any>,
    );

    expect(store.getAgent('main')?.getPrompt('p1')).toMatchObject({
      status: 'queued',
      appendTiming: 'subagents_done',
      revision: 2,
      content: [{ type: 'text', text: 'later' }],
    });
    await binding.dispose();
  });

  it('stops projecting for an agent once it is disposed', async () => {
    const agents = new FakeAgents();
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );

    const sub = agents.add('sub-1');
    sub.bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' }, prompt: 'scan' }));
    expect(store.getAgent('sub-1')?.getItems()).toHaveLength(1);

    agents.remove('sub-1');
    sub.bus.emit(ev({ type: 'turn.ended', turnId: 0, reason: 'completed' }));
    expect(store.getAgent('sub-1')?.getItems()[0]).toMatchObject({ kind: 'turn', state: 'running' });
    await binding.dispose();
  });

  it('projects an unanchored canonical delivery onto the unknown-header turn without duplicating it', async () => {
    const records = [
      { type: 'turn.started', time: 1_000, turnId: 0, origin: { kind: 'user' } },
      {
        type: 'context.append_message',
        time: 1_500,
        delivery: {
          deliveryId: 'delivery-open', messageId: 'prompt-open', turnId: 0, stepId: 'step-1', step: 1,
          deliveredAt: new Date(1_500).toISOString(), origin: 'user',
        },
        message: {
          id: 'prompt-open',
          role: 'user',
          content: [{ type: 'text', text: 'opening prompt' }],
          toolCalls: [],
          origin: { kind: 'user' },
        },
      },
      { type: 'turn.ended', time: 2_000, turnId: 0, reason: 'completed' },
    ] as const;
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    for (const record of records) coldReducer.apply(coldAdapter.add(record));
    coldReducer.apply(coldAdapter.finish());

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    for (const record of records) main.bus.emit(record as unknown as Event2<any>);

    const live = store.getAgent('main')!;
    const liveFrames = live.getTurn('t0')?.steps.flatMap((step) => step.frames) ?? [];
    const coldFrames = cold.getTurn('t0')?.steps.flatMap((step) => step.frames) ?? [];
    const liveDelivery = liveFrames.filter(
      (frame) => frame.kind === 'text' && (frame as { frameId: string }).frameId === 'prompt-open',
    );
    const coldDelivery = coldFrames.filter(
      (frame) => frame.kind === 'text' && (frame as { frameId: string }).frameId === 'prompt-open',
    );
    expect(liveDelivery).toHaveLength(1);
    expect(liveDelivery).toEqual(coldDelivery);
    expect(liveDelivery[0]).toMatchObject({
      kind: 'text',
      role: 'user',
      text: 'opening prompt',
      delivery: {
        deliveryId: 'delivery-open',
        messageId: 'prompt-open',
        turnId: 't0',
        stepId: 'step-1',
        step: 1,
        deliveredAt: new Date(1_500).toISOString(),
        origin: 'user',
      },
    });
    expect(live.getTurn('t0')?.steps).toHaveLength(1);
    await binding.dispose();
  });

  it('fills the managed opening header prompt and delivery from its canonical echo without a same-id user frame', async () => {
    const records = [
      {
        type: 'turn.prompt',
        time: 900,
        turnId: 0,
        promptId: 'prompt-open',
        managed: true,
        input: [{ type: 'text', text: 'opening prompt' }],
        origin: { kind: 'user' },
      },
      { type: 'turn.started', time: 1_000, turnId: 0, origin: { kind: 'user' } },
      {
        type: 'context.append_message',
        time: 1_500,
        delivery: {
          deliveryId: 'delivery-open', messageId: 'prompt-open', turnId: 0, stepId: 'step-1', step: 1,
          deliveredAt: new Date(1_500).toISOString(), origin: 'user',
        },
        message: {
          id: 'prompt-open',
          role: 'user',
          content: [{ type: 'text', text: 'opening prompt' }],
          toolCalls: [],
          origin: { kind: 'user' },
        },
      },
      { type: 'turn.ended', time: 2_000, turnId: 0, reason: 'completed' },
    ] as const;
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => cold.getTurn(turnId),
    });
    for (const record of records) coldReducer.apply(coldAdapter.add(record));
    coldReducer.apply(coldAdapter.finish());

    const agents = new FakeAgents();
    const main = agents.add('main');
    const store = new TranscriptStore('s1');
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
    );
    for (const record of records) main.bus.emit(record as unknown as Event2<any>);

    const live = store.getAgent('main')!;
    expect(live.snapshot()).toEqual(cold.snapshot());
    const turn = live.getTurn('t0')!;
    expect(turn.prompt).toBe('opening prompt');
    expect(turn.delivery).toMatchObject({
      deliveryId: 'delivery-open',
      messageId: 'prompt-open',
      turnId: 't0',
      stepId: 'step-1',
      step: 1,
      deliveredAt: new Date(1_500).toISOString(),
      origin: 'user',
    });
    expect(turn.message).toMatchObject({ messageId: 'prompt-open' });
    const frames = turn.steps.flatMap((step) => step.frames);
    const sameIdUserFrames = frames.filter(
      (frame) => frame.kind === 'text' && (frame as { frameId: string }).frameId === 'prompt-open',
    );
    expect(sameIdUserFrames).toHaveLength(0);
    await binding.dispose();
  });

  it('deduplicates wire and live terminal turn.upserts while preserving the backfilled header', async () => {
    const agents = new FakeAgents();
    const store = new TranscriptStore('s1');
    const ops: TranscriptOperation[] = [];
    const binding = bindSessionTranscript(
      store,
      fakeSession(new SessionInteractionService(new TestSessionStateService()), agents),
      undefined,
      (event) => ops.push(...event.ops),
    );
    const main = agents.add('main');

    store.ensureAgent('main').apply([
      {
        op: 'attachment.upsert',
        attachment: {
          attachmentId: 'att_1',
          mediaType: 'image/*',
          name: 'shot.png',
          source: { kind: 'file', fileId: 'f_1' },
        },
      },
      {
        op: 'turn.upsert',
        turn: {
          kind: 'turn',
          turnId: 't0',
          ordinal: 0,
          state: 'running',
          origin: { kind: 'user' },
          prompt: 'hi',
          attachmentIds: ['att_1'],
          startedAt: '2026-08-04T00:00:00.000Z',
        },
      },
    ]);

    main.bus.emit(
      ev({ type: 'turn.ended', time: 1_700_000_000_000, turnId: 0, reason: 'completed' }),
    );

    const terminal = ops.filter((op) => op.op === 'turn.upsert');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({
      turn: {
        turnId: 't0',
        state: 'completed',
        origin: { kind: 'user' },
        prompt: 'hi',
        attachmentIds: ['att_1'],
        startedAt: '2026-08-04T00:00:00.000Z',
        endedAt: '2023-11-14T22:13:20.000Z',
      },
    });
    expect(store.getAgent('main')?.getTurn('t0')).toMatchObject({
      state: 'completed',
      prompt: 'hi',
      attachmentIds: ['att_1'],
    });
    await binding.dispose();
  });

  it('seeds child interactions on both the owner and main transcript after owner backfill', async () => {
    const interactions = new SessionInteractionService(new TestSessionStateService());
    interactions.enqueue({ id: 'q-main', kind: 'question', payload: { toolCallId: 'call_main' }, origin: { agentId: 'main', turnId: 0 } });
    interactions.enqueue({ id: 'q-sub', kind: 'question', payload: { toolCallId: 'call_sub' }, origin: { agentId: 'sub-1', turnId: 0 } });

    const store = new TranscriptStore('s1');
    const byAgent = new Map<string, TranscriptOperation[]>();
    const binding = bindSessionTranscript(store, fakeSession(interactions), undefined, (event) => {
      byAgent.set(event.agentId, [...(byAgent.get(event.agentId) ?? []), ...event.ops]);
    });

    binding.seedPendingInteractions('main');
    expect([...byAgent.keys()]).toEqual(['main']);

    binding.seedPendingInteractions('sub-1');
    expect([...byAgent.keys()].toSorted()).toEqual(['main', 'sub-1']);
    expect(store.getAgent('main')?.getInteraction('q-sub')?.state).toBe('pending');
    expect(store.getAgent('sub-1')?.getInteraction('q-sub')?.state).toBe('pending');

    interactions.respond('q-sub', { answers: {} });
    expect(store.getAgent('main')?.getInteraction('q-sub')?.state).toBe('answered');
    expect(store.getAgent('sub-1')?.getInteraction('q-sub')?.state).toBe('answered');
    await binding.dispose();
  });

  it('defers pendings created before their owning agent is seeded', async () => {
    const interactions = new SessionInteractionService(new TestSessionStateService());
    const store = new TranscriptStore('s1');
    const byAgent = new Map<string, TranscriptOperation[]>();
    const binding = bindSessionTranscript(store, fakeSession(interactions), undefined, (event) => {
      byAgent.set(event.agentId, [...(byAgent.get(event.agentId) ?? []), ...event.ops]);
    });

    interactions.enqueue({ id: 'q-sub', kind: 'question', payload: { toolCallId: 'call_sub' }, origin: { agentId: 'sub-1', turnId: 0 } });
    expect(byAgent.size).toBe(0);

    binding.seedPendingInteractions('main');
    expect(byAgent.size).toBe(0);

    binding.seedPendingInteractions('sub-1');
    expect([...byAgent.keys()].toSorted()).toEqual(['main', 'sub-1']);
    await binding.dispose();
  });

  it('announces pendings from live-created agents immediately (their liveAdapter is complete)', async () => {
    const agents = new FakeAgents();
    const interactions = new SessionInteractionService(new TestSessionStateService());
    const store = new TranscriptStore('s1');
    const byAgent = new Map<string, TranscriptOperation[]>();
    const binding = bindSessionTranscript(store, fakeSession(interactions, agents), undefined, (event) => {
      byAgent.set(event.agentId, [...(byAgent.get(event.agentId) ?? []), ...event.ops]);
    });

    agents.add('sub-1');
    interactions.enqueue({ id: 'q1', kind: 'question', payload: { toolCallId: 'call_q1' }, origin: { agentId: 'sub-1', turnId: 0 } });
    expect([...byAgent.keys()].toSorted()).toEqual(['main', 'sub-1']);
    await binding.dispose();
  });

  it('subscribes the bus for an agent whose liveAdapter was seeded before its handle existed', async () => {
    const agents = new FakeAgents();
    const interactions = new SessionInteractionService(new TestSessionStateService());
    interactions.enqueue({ id: 'q-sub', kind: 'question', payload: { toolCallId: 'call_sub' }, origin: { agentId: 'sub-1', turnId: 0 } });
    const store = new TranscriptStore('s1');
    const byAgent = new Map<string, TranscriptOperation[]>();
    const binding = bindSessionTranscript(store, fakeSession(interactions, agents), undefined, (event) => {
      byAgent.set(event.agentId, [...(byAgent.get(event.agentId) ?? []), ...event.ops]);
    });

    binding.seedPendingInteractions('sub-1');
    expect(byAgent.get('sub-1')?.map((op) => op.op)).toEqual(['interaction.upsert']);
    expect(byAgent.get('main')?.map((op) => op.op)).toEqual(['interaction.upsert']);

    const sub = agents.add('sub-1');
    sub.bus.emit(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    expect(byAgent.get('sub-1')!.length).toBeGreaterThan(1);
    await binding.dispose();
  });

  it.each([1_000, 1_001])('materializes the first subagent spawn at %s and preserves its replayed terminal', (spawnedAt) => {
    const liveTx = new AgentTranscript('main');
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const wireTx = new AgentTranscript('main');
    const wireReducer = new TranscriptFactReducer(wireTx);
    const wireAdapter = new TranscriptWireAdapter('main', { task: (id) => wireTx.getTask(id) });
    const spawned = {
      type: 'subagent.spawned',
      subagentId: 'child-1',
      subagentName: 'worker',
      name: 'investigator',
      description: 'Inspect files',
      parentToolCallId: 'call-agent',
      runInBackground: true,
      taskId: 'task-1',
      time: spawnedAt,
    };
    const started = { type: 'subagent.started', subagentId: 'child-1', taskId: 'task-1', time: spawnedAt };
    const records = [
      {
        type: 'task.started',
        info: {
          taskId: 'task-1', kind: 'agent', agentId: 'child-1', status: 'running',
          profile: 'worker', collaborationTaskName: 'investigator',
          description: 'Inspect files', detached: true, startedAt: 1_000, endedAt: null,
        },
        time: 1_000,
      },
      spawned,
      started,
    ];
    for (const record of records) {
      liveTx.apply(liveAdapter.map(ev(record)));
      wireReducer.apply(wireAdapter.add(record as TranscriptWireRecord));
    }
    const expected = {
      taskId: 'task-1', kind: 'subagent', state: 'running', agentId: 'child-1',
      name: 'investigator', subagentName: 'worker', description: 'Inspect files', detached: true,
    };
    expect(liveTx.getTask('task-1')).toMatchObject(expected);
    expect(wireTx.getTask('task-1')).toMatchObject(expected);

    const completed = {
      type: 'subagent.completed', subagentId: 'child-1', taskId: 'task-1',
      resultSummary: 'Done', time: 2_000,
    };
    for (const record of [completed, spawned, started]) {
      wireReducer.apply(wireAdapter.add(record as TranscriptWireRecord));
    }
    expect(wireTx.getTask('task-1')).toMatchObject({ state: 'completed', resultSummary: 'Done' });
  });

  it.each([false, true])(
    'keeps task terminal after producer events across dual projection when recordRun is gated (failed=%s)',
    async (failed) => {
      const { createAgentToolContext, createAgentLifecycleStub } = await import('./helpers/agentToolFixture');
      const lifecycle = createAgentLifecycleStub({
        createAgentIds: ['agent-child'],
        runCompletion: async () => {
          if (failed) throw new Error('failed immediately');
          return { summary: 'finished immediately' };
        },
      });
      const ctx = createAgentToolContext(lifecycle);
      const captureTasks = ctx.get(IEventBus).subscribe((event) => {
        if (event.type.startsWith('task.')) lifecycle.publishedEvents.push(event);
      });
      onTestFinished(async () => {
        await captureTasks.dispose();
        await ctx.dispose();
      });
      const tasks = ctx.get(IAgentTaskService);
      const gate = deferred<void>();
      const entered = deferred<void>();
      const dispatch = ctx.get(ISessionDispatchService);
      const recordRun = dispatch.recordRun.bind(dispatch);
      vi.spyOn(dispatch, 'recordRun').mockImplementation(async (agentId, taskId) => {
        await tasks.wait(taskId, 10);
        entered.resolve();
        await gate.promise;
        await recordRun(agentId, taskId);
      });

      const tool = ctx.get(IAgentToolRegistryService).resolve('AgentRun');
      expect(tool).toBeDefined();
      const pending = executeAgentTool(tool!, { prompt: 'Investigate', description: 'Find cause', background: true });
      await entered.promise;
      gate.resolve();
      const result = await pending;
      expect(result.isError).toBeFalsy();

      if (typeof result.output !== 'string') throw new TypeError('expected string output');
      const taskId = result.output.match(/task_id: (agent-[0-9a-z]{8})/)?.[1];
      expect(taskId).toBeDefined();

      await vi.waitFor(() => {
        expect(tasks.getTask(taskId!)?.status).toBe(failed ? 'failed' : 'completed');
        expect(lifecycle.publishedEvents.filter((event) =>
          event.type === 'task.started' || event.type === 'task.terminated' || event.type === 'task.settlement_ready'))
          .toEqual([
            expect.objectContaining({
              type: 'task.started',
              info: expect.objectContaining({ taskId, status: 'running' }),
            }),
            expect.objectContaining({
              type: 'task.terminated',
              info: expect.objectContaining({ taskId, status: failed ? 'failed' : 'completed' }),
            }),
            expect.objectContaining({
              type: 'task.settlement_ready',
              info: expect.objectContaining({ taskId, status: failed ? 'failed' : 'completed' }),
            }),
          ]);
      });

      const decisive = lifecycle.publishedEvents
        .filter((event) => event.type.startsWith('subagent.'))
        .map((event) => event.type);
      expect(decisive).toEqual(failed
        ? ['subagent.spawned', 'subagent.started']
        : ['subagent.spawned', 'subagent.started', 'subagent.completed']);

      const liveTx = new AgentTranscript('main');
      const liveAdapter = new AgentTranscriptLiveAdapter('main');
      const wireTx = new AgentTranscript('main');
      const wireReducer = new TranscriptFactReducer(wireTx);
      const wireAdapter = new TranscriptWireAdapter('main', {
        turn: (turnId) => wireTx.getTurn(turnId),
        task: (id) => wireTx.getTask(id),
      });
      for (const event of lifecycle.publishedEvents) {
        const record = { type: event.type, ...payloadOf(event) } as unknown as LiveAdapterBusEvent;
        void liveTx.apply(liveAdapter.map(record));
        wireReducer.apply(wireAdapter.add(record as unknown as TranscriptWireRecord));
      }
      expect.soft(liveTx.getTask(taskId!)?.state).toBe(failed ? 'failed' : 'completed');
      expect.soft(wireTx.getTask(taskId!)?.state).toBe(failed ? 'failed' : 'completed');
    },
  );
});

function payloadOf(event: Event2): Record<string, unknown> {
  const { type: _type, ...rest } = event as unknown as Record<string, unknown>;
  return rest;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
} {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function executeAgentTool(
  tool: NonNullable<ReturnType<IAgentToolRegistryService['resolve']>>,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; output?: unknown }> {
  const resolved = args['model_alias'] === undefined ? { ...args, model_alias: 'mock-model' } : args;
  const execution = await tool.resolveExecution(resolved as never);
  if (execution.isError === true) return execution;
  return execution.execute({
    turnId: 0,
    toolCallId: 'call_agent',
    signal: new AbortController().signal,
  } as never);
}


describe('durable transcript residency', () => {
  it('releases completed tool bodies but preserves adapter routing, undo anchors, and fact deduplication', () => {
    const transcript = new AgentTranscript('main');
    const adapter = new TranscriptWireAdapter('main', { turn: (id) => transcript.getTurn(id), tool: (id) => transcript.getToolCall(id), task: (id) => transcript.getTask(id) });
    const reducer = new TranscriptFactReducer(transcript);
    const samples: { rounds: number; resident: number; toolBytes: number }[] = [];
    let firstFacts: ReturnType<TranscriptWireAdapter['add']> = [];
    for (let index = 0; index < 80; index += 1) {
      const records = [
        { type: 'turn.prompt', turnId: index, promptId: `p${index}`, input: [{ type: 'text', text: 'tool round' }], origin: { kind: 'user' }, time: 1000 + index * 1000 },
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: index, step: 1, uuid: `s${index}` } },
        { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: index, stepUuid: `s${index}`, uuid: `f${index}`, toolCallId: `c${index}`, name: 'Read', args: { path: 'synthetic' } } },
        { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${index}`, result: { output: `${index}:${'x'.repeat(256 << 10)}`, isError: false } } },
        { type: 'turn.ended', turnId: index, reason: 'completed', time: 1999 + index * 1000 },
      ];
      for (const record of records) {
        const facts = adapter.add(record);
        if (index === 0) firstFacts.push(...facts);
        reducer.apply(facts);
      }
      const durable = transcript.snapshot();
      const released = transcript.releaseDurableHistory(durable, { tailTurns: 20, maxBytes: 16 << 20 });
      adapter.releaseDurableTurns(released);
      if ((index + 1) % 20 === 0) {
        samples.push({ rounds: index + 1, resident: transcript.residentReport().estimatedBytes,
          toolBytes: adapter.checkpoint().tools.reduce((total, [, tool]) => total + JSON.stringify(tool.frame.output ?? '').length, 0) });
      }
    }
    console.log('[durable-tool-residency]', samples);
    expect(samples.map((sample) => sample.toolBytes)).toEqual([5242970, 5243020, 5243060, 5243100]);
    expect(samples.every((sample) => sample.resident < (16 << 20))).toBe(true);
    const checkpoint = adapter.checkpoint();
    expect(checkpoint.turns).toHaveLength(80);
    expect(checkpoint.undoAnchors).toHaveLength(80);
    expect(checkpoint.messageProjection?.frames).toHaveLength(80);
    expect(reducer.apply(firstFacts).acceptedOperations).toEqual([]);
    const late = adapter.add({ type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'c0', result: { output: 'late result', isError: false } } });
    expect(late.flatMap((fact) => fact.operations)).toContainEqual(expect.objectContaining({ op: 'frame.upsert', turnId: 't0', stepId: 's0', frame: expect.objectContaining({ toolCallId: 'c0', output: 'late result' }) }));
    expect(adapter.checkpoint().tools.find(([id]) => id === 'c0')?.[1].frame.output).toBeUndefined();
    const undo = adapter.add({ type: 'context.undo', count: 80 });
    expect(undo.flatMap((fact) => fact.operations).find((operation) => operation.op === 'items.remove')).toMatchObject({ ids: expect.arrayContaining(['t0', 't79']) });
  });
});
