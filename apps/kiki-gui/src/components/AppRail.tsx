import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useLocation } from 'react-router-dom';

import type { RemoteConnection } from '@kiki/protocol';
import {
  resolvePluginLocalizedText,
  resolveRailPluginItems,
  type ResolvedRailPluginItem,
} from '@kiki/session-core';
import type { SpaceConversationSource } from '@kiki/session-core/sessions';
import {
  readDesktopPrefs,
  setRailPluginPinned,
  writeLayoutPreferences,
} from '@kiki/session-core/settings';

import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { useI18n } from '../i18n';
import { useLayoutPreferences } from '../lib/layoutHooks';
import { parsePlaceConnectionId, stripPlacePrefix } from '../lib/placeRoutes';
import { useThemedIcon } from '../lib/pluginIcon';
import { useSessionPluginPanelSnapshot } from '../lib/pluginPanelPreview';
import {
  connectionStateKey,
  dedupeCanonicalGuiConnections,
  deriveRelayStatusDotTone,
  formatCompactRtt,
  isRemoteReachableState,
  readExtendedRemoteConnection,
  useRelayStatus,
  useRemoteConnections,
} from '../lib/remoteConnections';
import { floatingSurfaceZIndex, registerOverlay } from '../lib/uiBusy';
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
import { useOptionalInstalledPlugins } from './capabilities/usePlugins';
import { useGuardedNavigate } from './dirtyGuard';
import { Icon, resolvePluginSlotIconName, type IconName } from './icons';
import { MiniContextMenu, type MiniMenuEntry } from './MiniContextMenu';
import {
  buildPluginPanelHref,
  useExecutePluginSlotAction,
  usePluginGuiSlots,
} from './plugins/PluginComposerSlots';
import { POPOVER_SURFACE_CLASS } from './popoverSurfaceClass';
import { deriveSpaceBadge } from './SpaceStamp';

const MAX_INLINE_RAIL_PLUGINS = 5;

const RAIL_PLUGIN_DOT_CLASSES: Readonly<
  Record<Exclude<ResolvedRailPluginItem['dotTone'], 'none'>, string>
> = {
  idle: 'bg-ink-faint/60',
  active: 'bg-accent',
  ok: 'bg-success',
  warn: 'bg-amber-rule',
  error: 'bg-danger',
};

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

type SpaceDotState =
  | 'needs-you'
  | 'working'
  | 'action-required'
  | 'reconnecting'
  | 'degraded'
  | 'online'
  | 'offline'
  | 'none';

interface SpaceTileButtonProps {
  readonly active: boolean;
  readonly label: string;
  readonly badgeText: string;
  readonly monospace?: boolean;
  readonly isRemote?: boolean;
  readonly colorHex?: string;
  readonly dotState?: SpaceDotState;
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
        data-rail-space-dot={dotState !== 'none' ? dotState : undefined}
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
              dotState === 'needs-you' || dotState === 'action-required'
                ? 'bg-attention'
                : dotState === 'working'
                  ? 'bg-ink'
                  : dotState === 'reconnecting'
                    ? 'bg-accent animate-pulse motion-reduce:animate-none'
                    : dotState === 'degraded'
                      ? 'bg-amber-rule'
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

function RailPluginGlyph({
  active,
  manifestIcon,
  slotIcon,
  pluginId,
  panelId,
}: {
  readonly active: boolean;
  readonly manifestIcon?: string;
  readonly slotIcon?: string;
  readonly pluginId: string;
  readonly panelId?: string;
}) {
  const [failedIcon, setFailedIcon] = useState<string>();
  const themedSrc = useThemedIcon(manifestIcon);
  useEffect(() => {
    setFailedIcon(undefined);
  }, [manifestIcon]);

  if (themedSrc !== undefined && failedIcon !== manifestIcon) {
    return (
      <img
        src={themedSrc}
        alt=""
        aria-hidden
        draggable={false}
        referrerPolicy="no-referrer"
        onError={() => {
          setFailedIcon(manifestIcon);
        }}
        className={`h-4 w-4 shrink-0 object-contain transition-opacity ${
          active ? 'opacity-100' : 'opacity-70 group-hover:opacity-100'
        }`}
      />
    );
  }

  const fallbackIcon = resolvePluginSlotIconName({
    icon: slotIcon,
    pluginId,
    panelId,
    fallback: 'plugin',
  });
  return <Icon name={fallbackIcon} size={16} />;
}

function RailPluginButton({
  active,
  label,
  item,
  manifestIcon,
  dotTone,
  onClick,
  onContextMenu,
}: {
  readonly active: boolean;
  readonly label: string;
  readonly item: ResolvedRailPluginItem;
  readonly manifestIcon?: string;
  readonly dotTone: ResolvedRailPluginItem['dotTone'];
  readonly onClick: () => void;
  readonly onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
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
        data-rail-plugin={item.key}
        aria-current={active ? 'page' : undefined}
        aria-label={label}
        title={label}
        onClick={onClick}
        onContextMenu={onContextMenu}
        className={`group relative flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
          active
            ? 'bg-paper text-ink shadow-[var(--kiki-sheet-shadow)]'
            : 'text-ink-faint hover:bg-ink/[0.05] hover:text-ink'
        }`}
      >
        <RailPluginGlyph
          active={active}
          manifestIcon={manifestIcon}
          slotIcon={item.icon}
          pluginId={item.pluginId}
          panelId={item.panelId}
        />
        {item.badgeText !== undefined && item.badgeText !== '' ? (
          <span
            aria-hidden
            data-rail-plugin-badge={item.key}
            className="pointer-events-none absolute -top-0.5 -right-1 inline-flex h-3.5 max-w-6 items-center justify-center truncate rounded-full border border-hairline/80 bg-paper/95 px-1 font-mono text-[9px] leading-none font-normal text-ink-soft tabular-nums"
          >
            {item.badgeText}
          </span>
        ) : dotTone !== 'none' ? (
          <span
            aria-hidden
            data-rail-plugin-dot={dotTone}
            className={`pointer-events-none absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full ${RAIL_PLUGIN_DOT_CLASSES[dotTone]}`}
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
    () => dedupeCanonicalGuiConnections(remoteQuery.data ?? [], localServerHomeId),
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
  const { slots: pluginGuiSlots } = usePluginGuiSlots({ enabled: railVisible });
  const { plugins: installedPlugins } = useOptionalInstalledPlugins();
  const relayStatusQuery = useRelayStatus(hasRemoteApi ? remoteClient : null, {
    enabled: railVisible,
  });
  const sessionPluginPanel = useSessionPluginPanelSnapshot();
  const { execute: executeSlotAction } = useExecutePluginSlotAction();
  const [pluginOverflowOpen, setPluginOverflowOpen] = useState(false);
  const pluginOverflowAnchorRef = useRef<HTMLDivElement>(null);
  const [pluginContextMenu, setPluginContextMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly item: ResolvedRailPluginItem;
  } | null>(null);

  useEffect(() => {
    if (!pluginOverflowOpen) return undefined;
    return registerOverlay('rail-plugins-overflow');
  }, [pluginOverflowOpen]);

  const pluginIconByPluginId = useMemo(() => {
    const map = new Map<string, string>();
    for (const plugin of installedPlugins) {
      if (typeof plugin.icon === 'string' && plugin.icon !== '') {
        map.set(plugin.id, plugin.icon);
      }
    }
    return map;
  }, [installedPlugins]);

  const railPluginItems = useMemo(
    () =>
      resolveRailPluginItems({
        slots: pluginGuiSlots,
        pinnedRailPlugins: layoutPrefs.pinnedRailPlugins,
        unpinnedRailPlugins: layoutPrefs.unpinnedRailPlugins,
      }),
    [layoutPrefs.pinnedRailPlugins, layoutPrefs.unpinnedRailPlugins, pluginGuiSlots],
  );
  const relayDotFallback = useMemo(
    () => deriveRelayStatusDotTone(relayStatusQuery.data),
    [relayStatusQuery.data],
  );

  const spaceScope = layoutPrefs.spaceScope ?? ALL_SPACE_SCOPE;
  const focusedKey = spaceScopeToKey(spaceScope);
  const cleanPathname = stripPlacePrefix(location.pathname);
  const surfaceTail = extractSurfaceTail(location.pathname);
  const onGlobalSurface = surfaceTail !== null;
  const activeSessionId = useMemo(() => {
    if (!cleanPathname.startsWith('/s/')) return undefined;
    const raw = cleanPathname.slice('/s/'.length).split('/')[0];
    return raw !== undefined && raw !== '' ? decodeURIComponent(raw) : undefined;
  }, [cleanPathname]);
  const activePanelParam = useMemo(
    () =>
      cleanPathname.startsWith('/capabilities')
        ? new URLSearchParams(location.search).get('panel')
        : null,
    [cleanPathname, location.search],
  );
  const activeInSessionPanelKey =
    activeSessionId !== undefined &&
    sessionPluginPanel.activePluginPanelKey !== undefined &&
    sessionPluginPanel.sessionId === activeSessionId
      ? sessionPluginPanel.activePluginPanelKey
      : undefined;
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

  const resolvePluginDotTone = (
    item: ResolvedRailPluginItem,
  ): ResolvedRailPluginItem['dotTone'] => {
    if (item.dotTone !== 'none') return item.dotTone;
    if (item.pluginId === 'kiki-relay') return relayDotFallback;
    return 'none';
  };

  const resolvePluginPanelId = (item: ResolvedRailPluginItem): string | undefined =>
    item.panelId ?? (item.action?.kind === 'open_plugin_panel' ? item.action.panelId : undefined);

  const openRailPluginFullPage = (item: ResolvedRailPluginItem) => {
    const panelId = resolvePluginPanelId(item);
    if (panelId === undefined) return;
    const placeId = parsePlaceConnectionId(location.pathname);
    const routePrefix = placeId !== undefined ? `/p/${encodeURIComponent(placeId)}` : '';
    const href = buildPluginPanelHref({
      pluginId: item.pluginId,
      panelId,
      sessionId: activeSessionId,
    });
    void navigate(`${routePrefix}${href}`);
  };

  const activateRailPlugin = (item: ResolvedRailPluginItem) => {
    const title = resolvePluginLocalizedText(item.title, locale);
    if (item.action !== undefined && item.action.kind !== 'open_plugin_panel') {
      void executeSlotAction(
        {
          pluginId: item.pluginId,
          label: title,
          action: item.action,
          sessionId: activeSessionId,
        },
        item.key,
      );
      return;
    }
    const panelId = resolvePluginPanelId(item);
    if (panelId === undefined) return;
    const placeId = parsePlaceConnectionId(location.pathname);
    if (item.openMode === 'page' || placeId !== undefined) {
      openRailPluginFullPage(item);
      return;
    }
    void executeSlotAction(
      {
        pluginId: item.pluginId,
        label: title,
        action: { kind: 'open_plugin_panel', panelId },
        sessionId: activeSessionId,
      },
      item.key,
    );
  };

  const hasPluginOverflow = railPluginItems.length > MAX_INLINE_RAIL_PLUGINS;
  const inlineRailPlugins = hasPluginOverflow
    ? railPluginItems.slice(0, MAX_INLINE_RAIL_PLUGINS)
    : railPluginItems;
  const overflowRailPlugins = hasPluginOverflow
    ? railPluginItems.slice(MAX_INLINE_RAIL_PLUGINS)
    : [];

  const pluginContextMenuEntries: readonly MiniMenuEntry[] =
    pluginContextMenu === null
      ? []
      : [
          {
            key: 'unpin',
            label: t('rail.plugin.unpinFromRail'),
            run: () => {
              setRailPluginPinned(
                pluginContextMenu.item.key,
                false,
                pluginContextMenu.item.defaultPinned,
              );
            },
          },
          ...(resolvePluginPanelId(pluginContextMenu.item) !== undefined
            ? [
                {
                  key: 'open-page',
                  label: t('rail.plugin.openInStage'),
                  run: () => {
                    openRailPluginFullPage(pluginContextMenu.item);
                  },
                },
              ]
            : []),
        ];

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
          const ext = readExtendedRemoteConnection(record);
          const actionRequired =
            record.fingerprintToVerify !== undefined ||
            ext.state === 'authentication_required' ||
            ext.state === 'identity_changed';
          const reachable = isRemoteReachableState(ext.state) && health?.state !== 'offline';
          const dotState: SpaceDotState =
            activity === 'needs-you'
              ? 'needs-you'
              : activity === 'working'
                ? 'working'
                : actionRequired
                  ? 'action-required'
                  : ext.state === 'reconnecting'
                    ? 'reconnecting'
                    : ext.state === 'degraded' && reachable
                      ? 'degraded'
                      : reachable
                        ? 'online'
                        : 'offline';
          const isActive = focusedKey === remoteKey;
          const badge = deriveSpaceBadge(record.label, 'RM', locale);
          const rttText = reachable ? formatCompactRtt(record.rttMs) : undefined;
          const stateLabel = t(connectionStateKey(ext.state));
          const tileLabel =
            rttText !== undefined
              ? `${record.label} · ${stateLabel} · ${rttText}`
              : `${record.label} · ${stateLabel}`;
          return (
            <SpaceTileButton
              key={record.id}
              active={isActive}
              label={tileLabel}
              badgeText={badge.text}
              monospace={badge.mono}
              isRemote
              dotState={dotState}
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

      {railPluginItems.length > 0 ? (
        <>
          <div aria-hidden className="my-2 h-px w-5 shrink-0 bg-hairline-strong/65" />
          <div
            ref={pluginOverflowAnchorRef}
            data-rail-plugins
            role="group"
            aria-label={t('st.sidebarNav.railPluginsTitle')}
            className="flex w-full shrink-0 flex-col items-center gap-1"
          >
            {inlineRailPlugins.map((item) => {
              const title = resolvePluginLocalizedText(item.title, locale);
              const tooltip =
                item.tooltip !== undefined
                  ? resolvePluginLocalizedText(item.tooltip, locale)
                  : title;
              const isActive =
                activePanelParam === item.key || activeInSessionPanelKey === item.key;
              return (
                <RailPluginButton
                  key={item.key}
                  active={isActive}
                  label={tooltip}
                  item={item}
                  manifestIcon={pluginIconByPluginId.get(item.pluginId)}
                  dotTone={resolvePluginDotTone(item)}
                  onClick={() => {
                    activateRailPlugin(item);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setPluginContextMenu({ x: event.clientX, y: event.clientY, item });
                  }}
                />
              );
            })}
            {hasPluginOverflow ? (
              <Popover.Root open={pluginOverflowOpen} onOpenChange={setPluginOverflowOpen}>
                <Popover.Trigger
                  type="button"
                  data-rail-plugins-overflow={overflowRailPlugins.length}
                  aria-label={t('rail.plugin.moreAria', { count: overflowRailPlugins.length })}
                  title={t('rail.plugin.moreAria', { count: overflowRailPlugins.length })}
                  className="flex h-8 w-9 shrink-0 items-center justify-center rounded-[10px] font-mono text-[11px] leading-none font-normal text-ink-faint tabular-nums transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
                >
                  +{overflowRailPlugins.length}
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner
                    side="right"
                    align="end"
                    sideOffset={8}
                    collisionPadding={8}
                    positionMethod="fixed"
                    style={{ zIndex: floatingSurfaceZIndex(pluginOverflowAnchorRef.current) }}
                    className="outline-none"
                  >
                    <Popover.Popup
                      data-rail-plugins-popover=""
                      aria-label={t('st.sidebarNav.railPluginsTitle')}
                      className={`anim-enter flex w-56 flex-col gap-0.5 p-1 outline-none ${POPOVER_SURFACE_CLASS}`}
                    >
                      {overflowRailPlugins.map((item) => {
                        const title = resolvePluginLocalizedText(item.title, locale);
                        const dotTone = resolvePluginDotTone(item);
                        const isActive =
                          activePanelParam === item.key || activeInSessionPanelKey === item.key;
                        return (
                          <button
                            key={item.key}
                            type="button"
                            data-rail-plugin-overflow-item={item.key}
                            onClick={() => {
                              setPluginOverflowOpen(false);
                              activateRailPlugin(item);
                            }}
                            onContextMenu={(event) => {
                              event.preventDefault();
                              setPluginOverflowOpen(false);
                              setPluginContextMenu({ x: event.clientX, y: event.clientY, item });
                            }}
                            className={`flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] leading-4 transition-colors hover:bg-paper ${
                              isActive ? 'font-bold text-ink' : 'font-normal text-ink-soft hover:text-ink'
                            }`}
                          >
                            <RailPluginGlyph
                              active={isActive}
                              manifestIcon={pluginIconByPluginId.get(item.pluginId)}
                              slotIcon={item.icon}
                              pluginId={item.pluginId}
                              panelId={item.panelId}
                            />
                            <span className="min-w-0 flex-1 truncate">{title}</span>
                            {dotTone !== 'none' ? (
                              <span
                                aria-hidden
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${RAIL_PLUGIN_DOT_CLASSES[dotTone]}`}
                              />
                            ) : null}
                          </button>
                        );
                      })}
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
            ) : null}
          </div>
        </>
      ) : null}

      <div className="mt-auto flex w-full shrink-0 flex-col items-center pt-2">
        <RailIconButton
          active={false}
          label={sessionPanelOpen ? t('sidebar.collapseSidebar') : t('sidebar.expandSidebar')}
          icon={sessionPanelOpen ? 'collapse' : 'expand'}
          hook={{ 'data-sidebar-toggle': sessionPanelOpen ? 'collapse' : 'expand' }}
          onClick={toggleSessionDrawer}
        />
      </div>

      {pluginContextMenu !== null ? (
        <MiniContextMenu
          x={pluginContextMenu.x}
          y={pluginContextMenu.y}
          entries={pluginContextMenuEntries}
          onClose={() => {
            setPluginContextMenu(null);
          }}
          ariaLabel={resolvePluginLocalizedText(pluginContextMenu.item.title, locale)}
          overlayId="rail-plugin-context-menu"
          dataAttribute="data-rail-plugin-menu"
        />
      ) : null}
    </aside>
  );
}
