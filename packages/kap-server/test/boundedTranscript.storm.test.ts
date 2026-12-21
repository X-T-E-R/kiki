import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentTranscript,
  applyContentSegment,
  type TranscriptFrame,
  type TranscriptOperation,
} from '@kiki/transcript';
import type {
  AgentActivityState,
  IScopeHandle,
  ISessionScopeHandle,
  ISessionStateService,
  Scope,
  SessionActivityCause,
  SessionActivityChangedEvent,
  SessionActivityState,
} from '@kiki/agent-core-v2';
import {
  IAgentActivityView,
  IAgentContextMemoryService,
  LifecycleScope,
  IAgentLifecycleService,
  IAgentScopeContext,
  IAppendLogStore,
  IFileSystemStorageService,
  IEventBus,
  IEventService,
  ISessionActivityView,
  ISessionInteractionService,
  ISessionMetadata,
  ISessionLifecycleService,
  ISessionManager,
  ISessionIndex,
  IWireService,
  IWorkspaceInstanceManager,
  MAIN_AGENT_ID,
  SessionInteractionService,
  StateRegistry,
} from '@kiki/agent-core-v2';
import { ISessionDispatchService } from '@kiki/agent-core-v2/session/dispatch/dispatch';
import type { AgentEvent } from '../src/transport/ws/v1/events';
import {
  type BroadcastDelivery,
  type BroadcastTarget,
  SessionEventBroadcaster,
} from '../src/transport/ws/v1/sessionEventBroadcaster';
import type { EventEnvelope } from '../src/transport/ws/v1/sessionEventJournal';
import { TranscriptService } from '../src/services/transcript/transcriptService';
import { boundedEntity, readContentSegment } from '../src/transport/klient/boundedContent';
import {
  boundedTranscriptOps,
  singleOversizedAppendBatch,
  singleReplaceableToolUpsertBatch,
} from '../src/transport/klient/boundedTranscript';
import { readSessionViewTranscriptCatchUp } from '../src/transport/klient/sessionViewReads';

class TestSessionStateService extends StateRegistry implements ISessionStateService {
  declare readonly _serviceBrand: undefined;
}

type FakeBusEvent = { type: string };

class FakeAgentBus {
  private allHandlers: Array<(e: FakeBusEvent) => void> = [];
  private perType = new Map<string, Array<(e: FakeBusEvent) => void>>();
  subscribe(handler: (e: FakeBusEvent) => void): { dispose(): void };
  subscribe(type: string, handler: (e: FakeBusEvent) => void): { dispose(): void };
  subscribe(typeOrHandler: string | ((e: FakeBusEvent) => void), handler?: (e: FakeBusEvent) => void) {
    if (typeof typeOrHandler === 'function') {
      this.allHandlers.push(typeOrHandler);
      return {
        dispose: () => {
          const i = this.allHandlers.indexOf(typeOrHandler);
          if (i >= 0) this.allHandlers.splice(i, 1);
        },
      };
    }
    const list = this.perType.get(typeOrHandler) ?? [];
    list.push(handler!);
    this.perType.set(typeOrHandler, list);
    return {
      dispose: () => {
        const i = list.indexOf(handler!);
        if (i >= 0) list.splice(i, 1);
      },
    };
  }
  emit(e: FakeBusEvent): void {
    for (const h of [...this.allHandlers]) h(e);
    for (const h of [...(this.perType.get(e.type) ?? [])]) h(e);
  }
}

class FakeEventBus {
  private handlers: Array<(e: { type: string; payload: unknown }) => void> = [];
  subscribe(handler: (e: { type: string; payload: unknown }) => void) {
    this.handlers.push(handler);
    return {
      dispose: () => {
        const i = this.handlers.indexOf(handler);
        if (i >= 0) this.handlers.splice(i, 1);
      },
    };
  }
  publish(e: { type: string; payload: unknown }): void {
    this.emit(e);
  }
  emit(e: { type: string; payload: unknown }): void {
    for (const h of [...this.handlers]) h(e);
  }
}

class FakeSessionLifecycleEvents {
  private readonly closeHandlers = new Set<(event: { sessionId: string }) => void>();
  private readonly archiveHandlers = new Set<(event: { sessionId: string }) => void>();

  onDidCloseSession(handler: (event: { sessionId: string }) => void): { dispose(): void } {
    this.closeHandlers.add(handler);
    return { dispose: () => this.closeHandlers.delete(handler) };
  }

  onDidArchiveSession(handler: (event: { sessionId: string }) => void): { dispose(): void } {
    this.archiveHandlers.add(handler);
    return { dispose: () => this.archiveHandlers.delete(handler) };
  }

  close(sessionId: string): void {
    for (const handler of [...this.closeHandlers]) handler({ sessionId });
  }
}

class FakeAgentHandle {
  readonly kind = LifecycleScope.Agent;
  readonly bus = new FakeAgentBus();
  readonly accessor;
  private readonly services = new Map<unknown, unknown>();
  constructor(readonly id: string) {
    this.services.set(IEventBus, this.bus);
    this.services.set(IAgentContextMemoryService, { get: () => [] });
    this.services.set(IAgentScopeContext, { scope: () => `agent:${id}` });
    this.services.set(IWireService, { flush: async () => {} });
    this.accessor = {
      get: (token: unknown) => this.services.get(token),
    };
  }
  set(token: unknown, service: unknown): void {
    this.services.set(token, service);
  }
  dispose(): void {}
}

class FakeLifecycle {
  readonly handles: FakeAgentHandle[] = [];
  readonly interactions = new SessionInteractionService(new TestSessionStateService());
  private readonly turnCounters = new Map<string, { dispose(): void }>();
  private createHandlers: Array<(h: IScopeHandle) => void> = [];
  private disposeHandlers: Array<(id: string) => void> = [];
  private readonly delegateHandlers = new Set<(event: { agentId: string }) => void>();
  readonly dispatch = {
    onDidDelegateRun: (handler: (event: { agentId: string }) => void) => {
      this.delegateHandlers.add(handler);
      return { dispose: () => this.delegateHandlers.delete(handler) };
    },
  };
  delegate(agentId: string): void {
    for (const handler of this.delegateHandlers) handler({ agentId });
  }
  list(): readonly FakeAgentHandle[] {
    return this.handles;
  }
  get(id: string): FakeAgentHandle | undefined {
    return this.getHandle(id);
  }
  getHandle(id: string): FakeAgentHandle | undefined {
    return this.handles.find((h) => h.id === id);
  }
  onDidCreate(h: (h: IScopeHandle) => void) {
    this.createHandlers.push(h);
    return { dispose: () => {} };
  }
  onDidDispose(h: (id: string) => void) {
    this.disposeHandlers.push(h);
    return { dispose: () => {} };
  }
  addAgent(id: string): FakeAgentHandle {
    const handle = new FakeAgentHandle(id);
    handle.set(IAgentActivityView, {
      state: () => ({ lifecycle: 'ready', background: [] }),
    });
    const onTurnStarted = handle.bus.subscribe('turn.started', (e) => {
      handle.bus.emit(
        agentEvent('agent.activity.updated', {
          lifecycle: 'ready',
          turn: {
            turnId: (e as { turnId?: number }).turnId,
            phase: 'running',
            step: 0,
            ending: false,
            pendingApprovals: [],
            activeToolCalls: [],
            since: 0,
          },
          background: [],
        }),
      );
    });
    const onTurnEnded = handle.bus.subscribe('turn.ended', (e) => {
      const ended = e as { turnId?: number; reason?: string };
      handle.bus.emit(
        agentEvent('agent.activity.updated', {
          lifecycle: 'ready',
          lastTurn: { turnId: ended.turnId, reason: ended.reason },
          background: [],
        }),
      );
    });
    this.turnCounters.set(id, {
      dispose: () => {
        onTurnStarted.dispose();
        onTurnEnded.dispose();
      },
    });
    this.handles.push(handle);
    for (const cb of this.createHandlers) cb(handle as unknown as IScopeHandle);
    return handle;
  }
  removeAgent(id: string): void {
    const idx = this.handles.findIndex((h) => h.id === id);
    if (idx >= 0) this.handles.splice(idx, 1);
    this.turnCounters.get(id)?.dispose();
    this.turnCounters.delete(id);
    for (const cb of this.disposeHandlers) cb(id);
  }
  readonly workView = new FakeSessionActivityView(this);
}

class FakeSessionActivityView {
  private readonly listeners = new Set<(change: SessionActivityChangedEvent) => void>();
  private readonly folds = new Map<
    string,
    { turnActive: boolean; background: number; lastTurnReason?: 'completed' | 'cancelled' | 'failed' }
  >();
  private readonly busSubscriptions = new Map<string, { dispose(): void }>();
  private readonly interactions: SessionInteractionService;
  private current: SessionActivityState;

  constructor(lifecycle: FakeLifecycle) {
    this.interactions = lifecycle.interactions;
    for (const handle of lifecycle.list()) this.attach(handle as unknown as FakeAgentHandle);
    lifecycle.onDidCreate((handle) => {
      this.attach(handle as unknown as FakeAgentHandle);
      this.recompute('agent_lifecycle');
    });
    lifecycle.onDidDispose((agentId) => {
      this.busSubscriptions.get(agentId)?.dispose();
      this.busSubscriptions.delete(agentId);
      if (this.folds.delete(agentId)) this.recompute('agent_lifecycle');
    });
    this.interactions.onDidChangePending(() => this.recompute('interaction'));
    this.current = this.aggregate();
  }

  state(): SessionActivityState {
    return this.current;
  }

  onDidChange(listener: (change: SessionActivityChangedEvent) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private attach(handle: FakeAgentHandle): void {
    if (this.folds.has(handle.id)) return;
    const view = handle.accessor.get(IAgentActivityView) as
      | { state(): AgentActivityState }
      | undefined;
    this.folds.set(handle.id, this.foldOf(handle.id, view?.state()));
    this.busSubscriptions.set(
      handle.id,
      handle.bus.subscribe('agent.activity.updated', (event) => {
        this.onActivity(handle.id, event as unknown as AgentActivityState);
      }),
    );
  }

  private onActivity(agentId: string, snapshot: AgentActivityState): void {
    const previous = this.folds.get(agentId);
    const next = this.foldOf(agentId, snapshot, previous);
    this.folds.set(agentId, next);
    if (previous === undefined) {
      this.recompute('agent_lifecycle');
      return;
    }
    let cause: SessionActivityCause | undefined;
    if (!previous.turnActive && next.turnActive) cause = 'turn_started';
    else if (previous.turnActive && !next.turnActive) cause = 'turn_ended';
    else if (previous.background !== next.background) cause = 'background';
    else if (agentId === MAIN_AGENT_ID && previous.lastTurnReason !== next.lastTurnReason) {
      cause = 'turn_ended';
    }
    if (cause !== undefined) this.recompute(cause);
  }

  private foldOf(
    agentId: string,
    activity: AgentActivityState | undefined,
    previous?: { lastTurnReason?: 'completed' | 'cancelled' | 'failed' },
  ) {
    const reason = activity?.lastTurn?.reason;
    return {
      turnActive: activity?.turn !== undefined,
      background: activity?.background?.length ?? 0,
      lastTurnReason:
        agentId === MAIN_AGENT_ID
          ? reason === undefined
            ? undefined
            : reason === 'completed'
              ? 'completed'
              : reason === 'cancelled'
                ? 'cancelled'
                : 'failed'
          : previous?.lastTurnReason,
    };
  }

  private recompute(cause: SessionActivityCause): void {
    const next = this.aggregate();
    if (
      next.busy === this.current.busy &&
      next.mainTurnActive === this.current.mainTurnActive &&
      next.pendingInteraction === this.current.pendingInteraction &&
      next.lastTurnReason === this.current.lastTurnReason
    ) {
      return;
    }
    this.current = next;
    for (const listener of [...this.listeners]) listener({ state: next, cause });
  }

  private aggregate(): SessionActivityState {
    let busy = false;
    for (const fold of this.folds.values()) {
      if (fold.turnActive || fold.background > 0) {
        busy = true;
        break;
      }
    }
    const pending = this.interactions.listPending();
    return {
      busy,
      executing: busy,
      mainTurnActive: this.folds.get(MAIN_AGENT_ID)?.turnActive ?? false,
      pendingInteraction: pending.some((i) => i.kind === 'approval')
        ? 'approval'
        : pending.some((i) => i.kind === 'question')
          ? 'question'
          : 'none',
      lastTurnReason: this.folds.get(MAIN_AGENT_ID)?.lastTurnReason,
    };
  }
}

function makeCore(
  sessions: Map<string, FakeLifecycle>,
  eventBus = new FakeEventBus(),
  metaAgents: Record<string, { type?: string; parentAgentId?: string }> = {},
  lifecycleEvents = new FakeSessionLifecycleEvents(),
  acquire?: (
    sessionId: string,
    reason: string,
    getHandle: (sessionId: string) => ISessionScopeHandle | undefined,
    signal?: AbortSignal,
  ) => Promise<{ handle: ISessionScopeHandle; dispose(): void } | undefined>,
): Scope {
  const handles = new WeakMap<FakeLifecycle, ISessionScopeHandle>();
  const sessionFor = (sid: string): ISessionScopeHandle | undefined => {
    const lifecycle = sessions.get(sid);
    if (lifecycle === undefined) return undefined;
    let handle = handles.get(lifecycle);
    if (handle === undefined) {
      const sessionAccessor = {
        get: (t: unknown) => {
          if (t === IAgentLifecycleService) return lifecycle;
          if (t === ISessionInteractionService) return lifecycle.interactions;
          if (t === ISessionActivityView) return lifecycle.workView;
          if (t === ISessionDispatchService) return lifecycle.dispatch;
          if (t === ISessionMetadata) return {
            ready: Promise.resolve(),
            snapshot: () => ({ agents: metaAgents }),
            read: async () => ({ agents: metaAgents }),
          };
          return undefined;
        },
      };
      handle = { id: sid, kind: LifecycleScope.Session, accessor: sessionAccessor, dispose: () => {} } as unknown as ISessionScopeHandle;
      handles.set(lifecycle, handle);
    }
    return handle;
  };
  const sessionLifecycle = {
    onDidCloseSession: (handler: (event: { sessionId: string }) => void) =>
      lifecycleEvents.onDidCloseSession(handler),
    onDidArchiveSession: (handler: (event: { sessionId: string }) => void) =>
      lifecycleEvents.onDidArchiveSession(handler),
    get: sessionFor,
  };
  const handler = {
    id: 'wd',
    kind: 'program',
    accessor: {
      get: (t: unknown) => (t === ISessionLifecycleService ? sessionLifecycle : undefined),
    },
    dispose: () => {},
  };
  const accessor = {
    get(token: unknown): unknown {
      if (token === IAppendLogStore) return { read: async function* () {} };
      if (token === IFileSystemStorageService) return { read: async () => undefined, size: async () => 0, mtime: async () => 0, pathFor: () => undefined };
      if (token === IEventService) return eventBus;
      if (token === ISessionIndex) return { get: async (sessionId: string) => sessions.has(sessionId) ? { id: sessionId, workspaceId: 'wd' } : undefined };
      if (token === ISessionManager) {
        return {
          get: sessionFor,
          acquire: acquire === undefined ? undefined : (sessionId: string, reason: string, _options?: unknown, signal?: AbortSignal) =>
            acquire(sessionId, reason, sessionFor, signal),
          list: () => [...sessions.keys()].map((sessionId) => sessionFor(sessionId)),
          onDidCloseSession: (handler: (event: { sessionId: string }) => void) =>
            lifecycleEvents.onDidCloseSession(handler),
          onDidArchiveSession: (handler: (event: { sessionId: string }) => void) =>
            lifecycleEvents.onDidArchiveSession(handler),
        };
      }
      if (token === IWorkspaceInstanceManager) {
        return {
          list: () => [{ program: { accessor: handler.accessor } }],
          onDidChange: () => ({ dispose: () => {} }),
        };
      }
      return undefined;
    },
  };
  return { accessor } as unknown as Scope;
}

function agentEvent(type: string, extra: Record<string, unknown> = {}): AgentEvent {
  return { type, ...extra } as unknown as AgentEvent;
}

function collectingTarget(): {
  target: BroadcastTarget;
  envelopes: EventEnvelope[];
  deliveries: BroadcastDelivery[];
} {
  const envelopes: EventEnvelope[] = [];
  const deliveries: BroadcastDelivery[] = [];
  return {
    target: {
      send: (envelope, delivery = 'subscription') => {
        envelopes.push(envelope);
        deliveries.push(delivery);
      },
    },
    envelopes,
    deliveries,
  };
}

function transcriptEnvelopes(envelopes: readonly EventEnvelope[]): EventEnvelope[] {
  return envelopes.filter((e) => e.type === 'transcript.reset' || e.type === 'transcript.ops');
}

interface OpsPayload {
  readonly agent_id: string;
  readonly ops: readonly TranscriptOperation[];
  readonly cursor: { readonly epoch?: string; readonly seq: number };
  readonly through_seq: number;
}

function initialTranscriptOps(turnId: string, stepId: string, frameId: string): TranscriptOperation[] {
  return [
    { op: 'turn.upsert', turn: { kind: 'turn', turnId, ordinal: 101, state: 'running', origin: { kind: 'user' }, prompt: 'audit' } },
    { op: 'step.upsert', turnId, step: { kind: 'step', stepId, turnId, ordinal: 1, state: 'running' } },
    { op: 'frame.upsert', turnId, stepId, frame: { kind: 'text', frameId, role: 'assistant', text: '' } },
  ];
}

function appendFrameOp(turnId: string, stepId: string, frameId: string, offset: number, text: string): TranscriptOperation {
  return { op: 'append', target: { type: 'frame', turnId, stepId, frameId }, offset, text };
}

async function createTranscriptHarness(dir: string, agentIds: readonly string[]) {
  const lifecycle = new FakeLifecycle();
  for (const id of agentIds) lifecycle.addAgent(id);
  const sessions = new Map<string, FakeLifecycle>([['s1', lifecycle]]);
  const eventBus = new FakeEventBus();
  const core = makeCore(sessions, eventBus);
  const service = new TranscriptService({ homeDir: dir, core });
  const store = service.forSessionLive('s1')!;
  const apply = (agentId: string, ops: TranscriptOperation[]): void => {
    const accepted = store.ensureAgent(agentId).apply(ops);
    if (accepted.gap !== undefined || accepted.accepted.length !== ops.length) throw new Error('projection gap');
    (service as unknown as {
      handleLiveOps(sessionId: string, event: { readonly agentId: string; readonly ops: readonly TranscriptOperation[] }): void;
    }).handleLiveOps('s1', { agentId, ops: accepted.accepted });
  };
  return { core, service, store, apply };
}

function hydrateFrame(frame: TranscriptFrame, canonical: TranscriptFrame): TranscriptFrame {
  let hydrated = frame;
  while (hydrated.contentRefs?.length) {
    hydrated = applyContentSegment(hydrated, readContentSegment(canonical, hydrated.contentRefs[0]!));
  }
  return hydrated;
}

describe('boundedTranscript preview projection', () => {
  it('matches boundedEntity output for flat, nested, oversized, and unicode frames', () => {
    const transcript = new AgentTranscript('main');
    const turnId = 't1';
    const stepId = 't1.1';
    const frameId = 't1.1.a';
    transcript.apply([
      { op: 'turn.upsert', turn: { kind: 'turn', turnId, ordinal: 1, state: 'running', origin: { kind: 'user' } } },
      { op: 'step.upsert', turnId, step: { kind: 'step', stepId, turnId, ordinal: 1, state: 'running' } },
    ]);
    const frames: TranscriptFrame[] = [
      { kind: 'text', frameId, role: 'assistant', text: 'hello "world"\\\n😀中' },
      { kind: 'text', frameId, role: 'assistant', text: 'x'.repeat(20_000) },
      { kind: 'tool', frameId, toolCallId: 'call-1', name: 'Read', state: 'running', inputText: 'abc', progress: { kind: 'status', text: 'ok' }, startedAt: '2026-01-01T00:00:00.000Z' },
      { kind: 'tool', frameId, toolCallId: 'call-1', name: 'Read', state: 'done', input: { nested: { a: 1 } }, output: 'y'.repeat(4_000), error: '', note: '' },
      { kind: 'notice', frameId, level: 'info', message: 'ok', source: 'test' },
    ];
    for (const frame of frames) {
      const op: TranscriptOperation = { op: 'frame.upsert', turnId, stepId, frame };
      const [projected] = boundedTranscriptOps([op], transcript);
      expect(projected?.op).toBe('frame.upsert');
      if (projected?.op !== 'frame.upsert') continue;
      const expected = boundedEntity(frame, { kind: 'frame', id: frame.frameId, turnId, stepId }, undefined, 'main');
      expect(projected.frame).toStrictEqual(expected);
    }
  });

  it('collapses consecutive oversized frame appends into one canonical preview with base proof', () => {
    const transcript = new AgentTranscript('main');
    const turnId = 't1';
    const stepId = 't1.1';
    const frameId = 't1.1.a';
    transcript.apply([
      ...initialTranscriptOps(turnId, stepId, frameId),
      { op: 'frame.upsert', turnId, stepId, frame: { kind: 'text', frameId, role: 'assistant', text: 'a'.repeat(17_004) } },
    ]);
    const ops: TranscriptOperation[] = Array.from({ length: 50 }, (_, index) =>
      appendFrameOp(turnId, stepId, frameId, 17_000 + index * 4, 'abcd'));
    const coalesced = singleOversizedAppendBatch(ops, transcript);
    expect(coalesced).toMatchObject({
      previewKey: `frame\0${turnId}\0${stepId}\0${frameId}`,
      startOffset: 17_000,
      minGrade: 'delta',
    });
    const projected = boundedTranscriptOps(ops, transcript);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ op: 'frame.upsert', turnId, stepId, stepIndex: 0, frameIndex: 0 });
    const upsert = projected[0]!;
    if (upsert.op !== 'frame.upsert' || upsert.frame.kind !== 'text') throw new Error('expected text frame preview');
    expect(upsert.frame.contentRefs?.[0]).toMatchObject({ kind: 'text', total: 17_004, baseTotal: 17_000 });
    const canonical = transcript.getTurn(turnId)!.steps[0]!.frames.at(-1)!;
    const hydrated = hydrateFrame(upsert.frame, canonical);
    expect(hydrated.kind === 'text' ? hydrated.text : '').toBe('a'.repeat(17_004));
  });

  it('identifies replaceable running tool upsert batches through canonical frame lookup', () => {
    const transcript = new AgentTranscript('main');
    const turnId = 't1';
    const stepId = 't1.1';
    transcript.apply([
      ...initialTranscriptOps(turnId, stepId, 't1.1.a'),
      { op: 'frame.upsert', turnId, stepId, frame: { kind: 'tool', frameId: 'tool-1', toolCallId: 'call-1', name: 'Bash', state: 'running', inputText: 'x'.repeat(1_200), progress: { kind: 'status', text: 'step 1' } } },
    ]);
    const ops: TranscriptOperation[] = [{
      op: 'frame.upsert',
      turnId,
      stepId,
      frame: { kind: 'tool', frameId: 'tool-1', toolCallId: 'call-1', name: 'Bash', state: 'running', inputText: 'x'.repeat(1_200), progress: { kind: 'status', text: 'step 2' } },
    }];
    expect(singleReplaceableToolUpsertBatch(ops, transcript)).toMatchObject({
      previewKey: `tool-upsert\0${turnId}\0${stepId}\0tool-1`,
      minGrade: 'block',
    });
  });
});

describe('broadcaster transcript preview coalescing', () => {
  it('replaces a pending preview with a contiguous mixed batch carrying a fresh same-target upsert', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kimi-broadcaster-coalesce-'));
    let bc: SessionEventBroadcaster | undefined;
    let service: TranscriptService | undefined;
    try {
      const harness = await createTranscriptHarness(dir, ['main']);
      service = harness.service;
      const { store, apply, core } = harness;
      const turnId = 't1';
      const stepId = 't1.1';
      const frameId = 't1.1.a';
      apply('main', initialTranscriptOps(turnId, stepId, frameId));
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      const delta = collectingTarget();
      const block = collectingTarget();
      await bc.subscribe('s1', delta.target, undefined, { '*': 'off', main: 'delta' });
      await bc.subscribe('s1', block.target, undefined, { '*': 'off', main: 'block' });
      const deltaStart = transcriptEnvelopes(delta.envelopes).length;
      const blockStart = transcriptEnvelopes(block.envelopes).length;

      apply('main', [appendFrameOp(turnId, stepId, frameId, 0, 'a'.repeat(9_000))]);
      apply('main', [appendFrameOp(turnId, stepId, frameId, 9_000, 'b'.repeat(8_000))]);
      expect(transcriptEnvelopes(delta.envelopes).length).toBe(deltaStart);
      expect(transcriptEnvelopes(block.envelopes).length).toBe(blockStart);

      apply('main', [
        appendFrameOp(turnId, stepId, frameId, 17_000, 'TAIL'),
        { op: 'frame.upsert', turnId, stepId, frame: { kind: 'tool', frameId: 'tool-1', toolCallId: 'call-1', name: 'Read', state: 'running', input: { path: 'x' } } },
      ]);
      const deltaNew = transcriptEnvelopes(delta.envelopes.slice(deltaStart));
      expect(deltaNew).toHaveLength(1);
      const deltaPayload = deltaNew[0]!.payload as OpsPayload;
      const textPreview = deltaPayload.ops.find((op): op is Extract<TranscriptOperation, { op: 'frame.upsert' }> =>
        op.op === 'frame.upsert' && op.frame.kind === 'text');
      expect(textPreview?.frame.kind === 'text' ? textPreview.frame.contentRefs?.[0]?.total : undefined).toBe(17_004);
      expect(deltaPayload.through_seq).toBe(service.getTranscriptCursor('s1', 'main').seq);
      expect(deltaPayload.cursor.seq).toBeLessThanOrEqual(deltaPayload.through_seq);
      expect(deltaPayload.ops.some((op) => op.op === 'frame.upsert' && op.frame.kind === 'tool')).toBe(true);

      const blockNew = transcriptEnvelopes(block.envelopes.slice(blockStart));
      expect(blockNew).toHaveLength(1);
      const blockPayload = blockNew[0]!.payload as OpsPayload;
      expect(blockPayload.ops.some((op) => op.op === 'frame.upsert' && op.frame.kind === 'tool')).toBe(true);
      expect(blockPayload.ops.some((op) => op.op === 'frame.upsert' && op.frame.kind === 'text')).toBe(false);

      bc.flushPendingTranscriptOps('s1');
      expect(transcriptEnvelopes(delta.envelopes.slice(deltaStart))).toHaveLength(1);

      const canonical = store.getAgent('main')!;
      const canonicalFrame = canonical.getTurn(turnId)!.steps[0]!.frames.find((frame) => frame.frameId === frameId)!;
      const replay = new AgentTranscript('main');
      let expectedEpoch: string | undefined;
      let expectedSeq = 0;
      for (const envelope of transcriptEnvelopes(delta.envelopes)) {
        if (envelope.type === 'transcript.reset') {
          const payload = envelope.payload as { readonly snapshot: never; readonly cursor: { readonly epoch?: string; readonly seq: number } };
          replay.apply([{ op: 'reset', agentId: 'main', snapshot: payload.snapshot }]);
          expectedEpoch = payload.cursor.epoch;
          expectedSeq = payload.cursor.seq;
        } else if (envelope.type === 'transcript.ops') {
          const payload = envelope.payload as OpsPayload;
          expect(payload.cursor.epoch).toBe(expectedEpoch);
          expect(payload.cursor.seq).toBeGreaterThan(expectedSeq);
          expect(payload.cursor.seq).toBeLessThanOrEqual(payload.through_seq);
          const result = replay.apply(payload.ops);
          expect(result.gap).toBeUndefined();
          expectedSeq = payload.through_seq;
        }
      }
      expect(expectedSeq).toBe(service.getTranscriptCursor('s1', 'main').seq);
      const hydrated = hydrateFrame(replay.getTurn(turnId)!.steps[0]!.frames.find((frame) => frame.frameId === frameId)!, canonicalFrame);
      expect(hydrated.kind === 'text' ? hydrated.text : '').toBe(`${'a'.repeat(9_000)}${'b'.repeat(8_000)}TAIL`);

      const fallbackStart = transcriptEnvelopes(delta.envelopes).length;
      apply('main', [appendFrameOp(turnId, stepId, frameId, 17_004, 'X')]);
      expect(transcriptEnvelopes(delta.envelopes).length).toBe(fallbackStart);
      apply('main', [{ op: 'frame.upsert', turnId, stepId, frame: { kind: 'tool', frameId: 'tool-2', toolCallId: 'call-2', name: 'Read', state: 'done', output: 'done' } }]);
      const fallback = transcriptEnvelopes(delta.envelopes.slice(fallbackStart));
      expect(fallback).toHaveLength(2);
      const firstFallback = fallback[0]!.payload as OpsPayload;
      const secondFallback = fallback[1]!.payload as OpsPayload;
      expect(firstFallback.ops.some((op) => op.op === 'frame.upsert' && op.frame.kind === 'text')).toBe(true);
      expect(secondFallback.ops.some((op) => op.op === 'frame.upsert' && op.frame.kind === 'tool')).toBe(true);
      expect(firstFallback.through_seq).toBeLessThan(secondFallback.through_seq);
      expect(secondFallback.through_seq).toBe(service.getTranscriptCursor('s1', 'main').seq);
      bc.flushPendingTranscriptOps('s1');
      expect(transcriptEnvelopes(delta.envelopes.slice(fallbackStart))).toHaveLength(2);
    } finally {
      await bc?.close();
      service?.dispose();
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('skips transcript work for agents whose subscribers are off or absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kimi-broadcaster-early-'));
    let bc: SessionEventBroadcaster | undefined;
    let service: TranscriptService | undefined;
    try {
      const harness = await createTranscriptHarness(dir, ['main', 'ghost']);
      service = harness.service;
      const { apply, core } = harness;
      const turnId = 't1';
      const stepId = 't1.1';
      const frameId = 't1.1.a';
      apply('main', initialTranscriptOps(turnId, stepId, frameId));
      apply('ghost', initialTranscriptOps(turnId, stepId, frameId));
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      const delta = collectingTarget();
      const plain = collectingTarget();
      await bc.subscribe('s1', delta.target, undefined, { '*': 'off', main: 'delta' });
      await bc.subscribe('s1', plain.target);
      const deltaStart = transcriptEnvelopes(delta.envelopes).length;
      apply('ghost', [
        appendFrameOp(turnId, stepId, frameId, 0, 'a'.repeat(9_000)),
        { op: 'frame.upsert', turnId, stepId, frame: { kind: 'tool', frameId: 'tool-g', toolCallId: 'call-g', name: 'Read', state: 'running', input: { path: 'g' } } },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 180));
      bc.flushPendingTranscriptOps('s1');
      expect(transcriptEnvelopes(delta.envelopes.slice(deltaStart))).toHaveLength(0);
      expect(transcriptEnvelopes(plain.envelopes)).toHaveLength(0);
      apply('main', [appendFrameOp(turnId, stepId, frameId, 0, 'visible')]);
      expect(transcriptEnvelopes(delta.envelopes.slice(deltaStart)).some((envelope) =>
        (envelope.payload as OpsPayload).agent_id === 'main')).toBe(true);
    } finally {
      await bc?.close();
      service?.dispose();
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });
});

describe('bounded transcript storm', () => {
  it('coalesces previews across 47 agents while preserving complete reconstruction and catch-up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kimi-broadcaster-storm-'));
    let bc: SessionEventBroadcaster | undefined;
    let service: TranscriptService | undefined;
    try {
      const ids = ['main', ...Array.from({ length: 46 }, (_, index) => `agent-${index + 1}`)];
      const harness = await createTranscriptHarness(dir, ids);
      service = harness.service;
      const { store, apply, core } = harness;
      const turnId = 't101';
      const stepId = 't101.1';
      const frameId = 't101.1.a';
      for (const id of ids) apply(id, initialTranscriptOps(turnId, stepId, frameId));
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service, transcriptPreviewCoalesceMs: 60_000 });
      const view = collectingTarget();
      const view2 = collectingTarget();
      const grades: Record<string, 'delta'> = Object.fromEntries(ids.map((id) => [id, 'delta']));
      await bc.subscribe('s1', view.target, undefined, grades);
      await bc.subscribe('s1', view2.target, undefined, grades);
      const baselineSnapshots = new Map(ids.map((id) => [id, store.getAgent(id)!.snapshot()]));
      const startCursors = new Map(ids.map((id) => [id, service!.getTranscriptCursor('s1', id)]));
      const before = view.envelopes.length;
      const before2 = view2.envelopes.length;
      const total = 120;
      for (let j = 0; j < total; j += 1) {
        for (const id of ids) {
          const ops: TranscriptOperation[] = [appendFrameOp(turnId, stepId, frameId, j * 8, 'delta123')];
          if (j % 10 === 0) {
            ops.push({
              op: 'frame.upsert',
              turnId,
              stepId,
              frame: { kind: 'tool', frameId: `f${j}`, toolCallId: `call${j}`, name: 'Read', state: 'running', input: { path: 'test' } },
            });
          }
          apply(id, ops);
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      bc.flushPendingTranscriptOps('s1');

      const storm = view.envelopes.slice(before);
      const storm2 = view2.envelopes.slice(before2);
      expect(storm.length).toBe(storm2.length);
      for (let index = 0; index < storm.length; index += 1) expect(storm[index]).toBe(storm2[index]);

      let textUpserts = 0;
      let toolUpserts = 0;
      let appendOps = 0;
      for (const envelope of storm) {
        if (envelope.type !== 'transcript.ops') continue;
        const payload = envelope.payload as OpsPayload;
        expect(payload.cursor.seq).toBeLessThanOrEqual(payload.through_seq);
        for (const op of payload.ops) {
          if (op.op === 'append') appendOps += 1;
          if (op.op === 'frame.upsert' && op.frame.kind === 'text') textUpserts += 1;
          if (op.op === 'frame.upsert' && op.frame.kind === 'tool') toolUpserts += 1;
        }
      }
      expect(textUpserts).toBe(ids.length * 6);
      expect(textUpserts).toBeLessThan(300);
      expect(toolUpserts).toBe(ids.length * 12);
      expect(appendOps).toBe(ids.length * 70);

      const replayByAgent = new Map(ids.map((id) => [id, new AgentTranscript(id)]));
      const expectedSeq = new Map<string, number>();
      const expectedEpoch = new Map<string, string | undefined>();
      for (const envelope of transcriptEnvelopes(view.envelopes)) {
        const payload = envelope.payload as OpsPayload;
        const agentId = payload.agent_id;
        const replay = replayByAgent.get(agentId);
        if (replay === undefined) continue;
        if (envelope.type === 'transcript.reset') {
          const resetPayload = envelope.payload as {
            readonly snapshot: never;
            readonly cursor: { readonly epoch?: string; readonly seq: number };
          };
          replay.apply([{ op: 'reset', agentId, snapshot: resetPayload.snapshot }]);
          expectedEpoch.set(agentId, resetPayload.cursor.epoch);
          expectedSeq.set(agentId, resetPayload.cursor.seq);
          continue;
        }
        expect(payload.cursor.epoch).toBe(expectedEpoch.get(agentId));
        const previousSeq = expectedSeq.get(agentId) ?? 0;
        expect(payload.cursor.seq).toBeGreaterThan(previousSeq);
        expect(payload.cursor.seq).toBeLessThanOrEqual(payload.through_seq);
        const result = replay.apply(payload.ops);
        expect(result.gap).toBeUndefined();
        expectedSeq.set(agentId, payload.through_seq);
      }

      const expectedText = 'delta123'.repeat(total);
      for (const id of ids) {
        expect(expectedSeq.get(id)).toBe(service.getTranscriptCursor('s1', id).seq);
        const canonical = store.getAgent(id)!;
        const canonicalFrame = canonical.getTurn(turnId)!.steps[0]!.frames.find((frame) => frame.frameId === frameId)!;
        const replayFrame = replayByAgent.get(id)!.getTurn(turnId)!.steps[0]!.frames.find((frame) => frame.frameId === frameId)!;
        const hydrated = hydrateFrame(replayFrame, canonicalFrame);
        expect(hydrated.kind === 'text' ? hydrated.text : '').toBe(expectedText);
        expect(canonicalFrame.kind === 'text' ? canonicalFrame.text : '').toBe(expectedText);

        const baselineCursor = startCursors.get(id)!;
        const raw = service.getOpsSince('s1', id, baselineCursor);
        expect(raw?.complete).toBe(true);
        expect(raw?.batches).toHaveLength(total);
        expect(raw?.batches.flatMap((batch) => batch.ops).filter((op) => op.op === 'append')).toHaveLength(total);

        const catchUp = await readSessionViewTranscriptCatchUp(service, 's1', { agentId: id, since: baselineCursor, grade: 'delta' });
        expect(catchUp?.complete).toBe(true);
        expect(catchUp?.through_seq).toBe(service.getTranscriptCursor('s1', id).seq);
        const catchReplay = new AgentTranscript(id);
        catchReplay.apply([{ op: 'reset', agentId: id, snapshot: baselineSnapshots.get(id) as never }]);
        for (const batch of catchUp?.batches ?? []) {
          const applied = catchReplay.apply(batch.ops);
          expect(applied.gap).toBeUndefined();
        }
        const catchFrame = catchReplay.getTurn(turnId)!.steps[0]!.frames.find((frame) => frame.frameId === frameId)!;
        expect(catchFrame.kind === 'text' ? catchFrame.text : '').toBe(expectedText);
      }
    } finally {
      await bc?.close();
      service?.dispose();
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 20_000);
});
