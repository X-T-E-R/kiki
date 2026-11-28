/**
 * PlaceClientsProvider & PlaceClientProvider — unified pooled remote-computer
 * (`/p/:connectionId/...`) and local-child-home (`/h/:homeId/...`) client &
 * QueryClient registry with in-place conversation scope override.
 *
 * Under the Two-Tier architecture, the window's root ConnectionProvider stays
 * permanently anchored to its local Kiki space (`main`). Paired remote
 * computers (`/p/:connectionId/...`) and authorized local child spaces
 * (`/h/:homeId/...`) mount their center conversation / new-session / room
 * canvas and Right Inspector Rail inside `<PlaceClientProvider>`, while the
 * Left Rail and aggregated Sidebar stay bound to the root home without reloads.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Navigate, useLocation } from 'react-router-dom';

import { RPCError, type TerminalConnectionStatus as WsStatus } from '@kiki/klient';
import type { MetaResponse, RemoteConnection } from '@kiki/protocol';
import { settingsServerSnapshot, settingsSnapshot, subscribeSettings } from '@kiki/session-core/settings';

import { Icon, Spinner } from '../components/icons';
import { SpaceStamp } from '../components/SpaceStamp';
import { useHost } from '../host';
import { useI18n } from '../i18n';
import { ApiError, KikiClient, createRemoteSpaceClient } from '../lib/client';
import { stripPlacePrefix } from '../lib/placeRoutes';
import { MAIN_SPACE_ID, currentSpaceId, type SpaceListItem } from '../lib/spaces';
import {
  ConnectionScope,
  refreshSessionAttention,
  useConnection,
  useOptionalControllerRegistry,
  type ConnectionValue,
} from './connection';

export interface LocalHomePlacesHostSeam {
  readonly ensureSpaceReady?: (homeId: string) => Promise<{ readonly homeId: string; readonly ready: boolean }>;
  readonly readMainFleet?: () => Promise<{
    readonly mainHomeId: string;
    readonly remoteConnections: readonly RemoteConnection[];
  }>;
}

export function asLocalHomePlacesHost(host: unknown): LocalHomePlacesHostSeam {
  return (typeof host === 'object' && host !== null ? host : {}) as LocalHomePlacesHostSeam;
}

const LOCAL_HOME_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;

/** Build a pooled `KikiClient` targeting `GET/POST /api/local-homes/:homeId/<subpath>` + WS `/api/local-homes/:homeId/events`. */
export function buildLocalHomePlaceClient(
  baseConfig: { readonly url: string; readonly token?: string },
  homeId: string,
  options?: {
    readonly timeoutMs?: number;
    readonly onSessionMutation?: (sessionId: string) => void;
    readonly fetch?: typeof fetch;
  },
): KikiClient {
  if (!LOCAL_HOME_ID_PATTERN.test(homeId) || homeId === '.' || homeId === '..') {
    throw new Error('Invalid local homeId');
  }
  const endpoint = (baseConfig.url === '' ? globalThis.location.origin : baseConfig.url).replace(/\/+$/u, '');
  const prefix = `${endpoint}/api/local-homes/${encodeURIComponent(homeId)}`;
  const token = baseConfig.token ?? '';
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const localHomeFetch: typeof fetch = async (input, init = {}) => {
    const rawUrl =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.toString()
          : String(input);
    const parsed = new URL(rawUrl, endpoint);
    const suffix = parsed.pathname.startsWith('/api/')
      ? parsed.pathname.slice('/api'.length)
      : parsed.pathname === '/api'
        ? ''
        : parsed.pathname;
    const targetUrl = `${prefix}${suffix}${parsed.search}`;
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (token !== '') {
      headers.set('authorization', `Bearer ${token}`);
    }
    const method = init.method ?? (input instanceof Request ? input.method : 'GET');
    const body =
      init.body !== undefined
        ? init.body
        : input instanceof Request && method !== 'GET' && method !== 'HEAD'
          ? input.body
          : undefined;
    return fetchImpl(targetUrl, {
      ...init,
      method,
      headers,
      body,
      redirect: 'error',
    });
  };
  const ws = new URL(`${prefix}/events`);
  ws.protocol = ws.protocol === 'https:' ? 'wss:' : 'ws:';
  return new KikiClient({
    baseUrl: endpoint,
    token,
    timeoutMs: options?.timeoutMs,
    onSessionMutation: options?.onSessionMutation,
    transport: { fetch: localHomeFetch, eventsUrl: ws.toString() },
  });
}

export function isLocalHomeColdError(error: unknown): boolean {
  if (error instanceof ApiError || error instanceof RPCError) {
    if (error.code === 503 || error.code === 50301) return true;
    return /local_home_daemon_cold|daemon_cold|target_daemon_unavailable|50301/i.test(
      `${error.reason ?? ''} ${error.message}`,
    );
  }
  if (error instanceof Error) {
    return /local_home_daemon_cold|daemon_cold|HTTP 503\b|50301/i.test(error.message);
  }
  return false;
}

export interface PooledPlaceEntry {
  readonly connectionId: string;
  readonly kind: 'remote' | 'local-home';
  readonly homeId?: string;
  readonly generationKey: string;
  readonly client: KikiClient;
  readonly queryClient: QueryClient;
  meta: MetaResponse | null;
  metaPromise: Promise<MetaResponse> | null;
  wakePromise: Promise<{ readonly homeId: string; readonly ready: boolean }> | null;
}

export interface PlaceClientPoolValue {
  readonly peekEntry: (targetId: string) => PooledPlaceEntry | null;
  readonly peekLocalHomeEntry: (homeId: string) => PooledPlaceEntry | null;
  readonly getOrCreateEntry: (targetId: string) => PooledPlaceEntry | null;
  readonly getOrCreateClient: (targetId: string) => KikiClient | null;
  readonly getOrCreateLocalHomeEntry: (homeId: string) => PooledPlaceEntry | null;
  readonly getOrCreateLocalHomeClient: (homeId: string) => KikiClient | null;
  readonly revoke: (targetId: string) => void;
  readonly retainOnly: (activeIds: ReadonlySet<string>) => void;
  readonly subscribeMutation: (listener: (targetId: string, sessionId: string) => void) => () => void;
}

export const PlaceClientPoolContext = createContext<PlaceClientPoolValue | null>(null);

export function useOptionalPlaceClientPool(): PlaceClientPoolValue | null {
  return useContext(PlaceClientPoolContext);
}

function normalizePoolKey(targetId: string): {
  readonly poolKey: string;
  readonly kind: 'remote' | 'local-home';
  readonly rawId: string;
} | null {
  const trimmed = targetId.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('local:')) {
    const homeId = trimmed.slice('local:'.length).trim();
    if (homeId === '' || homeId === MAIN_SPACE_ID) return null;
    return { poolKey: `local:${homeId}`, kind: 'local-home', rawId: homeId };
  }
  const connId = trimmed.startsWith('remote:') ? trimmed.slice('remote:'.length).trim() : trimmed;
  if (connId === '') return null;
  return { poolKey: connId, kind: 'remote', rawId: connId };
}

function isNonRetryablePlaceError(error: unknown): boolean {
  if (isLocalHomeColdError(error)) return true;
  if (error instanceof ApiError) {
    if (
      error.source === 'transport'
      || error.code < 0
      || error.code === 401
      || error.code === 403
      || error.code === 404
      || error.code === 409
      || error.code === 502
      || error.code === 503
      || error.code === 504
      || error.code === 40101
      || error.code === 50301
    ) {
      return true;
    }
    return /connection_timeout|connection_unreachable|connection_paused|connection_not_approved|inbound_disabled|identity_changed|timeout/i.test(
      `${error.reason ?? ''} ${error.message}`,
    );
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
    return /connection_timeout|connection_unreachable|aborted|timeout/i.test(error.message);
  }
  return false;
}

export function PlaceClientsProvider({ children }: { readonly children: ReactNode }) {
  const { client, localClient, config } = useConnection();
  const controllerRegistry = useOptionalControllerRegistry();
  const controllerRegistryRef = useRef(controllerRegistry);
  controllerRegistryRef.current = controllerRegistry;
  const localSettings = useSyncExternalStore(
    subscribeSettings,
    settingsSnapshot,
    settingsServerSnapshot,
  );
  const requestTimeoutMs = localSettings.requestTimeoutSeconds * 1000;
  const controlClient = localClient ?? client;
  const controlBaseUrl = controlClient.baseUrl ?? config.url;
  const controlToken = config.token;

  const poolRef = useRef(new Map<string, PooledPlaceEntry>());
  const mutationListenersRef = useRef(new Set<(targetId: string, sessionId: string) => void>());

  const disposeEntry = useCallback((entry: PooledPlaceEntry) => {
    controllerRegistryRef.current?.evictScope?.(entry.client);
    entry.queryClient.clear();
    entry.queryClient.unmount();
    void entry.client.dispose?.().catch?.(() => undefined);
  }, []);

  const revoke = useCallback((targetId: string) => {
    const normalized = normalizePoolKey(targetId);
    if (normalized === null) return;
    const existing = poolRef.current.get(normalized.poolKey);
    if (existing === undefined) return;
    poolRef.current.delete(normalized.poolKey);
    disposeEntry(existing);
  }, [disposeEntry]);

  const retainOnly = useCallback((activeIds: ReadonlySet<string>) => {
    for (const [id, entry] of Array.from(poolRef.current.entries())) {
      const keep =
        activeIds.has(id) ||
        (entry.kind === 'remote' && activeIds.has(`remote:${entry.connectionId}`)) ||
        (entry.kind === 'local-home' && entry.homeId !== undefined && activeIds.has(entry.homeId));
      if (!keep) {
        poolRef.current.delete(id);
        disposeEntry(entry);
      }
    }
  }, [disposeEntry]);

  // Drop stale entries if the control server endpoint/token changes.
  useEffect(() => {
    const expectedPrefix = `${controlBaseUrl}|${controlToken}|`;
    for (const [id, entry] of Array.from(poolRef.current.entries())) {
      if (!entry.generationKey.startsWith(expectedPrefix)) {
        poolRef.current.delete(id);
        disposeEntry(entry);
      }
    }
  }, [controlBaseUrl, controlToken, disposeEntry]);

  // Clean up all pooled clients when the provider unmounts.
  useEffect(() => {
    const pool = poolRef.current;
    return () => {
      for (const entry of pool.values()) {
        disposeEntry(entry);
      }
      pool.clear();
    };
  }, [disposeEntry]);

  const getOrCreateEntry = useCallback((targetId: string): PooledPlaceEntry | null => {
    const normalized = normalizePoolKey(targetId);
    if (normalized === null) return null;
    const { poolKey, kind, rawId } = normalized;
    const generationKey = `${controlBaseUrl}|${controlToken}|${poolKey}`;
    const existing = poolRef.current.get(poolKey);
    if (existing !== undefined && existing.generationKey === generationKey) {
      return existing;
    }
    if (existing !== undefined) {
      poolRef.current.delete(poolKey);
      disposeEntry(existing);
    }
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: (failureCount, error) => failureCount < 1 && !isNonRetryablePlaceError(error),
          staleTime: 0,
          refetchOnWindowFocus: false,
        },
      },
    });
    const onSessionMutation = (sessionId: string) => {
      refreshSessionAttention(queryClient, sessionId);
      for (const listener of mutationListenersRef.current) {
        listener(poolKey, sessionId);
      }
    };
    const placeClient = kind === 'local-home'
      ? buildLocalHomePlaceClient(
          { url: controlBaseUrl, token: controlToken },
          rawId,
          { timeoutMs: requestTimeoutMs, onSessionMutation },
        )
      : createRemoteSpaceClient({
          endpoint: controlBaseUrl,
          token: controlToken,
          connectionId: rawId,
          timeoutMs: requestTimeoutMs,
          onSessionMutation,
        });
    const created: PooledPlaceEntry = {
      connectionId: rawId,
      kind,
      homeId: kind === 'local-home' ? rawId : undefined,
      generationKey,
      client: placeClient,
      queryClient,
      meta: null,
      metaPromise: null,
      wakePromise: null,
    };
    poolRef.current.set(poolKey, created);
    return created;
  }, [controlBaseUrl, controlToken, requestTimeoutMs, disposeEntry]);

  const peekEntry = useCallback((targetId: string): PooledPlaceEntry | null => {
    const normalized = normalizePoolKey(targetId);
    if (normalized === null) return null;
    const existing = poolRef.current.get(normalized.poolKey);
    if (existing === undefined) return null;
    const expectedGen = `${controlBaseUrl}|${controlToken}|${normalized.poolKey}`;
    return existing.generationKey === expectedGen ? existing : null;
  }, [controlBaseUrl, controlToken]);

  const peekLocalHomeEntry = useCallback((homeId: string): PooledPlaceEntry | null => {
    return peekEntry(`local:${homeId}`);
  }, [peekEntry]);

  const getOrCreateClient = useCallback((targetId: string): KikiClient | null => {
    return getOrCreateEntry(targetId)?.client ?? null;
  }, [getOrCreateEntry]);

  const getOrCreateLocalHomeEntry = useCallback((homeId: string): PooledPlaceEntry | null => {
    return getOrCreateEntry(`local:${homeId}`);
  }, [getOrCreateEntry]);

  const getOrCreateLocalHomeClient = useCallback((homeId: string): KikiClient | null => {
    return getOrCreateClient(`local:${homeId}`);
  }, [getOrCreateClient]);

  const subscribeMutation = useCallback((listener: (targetId: string, sessionId: string) => void) => {
    mutationListenersRef.current.add(listener);
    return () => {
      mutationListenersRef.current.delete(listener);
    };
  }, []);

  const value = useMemo<PlaceClientPoolValue>(() => ({
    peekEntry,
    peekLocalHomeEntry,
    getOrCreateEntry,
    getOrCreateClient,
    getOrCreateLocalHomeEntry,
    getOrCreateLocalHomeClient,
    revoke,
    retainOnly,
    subscribeMutation,
  }), [
    peekEntry,
    peekLocalHomeEntry,
    getOrCreateEntry,
    getOrCreateClient,
    getOrCreateLocalHomeEntry,
    getOrCreateLocalHomeClient,
    revoke,
    retainOnly,
    subscribeMutation,
  ]);

  return (
    <PlaceClientPoolContext.Provider value={value}>
      {children}
    </PlaceClientPoolContext.Provider>
  );
}

export interface PlaceClientProviderProps {
  readonly connectionId?: string;
  readonly homeId?: string;
  readonly remoteConnections?: readonly RemoteConnection[];
  readonly remoteLoaded?: boolean;
  readonly localSpaces?: readonly SpaceListItem[];
  readonly spacesLoaded?: boolean;
  readonly localHomeHot?: boolean;
  readonly onLocalHomeReady?: (homeId: string) => void;
  /**
   * `'stage'` (default) renders full waking/error/loading cards for the center stage;
   * `'sidebar-nav'` renders `children` while connecting/waking/errored so `240px` sidebar nav never shifts;
   * `'sidebar-inline'` renders `null` until `meta` resolves so sidebar sections never stack full-page cards.
   */
  readonly chromeMode?: 'stage' | 'sidebar-nav' | 'sidebar-inline';
  readonly children: ReactNode;
}

export function PlaceClientProvider({
  connectionId,
  homeId,
  remoteConnections,
  remoteLoaded = false,
  localSpaces,
  spacesLoaded = false,
  localHomeHot,
  onLocalHomeReady,
  chromeMode = 'stage',
  children,
}: PlaceClientProviderProps) {
  const rootConn = useConnection();
  const host = useHost();
  const location = useLocation();
  const pool = useOptionalPlaceClientPool();
  const { t } = useI18n();

  const isLocalHomeMode = homeId !== undefined && homeId !== '';
  const targetPoolKey = isLocalHomeMode
    ? `local:${homeId}`
    : connectionId !== undefined && connectionId !== ''
      ? connectionId
      : undefined;

  const record = useMemo(
    () => (!isLocalHomeMode && connectionId !== undefined ? remoteConnections?.find((r) => r.id === connectionId) : undefined),
    [isLocalHomeMode, connectionId, remoteConnections],
  );
  const spaceRecord = useMemo(
    () => (isLocalHomeMode ? localSpaces?.find((s) => s.id === homeId) : undefined),
    [isLocalHomeMode, homeId, localSpaces],
  );

  const unpairedRemote = !isLocalHomeMode && connectionId !== undefined && remoteLoaded && record === undefined;
  const missingLocalHome =
    isLocalHomeMode &&
    spacesLoaded &&
    localSpaces !== undefined &&
    localSpaces.length > 0 &&
    spaceRecord === undefined;
  const sameAsCurrentHome =
    isLocalHomeMode && (homeId === MAIN_SPACE_ID || homeId === currentSpaceId());
  const invalidNestedChild =
    isLocalHomeMode && !sameAsCurrentHome && currentSpaceId() !== MAIN_SPACE_ID;

  const entry = useMemo(
    () =>
      targetPoolKey === undefined || unpairedRemote || missingLocalHome || sameAsCurrentHome || invalidNestedChild || pool === null
        ? null
        : pool.getOrCreateEntry(targetPoolKey),
    [targetPoolKey, unpairedRemote, missingLocalHome, sameAsCurrentHome, invalidNestedChild, pool],
  );

  const [metaState, setMetaState] = useState<{
    readonly targetKey: string | undefined;
    readonly meta: MetaResponse | null;
    readonly waking: boolean;
    readonly error: string | null;
  }>(() => ({
    targetKey: targetPoolKey,
    meta: entry?.meta ?? null,
    waking: false,
    error: null,
  }));
  const [attempt, setAttempt] = useState(0);
  const [wsStatus, setWsStatus] = useState<WsStatus>('connecting');
  const [wsBannerSuppressed, setWsBannerSuppressed] = useState(true);

  const onLocalHomeReadyRef = useRef(onLocalHomeReady);
  onLocalHomeReadyRef.current = onLocalHomeReady;
  const localHomeHotRef = useRef(localHomeHot);
  localHomeHotRef.current = localHomeHot;

  const expectedHomeId = record?.target.homeId;
  const localServerHomeId = rootConn.localServerHomeId ?? rootConn.meta.server_home_id;

  useEffect(() => {
    if (entry === null || targetPoolKey === undefined) return;
    let cancelled = false;

    const validateAndCommit = (remoteMeta: MetaResponse): boolean => {
      if (
        (localServerHomeId !== undefined && remoteMeta.server_home_id === localServerHomeId) ||
        (expectedHomeId !== undefined && remoteMeta.server_home_id !== expectedHomeId)
      ) {
        if (!cancelled) {
          setMetaState({
            targetKey: targetPoolKey,
            meta: null,
            waking: false,
            error: t('sidebar.space.fail.identityChanged'),
          });
        }
        return false;
      }
      entry.meta = remoteMeta;
      if (!cancelled) {
        setMetaState({ targetKey: targetPoolKey, meta: remoteMeta, waking: false, error: null });
        if (isLocalHomeMode && homeId !== undefined) {
          onLocalHomeReadyRef.current?.(homeId);
        }
      }
      return true;
    };

    if (entry.meta !== null) {
      validateAndCommit(entry.meta);
      return;
    }

    const placesHost = asLocalHomePlacesHost(host);
    const shouldPreWake =
      isLocalHomeMode &&
      homeId !== undefined &&
      (localHomeHotRef.current === false || entry.wakePromise !== null) &&
      placesHost.ensureSpaceReady !== undefined;

    setMetaState({
      targetKey: targetPoolKey,
      meta: null,
      waking: shouldPreWake,
      error: null,
    });

    const runConnect = async () => {
      let wokeDaemon = false;
      const wakeChildDaemon = async (): Promise<boolean> => {
        if (!isLocalHomeMode || homeId === undefined || placesHost.ensureSpaceReady === undefined) {
          return false;
        }
        wokeDaemon = true;
        if (!cancelled) {
          setMetaState({ targetKey: targetPoolKey, meta: null, waking: true, error: null });
        }
        const inFlightWake = entry.wakePromise ?? placesHost.ensureSpaceReady(homeId);
        if (entry.wakePromise === null) {
          entry.wakePromise = inFlightWake;
        }
        let result: { readonly homeId: string; readonly ready: boolean };
        try {
          result = await inFlightWake;
        } finally {
          if (entry.wakePromise === inFlightWake) {
            entry.wakePromise = null;
          }
        }
        if (cancelled) return false;
        if (!result.ready) {
          throw new Error(t('sidebar.space.fail.localStart', { name: spaceRecord?.name ?? homeId }));
        }
        entry.meta = null;
        entry.metaPromise = null;
        entry.client.klient.terminal.nudge();
        return true;
      };

      const fetchMetaOnce = async (allowShared: boolean): Promise<MetaResponse> => {
        const shared = allowShared ? entry.metaPromise : null;
        const promise = shared ?? entry.client.meta();
        if (shared === null) entry.metaPromise = promise;
        try {
          const resolved = await promise;
          if (entry.metaPromise === promise) entry.metaPromise = null;
          return resolved;
        } catch (err: unknown) {
          if (entry.metaPromise === promise) entry.metaPromise = null;
          if (shared !== null && err instanceof Error && err.name === 'AbortError' && !cancelled) {
            return fetchMetaOnce(false);
          }
          throw err;
        }
      };

      try {
        if (shouldPreWake) {
          const ready = await wakeChildDaemon();
          if (!ready || cancelled) return;
        }
        let remoteMeta: MetaResponse;
        try {
          remoteMeta = await fetchMetaOnce(!wokeDaemon);
        } catch (firstErr: unknown) {
          if (cancelled) return;
          if (!wokeDaemon && isLocalHomeMode && isLocalHomeColdError(firstErr) && placesHost.ensureSpaceReady !== undefined) {
            const ready = await wakeChildDaemon();
            if (!ready || cancelled) return;
            remoteMeta = await fetchMetaOnce(false);
          } else {
            throw firstErr;
          }
        }
        if (cancelled) return;
        validateAndCommit(remoteMeta);
      } catch (err: unknown) {
        if (cancelled) return;
        setMetaState({
          targetKey: targetPoolKey,
          meta: null,
          waking: false,
          error: err instanceof Error && err.message !== '' ? err.message : t('sidebar.space.fail.unreachable'),
        });
      }
    };

    void runConnect();

    return () => { cancelled = true; };
  }, [entry, targetPoolKey, isLocalHomeMode, homeId, spaceRecord?.name, expectedHomeId, localServerHomeId, host, attempt, t]);

  // Bind live WS status for the open place conversation only while mounted.
  const isWaking = metaState.targetKey === targetPoolKey && metaState.waking;
  useEffect(() => {
    if (entry === null || isWaking) return;
    setWsStatus('connecting');
    setWsBannerSuppressed(true);
    const graceTimer = setTimeout(() => { setWsBannerSuppressed(false); }, 1800);
    const terminal = entry.client.klient.terminal;
    const unsubscribe = terminal.onStatus((status) => {
      setWsStatus(status);
      if (status === 'open') setWsBannerSuppressed(false);
    });
    terminal.nudge();
    return () => {
      clearTimeout(graceTimer);
      unsubscribe();
    };
  }, [entry, isWaking]);

  const resolvedMeta =
    targetPoolKey !== undefined && metaState.targetKey === targetPoolKey
      ? (metaState.meta ?? entry?.meta ?? null)
      : (entry?.meta ?? null);
  const resolvedError =
    targetPoolKey !== undefined && metaState.targetKey === targetPoolKey ? metaState.error : null;

  const placeScopeKey = isLocalHomeMode
    ? `local:${homeId}`
    : connectionId !== undefined
      ? `remote:${connectionId}`
      : rootConn.scopeId;
  const placeSpaceKey = isLocalHomeMode
    ? homeId
    : connectionId !== undefined
      ? `remote:${connectionId}`
      : rootConn.spaceKey;

  const placeConnectionValue = useMemo<ConnectionValue | null>(() => {
    if (targetPoolKey === undefined || entry === null || resolvedMeta === null) return null;
    if (isLocalHomeMode && homeId !== undefined) {
      const rawOrigin = (rootConn.config.url === '' ? globalThis.location.origin : rootConn.config.url).replace(/\/+$/u, '');
      return {
        ...rootConn,
        connectionId: null,
        connectionSource: rootConn.connectionSource,
        spaceKey: placeSpaceKey,
        scopeId: placeScopeKey,
        localSpaceKey: rootConn.localSpaceKey ?? rootConn.spaceKey,
        localScopeId: rootConn.localScopeId ?? rootConn.scopeId,
        localServerHomeId: rootConn.localServerHomeId ?? rootConn.meta.server_home_id,
        connectionRef: homeId,
        sshLabel: null,
        config: {
          ...rootConn.config,
          url: `${rawOrigin}/api/local-homes/${encodeURIComponent(homeId)}`,
        },
        activateSshProfile: async () => {
          throw new Error('SSH profiles must be activated inside the target space window.');
        },
        client: entry.client,
        localClient: rootConn.localClient ?? rootConn.client,
        klient: entry.client.klient,
        socket: entry.client.klient.terminal,
        meta: resolvedMeta,
        wsStatus,
        wsBannerSuppressed,
        nudge: () => { entry.client.klient.terminal.nudge(); },
      };
    }
    return {
      ...rootConn,
      connectionId: connectionId ?? null,
      connectionSource: 'remote',
      spaceKey: placeSpaceKey,
      scopeId: placeScopeKey,
      localSpaceKey: rootConn.localSpaceKey ?? rootConn.spaceKey,
      localScopeId: rootConn.localScopeId ?? rootConn.scopeId,
      localServerHomeId: rootConn.localServerHomeId ?? rootConn.meta.server_home_id,
      connectionRef: connectionId,
      sshLabel: null,
      client: entry.client,
      localClient: rootConn.localClient ?? rootConn.client,
      klient: entry.client.klient,
      socket: entry.client.klient.terminal,
      meta: resolvedMeta,
      wsStatus,
      wsBannerSuppressed,
      nudge: () => { entry.client.klient.terminal.nudge(); },
    };
  }, [
    targetPoolKey,
    entry,
    resolvedMeta,
    isLocalHomeMode,
    homeId,
    connectionId,
    rootConn,
    placeSpaceKey,
    placeScopeKey,
    wsStatus,
    wsBannerSuppressed,
  ]);

  if (targetPoolKey === undefined) return <>{children}</>;
  if (chromeMode !== 'stage') {
    if (
      sameAsCurrentHome ||
      unpairedRemote ||
      missingLocalHome ||
      invalidNestedChild ||
      (isLocalHomeMode && homeId !== undefined && isWaking) ||
      resolvedError !== null ||
      entry === null ||
      placeConnectionValue === null
    ) {
      return chromeMode === 'sidebar-nav' ? <>{children}</> : null;
    }
  }
  if (sameAsCurrentHome) {
    const stripped = stripPlacePrefix(location.pathname);
    return <Navigate to={`${stripped}${location.search}${location.hash}`} replace />;
  }
  if (unpairedRemote || missingLocalHome || invalidNestedChild) {
    return <Navigate to="/new" replace />;
  }

  if (isLocalHomeMode && homeId !== undefined && isWaking) {
    const targetName = spaceRecord?.name ?? homeId;
    return (
      <div
        role="status"
        aria-live="polite"
        data-place-waking={homeId}
        className="m-8 flex max-w-md flex-col gap-3 rounded-xl border border-hairline bg-panel p-5 text-[13px] text-ink"
      >
        <div className="flex items-center gap-2">
          <Spinner label={t('sidebar.space.waking')} size={14} />
          <SpaceStamp
            spaceName={targetName}
            isRemote={false}
            colorHex={spaceRecord?.color}
            variant="full"
            className="font-bold text-ink"
          />
        </div>
        <p className="text-[12.5px] leading-5 text-ink-soft">
          {t('sidebar.space.wakingBody', { name: targetName })}
        </p>
        {host.openSpace !== undefined ? (
          <div className="pt-0.5">
            <button
              type="button"
              data-place-open-window={homeId}
              onClick={() => { void host.openSpace?.(homeId); }}
              className="inline-flex items-center gap-1 text-[12px] leading-4 text-ink-faint underline-offset-2 transition-colors hover:text-ink hover:underline"
            >
              <span>{t('sidebar.space.openInStandaloneWindow')}</span>
              <Icon name="external" size={12} />
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  if (resolvedError !== null) {
    const targetName = isLocalHomeMode
      ? (spaceRecord?.name ?? homeId ?? t('sidebar.space.fail.unreachable'))
      : (record?.label ?? t('sidebar.space.fail.unreachable'));
    return (
      <div
        role="alert"
        data-place-error={isLocalHomeMode ? homeId : connectionId}
        className="m-6 flex max-w-md flex-col gap-3 rounded-xl border border-hairline bg-panel p-5 text-[13px] text-ink"
      >
        <p className="font-normal text-ink">{targetName}</p>
        <p className="text-[12.5px] text-ink-soft">{resolvedError}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-place-retry
            onClick={() => {
              if (entry !== null) {
                entry.meta = null;
                entry.metaPromise = null;
                entry.wakePromise = null;
              }
              setAttempt((n) => n + 1);
            }}
            className="rounded-lg border border-hairline-strong px-3 py-1.5 text-[12.5px] font-normal text-ink transition-colors hover:bg-paper"
          >
            {t('common.retry')}
          </button>
          {isLocalHomeMode && homeId !== undefined && host.openSpace !== undefined ? (
            <button
              type="button"
              data-place-open-window={homeId}
              onClick={() => { void host.openSpace?.(homeId); }}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12.5px] font-normal text-ink-soft transition-colors hover:bg-paper hover:text-ink"
            >
              <span>{t('sidebar.space.openInStandaloneWindow')}</span>
              <Icon name="external" size={12} />
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (entry === null || placeConnectionValue === null) {
    return (
      <div
        data-place-loading={isLocalHomeMode ? homeId : connectionId}
        className="p-8 text-[12.5px] text-ink-faint"
      >
        {t('sidebar.loadingSessions')}
      </div>
    );
  }

  return (
    <ConnectionScope value={placeConnectionValue}>
      <QueryClientProvider key={placeScopeKey} client={entry.queryClient}>
        {children}
      </QueryClientProvider>
    </ConnectionScope>
  );
}
