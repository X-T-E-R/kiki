import { useCallback, useContext, useEffect } from 'react';
import { QueryClient, QueryClientContext, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RequestGovernanceSnapshot } from '@kiki/protocol';
import { useConnection, useOptionalConnection } from '../state/connection';
import { useDeferCatalogQueries } from './bootHydrationGate';

const ACTIVE_POLL_MS = 1000;
const ACTIVE_BACKGROUND_WS_POLL_MS = 5_000;
const IDLE_BACKGROUND_POLL_MS = 30_000;

export interface SessionGovernanceQueuedInfo {
  readonly waitedMs: number;
  readonly modelId?: string;
  readonly blockingRules?: readonly string[];
}

/**
 * The shared governance snapshot. `enabled` lets a consumer mount the poll
 * only while its indicator can be visible (e.g. the composer only while the
 * session works); `background` (used by the sidebar badge) polls every 1s
 * while requests are active or queued and backs off to a quiet 30s heartbeat
 * when idle over an open socket, waking on `session.workChanged` (bursts
 * coalesce to at most one refresh per active poll interval).
 */
export function useRequestGovernance(options?: {
  readonly enabled?: boolean;
  readonly background?: boolean;
}) {
  const { client, klient, scopeId, wsStatus } = useConnection();
  const queryClient = useQueryClient();
  const deferCatalog = useDeferCatalogQueries();
  const available = typeof client.getRequestGovernance === 'function';
  const background = options?.background === true;
  const enabled = available && (options?.enabled ?? true) && !(background && deferCatalog);
  const query = useQuery({
    queryKey: ['request-governance', scopeId],
    queryFn: () => client.getRequestGovernance(),
    staleTime: background ? 2_000 : 0,
    refetchInterval: (q) => {
      if (!background) return ACTIVE_POLL_MS;
      const data = q.state.data;
      if (data !== undefined && (data.active > 0 || data.queued > 0)) {
        return wsStatus === 'open' ? ACTIVE_BACKGROUND_WS_POLL_MS : ACTIVE_POLL_MS;
      }
      return wsStatus === 'open' ? IDLE_BACKGROUND_POLL_MS : ACTIVE_POLL_MS;
    },
    retry: false,
    enabled,
  });
  useEffect(() => {
    const events = klient?.events;
    if (!enabled || !background || wsStatus !== 'open' || events === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    const invalidate = () => { void queryClient.invalidateQueries({ queryKey: ['request-governance', scopeId] }); };
    const settle = () => {
      if (!pending) {
        timer = undefined;
        return;
      }
      pending = false;
      invalidate();
      timer = setTimeout(settle, ACTIVE_POLL_MS);
    };
    const sub = events.on('session.workChanged', () => {
      if (timer !== undefined) {
        pending = true;
        return;
      }
      invalidate();
      timer = setTimeout(settle, ACTIVE_POLL_MS);
    });
    return () => {
      sub.dispose();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, background, klient, queryClient, scopeId, wsStatus]);
  return { snapshot: query.data, stale: query.isError || wsStatus !== 'open', loading: available && query.isPending };
}

const FALLBACK_QUERY_CLIENT = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

/**
 * Leaf-scoped governance wait projection for `<ComposerWorkingLine />`.
 * Subscribes with a narrow `select` so 1s active polling never re-renders
 * enclosing `SessionView` or `<Composer />` trees while streaming.
 */
export function useSessionGovernanceQueue(
  sessionId: string | undefined,
  options?: { readonly enabled?: boolean; readonly agentId?: string },
): SessionGovernanceQueuedInfo | undefined {
  const connection = useOptionalConnection();
  const existingQueryClient = useContext(QueryClientContext);
  const client = connection?.client;
  const scopeId = connection?.scopeId ?? 'disconnected';
  const available = typeof client?.getRequestGovernance === 'function';
  const enabled = existingQueryClient !== undefined && available && sessionId !== undefined && (options?.enabled ?? true);
  const agentId = options?.agentId;
  const select = useCallback(
    (snapshot: RequestGovernanceSnapshot): SessionGovernanceQueuedInfo | undefined => {
      if (sessionId === undefined) return undefined;
      return sessionGovernanceQueue(snapshot.waiting, sessionId, agentId);
    },
    [sessionId, agentId],
  );
  const query = useQuery(
    {
      queryKey: ['request-governance', scopeId],
      queryFn: () => client!.getRequestGovernance(),
      staleTime: 2_000,
      refetchInterval: ACTIVE_POLL_MS,
      retry: false,
      enabled,
      select,
    },
    existingQueryClient ?? FALLBACK_QUERY_CLIENT,
  );
  return enabled ? query.data : undefined;
}

export function sessionGovernanceQueue(
  waitingRequests: RequestGovernanceSnapshot['waiting'], sessionId: string, agentId?: string,
): SessionGovernanceQueuedInfo | undefined {
  const waiting = waitingRequests?.filter((row) => row.sessionId === sessionId &&
    (agentId === undefined || agentId === 'main' || row.agentId === agentId));
  if (waiting === undefined || waiting.length === 0) return undefined;
  const longest = waiting.reduce((max, cur) => (cur.waitedMs > max.waitedMs ? cur : max), waiting[0]!);
  return {
    waitedMs: longest.waitedMs,
    modelId: longest.modelId,
    blockingRules: longest.blockingRules,
  };
}
