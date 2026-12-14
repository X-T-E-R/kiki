// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PluginGuiSlotContribution, RemoteConnection } from '@kiki/protocol';
import { readLayoutPreferences, resetLayoutPreferencesForTests, writeLayoutPreferences } from '@kiki/session-core/settings';
import { configureSpaceStorage } from '@kiki/session-core/storage';

import { HostProvider, browserHost, type HostAdapter } from '../host';
import { I18nProvider } from '../i18n';
import { registerSessionPluginPanelOpener } from '../lib/pluginPanelPreview';
import { ConnectionContext, type ConnectionValue } from '../state/connection';
import { AppRail } from './AppRail';
import { pluginGuiSlotsQueryKey } from './plugins/PluginComposerSlots';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function LocationProbe({ onChange }: { readonly onChange: (href: string) => void }) {
  const loc = useLocation();
  onChange(`${loc.pathname}${loc.search}`);
  return null;
}

function makeRemote(id: string, overrides: Partial<RemoteConnection> & Record<string, unknown> = {}): RemoteConnection {
  return Object.assign(
    {
      id,
      label: id,
      endpoint: 'https://100.64.0.2:19918',
      target: {
        homeId: `00000000-0000-4000-8000-${id.replaceAll(/[^0-9a-f]/gi, '0').padStart(12, '0').slice(-12)}`,
        hostId: id,
        protocol: 1 as const,
      },
      credentialRef: '9d5b4bd0-8f2b-4a1f-9f37-52c1b48a1a01',
      purposes: ['gui' as const],
      enabled: true,
      backgroundSummary: true,
      state: 'online' as const,
      activeLeases: 0,
    },
    overrides,
  );
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('AppRail Zone 2 5-tone remote dots & Zone 3 plugin rail slots (real seams)', () => {
  const roots: Root[] = [];
  const hosts: HTMLElement[] = [];

  beforeEach(() => {
    localStorage.clear();
    resetLayoutPreferencesForTests();
    configureSpaceStorage(null);
    localStorage.setItem('kiki.locale', 'zh');
    writeLayoutPreferences({
      pinnedRailPlugins: undefined,
      unpinnedRailPlugins: undefined,
      autoHideSingleSpaceRail: undefined,
    });
  });

  afterEach(async () => {
    await act(async () => {
      while (roots.length > 0) roots.pop()?.unmount();
    });
    while (hosts.length > 0) hosts.pop()?.remove();
    configureSpaceStorage(null);
  });

  async function mountRail(options: {
    readonly initialEntry?: string;
    readonly remotes?: readonly RemoteConnection[];
    readonly localSpaces?: ReadonlyArray<{ id: string; name: string; color?: string; path: string }>;
    readonly slots?: readonly PluginGuiSlotContribution[];
    readonly hostOverride?: HostAdapter;
    readonly localSpaceKey?: string;
    readonly metaCurrentSpaceId?: string;
  }) {
    const {
      initialEntry = '/new',
      remotes = [],
      localSpaces = [],
      slots = [],
      hostOverride = browserHost,
      localSpaceKey = 'main',
      metaCurrentSpaceId,
    } = options;
    const container = document.createElement('div');
    document.body.append(container);
    hosts.push(container);
    const root = createRoot(container);
    roots.push(root);

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    queryClient.setQueryData(pluginGuiSlotsQueryKey('rail-test-scope', {}), slots);

    const fakeClient = {
      baseUrl: 'http://127.0.0.1:65530',
      klient: {
        rest: {
          connections: {
            list: async () => remotes,
          },
          spaces: {
            list: async () => ({ items: localSpaces }),
          },
          homes: {
            list: async () => ({ items: localSpaces }),
          },
        },
      },
      requestApiJson: async (_method: string, path: string) => {
        if (path === '/remote-connections/relays') {
          return {
            schemaVersion: 1,
            inboundEnabled: true,
            standbyNodeIds: [],
            nodes: [
              {
                id: 'node-1',
                label: 'Lab Relay',
                url: 'wss://relay.example.test',
                role: 'auto',
                enabled: true,
                tokenConfigured: true,
                slot: 'home',
                connected: true,
                rttMs: 48,
              },
            ],
            subscriptions: [],
          };
        }
        return null;
      },
    };

    const fakeConn = {
      scopeId: 'rail-test-scope',
      client: fakeClient,
      localClient: fakeClient,
      meta: {
        server_home_id: '11111111-0000-4000-8000-000000000001',
        ...(metaCurrentSpaceId !== undefined ? { current_space_id: metaCurrentSpaceId } : {}),
      },
      connectionId: undefined,
      sshLabel: undefined,
      connectionSource: 'local',
      localSpaceKey,
    } as unknown as ConnectionValue;

    let currentHref = initialEntry;
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <HostProvider host={hostOverride}>
              <ConnectionContext.Provider value={fakeConn}>
                <MemoryRouter initialEntries={[initialEntry]}>
                  <LocationProbe onChange={(href) => { currentHref = href; }} />
                  <AppRail
                    sessionPanelOpen
                    needsYouCount={0}
                    unreadCount={0}
                    multiSpaceSources={[]}
                  />
                </MemoryRouter>
              </ConnectionContext.Provider>
            </HostProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks(6);
    return { container, getHref: () => currentHref };
  }

  it('renders 0px for Zone 3 when no rail plugins exist and deduplicates 5-tone remote space tiles', async () => {
    const sharedLaptopHome = '22222222-0000-4000-8000-000000000002';
    const remotes = [
      makeRemote('ws-online', { label: 'Workstation A', state: 'online', rttMs: 8 }),
      makeRemote('mac-slow', {
        label: 'Studio Laptop',
        target: { homeId: sharedLaptopHome, hostId: 'mac-1', protocol: 1 },
        state: 'online',
        rttMs: 2134,
      }),
      makeRemote('mac-stale-dup', {
        label: 'Studio Laptop Stale',
        target: { homeId: sharedLaptopHome, hostId: 'mac-0', protocol: 1 },
        state: 'offline',
      }),
      Object.assign(makeRemote('box-recovering', { label: 'Studio Box', state: 'offline' }), { state: 'reconnecting' }),
      makeRemote('box-auth', { label: 'Auth Box', state: 'authentication_required' }),
      makeRemote('box-off', { label: 'Cold Box', state: 'offline' }),
    ];

    const { container } = await mountRail({
      initialEntry: '/new',
      remotes,
      localSpaces: [
        { id: 'main', name: 'Main space', path: 'C:/Users/example/.kiki' },
        { id: 'h-niatavern01', name: '妮娅 · 私语酒馆', color: '#945439', path: 'C:/Users/example/.kiki-spaces/nia' },
      ],
    });
    expect(container.querySelector('[data-rail-plugins]')).toBeNull();

    // Zero native HTML `title=` attributes anywhere inside `[data-app-rail]`.
    expect(container.querySelectorAll('[data-app-rail] [title]')).toHaveLength(0);

    // Cardless 3-control Global Aggregation Group (`spaces -> usage -> inbox`); `全部空间` lives in `[data-rail-spaces]` Slot 1 directly above `本机`.
    const aggGroup = container.querySelector<HTMLElement>('[data-rail-aggregated-group]')!;
    expect(aggGroup.className).not.toContain('before:rounded-[12px]');
    expect(aggGroup.className).not.toContain('before:ring-1');
    const aggButtons = [...aggGroup.querySelectorAll<HTMLButtonElement>('button')];
    expect(aggButtons).toHaveLength(3);
    expect(aggButtons[0]?.hasAttribute('data-rail-all-spaces')).toBe(true);
    expect(aggButtons[1]?.hasAttribute('data-rail-agg-usage')).toBe(true);
    expect(aggButtons[2]?.hasAttribute('data-rail-agg-inbox')).toBe(true);
    expect(container.querySelector('[data-rail-aggregated-group] [data-rail-all-conversations]')).toBeNull();
    const spaceTiles = [...container.querySelectorAll<HTMLElement>('[data-rail-spaces] [data-rail-space]')].map(
      (el) => el.dataset['railSpace'],
    );
    expect(spaceTiles.slice(0, 2)).toEqual(['all', 'local:main']);
    expect(container.querySelector('[data-rail-spaces] [data-rail-all-conversations]')?.getAttribute('aria-current')).toBe('page');
    expect(container.querySelector('[data-rail-all-spaces]')?.getAttribute('aria-current')).toBeNull();

    // Silence = healthy: `online` and `offline` render zero cutout dot; actionable/degraded states render single cutout dot.
    const onlineTile = container.querySelector('[data-rail-space="remote:ws-online"]')!;
    expect(onlineTile.getAttribute('data-rail-space-dot')).toBe('online');
    expect(onlineTile.querySelector('[data-rail-space-cutout-dot]')).toBeNull();

    const slowTile = container.querySelector('[data-rail-space="remote:mac-slow"]')!;
    expect(slowTile.getAttribute('data-rail-space-dot')).toBe('degraded');
    expect(slowTile.querySelector('[data-rail-space-cutout-dot="degraded"]')).not.toBeNull();

    expect(container.querySelector('[data-rail-space="remote:mac-stale-dup"]')).toBeNull();
    expect(container.querySelector('[data-rail-space="remote:box-recovering"] [data-rail-space-cutout-dot="reconnecting"]')).not.toBeNull();
    expect(container.querySelector('[data-rail-space="remote:box-auth"] [data-rail-space-cutout-dot="action-required"]')).not.toBeNull();

    const offlineTile = container.querySelector('[data-rail-space="remote:box-off"]')!;
    expect(offlineTile.getAttribute('data-rail-space-dot')).toBe('offline');
    expect(offlineTile.querySelector('[data-rail-space-cutout-dot]')).toBeNull();

    // Local subspace renders centered bottom color bar, not corner dot.
    expect(container.querySelector('[data-rail-space="space:h-niatavern01"] [data-rail-space-color-bar]')).not.toBeNull();

    // Footer collapse button uses PanelLeftClose with aria-expanded="true".
    const collapseBtn = container.querySelector('[data-sidebar-toggle="collapse"]')!;
    expect(collapseBtn.getAttribute('aria-expanded')).toBe('true');
    expect(collapseBtn.querySelector('[data-icon="panelLeftClose"]')).not.toBeNull();
  });

  it('binds Ctrl+1..9 only on desktop host (never browserHost and never Ctrl+0) and disables unavailable plugins on child /h/:homeId routes', async () => {
    const remotes = [makeRemote('ws-online', { label: 'Mac', state: 'online', rttMs: 12 })];
    const localSpaces = [
      { id: 'main', name: 'Main space', path: 'C:/Users/example/.kiki' },
      { id: 'h-niatavern01', name: '妮娅 · 私语酒馆', color: '#945439', path: 'C:/Users/example/.kiki-spaces/nia' },
      { id: 'h-subtext01', name: 'Subtext', color: '#475569', path: 'C:/Users/example/.kiki-spaces/subtext' },
    ];
    const slots: PluginGuiSlotContribution[] = [
      {
        slot: 'rail-item',
        pluginId: 'plug-main-only',
        id: 'panel:p1',
        panelId: 'p1',
        bridge: 'kiki.panel.v1',
        title: { default: 'Main Only Plugin' },
        openMode: 'page',
        defaultPinned: true,
        dotTone: 'none',
        order: 10,
      },
    ];

    // 1. Browser host does NOT intercept Ctrl+2.
    writeLayoutPreferences({ spaceScope: 'all' });
    await mountRail({ initialEntry: '/new', remotes, localSpaces, slots, hostOverride: browserHost });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit2', key: '2', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(readLayoutPreferences().spaceScope).toBe('all');

    // 2. Desktop host binds Ctrl+2 -> `local:main`, Ctrl+3 -> `remote:ws-online`, Ctrl+4 -> `local:h-niatavern01` (`plugins=true`), Ctrl+5 -> `local:h-subtext01` (`plugins=false`), Ctrl+1 -> `all`, and ignores Ctrl+0.
    const desktopHost = { ...browserHost, kind: 'electron' as const } as unknown as HostAdapter;
    const prevFetch = globalThis.fetch;
    const requestedPluginUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedPluginUrls.push(url);
      if (url.includes('/api/api/')) {
        return new Response(JSON.stringify({ code: 40401, msg: 'double_api_forbidden', data: null }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/local-homes/h-subtext01/plugins/gui-slots')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { slots: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/local-homes/h-niatavern01/plugins/gui-slots')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { slots } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 40401, msg: 'unexpected_url', data: null }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const mounted = await mountRail({ initialEntry: '/new', remotes, localSpaces, slots, hostOverride: desktopHost });
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit2', key: '2', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(readLayoutPreferences().spaceScope).toBe('local:main');

      const zeroEvt = new KeyboardEvent('keydown', { code: 'Digit0', key: '0', ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => { window.dispatchEvent(zeroEvt); });
      expect(zeroEvt.defaultPrevented).toBe(false);

      // Ctrl+3 -> paired remote `/p/ws-online/new` must NOT hit any fabricated `/proxy` plugin URL and must keep rail plugins enabled!
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit3', key: '3', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await flushMicrotasks(4);
      expect(mounted.getHref()).toBe('/p/ws-online/new');
      const plugBtnOnRemote = mounted.container.querySelector<HTMLButtonElement>('[data-rail-plugin="plug-main-only:p1"]')!;
      expect(plugBtnOnRemote.getAttribute('data-rail-plugin-unavailable')).toBeNull();
      expect(requestedPluginUrls.some((u) => u.includes('/proxy'))).toBe(false);

      // Ctrl+4 -> child space `h-niatavern01` (`plugins=true`) hits `/api/local-homes/h-niatavern01/plugins/gui-slots` (no double `/api`) and keeps plugin enabled!
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit4', key: '4', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await flushMicrotasks(6);
      expect(readLayoutPreferences().spaceScope).toBe('local:h-niatavern01');
      expect(mounted.getHref()).toBe('/h/h-niatavern01/new');
      const plugBtnOnSiyu = mounted.container.querySelector<HTMLButtonElement>('[data-rail-plugin="plug-main-only:p1"]')!;
      expect(plugBtnOnSiyu.getAttribute('data-rail-plugin-unavailable')).toBeNull();

      // Ctrl+5 -> child space `h-subtext01` (`plugins=false`, returning `[]`) dims/disables `plug-main-only` and clicking it is a no-op!
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit5', key: '5', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await flushMicrotasks(6);
      expect(readLayoutPreferences().spaceScope).toBe('local:h-subtext01');
      expect(mounted.getHref()).toBe('/h/h-subtext01/new');
      const plugBtn = mounted.container.querySelector<HTMLButtonElement>('[data-rail-plugin="plug-main-only:p1"]')!;
      expect(plugBtn.getAttribute('data-rail-plugin-unavailable')).toBe('true');
      await act(async () => { plugBtn.click(); });
      expect(mounted.getHref()).toBe('/h/h-subtext01/new');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('pins kiki-relay by default with ok dot, opens page vs workspace panels, unpins via right-click menu, and overflows >5 items', async () => {
    const slots: PluginGuiSlotContribution[] = [
      {
        slot: 'sidebar-panel',
        pluginId: 'kiki-relay',
        id: 'panel:relay',
        panelId: 'relay',
        bridge: 'kiki.panel.v1',
        title: { default: 'Encrypted Relay' },
        order: 20,
      },
      ...[1, 2, 3, 4, 5].map((idx) => ({
        slot: 'rail-item' as const,
        pluginId: `plug-${idx}`,
        id: `panel:p${idx}`,
        panelId: `p${idx}`,
        bridge: 'kiki.panel.v1' as const,
        title: { default: `Plugin ${idx}` },
        openMode: 'workspace' as const,
        defaultPinned: true,
        dotTone: 'none' as const,
        order: 30 + idx,
      })),
    ];

    const openedWorkspacePanels: Array<{ pluginId: string; panelId: string }> = [];
    const openerHandle = registerSessionPluginPanelOpener({
      sessionId: 'sess-1',
      open: (req) => {
        openedWorkspacePanels.push({ pluginId: req.pluginId, panelId: req.panelId });
      },
    });

    try {
      const { container, getHref } = await mountRail({ initialEntry: '/s/sess-1', slots });
      const zone = container.querySelector('[data-rail-plugins]');
      expect(zone).not.toBeNull();

      // 6 pinned items -> 5 inline + `+1` overflow trigger.
      expect(zone!.querySelectorAll('[data-rail-plugin]')).toHaveLength(5);
      expect(zone!.querySelector('[data-rail-plugins-overflow="1"]')).not.toBeNull();

      const relayBtn = zone!.querySelector<HTMLButtonElement>('[data-rail-plugin="kiki-relay:relay"]')!;
      expect(relayBtn).not.toBeNull();
      expect(relayBtn.querySelector('[data-rail-plugin-dot="ok"]')).not.toBeNull();

      // `openMode: 'workspace'` opens inside the active session's PreviewWorkspace!
      const workspaceBtn = zone!.querySelector<HTMLButtonElement>('[data-rail-plugin="plug-1:p1"]')!;
      await act(async () => { workspaceBtn.click(); });
      expect(openedWorkspacePanels).toEqual([{ pluginId: 'plug-1', panelId: 'p1' }]);

      // `openMode: 'page'` navigates to `/capabilities?panel=kiki-relay%3Arelay&session=sess-1`.
      await act(async () => { relayBtn.click(); });
      expect(getHref()).toBe('/capabilities?panel=kiki-relay%3Arelay&session=sess-1');

      // Right-click kiki-relay -> unpin from leftmost rail.
      await act(async () => {
        relayBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 24, clientY: 320 }));
      });
      const menu = document.body.querySelector('[data-rail-plugin-menu]');
      expect(menu).not.toBeNull();
      const unpinBtn = menu!.querySelector<HTMLButtonElement>('[data-menu-item="unpin"]')!;
      await act(async () => { unpinBtn.click(); });
      expect(readLayoutPreferences().unpinnedRailPlugins).toEqual(['kiki-relay:relay']);
      expect(container.querySelector('[data-rail-plugin="kiki-relay:relay"]')).toBeNull();
    } finally {
      openerHandle.unregister();
    }
  });

  it('anchors isolated unregistered child space on itself, hides all/main/+ tiles, skips readMainFleet, and keeps inbox/usage scoped to self', async () => {
    localStorage.clear();
    localStorage.setItem('kiki.locale', 'zh');
    configureSpaceStorage({ homeId: 'h-ctf', name: 'CTF', color: '#8a5a44' });
    resetLayoutPreferencesForTests();
    const readMainFleet = vi.fn(async () => ({ mainHomeId: 'main' as const, remoteConnections: [makeRemote('mac-1', { label: 'Mac' })] }));
    const desktopHost = {
      ...browserHost,
      kind: 'electron',
      readMainFleet,
    } as unknown as HostAdapter;

    const { container, getHref } = await mountRail({
      initialEntry: '/new',
      localSpaces: [{ id: 'h-ctf', name: 'CTF', color: '#8a5a44', path: 'D:/Spaces/ctf' }],
      hostOverride: desktopHost,
      localSpaceKey: 'h-ctf',
      metaCurrentSpaceId: 'h-ctf',
    });

    expect(readMainFleet).not.toHaveBeenCalled();
    expect(container.querySelector('[data-rail-space="all"]')).toBeNull();
    expect(container.querySelector('[data-rail-space="local:main"]')).toBeNull();
    expect(container.querySelector('[data-rail-add-space]')).toBeNull();
    const selfTile = container.querySelector<HTMLButtonElement>('[data-rail-space="space:h-ctf"]');
    expect(selfTile).not.toBeNull();
    expect(selfTile?.getAttribute('aria-current')).toBe('page');

    // Clicking Inbox and Usage in an isolated single space must never flip spaceScope into `'all'`.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-rail-agg-inbox]')!.click();
    });
    expect(readLayoutPreferences().spaceScope).toBe('local:h-ctf');
    expect(readLayoutPreferences().sidebarMode).toBe('inbox');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-rail-agg-usage]')!.click();
    });
    expect(getHref()).toBe('/usage');
    expect(readLayoutPreferences().spaceScope).toBe('local:h-ctf');
    expect(container.querySelector('[data-rail-agg-usage]')?.getAttribute('aria-current')).toBe('page');

    // Clicking the self tile returns cleanly to conversations with self highlighted.
    await act(async () => {
      selfTile!.click();
    });
    expect(readLayoutPreferences().spaceScope).toBe('local:h-ctf');
    expect(readLayoutPreferences().sidebarMode).toBe('sessions');
    expect(selfTile?.getAttribute('aria-current')).toBe('page');
  });

  it.each(['local:main', 'local:h-removed-sibling'] as const)(
    'clamps stale persisted spaceScope (%s) onto the isolated self tile in AppRail (S1)',
    async (staleScope) => {
      localStorage.clear();
      localStorage.setItem('kiki.locale', 'zh');
      configureSpaceStorage({ homeId: 'h-ctf', name: 'CTF', color: '#8a5a44' });
      resetLayoutPreferencesForTests();
      writeLayoutPreferences({ spaceScope: staleScope });
      const desktopHost = {
        ...browserHost,
        kind: 'electron',
        readMainFleet: vi.fn(async () => ({ mainHomeId: 'main' as const, remoteConnections: [] })),
      } as unknown as HostAdapter;

      const { container } = await mountRail({
        initialEntry: '/new',
        localSpaces: [{ id: 'h-ctf', name: 'CTF', color: '#8a5a44', path: 'D:/Spaces/ctf' }],
        hostOverride: desktopHost,
        localSpaceKey: 'h-ctf',
        metaCurrentSpaceId: 'h-ctf',
      });

      expect(container.querySelector('[data-rail-space="all"]')).toBeNull();
      expect(container.querySelector('[data-rail-space="local:main"]')).toBeNull();
      expect(container.querySelector('[data-rail-space="space:h-ctf"]')?.getAttribute('aria-current')).toBe('page');
    },
  );

  it('anchors a registered child window on itself by default and synthesizes self even if /homes omits it', async () => {
    localStorage.clear();
    localStorage.setItem('kiki.locale', 'zh');
    configureSpaceStorage({ homeId: 'h-siyu', name: '私语酒馆', color: '#945439' });
    resetLayoutPreferencesForTests();
    const desktopHost = {
      ...browserHost,
      kind: 'electron',
      readMainFleet: async () => ({ mainHomeId: 'main' as const, remoteConnections: [] }),
    } as unknown as HostAdapter;

    // Case A: registered child space where /homes returns [main, h-siyu] with fresh localStorage (no stored spaceScope).
    const registered = await mountRail({
      initialEntry: '/new',
      localSpaces: [
        { id: 'main', name: 'Main space', path: 'C:/Users/example/.kiki' },
        { id: 'h-siyu', name: '私语酒馆', color: '#945439', path: 'C:/Users/example/.kiki-spaces/siyu' },
      ],
      hostOverride: desktopHost,
      localSpaceKey: 'h-siyu',
      metaCurrentSpaceId: 'h-siyu',
    });
    expect(registered.container.querySelector('[data-rail-space="all"]')?.getAttribute('aria-current')).toBeNull();
    expect(registered.container.querySelector('[data-rail-space="local:main"]')).not.toBeNull();
    expect(registered.container.querySelector('[data-rail-space="space:h-siyu"]')?.getAttribute('aria-current')).toBe('page');

    // Case B: even if /homes omits the current child space, AppRail still synthesizes and highlights self so the user cannot get lost.
    const missingSelf = await mountRail({
      initialEntry: '/new',
      localSpaces: [{ id: 'main', name: 'Main space', path: 'C:/Users/example/.kiki' }],
      hostOverride: desktopHost,
      localSpaceKey: 'h-siyu',
      metaCurrentSpaceId: 'h-siyu',
    });
    expect(missingSelf.container.querySelector('[data-rail-space="space:h-siyu"]')?.getAttribute('aria-current')).toBe('page');
  });
});
