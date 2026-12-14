import { useState } from 'react';

import type { PersonalSyncConflict, PersonalSyncExternalAsset, PersonalSyncSpaceStatus } from '@kiki/protocol';
import { errorText, type I18nKey } from '@kiki/session-core/i18n';
import { relativeTime } from '@kiki/session-core/util/time';

import { useI18n } from '../../../i18n';
import type { KikiClient } from '../../../lib/client';
import {
  computeTextDiff,
  formatBytes,
  formatPlatform,
  isConflictRefreshError,
  personalSyncApi,
} from '../../../lib/personalSync';
import { FeedbackLine, Hint, type Feedback } from '../../controls';
import { Icon } from '../../icons';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../ui';
import { RowFrame } from '../RowFrame';
import { SectionCard } from '../SectionCard';

const CONFLICT_KIND_KEY: Record<PersonalSyncConflict['kind'], I18nKey> = {
  modify_modify: 'st.devices.conflictKind.modify_modify',
  delete_modify: 'st.devices.conflictKind.delete_modify',
  initial_divergence: 'st.devices.conflictKind.initial_divergence',
};

export function DevicesAttentionPanel({
  client,
  space,
  onMutated,
}: {
  readonly client: KikiClient;
  readonly space: PersonalSyncSpaceStatus;
  readonly onMutated: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [openConflictId, setOpenConflictId] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const openConflicts = space.unresolvedConflicts.filter((entry) => entry.state !== 'resolved');
  const invalidFiles = space.localInvalid;
  const externalAssets = space.externalAssets;

  if (openConflicts.length === 0 && invalidFiles.length === 0 && externalAssets.length === 0) {
    return null;
  }

  const resolve = async (
    conflict: PersonalSyncConflict,
    resolution: 'keep_local' | 'take_remote' | 'restore_version',
  ) => {
    if (resolvingId !== null) return;
    setResolvingId(conflict.unitId);
    setFeedback(null);
    try {
      await personalSyncApi(client).resolveConflict({
        spaceId: space.spaceId,
        unitId: conflict.unitId,
        resolution,
        ...(conflict.remoteRevision !== undefined && conflict.remoteRevision !== ''
          ? { expectedRemoteRevision: conflict.remoteRevision }
          : {}),
      });
      setOpenConflictId((current) => (current === conflict.unitId ? null : current));
      setFeedback({ tone: 'success', text: t('st.devices.conflictResolved') });
      await onMutated();
    } catch (error: unknown) {
      if (isConflictRefreshError(error)) {
        await onMutated();
        const rawMessage = error instanceof Error ? error.message : String(error);
        const text = rawMessage.includes('NO_COMMON_BASE')
          ? t('st.devices.conflictNoBaseHint')
          : t('st.devices.conflictStaleRefreshed');
        setFeedback({ tone: 'error', text });
      } else {
        setFeedback({ tone: 'error', text: errorText(locale, error) });
      }
    } finally {
      setResolvingId(null);
    }
  };

  return (
    <SectionCard title={t('st.devices.attentionTitle')} scope="server">
      <div className="space-y-5" data-devices-attention>
        {openConflicts.length > 0 ? (
          <div className="space-y-2" data-devices-conflicts>
            <div className="flex items-center gap-1.5">
              <Icon name="warning" size={14} className="shrink-0 text-attention" />
              <h3 className="text-[13px] leading-5 font-bold text-ink">
                {t('st.devices.conflictsTitle', { count: openConflicts.length })}
              </h3>
            </div>
            <div className="divide-y divide-hairline rounded-lg border border-hairline bg-paper px-2">
              {openConflicts.map((conflict) => {
                const open = openConflictId === conflict.unitId;
                const busy = resolvingId === conflict.unitId;
                const hasPreview = conflict.localPreview !== undefined || conflict.remotePreview !== undefined;
                const diffLines = hasPreview
                  ? computeTextDiff(conflict.localPreview, conflict.remotePreview)
                  : [];
                const displayName = conflict.path ?? conflict.unitId;
                const detected = conflict.detectedAt ? relativeTime(conflict.detectedAt, locale) : '';
                const hasCommonBase = conflict.kind !== 'initial_divergence';

                return (
                  <RowFrame
                    key={conflict.unitId}
                    data={{ 'data-device-conflict': conflict.unitId }}
                    open={open}
                    onToggle={() => { setOpenConflictId((current) => (current === conflict.unitId ? null : conflict.unitId)); }}
                    bodyId={`device-conflict-body-${encodeURIComponent(conflict.unitId)}`}
                    expandLabel={displayName}
                    name={<span className="font-mono text-[13px]">{displayName}</span>}
                    marks={(
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-attention/10 px-2 py-0.5 text-[11px] text-attention">
                        {t(CONFLICT_KIND_KEY[conflict.kind])}
                      </span>
                    )}
                    subtitle={(
                      <>
                        {conflict.domain ? <span>{conflict.domain}</span> : null}
                        {conflict.domain && detected ? <span aria-hidden>·</span> : null}
                        {detected ? <span>{detected}</span> : null}
                      </>
                    )}
                  >
                    <div className="space-y-3">
                      {hasPreview ? (
                        <div className="space-y-2" data-device-conflict-diff={conflict.unitId}>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-ink-soft">
                            <span className="inline-flex items-center gap-1.5">
                              <span aria-hidden className="inline-block h-2 w-2 rounded-full bg-danger/70" />
                              {t('st.devices.conflictLocalLabel')}
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <span aria-hidden className="inline-block h-2 w-2 rounded-full bg-success/70" />
                              {t('st.devices.conflictRemoteLabel')}
                            </span>
                          </div>
                          <div className="max-h-64 overflow-auto rounded-lg border border-hairline bg-canvas font-mono text-[12px] leading-[18px]">
                            {diffLines.map((line) => (
                              <div
                                key={line.id}
                                className={`flex whitespace-pre-wrap break-all px-2.5 py-0.5 ${
                                  line.kind === 'removed'
                                    ? 'bg-danger/[0.08] text-ink'
                                    : line.kind === 'added'
                                      ? 'bg-success/[0.09] text-ink'
                                      : 'text-ink-soft'
                                }`}
                              >
                                <span
                                  aria-hidden
                                  className={`w-4 shrink-0 select-none ${
                                    line.kind === 'removed'
                                      ? 'text-danger'
                                      : line.kind === 'added'
                                        ? 'text-success'
                                        : 'text-ink-faint'
                                  }`}
                                >
                                  {line.kind === 'removed' ? '-' : line.kind === 'added' ? '+' : ' '}
                                </span>
                                <span className="min-w-0 flex-1">{line.text || ' '}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-1.5 rounded-lg border border-hairline bg-ink/[0.02] px-3 py-2.5 text-[12px] text-ink-soft">
                          <p>{t('st.devices.conflictDiffEmpty')}</p>
                          {conflict.localSummary ? (
                            <p className="font-mono text-ink">
                              {t('st.devices.conflictLocalLabel')}: {conflict.localSummary}
                            </p>
                          ) : null}
                          {conflict.remoteSummary ? (
                            <p className="font-mono text-ink">
                              {t('st.devices.conflictRemoteLabel')}: {conflict.remoteSummary}
                            </p>
                          ) : null}
                          <p className="text-ink-faint">{t('st.devices.conflictQuarantineHint')}</p>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          data-conflict-resolve="keep_local"
                          disabled={busy}
                          onClick={() => { void resolve(conflict, 'keep_local'); }}
                          className={PRIMARY_BUTTON}
                        >
                          {t('st.devices.conflictKeepLocal')}
                        </button>
                        <button
                          type="button"
                          data-conflict-resolve="take_remote"
                          disabled={busy}
                          onClick={() => { void resolve(conflict, 'take_remote'); }}
                          className={SECONDARY_BUTTON}
                        >
                          {t('st.devices.conflictTakeRemote')}
                        </button>
                        <button
                          type="button"
                          data-conflict-resolve="restore_version"
                          disabled={busy || !hasCommonBase}
                          onClick={() => { void resolve(conflict, 'restore_version'); }}
                          className={SECONDARY_BUTTON}
                        >
                          {t('st.devices.conflictRestoreBase')}
                        </button>
                      </div>
                      {!hasCommonBase ? (
                        <p
                          data-conflict-no-base-hint={conflict.unitId}
                          className="text-[12px] text-ink-soft"
                        >
                          {t('st.devices.conflictNoBaseHint')}
                        </p>
                      ) : null}
                    </div>
                  </RowFrame>
                );
              })}
            </div>
          </div>
        ) : null}

        {invalidFiles.length > 0 ? (
          <div className="space-y-2" data-devices-invalid-files>
            <div>
              <h3 className="text-[13px] leading-5 font-bold text-ink">
                {t('st.devices.invalidFilesTitle', { count: invalidFiles.length })}
              </h3>
              <Hint>{t('st.devices.invalidFileHint')}</Hint>
            </div>
            <ul className="divide-y divide-hairline rounded-lg border border-hairline bg-paper">
              {invalidFiles.map((entry) => (
                <li key={entry.path} className="space-y-0.5 px-3 py-2.5 text-[12.5px]">
                  <p className="break-all font-mono text-ink">{entry.path}</p>
                  <p className="text-[12px] text-danger">{entry.reason}</p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {externalAssets.length > 0 ? (
          <div className="space-y-2" data-devices-external-assets>
            <h3 className="text-[13px] leading-5 font-bold text-ink">{t('st.devices.assetsTitle')}</h3>
            <ul className="divide-y divide-hairline rounded-lg border border-hairline bg-paper">
              {externalAssets.map((asset: PersonalSyncExternalAsset) => (
                <li key={asset.assetId} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-[12.5px]">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="break-all font-mono text-ink">{asset.assetId}</p>
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-faint">
                      <span className="tabular-nums">{formatBytes(asset.sizeBytes)}</span>
                      {asset.platforms && asset.platforms.length > 0 ? (
                        <>
                          <span aria-hidden>·</span>
                          <span>
                            {t('st.devices.assetPlatforms', {
                              platforms: asset.platforms.map((platform) => formatPlatform(platform)).join(', '),
                            })}
                          </span>
                        </>
                      ) : null}
                      {asset.sourceHint ? (
                        <>
                          <span aria-hidden>·</span>
                          <span className="break-all">{t('st.devices.assetSource', { source: asset.sourceHint })}</span>
                        </>
                      ) : null}
                    </p>
                    {asset.reason ? <p className="text-[12px] text-ink-soft">{asset.reason}</p> : null}
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${
                      asset.availableOnDevice
                        ? 'bg-success/10 text-success'
                        : 'bg-ink/[0.06] text-ink-soft'
                    }`}
                  >
                    {t(asset.availableOnDevice ? 'st.devices.assetAvailable' : 'st.devices.assetExternal')}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {feedback !== null ? <FeedbackLine feedback={feedback} /> : null}
      </div>
    </SectionCard>
  );
}
