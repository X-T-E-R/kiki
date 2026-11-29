import { randomBytes } from 'node:crypto';
import type { P2pSignalInput, P2pSignalResponse } from '@kiki/protocol';
import { AdmissionError } from '../connections/admission';
import type { P2pHelperReadyEvent, P2pHelperSupervisor } from './helperSupervisor';

const RESPONDER_ATTEMPT_TTL_MS = 30_000;
const INITIAL_GATHER_WAIT_MS = 180;
const TRICKLE_POLL_WAIT_MS = 60;
const OUTBOUND_CONNECT_TIMEOUT_MS = 15_000;
const MAX_RESPONDER_ATTEMPTS = 16;
const MAX_RESPONDER_ATTEMPTS_PER_GRANT = 4;
const SIGNAL_RATE_LIMIT_WINDOW_MS = 60_000;
const SIGNAL_RATE_LIMIT_MAX = 60;

export interface P2pIceDialer {
  readonly attemptId: string;
  readonly localPort: number;
  readonly localCandidate: string;
  readonly remoteCandidate: string;
  readonly rttMs?: number;
  mintToken(): Promise<{ readonly tokenHex: string; readonly port: number }>;
  getStats(): Promise<{ readonly bytesSent: number; readonly bytesReceived: number; readonly rttMs?: number } | undefined>;
  close(): Promise<void>;
}

export interface P2pCoordinatorOptions {
  readonly supervisor: P2pHelperSupervisor;
  readonly ensurePeerLoopback: () => Promise<string | undefined>;
  readonly getLoopbackUrl: () => string | undefined;
  readonly getStunUrls: () => readonly string[];
  readonly logger?: { readonly warn: (obj: Record<string, unknown>, msg: string) => void };
}

export interface OutboundP2pUpgradeParams {
  readonly stunUrls: readonly string[];
  readonly sendSignal: (payload: P2pSignalInput, signal: AbortSignal) => Promise<P2pSignalResponse>;
  readonly verifyP2pProbe: (dialer: P2pIceDialer, signal: AbortSignal) => Promise<number>;
  readonly onPromoted: (dialer: P2pIceDialer, probeRttMs: number) => void;
  readonly onDemoted: (attemptId: string, reason: string) => void;
  readonly signal: AbortSignal;
}

interface ResponderAttempt {
  readonly attemptId: string;
  readonly grantId: string;
  readonly generation: number;
  readonly candidates: string[];
  gatheringComplete: boolean;
  ready: boolean;
  closed: boolean;
  waiters: Array<() => void>;
  ttlTimer: ReturnType<typeof setTimeout>;
}

function parseLoopbackTlsPort(loopbackUrl: string | undefined): number | undefined {
  if (loopbackUrl === undefined) return undefined;
  try {
    const parsed = new URL(loopbackUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname !== '127.0.0.1') return undefined;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

function mergeStunUrls(local: readonly string[], remote?: readonly string[]): string[] {
  const out: string[] = [];
  for (const url of [...local, ...(remote ?? [])]) {
    const trimmed = url.trim();
    if (!/^stun:/i.test(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
    if (out.length >= 8) break;
  }
  return out;
}

/** Coordinates grant-authenticated in-band ICE signaling (responder) and background P2P upgrades (initiator). */
export class P2pCoordinator {
  private readonly responderAttempts = new Map<string, ResponderAttempt>();
  private readonly signalRateHits = new Map<string, number[]>();
  private closed = false;
  private generationCounter = 1;

  constructor(private readonly options: P2pCoordinatorOptions) {}

  isHelperAvailable(): boolean {
    return !this.closed && this.options.supervisor.isAvailable();
  }

  private checkGrantRateLimit(grantId: string): void {
    const now = Date.now();
    const recent = (this.signalRateHits.get(grantId) ?? []).filter((at) => now - at < SIGNAL_RATE_LIMIT_WINDOW_MS);
    if (recent.length >= SIGNAL_RATE_LIMIT_MAX) {
      this.signalRateHits.set(grantId, recent);
      throw new AdmissionError(429, 'p2p_signal_rate_limited');
    }
    recent.push(now);
    this.signalRateHits.set(grantId, recent);
    if (this.signalRateHits.size > 512) {
      for (const [key, stamps] of this.signalRateHits) {
        const fresh = stamps.filter((at) => now - at < SIGNAL_RATE_LIMIT_WINDOW_MS);
        if (fresh.length === 0) this.signalRateHits.delete(key);
        else this.signalRateHits.set(key, fresh);
      }
    }
  }

  private waitForResponderCandidate(attempt: ResponderAttempt, timeoutMs: number): Promise<void> {
    if (attempt.closed || attempt.gatheringComplete || attempt.candidates.length > 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        const idx = attempt.waiters.indexOf(done);
        if (idx >= 0) attempt.waiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      attempt.waiters.push(done);
    });
  }

  private wakeResponderWaiters(attempt: ResponderAttempt): void {
    for (const waiter of attempt.waiters.splice(0)) {
      waiter();
    }
  }

  private dropResponderAttempt(attemptId: string, cancelHelper = true): void {
    const existing = this.responderAttempts.get(attemptId);
    if (existing === undefined) return;
    this.responderAttempts.delete(attemptId);
    existing.closed = true;
    clearTimeout(existing.ttlTimer);
    this.wakeResponderWaiters(existing);
    if (cancelHelper) {
      void this.options.supervisor.cancelAttempt(attemptId);
    }
  }

  async handleInboundSignal(grantId: string, input: P2pSignalInput): Promise<P2pSignalResponse> {
    if (this.closed) throw new AdmissionError(503, 'p2p_unavailable');
    this.checkGrantRateLimit(grantId);

    if (input.kind === 'close') {
      const existing = this.responderAttempts.get(input.attemptId);
      if (existing !== undefined) {
        if (existing.grantId !== grantId) {
          throw new AdmissionError(403, 'p2p_attempt_forbidden');
        }
        this.dropResponderAttempt(input.attemptId, true);
      }
      return { attemptId: input.attemptId, generation: input.generation, accepted: true, closed: true };
    }

    if (input.kind === 'offer') {
      if (typeof input.sdp !== 'string' || input.sdp.trim() === '') {
        throw new AdmissionError(400, 'missing_offer_sdp');
      }
      if (!this.options.supervisor.isAvailable()) {
        return { attemptId: input.attemptId, generation: input.generation, accepted: false, closed: true };
      }
      const existing = this.responderAttempts.get(input.attemptId);
      if (existing !== undefined) {
        if (existing.grantId !== grantId) {
          throw new AdmissionError(403, 'p2p_attempt_forbidden');
        }
        this.dropResponderAttempt(input.attemptId, true);
      }
      const grantCount = [...this.responderAttempts.values()].filter((item) => item.grantId === grantId).length;
      if (grantCount >= MAX_RESPONDER_ATTEMPTS_PER_GRANT || this.responderAttempts.size >= MAX_RESPONDER_ATTEMPTS) {
        const oldestForGrant = [...this.responderAttempts.values()].find((item) => item.grantId === grantId);
        if (oldestForGrant !== undefined) {
          this.dropResponderAttempt(oldestForGrant.attemptId, true);
        } else {
          throw new AdmissionError(429, 'p2p_attempt_limit');
        }
      }

      const loopbackUrl = this.options.getLoopbackUrl() ?? (await this.options.ensurePeerLoopback().catch(() => undefined));
      const loopbackPort = parseLoopbackTlsPort(loopbackUrl);
      if (loopbackPort === undefined) {
        return { attemptId: input.attemptId, generation: input.generation, accepted: false, closed: true };
      }

      const ttlTimer = setTimeout(() => {
        const current = this.responderAttempts.get(input.attemptId);
        if (current !== undefined && !current.ready) {
          this.dropResponderAttempt(input.attemptId, true);
        }
      }, RESPONDER_ATTEMPT_TTL_MS);
      ttlTimer.unref?.();

      const attempt: ResponderAttempt = {
        attemptId: input.attemptId,
        grantId,
        generation: input.generation,
        candidates: [],
        gatheringComplete: false,
        ready: false,
        closed: false,
        waiters: [],
        ttlTimer,
      };
      this.responderAttempts.set(input.attemptId, attempt);

      const allowLoopback = input.allowLoopback === true && this.options.supervisor.allowLoopbackEnabled();
      const started = await this.options.supervisor.startAttempt(
        {
          attemptId: input.attemptId,
          role: 'responder',
          loopbackPort,
          offerSdp: input.sdp,
          stunUrls: mergeStunUrls(this.options.getStunUrls(), input.stunUrls),
          allowLoopback,
        },
        {
          onCandidate: (candidate) => {
            if (attempt.closed) return;
            if (attempt.candidates.length < 64) attempt.candidates.push(candidate);
            this.wakeResponderWaiters(attempt);
          },
          onGatheringComplete: () => {
            attempt.gatheringComplete = true;
            this.wakeResponderWaiters(attempt);
          },
          onReady: () => {
            attempt.ready = true;
            clearTimeout(attempt.ttlTimer);
          },
          onClosed: () => {
            this.dropResponderAttempt(input.attemptId, false);
          },
        },
      );

      if (!started.ok) {
        this.dropResponderAttempt(input.attemptId, false);
        return { attemptId: input.attemptId, generation: input.generation, accepted: false, closed: true };
      }

      if (input.candidates !== undefined && input.candidates.length > 0) {
        await this.options.supervisor.applySignal(input.attemptId, {
          kind: 'candidates',
          candidates: input.candidates,
        });
      }

      await this.waitForResponderCandidate(attempt, INITIAL_GATHER_WAIT_MS);
      const drained = attempt.candidates.splice(0, 64);
      return {
        attemptId: input.attemptId,
        generation: input.generation,
        accepted: true,
        sdp: started.sdp,
        candidates: drained,
        gatheringComplete: attempt.gatheringComplete,
      };
    }

    if (input.kind === 'candidates') {
      const attempt = this.responderAttempts.get(input.attemptId);
      if (attempt === undefined || attempt.closed) {
        return { attemptId: input.attemptId, generation: input.generation, accepted: false, closed: true };
      }
      if (attempt.grantId !== grantId) {
        throw new AdmissionError(403, 'p2p_attempt_forbidden');
      }
      if (input.candidates !== undefined && input.candidates.length > 0) {
        await this.options.supervisor.applySignal(input.attemptId, {
          kind: 'candidates',
          candidates: input.candidates,
        });
      }
      await this.waitForResponderCandidate(attempt, TRICKLE_POLL_WAIT_MS);
      const drained = attempt.candidates.splice(0, 64);
      return {
        attemptId: input.attemptId,
        generation: attempt.generation,
        accepted: true,
        candidates: drained,
        gatheringComplete: attempt.gatheringComplete,
      };
    }

    throw new AdmissionError(400, 'unsupported_p2p_signal_kind');
  }

  revokeGrant(grantId: string): void {
    for (const [attemptId, attempt] of this.responderAttempts) {
      if (attempt.grantId === grantId) {
        this.dropResponderAttempt(attemptId, true);
      }
    }
  }

  async startOutboundUpgrade(params: OutboundP2pUpgradeParams): Promise<{ readonly promoted: boolean; readonly reason?: string }> {
    if (this.closed || !this.options.supervisor.isAvailable()) {
      return { promoted: false, reason: 'helper_unavailable' };
    }
    const attemptId = randomBytes(12).toString('hex');
    const generation = this.generationCounter++;
    const allowLoopback = this.options.supervisor.allowLoopbackEnabled();
    const stunUrls = mergeStunUrls(this.options.getStunUrls(), params.stunUrls);

    const localCandidates: string[] = [];
    let localGatheringComplete = false;
    let remoteGatheringComplete = false;
    let promoted = false;
    let settled = false;
    let readyResolve!: (event: P2pHelperReadyEvent) => void;
    let readyReject!: (error: Error) => void;
    const readyPromise = new Promise<P2pHelperReadyEvent>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    void readyPromise.catch(() => undefined);
    let candidateWake: (() => void) | undefined;

    const signalClosed = (reason: string) => {
      if (promoted) {
        params.onDemoted(attemptId, reason);
        return;
      }
      if (!settled) {
        settled = true;
        readyReject(new Error(reason));
      }
    };

    const started = await this.options.supervisor.startAttempt(
      {
        attemptId,
        role: 'initiator',
        stunUrls,
        allowLoopback,
      },
      {
        onCandidate: (candidate) => {
          if (localCandidates.length < 64) localCandidates.push(candidate);
          const wake = candidateWake;
          candidateWake = undefined;
          wake?.();
        },
        onGatheringComplete: () => {
          localGatheringComplete = true;
          const wake = candidateWake;
          candidateWake = undefined;
          wake?.();
        },
        onReady: (event) => {
          if (!settled) {
            settled = true;
            readyResolve(event);
          }
        },
        onClosed: (reason) => {
          signalClosed(reason);
        },
        onError: (err) => {
          signalClosed(err);
        },
      },
    );

    if (!started.ok) {
      return { promoted: false, reason: started.error };
    }

    const cleanupAttempt = async () => {
      await this.options.supervisor.cancelAttempt(attemptId);
      await params.sendSignal(
        { attemptId, generation, kind: 'close' },
        AbortSignal.timeout(2_000),
      ).catch(() => undefined);
    };

    const attemptDeadline = AbortSignal.any([params.signal, AbortSignal.timeout(OUTBOUND_CONNECT_TIMEOUT_MS)]);
    const onAbort = () => signalClosed('aborted');
    attemptDeadline.addEventListener('abort', onAbort, { once: true });

    try {
      if (!localGatheringComplete && localCandidates.length === 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, INITIAL_GATHER_WAIT_MS);
          timer.unref?.();
          candidateWake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      attemptDeadline.throwIfAborted();

      const initialBatch = localCandidates.splice(0, 64);
      const offerReply = await params.sendSignal(
        {
          attemptId,
          generation,
          kind: 'offer',
          sdp: started.sdp,
          candidates: initialBatch,
          ...(stunUrls.length > 0 ? { stunUrls } : {}),
          ...(allowLoopback ? { allowLoopback: true } : {}),
        },
        attemptDeadline,
      );
      if (!offerReply.accepted || typeof offerReply.sdp !== 'string' || offerReply.sdp === '') {
        await cleanupAttempt();
        return { promoted: false, reason: 'peer_rejected_offer' };
      }

      const appliedAnswer = await this.options.supervisor.applySignal(attemptId, {
        kind: 'answer',
        sdp: offerReply.sdp,
      });
      if (!appliedAnswer.ok) {
        await cleanupAttempt();
        return { promoted: false, reason: appliedAnswer.error ?? 'apply_answer_failed' };
      }
      if (offerReply.candidates !== undefined && offerReply.candidates.length > 0) {
        await this.options.supervisor.applySignal(attemptId, {
          kind: 'candidates',
          candidates: offerReply.candidates,
        });
      }
      remoteGatheringComplete = offerReply.gatheringComplete === true;

      let trickleStopped = false;
      const trickleLoop = (async () => {
        let polls = 0;
        while (!trickleStopped && !attemptDeadline.aborted && !settled && polls < 12) {
          if (localCandidates.length === 0 && localGatheringComplete && remoteGatheringComplete) {
            break;
          }
          if (localCandidates.length === 0) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 120);
              timer.unref?.();
              candidateWake = () => {
                clearTimeout(timer);
                resolve();
              };
            });
          }
          if (trickleStopped || attemptDeadline.aborted || settled) break;
          const batch = localCandidates.splice(0, 64);
          if (batch.length === 0 && remoteGatheringComplete) continue;
          polls += 1;
          const reply = await params.sendSignal(
            { attemptId, generation, kind: 'candidates', candidates: batch },
            attemptDeadline,
          ).catch(() => undefined);
          if (reply === undefined || !reply.accepted || reply.closed === true) break;
          if (reply.candidates !== undefined && reply.candidates.length > 0) {
            await this.options.supervisor.applySignal(attemptId, {
              kind: 'candidates',
              candidates: reply.candidates,
            });
          }
          if (reply.gatheringComplete === true) remoteGatheringComplete = true;
        }
      })();

      const readyEvent = await readyPromise;
      trickleStopped = true;
      await trickleLoop.catch(() => undefined);

      if (readyEvent.localPort <= 0) {
        await cleanupAttempt();
        return { promoted: false, reason: 'invalid_local_bridge_port' };
      }

      const dialer: P2pIceDialer = {
        attemptId,
        localPort: readyEvent.localPort,
        localCandidate: readyEvent.localCandidate,
        remoteCandidate: readyEvent.remoteCandidate,
        ...(readyEvent.rttMs === undefined ? {} : { rttMs: readyEvent.rttMs }),
        mintToken: async () => {
          const minted = await this.options.supervisor.mintStreamToken(attemptId);
          if (!minted.ok) throw new Error(minted.error);
          return { tokenHex: minted.tokenHex, port: minted.port };
        },
        getStats: async () => {
          const rows = await this.options.supervisor.status(attemptId);
          const row = rows.find((entry) => entry.attemptId === attemptId);
          if (row === undefined) return undefined;
          return {
            bytesSent: row.bytesSent,
            bytesReceived: row.bytesReceived,
            ...(row.rttMs === undefined || row.rttMs <= 0 ? {} : { rttMs: row.rttMs }),
          };
        },
        close: () => this.options.supervisor.cancelAttempt(attemptId),
      };

      const probeRttMs = await params.verifyP2pProbe(dialer, attemptDeadline);
      promoted = true;
      params.onPromoted(dialer, probeRttMs);
      return { promoted: true };
    } catch (error) {
      if (!promoted) {
        await cleanupAttempt();
      }
      return { promoted: false, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      attemptDeadline.removeEventListener('abort', onAbort);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const attemptId of this.responderAttempts.keys()) {
      this.dropResponderAttempt(attemptId, true);
    }
    this.signalRateHits.clear();
  }
}
