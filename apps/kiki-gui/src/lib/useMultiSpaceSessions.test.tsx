// @vitest-environment jsdom

import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteConnection, SidebarUnit } from '@kiki/protocol';
import { projectSidebarUnitGroups } from '@kiki/session-core/sessions';
import type { HostAdapter } from '../host';
import { HostProvider, browserHost } from '../host';
import { I18nProvider } from '../i18n';
import { ConnectionContext, type ConnectionValue } from '../state/connection';
import { PlaceClientPoolContext, type PlaceClientPoolValue } from '../state/placeClients';
import { useSpaceStatuses } from './spaces';
import {
  useLocalHomeStatuses,
  useMultiSpaceSessions,
  type LocalHomeStatusItem,
  type MultiSpaceSessionsResult,
} from './useMultiSpaceSessions';

const harness = {
  remoteConnections: [] as RemoteConnection[],
  remoteClients: new Map<string, unknown>(),
  connection: {
    scopeId: 'local',
    spaceKey: 'main',
    localSpaceKey: 'main',
    client: {
      baseUrl: 'http://local.example.test',
      meta: async () => ({ server_home_id: 'home_local', capabilities: { sidebar_groups: true, sidebar_flat_sessions: true } }),
      klient: {
        rest: {
          connections: {
            list: async () => harness.remoteConnections,
          },
          homes: {
            list: async () => ({ items: [] }),
          },
          sidebar: { list: vi.fn(), resolveUnits: vi.fn(), groupMembers: vi.fn() },
        },
      },
    },
    localClient: null,
    config: { url: 'http://local.example.test', token: '' },
    meta: { server_home_id: 'home_local', capabilities: { sidebar_groups: true, sidebar_flat_sessions: true } },
    wsStatus: 'open',
  },
  placePool: {
    getOrCreateEntry: () => null,
    getOrCreateClient: (id: string) => harness.remoteClients.get(id) ?? null,
    revoke: vi.fn(),
    retainOnly: vi.fn(),
    subscribeMutation: vi.fn(() => () => {}),
  },
};

function makeRow(id: string, title: string, updatedAt: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    workspace_id: 'ws_shared',
    cwd: '/work/shared',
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
    ...extra,
  };
}

describe('useMultiSpaceSessions sidebar_groups & cross-host coalescing', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    harness.remoteConnections = [];
    harness.remoteClients.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('probes remote meta for sidebar_groups, runs cross-host resolveUnits, preserves origin prefixes, and marks legacy/offline partial coverage', async () => {
    const connPeer: RemoteConnection = {
      id: 'conn_peer',
      name: 'Peer GPU',
      url: 'http://peer.example.test',
      state: 'online',
      enabled: true,
      purposes: ['gui'],
      target: { homeId: 'home_peer', host: 'peer.example.test' },
    } as unknown as RemoteConnection;
    const connLegacy: RemoteConnection = {
      id: 'conn_legacy',
      name: 'Legacy Box',
      url: 'http://legacy.example.test',
      state: 'online',
      enabled: true,
      purposes: ['gui'],
      target: { homeId: 'home_legacy', host: 'legacy.example.test' },
    } as unknown as RemoteConnection;
    harness.remoteConnections = [connPeer, connLegacy];

    const peerSidebarList = vi.fn(async () => ({
      revision: 3,
      generation: 1,
      units: [{
        kind: 'session',
        id: 's_peer_only',
        sort_at: Date.parse('2026-06-01T00:00:00Z'),
        row: makeRow('s_peer_only', 'Peer standalone', '2026-06-01T00:00:00Z'),
      }] satisfies SidebarUnit[],
      has_more: false,
    }));
    const peerResolveUnits = vi.fn(async (req: { group_ids?: string[] }) => {
      if (req.group_ids?.includes('grp_shared')) {
        return {
          revision: 4,
          generation: 1,
          units: [{
            kind: 'group',
            id: 'grp_shared',
            opener_id: 's_local_open',
            title: 'Cross-host build',
            primary_workspace_id: 'ws_shared',
            sort_at: Date.parse('2026-06-02T00:00:00Z'),
            has_pinned: false,
            member_count: 1,
            members: [makeRow('s_peer_worker', 'Peer worker', '2026-06-02T00:00:00Z', {
              group_id: 'grp_shared',
              group_origin: { host_id: 'home_local', home_id: 'home_local' },
            })],
          }] satisfies SidebarUnit[],
          missing_session_ids: [],
          missing_group_ids: [],
        };
      }
      return { revision: 4, generation: 1, units: [], missing_session_ids: [], missing_group_ids: [] };
    });
    const peerGroupMembers = vi.fn(async () => ({
      revision: 4,
      group_id: 'grp_shared',
      member_count: 2,
      members: [makeRow('s_peer_tail', 'Peer tail', '2026-06-01T12:00:00Z', { group_id: 'grp_shared' })],
      has_more: false,
    }));
    const legacyListSessions = vi.fn(async () => ({
      items: [{
        id: 's_legacy',
        title: 'Legacy row',
        workspace_id: 'ws_legacy',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-06-01T01:00:00Z',
        busy: false,
        metadata: { cwd: '/legacy' },
      }],
      has_more: false,
    }));

    harness.remoteClients.set('conn_peer', {
      meta: async () => ({ server_home_id: 'home_peer', capabilities: { sidebar_groups: true, sidebar_flat_sessions: true } }),
      listWorkspaceCatalog: async () => ({ items: [] }),
      klient: {
        rest: {
          rooms: { listItems: async () => [] },
          sidebar: { list: peerSidebarList, resolveUnits: peerResolveUnits, groupMembers: peerGroupMembers },
        },
      },
    });
    harness.remoteClients.set('conn_legacy', {
      meta: async () => ({ server_home_id: 'home_legacy', capabilities: { sidebar_groups: true } }),
      listSessions: legacyListSessions,
      listWorkspaceCatalog: async () => ({ items: [] }),
      klient: { rest: { rooms: { listItems: async () => [] } } },
    });

    const localUnits: SidebarUnit[] = [{
      kind: 'group',
      id: 'grp_shared',
      opener_id: 's_local_open',
      title: 'Cross-host build',
      primary_workspace_id: 'ws_shared',
      sort_at: Date.parse('2026-06-01T10:00:00Z'),
      has_pinned: false,
      member_count: 1,
      members: [makeRow('s_local_open', 'Local opener', '2026-06-01T10:00:00Z', {
        group_id: 'grp_shared',
        group_origin: { host_id: 'home_local', home_id: 'home_local' },
      })],
    }];

    const emptySessions: never[] = [];
    const emptyRooms: never[] = [];
    const emptyWorkspaces: never[] = [];
    const filter = { sort: 'updated_desc' as const };
    let latest!: MultiSpaceSessionsResult;
    function Harness() {
      const result = useMultiSpaceSessions({
        activeSessions: emptySessions,
        activeSidebarUnits: localUnits,
        activeRooms: emptyRooms,
        activeWorkspaces: emptyWorkspaces,
        enabled: true,
        sidebarFilter: filter,
      });
      useEffect(() => { latest = result; });
      return null;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <HostProvider host={browserHost}>
              <ConnectionContext.Provider value={harness.connection as unknown as ConnectionValue}>
                <PlaceClientPoolContext.Provider value={harness.placePool as unknown as PlaceClientPoolValue}>
                  <Harness />
                </PlaceClientPoolContext.Provider>
              </ConnectionContext.Provider>
            </HostProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(peerSidebarList).toHaveBeenCalledTimes(1);
      expect(legacyListSessions).toHaveBeenCalledTimes(1);
      expect(peerResolveUnits).toHaveBeenCalledWith(
        expect.objectContaining({ group_ids: ['grp_shared'] }),
        expect.anything(),
      );
    }, { timeout: 2_000 });

    const buckets = projectSidebarUnitGroups(latest.unitSources, {
      groupBy: 'time',
      workspaces: [],
      filters: { status: [], workspaces: [], archived: 'hide' },
      nowMs: Date.parse('2026-06-02T12:00:00Z'),
      order: 'updated-desc',
      labels: { pinned: 'Pinned', today: 'Today', yesterday: 'Yesterday', week: 'Week', month: 'Month', older: 'Older' },
      ungroupedLabel: 'Ungrouped',
    });
    const allItems = buckets.flatMap((b) => b.items);
    const shared = allItems.find((item) => item.kind === 'session-group' && item.groupId === 'grp_shared');
    expect(shared?.kind).toBe('session-group');
    if (shared?.kind === 'session-group') {
      expect(shared.members.map((m) => m.key)).toEqual([
        'remote:conn_peer:session:s_peer_worker',
        'session:s_local_open',
      ]);
      expect(shared.partialCoverage).toBe(true);
    }

    await act(async () => {
      await latest.loadMoreSpaceGroupMembers('remote:conn_peer', 'grp_shared', 'cur_1');
    });
    expect(peerGroupMembers).toHaveBeenCalledWith('grp_shared', expect.objectContaining({ cursor: 'cur_1' }));
  });

  it('includes degraded remotes in multi-space polling, skips retainOnly before remote list resolves, and does not cascade sessions/workspaces after non-404 meta timeout', async () => {
    const degradedMeta = vi.fn().mockResolvedValue({
      server_home_id: 'home_degraded',
      capabilities: {},
    });
    const degradedListSessions = vi.fn().mockResolvedValue({
      items: [makeRow('s_deg_1', 'DERP remote task', '2026-06-01T10:00:00Z')],
      has_more: false,
    });
    const timeoutMeta = vi.fn().mockRejectedValue(new Error('connection_timeout'));
    const timeoutListSessions = vi.fn().mockResolvedValue({ items: [], has_more: false });
    const timeoutListWorkspaces = vi.fn().mockResolvedValue({ items: [] });

    let resolveConnections!: (items: RemoteConnection[]) => void;
    const pendingConnections = new Promise<RemoteConnection[]>((resolve) => { resolveConnections = resolve; });
    const retainOnlySpy = vi.fn();

    const makeClient = (
      meta: ReturnType<typeof vi.fn>,
      listSessions: ReturnType<typeof vi.fn>,
      listWorkspaceCatalog: ReturnType<typeof vi.fn>,
    ) => ({
      meta,
      listSessions,
      listWorkspaceCatalog,
      dispose: vi.fn().mockResolvedValue(undefined),
      klient: { rest: { rooms: { listItems: vi.fn().mockResolvedValue([]) } } },
    });

    const entries = new Map<string, {
      connectionId: string;
      generationKey: string;
      client: ReturnType<typeof makeClient>;
      queryClient: QueryClient;
      meta: null;
      metaPromise: null;
    }>([
      ['conn_degraded', {
        connectionId: 'conn_degraded',
        generationKey: 'g1',
        client: makeClient(degradedMeta, degradedListSessions, vi.fn().mockResolvedValue({ items: [] })),
        queryClient: new QueryClient(),
        meta: null,
        metaPromise: null,
      }],
      ['conn_timeout', {
        connectionId: 'conn_timeout',
        generationKey: 'g2',
        client: makeClient(timeoutMeta, timeoutListSessions, timeoutListWorkspaces),
        queryClient: new QueryClient(),
        meta: null,
        metaPromise: null,
      }],
    ]);

    const placePool = {
      getOrCreateEntry: (id: string) => entries.get(id) ?? null,
      getOrCreateClient: (id: string) => entries.get(id)?.client ?? null,
      revoke: vi.fn(),
      retainOnly: retainOnlySpy,
      subscribeMutation: () => () => {},
    };

    const connection = {
      client: {
        baseUrl: 'http://127.0.0.1:58627',
        listSessions: vi.fn().mockResolvedValue({ items: [], has_more: false }),
        klient: { rest: { connections: { list: () => pendingConnections } } },
      },
      localClient: {
        baseUrl: 'http://127.0.0.1:58627',
        listSessions: vi.fn().mockResolvedValue({ items: [], has_more: false }),
        klient: { rest: { connections: { list: () => pendingConnections } } },
      },
      config: { url: 'http://127.0.0.1:58627', token: 'tok' },
      connectionSource: 'local' as const,
      connectionId: undefined,
      spaceKey: 'main',
      localSpaceKey: 'main',
      meta: { server_home_id: 'home_local', capabilities: {} },
    };

    const emptySessions: never[] = [];
    const emptyRooms: never[] = [];
    const emptyWorkspaces: never[] = [];
    let latest!: MultiSpaceSessionsResult;
    function Harness() {
      const result = useMultiSpaceSessions({
        activeSessions: emptySessions,
        activeRooms: emptyRooms,
        activeWorkspaces: emptyWorkspaces,
        enabled: true,
      });
      useEffect(() => { latest = result; });
      return null;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <HostProvider host={browserHost}>
              <ConnectionContext.Provider value={connection as unknown as ConnectionValue}>
                <PlaceClientPoolContext.Provider value={placePool as unknown as PlaceClientPoolValue}>
                  <Harness />
                </PlaceClientPoolContext.Provider>
              </ConnectionContext.Provider>
            </HostProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    expect(retainOnlySpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveConnections([
        {
          id: 'conn_degraded',
          label: 'Mac DERP',
          endpoint: 'https://100.64.0.2:19918',
          target: { homeId: 'home_degraded', hostId: 'host_mac', protocol: 1 },
          credentialRef: 'conn_degraded',
          purposes: ['gui'],
          enabled: true,
          backgroundSummary: true,
          state: 'degraded',
          rttMs: 1800,
          activeLeases: 0,
        },
        {
          id: 'conn_timeout',
          label: 'Blackhole Laptop',
          endpoint: 'https://192.168.1.99:19918',
          target: { homeId: 'home_timeout', hostId: 'host_bh', protocol: 1 },
          credentialRef: 'conn_timeout',
          purposes: ['gui'],
          enabled: true,
          backgroundSummary: true,
          state: 'online',
          activeLeases: 0,
        },
      ]);
    });

    await vi.waitFor(() => {
      expect(degradedListSessions).toHaveBeenCalledTimes(1);
      expect(timeoutMeta).toHaveBeenCalledTimes(1);
    }, { timeout: 2_000 });

    expect(retainOnlySpy).toHaveBeenCalledWith(new Set(['conn_degraded', 'conn_timeout']));
    expect(timeoutListSessions).not.toHaveBeenCalled();
    expect(timeoutListWorkspaces).not.toHaveBeenCalled();
    expect(latest.sources.some((s) => s.spaceKey === 'remote:conn_degraded' && s.sessions.some((x) => x.id === 's_deg_1'))).toBe(true);

    degradedListSessions.mockRejectedValueOnce(new Error('remote search timeout'));
    const searchResult = await latest.searchAcrossSpaces('needle', 'all', new AbortController().signal);
    expect(searchResult.failedSpaceCount).toBe(1);
    expect(searchResult.failedSpaces).toEqual([
      expect.objectContaining({ spaceKey: 'remote:conn_degraded', spaceName: 'Mac DERP', reason: 'error' }),
    ]);
  });
});

describe('useLocalHomeStatuses HTTP primary with on-demand IPC fallback', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const flushTimers = async (ms = 0) => {
    await act(async () => {
      if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
    });
  };

  it('skips desktop IPC polling while HTTP /api/local-homes/statuses is healthy, falls back on failure, and disables again on recovery', async () => {
    let httpOk = true;
    const fetchSpy = vi.fn(async () => {
      if (!httpOk) {
        return new Response(JSON.stringify({ code: 404 }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [{ id: 'space-http', hot: true, busyCount: 2, pendingCount: 1 }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchSpy);

    const spaceStatusesSpy = vi.fn(async () => [
      { homeId: 'space-ipc', active: true, hot: true, busyCount: 3, pendingCount: 0 },
    ]);
    const desktopHost: HostAdapter = {
      ...browserHost,
      spaceStatuses: spaceStatusesSpy,
    };

    let latestItems: readonly LocalHomeStatusItem[] = [];
    function Harness() {
      const result = useLocalHomeStatuses({
        baseUrl: 'http://local.example.test',
        enabled: true,
      });
      latestItems = result.items;
      return null;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <HostProvider host={desktopHost}>
            <Harness />
          </HostProvider>
        </QueryClientProvider>,
      );
    });
    await flushTimers(10);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(latestItems).toEqual([
      { id: 'space-http', hot: true, serverHomeId: undefined, busyCount: 2, pendingCount: 1 },
    ]);
    expect(spaceStatusesSpy).toHaveBeenCalledTimes(0);

    // Advance 20 seconds across multiple 5s/8s poll intervals: HTTP polls, IPC remains completely idle.
    await flushTimers(20_000);
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(spaceStatusesSpy).toHaveBeenCalledTimes(0);

    // Simulate HTTP 404 (older server or endpoint failure): fallback IPC takes over and polls every 5s.
    httpOk = false;
    await flushTimers(8_100);
    expect(spaceStatusesSpy).toHaveBeenCalledTimes(1);
    expect(latestItems).toEqual([
      { id: 'space-ipc', hot: true, busyCount: 3, pendingCount: 0 },
    ]);

    await flushTimers(5_100);
    expect(spaceStatusesSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Recover HTTP: IPC fallback stops polling again.
    httpOk = true;
    await flushTimers(8_100);
    expect(latestItems).toEqual([
      { id: 'space-http', hot: true, serverHomeId: undefined, busyCount: 2, pendingCount: 1 },
    ]);
    const ipcCountAfterRecovery = spaceStatusesSpy.mock.calls.length;
    await flushTimers(15_000);
    expect(spaceStatusesSpy).toHaveBeenCalledTimes(ipcCountAfterRecovery);
  });

  it('does not interfere with another page directly subscribing to useSpaceStatuses', async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [{ id: 'space-http', hot: false, busyCount: 0, pendingCount: 0 }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const spaceStatusesSpy = vi.fn(async () => [
      { homeId: 'space-direct', active: true, hot: true, busyCount: 1, pendingCount: 0 },
    ]);
    const desktopHost: HostAdapter = {
      ...browserHost,
      spaceStatuses: spaceStatusesSpy,
    };

    let directCount = 0;
    function CombinedHarness() {
      useLocalHomeStatuses({ baseUrl: 'http://local.example.test', enabled: true });
      const direct = useSpaceStatuses(desktopHost);
      directCount = direct.data?.length ?? 0;
      return null;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <HostProvider host={desktopHost}>
            <CombinedHarness />
          </HostProvider>
        </QueryClientProvider>,
      );
    });
    await flushTimers(10);

    expect(spaceStatusesSpy).toHaveBeenCalledTimes(1);
    expect(directCount).toBe(1);

    await flushTimers(10_500);
    expect(spaceStatusesSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
