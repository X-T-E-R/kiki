import { useId, useState } from 'react';

import type { PersonalSyncAvailabilityMode, PersonalSyncSpaceStatus } from '@kiki/protocol';
import { errorText, type I18nKey } from '@kiki/session-core/i18n';
import { relativeTime } from '@kiki/session-core/util/time';

import { useI18n } from '../../../i18n';
import type { KikiClient } from '../../../lib/client';
import { personalSyncApi } from '../../../lib/personalSync';
import { FeedbackLine, Hint, type Feedback } from '../../controls';
import { Icon } from '../../icons';
import { INPUT, SECONDARY_BUTTON } from '../../ui';
import { SettingsSelect } from '../SettingsPrimitives';

type ExceptionKind = 'pinned' | 'disabled' | 'model_override';

const EXCEPTION_KIND_KEY: Record<ExceptionKind, I18nKey> = {
  pinned: 'st.devices.exceptionKind.pinned',
  disabled: 'st.devices.exceptionKind.disabled',
  model_override: 'st.devices.exceptionKind.model_override',
};

const RESTORE_ACTION_BY_KIND: Record<ExceptionKind, 'unpin' | 'enable' | 'restore_follow'> = {
  pinned: 'unpin',
  disabled: 'enable',
  model_override: 'restore_follow',
};

export function DevicesExceptionsPanel({
  client,
  space,
  onMutated,
}: {
  readonly client: KikiClient;
  readonly space: PersonalSyncSpaceStatus;
  readonly onMutated: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const customUnitInputId = useId();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [customUnitId, setCustomUnitId] = useState('');
  const [customMode, setCustomMode] = useState<PersonalSyncAvailabilityMode>('on_demand');
  const [feedback, setFeedback] = useState<Feedback>(null);

  const exceptions = space.localExceptions ?? [];
  const onDemand = space.onDemandCatalog ?? [];

  const availabilityChoices: readonly { value: PersonalSyncAvailabilityMode; label: string }[] = [
    { value: 'default_on', label: t('st.devices.availability.defaultOn') },
    { value: 'on_demand', label: t('st.devices.availability.onDemand') },
    { value: 'device_only', label: t('st.devices.availability.deviceOnly') },
  ];

  const restoreFollow = async (unitId: string, kind: ExceptionKind) => {
    if (busyId !== null) return;
    setBusyId(unitId);
    setFeedback(null);
    try {
      await personalSyncApi(client).setException({
        spaceId: space.spaceId,
        unitId,
        action: RESTORE_ACTION_BY_KIND[kind],
      });
      setFeedback({ tone: 'success', text: t('st.devices.exceptionRestored') });
      await onMutated();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setBusyId(null);
    }
  };

  const enableOnDemand = async (unitId: string) => {
    if (busyId !== null) return;
    setBusyId(unitId);
    setFeedback(null);
    try {
      await personalSyncApi(client).enableOnDemand({
        spaceId: space.spaceId,
        unitId,
      });
      setFeedback({ tone: 'success', text: t('st.devices.onDemandEnabledToast') });
      await onMutated();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setBusyId(null);
    }
  };

  const changeAvailability = async (unitId: string, mode: PersonalSyncAvailabilityMode) => {
    if (busyId !== null) return;
    setBusyId(unitId);
    setFeedback(null);
    try {
      await personalSyncApi(client).setAvailability({
        spaceId: space.spaceId,
        unitId,
        mode,
      });
      setFeedback({ tone: 'success', text: t('st.devices.onDemandModeSaved') });
      await onMutated();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <details
      data-devices-exceptions-fold
      className="border-t border-hairline pt-5"
    >
      <summary className="-ml-1 flex min-h-8 cursor-pointer list-none select-none items-center justify-between gap-3 rounded px-1 outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-1.5 text-[14px] leading-5 font-bold text-ink">
          <Icon
            name="chevron"
            size={12}
            className="shrink-0 text-ink-faint transition-transform duration-[var(--kiki-motion-quick)] ease-out [details[open]>summary_&]:rotate-90 motion-reduce:transition-none"
          />
          {t('st.devices.exceptionsTitle')}
        </span>
        <span className="shrink-0 text-[12px] text-ink-faint tabular-nums">
          {t('st.devices.exceptionsSummary', {
            exceptions: exceptions.length,
            onDemand: onDemand.length,
          })}
        </span>
      </summary>

      <div className="mt-4 space-y-5">
        <div className="space-y-2" data-devices-local-exceptions>
          <p className="text-[13px] leading-5 font-bold text-ink">
            {t('st.devices.exceptionsCount', { count: exceptions.length })}
          </p>
          {exceptions.length === 0 ? (
            <p className="text-[12.5px] text-ink-faint">{t('st.devices.exceptionsEmpty')}</p>
          ) : (
            <ul className="divide-y divide-hairline rounded-lg border border-hairline bg-paper">
              {exceptions.map((item) => {
                const display = item.path ?? item.unitId;
                const when = item.at ? relativeTime(item.at, locale) : '';
                return (
                  <li
                    key={`${item.unitId}:${item.kind}`}
                    data-device-exception={item.unitId}
                    className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-mono text-[12.5px] text-ink">{display}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[12px] text-ink-faint">
                        <span>{t(EXCEPTION_KIND_KEY[item.kind])}</span>
                        {when ? (
                          <>
                            <span aria-hidden>·</span>
                            <span>{when}</span>
                          </>
                        ) : null}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-exception-restore={item.unitId}
                      disabled={busyId === item.unitId}
                      onClick={() => { void restoreFollow(item.unitId, item.kind); }}
                      className={SECONDARY_BUTTON}
                    >
                      {t('st.devices.exceptionRestoreFollow')}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="space-y-2" data-devices-on-demand>
          <p className="text-[13px] leading-5 font-bold text-ink">{t('st.devices.onDemandTitle')}</p>
          {onDemand.length === 0 ? (
            <p className="text-[12.5px] text-ink-faint">{t('st.devices.onDemandEmpty')}</p>
          ) : (
            <ul className="divide-y divide-hairline rounded-lg border border-hairline bg-paper">
              {onDemand.map((item) => (
                <li
                  key={item.unitId}
                  data-device-on-demand={item.unitId}
                  className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-[12.5px] text-ink">{item.path}</p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[12px] text-ink-faint">
                      <span>{item.domain}</span>
                      <span aria-hidden>·</span>
                      <span className={item.enabled ? 'text-success' : 'text-ink-faint'}>
                        {t(item.enabled ? 'st.devices.onDemandEnabled' : 'st.devices.onDemandNotEnabled')}
                      </span>
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {!item.enabled ? (
                      <button
                        type="button"
                        data-on-demand-enable={item.unitId}
                        disabled={busyId === item.unitId}
                        onClick={() => { void enableOnDemand(item.unitId); }}
                        className={SECONDARY_BUTTON}
                      >
                        {t('st.devices.onDemandEnable')}
                      </button>
                    ) : null}
                    <SettingsSelect<PersonalSyncAvailabilityMode>
                      choices={availabilityChoices}
                      value="on_demand"
                      ariaLabel={t('st.devices.onDemandModeLabel')}
                      disabled={busyId === item.unitId}
                      triggerData={{ 'data-on-demand-mode': item.unitId }}
                      onChange={(mode) => { void changeAvailability(item.unitId, mode); }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-2 border-t border-hairline pt-4" data-devices-availability-form>
          <div>
            <label htmlFor={customUnitInputId} className="text-[13px] leading-5 font-bold text-ink">
              {t('st.devices.availabilityCustomTitle')}
            </label>
            <div className="mt-0.5"><Hint>{t('st.devices.availabilityCustomHint')}</Hint></div>
          </div>
          <form
            className="flex flex-col gap-2 sm:flex-row sm:items-center"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = customUnitId.trim();
              if (trimmed === '') return;
              void changeAvailability(trimmed, customMode).then(() => { setCustomUnitId(''); });
            }}
          >
            <input
              id={customUnitInputId}
              data-devices-availability-unit
              type="text"
              value={customUnitId}
              placeholder={t('st.devices.availabilityCustomPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              disabled={busyId !== null}
              onChange={(event) => { setCustomUnitId(event.target.value); }}
              className={`${INPUT} font-mono sm:flex-1`}
            />
            <div className="flex shrink-0 items-center gap-2">
              <SettingsSelect<PersonalSyncAvailabilityMode>
                choices={availabilityChoices}
                value={customMode}
                ariaLabel={t('st.devices.onDemandModeLabel')}
                disabled={busyId !== null}
                triggerData={{ 'data-devices-availability-mode': '' }}
                onChange={(mode) => { setCustomMode(mode); }}
              />
              <button
                type="submit"
                data-devices-availability-submit
                disabled={busyId !== null || customUnitId.trim() === ''}
                className={SECONDARY_BUTTON}
              >
                {t('st.devices.availabilityCustomAction')}
              </button>
            </div>
          </form>
        </div>

        {feedback !== null ? <FeedbackLine feedback={feedback} /> : null}
      </div>
    </details>
  );
}
