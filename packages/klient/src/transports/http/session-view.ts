import type { SessionViewChannelSubscription } from '../../core/channel.js';
import type { SessionViewSignal, SessionViewSubscribeInput } from '../../contract/session/view.js';
import type { KlientFrame } from '../codec.js';
import { confirmsTranscriptCoverage, gradeFor, GRADE_RANK, TRANSCRIPT_COVERAGE_VERSION } from '@kiki/transcript';
import { degradeUnconfirmedTranscriptSignal } from './transcript-coverage.js';

const DEFAULT_TURN_GRADE_ATTACH_DEBOUNCE_MS = 40;
const MIN_ADAPTIVE_TURN_GRADE_DEBOUNCE_MS = 16;
const MAX_ADAPTIVE_TURN_GRADE_DEBOUNCE_MS = 120;
const LOW_LATENCY_RTT_MS = 250;
const TURN_GRADE_DEBOUNCE_ENV = 'KIKI_KLIENT_TURN_DEBOUNCE_MS';
const BUSY_ATTACH_BACKOFF_ENV = 'KIKI_KLIENT_BUSY_ATTACH_BACKOFF_MS';
const DEFAULT_BUSY_ATTACH_BACKOFF_MS = [50, 150, 400, 1000] as const;
const UNOBSERVED_LATENCY_BUSY_ATTACH_BACKOFF_MS = [250, 500, 1000, 2000] as const;

/** Optional ordered-view attach timing overrides; omitted values use adaptive defaults. */
export interface HttpSessionViewOptions {
  /** Coalescing wait for added `turn` transcript grades; `0` attaches immediately. Defaults to an RTT-scaled value in [16, 120] ms (40 ms without telemetry). */
  readonly turnGradeDebounceMs?: number;
  /** Retry delays after SESSION_BUSY attach failures, indexed by consecutive retry count. */
  readonly busyAttachBackoffMs?: readonly number[];
}

function nonNegativeFinite(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function parseEnvNonNegative(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return nonNegativeFinite(value);
}

function sanitizeBackoff(values: readonly number[] | undefined): readonly number[] | undefined {
  if (values === undefined) return undefined;
  const cleaned: number[] = [];
  for (const value of values) {
    const delay = nonNegativeFinite(value);
    if (delay !== undefined) cleaned.push(delay);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function parseBackoffEnv(raw: string | undefined): readonly number[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed: number[] = [];
  for (const part of raw.split(',')) {
    const delay = parseEnvNonNegative(part);
    if (delay === undefined) return undefined;
    parsed.push(delay);
  }
  return parsed.length > 0 ? parsed : undefined;
}

function nodeEnv(): Readonly<Record<string, string | undefined>> | undefined {
  return typeof process !== 'undefined' && process.env !== undefined ? process.env : undefined;
}

interface ActiveView {
  readonly id: string;
  readonly sessionId: string;
  input: SessionViewSubscribeInput;
  readonly handler: (signal: SessionViewSignal) => void;
  attached: boolean;
  /**
   * The socket reopened after this view last attached, and no `ready` has
   * acknowledged a re-attach on the new socket yet. Only this marks an attach
   * `reconnected`: a grade change on a live socket also re-attaches, but it
   * missed nothing. The flag survives until `ready` because the server drops
   * an attach overtaken by a newer one without answering it.
   */
  reconnectPending: boolean;
  attachTimer?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
  attachRetries: number;
  attachSeq: number;
}

function isTurnGradeExpansion(
  previous: SessionViewSubscribeInput['transcriptGrades'],
  next: SessionViewSubscribeInput['transcriptGrades'],
): boolean {
  let addedTurn = false;
  for (const [agentId, grade] of Object.entries(next)) {
    const oldGrade = previous[agentId];
    if (oldGrade === undefined) {
      if (grade !== 'turn') return false;
      addedTurn = true;
    } else if (oldGrade !== grade) {
      return false;
    }
  }
  return addedTurn && Object.keys(previous).every((agentId) => Object.hasOwn(next, agentId));
}

export class HttpSessionViews {
  private readonly views = new Map<string, ActiveView>();
  private generation = 0;

  private readonly turnGradeDebounceOption: number | undefined;
  private readonly busyAttachBackoffOption: readonly number[] | undefined;

  constructor(private readonly host: {
    nextId(): string;
    connect(): void;
    isOpen(): boolean;
    send(frame: KlientFrame): void;
    restart(): void;
    nudge(): void;
    recentRttMs?(): number | undefined;
  }, options: HttpSessionViewOptions = {}) {
    const env = nodeEnv();
    this.turnGradeDebounceOption = nonNegativeFinite(options.turnGradeDebounceMs) ?? parseEnvNonNegative(env?.[TURN_GRADE_DEBOUNCE_ENV]);
    this.busyAttachBackoffOption = sanitizeBackoff(options.busyAttachBackoffMs) ?? parseBackoffEnv(env?.[BUSY_ATTACH_BACKOFF_ENV]);
  }

  get hasDemand(): boolean { return this.views.size > 0; }

  subscribe(sessionId: string, input: SessionViewSubscribeInput, handler: (signal: SessionViewSignal) => void): SessionViewChannelSubscription {
    const id = this.host.nextId();
    const view: ActiveView = { id, sessionId, input, handler, attached: false, reconnectPending: false, attachRetries: 0, attachSeq: 0 };
    this.views.set(id, view);
    try {
      handler({ type: 'status', status: 'connecting', generation: this.generation });
      this.host.connect();
      if (this.host.isOpen()) this.attach(view);
    } catch (error) {
      this.views.delete(id);
      throw error;
    }
    return {
      updateSessionCursor: (cursor) => { view.input = { ...view.input, sessionCursor: cursor, bootstrap: undefined }; },
      setTranscriptGrades: (grades) => {
        if (!this.views.has(id)) return;
        this.clearRetryTimer(view);
        view.attachRetries = 0;
        const previousGrades = view.input.transcriptGrades;
        const transcriptSince = view.input.transcriptSince === undefined ? undefined : Object.fromEntries(
          Object.entries(view.input.transcriptSince).filter(([agentId]) =>
            GRADE_RANK[gradeFor(grades, agentId)] <= GRADE_RANK[gradeFor(previousGrades, agentId)]),
        );
        view.input = { ...view.input, transcriptGrades: grades, transcriptSince };
        if (!this.host.isOpen()) return;
        if (isTurnGradeExpansion(previousGrades, grades)) this.scheduleAttach(view);
        else {
          this.clearAttachTimer(view);
          this.attach(view);
        }
      },
      updateTranscriptCursor: (agentId, cursor) => {
        if (cursor === undefined) {
          if (view.input.transcriptSince === undefined || !Object.hasOwn(view.input.transcriptSince, agentId)) return;
          const { [agentId]: _removed, ...rest } = view.input.transcriptSince;
          view.input = { ...view.input, transcriptSince: Object.keys(rest).length === 0 ? undefined : rest };
          return;
        }
        view.input = { ...view.input, transcriptSince: { ...view.input.transcriptSince, [agentId]: cursor } };
      },
      restart: () => { if (this.views.has(id)) this.host.restart(); },
      nudge: () => { if (this.views.has(id)) this.host.nudge(); },
      close: () => {
        if (!this.views.delete(id)) return;
        this.clearAttachTimer(view);
        this.clearRetryTimer(view);
        if (this.host.isOpen()) this.host.send({ type: 'view_detach', id });
        handler({ type: 'status', status: 'closed', generation: this.generation });
      },
    };
  }

  opened(): void {
    this.generation += 1;
    for (const view of this.views.values()) {
      this.clearAttachTimer(view);
      this.clearRetryTimer(view);
      view.attachRetries = 0;
      if (view.attached) view.reconnectPending = true;
      view.handler({ type: 'status', status: 'open', generation: this.generation });
      this.attach(view);
    }
  }

  disconnected(error: Error): void {
    for (const view of this.views.values()) {
      this.clearRetryTimer(view);
      view.handler({ type: 'status', status: 'closed', detail: error.message, generation: this.generation });
    }
  }

  connecting(): void {
    for (const view of this.views.values()) {
      view.handler({ type: 'status', status: 'connecting', generation: this.generation });
    }
  }

  close(): void {
    for (const view of this.views.values()) {
      this.clearAttachTimer(view);
      this.clearRetryTimer(view);
    }
    this.views.clear();
  }

  receive(frame: KlientFrame): boolean {
    if (frame.type !== 'view_signal' && frame.type !== 'view_error') return false;
    const view = typeof frame.id === 'string' ? this.views.get(frame.id) : undefined;
    if (view === undefined) return true;
    if (frame.type === 'view_error') {
      const errorAttachSeq = frame.data !== null && typeof frame.data === 'object' ? (frame.data as { attach_seq?: unknown }).attach_seq : undefined;
      if (typeof errorAttachSeq === 'number' && errorAttachSeq !== view.attachSeq) return true;
      this.clearAttachTimer(view);
      this.clearRetryTimer(view);
      const isBusy = frame.code === 40901 || String(frame.code) === 'SESSION_BUSY';
      const backoff = this.resolveBusyAttachBackoffMs()[view.attachRetries];
      if (isBusy && backoff !== undefined) {
        view.attachRetries += 1;
        view.retryTimer = setTimeout(() => {
          view.retryTimer = undefined;
          if (this.views.has(view.id) && this.host.isOpen()) this.attach(view);
        }, backoff);
        return true;
      }
      if (isBusy) {
        // Transient server busy exhaustion stays recoverable and retains the view
        // so SessionController backoff resync and socket reconnect can self-heal.
        view.attachRetries = 0;
        view.handler({ type: 'protocolError', generation: this.generation, recoverable: true, detail: (frame.msg ?? 'Session view busy').slice(0, 512) });
        return true;
      }
      this.views.delete(view.id);
      view.handler({ type: 'protocolError', generation: this.generation, recoverable: false, detail: (frame.msg ?? 'Session view subscription failed').slice(0, 512) });
    } else {
      const data = frame.data;
      const generation = data !== null && typeof data === 'object' ? (data as { generation?: unknown }).generation : undefined;
      if (typeof generation === 'number' && generation !== this.generation) return true;
      const attachSeq = data !== null && typeof data === 'object' ? (data as { attach_seq?: unknown }).attach_seq : undefined;
      if (typeof attachSeq === 'number' && attachSeq !== view.attachSeq) return true;
      if ((data as { type?: unknown } | null)?.type === 'ready') {
        view.reconnectPending = false;
        view.attachRetries = 0;
        this.clearRetryTimer(view);
      }
      const signal = confirmsTranscriptCoverage(data)
        ? data
        : degradeUnconfirmedTranscriptSignal(data);
      view.handler(signal as SessionViewSignal);
    }
    return true;
  }

  private resolveTurnGradeDebounceMs(): number {
    if (this.turnGradeDebounceOption !== undefined) return this.turnGradeDebounceOption;
    const rtt = this.host.recentRttMs?.();
    if (rtt !== undefined && Number.isFinite(rtt) && rtt > 0) {
      return Math.min(MAX_ADAPTIVE_TURN_GRADE_DEBOUNCE_MS, Math.max(MIN_ADAPTIVE_TURN_GRADE_DEBOUNCE_MS, Math.round(rtt * 0.5)));
    }
    return DEFAULT_TURN_GRADE_ATTACH_DEBOUNCE_MS;
  }

  private resolveBusyAttachBackoffMs(): readonly number[] {
    if (this.busyAttachBackoffOption !== undefined) return this.busyAttachBackoffOption;
    if (this.host.recentRttMs !== undefined) {
      const rtt = this.host.recentRttMs();
      if (rtt === undefined || !Number.isFinite(rtt) || rtt <= 0 || rtt >= LOW_LATENCY_RTT_MS) {
        return UNOBSERVED_LATENCY_BUSY_ATTACH_BACKOFF_MS;
      }
    }
    return DEFAULT_BUSY_ATTACH_BACKOFF_MS;
  }

  private scheduleAttach(view: ActiveView): void {
    this.clearAttachTimer(view);
    const delayMs = this.resolveTurnGradeDebounceMs();
    if (delayMs === 0) {
      if (this.views.has(view.id) && this.host.isOpen()) this.attach(view);
      return;
    }
    view.attachTimer = setTimeout(() => {
      view.attachTimer = undefined;
      if (this.views.has(view.id) && this.host.isOpen()) this.attach(view);
    }, delayMs);
  }

  private clearAttachTimer(view: ActiveView): void {
    if (view.attachTimer === undefined) return;
    clearTimeout(view.attachTimer);
    view.attachTimer = undefined;
  }

  private clearRetryTimer(view: ActiveView): void {
    if (view.retryTimer === undefined) return;
    clearTimeout(view.retryTimer);
    view.retryTimer = undefined;
  }

  private attach(view: ActiveView): void {
    this.clearAttachTimer(view);
    view.attachSeq += 1;
    this.host.send({
      type: 'view_attach', id: view.id, sessionId: view.sessionId,
      data: { input: view.input, generation: this.generation, attach_seq: view.attachSeq, reconnected: view.reconnectPending,
        transcript_coverage_version: TRANSCRIPT_COVERAGE_VERSION },
    });
    view.attached = true;
  }
}
