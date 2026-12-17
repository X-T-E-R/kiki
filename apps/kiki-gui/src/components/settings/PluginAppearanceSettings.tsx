import { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';

import type { PluginAppearanceSetting, PluginAppearanceWireItem } from '@kiki/protocol';

import { useI18n } from '../../i18n';
import {
  DEFAULT_SKIN_ID,
  appearanceParamsSnapshot,
  hasPluginAppearanceBackground,
  pluginAppearanceBackgroundPrefs,
  pluginAppearanceSelectionSnapshot,
  pluginAssetMediaId,
  resolveActivePluginAppearance,
  subscribePluginAppearanceState,
  writeAppearanceParams,
  writeBackgroundPrefs,
  writeDynamicBackdrop,
  writePluginAppearanceSelection,
  writeSkinPrefs,
} from '../../lib/skins';
import { useMediaThumbnail } from '../../lib/skins/useMediaThumbnail';
import { usePluginAppearances } from '../../lib/skins/usePluginAppearances';
import { Hint, Toggle } from '../controls';
import { INPUT, SECONDARY_BUTTON } from '../ui';

function PluginAppearancePreview({ item }: { readonly item: PluginAppearanceWireItem }) {
  const url = useMediaThumbnail(
    item.previewAsset === undefined
      ? undefined
      : {
          id: pluginAssetMediaId(item.pluginId, item.previewAsset),
          kind: 'image',
          mime: 'image/*',
          name: item.previewAsset,
          bytes: 0,
        },
  );
  const accent = item.skin?.variants.light?.colors?.accent ?? item.skin?.variants.dark?.colors?.accent;
  return (
    <span
      aria-hidden
      className="relative block aspect-[16/10] w-full overflow-hidden rounded-[8px] bg-canvas ring-1 ring-hairline"
    >
      {url !== null ? <img src={url} alt="" className="h-full w-full object-cover" /> : null}
      {accent !== undefined ? (
        <span
          className="absolute bottom-2 left-2 h-3 w-3 rounded-full ring-2 ring-paper"
          style={{ backgroundColor: accent }}
        />
      ) : null}
    </span>
  );
}

const EMPTY_PARAMS: Readonly<Record<string, Readonly<Record<string, string | number | boolean>>>> = {};

function StyleSettingControl({
  setting,
  value,
  onChange,
}: {
  readonly setting: PluginAppearanceSetting;
  readonly value: string | number | boolean | undefined;
  readonly onChange: (next: string | number | boolean) => void;
}) {
  const effective = value ?? setting.default;
  const label = setting.title ?? setting.key;
  if (setting.type === 'boolean') {
    return (
      <Toggle
        label={label}
        layout="bare"
        dataAttr={`data-appearance-param-${setting.key}`}
        checked={effective === true}
        onChange={onChange}
      />
    );
  }
  if (setting.format === 'color') {
    const color = typeof effective === 'string' && /^#[0-9a-fA-F]{6}$/.test(effective) ? effective : '#3b82f6';
    return (
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={label}
          data-appearance-param={setting.key}
          value={color}
          onChange={(event) => { onChange(event.target.value); }}
          className="h-7 w-9 cursor-pointer rounded border border-hairline bg-transparent p-0.5"
        />
        <span className="font-mono text-[12px] text-ink-soft">{color}</span>
      </div>
    );
  }
  if (setting.enum !== undefined && setting.enum.length > 0) {
    return (
      <select
        aria-label={label}
        data-appearance-param={setting.key}
        value={typeof effective === 'string' ? effective : ''}
        onChange={(event) => { onChange(event.target.value); }}
        className={`${INPUT} max-w-[220px]`}
      >
        {setting.enum.map((opt) => (
          <option key={opt} value={opt}>{opt}</option>
        ))}
      </select>
    );
  }
  if (setting.type === 'number') {
    const num = typeof effective === 'number' ? effective : (setting.minimum ?? 0);
    if (setting.format === 'range' && setting.minimum !== undefined && setting.maximum !== undefined) {
      return (
        <div className="flex items-center gap-2.5">
          <input
            type="range"
            aria-label={label}
            data-appearance-param={setting.key}
            min={setting.minimum}
            max={setting.maximum}
            step={setting.step ?? 1}
            value={num}
            onChange={(event) => { onChange(Number(event.target.value)); }}
            className="w-36 accent-[var(--color-accent)]"
          />
          <span className="min-w-[3rem] font-mono text-[12px] tabular-nums text-ink-soft">
            {num}{setting.unit ?? ''}
          </span>
        </div>
      );
    }
    return (
      <input
        type="number"
        aria-label={label}
        data-appearance-param={setting.key}
        min={setting.minimum}
        max={setting.maximum}
        step={setting.step ?? 1}
        value={num}
        onChange={(event) => {
          const parsed = Number(event.target.value);
          if (Number.isFinite(parsed)) onChange(parsed);
        }}
        className={`${INPUT} max-w-[140px]`}
      />
    );
  }
  return (
    <input
      type="text"
      aria-label={label}
      data-appearance-param={setting.key}
      value={typeof effective === 'string' ? effective : ''}
      onChange={(event) => { onChange(event.target.value); }}
      className={`${INPUT} max-w-[240px]`}
    />
  );
}

export function PluginAppearancesCatalog() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { items, unsupported } = usePluginAppearances();
  const activeSelection = useSyncExternalStore(
    subscribePluginAppearanceState,
    pluginAppearanceSelectionSnapshot,
    () => null,
  );
  const allParams = useSyncExternalStore(
    subscribePluginAppearanceState,
    appearanceParamsSnapshot,
    () => EMPTY_PARAMS,
  );
  const activeItem = resolveActivePluginAppearance();

  if (unsupported || items.length === 0) return null;

  const applyFull = (item: PluginAppearanceWireItem) => {
    if (item.skin !== undefined) {
      writeSkinPrefs({ selection: { source: 'pack', id: item.id } });
    }
    if (hasPluginAppearanceBackground(item)) {
      const bg = pluginAppearanceBackgroundPrefs(item);
      if (bg !== null) writeBackgroundPrefs(bg);
      if (item.dynamicBackground !== undefined) {
        writeDynamicBackdrop(null);
      }
    }
    writePluginAppearanceSelection({
      id: item.id,
      applyCss: true,
      applyBackground: true,
      applyCodeTheme: true,
    });
  };

  const applyColorsOnly = (item: PluginAppearanceWireItem) => {
    if (item.skin !== undefined) {
      writeSkinPrefs({ selection: { source: 'pack', id: item.id } });
    }
    if (item.cssAssets.length > 0 || item.fonts.length > 0 || Object.keys(item.iconAssets).length > 0 || item.codeTheme !== undefined) {
      writePluginAppearanceSelection({
        id: item.id,
        applyCss: true,
        applyBackground: false,
        applyCodeTheme: true,
      });
    }
  };

  const applyBackgroundOnly = (item: PluginAppearanceWireItem) => {
    const bg = pluginAppearanceBackgroundPrefs(item);
    if (bg !== null) writeBackgroundPrefs(bg);
    if (item.dynamicBackground !== undefined) {
      writeDynamicBackdrop(null);
      writePluginAppearanceSelection({
        id: item.id,
        applyCss: activeSelection?.id === item.id ? activeSelection.applyCss : false,
        applyBackground: true,
        applyCodeTheme: activeSelection?.id === item.id ? activeSelection.applyCodeTheme : false,
      });
    }
  };

  const deactivate = () => {
    writePluginAppearanceSelection(null);
    writeSkinPrefs({ selection: { source: 'builtin', id: DEFAULT_SKIN_ID } });
  };

  return (
    <div className="space-y-4" data-plugin-appearances="">
      <Hint>{t('st.pluginAppearance.hint')}</Hint>
      <ul className="grid gap-3 sm:grid-cols-2">
        {items.map((item) => {
          const isActive = activeSelection?.id === item.id;
          const hasBg = hasPluginAppearanceBackground(item);
          const badges = [
            item.skin !== undefined ? t('st.pack.colors') : null,
            item.cssAssets.length > 0 ? 'CSS' : null,
            item.fonts.length > 0 ? t('st.pluginAppearance.fonts') : null,
            hasBg ? t('st.bg.title') : null,
            item.codeTheme !== undefined ? t('st.pluginAppearance.codeTheme') : null,
          ].filter(Boolean);
          return (
            <li
              key={item.id}
              data-plugin-appearance={item.id}
              className={`flex flex-col gap-2 rounded-[10px] p-2.5 ${
                isActive ? 'bg-panel shadow-[var(--kiki-sheet-shadow)] ring-1 ring-selected-ink/30' : 'border border-hairline'
              }`}
            >
              <PluginAppearancePreview item={item} />
              <div className="min-w-0 px-0.5">
                <p className="flex flex-wrap items-baseline gap-x-1.5">
                  <span className="text-[13px] font-medium text-ink">{item.name}</span>
                  <span className="text-[11.5px] text-ink-faint">{item.pluginId}</span>
                </p>
                {item.description !== undefined ? (
                  <p className="mt-0.5 line-clamp-2 text-[12px] leading-4 text-ink-soft">{item.description}</p>
                ) : null}
                {badges.length > 0 ? (
                  <p className="mt-1 text-[11.5px] text-ink-faint">{badges.join(' · ')}</p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 px-0.5 pt-0.5">
                <button
                  type="button"
                  className={SECONDARY_BUTTON}
                  data-plugin-appearance-apply={item.id}
                  onClick={() => { applyFull(item); }}
                >
                  {isActive ? t('st.pack.inUse') : t('st.pluginAppearance.applyAll')}
                </button>
                {item.skin !== undefined ? (
                  <button
                    type="button"
                    className="rounded-md px-2 py-1 text-[12px] text-ink-soft hover:bg-ink/[0.04] hover:text-ink"
                    data-plugin-appearance-colors={item.id}
                    onClick={() => { applyColorsOnly(item); }}
                  >
                    {t('st.pack.colorsOnly')}
                  </button>
                ) : null}
                {hasBg ? (
                  <button
                    type="button"
                    className="rounded-md px-2 py-1 text-[12px] text-ink-soft hover:bg-ink/[0.04] hover:text-ink"
                    data-plugin-appearance-bg={item.id}
                    onClick={() => { applyBackgroundOnly(item); }}
                  >
                    {t('st.pack.backgroundOnly')}
                  </button>
                ) : null}
                {isActive ? (
                  <button
                    type="button"
                    className="ml-auto rounded-md px-2 py-1 text-[12px] text-danger hover:bg-danger/5"
                    data-plugin-appearance-deactivate={item.id}
                    onClick={deactivate}
                  >
                    {t('st.pluginAppearance.deactivate')}
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>

      {activeItem !== null && (activeItem.settings.length > 0 || activeItem.hasPluginSettings) ? (
        <div className="space-y-3 rounded-lg border border-hairline bg-paper p-3.5" data-appearance-style-settings={activeItem.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[13px] font-medium text-ink">
                {t('st.pluginAppearance.styleSettings', { name: activeItem.name })}
              </p>
              <Hint>{t('st.pluginAppearance.styleSettingsHint')}</Hint>
            </div>
            <div className="flex items-center gap-1.5">
              {Object.keys(allParams[activeItem.id] ?? {}).length > 0 ? (
                <button
                  type="button"
                  className={SECONDARY_BUTTON}
                  data-appearance-params-reset=""
                  onClick={() => { writeAppearanceParams(activeItem.id, null); }}
                >
                  {t('st.appearance.zoomReset')}
                </button>
              ) : null}
              {activeItem.hasPluginSettings ? (
                <button
                  type="button"
                  className={SECONDARY_BUTTON}
                  onClick={() => { void navigate(`/settings/plugins/${encodeURIComponent(activeItem.pluginId)}`); }}
                >
                  {t('cap.detail.openSettings')}
                </button>
              ) : null}
            </div>
          </div>

          {activeItem.settings.length > 0 ? (
            <div className="space-y-2.5">
              {activeItem.settings.map((setting) => {
                const currentBag = allParams[activeItem.id] ?? {};
                return (
                  <div key={setting.key} className="flex flex-wrap items-center justify-between gap-3 py-1">
                    <div className="min-w-0">
                      <p className="text-[13px] text-ink">{setting.title}</p>
                      {setting.description !== undefined ? (
                        <p className="text-[12px] text-ink-soft">{setting.description}</p>
                      ) : null}
                    </div>
                    <StyleSettingControl
                      setting={setting}
                      value={currentBag[setting.key]}
                      onChange={(nextValue) => {
                        writeAppearanceParams(activeItem.id, { ...currentBag, [setting.key]: nextValue });
                      }}
                    />
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
