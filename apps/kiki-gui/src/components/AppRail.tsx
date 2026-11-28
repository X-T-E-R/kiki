import { useEffect, useMemo, useRef } from 'react';
import { useLocation } from 'react-router-dom';

import type { RemoteConnection } from '@kiki/protocol';
import type { SpaceConversationSource } from '@kiki/session-core/sessions';
import {
  readDesktopPrefs,
  writeLayoutPreferences,
} from '@kiki/session-core/settings';

import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { useI18n } from '../i18n';
import { useLayoutPreferences } from '../lib/layoutHooks';
import { parsePlaceConnectionId, stripPlacePrefix } from '../lib/placeRoutes';
import { hasGuiPurpose, useRemoteConnections } from '../lib/remoteConnections';
import { useRequestGovernance } from '../lib/useRequestGovernance';
import {
  MAIN_SPACE_ID,
  currentSpace,
  currentSpaceId,
  enterSpace,
  launchWindowMode,
  useSpaces,
  type SpaceListItem,
} from '../lib/spaces';
import {
  ALL_SPACE_SCOPE,
  spaceKeyToScope,
  spaceScopeToKey,
  type MultiSpaceHealth,
} from '../lib/useMultiSpaceSessions';
import { useConnection } from '../state/connection';
import { useGuardedNavigate } from './dirtyGuard';
import { Icon, type IconName } from './icons';
import { deriveSpaceBadge } from './SpaceStamp';

const SURFACE_SEGMENTS = [
  'spaces',
  'settings',
  'usage',
  'capabilities',
  'personas',
  'cron',
  'memory',
  'activity',
  'discover',
  'archived',
] as const;

/** Extract the active full-page surface tail (e.g. `/usage` or `/p/:id/usage` -> `/usage(...)`), or `null` when on a conversation route. */
export function extractSurfaceTail(pathname: string): string | null {
  let clean = pathname;
  if (clean.startsWith('/p/')) {
    const rest = clean.slice('/p/'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx < 0) return null;
    clean = rest.slice(slashIdx);
  }
  for (const seg of SURFACE_SEGMENTS) {
    if (clean === `/${seg}` || clean.startsWith(`/${seg}/`)) {
      return clean;
    }
  }
  return null;
}

export function isGlobalRailSurfacePath(pathname: string): boolean {
  return extractSurfaceTail(pathname) !== null;
}

function sourceRunningState(
  source: SpaceConversationSource | undefined,
): 'needs-you' | 'working' | 'idle' {
  if (source === undefined) return 'idle';
  for (const session of source.sessions) {
    if (
      session.pending_interaction === 'approval' ||
      session.pending_interaction === 'question'
    ) {
      return 'needs-you';
    }
  }
  for (const session of source.sessions) {
    if (session.busy) return 'working';
  }
  return 'idle';
}

function countBlockingInteractions(sources: readonly SpaceConversationSource[]): number {
  let count = 0;
  for (const src of sources) {
    for (const session of src.sessions) {
      if (
        !session.archived &&
        (session.pending_interaction === 'approval' || session.pending_interaction === 'question')
      ) {
        count += 1;
      }
    }
  }
  return count;
}

function countRunningSessions(sources: readonly SpaceConversationSource[]): number {
  let count = 0;
  for (const src of sources) {
    for (const session of src.sessions) {
      if (!session.archived && (session.busy === true || session.executing === true)) {
        count += 1;
      }
    }
  }
  return count;
}

interface RailIconButtonProps {
  readonly active: boolean;
  readonly label: string;
  readonly icon: IconName;
  readonly hook?: Record<string, string>;
  readonly badgeCount?: number;
  readonly badgeTone?: 'attention' | 'muted';
  readonly dotTone?: 'attention' | 'ink' | 'none';
  readonly onClick: () => void;
}

function RailIconButton({
  active,
  label,
  icon,
  hook,
  badgeCount,
  badgeTone = 'attention',
  dotTone = 'none',
  onClick,
}: RailIconButtonProps) {
  return (
    <div className="relative flex w-full items-center justify-center">
      {active ? (
        <span
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-0 h-4 w-[2px] -translate-y-1/2 rounded-r-full bg-ink"
        />
      ) : null}
      <button
        type="button"
        {...hook}
        aria-current={active ? 'page' : undefined}
        aria-label={label}
        title={label}
        onClick={onClick}
        className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
          active
            ? 'bg-paper text-ink shadow-[var(--kiki-sheet-shadow)]'
            : 'text-ink-faint hover:bg-ink/[0.05] hover:text-ink'
        }`}
      >
        <Icon name={icon} size={16} />
        {badgeCount !== undefined && badgeCount > 0 ? (
          <span
            aria-hidden
            data-rail-badge={badgeTone}
            className={`pointer-events-none absolute -top-0.5 -right-1 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 font-mono text-[9.5px] leading-none tabular-nums ${
              badgeTone === 'muted'
                ? 'border border-hairline/80 bg-paper/95 font-normal text-[var(--kiki-chart-muted)]'
                : 'bg-attention font-bold text-on-accent'
            }`}
          >
            {badgeCount > 99 ? '99+' : badgeCount}
          </span>
        ) : dotTone !== 'none' ? (
          <span
            aria-hidden
            className={`pointer-events-none absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full ${
              dotTone === 'attention' ? 'bg-attention' : 'bg-ink-soft/75'
            }`}
          />
        ) : null}
      </button>
    </div>
  );
}

interface SpaceTileButtonProps {
  readonly active: boolean;
  readonly label: string;
  readonly badgeText: string;
  readonly monospace?: boolean;
  readonly isRemote?: boolean;
  readonly colorHex?: string;
  readonly dotState?: 'needs-you' | 'working' | 'online' | 'offline' | 'none';
  readonly dataAttr: string;
  readonly onClick: () => void;
}

function SpaceTileButton({
  active,
  label,
  badgeText,
  monospace = false,
  isRemote = false,
  colorHex,
  dotState = 'none',
  dataAttr,
  onClick,
}: SpaceTileButtonProps) {
  return (
    <div className="relative flex w-full items-center justify-center">
      {active ? (
        <span
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-0 h-4 w-[2px] -translate-y-1/2 rounded-r-full bg-ink"
        />
      ) : null}
      <button
        type="button"
        data-rail-space={dataAttr}
        aria-current={active ? 'page' : undefined}
        aria-label={label}
        title={label}
        onClick={onClick}
        className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] px-1 text-[10.5px] leading-none transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
          monospace ? 'font-mono' : 'font-sans'
        } ${
          active
            ? 'bg-paper font-bold text-ink shadow-[var(--kiki-sheet-shadow)]'
            : 'bg-ink/[0.04] font-normal text-ink-soft hover:bg-ink/[0.075] hover:text-ink'
        } ${dotState === 'offline' && !active ? 'opacity-60' : ''}`}
      >
        <span className="truncate">{badgeText}</span>
        {colorHex !== undefined ? (
          <span
            aria-hidden
            style={{ backgroundColor: colorHex }}
            className="pointer-events-none absolute bottom-1 left-1 h-1.5 w-1.5 rounded-full opacity-90"
          />
        ) : isRemote ? (
          <span
            aria-hidden
            className="pointer-events-none absolute bottom-1 left-1 flex h-[6px] w-[6px] items-center justify-center rounded-full border border-ink-faint/70"
          >
            <span className="h-[2px] w-[2px] rounded-full bg-ink-faint" />
          </span>
        ) : null}
        {dotState !== 'none' ? (
          <span
            aria-hidden
            className={`pointer-events-none absolute top-1 right-1 h-1.5 w-1.5 rounded-full ${
              dotState === 'needs-you'
                ? 'bg-attention'
                : dotState === 'working'
                  ? 'bg-ink'
                  : dotState === 'online'
                    ? 'bg-success'
                    : 'border border-ink-faint/70 bg-canvas'
            }`}
          />
        ) : null}
      </button>
    </div>
  );
}

export interface AppRailProps {
  readonly sessionPanelOpen: boolean;
  readonly needsYouCount: number;
  readonly unreadCount: number;
  readonly multiSpaceSources: readonly SpaceConversationSource[];
  readonly healthBySpace?: ReadonlyMap<string, MultiSpaceHealth>;
  readonly hasMultipleSpaces?: boolean;
  readonly forceSingleSpaceFallback?: boolean;
}

export function AppRail({
  sessionPanelOpen,
  needsYouCount,
  unreadCount,
  multiSpaceSources,
  healthBySpace,
  hasMultipleSpaces: hasMultipleSpacesProp,
  forceSingleSpaceFallback = false,
}: AppRailProps) {
  const { t, locale } = useI18n();
  const host = useHost();
  const location = useLocation();
  const navigate = useGuardedNavigate();
  const layoutPrefs = useLayoutPreferences();
  const { client, localClient, meta, connectionId, sshLabel, connectionSource, localSpaceKey } =
    useConnection();

  const desktop = isDesktopHost(host);
  const inSshScope = typeof sshLabel === 'string' && sshLabel.length > 0;
  const inBrokeredScope =
    (typeof connectionId === 'string' && connectionId !== '') ||
    inSshScope ||
    connectionSource === 'remote';

  const directoryClient = desktop ? localClient : (localClient ?? (inBrokeredScope ? null : client));
  const spacesQuery = useSpaces(directoryClient);
  const remoteClient = desktop ? localClient : (localClient ?? (inBrokeredScope ? null : client));
  const hasRemoteApi = remoteClient?.klient.rest?.connections !== undefined;
  const remoteQuery = useRemoteConnections(hasRemoteApi ? remoteClient : null, { poll: true });

  const here = currentSpace();
  const activeLocalHomeId = inBrokeredScope
    ? (localSpaceKey ?? MAIN_SPACE_ID)
    : (here !== null && !here.homeId.startsWith('remote:') ? here.homeId : currentSpaceId());
  const localServerHomeId = !inBrokeredScope ? meta?.server_home_id : undefined;

  const localSpaces = spacesQuery.data ?? [];
  const otherLocalSpaces = useMemo(
    () => localSpaces.filter((item) => item.id !== MAIN_SPACE_ID),
    [localSpaces],
  );
  const remoteComputers = useMemo(
    () =>
      (remoteQuery.data ?? []).filter(
        (record) =>
          hasGuiPurpose(record) &&
          (localServerHomeId === undefined || record.target.homeId !== localServerHomeId),
      ),
    [localServerHomeId, remoteQuery.data],
  );

  const autoHideSingleSpaceRail = layoutPrefs.autoHideSingleSpaceRail === true;
  const hasMultipleSpaces =
    !forceSingleSpaceFallback &&
    (hasMultipleSpacesProp === true || remoteComputers.length > 0 || otherLocalSpaces.length > 0);
  const railVisible = !forceSingleSpaceFallback && (!autoHideSingleSpaceRail || hasMultipleSpaces);
  const { snapshot: govSnapshot } = useRequestGovernance({
    background: true,
    enabled: railVisible,
  });

  const spaceScope = layoutPrefs.spaceScope ?? ALL_SPACE_SCOPE;
  const focusedKey = spaceScopeToKey(spaceScope);
  const cleanPathname = stripPlacePrefix(location.pathname);
  const surfaceTail = extractSurfaceTail(location.pathname);
  const onGlobalSurface = surfaceTail !== null;
  const lastLocalConversationRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      surfaceTail === null &&
      parsePlaceConnectionId(location.pathname) === undefined &&
      location.pathname !== '/'
    ) {
      lastLocalConversationRef.current = `${location.pathname}${location.search}`;
    }
  }, [location.pathname, location.search, surfaceTail]);

  const localSource = useMemo(
    () => multiSpaceSources.find((src) => !src.isRemote),
    [multiSpaceSources],
  );
  const localActivity = sourceRunningState(localSource);
  const blockingCount = useMemo(
    () => countBlockingInteractions(multiSpaceSources),
    [multiSpaceSources],
  );
  const runningSessionsCount = useMemo(
    () => countRunningSessions(multiSpaceSources),
    [multiSpaceSources],
  );
  const liveRunningCount = Math.max(runningSessionsCount, govSnapshot?.active ?? 0);
  const inboxUrgentCount = Math.max(needsYouCount, blockingCount);

  // Single-space auto-hide: only collapses when `?singleSpace=1` is active or
  // the user explicitly opted into `autoHideSingleSpaceRail` with a single space.
  if (!railVisible) {
    return null;
  }
  const localSpaceTitle =
    activeLocalHomeId === MAIN_SPACE_ID
      ? t('sidebar.space.thisComputer')
      : (localSpaces.find((s) => s.id === activeLocalHomeId)?.name ?? here?.name ?? activeLocalHomeId);
  const localBadge = deriveSpaceBadge(localSpaceTitle, 'PC', locale);

  const selectAllSpaces = () => {
    writeLayoutPreferences({
      spaceScope: ALL_SPACE_SCOPE,
      sidebarCollapsed: layoutPrefs.sidebarCollapsed,
    });
    if (cleanPathname !== '/spaces') {
      void navigate('/spaces');
    }
  };

  const selectAggregatedInbox = () => {
    writeLayoutPreferences({
      spaceScope: ALL_SPACE_SCOPE,
      sidebarCollapsed: layoutPrefs.sidebarCollapsed,
    });
    if (location.pathname !== '/activity') {
      void navigate('/activity');
    }
  };

  const selectAggregatedUsage = () => {
    writeLayoutPreferences({
      spaceScope: ALL_SPACE_SCOPE,
      sidebarCollapsed: layoutPrefs.sidebarCollapsed,
    });
    if (location.pathname !== '/usage') {
      void navigate('/usage');
    }
  };

  const selectThisComputer = () => {
    const targetKey = localSpaceKey ?? activeLocalHomeId;
    writeLayoutPreferences({
      spaceScope: spaceKeyToScope(targetKey),
      sidebarCollapsed: onGlobalSurface && surfaceTail !== '/spaces' ? layoutPrefs.sidebarCollapsed : false,
    });
    if (surfaceTail === '/spaces') {
      const firstActiveSessionId = localSource?.sessions.find((s) => !s.archived)?.id;
      const fallbackLocalHref =
        lastLocalConversationRef.current ??
        (firstActiveSessionId !== undefined
          ? `/s/${encodeURIComponent(firstActiveSessionId)}`
          : '/new');
      void navigate(fallbackLocalHref);
      return;
    }
    if (surfaceTail !== null && location.pathname.startsWith('/p/')) {
      void navigate(surfaceTail);
    }
  };

  const selectRemoteComputer = (record: RemoteConnection) => {
    writeLayoutPreferences({
      spaceScope: `remote:${record.id}`,
      sidebarCollapsed: onGlobalSurface && surfaceTail !== '/spaces' ? layoutPrefs.sidebarCollapsed : false,
    });
    if (surfaceTail === '/spaces') {
      const remoteSrc = multiSpaceSources.find((item) => item.spaceKey === `remote:${record.id}`);
      const firstActiveRemoteId = remoteSrc?.sessions.find((s) => !s.archived)?.id;
      void navigate(
        firstActiveRemoteId !== undefined
          ? `/p/${encodeURIComponent(record.id)}/s/${encodeURIComponent(firstActiveRemoteId)}`
          : `/p/${encodeURIComponent(record.id)}/new`,
      );
      return;
    }
    if (surfaceTail !== null) {
      // Preserve the current surface (`待办` / `运行` / `能力` / `定时` / `记忆` / `角色` / `设置`) inside that remote computer's scope!
      const placeSurfaceSupported =
        surfaceTail === '/activity' ||
        surfaceTail === '/usage' ||
        surfaceTail.startsWith('/capabilities') ||
        surfaceTail === '/cron' ||
        surfaceTail === '/memory' ||
        surfaceTail.startsWith('/personas') ||
        surfaceTail === '/archived' ||
        surfaceTail.startsWith('/settings');
      if (placeSurfaceSupported) {
        void navigate(`/p/${encodeURIComponent(record.id)}${surfaceTail}`);
      }
    }
  };

  const selectOtherLocalSpace = (space: SpaceListItem) => {
    const mode = launchWindowMode(readDesktopPrefs().windowMode);
    void enterSpace(host, space.id, mode, { inPlace: mode === 'switch' });
  };

  const toggleSessionDrawer = () => {
    writeLayoutPreferences({ sidebarCollapsed: sessionPanelOpen });
  };

  const isAllSpacesActive = cleanPathname === '/spaces';
  const isAggInboxActive =
    spaceScope === ALL_SPACE_SCOPE && location.pathname === '/activity';
  const isAggUsageActive =
    spaceScope === ALL_SPACE_SCOPE && location.pathname === '/usage';
  const isThisComputerActive =
    cleanPathname !== '/spaces' &&
    focusedKey !== undefined &&
    !focusedKey.startsWith('remote:');

  return (
    <aside
      data-app-rail
      aria-label={t('sidebar.space.switcherAria')}
      className={`relative hidden h-full w-[52px] shrink-0 select-none flex-col items-center bg-canvas py-2.5 md:flex ${
        sessionPanelOpen
          ? 'after:pointer-events-none after:absolute after:top-3 after:right-0 after:bottom-3 after:w-px after:bg-hairline/80'
          : ''
      }`}
    >
      <div
        data-rail-aggregated-group
        className="flex w-full shrink-0 flex-col items-center gap-1"
      >
        <RailIconButton
          active={isAllSpacesActive}
          label={`${t('sidebar.space.allSpaces')} · ${t('spaces.hub.title')}`}
          icon="profileThink"
          hook={{ 'data-rail-all-spaces': '' }}
          dotTone={!isAllSpacesActive && unreadCount > 0 ? 'ink' : 'none'}
          onClick={selectAllSpaces}
        />
        <RailIconButton
          active={isAggInboxActive}
          label={`${t('sidebar.space.allSpaces')} · ${t('sidebar.mode.inbox')}`}
          icon="bell"
          hook={{ 'data-rail-agg-inbox': '' }}
          badgeCount={inboxUrgentCount > 0 ? inboxUrgentCount : undefined}
          badgeTone="attention"
          dotTone={!isAggInboxActive && inboxUrgentCount === 0 && unreadCount > 0 ? 'ink' : 'none'}
          onClick={selectAggregatedInbox}
        />
        <RailIconButton
          active={isAggUsageActive}
          label={`${t('sidebar.space.allSpaces')} · ${t('nav.usage')}`}
          icon="usage"
          hook={{ 'data-rail-agg-usage': '' }}
          badgeCount={!isAggUsageActive && liveRunningCount > 0 ? liveRunningCount : undefined}
          badgeTone="muted"
          onClick={selectAggregatedUsage}
        />
      </div>

      <div aria-hidden className="my-2 h-px w-5 shrink-0 bg-hairline-strong/65" />

      <div
        data-rail-spaces
        className="flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <SpaceTileButton
          active={isThisComputerActive}
          label={localSpaceTitle}
          badgeText={localBadge.text}
          monospace={localBadge.mono}
          dotState={
            localActivity === 'needs-you'
              ? 'needs-you'
              : localActivity === 'working'
                ? 'working'
                : 'none'
          }
          dataAttr="local:current"
          onClick={selectThisComputer}
        />

        {remoteComputers.map((record) => {
          const remoteKey = `remote:${record.id}`;
          const src = multiSpaceSources.find((item) => item.spaceKey === remoteKey);
          const activity = sourceRunningState(src);
          const health = healthBySpace?.get(remoteKey);
          const isOnline = record.state === 'online' && health?.state !== 'offline';
          const isActive = focusedKey === remoteKey;
          const badge = deriveSpaceBadge(record.label, 'RM', locale);
          return (
            <SpaceTileButton
              key={record.id}
              active={isActive}
              label={record.label}
              badgeText={badge.text}
              monospace={badge.mono}
              isRemote
              dotState={
                activity === 'needs-you'
                  ? 'needs-you'
                  : activity === 'working'
                    ? 'working'
                    : isOnline
                      ? 'none'
                      : 'offline'
              }
              dataAttr={remoteKey}
              onClick={() => {
                selectRemoteComputer(record);
              }}
            />
          );
        })}

        {otherLocalSpaces.length > 0 ? (
          <div aria-hidden className="my-0.5 h-px w-3.5 shrink-0 bg-hairline" />
        ) : null}

        {otherLocalSpaces.map((space) => {
          const spaceLabel = space.name ?? space.id;
          const badge = deriveSpaceBadge(spaceLabel, 'SP', locale);
          return (
            <SpaceTileButton
              key={space.id}
              active={false}
              label={spaceLabel}
              badgeText={badge.text}
              monospace={badge.mono}
              colorHex={space.color}
              dataAttr={`space:${space.id}`}
              onClick={() => {
                selectOtherLocalSpace(space);
              }}
            />
          );
        })}

        <button
          type="button"
          data-rail-add-space
          aria-label={t('sidebar.space.switcherAria')}
          title={t('sidebar.space.switcherAria')}
          onClick={() => {
            void navigate('/settings/spaces');
          }}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
        >
          <Icon name="plus" size={14} />
        </button>
      </div>

      <div className="mt-auto flex w-full shrink-0 flex-col items-center pt-2">
        <RailIconButton
          active={false}
          label={sessionPanelOpen ? t('sidebar.collapseSidebar') : t('sidebar.expandSidebar')}
          icon={sessionPanelOpen ? 'collapse' : 'expand'}
          hook={{ 'data-sidebar-toggle': sessionPanelOpen ? 'collapse' : 'expand' }}
          onClick={toggleSessionDrawer}
        />
      </div>
    </aside>
  );
}
