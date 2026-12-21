import { getHeapStatistics } from 'node:v8';
import { z } from 'zod';

import { envBindings, stripEnvBoundFields, type EnvBindings } from '#/app/config/config';
import { registerConfigSection } from '#/app/config/configSectionContributions';
import { isSharedPointerCage, RESOURCE_DEFAULTS } from '#/_base/node/resourceDefaults';
import { SESSION_RESTORE_TIMEOUT_ENV, SESSION_RESTORE_TIMEOUT_MS } from '#/session/agentLifecycle/restoreTiming';

export const SESSION_RESIDENCY_SECTION = 'sessionResidency';

export const SessionResidencyConfigSchema = z
  .object({
    idleTtlMs: z.number().int().min(0).max(2_147_483_647).optional().meta({ 'x-default-formula': '1800000 ms (300000 ms inside a 4 GiB shared V8 pointer cage)' }),
    maxLiveSessions: z.number().int().min(1).optional().meta({ 'x-default-formula': 'max(12, min(64, floor(totalmem / 512 MiB))), bounded to max(8, min(24, floor(min(totalmem, 4096 MiB) / 128 MiB))) inside a 4 GiB shared V8 pointer cage' }),
    minIdleMs: z.number().int().min(0).max(2_147_483_647).optional(),
    sweepIntervalMs: z.number().int().min(0).max(2_147_483_647).optional(),
    maxConcurrentRestores: z.number().int().min(1).optional().meta({ 'x-default-formula': 'CPU worker default: max(1, min(8, availableParallelism - 1, floor(totalmem / 8 / workerHeap))) (<= 4 inside a 4 GiB shared V8 pointer cage)' }),
    maxQueuedRestores: z.number().int().min(0).optional().meta({ 'x-default-formula': 'max(128, availableParallelism * 16)' }),
    maxResidentHeapBytes: z.number().int().min(0).optional().meta({ 'x-default-formula': 'min(4096 MiB, max(256 MiB, floor(totalmem / 8 / MiB) MiB)), bounded by 60% of the effective V8 heap (<= 1024 MiB and 45% of heap limit inside a 4 GiB shared V8 pointer cage)' }),
    restoreTimeoutMs: z.number().int().min(5_000).max(2_147_483_647).optional(),
  })
  .strict();

export type SessionResidencyConfig = z.infer<typeof SessionResidencyConfigSchema>;

export const DEFAULT_SESSION_RESIDENCY_CONFIG: Required<SessionResidencyConfig> = {
  idleTtlMs: isSharedPointerCage() ? 300_000 : 1_800_000,
  maxLiveSessions: RESOURCE_DEFAULTS.liveSessions,
  minIdleMs: 120_000,
  sweepIntervalMs: 120_000,
  maxConcurrentRestores: RESOURCE_DEFAULTS.cpuWorkers,
  maxQueuedRestores: RESOURCE_DEFAULTS.queuedRestores,
  maxResidentHeapBytes: Math.min(
    RESOURCE_DEFAULTS.residentHeapBytes,
    Math.floor(getHeapStatistics().heap_size_limit * (isSharedPointerCage() ? 0.45 : 0.6)),
  ),
  restoreTimeoutMs: SESSION_RESTORE_TIMEOUT_MS,
};

function parseRestoreTimeoutMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 5_000 && parsed <= 2_147_483_647 ? parsed : undefined;
}

export const sessionResidencyEnvBindings: EnvBindings<SessionResidencyConfig> = envBindings(
  SessionResidencyConfigSchema,
  {
    restoreTimeoutMs: { env: SESSION_RESTORE_TIMEOUT_ENV, parse: parseRestoreTimeoutMs },
  },
);

registerConfigSection(SESSION_RESIDENCY_SECTION, SessionResidencyConfigSchema, {
  defaultValue: DEFAULT_SESSION_RESIDENCY_CONFIG,
  env: sessionResidencyEnvBindings,
  stripEnv: stripEnvBoundFields(sessionResidencyEnvBindings),
});
