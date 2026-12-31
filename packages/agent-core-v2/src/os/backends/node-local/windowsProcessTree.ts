import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { constants as osConstants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';
import { connect, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Writable, type Readable } from 'node:stream';

import { BufferedReadable } from '@kiki/kaos/exec-env';
import { HostProcessError, HostProcessErrorCode, type IHostProcess } from '#/os/interface/hostProcess';

import { quoteWindowsArgument } from './windowsCommandLine';

const CONTROL_TIMEOUT_MS = 5_000;
const HELPER_CONNECT_TIMEOUT_MS = 15_000;
const HELPER_INIT_TIMEOUT_MS = 15_000;
const STREAM_EOF_IDLE_MS = 250;
const STREAM_EOF_MAX_MS = 2_000;
const RELEASE_EXIT_CAPABILITY = 'release-exit-v2';
const UNRELEASED_EXIT_CODE = 6;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

export async function killWindowsProcessTree(pid: number, gracefulRoot?: Pick<ChildProcess, 'pid' | 'exitCode'>): Promise<void> {
  const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  killer.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const failure = (phase: string, cause?: unknown, exitCode?: number | null): void => {
        reject(new HostProcessError(HostProcessErrorCode.KillFailed, `Failed to terminate process ${pid} with taskkill.`, {
          details: { cleanupComplete: false, phase, pid, exitCode, stderr: stderr.trim() }, cause,
        }));
      };
      killer.once('error', (error) => { failure('control', error); });
      killer.once('close', (code) => {
        if (code === 0) return resolve();
        if (code === 128 && gracefulRoot?.pid === pid && gracefulRoot.exitCode === 0) {
          const targets = [...stderr.matchAll(/^[^\d\r\n]*(\d+)/gm)];
          if (targets.length === 1 && targets[0]?.[1] === String(pid)) {
            try { process.kill(pid, 0); }
            catch (error) {
              if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return resolve();
              return failure('terminate', error, code);
            }
          }
        }
        failure('terminate', undefined, code);
      });
      timeout = setTimeout(() => {
        killer.kill();
        killer.unref();
        failure('deadline');
      }, CONTROL_TIMEOUT_MS);
    });
  } finally { clearTimeout(timeout); }
}

export async function connectWindowsHelperPipe(
  name: string,
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>,
  timeoutMs?: number,
  now: () => number = () => performance.now(),
  signal?: AbortSignal,
): Promise<Socket> {
  const startedAt = now();
  const deadline = timeoutMs === undefined ? undefined : startedAt + timeoutMs;
  let finalCheckAfterWake = false;
  let attempts = 0;
  let lastCode: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Windows process helper exited before connecting (code ${String(child.exitCode)}).`);
    }
    attempts += 1;
    const socket = connect({ path: `\\\\.\\pipe\\${name}`, allowHalfOpen: true });
    const result = await new Promise<Socket | NodeJS.ErrnoException>((done, fail) => {
      let settled = false;
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
        socket.off('connect', onConnect);
        socket.off('error', onError);
      };
      const onConnect = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        done(socket);
      };
      const onError = (err: NodeJS.ErrnoException): void => {
        if (settled) return;
        settled = true;
        cleanup();
        done(err);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        fail(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });
    if (result === socket) return socket;
    socket.destroy();
    const error = result as NodeJS.ErrnoException;
    lastCode = error.code;
    if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
    if (deadline !== undefined && (finalCheckAfterWake || now() >= deadline)) break;
    await new Promise<void>((done, fail) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        fail(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        done();
      }, 20);
      timer.unref?.();
    });
    if (deadline !== undefined && now() >= deadline) finalCheckAfterWake = true;
  }
  const elapsedMs = Math.max(0, Math.round(now() - startedAt));
  throw new Error(
    `Windows process helper connection timed out after ${String(elapsedMs)}ms (${String(attempts)} attempts, last=${String(lastCode ?? 'none')}).`,
  );
}

class WindowsProcessTree implements IHostProcess {
  declare readonly _serviceBrand: undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  private readonly ready = deferred<number>();
  private readonly exited = deferred<number>();
  private readonly helperExited = deferred<void>();
  private response: ReturnType<typeof deferred<string>> | undefined;
  private killPromise: Promise<void> | undefined;
  private cleanupFailure: unknown;
  private disposePromise: Promise<void> | undefined;
  private ownerShutdownPromise: Promise<void> | undefined;
  private releaseListener: (() => void) | undefined;
  private buffer = '';
  private disposed = false;
  private code: number | null = null;
  private rootPid = -1;
  private controlClosed = false;
  private helperGone = false;
  private helperExitCode: number | null = null;
  private releaseAttempted = false;
  private releaseExitCapable = false;
  private releaseConfirmed = false;
  private killConfirmed = false;
  private retainedEmpty = false;
  private releaseWriteError: Error | undefined;
  private pendingCommand: 'kill' | 'release' | 'retain' | undefined;
  private readonly outputSocket: Socket;
  private readonly errorSocket: Socket | undefined;

  constructor(private readonly child: ChildProcess, private readonly control: Socket, input: Socket, output: Socket, error: Socket, mergeStderr: boolean, private readonly ownerLifetime: boolean) {
    this.outputSocket = output;
    this.errorSocket = mergeStderr ? undefined : error;
    this.stdin = new Writable({
      write(chunk: Buffer, _encoding, done) { input.write(chunk, done); },
      final(done) { input.end(() => { input.destroy(); done(); }); },
      destroy(cause, done) { input.destroy(); done(cause); },
    });
    input.on('error', (cause) => { this.stdin.destroy(cause); });
    this.stdout = new BufferedReadable(output);
    this.stderr = mergeStderr ? this.stdout : new BufferedReadable(error);
    if (mergeStderr) error.destroy();
    control.setEncoding('utf8');
    control.on('data', (chunk: string) => {
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        this.receive(line);
      }
    });
    control.on('error', (error) => {
      this.markControlClosed();
      this.fail(error, false);
      if (this.releaseConfirmed || this.awaitingReleaseProof()) return;
      this.settlePendingControlLoss(error);
    });
    control.on('close', () => {
      this.markControlClosed();
      if (this.disposed || this.releaseConfirmed || this.awaitingReleaseProof()) return;
      const error = new Error('Windows process helper control channel closed.');
      this.fail(error, false);
      this.settlePendingControlLoss(error);
    });
    child.on('error', (error) => { this.fail(error); });
    child.on('exit', (code, signal) => {
      this.helperGone = true;
      this.helperExitCode = signal === null ? code : null;
      this.helperExited.resolve();
      if (code === 0 && this.releaseExitCapable && this.releaseAttempted && signal === null) this.releaseConfirmed = true;
      if (this.disposed) return;
      if (this.releaseConfirmed && this.pendingCommand === 'release' && this.response !== undefined) {
        this.response.resolve('released');
        return;
      }
      const recovered = this.pendingCommand === undefined ? undefined : this.responseAfterControlLoss(this.pendingCommand);
      if (recovered !== undefined) this.response?.resolve(recovered);
      const pendingError = this.pendingCommand === 'release' ? this.releaseWriteError : undefined;
      this.fail(pendingError ?? new Error(`Windows process helper exited unexpectedly (code ${String(code)}, signal ${String(signal)}).`), recovered === undefined && pendingError === undefined);
      if (pendingError !== undefined && recovered === undefined) this.response?.reject(this.closedControlError(pendingError));
    });
  }

  get pid(): number { return this.rootPid; }
  get exitCode(): number | null { return this.code; }

  async initialize(signal?: AbortSignal, timeoutMs = HELPER_INIT_TIMEOUT_MS): Promise<void> {
    signal?.throwIfAborted();
    this.rootPid = await new Promise<number>((resolveReady, rejectReady) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectReady(signal?.reason ?? new Error('Windows process launch aborted.'));
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectReady(new Error(`Windows process helper initialization timed out after ${String(timeoutMs)}ms.`));
        }, timeoutMs);
        timer.unref?.();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.ready.promise.then(
        (pid) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolveReady(pid);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectReady(error);
        },
      );
    });
    if (this.rootPid > 0) {
      try {
        setPriority(this.rootPid, osConstants.priority.PRIORITY_NORMAL);
      } catch {
      }
    }
  }

  wait(): Promise<number> { return this.exited.promise; }

  kill(): Promise<void> {
    if (this.killPromise !== undefined) return this.killPromise;
    this.cleanupFailure = undefined;
    this.killPromise = this.terminate();
    void this.killPromise.catch((error: unknown) => { this.cleanupFailure = error; this.killPromise = undefined; });
    return this.killPromise;
  }

  private async terminate(): Promise<void> {
    if (this.releaseSettled()) {
      await this.withDeadline(this.helperExited.promise, 'deadline');
      return;
    }
    if (this.disposed) throw this.killError('control', 'Windows process ownership has already been released.');
    const response = await this.request('kill');
    if (response === 'active:0') {
      this.killConfirmed = true;
      return;
    }
    if (response.startsWith('active:')) {
      throw this.killError('verify', 'Windows process tree still has active processes.', {
        remainingProcessCount: Number(response.slice(7)),
      });
    }
    throw this.decodeError(response);
  }

  private releaseSettled(): boolean {
    return this.disposed && (this.ownerLifetime || this.killConfirmed);
  }

  onRelease(listener: () => void): void { this.releaseListener = listener; }

  dispose(): Promise<void> {
    if (this.disposePromise === undefined) {
      this.disposePromise = this.finishProcess();
      void this.disposePromise.catch(() => { this.disposePromise = undefined; });
    }
    return this.disposePromise;
  }

  shutdownOwner(): Promise<void> {
    if (this.ownerShutdownPromise === undefined) {
      this.ownerShutdownPromise = (async () => {
        await this.disposePromise;
        if (!this.disposed) await this.kill();
        await this.releaseOwnership();
      })();
      void this.ownerShutdownPromise.catch(() => { this.ownerShutdownPromise = undefined; });
    }
    return this.ownerShutdownPromise;
  }

  private async finishProcess(): Promise<void> {
    if (this.disposed) return this.releaseOwnership();
    await this.killPromise;
    if (this.cleanupFailure !== undefined) throw this.cleanupFailure instanceof Error ? this.cleanupFailure : new Error('Windows process cleanup failed', { cause: this.cleanupFailure });
    if (this.ownerLifetime && this.killPromise === undefined && !this.retainedEmpty) {
      const response = await this.request('retain');
      if (!/^active:\d+$/.test(response)) throw this.decodeError(response);
      this.retainedEmpty = response === 'active:0';
      if (!this.retainedEmpty) {
        this.closeStreams();
        return;
      }
    }
    await this.releaseOwnership();
  }

  private closeStreams(): void {
    this.stdin.destroy();
    this.stdout.destroy();
    if (this.stderr !== this.stdout) this.stderr.destroy();
  }

  private async releaseOwnership(): Promise<void> {
    if (!this.disposed) {
      await this.killPromise;
      if (this.cleanupFailure !== undefined) throw this.cleanupFailure instanceof Error ? this.cleanupFailure : new Error('Windows process cleanup failed', { cause: this.cleanupFailure });
      if (!this.releaseConfirmed && (!this.helperGone || this.releaseAttempted)) {
        const response = await this.request('release');
        if (response !== 'released' && response !== 'terminated') throw this.decodeError(response);
      }
      if (this.killPromise === undefined && (this.retainedEmpty || !this.ownerLifetime)) {
        await this.drainStreamsBeforeClose();
      }
      this.disposed = true;
      this.control.destroy();
      this.closeStreams();
    }
    await this.withDeadline(this.helperExited.promise, 'deadline');
    this.releaseListener?.();
  }

  private async drainStreamsBeforeClose(): Promise<void> {
    const sockets = this.errorSocket === undefined ? [this.outputSocket] : [this.outputSocket, this.errorSocket];
    await Promise.all(sockets.map((socket) => waitSocketEndWithIdleGrace(socket)));
  }

  private async request(command: 'kill' | 'release' | 'retain'): Promise<string> {
    if (this.response !== undefined) throw this.killError('control', 'Windows process ownership operation is already in progress. Retry TaskStop.');
    if (this.helperGone || this.controlClosed || this.control.destroyed || this.control.writable === false) {
      this.markControlClosed();
      if (!this.helperGone && !this.releaseAttempted) {
        try {
          await this.withDeadline(this.helperExited.promise, 'control');
        } catch (error) {
          throw this.closedControlError(error);
        }
      }
      const recovered = this.responseAfterControlLoss(command);
      if (recovered !== undefined) return recovered;
      if (command === 'release' && this.helperGone && !this.releaseAttempted) return 'terminated';
      throw this.closedControlError();
    }
    const response = deferred<string>();
    this.response = response;
    this.pendingCommand = command;
    if (command === 'release') this.releaseAttempted = true;
    try {
      this.control.write(`${command}\n`, (error) => {
        if (!error) return;
        this.markControlClosed();
        if (this.awaitingReleaseProof()) {
          if (command === 'release') this.releaseWriteError = error;
          return;
        }
        this.settlePendingControlLoss(error);
      });
    } catch (error) {
      this.markControlClosed();
      const recovered = this.responseAfterControlLoss(command);
      this.pendingCommand = undefined;
      this.response = undefined;
      if (recovered !== undefined) return recovered;
      const message = error instanceof Error ? error.message : String(error);
      throw this.killError('control', message, { controlClosed: true }, error);
    }
    try {
      return await this.withDeadline(response.promise, 'deadline');
    } finally {
      if (this.response === response) this.response = undefined;
      if (this.pendingCommand === command) this.pendingCommand = undefined;
    }
  }

  private markControlClosed(): void {
    this.controlClosed = true;
  }

  private closedControlError(cause?: unknown): HostProcessError {
    const message = cause instanceof Error ? cause.message : 'Windows process helper control channel is closed.';
    return this.killError('control', message, { controlClosed: true }, cause);
  }

  private awaitingReleaseProof(): boolean {
    return (
      (this.pendingCommand === 'release' && this.releaseExitCapable && !this.releaseConfirmed && !this.helperGone) ||
      (this.pendingCommand !== undefined && !this.releaseAttempted && !this.helperGone)
    );
  }

  private responseAfterControlLoss(command: 'kill' | 'release' | 'retain'): string | undefined {
    if (!this.helperGone || this.releaseConfirmed) return undefined;
    if (this.releaseAttempted) {
      if (!this.closedUnreleasedJob()) return undefined;
      return command === 'release' ? 'terminated' : 'active:0';
    }
    return command === 'release' ? undefined : 'active:0';
  }

  private closedUnreleasedJob(): boolean {
    return this.releaseExitCapable && this.helperExitCode === UNRELEASED_EXIT_CODE;
  }

  private settlePendingControlLoss(error: Error): void {
    const response = this.response;
    const command = this.pendingCommand;
    if (response === undefined || command === undefined) return;
    const recovered = this.responseAfterControlLoss(command);
    if (recovered !== undefined) response.resolve(recovered);
    else response.reject(this.closedControlError(error));
  }

  private receive(line: string): void {
    if (line.startsWith('ready:')) {
      const fields = line.split(':');
      this.releaseExitCapable = fields.includes(RELEASE_EXIT_CAPABILITY);
      if (this.ownerLifetime && fields[2] !== 'owner-v1') {
        this.ready.reject(new Error('Windows process helper does not support owner lifetime. Rebuild or reinstall Kiki with its matching native assets.'));
      } else this.ready.resolve(Number(fields[1]));
    } else if (line.startsWith('exit:')) {
      this.code = Number(line.slice(5));
      this.exited.resolve(this.code);
    } else if (line === 'empty' && this.ownerLifetime) {
      const afterKill = this.killPromise ?? Promise.resolve();
      void afterKill.then(() => this.shutdownOwner()).catch((error: unknown) => { this.cleanupFailure = error; });
    } else if (line.startsWith('error:watch:')) {
      this.cleanupFailure = this.decodeError(line);
    } else if (line.startsWith('error:launch:')) {
      const error = this.decodeError(line);
      this.ready.reject(error);
      this.exited.reject(error);
    } else this.response?.resolve(line);
  }

  private fail(error: Error, rejectResponse = true): void {
    this.ready.reject(error);
    this.exited.reject(this.killError('control', error.message, {}, error));
    if (rejectResponse) this.response?.reject(this.killError('control', error.message, {}, error));
  }

  private decodeError(line: string): HostProcessError {
    const [, phase, nativeCode, encoded] = line.split(':');
    const message = encoded ? Buffer.from(encoded, 'base64').toString('utf8') : 'Invalid Windows process helper response.';
    return this.killError(phase ?? 'control', message, { win32Error: Number(nativeCode ?? 0) });
  }

  private killError(phase: string, message: string, details: Record<string, unknown> = {}, cause?: unknown): HostProcessError {
    return new HostProcessError(HostProcessErrorCode.KillFailed, message, {
      details: { cleanupComplete: false, phase, pid: this.pid, ...details }, cause,
    });
  }

  private async withDeadline<T>(promise: Promise<T>, phase: string, timeoutMs = CONTROL_TIMEOUT_MS): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_done, fail) => {
          timeout = setTimeout(() => { fail(this.killError(phase, 'Windows process helper did not confirm cleanup before its deadline.')); }, timeoutMs);
        }),
      ]);
    } finally { clearTimeout(timeout); }
  }
}

async function launchWindowsProcessTreeOnce(
  helper: string,
  encoded: readonly string[],
  options: SpawnOptions,
  mergeStderr: boolean,
  ownerLifetime: boolean,
): Promise<WindowsProcessTree> {
  const signal = options.signal ?? undefined;
  signal?.throwIfAborted();
  const name = `kiki-owned-${randomUUID()}`;
  const child = spawn(helper, [name], { ...options, signal: undefined, stdio: 'ignore', shell: false, windowsHide: true });
  if (child.pid !== undefined) {
    try {
      setPriority(child.pid, osConstants.priority.PRIORITY_ABOVE_NORMAL);
    } catch {
    }
  }
  let processTree: WindowsProcessTree | undefined;
  const sockets: Socket[] = [];
  const spawnError = deferred<never>();
  const onError = (error: Error): void => { spawnError.reject(error); };
  child.on('error', onError);
  try {
    if (child.pid === undefined) await spawnError.promise;
    const control = await Promise.race([
      connectWindowsHelperPipe(name, child, HELPER_CONNECT_TIMEOUT_MS, undefined, signal),
      spawnError.promise,
    ]);
    sockets.push(control);
    const [input, output, error] = await Promise.all(['in', 'out', 'err'].map(async (suffix) => {
      const socket = await connectWindowsHelperPipe(`${name}-${suffix}`, child, HELPER_CONNECT_TIMEOUT_MS, undefined, signal);
      sockets.push(socket);
      return socket;
    }));
    processTree = new WindowsProcessTree(child, control, input!, output!, error!, mergeStderr, ownerLifetime);
    const launch = [...encoded, mergeStderr ? 'merge' : 'separate'];
    if (ownerLifetime) launch.push('owner-v1');
    control.write(`${launch.join(':')}\n`);
    await processTree.initialize(signal, HELPER_INIT_TIMEOUT_MS);
    return processTree;
  } catch (error) {
    if (child.pid !== undefined) child.kill();
    for (const socket of sockets) socket.destroy();
    if (processTree !== undefined) {
      try { await processTree.dispose(); } catch { }
    }
    throw error;
  } finally { child.off('error', onError); }
}

async function workingDirectoryErrno(cwd: string): Promise<'ENOENT' | 'ENOTDIR' | undefined> {
  try {
    return (await stat(cwd)).isDirectory() ? undefined : 'ENOTDIR';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? code : undefined;
  }
}

export async function spawnWindowsProcessTree(command: string, args: readonly string[], options: SpawnOptions, mergeStderr: boolean, ownerLifetime = false): Promise<WindowsProcessTree> {
  const helper = process.env['KIKI_WINDOWS_PROCESS_HELPER'] ?? [
    './windows-process-helper.exe',
    './native/windows-process-helper.exe',
    '../../../../dist/windows-process-helper.exe',
  ].map((path) => fileURLToPath(new URL(path, import.meta.url))).find(existsSync);
  if (!helper) {
    throw new HostProcessError(HostProcessErrorCode.SpawnFailed, 'Windows Bash process helper is missing. Rebuild or reinstall Kiki with its native assets.', {
      details: { command, phase: 'helper', helperMissing: true },
    });
  }
  const commandLine = [quoteWindowsArgument(command), ...args.map((arg) => options.windowsVerbatimArguments ? arg : quoteWindowsArgument(arg))].join(' ');
  const cwd = resolve(options.cwd?.toString() ?? process.cwd());
  const encoded = [command, commandLine, cwd].map((value) => Buffer.from(value).toString('base64'));
  try {
    return await launchWindowsProcessTreeOnce(helper, encoded, options, mergeStderr, ownerLifetime);
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      const errno = await workingDirectoryErrno(cwd);
      if (errno !== undefined) {
        const reason = errno === 'ENOENT' ? 'working directory does not exist' : 'working directory is not a directory';
        throw new HostProcessError(HostProcessErrorCode.SpawnFailed, `Failed to spawn "${command}": ${reason}: ${cwd}`, {
          details: { command, cwd, errno, phase: 'cwd' }, cause: error,
        });
      }
    }
    throw new HostProcessError(HostProcessErrorCode.SpawnFailed, `Failed to start Windows Bash process helper: ${error instanceof Error ? error.message : String(error)}`, {
      details: { command, helper, phase: 'launch' }, cause: error,
    });
  }
}

function waitSocketEndWithIdleGrace(socket: Socket): Promise<void> {
  if (socket.readableEnded || socket.destroyed) {
    return Promise.resolve();
  }
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let settled = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    socket.off('data', onData);
    socket.off('end', finish);
    socket.off('close', finish);
    socket.off('error', finish);
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
    resolveDone();
  };
  const resetIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(finish, STREAM_EOF_IDLE_MS);
    idleTimer.unref?.();
  };
  const onData = (): void => {
    resetIdle();
  };
  socket.on('data', onData);
  socket.once('end', finish);
  socket.once('close', finish);
  socket.once('error', finish);
  resetIdle();
  maxTimer = setTimeout(finish, STREAM_EOF_MAX_MS);
  maxTimer.unref?.();
  return donePromise;
}
