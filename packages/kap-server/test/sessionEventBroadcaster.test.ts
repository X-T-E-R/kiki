import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { WIRE_TRANSCRIPT_RECEIPT_KEY } from '../../agent-core-v2/src/wire/transcriptReceipt';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { AgentTranscript, applyContentSegment, type TranscriptOperation } from '@kiki/transcript';
import { readContentSegment } from '../src/transport/klient/boundedContent';
import { readSessionViewTranscriptCatchUp } from '../src/transport/klient/sessionViewReads';
import { WsConnectionV1, type WsConnectionV1Options } from '../src/transport/ws/v1/wsConnectionV1';
import { SessionViewHttpConnection } from '../src/transport/klient/sessionViewHttp';
import { SessionViewTarget } from '../src/transport/klient/sessionViewTarget';
import type { SessionViewSignal } from '@kiki/klient/session-view';
import { sessionViewSignalSchema } from '@kiki/klient/contract/session/view';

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
  IAgentProfileService,
  IAgentPromptService,
  IAgentScopeContext,
  IAgentTaskService,
  IAgentTokenCountingService,
  IAgentToolRegistryService,
  IAgentUsageService,
  IAppendLogStore,
  IFileSystemStorageService,
  IEventBus,
  IEventService,
  IModelCatalog,
  IModelService,
  IPluginExtensionPortRegistry,
  IPluginService,
  ISessionActivityView,
  ISessionContext,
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
import { IAgentToolSelectService } from '@kiki/agent-core-v2/agent/toolSelect/toolSelect';
import { ISessionDispatchService } from '@kiki/agent-core-v2/session/dispatch/dispatch';
import { TurnStarted } from '@kiki/agent-core-v2/agent/loop/turnEvents';
import type { AgentEvent } from '../src/transport/ws/v1/events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAsyncApiDocument, agentStatusUpdatedEventSchema, turnEndedEventSchema, sessionEventMessageSchema } from '@kiki/protocol';
import {
  type BroadcastDelivery,
  type BroadcastTarget,
  DEFAULT_MAX_TOTAL_TAIL_BYTES,
  SHARED_CAGE_MAX_TOTAL_TAIL_BYTES,
  SessionEventBroadcaster,
  defaultMaxTotalTailBytes,
} from '../src/transport/ws/v1/sessionEventBroadcaster';
import type { EventEnvelope } from '../src/transport/ws/v1/sessionEventJournal';
import {
  TRANSCRIPT_OPS_JOURNAL_CAPACITY,
  TranscriptService,
} from '../src/services/transcript/transcriptService';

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

describe('SessionEventBroadcaster', () => {
  let dir: string;
  let sessions: Map<string, FakeLifecycle>;
  let eventBus: FakeEventBus;
  let lifecycleEvents: FakeSessionLifecycleEvents;
  let defaultBc: SessionEventBroadcaster;
  let bc: SessionEventBroadcaster;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kimi-broadcaster-test-'));
    sessions = new Map();
    eventBus = new FakeEventBus();
    lifecycleEvents = new FakeSessionLifecycleEvents();
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents),
      maxBufferSize: 3,
    });
    defaultBc = bc;
  });

  afterEach(async () => {
    await bc.close();
    if (defaultBc !== bc) await defaultBc.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it('projects supported event variants into the AsyncAPI session event schema', () => {
    const document = createAsyncApiDocument();
    const messages = (document['components'] as { messages: Record<string, unknown> }).messages;
    const sessionEvent = JSON.stringify(messages['session_event']);
    expect(sessionEvent).toContain('prompt.queued');
    expect(sessionEvent).toContain('prompt.replaced');
    expect(sessionEvent).not.toContain('event.di.unit_changed');
  });

  it('publishes room changes to every established global target', () => {
    const { target, envelopes, deliveries } = collectingTarget();
    bc.addGlobalTarget(target);
    bc.publishRoomChanged({
      roomId: 'room-proof',
      room: { id: 'room-proof', name: 'Proof', members: [], host: 'alpha', mode: 'mention', budget: { botMessagesPerUserMessage: 1 }, workspace: '/proof', createdAt: new Date().toISOString(), generation: 0, paused: false, budgetUsed: 0, userMessageCount: 0, cursors: {} } as never,
    });
    expect(envelopes[0]?.type).toBe('event.room.changed');
    expect(envelopes[0]?.payload).toMatchObject({ type: 'event.room.changed', room_id: 'room-proof' });
    expect(deliveries[0]).toBe('immediate');
  });

  it('preserves a real Event2 time in payload and derives the envelope timestamp from it', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);
    const event = new TurnStarted({ turnId: 1, origin: { kind: 'user' } }, 1_700_000_000_123);

    main.bus.emit(event);
    await bc.getCursor('s1');

    const envelope = envelopes.find((candidate) => candidate.type === 'turn.started');
    expect(envelope?.timestamp).toBe(new Date(event.time).toISOString());
    expect(envelope?.payload).toMatchObject({
      type: 'turn.started',
      time: event.time,
      turnId: 1,
      origin: { kind: 'user' },
      agentId: 'main',
      sessionId: 's1',
    });
  });

  it('stamps monotonic seq on durable events and fans out', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);

    const { target, envelopes, deliveries } = collectingTarget();
    expect(await bc.subscribe('s1', target)).toBe(true);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    await bc.getCursor('s1');

    const durable = envelopes.filter((e) => e.volatile !== true);
    expect(durable.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(durable[1]).toMatchObject({
      type: 'event.session.work_changed',
      payload: { busy: true, last_turn_reason: undefined, agentId: 'main', sessionId: 's1' },
    });
    expect(durable[3]).toMatchObject({
      type: 'event.session.work_changed',
      payload: { busy: false, last_turn_reason: 'completed' },
    });
    expect(envelopes.every((e) => e.epoch === envelopes[0]!.epoch)).toBe(true);
    expect(durable[1]!.volatile).toBeUndefined();
    expect(
      envelopes.flatMap((envelope, index) =>
        envelope.volatile === true ? [] : [[envelope.type, deliveries[index]]],
      ),
    ).toEqual([
      ['turn.started', 'subscription'],
      ['event.session.work_changed', 'immediate'],
      ['turn.ended', 'subscription'],
      ['event.session.work_changed', 'immediate'],
    ]);
  });

  it('fans out volatile events with the current watermark + offset, not journaled', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'Hi' }));
    main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: ' there' }));
    await bc.getCursor('s1');

    const vol = envelopes.filter((e) => e.volatile === true && e.type === 'assistant.delta');
    expect(vol).toHaveLength(2);
    expect(vol.every((e) => e.seq === 2)).toBe(true);
    expect(vol.map((e) => e.offset)).toEqual([0, 2]);
    expect((await bc.getCursor('s1')).seq).toBe(2);
  });

  it('projects main-agent status and context changes into complete v1 status events', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    let contextSize = 10;
    const usage = {
      total: { inputOther: 1, output: 2, inputCacheRead: 0, inputCacheCreation: 0 },
    };
    main.set(IAgentTokenCountingService, {
      statusSize: () => contextSize,
    });
    main.set(IAgentProfileService, {
      getModel: () => 'example-model',
      getModelCapabilities: () => ({ max_context_tokens: 128_000 }),
    });
    main.set(IAgentUsageService, { status: () => usage });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('agent.status.updated', { usage }));
    contextSize = 20;
    main.bus.emit(agentEvent('context.spliced', { start: 0, deleteCount: 0, messages: [] }));
    main.bus.emit(agentEvent('context.spliced', { start: 0, deleteCount: 0, messages: [] }));
    await bc.getCursor('s1');

    const statuses = envelopes.filter((envelope) => envelope.type === 'agent.status.updated');
    expect(statuses).toHaveLength(2);
    expect(statuses.map((envelope) => envelope.payload)).toMatchObject([
      {
        type: 'agent.status.updated',
        usage,
        contextTokens: 10,
        maxContextTokens: 128_000,
        model: 'example-model',
      },
      {
        type: 'agent.status.updated',
        usage,
        contextTokens: 20,
        maxContextTokens: 128_000,
        model: 'example-model',
      },
    ]);
  });

  it('captures a compact count without reading or folding the wire', async () => {
    const lifecycle = new FakeLifecycle();
    const main = lifecycle.addAgent('main');
    main.set(IAgentContextMemoryService, { get: () => [{ role: 'user', content: [], toolCalls: [] }] });
    sessions.set('s1', lifecycle);
    const snapshot = await bc.getSnapshotState('s1', { captureMessages: false });
    expect(snapshot.contextMessages).toEqual([]);
    expect(snapshot.contextMessageCount).toBe(1);
  });

  it('does not estimate the context breakdown in status wire events', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const estimateMessages = vi.fn(() => 500);
    main.set(IAgentTokenCountingService, {
      statusSize: () => 1_000,
      estimateText: () => 200,
      estimateTools: () => 300,
      estimateMessages,
    });
    main.set(IAgentProfileService, {
      getModel: () => 'example-model',
      getModelCapabilities: () => ({ max_context_tokens: 128_000 }),
      getSystemPrompt: () => 'system',
    });
    main.set(IAgentUsageService, { status: () => ({}) });
    main.set(IAgentContextMemoryService, { get: () => [] });
    main.set(IAgentToolRegistryService, {
      list: () => [{ name: 'Read', description: 'read a file', parameters: {}, source: 'builtin' }],
    });
    main.set(IAgentToolSelectService, {
      shapeTools: (tools: unknown) => tools,
      shapeHistory: (messages: unknown) => messages,
    });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('agent.status.updated', {}));
    await bc.getCursor('s1');

    const status = envelopes.find((envelope) => envelope.type === 'agent.status.updated')?.payload;
    expect(status).toMatchObject({ contextTokens: 1_000 });
    expect((status as { contextBreakdown?: unknown } | undefined)?.contextBreakdown).toBeUndefined();
    expect(estimateMessages).not.toHaveBeenCalled();
    expect(() => agentStatusUpdatedEventSchema.parse(status)).not.toThrow();

    const snapshot = await bc.getSnapshotState('s1');
    expect(snapshot.status?.contextBreakdown).toEqual({
      systemTokens: 200,
      toolsTokens: 300,
      messagesTokens: 500,
      estimated: true,
    });
    expect(estimateMessages).toHaveBeenCalledOnce();
  });

  it('omits the context breakdown when the context is empty', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    main.set(IAgentTokenCountingService, { statusSize: () => 0 });
    main.set(IAgentProfileService, {
      getModel: () => 'example-model',
      getModelCapabilities: () => ({ max_context_tokens: 128_000 }),
    });
    main.set(IAgentUsageService, { status: () => ({}) });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('agent.status.updated', {}));
    await bc.getCursor('s1');

    const status = envelopes.find((envelope) => envelope.type === 'agent.status.updated')?.payload;
    expect(status).toMatchObject({ contextTokens: 0 });
    expect((status as { contextBreakdown?: unknown } | undefined)?.contextBreakdown).toBeUndefined();
    expect(() => agentStatusUpdatedEventSchema.parse(status)).not.toThrow();
  });

  it('includes resolved modelName on agent.status.updated and preserves it through agentStatusUpdatedEventSchema', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    main.set(IAgentTokenCountingService, { statusSize: () => 512 });
    main.set(IAgentProfileService, {
      getModel: () => 'axon-message/gemini-4-neon',
      getModelDisplayName: () => 'Gemini 4 Neon',
      getModelCapabilities: () => ({ max_context_tokens: 1_000_000 }),
    });
    main.set(IAgentUsageService, { status: () => ({}) });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('agent.status.updated', {}));
    await bc.getCursor('s1');

    const status = envelopes.find((envelope) => envelope.type === 'agent.status.updated')?.payload;
    const parsed = agentStatusUpdatedEventSchema.parse(status);
    expect(parsed.model).toBe('axon-message/gemini-4-neon');
    expect(parsed.modelName).toBe('Gemini 4 Neon');
  });

  it('folds the legacy status snapshot into subagent status events too', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    const sub = lc.addAgent('agent-1');
    const usage = {
      total: { inputOther: 1, output: 2, inputCacheRead: 0, inputCacheCreation: 0 },
    };
    sub.set(IAgentTokenCountingService, { statusSize: () => 10 });
    sub.set(IAgentProfileService, {
      getModel: () => 'sub-model',
      getModelCapabilities: () => ({ max_context_tokens: 128_000 }),
    });
    sub.set(IAgentUsageService, { status: () => usage });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    sub.bus.emit(agentEvent('agent.status.updated', { usage }));
    await bc.getCursor('s1');

    const statuses = envelopes.filter((envelope) => envelope.type === 'agent.status.updated');
    expect(statuses).toHaveLength(1);
    expect(statuses[0]!.payload).toMatchObject({
      type: 'agent.status.updated',
      agentId: 'agent-1',
      usage,
      contextTokens: 10,
      maxContextTokens: 128_000,
      model: 'sub-model',
    });
  });

  it('publishes the input cap as the status context limit when declared', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const usage = {
      byModel: {
        'example-model': { inputOther: 1, output: 2, inputCacheRead: 0, inputCacheCreation: 0 },
      },
      total: { inputOther: 1, output: 2, inputCacheRead: 0, inputCacheCreation: 0 },
    };
    main.set(IAgentTokenCountingService, { statusSize: () => 10 });
    main.set(IAgentProfileService, {
      getModel: () => 'example-model',
      getModelCapabilities: () => ({ max_context_tokens: 128_000, max_input_tokens: 64_000 }),
    });
    main.set(IAgentUsageService, { status: () => usage });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('agent.status.updated', { usage }));
    await bc.getCursor('s1');

    const statuses = envelopes.filter((envelope) => envelope.type === 'agent.status.updated');
    expect(statuses.map((envelope) => envelope.payload)).toMatchObject([
      { type: 'agent.status.updated', maxContextTokens: 64_000 },
    ]);
  });

  it('omits maxContextTokens instead of pushing 0 when the context limit is unknown', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    main.set(IAgentTokenCountingService, { statusSize: () => 10 });
    main.set(IAgentProfileService, {
      getModel: () => 'ghost-model',
      getModelCapabilities: () => ({ max_context_tokens: 0 }),
    });
    main.set(IAgentUsageService, { status: () => ({}) });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('agent.status.updated', {}));
    await bc.getCursor('s1');

    const statuses = envelopes.filter((envelope) => envelope.type === 'agent.status.updated');
    expect(statuses).toHaveLength(1);
    const payload = statuses[0]!.payload as Record<string, unknown>;
    expect(payload['maxContextTokens']).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain('maxContextTokens');
  });

  it('falls back to the default model limit when no model is bound', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    main.set(IAgentTokenCountingService, { statusSize: () => 10 });
    main.set(IAgentProfileService, {
      getModel: () => '',
      getModelCapabilities: () => ({ max_context_tokens: 0 }),
    });
    main.set(IAgentUsageService, { status: () => ({}) });
    main.set(IModelService, { getDefaultModel: () => 'default-model' });
    main.set(IModelCatalog, {
      get: (id: string) => {
        expect(id).toBe('default-model');
        return { capabilities: { max_context_tokens: 200_000 } };
      },
    });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('agent.status.updated', {}));
    await bc.getCursor('s1');

    const statuses = envelopes.filter((envelope) => envelope.type === 'agent.status.updated');
    expect(statuses).toHaveLength(1);
    expect(statuses[0]!.payload).toMatchObject({ maxContextTokens: 200_000, model: '' });
  });

  it('omits maxContextTokens when no model is bound and no default model resolves', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    main.set(IAgentTokenCountingService, { statusSize: () => 10 });
    main.set(IAgentProfileService, {
      getModel: () => '',
      getModelCapabilities: () => ({ max_context_tokens: 0 }),
    });
    main.set(IAgentUsageService, { status: () => ({}) });
    main.set(IModelService, { getDefaultModel: () => 'removed-model' });
    main.set(IModelCatalog, {
      get: () => {
        throw new Error('unknown model');
      },
    });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('agent.status.updated', {}));
    await bc.getCursor('s1');

    const statuses = envelopes.filter((envelope) => envelope.type === 'agent.status.updated');
    expect(statuses).toHaveLength(1);
    expect(JSON.stringify(statuses[0]!.payload)).not.toContain('maxContextTokens');
  });

  it('projects agent activity state into legacy running and ended phases', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(
      agentEvent('agent.activity.updated', {
        lifecycle: 'ready',
        turn: {
          turnId: 1,
          origin: { kind: 'user' },
          phase: 'running',
          step: 1,
          ending: false,
          pendingApprovals: [],
          activeToolCalls: [],
          since: 100,
        },
      }),
    );
    main.bus.emit(
      agentEvent('agent.activity.updated', {
        lifecycle: 'ready',
        lastTurn: { turnId: 1, reason: 'completed', at: 200 },
      }),
    );
    await bc.getCursor('s1');

    const statuses = envelopes.filter((envelope) => envelope.type === 'agent.status.updated');
    expect(statuses.map((envelope) => envelope.payload)).toMatchObject([
      { phase: { kind: 'running', turnId: 1, step: 1 } },
      { phase: { kind: 'ended', turnId: 1, reason: 'completed' } },
    ]);
  });

  it('aggregates every step usage component onto turn.ended and derives tok/s', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
    main.bus.emit(
      agentEvent('turn.step.completed', {
        turnId: 1,
        step: 1,
        usage: { inputOther: 100, output: 10, inputCacheRead: 20, inputCacheCreation: 30 },
        llmStreamDurationMs: 500,
      }),
    );
    main.bus.emit(
      agentEvent('turn.step.completed', {
        turnId: 1,
        step: 2,
        usage: { inputOther: 50, output: 20, inputCacheRead: 5, inputCacheCreation: 10 },
        llmStreamDurationMs: 1_000,
      }),
    );
    main.bus.emit(
      agentEvent('turn.ended', { turnId: 1, reason: 'completed', durationMs: 4_200 }),
    );
    await bc.getCursor('s1');

    const ended = envelopes.find((envelope) => envelope.type === 'turn.ended')?.payload;
    expect(ended).toMatchObject({
      usage: {
        inputOther: 150,
        output: 30,
        inputCacheRead: 25,
        inputCacheCreation: 40,
      },
      tokensPerSecond: 20,
    });
    expect(() => turnEndedEventSchema.parse(ended)).not.toThrow();
  });

  it('replays durable events since a cursor from the journal', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    await bc.getCursor('s1');

    const result = await bc.getBufferedSince('s1', { seq: 1 });
    expect(result.resyncRequired).toBe(false);
    expect(result.events.map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(result.currentSeq).toBe(4);
  });

  it('evicts closed session state and rebuilds replay from the journal after resume', async () => {
    const first = new FakeLifecycle();
    const main = first.addAgent('main');
    sessions.set('s1', first);
    const original = collectingTarget();
    expect(await bc.subscribe('s1', original.target)).toBe(true);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    const beforeClose = await bc.getCursor('s1');
    const states = (
      bc as unknown as {
        sessions: Map<string, { targets: Map<BroadcastTarget, unknown> }>;
      }
    ).sessions;
    expect(states.get('s1')?.targets.has(original.target)).toBe(true);

    sessions.delete('s1');
    lifecycleEvents.close('s1');
    await vi.waitFor(() => expect(states.has('s1')).toBe(false));
    expect(states.size).toBe(0);

    const resumed = new FakeLifecycle();
    resumed.addAgent('main');
    sessions.set('s1', resumed);
    const replay = await bc.getBufferedSince('s1', { seq: 0, epoch: beforeClose.epoch });
    expect(replay.resyncRequired).toBe(false);
    expect(replay.currentSeq).toBe(beforeClose.seq);
    expect(replay.events.map(({ envelope }) => envelope.type)).toEqual([
      'turn.started',
      'event.session.work_changed',
    ]);

    const reconnected = collectingTarget();
    expect(await bc.subscribe('s1', reconnected.target)).toBe(true);
    expect(states.get('s1')?.targets.has(original.target)).toBe(false);
    expect(states.get('s1')?.targets.has(reconnected.target)).toBe(true);
  });

  it('pins a cold session before building its event state and releases the subscription once', async () => {
    const lifecycle = new FakeLifecycle();
    const main = lifecycle.addAgent('main');
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const release = vi.fn();
    const acquire = vi.fn(async (
      sessionId: string,
      reason: string,
      getHandle: (id: string) => ISessionScopeHandle | undefined,
    ) => {
      expect(sessionId).toBe('s1');
      expect(reason).toBe('ws-subscription');
      await gate;
      sessions.set(sessionId, lifecycle);
      return { handle: getHandle(sessionId)!, dispose: release };
    });
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents, acquire),
    });
    const { target, envelopes } = collectingTarget();
    const pending = bc.subscribe('s1', target);
    expect(acquire).toHaveBeenCalledOnce();
    resume();
    expect(await pending).toBe(true);
    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    expect(envelopes.some((event) => event.type === 'turn.started')).toBe(true);
    bc.unsubscribe('s1', target);
    bc.unsubscribe('s1', target);
    await bc.getCursor('s1');
    expect(release).toHaveBeenCalledOnce();
  });

  it('cancels 220 abandoned subscription acquisitions without waiting for cold replay', async () => {
    let pins = 0;
    const signals: AbortSignal[] = [];
    bc = new SessionEventBroadcaster({ eventsDir: dir, core: makeCore(sessions, eventBus, {}, lifecycleEvents,
      async (_sessionId, _reason, _getHandle, signal) => {
        expect(signal).toBeDefined();
        signals.push(signal!);
        pins += 1;
        try { return await new Promise<never>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })); }
        finally { pins -= 1; }
      }) });
    const targets = Array.from({ length: 220 }, () => collectingTarget().target);
    const requests = targets.map(target => bc!.subscribe('s1', target));
    expect(pins).toBe(220);
    for (const target of targets) bc.unsubscribe('s1', target);
    expect(await Promise.all(requests)).toEqual(Array(220).fill(false));
    expect(pins).toBe(0);
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });

  it('blocks idle eviction while a warm session subscription is pending', async () => {
    const lifecycle = new FakeLifecycle();
    lifecycle.addAgent('main');
    sessions.set('s1', lifecycle);
    let finishAcquire!: () => void;
    const gate = new Promise<void>((resolve) => { finishAcquire = resolve; });
    let pins = 0;
    const release = vi.fn(() => { pins -= 1; });
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents, async (sessionId, _reason, getHandle) => {
        pins += 1;
        await gate;
        return { handle: getHandle(sessionId)!, dispose: release };
      }),
    });
    const { target } = collectingTarget();
    const pending = bc.subscribe('s1', target);
    if (pins === 0) {
      sessions.delete('s1');
      lifecycleEvents.close('s1');
    }
    expect(pins).toBe(1);
    finishAcquire();
    expect(await pending).toBe(true);
    bc.unsubscribe('s1', target);
    await bc.getCursor('s1');
    expect(pins).toBe(0);
    expect(release).toHaveBeenCalledOnce();
  });

  it('rejects a lease from the previous handle after close and same-id resume', async () => {
    const oldLifecycle = new FakeLifecycle();
    oldLifecycle.addAgent('main');
    sessions.set('s1', oldLifecycle);
    const newLifecycle = new FakeLifecycle();
    const newMain = newLifecycle.addAgent('main');
    const pins = new Map<ISessionScopeHandle, number>();
    const release = vi.fn((handle: ISessionScopeHandle) => {
      pins.set(handle, pins.get(handle)! - 1);
    });
    let acquired = 0;
    const core = makeCore(sessions, eventBus, {}, lifecycleEvents, async (sessionId, reason, getHandle) => {
      expect(reason).toBe('ws-subscription');
      const handle = getHandle(sessionId)!;
      pins.set(handle, (pins.get(handle) ?? 0) + 1);
      if (++acquired === 1) {
        sessions.delete(sessionId);
        lifecycleEvents.close(sessionId);
        sessions.set(sessionId, newLifecycle);
      }
      return { handle, dispose: () => release(handle) };
    });
    bc = new SessionEventBroadcaster({ eventsDir: dir, core });
    await bc.getCursor('s1');
    const oldHandle = core.accessor.get(ISessionManager).get('s1')!;
    const { target, envelopes } = collectingTarget();
    expect(await bc.subscribe('s1', target)).toBe(false);
    const newHandle = core.accessor.get(ISessionManager).get('s1')!;
    expect(newHandle).not.toBe(oldHandle);
    expect(pins.get(oldHandle)).toBe(0);
    expect(pins.get(newHandle) ?? 0).toBe(0);
    const states = (bc as unknown as {
      sessions: Map<string, { targets: Map<BroadcastTarget, unknown> }>;
    }).sessions;
    expect(states.get('s1')?.targets.has(target)).toBe(false);
    expect(await bc.subscribe('s1', target)).toBe(true);
    expect(pins.get(newHandle)).toBe(1);
    newMain.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    expect(envelopes.some((event) => event.type === 'turn.started')).toBe(true);
    bc.unsubscribe('s1', target);
    await bc.getCursor('s1');
    expect(pins.get(newHandle)).toBe(0);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('does not attach a subscription cancelled during acquisition', async () => {
    const lifecycle = new FakeLifecycle();
    lifecycle.addAgent('main');
    sessions.set('s1', lifecycle);
    let finishAcquire!: () => void;
    const gate = new Promise<void>((resolve) => { finishAcquire = resolve; });
    const release = vi.fn();
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents, async (sessionId, _reason, getHandle) => {
        await gate;
        return { handle: getHandle(sessionId)!, dispose: release };
      }),
    });
    const { target } = collectingTarget();
    const pending = bc.subscribe('s1', target);
    bc.unsubscribe('s1', target);
    finishAcquire();
    expect(await pending).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect((bc as unknown as { sessions: Map<string, { targets: Map<BroadcastTarget, unknown> }> }).sessions
      .get('s1')?.targets.has(target)).not.toBe(true);
  });

  it('keeps only the latest overlapping subscribe and releases the displaced lease', async () => {
    const lifecycle = new FakeLifecycle();
    lifecycle.addAgent('main');
    sessions.set('s1', lifecycle);
    let finishFirst!: () => void;
    const gate = new Promise<void>((resolve) => { finishFirst = resolve; });
    const firstRelease = vi.fn();
    const secondRelease = vi.fn();
    let acquired = 0;
    const acquire = vi.fn(async (
      sessionId: string,
      _reason: string,
      getHandle: (id: string) => ISessionScopeHandle | undefined,
    ) => {
      acquired += 1;
      if (acquired === 1) {
        await gate;
        return { handle: getHandle(sessionId)!, dispose: firstRelease };
      }
      return { handle: getHandle(sessionId)!, dispose: secondRelease };
    });
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents, acquire),
    });
    const { target } = collectingTarget();
    const first = bc.subscribe('s1', target, new Set(['main']));
    const second = bc.subscribe('s1', target, new Set(['sub']));
    expect(await second).toBe(true);
    finishFirst();
    expect(await first).toBe(false);
    expect(firstRelease).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledTimes(2);
    const state = (bc as unknown as {
      sessions: Map<string, { targets: Map<BroadcastTarget, { agentFilter?: ReadonlySet<string> }> }>;
    }).sessions.get('s1');
    expect([...state!.targets.get(target)!.agentFilter!]).toEqual(['sub']);
    expect(await bc.subscribe('s1', target, new Set(['main']))).toBe(true);
    expect(acquire).toHaveBeenCalledTimes(2);
    bc.unsubscribe('s1', target);
    await bc.getCursor('s1');
    expect(firstRelease).toHaveBeenCalledOnce();
    expect(secondRelease).toHaveBeenCalledOnce();
  });

  it('returns false for a missing acquired session and recovers from an acquisition failure', async () => {
    const lifecycle = new FakeLifecycle();
    lifecycle.addAgent('main');
    const release = vi.fn();
    let attempt = 0;
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents, async (sessionId, _reason, getHandle) => {
        attempt += 1;
        if (attempt === 1) throw new Error('restore failed');
        if (attempt === 2) return undefined;
        sessions.set(sessionId, lifecycle);
        return { handle: getHandle(sessionId)!, dispose: release };
      }),
    });
    const { target } = collectingTarget();
    await expect(bc.subscribe('s1', target)).rejects.toThrow('restore failed');
    expect(await bc.subscribe('s1', target)).toBe(false);
    expect(await bc.subscribe('s1', target)).toBe(true);
    bc.unsubscribe('s1', target);
    await bc.getCursor('s1');
    expect(release).toHaveBeenCalledOnce();
  });

  it('releases a lease if state construction cannot find its live session', async () => {
    const release = vi.fn();
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents, async () =>
        ({ handle: {} as ISessionScopeHandle, dispose: release })),
    });
    const { target } = collectingTarget();
    expect(await bc.subscribe('s1', target)).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    await bc.close();
    expect(release).toHaveBeenCalledOnce();
  });

  it('releases the pending lease when interaction attachment fails', async () => {
    const lifecycle = new FakeLifecycle();
    lifecycle.addAgent('main');
    sessions.set('s1', lifecycle);
    const release = vi.fn();
    vi.spyOn(lifecycle.interactions, 'acquireConsumer').mockImplementation(() => {
      throw new Error('consumer failed');
    });
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents, async (sessionId, _reason, getHandle) =>
        ({ handle: getHandle(sessionId)!, dispose: release })),
    });
    const { target } = collectingTarget();
    await expect(bc.subscribe('s1', target)).rejects.toThrow('consumer failed');
    expect(release).toHaveBeenCalledOnce();
    const state = (bc as unknown as {
      sessions: Map<string, {
        targets: Map<BroadcastTarget, unknown>;
        interactionConsumers: Map<BroadcastTarget, string>;
      }>;
    }).sessions.get('s1');
    expect(state?.targets.has(target)).toBe(false);
    expect(state?.interactionConsumers.has(target)).toBe(false);
  });

  it('releases a connection pending acquisition when its socket closes', async () => {
    const lifecycle = new FakeLifecycle();
    lifecycle.addAgent('main');
    sessions.set('s1', lifecycle);
    let finishAcquire!: () => void;
    const gate = new Promise<void>((resolve) => { finishAcquire = resolve; });
    const release = vi.fn();
    const acquire = vi.fn(async (
      sessionId: string,
      _reason: string,
      getHandle: (id: string) => ISessionScopeHandle | undefined,
    ) => {
      await gate;
      return { handle: getHandle(sessionId)!, dispose: release };
    });
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus, {}, lifecycleEvents, acquire),
    });
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1, readyState: 1, bufferedAmount: 0,
      send: () => {},
      close: () => { socket.readyState = 3; socket.emit('close'); },
      terminate: () => { socket.readyState = 3; socket.emit('close'); },
    });
    const connection = new WsConnectionV1({
      socket: socket as unknown as WebSocket, broadcaster: bc,
      connectionRegistry: { add() {} } as unknown as WsConnectionV1Options['connectionRegistry'],
      remoteAddress: null, userAgent: null, heartbeatIntervalMs: 0,
    });
    socket.emit('message', Buffer.from(JSON.stringify({
      type: 'subscribe', id: 'pending', payload: { session_ids: ['s1'] },
    })));
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
    connection.close();
    finishAcquire();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(connection.subscriptionSessionIds).toEqual([]);
    expect((bc as unknown as { sessions: Map<string, { targets: Map<BroadcastTarget, unknown> }> }).sessions
      .get('s1')?.targets.has(connection)).not.toBe(true);
    await bc.close();
    expect(release).toHaveBeenCalledOnce();
  });

  it('returns buffer_overflow when the gap exceeds the cap', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target } = collectingTarget();
    await bc.subscribe('s1', target);

    for (let i = 0; i < 5; i++) main.bus.emit(agentEvent('turn.started', { turnId: i }));
    await bc.getCursor('s1');

    const result = await bc.getBufferedSince('s1', { seq: 0 });
    expect(result.resyncRequired).toBe('buffer_overflow');
    expect(result.currentSeq).toBe(6);
  });

  it('resyncs when the journal tail has a hole between the cursor and the watermark', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 0 }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');

    const journalPath = join(dir, 's1.jsonl');
    let lines: string[] = [];
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      try {
        lines = (await readFile(journalPath, 'utf8')).trim().split('\n');
      } catch {
        lines = [];
      }
      if (lines.length >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(lines.length).toBeGreaterThanOrEqual(3);
    await writeFile(journalPath, [lines[0], lines[2]].join('\n') + '\n', 'utf8');

    sessions.delete('s1');
    lifecycleEvents.close('s1');
    const states = (bc as unknown as {
      sessions: Map<string, unknown>;
    }).sessions;
    await vi.waitFor(() => expect(states.has('s1')).toBe(false));

    const resumed = new FakeLifecycle();
    resumed.addAgent('main');
    sessions.set('s1', resumed);

    const result = await bc.getBufferedSince('s1', { seq: 0 });
    expect(result.resyncRequired).toBe('journal_gap');
    expect(result.events).toEqual([]);
    const send = vi.fn();
    const errors = vi.fn();
    const connection = new SessionViewHttpConnection(bc, send, errors);
    try {
      connection.receive({ type: 'view_attach', id: 'gap-view', sessionId: 's1', data: {
        generation: 1, input: { sessionCursor: { seq: 0 }, transcriptGrades: {} },
      } });
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: 'resyncRequired', reason: 'journal_gap' }) })));
      await Promise.resolve();
      const signals = send.mock.calls.map(([frame]) => sessionViewSignalSchema.parse(frame.data));
      expect(signals.some((signal) => signal.type === 'ready' || signal.type === 'sessionCursorAdvanced')).toBe(false);
      expect(errors).not.toHaveBeenCalled();
    } finally { connection.dispose(); }
  });

  const TURN_STARTED_WIRE_KEYS = ['agentId', 'origin', 'prompt', 'sessionId', 'turnId', 'type'];

  it('forwards the promptId echo on a prompt-opened turn.started (live)', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(
      agentEvent('turn.started', {
        turnId: 1,
        origin: { kind: 'user' },
        prompt: 'with an exact id',
        promptId: 'submission-1',
      }),
    );
    await bc.getCursor('s1');

    const live = envelopes.find((e) => e.type === 'turn.started');
    expect(live).toBeDefined();
    expect(live!.payload).toHaveProperty('promptId', 'submission-1');
    expect(Object.keys(live!.payload as Record<string, unknown>).toSorted()).toEqual(
      [...TURN_STARTED_WIRE_KEYS, 'promptId'].toSorted(),
    );
  });

  it('keeps a video-prompt turn.started wire payload at the pre-attachment field set (live + disk-journal replay)', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(
      agentEvent('turn.started', {
        turnId: 1,
        origin: { kind: 'user' },
        prompt: 'summarize this clip',
        promptAttachments: [{ kind: 'video', fileId: 'file_vid_1' }],
      }),
    );
    await bc.getCursor('s1');

    const live = envelopes.find(
      (e) => e.type === 'turn.started' && (e.payload as { turnId?: number }).turnId === 1,
    );
    expect(live).toBeDefined();
    expect(live!.payload).not.toHaveProperty('promptAttachments');
    expect(Object.keys(live!.payload as Record<string, unknown>).toSorted()).toEqual(
      TURN_STARTED_WIRE_KEYS,
    );

    await bc.close();
    bc = new SessionEventBroadcaster({
      eventsDir: dir,
      core: makeCore(sessions, eventBus),
      maxBufferSize: 20,
    });
    const replay = await bc.getBufferedSince('s1', { seq: 0 });
    expect(replay.resyncRequired).toBe(false);
    const replayed = replay.events.find(
      (e) =>
        e.envelope.type === 'turn.started' &&
        (e.envelope.payload as { turnId?: number }).turnId === 1,
    );
    expect(replayed).toBeDefined();
    expect(replayed!.envelope.payload).not.toHaveProperty('promptAttachments');
    expect(Object.keys(replayed!.envelope.payload as Record<string, unknown>).toSorted()).toEqual(
      TURN_STARTED_WIRE_KEYS,
    );
  });

  it.each(['prompt.steered', 'prompt.queued', 'prompt.replaced', 'prompt.submitted'])(
    'projects %s into schema-valid live and replay envelopes without daemon refs',
    async (type) => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const { target, envelopes } = collectingTarget();
      await bc.subscribe('s1', target);

      const ids =
        type === 'prompt.steered'
          ? { activePromptId: 'p1', promptIds: ['p2'], steeredAt: '2026-01-01T00:00:02.000Z' }
          : type === 'prompt.replaced'
            ? { promptId: 'p2', replacedAt: '2026-01-01T00:00:02.000Z' }
            : type === 'prompt.submitted'
              ? {
                  promptId: 'p2',
                  userMessageId: 'p2',
                  status: 'queued',
                  createdAt: '2026-01-01T00:00:01.000Z',
                }
              : { promptId: 'p2', queueLength: 1 };
      main.bus.emit(
        agentEvent(type, {
          ...ids,
          content: [
            { type: 'text', text: 'look at this' },
            {
              type: 'image_url',
              imageUrl: { url: 'kimi-file://f_img1?path=%2Fabs%2Fsession%2Fmedia%2Ff_img1.png' },
            },
          ],
        }),
      );
      await bc.getCursor('s1');

      const expected = [
        { type: 'text', text: 'look at this' },
        { type: 'image', source: { kind: 'session_media', file_id: 'f_img1' } },
      ];
      const live = envelopes.find((e) => e.type === type);
      expect(live).toBeDefined();
      expect(sessionEventMessageSchema.parse(live!)).toMatchObject({ type, payload: { type } });
      expect((live!.payload as { content: unknown }).content).toEqual(expected);
      if (type === 'prompt.replaced') {
        expect(live!.payload).toMatchObject({
          type: 'prompt.replaced',
          promptId: 'p2',
          replacedAt: '2026-01-01T00:00:02.000Z',
        });
      }
      expect(JSON.stringify(live!.payload)).not.toContain('kimi-file://');
      expect(JSON.stringify(live!.payload)).not.toContain('/abs/session');

      const replay = await bc.getBufferedSince('s1', { seq: 0 });
      const replayed = replay.events.find((e) => e.envelope.type === type);
      expect(replayed).toBeDefined();
      expect(sessionEventMessageSchema.parse(replayed!.envelope)).toMatchObject({
        type,
        payload: { type },
      });
      expect((replayed!.envelope.payload as { content: unknown }).content).toEqual(expected);
    },
  );

  it('returns epoch_changed for a mismatched epoch', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target } = collectingTarget();
    await bc.subscribe('s1', target);

    const result = await bc.getBufferedSince('s1', { seq: 0, epoch: 'ep_wrong' });
    expect(result.resyncRequired).toBe('epoch_changed');
  });

  it('subscribes to agents created after activation (onDidCreate)', async () => {
    const lc = new FakeLifecycle();
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    const late = lc.addAgent('main');
    await bc.getCursor('s1');
    late.bus.emit(agentEvent('turn.started', { turnId: 7 }));
    await bc.getCursor('s1');

    expect(envelopes.filter((e) => e.volatile !== true).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(envelopes[0]).toMatchObject({ type: 'agent.created' });
    expect((envelopes[0]!.payload as { agentId: string }).agentId).toBe('main');
  });

  it('broadcasts agent.disposed only for attached agents and retains their non-live roster row', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    lc.addAgent('agent-0');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);
    main.bus.emit(
      agentEvent('subagent.spawned', {
        subagentId: 'agent-0',
        subagentName: 'explore',
        parentToolCallId: 'call-0',
        runInBackground: false,
      }),
    );
    expect((await bc.getSnapshotState('s1')).subagents).toHaveLength(1);

    lc.removeAgent('agent-0');
    lc.removeAgent('ghost');
    await bc.getCursor('s1');

    const disposed = envelopes.filter((e) => e.type === 'agent.disposed');
    expect(disposed).toHaveLength(1);
    const payload = disposed[0]!.payload as { agentId: string; time?: number };
    expect(payload.agentId).toBe('agent-0');
    expect(payload.time).toEqual(expect.any(Number));
    expect(disposed[0]!.timestamp).toBe(new Date(payload.time!).toISOString());
    expect(disposed[0]!.volatile).toBeUndefined();
    expect((await bc.getSnapshotState('s1')).subagents).toEqual([
      expect.objectContaining({ id: 'agent-0', live: false, status: 'running' }),
    ]);
  });

  it('keeps a completed subagent in snapshot roster through recreation, run, and completion', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    lc.addAgent('agent-0');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);
    main.bus.emit(agentEvent('subagent.spawned', {
      subagentId: 'agent-0', subagentName: 'explore', parentAgentId: 'main',
      parentToolCallId: 'call-0', runInBackground: false,
      time: 1_000, taskId: 'task-old', model: 'provider/old',
    }));
    main.bus.emit(agentEvent('task.terminated', {
      time: 2_000,
      info: {
        taskId: 'task-old', kind: 'agent', agentId: 'agent-0', detached: false,
        description: 'old run', status: 'completed', startedAt: 1_000, endedAt: 2_000,
      },
    }));
    await bc.getCursor('s1');
    expect((await bc.getSnapshotState('s1')).subagents[0]).toMatchObject({
      status: 'completed', model: 'provider/old', completed_at: new Date(2_000).toISOString(),
    });
    lc.delegate('agent-0');
    expect((await bc.getSnapshotState('s1')).subagents[0]).toMatchObject({
      status: 'completed', refreshing: true, model: 'provider/old',
      completed_at: new Date(2_000).toISOString(),
    });

    lc.removeAgent('agent-0');
    await bc.getCursor('s1');
    const disposed = envelopes.find((entry) => entry.type === 'agent.disposed');
    const disposedAt = (disposed?.payload as { time: number }).time;
    const now = vi.spyOn(Date, 'now').mockReturnValue(disposedAt + 10);
    try {
      lc.addAgent('agent-0');
    } finally {
      now.mockRestore();
    }
    await bc.getCursor('s1');
    const created = envelopes.find((entry) => entry.type === 'agent.created');
    expect(created?.payload).toMatchObject({ agentId: 'agent-0', time: disposedAt + 10 });
    expect((await bc.getSnapshotState('s1')).subagents[0]).toMatchObject({
      status: 'completed', refreshing: true, model: 'provider/old',
      completed_at: new Date(2_000).toISOString(),
    });

    main.bus.emit(agentEvent('task.started', {
      time: disposedAt + 20,
      info: {
        taskId: 'task-new', kind: 'agent', agentId: 'agent-0', detached: true,
        description: 'new run', status: 'running', startedAt: disposedAt + 20, endedAt: null,
        model: 'provider/new',
      },
    }));
    await bc.getCursor('s1');
    expect((await bc.getSnapshotState('s1')).subagents[0]).toMatchObject({
      status: 'running', refreshing: true, model: 'provider/new',
    });
    main.bus.emit(agentEvent('subagent.started', {
      subagentId: 'agent-0', taskId: 'task-new', time: disposedAt + 21,
    }));
    await bc.getCursor('s1');
    expect((await bc.getSnapshotState('s1')).subagents[0]?.refreshing).toBeUndefined();

    main.bus.emit(agentEvent('task.terminated', {
      time: disposedAt + 30,
      info: {
        taskId: 'task-new', kind: 'agent', agentId: 'agent-0', detached: true,
        description: 'new run', status: 'completed', startedAt: disposedAt + 20,
        endedAt: disposedAt + 30, model: 'provider/new',
      },
    }));
    await bc.getCursor('s1');
    expect((await bc.getSnapshotState('s1')).subagents[0]).toMatchObject({
      status: 'completed', model: 'provider/new',
      completed_at: new Date(disposedAt + 30).toISOString(),
    });
    expect((await bc.getSnapshotState('s1')).subagents[0]?.refreshing).toBeUndefined();
  });

  it('delivers lifecycle events past the agent allowlist (session-grained)', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target, new Set(['main']));

    lc.addAgent('agent-0');
    lc.removeAgent('agent-0');
    await bc.getCursor('s1');

    const types = envelopes.map((e) => e.type);
    expect(types).toContain('agent.created');
    expect(types).toContain('agent.disposed');
  });

  it('journals lifecycle events for replay', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.addAgent('agent-0');
    lc.removeAgent('agent-0');
    await bc.getCursor('s1');

    const result = await bc.getBufferedSince('s1', { seq: 0 });
    expect(result.resyncRequired).toBe(false);
    expect(result.events.map((e) => e.envelope.type)).toEqual([
      'agent.created',
      'agent.disposed',
    ]);
  });

  it('getSnapshotState returns the in-flight turn', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    await bc.subscribe('s1', collectingTarget().target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'Hello' }));
    const snap = await bc.getSnapshotState('s1');

    expect(snap.seq).toBe(2);
    expect(snap.inFlightTurn).toMatchObject({ turn_id: 1, assistant_text: 'Hello' });
  });

  it('captures durable context and volatile ownership on the same queue boundary', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    await bc.subscribe('s1', collectingTarget().target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1, stepId: 'step-1' }));
    main.bus.emit(
      agentEvent('context.append_loop_event', {
        event: { type: 'step.begin', uuid: 'step-1', turnId: '1', step: 1 },
      }),
    );
    main.bus.emit(
      agentEvent('assistant.delta', {
        turnId: 1,
        step: 1,
        stepId: 'step-1',
        delta: 'committed',
      }),
    );
    main.bus.emit(
      agentEvent('context.append_loop_event', {
        event: {
          type: 'content.part',
          uuid: 'part-1',
          turnId: '1',
          step: 1,
          stepUuid: 'step-1',
          part: { type: 'text', text: 'committed' },
        },
      }),
    );

    const snap = await bc.getSnapshotState('s1');
    expect(snap.contextMessages).toEqual([
      expect.objectContaining({
        role: 'assistant',
        content: [{ type: 'text', text: 'committed' }],
        partial: true,
      }),
    ]);
    expect(snap.inFlightTurn).toMatchObject({ assistant_text: '' });
    const replay = await bc.getBufferedSince('s1', { seq: 0 });
    expect(replay.events.some((entry) => entry.envelope.type === 'context.append_loop_event')).toBe(
      false,
    );
  });

  it('does not broadcast rejected or durably closed main text deltas', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const view = collectingTarget();
    await bc.subscribe('s1', view.target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1, stepId: 'step-1' }));
    main.bus.emit(
      agentEvent('assistant.delta', {
        turnId: 1,
        step: 1,
        stepId: 'step-1',
        delta: 'answer',
      }),
    );
    main.bus.emit(
      agentEvent('thinking.delta', {
        turnId: 1,
        step: 1,
        stepId: 'step-1',
        delta: 'thought',
      }),
    );
    main.bus.emit(
      agentEvent('context.append_loop_event', {
        event: {
          type: 'content.part',
          uuid: 'part-text',
          turnId: '1',
          step: 1,
          stepUuid: 'step-1',
          part: { type: 'text', text: 'answer' },
        },
      }),
    );
    main.bus.emit(
      agentEvent('context.append_loop_event', {
        event: {
          type: 'content.part',
          uuid: 'part-think',
          turnId: '1',
          step: 1,
          stepUuid: 'step-1',
          part: { type: 'think', think: 'thought' },
        },
      }),
    );
    main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'late answer' }));
    main.bus.emit(agentEvent('thinking.delta', { turnId: 1, delta: 'late thought' }));
    main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 2, stepId: 'step-2' }));
    main.bus.emit(
      agentEvent('assistant.delta', {
        turnId: 1,
        step: 1,
        stepId: 'step-1',
        delta: 'stale answer',
      }),
    );

    await bc.getCursor('s1');
    expect(
      view.envelopes
        .filter((envelope) => envelope.type === 'assistant.delta')
        .map((envelope) => (envelope.payload as { delta: string }).delta),
    ).toEqual(['answer']);
    expect(
      view.envelopes
        .filter((envelope) => envelope.type === 'thinking.delta')
        .map((envelope) => (envelope.payload as { delta: string }).delta),
    ).toEqual(['thought']);
  });

  it('writes the capture barrier back to the session queue before reading prompt state', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    let emitted = false;
    main.set(IAgentPromptService, {
      list: () => {
        if (!emitted) {
          emitted = true;
          main.bus.emit(agentEvent('turn.started', { turnId: 9 }));
        }
        return { active: undefined, pending: [] };
      },
    });
    sessions.set('s1', lc);
    await bc.subscribe('s1', collectingTarget().target);

    const before = await bc.getSnapshotState('s1');
    expect(before.inFlightTurn).toBeNull();
    const after = await bc.getSnapshotState('s1');
    expect(after.inFlightTurn).toMatchObject({ turn_id: 9 });
    expect(after.seq).toBeGreaterThan(before.seq);
  });

  it('getSnapshotState retains the live subagent roster across main turns', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const sub = lc.addAgent('agent-1');
    sessions.set('s1', lc);
    await bc.subscribe('s1', collectingTarget().target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    main.bus.emit(
      agentEvent('subagent.spawned', {
        subagentId: 'agent-1',
        subagentName: 'kimi-subagent',
        parentToolCallId: 'tc_child_1',
        description: 'task agent-1',
        userLabel: 'task agent-1',
        runInBackground: false,
        model: 'provider/secondary',
        thinkingEffort: 'low',
      }),
    );
    main.bus.emit(agentEvent('subagent.started', { subagentId: 'agent-1' }));

    const mid = await bc.getSnapshotState('s1');
    expect(mid.subagents).toEqual([
      expect.objectContaining({
        id: 'agent-1',
        kind: 'subagent',
        description: 'task agent-1',
        subagent_phase: 'working',
        parent_tool_call_id: 'tc_child_1',
        run_in_background: false,
        model: 'provider/secondary',
        thinking_effort: 'low',
      }),
    ]);

    sub.bus.emit(agentEvent('turn.ended', { turnId: 2 }));
    const still = await bc.getSnapshotState('s1');
    expect(still.subagents).toHaveLength(1);

    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    const ended = await bc.getSnapshotState('s1');
    expect(ended.subagents).toHaveLength(1);

    main.bus.emit(agentEvent('turn.started', { turnId: 2 }));
    const next = await bc.getSnapshotState('s1');
    expect(next.subagents[0]).toMatchObject({ id: 'agent-1', status: 'running' });
  });

  it('seeds detached child state from the task registry and follows its terminal event', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const running = {
      taskId: 'agent-task-1',
      kind: 'agent',
      agentId: 'agent-bg',
      profile: 'explore',
      parentToolCallId: 'call-agent-1',
      description: 'Inspect the repository',
      status: 'running',
      detached: true,
      startedAt: 1,
      endedAt: null,
    } as const;
    main.set(IAgentTaskService, { list: () => [running] });
    sessions.set('s1', lc);
    await bc.subscribe('s1', collectingTarget().target);

    const active = await bc.getSnapshotState('s1');
    expect(active.subagents[0]).toMatchObject({
      id: 'agent-bg',
      parent_agent_id: 'main',
      parent_tool_call_id: 'call-agent-1',
      status: 'running',
      subagent_phase: 'working',
      run_in_background: true,
    });

    main.bus.emit(
      agentEvent('task.terminated', {
        info: { ...running, status: 'killed', endedAt: 2, stopReason: 'cancelled by user' },
      }),
    );
    const terminal = await bc.getSnapshotState('s1');
    expect(terminal.subagents[0]).toMatchObject({
      id: 'agent-bg',
      status: 'cancelled',
      subagent_phase: undefined,
      output_preview: 'cancelled by user',
    });
  });

  it('subscribe returns false for an unknown session', async () => {
    const { target } = collectingTarget();
    expect(await bc.subscribe('nope', target)).toBe(false);
  });

  it('broadcasts session.meta.updated under the real session id and fans out to every connection', async () => {
    sessions.set('s1', new FakeLifecycle());

    sessions.set('s2', new FakeLifecycle());

    const s1View = collectingTarget();
    const s2View = collectingTarget();
    await bc.subscribe('s1', s1View.target);
    await bc.subscribe('s2', s2View.target);

    eventBus.emit({
      type: 'session.meta.updated',
      payload: {
        agentId: 'main',
        sessionId: 's1',
        title: '测试',
        patch: { title: '测试', isCustomTitle: false, lastPrompt: '测试' },
      },
    });

    await vi.waitFor(() => expect(s1View.envelopes).toHaveLength(1));
    await vi.waitFor(() => expect(s2View.envelopes).toHaveLength(1));

    expect(s1View.envelopes[0]).toMatchObject({
      type: 'session.meta.updated',
      session_id: 's1',
      payload: {
        type: 'session.meta.updated',
        agentId: 'main',
        sessionId: 's1',
        title: '测试',
        patch: { title: '测试', lastPrompt: '测试' },
      },
    });
    expect(s1View.envelopes[0]!.session_id).not.toBe('__global__');
    expect(s2View.envelopes[0]!.session_id).toBe('s1');
    expect(s1View.envelopes[0]!.volatile).toBe(true);
    expect(s1View.envelopes[0]!.seq).toBe(0);
    expect(await bc.getCursor('s1')).toMatchObject({ seq: 0 });
  });

  it('broadcasts event.session.created under the real session id and fans out to every connection', async () => {
    sessions.set('s1', new FakeLifecycle());
    sessions.set('s2', new FakeLifecycle());

    const s1View = collectingTarget();
    const s2View = collectingTarget();
    await bc.subscribe('s1', s1View.target);
    await bc.subscribe('s2', s2View.target);

    const session = { id: 's1', title: 't', status: 'idle' };
    eventBus.emit({
      type: 'event.session.created',
      payload: { agentId: 'main', sessionId: 's1', session },
    });

    await vi.waitFor(() => expect(s1View.envelopes).toHaveLength(1));
    await vi.waitFor(() => expect(s2View.envelopes).toHaveLength(1));

    expect(s1View.envelopes[0]).toMatchObject({
      type: 'event.session.created',
      session_id: 's1',
      payload: {
        type: 'event.session.created',
        agentId: 'main',
        sessionId: 's1',
        session,
      },
    });
    expect(s1View.envelopes[0]!.session_id).not.toBe('__global__');
    expect(s2View.envelopes[0]!.session_id).toBe('s1');
    expect(s1View.envelopes[0]!.volatile).toBeUndefined();
  });

  describe('global fan-out to unsubscribed connections', () => {
    it('delivers event.session.created to a global-only target that never subscribed', async () => {
      sessions.set('s1', new FakeLifecycle());

      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);

      const session = { id: 's1', title: 't', status: 'idle' };
      eventBus.emit({
        type: 'event.session.created',
        payload: { agentId: 'main', sessionId: 's1', session },
      });

      await vi.waitFor(() => expect(globalView.envelopes).toHaveLength(1));
      expect(globalView.envelopes[0]).toMatchObject({
        type: 'event.session.created',
        session_id: 's1',
      });
      expect(globalView.deliveries).toEqual(['immediate']);
    });

    it('delivers work_changed to a global-only target while a subscriber drives the session', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);

      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);

      const { target } = collectingTarget();
      await bc.subscribe('s1', target);

      main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
      await bc.getCursor('s1');
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      await bc.getCursor('s1');

      const workChanged = globalView.envelopes.filter(
        (e) => e.type === 'event.session.work_changed',
      );
      expect(workChanged).toHaveLength(2);
      expect(workChanged[0]).toMatchObject({ session_id: 's1', payload: { busy: true } });
      expect(workChanged[1]).toMatchObject({
        session_id: 's1',
        payload: { busy: false, last_turn_reason: 'completed' },
      });
      expect(
        globalView.envelopes.filter((e) => e.type === 'turn.started'),
      ).toHaveLength(0);
    });

    it('stops delivering after removeGlobalTarget', async () => {
      sessions.set('s1', new FakeLifecycle());

      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);
      bc.removeGlobalTarget(globalView.target);

      eventBus.emit({
        type: 'event.session.created',
        payload: { agentId: 'main', sessionId: 's1', session: { id: 's1' } },
      });
      await bc.getCursor('s1');

      expect(globalView.envelopes).toHaveLength(0);
    });

    it('delivers exactly one copy to a target that is both global and subscribed', async () => {
      sessions.set('s1', new FakeLifecycle());

      const both = collectingTarget();
      bc.addGlobalTarget(both.target);
      await bc.subscribe('s1', both.target);

      eventBus.emit({
        type: 'event.session.created',
        payload: { agentId: 'main', sessionId: 's1', session: { id: 's1' } },
      });

      await vi.waitFor(() => expect(both.envelopes).toHaveLength(1));
      await bc.getCursor('s1');
      expect(both.envelopes).toHaveLength(1);
    });

    it('delivers event.config.warning to a global-only target that never subscribed', async () => {
      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);

      const warnings = [
        {
          domain: 'agents',
          message: "[agents] 'legacy_key' was removed and is no longer read.",
        },
        { message: 'Configuration warning from a runtime service.' },
      ];
      eventBus.emit({ type: 'event.config.warning', payload: { warnings } });

      await vi.waitFor(() => expect(globalView.envelopes).toHaveLength(1));
      expect(globalView.envelopes[0]).toMatchObject({
        type: 'event.config.warning',
        session_id: '__global__',
        payload: { warnings },
      });
      expect(globalView.deliveries).toEqual(['immediate']);
    });

    it('fans out event.plugin.changed and event.capability.changed to global targets', async () => {
      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);

      eventBus.emit({ type: 'event.plugin.changed', payload: {} });
      eventBus.emit({
        type: 'event.capability.changed',
        payload: {
          capability_id: 'kimi-webbridge',
          install: { running: true, step: 'download', percent: 42 },
        },
      });

      await vi.waitFor(() => expect(globalView.envelopes).toHaveLength(2));
      expect(globalView.envelopes[0]).toMatchObject({
        type: 'event.plugin.changed',
        session_id: '__global__',
      });
      expect(globalView.envelopes[1]).toMatchObject({
        type: 'event.capability.changed',
        session_id: '__global__',
        payload: {
          capability_id: 'kimi-webbridge',
          install: { running: true, step: 'download', percent: 42 },
        },
      });
      expect(globalView.envelopes[0]!.volatile).toBeUndefined();
      expect(globalView.envelopes[1]!.volatile).toBe(true);
    });

    it('drops malformed event.capability.changed payloads', async () => {
      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);

      eventBus.emit({ type: 'event.capability.changed', payload: null });
      eventBus.emit({
        type: 'event.capability.changed',
        payload: { capability_id: 7, install: { running: true } },
      });
      eventBus.emit({
        type: 'event.capability.changed',
        payload: { capability_id: 'kimi-cu' },
      });

      eventBus.emit({
        type: 'event.capability.changed',
        payload: { capability_id: 'kimi-cu', install: { running: false } },
      });

      await vi.waitFor(() => expect(globalView.envelopes).toHaveLength(1));
      expect(globalView.envelopes[0]).toMatchObject({
        type: 'event.capability.changed',
        payload: { capability_id: 'kimi-cu', install: { running: false } },
      });
    });

    it('drops malformed event.config.warning payloads', async () => {
      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);

      eventBus.emit({ type: 'event.config.warning', payload: { warnings: [{ message: 42 }] } });
      eventBus.emit({ type: 'event.config.warning', payload: { warnings: 'nope' } });
      eventBus.emit({ type: 'event.config.warning', payload: null });

      const warnings = [{ message: 'something deprecated' }];
      eventBus.emit({ type: 'event.config.warning', payload: { warnings } });

      await vi.waitFor(() => expect(globalView.envelopes).toHaveLength(1));
      expect(globalView.envelopes[0]).toMatchObject({
        type: 'event.config.warning',
        payload: { warnings },
      });
    });
  });

  it('emits a durable event.session.work_changed(busy) trailing turn.started', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');

    const durable = envelopes.filter((e) => e.volatile !== true);
    expect(durable).toHaveLength(2);
    expect(durable[0]).toMatchObject({ type: 'turn.started', seq: 1 });
    expect(durable[1]).toMatchObject({
      type: 'event.session.work_changed',
      seq: 2,
      session_id: 's1',
      payload: {
        type: 'event.session.work_changed',
        busy: true,
        last_turn_reason: undefined,
        agentId: 'main',
        sessionId: 's1',
      },
    });
    expect(durable[1]!.volatile).toBeUndefined();
  });

  it('emits a durable event.session.work_changed after turn.ended with the main turn outcome', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    await bc.getCursor('s1');

    const durable = envelopes.filter((e) => e.volatile !== true);
    expect(durable).toHaveLength(4);
    expect(durable[2]).toMatchObject({ type: 'turn.ended', seq: 3 });
    expect(durable[3]).toMatchObject({
      type: 'event.session.work_changed',
      seq: 4,
      session_id: 's1',
      payload: {
        type: 'event.session.work_changed',
        busy: false,
        last_turn_reason: 'completed',
        agentId: 'main',
        sessionId: 's1',
      },
    });
    expect(durable[3]!.volatile).toBeUndefined();
  });

  it('publishes event.session.work_changed onto the core IEventService bus for Klient subscribers', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const published: Array<{ type: string; payload: unknown }> = [];
    eventBus.subscribe((event) => {
      if (event.type === 'event.session.work_changed') published.push(event);
    });
    const { target } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    const cursor = await bc.getCursor('s1');

    expect(published).toEqual([
      {
        type: 'event.session.work_changed',
        payload: {
          sessionId: 's1',
          busy: true,
          executing: true,
          cleanup_pending: undefined,
          main_turn_active: true,
          pending_interaction: 'none',
          last_turn_reason: undefined,
          attention_cursor: { epoch: cursor.epoch, seq: 1 },
        },
      },
      {
        type: 'event.session.work_changed',
        payload: {
          sessionId: 's1',
          busy: false,
          executing: false,
          cleanup_pending: undefined,
          main_turn_active: false,
          pending_interaction: 'none',
          last_turn_reason: 'completed',
          attention_cursor: { epoch: cursor.epoch, seq: 3 },
        },
      },
    ]);
  });

  it('maps the main turn outcome into last_turn_reason on the post-turn work_changed', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    for (const [turnId, reason] of [
      [1, 'cancelled'],
      [2, 'failed'],
      [3, 'blocked'],
    ] as const) {
      main.bus.emit(agentEvent('turn.started', { turnId }));
      await bc.getCursor('s1');
      main.bus.emit(agentEvent('turn.ended', { turnId, reason }));
      await bc.getCursor('s1');
    }

    const durable = envelopes.filter((e) => e.volatile !== true);
    expect(durable).toHaveLength(12);
    const workChanged = durable.filter((e) => e.type === 'event.session.work_changed');
    expect(workChanged.map((e) => e.payload)).toMatchObject([
      { busy: true, last_turn_reason: undefined },
      { busy: false, last_turn_reason: 'cancelled' },
      { busy: true, last_turn_reason: undefined },
      { busy: false, last_turn_reason: 'failed' },
      { busy: true, last_turn_reason: undefined },
      { busy: false, last_turn_reason: 'failed' },
    ]);
  });

  it('forwards execution-only changes while unfinished delivery keeps busy true', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    const changes: Array<(change: SessionActivityChangedEvent) => void> = [];
    vi.spyOn(lc.workView, 'onDidChange').mockImplementation((listener) => {
      changes.push(listener);
      return { dispose: () => {} };
    });
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);
    for (const [executing, cleanupPending] of [[true, undefined], [false, true], [false, undefined]] as const) {
      changes[0]!({ state: { busy: true, executing, cleanupPending, mainTurnActive: false, pendingInteraction: 'none' }, cause: 'background' });
      await bc.getCursor('s1');
    }
    expect(envelopes.filter((event) => event.type === 'event.session.work_changed').map((event) => event.payload))
      .toMatchObject([{ busy: true, executing: true }, { busy: true, executing: false, cleanup_pending: true }, { busy: true, executing: false, cleanup_pending: undefined }]);
  });

  it('flips busy from background tasks alone (no turn involved)', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(
      agentEvent('agent.activity.updated', {
        lifecycle: 'ready',
        background: [{ kind: 'process', id: 'bash-1', since: 100 }],
      }),
    );
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('agent.activity.updated', { lifecycle: 'ready', background: [] }));
    await bc.getCursor('s1');

    const workChanged = envelopes.filter((e) => e.type === 'event.session.work_changed');
    expect(workChanged.map((e) => e.payload)).toMatchObject([
      { busy: true, last_turn_reason: undefined },
      { busy: false, last_turn_reason: undefined },
    ]);
    expect(envelopes.filter((e) => e.type === 'agent.status.updated').map((e) => e.payload))
      .toMatchObject([{ phase: { kind: 'idle' } }, { phase: { kind: 'idle' } }]);
  });

  it('emits the first background-work change from an agent created after activation', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    const late = lc.addAgent('agent-0');
    late.bus.emit(
      agentEvent('agent.activity.updated', {
        lifecycle: 'ready',
        background: [{ kind: 'process', id: 'bash-1', since: 100 }],
      }),
    );
    await bc.getCursor('s1');

    const workChanged = envelopes.filter((event) => event.type === 'event.session.work_changed');
    expect(workChanged).toHaveLength(1);
    expect(workChanged[0]?.payload).toMatchObject({ busy: true });
  });

  it('reports the main turn ending while sub-agent background work keeps busy true', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const sub = lc.addAgent('agent-0');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    sub.bus.emit(
      agentEvent('agent.activity.updated', {
        lifecycle: 'ready',
        background: [{ kind: 'process', id: 'bash-1', since: 100 }],
      }),
    );
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    await bc.getCursor('s1');

    const workChanged = envelopes.filter((event) => event.type === 'event.session.work_changed');
    expect(workChanged.map((event) => event.payload)).toMatchObject([
      { busy: true, main_turn_active: false },
      { busy: true, main_turn_active: true },
      { busy: true, main_turn_active: false, last_turn_reason: 'completed' },
    ]);
  });

  it('flips busy but never touches last_turn_reason from sub-agent turn boundaries', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const sub = lc.addAgent('agent-0');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    sub.bus.emit(agentEvent('turn.started', { turnId: 10 }));
    await bc.getCursor('s1');
    sub.bus.emit(agentEvent('turn.ended', { turnId: 10, reason: 'completed' }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    await bc.getCursor('s1');
    sub.bus.emit(agentEvent('turn.started', { turnId: 11 }));
    await bc.getCursor('s1');
    sub.bus.emit(agentEvent('turn.ended', { turnId: 11, reason: 'cancelled' }));
    await bc.getCursor('s1');

    expect(
      envelopes
        .filter((e) => e.type === 'turn.started' || e.type === 'turn.ended')
        .map((e) => (e.payload as { agentId: string }).agentId),
    ).toEqual(['main', 'agent-0', 'agent-0', 'main', 'agent-0', 'agent-0']);
    const workChanged = envelopes.filter((e) => e.type === 'event.session.work_changed');
    expect(workChanged.map((e) => e.payload)).toMatchObject([
      { busy: true, last_turn_reason: undefined },
      { busy: false, last_turn_reason: 'completed' },
      { busy: true, last_turn_reason: 'completed' },
      { busy: false, last_turn_reason: 'completed' },
    ]);
    expect(
      workChanged.every(
        (e) => (e.payload as { last_turn_reason?: string }).last_turn_reason !== 'cancelled',
      ),
    ).toBe(true);
    expect(envelopes.at(-1)!.type).toBe('event.session.work_changed');
  });

  it('broadcasts question requested / answered as durable v1 events', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'q1',
      kind: 'question',
      payload: {
        toolCallId: 'call_1',
        questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
      },
    });
    await bc.getCursor('s1');

    expect(envelopes).toHaveLength(2);
    expect(envelopes[0]).toMatchObject({
      type: 'event.question.requested',
      seq: 1,
      session_id: 's1',
      payload: {
        type: 'event.question.requested',
        agentId: 'main',
        sessionId: 's1',
        question_id: 'q1',
        session_id: 's1',
        tool_call_id: 'call_1',
        questions: [{ id: 'q_0', question: 'Pick one', options: [{ id: 'opt_0_0', label: 'A' }, { id: 'opt_0_1', label: 'B' }] }],
      },
    });
    expect(envelopes[0]!.volatile).toBeUndefined();
    expect(envelopes[1]).toMatchObject({
      type: 'event.session.work_changed',
      seq: 2,
      payload: {
        pending_interaction: 'question',
        attention_cursor: { epoch: envelopes[0]!.epoch, seq: 1 },
      },
    });

    lc.interactions.respond('q1', { answers: { q_0: 'opt_0_0' }, method: 'enter' });
    await bc.getCursor('s1');

    expect(envelopes).toHaveLength(4);
    expect(envelopes[2]).toMatchObject({
      type: 'event.question.answered',
      seq: 3,
      session_id: 's1',
      payload: {
        question_id: 'q1',
        answers: { q_0: 'opt_0_0' },
      },
    });
    expect((envelopes[2]!.payload as { resolved_at?: string }).resolved_at).toBeTypeOf('string');
    expect(envelopes[3]).toMatchObject({
      type: 'event.session.work_changed',
      seq: 4,
      payload: {
        pending_interaction: 'none',
        attention_cursor: { epoch: envelopes[2]!.epoch, seq: 3 },
      },
    });
  });

  it('broadcasts question dismissed when resolved with null', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'q1',
      kind: 'question',
      payload: { questions: [{ question: 'Pick', options: [{ label: 'A' }] }] },
    });
    lc.interactions.respond('q1', null);
    await bc.getCursor('s1');

    expect(envelopes.map((e) => e.type)).toEqual([
      'event.question.requested',
      'event.session.work_changed',
      'event.question.dismissed',
      'event.session.work_changed',
    ]);
    expect(envelopes[1]!.payload).toMatchObject({ pending_interaction: 'question' });
    expect(envelopes[2]!.payload).toMatchObject({ question_id: 'q1' });
    expect((envelopes[2]!.payload as { dismissed_at?: string }).dismissed_at).toBeTypeOf('string');
    expect(envelopes[3]!.payload).toMatchObject({ pending_interaction: 'none' });
  });

  it('broadcasts question dismissed for an explicit cancelled response', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'q1',
      kind: 'question',
      payload: { questions: [{ question: 'Pick', options: [{ label: 'A' }] }] },
    });
    lc.interactions.respond('q1', { cancelled: true });
    await bc.getCursor('s1');

    expect(envelopes.map((e) => e.type)).toEqual([
      'event.question.requested',
      'event.session.work_changed',
      'event.question.dismissed',
      'event.session.work_changed',
    ]);
    expect(envelopes.some((e) => e.type === 'event.question.answered')).toBe(false);
  });

  it('broadcasts question dismissed when the owning turn cancels the pending interaction', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'q1',
      kind: 'question',
      payload: { questions: [{ question: 'Pick', options: [{ label: 'A' }] }] },
      origin: { turnId: 7 },
    });
    lc.interactions.cancelPendingForTurn(7);
    await bc.getCursor('s1');

    expect(envelopes.find((e) => e.type === 'event.question.dismissed')).toMatchObject({
      type: 'event.question.dismissed',
      payload: { question_id: 'q1' },
    });
    expect(envelopes.some((e) => e.type === 'event.question.answered')).toBe(false);
  });

  it.each([
    ['empty text', '', ''],
    ['empty selection', [], []],
    [
      'structured wrapper',
      {
        answers: {
          empty_text: '',
          empty_selection: [],
          structured: { kind: 'multi_with_other', option_ids: [], other_text: '' },
          cancelled: true,
        },
      },
      {
        empty_text: '',
        empty_selection: [],
        structured: { kind: 'multi_with_other', option_ids: [], other_text: '' },
        cancelled: true,
      },
    ],
  ])('preserves %s as an answered response', async (_label, response, answers) => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'q1',
      kind: 'question',
      payload: { questions: [{ question: 'Pick', options: [{ label: 'A' }] }] },
    });
    lc.interactions.respond('q1', response);
    await bc.getCursor('s1');

    expect(envelopes.find((e) => e.type === 'event.question.answered')).toMatchObject({
      type: 'event.question.answered',
      payload: { question_id: 'q1', answers },
    });
    expect(envelopes.some((e) => e.type === 'event.question.dismissed')).toBe(false);
  });

  it('carries the requesting agent onto resolved interaction events', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    lc.addAgent('sub-1');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'q-sub',
      kind: 'question',
      payload: {
        toolCallId: 'call_q',
        questions: [{ question: 'Pick', options: [{ label: 'A' }] }],
      },
      origin: { agentId: 'sub-1' },
    });
    await bc.getCursor('s1');
    expect(
      envelopes.find((e) => e.type === 'event.question.requested')?.payload,
    ).toMatchObject({ agentId: 'sub-1', question_id: 'q-sub' });

    lc.interactions.respond('q-sub', { answers: { q_0: 'opt_0_0' } });
    await bc.getCursor('s1');
    expect(
      envelopes.find((e) => e.type === 'event.question.answered')?.payload,
    ).toMatchObject({ agentId: 'sub-1', question_id: 'q-sub' });
  });

  it('broadcasts approval requested / resolved as durable v1 events', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'a1',
      kind: 'approval',
      payload: {
        toolCallId: 'call_9',
        toolName: 'Bash',
        action: 'run',
        display: { kind: 'command', command: 'ls' },
      },
      origin: { turnId: 3 },
    });
    await bc.getCursor('s1');

    expect(envelopes).toHaveLength(2);
    expect(envelopes[0]).toMatchObject({
      type: 'event.approval.requested',
      seq: 1,
      session_id: 's1',
      payload: {
        approval_id: 'a1',
        session_id: 's1',
        turn_id: 3,
        tool_call_id: 'call_9',
        tool_name: 'Bash',
        action: 'run',
        tool_input_display: { kind: 'command', command: 'ls' },
      },
    });
    expect(envelopes[0]!.volatile).toBeUndefined();
    expect(envelopes[1]).toMatchObject({
      type: 'event.session.work_changed',
      seq: 2,
      payload: {
        pending_interaction: 'approval',
        attention_cursor: { epoch: envelopes[0]!.epoch, seq: 1 },
      },
    });

    lc.interactions.respond('a1', { decision: 'approved', scope: 'session' });
    await bc.getCursor('s1');

    expect(envelopes).toHaveLength(4);
    expect(envelopes[2]).toMatchObject({
      type: 'event.approval.resolved',
      seq: 3,
      session_id: 's1',
      payload: {
        approval_id: 'a1',
        decision: 'approved',
        scope: 'session',
      },
    });
    expect((envelopes[2]!.payload as { resolved_at?: string }).resolved_at).toBeTypeOf('string');
    expect(envelopes[3]).toMatchObject({
      type: 'event.session.work_changed',
      seq: 4,
      payload: {
        pending_interaction: 'none',
        attention_cursor: { epoch: envelopes[2]!.epoch, seq: 3 },
      },
    });
  });

  it('preserves a rejected approval payload on the resolved event', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'a-rejected',
      kind: 'approval',
      payload: {
        toolCallId: 'call_rejected',
        toolName: 'Bash',
        action: 'run',
        display: { kind: 'command', command: 'exit 1' },
      },
    });
    lc.interactions.respond('a-rejected', {
      decision: 'rejected',
      feedback: '',
      selectedLabel: 'Reject',
    });
    await bc.getCursor('s1');

    expect(envelopes.find((e) => e.type === 'event.approval.resolved')).toMatchObject({
      payload: {
        approval_id: 'a-rejected',
        decision: 'rejected',
        feedback: '',
        selected_label: 'Reject',
      },
    });
  });

  it('broadcasts turn-ended approval cancellation with a canonical cancelled decision', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    lc.interactions.enqueue({
      id: 'a-cancelled',
      kind: 'approval',
      payload: {
        toolCallId: 'call_cancelled',
        toolName: 'Bash',
        action: 'run',
        display: { kind: 'command', command: 'sleep 10' },
      },
      origin: { turnId: 7 },
    });
    lc.interactions.cancelPendingForTurn(7);
    await bc.getCursor('s1');

    const resolved = envelopes.find((e) => e.type === 'event.approval.resolved');
    expect(resolved).toMatchObject({
      type: 'event.approval.resolved',
      payload: { approval_id: 'a-cancelled', decision: 'cancelled' },
    });
    expect(Object.hasOwn(resolved!.payload as object, 'decision')).toBe(true);
  });

  it('fans event.session.work_changed out to every connection, bypassing agent filters', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    sessions.set('s2', new FakeLifecycle());

    const s1View = collectingTarget();
    const s2View = collectingTarget();
    await bc.subscribe('s1', s1View.target, new Set(['agent-0']));
    await bc.subscribe('s2', s2View.target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    await bc.getCursor('s1');

    for (const view of [s1View, s2View]) {
      expect(view.envelopes.map((e) => e.type)).toEqual([
        'event.session.work_changed',
        'event.session.work_changed',
      ]);
      expect(view.envelopes.every((e) => e.session_id === 's1')).toBe(true);
      expect(view.envelopes.map((e) => e.payload)).toMatchObject([
        { busy: true, last_turn_reason: undefined },
        { busy: false, last_turn_reason: 'completed' },
      ]);
    }
    expect(s1View.envelopes.some((e) => e.type === 'turn.started')).toBe(false);
  });

  it('does not re-announce interactions already pending at activation, but still broadcasts their resolution', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);
    lc.interactions.enqueue({
      id: 'q0',
      kind: 'question',
      payload: { questions: [{ question: 'Early', options: [{ label: 'A' }] }] },
    });

    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);
    await bc.getCursor('s1');
    expect(envelopes).toHaveLength(0);

    lc.interactions.respond('q0', { answers: { q_0: 'opt_0_0' } });
    await bc.getCursor('s1');
    expect(envelopes.map((e) => e.type)).toEqual([
      'event.question.answered',
      'event.session.work_changed',
    ]);
    expect(envelopes[0]!.payload).toMatchObject({ question_id: 'q0' });
    expect(envelopes[1]!.payload).toMatchObject({ pending_interaction: 'none' });
  });

  it('fans out the legacy background.task.* alias alongside native task.* for v1 clients', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    const info = { taskId: 't1', status: 'running', description: 'ls' };
    main.bus.emit(agentEvent('task.started', { info }));
    main.bus.emit(agentEvent('task.terminated', { info: { ...info, status: 'completed' } }));
    await bc.getCursor('s1');

    expect(envelopes.map((e) => e.type)).toEqual([
      'task.started',
      'background.task.started',
      'task.terminated',
      'background.task.terminated',
    ]);
    expect(envelopes[1]!.payload).toMatchObject({
      type: 'background.task.started',
      info,
      agentId: 'main',
      sessionId: 's1',
    });
    expect(envelopes[3]!.payload).toMatchObject({
      type: 'background.task.terminated',
      agentId: 'main',
      sessionId: 's1',
    });
    expect(envelopes.every((e) => e.volatile === undefined)).toBe(true);
    expect(envelopes.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it('delivers only the allowlisted agent events on live fan-out', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const sub = lc.addAgent('agent-0');
    sessions.set('s1', lc);

    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target, new Set(['main']));

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    await bc.getCursor('s1');
    main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
    await bc.getCursor('s1');
    sub.bus.emit(agentEvent('turn.ended', { turnId: 1 }));
    await bc.getCursor('s1');

    const agentEnvs = envelopes.filter((e) => e.type === 'turn.started' || e.type === 'turn.ended');
    expect(agentEnvs).toHaveLength(2);
    expect(
      agentEnvs.every((e) => (e.payload as { agentId: string }).agentId === 'main'),
    ).toBe(true);
    const workChanged = envelopes.filter((e) => e.type === 'event.session.work_changed');
    expect(workChanged).toHaveLength(2);
  });

  it('delivers every agent event when no filter is set', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const sub = lc.addAgent('agent-0');
    sessions.set('s1', lc);

    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.ended', { turnId: 1 }));
    sub.bus.emit(agentEvent('turn.ended', { turnId: 1 }));
    await bc.getCursor('s1');

    const agentIds = envelopes
      .filter((e) => e.type === 'turn.ended')
      .map((e) => (e.payload as { agentId: string }).agentId);
    expect(agentIds).toEqual(['main', 'agent-0']);
  });

  it('bypasses the agent filter for global events', async () => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    sessions.set('s1', lc);

    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target, new Set(['agent-0']));

    eventBus.emit({
      type: 'session.meta.updated',
      payload: {
        agentId: 'main',
        sessionId: 's1',
        title: '测试',
        patch: { title: '测试' },
      },
    });

    await vi.waitFor(() => expect(envelopes).toHaveLength(1));
    expect(envelopes[0]!.type).toBe('session.meta.updated');
    expect(envelopes[0]!.volatile).toBe(true);
    expect(envelopes[0]!.seq).toBe(0);
    expect(await bc.getCursor('s1')).toMatchObject({ seq: 0 });
  });

  it.each(['question', 'approval'] as const)('delivers session %s interactions past agent filters live and on replay', async (kind) => {
    const lc = new FakeLifecycle();
    lc.addAgent('main');
    const sub = lc.addAgent('sub-1');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();
    const filter = new Set(['main']);
    await bc.close();
    bc = new SessionEventBroadcaster({ eventsDir: dir, core: makeCore(sessions, eventBus), maxBufferSize: 20 });
    await bc.subscribe('s1', target, filter);

    lc.interactions.enqueue({
      id: 'interaction-sub', kind,
      payload: kind === 'question'
        ? { questions: [{ question: 'Pick', options: [{ label: 'A' }] }] }
        : { toolCallId: 'call-sub', toolName: 'Bash', action: 'run' },
      origin: { agentId: 'sub-1' },
    });
    await bc.getCursor('s1');
    lc.interactions.respond('interaction-sub', kind === 'question'
      ? { answers: { q_0: 'opt_0_0' } } : { decision: 'allow' });
    sub.bus.emit(agentEvent('turn.ended', { turnId: 1 }));
    await bc.getCursor('s1');

    const expected = [`event.${kind}.requested`, `event.${kind}.${kind === 'question' ? 'answered' : 'resolved'}`];
    const live = envelopes.filter((event) => expected.includes(event.type));
    expect(live.map((event) => event.type)).toEqual(expected);
    expect(live.every((event) => (event.payload as { agentId: string }).agentId === 'sub-1')).toBe(true);
    expect(envelopes.some((event) => event.type === 'turn.ended')).toBe(false);
    const replay = await bc.getBufferedSince('s1', { seq: 0 }, filter);
    expect(replay.resyncRequired).toBe(false);
    expect(replay.events.filter((event) => expected.includes(event.envelope.type)).map((event) => event.envelope)).toEqual(live);
    expect(replay.events.some((event) => event.envelope.type === 'turn.ended')).toBe(false);
  });

  it('replays only the allowlisted agent events while keeping the global sequence', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    const sub = lc.addAgent('agent-0');
    sessions.set('s1', lc);

    const dir2 = await mkdtemp(join(tmpdir(), 'kimi-broadcaster-test-'));
    const bc2 = new SessionEventBroadcaster({
      eventsDir: dir2,
      core: makeCore(sessions, eventBus),
      maxBufferSize: 20,
    });
    try {
      const warm = collectingTarget();
      await bc2.subscribe('s1', warm.target);
      main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
      await bc2.getCursor('s1');
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      await bc2.getCursor('s1');
      sub.bus.emit(agentEvent('turn.started', { turnId: 1 }));
      await bc2.getCursor('s1');
      sub.bus.emit(agentEvent('turn.ended', { turnId: 1 }));
      await bc2.getCursor('s1');
      main.bus.emit(agentEvent('turn.started', { turnId: 2 }));
      await bc2.getCursor('s1');
      main.bus.emit(agentEvent('turn.ended', { turnId: 2, reason: 'completed' }));
      await bc2.getCursor('s1');

      const result = await bc2.getBufferedSince('s1', { seq: 0 }, new Set(['main']));
      expect(result.resyncRequired).toBe(false);
      expect(result.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 6, 8, 9, 10, 11, 12]);
      expect(
        result.events.every((e) => (e.envelope.payload as { agentId: string }).agentId === 'main'),
      ).toBe(true);
    } finally {
      await bc2.close();
      await rm(dir2, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('fans each agent event out once when session activation calls race', async () => {
    const lc = new FakeLifecycle();
    const main = lc.addAgent('main');
    sessions.set('s1', lc);
    const { target, envelopes } = collectingTarget();

    await Promise.all([
      bc.subscribe('s1', target),
      bc.getSnapshotState('s1'),
      bc.getBufferedSince('s1', { seq: 0 }),
      bc.getCursor('s1'),
      bc.getSnapshotState('s1'),
    ]);
    await bc.subscribe('s1', target);

    main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
    main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'abc' }));
    await bc.getCursor('s1');

    expect(
      envelopes
        .filter((envelope) => envelope.type === 'assistant.delta')
        .map((envelope) => ({
          offset: envelope.offset,
          delta: (envelope.payload as { delta: string }).delta,
        })),
    ).toEqual([{ offset: 0, delta: 'abc' }]);
  });

  it.each(['succeeded', 'failed', 'cancelled'] as const)('session loading timing retains acquisition %s before attachment', async (outcome) => {
    const lifecycle = new FakeLifecycle();
    lifecycle.addAgent('main');
    sessions.set('s1', lifecycle);
    let release!: () => void;
    let enter!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const dispose = vi.fn();
    const logger = { warn: vi.fn() };
    const core = makeCore(sessions, eventBus, {}, lifecycleEvents, async (sessionId, _reason, getHandle) => {
      enter();
      await blocked;
      if (outcome === 'failed') throw new Error('private-source-content');
      return { handle: getHandle(sessionId)!, dispose };
    });
    bc = new SessionEventBroadcaster({ eventsDir: dir, core, logger });
    await bc.getCursor('s1');
    const frames: unknown[] = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const connection = new SessionViewHttpConnection(bc, (frame) => { frames.push(frame); finish(); }, finish, { core, logger });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      connection.receive({ type: 'view_attach', id: 'timed-view', sessionId: 's1', data: { generation: 17,
        input: { sessionCursor: { seq: 0 }, transcriptGrades: { '*': 'off' } } } });
      await entered;
      if (outcome === 'cancelled') connection.receive({ type: 'view_detach', id: 'timed-view' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'subscription_acquire', outcome: 'pending',
        signalAborted: outcome === 'cancelled', sessionId: 's1', generation: 17, viewId: 'timed-view', durationMs: 1_000 }), 'session view phase');
      expect(frames).toEqual([]);
      expect(dispose).not.toHaveBeenCalled();
      expect(logger.warn.mock.calls.some(([record]) => record.stage === 'subscription_acquire' &&
        ['succeeded', 'failed', 'cancelled'].includes(record.outcome))).toBe(false);
      release();
      if (outcome !== 'cancelled') await finished;
      else await vi.advanceTimersByTimeAsync(0);
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'subscription_acquire',
        outcome: outcome === 'cancelled' ? 'succeeded' : outcome, signalAborted: outcome === 'cancelled',
        sessionId: 's1', generation: 17, viewId: 'timed-view', durationMs: 1_000 }), 'session view phase');
      if (outcome === 'cancelled') {
        expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'subscription_acquire', outcome: 'abort_requested', durationMs: 0 }), 'session view phase');
        expect(frames).toEqual([]);
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private-source-content');
    } finally {
      release();
      connection.dispose();
      vi.useRealTimers();
      await bc.getCursor('s1');
    }
    if (outcome !== 'failed') expect(dispose).toHaveBeenCalledOnce();
  });

  it('dispatches live events and captures their state while another snapshot awaits catalogs', async () => {
    const lifecycle = new FakeLifecycle();
    const main = lifecycle.addAgent('main');
    sessions.set('s1', lifecycle);
    const { target, envelopes } = collectingTarget();
    await bc.subscribe('s1', target);
    const boundary = await bc.getCursor('s1');
    let release!: () => void;
    let enter!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const first = bc.getSnapshotState('s1', { captureMessages: false, capture: async () => { enter(); await blocked; return 'catalog'; } });
    let current: Awaited<ReturnType<typeof bc.getSnapshotState>> | undefined;
    try {
      await entered;
      main.bus.emit(agentEvent('turn.started', { turnId: 12 }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 12, delta: 'live during capture' }));
      void bc.getSnapshotState('s1', { captureMessages: false }).then((value) => { current = value; });
      await vi.waitFor(() => {
        expect(envelopes.some((envelope) => envelope.type === 'assistant.delta')).toBe(true);
        expect(current?.inFlightTurn?.assistant_text).toBe('live during capture');
      }, { timeout: 300 });
    } finally { release(); }
    const frozen = await first;
    expect(frozen.seq).toBe(boundary.seq);
    expect(frozen.inFlightTurn).toBeNull();
    expect(frozen.captured).toBe('catalog');
    expect(current!.seq).toBeGreaterThan(frozen.seq);
  });

  it('session loading timing separates a snapshot capture from the next request queue', async () => {
    const lifecycle = new FakeLifecycle();
    lifecycle.addAgent('main');
    sessions.set('s1', lifecycle);
    const logger = { warn: vi.fn() };
    bc = new SessionEventBroadcaster({ eventsDir: dir, core: makeCore(sessions, eventBus), logger });
    const cursor = await bc.getCursor('s1');
    let release!: () => void;
    let enter!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const cancelled = new AbortController();
    const diagnostics = channel('kiki.session-view.timing');
    const records: Array<Record<string, unknown>> = [];
    const collect = (record: unknown): void => { records.push(record as Record<string, unknown>); };
    diagnostics.subscribe(collect);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const first = bc.getSnapshotState('s1', { captureMessages: false,
      timing: { signal: cancelled.signal, requestId: 'first-snapshot' },
      capture: async () => { enter(); await blocked; return 'captured'; } });
    try {
      await entered;
      const second = bc.getSnapshotState('s1', { captureMessages: false, timing: { requestId: 'second-snapshot' } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'snapshot_capture', outcome: 'pending',
        requestId: 'first-snapshot', durationMs: 1_000 }), 'session view phase');
      expect(logger.warn.mock.calls.some(([record]) => record.stage === 'snapshot_queue' &&
        record.requestId === 'second-snapshot' && record.outcome === 'pending')).toBe(false);
      cancelled.abort();
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'snapshot_capture', outcome: 'abort_requested',
        requestId: 'first-snapshot', durationMs: 1_000 }), 'session view phase');
      expect(logger.warn.mock.calls.some(([record]) => record.stage === 'snapshot_capture' && record.outcome === 'cancelled')).toBe(false);
      release();
      const [captured, queued] = await Promise.all([first, second]);
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'snapshot_capture', outcome: 'succeeded',
        signalAborted: true, requestId: 'first-snapshot', durationMs: 1_000 }), 'session view phase');
      expect(captured.captured).toBe('captured');
      expect(captured.seq).toBe(cursor.seq);
      expect(queued.seq).toBe(cursor.seq);
      expect(records).toContainEqual(expect.objectContaining({ stage: 'snapshot_queue', outcome: 'succeeded',
        requestId: 'second-snapshot', durationMs: 0 }));
      expect(logger.warn.mock.calls.some(([record]) => record.stage === 'snapshot_queue' &&
        record.requestId === 'second-snapshot' && record.durationMs >= 1_000)).toBe(false);
    } finally {
      release();
      await first;
      diagnostics.unsubscribe(collect);
      vi.useRealTimers();
    }
  });

  describe('transcript streaming', () => {
    it.each((['succeeded', 'failed', 'cancelled'] as const).map((outcome) => ({ stage: 'agent_backfill' as const, outcome })))(
      'session loading timing retains $stage / $outcome through the production seed path', async ({ stage, outcome }) => {
        const lifecycle = new FakeLifecycle();
        lifecycle.addAgent('main');
        sessions.set('s1', lifecycle);
        const core = makeCore(sessions, eventBus);
        const service = new TranscriptService({ homeDir: dir, core });
        service.forSessionLive('s1');
        await service.whenReady('s1');
        const logger = { warn: vi.fn() };
        bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service, logger });
        await bc.getCursor('s1');
        let release!: () => void;
        let enter!: () => void;
        const blocked = new Promise<void>((resolve) => { release = resolve; });
        const entered = new Promise<void>((resolve) => { enter = resolve; });
        const gate = async (): Promise<void> => {
          enter();
          await blocked;
          if (outcome === 'failed' || outcome === 'cancelled') throw new Error('private-source-content');
        };
        const original = service.ensureAgentHistory.bind(service);
        vi.spyOn(service, 'ensureAgentHistory').mockImplementation(async (...args) => { await gate(); return original(...args); });
        const diagnostics = channel('kiki.session-view.timing');
        const records: Array<Record<string, unknown>> = [];
        const collect = (record: unknown): void => { records.push(record as Record<string, unknown>); };
        diagnostics.subscribe(collect);
        let finish!: () => void;
        const finished = new Promise<void>((resolve) => { finish = resolve; });
        const frames: Array<Record<string, unknown>> = [];
        const errors = vi.fn(() => finish());
        const connection = new SessionViewHttpConnection(bc, (frame) => {
          const data = frame.data as Record<string, unknown>;
          frames.push(data);
          if (data['type'] === 'ready') finish();
        }, errors, { core, service, logger });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        const addListener = vi.spyOn(AbortSignal.prototype, 'addEventListener');
        const removeListener = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
        try {
          connection.receive({ type: 'view_attach', id: 'timed-main', sessionId: 's1', data: { generation: 23,
            transcript_coverage_version: 2,
            input: { sessionCursor: { seq: 0 }, transcriptGrades: { '*': 'off', main: 'delta' } } } });
          await entered;
          const identity = { stage, sessionId: 's1', agentId: 'main', generation: 23, transcriptGeneration: 1, viewId: 'timed-main' };
          if (outcome === 'cancelled') {
            connection.receive({ type: 'view_detach', id: 'timed-main' });
            expect(records).toContainEqual(expect.objectContaining({ ...identity, outcome: 'abort_requested', durationMs: 0 }));
          }
          await vi.advanceTimersByTimeAsync(1_000);
          expect(records).toContainEqual(expect.objectContaining({ ...identity, outcome: 'pending',
            signalAborted: outcome === 'cancelled', durationMs: 1_000 }));
          expect(records.some((record) => record['stage'] === stage &&
            ['succeeded', 'failed', 'cancelled'].includes(String(record['outcome'])))).toBe(false);
          expect(frames).toEqual([]);
          release();
          if (outcome !== 'cancelled') await finished;
          else await vi.advanceTimersByTimeAsync(0);
          const actualOutcome = outcome === 'cancelled' ? 'failed' : outcome;
          expect(records).toContainEqual(expect.objectContaining({ ...identity, outcome: actualOutcome,
            signalAborted: outcome === 'cancelled', durationMs: 1_000 }));
          expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ ...identity, outcome: actualOutcome }), 'session view phase');
          if (outcome === 'succeeded') {
            expect(records).toContainEqual(expect.objectContaining({ stage: 'first_detail_reset', generation: 23, durationMs: 1_000 }));
            expect(frames.map((frame) => frame['type'])).toEqual(['transcript', 'ready']);
            expect(errors).not.toHaveBeenCalled();
          } else {
            expect(records.some((record) => record['stage'] === 'first_detail_reset')).toBe(false);
            expect(frames).toEqual([]);
          }
          expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private-source-content');
          expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private-abort-content');
          const terminal = records.filter((record) => record['stage'] === stage &&
            ['succeeded', 'failed', 'cancelled'].includes(String(record['outcome'])));
          expect(terminal).toHaveLength(1);
          expect(vi.getTimerCount()).toBe(0);
          const listeners = addListener.mock.calls.filter(([event, listener]) => event === 'abort' &&
            typeof listener === 'function' && listener.name === 'onAbort');
          expect(listeners.length).toBeGreaterThan(0);
          for (const [, listener] of listeners) {
            expect(removeListener.mock.calls.some(([event, removed]) => event === 'abort' && removed === listener)).toBe(true);
          }
          const count = records.length;
          await vi.advanceTimersByTimeAsync(2_000);
          expect(records).toHaveLength(count);
        } finally {
          release();
          connection.dispose();
          addListener.mockRestore();
          removeListener.mockRestore();
          vi.useRealTimers();
          diagnostics.unsubscribe(collect);
        }
      });

    it('seeds a resident transcript without waiting for full-session readiness or live coverage', async () => {
      const lifecycle = new FakeLifecycle();
      lifecycle.addAgent('main');
      sessions.set('s1', lifecycle);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const resident = service.forSessionLive('s1')!.getAgent('main')!;
      const whenReady = vi.spyOn(service, 'whenReady').mockImplementation(() => new Promise<void>(() => {}));
      const verify = vi.spyOn(service, 'verifyTranscriptLiveCoverage').mockImplementation(() => new Promise<boolean>(() => {}));
      const ensure = vi.spyOn(service, 'ensureAgentHistory').mockResolvedValue(resident);
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      await bc.getCursor('s1');
      const frames: Array<Record<string, unknown>> = [];
      const errors = vi.fn();
      const connection = new SessionViewHttpConnection(bc, (frame) => {
        frames.push(frame.data as Record<string, unknown>);
      }, errors, { core, service });
      try {
        connection.receive({ type: 'view_attach', id: 'resident-view', sessionId: 's1', data: { generation: 31,
          transcript_coverage_version: 2,
          input: { sessionCursor: { seq: 0 }, transcriptGrades: { main: 'delta' } } } });
        await vi.waitFor(() => expect(frames.some((frame) => frame['type'] === 'ready')).toBe(true));
        expect(frames).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'transcript', event: expect.objectContaining({ type: 'transcript.reset' }) }),
          expect.objectContaining({ type: 'ready' }),
        ]));
        expect(errors).not.toHaveBeenCalled();
        expect(whenReady).not.toHaveBeenCalled();
        expect(verify).not.toHaveBeenCalled();
        expect(ensure).toHaveBeenCalledWith('s1', 'main', {
          tailFirst: true,
          signal: expect.any(AbortSignal),
        });
      } finally {
        connection.dispose();
        service.dispose();
      }
    });

    function makeBroadcasterWithTranscript(
      metaAgents?: Record<string, { type?: string; parentAgentId?: string }>,
    ): SessionEventBroadcaster {
      const core = makeCore(sessions, eventBus, metaAgents);
      return new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 3,
        transcriptService: new TranscriptService({ homeDir: dir, core }),
      });
    }

    function transcriptEnvelopes(envelopes: readonly EventEnvelope[]): EventEnvelope[] {
      return envelopes.filter(
        (e) => e.type === 'transcript.reset' || e.type === 'transcript.ops',
      );
    }

    interface OpsPayload {
      agent_id: string;
      ops: Array<{ op: string }>;
    }

    it('keeps observable transcript state records out of the generic journal and broadcast', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      const before = await bc.getCursor('s1');
      main.bus.emit(
        agentEvent('turn.prompt', {
          turnId: 0,
          promptId: 'prompt-1',
          input: [{ type: 'text', text: 'hello' }],
          origin: { kind: 'user' },
          time: 1_000,
        }),
      );
      main.bus.emit(agentEvent('turn.steer', { turnId: 0, input: [], origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('full_compaction.begin', { source: 'auto', time: 1_500 }));
      main.bus.emit(agentEvent('context.apply_compaction', { id: 'compact-1', time: 2_000 }));
      main.bus.emit(agentEvent('full_compaction.complete', { time: 2_001 }));
      main.bus.emit(agentEvent('full_compaction.cancel', { reason: 'cancelled', time: 2_002 }));
      main.bus.emit(agentEvent('context.undo', { count: 1, time: 3_000 }));
      main.bus.emit(agentEvent('context.clear', { time: 4_000 }));

      await vi.waitFor(() =>
        expect(transcriptEnvelopes(view.envelopes).some((event) => event.type === 'transcript.ops')).toBe(true),
      );
      const after = await bc.getCursor('s1');
      expect(after).toEqual(before);
      expect(
        view.envelopes.filter((event) =>
          [
            'turn.prompt',
            'turn.steer',
            'full_compaction.begin',
            'full_compaction.cancel',
            'full_compaction.complete',
            'context.apply_compaction',
            'context.undo',
            'context.clear',
          ].includes(event.type),
        ),
      ).toEqual([]);
      const transcriptOps = transcriptEnvelopes(view.envelopes)
        .filter((event) => event.type === 'transcript.ops')
        .flatMap((event) => (event.payload as OpsPayload).ops.map((operation) => operation.op));
      expect(transcriptOps).toContain('turn.upsert');
      expect(transcriptOps).toContain('marker.upsert');
      expect(transcriptOps).toContain('items.remove');
    });

    it('sends transcript.reset on first subscription, then fans ops out filtered per grade', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const deltaView = collectingTarget();
      const blockView = collectingTarget();
      const turnView = collectingTarget();
      const plainView = collectingTarget();
      await bc.subscribe('s1', deltaView.target, undefined, { '*': 'delta' });
      await bc.subscribe('s1', blockView.target, undefined, { '*': 'block' });
      await bc.subscribe('s1', turnView.target, undefined, { '*': 'turn' });
      await bc.subscribe('s1', plainView.target);

      for (const view of [deltaView, blockView, turnView]) {
        const resets = transcriptEnvelopes(view.envelopes);
        expect(resets).toHaveLength(1);
        expect(resets[0]).toMatchObject({
          type: 'transcript.reset',
          volatile: true,
          session_id: 's1',
          payload: {
            agent_id: 'main',
            coverage: { kind: 'unknown', hasMoreOlder: true },
            snapshot: { items: [] },
          },
        });
        expect(view.deliveries).toEqual(['subscription']);
      }
      expect(transcriptEnvelopes(plainView.envelopes)).toHaveLength(0);

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      for (const view of [deltaView, blockView, turnView]) {
        const batches = transcriptEnvelopes(view.envelopes).slice(-2);
        for (const ops of batches) {
          expect(ops.type).toBe('transcript.ops');
          expect(ops.volatile).toBe(true);
        }
        expect(batches.map((ops) => (ops.payload as OpsPayload).ops.map((o) => o.op))).toEqual([
          ['turn.upsert'],
          ['meta.merge'],
        ]);
      }
      expect(transcriptEnvelopes(plainView.envelopes)).toHaveLength(0);

      const turnBatchesBefore = transcriptEnvelopes(turnView.envelopes).length;
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'Hi' }));
      const deltaOps = transcriptEnvelopes(deltaView.envelopes).at(-1)!.payload as OpsPayload;
      expect(deltaOps.ops.map((o) => o.op)).toEqual(['frame.upsert', 'append']);
      const blockOps = transcriptEnvelopes(blockView.envelopes).at(-1)!.payload as OpsPayload;
      expect(blockOps.ops.map((o) => o.op)).toEqual(['frame.upsert']);
      expect(transcriptEnvelopes(turnView.envelopes)).toHaveLength(turnBatchesBefore);

      main.bus.emit(agentEvent('turn.step.completed', { turnId: 1, step: 1 }));
      const flushed = transcriptEnvelopes(blockView.envelopes).at(-1)!.payload as OpsPayload;
      expect(flushed.ops).toEqual([
        expect.objectContaining({
          op: 'frame.upsert',
          frame: expect.objectContaining({ kind: 'text', text: 'Hi' }),
        }),
        expect.objectContaining({ op: 'step.upsert' }),
      ]);
      expect(transcriptEnvelopes(deltaView.envelopes).every((e) => e.volatile === true)).toBe(true);
    });

    it('coalesces 128 long-text deltas past 16,384 offset with CJK, frame switch, dual grades, and catch-up cursor continuity', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const transcriptService = new TranscriptService({ homeDir: dir, core });
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 1000,
        transcriptService,
        transcriptPreviewCoalesceMs: 20,
      });

      const deltaView = collectingTarget();
      const blockView = collectingTarget();
      await bc.subscribe('s1', deltaView.target, undefined, { '*': 'delta' });
      await bc.subscribe('s1', blockView.target, undefined, { '*': 'block' });

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      const prefix = 'a'.repeat(16_384);
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: prefix }));
      bc.flushPendingTranscriptOps('s1');

      const beforeCount = deltaView.envelopes.length;
      const beforeBlockCount = blockView.envelopes.length;
      const beforeCursor = transcriptService.getTranscriptCursor('s1', 'main');

      const chunks = Array.from({ length: 128 }, (_, index) => (index % 2 === 0 ? 'a'.repeat(16) : '中'.repeat(14) + '😀'));
      for (const chunk of chunks) {
        main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: chunk }));
      }
      bc.flushPendingTranscriptOps('s1');

      const burstEnvelopes = transcriptEnvelopes(deltaView.envelopes.slice(beforeCount))
        .filter((e) => e.type === 'transcript.ops');
      const burstOps = burstEnvelopes.flatMap((e) => (e.payload as OpsPayload).ops);
      const frameUpserts = burstOps.filter((op) => op.op === 'frame.upsert');
      const burstBytes = burstOps.reduce((sum, op) => sum + Buffer.byteLength(JSON.stringify(op)), 0);

      expect(frameUpserts.length).toBeLessThanOrEqual(2);
      expect(burstBytes).toBeLessThan(64 * 1024);
      expect(transcriptEnvelopes(blockView.envelopes.slice(beforeBlockCount))).toHaveLength(0);

      const lastBurstPayload = burstEnvelopes.at(-1)!.payload as OpsPayload & {
        cursor: { epoch: string; seq: number };
        through_seq: number;
      };
      const afterBurstCursor = transcriptService.getTranscriptCursor('s1', 'main');
      expect(lastBurstPayload.through_seq).toBe(afterBurstCursor.seq);
      expect(lastBurstPayload.cursor.epoch).toBe(afterBurstCursor.epoch);

      const rawCatchup = transcriptService.getOpsSince('s1', 'main', beforeCursor);
      expect(rawCatchup?.complete).toBe(true);
      expect(rawCatchup?.batches.length).toBe(128);
      expect(rawCatchup?.batches.every((batch) => batch.ops.every((op) => op.op === 'append'))).toBe(true);

      const restCatchup = (await readSessionViewTranscriptCatchUp(transcriptService, 's1', {
        agentId: 'main',
        since: beforeCursor,
        grade: 'delta',
      }))!;
      expect(restCatchup.complete).toBe(true);
      expect(restCatchup.through_seq).toBe(afterBurstCursor.seq);
      expect(restCatchup.batches.length).toBeLessThanOrEqual(2);

      const catchupView = collectingTarget();
      await bc.subscribe('s1', catchupView.target, undefined, { main: 'delta' });
      catchupView.envelopes.length = 0;
      await bc.subscribe(
        's1',
        catchupView.target,
        undefined,
        { main: 'delta' },
        { transcriptSince: { main: beforeCursor } },
      );
      const reconnectOps = transcriptEnvelopes(catchupView.envelopes).filter((e) => e.type === 'transcript.ops');
      expect(transcriptEnvelopes(catchupView.envelopes).some((e) => e.type === 'transcript.reset')).toBe(false);
      expect(reconnectOps.length).toBeGreaterThan(0);
      expect(reconnectOps.length).toBeLessThanOrEqual(2);
      const reconnectLast = reconnectOps.at(-1)!.payload as OpsPayload & {
        cursor: { epoch: string; seq: number };
        through_seq: number;
      };
      expect(reconnectLast.through_seq).toBe(afterBurstCursor.seq);
      expect(reconnectLast.cursor.epoch).toBe(afterBurstCursor.epoch);
      bc.unsubscribe('s1', catchupView.target);

      main.bus.emit(agentEvent('thinking.delta', { turnId: 1, delta: 't'.repeat(16_384) }));
      for (let index = 0; index < 32; index += 1) {
        main.bus.emit(agentEvent('thinking.delta', { turnId: 1, delta: '思'.repeat(8) }));
      }
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, partId: 'second-frame', delta: 'switch-frame' }));
      main.bus.emit(agentEvent('turn.step.completed', { turnId: 1, step: 1 }));

      const deltaReplay = new AgentTranscript('main');
      let expectedSeq = 0;
      let expectedEpoch: string | undefined;
      for (const envelope of transcriptEnvelopes(deltaView.envelopes)) {
        if (envelope.type === 'transcript.reset') {
          const payload = envelope.payload as {
            snapshot: Parameters<AgentTranscript['apply']>[0][number] extends infer _ ? unknown : never;
            cursor: { epoch: string; seq: number };
          };
          deltaReplay.apply([{ op: 'reset', agentId: 'main', snapshot: payload.snapshot as never }]);
          expectedEpoch = payload.cursor.epoch;
          expectedSeq = payload.cursor.seq;
        } else if (envelope.type === 'transcript.ops') {
          const payload = envelope.payload as {
            ops: readonly TranscriptOperation[];
            cursor: { epoch: string; seq: number };
            through_seq: number;
          };
          expect(payload.cursor.epoch).toBe(expectedEpoch);
          expect(payload.cursor.seq).toBeGreaterThan(expectedSeq);
          expect(payload.cursor.seq).toBeLessThanOrEqual(payload.through_seq);
          const applied = deltaReplay.apply(payload.ops);
          expect(applied.gap).toBeUndefined();
          expectedSeq = payload.through_seq;
        }
      }
      expect(expectedSeq).toBe(transcriptService.getTranscriptCursor('s1', 'main').seq);

      const canonical = transcriptService.forSessionLive('s1')!.getAgent('main')!;
      const canonicalFirstFrame = canonical.getTurn('t1')!.steps[0]!.frames[0]!;
      let hydratedFirstFrame = deltaReplay.getTurn('t1')!.steps[0]!.frames[0]!;
      while (hydratedFirstFrame.contentRefs?.length) {
        hydratedFirstFrame = applyContentSegment(
          hydratedFirstFrame,
          readContentSegment(canonicalFirstFrame, hydratedFirstFrame.contentRefs[0]!),
        );
      }
      const expectedFirstText = prefix + chunks.join('');
      expect(canonicalFirstFrame.kind === 'text' ? canonicalFirstFrame.text : '').toBe(expectedFirstText);
      expect(hydratedFirstFrame.kind === 'text' ? hydratedFirstFrame.text : '').toBe(expectedFirstText);

      const switchedFrame = deltaReplay.getTurn('t1')!.steps[0]!.frames.find((frame) => frame.frameId === 'second-frame');
      expect(switchedFrame?.kind === 'text' ? switchedFrame.text : '').toBe('switch-frame');

      const blockFinalOps = transcriptEnvelopes(blockView.envelopes).at(-1)!.payload as OpsPayload;
      expect(blockFinalOps.ops.some((op) => op.op === 'step.upsert')).toBe(true);
    });

    it('delivers coalesced running tool frame updates to block-only and mixed block/delta broadcaster subscribers', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const transcriptService = new TranscriptService({ homeDir: dir, core });
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        transcriptService,
        transcriptPreviewCoalesceMs: 15,
      });

      const blockView = collectingTarget();
      const deltaView = collectingTarget();
      await bc.subscribe('s1', blockView.target, undefined, { main: 'block' });

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('tool.call.started', { turnId: 1, toolCallId: 'call-1', name: 'Bash', args: { cmd: 'x'.repeat(1200) } }));
      bc.flushPendingTranscriptOps('s1');
      const beforeBlock = transcriptEnvelopes(blockView.envelopes).filter((e) => e.type === 'transcript.ops').length;

      main.bus.emit(agentEvent('tool.progress', { toolCallId: 'call-1', update: { kind: 'status', text: 'step 1' } }));
      main.bus.emit(agentEvent('tool.progress', { toolCallId: 'call-1', update: { kind: 'status', text: 'step 2' } }));
      await new Promise((resolve) => setTimeout(resolve, 40));

      const blockProgressOps = transcriptEnvelopes(blockView.envelopes).filter((e) => e.type === 'transcript.ops').slice(beforeBlock);
      expect(blockProgressOps).toHaveLength(1);
      const firstOps = (blockProgressOps[0]!.payload as OpsPayload).ops;
      expect(firstOps[0]).toMatchObject({
        op: 'frame.upsert',
        frame: expect.objectContaining({ kind: 'tool', progress: expect.objectContaining({ text: 'step 2' }) }),
      });

      await bc.subscribe('s1', deltaView.target, undefined, { main: 'delta' });
      const beforeBlockMixed = transcriptEnvelopes(blockView.envelopes).filter((e) => e.type === 'transcript.ops').length;
      const beforeDeltaMixed = transcriptEnvelopes(deltaView.envelopes).filter((e) => e.type === 'transcript.ops').length;
      main.bus.emit(agentEvent('tool.progress', { toolCallId: 'call-1', update: { kind: 'status', text: 'step 3' } }));
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(transcriptEnvelopes(blockView.envelopes).filter((e) => e.type === 'transcript.ops').slice(beforeBlockMixed)).toHaveLength(1);
      expect(transcriptEnvelopes(deltaView.envelopes).filter((e) => e.type === 'transcript.ops').slice(beforeDeltaMixed)).toHaveLength(1);
    });

    it('tags a coalesced oversized preview with through_seq so an overlapping REST catch-up never skips trailing appends', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const transcriptService = new TranscriptService({ homeDir: dir, core });
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 1000,
        transcriptService,
        transcriptPreviewCoalesceMs: 5_000,
      });

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'a'.repeat(16_384) }));
      await bc.getCursor('s1');
      bc.flushPendingTranscriptOps('s1');

      const baselineCursor = transcriptService.getTranscriptCursor('s1', 'main');
      const envelopesBefore = view.envelopes.length;

      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'A' }));
      const cursorAfterA = transcriptService.getTranscriptCursor('s1', 'main');
      expect(cursorAfterA.seq).toBe(baselineCursor.seq + 1);

      const restCatchupA = (await readSessionViewTranscriptCatchUp(transcriptService, 's1', {
        agentId: 'main',
        since: baselineCursor,
        grade: 'delta',
      }))!;
      expect(restCatchupA.complete).toBe(true);
      expect(restCatchupA.through_seq).toBe(cursorAfterA.seq);

      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'B' }));
      const cursorAfterB = transcriptService.getTranscriptCursor('s1', 'main');
      expect(cursorAfterB.seq).toBe(cursorAfterA.seq + 1);

      bc.flushPendingTranscriptOps('s1');
      const flushed = transcriptEnvelopes(view.envelopes.slice(envelopesBefore)).filter((e) => e.type === 'transcript.ops');
      expect(flushed).toHaveLength(1);
      const payload = flushed[0]!.payload as OpsPayload & {
        cursor: { epoch: string; seq: number };
        through_seq: number;
      };
      expect(payload.cursor.seq).toBe(cursorAfterB.seq);
      expect(payload.through_seq).toBe(cursorAfterB.seq);
      expect(payload.ops).toHaveLength(1);
      const canonical = transcriptService.forSessionLive('s1')!.getAgent('main')!;
      const canonicalFrame = canonical.getTurn('t1')!.steps[0]!.frames[0]!;
      expect(canonicalFrame.kind === 'text' ? canonicalFrame.text.length : 0).toBe(16_386);
      const upsert = payload.ops[0]! as TranscriptOperation;
      expect(upsert.op).toBe('frame.upsert');
      if (upsert.op === 'frame.upsert') {
        expect(upsert.frame.contentRefs?.[0]?.total).toBe(16_386);
        let hydrated = upsert.frame;
        while (hydrated.contentRefs?.length) {
          hydrated = applyContentSegment(hydrated, readContentSegment(canonicalFrame, hydrated.contentRefs[0]!));
        }
        expect(hydrated.kind === 'text' ? hydrated.text : '').toBe('a'.repeat(16_384) + 'AB');
      }
    });

    it('sends an in-place reset with the new transcript epoch after a history rewrite', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const transcriptService = new TranscriptService({ homeDir: dir, core });
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 3,
        transcriptService,
      });
      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 0, origin: { kind: 'user' } }));
      const oldCursor = transcriptService.getTranscriptCursor('s1', 'main');
      transcriptService.readColdSnapshot = async () => ({
        items: [
          {
            kind: 'turn',
            turnId: 't0',
            ordinal: 0,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'rewritten',
            steps: [],
          },
        ],
        tasks: [],
        interactions: [],
        attachments: [],
        todos: [],
        prompts: [],
        meta: {},
      });

      await transcriptService.reconcileAfterRewrite('s1', 'main');
      bc.refreshTranscriptAfterHistoryRewrite('s1');

      const reset = transcriptEnvelopes(view.envelopes).at(-1)!;
      expect(reset).toMatchObject({
        type: 'transcript.reset',
        payload: {
          agent_id: 'main',
          cursor: { seq: 0 },
          snapshot: { items: [expect.objectContaining({ turnId: 't0', prompt: 'rewritten' })] },
        },
      });
      expect((reset.payload as { cursor: { epoch?: string } }).cursor.epoch).not.toBe(oldCursor.epoch);
    });

    it('re-sends transcript.reset on grade upgrade, not on equal or downgraded re-subscribe', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'turn' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);

      await bc.subscribe('s1', view.target, undefined, { '*': 'turn' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);

      await bc.subscribe('s1', view.target, undefined, { '*': 'off' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);

      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(2);
      expect(transcriptEnvelopes(view.envelopes).at(-1)!.type).toBe('transcript.reset');
    });

    it('seeds transcript.reset for agents appearing after the subscription (roster-driven)', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      const offView = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      await bc.subscribe('s1', offView.target, undefined, { '*': 'off' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);

      const late = lc.addAgent('agent-0');
      const resets = transcriptEnvelopes(view.envelopes);
      expect(resets).toHaveLength(2);
      expect(resets.at(-1)).toMatchObject({
        type: 'transcript.reset',
        payload: { agent_id: 'agent-0' },
      });
      expect(transcriptEnvelopes(offView.envelopes)).toHaveLength(0);

      late.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      const ops = transcriptEnvelopes(view.envelopes).at(-1)!;
      expect(ops.type).toBe('transcript.ops');
      expect((ops.payload as OpsPayload).agent_id).toBe('agent-0');
    });

    it('streams for a client subscribed before any agent exists', async () => {
      const lc = new FakeLifecycle();
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });

      const main = lc.addAgent('main');
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));

      await vi.waitFor(() => {
        expect(transcriptEnvelopes(view.envelopes).map((e) => e.type)).toContain('transcript.ops');
      });
      const types = transcriptEnvelopes(view.envelopes).map((e) => e.type);
      expect(types).toContain('transcript.reset');
      expect(types).toContain('transcript.ops');
    });

    it('keeps delivering ops across a no-reset resubscribe', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { main: 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      const before = transcriptEnvelopes(view.envelopes).length;

      const resub = bc.subscribe('s1', view.target, undefined, { main: 'delta' });
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'x' }));
      await resub;

      const after = transcriptEnvelopes(view.envelopes);
      expect(after.length).toBeGreaterThan(before);
      expect(after.some((e) => e.type === 'transcript.ops')).toBe(true);
    });

    it('forces a baseline reset when a cursor-based resubscribe flushes at the same grade', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { main: 'delta' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);

      await bc.subscribe('s1', view.target, undefined, { main: 'delta' }, { deferTranscriptReset: true });
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'x' }));
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);

      await bc.flushTranscriptSeed('s1', view.target);
      const resets = transcriptEnvelopes(view.envelopes).filter((e) => e.type === 'transcript.reset');
      expect(resets).toHaveLength(2);
    });

    it('does not fold wildcard-only roster agents on cold subscribe', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus, { 'sub-1': { type: 'sub' } });
      const service = new TranscriptService({ homeDir: dir, core });
      const backfillSpy = vi.spyOn(service, 'ensureAgentHistory');
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 3,
        transcriptService: service,
      });

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      const ids = transcriptEnvelopes(view.envelopes)
        .filter((e) => e.type === 'transcript.reset')
        .map((e) => (e.payload as { agent_id: string }).agent_id)
        .toSorted();
      expect(ids).toEqual(['main']);
      expect(backfillSpy.mock.calls.map((call) => call[1])).toEqual(['main']);
    });

    it('opens an explicit child while the unrelated main history is still backfilling', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      lc.addAgent('visible-child');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      const screen = service as unknown as {
        readScreenSnapshot(sessionId: string, agentId: string): Promise<unknown>;
      };
      const read = screen.readScreenSnapshot.bind(service);
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      let mainFinished = false;
      const reads = vi.spyOn(screen, 'readScreenSnapshot').mockImplementation(async (...args) => {
        if (args[1] === 'main') {
          await blocked;
          const snapshot = await read(...args);
          mainFinished = true;
          return snapshot;
        }
        return read(...args);
      });
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      const view = collectingTarget();
      const pending = bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'off', 'visible-child': 'delta' });
      try {
        await vi.waitFor(() => expect(transcriptEnvelopes(view.envelopes).some((frame) =>
          (frame.payload as { agent_id: string }).agent_id === 'visible-child')).toBe(true));
        expect(mainFinished).toBe(false);
        expect(reads.mock.calls.map((call) => call[1])).toEqual(['main', 'visible-child']);
        expect(transcriptEnvelopes(view.envelopes).map((frame) => (frame.payload as { agent_id: string }).agent_id)).toEqual(['visible-child']);
      } finally {
        release();
        await pending;
        await service.whenReady('s1');
      }
    });

    it.each([
      ['main', false, true],
      ['main', true, true],
      ['visible-child', false, true],
      ['main', false, false],
    ] as const)('KR-LOAD-01 streams independently with both views at delta, blocked=%s superseded=%s receiptTrusted=%s', async (blockedAgent, supersede, blockedReceiptTrusted) => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      const child = lc.addAgent('visible-child');
      sessions.set('s1', lc);
      const persistedPrompts = { main: ['persisted main first', 'persisted main second'], 'visible-child': ['persisted child'] };
      for (const [agentId, prompts] of Object.entries(persistedPrompts)) {
        const folder = join(dir, 'sessions', 'wd', 's1', 'agents', agentId);
        await mkdir(folder, { recursive: true });
        const wire = prompts.map((text, index) => JSON.stringify({ type: 'context.append_message', time: 1000 + index,
          message: { role: 'user', content: [{ type: 'text', text }], origin: { kind: 'user' } } })).join('\n') + '\n';
        await writeFile(join(folder, 'wire.jsonl'), wire);
        await writeFile(join(folder, WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({
          format: 1, epoch: 'verified-load-fixture', state: 'sealed', trusted: agentId !== blockedAgent || blockedReceiptTrusted,
          wire: { size: Buffer.byteLength(wire), sha256: createHash('sha256').update(wire).digest('hex') },
        }));
      }
      const fast = blockedAgent === 'main' ? child : main;
      let proofRequested = false;
      let proofVerified = false;
      let releaseProof!: () => void;
      const proof = new Promise<void>((resolve) => { releaseProof = resolve; });
      fast.set(IWireService, {
        flush: async () => {},
        isTranscriptLiveEpochVerified: () => proofVerified,
        verifyTranscriptLiveEpoch: async () => { proofRequested = true; await proof; proofVerified = true; return true; },
      });
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      const screen = service as unknown as {
        readScreenSnapshot(sessionId: string, agentId: string): Promise<unknown>;
      };
      const read = screen.readScreenSnapshot.bind(service);
      let releaseHistory!: () => void;
      const history = new Promise<void>((resolve) => { releaseHistory = resolve; });
      let blockedFinished = false;
      vi.spyOn(screen, 'readScreenSnapshot').mockImplementation(async (...args) => {
        if (args[1] !== blockedAgent) return read(...args);
        await history;
        const result = await read(...args);
        blockedFinished = true;
        return result;
      });
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      const buffered: EventEnvelope[] = [];
      const envelopes: EventEnvelope[] = [];
      let streaming = false;
      const target: BroadcastTarget = {
        send: (envelope) => { (streaming ? envelopes : buffered).push(envelope); },
        drain: async () => { envelopes.push(...buffered.splice(0)); streaming = true; },
      };
      let finished = false;
      let verification: Promise<boolean> | undefined;
      const pending = bc.subscribe('s1', target, undefined, { '*': 'off', main: 'delta', 'visible-child': 'delta' })
        .then((result) => { finished = true; return result; });
      try {
        await vi.waitFor(() => expect(transcriptEnvelopes(envelopes).some((frame) =>
          frame.type === 'transcript.reset' && (frame.payload as { agent_id: string }).agent_id === fast.id)).toBe(true));
        expect(proofRequested).toBe(false);
        expect(proofVerified).toBe(false);
        expect(blockedFinished).toBe(false);
        expect(finished).toBe(false);
        expect(transcriptEnvelopes(envelopes)).toHaveLength(1);
        const first = transcriptEnvelopes(envelopes)[0]!;
        const fastReset = first.payload as import('@kiki/transcript').TranscriptResetEvent;
        expect(first).toMatchObject({ type: 'transcript.reset', payload: { agent_id: fast.id, grade: 'delta',
          coverage: { kind: 'unknown', hasMoreOlder: true },
          snapshot: { toolCallCountKnown: false, hasMoreOlder: true },
          read: { source: 'live', readiness: 'partial', reason: 'source_unverified' } } });
        expect(fastReset.snapshot.toolCallCount).toBeUndefined();
        expect(fastReset.snapshot.items.filter((item) => item.kind === 'turn').map((item) => item.prompt)).toEqual(persistedPrompts[blockedAgent === 'main' ? 'visible-child' : 'main']);
        verification = service.verifyTranscriptLiveCoverage('s1', fast.id);
        await vi.waitFor(() => expect(proofRequested).toBe(true));
        expect(proofVerified).toBe(false);
        fast.bus.emit(agentEvent('turn.started', { turnId: 7, origin: { kind: 'user' } }));
        await vi.waitFor(() => expect(transcriptEnvelopes(envelopes).some((frame) =>
          frame.type === 'transcript.ops' && (frame.payload as OpsPayload).agent_id === fast.id)).toBe(true));
        expect(blockedFinished).toBe(false);
        expect(finished).toBe(false);
        releaseProof();
        await expect(verification).resolves.toBe(true);
        expect(proofVerified).toBe(true);
        expect((await service.ensureAgentHistory('s1', fast.id, { fullHistory: true }))?.snapshot()).toMatchObject({
          toolCallCountKnown: true,
          toolCallCount: 0,
          hasMoreOlder: false,
        });
        if (supersede) await bc.subscribe('s1', target, undefined, { '*': 'off', [blockedAgent]: 'off', [fast.id]: 'delta' });
        const beforeRelease = transcriptEnvelopes(envelopes).length;
        const liveBeforeRelease = transcriptEnvelopes(envelopes).filter((frame) =>
          frame.type === 'transcript.ops' && (frame.payload as OpsPayload).agent_id === fast.id).length;
        releaseHistory();
        await pending;
        await service.whenReady('s1');
        expect(blockedFinished).toBe(true);
        const blockedSnapshot = service.forSessionLive('s1')!.getAgent(blockedAgent)!.snapshot();
        expect(blockedSnapshot.items.filter((item) => item.kind === 'turn').map((item) => item.prompt)).toEqual(persistedPrompts[blockedAgent]);
        const verifiedBlocked = (await service.ensureAgentHistory('s1', blockedAgent, { fullHistory: true }))!.snapshot();
        expect(verifiedBlocked.toolCallCountKnown).toBe(blockedReceiptTrusted);
        expect(verifiedBlocked.hasMoreOlder).toBe(!blockedReceiptTrusted);
        expect(verifiedBlocked.toolCallCount).toBe(blockedReceiptTrusted ? 0 : undefined);
        const mainPrompts = service.forSessionLive('s1')!.getAgent('main')!.snapshot().items
          .filter((item) => item.kind === 'turn').map((item) => item.prompt);
        expect(mainPrompts).toEqual(expect.arrayContaining(['persisted main first', 'persisted main second']));
        const frames = transcriptEnvelopes(envelopes);
        expect(frames.filter((frame) => frame.type === 'transcript.ops' && (frame.payload as OpsPayload).agent_id === fast.id)).toHaveLength(liveBeforeRelease);
        if (supersede) {
          expect(frames).toHaveLength(beforeRelease);
          expect(frames.every((frame) => (frame.payload as { agent_id: string }).agent_id === fast.id)).toBe(true);
        } else {
          expect(frames.filter((frame) => frame.type === 'transcript.reset').map((frame) =>
            (frame.payload as { agent_id: string }).agent_id).toSorted()).toEqual(['main', 'visible-child']);
          expect(frames.some((frame) => frame.type === 'transcript.ops' && (frame.payload as OpsPayload).agent_id === fast.id)).toBe(true);
          const blockedReset = frames.find((frame) => frame.type === 'transcript.reset' && (frame.payload as { agent_id: string }).agent_id === blockedAgent)!.payload as import('@kiki/transcript').TranscriptResetEvent;
          expect(blockedReset.snapshot.items.filter((item) => item.kind === 'turn').map((item) => item.prompt)).toEqual(persistedPrompts[blockedAgent]);
          expect(blockedReset.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
          expect(blockedReset.snapshot).toMatchObject({ toolCallCountKnown: false, hasMoreOlder: true });
          expect(blockedReset.snapshot.toolCallCount).toBeUndefined();
          expect(blockedReset.read).toMatchObject({ source: 'live', readiness: 'partial', reason: 'source_unverified' });
          expect(fastReset.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
          expect(fastReset.snapshot).toMatchObject({ toolCallCountKnown: false, hasMoreOlder: true });
          expect(fastReset.snapshot.toolCallCount).toBeUndefined();
        }
        expect(buffered).toEqual([]);
      } finally {
        releaseProof();
        if (verification !== undefined) await verification.catch(() => {});
        releaseHistory();
        await pending;
        await service.whenReady('s1');
        await bc.close();
        service.dispose();
      }
    });

    it.each([false, true])('delivers explicit detail before a blocked sibling backfill and preserves cancellation=%s', async (cancel) => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      lc.addAgent('sibling');
      lc.addAgent('visible-child');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      const ensure = service.ensureAgentHistory.bind(service);
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(service, 'ensureAgentHistory').mockImplementation(async (sessionId, agentId) => {
        if (agentId === 'sibling') await blocked;
        await ensure(sessionId, agentId);
      });
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      const view = collectingTarget();
      let finished = false;
      const pending = bc.subscribe('s1', view.target, undefined, { '*': 'turn', main: 'off', 'visible-child': 'delta' })
        .then(() => { finished = true; });
      try {
        await vi.waitFor(() => expect(transcriptEnvelopes(view.envelopes).some((frame) =>
          (frame.payload as { agent_id: string }).agent_id === 'visible-child')).toBe(true));
        expect(finished).toBe(false);
        expect(transcriptEnvelopes(view.envelopes).map((frame) => (frame.payload as { agent_id: string }).agent_id)).toEqual(['visible-child']);
        if (cancel) bc.unsubscribe('s1', view.target);
      } finally {
        release();
        await pending;
      }
      const ids = transcriptEnvelopes(view.envelopes).map((frame) => (frame.payload as { agent_id: string }).agent_id);
      expect(ids).toEqual(cancel ? ['visible-child'] : ['visible-child', 'sibling']);
    });

    it.each(['turn', 'delta'] as const)('folds a roster agent explicitly requested at %s grade under a wildcard default', async (childGrade) => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus, { 'sub-1': { type: 'sub' } });
      const service = new TranscriptService({ homeDir: dir, core });
      const backfillSpy = vi.spyOn(service, 'ensureAgentHistory');
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 3,
        transcriptService: service,
      });

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'turn', main: 'delta', 'sub-1': childGrade });
      const ids = transcriptEnvelopes(view.envelopes)
        .filter((e) => e.type === 'transcript.reset')
        .map((e) => (e.payload as { agent_id: string }).agent_id)
        .toSorted();
      expect(ids).toEqual(['main', 'sub-1']);
      expect(backfillSpy.mock.calls.map((call) => call[1]).toSorted()).toEqual(['main', 'sub-1']);
    });

    it('sends no resets when the target downgrades while the seed is in flight', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'off' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(0);

      const pending = bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      await bc.subscribe('s1', view.target, undefined, { '*': 'off' });
      await pending;
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(0);
    });

    it('sends no transcript frames when the target unsubscribes while the seed is in flight', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      const sub = lc.addAgent('sub-1');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus, { 'sub-1': { type: 'sub' } });
      const service = new TranscriptService({ homeDir: dir, core });
      let releaseBackfill!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseBackfill = resolve;
      });
      const original = service.ensureAgentHistory.bind(service);
      const backfillSpy = vi
        .spyOn(service, 'ensureAgentHistory')
        .mockImplementation(async (sessionId, agentId, options) => {
          if (agentId === 'sub-1') await gate;
          return original(sessionId, agentId, options);
        });
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 3,
        transcriptService: service,
      });

      const view = collectingTarget();
      const pending = bc.subscribe('s1', view.target, undefined, { 'sub-1': 'delta' });
      await vi.waitFor(() => {
        expect(backfillSpy).toHaveBeenCalledWith('s1', 'sub-1', expect.objectContaining({
          tailFirst: true,
          signal: expect.any(AbortSignal),
        }));
      });
      sub.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      bc.unsubscribe('s1', view.target);
      releaseBackfill();
      await pending;
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(0);
    });

    it('reattaches the ops fan-out when the session store is rebuilt after a drop', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 3,
        transcriptService: service,
      });

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      const opsBefore = transcriptEnvelopes(view.envelopes).filter(
        (e) => e.type === 'transcript.ops',
      ).length;
      expect(opsBefore).toBeGreaterThan(0);
      const oldCursor = (
        transcriptEnvelopes(view.envelopes).at(-1)!.payload as {
          cursor: { epoch?: string; seq: number };
        }
      ).cursor;

      service.dropSession('s1');
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' }, {
        transcriptSince: { main: oldCursor },
      });
      const resets = transcriptEnvelopes(view.envelopes).filter(
        (e) => e.type === 'transcript.reset',
      );
      expect(resets).toHaveLength(2);

      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'x' }));
      const opsAfter = transcriptEnvelopes(view.envelopes).filter(
        (e) => e.type === 'transcript.ops',
      ).length;
      expect(opsAfter).toBeGreaterThan(opsBefore);
    });

    it('delivers no transcript.ops before the baseline reset has landed', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const first = collectingTarget();
      await bc.subscribe('s1', first.target, undefined, { '*': 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));

      const second = collectingTarget();
      const pending = bc.subscribe('s1', second.target, undefined, { '*': 'delta' });
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'x' }));
      await pending;
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'y' }));

      const types = transcriptEnvelopes(second.envelopes).map((e) => e.type);
      expect(types[0]).toBe('transcript.reset');
      expect(types.indexOf('transcript.ops')).toBeGreaterThan(types.indexOf('transcript.reset'));
    });

    it('does not publish an obsolete seed after the store and epoch change during drain', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      const view = collectingTarget();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let drains = 0;
      const target: BroadcastTarget = { send: view.target.send, drain: async () => { if (++drains === 2) await gate; } };
      const old = bc.subscribe('s1', target, undefined, { main: 'delta' });
      await vi.waitFor(() => expect(drains).toBe(2));
      const oldEpoch = service.getTranscriptCursor('s1', 'main').epoch;
      service.dropSession('s1');
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(agentEvent('turn.started', { turnId: 9, origin: { kind: 'user' } }));
      await bc.subscribe('s1', target, undefined, { main: 'delta' });
      const current = service.getTranscriptCursor('s1', 'main');
      expect(current.epoch).not.toBe(oldEpoch);
      const count = transcriptEnvelopes(view.envelopes).length;
      release();
      await old;
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(count);
      expect((transcriptEnvelopes(view.envelopes).at(-1)!.payload as { cursor: unknown }).cursor).toEqual(current);
      main.bus.emit(agentEvent('assistant.delta', { turnId: 9, delta: 'current-generation' }));
      expect(JSON.stringify(transcriptEnvelopes(view.envelopes).at(-1))).toContain('current-generation');
    });

    it('reseeds an overflowing journal without claiming unknown coverage can restore unobserved details', async () => {
      const { AgentTranscript } = await import('@kiki/transcript');
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      const sub = lc.addAgent('sub-1');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus, { 'sub-1': { type: 'sub' } });
      const service = new TranscriptService({ homeDir: dir, core });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      sub.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      const view = collectingTarget();
      let drains = 0;
      const target: BroadcastTarget = {
        send: view.target.send,
        drain: async () => {
          if (++drains !== 2) return;
          for (let index = 0; index <= TRANSCRIPT_OPS_JOURNAL_CAPACITY; index += 1) {
            main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'x' }));
          }
          sub.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'child-during-drain' }));
        },
      };
      await bc.subscribe('s1', target, undefined, { '*': 'delta' });
      const sent = transcriptEnvelopes(view.envelopes);
      const mainResets = sent.filter((envelope) => envelope.type === 'transcript.reset' &&
        (envelope.payload as { agent_id: string }).agent_id === 'main');
      expect(mainResets.length).toBeGreaterThanOrEqual(2);
      expect(mainResets.every((envelope) =>
        (envelope.payload as { coverage: { kind: string } }).coverage.kind === 'unknown')).toBe(true);
      for (const agentId of ['main', 'sub-1']) {
        const receiver = new AgentTranscript(agentId);
        for (const envelope of sent) {
          const payload = envelope.payload as unknown as {
            agent_id: string; snapshot: import('@kiki/transcript').AgentTranscriptSnapshot;
            coverage: import('@kiki/transcript').TranscriptCoverage;
            ops: import('@kiki/transcript').TranscriptOperation[];
          };
          if (payload.agent_id !== agentId) continue;
          const result = receiver.apply(envelope.type === 'transcript.reset'
            ? [{ op: 'reset', agentId, snapshot: payload.snapshot, coverage: payload.coverage }]
            : payload.ops);
          expect(result.gap).toBeUndefined();
        }
        const received = receiver.snapshot();
        const local = service.forSessionLive('s1')!.getAgent(agentId)!.snapshot();
        const headers = (items: typeof received.items) => items.map((item) =>
          item.kind === 'turn' ? { ...item, steps: [] } : item);
        expect(headers(received.items)).toEqual(headers(local.items));
        expect(received.items.some((item) => item.kind === 'turn')).toBe(true);
        expect(received.tasks).toEqual(local.tasks);
        expect(received.interactions).toEqual(local.interactions);
        expect(received.attachments).toEqual(local.attachments);
        expect(received.todos).toEqual(local.todos);
        expect(received.meta).toEqual(local.meta);
        expect(received.hasMoreOlder).toBe(true);
        expect(received.toolCallCountKnown).toBe(false);
      }
    });

    it.each(['close', 'write-error', 'drain-error'])('releases a real connection pending attach on %s', async (failure) => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'x'.repeat(128 * 1024) }));
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      let complete: ((error?: Error) => void) | undefined;
      const socket = Object.assign(new EventEmitter(), {
        OPEN: 1, readyState: 1, bufferedAmount: 0,
        send: (_data: unknown, options?: { fin: boolean }, callback?: (error?: Error) => void) => {
          if (options !== undefined) complete = callback;
        },
        close: () => { socket.readyState = 3; socket.emit('close'); },
        terminate: () => { socket.readyState = 3; socket.emit('close'); },
      });
      const connection = new WsConnectionV1({ socket: socket as unknown as WebSocket, broadcaster: bc,
        connectionRegistry: { add() {} } as unknown as WsConnectionV1Options['connectionRegistry'],
        remoteAddress: null, userAgent: null, heartbeatIntervalMs: 0, maxOutboundBufferBytes: 4 * 1024 });
      const release = vi.spyOn(lc.interactions, 'releaseConsumer');
      if (failure === 'drain-error') vi.spyOn(connection, 'drain').mockRejectedValueOnce(new Error('drain failed'));
      socket.emit('message', Buffer.from(JSON.stringify({ type: 'subscribe_v2', id: 'seed', payload: { session_id: 's1', transcript: { main: 'delta' }, transcript_coverage_version: 2 } })));
      if (failure !== 'drain-error') {
        await vi.waitFor(() => expect(complete).toBeDefined());
        expect(connection.subscriptionSessionIds).toEqual([]);
        if (failure === 'close') { connection.close(); complete?.(); }
        else complete?.(new Error('fragment write failed'));
      }
      await vi.waitFor(() => expect(release).toHaveBeenCalled());
      const internal = bc as unknown as { sessions: Map<string, {
        targets: Map<BroadcastTarget, unknown>; interactionConsumers: Map<BroadcastTarget, string>;
        pendingTranscriptSeeds: Map<BroadcastTarget, unknown>;
      }> };
      await vi.waitFor(() => {
        const state = internal.sessions.get('s1')!;
        expect(state.targets.has(connection)).toBe(false);
        expect(state.interactionConsumers.has(connection)).toBe(false);
        expect(state.pendingTranscriptSeeds.has(connection)).toBe(false);
        expect(connection.subscriptionSessionIds).toEqual([]);
      });
      connection.close();
    });

    it.each([false, true])('closes the async seed write gap and respects cancellation=%s', async (cancel) => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });
      const view = collectingTarget();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let drains = 0;
      const target: BroadcastTarget = {
        send: view.target.send,
        drain: async () => { if (++drains === 2) await gate; },
      };
      const pending = bc.subscribe('s1', target, undefined, { main: 'delta' });
      await vi.waitFor(() => expect(drains).toBe(2));
      expect(transcriptEnvelopes(view.envelopes).map((envelope) => envelope.type)).toEqual(['transcript.reset']);
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'during-transfer' }));
      if (cancel) bc.unsubscribe('s1', target);
      release();
      await pending;
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'after-transfer' }));
      const sent = transcriptEnvelopes(view.envelopes);
      if (cancel) expect(sent).toHaveLength(1);
      else {
        expect(sent.slice(1).every((envelope) => envelope.type === 'transcript.ops')).toBe(true);
        expect(sent.length).toBeGreaterThanOrEqual(3);
        expect((sent.at(-1)!.payload as { cursor: unknown }).cursor).toEqual(service.getTranscriptCursor('s1', 'main'));
        expect(JSON.stringify(sent)).toContain('during-transfer');
        expect(JSON.stringify(sent)).toContain('after-transfer');
      }
    });

    it('activates after a synchronous reset and keeps the ops journal bounded', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        maxBufferSize: 3,
        transcriptService: service,
      });

      let resetSeq: number | undefined;
      let liveOps = 0;
      let lastSeq = -1;
      let ordered = true;
      const target: BroadcastTarget = {
        send: (envelope) => {
          if (envelope.type === 'transcript.reset') {
            resetSeq = (envelope.payload as { cursor: { seq: number } }).cursor.seq;
            lastSeq = resetSeq;
            return;
          }
          if (envelope.type === 'transcript.ops') {
            const seq = (envelope.payload as { cursor: { seq: number } }).cursor.seq;
            ordered &&= resetSeq !== undefined && seq > lastSeq;
            lastSeq = seq;
            liveOps++;
          }
        },
      };

      await bc.subscribe('s1', target, undefined, { main: 'delta' });
      expect(resetSeq).toBeDefined();
      const deltaCount = TRANSCRIPT_OPS_JOURNAL_CAPACITY + 25;
      for (let i = 0; i < deltaCount; i++) {
        main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'x' }));
      }

      expect(ordered).toBe(true);
      expect(liveOps).toBe(deltaCount);
      const catchup = service.getOpsSince('s1', 'main', resetSeq!);
      expect(catchup?.complete).toBe(false);
      expect(catchup?.batches).toHaveLength(TRANSCRIPT_OPS_JOURNAL_CAPACITY);
      const internal = bc as unknown as {
        sessions: Map<
          string,
          {
            transcriptGenerations: WeakMap<BroadcastTarget, number>;
            pendingTranscriptSeeds: Map<BroadcastTarget, unknown>;
          }
        >;
      };
      const state = internal.sessions.get('s1')!;
      expect(state.transcriptGenerations).toBeInstanceOf(WeakMap);
      expect(state.pendingTranscriptSeeds.size).toBe(0);
    });

    it('drops a generation after a synchronous send throw and stops live fanout', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      const warn = vi.fn();
      bc = new SessionEventBroadcaster({
        eventsDir: dir,
        core,
        logger: { warn },
        transcriptService: service,
      });
      let resetSends = 0;
      let opsSends = 0;
      const target: BroadcastTarget = {
        send: (envelope) => {
          if (envelope.type === 'transcript.reset') {
            resetSends++;
            throw new Error('closed');
          }
          if (envelope.type === 'transcript.ops') opsSends++;
        },
      };

      await bc.subscribe('s1', target, undefined, { main: 'delta' });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's1', eventType: 'transcript.reset' }),
        'transcript frame send failed',
      );
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'after-throw' }));

      expect(resetSends).toBe(1);
      expect(opsSends).toBe(0);
    });

    it('seeds transcript resets for every graded agent regardless of the agent filter', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      lc.addAgent('sub-1');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, new Set(['main']), { '*': 'delta' });
      const resets = transcriptEnvelopes(view.envelopes).filter((e) => e.type === 'transcript.reset');
      expect(resets.map((e) => (e.payload as { agent_id: string }).agent_id)).toEqual([
        'main',
        'sub-1',
      ]);

      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      expect(
        transcriptEnvelopes(view.envelopes).filter((e) => e.type === 'transcript.reset'),
      ).toHaveLength(2);
    });

    it('delivers transcript frames past the agent filter', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, new Set(['main']), { '*': 'delta' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(3);

      const sub = lc.addAgent('sub-1');
      sub.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      const frames = transcriptEnvelopes(view.envelopes);
      expect(frames).toHaveLength(6);
      const subFrames = frames.filter(
        (e) => (e.payload as { agent_id?: string }).agent_id === 'sub-1',
      );
      expect(subFrames.map((e) => e.type)).toEqual([
        'transcript.reset',
        'transcript.ops',
        'transcript.ops',
      ]);
    });

    it('sends a bounded baseline reset with the newest turns, global state, and the watermark', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const full = collectingTarget();
      await bc.subscribe('s1', full.target, undefined, { main: 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'secret body' }));
      main.bus.emit(agentEvent('turn.step.completed', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));

      const late = collectingTarget();
      await bc.subscribe('s1', late.target, undefined, { main: 'turn' });
      const resets = transcriptEnvelopes(late.envelopes).filter((e) => e.type === 'transcript.reset');
      expect(resets).toHaveLength(1);
      const payload = resets[0]!.payload as {
        snapshot: {
          items: Array<{ kind?: string; steps?: unknown[] }>;
          tasks: unknown[];
          interactions: unknown[];
          attachments: unknown[];
          todos: unknown[];
          meta: unknown;
        };
        coverage: { kind: 'full' | 'tail' | 'unknown'; hasMoreOlder: boolean };
        cursor: { epoch?: string; seq: number };
      };
      expect(payload.snapshot.items.some((item) => item.kind === 'turn')).toBe(true);
      expect(payload.snapshot.items.every((item) => item.kind !== 'turn' || item.steps?.length === 0)).toBe(
        true,
      );
      expect(payload.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
      expect(payload.cursor.seq).toBeTypeOf('number');
      expect(payload.snapshot).toMatchObject({
        tasks: [],
        interactions: [],
        attachments: [],
        todos: [],
      });
      expect(JSON.stringify(payload.snapshot)).not.toContain('secret body');
    });

    it('honours per-agent grade overrides over the wildcard', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'delta' });

      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      expect(transcriptEnvelopes(view.envelopes).at(-1)!.type).toBe('transcript.ops');

      const late = lc.addAgent('agent-0');
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(3);
      late.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(3);
    });

    it('stamps ops payloads with the batch cursor and resets with the watermark', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      const reset = transcriptEnvelopes(view.envelopes)[0]!;
      expect(reset.type).toBe('transcript.reset');
      const resetCursor = (
        reset.payload as { cursor: { epoch?: string; seq: number } }
      ).cursor;
      expect(resetCursor.seq).toBeTypeOf('number');

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));

      const ops = transcriptEnvelopes(view.envelopes).filter((e) => e.type === 'transcript.ops');
      expect(ops.length).toBeGreaterThan(0);
      const payloads = ops.map(
        (e) =>
          e.payload as {
            cursor: { epoch?: string; seq: number };
            through_seq: number;
          },
      );
      const seqs = payloads.map((payload) => payload.cursor.seq);
      expect(seqs.every((seq) => seq > resetCursor.seq)).toBe(true);
      expect([...seqs].toSorted((a, b) => a - b)).toEqual(seqs);
      expect(payloads.every((payload) => payload.through_seq >= payload.cursor.seq)).toBe(true);
      expect(payloads.every((payload) => payload.cursor.epoch === resetCursor.epoch)).toBe(true);
      expect(ops.every((e) => e.volatile === true && e.seq === reset.seq)).toBe(true);
    });

    it.each([false, true])('restores detail on a new target with an already-current summary cursor (deferred=%s)', async (deferTranscriptReset) => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();
      const summary = collectingTarget();
      await bc.subscribe('s1', summary.target, undefined, { main: 'turn' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'hidden detail' }));
      main.bus.emit(agentEvent('turn.step.completed', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      const cursor = (transcriptEnvelopes(summary.envelopes).at(-1)!.payload as { cursor: { epoch?: string; seq: number } }).cursor;
      bc.unsubscribe('s1', summary.target);
      const detail = collectingTarget();
      await bc.subscribe('s1', detail.target, undefined, { main: 'delta' }, {
        transcriptSince: { main: cursor }, deferTranscriptReset,
      });
      if (deferTranscriptReset) {
        await bc.subscribe('s1', detail.target, undefined, { main: 'delta' }, {
          transcriptSince: { main: cursor }, deferTranscriptReset: true,
        });
        await bc.flushTranscriptSeed('s1', detail.target);
      }
      const resets = transcriptEnvelopes(detail.envelopes).filter((frame) => frame.type === 'transcript.reset');
      expect(resets).toHaveLength(1);
      expect(JSON.stringify(resets[0]!.payload)).toContain('hidden detail');
    });

    it('replays journaled batches instead of a reset when transcript_since is covered', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const first = collectingTarget();
      await bc.subscribe('s1', first.target, undefined, { '*': 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      const cursor = (
        transcriptEnvelopes(first.envelopes).at(-1)!.payload as {
          cursor: { epoch?: string; seq: number };
        }
      ).cursor;

      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'hi' }));
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));

      first.envelopes.length = 0;
      const second = first;
      await bc.subscribe('s1', second.target, undefined, { '*': 'delta' }, {
        transcriptSince: { main: cursor },
      });
      const frames = transcriptEnvelopes(second.envelopes);
      expect(frames.some((e) => e.type === 'transcript.reset')).toBe(false);
      const replayed = frames.filter((e) => e.type === 'transcript.ops');
      expect(replayed.length).toBeGreaterThan(0);
      const seqs = replayed.map(
        (e) => (e.payload as { cursor: { seq: number } }).cursor.seq,
      );
      expect(seqs.every((seq) => seq > cursor.seq)).toBe(true);
      expect([...seqs].toSorted((a, b) => a - b)).toEqual(seqs);

      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'again' }));
      expect(transcriptEnvelopes(second.envelopes).at(-1)!.type).toBe('transcript.ops');
    });

    it('replays nothing (and no reset) when transcript_since is already current', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const first = collectingTarget();
      await bc.subscribe('s1', first.target, undefined, { '*': 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      const cursor = (
        transcriptEnvelopes(first.envelopes).at(-1)!.payload as {
          cursor: { epoch?: string; seq: number };
        }
      ).cursor;

      first.envelopes.length = 0;
      const second = first;
      await bc.subscribe('s1', second.target, undefined, { '*': 'delta' }, {
        transcriptSince: { main: cursor },
      });
      expect(transcriptEnvelopes(second.envelopes)).toHaveLength(0);
    });

    it('falls back to a watermarked reset when transcript_since is not covered', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const first = collectingTarget();
      await bc.subscribe('s1', first.target, undefined, { '*': 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      const currentCursor = (
        transcriptEnvelopes(first.envelopes).at(-1)!.payload as {
          cursor: { epoch?: string; seq: number };
        }
      ).cursor;

      const second = collectingTarget();
      await bc.subscribe('s1', second.target, undefined, { '*': 'delta' }, {
        transcriptSince: { main: { ...currentCursor, seq: 9999 } },
      });
      const resets = transcriptEnvelopes(second.envelopes).filter(
        (e) => e.type === 'transcript.reset',
      );
      expect(resets).toHaveLength(1);
      const watermark = (
        resets[0]!.payload as { cursor: { epoch?: string; seq: number } }
      ).cursor;
      expect(watermark.seq).toBeTypeOf('number');
      expect(watermark.epoch).toBe(currentCursor.epoch);
      expect(currentCursor.seq).toBeLessThanOrEqual(watermark.seq);
    });

    it.each([false, true])('forces a full reset on a grade upgrade even when transcript_since is covered (deferred=%s)', async (deferTranscriptReset) => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { main: 'turn' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'redacted detail body' }));
      main.bus.emit(agentEvent('turn.step.completed', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      const turnGraded = transcriptEnvelopes(view.envelopes);
      expect(JSON.stringify(turnGraded)).not.toContain('redacted detail body');
      const cursor = (
        turnGraded.at(-1)!.payload as { cursor: { epoch?: string; seq: number } }
      ).cursor;

      const before = transcriptEnvelopes(view.envelopes).length;
      await bc.subscribe('s1', view.target, undefined, { main: 'delta' }, {
        transcriptSince: { main: cursor }, deferTranscriptReset,
      });
      if (deferTranscriptReset) await bc.flushTranscriptSeed('s1', view.target);
      const upgraded = transcriptEnvelopes(view.envelopes).slice(before);
      const resets = upgraded.filter((e) => e.type === 'transcript.reset');
      expect(resets).toHaveLength(1);
      const snapshot = (
        resets[0]!.payload as {
          snapshot: { items: Array<{ kind?: string; steps?: unknown[] }> };
        }
      ).snapshot;
      expect(
        snapshot.items.some((item) => item.kind === 'turn' && (item.steps?.length ?? 0) > 0),
      ).toBe(true);
      expect(JSON.stringify(snapshot)).toContain('redacted detail body');
    });

    it('delivers reused child roster hints before detail admission and across transcript suppression', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      const child = lc.addAgent('child');
      let model = 'example/old';
      child.set(IAgentProfileService, { getModel: () => model, getModelCapabilities: () => ({ max_context_tokens: 64000 }), republishStatus: () => {} });
      child.set(IAgentUsageService, { status: () => ({}) });
      child.set(IAgentTokenCountingService, { statusSize: () => 0 });
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();
      const signals: SessionViewSignal[] = [];
      const target = new SessionViewTarget('s1', (signal) => signals.push(signal));
      target.begin(1);
      await bc.subscribe('s1', target, undefined, { main: 'delta', '*': 'off' });
      target.finish(await bc.getCursor('s1'), false);
      signals.length = 0;
      main.bus.emit(agentEvent('subagent.spawned', { subagentId: 'child', subagentName: 'worker', parentToolCallId: 'resume-call', runInBackground: true, taskId: 'new-task', model, time: 1000 }));
      main.bus.emit(agentEvent('subagent.started', { subagentId: 'child', taskId: 'new-task', time: 2000 }));
      await bc.getCursor('s1');
      expect(signals.filter((signal) => signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId === 'child')).toHaveLength(2);
      expect(signals.filter((signal) => signal.type === 'transcript' && signal.event.agent_id === 'child')).toHaveLength(0);
      model = 'example/current';
      child.bus.emit(agentEvent('agent.status.updated', { model }));
      child.bus.emit(agentEvent('agent.status.updated', { contextTokens: 500 }));
      await bc.getCursor('s1');
      expect(signals.filter((signal) => signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId === 'child')).toHaveLength(3);
      await bc.subscribe('s1', target, undefined, { main: 'delta', child: 'turn', '*': 'off' });
      signals.length = 0;
      model = 'example/next';
      child.bus.emit(agentEvent('agent.status.updated', { model }));
      main.bus.emit(agentEvent('subagent.completed', { subagentId: 'child', taskId: 'new-task', resultSummary: 'done', time: 3000 }));
      await bc.getCursor('s1');
      expect(signals.filter((signal) => signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId === 'child')).toHaveLength(2);
    });

    it('emits child roster hints for suppressed child turn and agent task transitions', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      const child = lc.addAgent('child');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();
      const signals: SessionViewSignal[] = [];
      const target = new SessionViewTarget('s1', (signal) => signals.push(signal));
      target.begin(1);
      await bc.subscribe('s1', target, undefined, { main: 'delta', child: 'turn', '*': 'off' });
      target.finish(await bc.getCursor('s1'), false);
      signals.length = 0;

      child.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'system' } }));
      await bc.getCursor('s1');
      expect(signals.some((signal) => signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId === 'child')).toBe(true);

      signals.length = 0;
      child.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      await bc.getCursor('s1');
      expect(signals.some((signal) => signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId === 'child')).toBe(true);

      signals.length = 0;
      main.bus.emit(agentEvent('task.started', {
        taskId: 'task-child-1',
        info: { id: 'task-child-1', kind: 'agent', agentId: 'child', status: 'running', description: 'audit' },
      }));
      await bc.getCursor('s1');
      expect(signals.filter((signal) => signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId === 'child')).toHaveLength(1);

      signals.length = 0;
      main.bus.emit(agentEvent('task.terminated', {
        taskId: 'task-child-1',
        info: { id: 'task-child-1', kind: 'agent', agentId: 'child', status: 'completed', description: 'audit' },
      }));
      await bc.getCursor('s1');
      expect(signals.filter((signal) => signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId === 'child')).toHaveLength(1);

      signals.length = 0;
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('task.started', {
        taskId: 'task-proc-1',
        info: { id: 'task-proc-1', kind: 'process', status: 'running', description: 'build' },
      }));
      await bc.getCursor('s1');
      expect(
        signals.filter((signal) => signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId !== undefined),
      ).toHaveLength(0);
    });

    it('skips ensureAgentHistory on provably complete grade-compatible catch-up while preserving resets on upgrade, gap, and epoch change', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      const ensureSpy = vi.spyOn(service, 'ensureAgentHistory');
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'delta' });
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'live delta body' }));
      main.bus.emit(agentEvent('turn.step.completed', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      const cursorBeforePark = service.getTranscriptCursor('s1', 'main');

      ensureSpy.mockClear();
      const beforeParkCount = view.envelopes.length;
      await bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'turn' }, {
        deferTranscriptReset: true,
        transcriptSince: { main: cursorBeforePark },
      });
      await bc.flushTranscriptSeed('s1', view.target);
      expect(ensureSpy).not.toHaveBeenCalled();
      expect(transcriptEnvelopes(view.envelopes.slice(beforeParkCount)).filter((e) => e.type === 'transcript.reset')).toHaveLength(0);

      ensureSpy.mockClear();
      const beforeUpgradeCount = view.envelopes.length;
      await bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'delta' }, {
        deferTranscriptReset: true,
        transcriptSince: { main: cursorBeforePark },
      });
      await bc.flushTranscriptSeed('s1', view.target);
      expect(ensureSpy).toHaveBeenCalledTimes(1);
      expect(transcriptEnvelopes(view.envelopes.slice(beforeUpgradeCount)).filter((e) => e.type === 'transcript.reset')).toHaveLength(1);

      ensureSpy.mockClear();
      const beforeEpochMismatchCount = view.envelopes.length;
      await bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'turn' }, {
        deferTranscriptReset: true,
        transcriptSince: { main: { epoch: 'stale-epoch', seq: cursorBeforePark.seq } },
      });
      await bc.flushTranscriptSeed('s1', view.target);
      expect(ensureSpy).toHaveBeenCalledTimes(1);
      expect(transcriptEnvelopes(view.envelopes.slice(beforeEpochMismatchCount)).filter((e) => e.type === 'transcript.reset')).toHaveLength(1);

      ensureSpy.mockClear();
      const beforeGapCount = view.envelopes.length;
      await bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'turn' }, {
        deferTranscriptReset: true,
        transcriptSince: { main: { epoch: cursorBeforePark.epoch, seq: cursorBeforePark.seq + 50 } },
      });
      await bc.flushTranscriptSeed('s1', view.target);
      expect(ensureSpy).toHaveBeenCalledTimes(1);
      expect(transcriptEnvelopes(view.envelopes.slice(beforeGapCount)).filter((e) => e.type === 'transcript.reset')).toHaveLength(1);
    });

    it('reconstructs an evicted tail on a fresh zero-priority turn-grade reset instead of presenting a partial tail as current, while reusing complete catch-up without backfill', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      const wireDir = join(dir, 'sessions', 'wd', 's1', 'agents', 'main');
      await mkdir(wireDir, { recursive: true });
      const wireLines = [
        JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
        JSON.stringify({ type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'stale-old' }], origin: { kind: 'user' }, time: 1_100 }),
        JSON.stringify({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 1_200 }),
        JSON.stringify({ type: 'turn.prompt', turnId: 2, promptId: 'p2', input: [{ type: 'text', text: 'recent-evicted' }], origin: { kind: 'user' }, time: 1_300 }),
        JSON.stringify({ type: 'turn.ended', turnId: 2, reason: 'completed', time: 1_400 }),
      ];
      await writeFile(join(wireDir, 'wire.jsonl'), `${wireLines.join('\n')}\n`);
      const core = makeCore(sessions, eventBus);
      const service = new TranscriptService({ homeDir: dir, core });
      const liveStore = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      const liveMain = liveStore.ensureAgent('main');
      liveMain.releaseDurableTurns([liveMain.getTurn('t2')!], { tailTurns: 0, maxBytes: 1 });
      expect(liveMain.hasEvictedTail).toBe(true);

      const ensureSpy = vi.spyOn(service, 'ensureAgentHistory');
      bc = new SessionEventBroadcaster({ eventsDir: dir, core, transcriptService: service });

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'turn' }, {
        deferTranscriptReset: true,
      });
      await bc.flushTranscriptSeed('s1', view.target);
      expect(ensureSpy).toHaveBeenCalledWith('s1', 'main', expect.objectContaining({ tailFirst: true }));
      const parkedResets = transcriptEnvelopes(view.envelopes).filter((e) => e.type === 'transcript.reset');
      expect(parkedResets).toHaveLength(1);
      const resetSnapshot = (parkedResets[0]!.payload as { snapshot: { items: Array<{ kind: string; turnId?: string }> } }).snapshot;
      expect(resetSnapshot.items.filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t1', 't2']);

      const cursorAfterReset = (parkedResets[0]!.payload as { cursor: { epoch?: string; seq: number } }).cursor;
      ensureSpy.mockClear();
      await bc.subscribe('s1', view.target, undefined, { '*': 'off', main: 'turn' }, {
        deferTranscriptReset: true,
        transcriptSince: { main: cursorAfterReset },
      });
      await bc.flushTranscriptSeed('s1', view.target);
      expect(ensureSpy).not.toHaveBeenCalled();
    });

    it('suppresses transcript-projected session_events on graded connections only', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const graded = collectingTarget();
      const legacy = collectingTarget();
      const durableCursors = vi.fn();
      graded.target.sendDurableCursor = durableCursors;
      await bc.subscribe('s1', graded.target, undefined, { '*': 'delta' });
      await bc.subscribe('s1', legacy.target);

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      main.bus.emit(agentEvent('turn.step.started', { turnId: 1, step: 1 }));
      main.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'Hi' }));
      main.bus.emit(agentEvent('tool.result', { turnId: 1, toolCallId: 'tc-1', output: 'ok' }));
      main.bus.emit(
        agentEvent('prompt.queued', {
          promptId: 'p2',
          queueLength: 1,
          content: [{ type: 'text', text: 'later' }],
        }),
      );
      main.bus.emit(
        agentEvent('prompt.replaced', {
          promptId: 'p2',
          replacedAt: '2026-01-01T00:00:02.000Z',
          content: [{ type: 'text', text: 'now' }],
        }),
      );
      main.bus.emit(
        agentEvent('prompt.moved', {
          promptId: 'p2',
          targetIndex: 0,
          queuedPromptIds: ['p2'],
          movedAt: '2026-01-01T00:00:03.000Z',
        }),
      );
      await bc.getCursor('s1');

      expect(transcriptEnvelopes(graded.envelopes).length).toBeGreaterThan(0);
      const gradedTypes = graded.envelopes.map((e) => e.type);
      expect(gradedTypes).not.toContain('turn.started');
      expect(gradedTypes).not.toContain('turn.step.started');
      expect(gradedTypes).not.toContain('assistant.delta');
      expect(gradedTypes).not.toContain('tool.result');
      expect(gradedTypes).not.toContain('agent.status.updated');
      expect(gradedTypes).not.toContain('prompt.queued');
      expect(gradedTypes).not.toContain('prompt.replaced');
      expect(gradedTypes).not.toContain('prompt.moved');

      const legacyTypes = legacy.envelopes.map((e) => e.type);
      expect(legacyTypes).toContain('turn.started');
      expect(legacyTypes).toContain('turn.step.started');
      expect(legacyTypes).toContain('assistant.delta');
      expect(legacyTypes).toContain('tool.result');
      expect(legacyTypes).toContain('prompt.queued');
      expect(legacyTypes).toContain('prompt.replaced');
      expect(legacyTypes).toContain('prompt.moved');
      for (const envelope of legacy.envelopes.filter((entry) => ['turn.started', 'tool.result', 'prompt.queued', 'prompt.replaced', 'prompt.moved'].includes(entry.type))) {
        expect(durableCursors).toHaveBeenCalledWith({ seq: envelope.seq, epoch: envelope.epoch });
      }
      expect(transcriptEnvelopes(legacy.envelopes)).toHaveLength(0);
    });

    it('keeps delivering lifecycle and global events to graded connections', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });

      const late = lc.addAgent('agent-0');
      await bc.getCursor('s1');
      late.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      await bc.getCursor('s1');

      const types = view.envelopes.map((e) => e.type);
      expect(types).toContain('agent.created');
      expect(types).toContain('event.session.work_changed');
      expect(types).not.toContain('turn.started');
    });

    it('suppresses per agent — agents outside the spec keep their session_events', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      const sub = lc.addAgent('agent-0');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { main: 'delta' });

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      sub.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      await bc.getCursor('s1');

      const turns = view.envelopes.filter((e) => e.type === 'turn.started');
      expect(turns.map((e) => (e.payload as { agentId: string }).agentId)).toEqual(['agent-0']);
    });

    it('suppresses ungraded sibling assistant.delta and thinking.delta when transcriptOnly is enabled while keeping roster hints', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      const sub = lc.addAgent('agent-0');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      const targetWithRoster: BroadcastTarget = {
        ...view.target,
        sendRosterHint: (envelope) => {
          view.envelopes.push(envelope);
        },
      };
      await bc.subscribe('s1', targetWithRoster, undefined, { main: 'delta' }, { transcriptOnly: true });

      sub.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      sub.bus.emit(agentEvent('assistant.delta', { turnId: 1, delta: 'unsubscribed-token' }));
      sub.bus.emit(agentEvent('thinking.delta', { turnId: 1, delta: 'unsubscribed-thought' }));
      await bc.getCursor('s1');

      const subTypes = view.envelopes
        .filter((e) => (e.payload as { agentId?: string }).agentId === 'agent-0')
        .map((e) => e.type);
      expect(subTypes).toContain('turn.started');
      expect(subTypes).not.toContain('assistant.delta');
      expect(subTypes).not.toContain('thinking.delta');
    });

    it('filters the replayed backlog by transcript grades', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      await bc.subscribe('s1', collectingTarget().target);
      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      await bc.getCursor('s1');
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      await bc.getCursor('s1');

      const unfiltered = await bc.getBufferedSince('s1', { seq: 1 });
      expect(unfiltered.events.map((e) => e.envelope.type)).toEqual([
        'event.session.work_changed',
        'turn.ended',
        'event.session.work_changed',
      ]);

      const filtered = await bc.getBufferedSince('s1', { seq: 1 }, undefined, { '*': 'delta' });
      expect(filtered.events.map((e) => e.envelope.type)).toEqual([
        'event.session.work_changed',
        'event.session.work_changed',
      ]);

      const offSpec = await bc.getBufferedSince('s1', { seq: 1 }, undefined, { '*': 'off' });
      expect(offSpec.events.map((e) => e.envelope.type)).toEqual(
        unfiltered.events.map((e) => e.envelope.type),
      );
    });

    it('unsubscribeTranscript detaches per agent: ops stop and legacy events resume for that agent only', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      const sub = lc.addAgent('agent-0');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      sub.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      await bc.getCursor('s1');
      expect(view.envelopes.map((e) => e.type)).not.toContain('turn.started');
      const opsBefore = transcriptEnvelopes(view.envelopes).filter((e) => e.type === 'transcript.ops');
      expect(new Set(opsBefore.map((e) => (e.payload as OpsPayload).agent_id))).toEqual(
        new Set(['main', 'agent-0']),
      );

      bc.unsubscribeTranscript('s1', view.target, ['main']);

      main.bus.emit(agentEvent('turn.started', { turnId: 2, origin: { kind: 'user' } }));
      sub.bus.emit(agentEvent('turn.started', { turnId: 2, origin: { kind: 'user' } }));
      await bc.getCursor('s1');

      const turns = view.envelopes.filter((e) => e.type === 'turn.started');
      expect(turns.map((e) => (e.payload as { agentId: string }).agentId)).toEqual(['main']);
      const opsAfter = transcriptEnvelopes(view.envelopes)
        .filter((e) => e.type === 'transcript.ops')
        .slice(opsBefore.length);
      expect(opsAfter.length).toBeGreaterThan(0);
      expect(new Set(opsAfter.map((e) => (e.payload as OpsPayload).agent_id))).toEqual(
        new Set(['agent-0']),
      );
    });

    it('unsubscribeTranscript without agent ids detaches the whole stream; a re-subscribe re-seeds', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);

      bc.unsubscribeTranscript('s1', view.target);

      main.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' } }));
      await bc.getCursor('s1');
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(1);
      expect(view.envelopes.map((e) => e.type)).toContain('turn.started');

      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' });
      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(2);
      expect(transcriptEnvelopes(view.envelopes).at(-1)!.type).toBe('transcript.reset');
    });

    it('unsubscribeTranscript is idempotent and never activates a session', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      expect(() => bc.unsubscribeTranscript('nope', view.target)).not.toThrow();
      expect(() => bc.unsubscribeTranscript('s1', view.target)).not.toThrow();
      await bc.subscribe('s1', view.target);
      expect(() => bc.unsubscribeTranscript('s1', view.target, ['main'])).not.toThrow();
    });

    it('unsubscribeTranscript cancels a pending deferred baseline', async () => {
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s1', lc);
      bc = makeBroadcasterWithTranscript();

      const view = collectingTarget();
      await bc.subscribe('s1', view.target, undefined, { '*': 'delta' }, { deferTranscriptReset: true });
      bc.unsubscribeTranscript('s1', view.target);
      await bc.flushTranscriptSeed('s1', view.target);

      expect(transcriptEnvelopes(view.envelopes)).toHaveLength(0);
    });
  });

  describe('attention_cursor projection and remote_connections global broadcast', () => {
    it('advances attention_cursor on turn.ended and interactions, repeats on identical completed turns, and ignores work_changed/cleanup/meta ticks', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      const workListeners: Array<(change: SessionActivityChangedEvent) => void> = [];
      const origOnDidChange = lc.workView.onDidChange.bind(lc.workView);
      vi.spyOn(lc.workView, 'onDidChange').mockImplementation((listener) => {
        workListeners.push(listener);
        return origOnDidChange(listener);
      });
      sessions.set('s1', lc);

      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);
      const subView = collectingTarget();
      await bc.subscribe('s1', subView.target);

      main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
      await bc.getCursor('s1');
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      const afterTurn1 = await bc.getCursor('s1');
      expect(afterTurn1.attentionSeq).toBeGreaterThan(0);
      expect(afterTurn1.seq).toBeGreaterThan(afterTurn1.attentionSeq);

      const turn1Work = globalView.envelopes.filter((e) => e.type === 'event.session.work_changed').at(-1);
      expect(turn1Work?.payload).toMatchObject({
        busy: false,
        last_turn_reason: 'completed',
        attention_cursor: { epoch: afterTurn1.epoch, seq: afterTurn1.attentionSeq },
      });

      workListeners[0]!({
        state: {
          busy: false,
          executing: false,
          cleanupPending: true,
          mainTurnActive: false,
          pendingInteraction: 'none',
          lastTurnReason: 'completed',
        },
        cause: 'background',
      });
      workListeners[0]!({
        state: {
          busy: false,
          executing: false,
          cleanupPending: false,
          mainTurnActive: false,
          pendingInteraction: 'none',
          lastTurnReason: 'completed',
        },
        cause: 'background',
      });
      eventBus.emit({
        type: 'session.meta.updated',
        payload: { sessionId: 's1', title: 'Renamed title', patch: { title: 'Renamed title' } },
      });
      const afterNoise = await bc.getCursor('s1');
      expect(afterNoise.seq).toBeGreaterThan(afterTurn1.seq);
      expect(afterNoise.attentionSeq).toBe(afterTurn1.attentionSeq);
      const noiseWork = globalView.envelopes.filter((e) => e.type === 'event.session.work_changed').at(-1);
      expect(noiseWork?.payload).toMatchObject({
        cleanup_pending: false,
        attention_cursor: { epoch: afterTurn1.epoch, seq: afterTurn1.attentionSeq },
      });

      main.bus.emit(agentEvent('turn.started', { turnId: 2 }));
      await bc.getCursor('s1');
      main.bus.emit(agentEvent('turn.ended', { turnId: 2, reason: 'completed' }));
      const afterTurn2 = await bc.getCursor('s1');
      expect(afterTurn2.attentionSeq).toBeGreaterThan(afterTurn1.attentionSeq);
      const turn2Work = globalView.envelopes.filter((e) => e.type === 'event.session.work_changed').at(-1);
      expect(turn2Work?.payload).toMatchObject({
        busy: false,
        last_turn_reason: 'completed',
        attention_cursor: { epoch: afterTurn2.epoch, seq: afterTurn2.attentionSeq },
      });

      lc.interactions.enqueue({
        id: 'a1',
        kind: 'approval',
        payload: { toolName: 'Bash', action: 'run', toolCallId: 'c1' },
      });
      const afterApproval1 = await bc.getCursor('s1');
      expect(afterApproval1.attentionSeq).toBeGreaterThan(afterTurn2.attentionSeq);
      expect(globalView.envelopes.filter((e) => e.type === 'event.session.work_changed').at(-1)?.payload).toMatchObject({
        pending_interaction: 'approval',
        attention_cursor: { epoch: afterApproval1.epoch, seq: afterApproval1.attentionSeq },
      });

      lc.interactions.enqueue({
        id: 'a2',
        kind: 'approval',
        payload: { toolName: 'Bash', action: 'run', toolCallId: 'c2' },
      });
      const afterApproval2 = await bc.getCursor('s1');
      expect(afterApproval2.attentionSeq).toBeGreaterThan(afterApproval1.attentionSeq);
      expect(globalView.envelopes.filter((e) => e.type === 'event.session.work_changed').at(-1)?.payload).toMatchObject({
        pending_interaction: 'approval',
        attention_cursor: { epoch: afterApproval2.epoch, seq: afterApproval2.attentionSeq },
      });

      lc.interactions.enqueue({
        id: 'q1',
        kind: 'question',
        payload: { questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }] },
      });
      const afterQuestion = await bc.getCursor('s1');
      expect(afterQuestion.attentionSeq).toBeGreaterThan(afterApproval2.attentionSeq);
      expect(globalView.envelopes.filter((e) => e.type === 'event.session.work_changed').at(-1)?.payload).toMatchObject({
        attention_cursor: { epoch: afterQuestion.epoch, seq: afterQuestion.attentionSeq },
      });
    });

    it('fans out event.remote_connections.changed globally to unsubscribed targets', async () => {
      const globalView = collectingTarget();
      bc.addGlobalTarget(globalView.target);

      eventBus.emit({
        type: 'event.remote_connections.changed',
        payload: { reason: 'paired', connection_id: 'conn-123' },
      });

      await vi.waitFor(() => {
        expect(globalView.envelopes.some((e) => e.type === 'event.remote_connections.changed')).toBe(true);
      });
      expect(globalView.envelopes.find((e) => e.type === 'event.remote_connections.changed')?.payload).toMatchObject({
        type: 'event.remote_connections.changed',
        reason: 'paired',
        connection_id: 'conn-123',
      });
    });

    it('rejects missing end seq on disk replay with journal_gap instead of accepting a short suffix', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);
      await bc.subscribe('s1', collectingTarget().target);

      main.bus.emit(agentEvent('turn.started', { turnId: 1 }));
      main.bus.emit(agentEvent('tool.call.started', { turnId: 1, toolCallId: 'c1', name: 'Read' }));
      main.bus.emit(agentEvent('turn.ended', { turnId: 1, reason: 'completed' }));
      const cursor = await bc.getCursor('s1');
      expect(cursor.seq).toBeGreaterThanOrEqual(3);

      await bc.close();
      const journalPath = join(dir, 's1.jsonl');
      const lines = (await readFile(journalPath, 'utf8')).trim().split('\n');
      const header = JSON.parse(lines[0]!) as Record<string, unknown>;
      header['last_seq'] = cursor.seq;
      const withoutLast = [JSON.stringify(header), ...lines.slice(1, -1)].join('\n') + '\n';
      await writeFile(journalPath, withoutLast, 'utf8');

      bc = new SessionEventBroadcaster({ eventsDir: dir, core: makeCore(sessions, eventBus, {}, lifecycleEvents) });
      const replay = await bc.getBufferedSince('s1', { seq: 0, epoch: cursor.epoch });
      expect(replay.resyncRequired).toBe('journal_gap');
      expect(replay.currentSeq).toBe(cursor.seq);
      expect(replay.events).toEqual([]);
    });

    it('judges oversized gaps per connection across transcript suppression, agent filters, detached agents, and unsuppressed events', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      const child = lc.addAgent('child-1');
      sessions.set('s1', lc);

      const modern = collectingTarget();
      await bc.subscribe('s1', modern.target, undefined, { '*': 'delta' });
      const startCursor = await bc.getCursor('s1');

      const hugeText = 'H'.repeat(300 * 1024);
      main.bus.emit(agentEvent('tool.result', { turnId: 1, toolCallId: 'c1', output: hugeText }));
      child.bus.emit(agentEvent('subagent.completed', { subagentId: 'child-1', taskId: 't1', receipt: hugeText }));
      const afterOversized = await bc.getCursor('s1');
      expect(afterOversized.seq).toBe(startCursor.seq + 2);

      const legacyReplay = await bc.getBufferedSince('s1', startCursor);
      expect(legacyReplay.resyncRequired).toBe('journal_gap');

      const modernReplay = await bc.getBufferedSince('s1', startCursor, undefined, { '*': 'delta' }, false, undefined, {
        wantsRosterHints: true,
      });
      expect(modernReplay.resyncRequired).toBe(false);
      expect(modernReplay.currentSeq).toBe(afterOversized.seq);
      expect(modernReplay.events).toEqual([]);
      expect(modernReplay.rosterHints?.some((h) => h.type === 'subagent.completed')).toBe(true);

      const offGradeReplay = await bc.getBufferedSince('s1', startCursor, undefined, { main: 'off', 'child-1': 'delta' });
      expect(offGradeReplay.resyncRequired).toBe('journal_gap');

      const detachedReplay = await bc.getBufferedSince(
        's1',
        startCursor,
        undefined,
        { main: 'off', 'child-1': 'delta' },
        true,
        new Set(['main']),
      );
      expect(detachedReplay.resyncRequired).toBe('journal_gap');

      const filteredOutMain = await bc.getBufferedSince(
        's1',
        startCursor,
        new Set(['child-1']),
        { 'child-1': 'delta' },
      );
      expect(filteredOutMain.resyncRequired).toBe(false);
      expect(filteredOutMain.currentSeq).toBe(afterOversized.seq);

      const beforeApproval = await bc.getCursor('s1');
      main.bus.emit(agentEvent('custom.unsuppressed', { data: hugeText }));
      const afterUnsuppressed = await bc.getCursor('s1');
      expect(afterUnsuppressed.seq).toBe(beforeApproval.seq + 1);
      const modernUnsuppressed = await bc.getBufferedSince('s1', beforeApproval, undefined, { '*': 'delta' });
      expect(modernUnsuppressed.resyncRequired).toBe('journal_gap');
    });

    it('bounds state.tail encoded bytes at 8 MiB and preserves authoritative contextView snapshot parity', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      let authoritativeMessages: Array<{ role: 'user' | 'assistant'; content: Array<{ type: 'text'; text: string }>; toolCalls: never[] }> = [];
      main.set(IAgentContextMemoryService, { get: () => authoritativeMessages });
      sessions.set('s1', lc);

      await bc.subscribe('s1', collectingTarget().target, undefined, { '*': 'delta' });

      const msg1 = { role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }], toolCalls: [] };
      authoritativeMessages = [msg1];
      main.bus.emit(agentEvent('context.spliced', { start: 0, deleteCount: 0, messages: [msg1] }));

      const snap = await bc.getSnapshotState('s1');
      expect(snap.contextMessageCount).toBe(1);
      expect(snap.contextMessages).toEqual([msg1]);
      expect(snap.contextMessages[0]).toBe(msg1);

      const medium = 'm'.repeat(120 * 1024);
      for (let i = 0; i < 90; i += 1) {
        main.bus.emit(agentEvent('tool.result', { turnId: 1, toolCallId: `c-${i}`, output: medium }));
      }
      await bc.flushSessionJournal('s1');
      const metrics = bc.getSessionJournalMetrics('s1');
      expect(metrics).toBeDefined();
      expect(metrics!.tailBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    });

    it('reports journal_gap rather than session_evicted to raw targets on oversized live drops and drops giant loop payloads on authoritative context', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      let authoritativeMessages: Array<{ role: 'user' | 'assistant'; content: Array<{ type: 'text'; text: string }>; toolCalls: never[] }> = [];
      main.set(IAgentContextMemoryService, { get: () => authoritativeMessages });
      sessions.set('s1', lc);

      const gapSignals: Array<{ epoch: string; seq: number; reason: string }> = [];
      const evictedSignals: Array<{ epoch: string; seq: number; reason?: string }> = [];
      const detach = await bc.attachRawSessionTarget('s1', {
        wantsDeltas: false,
        send: () => {},
        onGap: (info) => { gapSignals.push(info); },
        onEvicted: (info) => { evictedSignals.push(info); },
      });

      main.bus.emit(agentEvent('context.append_loop_event', {
        event: {
          type: 'tool.result',
          toolCallId: 'huge-loop-tc',
          output: 'L'.repeat(16 * 1024 * 1024),
        },
      }));
      main.bus.emit(agentEvent('tool.result', {
        turnId: 1,
        toolCallId: 'giant-raw-drop',
        output: 'Z'.repeat(16 * 1024 * 1024),
      }));
      await bc.flushSessionJournal('s1');

      expect(gapSignals.length).toBeGreaterThanOrEqual(1);
      expect(gapSignals[0]!.reason).toBe('journal_gap');
      expect(evictedSignals).toHaveLength(0);
      detach();
    });

    it('notifies GlobalRawTarget.onGap and records a global journal_gap when a global event has no live copy', async () => {
      const lc = new FakeLifecycle();
      const main = lc.addAgent('main');
      sessions.set('s1', lc);

      const globalGaps: Array<{ epoch: string; seq: number; sessionId?: string; hidden: boolean; reason: string }> = [];
      const globalEvents: Array<{ seq: number; type: string }> = [];
      const target = {
        send(envelope: { seq: number; type: string }) {
          globalEvents.push({ seq: envelope.seq, type: envelope.type });
        },
        onGap(info: { epoch: string; seq: number; sessionId?: string; hidden: boolean; reason: string }) {
          globalGaps.push(info);
        },
      };
      bc.addGlobalRawTarget(target);
      try {
        await bc.subscribe('s1', collectingTarget().target);
        const beforeSeq = globalEvents.at(-1)?.seq ?? 0;

        eventBus.emit({
          type: 'event.session.created',
          payload: { sessionId: 's1', session: { id: 's1', title: 'G'.repeat(16 * 1024 * 1024) } },
        });
        await vi.waitFor(async () => {
          await bc.flushSessionJournal('s1');
          expect(globalGaps.length).toBeGreaterThanOrEqual(1);
        });
        expect(globalGaps[0]!.reason).toBe('journal_gap');
        expect(globalGaps[0]!.sessionId).toBe('s1');

        const buffered = bc.getGlobalBufferedSince({ seq: beforeSeq, epoch: globalGaps[0]!.epoch }, 's1');
        expect(buffered.resyncRequired).toBe('journal_gap');
      } finally {
        bc.removeGlobalRawTarget(target);
      }
    });

    it('bounds default total tail budget by pointer-cage mode and evicts oldest/inactive session tails across sessions', async () => {
      expect(defaultMaxTotalTailBytes(true)).toBe(32 * 1024 * 1024);
      expect(defaultMaxTotalTailBytes(true)).toBe(SHARED_CAGE_MAX_TOTAL_TAIL_BYTES);
      expect(defaultMaxTotalTailBytes(false)).toBe(96 * 1024 * 1024);
      expect(defaultMaxTotalTailBytes(false)).toBe(DEFAULT_MAX_TOTAL_TAIL_BYTES);

      const boundedEventsDir = await mkdtemp(join(tmpdir(), 'kap-bc-global-tail-'));
      const boundedBc = new SessionEventBroadcaster({
        eventsDir: boundedEventsDir,
        core: makeCore(sessions, eventBus),
        maxTotalTailBytes: 1200,
      });
      try {
        const lc1 = new FakeLifecycle();
        const main1 = lc1.addAgent('main');
        const lc2 = new FakeLifecycle();
        const main2 = lc2.addAgent('main');
        const lc3 = new FakeLifecycle();
        const main3 = lc3.addAgent('main');
        sessions.set('s-tail-1', lc1);
        sessions.set('s-tail-2', lc2);
        sessions.set('s-tail-3', lc3);

        const t1 = collectingTarget();
        const t2 = collectingTarget();
        const t3 = collectingTarget();
        await boundedBc.subscribe('s-tail-1', t1.target);
        await boundedBc.subscribe('s-tail-2', t2.target);
        await boundedBc.subscribe('s-tail-3', t3.target);
        boundedBc.unsubscribe('s-tail-1', t1.target);

        main1.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' }, prompt: 'A'.repeat(400) }));
        main2.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' }, prompt: 'B'.repeat(400) }));
        await boundedBc.flushSessionJournal('s-tail-1');
        await boundedBc.flushSessionJournal('s-tail-2');

        main3.bus.emit(agentEvent('turn.started', { turnId: 1, origin: { kind: 'user' }, prompt: 'C'.repeat(600) }));
        await boundedBc.flushSessionJournal('s-tail-3');

        expect(boundedBc.getTotalTailBytes()).toBeLessThanOrEqual(1200);
        expect(boundedBc.getSessionJournalMetrics('s-tail-1')?.tailCount ?? 0).toBe(0);
        expect(boundedBc.getSessionJournalMetrics('s-tail-3')?.tailCount ?? 0).toBeGreaterThan(0);
      } finally {
        await boundedBc.close();
        await rm(boundedEventsDir, { recursive: true, force: true, maxRetries: 5 });
      }
    });

    it('logs a privacy-safe structured warning through pino when a raw target onEvicted callback throws and still notifies remaining targets', async () => {
      const { pino } = await import('pino');
      const rawLines: string[] = [];
      const logger = pino(
        { level: 'warn', base: { name: 'kimi-server-v2' } },
        { write: (chunk: string) => { rawLines.push(chunk); } },
      );
      const customDir = await mkdtemp(join(tmpdir(), 'kap-bc-evict-log-'));
      const customBc = new SessionEventBroadcaster({
        eventsDir: customDir,
        core: makeCore(sessions, eventBus),
        logger,
      });
      try {
        const lc = new FakeLifecycle();
        lc.addAgent('main');
        sessions.set('s-evict-log', lc);

        const evictedSecond: Array<{ epoch: string; seq: number }> = [];
        const boom = Object.assign(new TypeError('secret-evict-payload'), {
          code: 'ERR_EVICT_TEST',
          path: '/private/secret/file.jsonl',
        });
        await customBc.attachRawSessionTarget('s-evict-log', {
          wantsDeltas: false,
          send: () => {},
          onEvicted: () => { throw boom; },
        });
        await customBc.attachRawSessionTarget('s-evict-log', {
          wantsDeltas: false,
          send: () => {},
          onEvicted: (info) => { evictedSecond.push(info); },
        });

        await customBc.close();

        expect(evictedSecond).toHaveLength(1);
        const joined = rawLines.join('\n');
        expect(joined).not.toContain('secret-evict-payload');
        expect(joined).not.toContain('/private/secret/file.jsonl');
        const parsed = rawLines.map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(parsed).toContainEqual(expect.objectContaining({
          sessionId: 's-evict-log',
          errorName: 'TypeError',
          errorCode: 'ERR_EVICT_TEST',
          msg: 'raw session target onEvicted callback failed',
        }));
      } finally {
        await rm(customDir, { recursive: true, force: true, maxRetries: 5 });
      }
    });

    it('logs a privacy-safe structured warning through pino and falls back to ISessionIndex when live ISessionContext lookup throws during plugin topic publish', async () => {
      const { pino } = await import('pino');
      const rawLines: string[] = [];
      const logger = pino(
        { level: 'warn', base: { name: 'kimi-server-v2' } },
        { write: (chunk: string) => { rawLines.push(chunk); } },
      );
      const customDir = await mkdtemp(join(tmpdir(), 'kap-bc-plugin-ctx-log-'));
      const lc = new FakeLifecycle();
      lc.addAgent('main');
      sessions.set('s-plugin-ctx', lc);
      const disposedError = new Error('InstantiationService has been disposed');
      const baseCore = makeCore(sessions, eventBus);
      const originalManager = baseCore.accessor.get(ISessionManager) as {
        getLive?: (id: string) => ISessionScopeHandle | undefined;
        get?: (id: string) => ISessionScopeHandle | undefined;
      };
      const wrapLive = (handle: ISessionScopeHandle | undefined): ISessionScopeHandle | undefined => {
        if (handle === undefined) return undefined;
        return {
          ...handle,
          accessor: {
            get: (token: unknown) => {
              if (token === ISessionContext) throw disposedError;
              return handle.accessor.get(token as never);
            },
          },
        } as unknown as ISessionScopeHandle;
      };
      const pluginPort = {
        resolveWsTopic: (pluginId: string, topic: string) => (
          pluginId === 'demo-plugin' && topic === 'updates'
            ? { pluginId: 'demo-plugin', topic: 'updates', scopeAcl: 'session' as const }
            : undefined
        ),
      };
      const coreWithDisposedContext = {
        accessor: {
          get: (token: unknown) => {
            if (token === ISessionManager) {
              return {
                ...originalManager,
                getLive: (id: string) => wrapLive(originalManager.getLive?.(id)),
                get: (id: string) => wrapLive(originalManager.get?.(id)),
              };
            }
            if (token === ISessionIndex) {
              return {
                get: async (id: string) => (id === 's-plugin-ctx' ? { id, workspaceId: 'ws-fallback', updatedAt: 1 } : undefined),
              };
            }
            if (token === IPluginExtensionPortRegistry) return pluginPort;
            if (token === IPluginService) {
              return {
                listPlugins: async () => [{ id: 'demo-plugin', enabled: true, state: 'ok', scope: 'global' }],
              };
            }
            return baseCore.accessor.get(token as never);
          },
        },
      } as unknown as Scope;

      const customBc = new SessionEventBroadcaster({
        eventsDir: customDir,
        core: coreWithDisposedContext,
        logger,
      });
      try {
        const view = collectingTarget();
        await customBc.subscribe('s-plugin-ctx', view.target);
        const published = await customBc.publishPluginTopicEvent({
          pluginId: 'demo-plugin',
          topic: 'updates',
          sessionId: 's-plugin-ctx',
          payload: { ok: true },
        });
        expect(published).toBe(true);
        const parsed = rawLines.map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(parsed).toContainEqual(expect.objectContaining({
          sessionId: 's-plugin-ctx',
          errorName: 'Error',
          errorKind: 'disposed',
          msg: 'live session context lookup failed while resolving plugin workspace; falling back to session index',
        }));
        expect(view.envelopes.some((env) => env.type === 'event.plugin.topic')).toBe(true);
      } finally {
        await customBc.close();
        await rm(customDir, { recursive: true, force: true, maxRetries: 5 });
      }
    });
  });
});
