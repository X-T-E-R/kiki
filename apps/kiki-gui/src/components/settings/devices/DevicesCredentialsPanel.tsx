import { useContext, useEffect, useId, useState } from 'react';

import type { PersonalSyncDeviceStatus, PersonalSyncStatus } from '@kiki/protocol';
import { errorText } from '@kiki/session-core/i18n';

import { useI18n } from '../../../i18n';
import type { KikiClient } from '../../../lib/client';
import { formatShortId, personalSyncApi } from '../../../lib/personalSync';
import { ConfirmDialog } from '../../ConfirmDialog';
import { FeedbackLine, Hint, type Feedback } from '../../controls';
import { Icon } from '../../icons';
import { INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../ui';
import { SettingsCardMountContext, SettingsFlashContext } from '../SectionCard';
import { TEXT_BUTTON } from '../SettingsPrimitives';

type CredentialShare = PersonalSyncStatus['credentialShares'][number];

export function DevicesCredentialsPanel({
  client,
  devices,
  shares,
  onMutated,
}: {
  readonly client: KikiClient;
  readonly devices: readonly PersonalSyncDeviceStatus[];
  readonly shares: readonly CredentialShare[];
  readonly onMutated: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const flashId = useContext(SettingsFlashContext);
  const onCardMount = useContext(SettingsCardMountContext);
  const cardId = 'st-card-devices-credentials';

  const [open, setOpen] = useState(false);
  const [editingCredentialId, setEditingCredentialId] = useState<string | null>(null);
  const [draftDeviceIds, setDraftDeviceIds] = useState<readonly string[]>([]);
  const [addingNew, setAddingNew] = useState(false);
  const [newCredentialId, setNewCredentialId] = useState('');
  const [newDeviceIds, setNewDeviceIds] = useState<readonly string[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<{ credentialId: string; deviceId: string; deviceName: string } | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const newCredInputId = useId();

  useEffect(() => {
    onCardMount?.(cardId);
  }, [onCardMount]);

  useEffect(() => {
    if (flashId === cardId) setOpen(true);
  }, [flashId]);

  const activeDevices = devices.filter((device) => device.state === 'active');
  const deviceLabel = (deviceId: string) => {
    const found = devices.find((entry) => entry.deviceId === deviceId);
    if (found?.label !== undefined && found.label.trim() !== '') return found.label.trim();
    return formatShortId(deviceId);
  };

  const toggleId = (list: readonly string[], deviceId: string): readonly string[] =>
    list.includes(deviceId) ? list.filter((id) => id !== deviceId) : [...list, deviceId];

  const beginEdit = (share: CredentialShare) => {
    if (editingCredentialId === share.credentialId) {
      setEditingCredentialId(null);
      return;
    }
    setEditingCredentialId(share.credentialId);
    setDraftDeviceIds(share.authorizedDeviceIds);
    setFeedback(null);
  };

  const saveGrant = async (credentialId: string, authorizedDeviceIds: readonly string[], scopeFingerprint?: string) => {
    if (busyKey !== null || authorizedDeviceIds.length === 0) return;
    setBusyKey(`grant:${credentialId}`);
    setFeedback(null);
    try {
      await personalSyncApi(client).grantCredential({
        credentialId,
        authorizedDeviceIds: [...authorizedDeviceIds],
        ...(scopeFingerprint === undefined ? {} : { scopeFingerprint }),
      });
      setEditingCredentialId(null);
      setAddingNew(false);
      setNewCredentialId('');
      setNewDeviceIds([]);
      setFeedback({ tone: 'success', text: t('st.devices.credentialGranted') });
      await onMutated();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setBusyKey(null);
    }
  };

  const rotate = async (credentialId: string) => {
    if (busyKey !== null) return;
    setBusyKey(`rotate:${credentialId}`);
    setFeedback(null);
    try {
      await personalSyncApi(client).rotateCredential(credentialId);
      setFeedback({ tone: 'success', text: t('st.devices.credentialRotated') });
      await onMutated();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setBusyKey(null);
    }
  };

  const confirmRevoke = async () => {
    if (revokeTarget === null || busyKey !== null) return;
    setBusyKey(`revoke:${revokeTarget.credentialId}:${revokeTarget.deviceId}`);
    setFeedback(null);
    try {
      await personalSyncApi(client).revokeCredential({
        credentialId: revokeTarget.credentialId,
        deviceId: revokeTarget.deviceId,
      });
      setRevokeTarget(null);
      setFeedback({ tone: 'success', text: t('st.devices.credentialRevoked') });
      await onMutated();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section
      id="st-card-devices-credentials"
      data-settings-card={cardId}
      className={`scroll-mt-4 border-t border-hairline pt-5 ${flashId === cardId ? 'settings-card-flash' : ''}`}
    >
      <details
        data-devices-credentials-fold
        open={open}
        onToggle={(event) => { setOpen(event.currentTarget.open); }}
      >
        <summary className="-ml-1 flex min-h-8 cursor-pointer list-none select-none items-center justify-between gap-3 rounded px-1 outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-1.5 text-[14px] leading-5 font-bold text-ink">
            <Icon
              name="chevron"
              size={12}
              className="shrink-0 text-ink-faint transition-transform duration-[var(--kiki-motion-quick)] ease-out [details[open]>summary_&]:rotate-90 motion-reduce:transition-none"
            />
            {t('st.devices.credentialsTitle')}
          </span>
          <span className="shrink-0 text-[12px] text-ink-faint tabular-nums">
            {t('st.devices.credentialsSummary', { count: shares.length })}
          </span>
        </summary>

        <div className="mt-3 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-1">
              <Hint>{t('st.devices.credentialsHint')}</Hint>
              <p className="inline-flex items-center gap-1.5 text-[12px] text-ink-faint">
                <Icon name="lock" size={12} className="shrink-0" />
                <span>{t('st.devices.credentialNoPlaintext')}</span>
              </p>
            </div>
            {activeDevices.length > 0 ? (
              <button
                type="button"
                data-devices-credential-add-toggle
                onClick={() => { setAddingNew((current) => !current); setFeedback(null); }}
                className={SECONDARY_BUTTON}
              >
                {t('st.devices.credentialAddButton')}
              </button>
            ) : null}
          </div>

          {addingNew ? (
            <div
              data-devices-credential-add-form
              className="space-y-3 rounded-lg border border-hairline bg-ink/[0.02] p-3.5"
            >
              <p className="text-[13px] font-bold text-ink">{t('st.devices.credentialAddTitle')}</p>
              <div className="space-y-1">
                <label htmlFor={newCredInputId} className="block text-[12px] text-ink-soft">
                  {t('st.devices.credentialAddIdLabel')}
                </label>
                <input
                  id={newCredInputId}
                  data-devices-credential-new-id
                  type="text"
                  value={newCredentialId}
                  placeholder={t('st.devices.credentialAddIdPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => { setNewCredentialId(event.target.value); }}
                  className={`${INPUT} font-mono`}
                />
              </div>
              <fieldset className="space-y-1.5">
                <legend className="text-[12px] text-ink-soft">{t('st.devices.credentialSelectDevices')}</legend>
                <div className="flex flex-wrap gap-2">
                  {activeDevices.map((device) => (
                    <label
                      key={device.deviceId}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-hairline bg-paper px-2.5 py-1.5 text-[12px] text-ink"
                    >
                      <input
                        type="checkbox"
                        checked={newDeviceIds.includes(device.deviceId)}
                        onChange={() => { setNewDeviceIds((current) => toggleId(current, device.deviceId)); }}
                        data-credential-new-device={device.deviceId}
                      />
                      <span>{deviceLabel(device.deviceId)}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-devices-credential-new-submit
                  disabled={busyKey !== null || newCredentialId.trim() === '' || newDeviceIds.length === 0}
                  onClick={() => { void saveGrant(newCredentialId.trim(), newDeviceIds); }}
                  className={PRIMARY_BUTTON}
                >
                  {t('st.devices.credentialGrantSave')}
                </button>
                <button
                  type="button"
                  onClick={() => { setAddingNew(false); }}
                  className={SECONDARY_BUTTON}
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          ) : null}

          {shares.length === 0 ? (
            <p className="text-[12.5px] text-ink-faint">{t('st.devices.credentialsEmpty')}</p>
          ) : (
            <ul className="divide-y divide-hairline rounded-lg border border-hairline bg-paper">
              {shares.map((share) => {
                const editing = editingCredentialId === share.credentialId;
                const scopeDrifted = share.currentScopeFingerprint !== undefined
                  && share.currentScopeFingerprint !== ''
                  && share.currentScopeFingerprint !== share.scopeFingerprint;
                return (
                  <li
                    key={share.credentialId}
                    data-device-credential={share.credentialId}
                    className="space-y-2.5 px-3 py-3"
                  >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-[13px] font-normal text-ink">{share.credentialId}</span>
                          {share.revision ? (
                            <span className="rounded bg-ink/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-ink-soft">
                              {t('st.devices.credentialRevision', { revision: share.revision })}
                            </span>
                          ) : null}
                          {share.granterDeviceId ? (
                            <span
                              data-credential-granter={share.credentialId}
                              className="text-[11.5px] text-ink-faint"
                            >
                              {t('st.devices.credentialGranter', { device: deviceLabel(share.granterDeviceId) })}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-[12px] text-ink-faint">
                          {t('st.devices.credentialRevokeNote')}
                        </p>
                        {scopeDrifted ? (
                          <p
                            data-credential-scope-drift={share.credentialId}
                            className="mt-1 flex items-start gap-1.5 text-[12px] text-attention"
                          >
                            <Icon name="warning" size={12} className="mt-[3px] shrink-0" />
                            <span>{t('st.devices.credentialScopeDrift')}</span>
                          </p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          data-credential-edit={share.credentialId}
                          onClick={() => { beginEdit(share); }}
                          className={SECONDARY_BUTTON}
                        >
                          {t('st.devices.credentialGrant')}
                        </button>
                        <button
                          type="button"
                          data-credential-rotate={share.credentialId}
                          disabled={busyKey === `rotate:${share.credentialId}`}
                          onClick={() => { void rotate(share.credentialId); }}
                          className={SECONDARY_BUTTON}
                        >
                          {t('st.devices.credentialRotate')}
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11.5px] text-ink-faint">{t('st.devices.credentialAuthorized')}:</span>
                      {share.authorizedDeviceIds.map((deviceId) => {
                        const name = deviceLabel(deviceId);
                        return (
                          <span
                            key={deviceId}
                            data-credential-authorized-device={`${share.credentialId}:${deviceId}`}
                            className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-canvas px-2 py-0.5 text-[12px] text-ink"
                          >
                            <span>{name}</span>
                            <span className="h-3 w-px bg-hairline" aria-hidden="true" />
                            <button
                              type="button"
                              data-credential-revoke={`${share.credentialId}:${deviceId}`}
                              onClick={() => { setRevokeTarget({ credentialId: share.credentialId, deviceId, deviceName: name }); }}
                              className={`${TEXT_BUTTON} text-[11.5px] text-ink-soft hover:text-danger`}
                            >
                              {t('st.devices.credentialRevoke')}
                            </button>
                          </span>
                        );
                      })}
                    </div>

                    {editing ? (
                      <div className="space-y-2.5 rounded-md border border-hairline bg-ink/[0.02] p-3">
                        <p className="text-[12px] text-ink-soft">{t('st.devices.credentialSelectDevices')}</p>
                        <div className="flex flex-wrap gap-2">
                          {activeDevices.map((device) => (
                            <label
                              key={device.deviceId}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-hairline bg-paper px-2.5 py-1 text-[12px] text-ink"
                            >
                              <input
                                type="checkbox"
                                checked={draftDeviceIds.includes(device.deviceId)}
                                onChange={() => { setDraftDeviceIds((current) => toggleId(current, device.deviceId)); }}
                                data-credential-grant-device={`${share.credentialId}:${device.deviceId}`}
                              />
                              <span>{deviceLabel(device.deviceId)}</span>
                            </label>
                          ))}
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            data-credential-grant-save={share.credentialId}
                            disabled={busyKey !== null || draftDeviceIds.length === 0}
                            onClick={() => { void saveGrant(share.credentialId, draftDeviceIds, share.currentScopeFingerprint); }}
                            className={PRIMARY_BUTTON}
                          >
                            {t('st.devices.credentialGrantSave')}
                          </button>
                          <button
                            type="button"
                            onClick={() => { setEditingCredentialId(null); }}
                            className={SECONDARY_BUTTON}
                          >
                            {t('common.cancel')}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {feedback !== null ? <FeedbackLine feedback={feedback} /> : null}
        </div>
      </details>

      {revokeTarget !== null ? (
        <ConfirmDialog
          open
          overlayId="personal-sync-revoke-credential"
          title={t('st.devices.credentialRevokeConfirmTitle')}
          body={t('st.devices.credentialRevokeConfirmBody', {
            credential: revokeTarget.credentialId,
            device: revokeTarget.deviceName,
          })}
          confirmLabel={t('st.devices.credentialRevoke')}
          tone="danger"
          busy={busyKey !== null}
          confirmData={{ 'data-credential-revoke-confirm': '' }}
          onCancel={() => { setRevokeTarget(null); }}
          onConfirm={() => { void confirmRevoke(); }}
        />
      ) : null}
    </section>
  );
}
