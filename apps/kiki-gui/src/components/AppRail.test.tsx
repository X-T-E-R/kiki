// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { PluginGuiSlotContribution, RemoteConnection } from '@kiki/protocol';
import { readLayoutPreferences, writeLayoutPreferences } from '@kiki/session-core/settings';

import { HostProvider, browserHost } from '../host';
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
        homeId: `00000000-0000-4000-8000-${id.replace(/[^0-9a-f]/gi, '0').padStart(12, '0').slice(-12)}`,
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
  });

  async function mountRail(options: {
    readonly initialEntry?: string;
    readonly remotes?: readonly RemoteConnection[];
    readonly slots?: readonly PluginGuiSlotContribution[];
  }) {
    const { initialEntry = '/new', remotes = [], slots = [] } = options;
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
            list: async () => ({ items: [] }),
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
      meta: { server_home_id: '11111111-0000-4000-8000-000000000001' },
      connectionId: undefined,
      sshLabel: undefined,
      connectionSource: 'local',
      localSpaceKey: 'main',
    } as unknown as ConnectionValue;

    let currentHref = initialEntry;
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <HostProvider host={browserHost}>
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

    const { container } = await mountRail({ initialEntry: '/new', remotes });
    expect(container.querySelector('[data-rail-plugins]')).toBeNull();

    expect(container.querySelector('[data-rail-space="remote:ws-online"]')?.getAttribute('data-rail-space-dot')).toBe('online');
    expect(container.querySelector('[data-rail-space="remote:mac-slow"]')?.getAttribute('data-rail-space-dot')).toBe('degraded');
    expect(container.querySelector('[data-rail-space="remote:mac-stale-dup"]')).toBeNull();
    expect(container.querySelector('[data-rail-space="remote:box-recovering"]')?.getAttribute('data-rail-space-dot')).toBe('reconnecting');
    expect(container.querySelector('[data-rail-space="remote:box-auth"]')?.getAttribute('data-rail-space-dot')).toBe('action-required');
    expect(container.querySelector('[data-rail-space="remote:box-off"]')?.getAttribute('data-rail-space-dot')).toBe('offline');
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
});
