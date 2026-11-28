import type { RoomListItem, Session, Workspace } from '@kiki/protocol';
import { roomSeenKey, roomUnreadCount } from '../settings/roomReadState';
import {
  encodeConversationRef,
  type ConversationSeenMap,
  type SessionSeenMap,
} from '../settings/sessionReadState';
import { buildInboxModel, type InboxSource, type UnifiedInboxEntry } from './inbox';
import { roomRefLink } from './conversationLinks';
import { filterSessions, groupSessionsByTime, groupSessionsByWorkspace, isPinnedSession, SESSION_PIN_META_KEY, sessionNotificationMode, sortSessionItems, type SessionFilterInput, type SessionGroup, type SessionListEntry, type SessionSortOrder, type TimeGroupLabels } from './sessionList';

type ConversationFields = SessionListEntry & {
  readonly key: string;
  readonly href: string;
  readonly last_seq: number;
  readonly unread_count: number;
  readonly needs_you: boolean;
  readonly failed: boolean;
  readonly pinned: boolean;
  readonly spaceKey?: string;
  readonly spaceName?: string;
  readonly isRemote?: boolean;
};

export type ConversationListItem = ConversationFields & (
  | { readonly kind: 'session'; readonly session: Session }
  | { readonly kind: 'room'; readonly room: RoomListItem; readonly member_count: number }
);

/** The workspace identity a room's own reference resolves against, plus the
 * root used to match a reference that travelled as a path. */
export type ConversationWorkspace = Pick<Workspace, 'id'> & Partial<Pick<Workspace, 'root'>>;

/** The same identity plus the display name a workspace group header renders.
 * The metadata-only catalog entry satisfies this, and so does the full
 * `Workspace` — workspace grouping never reads `session_count` / `isGit`. */
export type NamedConversationWorkspace = ConversationWorkspace & Pick<Workspace, 'name'>;

/** Resolve the room's own workspace reference, never a member thread's workspace. */
export function roomWorkspaceId(workspace: string, workspaces: readonly ConversationWorkspace[]): string {
  const byId = workspaces.find((entry) => entry.id === workspace);
  if (byId !== undefined) return byId.id;
  const key = workspacePathKey(workspace);
  return workspaces.find((entry) => entry.root !== undefined && workspacePathKey(entry.root) === key)?.id ?? workspace;
}

function workspacePathKey(root: string): string {
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/.test(root);
  const path = windows ? root.replaceAll('\\', '/').toLowerCase() : root;
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

/** Merge only loaded thread pages with room summaries; preserve the session cursor separately. */
export function mergeConversationItems(sessions: readonly Session[], rooms: readonly RoomListItem[], seen: SessionSeenMap, order: SessionSortOrder = 'updated-desc', workspaces: readonly ConversationWorkspace[] = []): ConversationListItem[] {
  const threads: ConversationListItem[] = sessions.map((session) => {
    const mode = sessionNotificationMode(session);
    const suppressUnread = mode === 'off' || (mode === 'urgent' && session.last_turn_reason !== 'failed');
    return {
      ...session, updated_at: session.own_updated_at ?? session.updated_at, kind: 'session', session, key: `session:${session.id}`, href: `/s/${session.id}`,
      unread_count: suppressUnread ? 0 : Math.max(0, (session.attention_cursor?.seq ?? session.last_seq) - (seen[session.id] ?? 0)),
      needs_you: session.pending_interaction === 'approval' || session.pending_interaction === 'question',
      failed: session.last_turn_reason === 'failed', pinned: isPinnedSession(session),
    };
  });
  const roomItems: ConversationListItem[] = rooms.map((room) => ({
    kind: 'room', room, id: room.id, key: roomSeenKey(room.id), href: roomRefLink(room.id),
    title: room.title, workspace_id: roomWorkspaceId(room.workspace, workspaces), created_at: room.createdAt, updated_at: room.updatedAt,
    metadata: { cwd: '', [SESSION_PIN_META_KEY]: room.pinned }, archived: room.archived,
    busy: room.busy, pending_interaction: room.pendingInteraction,
    last_seq: room.lastSeq, unread_count: roomUnreadCount(room.id, room.lastSeq, seen),
    needs_you: room.needsYou, failed: room.failed, pinned: room.pinned, member_count: room.memberCount,
  }));
  return sortSessionItems([...threads, ...roomItems], order);
}

/** Shared time/workspace/no-group layout, with the same pin and filter semantics as threads. The
 * workspace list only needs identity, a group label and the root that resolves a room's own
 * reference, so the metadata-only catalog entry groups exactly like the full wire `Workspace`. */
export function groupConversationItems(items: readonly ConversationListItem[], options: {
  readonly groupBy: 'time' | 'workspace' | 'none';
  readonly workspaces: readonly NamedConversationWorkspace[];
  readonly filters: SessionFilterInput;
  readonly nowMs: number;
  readonly order?: SessionSortOrder;
  readonly labels?: TimeGroupLabels;
  readonly ungroupedLabel?: string;
}): SessionGroup<ConversationListItem>[] {
  const resolved = items.map((item) => item.kind === 'room'
    ? { ...item, workspace_id: roomWorkspaceId(item.room.workspace, options.workspaces) }
    : { ...item, updated_at: item.session.own_updated_at ?? item.session.updated_at });
  const visible = filterSessions(resolved, { ...options.filters, status: [] }).filter((item) =>
    options.filters.status.length === 0 || options.filters.status.includes(item.needs_you ? 'needs-me' : item.busy ? 'running' : 'idle'));
  const sorted = sortSessionItems(visible, options.order ?? 'updated-desc');
  if (options.groupBy === 'time') return groupSessionsByTime(sorted, options.nowMs, options.labels);
  if (options.groupBy === 'workspace') return groupSessionsByWorkspace(sorted, options.workspaces, undefined, options.ungroupedLabel, options.labels?.pinned);
  return sorted.length === 0 ? [] : [{ key: 'all', label: '', items: sorted }];
}

export function buildConversationInbox(sessions: readonly Session[], rooms: readonly RoomListItem[], seen: SessionSeenMap, workspaces: readonly ConversationWorkspace[] = []) {
  const roomSources: InboxSource[] = rooms.map((room) => ({
    id: roomSeenKey(room.id), roomId: room.id, title: room.title, workspace_id: roomWorkspaceId(room.workspace, workspaces),
    updated_at: room.updatedAt, last_seq: room.lastSeq, archived: room.archived, busy: room.busy,
    pending_interaction: room.pendingInteraction, needsYouReason: room.needsYou && room.pendingInteraction === 'none' ? 'budget' : undefined,
    last_turn_reason: room.failed ? 'failed' : 'completed',
  }));
  return buildInboxModel([...sessions, ...roomSources], seen);
}

/** Per-space conversations and workspace catalog fed into `buildUnifiedConversationEntries`. */
export interface SpaceConversationSource {
  readonly spaceKey: string;
  readonly spaceName: string;
  readonly isRemote: boolean;
  readonly sessions: readonly Session[];
  readonly rooms?: readonly RoomListItem[];
  readonly workspaces?: readonly NamedConversationWorkspace[];
}

/** Flatten per-space sessions and rooms into `UnifiedInboxEntry[]` with resolved workspace ids and names. */
export function buildUnifiedConversationEntries(
  spaces: readonly SpaceConversationSource[],
): UnifiedInboxEntry[] {
  const entries: UnifiedInboxEntry[] = [];
  for (const space of spaces) {
    const workspaces = space.workspaces ?? [];
    const workspaceNames = new Map<string, string>();
    for (const ws of workspaces) workspaceNames.set(ws.id, ws.name);

    for (const session of space.sessions) {
      entries.push({
        kind: 'session',
        spaceKey: space.spaceKey,
        spaceName: space.spaceName,
        isRemote: space.isRemote,
        workspaceName: workspaceNames.get(session.workspace_id),
        session,
      });
    }
    for (const room of space.rooms ?? []) {
      const resolvedWorkspaceId = roomWorkspaceId(room.workspace, workspaces);
      entries.push({
        kind: 'room',
        spaceKey: space.spaceKey,
        spaceName: space.spaceName,
        isRemote: space.isRemote,
        workspaceId: resolvedWorkspaceId,
        workspaceName: workspaceNames.get(resolvedWorkspaceId),
        room,
      });
    }
  }
  return entries;
}

/** Merge multi-space conversations (local + paired remote computers) into one sorted `ConversationListItem[]`. */
export function mergeMultiSpaceConversationItems(
  spaces: readonly SpaceConversationSource[],
  seenV2: ConversationSeenMap,
  order: SessionSortOrder = 'updated-desc',
  fallbackLocalSpaceKey = 'main',
  fallbackLocalSeen: SessionSeenMap = {},
): ConversationListItem[] {
  const out: ConversationListItem[] = [];
  const seenKeys = new Set<string>();
  for (const space of spaces) {
    const workspaces = space.workspaces ?? [];
    const connectionId = space.isRemote && space.spaceKey.startsWith('remote:')
      ? space.spaceKey.slice('remote:'.length)
      : undefined;
    const isLocalDefault = !space.isRemote && space.spaceKey === fallbackLocalSpaceKey;
    const prefix = connectionId !== undefined
      ? `/p/${encodeURIComponent(connectionId)}`
      : !isLocalDefault && space.spaceKey !== ''
        ? `/h/${encodeURIComponent(space.spaceKey)}`
        : '';

    for (const session of space.sessions) {
      const itemKey = !isLocalDefault ? `${space.spaceKey}:session:${session.id}` : `session:${session.id}`;
      if (seenKeys.has(itemKey)) continue;
      seenKeys.add(itemKey);
      const refKey = encodeConversationRef({ spaceKey: space.spaceKey, kind: 'session', id: session.id });
      const seenSeq = seenV2[refKey]?.seq ?? (isLocalDefault ? (fallbackLocalSeen[session.id] ?? 0) : 0);
      const mode = sessionNotificationMode(session);
      const suppressUnread = mode === 'off' || (mode === 'urgent' && session.last_turn_reason !== 'failed');
      out.push({
        ...session,
        updated_at: session.own_updated_at ?? session.updated_at,
        kind: 'session',
        session,
        key: itemKey,
        href: `${prefix}/s/${encodeURIComponent(session.id)}`,
        unread_count: suppressUnread ? 0 : Math.max(0, (session.attention_cursor?.seq ?? session.last_seq) - seenSeq),
        needs_you: session.pending_interaction === 'approval' || session.pending_interaction === 'question',
        failed: session.last_turn_reason === 'failed',
        pinned: isPinnedSession(session),
        spaceKey: space.spaceKey,
        spaceName: space.spaceName,
        isRemote: space.isRemote,
      });
    }

    for (const room of space.rooms ?? []) {
      const baseRoomKey = roomSeenKey(room.id);
      const itemKey = !isLocalDefault ? `${space.spaceKey}:${baseRoomKey}` : baseRoomKey;
      if (seenKeys.has(itemKey)) continue;
      seenKeys.add(itemKey);
      const refKey = encodeConversationRef({ spaceKey: space.spaceKey, kind: 'room', id: room.id });
      const seenSeq = seenV2[refKey]?.seq ?? (isLocalDefault ? (fallbackLocalSeen[baseRoomKey] ?? 0) : 0);
      out.push({
        kind: 'room',
        room,
        id: room.id,
        key: itemKey,
        href: `${prefix}${roomRefLink(room.id)}`,
        title: room.title,
        workspace_id: roomWorkspaceId(room.workspace, workspaces),
        created_at: room.createdAt,
        updated_at: room.updatedAt,
        metadata: { cwd: '', [SESSION_PIN_META_KEY]: room.pinned },
        archived: room.archived,
        busy: room.busy,
        pending_interaction: room.pendingInteraction,
        last_seq: room.lastSeq,
        unread_count: Math.max(0, room.lastSeq - seenSeq),
        needs_you: room.needsYou,
        failed: room.failed,
        pinned: room.pinned,
        member_count: room.memberCount,
        spaceKey: space.spaceKey,
        spaceName: space.spaceName,
        isRemote: space.isRemote,
      });
    }
  }
  return sortSessionItems(out, order);
}
