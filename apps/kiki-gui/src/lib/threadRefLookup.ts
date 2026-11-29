/**
 * Cross-space thread-reference lookup helpers: resolve paired remote computers,
 * approved outbound bridges, local subspaces, and cached remote session records
 * from the active QueryClient and PlaceClientPool without duplicating client
 * instances or falsely attributing remote links to the local host.
 */

import type { QueryClient } from '@tanstack/react-query';

import type { BridgeLink, BridgeStatus, RemoteConnection, Session, Workspace } from '@kiki/protocol';

import type { PlaceClientPoolValue } from '../state/placeClients';
import type { SpaceListItem } from './spaces';

export type ThreadRefWorkspaceLabel = Pick<Workspace, 'name'>;

export interface RemoteSpaceMeta {
  readonly connectionId: string;
  readonly label: string;
  readonly hostId: string;
  readonly homeId: string;
  readonly bridgeId?: string;
}

export interface RemoteSessionMatch {
  readonly meta: RemoteSpaceMeta;
  readonly session: Session | undefined;
  readonly workspace: ThreadRefWorkspaceLabel | undefined;
}

export function readCachedRemoteConnections(client: QueryClient | undefined): ReadonlyMap<string, RemoteConnection> {
  const map = new Map<string, RemoteConnection>();
  if (client === undefined) return map;
  for (const [, data] of client.getQueriesData<readonly RemoteConnection[] | { items?: readonly RemoteConnection[] }>({ queryKey: ['remote-connections', 'list'] })) {
    const items = Array.isArray(data) ? data : (data as { items?: readonly RemoteConnection[] } | undefined)?.items ?? [];
    for (const item of items) {
      if (typeof item?.id === 'string' && item.id !== '') map.set(item.id, item);
    }
  }
  return map;
}

export function readCachedLocalSpaceNames(client: QueryClient | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (client === undefined) return map;
  for (const [, data] of client.getQueriesData<readonly SpaceListItem[] | { items?: readonly SpaceListItem[] }>({ queryKey: ['spaces', 'list'] })) {
    const items = Array.isArray(data) ? data : (data as { items?: readonly SpaceListItem[] } | undefined)?.items ?? [];
    for (const item of items) {
      if (typeof item?.id === 'string' && typeof item?.name === 'string' && item.name.trim() !== '') {
        map.set(item.id, item.name.trim());
      }
    }
  }
  return map;
}

function isBridgeLinkUsableForRead(link: BridgeLink, now: number): boolean {
  return (
    link.enabled &&
    link.grant.enabled &&
    !link.grant.revoked &&
    link.grant.expiresAt > now &&
    link.grant.operations.includes('read')
  );
}

export function readCachedReadBridgeId(
  client: QueryClient | undefined,
  connectionId: string,
  targetHostId?: string,
): string | undefined {
  if (client === undefined) return undefined;
  const now = Date.now();
  const candidates: BridgeLink[] = [];
  for (const [, data] of client.getQueriesData<BridgeStatus>({ queryKey: ['thread-bridges', 'status'] })) {
    for (const link of data?.outbound ?? []) {
      if (!isBridgeLinkUsableForRead(link, now)) continue;
      if (link.connectionId === connectionId || (targetHostId !== undefined && link.grant.target.hostId === targetHostId)) {
        candidates.push(link);
      }
    }
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => {
    const aWild = a.grant.targetScope.workspaceId === '*' ? 1 : 0;
    const bWild = b.grant.targetScope.workspaceId === '*' ? 1 : 0;
    if (bWild !== aWild) return bWild - aWild;
    return b.grant.revision - a.grant.revision || b.grant.createdAt - a.grant.createdAt;
  });
  return candidates[0]?.grant.id;
}

export function resolveRemoteSpaceMeta(
  client: QueryClient | undefined,
  connectionId: string,
): RemoteSpaceMeta | undefined {
  const conn = readCachedRemoteConnections(client).get(connectionId);
  if (conn === undefined) return undefined;
  return {
    connectionId: conn.id,
    label: conn.label.trim() || conn.target.hostId,
    hostId: conn.target.hostId,
    homeId: conn.target.homeId,
    bridgeId: readCachedReadBridgeId(client, conn.id, conn.target.hostId),
  };
}

export function remoteThreadRefQueryKey(connectionId: string, sessionId: string) {
  return ['thread-ref', 'remote', connectionId, sessionId] as const;
}

export function readRemoteSessionFromCaches(
  client: QueryClient | undefined,
  pool: PlaceClientPoolValue | null,
  connectionId: string,
  sessionId: string,
  extractSessions: (data: unknown) => Session[],
): { readonly session: Session | undefined; readonly workspace: ThreadRefWorkspaceLabel | undefined } {
  let session = client?.getQueryData<Session>(remoteThreadRefQueryKey(connectionId, sessionId));
  let workspace: ThreadRefWorkspaceLabel | undefined;
  const pooled = pool?.getOrCreateEntry(connectionId);
  if (pooled !== undefined && pooled !== null) {
    if (session === undefined) {
      for (const [, data] of pooled.queryClient.getQueriesData({ queryKey: ['sessions'] })) {
        const hit = extractSessions(data).find((item) => item.id === sessionId);
        if (hit !== undefined) {
          session = hit;
          break;
        }
      }
    }
    if (session === undefined) {
      const direct = pooled.queryClient.getQueryData<Session>(['thread-ref', sessionId]);
      if (direct !== undefined && typeof direct.id === 'string') session = direct;
    }
    if (session !== undefined) {
      const catalog = pooled.queryClient.getQueryData<{ items?: readonly Pick<Workspace, 'id' | 'name'>[] }>(['workspaces', 'catalog']);
      workspace = catalog?.items?.find((ws) => ws.id === session!.workspace_id);
    }
  }
  return { session, workspace };
}

export function findCachedRemoteSessionAcrossConnections(
  client: QueryClient | undefined,
  pool: PlaceClientPoolValue | null,
  sessionId: string,
  extractSessions: (data: unknown) => Session[],
): RemoteSessionMatch | undefined {
  if (client === undefined) return undefined;
  const connections = readCachedRemoteConnections(client);
  let matched: RemoteSessionMatch | undefined;
  for (const conn of connections.values()) {
    const cached = readRemoteSessionFromCaches(client, pool, conn.id, sessionId, extractSessions);
    if (cached.session === undefined) continue;
    if (matched !== undefined) return undefined;
    matched = {
      meta: {
        connectionId: conn.id,
        label: conn.label.trim() || conn.target.hostId,
        hostId: conn.target.hostId,
        homeId: conn.target.homeId,
        bridgeId: readCachedReadBridgeId(client, conn.id, conn.target.hostId),
      },
      session: cached.session,
      workspace: cached.workspace,
    };
  }
  return matched;
}
