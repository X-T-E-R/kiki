import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { installStdioEpipeGuard } from '@kiki/kap-server/stdio-guard';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 5 * 60_000;

function summarizeActiveResources(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const resource of process.getActiveResourcesInfo()) {
    counts[resource] = (counts[resource] ?? 0) + 1;
  }
  return counts;
}

export interface ServerDiagnosticsHandle {
  record(event: string, details?: Record<string, unknown>): void;
  stopHeartbeat(): void;
  dispose(): void;
}

export function installServerDiagnostics(
  homeDir: string,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
): ServerDiagnosticsHandle {
  installStdioEpipeGuard();
  const directory = join(homeDir, 'logs');
  const path = join(directory, 'server-runtime.log');
  const record = (event: string, details?: Record<string, unknown>): void => {
    try {
      mkdirSync(directory, { recursive: true });
      try {
        if (statSync(path).size >= 1024 * 1024) renameSync(path, `${path}.1`);
      } catch {}
      const heap = getHeapStatistics();
      appendFileSync(path, `${JSON.stringify({
        time: new Date().toISOString(),
        pid: process.pid,
        event,
        uptimeSeconds: process.uptime(),
        heapLimitBytes: heap.heap_size_limit,
        ...process.memoryUsage(),
        ...details,
      })}\n`, { mode: 0o600 });
    } catch (error) {
      try {
        process.stderr.write(`Cannot write server runtime diagnostic: ${String(error)}\n`);
      } catch {}
    }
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
        record('heartbeat', {
          mallocedMemory: heap.malloced_memory,
          totalAvailableSize: heap.total_available_size,
          numberOfNativeContexts: heap.number_of_native_contexts,
          activeResourceCounts: summarizeActiveResources(),
        });
      }, heartbeatIntervalMs)
    : undefined;
  heartbeat?.unref();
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
    process.off('uncaughtExceptionMonitor', onUncaughtException);
    process.off('beforeExit', onBeforeExit);
    process.off('exit', onExit);
  };
  record('starting', { nodeVersion: process.versions.node });
  return { record, stopHeartbeat, dispose };
}
