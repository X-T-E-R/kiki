import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { clearStoredDrafts } from '@kiki/session-core/composer';
import type { Locale } from '@kiki/session-core/i18n';
import {
  DEFAULT_TIMELINE_CROSS_THREAD,
  DEFAULT_TIMELINE_EXPAND_ACTIVE_STEPS,
  DEFAULT_TIMELINE_MID_TURN_PROSE,
  DEFAULT_TIMELINE_ROOM_MESSAGE,
  DEFAULT_TIMELINE_SETTLED_ERRORS,
  readDesktopPrefs,
  writeDesktopPrefs,
  writeLayoutPreferences,
  writeSettings,
  settingsServerSnapshot,
  settingsSnapshot,
  subscribeSettings,
  type SendShortcut,
  type TimelineCrossThreadDisplay,
  type TimelineMidTurnProseDisplay,
  type TimelineRoomMessageDisplay,
  type TimelineSettledErrorsDisplay,
} from '@kiki/session-core/settings';
import { useHost } from '../../host';
import { isDesktopHost } from '../../host/host';
import { useI18n } from '../../i18n';
import { useCoarsePointer, usePhoneMode } from '../../lib/layoutHooks';
import { persistUpdatePreference } from '../../lib/desktopUpdates';
import { ConfirmDialog } from '../ConfirmDialog';
import { FeedbackLine, Toggle } from '../controls';
import { SECONDARY_BUTTON } from '../ui';
import { SectionCard } from './SectionCard';
import { SettingField, SettingsBox } from './fields';
import { SettingsSegmented, SettingsSelect } from './SettingsPrimitives';
import { AppendTimingField } from './CommunicationSection';
import { SpacePrefOrigin } from './spaces/SpacePrefOrigin';

/**
 * General: preferences of this device only. Every control writes the local
 * settings store (or the desktop host) and applies on the spot, so the page
 * has no save buttons and no server round-trips. Server-side session
 * behaviour lives on Sessions and Permissions.
 */
export function GeneralSection() {
  const host = useHost();
  const { t, locale, setLocale } = useI18n();
  const settings = useSyncExternalStore(subscribeSettings, settingsSnapshot, settingsServerSnapshot);
  const [desktopPrefs, setDesktopPrefs] = useState(readDesktopPrefs);
  const [desktopError, setDesktopError] = useState<string | null>(null);
  const confirmedPrefs = useRef(desktopPrefs);
  const desktopWriteGen = useRef(0);
  const [autostartEnabled, setAutostartEnabled] = useState<boolean | null>(null);
  const [autostartSupported, setAutostartSupported] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [confirmClearDrafts, setConfirmClearDrafts] = useState(false);
  const isDesktop = isDesktopHost(host);
  // Touch: Enter is always the newline key there, so the send-key choice has
  // nothing to choose. Phone mode: the terminal's opt-in.
  const coarsePointer = useCoarsePointer();
  const phoneMode = usePhoneMode();

  useEffect(() => {
    if (!isDesktopHost(host)) return;
    let active = true;
    void host.readDesktopPrefs().then((prefs) => {
      if (active && prefs !== null) {
        confirmedPrefs.current = prefs;
        if (desktopWriteGen.current === 0) {
          setDesktopPrefs(prefs);
          writeDesktopPrefs(prefs);
        }
      }
    }).catch(() => {});
    if (host.getDesktopAutostart) {
      void host.getDesktopAutostart().then((status) => {
        if (!active || status === null) return;
        setAutostartSupported(status.supported);
        setAutostartEnabled(status.enabled);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [host]);

  const updateDesktop = (patch: Partial<typeof desktopPrefs>) => {
    setDesktopError(null);
    const next = { ...desktopPrefs, ...patch };
    setDesktopPrefs(next);
    writeDesktopPrefs(patch);
    if (!isDesktopHost(host)) return;
    const generation = ++desktopWriteGen.current;
    void persistUpdatePreference(host, patch).then(
      () => { confirmedPrefs.current = { ...confirmedPrefs.current, ...patch }; },
      async () => {
        if (generation !== desktopWriteGen.current) return;
        const native = await host.readDesktopPrefs().catch(() => null);
        if (generation !== desktopWriteGen.current) return;
        if (native !== null) confirmedPrefs.current = { ...confirmedPrefs.current, ...native };
        const restored = confirmedPrefs.current;
        writeDesktopPrefs(restored);
        setDesktopPrefs(restored);
        setDesktopError(t('st.about.prefsSaveFailed'));
      },
    );
  };

  const toggleAutostart = (checked: boolean) => {
    if (!isDesktopHost(host) || !host.setDesktopAutostart || autostartBusy) return;
    const previous = autostartEnabled;
    setDesktopError(null);
    setAutostartEnabled(checked);
    setAutostartBusy(true);
    void host.setDesktopAutostart(checked)
      .then((status) => {
        setAutostartSupported(status.supported);
        setAutostartEnabled(status.enabled);
      })
      .catch(() => {
        setAutostartEnabled(previous);
        setDesktopError(t('st.about.prefsSaveFailed'));
      })
      .finally(() => {
        setAutostartBusy(false);
      });
  };

  const timelineModified =
    settings.timelineCrossThread !== DEFAULT_TIMELINE_CROSS_THREAD ||
    settings.timelineRoomMessage !== DEFAULT_TIMELINE_ROOM_MESSAGE ||
    settings.timelineMidTurnProse !== DEFAULT_TIMELINE_MID_TURN_PROSE ||
    settings.timelineSettledErrors !== DEFAULT_TIMELINE_SETTLED_ERRORS ||
    settings.timelineExpandActiveSteps !== DEFAULT_TIMELINE_EXPAND_ACTIVE_STEPS ||
    settings.foldSteps !== false;

  const resetTimelineDefaults = () => {
    writeSettings({
      timelineCrossThread: DEFAULT_TIMELINE_CROSS_THREAD,
      timelineRoomMessage: DEFAULT_TIMELINE_ROOM_MESSAGE,
      timelineMidTurnProse: DEFAULT_TIMELINE_MID_TURN_PROSE,
      timelineSettledErrors: DEFAULT_TIMELINE_SETTLED_ERRORS,
      timelineExpandActiveSteps: DEFAULT_TIMELINE_EXPAND_ACTIVE_STEPS,
      foldSteps: false,
    });
  };

  return (
    <>
      <SectionCard id="st-card-language" title={t('st.language.regionTitle')}>
        <SettingsBox>
          <SettingField label={t('st.language.title')} labelId="language-label">
            <SettingsSegmented<Locale>
              ariaLabelledBy="language-label"
              dataAttr="data-locale-choice"
              value={locale}
              onChange={setLocale}
              choices={[{ value: 'en', label: 'English' }, { value: 'zh', label: '中文' }]}
            />
          </SettingField>
        </SettingsBox>
      </SectionCard>

      <SectionCard id="st-card-composer" title={t('st.composer.title')} scope="app">
        <SettingsBox>
          {coarsePointer ? null : (
            <SettingField
              label={t('st.composer.sendShortcut')}
              labelId="send-shortcut-label"
              help={
                <span data-send-shortcut-help={settings.sendShortcut}>
                  {t(settings.sendShortcut === 'cmd-enter' ? 'st.composer.shortcutCmdEnterHint' : 'st.composer.shortcutEnterHint')}
                </span>
              }
            >
              <SettingsSelect<SendShortcut>
                id="send-shortcut-select"
                ariaLabel={t('st.composer.sendShortcut')}
                value={settings.sendShortcut}
                onChange={(value) => { writeSettings({ sendShortcut: value }); }}
                choices={[
                  { value: 'enter', label: t('st.composer.shortcutEnter') },
                  { value: 'cmd-enter', label: t('st.composer.shortcutCmdEnter') },
                ]}
              />
            </SettingField>
          )}
          <div className="space-y-1">
            <AppendTimingField />
            <SpacePrefOrigin item="defaultAppendTiming" label={t('st.communication.appendTimingTitle')} />
          </div>
          <SettingField label={t('st.composer.persistDrafts')} help={t('st.composer.persistDraftsHint')}>
            <button
              type="button"
              className={SECONDARY_BUTTON}
              data-composer-clear-drafts
              onClick={() => setConfirmClearDrafts(true)}
            >
              {t('st.composer.clearDrafts')}
            </button>
            <Toggle
              layout="bare"
              label={t('st.composer.persistDrafts')}
              checked={settings.draftPersistence}
              onChange={(checked) => {
                writeSettings({ draftPersistence: checked });
              }}
            />
          </SettingField>
        </SettingsBox>
      </SectionCard>

      <SectionCard
        id="st-card-timeline"
        title={t('st.timeline.title')}
        scope="app"
        actions={timelineModified ? (
          <button
            type="button"
            className={SECONDARY_BUTTON}
            data-timeline-restore-defaults
            onClick={resetTimelineDefaults}
          >
            {t('st.timeline.restoreDefaults')}
          </button>
        ) : undefined}
      >
        <SettingsBox>
          <SettingField
            label={t('st.timeline.crossThread')}
            labelId="timeline-cross-thread-label"
            help={t('st.timeline.crossThreadHint')}
          >
            <SettingsSegmented<TimelineCrossThreadDisplay>
              ariaLabelledBy="timeline-cross-thread-label"
              dataAttr="data-timeline-cross-thread-choice"
              value={settings.timelineCrossThread}
              onChange={(value) => { writeSettings({ timelineCrossThread: value }); }}
              choices={[
                { value: 'bubble', label: t('st.timeline.crossThread.bubble') },
                { value: 'line', label: t('st.timeline.crossThread.line') },
                { value: 'fold', label: t('st.timeline.crossThread.fold') },
              ]}
            />
          </SettingField>
          <SettingField
            label={t('st.timeline.roomMessage')}
            labelId="timeline-room-message-label"
            help={t('st.timeline.roomMessageHint')}
          >
            <SettingsSegmented<TimelineRoomMessageDisplay>
              ariaLabelledBy="timeline-room-message-label"
              dataAttr="data-timeline-room-message-choice"
              value={settings.timelineRoomMessage}
              onChange={(value) => { writeSettings({ timelineRoomMessage: value }); }}
              choices={[
                { value: 'line', label: t('st.timeline.roomMessage.line') },
                { value: 'fold', label: t('st.timeline.roomMessage.fold') },
              ]}
            />
          </SettingField>
          <SettingField
            label={t('st.timeline.midTurnProse')}
            labelId="timeline-mid-turn-prose-label"
            help={t('st.timeline.midTurnProseHint')}
          >
            <SettingsSegmented<TimelineMidTurnProseDisplay>
              ariaLabelledBy="timeline-mid-turn-prose-label"
              dataAttr="data-timeline-mid-turn-prose-choice"
              value={settings.timelineMidTurnProse}
              onChange={(value) => { writeSettings({ timelineMidTurnProse: value }); }}
              choices={[
                { value: 'expose', label: t('st.timeline.midTurnProse.expose') },
                { value: 'fold', label: t('st.timeline.midTurnProse.fold') },
              ]}
            />
          </SettingField>
          <SettingField
            label={t('st.timeline.settledErrors')}
            labelId="timeline-settled-errors-label"
            help={t('st.timeline.settledErrorsHint')}
          >
            <SettingsSegmented<TimelineSettledErrorsDisplay>
              ariaLabelledBy="timeline-settled-errors-label"
              dataAttr="data-timeline-settled-errors-choice"
              value={settings.timelineSettledErrors}
              onChange={(value) => { writeSettings({ timelineSettledErrors: value }); }}
              choices={[
                { value: 'badge', label: t('st.timeline.settledErrors.badge') },
                { value: 'quiet', label: t('st.timeline.settledErrors.quiet') },
              ]}
            />
          </SettingField>
          <div data-setting-timeline-expand-active-steps>
            <SettingField
              label={t('st.timeline.expandActiveSteps')}
              help={t('st.timeline.expandActiveStepsHint')}
            >
              <Toggle
                layout="bare"
                label={t('st.timeline.expandActiveSteps')}
                checked={settings.timelineExpandActiveSteps}
                onChange={(checked) => { writeSettings({ timelineExpandActiveSteps: checked }); }}
              />
            </SettingField>
          </div>
          <div className="space-y-1">
            <SettingField label={t('st.transcript.foldSteps')} help={t('st.transcript.foldStepsHint')}>
              <Toggle
                layout="bare"
                label={t('st.transcript.foldSteps')}
                checked={settings.foldSteps}
                onChange={(checked) => { writeSettings({ foldSteps: checked }); }}
              />
            </SettingField>
            <SpacePrefOrigin item="foldSteps" label={t('st.transcript.foldSteps')} />
          </div>
        </SettingsBox>
      </SectionCard>

      <SectionCard id="st-card-ui-behavior" title={t('st.uiBehavior.title')} scope="app">
        <SettingsBox>
          <div data-setting-rail-open>
            <SettingField label={t('st.layout.railOpenByDefault')} help={t('st.layout.railOpenByDefaultHint')}>
              <Toggle
                layout="bare"
                label={t('st.layout.railOpenByDefault')}
                checked={settings.railOpenByDefault}
                // The rail's last open/closed choice is remembered and wins over
                // this default, so flipping the default has to move that choice
                // too or the switch would appear to do nothing.
                onChange={(checked) => { writeSettings({ railOpenByDefault: checked }); writeLayoutPreferences({ railOpen: checked }); }}
              />
            </SettingField>
          </div>
          {phoneMode ? (
            <div data-setting-phone-terminal>
              <SettingField label={t('st.layout.phoneTerminal')} help={t('st.layout.phoneTerminalHint')}>
                <Toggle
                  layout="bare"
                  label={t('st.layout.phoneTerminal')}
                  checked={settings.showTerminalOnPhone}
                  onChange={(checked) => { writeSettings({ showTerminalOnPhone: checked }); }}
                />
              </SettingField>
            </div>
          ) : null}
          {/* The /new worktree opt-in's "don't ask again" lands back here. */}
          <div data-setting-worktree-confirm className="space-y-1">
            <SettingField label={t('st.composer.worktreeConfirm')} help={t('st.composer.worktreeConfirmHint')}>
              <Toggle
                layout="bare"
                label={t('st.composer.worktreeConfirm')}
                checked={!settings.worktreeSkipConfirm}
                onChange={(checked) => { writeSettings({ worktreeSkipConfirm: !checked }); }}
              />
            </SettingField>
            <SpacePrefOrigin item="worktreeSkipConfirm" label={t('st.composer.worktreeConfirm')} />
          </div>
        </SettingsBox>
      </SectionCard>

      {isDesktop ? (
        <SectionCard id="st-card-desktop" title={t('st.desktop.title')} effect="desktop" scope="app">
          {/* System notifications live on Notifications & messages. */}
          <SettingsBox>
            <SettingField
              label={t('st.desktop.closeQuestion')}
              labelId="desktop-close-label"
              help={t(desktopPrefs.closeToTray ? 'st.desktop.trayDesc' : 'st.desktop.quitDesc')}
            >
              <SettingsSegmented<'tray' | 'quit'>
                ariaLabelledBy="desktop-close-label"
                dataAttr="data-desktop-close-choice"
                value={desktopPrefs.closeToTray ? 'tray' : 'quit'}
                onChange={(choice) => { updateDesktop({ closeToTray: choice === 'tray' }); }}
                choices={[
                  { value: 'tray', label: t('st.desktop.tray') },
                  { value: 'quit', label: t('st.desktop.quit') },
                ]}
              />
            </SettingField>
            {autostartSupported && autostartEnabled !== null ? (
              <div data-setting-desktop-autostart>
                <SettingField label={t('st.desktop.autostart')} help={t('st.desktop.autostartDesc')}>
                  <Toggle
                    layout="bare"
                    label={t('st.desktop.autostart')}
                    checked={autostartEnabled}
                    disabled={autostartBusy}
                    onChange={toggleAutostart}
                  />
                </SettingField>
              </div>
            ) : null}
          </SettingsBox>
          {desktopError === null ? null : (
            <div className="mt-3">
              <FeedbackLine feedback={{ tone: 'error', text: desktopError }} />
            </div>
          )}
        </SectionCard>
      ) : null}

      {confirmClearDrafts ? (
        <ConfirmDialog
          open
          overlayId="confirm-clear-drafts"
          title={t('st.composer.clearDraftsConfirmTitle')}
          body={t('st.composer.clearDraftsConfirmBody')}
          confirmLabel={t('st.composer.clearDrafts')}
          tone="danger"
          onCancel={() => { setConfirmClearDrafts(false); }}
          onConfirm={() => {
            clearStoredDrafts();
            setConfirmClearDrafts(false);
          }}
        />
      ) : null}
    </>
  );
}
