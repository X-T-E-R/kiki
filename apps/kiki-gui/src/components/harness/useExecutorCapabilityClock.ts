import { useEffect, useState } from 'react';
import { EXECUTOR_CAPABILITY_STALE_AFTER_MS } from '../../lib/executorCapabilities';

/**
 * Returns a timestamp that triggers at most one re-render per snapshot, right
 * when the earliest still-fresh external-executor capability payload crosses
 * `EXECUTOR_CAPABILITY_STALE_AFTER_MS`. Schedules zero timers when all inputs
 * are absent or already stale.
 */
export function useExecutorCapabilityClock(
  ...observedAts: readonly (number | undefined)[]
): number {
  const [, setTick] = useState(0);
  const now = Date.now();
  let nextExpiry = Number.POSITIVE_INFINITY;
  for (const observedAt of observedAts) {
    if (observedAt === undefined || !Number.isFinite(observedAt)) continue;
    const expiry = observedAt + EXECUTOR_CAPABILITY_STALE_AFTER_MS;
    if (expiry > now && expiry < nextExpiry) nextExpiry = expiry;
  }
  const targetExpiry = Number.isFinite(nextExpiry) ? nextExpiry : undefined;
  useEffect(() => {
    if (targetExpiry === undefined) return;
    const delay = Math.max(0, targetExpiry - Date.now());
    const timer = setTimeout(() => { setTick((value) => value + 1); }, delay);
    return () => { clearTimeout(timer); };
  }, [targetExpiry]);
  return now;
}
