// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Drawer } from '@base-ui/react/drawer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App, SESSION_FIRST_PAGE_POLL_INTERVAL_MS, isEditableTarget } from './App';
import { HostProvider, browserHost } from './host';
import { tauriHost } from './host/tauri';
import { I18nProvider } from './i18n';
import { PageHeader } from './components/PageChrome';
import { canAbortActiveTurn, shouldHandleGlobalAbortOnEscape } from './components/SessionView';
import { anyOverlayOpen } from './lib/uiBusy';
import { clearNavHistory } from './lib/navHistory';
import { configureSpaceStorage } from './lib/spaceStorage';
import { retryRootReadModelDelay, retryRootReadModelQuery } from './lib/readModelRetry';
import { resolveFallbackPhase } from './components/ConversationShell';
import { ApiError } from './lib/client';
import { shouldGuardNavigation } from './components/dirtyGuard';
import { handleGlobalConnectionFrame, refreshSessionAttention } from './state/connection';
import { writeLayoutPreferences } from '@kiki/session-core/settings';

const appHarness = vi.hoisted(() => ({
  connection: null as unknown,
  stageExtra: null as (() => ReactNode) | null,
}));

const updateHarness = vi.hoisted(() => ({
  options: null as { hasPendingApproval?: boolean; isDesktop?: boolean } | null,
  offer: null as unknown,
  onUpdate: vi.fn(),
}));

vi.mock('./lib/useDesktopUpdateScheduler', () => ({
  UPDATE_DIALOG_OVERLAY: 'update-available',
  useDesktopUpdateScheduler: (options: { hasPendingApproval?: boolean; isDesktop?: boolean }) => {
    updateHarness.options = options;
    return {
      offer: updateHarness.offer,
      onUpdate: updateHarness.onUpdate,
      onRemindLater: vi.fn(async () => {}),
      onSkip: vi.fn(async () => {}),
      onDismiss: vi.fn(),
      installing: false,
      installError: null,
      persistError: null,
    };
  },
}));

vi.mock('./state/connection', async (importOriginal) => ({
  ...await importOriginal<typeof import('./state/connection')>(),
  useConnection: () => appHarness.connection,
  useOptionalConnection: () => appHarness.connection,
  useOptionalControllerRegistry: () => null,
}));
vi.mock('./components/SessionView', async (importOriginal) => ({
  ...await importOriginal<typeof import('./components/SessionView')>(),
  SessionRouteView: () => null,
}));
// Keep the real page trigger, App shell and Sidebar; omit unrelated route data.
vi.mock('./components/UsagePage', () => ({
  UsagePage: ({ onToggleSidebar }: { onToggleSidebar: () => void }) => (
    <>
      <PageHeader title="Usage" onToggleSidebar={onToggleSidebar} />
      {appHarness.stageExtra?.()}
    </>
  ),
}));
vi.mock('./components/TerminalPanel', () => ({ TerminalPanel: () => null }));
vi.mock('./lib/skins/useUserSkins', () => ({ useUserSkins: () => {} }));
vi.mock('./lib/skins/useAppearancePacks', () => ({ useAppearancePacks: () => {} }));

describe('isEditableTarget', () => {
  it('recognizes every editable focus surface', () => {
    expect(isEditableTarget(document.createElement('input'))).toBe(true);
    expect(isEditableTarget(document.createElement('textarea'))).toBe(true);
    expect(isEditableTarget(document.createElement('select'))).toBe(true);
    const editable = document.createElement('div');
    Object.defineProperty(editable, 'isContentEditable', { value: true });
    expect(isEditableTarget(editable)).toBe(true);
  });

  it('lets plain surfaces through so global shortcuts keep working', () => {
    const plain = document.createElement('div');
    Object.defineProperty(plain, 'isContentEditable', { value: false });
    expect(isEditableTarget(plain)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(new EventTarget())).toBe(false);
  });
});

describe('session first-page polling', () => {
  it('spaces first-page refreshes to a 15-second visible interval', () => {
    expect(SESSION_FIRST_PAGE_POLL_INTERVAL_MS).toBe(15_000);
  });
});

describe('root read-model query retry', () => {
  it('recovers a query after a long initial index build', async () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    let attempts = 0;
    try {
      const result = client.fetchQuery({
        queryKey: ['long-index-build'],
        queryFn: () => {
          attempts += 1;
          if (attempts <= 10) throw new ApiError({ code: 40939, msg: 'session index is building', data: null });
          return ['ready'];
        },
        retry: retryRootReadModelQuery,
        retryDelay: retryRootReadModelDelay,
      });
      await vi.advanceTimersByTimeAsync(35_000);
      expect(await result).toEqual(['ready']);
      expect(attempts).toBe(11);
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });

  it('waits while the server reports building without an arbitrary retry-count gate', () => {
    const building = new ApiError({ code: 40939, msg: 'session index is building', data: null });
    expect(retryRootReadModelQuery(0, building)).toBe(true);
    expect(retryRootReadModelQuery(5, building)).toBe(true);
    expect(retryRootReadModelQuery(1_000, building)).toBe(true);
    expect([0, 1, 2, 3, 4, 5, 1_000].map(retryRootReadModelDelay)).toEqual([250, 500, 1_000, 2_000, 4_000, 5_000, 5_000]);
    expect(
      retryRootReadModelQuery(
        0,
        new ApiError({ code: 50001, msg: 'internal error', data: null }),
      ),
    ).toBe(false);
    expect(retryRootReadModelQuery(0, new Error('network failed'))).toBe(false);
  });
});

describe('app navigation dirty guard', () => {
  const current = { pathname: '/settings/providers', search: '', hash: '' };

  it('guards application-level routes while allowing clean and no-op navigation', () => {
    expect(shouldGuardNavigation(current, '/capabilities', true)).toBe(true);
    expect(shouldGuardNavigation(current, '/s/example', true)).toBe(true);
    expect(shouldGuardNavigation(current, '/settings/providers', true)).toBe(false);
    expect(shouldGuardNavigation(current, '/capabilities', false)).toBe(false);
  });
});

describe('discovery route and dirty guard navigation', () => {
  it('guards transitions to /discover when dirty form is active', () => {
    const current = { pathname: '/settings/providers', search: '', hash: '' };
    expect(shouldGuardNavigation(current, '/discover', true)).toBe(true);
    expect(shouldGuardNavigation(current, '/discover', false)).toBe(false);
  });

  it('preserves discovery state and prevents route advance when dirty guard rejects', async () => {
    const { navigateDiscovery } = await import('@kiki/session-core/discovery');
    const state = {
      version: 1 as const,
      contentVersion: 1,
      lifecycle: 'active' as const,
      route: 'overview' as const,
      station: 'workspace' as const,
      collapsed: false,
      progress: {},
    };
    const context = {
      online: true,
      currentHref: '/new',
      anchors: ['workspace-picker' as const],
    };
    const cancelledPort = {
      navigate: vi.fn(async () => 'cancelled' as const),
    };
    const result = await navigateDiscovery(state, { type: 'next' }, context, cancelledPort);
    expect(result.outcome).toBe('cancelled');
    expect(result.state.station).toBe('workspace');
    expect(cancelledPort.navigate).toHaveBeenCalled();
  });
});

describe('conversation shell fallback phase', () => {
  it('opens /new as the hero and a session route as settling until its seat registers', () => {
    expect(resolveFallbackPhase(true)).toBe('hero');
    expect(resolveFallbackPhase(false)).toBe('settling');
  });
});

describe('connection-level activity refresh', () => {
  it('refreshes sessions, room summaries and the affected activity queries without unrelated session polling', () => {
    const queryClient = { invalidateQueries: vi.fn(async () => undefined) };
    refreshSessionAttention(queryClient, 'example-session');
    expect(queryClient.invalidateQueries.mock.calls).toEqual([
      [{ queryKey: ['sessions'] }],
      [{ queryKey: ['rooms'] }],
      [{ queryKey: ['activity-prompts', 'example-session'] }],
      [{ queryKey: ['activity-tasks', 'example-session'] }],
    ]);
  });
});

describe('connection-level model catalog refresh', () => {
  it('invalidates catalog lists and editor entities without invalidating unrelated queries', () => {
    const queryClient = new QueryClient();
    const catalogKeys = [
      ['models'],
      ['providers'],
      ['model-entity', 'example-model'],
      ['provider-entity', 'example-provider'],
      ['discovered-models'],
    ];
    const unrelatedKeys = [['sessions'], ['rooms'], ['config']];
    for (const queryKey of [...catalogKeys, ...unrelatedKeys]) {
      queryClient.setQueryData(queryKey, {});
    }
    try {
      expect(handleGlobalConnectionFrame({ type: 'event.model_catalog.changed' }, queryClient)).toBe(true);
      for (const queryKey of catalogKeys) {
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
      }
      for (const queryKey of unrelatedKeys) {
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
      }
    } finally {
      queryClient.clear();
    }
  });

  it('does not handle session frames', () => {
    const queryClient = { invalidateQueries: vi.fn(async () => undefined) };

    expect(handleGlobalConnectionFrame({ type: 'turn.ended' }, queryClient)).toBe(false);
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });
});

describe('App sidebar Escape wiring', () => {
  let root: Root;
  let container: HTMLDivElement;
  let queryClient: QueryClient;
  let unmounted: boolean;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      matches: media === '(max-width: 767px)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('kiki.locale', 'en');
    configureSpaceStorage(null);
    clearNavHistory();
    window.history.replaceState(null, '');
    appHarness.connection = {
      scopeId: 'local',
      config: { url: 'http://example.test', token: '' },
      meta: { server_home_id: 'main', capabilities: {}, open_in_apps: [] },
      wsStatus: 'open',
      localClient: null,
      client: {
        getAuth: async () => ({ ready: true }),
        listModels: async () => ({ items: [] }),
        listSessions: async () => ({ items: [], has_more: false }),
        listWorkspaceCatalog: async () => ({ items: [] }),
        listEphemeralSessions: async () => ({ items: [] }),
        listPersonas: async () => [],
        pluginNavigation: async () => ({}),
        readShortcuts: async () => ({}),
        getRequestGovernance: async () => ({
          domainId: 'example', runtimeEpoch: 'example', seq: 1,
          asOf: '2026-01-01T00:00:00Z', active: 0, queued: 0,
          coverage: { native: 'managed', external: 'unmanaged' },
          dimensions: [], rules: [], waiting: [],
        }),
        klient: {
          rest: { rooms: { listItems: async () => [] } },
          events: { on: () => ({ dispose: () => {} }) },
        },
      },
    };
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    unmounted = false;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    if (anyOverlayOpen()) throw new Error('an overlay was already open before the app mounted');
  });

  afterEach(async () => {
    if (!unmounted) await unmountApp();
    queryClient.clear();
    container.remove();
    appHarness.connection = null;
    appHarness.stageExtra = null;
    clearNavHistory();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, '');
    vi.unstubAllGlobals();
    if (anyOverlayOpen()) throw new Error('an overlay stayed open after the app unmounted');
  });

  async function mountApp() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <HostProvider host={browserHost}>
              <MemoryRouter initialEntries={['/usage']}>
                <App />
              </MemoryRouter>
            </HostProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    // /usage and deferred shell chrome are downloaded lazily: let their modules
    // arrive inside act so the page has rendered before the test looks at it.
    await act(async () => {
      await Promise.all([
        import('./components/UsagePage'),
        import('./components/Sidebar'),
        import('./components/UpdateAvailableDialog'),
        import('./components/storage/StorageMigrationView'),
      ]);
    });
  }

  async function withHistoryPop<T>(action: () => Promise<T>): Promise<T> {
    let onPop: () => void = () => {};
    const popped = new Promise<void>((resolve) => { onPop = resolve; });
    window.addEventListener('popstate', onPop, { once: true });
    try {
      const result = await action();
      await popped;
      return result;
    } finally {
      window.removeEventListener('popstate', onPop);
    }
  }

  async function unmountApp() {
    const unmount = async () => { await act(async () => { root.unmount(); }); };
    if (container.querySelector('#app-sidebar.open') !== null) await withHistoryPop(unmount);
    else await unmount();
    unmounted = true;
  }

  function element<T extends HTMLElement>(selector: string): T {
    const found = container.querySelector<T>(selector);
    if (found === null) throw new Error(`Missing App element: ${selector}`);
    return found;
  }

  async function openDrawerAndFilter() {
    const trigger = element<HTMLButtonElement>('button[aria-controls="app-sidebar"]');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(element('#app-sidebar').hasAttribute('inert')).toBe(true);
    expect(anyOverlayOpen()).toBe(false);
    await act(async () => { trigger.click(); });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(element('#app-sidebar').classList.contains('open')).toBe(true);
    expect(element('#app-sidebar').hasAttribute('inert')).toBe(false);
    expect(anyOverlayOpen()).toBe(true);
    expect(anyOverlayOpen(['app-sidebar'])).toBe(false);
    await act(async () => { element<HTMLButtonElement>('[data-filter-menu-toggle]').click(); });
    // The menu rides the shared AnchoredPopover, which portals to <body>.
    expect(document.querySelector('[data-filter-menu]')).not.toBeNull();
    expect(anyOverlayOpen(['app-sidebar'])).toBe(true);
    return trigger;
  }

  async function escape() {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    let overlayOpen = false;
    // An open popover owns Escape on its own surface (the AnchoredPopover
    // handles the key where focus sits, portaled under <body>); with no
    // popover open the key is the window-level one the drawer listens for.
    const target = document.querySelector('[data-anchored-popover]') ?? window;
    await act(async () => {
      target.dispatchEvent(event);
      // Read before React's effect cleanup: this is what a later global
      // abort listener would see during the same native event dispatch.
      overlayOpen = anyOverlayOpen();
    });
    return { event, overlayOpen };
  }

  it('lets the real filter menu consume the first Escape and the real App drawer effect consume the second', async () => {
    await mountApp();
    const trigger = await openDrawerAndFilter();
    const running = { busy: true, abortablePromptId: 'example-prompt', abortableTurnId: undefined };
    expect(canAbortActiveTurn(running)).toBe(true);

    const first = await escape();
    expect(first.event.defaultPrevented).toBe(true);
    expect(document.querySelector('[data-filter-menu]')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(element('#app-sidebar').classList.contains('open')).toBe(true);
    expect(anyOverlayOpen()).toBe(true);
    expect(anyOverlayOpen(['app-sidebar'])).toBe(false);

    const second = await withHistoryPop(escape);
    expect(second.event.defaultPrevented).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(element('#app-sidebar').classList.contains('open')).toBe(false);
    expect(element('#app-sidebar').hasAttribute('inert')).toBe(true);
    expect(anyOverlayOpen()).toBe(false);

    // Exercise the production abort predicate, not a copied SessionView listener.
    for (const { event, overlayOpen } of [first, second]) {
      expect(shouldHandleGlobalAbortOnEscape({
        key: event.key, defaultPrevented: event.defaultPrevented, overlayOpen,
        terminalFocused: false, terminalOpen: false, railOpen: false, inFormField: false,
      })).toBe(false);
    }
    const third = await escape();
    expect(third.event.defaultPrevented).toBe(false);
    expect(shouldHandleGlobalAbortOnEscape({
      key: third.event.key, defaultPrevented: third.event.defaultPrevented, overlayOpen: third.overlayOpen,
      terminalFocused: false, terminalOpen: false, railOpen: false, inFormField: false,
    })).toBe(true);
  });

  it('renders the update offer the shell scheduler hands it and forwards the install click', async () => {
    const offer = {
      channel: 'stable',
      update: { currentVersion: '0.3.1', version: '0.3.2', notes: 'Session switching is faster.', install: vi.fn(async () => {}) },
    };
    updateHarness.offer = offer;
    updateHarness.options = null;
    updateHarness.onUpdate.mockClear();
    await mountApp();

    // The shell owns the schedule: one hook call, from the browser host, which
    // must not start the native checks.
    const seen = updateHarness.options as { isDesktop?: boolean } | null;
    expect(seen?.isDesktop).toBe(false);
    // The dialog paints through the shell's portal, outside the app container.
    expect(document.querySelector('[data-update-notes]')).not.toBeNull();
    const install = document.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!;
    await act(async () => { install.click(); });
    expect(updateHarness.onUpdate).toHaveBeenCalledWith(offer);
    updateHarness.offer = null;
  });

  it('opens no dialog on load, even on a server with nothing to answer with', async () => {
    const base = appHarness.connection as { client: Record<string, unknown> };
    base.client['getAuth'] = async () => ({ ready: false, providers_count: 0, default_model: null, managed_provider: null });
    base.client['listModels'] = async () => ({ items: [] });
    await mountApp();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(document.querySelector('[role="dialog"], [aria-modal="true"]')).toBeNull();
    expect(anyOverlayOpen()).toBe(false);
  });

  it('passes the sessions waiting on an approval to the scheduler', async () => {
    const base = appHarness.connection as { client: { listSessions: () => Promise<unknown> } };
    const sessions = [{
      id: 'session_approval', title: 'Waiting', metadata: { cwd: '/work/example' }, pending_interaction: 'approval',
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', busy: false,
    }];
    const original = base.client.listSessions;
    base.client.listSessions = async () => ({ items: sessions, has_more: false });
    try {
      updateHarness.options = null;
      await mountApp();
      await vi.waitFor(() => {
        const seen = updateHarness.options as { hasPendingApproval?: boolean } | null;
        expect(seen?.hasPendingApproval).toBe(true);
      });
    } finally {
      base.client.listSessions = original;
    }
  });

  it('keeps global approval attention and Bell badge visible when the sidebar is filtered to a single workspace', async () => {
    const base = appHarness.connection as {
      client: { listSessions: (params?: { workspace_id?: string; pinned?: boolean }) => Promise<unknown> };
    };
    const wsASession = {
      id: 'session_ws_a',
      workspace_id: 'ws_a',
      title: 'Workspace A idle',
      metadata: { cwd: '/work/a' },
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      busy: false,
      last_seq: 1,
    };
    const wsBApproval = {
      id: 'session_ws_b',
      workspace_id: 'ws_b',
      title: 'Workspace B approval',
      metadata: { cwd: '/work/b' },
      pending_interaction: 'approval',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:01:00Z',
      busy: true,
      last_seq: 2,
    };
    const original = base.client.listSessions;
    base.client.listSessions = async (params) => {
      if (params?.pinned) return { items: [], has_more: false };
      if (params?.workspace_id === 'ws_a') return { items: [wsASession], has_more: false };
      return { items: [wsBApproval, wsASession], has_more: false };
    };
    writeLayoutPreferences({ filters: { workspaces: ['ws_a'], status: [], archived: 'hide' } });
    try {
      updateHarness.options = null;
      await mountApp();
      await vi.waitFor(() => {
        const seen = updateHarness.options as { hasPendingApproval?: boolean } | null;
        expect(seen?.hasPendingApproval).toBe(true);
      });
    } finally {
      base.client.listSessions = original;
      writeLayoutPreferences({ filters: { workspaces: [], status: [], archived: 'hide' } });
    }
  });

  describe('plugin focus requests', () => {
    // A live request: a window that watches would move to its session.
    const request = { request: { id: 1, pluginId: 'example-plugin', sessionId: 'example-session', at: 0 } };

    async function mountWatching(phone: boolean) {
      const base = appHarness.connection as { client: { pluginNavigation: () => Promise<unknown> } };
      const pluginNavigation = vi.fn(async () => request);
      base.client.pluginNavigation = pluginNavigation;
      vi.stubGlobal('matchMedia', (media: string) => ({
        media,
        matches: media === '(max-width: 767px)'
          || (phone && (media === '(pointer: coarse)' || media === '(pointer: coarse) and (max-width: 639px)')),
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      await mountApp();
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      return pluginNavigation;
    }

    it('are watched outside phone mode', async () => {
      expect(await mountWatching(false)).toHaveBeenCalled();
    });

    it('are never read on a phone, so its page cannot change with nobody touching it', async () => {
      expect(await mountWatching(true)).not.toHaveBeenCalled();
    });
  });

  it('shows a pinned session that sits beyond the first loaded page in the Pinned group', async () => {
    writeLayoutPreferences({ groupBy: 'workspace' });
    const base = appHarness.connection as { client: { listSessions: (query?: { pinned?: boolean }) => Promise<unknown> } };
    const row = (id: string, updatedAt: string, pinned = false) => ({
      id, title: id, workspace_id: 'wd_example', busy: false,
      metadata: pinned ? { cwd: '/work/example', 'kiki.pinned': true } : { cwd: '/work/example' },
      created_at: '2026-01-01T00:00:00Z', updated_at: updatedAt,
    });
    const recent = Array.from({ length: 50 }, (_, i) => row(`recent_${i}`, new Date(Date.UTC(2026, 5, 1, 0, 60 - i)).toISOString()));
    const firstPagePinned = row('pinned_recent', '2026-06-01T02:00:00Z', true);
    const oldPinned = row('pinned_old', '2025-01-01T00:00:00Z', true);
    const original = base.client.listSessions;
    const list = vi.fn(async (query: { pinned?: boolean } = {}) => query.pinned === true
      ? { items: [firstPagePinned, oldPinned], has_more: false }
      : { items: [firstPagePinned, ...recent], has_more: true, next_cursor: 'recent_49' });
    base.client.listSessions = list;
    try {
      await mountApp();
      await vi.waitFor(() => {
        expect(list).toHaveBeenCalledWith(expect.objectContaining({ pinned: true }), expect.anything());
      });
      const block = element('[data-session-group-block="pinned"]');
      const rows = [...container.querySelectorAll('[data-session-group-key="pinned"] [data-session-row]')].map((node) => node.getAttribute('data-session-row'));
      expect(rows).toEqual(['pinned_recent', 'pinned_old']);
      expect(block.querySelector('[data-session-group-count]')?.textContent).toBe('2');
      expect(container.querySelectorAll('[data-session-row="pinned_old"]')).toHaveLength(1);
    } finally {
      base.client.listSessions = original;
      writeLayoutPreferences({ groupBy: 'time' });
    }
  });

  it('unregisters the real App drawer and filter layers on unmount without leaving an Escape consumer', async () => {
    await mountApp();
    await openDrawerAndFilter();
    await unmountApp();
    expect(anyOverlayOpen()).toBe(false);
    expect((await escape()).event.defaultPrevented).toBe(false);
  });

  it('renders StorageMigrationView directly and does not load sessions when storage_mode is maintenance', async () => {
    const conn = appHarness.connection as {
      meta: { server_home_id: string; capabilities: Record<string, unknown>; open_in_apps: unknown[]; storage_mode?: 'maintenance' | 'normal'; storage_status_path?: string };
      client: { listSessions: () => Promise<unknown>; getStorageMigration?: () => Promise<unknown> };
    };
    const originalMeta = conn.meta;
    const originalScope = 'scopeId' in conn ? conn.scopeId : undefined;
    const originalListSessions = conn.client.listSessions;
    const originalGetStorageMigration = conn.client.getStorageMigration;

    const listSessionsSpy = vi.fn(async () => ({ items: [], has_more: false }));
    const getStorageMigrationSpy = vi.fn(async () => ({
      schemaVersion: 1 as const,
      mode: 'maintenance' as const,
      status: {
        schemaVersion: 1 as const,
        homeDir: '/test/home',
        authority: 'legacy' as const,
        phase: 'detecting' as const,
        state: 'ready' as const,
        sources: [],
        progress: { items: 0, bytes: 0 },
        canCancel: false,
        canRollback: false,
        minimumReaderVersion: '0.5.0' as const,
        legacyImportRemovedVersion: '0.6.0' as const,
      },
      actions: ['migrate' as const],
      transition: { state: 'idle' as const },
    }));

    conn.meta = { ...originalMeta, storage_mode: 'maintenance', storage_status_path: '/api/storage' };
    conn.client.listSessions = listSessionsSpy;
    conn.client.getStorageMigration = getStorageMigrationSpy;

    try {
      await mountApp();
      expect(listSessionsSpy).not.toHaveBeenCalled();
      expect(container.querySelector('h1')?.textContent).toContain('Mailbox storage upgrade');
      expect(container.querySelector('[data-action="migrate"]')).not.toBeNull();
    } finally {
      conn.meta = originalMeta;
      if ('scopeId' in conn && originalScope !== undefined) conn.scopeId = originalScope;
      conn.client.listSessions = originalListSessions;
      conn.client.getStorageMigration = originalGetStorageMigration;
    }
  });

  it('switches between maintenance and normal mode and handles connection change on same mounted tree without hook crashes', async () => {
    const conn = appHarness.connection as {
      meta: { server_home_id: string; capabilities: Record<string, unknown>; open_in_apps: unknown[]; storage_mode?: 'maintenance' | 'normal'; storage_status_path?: string };
      client: { listSessions: () => Promise<unknown>; getStorageMigration?: () => Promise<unknown> };
      scopeId: string;
    };
    const originalMeta = conn.meta;
    const originalScope = 'scopeId' in conn ? conn.scopeId : undefined;
    const originalListSessions = conn.client.listSessions;
    const originalGetStorageMigration = conn.client.getStorageMigration;

    const listSessionsSpy = vi.fn(async () => ({ items: [], has_more: false }));
    const getStorageMigrationSpy = vi.fn(async () => ({
      schemaVersion: 1 as const,
      mode: 'maintenance' as const,
      status: {
        schemaVersion: 1 as const,
        homeDir: '/test/home',
        authority: 'legacy' as const,
        phase: 'detecting' as const,
        state: 'ready' as const,
        sources: [],
        progress: { items: 0, bytes: 0 },
        canCancel: false,
        canRollback: false,
        minimumReaderVersion: '0.5.0' as const,
        legacyImportRemovedVersion: '0.6.0' as const,
      },
      actions: ['migrate' as const],
      transition: { state: 'idle' as const },
    }));

    conn.client.listSessions = listSessionsSpy;
    conn.client.getStorageMigration = getStorageMigrationSpy;

    try {
      // 1. Mount in normal mode
      await mountApp();
      expect(container.querySelector('h1')?.textContent).not.toContain('Mailbox storage upgrade');

      // 2. Flip to maintenance mode on the same mounted tree
      conn.meta = { ...originalMeta, storage_mode: 'maintenance', storage_status_path: '/api/storage' };
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <I18nProvider>
              <HostProvider host={browserHost}>
                <MemoryRouter initialEntries={['/usage']}>
                  <App />
                </MemoryRouter>
              </HostProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('h1')?.textContent).toContain('Mailbox storage upgrade');

      // 3. Switch connection scope on same tree while in maintenance
      conn.scopeId = 'remote:srv-2';
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <I18nProvider>
              <HostProvider host={browserHost}>
                <MemoryRouter initialEntries={['/usage']}>
                  <App />
                </MemoryRouter>
              </HostProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('h1')?.textContent).toContain('Mailbox storage upgrade');

      // 4. Flip back to normal mode on the same mounted tree
      conn.meta = { ...originalMeta, storage_mode: 'normal' };
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <I18nProvider>
              <HostProvider host={browserHost}>
                <MemoryRouter initialEntries={['/usage']}>
                  <App />
                </MemoryRouter>
              </HostProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('h1')?.textContent).not.toContain('Mailbox storage upgrade');
    } finally {
      conn.meta = originalMeta;
      if ('scopeId' in conn && originalScope !== undefined) conn.scopeId = originalScope;
      conn.client.listSessions = originalListSessions;
      conn.client.getStorageMigration = originalGetStorageMigration;
    }
  });

  it('steps uiZoom on desktop Ctrl+=/Ctrl+-/Ctrl+0 and Ctrl+wheel while leaving browser mode untouched', async () => {
    const { readSettings } = await import('@kiki/session-core/settings');

    // Browser mode leaves zoom keys to the browser.
    await mountApp();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, cancelable: true }));
    });
    expect(readSettings().uiZoom).toBe(100);

    // Desktop Tauri mode handles keyboard and Ctrl+wheel zoom.
    const desktopHost = {
      ...tauriHost,
      readDesktopPrefs: async () => null,
      writeDesktopPrefs: async () => {},
      onTrayNewSession: () => () => {},
    };
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <HostProvider host={desktopHost}>
              <MemoryRouter initialEntries={['/usage']}>
                <App />
              </MemoryRouter>
            </HostProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, cancelable: true }));
    });
    expect(readSettings().uiZoom).toBe(110);

    await act(async () => {
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, cancelable: true }));
    });
    expect(readSettings().uiZoom).toBe(125);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', code: 'Minus', ctrlKey: true, cancelable: true }));
    });
    expect(readSettings().uiZoom).toBe(110);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, cancelable: true }));
    });
    expect(readSettings().uiZoom).toBe(100);
  });

  it('refreshes the session head immediately when a new session event arrives without waiting for the 15s poll', async () => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    let serverSessions: Array<Record<string, unknown>> = [];
    const listSessions = vi.fn(async (params?: { pinned?: boolean }) => ({
      items: params?.pinned ? [] : serverSessions,
      has_more: false,
    }));
    const conn = appHarness.connection as {
      client: {
        listSessions: typeof listSessions;
        klient: { events: { on: (name: string, fn: (payload: unknown) => void) => { dispose: () => void } } };
      };
    };
    const originalListSessions = conn.client.listSessions;
    const originalEventsOn = conn.client.klient.events.on;
    conn.client.listSessions = listSessions;
    conn.client.klient.events.on = (name: string, fn: (payload: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(fn);
      listeners.set(name, set);
      return { dispose: () => { set.delete(fn); } };
    };

    try {
      await mountApp();
      await vi.waitFor(() => {
        expect(listSessions).toHaveBeenCalled();
      });
      serverSessions = [{
        id: 'session_external_new',
        workspace_id: 'ws_main',
        title: 'External fast thread',
        created_at: '2026-10-10T10:00:00Z',
        updated_at: '2026-10-10T10:00:05Z',
        busy: false,
        metadata: { cwd: '/work' },
        agent_config: { model: '' },
        permission_rules: [],
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_cost_usd: 0, context_tokens: 0, context_limit: 0, turn_count: 0 },
        message_count: 1,
        last_seq: 2,
      }];
      const callsBeforeEvent = listSessions.mock.calls.length;
      await act(async () => {
        for (const fn of listeners.get('session.created') ?? []) {
          fn({ sessionId: 'session_external_new' });
        }
      });
      await vi.waitFor(() => {
        expect(listSessions.mock.calls.length).toBeGreaterThan(callsBeforeEvent);
        expect(container.textContent).toContain('External fast thread');
      }, { timeout: 2_000 });
    } finally {
      conn.client.listSessions = originalListSessions;
      conn.client.klient.events.on = originalEventsOn;
    }
  });

  it('uses sidebar/units when sidebar_groups is advertised, lifts pinned groups once, and suppresses persona home from session groups', async () => {
    const conn = appHarness.connection as {
      meta: { server_home_id: string; capabilities: Record<string, boolean>; open_in_apps: unknown[] };
      client: {
        listSessions: ReturnType<typeof vi.fn>;
        listPersonas: () => Promise<unknown[]>;
        klient: {
          rest: {
            rooms: { listItems: () => Promise<unknown[]> };
            sidebar?: {
              list: ReturnType<typeof vi.fn>;
              resolveUnits: ReturnType<typeof vi.fn>;
              groupMembers: ReturnType<typeof vi.fn>;
            };
          };
          events: { on: () => { dispose: () => void } };
        };
      };
    };
    const originalMeta = conn.meta;
    const originalListSessions = conn.client.listSessions;
    const originalListPersonas = conn.client.listPersonas;
    const listSessionsSpy = vi.fn(async () => ({ items: [], has_more: false }));
    const sidebarRow = (
      id: string,
      title: string,
      updatedAt: string,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      title,
      workspace_id: 'ws_a',
      cwd: '/work/a',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: updatedAt,
      own_updated_at: updatedAt,
      archived: false,
      private: false,
      pinned: false,
      busy: false,
      executing: false,
      pending_interaction: 'none' as const,
      last_seq: 1,
      cleanup_pending: false,
      member_role: 'standalone' as const,
      ...extra,
    });
    const pinnedGroup = {
      kind: 'group' as const,
      id: 'grp_old_pin',
      opener_id: 's_pin_open',
      title: 'Pinned family',
      workspace_id: 'ws_a',
      created_at: '2025-01-01T00:00:00Z',
      updated_at: '2025-01-02T00:00:00Z',
      sort_at: Date.parse('2025-01-02T00:00:00Z'),
      has_pinned: true,
      busy: false,
      executing: false,
      pending_interaction: 'none' as const,
      cleanup_pending: false,
      member_count: 2,
      members: [
        sidebarRow('s_pin_open', 'Pinned opener', '2025-01-01T00:00:00Z', { group_id: 'grp_old_pin', member_role: 'opener' }),
        sidebarRow('s_pin_child', 'Pinned child', '2025-01-02T00:00:00Z', { group_id: 'grp_old_pin', pinned: true, member_role: 'member' }),
      ],
    };
    const personaGroup = {
      kind: 'group' as const,
      id: 'grp_persona',
      opener_id: 'p_home',
      title: 'Persona home',
      workspace_id: 'ws_a',
      created_at: '2026-06-01T00:00:00Z',
      updated_at: '2026-06-01T02:00:00Z',
      sort_at: Date.parse('2026-06-01T02:00:00Z'),
      has_pinned: false,
      busy: false,
      executing: false,
      pending_interaction: 'none' as const,
      cleanup_pending: false,
      member_count: 2,
      members: [
        sidebarRow('p_home', 'Persona home', '2026-06-01T01:00:00Z', { group_id: 'grp_persona', member_role: 'opener', persona_id: 'xiao-you' }),
        sidebarRow('p_topic', 'Persona side topic', '2026-06-01T02:00:00Z', { group_id: 'grp_persona', member_role: 'member', persona_id: 'xiao-you' }),
      ],
    };
    const sidebarList = vi.fn(async (query?: { pinned?: boolean }) => ({
      revision: 1,
      generation: 1,
      units: query?.pinned === true ? [pinnedGroup] : [personaGroup],
      has_more: false,
    }));
    conn.meta = { server_home_id: 'main', capabilities: { sidebar_groups: true, sidebar_flat_sessions: true }, open_in_apps: [] };
    conn.client.listSessions = listSessionsSpy;
    conn.client.listPersonas = async () => [{
      id: 'xiao-you',
      name: '小柚',
      revision: 'rev-1',
      archived: false,
      homeSessionId: 'p_home',
    }];
    conn.client.klient.rest.sidebar = {
      list: sidebarList,
      resolveUnits: vi.fn(async () => ({ revision: 1, generation: 1, units: [], missing_session_ids: [], missing_group_ids: [] })),
      groupMembers: vi.fn(async () => ({ revision: 1, group_id: 'grp_old_pin', member_count: 2, members: [], has_more: false })),
    };
    writeLayoutPreferences({ groupBy: 'workspace' });
    try {
      await mountApp();
      await vi.waitFor(() => {
        expect(container.querySelector('[data-session-group-key="pinned"] [data-session-row="s_pin_open"]')).not.toBeNull();
        expect(container.querySelector('[data-session-group-key="pinned"] [data-session-row="s_pin_child"]')).not.toBeNull();
        expect(container.querySelector('[data-session-row="p_topic"]')).not.toBeNull();
      }, { timeout: 2_000 });
      expect(listSessionsSpy).not.toHaveBeenCalled();
      expect(container.querySelectorAll('[data-sidebar-unit-group]')).toHaveLength(0);
      // Persona current home is suppressed from session groups; its lone remaining topic unwraps as a standalone row.
      expect(container.querySelector('[data-session-row="p_home"]')).toBeNull();
      expect(container.querySelector('[data-sidebar-unit-group="grp_persona"]')).toBeNull();
    } finally {
      conn.meta = originalMeta;
      conn.client.listSessions = originalListSessions;
      conn.client.listPersonas = originalListPersonas;
      delete conn.client.klient.rest.sidebar;
      writeLayoutPreferences({ groupBy: 'time' });
    }
  });

  it('keeps the main .app-stage DOM node mounted across desktop sidebar collapse, 1360px, and 768px crossings', async () => {
    let viewportWidth = 1440;
    const listeners = new Map<string, Set<() => void>>();
    const evalMedia = (media: string) => {
      const maxMatch = media.match(/\(max-width:\s*(\d+)px\)/);
      if (maxMatch) return viewportWidth <= Number(maxMatch[1]);
      const minMatch = media.match(/\(min-width:\s*(\d+)px\)/);
      if (minMatch) return viewportWidth >= Number(minMatch[1]);
      return false;
    };
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      get matches() { return evalMedia(media); },
      addEventListener: (_event: string, listener: () => void) => {
        let bucket = listeners.get(media);
        if (!bucket) {
          bucket = new Set();
          listeners.set(media, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        listeners.get(media)?.delete(listener);
      },
    }));
    const setViewportWidth = async (nextWidth: number) => {
      viewportWidth = nextWidth;
      await act(async () => {
        for (const bucket of listeners.values()) {
          for (const listener of bucket) listener();
        }
      });
    };

    writeLayoutPreferences({ sidebarCollapsed: false });
    await mountApp();
    const initialStage = container.querySelector('.app-stage');
    expect(initialStage).not.toBeNull();

    // 1. Toggle desktop sidebar collapse/expand at 1440px.
    await act(async () => { writeLayoutPreferences({ sidebarCollapsed: true }); });
    expect(container.querySelector('.app-stage')).toBe(initialStage);
    await act(async () => { writeLayoutPreferences({ sidebarCollapsed: false }); });
    expect(container.querySelector('.app-stage')).toBe(initialStage);

    // 2. Cross 1360px threshold (1440 -> 1200 -> 1440).
    await setViewportWidth(1200);
    expect(container.querySelector('.app-stage')).toBe(initialStage);
    await setViewportWidth(1440);
    expect(container.querySelector('.app-stage')).toBe(initialStage);

    // 3. Cross 768px drawerStage threshold (1440 -> 600 -> 1440).
    await setViewportWidth(600);
    expect(container.querySelector('.app-stage')).toBe(initialStage);
    await setViewportWidth(1440);
    expect(container.querySelector('.app-stage')).toBe(initialStage);
  });

  it('keeps desktop drawers inside stage non-nested so Drawer.Backdrop renders, while mobile drawer still activates Drawer.Indent', async () => {
    let viewportWidth = 1440;
    const listeners = new Map<string, Set<() => void>>();
    const evalMedia = (media: string) => {
      const maxMatch = media.match(/\(max-width:\s*(\d+)px\)/);
      if (maxMatch) return viewportWidth <= Number(maxMatch[1]);
      const minMatch = media.match(/\(min-width:\s*(\d+)px\)/);
      if (minMatch) return viewportWidth >= Number(minMatch[1]);
      return false;
    };
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      get matches() { return evalMedia(media); },
      addEventListener: (_event: string, listener: () => void) => {
        let bucket = listeners.get(media);
        if (!bucket) {
          bucket = new Set();
          listeners.set(media, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        listeners.get(media)?.delete(listener);
      },
    }));
    const setViewportWidth = async (nextWidth: number) => {
      viewportWidth = nextWidth;
      await act(async () => {
        for (const bucket of listeners.values()) {
          for (const listener of bucket) listener();
        }
      });
    };

    let renderDesktopSheet = true;
    appHarness.stageExtra = () =>
      renderDesktopSheet ? (
        <Drawer.Root open>
          <Drawer.Portal>
            <Drawer.Backdrop data-test-stage-drawer-backdrop="" />
            <Drawer.Viewport>
              <Drawer.Popup data-test-stage-drawer-popup="">Desktop Compact Sheet</Drawer.Popup>
            </Drawer.Viewport>
          </Drawer.Portal>
        </Drawer.Root>
      ) : null;

    await mountApp();
    // On desktop, Drawer.Root inside stageNode MUST NOT inherit a nested DialogRootContext:
    // Drawer.Backdrop must mount and Drawer.Popup must NOT have data-nested.
    const stageBackdrop = document.querySelector('[data-test-stage-drawer-backdrop]');
    const stagePopup = document.querySelector('[data-test-stage-drawer-popup]');
    expect(stageBackdrop).not.toBeNull();
    expect(stagePopup).not.toBeNull();
    expect(stagePopup?.hasAttribute('data-nested')).toBe(false);

    // Close the inner sheet, switch to mobile width (<768px), and open the mobile sidebar drawer:
    // Drawer.Indent must still coordinate via Drawer.Provider and receive data-active.
    renderDesktopSheet = false;
    await setViewportWidth(600);
    await mountApp();
    const indent = container.querySelector('.kiki-drawer-indent');
    expect(indent?.hasAttribute('data-inactive')).toBe(true);
    const openBtn = container.querySelector<HTMLButtonElement>('button[aria-controls="app-sidebar"]');
    expect(openBtn).not.toBeNull();
    await act(async () => { openBtn!.click(); });
    expect(indent?.hasAttribute('data-active')).toBe(true);
    expect(container.querySelector('[data-sidebar-backdrop]')).not.toBeNull();
  });
});
