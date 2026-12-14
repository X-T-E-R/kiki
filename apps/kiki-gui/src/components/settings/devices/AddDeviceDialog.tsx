import { useCallback, useEffect, useRef, useState } from 'react';

import type { PersonalSyncInvite } from '@kiki/protocol';
import { errorText } from '@kiki/session-core/i18n';
import { timeUntil } from '@kiki/session-core/util/time';

import { useI18n } from '../../../i18n';
import type { KikiClient } from '../../../lib/client';
import { formatSasDisplay, personalSyncApi, personalSyncQrImage } from '../../../lib/personalSync';
import { Dialog, DIALOG_PANEL_BASE, DIALOG_PANEL_SIZES, DialogTitle } from '../../Dialog';
import { FeedbackLine, Hint, type Feedback } from '../../controls';
import { Icon } from '../../icons';
import { DANGER_GHOST_BUTTON, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../ui';
import { CopyField } from '../remote/parts';

export function AddDeviceDialog({
  client,
  onCreated,
  onCancelled,
  onClose,
}: {
  readonly client: KikiClient;
  readonly onCreated?: (invite: PersonalSyncInvite) => void;
  readonly onCancelled?: (inviteId: string) => void;
  readonly onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [invite, setInvite] = useState<PersonalSyncInvite | null>(null);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;

  const createInvite = useCallback(async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const created = await personalSyncApi(client).createInvite();
      setInvite(created);
      onCreatedRef.current?.(created);
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setLoading(false);
    }
  }, [client, locale]);

  useEffect(() => {
    void createInvite();
  }, [createInvite]);

  const cancelInvite = async () => {
    if (invite === null || cancelling) return;
    setCancelling(true);
    setFeedback(null);
    try {
      await personalSyncApi(client).cancelInvite(invite.inviteId);
      onCancelled?.(invite.inviteId);
      onClose();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
      setCancelling(false);
    }
  };

  const qrSrc = invite === null ? undefined : personalSyncQrImage(invite.joinUri);

  return (
    <Dialog
      onClose={onClose}
      ariaLabel={t('st.devices.addDeviceTitle')}
      overlayId="personal-sync-add-device"
      panelClassName={`${DIALOG_PANEL_BASE} ${DIALOG_PANEL_SIZES.sm} max-h-[85dvh] overflow-y-auto`}
    >
      <div className="space-y-4" data-devices-invite-dialog>
        <div className="flex items-start justify-between gap-3">
          <DialogTitle className="font-sans text-[18px] leading-[26px] font-bold text-ink">
            {t('st.devices.addDeviceTitle')}
          </DialogTitle>
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        {loading ? (
          <p role="status" className="py-6 text-[13px] text-ink-soft">{t('st.devices.inviteLoading')}</p>
        ) : null}

        {invite !== null ? (
          <div className="space-y-4">
            <div className="flex flex-col items-center gap-3 rounded-xl border border-hairline bg-ink/[0.02] p-4 sm:flex-row sm:items-center">
              {qrSrc !== undefined ? (
                <img
                  src={qrSrc}
                  alt={t('st.devices.inviteQrAlt')}
                  width={132}
                  height={132}
                  data-devices-invite-qr
                  className="h-[132px] w-[132px] shrink-0 rounded-lg border border-hairline bg-[#fbfaf6] p-1.5"
                />
              ) : null}
              <div className="min-w-0 flex-1 space-y-1.5 text-center sm:text-left">
                <p className="text-[12px] text-ink-soft">{t('st.devices.inviteChallengeLabel')}</p>
                <p
                  data-devices-invite-sas
                  className="font-mono text-[24px] leading-8 font-bold tracking-[0.16em] tabular-nums text-ink"
                >
                  {formatSasDisplay(invite.sasCode)}
                </p>
                <Hint>{t('st.devices.inviteChallengeHint')}</Hint>
                {invite.expiresAt ? (
                  <p className="text-[11.5px] text-ink-faint">
                    {t('st.devices.inviteExpires', { time: timeUntil(invite.expiresAt, locale) })}
                  </p>
                ) : null}
              </div>
            </div>

            <CopyField
              id="personal-sync-invite-uri"
              label={t('st.devices.inviteLinkLabel')}
              value={invite.joinUri}
              copyLabel={t('st.devices.copy')}
              copiedLabel={t('st.devices.copied')}
              hint={t('st.devices.inviteLinkHint')}
              dataAttr="data-devices-invite-uri"
            />
          </div>
        ) : null}

        {feedback !== null ? <FeedbackLine feedback={feedback} /> : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <div>
            {invite !== null ? (
              <button
                type="button"
                data-devices-invite-cancel
                disabled={cancelling}
                onClick={() => { void cancelInvite(); }}
                className={DANGER_GHOST_BUTTON}
              >
                {cancelling ? t('st.devices.cancellingInvite') : t('st.devices.cancelInvite')}
              </button>
            ) : !loading ? (
              <button
                type="button"
                onClick={() => { void createInvite(); }}
                className={SECONDARY_BUTTON}
              >
                {t('common.retry')}
              </button>
            ) : null}
          </div>
          <button
            type="button"
            data-devices-invite-close
            onClick={onClose}
            className={PRIMARY_BUTTON}
          >
            {t('st.devices.close')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
