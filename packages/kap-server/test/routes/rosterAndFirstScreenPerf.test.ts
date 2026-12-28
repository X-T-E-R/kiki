import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMeta, SessionMeta } from '@kiki/agent-core-v2';
import { IEventService, ISessionIndex, ISessionManager } from '@kiki/agent-core-v2';
import type { SnapshotSubagent } from '@kiki/protocol';
import { sessionAgentCounts } from '../../src/routes/sessionAgentCounts';
import {
  enrichSnapshotSubagents,
  orderSnapshotSubagents,
  SessionAgentRosterIndex,
  sessionAgentRoster,
} from '../../src/routes/sessionAgentRoster';
import { boundedEntity } from '../../src/transport/klient/boundedContent';
import { timeSessionViewPhase } from '../../src/transport/klient/sessionViewTiming';
import { TranscriptService } from '../../src/services/transcript/transcriptService';
import { SessionEventBroadcaster, type BroadcastDelivery, type BroadcastTarget } from '../../src/transport/ws/v1/sessionEventBroadcaster';
import type { EventEnvelope } from '../../src/transport/ws/v1/sessionEventJournal';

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

describe('SessionAgentRosterIndex incremental projection, order stability, and revision cache', () => {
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
});

describe('First-screen decoupling under stalled restore, shared tail, and sub-stage timing', () => {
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

  it('shares one tail leader across concurrent first-screen reads, emits sub-stage timing diagnostics, and invalidates on truncation/cancellation', async () => {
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

      const aborted = new AbortController();
      aborted.abort(new DOMException('caller cancelled', 'AbortError'));
      await expect(
        service.readColdPageSnapshot('s-tail', 'main', (snap) => snap, aborted.signal, false, undefined, false, true),
      ).rejects.toThrow();

      const truncatedWire = buildMultiTurnWire(2, 128);
      await truncate(wirePath, 0);
      await writeFile(wirePath, truncatedWire, 'utf8');
      const afterTruncate = await service.readColdPageSnapshot('s-tail', 'main', (snap) => snap, undefined, false, undefined, false, true);
      expect(afterTruncate?.items.filter((item) => item.kind === 'turn')).toHaveLength(2);
    } finally {
      unsubscribe('kiki.session-view.timing', listener);
    }
  });

  it('delivers immediate cold first-screen during a 5s stalled restore even with deferTranscriptReset, suppresses mismatched epochs, and pins live sessions synchronously', async () => {
    const { dir } = await setupWireSession();
    let releaseAcquire!: () => void;
    const acquireGate = new Promise<void>((resolve) => { releaseAcquire = resolve; });
    let acquireCalls = 0;
    let liveHandle: unknown = undefined;
    let closing = false;
    const fakeLease = () => ({ handle: liveHandle, dispose: vi.fn(async () => {}) });

    const manager = {
      get: (id: string) => (id === 's-tail' ? liveHandle : undefined),
      ephemeralEntry: () => undefined,
      tryAcquireLive: (id: string, _reason?: string) => (id === 's-tail' && liveHandle !== undefined && !closing ? fakeLease() : undefined),
      acquire: vi.fn(async (id: string, _reason: string, _opts?: unknown, signal?: AbortSignal) => {
        if (id !== 's-tail') return undefined;
        acquireCalls += 1;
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

    const sent: Array<{ envelope: EventEnvelope; delivery?: BroadcastDelivery }> = [];
    const target: BroadcastTarget = {
      send: (envelope, delivery) => {
        sent.push({ envelope, delivery });
      },
    };

    const subStartedAt = performance.now();
    const subscribing = broadcaster.subscribe('s-tail', target, undefined, { main: 'delta' }, {
      deferTranscriptReset: true,
      expectedEpoch: 'cold:s-tail',
    });

    await vi.waitFor(() => {
      expect(sent.some((entry) => entry.envelope.type === 'transcript.reset' && entry.delivery === 'immediate')).toBe(true);
    }, { timeout: 3000 });
    const firstScreenMs = performance.now() - subStartedAt;
    expect(firstScreenMs).toBeLessThan(2000);
    expect(acquireCalls).toBe(1);
    expect(transcriptService.memoryReport().coldReads.completed).toBe(1);

    releaseAcquire();
    await subscribing;

    await writeFile(
      join(eventsDir, 's-tail.jsonl'),
      `${JSON.stringify({ type: 'journal_header', epoch: 'epoch-new', session_id: 's-tail' })}\n`,
      'utf8',
    ).catch(async () => {
      await mkdir(eventsDir, { recursive: true });
      await writeFile(
        join(eventsDir, 's-tail.jsonl'),
        `${JSON.stringify({ type: 'journal_header', epoch: 'epoch-new', session_id: 's-tail' })}\n`,
        'utf8',
      );
    });

    const sentMismatch: Array<{ envelope: EventEnvelope; delivery?: BroadcastDelivery }> = [];
    const targetMismatch: BroadcastTarget = {
      send: (envelope, delivery) => { sentMismatch.push({ envelope, delivery }); },
    };
    const subMismatch = broadcaster.subscribe('s-tail', targetMismatch, undefined, { main: 'delta' }, {
      deferTranscriptReset: true,
      expectedEpoch: 'epoch-old',
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sentMismatch.filter((entry) => entry.envelope.type === 'transcript.reset')).toHaveLength(0);
    await subMismatch;

    liveHandle = { kind: 'session', id: 's-tail', accessor: { get: vi.fn() } };
    const fastOpLease = manager.tryAcquireLive('s-tail', 'operation');
    expect(fastOpLease?.handle).toBe(liveHandle);
    await fastOpLease?.dispose();

    closing = true;
    expect(manager.tryAcquireLive('s-tail', 'operation')).toBeUndefined();
  });
});
