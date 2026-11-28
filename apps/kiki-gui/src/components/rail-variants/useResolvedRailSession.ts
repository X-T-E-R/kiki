/**
 * Resilient session lookup and cache-patching helpers for the Right Inspector
 * `Config` tab. Ensures conversation settings never vanish when `state.session`
 * has not hydrated yet or when inspecting a subagent/branch.
 */

import { useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query';
import type { Session, SidebarRow } from '@kiki/protocol';
import {
  patchSidebarUnitRow,
  sidebarRowToSession,
  sidebarUnitRows,
  type SessionListData,
  type SidebarUnitPagesData,
} from '@kiki/session-core/sessions';

import { useOptionalConnection } from '../../state/connection';

const FALLBACK_QUERY_CLIENT = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

const SIDEBAR_ROW_SESSION_CACHE = new WeakMap<SidebarRow, Session>();

function memoizedSidebarRowToSession(row: SidebarRow): Session {
  const cached = SIDEBAR_ROW_SESSION_CACHE.get(row);
  if (cached !== undefined) return cached;
  const projected = sidebarRowToSession(row);
  SIDEBAR_ROW_SESSION_CACHE.set(row, projected);
  return projected;
}

export function railSessionQueryKey(scopeId: string, sessionId: string): readonly [string, string, string] {
  return ['rail-session', scopeId, sessionId];
}

function findFullSessionInListCache(queryClient: QueryClient, sessionId: string): Session | undefined {
  const listEntries = queryClient.getQueriesData<SessionListData>({ queryKey: ['sessions'] });
  for (const [, data] of listEntries) {
    if (data === undefined || !Array.isArray(data.pages)) continue;
    for (const page of data.pages) {
      if (!Array.isArray(page?.items)) continue;
      const match = page.items.find((item) => item.id === sessionId);
      if (match !== undefined) return match;
    }
  }
  return undefined;
}

function findSidebarProjection(queryClient: QueryClient, sessionId: string): Session | undefined {
  const unitKeys = [['sessions', 'sidebar-units'], ['sessions', 'sidebar-units-pinned']] as const;
  for (const key of unitKeys) {
    const unitEntries = queryClient.getQueriesData<SidebarUnitPagesData>({ queryKey: key });
    for (const [, data] of unitEntries) {
      if (data === undefined || !Array.isArray(data.pages)) continue;
      for (const page of data.pages) {
        if (!Array.isArray(page?.units)) continue;
        for (const unit of page.units) {
          for (const row of sidebarUnitRows(unit)) {
            if (row.id === sessionId) return memoizedSidebarRowToSession(row);
          }
        }
      }
    }
  }
  return undefined;
}

function pickFresherSession(primary: Session | undefined, candidate: Session | undefined): Session | undefined {
  if (primary === undefined) return candidate;
  if (candidate === undefined) return primary;
  if (candidate.id !== primary.id) return primary;
  return candidate.updated_at >= primary.updated_at ? candidate : primary;
}

/**
 * Patches every session query cache that might feed the sidebar, session view,
 * or right inspector so mutations feel instantaneous and stay coherent.
 */
export function patchRailSessionCaches(
  queryClient: QueryClient,
  scopeId: string,
  sessionId: string,
  transform: (entry: Session) => Session,
  sidebarPatch?: (row: SidebarRow) => SidebarRow,
): void {
  queryClient.setQueriesData<SessionListData>({ queryKey: ['sessions'] }, (old) =>
    old === undefined || !Array.isArray(old.pages)
      ? old
      : {
          ...old,
          pages: old.pages.map((page) => (!Array.isArray(page?.items) ? page : {
            ...page,
            items: page.items.map((entry) => (entry.id === sessionId ? transform(entry) : entry)),
          })),
        },
  );
  if (sidebarPatch !== undefined) {
    queryClient.setQueriesData<SidebarUnitPagesData>({ queryKey: ['sessions', 'sidebar-units'] }, (old) =>
      patchSidebarUnitRow(old, sessionId, sidebarPatch),
    );
    queryClient.setQueriesData<SidebarUnitPagesData>({ queryKey: ['sessions', 'sidebar-units-pinned'] }, (old) =>
      patchSidebarUnitRow(old, sessionId, sidebarPatch),
    );
  }
  if (queryClient.getQueryData(['session', sessionId]) !== undefined) {
    queryClient.setQueryData<Session>(['session', sessionId], (old) =>
      old === undefined ? old : transform(old),
    );
  }
  const railKey = railSessionQueryKey(scopeId, sessionId);
  if (queryClient.getQueryData(railKey) !== undefined) {
    queryClient.setQueryData<Session>(railKey, (old) =>
      old === undefined ? old : transform(old),
    );
  }
}

/**
 * Resolves the authoritative `Session` record for `sessionId`:
 * `propSession` -> full caches (`['session', id]`, `['rail-session', scopeId, id]`, `['sessions']`)
 * -> `client.getSession(id)` hydration, falling back to a reference-stable `SidebarRow`
 * projection only until a full `Session` record arrives.
 */
export function useResolvedRailSession(
  sessionId: string,
  propSession: Session | undefined,
): Session | undefined {
  const connection = useOptionalConnection();
  const queryClient = useContext(QueryClientContext);
  const scopeId = connection?.scopeId ?? 'local';
  const validId = Boolean(sessionId && sessionId.trim() !== '');
  const railKey = useMemo(() => railSessionQueryKey(scopeId, sessionId), [scopeId, sessionId]);

  const subscribeCache = useCallback(
    (onStoreChange: () => void) => {
      if (queryClient === undefined || !validId) return () => {};
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (!Array.isArray(key)) return;
        if (
          (key[0] === 'session' && key[1] === sessionId) ||
          (key[0] === 'rail-session' && key[1] === scopeId && key[2] === sessionId) ||
          key[0] === 'sessions'
        ) {
          onStoreChange();
        }
      });
    },
    [queryClient, scopeId, sessionId, validId],
  );

  const readFullCached = useCallback((): Session | undefined => {
    if (queryClient === undefined || !validId) return undefined;
    const direct = queryClient.getQueryData<Session>(['session', sessionId]);
    const railCached = queryClient.getQueryData<Session>(railKey);
    const preferred = pickFresherSession(direct, railCached);
    if (preferred !== undefined) return preferred;
    return findFullSessionInListCache(queryClient, sessionId);
  }, [queryClient, railKey, sessionId, validId]);

  const readSidebarProjected = useCallback((): Session | undefined => {
    if (queryClient === undefined || !validId) return undefined;
    return findSidebarProjection(queryClient, sessionId);
  }, [queryClient, sessionId, validId]);

  const fullCachedSession = useSyncExternalStore(subscribeCache, readFullCached, () => undefined);
  const sidebarProjection = useSyncExternalStore(subscribeCache, readSidebarProjected, () => undefined);

  const shouldFetch =
    validId &&
    propSession === undefined &&
    fullCachedSession === undefined &&
    queryClient !== undefined &&
    typeof connection?.client?.getSession === 'function';

  const fetchedQuery = useQuery(
    {
      queryKey: railKey,
      queryFn: () => connection!.client.getSession(sessionId),
      enabled: shouldFetch,
      staleTime: 30_000,
      retry: false,
    },
    queryClient ?? FALLBACK_QUERY_CLIENT,
  );

  const authoritative = pickFresherSession(
    propSession,
    pickFresherSession(fullCachedSession, fetchedQuery.data),
  );
  return authoritative ?? sidebarProjection;
}
