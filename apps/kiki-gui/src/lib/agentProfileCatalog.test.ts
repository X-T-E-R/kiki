// @vitest-environment jsdom
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { KikiClient } from './client';
import {
  agentProfileCatalogQueryKey,
  agentProfileCatalogRefetchInterval,
  INCOMPLETE_CATALOG_MAX_ATTEMPTS,
  INCOMPLETE_CATALOG_RETRY_CAP_MS,
  loadAgentProfileCatalog,
  type AgentProfileCatalogMode,
} from './agentProfileCatalog';

const mode: AgentProfileCatalogMode = {
  mode: 'cwd',
  cwd: 'C:/workspace',
  effective: true,
};

describe('loadAgentProfileCatalog', () => {
  it('requests a workspace-free effective preview instead of filtering the loaded global registrations', async () => {
    const items = [
      { name: 'agent', source: 'builtin', main: true, disabled: false, routes: [] },
      { name: 'lead', source: 'user', main: true, disabled: false, routes: [], workspace_ids: ['wd_a'] },
      { name: 'scoped', source: 'workspace', main: true, disabled: false, routes: [], workspace_id: 'wd_a' },
    ];
    const previewItems = [{ ...items[1], workspace_ids: undefined }];
    const listNamedAgentProfiles = vi.fn().mockImplementation((query) =>
      Promise.resolve({ items: query?.unscoped ? previewItems : items, complete: true })
    );
    const client = { listNamedAgentProfiles } as unknown as Pick<KikiClient, 'listNamedAgentProfiles'>;

    const unscoped = await loadAgentProfileCatalog(client, { mode: 'unscoped' });
    expect(unscoped.items.map((item) => item.name)).toEqual(['lead']);
    expect(await loadAgentProfileCatalog(client, { mode: 'global' })).toEqual({ items, complete: true });
    expect(listNamedAgentProfiles.mock.calls).toEqual([[{ unscoped: true }], []]);
    expect(agentProfileCatalogQueryKey({ mode: 'unscoped' })).not.toEqual(agentProfileCatalogQueryKey({ mode: 'global' }));
  });

  it('caches an incomplete catalog immediately with its loaded profiles available', async () => {
    const response = { items: [{ name: 'lead', source: 'user', main: true, disabled: false, routes: [] }], complete: false };
    const listNamedAgentProfiles = vi.fn().mockResolvedValue(response);
    const client = { listNamedAgentProfiles } as unknown as Pick<KikiClient, 'listNamedAgentProfiles'>;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await expect(queryClient.fetchQuery({
      queryKey: agentProfileCatalogQueryKey(mode),
      queryFn: () => loadAgentProfileCatalog(client, mode),
      staleTime: 60_000,
    })).resolves.toEqual(response);

    expect(listNamedAgentProfiles).toHaveBeenCalledOnce();
    expect(queryClient.getQueryData(agentProfileCatalogQueryKey(mode))).toEqual(response);
    queryClient.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('backs off exponentially with a 5s cap, stays idempotent per update count, and stops after the attempt budget or completion/error', () => {
    const query = { state: { data: { items: [], complete: false }, error: null as Error | null, dataUpdateCount: 1 } };
    expect(agentProfileCatalogRefetchInterval(query)).toBe(250);
    expect(agentProfileCatalogRefetchInterval(query)).toBe(250);
    const delays: Array<number | false> = [];
    for (let step = 0; step <= INCOMPLETE_CATALOG_MAX_ATTEMPTS; step += 1) {
      query.state.dataUpdateCount = step + 1;
      delays.push(agentProfileCatalogRefetchInterval(query));
    }
    expect(delays.slice(0, 6)).toEqual([250, 500, 1000, 2000, 4000, INCOMPLETE_CATALOG_RETRY_CAP_MS]);
    expect(delays[INCOMPLETE_CATALOG_MAX_ATTEMPTS - 1]).toBe(INCOMPLETE_CATALOG_RETRY_CAP_MS);
    expect(delays[INCOMPLETE_CATALOG_MAX_ATTEMPTS]).toBe(false);

    query.state.data = { items: [], complete: true };
    expect(agentProfileCatalogRefetchInterval(query)).toBe(false);

    query.state.data = { items: [], complete: false };
    query.state.dataUpdateCount += 1;
    expect(agentProfileCatalogRefetchInterval(query)).toBe(250);

    query.state.error = new Error('offline');
    expect(agentProfileCatalogRefetchInterval(query)).toBe(false);
    expect(agentProfileCatalogRefetchInterval({ state: { data: undefined, error: null } })).toBe(false);
  });

  it('stops scheduling while the page is hidden and cleans up timers on unmount or completion', async () => {
    vi.useFakeTimers();
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    expect(agentProfileCatalogRefetchInterval({ state: { data: { items: [], complete: false }, error: null, dataUpdateCount: 1 } })).toBe(false);
    hiddenSpy.mockReturnValue(false);

    let call = 0;
    const listNamedAgentProfiles = vi.fn().mockImplementation(async () => {
      call += 1;
      return { items: [], complete: call >= 3 };
    });
    const client = { listNamedAgentProfiles } as unknown as Pick<KikiClient, 'listNamedAgentProfiles'>;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const observer = new QueryObserver(queryClient, {
      queryKey: agentProfileCatalogQueryKey(mode),
      queryFn: () => loadAgentProfileCatalog(client, mode),
      refetchInterval: agentProfileCatalogRefetchInterval,
      refetchIntervalInBackground: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(249);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(499);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
      queryClient.clear();
    }

    const persistentIncomplete = vi.fn().mockResolvedValue({ items: [], complete: false });
    const client2 = { listNamedAgentProfiles: persistentIncomplete } as unknown as Pick<KikiClient, 'listNamedAgentProfiles'>;
    const queryClient2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const observer2 = new QueryObserver(queryClient2, {
      queryKey: agentProfileCatalogQueryKey({ mode: 'global' }),
      queryFn: () => loadAgentProfileCatalog(client2, { mode: 'global' }),
      refetchInterval: agentProfileCatalogRefetchInterval,
      refetchIntervalInBackground: false,
    });
    const unsub2 = observer2.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(persistentIncomplete).toHaveBeenCalledTimes(1);
    unsub2();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(persistentIncomplete).toHaveBeenCalledTimes(1);
    queryClient2.clear();
  });

  it('recovers automatically on visibilitychange after receiving complete: false while hidden, and stays silent if unmounted', async () => {
    vi.useFakeTimers();
    let hidden = true;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'));
    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const visibilityAddCount = () => addSpy.mock.calls.filter(([type]) => type === 'visibilitychange').length;
    const visibilityRemoveCount = () => removeSpy.mock.calls.filter(([type]) => type === 'visibilitychange').length;

    let call = 0;
    const listNamedAgentProfiles = vi.fn().mockImplementation(async () => {
      call += 1;
      return { items: [], complete: call >= 3 };
    });
    const client = { listNamedAgentProfiles } as unknown as Pick<KikiClient, 'listNamedAgentProfiles'>;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } },
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: agentProfileCatalogQueryKey(mode),
      queryFn: () => loadAgentProfileCatalog(client, mode),
      refetchInterval: agentProfileCatalogRefetchInterval,
      refetchIntervalInBackground: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(1);
      expect(visibilityAddCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(1);

      hidden = false;
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(2);
      expect(visibilityRemoveCount()).toBe(visibilityAddCount());

      await vi.advanceTimersByTimeAsync(249);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
      queryClient.clear();
    }

    hidden = true;
    const unmountedFetch = vi.fn().mockResolvedValue({ items: [], complete: false });
    const client2 = { listNamedAgentProfiles: unmountedFetch } as unknown as Pick<KikiClient, 'listNamedAgentProfiles'>;
    const queryClient2 = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } },
    });
    const observer2 = new QueryObserver(queryClient2, {
      queryKey: agentProfileCatalogQueryKey({ mode: 'global' }),
      queryFn: () => loadAgentProfileCatalog(client2, { mode: 'global' }),
      refetchInterval: agentProfileCatalogRefetchInterval,
      refetchIntervalInBackground: false,
    });
    const unsub2 = observer2.subscribe(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(unmountedFetch).toHaveBeenCalledTimes(1);
      unsub2();

      hidden = false;
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(unmountedFetch).toHaveBeenCalledTimes(1);
      expect(visibilityRemoveCount()).toBe(visibilityAddCount());
    } finally {
      queryClient2.clear();
    }
  });

  it('resets backoff and resumes bounded retries on visibilitychange after exhausting the 10-attempt cap', async () => {
    vi.useFakeTimers();
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'));
    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const visibilityAddCount = () => addSpy.mock.calls.filter(([type]) => type === 'visibilitychange').length;
    const visibilityRemoveCount = () => removeSpy.mock.calls.filter(([type]) => type === 'visibilitychange').length;

    let call = 0;
    const listNamedAgentProfiles = vi.fn().mockImplementation(async () => {
      call += 1;
      return { items: [], complete: call >= INCOMPLETE_CATALOG_MAX_ATTEMPTS + 3 };
    });
    const client = { listNamedAgentProfiles } as unknown as Pick<KikiClient, 'listNamedAgentProfiles'>;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } },
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: agentProfileCatalogQueryKey(mode),
      queryFn: () => loadAgentProfileCatalog(client, mode),
      refetchInterval: agentProfileCatalogRefetchInterval,
      refetchIntervalInBackground: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(1);

      for (let attempt = 0; attempt < INCOMPLETE_CATALOG_MAX_ATTEMPTS; attempt += 1) {
        const delay = Math.min(INCOMPLETE_CATALOG_RETRY_CAP_MS, 250 * 2 ** attempt);
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(INCOMPLETE_CATALOG_MAX_ATTEMPTS + 1);
      expect(visibilityAddCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(INCOMPLETE_CATALOG_MAX_ATTEMPTS + 1);

      hidden = true;
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(INCOMPLETE_CATALOG_MAX_ATTEMPTS + 1);

      hidden = false;
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(INCOMPLETE_CATALOG_MAX_ATTEMPTS + 2);
      expect(visibilityRemoveCount()).toBe(visibilityAddCount());

      await vi.advanceTimersByTimeAsync(249);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(INCOMPLETE_CATALOG_MAX_ATTEMPTS + 2);
      await vi.advanceTimersByTimeAsync(1);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(INCOMPLETE_CATALOG_MAX_ATTEMPTS + 3);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(listNamedAgentProfiles).toHaveBeenCalledTimes(INCOMPLETE_CATALOG_MAX_ATTEMPTS + 3);
    } finally {
      unsubscribe();
      queryClient.clear();
    }
  });
});
