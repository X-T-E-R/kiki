import type { Klient } from '@kiki/klient';
import type { QueryClient, Query } from '@tanstack/react-query';

type UsageSource = { readonly sessionId?: string; readonly agentId?: string };
type PanelUsageSession = { revision?: number; byAgent: Map<string, number>; listeners: Set<() => void> };
const MAX_IDLE_USAGE_SESSIONS = 64;
const MAX_PANEL_USAGE_AGENTS = 256;
const panelUsageByClient = new WeakMap<Pick<Klient, 'events'>, {
  attached: boolean;
  sequence: number;
  sessions: Map<string, PanelUsageSession>;
}>();

function panelUsageFor(klient: Pick<Klient, 'events'>) {
  let usage = panelUsageByClient.get(klient);
  if (usage === undefined) panelUsageByClient.set(klient, usage = { attached: false, sequence: 0, sessions: new Map() });
  return usage;
}

function pruneIdleUsageSessions(sessions: Map<string, PanelUsageSession>): void {
  if (sessions.size <= MAX_IDLE_USAGE_SESSIONS) return;
  for (const [id, entry] of sessions) {
    if (entry.listeners.size > 0) continue;
    sessions.delete(id);
    if (sessions.size <= MAX_IDLE_USAGE_SESSIONS) break;
  }
}

export function observePanelUsage(klient: Pick<Klient, 'events'>, sessionId: string, listener: () => void): () => void {
  const { sessions } = panelUsageFor(klient);
  let session = sessions.get(sessionId);
  if (session === undefined) {
    pruneIdleUsageSessions(sessions);
    sessions.set(sessionId, session = { byAgent: new Map(), listeners: new Set() });
  } else {
    sessions.delete(sessionId);
    sessions.set(sessionId, session);
  }
  session.listeners.add(listener);
  return () => {
    session.listeners.delete(listener);
    if (session.listeners.size === 0) pruneIdleUsageSessions(sessions);
  };
}

export function panelUsageRevision(klient: Pick<Klient, 'events'>, sessionId: string, agentId: string): number | undefined {
  const session = panelUsageByClient.get(klient)?.sessions.get(sessionId);
  return session?.byAgent.get(agentId) ?? session?.revision;
}

function advanceSessionUsage(session: PanelUsageSession, revision: number, agentId?: string): void {
  if (agentId === undefined) {
    session.revision = revision;
    session.byAgent.clear();
  } else {
    if (session.byAgent.has(agentId)) session.byAgent.delete(agentId);
    else if (session.byAgent.size >= MAX_PANEL_USAGE_AGENTS) {
      const oldest = session.byAgent.keys().next().value;
      if (oldest !== undefined) session.byAgent.delete(oldest);
    }
    session.byAgent.set(agentId, revision);
  }
  for (const listener of session.listeners) listener();
}

const USAGE_SUMMARY_COALESCE_MS = 600;

function isUsageSummaryKey(key: unknown): boolean {
  return key === 'usage-v2' || key === 'usage-v2-strip' || key === 'usage-v2-strip-session';
}

function isScopedUsageRead(query: Query, source: UsageSource | undefined): boolean {
  const [key, scope] = query.queryKey;
  if (key === 'sessions') return source === undefined;
  if (key === 'session') return source?.sessionId === undefined || scope === source.sessionId;
  if (key !== 'agentCapabilities' || query.queryKey.at(-1) === 'catalog') return false;
  if (source === undefined) return true;
  const { sessionId, agentId } = source;
  return sessionId !== undefined && typeof scope === 'object' && scope !== null && 'session_id' in scope && scope.session_id === sessionId &&
    (agentId === undefined || 'agent_id' in scope && scope.agent_id === agentId);
}

export function subscribeUsageFreshness(
  klient: Pick<Klient, 'events'>,
  queries: QueryClient,
  options?: { readonly summaryCoalesceMs?: number },
): () => void {
  const summaryCoalesceMs = options?.summaryCoalesceMs ?? USAGE_SUMMARY_COALESCE_MS;
  let active = true;
  let refreshingScoped = false;
  let refreshingSummary = false;
  let summaryDirty = false;
  let lastSummaryFlushAt = -Infinity;
  let summaryTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingScoped = new Map<string | undefined, UsageSource | undefined>();

  const drainScoped = async () => {
    refreshingScoped = true;
    try {
      while (pendingScoped.size > 0) {
        if (!active) return;
        const sources = [...pendingScoped.values()];
        pendingScoped.clear();
        const filters = { predicate: (query: Query) => sources.some((source) => isScopedUsageRead(query, source)) };
        await queries.cancelQueries(filters);
        if (active) await queries.invalidateQueries(filters, { cancelRefetch: false });
      }
    } finally { refreshingScoped = false; }
  };

  const drainSummary = async () => {
    if (!active || refreshingSummary || !summaryDirty) return;
    refreshingSummary = true;
    try {
      while (summaryDirty) {
        if (!active) return;
        summaryDirty = false;
        const filters = { predicate: (query: Query) => isUsageSummaryKey(query.queryKey[0]) };
        await queries.cancelQueries(filters);
        if (active) await queries.invalidateQueries(filters, { cancelRefetch: false });
        lastSummaryFlushAt = Date.now();
        if (summaryDirty && summaryCoalesceMs > 0) {
          break;
        }
      }
    } finally {
      refreshingSummary = false;
      if (active && summaryDirty) {
        scheduleSummary(false);
      }
    }
  };

  const scheduleSummary = (immediate: boolean) => {
    summaryDirty = true;
    if (immediate) {
      if (summaryTimer !== undefined) {
        clearTimeout(summaryTimer);
        summaryTimer = undefined;
      }
      if (!refreshingSummary) void drainSummary().catch(() => {});
      return;
    }
    if (refreshingSummary || summaryTimer !== undefined) return;
    const elapsed = Date.now() - lastSummaryFlushAt;
    if (summaryCoalesceMs <= 0 || elapsed >= summaryCoalesceMs) {
      void drainSummary().catch(() => {});
      return;
    }
    summaryTimer = setTimeout(() => {
      summaryTimer = undefined;
      if (active && !refreshingSummary && summaryDirty) {
        void drainSummary().catch(() => {});
      }
    }, Math.max(0, summaryCoalesceMs - elapsed));
  };

  const refresh = (source?: UsageSource) => {
    pendingScoped.set(JSON.stringify(source), source);
    if (!refreshingScoped) void drainScoped().catch(() => {});
    scheduleSummary(source === undefined);
  };
  const usage = panelUsageFor(klient);
  const subscription = klient.events.on('usage.settled', (source) => {
    if (!active) return;
    const session = source.sessionId === undefined ? undefined : usage.sessions.get(source.sessionId);
    if (session !== undefined) advanceSessionUsage(session, ++usage.sequence, source.agentId);
    refresh(source);
  });
  void subscription.ready.then(() => {
    if (!active) return;
    if (usage.attached) for (const session of usage.sessions.values()) advanceSessionUsage(session, ++usage.sequence);
    usage.attached = true;
    refresh();
  }).catch(() => {});
  return () => {
    active = false;
    if (summaryTimer !== undefined) {
      clearTimeout(summaryTimer);
      summaryTimer = undefined;
    }
    subscription.dispose();
  };
}
