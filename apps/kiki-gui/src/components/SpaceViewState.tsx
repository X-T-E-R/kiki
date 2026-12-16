import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Navigate, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { readLastSessionId, writeLastSessionId } from '@kiki/session-core/settings';

import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { useI18n } from '../i18n';
import { createBotRoomApi } from '../lib/botRooms';
import { takePrefetchedSession } from '../lib/bootMetaPrefetch';
import { isSessionNotFoundMessage } from '../lib/client';
import { placeNewPath, stripPlacePrefix } from '../lib/placeRoutes';
import { markSpaceViewRoute, writeSpaceViewRoute } from '../lib/spaceViewState';
import { cachedSessionsFromQueryData } from '../lib/threadRefs';
import { useConnection, useOptionalControllerRegistry } from '../state/connection';

/** Re-read an absence before trusting it: one index miss during a resume is not a deletion. */
export const SESSION_ABSENCE_RECHECK_DELAYS_MS = [250, 750] as const;
const VERIFIED_NAV_STALE_MS = 5_000;
const CONSUMED_VERIFIED_VISITS_MAX = 64;
const consumedVerifiedVisits = new Set<string>();

/** A loaded roster row is independent evidence that the id is not a deletion event. */
export function sessionListedInCache(queryClient: QueryClient, sessionId: string): boolean {
  for (const [, data] of queryClient.getQueriesData({ queryKey: ['sessions'] })) {
    if (cachedSessionsFromQueryData(data).some((item) => item.id === sessionId)) return true;
  }
  return false;
}

export function SpaceViewMemory() {
  const { scopeId } = useConnection();
  const host = useHost();
  const location = useLocation();
  const idRoute = /^\/(?:s|rooms|r)\//.test(stripPlacePrefix(location.pathname));
  const route = `${location.pathname}${location.search}${location.hash}`;
  useEffect(() => {
    if (!isDesktopHost(host) || idRoute) return;
    writeSpaceViewRoute(route, scopeId);
    markSpaceViewRoute(route);
  }, [route, scopeId, host, idRoute]);
  return null;
}

/** Check id-bearing routes before their controllers or task queries mount. */
export function SpaceViewState({ children }: { readonly children: ReactNode }) {
  const { client, config, scopeId } = useConnection();
  const host = useHost();
  const { t } = useI18n();
  const location = useLocation();
  const sessionMatch = useMatch('/s/:id/*');
  const placeSessionMatch = useMatch('/p/:connectionId/s/:id/*');
  const homePlaceSessionMatch = useMatch('/h/:homeId/s/:id/*');
  const roomMatch = useMatch('/rooms/:id');
  const placeRoomMatch = useMatch('/p/:connectionId/rooms/:id');
  const homePlaceRoomMatch = useMatch('/h/:homeId/rooms/:id');
  const roomLinkMatch = useMatch('/r/:id');
  const placeRoomLinkMatch = useMatch('/p/:connectionId/r/:id');
  const homePlaceRoomLinkMatch = useMatch('/h/:homeId/r/:id');
  const sessionId = placeSessionMatch?.params.id ?? homePlaceSessionMatch?.params.id ?? sessionMatch?.params.id;
  const roomId =
    placeRoomMatch?.params.id
    ?? homePlaceRoomMatch?.params.id
    ?? placeRoomLinkMatch?.params.id
    ?? homePlaceRoomLinkMatch?.params.id
    ?? roomMatch?.params.id
    ?? roomLinkMatch?.params.id;
  const targetId = sessionId ?? roomId;
  const route = `${location.pathname}${location.search}${location.hash}`;
  const queryClient = useQueryClient();
  const queryKey = ['space-view-target', scopeId, sessionId === undefined ? 'room' : 'session', targetId];
  const targetKey = JSON.stringify(queryKey);
  const admittedTarget = useRef<{ queryClient: QueryClient; key: string } | null>(null);
  // Freshness is per target: switching /s/a -> /s/b must not trust a's settled read for b.
  const mountedAt = useRef({ key: targetKey, at: Date.now() });
  if (mountedAt.current.key !== targetKey) mountedAt.current = { key: targetKey, at: Date.now() };
  const createdSession = (location.state as { createdSession?: { id?: string; scopeId?: string } } | null)?.createdSession;
  const createdHere = sessionId !== undefined && createdSession?.id === sessionId && createdSession.scopeId === scopeId;
  const kikiNav = (location.state as {
    kikiNav?: { visitId?: string; verifiedSession?: { id?: string; scopeId?: string } };
  } | null)?.kikiNav;
  const verifiedVisitId = typeof kikiNav?.visitId === 'string' && kikiNav.visitId !== '' ? kikiNav.visitId : undefined;
  const verifiedSession = kikiNav?.verifiedSession;
  const verifiedHere = sessionId !== undefined && verifiedSession?.id === sessionId && verifiedSession.scopeId === scopeId &&
    (verifiedVisitId === undefined || !consumedVerifiedVisits.has(verifiedVisitId));
  const target = useQuery({
    queryKey,
    enabled: targetId !== undefined,
    staleTime: verifiedHere ? VERIFIED_NAV_STALE_MS : 0,
    retry: false,
    queryFn: async ({ signal }) => {
      if (sessionId !== undefined) {
        for (let attempt = 0; ; attempt += 1) {
          try {
            const admission = await takePrefetchedSession(config, sessionId, signal);
            const verifiedSession = admission ?? await client.getSession(sessionId);
            if (verifiedSession !== undefined && verifiedSession !== null) {
              // Seed the place query cache with the verified session record so
              // SessionView knows persistence ('saved' vs 'temporary') on frame 0.
              queryClient.setQueryData(['session', sessionId], verifiedSession);
            }
            return true;
          } catch (error) {
            if (!(error instanceof Error) || !isSessionNotFoundMessage(error.message)) throw error;
            const delay = SESSION_ABSENCE_RECHECK_DELAYS_MS[attempt];
            if (delay !== undefined) {
              await new Promise<void>((resolve) => { setTimeout(resolve, delay); });
              continue;
            }
            // A roster row still carrying this id contradicts an absence. Admit the
            // view and let the session surface own its error and Retry; the roster
            // dropping the row turns the next absence back into a deletion.
            if (sessionListedInCache(queryClient, sessionId)) return true;
            return false;
          }
        }
      }
      return (await createBotRoomApi(client).getRoom(roomId ?? '')) !== undefined;
    },
  });
  const registry = useOptionalControllerRegistry();
  // The live roster hides parked views. A return still holds that session's
  // store on this connection, so admission must not wait out getSession
  // before painting it. A different connection object does not count.
  const hasRetainedController = useMemo(() => {
    if (sessionId === undefined || registry === null || registry === undefined) return false;
    if (typeof registry.hasRetained === 'function') return registry.hasRetained(sessionId, client);
    try {
      for (const ctrl of registry) {
        if (ctrl.sessionId === sessionId) return true;
      }
    } catch {
      return false;
    }
    return false;
  }, [client, registry, sessionId]);
  // Only this visit's creation result, a retained controller, or an already admitted target can keep
  // its controller mounted during revalidation; an old cache entry cannot.
  const confirmed = (target.data === true && (createdHere || verifiedHere ||
    (admittedTarget.current?.queryClient === queryClient && admittedTarget.current.key === targetKey))) || hasRetainedController;
  // A cached result is not a read: an old negative must be re-read before the route can leave,
  // and an old positive must be re-read before the controller may mount.
  const readThisVisit = Math.max(target.dataUpdatedAt, target.errorUpdatedAt) >= mountedAt.current.at;
  const checking = targetId !== undefined && !hasRetainedController && !confirmed &&
    (target.isPending || target.isFetching || !readThisVisit);
  const missing = !checking && !target.isError && !target.isFetching && targetId !== undefined &&
    target.data === false && readThisVisit;
  const navigate = useNavigate();
  useLayoutEffect(() => {
    admittedTarget.current = !checking && target.data === true ? { queryClient, key: targetKey } : null;
    if (!createdHere || checking || missing) return;
    // Consume only the creation fact, including empty/failed-load handoffs.
    // The initial prompt/skill still belongs to SessionView's existing flow.
    const nextState = { ...(location.state as Record<string, unknown>) };
    delete nextState['createdSession'];
    void navigate(route, { replace: true, state: nextState });
  }, [queryClient, targetKey, checking, target.data, createdHere, missing, location.state, navigate, route]);

  useEffect(() => {
    if (!verifiedHere || verifiedVisitId === undefined) return;
    return () => {
      consumedVerifiedVisits.add(verifiedVisitId);
      while (consumedVerifiedVisits.size > CONSUMED_VERIFIED_VISITS_MAX) {
        const oldest = consumedVerifiedVisits.values().next().value;
        if (oldest === undefined) break;
        consumedVerifiedVisits.delete(oldest);
      }
    };
  }, [verifiedHere, verifiedVisitId]);

  useEffect(() => {
    if (missing && sessionId !== undefined && readLastSessionId() === sessionId) writeLastSessionId(undefined);
    if (!isDesktopHost(host) || checking || missing || (targetId !== undefined && target.isError)) return;
    writeSpaceViewRoute(route, scopeId);
    markSpaceViewRoute(route);
  }, [checking, missing, targetId, target.isError, sessionId, route, scopeId, host]);

  if (missing) return <Navigate to={placeNewPath(scopeId)} replace />;
  if (checking) return <div className="p-8 text-[12.5px] text-ink-faint">{t('sidebar.loadingSessions')}</div>;
  return <>
    {target.isError ? <div role="alert" className="m-4 flex items-center gap-3 rounded-lg border border-danger/30 bg-danger/5 p-4 text-[13px] text-danger">
      <div className="min-w-0 flex-1">
        <p className="font-normal">{t('transcript.couldNotOpen')}</p>
        <p className="mt-1 break-words font-mono text-[11px]">{target.error instanceof Error ? target.error.message : String(target.error)}</p>
      </div>
      <button type="button" className="shrink-0 rounded-lg border border-danger/30 px-3 py-1.5 font-normal" onClick={() => { void target.refetch(); }}>{t('common.retry')}</button>
    </div> : null}
    {children}
  </>;
}
