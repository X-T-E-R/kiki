import { useCallback, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import type { PersonalSyncDeviceStatus, PersonalSyncSpaceStatus } from '@kiki/protocol';
import { errorText, type I18nKey } from '@kiki/session-core/i18n';
import { relativeTime } from '@kiki/session-core/util/time';

import { useHost } from '../../host';
import { isDesktopHost } from '../../host/host';
import { useI18n } from '../../i18n';
import {
  derivePersonalSyncOverview,
  formatPlatform,
  formatSasDisplay,
  formatShortId,
  formatStoreHost,
  personalSyncApi,
  personalSyncKeys,
  resolveJoinPhase,
  type PersonalSyncJoinRequestItem,
  usePersonalSyncJoinRequests,
  usePersonalSyncStatus,
} from '../../lib/personalSync';
import { MAIN_SPACE_ID, currentSpace, useSpaces } from '../../lib/spaces';
import { useSpaceSettingsTarget } from '../../lib/spaceSettings';
import { useConnection } from '../../state/connection';
import { ConfirmDialog } from '../ConfirmDialog';
import { FeedbackLine, Hint, Toggle, type Feedback } from '../controls';
import { Icon } from '../icons';
import { DANGER_GHOST_BUTTON, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../ui';
import { SettingField, SettingsBox } from './fields';
import { RowFrame } from './RowFrame';
import { SectionCard } from './SectionCard';
import { SettingsLoadFailure, SettingsLoading, SettingsSelect } from './SettingsPrimitives';
import { AddDeviceDialog } from './devices/AddDeviceDialog';
import { DevicesAttentionPanel } from './devices/DevicesAttentionPanel';
import { DevicesCredentialsPanel } from './devices/DevicesCredentialsPanel';
import { DevicesExceptionsPanel } from './devices/DevicesExceptionsPanel';
import { DevicesOnboarding, type SubmittedJoinSession } from './devices/DevicesOnboarding';
import { PendingJoinFlow } from './devices/PendingJoinFlow';

const DEVICE_STATE_KEY: Record<PersonalSyncDeviceStatus['state'], I18nKey> = {
  active: 'st.devices.deviceState.active',
  paused: 'st.devices.deviceState.paused',
  revoked: 'st.devices.deviceState.revoked',
  left: 'st.devices.deviceState.left',
};

/**
 * Settings → My devices (`/settings/devices`).
 *
 * Calm personal multi-device auto-sync surface backed by `klient.rest.personalSync`:
 * unconfigured onboarding (enable / join + SAS + first-join preview), steady-state
 * overview & device roster, conditional attention area (conflicts / invalid files /
 * large external assets), and collapsible details (local exceptions, on-demand
 * catalog, authorized credentials, portable memory lane & leave).
 */
export function MyDevicesSection() {
  const { client, localClient, meta, connectionId, sshLabel } = useConnection();
  const host = useHost();
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();

  const inRemotePair = typeof connectionId === 'string' && connectionId !== '';
  const inRemoteScope = inRemotePair || Boolean(sshLabel);
  const controlClient = isDesktopHost(host) ? localClient : (localClient ?? (inRemoteScope ? null : client));
  const controlTarget = useSpaceSettingsTarget(controlClient, controlClient === client ? meta : undefined);
  const here = currentSpace();
  const localHere = here !== null && !here.homeId.startsWith('remote:') ? here : null;
  const controlSpaces = useSpaces(controlClient);
  const localHomeId = controlTarget?.identity.homeId ?? localHere?.homeId ?? MAIN_SPACE_ID;
  const localSpaceName = localHomeId === MAIN_SPACE_ID
    ? t('st.spaces.main')
    : (localHere?.name ?? controlSpaces.data?.find((item) => item.id === localHomeId)?.name ?? t('sidebar.space.unnamed'));

  const statusQuery = usePersonalSyncStatus(controlClient);
  const status = statusQuery.data;

  const [pendingJoin, setPendingJoin] = useState<SubmittedJoinSession | null>(null);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [expandedDeviceId, setExpandedDeviceId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<PersonalSyncDeviceStatus | null>(null);
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false);

  const [syncing, setSyncing] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [memorySaving, setMemorySaving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const joinPhase = status !== undefined ? resolveJoinPhase(status) : 'uninitialized';
  const isPendingJoinFromServer =
    joinPhase === 'awaiting_approval' || joinPhase === 'awaiting_confirm';

  const activeSteadyState = status !== undefined && status.initialized && joinPhase === 'joined' && pendingJoin === null;

  const joinRequestsQuery = usePersonalSyncJoinRequests(controlClient, activeSteadyState);
  const joinRequests = joinRequestsQuery.data ?? [];

  const refreshAll = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: personalSyncKeys.all });
  }, [queryClient]);

  const activeSpace: PersonalSyncSpaceStatus | undefined = useMemo(() => {
    if (!status || status.spaces.length === 0) return undefined;
    if (selectedSpaceId !== null) {
      const matched = status.spaces.find((entry) => entry.spaceId === selectedSpaceId);
      if (matched !== undefined) return matched;
    }
    return status.spaces.find((entry) => entry.spaceId === MAIN_SPACE_ID) ?? status.spaces[0];
  }, [status, selectedSpaceId]);

  const handleSyncNow = async () => {
    if (controlClient === null || syncing) return;
    setSyncing(true);
    setFeedback(null);
    try {
      await personalSyncApi(controlClient).syncNow(activeSpace?.spaceId);
      setFeedback({ tone: 'success', text: t('st.devices.syncCompleted') });
      await refreshAll();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setSyncing(false);
    }
  };

  const handlePauseToggle = async () => {
    if (controlClient === null || activeSpace === undefined || pausing) return;
    setPausing(true);
    setFeedback(null);
    try {
      if (activeSpace.paused) {
        await personalSyncApi(controlClient).resume(activeSpace.spaceId);
        setFeedback({ tone: 'success', text: t('st.devices.resumedDone') });
      } else {
        await personalSyncApi(controlClient).pause(activeSpace.spaceId);
        setFeedback({ tone: 'success', text: t('st.devices.pausedDone') });
      }
      await refreshAll();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setPausing(false);
    }
  };

  const handleApproveRequest = async (req: PersonalSyncJoinRequestItem) => {
    if (controlClient === null || approvingId !== null) return;
    setApprovingId(req.deviceId);
    setFeedback(null);
    try {
      await personalSyncApi(controlClient).approve({
        deviceId: req.deviceId,
        ...(req.sasConfirmCode !== undefined && req.sasConfirmCode !== '' ? { expectedSasCode: req.sasConfirmCode } : {}),
        ...(req.inviteId !== '' ? { expectedInviteId: req.inviteId } : {}),
      });
      setFeedback({ tone: 'success', text: t('st.devices.approvedBanner') });
      await refreshAll();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setApprovingId(null);
    }
  };

  const handleRemoveDevice = async () => {
    if (controlClient === null || removeTarget === null || removing) return;
    setRemoving(true);
    setFeedback(null);
    try {
      await personalSyncApi(controlClient).removeDevice(removeTarget.deviceId);
      setRemoveTarget(null);
      setFeedback({ tone: 'success', text: t('st.devices.removedDone') });
      await refreshAll();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setRemoving(false);
    }
  };

  const handleMemoryLaneToggle = async (enabled: boolean) => {
    if (controlClient === null || activeSpace === undefined || memorySaving) return;
    setMemorySaving(true);
    setFeedback(null);
    try {
      await personalSyncApi(controlClient).setMemoryLane({
        spaceId: activeSpace.spaceId,
        enabled,
      });
      setFeedback({ tone: 'success', text: t('st.devices.memoryLaneSaved') });
      await refreshAll();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setMemorySaving(false);
    }
  };

  const handleLeave = async () => {
    if (controlClient === null || leaving) return;
    setLeaving(true);
    setFeedback(null);
    try {
      await personalSyncApi(controlClient).leave();
      setLeaveDialogOpen(false);
      setPendingJoin(null);
      setFeedback({ tone: 'success', text: t('st.devices.leaveDone') });
      await refreshAll();
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setLeaving(false);
    }
  };

  const remoteBanner = inRemoteScope ? (
    <p className="text-[13px] text-ink-soft" data-devices-remote-scope-banner>
      {t('st.spaces.remoteScopeBanner', { space: localSpaceName })}
    </p>
  ) : null;

  if (controlClient === null) {
    return (
      <>
        {remoteBanner}
        <Hint>{t('st.spaces.loading')}</Hint>
      </>
    );
  }

  if (statusQuery.isLoading) {
    return (
      <>
        {remoteBanner}
        <SettingsLoading label={t('st.devices.loading')} rows={3} />
      </>
    );
  }

  if (statusQuery.isError || status === undefined) {
    return (
      <>
        {remoteBanner}
        <SettingsLoadFailure
          message={t('st.devices.loadError', { reason: errorText(locale, statusQuery.error) })}
          retrying={statusQuery.isFetching}
          onRetry={() => { void statusQuery.refetch(); }}
        />
      </>
    );
  }

  const effectivePendingJoin: SubmittedJoinSession | null = isPendingJoinFromServer
    ? {
        deviceId: status.deviceId ?? pendingJoin?.deviceId ?? '',
        vaultId: status.vaultId ?? pendingJoin?.vaultId ?? '',
        phase: joinPhase,
        sasConfirmCode: status.pendingSasCode ?? pendingJoin?.sasConfirmCode,
        storeUrl: status.storeUrl ?? pendingJoin?.storeUrl,
      }
    : joinPhase === 'joined'
      ? null
      : pendingJoin;

  if (effectivePendingJoin !== null) {
    return (
      <>
        {remoteBanner}
        <PendingJoinFlow
          client={controlClient}
          session={effectivePendingJoin}
          onApproved={refreshAll}
          onConfirmed={async () => {
            setPendingJoin(null);
            await refreshAll();
          }}
          onCancelled={async () => {
            setPendingJoin(null);
            await refreshAll();
          }}
        />
      </>
    );
  }

  if (!status.initialized || joinPhase === 'uninitialized') {
    return (
      <>
        {remoteBanner}
        <DevicesOnboarding
          client={controlClient}
          onInitialized={refreshAll}
          onJoinSubmitted={(session) => {
            setPendingJoin(session);
            void refreshAll();
          }}
        />
      </>
    );
  }

  const overview = derivePersonalSyncOverview(status, activeSpace, syncing);
  const paused = activeSpace?.paused === true;

  const statusTone = (() => {
    switch (overview.kind) {
      case 'syncing':
        return { dot: 'bg-accent animate-pulse motion-reduce:animate-none', text: 'text-accent-ink', label: t('st.devices.statusSyncing') };
      case 'error':
        return { dot: 'bg-danger', text: 'text-danger', label: t('st.devices.statusError') };
      case 'attention':
        return { dot: 'bg-attention', text: 'text-attention', label: t('st.devices.statusAttention', { count: overview.attentionCount }) };
      case 'paused':
        return { dot: 'bg-ink-faint/60', text: 'text-ink-soft', label: t('st.devices.statusPaused') };
      case 'waiting':
        return { dot: 'bg-attention', text: 'text-attention', label: t('st.devices.statusWaitingConfirm') };
      case 'pending':
        return { dot: 'bg-attention', text: 'text-attention', label: t('st.devices.statusPending') };
      case 'synced':
        return { dot: 'bg-success', text: 'text-ink', label: t('st.devices.statusSynced') };
    }
  })();

  const lastSyncedLabel = activeSpace?.lastSyncedAt
    ? t('st.devices.lastSynced', { time: relativeTime(activeSpace.lastSyncedAt, locale) })
    : t('st.devices.lastSyncedNever');

  const storeHost = formatStoreHost(status.storeUrl);

  return (
    <div className="space-y-6" data-devices-steady>
      {remoteBanner}

      <SectionCard
        id="st-card-devices-overview"
        title={t('st.devices.overviewTitle')}
        scope="server"
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-devices-add-trigger
              onClick={() => { setInviteOpen(true); }}
              className={PRIMARY_BUTTON}
            >
              {t('st.devices.addDevice')}
            </button>
            <button
              type="button"
              data-devices-sync-now
              disabled={syncing}
              onClick={() => { void handleSyncNow(); }}
              className={SECONDARY_BUTTON}
            >
              {syncing ? t('st.devices.syncing') : t('st.devices.syncNow')}
            </button>
            {activeSpace !== undefined ? (
              <button
                type="button"
                data-devices-pause-toggle
                disabled={pausing}
                onClick={() => { void handlePauseToggle(); }}
                className={SECONDARY_BUTTON}
              >
                {t(paused ? 'st.devices.resumeAction' : 'st.devices.pauseAction')}
              </button>
            ) : null}
          </div>
        )}
      >
        <div className="space-y-3" data-devices-overview-body>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span
                data-devices-status-badge
                data-devices-status-kind={overview.kind}
                className={`inline-flex items-center gap-2 text-[14px] leading-5 font-bold ${statusTone.text}`}
              >
                <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${statusTone.dot}`} />
                {statusTone.label}
              </span>
              {activeSpace !== undefined && activeSpace.localExceptionCount > 0 ? (
                <span className="text-[12.5px] text-ink-soft">
                  · {t('st.devices.localAdjustments', { count: activeSpace.localExceptionCount })}
                </span>
              ) : null}
            </div>

            {status.spaces.length > 1 && activeSpace !== undefined ? (
              <SettingsSelect<string>
                choices={status.spaces.map((entry) => ({ value: entry.spaceId, label: entry.spaceId }))}
                value={activeSpace.spaceId}
                ariaLabel={t('st.devices.spaceSelectorLabel')}
                triggerData={{ 'data-devices-space-select': activeSpace.spaceId }}
                onChange={(next) => { setSelectedSpaceId(next); }}
              />
            ) : null}
          </div>

          <p
            data-devices-overview-meta
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-faint tabular-nums"
          >
            <span>{lastSyncedLabel}</span>
            {activeSpace !== undefined ? (
              <>
                <span aria-hidden>·</span>
                <span>{t('st.devices.syncedSeq', { seq: activeSpace.appliedSeq })}</span>
                <span aria-hidden>·</span>
                <span>{t('st.devices.pendingUploads', { count: overview.pendingUploadCount })}</span>
                {overview.pendingApplyCount > 0 ? (
                  <>
                    <span aria-hidden>·</span>
                    <span data-devices-pending-apply className="text-attention">
                      {t('st.devices.pendingApply', { count: overview.pendingApplyCount })}
                    </span>
                  </>
                ) : null}
              </>
            ) : null}
            {storeHost !== '' ? (
              <>
                <span aria-hidden>·</span>
                <span className="font-mono">{storeHost}</span>
              </>
            ) : null}
          </p>

          {activeSpace?.needsNewSession ? (
            <p
              data-devices-needs-new-session
              className="flex items-start gap-1.5 text-[12px] leading-[18px] text-ink-soft"
            >
              <Icon name="info" size={12} className="mt-[3px] shrink-0 text-ink-faint" />
              <span>{t('st.devices.needsNewSession')}</span>
            </p>
          ) : null}

          {overview.spaceError !== undefined ? (
            <div data-devices-space-error>
              <FeedbackLine feedback={{ tone: 'error', text: overview.spaceError }} />
            </div>
          ) : null}

          {feedback !== null ? <FeedbackLine feedback={feedback} /> : null}
        </div>
      </SectionCard>

      {joinRequests.length > 0 ? (
        <SectionCard
          title={t('st.devices.joinRequestsTitle', { count: joinRequests.length })}
          scope="server"
          aside={t('st.devices.joinRequestsHint')}
        >
          <ul
            data-devices-join-requests
            className="divide-y divide-hairline rounded-lg border border-attention/35 bg-attention/[0.03]"
          >
            {joinRequests.map((req) => {
              const displaySas = req.sasConfirmCode !== undefined
                ? formatSasDisplay(req.sasConfirmCode)
                : '';
              const name = req.label ?? formatShortId(req.deviceId);
              const platform = formatPlatform(req.platform);
              const submitted = req.submittedAt ? relativeTime(req.submittedAt, locale) : '';
              const busy = approvingId === req.deviceId;
              return (
                <li
                  key={req.deviceId}
                  data-devices-join-request={req.deviceId}
                  className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-[13.5px] font-bold text-ink">{name}</span>
                      {platform !== '' ? (
                        <span className="rounded bg-ink/[0.05] px-1.5 py-0.5 text-[11px] text-ink-soft">
                          {platform}
                        </span>
                      ) : null}
                      {displaySas !== '' ? (
                        <span
                          data-devices-request-sas={req.deviceId}
                          className="rounded border border-hairline bg-paper px-1.5 py-0.5 font-mono text-[11.5px] tracking-wider text-ink"
                        >
                          {displaySas}
                        </span>
                      ) : null}
                    </div>
                    <p className="flex flex-wrap items-center gap-x-1.5 text-[12px] text-ink-faint">
                      <span className="font-mono">{formatShortId(req.deviceId)}</span>
                      {submitted ? (
                        <>
                          <span aria-hidden>·</span>
                          <span>{submitted}</span>
                        </>
                      ) : null}
                    </p>
                  </div>
                  <button
                    type="button"
                    data-devices-approve={req.deviceId}
                    disabled={busy}
                    onClick={() => { void handleApproveRequest(req); }}
                    className={PRIMARY_BUTTON}
                  >
                    {busy ? t('st.devices.approving') : t('st.devices.approve')}
                  </button>
                </li>
              );
            })}
          </ul>
        </SectionCard>
      ) : null}

      {activeSpace !== undefined ? (
        <DevicesAttentionPanel
          client={controlClient}
          space={activeSpace}
          onMutated={refreshAll}
        />
      ) : null}

      <SectionCard id="st-card-devices-list" title={t('st.devices.listTitle')} scope="server">
        {status.devices.length === 0 ? (
          <p className="text-[13px] text-ink-faint">{t('st.devices.devicesEmpty')}</p>
        ) : (
          <div
            data-devices-list
            className="divide-y divide-hairline rounded-lg border border-hairline bg-paper px-2"
          >
            {status.devices.map((device) => {
              const open = expandedDeviceId === device.deviceId;
              const name = device.label?.trim() ? device.label.trim() : t('st.devices.unnamedDevice');
              const platform = formatPlatform(device.platform);
              const syncedAt = device.lastSyncedAt
                ? t('st.devices.lastSynced', { time: relativeTime(device.lastSyncedAt, locale) })
                : device.self && activeSpace?.lastSyncedAt
                  ? t('st.devices.lastSynced', { time: relativeTime(activeSpace.lastSyncedAt, locale) })
                  : t('st.devices.lastSyncedNever');

              const dotClass = device.state === 'revoked' || device.state === 'left'
                ? 'bg-ink-faint/40'
                : device.state === 'paused' || (device.self && paused)
                  ? 'bg-ink-faint/60'
                  : device.online
                    ? 'bg-success'
                    : 'border border-ink-faint/70';

              const presenceLabel = device.state !== 'active'
                ? t(DEVICE_STATE_KEY[device.state])
                : device.self && paused
                  ? t('st.devices.statusPaused')
                  : t(device.online ? 'st.devices.deviceOnline' : 'st.devices.deviceOffline');

              return (
                <RowFrame
                  key={device.deviceId}
                  data={{
                    'data-device-row': device.deviceId,
                    'data-device-self': device.self ? 'true' : undefined,
                  }}
                  open={open}
                  onToggle={() => { setExpandedDeviceId((current) => (current === device.deviceId ? null : device.deviceId)); }}
                  bodyId={`device-row-body-${device.deviceId}`}
                  expandLabel={name}
                  name={name}
                  marks={(
                    <span className="inline-flex shrink-0 items-center gap-1.5">
                      {device.self ? (
                        <span className="rounded bg-ink/[0.06] px-1.5 py-0.5 text-[11px] text-ink-soft">
                          {t('st.devices.deviceSelfBadge')}
                        </span>
                      ) : null}
                      {platform !== '' ? (
                        <span className="text-[11.5px] text-ink-faint">{platform}</span>
                      ) : null}
                    </span>
                  )}
                  subtitle={(
                    <>
                      <span className="inline-flex items-center gap-1.5 text-ink-soft">
                        <span aria-hidden className={`inline-block h-1.5 w-1.5 rounded-full ${dotClass}`} />
                        {presenceLabel}
                      </span>
                      <span aria-hidden>·</span>
                      <span>{syncedAt}</span>
                      {device.self && activeSpace !== undefined && activeSpace.localExceptionCount > 0 ? (
                        <>
                          <span aria-hidden>·</span>
                          <span>{t('st.devices.localAdjustments', { count: activeSpace.localExceptionCount })}</span>
                        </>
                      ) : null}
                    </>
                  )}
                  control={
                    !device.self && device.state === 'active' ? (
                      <button
                        type="button"
                        data-device-remove={device.deviceId}
                        onClick={() => { setRemoveTarget(device); }}
                        className={SECONDARY_BUTTON}
                      >
                        {t('st.devices.removeAction')}
                      </button>
                    ) : undefined
                  }
                >
                  <dl className="grid gap-y-1.5 text-[12px] sm:grid-cols-2 sm:gap-x-6">
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="text-ink-faint">{t('st.devices.deviceIdLabel')}</dt>
                      <dd className="truncate font-mono text-ink-soft">{formatShortId(device.deviceId)}</dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="text-ink-faint">{t('st.devices.overviewTitle')}</dt>
                      <dd className="text-ink-soft">{t(DEVICE_STATE_KEY[device.state])}</dd>
                    </div>
                    {device.spaces !== undefined && Object.keys(device.spaces).length > 0 ? (
                      <div className="space-y-1 pt-1 sm:col-span-2" data-device-spaces={device.deviceId}>
                        <dt className="text-ink-faint">{t('st.devices.deviceSpacesLabel')}</dt>
                        <dd className="space-y-1">
                          {Object.entries(device.spaces).map(([spaceId, spaceInfo]) => {
                            const pendingApply = spaceInfo.pendingApplyCount ?? 0;
                            const spaceErr = typeof spaceInfo.lastError === 'string' && spaceInfo.lastError.trim() !== ''
                              ? spaceInfo.lastError.trim()
                              : undefined;
                            return (
                              <div
                                key={spaceId}
                                data-device-space-entry={`${device.deviceId}:${spaceId}`}
                                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded bg-ink/[0.025] px-2 py-1"
                              >
                                <span className="font-mono text-ink">{spaceId}</span>
                                <span className="flex flex-wrap items-center gap-x-2 text-ink-soft tabular-nums">
                                  {spaceInfo.appliedSeq !== undefined ? (
                                    <span>{t('st.devices.syncedSeq', { seq: spaceInfo.appliedSeq })}</span>
                                  ) : null}
                                  {pendingApply > 0 ? (
                                    <span className="text-attention">
                                      {t('st.devices.pendingApply', { count: pendingApply })}
                                    </span>
                                  ) : null}
                                  {spaceErr !== undefined ? (
                                    <span className="text-danger">{spaceErr}</span>
                                  ) : null}
                                </span>
                              </div>
                            );
                          })}
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                </RowFrame>
              );
            })}
          </div>
        )}
      </SectionCard>

      {activeSpace !== undefined ? (
        <DevicesExceptionsPanel
          client={controlClient}
          space={activeSpace}
          onMutated={refreshAll}
        />
      ) : null}

      <DevicesCredentialsPanel
        client={controlClient}
        devices={status.devices}
        shares={status.credentialShares}
        onMutated={refreshAll}
      />

      {activeSpace !== undefined ? (
        <details
          data-devices-space-memory-fold
          className="border-t border-hairline pt-5"
        >
          <summary className="-ml-1 flex min-h-8 cursor-pointer list-none select-none items-center gap-1.5 rounded px-1 text-[14px] leading-5 font-bold text-ink outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 [&::-webkit-details-marker]:hidden">
            <Icon
              name="chevron"
              size={12}
              className="shrink-0 text-ink-faint transition-transform duration-[var(--kiki-motion-quick)] ease-out [details[open]>summary_&]:rotate-90 motion-reduce:transition-none"
            />
            {t('st.devices.spaceMemoryTitle')}
          </summary>

          <div className="mt-3">
            <SettingsBox>
              <SettingField
                label={t('st.devices.memoryLaneLabel')}
                help={t('st.devices.memoryLaneHint')}
              >
                <Toggle
                  label={t('st.devices.memoryLaneLabel')}
                  layout="bare"
                  dataAttr="data-devices-memory-toggle"
                  checked={activeSpace.includePortableMemories}
                  disabled={memorySaving}
                  onChange={(checked) => { void handleMemoryLaneToggle(checked); }}
                />
              </SettingField>

              <div className="pt-2">
                <button
                  type="button"
                  data-devices-leave
                  onClick={() => { setLeaveDialogOpen(true); }}
                  className={DANGER_GHOST_BUTTON}
                >
                  {t('st.devices.leaveAction')}
                </button>
              </div>
            </SettingsBox>
          </div>
        </details>
      ) : null}

      {inviteOpen ? (
        <AddDeviceDialog
          client={controlClient}
          onCancelled={() => {
            setFeedback({ tone: 'info', text: t('st.devices.inviteCancelled') });
            void refreshAll();
          }}
          onClose={() => {
            setInviteOpen(false);
            void refreshAll();
          }}
        />
      ) : null}

      {removeTarget !== null ? (
        <ConfirmDialog
          open
          overlayId="personal-sync-remove-device"
          title={t('st.devices.removeConfirmTitle')}
          body={t('st.devices.removeConfirmBody', {
            name: (() => {
              const trimmed = removeTarget.label?.trim();
              return trimmed !== undefined && trimmed !== '' ? trimmed : formatShortId(removeTarget.deviceId);
            })(),
          })}
          consequences={[
            t('st.devices.removeConfirmConsequenceFiles'),
            t('st.devices.removeConfirmConsequenceKeys'),
          ]}
          confirmLabel={t('st.devices.removeConfirmLabel')}
          tone="danger"
          busy={removing}
          confirmData={{ 'data-device-remove-confirm': removeTarget.deviceId }}
          onCancel={() => { setRemoveTarget(null); }}
          onConfirm={() => { void handleRemoveDevice(); }}
        />
      ) : null}

      {leaveDialogOpen ? (
        <ConfirmDialog
          open
          overlayId="personal-sync-leave"
          title={t('st.devices.leaveConfirmTitle')}
          body={t('st.devices.leaveConfirmBody')}
          confirmLabel={t('st.devices.leaveConfirmLabel')}
          tone="danger"
          busy={leaving}
          confirmData={{ 'data-devices-leave-confirm': '' }}
          onCancel={() => { setLeaveDialogOpen(false); }}
          onConfirm={() => { void handleLeave(); }}
        />
      ) : null}
    </div>
  );
}
