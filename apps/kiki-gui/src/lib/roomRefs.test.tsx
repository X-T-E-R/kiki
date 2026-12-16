// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { roomQueryKey } from './botRooms';
import { useRoomRefDirectory, type RoomRefDirectory } from './roomRefs';

const mounts: { container: HTMLDivElement; root: Root }[] = [];
const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeAll(() => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const { container, root } of mounts.splice(0)) {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

describe('useRoomRefDirectory', () => {
  it('resolves room chips immediately after point-fetching into roomQueryKey(id)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetchRoom = vi.fn(async (id: string) => ({
      id,
      name: 'Design review',
      members: [{ id: 'm1' }, { id: 'm2' }],
    }));

    let latest!: RoomRefDirectory;
    function Harness({ ids }: { readonly ids: readonly string[] }) {
      latest = useRoomRefDirectory(ids, fetchRoom);
      const entry = latest.lookup('room-xyz');
      return <span data-room-label>{entry.exists ? `${entry.name}:${entry.memberCount}` : 'missing'}</span>;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mounts.push({ container, root });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness ids={['room-xyz']} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-room-label]')?.textContent).toBe('Design review:2');
    });
    expect(fetchRoom).toHaveBeenCalledTimes(1);
    expect(latest.lookup('room-xyz')).toEqual({ name: 'Design review', exists: true, memberCount: 2 });
  });

  it('retries a failed room lookup once invalidated instead of staying permanently missing', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetchRoom = vi
      .fn<(id: string) => Promise<{ id: string; name: string; members?: readonly unknown[] }>>()
      .mockRejectedValueOnce(new Error('transient offline'))
      .mockResolvedValueOnce({ id: 'room-retry', name: 'Recovered room', members: [{ id: 'a' }] });

    function Harness({ tick }: { readonly tick: number }) {
      const dir = useRoomRefDirectory(['room-retry'], fetchRoom);
      const entry = dir.lookup('room-retry');
      return <span data-tick={tick} data-room-label>{entry.exists ? entry.name : 'missing'}</span>;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mounts.push({ container, root });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness tick={1} />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(fetchRoom).toHaveBeenCalledTimes(1);
    });
    expect(container.querySelector('[data-room-label]')?.textContent).toBe('missing');

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: roomQueryKey('room-retry') });
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness tick={2} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-room-label]')?.textContent).toBe('Recovered room');
    });
    expect(fetchRoom).toHaveBeenCalledTimes(2);
  });

  it('skips local room fetches for cross-space room refs and exposes space metadata', async () => {
    const connId = '11111111-2222-4333-8444-555555555555';
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['remote-connections', 'list', null], [{
      id: connId,
      label: 'Dorm 3090',
      enabled: true,
      state: 'online',
      target: { hostId: 'host-3090', homeId: 'home-3090', serverId: 'srv-3090' },
    }]);
    queryClient.setQueryData(['spaces', 'list', null], {
      items: [{ id: 'h-lab', name: 'Lab Space' }],
    });
    const fetchRoom = vi.fn(async (id: string) => ({ id, name: 'Should not run', members: [] }));

    let latest!: RoomRefDirectory;
    function Harness() {
      latest = useRoomRefDirectory(['remote-room', 'subspace-room'], fetchRoom, {
        refs: [
          { id: 'remote-room', connectionId: connId },
          { id: 'subspace-room', localHomeId: 'h-lab' },
        ],
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mounts.push({ container, root });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>,
      );
    });

    expect(fetchRoom).not.toHaveBeenCalled();
    expect(latest.lookup('remote-room', { connectionId: connId })).toEqual({
      name: undefined,
      exists: false,
      memberCount: undefined,
      spaceLabel: 'Dorm 3090',
      hostId: 'host-3090',
      connectionId: connId,
      isRemote: true,
    });
    expect(latest.lookup('subspace-room', { localHomeId: 'h-lab' })).toEqual({
      name: undefined,
      exists: false,
      memberCount: undefined,
      spaceLabel: 'Lab Space',
      localHomeId: 'h-lab',
      isRemote: false,
    });
  });
});
