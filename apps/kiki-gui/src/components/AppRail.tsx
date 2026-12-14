import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import { Popover } from '@base-ui/react/popover';
import { Tooltip } from '@base-ui/react/tooltip';
import { useQuery } from '@tanstack/react-query';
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
  type SidebarMode,
} from '@kiki/session-core/settings';

import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { useI18n } from '../i18n';
import { useLayoutPreferences } from '../lib/layoutHooks';
import {
  isConversationPathname,
  parsePlaceRoute,
  placeHrefForSpaceKey,
  stripPlacePrefix,
} from '../lib/placeRoutes';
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
  resolveSpaceScope,
  spaceKeyToScope,
  spaceScopeToKey,
  useMainFleetFallback,
  type LocalHomeStatusItem,
  type MultiSpaceHealth,
} from '../lib/useMultiSpaceSessions';
import { useConnection, type ConnectionValue } from '../state/connection';
import { useOptionalInstalledPlugins } from './capabilities/usePlugins';
import { useDirtyGuard, useGuardedNavigate } from './dirtyGuard';
import { Icon, resolvePluginSlotIconName, type IconName } from './icons';
import { MiniContextMenu, type MiniMenuEntry } from './MiniContextMenu';
import {
  buildPluginPanelHref,
  fetchPluginGuiSlots,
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

/** Extract the active full-page surface tail (e.g. `/usage`, `/p/:id/usage`, or `/h/:id/usage` -> `/usage(...)`), or `null` when on a conversation route. */
export function extractSurfaceTail(pathname: string): string | null {
  const clean = stripPlacePrefix(pathname);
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
      !session.archived &&
      (session.pending_interaction === 'approval' ||
        session.pending_interaction === 'question')
    ) {
      return 'needs-you';
    }
  }
  for (const session of source.sessions) {
    if (!session.archived && (session.busy === true || session.executing === true)) {
      return 'working';
    }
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

function countSpaceRunningSessions(source: SpaceConversationSource | undefined): number {
  if (source === undefined) return 0;
  let count = 0;
  for (const session of source.sessions) {
    if (!session.archived && (session.busy === true || session.executing === true)) {
      count += 1;
    }
  }
  return count;
}

function scrollSidebarToTop(): void {
  if (typeof document === 'undefined') return;
  const scroller =
    document.querySelector<HTMLElement>('[data-sidebar-scroll]') ??
    document.querySelector<HTMLElement>('[data-session-list]');
  if (scroller !== null && typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top: 0, behavior: 'smooth' });
  } else if (scroller !== null) {
    scroller.scrollTop = 0;
  }
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? '');
}

function formatRailShortcut(slotNumber: number, mac: boolean): string {
  return mac ? `⌘${slotNumber}` : `Ctrl+${slotNumber}`;
}

interface RailSideTooltipProps {
  readonly primary: string;
  readonly secondary?: string;
  readonly shortcut?: string;
  readonly children: ReactElement;
}

function RailSideTooltip({
  primary,
  secondary,
  shortcut,
  children,
}: RailSideTooltipProps) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner
          side="right"
          align="center"
          sideOffset={10}
          collisionPadding={8}
          positionMethod="fixed"
          className="pointer-events-none"
          style={{ zIndex: floatingSurfaceZIndex(null) }}
        >
          <Tooltip.Popup
            data-rail-tooltip=""
            className="anim-enter pointer-events-none flex max-w-[260px] items-center gap-2 rounded-[8px] bg-ink px-2.5 py-1.5 text-[12px] leading-4 font-normal text-paper shadow-md outline-none"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate font-normal text-paper">{primary}</div>
              {secondary !== undefined && secondary !== '' ? (
                <div className="truncate text-[11px] leading-3.5 font-normal text-paper/70">
                  {secondary}
                </div>
              ) : null}
            </div>
            {shortcut !== undefined && shortcut !== '' ? (
              <kbd className="shrink-0 rounded-[4px] border border-paper/20 bg-paper/10 px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-normal text-paper/85">
                {shortcut}
              </kbd>
            ) : null}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

type LeftPillIdleTone = 'none' | 'unread' | 'attention';

function RailLeftPill({
  active,
  idleTone = 'none',
  scopeStyle = false,
}: {
  readonly active: boolean;
  readonly idleTone?: LeftPillIdleTone;
  readonly scopeStyle?: boolean;
}) {
  return (
    <span
      aria-hidden
      data-rail-left-pill={active ? 'active' : idleTone}
      className={`pointer-events-none absolute top-1/2 left-0 -translate-y-1/2 rounded-r-full transition-all duration-[var(--kiki-motion-quick)] motion-reduce:transition-none ${
        scopeStyle ? 'w-[3px]' : 'w-[2.5px]'
      } ${
        active
          ? scopeStyle
            ? 'h-5 bg-ink opacity-100'
            : 'h-4 bg-ink opacity-100'
          : idleTone === 'attention'
            ? 'h-2 bg-attention opacity-100 group-hover:h-3.5'
            : idleTone === 'unread'
              ? 'h-1.5 bg-ink/50 opacity-100 group-hover:h-3.5 group-hover:bg-ink/65'
              : 'h-0 bg-ink/45 opacity-0 group-hover:h-3.5 group-hover:opacity-100'
      }`}
    />
  );
}

interface RailIconButtonProps {
  readonly active: boolean;
  readonly ariaLabel: string;
  readonly tooltipPrimary: string;
  readonly tooltipSecondary?: string;
  readonly shortcut?: string;
  readonly icon: IconName;
  readonly hook?: Record<string, string>;
  readonly ariaExpanded?: boolean;
  readonly scopeStyle?: boolean;
  readonly badgeCount?: number;
  readonly badgeTone?: 'attention' | 'muted';
  readonly dotTone?: 'attention' | 'ink' | 'none';
  readonly onClick: () => void;
}

function RailIconButton({
  active,
  ariaLabel,
  tooltipPrimary,
  tooltipSecondary,
  shortcut,
  icon,
  hook,
  ariaExpanded,
  scopeStyle = false,
  badgeCount,
  badgeTone = 'attention',
  dotTone = 'none',
  onClick,
}: RailIconButtonProps) {
  const idleTone: LeftPillIdleTone =
    !active && scopeStyle && dotTone === 'attention'
      ? 'attention'
      : !active && scopeStyle && dotTone === 'ink'
        ? 'unread'
        : 'none';

  return (
    <div className="group relative flex w-full items-center justify-center">
      <RailLeftPill active={active} idleTone={idleTone} scopeStyle={scopeStyle} />
      <RailSideTooltip
        primary={tooltipPrimary}
        secondary={tooltipSecondary}
        shortcut={shortcut}
      >
        <button
          type="button"
          {...hook}
          aria-current={active ? 'page' : undefined}
          aria-expanded={ariaExpanded}
          aria-label={ariaLabel}
          onClick={onClick}
          className={`relative flex h-9 w-9 shrink-0 items-center justify-center transition-[transform,border-radius,background-color,color,box-shadow] duration-[var(--kiki-motion-instant)] active:translate-y-[1px] active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:translate-y-0 motion-reduce:active:scale-100 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
            scopeStyle
              ? active
                ? 'rounded-[10px] bg-paper text-ink shadow-[var(--kiki-sheet-shadow)]'
                : 'rounded-[13px] text-ink-soft hover:rounded-[10px] hover:bg-ink/[0.06] hover:text-ink'
              : active
                ? 'rounded-[10px] bg-paper text-ink shadow-[var(--kiki-sheet-shadow)]'
                : 'rounded-[10px] text-ink-faint hover:bg-ink/[0.055] hover:text-ink'
          }`}
        >
          <Icon name={icon} size={16} />
          {badgeCount !== undefined && badgeCount > 0 ? (
            <span
              aria-hidden
              data-rail-badge={badgeTone}
              className={`pointer-events-none absolute -top-0.5 -right-1 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 font-mono text-[9.5px] leading-none tabular-nums ring-2 ring-canvas ${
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
      </RailSideTooltip>
    </div>
  );
}

export type SpaceDotState =
  | 'needs-you'
  | 'working'
  | 'action-required'
  | 'reconnecting'
  | 'degraded'
  | 'online'
  | 'offline'
  | 'none';

function rendersCutoutStatusDot(dotState: SpaceDotState): boolean {
  return (
    dotState === 'needs-you' ||
    dotState === 'action-required' ||
    dotState === 'working' ||
    dotState === 'reconnecting' ||
    dotState === 'degraded'
  );
}

interface SpaceTileButtonProps {
  readonly active: boolean;
  readonly ariaLabel: string;
  readonly tooltipPrimary: string;
  readonly tooltipSecondary?: string;
  readonly shortcut?: string;
  readonly badgeText?: string;
  readonly icon?: IconName;
  readonly monospace?: boolean;
  readonly colorHex?: string;
  readonly dotState?: SpaceDotState;
  readonly dataAttr: string;
  readonly extraHook?: Record<string, string>;
  readonly onClick: () => void;
  readonly onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}

function SpaceTileButton({
  active,
  ariaLabel,
  tooltipPrimary,
  tooltipSecondary,
  shortcut,
  badgeText,
  icon,
  monospace = false,
  colorHex,
  dotState = 'none',
  dataAttr,
  extraHook,
  onClick,
  onContextMenu,
}: SpaceTileButtonProps) {
  const idleTone: LeftPillIdleTone =
    !active && (dotState === 'needs-you' || dotState === 'action-required')
      ? 'attention'
      : 'none';
  const showCutoutDot = rendersCutoutStatusDot(dotState);
  const isOffline = dotState === 'offline';

  return (
    <div className="group relative flex w-full items-center justify-center">
      <RailLeftPill active={active} idleTone={idleTone} scopeStyle />
      <RailSideTooltip
        primary={tooltipPrimary}
        secondary={tooltipSecondary}
        shortcut={shortcut}
      >
        <button
          type="button"
          {...extraHook}
          data-rail-space={dataAttr}
          data-rail-space-dot={dotState !== 'none' ? dotState : undefined}
          aria-current={active ? 'page' : undefined}
          aria-label={ariaLabel}
          onClick={onClick}
          onContextMenu={onContextMenu}
          className={`relative flex h-9 w-9 shrink-0 items-center justify-center px-1 text-[10.5px] leading-none transition-[transform,border-radius,background-color,color,box-shadow] duration-[var(--kiki-motion-instant)] active:translate-y-[1px] active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:translate-y-0 motion-reduce:active:scale-100 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
            monospace ? 'font-mono' : 'font-sans'
          } ${
            active
              ? 'rounded-[10px] bg-paper font-bold text-ink shadow-[var(--kiki-sheet-shadow)]'
              : isOffline
                ? 'rounded-[14px] border border-dashed border-hairline-strong bg-transparent font-normal text-ink-faint opacity-55 hover:rounded-[10px] hover:opacity-85'
                : 'rounded-[14px] bg-ink/[0.045] font-normal text-ink-soft hover:rounded-[10px] hover:bg-ink/[0.08] hover:text-ink'
          }`}
        >
          {icon !== undefined ? (
            <Icon name={icon} size={16} />
          ) : (
            <span className="truncate">{badgeText}</span>
          )}
          {colorHex !== undefined ? (
            <span
              aria-hidden
              data-rail-space-color-bar=""
              style={{ backgroundColor: colorHex }}
              className="pointer-events-none absolute bottom-[3px] left-1/2 h-[2px] w-2.5 -translate-x-1/2 rounded-full opacity-85"
            />
          ) : null}
          {showCutoutDot ? (
            <span
              aria-hidden
              data-rail-space-cutout-dot={dotState}
              className={`pointer-events-none absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-canvas ${
                dotState === 'needs-you' || dotState === 'action-required'
                  ? 'bg-attention'
                  : dotState === 'working'
                    ? 'bg-ink'
                    : dotState === 'reconnecting'
                      ? 'bg-accent animate-pulse motion-reduce:animate-none'
                      : 'bg-amber-rule'
              }`}
            />
          ) : null}
        </button>
      </RailSideTooltip>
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
  unavailable,
  label,
  unavailableReason,
  item,
  manifestIcon,
  dotTone,
  onClick,
  onContextMenu,
}: {
  readonly active: boolean;
  readonly unavailable: boolean;
  readonly label: string;
  readonly unavailableReason?: string;
  readonly item: ResolvedRailPluginItem;
  readonly manifestIcon?: string;
  readonly dotTone: ResolvedRailPluginItem['dotTone'];
  readonly onClick: () => void;
  readonly onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <div className="group relative flex w-full items-center justify-center">
      <RailLeftPill active={active} />
      <RailSideTooltip
        primary={label}
        secondary={unavailable ? unavailableReason : undefined}
      >
        <button
          type="button"
          data-rail-plugin={item.key}
          data-rail-plugin-unavailable={unavailable ? 'true' : undefined}
          aria-current={active ? 'page' : undefined}
          aria-disabled={unavailable ? 'true' : undefined}
          aria-label={unavailable && unavailableReason !== undefined ? `${label} · ${unavailableReason}` : label}
          onClick={onClick}
          onContextMenu={onContextMenu}
          className={`group relative flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] transition-[transform,background-color,color,opacity] duration-[var(--kiki-motion-instant)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
            unavailable
              ? 'cursor-not-allowed text-ink-faint opacity-40'
              : active
                ? 'bg-paper text-ink shadow-[var(--kiki-sheet-shadow)] active:translate-y-[1px] active:scale-[0.95]'
                : 'text-ink-faint hover:bg-ink/[0.055] hover:text-ink active:translate-y-[1px] active:scale-[0.95]'
          }`}
        >
          <RailPluginGlyph
            active={active}
            manifestIcon={manifestIcon}
            slotIcon={item.icon}
            pluginId={item.pluginId}
            panelId={item.panelId}
          />
          {!unavailable && item.badgeText !== undefined && item.badgeText !== '' ? (
            <span
              aria-hidden
              data-rail-plugin-badge={item.key}
              className="pointer-events-none absolute -top-0.5 -right-1 inline-flex h-3.5 max-w-6 items-center justify-center truncate rounded-full border border-hairline/80 bg-paper/95 px-1 font-mono text-[9px] leading-none font-normal text-ink-soft tabular-nums"
            >
              {item.badgeText}
            </span>
          ) : !unavailable && dotTone !== 'none' ? (
            <span
              aria-hidden
              data-rail-plugin-dot={dotTone}
              className={`pointer-events-none absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full ${RAIL_PLUGIN_DOT_CLASSES[dotTone]}`}
            />
          ) : null}
        </button>
      </RailSideTooltip>
    </div>
  );
}

interface ReturnToConversationTarget {
  readonly lens: string;
  readonly href: string;
  readonly sidebarMode?: SidebarMode;
}

export interface AppRailProps {
  readonly sessionPanelOpen: boolean;
  readonly needsYouCount: number;
  readonly unreadCount: number;
  readonly multiSpaceSources: readonly SpaceConversationSource[];
  readonly healthBySpace?: ReadonlyMap<string, MultiSpaceHealth>;
  readonly localHomeStatuses?: readonly LocalHomeStatusItem[];
  readonly hasMultipleSpaces?: boolean;
  readonly forceSingleSpaceFallback?: boolean;
}

export function AppRail({
  sessionPanelOpen,
  needsYouCount,
  unreadCount,
  multiSpaceSources,
  healthBySpace,
  localHomeStatuses = [],
  hasMultipleSpaces: hasMultipleSpacesProp,
  forceSingleSpaceFallback = false,
}: AppRailProps) {
  const { t, locale } = useI18n();
  const host = useHost();
  const location = useLocation();
  const navigate = useGuardedNavigate();
  const dirtyGuard = useDirtyGuard();
  const layoutPrefs = useLayoutPreferences();
  const {
    client,
    localClient,
    config,
    meta,
    connectionId,
    sshLabel,
    connectionSource,
    localSpaceKey,
  } = useConnection();

  const desktop = isDesktopHost(host);
  const macKeys = useMemo(() => isMacPlatform(), []);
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
  const activeRootSpaceId = inBrokeredScope
    ? (localSpaceKey ?? MAIN_SPACE_ID)
    : (here !== null && !here.homeId.startsWith('remote:')
        ? here.homeId
        : (meta?.current_space_id ?? localSpaceKey ?? currentSpaceId()));
  const localServerHomeId = !inBrokeredScope ? meta?.server_home_id : undefined;

  const localSpaces = spacesQuery.data ?? [];
  const hasMainSpace =
    activeRootSpaceId === MAIN_SPACE_ID ||
    localSpaces.some((item) => item.id === MAIN_SPACE_ID);
  const effectiveLocalSpaces = useMemo<readonly SpaceListItem[]>(() => {
    if (activeRootSpaceId === MAIN_SPACE_ID) return localSpaces;
    if (localSpaces.some((item) => item.id === activeRootSpaceId)) return localSpaces;
    return [
      ...localSpaces,
      {
        id: activeRootSpaceId,
        name:
          here !== null && here.homeId === activeRootSpaceId && typeof here.name === 'string' && here.name !== ''
            ? here.name
            : activeRootSpaceId,
        color: here !== null && here.homeId === activeRootSpaceId ? here.color : undefined,
        preset: here !== null && here.homeId === activeRootSpaceId ? here.preset : undefined,
        path: '',
        primary: false,
      },
    ];
  }, [activeRootSpaceId, here, localSpaces]);
  const mainFleetFallback = useMainFleetFallback(
    host,
    desktop && activeRootSpaceId !== MAIN_SPACE_ID && hasMainSpace,
  );
  const otherLocalSpaces = useMemo(
    () =>
      hasMainSpace
        ? effectiveLocalSpaces.filter((item) => item.id !== MAIN_SPACE_ID)
        : effectiveLocalSpaces,
    [effectiveLocalSpaces, hasMainSpace],
  );
  const effectiveRemoteRaw = useMemo(() => {
    const direct = remoteQuery.data ?? [];
    if (direct.length > 0) return direct;
    return mainFleetFallback.data?.remoteConnections ?? [];
  }, [mainFleetFallback.data?.remoteConnections, remoteQuery.data]);
  const remoteComputers = useMemo(
    () => dedupeCanonicalGuiConnections(effectiveRemoteRaw, localServerHomeId),
    [effectiveRemoteRaw, localServerHomeId],
  );

  const autoHideSingleSpaceRail = layoutPrefs.autoHideSingleSpaceRail === true;
  const additionalLocalSpacesCount = hasMainSpace
    ? otherLocalSpaces.length
    : Math.max(0, effectiveLocalSpaces.length - 1);
  const hasMultipleSpaces =
    !forceSingleSpaceFallback &&
    (hasMultipleSpacesProp === true || remoteComputers.length > 0 || additionalLocalSpacesCount > 0);
  const isIsolatedSingleSpace = !hasMainSpace && !hasMultipleSpaces;
  const railVisible = !forceSingleSpaceFallback && (!autoHideSingleSpaceRail || hasMultipleSpaces);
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
  const [spaceContextMenu, setSpaceContextMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly space: SpaceListItem;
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

  const rootSpaceScope = spaceKeyToScope(activeRootSpaceId);
  const spaceScope = resolveSpaceScope(layoutPrefs.spaceScope, {
    rootSpaceKey: activeRootSpaceId,
    forceSingleSpace: forceSingleSpaceFallback,
    allowAllScope: !isIsolatedSingleSpace,
  });
  const focusedKey = spaceScopeToKey(spaceScope);
  const activePlaceRoute = useMemo(() => parsePlaceRoute(location.pathname), [location.pathname]);
  const cleanPathname = stripPlacePrefix(location.pathname);
  const activeRoutePlaceKey = activePlaceRoute !== undefined ? activePlaceRoute.spaceKey : activeRootSpaceId;
  const currentFullHref = `${location.pathname}${location.search}${location.hash}`;
  const onConversation = isConversationPathname(location.pathname);

  const sidebarMode: SidebarMode = layoutPrefs.sidebarMode ?? 'sessions';
  const isAllSpacesHubActive = cleanPathname === '/spaces';
  const isAggUsageActive =
    (isIsolatedSingleSpace ? spaceScope === rootSpaceScope : spaceScope === ALL_SPACE_SCOPE) &&
    location.pathname === '/usage';
  const isAggregatedOverlay = isAllSpacesHubActive || isAggUsageActive;
  const isAggInboxActive =
    !isAggregatedOverlay &&
    (isIsolatedSingleSpace ? spaceScope === rootSpaceScope : spaceScope === ALL_SPACE_SCOPE) &&
    sidebarMode === 'inbox';
  const isAllConversationsActive =
    !isIsolatedSingleSpace &&
    !isAggregatedOverlay &&
    spaceScope === ALL_SPACE_SCOPE &&
    sidebarMode !== 'inbox';

  // Query active local child home's own `pluginGuiSlots` when viewing `/h/:homeId/...`
  // so child homes with `plugins=false` (e.g. `Subtext`) never execute `main`-only plugin actions.
  const activePlaceBrokerConnection = useMemo<ConnectionValue | null>(() => {
    if (activePlaceRoute?.kind !== 'local-home' || railPluginItems.length === 0) return null;
    const rawOrigin = (config?.url ?? '').trim().replace(/\/+$/u, '');
    const origin =
      rawOrigin === ''
        ? (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://127.0.0.1')
        : rawOrigin;
    const targetUrl = `${origin}/api/local-homes/${encodeURIComponent(activePlaceRoute.homeId)}`;
    return {
      config: { url: targetUrl, token: config?.token ?? '' },
    } as unknown as ConnectionValue;
  }, [activePlaceRoute, config?.token, config?.url, railPluginItems.length]);

  const activePlaceSlotsQuery = useQuery({
    queryKey: ['plugins', 'gui-slots-place-guard', activePlaceRoute?.kind === 'local-home' ? activePlaceRoute.scope : 'root'] as const,
    queryFn: ({ signal }) =>
      activePlaceBrokerConnection !== null
        ? fetchPluginGuiSlots(activePlaceBrokerConnection, {}, signal)
        : Promise.resolve([]),
    enabled: railVisible && activePlaceBrokerConnection !== null,
    staleTime: 30_000,
    retry: false,
  });

  const placeAvailablePluginIds = useMemo(() => {
    if (activePlaceRoute?.kind !== 'local-home') return null;
    if (activePlaceSlotsQuery.data === undefined) return null;
    return new Set(activePlaceSlotsQuery.data.map((slot) => slot.pluginId));
  }, [activePlaceRoute, activePlaceSlotsQuery.data]);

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

  // Per-place conversation route memory (`lastConversationByPlaceRef`) + `lastAllConversationRef` + `Ret`.
  const lastConversationByPlaceRef = useRef<Map<string, string>>(new Map());
  const lastAllConversationRef = useRef<string | null>(null);
  const returnToConversationRef = useRef<ReturnToConversationTarget | null>(null);

  const validSpaceKeys = useMemo(() => {
    const keys = new Set<string>([activeRootSpaceId]);
    if (hasMainSpace) {
      keys.add(MAIN_SPACE_ID);
    }
    for (const remote of remoteComputers) {
      keys.add(`remote:${remote.id}`);
    }
    for (const space of otherLocalSpaces) {
      keys.add(space.id);
    }
    return keys;
  }, [activeRootSpaceId, hasMainSpace, otherLocalSpaces, remoteComputers]);

  useEffect(() => {
    if (!onConversation) return;
    lastConversationByPlaceRef.current.set(activeRoutePlaceKey, currentFullHref);
    lastAllConversationRef.current = currentFullHref;
  }, [activeRoutePlaceKey, currentFullHref, onConversation]);

  // Evict revoked/removed targets from stored return slots.
  useEffect(() => {
    for (const key of lastConversationByPlaceRef.current.keys()) {
      if (!validSpaceKeys.has(key)) {
        lastConversationByPlaceRef.current.delete(key);
      }
    }
    const ret = returnToConversationRef.current;
    if (ret !== null && ret.lens !== ALL_SPACE_SCOPE) {
      const retKey = spaceScopeToKey(ret.lens);
      if (retKey !== undefined && !validSpaceKeys.has(retKey)) {
        returnToConversationRef.current = null;
      }
    }
  }, [validSpaceKeys]);

  const resolvePlaceConversationHref = useCallback(
    (spaceKey: string): string => {
      const remembered = lastConversationByPlaceRef.current.get(spaceKey);
      if (remembered !== undefined) {
        const rememberedPlace = parsePlaceRoute(remembered.split(/[?#]/)[0] ?? remembered);
        const rememberedKey = rememberedPlace !== undefined ? rememberedPlace.spaceKey : activeRootSpaceId;
        if (rememberedKey === spaceKey) {
          return remembered;
        }
      }
      const src = multiSpaceSources.find((item) => item.spaceKey === spaceKey);
      const firstActiveId = src?.sessions.find((session) => !session.archived)?.id;
      if (firstActiveId !== undefined) {
        return placeHrefForSpaceKey(spaceKey, `/s/${encodeURIComponent(firstActiveId)}`);
      }
      return placeHrefForSpaceKey(spaceKey, '/new');
    },
    [activeRootSpaceId, multiSpaceSources],
  );

  const resolveAllConversationHref = useCallback((): string => {
    const remembered = lastAllConversationRef.current;
    if (remembered !== null) {
      const pathnameOnly = remembered.split(/[?#]/)[0] ?? remembered;
      const parsed = parsePlaceRoute(pathnameOnly);
      const ownerKey = parsed !== undefined ? parsed.spaceKey : activeRootSpaceId;
      if (validSpaceKeys.has(ownerKey)) {
        return remembered;
      }
    }
    return resolvePlaceConversationHref(activeRootSpaceId);
  }, [activeRootSpaceId, resolvePlaceConversationHref, validSpaceKeys]);

  const commitTransition = useCallback(
    (options: {
      readonly nextScope?: string;
      readonly nextSidebarMode?: SidebarMode;
      readonly nextSidebarCollapsed?: boolean;
      readonly nextReturn?: ReturnToConversationTarget | null | 'keep';
      readonly targetHref?: string;
    }) => {
      const {
        nextScope,
        nextSidebarMode,
        nextSidebarCollapsed,
        nextReturn = 'keep',
        targetHref,
      } = options;

      const applyState = () => {
        if (nextReturn !== 'keep') {
          returnToConversationRef.current = nextReturn;
        }
        if (
          nextScope !== undefined ||
          nextSidebarMode !== undefined ||
          nextSidebarCollapsed !== undefined
        ) {
          writeLayoutPreferences({
            ...(nextScope !== undefined ? { spaceScope: nextScope } : {}),
            ...(nextSidebarMode !== undefined ? { sidebarMode: nextSidebarMode } : {}),
            ...(nextSidebarCollapsed !== undefined ? { sidebarCollapsed: nextSidebarCollapsed } : {}),
          });
        }
      };

      const needsNavigation = targetHref !== undefined && targetHref !== currentFullHref;
      if (!needsNavigation) {
        applyState();
        return;
      }

      if (dirtyGuard?.runAction !== undefined) {
        void dirtyGuard.runAction(() => {
          applyState();
        }, targetHref);
        return;
      }

      applyState();
      void navigate(targetHref);
    },
    [currentFullHref, dirtyGuard, navigate],
  );

  const snapshotReturnTarget = useCallback((): ReturnToConversationTarget => {
    const href = onConversation
      ? currentFullHref
      : spaceScope === ALL_SPACE_SCOPE
        ? resolveAllConversationHref()
        : resolvePlaceConversationHref(focusedKey ?? activeRootSpaceId);
    return { lens: spaceScope, href, sidebarMode };
  }, [
    activeRootSpaceId,
    currentFullHref,
    focusedKey,
    onConversation,
    resolveAllConversationHref,
    resolvePlaceConversationHref,
    sidebarMode,
    spaceScope,
  ]);

  const restoreFromReturnSlot = useCallback(() => {
    const saved = returnToConversationRef.current;
    const restoredLens = saved?.lens ?? ALL_SPACE_SCOPE;
    const restoredKey = spaceScopeToKey(restoredLens);
    const validLens =
      restoredLens === ALL_SPACE_SCOPE || (restoredKey !== undefined && validSpaceKeys.has(restoredKey))
        ? restoredLens
        : ALL_SPACE_SCOPE;
    const effectiveLens =
      isIsolatedSingleSpace && validLens === ALL_SPACE_SCOPE ? rootSpaceScope : validLens;
    const fallbackHref =
      effectiveLens === ALL_SPACE_SCOPE
        ? resolveAllConversationHref()
        : resolvePlaceConversationHref(spaceScopeToKey(effectiveLens) ?? activeRootSpaceId);
    const targetHref = saved?.href ?? fallbackHref;
    commitTransition({
      nextScope: effectiveLens,
      nextSidebarMode: saved?.sidebarMode,
      nextSidebarCollapsed: false,
      nextReturn: null,
      targetHref,
    });
  }, [
    activeRootSpaceId,
    commitTransition,
    isIsolatedSingleSpace,
    resolveAllConversationHref,
    resolvePlaceConversationHref,
    rootSpaceScope,
    validSpaceKeys,
  ]);

  const selectAllConversations = useCallback(() => {
    if (isAllConversationsActive && onConversation) {
      if (!sessionPanelOpen) {
        writeLayoutPreferences({ sidebarCollapsed: false });
      } else {
        scrollSidebarToTop();
      }
      return;
    }
    if (onConversation) {
      commitTransition({
        nextScope: ALL_SPACE_SCOPE,
        nextSidebarMode: 'sessions',
        nextSidebarCollapsed: false,
        nextReturn: null,
      });
      return;
    }
    const targetHref =
      isAggregatedOverlay && returnToConversationRef.current !== null
        ? returnToConversationRef.current.href
        : resolveAllConversationHref();
    commitTransition({
      nextScope: ALL_SPACE_SCOPE,
      nextSidebarMode: 'sessions',
      nextSidebarCollapsed: false,
      nextReturn: null,
      targetHref,
    });
  }, [
    commitTransition,
    isAggregatedOverlay,
    isAllConversationsActive,
    onConversation,
    resolveAllConversationHref,
    sessionPanelOpen,
  ]);

  const selectAggInbox = useCallback(() => {
    const inboxScope = isIsolatedSingleSpace ? rootSpaceScope : ALL_SPACE_SCOPE;
    if (isAggInboxActive && sessionPanelOpen) {
      writeLayoutPreferences({ sidebarMode: 'sessions' });
      return;
    }
    if (isAggInboxActive && !sessionPanelOpen) {
      writeLayoutPreferences({ sidebarCollapsed: false, sidebarMode: 'inbox' });
      return;
    }
    if (onConversation) {
      commitTransition({
        nextScope: inboxScope,
        nextSidebarMode: 'inbox',
        nextSidebarCollapsed: false,
        nextReturn: null,
      });
      return;
    }
    const targetHref =
      returnToConversationRef.current !== null
        ? returnToConversationRef.current.href
        : isIsolatedSingleSpace
          ? resolvePlaceConversationHref(activeRootSpaceId)
          : resolveAllConversationHref();
    commitTransition({
      nextScope: inboxScope,
      nextSidebarMode: 'inbox',
      nextSidebarCollapsed: false,
      nextReturn: null,
      targetHref,
    });
  }, [
    activeRootSpaceId,
    commitTransition,
    isAggInboxActive,
    isIsolatedSingleSpace,
    onConversation,
    resolveAllConversationHref,
    resolvePlaceConversationHref,
    rootSpaceScope,
    sessionPanelOpen,
  ]);

  const selectAggregatedOverlay = useCallback(
    (overlayHref: '/spaces' | '/usage', alreadyActive: boolean) => {
      if (alreadyActive) {
        restoreFromReturnSlot();
        return;
      }
      const nextReturn = isAggregatedOverlay ? 'keep' : snapshotReturnTarget();
      commitTransition({
        nextScope: isIsolatedSingleSpace ? rootSpaceScope : ALL_SPACE_SCOPE,
        nextSidebarCollapsed: layoutPrefs.sidebarCollapsed,
        nextReturn,
        targetHref: overlayHref,
      });
    },
    [
      commitTransition,
      isAggregatedOverlay,
      isIsolatedSingleSpace,
      layoutPrefs.sidebarCollapsed,
      restoreFromReturnSlot,
      rootSpaceScope,
      snapshotReturnTarget,
    ],
  );

  const selectPlaceInSpa = useCallback(
    (targetSpaceKey: string) => {
      const targetScope = spaceKeyToScope(targetSpaceKey);
      const alreadyFocused = !isAggregatedOverlay && focusedKey === targetSpaceKey && sidebarMode !== 'inbox';
      if (onConversation && activeRoutePlaceKey === targetSpaceKey) {
        if (alreadyFocused) {
          if (!sessionPanelOpen) {
            writeLayoutPreferences({ sidebarCollapsed: false });
          } else {
            scrollSidebarToTop();
          }
          return;
        }
        commitTransition({
          nextScope: targetScope,
          nextSidebarMode: 'sessions',
          nextSidebarCollapsed: false,
          nextReturn: null,
        });
        return;
      }
      const targetHref = resolvePlaceConversationHref(targetSpaceKey);
      commitTransition({
        nextScope: targetScope,
        nextSidebarMode: 'sessions',
        nextSidebarCollapsed: false,
        nextReturn: null,
        targetHref,
      });
    },
    [
      activeRoutePlaceKey,
      commitTransition,
      focusedKey,
      isAggregatedOverlay,
      onConversation,
      resolvePlaceConversationHref,
      sessionPanelOpen,
      sidebarMode,
    ],
  );

  const selectMainSpace = useCallback(() => {
    if (activeRootSpaceId !== MAIN_SPACE_ID) {
      const mode = launchWindowMode(readDesktopPrefs().windowMode);
      void enterSpace(host, MAIN_SPACE_ID, mode, { inPlace: mode === 'switch' });
      return;
    }
    selectPlaceInSpa(MAIN_SPACE_ID);
  }, [activeRootSpaceId, host, selectPlaceInSpa]);

  const selectRemoteComputer = useCallback(
    (record: RemoteConnection) => {
      const hasDirectRemote = (remoteQuery.data ?? []).some((item) => item.id === record.id);
      if (activeRootSpaceId !== MAIN_SPACE_ID && !hasDirectRemote) {
        const mode = launchWindowMode(readDesktopPrefs().windowMode);
        void enterSpace(host, MAIN_SPACE_ID, mode, { inPlace: mode === 'switch' });
        return;
      }
      selectPlaceInSpa(`remote:${record.id}`);
    },
    [activeRootSpaceId, host, remoteQuery.data, selectPlaceInSpa],
  );

  const selectOtherLocalSpace = useCallback(
    (space: SpaceListItem) => {
      const mode = launchWindowMode(readDesktopPrefs().windowMode);
      if (activeRootSpaceId === space.id) {
        selectPlaceInSpa(space.id);
        return;
      }
      if (activeRootSpaceId === MAIN_SPACE_ID && mode === 'switch') {
        selectPlaceInSpa(space.id);
        return;
      }
      void enterSpace(host, space.id, mode, { inPlace: mode === 'switch' });
    },
    [activeRootSpaceId, host, selectPlaceInSpa],
  );

  // Desktop-only keyboard shortcuts (`Ctrl/Cmd+1..9` matching visible space slots in rail order).
  useEffect(() => {
    if (!desktop || !railVisible || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const mod = macKeys ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey) return;
      const match = /^Digit([1-9])$/.exec(event.code);
      if (match?.[1] === undefined) return;
      const slot = Number(match[1]);
      const orderedSlots: Array<
        | { readonly kind: 'all' }
        | { readonly kind: 'main' }
        | { readonly kind: 'remote'; readonly record: RemoteConnection }
        | { readonly kind: 'local'; readonly space: SpaceListItem }
      > = [
        ...(!isIsolatedSingleSpace ? [{ kind: 'all' as const }] : []),
        ...(hasMainSpace ? [{ kind: 'main' as const }] : []),
        ...(hasMainSpace
          ? [
              ...remoteComputers.map((record) => ({ kind: 'remote' as const, record })),
              ...otherLocalSpaces.map((space) => ({ kind: 'local' as const, space })),
            ]
          : [
              ...otherLocalSpaces.map((space) => ({ kind: 'local' as const, space })),
              ...remoteComputers.map((record) => ({ kind: 'remote' as const, record })),
            ]),
      ];
      const target = orderedSlots[slot - 1];
      if (target === undefined) return;
      event.preventDefault();
      if (target.kind === 'all') {
        selectAllConversations();
      } else if (target.kind === 'main') {
        selectMainSpace();
      } else if (target.kind === 'remote') {
        selectRemoteComputer(target.record);
      } else {
        selectOtherLocalSpace(target.space);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    desktop,
    hasMainSpace,
    isIsolatedSingleSpace,
    macKeys,
    otherLocalSpaces,
    railVisible,
    remoteComputers,
    selectAllConversations,
    selectMainSpace,
    selectOtherLocalSpace,
    selectRemoteComputer,
  ]);

  const mainSource = useMemo(
    () =>
      multiSpaceSources.find((src) => src.spaceKey === MAIN_SPACE_ID),
    [multiSpaceSources],
  );
  const mainActivity = sourceRunningState(mainSource);
  const mainRunningCount = useMemo(() => countSpaceRunningSessions(mainSource), [mainSource]);
  const blockingCount = useMemo(
    () => countBlockingInteractions(multiSpaceSources),
    [multiSpaceSources],
  );
  const runningSessionsCount = useMemo(
    () => countRunningSessions(multiSpaceSources),
    [multiSpaceSources],
  );
  const inboxUrgentCount = Math.max(needsYouCount, blockingCount);

  const localHomeStatusMap = useMemo(() => {
    const map = new Map<string, LocalHomeStatusItem>();
    for (const status of localHomeStatuses) {
      map.set(status.id, status);
    }
    return map;
  }, [localHomeStatuses]);

  if (!railVisible) {
    return null;
  }

  const mainSpaceTitle = t('sidebar.space.thisComputer');
  const mainBadge = deriveSpaceBadge(mainSpaceTitle, 'PC', locale);
  const mainSecondary =
    mainRunningCount > 0
      ? t('spaces.hub.pulseRunning', { count: mainRunningCount })
      : undefined;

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

  const isPluginUnavailableInActivePlace = (item: ResolvedRailPluginItem): boolean =>
    placeAvailablePluginIds !== null && !placeAvailablePluginIds.has(item.pluginId);

  const openRailPluginFullPage = (item: ResolvedRailPluginItem) => {
    if (isPluginUnavailableInActivePlace(item)) return;
    const panelId = resolvePluginPanelId(item);
    if (panelId === undefined) return;
    const routePrefix = activePlaceRoute !== undefined ? activePlaceRoute.prefix : '';
    const href = buildPluginPanelHref({
      pluginId: item.pluginId,
      panelId,
      sessionId: activeSessionId,
    });
    const fullTarget = `${routePrefix}${href}`;
    if (activePanelParam === item.key) {
      restoreFromReturnSlot();
      return;
    }
    const nextReturn = !isAggregatedOverlay && returnToConversationRef.current === null
      ? snapshotReturnTarget()
      : 'keep';
    commitTransition({
      nextReturn,
      targetHref: fullTarget,
    });
  };

  const activateRailPlugin = (item: ResolvedRailPluginItem) => {
    if (isPluginUnavailableInActivePlace(item)) return;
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
    if (item.openMode === 'page' || activePlaceRoute !== undefined) {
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

  const pluginUnavailableLabel =
    locale === 'zh' ? '当前空间未启用此插件' : 'Unavailable in this space';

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
          ...(resolvePluginPanelId(pluginContextMenu.item) !== undefined &&
          !isPluginUnavailableInActivePlace(pluginContextMenu.item)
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

  const spaceContextMenuEntries: readonly MiniMenuEntry[] =
    spaceContextMenu === null
      ? []
      : [
          {
            key: 'open-window',
            label: t('sidebar.space.openInStandaloneWindow'),
            run: () => {
              void enterSpace(host, spaceContextMenu.space.id, 'windows');
            },
          },
        ];

  const isMainSpaceActive =
    !isAggregatedOverlay &&
    activeRootSpaceId === MAIN_SPACE_ID &&
    focusedKey === MAIN_SPACE_ID;

  const renderLocalSpaceTile = (
    space: SpaceListItem,
    slotNumber: number,
    allowContextMenu: boolean,
  ): ReactElement => {
    const spaceLabel = space.name ?? space.id;
    const badge = deriveSpaceBadge(spaceLabel, 'SP', locale);
    const childSrc = multiSpaceSources.find((item) => item.spaceKey === space.id);
    const childActivity = sourceRunningState(childSrc);
    const childStatus = localHomeStatusMap.get(space.id);
    const childRunning = Math.max(
      countSpaceRunningSessions(childSrc),
      childStatus?.busyCount ?? 0,
    );
    const childPending = childStatus?.pendingCount ?? 0;
    const dotState: SpaceDotState =
      childActivity === 'needs-you' || childPending > 0
        ? 'needs-you'
        : childActivity === 'working' || childRunning > 0
          ? 'working'
          : 'none';
    const isActive = !isAggregatedOverlay && focusedKey === space.id;
    const secondary =
      childRunning > 0
        ? t('spaces.hub.pulseRunning', { count: childRunning })
        : undefined;
    return (
      <SpaceTileButton
        key={space.id}
        active={isActive}
        ariaLabel={spaceLabel}
        tooltipPrimary={spaceLabel}
        tooltipSecondary={secondary}
        shortcut={desktop && slotNumber <= 9 ? formatRailShortcut(slotNumber, macKeys) : undefined}
        badgeText={badge.text}
        monospace={badge.mono}
        colorHex={space.color}
        dotState={dotState}
        dataAttr={`space:${space.id}`}
        onClick={() => {
          selectOtherLocalSpace(space);
        }}
        onContextMenu={
          allowContextMenu && desktop
            ? (event) => {
                event.preventDefault();
                setSpaceContextMenu({ x: event.clientX, y: event.clientY, space });
              }
            : undefined
        }
      />
    );
  };

  return (
    <Tooltip.Provider delay={160} closeDelay={0} timeout={450}>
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
          role="group"
          aria-label={t('rail.agg.aria')}
          className="relative flex w-full shrink-0 flex-col items-center gap-1"
        >
          <RailIconButton
            active={isAllSpacesHubActive}
            ariaLabel={`${t('sidebar.space.allSpaces')} · ${t('spaces.hub.title')}`}
            tooltipPrimary={t('spaces.hub.title')}
            tooltipSecondary={t('sidebar.space.allSpaces')}
            icon="compass"
            hook={{ 'data-rail-all-spaces': '' }}
            onClick={() => {
              selectAggregatedOverlay('/spaces', isAllSpacesHubActive);
            }}
          />
          <RailIconButton
            active={isAggUsageActive}
            ariaLabel={`${t('sidebar.space.allSpaces')} · ${t('nav.usage')}`}
            tooltipPrimary={t('nav.usage')}
            tooltipSecondary={
              runningSessionsCount > 0
                ? t('spaces.hub.pulseRunning', { count: runningSessionsCount })
                : t('sidebar.space.allSpaces')
            }
            icon="usage"
            hook={{ 'data-rail-agg-usage': '' }}
            badgeCount={!isAggUsageActive && runningSessionsCount > 0 ? runningSessionsCount : undefined}
            badgeTone="muted"
            onClick={() => {
              selectAggregatedOverlay('/usage', isAggUsageActive);
            }}
          />
          <RailIconButton
            active={isAggInboxActive}
            ariaLabel={`${t('sidebar.space.allSpaces')} · ${t('sidebar.mode.inbox')}`}
            tooltipPrimary={t('sidebar.mode.inbox')}
            tooltipSecondary={
              inboxUrgentCount > 0
                ? `${inboxUrgentCount} · ${t('sidebar.space.allSpaces')}`
                : t('sidebar.space.allSpaces')
            }
            icon="bell"
            hook={{ 'data-rail-agg-inbox': '' }}
            badgeCount={inboxUrgentCount > 0 ? inboxUrgentCount : undefined}
            badgeTone="attention"
            dotTone={!isAggInboxActive && inboxUrgentCount === 0 && unreadCount > 0 ? 'ink' : 'none'}
            onClick={selectAggInbox}
          />
        </div>

        <div aria-hidden className="my-2 h-px w-5 shrink-0 bg-hairline-strong/65" />

        <div
          data-rail-spaces
          className="flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {!isIsolatedSingleSpace ? (
            <SpaceTileButton
              active={isAllConversationsActive}
              ariaLabel={t('sidebar.space.allSpaces')}
              tooltipPrimary={t('sidebar.space.allSpaces')}
              tooltipSecondary={
                runningSessionsCount > 0
                  ? t('spaces.hub.pulseRunning', { count: runningSessionsCount })
                  : undefined
              }
              shortcut={desktop ? formatRailShortcut(1, macKeys) : undefined}
              icon="layoutGrid"
              dotState={
                !isAllConversationsActive && !isAggInboxActive && inboxUrgentCount > 0
                  ? 'needs-you'
                  : !isAllConversationsActive && !isAggInboxActive && unreadCount > 0
                    ? 'working'
                    : 'none'
              }
              dataAttr="all"
              extraHook={{ 'data-rail-all-conversations': '' }}
              onClick={selectAllConversations}
            />
          ) : null}
          {hasMainSpace ? (
            <SpaceTileButton
              active={isMainSpaceActive}
              ariaLabel={mainSpaceTitle}
              tooltipPrimary={mainSpaceTitle}
              tooltipSecondary={mainSecondary}
              shortcut={desktop ? formatRailShortcut(2, macKeys) : undefined}
              badgeText={mainBadge.text}
              monospace={mainBadge.mono}
              dotState={
                mainActivity === 'needs-you'
                  ? 'needs-you'
                  : mainActivity === 'working'
                    ? 'working'
                    : 'none'
              }
              dataAttr="local:main"
              onClick={selectMainSpace}
            />
          ) : null}

          {!hasMainSpace
            ? otherLocalSpaces.map((space, localIdx) =>
                renderLocalSpaceTile(space, (isIsolatedSingleSpace ? 1 : 2) + localIdx, false),
              )
            : null}

          {!hasMainSpace && remoteComputers.length > 0 ? (
            <div aria-hidden className="my-0.5 h-px w-3.5 shrink-0 bg-hairline" />
          ) : null}

          {remoteComputers.map((record, remoteIdx) => {
            const remoteKey = `remote:${record.id}`;
            const src = multiSpaceSources.find((item) => item.spaceKey === remoteKey);
            const activity = sourceRunningState(src);
            const remoteRunning = countSpaceRunningSessions(src);
            const health = healthBySpace?.get(remoteKey);
            const ext = readExtendedRemoteConnection(record);
            const actionRequired =
              record.fingerprintToVerify !== undefined ||
              ext.state === 'authentication_required' ||
              ext.state === 'identity_changed';
            const reachable = isRemoteReachableState(ext.state) && health?.state !== 'offline';
            const slowLink = reachable && typeof record.rttMs === 'number' && record.rttMs >= 1_200;
            const dotState: SpaceDotState =
              activity === 'needs-you'
                ? 'needs-you'
                : activity === 'working'
                  ? 'working'
                  : actionRequired
                    ? 'action-required'
                    : ext.state === 'reconnecting'
                      ? 'reconnecting'
                      : (ext.state === 'degraded' || slowLink) && reachable
                        ? 'degraded'
                        : reachable
                          ? 'online'
                          : 'offline';
            const isActive = !isAggregatedOverlay && focusedKey === remoteKey;
            const badge = deriveSpaceBadge(record.label, 'RM', locale);
            const rttText = reachable ? formatCompactRtt(record.rttMs) : undefined;
            const stateLabel = t(connectionStateKey(ext.state));
            const secondaryParts = [
              stateLabel,
              rttText,
              remoteRunning > 0 ? t('spaces.hub.pulseRunning', { count: remoteRunning }) : undefined,
            ].filter((part): part is string => part !== undefined && part !== '');
            const secondary = secondaryParts.join(' · ');
            const ariaLabel = secondary !== '' ? `${record.label} · ${secondary}` : record.label;
            const slotNumber = hasMainSpace
              ? 3 + remoteIdx
              : (isIsolatedSingleSpace ? 1 : 2) + otherLocalSpaces.length + remoteIdx;
            return (
              <SpaceTileButton
                key={record.id}
                active={isActive}
                ariaLabel={ariaLabel}
                tooltipPrimary={record.label}
                tooltipSecondary={secondary}
                shortcut={desktop && slotNumber <= 9 ? formatRailShortcut(slotNumber, macKeys) : undefined}
                badgeText={badge.text}
                monospace={badge.mono}
                dotState={dotState}
                dataAttr={remoteKey}
                onClick={() => {
                  selectRemoteComputer(record);
                }}
              />
            );
          })}

          {hasMainSpace && otherLocalSpaces.length > 0 ? (
            <div aria-hidden className="my-0.5 h-px w-3.5 shrink-0 bg-hairline" />
          ) : null}

          {hasMainSpace
            ? otherLocalSpaces.map((space, localIdx) =>
                renderLocalSpaceTile(space, 3 + remoteComputers.length + localIdx, true),
              )
            : null}

          {hasMainSpace ? (
            <RailSideTooltip primary={t('spaces.hub.manageSpaces')}>
              <button
                type="button"
                data-rail-add-space
                aria-label={t('spaces.hub.manageSpaces')}
                onClick={() => {
                  if (cleanPathname === '/settings/spaces') return;
                  const nextReturn =
                    !isAggregatedOverlay && returnToConversationRef.current === null
                      ? snapshotReturnTarget()
                      : 'keep';
                  commitTransition({
                    nextReturn,
                    targetHref: '/settings/spaces',
                  });
                }}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-ink-faint transition-[transform,background-color,color] duration-[var(--kiki-motion-instant)] hover:bg-ink/[0.055] hover:text-ink active:translate-y-[1px] active:scale-[0.95] motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
              >
                <Icon name="plus" size={14} />
              </button>
            </RailSideTooltip>
          ) : null}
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
                const unavailable = isPluginUnavailableInActivePlace(item);
                const isActive =
                  !unavailable &&
                  (activePanelParam === item.key || activeInSessionPanelKey === item.key);
                return (
                  <RailPluginButton
                    key={item.key}
                    active={isActive}
                    unavailable={unavailable}
                    label={tooltip}
                    unavailableReason={pluginUnavailableLabel}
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
                  <RailSideTooltip
                    primary={t('rail.plugin.moreAria', { count: overflowRailPlugins.length })}
                  >
                    <Popover.Trigger
                      type="button"
                      data-rail-plugins-overflow={overflowRailPlugins.length}
                      aria-label={t('rail.plugin.moreAria', { count: overflowRailPlugins.length })}
                      className="flex h-8 w-9 shrink-0 items-center justify-center rounded-[10px] font-mono text-[11px] leading-none font-normal text-ink-faint tabular-nums transition-colors hover:bg-ink/[0.055] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
                    >
                      +{overflowRailPlugins.length}
                    </Popover.Trigger>
                  </RailSideTooltip>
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
                          const unavailable = isPluginUnavailableInActivePlace(item);
                          const isActive =
                            !unavailable &&
                            (activePanelParam === item.key || activeInSessionPanelKey === item.key);
                          return (
                            <button
                              key={item.key}
                              type="button"
                              disabled={unavailable}
                              data-rail-plugin-overflow-item={item.key}
                              onClick={() => {
                                if (unavailable) return;
                                setPluginOverflowOpen(false);
                                activateRailPlugin(item);
                              }}
                              onContextMenu={(event) => {
                                event.preventDefault();
                                setPluginOverflowOpen(false);
                                setPluginContextMenu({ x: event.clientX, y: event.clientY, item });
                              }}
                              className={`flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] leading-4 transition-colors ${
                                unavailable
                                  ? 'cursor-not-allowed opacity-40 text-ink-faint'
                                  : isActive
                                    ? 'font-bold text-ink hover:bg-paper'
                                    : 'font-normal text-ink-soft hover:bg-paper hover:text-ink'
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
                              {!unavailable && dotTone !== 'none' ? (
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
            ariaLabel={sessionPanelOpen ? t('sidebar.collapseSidebar') : t('sidebar.expandSidebar')}
            tooltipPrimary={sessionPanelOpen ? t('sidebar.collapseSidebar') : t('sidebar.expandSidebar')}
            icon={sessionPanelOpen ? 'panelLeftClose' : 'panelLeftOpen'}
            ariaExpanded={sessionPanelOpen}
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

        {spaceContextMenu !== null ? (
          <MiniContextMenu
            x={spaceContextMenu.x}
            y={spaceContextMenu.y}
            entries={spaceContextMenuEntries}
            onClose={() => {
              setSpaceContextMenu(null);
            }}
            ariaLabel={spaceContextMenu.space.name ?? spaceContextMenu.space.id}
            overlayId="rail-space-context-menu"
            dataAttribute="data-rail-space-menu"
          />
        ) : null}
      </aside>
    </Tooltip.Provider>
  );
}
