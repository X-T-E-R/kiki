import { useCallback, useEffect, useState } from 'react';

import type { PersonalSyncJoinPreview } from '@kiki/protocol';
import { errorText } from '@kiki/session-core/i18n';

import { useI18n } from '../../../i18n';
import type { KikiClient } from '../../../lib/client';
import { formatSasDisplay, formatShortId, personalSyncApi } from '../../../lib/personalSync';
import { FeedbackLine, Hint, type Feedback } from '../../controls';
import { Icon } from '../../icons';
import { DANGER_GHOST_BUTTON, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../ui';
import { CardActions } from '../fields';
import { SectionCard } from '../SectionCard';
import type { SubmittedJoinSession } from './DevicesOnboarding';

const POLL_INTERVAL_MS = 3_000;

export function PendingJoinFlow({
  client,
  session,
  onApproved,
  onConfirmed,
  onCancelled,
}: {
  readonly client: KikiClient;
  readonly session: SubmittedJoinSession;
  readonly onApproved?: () => Promise<void>;
  readonly onConfirmed: () => Promise<void>;
  readonly onCancelled: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [approvedLocally, setApprovedLocally] = useState(false);
  const [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState<PersonalSyncJoinPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const approved = approvedLocally || session.phase === 'awaiting_confirm';

  const loadPreview = useCallback(async () => {
    setPreviewLoading(true);
    setFeedback(null);
    try {
      const next = await personalSyncApi(client).joinPreview();
      setPreview(next);
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setPreviewLoading(false);
    }
  }, [client, locale]);

  const checkApproval = useCallback(async () => {
    setChecking(true);
    setFeedback(null);
    try {
      const result = await personalSyncApi(client).joinStatus();
      if (result.approved) {
        setApprovedLocally(true);
        if (onApproved !== undefined) await onApproved();
      }
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setChecking(false);
    }
  }, [client, locale, onApproved]);

  useEffect(() => {
    if (approved) {
      void loadPreview();
      return;
    }
    let active = true;
    const poll = () => {
      if (!active) return;
      void personalSyncApi(client)
        .joinStatus()
        .then((result) => {
          if (active && result.approved) {
            setApprovedLocally(true);
            if (onApproved !== undefined) void onApproved();
          }
        })
        .catch(() => {});
    };
    const timer = window.setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [approved, client, loadPreview, onApproved]);

  const confirmJoin = async () => {
    if (confirming) return;
    setConfirming(true);
    setFeedback(null);
    try {
      await personalSyncApi(client).joinConfirm();
      await onConfirmed();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setConfirming(false);
    }
  };

  const cancelJoin = async () => {
    if (cancelling) return;
    setCancelling(true);
    setFeedback(null);
    try {
      await personalSyncApi(client).leave();
      await onCancelled();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setCancelling(false);
    }
  };

  const displaySas = session.sasConfirmCode !== undefined ? formatSasDisplay(session.sasConfirmCode) : '';

  if (!approved) {
    return (
      <SectionCard id="st-card-devices-overview" title={t('st.devices.joinWaitingTitle')} scope="server">
        <div className="space-y-4" data-devices-join-waiting>
          {displaySas !== '' ? (
            <div className="rounded-lg border border-hairline bg-ink/[0.025] px-4 py-3.5">
              <p className="text-[12px] text-ink-soft">{t('st.devices.inviteSasLabel')}</p>
              <p
                data-devices-join-sas
                className="mt-1 font-mono text-[24px] leading-8 font-bold tracking-[0.16em] tabular-nums text-ink"
              >
                {displaySas}
              </p>
            </div>
          ) : null}

          <Hint>{t('st.devices.joinWaitingHint')}</Hint>

          <p className="text-[12px] text-ink-faint font-mono">
            {t('st.devices.deviceIdLabel')}: {formatShortId(session.deviceId)}
          </p>

          {feedback !== null ? <FeedbackLine feedback={feedback} /> : null}

          <CardActions>
            <button
              type="button"
              data-devices-join-check
              disabled={checking || cancelling}
              onClick={() => { void checkApproval(); }}
              className={PRIMARY_BUTTON}
            >
              {t('st.devices.joinCheckStatus')}
            </button>
            <button
              type="button"
              data-devices-join-cancel
              disabled={cancelling}
              onClick={() => { void cancelJoin(); }}
              className={DANGER_GHOST_BUTTON}
            >
              {t('st.devices.joinCancel')}
            </button>
          </CardActions>
        </div>
      </SectionCard>
    );
  }

  return (
    <SectionCard id="st-card-devices-overview" title={t('st.devices.joinPreviewTitle')} scope="server">
      <div className="space-y-5" data-devices-join-preview>
        {previewLoading && preview === null ? (
          <p role="status" className="text-[13px] text-ink-soft">{t('st.devices.joinPreviewLoading')}</p>
        ) : null}

        {preview !== null ? (
          <div className="space-y-4">
            {preview.spaceIds.length > 0 ? (
              <p
                data-devices-preview-spaces
                className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-ink/[0.02] px-3 py-2 text-[12.5px] text-ink"
              >
                <span className="font-bold">
                  {t('st.devices.joinPreviewSpaces', { spaces: preview.spaceIds.join(', ') })}
                </span>
              </p>
            ) : null}
            <PreviewBucket
              attr="receive"
              title={t('st.devices.joinPreviewReceive', { count: preview.toReceive.length })}
              hint={t('st.devices.joinPreviewReceiveHint')}
              emptyText={t('st.devices.joinPreviewEmpty')}
              items={preview.toReceive.map((entry) => ({
                id: entry.unitId,
                path: entry.path,
                tag: entry.domain,
              }))}
            />
            <PreviewBucket
              attr="keep-local"
              title={t('st.devices.joinPreviewKeepLocal', { count: preview.toKeepLocal.length })}
              hint={t('st.devices.joinPreviewKeepLocalHint')}
              emptyText={t('st.devices.joinPreviewEmpty')}
              items={preview.toKeepLocal.map((entry) => ({
                id: entry.unitId,
                path: entry.path,
                tag: entry.domain,
              }))}
            />
            <PreviewBucket
              attr="conflicts"
              tone={preview.conflicts.length > 0 ? 'attention' : 'default'}
              title={t('st.devices.joinPreviewConflicts', { count: preview.conflicts.length })}
              hint={t('st.devices.joinPreviewConflictsHint')}
              emptyText={t('st.devices.joinPreviewEmpty')}
              items={preview.conflicts.map((entry) => ({
                id: entry.unitId,
                path: entry.path ?? entry.unitId,
                tag: entry.domain ?? entry.kind,
              }))}
            />
          </div>
        ) : null}

        {feedback !== null ? <FeedbackLine feedback={feedback} /> : null}

        <CardActions>
          <button
            type="button"
            data-devices-join-confirm
            disabled={confirming || previewLoading || preview === null}
            onClick={() => { void confirmJoin(); }}
            className={PRIMARY_BUTTON}
          >
            {confirming ? t('st.devices.joinConfirming') : t('st.devices.joinConfirmAction')}
          </button>
          {preview === null && !previewLoading ? (
            <button
              type="button"
              onClick={() => { void loadPreview(); }}
              className={SECONDARY_BUTTON}
            >
              {t('common.retry')}
            </button>
          ) : null}
          <button
            type="button"
            data-devices-join-cancel
            disabled={cancelling || confirming}
            onClick={() => { void cancelJoin(); }}
            className={DANGER_GHOST_BUTTON}
          >
            {t('st.devices.joinCancel')}
          </button>
        </CardActions>
      </div>
    </SectionCard>
  );
}

function PreviewBucket({
  attr,
  title,
  hint,
  emptyText,
  items,
  tone = 'default',
}: {
  readonly attr: string;
  readonly title: string;
  readonly hint: string;
  readonly emptyText: string;
  readonly items: readonly { readonly id: string; readonly path: string; readonly tag: string }[];
  readonly tone?: 'default' | 'attention';
}) {
  return (
    <div
      data-devices-preview-bucket={attr}
      className="border-t border-hairline pt-3 first:border-t-0 first:pt-0"
    >
      <div className="flex items-center gap-1.5">
        {tone === 'attention' ? <Icon name="warning" size={14} className="shrink-0 text-attention" /> : null}
        <h3 className={`text-[13px] leading-5 font-bold ${tone === 'attention' ? 'text-attention' : 'text-ink'}`}>
          {title}
        </h3>
      </div>
      <div className="mt-0.5"><Hint>{hint}</Hint></div>
      {items.length === 0 ? (
        <p className="mt-2 text-[12px] text-ink-faint">{emptyText}</p>
      ) : (
        <ul className="mt-2 divide-y divide-hairline/70 rounded-lg border border-hairline bg-paper">
          {items.map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px]">
              <span className="min-w-0 truncate font-mono text-ink">{item.path}</span>
              <span className="shrink-0 text-[11.5px] text-ink-faint">{item.tag}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
