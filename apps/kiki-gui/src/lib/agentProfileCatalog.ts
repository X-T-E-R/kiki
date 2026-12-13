import type { ListNamedAgentProfilesResponse } from '@kiki/protocol';
import type { QueryClient } from '@tanstack/react-query';

import type { KikiClient } from './client';

export async function invalidateAgentProfileCatalogs(client: QueryClient): Promise<void> {
  await Promise.all(['named-agent-profiles', 'agentProfiles', 'agentCapabilities'].map(
    (key) => client.invalidateQueries({ queryKey: [key] }),
  ));
}

export type AgentProfileCatalogMode =
  | { readonly mode: 'global' }
  | { readonly mode: 'unscoped' }
  | { readonly mode: 'workspace'; readonly workspaceId: string; readonly effective?: boolean }
  | { readonly mode: 'cwd'; readonly cwd: string; readonly effective?: boolean }
  | { readonly mode: 'disabled' };

export function agentProfileCatalogQueryKey(
  catalog: AgentProfileCatalogMode,
): readonly string[] {
  if (catalog.mode === 'workspace') {
    return catalog.effective
      ? ['agentProfiles', 'workspace', catalog.workspaceId, 'effective']
      : ['agentProfiles', 'workspace', catalog.workspaceId];
  }
  if (catalog.mode === 'cwd') {
    return catalog.effective
      ? ['agentProfiles', 'cwd', catalog.cwd, 'effective']
      : ['agentProfiles', 'cwd', catalog.cwd];
  }
  return ['agentProfiles', catalog.mode];
}

export const INCOMPLETE_CATALOG_RETRY_BASE_MS = 250;
export const INCOMPLETE_CATALOG_RETRY_CAP_MS = 5_000;
export const INCOMPLETE_CATALOG_MAX_ATTEMPTS = 10;

interface IncompleteCatalogQuery {
  readonly state: {
    readonly data: ListNamedAgentProfilesResponse | undefined;
    readonly error: Error | null;
    readonly dataUpdateCount?: number;
    readonly fetchStatus?: string;
  };
  readonly isActive?: () => boolean;
  readonly getObserversCount?: () => number;
  readonly fetch?: () => Promise<unknown>;
}

const incompleteSeriesStart = new WeakMap<object, number>();
const pausedQueryRefs = new WeakMap<object, WeakRef<IncompleteCatalogQuery>>();
const pausedCatalogQueries = new Set<WeakRef<IncompleteCatalogQuery>>();
let visibilityListenerAttached = false;

function isPageHidden(): boolean {
  return typeof document !== 'undefined'
    && (document.hidden || document.visibilityState === 'hidden');
}

function hasActiveCatalogSubscriber(query: IncompleteCatalogQuery): boolean {
  if (typeof query.isActive === 'function') return query.isActive();
  if (typeof query.getObserversCount === 'function') return query.getObserversCount() > 0;
  return true;
}

function detachVisibilityListenerIfIdle(): void {
  if (!visibilityListenerAttached) return;
  for (const ref of pausedCatalogQueries) {
    if (ref.deref() === undefined) pausedCatalogQueries.delete(ref);
  }
  if (pausedCatalogQueries.size > 0) return;
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  visibilityListenerAttached = false;
}

function handleVisibilityChange(): void {
  if (isPageHidden()) return;
  const refs = Array.from(pausedCatalogQueries);
  pausedCatalogQueries.clear();
  detachVisibilityListenerIfIdle();
  for (const ref of refs) {
    const query = ref.deref();
    if (query === undefined) continue;
    pausedQueryRefs.delete(query);
    incompleteSeriesStart.delete(query);
    if (query.state.error !== null || query.state.data?.complete !== false) continue;
    if (!hasActiveCatalogSubscriber(query)) continue;
    void Promise.resolve(query.fetch?.()).catch(() => {});
  }
}

function trackPausedCatalogQuery(query: IncompleteCatalogQuery): void {
  if (typeof document === 'undefined' || typeof query.fetch !== 'function') return;
  if (!pausedQueryRefs.has(query)) {
    const ref = new WeakRef(query);
    pausedQueryRefs.set(query, ref);
    pausedCatalogQueries.add(ref);
  }
  if (!visibilityListenerAttached) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
    visibilityListenerAttached = true;
  }
}

function untrackPausedCatalogQuery(query: IncompleteCatalogQuery): void {
  const ref = pausedQueryRefs.get(query);
  if (ref === undefined) return;
  pausedQueryRefs.delete(query);
  pausedCatalogQueries.delete(ref);
  detachVisibilityListenerIfIdle();
}

export function agentProfileCatalogRefetchInterval(query: IncompleteCatalogQuery): number | false {
  if (query.state.error !== null || query.state.data?.complete !== false) {
    incompleteSeriesStart.delete(query);
    untrackPausedCatalogQuery(query);
    return false;
  }
  if (query.state.fetchStatus === 'fetching') {
    return false;
  }
  if (isPageHidden()) {
    trackPausedCatalogQuery(query);
    return false;
  }
  const updateCount = query.state.dataUpdateCount;
  let attempt = 0;
  if (typeof updateCount === 'number' && Number.isFinite(updateCount)) {
    const existing = incompleteSeriesStart.get(query);
    if (existing === undefined || updateCount < existing) {
      incompleteSeriesStart.set(query, updateCount);
    } else {
      attempt = updateCount - existing;
    }
  }
  if (attempt >= INCOMPLETE_CATALOG_MAX_ATTEMPTS) {
    trackPausedCatalogQuery(query);
    return false;
  }
  untrackPausedCatalogQuery(query);
  return Math.min(
    INCOMPLETE_CATALOG_RETRY_CAP_MS,
    INCOMPLETE_CATALOG_RETRY_BASE_MS * 2 ** attempt,
  );
}

export async function loadAgentProfileCatalog(
  client: Pick<KikiClient, 'listNamedAgentProfiles'>,
  catalog: AgentProfileCatalogMode,
): Promise<ListNamedAgentProfilesResponse> {
  if (catalog.mode === 'disabled') return { items: [], complete: true };
  const load = (): Promise<ListNamedAgentProfilesResponse> => {
    if (catalog.mode === 'workspace') {
      return client.listNamedAgentProfiles(
        catalog.effective
          ? { workspace_id: catalog.workspaceId, effective: true }
          : catalog.workspaceId,
      );
    }
    if (catalog.mode === 'cwd') {
      return client.listNamedAgentProfiles(
        catalog.effective ? { cwd: catalog.cwd, effective: true } : { cwd: catalog.cwd },
      );
    }
    return catalog.mode === 'unscoped'
      ? client.listNamedAgentProfiles({ unscoped: true })
      : client.listNamedAgentProfiles();
  };
  const unscoped = (response: ListNamedAgentProfilesResponse): ListNamedAgentProfilesResponse =>
    catalog.mode === 'unscoped'
      ? { ...response, items: response.items.filter((item) =>
          item.workspace_id === undefined && (item.workspace_ids?.length ?? 0) === 0
        ) }
      : response;
  return unscoped(await load());
}
