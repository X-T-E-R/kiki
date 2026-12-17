import { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';

import { useI18n } from '../i18n';
import {
  defaultAppearanceFor,
  exitSafeAppearanceMode,
  isSafeAppearanceMode,
  readAppearance,
  subscribeSafeAppearanceMode,
  writeAppearance,
} from '../lib/skins';
import { Icon } from './icons';

export function SafeAppearanceBanner() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const active = useSyncExternalStore(
    subscribeSafeAppearanceMode,
    isSafeAppearanceMode,
    () => false,
  );

  if (!active) return null;

  return (
    <div
      role="status"
      data-safe-appearance-banner=""
      className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-rule bg-amber-card px-3 py-1.5 text-[12.5px] text-amber-ink"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="warning" size={14} className="shrink-0" />
        <span className="truncate font-medium">{t('st.safeMode.banner')}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-safe-appearance-settings=""
          onClick={() => { void navigate('/settings/appearance'); }}
          className="rounded-md border border-amber-rule/70 bg-paper/80 px-2 py-0.5 text-[12px] text-ink hover:bg-paper"
        >
          {t('st.safeMode.openSettings')}
        </button>
        <button
          type="button"
          data-safe-appearance-reset=""
          onClick={() => {
            const current = readAppearance();
            writeAppearance(defaultAppearanceFor(current), { protectUndoFrom: current });
            exitSafeAppearanceMode();
          }}
          className="rounded-md border border-amber-rule/70 bg-paper/80 px-2 py-0.5 text-[12px] text-ink hover:bg-paper"
        >
          {t('st.safeMode.resetDefault')}
        </button>
        <button
          type="button"
          data-safe-appearance-exit=""
          onClick={() => { exitSafeAppearanceMode(); }}
          className="rounded-md bg-ink px-2.5 py-0.5 text-[12px] font-medium text-paper hover:opacity-90"
        >
          {t('st.safeMode.exit')}
        </button>
      </div>
    </div>
  );
}
