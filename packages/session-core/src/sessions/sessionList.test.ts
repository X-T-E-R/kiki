import { describe, expect, it } from 'vitest';

import type { PageResponse, Session, Workspace, WorkspaceCatalogEntry } from '@kiki/protocol';

import {
  adjacentRunningSession,
  arrangePinnedFirst,
  dedupeSessions,
  filterSessions,
  groupSessionsByTime,
  hasActiveSessionFilters,
  isSessionSortOrder,
  sessionStatusOf,
  groupSessionsByWorkspace,
  isPinnedSession,
  mergeSessionFirstPage,
  mergeSessionActivity,
  mergeSessionWorkChanged,
  notificationMetadataPatch,
  patchSessionWorkChanged,
  pinMetadataPatch,
  readAllSessionPages,
  SESSION_NOTIFICATION_MODE_META_KEY,
  SESSION_PIN_META_KEY,
  sessionNotificationMode,
  sortSessionItems,
  toggleMutedNotificationMode,
  withPinnedSessions,
  WORKSPACE_UNGROUPED_KEY,
  type SessionListData,
} from './sessionList';

function session(id: string, updatedAt: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    workspace_id: 'wd_test',
    title: id,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: updatedAt,
    busy: false,
    metadata: { cwd: 'C:/tmp' },
    agent_config: { model: '' },
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      total_cost_usd: 0,
      context_tokens: 0,
      context_limit: 0,
      turn_count: 0,
    },
    permission_rules: [],
    message_count: 0,
    last_seq: 0,
    ...overrides,
  };
}

function page(ids: string[], hasMore: boolean): PageResponse<Session> {
  return {
    items: ids.map((id) => session(id, '2026-01-01T00:00:00.000Z')),
    has_more: hasMore,
  };
}

function data(...pages: PageResponse<Session>[]): SessionListData {
  return { pages, pageParams: pages.map(() => undefined) };
}

describe('mergeSessionFirstPage', () => {
  it('replaces only the first page and keeps older pages', () => {
    const old = data(page(['s3', 's2'], true), page(['s1'], false));
    const merged = mergeSessionFirstPage(old, page(['s4', 's3'], true));
    expect(merged?.pages.map((p) => p.items.map((s) => s.id))).toEqual([['s4', 's3', 's2'], ['s1']]);
  });

  it('is a no-op before the first load', () => {
    expect(mergeSessionFirstPage(undefined, page(['s1'], false))).toBeUndefined();
  });

  it('never regresses a cached session last_seq on first-page poll or late activity merge', () => {
    const initial = data({ items: [session('s1', '2026-01-01T00:00:00.000Z', { last_seq: 12 })], has_more: false });
    const afterPoll = mergeSessionFirstPage(initial, {
      items: [session('s1', '2026-01-01T00:00:10.000Z', { last_seq: 0 })],
      has_more: false,
    });
    expect(afterPoll?.pages[0]?.items[0]?.last_seq).toBe(12);
    const afterActivity = mergeSessionActivity(
      afterPoll,
      session('s1', '2026-01-01T00:00:20.000Z', { last_seq: 5, title: 'renamed' }),
    );
    expect(afterActivity?.pages[0]?.items[0]).toMatchObject({ title: 'renamed', last_seq: 12 });
  });

  it('ignores non-paged cached values under the sessions prefix without throwing', () => {
    const fresh = session('s1', '2026-10-05T12:00:00Z', { title: 'updated' });
    const first = page(['s1'], false);
    const change = { sessionId: 's1', busy: true, executing: true };
    const nonPagedValues: unknown[] = [
      { persona_id: 'p1', pinned: false },
      { items: [fresh], has_more: false },
      [fresh],
      null,
      'string-cache',
    ];
    for (const cached of nonPagedValues) {
      const asData = cached as SessionListData | undefined;
      expect(mergeSessionActivity(asData, fresh)).toBe(cached);
      expect(mergeSessionFirstPage(asData, first)).toBe(cached);
      expect(mergeSessionWorkChanged(asData, change)).toBe(cached);
      expect(dedupeSessions(asData)).toEqual([]);
    }
    const malformedPage = { pages: [{ has_more: false } as unknown as PageResponse<Session>], pageParams: [undefined] };
    expect(mergeSessionActivity(malformedPage, fresh)?.pages).toEqual(malformedPage.pages);
    expect(mergeSessionWorkChanged(malformedPage, change)?.pages).toEqual(malformedPage.pages);
    expect(mergeSessionFirstPage(malformedPage, first)?.pages).toEqual([first]);
    expect(dedupeSessions(malformedPage)).toEqual([]);
  });
});

describe('activity recency', () => {
  it('moves a loaded old-page parent on a point update without losing cursors or other rows', () => {
    const old = data(page(['newer'], true), page(['parent'], false));
    const fresh = session('parent', '2026-10-05T12:00:00Z');
    const merged = mergeSessionActivity(old, fresh);
    expect(merged?.pageParams).toBe(old.pageParams);
    expect(merged?.pages.map((entry) => entry.has_more)).toEqual([true, false]);
    expect(sortSessionItems(dedupeSessions(merged), 'updated-desc').map((entry) => entry.id)).toEqual(['parent', 'newer']);
    expect(mergeSessionActivity(merged, session('parent', '2025-01-01T00:00:00Z'))?.pages[1]?.items[0]).toBe(fresh);
  });
  it('orders by the same instant displayed by RelativeTime, rather than ISO spelling', () => {
    const newer = session('newer', '2026-10-05T00:30:00+08:00');
    const older = session('older', '2026-10-04T20:00:00+08:00');
    const canonical = { ...newer, updated_at: '2026-10-04T16:30:00.000Z' };
    expect(sortSessionItems([older, canonical], 'updated-desc').map((entry) => entry.id)).toEqual(['newer', 'older']);
    expect(sortSessionItems([older, newer], 'updated-desc').map((entry) => entry.id)).toEqual(['newer', 'older']);
  });
  it('preserves list, page, and row reference identity when mergeSessionActivity receives an unchanged snapshot', () => {
    const existing = session('active', '2026-10-05T12:00:00.000Z', {
      busy: true,
      last_seq: 12,
      attention_cursor: { epoch: 'ep-1', seq: 9 },
    });
    const old = data({ items: [existing], has_more: false });
    const clone = session('active', '2026-10-05T12:00:00.000Z', {
      busy: true,
      last_seq: 10, // lower than cached 12 -> retained back to 12
      attention_cursor: { epoch: 'ep-1', seq: 7 }, // lower than cached 9 -> retained back to 9
    });
    expect(mergeSessionActivity(old, clone)).toBe(old);

    const changed = session('active', '2026-10-05T12:00:00.000Z', {
      busy: false,
      last_seq: 12,
      attention_cursor: { epoch: 'ep-1', seq: 9 },
    });
    const updated = mergeSessionActivity(old, changed);
    expect(updated).not.toBe(old);
    expect(updated?.pages[0]?.items[0]?.busy).toBe(false);
  });
});

describe('work_changed cache merge', () => {
  it('updates fetched references outside the session list and preserves unrelated records', () => {
    const fetched = session('target', '2026-01-01T00:00:00.000Z');
    const pending = patchSessionWorkChanged(fetched, { sessionId: 'target', busy: true, executing: false, cleanup_pending: true });
    expect(pending).toMatchObject({ busy: true, executing: false, cleanup_pending: true });
    expect(patchSessionWorkChanged(pending, { sessionId: 'target', busy: false, executing: false }).cleanup_pending).toBeUndefined();
    expect(patchSessionWorkChanged(fetched, { sessionId: 'other', busy: true })).toBe(fetched);
  });

  it('updates busy and optional executing on every loaded page without changing other rows', () => {
    const old = data(page(['newer'], true), page(['target', 'other'], false));
    const merged = mergeSessionWorkChanged(old, { sessionId: 'target', busy: true, executing: false, cleanup_pending: true });
    expect(merged?.pages[1]?.items[0]).toMatchObject({ id: 'target', busy: true, executing: false, cleanup_pending: true });
    const completed = mergeSessionWorkChanged(merged, { sessionId: 'target', busy: false, executing: false });
    expect(completed?.pages[1]?.items[0]).toMatchObject({ busy: false, executing: false, cleanup_pending: undefined });
    expect(merged?.pages[0]?.items[0]).toEqual(old.pages[0]?.items[0]);
    expect(merged?.pages[1]?.items[1]).toEqual(old.pages[1]?.items[1]);
  });

  it('updates interaction priority and turn outcome together with cleanup for lists and fetched references', () => {
    const fetched = session('target', '2026-01-01T00:00:00.000Z');
    const change = { sessionId: 'target', busy: true, executing: true, cleanup_pending: true,
      pending_interaction: 'approval' as const, last_turn_reason: 'failed' as const };
    const pending = patchSessionWorkChanged(fetched, change);
    const listed = mergeSessionWorkChanged(data({ items: [fetched], has_more: false }), change)?.pages[0]?.items[0];
    expect(listed).toEqual(pending);
    expect(sessionStatusOf(pending)).toBe('needs-me');
    expect(pending.last_turn_reason).toBe('failed');
    const cleanup = patchSessionWorkChanged(pending, { ...change, pending_interaction: 'none' });
    expect(sessionStatusOf(cleanup)).toBe('cleanup-pending');
    const done = patchSessionWorkChanged(cleanup, { sessionId: 'target', busy: false, executing: false,
      pending_interaction: 'none', last_turn_reason: 'completed' });
    expect(sessionStatusOf(done)).toBe('idle');
    expect(done.last_turn_reason).toBe('completed');
  });

  it('clears stale execution facts when an old-server change omits them', () => {
    const old = data({ ...page(['target'], false), items: [session('target', '2026-01-01T00:00:00.000Z', { busy: true, executing: true, main_turn_active: true })] });
    const merged = mergeSessionWorkChanged(old, { sessionId: 'target', busy: false });
    expect(merged?.pages[0]?.items[0]).toMatchObject({ busy: false, executing: undefined, main_turn_active: undefined });
  });

  it('merges attention_cursor monotonically on the same epoch and accepts a new epoch across work_changed and list merges', () => {
    const initial = session('target', '2026-01-01T00:00:00.000Z', {
      attention_cursor: { epoch: 'ep-1', seq: 5 },
    });
    const stale = patchSessionWorkChanged(initial, {
      sessionId: 'target',
      busy: false,
      attention_cursor: { epoch: 'ep-1', seq: 3 },
    });
    expect(stale.attention_cursor).toEqual({ epoch: 'ep-1', seq: 5 });

    const advanced = patchSessionWorkChanged(stale, {
      sessionId: 'target',
      busy: false,
      attention_cursor: { epoch: 'ep-1', seq: 8 },
    });
    expect(advanced.attention_cursor).toEqual({ epoch: 'ep-1', seq: 8 });

    const omitted = patchSessionWorkChanged(advanced, { sessionId: 'target', busy: true });
    expect(omitted.attention_cursor).toEqual({ epoch: 'ep-1', seq: 8 });

    const rolledEpoch = mergeSessionWorkChanged(data({ items: [omitted], has_more: false }), {
      sessionId: 'target',
      busy: false,
      attention_cursor: { epoch: 'ep-2', seq: 1 },
    })?.pages[0]?.items[0];
    expect(rolledEpoch?.attention_cursor).toEqual({ epoch: 'ep-2', seq: 1 });

    // Poll and activity merges also preserve monotonic attention_cursor on the same epoch.
    const cached = data({ items: [advanced], has_more: false });
    const polled = mergeSessionFirstPage(cached, {
      items: [session('target', '2026-01-01T00:00:10.000Z', { attention_cursor: { epoch: 'ep-1', seq: 4 } })],
      has_more: false,
    });
    expect(polled?.pages[0]?.items[0]?.attention_cursor).toEqual({ epoch: 'ep-1', seq: 8 });

    const activity = mergeSessionActivity(
      polled,
      session('target', '2026-01-01T00:00:20.000Z', { attention_cursor: { epoch: 'ep-1', seq: 6 } }),
    );
    expect(activity?.pages[0]?.items[0]?.attention_cursor).toEqual({ epoch: 'ep-1', seq: 8 });
  });
});

describe('dedupeSessions', () => {
  it('drops rows that a fresher page 1 pulled up from an older page', () => {
    const merged = mergeSessionFirstPage(
      data(page(['s3', 's2'], true), page(['s1'], false)),
      page(['s1', 's4', 's3'], true),
    );
    // s1 was bumped into page 1; its stale copy on page 2 must not duplicate.
    expect(dedupeSessions(merged).map((s) => s.id)).toEqual(['s1', 's4', 's3', 's2']);
  });

  it('returns every row in order when pages do not overlap', () => {
    const merged = data(page(['s3', 's2'], true), page(['s1'], false));
    expect(dedupeSessions(merged).map((s) => s.id)).toEqual(['s3', 's2', 's1']);
  });
});

describe('session pin', () => {
  it('reads the pin flag from session metadata', () => {
    const pinned = session('s1', '2026-01-01T00:00:00.000Z', {
      metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true },
    });
    expect(isPinnedSession(pinned)).toBe(true);
    expect(isPinnedSession(session('s2', '2026-01-01T00:00:00.000Z'))).toBe(false);
  });

  it('builds a pin patch that preserves the cwd and existing custom metadata', () => {
    const withExtra = session('s1', '2026-01-01T00:00:00.000Z', {
      metadata: { cwd: 'C:/tmp', 'other.key': 1 },
    });
    expect(pinMetadataPatch(withExtra, true)).toEqual({ cwd: 'C:/tmp', 'other.key': 1, [SESSION_PIN_META_KEY]: true });
    // Unpin drops the flag but keeps cwd + every other custom key so the
    // patch is never empty (the v1 route skips empty metadata patches).
    expect(pinMetadataPatch(withExtra, false)).toEqual({ cwd: 'C:/tmp', 'other.key': 1 });
  });
});

describe('arrangePinnedFirst', () => {
  it('floats pinned sessions above unpinned, newest first within each tier', () => {
    const a = session('a', '2026-01-02T00:00:00.000Z');
    const b = session('b', '2026-01-03T00:00:00.000Z', { metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true } });
    const c = session('c', '2026-01-04T00:00:00.000Z');
    const d = session('d', '2026-01-01T00:00:00.000Z', { metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true } });
    expect(arrangePinnedFirst([a, b, c, d]).map((s) => s.id)).toEqual(['b', 'd', 'c', 'a']);
  });
});

describe('sortSessionItems', () => {
  const pinnedNew = session('pin-new', '2026-01-04T00:00:00.000Z', { metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true } });
  const pinnedOld = session('pin-old', '2026-01-01T00:00:00.000Z', { metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true } });
  const newer = session('z-newer', '2026-01-03T00:00:00.000Z');
  const older = session('a-older', '2026-01-02T00:00:00.000Z');

  it('sorts by most-recently-updated for the unpinned remainder (pinned still first)', () => {
    expect(sortSessionItems([older, pinnedOld, newer, pinnedNew], 'updated-desc').map((s) => s.id)).toEqual([
      'pin-new', 'pin-old', 'z-newer', 'a-older',
    ]);
  });

  it('sorts by least-recently-updated for the unpinned remainder', () => {
    expect(sortSessionItems([older, pinnedOld, newer, pinnedNew], 'updated-asc').map((s) => s.id)).toEqual([
      'pin-new', 'pin-old', 'a-older', 'z-newer',
    ]);
  });

  it('sorts by title (case/base-insensitive, numeric-aware) with a deterministic tie-break', () => {
    const bb = session('bb', '2026-01-02T00:00:00.000Z', { title: 'Beta' });
    const aa = session('aa', '2026-01-02T00:00:00.000Z', { title: 'alpha' });
    const n10 = session('n10', '2026-01-02T00:00:00.000Z', { title: 'Item 10' });
    const n2 = session('n2', '2026-01-02T00:00:00.000Z', { title: 'Item 2' });
    expect(sortSessionItems([bb, n10, aa, n2], 'title').map((s) => s.title)).toEqual([
      'alpha', 'Beta', 'Item 2', 'Item 10',
    ]);
  });
});

function workspace(id: string, name: string): Workspace {
  return {
    id,
    root: `C:/${name}`,
    name,
    created_at: '2026-01-01T00:00:00.000Z',
    last_opened_at: '2026-01-02T00:00:00.000Z',
    session_count: 0,
    pinned: false,
    isGit: false,
  };
}

/** Exactly the fields the catalog route sends: no `session_count` / `isGit`. */
function catalogEntryOf(workspace: Workspace): WorkspaceCatalogEntry {
  return {
    id: workspace.id,
    root: workspace.root,
    name: workspace.name,
    created_at: workspace.created_at,
    last_opened_at: workspace.last_opened_at,
    pinned: workspace.pinned,
  };
}

describe('groupSessionsByWorkspace', () => {
  const wa = workspace('wd_a_000000000000', 'Alpha');
  const wb = workspace('wd_b_000000000000', 'Beta');
  const wc = workspace('wd_c_000000000000', 'Gamma');

  it('groups by workspace following the workspaces-list order', () => {
    const groups = groupSessionsByWorkspace(
      [
        session('s2', '2026-01-03T00:00:00.000Z', { workspace_id: wb.id }),
        session('s1', '2026-01-03T00:00:00.000Z', { workspace_id: wa.id }),
      ],
      [wc, wa, wb],
    );
    expect(groups.map((g) => g.key)).toEqual([wa.id, wb.id]);
    expect(groups.map((g) => g.label)).toEqual(['Alpha', 'Beta']);
    expect(groups[0]!.items.map((s) => s.id)).toEqual(['s1']);
    expect(groups[1]!.items.map((s) => s.id)).toEqual(['s2']);
  });

  it('buckets unknown or missing workspace_ids into an ungrouped trailing bucket', () => {
    const unknown = session('unknown', '2026-01-03T00:00:00.000Z', { workspace_id: 'wd_gone_000000000000' });
    const missing = session('missing', '2026-01-03T00:00:00.000Z', { workspace_id: '' });
    const groups = groupSessionsByWorkspace(
      [missing, unknown, session('known', '2026-01-03T00:00:00.000Z', { workspace_id: wa.id })],
      [wa],
      (w) => w.name,
      'Ungrouped',
    );
    expect(groups.map((g) => g.key)).toEqual([wa.id, WORKSPACE_UNGROUPED_KEY]);
    expect(groups[1]!.label).toBe('Ungrouped');
    // Item order inside the bucket is preserved as given.
    expect(groups[1]!.items.map((s) => s.id)).toEqual(['missing', 'unknown']);
  });

  it('omits workspaces that have no rows', () => {
    const groups = groupSessionsByWorkspace(
      [session('s1', '2026-01-03T00:00:00.000Z', { workspace_id: wa.id })],
      [wa, wb],
    );
    expect(groups.map((g) => g.key)).toEqual([wa.id]);
  });

  it('pulls pinned rows into one leading global bucket when a pinned label is given', () => {
    const pinned = session('pinned', '2026-01-03T00:00:00.000Z', {
      workspace_id: wb.id,
      metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true },
    });
    const groups = groupSessionsByWorkspace(
      [pinned, session('plain', '2026-01-03T00:00:00.000Z', { workspace_id: wa.id })],
      [wa, wb],
      (w) => w.name,
      'Ungrouped',
      'Pinned',
    );
    expect(groups.map((g) => g.key)).toEqual(['pinned', wa.id]);
    expect(groups[0]!.items.map((s) => s.id)).toEqual(['pinned']);
  });

  it('keeps pinned rows inside their workspace bucket without a pinned label', () => {
    const pinned = session('pinned', '2026-01-03T00:00:00.000Z', {
      workspace_id: wb.id,
      metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true },
    });
    const groups = groupSessionsByWorkspace([pinned], [wa, wb]);
    expect(groups.map((g) => g.key)).toEqual([wb.id]);
  });

  it('groups and labels a metadata-only catalog listing exactly like full workspaces', () => {
    const rows = [
      session('s2', '2026-01-03T00:00:00.000Z', { workspace_id: wb.id }),
      session('s1', '2026-01-03T00:00:00.000Z', { workspace_id: wa.id }),
    ];
    const list = [wc, wa, wb];
    const catalog = list.map((entry) => catalogEntryOf(entry));
    const full = groupSessionsByWorkspace(rows, list);
    const fromCatalog = groupSessionsByWorkspace(rows, catalog);
    expect(fromCatalog.map((group) => [group.key, group.label, group.items.map((s) => s.id)]))
      .toEqual(full.map((group) => [group.key, group.label, group.items.map((s) => s.id)]));
    expect(fromCatalog.map((group) => [group.key, group.label])).toEqual([[wa.id, 'Alpha'], [wb.id, 'Beta']]);
  });

  it('resolves labels through the caller own element type', () => {
    const rows = [wa, wb].map((entry) => ({ id: entry.id, name: entry.name, label: `${entry.name} ~ ${entry.root}` }));
    const groups = groupSessionsByWorkspace(
      [session('s1', '2026-01-03T00:00:00.000Z', { workspace_id: wa.id })],
      rows,
      (row) => row.label,
      'Ungrouped',
    );
    expect(groups.map((group) => [group.key, group.label])).toEqual([[wa.id, `${wa.name} ~ ${wa.root}`]]);
  });
});

describe('groupSessionsByTime', () => {
  // Local noon so the calendar-day boundaries below land the same way in every
  // timezone (February carries no DST transition).
  const now = new Date(2026, 1, 15, 12, 0, 0).getTime();
  const DAY = 24 * 60 * 60 * 1000;
  /** `hoursAgo` from local noon, so day offsets stay inside the intended date. */
  const iso = (hoursAgo: number) => new Date(now - hoursAgo * 60 * 60 * 1000).toISOString();

  it('buckets sessions into calendar-day groups and omits empty buckets', () => {
    const groups = groupSessionsByTime(
      [
        session('this-morning', iso(6)),
        session('yesterday', iso(24)),
        session('this-week', iso(24 * 5)),
        session('this-month', iso(24 * 20)),
        session('old', iso(24 * 60)),
        session('bad-date', 'not-a-date'),
      ],
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(['today', 'yesterday', 'week', 'month', 'older']);
    expect(groups[0]!.items.map((s) => s.id)).toEqual(['this-morning']);
    expect(groups[1]!.items.map((s) => s.id)).toEqual(['yesterday']);
    expect(groups[2]!.items.map((s) => s.id)).toEqual(['this-week']);
    expect(groups[3]!.items.map((s) => s.id)).toEqual(['this-month']);
    expect(groups[4]!.items.map((s) => s.id)).toEqual(['old', 'bad-date']);
  });

  it('splits on the calendar boundary, not on a rolling 24 hours', () => {
    // 13 hours back from local noon is 23:00 the previous date.
    const groups = groupSessionsByTime([session('late-last-night', iso(13))], now);
    expect(groups.map((g) => g.key)).toEqual(['yesterday']);
  });

  it('keeps the week bucket at seven calendar days and the month bucket at thirty', () => {
    const localMidnight = new Date(now);
    localMidnight.setHours(0, 0, 0, 0);
    const dayStart = (offset: number) => new Date(localMidnight.getTime() - offset * DAY).toISOString();
    const groups = groupSessionsByTime(
      [
        session('sixth-day', dayStart(6)),
        session('seventh-day', dayStart(7)),
        session('day-29', dayStart(29)),
        session('day-30', dayStart(30)),
      ],
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(['week', 'month', 'older']);
    expect(groups[0]!.items.map((s) => s.id)).toEqual(['sixth-day']);
    expect(groups[1]!.items.map((s) => s.id)).toEqual(['seventh-day', 'day-29']);
    expect(groups[2]!.items.map((s) => s.id)).toEqual(['day-30']);
  });

  it('puts pinned sessions in their own leading group regardless of age', () => {
    const pinned = session('pinned', iso(24 * 90), { metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true } });
    const groups = groupSessionsByTime([session('recent', iso(2)), pinned], now);
    expect(groups[0]!.key).toBe('pinned');
    expect(groups[0]!.items.map((s) => s.id)).toEqual(['pinned']);
  });

  it('uses the localized labels when given and bare keys otherwise', () => {
    const groups = groupSessionsByTime([session('today', iso(1))], now, { today: '今天' });
    expect(groups[0]!.label).toBe('今天');
    expect(groupSessionsByTime([session('today', iso(1))], now)[0]!.label).toBe('today');
  });
});

describe('sessionStatusOf / filterSessions', () => {
  const running = session('running', '2026-01-03T00:00:00.000Z', { busy: true, executing: true, workspace_id: 'ws-a' });
  const waiting = session('waiting', '2026-01-03T00:00:00.000Z', { busy: true, executing: true, pending_interaction: 'approval', workspace_id: 'ws-b' } as Partial<Session>);
  const idle = session('idle', '2026-01-02T00:00:00.000Z', { workspace_id: 'ws-a' });
  const settledBusy = session('settled-busy', '2026-01-02T00:00:00.000Z', { busy: true, executing: false, workspace_id: 'ws-a' });
  const archived = session('archived', '2026-01-01T00:00:00.000Z', { archived: true, workspace_id: 'ws-b' } as Partial<Session>);
  const all = [running, waiting, idle, archived];
  const none = { status: [], workspaces: [], archived: 'hide' } as const;

  it('reads a pending interaction as needs-me ahead of busy', () => {
    expect([running, waiting, idle].map(sessionStatusOf)).toEqual(['running', 'needs-me', 'idle']);
  });

  it('filters cleanup separately from ordinary running and idle', () => {
    const cleanup = { ...settledBusy, cleanup_pending: true };
    expect(sessionStatusOf(cleanup)).toBe('cleanup-pending');
    expect(sessionStatusOf({ ...cleanup, pending_interaction: 'question' })).toBe('needs-me');
    expect(filterSessions([cleanup], { ...none, status: ['running', 'idle'] })).toEqual([]);
    expect(filterSessions([cleanup], { ...none, status: ['cleanup-pending'] })).toEqual([cleanup]);
  });

  it('does not color or filter queued work as currently running', () => {
    expect(sessionStatusOf(settledBusy)).toBe('idle');
    expect(filterSessions([settledBusy], { ...none, status: ['running'] })).toEqual([]);
  });

  it('hides archived rows by default, includes them, or shows only them', () => {
    expect(filterSessions(all, none).map((s) => s.id)).toEqual(['running', 'waiting', 'idle']);
    expect(filterSessions(all, { ...none, archived: 'include' })).toHaveLength(4);
    expect(filterSessions(all, { ...none, archived: 'only' }).map((s) => s.id)).toEqual(['archived']);
  });

  it('hides private rows by default, includes them, or shows only them', () => {
    const priv = session('private-1', '2026-01-04T00:00:00.000Z', { private: true, workspace_id: 'ws-a' });
    const withPrivate = [priv, ...all];
    expect(filterSessions(withPrivate, none).map((s) => s.id)).toEqual(['running', 'waiting', 'idle']);
    expect(filterSessions(withPrivate, { ...none, private: 'include' }).map((s) => s.id)).toEqual(['private-1', 'running', 'waiting', 'idle']);
    expect(filterSessions(withPrivate, { ...none, private: 'only' }).map((s) => s.id)).toEqual(['private-1']);
  });

  it('ORs within a dimension and ANDs across dimensions', () => {
    expect(filterSessions(all, { ...none, status: ['running', 'needs-me'] }).map((s) => s.id)).toEqual(['running', 'waiting']);
    expect(filterSessions(all, { ...none, status: ['running', 'needs-me'], workspaces: ['ws-a'] }).map((s) => s.id)).toEqual(['running']);
  });

  it('reports whether any filter narrows the list', () => {
    expect(hasActiveSessionFilters(none)).toBe(false);
    expect(hasActiveSessionFilters({ ...none, archived: 'include' })).toBe(true);
    expect(hasActiveSessionFilters({ ...none, private: 'include' })).toBe(true);
    expect(hasActiveSessionFilters({ ...none, private: 'only' })).toBe(true);
    expect(hasActiveSessionFilters({ ...none, workspaces: ['ws-a'] })).toBe(true);
  });
});

describe('created sort order', () => {
  it('sorts by creation time, newest first', () => {
    const first = session('first', '2026-01-09T00:00:00.000Z', { created_at: '2026-01-01T00:00:00.000Z' });
    const second = session('second', '2026-01-02T00:00:00.000Z', { created_at: '2026-01-05T00:00:00.000Z' });
    expect(sortSessionItems([first, second], 'created-desc').map((s) => s.id)).toEqual(['second', 'first']);
    expect(isSessionSortOrder('created-desc')).toBe(true);
    expect(isSessionSortOrder('nope')).toBe(false);
  });
});

describe('complete pinned set', () => {
  const pin = { metadata: { cwd: 'C:/tmp', [SESSION_PIN_META_KEY]: true } };

  it('adds pinned sessions the loaded pages have not reached, once, and only while still pinned', () => {
    const loaded = data({ items: [session('a', '2026-01-03T00:00:00.000Z', pin), session('b', '2026-01-02T00:00:00.000Z')], has_more: true });
    const pinned = data({ items: [
      session('a', '2026-01-03T00:00:00.000Z', pin),
      session('old', '2025-01-01T00:00:00.000Z', pin),
      session('stale', '2025-01-01T00:00:00.000Z'),
    ], has_more: false });
    expect(withPinnedSessions(loaded, pinned).map((s) => s.id)).toEqual(['a', 'b', 'old']);
    expect(withPinnedSessions(loaded, undefined).map((s) => s.id)).toEqual(['a', 'b']);
  });

  it('drains every page of the pinned read into one terminal page', async () => {
    const calls: (string | undefined)[] = [];
    const result = await readAllSessionPages(async (cursor) => {
      calls.push(cursor);
      return cursor === undefined ? { ...page(['p1', 'p2'], true), next_cursor: 'p2' } : page(['p3'], false);
    });
    expect(calls).toEqual([undefined, 'p2']);
    expect(dedupeSessions(result).map((s) => s.id)).toEqual(['p1', 'p2', 'p3']);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.has_more).toBe(false);
  });
});


describe('poll boundary coverage', () => {
  it('keeps all 100 loaded sessions after two new head rows and retains the last load-more cursor', () => {
    const ids = Array.from({ length: 100 }, (_, index) => `s${String(index + 1).padStart(3, '0')}`);
    const old: SessionListData = { pages: [{ ...page(ids.slice(0, 50), true), next_cursor: 's050' }, { ...page(ids.slice(50), true), next_cursor: 's100' }], pageParams: [undefined, 's050'] };
    const merged = mergeSessionFirstPage(old, { ...page(['new-a', 'new-b', ...ids.slice(0, 48)], true), next_cursor: 's048' });
    expect(dedupeSessions(merged).map((entry) => entry.id)).toEqual(['new-a', 'new-b', ...ids]);
    expect(merged?.pages.at(-1)?.next_cursor).toBe('s100');
    expect(merged?.pages[0]?.next_cursor).toBe('s050');
    expect(merged?.pageParams).toEqual([undefined, 's050']);
    const again = mergeSessionFirstPage(merged, { ...page(['new-a', 'new-b', ...ids.slice(0, 48)], true), next_cursor: 's048' });
    expect(dedupeSessions(again).map((entry) => entry.id)).toEqual(['new-a', 'new-b', ...ids]);
  });

  it('reads only the head when overlapping, and bridges a fully displaced head with the same reader', async () => {
    const { readSessionFirstPage } = await import('./sessionList');
    const old = data(page(['s3', 's2'], true), page(['s1'], false));
    const calls: (string | undefined)[] = [];
    const read = async (cursor?: string) => {
      calls.push(cursor);
      return cursor === undefined ? { ...page(['new-b', 'new-a'], true), next_cursor: 'new-a' } : { ...page(['s3', 's2'], true), next_cursor: 's2' };
    };
    const first = await readSessionFirstPage(read, old);
    expect(calls).toEqual([undefined, 'new-a']);
    expect(dedupeSessions(mergeSessionFirstPage(old, first)).map((entry) => entry.id)).toEqual(['new-b', 'new-a', 's3', 's2', 's1']);
    calls.length = 0;
    await readSessionFirstPage(read, data(page(['new-a'], true)));
    expect(calls).toEqual([undefined]);
  });

  it('stops a displaced-head bridge on scope cancellation before any later page or merge', async () => {
    const { readSessionFirstPage } = await import('./sessionList');
    const controller = new AbortController();
    const old = data(page(['s3', 's2'], true), page(['s1'], false));
    const calls: (string | undefined)[] = [];
    const read = async (cursor?: string) => {
      calls.push(cursor);
      controller.abort();
      return { ...page(['new-b', 'new-a'], true), next_cursor: 'new-a' };
    };
    await expect(readSessionFirstPage(read, old, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual([undefined]);
    expect(dedupeSessions(old).map((entry) => entry.id)).toEqual(['s3', 's2', 's1']);
    await expect(readSessionFirstPage(read, old, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual([undefined]);
  });

  it('drops absent cached rows only when the refreshed head is complete', () => {
    const merged = mergeSessionFirstPage(data(page(['deleted', 's2'], true), page(['s1'], false)), page(['s2'], false));
    expect(dedupeSessions(merged).map((entry) => entry.id)).toEqual(['s2']);
    expect(merged?.pageParams).toEqual([undefined]);
  });
});


describe('adjacentRunningSession', () => {
  const entries = [
    session('idle-pin', '2026-10-06', { metadata: { cwd: 'C:/example', 'kiki.pinned': true } }),
    ...['c', 'a', 'b'].map((id) => session(id, '2026-10-06', { busy: true, executing: true })),
    session('waiting', '2026-10-06', { pending_interaction: 'approval' }),
  ];
  it('cycles all three running threads in both directions, never idle/pinned/waiting-only rows', () => {
    expect(['a', 'b', 'c'].map((id) => adjacentRunningSession(entries, id, 1))).toEqual(['b', 'c', 'a']);
    expect(['a', 'b', 'c'].map((id) => adjacentRunningSession(entries, id, -1))).toEqual(['c', 'a', 'b']);
    expect(adjacentRunningSession(entries, 'idle-pin', 1)).toBe('a');
    expect(adjacentRunningSession(entries, undefined, -1)).toBe('c');
  });
  it('uses creation order rather than list order, pins, updates or pending-interaction priority', () => {
    const changed = entries.map((entry) => entry.id === 'b' ? { ...entry, created_at: '2026-10-06', pending_interaction: 'question' as const, metadata: { 'kiki.pinned': true } } : entry);
    expect(adjacentRunningSession(changed.toReversed(), undefined, 1)).toBe('b');
    expect(adjacentRunningSession(changed, 'b', 1)).toBe('a');
  });
  it('reflects completed/newly-running threads and safely handles zero/one candidate', () => {
    expect(adjacentRunningSession([], 'a', 1)).toBeUndefined();
    const changed = entries.map((entry) => ({ ...entry, busy: entry.id === 'waiting', executing: entry.id === 'waiting' }));
    expect(adjacentRunningSession(changed, 'a', 1)).toBe('waiting');
    expect(adjacentRunningSession(changed, 'waiting', -1)).toBe('waiting');
    expect(adjacentRunningSession(entries.map((entry) => ({ ...entry, busy: false, executing: false })), 'a', -1)).toBeUndefined();
  });
});

describe('session notification policy metadata', () => {
  it('resolves all / urgent / off (including legacy boolean false) and defaults to all', () => {
    expect(sessionNotificationMode({ metadata: { cwd: '/w' } })).toBe('all');
    expect(sessionNotificationMode({ metadata: { cwd: '/w', [SESSION_NOTIFICATION_MODE_META_KEY]: 'all' } })).toBe('all');
    expect(sessionNotificationMode({ metadata: { cwd: '/w', [SESSION_NOTIFICATION_MODE_META_KEY]: 'urgent' } })).toBe('urgent');
    expect(sessionNotificationMode({ metadata: { cwd: '/w', [SESSION_NOTIFICATION_MODE_META_KEY]: 'off' } })).toBe('off');
    expect(sessionNotificationMode({ metadata: { cwd: '/w', [SESSION_NOTIFICATION_MODE_META_KEY]: false } })).toBe('off');
    expect(sessionNotificationMode({ metadata: { cwd: '/w', [SESSION_NOTIFICATION_MODE_META_KEY]: 'unknown' } })).toBe('all');
    expect(toggleMutedNotificationMode('all')).toBe('off');
    expect(toggleMutedNotificationMode('urgent')).toBe('all');
    expect(toggleMutedNotificationMode('off')).toBe('all');
  });

  it('builds notification metadata patches while preserving user keys and stripping reserved group keys', () => {
    const base = session('patrol', '2026-10-06T00:00:00.000Z', {
      metadata: {
        cwd: '/w/patrol',
        [SESSION_PIN_META_KEY]: true,
        'kiki.group_id': 'grp_1',
        'kiki.group_detached': true,
        'kiki.group_gen': 3,
        'kiki.group_origin': { home_id: 'h1', host_id: 'host1' },
      },
    });
    const muted = notificationMetadataPatch(base, 'off');
    expect(muted).toEqual({
      cwd: '/w/patrol',
      [SESSION_PIN_META_KEY]: true,
      [SESSION_NOTIFICATION_MODE_META_KEY]: 'off',
    });

    const urgent = notificationMetadataPatch({ ...base, metadata: muted as Session['metadata'] }, 'urgent');
    expect(urgent).toEqual({
      cwd: '/w/patrol',
      [SESSION_PIN_META_KEY]: true,
      [SESSION_NOTIFICATION_MODE_META_KEY]: 'urgent',
    });

    const restored = notificationMetadataPatch({ ...base, metadata: urgent as Session['metadata'] }, 'all');
    expect(restored).toEqual({
      cwd: '/w/patrol',
      [SESSION_PIN_META_KEY]: true,
    });
    expect(Object.hasOwn(restored, SESSION_NOTIFICATION_MODE_META_KEY)).toBe(false);
  });
});
