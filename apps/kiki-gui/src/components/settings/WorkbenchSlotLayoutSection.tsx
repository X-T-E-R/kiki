import {
  resolvePluginLocalizedText,
  selectWorkbenchSlots,
  workbenchSlotKey,
} from '@kiki/session-core';
import {
  resetWorkbenchSlotPrefs,
  setWorkbenchSlotPref,
  type WorkbenchSlotDock,
} from '@kiki/session-core/settings';

import { useI18n } from '../../i18n';
import { useLayoutPreferences } from '../../lib/layoutHooks';
import { Hint, Toggle } from '../controls';
import { usePluginGuiSlots } from '../plugins/PluginComposerSlots';
import { SECONDARY_BUTTON } from '../ui';

function dockOptionsForSlot(slotKind: string): readonly WorkbenchSlotDock[] {
  if (slotKind === 'sidebar-widget' || slotKind === 'conversation-decoration') {
    return ['top', 'bottom'];
  }
  if (slotKind === 'header-accessory') {
    return ['left', 'right'];
  }
  return [];
}

export function WorkbenchSlotLayoutSection() {
  const { t, locale } = useI18n();
  const layoutPrefs = useLayoutPreferences();
  const { slots } = usePluginGuiSlots({});
  const workbenchSlots = selectWorkbenchSlots(slots);

  if (workbenchSlots.length === 0) return null;

  const slotPrefs = layoutPrefs.workbenchSlots ?? {};
  const hasCustomLayout = Object.keys(slotPrefs).length > 0;

  return (
    <div className="space-y-3 py-1.5" data-workbench-slot-layout="">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] text-ink">{t('st.workbenchSlots.title')}</span>
        {hasCustomLayout ? (
          <button
            type="button"
            className={SECONDARY_BUTTON}
            data-workbench-slots-reset=""
            onClick={() => { resetWorkbenchSlotPrefs(); }}
          >
            {t('st.workbenchSlots.reset')}
          </button>
        ) : null}
      </div>
      <Hint>{t('st.workbenchSlots.hint')}</Hint>
      <ul className="space-y-1.5">
        {workbenchSlots.map((slot) => {
          const key = workbenchSlotKey(slot);
          const pref = slotPrefs[key];
          const visible = pref?.hidden !== true;
          const order = pref?.order ?? slot.order;
          const label =
            'title' in slot && slot.title !== undefined
              ? resolvePluginLocalizedText(slot.title, locale)
              : 'label' in slot
                ? resolvePluginLocalizedText(slot.label, locale)
                : slot.id;
          const dockOptions = dockOptionsForSlot(slot.slot);
          const rawDock = pref?.dock ?? ('defaultDock' in slot ? slot.defaultDock : undefined);
          const dock =
            dockOptions.length === 0
              ? undefined
              : rawDock !== undefined && dockOptions.includes(rawDock)
                ? rawDock
                : dockOptions[0];
          return (
            <li
              key={key}
              data-workbench-slot-item={key}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-paper px-3 py-2"
            >
              <div className="min-w-0">
                <p className="truncate text-[13px] text-ink">{label}</p>
                <p className="text-[11.5px] text-ink-faint">
                  {slot.pluginId} · {slot.slot}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {dock !== undefined ? (
                  <select
                    aria-label={t('st.workbenchSlots.dock')}
                    value={dock}
                    onChange={(event) => {
                      setWorkbenchSlotPref(key, { dock: event.target.value as WorkbenchSlotDock });
                    }}
                    className="rounded-md border border-hairline bg-canvas px-1.5 py-0.5 text-[12px] text-ink"
                  >
                    {dockOptions.map((option) => (
                      <option key={option} value={option}>{option}</option>
                    ))}
                  </select>
                ) : null}
                <button
                  type="button"
                  aria-label={t('st.workbenchSlots.moveUp')}
                  onClick={() => { setWorkbenchSlotPref(key, { order: order - 10 }); }}
                  className="rounded border border-hairline px-1.5 py-0.5 text-[11.5px] text-ink-soft hover:text-ink"
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={t('st.workbenchSlots.moveDown')}
                  onClick={() => { setWorkbenchSlotPref(key, { order: order + 10 }); }}
                  className="rounded border border-hairline px-1.5 py-0.5 text-[11.5px] text-ink-soft hover:text-ink"
                >
                  ↓
                </button>
                <Toggle
                  label={label}
                  layout="bare"
                  checked={visible}
                  onChange={(checked) => { setWorkbenchSlotPref(key, { hidden: !checked }); }}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
