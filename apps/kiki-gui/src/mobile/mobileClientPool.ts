import { useCallback, useEffect, useRef } from 'react';

import { createLocalHomeSpaceClient, createRemoteSpaceClient, type KikiClient } from '../lib/client';
import { connectionIdOfSpaceKey } from '../lib/remoteConnections';
import { useConnection } from '../state/connection';

interface PooledClientEntry {
  readonly gen: string;
  readonly client: KikiClient;
}

/**
 * Resolves a live `KikiClient` for any `spaceKey` (`local`, a local home ID, or
 * `remote:<connectionId>`) without triggering a full-page reload or tearing
 * down the mobile shell.
 */
export function useMobileClientResolver(): (spaceKey: string) => KikiClient {
  const { client, localClient, localSpaceKey, config, connectionId, spaceKey: activeSpaceKey } = useConnection();
  const poolRef = useRef(new Map<string, PooledClientEntry>());

  const controlClient = localClient ?? client;
  const controlBaseUrl = controlClient.baseUrl;
  const controlToken = config.token;

  useEffect(() => {
    const pool = poolRef.current;
    return () => {
      for (const entry of pool.values()) {
        void entry.client.dispose?.().catch?.(() => undefined);
      }
      pool.clear();
    };
  }, []);

  return useCallback((targetSpaceKey: string): KikiClient => {
    if (targetSpaceKey === activeSpaceKey) return client;
    if (targetSpaceKey === 'local' || targetSpaceKey === localSpaceKey) return controlClient;
    const targetConnectionId = connectionIdOfSpaceKey(targetSpaceKey);
    if (targetConnectionId !== null && targetConnectionId === connectionId) {
      return client;
    }
    const gen = `${controlBaseUrl}|${controlToken}|${targetSpaceKey}`;
    const existing = poolRef.current.get(targetSpaceKey);
    if (existing !== undefined && existing.gen === gen) {
      return existing.client;
    }
    if (existing !== undefined) {
      poolRef.current.delete(targetSpaceKey);
      void existing.client.dispose?.().catch?.(() => undefined);
    }
    const created = targetConnectionId === null
      ? createLocalHomeSpaceClient({ url: controlBaseUrl, token: controlToken }, targetSpaceKey)
      : createRemoteSpaceClient({ endpoint: controlBaseUrl, token: controlToken, connectionId: targetConnectionId });
    poolRef.current.set(targetSpaceKey, { gen, client: created });
    return created;
  }, [activeSpaceKey, client, connectionId, controlBaseUrl, controlClient, controlToken, localSpaceKey]);
}
