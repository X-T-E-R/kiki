import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ISessionIndex, ISessionManager, type Scope } from '@kiki/agent-core-v2';
import { AgentTranscript, applyContentSegment, jsonBytes, TRANSCRIPT_COVERAGE_VERSION, transcriptDetailListResponseSchema, type AgentTranscriptSnapshot, type TranscriptStep, type TranscriptTask, type TranscriptTurn } from '@kiki/transcript';
import { sessionViewTranscriptPageInputSchema } from '@kiki/klient';
import { createKlient } from '@kiki/klient/http';
import { CanonicalEntityPreparingError } from '../src/services/history/historyCanonicalReader';
import { TranscriptService } from '../src/services/transcript/transcriptService';
import { registerSessionViewHttp } from '../src/transport/klient/sessionViewHttp';
import { registerTranscriptRoutes } from '../src/routes/transcript';
import { boundedEntity, readContentSegment } from '../src/transport/klient/boundedContent';
import { boundedTranscriptSnapshot } from '../src/transport/klient/boundedTranscript';
import { readColdSessionViewBaseline, readPlanInteractions, readSessionViewTranscriptCatchUp, readSessionViewTranscriptContent, readSessionViewTranscriptDetails, readSessionViewTranscriptPage, resolveFreshTailTranscript, sessionViewSnapshotHistoryCursor } from '../src/transport/klient/sessionViewReads';

function canonicalService(snapshot: AgentTranscriptSnapshot): TranscriptService {
  const transcript = new AgentTranscript('main');
  transcript.apply([{ op: 'reset', agentId: 'main', snapshot }]);
  return {
    forSessionLive: () => ({ ensureAgent: () => transcript, getAgent: () => transcript }),
    whenReady: async () => {},
    ensureAgentHistory: async () => transcript,
    reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
  } as unknown as TranscriptService;
}

const empty = (): AgentTranscriptSnapshot => ({ items: [], tasks: [], attachments: [], prompts: [], interactions: [], todos: [], meta: {} });

describe('bounded session-view canonical reads', () => {
  it('retains recent visible attachment strips with a larger bounded budget and newest-frame priority', () => {
    const attachments = Array.from({ length: 80 }, (_, index) => ({ attachmentId: `image-${index}`, name: `image-${index}.png`, mediaType: 'image/png', source: { kind: 'session_media' as const, fileId: `file-${index}` }, size: 1024 }));
    const items: TranscriptTurn[] = Array.from({ length: 10 }, (_, ordinal) => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' },
      steps: [{ kind: 'step', stepId: `s${ordinal}`, turnId: `t${ordinal}`, ordinal: 0, state: 'completed', frames: Array.from({ length: 2 }, (_, frame) => ({ kind: 'tool', frameId: `f${ordinal}-${frame}`, name: 'ReadMediaFile', toolCallId: `c${ordinal}-${frame}`, state: 'done', attachmentIds: attachments.slice(ordinal * 8 + frame * 4, ordinal * 8 + frame * 4 + 4).map(value => value.attachmentId) })) }] }));
    const source = { ...empty(), items, attachments };
    const large = boundedTranscriptSnapshot(source, 'main');
    expect(large.attachments).toHaveLength(64);
    expect(large.attachments.map(value => value.attachmentId)).toEqual(attachments.slice(16).map(value => value.attachmentId));
    expect(large.globalCoverage?.attachments).toEqual({ returned: 64, total: 80, hasMore: true });
    const small = boundedTranscriptSnapshot(source, 'main', 'tail', 32 * 1024);
    expect(small.attachments).toEqual(expect.arrayContaining(attachments.slice(-8)));
    expect(small.attachments.length).toBeLessThan(64);
    expect(jsonBytes(large)).toBeLessThan(1024 * 1024);
  });
  it('keeps canonical one-turn preparation retryable over HTTP until the complete structure is available', async () => {
    const turn: TranscriptTurn = { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'Saved opening', stepsPartial: true, steps: [] };
    const canonical = { ...turn, stepsPartial: undefined, steps: [{ kind: 'step' as const, stepId: 's0', turnId: 't0', ordinal: 0, state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: 'f0', role: 'assistant' as const, text: 'Complete earlier answer' }] }] };
    const readCanonicalEntity = vi.fn().mockRejectedValueOnce(new CanonicalEntityPreparingError()).mockResolvedValue(canonical);
    const service = { forSessionLive: () => undefined, readColdPageSnapshot: async () => ({ ...empty(), items: [turn], hasMoreOlder: false }),
      readCanonicalEntity, readColdRoster: async () => [], reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot } as unknown as TranscriptService;
    const app = Fastify();
    app.setErrorHandler((error, _req, reply) => reply.send({ code: 50001, msg: error instanceof Error ? error.message : String(error), data: null }));
    registerSessionViewHttp(app, {} as Scope, { sessionViewTranscriptService: service });
    const url = `/api/klient/session-view/fixture-session/transcript?agent_id=main&page_size=1&transcript_coverage_version=${TRANSCRIPT_COVERAGE_VERSION}`;
    try {
      const preparing = await app.inject({ method: 'GET', url });
      expect(preparing.json()).toMatchObject({ code: 40923, msg: 'history_canonical_preparing', data: null });
      const complete = (await app.inject({ method: 'GET', url })).json();
      expect(complete).toMatchObject({ code: 0, data: { items: [JSON.parse(JSON.stringify(canonical))] } });
      expect(complete.data.items[0].stepsPartial).toBeUndefined();
      expect(readCanonicalEntity).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });

  it('does not let a partial or orphan live resident turn shadow canonical structure reads', async () => {
    const steps: TranscriptStep[] = Array.from({ length: 20 }, (_, ordinal) => ({
      kind: 'step', stepId: `s${ordinal}`, turnId: 't6', ordinal, state: 'completed',
      frames: [{ kind: 'text', frameId: `f${ordinal}`, role: 'assistant', text: `step body ${ordinal}` }],
    }));
    const canonical: TranscriptTurn = {
      kind: 'turn', turnId: 't6', ordinal: 6, state: 'completed', origin: { kind: 'user' },
      prompt: 'Recovered child prompt', startedAt: '2025-01-01T00:00:00.000Z', steps,
    };
    const partialResident: TranscriptTurn = {
      kind: 'turn', turnId: 't6', ordinal: 6, state: 'completed', origin: { kind: 'other' },
      stepsPartial: true, steps: [steps[19]!],
    };
    const transcript = new AgentTranscript('agent-1363');
    transcript.apply([{ op: 'reset', agentId: 'agent-1363', snapshot: { ...empty(), items: [partialResident], hasMoreOlder: true } }]);
    const locatorRead = vi.fn()
      .mockResolvedValueOnce({ status: 'preparing' as const })
      .mockResolvedValue({ status: 'found' as const, entity: canonical });
    const service = {
      live: new Map([['fixture-session', { store: { getAgent: (id: string) => id === 'agent-1363' ? transcript : undefined } }]]),
      assertReadableAgent: () => {},
      verifyTranscriptLiveCoverage: async () => true,
      isTranscriptLiveCoverageVerified: () => true,
      resolveSessionDiskLocation: async () => undefined,
      detailLocator: () => ({ readCanonicalEntity: locatorRead }),
      forSessionLive: () => ({ getAgent: (id: string) => id === 'agent-1363' ? transcript : undefined, agents: () => [{ agentId: 'agent-1363', type: 'sub' as const }] }),
      ensureAgentHistory: async () => transcript,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'live:fixture-session:agent-1363' }),
      reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;
    const { TranscriptService: RealTranscriptService } = await import('../src/services/transcript/transcriptService');
    service.readCanonicalEntity = RealTranscriptService.prototype.readCanonicalEntity.bind(service);
    await expect(readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'agent-1363', pageSize: 1 }))
      .rejects.toBeInstanceOf(CanonicalEntityPreparingError);
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'agent-1363', pageSize: 1 });
    const preview = page?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't6');
    expect(preview?.stepsPartial).toBeUndefined();
    expect(preview?.prompt).toBe('Recovered child prompt');
    const stepRef = preview?.contentRefs?.find(ref => ref.path[0] === 'steps');
    expect(stepRef).toBeDefined();
    const segment = await readSessionViewTranscriptContent(service, 'fixture-session', { agentId: 'agent-1363', ref: stepRef! });
    expect(segment).toBeDefined();
    expect(applyContentSegment(preview!, segment!).steps.map(step => step.stepId)).toEqual(steps.map(step => step.stepId));
    expect(locatorRead).toHaveBeenCalledTimes(3);
  });

  it('keeps anchored older-page reads on tail-first history and finishes at source start without timing out', async () => {
    const turn0: TranscriptTurn = {
      kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' },
      prompt: 'Single turn prompt', startedAt: '2025-01-01T00:00:00.000Z', steps: [],
    };
    const transcript = new AgentTranscript('agent-1366');
    transcript.apply([{ op: 'reset', agentId: 'agent-1366', snapshot: { ...empty(), items: [{ ...turn0, origin: { kind: 'other' }, prompt: undefined, startedAt: undefined, stepsPartial: true }], hasMoreOlder: true } }]);
    const forSessionLive = vi.fn(() => ({ getAgent: () => transcript, agents: () => [{ agentId: 'agent-1366', type: 'sub' as const }] }));
    const ensureAgentHistory = vi.fn(async () => transcript);
    let extensions = 0;
    const service = {
      forSessionLive,
      ensureAgentHistory,
      isTranscriptLiveCoverageVerified: () => true,
      verifyTranscriptLiveCoverage: async () => true,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'live:fixture-session:agent-1366' }),
      coldWindowBoundary: async () => ({ fingerprint: 'source', start: extensions > 0 ? 0 : 1024, end: 2048 }),
      coldWindowReachedStart: async () => extensions > 0,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (source: AgentTranscriptSnapshot) => AgentTranscriptSnapshot, _signal: unknown, extend: boolean) => {
        if (extend) extensions += 1;
        return project({ ...empty(), items: [extensions > 0 ? turn0 : { ...turn0, origin: { kind: 'other' }, prompt: undefined, startedAt: undefined }], hasMoreOlder: true });
      },
      readFullAgentSnapshot: async (_sessionId: string, _agentId: string, _transcript: AgentTranscript, _signal: unknown, _project: unknown, _beforeTurn: unknown, pageSource?: AgentTranscriptSnapshot) => pageSource,
      reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'agent-1366', source: 'derived', anchor: 'turn:t0', beforeTurn: 't0', orphanTurn: 't0' })).toString('base64url');
    const first = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'agent-1366', beforeItem: cursor, pageSize: 40 });
    expect(forSessionLive).toHaveBeenCalledWith('fixture-session', { tailFirst: true });
    expect(ensureAgentHistory).toHaveBeenCalledWith('fixture-session', 'agent-1366', expect.objectContaining({ tailFirst: true }));
    expect(first?.items).toEqual([turn0]);
    expect(first?.has_more).toBe(false);
    expect(first?.next_cursor).toBeUndefined();
  });

  it('seeks a requested newer one-turn preview after an older local window has reached source start', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' },
      prompt: `saved ${ordinal}`, startedAt: '2025-01-01T00:00:00.000Z', stepsPartial: true, steps: [] });
    const anchored = vi.fn(async () => ({ ...empty(), items: [turn(1), turn(2)], hasMoreOlder: true }));
    const service = { forSessionLive: () => undefined, readColdPageSnapshot: async () => ({ ...empty(), items: [turn(0)], hasMoreOlder: false }),
      readAnchoredColdSnapshot: anchored, anchorReadState: () => 'continues', readCanonicalEntity: async (_session: string, _agent: string, source: { id: string }) => ({ ...turn(Number(source.id.slice(1))), stepsPartial: undefined }),
      readColdRoster: async () => [], coldWindowReachedStart: async () => false, reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeTurn: 't2', pageSize: 1 });
    expect(anchored).toHaveBeenCalledWith('fixture-session', 'main', 't2', expect.any(AbortSignal));
    expect(page?.items).toContainEqual(expect.objectContaining({ turnId: 't1', prompt: 'saved 1' }));
  });

  it('reads a fresh cold-window structure ref before a stale retained canonical preview', async () => {
    const turn: TranscriptTurn = { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, steps: Array.from({ length: 20 }, (_, ordinal) => ({ kind: 'step', stepId: `s${ordinal}`, turnId: 't0', ordinal, state: 'completed', frames: [{ kind: 'text', frameId: `f${ordinal}`, role: 'assistant', text: `saved paragraph ${ordinal}` }] })) };
    const preview = boundedEntity(turn, { kind: 'turn', id: 't0' }, undefined, 'main', 'tail');
    const ref = preview.contentRefs!.find(ref => ref.path.length === 1)!;
    const stale = vi.fn(async () => ({ ...turn, steps: turn.steps.slice(10) }));
    const service = { forSessionLive: () => undefined, readColdWindowTurn: async () => turn, readCanonicalEntity: stale } as unknown as TranscriptService;
    const segment = await readSessionViewTranscriptContent(service, 'fixture-session', { agentId: 'main', ref });
    expect(segment?.value).toHaveLength(12);
    expect(applyContentSegment(preview, segment!).steps).toEqual(turn.steps);
    expect(stale).not.toHaveBeenCalled();
  });

  it('keeps captured older coverage after a concurrent reader replaces the retained cold window', async () => {
    const snapshot: AgentTranscriptSnapshot = { ...empty(), hasMoreOlder: true, items: [{ kind: 'turn', turnId: 't20', ordinal: 20, state: 'completed', origin: { kind: 'user' }, prompt: 'saved body', steps: [] }] };
    const service = { forSessionLive: () => undefined,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (source: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(snapshot),
      coldHistoryTruncated: async () => false, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main' });
    expect(page?.has_more).toBe(true);
    expect(page?.next_cursor).toBeDefined();
  });

  it('returns a substantial older reading page without changing one-turn preview limits', async () => {
    const snapshot: AgentTranscriptSnapshot = { ...empty(), items: Array.from({ length: 40 }, (_, ordinal) => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, prompt: 'reading body '.repeat(600), steps: [] })) };
    const service = { forSessionLive: () => undefined,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (source: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(snapshot),
      readColdRoster: async () => [], reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeTurn: 't40', pageSize: 40 });
    expect(page?.items).toHaveLength(40);
    expect(jsonBytes(page)).toBeGreaterThan(256 << 10);
    expect(jsonBytes(page)).toBeLessThan(512 << 10);
    expect(page?.items.filter(item => item.kind === 'turn').map(item => item.prompt)).toEqual(snapshot.items.filter(item => item.kind === 'turn').map(item => item.prompt));
  });

  it('loads up to 256 earlier structure entries within one bounded reading segment', async () => {
    const turn: TranscriptTurn = { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, steps: Array.from({ length: 300 }, (_, ordinal) => ({ kind: 'step', stepId: `s${ordinal}`, turnId: 't0', ordinal, state: 'completed', frames: [{ kind: 'text', frameId: `f${ordinal}`, role: 'assistant', text: `saved paragraph ${ordinal}` }] })) };
    const preview = boundedEntity(turn, { kind: 'turn', id: 't0' }, undefined, 'main', 'tail');
    const ref = preview.contentRefs!.find(ref => ref.path.length === 1)!;
    const service = canonicalService({ ...empty(), items: [turn] });
    const segment = await readSessionViewTranscriptContent(service, 'fixture-session', { agentId: 'main', ref });
    expect(segment?.value).toHaveLength(256);
    expect(segment?.start).toBe(36);
    expect(segment?.next?.offset).toBe(36);
    expect(jsonBytes(segment)).toBeLessThan(512 << 10);
    const next = applyContentSegment(preview, segment!);
    expect(next.steps.map(step => step.stepId)).toEqual(turn.steps.slice(36).map(step => step.stepId));
  });

  it('returns an unverified live page without waiting for the whole-wire proof', async () => {
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'reset', agentId: 'main', snapshot: { ...empty(), items: [
      { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, steps: [] },
      { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [] },
    ], toolCallCountKnown: true } }]);
    const ensure = vi.fn(async () => transcript);
    const verify = vi.fn(() => new Promise<boolean>(() => {}));
    const service = { forSessionLive: () => ({ agents: () => [] }), ensureAgentHistory: ensure,
      verifyTranscriptLiveCoverage: verify, isTranscriptLiveCoverageVerified: () => false,
      getTranscriptCursor: () => ({ epoch: 'pending-proof', seq: 1 }) } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeTurn: 't1' });
    expect(page?.items).toMatchObject([{ turnId: 't0' }]);
    expect(page?.coverage.kind).toBe('unknown');
    expect(page?.tool_call_count).toBeUndefined();
    expect(ensure).toHaveBeenCalledWith('fixture-session', 'main', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('bounds a 5-second server read slice into resumable preparing state while preserving client abort and real IO failures', async () => {
    vi.useFakeTimers();
    const turn19: TranscriptTurn = { kind: 'turn', turnId: 't19', ordinal: 19, state: 'completed', origin: { kind: 'user' }, prompt: 'recovered after 5s slice', steps: [] };
    const turn20: TranscriptTurn = { kind: 'turn', turnId: 't20', ordinal: 20, state: 'completed', origin: { kind: 'user' }, prompt: 'tail', steps: [] };
    let sliceSignal: AbortSignal | undefined;
    let slow = true;
    const read = vi.fn(async (_session: string, _agent: string, project: (snap: AgentTranscriptSnapshot) => AgentTranscriptSnapshot, inputSignal: AbortSignal) => {
      sliceSignal = inputSignal;
      if (slow) {
        return new Promise<AgentTranscriptSnapshot>((_resolve, reject) => {
          inputSignal.addEventListener('abort', () => reject(inputSignal.reason), { once: true });
        });
      }
      return project({ ...empty(), items: [turn19, turn20], hasMoreOlder: false });
    });
    const service = {
      forSessionLive: () => undefined,
      readColdRoster: async () => [],
      readColdPageSnapshot: read,
      reconcileQuestionSnapshot: (_s: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    try {
      const firstPromise = readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: 'turn:t20' });
      await vi.advanceTimersByTimeAsync(5_000);
      const firstPage = await firstPromise;
      expect(sliceSignal?.aborted).toBe(true);
      expect(firstPage?.read?.readiness).toBe('preparing');
      expect(firstPage?.has_more).toBe(true);
      expect(firstPage?.next_cursor).toBeDefined();

      slow = false;
      const secondPage = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: firstPage!.next_cursor });
      expect(secondPage?.items.map(item => item.kind === 'turn' ? item.turnId : item.kind)).toEqual(['t19']);

      slow = true;
      const previewPromise = readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', pageSize: 1 }).catch(error => error);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await previewPromise).toBeInstanceOf(CanonicalEntityPreparingError);

      const clientAbort = new AbortController();
      const abortPromise = readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: 'turn:t20', signal: clientAbort.signal }).catch(error => error);
      clientAbort.abort(new DOMException('Client left view', 'AbortError'));
      expect(await abortPromise).toMatchObject({ name: 'AbortError' });

      const ioErrorService = {
        forSessionLive: () => undefined,
        readColdPageSnapshot: async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); },
      } as unknown as TranscriptService;
      await expect(readSessionViewTranscriptPage(ioErrorService, 'fixture-session', { agentId: 'main', beforeItem: 'turn:t20' })).rejects.toThrow('EACCES');
    } finally { vi.useRealTimers(); }
  });

  it('returns a valid item page before extending a window that would evict its anchor', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const ref = { kind: 'taskref' as const, refId: 'window-ref', taskId: 'example-task' };
    const window = { ...empty(), items: [turn(6), turn(7), ref, turn(8)], hasMoreOlder: true };
    let extended = false;
    const service = {
      forSessionLive: () => undefined,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, _project: unknown, _signal: unknown, extend: boolean) => {
        if (extend) extended = true;
        return extend ? { ...empty(), items: [turn(4), turn(5)], hasMoreOlder: true } : window;
      },
      coldHistoryTruncated: async () => true, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: 'taskref:window-ref' });
    expect(page?.items).toEqual([turn(6), turn(7)]);
    expect(page?.has_more).toBe(true);
    expect(extended).toBe(false);
  });
  it.each(['turn', 'marker'] as const)('extends a consumed leading %s before seeking a replacement turn window', async (kind) => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const marker = { kind: 'marker' as const, markerId: 'delivery-before-next-turn', marker: 'message.delivery', payload: { text: 'recorded delivery' } };
    const boundary = kind === 'marker' ? [marker, turn(8)] : [turn(8)];
    const tail = { ...empty(), items: boundary, hasMoreOlder: true };
    const older = { ...empty(), items: [turn(6), turn(7), ...boundary], hasMoreOlder: false };
    const seeks: string[] = [];
    let extensions = 0;
    const service = {
      forSessionLive: () => undefined,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, _project: unknown, _signal: unknown, extend: boolean) => {
        if (extend) extensions += 1;
        return extend ? older : tail;
      },
      readAnchoredColdSnapshot: async (_sessionId: string, _agentId: string, beforeTurn: string) => { seeks.push(beforeTurn); return { ...empty(), items: [turn(7), turn(8)], hasMoreOlder: true }; },
      anchorReadState: () => 'continues', coldHistoryTruncated: async () => false, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: kind === 'marker' ? `marker:${marker.markerId}` : 'turn:t8', seekTurn: 't8' })).toString('base64url');
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor });
    expect(page?.items).toEqual([turn(6), turn(7)]);
    expect(extensions).toBe(1);
    expect(seeks).toEqual([]);
  });

  it.each([true, false])('defers a recovered partial structure until the explicit one-turn read with has_more=%s', async (hasMore) => {
    const full: TranscriptTurn = { kind: 'turn', turnId: 't8', ordinal: 8, state: 'completed', origin: { kind: 'user' },
      prompt: 'saved opening', startedAt: '2025-01-01T00:00:00.000Z', steps: Array.from({ length: 52 }, (_, ordinal) => ({ kind: 'step',
        stepId: `s${ordinal}`, turnId: 't8', ordinal, state: 'completed', frames: [] })) };
    const opening = { ...full, stepsPartial: true, steps: full.steps.slice(0, 4) };
    const canonical = vi.fn(async () => full);
    const service = { forSessionLive: () => undefined, readCanonicalEntity: canonical,
      readColdPageSnapshot: async () => ({ ...empty(), items: [opening], hasMoreOlder: hasMore }),
      coldWindowReachedStart: async () => !hasMore, coldHistoryTruncated: async () => hasMore, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'turn:t8',
      beforeTurn: 't8', orphanTurn: 't8' })).toString('base64url');
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor, pageSize: 40 });
    expect(canonical).not.toHaveBeenCalled();
    expect(page?.items).toContainEqual(expect.objectContaining({ stepsPartial: true, steps: opening.steps }));
    expect(page?.has_more).toBe(hasMore);
    const expanded = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor, pageSize: 1 });
    const turn = expanded?.items.find((item): item is TranscriptTurn => item.kind === 'turn');
    expect(canonical).toHaveBeenCalledTimes(1);
    expect(turn?.stepsPartial).toBeUndefined();
    expect(turn?.contentRefs).toContainEqual(expect.objectContaining({ path: ['steps'], total: 52 }));
    expect(expanded?.has_more).toBe(hasMore);
  });

  it('repairs a consumed orphan through canonical seek and continues through every earlier prompt to EOF', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed',
      origin: { kind: 'user' }, promptId: `p${ordinal}`, prompt: `Prompt ${ordinal}`, steps: [] });
    const orphan: TranscriptTurn = { kind: 'turn', turnId: 't8', ordinal: 8, state: 'completed', origin: { kind: 'other' }, steps: [] };
    const tail = { ...empty(), items: [orphan], hasMoreOlder: true };
    const seeks: string[] = [];
    let extensions = 0;
    const service = {
      forSessionLive: () => undefined,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, _project: unknown, _signal: unknown, extend: boolean) => {
        if (extend) extensions += 1;
        return tail;
      },
      readAnchoredColdSnapshot: async (_sessionId: string, _agentId: string, beforeTurn: string) => {
        seeks.push(beforeTurn);
        return beforeTurn === 't8' ? { ...empty(), items: [turn(7), turn(8)], hasMoreOlder: true }
          : { ...empty(), items: [turn(6), turn(7)], hasMoreOlder: false };
      },
      anchorReadState: (snapshot: AgentTranscriptSnapshot) => snapshot.hasMoreOlder ? 'continues' : 'window',
      coldHistoryTruncated: async () => false, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'turn:t8',
      seekTurn: 't8', beforeTurn: 't8', orphanTurn: 't8' })).toString('base64url');
    const repaired = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor });
    expect(repaired?.items).toEqual([turn(8)]);
    expect(repaired?.has_more).toBe(true);
    expect(repaired?.next_cursor).not.toBe(cursor);
    const older = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: repaired!.next_cursor });
    expect(older?.items).toEqual([turn(7)]);
    expect(older?.has_more).toBe(true);
    expect(older?.next_cursor).not.toBe(repaired?.next_cursor);
    const first = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: older!.next_cursor });
    expect(first?.items).toEqual([turn(6)]);
    expect(first?.has_more).toBe(false);
    expect(first?.next_cursor).toBeUndefined();
    expect(seeks).toEqual(['t8', 't8', 't7']);
    expect(extensions).toBe(0);
  });

  it('continues a leading marker across byte progress without replacing it with a neighbouring turn seek', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const marker = { kind: 'marker' as const, markerId: 'delivery-boundary', marker: 'message.delivery', payload: { text: 'recorded delivery' } };
    const tail = { ...empty(), items: [marker, turn(8)], hasMoreOlder: true };
    const older = { ...empty(), items: [turn(7), marker, turn(8)], hasMoreOlder: false };
    let extensions = 0;
    let seeks = 0;
    const service = {
      forSessionLive: () => undefined,
      coldWindowBoundary: async () => ({ fingerprint: 'source', start: 100 - extensions, end: 200 }),
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, _project: unknown, _signal: unknown, extend: boolean) => {
        if (extend) extensions += 1;
        return extensions >= 5 ? older : tail;
      },
      readAnchoredColdSnapshot: async () => { seeks += 1; return { ...empty(), items: [turn(7), turn(8)], hasMoreOlder: true }; },
      coldHistoryTruncated: async () => extensions < 5, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: `marker:${marker.markerId}`, seekTurn: 't8' })).toString('base64url');
    const preparing = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor });
    expect(preparing).toMatchObject({ items: [], has_more: true, read: { reason: 'budget' } });
    expect(extensions).toBe(4);
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: preparing!.next_cursor });
    expect(page?.items).toEqual([turn(7)]);
    expect(page?.has_more).toBe(false);
    expect(extensions).toBe(5);
    expect(seeks).toBe(0);
  });

  it.each([
    ['marker', 7, 't8'], ['marker', 8, 't7'], ['taskref', 7, 't7'], ['taskref', 8, 't8'],
  ] as const)('preserves delivered turns when a %s moves into turn %s with boundary %s', async (kind, ownerOrdinal, beforeTurn) => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const messageId = 'recorded-delivery';
    const boundaryItem = kind === 'marker'
      ? { kind: 'marker' as const, markerId: `message-delivery:${messageId}`, marker: 'message.delivery', payload: { text: 'recorded delivery' } }
      : { kind: 'taskref' as const, refId: 'recorded-task', taskId: 'example-task' };
    const anchor = kind === 'marker' ? `marker:message-delivery:${messageId}` : 'taskref:recorded-task';
    const tail = { ...empty(), items: [boundaryItem, turn(8)], hasMoreOlder: true };
    const owner: TranscriptTurn = { ...turn(ownerOrdinal), steps: [{ kind: 'step', stepId: 's-delivery', turnId: `t${ownerOrdinal}`, ordinal: 0, state: 'completed', frames: [{ kind: 'text', frameId: messageId, role: 'user', text: 'recorded delivery' }] }] };
    const older = { ...empty(), items: [turn(6), ownerOrdinal === 7 ? owner : turn(7), ownerOrdinal === 8 ? owner : turn(8)], hasMoreOlder: false };
    let extended = false;
    let seeks = 0;
    const service = {
      forSessionLive: () => undefined,
      coldWindowBoundary: async () => ({ fingerprint: 'unchanged-source', start: extended ? 50 : 100, end: 200 }),
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, _project: unknown, _signal: unknown, extend: boolean) => { if (extend) extended = true; return extended ? older : tail; },
      readAnchoredColdSnapshot: async () => { seeks += 1; return tail; },
      coldHistoryTruncated: async () => false, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor, seekTurn: 't8', beforeTurn })).toString('base64url');
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor });
    expect(page?.items).toEqual(older.items.slice(0, beforeTurn === 't7' ? 1 : 2));
    expect(page?.has_more).toBe(false);
    expect(seeks).toBe(0);
  });

  it('retains a resolved turn boundary when prefix materialization needs another empty preparation page', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, promptId: `p${ordinal}`, steps: [] });
    const marker = { kind: 'marker' as const, markerId: 'materialized-boundary', marker: 'message.delivery' };
    let extensions = 0;
    const service = {
      forSessionLive: () => undefined,
      coldWindowBoundary: async () => ({ fingerprint: 'same-source', start: 100 - extensions, end: 200 }),
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, _project: unknown, _signal: unknown, extend: boolean) => {
        if (extend) extensions += 1;
        return { ...empty(), items: extensions === 0 ? [marker, turn(8)] : extensions < 5 ? [turn(8)] : [turn(7), turn(8)], hasMoreOlder: extensions < 5 };
      },
      coldHistoryTruncated: async () => extensions < 5, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'marker:materialized-boundary', seekTurn: 't8', beforeTurn: 't8' })).toString('base64url');
    const preparing = (await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor }))!;
    expect(preparing).toMatchObject({ items: [], has_more: true, read: { reason: 'budget' } });
    expect(JSON.parse(Buffer.from(preparing.next_cursor!, 'base64url').toString())).toMatchObject({ anchor: 'turn:t8', beforeTurn: 't8' });
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: preparing.next_cursor });
    expect(page?.items).toEqual([turn(7)]);
    expect(page?.has_more).toBe(false);
  });

  it.each(['unrelated', 'assistant', 'ambiguous'] as const)('does not resolve a delivery cursor from %s message identities', async (kind) => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [{
      kind: 'step', stepId: `s${ordinal}`, turnId: `t${ordinal}`, ordinal: 0, state: 'completed',
      frames: [{ kind: 'text', frameId: kind === 'unrelated' ? 'other-message' : 'recorded-delivery', role: kind === 'assistant' ? 'assistant' : 'user', text: 'same visible text' }],
    }] });
    const snapshot = { ...empty(), items: kind === 'ambiguous' ? [turn(7), turn(8)] : [turn(7)], hasMoreOlder: false };
    const service = { forSessionLive: () => undefined, readColdPageSnapshot: async () => snapshot } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'marker:message-delivery:recorded-delivery', seekTurn: 't8' })).toString('base64url');
    const stale = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor });
    expect(stale).toMatchObject({ items: [], has_more: true, read: { reason: 'stale_cursor', stale: { retry: 'authoritative' } } });
    expect(stale?.next_cursor).toBeUndefined();
  });

  it('yields an expensive orphan extension after committed progress and resumes at the same boundary', async () => {
    const orphan: TranscriptTurn = { kind: 'turn', turnId: 't8', ordinal: 8, state: 'completed', origin: { kind: 'other' }, steps: [] };
    const recovered: TranscriptTurn = { ...orphan, origin: { kind: 'user' }, prompt: 'saved opening', startedAt: '2026-01-01T00:00:00.000Z' };
    let elapsed = 0;
    let start = 10_000;
    let extensions = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const service = {
      forSessionLive: () => undefined,
      coldWindowBoundary: async () => ({ start, end: 20_000, fingerprint: 'same-source' }),
      readColdPageSnapshot: async (_session: string, _agent: string, project: (value: AgentTranscriptSnapshot) => AgentTranscriptSnapshot, _signal: AbortSignal, extend: boolean) => {
        if (extend) { extensions += 1; start -= 1000; elapsed += 300; }
        return project({ ...empty(), items: [extensions >= 2 ? recovered : orphan], hasMoreOlder: true });
      },
      readColdRoster: async () => [], reconcileQuestionSnapshot: (_session: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'turn:t8', beforeTurn: 't8', orphanTurn: 't8' })).toString('base64url');
    try {
      const pending = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor, pageSize: 40 });
      expect(extensions).toBe(1);
      expect(pending).toMatchObject({ items: [], has_more: true, read: { readiness: 'preparing' } });
      const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: pending?.next_cursor, pageSize: 40 });
      expect(extensions).toBe(2);
      expect(page?.items).toContainEqual(recovered);
      expect(start).toBe(8000);
    } finally { clock.mockRestore(); }
  });

  it('retains an orphan opening across a preparing marker cursor and delivers it before advancing', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, prompt: `Opening ${ordinal}`, steps: [] });
    const orphan: TranscriptTurn = { ...turn(8), origin: { kind: 'other' }, prompt: undefined };
    const marker = { kind: 'marker' as const, markerId: 'older-notification', marker: 'message.delivery' };
    const tail = { ...empty(), items: [marker, orphan], hasMoreOlder: true };
    const pending = { ...empty(), hasMoreOlder: true };
    const recovered = { ...empty(), items: [turn(7), turn(8)], hasMoreOlder: false };
    let seeks = 0;
    const service = {
      forSessionLive: () => undefined, readColdPageSnapshot: async () => seeks >= 2 ? recovered : tail,
      readAnchoredColdSnapshot: async () => ++seeks === 1 ? pending : recovered,
      anchorReadState: (snapshot: AgentTranscriptSnapshot) => snapshot === pending ? 'pending' : undefined,
      readColdRoster: async () => [], reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'marker:older-notification', seekTurn: 't8', beforeTurn: 't8', orphanTurn: 't8' })).toString('base64url');
    const preparing = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor });
    expect(preparing).toMatchObject({ items: [], has_more: true, read: { readiness: 'preparing' } });
    expect(JSON.parse(Buffer.from(preparing!.next_cursor!, 'base64url').toString())).toMatchObject({ orphanTurn: 't8' });
    const repaired = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: preparing!.next_cursor });
    expect(repaired?.items).toEqual([turn(8)]);
    expect(repaired?.next_cursor).toBeDefined();
  });

  it('delivers a recovered orphan opening even when standalone markers precede it in the extended window', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({
      kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' },
      prompt: `Opening ${ordinal}`, startedAt: `2026-01-01T00:00:0${ordinal}.000Z`, steps: [],
    });
    const orphan: TranscriptTurn = { ...turn(8), origin: { kind: 'other' }, prompt: undefined, startedAt: undefined };
    const precedingMarker = { kind: 'marker' as const, markerId: 'preceding-compaction', marker: 'compaction' };
    const tail = { ...empty(), items: [orphan], hasMoreOlder: true };
    const extended = { ...empty(), items: [turn(7), precedingMarker, turn(8)], hasMoreOlder: false };
    let extensions = 0;
    const service = {
      forSessionLive: () => undefined,
      coldWindowBoundary: async () => ({ fingerprint: 'same-source', start: extensions > 0 ? 0 : 4096, end: 8192 }),
      coldWindowReachedStart: async () => extensions > 0,
      readColdPageSnapshot: async (_session: string, _agent: string, project: (value: AgentTranscriptSnapshot) => AgentTranscriptSnapshot, _signal: AbortSignal, extend: boolean) => {
        if (extend) extensions += 1;
        return project(extensions > 0 ? extended : tail);
      },
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'turn:t8', beforeTurn: 't8', orphanTurn: 't8' })).toString('base64url');
    const repaired = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor, pageSize: 40 });
    expect(repaired?.items).toEqual([turn(8)]);
    expect(repaired?.has_more).toBe(true);
    expect(repaired?.next_cursor).toBeDefined();
    const older = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: repaired!.next_cursor, pageSize: 40 });
    expect(older?.items).toEqual([turn(7), precedingMarker]);
    expect(older?.has_more).toBe(false);
  });

  it('continues backward cold pagination from consumedBeforeTurn when fitOlderColdWindow evicts a non-turn tail anchor without forward-scanning', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({
      kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' },
      prompt: `Turn ${ordinal}`, steps: [],
    });
    const tailMarker = { kind: 'marker' as const, markerId: 'msg-tail', marker: 'message-delivery' as const };
    const evictedWindow = { ...empty(), items: [turn(2247), turn(2248)], hasMoreOlder: true };
    const anchorSeeks = vi.fn(async () => ({ ...empty(), hasMoreOlder: true }));
    let extended = false;
    const service = {
      forSessionLive: () => undefined,
      coldWindowBoundary: async () => ({
        fingerprint: 'same-source',
        start: extended ? 1_000_000 : 2_000_000,
        end: extended ? 1_800_000 : 2_800_000,
      }),
      coldWindowReachedStart: async () => false,
      readColdPageSnapshot: async (_session: string, _agent: string, project: (value: AgentTranscriptSnapshot) => AgentTranscriptSnapshot, _signal: AbortSignal, extend: boolean) => {
        if (extend) extended = true;
        return project(extended ? evictedWindow : { ...empty(), items: [tailMarker, turn(2249)], hasMoreOlder: true });
      },
      readAnchoredColdSnapshot: anchorSeeks,
      anchorReadState: () => 'pending' as const,
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({
      v: 2, agentId: 'main', source: 'cold', anchor: 'marker:message-delivery:msg-tail', seekTurn: 't2249', beforeTurn: 't2249',
    })).toString('base64url');
    extended = true;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor, pageSize: 40 });
    expect(anchorSeeks).not.toHaveBeenCalled();
    expect(page?.items).toEqual([turn(2247), turn(2248)]);
    expect(page?.has_more).toBe(true);
  });

  it('keeps a pending item-anchor seek preparing even when turn headers cover its neighbourhood', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const ref = { kind: 'taskref' as const, refId: 'leading-ref', taskId: 'example-task' };
    const tail = { ...empty(), items: [ref, turn(7), turn(8)], hasMoreOlder: true };
    const pending = { ...empty(), hasMoreOlder: true };
    const recovered = { ...empty(), items: [turn(6), ref, turn(7)], hasMoreOlder: false };
    let seeks = 0;
    const service = {
      forSessionLive: () => undefined, readColdPageSnapshot: async () => tail,
      readAnchoredColdSnapshot: async () => ++seeks === 1 ? pending : recovered,
      anchorReadState: (snapshot: AgentTranscriptSnapshot) => snapshot === pending ? 'pending' : snapshot === recovered ? 'window' : undefined,
      readColdRoster: async () => [], reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'taskref:leading-ref', seekTurn: 't8' })).toString('base64url');
    const preparing = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor });
    expect(preparing).toMatchObject({ items: [], has_more: true, read: { readiness: 'preparing' } });
    const older = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: preparing!.next_cursor });
    expect(older?.items).toEqual([turn(6)]);
    expect(older?.has_more).toBe(false);
  });
  it('seeks a taskref boundary by its neighbouring turn without repeating the anchor', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const ref = { kind: 'taskref' as const, refId: 'task-ref', taskId: 'task-example' };
    const tail = { ...empty(), items: [ref, turn(8), turn(9)], hasMoreOlder: true };
    const older = { ...empty(), items: [turn(6), turn(7), ref, turn(8)], hasMoreOlder: false };
    const seeks: string[] = [];
    const service = {
      forSessionLive: () => undefined, readColdPageSnapshot: async () => tail,
      anchorReadState: (snapshot: AgentTranscriptSnapshot) => snapshot === tail ? 'continues' : 'window',
      readAnchoredColdSnapshot: async (_sessionId: string, _agentId: string, beforeTurn: string) => { seeks.push(beforeTurn); return older; },
      readColdRoster: async () => [], reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const first = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: 'turn:t9', pageSize: 20 });
    expect(first?.items).toEqual([ref, turn(8)]);
    expect(JSON.parse(Buffer.from(first!.next_cursor!, 'base64url').toString())).toMatchObject({ anchor: 'taskref:task-ref', seekTurn: 't8' });
    const next = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: first!.next_cursor, pageSize: 20 });
    expect(seeks).toEqual(['t8']);
    expect(next?.items).toEqual([turn(6), turn(7)]);
    expect(next?.has_more).toBe(false);
    expect(next?.next_cursor).toBeUndefined();
  });
  it('continues empty cold preparation through a same-anchor orphan repair and stops at unverified EOF', async () => {
    const orphan: TranscriptTurn = { kind: 'turn', turnId: 't7', ordinal: 7, state: 'completed', origin: { kind: 'other' },
      steps: [{ kind: 'step', stepId: 's7', turnId: 't7', ordinal: 1, state: 'completed', frames: [] }] };
    const repaired: TranscriptTurn = { ...orphan, origin: { kind: 'user' }, prompt: 'Recovered opening', promptId: 'p7', startedAt: '2026-01-01T00:00:00Z' };
    const earlier: TranscriptTurn = { kind: 'turn', turnId: 't6', ordinal: 6, state: 'completed', origin: { kind: 'user' }, prompt: 'Earlier opening', steps: [] };
    const windows: AgentTranscriptSnapshot[] = [
      { ...empty(), items: [orphan], hasMoreOlder: true, toolCallCountKnown: false },
      { ...empty(), items: [orphan], hasMoreOlder: true, toolCallCountKnown: false },
      { ...empty(), items: [repaired], hasMoreOlder: true, toolCallCountKnown: false },
      { ...empty(), items: [earlier, repaired], hasMoreOlder: false, toolCallCountKnown: false },
    ];
    let window = 0;
    const service = {
      forSessionLive: () => undefined,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (snapshot: AgentTranscriptSnapshot) => AgentTranscriptSnapshot, _signal?: AbortSignal, extend?: boolean) => {
        if (extend) window += 1;
        return project(windows[window]!);
      },
      coldHistoryTruncated: async () => windows[window]!.hasMoreOlder === true,
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'turn:t7', epoch: 'cold:fixture-session:main' })).toString('base64url');
    const preparing = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: cursor });
    expect(preparing).toMatchObject({ items: [], has_more: true, next_cursor: cursor, read: { source: 'cold', readiness: 'partial' } });
    const repair = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: preparing!.next_cursor });
    expect(repair).toMatchObject({ items: [], has_more: true, next_cursor: cursor });
    const eof = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: repair!.next_cursor });
    expect(eof).toMatchObject({ items: [{ turnId: 't6' }], has_more: false, coverage: { kind: 'unknown' }, read: { readiness: 'partial' } });
    expect(eof!.next_cursor).toBeUndefined();
  });
  it('returns structured stale continuations when source-bound page and detail cursors change source', async () => {
    const snapshot: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true,
      items: [0, 1, 2].map((ordinal) => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] })),
      tasks: [0, 1, 2].map((ordinal) => ({ taskId: `task-${ordinal}`, kind: 'shell', state: 'completed', detached: false, outputTail: '' })),
    };
    const live = canonicalService(snapshot);
    Object.assign(live, { verifyTranscriptLiveCoverage: async () => true, isTranscriptLiveCoverageVerified: () => true,
      getTranscriptCursor: () => ({ seq: 3, epoch: 'live-epoch' }), forSessionLive: () => ({ agents: () => [] }) });
    const firstPage = await readSessionViewTranscriptPage(live, 'fixture-session', { agentId: 'main', pageSize: 1 });
    const firstDetail = await readSessionViewTranscriptDetails(live, 'fixture-session', { agentId: 'main', kind: 'task', limit: 1 });
    const cold = { forSessionLive: () => undefined, readColdSnapshot: async () => snapshot,
      readColdPageSnapshot: async () => snapshot, readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value } as unknown as TranscriptService;
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const pageCursor = encode({ v: 2, agentId: 'main', source: 'live', anchor: 'turn:t2', epoch: 'live-epoch' });
    const stalePage = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeItem: pageCursor });
    const staleDetail = await readSessionViewTranscriptDetails(cold, 'fixture-session', { agentId: 'main', kind: 'task', cursor: firstDetail?.next_cursor });
    const read = { source: 'cold', readiness: 'partial', reason: 'source_changed', stale: { reason: 'source_changed', retry: 'authoritative' } };
    expect(stalePage).toMatchObject({ items: [], has_more: true, coverage: { kind: 'unknown', hasMoreOlder: true }, read });
    expect(staleDetail).toMatchObject({ items: [], has_more: true, read });
    expect(stalePage?.next_cursor).toBeUndefined();
    expect(staleDetail?.next_cursor).toBeUndefined();
    expect(staleDetail?.total).toBeUndefined();
    expect(transcriptDetailListResponseSchema.safeParse(staleDetail).success).toBe(true);
    expect(JSON.parse(Buffer.from(firstPage!.next_cursor!, 'base64url').toString())).toMatchObject({ v: 2, source: 'live', agentId: 'main' });
    const recovered = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeTurn: 't2' });
    expect(recovered?.items).toHaveLength(2);
    expect(recovered?.read?.stale).toBeUndefined();
    const legacy = await readSessionViewTranscriptDetails(cold, 'fixture-session', { agentId: 'main', kind: 'task',
      cursor: encode({ v: 1, agentId: 'main', kind: 'task', after: 'task-0' }) });
    expect(legacy?.items).toMatchObject([{ taskId: 'task-1' }, { taskId: 'task-2' }]);
    await expect(readSessionViewTranscriptDetails(cold, 'fixture-session', { agentId: 'main', kind: 'task', cursor: 'invalid' })).rejects.toThrow('invalid transcript detail cursor');
  });
  it('drains a stable derived live-history cursor while preparing its cold source', async () => {
    const snapshot: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true,
      items: [0, 1, 2, 3].map((ordinal) => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] })),
    };
    const service = canonicalService({ ...snapshot, hasMoreOlder: true });
    Object.assign(service, {
      forSessionLive: () => ({ agents: () => [] }), verifyTranscriptLiveCoverage: async () => true,
      isTranscriptLiveCoverageVerified: () => true, getTranscriptCursor: () => ({ seq: 4, epoch: 'same-live-epoch' }),
      readColdPageSnapshot: async () => snapshot, readFullAgentSnapshot: async () => snapshot,
    });
    const first = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeTurn: 't3', pageSize: 1 });
    expect(first?.items).toMatchObject([{ turnId: 't2' }]);
    expect(first?.read?.source).toBe('derived');
    expect(first?.next_cursor).toBeDefined();
    const second = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: first!.next_cursor, pageSize: 1 });
    expect(second?.read?.stale).toBeUndefined();
    expect(second?.items).toMatchObject([{ turnId: 't1' }]);
    const last = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: second!.next_cursor, pageSize: 1 });
    expect(last?.items).toMatchObject([{ turnId: 't0' }]);
    expect(last?.has_more).toBe(false);
    const legacy = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'derived', anchor: 'marker:old-boundary', seekTurn: 't2' })).toString('base64url');
    const stale = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: legacy });
    expect(stale).toMatchObject({ items: [], has_more: true, read: { source: 'derived', reason: 'stale_cursor', stale: { retry: 'authoritative' } } });
    const recovered = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeTurn: 't2' });
    expect(recovered?.items).toMatchObject([{ turnId: 't0' }, { turnId: 't1' }]);
  });

  it('continues a canonical older frame from cold history when the live tail has evicted it', async () => {
    const frame = { kind: 'text' as const, frameId: 'f-old', role: 'assistant' as const, text: '旧正文😀'.repeat(10_000) };
    const older: AgentTranscriptSnapshot = { ...empty(), items: [{ kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's-old', turnId: 't0', ordinal: 0, state: 'completed', frames: [frame] }] }] };
    const service = canonicalService({ ...empty(), hasMoreOlder: true });
    service.readColdSnapshot = async () => older;
    service.readCanonicalEntity = async (_sessionId, agentId, source) => {
      if (agentId !== 'main') return undefined;
      const turn = older.items.find((item) => item.kind === 'turn' && item.turnId === (source.kind === 'turn' ? source.id : source.turnId));
      if (turn?.kind !== 'turn') return undefined;
      return source.kind === 'turn' ? turn : turn.steps.find((step) => step.stepId === source.stepId)?.frames.find((item) => item.frameId === source.id);
    };
    let preview = boundedEntity(frame, { kind: 'frame', id: 'f-old', turnId: 't0', stepId: 's-old' });
    const deep = await readSessionViewTranscriptContent(service, 'fixture-session', { agentId: 'main', ref: { ...preview.contentRefs![0]!, source: { kind: 'turn', id: 't0' }, path: ['steps', 0, 'frames', 0, 'text'] } });
    expect(deep?.value).toBe(frame.text.slice(preview.text.length, preview.text.length + (deep?.value as string).length));
    while (preview.contentRefs?.length) {
      const segment = await readSessionViewTranscriptContent(service, 'fixture-session', { agentId: 'main', ref: preview.contentRefs[0]! });
      expect(segment).toBeDefined();
      preview = applyContentSegment(preview, segment!);
    }
    expect(preview.text).toBe(frame.text);
  });
  it('advances beforeTurn only from the final bounded page and inherits it through marker-only pages', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const snapshot: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true, items: [turn(0), turn(1),
      ...Array.from({ length: 1500 }, (_, index) => ({ kind: 'marker' as const, markerId: `older-${index}`, marker: 'skill' as const, payload: { text: 'recorded body'.repeat(200) } })), turn(2)] };
    const service = { forSessionLive: () => undefined,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (source: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(snapshot),
      readColdRoster: async () => [], reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value } as unknown as TranscriptService;
    let beforeItem: string | undefined;
    let boundary: string | undefined;
    const seen: string[] = [];
    let markerOnly = 0;
    do {
      const page = (await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem, pageSize: 20 }))!;
      expect(page.items.length).toBeGreaterThan(0);
      const delivered = page.items.filter(item => item.kind === 'turn');
      if (delivered.length === 0) markerOnly += 1;
      for (const item of delivered) if (boundary === undefined || item.ordinal < Number(boundary.slice(1))) boundary = item.turnId;
      seen.push(...page.items.map(item => item.kind === 'turn' ? item.turnId : item.kind === 'marker' ? item.markerId : item.refId));
      beforeItem = page.next_cursor;
      if (beforeItem !== undefined) expect(JSON.parse(Buffer.from(beforeItem, 'base64url').toString()).beforeTurn).toBe(boundary);
    } while (beforeItem !== undefined);
    expect(markerOnly).toBeGreaterThan(1);
    expect([...seen].toSorted()).toEqual(snapshot.items.map(item => item.kind === 'turn' ? item.turnId : item.kind === 'marker' ? item.markerId : item.refId).toSorted());
  });

  it('keeps forward windows contiguous through decoded-budget cuts and marker-only pages', async () => {
    const snapshot: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true, items: [
      { kind: 'turn', turnId: 't0', ordinal: 0, origin: { kind: 'user' }, steps: [], state: 'completed' },
      { kind: 'turn', turnId: 't1', ordinal: 1, origin: { kind: 'user' }, steps: [], state: 'completed' },
      ...Array.from({ length: 220 }, (_, index) => ({ kind: 'marker' as const, markerId: `marker-${index}`, marker: 'skill' as const, payload: { text: '正文😀'.repeat(1000) } })),
    ] };
    const service = { forSessionLive: () => undefined, readColdSnapshot: async () => snapshot,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (source: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(snapshot),
      readColdRoster: async () => [], reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value } as unknown as TranscriptService;
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', ...(cursor === undefined ? { afterTurn: 't0' } : { afterItem: cursor }), pageSize: 100 }))!;
      expect(jsonBytes({ code: 0, msg: 'ok', data: page, request_id: 'fixture' })).toBeLessThan(88 * 1024);
      expect(page.coverage.kind).toBe('tail');
      expect(page.items.length).toBeGreaterThan(0);
      seen.push(...page.items.map((item) => item.kind === 'marker' ? item.markerId : item.kind === 'turn' ? item.turnId : item.taskId));
      cursor = page.next_cursor;
      expect(page.has_more).toBe(cursor !== undefined);
      if (cursor !== undefined) expect(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toEqual({
        v: 2, agentId: 'main', source: 'cold', anchor: `marker:${seen.at(-1)}`, epoch: 'cold:fixture-session:main', seekTurn: 't2',
      });
    } while (cursor !== undefined);
    expect(seen).toEqual(['t1', ...Array.from({ length: 220 }, (_, index) => `marker-${index}`)]);
    await expect(readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', afterItem: 'marker:missing' })).rejects.toThrow('invalid transcript detail cursor');
  });
  it('pages catch-up at atomic batch boundaries within decoded bytes and offers a reset for an indivisible oversized batch', async () => {
    const tasks: TranscriptTask[] = Array.from({ length: 60 }, (_, index) => ({ taskId: `catch-${index}`, kind: 'shell', state: 'completed', detached: false, outputTail: '正文😀'.repeat(2000), command: 'command'.repeat(1000) }));
    const service = canonicalService({ ...empty(), tasks });
    const batches = Array.from({ length: 3 }, (_, index) => ({ seq: index + 1, ops: tasks.slice(index * 20, index * 20 + 20).map((task) => ({ op: 'task.upsert' as const, task })) }));
    service.getOpsSince = (_sessionId, _agentId, since) => ({ epoch: 'fixture-epoch', complete: true, throughSeq: 3, batches: batches.filter((batch) => batch.seq > (typeof since === 'number' ? since : since.seq)) });
    let since = { seq: 0, epoch: 'fixture-epoch' };
    const seen: number[] = [];
    let more: boolean;
    do {
      const page = (await readSessionViewTranscriptCatchUp(service, 'fixture-session', { agentId: 'main', since }))!;
      expect(jsonBytes(page)).toBeLessThan(48 * 1024);
      expect(page.complete).toBe(true);
      expect(page.through_seq).toBeGreaterThan(since.seq);
      seen.push(...page.batches.map((batch) => batch.seq));
      since = { seq: page.through_seq, epoch: page.epoch };
      more = page.has_more === true;
    } while (more);
    expect(seen).toEqual([1, 2, 3]);
    service.getOpsSince = () => ({ epoch: 'fixture-epoch', complete: true, throughSeq: 1, batches: [{ seq: 1, ops: tasks.map((task) => ({ op: 'task.upsert' as const, task })) }] });
    const reset = (await readSessionViewTranscriptCatchUp(service, 'fixture-session', { agentId: 'main', since: { seq: 0, epoch: 'fixture-epoch' } }))!;
    expect(reset.complete).toBe(false);
    expect(reset.batches).toEqual([]);
    expect(reset.has_more).toBe(false);
    expect(jsonBytes(reset)).toBeLessThan(48 * 1024);
  });
  it('pages every global task within the logical body budget and reads its exact original output', async () => {
    const body = '行😀\\\"\n'.repeat(20_000);
    const tasks: TranscriptTask[] = Array.from({ length: 100 }, (_, index) => ({ taskId: `task-${String(index).padStart(3, '0')}`, kind: 'shell', state: 'completed', detached: false, outputTail: body }));
    const service = canonicalService({ ...empty(), tasks });
    const ids: string[] = [];
    let cursor: string | undefined;
    let first: TranscriptTask | undefined;
    do {
      const page = await readSessionViewTranscriptDetails(service, 'fixture-session', { agentId: 'main', kind: 'task', limit: 100, cursor });
      expect(page?.kind).toBe('task');
      if (page?.kind !== 'task') throw new Error('Expected task page');
      expect(transcriptDetailListResponseSchema.safeParse(page).success).toBe(true);
      expect(jsonBytes({ code: 0, msg: 'ok', data: page, request_id: 'fixture' })).toBeLessThan(64 * 1024);
      expect(page.total).toBe(100);
      ids.push(...page.items.map((task) => task.taskId));
      first ??= page.items[0];
      cursor = page.next_cursor;
      expect(page.has_more).toBe(cursor !== undefined);
    } while (cursor !== undefined);
    expect(ids).toEqual(tasks.map((task) => task.taskId));
    if (first === undefined) throw new Error('Expected preview');
    let task = first;
    while (task.contentRefs?.length) {
      const segment = await readSessionViewTranscriptContent(service, 'fixture-session', { agentId: 'main', ref: task.contentRefs[0]! });
      if (segment === undefined) throw new Error('Missing canonical content');
      expect(jsonBytes(segment)).toBeLessThan(64 * 1024);
      task = applyContentSegment(task, segment);
    }
    expect(task.outputTail).toBe(body);
  });

  it('offers reachable interaction and todo collections and rejects a cursor from another agent', async () => {
    const service = canonicalService({ ...empty(), interactions: Array.from({ length: 25 }, (_, index) => ({ interactionId: `interaction-${index}`, interactionKind: 'question', state: 'answered', request: { question: `Question ${index}` } })), todos: [{ todoId: 'todos-main', items: [{ title: 'Complete fixture', status: 'in_progress' }] }] });
    const interactions = await readSessionViewTranscriptDetails(service, 'fixture-session', { agentId: 'main', kind: 'interaction', limit: 20 });
    expect(interactions?.total).toBe(25);
    expect(interactions?.has_more).toBe(true);
    expect(transcriptDetailListResponseSchema.safeParse(interactions).success).toBe(true);
    await expect(readSessionViewTranscriptDetails(service, 'fixture-session', { agentId: 'other-agent', kind: 'interaction', cursor: interactions?.next_cursor })).rejects.toThrow('invalid transcript detail cursor');
    const todos = await readSessionViewTranscriptDetails(service, 'fixture-session', { agentId: 'main', kind: 'todo' });
    expect(todos?.total).toBe(1);
    expect(todos?.has_more).toBe(false);
    expect(transcriptDetailListResponseSchema.safeParse(todos).success).toBe(true);
  });

  it('prioritizes the visible tail and old active prompt while keeping omitted prompts recoverable', async () => {
    const oldTurns = Array.from({ length: 10 }, (_, index) => ({
      kind: 'turn' as const, turnId: `old-turn-${index}`, ordinal: index, state: 'completed' as const,
      origin: { kind: 'user' as const }, promptId: `p-old-${index}`, prompt: 'old turn body '.repeat(1000), steps: [],
    }));
    const visibleTurn = { kind: 'turn' as const, turnId: 'visible-turn', ordinal: 10, state: 'completed' as const,
      origin: { kind: 'user' as const }, promptId: 'visible', prompt: 'newest visible turn', steps: [] };
    const prompts = [
      { promptId: 'p0', status: 'queued' as const, createdAt: '2026-01-01T00:00:00.000Z', content: 'queued prompt' },
      ...Array.from({ length: 10 }, (_, index) => ({ promptId: `p-old-${index}`, status: 'completed' as const, createdAt: '2026-01-01T00:00:01.000Z', content: `old prompt ${index}` })),
      { promptId: 'visible', status: 'completed' as const, createdAt: '2026-01-01T00:00:02.000Z', content: 'visible prompt' },
      ...Array.from({ length: 10 }, (_, index) => ({ promptId: `p-new-${index}`, status: 'completed' as const, createdAt: '2026-01-01T00:00:03.000Z', content: `new prompt ${index}` })),
    ];
    const source: AgentTranscriptSnapshot = { ...empty(), items: [...oldTurns, visibleTurn], prompts };
    const bounded = boundedTranscriptSnapshot(source, 'main', 'tail', 16 * 1024);
    expect(bounded.items).toEqual([expect.objectContaining({ turnId: 'visible-turn', promptId: 'visible' })]);
    expect(bounded.prompts.map((prompt) => prompt.promptId)).toEqual(expect.arrayContaining(['p0', 'visible']));
    expect(bounded.prompts.map((prompt) => prompt.promptId)).not.toContain('p-old-0');
    expect(bounded.prompts).toHaveLength(8);
    expect(jsonBytes(bounded.prompts)).toBeLessThanOrEqual(4 * 1024);
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(16 * 1024);
    expect(bounded.globalCoverage?.prompts).toEqual({ returned: 8, total: 22, hasMore: true });

    const wide = boundedTranscriptSnapshot(source, 'main');
    expect(wide.items).toHaveLength(oldTurns.length + 1);
    expect(wide.prompts.map((prompt) => prompt.promptId)).toEqual(expect.arrayContaining(['p0', 'visible']));
    expect(wide.prompts.map((prompt) => prompt.promptId)).not.toContain('p-old-0');
    expect(wide.prompts).toHaveLength(8);
    expect(jsonBytes(wide.prompts)).toBeLessThanOrEqual(4 * 1024);

    const service = canonicalService(source);
    const recovered = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const page = await readSessionViewTranscriptDetails(service, 'fixture-session', { agentId: 'main', kind: 'prompt', limit: 8, cursor });
      expect(page?.kind).toBe('prompt');
      if (page?.kind !== 'prompt') throw new Error('Expected prompt page');
      expect(transcriptDetailListResponseSchema.safeParse(page).success).toBe(true);
      expect(jsonBytes({ code: 0, msg: 'ok', data: page, request_id: 'fixture' })).toBeLessThan(48 * 1024);
      for (const prompt of page.items) recovered.set(prompt.promptId, String(prompt.content));
      cursor = page.next_cursor;
    } while (cursor !== undefined);
    expect(recovered.size).toBe(prompts.length);
    expect(recovered.get('p0')).toBe('queued prompt');
    expect(recovered.get('p-old-0')).toBe('old prompt 0');
    expect(recovered.get('visible')).toBe('visible prompt');
  });

  it('uses tail structure windows for cold initial pages and baselines without changing explicit history pages', async () => {
    const turnFor = (turnId: string, ordinal: number): TranscriptTurn => ({
      kind: 'turn', turnId, ordinal, state: 'completed', origin: { kind: 'user' },
      steps: Array.from({ length: 12 }, (_, step) => ({
        kind: 'step' as const, turnId, stepId: `${turnId}-s${step}`, ordinal: step, state: 'completed' as const,
        frames: Array.from({ length: 12 }, (_, frame) => ({ kind: 'text' as const, frameId: `${turnId}-f${step}-${frame}`, role: 'assistant' as const, text: `saved-${turnId}-${step}-${frame}` })),
      })),
    });
    const source: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true, items: [turnFor('t0', 0), turnFor('t1', 1)] };
    const cold = {
      forSessionLive: () => undefined,
      readColdSnapshot: async () => source,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (snapshot: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(source),
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const latest = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main' });
    const latestTurn = latest?.items.find((item) => item.kind === 'turn' && item.turnId === 't1');
    if (latestTurn?.kind !== 'turn') throw new Error('Expected latest turn');
    expect(latestTurn.steps.map((step) => step.stepId)).toEqual(Array.from({ length: 8 }, (_, index) => `t1-s${index + 4}`));
    expect(latestTurn.steps.at(-1)?.frames.map((frame) => frame.frameId)).toEqual(Array.from({ length: 8 }, (_, index) => `t1-f11-${index + 4}`));

    const baseline = await readColdSessionViewBaseline(cold, 'fixture-session', 'main', 'delta', new AbortController().signal);
    const baselineTurn = baseline?.snapshot.items.find((item) => item.kind === 'turn' && item.turnId === 't1');
    if (baselineTurn?.kind !== 'turn') throw new Error('Expected baseline turn');
    expect(baselineTurn.steps.map((step) => step.stepId)).toEqual(Array.from({ length: 8 }, (_, index) => `t1-s${index + 4}`));

    const history = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeTurn: 't1' });
    const historyTurn = history?.items.find((item) => item.kind === 'turn');
    if (historyTurn?.kind !== 'turn') throw new Error('Expected history turn');
    expect(historyTurn.turnId).toBe('t0');
    expect(historyTurn.steps.map((step) => step.stepId)).toEqual(Array.from({ length: 8 }, (_, index) => `t0-s${index}`));
    expect(historyTurn.steps[0]?.frames.map((frame) => frame.frameId)).toEqual(Array.from({ length: 8 }, (_, index) => `t0-f0-${index}`));

    const newer = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', afterTurn: 't0' });
    const newerTurn = newer?.items.find((item) => item.kind === 'turn');
    if (newerTurn?.kind !== 'turn') throw new Error('Expected newer turn');
    expect(newerTurn.turnId).toBe('t1');
    expect(newerTurn.steps.map((step) => step.stepId)).toEqual(Array.from({ length: 8 }, (_, index) => `t1-s${index}`));
    expect(newerTurn.steps[0]?.frames.map((frame) => frame.frameId)).toEqual(Array.from({ length: 8 }, (_, index) => `t1-f0-${index}`));
  });

  it.each(['before-turn', 'before-item', 'latest'] as const)('reloads one canonical tail preview for a single %s page and keeps history pages head-first', async (position) => {
    const step = (turnId: string, ordinal: number, stepId = `${turnId}-s${ordinal}`): TranscriptStep => ({
      kind: 'step' as const, turnId, stepId, ordinal, state: 'completed' as const,
      frames: [{ kind: 'text' as const, frameId: `${stepId}-f`, role: 'assistant' as const, text: `saved ${stepId}` }],
    });
    const turnFor = (turnId: string, ordinal: number, steps = Array.from({ length: 18 }, (_, index) => step(turnId, index))): TranscriptTurn => ({
      kind: 'turn', turnId, ordinal, state: 'completed', origin: { kind: 'user' }, prompt: `${turnId} prompt`, steps,
    });
    const stale = turnFor('t1', 1);
    const echoed = boundedEntity(stale, { kind: 'turn', id: 't1' }, undefined, 'main', 'tail');
    const staleRef = echoed.contentRefs?.find((ref) => ref.direction === 'backward' && ref.path.length === 1 && ref.path[0] === 'steps');
    if (staleRef === undefined) throw new Error('Expected stale backward steps ref');
    expect(staleRef.total - staleRef.offset).toBe(8);
    expect(staleRef.total).toBe(18);
    const canonical = turnFor('t1', 1, [step('t1', 0, 't1-replaced'), ...stale.steps.slice(1)]);
    expect(() => readContentSegment(canonical, staleRef)).toThrow('Content changed');
    const windowPreview = position === 'before-item' ? boundedEntity(stale, { kind: 'turn', id: 't1' }, undefined, 'main', 'head') : echoed;
    const source: AgentTranscriptSnapshot = {
      ...empty(), hasMoreOlder: false, items: position === 'latest' ? [turnFor('t0', 0), windowPreview] : [turnFor('t0', 0), windowPreview, turnFor('t2', 2, [])],
    };
    const cold = {
      forSessionLive: () => undefined,
      readColdSnapshot: async () => source,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (snapshot: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(source),
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      readCanonicalEntity: async (_sessionId: string, _agentId: string, source: { kind: string; id: string }) => {
        if (source.kind !== 'turn') return undefined;
        if (source.id === 't1') return canonical;
        if (source.id === 't0') return turnFor('t0', 0);
        return undefined;
      },
    } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeTurn: position === 'before-turn' ? 't2' : undefined,
      beforeItem: position === 'before-item' ? 'turn:t2' : undefined, pageSize: 1 });
    const turn = page?.items.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('Expected canonical preview');
    expect(turn.turnId).toBe('t1');
    expect(turn.prompt).toBe('t1 prompt');
    const fresh = turn.contentRefs?.find((ref) => ref.direction === 'backward' && ref.path.length === 1 && ref.path[0] === 'steps');
    if (fresh === undefined) throw new Error('Expected fresh backward steps ref');
    expect(fresh.revision).not.toBe(staleRef.revision);
    expect(fresh.total).toBe(18);
    expect(fresh.total - fresh.offset).toBeLessThanOrEqual(8);
    expect(() => readContentSegment(canonical, fresh)).not.toThrow();
    expect(page?.has_more).toBe(true);
    expect(page?.coverage.kind).toBe('unknown');
    expect(page?.read?.stale).toBeUndefined();
    const eof = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeTurn: 't1', pageSize: 1 });
    expect(eof?.items.find((item) => item.kind === 'turn')).toMatchObject({ turnId: 't0' });
    expect(eof?.has_more).toBe(false);
    expect(eof?.next_cursor).toBeUndefined();
    expect(eof?.coverage.kind).not.toBe('full');
    const history = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeTurn: 't2' });
    const historyTurn = history?.items.find((item) => item.kind === 'turn' && item.turnId === 't0');
    if (historyTurn?.kind !== 'turn') throw new Error('Expected history turn');
    expect(historyTurn.steps.map((entry) => entry.stepId).slice(0, 2)).toEqual(['t0-s0', 't0-s1']);
    expect(historyTurn.contentRefs?.find((ref) => ref.path.length === 1 && ref.path[0] === 'steps')?.direction).not.toBe('backward');
  });

  it.each(['before-turn', 'before-item'] as const)('keeps a prompt-only %s preview on the cold-page source without canonical replay', async (position) => {
    const turn: TranscriptTurn = { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' },
      promptId: 'prompt-zero', prompt: 'opening '.repeat(20_000), startedAt: '2025-01-01T00:00:00.000Z', steps: [] };
    const next: TranscriptTurn = { ...turn, turnId: 't1', ordinal: 1, promptId: 'prompt-one', prompt: 'next' };
    const source: AgentTranscriptSnapshot = { ...empty(), items: [turn, next] };
    const canonical = vi.fn(async () => turn);
    const cold = {
      forSessionLive: () => undefined,
      readColdSnapshot: async () => source,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (snapshot: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(source),
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      readCanonicalEntity: canonical,
    } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', pageSize: 1,
      beforeTurn: position === 'before-turn' ? 't1' : undefined, beforeItem: position === 'before-item' ? 'turn:t1' : undefined });
    const preview = page?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't0');
    expect(preview?.promptId).toBe('prompt-zero');
    expect(turn.prompt?.startsWith(preview?.prompt ?? '')).toBe(true);
    expect(preview?.contentRefs).toContainEqual(expect.objectContaining({ path: ['prompt'], kind: 'text' }));
    expect(canonical).not.toHaveBeenCalled();
  });

  it('still opens a legal oversized turn header on the single before-turn preview', async () => {
    const turn: TranscriptTurn = {
      kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'H'.repeat(180_000),
      steps: Array.from({ length: 18 }, (_, ordinal) => ({
        kind: 'step', turnId: 't0', stepId: `s${ordinal}`, ordinal, state: 'completed',
        frames: [{ kind: 'text', frameId: `f${ordinal}`, role: 'assistant', text: `saved ${ordinal}` }],
      })),
    };
    const next: TranscriptTurn = { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [] };
    const source: AgentTranscriptSnapshot = { ...empty(), items: [turn, next] };
    const cold = {
      forSessionLive: () => undefined,
      readColdSnapshot: async () => source,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (snapshot: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(source),
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      readCanonicalEntity: async () => turn,
    } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeTurn: 't1', pageSize: 1 });
    const preview = page?.items.find((item) => item.kind === 'turn' && item.turnId === 't0');
    if (preview?.kind !== 'turn') throw new Error('Expected oversized header preview');
    expect(jsonBytes(preview)).toBeLessThan(160 * 1024);
    expect(preview.prompt?.length).toBeLessThan(turn.prompt!.length);
    const ref = preview.contentRefs?.find((entry) => entry.direction === 'backward' && entry.path[0] === 'steps');
    if (ref === undefined) throw new Error('Expected steps continuation');
    expect(() => readContentSegment(turn, ref)).not.toThrow();
    expect(page?.coverage.kind).not.toBe('full');
  });

  it('seeks an older turn across a disconnected header instead of stopping on that cursor', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const tail: AgentTranscriptSnapshot = { ...empty(), items: [turn(0), turn(90), turn(91)], hasMoreOlder: true, toolCallCountKnown: true };
    const middle: AgentTranscriptSnapshot = { ...empty(), items: Array.from({ length: 16 }, (_, index) => turn(30 + index)), hasMoreOlder: true, toolCallCountKnown: true };
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'reset', agentId: 'main', snapshot: tail }]);
    const sought: string[] = [];
    const service = {
      forSessionLive: () => ({ agents: () => [] }),
      ensureAgentHistory: async () => transcript,
      verifyTranscriptLiveCoverage: async () => false,
      isTranscriptLiveCoverageVerified: () => false,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'gap-epoch' }),
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      readColdPageSnapshot: async () => tail,
      readAnchoredColdSnapshot: async (_sessionId: string, _agentId: string, beforeTurn: string) => {
        sought.push(beforeTurn);
        return beforeTurn === 't40' ? middle : undefined;
      },
      readFullAgentSnapshot: async (_sessionId: string, _agentId: string, _transcript: AgentTranscript, _signal?: AbortSignal, _project?: unknown, _beforeTurn?: string, pageSource?: AgentTranscriptSnapshot) => pageSource ?? tail,
    } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: 'turn:t40', pageSize: 20 });
    expect(sought).toEqual(['t40']);
    expect(page?.items.map((item) => item.kind === 'turn' ? item.turnId : item.kind)).toEqual(Array.from({ length: 10 }, (_, index) => `t${30 + index}`));
    expect(page?.items.some((item) => item.kind === 'turn' && item.turnId === 't0')).toBe(false);
    expect(page?.has_more).toBe(true);
    const again = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: page!.next_cursor, pageSize: 20 });
    expect(again?.items).toEqual([]);
    expect(again?.has_more).toBe(true);
    expect(again?.read?.readiness).toBe('partial');
    expect(sought).toContain('t30');
  });

  it('keeps a contiguous cold window on its cursor without seeking backward', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const window: AgentTranscriptSnapshot = { ...empty(), items: [0, 1, 2, 3, 4, 5].map(turn), hasMoreOlder: true, toolCallCountKnown: true };
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'reset', agentId: 'main', snapshot: window }]);
    let sought = 0;
    const service = {
      forSessionLive: () => ({ agents: () => [] }),
      ensureAgentHistory: async () => transcript,
      verifyTranscriptLiveCoverage: async () => true,
      isTranscriptLiveCoverageVerified: () => true,
      getTranscriptCursor: () => ({ seq: 6, epoch: 'contiguous-epoch' }),
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      readColdPageSnapshot: async () => window,
      readAnchoredColdSnapshot: async () => { sought += 1; return undefined; },
      readFullAgentSnapshot: async () => window,
    } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: 'turn:t3', pageSize: 20 });
    expect(sought).toBe(0);
    expect(page?.items.map((item) => item.kind === 'turn' ? item.turnId : item.kind)).toEqual(['t0', 't1', 't2']);
  });

  it('extends past a tail that does not yet contain an older marker cursor', async () => {
    const turn = (ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const marker = (markerId: string) => ({ kind: 'marker' as const, markerId, marker: 'compaction' as const });
    const stages: AgentTranscriptSnapshot[] = [
      { ...empty(), items: [turn(80), turn(81)], hasMoreOlder: true },
      { ...empty(), items: [turn(50), turn(80), turn(81)], hasMoreOlder: true },
      { ...empty(), items: [turn(10), marker('m-old'), turn(11), turn(50), turn(80), turn(81)], hasMoreOlder: true },
    ];
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'reset', agentId: 'main', snapshot: stages[0]! }]);
    let step = 0;
    const service = {
      forSessionLive: () => ({ agents: () => [] }),
      ensureAgentHistory: async () => transcript,
      verifyTranscriptLiveCoverage: async () => false,
      isTranscriptLiveCoverageVerified: () => false,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'marker-epoch' }),
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (source: AgentTranscriptSnapshot) => AgentTranscriptSnapshot, _signal?: AbortSignal, extend?: boolean) => {
        if (extend) step += 1;
        return project(stages[Math.min(step, stages.length - 1)]!);
      },
      readFullAgentSnapshot: async (_sessionId: string, _agentId: string, _transcript: AgentTranscript, _signal?: AbortSignal, _project?: unknown, _beforeTurn?: string, pageSource?: AgentTranscriptSnapshot) => pageSource ?? stages[0]!,
    } as unknown as TranscriptService;
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: 'marker:m-old', pageSize: 20 });
    expect(step).toBeGreaterThanOrEqual(2);
    expect(page?.items.map((item) => item.kind === 'turn' ? item.turnId : item.kind === 'marker' ? item.markerId : item.kind)).toEqual(['t10']);
    const next = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: page!.next_cursor, pageSize: 20 });
    expect(next?.items.map((item) => item.kind === 'turn' ? item.turnId : item.kind)).toEqual([]);
    expect(next?.has_more).toBe(true);
  });

  it('pages a long item key through a cursor the page input accepts', async () => {
    const longId = `t${'x'.repeat(400)}`;
    const turn = (turnId: string, ordinal: number): TranscriptTurn => ({ kind: 'turn', turnId, ordinal, state: 'completed', origin: { kind: 'user' }, steps: [] });
    const source: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true, items: [turn('t0', 0), turn('t1', 1), turn(longId, 2), turn('t9', 9)] };
    const cold = {
      forSessionLive: () => undefined,
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (snapshot: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(source),
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    } as unknown as TranscriptService;
    const first = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeItem: 'turn:t9', pageSize: 1 });
    expect(first?.items).toMatchObject([{ turnId: longId }]);
    expect(first?.next_cursor).toBeDefined();
    expect(first!.next_cursor!.length).toBeLessThanOrEqual(512);
    expect(sessionViewTranscriptPageInputSchema.safeParse({ agentId: 'main', beforeItem: first!.next_cursor }).success).toBe(true);
    const decoded = JSON.parse(Buffer.from(first!.next_cursor!, 'base64url').toString('utf8')) as { anchor: string };
    expect(decoded.anchor.startsWith('~')).toBe(true);
    expect(decoded.anchor).not.toContain(longId);
    const second = await readSessionViewTranscriptPage(cold, 'fixture-session', { agentId: 'main', beforeItem: first!.next_cursor, pageSize: 20 });
    expect(second?.items.map((item) => item.kind === 'turn' ? item.turnId : item.kind)).toEqual(['t0', 't1']);
    expect(second?.has_more).toBe(false);
    const longMarkerId = `m-${'y'.repeat(2000)}`;
    const bounded = boundedTranscriptSnapshot({ ...empty(), hasMoreOlder: true, items: [{ kind: 'marker', markerId: longMarkerId, marker: 'compaction' }, turn('t9', 9)] }, 'main');
    expect(bounded.olderCursor).toBeDefined();
    expect(bounded.olderCursor!.length).toBeLessThanOrEqual(512);
    expect(bounded.olderCursor!.startsWith('~')).toBe(true);
    expect(bounded.olderCursor).not.toContain(longMarkerId);
  });

  it('rejects a digest cursor that matches nothing once history is complete', async () => {
    const snapshot: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true, items: [
      { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, steps: [] },
      { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [] },
    ] };
    const service = canonicalService(snapshot);
    Object.assign(service, {
      verifyTranscriptLiveCoverage: async () => true,
      isTranscriptLiveCoverageVerified: () => true,
      getTranscriptCursor: () => ({ seq: 2, epoch: 'complete-epoch' }),
      forSessionLive: () => ({ agents: () => [] }),
    });
    await expect(readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: `~${'ab'.repeat(32)}.11` })).rejects.toThrow('invalid transcript detail cursor');
    await expect(readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', beforeItem: 'marker:missing' })).rejects.toThrow('invalid transcript detail cursor');
  });

  it('consumes server-segmented Klient+KAP transcript responses above 1114112 bytes (short-ID multi-entity todo page and oversized skeleton) and continues their exact bodies', async () => {
    const fullNote = '长笔记段落😀'.repeat(10_000);
    const todos = Array.from({ length: 18 }, (_, index) => ({
      todoId: `todo-${String(index).padStart(2, '0')}`,
      items: Array.from({ length: 160 }, (_, itemIndex) => ({
        title: `任务项 ${index}-${itemIndex} ${'说明内容'.repeat(24)}`,
        status: (itemIndex % 3 === 0 ? 'done' : itemIndex % 3 === 1 ? 'in_progress' : 'pending') as 'done' | 'in_progress' | 'pending',
      })),
      notes: {
        goal: index === 0 ? fullNote : `目标 ${index}`,
        directives: `指令 ${index}`,
        decided: `决定 ${index}`,
        evidence: `证据 ${index}`,
        next: `下一步 ${index}`,
      },
      updatedAt: '2026-11-07T00:00:00.000Z',
    }));
    const fullText = '段落😀'.repeat(15_000);
    const skeletonTurn: TranscriptTurn = {
      kind: 'turn',
      turnId: 't0',
      ordinal: 0,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: fullText,
      steps: Array.from({ length: 8 }, (_, stepOrdinal) => ({
        kind: 'step' as const,
        stepId: `s${stepOrdinal}`,
        turnId: 't0',
        ordinal: stepOrdinal,
        state: 'completed' as const,
        frames: Array.from({ length: 8 }, (_, frameOrdinal) => ({
          kind: 'text' as const,
          frameId: `f-${stepOrdinal}-${frameOrdinal}-${stepOrdinal === 7 && frameOrdinal === 7 ? 'x'.repeat(1_200_000) : 'short'}`,
          role: 'assistant' as const,
          text: stepOrdinal === 7 && frameOrdinal === 7 ? fullText : `reply-${stepOrdinal}-${frameOrdinal}`,
        })),
      })),
    };
    const snapshot: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true, items: [skeletonTurn], todos };
    const service = canonicalService(snapshot);
    Object.assign(service, {
      forSessionLive: () => ({ ensureAgent: () => { const t = new AgentTranscript('main'); t.apply([{ op: 'reset', agentId: 'main', snapshot }]); return t; }, getAgent: () => { const t = new AgentTranscript('main'); t.apply([{ op: 'reset', agentId: 'main', snapshot }]); return t; }, agents: () => [] }),
      verifyTranscriptLiveCoverage: async () => true,
      isTranscriptLiveCoverageVerified: () => true,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'oversized-header-epoch' }),
      readCanonicalEntity: async () => skeletonTurn,
    });
    const app = Fastify({ forceCloseConnections: true });
    registerSessionViewHttp(app, {} as Scope, { sessionViewTranscriptService: service });
    await app.register(async (api) => {
      registerTranscriptRoutes(api as unknown as Parameters<typeof registerTranscriptRoutes>[0], { core: {} as Scope, transcriptService: service });
    }, { prefix: '/api' });
    const endpoint = await app.listen({ port: 0, host: '127.0.0.1' });
    const klient = createKlient({ endpoint });
    try {
      const rawTodos = await fetch(`${endpoint}/api/sessions/fixture-session/transcript/details?agent_id=main&kind=todo&limit=18`);
      expect(rawTodos.status).toBe(200);
      const rawTodosText = await rawTodos.text();
      expect(Buffer.byteLength(rawTodosText, 'utf8')).toBeGreaterThan(940 * 1024);
      expect(Buffer.byteLength(rawTodosText, 'utf8')).toBeLessThan(1024 * 1024 + 64 * 1024);

      const todoPage = await klient.session('fixture-session').view.transcript.entities!({ agentId: 'main', kind: 'todo', limit: 18 });
      if (todoPage.kind !== 'todo') throw new Error('Expected todo page');
      expect(todoPage.items.length).toBeGreaterThan(1);
      let firstTodo = todoPage.items[0]!;
      expect(firstTodo.todoId).toBe('todo-00');
      expect(firstTodo.notes?.goal?.length).toBeLessThan(fullNote.length);
      while (firstTodo.contentRefs?.length) {
        const segment = await klient.session('fixture-session').view.transcript.content!({ agentId: 'main', ref: firstTodo.contentRefs[0]! });
        firstTodo = applyContentSegment(firstTodo, segment);
      }
      expect(firstTodo.notes?.goal).toBe(fullNote);
      expect(firstTodo.items).toHaveLength(160);

      const raw = await fetch(`${endpoint}/api/klient/session-view/fixture-session/transcript?agent_id=main&page_size=1&transcript_coverage_version=${TRANSCRIPT_COVERAGE_VERSION}`);
      expect(raw.status).toBe(200);
      const rawText = await raw.text();
      expect(Buffer.byteLength(rawText, 'utf8')).toBeGreaterThan(1024 * 1024 + 64 * 1024);

      const page = await klient.session('fixture-session').view.transcript.page({ agentId: 'main', pageSize: 1 });
      let current = page.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't0')!;
      expect(current).toBeDefined();
      expect(current.prompt!.length).toBeLessThan(fullText.length);
      while (current.contentRefs?.length) {
        const segment = await klient.session('fixture-session').view.transcript.content!({ agentId: 'main', ref: current.contentRefs[0]! });
        current = applyContentSegment(current, segment);
      }
      expect(current.prompt).toBe(fullText);
      let lastFrame = current.steps.at(-1)!.frames.at(-1)!;
      if (lastFrame.kind !== 'text') throw new Error('Expected text frame');
      while (lastFrame.contentRefs?.length) {
        const segment = await klient.session('fixture-session').view.transcript.content!({ agentId: 'main', ref: lastFrame.contentRefs[0]! });
        lastFrame = applyContentSegment(lastFrame, segment);
      }
      expect(lastFrame.text).toBe(fullText);
    } finally {
      await klient.close();
      await app.close();
    }
  });

  it('pages user-messages and plans above 1114112 bytes without assembling the full list response', async () => {
    const userTexts = Array.from({ length: 4 }, (_, index) => `${'m'.repeat(400_000)}ENDMARK-user-${index}`);
    const singleUser = `${'u'.repeat(1_200_000)}ENDMARK-single-user`;
    const planTexts = Array.from({ length: 4 }, (_, index) => `${'p'.repeat(400_000)}ENDMARK-plan-${index}`);
    const singlePlan = `${'q'.repeat(1_200_000)}ENDMARK-single-plan`;
    const planBody = (text: string) => ({ kind: 'plan_review', plan: text, path: '/tmp/plan.md' });
    const turns: TranscriptTurn[] = [
      ...userTexts.map((prompt, index): TranscriptTurn => ({
        kind: 'turn', turnId: `t${index}`, ordinal: index, state: 'completed', origin: { kind: 'user' }, prompt, steps: [],
      })),
      { kind: 'turn', turnId: 't4', ordinal: 4, state: 'completed', origin: { kind: 'user' }, prompt: singleUser, steps: [] },
      ...planTexts.map((plan, index): TranscriptTurn => ({
        kind: 'turn', turnId: `t${index + 5}`, ordinal: index + 5, state: 'completed', origin: { kind: 'user' }, prompt: `plan ${index}`,
        steps: [{ kind: 'step', stepId: `s${index}`, turnId: `t${index + 5}`, ordinal: 0, state: 'completed', frames: [{
          kind: 'tool', frameId: `frame-${index}`, toolCallId: `call_plan_${index}`, name: 'ExitPlanMode', state: 'done',
          display: planBody(plan),
          output: `Plan saved to: /tmp/plan.md\n\n## Approved Plan:\n${plan}`,
        }] }],
      })),
      { kind: 'turn', turnId: 't9', ordinal: 9, state: 'completed', origin: { kind: 'user' }, prompt: 'single plan',
        steps: [{ kind: 'step', stepId: 's-single', turnId: 't9', ordinal: 0, state: 'completed', frames: [{
          kind: 'tool', frameId: 'frame-single', toolCallId: 'call_plan_single', name: 'ExitPlanMode', state: 'done',
          display: planBody(singlePlan),
          output: `Plan saved to: /tmp/plan.md\n\n## Approved Plan:\n${singlePlan}`,
        }] }] },
    ];
    const interactions = [
      ...planTexts.map((plan, index) => ({
        interactionId: `apr-${index}`, interactionKind: 'approval' as const, toolCallId: `call_plan_${index}`, state: 'approved' as const,
        request: { display: planBody(plan) }, response: { decision: 'approved', selectedLabel: 'Go' },
      })),
      {
        interactionId: 'apr-single', interactionKind: 'approval' as const, toolCallId: 'call_plan_single', state: 'approved' as const,
        request: { display: planBody(singlePlan) }, response: { decision: 'approved', selectedLabel: 'Go' },
      },
    ];
    const snapshot: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true, items: turns, interactions };
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'reset', agentId: 'main', snapshot }]);
    const readFullAgentSnapshot = vi.fn();
    const readColdSnapshot = vi.fn();
    const service = {
      forSessionLive: () => ({
        ensureAgent: () => transcript,
        getAgent: () => transcript,
        agents: () => [{ agentId: 'main', type: 'main' as const }],
      }),
      whenReady: async () => {},
      ensureAgentHistory: async () => transcript,
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      verifyTranscriptLiveCoverage: async () => true,
      isTranscriptLiveCoverageVerified: () => true,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'listed-epoch' }),
      readFullAgentSnapshot,
      readColdSnapshot,
    } as unknown as TranscriptService;
    const app = Fastify({ forceCloseConnections: true });
    registerSessionViewHttp(app, {} as Scope, { sessionViewTranscriptService: service });
    await app.register(async (api) => {
      registerTranscriptRoutes(api as unknown as Parameters<typeof registerTranscriptRoutes>[0], { core: {} as Scope, transcriptService: service });
    }, { prefix: '/api' });
    const endpoint = await app.listen({ port: 0, host: '127.0.0.1' });
    const klient = createKlient({ endpoint });
    try {
      const rawUsers = await fetch(`${endpoint}/api/sessions/fixture-session/transcript/user-messages?agent_id=main`);
      expect(rawUsers.status).toBe(200);
      const rawUserText = await rawUsers.text();
      expect(Buffer.byteLength(rawUserText, 'utf8')).toBeLessThan(256 * 1024);
      expect(rawUserText).not.toContain('ENDMARK-user-0');
      expect(rawUserText).not.toContain('ENDMARK-single-user');
      const users = await klient.session('fixture-session').view.userMessages!({ agentId: 'main' });
      expect(users.agents[0]?.messages.map((message) => message.prompt)).toEqual([
        ...userTexts,
        singleUser,
        ...planTexts.map((_, index) => `plan ${index}`),
        'single plan',
      ]);
      expect(singleUser.length).toBeGreaterThan(1_114_112);
      expect(userTexts.join('').length + singleUser.length).toBeGreaterThan(1_114_112);

      const rawPlans = await fetch(`${endpoint}/api/sessions/fixture-session/transcript/plan?agent_id=main`);
      expect(rawPlans.status).toBe(200);
      const rawPlanText = await rawPlans.text();
      expect(Buffer.byteLength(rawPlanText, 'utf8')).toBeLessThan(256 * 1024);
      expect(rawPlanText).not.toContain('ENDMARK-plan-0');
      expect(rawPlanText).not.toContain('ENDMARK-single-plan');
      const plans = await klient.session('fixture-session').view.plans!({ agentId: 'main' });
      expect(plans.plans.map((plan) => plan.plan)).toEqual([...planTexts, singlePlan]);
      expect(plans.plans.every((plan) => plan.source === 'interaction')).toBe(true);
      expect(singlePlan.length).toBeGreaterThan(1_114_112);
      expect(readFullAgentSnapshot).not.toHaveBeenCalled();
      expect(readColdSnapshot).not.toHaveBeenCalled();
    } finally {
      await klient.close();
      await app.close();
    }
  });

  it('pages a roster of agents inside one response budget and still assembles every user message', async () => {
    const agentIds = ['main', ...Array.from({ length: 19 }, (_, index) => `sub-${index}`)];
    const prompts = new Map(agentIds.map((agentId) => [agentId, [0, 1, 2].map((index) => {
      const mark = `ENDMARK-${agentId}-${index}`;
      return `${'m'.repeat(20_000 - mark.length)}${mark}`;
    })]));
    const transcripts = new Map(agentIds.map((agentId) => {
      const transcript = new AgentTranscript(agentId);
      const items: TranscriptTurn[] = prompts.get(agentId)!.map((prompt, index) => ({
        kind: 'turn', turnId: `t${index}`, ordinal: index, state: 'completed', origin: { kind: 'user' }, prompt, steps: [],
      }));
      transcript.apply([{ op: 'reset', agentId, snapshot: { ...empty(), toolCallCountKnown: true, items } }]);
      return [agentId, transcript] as const;
    }));
    const reads: string[] = [];
    const service = {
      forSessionLive: () => ({
        ensureAgent: (agentId: string) => transcripts.get(agentId),
        getAgent: (agentId: string) => transcripts.get(agentId),
        agents: () => agentIds.map((agentId) => ({ agentId, type: agentId === 'main' ? 'main' as const : 'sub' as const })),
      }),
      whenReady: async () => {},
      ensureAgentHistory: async (_sessionId: string, agentId: string) => {
        reads.push(agentId);
        return transcripts.get(agentId);
      },
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      verifyTranscriptLiveCoverage: async () => true,
      isTranscriptLiveCoverageVerified: () => true,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'roster-epoch' }),
    } as unknown as TranscriptService;
    const app = Fastify({ forceCloseConnections: true });
    registerSessionViewHttp(app, {} as Scope, { sessionViewTranscriptService: service });
    await app.register(async (api) => {
      registerTranscriptRoutes(api as unknown as Parameters<typeof registerTranscriptRoutes>[0], { core: {} as Scope, transcriptService: service });
    }, { prefix: '/api' });
    const endpoint = await app.listen({ port: 0, host: '127.0.0.1' });
    const klient = createKlient({ endpoint });
    try {
      const raw = await fetch(`${endpoint}/api/sessions/fixture-session/transcript/user-messages`);
      expect(raw.status).toBe(200);
      const rawText = await raw.text();
      const rawBytes = Buffer.byteLength(rawText, 'utf8');
      expect(rawBytes).toBeLessThan(1_114_112);
      expect(rawBytes).toBeGreaterThan(32 * 1024);
      expect(rawText).not.toContain('ENDMARK-sub-18-0');
      expect(new Set(reads).size).toBeLessThan(agentIds.length);
      const first = JSON.parse(rawText) as { data: { agents: Array<{ agent_id: string }>; next_cursor?: string } };
      expect(first.data.agents.map((agent) => agent.agent_id)).toEqual(['main']);
      expect(first.data.next_cursor).toEqual(expect.any(String));
      const continued = await fetch(`${endpoint}/api/sessions/fixture-session/transcript/user-messages?cursor=${encodeURIComponent(first.data.next_cursor!)}`);
      expect(continued.status).toBe(200);
      const continuedText = await continued.text();
      expect(Buffer.byteLength(continuedText, 'utf8')).toBeLessThan(1_114_112);
      expect(continuedText).toContain('"agent_id":"sub-0"');
      expect(continuedText).not.toContain('"agent_id":"main"');

      const users = await klient.session('fixture-session').view.userMessages!();
      expect(users.agents.map((agent) => agent.agent_id)).toEqual(agentIds);
      expect(users.agents.map((agent) => agent.messages.map((message) => message.prompt))).toEqual(agentIds.map((agentId) => prompts.get(agentId)));
      expect(agentIds.reduce((sum, agentId) => sum + prompts.get(agentId)!.join('').length, 0)).toBeGreaterThan(1_114_112);

      const one = await klient.session('fixture-session').view.userMessages!({ agentId: 'sub-18' });
      expect(one.agents.map((agent) => agent.agent_id)).toEqual(['sub-18']);
      expect(one.agents[0]?.messages.map((message) => message.prompt)).toEqual(prompts.get('sub-18'));
      expect(one.agents[0]?.has_more).toBeUndefined();
    } finally {
      await klient.close();
      await app.close();
    }
  });

  it('continues older plans inside the same turn instead of skipping that turn', async () => {
    const planTexts = [0, 1, 2, 3].map((index) => {
      const mark = `ENDMARK-same-${index}`;
      return `${'p'.repeat(24_000 - mark.length)}${mark}`;
    });
    const older = 'ENDMARK-older-plan';
    const planBody = (text: string) => ({ kind: 'plan_review', plan: text, path: '/tmp/plan.md' });
    const frames = planTexts.map((plan, index) => ({
      kind: 'tool' as const, frameId: `frame-${index}`, toolCallId: `call_same_${index}`, name: 'ExitPlanMode', state: 'done' as const,
      display: planBody(plan),
      output: `Plan saved to: /tmp/plan.md\n\n## Approved Plan:\n${plan}`,
    }));
    const turns: TranscriptTurn[] = [
      { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'older',
        steps: [{ kind: 'step', stepId: 's-old', turnId: 't0', ordinal: 0, state: 'completed', frames: [{
          kind: 'tool', frameId: 'frame-old', toolCallId: 'call_old', name: 'ExitPlanMode', state: 'done',
          display: planBody(older), output: `Plan saved to: /tmp/plan.md\n\n## Approved Plan:\n${older}`,
        }] }] },
      { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt: 'same turn',
        steps: frames.map((frame, index) => ({ kind: 'step' as const, stepId: `s${index}`, turnId: 't1', ordinal: index, state: 'completed' as const, frames: [frame] })) },
    ];
    const interactions = [
      { interactionId: 'apr-old', interactionKind: 'approval' as const, toolCallId: 'call_old', state: 'approved' as const, request: { display: planBody(older) }, response: { decision: 'approved', selectedLabel: 'Go' } },
      ...planTexts.map((plan, index) => ({
        interactionId: `apr-${index}`, interactionKind: 'approval' as const, toolCallId: `call_same_${index}`, state: 'approved' as const,
        request: { display: planBody(plan) }, response: { decision: 'approved', selectedLabel: 'Go' },
      })),
    ];
    const snapshot: AgentTranscriptSnapshot = { ...empty(), toolCallCountKnown: true, items: turns, interactions };
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'reset', agentId: 'main', snapshot }]);
    const service = {
      forSessionLive: () => ({ ensureAgent: () => transcript, getAgent: () => transcript, agents: () => [{ agentId: 'main', type: 'main' as const }] }),
      whenReady: async () => {},
      ensureAgentHistory: async () => transcript,
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
      verifyTranscriptLiveCoverage: async () => true,
      isTranscriptLiveCoverageVerified: () => true,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'same-turn-epoch' }),
    } as unknown as TranscriptService;
    const app = Fastify({ forceCloseConnections: true });
    registerSessionViewHttp(app, {} as Scope, { sessionViewTranscriptService: service });
    await app.register(async (api) => {
      registerTranscriptRoutes(api as unknown as Parameters<typeof registerTranscriptRoutes>[0], { core: {} as Scope, transcriptService: service });
    }, { prefix: '/api' });
    const endpoint = await app.listen({ port: 0, host: '127.0.0.1' });
    const klient = createKlient({ endpoint });
    try {
      const raw = await fetch(`${endpoint}/api/sessions/fixture-session/transcript/plan?agent_id=main`);
      expect(raw.status).toBe(200);
      const rawText = await raw.text();
      expect(Buffer.byteLength(rawText, 'utf8')).toBeLessThan(1_114_112);
      expect(rawText).not.toContain('ENDMARK-same-0');
      const first = JSON.parse(rawText) as { data: { next_cursor?: string; plans: Array<{ tool_call_id: string }> } };
      expect(first.data.next_cursor).toEqual(expect.any(String));
      const continued = await fetch(`${endpoint}/api/sessions/fixture-session/transcript/plan?agent_id=main&cursor=${encodeURIComponent(first.data.next_cursor!)}`);
      expect(continued.status).toBe(200);
      const continuedText = await continued.text();
      expect(Buffer.byteLength(continuedText, 'utf8')).toBeLessThan(1_114_112);
      expect(continuedText).toContain('ENDMARK-same-0');
      expect(continuedText).toContain('ENDMARK-older-plan');
      const plans = await klient.session('fixture-session').view.plans!({ agentId: 'main' });
      expect(plans.plans.map((plan) => plan.plan)).toEqual([older, ...planTexts]);
      const pointed = await fetch(`${endpoint}/api/sessions/fixture-session/transcript/plan?agent_id=main&tool_call_id=call_same_0`);
      const pointedBody = await pointed.json() as { data: { plans: Array<{ plan: string }>; has_more?: boolean } };
      expect(pointedBody.data.plans.map((plan) => plan.plan)).toEqual([planTexts[0]]);
      expect(pointedBody.data.has_more).toBeUndefined();
    } finally {
      await klient.close();
      await app.close();
    }
  });

  it('continues a cold interaction plan and review when the frame body differs, including after restart', async () => {
    const interactionPlan = `${'I'.repeat(80_000)}ENDMARK-interaction`;
    const framePlan = `${'F'.repeat(80_000)}ENDMARK-frame`;
    const reviewText = `${'R'.repeat(80_000)}ENDMARK-review`;
    const frame = {
      kind: 'tool' as const, frameId: 'frame-auth', toolCallId: 'call_auth', name: 'ExitPlanMode', state: 'done' as const,
      display: { kind: 'plan_review', plan: framePlan, path: '/tmp/from-frame.md' },
      output: `Plan saved to: /tmp/from-frame.md\n\n## Approved Plan:\n${framePlan}`,
    };
    const turn: TranscriptTurn = {
      kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'review the plan',
      steps: [{ kind: 'step', stepId: 's0', turnId: 't0', ordinal: 0, state: 'completed', frames: [frame] }],
    };
    const snapshot: AgentTranscriptSnapshot = {
      ...empty(), toolCallCountKnown: true, items: [turn],
      interactions: [{
        interactionId: 'apr-auth', interactionKind: 'approval', toolCallId: 'call_auth', state: 'approved',
        request: { display: { kind: 'plan_review', plan: interactionPlan, path: '/tmp/from-interaction.md' } },
        response: { decision: 'approved', selectedLabel: 'Ship', feedback: reviewText },
      }],
    };
    const service = (): TranscriptService => ({
      forSessionLive: () => undefined,
      readColdRoster: async () => [{ agentId: 'main', type: 'main' }],
      readColdPageSnapshot: async (_sessionId: string, _agentId: string, project: (source: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(snapshot),
      readColdWindowTurn: async () => turn,
      readProjectedColdTurn: async () => turn,
      readCanonicalEntity: async (_sessionId: string, _agentId: string, source: { kind: string }) => source.kind === 'frame' ? frame : turn,
      reconcileQuestionSnapshot: (_sessionId: string, value: AgentTranscriptSnapshot) => value,
    }) as unknown as TranscriptService;
    const open = async (transcriptService: TranscriptService) => {
      const app = Fastify({ forceCloseConnections: true });
      app.setErrorHandler((error, _request, reply) => reply.send({ code: 50001, msg: error instanceof Error ? error.message : String(error), data: null }));
      registerSessionViewHttp(app, {} as Scope, { sessionViewTranscriptService: transcriptService });
      await app.register(async (api) => {
        registerTranscriptRoutes(api as unknown as Parameters<typeof registerTranscriptRoutes>[0], { core: {} as Scope, transcriptService });
      }, { prefix: '/api' });
      const endpoint = await app.listen({ port: 0, host: '127.0.0.1' });
      return { app, endpoint, klient: createKlient({ endpoint }) };
    };
    const first = await open(service());
    try {
      const raw = await fetch(`${first.endpoint}/api/sessions/fixture-session/transcript/plan?agent_id=main`);
      expect(raw.status).toBe(200);
      const rawText = await raw.text();
      expect(Buffer.byteLength(rawText, 'utf8')).toBeLessThan(1_114_112);
      expect(rawText).not.toContain('ENDMARK-interaction');
      expect(rawText).not.toContain('ENDMARK-frame');
      expect(rawText).not.toContain('ENDMARK-review');
      expect(rawText).toContain('I'.repeat(64));
      expect(rawText).not.toContain('F'.repeat(64));
      const listed = JSON.parse(rawText) as { data: { plans: Array<{ source: string; path?: string; plan: string; review?: { feedback?: string }; contentRefs?: import('@kiki/transcript').ContentRef[] }> } };
      const preview = listed.data.plans[0]!;
      expect(preview.source).toBe('interaction');
      expect(preview.path).toBe('/tmp/from-interaction.md');
      expect(preview.contentRefs?.map((ref) => ref.path)).toEqual(expect.arrayContaining([['plan'], ['review', 'feedback']]));
      await first.klient.close();
      await first.app.close();
      const restarted = await open(service());
      try {
        const plans = await restarted.klient.session('fixture-session').view.plans!({ agentId: 'main' });
        expect(plans.plans.map((plan) => plan.plan)).toEqual([interactionPlan]);
        expect(plans.plans[0]?.review?.feedback).toBe(reviewText);
        expect(plans.plans[0]?.plan).not.toBe(framePlan);
        let saved: typeof preview = JSON.parse(JSON.stringify(preview));
        const seen = new Set<string>();
        while (saved.contentRefs !== undefined && saved.contentRefs.length > 0) {
          const ref = saved.contentRefs[0]!;
          const key = JSON.stringify(ref);
          expect(seen.has(key)).toBe(false);
          seen.add(key);
          const segment = await restarted.klient.session('fixture-session').view.transcript.content!({ agentId: 'main', ref });
          saved = applyContentSegment(saved, segment);
        }
        expect(seen.size).toBeGreaterThan(1);
        expect(saved.plan).toBe(interactionPlan);
        expect(saved.review?.feedback).toBe(reviewText);
        expect(saved.plan).not.toBe(framePlan);
      } finally {
        await restarted.klient.close();
        await restarted.app.close();
      }
    } finally {
      await first.klient.close();
      await first.app.close();
    }
  });

  it('retains visible taskref subagent tasks in boundedTranscriptSnapshot even when newer shell tasks exceed 8 entries', () => {
    const batchIds = ['agent-batch-1', 'agent-batch-2', 'agent-batch-3', 'agent-batch-4', 'agent-batch-5'];
    const shellIds = Array.from({ length: 12 }, (_, index) => `bash-tail-${index}`);
    const snapshot: AgentTranscriptSnapshot = {
      ...empty(),
      items: [
        { kind: 'turn', turnId: 't2328', ordinal: 2328, state: 'completed', origin: { kind: 'user' }, prompt: 'dispatch batch', steps: [] },
        ...batchIds.map((taskId) => ({ kind: 'taskref' as const, refId: `ref-${taskId}`, taskId, at: '2026-11-11T00:00:01.000Z' })),
        { kind: 'turn', turnId: 't2329', ordinal: 2329, state: 'completed', origin: { kind: 'user' }, prompt: 'follow up', steps: [] },
      ],
      tasks: [
        ...batchIds.map((taskId, index): TranscriptTask => ({
          taskId,
          kind: 'subagent',
          state: index === 0 ? 'running' : 'completed',
          detached: true,
          agentId: `sub-${index}`,
          name: `worker_${index}`,
          ownerTurnId: 2328,
          outputTail: 'summary',
          startedAt: '2026-11-11T00:00:01.000Z',
        })),
        ...shellIds.map((taskId): TranscriptTask => ({
          taskId,
          kind: 'shell',
          state: 'completed',
          detached: false,
          command: 'echo ok',
          outputTail: 'ok',
          startedAt: '2026-11-11T00:01:00.000Z',
        })),
      ],
    };
    const bounded = boundedTranscriptSnapshot(snapshot, 'main');
    const retainedIds = new Set(bounded.tasks.map((task) => task.taskId));
    for (const taskId of batchIds) {
      expect(retainedIds.has(taskId)).toBe(true);
    }
  });

  it('uses boundedPage on unanchored cold first-screen page reads and preserves canonical preview for pageSize 1', async () => {
    const turn: TranscriptTurn = { kind: 'turn', turnId: 't9', ordinal: 9, state: 'completed', origin: { kind: 'user' }, prompt: 'Tail turn', stepsPartial: true, steps: [] };
    const canonical: TranscriptTurn = { ...turn, stepsPartial: undefined };
    const readColdPageSnapshot = vi.fn().mockResolvedValue({ ...empty(), items: [turn], hasMoreOlder: true });
    const readCanonicalEntity = vi.fn().mockResolvedValue(canonical);
    const service = {
      forSessionLive: () => undefined,
      readColdPageSnapshot,
      readCanonicalEntity,
      readColdRoster: async () => [],
      reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;

    const firstScreen = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'sub-cold', pageSize: 20 });
    expect(firstScreen?.items).toHaveLength(1);
    expect(readColdPageSnapshot).toHaveBeenCalledWith(
      'fixture-session',
      'sub-cold',
      expect.any(Function),
      expect.any(AbortSignal),
      false,
      undefined,
      false,
      false,
      true,
    );
    expect(readCanonicalEntity).not.toHaveBeenCalled();

    const preview = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'sub-cold', pageSize: 1 });
    expect(preview?.items).toHaveLength(1);
    expect(readCanonicalEntity).toHaveBeenCalledWith('fixture-session', 'sub-cold', { kind: 'turn', id: 't9' }, expect.any(AbortSignal));
  });

  it('reads cold todos via readColdTodos and merges newer live resident todo updates over cold baseline', async () => {
    const coldMeta = { rev: 1, hash: 'h1', writtenTurn: 1, writtenStep: 't1.1', coveredMessageId: '', windowEpoch: 0 };
    const liveMeta = { rev: 2, hash: 'h2', writtenTurn: 2, writtenStep: 't2.1', coveredMessageId: '', windowEpoch: 0 };
    const readColdTodos = vi.fn().mockResolvedValue({
      todos: [
        { todoId: 'todo', items: [{ title: 'Cold item', status: 'pending' as const }], notes: { goal: 'Cold goal' }, notesMeta: coldMeta },
        { todoId: 'secondary', items: [{ title: 'Keep cold', status: 'done' as const }] },
      ],
      verified: true,
    });
    const readColdSnapshot = vi.fn().mockRejectedValue(new Error('unexpected full cold snapshot read'));
    const liveTranscript = new AgentTranscript('main');
    liveTranscript.apply([{
      op: 'reset',
      agentId: 'main',
      snapshot: {
        ...empty(),
        todos: [{ todoId: 'todo', items: [{ title: 'Live item', status: 'done' }], notes: { goal: 'Live goal', next: 'Ship' }, notesMeta: liveMeta }],
        hasMoreOlder: true,
      },
    }]);
    const service = {
      forSessionLive: () => ({ getAgent: (id: string) => id === 'main' ? liveTranscript : undefined }),
      ensureAgentHistory: async () => liveTranscript,
      isTranscriptLiveCoverageVerified: () => false,
      verifyTranscriptLiveCoverage: async () => false,
      readColdTodos,
      readColdSnapshot,
      getTranscriptCursor: () => ({ seq: 4, epoch: 'live:fixture-session:main' }),
      reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;

    const details = await readSessionViewTranscriptDetails(service, 'fixture-session', { agentId: 'main', kind: 'todo', limit: 20 });
    expect(readColdTodos).toHaveBeenCalledWith('fixture-session', 'main', undefined);
    expect(readColdSnapshot).not.toHaveBeenCalled();
    expect(details?.items).toEqual([
      expect.objectContaining({ todoId: 'secondary', items: [{ title: 'Keep cold', status: 'done' }] }),
      expect.objectContaining({ todoId: 'todo', items: [{ title: 'Live item', status: 'done' }], notes: { goal: 'Live goal', next: 'Ship' }, notesMeta: liveMeta }),
    ]);
  });

  it('distinguishes ENOENT from real IO errors and cancellation in readPlanInteractions', async () => {
    const enoentService = {
      forSessionLive: () => undefined,
      readColdPageSnapshot: vi.fn().mockRejectedValue(Object.assign(new Error('missing wire'), { code: 'ENOENT' })),
    } as unknown as TranscriptService;
    await expect(readPlanInteractions(enoentService, 'fixture-session', 'main')).resolves.toEqual([]);

    const ioError = Object.assign(new Error('disk read error'), { code: 'EIO' });
    const ioService = {
      forSessionLive: () => undefined,
      readColdPageSnapshot: vi.fn().mockRejectedValue(ioError),
    } as unknown as TranscriptService;
    await expect(readPlanInteractions(ioService, 'fixture-session', 'main')).rejects.toThrow('disk read error');

    const controller = new AbortController();
    controller.abort(new DOMException('Cancelled', 'AbortError'));
    await expect(readPlanInteractions(enoentService, 'fixture-session', 'main', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it.each(['empty', 'marker-only'] as const)('opens an unverified %s branch and finishes paging over both HTTP routes', async (shape) => {
    const marker = { kind: 'marker' as const, markerId: 'branch.base', marker: 'branch.base' };
    const agentId = 'branch-1';
    const cursor = { seq: 1, epoch: 'branch-epoch' };
    const items = shape === 'marker-only' ? [marker] : [];
    const resident = { ...empty(), items, hasMoreOlder: true };
    const transcript = new AgentTranscript(agentId);
    transcript.apply([{ op: 'reset', agentId, snapshot: resident }]);
    let reachedStart = false;
    const service = {
      forSessionLive: () => ({ agents: () => [] }),
      ensureAgentHistory: async () => transcript,
      isTranscriptLiveCoverageVerified: () => false,
      verifyTranscriptLiveCoverage: async () => false,
      getTranscriptCursor: () => cursor,
      coldWindowBoundary: async () => ({ fingerprint: 'branch-wire', start: reachedStart ? 0 : 1024, end: 2048 }),
      readColdPageSnapshot: async (_sid: string, _aid: string, project: (snapshot: AgentTranscriptSnapshot) => AgentTranscriptSnapshot,
        _signal: AbortSignal, extend: boolean) => {
        if (extend) reachedStart = true;
        return project({ ...resident, hasMoreOlder: !reachedStart });
      },
      readFullAgentSnapshot: async (_sid: string, _aid: string, _transcript: AgentTranscript, _signal: AbortSignal,
        _project: unknown, _beforeTurn: string | undefined, pageSource: AgentTranscriptSnapshot) => pageSource,
    } as unknown as TranscriptService;
    const app = Fastify();
    app.setSerializerCompiler(() => (data) => JSON.stringify(data));
    registerSessionViewHttp(app, {} as Scope, { sessionViewTranscriptService: service });
    await app.register(async (api) => {
      registerTranscriptRoutes(api as unknown as Parameters<typeof registerTranscriptRoutes>[0], { core: {} as Scope, transcriptService: service });
    }, { prefix: '/api' });
    try {
      for (const prefix of ['/api/klient/session-view', '/api/sessions']) {
        reachedStart = shape === 'marker-only';
        const url = `${prefix}/fixture-session/transcript?agent_id=${agentId}&page_size=40&transcript_coverage_version=${TRANSCRIPT_COVERAGE_VERSION}`;
        const first = (await app.inject({ url })).json();
        expect(first).toMatchObject({ code: 0, data: { items, has_more: shape === 'empty', coverage: { kind: 'unknown' } } });
        const beforeItem = shape === 'empty' ? first.data.next_cursor : sessionViewSnapshotHistoryCursor(resident, agentId, 'derived', cursor.epoch);
        expect(beforeItem).toEqual(expect.any(String));
        const older = (await app.inject({ url: `${url}&before_item=${encodeURIComponent(beforeItem)}` })).json();
        expect(older).toMatchObject({ code: 0, data: { items: [], has_more: false,
          coverage: { kind: 'unknown', hasMoreOlder: true }, read: { reason: 'source_unverified' } } });
        expect(older.data.next_cursor).toBeUndefined();
      }
    } finally { await app.close(); }
  });

  it('derives continuation cursors for forced hasMoreOlder snapshots and accepts derived cursors on live boundary pages', async () => {
    const markerItem = { kind: 'marker' as const, markerId: 'm-top', marker: 'notice' };
    const markerCursor = sessionViewSnapshotHistoryCursor(
      { ...empty(), items: [markerItem], hasMoreOlder: true },
      'main',
      'derived',
      'live-epoch',
    );
    expect(markerCursor).toBe('marker:m-top');

    const orphanTurn: TranscriptTurn = {
      kind: 'turn',
      turnId: 't0',
      ordinal: 0,
      state: 'completed',
      origin: { kind: 'other' },
      steps: [],
    };
    const orphanCursor = sessionViewSnapshotHistoryCursor(
      { ...empty(), items: [orphanTurn], hasMoreOlder: true },
      'main',
      'derived',
      'live-epoch',
    );
    expect(orphanCursor).toBeDefined();
    expect(orphanCursor).not.toBe('turn:t0');

    const emptyDerivedCursor = sessionViewSnapshotHistoryCursor(
      { ...empty(), items: [], hasMoreOlder: true },
      'main',
      'derived',
      'live-epoch',
    );
    expect(emptyDerivedCursor).toBeDefined();

    const liveTurn: TranscriptTurn = {
      kind: 'turn',
      turnId: 't0',
      ordinal: 0,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'first',
      steps: [],
    };
    const liveTranscript = new AgentTranscript('main');
    liveTranscript.apply([{ op: 'reset', agentId: 'main', snapshot: { ...empty(), items: [liveTurn], hasMoreOlder: false } }]);
    const service = {
      forSessionLive: () => ({ agents: () => [], getAgent: () => liveTranscript }),
      ensureAgentHistory: async () => liveTranscript,
      isTranscriptLiveCoverageVerified: () => false,
      verifyTranscriptLiveCoverage: async () => false,
      getTranscriptCursor: () => ({ seq: 1, epoch: 'live-epoch' }),
      reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;

    const page = await readSessionViewTranscriptPage(service, 'fixture-session', {
      agentId: 'main',
      beforeItem: emptyDerivedCursor,
      pageSize: 20,
    });
    expect(page?.has_more).toBe(false);
    expect(page?.read?.stale).toBeUndefined();
    expect(page?.items).toEqual([expect.objectContaining({ kind: 'turn', turnId: 't0' })]);
  });

  it('reconstructs the newest tail with live running overlay when residency trimming evicted newer turns', async () => {
    const staleOldTurn: TranscriptTurn = {
      kind: 'turn',
      turnId: 't11',
      ordinal: 11,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'five-days-ago',
      steps: [],
    };
    const todayCompletedTurn: TranscriptTurn = {
      kind: 'turn',
      turnId: 't12',
      ordinal: 12,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'today-completed',
      steps: [],
    };
    const todayRunningTurn: TranscriptTurn = {
      kind: 'turn',
      turnId: 't13',
      ordinal: 13,
      state: 'running',
      origin: { kind: 'user' },
      prompt: 'today-running',
      steps: [],
    };
    const liveTranscript = new AgentTranscript('main');
    liveTranscript.apply([{
      op: 'reset',
      agentId: 'main',
      snapshot: { ...empty(), items: [staleOldTurn, todayCompletedTurn], hasMoreOlder: true },
    }]);
    liveTranscript.releaseDurableTurns([liveTranscript.getTurn('t12')!], { tailTurns: 0, maxBytes: 1 });
    expect(liveTranscript.hasEvictedTail).toBe(true);
    expect(liveTranscript.getItems().map((item) => item.kind === 'turn' ? item.turnId : item.kind)).toEqual(['t11']);

    liveTranscript.apply([{ op: 'turn.upsert', turn: { ...todayCompletedTurn, state: 'completed', prompt: 'today-completed-live' } }]);
    liveTranscript.apply([{ op: 'turn.upsert', turn: todayRunningTurn }]);
    const coldTailSnapshot: AgentTranscriptSnapshot = {
      ...empty(),
      items: [{ ...todayCompletedTurn, state: 'cancelled', prompt: 'today-cancelled-cold' }, { ...todayRunningTurn, state: 'cancelled' }],
      hasMoreOlder: true,
    };
    const readColdPageSnapshot = vi.fn(async (_sid: string, _aid: string, project: (s: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(coldTailSnapshot));
    const service = {
      forSessionLive: () => ({ agents: () => [], getAgent: () => liveTranscript }),
      ensureAgentHistory: async () => liveTranscript,
      isTranscriptLiveCoverageVerified: () => false,
      verifyTranscriptLiveCoverage: async () => false,
      getTranscriptCursor: () => ({ seq: 9, epoch: 'live-epoch' }),
      readColdPageSnapshot,
      reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;

    const fresh = await resolveFreshTailTranscript(service, 'fixture-session', 'main', liveTranscript);
    expect(readColdPageSnapshot).toHaveBeenCalledTimes(1);
    const freshTurns = fresh.getItems().filter((item): item is TranscriptTurn => item.kind === 'turn');
    expect(freshTurns.map((turn) => [turn.turnId, turn.state, turn.prompt])).toEqual([
      ['t12', 'completed', 'today-completed-live'],
      ['t13', 'running', 'today-running'],
    ]);

    const page = await readSessionViewTranscriptPage(service, 'fixture-session', { agentId: 'main', pageSize: 20 });
    const pageTurns = (page?.items ?? []).filter((item): item is TranscriptTurn => item.kind === 'turn');
    expect(pageTurns.map((turn) => [turn.turnId, turn.state])).toEqual([['t12', 'completed'], ['t13', 'running']]);
  });

  it('keeps older-page slicing whole-turn atomic without splitting a leading orphan turn and skips readFullAgentSnapshot for strictly older pages', async () => {
    const liveTranscript = new AgentTranscript('main');
    const residentTurn: TranscriptTurn = {
      kind: 'turn',
      turnId: 't143',
      ordinal: 143,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'TURN_MARKER_000143',
      steps: [],
    };
    liveTranscript.apply([{
      op: 'reset',
      agentId: 'main',
      snapshot: { ...empty(), items: [residentTurn], hasMoreOlder: true },
    }]);
    const splitOrphan140: TranscriptTurn = {
      kind: 'turn',
      turnId: 't140',
      ordinal: 140,
      state: 'completed',
      origin: { kind: 'other' },
      steps: [],
    };
    const complete141: TranscriptTurn = {
      kind: 'turn',
      turnId: 't141',
      ordinal: 141,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'TURN_MARKER_000141',
      steps: [],
    };
    const complete142: TranscriptTurn = {
      kind: 'turn',
      turnId: 't142',
      ordinal: 142,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'TURN_MARKER_000142',
      steps: [],
    };
    const coldSnapshot: AgentTranscriptSnapshot = {
      ...empty(),
      items: [splitOrphan140, complete141, complete142, residentTurn],
      hasMoreOlder: true,
    };
    const readFullAgentSnapshot = vi.fn();
    const service = {
      forSessionLive: () => ({ agents: () => [], getAgent: () => liveTranscript }),
      ensureAgentHistory: async () => liveTranscript,
      isTranscriptLiveCoverageVerified: () => false,
      verifyTranscriptLiveCoverage: async () => false,
      getTranscriptCursor: () => ({ seq: 15, epoch: 'live-epoch' }),
      readColdPageSnapshot: async (_sid: string, _aid: string, project: (s: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(coldSnapshot),
      readFullAgentSnapshot,
      reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;

    const beforeCursor = Buffer.from(JSON.stringify({
      v: 2,
      agentId: 'main',
      source: 'derived',
      epoch: 'live-epoch',
      anchor: 'turn:t143',
    })).toString('base64url');
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', {
      agentId: 'main',
      beforeItem: beforeCursor,
      pageSize: 20,
    });
    expect(readFullAgentSnapshot).not.toHaveBeenCalled();
    expect(page?.items.map((item) => item.kind === 'turn' ? item.turnId : item.kind)).toEqual(['t141', 't142']);
    expect(page?.has_more).toBe(true);
    const decodedNext = JSON.parse(Buffer.from(page!.next_cursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(decodedNext['anchor']).toBe('turn:t141');
    expect(decodedNext['orphanTurn']).toBeUndefined();
  });

  it('keeps leading split orphan turn trimmed when cold/resident older-page merge overlaps firstResidentTurn', async () => {
    const liveTranscript = new AgentTranscript('main');
    const resident142: TranscriptTurn = {
      kind: 'turn',
      turnId: 't142',
      ordinal: 142,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'TURN_MARKER_000142',
      steps: [],
    };
    const resident143: TranscriptTurn = {
      kind: 'turn',
      turnId: 't143',
      ordinal: 143,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'TURN_MARKER_000143',
      steps: [],
    };
    liveTranscript.apply([{
      op: 'reset',
      agentId: 'main',
      snapshot: { ...empty(), items: [resident142, resident143], hasMoreOlder: true },
    }]);
    const splitOrphan140: TranscriptTurn = {
      kind: 'turn',
      turnId: 't140',
      ordinal: 140,
      state: 'completed',
      origin: { kind: 'other' },
      steps: [],
    };
    const complete141: TranscriptTurn = {
      kind: 'turn',
      turnId: 't141',
      ordinal: 141,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'TURN_MARKER_000141',
      steps: [],
    };
    const coldSnapshot: AgentTranscriptSnapshot = {
      ...empty(),
      items: [splitOrphan140, complete141, resident142, resident143],
      hasMoreOlder: true,
    };
    const readFullAgentSnapshot = vi.fn(async (_sid: string, _aid: string, _transcript: unknown, _signal: unknown, _source: unknown, _beforeTurn: unknown, seed: AgentTranscriptSnapshot) => ({
      ...seed,
      items: [...seed.items],
      hasMoreOlder: true,
    }));
    const service = {
      forSessionLive: () => ({ agents: () => [], getAgent: () => liveTranscript }),
      ensureAgentHistory: async () => liveTranscript,
      isTranscriptLiveCoverageVerified: () => false,
      verifyTranscriptLiveCoverage: async () => false,
      getTranscriptCursor: () => ({ seq: 16, epoch: 'live-epoch' }),
      readColdPageSnapshot: async (_sid: string, _aid: string, project: (s: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) => project(coldSnapshot),
      readFullAgentSnapshot,
      reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    } as unknown as TranscriptService;

    const beforeCursor = Buffer.from(JSON.stringify({
      v: 2,
      agentId: 'main',
      source: 'derived',
      epoch: 'live-epoch',
      anchor: 'turn:t143',
    })).toString('base64url');
    const page = await readSessionViewTranscriptPage(service, 'fixture-session', {
      agentId: 'main',
      beforeItem: beforeCursor,
      pageSize: 20,
    });
    expect(readFullAgentSnapshot).toHaveBeenCalledTimes(1);
    expect(page?.items.map((item) => item.kind === 'turn' ? item.turnId : item.kind)).toEqual(['t141', 't142']);
    expect(page?.has_more).toBe(true);
    const decodedNext = JSON.parse(Buffer.from(page!.next_cursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(decodedNext['anchor']).toBe('turn:t141');
    expect(decodedNext['orphanTurn']).toBeUndefined();
  });

  it('seeks strictly older turns before t151 in one non-preparing slice on a >9 MiB live-appending wire without scanning from byte 0', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-s18-anchor-seek-'));
    try {
      const sessionId = 'giant-s18';
      const workspaceId = 'ws-s18';
      const wireDir = join(home, 'sessions', workspaceId, sessionId, 'agents', 'main');
      await mkdir(wireDir, { recursive: true });
      const wirePath = join(wireDir, 'wire.jsonl');
      const pad = 'x'.repeat(62 * 1024);
      const lines: string[] = [];
      for (let turn = 1; turn <= 160; turn += 1) {
        lines.push(JSON.stringify({
          type: 'turn.prompt',
          turnId: turn,
          promptId: `prompt-${turn}`,
          userMessageId: `msg-user-${turn}`,
          input: [{ type: 'text', text: `TURN_MARKER_${String(turn).padStart(6, '0')} Synthetic turn ${turn} ${pad}` }],
          origin: { kind: 'user' },
          time: turn * 1000,
        }));
        lines.push(JSON.stringify({ type: 'turn.ended', turnId: turn, reason: 'completed', time: turn * 1000 + 100 }));
      }
      await writeFile(wirePath, `${lines.join('\n')}\n`, 'utf8');

      const coldCore = {
        accessor: {
          get: (token: unknown) => {
            if (token === ISessionManager) return { get: () => undefined };
            if (token === ISessionIndex) return { get: async (id: string) => id === sessionId ? { id: sessionId, workspaceId } : undefined };
            return undefined;
          },
        },
      } as unknown as Scope;

      const service = new TranscriptService({ homeDir: home, core: coldCore });
      try {
        const tailPage = await service.readColdPageSnapshot(sessionId, 'main', (s) => s, undefined, false, undefined, false, true);
        expect(tailPage).toBeDefined();
        const tailTurns = tailPage!.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
        expect(tailTurns.length).toBeGreaterThan(0);
        const oldestTailTurn = tailTurns[0]!.turnId;
        const oldestTailOrdinal = Number(oldestTailTurn.slice(1));
        expect(oldestTailOrdinal).toBeGreaterThan(20);

        await appendFile(
          wirePath,
          `${JSON.stringify({ type: 'turn.prompt', turnId: 161, promptId: 'prompt-161', userMessageId: 'msg-user-161', input: [{ type: 'text', text: 'TURN_MARKER_000161 live append' }], origin: { kind: 'user' }, time: 161_000 })}\n`,
          'utf8',
        );

        const bytesBefore = service.memoryReport().coldReads.bytes;
        const startedAt = performance.now();
        const anchored = await service.readAnchoredColdSnapshot(sessionId, 'main', oldestTailTurn);
        const elapsedMs = performance.now() - startedAt;
        const bytesRead = service.memoryReport().coldReads.bytes - bytesBefore;

        expect(anchored).toBeDefined();
        expect(service.anchorReadState(anchored!)).not.toBe('pending');
        const olderTurns = anchored!.items
          .filter((item): item is TranscriptTurn => item.kind === 'turn')
          .map((item) => Number(item.turnId.slice(1)));
        expect(olderTurns.some((ordinal) => ordinal < oldestTailOrdinal)).toBe(true);
        expect(olderTurns).toContain(oldestTailOrdinal - 1);
        expect(bytesRead).toBeLessThan(3 << 20);
        expect(elapsedMs).toBeLessThan(2000);
      } finally {
        service.dispose();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
