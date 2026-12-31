import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { FastifyInstance } from 'fastify';
import type { ILogService } from '@kiki/agent-core-v2/_base/log/log';
import { cacheMemoryPressure } from '@kiki/agent-core-v2/_base/node/resourceDefaults';
import type { IAgentBlobCache } from '@kiki/agent-core-v2/agent/blob/agentBlobService';
import { trimMediaMemo } from '@kiki/agent-core-v2/agent/media/mediaMemo';
import type { IBlobStore } from '@kiki/agent-core-v2/persistence/interface/blobStore';

const RESOLUTION_MS = 20;
const INTERVAL_MS = 30_000;
const P99_WARN_MS = 100;
const MAX_WARN_MS = 500;

export function registerEventLoopDiagnostics(
  app: Pick<FastifyInstance, 'addHook'>,
  logger: Pick<ILogService, 'warn'>,
  caches?: { blobs: IBlobStore; blobCache: IAgentBlobCache },
): void {
  let stop: (() => void) | undefined;
  app.addHook('onReady', async () => {
    const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
    let windowStart = performance.now();
    let utilizationStart = performance.eventLoopUtilization();
    histogram.enable();
    const timer = setInterval(() => {
      const now = performance.now();
      const utilization = performance.eventLoopUtilization();
      const elapsedUtilization = performance.eventLoopUtilization(utilization, utilizationStart);
      if (caches !== undefined && cacheMemoryPressure()) {
        const blobBytes = caches.blobCache.sizeBytes;
        const mediaBytes = trimMediaMemo(caches.blobs);
        caches.blobCache.clear();
        if (blobBytes + mediaBytes > 0) logger.warn('server cache pressure trim', { blobBytes, mediaBytes, rss: process.memoryUsage.rss() });
      }
      const p99Ms = histogram.percentile(99) / 1e6;
      const maxMs = histogram.max / 1e6;
      if (histogram.count > 0 && (p99Ms >= P99_WARN_MS || maxMs >= MAX_WARN_MS)) {
        const memory = process.memoryUsage();
        logger.warn('server event loop delayed', {
          event_type: 'server_event_loop_delay',
          window_ms: Math.round(now - windowStart),
          resolution_ms: RESOLUTION_MS,
          sample_count: histogram.count,
          p50_ms: Math.round(histogram.percentile(50) / 1e6),
          p99_ms: Math.round(p99Ms),
          max_ms: Math.round(maxMs),
          event_loop_utilization: Math.round(elapsedUtilization.utilization * 1000) / 1000,
          rss_mb: Math.round(memory.rss / 1_048_576),
          heap_used_mb: Math.round(memory.heapUsed / 1_048_576),
          heap_total_mb: Math.round(memory.heapTotal / 1_048_576),
          external_mb: Math.round(memory.external / 1_048_576),
        });
      }
      histogram.reset();
      windowStart = now;
      utilizationStart = utilization;
    }, INTERVAL_MS);
    timer.unref();
    stop = () => {
      clearInterval(timer);
      histogram.disable();
    };
  });
  app.addHook('onClose', async () => { stop?.(); });
}
