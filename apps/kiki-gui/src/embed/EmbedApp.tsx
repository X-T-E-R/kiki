import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { createMemoryRouter, Navigate, Outlet, Route, RouterProvider, Routes, useParams } from 'react-router-dom';

import type { Session } from '@kiki/protocol';
import { ConversationShell } from '../components/ConversationShell';
import { DiscoveryProvider } from '../components/discovery';
import { NavHistoryBridge } from '../components/NavBackButton';
import { SessionRouteView } from '../components/SessionView';
import { SidebarContext } from '../components/sidebarContext';
import { SpaceViewState } from '../components/SpaceViewState';
import { Toasts } from '../components/Toasts';
import { useI18n } from '../i18n';
import { useConnection } from '../state/connection';
import { EmbedModeContext, type EmbedMode } from './embedContext';
import { createEmbedContextBridge, EmbedContextBridgeContext } from './embedContextBridge';
import {
  emitEmbedReady,
  parseEmbedInboundMessage,
  type EmbedTheme,
} from './protocol';

const noop = (): void => {};
const EMBED_SIDEBAR_CONTEXT = { sidebarOpen: false, toggleSidebar: noop, closeSidebar: noop };

const EmbedActiveSessionContext = createContext('');

export interface EmbedAppProps {
  readonly sessionId: string;
  readonly mode?: EmbedMode;
  readonly onThemeChange?: (theme: EmbedTheme) => void;
}

/**
 * The embedded conversation. A memory router keeps every in-view navigation
 * (an agent's page, a jump to a turn) inside this one session: the host's
 * address bar never changes, and a link out of the session lands on a quiet
 * page instead of another kiki surface.
 *
 * Supports same-origin `postMessage` orchestration from the host page:
 * - Child -> Parent: `{ type: 'kiki-embed:ready', sessionId }`
 * - Parent -> Child: `kiki-embed:theme`, `kiki-embed:session`, `kiki-embed:context`
 */
export function EmbedApp({ sessionId: initialSessionId, mode = 'chat', onThemeChange }: EmbedAppProps) {
  const [activeSessionId, setActiveSessionId] = useState(initialSessionId);
  const activeSessionRef = useRef(activeSessionId);
  activeSessionRef.current = activeSessionId;

  const onThemeChangeRef = useRef(onThemeChange);
  onThemeChangeRef.current = onThemeChange;

  const listenerBoundRef = useRef(false);
  const pendingReadyRef = useRef<string | null>(null);

  const [bridge] = useState(() =>
    createEmbedContextBridge(
      (mountedSessionId) => {
        if (mountedSessionId !== activeSessionRef.current) return;
        if (listenerBoundRef.current) {
          emitEmbedReady(mountedSessionId);
        } else {
          pendingReadyRef.current = mountedSessionId;
        }
      },
      initialSessionId,
    ),
  );

  const [router] = useState(() => createMemoryRouter(
    [{ path: '*', element: <EmbedRoutes /> }],
    { initialEntries: [initialSessionId === '' ? '/' : `/s/${encodeURIComponent(initialSessionId)}`] },
  ));

  useEffect(() => {
    const handleMessage = (event: MessageEvent<unknown>): void => {
      const origin = window.location.origin;
      if (origin === '' || origin === 'null' || event.origin !== origin) return;
      const message = parseEmbedInboundMessage(event.data);
      if (message === null) return;
      switch (message.type) {
        case 'kiki-embed:theme':
          onThemeChangeRef.current?.(message.theme);
          return;
        case 'kiki-embed:session': {
          const nextId = message.sessionId;
          if (nextId === activeSessionRef.current) {
            if (bridge.getMountedSessionId() === nextId) {
              emitEmbedReady(nextId);
            }
            return;
          }
          activeSessionRef.current = nextId;
          bridge.resetPendingForSession(nextId);
          setActiveSessionId(nextId);
          void router.navigate(`/s/${encodeURIComponent(nextId)}`, { replace: true });
          return;
        }
        case 'kiki-embed:context': {
          const target = typeof event.data === 'object' && event.data !== null && 'sessionId' in event.data
            ? event.data.sessionId : undefined;
          if (target === undefined || target === activeSessionRef.current) bridge.dispatch(message);
          return;
        }
      }
    };

    window.addEventListener('message', handleMessage);
    listenerBoundRef.current = true;

    const deferred = pendingReadyRef.current;
    pendingReadyRef.current = null;
    if (deferred !== null && deferred === activeSessionRef.current) {
      emitEmbedReady(deferred);
    } else if (activeSessionRef.current === '') {
      emitEmbedReady('');
    }

    return () => {
      listenerBoundRef.current = false;
      window.removeEventListener('message', handleMessage);
    };
  }, [bridge, router]);

  return (
    <EmbedModeContext.Provider value={mode}>
      <EmbedActiveSessionContext.Provider value={activeSessionId}>
        <EmbedContextBridgeContext.Provider value={bridge}>
          <RouterProvider router={router} />
        </EmbedContextBridgeContext.Provider>
      </EmbedActiveSessionContext.Provider>
    </EmbedModeContext.Provider>
  );
}

function EmbedRoutes() {
  const sessionId = useContext(EmbedActiveSessionContext);
  const mode = useContext(EmbedModeContext) ?? 'chat';
  const embedClassName = mode === 'studio'
    ? 'kiki-embed kiki-embed--studio flex h-full overflow-hidden bg-canvas'
    : 'kiki-embed kiki-embed--chat flex h-full overflow-hidden bg-canvas';

  return (
    <SidebarContext.Provider value={EMBED_SIDEBAR_CONTEXT}>
      <NavHistoryBridge>
        <div className={embedClassName} data-app-shell data-embed-mode={mode}>
          <div className="app-stage">
            <div className="app-sheet">
              <Routes>
                <Route element={<ConversationShell />}>
                  <Route path="/s/:id/*" element={<EmbedSession expected={sessionId} />} />
                </Route>
                <Route path="*" element={sessionId === '' ? <Elsewhere /> : <Navigate to={`/s/${encodeURIComponent(sessionId)}`} replace />} />
              </Routes>
            </div>
          </div>
          <Toasts />
        </div>
      </NavHistoryBridge>
    </SidebarContext.Provider>
  );
}

function EmbedSession({ expected }: { readonly expected: string }) {
  const { id } = useParams<{ id: string }>();
  const { client } = useConnection();
  const own = id !== undefined && id === expected;
  const record = useQuery({
    queryKey: ['embed-session', id],
    queryFn: ({ signal }) => client.getSession(id!, { signal }),
    enabled: own,
    refetchInterval: 15_000,
  });
  const sessions = useMemo<readonly Session[]>(() => (record.data === undefined ? [] : [record.data]), [record.data]);
  if (!own) return <Elsewhere />;
  return (
    <DiscoveryProvider activeSessionId={id} isSessionBusy={record.data?.busy} sessionReachable={record.data !== undefined}>
      <SpaceViewState>
        <SessionRouteView sessionId={id} onToggleSidebar={noop} sessions={sessions} />
      </SpaceViewState>
      <Outlet />
    </DiscoveryProvider>
  );
}

function Elsewhere() {
  const { locale } = useI18n();
  return (
    <div className="kiki-embed-empty">
      {locale === 'zh' ? '这里只显示这一条对话。' : 'Only this conversation is shown here.'}
    </div>
  );
}
