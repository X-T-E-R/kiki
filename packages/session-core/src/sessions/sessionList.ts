/** Session-list cache helpers: page-1 poll merge + overlap dedupe, plus
 * client-local pin state keyed off the wire `Session.metadata`. */

import type { PageResponse, Session, SessionAttentionCursor, SessionWorkChangedEvent, Workspace } from '@kiki/protocol';

export type SessionListPage = PageResponse<Session> & { readonly next_cursor?: string };

export interface SessionListData {
  readonly pages: SessionListPage[];
  readonly pageParams: unknown[];
}

/** Custom-metadata key carrying the client-local pin at (`true` pins, absent
 * or `false` is unpinned). Lives on the session's `metadata.custom` document,
 * which round-trips through the v1 `/profile` metadata patch — no invented
 * wire field, no super-set plumbing. When the server is an older build that
 * does not hand `custom` back through `metadata`, pinning silently degrades
 * to a local-only session-scoped highlight. */
export const SESSION_PIN_META_KEY = 'kiki.pinned';

/** Custom-metadata key carrying the per-session notification policy (`'all'` | `'urgent'` | `'off'`). */
export const SESSION_NOTIFICATION_MODE_META_KEY = 'kiki.notifications';

export type SessionNotificationMode = 'all' | 'urgent' | 'off';

export type SessionListEntry = Pick<Session, 'id' | 'title' | 'metadata' | 'updated_at' | 'created_at' | 'workspace_id' | 'archived' | 'private' | 'busy' | 'executing' | 'cleanup_pending' | 'main_turn_active' | 'pending_interaction'>;

export type SessionWorkChangedPatch = Pick<SessionWorkChangedEvent, 'busy' | 'executing' | 'cleanup_pending' | 'main_turn_active' | 'pending_interaction' | 'last_turn_reason' | 'attention_cursor'> & {
  readonly sessionId: string;
};

export function sessionIsExecuting(
  session: Pick<Session, 'executing' | 'main_turn_active'>,
): boolean | undefined {
  return session.executing ?? session.main_turn_active;
}

export function isPinnedSession(session: Pick<Session, 'metadata'>): boolean {
  return session.metadata[SESSION_PIN_META_KEY] === true;
}

/** Resolve the effective per-session notification policy from `session.metadata['kiki.notifications']`. */
export function sessionNotificationMode(
  session: { readonly metadata?: Record<string, unknown> },
): SessionNotificationMode {
  const value = session.metadata?.[SESSION_NOTIFICATION_MODE_META_KEY];
  if (value === 'off' || value === false) return 'off';
  if (value === 'urgent') return 'urgent';
  return 'all';
}

const RESERVED_SESSION_GROUP_META_KEYS: readonly string[] = [
  'kiki.group_id',
  'kiki.group_detached',
  'kiki.group_gen',
  'kiki.group_origin',
];

function cloneEditableSessionMetadata(session: Session): Record<string, unknown> {
  const base: Record<string, unknown> = { ...session.metadata };
  for (const key of RESERVED_SESSION_GROUP_META_KEYS) {
    delete base[key];
  }
  return base;
}

/**
 * Build the `metadata` to send with a pin/unpin patch. It round-trips the
 * full wire `metadata` document (including the authoritative `cwd`) with the
 * pin flag toggled, stripping reserved session-group keys so pin patches
 * never overwrite concurrent group state.
 */
export function pinMetadataPatch(session: Session, pinned: boolean): Record<string, unknown> {
  const base = cloneEditableSessionMetadata(session);
  if (pinned) base[SESSION_PIN_META_KEY] = true;
  else delete base[SESSION_PIN_META_KEY];
  return base;
}

/**
 * Build the `metadata` to send with a notification-mode update. Strips reserved
 * session-group keys and removes `kiki.notifications` when returning to `'all'`.
 */
export function notificationMetadataPatch(
  session: Session,
  mode: SessionNotificationMode,
): Record<string, unknown> {
  const base = cloneEditableSessionMetadata(session);
  if (mode === 'all') delete base[SESSION_NOTIFICATION_MODE_META_KEY];
  else base[SESSION_NOTIFICATION_MODE_META_KEY] = mode;
  return base;
}

/** Flip the pin state: pinned → unpinned, unpinned → pinned. */
export function togglePinned(current: boolean): boolean {
  return !current;
}

/** Quick sidebar toggle: `'all'` → `'off'`; `'urgent'` or `'off'` → `'all'`. */
export function toggleMutedNotificationMode(current: SessionNotificationMode): SessionNotificationMode {
  return current === 'all' ? 'off' : 'all';
}

/**
 * A session's cwd trimmed to its last two segments — enough to tell two
 * workspaces apart in a narrow row without wrapping. Shared by the sidebar
 * rows and the session header's quiet cwd line so they never drift.
 */
export function shortCwd(cwd: string): string {
  const normalized = cwd.replaceAll('\\', '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter((part) => part !== '');
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join('/')}`;
}

/** Read only a new head and, if needed, the gap before the loaded head. */
export async function readSessionFirstPage(
  read: (beforeId?: string) => Promise<SessionListPage>,
  loaded: SessionListData | undefined,
  signal?: AbortSignal,
): Promise<SessionListPage> {
  signal?.throwIfAborted();
  let head = await read();
  signal?.throwIfAborted();
  const firstItems = Array.isArray(loaded?.pages) && Array.isArray(loaded.pages[0]?.items)
    ? loaded.pages[0].items
    : [];
  const ids = new Set(firstItems.map((item) => item.id));
  const cursors = new Set<string>();
  while (ids.size > 0 && head.has_more && !head.items.some((item) => ids.has(item.id))) {
    const cursor = head.next_cursor ?? head.items.at(-1)?.id;
    if (cursor === undefined || cursors.has(cursor)) throw new Error('Session list cursor did not advance');
    cursors.add(cursor);
    const page = await read(cursor);
    signal?.throwIfAborted();
    head = { ...page, items: [...head.items, ...page.items] };
  }
  return head;
}

function mergeAttentionCursor(
  current: SessionAttentionCursor | undefined,
  incoming: SessionAttentionCursor | undefined,
): SessionAttentionCursor | undefined {
  if (incoming === undefined) return current;
  if (current === undefined) return incoming;
  if (current.epoch === incoming.epoch) return incoming.seq >= current.seq ? incoming : current;
  return incoming;
}

function retainSessionCursors(
  next: Session,
  currentSeq: number | undefined,
  currentCursor: SessionAttentionCursor | undefined,
): Session {
  const nextSeq = currentSeq !== undefined && currentSeq > next.last_seq ? currentSeq : next.last_seq;
  const nextCursor = mergeAttentionCursor(currentCursor, next.attention_cursor);
  if (nextSeq === next.last_seq && nextCursor === next.attention_cursor) return next;
  return {
    ...next,
    last_seq: nextSeq,
    ...(nextCursor !== undefined ? { attention_cursor: nextCursor } : {}),
  };
}

/**
 * Poll merge keeps the loaded boundary after the newest overlapping row.
 * Only the head is refreshed; rows displaced by new sessions remain loaded,
 * and the last covered cursor still drives load-more.
 */
export function mergeSessionFirstPage(
  old: SessionListData | undefined,
  first: SessionListPage,
): SessionListData | undefined {
  if (old === undefined || old === null || !Array.isArray(old.pages)) return old;
  const knownSeqs = new Map<string, number>();
  const knownCursors = new Map<string, SessionAttentionCursor>();
  for (const page of old.pages) {
    if (!Array.isArray(page?.items)) continue;
    for (const item of page.items) {
      const prev = knownSeqs.get(item.id) ?? 0;
      if (item.last_seq > prev) knownSeqs.set(item.id, item.last_seq);
      const mergedCursor = mergeAttentionCursor(knownCursors.get(item.id), item.attention_cursor);
      if (mergedCursor !== undefined) knownCursors.set(item.id, mergedCursor);
    }
  }
  const normalizedFirst: SessionListPage = {
    ...first,
    items: first.items.map((item) => retainSessionCursors(item, knownSeqs.get(item.id), knownCursors.get(item.id))),
  };
  const previous = old.pages[0];
  if (previous === undefined || !Array.isArray(previous.items) || !normalizedFirst.has_more) return { pages: [normalizedFirst], pageParams: [undefined] };
  const ids = new Set(normalizedFirst.items.map((item) => item.id));
  const overlap = previous.items.findLastIndex((item) => ids.has(item.id));
  const retained = previous.items.slice(overlap + 1);
  const head = retained.length === 0 ? normalizedFirst : {
    ...normalizedFirst, items: [...normalizedFirst.items, ...retained], has_more: previous.has_more,
    next_cursor: previous.next_cursor ?? previous.items.at(-1)?.id,
  };
  return { ...old, pages: [head, ...old.pages.slice(1)] };
}

function plainValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!plainValuesEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  const rightKeys = Object.keys(rightObj);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightObj, key)) return false;
    if (!plainValuesEqual(leftObj[key], rightObj[key])) return false;
  }
  return true;
}

/** Structural equality check for cached `Session` snapshots so redundant polls preserve object identity. */
export function sessionsEqual(left: Session, right: Session): boolean {
  return plainValuesEqual(left, right);
}

/**
 * Fold a point-read session back into its loaded page, and only when it is at
 * least as fresh as the row it replaces — a late read that lost the race must
 * not move a row backwards. Preserves object identity for untouched pages/rows.
 */
export function mergeSessionActivity(old: SessionListData | undefined, fresh: Session): SessionListData | undefined {
  if (old === undefined || old === null || !Array.isArray(old.pages)) return old;
  let pagesChanged = false;
  const nextPages = old.pages.map((page) => {
    if (!Array.isArray(page?.items)) return page;
    let itemsChanged = false;
    const nextItems = page.items.map((session) => {
      if (session.id !== fresh.id || Date.parse(fresh.updated_at) < Date.parse(session.updated_at)) {
        return session;
      }
      const merged = retainSessionCursors(fresh, session.last_seq, session.attention_cursor);
      if (sessionsEqual(session, merged)) return session;
      itemsChanged = true;
      return merged;
    });
    if (!itemsChanged) return page;
    pagesChanged = true;
    return { ...page, items: nextItems };
  });
  return pagesChanged ? { ...old, pages: nextPages } : old;
}

function sameAttentionCursor(
  a: SessionAttentionCursor | undefined,
  b: SessionAttentionCursor | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.epoch === b.epoch && a.seq === b.seq;
}

export function patchSessionWorkChanged(session: Session, change: SessionWorkChangedPatch): Session {
  if (session.id !== change.sessionId) return session;
  const attention_cursor = mergeAttentionCursor(session.attention_cursor, change.attention_cursor);
  if (
    session.busy === change.busy &&
    session.executing === change.executing &&
    session.cleanup_pending === change.cleanup_pending &&
    session.main_turn_active === change.main_turn_active &&
    session.pending_interaction === change.pending_interaction &&
    session.last_turn_reason === change.last_turn_reason &&
    sameAttentionCursor(session.attention_cursor, attention_cursor)
  ) {
    return session;
  }
  return {
    ...session,
    busy: change.busy,
    executing: change.executing,
    cleanup_pending: change.cleanup_pending,
    main_turn_active: change.main_turn_active,
    pending_interaction: change.pending_interaction,
    last_turn_reason: change.last_turn_reason,
    ...(attention_cursor !== undefined ? { attention_cursor } : {}),
  };
}

export function mergeSessionWorkChanged(
  old: SessionListData | undefined,
  change: SessionWorkChangedPatch,
): SessionListData | undefined {
  if (old === undefined || old === null || !Array.isArray(old.pages)) return old;
  let pagesChanged = false;
  const nextPages = old.pages.map((page) => {
    if (!Array.isArray(page?.items)) return page;
    let itemsChanged = false;
    const nextItems = page.items.map((session) => {
      const patched = patchSessionWorkChanged(session, change);
      if (patched !== session) itemsChanged = true;
      return patched;
    });
    if (!itemsChanged) return page;
    pagesChanged = true;
    return { ...page, items: nextItems };
  });
  return pagesChanged ? { ...old, pages: nextPages } : old;
}

/** Upper bound on pages drained for the complete pinned set. */
export const PINNED_SESSION_PAGE_LIMIT = 20;

/**
 * Drain every page of a filtered listing (the pinned set) into one
 * `SessionListData` page, so cache helpers that fold `pages` keep working.
 */
export async function readAllSessionPages(
  read: (beforeId?: string) => Promise<SessionListPage>,
  signal?: AbortSignal,
  maxPages = PINNED_SESSION_PAGE_LIMIT,
): Promise<SessionListData> {
  const items: Session[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let pages = 0; pages < maxPages; pages += 1) {
    signal?.throwIfAborted();
    const page = await read(cursor);
    items.push(...page.items);
    if (!page.has_more) break;
    cursor = page.next_cursor ?? page.items.at(-1)?.id;
    if (cursor === undefined || cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  return { pages: [{ items, has_more: false }], pageParams: [undefined] };
}

/**
 * The paged recency list plus every pinned session it has not loaded yet.
 * Rows from the pinned read count only while they are still pinned, so a
 * stale cache never keeps an unpinned session outside its page.
 */
export function withPinnedSessions(
  list: SessionListData | undefined,
  pinned: SessionListData | undefined,
): Session[] {
  const loaded = dedupeSessions(list);
  const ids = new Set(loaded.map((session) => session.id));
  const extra = dedupeSessions(pinned).filter((session) => !ids.has(session.id) && isPinnedSession(session));
  return extra.length === 0 ? loaded : [...loaded, ...extra];
}

/** A fresher page 1 can overlap an older loaded page as sessions shift. */
export function dedupeSessions(data: SessionListData | undefined): Session[] {
  if (data === undefined || data === null || !Array.isArray(data.pages)) return [];
  const seen = new Set<string>();
  return data.pages
    .flatMap((page) => (Array.isArray(page?.items) ? page.items : []))
    .filter((session) => {
      if (seen.has(session.id)) return false;
      seen.add(session.id);
      return true;
    });
}

/**
 * Within-bucket sort order for the session list. Pinned sessions always float
 * to the top of their bucket (newest-pinned first) regardless of this order
 * — the selected order only arranges the unpinned remainder.
 */
export type SessionSortOrder = 'updated-desc' | 'updated-asc' | 'created-desc' | 'title';

/** Orders the View menu offers, in menu order. `updated-asc` stays readable
 * for persisted prefs but is no longer offered. */
export const SESSION_SORT_ORDERS: readonly SessionSortOrder[] = ['updated-desc', 'created-desc', 'title'];

export function isSessionSortOrder(value: unknown): value is SessionSortOrder {
  return value === 'updated-desc' || value === 'updated-asc' || value === 'created-desc' || value === 'title';
}

function timestamp(at: string): number {
  const value = Date.parse(at);
  return Number.isFinite(value) ? value : 0;
}

function byUpdatedDesc(a: SessionListEntry, b: SessionListEntry): number {
  return timestamp(b.updated_at) - timestamp(a.updated_at);
}

function byUpdatedAsc(a: SessionListEntry, b: SessionListEntry): number {
  return timestamp(a.updated_at) - timestamp(b.updated_at);
}

function byCreatedDesc(a: SessionListEntry, b: SessionListEntry): number {
  return b.created_at.localeCompare(a.created_at) || byUpdatedDesc(a, b);
}

function byTitle(a: SessionListEntry, b: SessionListEntry): number {
  const an = a.title.trim();
  const bn = b.title.trim();
  if (an !== bn) {
    return an.localeCompare(bn, undefined, { sensitivity: 'base', numeric: true });
  }
  // Deterministic tie-break that does not drift with the runtime locale.
  return byUpdatedDesc(a, b);
}

/** Cycle loaded running sessions in a stable creation order, independent of pin and activity updates. */
export function adjacentRunningSession(
  sessions: readonly Pick<Session, 'id' | 'busy' | 'executing' | 'main_turn_active' | 'created_at'>[],
  currentId: string | undefined,
  direction: 1 | -1,
): string | undefined {
  const running = sessions.filter((session) => sessionIsExecuting(session) === true).toSorted((a, b) =>
    b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
  if (running.length === 0) return undefined;
  const index = running.findIndex((session) => session.id === currentId);
  if (index === -1) return (direction === 1 ? running[0] : running.at(-1))?.id;
  return running[(index + direction + running.length) % running.length]?.id;
}

/** Pinned sessions float to the top (newest-pinned first by `updated_at`). */
export function arrangePinnedFirst(sessions: readonly Session[]): Session[] {
  return [...sessions].toSorted((a, b) => {
    const ap = isPinnedSession(a);
    const bp = isPinnedSession(b);
    if (ap !== bp) return ap ? -1 : 1;
    return byUpdatedDesc(a, b);
  });
}

/**
 * Order one bucket's worth of sessions: pinned first (newest-pinned first),
 * then the unpinned remainder by the requested order (`updated-desc` mirrors
 * `arrangePinnedFirst` exactly).
 */
export function sortSessionItems<T extends SessionListEntry>(
  sessions: readonly T[],
  order: SessionSortOrder,
): T[] {
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const session of sessions) {
    (isPinnedSession(session) ? pinned : rest).push(session);
  }
  pinned.sort(byUpdatedDesc);
  if (order === 'title') rest.sort(byTitle);
  else if (order === 'updated-asc') rest.sort(byUpdatedAsc);
  else if (order === 'created-desc') rest.sort(byCreatedDesc);
  else rest.sort(byUpdatedDesc);
  return [...pinned, ...rest];
}

export interface SessionGroup<T = Session> {
  /**
   * Stable bucket key. Time grouping: `pinned` / `today` / `yesterday` /
   * `week` / `month` / `older` (pinned rows all report `pinned`). Workspace
   * grouping: the workspace id, with `__none` for sessions lacking a
   * resolvable workspace.
   */
  readonly key: string;
  /** Human label for the group header (baked in so the renderer stays dumb). */
  readonly label: string;
  readonly items: T[];
}

/**
 * `pinned` / `today` / `yesterday` / `week` / `month` / `older` (pinned rows
 * all report `pinned`).
 */
export type TimeGroupKey = 'pinned' | 'today' | 'yesterday' | 'week' | 'month' | 'older';
export type TimeGroup<T = Session> = SessionGroup<T> & { readonly key: TimeGroupKey };

export type TimeGroupLabels = Partial<Record<TimeGroupKey, string>>;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Local midnight for the given instant — the buckets are calendar days, so
 * "yesterday" means the previous date rather than "24 to 48 hours ago". */
function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * Split a freshly-ordered list into bucketed groups: pinned sessions first,
 * then today / yesterday / the past 7 days / the past 30 days / older.
 * Invalid timestamps land in `older` rather than crashing the list. `labels`
 * overrides the group header labels for localization; when omitted, bare keys
 * are used (tests).
 */
export function groupSessionsByTime<T extends SessionListEntry>(
  sessions: readonly T[],
  nowMs: number,
  labels: TimeGroupLabels = {},
): TimeGroup<T>[] {
  const keys: readonly TimeGroupKey[] = ['pinned', 'today', 'yesterday', 'week', 'month', 'older'];
  const buckets = keys.map<TimeGroup<T>>((key) => ({ key, label: labels[key] ?? key, items: [] }));
  const [pinnedBucket, today, yesterday, week, month, older] = buckets as [
    TimeGroup<T>, TimeGroup<T>, TimeGroup<T>, TimeGroup<T>, TimeGroup<T>, TimeGroup<T>,
  ];
  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - DAY_MS;
  // The week bucket covers the 7 calendar days ending today, so it starts six
  // days before today and picks up whatever "yesterday" did not claim.
  const weekStart = todayStart - 6 * DAY_MS;
  const monthStart = todayStart - 29 * DAY_MS;
  for (const session of sessions) {
    let group: TimeGroup<T>;
    if (isPinnedSession(session)) {
      group = pinnedBucket;
    } else {
      const ts = Date.parse(session.updated_at);
      if (!Number.isFinite(ts)) group = older;
      else if (ts >= todayStart) group = today;
      else if (ts >= yesterdayStart) group = yesterday;
      else if (ts >= weekStart) group = week;
      else if (ts >= monthStart) group = month;
      else group = older;
    }
    group.items.push(session);
  }
  return buckets.filter((group) => group.items.length > 0);
}

/** Bucket key for sessions whose `workspace_id` cannot be resolved. */
export const WORKSPACE_UNGROUPED_KEY = '__none';

/**
 * Bucket sessions by workspace, ordered by the `workspaces` list order (the
 * caller pre-sorts by recency). A session whose `workspace_id` no longer maps
 * to a registered workspace — or is missing — lands in the trailing "unknown"
 * group alongside all other orphans. Item order within each bucket is
 * preserved as given (the caller applies `sortSessionItems` first). `label`
 * resolves via `resolveName(workspace)`; `ungroupedLabel` names the orphan
 * bucket. `pinnedLabel`, when given, pulls pinned sessions out of their
 * workspace bucket into one leading global `pinned` group — pinning means
 * "keep this at the top of my list", which a per-workspace bucket would bury.
 * The workspace list only needs identity and a display name, so the
 * metadata-only catalog entry groups exactly like the full wire `Workspace`.
 */
export function groupSessionsByWorkspace<T extends SessionListEntry, W extends Pick<Workspace, 'id' | 'name'>>(
  sessions: readonly T[],
  workspaces: readonly W[],
  resolveName: (workspace: W) => string = (workspace) => workspace.name,
  ungroupedLabel = 'ungrouped',
  pinnedLabel?: string,
): SessionGroup<T>[] {
  const pinned: SessionGroup<T> | undefined =
    pinnedLabel === undefined ? undefined : { key: 'pinned', label: pinnedLabel, items: [] };
  const order = new Map<string, number>(workspaces.map((workspace, index) => [workspace.id, index]));
  const named = new Map<string, string>();
  for (const workspace of workspaces) named.set(workspace.id, resolveName(workspace));

  // Preserve the workspaces-list order for buckets that actually have rows.
  const buckets = new Map<string, SessionGroup<T>>();
  const ensure = (key: string, label: string): SessionGroup<T> => {
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { key, label, items: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  for (const session of sessions) {
    if (pinned !== undefined && isPinnedSession(session)) {
      pinned.items.push(session);
      continue;
    }
    const workspaceKey = session.workspace_id;
    const index = order.get(workspaceKey);
    if (index !== undefined) ensure(workspaceKey, named.get(workspaceKey) ?? workspaceKey).items.push(session);
    else ensure(WORKSPACE_UNGROUPED_KEY, ungroupedLabel).items.push(session);
  }

  const result: SessionGroup<T>[] = [];
  for (const [index, workspace] of workspaces.entries()) {
    const bucket = buckets.get(workspace.id);
    if (bucket !== undefined) result[index] = bucket;
  }
  const orphan = buckets.get(WORKSPACE_UNGROUPED_KEY);
  if (orphan !== undefined) result.push(orphan);

  const ordered = result.filter((group): group is SessionGroup<T> => group !== undefined);
  return pinned !== undefined && pinned.items.length > 0 ? [pinned, ...ordered] : ordered;
}

/** Status buckets the filter chips read (mirrors the sidebar row dot). */
export function sessionStatusOf(
  session: Pick<Session, 'busy' | 'executing' | 'cleanup_pending' | 'main_turn_active' | 'pending_interaction'>,
): 'running' | 'needs-me' | 'cleanup-pending' | 'idle' {
  const pending = session.pending_interaction;
  if (pending === 'approval' || pending === 'question') return 'needs-me';
  if (session.cleanup_pending === true) return 'cleanup-pending';
  return sessionIsExecuting(session) === true ? 'running' : 'idle';
}

export interface SessionFilterInput {
  readonly status: readonly ('running' | 'needs-me' | 'cleanup-pending' | 'idle')[];
  readonly workspaces: readonly string[];
  readonly archived: 'hide' | 'include' | 'only';
  readonly private?: 'hide' | 'include' | 'only';
}

/**
 * Apply the composable sidebar filters client-side. Dimensions AND together;
 * entries within one dimension OR. Archived and private `hide` also drop rows a
 * caller may still hold from an earlier include fetch or live event.
 */
export function filterSessions<T extends SessionListEntry>(sessions: readonly T[], filters: SessionFilterInput): T[] {
  const status = new Set(filters.status);
  const workspaces = new Set(filters.workspaces);
  const privateFilter = filters.private ?? 'hide';
  return sessions.filter((session) => {
    const archived = session.archived === true;
    if (filters.archived === 'hide' && archived) return false;
    if (filters.archived === 'only' && !archived) return false;
    const isPrivate = session.private === true;
    if (privateFilter === 'hide' && isPrivate) return false;
    if (privateFilter === 'only' && !isPrivate) return false;
    if (workspaces.size > 0 && !workspaces.has(session.workspace_id)) return false;
    if (status.size > 0 && !status.has(sessionStatusOf(session))) return false;
    return true;
  });
}

/** True when any filter narrows the list (drives the chip row + empty copy). */
export function hasActiveSessionFilters(filters: SessionFilterInput): boolean {
  return (
    filters.status.length > 0
    || filters.workspaces.length > 0
    || filters.archived !== 'hide'
    || (filters.private ?? 'hide') !== 'hide'
  );
}
