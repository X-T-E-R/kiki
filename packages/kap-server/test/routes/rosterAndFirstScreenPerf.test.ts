import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IAgentActivityView,
  IAgentLifecycleService,
  IAtomicDocumentStore,
  IEventService,
  IFileSystemStorageService,
  ISessionIndex,
  ISessionManager,
  ISessionMetadata,
  type AgentMeta,
  type SessionMeta,
} from '@kiki/agent-core-v2';
import { FileStorageService } from '@kiki/agent-core-v2/persistence/backends/node-fs/fileStorageService';
import { JsonAtomicDocumentStore } from '@kiki/agent-core-v2/persistence/backends/node-fs/atomicDocumentStore';
import { readResumeRecord, writeResumeRecord } from '@kiki/agent-core-v2/session/dispatch/resume';
import { SessionMetadata } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetadataService';
import { SessionStateService } from '@kiki/agent-core-v2/session/state/sessionStateService';
import type { SnapshotSubagent } from '@kiki/protocol';
import { sessionAgentCounts } from '../../src/routes/sessionAgentCounts';
import {
  enrichSnapshotSubagents,
  orderSnapshotSubagents,
  SessionAgentRosterIndex,
  sessionAgentRoster,
} from '../../src/routes/sessionAgentRoster';
import { searchSessionSubagents } from '../../src/routes/snapshot';
import { collectCanonicalSessionSources } from '../../src/services/portableSpace/liveSpace';
import { readColdSessionMeta } from '../../src/services/snapshot/coldSessionMeta';
import { TranscriptService } from '../../src/services/transcript/transcriptService';
import { boundedEntity } from '../../src/transport/klient/boundedContent';
import { timeSessionViewPhase } from '../../src/transport/klient/sessionViewTiming';
import { SessionEventBroadcaster, type BroadcastDelivery, type BroadcastTarget } from '../../src/transport/ws/v1/sessionEventBroadcaster';
import { SessionEventJournal, type EventEnvelope } from '../../src/transport/ws/v1/sessionEventJournal';

function buildMeta(count: number): SessionMeta {
  const agents: Record<string, AgentMeta> = {
    main: { model: 'example/main' },
  };
  const baseTime = 1_700_000_000_000;
  for (let i = 1; i <= count; i += 1) {
    agents[`agent-${i}`] = {
      model: 'example/worker',
      displayName: 'worker',
      status: i % 10 === 0 ? 'failed' : 'completed',
      createdAt: baseTime + i * 1000,
      completedAt: baseTime + i * 1000 + 500,
      resultSummary: `result-${i}`,
    };
  }
  return {
    id: 'session-roster-perf',
    version: 2,
    createdAt: baseTime,
    updatedAt: baseTime + count * 1000,
    archived: false,
    custom: {},
    agents,
  };
}

function buildMultiTurnWire(turnCount: number, payloadCharsPerTurn: number): string {
  const lines: string[] = [
    JSON.stringify({ type: 'metadata', version: 1, sessionId: 's-tail', agentId: 'main', time: 1_700_000_000_000 }),
  ];
  for (let i = 1; i <= turnCount; i += 1) {
    const turnId = `t${i}`;
    lines.push(JSON.stringify({
      type: 'turn.prompt',
      turnId,
      promptId: `p-${i}`,
      message: { role: 'user', content: [{ type: 'text', text: `prompt-${i}` }], toolCalls: [] },
      time: 1_700_000_000_000 + i * 1000,
    }));
    lines.push(JSON.stringify({
      type: 'context.append_loop_event',
      turnId,
      event: { type: 'step.begin', uuid: `step-${i}` },
      time: 1_700_000_000_000 + i * 1000 + 10,
    }));
    lines.push(JSON.stringify({
      type: 'context.append_loop_event',
      turnId,
      event: { type: 'content.part', stepUuid: `step-${i}`, part: { type: 'text', text: `answer-${i}-${'x'.repeat(payloadCharsPerTurn)}` } },
      time: 1_700_000_000_000 + i * 1000 + 20,
    }));
    lines.push(JSON.stringify({
      type: 'context.append_loop_event',
      turnId,
      event: { type: 'step.end', uuid: `step-${i}` },
      time: 1_700_000_000_000 + i * 1000 + 30,
    }));
    lines.push(JSON.stringify({
      type: 'turn.ended',
      turnId,
      reason: 'completed',
      time: 1_700_000_000_000 + i * 1000 + 40,
    }));
  }
  return `${lines.join('\n')}\n`;
}

describe('SessionAgentRosterIndex incremental projection, unified counting (S2), and atomic snapshot revision safety (F5)', () => {
  it.each([64, 1788, 3576] as const)('updates 1 dirty agent in O(1)/O(log N) with exact parity against full rebuild at %i scale', (count) => {
    const meta = buildMeta(count);
    const index = new SessionAgentRosterIndex(meta.id);
    const emptyRuntime = new Map();
    const emptyToolCounts = new Map<string, number>();

    const initial = index.sync({
      meta,
      metadataAgentsRev: 1,
      tracked: [],
      runtime: emptyRuntime,
      toolCallCounts: emptyToolCounts,
    });
    expect(initial.fullRebuild).toBe(true);
    expect(initial.projectedCount).toBe(count);

    const baselineFull = orderSnapshotSubagents(
      enrichSnapshotSubagents(sessionAgentRoster(meta.id, meta), meta.agents, emptyToolCounts),
    );
    expect(initial.subagents.map((row) => row.id)).toEqual(baselineFull.map((row) => row.id));
    expect(initial.counts).toEqual(sessionAgentCounts(meta.agents, baselineFull));

    const targetId = `agent-${Math.floor(count / 2)}`;
    const sameOrderAgents = {
      ...meta.agents!,
      [targetId]: { ...meta.agents![targetId]!, resultSummary: 'updated-summary-only' },
    };
    const metaSameOrder: SessionMeta = { ...meta, agents: sameOrderAgents };

    const incStartedAt = performance.now();
    const sameOrderResult = index.sync({
      meta: metaSameOrder,
      metadataAgentsRev: 2,
      changedMetadataAgentIds: [targetId],
      tracked: [],
      runtime: emptyRuntime,
      toolCallCounts: emptyToolCounts,
    });
    const incMs = performance.now() - incStartedAt;

    expect(sameOrderResult.fullRebuild).toBe(false);
    expect(sameOrderResult.projectedCount).toBe(1);
    expect(sameOrderResult.orderChanged).toBe(false);
    expect(sameOrderResult.orderRevision).toBe(initial.orderRevision);
    expect(sameOrderResult.byId.get(targetId)?.output_preview).toBe('updated-summary-only');

    const boundedBefore = boundedEntity({ subagents: initial.subagents }, { kind: 'snapshot', id: '' }, 128 * 1024, undefined, 'head', 16);
    const boundedAfter = boundedEntity({ subagents: sameOrderResult.subagents }, { kind: 'snapshot', id: '' }, 128 * 1024, undefined, 'head', 16);
    expect(boundedBefore.contentRefs?.[0]?.revision).toBeDefined();
    expect(boundedAfter.contentRefs?.[0]?.revision).toBe(boundedBefore.contentRefs?.[0]?.revision);

    const activeRuntime = new Map([
      [targetId, {
        lifecycle: 'ready' as const,
        turn: {
          turnId: 1,
          origin: { kind: 'user' as const },
          phase: 'running' as const,
          step: 0,
          ending: false,
          pendingApprovals: [],
          activeToolCalls: [],
          since: 1_800_000_000_000,
        },
        background: [],
        model: 'example/worker',
      }],
    ]);
    const promoted = index.sync({
      meta: metaSameOrder,
      metadataAgentsRev: 2,
      changedMetadataAgentIds: [],
      tracked: [],
      runtime: activeRuntime,
      toolCallCounts: emptyToolCounts,
    });
    expect(promoted.fullRebuild).toBe(false);
    expect(promoted.projectedCount).toBe(1);
    expect(promoted.orderChanged).toBe(true);
    expect(promoted.subagents[0]?.id).toBe(targetId);

    const fullPromoted = orderSnapshotSubagents(
      enrichSnapshotSubagents(
        sessionAgentRoster(meta.id, metaSameOrder, [], activeRuntime),
        metaSameOrder.agents,
        emptyToolCounts,
      ),
    );
    expect(promoted.subagents.map((row) => row.id)).toEqual(fullPromoted.map((row) => row.id));
    expect(promoted.counts).toEqual(sessionAgentCounts(metaSameOrder.agents, fullPromoted));
    expect(incMs).toBeLessThan(200);
  });

  it('ignores out-of-order stale metadata revisions and captures snapshot+revision atomically across async gaps (F5)', async () => {
    const base = buildMeta(16);
    const index = new SessionAgentRosterIndex(base.id);
    const emptyRuntime = new Map();
    const emptyToolCounts = new Map<string, number>();

    const rev2Meta: SessionMeta = {
      ...base,
      agents: {
        ...base.agents!,
        'agent-1': { ...base.agents!['agent-1']!, userLabel: 'new-name' },
      },
    };
    const rev1Meta: SessionMeta = {
      ...base,
      agents: {
        ...base.agents!,
        'agent-1': { ...base.agents!['agent-1']!, userLabel: 'old-name' },
      },
    };

    const newer = index.sync({
      meta: rev2Meta,
      metadataAgentsRev: 2,
      tracked: [],
      runtime: emptyRuntime,
      toolCallCounts: emptyToolCounts,
    });
    expect(newer.byId.get('agent-1')?.label).toBe('new-name');
    expect(index.currentAgentsRevision).toBe(2);

    const stale = index.sync({
      meta: rev1Meta,
      metadataAgentsRev: 1,
      tracked: [],
      runtime: emptyRuntime,
      toolCallCounts: emptyToolCounts,
    });
    expect(stale.byId.get('agent-1')?.label).toBe('old-name');
    expect(index.currentAgentsRevision).toBe(2);

    const unchanged = index.sync({
      meta: rev2Meta,
      metadataAgentsRev: 2,
      changedMetadataAgentIds: [],
      tracked: [],
      runtime: emptyRuntime,
      toolCallCounts: emptyToolCounts,
    });
    expect(unchanged.byId.get('agent-1')?.label).toBe('new-name');

    let currentRev = 1;
    let currentMeta = rev1Meta;
    const changedByRev = new Map<number, string[]>();
    const metadata = {
      ready: Promise.resolve(),
      snapshot: () => currentMeta,
      agentsRevision: () => currentRev,
      getChangedAgentIdsSince: (sinceRev: number) => {
        const ids = new Set<string>();
        for (let r = sinceRev + 1; r <= currentRev; r += 1) {
          for (const id of changedByRev.get(r) ?? []) ids.add(id);
        }
        return [...ids];
      },
    };
    const liveHandle = {
      id: base.id,
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionMetadata) return metadata;
          if (token === IAgentLifecycleService) {
            return {
              list: () => [{
                id: 'agent-1',
                accessor: {
                  get: (agentToken: unknown) => {
                    if (agentToken === IAgentActivityView) {
                      return { state: () => ({ lifecycle: 'closed', background: [] }) };
                    }
                    return undefined;
                  },
                },
              }],
            };
          }
          return undefined;
        },
      },
    };
    const core = {
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionManager) return { get: (id: string) => (id === base.id ? liveHandle : undefined) };
          return undefined;
        },
      },
    } as never;

    let mutateMidCapture = true;
    const fakeBroadcaster = {
      getSnapshotState: async <T>(
        _sessionId: string,
        opts: { capture?: () => Promise<T> },
      ) => {
        const captured = opts.capture === undefined ? undefined : await opts.capture();
        if (mutateMidCapture) {
          mutateMidCapture = false;
          currentRev = 2;
          currentMeta = rev2Meta;
          changedByRev.set(2, ['agent-1']);
        }
        return { captured, subagents: [] as readonly SnapshotSubagent[] };
      },
      getMaterializedTranscriptToolCallCounts: () => new Map<string, number>(),
    } as never;

    const first = await searchSessionSubagents(core, fakeBroadcaster, base.id, { agent_id: 'agent-1' });
    expect(first.items[0]?.label).toBe('old-name');

    const second = await searchSessionSubagents(core, fakeBroadcaster, base.id, { agent_id: 'agent-1' });
    expect(second.items[0]?.label).toBe('new-name');
  });
});

describe('Cold overlay consistency across transcript/subagents/export (F4-server), shared first-screen tail (S2), and real journal WS reconnect pre-emit (F7)', () => {
  const dirs: string[] = [];
  const services: TranscriptService[] = [];
  const broadcasters: SessionEventBroadcaster[] = [];

  afterEach(async () => {
    for (const broadcaster of broadcasters.splice(0)) await broadcaster.close();
    for (const service of services.splice(0)) service.dispose();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function setupWireSession() {
    const dir = await mkdtemp(join(tmpdir(), 'kap-first-screen-'));
    dirs.push(dir);
    const sessionsDir = join(dir, 'sessions', 'ws-1', 's-tail');
    const agentDir = join(sessionsDir, 'agents', 'main');
    await mkdir(agentDir, { recursive: true });
    const wirePath = join(agentDir, 'wire.jsonl');
    await writeFile(wirePath, buildMultiTurnWire(45, 32_000), 'utf8');
    const meta: SessionMeta = {
      id: 's-tail',
      version: 2,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
      archived: false,
      custom: {},
      agents: { main: { model: 'example/m1' } },
    };
    await writeFile(join(sessionsDir, 'state.json'), JSON.stringify(meta), 'utf8');
    return { dir, sessionsDir, wirePath };
  }

  it('keeps /transcript cold roster, /subagents cold metadata, and portable liveSpace export consistent over overlay + external dispatchResume (F4-server)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kap-f4-overlay-'));
    dirs.push(dir);
    const storage = new FileStorageService(dir);
    const docs = new JsonAtomicDocumentStore(storage);
    const scope = 'sessions/ws-1/s-f4';
    const baseAgents: Record<string, AgentMeta> = { main: { model: 'example/main' } };
    for (let i = 1; i <= 63; i += 1) {
      baseAgents[`agent-${i}`] = {
        model: 'example/worker',
        displayName: 'old-base-name',
        status: 'completed',
        createdAt: 1_700_000_000_000 + i,
        completedAt: 1_700_000_000_500 + i,
      };
    }
    await docs.set(scope, 'state.json', {
      id: 's-f4',
      version: 2,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_999,
      archived: false,
      custom: {},
      agents: baseAgents,
    });

    const sessionMetadata = new SessionMetadata(
      new SessionStateService(),
      {
        sessionId: 's-f4',
        workspaceId: 'ws-1',
        cwd: '/tmp/ws-1',
        ephemeral: false,
        metaScope: scope,
        isPrivate: () => false,
      } as never,
      docs,
      { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      {
        onMetadataWrite: vi.fn(),
        onSessionCreated: vi.fn(),
        onSessionDeleted: vi.fn(),
      } as never,
      { current: undefined, onDidChange: () => ({ dispose: () => {} }) } as never,
      { current: storage, onDidChange: () => ({ dispose: () => {} }) } as never,
    );
    await sessionMetadata.ready;
    await sessionMetadata.updateAgent('agent-1', (current) => ({ ...current, displayName: 'overlay-name' }));
    const largePrompt = `portable-resume-${'R'.repeat(6000)}`;
    await writeResumeRecord(sessionMetadata, 'agent-1', {
      operationId: 'op-export',
      fingerprint: 'fp-export',
      request: { kind: 'prompt', prompt: largePrompt, promptId: 'resume-prompt:op-export' },
      switchInput: { operationId: 'op-export', mode: 'direct' },
      state: 'accepted',
      createdAt: 1_700_000_001_000,
      retentionVersion: 1,
    });

    const coreWithStore = {
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionManager) return { get: () => undefined, ephemeralEntry: () => undefined };
          if (token === ISessionIndex) return { get: async () => ({ id: 's-f4', workspaceId: 'ws-1' }) };
          if (token === IFileSystemStorageService) return storage;
          if (token === IAtomicDocumentStore) return docs;
          return undefined;
        },
      },
    } as never;
    const coreFsOnly = {
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionManager) return { get: () => undefined, ephemeralEntry: () => undefined };
          if (token === ISessionIndex) return { get: async () => ({ id: 's-f4', workspaceId: 'ws-1' }) };
          return undefined;
        },
      },
    } as never;

    const serviceWithStore = new TranscriptService({ core: coreWithStore, homeDir: dir });
    const serviceFsOnly = new TranscriptService({ core: coreFsOnly, homeDir: dir });
    services.push(serviceWithStore, serviceFsOnly);

    const subagentColdMeta = await readColdSessionMeta(coreWithStore, 'ws-1', 's-f4');
    const rosterFromStore = await serviceWithStore.readColdRoster('s-f4');
    const rosterFromFs = await serviceFsOnly.readColdRoster('s-f4');

    expect(subagentColdMeta?.agents?.['agent-1']?.displayName).toBe('overlay-name');
    expect(rosterFromStore?.find((entry) => entry.agentId === 'agent-1')?.label).toBe('overlay-name');
    expect(rosterFromFs?.find((entry) => entry.agentId === 'agent-1')?.label).toBe('overlay-name');

    const exportedSources = await collectCanonicalSessionSources(
      {
        bootstrap: {
          sessionsDir: join(dir, 'sessions'),
          scope: (domain: string) => domain,
        },
        sessions: {
          get: () => undefined,
          isEphemeral: () => false,
        },
        index: {
          status: () => ({ state: 'ready' }) as never,
          prepare: async () => ({ state: 'ready' }) as never,
          get: async (id: string) =>
            id === 's-f4'
              ? { id: 's-f4', workspaceId: 'ws-1', cwd: '/tmp/ws-1', createdAt: 1, updatedAt: 2, archived: false, private: false }
              : undefined,
          listRecent: async () => ({ items: [] }),
          reconcileNow: async () => {},
        },
        logs: {
          flush: async () => {},
        },
        storage,
      },
      { mode: 'ids', sessionIds: ['s-f4'] },
    );

    const stateSource = exportedSources.find((entry) => entry.relativePath === 'state.json');
    expect(stateSource?.bytes).toBeDefined();
    const exportedState = JSON.parse(stateSource!.bytes!.toString('utf8')) as SessionMeta & {
      agentOverlayCompactedRevision?: unknown;
    };
    expect(exportedState.agents?.['agent-1']?.displayName).toBe('overlay-name');
    expect(exportedState.agentOverlayCompactedRevision).toBeUndefined();
    const inlinedResume = readResumeRecord(exportedState.agents?.['agent-1'], 'op-export');
    expect(inlinedResume?.request?.kind).toBe('prompt');
    if (inlinedResume?.request?.kind === 'prompt') {
      expect(inlinedResume.request.prompt).toBe(largePrompt);
    }
  });

  it('shares one coldWindowFlights leader across concurrent first-screen reads, isolates single-waiter aborts, emits sub-stage timings, and invalidates on truncation (S2)', async () => {
    const { dir, wirePath } = await setupWireSession();
    const core = {
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionManager) return { get: () => undefined, ephemeralEntry: () => undefined };
          if (token === ISessionIndex) return { get: async () => ({ id: 's-tail', workspaceId: 'ws-1' }) };
          return undefined;
        },
      },
    } as never;
    const service = new TranscriptService({
      core,
      homeDir: dir,
    });
    services.push(service);

    const timingRecords: Array<Record<string, unknown>> = [];
    const listener = (message: unknown): void => {
      if (message !== null && typeof message === 'object') {
        timingRecords.push(message as Record<string, unknown>);
      }
    };
    subscribe('kiki.session-view.timing', listener);
    try {
      const [first, second] = await Promise.all([
        timeSessionViewPhase('first_screen_tail_1', { sessionId: 's-tail', agentId: 'main' }, () =>
          service.readColdPageSnapshot('s-tail', 'main', (snap) => snap, undefined, false, undefined, false, true)),
        timeSessionViewPhase('first_screen_tail_2', { sessionId: 's-tail', agentId: 'main' }, () =>
          service.readColdPageSnapshot('s-tail', 'main', (snap) => snap, undefined, false, undefined, false, true)),
      ]);
      expect(first?.items.length).toBeGreaterThan(0);
      expect(second?.items.length).toBe(first?.items.length);

      const stats = service.memoryReport().coldReads;
      expect(stats.completed).toBe(1);
      expect(stats.shared).toBeGreaterThanOrEqual(1);

      const leaderRecord = timingRecords.find((record) => record['flightRole'] === 'leader' && typeof record['tailOpenMs'] === 'number');
      expect(leaderRecord).toBeDefined();
      expect(typeof leaderRecord?.['tailOpenMs']).toBe('number');
      expect(typeof leaderRecord?.['tailLockMs']).toBe('number');
      expect(typeof leaderRecord?.['tailProofMs']).toBe('number');
      expect(typeof leaderRecord?.['tailReadAtMs']).toBe('number');
      expect(typeof leaderRecord?.['tailYieldMs']).toBe('number');
      expect(typeof leaderRecord?.['tailYieldCount']).toBe('number');
      expect(typeof leaderRecord?.['tailScanMs']).toBe('number');
      expect(typeof leaderRecord?.['tailScanWallMs']).toBe('number');

      await truncate(wirePath, 0);
      await writeFile(wirePath, buildMultiTurnWire(46, 32_000), 'utf8');
      const waiter1Abort = new AbortController();
      const abortingRead = service.readColdPageSnapshot('s-tail', 'main', (snap) => snap, waiter1Abort.signal, false, undefined, false, true);
      const survivingRead = service.readColdPageSnapshot('s-tail', 'main', (snap) => snap, undefined, false, undefined, false, true);
      setTimeout(() => {
        waiter1Abort.abort(new DOMException('waiter 1 cancelled', 'AbortError'));
      }, 2);
      const [abortOutcome, survivor] = await Promise.all([
        abortingRead.then(() => 'resolved', () => 'aborted'),
        survivingRead,
      ]);
      expect(abortOutcome).toBe('aborted');
      expect(survivor?.items.length).toBeGreaterThan(0);
      expect(service.memoryReport().coldReads.completed).toBe(2);

      const truncatedWire = buildMultiTurnWire(2, 128);
      await truncate(wirePath, 0);
      await writeFile(wirePath, truncatedWire, 'utf8');
      const afterTruncate = await service.readColdPageSnapshot('s-tail', 'main', (snap) => snap, undefined, false, undefined, false, true);
      expect(afterTruncate?.items.filter((item) => item.kind === 'turn')).toHaveLength(2);
    } finally {
      unsubscribe('kiki.session-view.timing', listener);
    }
  });

  it('pre-emits only on first open or real matching SessionEventJournal epoch, suppresses mismatched/missing-header reconnects, and aborts its own waiter on supersede (F7)', async () => {
    const { dir } = await setupWireSession();
    let releaseAcquire!: () => void;
    let acquireGate = new Promise<void>((resolve) => { releaseAcquire = resolve; });
    const resetAcquireGate = (): void => {
      acquireGate = new Promise<void>((resolve) => { releaseAcquire = resolve; });
    };

    const manager = {
      get: () => undefined,
      ephemeralEntry: () => undefined,
      acquire: vi.fn(async (id: string, _reason: string, _opts?: unknown, signal?: AbortSignal) => {
        if (id !== 's-tail') return undefined;
        await new Promise<void>((resolve, reject) => {
          const onAbort = (): void => { reject(signal?.reason ?? new DOMException('Aborted', 'AbortError')); };
          signal?.addEventListener('abort', onAbort, { once: true });
          void acquireGate.then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return undefined;
      }),
    };
    const core = {
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionManager) return manager;
          if (token === ISessionIndex) return { get: async () => ({ id: 's-tail', workspaceId: 'ws-1' }) };
          if (token === IEventService) return { subscribe: () => ({ dispose: () => {} }) };
          return undefined;
        },
      },
    } as never;

    const transcriptService = new TranscriptService({
      core,
      homeDir: dir,
    });
    services.push(transcriptService);

    const eventsDir = join(dir, 'events');
    const broadcaster = new SessionEventBroadcaster({
      core,
      eventsDir,
      transcriptService,
    });
    broadcasters.push(broadcaster);

    const sentFirstOpen: Array<{ envelope: EventEnvelope; delivery?: BroadcastDelivery }> = [];
    const targetFirstOpen: BroadcastTarget = {
      send: (envelope, delivery) => { sentFirstOpen.push({ envelope, delivery }); },
    };
    const subFirstOpen = broadcaster.subscribe('s-tail', targetFirstOpen, undefined, { main: 'delta' });
    await vi.waitFor(() => {
      expect(sentFirstOpen.some((entry) => entry.envelope.type === 'transcript.reset' && entry.delivery === 'immediate')).toBe(true);
    }, { timeout: 3000 });
    releaseAcquire();
    await subFirstOpen;

    resetAcquireGate();
    const sentMissingJournal: Array<{ envelope: EventEnvelope; delivery?: BroadcastDelivery }> = [];
    const targetMissingJournal: BroadcastTarget = {
      send: (envelope, delivery) => { sentMissingJournal.push({ envelope, delivery }); },
    };
    const subMissingJournal = broadcaster.subscribe('s-tail', targetMissingJournal, undefined, { main: 'delta' }, {
      deferTranscriptReset: true,
      expectedEpoch: 'old-client-epoch',
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sentMissingJournal.filter((entry) => entry.envelope.type === 'transcript.reset')).toHaveLength(0);
    releaseAcquire();
    await subMissingJournal;

    await mkdir(eventsDir, { recursive: true });
    const journalPath = join(eventsDir, 's-tail.jsonl');
    const journal = await SessionEventJournal.open(journalPath);
    const realEpoch = journal.epoch;
    const seq = journal.nextSeq();
    journal.append(seq, {
      type: 'turn.started',
      seq,
      epoch: realEpoch,
      session_id: 's-tail',
      timestamp: new Date().toISOString(),
      payload: { turn_id: 1 },
    });
    await journal.close();

    resetAcquireGate();
    const sentMatchingEpoch: Array<{ envelope: EventEnvelope; delivery?: BroadcastDelivery }> = [];
    const targetMatchingEpoch: BroadcastTarget = {
      send: (envelope, delivery) => { sentMatchingEpoch.push({ envelope, delivery }); },
    };
    const subMatching = broadcaster.subscribe('s-tail', targetMatchingEpoch, undefined, { main: 'delta' }, {
      deferTranscriptReset: true,
      expectedEpoch: realEpoch,
    });
    await vi.waitFor(() => {
      expect(sentMatchingEpoch.some((entry) => entry.envelope.type === 'transcript.reset' && entry.delivery === 'immediate')).toBe(true);
    }, { timeout: 3000 });
    releaseAcquire();
    await subMatching;

    resetAcquireGate();
    const sentMismatchedEpoch: Array<{ envelope: EventEnvelope; delivery?: BroadcastDelivery }> = [];
    const targetMismatchedEpoch: BroadcastTarget = {
      send: (envelope, delivery) => { sentMismatchedEpoch.push({ envelope, delivery }); },
    };
    const subMismatch = broadcaster.subscribe('s-tail', targetMismatchedEpoch, undefined, { main: 'delta' }, {
      deferTranscriptReset: true,
      expectedEpoch: 'stale-different-epoch',
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sentMismatchedEpoch.filter((entry) => entry.envelope.type === 'transcript.reset')).toHaveLength(0);
    releaseAcquire();
    await subMismatch;

    resetAcquireGate();
    let capturedPreEmitSignal: AbortSignal | undefined;
    const slowReadSpy = vi.spyOn(transcriptService, 'readColdPageSnapshot').mockImplementation(
      async (_sessionId, _agentId, _project, signal) => {
        capturedPreEmitSignal = signal;
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return undefined;
      },
    );
    const targetSupersede: BroadcastTarget = { send: vi.fn() };
    const subSupersede = broadcaster.subscribe('s-tail', targetSupersede, undefined, { main: 'delta' });
    await vi.waitFor(() => {
      expect(capturedPreEmitSignal).toBeDefined();
    });
    expect(capturedPreEmitSignal?.aborted).toBe(false);
    releaseAcquire();
    await subSupersede;
    expect(capturedPreEmitSignal?.aborted).toBe(true);
    slowReadSpy.mockRestore();
  });
});
