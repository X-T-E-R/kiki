import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { HostProcessService } from '@kiki/agent-core-v2/os/backends/node-local/hostProcessService';
import type { IHostProcess, IHostProcessService } from '@kiki/agent-core-v2/os/interface/hostProcess';
import {
  pairCodeCreateOutputSchema,
  type CcpTunnelTransport,
  type ConnectionIdentity,
} from '@kiki/protocol';
import { AdmissionError, sameIdentity } from '../connections/admission';

const REMOTE_POSIX_PATH = 'export PATH=~/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; ';
const CCP_RUNTIME_RE = /^ccp:([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?::(\d{1,5}))?$/;
const CCP_SESSION_ID_RE = /^ssh_[A-Za-z0-9]+$/;
const DEFAULT_TUNNEL_READINESS_TIMEOUT_MS = 30_000;
const DEFAULT_OPEN_TIMEOUT_MS = 45_000;

/** Active managed CCP SSH tunnel process forwarding a local loopback port to a remote Kiki TLS port. */
export interface CcpTunnelProcess {
  readonly endpoint: string;
  readonly signal: AbortSignal;
  close(): Promise<void>;
}

/** Parsed metadata from `ccp runtimes inspect` or `ccp runtimes update`. */
export interface CcpRuntimeInfo {
  readonly state?: string;
  readonly idleTimeoutMinutes?: number;
  readonly expiresAt?: string;
  readonly releaseRequested?: boolean;
}

/** Injectable runner abstraction for `ccp ssh prepare`, `ccp ssh connect --command`, `ccp ssh connect -N -L`, and runtime lifecycle commands. */
export interface CcpTunnelRunner {
  prepare(runtimeId: string, signal: AbortSignal): Promise<string>;
  exec(sessionId: string, script: string, signal: AbortSignal): Promise<string>;
  openTunnel(sessionId: string, localPort: number, remoteTlsPort: number, signal: AbortSignal): Promise<CcpTunnelProcess>;
  inspectRuntime?(runtimeId: string, signal: AbortSignal): Promise<CcpRuntimeInfo | undefined>;
  disableIdleTimeout?(runtimeId: string, signal: AbortSignal): Promise<CcpRuntimeInfo | undefined>;
  close(): Promise<void>;
}

export interface CcpTunnelRecord {
  readonly id: string;
  readonly target: ConnectionIdentity;
  readonly pinnedFingerprint?: string;
  readonly transport: CcpTunnelTransport;
}

export interface CcpTunnelResolved {
  readonly id: string;
  readonly endpoint: string;
  readonly target: ConnectionIdentity;
  readonly pinnedFingerprint?: string;
}

export interface CcpPairingPrepared {
  readonly runtimeId: string;
  readonly remoteTlsPort: number;
  readonly code: string;
  readonly fingerprint?: string;
  readonly tunnel: CcpTunnelProcess;
}

/** Parses a `ccp:<runtimeId>[:<remoteTlsPort>]` target reference. */
export function parseCcpEndpoint(
  raw: string,
): { readonly runtimeId: string; readonly remoteTlsPort?: number } | undefined {
  const match = CCP_RUNTIME_RE.exec(raw.trim());
  if (match === null) return undefined;
  const runtimeId = match[1]!;
  if (match[2] === undefined) return { runtimeId };
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AdmissionError(400, 'invalid_ccp_remote_port');
  }
  return { runtimeId, remoteTlsPort: port };
}

async function allocateLoopbackPort(): Promise<number> {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  if (address === null || typeof address === 'string') {
    reservation.close();
    throw new AdmissionError(502, 'ccp_port_unavailable');
  }
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    reservation.close((error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    });
  });
  return port;
}

async function waitForLoopbackTcp(port: number, signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const connected = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      const done = (ok: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(ok);
      };
      const onAbort = () => { done(false); };
      signal.addEventListener('abort', onAbort, { once: true });
      socket.once('connect', () => {
        signal.removeEventListener('abort', onAbort);
        done(true);
      });
      socket.once('error', () => {
        signal.removeEventListener('abort', onAbort);
        done(false);
      });
    });
    if (connected) return;
    signal.throwIfAborted();
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, 50);
      timer.unref();
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

function parseLoopbackTlsPort(loopbackEndpoint: string | undefined): number {
  if (loopbackEndpoint === undefined || loopbackEndpoint.trim() === '') {
    throw new AdmissionError(409, 'ccp_remote_loopback_unavailable');
  }
  let parsed: URL;
  try {
    parsed = new URL(loopbackEndpoint);
  } catch {
    throw new AdmissionError(409, 'ccp_remote_loopback_invalid');
  }
  const port = Number(parsed.port);
  if (parsed.protocol !== 'https:' || parsed.hostname !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AdmissionError(409, 'ccp_remote_loopback_invalid');
  }
  return port;
}

async function stopOwnedProcess(proc: IHostProcess): Promise<void> {
  try {
    await proc.kill();
  } catch {}
  try {
    await Promise.resolve(proc.dispose());
  } catch {}
}

function parseCcpRuntimeInfo(raw: string): CcpRuntimeInfo | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const idleRaw = record['idle_timeout_minutes'];
  const idleTimeoutMinutes =
    typeof idleRaw === 'number' && Number.isFinite(idleRaw) ? idleRaw : undefined;
  return {
    state: typeof record['state'] === 'string' ? record['state'] : undefined,
    idleTimeoutMinutes,
    expiresAt: typeof record['expires_at'] === 'string' ? record['expires_at'] : undefined,
    releaseRequested: record['release_requested'] === true,
  };
}

function terminalRuntimeReason(info: CcpRuntimeInfo | undefined, runtimeId: string): string | undefined {
  if (info === undefined) return undefined;
  const state = info.state?.trim().toUpperCase();
  if (state === 'RELEASED' || state === 'FAILED') {
    return `CCP runtime ${runtimeId} is ${state}`;
  }
  if (info.releaseRequested === true) {
    return `CCP runtime ${runtimeId} is RELEASED`;
  }
  return undefined;
}

function deriveKeepaliveIntervalMs(idleTimeoutMinutes: number | undefined): number | undefined {
  if (idleTimeoutMinutes === undefined || !Number.isFinite(idleTimeoutMinutes) || idleTimeoutMinutes <= 0) {
    return undefined;
  }
  return Math.max(1, Math.floor((idleTimeoutMinutes * 60_000) / 2));
}

function waitStreamSettled(
  stream: NodeJS.ReadableStream & { destroyed?: boolean; readableEnded?: boolean; errored?: Error | null },
): Promise<Error | undefined> {
  if (stream.errored) {
    return Promise.resolve(stream.errored);
  }
  if (stream.destroyed === true || stream.readableEnded === true) {
    return Promise.resolve(undefined);
  }
  return new Promise<Error | undefined>((resolve) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      stream.off('end', onDone);
      stream.off('close', onDone);
      stream.off('error', onError);
      resolve(err);
    };
    const onDone = () => {
      finish(stream.errored ?? undefined);
    };
    const onError = (err: Error) => { finish(err instanceof Error ? err : new Error(String(err))); };
    stream.once('end', onDone);
    stream.once('close', onDone);
    stream.once('error', onError);
  });
}

/** Optional constructor settings for `SystemCcpTunnelRunner`. */
export interface SystemCcpTunnelRunnerOptions {
  readonly readinessTimeoutMs?: number;
}

/** Default OS process runner that invokes `ccp` under `IHostProcessService` owned-tree supervision. */
export class SystemCcpTunnelRunner implements CcpTunnelRunner {
  private readonly procs = new Set<IHostProcess>();
  private readonly readinessTimeoutMs: number;
  private closed = false;

  constructor(
    private readonly host: Pick<IHostProcessService, 'spawn'> = new HostProcessService(),
    options?: SystemCcpTunnelRunnerOptions,
  ) {
    const rawReadiness = options?.readinessTimeoutMs;
    this.readinessTimeoutMs = rawReadiness !== undefined && Number.isFinite(rawReadiness) && rawReadiness > 0
      ? Math.floor(rawReadiness)
      : DEFAULT_TUNNEL_READINESS_TIMEOUT_MS;
  }

  private async spawnCcp(args: readonly string[]): Promise<IHostProcess> {
    if (this.closed) throw new AdmissionError(499, 'ccp_tunnel_owner_closed');
    const bashCcp = process.platform === 'win32';
    let proc: IHostProcess;
    try {
      proc = await this.host.spawn(
        bashCcp ? 'bash.exe' : 'ccp',
        bashCcp ? ['-lc', 'exec ccp "$@"', 'ccp', ...args] : [...args],
        {
          windowsHide: true,
          shell: false,
          ownedProcessTree: true,
          ownedProcessLifetime: 'process',
        },
      );
    } catch {
      throw new AdmissionError(502, 'ccp_process_failed');
    }
    proc.stdin.end();
    this.procs.add(proc);
    void proc.wait().finally(() => { this.procs.delete(proc); }).catch(() => {});
    return proc;
  }

  private async runCommand(args: readonly string[], signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const proc = await this.spawnCcp(args);
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let overflowed = false;
    const onStdout = (chunk: Uint8Array | string) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      bytes += Buffer.byteLength(text);
      if (bytes > 65_536) {
        overflowed = true;
        void stopOwnedProcess(proc);
        return;
      }
      stdout += text;
    };
    const onStderr = (chunk: Uint8Array | string) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      stderr += text;
    };
    proc.stdout.on('data', onStdout);
    proc.stderr.on('data', onStderr);
    const stdoutDone = waitStreamSettled(proc.stdout);
    const stderrDone = waitStreamSettled(proc.stderr);

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      void stopOwnedProcess(proc);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    try {
      const waitResult = proc.wait();
      const [code, stdoutErr, stderrErr] = await Promise.all([waitResult, stdoutDone, stderrDone]);
      if (aborted || signal.aborted) {
        throw new AdmissionError(499, 'ccp_operation_cancelled');
      }
      if (overflowed) {
        throw new AdmissionError(502, 'ccp_command_output_too_large');
      }
      const streamError = stdoutErr ?? stderrErr;
      if (streamError !== undefined) {
        throw new AdmissionError(502, `ccp_stream_error:${streamError.message}`);
      }
      if (code !== 0) {
        throw new AdmissionError(502, `ccp_command_failed:${code}:${stderr.trim()}`);
      }
      return stdout;
    } finally {
      signal.removeEventListener('abort', onAbort);
      proc.stdout.off('data', onStdout);
      proc.stderr.off('data', onStderr);
      await stopOwnedProcess(proc);
    }
  }

  async prepare(runtimeId: string, signal: AbortSignal): Promise<string> {
    const raw = await this.runCommand(['ssh', 'prepare', runtimeId], signal);
    let parsed: { id?: unknown };
    try {
      parsed = JSON.parse(raw) as { id?: unknown };
    } catch {
      throw new AdmissionError(502, 'ccp_prepare_invalid_json');
    }
    if (typeof parsed.id !== 'string' || !CCP_SESSION_ID_RE.test(parsed.id)) {
      throw new AdmissionError(502, 'ccp_prepare_missing_session_id');
    }
    return parsed.id;
  }

  async inspectRuntime(runtimeId: string, signal: AbortSignal): Promise<CcpRuntimeInfo | undefined> {
    const raw = await this.runCommand(['runtimes', 'inspect', runtimeId], signal);
    return parseCcpRuntimeInfo(raw);
  }

  async disableIdleTimeout(runtimeId: string, signal: AbortSignal): Promise<CcpRuntimeInfo | undefined> {
    const raw = await this.runCommand(['runtimes', 'update', runtimeId, '--idle-timeout', '0'], signal);
    return parseCcpRuntimeInfo(raw);
  }

  async exec(sessionId: string, script: string, signal: AbortSignal): Promise<string> {
    return this.runCommand(['ssh', 'connect', sessionId, '--command', script], signal);
  }

  async openTunnel(
    sessionId: string,
    localPort: number,
    remoteTlsPort: number,
    parent: AbortSignal,
  ): Promise<CcpTunnelProcess> {
    parent.throwIfAborted();
    const proc = await this.spawnCcp([
      'ssh',
      'connect',
      sessionId,
      '-N',
      '-L',
      `127.0.0.1:${localPort}:127.0.0.1:${remoteTlsPort}`,
    ]);
    proc.stdout.resume();
    proc.stderr.resume();
    const lifetime = new AbortController();
    let closingPromise: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closingPromise ??= (async () => {
        lifetime.abort(new AdmissionError(499, 'ccp_tunnel_closed'));
        parent.removeEventListener('abort', onParentAbort);
        await stopOwnedProcess(proc);
      })();
      return closingPromise;
    };
    const onParentAbort = () => { void close(); };
    parent.addEventListener('abort', onParentAbort, { once: true });
    if (parent.aborted) onParentAbort();

    void proc.wait().then(
      (code) => {
        lifetime.abort(new AdmissionError(502, `ccp_tunnel_exited_${code}`));
        parent.removeEventListener('abort', onParentAbort);
        void stopOwnedProcess(proc);
      },
      () => {
        lifetime.abort(new AdmissionError(502, 'ccp_process_failed'));
        parent.removeEventListener('abort', onParentAbort);
        void stopOwnedProcess(proc);
      },
    );

    const readinessTimeout = new AbortController();
    const readinessTimer = setTimeout(() => {
      readinessTimeout.abort(new AdmissionError(504, 'ccp_tunnel_readiness_timeout'));
    }, this.readinessTimeoutMs);
    readinessTimer.unref();

    try {
      await waitForLoopbackTcp(localPort, AbortSignal.any([parent, lifetime.signal, readinessTimeout.signal]));
      return { endpoint: `https://127.0.0.1:${localPort}`, signal: lifetime.signal, close };
    } catch (error) {
      await close();
      throw error;
    } finally {
      clearTimeout(readinessTimer);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.procs].map((proc) => stopOwnedProcess(proc)));
  }
}

/** Interval scheduler abstraction used by `CcpTunnelConnector` keepalives (injectable for deterministic tests). */
export interface CcpKeepaliveScheduler {
  setInterval(fn: () => void, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

/** Optional constructor dependencies for `CcpTunnelConnector`. */
export interface CcpTunnelConnectorOptions {
  readonly logger?: { warn(obj: Record<string, unknown>, msg: string): void };
  readonly scheduler?: CcpKeepaliveScheduler;
  readonly openTimeoutMs?: number;
}

interface CcpSlot {
  record: CcpTunnelRecord;
  lifetime: AbortController;
  pending?: Promise<CcpTunnelResolved>;
  tunnel?: CcpTunnelProcess;
  idleTimeoutDisabledAttempted?: boolean;
  keepaliveTimer?: unknown;
  keepaliveIntervalMs?: number;
  terminalError?: string;
}

const DEFAULT_KEEPALIVE_SCHEDULER: CcpKeepaliveScheduler = {
  setInterval: (fn, intervalMs) => {
    const timer = setInterval(fn, intervalMs);
    timer.unref();
    return timer;
  },
  clearInterval: (handle) => {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

/** Manages auto-reconnecting CCP SSH tunnels with fresh `ccp ssh prepare` tickets on connect and after tunnel exit. */
export class CcpTunnelConnector {
  private readonly slots = new Map<string, CcpSlot>();
  private readonly lifetime = new AbortController();
  private readonly runner: CcpTunnelRunner;
  private readonly logger?: { warn(obj: Record<string, unknown>, msg: string): void };
  private readonly scheduler: CcpKeepaliveScheduler;
  private readonly openTimeoutMs: number;
  private onTunnelDropped?: (connectionId: string, endpoint: string) => void;

  constructor(
    runner: CcpTunnelRunner = new SystemCcpTunnelRunner(),
    options?: CcpTunnelConnectorOptions,
  ) {
    this.runner = runner;
    this.logger = options?.logger;
    this.scheduler = options?.scheduler ?? DEFAULT_KEEPALIVE_SCHEDULER;
    const rawOpenTimeout = options?.openTimeoutMs;
    this.openTimeoutMs = rawOpenTimeout !== undefined && Number.isFinite(rawOpenTimeout) && rawOpenTimeout > 0
      ? Math.floor(rawOpenTimeout)
      : DEFAULT_OPEN_TIMEOUT_MS;
  }

  setOnTunnelDropped(listener: (connectionId: string, endpoint: string) => void): void {
    this.onTunnelDropped = listener;
  }

  async preparePairing(input: {
    readonly runtimeId: string;
    readonly remoteTlsPort?: number;
    readonly code?: string;
    readonly trusted?: boolean;
    readonly fingerprint?: string;
    readonly signal?: AbortSignal;
  }): Promise<CcpPairingPrepared> {
    const signal = input.signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([this.lifetime.signal, input.signal]);
    signal.throwIfAborted();
    const sessionId = await this.runner.prepare(input.runtimeId, signal);
    let code = input.code;
    let remoteTlsPort = input.remoteTlsPort;
    let fingerprint = input.fingerprint;

    if (code === undefined) {
      const pairCmd = input.trusted === true
        ? `${REMOTE_POSIX_PATH}exec kiki pair --trusted --json`
        : `${REMOTE_POSIX_PATH}exec kiki pair --json`;
      const raw = await this.runner.exec(sessionId, pairCmd, signal);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch {
        throw new AdmissionError(502, 'ccp_remote_pair_invalid_json');
      }
      const created = pairCodeCreateOutputSchema.parse(parsedJson);
      code = created.code;
      remoteTlsPort = remoteTlsPort ?? parseLoopbackTlsPort(created.loopbackEndpoint);
      fingerprint = fingerprint ?? created.tlsFingerprint;
    } else if (remoteTlsPort === undefined) {
      const statusCmd = `${REMOTE_POSIX_PATH}exec kiki connections status`;
      const raw = await this.runner.exec(sessionId, statusCmd, signal);
      let parsedStatus: { inbound?: { loopbackEndpoint?: string } };
      try {
        parsedStatus = JSON.parse(raw) as { inbound?: { loopbackEndpoint?: string } };
      } catch {
        throw new AdmissionError(502, 'ccp_remote_status_invalid_json');
      }
      remoteTlsPort = parseLoopbackTlsPort(parsedStatus.inbound?.loopbackEndpoint);
    }

    const localPort = await allocateLoopbackPort();
    const tunnel = await this.runner.openTunnel(sessionId, localPort, remoteTlsPort, signal);
    return { runtimeId: input.runtimeId, remoteTlsPort, code, fingerprint, tunnel };
  }

  adoptTunnel(record: CcpTunnelRecord, tunnel: CcpTunnelProcess): void {
    if (this.lifetime.signal.aborted || tunnel.signal.aborted) {
      void tunnel.close().catch(() => {});
      return;
    }
    this.stop(record.id);
    const slot: CcpSlot = {
      record: { ...record, target: { ...record.target }, transport: { ...record.transport } },
      lifetime: new AbortController(),
      tunnel,
    };
    this.slots.set(record.id, slot);
    this.watchTunnelDrop(record.id, slot, tunnel);
    const openSignal = AbortSignal.any([this.lifetime.signal, slot.lifetime.signal, tunnel.signal]);
    void this.applyRuntimeLifecycle(record.id, slot, openSignal).catch(() => {});
  }

  async acquire(record: CcpTunnelRecord, signal: AbortSignal): Promise<CcpTunnelResolved> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    let slot = this.slots.get(record.id);
    if (
      slot !== undefined &&
      (!sameIdentity(slot.record.target, record.target) ||
        slot.record.transport.runtimeId !== record.transport.runtimeId ||
        slot.record.transport.remoteTlsPort !== record.transport.remoteTlsPort)
    ) {
      this.stop(record.id);
      slot = undefined;
    }
    if (slot === undefined) {
      slot = {
        record: { ...record, target: { ...record.target }, transport: { ...record.transport } },
        lifetime: new AbortController(),
      };
      this.slots.set(record.id, slot);
    }
    const current = slot;
    if (current.terminalError !== undefined) {
      throw new AdmissionError(410, current.terminalError);
    }
    if (current.tunnel !== undefined) {
      if (!current.tunnel.signal.aborted) {
        return {
          id: record.id,
          endpoint: current.tunnel.endpoint,
          target: { ...record.target },
          pinnedFingerprint: record.pinnedFingerprint,
        };
      }
      current.tunnel = undefined;
    }
    if (current.pending === undefined) {
      const tunnelLifetimeSignal = AbortSignal.any([this.lifetime.signal, current.lifetime.signal]);
      const openController = new AbortController();
      const openTimer = setTimeout(() => {
        openController.abort(new AdmissionError(504, 'ccp_tunnel_open_timeout'));
      }, this.openTimeoutMs);
      openTimer.unref();
      const setupSignal = AbortSignal.any([tunnelLifetimeSignal, openController.signal]);
      const openProcessController = new AbortController();
      let opened = false;
      const onLifetimeAbort = () => openProcessController.abort(tunnelLifetimeSignal.reason);
      const onOpenTimeout = () => {
        if (!opened) openProcessController.abort(openController.signal.reason);
      };
      tunnelLifetimeSignal.addEventListener('abort', onLifetimeAbort, { once: true });
      openController.signal.addEventListener('abort', onOpenTimeout, { once: true });
      if (tunnelLifetimeSignal.aborted) onLifetimeAbort();
      if (openController.signal.aborted) onOpenTimeout();

      const pending = (async () => {
        const runtimeInfo = await this.checkAndConfigureRuntime(current, setupSignal);
        const sessionId = await this.runner.prepare(record.transport.runtimeId, setupSignal);
        const localPort = await allocateLoopbackPort();
        const openPromise = this.runner.openTunnel(
          sessionId,
          localPort,
          record.transport.remoteTlsPort,
          openProcessController.signal,
        );
        void openPromise.then(
          (lateTunnel) => {
            if (!opened && (setupSignal.aborted || this.slots.get(record.id) !== current)) {
              void lateTunnel.close().catch(() => {});
            }
          },
          () => {},
        );
        const tunnel = await raceAbort(openPromise, setupSignal);
        if (this.slots.get(record.id) !== current || tunnelLifetimeSignal.aborted || openController.signal.aborted) {
          await tunnel.close().catch(() => {});
          throw openController.signal.aborted
            ? openController.signal.reason
            : new AdmissionError(499, 'ccp_tunnel_cancelled');
        }
        opened = true;
        clearTimeout(openTimer);
        openController.signal.removeEventListener('abort', onOpenTimeout);
        tunnel.signal.addEventListener(
          'abort',
          () => {
            tunnelLifetimeSignal.removeEventListener('abort', onLifetimeAbort);
          },
          { once: true },
        );
        current.tunnel = tunnel;
        this.watchTunnelDrop(record.id, current, tunnel);
        this.scheduleKeepalive(record.id, current, runtimeInfo?.idleTimeoutMinutes);
        return {
          id: record.id,
          endpoint: tunnel.endpoint,
          target: { ...record.target },
          pinnedFingerprint: record.pinnedFingerprint,
        };
      })().finally(() => {
        clearTimeout(openTimer);
        openController.signal.removeEventListener('abort', onOpenTimeout);
        if (!opened) {
          tunnelLifetimeSignal.removeEventListener('abort', onLifetimeAbort);
        }
        if (current.pending === pending) current.pending = undefined;
      });
      current.pending = pending;
      void pending.catch(() => {});
    }
    const resolved = await raceAbort(current.pending, signal);
    signal.throwIfAborted();
    return resolved;
  }

  stop(id: string): void {
    const slot = this.slots.get(id);
    if (slot === undefined) return;
    this.slots.delete(id);
    this.clearKeepalive(slot);
    slot.lifetime.abort();
    const tunnel = slot.tunnel;
    slot.tunnel = undefined;
    if (tunnel !== undefined) void tunnel.close().catch(() => {});
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    const slots = [...this.slots.values()];
    const slotIds = Array.from(this.slots.keys());
    for (const id of slotIds) this.stop(id);
    await Promise.allSettled(
      slots.map(async (slot) => {
        await slot.pending?.catch(() => {});
        await slot.tunnel?.close().catch(() => {});
      }),
    );
    await this.runner.close();
  }

  private async inspectRuntimeSafe(runtimeId: string, signal: AbortSignal): Promise<CcpRuntimeInfo | undefined> {
    if (this.runner.inspectRuntime === undefined) return undefined;
    try {
      return await this.runner.inspectRuntime(runtimeId, signal);
    } catch (error) {
      if (signal.aborted || this.lifetime.signal.aborted) throw error;
      this.logger?.warn({ runtimeId, error: error instanceof Error ? error.message : String(error) }, 'CCP runtime inspect failed');
      return undefined;
    }
  }

  private async checkAndConfigureRuntime(slot: CcpSlot, signal: AbortSignal): Promise<CcpRuntimeInfo | undefined> {
    const runtimeId = slot.record.transport.runtimeId;
    let info = await this.inspectRuntimeSafe(runtimeId, signal);
    const initialTerminal = terminalRuntimeReason(info, runtimeId);
    if (initialTerminal !== undefined) {
      slot.terminalError = initialTerminal;
      this.clearKeepalive(slot);
      throw new AdmissionError(410, initialTerminal);
    }
    if (
      !slot.idleTimeoutDisabledAttempted &&
      info?.idleTimeoutMinutes !== undefined &&
      info.idleTimeoutMinutes > 0 &&
      this.runner.disableIdleTimeout !== undefined
    ) {
      slot.idleTimeoutDisabledAttempted = true;
      try {
        const updated = await this.runner.disableIdleTimeout(runtimeId, signal);
        if (updated !== undefined) {
          info = updated;
        } else {
          info = (await this.inspectRuntimeSafe(runtimeId, signal)) ?? info;
        }
      } catch (error) {
        if (signal.aborted || this.lifetime.signal.aborted) throw error;
        this.logger?.warn({ runtimeId, error: error instanceof Error ? error.message : String(error) }, 'CCP runtime idle-timeout disable failed');
      }
      const postUpdateTerminal = terminalRuntimeReason(info, runtimeId);
      if (postUpdateTerminal !== undefined) {
        slot.terminalError = postUpdateTerminal;
        this.clearKeepalive(slot);
        throw new AdmissionError(410, postUpdateTerminal);
      }
    }
    return info;
  }

  private async applyRuntimeLifecycle(connectionId: string, slot: CcpSlot, signal: AbortSignal): Promise<void> {
    try {
      const info = await this.checkAndConfigureRuntime(slot, signal);
      if (this.slots.get(connectionId) !== slot || signal.aborted) return;
      this.scheduleKeepalive(connectionId, slot, info?.idleTimeoutMinutes);
    } catch (error) {
      if (error instanceof AdmissionError && error.status === 410 && this.slots.get(connectionId) === slot) {
        const activeTunnel = slot.tunnel;
        slot.tunnel = undefined;
        if (activeTunnel !== undefined) void activeTunnel.close().catch(() => {});
        return;
      }
      if (!signal.aborted && !this.lifetime.signal.aborted) {
        this.logger?.warn({ connectionId, runtimeId: slot.record.transport.runtimeId, error: error instanceof Error ? error.message : String(error) }, 'CCP runtime lifecycle check failed');
      }
    }
  }

  private clearKeepalive(slot: CcpSlot): void {
    if (slot.keepaliveTimer !== undefined) {
      this.scheduler.clearInterval(slot.keepaliveTimer);
      slot.keepaliveTimer = undefined;
      slot.keepaliveIntervalMs = undefined;
    }
  }

  private scheduleKeepalive(connectionId: string, slot: CcpSlot, idleTimeoutMinutes: number | undefined): void {
    const intervalMs = deriveKeepaliveIntervalMs(idleTimeoutMinutes);
    if (intervalMs === undefined) {
      this.clearKeepalive(slot);
      return;
    }
    if (slot.keepaliveTimer !== undefined && slot.keepaliveIntervalMs === intervalMs) {
      return;
    }
    this.clearKeepalive(slot);
    let inFlight = false;
    const timer = this.scheduler.setInterval(() => {
      if (inFlight || this.slots.get(connectionId) !== slot || slot.lifetime.signal.aborted || this.lifetime.signal.aborted) {
        return;
      }
      if (slot.tunnel === undefined || slot.tunnel.signal.aborted) {
        this.clearKeepalive(slot);
        return;
      }
      inFlight = true;
      const tickSignal = AbortSignal.any([this.lifetime.signal, slot.lifetime.signal, slot.tunnel.signal]);
      void (async () => {
        const runtimeId = slot.record.transport.runtimeId;
        const inspected = await this.inspectRuntimeSafe(runtimeId, tickSignal);
        const terminal = terminalRuntimeReason(inspected, runtimeId);
        if (terminal !== undefined) {
          slot.terminalError = terminal;
          this.clearKeepalive(slot);
          const activeTunnel = slot.tunnel;
          slot.tunnel = undefined;
          if (activeTunnel !== undefined) {
            await activeTunnel.close().catch(() => {});
            this.onTunnelDropped?.(connectionId, activeTunnel.endpoint);
          }
          return;
        }
        if (inspected?.idleTimeoutMinutes !== undefined) {
          if (inspected.idleTimeoutMinutes <= 0) {
            this.clearKeepalive(slot);
            return;
          }
          const updatedIntervalMs = deriveKeepaliveIntervalMs(inspected.idleTimeoutMinutes);
          if (updatedIntervalMs !== undefined && updatedIntervalMs !== slot.keepaliveIntervalMs) {
            this.scheduleKeepalive(connectionId, slot, inspected.idleTimeoutMinutes);
          }
        }
        try {
          await this.runner.prepare(runtimeId, tickSignal);
        } catch (error) {
          if (!tickSignal.aborted && !this.lifetime.signal.aborted) {
            this.logger?.warn({ connectionId, runtimeId, error: error instanceof Error ? error.message : String(error) }, 'CCP runtime keepalive prepare failed');
          }
        }
      })()
        .catch((error: unknown) => {
          if (!tickSignal.aborted && !this.lifetime.signal.aborted) {
            this.logger?.warn({ connectionId, runtimeId: slot.record.transport.runtimeId, error: error instanceof Error ? error.message : String(error) }, 'CCP runtime keepalive tick failed');
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, intervalMs);
    slot.keepaliveTimer = timer;
    slot.keepaliveIntervalMs = intervalMs;
  }

  private watchTunnelDrop(connectionId: string, slot: CcpSlot, tunnel: CcpTunnelProcess): void {
    tunnel.signal.addEventListener(
      'abort',
      () => {
        if (this.slots.get(connectionId) === slot && slot.tunnel === tunnel) {
          slot.tunnel = undefined;
          this.clearKeepalive(slot);
          this.onTunnelDropped?.(connectionId, tunnel.endpoint);
        }
      },
      { once: true },
    );
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
