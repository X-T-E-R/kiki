import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';

import type { PluginAppearanceWireItem } from '@kiki/protocol';
import { readSettings, subscribeSettings } from '@kiki/session-core/settings';

import { useConnection } from '../../state/connection';
import { onThemeChange, prefersDark, resolveTheme } from '../theme';
import { listPluginAppearances } from './packsApi';
import {
  appearanceParamsSnapshot,
  pluginAppearanceSelectionSnapshot,
  setPluginAppearancesCatalog,
  subscribePluginAppearanceState,
  syncPluginAppearanceRuntime,
} from './pluginAppearances';
import { isSafeAppearanceMode, subscribeSafeAppearanceMode } from './safeMode';
import { applyCurrentSkin } from './sync';
import { useServerEndpoint } from './useAppearancePacks';
import { skinConnectionKey } from './useUserSkins';

const PLUGIN_APPEARANCES_STALE_MS = 15_000;
const EMPTY_ITEMS: readonly PluginAppearanceWireItem[] = [];

export function usePluginAppearances(): {
  readonly items: readonly PluginAppearanceWireItem[];
  readonly isLoading: boolean;
  readonly unsupported: boolean;
  readonly refetch: () => void;
} {
  const connection = useConnection();
  const { wsStatus } = connection;
  const endpoint = useServerEndpoint();
  const connectionKey = skinConnectionKey(connection);
  const queryClient = useQueryClient();

  const activeSelection = useSyncExternalStore(
    subscribePluginAppearanceState,
    pluginAppearanceSelectionSnapshot,
    () => null,
  );
  const paramsState = useSyncExternalStore(
    subscribePluginAppearanceState,
    appearanceParamsSnapshot,
    () => ({}),
  );
  const safeMode = useSyncExternalStore(
    subscribeSafeAppearanceMode,
    isSafeAppearanceMode,
    () => false,
  );

  const query = useQuery({
    queryKey: ['plugin-appearances', connectionKey] as const,
    staleTime: PLUGIN_APPEARANCES_STALE_MS,
    queryFn: async () => {
      const response = await listPluginAppearances(endpoint);
      return response ?? null;
    },
  });

  useEffect(() => {
    if (wsStatus !== 'open') return;
    if (query.isError) void query.refetch();
  }, [wsStatus, query.isError, query.refetch]);

  const items = query.data?.items ?? EMPTY_ITEMS;

  useEffect(() => {
    if (query.data === undefined) return;
    setPluginAppearancesCatalog(query.data === null ? EMPTY_ITEMS : query.data.items, true);
  }, [query.data]);

  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() =>
    resolveTheme(readSettings().theme, prefersDark()),
  );
  useEffect(() => {
    const syncTheme = () => {
      setResolvedTheme(resolveTheme(readSettings().theme, prefersDark()));
    };
    const stopSettings = subscribeSettings(syncTheme);
    const stopTheme = onThemeChange(syncTheme);
    return () => {
      stopSettings();
      stopTheme();
    };
  }, []);

  const revisionKey = items.map((item) => `${item.id}@${item.revision}`).join(',');

  useEffect(() => {
    void syncPluginAppearanceRuntime(endpoint, resolvedTheme).finally(() => {
      applyCurrentSkin();
    });
  }, [endpoint, activeSelection, paramsState, safeMode, revisionKey, resolvedTheme]);

  return {
    items,
    isLoading: query.isLoading,
    unsupported: query.data === null,
    refetch: () => {
      void queryClient.invalidateQueries({ queryKey: ['plugin-appearances', connectionKey] });
    },
  };
}
