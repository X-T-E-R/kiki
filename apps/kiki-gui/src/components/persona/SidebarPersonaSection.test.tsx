// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PersonaSessionHeadsQuery, Session } from '@kiki/protocol';
import {
  conversationSeenSnapshot,
  encodeConversationRef,
  resetConversationSeen,
  resetLayoutPreferencesForTests,
  resetSessionSeen,
  sessionSeenSnapshot,
  writeLayoutPreferences,
} from '@kiki/session-core/settings';

import { I18nProvider } from '../../i18n';
import { BOTS_QUERY_KEY } from '../../lib/botRooms';
import { ConnectionContext, type ConnectionValue } from '../../state/connection';
import { DirtyGuardContext, type DirtyGuardValue } from '../dirtyGuard';
import { PERSONAS_QUERY_KEY } from './usePersonas';
import { buildPersonaDirectory, type PersonaDirectoryEntry } from './usePersonaDirectory';
import {
  SIDEBAR_PERSONA_INLINE_THREAD_LIMIT,
  SIDEBAR_PERSONA_ORDER_KEY,
  SIDEBAR_PERSONA_PREVIEW_LIMIT,
  SidebarPersonaSection,
  orderSidebarPersonas,
  reorderPersonaIds,
} from './SidebarPersonaSection';
import { personaSwitcherQueryKey, type PersonaSessionHeadsMap } from './usePersonaSwitcherConversations';

const navigate = vi.fn();
const directory = { entries: [] as PersonaDirectoryEntry[] };
const listPersonas = vi.fn(async () => directory.entries);
const listWorkspaceCatalog = vi.fn(async () => ({ items: [] }));
const listSessions = vi.fn(async (_params?: { persona?: string }) => ({ items: [] as unknown[], has_more: false }));
const listPersonaSessionHeads = vi.fn(async (_params?: PersonaSessionHeadsQuery): Promise<PersonaSessionHeadsMap> => ({}));
const updatePersona = vi.fn(async (_id: string, patch: { pinned?: boolean; hidden?: boolean }) => ({
  version: 1 as const,
  archived: false,
  pinned: patch.pinned,
  hidden: patch.hidden,
}));
const updateSessionProfile = vi.fn(async (id: string, body: Record<string, unknown>) => ({ id, ...body }));
const archiveSession = vi.fn(async () => undefined);
const testConnection = {
  client: {
    listPersonas,
    listWorkspaceCatalog,
    listSessions,
    listPersonaSessionHeads,
    updatePersona,
    updateSessionProfile,
    archiveSession,
    klient: {
      rest: {
        bots: { list: async () => [] },
        rooms: { create: vi.fn() },
      },
    },
  },
  scopeId: 'local',
  spaceKey: 'local:test',
} as unknown as ConnectionValue;
const testDirtyGuard: DirtyGuardValue = {
  dirty: false,
  reportDirty: () => {},
  navigate,
};

const mounted: Root[] = [];
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
beforeAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = false; });
beforeEach(() => {
  localStorage.clear();
  resetLayoutPreferencesForTests();
  resetSessionSeen();
  resetConversationSeen();
  navigate.mockReset();
  directory.entries = [];
  listSessions.mockReset().mockResolvedValue({ items: [] as unknown[], has_more: false });
  listPersonaSessionHeads.mockReset().mockResolvedValue({});
  updatePersona.mockClear();
  updateSessionProfile.mockClear();
  archiveSession.mockClear();
});
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => { root.unmount(); });
  document.body.replaceChildren();
});

function persona(patch: Partial<PersonaDirectoryEntry> = {}): PersonaDirectoryEntry {
  return {
    id: 'xiao-you', name: '小柚', revision: 'revision-1', archived: false,
    homeSessionId: undefined, pinned: false, hidden: false,
    life: 'idle', unreadCount: 0, unreadSessionIds: [],
    ...patch,
  } as PersonaDirectoryEntry;
}

function session(patch: Partial<Session> & Pick<Session, 'id'>): Session {
  return {
    title: patch.id, workspace_id: 'ws_a', created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-02T10:00:00Z', metadata: { cwd: '/a' }, busy: false, last_seq: 1,
    ...patch,
  } as Session;
}

/** A conversation the persona owns, the way the server binds one. */
function hers(patch: Partial<Session> & Pick<Session, 'id'>, personaId = 'xiao-you'): Session {
  const base = session(patch);
  return { ...base, metadata: { ...base.metadata, bot_persona_id: personaId } } as Session;
}

async function render(
  sessions: readonly Session[] = [],
  activeSessionId?: string,
  initialPath = '/',
  seen: Record<string, number> = {},
  customQueryClient?: QueryClient,
  scopeOverride?: string,
) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(root);
  const queryClient = customQueryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData([...PERSONAS_QUERY_KEY, { includeArchived: false }], directory.entries);
  queryClient.setQueryData(BOTS_QUERY_KEY, []);
  const connectionValue = scopeOverride === undefined
    ? testConnection
    : ({ ...testConnection, scopeId: scopeOverride, spaceKey: scopeOverride } as unknown as ConnectionValue);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient },
      createElement(ConnectionContext.Provider, { value: connectionValue },
        createElement(DirtyGuardContext.Provider, { value: testDirtyGuard },
          createElement(I18nProvider, null,
            createElement(MemoryRouter, { initialEntries: [initialPath] },
              createElement(SidebarPersonaSection, {
                sessions, activeSessionId, seen, workspaceOptions: [], rooms: [{ id: 'room_alpha', title: '发布协作室' } as never],
              })))))));
  });
  return container;
}

async function flush() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await act(async () => { await new Promise((done) => { setTimeout(done, 0); }); });
  }
}

function rowIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('[data-sidebar-persona-row]')].map(
    (row) => row.dataset['sidebarPersonaRow'] ?? '',
  );
}

function subthreadIds(container: HTMLElement, personaId = 'xiao-you'): string[] {
  return [...container.querySelectorAll<HTMLElement>(`[data-persona-subthreads="${personaId}"] [data-persona-subthread]`)].map(
    (el) => el.dataset['personaSubthread'] ?? '',
  );
}

describe('the sidebar persona group', () => {
  it('keeps fixed alphabetical name order by default (never jumping on activity/unread/active), switches cleanly to activity time order, hides hidden entries, and keeps inline rows free of tagline clutter', async () => {
    directory.entries = [
      persona({ id: 'zhou', name: '小周', title: '超长设定副标题不应挤占折叠单行空间' }),
      persona({ id: 'you', name: '小柚', pinned: true }),
      persona({ id: 'gui', name: '小桂', hidden: true }),
      persona({ id: 'dou', name: '豆豆', homeSessionId: 'active_home' }),
    ];
    const items = [
      hers({ id: 's_zhou', updated_at: new Date(10_000).toISOString(), last_seq: 0 }, 'zhou'),
      hers({ id: 's_you_wait', pending_interaction: 'approval', updated_at: new Date(9_000).toISOString(), last_seq: 2 }, 'you'),
      hers({ id: 's1', updated_at: new Date(8_000).toISOString(), last_seq: 2 }, 'you'),
      hers({ id: 's2', updated_at: new Date(7_000).toISOString(), last_seq: 2 }, 'you'),
      hers({ id: 'active_home', updated_at: new Date(5_000).toISOString(), last_seq: 0 }, 'dou'),
    ];
    const container = await render(items, 'active_home');
    // Default `'name'` mode: strict fixed locale-aware name order (豆豆 < 小柚 < 小周), never jumping for newest timestamp on 小周.
    expect(rowIds(container)).toEqual(['dou', 'you', 'zhou']);
    const zhouPrimary = container.querySelector<HTMLButtonElement>('[data-persona-primary="zhou"]')!;
    expect(zhouPrimary.textContent).toContain('小周');
    expect(zhouPrimary.textContent).not.toContain('超长设定副标题');
    expect(zhouPrimary.getAttribute('title')).toContain('超长设定副标题不应挤占折叠单行空间');

    // Switching via sort popover to `'activity'` sorts descending by latest trigger/activity timestamp.
    const sortTrigger = container.querySelector<HTMLButtonElement>('[data-persona-sort-trigger]')!;
    expect(sortTrigger.dataset['personaSortCurrent']).toBe('name');
    await act(async () => { sortTrigger.click(); });
    const activityOpt = document.body.querySelector<HTMLButtonElement>('[data-persona-sort-option="activity"]')!;
    expect(activityOpt).not.toBeNull();
    await act(async () => { activityOpt.click(); });
    expect(rowIds(container)).toEqual(['zhou', 'you', 'dou']);
  });

  it('reorders personas via drag-and-drop and Alt+Arrow keys, auto-switches from activity mode on drag, persists in localStorage, and resets to alphabetical order', async () => {
    expect(reorderPersonaIds(['zhou', 'you', 'dou'], 'dou', 'zhou', 'before')).toEqual(['dou', 'zhou', 'you']);
    expect(orderSidebarPersonas([
      persona({ id: 'zhou', name: '小周' }),
      persona({ id: 'you', name: '小柚' }),
      persona({ id: 'dou', name: '豆豆' }),
    ], ['dou', 'zhou'])).toMatchObject([{ id: 'dou' }, { id: 'zhou' }, { id: 'you' }]);

    directory.entries = [
      persona({ id: 'zhou', name: '小周' }),
      persona({ id: 'you', name: '小柚' }),
      persona({ id: 'dou', name: '豆豆' }),
    ];
    const container = await render();
    expect(rowIds(container)).toEqual(['dou', 'you', 'zhou']);

    const sourceRow = container.querySelector<HTMLElement>('[data-sidebar-persona-row="zhou"]')!;
    const targetRow = container.querySelector<HTMLElement>('[data-sidebar-persona-row="dou"]')!;
    vi.spyOn(targetRow, 'getBoundingClientRect').mockReturnValue({
      top: 100, bottom: 132, left: 0, right: 240, width: 240, height: 32, x: 0, y: 100, toJSON: () => ({}),
    });

    const store = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: 'all',
      dropEffect: 'move',
      setData: (type: string, val: string) => { store.set(type, val); },
      getData: (type: string) => store.get(type) ?? '',
    };

    await act(async () => {
      const startEvt = new Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(startEvt, 'dataTransfer', { value: dataTransfer });
      sourceRow.dispatchEvent(startEvt);
    });
    await act(async () => {
      const overEvt = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 104 });
      Object.defineProperty(overEvt, 'dataTransfer', { value: dataTransfer });
      targetRow.dispatchEvent(overEvt);
    });
    expect(targetRow.querySelector('[data-persona-drop-indicator="before"]')).not.toBeNull();

    await act(async () => {
      const dropEvt = new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 104 });
      Object.defineProperty(dropEvt, 'dataTransfer', { value: dataTransfer });
      targetRow.dispatchEvent(dropEvt);
    });

    expect(rowIds(container)).toEqual(['zhou', 'dou', 'you']);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_PERSONA_ORDER_KEY) ?? '[]')).toEqual(['zhou', 'dou', 'you']);

    // Keyboard Alt+ArrowDown moves 'zhou' after 'dou' and persists.
    const movedRow = container.querySelector<HTMLElement>('[data-sidebar-persona-row="zhou"]')!;
    await act(async () => {
      movedRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
    });
    expect(rowIds(container)).toEqual(['dou', 'zhou', 'you']);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_PERSONA_ORDER_KEY) ?? '[]')).toEqual(['dou', 'zhou', 'you']);

    // Remounting reads the persisted order.
    const remounted = await render();
    expect(rowIds(remounted)).toEqual(['dou', 'zhou', 'you']);

    // Resetting custom order from the sort popover restores pure alphabetical name order.
    await act(async () => { remounted.querySelector<HTMLButtonElement>('[data-persona-sort-trigger]')!.click(); });
    const resetBtn = document.body.querySelector<HTMLButtonElement>('[data-persona-sort-reset]')!;
    expect(resetBtn).not.toBeNull();
    await act(async () => { resetBtn.click(); });
    expect(rowIds(remounted)).toEqual(['dou', 'you', 'zhou']);
    expect(localStorage.getItem(SIDEBAR_PERSONA_ORDER_KEY)).toBeNull();
  });

  it('says nothing when there are no personas: the primary nav owns that address', async () => {
    const container = await render();
    expect(container.querySelector('[data-sidebar-personas]')).toBeNull();
  });

  it('switches directly to the most recent active conversation when clicking a persona row, or /p/:id/daily when zero threads exist', async () => {
    directory.entries = [persona({ id: 'dou-dou', name: '豆豆', homeSessionId: undefined })];
    const emptyContainer = await render([]);
    await act(async () => { emptyContainer.querySelector<HTMLElement>('[data-persona-primary="dou-dou"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/dou-dou/daily');

    navigate.mockClear();
    const container = await render([
      hers({ id: 'room_member_1', updated_at: '2026-10-02T08:00:00Z', metadata: { cwd: '/a', room_persona_id: 'dou-dou', room_member_of: 'room_alpha' }, last_seq: 0 }, 'dou-dou'),
      hers({ id: 'topic_1', title: '豆豆 · 支线改稿', updated_at: '2026-10-02T12:00:00Z', last_seq: 0 }, 'dou-dou'),
    ]);
    const primary = container.querySelector<HTMLElement>('[data-persona-primary="dou-dou"]')!;
    await act(async () => { primary.click(); });
    expect(navigate).toHaveBeenCalledWith('/s/topic_1');

    // Extra threads remain reachable through the plain chevron switcher popover (no inline tree expansion).
    const toggle = container.querySelector<HTMLElement>('[data-persona-switcher-toggle="dou-dou"][data-persona-thread-count="2"]')!;
    await act(async () => { toggle.click(); });
    await flush();
    const switcher = document.body.querySelector('[data-persona-conversation-switcher]')!;
    expect(switcher).not.toBeNull();
    expect(switcher.querySelector('[data-conversation-item="topic_1"]')).not.toBeNull();
    expect(switcher.querySelector('[data-conversation-item="room_member_1"]')).not.toBeNull();
  });

  it('sends the name to the stable daily address instead of a fixed session', async () => {
    directory.entries = [persona({ homeSessionId: 'home_lin' })];
    const container = await render([session({ id: 'home_lin' })], 'home_lin');
    const row = container.querySelector<HTMLElement>('[data-persona-primary="xiao-you"]')!;
    expect(row.getAttribute('aria-current')).toBe('page');
    await act(async () => { row.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/xiao-you/daily');
  });

  it('starts a new conversation directly from the inline + button', async () => {
    directory.entries = [persona({ id: 'xiao-you', name: '小柚' })];
    const container = await render([session({ id: 'current_s', workspace_id: 'ws_main' })], 'current_s');
    const newThreadBtn = container.querySelector<HTMLButtonElement>('[data-persona-new-thread="xiao-you"]')!;
    await act(async () => { newThreadBtn.click(); });
    expect(navigate).toHaveBeenCalledWith('/new?persona=xiao-you&workspace=ws_main');
  });

  it('signals unread personas with the 2-state neutral dot (no red numeral) and navigates directly or opens switcher', async () => {
    directory.entries = [persona({ unreadCount: 1, unreadSessionIds: ['topic_9'], life: 'done' })];
    const single = await render([hers({ id: 'topic_9', last_seq: 5 })]);
    expect(single.querySelector('[data-persona-unread-count]')).toBeNull();
    expect(single.querySelector('[data-sidebar-persona-row="xiao-you"] [data-sidebar-signal="active"]')).not.toBeNull();
    await act(async () => { single.querySelector<HTMLElement>('[data-persona-primary="xiao-you"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/s/topic_9');
    expect(single.querySelector('[data-persona-conversation-switcher]')).toBeNull();

    directory.entries = [persona({ unreadCount: 3, unreadSessionIds: ['topic_9', 'topic_8', 'topic_7'], life: 'done' })];
    const several = await render([
      hers({ id: 'topic_9', last_seq: 5 }),
      hers({ id: 'topic_8', last_seq: 5 }),
      hers({ id: 'topic_7', last_seq: 5 }),
    ]);
    expect(several.querySelector('[data-persona-unread-count]')).toBeNull();
    expect(several.querySelector('[data-persona-subthreads="xiao-you"]')).toBeNull();
    await act(async () => { several.querySelector<HTMLElement>('[data-persona-switcher-toggle="xiao-you"]')!.click(); });
    await flush();
    const switcher = document.body.querySelector('[data-persona-conversation-switcher]')!;
    expect(switcher).not.toBeNull();
    expect(switcher.querySelector('[data-conversation-item="topic_9"]')).not.toBeNull();
    expect(switcher.querySelector('[data-conversation-item="topic_8"]')).not.toBeNull();
    expect(switcher.querySelector('[data-conversation-item="topic_7"]')).not.toBeNull();
  });
});

describe('reliable persona conversation discovery and unified inline expansion', () => {
  it('fetches a single aggregate /personas/session-heads payload, stays immune to ["sessions"] invalidation storms, and expands cold conversations inline', async () => {
    expect(personaSwitcherQueryKey('xiao-you')[0]).not.toBe('sessions');
    directory.entries = [
      persona({ id: 'xiao-you', name: '小柚', homeSessionId: 'home_you' }),
      persona({ id: 'dou-dou', name: '豆豆' }),
      persona({ id: 'mi-li', name: '米粒' }),
    ];
    listPersonaSessionHeads.mockResolvedValue({
      'xiao-you': {
        total: 5,
        items: [
          hers({ id: 'home_you', title: '小柚', updated_at: '2026-10-01T10:00:00Z' }),
          hers({ id: 'topic_loaded', title: '小柚 · 已在首屏切片', updated_at: '2026-10-03T10:00:00Z' }),
          hers({ id: 'topic_cold_1', title: '小柚 · 冷归档对话一', updated_at: '2026-09-12T10:00:00Z' }),
          hers({ id: 'topic_cold_2', title: '小柚 · 冷归档对话二', updated_at: '2026-08-05T10:00:00Z' }),
          hers({ id: 'topic_cold_3', title: '小柚 · 冷归档对话三', updated_at: '2026-07-05T10:00:00Z' }),
        ],
      },
      'dou-dou': {
        total: 2,
        items: [
          hers({ id: 'dou_cold_1', title: '豆豆 · 改稿一', last_seq: 0 }, 'dou-dou'),
          hers({ id: 'dou_cold_2', title: '豆豆 · 改稿二', last_seq: 0 }, 'dou-dou'),
        ],
      },
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = await render(
      [hers({ id: 'topic_loaded', title: '小柚 · 已在首屏切片', updated_at: '2026-10-03T10:00:00Z' })],
      undefined,
      '/',
      { home_you: 1, topic_loaded: 1, topic_cold_1: 1, topic_cold_2: 1, topic_cold_3: 1 },
      queryClient,
    );
    await flush();

    // 1 single aggregate request across all 3 personas; 0 per-persona listSessions calls!
    expect(listPersonaSessionHeads).toHaveBeenCalledTimes(1);
    expect(listPersonaSessionHeads).toHaveBeenCalledWith(
      { per_persona_limit: 10, include_private: false, private_only: undefined },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(listSessions).not.toHaveBeenCalled();

    // Alt+Tab `invalidateQueries({ queryKey: ['sessions'] })` must NOT trigger any persona head or switcher refetch.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['sessions'] });
    });
    await flush();
    expect(listPersonaSessionHeads).toHaveBeenCalledTimes(1);
    expect(listSessions).not.toHaveBeenCalled();

    // Total conversations = home_you (1) + 4 non-home topics = 5; clicking plain chevron opens switcher popover.
    expect(SIDEBAR_PERSONA_INLINE_THREAD_LIMIT).toBe(3);
    const toggle = container.querySelector<HTMLButtonElement>('[data-persona-switcher-toggle="xiao-you"]')!;
    expect(toggle.dataset['personaThreadCount']).toBe('5');
    // Plain chevron has no visible count badge pill — count stays in aria-label.
    expect(toggle.textContent?.trim()).toBe('');

    expect(container.querySelector('[data-persona-subthreads="xiao-you"]')).toBeNull();
    listSessions.mockResolvedValueOnce({
      items: [
        hers({ id: 'home_you', title: '小柚', updated_at: '2026-10-01T10:00:00Z' }),
        hers({ id: 'topic_loaded', title: '小柚 · 已在首屏切片', updated_at: '2026-10-03T10:00:00Z' }),
        hers({ id: 'topic_cold_1', title: '小柚 · 冷归档对话一', updated_at: '2026-09-12T10:00:00Z' }),
        hers({ id: 'topic_cold_2', title: '小柚 · 冷归档对话二', updated_at: '2026-08-05T10:00:00Z' }),
      ],
      has_more: false,
    });
    await act(async () => { toggle.click(); });
    await flush();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const switcher = document.body.querySelector('[data-persona-conversation-switcher]')!;
    expect(switcher).not.toBeNull();
    expect(switcher.querySelectorAll('[data-conversation-kind="daily"]')).toHaveLength(1);
    expect(switcher.querySelectorAll('[data-conversation-item="topic_loaded"]')).toHaveLength(1);
    expect(switcher.querySelectorAll('[data-conversation-item="topic_cold_1"]')).toHaveLength(1);
    expect(switcher.querySelectorAll('[data-conversation-item="topic_cold_2"]')).toHaveLength(1);

    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.body.querySelector('[data-persona-conversation-switcher]')).toBeNull();
  });

  it('strictly obeys filters.private ("hide" by default, "include", and "only") so private sessions never leak into counts, unread badges, or running expansion when hidden', async () => {
    const publicRead = hers({ id: 'topic_public_read', title: '小柚 · 公开已读', last_seq: 3, updated_at: '2026-11-17T10:00:00Z' });
    const privateRunning = hers({
      id: 'topic_private_running',
      title: '小柚 · 绝密进行中标题',
      private: true,
      busy: true,
      last_seq: 8,
      updated_at: '2026-11-18T10:00:00Z',
    });
    const privateUnread = hers({
      id: 'topic_private_unread',
      title: '小柚 · 绝密未读标题',
      private: true,
      last_seq: 5,
      updated_at: '2026-11-16T10:00:00Z',
    });
    const coldUnread = hers({
      id: 'topic_cold_unread',
      title: '小柚 · 公开冷未读',
      last_seq: 5,
      updated_at: '2026-10-12T10:00:00Z',
    });
    const seen = {
      home_you: 4,
      topic_public_read: 3,
      topic_cold_seen: 6,
      topic_cold_unread: 2,
      topic_private_unread: 1,
    };

    // 1. Default (`filters.private` omitted => 'hide'): private running/unread sessions must NOT leak!
    directory.entries = buildPersonaDirectory(
      [{ id: 'xiao-you', name: '小柚', revision: 'rev-1', archived: false, homeSessionId: 'home_you' }],
      [],
      [publicRead, privateRunning, privateUnread],
      seen,
    );
    listPersonaSessionHeads.mockResolvedValue({
      'xiao-you': {
        total: 3,
        items: [
          hers({ id: 'home_you', title: '小柚', last_seq: 4, updated_at: '2026-11-10T10:00:00Z' }),
          publicRead,
          hers({ id: 'topic_cold_seen', title: '小柚 · 已读冷归档', last_seq: 6, updated_at: '2026-09-01T10:00:00Z' }),
        ],
      },
    });
    const hiddenContainer = await render([publicRead, privateRunning, privateUnread], undefined, '/', seen);
    await flush();
    expect(listPersonaSessionHeads).toHaveBeenLastCalledWith(
      { per_persona_limit: 10, include_private: false, private_only: undefined },
      expect.any(Object),
    );
    expect(hiddenContainer.querySelector('[data-persona-unread-count]')).toBeNull();
    expect(hiddenContainer.querySelector('[data-persona-subthreads="xiao-you"]')).toBeNull();
    expect(hiddenContainer.textContent).not.toContain('绝密进行中标题');
    expect(hiddenContainer.textContent).not.toContain('绝密未读标题');
    expect(hiddenContainer.querySelector<HTMLElement>('[data-persona-switcher-toggle="xiao-you"]')!.dataset['personaThreadCount']).toBe('3');

    // 2. `filters.private: 'include'`: preserves unread status on cold and private serverItems without misclassifying seen/empty threads.
    writeLayoutPreferences({ filters: { status: [], workspaces: [], archived: 'hide', private: 'include' } });
    directory.entries = buildPersonaDirectory(
      [{ id: 'xiao-you', name: '小柚', revision: 'rev-1', archived: false, homeSessionId: 'home_you' }],
      [],
      [publicRead],
      seen,
    );
    listPersonaSessionHeads.mockResolvedValue({
      'xiao-you': {
        total: 6,
        items: [
          hers({ id: 'home_you', title: '小柚', last_seq: 4, updated_at: '2026-11-10T10:00:00Z' }),
          publicRead,
          hers({ id: 'topic_cold_seen', title: '小柚 · 已读冷归档', last_seq: 6, updated_at: '2026-09-01T10:00:00Z' }),
          hers({ id: 'topic_cold_empty', title: '小柚 · 空草稿归档', last_seq: 0, updated_at: '2026-08-01T10:00:00Z' }),
          coldUnread,
          privateUnread,
        ],
      },
    });

    const includedContainer = await render([publicRead], undefined, '/', seen);
    await flush();
    expect(listPersonaSessionHeads).toHaveBeenLastCalledWith(
      { per_persona_limit: 10, include_private: true, private_only: undefined },
      expect.any(Object),
    );
    expect(includedContainer.querySelector('[data-persona-unread-count]')).toBeNull();
    expect(includedContainer.querySelector('[data-sidebar-persona-row="xiao-you"] [data-sidebar-signal="active"]')).not.toBeNull();
    expect(includedContainer.querySelector('[data-persona-subthreads="xiao-you"]')).toBeNull();
    expect(includedContainer.querySelector<HTMLElement>('[data-persona-switcher-toggle="xiao-you"]')!.dataset['personaThreadCount']).toBe('6');

    // 3. `filters.private: 'only'`: requests private_only: true, excludes public conversations,
    // and keeps the singleton filtered target one-click without [1 ▾] or a duplicate inline child.
    writeLayoutPreferences({ filters: { status: [], workspaces: [], archived: 'hide', private: 'only' } });
    listPersonaSessionHeads.mockResolvedValue({
      'xiao-you': {
        total: 1,
        items: [privateUnread],
      },
    });
    const onlyPrivateContainer = await render([publicRead, privateUnread], undefined, '/', seen);
    await flush();
    expect(listPersonaSessionHeads).toHaveBeenLastCalledWith(
      { per_persona_limit: 10, include_private: true, private_only: true },
      expect.any(Object),
    );
    expect(onlyPrivateContainer.querySelector('[data-persona-unread-count]')).toBeNull();
    expect(onlyPrivateContainer.querySelector('[data-sidebar-persona-row="xiao-you"] [data-sidebar-signal="active"]')).not.toBeNull();
    expect(onlyPrivateContainer.querySelector('[data-persona-switcher-toggle="xiao-you"]')).toBeNull();
    expect(onlyPrivateContainer.querySelector('[data-persona-subthreads="xiao-you"]')).toBeNull();

    navigate.mockClear();
    await act(async () => { onlyPrivateContainer.querySelector<HTMLButtonElement>('[data-persona-primary="xiao-you"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/s/topic_private_unread');

    await act(async () => { onlyPrivateContainer.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!.click(); });
    const privateMenu = document.body.querySelector('[data-persona-row-menu]')!;
    expect(privateMenu.querySelector('[data-menu-item="mark-read"]')).not.toBeNull();
    expect(privateMenu.querySelector('[data-menu-item="session-actions"]')).not.toBeNull();
  });

  it('keeps loaded conversations visible while server queries are still in flight or reject', async () => {
    directory.entries = [persona({ id: 'xiao-you', name: '小柚', homeSessionId: 'home_you' })];
    listPersonaSessionHeads.mockReturnValue(new Promise(() => {}));
    const container = await render([
      hers({ id: 'home_you', title: '小柚' }),
      hers({ id: 'topic_loaded', title: '小柚 · 本地已载入' }),
    ], 'topic_loaded');
    await flush();

    expect(container.querySelector('[data-persona-thread-count="2"]')).not.toBeNull();
    // Only the active non-daily subthread is shown inline (home_you stays represented by the persona row).
    expect(subthreadIds(container)).toEqual(['topic_loaded']);
  });
});

describe('collapsible and count-bounded persona group', () => {
  it('removes inner scroll, caps folded preview at 5 with active/urgent/pinned/recent priority, and persists expand/collapse', async () => {
    expect(SIDEBAR_PERSONA_PREVIEW_LIMIT).toBe(5);
    directory.entries = [
      persona({ id: 'p-alpha', name: 'Alpha' }),
      persona({ id: 'p-bravo', name: 'Bravo' }),
      persona({ id: 'p-charlie', name: 'Charlie' }),
      persona({ id: 'p-delta', name: 'Delta', pinned: true }),
      persona({ id: 'p-echo', name: 'Echo' }),
      persona({ id: 'p-foxtrot', name: 'Foxtrot', homeSessionId: 'active-home' }),
      persona({ id: 'p-golf', name: 'Golf' }),
      persona({ id: 'p-hotel', name: 'Hotel · Fast' }),
      persona({ id: 'p-india', name: 'India' }),
      persona({ id: 'p-juliet', name: 'Juliet' }),
    ];
    const previewSessions = [
      hers({ id: 's-alpha', updated_at: new Date(100).toISOString(), last_seq: 0 }, 'p-alpha'),
      hers({ id: 's-bravo', updated_at: new Date(200).toISOString(), last_seq: 0 }, 'p-bravo'),
      hers({ id: 's-charlie', updated_at: new Date(300).toISOString(), last_seq: 0 }, 'p-charlie'),
      hers({ id: 's-delta', updated_at: new Date(50).toISOString(), last_seq: 0 }, 'p-delta'),
      hers({ id: 's-echo-wait', pending_interaction: 'approval', updated_at: new Date(80).toISOString(), last_seq: 2 }, 'p-echo'),
      hers({ id: 's1', updated_at: new Date(70).toISOString(), last_seq: 2 }, 'p-echo'),
      hers({ id: 's2', updated_at: new Date(60).toISOString(), last_seq: 2 }, 'p-echo'),
      hers({ id: 'active-home', updated_at: new Date(500).toISOString(), last_seq: 0 }, 'p-foxtrot'),
      hers({ id: 's-golf', busy: true, executing: true, updated_at: new Date(150).toISOString(), last_seq: 0 }, 'p-golf'),
      hers({ id: 's3', updated_at: new Date(900).toISOString(), last_seq: 2 }, 'p-hotel'),
      hers({ id: 's-india', updated_at: new Date(50).toISOString(), last_seq: 0 }, 'p-india'),
      hers({ id: 's-juliet', updated_at: new Date(400).toISOString(), last_seq: 0 }, 'p-juliet'),
    ];
    const container = await render(previewSessions, 'active-home');
    const wrapper = container.querySelector<HTMLElement>('[data-sidebar-personas]')!;
    expect(wrapper.className).not.toContain('overflow-y-auto');
    expect(wrapper.className).not.toContain('max-h-');

    // Name order is fixed (p-alpha..p-juliet), while the 5-row folded preview
    // rescues active/urgent personas (p-foxtrot, p-golf, p-hotel) in their
    // original visiblePersonas relative order rather than reversing them.
    expect(rowIds(container)).toEqual([
      'p-alpha',
      'p-echo',
      'p-foxtrot',
      'p-golf',
      'p-hotel',
    ]);

    const moreBtn = container.querySelector<HTMLButtonElement>('[data-sidebar-personas-more="more"]')!;
    expect(moreBtn).not.toBeNull();
    expect(moreBtn.textContent).toContain('5');
    await act(async () => { moreBtn.click(); });
    expect(container.querySelectorAll('[data-sidebar-persona-row]')).toHaveLength(10);
    expect(container.querySelector('[data-sidebar-personas-more="less"]')).not.toBeNull();

    // Remounting preserves the persisted show-all preference.
    const remounted = await render(previewSessions, 'active-home');
    expect(remounted.querySelectorAll('[data-sidebar-persona-row]')).toHaveLength(10);

    const headerToggle = container.querySelector<HTMLButtonElement>('[data-sidebar-personas-toggle]')!;
    expect(headerToggle.getAttribute('aria-expanded')).toBe('true');
    await act(async () => { headerToggle.click(); });
    expect(headerToggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelectorAll('[data-sidebar-persona-row]')).toHaveLength(0);
    expect(container.querySelector('[data-sidebar-personas-attention]')).not.toBeNull();
    expect(container.querySelector('[data-sidebar-personas-collapsed-unread="3"]')).not.toBeNull();
  });

  it('offers New conversation, Pin (moving persona to top of savedOrder), Hide from list, and Persona settings actions from the row menu', async () => {
    directory.entries = [
      persona({ id: 'zhou', name: '小周', pinned: false }),
      persona({ id: 'xiao-you', name: '小柚', pinned: false }),
    ];
    const container = await render();
    expect(rowIds(container)).toEqual(['xiao-you', 'zhou']);

    const menuToggle = container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="zhou"]')!;
    await act(async () => { menuToggle.click(); });
    const menu = document.body.querySelector('[data-persona-row-menu]')!;
    expect(menu).not.toBeNull();
    expect(menu.querySelector('[data-menu-item="new-topic"]')).not.toBeNull();

    const pinItem = menu.querySelector<HTMLButtonElement>('[data-menu-item="pin"]')!;
    await act(async () => { pinItem.click(); });
    await flush();
    expect(updatePersona).toHaveBeenCalledWith('zhou', { pinned: true });
    expect(rowIds(container)).toEqual(['zhou', 'xiao-you']);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_PERSONA_ORDER_KEY) ?? '[]')).toEqual(['zhou', 'xiao-you']);

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="zhou"]')!.click(); });
    const menu2 = document.body.querySelector('[data-persona-row-menu]')!;
    const hideItem = menu2.querySelector<HTMLButtonElement>('[data-menu-item="hide"]')!;
    await act(async () => { hideItem.click(); });
    await flush();
    expect(updatePersona).toHaveBeenCalledWith('zhou', { hidden: true });
  });

  it('expands inline topic threads for active or attention personas while keeping idle multi-thread personas collapsed until toggled', async () => {
    directory.entries = [
      persona({ id: 'contest-coach', name: '教练 · 赛事顾问', homeSessionId: 'session_home', pinned: true }),
      persona({
        id: 'fact-check',
        name: '米粒 · 事实核查',
        homeSessionId: 'session_fact_home',
        pinned: true,
        life: 'done',
        unreadCount: 1,
        unreadSessionIds: ['session_fact_unread'],
      }),
      persona({ id: 'archive-scribe', name: '归档 · 历史搭子', homeSessionId: 'session_idle_home', pinned: true }),
    ];
    const container = await render([
      hers({ id: 'session_home', title: '教练 · 赛事顾问', updated_at: '2026-11-16T08:00:00Z', last_seq: 0 }, 'contest-coach'),
      hers({ id: 'session_radar', title: '教练 · 赛事顾问｜全域赛程梳理', updated_at: '2026-11-17T09:30:00Z', last_seq: 0 }, 'contest-coach'),
      hers({ id: 'session_review', title: '教练 · 赛事顾问 — 方案复盘', updated_at: '2026-11-17T08:00:00Z', last_seq: 0 }, 'contest-coach'),
      hers({ id: 'session_fact_home', title: '米粒 · 事实核查', updated_at: '2026-11-16T07:00:00Z', last_seq: 0 }, 'fact-check'),
      hers({ id: 'session_fact_unread', title: '米粒 · 事实核查｜证书续期要多久', updated_at: '2026-11-17T09:00:00Z', last_seq: 3 }, 'fact-check'),
      hers({ id: 'session_fact_idle', title: '米粒 · 事实核查｜旧归档核对', updated_at: '2026-11-15T09:00:00Z', last_seq: 0 }, 'fact-check'),
      hers({ id: 'session_idle_home', title: '归档 · 历史搭子', updated_at: '2026-11-10T08:00:00Z', last_seq: 0 }, 'archive-scribe'),
      hers({ id: 'session_idle_1', title: '归档 · 历史搭子｜十月周报', updated_at: '2026-11-11T08:00:00Z', last_seq: 0 }, 'archive-scribe'),
      hers({ id: 'session_idle_2', title: '归档 · 历史搭子｜九月周报', updated_at: '2026-11-09T08:00:00Z', last_seq: 0 }, 'archive-scribe'),
    ], 'session_radar');

    expect(container.querySelectorAll('[data-persona-thread-count="3"]')).toHaveLength(3);

    // Only the currently selected non-daily subthread renders inline under its persona;
    // inactive/unread/idle personas never auto-expand inline children.
    const activeSubthreads = [...container.querySelectorAll<HTMLButtonElement>('[data-persona-subthreads="contest-coach"] [data-persona-subthread]')];
    expect(activeSubthreads.map((item) => item.dataset['personaSubthread'])).toEqual([
      'session_radar',
    ]);
    expect(activeSubthreads[0]?.textContent).toContain('全域赛程梳理');
    expect(activeSubthreads[0]?.getAttribute('aria-current')).toBe('page');

    expect(container.querySelector('[data-persona-subthreads="fact-check"]')).toBeNull();
    expect(container.querySelector('[data-sidebar-persona-row="fact-check"] [data-sidebar-signal="active"]')).not.toBeNull();

    // Idle persona stays collapsed; clicking its plain chevron opens the switcher popover.
    expect(container.querySelector('[data-persona-subthreads="archive-scribe"]')).toBeNull();
    const idleToggle = container.querySelector<HTMLButtonElement>('[data-persona-switcher-toggle="archive-scribe"][data-persona-thread-count="3"]')!;
    await act(async () => { idleToggle.click(); });
    await flush();
    const switcher = document.body.querySelector('[data-persona-conversation-switcher]')!;
    expect(switcher).not.toBeNull();
    expect(switcher.querySelector('[data-conversation-kind="daily"]')).not.toBeNull();
    expect(switcher.querySelector('[data-conversation-item="session_idle_1"]')).not.toBeNull();
    expect(switcher.querySelector('[data-conversation-item="session_idle_2"]')).not.toBeNull();
  });

  it('opens a single-thread persona directly without [1 ▾] or an indented child while keeping pin, rename, and archive reachable for the sole session', async () => {
    directory.entries = [
      persona({ id: 'xiao-you', name: '小柚', homeSessionId: 'home_only' }),
    ];
    const homeSession = hers({ id: 'home_only', title: '小柚 · 每日复盘', updated_at: '2026-11-17T09:00:00Z' });
    const container = await render([homeSession], 'home_only', '/');
    await flush();

    // Zero [1 ▾] toggle and zero duplicate indented child even while active.
    expect(container.querySelector('[data-persona-switcher-toggle="xiao-you"]')).toBeNull();
    expect(container.querySelector('[data-persona-subthreads="xiao-you"]')).toBeNull();
    const primary = container.querySelector<HTMLButtonElement>('[data-persona-primary="xiao-you"]')!;
    expect(primary.getAttribute('aria-current')).toBe('page');
    await act(async () => { primary.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/xiao-you/daily');

    // Open the persona row menu and enter Conversation actions for the sole session.
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!.click(); });
    const rowMenu = document.body.querySelector('[data-persona-row-menu]')!;
    expect(rowMenu).not.toBeNull();
    await act(async () => { rowMenu.querySelector<HTMLButtonElement>('[data-menu-item="session-actions"]')!.click(); });

    const sessionMenu = document.body.querySelector('[data-session-menu]')!;
    expect(sessionMenu).not.toBeNull();
    expect(sessionMenu.querySelector('[data-menu-item="pin"]')).not.toBeNull();
    expect(sessionMenu.querySelector('[data-menu-item="rename"]')).not.toBeNull();
    expect(sessionMenu.querySelector('[data-menu-item="archive"]')).not.toBeNull();

    // Pin targets the sole session (not persona pin).
    await act(async () => { sessionMenu.querySelector<HTMLButtonElement>('[data-menu-item="pin"]')!.click(); });
    await flush();
    expect(updateSessionProfile).toHaveBeenCalledWith('home_only', expect.objectContaining({ metadata: expect.objectContaining({ 'kiki.pinned': true }) }));

    // Re-open and exercise Rename on the sole session.
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-persona-row-menu] [data-menu-item="session-actions"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-session-menu] [data-menu-item="rename"]')!.click(); });
    const renameInput = document.body.querySelector<HTMLInputElement>('[data-session-rename-input]')!;
    expect(renameInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(renameInput, '每日复盘 · 重命名');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-session-rename-save]')!.click(); });
    await flush();
    expect(updateSessionProfile).toHaveBeenCalledWith('home_only', { title: '每日复盘 · 重命名' });

    // Re-open and exercise Archive on the sole session.
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-persona-row-menu] [data-menu-item="session-actions"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-session-menu] [data-menu-item="archive"]')!.click(); });
    await flush();
    expect(archiveSession).toHaveBeenCalledWith('home_only', expect.objectContaining({ include_attached: true }));
  });

  it('opens the unified session context menu on multi-thread subthreads without bubbling to the persona row menu', async () => {
    directory.entries = [
      persona({ id: 'xiao-you', name: '小柚', homeSessionId: 'home_only' }),
    ];
    const homeSession = hers({ id: 'home_only', title: '小柚 · 每日复盘', updated_at: '2026-11-17T09:00:00Z', last_seq: 0 });
    const topicSession = hers({ id: 'topic_two', title: '小柚 · 发布核对', updated_at: '2026-11-17T10:00:00Z', last_seq: 0 });
    const container = await render([homeSession, topicSession], 'topic_two', '/s/topic_two');
    await flush();

    expect(subthreadIds(container, 'xiao-you')).toEqual(['topic_two']);

    const subthread = container.querySelector<HTMLButtonElement>('[data-persona-subthread="topic_two"]')!;
    await act(async () => {
      subthread.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 90 }));
    });
    expect(document.body.querySelector('[data-persona-row-menu]')).toBeNull();
    const sessionMenu = document.body.querySelector('[data-session-menu]');
    expect(sessionMenu).not.toBeNull();
    expect(sessionMenu?.querySelector('[data-menu-item="set-daily"]')).not.toBeNull();
    expect(sessionMenu?.querySelector('[data-menu-item="pin"]')).not.toBeNull();
    expect(sessionMenu?.querySelector('[data-menu-item="rename"]')).not.toBeNull();
    expect(sessionMenu?.querySelector('[data-menu-item="archive"]')).not.toBeNull();
  });

  it('offers all-conversations, scoped memory, prefilled room creation, and scoped mark-read without clearing unresolved waits', async () => {
    const unreadSession = hers({ id: 'topic_unread', title: '小柚 · 未读', last_seq: 6, updated_at: '2026-11-17T10:00:00Z' });
    const waitingSession = hers({
      id: 'topic_waiting',
      title: '小柚 · 待批准',
      last_seq: 9,
      pending_interaction: 'approval',
      updated_at: '2026-11-17T11:00:00Z',
    });
    directory.entries = [
      persona({
        id: 'xiao-you',
        name: '小柚',
        homeSessionId: 'home_lin',
        life: 'waiting',
        unreadCount: 1,
        unreadSessionIds: ['topic_unread'],
      }),
    ];
    const container = await render([unreadSession, waitingSession], undefined, '/', { topic_unread: 2, topic_waiting: 4 });
    await flush();

    // Header room button opens generic CreateRoomDialog with no preselection.
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-room-create]')!.click(); });
    await flush();
    expect(document.body.querySelector('[data-create-room]')).not.toBeNull();
    expect(document.body.querySelector('[data-room-member-option="xiao-you"] input[type="checkbox"]:checked')).toBeNull();
    const cancelCreateRoom = document.body.querySelector<HTMLButtonElement>('[data-create-room-submit]')?.previousElementSibling as HTMLButtonElement | null;
    expect(cancelCreateRoom).not.toBeNull();
    await act(async () => { cancelCreateRoom!.click(); });
    await flush();
    expect(document.body.querySelector('[data-create-room]')).toBeNull();

    // Persona row menu offers All conversations, Memory, Create room (prefilled), and Mark as read.
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!.click(); });
    const menu = document.body.querySelector('[data-persona-row-menu]')!;
    expect(menu.querySelector('[data-menu-item="all-conversations"]')?.textContent).toContain('3');
    await act(async () => { menu.querySelector<HTMLButtonElement>('[data-menu-item="all-conversations"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/personas?persona=xiao-you&view=conversations');

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-persona-row-menu] [data-menu-item="memory"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/memory?persona=xiao-you');

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-persona-row-menu] [data-menu-item="create-room"]')!.click(); });
    await flush();
    expect(document.body.querySelector('[data-create-room]')).not.toBeNull();
    const preselectedCheckbox = document.body.querySelector<HTMLInputElement>('[data-room-member-option="xiao-you"] input[type="checkbox"]');
    expect(preselectedCheckbox?.checked).toBe(true);
    const cancelPrefilledRoom = document.body.querySelector<HTMLButtonElement>('[data-create-room-submit]')?.previousElementSibling as HTMLButtonElement | null;
    await act(async () => { cancelPrefilledRoom?.click(); });
    await flush();

    // Mark as read only marks the known eligible unread session, never the approval-waiting session.
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-persona-row-menu] [data-menu-item="mark-read"]')!.click(); });
    expect(sessionSeenSnapshot()['topic_unread']).toBe(6);
    expect(sessionSeenSnapshot()['topic_waiting']).toBeUndefined();
    const unreadKey = encodeConversationRef({ spaceKey: 'local:test', kind: 'session', id: 'topic_unread' });
    const waitingKey = encodeConversationRef({ spaceKey: 'local:test', kind: 'session', id: 'topic_waiting' });
    expect(conversationSeenSnapshot()[unreadKey]?.seq).toBe(6);
    expect(conversationSeenSnapshot()[waitingKey]).toBeUndefined();
  });

  it('navigates to daily instead of no-oping when clicking a persona while viewing its current extra subthread (with or without home)', async () => {
    directory.entries = [
      persona({ id: 'research-lead', name: '科研总管', homeSessionId: 'home_sci' }),
      persona({ id: 'story-muse', name: '灵感搭子', homeSessionId: undefined }),
    ];
    const container = await render([
      hers({ id: 'home_sci', title: '科研主线', updated_at: '2026-11-16T08:00:00Z', last_seq: 3 }, 'research-lead'),
      hers({ id: 'topic_sci', title: '文献综述', updated_at: '2026-11-18T10:00:00Z', last_seq: 3 }, 'research-lead'),
      hers({ id: 'topic_muse', title: '脚本草稿', updated_at: '2026-11-18T11:00:00Z', last_seq: 3 }, 'story-muse'),
    ], 'topic_sci', '/s/topic_sci');
    await flush();

    // Viewing topic_sci -> clicking persona row switches to daily instead of repeating /s/topic_sci.
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-primary="research-lead"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/research-lead/daily');

    // Viewing topic_muse (no homeSessionId) -> clicking persona row opens daily draft instead of repeating /s/topic_muse.
    navigate.mockReset();
    const museContainer = await render([
      hers({ id: 'topic_muse', title: '脚本草稿', updated_at: '2026-11-18T11:00:00Z', last_seq: 3 }, 'story-muse'),
    ], 'topic_muse', '/s/topic_muse');
    await flush();
    await act(async () => { museContainer.querySelector<HTMLButtonElement>('[data-persona-primary="story-muse"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/story-muse/daily');
  });

  it('excludes known archived homes from thread counts and enforces the privacy filter on clicks, row menu, and switcher', async () => {
    directory.entries = [
      persona({ id: 'archived-home-role', name: '旧日常角色', homeSessionId: 'archived_home_id' }),
      persona({ id: 'private-home-role', name: '私密日常角色', homeSessionId: 'private_home_id' }),
    ];
    const archivedHome = hers({ id: 'archived_home_id', title: '已归档日常', archived: true, updated_at: '2026-11-10T10:00:00Z', last_seq: 2 }, 'archived-home-role');
    const activeExtra = hers({ id: 'active_topic_1', title: '活跃话题', updated_at: '2026-11-18T10:00:00Z', last_seq: 2 }, 'archived-home-role');
    const privateHome = hers({ id: 'private_home_id', title: '私密日常', private: true, updated_at: '2026-11-19T10:00:00Z', last_seq: 3 }, 'private-home-role');
    const publicTopic = hers({ id: 'public_topic_1', title: '公开话题', updated_at: '2026-11-18T10:00:00Z', last_seq: 2 }, 'private-home-role');
    listPersonaSessionHeads.mockResolvedValue({
      'archived-home-role': { total: 1, items: [activeExtra] },
      'private-home-role': { total: 1, items: [publicTopic] },
    });
    const container = await render([archivedHome, activeExtra, privateHome, publicTopic], 'public_topic_1', '/s/public_topic_1');
    await flush();

    // Known archived home is excluded from switcher count and clicking opens the active extra.
    expect(container.querySelector('[data-persona-switcher-toggle="archived-home-role"]')).toBeNull();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-primary="archived-home-role"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/s/active_topic_1');

    // Privacy filter ('hide') excludes private_home_id on click (even when public_topic_1 is current) and in the row menu.
    navigate.mockReset();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-primary="private-home-role"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/s/public_topic_1');

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="private-home-role"]')!.click(); });
    const rowMenu = document.body.querySelector('[data-persona-row-menu]')!;
    expect(rowMenu.querySelector('[data-menu-item="daily"]')).toBeNull();
  });

  it('keeps remote computer and local child-space persona clicks, daily drafts, + button, and row menu inside the active place prefix', async () => {
    directory.entries = [
      persona({ id: 'rp-empty', name: '零会话角色', homeSessionId: undefined }),
      persona({ id: 'active-role', name: '科研总管', homeSessionId: 'home_remote' }),
    ];
    const remoteHome = hers({ id: 'home_remote', title: '远端日常', updated_at: '2026-11-18T10:00:00Z', last_seq: 2 }, 'active-role');
    const container = await render([remoteHome], 'home_remote', '/p/conn-1/p/rp-empty/daily', {}, undefined, 'remote:conn-1');
    await flush();

    // Clicking a zero-thread persona in a remote place opens its scoped daily draft, never the /personas settings page.
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-primary="rp-empty"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/conn-1/p/rp-empty/daily');

    // Inline + button preserves the remote prefix.
    navigate.mockReset();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-new-thread="active-role"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/conn-1/new?persona=active-role&workspace=ws_a');

    // Row menu actions (new-topic, daily, memory) preserve the remote prefix.
    navigate.mockReset();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="active-role"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-persona-row-menu] [data-menu-item="daily"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/conn-1/p/active-role/daily');

    navigate.mockReset();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="active-role"]')!.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-persona-row-menu] [data-menu-item="memory"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/p/conn-1/memory?persona=active-role');

    // Local child space (/h/child-1) behaves identically.
    navigate.mockReset();
    const childContainer = await render([], undefined, '/h/child-1/new', {}, undefined, 'local:child-1');
    await flush();
    await act(async () => { childContainer.querySelector<HTMLButtonElement>('[data-persona-primary="rp-empty"]')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/h/child-1/p/rp-empty/daily');
  });

  it('stretches the primary row button across full height/left edge and limits draggable to the primary button only', async () => {
    directory.entries = [persona({ id: 'xiao-you', name: '小柚', homeSessionId: 'home_1' })];
    const container = await render([
      hers({ id: 'home_1', updated_at: '2026-11-18T08:00:00Z', last_seq: 2 }),
      hers({ id: 'topic_1', title: '话题一', updated_at: '2026-11-18T09:00:00Z', last_seq: 2 }),
    ], 'topic_1', '/s/topic_1');
    const row = container.querySelector<HTMLLIElement>('[data-sidebar-persona-row="xiao-you"]')!;
    const primary = container.querySelector<HTMLButtonElement>('[data-persona-primary="xiao-you"]')!;
    expect(primary.className).toContain('self-stretch');
    expect(primary.className).toContain('min-h-8');
    expect(primary.className).toContain('pl-2');

    // Only the primary persona button is draggable; action buttons and subthreads have no draggable ancestor.
    expect(row.draggable).toBe(false);
    expect(primary.draggable).toBe(true);
    const newBtn = container.querySelector<HTMLButtonElement>('[data-persona-new-thread="xiao-you"]')!;
    const menuBtn = container.querySelector<HTMLButtonElement>('[data-persona-menu-toggle="xiao-you"]')!;
    const switcherBtn = container.querySelector<HTMLButtonElement>('[data-persona-switcher-toggle="xiao-you"]')!;
    const subBtn = container.querySelector<HTMLButtonElement>('[data-persona-subthread="topic_1"]')!;
    expect(newBtn.closest('[draggable="true"]')).toBeNull();
    expect(menuBtn.closest('[draggable="true"]')).toBeNull();
    expect(switcherBtn.closest('[draggable="true"]')).toBeNull();
    expect(subBtn.closest('[draggable="true"]')).toBeNull();
  });
});
