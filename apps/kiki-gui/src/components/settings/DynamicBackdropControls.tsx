import { useSyncExternalStore } from 'react';

import type { DynamicBackgroundPreset } from '@kiki/protocol';

import { useI18n } from '../../i18n';
import {
  dynamicBackdropSnapshot,
  subscribeDynamicBackdrop,
  writeDynamicBackdrop,
} from '../../lib/skins';
import { Hint } from '../controls';
import { SettingsSegmented } from './SettingsPrimitives';

type DynamicChoice = 'off' | Exclude<DynamicBackgroundPreset, 'none'>;

const CHOICES: readonly DynamicChoice[] = ['off', 'aurora', 'particles', 'grid-pulse', 'waves'];

export function DynamicBackdropControls() {
  const { t } = useI18n();
  const current = useSyncExternalStore(
    subscribeDynamicBackdrop,
    dynamicBackdropSnapshot,
    () => null,
  );

  const selected: DynamicChoice =
    current === null || current.kind !== 'preset' || current.preset === undefined || current.preset === 'none'
      ? 'off'
      : current.preset;

  return (
    <div className="space-y-2.5 border-t border-hairline pt-3" data-dynamic-backdrop-controls="">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span id="dynamic-bg-label" className="text-[13px] text-ink">
          {t('st.bg.dynamic.title')}
        </span>
      </div>
      <Hint>{t('st.bg.dynamic.hint')}</Hint>
      <SettingsSegmented<DynamicChoice>
        ariaLabelledBy="dynamic-bg-label"
        dataAttr="data-dynamic-bg-choice"
        value={selected}
        onChange={(choice) => {
          if (choice === 'off') {
            writeDynamicBackdrop(null);
            return;
          }
          writeDynamicBackdrop({
            kind: 'preset',
            preset: choice,
            speed: current?.speed ?? 1,
            intensity: current?.intensity ?? 0.65,
          });
        }}
        choices={CHOICES.map((choice) => ({
          value: choice,
          label: t(`st.bg.dynamic.${choice}`),
        }))}
      />
      {current !== null && current.kind === 'preset' && current.preset !== undefined && current.preset !== 'none' ? (
        <div className="flex flex-wrap items-center gap-5 pt-1 text-[12px] text-ink-soft">
          <label className="flex items-center gap-2">
            <span>{t('st.bg.dynamic.intensity')}</span>
            <input
              type="range"
              min={0.15}
              max={1}
              step={0.05}
              value={current.intensity ?? 0.65}
              onChange={(event) => {
                writeDynamicBackdrop({ ...current, intensity: Number(event.target.value) });
              }}
              className="w-28 accent-[var(--color-accent)]"
            />
            <span className="tabular-nums">{Math.round((current.intensity ?? 0.65) * 100)}%</span>
          </label>
          <label className="flex items-center gap-2">
            <span>{t('st.bg.dynamic.speed')}</span>
            <input
              type="range"
              min={0.25}
              max={2.5}
              step={0.25}
              value={current.speed ?? 1}
              onChange={(event) => {
                writeDynamicBackdrop({ ...current, speed: Number(event.target.value) });
              }}
              className="w-28 accent-[var(--color-accent)]"
            />
            <span className="tabular-nums">{(current.speed ?? 1).toFixed(2)}x</span>
          </label>
        </div>
      ) : null}
    </div>
  );
}
