import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import {
  type ConnectionGrant,
  type RemoteConnection,
  type SshHost,
} from '@kiki/protocol';
import {
  resolvePluginLocalizedText,
  selectSidebarPanelSlots,
  selectStatusCapsuleSlots,
  type PluginStatusCapsuleSlotContribution,
} from '@kiki/session-core';
import { errorText } from '@kiki/session-core/i18n';
import { buildConversationInbox, type SpaceConversationSource } from '@kiki/session-core/sessions';
import { readDesktopPrefs, writeLayoutPreferences } from '@kiki/session-core/settings';
import { relativeTime } from '@kiki/session-core/util';

import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { useI18n } from '../i18n';
import {
  browsableRemote,
  connectionAddress,
  connectionsApi,
  dedupeCanonicalGuiConnections,
  endpointNetworkKind,
  extractRelayTargetFingerprint,
  formatCompactRtt,
  hasGuiPurpose,
  isRemoteReachable,
  readExtendedRemoteConnection,
  remoteConnectionKeys,
  remoteSpaceKey,
  remoteSummaryView,
  spacePlatformLabel,
  useInboundStatus,
  useRelayStatus,
  useRemoteConnections,
} from '../lib/remoteConnections';
import { useConversationSeen } from '../lib/conversationOpen';
import {
  MAIN_SPACE_ID,
  currentSpace,
  currentSpaceId,
  enterSpace,
  launchWindowMode,
  spaceKeys,
  spaceRunState,
  spaceStatus,
  useSpaceStatuses,
  useSpaces,
  type SpaceListItem,
} from '../lib/spaces';
import {
  sshTargetLabel,
  useNativeSshEnabled,
  useSshHostsWithStatus,
  visibleState,
} from '../lib/ssh';
import { pushToast } from '../lib/toasts';
import {
  spaceKeyToScope,
  type MultiSpaceHealth,
} from '../lib/useMultiSpaceSessions';
import { useConnection } from '../state/connection';
import { useGuardedNavigate } from './dirtyGuard';
import { DisclosureChevron, Icon } from './icons';
import { PAGE_WIDTH, PageHeader } from './PageChrome';
import {
  useExecutePluginSlotAction,
  usePluginGuiSlots,
} from './plugins/PluginComposerSlots';
import { AddConnectionBySshDialog } from './settings/remote/AddConnectionBySshDialog';
import { PairSheet } from './settings/remote/PairSheet';
import { ConnectionStateDot, connectionFailureText } from './settings/remote/parts';
import {
  RemotePathDiagnostics,
  progressiveReconnectCopy,
} from './settings/remote/RemotePathDiagnostics';
import {
  ThreadMessagesPanel,
  type ThreadMessagesSubject,
} from './settings/remote/ThreadMessagesPanel';
import { CreateSpaceDialog } from './settings/spaces/CreateSpaceDialog';
import { SpaceRowMenu, type SpaceMenuItem } from './settings/spaces/SpaceRowMenu';
import { SpaceStamp } from './SpaceStamp';
import { SshStateMark } from './ssh/SshBits';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './ui';

const CAPSULE_DOT_CLASSES: Readonly<
  Record<PluginStatusCapsuleSlotContribution['dotTone'], string>
> = {
  idle: 'bg-ink-faint/60',
  active: 'bg-accent',
  ok: 'bg-success',
  warn: 'bg-amber-rule',
  error: 'bg-danger',
};

const COMPACT_ROW_ACTION =
  'inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-hairline bg-paper px-2.5 text-[12px] leading-4 font-normal text-ink transition-colors hover:bg-ink/[0.04] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink disabled:cursor-not-allowed disabled:opacity-45 pointer-coarse:min-h-10';

const COMPACT_GHOST_ACTION =
  'inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] leading-4 font-normal text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:min-h-10';

function deriveTransportTag(record: RemoteConnection): string | null {
  const ext = readExtendedRemoteConnection(record);
  if (ext.activeTransport === 'ssh') return 'SSH';
  if (ext.activeTransport === 'ccp_tunnel') return 'Tunnel';
  if (ext.activeTransport === 'peer_socket') return 'Reverse';
  if (ext.activeTransport === 'relay') return 'Relay';
  if (ext.activeTransport === 'lan') return 'LAN';
  if (ext.activeTransport === 'tailscale') return 'VPN';
  const ep = (ext.activeEndpoint ?? record.endpoint).trim();
  if (
    ep.startsWith('ws://') ||
    ep.startsWith('wss://') ||
    extractRelayTargetFingerprint(ep) !== undefined
  ) {
    return 'Relay';
  }
  const net = endpointNetworkKind(ep);
  if (net === 'lan') return 'LAN';
  if (net === 'tailscale') return 'VPN';
  if (net === 'https') return 'HTTPS';
  if ((record.relayEndpoints?.length ?? 0) > 0) return 'Relay';
  return null;
}

function sshHostOverviewScore(host: SshHost): number {
  const hostPart = host.hostname?.trim().toLowerCase();
  const namePart = host.name.trim().toLowerCase();
  let score = 0;
  if (hostPart !== undefined && hostPart !== '' && namePart !== hostPart) {
    score += 4;
  }
  if (host.source === 'kiki') {
    score += 2;
  }
  if (host.user !== undefined && host.user.trim() !== '') {
    score += 1;
  }
  return score;
}

export function dedupeSshHostsForOverview(hosts: readonly SshHost[]): SshHost[] {
  const byAddr = new Map<string, SshHost[]>();
  const addrOrder: string[] = [];
  for (const host of hosts) {
    const rawAddr = (host.hostname ?? host.name).trim().toLowerCase();
    const addrKey = `${rawAddr}:${host.port ?? 22}`;
    let group = byAddr.get(addrKey);
    if (group === undefined) {
      group = [];
      byAddr.set(addrKey, group);
      addrOrder.push(addrKey);
    }
    group.push(host);
  }

  const deduped: SshHost[] = [];
  for (const addrKey of addrOrder) {
    const group = byAddr.get(addrKey)!;
    if (group.length === 1) {
      deduped.push(group[0]!);
      continue;
    }
    const hasNamedUser = group.some((h) => h.user !== undefined && h.user.trim() !== '');
    const filtered = hasNamedUser
      ? group.filter((h) => h.user !== undefined && h.user.trim() !== '')
      : group;
    const byUser = new Map<string, SshHost>();
    for (const candidate of filtered) {
      const userKey = (candidate.user ?? '').trim().toLowerCase();
      const prev = byUser.get(userKey);
      if (prev === undefined || sshHostOverviewScore(candidate) > sshHostOverviewScore(prev)) {
        byUser.set(userKey, candidate);
      }
    }
    for (const winner of byUser.values()) {
      deduped.push(winner);
    }
  }
  return deduped;
}

function folderTail(rawPath: string | undefined): string | undefined {
  if (rawPath === undefined || rawPath.trim() === '') return undefined;
  const parts = rawPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || rawPath;
}

export interface SpacesOverviewPageProps {
  readonly multiSpaceSources: readonly SpaceConversationSource[];
  readonly healthBySpace?: ReadonlyMap<string, MultiSpaceHealth>;
  readonly localSpaceKey: string;
  readonly onRefreshRemotes?: () => Promise<void>;
  readonly onToggleSidebar: () => void;
}

export function SpacesOverviewPage({
  multiSpaceSources,
  healthBySpace,
  localSpaceKey,
  onRefreshRemotes,
  onToggleSidebar,
}: SpacesOverviewPageProps) {
  const { t, locale } = useI18n();
  const host = useHost();
  const desktop = isDesktopHost(host);
  const navigate = useGuardedNavigate();
  const queryClient = useQueryClient();
  const seenV2 = useConversationSeen();
  const { client, localClient, meta, connectionId, sshLabel, connectionSource } =
    useConnection();

  const inSshScope = typeof sshLabel === 'string' && sshLabel.length > 0;
  const inBrokeredScope =
    (typeof connectionId === 'string' && connectionId !== '') ||
    inSshScope ||
    connectionSource === 'remote';
  const controlClient = desktop
    ? localClient
    : (localClient ?? (inBrokeredScope ? null : client));

  const spacesQuery = useSpaces(controlClient);
  const statusesQuery = useSpaceStatuses(host, desktop);
  const hasRemoteApi = controlClient?.klient?.rest?.connections !== undefined;
  const remoteQuery = useRemoteConnections(hasRemoteApi ? controlClient : null, {
    poll: false,
  });
  const inboundQuery = useInboundStatus(hasRemoteApi ? controlClient : null);

  const sshFlag = useNativeSshEnabled(controlClient);
  const canReadSsh =
    controlClient !== null &&
    controlClient.klient?.rest?.ssh !== undefined &&
    sshFlag.enabled === true;
  const sshQuery = useSshHostsWithStatus(
    (controlClient ?? client)!,
    canReadSsh,
  );

  const relayQuery = useRelayStatus(controlClient);

  const { slots: pluginSlots } = usePluginGuiSlots({});
  const pluginCapsules = useMemo(
    () => selectStatusCapsuleSlots(pluginSlots),
    [pluginSlots],
  );
  const pluginPanels = useMemo(
    () => selectSidebarPanelSlots(pluginSlots),
    [pluginSlots],
  );
  const { execute: executeSlotAction, busyKey: slotBusyKey } =
    useExecutePluginSlotAction();

  const [pairSheetOpen, setPairSheetOpen] = useState(false);
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  const [sshPairProfileId, setSshPairProfileId] = useState<string | null>(null);
  const [diagOpenId, setDiagOpenId] = useState<string | null>(null);
  const [showBridgePeers, setShowBridgePeers] = useState(false);
  const [showAllSshHosts, setShowAllSshHosts] = useState(false);
  const [busyRemoteId, setBusyRemoteId] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const [rowMenuState, setRowMenuState] = useState<{
    readonly anchor: DOMRect;
    readonly anchorElement: HTMLElement | null;
    readonly ariaLabel: string;
    readonly items: readonly SpaceMenuItem[];
  } | null>(null);
  const [threadMessagesSubject, setThreadMessagesSubject] =
    useState<ThreadMessagesSubject | null>(null);

  const here = currentSpace();
  const activeLocalHomeId = inBrokeredScope
    ? (localSpaceKey || MAIN_SPACE_ID)
    : here !== null && !here.homeId.startsWith('remote:')
      ? here.homeId
      : currentSpaceId();
  const localServerHomeId = !inBrokeredScope ? meta?.server_home_id : undefined;

  const localSpaces = spacesQuery.data ?? [];
  const mainSpaceRecord = localSpaces.find((item) => item.id === MAIN_SPACE_ID);
  const mainHomePath = mainSpaceRecord?.path ?? '';
  const otherLocalSpaces = useMemo(
    () => localSpaces.filter((item) => item.id !== MAIN_SPACE_ID),
    [localSpaces],
  );

  const allRemotePeers = useMemo(
    () =>
      (remoteQuery.data ?? []).filter(
        (record) =>
          localServerHomeId === undefined ||
          record.target.homeId !== localServerHomeId,
      ),
    [localServerHomeId, remoteQuery.data],
  );

  const isPeerOnline = (record: RemoteConnection): boolean => {
    const health = healthBySpace?.get(remoteSpaceKey(record.id));
    return isRemoteReachable(record) && health?.state !== 'offline';
  };

  const reverseGrantByHomeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const record of allRemotePeers) {
      if (record.transport?.kind === 'peer_socket' && record.transport.grantId) {
        map.set(record.target.homeId, record.transport.grantId);
      }
    }
    return map;
  }, [allRemotePeers]);

  const pairedComputers = useMemo(
    () =>
      dedupeCanonicalGuiConnections(allRemotePeers, localServerHomeId).toSorted((a, b) => {
        const aOn = isPeerOnline(a) ? 1 : 0;
        const bOn = isPeerOnline(b) ? 1 : 0;
        if (aOn !== bOn) return bOn - aOn;
        const aEn = a.enabled ? 1 : 0;
        const bEn = b.enabled ? 1 : 0;
        if (aEn !== bEn) return bEn - aEn;
        return (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allRemotePeers, healthBySpace, localServerHomeId],
  );

  const bridgeOnlyPeers = useMemo(() => {
    const pairedHomeIds = new Set(pairedComputers.map((rec) => rec.target.homeId));
    const seenBridgeHomes = new Set<string>();
    const list: RemoteConnection[] = [];
    for (const record of allRemotePeers) {
      if (hasGuiPurpose(record) || !record.purposes.includes('bridge')) continue;
      if (pairedHomeIds.has(record.target.homeId)) continue;
      const homeKey = record.target.homeId || record.id;
      if (seenBridgeHomes.has(homeKey)) continue;
      seenBridgeHomes.add(homeKey);
      list.push(record);
    }
    return list;
  }, [allRemotePeers, pairedComputers]);

  const localSource = useMemo(
    () => multiSpaceSources.find((src) => !src.isRemote),
    [multiSpaceSources],
  );
  const localInbox = useMemo(() => {
    if (localSource === undefined) {
      return { needsYouCount: 0, unreadCount: 0, total: 0 };
    }
    const legacySeen: Record<string, number> = {};
    for (const session of localSource.sessions) {
      const rec = seenV2[`${localSource.spaceKey}:session:${session.id}`];
      if (rec !== undefined) legacySeen[session.id] = rec.seq;
    }
    const built = buildConversationInbox(
      localSource.sessions,
      localSource.rooms ?? [],
      legacySeen,
    );
    return {
      needsYouCount: built.needsYou.length,
      unreadCount: built.unread.length,
      total: built.total,
    };
  }, [localSource, seenV2]);

  const localRunningCount = useMemo(
    () =>
      (localSource?.sessions ?? []).filter(
        (s) => !s.archived && (s.busy === true || s.executing === true),
      ).length,
    [localSource],
  );

  const localTitle = t('sidebar.space.thisComputer');

  const sshHosts = sshQuery.data?.hosts ?? [];
  const sshStatuses = sshQuery.data?.statuses ?? {};
  const pairedSshHostIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rec of pairedComputers) {
      if (rec.transport?.kind === 'ssh' && rec.transport.profile?.id) {
        ids.add(rec.transport.profile.id);
      }
    }
    return ids;
  }, [pairedComputers]);

  const inboundOnlyGrants = useMemo<readonly ConnectionGrant[]>(() => {
    const grants = inboundQuery.data?.grants ?? [];
    const outboundHomeIds = new Set(pairedComputers.map((r) => r.target.homeId));
    const seenInboundHomes = new Set<string>();
    return grants.filter((grant) => {
      if (
        grant.status !== 'approved' ||
        grant.activeLeases <= 0 ||
        outboundHomeIds.has(grant.source.homeId) ||
        seenInboundHomes.has(grant.source.homeId)
      ) {
        return false;
      }
      seenInboundHomes.add(grant.source.homeId);
      return true;
    });
  }, [inboundQuery.data?.grants, pairedComputers]);

  const totalFleetRows =
    1 +
    otherLocalSpaces.length +
    pairedComputers.length +
    pluginCapsules.length +
    inboundOnlyGrants.length +
    sshHosts.length;
  const showSearch = totalFleetRows >= 8;
  const needle = filterText.trim().toLowerCase();

  const matchesNeedle = (parts: readonly (string | undefined)[]): boolean => {
    if (needle === '') return true;
    return parts.some((p) => p !== undefined && p.toLowerCase().includes(needle));
  };

  const visibleOtherLocalSpaces = useMemo(
    () =>
      otherLocalSpaces.filter((sp) =>
        matchesNeedle([sp.name, sp.id, sp.path]),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [otherLocalSpaces, needle],
  );
  const visiblePairedComputers = useMemo(() => {
    const base = showBridgePeers
      ? [...pairedComputers, ...bridgeOnlyPeers]
      : pairedComputers;
    return base.filter((rec) =>
      matchesNeedle([rec.label, rec.endpoint, rec.target.hostId]),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairedComputers, bridgeOnlyPeers, showBridgePeers, needle]);
  const visibleCapsules = useMemo(
    () =>
      pluginCapsules.filter((cap) =>
        matchesNeedle([
          resolvePluginLocalizedText(cap.label, locale),
          cap.valueText,
          cap.pluginId,
        ]),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginCapsules, locale, needle],
  );
  const visibleInboundGrants = useMemo(
    () =>
      inboundOnlyGrants.filter((grant) =>
        matchesNeedle([grant.label, grant.source.hostId]),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inboundOnlyGrants, needle],
  );
  const dedupedSshHosts = useMemo(
    () => dedupeSshHostsForOverview(sshHosts),
    [sshHosts],
  );
  const visibleSshHosts = useMemo(
    () =>
      dedupedSshHosts
        .filter((h) => matchesNeedle([h.name, h.id, h.hostname, h.user]))
        .toSorted((a, b) => {
          const aState = visibleState(sshStatuses[a.id]);
          const bState = visibleState(sshStatuses[b.id]);
          const aReady = aState === 'ready' || aState === 'connecting' ? 1 : 0;
          const bReady = bState === 'ready' || bState === 'connecting' ? 1 : 0;
          if (aReady !== bReady) return bReady - aReady;
          const aKiki = a.source === 'kiki' ? 1 : 0;
          const bKiki = b.source === 'kiki' ? 1 : 0;
          if (aKiki !== bKiki) return bKiki - aKiki;
          return a.name.localeCompare(b.name);
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dedupedSshHosts, sshStatuses, needle],
  );
  const SSH_PREVIEW_LIMIT = 2;
  const shownSshHosts =
    showAllSshHosts || needle !== ''
      ? visibleSshHosts
      : visibleSshHosts.slice(0, SSH_PREVIEW_LIMIT);
  const hiddenSshCount = Math.max(0, visibleSshHosts.length - shownSshHosts.length);

  // Fleet-wide live pulse counters (honest counts only, zero synthetic metrics).
  const fleetPulse = useMemo(() => {
    let onlineNodes = 1; // This computer
    let runningTotal = localRunningCount;
    let needsYouTotal = localInbox.needsYouCount;
    for (const sp of otherLocalSpaces) {
      if (spaceRunState(sp.id, statusesQuery.data) === 'hot') onlineNodes += 1;
      const st = spaceStatus(sp.id, statusesQuery.data);
      runningTotal += st?.busyCount ?? 0;
      needsYouTotal += st?.pendingCount ?? 0;
    }
    for (const rec of pairedComputers) {
      const key = remoteSpaceKey(rec.id);
      const health = healthBySpace?.get(key);
      const isOnline = rec.state === 'online' && health?.state !== 'offline';
      if (isOnline) onlineNodes += 1;
      const src = multiSpaceSources.find((s) => s.spaceKey === key);
      if (src !== undefined) {
        for (const s of src.sessions) {
          if (!s.archived && (s.busy === true || s.executing === true)) {
            runningTotal += 1;
          }
          if (
            !s.archived &&
            (s.pending_interaction === 'approval' ||
              s.pending_interaction === 'question')
          ) {
            needsYouTotal += 1;
          }
        }
      } else if (isOnline) {
        const sum = remoteSummaryView(rec);
        runningTotal += sum?.busy ?? 0;
        needsYouTotal += sum?.needsYou ?? 0;
      }
    }
    return { onlineNodes, runningTotal, needsYouTotal };
  }, [
    healthBySpace,
    localInbox.needsYouCount,
    localRunningCount,
    multiSpaceSources,
    otherLocalSpaces,
    pairedComputers,
    statusesQuery.data,
  ]);

  const refreshConnections = async () => {
    await queryClient.invalidateQueries({ queryKey: remoteConnectionKeys.all });
    await onRefreshRemotes?.();
  };

  const enterLocalMain = (newSession = false) => {
    if (activeLocalHomeId !== MAIN_SPACE_ID) {
      const mode = launchWindowMode(readDesktopPrefs().windowMode);
      void enterSpace(host, MAIN_SPACE_ID, mode, { inPlace: mode === 'switch' }).catch((err) => {
        pushToast({ tone: 'error', text: errorText(locale, err) });
      });
      return;
    }
    writeLayoutPreferences({
      spaceScope: spaceKeyToScope(MAIN_SPACE_ID),
      sidebarCollapsed: false,
    });
    if (newSession) {
      void navigate('/new');
      return;
    }
    const latestActive = localSource?.sessions.find((s) => !s.archived)?.id;
    void navigate(
      latestActive !== undefined
        ? `/s/${encodeURIComponent(latestActive)}`
        : '/new',
    );
  };

  const enterRemoteComputer = (record: RemoteConnection, newSession = false) => {
    writeLayoutPreferences({
      spaceScope: `remote:${record.id}`,
      sidebarCollapsed: false,
    });
    if (newSession) {
      void navigate(`/p/${encodeURIComponent(record.id)}/new`);
      return;
    }
    const src = multiSpaceSources.find(
      (s) => s.spaceKey === remoteSpaceKey(record.id),
    );
    const latestActive = src?.sessions.find((s) => !s.archived)?.id;
    void navigate(
      latestActive !== undefined
        ? `/p/${encodeURIComponent(record.id)}/s/${encodeURIComponent(latestActive)}`
        : `/p/${encodeURIComponent(record.id)}/new`,
    );
  };

  const runRemoteAction = async (
    recordId: string,
    fn: () => Promise<unknown>,
  ) => {
    if (controlClient === null || busyRemoteId !== null) return;
    setBusyRemoteId(recordId);
    try {
      await fn();
      await refreshConnections();
    } catch (err) {
      pushToast({ tone: 'error', text: errorText(locale, err) });
    } finally {
      setBusyRemoteId(null);
    }
  };

  const canManageSpaces =
    !inBrokeredScope &&
    activeLocalHomeId === MAIN_SPACE_ID &&
    controlClient?.klient?.rest?.homes !== undefined;

  const hasCompanionsOrSsh =
    visibleCapsules.length > 0 ||
    visibleInboundGrants.length > 0 ||
    visibleSshHosts.length > 0;

  // Relay & inbound footer summary
  const relayStatus = relayQuery.data;
  const activeRelayNode = useMemo(() => {
    if (relayStatus === null || relayStatus === undefined) return undefined;
    if (relayStatus.homeNodeId !== undefined) {
      const home = relayStatus.nodes.find((n) => n.id === relayStatus.homeNodeId);
      if (home !== undefined) return home;
    }
    return (
      relayStatus.nodes.find((n) => n.connected) ??
      relayStatus.nodes.find((n) => n.enabled)
    );
  }, [relayStatus]);

  const inboundEnabled =
    inboundQuery.data?.enabled ?? relayStatus?.inboundEnabled ?? false;

  return (
    <div
      data-spaces-overview-page
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-paper"
    >
      <PageHeader
        title={t('spaces.hub.title')}
        onToggleSidebar={onToggleSidebar}
        width="split"
        hideSpaceStamp
      >
        {controlClient !== null && hasRemoteApi ? (
          <button
            type="button"
            data-spaces-pair-device
            onClick={() => {
              setPairSheetOpen(true);
            }}
            className={PRIMARY_BUTTON}
          >
            <Icon name="plus" size={14} className="mr-1 inline-block align-[-2px]" />
            {t('spaces.hub.pairDevice')}
          </button>
        ) : null}
        {canManageSpaces && controlClient !== null ? (
          <button
            type="button"
            data-spaces-create-space
            onClick={() => {
              setCreateSpaceOpen(true);
            }}
            className={SECONDARY_BUTTON}
          >
            {t('spaces.hub.createSpace')}
          </button>
        ) : null}
        <button
          type="button"
          data-spaces-open-settings
          onClick={() => {
            void navigate('/settings/spaces');
          }}
          className={COMPACT_GHOST_ACTION}
        >
          <Icon name="settings" size={14} />
          <span className="hidden sm:inline">{t('spaces.hub.manageSpaces')}</span>
        </button>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-2 lg:px-6">
        <div className={`mx-auto w-full ${PAGE_WIDTH.split} space-y-5`}>
          {/* Quiet 1-line fleet pulse + progressive search (>= 8 items) */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline/70 pb-3">
            <div
              data-spaces-fleet-pulse
              className="flex flex-wrap items-center gap-2 text-[12.5px] leading-5 text-ink-soft tabular-nums"
            >
              <span>
                {t('spaces.hub.pulseOnline', { count: fleetPulse.onlineNodes })}
              </span>
              {fleetPulse.runningTotal > 0 ? (
                <>
                  <span aria-hidden className="text-ink-faint">·</span>
                  <span className="text-ink">
                    {t('spaces.hub.pulseRunning', { count: fleetPulse.runningTotal })}
                  </span>
                </>
              ) : null}
              {fleetPulse.needsYouTotal > 0 ? (
                <>
                  <span aria-hidden className="text-ink-faint">·</span>
                  <span className="font-bold text-attention">
                    {t('spaces.hub.pulseNeedsYou', { count: fleetPulse.needsYouTotal })}
                  </span>
                </>
              ) : null}
            </div>

            {showSearch ? (
              <div className="relative w-full sm:w-64">
                <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-faint">
                  <Icon name="search" size={12} />
                </span>
                <input
                  type="search"
                  data-spaces-filter-input
                  value={filterText}
                  onChange={(event) => {
                    setFilterText(event.target.value);
                  }}
                  placeholder={t('spaces.hub.filterPlaceholder')}
                  className="h-7 w-full rounded-md border border-hairline bg-panel pr-2.5 pl-7 text-[12.5px] text-ink placeholder:text-ink-faint focus:border-selected-ink focus:bg-paper focus:outline-none"
                />
              </div>
            ) : null}
          </div>

          {/* Group 1: This Computer & Local Spaces */}
          <section data-spaces-group="local" className="space-y-2">
            <div className="flex items-center justify-between px-0.5">
              <h2 className="text-[12px] leading-4 font-bold text-ink-soft">
                {t('spaces.hub.localGroup')}
              </h2>
            </div>

            <div className="divide-y divide-hairline/70 overflow-hidden rounded-xl border border-hairline/80 bg-panel">
              {matchesNeedle([localTitle, 'local', '本机']) ? (
                <div
                  data-spaces-local-main
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    enterLocalMain(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      enterLocalMain(false);
                    }
                  }}
                  className="flex min-h-[58px] cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-ink/[0.02] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <SpaceStamp
                        spaceName={localTitle}
                        isRemote={false}
                        colorHex={here?.color}
                        variant="full"
                        className="text-[13.5px] leading-5 font-bold text-ink"
                      />
                      <span className="shrink-0 rounded bg-ink/[0.055] px-1.5 py-0.5 text-[11px] leading-4 text-ink-soft">
                        {t('spaces.hub.localBadge')}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] leading-4 text-ink-faint tabular-nums">
                      {localInbox.needsYouCount > 0 ? (
                        <span className="font-bold text-attention">
                          {t('spaces.hub.pulseNeedsYou', {
                            count: localInbox.needsYouCount,
                          })}
                        </span>
                      ) : null}
                      {localRunningCount > 0 ? (
                        <>
                          {localInbox.needsYouCount > 0 ? <span aria-hidden>·</span> : null}
                          <span className="text-ink-soft">
                            {t('spaces.hub.pulseRunning', { count: localRunningCount })}
                          </span>
                        </>
                      ) : localInbox.unreadCount > 0 ? (
                        <>
                          {localInbox.needsYouCount > 0 ? <span aria-hidden>·</span> : null}
                          <span>
                            {t('spaces.hub.pulseUnread', {
                              count: localInbox.unreadCount,
                            })}
                          </span>
                        </>
                      ) : localInbox.needsYouCount === 0 ? (
                        <span>{t('spaces.hub.pulseIdle')}</span>
                      ) : null}
                      {(localSource?.workspaces?.length ?? 0) > 0 ? (
                        <>
                          <span aria-hidden>·</span>
                          <span>
                            {t('spaces.hub.pulseWorkspaces', {
                              count: localSource?.workspaces?.length ?? 0,
                            })}
                          </span>
                        </>
                      ) : null}
                    </div>
                  </div>

                  <div
                    className="flex shrink-0 items-center gap-1.5"
                    onClick={(event) => {
                      event.stopPropagation();
                    }}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                    }}
                  >
                    <button
                      type="button"
                      data-spaces-local-new
                      onClick={() => {
                        enterLocalMain(true);
                      }}
                      className={COMPACT_ROW_ACTION}
                    >
                      <Icon name="plus" size={12} />
                      <span>{t('sidebar.newSession')}</span>
                    </button>
                    <button
                      type="button"
                      data-spaces-local-enter
                      onClick={() => {
                        enterLocalMain(false);
                      }}
                      className={COMPACT_GHOST_ACTION}
                    >
                      {t('spaces.hub.viewSpace')}
                    </button>
                  </div>
                </div>
              ) : null}

              {visibleOtherLocalSpaces.map((space: SpaceListItem) => {
                const spaceLabel = space.name ?? space.id;
                const runState = spaceRunState(space.id, statusesQuery.data);
                const status = spaceStatus(space.id, statusesQuery.data);
                const pendingCount = status?.pendingCount ?? 0;
                const busyCount = status?.busyCount ?? 0;
                const tail = folderTail(space.path);
                const openSubspace = () => {
                  const mode = launchWindowMode(readDesktopPrefs().windowMode);
                  if (activeLocalHomeId === space.id) {
                    writeLayoutPreferences({
                      spaceScope: spaceKeyToScope(space.id),
                      sidebarCollapsed: false,
                    });
                    const latestActive = localSource?.sessions.find((s) => !s.archived)?.id;
                    void navigate(
                      latestActive !== undefined
                        ? `/s/${encodeURIComponent(latestActive)}`
                        : '/new',
                    );
                    return;
                  }
                  if (activeLocalHomeId === MAIN_SPACE_ID && mode === 'switch') {
                    writeLayoutPreferences({
                      spaceScope: spaceKeyToScope(space.id),
                      sidebarCollapsed: false,
                    });
                    const childSrc = multiSpaceSources.find((s) => s.spaceKey === space.id);
                    const latestChildId = childSrc?.sessions.find((s) => !s.archived)?.id;
                    void navigate(
                      latestChildId !== undefined
                        ? `/h/${encodeURIComponent(space.id)}/s/${encodeURIComponent(latestChildId)}`
                        : `/h/${encodeURIComponent(space.id)}/new`,
                    );
                    return;
                  }
                  void enterSpace(host, space.id, mode, {
                    inPlace: mode === 'switch',
                  }).catch((err) => {
                    pushToast({ tone: 'error', text: errorText(locale, err) });
                  });
                };
                return (
                  <div
                    key={space.id}
                    data-spaces-local-subspace={space.id}
                    role="button"
                    tabIndex={0}
                    onClick={openSubspace}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        openSubspace();
                      }
                    }}
                    className="flex min-h-[56px] cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-ink/[0.02] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <SpaceStamp
                          spaceName={spaceLabel}
                          isRemote={false}
                          colorHex={space.color}
                          variant="full"
                          className="text-[13.5px] leading-5 font-normal text-ink"
                        />
                        {space.credentials_shared === false ? (
                          <span className="shrink-0 rounded bg-ink/[0.05] px-1.5 py-0.5 text-[11px] leading-4 text-ink-soft">
                            {t('spaces.hub.isolatedCredentials')}
                          </span>
                        ) : null}
                        {runState === 'hot' ? (
                          <span className="shrink-0 rounded bg-success/10 px-1.5 py-0.5 text-[11px] leading-4 text-success">
                            {t('spaces.hub.subspaceHot')}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] leading-4 text-ink-faint tabular-nums">
                        {pendingCount > 0 ? (
                          <span className="font-bold text-attention">
                            {t('spaces.hub.pulseNeedsYou', { count: pendingCount })}
                          </span>
                        ) : busyCount > 0 ? (
                          <span className="text-ink-soft">
                            {t('spaces.hub.pulseRunning', { count: busyCount })}
                          </span>
                        ) : (
                          <span>{t('spaces.hub.subspaceIdle')}</span>
                        )}
                        {tail !== undefined ? (
                          <>
                            <span aria-hidden>·</span>
                            <span className="font-mono text-[11.5px]">{tail}</span>
                          </>
                        ) : null}
                      </div>
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-1"
                      onClick={(event) => {
                        event.stopPropagation();
                      }}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                      }}
                    >
                      <button
                        type="button"
                        data-spaces-subspace-enter={space.id}
                        onClick={openSubspace}
                        className={COMPACT_ROW_ACTION}
                      >
                        {t('spaces.hub.enterSpace')}
                      </button>
                      <button
                        type="button"
                        aria-label={t('sidebar.menu.more')}
                        onClick={(event) => {
                          const btn = event.currentTarget;
                          setRowMenuState({
                            anchor: btn.getBoundingClientRect(),
                            anchorElement: btn,
                            ariaLabel: spaceLabel,
                            items: [
                              {
                                key: 'enter',
                                label: t('spaces.hub.enterSpace'),
                                run: openSubspace,
                              },
                              ...(desktop
                                ? [
                                    {
                                      key: 'open-window',
                                      label: t('sidebar.space.openInStandaloneWindow'),
                                      run: () => {
                                        void enterSpace(host, space.id, 'windows').catch((err) => {
                                          pushToast({ tone: 'error', text: errorText(locale, err) });
                                        });
                                      },
                                    },
                                  ]
                                : []),
                              {
                                key: 'manage',
                                label: t('spaces.hub.manageSpaces'),
                                separatorBefore: true,
                                run: () => {
                                  void navigate('/settings/spaces');
                                },
                              },
                            ],
                          });
                        }}
                        className="flex h-7 w-7 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink"
                      >
                        <Icon name="more" size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Group 2: Paired Computers */}
          <section data-spaces-group="paired" className="space-y-2">
            <div className="flex items-center justify-between px-0.5">
              <div className="flex items-center gap-1.5">
                <h2 className="text-[12px] leading-4 font-bold text-ink-soft">
                  {t('spaces.hub.pairedGroup')}
                </h2>
                {pairedComputers.length > 0 ? (
                  <span className="font-mono text-[11.5px] leading-4 text-ink-faint tabular-nums">
                    {pairedComputers.length}
                  </span>
                ) : null}
              </div>
            </div>

            <div className="divide-y divide-hairline/70 overflow-hidden rounded-xl border border-hairline/80 bg-panel">
              {pairedComputers.length === 0 && bridgeOnlyPeers.length === 0 ? (
                <div className="flex min-h-[56px] flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <span className="text-[13px] text-ink-faint">
                    {t('spaces.hub.emptyPaired')}
                  </span>
                  {controlClient !== null && hasRemoteApi ? (
                    <button
                      type="button"
                      onClick={() => {
                        setPairSheetOpen(true);
                      }}
                      className={COMPACT_ROW_ACTION}
                    >
                      <Icon name="plus" size={12} />
                      <span>{t('spaces.hub.pairDevice')}</span>
                    </button>
                  ) : null}
                </div>
              ) : (
                <>
                  {visiblePairedComputers.map((record) => {
                  const key = remoteSpaceKey(record.id);
                  const health = healthBySpace?.get(key);
                  const ext = readExtendedRemoteConnection(record);
                  const online =
                    isRemoteReachable(record) && health?.state !== 'offline';
                  const degraded = online && ext.state === 'degraded';
                  const reconnecting = !online && ext.state === 'reconnecting';
                  const browsable = browsableRemote(record);
                  const summary = remoteSummaryView(record);
                  const platform = spacePlatformLabel(summary?.platform);
                  const transportTag = deriveTransportTag(record);
                  const rttLabel = online ? formatCompactRtt(record.rttMs) : undefined;
                  const transportBadge = [
                    transportTag,
                    rttLabel,
                    degraded ? t('spaces.diag.degraded') : undefined,
                  ]
                    .filter((part): part is string => part !== null && part !== undefined)
                    .join(' · ');
                  const reconnectCopy = reconnecting
                    ? progressiveReconnectCopy(record, t)
                    : undefined;

                  const remoteSrc = multiSpaceSources.find(
                    (s) => s.spaceKey === key,
                  );
                  const liveBusy =
                    remoteSrc !== undefined
                      ? remoteSrc.sessions.filter(
                          (s) => !s.archived && (s.busy === true || s.executing === true),
                        ).length
                      : (summary?.busy ?? 0);
                  const liveNeedsYou =
                    remoteSrc !== undefined
                      ? remoteSrc.sessions.filter(
                          (s) =>
                            !s.archived &&
                            (s.pending_interaction === 'approval' ||
                              s.pending_interaction === 'question'),
                        ).length
                      : (summary?.needsYou ?? 0);

                  const failureKey =
                    record.lastError !== undefined
                      ? connectionFailureText(record.lastError)
                      : null;
                  const rawErr = record.lastError?.trim() ?? '';
                  const failureText =
                    failureKey !== null
                      ? t(failureKey)
                      : rawErr === ''
                        ? undefined
                        : /aborted due to timeout|timed?\s*out/i.test(rawErr)
                          ? locale === 'zh'
                            ? '连接超时'
                            : 'Timed out'
                          : /fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(rawErr)
                            ? t('sidebar.space.fail.unreachable')
                            : rawErr;
                  const lastSeenText =
                    record.lastConnectedAt !== undefined
                      ? t('spaces.hub.lastSeen', {
                          time: relativeTime(
                            new Date(record.lastConnectedAt).toISOString(),
                            locale,
                          ),
                        })
                      : undefined;
                  const showDiag = diagOpenId === record.id;
                  const isBusy = busyRemoteId === record.id;
                  const displayState =
                    !record.enabled
                      ? 'disabled'
                      : record.fingerprintToVerify !== undefined
                        ? 'identity_changed'
                        : online
                          ? ext.state
                          : ext.state === 'online' || ext.state === 'degraded'
                            ? 'offline'
                            : ext.state;

                  return (
                    <div key={record.id} data-spaces-remote-row={record.id}>
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (online && browsable) {
                            enterRemoteComputer(record, false);
                          } else {
                            setDiagOpenId((cur) =>
                              cur === record.id ? null : record.id,
                            );
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            if (online && browsable) {
                              enterRemoteComputer(record, false);
                            } else {
                              setDiagOpenId((cur) =>
                                cur === record.id ? null : record.id,
                              );
                            }
                          }
                        }}
                        className="flex min-h-[58px] cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-ink/[0.02] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <ConnectionStateDot state={displayState} />
                            <span
                              title={record.label}
                              className={`truncate text-[13.5px] leading-5 font-bold ${
                                online ? 'text-ink' : 'text-ink-soft'
                              }`}
                            >
                              {record.label}
                            </span>
                            {platform !== undefined ? (
                              <span className="shrink-0 text-[12px] leading-4 text-ink-faint">
                                {platform}
                              </span>
                            ) : null}
                            {transportBadge !== '' ? (
                              <span
                                data-spaces-transport-badge={degraded ? 'degraded' : 'normal'}
                                className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] leading-4 tabular-nums ${
                                  degraded
                                    ? 'border border-amber-rule/40 bg-amber-card text-amber-ink'
                                    : 'bg-ink/[0.055] text-ink-soft'
                                }`}
                              >
                                {transportBadge}
                              </span>
                            ) : null}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] leading-4 text-ink-faint tabular-nums">
                            {record.fingerprintToVerify !== undefined ? (
                              <span className="font-bold text-attention">
                                {t('spaces.hub.verifyFingerprint')}
                              </span>
                            ) : online ? (
                              <>
                                {liveNeedsYou > 0 ? (
                                  <span className="font-bold text-attention">
                                    {t('spaces.hub.pulseNeedsYou', {
                                      count: liveNeedsYou,
                                    })}
                                  </span>
                                ) : null}
                                {liveBusy > 0 ? (
                                  <>
                                    {liveNeedsYou > 0 ? <span aria-hidden>·</span> : null}
                                    <span className="text-ink-soft">
                                      {t('spaces.hub.pulseRunning', {
                                        count: liveBusy,
                                      })}
                                    </span>
                                  </>
                                ) : liveNeedsYou === 0 ? (
                                  <span>{t('spaces.hub.pulseIdle')}</span>
                                ) : null}
                                {(summary?.borrowableTools ?? 0) > 0 ? (
                                  <>
                                    <span aria-hidden>·</span>
                                    <span>
                                      {t('spaces.hub.pulseTools', {
                                        count: summary?.borrowableTools ?? 0,
                                      })}
                                    </span>
                                  </>
                                ) : null}
                              </>
                            ) : reconnecting ? (
                              <>
                                <span className="text-accent-ink">
                                  {reconnectCopy ?? t('st.remote.state.reconnecting')}
                                </span>
                                {lastSeenText !== undefined ? (
                                  <>
                                    <span aria-hidden>·</span>
                                    <span>{lastSeenText}</span>
                                  </>
                                ) : null}
                              </>
                            ) : (
                              <>
                                <span>
                                  {!record.enabled
                                    ? t('sidebar.space.fail.paused')
                                    : t('sidebar.space.stateDisconnected')}
                                </span>
                                {lastSeenText !== undefined ? (
                                  <>
                                    <span aria-hidden>·</span>
                                    <span>{lastSeenText}</span>
                                  </>
                                ) : null}
                                {failureText !== undefined ? (
                                  <>
                                    <span aria-hidden>·</span>
                                    <span className="truncate">{failureText}</span>
                                  </>
                                ) : null}
                              </>
                            )}
                          </div>
                        </div>

                        <div
                          className="flex shrink-0 items-center gap-1"
                          onClick={(event) => {
                            event.stopPropagation();
                          }}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                          }}
                        >
                          {record.fingerprintToVerify !== undefined &&
                          controlClient !== null ? (
                            <button
                              type="button"
                              data-spaces-remote-verify={record.id}
                              disabled={isBusy}
                              onClick={() => {
                                void runRemoteAction(record.id, () =>
                                  connectionsApi(controlClient).verifyFingerprint(
                                    record.id,
                                  ),
                                );
                              }}
                              className={COMPACT_ROW_ACTION}
                            >
                              {t('spaces.hub.verifyFingerprint')}
                            </button>
                          ) : !record.enabled && controlClient !== null ? (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                void runRemoteAction(record.id, () =>
                                  connectionsApi(controlClient).setEnabled(
                                    record.id,
                                    true,
                                  ),
                                );
                              }}
                              className={COMPACT_ROW_ACTION}
                            >
                              {locale === 'zh' ? '启用' : 'Enable'}
                            </button>
                          ) : online && browsable ? (
                            <>
                              <button
                                type="button"
                                data-spaces-remote-new={record.id}
                                onClick={() => {
                                  enterRemoteComputer(record, true);
                                }}
                                className={COMPACT_ROW_ACTION}
                              >
                                <Icon name="plus" size={12} />
                                <span>{t('sidebar.newSession')}</span>
                              </button>
                              <button
                                type="button"
                                data-spaces-remote-enter={record.id}
                                onClick={() => {
                                  enterRemoteComputer(record, false);
                                }}
                                className={COMPACT_GHOST_ACTION}
                              >
                                {t('spaces.hub.enter')}
                              </button>
                            </>
                          ) : (
                            <>
                              {controlClient !== null ? (
                                <button
                                  type="button"
                                  data-spaces-remote-retry={record.id}
                                  disabled={isBusy}
                                  onClick={() => {
                                    void runRemoteAction(record.id, () =>
                                      connectionsApi(controlClient).retry(record.id),
                                    );
                                  }}
                                  className={COMPACT_ROW_ACTION}
                                >
                                  <Icon name="refresh" size={12} />
                                  <span>{t('nav.scope.retry')}</span>
                                </button>
                              ) : null}
                              <button
                                type="button"
                                onClick={() => {
                                  void navigate('/settings/spaces');
                                }}
                                className={COMPACT_GHOST_ACTION}
                              >
                                {t('spaces.hub.connectionSettings')}
                              </button>
                            </>
                          )}

                          <button
                            type="button"
                            data-spaces-remote-diag-toggle={record.id}
                            aria-expanded={showDiag}
                            onClick={() => {
                              setDiagOpenId((cur) =>
                                cur === record.id ? null : record.id,
                              );
                            }}
                            className={COMPACT_GHOST_ACTION}
                          >
                            <span>{t('spaces.diag.toggle')}</span>
                          </button>

                          <button
                            type="button"
                            data-spaces-remote-more={record.id}
                            aria-label={t('sidebar.menu.more')}
                            onClick={(event) => {
                              const btn = event.currentTarget;
                              const items: SpaceMenuItem[] = [];
                              if (online && browsable) {
                                items.push({
                                  key: 'enter',
                                  label: t('spaces.hub.enter'),
                                  run: () => {
                                    enterRemoteComputer(record, false);
                                  },
                                });
                              }
                              if (controlClient !== null) {
                                items.push({
                                  key: 'thread-messages',
                                  label: t('st.remote.threadMessages.menu'),
                                  run: () => {
                                    setThreadMessagesSubject({
                                      kind: 'outbound',
                                      record,
                                    });
                                  },
                                });
                                items.push({
                                  key: 'retry',
                                  label: t('nav.scope.retry'),
                                  run: () => {
                                    void runRemoteAction(record.id, () =>
                                      connectionsApi(controlClient).retry(record.id),
                                    );
                                  },
                                });
                                items.push({
                                  key: 'toggle-enabled',
                                  label: record.enabled
                                    ? (locale === 'zh' ? '停用连接' : 'Disable connection')
                                    : (locale === 'zh' ? '启用连接' : 'Enable connection'),
                                  run: () => {
                                    void runRemoteAction(record.id, () =>
                                      connectionsApi(controlClient).setEnabled(
                                        record.id,
                                        !record.enabled,
                                      ),
                                    );
                                  },
                                });
                              }
                              items.push({
                                key: 'manage',
                                label: t('spaces.hub.manageSpaces'),
                                separatorBefore: true,
                                run: () => {
                                  void navigate('/settings/spaces');
                                },
                              });
                              setRowMenuState({
                                anchor: btn.getBoundingClientRect(),
                                anchorElement: btn,
                                ariaLabel: record.label,
                                items,
                              });
                            }}
                            className="flex h-7 w-7 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink"
                          >
                            <Icon name="more" size={14} />
                          </button>
                        </div>
                      </div>

                      {showDiag ? (
                        <RemotePathDiagnostics
                          record={record}
                          reverseGrantId={reverseGrantByHomeId.get(record.target.homeId)}
                          failureText={failureText}
                          busy={isBusy}
                          onReprobe={
                            controlClient !== null
                              ? () => {
                                  void runRemoteAction(record.id, () =>
                                    connectionsApi(controlClient).retry(record.id),
                                  );
                                }
                              : undefined
                          }
                          onOpenSettings={() => {
                            void navigate('/settings/spaces');
                          }}
                        />
                      ) : null}
                    </div>
                  );
                })}
                {bridgeOnlyPeers.length > 0 && needle === '' ? (
                  <button
                    type="button"
                    data-spaces-toggle-bridge-peers
                    onClick={() => {
                      setShowBridgePeers((prev) => !prev);
                    }}
                    className="flex h-9 w-full items-center justify-between px-4 text-left text-[12px] leading-4 text-ink-faint transition-colors hover:bg-ink/[0.02] hover:text-ink-soft"
                  >
                    <span>
                      {showBridgePeers
                        ? locale === 'zh'
                          ? '收起仅线程桥接节点'
                          : 'Hide bridge-only peers'
                        : locale === 'zh'
                          ? `还有 ${bridgeOnlyPeers.length} 个仅线程桥接节点`
                          : `${bridgeOnlyPeers.length} bridge-only peers`}
                    </span>
                    <DisclosureChevron open={showBridgePeers} size={12} />
                  </button>
                ) : null}
                </>
              )}
            </div>
          </section>

          {/* Group 3: Companion Devices & SSH Hosts (shown only when real rows exist) */}
          {hasCompanionsOrSsh ? (
            <section data-spaces-group="companions" className="space-y-2">
              <div className="flex items-center justify-between px-0.5">
                <h2 className="text-[12px] leading-4 font-bold text-ink-soft">
                  {t('spaces.hub.companionGroup')}
                </h2>
                {canReadSsh ? (
                  <button
                    type="button"
                    onClick={() => {
                      void navigate('/settings/ssh');
                    }}
                    className="text-[12px] leading-4 text-ink-faint transition-colors hover:text-ink"
                  >
                    {t('spaces.hub.manageSsh')}
                  </button>
                ) : null}
              </div>

              <div className="divide-y divide-hairline/70 overflow-hidden rounded-xl border border-hairline/80 bg-panel">
                {visibleCapsules.map((capsule) => {
                  const label = resolvePluginLocalizedText(capsule.label, locale);
                  const matchingPanel = pluginPanels.find(
                    (panel) => panel.pluginId === capsule.pluginId,
                  );
                  const canOpen =
                    capsule.action !== undefined || matchingPanel !== undefined;
                  const slotKey = `${capsule.pluginId}:${capsule.id}`;
                  const openCapsuleSurface = () => {
                    if (capsule.action !== undefined) {
                      void executeSlotAction(
                        {
                          pluginId: capsule.pluginId,
                          label,
                          action: capsule.action,
                          onOpenPanel: (pluginId, panelId) => {
                            void navigate(
                              `/capabilities?panel=${encodeURIComponent(`${pluginId}:${panelId}`)}`,
                            );
                          },
                        },
                        slotKey,
                      );
                      return;
                    }
                    if (matchingPanel !== undefined) {
                      void navigate(
                        `/capabilities?panel=${encodeURIComponent(`${matchingPanel.pluginId}:${matchingPanel.panelId}`)}`,
                      );
                    }
                  };

                  return (
                    <div
                      key={slotKey}
                      data-spaces-companion-capsule={slotKey}
                      className="flex min-h-[52px] items-center justify-between gap-3 px-4 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span
                            aria-hidden
                            className={`h-2 w-2 shrink-0 rounded-full ${CAPSULE_DOT_CLASSES[capsule.dotTone]}`}
                          />
                          <span className="truncate text-[13.5px] leading-5 font-normal text-ink">
                            {label}
                          </span>
                          {capsule.valueText !== undefined &&
                          capsule.valueText !== '' ? (
                            <span className="font-mono text-[11.5px] leading-4 text-ink-soft tabular-nums">
                              {capsule.valueText}
                            </span>
                          ) : null}
                          <span className="shrink-0 rounded bg-ink/[0.045] px-1.5 py-0.5 text-[11px] leading-4 text-ink-faint">
                            {t('spaces.hub.companionPlugin')}
                          </span>
                        </div>
                      </div>

                      {canOpen ? (
                        <button
                          type="button"
                          disabled={slotBusyKey === slotKey}
                          onClick={openCapsuleSurface}
                          className={COMPACT_GHOST_ACTION}
                        >
                          {t('spaces.hub.openPanel')}
                        </button>
                      ) : null}
                    </div>
                  );
                })}

                {visibleInboundGrants.map((grant) => (
                  <div
                    key={grant.id}
                    data-spaces-inbound-grant={grant.id}
                    className="flex min-h-[52px] items-center justify-between gap-3 px-4 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span
                          aria-hidden
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            grant.activeLeases > 0
                              ? 'bg-success'
                              : 'border border-ink-faint/70 bg-transparent'
                          }`}
                        />
                        <span className="truncate text-[13.5px] leading-5 font-normal text-ink">
                          {grant.label}
                        </span>
                        <span className="shrink-0 rounded bg-ink/[0.045] px-1.5 py-0.5 text-[11px] leading-4 text-ink-faint">
                          {t('spaces.hub.inboundGrant')}
                        </span>
                      </div>
                      {grant.lastConnectedAt !== undefined ? (
                        <p className="text-[12px] leading-4 text-ink-faint">
                          {t('spaces.hub.lastSeen', {
                            time: relativeTime(
                              new Date(grant.lastConnectedAt).toISOString(),
                              locale,
                            ),
                          })}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ))}

                {shownSshHosts.map((sshHost) => {
                  const target = sshTargetLabel(sshHost);
                  const state = visibleState(sshStatuses[sshHost.id]);
                  const alreadyPaired = pairedSshHostIds.has(sshHost.id);
                  return (
                    <div
                      key={sshHost.id}
                      data-spaces-ssh-host={sshHost.id}
                      className="flex min-h-[52px] items-center justify-between gap-3 px-4 py-2"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <Icon
                            name="terminal"
                            size={12}
                            className="shrink-0 text-ink-faint"
                          />
                          <span className="truncate text-[13.5px] leading-5 font-normal text-ink">
                            {sshHost.name}
                          </span>
                          <span className="shrink-0 rounded bg-ink/[0.045] px-1.5 py-0.5 font-mono text-[11px] leading-4 text-ink-soft">
                            SSH
                          </span>
                          {state !== undefined ? (
                            <SshStateMark state={state} />
                          ) : null}
                        </div>
                        {target !== undefined ? (
                          <p className="truncate font-mono text-[12px] leading-4 text-ink-faint">
                            {target}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {alreadyPaired ? (
                          <span className="px-2 text-[12px] leading-4 text-ink-faint">
                            {t('spaces.hub.pairedTag')}
                          </span>
                        ) : controlClient !== null && hasRemoteApi ? (
                          <button
                            type="button"
                            data-spaces-ssh-pair={sshHost.id}
                            onClick={() => {
                              setSshPairProfileId(sshHost.id);
                            }}
                            className={COMPACT_ROW_ACTION}
                          >
                            {t('spaces.hub.pairBySsh')}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
                {visibleSshHosts.length > SSH_PREVIEW_LIMIT && needle === '' ? (
                  <button
                    type="button"
                    data-spaces-toggle-ssh-hosts
                    onClick={() => {
                      setShowAllSshHosts((prev) => !prev);
                    }}
                    className="flex h-9 w-full items-center justify-between px-4 text-left text-[12px] leading-4 text-ink-faint transition-colors hover:bg-ink/[0.02] hover:text-ink-soft"
                  >
                    <span>
                      {showAllSshHosts
                        ? locale === 'zh'
                          ? '收起其余 SSH 主机'
                          : 'Show fewer SSH hosts'
                        : locale === 'zh'
                          ? `展开其余 ${hiddenSshCount} 台 SSH 主机`
                          : `Show ${hiddenSshCount} more SSH hosts`}
                    </span>
                    <DisclosureChevron open={showAllSshHosts} size={12} />
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}

          {/* Bottom 1-line Reachability & Encrypted Relay Strip */}
          <footer
            data-spaces-relay-strip
            className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline/80 pt-3 text-[12px] leading-5 text-ink-soft"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden
                  className={`h-1.5 w-1.5 rounded-full ${
                    inboundEnabled ? 'bg-success' : 'border border-ink-faint/70'
                  }`}
                />
                <span>
                  {inboundEnabled
                    ? t('spaces.hub.inboundOn')
                    : t('spaces.hub.inboundOff')}
                </span>
              </span>
              <span aria-hidden className="text-ink-faint">·</span>
              <span className="truncate">
                {activeRelayNode !== undefined
                  ? activeRelayNode.connected
                    ? t('spaces.hub.relayConnected', {
                        label: activeRelayNode.label || activeRelayNode.url,
                        detail:
                          activeRelayNode.rttMs !== undefined
                            ? `${Math.round(activeRelayNode.rttMs)}ms`
                            : t('sidebar.space.stateConnected'),
                      })
                    : t('spaces.hub.relayDisconnected', {
                        label: activeRelayNode.label || activeRelayNode.url,
                      })
                  : t('spaces.hub.relayDirectOnly')}
              </span>
            </div>

            <button
              type="button"
              data-spaces-relay-settings
              onClick={() => {
                void navigate('/settings/connection-services');
              }}
              className="shrink-0 text-[12px] leading-4 text-ink-soft transition-colors hover:text-ink"
            >
              {t('spaces.hub.manageRelay')}
            </button>
          </footer>
        </div>
      </div>

      {pairSheetOpen && controlClient !== null ? (
        <PairSheet
          client={controlClient}
          direction="outbound"
          allowInboundTab
          sshProfiles={sshHosts}
          defaultHome={mainHomePath}
          onClose={() => {
            setPairSheetOpen(false);
          }}
          onPaired={() => {
            setPairSheetOpen(false);
            void refreshConnections();
          }}
          onInvited={() => {
            void queryClient.invalidateQueries({
              queryKey: remoteConnectionKeys.inbound(),
            });
          }}
        />
      ) : null}

      {createSpaceOpen && controlClient !== null ? (
        <CreateSpaceDialog
          client={controlClient}
          mainPath={mainHomePath}
          canOpen={desktop}
          onClose={() => {
            setCreateSpaceOpen(false);
          }}
          onCreated={(record, openAfter) => {
            setCreateSpaceOpen(false);
            void queryClient.invalidateQueries({ queryKey: spaceKeys.all });
            if (openAfter) {
              const mode = launchWindowMode(readDesktopPrefs().windowMode);
              void enterSpace(host, record.id, mode, {
                inPlace: mode === 'switch',
              });
            }
          }}
        />
      ) : null}

      {sshPairProfileId !== null && controlClient !== null ? (
        <AddConnectionBySshDialog
          client={controlClient}
          profiles={sshHosts}
          defaultHome={mainHomePath}
          initialProfileId={sshPairProfileId}
          onClose={() => {
            setSshPairProfileId(null);
          }}
          onAdded={() => {
            setSshPairProfileId(null);
            void refreshConnections();
          }}
        />
      ) : null}

      {rowMenuState !== null ? (
        <SpaceRowMenu
          anchor={rowMenuState.anchor}
          anchorElement={rowMenuState.anchorElement}
          ariaLabel={rowMenuState.ariaLabel}
          items={rowMenuState.items}
          onClose={() => {
            setRowMenuState(null);
          }}
        />
      ) : null}

      {threadMessagesSubject !== null && controlClient !== null ? (
        <ThreadMessagesPanel
          client={controlClient}
          subject={threadMessagesSubject}
          onClose={() => {
            setThreadMessagesSubject(null);
          }}
        />
      ) : null}
    </div>
  );
}
