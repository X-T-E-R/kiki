import { ISessionIndex, ISessionManager, type IDisposable, type Scope } from '@kiki/agent-core-v2';
import {
  sessionViewSubscribeInputSchema,
  sessionViewTranscriptCatchUpInputSchema,
  sessionViewTranscriptContentInputSchema,
  sessionViewTranscriptPageInputSchema,
} from '@kiki/klient';
import { RPCError, type KlientFrame } from '@kiki/klient/host';
import { HTTP_REQUEST_BODY_LIMIT_BYTES } from '@kiki/klient/http';
import type { FastifyInstance } from 'fastify';
import {
  acceptsTranscriptCoverage,
  GRADE_RANK,
  gradeFor,
  requestsTranscript,
  TRANSCRIPT_CLIENT_UPGRADE_MESSAGE,
  TRANSCRIPT_COVERAGE_VERSION,
  type TranscriptGradeSpec,
} from '@kiki/transcript';
import { okEnvelope } from '@kiki/protocol';
import { withReplyCloseSignal } from '../../procedures/requestSignal';
import { assembleBrowseSnapshot, readBrowseSnapshotContent, SnapshotNotFoundError } from '../../routes/snapshot';
import type { TranscriptService } from '../../services/transcript/transcriptService';
import type { SessionEventBroadcaster } from '../ws/v1/sessionEventBroadcaster';
import {
  readColdSessionViewBaseline,
  readSessionViewTranscriptCatchUp,
  readSessionViewTranscriptContent,
  readSessionViewTranscriptPage,
  TranscriptDetailCursorError,
} from './sessionViewReads';
import { ContentChangedError } from './boundedContent';
import { CanonicalEntityPreparingError } from '../../services/history/historyCanonicalReader';
import { SessionViewTarget } from './sessionViewTarget';
import { recordSessionViewTiming, timeSessionViewPhase, type SessionViewTimingContext } from './sessionViewTiming';

export const KLIENT_SESSION_VIEW_PATH = '/api/klient/session-view';

export interface SessionViewHttpOptions {
  readonly firstView?: { begin(): void; ready(): void };
  readonly sessionViewBroadcaster?: SessionEventBroadcaster;
  readonly sessionViewTranscriptService?: TranscriptService;
}

export function registerSessionViewHttp(app: FastifyInstance, scope: Scope, opts: SessionViewHttpOptions): void {
  app.post(`${KLIENT_SESSION_VIEW_PATH}/:sessionId/transcript/content`, { bodyLimit: HTTP_REQUEST_BODY_LIMIT_BYTES }, async (req, reply) => {
    const service = opts.sessionViewTranscriptService;
    if (service === undefined) throw new RPCError(50001, 'session view unavailable');
    const parsed = sessionViewTranscriptContentInputSchema.safeParse(req.body);
    if (!parsed.success) return reply.send({ code: 40001, msg: 'invalid content reference', data: null, request_id: req.id });
    const { sessionId } = req.params as { sessionId: string };
    try {
      const data = await withReplyCloseSignal(reply, async (signal) => {
        if (parsed.data.ref.source.kind !== 'snapshot') return readSessionViewTranscriptContent(service, sessionId, { ...parsed.data, signal });
        const broadcaster = opts.sessionViewBroadcaster;
        if (broadcaster === undefined) throw new RPCError(50001, 'session view unavailable');
        return readBrowseSnapshotContent(scope, broadcaster, sessionId, parsed.data.agentId, parsed.data.ref,
          { logger: req.log, signal, requestId: req.id });
      }, req);
      return await reply.send(data === undefined ? { code: 40401, msg: 'content unavailable', data: null, request_id: req.id } : okEnvelope(data, req.id));
    } catch (error) {
      if (error instanceof CanonicalEntityPreparingError) return reply.send({ code: 40923, msg: error.message, data: null, request_id: req.id });
      if (error instanceof ContentChangedError) return reply.send({ code: 40922, msg: error.message, data: null, request_id: req.id });
      throw error;
    }
  });
  app.get(`${KLIENT_SESSION_VIEW_PATH}/:sessionId/snapshot`, async (req, reply) => {
    const broadcaster = opts.sessionViewBroadcaster;
    if (broadcaster === undefined) throw new RPCError(50001, 'session view unavailable');
    try {
      const { sessionId } = req.params as { sessionId: string };
      const snapshot = await withReplyCloseSignal(reply, (signal) => assembleBrowseSnapshot(scope, broadcaster, sessionId,
        { logger: req.log, signal, requestId: req.id }), req);
      return await reply.send(okEnvelope(snapshot, req.id));
    } catch (error) {
      if (error instanceof SnapshotNotFoundError) return reply.send({ code: 40401, msg: error.message, data: null, request_id: req.id });
      throw error;
    }
  });

  app.get(`${KLIENT_SESSION_VIEW_PATH}/:sessionId/transcript`, async (req, reply) => {
    const service = opts.sessionViewTranscriptService;
    if (service === undefined) throw new RPCError(50001, 'session view unavailable');
    const query = req.query as Record<string, unknown>;
    if (query['transcript_coverage_version'] !== String(TRANSCRIPT_COVERAGE_VERSION)) {
      return reply.send({ code: 40001, msg: TRANSCRIPT_CLIENT_UPGRADE_MESSAGE, data: null, request_id: req.id });
    }
    const parsed = sessionViewTranscriptPageInputSchema.safeParse({
      agentId: query['agent_id'], beforeTurn: query['before_turn'], beforeItem: query['before_item'], afterTurn: query['after_turn'], afterItem: query['after_item'],
      pageSize: query['page_size'] === undefined ? undefined : Number(query['page_size']),
    });
    if (!parsed.success) return reply.send({ code: 40001, msg: 'invalid transcript page input', data: null, request_id: req.id });
    const { sessionId } = req.params as { sessionId: string };
    try {
      const data = await withReplyCloseSignal(reply, (signal) =>
        readSessionViewTranscriptPage(service, sessionId, { ...parsed.data, signal }),
      );
      return await reply.send(data === undefined
        ? { code: 40401, msg: `session not found: ${sessionId}`, data: null, request_id: req.id }
        : okEnvelope({ ...data, transcript_coverage_version: TRANSCRIPT_COVERAGE_VERSION }, req.id));
    } catch (error) {
      if (error instanceof CanonicalEntityPreparingError) return reply.send({ code: 40923, msg: error.message, data: null, request_id: req.id });
      if (error instanceof TranscriptDetailCursorError) return reply.send({ code: 40001, msg: error.message, data: null, request_id: req.id });
      throw error;
    }
  });

  app.get(`${KLIENT_SESSION_VIEW_PATH}/:sessionId/transcript/catch-up`, async (req, reply) => {
    const service = opts.sessionViewTranscriptService;
    if (service === undefined) throw new RPCError(50001, 'session view unavailable');
    const query = req.query as Record<string, unknown>;
    if (query['transcript_coverage_version'] !== String(TRANSCRIPT_COVERAGE_VERSION)) {
      return reply.send({ code: 40001, msg: TRANSCRIPT_CLIENT_UPGRADE_MESSAGE, data: null, request_id: req.id });
    }
    const parsed = sessionViewTranscriptCatchUpInputSchema.safeParse({
      agentId: query['agent_id'], since: { seq: Number(query['since_seq']), epoch: query['epoch'] }, grade: query['grade'],
    });
    if (!parsed.success) return reply.send({ code: 40001, msg: 'invalid transcript catch-up input', data: null, request_id: req.id });
    const { sessionId } = req.params as { sessionId: string };
    const data = await readSessionViewTranscriptCatchUp(service, sessionId, parsed.data);
    return reply.send(data === undefined
      ? { code: 40401, msg: `session not found: ${sessionId}`, data: null, request_id: req.id }
      : okEnvelope({ ...data, transcript_coverage_version: TRANSCRIPT_COVERAGE_VERSION }, req.id));
  });
}

interface AttachedView {
  readonly frame: KlientFrame;
  readonly sessionId: string;
  readonly target: SessionViewTarget;
  readonly coverage: boolean;
  readonly attachSeq?: number;
  readonly cold?: AbortController;
  readonly diagnostics: AbortController;
}

function readAttachSeq(frame: KlientFrame): number | undefined {
  if (frame.data === null || typeof frame.data !== 'object') return undefined;
  const seq = (frame.data as { attach_seq?: unknown }).attach_seq;
  return typeof seq === 'number' && Number.isInteger(seq) && seq > 0 ? seq : undefined;
}

export class SessionViewHttpConnection {
  private readonly views = new Map<string, AttachedView>();
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly frames = new Map<string, KlientFrame>();
  private readonly expansions = new Map<string, KlientFrame>();
  private readonly pendingDisposals = new Set<Promise<void>>();
  private readonly detached = new Set<string>();
  private readonly activationListener: IDisposable | undefined;
  private closed = false;

  constructor(
    private readonly broadcaster: SessionEventBroadcaster | undefined,
    private readonly send: (frame: KlientFrame) => void,
    private readonly sendError: (id: string, error: unknown, attachSeq?: number) => void,
    private readonly browse?: { readonly firstView?: SessionViewHttpOptions['firstView']; readonly core: Scope; readonly service?: TranscriptService; readonly logger?: SessionViewTimingContext['logger'] },
  ) {
    const manager = browse?.core.accessor.get(ISessionManager);
    this.activationListener = manager?.onDidCreateSession?.(({ sessionId }) => {
      void manager.whenResumeSettled(sessionId).then(() => {
        if (this.closed) return;
        for (const [id, view] of this.views) {
          if (view.sessionId !== sessionId || view.cold === undefined) continue;
          const frame = this.expansions.get(id) ?? this.frames.get(id);
          this.expansions.delete(id);
          if (frame !== undefined) this.receive({ ...frame });
        }
      }).catch((error: unknown) => {
        for (const [id, view] of this.views) {
          if (!this.closed && view.sessionId === sessionId) {
            if (view.attachSeq !== undefined) this.sendError(id, error, view.attachSeq);
            else this.sendError(id, error);
          }
        }
      });
    });
  }

  receive(frame: KlientFrame): boolean {
    if (frame.type !== 'view_attach' && frame.type !== 'view_detach') return false;
    const id = typeof frame.id === 'string' ? frame.id : '';
    if (id.length === 0 || this.closed) return true;
    if (frame.type === 'view_detach') {
      this.detached.add(id);
      this.expansions.delete(id);
      this.frames.delete(id);
      this.detach(id);
      return true;
    }
    this.detached.delete(id);
    const inFlight = this.frames.get(id);
    if (this.tasks.has(id) && inFlight !== undefined && expandsSummaryAttach(inFlight, frame)) {
      this.expansions.set(id, frame);
      return true;
    }
    this.expansions.delete(id);
    this.frames.set(id, frame);
    const replacedCold = this.views.get(id)?.cold !== undefined;
    this.views.get(id)?.diagnostics.abort();
    if (this.tasks.has(id)) this.detach(id);
    else this.views.get(id)?.cold?.abort();
    const queuedAt = performance.now();
    const attachSeq = readAttachSeq(frame);
    const next = Promise.resolve().then(() => this.attach(id, frame, queuedAt, replacedCold)).catch((error: unknown) => {
      if (this.frames.get(id) !== frame || this.closed || this.detached.has(id)) return;
      this.detach(id);
      if (attachSeq !== undefined) this.sendError(id, error, attachSeq);
      else this.sendError(id, error);
    }).finally(() => {
      if (this.tasks.get(id) !== next) return;
      this.tasks.delete(id);
      const expansion = this.expansions.get(id);
      this.expansions.delete(id);
      if (expansion !== undefined && !this.closed && !this.detached.has(id)) this.receive(expansion);
    });
    this.tasks.set(id, next);
    return true;
  }

  private async attach(id: string, frame: KlientFrame, queuedAt: number, replacedCold: boolean): Promise<void> {
    if (this.closed || this.detached.has(id) || this.frames.get(id) !== frame) return;
    const broadcaster = this.broadcaster;
    if (broadcaster === undefined) throw new RPCError(50001, 'session view unavailable');
    if (typeof frame.sessionId !== 'string' || frame.sessionId.length === 0) throw new RPCError(40001, 'session view requires sessionId');
    if (frame.data === null || typeof frame.data !== 'object') throw new RPCError(40001, 'invalid session view attach');
    const data = frame.data as { input?: unknown; generation?: unknown; attach_seq?: unknown; reconnected?: unknown; transcript_coverage_version?: unknown };
    const parsed = sessionViewSubscribeInputSchema.safeParse(data.input);
    if (!parsed.success || typeof data.generation !== 'number' || !Number.isInteger(data.generation) || data.generation < 0) throw new RPCError(40001, 'invalid session view attach');
    const attachSeq = readAttachSeq(frame);
    const input = parsed.data;
    const fields = { sessionId: frame.sessionId, generation: data.generation, viewId: id };
    recordSessionViewTiming('attach_queue', queuedAt, fields, { logger: this.browse?.logger });
    const attachedAt = performance.now();
    const coverage = requestsTranscript(input.transcriptGrades);
    if (coverage && !acceptsTranscriptCoverage(data.transcript_coverage_version)) {
      throw new RPCError(40001, TRANSCRIPT_CLIENT_UPGRADE_MESSAGE);
    }
    if (coverage) this.browse?.firstView?.begin();
    const previous = this.views.get(id);
    if (previous !== undefined && previous.sessionId !== frame.sessionId) this.detach(id);
    const target = this.views.get(id)?.target ?? new SessionViewTarget(frame.sessionId, (signal) => {
      if (this.closed || this.detached.has(id)) return;
      const active = this.views.get(id);
      if (active?.target !== target || this.frames.get(id) !== active.frame) return;
      const withCoverage = active.coverage
        ? { ...signal, transcript_coverage_version: TRANSCRIPT_COVERAGE_VERSION }
        : signal;
      this.send({ type: 'view_signal', id, data: active.attachSeq !== undefined
        ? { ...withCoverage, attach_seq: active.attachSeq }
        : withCoverage });
    });
    const cold = this.browse !== undefined && this.browse.core.accessor.get(ISessionManager).get(frame.sessionId) === undefined
      ? new AbortController() : undefined;
    const diagnostics = new AbortController();
    const timing: SessionViewTimingContext = { logger: this.browse?.logger, signal: diagnostics.signal,
      generation: data.generation, viewId: id };
    const upgrading = (replacedCold || previous?.cold !== undefined) && cold === undefined;
    const bootstrap = input.bootstrap === true && !upgrading;
    target.begin(data.generation, bootstrap);
    const view: AttachedView = { frame, sessionId: frame.sessionId, target, coverage, attachSeq, cold, diagnostics };
    this.views.set(id, view);
    const readShell = async () => {
      const browse = this.browse;
      if (browse === undefined) throw new RPCError(50001, 'session view unavailable');
      const snapshot = await timeSessionViewPhase('bootstrap_shell', fields,
        () => assembleBrowseSnapshot(browse.core, broadcaster, fields.sessionId, timing), timing);
      diagnostics.signal.throwIfAborted();
      if (this.views.get(id) !== view || this.frames.get(id) !== frame) return;
      target.seedSnapshot(snapshot);
      recordSessionViewTiming('first_shell_snapshot', attachedAt, fields, timing);
      return snapshot;
    };
    if (cold !== undefined) {
      const readColdAgents = async () => {
        const service = this.browse?.service;
        if (service === undefined) throw new RPCError(50001, 'session view unavailable');
        const agents = new Set(Object.keys(input.transcriptGrades).filter((agentId) => agentId !== '*' && gradeFor(input.transcriptGrades, agentId) !== 'off'));
        if (gradeFor(input.transcriptGrades, '*') === 'delta' || gradeFor(input.transcriptGrades, '*') === 'block') {
          const roster = await timeSessionViewPhase('cold_roster', fields,
            () => abortable(service.readColdRoster(fields.sessionId, cold.signal), cold.signal), timing);
          cold.signal.throwIfAborted();
          if (roster === undefined) throw new RPCError(40401, `session not found: ${frame.sessionId}`);
          for (const descriptor of roster) agents.add(descriptor.agentId);
        } else if (agents.size === 0 && await this.browse!.core.accessor.get(ISessionIndex).get(fields.sessionId, undefined, cold.signal) === undefined) {
          throw new RPCError(40401, `session not found: ${frame.sessionId}`);
        }
        const priority = (agentId: string): boolean => Object.hasOwn(input.transcriptGrades, agentId) &&
          (gradeFor(input.transcriptGrades, agentId) === 'block' || gradeFor(input.transcriptGrades, agentId) === 'delta');
        const priorityRank = (agentId: string): number => {
          if (!priority(agentId)) return 0;
          return agentId !== 'main' ? 2 : 1;
        };
        const ordered = [...agents].toSorted((left, right) => priorityRank(right) - priorityRank(left));
        let firstDetail = false;
        let nextAgent = 0;
        const readAgents = async (): Promise<void> => {
          while (nextAgent < ordered.length) {
            cold.signal.throwIfAborted();
            const agentId = ordered[nextAgent++]!;
            const grade = gradeFor(input.transcriptGrades, agentId);
            if (grade === 'off') continue;
            const event = await timeSessionViewPhase('cold_agent_read', { ...fields, agentId },
              () => readColdSessionViewBaseline(service, fields.sessionId, agentId, grade, cold.signal), timing);
            if (event === undefined) throw new RPCError(40401, `session not found: ${frame.sessionId}`);
            cold.signal.throwIfAborted();
            if (this.views.get(id) !== view || this.frames.get(id) !== frame) return;
            this.send({ type: 'view_signal', id, data: { type: 'transcript', event,
              generation: data.generation, transcript_coverage_version: TRANSCRIPT_COVERAGE_VERSION,
              ...(attachSeq !== undefined ? { attach_seq: attachSeq } : {}) } });
            if (!firstDetail && priority(agentId)) {
              firstDetail = true;
              recordSessionViewTiming('first_detail_reset', attachedAt, { ...fields, agentId }, timing);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(2, ordered.length) }, () => readAgents()));
      };
      const [snapshot] = await Promise.all([input.bootstrap === true ? readShell() : undefined, readColdAgents()]);
      const cursor = snapshot === undefined
        ? await timeSessionViewPhase('attach_cursor', fields,
          () => broadcaster.getCursor(fields.sessionId, cold.signal, true), timing)
        : { seq: snapshot.as_of_seq, epoch: snapshot.epoch };
      cold.signal.throwIfAborted();
      if (this.views.get(id) !== view || this.frames.get(id) !== frame) return;
      const epoch = cursor.epoch || `cold:${frame.sessionId}`;
      const behind = !bootstrap && input.sessionCursor.epoch === epoch && input.sessionCursor.seq < cursor.seq;
      if (behind) {
        target.sendControl({ type: 'resync_required', payload: { reason: 'journal_gap', current_seq: cursor.seq, epoch } });
      }
      target.finish({ seq: cursor.seq, epoch }, data.reconnected === true);
      recordSessionViewTiming(behind ? 'attach_resync' : 'attach_ready', attachedAt, fields, timing);
      if (coverage && !behind) this.browse?.firstView?.ready();
      return;
    }
    const attached = await timeSessionViewPhase('attach_subscribe', fields, () => broadcaster.subscribe(fields.sessionId, target, undefined, input.transcriptGrades, {
      deferTranscriptReset: true, transcriptSince: upgrading ? undefined : input.transcriptSince, timing,
    }), timing);
    if (this.closed || this.detached.has(id) || this.frames.get(id) !== frame) {
      broadcaster.unsubscribe(frame.sessionId, target);
      if (this.views.get(id) === view) this.views.delete(id);
      return;
    }
    if (!attached) {
      target.sendControl({ type: 'resync_required', payload: { reason: 'session_recreated', current_seq: 0 } });
      target.finish({ seq: 0 }, data.reconnected === true);
      this.detach(id);
      return;
    }
    if (bootstrap) {
      const [snapshot] = await Promise.all([
        readShell(),
        timeSessionViewPhase('attach_seed', fields, async () => {
          await target.drain();
          await broadcaster.flushTranscriptSeed(fields.sessionId, target);
        }, timing),
      ]);
      diagnostics.signal.throwIfAborted();
      if (snapshot === undefined || this.views.get(id) !== view || this.frames.get(id) !== frame) return;
      target.finish({ seq: snapshot.as_of_seq, epoch: snapshot.epoch }, data.reconnected === true);
      recordSessionViewTiming('attach_ready', attachedAt, fields, timing);
      if (coverage) this.browse?.firstView?.ready();
      return;
    }
    const replay = await timeSessionViewPhase('attach_replay', fields,
      () => broadcaster.getBufferedSince(fields.sessionId, input.sessionCursor, undefined, input.transcriptGrades, false, undefined, { wantsRosterHints: true }), timing);
    if (upgrading || replay.resyncRequired !== false) {
      target.sendControl({ type: 'resync_required', payload: { reason: upgrading ? 'epoch_changed' : replay.resyncRequired, current_seq: replay.currentSeq, epoch: replay.epoch } });
    } else {
      for (const { envelope } of replay.events) target.replay(envelope);
      if (replay.rosterHints !== undefined) {
        for (const hint of replay.rosterHints) target.replay(hint);
      }
    }
    await timeSessionViewPhase('attach_drain', fields, () => target.drain(), timing);
    if (upgrading || replay.resyncRequired === false) {
      await timeSessionViewPhase('attach_seed', fields, () => broadcaster.flushTranscriptSeed(fields.sessionId, target), timing);
    }
    if (this.closed || this.detached.has(id) || this.frames.get(id) !== frame) {
      broadcaster.unsubscribe(frame.sessionId, target);
      if (this.views.get(id) === view) this.views.delete(id);
      return;
    }
    target.finish({ seq: replay.currentSeq, epoch: replay.epoch }, data.reconnected === true);
    recordSessionViewTiming('attach_ready', attachedAt, fields, timing);
    if (coverage) this.browse?.firstView?.ready();
  }

  private detach(id: string): void {
    const view = this.views.get(id);
    if (view === undefined) return;
    this.views.delete(id);
    view.diagnostics.abort();
    view.cold?.abort();
    this.broadcaster?.unsubscribe(view.sessionId, view.target);
  }

  dispose(): void {
    this.closed = true;
    const activation = this.activationListener?.dispose();
    if (activation instanceof Promise) {
      this.pendingDisposals.add(activation);
      activation.finally(() => this.pendingDisposals.delete(activation)).catch(() => {});
    }
    for (const id of this.views.keys()) this.detach(id);
    this.frames.clear();
    this.expansions.clear();
    this.tasks.clear();
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function attachGrades(frame: KlientFrame): { generation: unknown; grades: TranscriptGradeSpec } | undefined {
  const data = frame.data as { input?: { transcriptGrades?: unknown }; generation?: unknown } | null | undefined;
  const grades = data?.input?.transcriptGrades;
  if (grades === null || typeof grades !== 'object') return undefined;
  return { generation: data?.generation, grades: grades as TranscriptGradeSpec };
}

function expandsSummaryAttach(current: KlientFrame, next: KlientFrame): boolean {
  if (current.sessionId !== next.sessionId) return false;
  const before = attachGrades(current);
  const after = attachGrades(next);
  if (before === undefined || after === undefined || before.generation !== after.generation) return false;
  let raised = false;
  for (const agentId of new Set([...Object.keys(before.grades), ...Object.keys(after.grades)])) {
    const previous = GRADE_RANK[gradeFor(before.grades, agentId)];
    const following = GRADE_RANK[gradeFor(after.grades, agentId)];
    if (following < previous) return false;
    if (following > previous) {
      if (following > GRADE_RANK.turn) return false;
      raised = true;
    }
  }
  return raised;
}
