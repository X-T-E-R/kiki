import { useId, useState } from 'react';

import { errorText } from '@kiki/session-core/i18n';

import { useI18n } from '../../../i18n';
import type { KikiClient } from '../../../lib/client';
import {
  SELF_HOST_STORE_COMMAND,
  isValidStoreUrl,
  parseJoinUriMeta,
  personalSyncApi,
} from '../../../lib/personalSync';
import { FeedbackLine, type Feedback } from '../../controls';
import { INPUT, PRIMARY_BUTTON } from '../../ui';
import { CardActions, SettingField, SettingsBox } from '../fields';
import { SectionCard } from '../SectionCard';
import { FieldIssue, SettingsTabs } from '../SettingsPrimitives';
import { CopyField } from '../remote/parts';

export interface SubmittedJoinSession {
  readonly deviceId: string;
  readonly vaultId: string;
  readonly phase: 'awaiting_approval' | 'awaiting_confirm';
  readonly sasConfirmCode?: string;
  readonly storeUrl?: string;
}

type OnboardTab = 'enable' | 'join';
const ONBOARD_TABS: readonly OnboardTab[] = ['enable', 'join'];

export function DevicesOnboarding({
  client,
  onInitialized,
  onJoinSubmitted,
}: {
  readonly client: KikiClient;
  readonly onInitialized: () => Promise<void>;
  readonly onJoinSubmitted: (session: SubmittedJoinSession) => void;
}) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<OnboardTab>('enable');

  const storeUrlId = useId();
  const spaceIdInputId = useId();
  const initLabelId = useId();
  const joinUriId = useId();
  const joinLabelId = useId();

  const [storeUrl, setStoreUrl] = useState('');
  const [spaceIdsText, setSpaceIdsText] = useState('main');
  const [deviceLabel, setDeviceLabel] = useState('');
  const [storeUrlIssue, setStoreUrlIssue] = useState<string | null>(null);
  const [initBusy, setInitBusy] = useState(false);
  const [initFeedback, setInitFeedback] = useState<Feedback>(null);

  const [joinUri, setJoinUri] = useState('');
  const [joinLabel, setJoinLabel] = useState('');
  const [joinUriIssue, setJoinUriIssue] = useState<string | null>(null);
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinFeedback, setJoinFeedback] = useState<Feedback>(null);

  const submitInit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (initBusy) return;
    const trimmedUrl = storeUrl.trim();
    if (!isValidStoreUrl(trimmedUrl)) {
      setStoreUrlIssue(t('st.devices.storeUrlRequired'));
      return;
    }
    setStoreUrlIssue(null);
    setInitFeedback(null);
    const spaceIds = spaceIdsText
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    const resolvedSpaces = spaceIds.length > 0 ? spaceIds : ['main'];
    const trimmedLabel = deviceLabel.trim();

    setInitBusy(true);
    try {
      await personalSyncApi(client).init({
        storeUrl: trimmedUrl,
        spaceIds: resolvedSpaces,
        ...(trimmedLabel === '' ? {} : { deviceLabel: trimmedLabel }),
      });
      await onInitialized();
    } catch (error: unknown) {
      setInitFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setInitBusy(false);
    }
  };

  const submitJoin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (joinBusy) return;
    const trimmedUri = joinUri.trim();
    const parsed = parseJoinUriMeta(trimmedUri);
    if (parsed === null) {
      setJoinUriIssue(t('st.devices.joinUriInvalid'));
      return;
    }
    setJoinUriIssue(null);
    setJoinFeedback(null);
    const trimmedLabel = joinLabel.trim();

    setJoinBusy(true);
    try {
      const result = await personalSyncApi(client).join({
        joinUri: trimmedUri,
        ...(trimmedLabel === '' ? {} : { deviceLabel: trimmedLabel }),
      });
      onJoinSubmitted({
        deviceId: result.deviceId,
        vaultId: result.vaultId,
        phase: 'awaiting_approval',
        sasConfirmCode: result.sasConfirmCode,
        storeUrl: parsed.storeUrl,
      });
    } catch (error: unknown) {
      setJoinFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setJoinBusy(false);
    }
  };

  return (
    <SectionCard id="st-card-devices-overview" title={t('st.devices.listTitle')} scope="server">
      <div className="space-y-4" data-devices-onboarding>
        <SettingsTabs<OnboardTab>
          tabs={ONBOARD_TABS}
          current={tab}
          ariaLabel={t('st.devices.listTitle')}
          dataAttr="data-devices-onboard-tab"
          labelOf={(item) => t(item === 'enable' ? 'st.devices.enableSyncTitle' : 'st.devices.joinExistingTitle')}
          onSelect={(next) => { setTab(next); }}
        />

        {tab === 'enable' ? (
          <form onSubmit={(event) => { void submitInit(event); }} data-devices-init-form>
            <SettingsBox>
              <SettingField
                label={t('st.devices.storeUrlLabel')}
                htmlFor={storeUrlId}
                help={t('st.devices.storeUrlHelp')}
                layout="stack"
              >
                <input
                  id={storeUrlId}
                  data-devices-store-url
                  type="url"
                  value={storeUrl}
                  placeholder={t('st.devices.storeUrlPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={initBusy}
                  onChange={(event) => {
                    setStoreUrl(event.target.value);
                    if (storeUrlIssue !== null) setStoreUrlIssue(null);
                  }}
                  className={INPUT}
                />
                <FieldIssue id={`${storeUrlId}-issue`} text={storeUrlIssue} />
              </SettingField>

              <SettingField
                label={t('st.devices.spaceIdLabel')}
                htmlFor={spaceIdInputId}
                help={t('st.devices.spaceIdHelp')}
                layout="stack"
              >
                <input
                  id={spaceIdInputId}
                  data-devices-space-ids
                  type="text"
                  value={spaceIdsText}
                  placeholder={t('st.devices.spaceIdPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={initBusy}
                  onChange={(event) => { setSpaceIdsText(event.target.value); }}
                  className={INPUT}
                />
              </SettingField>

              <SettingField
                label={t('st.devices.deviceLabel')}
                htmlFor={initLabelId}
                layout="stack"
              >
                <input
                  id={initLabelId}
                  data-devices-init-label
                  type="text"
                  value={deviceLabel}
                  placeholder={t('st.devices.deviceLabelPlaceholder')}
                  autoComplete="off"
                  disabled={initBusy}
                  onChange={(event) => { setDeviceLabel(event.target.value); }}
                  className={INPUT}
                />
              </SettingField>

              <div>
                <CopyField
                  id="devices-self-host-cmd"
                  label={t('st.devices.selfHostCommandLabel')}
                  value={SELF_HOST_STORE_COMMAND}
                  copyLabel={t('st.devices.copy')}
                  copiedLabel={t('st.devices.copied')}
                  hint={t('st.devices.selfHostCommandHint')}
                  dataAttr="data-devices-self-host-cmd"
                />
              </div>
            </SettingsBox>

            {initFeedback !== null ? <div className="mt-2"><FeedbackLine feedback={initFeedback} /></div> : null}

            <CardActions>
              <button
                type="submit"
                data-devices-init-submit
                disabled={initBusy}
                className={PRIMARY_BUTTON}
              >
                {initBusy ? t('st.devices.enabling') : t('st.devices.enableSyncAction')}
              </button>
            </CardActions>
          </form>
        ) : (
          <form onSubmit={(event) => { void submitJoin(event); }} data-devices-join-form>
            <SettingsBox>
              <SettingField
                label={t('st.devices.joinUriLabel')}
                htmlFor={joinUriId}
                layout="stack"
              >
                <input
                  id={joinUriId}
                  data-devices-join-uri
                  type="text"
                  value={joinUri}
                  placeholder={t('st.devices.joinUriPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={joinBusy}
                  onChange={(event) => {
                    setJoinUri(event.target.value);
                    if (joinUriIssue !== null) setJoinUriIssue(null);
                  }}
                  className={`${INPUT} font-mono`}
                />
                <FieldIssue id={`${joinUriId}-issue`} text={joinUriIssue} />
              </SettingField>

              <SettingField
                label={t('st.devices.deviceLabel')}
                htmlFor={joinLabelId}
                layout="stack"
              >
                <input
                  id={joinLabelId}
                  data-devices-join-label
                  type="text"
                  value={joinLabel}
                  placeholder={t('st.devices.joinDeviceLabelPlaceholder')}
                  autoComplete="off"
                  disabled={joinBusy}
                  onChange={(event) => { setJoinLabel(event.target.value); }}
                  className={INPUT}
                />
              </SettingField>
            </SettingsBox>

            {joinFeedback !== null ? <div className="mt-2"><FeedbackLine feedback={joinFeedback} /></div> : null}

            <CardActions>
              <button
                type="submit"
                data-devices-join-submit
                disabled={joinBusy}
                className={PRIMARY_BUTTON}
              >
                {joinBusy ? t('st.devices.joinSubmitting') : t('st.devices.joinAction')}
              </button>
            </CardActions>
          </form>
        )}
      </div>
    </SectionCard>
  );
}
