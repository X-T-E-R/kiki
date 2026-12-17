/**
 * Local panel-layout preferences: sidebar + right-rail pixel widths and the
 * session-list grouping/sorting selection, all persisted to `localStorage`
 * under one `kiki.layout` key. This mirrors the `kiki.settings` pattern in
 * `lib/settings.ts` — a tiny pub/sub with a cached snapshot so components can
 * `useSyncExternalStore` without re-reading storage on every render.
 *
 * Widths are clamped to sensible min/max bounds on read and write so a stale
 * or hand-edited value can never paint a broken layout. Container width is
 * passed into the drag path so the stored value stays inside the viewport even
 * after a window resize.
 */

import { isSessionSortOrder, type SessionSortOrder } from '../sessions/sessionList';
import { activeSpace } from '../storage/spaceStorage';

/** Status filter chips: executing, awaiting input, cleanup unconfirmed, or idle. */
export type SessionStatusFilter = 'running' | 'needs-me' | 'cleanup-pending' | 'idle';
/** Archived visibility: hidden (default), included, or archived only. */
export type SessionArchivedFilter = 'hide' | 'include' | 'only';
/** Private visibility: hidden (default), included, or private only. */
export type SessionPrivateFilter = 'hide' | 'include' | 'only';

export interface SessionListFilters {
  /** Empty = any status; several = OR within the dimension. */
  status: readonly SessionStatusFilter[];
  /** Empty = every workspace; several = OR within the dimension. */
  workspaces: readonly string[];
  archived: SessionArchivedFilter;
  /** Undefined or `hide` excludes private sessions; `include` shows all; `only` shows private only. */
  private?: SessionPrivateFilter;
}

export const DEFAULT_SESSION_LIST_FILTERS: SessionListFilters = {
  status: [],
  workspaces: [],
  archived: 'hide',
};

export interface SessionListPreferences {
  /** `time` (recency buckets), `workspace` (one bucket per workspace) or
   * `none` (one flat list in the chosen sort order). */
  groupBy: 'time' | 'workspace' | 'none';
  sortBy: SessionSortOrder;
  filters: SessionListFilters;
}

/** Sidebar navigation destinations the user can show or tuck away. */
export type SidebarNavKey =
  | 'activity'
  | 'cron'
  | 'memory'
  | 'personas'
  | 'usage'
  | 'capabilities'
  | 'discover';

export const ALL_SIDEBAR_NAV_KEYS: readonly SidebarNavKey[] = [
  'memory',
  'personas',
  'usage',
  'activity',
  'capabilities',
  'cron',
  'discover',
];

/** Single-space navigation (when the outer AppRail is hidden): memory,
 * personas, usage and inbox lead the navigation; the rest start in "More tools". */
export const DEFAULT_PINNED_NAV_ITEMS: readonly SidebarNavKey[] = [
  'memory',
  'personas',
  'usage',
  'activity',
];

/** When the outer AppRail is active, cross-space Inbox lives in the left rail's
 * aggregation pod, while per-space PrimaryNav keeps memory, personas, and
 * single-space usage (`运行`) visible by default. */
export const RAIL_DEFAULT_PINNED_NAV_ITEMS: readonly SidebarNavKey[] = [
  'memory',
  'personas',
  'usage',
];

const PHONE_PINNED_NAV_ITEMS: readonly SidebarNavKey[] = [];

export interface ShownPinnedNavOptions {
  readonly phone?: boolean;
  readonly railActive?: boolean;
}

/**
 * The pinned tools a device shows. A phone that has never saved a choice
 * starts with none pinned, so its drawer opens on the conversation list
 * rather than a column of tool rows; when the outer AppRail is active,
 * per-space `activity` and `usage` start hidden unless the user turns them
 * back on via Settings or the sidebar view menu.
 */
export function shownPinnedNavItems(
  preferences: Pick<LayoutPreferences, 'pinnedNavItems' | 'railPinnedNavItems'>,
  options: boolean | ShownPinnedNavOptions = false,
): readonly SidebarNavKey[] {
  const phone = typeof options === 'boolean' ? options : options.phone === true;
  const railActive = typeof options === 'boolean' ? false : options.railActive === true;
  if (phone) {
    return preferences.pinnedNavItems === DEFAULT_PINNED_NAV_ITEMS
      ? PHONE_PINNED_NAV_ITEMS
      : preferences.pinnedNavItems;
  }
  if (railActive) {
    return preferences.railPinnedNavItems ?? RAIL_DEFAULT_PINNED_NAV_ITEMS;
  }
  return preferences.pinnedNavItems;
}

export type SidebarMode = 'inbox' | 'sessions';
export type PersonaSortOrder = 'name' | 'activity';

export type WorkbenchSlotDock = 'top' | 'bottom' | 'left' | 'right';

export interface WorkbenchSlotPref {
  readonly hidden?: boolean;
  readonly order?: number;
  readonly dock?: WorkbenchSlotDock;
}

export interface LayoutPreferences extends SessionListPreferences {
  /**
   * Explicit sidebar surface chosen by the user (`'inbox'` or `'sessions'`).
   * `undefined` means no explicit choice has been saved yet, so the sidebar
   * follows automatic attention routing (`needsYouCount > 0 ? 'inbox' : 'sessions'`).
   */
  sidebarMode?: SidebarMode;
  /** The persisted space filter for the sidebar; `all` shows every space. */
  spaceScope?: string;
  /** Sidebar (left) width in px. */
  sidebarWidth: number;
  /** Right rail width in px (the conversation /s/:id right panel). */
  railWidth: number;
  /**
   * Manual collapsed override for desktop left sidebar.
   * `undefined`: follow automatic responsive breakpoint (>=1280 expanded, 768-1279 collapsed).
   * `boolean`: user explicit toggle choice overriding automatic breakpoint.
   */
  sidebarCollapsed?: boolean;
  /**
   * Last open/closed choice for the docked right rail (wide layouts only; the
   * narrow overlay rail opens per visit).
   * `undefined`: follow the `railOpenByDefault` setting.
   * `boolean`: the user's explicit toggle, kept across sessions and reloads.
   */
  railOpen?: boolean;
  /**
   * Navigation destinations shown directly in the primary nav when the outer
   * AppRail is hidden (single-space fallback or mobile).
   */
  pinnedNavItems: readonly SidebarNavKey[];
  /**
   * Explicit navigation destinations shown in per-space PrimaryNav when the
   * outer AppRail is active (`undefined` defaults to `RAIL_DEFAULT_PINNED_NAV_ITEMS`).
   */
  railPinnedNavItems?: readonly SidebarNavKey[];
  /**
   * When true, automatically hide the 52px desktop AppRail whenever only a
   * single space exists (`false` by default so the rail stays steady).
   */
  autoHideSingleSpaceRail?: boolean;
  /** Plugin panels (`<pluginId>:<panelId>`) explicitly pinned to the leftmost AppRail by the user. */
  pinnedRailPlugins?: readonly string[];
  /** Self-declared `slot: "rail"` plugins (`<pluginId>:<panelId>`) explicitly unpinned from AppRail by the user. */
  unpinnedRailPlugins?: readonly string[];
  /** Whether that secondary navigation section is folded. Default: folded. */
  sidebarNavSectionCollapsed?: boolean;
  /** Whether the sidebar persona group is folded in single-space view. Default: expanded (`false`). */
  sidebarPersonaSectionCollapsed?: boolean;
  /** Whether the sidebar persona group is folded in `全部空间` aggregated view. Default: collapsed (`true`). */
  sidebarAllSpacesPersonaCollapsed?: boolean;
  /** Whether the sidebar persona preview fold (>5 personas) is expanded to show all. */
  sidebarPersonasShowAll?: boolean;
  /** Persona list ordering across sidebar and `/personas`: `'name'` (fixed & draggable, default) or `'activity'`. */
  personaSortBy?: PersonaSortOrder;
  /** Per-slot visibility, ordering, and dock overrides for workbench plugin slots (`<slot>:<pluginId>:<id>`). */
  workbenchSlots?: Readonly<Record<string, WorkbenchSlotPref>>;
}

export const SIDEBAR_DEFAULT_WIDTH = 264;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 480;

export const RAIL_DEFAULT_WIDTH = 300;
export const RAIL_MIN_WIDTH = 240;
export const RAIL_MAX_WIDTH = 520;

const STORAGE_KEY = 'kiki.layout';

export const DEFAULT_LAYOUT_PREFERENCES: LayoutPreferences = {
  groupBy: 'time',
  sortBy: 'updated-desc',
  filters: DEFAULT_SESSION_LIST_FILTERS,
  spaceScope: 'all',
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  railWidth: RAIL_DEFAULT_WIDTH,
  pinnedNavItems: DEFAULT_PINNED_NAV_ITEMS,
  sidebarNavSectionCollapsed: true,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function isGroupBy(value: unknown): value is LayoutPreferences['groupBy'] {
  return value === 'time' || value === 'workspace' || value === 'none';
}

function isSortBy(value: unknown): value is SessionSortOrder {
  return isSessionSortOrder(value);
}

function parseSidebarMode(value: unknown): SidebarMode | undefined {
  return value === 'sessions' || value === 'inbox' ? value : undefined;
}

function parsePersonaSortBy(value: unknown): PersonaSortOrder | undefined {
  return value === 'name' || value === 'activity' ? value : undefined;
}

function defaultSpaceScope(): string {
  const space = activeSpace();
  if (space !== null && space.isPrimary !== true && space.homeId !== '' && space.homeId !== 'main') {
    return space.homeId.startsWith('remote:') || space.homeId.startsWith('local:')
      ? space.homeId
      : `local:${space.homeId}`;
  }
  return 'all';
}

function parseSpaceScope(value: unknown): string {
  return typeof value === 'string' && value.trim() !== '' ? value : defaultSpaceScope();
}

const STATUS_FILTERS: readonly SessionStatusFilter[] = ['running', 'needs-me', 'cleanup-pending', 'idle'];

/** Tolerant nav read: unknown or duplicated entries drop out, and a malformed
 * value falls back to the default set instead of emptying the nav. */
export function parsePinnedNavItems(value: unknown): readonly SidebarNavKey[] {
  if (!Array.isArray(value)) return DEFAULT_PINNED_NAV_ITEMS;
  const valid = ALL_SIDEBAR_NAV_KEYS;
  const parsed = [...new Set(value.filter((item): item is SidebarNavKey => typeof item === 'string' && (valid as readonly string[]).includes(item)))];
  return parsed;
}

export function parseRailPluginRefs(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [
    ...new Set(
      value.filter(
        (item): item is string =>
          typeof item === 'string' &&
          item.trim().length >= 3 &&
          item.length <= 128 &&
          item.includes(':'),
      ),
    ),
  ].slice(0, 64);
}

export function parseWorkbenchSlots(value: unknown): Readonly<Record<string, WorkbenchSlotPref>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, WorkbenchSlotPref> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key.length < 3 || key.length > 160 || !key.includes(':')) continue;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const pref: WorkbenchSlotPref = {
      ...(typeof entry['hidden'] === 'boolean' ? { hidden: entry['hidden'] } : {}),
      ...(typeof entry['order'] === 'number' && Number.isFinite(entry['order'])
        ? { order: Math.max(-1000, Math.min(1000, Math.round(entry['order']))) }
        : {}),
      ...(entry['dock'] === 'top' || entry['dock'] === 'bottom' || entry['dock'] === 'left' || entry['dock'] === 'right'
        ? { dock: entry['dock'] }
        : {}),
    };
    if (Object.keys(pref).length > 0) out[key] = pref;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Tolerant filter read: unknown entries drop out instead of voiding the set. */
export function parseSessionListFilters(value: unknown): SessionListFilters {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return DEFAULT_SESSION_LIST_FILTERS;
  const record = value as Record<string, unknown>;
  const status = Array.isArray(record['status'])
    ? STATUS_FILTERS.filter((entry) => (record['status'] as unknown[]).includes(entry))
    : [];
  const workspaces = Array.isArray(record['workspaces'])
    ? [...new Set((record['workspaces'] as unknown[]).filter((entry): entry is string => typeof entry === 'string' && entry !== ''))]
    : [];
  const archivedRaw = record['archived'];
  const archived: SessionArchivedFilter =
    archivedRaw === 'include' || archivedRaw === 'only' ? archivedRaw : 'hide';
  const privateRaw = record['private'];
  const privateFilter: SessionPrivateFilter =
    privateRaw === 'include' || privateRaw === 'only' ? privateRaw : 'hide';
  return privateFilter === 'hide'
    ? { status, workspaces, archived }
    : { status, workspaces, archived, private: privateFilter };
}

function readObject(key: string): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readLayoutPreferences(): LayoutPreferences {
  const stored = readObject(STORAGE_KEY);
  const groupBy = stored['groupBy'];
  const sortBy = stored['sortBy'];
  const sidebarMode = stored['sidebarMode'];
  const spaceScope = stored['spaceScope'];
  const sidebarWidth = stored['sidebarWidth'];
  const railWidth = stored['railWidth'];
  const sidebarCollapsed = stored['sidebarCollapsed'];
  const railOpen = stored['railOpen'];
  const pinnedNavItems = parsePinnedNavItems(stored['pinnedNavItems']);
  const railPinnedNavItems = Array.isArray(stored['railPinnedNavItems'])
    ? parsePinnedNavItems(stored['railPinnedNavItems'])
    : undefined;
  const autoHideSingleSpaceRail = typeof stored['autoHideSingleSpaceRail'] === 'boolean'
    ? stored['autoHideSingleSpaceRail']
    : undefined;
  const pinnedRailPlugins = parseRailPluginRefs(stored['pinnedRailPlugins']);
  const unpinnedRailPlugins = parseRailPluginRefs(stored['unpinnedRailPlugins']);
  const sidebarNavSectionCollapsed = typeof stored['sidebarNavSectionCollapsed'] === 'boolean'
    ? stored['sidebarNavSectionCollapsed']
    : DEFAULT_LAYOUT_PREFERENCES.sidebarNavSectionCollapsed;
  const sidebarPersonaSectionCollapsed = typeof stored['sidebarPersonaSectionCollapsed'] === 'boolean'
    ? stored['sidebarPersonaSectionCollapsed']
    : undefined;
  const sidebarAllSpacesPersonaCollapsed = typeof stored['sidebarAllSpacesPersonaCollapsed'] === 'boolean'
    ? stored['sidebarAllSpacesPersonaCollapsed']
    : undefined;
  const sidebarPersonasShowAll = typeof stored['sidebarPersonasShowAll'] === 'boolean'
    ? stored['sidebarPersonasShowAll']
    : undefined;
  const personaSortBy = parsePersonaSortBy(stored['personaSortBy']);
  const workbenchSlots = parseWorkbenchSlots(stored['workbenchSlots']);
  const parsedSidebarMode = parseSidebarMode(sidebarMode);
  return {
    groupBy: isGroupBy(groupBy) ? groupBy : DEFAULT_LAYOUT_PREFERENCES.groupBy,
    sortBy: isSortBy(sortBy) ? sortBy : DEFAULT_LAYOUT_PREFERENCES.sortBy,
    ...(parsedSidebarMode !== undefined ? { sidebarMode: parsedSidebarMode } : {}),
    spaceScope: parseSpaceScope(spaceScope),
    filters: parseSessionListFilters(stored['filters']),
    sidebarWidth: clamp(
      typeof sidebarWidth === 'number' ? sidebarWidth : DEFAULT_LAYOUT_PREFERENCES.sidebarWidth,
      SIDEBAR_MIN_WIDTH,
      SIDEBAR_MAX_WIDTH,
    ),
    railWidth: clamp(
      typeof railWidth === 'number' ? railWidth : DEFAULT_LAYOUT_PREFERENCES.railWidth,
      RAIL_MIN_WIDTH,
      RAIL_MAX_WIDTH,
    ),
    sidebarCollapsed: typeof sidebarCollapsed === 'boolean' ? sidebarCollapsed : undefined,
    railOpen: typeof railOpen === 'boolean' ? railOpen : undefined,
    pinnedNavItems,
    ...(railPinnedNavItems !== undefined ? { railPinnedNavItems } : {}),
    ...(autoHideSingleSpaceRail !== undefined ? { autoHideSingleSpaceRail } : {}),
    ...(pinnedRailPlugins !== undefined ? { pinnedRailPlugins } : {}),
    ...(unpinnedRailPlugins !== undefined ? { unpinnedRailPlugins } : {}),
    sidebarNavSectionCollapsed,
    ...(sidebarPersonaSectionCollapsed !== undefined ? { sidebarPersonaSectionCollapsed } : {}),
    ...(sidebarAllSpacesPersonaCollapsed !== undefined ? { sidebarAllSpacesPersonaCollapsed } : {}),
    ...(sidebarPersonasShowAll !== undefined ? { sidebarPersonasShowAll } : {}),
    ...(personaSortBy !== undefined ? { personaSortBy } : {}),
    ...(workbenchSlots !== undefined ? { workbenchSlots } : {}),
  };
}

const listeners = new Set<() => void>();
let snapshotCache: LayoutPreferences | undefined;
let snapshotSpaceKey: string | null | undefined;

function publish(next: LayoutPreferences): LayoutPreferences {
  snapshotSpaceKey = activeSpace()?.homeId ?? null;
  snapshotCache = next;
  for (const listener of listeners) listener();
  return next;
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.storageArea !== undefined && event.storageArea !== null) {
    try {
      if (event.storageArea !== localStorage) return;
    } catch {
      return;
    }
  }
  if (event.key !== null && event.key !== STORAGE_KEY) return;
  publish(readLayoutPreferences());
}

let storageListening = false;
function attachStorageListener(): void {
  if (storageListening) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  window.addEventListener('storage', handleStorageEvent);
  storageListening = true;
}

function detachStorageListener(): void {
  if (!storageListening) return;
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('storage', handleStorageEvent);
  }
  storageListening = false;
}

export function subscribeLayoutPreferences(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) attachStorageListener();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) detachStorageListener();
  };
}

export function layoutPreferencesSnapshot(): LayoutPreferences {
  const currentKey = activeSpace()?.homeId ?? null;
  if (snapshotCache === undefined || snapshotSpaceKey !== currentKey) {
    snapshotSpaceKey = currentKey;
    snapshotCache = readLayoutPreferences();
  }
  return snapshotCache;
}

/** Test-only: drop the cached snapshot so the next read comes from storage. */
export function resetLayoutPreferencesForTests(): void {
  snapshotCache = undefined;
  snapshotSpaceKey = undefined;
}

export function writeLayoutPreferences(patch: Partial<LayoutPreferences>): LayoutPreferences {
  const current = layoutPreferencesSnapshot();
  const nextSidebarMode = 'sidebarMode' in patch
    ? parseSidebarMode(patch.sidebarMode)
    : current.sidebarMode;
  const nextPersonaSortBy = 'personaSortBy' in patch
    ? parsePersonaSortBy(patch.personaSortBy)
    : current.personaSortBy;
  const nextRailPinnedNavItems = 'railPinnedNavItems' in patch
    ? (patch.railPinnedNavItems !== undefined ? parsePinnedNavItems(patch.railPinnedNavItems) : undefined)
    : current.railPinnedNavItems;
  const nextAutoHideSingleSpaceRail = 'autoHideSingleSpaceRail' in patch
    ? (typeof patch.autoHideSingleSpaceRail === 'boolean' ? patch.autoHideSingleSpaceRail : undefined)
    : current.autoHideSingleSpaceRail;
  const nextPinnedRailPlugins = 'pinnedRailPlugins' in patch
    ? (patch.pinnedRailPlugins !== undefined ? parseRailPluginRefs(patch.pinnedRailPlugins) : undefined)
    : current.pinnedRailPlugins;
  const nextUnpinnedRailPlugins = 'unpinnedRailPlugins' in patch
    ? (patch.unpinnedRailPlugins !== undefined ? parseRailPluginRefs(patch.unpinnedRailPlugins) : undefined)
    : current.unpinnedRailPlugins;
  const nextWorkbenchSlots = 'workbenchSlots' in patch
    ? (patch.workbenchSlots !== undefined ? parseWorkbenchSlots(patch.workbenchSlots) : undefined)
    : current.workbenchSlots;
  const next: LayoutPreferences = {
    ...current,
    ...patch,
    spaceScope: patch.spaceScope !== undefined ? parseSpaceScope(patch.spaceScope) : current.spaceScope ?? defaultSpaceScope(),
    sidebarWidth: clamp(patch.sidebarWidth ?? current.sidebarWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH),
    railWidth: clamp(patch.railWidth ?? current.railWidth, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH),
    sidebarCollapsed: patch.sidebarCollapsed !== undefined ? patch.sidebarCollapsed : current.sidebarCollapsed,
    railOpen: patch.railOpen !== undefined ? patch.railOpen : current.railOpen,
    pinnedNavItems: patch.pinnedNavItems !== undefined
      ? parsePinnedNavItems(patch.pinnedNavItems)
      : current.pinnedNavItems,
    sidebarNavSectionCollapsed: patch.sidebarNavSectionCollapsed !== undefined
      ? patch.sidebarNavSectionCollapsed
      : current.sidebarNavSectionCollapsed,
    ...(patch.sidebarPersonaSectionCollapsed !== undefined
      ? { sidebarPersonaSectionCollapsed: patch.sidebarPersonaSectionCollapsed }
      : current.sidebarPersonaSectionCollapsed !== undefined
        ? { sidebarPersonaSectionCollapsed: current.sidebarPersonaSectionCollapsed }
        : {}),
    ...(patch.sidebarAllSpacesPersonaCollapsed !== undefined
      ? { sidebarAllSpacesPersonaCollapsed: patch.sidebarAllSpacesPersonaCollapsed }
      : current.sidebarAllSpacesPersonaCollapsed !== undefined
        ? { sidebarAllSpacesPersonaCollapsed: current.sidebarAllSpacesPersonaCollapsed }
        : {}),
    ...(patch.sidebarPersonasShowAll !== undefined
      ? { sidebarPersonasShowAll: patch.sidebarPersonasShowAll }
      : current.sidebarPersonasShowAll !== undefined
        ? { sidebarPersonasShowAll: current.sidebarPersonasShowAll }
        : {}),
  };
  if (nextRailPinnedNavItems !== undefined) {
    next.railPinnedNavItems = nextRailPinnedNavItems;
  } else {
    delete next.railPinnedNavItems;
  }
  if (nextAutoHideSingleSpaceRail !== undefined) {
    next.autoHideSingleSpaceRail = nextAutoHideSingleSpaceRail;
  } else {
    delete next.autoHideSingleSpaceRail;
  }
  if (nextPinnedRailPlugins !== undefined) {
    next.pinnedRailPlugins = nextPinnedRailPlugins;
  } else {
    delete next.pinnedRailPlugins;
  }
  if (nextUnpinnedRailPlugins !== undefined) {
    next.unpinnedRailPlugins = nextUnpinnedRailPlugins;
  } else {
    delete next.unpinnedRailPlugins;
  }
  if (nextSidebarMode !== undefined) {
    next.sidebarMode = nextSidebarMode;
  } else {
    delete next.sidebarMode;
  }
  if (nextPersonaSortBy !== undefined) {
    next.personaSortBy = nextPersonaSortBy;
  } else {
    delete next.personaSortBy;
  }
  if (nextWorkbenchSlots !== undefined) {
    next.workbenchSlots = nextWorkbenchSlots;
  } else {
    delete next.workbenchSlots;
  }
  // Every write stores the whole record, so an unrelated write (a width, the
  // grouping) would otherwise save the default tool list as if it had been
  // chosen. Only a list someone actually set is stored; the default stays
  // implicit, which is what lets a phone apply its own (`shownPinnedNavItems`).
  const { pinnedNavItems: _unsavedDefault, ...withoutPinned } = next;
  const stored = next.pinnedNavItems === DEFAULT_PINNED_NAV_ITEMS ? withoutPinned : next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Storage is a convenience; in-memory state remains authoritative.
  }
  return publish(next);
}

export function setSidebarPersonaSectionCollapsed(collapsed: boolean): LayoutPreferences {
  return writeLayoutPreferences({ sidebarPersonaSectionCollapsed: collapsed });
}

export function setSidebarAllSpacesPersonaCollapsed(collapsed: boolean): LayoutPreferences {
  return writeLayoutPreferences({ sidebarAllSpacesPersonaCollapsed: collapsed });
}

export function setSidebarPersonasShowAll(showAll: boolean): LayoutPreferences {
  return writeLayoutPreferences({ sidebarPersonasShowAll: showAll });
}

export function setPersonaSortBy(sortBy: PersonaSortOrder): LayoutPreferences {
  return writeLayoutPreferences({ personaSortBy: sortBy });
}

export function writeShownPinnedNavItems(
  next: readonly SidebarNavKey[],
  options: boolean | ShownPinnedNavOptions = false,
): LayoutPreferences {
  const phone = typeof options === 'boolean' ? options : options.phone === true;
  const railActive = typeof options === 'boolean' ? false : options.railActive === true;
  if (!phone && railActive) {
    return writeLayoutPreferences({ railPinnedNavItems: next });
  }
  return writeLayoutPreferences({ pinnedNavItems: next });
}

export function setRailPluginPinned(
  pluginKey: string,
  pinned: boolean,
  defaultPinned = false,
): LayoutPreferences {
  const current = layoutPreferencesSnapshot();
  const pinnedList = (current.pinnedRailPlugins ?? []).filter((item) => item !== pluginKey);
  const unpinnedList = (current.unpinnedRailPlugins ?? []).filter((item) => item !== pluginKey);
  if (pinned) {
    if (!defaultPinned) pinnedList.push(pluginKey);
  } else if (defaultPinned) {
    unpinnedList.push(pluginKey);
  }
  return writeLayoutPreferences({
    pinnedRailPlugins: pinnedList.length > 0 ? pinnedList : undefined,
    unpinnedRailPlugins: unpinnedList.length > 0 ? unpinnedList : undefined,
  });
}

export function setWorkbenchSlotPref(
  slotKey: string,
  patch: WorkbenchSlotPref | null,
): LayoutPreferences {
  const current = layoutPreferencesSnapshot();
  const next = { ...current.workbenchSlots };
  if (patch === null) {
    delete next[slotKey];
  } else {
    const merged: WorkbenchSlotPref = { ...next[slotKey], ...patch };
    next[slotKey] = merged;
  }
  return writeLayoutPreferences({
    workbenchSlots: Object.keys(next).length > 0 ? next : undefined,
  });
}

export function resetWorkbenchSlotPrefs(): LayoutPreferences {
  return writeLayoutPreferences({ workbenchSlots: undefined });
}
