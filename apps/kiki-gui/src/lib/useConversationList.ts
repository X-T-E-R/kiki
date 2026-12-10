import { startTransition, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Session } from '@kiki/protocol';
import {
  dedupeSessions,
  isPinnedSession,
  mergeConversationItems,
  mergeSessionActivity,
  sessionsEqual,
  type ConversationWorkspace,
  type SessionListData,
  type SessionSortOrder,
} from '@kiki/session-core/sessions';
import { interactiveInputRemainingMs } from '@kiki/session-core/session';
import { forgetRoomSeen, sessionSeenSnapshot, subscribeSessionSeen } from '@kiki/session-core/settings';
import { useConnection } from '../state/connection';
import { ROOMS_QUERY_KEY } from './botRooms';

export const ROOM_ITEMS_QUERY_KEY = ['rooms', 'items'] as const;
/** Prefix of the complete pinned-session reads (one per archive/workspace scope). */
export const PINNED_SESSIONS_QUERY_KEY = ['sessions', 'pinned'] as const;
/** Minimum spacing between event-driven point reads of one session row. */
export const SESSION_EVENT_READ_INTERVAL_MS = 250;

/** The logical sidebar source; sessions retain their independent load-more cursor. */
export function useConversationList(
  sessions: readonly Session[],
  order: SessionSortOrder = 'updated-desc',
  workspaces: readonly ConversationWorkspace[] = [],
  options?: { readonly skipLegacyMetaRefresh?: boolean; readonly enabled?: boolean },
) {
  const skipLegacyMetaRefresh = options?.skipLegacyMetaRefresh === true;
  const enabled = options?.enabled !== false;
  const { client, wsStatus } = useConnection();
  const queryClient = useQueryClient();
  const seen = useSyncExternalStore(subscribeSessionSeen, sessionSeenSnapshot, sessionSeenSnapshot);
  const wsOpen = wsStatus === 'open';
  const roomsQuery = useQuery({
    queryKey: ROOM_ITEMS_QUERY_KEY,
    queryFn: () => {
      const rest = client.klient.rest;
      if (rest === undefined) throw new Error('Room list is unavailable on this transport');
      return rest.rooms.listItems();
    },
    staleTime: 15_000,
    enabled,
    refetchInterval: enabled && !wsOpen ? 15_000 : false,
    retry: false,
  });
  const prevWsOpenRef = useRef(wsOpen);
  useEffect(() => {
    const wasOpen = prevWsOpenRef.current;
    prevWsOpenRef.current = wsOpen;
    if (wsOpen && !wasOpen) {
      void queryClient.invalidateQueries({ queryKey: ROOM_ITEMS_QUERY_KEY });
    }
  }, [wsOpen, queryClient]);
  useEffect(() => {
    const subscription = client.klient.events.on('room.changed', (event) => {
      if (event.deleted) forgetRoomSeen(event.roomId);
      void queryClient.invalidateQueries({ queryKey: ROOMS_QUERY_KEY });
    });
    return () => { subscription.dispose(); };
  }, [client, queryClient]);
  // A session that just changed is the only row the reader can see move: read
  // it and fold the result into the loaded pages, so an attached child's
  // activity reaches its family without waiting for the head poll. Reads are
  // per session, start at most once per interval, and an event that arrives
  // during a read or inside the interval is folded into one trailing read.
  useEffect(() => {
    if (skipLegacyMetaRefresh) return undefined;
    let disposed = false;
    const inFlight = new Set<string>();
    const dirty = new Set<string>();
    const lastStart = new Map<string, number>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const pendingActivity = new Map<string, Session>();
    let activityFlushTimer: ReturnType<typeof setTimeout> | undefined;
    const flushPendingActivity = () => {
      activityFlushTimer = undefined;
      if (disposed || pendingActivity.size === 0) return;
      const typingDelay = interactiveInputRemainingMs();
      if (typingDelay > 0) {
        activityFlushTimer = setTimeout(flushPendingActivity, typingDelay);
        return;
      }
      const batch = [...pendingActivity.values()];
      pendingActivity.clear();
      startTransition(() => {
        queryClient.setQueriesData<SessionListData>({ queryKey: ['sessions'] }, (old) => {
          let next = old;
          for (const fresh of batch) next = mergeSessionActivity(next, fresh);
          return next;
        });
      });
      const pinnedReads = queryClient.getQueriesData<SessionListData>({ queryKey: PINNED_SESSIONS_QUERY_KEY });
      if (batch.some((fresh) => isPinnedSession(fresh) && pinnedReads.some(([, data]) => !dedupeSessions(data).some((session) => session.id === fresh.id)))) {
        void queryClient.invalidateQueries({ queryKey: PINNED_SESSIONS_QUERY_KEY });
      }
    };
    const read = (sessionId: string) => {
      inFlight.add(sessionId);
      dirty.delete(sessionId);
      lastStart.set(sessionId, Date.now());
      void client.getSession(sessionId).then((fresh) => {
        if (disposed) return;
        const typingDelay = interactiveInputRemainingMs();
        if (typingDelay > 0) {
          pendingActivity.set(fresh.id, fresh);
          if (activityFlushTimer === undefined) {
            activityFlushTimer = setTimeout(flushPendingActivity, typingDelay);
          }
          return;
        }
        startTransition(() => {
          queryClient.setQueriesData<SessionListData>({ queryKey: ['sessions'] }, (old) => mergeSessionActivity(old, fresh));
          const cachedSession = queryClient.getQueryData<Session>(['session', fresh.id]);
          if (cachedSession !== undefined && !sessionsEqual(cachedSession, fresh)) {
            queryClient.setQueryData<Session>(['session', fresh.id], fresh);
          }
        });
        // A session pinned elsewhere may sit outside every loaded page; the
        // pinned read is the only list that can bring it in.
        const pinnedReads = queryClient.getQueriesData<SessionListData>({ queryKey: PINNED_SESSIONS_QUERY_KEY });
        if (isPinnedSession(fresh) && pinnedReads.some(([, data]) => !dedupeSessions(data).some((session) => session.id === fresh.id))) {
          void queryClient.invalidateQueries({ queryKey: PINNED_SESSIONS_QUERY_KEY });
        }
      }).catch(() => {
        // The bounded head poll repairs a failed point read without dropping loaded rows.
      }).finally(() => {
        inFlight.delete(sessionId);
        if (!disposed && dirty.has(sessionId)) schedule(sessionId);
      });
    };
    const schedule = (sessionId: string) => {
      if (inFlight.has(sessionId) || timers.has(sessionId)) return;
      const wait = (lastStart.get(sessionId) ?? -Infinity) + SESSION_EVENT_READ_INTERVAL_MS - Date.now();
      if (wait <= 0) {
        read(sessionId);
        return;
      }
      timers.set(sessionId, setTimeout(() => {
        timers.delete(sessionId);
        if (!disposed && dirty.has(sessionId)) read(sessionId);
      }, wait));
    };
    const refresh = (sessionId: string) => {
      dirty.add(sessionId);
      schedule(sessionId);
    };
    const subscription = client.klient.events.on('session.metaUpdated', (event) => refresh(event.sessionId));
    return () => {
      disposed = true;
      subscription.dispose();
      if (activityFlushTimer !== undefined) clearTimeout(activityFlushTimer);
      pendingActivity.clear();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [client, queryClient, skipLegacyMetaRefresh]);
  const rooms = roomsQuery.data ?? [];
  const items = useMemo(() => mergeConversationItems(sessions, rooms, seen, order, workspaces), [sessions, rooms, seen, order, workspaces]);
  return { items, rooms, roomsQuery, seen };
}
