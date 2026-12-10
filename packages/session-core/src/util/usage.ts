/**
 * Usage formatting helpers shared by the ContextMeter detail card, the
 * transcript turn-tail readout, and the /usage dashboard. The dashboard's
 * aggregation moved server-side with the usage API (`GET /api/usage`;
 * see lib/usageV2 for the client half) — this module keeps only the
 * deterministic, locale-independent formatters.
 */

const grouped = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  let value = Number(count.toPrecision(3));
  if (value < 1000) return String(Math.round(count));
  for (const unit of 'kMBTPE') {
    value /= 1000;
    if (value < 1000) return value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0) + unit;
  }
  return count.toExponential(0).replace('e+', 'e');
}

/** Deterministic USD amounts with sub-cent precision for small charges. */
export function formatCostUsd(usd: number): string {
  const rounded = Number.isFinite(usd) ? Math.max(0, usd) : 0;
  if (rounded === 0) return '$0.00';
  if (rounded < 0.01) return `$${rounded.toFixed(4)}`;
  if (rounded < 1) return `$${rounded.toFixed(3)}`;
  return dollars.format(rounded);
}

export function formatCompactCostUsd(usd: number): string {
  return Number.isFinite(usd) && usd >= 1000 ? `$${formatTokens(usd)}` : formatCostUsd(usd);
}

/** Integer with thousands separators, locale-independent: 12,483,201. */
export function formatGrouped(value: number): string {
  return grouped.format(value);
}

/** Compact, locale-independent decode throughput for the turn-tail readout. */
export function formatTokensPerSecond(value: number): string {
  const rate = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (rate < 10) return (Math.round(rate * 10) / 10).toString();
  return formatTokens(rate);
}
