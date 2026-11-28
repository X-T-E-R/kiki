import { useQuery } from '@tanstack/react-query';

import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { useI18n } from '../i18n';
import { useOptionalConnection } from '../state/connection';
import type { KikiClient } from './client';
import { connectionIdOfSpaceKey, connectionsApi, remoteConnectionKeys, useRemoteConnections } from './remoteConnections';
import { MAIN_SPACE_ID, currentSpace, useSpaces, type SpaceListItem } from './spaces';

export type SpaceConnectionState = 'connected' | 'reconnecting' | 'disconnected';

export interface SpaceLocation {
  readonly spaceName: string;
  readonly computerName?: string;
  readonly state: SpaceConnectionState;
  readonly inRemoteScope: boolean;
  readonly localSpaceName: string;
  readonly localComputerName?: string;
  readonly localMachineName?: string;
  readonly spaceColor?: string;
  readonly subtitle: string;
}

const UUID_LIKE_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function sanitizeHumanLabel(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.startsWith('remote:') || UUID_LIKE_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

export function useServerHandshake(client: KikiClient | null) {
  const canHandshake = client !== null && typeof client.klient?.rest?.connections?.handshake === 'function';
  return useQuery({
    queryKey: [...remoteConnectionKeys.all, 'handshake', client?.baseUrl ?? null],
    queryFn: async () => {
      if (client === null) throw new Error('The connection is not ready.');
      return connectionsApi(client).handshake();
    },
    enabled: canHandshake,
    staleTime: 60_000,
    retry: false,
  });
}

function resolveLocalSpace(
  here: ReturnType<typeof currentSpace>,
  localSpaceKey: string | undefined,
  items: readonly SpaceListItem[],
  mainLabel: string,
  unnamedLabel: string,
): { name: string; color?: string } {
  const effectiveHomeId =
    here !== null && !here.homeId.startsWith('remote:')
      ? here.homeId
      : (localSpaceKey !== undefined && !localSpaceKey.startsWith('remote:') ? localSpaceKey : MAIN_SPACE_ID);
  if (effectiveHomeId === MAIN_SPACE_ID) {
    const matchedMain = items.find((item) => item.id === MAIN_SPACE_ID);
    const customMainName = matchedMain && matchedMain.name !== MAIN_SPACE_ID ? sanitizeHumanLabel(matchedMain.name) : undefined;
    return { name: customMainName ?? mainLabel, color: here?.color ?? matchedMain?.color };
  }
  const matched = items.find((item) => item.id === effectiveHomeId);
  const resolvedName =
    (here !== null && here.homeId === effectiveHomeId ? sanitizeHumanLabel(here.name) : undefined) ??
    (matched && matched.name !== matched.id ? sanitizeHumanLabel(matched.name) : undefined) ??
    unnamedLabel;
  return { name: resolvedName, color: (here?.homeId === effectiveHomeId ? here.color : undefined) ?? matched?.color };
}

export function useSpaceLocation(options?: {
  readonly openingSpaceName?: string | null;
  readonly enabled?: boolean;
  readonly includeLocalMachine?: boolean;
}): SpaceLocation {
  const enabled = options?.enabled !== false;
  const includeLocalMachine = options?.includeLocalMachine === true;
  const host = useHost();
  const { t } = useI18n();
  const conn = useOptionalConnection();
  const client = conn?.client ?? null;
  const localClient = conn?.localClient ?? null;
  const spaceKey = conn?.spaceKey;
  const connectionId = conn?.connectionId ?? null;
  const sshLabel = conn?.sshLabel ?? null;
  const wsStatus = conn?.wsStatus;
  const wsBannerSuppressed = conn?.wsBannerSuppressed;

  const resolvedConnectionId =
    (typeof connectionId === 'string' && connectionId !== '' ? connectionId : null) ??
    connectionIdOfSpaceKey(currentSpace()?.homeId ?? '') ??
    (typeof spaceKey === 'string' ? connectionIdOfSpaceKey(spaceKey) : null);
  const cleanSshLabel = sanitizeHumanLabel(sshLabel);
  const inRemoteScope = resolvedConnectionId !== null || (typeof sshLabel === 'string' && sshLabel.trim().length > 0);

  const desktop = isDesktopHost(host);
  const controlClient = enabled
    ? (desktop ? localClient : (localClient ?? (inRemoteScope ? null : client)))
    : null;
  const spaces = useSpaces(enabled ? controlClient : null);
  const remoteConnections = useRemoteConnections(enabled && resolvedConnectionId !== null ? controlClient : null);
  const handshake = useServerHandshake(
    enabled && (includeLocalMachine || (!inRemoteScope && !desktop)) ? controlClient : null,
  );

  const here = currentSpace();
  const items = spaces.data ?? [];
  const inLocalHomePlace = typeof conn?.scopeId === 'string' && conn.scopeId.startsWith('local:') && conn.scopeId !== 'local';
  const effectiveSpaceKey = inLocalHomePlace ? conn?.spaceKey : conn?.localSpaceKey;
  const localResolved = resolveLocalSpace(
    inLocalHomePlace ? null : here,
    effectiveSpaceKey,
    items,
    t('st.spaces.main'),
    t('sidebar.space.unnamed'),
  );
  const localSpaceName = localResolved.name;
  const localMachineName = sanitizeHumanLabel(handshake.data?.targetLabel);
  const localComputerName =
    desktop
      ? t('sidebar.space.thisComputer')
      : localMachineName;

  const state: SpaceConnectionState =
    wsStatus === 'open' || wsStatus === undefined || (wsStatus === 'connecting' && wsBannerSuppressed === true)
      ? 'connected'
      : wsStatus === 'connecting'
        ? 'reconnecting'
        : 'disconnected';

  let spaceName = localSpaceName;
  let computerName: string | undefined = localComputerName;
  let spaceColor: string | undefined = localResolved.color;

  if (resolvedConnectionId !== null) {
    const record = (remoteConnections.data ?? []).find((entry) => entry.id === resolvedConnectionId);
    spaceName = sanitizeHumanLabel(record?.label) ?? t('sidebar.space.unnamed');
    computerName = undefined;
    spaceColor = undefined;
  } else if (inRemoteScope) {
    spaceName = cleanSshLabel ?? t('sidebar.space.unnamed');
    computerName = undefined;
    spaceColor = undefined;
  }

  const opening = sanitizeHumanLabel(options?.openingSpaceName);
  let subtitle: string;
  if (opening !== undefined) {
    subtitle = t('sidebar.space.opening', { space: opening });
  } else {
    const stateLabel =
      state === 'reconnecting'
        ? t('sidebar.space.stateReconnecting')
        : state === 'disconnected'
          ? t('sidebar.space.stateDisconnected')
          : inRemoteScope
            ? t('sidebar.space.stateConnected')
            : undefined;
    if (computerName !== undefined && stateLabel !== undefined) {
      subtitle = `${computerName} · ${stateLabel}`;
    } else if (computerName !== undefined) {
      subtitle = computerName;
    } else if (stateLabel !== undefined) {
      subtitle = stateLabel;
    } else {
      subtitle = '';
    }
  }

  return {
    spaceName,
    computerName,
    state,
    inRemoteScope,
    localSpaceName,
    localComputerName,
    localMachineName,
    spaceColor,
    subtitle,
  };
}
