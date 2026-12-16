/**
 * Thread-reference directory: resolves a linked session id to the record and
 * workspace label the GUI already holds. Reads every cached session list (the
 * sidebar's pages, temporary conversations) and the metadata-only workspace
 * catalog from the query cache, and fetches a record once for an id none of
 * them carries (an archived thread, another workspace outside the current filter).
 *
 * The fetch is opt-in (`fetchSession`): the composer and injected-source
 * labels share metadata-only lookups within the connection's query cache.
 * A source with a known host is resolved only after that host matches the
 * connection. Without a query client, chips fall back to the short id.
 */

import { useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { QueryClientContext, type QueryClient, type QueryKey } from '@tanstack/react-query';

import type { Session, SidebarRow, Workspace } from '@kiki/protocol';

import { threadRefInfoOf, type ConversationRefMatch, type ThreadRefInfo } from '@kiki/session-core/composer';
import { sidebarRowToSession } from '@kiki/session-core/sessions';

import { useOptionalConnection } from '../state/connection';
import { useOptionalPlaceClientPool } from '../state/placeClients';
import {
  findCachedRemoteSessionAcrossConnections,
  readCachedLocalSpaceNames,
  readRemoteSessionFromCaches,
  remoteThreadRefQueryKey,
  resolveRemoteSpaceMeta,
} from './threadRefLookup';

/** The workspace label a chip and the context block show. Only `name` is read,
 * so the metadata-only catalog entry (`WorkspaceCatalogEntry`, no
 * `session_count` / `isGit`) serves it exactly like the full wire `Workspace`. */
type ThreadRefWorkspace = Pick<Workspace, 'name'>;

/** The catalog row as the cache holds it: the lookup id plus that label. */
type CachedWorkspaceLabel = Pick<Workspace, 'id' | 'name'>;

export type ThreadRefTargetHint = Pick<ConversationRefMatch, 'connectionId' | 'localHomeId'>;

export interface ThreadRefEntry {
  readonly session: Session | undefined;
  readonly workspace: ThreadRefWorkspace | undefined;
  readonly spaceLabel?: string;
  readonly hostId?: string;
  readonly connectionId?: string;
  readonly bridgeId?: string;
  readonly localHomeId?: string;
  readonly isRemote?: boolean;
}

export interface ThreadRefDirectory {
  readonly hostId?: string;
  readonly lookup: (sessionId: string, ref?: ThreadRefTargetHint) => ThreadRefEntry;
  readonly info: (sessionId: string, ref?: ThreadRefTargetHint) => ThreadRefInfo;
}

function isSessionLike(value: unknown): value is Session | SidebarRow {
  return typeof value === 'object' && value !== null
    && typeof (value as Session).id === 'string'
    && typeof (value as Session).workspace_id === 'string'
    && typeof (value as Session).updated_at === 'string';
}

function toCachedSession(value: Session | SidebarRow): Session {
  if (typeof (value as Partial<Session>).metadata === 'object' && (value as Partial<Session>).metadata !== null) {
    return value as Session;
  }
  return sidebarRowToSession(value as SidebarRow);
}

function hasSessionCwd(session: Session): boolean {
  const cwd = session.worktree?.source_root ?? session.metadata?.cwd;
  return typeof cwd === 'string' && cwd.trim() !== '';
}

/** Session records inside one cached list payload (infinite pages, `{ items }`, or `{ units }`). */
export function cachedSessionsFromQueryData(data: unknown): Session[] {
  if (typeof data !== 'object' || data === null) return [];
  const out: Session[] = [];
  const items = (data as { items?: unknown }).items;
  if (Array.isArray(items)) {
    for (const item of items) {
      if (isSessionLike(item)) out.push(toCachedSession(item));
    }
  }
  const units = (data as { units?: unknown }).units;
  if (Array.isArray(units)) {
    for (const unit of units) {
      if (typeof unit !== 'object' || unit === null) continue;
      const rec = unit as { kind?: unknown; row?: unknown; members?: unknown };
      if (rec.kind === 'session' && isSessionLike(rec.row)) out.push(toCachedSession(rec.row));
      else if (rec.kind === 'group' && Array.isArray(rec.members)) {
        for (const m of rec.members) {
          if (isSessionLike(m)) out.push(toCachedSession(m));
        }
      }
    }
  }
  const pages = (data as { pages?: unknown }).pages;
  if (Array.isArray(pages)) {
    for (const page of pages) out.push(...cachedSessionsFromQueryData(page));
  }
  return out;
}

function snapshotOf(client: QueryClient | undefined): { sessions: Map<string, Session>; workspaces: Map<string, ThreadRefWorkspace> } {
  const sessions = new Map<string, Session>();
  const workspaces = new Map<string, ThreadRefWorkspace>();
  if (client === undefined) return { sessions, workspaces };
  for (const [, data] of client.getQueriesData({ queryKey: ['sessions'] })) {
    for (const session of cachedSessionsFromQueryData(data)) {
      const existing = sessions.get(session.id);
      if (existing === undefined || (!hasSessionCwd(existing) && hasSessionCwd(session))) {
        sessions.set(session.id, session);
      }
    }
  }
  for (const [, data] of client.getQueriesData({ queryKey: ['thread-ref'] })) {
    if (isSessionLike(data)) {
      const full = toCachedSession(data);
      const existing = sessions.get(full.id);
      if (existing === undefined || hasSessionCwd(full) || !hasSessionCwd(existing)) {
        sessions.set(full.id, full);
      }
    }
  }
  // App's metadata-only directory: the same key every picker reads, so a
  // rename invalidation reaches these labels with no second workspace listing.
  const listed = client.getQueryData<{ items?: readonly CachedWorkspaceLabel[] }>(['workspaces', 'catalog']);
  for (const workspace of listed?.items ?? []) workspaces.set(workspace.id, workspace);
  return { sessions, workspaces };
}

const noopSubscribe = () => () => {};

function isThreadRefQuery(key: QueryKey): boolean {
  return key[0] === 'sessions' || key[0] === 'thread-ref'
    || (key.length === 2 && key[0] === 'workspaces' && key[1] === 'catalog')
    || (key.length === 1 && key[0] === 'thread-host-id')
    || (key[0] === 'remote-connections' && key[1] === 'list')
    || (key[0] === 'thread-bridges' && key[1] === 'status')
    || (key[0] === 'spaces' && key[1] === 'list');
}

interface SharedThreadCacheStore {
  version: number;
  snapshot: { sessions: Map<string, Session>; workspaces: Map<string, ThreadRefWorkspace> } | undefined;
  readonly seenCounts: WeakMap<object, number>;
  readonly listeners: Set<() => void>;
  unsubscribe?: () => void;
}

const sharedThreadStores = new WeakMap<QueryClient, SharedThreadCacheStore>();

function sharedThreadStoreFor(client: QueryClient): SharedThreadCacheStore {
  let store = sharedThreadStores.get(client);
  if (store === undefined) {
    store = { version: 0, snapshot: undefined, seenCounts: new WeakMap(), listeners: new Set() };
    sharedThreadStores.set(client, store);
  }
  return store;
}

function subscribeSharedThreadStore(client: QueryClient | undefined, listener: () => void): () => void {
  if (client === undefined) return noopSubscribe();
  const store = sharedThreadStoreFor(client);
  store.listeners.add(listener);
  if (store.unsubscribe === undefined) {
    store.snapshot = undefined;
    for (const query of client.getQueryCache().getAll()) {
      if (isThreadRefQuery(query.queryKey)) {
        store.seenCounts.set(query, query.state.dataUpdateCount);
      }
    }
    store.unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'added' && event.type !== 'updated' && event.type !== 'removed') return;
      if (!isThreadRefQuery(event.query.queryKey)) return;
      if (event.type === 'added') {
        store.seenCounts.set(event.query, event.query.state.dataUpdateCount);
        if (event.query.state.data === undefined) return;
      } else if (event.type === 'updated') {
        const count = event.query.state.dataUpdateCount;
        const previous = store.seenCounts.get(event.query);
        if (previous === count || (previous === undefined && count === 0 && event.query.state.data === undefined)) return;
        store.seenCounts.set(event.query, count);
      } else {
        store.seenCounts.delete(event.query);
      }
      store.version += 1;
      store.snapshot = undefined;
      for (const fn of store.listeners) fn();
    });
  }
  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size === 0 && store.unsubscribe !== undefined) {
      store.unsubscribe();
      store.unsubscribe = undefined;
      store.snapshot = undefined;
    }
  };
}

function readSharedThreadSnapshot(client: QueryClient | undefined): { sessions: Map<string, Session>; workspaces: Map<string, ThreadRefWorkspace> } {
  if (client === undefined) return EMPTY_THREAD_SNAPSHOT;
  const store = sharedThreadStoreFor(client);
  if (store.unsubscribe === undefined) {
    return snapshotOf(client);
  }
  if (store.snapshot === undefined) store.snapshot = snapshotOf(client);
  return store.snapshot;
}

const EMPTY_THREAD_SNAPSHOT = { sessions: new Map<string, Session>(), workspaces: new Map<string, ThreadRefWorkspace>() };

const THREAD_REF_PREFETCH_CONCURRENCY = 2;

interface ThreadRefPrefetchQueue {
  active: number;
  readonly queued: Set<string>;
  readonly tasks: Map<string, () => Promise<void>>;
}

const prefetchQueues = new WeakMap<QueryClient, ThreadRefPrefetchQueue>();

function enqueueThreadRefPrefetch(
  client: QueryClient,
  sessionId: string,
  fetchSession: (id: string) => Promise<Session>,
): void {
  if (client.getQueryState(['thread-ref', sessionId]) !== undefined) return;
  let state = prefetchQueues.get(client);
  if (state === undefined) {
    state = { active: 0, queued: new Set(), tasks: new Map() };
    prefetchQueues.set(client, state);
  }
  if (state.queued.has(sessionId) || state.tasks.has(sessionId)) return;
  const queue = state;
  const pump = () => {
    while (queue.active < THREAD_REF_PREFETCH_CONCURRENCY && queue.queued.size > 0) {
      const nextId = queue.queued.values().next().value;
      if (nextId === undefined) break;
      queue.queued.delete(nextId);
      const run = queue.tasks.get(nextId);
      queue.tasks.delete(nextId);
      if (run === undefined) continue;
      if (client.getQueryState(['thread-ref', nextId]) !== undefined) continue;
      queue.active += 1;
      void run().finally(() => {
        queue.active -= 1;
        pump();
      });
    }
  };
  queue.queued.add(sessionId);
  queue.tasks.set(sessionId, () =>
    client.prefetchQuery({
      queryKey: ['thread-ref', sessionId],
      queryFn: () => fetchSession(sessionId),
      staleTime: 60_000,
      retry: false,
    }),
  );
  pump();
}

/**
 * The directory for the linked ids in view. `ids` drives the one-shot fetch
 * for records no cached list carries; lookups for other ids still read the cache.
 */
export function useThreadRefDirectory(
  ids: readonly string[] = [],
  fetchSession?: (sessionId: string) => Promise<Session>,
  fetchHostId?: () => Promise<string>,
  sourceHostId?: string,
  options?: {
    readonly requireCwd?: boolean;
    readonly refs?: readonly Pick<ConversationRefMatch, 'id' | 'connectionId' | 'localHomeId'>[];
    readonly sourceWorkspaceId?: string;
    readonly sourceSessionId?: string;
  },
): ThreadRefDirectory {
  const requireCwd = options?.requireCwd !== false;
  const refs = options?.refs;
  const sourceWorkspaceId = options?.sourceWorkspaceId;
  const sourceSessionId = options?.sourceSessionId;
  const client = useContext(QueryClientContext);
  const connection = useOptionalConnection();
  const placePool = useOptionalPlaceClientPool();
  const currentConnectionId = connection?.connectionId ?? undefined;
  const currentSpaceKey = connection?.spaceKey ?? 'main';
  const active = ids.length > 0 || (refs !== undefined && refs.length > 0);
  const subscribe = useCallback(
    (listener: () => void) => (active ? subscribeSharedThreadStore(client, listener) : noopSubscribe()),
    [active, client],
  );
  const getVersion = useCallback(
    () => (!active || client === undefined ? 0 : sharedThreadStoreFor(client).version),
    [active, client],
  );
  const version = useSyncExternalStore(subscribe, getVersion, () => 0);
  const snapshot = useMemo(() => {
    void version;
    return active ? readSharedThreadSnapshot(client) : EMPTY_THREAD_SNAPSHOT;
  }, [active, client, version]);
  const knownHostId = client?.getQueryData<string>(['thread-host-id']);
  const sourceMatches = sourceHostId === undefined || sourceHostId === knownHostId;
  const remoteRefTargets = useMemo(() => {
    if (refs === undefined || refs.length === 0) return [];
    const seen = new Set<string>();
    const out: { readonly connectionId: string; readonly sessionId: string }[] = [];
    for (const ref of refs) {
      if (ref.connectionId === undefined || ref.connectionId === '' || ref.connectionId === currentConnectionId) continue;
      const key = `${ref.connectionId}:${ref.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ connectionId: ref.connectionId, sessionId: ref.id });
    }
    return out;
  }, [refs, currentConnectionId]);
  const remoteSessionIdSet = useMemo(
    () => new Set(remoteRefTargets.map((item) => item.sessionId)),
    [remoteRefTargets],
  );
  const missing = useMemo(
    () => [...new Set(ids)].filter((id) => {
      if (remoteSessionIdSet.has(id)) return false;
      const entry = snapshot.sessions.get(id);
      return entry === undefined || (requireCwd && !hasSessionCwd(entry));
    }),
    [ids, remoteSessionIdSet, requireCwd, snapshot],
  );
  useEffect(() => {
    if (client === undefined || fetchSession === undefined || !sourceMatches) return;
    for (const id of missing) {
      // One attempt per id: a failed lookup (deleted, other host) stays a
      // short-id chip rather than retrying on every render.
      enqueueThreadRefPrefetch(client, id, fetchSession);
    }
  }, [client, fetchSession, missing, sourceMatches]);
  useEffect(() => {
    if (client === undefined || placePool === null || remoteRefTargets.length === 0) return;
    for (const target of remoteRefTargets) {
      const key = remoteThreadRefQueryKey(target.connectionId, target.sessionId);
      if (client.getQueryState(key) !== undefined) continue;
      const cached = readRemoteSessionFromCaches(client, placePool, target.connectionId, target.sessionId, cachedSessionsFromQueryData);
      if (cached.session !== undefined && (!requireCwd || hasSessionCwd(cached.session))) continue;
      const remoteClient = placePool.getOrCreateClient(target.connectionId);
      if (remoteClient === null) continue;
      void client.prefetchQuery({
        queryKey: key,
        queryFn: () => remoteClient.getSession(target.sessionId),
        staleTime: 60_000,
        retry: false,
      });
    }
  }, [client, placePool, remoteRefTargets, requireCwd]);
  const hasRefs = ids.length > 0;
  useEffect(() => {
    if (client === undefined || fetchHostId === undefined || !hasRefs) return;
    void client.prefetchQuery({ queryKey: ['thread-host-id'], queryFn: fetchHostId, staleTime: Infinity, retry: false });
  }, [client, fetchHostId, hasRefs]);
  return useMemo(() => {
    void version;
    const localSpaceNames = readCachedLocalSpaceNames(client);
    const lookup = (sessionId: string, ref?: ThreadRefTargetHint): ThreadRefEntry => {
      if (ref?.connectionId !== undefined && ref.connectionId !== '' && ref.connectionId !== currentConnectionId) {
        const cached = readRemoteSessionFromCaches(client, placePool, ref.connectionId, sessionId, cachedSessionsFromQueryData);
        const meta = resolveRemoteSpaceMeta(client, ref.connectionId, {
          sourceWorkspaceId,
          sourceSessionId,
          targetWorkspaceId: cached.session?.workspace_id,
          targetSessionId: sessionId,
        });
        return {
          session: cached.session,
          workspace: cached.workspace,
          spaceLabel: meta?.label,
          hostId: meta?.hostId,
          connectionId: ref.connectionId,
          bridgeId: meta?.bridgeId,
          isRemote: true,
        };
      }
      if (ref?.localHomeId !== undefined && ref.localHomeId !== '' && ref.localHomeId !== currentSpaceKey) {
        return {
          session: undefined,
          workspace: undefined,
          spaceLabel: localSpaceNames.get(ref.localHomeId) ?? ref.localHomeId,
          localHomeId: ref.localHomeId,
          isRemote: false,
        };
      }
      const currentSnapshot = active ? snapshot : readSharedThreadSnapshot(client);
      const localSession = currentSnapshot.sessions.get(sessionId);
      if (localSession !== undefined) {
        return {
          session: localSession,
          workspace: currentSnapshot.workspaces.get(localSession.workspace_id),
          hostId: knownHostId,
          isRemote: false,
        };
      }
      const remoteMatch = findCachedRemoteSessionAcrossConnections(client, placePool, sessionId, cachedSessionsFromQueryData, {
        sourceWorkspaceId,
        sourceSessionId,
      });
      if (remoteMatch !== undefined) {
        return {
          session: remoteMatch.session,
          workspace: remoteMatch.workspace,
          spaceLabel: remoteMatch.meta.label,
          hostId: remoteMatch.meta.hostId,
          connectionId: remoteMatch.meta.connectionId,
          bridgeId: remoteMatch.meta.bridgeId,
          isRemote: true,
        };
      }
      return { session: undefined, workspace: undefined };
    };
    return {
      hostId: knownHostId,
      lookup,
      info: (sessionId, ref) => {
        const entry = lookup(sessionId, ref);
        const confirmedHostId = entry.isRemote
          ? entry.hostId
          : entry.localHomeId !== undefined
            ? undefined
            : entry.session !== undefined
              ? (knownHostId ?? 'local')
              : undefined;
        return threadRefInfoOf(sessionId, entry.session, entry.workspace, confirmedHostId, {
          space: entry.spaceLabel,
          connectionId: entry.connectionId ?? (ref?.connectionId !== currentConnectionId ? ref?.connectionId : undefined),
          bridgeId: entry.bridgeId,
          localHomeId: entry.localHomeId ?? (ref?.localHomeId !== currentSpaceKey ? ref?.localHomeId : undefined),
        });
      },
    };
  }, [active, client, placePool, snapshot, knownHostId, currentConnectionId, currentSpaceKey, sourceWorkspaceId, sourceSessionId, version]);
}
