import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { installStdioEpipeGuard } from '@kiki/kap-server/stdio-guard';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 5 * 60_000;
const DEFAULT_MEMORY_PRESSURE_COOLDOWN_MS = 5 * 60_000;
const GIB = 1024 * 1024 * 1024;
const WORKER_DIAGNOSTIC_CHANNEL = 'kiki:worker-diagnostic';

interface WorkerDiagnosticMessage {
  readonly kind?: unknown;
  readonly worker?: unknown;
  readonly threadId?: unknown;
  readonly pid?: unknown;
  readonly code?: unknown;
  readonly signal?: unknown;
  readonly errorName?: unknown;
  readonly errorMessage?: unknown;
  readonly stack?: unknown;
}

export interface ServerDiagnosticsOptions {
  readonly memoryPressureCooldownMs?: number;
  readonly getFreeMemBytes?: () => number;
  readonly getTotalMemBytes?: () => number;
  readonly now?: () => number;
}

export function hostMemoryPressureThresholdBytes(totalMemBytes: number): number {
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 0) return 0;
  const tenPercent = Math.floor(totalMemBytes * 0.1);
  return totalMemBytes >= 16 * GIB ? Math.max(4 * GIB, tenPercent) : tenPercent;
}

function summarizeActiveResources(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const resource of process.getActiveResourcesInfo()) {
    counts[resource] = (counts[resource] ?? 0) + 1;
  }
  return counts;
}

function writeDiagnosticStderr(line: string): void {
  try {
    process.stderr.write(line.endsWith('\n') ? line : `${line}\n`);
  } catch {}
}

export interface ServerDiagnosticsHandle {
  record(event: string, details?: Record<string, unknown>): void;
  stopHeartbeat(): void;
  dispose(): void;
}

export function installServerDiagnostics(
  homeDir: string,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  options: ServerDiagnosticsOptions = {},
): ServerDiagnosticsHandle {
  installStdioEpipeGuard();
  const directory = join(homeDir, 'logs');
  const path = join(directory, 'server-runtime.log');
  const getFreeMemBytes = options.getFreeMemBytes ?? freemem;
  const getTotalMemBytes = options.getTotalMemBytes ?? totalmem;
  const now = options.now ?? Date.now;
  const pressureCooldownMs = options.memoryPressureCooldownMs ?? DEFAULT_MEMORY_PRESSURE_COOLDOWN_MS;
  let lastMemoryPressureAt = Number.NEGATIVE_INFINITY;

  const record = (event: string, details?: Record<string, unknown>): void => {
    try {
      mkdirSync(directory, { recursive: true });
      try {
        if (statSync(path).size >= 1024 * 1024) renameSync(path, `${path}.1`);
      } catch {}
      const heap = getHeapStatistics();
      appendFileSync(path, `${JSON.stringify({
        time: new Date(now()).toISOString(),
        pid: process.pid,
        event,
        uptimeSeconds: process.uptime(),
        heapLimitBytes: heap.heap_size_limit,
        osFreeMemBytes: getFreeMemBytes(),
        osTotalMemBytes: getTotalMemBytes(),
        ...process.memoryUsage(),
        ...details,
      })}\n`, { mode: 0o600 });
    } catch (error) {
      writeDiagnosticStderr(`Cannot write server runtime diagnostic: ${String(error)}`);
    }
  };
  const checkHostMemoryPressure = (osFreeMemBytes: number, osTotalMemBytes: number): void => {
    const thresholdBytes = hostMemoryPressureThresholdBytes(osTotalMemBytes);
    if (thresholdBytes <= 0 || osFreeMemBytes >= thresholdBytes) return;
    const currentMs = now();
    if (currentMs - lastMemoryPressureAt < pressureCooldownMs) return;
    lastMemoryPressureAt = currentMs;
    const freePercent = Number(((osFreeMemBytes / osTotalMemBytes) * 100).toFixed(2));
    record('host_memory_pressure', {
      osFreeMemBytes,
      osTotalMemBytes,
      thresholdBytes,
      freePercent,
    });
    const freeMiB = Math.round(osFreeMemBytes / (1024 * 1024));
    const totalMiB = Math.round(osTotalMemBytes / (1024 * 1024));
    const thresholdMiB = Math.round(thresholdBytes / (1024 * 1024));
    writeDiagnosticStderr(
      `[server-diagnostics] host_memory_pressure freeMiB=${freeMiB} totalMiB=${totalMiB} thresholdMiB=${thresholdMiB} freePercent=${freePercent}`,
    );
  };
  try {
    const reports = join(directory, 'reports');
    mkdirSync(reports, { recursive: true });
    process.report.directory = reports;
    process.report.excludeEnv = true;
    Object.assign(process.report, { excludeNetwork: true });
    process.report.reportOnFatalError = true;
    process.report.reportOnUncaughtException = true;
  } catch (error) {
    record('report_setup_failed', { error: String(error) });
  }
  const heartbeat = heartbeatIntervalMs > 0
    ? setInterval(() => {
        const heap = getHeapStatistics();
        const osFreeMemBytes = getFreeMemBytes();
        const osTotalMemBytes = getTotalMemBytes();
        record('heartbeat', {
          osFreeMemBytes,
          osTotalMemBytes,
          mallocedMemory: heap.malloced_memory,
          totalAvailableSize: heap.total_available_size,
          numberOfNativeContexts: heap.number_of_native_contexts,
          activeResourceCounts: summarizeActiveResources(),
        });
        checkHostMemoryPressure(osFreeMemBytes, osTotalMemBytes);
      }, heartbeatIntervalMs)
    : undefined;
  heartbeat?.unref();
  const onWorkerDiagnostic = (message: unknown): void => {
    if (typeof message !== 'object' || message === null) return;
    const payload = message as WorkerDiagnosticMessage;
    const kind = payload.kind === 'error' ? 'worker_error' : payload.kind === 'exit' ? 'worker_exit' : undefined;
    if (kind === undefined) return;
    const worker = typeof payload.worker === 'string' ? payload.worker : 'unknown';
    const code = typeof payload.code === 'number' || payload.code === null ? payload.code : undefined;
    const signal = typeof payload.signal === 'string' || payload.signal === null ? payload.signal : undefined;
    const errorName = typeof payload.errorName === 'string' ? payload.errorName : undefined;
    const errorMessage = typeof payload.errorMessage === 'string' ? payload.errorMessage : undefined;
    record(kind, {
      worker,
      threadId: typeof payload.threadId === 'number' ? payload.threadId : undefined,
      workerPid: typeof payload.pid === 'number' ? payload.pid : undefined,
      code,
      signal,
      errorName,
      errorMessage,
      stack: typeof payload.stack === 'string' ? payload.stack : undefined,
    });
    const detail = kind === 'worker_error'
      ? `${errorName ?? 'Error'}: ${errorMessage ?? ''}`
      : `code=${code === undefined || code === null ? '' : String(code)}${typeof signal === 'string' ? ` signal=${signal}` : ''}`;
    writeDiagnosticStderr(`[server-diagnostics] ${kind} worker=${worker} ${detail}`);
  };
  subscribe(WORKER_DIAGNOSTIC_CHANNEL, onWorkerDiagnostic);
  const onUncaughtException = (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => {
    record('uncaught_exception', {
      origin, name: error.name, message: error.message, stack: error.stack,
    });
  };
  const onBeforeExit = (code: number) => {
    record('before_exit', { code, resources: process.getActiveResourcesInfo() });
  };
  const stopHeartbeat = (): void => {
    if (heartbeat !== undefined) clearInterval(heartbeat);
  };
  const onExit = (code: number) => {
    stopHeartbeat();
    record('exit', { code });
  };
  process.on('uncaughtExceptionMonitor', onUncaughtException);
  process.on('beforeExit', onBeforeExit);
  process.on('exit', onExit);
  const dispose = (): void => {
    stopHeartbeat();
    unsubscribe(WORKER_DIAGNOSTIC_CHANNEL, onWorkerDiagnostic);
    process.off('uncaughtExceptionMonitor', onUncaughtException);
    process.off('beforeExit', onBeforeExit);
    process.off('exit', onExit);
  };
  record('starting', { nodeVersion: process.versions.node });
  return { record, stopHeartbeat, dispose };
}
