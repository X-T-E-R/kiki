import { useI18n } from '../i18n';
import { useRequestGovernance } from '../lib/useRequestGovernance';

/**
 * The sidebar's Activity badge: live active and queued model request counts in
 * quiet tabular figures (`3`, `3 · +1`, `+1` in the expanded sidebar; `3`,
 * `3+1`, `+1` in the collapsed rail) while work is running or waiting, and
 * silent when idle.
 */
export function RequestGovernanceBadge({
  compact = false,
  minActiveCount = 0,
}: {
  compact?: boolean;
  minActiveCount?: number;
}) {
  const { snapshot, stale } = useRequestGovernance({ background: true });
  const { t } = useI18n();
  const active = Math.max(snapshot?.active ?? 0, minActiveCount);
  const queued = snapshot?.queued ?? 0;
  if (active === 0 && queued === 0) return null;
  const title = snapshot !== undefined
    ? `${t('usage.governance.badge', { active, queued })}${stale ? ` · ${t('usage.governance.stale', { time: snapshot.asOf })}` : ''}`
    : t('usage.governance.badge', { active, queued: 0 });
  const label = active > 0 && queued > 0
    ? (compact ? `${active}+${queued}` : `${active} · +${queued}`)
    : active > 0
      ? String(active)
      : `+${queued}`;
  return (
    <span
      data-request-governance-badge
      data-stale={stale || undefined}
      title={title}
      aria-label={title}
      className={compact
        ? 'pointer-events-none absolute -top-0.5 -right-1.5 whitespace-nowrap rounded bg-paper/95 px-0.5 font-mono text-[9.5px] leading-3 text-[var(--kiki-chart-muted)] tabular-nums'
        : 'ml-auto shrink-0 font-mono text-[12px] leading-4 text-[var(--kiki-chart-muted)] tabular-nums'}
    >
      {label}
    </span>
  );
}
