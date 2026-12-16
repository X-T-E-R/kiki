import type { Readable } from 'node:stream';

import { toErrorDisplayMessage } from '#/_base/errors/errorMessage';
import type {
  AgentTask,
  AgentTaskInfoBase,
  AgentTaskSink,
  AgentTaskSettlement,
  ProcessTaskInfo,
} from '#/agent/task/types';
import type { IHostProcess } from '#/os/interface/hostProcess';

export type { ProcessTaskInfo } from '#/agent/task/types';

type ProcessHandle = Omit<IHostProcess, '_serviceBrand'>;

export type ProcessTaskOutputKind = 'stdout' | 'stderr';

export type ProcessTaskOutputCallback = (
  kind: ProcessTaskOutputKind,
  text: string,
) => void;

export interface ProcessTaskOptions {
  readonly targetPlatform?: 'posix' | 'win32';
  readonly remote?: boolean;
}

const STREAM_DRAIN_GRACE_MS = 250;
const STREAM_DRAIN_MAX_MS = 5_000;

interface StreamActivityTracker {
  touch(): void;
  subscribe(listener: () => void): () => void;
}

function createStreamActivityTracker(): StreamActivityTracker {
  const listeners = new Set<() => void>();
  return {
    touch() {
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export class ProcessTask implements AgentTask {
  readonly kind = 'process' as const;
  readonly idPrefix = 'bash';
  private exitCode: number | null = null;
  private stopPromise: Promise<void> | undefined;
  private cleanupConfirmed = false;
  private observedSettlement: AgentTaskSettlement | undefined;

  constructor(
    readonly proc: ProcessHandle,
    readonly command: string,
    readonly description: string,
    private readonly onOutput?: ProcessTaskOutputCallback,
    private release?: () => void,
    private readonly options?: ProcessTaskOptions,
  ) {}

  settledOutcome(): AgentTaskSettlement | undefined {
    return this.observedSettlement;
  }

  async start(sink: AgentTaskSink): Promise<void> {
    const activity = createStreamActivityTracker();
    const streamDrained = Promise.all([
      observeProcessStream(this.proc.stdout, 'stdout', sink, this.onOutput, activity),
      observeProcessStream(this.proc.stderr, 'stderr', sink, this.onOutput, activity),
    ]).then(() => undefined);
    void streamDrained.catch(() => {});

    const requestStop = (): void => {
      this.stopPromise = this.proc.kill('SIGTERM');
      void this.stopPromise.catch(() => {});
    };
    if (sink.signal.aborted) {
      requestStop();
    } else {
      sink.signal.addEventListener('abort', requestStop, { once: true });
    }

    let settlement: AgentTaskSettlement;
    try {
      const exitCode = await this.proc.wait();
      await waitForStreamDrain(streamDrained, activity);
      this.exitCode = exitCode;
      settlement = {
        status: sink.signal.aborted ? 'killed' : exitCode === 0 ? 'completed' : 'failed',
      };
    } catch (error: unknown) {
      await waitForStreamDrainSettled(streamDrained, activity);
      this.exitCode = this.proc.exitCode;
      settlement = {
        status: sink.signal.aborted ? 'killed' : 'failed',
        stopReason: sink.signal.aborted ? undefined : toErrorDisplayMessage(error),
      };
    }
    sink.signal.removeEventListener('abort', requestStop);
    this.observedSettlement = settlement;
    let stopError: unknown;
    try {
      await this.stopPromise;
    } catch (error) {
      stopError = error;
    } finally {
      this.stopPromise = undefined;
    }
    const targetPlatform = this.options?.targetPlatform ?? (process.platform === 'win32' ? 'win32' : 'posix');
    const shouldReapAfterExit = this.options?.remote === true
      ? sink.signal.aborted
      : targetPlatform !== 'win32';
    if (shouldReapAfterExit && !this.cleanupConfirmed) {
      try {
        this.stopPromise = this.proc.kill('SIGKILL');
        await this.stopPromise;
        stopError = undefined;
      } catch (error) {
        if (!isEsrchError(error)) stopError = error;
      } finally {
        this.stopPromise = undefined;
      }
    }
    if (stopError !== undefined && !this.cleanupConfirmed) {
      throw stopError instanceof Error ? stopError : new Error(typeof stopError === 'string' ? stopError : 'Process stop failed');
    }
    try {
      await this.disposeProcess();
      this.cleanupConfirmed = true;
    } catch (error) {
      this.cleanupConfirmed = false;
      throw error;
    }
    await sink.settle(settlement);
  }

  async forceStop(): Promise<void> {
    if (this.cleanupConfirmed) return;
    try {
      this.stopPromise = this.proc.kill('SIGKILL');
      await this.stopPromise;
    } finally {
      this.stopPromise = undefined;
    }
    await this.disposeProcess();
    this.cleanupConfirmed = true;
  }

  toInfo(base: AgentTaskInfoBase): ProcessTaskInfo {
    return {
      ...base,
      kind: 'process',
      command: this.command,
      pid: this.proc.pid,
      exitCode: this.exitCode,
    };
  }

  private async disposeProcess(): Promise<void> {
    await this.proc.dispose();
    this.release?.();
    this.release = undefined;
  }
}

function isEsrchError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; cause?: unknown; details?: { errno?: unknown } };
  if (record.code === 'ESRCH' || record.details?.errno === 'ESRCH') return true;
  if (typeof record.cause === 'object' && record.cause !== null) {
    return (record.cause as { code?: unknown }).code === 'ESRCH';
  }
  return false;
}

async function waitForStreamDrain(
  streamDrained: Promise<void>,
  activity?: StreamActivityTracker,
): Promise<void> {
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let resolveTimeout!: () => void;
  const timeoutPromise = new Promise<void>((resolve) => {
    resolveTimeout = resolve;
  });
  let settled = false;
  const finishTimeout = (): void => {
    if (settled) return;
    settled = true;
    resolveTimeout();
  };
  try {
    const resetIdle = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(finishTimeout, STREAM_DRAIN_GRACE_MS);
      idleTimer.unref?.();
    };
    resetIdle();
    unsubscribe = activity?.subscribe(resetIdle);
    maxTimer = setTimeout(finishTimeout, STREAM_DRAIN_MAX_MS);
    maxTimer.unref?.();
    await Promise.race([streamDrained, timeoutPromise]);
  } finally {
    unsubscribe?.();
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
  }
}

async function waitForStreamDrainSettled(
  streamDrained: Promise<void>,
  activity?: StreamActivityTracker,
): Promise<void> {
  try {
    await waitForStreamDrain(streamDrained, activity);
  } catch {
  }
}

function observeProcessStream(
  stream: Readable,
  kind: ProcessTaskOutputKind,
  sink: AgentTaskSink,
  onOutput?: ProcessTaskOutputCallback,
  activity?: StreamActivityTracker,
): Promise<void> {
  stream.setEncoding('utf8');
  const onData = (chunk: string): void => {
    if (chunk.length === 0) return;
    activity?.touch();
    sink.appendOutput(chunk);
    if (sink.signal.aborted) return;
    onOutput?.(kind, chunk);
  };
  stream.on('data', onData);

  return new Promise<void>((resolve, reject) => {
    let ended = false;
    const settle = (callback: () => void): void => {
      cleanup();
      callback();
    };
    const done = (): void => {
      settle(resolve);
    };
    const fail = (error: unknown): void => {
      settle(() => reject(error));
    };
    const onEnd = (): void => {
      ended = true;
      done();
    };
    const onClose = (): void => {
      if (ended || sink.signal.aborted) {
        done();
        return;
      }

      fail(createPrematureCloseError());
    };
    const onError = (error: Error): void => {
      if (sink.signal.aborted) {
        done();
      } else {
        fail(error);
      }
    };
    const cleanup = (): void => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('close', onClose);
      stream.removeListener('error', onError);
    };
    stream.once('end', onEnd);
    stream.once('close', onClose);
    stream.once('error', onError);
  });
}

export interface ProcessTaskResult {
  readonly exitCode: number | null;
}

export function createProcessExecutor(
  proc: ProcessHandle,
  onOutput?: ProcessTaskOutputCallback,
): (signal: AbortSignal, output: (data: string) => void) => Promise<ProcessTaskResult> {
  return async (signal, output) => {
    const activity = createStreamActivityTracker();
    const forwardOutput = (chunk: string, kind: ProcessTaskOutputKind): void => {
      if (chunk.length === 0) return;
      activity.touch();
      output(chunk);
      if (signal.aborted) return;
      onOutput?.(kind, chunk);
    };

    const streamDrained = Promise.all([
      observeProcessStreamRaw(proc.stdout, 'stdout', signal, forwardOutput),
      observeProcessStreamRaw(proc.stderr, 'stderr', signal, forwardOutput),
    ]).then(() => undefined);
    void streamDrained.catch(() => {});

    let stopPromise: Promise<void> | undefined;
    const requestStop = (): void => {
      stopPromise = proc.kill('SIGTERM');
      void stopPromise.catch(() => {});
    };
    if (signal.aborted) {
      requestStop();
    } else {
      signal.addEventListener('abort', requestStop, { once: true });
    }

    try {
      const exitCode = await proc.wait();
      await waitForStreamDrain(streamDrained, activity);
      signal.removeEventListener('abort', requestStop);
      await stopPromise;
      await disposeProcess(proc);
      if (signal.aborted) throw signal.reason;
      if (exitCode !== 0) {
        const err = new ProcessExitError(exitCode);
        throw err;
      }
      return { exitCode };
    } catch (error: unknown) {
      await waitForStreamDrainSettled(streamDrained, activity);
      signal.removeEventListener('abort', requestStop);
      await stopPromise;
      await disposeProcess(proc);
      throw error;
    }
  };
}

export class ProcessExitError extends Error {
  constructor(readonly exitCode: number | null) {
    super(`Process exited with code ${exitCode}`);
    this.name = 'ProcessExitError';
  }
}

function observeProcessStreamRaw(
  stream: Readable,
  kind: ProcessTaskOutputKind,
  signal: AbortSignal,
  onChunk: (chunk: string, kind: ProcessTaskOutputKind) => void,
): Promise<void> {
  stream.setEncoding('utf8');
  const onData = (chunk: string): void => {
    onChunk(chunk, kind);
  };
  stream.on('data', onData);

  return new Promise<void>((resolve, reject) => {
    let ended = false;
    const cleanup = (): void => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('close', onClose);
      stream.removeListener('error', onError);
    };
    const done = (): void => { cleanup(); resolve(); };
    const fail = (error: unknown): void => { cleanup(); reject(error); };
    const onEnd = (): void => { ended = true; done(); };
    const onClose = (): void => {
      if (ended || signal.aborted) { done(); return; }
      fail(createPrematureCloseError());
    };
    const onError = (error: Error): void => {
      if (signal.aborted) { done(); } else { fail(error); }
    };
    stream.once('end', onEnd);
    stream.once('close', onClose);
    stream.once('error', onError);
  });
}

async function disposeProcess(proc: ProcessHandle): Promise<void> {
  await proc.dispose();
}

function createPrematureCloseError(): Error {
  const error = new Error('Premature close') as NodeJS.ErrnoException;
  error.code = 'ERR_STREAM_PREMATURE_CLOSE';
  return error;
}
