/**
 * Multi-space conversation stream aggregator.
 *
 * Discovers the local control space and online paired GUI remote spaces, pools
 * one lightweight REST client per online remote connection generation, and
 * projects every space into `SpaceConversationSource[]` for `buildUnifiedInbox`
 * and the multi-space `Sessions` list.
 *
 * Polling uses bounded concurrency (3), pauses while the tab is hidden or the
 * sidebar is inert, retains the last-good snapshot on transient failures with
 * a quiet health record, and revokes pooled clients immediately on unpair or
 * disable.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDeferCatalogQueries } from './bootHydrationGate';

import type {
  MetaResponse,
  RemoteConnection,
  RoomListItem,
  Session,
  SidebarSessionsQuery,
  SidebarSessionsSort,
  SidebarUnit,
  WorkspaceCatalogEntry,
} from '@kiki/protocol';
import {
  appendSidebarGroupMembers,
  appendSidebarPage,
  applySidebarUnitReplacements,
  collectCrossHostGroupIds,
  dedupeSidebarUnits,
  flattenSidebarUnitsToSessions,
  hasFlatSidebarSessionsCapability,
  isPageTokenMismatchError,
  mergeSidebarFirstPage,
  SESSION_PIN_META_KEY,
  type SidebarUnitPagesData,
  type SidebarUnitSpaceSource,
  type SpaceConversationSource,
} from '@kiki/session-core/sessions';

import { useQuery } from '@tanstack/react-query';

import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { useI18n } from '../i18n';
import { useConnection } from '../state/connection';
import {
  asLocalHomePlacesHost,
  buildLocalHomePlaceClient,
  useOptionalPlaceClientPool,
  type PooledPlaceEntry,
} from '../state/placeClients';
import { ApiError, createRemoteSpaceClient, type KikiClient } from './client';
import { dedupeSessionsById } from '../components/persona/personaSessionUtils';
import {
  dedupeCanonicalGuiConnections,
  isRemoteReachable,
  readExtendedRemoteConnection,
  remoteSpaceKey,
  useRemoteConnections,
} from './remoteConnections';
import {
  MAIN_SPACE_ID,
  currentSpaceId,
  useSpaces,
  useSpaceStatuses,
  type SpaceListItem,
} from './spaces';
import { activeSpace } from './spaceStorage';
import { startVisiblePoll } from './visiblePoll';

export interface LocalHomeStatusItem {
  readonly id: string;
  readonly hot: boolean;
  readonly serverHomeId?: string;
  readonly busyCount: number;
  readonly pendingCount: number;
}

export async function fetchLocalHomeStatuses(
  baseConfig: { readonly url: string; readonly token?: string },
  signal?: AbortSignal,
): Promise<readonly LocalHomeStatusItem[] | null> {
  const origin = (baseConfig.url === '' ? globalThis.location.origin : baseConfig.url).replace(/\/+$/, '');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (typeof baseConfig.token === 'string' && baseConfig.token.trim() !== '') {
    headers['authorization'] = `Bearer ${baseConfig.token.trim()}`;
  }
  try {
    const response = await globalThis.fetch(`${origin}/api/local-homes/statuses`, {
      method: 'GET',
      headers,
      signal,
    });
    if (!response.ok) return null;
    const envelope = (await response.json()) as {
      readonly code?: unknown;
      readonly data?: { readonly items?: unknown };
    } | null;
    if (envelope?.code !== 0 || !Array.isArray(envelope.data?.items)) return null;
    return envelope.data.items.flatMap((raw): LocalHomeStatusItem[] => {
      if (typeof raw !== 'object' || raw === null) return [];
      const rec = raw as Record<string, unknown>;
      const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
      if (id === '') return [];
      return [{
        id,
        hot: rec['hot'] === true,
        serverHomeId: typeof rec['serverHomeId'] === 'string' ? rec['serverHomeId'] : undefined,
        busyCount: typeof rec['busyCount'] === 'number' ? rec['busyCount'] : 0,
        pendingCount: typeof rec['pendingCount'] === 'number' ? rec['pendingCount'] : 0,
      }];
    });
  } catch {
    return null;
  }
}

export function useLocalHomeStatuses(options: {
  readonly baseUrl: string;
  readonly token?: string;
  readonly enabled: boolean;
}) {
  const host = useHost();
  const deferCatalog = useDeferCatalogQueries();
  const enabled = options.enabled && !deferCatalog;
  const httpQuery = useQuery({
    queryKey: ['spaces', 'local-home-statuses', options.baseUrl] as const,
    queryFn: ({ signal }) =>
      fetchLocalHomeStatuses({ url: options.baseUrl, token: options.token }, signal),
    enabled,
    refetchInterval: 15_000,
    staleTime: 15_000,
    retry: false,
  });
  const httpHealthy = httpQuery.data !== null && httpQuery.data !== undefined;
  const fallbackEnabled =
    enabled &&
    !httpHealthy &&
    (httpQuery.data === null || httpQuery.isError);
  const desktopStatuses = useSpaceStatuses(host, fallbackEnabled);

  const items = useMemo<readonly LocalHomeStatusItem[]>(() => {
    if (httpQuery.data !== null && httpQuery.data !== undefined) {
      return httpQuery.data;
    }
    return (desktopStatuses.data ?? []).map((st) => ({
      id: st.homeId,
      hot: st.hot,
      busyCount: st.busyCount,
      pendingCount: st.pendingCount,
    }));
  }, [httpQuery.data, desktopStatuses.data]);

  return {
    items,
    refetch: httpQuery.refetch,
  };
}

export function useMainFleetFallback(host: unknown, enabled: boolean) {
  const placesHost = asLocalHomePlacesHost(host);
  const canReadMainFleet = enabled && typeof placesHost.readMainFleet === 'function';
  return useQuery({
    queryKey: ['spaces', 'main-fleet-fallback'] as const,
    queryFn: async () => {
      if (placesHost.readMainFleet === undefined) return null;
      return placesHost.readMainFleet();
    },
    enabled: canReadMainFleet,
    staleTime: 15_000,
    refetchInterval: 20_000,
    retry: false,
  });
}

export const ALL_SPACE_SCOPE = 'all';
const SINGLE_SPACE_PREVIEW_STORAGE_KEY = 'kiki.singleSpacePreview';
const MULTI_SPACE_POLL_MS = 20_000;
const REMOTE_FETCH_CONCURRENCY = 1;
const REMOTE_POLL_TIMEOUT_MS = 10_000;
const REMOTE_FAILURE_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000] as const;

/** Read `?singleSpace=1` (persisted in `sessionStorage` across `/` -> `/new` redirects within the tab; `?singleSpace=0` clears). */
export function resolveSingleSpaceFallback(search: string): boolean {
  const param = new URLSearchParams(search).get('singleSpace');
  try {
    if (param === '1') {
      sessionStorage.setItem(SINGLE_SPACE_PREVIEW_STORAGE_KEY, '1');
      return true;
    }
    if (param === '0') {
      sessionStorage.removeItem(SINGLE_SPACE_PREVIEW_STORAGE_KEY);
      return false;
    }
    return sessionStorage.getItem(SINGLE_SPACE_PREVIEW_STORAGE_KEY) === '1';
  } catch {
    return param === '1';
  }
}

/** Convert a concrete `spaceKey` (`main`, `h-1`, `remote:<id>`) into a `LayoutPreferences.spaceScope` token. */
export function spaceKeyToScope(spaceKey: string): string {
  if (spaceKey === '' || spaceKey === ALL_SPACE_SCOPE) return ALL_SPACE_SCOPE;
  if (spaceKey.startsWith('remote:') || spaceKey.startsWith('local:')) return spaceKey;
  return `local:${spaceKey}`;
}

/** Extract the concrete `spaceKey` from a `LayoutPreferences.spaceScope` token, or `undefined` for `all`. */
export function spaceScopeToKey(scope: string | undefined): string | undefined {
  if (scope === undefined || scope === '' || scope === ALL_SPACE_SCOPE) return undefined;
  if (scope.startsWith('local:')) return scope.slice('local:'.length);
  return scope;
}

/** Default `spaceScope` when no stored preference exists: anchor non-main windows on themselves instead of `all`. */
export function defaultSpaceScope(rootSpaceKey: string = currentSpaceId()): string {
  return rootSpaceKey !== '' && rootSpaceKey !== MAIN_SPACE_ID
    ? spaceKeyToScope(rootSpaceKey)
    : ALL_SPACE_SCOPE;
}

/** Resolve the effective `spaceScope`, anchoring non-main windows on themselves and clamping isolated single spaces to their authorized root. */
export function resolveSpaceScope(
  storedScope: string | undefined,
  options?: {
    readonly rootSpaceKey?: string;
    readonly forceSingleSpace?: boolean;
    readonly allowAllScope?: boolean;
    readonly allowedSpaceKeys?: readonly string[];
  },
): string {
  const rootKey =
    options?.rootSpaceKey !== undefined && options.rootSpaceKey !== ''
      ? options.rootSpaceKey
      : currentSpaceId();
  if (options?.forceSingleSpace === true) {
    return spaceKeyToScope(rootKey);
  }
  const resolved = storedScope ?? defaultSpaceScope(rootKey);
  if (options?.allowAllScope === false) {
    if (resolved === ALL_SPACE_SCOPE) {
      return spaceKeyToScope(rootKey);
    }
    const targetKey = spaceScopeToKey(resolved);
    const allowed = options.allowedSpaceKeys;
    if (targetKey === undefined || (allowed !== undefined ? !allowed.includes(targetKey) : targetKey !== rootKey)) {
      return spaceKeyToScope(rootKey);
    }
    return resolved;
  }
  if (options?.allowedSpaceKeys !== undefined && resolved !== ALL_SPACE_SCOPE) {
    const targetKey = spaceScopeToKey(resolved);
    if (targetKey !== undefined && !options.allowedSpaceKeys.includes(targetKey)) {
      return spaceKeyToScope(rootKey);
    }
  }
  return resolved;
}

/** True when `spaceKey` belongs to the active `spaceScope`. */
export function matchesSpaceScope(scope: string | undefined, spaceKey: string): boolean {
  const target = spaceScopeToKey(scope);
  return target === undefined || target === spaceKey;
}

export interface MultiSpaceHealth {
  readonly spaceKey: string;
  readonly spaceName: string;
  readonly isRemote: boolean;
  readonly state: 'online' | 'stale' | 'offline';
  readonly lastSyncedAt?: number;
  readonly color?: string;
  readonly connectionId?: string;
}

interface CachedSpaceSnapshot {
  readonly sessions: readonly Session[];
  readonly unitPages?: SidebarUnitPagesData;
  readonly sidebarGroupsCapable?: boolean;
  readonly serverHomeId?: string;
  readonly filterSignature?: string;
  readonly hasMoreSessions: boolean;
  readonly nextSessionCursor?: string;
  readonly rooms: readonly RoomListItem[];
  readonly workspaces: readonly WorkspaceCatalogEntry[];
  readonly lastSyncedAt: number;
  readonly stale: boolean;
}

interface PooledRemoteEntry {
  readonly generationKey: string;
  readonly client: KikiClient;
}

export interface MultiSpaceSidebarFilterQuery {
  readonly showArchived?: boolean;
  readonly includePrivate?: boolean;
  readonly privateOnly?: boolean;
  readonly sort?: SidebarSessionsSort;
}

export interface UseMultiSpaceSessionsOptions {
  /** Currently active connection's live sessions (avoids duplicate fetch). */
  readonly activeSessions: readonly Session[];
  /** Currently active connection's live sidebar units when `sidebar_groups` is supported. */
  readonly activeSidebarUnits?: readonly SidebarUnit[];
  /** Currently active connection's live rooms. */
  readonly activeRooms: readonly RoomListItem[];
  /** Currently active connection's live workspace catalog. */
  readonly activeWorkspaces: readonly WorkspaceCatalogEntry[];
  /** Active filter & sort query forwarded per space so remote sources honor the view's filters. */
  readonly sidebarFilter?: MultiSpaceSidebarFilterQuery;
  /** Active space scope (`all` enables cross-host group fragment batch resolution). */
  readonly spaceScope?: string;
  /** Pauses background remote head polling when the sidebar is closed/inert. */
  readonly enabled?: boolean;
}

export interface MultiSpaceSearchFailure {
  readonly spaceKey: string;
  readonly spaceName: string;
  readonly reason: 'unreachable' | 'error';
  readonly message?: string;
}

export interface MultiSpaceSearchResult {
  readonly sources: readonly SpaceConversationSource[];
  readonly failedSpaces: readonly MultiSpaceSearchFailure[];
  readonly failedSpaceCount: number;
}

export interface MultiSpaceSessionsResult {
  readonly sources: readonly SpaceConversationSource[];
  readonly unitSources: readonly SidebarUnitSpaceSource[];
  readonly healthBySpace: ReadonlyMap<string, MultiSpaceHealth>;
  readonly hasMoreBySpace: ReadonlyMap<string, boolean>;
  readonly nextCursorBySpace: ReadonlyMap<string, string>;
  readonly loadingMoreSpaces: ReadonlySet<string>;
  readonly localSpaceKey: string;
  readonly localSpaceName: string;
  readonly localSpaces: readonly SpaceListItem[];
  readonly spacesLoading: boolean;
  readonly localHomeStatuses: readonly LocalHomeStatusItem[];
  readonly remoteConnections: readonly RemoteConnection[];
  readonly remoteLoading: boolean;
  readonly hasMultipleSpaces: boolean;
  readonly refetchRemotes: () => Promise<void>;
  readonly refreshRemoteSpace: (connectionId: string) => Promise<void>;
  readonly refreshLocalHomeSpace: (homeId: string) => Promise<void>;
  readonly loadMoreSpaceSessions: (spaceKey: string) => Promise<void>;
  readonly loadMoreSpaceGroupMembers: (spaceKey: string, groupId: string, cursor: string) => Promise<void>;
  readonly searchAcrossSpaces: (
    query: string,
    scope: string | undefined,
    signal: AbortSignal,
  ) => Promise<MultiSpaceSearchResult>;
}

interface SpaceHeadResult {
  readonly sessions: readonly Session[];
  readonly unitPage?: import('@kiki/protocol').SidebarSessionsPage;
  readonly sidebarGroupsCapable: boolean;
  readonly serverHomeId?: string;
  readonly filterSignature: string;
  readonly hasMoreSessions: boolean;
  readonly nextSessionCursor?: string;
  readonly rooms?: readonly RoomListItem[];
  readonly workspaces?: readonly WorkspaceCatalogEntry[];
  readonly partialFailure: boolean;
}

function buildRemoteSidebarQuery(filter: MultiSpaceSidebarFilterQuery | undefined): SidebarSessionsQuery {
  return {
    page_size: 50,
    ...(filter?.sort !== undefined ? { sort: filter.sort } : {}),
    ...(filter?.showArchived ? { include_archive: true } : {}),
    ...(filter?.includePrivate ? { include_private: true } : {}),
    ...(filter?.privateOnly ? { private_only: true } : {}),
  };
}

function filterSignatureOf(filter: MultiSpaceSidebarFilterQuery | undefined): string {
  return JSON.stringify({
    a: filter?.showArchived === true,
    ip: filter?.includePrivate === true,
    po: filter?.privateOnly === true,
    s: filter?.sort ?? 'updated_desc',
  });
}

function isMissingMetaRouteError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.code === 404 || error.code === 405 || error.code === 501 || /\b(?:404|405|501)\b/.test(error.message);
  }
  return false;
}

async function fetchSpaceHead(
  targetClient: KikiClient,
  signal: AbortSignal,
  filter: MultiSpaceSidebarFilterQuery | undefined,
  metaCache: WeakMap<KikiClient, MetaResponse | null>,
  placeEntry: PooledPlaceEntry | null = null,
): Promise<SpaceHeadResult> {
  const reqOpts = { signal, timeoutMs: REMOTE_POLL_TIMEOUT_MS };
  let cachedMeta = placeEntry?.meta ?? metaCache.get(targetClient);
  if (cachedMeta === undefined) {
    try {
      let metaPromise: Promise<MetaResponse>;
      if (placeEntry !== null) {
        if (placeEntry.metaPromise === null) {
          const sharedPromise = targetClient.meta({ timeoutMs: REMOTE_POLL_TIMEOUT_MS });
          placeEntry.metaPromise = sharedPromise;
          void sharedPromise.finally(() => {
            if (placeEntry.metaPromise === sharedPromise) {
              placeEntry.metaPromise = null;
            }
          }).catch(() => {});
        }
        metaPromise = new Promise<MetaResponse>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
            return;
          }
          const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
          placeEntry.metaPromise!.then(
            (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
            (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
          );
        });
      } else {
        metaPromise = targetClient.meta(reqOpts);
      }
      cachedMeta = await metaPromise;
      metaCache.set(targetClient, cachedMeta);
      if (placeEntry !== null) placeEntry.meta = cachedMeta;
    } catch (error) {
      if (signal.aborted || !isMissingMetaRouteError(error)) {
        throw error;
      }
      cachedMeta = null;
      metaCache.set(targetClient, null);
    }
  } else if (cachedMeta !== null && placeEntry !== null && placeEntry.meta === null) {
    placeEntry.meta = cachedMeta;
  }
  signal.throwIfAborted();
  const roomsPromise = targetClient.klient.rest?.rooms !== undefined
    ? targetClient.klient.rest.rooms.listItems(reqOpts)
    : undefined;
  const sidebarRest = targetClient.klient.rest?.sidebar;
  const capable = cachedMeta !== null && cachedMeta !== undefined && hasFlatSidebarSessionsCapability(cachedMeta) && sidebarRest !== undefined;
  const sig = filterSignatureOf(filter);
  const query = buildRemoteSidebarQuery(filter);

  if (capable) {
    const [unitPage, workspacesOutcome, roomsOutcome] = await Promise.all([
      sidebarRest.list(query, reqOpts),
      Promise.allSettled([targetClient.listWorkspaceCatalog(undefined, reqOpts)]).then(([r]) => r),
      roomsPromise !== undefined
        ? Promise.allSettled([roomsPromise]).then(([r]) => r)
        : Promise.resolve({ status: 'fulfilled' as const, value: [] as RoomListItem[] }),
    ]);
    const sessions = flattenSidebarUnitsToSessions(unitPage.units);
    return {
      sessions,
      unitPage,
      sidebarGroupsCapable: true,
      serverHomeId: cachedMeta?.server_home_id,
      filterSignature: sig,
      hasMoreSessions: unitPage.has_more && unitPage.next_cursor !== undefined,
      nextSessionCursor: unitPage.has_more ? unitPage.next_cursor : undefined,
      rooms:
        roomsOutcome.status === 'fulfilled'
          ? Array.isArray(roomsOutcome.value)
            ? roomsOutcome.value
            : []
          : undefined,
      workspaces:
        workspacesOutcome.status === 'fulfilled' && Array.isArray(workspacesOutcome.value?.items)
          ? workspacesOutcome.value.items
          : undefined,
      partialFailure: workspacesOutcome.status === 'rejected' || roomsOutcome.status === 'rejected',
    };
  }

  const [sessionsPage, workspacesOutcome, roomsOutcome] = await Promise.all([
    targetClient.listSessions({
      include_archive: filter?.showArchived || undefined,
      include_private: filter?.includePrivate || undefined,
      private_only: filter?.privateOnly || undefined,
    }, reqOpts),
    Promise.allSettled([targetClient.listWorkspaceCatalog(undefined, reqOpts)]).then(([r]) => r),
    roomsPromise !== undefined
      ? Promise.allSettled([roomsPromise]).then(([r]) => r)
      : Promise.resolve({ status: 'fulfilled' as const, value: [] as RoomListItem[] }),
  ]);
  return {
    sessions: sessionsPage.items,
    sidebarGroupsCapable: false,
    serverHomeId: cachedMeta?.server_home_id,
    filterSignature: sig,
    hasMoreSessions: sessionsPage.has_more,
    nextSessionCursor: sessionsPage.has_more
      ? (sessionsPage.next_cursor ?? sessionsPage.items.at(-1)?.id)
      : undefined,
    rooms:
      roomsOutcome.status === 'fulfilled'
        ? Array.isArray(roomsOutcome.value)
          ? roomsOutcome.value
          : []
        : undefined,
    workspaces:
      workspacesOutcome.status === 'fulfilled' && Array.isArray(workspacesOutcome.value?.items)
        ? workspacesOutcome.value.items
        : undefined,
    partialFailure: workspacesOutcome.status === 'rejected' || roomsOutcome.status === 'rejected',
  };
}

function mergeSpaceSnapshot(
  existing: CachedSpaceSnapshot | undefined,
  head: SpaceHeadResult,
  now: number,
  sort: SidebarSessionsSort = 'updated_desc',
): CachedSpaceSnapshot {
  const filterChanged = existing !== undefined && existing.filterSignature !== head.filterSignature;
  if (head.sidebarGroupsCapable && head.unitPage !== undefined) {
    const base = filterChanged ? undefined : existing?.unitPages;
    const mergedPages = mergeSidebarFirstPage(base, head.unitPage, sort) ?? {
      pages: [head.unitPage],
      pageParams: [undefined],
    };
    const lastPage = mergedPages.pages.at(-1);
    const dedupedUnits = dedupeSidebarUnits(mergedPages);
    return {
      sessions: flattenSidebarUnitsToSessions(dedupedUnits),
      unitPages: mergedPages,
      sidebarGroupsCapable: true,
      serverHomeId: head.serverHomeId ?? existing?.serverHomeId,
      filterSignature: head.filterSignature,
      hasMoreSessions: lastPage?.has_more === true && lastPage.next_cursor !== undefined,
      nextSessionCursor: lastPage?.has_more ? lastPage.next_cursor : undefined,
      rooms: head.rooms ?? existing?.rooms ?? [],
      workspaces: head.workspaces ?? existing?.workspaces ?? [],
      lastSyncedAt: head.partialFailure ? (existing?.lastSyncedAt ?? now) : now,
      stale: head.partialFailure,
    };
  }
  const headIds = new Set(head.sessions.map((session) => session.id));
  const olderLoaded = filterChanged ? [] : (existing?.sessions ?? []).filter((session) => !headIds.has(session.id));
  const keepOlderPagination = !filterChanged && olderLoaded.length > 0 && existing !== undefined;
  return {
    sessions: keepOlderPagination ? [...head.sessions, ...olderLoaded] : head.sessions,
    sidebarGroupsCapable: false,
    serverHomeId: head.serverHomeId ?? existing?.serverHomeId,
    filterSignature: head.filterSignature,
    hasMoreSessions: keepOlderPagination ? existing.hasMoreSessions : head.hasMoreSessions,
    nextSessionCursor: keepOlderPagination ? existing.nextSessionCursor : head.nextSessionCursor,
    rooms: head.rooms ?? existing?.rooms ?? [],
    workspaces: head.workspaces ?? existing?.workspaces ?? [],
    lastSyncedAt: head.partialFailure ? (existing?.lastSyncedAt ?? now) : now,
    stale: head.partialFailure,
  };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (index < items.length) {
        const current = items[index];
        index += 1;
        if (current !== undefined) await worker(current);
      }
    }),
  );
}

export function useMultiSpaceSessions({
  activeSessions,
  activeSidebarUnits,
  activeRooms,
  activeWorkspaces,
  sidebarFilter,
  spaceScope = ALL_SPACE_SCOPE,
  enabled = true,
}: UseMultiSpaceSessionsOptions): MultiSpaceSessionsResult {
  const host = useHost();
  const { t } = useI18n();
  const {
    client,
    localClient,
    config,
    meta,
    connectionId,
    connectionSource,
    spaceKey,
    localSpaceKey: connLocalSpaceKey,
    sshLabel,
  } = useConnection();
  const placePool = useOptionalPlaceClientPool();

  const inBrokeredScope =
    (typeof connectionId === 'string' && connectionId !== '') ||
    (typeof sshLabel === 'string' && sshLabel.length > 0) ||
    connectionSource === 'remote';
  const desktop = isDesktopHost(host);
  const controlClient = desktop ? localClient : (localClient ?? (inBrokeredScope ? null : client));
  const hasRemoteApi = controlClient?.klient?.rest?.connections !== undefined;

  const remoteQuery = useRemoteConnections(enabled && hasRemoteApi ? controlClient : null, {
    poll: enabled && hasRemoteApi,
  });
  const localSpacesQuery = useSpaces(controlClient);
  const localSpaceKey = connLocalSpaceKey ?? (inBrokeredScope ? 'main' : spaceKey);
  const isMainWindowRoot = localSpaceKey === MAIN_SPACE_ID;
  const hasMainInLocalSpaces =
    isMainWindowRoot || (localSpacesQuery.data ?? []).some((item) => item.id === MAIN_SPACE_ID);
  const childLocalSpaces = useMemo(
    () => (isMainWindowRoot ? (localSpacesQuery.data ?? []).filter((item) => item.id !== MAIN_SPACE_ID) : []),
    [isMainWindowRoot, localSpacesQuery.data],
  );
  const controlBaseUrl = controlClient?.baseUrl ?? config.url;
  const controlToken = config.token;
  const localHomeStatusesState = useLocalHomeStatuses({
    baseUrl: controlBaseUrl,
    token: controlToken,
    enabled: enabled && isMainWindowRoot && (desktop || childLocalSpaces.length > 0),
  });
  const localHomeStatusById = useMemo(
    () => new Map(localHomeStatusesState.items.map((item) => [item.id, item])),
    [localHomeStatusesState.items],
  );
  const mainFleetFallback = useMainFleetFallback(
    host,
    enabled && !isMainWindowRoot && hasMainInLocalSpaces && (remoteQuery.data?.length ?? 0) === 0,
  );

  const here = activeSpace();
  const localSpaceEntry = (localSpacesQuery.data ?? []).find((item) => item.id === localSpaceKey);
  const localSpaceName =
    localSpaceKey === MAIN_SPACE_ID
      ? t('st.spaces.main')
      : (localSpaceEntry?.name ?? (here !== null && !here.homeId.startsWith('remote:') ? here.name : undefined) ?? localSpaceKey);

  // Self-loop & canonical target.homeId dedup guard: never surface duplicate or self-loopback GUI peers.
  const localServerHomeId = !inBrokeredScope ? meta?.server_home_id : undefined;
  const effectiveRawRemotes =
    (remoteQuery.data?.length ?? 0) > 0
      ? (remoteQuery.data ?? [])
      : (mainFleetFallback.data?.remoteConnections ?? []);
  const remoteRecords = useMemo(
    () => dedupeCanonicalGuiConnections(effectiveRawRemotes, localServerHomeId),
    [effectiveRawRemotes, localServerHomeId],
  );
  const onlineRemotes = useMemo(
    () => remoteRecords.filter((record) => isRemoteReachable(record)),
    [remoteRecords],
  );
  const onlineRemoteSignature = useMemo(
    () => onlineRemotes.map((r) => `${r.id}:${r.target.homeId}`).toSorted().join(','),
    [onlineRemotes],
  );
  const hotChildLocalSpaces = useMemo(
    () =>
      childLocalSpaces.filter((space) => {
        if (localHomeStatusById.get(space.id)?.hot === true) return true;
        const entry = placePool?.peekLocalHomeEntry(space.id);
        return entry?.meta !== null && entry?.meta !== undefined;
      }),
    [childLocalSpaces, localHomeStatusById, placePool],
  );
  const hotChildSignature = useMemo(
    () => hotChildLocalSpaces.map((s) => s.id).toSorted().join(','),
    [hotChildLocalSpaces],
  );

  // Fallback local pool when rendered outside PlaceClientsProvider (e.g. unit tests).
  const poolRef = useRef(new Map<string, PooledRemoteEntry>());
  const metaCacheRef = useRef(new WeakMap<KikiClient, MetaResponse | null>());
  const resolvedCrossHostRef = useRef(new Map<string, string>());
  const [snapshots, setSnapshots] = useState<ReadonlyMap<string, CachedSpaceSnapshot>>(() => new Map());
  const [loadingMoreSpaces, setLoadingMoreSpaces] = useState<ReadonlySet<string>>(() => new Set());
  const snapshotsRef = useRef(snapshots);
  snapshotsRef.current = snapshots;
  const loadingMoreRef = useRef(new Set<string>());
  const loadMoreControllersRef = useRef(new Map<string, AbortController>());
  const sidebarFilterRef = useRef(sidebarFilter);
  sidebarFilterRef.current = sidebarFilter;
  const sidebarFilterSig = filterSignatureOf(sidebarFilter);
  const sidebarFilterSigRef = useRef(sidebarFilterSig);
  sidebarFilterSigRef.current = sidebarFilterSig;

  useEffect(() => {
    const controllers = loadMoreControllersRef.current;
    const abortAll = () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
      if (loadingMoreRef.current.size > 0) {
        loadingMoreRef.current.clear();
        setLoadingMoreSpaces(new Set());
      }
    };
    abortAll();
    return abortAll;
  }, [sidebarFilterSig]);

  useEffect(() => {
    const pool = poolRef.current;
    const desiredIds = new Set([
      ...onlineRemotes.map((r) => r.id),
      ...hotChildLocalSpaces.map((s) => `local:${s.id}`),
    ]);
    for (const [id, entry] of Array.from(pool.entries())) {
      const expectedGen = `${controlBaseUrl}|${controlToken}|${id}`;
      const isLocalEntry = id.startsWith('local:');
      if (!desiredIds.has(id) || entry.generationKey !== expectedGen || (!isLocalEntry && !hasRemoteApi)) {
        pool.delete(id);
        void entry.client.dispose?.().catch?.(() => undefined);
      }
    }
    const remotesSettled = !hasRemoteApi || remoteQuery.data !== undefined;
    const spacesSettled =
      !localSpacesQuery.isFetching &&
      (localSpacesQuery.data !== undefined || localSpacesQuery.fetchStatus === 'idle');
    if (!remotesSettled && !spacesSettled) return;
    if (placePool !== null && remotesSettled && spacesSettled) {
      const enabledIds = new Set<string>([
        ...remoteRecords.filter((r) => r.enabled).map((r) => r.id),
        ...childLocalSpaces.map((s) => `local:${s.id}`),
      ]);
      placePool.retainOnly(enabledIds);
    }
    if (!remotesSettled || !spacesSettled) return;
    // Also drop snapshots for removed/disabled remotes or deleted child spaces cleanly.
    const validKeys = new Set<string>([
      localSpaceKey,
      ...remoteRecords.filter((r) => r.enabled).map((r) => remoteSpaceKey(r.id)),
      ...childLocalSpaces.map((s) => s.id),
    ]);
    setSnapshots((prev) => {
      let changed = false;
      for (const key of prev.keys()) {
        if (!validKeys.has(key)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Map(prev);
      for (const key of prev.keys()) {
        if (!validKeys.has(key)) next.delete(key);
      }
      return next;
    });
  }, [
    onlineRemotes,
    hotChildLocalSpaces,
    childLocalSpaces,
    remoteRecords,
    remoteQuery.data,
    localSpacesQuery.isPending,
    localSpacesQuery.isFetching,
    localSpacesQuery.data,
    localSpacesQuery.fetchStatus,
    controlBaseUrl,
    controlToken,
    hasRemoteApi,
    localSpaceKey,
    placePool,
  ]);

  useEffect(() => {
    const pool = poolRef.current;
    return () => {
      for (const entry of pool.values()) {
        void entry.client.dispose?.().catch?.(() => undefined);
      }
      pool.clear();
    };
  }, []);

  const getOrCreateRemoteClient = useCallback((recordId: string): KikiClient | null => {
    if (!hasRemoteApi || controlClient === null) return null;
    if (placePool !== null) {
      return placePool.getOrCreateClient(recordId);
    }
    const generationKey = `${controlBaseUrl}|${controlToken}|${recordId}`;
    const existing = poolRef.current.get(recordId);
    if (existing !== undefined && existing.generationKey === generationKey) {
      return existing.client;
    }
    if (existing !== undefined) {
      poolRef.current.delete(recordId);
      void existing.client.dispose?.().catch?.(() => undefined);
    }
    const created = createRemoteSpaceClient({
      endpoint: controlBaseUrl,
      token: controlToken,
      connectionId: recordId,
    });
    poolRef.current.set(recordId, { generationKey, client: created });
    return created;
  }, [hasRemoteApi, controlClient, controlBaseUrl, controlToken, placePool]);

  const getOrCreateLocalChildClient = useCallback((homeId: string): KikiClient | null => {
    if (!isMainWindowRoot || controlClient === null || homeId === '' || homeId === MAIN_SPACE_ID) {
      return null;
    }
    if (placePool !== null) {
      return placePool.getOrCreateLocalHomeClient(homeId);
    }
    const poolKey = `local:${homeId}`;
    const generationKey = `${controlBaseUrl}|${controlToken}|${poolKey}`;
    const existing = poolRef.current.get(poolKey);
    if (existing !== undefined && existing.generationKey === generationKey) {
      return existing.client;
    }
    if (existing !== undefined) {
      poolRef.current.delete(poolKey);
      void existing.client.dispose?.().catch?.(() => undefined);
    }
    const created = buildLocalHomePlaceClient({ url: controlBaseUrl, token: controlToken }, homeId);
    poolRef.current.set(poolKey, { generationKey, client: created });
    return created;
  }, [isMainWindowRoot, controlClient, controlBaseUrl, controlToken, placePool]);

  const isVerifiedActiveRemoteRecord = useCallback((record: RemoteConnection): boolean => {
    if (!inBrokeredScope || connectionId !== record.id) return false;
    return meta?.server_home_id !== undefined && meta.server_home_id === record.target.homeId;
  }, [inBrokeredScope, connectionId, meta?.server_home_id]);

  const pollBackoffRef = useRef(new Map<string, { failures: number; nextRetryAt: number }>());

  const refreshRemoteSpace = useCallback(async (recordId: string) => {
    const placeEntry = placePool?.getOrCreateEntry(recordId) ?? null;
    const targetClient = placeEntry?.client ?? getOrCreateRemoteClient(recordId);
    if (targetClient === null) return;
    const controller = new AbortController();
    const key = remoteSpaceKey(recordId);
    const filter = sidebarFilterRef.current;
    try {
      const head = await fetchSpaceHead(targetClient, controller.signal, filter, metaCacheRef.current, placeEntry);
      pollBackoffRef.current.delete(key);
      setSnapshots((prev) => {
        const next = new Map(prev);
        next.set(key, mergeSpaceSnapshot(prev.get(key), head, Date.now(), filter?.sort ?? 'updated_desc'));
        return next;
      });
    } catch {
      if (controller.signal.aborted) return;
      const prevBackoff = pollBackoffRef.current.get(key);
      const failures = (prevBackoff?.failures ?? 0) + 1;
      const delayMs = REMOTE_FAILURE_BACKOFF_MS[Math.min(failures - 1, REMOTE_FAILURE_BACKOFF_MS.length - 1)]!;
      pollBackoffRef.current.set(key, { failures, nextRetryAt: Date.now() + delayMs });
      setSnapshots((prev) => {
        const existing = prev.get(key);
        if (existing === undefined || existing.stale) return prev;
        const next = new Map(prev);
        next.set(key, { ...existing, stale: true });
        return next;
      });
    }
  }, [getOrCreateRemoteClient, placePool]);

  const refreshLocalHomeSpace = useCallback(async (homeId: string) => {
    if (!isMainWindowRoot || homeId === '' || homeId === MAIN_SPACE_ID) return;
    const placeEntry = placePool?.getOrCreateLocalHomeEntry(homeId) ?? null;
    const targetClient = placeEntry?.client ?? getOrCreateLocalChildClient(homeId);
    if (targetClient === null) return;
    const controller = new AbortController();
    const filter = sidebarFilterRef.current;
    try {
      const head = await fetchSpaceHead(targetClient, controller.signal, filter, metaCacheRef.current, placeEntry);
      pollBackoffRef.current.delete(homeId);
      setSnapshots((prev) => {
        const next = new Map(prev);
        next.set(homeId, mergeSpaceSnapshot(prev.get(homeId), head, Date.now(), filter?.sort ?? 'updated_desc'));
        return next;
      });
      void localHomeStatusesState.refetch();
    } catch {
      if (controller.signal.aborted) return;
      const prevBackoff = pollBackoffRef.current.get(homeId);
      const failures = (prevBackoff?.failures ?? 0) + 1;
      const delayMs = REMOTE_FAILURE_BACKOFF_MS[Math.min(failures - 1, REMOTE_FAILURE_BACKOFF_MS.length - 1)]!;
      pollBackoffRef.current.set(homeId, { failures, nextRetryAt: Date.now() + delayMs });
      setSnapshots((prev) => {
        const existing = prev.get(homeId);
        if (existing === undefined || existing.stale) return prev;
        const next = new Map(prev);
        next.set(homeId, { ...existing, stale: true });
        return next;
      });
    }
  }, [isMainWindowRoot, getOrCreateLocalChildClient, placePool, localHomeStatusesState.refetch]);

  // Immediately refresh a remote computer's or local child space's sidebar snapshot when any mutation lands on it.
  useEffect(() => {
    if (placePool === null) return undefined;
    return placePool.subscribeMutation((mutatedTargetId) => {
      if (mutatedTargetId.startsWith('local:')) {
        const hid = mutatedTargetId.slice('local:'.length);
        pollBackoffRef.current.delete(hid);
        void refreshLocalHomeSpace(hid);
        return;
      }
      pollBackoffRef.current.delete(remoteSpaceKey(mutatedTargetId));
      void refreshRemoteSpace(mutatedTargetId);
    });
  }, [placePool, refreshLocalHomeSpace, refreshRemoteSpace]);

  const onlineRemotesRef = useRef(onlineRemotes);
  onlineRemotesRef.current = onlineRemotes;
  const hotChildLocalSpacesRef = useRef(hotChildLocalSpaces);
  hotChildLocalSpacesRef.current = hotChildLocalSpaces;

  useEffect(() => {
    if (!enabled) return;
    const needRemotePoll = onlineRemotesRef.current.some((r) => !isVerifiedActiveRemoteRecord(r));
    const needChildPoll = hotChildLocalSpacesRef.current.length > 0;
    const needLocalBackgroundPoll = inBrokeredScope && controlClient !== null;
    if (!needRemotePoll && !needChildPoll && !needLocalBackgroundPoll) return;

    const controller = new AbortController();
    let running = false;

    const pollOnce = async () => {
      if (running || controller.signal.aborted) return;
      running = true;
      try {
        const now = Date.now();
        const targets: Array<{ readonly key: string; readonly client: KikiClient; readonly placeEntry: PooledPlaceEntry | null; readonly priority: number }> = [];
        if (inBrokeredScope && controlClient !== null) {
          targets.push({ key: localSpaceKey, client: controlClient, placeEntry: null, priority: 0 });
        }
        for (const record of onlineRemotesRef.current) {
          if (isVerifiedActiveRemoteRecord(record)) continue;
          const key = remoteSpaceKey(record.id);
          const backoff = pollBackoffRef.current.get(key);
          if (backoff !== undefined && now < backoff.nextRetryAt) continue;
          const placeEntry = placePool?.getOrCreateEntry(record.id) ?? null;
          const remoteClient = placeEntry?.client ?? getOrCreateRemoteClient(record.id);
          if (remoteClient !== null) {
            const cachedMeta = metaCacheRef.current.get(remoteClient);
            const hasKnownMeta = (placeEntry?.meta !== null && placeEntry?.meta !== undefined) || (cachedMeta !== null && cachedMeta !== undefined);
            targets.push({ key, client: remoteClient, placeEntry, priority: hasKnownMeta ? 1 : 2 });
          }
        }
        for (const childSpace of hotChildLocalSpacesRef.current) {
          const key = childSpace.id;
          const backoff = pollBackoffRef.current.get(key);
          if (backoff !== undefined && now < backoff.nextRetryAt) continue;
          const placeEntry = placePool?.getOrCreateLocalHomeEntry(key) ?? null;
          const childClient = placeEntry?.client ?? getOrCreateLocalChildClient(key);
          if (childClient !== null) {
            targets.push({ key, client: childClient, placeEntry, priority: 1 });
          }
        }
        targets.sort((a, b) => a.priority - b.priority);
        await runWithConcurrency(targets, REMOTE_FETCH_CONCURRENCY, async (target) => {
          if (controller.signal.aborted) return;
          const filter = sidebarFilterRef.current;
          try {
            const head = await fetchSpaceHead(target.client, controller.signal, filter, metaCacheRef.current, target.placeEntry);
            if (controller.signal.aborted) return;
            pollBackoffRef.current.delete(target.key);
            setSnapshots((prev) => {
              const next = new Map(prev);
              next.set(target.key, mergeSpaceSnapshot(prev.get(target.key), head, Date.now(), filter?.sort ?? 'updated_desc'));
              return next;
            });
          } catch {
            if (controller.signal.aborted) return;
            const prevBackoff = pollBackoffRef.current.get(target.key);
            const failures = (prevBackoff?.failures ?? 0) + 1;
            const delayMs = REMOTE_FAILURE_BACKOFF_MS[Math.min(failures - 1, REMOTE_FAILURE_BACKOFF_MS.length - 1)]!;
            pollBackoffRef.current.set(target.key, { failures, nextRetryAt: Date.now() + delayMs });
            setSnapshots((prev) => {
              const existing = prev.get(target.key);
              if (existing === undefined || existing.stale) return prev;
              const next = new Map(prev);
              next.set(target.key, { ...existing, stale: true });
              return next;
            });
          }
        });
      } finally {
        running = false;
      }
    };

    void pollOnce();
    const stop = startVisiblePoll({
      intervalMs: MULTI_SPACE_POLL_MS,
      task: pollOnce,
    });
    return () => {
      stop();
      controller.abort();
    };
  }, [
    enabled,
    onlineRemoteSignature,
    hotChildSignature,
    sidebarFilterSig,
    isVerifiedActiveRemoteRecord,
    inBrokeredScope,
    controlClient,
    localSpaceKey,
    getOrCreateRemoteClient,
    getOrCreateLocalChildClient,
    placePool,
  ]);

  const { sources, unitSources, healthBySpace, hasMoreBySpace, nextCursorBySpace } = useMemo(() => {
    const outSources: SpaceConversationSource[] = [];
    const outUnitSources: SidebarUnitSpaceSource[] = [];
    const outHealth = new Map<string, MultiSpaceHealth>();
    const outHasMore = new Map<string, boolean>();
    const outNextCursors = new Map<string, string>();

    const sessionsToFallbackUnits = (list: readonly Session[]): SidebarUnit[] =>
      list.map((session) => ({
        kind: 'session',
        id: session.id,
        sort_at: Date.parse(session.own_updated_at ?? session.updated_at) || 0,
        row: {
          id: session.id,
          workspace_id: session.workspace_id,
          cwd: session.metadata?.cwd,
          title: session.title,
          created_at: session.created_at,
          updated_at: session.updated_at,
          own_updated_at: session.own_updated_at ?? session.updated_at,
          archived: session.archived,
          archived_at: session.archived_at,
          private: session.private,
          pinned: session.metadata?.[SESSION_PIN_META_KEY] === true,
          busy: session.busy,
          executing: session.executing,
          cleanup_pending: session.cleanup_pending,
          main_turn_active: session.main_turn_active,
          pending_interaction: session.pending_interaction,
          last_turn_reason: session.last_turn_reason,
          execution_phase: session.execution_phase,
          delivery: session.delivery,
          executor_id: session.executor_id,
          persona_id: session.agent_config?.persona?.id,
          persona: session.agent_config?.persona,
          bot_persona_id: typeof session.metadata?.['bot_persona_id'] === 'string' ? session.metadata['bot_persona_id'] : undefined,
          room_persona_id: typeof session.metadata?.['room_persona_id'] === 'string' ? session.metadata['room_persona_id'] : undefined,
          room_member_of: typeof session.metadata?.['room_member_of'] === 'string' ? session.metadata['room_member_of'] : undefined,
          worktree: session.worktree,
          forked_from: session.forked_from,
          promoted_from: session.promoted_from,
          created_by_session_id: typeof session.metadata?.['created_by_session_id'] === 'string' ? session.metadata['created_by_session_id'] : undefined,
          last_seq: session.last_seq,
          attention_cursor: session.attention_cursor,
        },
      }));

    // 1. Local space (live from App when active, else cached from localClient).
    const localSnap = snapshots.get(localSpaceKey);
    const localSessions = dedupeSessionsById(!inBrokeredScope ? activeSessions : (localSnap?.sessions ?? []), true);
    const localRooms = !inBrokeredScope ? activeRooms : (localSnap?.rooms ?? []);
    const localWorkspaces = !inBrokeredScope ? activeWorkspaces : (localSnap?.workspaces ?? []);
    const localUnits = !inBrokeredScope
      ? (activeSidebarUnits ?? sessionsToFallbackUnits(localSessions))
      : (localSnap?.unitPages !== undefined
          ? dedupeSidebarUnits(localSnap.unitPages)
          : sessionsToFallbackUnits(localSessions));
    outSources.push({
      spaceKey: localSpaceKey,
      spaceName: localSpaceName,
      isRemote: false,
      sessions: localSessions,
      rooms: localRooms,
      workspaces: localWorkspaces,
    });
    outUnitSources.push({
      spaceKey: localSpaceKey,
      spaceName: localSpaceName,
      isRemote: false,
      serverHomeId: !inBrokeredScope ? meta?.server_home_id : localSnap?.serverHomeId,
      units: localUnits,
      rooms: localRooms,
      workspaces: localWorkspaces,
      partialCoverage: inBrokeredScope && (localSnap === undefined || localSnap.stale || localSnap.sidebarGroupsCapable === false),
    });
    if (inBrokeredScope && localSnap !== undefined) {
      outHasMore.set(localSpaceKey, localSnap.hasMoreSessions);
      if (localSnap.hasMoreSessions && localSnap.nextSessionCursor !== undefined) {
        outNextCursors.set(localSpaceKey, localSnap.nextSessionCursor);
      }
    }
    outHealth.set(localSpaceKey, {
      spaceKey: localSpaceKey,
      spaceName: localSpaceName,
      isRemote: false,
      state: !inBrokeredScope ? 'online' : localSnap?.stale ? 'stale' : 'online',
      lastSyncedAt: localSnap?.lastSyncedAt,
      color: localSpaceEntry?.color,
    });

    // 2. Paired GUI remote spaces — only reuse activeSessions on verified identity match.
    for (const record of remoteRecords) {
      if (!record.enabled) continue;
      const key = remoteSpaceKey(record.id);
      const isActiveRemote = isVerifiedActiveRemoteRecord(record);
      const snap = snapshots.get(key);
      const remoteSessions = dedupeSessionsById(isActiveRemote ? activeSessions : (snap?.sessions ?? []), true);
      const remoteRooms = isActiveRemote ? activeRooms : (snap?.rooms ?? []);
      const remoteWorkspaces = isActiveRemote && activeWorkspaces.length > 0 ? activeWorkspaces : (snap?.workspaces ?? []);
      const remoteUnits = isActiveRemote
        ? (activeSidebarUnits ?? sessionsToFallbackUnits(remoteSessions))
        : (snap?.unitPages !== undefined
            ? dedupeSidebarUnits(snap.unitPages)
            : sessionsToFallbackUnits(remoteSessions));

      const extended = readExtendedRemoteConnection(record);
      const reachable = isRemoteReachable(record);
      const healthState: MultiSpaceHealth['state'] =
        !reachable && !isActiveRemote
          ? (extended.state === 'reconnecting' && snap !== undefined ? 'stale' : 'offline')
          : !isActiveRemote && (snap?.stale === true || extended.state === 'degraded')
            ? 'stale'
            : 'online';

      if (isActiveRemote || reachable || snap !== undefined) {
        outSources.push({
          spaceKey: key,
          spaceName: record.label,
          isRemote: true,
          sessions: remoteSessions,
          rooms: remoteRooms,
          workspaces: remoteWorkspaces,
        });
        outUnitSources.push({
          spaceKey: key,
          spaceName: record.label,
          isRemote: true,
          serverHomeId: isActiveRemote ? meta?.server_home_id : (snap?.serverHomeId ?? record.target.homeId),
          units: remoteUnits,
          rooms: remoteRooms,
          workspaces: remoteWorkspaces,
          partialCoverage: !isActiveRemote && (healthState !== 'online' || snap?.sidebarGroupsCapable === false),
        });
        if (!isActiveRemote && snap !== undefined) {
          outHasMore.set(key, snap.hasMoreSessions);
          if (snap.hasMoreSessions && snap.nextSessionCursor !== undefined) {
            outNextCursors.set(key, snap.nextSessionCursor);
          }
        }
      } else {
        // Offline paired space with no snapshot still marks All Spaces coverage partial.
        outUnitSources.push({
          spaceKey: key,
          spaceName: record.label,
          isRemote: true,
          serverHomeId: record.target.homeId,
          units: [],
          rooms: [],
          workspaces: [],
          partialCoverage: true,
        });
      }

      outHealth.set(key, {
        spaceKey: key,
        spaceName: record.label,
        isRemote: true,
        state: healthState,
        lastSyncedAt: snap?.lastSyncedAt ?? record.summary?.lastSeen,
        connectionId: record.id,
      });
    }

    // 3. Hot/hydrated local child spaces when anchored on `main`.
    for (const child of childLocalSpaces) {
      const key = child.id;
      const childLabel = child.name ?? child.id;
      const snap = snapshots.get(key);
      const status = localHomeStatusById.get(key);
      const placeEntry = placePool?.peekLocalHomeEntry(key);
      const isHot = status?.hot === true || (placeEntry?.meta !== null && placeEntry?.meta !== undefined);
      const healthState: MultiSpaceHealth['state'] =
        !isHot && snap === undefined
          ? 'offline'
          : snap?.stale === true
            ? 'stale'
            : isHot
              ? 'online'
              : 'stale';

      if (isHot || snap !== undefined) {
        const childSessions = dedupeSessionsById(snap?.sessions ?? [], true);
        const childRooms = snap?.rooms ?? [];
        const childWorkspaces = snap?.workspaces ?? [];
        const childUnits = snap?.unitPages !== undefined
          ? dedupeSidebarUnits(snap.unitPages)
          : sessionsToFallbackUnits(childSessions);
        outSources.push({
          spaceKey: key,
          spaceName: childLabel,
          isRemote: false,
          sessions: childSessions,
          rooms: childRooms,
          workspaces: childWorkspaces,
        });
        outUnitSources.push({
          spaceKey: key,
          spaceName: childLabel,
          isRemote: false,
          serverHomeId: snap?.serverHomeId ?? status?.serverHomeId ?? placeEntry?.meta?.server_home_id,
          units: childUnits,
          rooms: childRooms,
          workspaces: childWorkspaces,
          partialCoverage: healthState !== 'online' || snap?.sidebarGroupsCapable === false,
        });
        if (snap !== undefined) {
          outHasMore.set(key, snap.hasMoreSessions);
          if (snap.hasMoreSessions && snap.nextSessionCursor !== undefined) {
            outNextCursors.set(key, snap.nextSessionCursor);
          }
        }
      }

      outHealth.set(key, {
        spaceKey: key,
        spaceName: childLabel,
        isRemote: false,
        state: healthState,
        lastSyncedAt: snap?.lastSyncedAt,
        color: child.color,
      });
    }

    return {
      sources: outSources,
      unitSources: outUnitSources,
      healthBySpace: outHealth,
      hasMoreBySpace: outHasMore,
      nextCursorBySpace: outNextCursors,
    };
  }, [
    snapshots,
    localSpaceKey,
    localSpaceName,
    localSpaceEntry?.color,
    inBrokeredScope,
    meta?.server_home_id,
    activeSessions,
    activeSidebarUnits,
    activeRooms,
    activeWorkspaces,
    remoteRecords,
    childLocalSpaces,
    localHomeStatusById,
    placePool,
    isVerifiedActiveRemoteRecord,
  ]);

  // All Spaces cross-host group resolution: batch-resolve displayed group IDs
  // on other authorized online capable sources so cross-host children beyond
  // page 1 coalesce into the displayed group without stripping origin prefixes.
  const capablePeersSig = useMemo(() => {
    const keys: string[] = [];
    for (const [key, snap] of snapshots.entries()) {
      if (snap.sidebarGroupsCapable === true) keys.push(key);
    }
    return keys.toSorted().join(',');
  }, [snapshots]);

  const crossHostGroupSig = useMemo(() => {
    if (!enabled || spaceScope !== ALL_SPACE_SCOPE || unitSources.length <= 1) return '';
    return collectCrossHostGroupIds(unitSources).slice(0, 100).toSorted().join(',');
  }, [enabled, spaceScope, unitSources]);

  useEffect(() => {
    if (!enabled || spaceScope !== ALL_SPACE_SCOPE || crossHostGroupSig === '' || capablePeersSig === '') return;
    const allGroupIds = crossHostGroupSig.split(',').filter(Boolean);
    if (allGroupIds.length === 0) return;

    const controller = new AbortController();
    const filter = sidebarFilterRef.current;
    const sort = filter?.sort ?? 'updated_desc';

    const targets: Array<{ readonly key: string; readonly client: KikiClient }> = [];
    if (inBrokeredScope && controlClient !== null) {
      const snap = snapshotsRef.current.get(localSpaceKey);
      if (snap?.sidebarGroupsCapable === true) {
        targets.push({ key: localSpaceKey, client: controlClient });
      }
    }
    for (const record of onlineRemotesRef.current) {
      if (isVerifiedActiveRemoteRecord(record)) continue;
      const key = remoteSpaceKey(record.id);
      const snap = snapshotsRef.current.get(key);
      if (snap?.sidebarGroupsCapable !== true) continue;
      const remoteClient = getOrCreateRemoteClient(record.id);
      if (remoteClient !== null) targets.push({ key, client: remoteClient });
    }
    for (const childSpace of hotChildLocalSpacesRef.current) {
      const snap = snapshotsRef.current.get(childSpace.id);
      if (snap?.sidebarGroupsCapable !== true) continue;
      const childClient = getOrCreateLocalChildClient(childSpace.id);
      if (childClient !== null) targets.push({ key: childSpace.id, client: childClient });
    }

    if (targets.length === 0) return;

    void runWithConcurrency(targets, REMOTE_FETCH_CONCURRENCY, async (target) => {
      if (controller.signal.aborted) return;
      const sidebarRest = target.client.klient.rest?.sidebar;
      if (sidebarRest === undefined) return;
      const requestKey = `${target.key}|${sidebarFilterSig}|${crossHostGroupSig}`;
      if (resolvedCrossHostRef.current.get(target.key) === requestKey) return;
      resolvedCrossHostRef.current.set(target.key, requestKey);
      try {
        const resolved = await sidebarRest.resolveUnits(
          {
            group_ids: allGroupIds,
            ...(filter?.showArchived ? { include_archive: true } : {}),
            ...(filter?.includePrivate ? { include_private: true } : {}),
            ...(filter?.privateOnly ? { private_only: true } : {}),
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted || resolved.units.length === 0) return;
        setSnapshots((prev) => {
          const existing = prev.get(target.key);
          if (existing?.unitPages === undefined) return prev;
          const nextPages = applySidebarUnitReplacements(existing.unitPages, resolved, {
            sort,
            insertMissingAtHead: true,
          });
          if (nextPages === undefined || nextPages === existing.unitPages) return prev;
          const next = new Map(prev);
          next.set(target.key, {
            ...existing,
            unitPages: nextPages,
            sessions: flattenSidebarUnitsToSessions(dedupeSidebarUnits(nextPages)),
          });
          return next;
        });
      } catch {
        // Offline or transient failure leaves partial coverage intact.
      }
    });

    return () => { controller.abort(); };
  }, [
    enabled,
    spaceScope,
    crossHostGroupSig,
    capablePeersSig,
    sidebarFilterSig,
    inBrokeredScope,
    controlClient,
    localSpaceKey,
    isVerifiedActiveRemoteRecord,
    getOrCreateRemoteClient,
    getOrCreateLocalChildClient,
  ]);

  const resolveSpaceClient = useCallback((targetSpaceKey: string): KikiClient | null => {
    if (targetSpaceKey === localSpaceKey) return controlClient;
    if (targetSpaceKey.startsWith('remote:')) {
      return getOrCreateRemoteClient(targetSpaceKey.slice('remote:'.length));
    }
    return getOrCreateLocalChildClient(targetSpaceKey);
  }, [controlClient, getOrCreateRemoteClient, getOrCreateLocalChildClient, localSpaceKey]);

  const loadMoreSpaceSessions = useCallback(async (targetSpaceKey: string) => {
    const currentSnap = snapshotsRef.current.get(targetSpaceKey);
    if (
      currentSnap === undefined ||
      !currentSnap.hasMoreSessions ||
      currentSnap.nextSessionCursor === undefined ||
      loadingMoreRef.current.has(targetSpaceKey)
    ) {
      return;
    }
    const targetClient = resolveSpaceClient(targetSpaceKey);
    if (targetClient === null) return;

    const controller = new AbortController();
    loadMoreControllersRef.current.set(targetSpaceKey, controller);
    loadingMoreRef.current.add(targetSpaceKey);
    setLoadingMoreSpaces(new Set(loadingMoreRef.current));
    const filter = sidebarFilterRef.current;
    const capturedFilterSig = sidebarFilterSigRef.current;
    const capturedCursor = currentSnap.nextSessionCursor;
    const sort = filter?.sort ?? 'updated_desc';
    try {
      const sidebarRest = targetClient.klient.rest?.sidebar;
      if (currentSnap.sidebarGroupsCapable && sidebarRest !== undefined && currentSnap.unitPages !== undefined) {
        try {
          const page = await sidebarRest.list(
            {
              ...buildRemoteSidebarQuery(filter),
              cursor: capturedCursor,
            },
            { signal: controller.signal },
          );
          if (controller.signal.aborted || sidebarFilterSigRef.current !== capturedFilterSig) return;
          setSnapshots((prev) => {
            const existing = prev.get(targetSpaceKey);
            if (existing?.unitPages === undefined || existing.nextSessionCursor !== capturedCursor) return prev;
            const nextPages = appendSidebarPage(existing.unitPages, page, capturedCursor);
            const last = nextPages.pages.at(-1);
            const next = new Map(prev);
            next.set(targetSpaceKey, {
              ...existing,
              unitPages: nextPages,
              sessions: flattenSidebarUnitsToSessions(dedupeSidebarUnits(nextPages)),
              hasMoreSessions: last?.has_more === true && last.next_cursor !== undefined,
              nextSessionCursor: last?.has_more ? last.next_cursor : undefined,
            });
            return next;
          });
        } catch (error: unknown) {
          if (controller.signal.aborted || sidebarFilterSigRef.current !== capturedFilterSig) return;
          if (isPageTokenMismatchError(error)) {
            const head = await fetchSpaceHead(targetClient, controller.signal, filter, metaCacheRef.current);
            if (controller.signal.aborted || sidebarFilterSigRef.current !== capturedFilterSig) return;
            setSnapshots((prev) => {
              const next = new Map(prev);
              next.set(targetSpaceKey, mergeSpaceSnapshot(undefined, head, Date.now(), sort));
              return next;
            });
            return;
          }
          throw error;
        }
        return;
      }

      const page = await targetClient.listSessions(
        {
          before_id: capturedCursor,
          include_archive: filter?.showArchived || undefined,
          include_private: filter?.includePrivate || undefined,
          private_only: filter?.privateOnly || undefined,
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || sidebarFilterSigRef.current !== capturedFilterSig) return;
      setSnapshots((prev) => {
        const existing = prev.get(targetSpaceKey);
        if (existing === undefined || existing.nextSessionCursor !== capturedCursor) return prev;
        const seenIds = new Set(existing.sessions.map((session) => session.id));
        const appended = page.items.filter((session) => !seenIds.has(session.id));
        const next = new Map(prev);
        next.set(targetSpaceKey, {
          ...existing,
          sessions: [...existing.sessions, ...appended],
          hasMoreSessions: page.has_more,
          nextSessionCursor: page.has_more
            ? (page.next_cursor ?? page.items.at(-1)?.id)
            : undefined,
        });
        return next;
      });
    } catch (error: unknown) {
      if (controller.signal.aborted) return;
      throw error;
    } finally {
      if (loadMoreControllersRef.current.get(targetSpaceKey) === controller) {
        loadMoreControllersRef.current.delete(targetSpaceKey);
        loadingMoreRef.current.delete(targetSpaceKey);
        setLoadingMoreSpaces(new Set(loadingMoreRef.current));
      }
    }
  }, [resolveSpaceClient]);

  const loadMoreSpaceGroupMembers = useCallback(async (targetSpaceKey: string, groupId: string, cursor: string) => {
    const targetClient = resolveSpaceClient(targetSpaceKey);
    const sidebarRest = targetClient?.klient.rest?.sidebar;
    if (sidebarRest === undefined) return;
    const filter = sidebarFilterRef.current;
    const capturedFilterSig = sidebarFilterSigRef.current;
    const response = await sidebarRest.groupMembers(groupId, {
      cursor,
      page_size: 50,
      ...(filter?.showArchived ? { include_archive: true } : {}),
      ...(filter?.includePrivate ? { include_private: true } : {}),
      ...(filter?.privateOnly ? { private_only: true } : {}),
    });
    if (sidebarFilterSigRef.current !== capturedFilterSig) return;
    setSnapshots((prev) => {
      const existing = prev.get(targetSpaceKey);
      if (existing?.unitPages === undefined) return prev;
      const nextPages = appendSidebarGroupMembers(existing.unitPages, response);
      if (nextPages === undefined || nextPages === existing.unitPages) return prev;
      const next = new Map(prev);
      next.set(targetSpaceKey, {
        ...existing,
        unitPages: nextPages,
        sessions: flattenSidebarUnitsToSessions(dedupeSidebarUnits(nextPages)),
      });
      return next;
    });
  }, [resolveSpaceClient]);

  const searchAcrossSpaces = useCallback(async (
    rawQuery: string,
    scope: string | undefined,
    signal: AbortSignal,
  ): Promise<MultiSpaceSearchResult> => {
    const q = rawQuery.trim();
    if (q === '') return { sources: [], failedSpaces: [], failedSpaceCount: 0 };

    interface SearchTarget {
      readonly spaceKey: string;
      readonly spaceName: string;
      readonly isRemote: boolean;
      readonly client: KikiClient;
      readonly workspaces: readonly WorkspaceCatalogEntry[];
    }

    const MAX_SEARCH_PAGES_PER_SPACE = 20;
    const targets: SearchTarget[] = [];
    const failedSpaces: MultiSpaceSearchFailure[] = [];
    if (matchesSpaceScope(scope, localSpaceKey)) {
      const localTargetClient = !inBrokeredScope ? client : controlClient;
      if (localTargetClient !== null) {
        const localWorkspaces = !inBrokeredScope
          ? activeWorkspaces
          : (snapshotsRef.current.get(localSpaceKey)?.workspaces ?? []);
        targets.push({
          spaceKey: localSpaceKey,
          spaceName: localSpaceName,
          isRemote: false,
          client: localTargetClient,
          workspaces: localWorkspaces,
        });
      }
    }
    for (const record of remoteRecords) {
      if (!record.enabled) continue;
      const key = remoteSpaceKey(record.id);
      if (!matchesSpaceScope(scope, key)) continue;
      const isActiveRemote = isVerifiedActiveRemoteRecord(record);
      if (!isActiveRemote && !isRemoteReachable(record)) {
        failedSpaces.push({ spaceKey: key, spaceName: record.label, reason: 'unreachable' });
        continue;
      }
      const remoteTargetClient = isActiveRemote ? client : getOrCreateRemoteClient(record.id);
      if (remoteTargetClient === null) {
        failedSpaces.push({ spaceKey: key, spaceName: record.label, reason: 'unreachable' });
        continue;
      }
      const remoteWorkspaces = isActiveRemote
        ? activeWorkspaces
        : (snapshotsRef.current.get(key)?.workspaces ?? []);
      targets.push({
        spaceKey: key,
        spaceName: record.label,
        isRemote: true,
        client: remoteTargetClient,
        workspaces: remoteWorkspaces,
      });
    }
    for (const childSpace of hotChildLocalSpaces) {
      const key = childSpace.id;
      if (!matchesSpaceScope(scope, key)) continue;
      const childClient = getOrCreateLocalChildClient(key);
      if (childClient === null) {
        failedSpaces.push({ spaceKey: key, spaceName: childSpace.name ?? childSpace.id, reason: 'unreachable' });
        continue;
      }
      targets.push({
        spaceKey: key,
        spaceName: childSpace.name ?? childSpace.id,
        isRemote: false,
        client: childClient,
        workspaces: snapshotsRef.current.get(key)?.workspaces ?? [],
      });
    }

    const totalScopeSpaces = targets.length + failedSpaces.length;
    const results: SpaceConversationSource[] = [];
    await runWithConcurrency(targets, REMOTE_FETCH_CONCURRENCY, async (target) => {
      if (signal.aborted) return;
      try {
        const sessions: Session[] = [];
        const seenIds = new Set<string>();
        let beforeId: string | undefined;
        let pagesRead = 0;
        while (!signal.aborted && pagesRead < MAX_SEARCH_PAGES_PER_SPACE) {
          pagesRead += 1;
          const page = await target.client.listSessions({ q, before_id: beforeId }, { signal });
          for (const item of page.items) {
            if (!seenIds.has(item.id)) {
              seenIds.add(item.id);
              sessions.push(item);
            }
          }
          if (!page.has_more) break;
          const nextCursor = page.next_cursor ?? page.items.at(-1)?.id;
          if (nextCursor === undefined || nextCursor === beforeId) break;
          beforeId = nextCursor;
        }
        if (signal.aborted) return;
        results.push({
          spaceKey: target.spaceKey,
          spaceName: target.spaceName,
          isRemote: target.isRemote,
          sessions,
          rooms: [],
          workspaces: target.workspaces,
        });
      } catch (error) {
        if (signal.aborted) return;
        if (totalScopeSpaces === 1) throw error;
        failedSpaces.push({
          spaceKey: target.spaceKey,
          spaceName: target.spaceName,
          reason: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
    return { sources: results, failedSpaces, failedSpaceCount: failedSpaces.length };
  }, [
    activeWorkspaces,
    client,
    controlClient,
    getOrCreateRemoteClient,
    getOrCreateLocalChildClient,
    hotChildLocalSpaces,
    inBrokeredScope,
    isVerifiedActiveRemoteRecord,
    localSpaceKey,
    localSpaceName,
    remoteRecords,
  ]);

  const localSpaceCount = Math.max(1, (localSpacesQuery.data ?? []).length);
  const hasMultipleSpaces = localSpaceCount > 1 || remoteRecords.length > 0;
  const remoteLoading = hasRemoteApi && remoteQuery.isPending && remoteQuery.data === undefined;

  const refetchRemotes = useCallback(async () => {
    if (!hasRemoteApi) return;
    await remoteQuery.refetch();
  }, [hasRemoteApi, remoteQuery]);

  return {
    sources,
    unitSources,
    healthBySpace,
    hasMoreBySpace,
    nextCursorBySpace,
    loadingMoreSpaces,
    localSpaceKey,
    localSpaceName,
    localSpaces: localSpacesQuery.data ?? [],
    spacesLoading: localSpacesQuery.isPending,
    localHomeStatuses: localHomeStatusesState.items,
    remoteConnections: remoteRecords,
    remoteLoading,
    hasMultipleSpaces,
    refetchRemotes,
    refreshRemoteSpace,
    refreshLocalHomeSpace,
    loadMoreSpaceSessions,
    loadMoreSpaceGroupMembers,
    searchAcrossSpaces,
  };
}
