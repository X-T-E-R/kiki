/**
 * Shared building blocks for the /usage dashboard: the section heading, the
 * segmented axis control, the per-bucket/per-row derivations the chart and
 * tables share, and the display rules for "unknown" usage (a dash, never a
 * reconstructed zero).
 */

import type { ReactNode } from 'react';

import { formatCompactCostUsd, formatGrouped, formatTokens } from '@kiki/session-core/util';

import { useI18n } from '../../i18n';
import { compactIdentifier } from '../../lib/compactIdentifier';
import { Icon } from '../icons';
import {
  cacheHitRateOf,
  totalTokensOf,
  usageTokenTotalIsUnknown,
  type UsageAggregateWire,
  type UsageCompareOutcome,
  type UsageDimensionRow,
  type UsageGroupBy,
  type UsageLegacyDimension,
  type UsageTrendBucketWire,
} from '../../lib/usageV2';

/**
 * One chapter on a usage view: the same heading the settings pages use (a
 * `SectionCard` title), one muted line under it, then the content. Sections
 * sit directly on the page — no frame, no fill (the humane-settings rule 15):
 * a frame stays reserved for real object lists, inputs and popovers.
 */
export function UsageSectionHeading({ title, help, actions, ...rest }: {
  readonly title: string;
  readonly help?: string;
  readonly actions?: ReactNode;
  readonly [data: `data-${string}`]: string | boolean | undefined;
}) {
  return (
    <div {...rest} className="mb-3 space-y-0.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="mr-auto font-sans text-[18px] leading-[26px] font-bold text-ink">{title}</h2>
        {actions !== undefined && actions !== null ? (
          <div className="flex shrink-0 items-center gap-2 self-center">{actions}</div>
        ) : null}
      </div>
      {help !== undefined ? <p className="text-[12px] leading-4 text-ink-faint">{help}</p> : null}
    </div>
  );
}

/**
 * A dimension choice (range, granularity, by-model): the settings segmented
 * look — an unbordered tinted track with a raised paper chip for the chosen
 * option, the label as plain text on the left.
 */
export function AxisGroup<T extends string>({
  label,
  options,
  value,
  onChange,
  labelFor,
  dataAxis,
}: {
  readonly label: string;
  readonly options: readonly T[];
  readonly value: T;
  readonly onChange: (next: T) => void;
  readonly labelFor: (option: T) => string;
  readonly dataAxis: string;
}) {
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
      <span className="shrink-0 text-[13px] leading-5 text-ink">{label}</span>
      <div
        role="group"
        aria-label={label}
        data-axis={dataAxis}
        className="flex min-w-0 max-w-full flex-wrap items-center gap-0.5 rounded-md bg-ink/[0.04] p-0.5"
      >
        {options.map((option) => {
          const selected = value === option;
          return (
            <button
              key={option}
              type="button"
              data-axis-value={option}
              onClick={() => { onChange(option); }}
              aria-pressed={selected}
              className={`h-7 rounded-[5px] px-3 text-[13px] leading-5 font-normal transition-colors focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:min-h-11 ${
                selected
                  ? 'bg-panel text-ink shadow-[var(--kiki-sheet-shadow)]'
                  : 'text-ink-soft hover:text-ink'
              }`}
            >
              {labelFor(option)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Derivations
// ---------------------------------------------------------------------------

export function bucketTokens(bucket: UsageTrendBucketWire): number {
  return bucket.groups.reduce((sum, group) => sum + totalTokensOf(group), 0);
}

export function bucketCost(bucket: UsageTrendBucketWire): number {
  return bucket.groups.reduce((sum, group) => sum + group.cost_usd_estimated, 0);
}

export function bucketTokenTotalIsUnknown(bucket: UsageTrendBucketWire): boolean {
  return bucketTokens(bucket) === 0 && bucket.groups.some((group) => group.tokens_unknown === true);
}

/** Cache hit for a whole bucket: summed cache reads over summed input. */
export function bucketCacheHit(bucket: UsageTrendBucketWire): number | null {
  const sum = bucket.groups.reduce(
    (acc, group) => ({
      input_other: acc.input_other + group.tokens.input_other,
      output: acc.output + group.tokens.output,
      input_cache_read: acc.input_cache_read + group.tokens.input_cache_read,
      input_cache_creation: acc.input_cache_creation + group.tokens.input_cache_creation,
    }),
    { input_other: 0, output: 0, input_cache_read: 0, input_cache_creation: 0 },
  );
  return cacheHitRateOf({ tokens: sum, cost_usd_estimated: 0, cost_unknown: false });
}

export function rowCacheHit(row: UsageDimensionRow): number | null {
  return cacheHitRateOf({ tokens: row.tokens, cost_usd_estimated: 0, cost_unknown: false });
}

export function hasUnknownTokenSubtotal(aggregate: UsageAggregateWire): boolean {
  return aggregate.tokens_unknown === true && !usageTokenTotalIsUnknown(aggregate);
}

export function formatPercent(ratio: number | null): string {
  if (ratio === null) return '—';
  if (ratio > 0 && ratio < 0.01) return '<1%';
  return `${Math.round(ratio * 100)}%`;
}

/** 1-decimal precision for cache hit ratios in (0%, 100%) so shifts between 92.1% and 96.8% stay legible. */
export function formatCachePercent(ratio: number | null): string {
  if (ratio === null) return '—';
  if (ratio > 0 && ratio < 0.001) return '<0.1%';
  const tenths = Math.round(ratio * 1000);
  return tenths % 10 === 0 ? `${tenths / 10}%` : `${(tenths / 10).toFixed(1)}%`;
}

export function formatCostOrDash(cost: number, unknown: boolean): string {
  return unknown ? '—' : formatCompactCostUsd(cost);
}

/**
 * Human label for a dimension key. Model/agent keys carry their own names;
 * project keys are workspace ids and session keys are session ids, so those
 * resolve through the lookups the page already holds (never guessed).
 */
export function dimensionKeyLabel(
  row: Pick<UsageDimensionRow, 'key' | 'modelAlias' | 'profileName' | 'agentId'>,
  dimension: UsageLegacyDimension,
  lookups: {
    readonly unknownLabel: string;
    readonly workspaceName: (id: string) => string | undefined;
    readonly sessionTitle: (id: string) => string | undefined;
  },
): string {
  if (row.key === 'unknown') return lookups.unknownLabel;
  if (dimension === 'agent') return row.profileName ?? (row.agentId ? compactIdentifier(row.agentId) : null) ?? compactIdentifier(row.key);
  return lookups.sessionTitle(row.key) ?? compactIdentifier(row.key);
}

/** Label for one source-table row; unknown attribution is never reconstructed. */
export function sourceKeyLabel(
  key: string,
  value: string | null,
  groupBy: UsageGroupBy,
  lookups: { readonly unknownLabel: string; readonly workspaceName: (id: string) => string | undefined },
): string {
  if (value === null) return lookups.unknownLabel;
  if (groupBy === 'workspace') return lookups.workspaceName(value) ?? compactIdentifier(value);
  return value;
}

export function KnownSubtotalMarker({ label }: { readonly label?: string } = {}) {
  const { t } = useI18n();
  const text = label ?? t('usage.accounting.knownSubtotal');
  return (
    <span
      data-usage-accounting-known-subtotal
      title={text}
      aria-label={text}
      className="ml-1 inline-flex align-[-1px] text-amber-ink"
    >
      <Icon name="partial" size={12} />
    </span>
  );
}

/** Horizontal share bar; `ratio` is clamped and a non-zero share keeps a sliver. */
export function ShareBar({ ratio, tone = 'bg-accent' }: { readonly ratio: number; readonly tone?: string }) {
  const width = ratio <= 0 ? 0 : Math.max(2, Math.min(100, ratio * 100));
  return (
    <span aria-hidden className="block h-1.5 w-full overflow-hidden rounded-full bg-hairline/70">
      <span className={`block h-full rounded-full ${tone}`} style={{ width: `${width}%` }} />
    </span>
  );
}

/**
 * A comparison cell. `points` renders cache hit rate as percentage points
 * instead of a ratio; either way a zero prior and an incomplete period are
 * their own short states rather than a number the reader would misread.
 */
export function CompareCell({ outcome, points = false }: {
  readonly outcome: UsageCompareOutcome;
  readonly points?: boolean;
}) {
  const { t } = useI18n();
  if (outcome.kind === 'unavailable') {
    return <span data-usage-compare="unavailable" className="text-[12px] leading-4 text-ink-faint">{t('usage.compare.rowUnavailable')}</span>;
  }
  if (outcome.kind === 'priorZero') {
    return <span data-usage-compare="prior-zero" className="text-[12px] leading-4 text-ink-faint">{t('usage.compare.priorZero')}</span>;
  }
  // A point outcome arrives already in percentage points, so scaling it by 100
  // again would turn a 10 pp move into a 1000 pp claim. A ratio outcome is a
  // fraction of the prior and still needs the conversion.
  const scaled = points ? outcome.ratio : outcome.ratio * 100;
  // A near-zero change reads as "no change" rather than "−0%", and the sign
  // never floats in front of an absolute value that has been rounded to 0.
  const rounded = points ? Math.round(scaled * 10) / 10 : Math.round(scaled);
  const flat = rounded === 0;
  const absRounded = Math.abs(rounded);
  const sign = flat ? '' : rounded > 0 ? '+' : '−';
  const compactPercent = !points && absRounded >= 1000;
  const magnitude = points
    ? `${absRounded.toFixed(1)} ${t('usage.compare.points')}`
    : compactPercent
      ? `${formatTokens(absRounded)}%`
      : `${absRounded}%`;
  const exactTitle = compactPercent ? `${sign}${formatGrouped(absRounded)}%` : undefined;
  const tone = flat
    ? 'text-ink-soft'
    : rounded > 0 ? 'text-amber-ink' : 'text-success';
  return (
    <span
      data-usage-compare="delta"
      title={exactTitle}
      className={`text-[12px] leading-4 tabular-nums ${tone}`}
    >
      {sign}{magnitude}
    </span>
  );
}
