// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session, WorkspaceCatalogEntry } from '@kiki/protocol';

import { I18nProvider } from '../i18n';
import { useThreadRefDirectory } from '../lib/threadRefs';
import { ThreadRefText } from './ThreadRefChip';

const getSession = vi.fn<(id: string) => Promise<Session>>();
/** The room calls the new-room dialog makes; wired into the mocked client's klient.rest. */
const roomRest = vi.hoisted(() => ({
  createFromThreads: vi.fn(),
  searchThreads: vi.fn(),
}));

vi.mock('../state/connection', () => ({
  useOptionalConnection: () => ({ client: { getSession } }),
  useConnection: () => ({ client: { getSession, klient: { rest: { rooms: roomRest } } } }),
}));

const ID = 'session_0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b';
const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeAll(() => {
  localStorage.setItem('kiki.locale', 'en');
  vi.stubGlobal('navigator', { language: 'en-US' });
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => { for (const root of roots.splice(0)) root.unmount(); });
  for (const container of containers.splice(0)) container.remove();
});
afterAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.unstubAllGlobals();
});

function record(overrides: Partial<Session> = {}): Session {
  return {
    id: ID, workspace_id: 'wd_kiki', title: 'Fix the flaky upload test',
    created_at: '2026-01-01T10:00:00.000Z', updated_at: '2026-01-01T11:30:00.000Z',
    busy: false, pending_interaction: 'approval', metadata: { cwd: 'C:/src/kiki' },
    agent_config: { model: '' },
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_cost_usd: 0, context_tokens: 0, context_limit: 0, turn_count: 0 },
    permission_rules: [], message_count: 1, last_seq: 1, ...overrides,
  };
}

/** The metadata-only catalog row App caches: no `session_count` / `isGit`. */
const workspace: WorkspaceCatalogEntry = {
  id: 'wd_kiki', root: 'C:/src/kiki', name: 'kiki', created_at: '2026-01-01T00:00:00.000Z',
  last_opened_at: '2026-01-01T00:00:00.000Z', pinned: false,
};

function Where() {
  const location = useLocation();
  return <span data-where>{location.pathname}{location.search}{location.hash}</span>;
}

async function render(text: string, sessions: Session[]) {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  const client = new QueryClient();
  client.setQueryData(['sessions', false, undefined], { pages: [{ items: sessions, has_more: false }], pageParams: [undefined] });
  client.setQueryData(['workspaces', 'catalog'], { items: [workspace] });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <MemoryRouter initialEntries={['/s/session_here']}>
            <Routes>
              <Route path="/s/:id" element={<><ThreadRefText text={text} projectSegment={(segment) => segment} /><Where /></>} />
              <Route path="*" element={<><ThreadRefText text={text} projectSegment={(segment) => segment} /><Where /></>} />
            </Routes>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}

describe('thread-reference directory cache', () => {
  async function directory(options: {
    fetchSession?: (id: string) => Promise<Session>;
    fetchHostId?: () => Promise<string>;
    sourceHostId?: string;
  } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rendered = vi.fn();
    function Probe() {
      const refs = useThreadRefDirectory([ID], options.fetchSession, options.fetchHostId, options.sourceHostId);
      rendered();
      const entry = refs.lookup(ID);
      return <output>{entry.session?.title ?? 'unknown'} · {entry.workspace?.name ?? 'unknown'} · {refs.hostId ?? 'unknown'}</output>;
    }
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => { root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>); });
    return { client, container, rendered };
  }

  it('does not update a mounted reader for unrelated persona, avatar or workspace queries', async () => {
    const { client, rendered } = await directory();
    const before = rendered.mock.calls.length;
    await act(async () => {
      client.setQueryData(['personas'], [{ id: 'example-persona' }]);
      client.setQueryData(['persona-avatar', 'example-persona'], new Blob(['avatar']));
      client.setQueryData(['workspaces'], { items: [workspace] });
      client.setQueryData(['workspaces', 'catalog', 'other'], { items: [workspace] });
    });
    expect(rendered).toHaveBeenCalledTimes(before);
    await act(async () => { client.removeQueries({ queryKey: ['personas'] }); });
    expect(rendered).toHaveBeenCalledTimes(before);
  });

  it('waits for data before updating a reader for a newly created query', async () => {
    const { client, container, rendered } = await directory();
    const before = rendered.mock.calls.length;
    let resolveSession!: (session: Session) => void;
    const session = new Promise<Session>((resolve) => { resolveSession = resolve; });
    let fetched!: Promise<void>;
    await act(async () => {
      fetched = client.prefetchQuery({ queryKey: ['thread-ref', ID], queryFn: () => session });
    });
    expect(rendered).toHaveBeenCalledTimes(before);
    await act(async () => { resolveSession(record()); await fetched; });
    expect(container.textContent).toContain('Fix the flaky upload test');
  });

  it('tracks late lists, catalog renames, individual records, host IDs and cache removal', async () => {
    const { client, container } = await directory();
    await act(async () => {
      client.setQueryData(['sessions', false, undefined], { pages: [{ items: [record()] }] });
      client.setQueryData(['workspaces', 'catalog'], { items: [workspace] });
      client.setQueryData(['thread-host-id'], 'host-example');
    });
    expect(container.textContent).toBe('Fix the flaky upload test · kiki · host-example');
    await act(async () => {
      client.setQueryData(['workspaces', 'catalog'], { items: [{ ...workspace, name: 'Renamed workspace' }] });
      client.setQueryData(['sessions', false, undefined], { pages: [{ items: [record({ title: 'Renamed thread' })] }] });
    });
    expect(container.textContent).toBe('Renamed thread · Renamed workspace · host-example');
    await act(async () => { client.removeQueries({ queryKey: ['sessions'] }); });
    expect(container.textContent).toBe('unknown · unknown · host-example');
    await act(async () => { client.setQueryData(['thread-ref', ID], record({ title: 'Fetched thread' })); });
    expect(container.textContent).toBe('Fetched thread · Renamed workspace · host-example');
    await act(async () => {
      client.removeQueries({ queryKey: ['thread-ref'] });
      client.removeQueries({ queryKey: ['thread-host-id'] });
    });
    expect(container.textContent).toBe('unknown · unknown · unknown');
  });

  it('normalizes sidebar-units rows without metadata and upgrades missing cwd via thread-ref prefetch', async () => {
    const fetchSession = vi.fn(async () => record({ title: 'Sidebar unit thread', metadata: { cwd: 'C:/src/upgraded' } }));
    let latestCwd: string | undefined;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['sessions', 'sidebar-units', false, null, 'hide', 'updated_desc'], {
      pages: [{
        revision: 1,
        has_more: false,
        units: [{
          kind: 'session',
          id: ID,
          sort_at: 1,
          row: {
            id: ID,
            workspace_id: 'wd_kiki',
            title: 'Sidebar unit thread',
            created_at: '2026-01-01T10:00:00.000Z',
            updated_at: '2026-01-01T11:30:00.000Z',
            own_updated_at: '2026-01-01T11:30:00.000Z',
            busy: false,
            executing: false,
            last_seq: 1,
          },
        }],
      }],
    });
    function InfoProbe() {
      const refs = useThreadRefDirectory([ID], fetchSession);
      const resolved = refs.info(ID);
      latestCwd = resolved.cwd;
      return <output>{resolved.title ?? 'unknown'} · {resolved.cwd ?? 'no-cwd'}</output>;
    }
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => { root.render(<QueryClientProvider client={client}><InfoProbe /></QueryClientProvider>); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(fetchSession).toHaveBeenCalledWith(ID);
    expect(latestCwd).toBe('C:/src/upgraded');
    expect(container.textContent).toBe('Sidebar unit thread · C:/src/upgraded');
  });

  it('refreshes a removed and recreated query even when its update count is unchanged', async () => {
    const { client, container } = await directory();
    await act(async () => { client.setQueryData(['thread-ref', ID], record()); });
    expect(container.textContent).toContain('Fix the flaky upload test');
    await act(async () => {
      client.removeQueries({ queryKey: ['thread-ref', ID], exact: true });
      client.setQueryData(['thread-ref', ID], record({ title: 'Replacement thread' }));
    });
    expect(container.textContent).toContain('Replacement thread');
  });

  it('waits for a matching late host ID before fetching a source record', async () => {
    let resolveHost!: (host: string) => void;
    const host = new Promise<string>((resolve) => { resolveHost = resolve; });
    const fetchHostId = vi.fn(() => host);
    const fetchSession = vi.fn(async () => record());
    const { client, container } = await directory({ fetchHostId, fetchSession, sourceHostId: 'host-example' });
    expect(fetchSession).not.toHaveBeenCalled();
    await act(async () => { resolveHost('host-other'); await host; });
    expect(container.textContent).toContain('host-other');
    expect(fetchSession).not.toHaveBeenCalled();
    await act(async () => { client.setQueryData(['thread-host-id'], 'host-example'); });
    await settle();
    expect(fetchSession).toHaveBeenCalledExactlyOnceWith(ID);
    expect(container.textContent).toContain('Fix the flaky upload test');
  });
});

describe('ThreadRefText', () => {
  it('renders a resolved link as a chip with title, workspace and status, and opens the thread', async () => {
    const container = await render(`look at /s/${ID}.`, [record()]);
    const chip = container.querySelector<HTMLAnchorElement>(`[data-thread-ref-chip="${ID}"]`)!;
    expect(chip.textContent).toContain('Fix the flaky upload test');
    expect(chip.textContent).toContain('kiki');
    expect(chip.getAttribute('data-thread-ref-status')).toBe('awaiting_approval');
    expect(chip.getAttribute('aria-label')).toBe('Open Fix the flaky upload test · Awaiting approval');
    expect(container.textContent).toContain('look at');
    expect(container.textContent?.endsWith('.' + '/s/session_here')).toBe(true);
    await act(async () => { chip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
    expect(container.querySelector('[data-where]')?.textContent).toBe(`/s/${ID}`);
  });

  it('preserves a linked thread subroute, query and hash when it opens the chip', async () => {
    const href = `/s/${ID}/agent/child?turn=42#tail`;
    const container = await render(`open ${href}`, [record()]);
    const chip = container.querySelector<HTMLAnchorElement>(`[data-thread-ref-chip="${ID}"]`)!;
    expect(chip.getAttribute('href')).toBe(href);
    await act(async () => { chip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
    expect(container.querySelector('[data-where]')?.textContent).toBe(href);
  });

  it('preserves a linked room subroute, query and hash when it opens the chip', async () => {
    const href = '/rooms/room_1/members?tab=all#top';
    const container = await render(`open ${href}`, []);
    const chip = container.querySelector<HTMLAnchorElement>('[data-room-ref-chip="room_1"]')!;
    expect(chip.getAttribute('href')).toBe(href);
    await act(async () => { chip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
    expect(container.querySelector('[data-where]')?.textContent).toBe(href);
  });

  it('labels an untitled or unknown thread with its short id', async () => {
    const container = await render(`kiki://s/${ID}`, []);
    const chip = container.querySelector(`[data-thread-ref-chip="${ID}"]`)!;
    expect(chip.textContent).toContain('Thread 0f8e2a4c');
    expect(chip.getAttribute('data-thread-ref-status')).toBe('unknown');
  });
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('ThreadRefChip room menu', () => {
  beforeEach(() => {
    roomRest.createFromThreads.mockReset();
    roomRest.searchThreads.mockReset();
    roomRest.searchThreads.mockResolvedValue({ threads: [] });
  });

  async function openChipMenu(container: HTMLDivElement): Promise<HTMLElement> {
    const chip = container.querySelector(`[data-thread-ref-chip="${ID}"]`);
    if (chip === null) throw new Error('chip not rendered');
    await act(async () => { chip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    const menu = document.querySelector<HTMLElement>('[data-thread-ref-chip-menu]');
    if (menu === null) throw new Error('chip menu did not open');
    return menu;
  }

  it('opens the new-thread-room dialog from the menu and creates the room', async () => {
    roomRest.createFromThreads.mockResolvedValue({ id: 'room_example', name: 'Project room' });
    const container = await render(`look at /s/${ID}.`, [record({ id: 'session_here', title: 'Current thread' }), record()]);
    const menu = await openChipMenu(container);
    expect(menu.querySelector('[data-menu-item="room-with-threads"]')?.textContent).toBe('Open a room with these threads');
    await act(async () => { menu.querySelector<HTMLButtonElement>('[data-menu-item="room-with-threads"]')!.click(); });
    // The menu closes and the dialog actually mounts — the regression this
    // covers had the menu's close unmount the dialog state in the same batch.
    expect(document.querySelector('[data-thread-ref-chip-menu]')).toBeNull();
    expect(document.querySelector('[data-new-thread-room]')).not.toBeNull();
    expect(document.querySelectorAll('[data-new-thread-room-member]')).toHaveLength(2);
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-new-thread-room-submit]')!.click(); });
    await settle();
    expect(roomRest.createFromThreads).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['session_here', ID] }));
    expect(document.querySelector('[data-new-thread-room]')).toBeNull();
    expect(container.querySelector('[data-where]')?.textContent).toBe('/rooms/room_example');
  });

  it('closes the dialog on cancel and the chip menu still opens afterwards', async () => {
    const container = await render(`look at /s/${ID}.`, [record()]);
    const menu = await openChipMenu(container);
    await act(async () => { menu.querySelector<HTMLButtonElement>('[data-menu-item="room-with-threads"]')!.click(); });
    expect(document.querySelector('[data-new-thread-room]')).not.toBeNull();
    // The room flow rides a SidePanel (batch overlay-m1): the cancel button
    // sits in the panel's footer, next to the body form, not inside it.
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('.kiki-side-panel button')]
      .find((button) => button.textContent === 'Cancel');
    expect(cancel).toBeDefined();
    await act(async () => { cancel!.click(); });
    expect(document.querySelector('[data-new-thread-room]')).toBeNull();
    expect(container.querySelector(`[data-thread-ref-chip="${ID}"]`)).not.toBeNull();
    const again = await openChipMenu(container);
    await act(async () => { again.querySelector<HTMLButtonElement>('[data-menu-item="room-with-threads"]')!.click(); });
    expect(document.querySelector('[data-new-thread-room]')).not.toBeNull();
  });

  it('attributes cross-machine /p/<connId>/s/<id> refs to the remote computer and avoids false local host_id on unresolved bare refs', async () => {
    const connId = '11111111-2222-4333-8444-555555555555';
    const bridgeId = '22222222-3333-4444-8555-666666666666';
    const remoteSessionId = 'session_f8be3b79-1111-4222-8333-444444444444';
    const unknownSessionId = 'session_99999999-1111-4222-8333-444444444444';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['thread-host-id'], 'host-local-pc');
    client.setQueryData(['remote-connections', 'list', null], [{
      id: connId,
      label: '奶龙的 MacBook Air',
      target: { hostId: 'host-macbook-air', homeId: 'home-macbook-air', serverId: 'srv-mba' },
    }]);
    client.setQueryData(['thread-bridges', 'status', null], {
      identity: { hostId: 'host-local-pc', homeId: 'home-local', serverId: 'srv-local' },
      inboundEnabled: true,
      inbound: [],
      outbound: [{
        connectionId: connId,
        enabled: true,
        grant: {
          id: bridgeId,
          revision: 1,
          enabled: true,
          revoked: false,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          operations: ['read', 'send'],
          targetScope: { workspaceId: '*' },
          sourceScope: { workspaceId: '*' },
          source: { hostId: 'host-local-pc', homeId: 'home-local', serverId: 'srv-local' },
          target: { hostId: 'host-macbook-air', homeId: 'home-macbook-air', serverId: 'srv-mba' },
          location: 'network',
          label: 'MacBook Air',
        },
      }],
    });
    client.setQueryData(['thread-ref', 'remote', connId, remoteSessionId], record({
      id: remoteSessionId,
      title: '甲骨文10万元额度怎么花',
      workspace_id: 'wd_mba_oracle',
    }));

    let remoteInfo: ReturnType<ReturnType<typeof useThreadRefDirectory>['info']> | undefined;
    let unknownInfo: ReturnType<ReturnType<typeof useThreadRefDirectory>['info']> | undefined;
    function Probe() {
      const dir = useThreadRefDirectory([remoteSessionId, unknownSessionId], undefined, undefined, undefined, {
        refs: [{ id: remoteSessionId, connectionId: connId }],
      });
      remoteInfo = dir.info(remoteSessionId, { connectionId: connId });
      unknownInfo = dir.info(unknownSessionId);
      return (
        <ThreadRefText
          text={`帮我看看 /p/${connId}/s/${remoteSessionId} 进展`}
          projectSegment={(segment) => segment}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <I18nProvider>
              <Probe />
            </I18nProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const chip = container.querySelector<HTMLAnchorElement>(`[data-thread-ref-chip="${remoteSessionId}"]`);
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute('href')).toBe(`/p/${connId}/s/${remoteSessionId}`);
    expect(chip?.querySelector('[data-thread-ref-space]')?.textContent).toBe('奶龙的 MacBook Air');
    expect(chip?.textContent).toContain('甲骨文10万元额度怎么花');

    expect(remoteInfo).toMatchObject({
      sessionId: remoteSessionId,
      space: '奶龙的 MacBook Air',
      hostId: 'host-macbook-air',
      connectionId: connId,
      bridgeId,
      workspaceId: 'wd_mba_oracle',
      title: '甲骨文10万元额度怎么花',
    });
    expect(unknownInfo?.hostId).toBeUndefined();
  });

  it('does not poison the shared thread snapshot when an inactive lookup precedes cache population', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetchSession = vi.fn(async () => record());

    function Probe({ ids }: { readonly ids: readonly string[] }) {
      const dir = useThreadRefDirectory(ids, fetchSession);
      const entry = dir.lookup(ID);
      return (
        <div
          data-resolved-title={entry.session?.title ?? ''}
          data-resolved-workspace={entry.workspace?.name ?? ''}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    // 1. Inactive directory (ids = []) calls lookup() while cache is empty.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe ids={[]} />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-resolved-title]')?.getAttribute('data-resolved-title')).toBe('');

    // 2. Cache populates after the inactive lookup (no subscription was active).
    client.setQueryData(['sessions', false, undefined], {
      pages: [{ items: [record()], has_more: false }],
      pageParams: [undefined],
    });
    client.setQueryData(['workspaces', 'catalog'], {
      items: [workspace],
    });

    // 3. Active consumer mounts: must read fresh cache immediately with zero network fetch.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe ids={[ID]} />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-resolved-title]')?.getAttribute('data-resolved-title')).toBe('Fix the flaky upload test');
    expect(container.querySelector('[data-resolved-workspace]')?.getAttribute('data-resolved-workspace')).toBe('kiki');
    expect(fetchSession).not.toHaveBeenCalled();
  });

  it('filters cached bridges by enabled connection and source/target scope before attaching bridge_id', async () => {
    const connId = '11111111-2222-4333-8444-555555555555';
    const scopedBridgeId = '33333333-4444-4555-8666-777777777777';
    const wrongSourceBridgeId = '44444444-5555-4666-8777-888888888888';
    const remoteSessionId = 'session_aaaaaaaa-1111-4222-8333-444444444444';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['remote-connections', 'list', null], [{
      id: connId,
      label: 'Mac Mini',
      enabled: true,
      state: 'online',
      target: { hostId: 'host-mac-mini', homeId: 'home-mac-mini', serverId: 'srv-mm' },
    }]);
    client.setQueryData(['thread-ref', 'remote', connId, remoteSessionId], record({
      id: remoteSessionId,
      title: 'Remote work',
      workspace_id: 'wd_target_a',
    }));
    client.setQueryData(['thread-bridges', 'status', null], {
      identity: { hostId: 'host-local', homeId: 'home-local', serverId: 'srv-local' },
      inboundEnabled: true,
      inbound: [],
      outbound: [
        {
          connectionId: connId,
          enabled: true,
          grant: {
            id: wrongSourceBridgeId,
            revision: 5,
            enabled: true,
            revoked: false,
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
            operations: ['read'],
            sourceScope: { workspaceId: 'wd_other_source' },
            targetScope: { workspaceId: 'wd_target_a' },
            source: { hostId: 'host-local', homeId: 'home-local', serverId: 'srv-local' },
            target: { hostId: 'host-mac-mini', homeId: 'home-mac-mini', serverId: 'srv-mm' },
            location: 'network',
            label: 'Wrong source',
          },
        },
        {
          connectionId: connId,
          enabled: true,
          grant: {
            id: scopedBridgeId,
            revision: 1,
            enabled: true,
            revoked: false,
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
            operations: ['read'],
            sourceScope: { workspaceId: 'wd_caller' },
            targetScope: { workspaceId: 'wd_target_a' },
            source: { hostId: 'host-local', homeId: 'home-local', serverId: 'srv-local' },
            target: { hostId: 'host-mac-mini', homeId: 'home-mac-mini', serverId: 'srv-mm' },
            location: 'network',
            label: 'Matching scope',
          },
        },
      ],
    });

    let matchedInfo: ReturnType<ReturnType<typeof useThreadRefDirectory>['info']> | undefined;
    let unmatchedInfo: ReturnType<ReturnType<typeof useThreadRefDirectory>['info']> | undefined;
    function Probe({ sourceWorkspaceId }: { readonly sourceWorkspaceId: string }) {
      const dir = useThreadRefDirectory([remoteSessionId], undefined, undefined, undefined, {
        refs: [{ id: remoteSessionId, connectionId: connId }],
        sourceWorkspaceId,
      });
      if (sourceWorkspaceId === 'wd_caller') matchedInfo = dir.info(remoteSessionId, { connectionId: connId });
      else unmatchedInfo = dir.info(remoteSessionId, { connectionId: connId });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe sourceWorkspaceId="wd_caller" />
          <Probe sourceWorkspaceId="wd_unmatched" />
        </QueryClientProvider>,
      );
    });
    expect(matchedInfo?.bridgeId).toBe(scopedBridgeId);
    expect(unmatchedInfo?.bridgeId).toBeUndefined();

    client.setQueryData(['remote-connections', 'list', null], [{
      id: connId,
      label: 'Mac Mini',
      enabled: false,
      state: 'disabled',
      target: { hostId: 'host-mac-mini', homeId: 'home-mac-mini', serverId: 'srv-mm' },
    }]);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe sourceWorkspaceId="wd_caller" />
        </QueryClientProvider>,
      );
    });
    expect(matchedInfo?.bridgeId).toBeUndefined();
  });

  it('does not attach an orphaned bridge from another connectionId with the same target hostId', async () => {
    const oldConnId = 'aaaaaaaa-1111-4222-8333-444444444444';
    const newConnId = 'bbbbbbbb-1111-4222-8333-444444444444';
    const orphanBridgeId = 'cccccccc-1111-4222-8333-444444444444';
    const remoteSessionId = 'session_dddddddd-1111-4222-8333-444444444444';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['remote-connections', 'list', null], [{
      id: newConnId,
      label: 'Mac Mini GUI Only',
      enabled: true,
      state: 'online',
      target: { hostId: 'host-mac-mini', homeId: 'home-mac-mini', serverId: 'srv-mm' },
    }]);
    client.setQueryData(['thread-ref', 'remote', newConnId, remoteSessionId], record({
      id: remoteSessionId,
      title: 'Re-paired remote thread',
      workspace_id: 'wd_target_a',
    }));
    client.setQueryData(['thread-bridges', 'status', null], {
      identity: { hostId: 'host-local', homeId: 'home-local', serverId: 'srv-local' },
      inboundEnabled: true,
      inbound: [],
      outbound: [{
        connectionId: oldConnId,
        enabled: true,
        grant: {
          id: orphanBridgeId,
          revision: 3,
          enabled: true,
          revoked: false,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          operations: ['read', 'send'],
          sourceScope: { workspaceId: '*' },
          targetScope: { workspaceId: '*' },
          source: { hostId: 'host-local', homeId: 'home-local', serverId: 'srv-local' },
          target: { hostId: 'host-mac-mini', homeId: 'home-mac-mini', serverId: 'srv-mm' },
          location: 'network',
          label: 'Orphaned bridge from deleted connection',
        },
      }],
    });

    let info: ReturnType<ReturnType<typeof useThreadRefDirectory>['info']> | undefined;
    function Probe() {
      const dir = useThreadRefDirectory([remoteSessionId], undefined, undefined, undefined, {
        refs: [{ id: remoteSessionId, connectionId: newConnId }],
      });
      info = dir.info(remoteSessionId, { connectionId: newConnId });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    expect(info?.connectionId).toBe(newConnId);
    expect(info?.hostId).toBe('host-mac-mini');
    expect(info?.bridgeId).toBeUndefined();
  });
});
