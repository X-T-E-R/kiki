export const HISTORY_NAV_ADAPTIVE_MIN_REMAINING_MS = 1;
export const HISTORY_NAV_ADAPTIVE_BUDGET_FACTOR = 0.8;

export interface EffectiveHistoryScanLimits {
  readonly maxBytes: number;
  readonly maxRecords: number;
}

export function computeAdaptiveNextBytes(
  previousBytes: number,
  throughputBytesPerMs: number,
  remainingMs: number,
  ceiling: number,
): number {
  if (remainingMs <= HISTORY_NAV_ADAPTIVE_MIN_REMAINING_MS || ceiling <= 0) return 0;
  const affordable = Math.floor(throughputBytesPerMs * remainingMs * HISTORY_NAV_ADAPTIVE_BUDGET_FACTOR);
  const next = Math.min(previousBytes * 2, affordable, ceiling);
  return Number.isFinite(next) && next > 0 ? Math.max(1, Math.floor(next)) : 0;
}

export function yieldAdaptiveSlice(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve); });
}

export function effectiveScanLimit(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

export function effectiveScanLimits(input: {
  readonly maxBytes: number;
  readonly maxRecords: number;
  readonly maxAdaptiveBytes: number;
  readonly adaptive: boolean;
}): EffectiveHistoryScanLimits {
  const effectiveBytes = input.adaptive
    ? input.maxAdaptiveBytes === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Math.max(input.maxBytes, input.maxAdaptiveBytes)
    : input.maxBytes;
  return {
    maxBytes: effectiveScanLimit(effectiveBytes),
    maxRecords: effectiveScanLimit(input.maxRecords),
  };
}
