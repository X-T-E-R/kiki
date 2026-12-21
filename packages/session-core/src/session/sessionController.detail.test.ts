import { describe, expect, it, vi } from 'vitest';

import type { SessionSnapshotResponse } from '@kiki/protocol';
import { RPCError, type SessionViewFacade, type SessionViewSignal, type SessionViewTranscriptDetail } from '@kiki/klient/session-view';
import { HttpSessionViews } from '../../../klient/src/transports/http/session-view';
import {
  applyOperation,
  EMPTY_AGENT_STATE,
  rebindTurnContentRefs,
  transcriptTurnSchema,
  type AgentTranscriptSnapshot,
  type ContentRef,
  type TranscriptEvent,
  type TranscriptFrame,
  type TranscriptOperation,
  type TranscriptTask,
  type TranscriptTurn,
} from '@kiki/transcript';
import { boundedEntity, ContentChangedError, readContentSegment } from '../../../kap-server/src/transport/klient/boundedContent';

import type { SessionTransport } from '../transport';
import { SessionController } from './sessionController';
import { readInHistoryLane } from './historyReadLane';
import type { ShellBlock, UserBlock } from './transcript';
import { transcriptDetailKey } from './transcript';
import { emptySnapshot, FIXED_AT, opsEvent, resetEvent } from './__fixtures__/canonicalTranscript';
import {
  TEST_SESSION as session,
  contentRef,
  makeStep,
  makeTurn,
  shellTaskItem,
  snapshotResponse,
  taskRefItem,
  textFrame,
  toolFrame,
  transcriptPage,
} from './__fixtures__/sessionTestBuilders';

const shellTask = (outputTail: string, truncated: boolean): TranscriptTask => shellTaskItem('task-shell', {
  outputTail,
  ...(truncated ? { detailRef: { kind: 'task' as const, taskId: 'task-shell' } } : {}),
});

const stateOf = (controller: SessionController, agentId: string) =>
  agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);

const taskTextRef = (taskId = 'task-shell', revision = 'r1', offset = 3, total = 6): ContentRef =>
  contentRef({ kind: 'task', id: taskId }, { revision, path: ['outputTail'], kind: 'text', offset, total });

function windowed(overrides: Partial<AgentTranscriptSnapshot> = {}): AgentTranscriptSnapshot {
  return emptySnapshot({
    items: [{ kind: 'taskref', refId: 'ref-shell', taskId: 'task-shell', at: FIXED_AT }] as AgentTranscriptSnapshot['items'],
    tasks: [shellTask('…tail line', true)],
    globalCoverage: {
      version: 1,
      tasks: { returned: 64, total: 70, hasMore: true },
      attachments: { returned: 0, total: 0, hasMore: false },
      prompts: { returned: 1, total: 1, hasMore: false },
    },
    ...overrides,
  });
}

function harness(detail: SessionViewFacade['transcript']['detail'], content?: SessionViewFacade['transcript']['content'], entities?: SessionViewFacade['transcript']['entities'], publicationScheduler?: import('./sessionController').PublicationScheduler, connection: SessionTransport = {} as SessionTransport) {
  let signal: ((value: SessionViewSignal) => void) | undefined;
  const view = {
    snapshot: vi.fn(async () => ({ as_of_seq: 1, epoch: 'e', session, in_flight_turn: null }) as unknown as SessionSnapshotResponse),
    transcript: { page: vi.fn(), catchUp: vi.fn(), detail, content, entities },
    subscribe: (_input: unknown, onSignal: (value: SessionViewSignal) => void) => {
      signal = onSignal;
      return { updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} };
    },
  } as unknown as SessionViewFacade;
  const scheduler = { schedule: (callback: () => void) => { callback(); return 0; }, cancel: () => {} };
  const controller = new SessionController(connection, view, 'session_test', { scheduler: publicationScheduler ?? scheduler });
  const deliver = (event: Parameters<SessionController['handleTranscript']>[0]) => {
    signal!({ type: 'transcript', event, generation: 1 });
  };
  const publish = (event: Parameters<SessionController['handleTranscript']>[0]) => {
    deliver(event);
    controller.flushFrames();
  };
  return { controller, deliver, publish, view };
}

const shellOf = (controller: SessionController) =>
  controller.getState().blocks.find((block): block is ShellBlock => block.kind === 'shell');

function taskDetail(outputTail: string): SessionViewTranscriptDetail {
  return { session_id: 'session_test', agent_id: 'main', kind: 'task', task: shellTask(outputTail, false) } as SessionViewTranscriptDetail;
}

describe('SessionController transcript detail', () => {
  it('shares three history slots per connection and removes cancelled waiters before dispatch', async () => {
    const connection = {};
    let active = 0;
    let peak = 0;
    const finish: (() => void)[] = [];
    const read = vi.fn(() => new Promise<void>(resolve => {
      active += 1; peak = Math.max(peak, active);
      finish.push(() => { active -= 1; resolve(); });
    }));
    const aborters = Array.from({ length: 6 }, () => new AbortController());
    const reads = aborters.map(aborter => readInHistoryLane(connection, read, aborter.signal).catch(error => error));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    aborters[4]!.abort();
    finish.shift()!();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
    expect(peak).toBe(3);
    while (finish.length > 0) { finish.shift()!(); await Promise.resolve(); }
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(5));
    while (finish.length > 0) finish.shift()!();
    const settled = await Promise.all(reads);
    expect(settled[4]).toMatchObject({ name: 'AbortError' });
    expect(active).toBe(0);
  });

  it('dispatches three queued stale older-page recoveries once each and releases failed or cancelled reads', async () => {
    const connection = {} as SessionTransport;
    type Page = Awaited<ReturnType<SessionViewFacade['transcript']['page']>>;
    const turn = makeTurn('t0', 0, { prompt: 'Saved opening', stepsPartial: true });
    const response = transcriptPage('main', [{ ...turn, stepsPartial: undefined }]);
    const stale = transcriptPage('main', [], { has_more: true, coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source: 'cold', readiness: 'partial', stale: { reason: 'source_changed', retry: 'authoritative' } } });
    const scopes = Array.from({ length: 3 }, () => {
      const scope = harness(undefined, undefined, undefined, undefined, connection);
      const pending: Array<{ resolve: (page: Page) => void; reject: (error: Error) => void; signal?: AbortSignal }> = [];
      vi.mocked(scope.view.transcript.page).mockImplementation((_input, options) => new Promise((resolve, reject) => { pending.push({ resolve, reject, signal: options?.signal }); }));
      return { ...scope, pending, aborter: new AbortController() };
    });
    const release: Array<() => void> = [];
    let recoveries: ReturnType<SessionController['loadOlderHistory']>[] = [];
    let blockers: Promise<void>[] = [];
    try {
      for (const scope of scopes) { await scope.controller.open(); scope.publish(resetEvent('main', emptySnapshot({ items: [turn] }), 2, true)); }
      recoveries = scopes.map(scope => scope.controller.loadOlderHistory('main', scope.aborter.signal));
      await vi.waitFor(() => expect(scopes.map(scope => scope.pending.length)).toEqual([1, 1, 1]));
      blockers = scopes.map(() => readInHistoryLane(connection, () => new Promise<void>(resolve => { release.push(resolve); })));
      for (const scope of scopes) scope.pending[0]!.resolve(stale);
      await vi.waitFor(() => expect(release).toHaveLength(3));
      await new Promise(resolve => setTimeout(resolve, 0));
      for (const done of release) done();
      await Promise.all(blockers);
      await vi.waitFor(() => expect(scopes.map(scope => scope.pending.length)).toEqual([2, 2, 2]));
      for (const scope of scopes) expect(vi.mocked(scope.view.transcript.page).mock.calls[1]?.[0]).toMatchObject({ beforeTurn: 't0', beforeItem: undefined });
      scopes[0]!.pending[1]!.resolve(response);
      scopes[1]!.pending[1]!.reject(new Error('Authoritative read failed'));
      scopes[2]!.aborter.abort();
      expect(scopes[2]!.pending[1]!.signal?.aborted).toBe(true);
      scopes[2]!.pending[1]!.resolve(response);
      expect((await Promise.all(recoveries)).map(result => result.kind)).toEqual(['exhausted', 'failed', 'cancelled']);
      expect(scopes[1]!.controller.getState().olderError).toBe('Authoritative read failed');
      let dispatched = 0;
      await Promise.all(scopes.map(() => readInHistoryLane(connection, async () => { dispatched += 1; })));
      expect(dispatched).toBe(3);
    } finally {
      for (const scope of scopes) { scope.aborter.abort(); for (const pending of scope.pending) pending.resolve(response); }
      for (const done of release) done();
      await Promise.all([...blockers, ...recoveries]);
      for (const scope of scopes) scope.controller.close();
    }
  });

  it.each(['main', 'child'] as const)('rebinds an orphan %s opening and its structural indices without attaching fresh refs to old suffix positions', async agentId => {
    const source = { kind: 'turn' as const, id: 't1' };
    const canonical = makeTurn('t1', 1, {
      promptId: 'prompt', prompt: 'Recovered opening', startedAt: FIXED_AT,
      steps: Array.from({ length: 18 }, (_, ordinal) => makeStep(`s${ordinal}`, 't1', ordinal,
        Array.from({ length: 12 }, (_, frame) => textFrame(`f${ordinal}-${frame}`, `body ${ordinal}-${frame}`)))),
    });
    const orphan: TranscriptTurn = { ...canonical, origin: { kind: 'other' }, promptId: undefined, prompt: undefined, startedAt: undefined, steps: canonical.steps.slice(10) };
    const recovered = rebindTurnContentRefs(boundedEntity(canonical, source, 12_000, agentId));
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => readContentSegment(canonical, ref));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage(agentId, [recovered], { coverage: { kind: 'tail', hasMoreOlder: false } }));
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('orphan-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [orphan], olderCursor: 'opening' }), 2, true));
    try {
      expect(await controller.loadOlderMessages(agentId)).toBe(true);
      const lease = controller.beginContentRead(agentId, source, ['steps']);
      try { await vi.waitFor(() => expect(controller.contentRefsFor(agentId, source).filter(ref => ref.path[0] === 'steps')).toEqual([])); }
      finally { lease.release(); }
      const state = stateOf(controller, agentId);
      for (const text of ['Recovered opening', 'body 0-0', 'body 17-11']) expect(state.blocks.some(block => 'text' in block && block.text === text)).toBe(true);
      expect(Object.values(state.detailLoads).some(load => load.status === 'error')).toBe(false);
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('restores canonical %s step ordinals before continuing refs from a locally numbered orphan suffix', async agentId => {
    const source = { kind: 'turn' as const, id: 't1' };
    const canonical = makeTurn('t1', 1, {
      prompt: 'opening', startedAt: FIXED_AT,
      steps: Array.from({ length: 7 }, (_, ordinal) => makeStep(`s${ordinal}`, 't1', ordinal,
        Array.from({ length: 24 }, (_, frame) => textFrame(`f${ordinal}-${frame}`, `saved ${ordinal}-${frame}`)))),
    });
    const orphan: TranscriptTurn = { ...canonical, prompt: undefined, startedAt: undefined, origin: { kind: 'other' },
      steps: canonical.steps.slice(4).map((step, ordinal) => ({ ...step, ordinal, frames: step.frames.slice(-8) })) };
    const recovered = rebindTurnContentRefs(boundedEntity(canonical, source, undefined, agentId));
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => readContentSegment(canonical, ref));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage(agentId, [recovered], { coverage: { kind: 'tail', hasMoreOlder: false } }));
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('local-ordinal-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [orphan], olderCursor: 'opening' }), 2, true));
    try {
      expect(await controller.loadOlderMessages(agentId)).toBe(true);
      const turn = controller['windowSnapshot'](agentId).items.find(item => item.kind === 'turn');
      expect(turn?.kind === 'turn' ? turn.steps.map(step => [step.stepId, step.ordinal]) : []).toEqual(canonical.steps.map(step => [step.stepId, step.ordinal]));
      await controller.completeContentRead(agentId, source, ['steps']);
      const completed = controller['windowSnapshot'](agentId).items.find(item => item.kind === 'turn');
      expect(completed?.kind === 'turn' ? completed.steps : []).toEqual(canonical.steps);
      expect(Object.values(stateOf(controller, agentId).detailLoads)).not.toContainEqual(expect.objectContaining({ status: 'error' }));
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('binds %s todo provenance to adopted notes in both page/live orders (SOL-02)', async (agentId) => {
    const meta = (rev: number) => ({ rev, hash: `notes-${rev}`, writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 });
    const partial = { source: 'derived' as const, readiness: 'partial' as const, reason: 'source_unverified' as const,
      watermark: { transcript: { seq: 4, epoch: 'epoch-canonical' } } };
    let resolvePage!: (page: Awaited<ReturnType<NonNullable<SessionViewFacade['transcript']['entities']>>>) => void;
    const page = { session_id: 'session_test', agent_id: agentId, kind: 'todo' as const,
      items: [{ todoId: 'todo', items: [], notes: { goal: 'Partial four' }, notesMeta: meta(4) }], has_more: false, read: partial };
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>(() => new Promise((resolve) => { resolvePage = resolve; }));
    const { controller, publish: deliver } = harness(undefined, undefined, entities);
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('notes-child', agentId, 'delta');
    const state = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    const live = { todoId: 'todo', items: [], notes: { goal: 'Complete five' }, notesMeta: meta(5) };
    try {
      deliver(resetEvent(agentId, emptySnapshot(), 2));
      const late = controller.loadTranscriptEntities(agentId, 'todo');
      deliver(opsEvent(agentId, [{ op: 'todo.upsert', todo: live }], 5));
      resolvePage(page);
      await late;
      expect(state().todoNotesMeta?.rev).toBe(5);
      expect(state().todoRead).toMatchObject({ source: 'live', readiness: 'ready', watermark: { transcript: { seq: 5 } } });
      deliver(resetEvent(agentId, emptySnapshot(), 6));
      const first = controller.loadTranscriptEntities(agentId, 'todo');
      resolvePage(page);
      await first;
      expect(state().todoRead).toEqual(partial);
      deliver(opsEvent(agentId, [{ op: 'todo.upsert', todo: live }], 7));
      expect(state().todoNotes).toEqual(live.notes);
      expect(state().todoRead).toMatchObject({ source: 'live', readiness: 'ready', watermark: { transcript: { seq: 7 } } });
      expect((agentId === 'main' ? controller.getAgentState('child') : controller.getState()).todoRead).toBeUndefined();
    } finally { controller.close(); }
  });


  it.each(['main', 'child'] as const)('does not promote %s incomplete or non-advancing canonical notes (SOL-02)', async (agentId) => {
    const meta = (rev: number) => ({ rev, hash: `notes-${rev}`, writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 });
    const read = { source: 'derived' as const, readiness: 'partial' as const, reason: 'source_unverified' as const,
      watermark: { transcript: { seq: 10, epoch: 'epoch-canonical' } } };
    const initial = { todoId: 'todo', items: [], notes: { goal: 'Partial four' }, notesMeta: meta(4) };
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>(async () => ({ session_id: 'session_test', agent_id: agentId, kind: 'todo', items: [initial], has_more: false, read }));
    const { controller, publish: deliver } = harness(undefined, undefined, entities);
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('notes-child', agentId, 'delta');
    const state = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    try {
      deliver(resetEvent(agentId, emptySnapshot(), 2));
      await controller.loadTranscriptEntities(agentId, 'todo');
      deliver(opsEvent(agentId, [{ op: 'todo.upsert', todo: { ...initial, items: [{ title: 'Checklist only', status: 'done' }] } }], 3));
      expect(state().todoRead).toEqual(read);
      deliver(opsEvent(agentId, [{ op: 'todo.upsert', todo: { ...initial, notesMeta: meta(5) } }], 9));
      expect(state().todoRead).toEqual(read);
      deliver(opsEvent(agentId, [{ op: 'todo.upsert', todo: { todoId: 'todo', items: [], notesMeta: meta(6) } }], 11));
      expect(state().todoRead?.readiness).toBe('partial');
      const ref: import('@kiki/transcript').ContentRef = { source: { kind: 'todo', id: 'todo' }, revision: 'notes-7', path: ['notes', 'goal'], kind: 'text', offset: 4, total: 20 };
      deliver(opsEvent(agentId, [{ op: 'todo.upsert', todo: { ...initial, notesMeta: meta(7), contentRefs: [ref] } }], 12));
      expect(state().todoRead?.readiness).toBe('partial');
      deliver(opsEvent(agentId, [{ op: 'todo.upsert', todo: { ...initial, notesMeta: meta(8), notesStatus: { state: 'incompatible', wireOrdinal: 13, schemaVersion: 1, fields: ['notes'] } } }], 13));
      expect(state().todoRead?.readiness).toBe('partial');
      deliver(opsEvent(agentId, [{ op: 'todo.upsert', todo: { ...initial, notesMeta: meta(9) } }], 14));
      expect(state().todoRead).toMatchObject({ readiness: 'ready', watermark: { transcript: { seq: 14 } } });
    } finally { controller.close(); }
  });


  it.each(['main', 'child'] as const)('adopts only %s newer verified todo entity pages (NP-PAGE-INSERT)', async (agentId) => {
    const meta = (rev: number) => ({ rev, hash: `notes-${rev}`, writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 });
    const initial = { todoId: 'todo', items: [], notes: { goal: 'Saved five' }, notesMeta: meta(5) };
    const fresh = { ...initial, notes: { goal: 'Verified six' }, notesMeta: meta(6) };
    const ready = { source: 'live' as const, readiness: 'ready' as const, watermark: { transcript: { seq: 5, epoch: 'epoch-canonical' } } };
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>();
    const { controller, deliver } = harness(undefined, undefined, entities);
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('notes-child', agentId, 'delta');
    const state = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    try {
      for (let index = 0; index < 4; index += 1) {
        const seq = 5 + index;
        const verified = { ...ready, watermark: { transcript: { seq, epoch: 'epoch-canonical' } } };
        const read = [undefined, { ...verified, readiness: 'partial' as const }, { ...verified, watermark: { transcript: { seq: seq - 1, epoch: 'epoch-canonical' } } }, verified][index];
        deliver(resetEvent(agentId, emptySnapshot({ todos: [initial] }), seq));
        entities.mockResolvedValueOnce({ session_id: 'session_test', agent_id: agentId, kind: 'todo', items: [fresh], has_more: false, read });
        await controller.loadTranscriptEntities(agentId, 'todo');
        expect(state().todoNotesMeta?.rev).toBe(index === 3 ? 6 : 5);
        expect(state().todoRead).toEqual(index === 3 ? verified : undefined);
      }
      deliver(resetEvent(agentId, emptySnapshot(), 10));
      const partial = { ...ready, readiness: 'partial' as const, watermark: { transcript: { seq: 20, epoch: 'epoch-canonical' } } };
      entities.mockResolvedValueOnce({ session_id: 'session_test', agent_id: agentId, kind: 'todo', items: [initial], has_more: true, next_cursor: 'next-todo', read: partial });
      await controller.loadTranscriptEntities(agentId, 'todo');
      entities.mockResolvedValueOnce({ session_id: 'session_test', agent_id: agentId, kind: 'todo', items: [fresh], has_more: false,
        read: { ...ready, watermark: { transcript: { seq: 11, epoch: 'epoch-canonical' } } } });
      await controller.loadTranscriptEntities(agentId, 'todo');
      expect(state().todoNotesMeta?.rev).toBe(5);
      expect(state().todoRead).toEqual(partial);
    } finally { controller.close(); }
  });


  it.each(['main', 'child'] as const)('preserves the %s todo entity read source and readiness until its next baseline', async (agentId) => {
    const notes = { goal: 'Retained goal', next: 'Retained next action' };
    const notesMeta = { rev: 4, hash: 'notes-four', writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 };
    const read = { source: 'derived' as const, readiness: 'partial' as const, reason: 'source_unverified' as const, watermark: { transcript: { seq: 9, epoch: 'source-epoch' } } };
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>(async () => ({ session_id: 'session_test', agent_id: agentId, kind: 'todo', items: [{ todoId: 'todo', items: [], notes, notesMeta }], has_more: false, total: 1, read }));
    const { controller, deliver, view } = harness(undefined, undefined, entities);
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('notes-child', agentId, 'delta');
    const state = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    try {
      deliver(resetEvent(agentId, emptySnapshot(), 2));
      expect(await controller.loadTranscriptEntities(agentId, 'todo')).toBe(true);
      expect(state().todoNotes).toEqual(notes);
      expect(state().todoNotesMeta).toEqual(notesMeta);
      expect(state().todoRead).toEqual(read);
      expect(state().historyRead).toBeUndefined();
      expect(state().globalCoverage?.todos?.hasMore).toBe(false);
      const other = agentId === 'main' ? controller.getAgentState('child') : controller.getState();
      expect(other.todoRead).toBeUndefined();
      const subscribe = vi.spyOn(view, 'subscribe');
      await controller.resync();
      expect(state().todoNotes).toEqual(notes);
      expect(state().todoRead).toEqual(read);
      if (agentId === 'child') expect(subscribe.mock.lastCall?.[0].transcriptGrades?.['child']).toBe('delta');
      deliver(resetEvent(agentId, emptySnapshot({ todos: [{ todoId: 'todo', items: [], notes, notesMeta: { ...notesMeta, rev: 5 } }] }), 3));
      expect(state().todoRead).toBeUndefined();
      expect(state().todoNotesMeta?.rev).toBe(5);
      entities.mockRejectedValueOnce(new Error('Read failed'));
      expect(await controller.loadTranscriptEntities(agentId, 'todo')).toBe(false);
      expect(state().todoNotes).toEqual(notes);
      expect(state().todoNotesMeta?.rev).toBe(5);
      expect(state().todoRead).toBeUndefined();
      entities.mockResolvedValueOnce({ session_id: 'session_test', agent_id: agentId, kind: 'todo', items: [], has_more: false });
      await controller.loadTranscriptEntities(agentId, 'todo');
      expect(state().todoRead).toBeUndefined();
      expect(state().todoNotes).toEqual(notes);
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('completes a partial %s structure only while expanded, including missing frames with no refs', async (agentId) => {
    const turn = makeTurn('t0', 0, { prompt: 'Saved prompt', steps: [makeStep('s0', 't0', 0,
      Array.from({ length: 3 }, (_, index) => textFrame(`f${index}`, `saved body ${index}`)))] });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage(agentId, [turn]));
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('partial-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [{ ...turn, stepsPartial: true, steps: [{ ...turn.steps[0]!, frames: [turn.steps[0]!.frames[2]!] }] }], hasMoreOlder: false }), 2));
    const state = () => stateOf(controller, agentId);
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      expect(view.transcript.page).not.toHaveBeenCalled();
      expect(state()).toMatchObject({ hasMoreHistory: true, incompleteTurnIds: ['t0'] });
      expect(state().blocks.filter(block => block.kind === 'assistant')).toHaveLength(1);
      const expanded = controller.beginContentRead(agentId, { kind: 'turn', id: 't0' }, ['steps']);
      await vi.waitFor(() => expect(state().blocks.filter(block => block.kind === 'assistant')).toHaveLength(3));
      expect(view.transcript.page).toHaveBeenCalledWith({ agentId, beforeTurn: undefined, beforeItem: undefined, pageSize: 1 }, { signal: expect.any(AbortSignal) });
      expect(controller['windowSnapshot'](agentId).items[0]).not.toHaveProperty('stepsPartial', true);
      expanded.release();
      expect(state().blocks.filter(block => block.kind === 'assistant').map(block => block.text)).toEqual(['saved body 0', 'saved body 1', 'saved body 2']);
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('opens a cold %s structure through empty partial pages and a partial preview in one expansion', async (agentId) => {
    const turn = makeTurn('t0', 0, {
      prompt: 'Saved prompt',
      steps: [makeStep('s0', 't0', 0, Array.from({ length: 3 }, (_, index) => textFrame(`f${index}`, `cold body ${index}`)))],
    });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    const budget = transcriptPage(agentId, [], {
      has_more: true,
      next_cursor: 'turn-anchor',
      coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source: 'cold', readiness: 'partial', reason: 'budget' },
    });
    vi.mocked(view.transcript.page)
      .mockResolvedValueOnce(budget)
      .mockResolvedValueOnce(budget)
      .mockResolvedValueOnce(transcriptPage(agentId, [{ ...turn, stepsPartial: true, steps: [] }], {
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'cold', readiness: 'partial', reason: 'source_unverified' },
      }))
      .mockResolvedValueOnce(transcriptPage(agentId, [turn]));
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('cold-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [{ ...turn, stepsPartial: true, steps: [] }], hasMoreOlder: false }), 2));
    const state = () => stateOf(controller, agentId);
    const lease = controller.beginContentRead(agentId, { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.waitFor(() => expect(state().blocks.filter(block => block.kind === 'assistant').map(block => block.text))
        .toEqual(['cold body 0', 'cold body 1', 'cold body 2']));
      expect(view.transcript.page).toHaveBeenCalledTimes(4);
      expect(vi.mocked(view.transcript.page).mock.calls[1]?.[0]).toMatchObject({ beforeItem: 'turn-anchor', pageSize: 1 });
      expect(state().detailLoads['structure:t0']).toBeUndefined();
    } finally {
      lease.release();
      controller.close();
    }
  });

  it.each(['main', 'child'] as const)('reanchors a stale %s structure read without blocking or requiring retry', async (agentId) => {
    const turn0 = makeTurn('t0', 0, {
      prompt: 'Saved prompt',
      steps: [makeStep('s0', 't0', 0, Array.from({ length: 2 }, (_, index) => textFrame(`f${index}`, `recovered body ${index}`)))],
    });
    const turn1 = makeTurn('t1', 1, { prompt: 'Newer turn' });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    const budget = transcriptPage(agentId, [], {
      has_more: true,
      next_cursor: 'stale-anchor',
      coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source: 'cold', readiness: 'partial', reason: 'budget' },
    });
    const stale = transcriptPage(agentId, [], {
      has_more: true,
      coverage: { kind: 'unknown', hasMoreOlder: true },
      read: {
        source: 'derived',
        readiness: 'partial',
        reason: 'source_changed',
        stale: { reason: 'source_changed', retry: 'authoritative' },
      },
    });
    vi.mocked(view.transcript.page)
      .mockResolvedValueOnce(budget)
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(transcriptPage(agentId, [turn0]));
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('stale-structure-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({
      items: [{ ...turn0, stepsPartial: true, steps: [] }, turn1],
      hasMoreOlder: false,
    }), 2));
    const state = () => stateOf(controller, agentId);
    const lease = controller.beginContentRead(agentId, { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.waitFor(() => expect(state().blocks.filter(block => block.kind === 'assistant').map(block => block.text))
        .toEqual(['recovered body 0', 'recovered body 1']));
      expect(vi.mocked(view.transcript.page).mock.calls.map(([input]) => input)).toEqual([
        { agentId, beforeTurn: 't1', beforeItem: undefined, pageSize: 1 },
        { agentId, beforeTurn: undefined, beforeItem: 'stale-anchor', pageSize: 1 },
        { agentId, beforeTurn: 't1', beforeItem: undefined, pageSize: 1 },
      ]);
      expect(state().detailLoads['structure:t0']).toBeUndefined();
    } finally {
      lease.release();
      controller.close();
    }
  });

  it('automatically backs off and retries a recoverable structure read without setting error or requiring retry', async () => {
    const turn0 = makeTurn('t0', 0, { prompt: 'Saved prompt', steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'auto retried structure')])] });
    const ref: ContentRef = contentRef({ kind: 'turn', id: 't0' }, { revision: 'rev-1', path: ['steps'], kind: 'array', offset: 0, total: 1 });
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>()
      .mockRejectedValueOnce(new RPCError(40922, 'Content changed'))
      .mockResolvedValueOnce({ ref, value: turn0.steps, contentRefs: [] });
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage('main', [{ ...turn0, steps: [], contentRefs: [ref] }]));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ ...turn0, stepsPartial: true, steps: [] }], hasMoreOlder: false }), 2));
    const lease = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.waitFor(() => expect(controller.getState().blocks.filter(block => block.kind === 'assistant').map(block => block.text))
        .toEqual(['auto retried structure']));
      expect(content).toHaveBeenCalledTimes(2);
      expect(controller.getState().detailLoads['structure:t0']).toBeUndefined();
    } finally { lease.release(); controller.close(); }
  });

  it.each(['main', 'child'] as const)('does not report the beginning of %s history at an incomplete oldest turn and reads its structure from the top edge', async (agentId) => {
    const steps = Array.from({ length: 40 }, (_, ordinal) => makeStep(`t0.${ordinal}`, 't0', ordinal, [textFrame(`f-t0-${ordinal}`, `step ${ordinal}`)]));
    const opening = makeTurn('t0', 0, { prompt: 'prompt 0', startedAt: FIXED_AT, endedAt: FIXED_AT, steps });
    const orphanTail: TranscriptTurn = { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'other' }, stepsPartial: true, steps: steps.slice(-3) };
    const { controller, deliver, view } = harness(undefined, vi.fn());
    vi.mocked(view.transcript.page)
      .mockResolvedValueOnce(transcriptPage(agentId, [{ ...opening, stepsPartial: true, steps: steps.slice(0, 2) }]))
      .mockResolvedValueOnce(transcriptPage(agentId, [opening]));
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('workspace', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [orphanTail], olderCursor: 'turn:t0' }), 2, true));
    const state = () => stateOf(controller, agentId);
    const held = () => (controller['windowSnapshot'](agentId).items[0] as TranscriptTurn).steps.map((step) => step.ordinal);
    try {
      expect(state().incompleteTurnIds).toEqual(['t0']);
      const incomplete = state().incompleteTurnIds;
      expect(await controller.loadOlderHistory(agentId)).toEqual({ kind: 'exhausted', changed: true });
      expect(held()).toEqual([0, 1, 37, 38, 39]);
      expect(state()).toMatchObject({ hasMoreHistory: true, incompleteTurnIds: ['t0'] });
      expect(state().incompleteTurnIds).toBe(incomplete);
      expect(await controller.loadOlderHistory(agentId)).toEqual({ kind: 'advanced', changed: true });
      expect(vi.mocked(view.transcript.page).mock.calls[1]?.[0]).toMatchObject({ agentId, pageSize: 1 });
      expect(held()).toEqual(steps.map((step) => step.ordinal));
      expect(state()).toMatchObject({ hasMoreHistory: false, incompleteTurnIds: [], loadingOlder: false, olderError: undefined });
      expect(state().detailLoads['structure:t0']).toBeUndefined();
      expect(await controller.loadOlderHistory(agentId)).toEqual({ kind: 'exhausted', changed: false });
      expect(view.transcript.page).toHaveBeenCalledTimes(2);
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('locates past an incomplete oldest %s turn by reading its structure, then reports the end', async (agentId) => {
    const turn = makeTurn('t0', 0, { prompt: 'Saved prompt', startedAt: FIXED_AT, steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'whole body')])] });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage(agentId, [turn]));
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('workspace', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [{ ...turn, stepsPartial: true, steps: [] }] }), 2));
    const state = () => controller.getAgentState(agentId);
    try {
      expect(state().hasMoreHistory).toBe(true);
      expect(await controller.locateTurn(agentId, 't9')).toEqual({ kind: 'advanced', changed: true });
      expect(state()).toMatchObject({ hasMoreHistory: false, incompleteTurnIds: [] });
      expect(await controller.locateTurn(agentId, 't9')).toEqual({ kind: 'exhausted', changed: false });
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
    } finally { controller.close(); }
  });

  it('does not leave a structure read loading when its turn is removed before the read lands', async () => {
    const turn = makeTurn('t0', 0, { prompt: 'Saved prompt' });
    const later = makeTurn('t1', 1, { prompt: 'Later prompt' });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    type Page = Awaited<ReturnType<SessionViewFacade['transcript']['page']>>;
    let resolvePage!: (page: Page) => void;
    vi.mocked(view.transcript.page).mockImplementation(() => new Promise((resolve) => { resolvePage = resolve; }));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ ...turn, stepsPartial: true }, later] }), 2));
    const lease = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.waitFor(() => expect(view.transcript.page).toHaveBeenCalledTimes(1));
      expect(controller.getState().detailLoads['structure:t0']).toEqual({ status: 'loading' });
      deliver(opsEvent('main', [{ op: 'items.remove', ids: ['t0'] }], 3));
      controller.flushFrames();
      resolvePage(transcriptPage('main', [turn]));
      await vi.waitFor(() => expect(controller.getState().detailLoads['structure:t0']).toBeUndefined());
    } finally { lease.release(); controller.close(); }
  });

  it('backs off a one-turn structure read while it answers 40923 and stops waiting once the reader lets go', async () => {
    const { controller, deliver, view } = harness(undefined, vi.fn());
    vi.mocked(view.transcript.page).mockRejectedValue(new RPCError(40923, 'history_canonical_preparing'));
    await controller.open();
    const calls = () => vi.mocked(view.transcript.page).mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' },
        prompt: 'Saved prompt', stepsPartial: true, steps: [] }] }), 2));
      const lease = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls()).toBe(1);
      for (const ms of [80, 160, 320, 640, 1000, 1000]) {
        const before = calls();
        await vi.advanceTimersByTimeAsync(ms - 1);
        expect(calls()).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(calls()).toBe(before + 1);
      }
      expect(controller.getState().detailLoads['structure:t0']).toEqual({ status: 'loading' });
      const sent = calls();
      lease.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls()).toBe(sent);
      expect(controller.getState().detailLoads['structure:t0']).toBeUndefined();
    } finally {
      vi.useRealTimers();
      controller.close();
    }
  });

  it('backs off a one-turn structure read that keeps answering the same partial turn and resets once the answer changes', async () => {
    const partial = makeTurn('t0', 0, { prompt: 'Saved prompt', stepsPartial: true });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    const page = (turn: TranscriptTurn) => transcriptPage('main', [turn], { coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source: 'cold', readiness: 'partial', reason: 'source_unverified' } });
    const grown: TranscriptTurn = { ...partial, steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'first step')])] };
    let answer = partial;
    vi.mocked(view.transcript.page).mockImplementation(async () => page(answer));
    await controller.open();
    const calls = () => vi.mocked(view.transcript.page).mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      deliver(resetEvent('main', emptySnapshot({ items: [partial] }), 2));
      const lease = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls()).toBe(1);
      const expectNextCallAfter = async (ms: number) => {
        const before = calls();
        await vi.advanceTimersByTimeAsync(ms - 1);
        expect(calls()).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(calls()).toBe(before + 1);
      };
      for (const ms of [80, 160, 320, 640, 1000, 1000]) await expectNextCallAfter(ms);
      answer = grown;
      await expectNextCallAfter(1000);
      await expectNextCallAfter(80);
      await expectNextCallAfter(160);
      lease.release();
      await vi.advanceTimersByTimeAsync(0);
      const sent = calls();
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls()).toBe(sent);
    } finally {
      vi.useRealTimers();
      controller.close();
    }
  });

  it('recovers an orphan partial turn opening during structure expansion and finishes older paging at source start without cursor error', async () => {
    const source = { kind: 'turn' as const, id: 't0' };
    const step0 = makeStep('s0', 't0', 0, [textFrame('f0', 'earlier step')]);
    const step1 = makeStep('s1', 't0', 1, [textFrame('f1', 'tail step')]);
    const stepRef = contentRef(source, { revision: 'steps-rev', path: ['steps'], kind: 'array', direction: 'backward', offset: 1, total: 2 });
    const canonicalPreview = makeTurn('t0', 0, { prompt: 'Recovered child opening', startedAt: FIXED_AT, steps: [step1], contentRefs: [stepRef] });
    const orphanPartial = makeTurn('t0', 0, { origin: { kind: 'other' }, stepsPartial: true, steps: [{ ...step1, ordinal: 0 }] });
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => ({ ref, start: 0, value: [step0], contentRefs: [] }));
    const { controller, deliver, view } = harness(undefined, content);
    const pageMock = vi.mocked(view.transcript.page);
    pageMock.mockRejectedValueOnce(new RPCError(40923, 'history_canonical_preparing'));
    for (let idx = 0; idx < 18; idx += 1) {
      pageMock.mockResolvedValueOnce(transcriptPage('child', [orphanPartial], {
        has_more: true,
        next_cursor: `cursor-prep-${idx}`,
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'derived', readiness: 'preparing' },
      }));
    }
    pageMock
      .mockResolvedValueOnce(transcriptPage('child', [canonicalPreview], {
        has_more: true,
        next_cursor: 'cursor-orphan-t0',
        coverage: { kind: 'unknown', hasMoreOlder: true },
      }))
      .mockResolvedValueOnce(transcriptPage('child', [{ ...canonicalPreview, steps: [step0, step1], contentRefs: undefined }], {
        has_more: true,
        next_cursor: 'cursor-refreshed-t0',
        coverage: { kind: 'unknown', hasMoreOlder: true },
      }))
      .mockResolvedValueOnce(transcriptPage('child', []));
    await controller.open();
    controller.retainAgentView('child-view', 'child', 'delta');
    deliver(resetEvent('child', emptySnapshot({
      items: [orphanPartial],
      hasMoreOlder: true,
      olderCursor: 'cursor-orphan-t0',
    }), 2, true));
    const lease = controller.beginContentRead('child', source, ['steps']);
    try {
      await vi.waitFor(() => {
        const state = controller.getAgentState('child');
        expect(state.blocks.filter(block => block.kind === 'assistant').map(block => block.text)).toEqual(['earlier step', 'tail step']);
        expect(state.blocks.some(block => block.kind === 'user' && block.text === 'Recovered child opening')).toBe(true);
      }, { timeout: 3000 });
      expect(controller.getAgentState('child').detailLoads['structure:t0']).toBeUndefined();
      expect(await controller.loadOlderHistory('child')).toEqual({ kind: 'exhausted', changed: true });
      expect(controller.getAgentState('child')).toMatchObject({ hasMoreHistory: false, loadingOlder: false, olderError: undefined });
    } finally {
      lease.release();
      controller.close();
    }
  });

  it('continues past a refreshed orphan turn in one older load to deliver the preceding turn', async () => {
    const turn6 = makeTurn('t6', 6, {
      prompt: 'Earlier turn 6',
      startedAt: FIXED_AT,
      steps: [makeStep('s6', 't6', 0, [textFrame('f6', 'turn 6 reply')])],
    });
    const turn7 = makeTurn('t7', 7, {
      prompt: 'Recovered turn 7',
      startedAt: FIXED_AT,
      steps: [makeStep('s7', 't7', 0, [textFrame('f7', 'turn 7 reply')])],
    });
    const { controller, deliver, view } = harness(undefined);
    vi.mocked(view.transcript.page)
      .mockResolvedValueOnce(transcriptPage('child', [], {
        has_more: true,
        next_cursor: 'cursor-preparing-t7',
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'derived', readiness: 'preparing' },
      }))
      .mockResolvedValueOnce(transcriptPage('child', [turn7], {
        has_more: true,
        next_cursor: 'cursor-refreshed-t7',
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'derived', readiness: 'partial' },
      }))
      .mockResolvedValueOnce(transcriptPage('child', [turn6], {
        has_more: true,
        next_cursor: 'cursor-before-t6',
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'derived', readiness: 'partial' },
      }));
    await controller.open();
    controller.retainAgentView('child-view', 'child', 'delta');
    deliver(resetEvent('child', emptySnapshot({
      items: [{ ...turn7, origin: { kind: 'other' }, prompt: undefined, startedAt: undefined }],
      hasMoreOlder: true,
      olderCursor: 'cursor-orphan-t7',
    }), 2, true));
    try {
      expect(await controller.loadOlderHistory('child')).toEqual({ kind: 'advanced', changed: true });
      const state = controller.getAgentState('child');
      expect(state.blocks.filter(block => block.kind === 'user').map(block => block.text)).toEqual(['Earlier turn 6', 'Recovered turn 7']);
      expect(state.olderError).toBeUndefined();
    } finally {
      controller.close();
    }
  });

  it('stages every canonical frame before replacing local partial indices and retains hydrated bodies', async () => {
    const turn = makeTurn('t0', 0, { prompt: 'Saved prompt', steps: Array.from({ length: 14 }, (_, ordinal) =>
      makeStep(`s${ordinal}`, 't0', ordinal, Array.from({ length: 30 }, (_, frame) => textFrame(`f${ordinal}-${frame}`, `saved ${ordinal}-${frame} `.repeat(700))))) });
    const source = { kind: 'turn' as const, id: 't0' };
    const preview = rebindTurnContentRefs(boundedEntity(turn, source, undefined, 'main', 'tail'));
    const last = preview.steps.at(-1)!;
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => {
      const entity = ref.source.kind === 'frame' ? turn.steps.flatMap(step => step.frames).find(frame => frame.frameId === ref.source.id)! : turn;
      return readContentSegment(entity, ref);
    });
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage('main', [preview]));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ ...turn, stepsPartial: true, steps: [{ ...last, ordinal: 0 }], contentRefs: undefined }] }), 2));
    try {
      const frame = last.frames.at(-1)!;
      await controller.completeContentRead('main', { kind: 'frame', id: frame.frameId, turnId: 't0', stepId: last.stepId }, ['text']);
      const loaded = controller['windowSnapshot']('main').items[0] as TranscriptTurn;
      expect(loaded.steps[0]!.frames.at(-1)).toMatchObject({ text: (turn.steps.at(-1)!.frames.at(-1)! as { text: string }).text, contentRefs: [] });
      const lease = controller.beginContentRead('main', source, ['steps']);
      try { await vi.waitFor(() => expect(controller['windowSnapshot']('main').items[0]).not.toHaveProperty('stepsPartial', true)); }
      finally { lease.release(); }
      const complete = controller['windowSnapshot']('main').items[0] as TranscriptTurn;
      expect(complete.steps.map(step => [step.stepId, step.ordinal, step.frames.map(frame => frame.frameId)])).toEqual(turn.steps.map(step => [step.stepId, step.ordinal, step.frames.map(frame => frame.frameId)]));
      expect(complete.steps.at(-1)!.frames.at(-1)).toMatchObject({ text: (turn.steps.at(-1)!.frames.at(-1)! as { text: string }).text, contentRefs: [] });
      expect(content.mock.calls.some(([input]) => input.ref.path[0] === 'steps')).toBe(true);
    } finally { controller.close(); }
  });

  it('keeps a live completion that arrives while a running canonical structure is staging', async () => {
    const { completeTranscriptTurnStructure } = await import('./transcript/project');
    const canonical = makeTurn('t0', 0, { state: 'running', steps: [
      makeStep('s0', 't0', 0, []),
      makeStep('s1', 't0', 1, [toolFrame('f1', 'call', 'Read', { state: 'running', output: 'old' })], { state: 'running' }),
    ] });
    const live: TranscriptTurn = { ...canonical, state: 'completed', stepsPartial: true, steps: [{ ...canonical.steps[1]!, ordinal: 0,
      state: 'completed', finishReason: 'stop', endedAt: FIXED_AT, frames: [toolFrame('f1', 'call', 'Read', { state: 'done', output: 'fresh result' })] }] };
    const result = completeTranscriptTurnStructure(live, canonical);
    expect(result.state).toBe('completed');
    expect(result.steps).toHaveLength(2);
    expect(result.steps[1]).toMatchObject({ ordinal: 1, state: 'completed', finishReason: 'stop', endedAt: FIXED_AT, frames: [{ state: 'done', output: 'fresh result' }] });
  });

  it('waits for partial turn structure before completing content for search', async () => {
    const turn = makeTurn('t0', 0, { prompt: 'Saved prompt', steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'Recovered searchable body')])] });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage('main', [turn]));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ ...turn, stepsPartial: true, steps: [] }] }), 2));
    try {
      expect(controller.incompleteTurnOrdinals('main')).toEqual(new Set([0]));
      await controller.completeTurnContent('main', 0);
      expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'Recovered searchable body' }));
      expect(controller.incompleteTurnOrdinals('main')).toEqual(new Set());
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('rejects explicit completion when the partial %s structure fails', async (agentId) => {
    const { controller, deliver, view } = harness(undefined, vi.fn());
    vi.mocked(view.transcript.page).mockRejectedValue(new Error('Structure read failed'));
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('partial-search-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [makeTurn('t0', 0, { prompt: 'Saved prompt', stepsPartial: true })] }), 2));
    try {
      await expect(controller.completeTurnContent(agentId, 0)).rejects.toThrow('Structure read failed');
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
    } finally { controller.close(); }
  });

  it('evicts closed canonical structures back to their partial preview and reads them again on expansion', async () => {
    const turn = makeTurn('t0', 0, { prompt: 'Saved prompt', steps: Array.from({ length: 12 }, (_, ordinal) =>
      makeStep(`s${ordinal}`, 't0', ordinal, Array.from({ length: 20 }, (_, index) => textFrame(`f${ordinal}-${index}`, `saved ${ordinal}-${index}`)))) });
    const partial = { ...turn, stepsPartial: true, steps: turn.steps.slice(-1) };
    const tasks = Array.from({ length: 24 }, (_, index) => ({ ...shellTask('abc', false), taskId: `body-${index}`,
      contentRefs: [taskTextRef(`body-${index}`, `r${index}`, 3, 400_000)] }));
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => ({ ref, value: 'x'.repeat(ref.total - ref.offset), contentRefs: [] }));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage('main', [turn]));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [partial], tasks }), 2));
    const current = () => controller['windowSnapshot']('main').items[0] as TranscriptTurn;
    try {
      const first = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
      await vi.waitFor(() => expect(current().steps).toHaveLength(12));
      first.release();
      for (const task of tasks) await controller.completeContentRead('main', { kind: 'task', id: task.taskId }, ['outputTail']);
      expect(controller.contentMemoryReport().bodyBytes).toBeLessThanOrEqual(controller.contentMemoryReport().bodyBudget);
      expect(current()).toMatchObject({ stepsPartial: true, steps: partial.steps, prompt: 'Saved prompt' });
      expect(current().steps).toHaveLength(1);
      const second = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
      await vi.waitFor(() => expect(current().steps).toHaveLength(12));
      second.release();
      expect(view.transcript.page).toHaveBeenCalledTimes(2);
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('renews an expanded partial %s structure after reset without accepting late reads or losing retry', async (agentId) => {
    const turn = makeTurn('t0', 0, { prompt: 'Saved prompt' });
    const canonical: TranscriptTurn = { ...turn, steps: [makeStep('fresh-step', 't0', 0, [textFrame('fresh-frame', 'Fresh generation body')])] };
    const { controller, deliver, view } = harness(undefined, vi.fn());
    type Page = Awaited<ReturnType<SessionViewFacade['transcript']['page']>>;
    const pending: Array<{ resolve: (page: Page) => void; reject: (error: Error) => void; signal?: AbortSignal }> = [];
    vi.mocked(view.transcript.page).mockImplementation((_input, options) => new Promise((resolve, reject) => { pending.push({ resolve, reject, signal: options?.signal }); }));
    const response = (item: TranscriptTurn): Page => transcriptPage(agentId, [item]);
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('reset-partial-child', agentId, 'delta');
    const state = () => stateOf(controller, agentId);
    const current = () => controller['windowSnapshot'](agentId).items[0] as TranscriptTurn;
    deliver(resetEvent(agentId, emptySnapshot({ items: [{ ...turn, stepsPartial: true }] }), 2));
    const lease = controller.beginContentRead(agentId, { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      deliver(resetEvent(agentId, emptySnapshot({ items: [{ ...turn, stepsPartial: true }] }), 3));
      expect(pending[0]!.signal?.aborted).toBe(true);
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      if (agentId === 'main') {
        pending[0]!.resolve(response(turn));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(state().detailLoads['structure:t0']).toEqual({ status: 'loading' });
        expect(current().stepsPartial).toBe(true);
      }
      pending[1]!.reject(new Error('New generation structure failed'));
      await vi.waitFor(() => expect(state().detailLoads['structure:t0']).toEqual({ status: 'error', message: 'New generation structure failed' }));
      expect(pending).toHaveLength(2);
      expect(current().stepsPartial).toBe(true);
      lease.retry();
      await vi.waitFor(() => expect(pending).toHaveLength(3));
      pending[2]!.resolve(response(canonical));
      await vi.waitFor(() => expect(current().stepsPartial).not.toBe(true));
      if (agentId === 'child') {
        pending[0]!.resolve(response(turn));
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(current().steps).toEqual(canonical.steps);
      expect(state().detailLoads['structure:t0']).toBeUndefined();
      expect([...controller['contentReaders'].values()].every(target => !target.blocked && target.controller === undefined)).toBe(true);
      expect(view.transcript.page).toHaveBeenCalledTimes(3);
    } finally { lease.release(); controller.close(); }
  });

  it('does not renew a reset partial structure after its expanded reader collapses', async () => {
    const turn = makeTurn('t0', 0, { stepsPartial: true });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    let resolvePage!: (page: Awaited<ReturnType<SessionViewFacade['transcript']['page']>>) => void;
    let signal: AbortSignal | undefined;
    vi.mocked(view.transcript.page).mockImplementation((_input, options) => new Promise(resolve => { resolvePage = resolve; signal = options?.signal; }));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [turn] }), 2));
    const lease = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.waitFor(() => expect(view.transcript.page).toHaveBeenCalledTimes(1));
      deliver(resetEvent('main', emptySnapshot({ items: [turn] }), 3));
      lease.release();
      expect(signal?.aborted).toBe(true);
      expect(controller.getState().detailLoads['structure:t0']).toBeUndefined();
      resolvePage(transcriptPage('main', [{ ...turn, stepsPartial: undefined }]));
      await new Promise(resolve => setTimeout(resolve, 15));
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(controller['contentPumpReads'].size).toBe(0);
      expect(controller['windowSnapshot']('main').items[0]).toHaveProperty('stepsPartial', true);
      expect(controller.getState().detailLoads['structure:t0']).toBeUndefined();
    } finally { lease.release(); controller.close(); }
  });

  it('cancels a partial structure refresh on collapse and ignores its late result before retry', async () => {
    const turn = makeTurn('t0', 0, { prompt: 'Saved prompt' });
    const { controller, deliver, view } = harness(undefined, vi.fn());
    const pending: Array<{ resolve: (page: Awaited<ReturnType<SessionViewFacade['transcript']['page']>>) => void; signal?: AbortSignal }> = [];
    vi.mocked(view.transcript.page).mockImplementation((_input, options) => new Promise(resolve => { pending.push({ resolve, signal: options?.signal }); }));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ ...turn, stepsPartial: true }], hasMoreOlder: false }), 2));
    const response = transcriptPage('main', [turn]);
    try {
      const first = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      first.release();
      expect(pending[0]!.signal?.aborted).toBe(true);
      const second = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
      pending[0]!.resolve(response);
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      expect(controller['windowSnapshot']('main').items[0]).toHaveProperty('stepsPartial', true);
      pending[1]!.resolve(response);
      await vi.waitFor(() => expect(controller.getState().detailLoads['structure:t0']).toBeUndefined());
      second.release();
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('keeps the %s tail visible until older structure is requested, without paging turns or another agent', async (agentId) => {
    const source = { kind: 'turn' as const, id: 'long-turn' };
    const steps = Array.from({ length: 107 }, (_, ordinal) => makeStep(`s${ordinal}`, source.id, ordinal, [textFrame(`f${ordinal}`, `answer ${ordinal}`)]));
    const ref = contentRef(source, { revision: 'tail-watermark', path: ['steps'], kind: 'array', direction: 'backward', offset: 99, total: 107 });
    const preview = makeTurn(source.id, 0, { state: 'running', prompt: 'Inspect the latest output', steps: steps.slice(99), contentRefs: [ref] });
    const content = vi.fn(async ({ ref: requested }: { ref: ContentRef }) => {
      const start = Math.max(0, requested.offset - 20);
      return { ref: requested, start, value: steps.slice(start, requested.offset),
        next: start === 0 ? undefined : { ...requested, offset: start }, contentRefs: [] };
    });
    const { controller, deliver, view } = harness(undefined, content);
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('child-view', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [preview], hasMoreOlder: false }), 2));
    deliver(resetEvent('other', emptySnapshot({ items: [{ ...preview, turnId: 'other-turn', steps: [] }] }), 2));
    const state = () => stateOf(controller, agentId);
    const viewport = controller.retainHistoryStructure(agentId, source.id);
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(content).not.toHaveBeenCalled();
      expect(state().blocks.filter((block) => block.kind === 'assistant')).toHaveLength(8);
      expect(state().blocks.at(-1)).toMatchObject({ text: 'answer 106' });
      expect(state().hasMoreHistory).toBe(true);
      expect(await controller.loadOlderMessages(agentId)).toBe(true);
      expect(content).toHaveBeenCalledTimes(1);
      expect(state().blocks.filter((block) => block.kind === 'assistant')).toHaveLength(28);
      expect(state().blocks.at(-1)).toMatchObject({ text: 'answer 106' });
      deliver(opsEvent(agentId, [{ op: 'step.upsert', turnId: source.id, step: { ...steps[106]!, stepId: 's107', ordinal: 107 } },
        { op: 'frame.upsert', turnId: source.id, stepId: 's107', frame: textFrame('f107', 'live answer') }], 3));
      await controller.completeContentRead(agentId, source, ['steps']);
      expect(state().blocks.filter((block) => block.kind === 'assistant')).toHaveLength(108);
      expect(state().blocks.at(-1)).toMatchObject({ text: 'live answer' });
      expect(state().hasMoreHistory).toBe(false);
      expect(view.transcript.page).not.toHaveBeenCalled();
      expect(content.mock.calls.every(([input]) => input.ref.source.id === source.id)).toBe(true);
      expect(controller.contentRefsFor('other', { kind: 'turn', id: 'other-turn' })).toContainEqual(ref);
    } finally { viewport(); controller.close(); }
  });

  it('keeps contentRefs and the content revision across publishes that change no ref, and reports another agent\'s content change', async () => {
    const source = { kind: 'frame' as const, id: 'f-tool', turnId: 't1', stepId: 's1' };
    const ref: ContentRef = { source, revision: 'r1', path: ['output'], kind: 'text', offset: 3, total: 9 };
    const tool = { kind: 'tool', frameId: 'f-tool', toolCallId: 'call-1', name: 'Read', state: 'done', input: {}, output: 'abc', contentRefs: [ref] } as TranscriptFrame;
    const text = (value: string): TranscriptFrame => ({ kind: 'text', frameId: 'f-text', role: 'assistant', text: value });
    const turn: TranscriptTurn = { kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin: { kind: 'user' },
      steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 0, state: 'running', frames: [tool, text('Hel')] }] };
    const childRef: ContentRef = { source: { kind: 'task', id: 'task-shell' }, revision: 'r1', path: ['outputTail'], kind: 'text', offset: 3, total: 9 };
    const content = vi.fn(async ({ ref: requested }: { ref: ContentRef }) => ({ ref: requested, value: 'defghi', contentRefs: [] }));
    const { controller, publish } = harness(undefined, content);
    await controller.open();
    controller.retainAgentView('content-revision-child', 'child', 'delta');
    publish(resetEvent('main', emptySnapshot({ items: [turn] }), 2));
    publish(resetEvent('child', emptySnapshot({ tasks: [{ ...shellTask('abc', false), contentRefs: [childRef] }] }), 2));
    const refs = controller.getState().contentRefs;
    const revision = controller.getContentRevision();
    const notified = vi.fn();
    const unsubscribe = controller.subscribeContent(notified);
    const upsert = (frame: TranscriptFrame, seq: number) => publish(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame }], seq));
    try {
      expect(refs).toEqual([ref]);
      upsert(text('Hello'), 3);
      expect(controller.getState().blocks.some((block) => block.kind === 'assistant' && block.text === 'Hello')).toBe(true);
      // A streamed frame, and a ref the server re-sent as a fresh but equal
      // object, publish the same array and leave the revision alone.
      upsert({ ...tool, contentRefs: [{ ...ref }] }, 4);
      expect(controller.getState().contentRefs).toBe(refs);
      expect(controller.getContentRevision()).toBe(revision);
      expect(notified).not.toHaveBeenCalled();
      // Another agent's read changes nothing main publishes; only the revision says so.
      expect(await controller.loadContentSegment('child', childRef)).toBe(true);
      expect(controller.contentRefsFor('child', childRef.source)).toEqual([]);
      expect(controller.getState().contentRefs).toBe(refs);
      expect(controller.getContentRevision()).toBeGreaterThan(revision);
      expect(notified).toHaveBeenCalled();
      upsert({ ...tool, output: 'abcdef', contentRefs: [{ ...ref, offset: 6 }] } as TranscriptFrame, 5);
      expect(controller.getState().contentRefs).not.toBe(refs);
      expect(controller.getState().contentRefs).toEqual([{ ...ref, offset: 6 }]);
    } finally { unsubscribe(); controller.close(); }
  });

  it('fills the oldest inline step frames before paging into older steps, in canonical source order', async () => {
    const source = { kind: 'turn' as const, id: 'long-frames' };
    const stepsRef: import('@kiki/transcript').ContentRef = { source, revision: 'steps-watermark', path: ['steps'], kind: 'array', direction: 'backward', offset: 99, total: 100 };
    const framesRef: import('@kiki/transcript').ContentRef = { source, revision: 'frames-watermark', path: ['steps', 99, 'frames'], kind: 'array', direction: 'backward', offset: 1, total: 2 };
    const frame = { kind: 'text' as const, frameId: 'f1', role: 'assistant' as const, text: 'latest' };
    const step = { kind: 'step' as const, stepId: 's99', turnId: source.id, ordinal: 99, state: 'completed' as const, frames: [frame] };
    const content = vi.fn(async ({ ref }: { ref: import('@kiki/transcript').ContentRef }) => ref.path.length === 3
      ? { ref, start: 0, value: [{ ...frame, frameId: 'f0', text: 'earlier in this step' }], contentRefs: [] }
      : { ref, start: 98, value: [{ ...step, stepId: 's98', ordinal: 98, frames: [{ ...frame, frameId: 'older', text: 'earlier step' }] }],
        next: { ...ref, offset: 98 }, contentRefs: [] });
    const { controller, deliver, view } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: source.id, ordinal: 0, state: 'completed',
      origin: { kind: 'user' }, steps: [step], contentRefs: [stepsRef, framesRef] }] }), 2));
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(content.mock.calls[0]?.[0].ref).toEqual(framesRef);
      expect(controller.getState().blocks.filter((block) => block.kind === 'assistant').map((block) => block.text)).toEqual(['earlier in this step', 'latest']);
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(content.mock.calls[1]?.[0].ref).toEqual(stepsRef);
      expect(controller.getState().blocks.filter((block) => block.kind === 'assistant').map((block) => block.text)).toEqual(['earlier step', 'earlier in this step', 'latest']);
      expect(view.transcript.page).not.toHaveBeenCalled();
    } finally { controller.close(); }
  });


  it('reports a reverse structure failure at the top edge and retries without losing its tail or ref', async () => {
    const source = { kind: 'turn' as const, id: 'retry-tail' };
    const ref: import('@kiki/transcript').ContentRef = { source, revision: 'fixed-tail', path: ['steps'], kind: 'array', direction: 'backward', offset: 1, total: 2 };
    const step = { kind: 'step' as const, stepId: 's1', turnId: source.id, ordinal: 1, state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: 'f1', role: 'assistant' as const, text: 'latest' }] };
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>()
      .mockRejectedValueOnce(new Error('reverse page unavailable'))
      .mockResolvedValueOnce({ ref, start: 0, value: [{ ...step, stepId: 's0', ordinal: 0, frames: [{ ...step.frames[0]!, frameId: 'f0', text: 'earlier' }] }], contentRefs: [] });
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: source.id, ordinal: 0, state: 'completed',
      origin: { kind: 'user' }, steps: [step], contentRefs: [ref] }] }), 2));
    try {
      expect(await controller.loadOlderMessages()).toBe(false);
      expect(controller.getState()).toMatchObject({ loadingOlder: false, hasMoreHistory: true, olderError: 'reverse page unavailable' });
      expect(controller.getState().blocks.filter(block => block.kind === 'assistant').map(block => block.text)).toEqual(['latest']);
      expect(controller.contentRefsFor('main', source)).toEqual([ref]);
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
      expect(controller.getState().blocks.filter(block => block.kind === 'assistant').map(block => block.text)).toEqual(['earlier', 'latest']);
      expect(controller.contentRefsFor('main', source)).toEqual([]);
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('keeps the %s older gesture attached when its mounted content reader unmounts', async (agentId) => {
    const source = { kind: 'turn' as const, id: 'shared-tail' };
    const ref: ContentRef = { source, revision: 'shared-revision', path: ['steps'], kind: 'array', direction: 'backward', offset: 1, total: 2 };
    const step = { kind: 'step' as const, stepId: 's1', turnId: source.id, ordinal: 1, state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: 'f1', role: 'assistant' as const, text: 'retained tail' }] };
    let complete!: (segment: import('@kiki/transcript').ContentSegment) => void;
    let readSignal: AbortSignal | undefined;
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>((_input, options) => {
      readSignal = options?.signal;
      return new Promise(resolve => { complete = resolve; });
    });
    const { controller, deliver, view } = harness(undefined, content);
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('shared-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [{ kind: 'turn', turnId: source.id, ordinal: 0, state: 'completed',
      origin: { kind: 'user' }, prompt: 'original opening', steps: [step], contentRefs: [ref] }] }), 2));
    const state = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    const mounted = controller.beginContentRead(agentId, source, ['steps']);
    try {
      await vi.waitFor(() => { expect(content).toHaveBeenCalledOnce(); });
      const older = controller.loadOlderMessages(agentId);
      mounted.release();
      expect(readSignal?.aborted).toBe(false);
      complete({ ref, start: 0, value: [{ ...step, stepId: 's0', ordinal: 0,
        frames: [{ ...step.frames[0]!, frameId: 'f0', text: 'earlier content' }] }], contentRefs: [] });
      expect(await older).toBe(true);
      expect(state().olderError).toBeUndefined();
      expect(state().blocks.filter(block => block.kind === 'assistant').map(block => block.text)).toEqual(['earlier content', 'retained tail']);
      expect(state().blocks.some(block => block.kind === 'user' && block.text === 'original opening')).toBe(true);
      expect(controller.contentRefsFor(agentId, source)).toEqual([]);
      expect(content).toHaveBeenCalledOnce();
      expect(view.transcript.page).not.toHaveBeenCalled();
    } finally { mounted.release(); controller.close(); }
  });

  it.each(['resolve', 'reject'] as const)('detaches a cancelled reverse flight before immediate retry and ignores its late %s', async (late) => {
    const source = { kind: 'turn' as const, id: 'immediate-retry-tail' };
    const ref: import('@kiki/transcript').ContentRef = { source, revision: 'fixed-tail', path: ['steps'], kind: 'array', direction: 'backward', offset: 1, total: 2 };
    const step = { kind: 'step' as const, stepId: 's1', turnId: source.id, ordinal: 1, state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: 'f1', role: 'assistant' as const, text: 'latest' }] };
    const pending: Array<{ resolve: (segment: import('@kiki/transcript').ContentSegment) => void; reject: (error: Error) => void; signal?: AbortSignal }> = [];
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>((_input, options) => new Promise((resolve, reject) => {
      pending.push({ resolve, reject, signal: options?.signal });
    }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: source.id, ordinal: 0, state: 'completed',
      origin: { kind: 'user' }, steps: [step], contentRefs: [ref] }] }), 2));
    const request = new AbortController();
    try {
      const abandoned = controller.loadOlderMessages('main', request.signal);
      request.abort();
      expect(await abandoned).toBe(false);
      expect(pending[0]?.signal?.aborted).toBe(true);
      const fresh = controller.loadOlderMessages();
      expect(content).toHaveBeenCalledTimes(2);
      expect(pending[1]?.signal?.aborted).toBe(false);
      if (late === 'reject') pending[0]!.reject(new Error('obsolete failure'));
      else pending[0]!.resolve({ ref, start: 0, value: [{ ...step, stepId: 'old', ordinal: 0 }], contentRefs: [] });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(controller.getState().loadingOlder).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
      expect(controller.getState().detailLoads[`content:${JSON.stringify(ref)}`]).toEqual({ status: 'loading' });
      pending[1]!.resolve({ ref, start: 0, value: [{ ...step, stepId: 's0', ordinal: 0, frames: [{ ...step.frames[0]!, frameId: 'f0', text: 'fresh earlier' }] }], contentRefs: [] });
      expect(await fresh).toBe(true);
      expect(controller.getState().blocks.filter(block => block.kind === 'assistant').map(block => block.text)).toEqual(['fresh earlier', 'latest']);
      expect(controller.getState().loadingOlder).toBe(false);
    } finally { controller.close(); }
  });

  it('cancels a reverse structure page without publishing its result over the retained tail', async () => {
    const source = { kind: 'turn' as const, id: 'cancel-tail' };
    const ref: import('@kiki/transcript').ContentRef = { source, revision: 'fixed-tail', path: ['steps'], kind: 'array', direction: 'backward', offset: 1, total: 2 };
    const step = { kind: 'step' as const, stepId: 's1', turnId: source.id, ordinal: 1, state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: 'f1', role: 'assistant' as const, text: 'latest' }] };
    let resolve!: (value: import('@kiki/transcript').ContentSegment) => void;
    let readSignal: AbortSignal | undefined;
    const content = vi.fn((_input, options) => {
      readSignal = options?.signal;
      return new Promise<import('@kiki/transcript').ContentSegment>((complete) => { resolve = complete; });
    }) as SessionViewFacade['transcript']['content'];
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: source.id, ordinal: 0, state: 'completed',
      origin: { kind: 'user' }, steps: [step], contentRefs: [ref] }] }), 2));
    const request = new AbortController();
    try {
      const pending = controller.loadOlderMessages('main', request.signal);
      await vi.waitFor(() => { expect(readSignal).toBeDefined(); });
      request.abort();
      expect(await pending).toBe(false);
      expect(readSignal?.aborted).toBe(true);
      resolve({ ref, start: 0, value: [{ ...step, stepId: 's0', ordinal: 0 }], contentRefs: [] });
      await new Promise((complete) => setTimeout(complete, 30));
      expect(controller.getState().blocks.filter((block) => block.kind === 'assistant')).toHaveLength(1);
      expect(controller.contentRefsFor('main', source)).toEqual([ref]);
      expect(controller.getState().loadingOlder).toBe(false);
    } finally { controller.close(); }
  });


  it('loads the complete queued edit content instead of submitting its truncated media preview', async () => {
    const source = { kind: 'prompt' as const, id: 'queued-original' };
    const ref: import('@kiki/transcript').ContentRef = { source, revision: 'original', path: ['content', 1, 'source', 'data'], kind: 'text', offset: 4, total: 8 };
    const content = vi.fn(async () => ({ ref, value: 'BBBB', contentRefs: [] }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ prompts: [{ promptId: source.id, status: 'queued', createdAt: FIXED_AT,
      content: [{ type: 'text', text: 'full text' }, { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: 'AAAA' } }], contentRefs: [ref] }] }), 2));
    try {
      const original = await controller.readQueuedPromptContent(source.id);
      expect(original).toEqual([{ type: 'text', text: 'full text' }, { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: 'AAAABBBB' } }]);
      expect(content).toHaveBeenCalledTimes(1);
      expect(controller.contentRefsFor('main', source)).toEqual([]);
    } finally { controller.close(); }
  });

  it('finishes a visible 8/14 structure during live tail updates and keeps later output streaming without retry', async () => {
    const source = { kind: 'turn' as const, id: 'live-turn' };
    const ref: import('@kiki/transcript').ContentRef = { source, revision: 'fixed-14', path: ['steps'], kind: 'array', offset: 8, total: 14 };
    const steps = Array.from({ length: 14 }, (_, ordinal) => ({ kind: 'step' as const, stepId: `s${ordinal}`, turnId: source.id, ordinal, state: 'running' as const,
      frames: [{ kind: 'text' as const, frameId: `f${ordinal}`, role: 'assistant' as const, text: 'saved' }] }));
    let complete!: (value: import('@kiki/transcript').ContentSegment) => void;
    const content = vi.fn(() => new Promise<import('@kiki/transcript').ContentSegment>(resolve => { complete = resolve; }));
    const { controller, deliver } = harness(undefined, content, undefined, { schedule: callback => setTimeout(callback, 0), cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) });
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: source.id, ordinal: 0, state: 'running', origin: { kind: 'user' }, prompt: 'Visible live turn', steps: steps.slice(0, 8), contentRefs: [ref] }] }), 2));
    const release = controller.retainHistoryStructure('main', source.id);
    try {
      await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(1));
      deliver(opsEvent('main', [
        { op: 'step.upsert', turnId: source.id, step: { kind: 'step', stepId: 's13', turnId: source.id, ordinal: 13, state: 'running' } },
        { op: 'frame.upsert', turnId: source.id, stepId: 's13', frame: { kind: 'text', frameId: 'f13', role: 'assistant', text: 'live' } },
        { op: 'append', target: { type: 'frame', turnId: source.id, stepId: 's13', frameId: 'f13' }, offset: 4, text: ' response' },
      ], 3));
      complete({ ref, value: steps.slice(8), contentRefs: [] });
      await vi.waitFor(() => expect(controller.contentRefsFor('main', source)).toEqual([]));
      expect(controller.getState().blocks.filter(block => block.kind === 'assistant')).toHaveLength(14);
      expect(controller.getState().blocks.at(-1)).toMatchObject({ kind: 'assistant', text: 'live response' });
      deliver(opsEvent('main', [{ op: 'append', target: { type: 'frame', turnId: source.id, stepId: 's13', frameId: 'f13' }, offset: 13, text: ' continues' }], 4));
      await vi.waitFor(() => expect(controller.getState().blocks.at(-1)).toMatchObject({ kind: 'assistant', text: 'live response continues' }));
      expect(content).toHaveBeenCalledTimes(1);
      expect(Object.values(controller.getState().detailLoads).some(load => load.status === 'error')).toBe(false);
    } finally { release(); controller.close(); }
  });


  it.each(['main', 'child'] as const)('reads only the requested %s turn structure and leaves other cold turns unread', async (agentId) => {
    const turns = [3, 1].map((total, ordinal) => {
      const source = { kind: 'turn' as const, id: `turn-${ordinal}` };
      const ref: import('@kiki/transcript').ContentRef = { source, revision: 'latest-first', path: ['steps'], kind: 'array', offset: 0, total };
      const steps = Array.from({ length: total }, (_, step) => ({ stepId: `${source.id}-step-${step}`, ordinal: step, state: 'completed' as const,
        frames: [{ kind: 'tool' as const, frameId: `${source.id}-frame-${step}`, toolCallId: `${source.id}-call-${step}`, toolName: 'Example', state: 'completed' as const, output: 'preview' }] }));
      return { source, ref, steps, preview: { kind: 'turn' as const, turnId: source.id, ordinal, state: 'completed' as const,
        origin: { kind: 'user' as const }, prompt: `Message ${ordinal}`, steps: [], contentRefs: [ref] } };
    });
    const content = vi.fn(async ({ ref }: { ref: import('@kiki/transcript').ContentRef }) => {
      const turn = turns.find((turn) => turn.source.id === ref.source.id)!;
      return { ref, value: turn.steps.slice(ref.offset, ref.offset + 1), contentRefs: [],
        next: ref.offset + 1 < ref.total ? { ...ref, offset: ref.offset + 1 } : undefined };
    });
    const { controller, deliver, view } = harness(undefined, content);
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('child-view', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: turns.map((turn) => turn.preview) }), 2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(content).not.toHaveBeenCalled();
    const release = controller.retainHistoryStructure(agentId, turns[1]!.source.id);
    try {
      await vi.waitFor(() => {
        const state = agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
        expect(state.blocks.filter((block) => block.kind === 'tool')).toHaveLength(1);
        expect(state.contentRefs?.some((ref) => ref.source.id === 'turn-1' && ref.path[0] === 'steps')).toBe(false);
      });
      expect(content.mock.calls.map(([input]) => input.ref.source.id)).toEqual(['turn-1']);
      expect((agentId === 'main' ? controller.getState() : controller.getAgentState(agentId)).contentRefs).toContainEqual(turns[0]!.ref);
      expect(view.transcript.page).not.toHaveBeenCalled();
    } finally { release(); controller.close(); }
  });

  it('continues a retained turn structure when its references arrive after the reader', async () => {
    const source = { kind: 'turn' as const, id: 'late-structure' };
    const ref: import('@kiki/transcript').ContentRef = { source, revision: 'late', path: ['steps'], kind: 'array', offset: 0, total: 1 };
    const turn = { kind: 'turn' as const, turnId: source.id, ordinal: 0, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'Visible turn', steps: [] };
    const content = vi.fn(async () => ({ ref, value: [{ stepId: 'step', ordinal: 0, state: 'completed' as const,
      frames: [{ kind: 'tool' as const, frameId: 'frame', toolCallId: 'call', toolName: 'Example', state: 'completed' as const, output: 'loaded' }] }], contentRefs: [] }));
    const { controller, deliver, view } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [turn] }), 2));
    const release = controller.retainHistoryStructure('main', source.id);
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(content).not.toHaveBeenCalled();
      deliver(opsEvent('main', [{ op: 'turn.upsert', turn: { ...turn, contentRefs: [ref] } }], 3));
      await vi.waitFor(() => expect(controller.getState().blocks.filter((block) => block.kind === 'tool')).toHaveLength(1));
      expect(content).toHaveBeenCalledTimes(1);
      expect(view.transcript.page).not.toHaveBeenCalled();
    } finally { release(); controller.close(); }
  });

  it.each(['main', 'child'] as const)('automatically restores 0/6 step structures and new nested frame refs for opened %s history through preparation and transient failure', async (agentId) => {
    const { RPCError } = await import('@kiki/klient/session-view');
    const source = { kind: 'turn' as const, id: 'structure-turn' };
    const canonical = { kind: 'turn' as const, turnId: source.id, ordinal: 0, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'old historical structure', steps: Array.from({ length: 6 }, (_, step) => ({
        stepId: `step-${step}`, ordinal: step, state: 'completed' as const,
        frames: Array.from({ length: 7 }, (_, frame) => ({ kind: 'tool' as const, frameId: `frame-${step}-${frame}`,
          toolCallId: `call-${step}-${frame}`, toolName: 'Example', state: 'completed' as const, output: 'preview' })),
      })) };
    const structural: import('@kiki/transcript').ContentRef = { source, revision: 'fixture-structure', path: ['steps'], kind: 'array', offset: 0, total: 6 };
    const preview = { ...canonical, steps: [], contentRefs: [structural] };
    const content = vi.fn().mockRejectedValueOnce(new RPCError(40923, 'preparing'))
      .mockRejectedValueOnce(new RPCError(-1, 'temporary disconnect'))
      .mockImplementation(async ({ ref }: { ref: import('@kiki/transcript').ContentRef }) => {
        if (ref.path.length === 1) {
          const steps = canonical.steps.slice(ref.offset, ref.offset + 3);
          return { ref, value: steps.map((step) => ({ ...step, frames: [] })),
            contentRefs: steps.map((step) => ({ ...structural, path: ['steps', step.ordinal, 'frames'], total: 7 })),
            next: ref.offset + 3 < 6 ? { ...ref, offset: ref.offset + 3 } : undefined };
        }
        return { ref, value: canonical.steps[Number(ref.path[1])]!.frames, contentRefs: [] };
      });
    const { controller, deliver, view } = harness(undefined, content);
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('child-view', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [preview] }), 2));
    const release = controller.retainHistoryStructure(agentId, source.id);
    try {
      await vi.waitFor(() => {
        const state = agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
        expect(state.blocks.filter((block) => block.kind === 'tool')).toHaveLength(42);
        expect(state.contentRefs?.some((ref) => ref.path[0] === 'steps')).toBe(false);
        expect(Object.values(state.detailLoads).some((load) => load.status === 'error')).toBe(false);
      }, { timeout: 5000 });
      expect(content.mock.calls.length).toBeGreaterThan(2);
      expect(view.transcript.page).not.toHaveBeenCalled();
    } finally { release(); controller.close(); }
  });

  it('reports a stalled step segment once instead of automatically looping on an unchanged reference', async () => {
    const ref: import('@kiki/transcript').ContentRef = { source: { kind: 'turn', id: 'stalled' }, revision: 'r', path: ['steps'], kind: 'array', offset: 0, total: 6 };
    const content = vi.fn(async () => ({ ref, value: [], next: ref, contentRefs: [] }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 'stalled', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'retained prompt', steps: [], contentRefs: [ref] }] }), 2));
    const release = controller.retainHistoryStructure('main', 'stalled');
    try {
      await vi.waitFor(() => expect(Object.values(controller.getState().detailLoads)).toContainEqual({ status: 'error', message: 'Content segment did not advance its reference' }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(content).toHaveBeenCalledTimes(1);
      expect(controller.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({ text: 'retained prompt' });
      expect(controller.getState().contentRefs).toContainEqual(ref);
    } finally { release(); controller.close(); }
  });


  it('retains inventory counts beyond the roster window and refreshes a cold child completion without reading its body', async () => {
    const { controller, view, deliver } = harness(undefined);
    const counts = { total: 301, subagents: 300, completed: 299, failed: 0, cancelled: 0, active: 1, unknown: 0 };
    const shell: SessionSnapshotResponse = { as_of_seq: 1, epoch: 'e', session, in_flight_turn: null,
      messages: { items: [], has_more: false }, pending_approvals: [], pending_questions: [], subagents: [], agent_counts: counts };
    vi.mocked(view.snapshot).mockResolvedValue(shell);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot(), 2));
    expect(controller.getState().agentCounts).toEqual(counts);
    expect(controller.getState().snapshotSubagents).toEqual([]);
    expect(view.transcript.page).not.toHaveBeenCalled();
    vi.mocked(view.snapshot).mockResolvedValue({ ...shell, as_of_seq: 2, agent_counts: { ...counts, completed: 300, active: 0 },
      subagents: [{ id: 'old-child', agent_id: 'old-child', session_id: 'session_test', kind: 'subagent',
        description: 'Old child', status: 'completed', live: false, created_at: FIXED_AT }] });
    deliver(opsEvent('main', [{ op: 'task.upsert', task: { taskId: 'old-child-task', agentId: 'old-child', kind: 'subagent', state: 'completed', detached: false, startedAt: FIXED_AT, outputTail: '' } }], 3));
    await vi.waitFor(() => expect(controller.getState().agentCounts?.completed).toBe(300));
    expect(controller.getState().agentCounts?.total).toBe(301);
    expect(view.transcript.page).not.toHaveBeenCalled();
    expect(controller.getAgentState('old-child').loaded).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    const reads = vi.mocked(view.snapshot).mock.calls.length;
    deliver(opsEvent('main', [{ op: 'task.upsert', task: { taskId: 'old-child-task', agentId: 'old-child', kind: 'subagent', state: 'completed', detached: false, startedAt: FIXED_AT, outputTail: 'updated preview' } }], 4));
    await Promise.resolve();
    expect(view.snapshot).toHaveBeenCalledTimes(reads);
    controller.close();
  });

  it('continues root shell fields without losing transcript references', async () => {
    const root: import('@kiki/transcript').ContentRef = { source: { kind: 'snapshot', id: '' }, revision: 'fixture-root', path: ['session', 'title'], kind: 'text', offset: 3, total: 6 };
    const content = vi.fn(async () => ({ ref: root, value: 'def', contentRefs: [] }));
    const { controller, view, deliver } = harness(undefined, content);
    vi.mocked(view.snapshot).mockResolvedValue({ as_of_seq: 1, epoch: 'e', session: { ...session, title: 'abc' }, in_flight_turn: null, contentRefs: [root] } as SessionSnapshotResponse);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot(), 2));
    expect(controller.getState().contentRefs).toEqual([root]);
    await expect(controller.loadContentSegment('main', root)).resolves.toBe(true);
    expect(content.mock.contexts[0]).toBe(view.transcript);
    expect(controller.getState().session?.title).toBe('abcdef');
    expect(controller.getState().contentRefs).toEqual([]);
    controller.close();
  });

  it('loads global entities one explicit page at a time while a live entity wins over stale page data', async () => {
    const pageTask = (taskId: string, outputTail: string) => ({ taskId, outputTail, kind: 'shell' as const, state: 'completed' as const, detached: false, startedAt: FIXED_AT });
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>()
      .mockResolvedValueOnce({ session_id: 'session_test', agent_id: 'main', kind: 'task', items: [pageTask('task-shell', 'stale page output'), pageTask('task-b', 'page b')], has_more: true, next_cursor: 'next-page', total: 3 })
      .mockResolvedValueOnce({ session_id: 'session_test', agent_id: 'main', kind: 'task', items: [pageTask('task-c', 'page c')], has_more: false, total: 3 });
    const { controller, deliver, view } = harness(undefined, undefined, entities);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ tasks: [shellTask('live output', false)], items: windowed().items }), 2));
    expect(entities).not.toHaveBeenCalled();
    await expect(controller.loadTranscriptEntities('main', 'task')).resolves.toBe(true);
    expect(entities).toHaveBeenCalledTimes(1);
    expect(entities.mock.contexts[0]).toBe(view.transcript);
    expect(shellOf(controller)?.output).toBe('live output');
    expect(controller.getState().globalCoverage?.tasks).toEqual({ returned: 2, total: 3, hasMore: true });
    await expect(controller.loadTranscriptEntities('main', 'task')).resolves.toBe(true);
    expect(entities).toHaveBeenLastCalledWith({ agentId: 'main', kind: 'task', cursor: 'next-page', limit: 20 }, { signal: expect.any(AbortSignal) });
    expect(controller.getState().globalCoverage?.tasks).toEqual({ returned: 3, total: 3, hasMore: false });
    await expect(controller.loadTranscriptEntities('main', 'task')).resolves.toBe(false);
    expect(entities).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it('clears stale and cancelled segment loading without changing the visible body', async () => {
    const ref: import('@kiki/transcript').ContentRef = { source: { kind: 'task', id: 'task-shell' }, revision: 'fixture-version', path: ['outputTail'], kind: 'text', offset: 3, total: 6 };
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>((_input, options) => new Promise<import('@kiki/transcript').ContentSegment>((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    const key = `content:${JSON.stringify(ref)}`;
    await expect(controller.loadContentSegment('main', ref)).resolves.toBe(false);
    expect(controller.getState().detailLoads[key]).toBeUndefined();
    deliver(resetEvent('main', emptySnapshot({ tasks: [{ ...shellTask('abc', false), contentRefs: [ref] }], items: windowed().items }), 2));
    const pending = controller.loadContentSegment('main', ref);
    expect(controller.getState().detailLoads[key]).toEqual({ status: 'loading' });
    controller.cancelContentSegment('main', ref);
    await expect(pending).resolves.toBe(false);
    expect(controller.getState().detailLoads[key]).toBeUndefined();
    expect(shellOf(controller)?.output).toBe('abc');
    controller.close();
  });

  it('continues a marker-only history window using its item cursor', async () => {
    const { controller, deliver, view } = harness(undefined);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'marker', markerId: 'm1', marker: 'clear' }], hasMoreOlder: true, olderCursor: 'marker:m1' }), 2, true));
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage('main', [{ kind: 'marker', markerId: 'm0', marker: 'clear' }], { cursor: { seq: 2, epoch: 'e' } }));
    await expect(controller.loadOlderMessages()).resolves.toBe(true);
    expect(view.transcript.page).toHaveBeenCalledWith({ agentId: 'main', beforeTurn: undefined, beforeItem: 'marker:m1', pageSize: 40 }, { signal: expect.any(AbortSignal) });
    expect(controller.getState().loadingOlder).toBe(false);
    controller.close();
  });

  it('routes a frame output segment to the same canonical tool card and locator identity', async () => {
    const ref = contentRef({ kind: 'frame', id: 'read-frame', turnId: 't1', stepId: 's1' }, { revision: 'fixture-version', path: ['output'], kind: 'text', offset: 3, total: 6 });
    const content = vi.fn(async () => ({ ref, value: 'def', contentRefs: [] }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [
      makeTurn('t1', 1, { steps: [makeStep('s1', 't1', 1, [toolFrame('read-frame', 'read-call', 'Read', { state: 'done', output: 'abc', contentRefs: [ref] })])] }),
    ] }), 2));
    expect(controller.getState().contentRefs).toEqual([ref]);
    expect(content).not.toHaveBeenCalled();
    await expect(controller.loadContentSegment('main', ref)).resolves.toBe(true);
    expect(content).toHaveBeenCalledWith({ agentId: 'main', ref }, { signal: expect.any(AbortSignal) });
    expect(controller.getState().blocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'tool', id: 'tool-read-call', toolCallId: 'read-call', frameId: 'read-frame', stepId: 's1', turnId: 't1', output: 'abcdef' }),
    ]));
    expect(controller.getState().contentRefs).toEqual([]);
    await expect(controller.loadContentSegment('main', ref)).resolves.toBe(false);
    expect(content).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('continues the actual shell task output without replacing it with the frame output', async () => {
    const ref = taskTextRef('task-shell', 'fixture-version');
    const content = vi.fn(async () => ({ ref, value: 'def', contentRefs: [] }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [
      makeTurn('t1', 1, { steps: [makeStep('s1', 't1', 1, [toolFrame('bash-frame', 'bash-call', 'Bash', { state: 'done', taskId: 'task-shell', input: { command: 'echo fixture' }, output: 'frame output' })])] }),
    ], tasks: [{ ...shellTask('abc', false), contentRefs: [ref] }] }), 2));
    expect(shellOf(controller)).toMatchObject({ output: 'abc', outputTaskId: 'task-shell', frameId: 'bash-frame', stepId: 's1' });
    await expect(controller.loadContentSegment('main', ref)).resolves.toBe(true);
    expect(shellOf(controller)).toMatchObject({ id: 'shell-bash-call', commandId: 'bash-call', output: 'abcdef', outputTaskId: 'task-shell' });
    controller.close();
  });
  it('projects the truncated tail with a detail marker and the window coverage', async () => {
    const { controller, deliver } = harness(vi.fn());
    await controller.open();
    deliver(resetEvent('main', windowed(), 2, true));
    expect(shellOf(controller)).toMatchObject({ output: '…tail line', outputDetail: { agentId: 'main', taskId: 'task-shell' } });
    expect(controller.getState().globalCoverage?.tasks).toEqual({ returned: 64, total: 70, hasMore: true });
    controller.close();
  });

  it('tolerates a reset from a server without windowed globals', async () => {
    const { controller, deliver } = harness(undefined);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ tasks: [shellTask('whole output', false)],
      items: windowed().items }), 2));
    expect(shellOf(controller)).toMatchObject({ output: 'whole output', outputDetail: undefined });
    expect(controller.getState().globalCoverage).toBeUndefined();
    await expect(controller.loadTranscriptDetail('main', 'task', 'task-shell')).resolves.toBe(false);
    controller.close();
  });

  it('publishes loading, then the full body; a failure publishes an error that a retry clears', async () => {
    let settle: ((value: SessionViewTranscriptDetail) => void) | undefined;
    const detail = vi.fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockImplementationOnce(() => new Promise<SessionViewTranscriptDetail>((resolve) => { settle = resolve; }));
    const { controller, deliver, view } = harness(detail);
    await controller.open();
    deliver(resetEvent('main', windowed(), 2, true));
    const key = transcriptDetailKey('task', 'task-shell');

    await expect(controller.loadTranscriptDetail('main', 'task', 'task-shell')).resolves.toBe(false);
    expect(controller.getState().detailLoads[key]).toEqual({ status: 'error', message: 'network down' });
    expect(shellOf(controller)?.output).toBe('…tail line');

    const retry = controller.loadTranscriptDetail('main', 'task', 'task-shell');
    // A second click while in flight joins the same read.
    const joined = controller.loadTranscriptDetail('main', 'task', 'task-shell');
    expect(controller.getState().detailLoads[key]).toEqual({ status: 'loading' });
    settle!(taskDetail('line 1\nline 2\n…tail line'));
    await expect(retry).resolves.toBe(true);
    await expect(joined).resolves.toBe(true);
    expect(detail).toHaveBeenCalledTimes(2);
    expect(detail.mock.contexts).toEqual([view.transcript, view.transcript]);
    expect(detail).toHaveBeenLastCalledWith({ agentId: 'main', kind: 'task', id: 'task-shell' }, { signal: expect.any(AbortSignal) });
    expect(controller.getState().detailLoads[key]).toBeUndefined();
    expect(shellOf(controller)).toMatchObject({ output: 'line 1\nline 2\n…tail line', outputDetail: undefined });
    controller.close();
  });

  it('keeps a newer live upsert instead of an older detail read', async () => {
    let settle: ((value: SessionViewTranscriptDetail) => void) | undefined;
    const detail = vi.fn(() => new Promise<SessionViewTranscriptDetail>((resolve) => { settle = resolve; }));
    const { controller, deliver } = harness(detail);
    await controller.open();
    deliver(resetEvent('main', windowed(), 2, true));
    const pending = controller.loadTranscriptDetail('main', 'task', 'task-shell');
    deliver(opsEvent('main', [{ op: 'task.upsert', task: shellTask('live full output', false) }], 3));
    settle!(taskDetail('stale full output'));
    await expect(pending).resolves.toBe(false);
    expect(shellOf(controller)?.output).toBe('live full output');
    controller.close();
  });

  it('hydrates a queued prompt whose content the window omitted', async () => {
    const detail = vi.fn(async (): Promise<SessionViewTranscriptDetail> => ({
      session_id: 'session_test', agent_id: 'main', kind: 'prompt',
      prompt: { promptId: 'p-long', status: 'queued', createdAt: FIXED_AT, queuePosition: 0, content: [{ type: 'text', text: 'a very long queued prompt' }] },
    } as SessionViewTranscriptDetail));
    const { controller, deliver } = harness(detail);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({
      prompts: [{ promptId: 'p-long', status: 'queued', createdAt: FIXED_AT, queuePosition: 0, detailRef: { kind: 'prompt', promptId: 'p-long' } }],
    } as Partial<AgentTranscriptSnapshot>), 2));
    await vi.waitFor(() => { expect(detail).toHaveBeenCalledWith({ agentId: 'main', kind: 'prompt', id: 'p-long' }, { signal: expect.any(AbortSignal) }); });
    await vi.waitFor(() => {
      const user = controller.getState().blocks.find((block): block is UserBlock => block.kind === 'user');
      expect(user?.text).toContain('a very long queued prompt');
    });
    controller.close();
  });

  it('marks an attachment whose source was omitted so it can be read on open', async () => {
    const { controller, deliver } = harness(vi.fn());
    await controller.open();
    const turn = {
      kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user', payload: { promptId: 'p1', userMessageId: 'um1' } },
      prompt: 'see image', attachmentIds: ['att-1'], startedAt: FIXED_AT, steps: [],
    };
    deliver(resetEvent('main', emptySnapshot({
      items: [turn] as unknown as AgentTranscriptSnapshot['items'],
      attachments: [{ attachmentId: 'att-1', mediaType: 'image/png', name: 'shot.png', size: 900_000, detailRef: { kind: 'attachment', attachmentId: 'att-1' } }],
    }), 2));
    const user = controller.getState().blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(user?.media).toEqual([expect.objectContaining({
      kind: 'image', name: 'shot.png', detail: { agentId: 'main', attachmentId: 'att-1' },
    })]);
    expect(user?.media?.[0]?.url).toBeUndefined();
    controller.close();
  });
});


describe('visible snapshot and attachment continuation', () => {
  it('automatically patches real snapshot.subagents into the existing roster without opening a child', async () => {
    const ref: import('@kiki/transcript').ContentRef = { source: { kind: 'snapshot', id: '' }, revision: 'subagents', path: ['subagents'], kind: 'array', offset: 4, total: 6 };
    const children = Array.from({ length: 6 }, (_, index) => ({ id: `child${index}`, agent_id: `child${index}`, session_id: session.id, kind: 'subagent', description: `child${index}`, status: 'completed', live: false, created_at: FIXED_AT }));
    const content = vi.fn(async () => ({ ref, value: children.slice(4), contentRefs: [] }));
    const { controller, view, deliver } = harness(undefined, content);
    vi.mocked(view.snapshot).mockResolvedValue({ as_of_seq: 1, epoch: 'e', session, in_flight_turn: null, subagents: children.slice(0, 4), contentRefs: [ref] } as unknown as SessionSnapshotResponse);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot(), 2));
    expect(controller.getState().snapshotSubagents).toHaveLength(4);
    await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(6));
    expect(content).toHaveBeenCalledTimes(1);
    expect(view.transcript.page).not.toHaveBeenCalled();
    expect(controller.getState().snapshotSubagents?.map((child) => child.agent_id)).toEqual(children.map((child) => child.agent_id));
    expect(controller.getState().contentRefs).toEqual([]);
    controller.close();
  });

  it('retains hydrated roster rows when a later cold shell snapshot only carries the first preview page', async () => {
    const ref: import('@kiki/transcript').ContentRef = { source: { kind: 'snapshot', id: '' }, revision: 'subagents', path: ['subagents'], kind: 'array', offset: 4, total: 6 };
    const children = Array.from({ length: 6 }, (_, index) => ({ id: `child${index}`, agent_id: `child${index}`, session_id: session.id, kind: 'subagent', description: `child${index}`, status: 'completed', activity_status: 'completed', status_source: 'metadata', live: false, created_at: FIXED_AT }));
    const content = vi.fn(async () => ({ ref, value: children.slice(4), contentRefs: [] }));
    const { controller, view, deliver } = harness(undefined, content);
    const preview = { as_of_seq: 1, epoch: 'e', session, in_flight_turn: null, subagents: children.slice(0, 4), contentRefs: [ref] } as unknown as SessionSnapshotResponse;
    vi.mocked(view.snapshot).mockResolvedValue(preview);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot(), 2));
    await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(6));
    expect(controller.getForest()?.byId['child5']).toBeDefined();
    vi.mocked(view.snapshot).mockResolvedValue({ ...preview, as_of_seq: 3 });
    controller.suspend();
    await controller.resume();
    await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(6));
    expect(controller.getForest()?.byId['child5']).toBeDefined();
    controller.close();
  });

  it('loads a missing attachment referenced by a visible turn through the existing by-ID action', async () => {
    const detail = vi.fn(async () => ({ session_id: session.id, agent_id: 'main', kind: 'attachment', attachment: { attachmentId: 'att0', mediaType: 'image/png', source: { kind: 'session_media', fileId: 'file0' } } }) as SessionViewTranscriptDetail);
    const { controller, deliver } = harness(detail);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'image', attachmentIds: ['att0'], steps: [] }] }), 2));
    const user = () => controller.getState().blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(user()?.media).toEqual([{ kind: 'file', detail: { agentId: 'main', attachmentId: 'att0' } }]);
    await expect(controller.loadTranscriptDetail('main', 'attachment', 'att0')).resolves.toBe(true);
    expect(user()?.media).toEqual([expect.objectContaining({ kind: 'image', fileId: 'file0' })]);
    controller.close();
  });
});

it('restores evicted marker previews in older-page snapshots without retaining hydrated payloads', async () => {
  const { applyContentSegment, restoreContentPreview } = await import('@kiki/transcript');
  const { replaceSnapshotContentEntity } = await import('./transcript/content');
  const source = { kind: 'marker' as const, id: 'history-marker' };
  const ref = { source, revision: 'marker-r1', path: ['payload', 'text'], kind: 'text' as const, offset: 3, total: 400_000 };
  const preview = { kind: 'marker' as const, markerId: source.id, marker: 'hook', payload: { text: 'abc' }, contentRefs: [ref] };
  const hydrated = applyContentSegment(preview, { ref, value: 'x'.repeat(ref.total - ref.offset), contentRefs: [] });
  const other = { kind: 'marker' as const, markerId: 'other-marker', marker: 'clear' };
  const page = emptySnapshot({ items: [hydrated, other] });
  const restored = replaceSnapshotContentEntity(page, source, restoreContentPreview(hydrated, preview));
  expect(restored.items[0]).toEqual(preview);
  expect(restored.items[1]).toBe(other);
  expect(page.items[0]).toBe(hydrated);
  expect(replaceSnapshotContentEntity(page, { ...source, id: 'missing-marker' }, preview).items).toEqual(page.items);
});


describe('canonical tool copy', () => {
  function foundTool(output: string, turnId = 't-canonical', frameId = 'f-canonical', toolCallId = 'call'): SessionViewTranscriptDetail {
    return {
      session_id: 'session_test', agent_id: 'main', kind: 'tool',
      lookup: { status: 'found', turnId, stepId: 's1', frame: { kind: 'tool', frameId, toolCallId, name: 'Read', state: 'done', output } },
    } as SessionViewTranscriptDetail;
  }

  function toolTurn(turnId: string, toolCallId: string, output: string, frameId: string, ordinal = 1) {
    return {
      kind: 'turn' as const, turnId, ordinal, state: 'completed' as const, origin: { kind: 'user' as const },
      steps: [{ kind: 'step' as const, stepId: 's1', turnId, ordinal: 1, state: 'completed' as const, frames: [
        { kind: 'tool' as const, frameId, toolCallId, name: 'Read', state: 'done' as const, output },
      ] }],
    };
  }

  it('returns the found output when one copy crosses two preparing reads', async () => {
    const detail = vi.fn()
      .mockResolvedValueOnce({ session_id: 'session_test', agent_id: 'main', kind: 'tool', lookup: { status: 'preparing' } } as SessionViewTranscriptDetail)
      .mockResolvedValueOnce({ session_id: 'session_test', agent_id: 'main', kind: 'tool', lookup: { status: 'preparing' } } as SessionViewTranscriptDetail)
      .mockResolvedValueOnce(foundTool('fresh output'));
    const { controller } = harness(detail);
    await controller.open();
    try {
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('fresh output');
      expect(detail).toHaveBeenCalledTimes(3);
    } finally { controller.close(); }
  });

  it('rejects the copy when preparing is aborted', async () => {
    let release!: (value: SessionViewTranscriptDetail) => void;
    const detail = vi.fn(() => new Promise<SessionViewTranscriptDetail>((resolve) => { release = resolve; }));
    const { controller } = harness(detail);
    const abort = new AbortController();
    await controller.open();
    try {
      const pending = controller.copyToolCallField('main', 'call', 'output', abort.signal);
      await vi.waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
      release({ session_id: 'session_test', agent_id: 'main', kind: 'tool', lookup: { status: 'preparing' } } as SessionViewTranscriptDetail);
      await Promise.resolve();
      await Promise.resolve();
      abort.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(detail).toHaveBeenCalledTimes(1);
    } finally { controller.close(); }
  });

  it('rejects the copy when the canonical call is not found', async () => {
    const detail = vi.fn(async () => ({ session_id: 'session_test', agent_id: 'main', kind: 'tool', lookup: { status: 'not_found' } }) as SessionViewTranscriptDetail);
    const { controller } = harness(detail);
    await controller.open();
    try {
      await expect(controller.copyToolCallField('main', 'missing', 'output')).rejects.toThrow('Invocation is not ready');
      expect(detail).toHaveBeenCalledTimes(1);
    } finally { controller.close(); }
  });

  it('rejects the copy when the detail read fails', async () => {
    const detail = vi.fn(async () => { throw new Error('detail down'); });
    const { controller } = harness(detail);
    await controller.open();
    try {
      await expect(controller.copyToolCallField('main', 'call', 'output')).rejects.toThrow('detail down');
    } finally { controller.close(); }
  });

  it('returns the stored output when the call is still resident', async () => {
    const detail = vi.fn();
    const { controller, deliver } = harness(detail);
    await controller.open();
    try {
      deliver(resetEvent('main', emptySnapshot({ items: [toolTurn('t1', 'call', 'resident body', 'f1')] }), 2));
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('resident body');
      expect(detail).not.toHaveBeenCalled();
    } finally { controller.close(); }
  });

  it('returns the later output when the resident call result changes', async () => {
    const detail = vi.fn();
    const { controller, deliver } = harness(detail);
    await controller.open();
    try {
      deliver(resetEvent('main', emptySnapshot({ items: [toolTurn('t1', 'call', 'first body', 'f1')] }), 2));
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('first body');
      deliver(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: { kind: 'tool', frameId: 'f1', toolCallId: 'call', name: 'Read', state: 'done', output: 'late result' } }], 3));
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('late result');
      expect(detail).not.toHaveBeenCalled();
    } finally { controller.close(); }
  });

  it('returns the resident result when it arrives during a canonical read', async () => {
    let release!: (value: SessionViewTranscriptDetail) => void;
    const detail = vi.fn(() => new Promise<SessionViewTranscriptDetail>((resolve) => { release = resolve; }));
    const { controller, deliver } = harness(detail);
    await controller.open();
    try {
      const pending = controller.copyToolCallField('main', 'call', 'output');
      await vi.waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
      deliver(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: { kind: 'tool', frameId: 'f1', toolCallId: 'call', name: 'Read', state: 'done', output: 'late resident' } }], 2));
      release(foundTool('old canonical'));
      await expect(pending).resolves.toBe('late resident');
    } finally { controller.close(); }
  });

  it('returns the newer canonical output when the cached call is not in the store', async () => {
    const detail = vi.fn()
      .mockResolvedValueOnce(foundTool('old body', 't-old', 'f-old'))
      .mockResolvedValueOnce(foundTool('new body', 't-new', 'f-new'));
    const { controller } = harness(detail);
    await controller.open();
    try {
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('old body');
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('new body');
      expect(detail).toHaveBeenCalledTimes(2);
    } finally { controller.close(); }
  });

  it('returns the reused call output when the stored turn is removed', async () => {
    const detail = vi.fn(async () => foundTool('reused body', 't2', 'f2'));
    const { controller, deliver } = harness(detail);
    await controller.open();
    try {
      deliver(resetEvent('main', emptySnapshot({ items: [toolTurn('t1', 'call', 'stored body', 'f1')] }), 2));
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('stored body');
      expect(detail).not.toHaveBeenCalled();
      deliver(opsEvent('main', [{ op: 'items.remove', ids: ['t1'] }], 3));
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('reused body');
      expect(detail).toHaveBeenCalledTimes(1);
    } finally { controller.close(); }
  });

  it('returns the other turn output when one turn is removed', async () => {
    const detail = vi.fn();
    const { controller, deliver } = harness(detail);
    await controller.open();
    try {
      deliver(resetEvent('main', emptySnapshot({ items: [toolTurn('t1', 'gone', 'old body', 'f1', 1), toolTurn('t2', 'kept', 'kept body', 'f2', 2)] }), 2));
      deliver(opsEvent('main', [{ op: 'items.remove', ids: ['t1'] }], 3));
      await expect(controller.copyToolCallField('main', 'kept', 'output')).resolves.toBe('kept body');
      expect(detail).not.toHaveBeenCalled();
    } finally { controller.close(); }
  });

  it('does not copy a removed frame from the detail cache', async () => {
    const source = { kind: 'frame' as const, id: 'f1', turnId: 't1', stepId: 's1' };
    const detail = vi.fn();
    const { controller, deliver } = harness(detail);
    await controller.open();
    try {
      deliver(resetEvent('main', emptySnapshot({ items: [toolTurn('t1', 'call', 'stored body', 'f1')] }), 2));
      await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('stored body');
      deliver(opsEvent('main', [{ op: 'items.remove', ids: ['t1'] }], 3));
      await expect(controller.copyContentField('main', source, ['output'])).rejects.toThrow('Copy target unavailable');
    } finally { controller.close(); }
  });

  it('does not keep a stale found detail when removal cancels the in-flight read', async () => {
    let release!: (value: SessionViewTranscriptDetail) => void;
    const detail = vi.fn(() => new Promise<SessionViewTranscriptDetail>((resolve) => { release = resolve; }));
    const { controller, deliver } = harness(detail);
    await controller.open();
    try {
      const pending = controller.copyToolCallField('main', 'call', 'output');
      await vi.waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
      deliver(opsEvent('main', [
        { op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: { kind: 'tool', frameId: 'f1', toolCallId: 'call', name: 'Read', state: 'done', output: 'briefly resident' } },
        { op: 'items.remove', ids: ['t1'] },
      ], 2));
      release(foundTool('stale detail'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(controller.getToolCallDetail('main', 'call')?.status).not.toBe('found');
    } finally { controller.close(); }
  });

  function foundInput(prompt: string, frameId = 'f-canonical'): SessionViewTranscriptDetail {
    return {
      session_id: 'session_test', agent_id: 'main', kind: 'tool',
      lookup: { status: 'found', turnId: 't-canonical', stepId: 's1', frame: { kind: 'tool', frameId, toolCallId: 'call', name: 'AgentRun', state: 'done', input: { prompt } } },
    } as SessionViewTranscriptDetail;
  }

  it('refreshes a nonresident cached invocation before copying its nested input', async () => {
    const detail = vi.fn()
      .mockResolvedValueOnce(foundInput('old prompt'))
      .mockResolvedValueOnce({ session_id: 'session_test', agent_id: 'main', kind: 'tool', lookup: { status: 'preparing' } } as SessionViewTranscriptDetail)
      .mockResolvedValueOnce(foundInput('current prompt'));
    const { controller } = harness(detail);
    await controller.open();
    try {
      await controller.lookupToolCall('main', 'call');
      await expect(controller.copyContentField('main', { kind: 'frame', id: 'f-canonical', turnId: 't-canonical', stepId: 's1' }, ['input', 'prompt'])).resolves.toBe('current prompt');
      expect(detail).toHaveBeenCalledTimes(3);
    } finally { controller.close(); }
  });

  it('does not copy a reused canonical frame into the old nested input target', async () => {
    const detail = vi.fn()
      .mockResolvedValueOnce(foundInput('old prompt'))
      .mockResolvedValueOnce(foundInput('different target', 'f-reused'));
    const { controller } = harness(detail);
    await controller.open();
    try {
      await controller.lookupToolCall('main', 'call');
      await expect(controller.copyContentField('main', { kind: 'frame', id: 'f-canonical', turnId: 't-canonical', stepId: 's1' }, ['input', 'prompt'])).rejects.toThrow('Copy target changed');
      expect(detail).toHaveBeenCalledTimes(2);
    } finally { controller.close(); }
  });

  it('copies the current resident nested input without a canonical read', async () => {
    const detail = vi.fn();
    const { controller, deliver } = harness(detail);
    await controller.open();
    try {
      deliver(resetEvent('main', emptySnapshot({ items: [toolTurn('t1', 'call', 'body', 'f1')] }), 2));
      await controller.lookupToolCall('main', 'call');
      deliver(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: { kind: 'tool', frameId: 'f1', toolCallId: 'call', name: 'AgentRun', state: 'done', input: { prompt: 'resident prompt' } } }], 3));
      await expect(controller.copyContentField('main', { kind: 'frame', id: 'f1', turnId: 't1', stepId: 's1' }, ['input', 'prompt'])).resolves.toBe('resident prompt');
      expect(detail).not.toHaveBeenCalled();
    } finally { controller.close(); }
  });
});

describe('automatic target reading', () => {
  it('bounds independent field reads and admits the next field when a slot finishes', async () => {
    const sources = Array.from({ length: 5 }, (_, index) => ({ kind: 'task' as const, id: `bounded-${index}` }));
    const refs = sources.map((source) => ({ source, revision: 'bounded', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 6 }));
    const held = new Map<string, () => void>();
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>((input) => new Promise((resolve) => {
      held.set(input.ref.source.id, () => { resolve({ ref: input.ref, value: 'def', contentRefs: [] }); });
    }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ tasks: sources.map((source, index) => ({ ...shellTask('abc', false), taskId: source.id, contentRefs: [refs[index]!] })), items: windowed().items }), 2));
    const leases = sources.map((source) => controller.beginContentRead('main', source, ['outputTail']));
    try {
      await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(3));
      expect(held.has('bounded-3')).toBe(false);
      held.get('bounded-0')!();
      await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(4));
      expect(held.has('bounded-3')).toBe(true);
      expect(held.has('bounded-4')).toBe(false);
      held.get('bounded-1')!();
      await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(5));
      expect(held.has('bounded-4')).toBe(true);
    } finally {
      for (const lease of leases) lease.release();
      for (const settle of held.values()) settle();
      controller.close();
    }
  });

  it('keeps another expanded field progressing while an unrelated field waits for its response', async () => {
    const sources = ['task-shell', 'task-second'].map((id) => ({ kind: 'task' as const, id }));
    const refs = sources.map((source) => ({ source, revision: 'independent', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 6 }));
    let settle!: (segment: import('@kiki/transcript').ContentSegment) => void;
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>((input) => input.ref.source.id === 'task-shell'
      ? new Promise((resolve) => { settle = resolve; })
      : Promise.resolve({ ref: refs[1]!, value: 'def', contentRefs: [] }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ tasks: sources.map((source, index) => ({ ...shellTask('abc', false), taskId: source.id, contentRefs: [refs[index]!] })), items: windowed().items }), 2));
    const first = controller.beginContentRead('main', sources[0]!, ['outputTail']);
    const second = controller.beginContentRead('main', sources[1]!, ['outputTail']);
    try {
      await vi.waitFor(() => expect(content.mock.calls.some(([input]) => input.ref.source.id === 'task-second')).toBe(true));
      expect(controller.getState().contentRefs).toContainEqual(refs[0]);
      expect(controller.getState().contentRefs).not.toContainEqual(refs[1]);
      expect(content.mock.calls.filter(([input]) => input.ref.source.id === 'task-shell')).toHaveLength(1);
    } finally {
      first.release(); second.release(); settle?.({ ref: refs[0]!, value: 'def', contentRefs: [] }); controller.close();
    }
  });

  it.each(['main', 'child'] as const)('continues the final text segment after a %s reset while the old response is pending', async (agentId) => {
    const source = { kind: 'task' as const, id: 'task-shell' };
    const root: ContentRef = { source, revision: 'tail', path: ['outputTail'], kind: 'text', offset: 3, total: 9 };
    const next = { ...root, offset: 6 };
    let finishOld!: (segment: import('@kiki/transcript').ContentSegment) => void;
    let oldSignal: AbortSignal | undefined;
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>()
      .mockResolvedValueOnce({ ref: root, value: 'def', next, contentRefs: [] })
      .mockImplementationOnce((_input, options) => { oldSignal = options?.signal; return new Promise(resolve => { finishOld = resolve; }); })
      .mockResolvedValueOnce({ ref: next, value: 'ghi', contentRefs: [] });
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('tail-child', agentId, 'delta');
    const preview = emptySnapshot({ tasks: [{ ...shellTask('abc', false), contentRefs: [root] }], items: windowed().items });
    deliver(resetEvent(agentId, preview, 2));
    const lease = controller.beginContentRead(agentId, source, ['outputTail']);
    const state = () => agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
    try {
      await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(2));
      deliver(resetEvent(agentId, emptySnapshot({ ...preview, tasks: [{ ...shellTask('abcdef', false), contentRefs: [next] }] }), 3));
      await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(3));
      expect(oldSignal?.aborted).toBe(true);
      await vi.waitFor(() => expect(controller.contentRefsFor(agentId, source)).toEqual([]));
      expect(state().blocks.find((block): block is ShellBlock => block.kind === 'shell')?.output).toBe('abcdefghi');
      finishOld({ ref: next, value: 'OLD', contentRefs: [] });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(state().blocks.find((block): block is ShellBlock => block.kind === 'shell')?.output).toBe('abcdefghi');
      expect(Object.values(state().detailLoads)).not.toContainEqual({ status: 'loading' });
      expect(content).toHaveBeenCalledTimes(3);
    } finally { lease.release(); finishOld?.({ ref: next, value: 'OLD', contentRefs: [] }); controller.close(); }
  });

  it('paints the preview first then automatically follows newly discovered child refs; failure resumes with one retry and reopens from cache', async () => {
    const source = { kind: 'task' as const, id: 'task-shell' };
    const root = { source, revision: 'r1', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 9 };
    const next = { ...root, offset: 6 };
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>()
      .mockRejectedValueOnce(new Error('offline once'))
      .mockResolvedValueOnce({ ref: root, value: 'def', next, contentRefs: [] })
      .mockResolvedValueOnce({ ref: next, value: 'ghi', contentRefs: [] });
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ tasks: [{ ...shellTask('abc', false), contentRefs: [root] }], items: windowed().items }), 2));
    const lease = controller.beginContentRead('main', source, ['outputTail']);
    expect(shellOf(controller)?.output).toBe('abc');
    expect(content).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(controller.getState().detailLoads[`content:${JSON.stringify(root)}`]?.status).toBe('error'));
    expect(content).toHaveBeenCalledTimes(1);
    lease.retry();
    await vi.waitFor(() => expect(shellOf(controller)?.output).toBe('abcdefghi'));
    expect(controller.getState().contentRefs).toEqual([]);
    lease.release();
    const reopened = controller.beginContentRead('main', source, ['outputTail']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(content).toHaveBeenCalledTimes(3);
    reopened.release(); controller.close();
  });

  it('cancels only the last reader and a late cancelled response cannot patch a new scope', async () => {
    const source = { kind: 'task' as const, id: 'task-shell' };
    const ref = { source, revision: 'r1', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 6 };
    let settle!: (segment: import('@kiki/transcript').ContentSegment) => void;
    let signal: AbortSignal | undefined;
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>((_input, options) => { signal = options?.signal; return new Promise((resolve) => { settle = resolve; }); });
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ tasks: [{ ...shellTask('abc', false), contentRefs: [ref] }], items: windowed().items }), 2));
    const one = controller.beginContentRead('main', source, ['outputTail']);
    const two = controller.beginContentRead('main', source, ['outputTail']);
    await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(1));
    one.release(); expect(signal?.aborted).toBe(false);
    two.release(); expect(signal?.aborted).toBe(true);
    deliver(resetEvent('main', emptySnapshot({ tasks: [shellTask('new target', false)], items: windowed().items }), 3));
    settle({ ref, value: 'def', contentRefs: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shellOf(controller)?.output).toBe('new target');
    controller.close();
  });

  it('keeps a retry made at error publication and a reopened reader ahead of the retiring flight', async () => {
    const source = { kind: 'task' as const, id: 'task-shell' };
    const ref: ContentRef = { source, revision: 'retry-race', path: ['outputTail'], kind: 'text', offset: 3, total: 9 };
    const next = { ...ref, offset: 6 };
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>()
      .mockRejectedValueOnce(new Error('Fixture one failure'))
      .mockResolvedValueOnce({ ref, value: 'def', next, contentRefs: [] })
      .mockResolvedValueOnce({ ref: next, value: 'ghi', contentRefs: [] });
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ tasks: [{ ...shellTask('abc', false), contentRefs: [ref] }], items: windowed().items }), 2));
    const lease = controller.beginContentRead('main', source, ['outputTail']);
    let retried = false;
    const unsubscribe = controller.subscribe(() => {
      if (retried || controller.getState().detailLoads[`content:${JSON.stringify(ref)}`]?.status !== 'error') return;
      retried = true;
      lease.retry();
    });
    try {
      await vi.waitFor(() => expect(shellOf(controller)?.output).toBe('abcdefghi'));
      expect(retried).toBe(true);
      expect(content).toHaveBeenCalledTimes(3);
      lease.release();
      const reopened = controller.beginContentRead('main', source, ['outputTail']);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(content).toHaveBeenCalledTimes(3);
      reopened.release();
    } finally { unsubscribe(); lease.release(); controller.close(); }
  });

  it('looks up a known call in its real caller without requesting an older history page and copies full selected output', async () => {
    const frame = { kind: 'tool' as const, frameId: 'hidden-frame', toolCallId: 'known-call', name: 'AgentRun', state: 'done' as const, output: 'abc' };
    const ref = { source: { kind: 'frame' as const, id: frame.frameId, turnId: 'hidden-turn', stepId: 'hidden-step' }, revision: 'r', path: ['output'], kind: 'text' as const, offset: 3, total: 6 };
    const detail = vi.fn(async () => ({ session_id: 'session_test', agent_id: 'caller-child', kind: 'tool', lookup: { status: 'found', turnId: 'hidden-turn', stepId: 'hidden-step', frame: { ...frame, contentRefs: [ref] } } }) as SessionViewTranscriptDetail);
    const content = vi.fn(async () => ({ ref, value: 'def', contentRefs: [] }));
    const { controller, view, deliver } = harness(detail, content);
    await controller.open(); deliver(resetEvent('main', emptySnapshot(), 2));
    await expect(controller.copyToolCallField('caller-child', 'known-call', 'output')).resolves.toBe('abcdef');
    expect(detail).toHaveBeenCalledWith({ agentId: 'caller-child', kind: 'tool', id: 'known-call' }, { signal: expect.any(AbortSignal) });
    expect(view.transcript.page).not.toHaveBeenCalled();
    expect(content).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it('reports a tool-detail segment through the agent that owns it and the content revision, not through main', async () => {
    const frame = { kind: 'tool' as const, frameId: 'hidden-frame', toolCallId: 'known-call', name: 'AgentRun', state: 'done' as const, output: 'abc' };
    const ref = { source: { kind: 'frame' as const, id: frame.frameId, turnId: 'hidden-turn', stepId: 'hidden-step' }, revision: 'r', path: ['output'], kind: 'text' as const, offset: 3, total: 6 };
    const detail = vi.fn(async () => ({ session_id: 'session_test', agent_id: 'caller-child', kind: 'tool', lookup: { status: 'found', turnId: 'hidden-turn', stepId: 'hidden-step', frame: { ...frame, contentRefs: [ref] } } }) as SessionViewTranscriptDetail);
    const content = vi.fn(async () => ({ ref, value: 'def', contentRefs: [] }));
    const { controller, deliver } = harness(detail, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot(), 2));
    deliver(resetEvent('caller-child', emptySnapshot(), 2));
    await controller.lookupToolCall('caller-child', 'known-call');
    const mainHeard = vi.fn();
    const ownerHeard = vi.fn();
    const offMain = controller.subscribe(mainHeard);
    const offOwner = controller.subscribeAgent('caller-child', ownerHeard);
    const revision = controller.getContentRevision();
    try {
      await expect(controller.loadContentSegment('caller-child', ref)).resolves.toBe(true);
      expect(controller.getToolCallDetail('caller-child', 'known-call')).toMatchObject({ status: 'found', frame: { output: 'abcdef' } });
      expect(controller.getContentRevision()).toBeGreaterThan(revision);
      expect(ownerHeard).toHaveBeenCalled();
      expect(mainHeard).not.toHaveBeenCalled();
    } finally { offMain(); offOwner(); controller.close(); }
  });

  it('does not append an oversized text; random visible ranges use a bounded reusable cache', async () => {
    const source = { kind: 'task' as const, id: 'task-shell' };
    const ref = { source, revision: 'big', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 2_000_000 };
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => ({ ref, value: 'x'.repeat(32_766), next: { ...ref, offset: ref.offset + 32_766 }, contentRefs: [] }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open(); deliver(resetEvent('main', emptySnapshot({ tasks: [{ ...shellTask('abc', false), contentRefs: [ref] }], items: windowed().items }), 2));
    const lease = controller.beginContentRead('main', source, ['outputTail']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(content).not.toHaveBeenCalled(); expect(shellOf(controller)?.output).toBe('abc');
    expect(await controller.readContentRange('main', ref, 100_000)).toHaveLength(4096);
    await controller.readContentRange('main', ref, 100_000);
    expect(content).toHaveBeenCalledTimes(1);
    expect(controller.contentMemoryReport().rangeBytes).toBe(8192);
    lease.release(); controller.close();
  });
});


it('a same-revision bounded live upsert cannot replace a hydrated output with its prefix, but a new revision can', async () => {
  const frame = { kind: 'tool' as const, frameId: 'frame', toolCallId: 'call', name: 'Read', state: 'done' as const, output: 'abc' };
  const ref = { source: { kind: 'frame' as const, id: 'frame', turnId: 't1', stepId: 's1' }, revision: 'r1', path: ['output'], kind: 'text' as const, offset: 3, total: 6 };
  const content = vi.fn(async () => ({ ref, value: 'def', contentRefs: [] }));
  const { controller, deliver } = harness(undefined, content);
  await controller.open();
  deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [{ ...frame, contentRefs: [ref] }] }] }] }), 2));
  await controller.loadContentSegment('main', ref);
  deliver(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: { ...frame, contentRefs: [ref] } }], 3));
  expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'tool', output: 'abcdef' }));
  deliver(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: { ...frame, output: 'new', contentRefs: [{ ...ref, revision: 'r2' }] } }], 4));
  controller.flushFrames();
  expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'tool', output: 'new' }));
  controller.close();
});


it('evicts closed hydrated bodies within the byte budget and restores only the matching revision preview', async () => {
  const size = 400_000;
  const tasks = Array.from({ length: 24 }, (_, index) => {
    const taskId = `body-${index}`;
    const ref = { source: { kind: 'task' as const, id: taskId }, revision: `r${index}`, path: ['outputTail'], kind: 'text' as const, offset: 3, total: size };
    return { ...shellTask('abc', false), taskId, contentRefs: [ref] };
  });
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => {
    const end = Math.min(ref.total, ref.offset + 32_000);
    return { ref, value: 'x'.repeat(end - ref.offset), next: end < ref.total ? { ...ref, offset: end } : undefined, contentRefs: [] };
  });
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot({ tasks }), 2));
  for (const task of tasks) await controller.completeContentRead('main', { kind: 'task', id: task.taskId }, ['outputTail']);
  expect(controller.contentMemoryReport().bodyBytes).toBeLessThanOrEqual(controller.contentMemoryReport().bodyBudget);
  expect(controller.contentRefsFor('main', { kind: 'task', id: 'body-0' })).toEqual(tasks[0]!.contentRefs);
  const before = content.mock.calls.length;
  await controller.completeContentRead('main', { kind: 'task', id: 'body-23' }, ['outputTail']);
  expect(content).toHaveBeenCalledTimes(before);
  controller.close();
});


it('an old cache preview never rolls back a new revision when it is evicted', async () => {
  const { applyContentSegment, mergeContentPreview, restoreContentPreview } = await import('@kiki/transcript');
  const ref = { source: { kind: 'task' as const, id: 'body' }, revision: 'old', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 6 };
  const base = { outputTail: 'abc', contentRefs: [ref] };
  const full = applyContentSegment(base, { ref, value: 'def', contentRefs: [] });
  const updated = mergeContentPreview(full, { outputTail: 'new', contentRefs: [{ ...ref, revision: 'new' }] });
  expect(restoreContentPreview(updated, base).outputTail).toBe('new');
  expect(restoreContentPreview(full, base)).toEqual(base);
});



it('reuses a live canonical call and keeps retained bodies accounted after a same-revision reset', async () => {
  const frame = { kind: 'tool' as const, frameId: 'frame', toolCallId: 'call', name: 'Read', state: 'done' as const, output: 'abc' };
  const ref = { source: { kind: 'frame' as const, id: 'frame', turnId: 't1', stepId: 's1' }, revision: 'r1', path: ['output'], kind: 'text' as const, offset: 3, total: 6 };
  const snapshot = emptySnapshot({ items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [{ ...frame, contentRefs: [ref] }] }] }] });
  const detail = vi.fn<NonNullable<SessionViewFacade['transcript']['detail']>>();
  const content = vi.fn(async () => ({ ref, value: 'def', contentRefs: [] }));
  const { controller, deliver } = harness(detail, content);
  await controller.open(); deliver(resetEvent('main', snapshot, 2));
  await controller.completeContentRead('main', ref.source, ['output']);
  await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('abcdef');
  const bytes = controller.contentMemoryReport().bodyBytes;
  expect(bytes).toBeGreaterThan(0);
  deliver(resetEvent('main', snapshot, 3));
  expect(controller.contentMemoryReport().bodyBytes).toBe(bytes);
  await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('abcdef');
  expect(detail).not.toHaveBeenCalled(); expect(content).toHaveBeenCalledTimes(1);
  deliver(resetEvent('main', emptySnapshot(), 4));
  expect(controller.contentMemoryReport().bodyBytes).toBe(0);
  controller.close();
});


it('cancels one point-lookup reader without aborting another and aborts the last reader', async () => {
  let networkSignal: AbortSignal | undefined;
  const detail = vi.fn<NonNullable<SessionViewFacade['transcript']['detail']>>((_query, options) => new Promise((_resolve, reject) => {
    networkSignal = options?.signal;
    networkSignal?.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
  }));
  const { controller } = harness(detail);
  await controller.open();
  const first = new AbortController(), second = new AbortController();
  const a = controller.lookupToolCall('caller-child', 'known', first.signal);
  const b = controller.lookupToolCall('caller-child', 'known', second.signal);
  first.abort(); await expect(a).rejects.toMatchObject({ name: 'AbortError' });
  expect(networkSignal?.aborted).toBe(false); expect(detail).toHaveBeenCalledTimes(1);
  second.abort(); await expect(b).rejects.toMatchObject({ name: 'AbortError' });
  expect(networkSignal?.aborted).toBe(true);
  controller.close();
});



it('automatically hydrates an object child while its parent still has unread entries', async () => {
  const source = { kind: 'frame' as const, id: 'frame', turnId: 't1', stepId: 's1' };
  const root = { source, revision: 'object', path: ['input'], kind: 'object' as const, offset: 0, total: 2 };
  const child = { source, revision: 'child', path: ['input', 'first'], kind: 'text' as const, offset: 3, total: 6 };
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => ref.kind === 'text' ? { ref, value: 'def', contentRefs: [] } : ref.offset === 0 ? { ref, value: { first: 'abc' }, contentRefs: [child], next: { ...root, offset: 1 } } : { ref, value: { second: 'complete' }, contentRefs: [] });
  const { controller, deliver } = harness(undefined, content);
  await controller.open();
  deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [{ kind: 'tool', frameId: 'frame', toolCallId: 'call', name: 'Read', state: 'done', input: {}, contentRefs: [root] }] }] }] }), 2));
  const lease = controller.beginContentRead('main', source, ['input']);
  await vi.waitFor(() => expect(controller.contentRefsFor('main', source)).toEqual([]));
  expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'tool', args: { first: 'abcdef', second: 'complete' } }));
  expect(content).toHaveBeenCalledTimes(3);
  lease.release(); controller.close();
});


it('retains a hydrated prompt across unrelated frame changes, bounded turn upserts and resets', async () => {
  const source = { kind: 'turn' as const, id: 't1' };
  const ref = { source, revision: 'r1', path: ['prompt'], kind: 'text' as const, offset: 3, total: 6 };
  const frame = { kind: 'tool' as const, frameId: 'f1', toolCallId: 'call', name: 'Read', state: 'done' as const, output: 'first' };
  const turn = { kind: 'turn' as const, turnId: 't1', ordinal: 1, state: 'completed' as const, origin: { kind: 'user' as const }, prompt: 'abc', contentRefs: [ref], steps: [{ kind: 'step' as const, stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed' as const, frames: [frame] }] };
  const content = vi.fn(async () => ({ ref, value: 'def', contentRefs: [] }));
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot({ items: [turn] }), 2));
  await controller.completeContentRead('main', source, ['prompt']);
  deliver(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: { ...frame, output: 'second' } }], 3));
  controller.flushFrames();
  const { steps: _steps, ...header } = turn;
  deliver(opsEvent('main', [{ op: 'turn.upsert', turn: header }], 4)); controller.flushFrames();
  expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'user', text: 'abcdef' }));
  deliver(resetEvent('main', emptySnapshot({ items: [turn] }), 5));
  expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'user', text: 'abcdef' }));
  expect(controller.contentRefsFor('main', source)).toEqual([]);
  deliver(opsEvent('main', [{ op: 'turn.upsert', turn: { ...header, prompt: 'new', contentRefs: [{ ...ref, revision: 'r2' }] } }], 6)); controller.flushFrames();
  expect(controller.getState().blocks).toContainEqual(expect.objectContaining({ kind: 'user', text: 'new' }));
  controller.close();
});


it('copies oversized text exactly across a surrogate pair on a range boundary', async () => {
  const text = 'a'.repeat(4095) + '😀' + 'b'.repeat(600_000 - 4097);
  const source = { kind: 'task' as const, id: 'task-shell' };
  const ref = { source, revision: 'unicode', path: ['outputTail'], kind: 'text' as const, offset: 3, total: text.length };
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => {
    let start = ref.offset;
    if (start > 0 && /[\uD800-\uDBFF]/u.test(text[start - 1]!)) start -= 1;
    let end = Math.min(text.length, start + 4097);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
    return { ref: { ...ref, offset: start }, value: text.slice(start, end), contentRefs: [] };
  });
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot({ tasks: [{ ...shellTask('aaa', false), contentRefs: [ref] }] }), 2));
  await expect(controller.copyContentField('main', source, ['outputTail'])).resolves.toBe(text);
  expect(controller.contentMemoryReport().rangeBytes).toBeLessThanOrEqual(controller.contentMemoryReport().rangeBudget);
  controller.close();
});


it('aborts an unowned range HTTP request on scope reset without caching the late value', async () => {
  const ref = { source: { kind: 'task' as const, id: 'task-shell' }, revision: 'old', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 600_000 };
  let signal: AbortSignal | undefined;
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>((_input, options) => new Promise((_resolve, reject) => {
    signal = options?.signal; signal?.addEventListener('abort', () => { reject(new DOMException('Cancelled', 'AbortError')); }, { once: true });
  }));
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot(), 2));
  const pending = controller.readContentRange('main', ref, 0);
  deliver(resetEvent('main', emptySnapshot(), 3));
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(signal?.aborted).toBe(true); expect(controller.contentMemoryReport().rangeBytes).toBe(0);
  controller.close();
});


it('copies the error field actually displayed when a tool has no output field', async () => {
  const { controller, deliver } = harness(undefined);
  await controller.open();
  deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [{ kind: 'tool', frameId: 'f', toolCallId: 'call', name: 'Read', state: 'error', error: 'engine failure' }] }] }] }), 2));
  await expect(controller.copyToolCallField('main', 'call', 'output')).resolves.toBe('engine failure');
  controller.close();
});


it('evicts a newly hydrated revision to its new preview rather than leaving an unaccounted body', async () => {
  const tasks = Array.from({ length: 24 }, (_, index) => ({ ...shellTask('abc', false), taskId: `body-${index}`, contentRefs: [{ source: { kind: 'task' as const, id: `body-${index}` }, revision: `r${index}`, path: ['outputTail'], kind: 'text' as const, offset: 3, total: 400_000 }] }));
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => {
    const end = Math.min(ref.total, ref.offset + 32_000);
    return { ref, value: 'x'.repeat(end - ref.offset), next: end < ref.total ? { ...ref, offset: end } : undefined, contentRefs: [] };
  });
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot({ tasks }), 2));
  await controller.completeContentRead('main', { kind: 'task', id: 'body-0' }, ['outputTail']);
  const next = { ...tasks[0]!, outputTail: 'new', contentRefs: [{ ...tasks[0]!.contentRefs[0]!, revision: 'updated', total: 100_000 }] };
  deliver(opsEvent('main', [{ op: 'task.upsert', task: next }], 3)); controller.flushFrames();
  await controller.completeContentRead('main', { kind: 'task', id: 'body-0' }, ['outputTail']);
  for (const task of tasks.slice(1)) await controller.completeContentRead('main', { kind: 'task', id: task.taskId }, ['outputTail']);
  expect(controller.contentRefsFor('main', { kind: 'task', id: 'body-0' })).toEqual(next.contentRefs);
  controller.close();
});



it('copies legal large text in temporary reads without widening the resident budget', async () => {
  const text = 'large 😀 body '.repeat(400_000) + 'FULL-COPY-TAIL';
  const source = { kind: 'task' as const, id: 'task-shell' };
  const ref = { source, revision: 'large', path: ['outputTail'], kind: 'text' as const, offset: 3, total: text.length };
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => {
    let end = Math.min(ref.total, ref.offset + 32_000);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
    return { ref, value: text.slice(ref.offset, end), contentRefs: [], next: end < ref.total ? { ...ref, offset: end } : undefined };
  });
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot({ tasks: [{ ...shellTask(text.slice(0, 3), false), contentRefs: [ref] }] }), 2));
  const before = controller.contentMemoryReport();
  expect(text.length * 2).toBeGreaterThan(before.bodyBudget);
  await expect(controller.copyContentField('main', source, ['outputTail'])).resolves.toBe(text);
  expect(controller.contentMemoryReport()).toEqual(before);
  expect(controller.contentRefsFor('main', source)).toEqual([ref]);
  controller.close();
});


it('cancels explicit temporary copy and never returns a prefix or retains the late read', async () => {
  const source = { kind: 'task' as const, id: 'task-shell' };
  const ref = { source, revision: 'copy-cancel', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 6_000_000 };
  let finish!: () => void;
  let signal: AbortSignal | undefined;
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>((_input, options) => new Promise((resolve) => {
    signal = options?.signal;
    finish = () => resolve({ ref, value: 'late', contentRefs: [] });
  }));
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot({ tasks: [{ ...shellTask('abc', false), contentRefs: [ref] }] }), 2));
  const abort = new AbortController();
  const pending = controller.copyContentField('main', source, ['outputTail'], abort.signal);
  abort.abort(); finish();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(signal?.aborted).toBe(true);
  expect(controller.contentMemoryReport().bodyBytes).toBe(0);
  expect(controller.contentRefsFor('main', source)).toEqual([ref]);
  controller.close();
});


it.each([false, true])('finds an unread large range match across a chunk boundary without hydrating its turn (Unicode: %s)', async (unicode) => {
  const prefix = unicode ? 'a'.repeat(4095) + '😀 ' : 'a'.repeat(4090) + ' ';
  const text = prefix + 'RANGE-BOUNDARY-NEEDLE ' + 'b'.repeat(600_000);
  const source = { kind: 'frame' as const, id: 'f-range', turnId: 't1', stepId: 's1' };
  const ref = { source, revision: 'range-find', path: ['output'], kind: 'text' as const, offset: 3, total: text.length };
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => ({ ref, value: text.slice(ref.offset, ref.offset + 4097), contentRefs: [] }));
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [{ kind: 'tool', frameId: 'f-range', toolCallId: 'call-range', name: 'Read', state: 'done', output: 'aaa', contentRefs: [ref] }] }] }] }), 2));
  await expect(controller.findTurnContentRange('main', 1, /RANGE-BOUNDARY-NEEDLE/gu)).resolves.toBeUndefined();
  expect(content).not.toHaveBeenCalled();
  await expect(controller.findTurnContentRange('main', 1, /RANGE-BOUNDARY-NEEDLE/gu, undefined, true)).resolves.toEqual({ ref, offset: prefix.length, toolCallId: 'call-range' });
  expect(content).toHaveBeenCalledTimes(2);
  expect(controller.contentRefsFor('main', source)).toEqual([ref]);
  expect(controller.contentMemoryReport().bodyBytes).toBeLessThan(8 * 1024 * 1024);
  controller.close();
});



it('searches only source-selected cold fields and never reads thinking or tool input', async () => {
  const source = (id: string) => ({ kind: 'frame' as const, id, turnId: 't1', stepId: 's1' });
  const ref = (id: string, field: string) => ({ source: source(id), path: [field], revision: 'scope', kind: 'text' as const, offset: 3, total: 600_000 });
  const thinking = ref('thought', 'text');
  const input = ref('tool', 'inputText');
  const output = ref('tool', 'output');
  const answer = ref('answer', 'text');
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref: requested }) => ({ ref: requested, value: 'selected needle suffix', contentRefs: [] }));
  const { controller, deliver } = harness(undefined, content);
  await controller.open();
  deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [
    { kind: 'thinking', frameId: 'thought', text: '', contentRefs: [thinking] },
    { kind: 'tool', frameId: 'tool', toolCallId: 'call', name: 'ExampleTool', state: 'done', inputText: '', output: '', contentRefs: [input, output] },
    { kind: 'text', frameId: 'answer', role: 'assistant', text: '', contentRefs: [answer] },
  ] }] }] }), 2));
  await expect(controller.findTurnContentRange('main', 1, /needle/gu)).resolves.toMatchObject({ ref: answer });
  expect(content.mock.calls.map(([request]) => request.ref.source.id)).toEqual(['answer']);
  content.mockClear();
  await expect(controller.findTurnContentRange('main', 1, /needle/gu, undefined, true)).resolves.toMatchObject({ ref: output, toolCallId: 'call' });
  expect(content.mock.calls.map(([request]) => request.ref.path[0])).toEqual(['output']);
  controller.close();
});


it('copies a large structured invocation input including newly discovered prompt refs without retaining it', async () => {
  const prompt = 'prompt '.repeat(700_000);
  const source = { kind: 'frame' as const, id: 'input-frame', turnId: 't1', stepId: 's1' };
  const root = { source, path: ['input'], revision: 'input-root', kind: 'object' as const, offset: 0, total: 2 };
  const child = { source, path: ['input', 'prompt'], revision: 'prompt-text', kind: 'text' as const, offset: 3, total: prompt.length };
  const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => ref.kind === 'object'
    ? { ref, value: { prompt: prompt.slice(0, 3), mode: 'complete' }, contentRefs: [child] }
    : { ref, value: prompt.slice(ref.offset, ref.offset + 32_000), contentRefs: [] });
  const { controller, deliver } = harness(undefined, content);
  await controller.open(); deliver(resetEvent('main', emptySnapshot({ items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [{ kind: 'tool', frameId: source.id, toolCallId: 'input-call', name: 'AgentRun', state: 'done', input: {}, contentRefs: [root] }] }] }] }), 2));
  const copy = await controller.copyToolCallField('main', 'input-call', 'input');
  expect(JSON.parse(copy)).toEqual({ prompt, mode: 'complete' });
  expect(copy.length * 2).toBeGreaterThan(controller.contentMemoryReport().bodyBudget);
  expect(controller.contentMemoryReport().bodyBytes).toBe(0);
  expect(controller.contentRefsFor('main', source)).toEqual([root]);
  controller.close();
});



describe('automatic lightweight roster', () => {
  const children: NonNullable<SessionSnapshotResponse['subagents']> = Array.from({ length: 120 }, (_, index) => ({
    id: `child-${index}`, agent_id: `child-${index}`, session_id: session.id, kind: 'subagent',
    description: `Investigation ${index}`, label: `Investigation ${index}`, profile: 'researcher',
    model: 'fixture/model', status: 'completed', activity_status: 'completed', status_source: 'metadata',
    name_source: 'user_label', live: false, created_at: FIXED_AT,
  }));
  const ref: import('@kiki/transcript').ContentRef = { source: { kind: 'snapshot', id: '' }, revision: 'inventory-v1', path: ['subagents'], kind: 'array', offset: 4, total: 120 };
  const counts = { total: 121, subagents: 120, completed: 120, failed: 0, cancelled: 0, active: 0, idle: 0, unknown: 0 };
  const initial: SessionSnapshotResponse = { as_of_seq: 1, epoch: 'e', session, in_flight_turn: null, messages: { items: [], has_more: false },
    pending_approvals: [], pending_questions: [], subagents: children.slice(0, 4), agent_counts: counts, contentRefs: [ref] };

  it('publishes the shell then follows bounded metadata pages automatically, retaining row order without child bodies', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const content = vi.fn(async ({ ref: requested }: { ref: import('@kiki/transcript').ContentRef }) => {
      await gate;
      const offset = Math.min(requested.offset + 20, 120);
      return { ref: requested, value: children.slice(requested.offset, offset), contentRefs: [], next: offset < 120 ? { ...requested, offset } : undefined };
    });
    const { controller, view } = harness(undefined, content);
    vi.mocked(view.snapshot).mockResolvedValue(initial);
    await controller.open();
    expect(controller.getState().agentCounts).toEqual(counts);
    expect(controller.getState().snapshotSubagents).toHaveLength(4);
    release();
    await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(120), { timeout: 5000 });
    expect(controller.getState().snapshotSubagents.map((row) => row.id)).toEqual(children.map((row) => row.id));
    expect(controller.getForest()?.byId['child-110']).toMatchObject({ label: 'Investigation 110', status: 'completed', busy: false });
    expect(content).toHaveBeenCalledTimes(Math.ceil((120 - 4) / 20));
    expect(content.mock.calls.every(([input]) => input.ref.path.length === 1 && input.ref.path[0] === 'subagents')).toBe(true);
    expect(view.transcript.page).not.toHaveBeenCalled();
    expect(controller.getAgentState('child-110').loaded).toBe(false);
    expect(controller.getState().contentRefs).toEqual([]);
    controller.close();
  });

  it('automatically reloads a changed root roster revision at offset64 and completes120 on the same attachment', async () => {
    const { RPCError } = await import('@kiki/klient/session-view');
    const freshRef = { ...ref, revision: 'inventory-v2' };
    const freshRows = children.map((row) => row.id === 'child-110' ? { ...row, label: 'Recovered recorded name' } : row);
    const content = vi.fn(async ({ ref: requested }: { ref: import('@kiki/transcript').ContentRef }) => {
      if (requested.revision === ref.revision && requested.offset === 64) throw new RPCError(40922, 'Content changed; reload its preview before continuing.');
      const offset = Math.min(requested.offset + 20, 120);
      return { ref: requested, value: freshRows.slice(requested.offset, offset), contentRefs: [], next: offset < 120 ? { ...requested, offset } : undefined };
    });
    const { controller, view } = harness(undefined, content);
    const subscribe = vi.spyOn(view, 'subscribe');
    const sizes: number[] = [];
    controller.subscribe(() => { sizes.push(controller.getState().snapshotSubagents.length); });
    vi.mocked(view.snapshot).mockResolvedValueOnce(initial).mockResolvedValue({ ...initial, contentRefs: [freshRef] });
    await controller.open();
    await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(120), { timeout: 2000 });
    expect(view.snapshot).toHaveBeenCalledTimes(2);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(sizes).toContain(64);
    expect(sizes.slice(sizes.indexOf(64)).every((size) => size >= 64)).toBe(true);
    expect(view.transcript.page).not.toHaveBeenCalled();
    expect(controller.getForest()?.byId['child-110']).toMatchObject({ label: 'Recovered recorded name', status: 'completed', statusSource: 'metadata', nameSource: 'user_label', busy: false });
    expect(controller.getState().cursor).toEqual({ seq: 1, epoch: 'e' });
    expect(controller.getState().agentCounts).toEqual(counts);
    expect(controller.getState().contentRefs).toEqual([]);
    expect(Object.values(controller.getState().detailLoads).some((load) => load.status === 'error')).toBe(false);
    controller.close();
  });

  it('continues after a fresh snapshot restores the same root reference following a transient revision failure', async () => {
    const { RPCError } = await import('@kiki/klient/session-view');
    let stale = true;
    const content = vi.fn(async ({ ref: requested }: { ref: import('@kiki/transcript').ContentRef }) => {
      if (stale) { stale = false; throw new RPCError(40922, 'Content changed'); }
      const offset = Math.min(requested.offset + 20, 120);
      return { ref: requested, value: children.slice(requested.offset, offset), contentRefs: [], next: offset < 120 ? { ...requested, offset } : undefined };
    });
    const { controller, view } = harness(undefined, content);
    vi.mocked(view.snapshot).mockImplementation(async () => ({ ...initial }));
    await controller.open();
    await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(120), { timeout: 1000 });
    expect(view.snapshot).toHaveBeenCalledTimes(2);
    expect(content).toHaveBeenCalledTimes(7);
    controller.close();
  });

  it('accepts disjoint snapshot fields while a root roster page is in flight without reading its prefix twice', async () => {
    const nested = { ...ref, revision: 'label-v1', kind: 'text' as const, path: ['subagents', 0, 'label'], offset: 4, total: 8 };
    let finishRoot!: () => void;
    const gate = new Promise<void>((resolve) => { finishRoot = resolve; });
    const content = vi.fn(async ({ ref: requested }: { ref: ContentRef }) => {
      if (requested.kind === 'text') return { ref: requested, value: 'ated', contentRefs: [] };
      if (requested.offset === 4) await gate;
      const offset = Math.min(requested.offset + 20, 120);
      return { ref: requested, value: children.slice(requested.offset, offset), contentRefs: [], next: offset < 120 ? { ...requested, offset } : undefined };
    });
    const { controller, view } = harness(undefined, content);
    vi.mocked(view.snapshot).mockResolvedValue({ ...initial, subagents: [{ ...children[0]!, label: 'hydr' }, ...children.slice(1, 4)], contentRefs: [ref, nested] });
    await controller.open();
    try {
      await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(1));
      expect(await controller.loadContentSegment('main', nested)).toBe(true);
      finishRoot();
      await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(120));
      expect(content.mock.calls.filter(([input]) => input.ref.kind === 'array' && input.ref.offset === 4)).toHaveLength(1);
      expect(controller.getState().snapshotSubagents[0]?.label).toBe('hydrated');
      expect(controller.getState().contentRefs).toEqual([]);
    } finally { finishRoot(); controller.close(); }
  });

  it('retains the same-revision roster continuation across repeated shell refreshes during timeline reads', async () => {
    const content = vi.fn(async ({ ref: requested }: { ref: ContentRef }) => {
      const offset = Math.min(requested.offset + 20, 120);
      return { ref: requested, value: children.slice(requested.offset, offset), contentRefs: [], next: offset < 120 ? { ...requested, offset } : undefined };
    });
    const { controller, view, deliver } = harness(undefined, content);
    vi.mocked(view.snapshot).mockImplementation(async () => ({ ...initial }));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot(), 1));
    try {
      await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(120));
      const reads = content.mock.calls.length;
      for (let seq = 2; seq <= 4; seq += 1) {
        controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 1, epoch: 'e' }, rosterAgentId: 'child-0', generation: 1 });
        await vi.waitFor(() => expect(view.snapshot).toHaveBeenCalledTimes(seq));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(content).toHaveBeenCalledTimes(reads);
      expect(controller.getState().contentRefs).toEqual([]);
      expect(controller.getState().snapshotSubagents).toHaveLength(120);
    } finally { controller.close(); }
  });

  it('bounds root revision recovery without progress and allows an explicit retry to resume automatically', async () => {
    const { RPCError } = await import('@kiki/klient/session-view');
    let changed = true;
    let revision = 0;
    const content = vi.fn(async ({ ref: requested }: { ref: import('@kiki/transcript').ContentRef }) => {
      if (changed) throw new RPCError(40922, 'Content changed');
      const offset = Math.min(requested.offset + 20, 120);
      return { ref: requested, value: children.slice(requested.offset, offset), contentRefs: [], next: offset < 120 ? { ...requested, offset } : undefined };
    });
    const { controller, view } = harness(undefined, content);
    vi.mocked(view.snapshot).mockImplementation(async () => ({ ...initial, contentRefs: [{ ...ref, revision: `revision-${revision++}` }] }));
    await controller.open();
    await vi.waitFor(() => expect(Object.values(controller.getState().detailLoads).some((load) => load.status === 'error')).toBe(true));
    expect(view.snapshot).toHaveBeenCalledTimes(4);
    expect(content).toHaveBeenCalledTimes(4);
    expect(controller.getState().snapshotSubagents).toHaveLength(4);
    changed = false;
    const retryRef = controller.getState().contentRefs?.find((entry) => entry.kind === 'array' && entry.path[0] === 'subagents');
    expect(retryRef).toBeDefined();
    if (retryRef === undefined) throw new Error('Missing roster retry reference');
    await controller.loadContentSegment('main', retryRef);
    await vi.waitFor(() => expect(controller.getState().snapshotSubagents).toHaveLength(120));
    expect(view.snapshot).toHaveBeenCalledTimes(4);
    controller.close();
  });

  it('does not apply a revision recovery snapshot after the attachment closes', async () => {
    const { RPCError } = await import('@kiki/klient/session-view');
    const content = vi.fn(async () => { throw new RPCError(40922, 'Content changed'); });
    const { controller, view } = harness(undefined, content);
    let release!: (snapshot: SessionSnapshotResponse) => void;
    let signal: AbortSignal | undefined;
    vi.mocked(view.snapshot).mockResolvedValueOnce(initial).mockImplementation((input) => {
      signal = input?.signal;
      return new Promise((resolve) => { release = resolve; });
    });
    await controller.open();
    await vi.waitFor(() => expect(view.snapshot).toHaveBeenCalledTimes(2));
    controller.close();
    expect(signal?.aborted).toBe(true);
    release({ ...initial, subagents: [...children], contentRefs: [] });
    await vi.waitFor(() => expect((controller as unknown as { rosterReadInFlight: boolean }).rosterReadInFlight).toBe(false));
    expect(controller.getState().snapshotSubagents).toHaveLength(4);
    expect(content).toHaveBeenCalledTimes(1);
  });

  it('keeps a changed nested roster text reference recoverable without reloading the root array', async () => {
    const { RPCError } = await import('@kiki/klient/session-view');
    const textRef = { ...ref, kind: 'text' as const, path: ['subagents', 0, 'label'], offset: 4, total: 30 };
    const content = vi.fn(async () => { throw new RPCError(40922, 'Content changed'); });
    const { controller, view } = harness(undefined, content);
    vi.mocked(view.snapshot).mockResolvedValue({ ...initial, contentRefs: [textRef] });
    await controller.open();
    expect(await controller.loadContentSegment('main', textRef)).toBe(false);
    expect(view.snapshot).toHaveBeenCalledTimes(1);
    expect(content).toHaveBeenCalledTimes(1);
    expect(controller.getState().contentRefs).toContainEqual(textRef);
    expect(Object.values(controller.getState().detailLoads)).toContainEqual({ status: 'error', message: 'Content changed' });
    controller.close();
  });

  it('rejects an old pending roster page after a newer live generation replaces the shell', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const content = vi.fn(async () => { await gate; return { ref, value: children.slice(4), contentRefs: [] }; });
    const { controller, view, deliver } = harness(undefined, content);
    vi.mocked(view.snapshot).mockResolvedValue(initial);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot(), 1));
    await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(1));
    vi.mocked(view.snapshot).mockResolvedValue({ ...initial, as_of_seq: 2, contentRefs: [],
      subagents: [{ ...children[0]!, activity_status: 'running', status_source: 'runtime', status: 'running', live: true, label: 'Resumed investigation', started_at: '2026-01-02T00:00:00.000Z' }],
      agent_counts: { total: 2, subagents: 1, completed: 0, failed: 0, cancelled: 0, active: 1, idle: 0, unknown: 0 } });
    deliver(opsEvent('main', [{ op: 'task.upsert', task: { taskId: 'new-run', kind: 'subagent', agentId: 'child-0', state: 'running', detached: false, outputTail: '', startedAt: '2026-01-02T00:00:00.000Z' } }], 2));
    await vi.waitFor(() => expect(controller.getState().snapshotSubagents[0]?.label).toBe('Resumed investigation'));
    release();
    await vi.waitFor(() => expect(Object.values(controller.getState().detailLoads).every((load) => load.status !== 'loading')).toBe(true));
    expect(controller.getState().snapshotSubagents).toHaveLength(1);
    expect(controller.getState().snapshotSubagents[0]).toMatchObject({ label: 'Resumed investigation', activity_status: 'running', live: true });
    expect(controller.getForest()?.byId['child-0']).toMatchObject({ status: 'running', busy: true });
    expect(controller.getState().agentCounts?.total).toBe(2);
    controller.close();
  });

  it('stops on a stalled roster segment and keeps its retryable reference rather than spinning', async () => {
    const content = vi.fn(async () => ({ ref, value: [], next: ref, contentRefs: [] }));
    const { controller, view } = harness(undefined, content);
    vi.mocked(view.snapshot).mockResolvedValue(initial);
    await controller.open();
    await vi.waitFor(() => expect(Object.values(controller.getState().detailLoads)).toContainEqual({ status: 'error', message: 'Content segment did not advance its reference' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(content).toHaveBeenCalledTimes(1);
    expect(controller.getState().snapshotSubagents).toHaveLength(4);
    expect(controller.getState().contentRefs).toContainEqual(ref);
    controller.close();
  });

  it('keeps large 10,000-subagent rosters bounded on open with zero content-segment drains and resolves hits via searchSubagents and direct focus', async () => {
    const content = vi.fn(async () => ({ ref, value: [], contentRefs: [] }));
    const { controller, view } = harness(undefined, content);
    const outOfWindowHit: NonNullable<SessionSnapshotResponse['subagents']>[number] = {
      id: 'child-9999',
      agent_id: 'child-9999',
      session_id: session.id,
      kind: 'subagent',
      description: 'Needle 9999',
      label: 'Needle 9999',
      profile: 'researcher',
      model: 'fixture/model',
      status: 'completed',
      activity_status: 'completed',
      status_source: 'metadata',
      name_source: 'user_label',
      live: false,
      created_at: FIXED_AT,
    };
    const directFocusHit: NonNullable<SessionSnapshotResponse['subagents']>[number] = {
      ...outOfWindowHit,
      id: 'child-8888',
      agent_id: 'child-8888',
      description: 'Direct 8888',
      label: 'Direct 8888',
    };
    const subagentsFn = vi.fn(async (input?: { q?: string; agentId?: string; limit?: number }) => {
      if (input?.agentId === 'child-8888') {
        return { items: [directFocusHit], total: 10_000, matched: 1 };
      }
      return { items: [outOfWindowHit], total: 10_000, matched: 1 };
    });
    (view as unknown as { subagents: typeof subagentsFn }).subagents = subagentsFn;

    const largeRef: ContentRef = { source: { kind: 'snapshot', id: '' }, revision: 'inventory-10k', path: ['subagents'], kind: 'array', offset: 64, total: 10_000 };
    const largeCounts = { total: 10_001, subagents: 10_000, completed: 10_000, failed: 0, cancelled: 0, active: 0, idle: 0, unknown: 0 };
    vi.mocked(view.snapshot).mockResolvedValue({
      ...initial,
      subagents: children.slice(0, 64),
      agent_counts: largeCounts,
      contentRefs: [largeRef],
    });

    await controller.open();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(content).not.toHaveBeenCalled();
    expect(controller.getState().agentCounts).toEqual(largeCounts);
    expect(controller.getState().snapshotSubagents).toHaveLength(64);

    const hits = await controller.searchSubagents('Needle 9999');
    expect(subagentsFn).toHaveBeenCalledWith({ q: 'Needle 9999', status: undefined, limit: undefined }, { signal: undefined });
    expect(hits.map((node) => node.agentId)).toEqual(['child-9999']);
    expect(controller.getForest()?.byId['child-9999']).toMatchObject({ label: 'Needle 9999', status: 'completed' });

    controller.setFocusedAgent('child-8888');
    await vi.waitFor(() => expect(controller.getForest()?.byId['child-8888']?.label).toBe('Direct 8888'));
    expect(subagentsFn).toHaveBeenCalledWith({ agentId: 'child-8888', limit: 1 });
    controller.close();
  });

  it('preserves unconsumed pendingHintRosterAgents across early-aborted coalesced roster refreshes and settles out-of-window agent-a', async () => {
    const content = vi.fn(async () => ({ ref, value: [], contentRefs: [] }));
    const { controller, view, deliver } = harness(undefined, content);
    const runningAgentA: NonNullable<SessionSnapshotResponse['subagents']>[number] = {
      id: 'agent-a',
      agent_id: 'agent-a',
      session_id: session.id,
      kind: 'subagent',
      description: 'Agent A',
      label: 'Agent A',
      profile: 'worker',
      model: 'fixture/model',
      status: 'running',
      activity_status: 'running',
      status_source: 'metadata',
      name_source: 'user_label',
      live: true,
      created_at: FIXED_AT,
    };
    const completedAgentA: NonNullable<SessionSnapshotResponse['subagents']>[number] = {
      ...runningAgentA,
      status: 'completed',
      activity_status: 'completed',
      live: false,
    };
    const agentB: NonNullable<SessionSnapshotResponse['subagents']>[number] = {
      ...runningAgentA,
      id: 'agent-b',
      agent_id: 'agent-b',
      description: 'Agent B',
      label: 'Agent B',
      status: 'completed',
      activity_status: 'completed',
      live: false,
    };
    const subagentsFn = vi.fn(async (input?: { q?: string; agentId?: string; limit?: number }) => {
      if (input?.agentId === 'agent-a') {
        return { items: [completedAgentA], total: 10_000, matched: 1 };
      }
      return { items: [], total: 10_000, matched: 0 };
    });
    (view as unknown as { subagents: typeof subagentsFn }).subagents = subagentsFn;

    const largeRef: ContentRef = { source: { kind: 'snapshot', id: '' }, revision: 'inventory-10k', path: ['subagents'], kind: 'array', offset: 64, total: 10_000 };
    const largeCounts = { total: 10_001, subagents: 10_000, completed: 9999, failed: 0, cancelled: 0, active: 1, idle: 0, unknown: 0 };
    const initialWindow = [runningAgentA, agentB, ...children.slice(0, 62)];
    const finalWindow = [agentB, ...children.slice(0, 63)];

    let releaseFirstRefresh!: (snapshot: SessionSnapshotResponse) => void;
    const firstRefreshPromise = new Promise<SessionSnapshotResponse>((resolve) => {
      releaseFirstRefresh = resolve;
    });
    let snapshotCall = 0;
    vi.mocked(view.snapshot).mockImplementation(async () => {
      snapshotCall += 1;
      if (snapshotCall === 1) {
        return {
          ...initial,
          epoch: 'e',
          as_of_seq: 1,
          subagents: initialWindow,
          agent_counts: largeCounts,
          contentRefs: [largeRef],
        };
      }
      if (snapshotCall === 2) {
        return firstRefreshPromise;
      }
      return {
        ...initial,
        epoch: 'e',
        as_of_seq: 3,
        subagents: finalWindow,
        agent_counts: { ...largeCounts, completed: 10_000, active: 0 },
        contentRefs: [largeRef],
      };
    });

    await controller.open();
    deliver(resetEvent('main', emptySnapshot(), 1));
    expect(controller.getForest()?.byId['agent-a']?.status).toBe('running');

    // Hint A starts the first refresh (seq=2); while in flight, hint B arrives with higher watermark (seq=3).
    controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 2, epoch: 'e' }, rosterAgentId: 'agent-a', generation: 1 });
    await vi.waitFor(() => expect(snapshotCall).toBe(2));
    controller.handleSignal({ type: 'sessionCursorAdvanced', cursor: { seq: 3, epoch: 'e' }, rosterAgentId: 'agent-b', generation: 1 });

    // First refresh resolves at seq=2 (< queued seq=3), causing early return; hint A must survive to the retry.
    releaseFirstRefresh({
      ...initial,
      epoch: 'e',
      as_of_seq: 2,
      subagents: initialWindow,
      agent_counts: largeCounts,
      contentRefs: [largeRef],
    });

    await vi.waitFor(() => expect(subagentsFn).toHaveBeenCalledWith({ agentId: 'agent-a', limit: 1 }));
    await vi.waitFor(() => expect(controller.getForest()?.byId['agent-a']?.status).toBe('completed'));
    controller.close();
  });
});

describe('hidden prefix turn preview', () => {
  const turnOp: TranscriptOperation = {
    op: 'turn.upsert',
    turn: { kind: 'turn', turnId: 't1', ordinal: 0, state: 'running', origin: { kind: 'user' }, promptId: 'prompt-1' },
  };
  const stepOp: TranscriptOperation = {
    op: 'step.upsert', turnId: 't1',
    step: { kind: 'step', stepId: 's1', turnId: 't1', ordinal: 0, state: 'running' },
  };
  const text = (frameId: string, role: 'user' | 'assistant', body: string): TranscriptOperation => ({
    op: 'frame.upsert', turnId: 't1', stepId: 's1',
    frame: { kind: 'text', frameId, role, text: body },
  });
  const hiddenFrame: TranscriptFrame = {
    kind: 'text', frameId: 'hidden', role: 'user', text: 'hidden-injection',
    origin: { kind: 'injection', variant: 'memory' },
  };

  function reduce(ops: readonly TranscriptOperation[]) {
    return ops.reduce((current, op) => applyOperation(current, op).state, EMPTY_AGENT_STATE);
  }

  function turnOf(state: ReturnType<typeof reduce>): TranscriptTurn {
    const turn = state.items.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('missing turn');
    return turn;
  }

  function frameRef(turn: TranscriptTurn): ContentRef {
    const ref = turn.contentRefs?.find((candidate) => candidate.direction === 'backward' && candidate.path[2] === 'frames');
    if (ref === undefined) throw new Error('missing backward frame ref');
    return ref;
  }

  function mintTail(turn: TranscriptTurn): { preview: TranscriptTurn; ref: ContentRef; maxBytes: number } {
    for (let maxBytes = 250; maxBytes <= 12000; maxBytes += 25) {
      const preview = boundedEntity(turn, { kind: 'turn', id: turn.turnId }, maxBytes, 'main', 'tail');
      const ref = preview.contentRefs?.find((candidate) => candidate.direction === 'backward' && candidate.path[2] === 'frames');
      if (ref?.offset === 1 && ref.total === 3) return { preview, ref, maxBytes };
    }
    throw new Error('boundedEntity did not mint a backward frame ref at offset 1 total 3');
  }

  function hiddenPrefixFixture() {
    const fresh = reduce([
      turnOp, stepOp,
      text('omitted-reply', 'assistant', 'OMITTED-PREFIX '.repeat(40)),
      text('user-b', 'user', 'VISIBLE-USER '.repeat(40)),
      text('reply', 'assistant', 'VISIBLE-REPLY '.repeat(40)),
    ]);
    const full = transcriptTurnSchema.parse(turnOf(fresh));
    const { preview, ref, maxBytes } = mintTail(full);
    const bumped = applyOperation({ ...EMPTY_AGENT_STATE, items: [preview] }, {
      op: 'frame.upsert', turnId: 't1', stepId: 's1', place: 'safety_boundary', frameIndex: 0, frame: hiddenFrame,
    });
    const loaded = applyOperation(bumped.state, text('follow-up', 'user', 'LOADED-LATER'));
    const { steps: _steps, ...header } = turnOf(loaded.state);
    const named = applyOperation(loaded.state, {
      op: 'turn.upsert',
      turn: { ...header, prompt: 'owned-prompt', promptId: 'prompt-1', origin: { kind: 'user' } },
    });
    const inserted = transcriptTurnSchema.parse({
      ...full,
      steps: full.steps.map((step, index) => index === 0 ? { ...step, frames: [hiddenFrame, ...step.frames] } : step),
    });
    const insertedAgain = transcriptTurnSchema.parse({
      ...inserted,
      steps: inserted.steps.map((step, index) => index === 0 ? { ...step, frames: [{ ...hiddenFrame, frameId: 'hidden-2', text: 'second-hidden' }, ...step.frames] } : step),
    });
    return { ref, maxBytes, client: turnOf(named.state), inserted, insertedAgain };
  }

  function segmentRead(entity: TranscriptTurn): NonNullable<SessionViewFacade['transcript']['content']> {
    return async ({ ref: requested }) => {
      try {
        return readContentSegment(entity, requested);
      } catch (error) {
        if (error instanceof ContentChangedError) throw new RPCError(40922, error.message);
        throw error;
      }
    };
  }

  function previewPage(entity: TranscriptTurn, maxBytes: number): NonNullable<SessionViewFacade['transcript']['page']> {
    return (async () => transcriptPage('main', [rebindTurnContentRefs(boundedEntity(entity, { kind: 'turn', id: entity.turnId }, maxBytes, 'main', 'tail'))],
      { coverage: { kind: 'tail', hasMoreOlder: false } })) as NonNullable<SessionViewFacade['transcript']['page']>;
  }

  function blockText(controller: SessionController, textValue: string): boolean {
    return controller.getState().blocks.some((block) => 'text' in block && block.text === textValue || 'text' in block && typeof block.text === 'string' && block.text.includes(textValue));
  }

  it.each([false, true])('recovers an older-page orphan opening with a repeated cursor and has_more=%s', async (hasMore) => {
    const { controller, deliver, view } = harness(undefined);
    const orphan = makeTurn('t1', 1, { origin: { kind: 'other' } });
    const opening: TranscriptTurn = {
      ...orphan,
      startedAt: '2025-01-01T00:00:00.000Z',
      origin: { kind: 'user' },
      promptId: 'opening-1',
      prompt: 'RECOVERED-OLDER-OPENING',
    };
    vi.mocked(view.transcript.page)
      .mockResolvedValueOnce(transcriptPage('main', [orphan], {
        has_more: true,
        next_cursor: 'turn:t1',
        coverage: { kind: 'unknown', hasMoreOlder: true },
      }))
      .mockResolvedValueOnce(transcriptPage('main', [opening], {
        has_more: hasMore,
        next_cursor: 'turn:t1',
        coverage: { kind: 'tail', hasMoreOlder: hasMore },
      }));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [makeTurn('t2', 2, { prompt: 'SIBLING-PAGE' })] }), 2, true));
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(blockText(controller, 'RECOVERED-OLDER-OPENING')).toBe(false);
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(blockText(controller, 'RECOVERED-OLDER-OPENING')).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
    } finally {
      controller.close();
    }
  });

  it('locates an earlier turn in a single older-load flight while deferring automatic subagent roster reads', async () => {
    const subagentRef: ContentRef = {
      source: { kind: 'snapshot', id: 'session_test' },
      path: ['subagents'],
      kind: 'array',
      offset: 0,
      total: 4,
      revision: 'roster-rev',
    };
    const { controller, deliver, view } = harness({
      epoch: 'epoch-1',
      as_of_seq: 1,
      session: {
        id: 'session_test',
        title: 'Locate test',
        workspace_id: 'ws',
        created_at: FIXED_AT,
        updated_at: FIXED_AT,
        last_seq: 1,
      },
      subagents: [],
      contentRefs: [subagentRef],
    } as never);
    const numberedTurn = (ordinal: number): TranscriptTurn => makeTurn(`t${ordinal}`, ordinal, {
      promptId: `p-${ordinal}`,
      prompt: `TURN-BODY-${ordinal}`,
      startedAt: FIXED_AT,
    });
    const events: string[] = [];
    view.transcript.content = vi.fn(async () => {
      events.push('roster');
      return {
        ref: subagentRef,
        kind: 'array' as const,
        value: [],
        contentRefs: [],
        offset: 0,
        end: 4,
        total: 4,
        complete: true,
      };
    });
    vi.mocked(view.transcript.page).mockImplementation(async (input) => {
      events.push(`page:${input.beforeItem ?? input.beforeTurn}`);
      return input.beforeTurn === 't10'
        ? transcriptPage('main', [numberedTurn(8), numberedTurn(9)], {
          has_more: true,
          next_cursor: 'turn:t8',
          coverage: { kind: 'tail', hasMoreOlder: true },
        })
        : transcriptPage('main', [numberedTurn(6), numberedTurn(7)], {
          has_more: true,
          next_cursor: 'turn:t6',
          coverage: { kind: 'tail', hasMoreOlder: true },
        });
    });
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [numberedTurn(10)] }), 1, true));
    events.length = 0;
    try {
      expect(await controller.locateTurn('main', 't6')).toEqual({ kind: 'advanced', changed: true });
      expect(blockText(controller, 'TURN-BODY-6')).toBe(true);
      expect(blockText(controller, 'TURN-BODY-8')).toBe(true);
      expect(events.slice(0, 2)).toEqual(['page:t10', 'page:turn:t8']);
    } finally {
      controller.close();
    }
  });

  async function staleOpeningFixture(agentId: string) {
    const source = { kind: 'turn' as const, id: 't1' };
    const structure: ContentRef = { source, path: ['steps'], kind: 'array', offset: 1, total: 2, revision: 'loaded-structure' };
    const prompt: ContentRef = { source, path: ['prompt'], kind: 'text', offset: 23, total: 30, revision: 'opening-text' };
    const orphan = makeTurn('t1', 1, { origin: { kind: 'other' }, contentRefs: [structure],
      steps: [makeStep('loaded-step', 't1', 0, [textFrame('loaded-body', 'ALREADY-LOADED-BODY')])] });
    const opening: TranscriptTurn = { ...orphan, startedAt: FIXED_AT, origin: agentId === 'main' ? { kind: 'user' } : { kind: 'other', payload: { kind: 'peer_thread', messageId: 'peer-opening' } },
      promptId: 'opening-1', prompt: 'RECOVERED-STALE-OPENING', steps: [], contentRefs: [prompt, { ...structure, revision: 'preview-structure' }] };
    const oldest: TranscriptTurn = { ...opening, turnId: 't0', ordinal: 0, promptId: 'opening-0', prompt: 'OLDEST-OPENING', contentRefs: [] };
    const { controller, deliver, view } = harness(undefined);
    const shell = transcriptPage(agentId, [], { coverage: { kind: 'unknown', hasMoreOlder: true } });
    const stale = { ...shell, items: [], has_more: true,
      read: { source: 'derived' as const, readiness: 'partial' as const, reason: 'stale_cursor' as const, stale: { reason: 'stale_cursor' as const, retry: 'authoritative' as const } } };
    const page = vi.mocked(view.transcript.page).mockImplementation(async (input) => {
      if (input.beforeItem === 'orphan-cursor') return stale;
      if (input.pageSize === 1) return input.beforeItem === 'opening-cursor'
        ? { ...shell, items: [opening], has_more: true }
        : { ...shell, items: [orphan], has_more: true, next_cursor: 'opening-cursor' };
      if (input.beforeTurn === 't1') return { ...shell, items: [oldest], has_more: false };
      return { ...shell, items: [orphan], has_more: true, next_cursor: 'orphan-cursor' };
    });
    await controller.open();
    if (agentId !== 'main') controller.retainAgentView('stale-opening-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [{ ...opening, turnId: 't2', ordinal: 2, prompt: 'NEWER-OPENING', contentRefs: [] }] }), 2, true));
    return { controller, page, shell, stale, orphan, opening, structure, prompt };
  }

  it.each(['main', 'child'] as const)('recovers the oldest %s opening before restarting a stale exclusive cursor', async (agentId) => {
    const { controller, page, structure, prompt } = await staleOpeningFixture(agentId);
    try {
      expect(await controller.loadOlderMessages(agentId)).toBe(true);
      expect(await controller.loadOlderMessages(agentId)).toBe(true);
      const state = stateOf(controller, agentId);
      const bodies = state.blocks.flatMap(block => 'text' in block ? [block.text] : []);
      expect(bodies.filter(body => body === 'RECOVERED-STALE-OPENING')).toHaveLength(1);
      expect(bodies).toContain('ALREADY-LOADED-BODY');
      expect(bodies).toContain('OLDEST-OPENING');
      expect(controller.contentRefsFor(agentId, structure.source)).toEqual([structure, prompt]);
      expect(page.mock.calls.map(([input]) => input)).toEqual([
        { agentId, beforeTurn: 't2', beforeItem: undefined, pageSize: 40 },
        { agentId, beforeTurn: undefined, beforeItem: 'orphan-cursor', pageSize: 40 },
        { agentId, beforeTurn: 't2', beforeItem: undefined, pageSize: 1 },
        { agentId, beforeTurn: undefined, beforeItem: 'opening-cursor', pageSize: 1 },
        { agentId, beforeTurn: 't1', beforeItem: undefined, pageSize: 40 },
      ]);
      expect(state.olderError).toBeUndefined();
    } finally { controller.close(); }
  });

  it.each(['error', 'stalled', 'older-error', 'cancelled'] as const)('retains the orphan cursor after %s opening recovery and lets the next gesture retry', async (failure) => {
    const { controller, page, shell, stale, orphan, opening } = await staleOpeningFixture('main');
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      page.mockResolvedValueOnce(stale);
      let complete: (() => void) | undefined;
      let readSignal: AbortSignal | undefined;
      if (failure === 'error') page.mockRejectedValueOnce(new Error('preview unavailable'));
      if (failure === 'stalled') {
        const stalled = { ...shell, items: [orphan], has_more: true, next_cursor: 'stalled-opening' };
        page.mockResolvedValueOnce(stalled).mockResolvedValueOnce(stalled);
      }
      if (failure === 'older-error') page.mockResolvedValueOnce({ ...shell, items: [opening], has_more: true }).mockRejectedValueOnce(new Error('older page unavailable'));
      if (failure === 'cancelled') page.mockImplementationOnce((_input, options) => new Promise(resolve => {
        readSignal = options?.signal;
        complete = () => { resolve({ ...shell, items: [opening], has_more: true }); };
      }));
      const abort = new AbortController();
      const attempt = controller.loadOlderMessages('main', abort.signal);
      if (failure === 'cancelled') {
        await vi.waitFor(() => { expect(complete).toBeDefined(); });
        abort.abort();
        expect(readSignal?.aborted).toBe(true);
        complete!();
      }
      expect(await attempt).toBe(false);
      expect(blockText(controller, 'OLDEST-OPENING')).toBe(false);
      expect(blockText(controller, 'ALREADY-LOADED-BODY')).toBe(true);
      if (failure !== 'cancelled') expect(controller.getState().olderError).toBeDefined();
      const calls = page.mock.calls.length;
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(page.mock.calls[calls]?.[0].beforeItem).toBe('orphan-cursor');
      expect(blockText(controller, 'RECOVERED-STALE-OPENING')).toBe(true);
      expect(blockText(controller, 'OLDEST-OPENING')).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
    } finally { controller.close(); }
  });

  it('refreshes the structure of an older-page turn after its canonical prefix changes', async () => {
    const fixture = hiddenPrefixFixture();
    const content = vi.fn(segmentRead(fixture.inserted));
    const { controller, deliver, view } = harness(undefined, content);
    const initial = await previewPage(fixture.client, fixture.maxBytes)({ agentId: 'main', pageSize: 40 });
    vi.mocked(view.transcript.page).mockResolvedValueOnce({ ...initial, items: [fixture.client], has_more: true, next_cursor: 'turn:t1' })
      .mockImplementation(previewPage(fixture.inserted, fixture.maxBytes));
    await controller.open();
    const sibling: TranscriptTurn = { kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, prompt: 'SIBLING-PAGE', steps: [] };
    deliver(resetEvent('main', emptySnapshot({ items: [sibling] }), 2, true));
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(blockText(controller, 'OMITTED-PREFIX')).toBe(true);
      expect(blockText(controller, 'VISIBLE-USER')).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('replaces a stale %s step window when canonical frame ordinals move outside it', async (agentId) => {
    const source = { kind: 'turn' as const, id: 't1' };
    const frames: TranscriptFrame[] = Array.from({ length: 9 }, (_, index) => ({
      kind: 'text', frameId: `nested-${index}`, role: 'assistant', text: `NESTED-FRAME-${index}`,
    }));
    const turn = (count: number): TranscriptTurn => ({
      kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt: 'OWNED-OPENING', promptId: 'opening-1',
      steps: Array.from({ length: count }, (_, ordinal) => ({
        kind: 'step', stepId: `s${ordinal}`, turnId: 't1', ordinal, state: 'completed',
        frames: ordinal === count - 3 ? frames : [{ kind: 'text', frameId: `f${ordinal}`, role: 'assistant', text: `CANONICAL-STEP-${ordinal}` }],
      })),
    });
    const canonical = turn(31);
    const stale = rebindTurnContentRefs(boundedEntity({ ...canonical, steps: canonical.steps.slice(17) }, source, undefined, agentId, 'tail'));
    const fresh = rebindTurnContentRefs(boundedEntity(canonical, source, undefined, agentId, 'tail'));
    const oldFrames = stale.contentRefs?.find(ref => ref.path.length === 3);
    const newFrames = fresh.contentRefs?.find(ref => ref.path.length === 3);
    expect(oldFrames?.path).toEqual(['steps', 11, 'frames']);
    expect(newFrames?.path).toEqual(['steps', 28, 'frames']);
    expect(newFrames?.revision).toBe(oldFrames?.revision);
    expect(fresh.contentRefs?.find(ref => ref.path.length === 1)).toMatchObject({ offset: 23, total: 31 });
    const content = vi.fn(segmentRead(canonical));
    const { controller, deliver, view } = harness(undefined, content);
    const page = { session_id: 'session_test', agent_id: agentId, has_more: false,
      tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, agents: [], pending_interactions: [],
      coverage: { kind: 'tail' as const, hasMoreOlder: false }, items: [fresh] };
    vi.mocked(view.transcript.page).mockResolvedValueOnce({ ...page, items: [stale], has_more: true, next_cursor: 'turn:t1' }).mockResolvedValue(page);
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('shifted-child', agentId, 'delta');
    const sibling: TranscriptTurn = { kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, prompt: 'SIBLING-PAGE', steps: [] };
    deliver(resetEvent(agentId, emptySnapshot({ items: [sibling] }), 2, true));
    try {
      expect(await controller.loadOlderMessages(agentId)).toBe(true);
      if (oldFrames === undefined) throw new Error('missing stale frames reference');
      expect(await controller.loadContentSegment(agentId, oldFrames)).toBe(true);
      expect(controller.contentRefsFor(agentId, source).some(ref => ref.path[1] === 11)).toBe(false);
      for (let reads = 0; ; reads += 1) {
        const next = controller.contentRefsFor(agentId, source).find(ref => ref.direction === 'backward');
        if (next === undefined) break;
        expect(reads).toBeLessThan(10);
        expect(await controller.loadContentSegment(agentId, next)).toBe(true);
      }
      const state = agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
      const bodies = state.blocks.flatMap(block => 'text' in block ? [block.text] : []);
      expect(bodies).toContain('OWNED-OPENING');
      expect(bodies).toContain('SIBLING-PAGE');
      expect(bodies).toContain('CANONICAL-STEP-30');
      expect(bodies).toContain('CANONICAL-STEP-0');
      for (let index = 0; index < 9; index += 1) expect(bodies).toContain(`NESTED-FRAME-${index}`);
      expect(view.transcript.page).toHaveBeenCalledTimes(2);
      expect(content.mock.calls.length).toBeLessThan(8);
      expect(state.olderError).toBeUndefined();
      expect(Object.values(state.detailLoads).some(load => load.status === 'error')).toBe(false);
    } finally { controller.close(); }
  });

  it.each(['steps', 'frames'] as const)('adopts a complete canonical %s preview when its stale continuation disappears', async (field) => {
    const fixture = hiddenPrefixFixture();
    const original: TranscriptTurn = field === 'frames' ? fixture.client : { ...fixture.client,
      steps: Array.from({ length: 12 }, (_, ordinal) => ({ kind: 'step', stepId: `old-${ordinal}`, turnId: 't1', ordinal, state: 'completed',
        frames: [{ kind: 'text', frameId: `old-frame-${ordinal}`, role: 'assistant', text: 'old body '.repeat(300) }] })) };
    const stale = field === 'frames' ? original : rebindTurnContentRefs(boundedEntity(original, { kind: 'turn', id: 't1' }, undefined, 'main', 'tail'));
    const canonical: TranscriptTurn = { ...original, contentRefs: undefined, steps: [{ kind: 'step', stepId: stale.steps[0]!.stepId, turnId: 't1',
      ordinal: stale.steps[0]!.ordinal, state: 'completed', frames: [{ kind: 'text', frameId: 'canonical-complete', role: 'assistant', text: 'COMPLETE-CANONICAL-BODY' }] }] };
    const content = vi.fn(segmentRead(canonical));
    const { controller, deliver, view } = harness(undefined, content);
    const first = await previewPage(stale, 12_000)({ agentId: 'main', pageSize: 40 });
    vi.mocked(view.transcript.page).mockResolvedValueOnce({ ...first, items: [stale], has_more: true, next_cursor: 'turn:t1' })
      .mockImplementation(previewPage(canonical, 12_000));
    await controller.open();
    const sibling: TranscriptTurn = { kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, steps: [] };
    deliver(resetEvent('main', emptySnapshot({ items: [sibling] }), 2, true));
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(blockText(controller, 'COMPLETE-CANONICAL-BODY')).toBe(true);
      expect(controller.contentRefsFor('main', { kind: 'turn', id: 't1' }).filter(ref => ref.direction === 'backward')).toEqual([]);
      expect(controller.getState().olderError).toBeUndefined();
      const reads = content.mock.calls.length;
      await controller.loadOlderMessages();
      expect(content).toHaveBeenCalledTimes(reads);
    } finally { controller.close(); }
  });

  it('reloads one fresh turn preview after a hidden prefix insert and keeps the loaded suffix', async () => {
    const fixture = hiddenPrefixFixture();
    const content = vi.fn(segmentRead(fixture.inserted));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation(previewPage(fixture.inserted, fixture.maxBytes));
    await controller.open();
    const sibling: TranscriptTurn = {
      kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, prompt: 'SIBLING-PAGE', steps: [],
    };
    deliver(resetEvent('main', emptySnapshot({ items: [fixture.client, sibling] }), 2));
    const source = { kind: 'turn' as const, id: 't1' };
    const before = controller.contentRefsFor('main', source).find((candidate) => candidate.direction === 'backward' && candidate.path[2] === 'frames');
    expect(before).toMatchObject({ offset: fixture.ref.offset + 1, total: fixture.ref.total + 1, revision: fixture.ref.revision });
    expect(blockText(controller, 'LOADED-LATER')).toBe(true);
    expect(blockText(controller, 'hidden-injection')).toBe(false);
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(view.snapshot).toHaveBeenCalledTimes(1);
      expect(view.transcript.catchUp).not.toHaveBeenCalled();
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(vi.mocked(view.transcript.page).mock.calls[0]?.[0]).toEqual({ agentId: 'main', beforeTurn: 't2', pageSize: 1 });
      expect(content.mock.calls[0]?.[0].ref.revision).toBe(fixture.ref.revision);
      expect(content.mock.calls.slice(1).every(([input]) => input.ref.revision !== fixture.ref.revision)).toBe(true);
      expect(content.mock.calls.length).toBeGreaterThan(1);
      const after = controller.contentRefsFor('main', source).find((candidate) => candidate.direction === 'backward' && candidate.path[2] === 'frames');
      expect(after === undefined || after.offset < (before?.offset ?? 0)).toBe(true);
      expect(blockText(controller, 'owned-prompt')).toBe(true);
      expect(blockText(controller, 'hidden-injection')).toBe(true);
      expect(blockText(controller, 'OMITTED-PREFIX')).toBe(true);
      expect(blockText(controller, 'VISIBLE-USER')).toBe(true);
      expect(blockText(controller, 'LOADED-LATER')).toBe(true);
      expect(controller.getState().blocks.find((block) => block.kind === 'user' && block.text === 'owned-prompt')).toMatchObject({
        turnId: 't1', promptId: 'prompt-1',
      });
      expect(blockText(controller, 'SIBLING-PAGE')).toBe(true);
      expect(controller.getAgentTranscriptCursor('main')).toEqual({ seq: 2, epoch: 'epoch-canonical' });
      expect(controller.getState().olderError).toBeUndefined();
      const calls = content.mock.calls.length;
      await controller.loadOlderMessages();
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(view.snapshot).toHaveBeenCalledTimes(1);
      expect(content.mock.calls.slice(calls).some(([input]) => input.ref.revision === fixture.ref.revision)).toBe(false);
    } finally { controller.close(); }
  });

  it('continues past marker-only pages to recover a changed timeline text field', async () => {
    const turn = (prompt: string): TranscriptTurn => ({ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt, steps: [] });
    const canonical = turn(`CANONICAL ${'n'.repeat(40_000)}`);
    const stale = boundedEntity(turn(`OLD ${'o'.repeat(40_000)}`), { kind: 'turn', id: 't1' }, undefined, 'main', 'tail');
    const { controller, deliver, view } = harness(undefined, vi.fn(segmentRead(canonical)));
    const page = await previewPage(canonical, 32_768)({ agentId: 'main', pageSize: 1 });
    vi.mocked(view.transcript.page).mockResolvedValueOnce({ ...page, items: [{ kind: 'marker', markerId: 'intervening', marker: 'message.delivery' }], has_more: true, next_cursor: 'marker:intervening' })
      .mockImplementation(previewPage(canonical, 32_768));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [stale, { kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, steps: [] }] }), 2));
    try {
      const ref = controller.contentRefsFor('main', { kind: 'turn', id: 't1' }).find(candidate => candidate.path[0] === 'prompt');
      if (ref === undefined) throw new Error('missing prompt ref');
      expect(await controller.loadContentSegment('main', ref)).toBe(true);
      expect(blockText(controller, 'CANONICAL')).toBe(true);
      expect(view.transcript.page).toHaveBeenCalledTimes(2);
      expect(vi.mocked(view.transcript.page).mock.calls[1]?.[0]).toEqual({ agentId: 'main', beforeTurn: undefined, beforeItem: 'marker:intervening', pageSize: 1 });
    } finally { controller.close(); }
  });

  it.each(['main', 'child'] as const)('refreshes a changed %s text reference from one fresh preview and finishes the new body', async (agentId) => {
    const turn = (prompt: string): TranscriptTurn => ({ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt, steps: [] });
    const original = turn(`ORIGINAL ${'o'.repeat(40_000)}`);
    const rewritten = turn(`REWRITTEN ${'r'.repeat(50_000)} TAIL`);
    const source = { kind: 'turn' as const, id: 't1' };
    const stale = boundedEntity(original, source, undefined, agentId, 'tail');
    const content = vi.fn(segmentRead(rewritten));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation((async () => ({
      session_id: 'session_test', agent_id: agentId, has_more: false,
      tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, agents: [], pending_interactions: [],
      coverage: { kind: 'tail', hasMoreOlder: false }, items: [boundedEntity(rewritten, source, undefined, agentId, 'tail')],
    })) as NonNullable<SessionViewFacade['transcript']['page']>);
    await controller.open();
    if (agentId === 'child') controller.retainAgentView('text-child', agentId, 'delta');
    deliver(resetEvent(agentId, emptySnapshot({ items: [stale] }), 2));
    try {
      const ref = controller.contentRefsFor(agentId, source).find((candidate) => candidate.path[0] === 'prompt');
      if (ref === undefined) throw new Error('missing prompt reference');
      expect(await controller.loadContentSegment(agentId, ref)).toBe(true);
      for (let reads = 0; ; reads += 1) {
        const next = controller.contentRefsFor(agentId, source).find((candidate) => candidate.path[0] === 'prompt');
        if (next === undefined) break;
        expect(reads).toBeLessThan(20);
        expect(await controller.loadContentSegment(agentId, next)).toBe(true);
      }
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(vi.mocked(view.transcript.page).mock.calls[0]?.[0]).toEqual({ agentId, beforeTurn: undefined, pageSize: 1 });
      expect(content.mock.calls.slice(1).every(([input]) => input.agentId === agentId && input.ref.revision !== ref.revision)).toBe(true);
      const state = agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
      expect(Object.values(state.detailLoads).some((load) => load.status === 'error')).toBe(false);
      expect(blockText(controller, 'REWRITTEN') || state.blocks.some((block) => 'text' in block && typeof block.text === 'string' && block.text.endsWith(' TAIL'))).toBe(true);
      const body = state.blocks.find((block) => 'text' in block && typeof block.text === 'string' && block.text.startsWith('REWRITTEN'));
      expect(body && 'text' in body ? body.text : undefined).toBe(rewritten.prompt);
      expect(state.blocks.some((block) => 'text' in block && typeof block.text === 'string' && block.text.startsWith('ORIGINAL'))).toBe(false);
    } finally { controller.close(); }
  });

  it('ignores a late content conflict after the visible entity has already replaced its reference', async () => {
    const turn: TranscriptTurn = { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt: 'original '.repeat(6000), steps: [] };
    const source = { kind: 'turn' as const, id: 't1' };
    const stale = boundedEntity(turn, source, undefined, 'main', 'tail');
    let reject!: (error: Error) => void;
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(() => new Promise((_resolve, fail) => { reject = fail; }));
    const { controller, deliver, view } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [stale] }), 2));
    try {
      const ref = controller.contentRefsFor('main', source).find(candidate => candidate.path[0] === 'prompt');
      if (ref === undefined) throw new Error('missing prompt ref');
      const pending = controller.loadContentSegment('main', ref);
      deliver(opsEvent('main', [{ op: 'turn.upsert', turn: { ...turn, prompt: 'CURRENT COMPLETE BODY', contentRefs: undefined } }], 3));
      reject(new RPCError(40922, 'Content changed'));
      expect(await pending).toBe(true);
      expect(view.transcript.page).not.toHaveBeenCalled();
      expect(Object.values(controller.getState().detailLoads)).not.toContainEqual(expect.objectContaining({ status: 'error' }));
      expect(blockText(controller, 'CURRENT COMPLETE BODY')).toBe(true);
    } finally { controller.close(); }
  });

  it('reports a text reference that changes again after its one refresh', async () => {
    const turn = (prompt: string): TranscriptTurn => ({ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt, steps: [] });
    const source = { kind: 'turn' as const, id: 't1' };
    const stale = boundedEntity(turn(`ORIGINAL ${'o'.repeat(40_000)}`), source, undefined, 'main', 'tail');
    const content = vi.fn(segmentRead(turn(`SERVER ${'s'.repeat(40_000)}`)));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation((async () => ({
      session_id: 'session_test', agent_id: 'main', has_more: false,
      tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, agents: [], pending_interactions: [],
      coverage: { kind: 'tail', hasMoreOlder: false }, items: [boundedEntity(turn(`PREVIEW ${'p'.repeat(40_000)}`), source, undefined, 'main', 'tail')],
    })) as NonNullable<SessionViewFacade['transcript']['page']>);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [stale] }), 2));
    try {
      const ref = controller.contentRefsFor('main', source).find((candidate) => candidate.path[0] === 'prompt')!;
      expect(await controller.loadContentSegment('main', ref)).toBe(false);
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(content).toHaveBeenCalledTimes(2);
      expect(Object.values(controller.getState().detailLoads)).toContainEqual(expect.objectContaining({ status: 'error' }));
    } finally { controller.close(); }
  });

  it('surfaces a second structure conflict instead of paging the turn again', async () => {
    const fixture = hiddenPrefixFixture();
    const content = vi.fn(segmentRead(fixture.insertedAgain));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation(previewPage(fixture.inserted, fixture.maxBytes));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [fixture.client] }), 2));
    try {
      expect(await controller.loadOlderMessages()).toBe(false);
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(content).toHaveBeenCalledTimes(2);
      expect(content.mock.calls[1]?.[0].ref.revision).not.toBe(fixture.ref.revision);
      expect(controller.getState().olderError).toMatch(/Content changed/);
      expect(blockText(controller, 'LOADED-LATER')).toBe(true);
      expect(blockText(controller, 'hidden-injection')).toBe(false);
      expect(view.snapshot).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(content).toHaveBeenCalledTimes(2);
    } finally { controller.close(); }
  });

  it('drops a cancelled preview and leaves the loaded suffix on the old ref', async () => {
    const fixture = hiddenPrefixFixture();
    const content = vi.fn(segmentRead(fixture.inserted));
    let releasePage!: (page: Awaited<ReturnType<NonNullable<SessionViewFacade['transcript']['page']>>>) => void;
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation(() => new Promise((resolve) => { releasePage = resolve; }));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [fixture.client] }), 2));
    const source = { kind: 'turn' as const, id: 't1' };
    const revisionOf = () => controller.contentRefsFor('main', source).find((candidate) => candidate.direction === 'backward' && candidate.path.length === 3)?.revision;
    expect(revisionOf()).toBe(fixture.ref.revision);
    const request = new AbortController();
    try {
      const pending = controller.loadOlderMessages('main', request.signal);
      await vi.waitFor(() => { expect(view.transcript.page).toHaveBeenCalledTimes(1); });
      request.abort();
      const pageSignal = vi.mocked(view.transcript.page).mock.calls[0]?.[1]?.signal;
      expect(pageSignal?.aborted).toBe(true);
      expect(revisionOf()).toBe(fixture.ref.revision);
      const late = await previewPage(fixture.inserted, fixture.maxBytes)({ agentId: 'main' });
      expect(revisionOf()).toBe(fixture.ref.revision);
      releasePage(late);
      expect(await pending).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(revisionOf()).toBe(fixture.ref.revision);
      expect(blockText(controller, 'LOADED-LATER')).toBe(true);
      expect(blockText(controller, 'hidden-injection')).toBe(false);
      expect(content).toHaveBeenCalledTimes(1);
      expect(view.snapshot).toHaveBeenCalledTimes(1);
    } finally { controller.close(); }
  });

  it('cancels a pending replacement read when the older gesture aborts', async () => {
    const fixture = hiddenPrefixFixture();
    const read = segmentRead(fixture.inserted);
    let releaseContent: (() => void) | undefined;
    let replacementSignal: AbortSignal | undefined;
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async (input, options) => {
      if (replacementSignal === undefined && content.mock.calls.length > 1) {
        replacementSignal = options?.signal;
        return new Promise((resolve, reject) => {
          releaseContent = () => { void read(input, options).then(resolve, reject); };
        });
      }
      return read(input, options);
    });
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation(previewPage(fixture.inserted, fixture.maxBytes));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [fixture.client] }), 2));
    const source = { kind: 'turn' as const, id: 't1' };
    const request = new AbortController();
    try {
      const pending = controller.loadOlderMessages('main', request.signal);
      await vi.waitFor(() => { expect(content).toHaveBeenCalledTimes(2); });
      const fresh = controller.contentRefsFor('main', source).find((candidate) => candidate.direction === 'backward' && candidate.path.length === 3);
      expect(fresh?.revision).not.toBe(fixture.ref.revision);
      if (fresh === undefined) throw new Error('missing fresh ref');
      const shared = controller.loadContentSegment('main', fresh);
      expect(content).toHaveBeenCalledTimes(2);
      request.abort();
      expect(replacementSignal?.aborted).toBe(true);
      expect(await pending).toBe(false);
      releaseContent?.();
      expect(await shared).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(blockText(controller, 'hidden-injection')).toBe(false);
      expect(blockText(controller, 'LOADED-LATER')).toBe(true);
      expect(blockText(controller, 'owned-prompt')).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(view.snapshot).toHaveBeenCalledTimes(1);
      expect(view.transcript.catchUp).not.toHaveBeenCalled();
      expect(content).toHaveBeenCalledTimes(3);
      expect(content.mock.calls[2]?.[0].ref.revision).toBe(fresh.revision);
      expect(content.mock.calls[2]?.[1]?.signal?.aborted).toBe(false);
      expect(content.mock.calls[2]?.[1]?.signal).not.toBe(replacementSignal);
      expect(blockText(controller, 'hidden-injection')).toBe(true);
      expect(blockText(controller, 'OMITTED-PREFIX')).toBe(true);
      expect(blockText(controller, 'LOADED-LATER')).toBe(true);
      expect(blockText(controller, 'owned-prompt')).toBe(true);
    } finally { controller.close(); }
  });

  it('continues a stale 18-step tail from one canonical preview and keeps the loaded suffix', async () => {
    const steps = Array.from({ length: 18 }, (_, ordinal) => ({
      kind: 'step' as const, stepId: `s${ordinal}`, turnId: 't1', ordinal, state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: `f${ordinal}`, role: 'assistant' as const, text: ordinal === 17 ? 'VISIBLE-TAIL' : `saved ${ordinal}` }],
    }));
    const original = transcriptTurnSchema.parse({
      kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt: 'owned-prompt', promptId: 'prompt-1', steps,
    });
    const canonical = transcriptTurnSchema.parse({
      ...original,
      steps: original.steps.map((step, index) => index === 0 ? { ...step, stepId: 'replaced-step' } : step),
    });
    const preview = rebindTurnContentRefs(boundedEntity(original, { kind: 'turn', id: 't1' }, undefined, 'main', 'tail'));
    const stale = preview.contentRefs?.find((candidate) => candidate.direction === 'backward' && candidate.path.length === 1);
    if (stale === undefined) throw new Error('missing backward steps ref');
    expect(stale.total - stale.offset).toBe(8);
    expect(stale.total).toBe(18);
    const content = vi.fn(segmentRead(canonical));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation(previewPage(canonical, 128 * 1024));
    await controller.open();
    const sibling: TranscriptTurn = {
      kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, prompt: 'SIBLING-PAGE', steps: [],
    };
    deliver(resetEvent('main', emptySnapshot({ items: [preview, sibling] }), 2));
    try {
      expect(blockText(controller, 'VISIBLE-TAIL')).toBe(true);
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(vi.mocked(view.transcript.page).mock.calls[0]?.[0]).toEqual({ agentId: 'main', beforeTurn: 't2', pageSize: 1 });
      expect(view.snapshot).toHaveBeenCalledTimes(1);
      expect(view.transcript.catchUp).not.toHaveBeenCalled();
      expect(content.mock.calls[0]?.[0].ref.revision).toBe(stale.revision);
      expect(content.mock.calls.length).toBeGreaterThan(1);
      expect(content.mock.calls.length).toBeLessThan(5);
      expect(content.mock.calls.slice(1).every(([input]) => input.ref.revision !== stale.revision)).toBe(true);
      expect(blockText(controller, 'VISIBLE-TAIL')).toBe(true);
      expect(blockText(controller, 'owned-prompt')).toBe(true);
      expect(blockText(controller, 'SIBLING-PAGE')).toBe(true);
      expect(controller.getState().olderError).toBeUndefined();
      const calls = content.mock.calls.length;
      await controller.loadOlderMessages();
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(content.mock.calls.slice(calls).some(([input]) => input.ref.revision === stale.revision)).toBe(false);
    } finally { controller.close(); }
  });

  it('recovers a forward orphan preview across a marker page without losing loaded children', async () => {
    const canonical = transcriptTurnSchema.parse({
      kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' },
      steps: Array.from({ length: 18 }, (_, ordinal) => ({
        kind: 'step', stepId: `s${ordinal}`, turnId: 't1', ordinal, state: 'completed',
        frames: [{ kind: 'text', frameId: `f${ordinal}`, role: ordinal === 0 ? 'user' : 'assistant', text: ordinal === 0 ? 'ORIGINAL-DELIVERY' : `saved ${ordinal}` }],
      })),
    });
    const orphan = { ...canonical, origin: { kind: 'other' as const }, steps: canonical.steps.slice(7) };
    const preview = rebindTurnContentRefs(boundedEntity(orphan, { kind: 'turn', id: 't1' }));
    const stale = preview.contentRefs?.find((candidate) => candidate.path.length === 1);
    if (stale === undefined) throw new Error('missing forward steps ref');
    const content = vi.fn(segmentRead(canonical));
    const { controller, deliver, view } = harness(undefined, content);
    const canonicalPage = await previewPage(canonical, 128 * 1024)({ agentId: 'main' });
    vi.mocked(view.transcript.page)
      .mockResolvedValueOnce({ ...canonicalPage, items: [{ kind: 'marker', markerId: 'boundary', marker: 'clear', at: FIXED_AT }], has_more: true, next_cursor: 'marker-boundary' })
      .mockResolvedValue(canonicalPage);
    await controller.open();
    const sibling: TranscriptTurn = {
      kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, prompt: 'SIBLING-PAGE', steps: [],
    };
    deliver(resetEvent('main', emptySnapshot({ items: [preview, sibling] }), 2));
    try {
      expect(blockText(controller, 'saved 7')).toBe(true);
      expect(await controller.loadContentSegment('main', stale)).toBe(true);
      expect(view.transcript.page).toHaveBeenCalledTimes(2);
      expect(vi.mocked(view.transcript.page).mock.calls[1]?.[0]).toEqual({ agentId: 'main', beforeTurn: undefined, beforeItem: 'marker-boundary', pageSize: 1 });
      expect(content.mock.calls[1]?.[0].ref).toMatchObject({ offset: 0, total: 18, direction: 'forward' });
      expect(blockText(controller, 'ORIGINAL-DELIVERY')).toBe(true);
      expect(blockText(controller, 'saved 7')).toBe(true);
      expect(blockText(controller, 'SIBLING-PAGE')).toBe(true);
      expect(view.snapshot).toHaveBeenCalledTimes(1);
      expect(view.transcript.catchUp).not.toHaveBeenCalled();
      expect(Object.values(controller.getState().detailLoads).some((detail) => detail.status === 'error')).toBe(false);
    } finally { controller.close(); }
  });

  it('continues a structural refresh through preparing pages at the same cursor', async () => {
    const fixture = hiddenPrefixFixture();
    const { controller, deliver, view } = harness(undefined, segmentRead(fixture.inserted));
    const page = await previewPage(fixture.inserted, fixture.maxBytes)({ agentId: 'main' });
    const preparing = { ...page, items: [], has_more: true, next_cursor: 'preparing-turn', read: { source: 'cold' as const, readiness: 'preparing' as const } };
    vi.mocked(view.transcript.page).mockResolvedValueOnce(preparing).mockResolvedValueOnce(preparing).mockResolvedValue(page);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [fixture.client] }), 2));
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(view.transcript.page).toHaveBeenCalledTimes(3);
      expect(vi.mocked(view.transcript.page).mock.calls.slice(1).map(([input]) => input.beforeItem)).toEqual(['preparing-turn', 'preparing-turn']);
      expect(controller.getState().olderError).toBeUndefined();
      expect(blockText(controller, 'LOADED-LATER')).toBe(true);
      expect(blockText(controller, 'hidden-injection')).toBe(true);
      expect(blockText(controller, 'OMITTED-PREFIX')).toBe(true);
    } finally { controller.close(); }
  });

  it('stops a structural refresh when the page cursor does not advance', async () => {
    const fixture = hiddenPrefixFixture();
    const { controller, deliver, view } = harness(undefined, segmentRead(fixture.inserted));
    const page = await previewPage(fixture.inserted, fixture.maxBytes)({ agentId: 'main' });
    vi.mocked(view.transcript.page).mockResolvedValue({ ...page, items: [], has_more: true, next_cursor: 'unchanged' });
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [fixture.client] }), 2));
    try {
      expect(await controller.loadOlderMessages()).toBe(false);
      expect(view.transcript.page).toHaveBeenCalledTimes(2);
      expect(controller.getState().olderError).toMatch(/Content changed/);
      expect(blockText(controller, 'LOADED-LATER')).toBe(true);
    } finally { controller.close(); }
  });

  it('drops a late turn preview after a same-agent epoch reset', async () => {
    const fixture = hiddenPrefixFixture();
    const content = vi.fn(segmentRead(fixture.inserted));
    let releasePage!: (page: Awaited<ReturnType<NonNullable<SessionViewFacade['transcript']['page']>>>) => void;
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation(() => new Promise((resolve) => { releasePage = resolve; }));
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [fixture.client] }), 2));
    const resetTurn = turnOf(reduce([
      { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'RESET-IDENTITY', promptId: 'prompt-reset' } },
      { op: 'step.upsert', turnId: 't1', step: { kind: 'step', stepId: 's-reset', turnId: 't1', ordinal: 0, state: 'completed' } },
      { op: 'frame.upsert', turnId: 't1', stepId: 's-reset', frame: { kind: 'text', frameId: 'reset-tail', role: 'assistant', text: 'RESET-TAIL' } },
    ]));
    const source = { kind: 'turn' as const, id: 't1' };
    const revisionOf = () => controller.contentRefsFor('main', source).find((candidate) => candidate.direction === 'backward' && candidate.path.length === 3)?.revision;
    try {
      const pending = controller.loadOlderMessages();
      await vi.waitFor(() => { expect(view.transcript.page).toHaveBeenCalledTimes(1); });
      const pageSignal = vi.mocked(view.transcript.page).mock.calls[0]?.[1]?.signal;
      const opened = resetEvent('main', emptySnapshot({ items: [resetTurn] }), 3);
      deliver({ ...opened, cursor: { seq: 3, epoch: 'epoch-reset' } });
      expect(pageSignal?.aborted).toBe(true);
      expect(blockText(controller, 'RESET-IDENTITY')).toBe(true);
      expect(blockText(controller, 'RESET-TAIL')).toBe(true);
      expect(blockText(controller, 'LOADED-LATER')).toBe(false);
      const late = await previewPage(fixture.inserted, fixture.maxBytes)({ agentId: 'main' });
      const lateTurn = late.items.find((item) => item.kind === 'turn');
      const lateRevision = lateTurn?.kind === 'turn'
        ? lateTurn.contentRefs?.find((candidate) => candidate.direction === 'backward' && candidate.path.length === 3)?.revision
        : undefined;
      expect(lateRevision).toBeDefined();
      releasePage(late);
      expect(await pending).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(revisionOf()).not.toBe(lateRevision);
      expect(blockText(controller, 'RESET-IDENTITY')).toBe(true);
      expect(blockText(controller, 'RESET-TAIL')).toBe(true);
      expect(blockText(controller, 'hidden-injection')).toBe(false);
      expect(blockText(controller, 'LOADED-LATER')).toBe(false);
      expect(controller.getState().blocks.find((block) => block.kind === 'user' && block.text === 'RESET-IDENTITY')).toMatchObject({
        turnId: 't1', promptId: 'prompt-reset',
      });
      expect(controller.getAgentTranscriptCursor('main')).toEqual({ seq: 3, epoch: 'epoch-reset' });
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(content).toHaveBeenCalledTimes(1);
      expect(view.snapshot).toHaveBeenCalledTimes(1);
      expect(view.transcript.catchUp).not.toHaveBeenCalled();
      expect(controller.getState().olderError).toBeUndefined();
    } finally { controller.close(); }
  });

  it('hydrates a bounded message.delivery marker placed in the window via loadOlderMessages', async () => {
    const fullText = 'OLDER_DELIVERY_HEAD:' + 'older-marker-body-'.repeat(160) + ':OLDER_DELIVERY_TAIL';
    const canonicalMarker = {
      kind: 'marker' as const, markerId: 'message-delivery:um-older-delivery', marker: 'message.delivery',
      at: '2026-01-01T00:00:00.500Z', payload: { messageId: 'um-older-delivery', text: fullText, origin: { kind: 'user' } },
    };
    const boundedMarker = boundedEntity(canonicalMarker, { kind: 'marker', id: canonicalMarker.markerId }, undefined, 'main');
    expect((boundedMarker.payload as { text: string }).text).toHaveLength(1022);
    expect(boundedMarker.contentRefs).toHaveLength(1);

    const content = vi.fn(async ({ ref }: { agentId: string; ref: ContentRef }) => readContentSegment(canonicalMarker, ref, false, 'main'));
    const olderTurn = makeTurn('t0', 0, { prompt: 'OLDER-TURN', startedAt: '2026-01-01T00:00:00.100Z' });
    const { controller, publish, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage('main', [olderTurn, boundedMarker], { cursor: { seq: 2, epoch: 'e' } }));
    const newerTurn = makeTurn('t2', 2, { prompt: 'NEWER-TURN', startedAt: '2026-01-01T00:00:10.000Z' });
    await controller.open();
    publish(resetEvent('main', emptySnapshot({ items: [newerTurn] }), 2, true));
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      const initialBlock = controller.getState().blocks.find((block): block is UserBlock => block.kind === 'user' && block.id === 'user-um-older-delivery');
      expect(initialBlock).toMatchObject({ contentSource: { kind: 'marker', id: canonicalMarker.markerId }, contentPending: true });
      expect(initialBlock?.text).toHaveLength(1022);
      expect(controller.contentRefsFor('main', { kind: 'marker', id: canonicalMarker.markerId })).toHaveLength(1);

      const lease = controller.beginContentRead('main', { kind: 'marker', id: canonicalMarker.markerId }, ['payload']);
      try {
        await vi.waitFor(() => { expect(controller.contentRefsFor('main', { kind: 'marker', id: canonicalMarker.markerId })).toEqual([]); });
      } finally { lease.release(); }
      const hydratedBlock = controller.getState().blocks.find((block): block is UserBlock => block.kind === 'user' && block.id === 'user-um-older-delivery');
      expect(hydratedBlock?.text).toBe(fullText);
      expect(hydratedBlock?.contentPending).toBe(false);
    } finally { controller.close(); }
  });

  it('backfills cold todo notes and verified empty todoRead through loadTranscriptEntities', async () => {
    const meta = (rev: number) => ({ rev, hash: `notes-${rev}`, writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 });
    const entities = vi.fn<NonNullable<SessionViewFacade['transcript']['entities']>>();
    const { controller, deliver } = harness(undefined, undefined, entities);
    const coldReady = (seq: number) => ({
      source: 'cold' as const,
      readiness: 'ready' as const,
      watermark: { transcript: { seq, epoch: 'epoch-canonical' } },
    });
    entities
      .mockResolvedValueOnce({
        session_id: 'session_test',
        agent_id: 'main',
        kind: 'todo',
        items: [],
        has_more: false,
        read: coldReady(1),
      })
      .mockResolvedValueOnce({
        session_id: 'session_test',
        agent_id: 'main',
        kind: 'todo',
        has_more: false,
        read: coldReady(2),
        items: [{
          todoId: 'todo',
          items: [{ title: 'Ship fix', status: 'done' }],
          notes: { goal: 'Verify cold notes', next: 'Done' },
          notesMeta: meta(2),
        }],
      });

    await controller.open();
    try {
      deliver({
        ...resetEvent('main', emptySnapshot({ items: [], todos: [] }), 1, true),
        read: { source: 'cold', readiness: 'partial' },
      } as TranscriptEvent);
      expect(controller.getState().todoRead).toBeUndefined();
      expect(await controller.loadTranscriptEntities('main', 'todo')).toBe(false);
      expect(controller.getState().todoRead).toEqual(coldReady(1));

      deliver({
        ...resetEvent('main', emptySnapshot({
          items: [],
          todos: [{ todoId: 'todo', items: [{ title: 'Ship fix', status: 'done' }] }],
        }), 2, true),
        read: { source: 'cold', readiness: 'partial' },
      } as TranscriptEvent);
      expect(controller.getState().todoNotes).toBeUndefined();
      expect(await controller.loadTranscriptEntities('main', 'todo')).toBe(true);
      expect(controller.getState().todoNotes).toEqual({ goal: 'Verify cold notes', next: 'Done' });
      expect(controller.getState().todoRead).toEqual(coldReady(2));
    } finally {
      controller.close();
    }
  });

  it('anchors readTurnContentPreview at the immediate non-turn item and falls back to beforeTurn on 40001', async () => {
    const t0Canonical = makeTurn('t0', 0, { prompt: 'TURN-ZERO-PROMPT',
      steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'TURN-ZERO-ANSWER')])] });
    const t0Partial: TranscriptTurn = { ...t0Canonical, steps: [], stepsPartial: true };
    const trailingMarkers = Array.from({ length: 10 }, (_, index) => ({ kind: 'marker' as const, markerId: `m${index}`, marker: 'message.delivery' as const }));
    const t1 = makeTurn('t1', 1, { prompt: 'TURN-ONE' });
    const { controller, deliver, view } = harness(undefined, vi.fn(segmentRead(t0Canonical)));
    const canonicalPage = await previewPage(t0Canonical, 32_768)({ agentId: 'main', pageSize: 1 });
    vi.mocked(view.transcript.page).mockResolvedValue(canonicalPage);

    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ items: [t0Partial, ...trailingMarkers, t1] }), 2));
    try {
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(vi.mocked(view.transcript.page).mock.calls[0]?.[0]).toEqual({ agentId: 'main', beforeItem: 'marker:m0', pageSize: 1 });
      expect(controller.getState().blocks.some((block) => 'text' in block && block.text.includes('TURN-ZERO-ANSWER'))).toBe(true);

      vi.mocked(view.transcript.page).mockReset();
      vi.mocked(view.transcript.page)
        .mockRejectedValueOnce(new RPCError(40001, 'invalid before_item'))
        .mockResolvedValueOnce(canonicalPage);
      deliver(resetEvent('main', emptySnapshot({ items: [t0Partial, ...trailingMarkers, t1] }), 3));
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(vi.mocked(view.transcript.page).mock.calls.map(([input]) => input)).toEqual([
        { agentId: 'main', beforeItem: 'marker:m0', pageSize: 1 },
        { agentId: 'main', beforeTurn: 't1', pageSize: 1 },
      ]);

      vi.mocked(view.transcript.page).mockReset();
      vi.mocked(view.transcript.page)
        .mockResolvedValueOnce({ ...canonicalPage, items: [], has_more: true, next_cursor: 'marker:m0', read: { source: 'cold', readiness: 'partial', reason: 'budget' } })
        .mockResolvedValueOnce(canonicalPage);
      deliver(resetEvent('main', emptySnapshot({ items: [t0Partial, ...trailingMarkers, t1] }), 4));
      expect(await controller.loadOlderMessages()).toBe(true);
      expect(vi.mocked(view.transcript.page).mock.calls.map(([input]) => input)).toEqual([
        { agentId: 'main', beforeItem: 'marker:m0', pageSize: 1 },
        { agentId: 'main', beforeTurn: 't1', pageSize: 1 },
      ]);
    } finally { controller.close(); }
  });

  it('seeds non-main child first screen during bootstrapOpening without waiting for main snapshot', async () => {
    const { controller, view } = harness(undefined);
    (view as { bootstrap?: SessionViewFacade['bootstrap'] }).bootstrap = (input, onSignal) =>
      view.subscribe({ ...input, sessionCursor: { seq: 0 } }, onSignal);
    vi.mocked(view.transcript.page).mockResolvedValueOnce(transcriptPage('agent-8', [makeTurn('t0', 0, { prompt: 'CHILD-FIRST-SCREEN' })]));

    const openPromise = controller.open();
    controller.retainAgentView('child-workspace', 'agent-8', 'delta');
    try {
      await vi.waitFor(() => {
        expect(view.transcript.page).toHaveBeenCalledWith(
          { agentId: 'agent-8', beforeItem: undefined, pageSize: 20 },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
      });
      await vi.waitFor(() => { expect(controller.getAgentState('agent-8').transcriptReady).toBe(true); });
      expect(controller.getAgentState('agent-8').blocks.some((block) => block.kind === 'user' && block.text === 'CHILD-FIRST-SCREEN')).toBe(true);
    } finally {
      controller.releaseAgentView('child-workspace');
      controller.close();
      await openPromise.catch(() => {});
    }
  });

  it('maintains incremental body byte accounting and reader pin indexes without full cache scans', async () => {
    const taskCount = 200;
    const tasks = Array.from({ length: taskCount }, (_, index) => {
      const taskId = `inc-${index}`;
      const ref = { source: { kind: 'task' as const, id: taskId }, revision: `r${index}`, path: ['outputTail'], kind: 'text' as const, offset: 3, total: 6 };
      return { ...shellTask('abc', false), taskId, contentRefs: [ref] };
    });
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => ({
      ref,
      value: 'def',
      contentRefs: [],
    }));
    const { controller, deliver } = harness(undefined, content);
    await controller.open();
    deliver(resetEvent('main', emptySnapshot({ tasks }), 2));

    const leases = tasks.slice(0, 20).map((task) => controller.beginContentRead('main', { kind: 'task', id: task.taskId }, ['outputTail']));
    for (const task of tasks) {
      await controller.loadContentSegment('main', task.contentRefs![0]!);
    }
    const reportLoaded = controller.contentMemoryReport();
    expect(reportLoaded.bodies).toBe(taskCount);
    expect(reportLoaded.bodyBytes).toBeGreaterThan(0);

    for (const lease of leases) lease.release();
    expect(controller.contentMemoryReport().bodyBytes).toBe(reportLoaded.bodyBytes);

    deliver(resetEvent('main', emptySnapshot(), 3));
    expect(controller.contentMemoryReport().bodies).toBe(0);
    expect(controller.contentMemoryReport().bodyBytes).toBe(0);
    controller.close();
  });

  it('recovers a gapped non-main subagent through real HttpSessionViews without resetting main or leaving transcriptReady false', async () => {
    const sentFrames: Array<{ type: string; id?: string; data?: { attach_seq?: number; input?: { transcriptSince?: Record<string, unknown> } } }> = [];
    let viewIdSeq = 1;
    const views = new HttpSessionViews({
      nextId: () => `sv-${viewIdSeq++}`,
      connect: () => {},
      isOpen: () => true,
      send: (frame) => {
        sentFrames.push(frame as { type: string; id?: string; data?: { attach_seq?: number; input?: { transcriptSince?: Record<string, unknown> } } });
      },
      restart: () => {},
      nudge: () => {},
    });
    const view: SessionViewFacade = {
      snapshot: vi.fn(async () => snapshotResponse({ as_of_seq: 1, epoch: 'e', session, in_flight_turn: null })),
      transcript: {
        page: vi.fn(),
        catchUp: vi.fn(async ({ agentId }) => ({
          session_id: 'session_test',
          agent_id: agentId,
          complete: false,
          epoch: 'epoch-canonical',
          through_seq: 2,
          batches: [],
        })),
      },
      subscribe: (input: Parameters<SessionViewFacade['subscribe']>[0], onSignal: (value: SessionViewSignal) => void) =>
        views.subscribe('session_test', input, onSignal),
    };
    const scheduler = { schedule: (callback: () => void) => { callback(); return 0; }, cancel: () => {} };
    const controller = new SessionController({} as SessionTransport, view, 'session_test', { scheduler });

    const emitTranscript = (event: TranscriptEvent) => {
      const latestAttach = sentFrames.findLast((frame) => frame.type === 'view_attach')!;
      views.receive({
        type: 'view_signal',
        id: latestAttach.id!,
        data: {
          type: 'transcript',
          event,
          generation: 0,
          attach_seq: latestAttach.data?.attach_seq,
          transcript_coverage_version: 2,
        },
      });
    };

    await controller.open();
    controller.retainAgentView('sub-pane', 'agent-sub', 'delta');
    emitTranscript(resetEvent('main', emptySnapshot({ items: [makeTurn('t-main', 1, { prompt: 'MAIN-STAYS-STABLE' })] }), 2, true));
    emitTranscript(resetEvent('agent-sub', emptySnapshot({
      items: [makeTurn('t-sub', 1, {
        prompt: 'SUB-INITIAL',
        steps: [makeStep('s-sub', 't-sub', 1, [textFrame('f-sub', 'hello')])],
      })],
    }), 2, true));
    expect(controller.getAgentState('agent-sub').transcriptReady).toBe(true);
    expect(controller.getAgentState('agent-sub').blocks.some((b) => b.kind === 'assistant' && b.text === 'hello')).toBe(true);
    const mainResetBefore = controller.getState().transcriptResetVersion;
    const attachCountBeforeGap = sentFrames.filter((frame) => frame.type === 'view_attach').length;

    emitTranscript(opsEvent('agent-sub', [{
      op: 'append',
      target: { type: 'frame', turnId: 't-sub', stepId: 's-sub', frameId: 'f-sub' },
      offset: 10,
      text: ' gap',
    }], 99));
    controller.flushFrames();

    await vi.waitFor(() => { expect(view.transcript.catchUp).toHaveBeenCalledTimes(1); });
    await vi.waitFor(() => {
      expect(sentFrames.filter((frame) => frame.type === 'view_attach').length).toBeGreaterThan(attachCountBeforeGap);
    });

    const recoveryAttach = sentFrames.findLast((frame) => frame.type === 'view_attach')!;
    expect(recoveryAttach.data?.input?.transcriptSince).toEqual({ main: { seq: 2, epoch: 'epoch-canonical' } });

    emitTranscript(resetEvent('agent-sub', emptySnapshot({
      items: [makeTurn('t-sub', 1, {
        prompt: 'SUB-RECOVERED',
        steps: [makeStep('s-sub', 't-sub', 1, [textFrame('f-sub', 'hello recovered')])],
      })],
    }), 100, false));
    controller.flushFrames();

    expect(controller.getAgentState('agent-sub').transcriptReady).toBe(true);
    expect(controller.getAgentState('agent-sub').olderError).toBeUndefined();
    expect(controller.getAgentState('agent-sub').blocks.some((b) => b.kind === 'assistant' && b.text === 'hello recovered')).toBe(true);
    expect(controller.getState().transcriptResetVersion).toBe(mainResetBefore);
    expect(controller.getState().resyncError).toBeUndefined();
    expect(blockText(controller, 'MAIN-STAYS-STABLE')).toBe(true);
    controller.releaseAgentView('sub-pane');
    controller.close();
  });

  it('copies a fixed revision cleanly while a streaming tool argument grows and re-reads on same-prefix growing rewrite', async () => {
    const baseText = 'x'.repeat(17_000) + 'OLD!';
    const frameSource = { kind: 'frame' as const, id: 'f-live-tool', turnId: 't1', stepId: 's1' };
    let liveFrame: Extract<TranscriptFrame, { kind: 'tool' }> = {
      kind: 'tool',
      frameId: 'f-live-tool',
      toolCallId: 'tc-live',
      name: 'Write',
      state: 'running',
      inputText: baseText,
    };
    const initialPreview = boundedEntity(liveFrame, frameSource, 1024, 'main');
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref, range }) => {
      try {
        return readContentSegment(liveFrame, ref, range === true, 'main', 4096);
      } catch (error) {
        if (error instanceof ContentChangedError) throw new RPCError(40922, 'content changed');
        throw error;
      }
    });
    const { controller, deliver, publish, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation(async () => transcriptPage('main', [
      makeTurn('t1', 1, {
        steps: [makeStep('s1', 't1', 1, [boundedEntity(liveFrame, frameSource, 1024, 'main')])],
      }),
    ]));

    await controller.open();
    deliver(resetEvent('main', emptySnapshot({
      items: [makeTurn('t1', 1, { steps: [makeStep('s1', 't1', 1, [initialPreview])] })],
    }), 2));

    // Grow liveFrame past ref.total before copying initial revision: copyContentField must stay bounded to ref.total.
    liveFrame = { ...liveFrame, inputText: `${baseText}APPENDED_WHILE_COPYING` };
    const copied = await controller.copyContentField('main', frameSource, ['inputText']);
    expect(copied).toBe(baseText);

    // Hydrate full liveFrame, then perform a same-prefix growing rewrite ('OLD!' -> 'NEW!!'): baseRevision must trigger 40922 + fresh re-read.
    const lease = controller.beginContentRead('main', frameSource, ['inputText']);
    try {
      await vi.waitFor(() => {
        const tool = controller.getState().blocks.find((b) => b.kind === 'tool');
        expect(tool?.kind === 'tool' && tool.argsText).toBe(`${baseText}APPENDED_WHILE_COPYING`);
      });

      liveFrame = { ...liveFrame, inputText: `${'x'.repeat(17_000)}NEW!!APPENDED_WHILE_COPYING_EXTENDED` };
      const rewritePreview = boundedEntity(liveFrame, frameSource, 1024, 'main');
      publish(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: rewritePreview }], 3));

      await vi.waitFor(() => {
        const tool = controller.getState().blocks.find((b) => b.kind === 'tool');
        expect(tool?.kind === 'tool' && tool.argsText).toBe(liveFrame.inputText);
      });
    } finally {
      lease.release();
      controller.close();
    }
  });

  it('drops unattested old prefix on 520k->531k cross-threshold range rewrite and auto-recovers readContentRange on 40922', async () => {
    const v1Text = `${'x'.repeat(17_000)}OLD!${'y'.repeat(503_000)}`;
    const v2Text = `${'x'.repeat(17_000)}NEW!${'y'.repeat(514_000)}`;
    const v3Text = `${'x'.repeat(17_000)}V3!!${'z'.repeat(518_000)}`;
    expect(v1Text.length).toBe(520_004);
    expect(v2Text.length).toBe(531_004);
    expect(v3Text.length).toBe(535_004);

    const frameSource = { kind: 'frame' as const, id: 'f-range-rewrite', turnId: 't1', stepId: 's1' };
    let liveFrame: Extract<TranscriptFrame, { kind: 'tool' }> = {
      kind: 'tool',
      frameId: 'f-range-rewrite',
      toolCallId: 'tc-range-rewrite',
      name: 'Write',
      state: 'running',
      inputText: v1Text,
    };
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref, range }) => {
      try {
        return readContentSegment(liveFrame, ref, range === true, 'main', 64 * 1024);
      } catch (error) {
        if (error instanceof ContentChangedError) throw new RPCError(40922, 'content changed');
        throw error;
      }
    });
    const { controller, deliver, publish, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockImplementation(async () => transcriptPage('main', [
      makeTurn('t1', 1, {
        steps: [makeStep('s1', 't1', 1, [boundedEntity(liveFrame, frameSource, 1024, 'main')])],
      }),
    ]));

    await controller.open();
    deliver(resetEvent('main', emptySnapshot({
      items: [makeTurn('t1', 1, {
        steps: [makeStep('s1', 't1', 1, [boundedEntity(liveFrame, frameSource, 1024, 'main')])],
      })],
    }), 2));

    const lease = controller.beginContentRead('main', frameSource, ['inputText']);
    try {
      await vi.waitFor(() => {
        const tool = controller.getState().blocks.find((b) => b.kind === 'tool');
        expect(tool?.kind === 'tool' && tool.argsText.length).toBe(520_004);
      });
      const hydratedTool = controller.getState().blocks.find((b) => b.kind === 'tool');
      expect(hydratedTool?.kind === 'tool' && hydratedTool.argsText.slice(17_000, 17_004)).toBe('OLD!');

      content.mockClear();
      liveFrame = { ...liveFrame, inputText: v2Text };
      const rewritePreview = boundedEntity(liveFrame, frameSource, 1024, 'main');
      publish(opsEvent('main', [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: rewritePreview }], 3));

      const refV2 = controller.contentRefsFor('main', frameSource).find((ref) => ref.path[0] === 'inputText');
      expect(refV2).toBeDefined();
      expect(refV2!.total).toBe(531_004);
      expect(controller.isContentRange('main', refV2!)).toBe(true);
      expect(controller.peekContentRange('main', refV2!, 16_384)).toBeUndefined();

      const midV2 = await controller.readContentRange('main', refV2!, 16_384);
      expect(content).toHaveBeenCalled();
      expect(midV2).toContain('NEW!');
      expect(midV2).not.toContain('OLD!');

      const tailV2 = await controller.readContentRange('main', refV2!, 524_288);
      expect(tailV2).toBe(v2Text.slice(524_288, 524_288 + 4096));

      liveFrame = { ...liveFrame, inputText: v3Text };
      const staleRefForMid = { ...refV2!, revision: 'stale-rev-triggers-40922' };
      const recoveredMid = await controller.readContentRange('main', refV2!, 528_384);
      expect(recoveredMid).toBe(v3Text.slice(528_384, 528_384 + 4096));
      const refV3 = controller.contentRefsFor('main', frameSource).find((ref) => ref.path[0] === 'inputText');
      expect(refV3).toBeDefined();
      expect(refV3!.total).toBe(535_004);
      expect(refV3!.revision).not.toBe(refV2!.revision);

      const midV3 = await controller.readContentRange('main', refV3!, 16_384);
      expect(midV3).toContain('V3!!');
      expect(midV3).not.toContain('NEW!');
      const tailV3 = await controller.readContentRange('main', refV3!, 524_288);
      expect(tailV3).toBe(v3Text.slice(524_288, 524_288 + 4096));
      const recoveredFromStale = await controller.readContentRange('main', staleRefForMid, 16_384);
      expect(recoveredFromStale).toContain('V3!!');
    } finally {
      lease.release();
      controller.close();
    }
  });

  it('prioritizes main over a flooding subagent in pumpContentReads and isolates non-locked child seed failures', async () => {
    const started: string[] = [];
    const resolvers: Array<() => void> = [];
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ agentId, ref }) => {
      started.push(`${agentId}:${ref.source.id}`);
      await new Promise<void>((resolve) => { resolvers.push(resolve); });
      return { ref, value: 'tail', contentRefs: [] };
    });
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockRejectedValueOnce(new Error('child seed timeout'));

    await controller.open();
    (view as { bootstrap?: SessionViewFacade['bootstrap'] }).bootstrap = (input, onSignal) =>
      view.subscribe({ ...input, sessionCursor: { seq: 0 } }, onSignal);
    controller.retainAgentView('sub-fail', 'agent-bad', 'delta');
    await vi.waitFor(() => { expect(controller.getAgentState('agent-bad').olderError).toMatch(/child seed timeout/); });
    expect(controller.getState().olderError).toBeUndefined();
    expect(controller.getState().resyncError).toBeUndefined();

    controller.retainAgentView('sub-busy', 'agent-busy', 'delta');
    const subTasks = Array.from({ length: 4 }, (_, index) => ({
      ...shellTask('abc', false),
      taskId: `sub-task-${index}`,
      contentRefs: [{ source: { kind: 'task' as const, id: `sub-task-${index}` }, revision: `sr-${index}`, path: ['outputTail'], kind: 'text' as const, offset: 3, total: 10 }],
    }));
    const mainTask = {
      ...shellTask('abc', false),
      taskId: 'main-task-0',
      contentRefs: [{ source: { kind: 'task' as const, id: 'main-task-0' }, revision: 'mr-0', path: ['outputTail'], kind: 'text' as const, offset: 3, total: 10 }],
    };
    deliver(resetEvent('agent-busy', emptySnapshot({ tasks: subTasks }), 2));
    deliver(resetEvent('main', emptySnapshot({ tasks: [mainTask] }), 2));

    const leases = [
      ...subTasks.map((task) => controller.beginContentRead('agent-busy', { kind: 'task', id: task.taskId }, ['outputTail'])),
      controller.beginContentRead('main', { kind: 'task', id: mainTask.taskId }, ['outputTail']),
    ];
    try {
      await vi.waitFor(() => { expect(started.length).toBeGreaterThanOrEqual(3); });
      expect(started[0]).toBe('main:main-task-0');
      expect(started.filter((entry) => entry.startsWith('agent-busy:')).length).toBeLessThanOrEqual(2);
    } finally {
      for (const resolve of resolvers) resolve();
      for (const lease of leases) lease.release();
      controller.releaseAgentView('sub-busy');
      controller.releaseAgentView('sub-fail');
      controller.close();
    }
  });

  it.each([
    {
      label: 'repeats the same structure ref in segment.next',
      makeSegment: (ref: ContentRef) => ({ ref, value: [], next: ref, contentRefs: [] }),
    },
    {
      label: 'returns a mismatched segment.ref that leaves preview unchanged',
      makeSegment: (ref: ContentRef) => ({ ref: { ...ref, revision: 'rev-mismatch' }, value: [], contentRefs: [] }),
    },
  ])('fails fast without looping when loadPartialTurnStructure $label', async ({ makeSegment }) => {
    const turn0 = makeTurn('t0', 0, {
      prompt: 'Saved prompt',
      steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'step body')])],
    });
    const ref: ContentRef = contentRef({ kind: 'turn', id: 't0' }, { revision: 'rev-stall', path: ['steps'], kind: 'array', offset: 0, total: 1 });
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async () => new Promise((resolve) => {
      setTimeout(() => { resolve(makeSegment(ref)); }, 0);
    }));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage('main', [{ ...turn0, steps: [], contentRefs: [ref] }]));
    await controller.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    deliver(resetEvent('main', emptySnapshot({ items: [{ ...turn0, stepsPartial: true, steps: [] }], hasMoreOlder: false }), 2));
    const lease = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(content).toHaveBeenCalledTimes(1);
      expect(controller.getState().detailLoads['structure:t0']).toEqual({
        status: 'error',
        message: expect.stringMatching(/did not advance/i),
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(content).toHaveBeenCalledTimes(1);
    } finally {
      lease.release();
      vi.useRealTimers();
      controller.close();
    }
  });

  it('keeps a failed partial turn structure blocked across unrelated turn ops and recovers on explicit retry or target-turn change', async () => {
    const t0Full = makeTurn('t0', 0, {
      prompt: 'Old partial turn',
      steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'recovered t0 body')])],
    });
    const t1 = makeTurn('t1', 1, {
      state: 'running',
      prompt: 'Live turn',
      steps: [makeStep('s1', 't1', 0, [textFrame('f1', 'live 0')])],
    });
    const ref: ContentRef = contentRef({ kind: 'turn', id: 't0' }, { revision: 'rev-stall', path: ['steps'], kind: 'array', offset: 0, total: 1 });
    let stall = true;
    const content = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async () => new Promise((resolve) => {
      setTimeout(() => {
        resolve(stall ? { ref, value: [], next: ref, contentRefs: [] } : { ref, value: t0Full.steps, contentRefs: [] });
      }, 0);
    }));
    const { controller, deliver, view } = harness(undefined, content);
    vi.mocked(view.transcript.page).mockResolvedValue(transcriptPage('main', [{ ...t0Full, steps: [], contentRefs: [ref] }]));
    await controller.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    deliver(resetEvent('main', emptySnapshot({ items: [{ ...t0Full, stepsPartial: true, steps: [] }, t1], hasMoreOlder: false }), 2));
    const lease = controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(content).toHaveBeenCalledTimes(1);
      expect(controller.getState().detailLoads['structure:t0']).toEqual({
        status: 'error',
        message: expect.stringMatching(/did not advance/i),
      });

      // 4 consecutive streaming updates to unrelated turn t1 must NOT re-pump blocked t0.
      for (let seq = 3; seq <= 6; seq += 1) {
        deliver(opsEvent('main', [{
          op: 'frame.upsert',
          turnId: 't1',
          stepId: 's1',
          frame: textFrame('f1', `live ${seq}`),
        }], seq));
        controller.flushFrames();
        await vi.advanceTimersByTimeAsync(45);
      }
      expect(controller.getState().blocks.some((b) => b.kind === 'assistant' && b.text === 'live 6')).toBe(true);
      expect(view.transcript.page).toHaveBeenCalledTimes(1);
      expect(content).toHaveBeenCalledTimes(1);

      // Explicit retry unblocks and reads t0 to completion once the server advances.
      stall = false;
      controller.retryTurnStructureRead('main', 't0');
      await vi.advanceTimersByTimeAsync(50);
      expect(view.transcript.page).toHaveBeenCalledTimes(2);
      expect(content).toHaveBeenCalledTimes(2);
      expect(controller.getState().incompleteTurnIds).toEqual([]);
      expect(controller.getState().detailLoads['structure:t0']).toBeUndefined();
      expect(controller.getState().blocks.some((b) => b.kind === 'assistant' && b.text === 'recovered t0 body')).toBe(true);
    } finally {
      lease.release();
      vi.useRealTimers();
      controller.close();
    }

    // Also verify recovery when the blocked target turn itself receives an accepted op.
    stall = true;
    const targetContent = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async () => new Promise((resolve) => {
      setTimeout(() => {
        resolve(stall ? { ref, value: [], next: ref, contentRefs: [] } : { ref, value: t0Full.steps, contentRefs: [] });
      }, 0);
    }));
    const targetHarness = harness(undefined, targetContent);
    vi.mocked(targetHarness.view.transcript.page).mockResolvedValue(transcriptPage('main', [{ ...t0Full, steps: [], contentRefs: [ref] }]));
    await targetHarness.controller.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    targetHarness.deliver(resetEvent('main', emptySnapshot({ items: [{ ...t0Full, stepsPartial: true, steps: [] }, t1], hasMoreOlder: false }), 2));
    const targetLease = targetHarness.controller.beginContentRead('main', { kind: 'turn', id: 't0' }, ['steps']);
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(targetHarness.view.transcript.page).toHaveBeenCalledTimes(1);
      expect(targetContent).toHaveBeenCalledTimes(1);

      stall = false;
      const { steps: _steps, ...t0Header } = t0Full;
      targetHarness.deliver(opsEvent('main', [{ op: 'turn.upsert', turn: { ...t0Header, stepsPartial: true, durationMs: 250 } }], 3));
      targetHarness.controller.flushFrames();
      await vi.advanceTimersByTimeAsync(50);
      expect(targetHarness.view.transcript.page).toHaveBeenCalledTimes(2);
      expect(targetContent).toHaveBeenCalledTimes(2);
      expect(targetHarness.controller.getState().incompleteTurnIds).toEqual([]);
      expect(targetHarness.controller.getState().detailLoads['structure:t0']).toBeUndefined();
    } finally {
      targetLease.release();
      vi.useRealTimers();
      targetHarness.controller.close();
    }
  });

  it('converges loadOldestTurnStructure on equal stale confirmation, real failure, non-error block, turn removal, and retry backoff', async () => {
    // 1) Equal authoritative structure on a stale turn clears stale and advances cleanly, then reports exhausted on the next read.
    const baseTurn = makeTurn('t0', 0, {
      prompt: 'Saved prompt',
      durationMs: 100,
      steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'existing body')])],
    });
    const updatedTurn: TranscriptTurn = { ...baseTurn, durationMs: 200 };
    const equalHarness = harness(undefined, vi.fn());
    vi.mocked(equalHarness.view.transcript.page).mockResolvedValue(transcriptPage('main', [updatedTurn]));
    await equalHarness.controller.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      equalHarness.deliver(resetEvent('main', emptySnapshot({ items: [baseTurn], hasMoreOlder: false }), 2));
      equalHarness.deliver({
        ...resetEvent('main', emptySnapshot({ items: [{ ...updatedTurn, steps: [] }], hasMoreOlder: false }), 3),
        grade: 'turn',
      });
      expect(equalHarness.controller.getState().incompleteTurnIds).toEqual(['t0']);
      expect(equalHarness.controller.getState().hasMoreHistory).toBe(true);

      let settled: Awaited<ReturnType<SessionController['loadOlderHistory']>> | undefined;
      const pending = equalHarness.controller.loadOlderHistory('main').then((result) => {
        settled = result;
        return result;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toEqual({ kind: 'advanced', changed: true });
      await pending;
      expect(equalHarness.controller.getState()).toMatchObject({
        incompleteTurnIds: [],
        hasMoreHistory: false,
        loadingOlder: false,
        olderError: undefined,
      });
      expect(equalHarness.controller.getState().detailLoads['structure:t0']).toBeUndefined();
      expect(await equalHarness.controller.loadOlderHistory('main')).toEqual({ kind: 'exhausted', changed: false });
      expect(equalHarness.view.transcript.page).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      equalHarness.controller.close();
    }

    // 2) Real bad-segment failure converges loadOldestTurnStructure as failed without lingering timers.
    const failTurn = makeTurn('t0', 0, {
      prompt: 'Saved prompt',
      steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'body')])],
    });
    const failRef: ContentRef = contentRef({ kind: 'turn', id: 't0' }, { revision: 'rev-fail', path: ['steps'], kind: 'array', offset: 0, total: 1 });
    const failContent = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async () => ({ ref: failRef, value: [], next: failRef, contentRefs: [] }));
    const failHarness = harness(undefined, failContent);
    vi.mocked(failHarness.view.transcript.page).mockResolvedValue(transcriptPage('main', [{ ...failTurn, steps: [], contentRefs: [failRef] }]));
    await failHarness.controller.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      failHarness.deliver(resetEvent('main', emptySnapshot({ items: [{ ...failTurn, stepsPartial: true, steps: [] }], hasMoreOlder: false }), 2));
      let settled: Awaited<ReturnType<SessionController['loadOlderHistory']>> | undefined;
      const pending = failHarness.controller.loadOlderHistory('main').then((result) => {
        settled = result;
        return result;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toEqual({ kind: 'failed', changed: false });
      await pending;
      expect(failHarness.controller.getState().loadingOlder).toBe(false);
      expect(failHarness.controller.getState().olderError).toMatch(/did not advance/i);
      expect(failContent).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      failHarness.controller.close();
    }

    // 3) Structure read entering blocked without detailLoads error still converges and clears loadingOlder instead of spinning at 10ms.
    const blockedTurn = makeTurn('t0', 0, { prompt: 'Saved prompt', stepsPartial: true, steps: [] });
    const blockedHarness = harness(undefined, vi.fn());
    vi.mocked(blockedHarness.view.transcript.page).mockImplementation((_input, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => {
        reject(options.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }));
    await blockedHarness.controller.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      blockedHarness.deliver(resetEvent('main', emptySnapshot({ items: [blockedTurn], hasMoreOlder: false }), 2));
      let settled: Awaited<ReturnType<SessionController['loadOlderHistory']>> | undefined;
      const pending = blockedHarness.controller.loadOlderHistory('main').then((result) => {
        settled = result;
        return result;
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(blockedHarness.controller.getState().loadingOlder).toBe(true);
      const readerEntry = [...blockedHarness.controller['contentReaders'].values()].find((entry) => entry.source.kind === 'turn' && entry.source.id === 't0');
      expect(readerEntry?.controller).toBeDefined();
      readerEntry!.controller!.abort();
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toEqual({ kind: 'failed', changed: false });
      await pending;
      expect(blockedHarness.controller.getState().loadingOlder).toBe(false);
      expect(blockedHarness.controller.getState().olderError).toEqual(expect.any(String));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      blockedHarness.controller.close();
    }

    // 4) Turn leaves the window while loadOldestTurnStructure is waiting: must exit as cancelled and clear loadingOlder.
    const partialTurn = makeTurn('t0', 0, { prompt: 'Saved prompt', stepsPartial: true, steps: [] });
    const laterTurn = makeTurn('t1', 1, { prompt: 'Later prompt' });
    const removedHarness = harness(undefined, vi.fn());
    vi.mocked(removedHarness.view.transcript.page).mockImplementation(() => new Promise(() => {}));
    await removedHarness.controller.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      removedHarness.deliver(resetEvent('main', emptySnapshot({ items: [partialTurn, laterTurn], hasMoreOlder: false }), 2));
      let settled: Awaited<ReturnType<SessionController['loadOlderHistory']>> | undefined;
      const pending = removedHarness.controller.loadOlderHistory('main').then((result) => {
        settled = result;
        return result;
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(removedHarness.controller.getState().loadingOlder).toBe(true);
      removedHarness.deliver(opsEvent('main', [{ op: 'items.remove', ids: ['t0'] }], 3));
      removedHarness.controller.flushFrames();
      await vi.advanceTimersByTimeAsync(50);
      expect(settled).toEqual({ kind: 'cancelled', changed: false });
      await pending;
      expect(removedHarness.controller.getState().loadingOlder).toBe(false);
      expect(removedHarness.controller.getState().olderError).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      removedHarness.controller.close();
    }

    // 5) Recoverable retry backoff (40922) must NOT be aborted prematurely by the blocked guard.
    const retryTurn = makeTurn('t0', 0, {
      prompt: 'Saved prompt',
      steps: [makeStep('s0', 't0', 0, [textFrame('f0', 'recovered after retry')])],
    });
    const retryRef: ContentRef = contentRef({ kind: 'turn', id: 't0' }, { revision: 'rev-retry', path: ['steps'], kind: 'array', offset: 0, total: 1 });
    const retryContent = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>()
      .mockRejectedValueOnce(new RPCError(40922, 'Content changed'))
      .mockResolvedValueOnce({ ref: retryRef, value: retryTurn.steps, contentRefs: [] });
    const retryHarness = harness(undefined, retryContent);
    vi.mocked(retryHarness.view.transcript.page).mockResolvedValue(transcriptPage('main', [{ ...retryTurn, steps: [], contentRefs: [retryRef] }]));
    await retryHarness.controller.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      retryHarness.deliver(resetEvent('main', emptySnapshot({ items: [{ ...retryTurn, stepsPartial: true, steps: [] }], hasMoreOlder: false }), 2));
      let settled: Awaited<ReturnType<SessionController['loadOlderHistory']>> | undefined;
      const pending = retryHarness.controller.loadOlderHistory('main').then((result) => {
        settled = result;
        return result;
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(settled).toEqual({ kind: 'advanced', changed: true });
      await pending;
      expect(retryContent).toHaveBeenCalledTimes(2);
      expect(retryHarness.controller.getState().loadingOlder).toBe(false);
      expect(retryHarness.controller.getState().olderError).toBeUndefined();
    } finally {
      vi.useRealTimers();
      retryHarness.controller.close();
    }
  });
});
