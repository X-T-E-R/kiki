import { availableParallelism, freemem, totalmem } from 'node:os';
import { parseNonNegativeIntEnv } from '#/_base/utils/env';
import { getHeapStatistics } from 'node:v8';
import { isMainThread, type ResourceLimits } from 'node:worker_threads';

export type MobilePlatform = 'android' | 'ios';

export interface ResourceHardware {
  readonly parallelism: number;
  readonly memoryBytes: number;
  readonly platform?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly heapLimitBytes?: number;
  readonly sharedPointerCage?: boolean;
}

const SHARED_POINTER_CAGE_LIMIT_BYTES = 4_450_000_000;
const SHARED_POINTER_CAGE_MEMORY_THRESHOLD_BYTES = 8 * 1024 ** 3;
const SHARED_POINTER_CAGE_BUDGET_MIB = 4096;
const GIB = 1024 ** 3;
export const SHARED_POINTER_CAGE_WORKER_IDLE_MS = 30_000;

export function hostMemoryPressureThresholdBytes(totalMemBytes: number): number {
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 0) return 0;
  const tenPercent = Math.floor(totalMemBytes * 0.1);
  return totalMemBytes >= 16 * GIB ? Math.max(4 * GIB, tenPercent) : tenPercent;
}

export function cacheMemoryPressure(
  rss = process.memoryUsage.rss(), free = freemem(), total = totalmem(), env = process.env,
): boolean {
  const rssBytes = parseNonNegativeIntEnv(env['KIKI_CACHE_RSS_BYTES']) ?? Math.min(3 * GIB, Math.floor(total / 4));
  const minFree = parseNonNegativeIntEnv(env['KIKI_CACHE_MIN_FREE_BYTES']) ?? hostMemoryPressureThresholdBytes(total);
  return (rssBytes > 0 && rss >= rssBytes) || (minFree > 0 && free < minFree);
}

export function isSharedPointerCage(
  hardware?: Pick<ResourceHardware, 'memoryBytes' | 'heapLimitBytes' | 'sharedPointerCage'>,
  versions: Readonly<Record<string, string | undefined>> = process.versions,
): boolean {
  if (hardware?.sharedPointerCage !== undefined) return hardware.sharedPointerCage;
  if (versions['electron'] !== undefined) return true;
  if (
    hardware?.heapLimitBytes !== undefined &&
    hardware.heapLimitBytes <= SHARED_POINTER_CAGE_LIMIT_BYTES &&
    hardware.memoryBytes > SHARED_POINTER_CAGE_MEMORY_THRESHOLD_BYTES
  ) {
    return true;
  }
  return false;
}

export function mobilePlatformOf(
  platform: string = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): MobilePlatform | undefined {
  const configured = env['KIKI_PLATFORM']?.trim().toLowerCase();
  if (configured === 'android' || configured === 'ios') return configured;
  if (platform === 'android' || platform === 'ios') return platform;
  if (env['KIKI_RUNTIME_PROFILE']?.trim().toLowerCase() === 'mobile') return 'android';
  return undefined;
}

export function isMobileRuntimeProfile(
  platform: string = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return mobilePlatformOf(platform, env) !== undefined;
}

function parseMobileMemoryBudgetMb(
  env: Readonly<Record<string, string | undefined>> | undefined,
): number | undefined {
  const raw = env?.['KIKI_MOBILE_MEMORY_BUDGET_MB']?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 64 ? parsed : undefined;
}

export { computeMainHeapMb, parseExplicitMainHeapMb } from '#/_base/node/workerHeapPolicy';

export function resourceDefaults(hardware: ResourceHardware = { parallelism: availableParallelism(), memoryBytes: totalmem() }) {
  const memoryMiB = Math.floor(hardware.memoryBytes / 1024 / 1024);
  const spareCpus = Math.max(1, hardware.parallelism - 1);
  if (isMobileRuntimeProfile(hardware.platform, hardware.env)) {
    const budgetMiB = parseMobileMemoryBudgetMb(hardware.env);
    const effectiveMiB = budgetMiB !== undefined ? Math.min(memoryMiB, budgetMiB) : memoryMiB;
    const workerHeapMb = budgetMiB !== undefined
      ? Math.max(48, Math.min(96, Math.floor(budgetMiB / 4)))
      : 96;
    const searchIndexerSoftMb = budgetMiB !== undefined
      ? Math.max(64, Math.min(160, Math.floor(budgetMiB / 3)))
      : 160;
    const searchIndexerHardMb = budgetMiB !== undefined
      ? Math.max(96, Math.min(256, Math.floor(budgetMiB / 2)))
      : 256;
    const cpuWorkers = Math.max(1, Math.min(2, spareCpus, Math.floor(effectiveMiB / 4 / workerHeapMb)));
    const residentHeapMiB = budgetMiB !== undefined
      ? Math.max(64, Math.floor(budgetMiB / 2))
      : Math.max(256, Math.floor(memoryMiB / 8));
    return {
      workerHeapMb,
      searchIndexerSoftMb,
      searchIndexerHardMb,
      cpuWorkers,
      workerQueue: Math.max(128, hardware.parallelism * 16),
      cpuQueue: Math.max(128, cpuWorkers * 16),
      cpuQueuedBytes: Math.max(32, Math.floor(effectiveMiB / 128)) * 1024 * 1024,
      liveSessions: Math.max(8, Math.floor(effectiveMiB / 128)),
      queuedRestores: Math.max(128, hardware.parallelism * 16),
      residentHeapBytes: residentHeapMiB * 1024 * 1024,
    };
  }
  if (isSharedPointerCage(hardware)) {
    const effectiveMiB = Math.min(memoryMiB, SHARED_POINTER_CAGE_BUDGET_MIB);
    const workerHeapMb = Math.min(256, Math.max(192, Math.floor(effectiveMiB / 16)));
    const cpuWorkers = Math.max(1, Math.min(4, spareCpus, Math.floor(effectiveMiB / 4 / workerHeapMb)));
    const heapCapMiB = hardware.heapLimitBytes !== undefined
      ? Math.floor((hardware.heapLimitBytes * 0.45) / 1024 / 1024)
      : 1024;
    const residentHeapMiB = Math.max(256, Math.min(1024, heapCapMiB, Math.floor(effectiveMiB / 4)));
    return {
      workerHeapMb,
      searchIndexerSoftMb: workerHeapMb * 2 + 256,
      searchIndexerHardMb: workerHeapMb * 3 + 256,
      cpuWorkers,
      workerQueue: Math.max(128, hardware.parallelism * 16),
      cpuQueue: Math.max(128, cpuWorkers * 16),
      cpuQueuedBytes: Math.max(32, Math.floor(effectiveMiB / 128)) * 1024 * 1024,
      liveSessions: Math.max(8, Math.min(24, Math.floor(effectiveMiB / 128))),
      queuedRestores: Math.max(128, hardware.parallelism * 16),
      residentHeapBytes: residentHeapMiB * 1024 * 1024,
    };
  }
  const workerHeapMb = Math.min(768, Math.max(256, Math.floor(memoryMiB / 48)));
  const cpuWorkers = Math.max(1, Math.min(8, spareCpus, Math.floor(memoryMiB / 8 / workerHeapMb)));
  return {
    workerHeapMb,
    searchIndexerSoftMb: Math.min(1536, workerHeapMb * 2 + 256),
    searchIndexerHardMb: Math.min(2304, workerHeapMb * 3 + 256),
    cpuWorkers,
    workerQueue: Math.max(128, hardware.parallelism * 16),
    cpuQueue: Math.max(128, cpuWorkers * 16),
    cpuQueuedBytes: Math.max(64, Math.floor(memoryMiB / 128)) * 1024 * 1024,
    liveSessions: Math.max(12, Math.min(64, Math.floor(memoryMiB / 512))),
    queuedRestores: Math.max(128, hardware.parallelism * 16),
    residentHeapBytes: Math.min(4096, Math.max(256, Math.floor(memoryMiB / 8))) * 1024 * 1024,
  };
}

export const RESOURCE_DEFAULTS = resourceDefaults({
  parallelism: availableParallelism(),
  memoryBytes: totalmem(),
  heapLimitBytes: isMainThread ? getHeapStatistics().heap_size_limit : undefined,
});

export function workerResourceLimits(
  maxOldGenerationSizeMb: number = RESOURCE_DEFAULTS.workerHeapMb,
  defaultYoungGenerationSizeMb?: number,
  sharedCage: boolean = isSharedPointerCage(),
): ResourceLimits {
  const maxYoungGenerationSizeMb = sharedCage ? 16 : defaultYoungGenerationSizeMb;
  if (maxYoungGenerationSizeMb === undefined) return { maxOldGenerationSizeMb };
  return { maxOldGenerationSizeMb, maxYoungGenerationSizeMb };
}
