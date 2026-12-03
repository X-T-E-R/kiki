import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { QueryClientContext } from '@tanstack/react-query';
import { activeSpace } from '../lib/spaceStorage';
import { connectionIdOfSpaceKey, remoteConnectionKeys } from '../lib/remoteConnections';
import { createVisitId, getCurrentVisit, getPreviousVisit, getVisitDelta, getVisitForLocation, isCrossScopeNavigation, markVisitMissing, recordNavigation, type NavScopeIdentity } from '../lib/navHistory';
import { captureVisitSnapshots } from '../lib/navViewState';
import { readHomeViewRoute, isSpaceViewRoute } from '../lib/spaceViewState';
import { openRemoteScopeWindow } from '../lib/navScopeConnection';
import { launchWindowMode } from '../lib/spaces';
import { readDesktopPrefs } from '@kiki/session-core/settings';
import { destinationForLocation, isScopeEntityRoute, markScopeReload, plainSessionIdForScopeRoute, prepareScopeDestination, registerScopeNavigation, requestScopeNavigation, ScopeRestoreError, type ScopeDestination, type ScopeLocation, type ScopeRestoreState } from '../lib/navScope';
import { resolveNotificationNavigationTarget } from '../lib/notificationNavigation';
import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { useI18n } from '../i18n';
import { useConnection } from '../state/connection';
import { DirtyGuardContext, DirtyGuardStateContext, useDirtyGuardState, type GuardedNavigate, type NavigationRedirect } from './dirtyGuard';
import { NavScopeRecovery, type RemoteRecoveryActions } from './NavScopeRecovery';

const PAIRING_SETTINGS_ROUTE = '/settings/spaces#st-card-remote-connections';
const SILENT_PENDING_INDICATOR_DELAY_MS = 180;

export interface ScopeRestoreValue {
  readonly state: ScopeRestoreState;
  /** True during the single-tick in-place handoff after a verified connection commit, before the target route lands. */
  readonly transitioningInPlace?: boolean;
  retry(token?: string): void;
  /** Give up the attempt; `route` is where to go instead of staying put. */
  cancel(route?: string): void;
}
const ScopeRestoreContext = createContext<ScopeRestoreValue | null>(null);
export function useScopeRestore(): ScopeRestoreValue | null { return useContext(ScopeRestoreContext); }

/** Outside App: no target page, shell query, or session controller mounts under an unverified scope. */
export function NavScopeBoundary({ children }: { readonly children: ReactNode }) {
  const connection = useConnection();
  const host = useHost();
  const location = useLocation();
  const rawNavigate = useNavigate();
  const action = useNavigationType();
  const queryClient = useContext(QueryClientContext);
  // `spaceKey` is the same home id as the boot-resolved space for a local space,
  // and the connection discriminator (`remote:<connectionId>`) for a remote one:
  // a remote space is not a local home, so it must never be asked of activeSpace().
  const active = useMemo<NavScopeIdentity>(() => ({
    homeId: typeof connection.spaceKey === 'string' && connection.spaceKey !== '' ? connection.spaceKey : activeSpace()?.homeId ?? 'main',
    scopeId: connection.scopeId, serverHomeId: connection.meta.server_home_id, connectionRef: connection.connectionRef,
  }), [connection.spaceKey, connection.scopeId, connection.meta.server_home_id, connection.connectionRef]);
  const [state, setState] = useState<ScopeRestoreState>({ phase: 'idle' });
  const [silentPendingVisible, setSilentPendingVisible] = useState(false);
  const silentPendingCountRef = useRef(0);
  const silentPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statePhaseRef = useRef(state.phase);
  statePhaseRef.current = state.phase;
  const clearSilentPendingIndicator = useCallback(() => {
    silentPendingCountRef.current = 0;
    if (silentPendingTimerRef.current !== null) {
      clearTimeout(silentPendingTimerRef.current);
      silentPendingTimerRef.current = null;
    }
    setSilentPendingVisible(false);
  }, []);
  useEffect(() => clearSilentPendingIndicator, [clearSilentPendingIndicator]);
  const tokenRef = useRef<string | undefined>(undefined);
  const acceptedRef = useRef<ScopeDestination | null>(null);
  const verifiedSessionRef = useRef<{ readonly id: string; readonly scopeId: string } | undefined>(undefined);
  const inPlaceHandoffRef = useRef(false);
  const explicitRef = useRef<{
    target: ScopeDestination;
    visitId: string;
    redirect?: NavigationRedirect;
    verifiedSession?: { readonly id: string; readonly scopeId: string };
  } | null>(null);
  const retryRef = useRef<(() => void) | null>(null);
  const bootAttemptRef = useRef<AbortController | null>(null);
  const verifiedBootRef = useRef<string | null>(null);
  const failedBootKeyRef = useRef<string | null>(null);
  const reloadDispatchedForRef = useRef<ScopeDestination | null>(null);
  const locationKeyRef = useRef(location.key);
  locationKeyRef.current = location.key;
  const notificationBoot = (location.state as { kikiNav?: { intent?: string } } | null)?.kikiNav?.intent === 'notification';
  const target = destinationForLocation(location, active);
  const safe = !(notificationBoot && verifiedBootRef.current !== location.key) && !isCrossScopeNavigation(active, target.scope) &&
    (target.scope.serverHomeId === undefined || target.scope.serverHomeId === active.serverHomeId);
  const transitioningInPlace = !safe && inPlaceHandoffRef.current && acceptedRef.current !== null &&
    !isCrossScopeNavigation(active, acceptedRef.current.scope);
  const performNavigation = useCallback<GuardedNavigate>((to, options) => {
    const explicit = explicitRef.current;
    if (explicit !== null) {
      explicitRef.current = null;
      if (explicit.redirect !== undefined) {
        if (typeof explicit.redirect.target === 'number') { if (explicit.redirect.target !== 0) void rawNavigate(explicit.redirect.target); }
        else void rawNavigate(explicit.redirect.target, explicit.redirect.options);
      } else void rawNavigate(explicit.target.route, {
        ...options,
        state: {
          kikiNav: {
            visitId: explicit.visitId,
            scope: explicit.target.scope,
            ...(explicit.verifiedSession !== undefined ? { verifiedSession: explicit.verifiedSession } : {}),
          },
        },
      });
    } else if (typeof to === 'number') void rawNavigate(to);
    else void rawNavigate(to, options);
  }, [rawNavigate]);
  const capture = () => {
    const source = getCurrentVisit();
    if (source !== null) captureVisitSnapshots(source.visitId);
  };
  const preparationTailRef = useRef<Promise<void>>(Promise.resolve());
  const prepare = useCallback(async (next: ScopeDestination, signal: AbortSignal, requestedLocation?: ScopeLocation, inPlace = false): Promise<void | NavigationRedirect> => {
    const sameScopeIdentity =
      !isCrossScopeNavigation(active, next.scope) &&
      (next.scope.serverHomeId === undefined || next.scope.serverHomeId === active.serverHomeId) &&
      (next.scope.connectionRef === undefined || next.scope.connectionRef === active.connectionRef);
    const silentPending = !inPlace && requestedLocation === undefined && statePhaseRef.current === 'idle' &&
      tokenRef.current === undefined && sameScopeIdentity;
    const retainedSessionId =
      requestedLocation === undefined &&
      statePhaseRef.current === 'idle' &&
      tokenRef.current === undefined &&
      sameScopeIdentity &&
      active.serverHomeId !== undefined &&
      isSpaceViewRoute(next.route)
        ? plainSessionIdForScopeRoute(next.route)
        : undefined;
    const skipValidationForRetainedSession =
      retainedSessionId !== undefined && connection.hasRetainedSession?.(retainedSessionId) === true;
    const publish = inPlace
      ? () => {}
      : silentPending
        ? (nextState: ScopeRestoreState) => {
            if (nextState.phase === 'restoring' || nextState.phase === 'verifying') return;
            setState(nextState);
          }
        : setState;
    let trackedSilentPending = false;
    if (silentPending && !skipValidationForRetainedSession) {
      trackedSilentPending = true;
      silentPendingCountRef.current += 1;
      if (silentPendingTimerRef.current === null) {
        silentPendingTimerRef.current = setTimeout(() => {
          silentPendingTimerRef.current = null;
          if (silentPendingCountRef.current > 0) setSilentPendingVisible(true);
        }, SILENT_PENDING_INDICATOR_DELAY_MS);
      }
    }
    const previous = preparationTailRef.current;
    let release!: () => void;
    preparationTailRef.current = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      signal.throwIfAborted();
      capture();
      const source = getCurrentVisit();
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (source !== null && getVisitDelta(source.visitId, source) !== 0) throw new DOMException('Navigation changed', 'AbortError');
      };
      if (skipValidationForRetainedSession) {
        assertCurrent();
        acceptedRef.current = { ...next, scope: active };
        verifiedSessionRef.current = undefined;
        inPlaceHandoffRef.current = inPlace;
        return;
      }
      let candidate = next;
      let candidateVisit = requestedLocation === undefined ? null : getVisitForLocation(requestedLocation);
      let skipped = false;
      let token = tokenRef.current;
      tokenRef.current = undefined;
      for (;;) {
        assertCurrent();
        let prepared;
        try {
          if (candidateVisit?.missing === true) throw new ScopeRestoreError('target-missing');
          prepared = await prepareScopeDestination(candidate, connection.scopeAdapter, signal, publish, token);
        } catch (error) {
          assertCurrent();
          if (!(error instanceof ScopeRestoreError) || error.reason !== 'target-missing' || requestedLocation === undefined ||
              (requestedLocation.state as { kikiNav?: { intent?: string } } | null)?.kikiNav?.intent === 'notification') throw error;
          if (candidateVisit !== null) markVisitMissing(candidateVisit.visitId);
          candidateVisit = candidateVisit === null ? source : getPreviousVisit(candidateVisit.visitId);
          if (candidateVisit === null) {
            // Every checked source was truly deleted. The adapter has rolled back;
            // replace in the already-confirmed source scope, never in an unverified target.
            acceptedRef.current = { scope: active, route: '/new' };
            setState({ phase: 'idle' });
            return { target: '/new', options: { replace: true, state: { kikiNav: { visitId: source?.visitId ?? createVisitId(), scope: active } } } };
          }
          candidate = { scope: candidateVisit.scope, route: `${candidateVisit.pathname}${candidateVisit.search}${candidateVisit.hash}` };
          skipped = true;
          token = undefined;
          continue;
        }
        let committed = false;
        try {
          assertCurrent();
          acceptedRef.current = { ...candidate, scope: prepared.scope };
          verifiedSessionRef.current = prepared.validatedSession === undefined
            ? undefined
            : { id: prepared.validatedSession.id, scopeId: prepared.scope.scopeId };
          inPlaceHandoffRef.current = inPlace;
          await prepared.commit();
          committed = true;
          assertCurrent();
          if (prepared.validatedSession !== undefined) {
            queryClient?.setQueryData(['session', prepared.validatedSession.id], prepared.validatedSession);
            queryClient?.setQueryData(
              ['space-view-target', prepared.scope.scopeId, 'session', prepared.validatedSession.id],
              true,
            );
          }
          if (skipped && candidateVisit !== null && source !== null) {
            const delta = getVisitDelta(candidateVisit.visitId, source);
            if (delta === null) throw new DOMException('Navigation changed', 'AbortError');
            setState({ phase: 'idle' });
            return { target: delta };
          }
          return;
        } catch (error) {
          acceptedRef.current = null;
          verifiedSessionRef.current = undefined;
          inPlaceHandoffRef.current = false;
          await prepared.dispose();
          if (committed) {
            failedBootKeyRef.current = locationKeyRef.current;
            reloadDispatchedForRef.current = null;
            connection.clearScopeReload?.();
            retryRef.current = () => {
              void requestScopeNavigation({ scope: candidate.scope, route: candidate.route }).catch(() => {});
            };
            setState({ phase: 'failed', target: candidate, reason: error instanceof ScopeRestoreError ? error.reason : 'offline' });
          } else if (!inPlace && !signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) {
            setState({ phase: 'failed', target: candidate, reason: error instanceof ScopeRestoreError ? error.reason : 'offline' });
          } else if (inPlace) {
            setState({ phase: 'idle' });
          }
          throw error;
        }
      }
    } finally {
      if (trackedSilentPending) {
        silentPendingCountRef.current = Math.max(0, silentPendingCountRef.current - 1);
        if (silentPendingCountRef.current === 0) {
          clearSilentPendingIndicator();
        }
      }
      release();
    }
  }, [connection.scopeAdapter, connection.clearScopeReload, connection.hasRetainedSession, active, queryClient, clearSilentPendingIndicator]);
  const guard = useDirtyGuardState(location, performNavigation, {
    needsPreparation: (next) => {
      const destination = destinationForLocation(next, active);
      const mismatched = isCrossScopeNavigation(active, destination.scope) ||
        (destination.scope.serverHomeId !== undefined && destination.scope.serverHomeId !== active.serverHomeId);
      const visit = getVisitForLocation(next);
      const returningEntity = visit !== null && visit.visitId !== getCurrentVisit()?.visitId && isScopeEntityRoute(destination.route);
      return (mismatched || returningEntity) && !(acceptedRef.current?.route === destination.route &&
        !isCrossScopeNavigation(acceptedRef.current.scope, destination.scope));
    },
    prepare: async (next, signal) => {
      retryRef.current = () => { void Promise.resolve(guard.confirm()).catch(() => {}); };
      return prepare(destinationForLocation(next, active), signal, next);
    },
  });

  useLayoutEffect(() => {
    if (!connection.needsScopeReload || acceptedRef.current === null ||
        acceptedRef.current.route !== `${location.pathname}${location.search}${location.hash}`) return;
    const destination = acceptedRef.current;
    const committedScope = destinationForLocation(location, active).scope;
    // A remote space is carried by this window's own home, not by a Router
    // commit: the Router cannot hold the remote scope before the reload that
    // re-selects it, so waiting for one here would leave the verifying surface
    // up forever. The same is true leaving one — the Router still holds the
    // remote scope until the reload hands the window back to its own home. The
    // verified destination is enough to reload in both directions.
    const remoteEntry = destination.scope.scopeId.startsWith('remote:') || active.scopeId.startsWith('remote:');
    // Identical source/target paths still require the target Router scope.
    if (!remoteEntry && (isCrossScopeNavigation(committedScope, destination.scope) ||
        (committedScope.serverHomeId !== undefined && committedScope.serverHomeId !== destination.scope.serverHomeId))) return;
    // The visit is written in the shape this window will hold *after* the
    // reload: a remote space's home is its own scope key, because a remote
    // Kiki is not a local home. Writing the source home here would leave the
    // next window comparing `main` against `remote:<id>` and refusing its own
    // entry.
    const remoteScopeIdentity = destination.scope.scopeId.startsWith('remote:')
      ? { ...destination.scope, homeId: destination.scope.scopeId }
      : destination.scope;
    recordNavigation({ location, scope: remoteScopeIdentity, action });
    markScopeReload(remoteScopeIdentity, destination.route, location.key);
    // A remote space is carried by this window's own home, so there is no local
    // home to switch: the reload re-selects it from the handoff instead.
    if (remoteEntry) window.location.reload();
    else if (host.switchSpace) {
      if (reloadDispatchedForRef.current === destination) return;
      reloadDispatchedForRef.current = destination;
      void Promise.resolve(host.switchSpace(destination.scope.homeId)).catch(() => {
        acceptedRef.current = null;
        inPlaceHandoffRef.current = false;
        reloadDispatchedForRef.current = null;
        failedBootKeyRef.current = locationKeyRef.current;
        connection.clearScopeReload?.();
        retryRef.current = () => {
          void requestScopeNavigation({ scope: destination.scope, route: destination.route }).catch(() => {});
        };
        setState({ phase: 'failed', target: destination, reason: 'offline' });
      });
    }
    else window.location.reload();
  }, [connection.needsScopeReload, connection.clearScopeReload, location, action, host, active]);
  useEffect(() => {
    if (safe) {
      // A reload request can render while Router is still on the safe source.
      // Keep its verified destination until the layout commit above consumes it.
      if (connection.needsScopeReload) return;
      acceptedRef.current = null;
      inPlaceHandoffRef.current = false;
      reloadDispatchedForRef.current = null;
      failedBootKeyRef.current = null;
      setState({ phase: 'idle' });
      return;
    }
    if (connection.needsScopeReload || acceptedRef.current !== null || failedBootKeyRef.current === location.key) return;
    const controller = new AbortController();
    bootAttemptRef.current = controller;
    const run = () => { void prepare(target, controller.signal, location).then((redirect) => {
      if (controller.signal.aborted) return;
      if (redirect === undefined) {
        verifiedBootRef.current = location.key;
        if (!connection.needsScopeReload) setState({ phase: 'idle' });
        return;
      }
      if (typeof redirect.target === 'number') { if (redirect.target !== 0) void rawNavigate(redirect.target); }
      else void rawNavigate(redirect.target, redirect.options);
    }).catch(() => {}); };
    retryRef.current = run;
    run();
    return () => { controller.abort(); bootAttemptRef.current = null; };
  }, [safe, location.key, connection.needsScopeReload, prepare]);

  useEffect(() => registerScopeNavigation(async (request) => {
    const scope = request.scope ?? { homeId: request.homeId ?? active.homeId, scopeId: request.scopeId ?? 'local' };
    if (!isCrossScopeNavigation(active, scope) && request.route === undefined &&
        (scope.serverHomeId === undefined || scope.serverHomeId === active.serverHomeId)) return;
    // Windows mode: a remote space gets its own window, served by this window's
    // own home. Nothing is prepared, staged or navigated here — the new window
    // resolves the connection itself, and a cancelled or failed launch leaves
    // this window's page, draft and visit exactly as they were.
    if (request.inPlace !== true && request.route === undefined && isDesktopHost(host) && scope.scopeId.startsWith('remote:') && host.openRemoteSpace !== undefined &&
        launchWindowMode(readDesktopPrefs().windowMode) === 'windows') {
      const launch = async (signal = new AbortController().signal) => { await openRemoteScopeWindow(host, scope, signal); };
      retryRef.current = () => { void Promise.resolve(guard.value.runAction?.(launch)).catch(() => {}); };
      await guard.value.runAction?.(launch);
      return;
    }
    const next = { scope, route: request.route ?? readHomeViewRoute(scope.homeId, scope.scopeId) ?? '/new' };
    const inPlace = request.inPlace === true;
    let initialToken = request.token;
    const execute = async (signal: AbortSignal) => {
      tokenRef.current ??= initialToken;
      initialToken = undefined;
      explicitRef.current = null;
      acceptedRef.current = null;
      verifiedSessionRef.current = undefined;
      const redirect = await prepare(next, signal, undefined, inPlace);
      signal.throwIfAborted();
      explicitRef.current = {
        target: acceptedRef.current ?? next,
        visitId: createVisitId(),
        redirect: redirect ?? undefined,
        verifiedSession: verifiedSessionRef.current,
      };
      verifiedSessionRef.current = undefined;
    };
    if (!inPlace) {
      retryRef.current = () => { void Promise.resolve(guard.value.runAction?.(execute, next.route)).catch(() => {}); };
    }
    if (inPlace || request.onCancel !== undefined) {
      let cancelled = false;
      await guard.value.runAction?.(execute, next.route, () => {
        cancelled = true;
        request.onCancel?.();
      });
      if (cancelled) throw new DOMException('Navigation cancelled.', 'AbortError');
    } else {
      await guard.value.runAction?.(execute, next.route);
    }
  }), [active, guard.value.runAction, guard.navigate, prepare]);
  const activeRef = useRef(active);
  activeRef.current = active;
  const safeRef = useRef(safe);
  safeRef.current = safe;
  const guardCancelRef = useRef(guard.cancel);
  guardCancelRef.current = guard.cancel;
  const currentRouteRef = useRef(`${location.pathname}${location.search}${location.hash}`);
  currentRouteRef.current = `${location.pathname}${location.search}${location.hash}`;
  useEffect(() => host.onNotificationClick?.((route, homeId, scope) => {
    bootAttemptRef.current?.abort();
    bootAttemptRef.current = null;
    const currentActive = activeRef.current;
    const desktopWindowsMode =
      isDesktopHost(host) && launchWindowMode(readDesktopPrefs().windowMode) === 'windows';
    const resolved = resolveNotificationNavigationTarget({
      active: currentActive,
      route,
      homeId,
      scope,
      desktopWindowsMode,
    });
    const sameVerifiedScope =
      !isCrossScopeNavigation(currentActive, resolved.scope) &&
      (resolved.scope.serverHomeId === undefined || resolved.scope.serverHomeId === currentActive.serverHomeId) &&
      (resolved.scope.connectionRef === undefined || resolved.scope.connectionRef === currentActive.connectionRef);
    const isPlainCurrentRoute =
      resolved.route === currentRouteRef.current &&
      !resolved.route.includes('?') &&
      !resolved.route.includes('#');
    if (
      sameVerifiedScope &&
      safeRef.current &&
      statePhaseRef.current === 'idle' &&
      isPlainCurrentRoute
    ) {
      guardCancelRef.current();
      return;
    }
    void requestScopeNavigation({ scope: resolved.scope, route: resolved.route }).catch(() => {});
  }), [host]);

  const cancel = useCallback((route?: string) => {
    bootAttemptRef.current?.abort();
    guard.cancel();
    clearSilentPendingIndicator();
    acceptedRef.current = null;
    inPlaceHandoffRef.current = false;
    reloadDispatchedForRef.current = null;
    failedBootKeyRef.current = null;
    explicitRef.current = null;
    tokenRef.current = undefined;
    retryRef.current = null;
    connection.clearScopeReload?.();
    setState({ phase: 'idle' });
    if (!safe) {
      void rawNavigate(route ?? '/new', { replace: true, state: { kikiNav: { scope: active } } });
    } else if (route !== undefined) void guard.navigate(route);
  }, [guard.cancel, guard.navigate, clearSilentPendingIndicator, safe, connection.clearScopeReload, active, rawNavigate]);
  const retry = useCallback((token?: string) => {
    tokenRef.current = token;
    if (retryRef.current !== null) retryRef.current();
    else {
      failedBootKeyRef.current = null;
      void Promise.resolve(guard.confirm()).catch(() => {});
    }
  }, [guard.confirm]);
  // A paired space's pairing record lives on this window's own home — the same
  // control connection the adapter lists it from — never on the paired space.
  const failedPairing = state.phase === 'failed' ? connectionIdOfSpaceKey(state.target.scope.scopeId) : null;
  const control = connection.localClient ?? (connection.connectionSource === 'remote' || connection.connectionSource === 'ssh' ? null : connection.client);
  const pairings = failedPairing === null ? undefined : control?.klient.rest?.connections;
  const remote: RemoteRecoveryActions | undefined = failedPairing === null || pairings === undefined ? undefined : {
    turnOn: async () => {
      await pairings.setEnabled(failedPairing, true);
      void queryClient?.invalidateQueries({ queryKey: remoteConnectionKeys.all });
      retry();
    },
    remove: async () => {
      await pairings.remove(failedPairing);
      void queryClient?.invalidateQueries({ queryKey: remoteConnectionKeys.all });
      cancel();
    },
    pairAgain: () => { cancel(PAIRING_SETTINGS_ROUTE); },
  };
  const { t } = useI18n();
  const here = activeSpace();
  const localSpaceLabel = here !== null && !here.homeId.startsWith('remote:')
    ? (here.name ?? t('sidebar.space.unnamed'))
    : t('st.spaces.main');
  const recoveryState: ScopeRestoreState = state.phase !== 'idle'
    ? state
    : !safe && !transitioningInPlace
      ? { phase: 'restoring', target }
      : state;
  const value = useMemo(
    () => ({ state: recoveryState, transitioningInPlace, retry, cancel }),
    [recoveryState, transitioningInPlace, retry, cancel],
  );
  return <ScopeRestoreContext.Provider value={value}>
    <DirtyGuardStateContext.Provider value={guard}>
      <DirtyGuardContext.Provider value={guard.value}>
        <div className="relative h-full">
          <div className="h-full" inert={recoveryState.phase !== 'idle'}>{safe || transitioningInPlace ? children : null}</div>
          {silentPendingVisible && recoveryState.phase === 'idle' ? (
            <div
              role="progressbar"
              aria-busy="true"
              data-nav-scope-pending
              className="pointer-events-none absolute inset-x-0 top-0 z-40 h-0.5 overflow-hidden bg-accent/15"
            >
              <div className="h-full w-1/3 animate-pulse bg-accent" />
            </div>
          ) : null}
          {recoveryState.phase !== 'idle' ? <div className="absolute inset-0 z-50 bg-canvas">
            <NavScopeRecovery state={recoveryState} retry={retry} cancel={cancel} remote={remote} exitSpaceName={localSpaceLabel} />
          </div> : null}
        </div>
      </DirtyGuardContext.Provider>
    </DirtyGuardStateContext.Provider>
  </ScopeRestoreContext.Provider>;
}
