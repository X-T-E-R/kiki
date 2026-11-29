import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline';

const HELPER_COMMAND_TIMEOUT_MS = 10_000;
const CRASH_BACKOFF_MS = 5_000;

export interface P2pHelperReadyEvent {
  readonly attemptId: string;
  readonly localPort: number;
  readonly localCandidate: string;
  readonly remoteCandidate: string;
  readonly rttMs?: number;
}

export interface P2pHelperAttemptStatus {
  readonly attemptId: string;
  readonly role: 'initiator' | 'responder';
  readonly state: string;
  readonly localPort?: number;
  readonly localCandidate?: string;
  readonly remoteCandidate?: string;
  readonly rttMs?: number;
  readonly bytesSent: number;
  readonly bytesReceived: number;
}

export interface P2pAttemptEventHandlers {
  readonly onCandidate?: (candidate: string) => void;
  readonly onGatheringComplete?: () => void;
  readonly onReady?: (event: P2pHelperReadyEvent) => void;
  readonly onClosed?: (reason: string) => void;
  readonly onError?: (error: string) => void;
}

export interface P2pStartAttemptInput {
  readonly attemptId: string;
  readonly role: 'initiator' | 'responder';
  readonly stunUrls?: readonly string[];
  readonly loopbackPort?: number;
  readonly allowLoopback?: boolean;
  readonly offerSdp?: string;
}

export interface P2pHelperSupervisorOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly helperPath?: string;
  readonly logger?: { readonly warn: (obj: Record<string, unknown>, msg: string) => void };
}

interface PendingCommand {
  readonly resolve: (value: HelperResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface HelperResponse {
  readonly id?: string;
  readonly ok?: boolean;
  readonly error?: string;
  readonly sdp?: string;
  readonly token?: string;
  readonly port?: number;
  readonly attempts?: readonly P2pHelperAttemptStatus[];
}

interface HelperEvent {
  readonly event?: string;
  readonly attemptId?: string;
  readonly candidate?: string;
  readonly localPort?: number;
  readonly localCandidate?: string;
  readonly remoteCandidate?: string;
  readonly rttMs?: number;
  readonly reason?: string;
  readonly error?: string;
}

/** Resolves the `kiki-p2p-helper` executable path from env override, packaged `dist/server/bin/`, or local build output. */
export function resolveP2pHelperBinaryPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const binaryName = process.platform === 'win32' ? 'kiki-p2p-helper.exe' : 'kiki-p2p-helper';
  const explicit = env['KIKI_P2P_HELPER_PATH']?.trim();
  if (explicit !== undefined && explicit !== '') {
    return existsSync(explicit) ? explicit : undefined;
  }
  const candidates: string[] = [];
  if (typeof process.argv[1] === 'string' && process.argv[1].trim() !== '') {
    const entryDir = dirname(resolve(process.argv[1]));
    candidates.push(join(entryDir, 'bin', binaryName));
    candidates.push(join(entryDir, '..', 'bin', binaryName));
  }
  candidates.push(resolve(import.meta.dirname, '../../../dist/bin', binaryName));
  candidates.push(resolve(import.meta.dirname, '../../dist/bin', binaryName));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Lazily supervises the pure-Go `pion/webrtc/v4` `kiki-p2p-helper` subprocess over newline-delimited JSON stdio. */
export class P2pHelperSupervisor {
  private child: ChildProcess | undefined;
  private stdoutReader: Interface | undefined;
  private closed = false;
  private nextCommandId = 1;
  private crashedUntil = 0;
  private warnedUnavailable = false;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly listeners = new Map<string, P2pAttemptEventHandlers>();
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: P2pHelperSupervisorOptions = {}) {
    this.env = options.env ?? process.env;
  }

  binaryPath(): string | undefined {
    const explicit = this.options.helperPath?.trim();
    if (explicit !== undefined && explicit !== '') {
      return existsSync(explicit) ? explicit : undefined;
    }
    return resolveP2pHelperBinaryPath(this.env);
  }

  allowLoopbackEnabled(): boolean {
    return this.env['KIKI_P2P_ALLOW_LOOPBACK'] === '1';
  }

  isAvailable(): boolean {
    if (this.closed) return false;
    if (Date.now() < this.crashedUntil) return false;
    return this.binaryPath() !== undefined;
  }

  private ensureProcess(): ChildProcess | undefined {
    if (this.closed || Date.now() < this.crashedUntil) return undefined;
    if (this.child !== undefined && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const binPath = this.binaryPath();
    if (binPath === undefined) {
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        this.options.logger?.warn({}, 'kiki-p2p-helper binary unavailable; continuing with Direct/Relay transport');
      }
      return undefined;
    }
    try {
      const child = spawn(binPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...this.env,
          ...(this.allowLoopbackEnabled() ? { KIKI_P2P_ALLOW_LOOPBACK: '1' } : {}),
        },
      });
      this.child = child;
      this.warnedUnavailable = false;
      const reader = createInterface({ input: child.stdout! });
      this.stdoutReader = reader;
      reader.on('line', (line) => {
        this.handleLine(line);
      });
      child.stderr?.resume();
      const onExit = (reason: string) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.stdoutReader?.close();
        this.stdoutReader = undefined;
        if (child.exitCode === null && !child.killed) {
          try {
            child.kill();
          } catch {}
        }
        if (!this.closed) {
          this.crashedUntil = Date.now() + CRASH_BACKOFF_MS;
          this.options.logger?.warn({ reason }, 'kiki-p2p-helper exited; falling back to Direct/Relay transport');
        }
        const err = new Error(`kiki-p2p-helper exited (${reason})`);
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(err);
        }
        for (const [attemptId, handlers] of this.listeners) {
          this.listeners.delete(attemptId);
          handlers.onClosed?.('helper_exited');
        }
      };
      child.stdin?.on('error', (err) => onExit(err.message));
      child.stdout?.on('error', (err) => onExit(err.message));
      child.stderr?.on('error', () => {});
      child.once('error', (err) => onExit(err.message));
      child.once('exit', (code, signal) => onExit(signal ?? String(code ?? 'unknown')));
      return child;
    } catch (error) {
      this.crashedUntil = Date.now() + CRASH_BACKOFF_MS;
      this.options.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'failed to spawn kiki-p2p-helper; continuing with Direct/Relay transport',
      );
      return undefined;
    }
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed === '') return;
    let parsed: HelperResponse & HelperEvent;
    try {
      parsed = JSON.parse(trimmed) as HelperResponse & HelperEvent;
    } catch {
      return;
    }
    if (typeof parsed.id === 'string') {
      const entry = this.pending.get(parsed.id);
      if (entry !== undefined) {
        this.pending.delete(parsed.id);
        clearTimeout(entry.timer);
        entry.resolve(parsed);
      }
      return;
    }
    if (typeof parsed.event === 'string' && typeof parsed.attemptId === 'string') {
      const handlers = this.listeners.get(parsed.attemptId);
      if (handlers === undefined) return;
      switch (parsed.event) {
        case 'candidate':
          if (typeof parsed.candidate === 'string') handlers.onCandidate?.(parsed.candidate);
          break;
        case 'gatheringComplete':
          handlers.onGatheringComplete?.();
          break;
        case 'ready':
          handlers.onReady?.({
            attemptId: parsed.attemptId,
            localPort: typeof parsed.localPort === 'number' ? parsed.localPort : 0,
            localCandidate: typeof parsed.localCandidate === 'string' ? parsed.localCandidate : '',
            remoteCandidate: typeof parsed.remoteCandidate === 'string' ? parsed.remoteCandidate : '',
            ...(typeof parsed.rttMs === 'number' && parsed.rttMs > 0 ? { rttMs: parsed.rttMs } : {}),
          });
          break;
        case 'closed':
          this.listeners.delete(parsed.attemptId);
          handlers.onClosed?.(typeof parsed.reason === 'string' ? parsed.reason : 'closed');
          break;
        case 'error':
          handlers.onError?.(typeof parsed.error === 'string' ? parsed.error : 'p2p_error');
          break;
      }
    }
  }

  private sendCommand(payload: Record<string, unknown>): Promise<HelperResponse> {
    const child = this.ensureProcess();
    if (child === undefined || child.stdin === null || child.stdin.destroyed || child.stdin.writableEnded) {
      return Promise.resolve({ ok: false, error: 'p2p_helper_unavailable' });
    }
    const id = `cmd-${this.nextCommandId++}`;
    return new Promise<HelperResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('p2p helper command timed out'));
      }, HELPER_COMMAND_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin!.write(`${JSON.stringify({ id, ...payload })}\n`, (writeErr) => {
          if (writeErr === null || writeErr === undefined) return;
          const entry = this.pending.get(id);
          if (entry === undefined) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
        });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async startAttempt(
    input: P2pStartAttemptInput,
    handlers: P2pAttemptEventHandlers,
  ): Promise<{ readonly ok: true; readonly sdp: string } | { readonly ok: false; readonly error: string }> {
    this.listeners.set(input.attemptId, handlers);
    try {
      const resp = await this.sendCommand({
        cmd: 'startAttempt',
        attemptId: input.attemptId,
        role: input.role,
        ...(input.stunUrls !== undefined ? { stunUrls: [...input.stunUrls] } : {}),
        ...(input.loopbackPort !== undefined ? { loopbackPort: input.loopbackPort } : {}),
        ...(input.allowLoopback === true ? { allowLoopback: true } : {}),
        ...(input.offerSdp !== undefined ? { offerSdp: input.offerSdp } : {}),
      });
      if (resp.ok !== true || typeof resp.sdp !== 'string' || resp.sdp === '') {
        this.listeners.delete(input.attemptId);
        return { ok: false, error: resp.error ?? 'start_attempt_failed' };
      }
      return { ok: true, sdp: resp.sdp };
    } catch (error) {
      this.listeners.delete(input.attemptId);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async applySignal(
    attemptId: string,
    signal: { readonly kind: 'answer'; readonly sdp: string } | { readonly kind: 'candidates'; readonly candidates: readonly string[] },
  ): Promise<{ readonly ok: boolean; readonly error?: string }> {
    try {
      const resp = await this.sendCommand({
        cmd: 'applySignal',
        attemptId,
        kind: signal.kind,
        ...(signal.kind === 'answer' ? { sdp: signal.sdp } : { candidates: [...signal.candidates] }),
      });
      return { ok: resp.ok === true, ...(resp.error === undefined ? {} : { error: resp.error }) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async mintStreamToken(
    attemptId: string,
  ): Promise<{ readonly ok: true; readonly tokenHex: string; readonly port: number } | { readonly ok: false; readonly error: string }> {
    try {
      const resp = await this.sendCommand({ cmd: 'mintStreamToken', attemptId });
      if (resp.ok !== true || typeof resp.token !== 'string' || typeof resp.port !== 'number' || resp.port <= 0) {
        return { ok: false, error: resp.error ?? 'mint_stream_token_failed' };
      }
      return { ok: true, tokenHex: resp.token, port: resp.port };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async cancelAttempt(attemptId: string): Promise<void> {
    this.listeners.delete(attemptId);
    if (this.child === undefined || this.child.exitCode !== null) return;
    await this.sendCommand({ cmd: 'cancelAttempt', attemptId }).catch(() => undefined);
  }

  async status(attemptId?: string): Promise<readonly P2pHelperAttemptStatus[]> {
    if (this.child === undefined || this.child.exitCode !== null) return [];
    try {
      const resp = await this.sendCommand({
        cmd: 'status',
        ...(attemptId === undefined ? {} : { attemptId }),
      });
      return resp.ok === true && Array.isArray(resp.attempts) ? resp.attempts : [];
    } catch {
      return [];
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('p2p supervisor closed'));
    }
    this.listeners.clear();
    const child = this.child;
    this.child = undefined;
    this.stdoutReader?.close();
    this.stdoutReader = undefined;
    if (child === undefined) return;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        resolve();
      }, 2_000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      child.stdin?.end();
    } catch {}
    await exited;
  }
}
