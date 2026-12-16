/**
 * Room-reference directory: resolves a linked room id to the record the GUI
 * already holds. Reads the same cached room list the room surfaces use, and
 * fetches a room once for an id the cache does not carry.
 *
 * A room the client cannot resolve is not an error and never blocks sending:
 * the chip falls back to the raw id, exactly as a thread chip falls back to a
 * short id. Nothing here posts, joins, or wakes anything.
 */

import { useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { QueryClientContext, type QueryClient } from '@tanstack/react-query';

import type { ConversationRefMatch } from '@kiki/session-core/composer';

import { useOptionalConnection } from '../state/connection';
import { useOptionalPlaceClientPool } from '../state/placeClients';
import { createBotRoomApi, ROOMS_QUERY_KEY, roomQueryKey } from './botRooms';
import type { KikiClient } from './client';
import { readCachedLocalSpaceNames, resolveRemoteSpaceMeta } from './threadRefLookup';

export type RoomRefTargetHint = Pick<ConversationRefMatch, 'connectionId' | 'localHomeId'>;

export interface RoomRefDirectoryEntry {
  readonly name: string | undefined;
  /** False once the list loaded and carried no such room (deleted, or not a member). */
  readonly exists: boolean;
  readonly memberCount: number | undefined;
  readonly spaceLabel?: string;
  readonly hostId?: string;
  readonly connectionId?: string;
  readonly localHomeId?: string;
  readonly isRemote?: boolean;
}

export interface RoomRefDirectory {
  readonly lookup: (roomId: string, ref?: RoomRefTargetHint) => RoomRefDirectoryEntry;
}

const unknownEntry: RoomRefDirectoryEntry = { name: undefined, exists: false, memberCount: undefined };

const noopSubscribe = () => () => {};

/**
 * Rooms inside one cached list payload. Two shapes reach this cache: the room
 * summaries the sidebar reads (`GET /rooms/items`, which carry `title` and a
 * `memberCount`) and the full room documents (`GET /rooms`, which carry `name`
 * and a `members` array). Both are read by the fields they actually use, so a
 * surface that cached one still names a room seeded by the other.
 */
function roomEntryFromRecord(item: unknown): { id: string; name: string; members: number | undefined } | undefined {
  if (typeof item !== 'object' || item === null) return undefined;
  const room = item as { id?: unknown; name?: unknown; title?: unknown; members?: unknown; memberCount?: unknown };
  if (typeof room.id !== 'string') return undefined;
  const name = typeof room.name === 'string' ? room.name : typeof room.title === 'string' ? room.title : room.id;
  const members = Array.isArray(room.members) ? room.members.length
    : typeof room.memberCount === 'number' ? room.memberCount : undefined;
  return { id: room.id, name, members };
}

function roomsIn(data: unknown): { id: string; name: string; members: number | undefined }[] {
  if (Array.isArray(data)) {
    return data.flatMap((item) => {
      const entry = roomEntryFromRecord(item);
      return entry === undefined ? [] : [entry];
    });
  }
  if (typeof data !== 'object' || data === null) return [];
  const items = (data as { items?: unknown }).items;
  if (Array.isArray(items)) return roomsIn(items);
  const single = roomEntryFromRecord(data);
  return single === undefined ? [] : [single];
}

function remoteRoomRefQueryKey(connectionId: string, roomId: string) {
  return ['room-ref', 'remote', connectionId, roomId] as const;
}

function isRoomQueryKey(queryKey: readonly unknown[]): boolean {
  if (queryKey[0] === ROOMS_QUERY_KEY[0]) return queryKey.length <= 2;
  if (queryKey[0] === 'space' && queryKey[2] === ROOMS_QUERY_KEY[0]) return queryKey.length <= 4;
  return false;
}

function isRoomDirectoryStoreKey(queryKey: readonly unknown[]): boolean {
  return (
    isRoomQueryKey(queryKey) ||
    (queryKey[0] === 'room-ref' && queryKey[1] === 'remote') ||
    (queryKey[0] === 'remote-connections' && queryKey[1] === 'list') ||
    (queryKey[0] === 'spaces' && queryKey[1] === 'list')
  );
}

function isSingleRoomQueryKey(queryKey: readonly unknown[]): boolean {
  if (queryKey[0] === ROOMS_QUERY_KEY[0]) {
    return queryKey.length === 2 && queryKey[1] !== 'items' && queryKey[1] !== 'documents';
  }
  if (queryKey[0] === 'space' && queryKey[2] === ROOMS_QUERY_KEY[0]) {
    return queryKey.length === 4 && queryKey[3] !== 'items' && queryKey[3] !== 'documents';
  }
  return false;
}

function snapshotOf(client: QueryClient | undefined): Map<string, { name: string; members: number | undefined }> {
  const rooms = new Map<string, { name: string; members: number | undefined }>();
  if (client === undefined) return rooms;
  const matched = client.getQueriesData({ predicate: (query) => isRoomQueryKey(query.queryKey) });
  // Read single-room records first so point fetches (`roomQueryKey(id)`) win over stale list summaries.
  for (const [queryKey, data] of matched) {
    if (!isSingleRoomQueryKey(queryKey)) continue;
    for (const room of roomsIn(data)) {
      if (!rooms.has(room.id)) rooms.set(room.id, { name: room.name, members: room.members });
    }
  }
  for (const [queryKey, data] of matched) {
    if (isSingleRoomQueryKey(queryKey)) continue;
    for (const room of roomsIn(data)) {
      if (!rooms.has(room.id)) rooms.set(room.id, { name: room.name, members: room.members });
    }
  }
  return rooms;
}

interface SharedRoomCacheStore {
  version: number;
  snapshot: Map<string, { name: string; members: number | undefined }> | undefined;
  readonly seenCounts: WeakMap<object, number>;
  readonly listeners: Set<() => void>;
  unsubscribe?: () => void;
}

const sharedRoomStores = new WeakMap<QueryClient, SharedRoomCacheStore>();
const EMPTY_ROOM_SNAPSHOT = new Map<string, { name: string; members: number | undefined }>();

function sharedRoomStoreFor(client: QueryClient): SharedRoomCacheStore {
  let store = sharedRoomStores.get(client);
  if (store === undefined) {
    store = { version: 0, snapshot: undefined, seenCounts: new WeakMap(), listeners: new Set() };
    sharedRoomStores.set(client, store);
  }
  return store;
}

function subscribeSharedRoomStore(client: QueryClient | undefined, listener: () => void): () => void {
  if (client === undefined) return noopSubscribe();
  const store = sharedRoomStoreFor(client);
  store.listeners.add(listener);
  if (store.unsubscribe === undefined) {
    for (const query of client.getQueryCache().getAll()) {
      if (isRoomDirectoryStoreKey(query.queryKey)) {
        store.seenCounts.set(query, query.state.dataUpdateCount);
      }
    }
    store.unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'added' && event.type !== 'updated' && event.type !== 'removed') return;
      if (!isRoomDirectoryStoreKey(event.query.queryKey)) return;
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

function readSharedRoomSnapshot(client: QueryClient | undefined): Map<string, { name: string; members: number | undefined }> {
  if (client === undefined) return EMPTY_ROOM_SNAPSHOT;
  const store = sharedRoomStoreFor(client);
  if (store.snapshot === undefined) store.snapshot = snapshotOf(client);
  return store.snapshot;
}

/**
 * The directory for the linked room ids in view. `ids` drives a one-shot fetch
 * for rooms the cached list does not carry; a failed lookup (deleted room,
 * other host) stays a raw-id chip rather than retrying on every render.
 *
 * Reading never requires a QueryClient, so a read-only surface that has no
 * provider mounted still gets whatever cache it can see, and an empty one.
 */
export function useRoomRefDirectory(
  ids: readonly string[] = [],
  fetchRoom?: (roomId: string) => Promise<{ id: string; name: string; members?: readonly unknown[] }>,
  options?: {
    readonly refs?: readonly Pick<ConversationRefMatch, 'id' | 'connectionId' | 'localHomeId'>[];
  },
): RoomRefDirectory {
  const refs = options?.refs;
  const client = useContext(QueryClientContext);
  const connection = useOptionalConnection();
  const placePool = useOptionalPlaceClientPool();
  const currentConnectionId = connection?.connectionId ?? undefined;
  const currentSpaceKey = connection?.spaceKey ?? 'main';
  const subscribe = useCallback(
    (listener: () => void) => subscribeSharedRoomStore(client, listener),
    [client],
  );
  const getVersion = useCallback(
    () => (client === undefined ? 0 : sharedRoomStoreFor(client).version),
    [client],
  );
  const version = useSyncExternalStore(subscribe, getVersion, () => 0);
  const snapshot = useMemo(() => {
    void version;
    return readSharedRoomSnapshot(client);
  }, [client, version]);
  const remoteRefTargets = useMemo(() => {
    if (refs === undefined || refs.length === 0) return [];
    const seen = new Set<string>();
    const out: { readonly connectionId: string; readonly roomId: string }[] = [];
    for (const ref of refs) {
      if (ref.connectionId === undefined || ref.connectionId === '' || ref.connectionId === currentConnectionId) continue;
      const key = `${ref.connectionId}:${ref.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ connectionId: ref.connectionId, roomId: ref.id });
    }
    return out;
  }, [refs, currentConnectionId]);
  const nonLocalRoomIds = useMemo(() => {
    const out = new Set<string>();
    if (refs === undefined) return out;
    for (const ref of refs) {
      const isRemote = ref.connectionId !== undefined && ref.connectionId !== '' && ref.connectionId !== currentConnectionId;
      const isOtherLocal = ref.localHomeId !== undefined && ref.localHomeId !== '' && ref.localHomeId !== currentSpaceKey;
      if (isRemote || isOtherLocal) out.add(ref.id);
    }
    return out;
  }, [refs, currentConnectionId, currentSpaceKey]);
  useEffect(() => {
    if (client === undefined || fetchRoom === undefined || ids.length === 0) return;
    const now = Date.now();
    for (const id of new Set(ids)) {
      if (nonLocalRoomIds.has(id)) continue;
      if (snapshot.has(id)) continue;
      const state = client.getQueryState(roomQueryKey(id));
      if (state !== undefined) {
        if (state.fetchStatus === 'fetching') continue;
        if (state.status === 'success' && state.data !== undefined && !state.isInvalidated) continue;
        if (state.status === 'error' && !state.isInvalidated && now - state.errorUpdatedAt < 60_000) continue;
      }
      void client.prefetchQuery({ queryKey: roomQueryKey(id), queryFn: () => fetchRoom(id), staleTime: 60_000, retry: false })
        .catch(() => undefined);
    }
  }, [client, fetchRoom, ids, nonLocalRoomIds, snapshot]);
  useEffect(() => {
    if (client === undefined || placePool === null || remoteRefTargets.length === 0) return;
    const now = Date.now();
    for (const target of remoteRefTargets) {
      const key = remoteRoomRefQueryKey(target.connectionId, target.roomId);
      const pooled = placePool.getOrCreateEntry(target.connectionId);
      if (pooled !== null && snapshotOf(pooled.queryClient).has(target.roomId)) continue;
      const state = client.getQueryState(key);
      if (state !== undefined) {
        if (state.fetchStatus === 'fetching') continue;
        if (state.status === 'success' && state.data !== undefined && !state.isInvalidated) continue;
        if (state.status === 'error' && !state.isInvalidated && now - state.errorUpdatedAt < 60_000) continue;
      }
      const remoteClient = placePool.getOrCreateClient(target.connectionId);
      if (remoteClient === null) continue;
      void client.prefetchQuery({
        queryKey: key,
        queryFn: () => roomRefFetcher(remoteClient)(target.roomId),
        staleTime: 60_000,
        retry: false,
      }).catch(() => undefined);
    }
  }, [client, placePool, remoteRefTargets]);
  return useMemo(() => {
    void version;
    const localSpaceNames = readCachedLocalSpaceNames(client);
    return {
      lookup: (roomId: string, ref?: RoomRefTargetHint): RoomRefDirectoryEntry => {
        if (ref?.connectionId !== undefined && ref.connectionId !== '' && ref.connectionId !== currentConnectionId) {
          const meta = resolveRemoteSpaceMeta(client, ref.connectionId);
          const prefetched = roomEntryFromRecord(client?.getQueryData(remoteRoomRefQueryKey(ref.connectionId, roomId)));
          const pooledHit = prefetched === undefined
            ? snapshotOf(placePool?.getOrCreateEntry(ref.connectionId)?.queryClient).get(roomId)
            : { name: prefetched.name, members: prefetched.members };
          return {
            name: pooledHit?.name,
            exists: pooledHit !== undefined,
            memberCount: pooledHit?.members,
            spaceLabel: meta?.label,
            hostId: meta?.hostId,
            connectionId: ref.connectionId,
            isRemote: true,
          };
        }
        if (ref?.localHomeId !== undefined && ref.localHomeId !== '' && ref.localHomeId !== currentSpaceKey) {
          return {
            name: undefined,
            exists: false,
            memberCount: undefined,
            spaceLabel: localSpaceNames.get(ref.localHomeId) ?? ref.localHomeId,
            localHomeId: ref.localHomeId,
            isRemote: false,
          };
        }
        const hit = snapshot.get(roomId);
        return hit === undefined ? unknownEntry : { name: hit.name, exists: true, memberCount: hit.members };
      },
    };
  }, [client, placePool, snapshot, currentConnectionId, currentSpaceKey, version]);
}

/** `client.getRoom`, shaped for the directory's fetcher. */
export function roomRefFetcher(client: KikiClient): (roomId: string) => Promise<{ id: string; name: string; members?: readonly unknown[] }> {
  return async (roomId) => {
    const room = await createBotRoomApi(client).getRoom(roomId);
    if (room === undefined) throw new Error(`Room ${roomId} is not available.`);
    return room;
  };
}
